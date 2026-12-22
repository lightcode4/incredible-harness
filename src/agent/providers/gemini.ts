import { readFile, stat } from "node:fs/promises";
import { providerFetch } from "../provider-errors.ts";
import type {
  ImageAttachment,
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderResponse,
  ToolCall,
} from "../types.ts";

export interface GeminiProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}

const GEMINI_INLINE_MAX_BYTES = 15 * 1024 * 1024; // 15 MB inline threshold; larger files use Gemini Files API
const GEMINI_NATIVE_MEDIA_MIMES = new Set([
  // Images
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  // Documents
  "application/pdf",
  // Audio (native Gemini multimodal)
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/m4a",
  "audio/aac",
  "audio/flac",
  "audio/ogg",
  "audio/opus",
  "audio/webm",
  // Video (native Gemini multimodal)
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "video/avi",
  "video/x-msvideo",
  "video/mpeg",
  "video/3gpp",
]);

interface CachedGeminiFile {
  fileUri: string;
  mimeType: string;
  expiresAt: number;
}

const geminiFileCache = new Map<string, CachedGeminiFile>();

function normalizeGeminiMime(att: ImageAttachment): string {
  const m = (att.mimeType || "").toLowerCase().split(";")[0]!.trim();
  if (m === "audio/m4a") return "audio/mp4";
  if (m === "audio/x-wav") return "audio/wav";
  if (m === "video/x-msvideo") return "video/avi";
  return m || "application/octet-stream";
}

async function uploadToGeminiFilesApi(
  buf: Buffer,
  mimeType: string,
  displayName: string,
  apiKey: string,
  baseUrl: string,
  cacheKey?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (cacheKey) {
    const cached = geminiFileCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.fileUri;
    }
  }
  try {
    const origin = new URL(baseUrl).origin;
    const startUrl = `${origin}/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`;
    const startRes = await fetch(startUrl, {
      method: "POST",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(buf.byteLength),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
      signal,
    });
    if (!startRes.ok) return null;
    const uploadUrl = startRes.headers.get("x-goog-upload-url");
    if (!uploadUrl) return null;

    const uploadRes = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        "Content-Length": String(buf.byteLength),
        "X-Goog-Upload-Offset": "0",
        "X-Goog-Upload-Command": "upload, finalize",
      },
      body: new Uint8Array(buf),
      signal,
    });
    if (!uploadRes.ok) return null;
    const uploaded = (await uploadRes.json()) as {
      file?: { name?: string; uri?: string; state?: string };
    };
    const fileUri = uploaded.file?.uri;
    const fileName = uploaded.file?.name;
    let state = uploaded.file?.state;
    if (!fileUri) return null;

    // Poll until video/audio processing completes (ACTIVE)
    if (state === "PROCESSING" && fileName) {
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const pollRes = await fetch(`${baseUrl}/${fileName}?key=${encodeURIComponent(apiKey)}`, { signal });
        if (!pollRes.ok) break;
        const pollData = (await pollRes.json()) as { state?: string };
        state = pollData.state;
        if (state === "ACTIVE") break;
        if (state === "FAILED") return null;
      }
    }

    if (cacheKey) {
      // Gemini Files API retains uploaded files for 48 hours; cache for 6 hours
      geminiFileCache.set(cacheKey, {
        fileUri,
        mimeType,
        expiresAt: Date.now() + 6 * 60 * 60 * 1000,
      });
    }
    return fileUri;
  } catch {
    return null;
  }
}

async function resolveAttachmentBuffer(att: ImageAttachment): Promise<{ buf: Buffer; cacheKey?: string } | null> {
  if (att.mediaFilePath) {
    try {
      const [st, buf] = await Promise.all([stat(att.mediaFilePath), readFile(att.mediaFilePath)]);
      if (buf.byteLength > 0) {
        return { buf, cacheKey: `${att.mediaFilePath}:${st.size}:${Math.round(st.mtimeMs)}` };
      }
    } catch {
      // fall back to inline base64
    }
  }
  if (att.dataBase64) {
    const buf = Buffer.from(att.dataBase64, "base64");
    if (buf.byteLength > 0) return { buf };
  }
  return null;
}

