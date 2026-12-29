import { spawn, type ChildProcess } from "node:child_process";
import { access, readdir, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type {
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderResponse,
  ProviderToolSpec,
  StreamChunk,
  ToolCall,
} from "../types.ts";
import {
  isImageInputUnsupportedError,
  isKnownTextOnlyModel,
  markModelNoImage,
  OpenAIProvider,
} from "./openai.ts";
import {
  buildLlamaServerArgs,
  findCompanionDraftModel,
  findCompanionMmproj,
  resolveLlamaServerBinary,
  resolvePackagedResourcesDir,
  type LlamaKvCacheQuant,
} from "./llamacpp-runtime.ts";
import {
  getResidentModelManager,
  type ResidentHandle,
  type ResidentLease,
  type ResidentModelManager,
} from "./resident-models.ts";
import {
  isMoEFromMetadata,
  readGgufMetadata,
  recommendedGpuLayers,
  type GgufMetadata,
} from "./gguf-metadata.ts";
import { detectGpu, planGpuOffload } from "./gpu-detect.ts";
import { planAppleSiliconTuning, type AppleSiliconTuning } from "./apple-silicon.ts";

export interface LocalModelEntry {
  id: string;
  source: "ollama" | "lmstudio" | "huggingface" | "gguf-file" | "server";
  path?: string;
  baseUrl?: string;
  sizeBytes?: number;
}

export interface LocalServerStatus {
  name: string;
  /** Human-facing engine label ("ollama", "lmstudio", …). */
  provider?: string;
  baseUrl: string;
  online: boolean;
  models: string[];
}

/**
 * Wraps any LLMProvider to support prompt-based `<tool_call>` JSON parsing for
 * smaller/older local models that don't support native function-calling APIs.
 */
export function buildPromptToolsInstruction(tools: ProviderToolSpec[]): string {
  if (tools.length === 0) return "";
  const specs = tools
    .map((t) => {
      const props = (t.parameters as { properties?: Record<string, { type?: string }>; required?: string[] })?.properties ?? {};
      const req = new Set((t.parameters as { required?: string[] })?.required ?? []);
      const sig = Object.entries(props)
        .map(([k, v]) => `${k}${req.has(k) ? "" : "?"}:${v?.type ?? "any"}`)
        .join(", ");
      const desc = (t.description ?? "").split(".")[0]?.slice(0, 90) ?? "";
      return `- ${t.name}(${sig}): ${desc}`;
    })
    .join("\n");

  return [
    "\n\nAvailable tools:",
    specs,
    'To call a tool, output: <tool_call>{"name":"tool_name","arguments":{"key":"value"}}</tool_call>',
    "If no tool is needed, reply directly in plain text.",
  ].join("\n");
}

export function parsePromptToolCalls(text: string): {
  cleanContent: string;
  toolCalls: ToolCall[];
} {
  const toolCalls: ToolCall[] = [];
  let idx = 0;

  const tryPush = (rawJson: string): boolean => {
    const candidates = [
      rawJson.trim(),
      // Repair common local-LLM quirk: single-quoted JSON values like `"content": '{"a": 1}'`
      rawJson.trim().replace(/:\s*'((?:\\'|[^'])*)'/g, (_m, inner: string) => `: ${JSON.stringify(inner.replace(/\\'/g, "'"))}`),
    ];
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate) as {
          name?: string;
          arguments?: Record<string, unknown>;
          args?: Record<string, unknown>;
          parameters?: Record<string, unknown>;
        };
        if (parsed.name && typeof parsed.name === "string") {
          toolCalls.push({
            id: `local_tc_${++idx}`,
            name: parsed.name,
            arguments: parsed.arguments ?? parsed.args ?? parsed.parameters ?? {},
          });
          return true;
        }
      } catch {
        // Try next repaired candidate
      }
    }
    return false;
  };

  let cleanContent = text.replace(
    /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g,
    (match, inner: string) => (tryPush(inner) ? "" : match),
  );

  // Fallback 2: fenced JSON tool call objects
  if (toolCalls.length === 0) {
    cleanContent = cleanContent.replace(
      /```(?:json)?\s*\n?(\{[\s\S]*?\})\s*\n?```/g,
      (match, inner: string) => (tryPush(inner) ? "" : match),
    );
  }

  // Fallback 3: bare JSON tool call objects like {"name": "edit_file", "arguments": {...}}
  if (toolCalls.length === 0 && /"name"\s*:/.test(cleanContent)) {
    const trimmed = cleanContent.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      if (tryPush(trimmed)) {
        cleanContent = "";
      }
    } else {
      // Extract balanced top-level JSON objects containing "name"
      let i = 0;
      let rebuilt = "";
      while (i < cleanContent.length) {
        if (cleanContent[i] === "{") {
          let depth = 0;
          let inStr = false;
          let escaped = false;
          let j = i;
          for (; j < cleanContent.length; j++) {
            const ch = cleanContent[j]!;
            if (escaped) {
              escaped = false;
              continue;
            }
            if (ch === "\\" && inStr) {
              escaped = true;
              continue;
            }
            if (ch === '"') inStr = !inStr;
            else if (!inStr) {
              if (ch === "{") depth++;
              else if (ch === "}") {
                depth--;
                if (depth === 0) break;
              }
            }
          }
          if (depth === 0 && j < cleanContent.length) {
            const candidate = cleanContent.slice(i, j + 1);
            if (/"name"\s*:/.test(candidate) && tryPush(candidate)) {
              i = j + 1;
              continue;
            }
          }
        }
        rebuilt += cleanContent[i]!;
        i++;
      }
      cleanContent = rebuilt;
    }
  }

  return { cleanContent: cleanContent.trim(), toolCalls };
}

