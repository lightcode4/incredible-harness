import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  formatAudioProbeSummary,
  needsPngTranscode,
  probeAudioMetadata,
  transcodeImageToPng,
} from "../../src/agent/tools/media.ts";
import { GeminiProvider } from "../../src/agent/providers/gemini.ts";
import { AnthropicProvider } from "../../src/agent/providers/anthropic.ts";
import { OpenAIProvider } from "../../src/agent/providers/openai.ts";
import { resolveCapabilities } from "../../src/agent/providers/capabilities.ts";
import { loadMcpTools } from "../../src/agent/mcp.ts";
import { buildKernelSandboxCommand } from "../../src/agent/tools/builtins.ts";
import { discoverSlashCommands, expandSlashCommand } from "../../src/agent/command-context.ts";
import { APP_RELEASE_CODENAME, APP_RELEASE_DISPLAY, APP_RELEASE_WAVELENGTH, APP_VERSION } from "../../src/agent/version.ts";

/** Build a minimal valid 1x1 24-bit BMP image buffer. */
function makeMinimalBmp(): Buffer {
  const buf = Buffer.alloc(58);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(58, 2); // file size
  buf.writeUInt32LE(54, 10); // pixel data offset
  buf.writeUInt32LE(40, 14); // DIB header size
  buf.writeInt32LE(1, 18); // width
  buf.writeInt32LE(1, 22); // height
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bpp
  buf.writeUInt32LE(4, 34); // image size (1 row padded to 4 bytes)
  buf[54] = 0x33;
  buf[55] = 0xcc;
  buf[56] = 0x66;
  return buf;
}

