/**
 * Native vision bridge.
 *
 * When the active model is text-only (DeepSeek, Qwen-coder, Codestral, a GGUF
 * without an mmproj projector, …) and a user turn carries image attachments,
 * the harness would otherwise drop the images with a "switch to a vision model"
 * note. The bridge instead transcribes each image to text with a configurable
 * OpenAI-compatible vision model and substitutes that text in place, so a
 * text-only "brain" can still reason about what the image shows.
 *
 * Built in — no third-party plugin. Fully configurable via `harness.config.json`
 * (`visionBridge`) or environment variables, with a privacy-preserving local
 * (Ollama) path and fail-open behaviour so a dead endpoint never breaks a run.
 */
import { createHash } from "node:crypto";
import type { ImageAttachment } from "./types.ts";

/** Resolved, ready-to-use bridge configuration. */
export interface VisionBridgeConfig {
  /** Master switch. When false the bridge is skipped and images fall back to the old strip-and-note. */
  enabled: boolean;
  /** OpenAI-compatible base URL; `/chat/completions` is appended. */
  baseURL: string;
  /** Vision model id at the endpoint. */
  model: string;
  /** Bearer key for the endpoint (empty for local/anonymous). */
  apiKey: string;
  /** Skip the Authorization header entirely (registration-free or local endpoints). */
  anonymous: boolean;
  /** Per-image request timeout (ms). */
  timeoutMs: number;
  /** Output token cap for the transcription. */
  maxTokens: number;
  /** Text marker prepended to each substituted transcription. */
  marker: string;
  /** "placeholder" keeps the turn alive with a failure note; "error" throws. */
  failureMode: "placeholder" | "error";
}

/** User-supplied (all optional) shape from config or callers. */
export type VisionBridgeConfigInput = Partial<VisionBridgeConfig>;

const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
// V4.1-Flash reads images natively; the retired vision-exp name only forwards here.
const DEFAULT_MODEL = "deepseek-flash";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_MARKER = "[image transcription]";
const CACHE_CAP = 200;

const TRANSCRIBE_PROMPT = [
  "You transcribe an image into text for a text-only model that cannot see it.",
  "Produce a faithful, complete rendition covering:",
  "1. All visible text, verbatim, in its original language (OCR).",
  "2. Overall layout and structure (sections, positioning, hierarchy).",
  "3. Notable visual elements: objects, people, colours, icons, UI, charts/tables and their data.",
  "4. Any other detail that matters (style, logos, numbers, timestamps, URLs).",
  "Prefer completeness over brevity. Output only the transcription, no preamble.",
].join("\n");

function isLocalEndpoint(baseURL: string): boolean {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(baseURL.trim());
}

/**
 * Merge an optional config object with environment fallbacks into a usable
 * `VisionBridgeConfig`. Key resolution order: explicit `apiKey` →
 * `$VISION_API_KEY` → `$DASHSCOPE_API_KEY` → `$DEEPSEEK_API_KEY`. The bridge is
 * enabled by default once a key is resolvable (or the endpoint is local /
 * anonymous), unless `enabled` is set explicitly.
 */
export function resolveVisionBridgeConfig(
  input?: VisionBridgeConfigInput,
  env: Record<string, string | undefined> = process.env,
): VisionBridgeConfig {
  const cfg = input ?? {};
  const baseURL = (cfg.baseURL || env.VISION_BRIDGE_BASE_URL || DEFAULT_BASE_URL).trim();
  const apiKey = (
    cfg.apiKey ||
    env.VISION_API_KEY ||
    env.DASHSCOPE_API_KEY ||
    env.DEEPSEEK_API_KEY ||
    ""
  ).trim();
  const anonymous = cfg.anonymous ?? isLocalEndpoint(baseURL);
  const hasCredsOrLocal = Boolean(apiKey) || anonymous || isLocalEndpoint(baseURL);
  const envEnabled = env.VISION_BRIDGE_ENABLED;
  const enabled =
    cfg.enabled ??
    (envEnabled !== undefined ? /^(1|true|yes|on)$/i.test(envEnabled) : hasCredsOrLocal);
  return {
    enabled,
    baseURL,
    model: (cfg.model || env.VISION_BRIDGE_MODEL || DEFAULT_MODEL).trim(),
    apiKey,
    anonymous,
    timeoutMs: cfg.timeoutMs && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS,
    maxTokens: cfg.maxTokens && cfg.maxTokens > 0 ? cfg.maxTokens : DEFAULT_MAX_TOKENS,
    marker: cfg.marker || DEFAULT_MARKER,
    failureMode: cfg.failureMode === "error" ? "error" : "placeholder",
  };
}