/**
 * Adapter that enables tool calling on ANY local model via XML `<tool_call>` prompting.
 */
export class PromptToolCallingAdapter implements LLMProvider {
  readonly name: string;
  readonly defaultModel: string;
  private readonly inner: LLMProvider;

  constructor(inner: LLMProvider) {
    this.inner = inner;
    this.name = `${inner.name}+prompt-tools`;
    this.defaultModel = inner.defaultModel;
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const toolPrompt = buildPromptToolsInstruction(request.tools);
    const systemPrompt = (request.systemPrompt ?? "") + toolPrompt;

    // Flatten tool messages into user observations for models without native tool roles
    const normalizedMessages: Message[] = request.messages.map((m) => {
      if (m.role === "tool") {
        return {
          role: "user",
          content: `<tool_result name="${m.toolName ?? "tool"}" error="${Boolean(m.isError)}">\n${m.content}\n</tool_result>`,
        };
      }
      if (m.role === "assistant" && m.toolCalls?.length) {
        const calls = m.toolCalls
          .map((tc) => `<tool_call>${JSON.stringify({ name: tc.name, arguments: tc.arguments })}</tool_call>`)
          .join("\n");
        return {
          role: "assistant",
          content: [m.content, calls].filter(Boolean).join("\n"),
        };
      }
      return m;
    });

    const resp = await this.inner.complete({
      ...request,
      systemPrompt,
      messages: normalizedMessages,
      tools: [],
    });

    const { cleanContent, toolCalls } = parsePromptToolCalls(resp.content);
    return {
      ...resp,
      content: cleanContent,
      toolCalls: toolCalls.length > 0 ? toolCalls : resp.toolCalls,
      stopReason: toolCalls.length > 0 ? "tool_use" : resp.stopReason,
    };
  }
}

export interface OllamaProviderOptions {
  baseUrl?: string;
  defaultModel?: string;
  keepAlive?: string;
  /** Optional Ollama `options.num_ctx` context window override. */
  numCtx?: number;
  /** Pass true to fall back to `<tool_call>` prompting instead of native Ollama tools. */
  promptToolCalling?: boolean;
  /** Custom fetch implementation for middleware, proxies, or offline testing. */
  fetchImpl?: typeof fetch;
}

