import { execFile } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProviderKeyStore } from "./providers/registry.ts";
import { resolveSafePath } from "./tools/builtins.ts";
import { transcribeAudioFile } from "./tools/media.ts";
import type { ToolDefinition, ToolOutput } from "./types.ts";

/**
 * Voice conversations — speech-to-text (reusing the Whisper pipeline in media.ts)
 * plus the previously-missing text-to-speech half. TTS prefers a provider voice
 * (OpenAI /audio/speech) when a key is configured, and otherwise falls back to the
 * operating system's built-in synthesizer so it works fully offline:
 *   macOS  -> `say`            Windows -> PowerShell System.Speech            Linux -> espeak-ng
 */

export type TtsBackend = "openai" | "macos" | "windows" | "linux" | "none";

export interface VoiceKeys {
  openaiKey?: string;
  groqKey?: string;
}

/** Picks the TTS backend from configured keys and the OS, provider first. */
export function resolveTtsBackend(
  keys: VoiceKeys,
  platform: NodeJS.Platform = process.platform,
): TtsBackend {
  if (keys.openaiKey) return "openai";
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "none";
}

/** STT is available when a provider key exists or a local whisper CLI could run. */
export function resolveSttBackend(keys: VoiceKeys): "openai" | "groq" | "local" | "none" {
  if (keys.openaiKey) return "openai";
  if (keys.groqKey) return "groq";
  return "local"; // media.ts also probes a local `whisper` CLI before giving up
}

/** The file extension each backend writes. */
export function ttsOutputExt(backend: TtsBackend): string {
  switch (backend) {
    case "openai":
      return "mp3";
    case "macos":
      return "aiff";
    default:
      return "wav";
  }
}

/** Strips markdown/code noise and caps length so synthesized speech stays sane. */
export function sanitizeTtsText(text: string, maxChars = 4000): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " (code block omitted) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_#>]+/g, "")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) + " …" : cleaned;
}

/** Rough spoken-duration estimate (default 175 wpm). */
export function estimateSpeechDurationSec(text: string, wpm = 175): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round((words / wpm) * 60));
}

/** JSON-RPC-free request body for OpenAI's /v1/audio/speech endpoint. */
export function buildOpenAiSpeechBody(
  text: string,
  opts: { voice?: string; model?: string; format?: string } = {},
): { model: string; input: string; voice: string; response_format: string } {
  return {
    model: opts.model ?? "tts-1",
    input: text,
    voice: opts.voice ?? "alloy",
    response_format: opts.format ?? "mp3",
  };
}

/** Builds the OS synthesizer command (bin + argv) that writes `outPath`. */
export function buildOsTtsCommand(
  backend: TtsBackend,
  args: { text: string; outPath: string; voice?: string; rateWpm?: number },
): { bin: string; argv: string[] } {
  if (backend === "macos") {
    return {
      bin: "say",
      argv: [
        ...(args.voice ? ["-v", args.voice] : []),
        ...(args.rateWpm ? ["-r", String(args.rateWpm)] : []),
        "-o",
        args.outPath,
        args.text,
      ],
    };
  }
  if (backend === "windows") {
    const esc = (s: string) => s.replace(/'/g, "''");
    const script =
      "Add-Type -AssemblyName System.Speech; " +
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
      (args.voice ? `$s.SelectVoice('${esc(args.voice)}'); ` : "") +
      (args.rateWpm ? `$s.Rate = ${Math.max(-10, Math.min(10, Math.round((args.rateWpm - 175) / 17)))}; ` : "") +
      `$s.SetOutputToWaveFile('${esc(args.outPath)}'); ` +
      `$s.Speak('${esc(args.text)}'); $s.Dispose();`;
    return { bin: "powershell.exe", argv: ["-NoProfile", "-Command", script] };
  }
  // linux / fallback
  return {
    bin: "espeak-ng",
    argv: [...(args.voice ? ["-v", args.voice] : []), "-w", args.outPath, args.text],
  };
}

function runBin(bin: string, argv: string[]): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, argv, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }, (err, _out, stderr) => {
      resolve({ ok: !err, stderr: stderr ?? (err ? String(err) : "") });
    });
  });
}

export interface SynthesisResult {
  path: string;
  backend: TtsBackend;
  bytes: number;
  format: string;
  durationSecEstimate: number;
}

export interface SynthesisDeps {
  fetchImpl?: typeof fetch;
}