/** Build a minimal valid 0.1s 16kHz mono PCM WAV buffer. */
function makeMinimalWav(): Buffer {
  const sampleRate = 16000;
  const numSamples = 1600;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

export function register(th: TestHarness): void {
  th.test("Multimodal — needsPngTranscode flags HEIC/AVIF/BMP/TIFF and skips PNG/JPEG/WebP", async () => {
    expect(needsPngTranscode("IMG_1234.HEIC", "image/heic")).toBe(true);
    expect(needsPngTranscode("photo.heif", "application/octet-stream")).toBe(true);
    expect(needsPngTranscode("hero.avif", "image/avif")).toBe(true);
    expect(needsPngTranscode("bitmap.bmp", "image/bmp")).toBe(true);
    expect(needsPngTranscode("scan.tiff", "image/tiff")).toBe(true);
    expect(needsPngTranscode("screen.png", "image/png")).toBe(false);
    expect(needsPngTranscode("photo.jpg", "image/jpeg")).toBe(false);
    expect(needsPngTranscode("banner.webp", "image/webp")).toBe(false);
  });

  th.test("Multimodal — transcodeImageToPng converts real BMP into valid PNG bytes", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-transcode-"));
    try {
      const src = path.join(tmp, "sample.bmp");
      const dst = path.join(tmp, "sample.png");
      await writeFile(src, makeMinimalBmp());
      const png = await transcodeImageToPng(src, dst, tmp);
      expect(png !== null).toBe(true);
      // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
      expect(png!.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  th.test("Multimodal — GeminiProvider sends native inlineData for audio & video and text for text attachments", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-gemini-mm-"));
    const origFetch = globalThis.fetch;
    let capturedBody: Record<string, unknown> | null = null;
    try {
      const wavPath = path.join(tmp, "clip.wav");
      await writeFile(wavPath, makeMinimalWav());

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Heard audio!" }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const gemini = new GeminiProvider({ apiKey: "test-key" });
      const res = await gemini.complete({
        messages: [
          {
            role: "user",
            content: "Listen to this audio",
            attachments: [
              {
                kind: "audio",
                mimeType: "audio/wav",
                dataBase64: "",
                name: "clip.wav",
                savedPath: ".harness/uploads/clip.wav",
                mediaFilePath: wavPath,
                textContent: "[Attached Audio File: clip.wav]",
              },
              {
                kind: "text",
                mimeType: "text/plain",
                dataBase64: "",
                name: "notes.txt",
                textContent: "hello world",
              },
            ],
          },
        ],
        tools: [],
      });

      expect(res.content).toBe("Heard audio!");
      const contents = (capturedBody as unknown as { contents: Array<{ parts: Array<Record<string, unknown>> }> }).contents;
      const parts = contents[0]!.parts;
      const inlineAudio = parts.find((p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "audio/wav");
      expect(Boolean(inlineAudio)).toBe(true);
      const textNote = parts.find((p) => typeof p.text === "string" && p.text.includes("hello world"));
      expect(Boolean(textNote)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  th.test("Multimodal — AnthropicProvider & OpenAIProvider emit text blocks (not image) for audio/video attachments", async () => {
    const origFetch = globalThis.fetch;
    let anthropicBody: Record<string, unknown> | null = null;
    let openaiBody: Record<string, unknown> | null = null;
    try {
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("anthropic")) {
          anthropicBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ content: [{ type: "text", text: "ok-claude" }], usage: { input_tokens: 5, output_tokens: 2 } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        openaiBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok-openai" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const audioMsg = {
        role: "user" as const,
        content: "Summarize this recording",
        attachments: [
          {
            kind: "audio" as const,
            mimeType: "audio/mpeg",
            dataBase64: "",
            name: "meeting.mp3",
            savedPath: ".harness/uploads/meeting.mp3",
            textContent: "[Attached Audio File: meeting.mp3]\nAuto-Transcript (whisper): Ship it!",
          },
        ],
      };

      const claude = new AnthropicProvider({ apiKey: "test-key" });
      await claude.complete({ messages: [audioMsg], tools: [] });
      const claudeBlocks = (anthropicBody as unknown as { messages: Array<{ content: Array<{ type: string; text?: string }> }> }).messages[0]!.content;
      expect(claudeBlocks.some((b) => b.type === "image")).toBe(false);
      expect(claudeBlocks.some((b) => b.type === "text" && b.text?.includes("Ship it!"))).toBe(true);

      const openai = new OpenAIProvider({ apiKey: "test-key" });
      await openai.complete({ messages: [audioMsg], tools: [] });
      const oaContent = (openaiBody as unknown as { messages: Array<{ content: string }> }).messages[0]!.content;
      expect(typeof oaContent).toBe("string");
      expect(oaContent.includes("Ship it!")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  th.test("Multimodal — probeAudioMetadata & formatAudioProbeSummary read WAV metadata", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-probe-"));
    try {
      const wavPath = path.join(tmp, "tone.wav");
      await writeFile(wavPath, makeMinimalWav());
      const info = await probeAudioMetadata(wavPath, tmp);
      if (info) {
        const summary = formatAudioProbeSummary(info);
        expect(summary.includes("16 kHz")).toBe(true);
        expect(summary.includes("Mono")).toBe(true);
      }

      // Gemini audio transcription fallback works cross-platform when only GEMINI_API_KEY is present
      const { transcribeAudioDetailed } = await import("../../src/agent/tools/media.ts");
      const origFetch = globalThis.fetch;
      try {
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "Hello from cross-platform mic" }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as typeof fetch;
        const tr = await transcribeAudioDetailed(wavPath, { geminiKey: "test-gemini-key" });
        expect(tr.ok).toBe(true);
        expect(tr.provider).toBe("gemini-audio");
        expect(tr.text).toBe("Hello from cross-platform mic");
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  th.test("Multimodal & Dec 2026 — Release identity, frontier models, MCP images, kernel sandbox, and /ship + /init", async () => {
    expect(APP_RELEASE_CODENAME).toBe("Prism");
    expect(APP_RELEASE_WAVELENGTH).toBe("532nm");
    expect(APP_RELEASE_DISPLAY).toBe(`v${APP_VERSION} — Prism · 532nm`);

    expect(resolveCapabilities("anthropic", "claude-opus-5-6").contextWindowTokens).toBe(1_000_000);
    expect(resolveCapabilities("anthropic", "claude-sonnet-5-6").vision).toBe(true);
    expect(resolveCapabilities("openai", "gpt-6.2-sol").contextWindowTokens).toBe(1_000_000);
    expect(resolveCapabilities("openai", "gpt-6.2-astra").maxOutputTokens).toBe(128_000);
    expect(resolveCapabilities("gemini", "gemini-4-neon").contextWindowTokens).toBe(2_000_000);
    expect(resolveCapabilities("xai", "grok-build-0.1").contextWindowTokens).toBe(256_000);
    expect(resolveCapabilities("xai", "grok-4.7").contextWindowTokens).toBe(1_000_000);

    // Hardened macOS Seatbelt sandbox blocks credential dirs + network + outside writes
    const sb = buildKernelSandboxCommand("echo ok", "/tmp/ws", {
      platform: "darwin",
      homeDir: "/Users/tester",
    });
    expect(sb.includes("/usr/bin/sandbox-exec")).toBe(true);
    expect(sb.includes("(deny network*)")).toBe(true);
    expect(sb.includes("/Users/tester/.ssh")).toBe(true);
    expect(sb.includes("/Users/tester/.aws")).toBe(true);

    // MCP image forwarding saves image, emits media_output, and sets metadata.attachment
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-mcp-img-"));
    const origHome = process.env.HOME;
    process.env.HOME = tmp;
    try {
      const fakeClient = {
        request: async <T>(method: string): Promise<T> => {
          if (method === "tools/list") {
            return { tools: [{ name: "screenshot", description: "Take screenshot" }] } as T;
          }
          return {
            content: [
              { type: "text", text: "Captured page" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" },
            ],
          } as T;
        },
      };
      const tools = await loadMcpTools("browser", fakeClient);
      const events: unknown[] = [];
      const out = await tools[0]!.execute({}, { workspaceDir: tmp, sessionId: "s1", depth: 0, emit: (e) => events.push(e) });
      const resObj = out as { content: string; metadata?: { attachment?: { kind?: string; mimeType?: string } } };
      expect(resObj.content.includes("Captured page")).toBe(true);
      expect(resObj.content.includes("attached visually")).toBe(true);
      expect(resObj.metadata?.attachment?.kind).toBe("image");
      expect(resObj.metadata?.attachment?.mimeType).toBe("image/png");
      expect(events.length).toBe(1);

      // Built-in /ship and /init slash commands
      const cmds = await discoverSlashCommands(tmp);
      expect(cmds.some((c) => c.name === "ship")).toBe(true);
      expect(cmds.some((c) => c.name === "init")).toBe(true);
      const expanded = await expandSlashCommand("/ship fix login race", tmp);
      expect(expanded.matched).toBe(true);
      expect(expanded.expandedPrompt.includes("fix login race")).toBe(true);

      // generate_image accepts remote https:// sourceImage URLs (no ENOENT workspace join)
      // and honestly refuses fake edits on text-only fallback providers
      const { generateImageTool } = await import("../../src/agent/tools/media.ts");
      const origFetch = globalThis.fetch;
      const origOpenAi = process.env.OPENAI_API_KEY;
      let downloadedUrl = "";
      try {
        process.env.OPENAI_API_KEY = "test-openai-key";
        globalThis.fetch = (async (url: unknown) => {
          const u = String(url);
          if (u.startsWith("https://images.unsplash.com/")) {
            downloadedUrl = u;
            return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
              status: 200,
              headers: { "Content-Type": "image/jpeg" },
            });
          }
          return new Response(
            JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as typeof fetch;
        const imgOut = (await generateImageTool.execute(
          { prompt: "Make it golden hour", sourceImage: "https://images.unsplash.com/photo-123?auto=format" },
          { workspaceDir: tmp, sessionId: "s1", depth: 0 },
        )) as { content: string; isError?: boolean };
        expect(Boolean(imgOut.isError)).toBe(false);
        expect(downloadedUrl).toBe("https://images.unsplash.com/photo-123?auto=format");
        expect(imgOut.content.includes("Edited image saved")).toBe(true);

        // Text-only fallback (Pollinations) must honestly refuse sourceImage editing instead of faking it
        delete process.env.OPENAI_API_KEY;
        const origGemKey = process.env.GEMINI_API_KEY;
        const origFalKey = process.env.FAL_KEY;
        const origRepKey = process.env.REPLICATE_API_TOKEN;
        delete process.env.GEMINI_API_KEY;
        delete process.env.FAL_KEY;
        delete process.env.REPLICATE_API_TOKEN;
        const fakeEditOut = (await generateImageTool.execute(
          { prompt: "Edit this", sourceImage: "https://images.unsplash.com/photo-123?auto=format" },
          { workspaceDir: tmp, sessionId: "s1", depth: 0 },
        )) as { content: string; isError?: boolean };
        if (origGemKey !== undefined) process.env.GEMINI_API_KEY = origGemKey;
        if (origFalKey !== undefined) process.env.FAL_KEY = origFalKey;
        if (origRepKey !== undefined) process.env.REPLICATE_API_TOKEN = origRepKey;
        expect(Boolean(fakeEditOut.isError)).toBe(true);
        expect(fakeEditOut.content.includes("edit-capable provider")).toBe(true);

        // generate_video generates real MP4 via fal.ai when FAL_KEY is present, and never silently fakes a slideshow
        const { generateVideoTool } = await import("../../src/agent/tools/media.ts");
        const origFal = process.env.FAL_KEY;
        const origGem = process.env.GEMINI_API_KEY;
        try {
          delete process.env.GEMINI_API_KEY;
          process.env.FAL_KEY = "test-fal-key";
          globalThis.fetch = (async (url: unknown) => {
            const u = String(url);
            if (u.includes("fal.run")) {
              return new Response(JSON.stringify({ video: { url: "https://cdn.fal.media/clip.mp4" } }), { status: 200 });
            }
            return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), {
              status: 200,
              headers: { "Content-Type": "video/mp4" },
            });
          }) as typeof fetch;
          const vidEvents: unknown[] = [];
          const vidOut = (await generateVideoTool.execute(
            { prompt: "A cinematic 5-second shot of ocean waves at dusk", durationSeconds: 5 },
            { workspaceDir: tmp, sessionId: "s1", depth: 0, emit: (e) => vidEvents.push(e) },
          )) as { content: string; isError?: boolean };
          expect(Boolean(vidOut.isError)).toBe(false);
          expect(vidOut.content.includes("fal.ai Kling")).toBe(true);
          // Emits ONLY clean media_output (no duplicate artifact_created card)
          expect(vidEvents.length).toBe(1);
        } finally {
          if (origFal !== undefined) process.env.FAL_KEY = origFal;
          else delete process.env.FAL_KEY;
          if (origGem !== undefined) process.env.GEMINI_API_KEY = origGem;
        }
      } finally {
        globalThis.fetch = origFetch;
        if (origOpenAi !== undefined) process.env.OPENAI_API_KEY = origOpenAi;
        else delete process.env.OPENAI_API_KEY;
      }
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });
}