function toOllamaMessages(
  systemPrompt: string | undefined,
  messages: Message[],
  opts?: { stripImages?: boolean; model?: string },
): unknown[] {
  const stripImages = Boolean(opts?.stripImages);
  const modelLabel = opts?.model || "this Ollama model";
  const out: unknown[] = [];
  if (systemPrompt) out.push({ role: "system", content: systemPrompt });

  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: m.content ?? "",
        tool_calls: m.toolCalls.map((tc) => ({
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
    } else if (m.role === "tool") {
      out.push({ role: "tool", content: m.content });
    } else if (m.role === "user" && m.attachments?.length) {
      const textParts: string[] = [m.content];
      const images: string[] = [];
      for (const att of m.attachments) {
        if ((att.kind === "pdf" || att.mimeType === "application/pdf") && att.textContent) {
          textParts.push(`<attached_pdf name="${att.name ?? "document.pdf"}">\n${att.textContent}\n</attached_pdf>`);
        } else if (att.kind === "text" && att.textContent) {
          textParts.push(`<attached_file name="${att.name ?? "file"}">\n${att.textContent}\n</attached_file>`);
        } else if (att.dataBase64 && att.mimeType.startsWith("image/")) {
          if (stripImages) {
            textParts.push(
              `[Image attachment omitted: "${att.name ?? "image"}" (${att.mimeType}) — "${modelLabel}" does not support image input.]`,
            );
          } else {
            images.push(att.dataBase64);
          }
        }
      }
      const entry: Record<string, unknown> = { role: "user", content: textParts.join("\n\n") };
      if (images.length > 0) entry.images = images;
      out.push(entry);
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

/**
 * Native Ollama provider (`/api/chat`) with NDJSON streaming, native tool calling,
 * and local model listing (`/api/tags`).
 */
export class OllamaProvider implements LLMProvider {
  readonly name = "ollama";
  readonly defaultModel: string;
  readonly baseUrl: string;
  private readonly keepAlive?: string;
  private readonly numCtx?: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(
      /\/+$/,
      "",
    );
    this.defaultModel = options.defaultModel ?? process.env.OLLAMA_MODEL ?? "qwen2.5-coder:7b";
    this.keepAlive = options.keepAlive;
    this.numCtx = options.numCtx;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  /** List models currently downloaded in Ollama. */
  async listModels(): Promise<Array<{ name: string; size: number; modifiedAt: string }>> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/tags`);
    if (!res.ok) throw new Error(`Ollama /api/tags failed (${res.status})`);
    const data = (await res.json()) as {
      models?: Array<{ name: string; size?: number; modified_at?: string }>;
    };
    return (data.models ?? []).map((m) => ({
      name: m.name,
      size: m.size ?? 0,
      modifiedAt: m.modified_at ?? "",
    }));
  }

  private buildBody(
    request: ProviderRequest,
    stream: boolean,
    buildOpts?: { stripImages?: boolean },
  ): Record<string, unknown> {
    const model = request.model ?? this.defaultModel;
    const body: Record<string, unknown> = {
      model,
      messages: toOllamaMessages(request.systemPrompt, request.messages, {
        stripImages: buildOpts?.stripImages,
        model,
      }),
      stream,
    };
    if (this.keepAlive) body.keep_alive = this.keepAlive;
    if (request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }
    const opts: Record<string, unknown> = {};
    if (request.temperature !== undefined) opts.temperature = request.temperature;
    if (request.maxTokens !== undefined) opts.num_predict = request.maxTokens;
    if (this.numCtx !== undefined && this.numCtx > 0) opts.num_ctx = this.numCtx;
    if (Object.keys(opts).length > 0) body.options = opts;
    return body;
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const activeModel = request.model ?? this.defaultModel;
    const stripUpfront = isKnownTextOnlyModel(activeModel);
    let res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.buildBody(request, false, { stripImages: stripUpfront })),
      signal: request.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      const hadImages = request.messages.some((m) => m.attachments?.some((a) => a.mimeType?.startsWith("image/")));
      if (!stripUpfront && hadImages && isImageInputUnsupportedError(res.status, errText)) {
        markModelNoImage(activeModel);
        res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(this.buildBody(request, false, { stripImages: true })),
          signal: request.signal,
        });
        if (!res.ok) {
          throw new Error(`Ollama API error (${res.status}): ${await res.text()}`);
        }
      } else {
        throw new Error(`Ollama API error (${res.status}): ${errText}`);
      }
    }

    const data = (await res.json()) as {
      message?: {
        content?: string;
        thinking?: string;
        tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
      };
      prompt_eval_count?: number;
      eval_count?: number;
    };

    const rawContent = data.message?.content ?? "";
    const thinking = data.message?.thinking ?? "";
    const content = thinking && !rawContent.includes("<think>")
      ? `<think>${thinking}</think>\n${rawContent}`
      : rawContent;
    const toolCalls: ToolCall[] = (data.message?.tool_calls ?? []).map((tc, i) => ({
      id: `ollama_tc_${i + 1}`,
      name: tc.function.name,
      arguments: tc.function.arguments ?? {},
    }));

    const inputTokens = data.prompt_eval_count ?? 0;
    const outputTokens = data.eval_count ?? 0;

    return {
      content,
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      raw: data,
    };
  }

  async *stream(
    request: ProviderRequest,
  ): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const activeModel = request.model ?? this.defaultModel;
    const stripUpfront = isKnownTextOnlyModel(activeModel);
    let res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.buildBody(request, true, { stripImages: stripUpfront })),
      signal: request.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text();
      const hadImages = request.messages.some((m) => m.attachments?.some((a) => a.mimeType?.startsWith("image/")));
      if (!stripUpfront && hadImages && isImageInputUnsupportedError(res.status, errText)) {
        markModelNoImage(activeModel);
        res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(this.buildBody(request, true, { stripImages: true })),
          signal: request.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Ollama stream error (${res.status}): ${await res.text()}`);
        }
      } else {
        throw new Error(`Ollama stream error (${res.status}): ${errText}`);
      }
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let inThinking = false;
    const toolCalls: ToolCall[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let evalDurationNs = 0;
    let promptEvalDurationNs = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed: {
          message?: {
            content?: string;
            thinking?: string;
            tool_calls?: Array<{
              function: { name: string; arguments: Record<string, unknown> };
            }>;
          };
          prompt_eval_count?: number;
          eval_count?: number;
          eval_duration?: number;
          prompt_eval_duration?: number;
        };
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        if (parsed.message?.thinking) {
          if (!inThinking) {
            inThinking = true;
            content += "<think>";
            yield { type: "text_delta", text: "<think>" };
          }
          content += parsed.message.thinking;
          yield { type: "text_delta", text: parsed.message.thinking };
        }
        if (parsed.message?.content) {
          if (inThinking) {
            inThinking = false;
            content += "</think>\n";
            yield { type: "text_delta", text: "</think>\n" };
          }
          content += parsed.message.content;
          yield { type: "text_delta", text: parsed.message.content };
        }
        if (parsed.message?.tool_calls) {
          if (inThinking) {
            inThinking = false;
            content += "</think>\n";
            yield { type: "text_delta", text: "</think>\n" };
          }
          for (const tc of parsed.message.tool_calls) {
            const call: ToolCall = {
              id: `ollama_tc_${toolCalls.length + 1}`,
              name: tc.function.name,
              arguments: tc.function.arguments ?? {},
            };
            toolCalls.push(call);
            yield { type: "tool_call", toolCall: call };
          }
        }
        if (parsed.prompt_eval_count !== undefined) inputTokens = parsed.prompt_eval_count;
        if (parsed.eval_count !== undefined) outputTokens = parsed.eval_count;
        if (parsed.eval_duration !== undefined) evalDurationNs = parsed.eval_duration;
        if (parsed.prompt_eval_duration !== undefined) promptEvalDurationNs = parsed.prompt_eval_duration;
      }
    }
    if (inThinking) {
      inThinking = false;
      content += "</think>\n";
      yield { type: "text_delta", text: "</think>\n" };
    }

    const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    const tokPerSec =
      outputTokens > 0 && evalDurationNs > 0
        ? Number((outputTokens / (evalDurationNs / 1e9)).toFixed(1))
        : undefined;
    const response: ProviderResponse = {
      content,
      toolCalls,
      usage,
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      raw: {
        eval_count: outputTokens,
        eval_duration: evalDurationNs,
        prompt_eval_count: inputTokens,
        prompt_eval_duration: promptEvalDurationNs,
        tok_s: tokPerSec,
      },
    };

    yield { type: "usage", usage };
    yield { type: "done", response };
    return response;
  }
}