/** Synthesizes `text` to an audio file at `outPath`, via provider or OS backend. */
export async function synthesizeSpeech(
  text: string,
  outPath: string,
  keys: VoiceKeys,
  opts: { voice?: string; rateWpm?: number; format?: string } = {},
  deps: SynthesisDeps = {},
): Promise<SynthesisResult> {
  const clean = sanitizeTtsText(text);
  if (!clean) throw new Error("Nothing to speak after sanitizing the text.");
  const backend = resolveTtsBackend(keys);
  if (backend === "none") {
    throw new Error("No TTS backend available (configure an OpenAI key, or install `say`/PowerShell/espeak-ng).");
  }
  await mkdir(path.dirname(outPath), { recursive: true });

  if (backend === "openai") {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const res = await fetchImpl("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.openaiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(buildOpenAiSpeechBody(clean, { voice: opts.voice, format: opts.format })),
    });
    if (!res.ok) throw new Error(`OpenAI speech failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await writeFile(outPath, buf);
  } else {
    const { bin, argv } = buildOsTtsCommand(backend, {
      text: clean,
      outPath,
      voice: opts.voice,
      rateWpm: opts.rateWpm,
    });
    const r = await runBin(bin, argv);
    if (!r.ok) throw new Error(`OS speech (${bin}) failed: ${r.stderr || "unknown error"}`);
  }

  const st = await stat(outPath);
  if (st.size === 0) throw new Error("Synthesizer produced an empty audio file.");
  return {
    path: outPath,
    backend,
    bytes: st.size,
    format: path.extname(outPath).slice(1) || ttsOutputExt(backend),
    durationSecEstimate: estimateSpeechDurationSec(clean),
  };
}

async function readVoiceKeys(): Promise<VoiceKeys> {
  const saved = await new ProviderKeyStore()
    .readAll()
    .catch(() => ({}) as Record<string, { apiKey?: string }>);
  return {
    openaiKey: process.env.OPENAI_API_KEY || saved.openai?.apiKey || "",
    groqKey: process.env.GROQ_API_KEY || saved.groq?.apiKey || "",
  };
}

export const textToSpeechTool: ToolDefinition<{
  text: string;
  path?: string;
  voice?: string;
  rateWpm?: number;
  format?: string;
}> = {
  name: "text_to_speech",
  description:
    "Speak text aloud by synthesizing an audio file (voice reply). Uses a provider voice when a key is set, " +
    "otherwise the OS synthesizer (macOS say / Windows SAPI / Linux espeak) so it works offline. " +
    "Writes the audio into the workspace and returns its path.",
  category: "voice",
  readOnly: false,
  timeoutMs: 90_000,
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "The text to speak." },
      path: { type: "string", description: "Workspace-relative output path (default voice/reply-<ts>.<ext>)." },
      voice: { type: "string", description: "Backend voice name (e.g. 'alloy', or 'Samantha' for macOS)." },
      rateWpm: { type: "integer", description: "Approximate words-per-minute speaking rate." },
      format: { type: "string", description: "Provider audio format (mp3 default); OS backends ignore this." },
    },
    required: ["text"],
  },
  async execute(args, ctx): Promise<ToolOutput> {
    const keys = await readVoiceKeys();
    const backend = resolveTtsBackend(keys);
    if (backend === "none") {
      return { content: "No text-to-speech backend available. Add an OpenAI key in Models, or install espeak-ng.", isError: true };
    }
    const ext = args.format && backend === "openai" ? args.format : ttsOutputExt(backend);
    const rel = args.path ?? path.join("voice", `reply-${Date.now()}.${ext}`);
    const outPath = resolveSafePath(ctx.workspaceDir, rel, ctx.allowedDirs);
    try {
      const r = await synthesizeSpeech(args.text, outPath, keys, {
        voice: args.voice,
        rateWpm: args.rateWpm,
        format: args.format,
      });
      const relOut = path.relative(path.resolve(ctx.workspaceDir), outPath).replaceAll("\\", "/");
      const mimeType =
        r.format === "mp3" ? "audio/mpeg" : r.format === "aiff" ? "audio/aiff" : `audio/${r.format}`;
      ctx.emit?.({
        type: "media_output",
        item: {
          id: `voice_${Date.now()}`,
          kind: "audio",
          title: `Voice reply (${r.backend})`,
          path: relOut,
          mimeType,
          sizeBytes: r.bytes,
        },
      });
      return {
        content: `Spoke ${r.bytes} bytes of ${r.format} audio via ${r.backend} → "${relOut}" (~${r.durationSecEstimate}s).`,
        metadata: { path: relOut, backend: r.backend, bytes: r.bytes, format: r.format, durationSecEstimate: r.durationSecEstimate },
      };
    } catch (err) {
      return { content: `Text-to-speech failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};

export const transcribeSpeechTool: ToolDefinition<{ path: string }> = {
  name: "transcribe_speech",
  description:
    "Transcribe spoken audio (voice input) to text using Whisper (OpenAI/Groq key) or a local whisper CLI.",
  category: "voice",
  readOnly: true,
  timeoutMs: 90_000,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace-relative path to an audio file (.wav/.mp3/.m4a/.ogg/.flac/.aiff)." },
    },
    required: ["path"],
  },
  async execute(args, ctx): Promise<ToolOutput> {
    const abs = resolveSafePath(ctx.workspaceDir, args.path, ctx.allowedDirs);
    await stat(abs).catch(() => {
      throw new Error(`Audio file not found: ${args.path}`);
    });
    const keys = await readVoiceKeys();
    const transcript = await transcribeAudioFile(abs, keys);
    return {
      content: `Transcript for "${args.path}":\n\n${transcript}`,
      metadata: { stt: resolveSttBackend(keys) },
    };
  },
};

export const voiceStatusTool: ToolDefinition<Record<string, never>> = {
  name: "voice_status",
  description: "Report which voice backends are available for speech input (STT) and output (TTS).",
  category: "voice",
  readOnly: true,
  parameters: { type: "object", properties: {} },
  async execute(): Promise<ToolOutput> {
    const keys = await readVoiceKeys();
    const tts = resolveTtsBackend(keys);
    const stt = resolveSttBackend(keys);
    return {
      content: `Voice: STT=${stt}, TTS=${tts}. ${tts === "none" ? "No TTS backend — add an OpenAI key or install espeak-ng." : "Ready."}`,
      metadata: { stt, tts, offlineTts: tts !== "openai" && tts !== "none" },
    };
  },
};

export function createVoiceTools(): ToolDefinition[] {
  return [
    textToSpeechTool as ToolDefinition,
    transcribeSpeechTool as ToolDefinition,
    voiceStatusTool as ToolDefinition,
  ];
}