async function buildGeminiContents(
  messages: Message[],
  apiKey: string,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];

  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "assistant") {
      const parts: unknown[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
      }
      contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const part = {
        functionResponse: {
          name: m.toolName ?? "tool",
          response: { result: m.content, isError: m.isError ?? false },
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user") {
        prev.parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
      }
    } else {
      const parts: unknown[] = [{ text: m.content }];
      for (const att of m.attachments ?? []) {
        const mimeType = normalizeGeminiMime(att);
        const isNativeMedia =
          att.kind === "image" ||
          att.kind === "pdf" ||
          att.kind === "audio" ||
          att.kind === "video" ||
          GEMINI_NATIVE_MEDIA_MIMES.has(mimeType);

        if (att.kind === "text" || !isNativeMedia) {
          if (att.textContent) {
            parts.push({
              text: `\n<attached_file name="${att.name ?? "file"}">\n${att.textContent}\n</attached_file>`,
            });
          }
          continue;
        }

        // Native Gemini multimodal passthrough (images, PDFs, audio, video)
        const resolved = await resolveAttachmentBuffer(att);
        if (resolved && GEMINI_NATIVE_MEDIA_MIMES.has(mimeType)) {
          if (resolved.buf.byteLength <= GEMINI_INLINE_MAX_BYTES) {
            parts.push({
              inlineData: {
                mimeType,
                data: att.dataBase64 || resolved.buf.toString("base64"),
              },
            });
            if ((att.kind === "audio" || att.kind === "video") && att.savedPath) {
              parts.push({
                text: `[Native ${att.kind} attached: ${att.name ?? "media"} (${mimeType}), saved at ${att.savedPath}]`,
              });
            }
            continue;
          }
          // > 15 MB -> upload via Gemini Files API
          const fileUri = await uploadToGeminiFilesApi(
            resolved.buf,
            mimeType,
            att.name ?? "media",
            apiKey,
            baseUrl,
            resolved.cacheKey,
            signal,
          );
          if (fileUri) {
            parts.push({ fileData: { mimeType, fileUri } });
            if (att.savedPath) {
              parts.push({
                text: `[Native ${att.kind ?? "media"} attached via Gemini Files API: ${att.name ?? "media"} (${mimeType}), saved at ${att.savedPath}]`,
              });
            }
            continue;
          }
        }

        // Graceful fallback to extracted text / metadata if binary read or Files API upload failed
        if (att.textContent) {
          parts.push({
            text: `\n<attached_file name="${att.name ?? "file"}">\n${att.textContent}\n</attached_file>`,
          });
        } else if (att.dataBase64) {
          parts.push({
            inlineData: { mimeType, data: att.dataBase64 },
          });
        }
      }
      contents.push({ role: "user", parts });
    }
  }

  return contents;
}

/**
 * Google Gemini REST API provider (zero-dependency fetch implementation).
 */
export class GeminiProvider implements LLMProvider {
  readonly name = "gemini";
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: GeminiProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? "";
    this.baseUrl = (
      options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    this.defaultModel = options.defaultModel ?? process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const model = request.model ?? this.defaultModel;
    const body: Record<string, unknown> = {
      contents: await buildGeminiContents(request.messages, this.apiKey, this.baseUrl, request.signal),
    };
    if (request.systemPrompt) {
      body.systemInstruction = { parts: [{ text: request.systemPrompt }] };
    }
    if (request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }
    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const res = await providerFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: request.signal,
    }, { provider: "Google Gemini", baseUrl: this.baseUrl, model });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini API error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    let content = "";
    const toolCalls: ToolCall[] = [];
    let callCounter = 0;

    for (const part of data.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) content += part.text;
      if (part.functionCall) {
        toolCalls.push({
          id: `gemini_call_${++callCounter}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
        });
      }
    }

    const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 0;

    return {
      content,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: data.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens,
      },
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      raw: data,
    };
  }
}