export interface LocalGgufProviderOptions {
  /** Absolute or relative path to a downloaded `.gguf` model file. */
  modelPath: string;
  /** Path to `llama-server` binary (default: auto-resolved from managed ~/.lightcode4/bin or PATH). */
  serverBinary?: string;
  /** Context window size passed via `-c` (default: 8192). */
  contextSize?: number;
  /** Number of GPU layers `-ngl` (default: 99 for Apple Silicon / CUDA offload). */
  gpuLayers?: number;
  /** Enable Flash Attention (`--flash-attn on`, default: true when supported). */
  flashAttention?: boolean;
  /** KV cache quantization (`f16` | `q8_0` | `q4_0`; default: `f16` unless specified). */
  kvCacheQuant?: LlamaKvCacheQuant;
  /** Optional explicit multimodal projector `.gguf` path (`--mmproj`). */
  mmprojPath?: string;
  /** Automatically pair sibling `*mmproj*.gguf` in the same folder when `mmprojPath` is unset (default: true). */
  autoDetectMmproj?: boolean;
  /** Startup readiness timeout in ms (default: 30000). */
  startupTimeoutMs?: number;
  /** Extra CLI flags passed to `llama-server`. */
  extraArgs?: string[];
  /** Enable `<tool_call>` prompt fallback instead of server Jinja tool calling. */
  promptToolCalling?: boolean;
  /** Optimization preset (auto | max_speed | long_context | moe_hybrid | safe). */
  speedPreset?: "auto" | "max_speed" | "long_context" | "moe_hybrid" | "safe";
  /** Prefill batch size `-b`. */
  batchSize?: number;
  /** Micro-batch size `-ub`. */
  ubatchSize?: number;
  /** `llama-server` slot count `-np` (undefined → RAM-scaled deterministic default). */
  parallelSlots?: number;
  /** Pin continuous batching `--cont-batching` (default true). */
  contBatching?: boolean;
  /** Prompt KV-cache reuse threshold `--cache-reuse`. */
  cacheReuse?: number;
  /** Generation thread count `-t`. */
  threads?: number;
  /** Lock weights in RAM (`--mlock`). */
  mlock?: boolean;
  /** Optional tiny draft GGUF for speculative decoding (`-md`). */
  draftModelPath?: string;
  /** Auto-pair sibling draft/dflash/dmtp GGUF in the same folder when `draftModelPath` is unset. */
  autoDetectDraft?: boolean;
  /** Number of MoE expert layers offloaded to CPU (`--n-cpu-moe`). */
  moeCpuExperts?: number;
  /** Auto-compute safe MoE expert CPU offload from model size vs RAM. */
  autoMoeOffload?: boolean;
  /** Enable Prompt Lookup n-gram speculative decoding (`--spec-type ngram-cache`). */
  promptLookup?: boolean;
  /** Keep KV cache in system RAM (`--no-kv-offload`). */
  noKvOffload?: boolean;
  /**
   * Share this model's `llama-server` through the process-wide resident pool so it
   * stays warm across requests, chats, and subagents, with zero startup cost on reuse
   * (default true). Set false to own a private, always-killed-on-close subprocess.
   */
  resident?: boolean;
  /** Test seam: inject a specific resident pool instead of the process singleton. */
  residentManager?: ResidentModelManager;
}

/**
 * FNV-1a 32-bit hash → stable, well-distributed slot index for a conversation key.
 * Deterministic across runs so a given session always maps to the same llama.cpp slot.
 */
