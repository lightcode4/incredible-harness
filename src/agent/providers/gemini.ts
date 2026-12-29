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

const GEMINI_VALID_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object"]);

function resolveLocalRef(
  ref: string,
  root: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!ref.startsWith("#/")) return null;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== "object" || !(part in (cur as Record<string, unknown>))) {
      return null;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur && typeof cur === "object" && !Array.isArray(cur)
    ? (cur as Record<string, unknown>)
    : null;
}

/**
 * Recursively sanitize a JSON Schema (e.g. from MCP / Zod) into the strict
 * subset accepted by Google Gemini's `functionDeclarations[].parameters` proto.
 *
 * Strips unsupported Draft-7+ keywords ($schema, additionalProperties, const,
 * exclusiveMinimum, propertyNames, uniqueItems, if/then/else, $defs, etc.)
 * and normalizes union `type: [...]` arrays and tuple `items: [...]` arrays.
 */
export function sanitizeGeminiSchema(
  schema: unknown,
  root?: Record<string, unknown>,
  seenRefs: Set<string> = new Set(),
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "string" };
  }
  const raw = schema as Record<string, unknown>;
  const rootObj = root ?? raw;

  // Resolve local $ref (#/$defs/... or #/definitions/...)
  if (typeof raw.$ref === "string") {
    if (seenRefs.has(raw.$ref)) {
      return { type: "object" };
    }
    const target = resolveLocalRef(raw.$ref, rootObj);
    if (target) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(raw.$ref);
      const merged: Record<string, unknown> = { ...target };
      if (typeof raw.description === "string" && !merged.description) {
        merged.description = raw.description;
      }
      return sanitizeGeminiSchema(merged, rootObj, nextSeen);
    }
    return { type: "object" };
  }

  // Handle allOf by merging object branches
  if (Array.isArray(raw.allOf) && raw.allOf.length > 0) {
    const mergedProps: Record<string, unknown> = {};
    const mergedReq = new Set<string>();
    let firstDesc = typeof raw.description === "string" ? raw.description : undefined;
    for (const branch of raw.allOf) {
      const clean = sanitizeGeminiSchema(branch, rootObj, seenRefs);
      if (!firstDesc && typeof clean.description === "string") firstDesc = clean.description;
      if (clean.properties && typeof clean.properties === "object") {
        Object.assign(mergedProps, clean.properties);
      }
      if (Array.isArray(clean.required)) {
        for (const r of clean.required) if (typeof r === "string") mergedReq.add(r);
      }
    }
    if (Object.keys(mergedProps).length > 0) {
      const out: Record<string, unknown> = { type: "object", properties: mergedProps };
      if (mergedReq.size > 0) out.required = Array.from(mergedReq);
      if (firstDesc) out.description = firstDesc;
      return out;
    }
    return sanitizeGeminiSchema(raw.allOf[0], rootObj, seenRefs);
  }

  // Handle anyOf / oneOf
  const unionBranches = Array.isArray(raw.anyOf)
    ? raw.anyOf
    : Array.isArray(raw.oneOf)
      ? raw.oneOf
      : null;
  if (unionBranches && unionBranches.length > 0) {
    const nonNull: Record<string, unknown>[] = [];
    let hasNull = false;
    for (const branch of unionBranches) {
      if (branch && typeof branch === "object" && !Array.isArray(branch)) {
        const b = branch as Record<string, unknown>;
        if (b.type === "null" || (b.const === null && "const" in b)) {
          hasNull = true;
          continue;
        }
      }
      nonNull.push(sanitizeGeminiSchema(branch, rootObj, seenRefs));
    }
    if (nonNull.length === 1) {
      const single = { ...nonNull[0]! };
      if (hasNull) single.nullable = true;
      if (typeof raw.description === "string" && !single.description) {
        single.description = raw.description;
      }
      return single;
    }
    if (nonNull.length > 1) {
      const out: Record<string, unknown> = { anyOf: nonNull };
      if (hasNull) out.nullable = true;
      if (typeof raw.description === "string") out.description = raw.description;
      return out;
    }
    return { type: "string", nullable: true };
  }

  const out: Record<string, unknown> = {};
  if (typeof raw.description === "string" && raw.description.length > 0) {
    out.description = raw.description;
  }
  if (raw.nullable === true) {
    out.nullable = true;
  }

  // Handle `const` (unsupported by Gemini proto)
  if ("const" in raw) {
    const val = raw.const;
    if (typeof val === "string") {
      out.type = "string";
      out.enum = [val];
    } else if (typeof val === "number") {
      out.type = Number.isInteger(val) ? "integer" : "number";
      out.description = out.description ? `${out.description} (must be ${val})` : `Must be ${val}`;
    } else if (typeof val === "boolean") {
      out.type = "boolean";
      out.description = out.description ? `${out.description} (must be ${val})` : `Must be ${val}`;
    } else if (val === null) {
      out.type = "string";
      out.nullable = true;
    } else {
      out.type = "string";
    }
    return out;
  }

  // Normalize `type` (Gemini rejects array-valued `type: ["string", "null"]`)
  let resolvedType: string | undefined;
  if (typeof raw.type === "string") {
    const lower = raw.type.toLowerCase();
    if (lower === "null") {
      out.nullable = true;
      resolvedType = "string";
    } else if (GEMINI_VALID_TYPES.has(lower)) {
      resolvedType = lower;
    }
  } else if (Array.isArray(raw.type)) {
    const nonNullTypes: string[] = [];
    for (const entry of raw.type) {
      if (typeof entry !== "string") continue;
      const lower = entry.toLowerCase();
      if (lower === "null") {
        out.nullable = true;
      } else if (GEMINI_VALID_TYPES.has(lower)) {
        nonNullTypes.push(lower);
      }
    }
    resolvedType = nonNullTypes[0] ?? "string";
  }

  // Infer type if omitted
  if (!resolvedType) {
    if (raw.properties && typeof raw.properties === "object") {
      resolvedType = "object";
    } else if (raw.items !== undefined) {
      resolvedType = "array";
    } else if (Array.isArray(raw.enum)) {
      resolvedType = "string";
    } else {
      resolvedType = "string";
    }
  }
  out.type = resolvedType;

  // Handle `enum` (Gemini requires string[] with type: "string")
  if (Array.isArray(raw.enum) && raw.enum.length > 0) {
    const strValues = raw.enum
      .filter((v) => v !== null && v !== undefined)
      .map((v) => String(v));
    if (strValues.length > 0 && resolvedType === "string") {
      out.enum = Array.from(new Set(strValues));
    }
  }

  // Supported type-specific constraints
  if (resolvedType === "string") {
    if (typeof raw.format === "string" && ["enum", "date-time"].includes(raw.format)) {
      out.format = raw.format;
    }
    if (typeof raw.minLength === "number" && Number.isFinite(raw.minLength)) {
      out.minLength = String(Math.max(0, Math.trunc(raw.minLength)));
    }
    if (typeof raw.maxLength === "number" && Number.isFinite(raw.maxLength)) {
      out.maxLength = String(Math.max(0, Math.trunc(raw.maxLength)));
    }
    if (typeof raw.pattern === "string") {
      out.pattern = raw.pattern;
    }
  } else if (resolvedType === "number" || resolvedType === "integer") {
    if (typeof raw.minimum === "number" && Number.isFinite(raw.minimum)) {
      out.minimum = raw.minimum;
    }
    if (typeof raw.maximum === "number" && Number.isFinite(raw.maximum)) {
      out.maximum = raw.maximum;
    }
  } else if (resolvedType === "array") {
    if (Array.isArray(raw.items)) {
      // Tuple schema -> Gemini only accepts a single Schema object for `items`
      out.items = raw.items.length > 0
        ? sanitizeGeminiSchema(raw.items[0], rootObj, seenRefs)
        : { type: "string" };
    } else if (raw.items && typeof raw.items === "object") {
      out.items = sanitizeGeminiSchema(raw.items, rootObj, seenRefs);
    } else {
      out.items = { type: "string" };
    }
    if (typeof raw.minItems === "number" && Number.isFinite(raw.minItems)) {
      out.minItems = String(Math.max(0, Math.trunc(raw.minItems)));
    }
    if (typeof raw.maxItems === "number" && Number.isFinite(raw.maxItems)) {
      out.maxItems = String(Math.max(0, Math.trunc(raw.maxItems)));
    }
  } else if (resolvedType === "object") {
    const cleanProps: Record<string, unknown> = {};
    if (raw.properties && typeof raw.properties === "object" && !Array.isArray(raw.properties)) {
      for (const [k, v] of Object.entries(raw.properties as Record<string, unknown>)) {
        cleanProps[k] = sanitizeGeminiSchema(v, rootObj, seenRefs);
      }
    }
    out.properties = cleanProps;
    if (Array.isArray(raw.required)) {
      const validReq = raw.required.filter(
        (r): r is string => typeof r === "string" && r in cleanProps,
      );
      if (validReq.length > 0) out.required = validReq;
    }
  }

  return out;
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
          functionDeclarations: request.tools.map((t) => {
            const sanitized = sanitizeGeminiSchema(t.parameters);
            const props =
              sanitized.properties && typeof sanitized.properties === "object"
                ? (sanitized.properties as Record<string, unknown>)
                : {};
            const decl: Record<string, unknown> = {
              name: t.name,
              description: t.description,
            };
            if (Object.keys(props).length > 0 || sanitized.type !== "object") {
              decl.parameters = sanitized;
            }
            return decl;
          }),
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