/** True when an attachment is a raw image the model would need vision to read. */
export function isImageAttachment(att: ImageAttachment): boolean {
  return (
    att.kind !== "text" &&
    att.kind !== "pdf" &&
    att.mimeType !== "application/pdf" &&
    (!att.mimeType || att.mimeType.startsWith("image/")) &&
    Boolean(att.dataBase64)
  );
}

const transcriptionCache = new Map<string, string>();

/** Transcribe one image to text via the configured OpenAI-compatible vision endpoint. */
export async function transcribeImage(
  att: Pick<ImageAttachment, "dataBase64" | "mimeType" | "name">,
  config: VisionBridgeConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const cacheKey = createHash("sha256")
    .update(`${config.baseURL}|${config.model}|${att.dataBase64}`)
    .digest("hex");
  const cached = transcriptionCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const url = `${config.baseURL.replace(/\/+$/, "")}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.apiKey && !config.anonymous
          ? { authorization: `Bearer ${config.apiKey}` }
          : {}),
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: config.maxTokens,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: TRANSCRIBE_PROMPT },
              {
                type: "image_url",
                image_url: {
                  url: `data:${att.mimeType || "image/png"};base64,${att.dataBase64}`,
                },
              },
            ],
          },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`vision bridge: ${res.status} at ${url}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      throw new Error("vision bridge: endpoint returned an empty transcription");
    }
    const out = text.trim();
    if (transcriptionCache.size >= CACHE_CAP) {
      const oldest = transcriptionCache.keys().next().value;
      if (oldest !== undefined) transcriptionCache.delete(oldest);
    }
    transcriptionCache.set(cacheKey, out);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

export interface BridgeHooks {
  onStart?: (name: string | undefined) => void;
  onError?: (name: string | undefined, error: string) => void;
  fetchImpl?: typeof fetch;
}

export interface BridgeResult {
  attachments: ImageAttachment[];
  transcribed: number;
  failed: number;
}

/**
 * Replace every image attachment with a `kind:"text"` attachment holding its
 * transcription. Non-image attachments (text, pdf) pass through untouched.
 * With `failureMode:"placeholder"` a failed image becomes a short failure note
 * so the turn continues; with `"error"` the first failure throws.
 */
export async function bridgeImageAttachments(
  attachments: ImageAttachment[],
  config: VisionBridgeConfig,
  hooks?: BridgeHooks,
): Promise<BridgeResult> {
  const out: ImageAttachment[] = [];
  let transcribed = 0;
  let failed = 0;
  for (const att of attachments) {
    if (!isImageAttachment(att)) {
      out.push(att);
      continue;
    }
    const label = att.name ?? "image";
    hooks?.onStart?.(att.name);
    try {
      const text = await transcribeImage(att, config, hooks?.fetchImpl);
      transcribed += 1;
      out.push({
        kind: "text",
        mimeType: "text/plain",
        dataBase64: "",
        name: label,
        textContent: `${config.marker} "${label}"\n${text}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      hooks?.onError?.(att.name, msg);
      if (config.failureMode === "error") throw err;
      failed += 1;
      out.push({
        kind: "text",
        mimeType: "text/plain",
        dataBase64: "",
        name: label,
        textContent: `[image transcription failed for "${label}": ${msg}]`,
      });
    }
  }
  return { attachments: out, transcribed, failed };
}