function slotForKey(key: string, slots: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % slots;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 8080;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Runs a directly downloaded local `.gguf` file by automatically managing a local
 * `llama-server` (llama.cpp) subprocess on an ephemeral localhost port.
 * Call `close()` when finished to shut down the managed server cleanly.
 */
export class LocalGgufProvider implements LLMProvider {
  readonly name = "local-gguf";
  readonly defaultModel: string;
  readonly modelPath: string;

  private readonly options: LocalGgufProviderOptions;
  private delegate?: LLMProvider;
  private starting?: Promise<LLMProvider>;
  private liveBaseUrl?: string;
  private lease?: ResidentLease;
  private modelMeta: GgufMetadata | null = null;
  private appleTuning: AppleSiliconTuning | null = null;

  constructor(options: LocalGgufProviderOptions) {
    this.modelPath = path.resolve(options.modelPath);
    this.defaultModel = path.basename(this.modelPath);
    this.options = options;
  }

  getBaseUrl(): string | undefined {
    return this.liveBaseUrl;
  }

  /** GGUF header facts read on start (layer count, trained context, experts), or null. */
  getModelMetadata(): GgufMetadata | null {
    return this.modelMeta;
  }

  /** Apple Silicon tuning chosen on start (chip tier + unified-RAM scaled), or null. */
  getAppleTuning(): AppleSiliconTuning | null {
    return this.appleTuning;
  }

  /**
   * Launch the tuned `llama-server` (if not already running) and return its live
   * OpenAI-compatible base URL. Lets callers expose the managed runtime to an
   * external consumer (e.g. the local OpenAI shim) without issuing a completion.
   */
  async start(): Promise<string> {
    await this.ensureStarted();
    const url = this.getBaseUrl();
    if (!url) throw new Error("local llama-server did not report a base URL after start");
    return url;
  }

  /** Stable pool identity: model path plus every flag that changes the launched server. */
  private residentKey(binary: string, mmprojPath: string | null, draftModelPath: string | null): string {
    const o = this.options;
    return JSON.stringify({
      m: this.modelPath,
      bin: binary,
      mmproj: mmprojPath ?? null,
      draft: draftModelPath ?? null,
      c: o.contextSize ?? 8192,
      ngl: o.gpuLayers ?? 99,
      fa: o.flashAttention ?? null,
      kv: o.kvCacheQuant ?? null,
      preset: o.speedPreset ?? null,
      b: o.batchSize ?? null,
      ub: o.ubatchSize ?? null,
      np: o.parallelSlots ?? null,
      cb: o.contBatching ?? null,
      cr: o.cacheReuse ?? null,
      t: o.threads ?? null,
      mlock: o.mlock ?? null,
      moe: o.moeCpuExperts ?? null,
      autoMoe: o.autoMoeOffload ?? null,
      lookup: o.promptLookup ?? null,
      noKv: o.noKvOffload ?? null,
      extra: o.extraArgs ?? null,
    });
  }

  private async ensureStarted(): Promise<LLMProvider> {
    if (this.delegate) return this.delegate;
    if (this.starting) return this.starting;

    this.starting = (async () => {
      await stat(this.modelPath).catch(() => {
        throw new Error(`GGUF model file not found: ${this.modelPath}`);
      });

      const resolvedBin = await resolveLlamaServerBinary(this.options.serverBinary);
      const binary = resolvedBin.binaryPath ?? this.options.serverBinary ?? "llama-server";
      const mmprojPath =
        this.options.mmprojPath ??
        (this.options.autoDetectMmproj !== false ? await findCompanionMmproj(this.modelPath) : null);
      const draftModelPath =
        this.options.draftModelPath ??
        (this.options.autoDetectDraft !== false ? await findCompanionDraftModel(this.modelPath) : null);

      let modelSizeBytes = 0;
      try {
        modelSizeBytes = (await stat(this.modelPath)).size;
      } catch {
        // size unknown — the RAM budget treats it as 0
      }

      // Read the GGUF header once so the runtime configures itself from the model's
      // real layer count, trained context, and expert count instead of guessing.
      const meta = await readGgufMetadata(this.modelPath);
      this.modelMeta = meta;
      const metaMoE = isMoEFromMetadata(meta);
      const trainedContextTokens = meta?.contextLength ?? undefined;

      // VRAM-aware offload: on a discrete NVIDIA GPU, offload exactly as many layers
      // as fit instead of "all" (which OOMs and drops to pure CPU). Apple unified
      // memory and unknown-VRAM machines defer to the exact/all default below.
      const gpu = await detectGpu().catch(() => null);
      const offloadPlan = gpu
        ? planGpuOffload({ modelSizeBytes, blockCount: meta?.blockCount ?? null, gpu })
        : null;

      // Apple Silicon: scale batch/KV/mlock/context to the chip tier and unified RAM
      // so a 16 GB M-series stays inside its wired budget and a Max/Ultra pushes
      // larger prefill batches. Only fills fields the caller left unset (UI/user
      // settings win); contextSize is set only when fit forces a reduction.
      const appleTuning: AppleSiliconTuning | null =
        gpu?.vendor === "apple"
          ? planAppleSiliconTuning({
              unifiedRamBytes: os.totalmem(),
              modelSizeBytes,
              blockCount: meta?.blockCount ?? null,
              trainedContext: meta?.contextLength ?? null,
              chipTier: gpu.appleChipTier ?? "unknown",
              isMoE: metaMoE,
              requestedContext: this.options.contextSize,
            })
          : null;
      this.appleTuning = appleTuning;

      /** Spawns one `llama-server` with GPU offload and a CPU fallback; resolves when healthy. */
      const launch = async (): Promise<ResidentHandle> => {
        let proc: ChildProcess | undefined;

        const launchWithGpuLayers = async (gpuLayers: number): Promise<string> => {
          const port = await getFreePort();
          const args = buildLlamaServerArgs({
            modelPath: this.modelPath,
            port,
            host: "127.0.0.1",
            contextSize: this.options.contextSize ?? appleTuning?.contextSize ?? 8192,
            gpuLayers,
            flashAttention: this.options.flashAttention ?? appleTuning?.flashAttention,
            kvCacheQuant: this.options.kvCacheQuant ?? appleTuning?.kvCacheQuant,
            mmprojPath,
            speedPreset: this.options.speedPreset,
            batchSize: this.options.batchSize ?? appleTuning?.batchSize,
            ubatchSize: this.options.ubatchSize ?? appleTuning?.ubatchSize,
            parallelSlots: this.options.parallelSlots,
            contBatching: this.options.contBatching,
            cacheReuse: this.options.cacheReuse,
            threads: this.options.threads,
            mlock: this.options.mlock ?? appleTuning?.mlock,
            draftModelPath,
            moeCpuExperts: this.options.moeCpuExperts,
            autoMoeOffload: this.options.autoMoeOffload,
            promptLookup: this.options.promptLookup,
            noKvOffload: this.options.noKvOffload,
            isMoEOverride: metaMoE,
            trainedContextTokens,
            extraArgs: this.options.extraArgs,
          });

          proc = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
          let stderrLog = "";
          proc.stderr?.on("data", (chunk: Buffer) => {
            stderrLog = (stderrLog + chunk.toString()).slice(-2000);
          });

          const baseUrl = `http://127.0.0.1:${port}`;
          const deadline = Date.now() + (this.options.startupTimeoutMs ?? 60_000);

          while (Date.now() < deadline) {
            if (proc.exitCode !== null) {
              throw new Error(
                `${binary} exited early (code ${proc.exitCode}). Install llama.cpp in Models -> llama.cpp Runtime (1-click) or via brew install llama.cpp.\n${stderrLog}`,
              );
            }
            try {
              const res = await fetch(`${baseUrl}/health`);
              if (res.ok) return baseUrl;
            } catch {
              // Server still loading model weights
            }
            await new Promise((r) => setTimeout(r, 250));
          }

          throw new Error(`${binary} timed out waiting for /health on ${baseUrl}\n${stderrLog}`);
        };

        const killProc = () => {
          if (proc) {
            try {
              proc.kill("SIGTERM");
            } catch {
              // already gone
            }
            proc = undefined;
          }
        };

        // Prefer an explicit override, then the VRAM-aware plan (partial offload when
        // the model exceeds VRAM), then the exact layer count (all), else 99.
        const preferredGpuLayers =
          this.options.gpuLayers ??
          offloadPlan?.gpuLayers ??
          appleTuning?.gpuLayers ??
          recommendedGpuLayers(meta);
        let baseUrl: string;
        try {
          baseUrl = await launchWithGpuLayers(preferredGpuLayers);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (preferredGpuLayers > 0 && /metal|gpu|cuda|vulkan/i.test(msg)) {
            killProc();
            baseUrl = await launchWithGpuLayers(0);
          } else {
            killProc();
            throw err;
          }
        }

        return { baseUrl, stop: killProc };
      };

      let baseUrl: string;
      if (this.options.resident === false) {
        // Private, always-owned subprocess (legacy behaviour).
        const handle = await launch();
        this.lease = { key: "", baseUrl: handle.baseUrl, release: () => void handle.stop() };
        baseUrl = handle.baseUrl;
      } else {
        const manager = this.options.residentManager ?? getResidentModelManager();
        const key = this.residentKey(binary, mmprojPath, draftModelPath);
        this.lease = await manager.acquire({ key, modelSizeBytes, launch });
        baseUrl = this.lease.baseUrl;
      }

      this.liveBaseUrl = baseUrl;
      const openai = new OpenAIProvider({
        baseUrl: `${baseUrl}/v1`,
        apiKey: "local-gguf",
        defaultModel: this.defaultModel,
      });

      this.delegate = this.options.promptToolCalling
        ? new PromptToolCallingAdapter(openai)
        : openai;
      return this.delegate;
    })();

    return this.starting;
  }

  /**
   * Pin this conversation to a stable llama.cpp slot so its KV-cache prefix is reused
   * across turns. With `--parallel N` fan-out, llama-server otherwise scatters a single
   * user's sequential turns across different (empty) slots, forcing a full system-prompt
   * re-prefill on nearly every message — the dominant time-to-first-token cost for an
   * agent with a large system prompt. A deterministic `id_slot` keeps each conversation
   * on one slot (prefix reuse restored, ~30x faster warm TTFT) while separate
   * conversations and subagents still fan out across the remaining slots. `cache_prompt`
   * keeps the slot's prefix resident between requests. No-op when there is a single slot
   * (nothing to scatter) or no conversation key.
   */
  private withSlotPin(request: ProviderRequest): ProviderRequest {
    const slots = this.options.parallelSlots;
    if (!request.slotKey || typeof slots !== "number" || slots <= 1) return request;
    return {
      ...request,
      providerParams: {
        ...request.providerParams,
        id_slot: slotForKey(request.slotKey, slots),
        cache_prompt: true,
      },
    };
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const provider = await this.ensureStarted();
    return provider.complete(this.withSlotPin(request));
  }

  async *stream(
    request: ProviderRequest,
  ): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const provider = await this.ensureStarted();
    const pinned = this.withSlotPin(request);
    if (provider.stream) {
      return yield* provider.stream(pinned);
    }
    const resp = await provider.complete(pinned);
    if (resp.content) yield { type: "text_delta", text: resp.content };
    for (const tc of resp.toolCalls) yield { type: "tool_call", toolCall: tc };
    yield { type: "usage", usage: resp.usage };
    yield { type: "done", response: resp };
    return resp;
  }

  /**
   * Stop using this model's server.
   * - Default (`evict: true`) frees its RAM now if no other holder remains — the
   *   behaviour every existing caller relies on (model switch, explicit unload, shutdown).
   * - `evict: false` parks the server warm in the resident pool for instant switch-back,
   *   bounded by the pool's idle TTL, resident cap, and RAM budget.
   */
  close(opts?: { evict?: boolean }): void {
    if (this.lease) {
      this.lease.release({ evict: opts?.evict ?? true });
      this.lease = undefined;
    }
    this.delegate = undefined;
    this.starting = undefined;
    this.liveBaseUrl = undefined;
  }
}

/** Convenient presets for popular local inference servers. */
export const LocalProviders = {
  ollama(opts?: OllamaProviderOptions): LLMProvider {
    const base = new OllamaProvider(opts);
    return opts?.promptToolCalling ? new PromptToolCallingAdapter(base) : base;
  },

  lmStudio(opts?: {
    baseUrl?: string;
    model?: string;
    promptToolCalling?: boolean;
  }): LLMProvider {
    const base = new OpenAIProvider({
      baseUrl: opts?.baseUrl ?? process.env.LMSTUDIO_BASE_URL ?? "http://127.0.0.1:1234/v1",
      apiKey: "lm-studio",
      defaultModel: opts?.model ?? "local-model",
    });
    return opts?.promptToolCalling ? new PromptToolCallingAdapter(base) : base;
  },

  llamaCppServer(opts?: {
    baseUrl?: string;
    model?: string;
    promptToolCalling?: boolean;
  }): LLMProvider {
    const base = new OpenAIProvider({
      baseUrl: opts?.baseUrl ?? process.env.LLAMACPP_BASE_URL ?? "http://127.0.0.1:8080/v1",
      apiKey: "llama-cpp",
      defaultModel: opts?.model ?? "local-model",
    });
    return opts?.promptToolCalling ? new PromptToolCallingAdapter(base) : base;
  },

  /** Strata MoE engine (`github.com/Niko1221/Strata`, OpenAI-compatible local endpoint). */
  strata(opts?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    promptToolCalling?: boolean;
  }): LLMProvider {
    const base = new OpenAIProvider({
      baseUrl: opts?.baseUrl ?? process.env.STRATA_BASE_URL ?? "http://127.0.0.1:18500/v1",
      apiKey: opts?.apiKey ?? process.env.STRATA_API_KEY ?? "strata-local",
      defaultModel: opts?.model ?? "local-model",
    });
    return opts?.promptToolCalling ? new PromptToolCallingAdapter(base) : base;
  },

  /** Apple Silicon MLX (`mlx_lm.server` or `mlx-vlm`). */
  mlx(opts?: {
    baseUrl?: string;
    model?: string;
    promptToolCalling?: boolean;
  }): LLMProvider {
    const base = new OpenAIProvider({
      baseUrl: opts?.baseUrl ?? process.env.MLX_BASE_URL ?? "http://127.0.0.1:8080/v1",
      apiKey: "mlx",
      defaultModel: opts?.model ?? "default_model",
    });
    return opts?.promptToolCalling ? new PromptToolCallingAdapter(base) : base;
  },

  vllm(opts?: {
    baseUrl?: string;
    model?: string;
    promptToolCalling?: boolean;
  }): LLMProvider {
    const base = new OpenAIProvider({
      baseUrl: opts?.baseUrl ?? process.env.VLLM_BASE_URL ?? "http://127.0.0.1:8000/v1",
      apiKey: process.env.VLLM_API_KEY ?? "vllm",
      defaultModel: opts?.model ?? "local-model",
    });
    return opts?.promptToolCalling ? new PromptToolCallingAdapter(base) : base;
  },

  gguf(opts: LocalGgufProviderOptions): LocalGgufProvider {
    return new LocalGgufProvider(opts);
  },
};

/** Folder holding the `.gguf` model shipped inside the installer (`<resources>/models`). */
export function getBundledModelsDir(): string | null {
  const res = resolvePackagedResourcesDir();
  return res ? path.join(res, "models") : null;
}

/** Absolute path of the default model bundled with the installer, if this build ships one. */
export async function findBundledDefaultModel(): Promise<string | null> {
  const dir = getBundledModelsDir();
  if (!dir) return null;
  try {
    const names = (await readdir(dir))
      .filter((n) => n.toLowerCase().endsWith(".gguf") && !/mmproj/i.test(n))
      .sort();
    return names.length ? path.join(dir, names[0]!) : null;
  } catch {
    return null;
  }
}

async function walkForGguf(
  root: string,
  source: LocalModelEntry["source"],
  maxDepth = 4,
): Promise<LocalModelEntry[]> {
  const found: LocalModelEntry[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || found.length >= 200) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (
        entry.name.toLowerCase().endsWith(".gguf") &&
        !entry.name.toLowerCase().startsWith("ggml-vocab-")
      ) {
        try {
          const info = await stat(full);
          found.push({
            id: entry.name,
            source,
            path: full,
            sizeBytes: info.size,
          });
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  await walk(root, 0);
  return found;
}

/**
 * Scan standard local model directories on disk (Ollama manifests, LM Studio,
 * HuggingFace cache, `~/models`, and optional extra directories) for downloaded models.
 */
export async function discoverLocalModelFiles(
  extraDirs: string[] = [],
): Promise<LocalModelEntry[]> {
  const home = os.homedir();
  const entries: LocalModelEntry[] = [];

  // 1. Ollama local manifests (~/.ollama/models/manifests/registry.ollama.ai/library/<model>/<tag>)
  const ollamaRoot = path.join(home, ".ollama", "models", "manifests");
  async function scanOllama(dir: string, parts: string[]): Promise<void> {
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        await scanOllama(full, [...parts, item.name]);
      } else if (parts.length >= 2) {
        const modelName = parts[parts.length - 1]!;
        const namespace = parts[parts.length - 2]!;
        const id = namespace === "library" ? `${modelName}:${item.name}` : `${namespace}/${modelName}:${item.name}`;
        entries.push({ id, source: "ollama", path: full });
      }
    }
  }
  await scanOllama(ollamaRoot, []);

  // 2. LM Studio & common GGUF model folders (deduplicated for case-insensitive macOS APFS)
  const bundledModelsDir = getBundledModelsDir();
  const ggufRoots: Array<{ dir: string; source: LocalModelEntry["source"]; depth?: number }> = [
    ...(bundledModelsDir ? [{ dir: bundledModelsDir, source: "gguf-file" as const, depth: 1 }] : []),
    { dir: path.join(home, ".lmstudio", "models"), source: "lmstudio" },
    { dir: path.join(home, ".cache", "lm-studio", "models"), source: "lmstudio" },
    { dir: path.join(home, "models"), source: "gguf-file" },
    { dir: path.join(home, "Models"), source: "gguf-file" },
    { dir: path.join(home, "Downloads"), source: "gguf-file", depth: 2 },
    ...extraDirs.map((dir) => ({ dir: path.resolve(dir), source: "gguf-file" as const })),
  ];

  const seenGguf = new Set<string>();
  for (const { dir, source, depth } of ggufRoots) {
    for (const item of await walkForGguf(dir, source, depth ?? 4)) {
      const key = process.platform === "darwin"
        ? (item.path ?? item.id).toLowerCase()
        : (item.path ?? item.id);
      if (!seenGguf.has(key)) {
        seenGguf.add(key);
        entries.push(item);
      }
    }
  }

  // 3. HuggingFace hub cache (~/.cache/huggingface/hub/models--<org>--<repo>)
  const hfDir = path.join(home, ".cache", "huggingface", "hub");
  try {
    const hfEntries = await readdir(hfDir, { withFileTypes: true });
    for (const e of hfEntries) {
      if (e.isDirectory() && e.name.startsWith("models--")) {
        const id = e.name.slice("models--".length).replace("--", "/");
        entries.push({
          id,
          source: "huggingface",
          path: path.join(hfDir, e.name),
        });
      }
    }
  } catch {
    // No HuggingFace cache present
  }

  return entries;
}

/**
 * Probe common localhost inference endpoints to see which local model servers are running.
 */
export async function probeLocalServers(timeoutMs = 1000): Promise<LocalServerStatus[]> {
  const targets = [
    { name: "ollama", baseUrl: process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434", path: "/api/tags", kind: "ollama" },
    { name: "lmstudio", baseUrl: process.env.LMSTUDIO_BASE_URL ?? "http://127.0.0.1:1234", path: "/v1/models", kind: "openai" },
    { name: "llama.cpp / mlx", baseUrl: process.env.LLAMACPP_BASE_URL ?? "http://127.0.0.1:8080", path: "/v1/models", kind: "openai" },
    { name: "vllm", baseUrl: process.env.VLLM_BASE_URL ?? "http://127.0.0.1:8000", path: "/v1/models", kind: "openai" },
  ];

  return Promise.all(
    targets.map(async (t): Promise<LocalServerStatus> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const cleanBase = t.baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
        const res = await fetch(`${cleanBase}${t.path}`, { signal: controller.signal });
        if (!res.ok) return { name: t.name, baseUrl: cleanBase, online: false, models: [] };

        if (t.kind === "ollama") {
          const data = (await res.json()) as { models?: Array<{ name: string }> };
          return {
            name: t.name,
            baseUrl: cleanBase,
            online: true,
            models: (data.models ?? []).map((m) => m.name),
          };
        }

        const data = (await res.json()) as { data?: Array<{ id: string }> };
        return {
          name: t.name,
          baseUrl: `${cleanBase}/v1`,
          online: true,
          models: (data.data ?? []).map((m) => m.id),
        };
      } catch {
        return { name: t.name, baseUrl: t.baseUrl, online: false, models: [] };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}
