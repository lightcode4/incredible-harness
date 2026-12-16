import type { ToolDefinition, ToolOutput } from "./types.ts";

/**
 * LM Studio integration.
 *
 * The harness already *detects* a running LM Studio (local-inventory) and can
 * route inference to it through the OpenAI-compatible client. This module adds
 * active *control* of a running instance via LM Studio's native v1 REST API
 * (`/api/v1/*`, LM Studio 0.4.0+): list models, load into memory, unload.
 *
 * Note on options that the REST load endpoint does NOT accept — GPU-offload
 * ratio, a custom instance identifier, and an idle TTL. Those exist only on the
 * `lms` CLI, and are wired up by the CLI bridge, not here. Over REST a model is
 * loaded by its key with the engine-level knobs LM Studio documents
 * (context length, flash attention, MoE experts, KV-cache placement).
 *
 * Base address resolves from (in order) an explicit option, `LMSTUDIO_BASE_URL`,
 * then `http://127.0.0.1:1234` — matching how local-inventory probes it. A
 * bearer token is sent when `LMSTUDIO_API_TOKEN` (or the option) is set; the
 * local server usually needs none.
 */

export interface LmStudioModel {
  /** Unique model key, e.g. "openai/gpt-oss-20b". */
  key: string;
  type: "llm" | "embedding" | "decision" | string;
  displayName?: string;
  publisher?: string;
  format?: "gguf" | "mlx" | null;
  sizeBytes?: number;
  maxContextLength?: number | null;
  quantization?: string | null;
  /** True when at least one instance is resident in memory. */
  loaded: boolean;
  /** Instance ids of resident copies (pass one to unload). */
  loadedInstanceIds: string[];
  capabilities?: { vision?: boolean; toolUse?: boolean };
}

/** Engine knobs the native REST load endpoint accepts (no gpu/identifier/ttl). */
export interface LmStudioLoadOptions {
  contextLength?: number;
  flashAttention?: boolean;
  numExperts?: number;
  offloadKvCacheToGpu?: boolean;
  echoLoadConfig?: boolean;
}

export interface LmStudioLoadResult {
  instanceId: string;
  status: string;
  loadTimeSeconds?: number;
  type?: string;
  loadConfig?: Record<string, unknown>;
}

/** A model-download job as reported by /api/v1/models/download[/status]. */
export interface LmStudioDownloadJob {
  jobId?: string;
  status: "downloading" | "paused" | "completed" | "failed" | "already_downloaded" | string;
  totalSizeBytes?: number;
  downloadedBytes?: number;
  bytesPerSecond?: number;
  startedAt?: string;
  completedAt?: string;
  estimatedCompletion?: string;
}

export interface LmStudioEmbedResult {
  model: string;
  vectors: number[][];
  dimensions: number;
  usage?: { promptTokens?: number; totalTokens?: number };
}

export interface LmStudioClientOptions {
  baseUrl?: string;
  apiToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface RawDownloadJob {
  job_id?: string;
  status?: string;
  total_size_bytes?: number;
  downloaded_bytes?: number;
  bytes_per_second?: number;
  started_at?: string;
  completed_at?: string;
  estimated_completion?: string;
}

function normalizeDownloadJob(r: RawDownloadJob): LmStudioDownloadJob {
  return {
    jobId: r.job_id,
    status: r.status ?? "unknown",
    totalSizeBytes: r.total_size_bytes,
    downloadedBytes: r.downloaded_bytes,
    bytesPerSecond: r.bytes_per_second,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    estimatedCompletion: r.estimated_completion,
  };
}

/** Normalize any LM Studio URL (bare, /v1, /api/v1, trailing slash) to its origin. */
export function resolveLmStudioBase(baseUrl?: string): string {
  let b = (baseUrl ?? process.env.LMSTUDIO_BASE_URL ?? "http://127.0.0.1:1234").trim();
  b = b.replace(/\/+$/, "");
  b = b.replace(/\/(api\/v[01]|v[01])$/, "");
  return b;
}

interface RawLmStudioModel {
  type?: string;
  key?: string;
  display_name?: string;
  publisher?: string;
  format?: string | null;
  size_bytes?: number;
  max_context_length?: number | null;
  quantization?: { name?: string | null; bits_per_weight?: number | null } | null;
  loaded_instances?: Array<{ id?: string }>;
  capabilities?: { vision?: boolean; trained_for_tool_use?: boolean };
}

function normalizeModel(m: RawLmStudioModel): LmStudioModel {
  const instances = (m.loaded_instances ?? []).filter((i) => typeof i?.id === "string");
  return {
    key: m.key ?? "",
    type: m.type ?? "llm",
    displayName: m.display_name,
    publisher: m.publisher,
    format: (m.format as LmStudioModel["format"]) ?? null,
    sizeBytes: m.size_bytes,
    maxContextLength: m.max_context_length ?? null,
    quantization: m.quantization?.name ?? null,
    loaded: instances.length > 0,
    loadedInstanceIds: instances.map((i) => i.id as string),
    capabilities: m.capabilities
      ? { vision: m.capabilities.vision, toolUse: m.capabilities.trained_for_tool_use }
      : undefined,
  };
}

/** Thin client over LM Studio's native v1 REST API. Inject fetchImpl in tests. */
export class LmStudioClient {
  readonly base: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: LmStudioClientOptions = {}) {
    this.base = resolveLmStudioBase(opts.baseUrl);
    this.token = opts.apiToken ?? process.env.LMSTUDIO_API_TOKEN ?? "";
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.base}${pathname}`, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`LM Studio ${method} ${pathname} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<boolean> {
    try {
      await this.request("GET", "/api/v1/models");
      return true;
    } catch {
      return false;
    }
  }

  async listModels(): Promise<LmStudioModel[]> {
    const data = await this.request<{ models?: RawLmStudioModel[] }>("GET", "/api/v1/models");
    return (data.models ?? []).map(normalizeModel);
  }

  async loadModel(model: string, opts: LmStudioLoadOptions = {}): Promise<LmStudioLoadResult> {
    const body: Record<string, unknown> = { model };
    if (opts.contextLength !== undefined) body.context_length = opts.contextLength;
    if (opts.flashAttention !== undefined) body.flash_attention = opts.flashAttention;
    if (opts.numExperts !== undefined) body.num_experts = opts.numExperts;
    if (opts.offloadKvCacheToGpu !== undefined) body.offload_kv_cache_to_gpu = opts.offloadKvCacheToGpu;
    if (opts.echoLoadConfig) body.echo_load_config = true;
    const r = await this.request<{
      instance_id: string;
      status: string;
      load_time_seconds?: number;
      type?: string;
      load_config?: Record<string, unknown>;
    }>("POST", "/api/v1/models/load", body);
    return {
      instanceId: r.instance_id,
      status: r.status,
      loadTimeSeconds: r.load_time_seconds,
      type: r.type,
      loadConfig: r.load_config,
    };
  }

  async unloadModel(instanceId: string): Promise<{ instanceId: string }> {
    const r = await this.request<{ instance_id: string }>("POST", "/api/v1/models/unload", {
      instance_id: instanceId,
    });
    return { instanceId: r.instance_id ?? instanceId };
  }

  /** Start a model download. `model` is a catalog id or an exact Hugging Face URL. */
  async downloadModel(model: string, quantization?: string): Promise<LmStudioDownloadJob> {
    const body: Record<string, unknown> = { model };
    if (quantization) body.quantization = quantization;
    const r = await this.request<RawDownloadJob>("POST", "/api/v1/models/download", body);
    return normalizeDownloadJob(r);
  }

  /** Poll a download job's progress by its id (path parameter). */
  async downloadStatus(jobId: string): Promise<LmStudioDownloadJob> {
    const r = await this.request<RawDownloadJob>(
      "GET",
      `/api/v1/models/download/status/${encodeURIComponent(jobId)}`,
    );
    return normalizeDownloadJob(r);
  }

  /**
   * Compute embeddings via the OpenAI-compatible endpoint (POST /v1/embeddings).
   * Requires a loaded embedding model. Returns vectors ordered by input index.
   */
  async embed(model: string, input: string | string[]): Promise<LmStudioEmbedResult> {
    const r = await this.request<{
      data?: Array<{ embedding?: number[]; index?: number }>;
      model?: string;
      usage?: { prompt_tokens?: number; total_tokens?: number };
    }>("POST", "/v1/embeddings", { model, input });
    const sorted = (r.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = sorted.map((d) => d.embedding ?? []);
    return {
      model: r.model ?? model,
      vectors,
      dimensions: vectors[0]?.length ?? 0,
      usage: r.usage ? { promptTokens: r.usage.prompt_tokens, totalTokens: r.usage.total_tokens } : undefined,
    };
  }
}

function formatBytes(n: number | undefined): string {
  if (n === undefined) return "?";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function unreachable(client: LmStudioClient, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    `Could not reach LM Studio at ${client.base}: ${msg}\n` +
    `Start it in the LM Studio app (Developer tab → "Start server") or run \`lms server start\`. ` +
    `Set LMSTUDIO_BASE_URL to point at a different address, and LMSTUDIO_API_TOKEN if the server requires one.`
  );
}

export interface CreateLmStudioToolsOptions {
  /** Inject a client (tests / custom base URL); default reads env at call time. */
  client?: LmStudioClient;
}

/** Model-control tools backed by the native v1 REST API. */
export function createLmStudioTools(opts: CreateLmStudioToolsOptions = {}): ToolDefinition[] {
  const getClient = () => opts.client ?? new LmStudioClient();

  const modelsTool: ToolDefinition<{ loadedOnly?: boolean }> = {
    name: "lmstudio_models",
    description:
      "List models in the local LM Studio instance via its native /api/v1/models API: key, type, format, size, max context, and whether each is loaded in memory. Set loadedOnly to show only resident models.",
    category: "models",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { loadedOnly: { type: "boolean", description: "Only models currently loaded in memory" } },
    },
    async execute(args): Promise<ToolOutput> {
      const client = getClient();
      let models: LmStudioModel[];
      try {
        models = await client.listModels();
      } catch (err) {
        return { content: unreachable(client, err), isError: true };
      }
      const list = args.loadedOnly ? models.filter((m) => m.loaded) : models;
      if (list.length === 0) {
        return {
          content: args.loadedOnly
            ? "No models are currently loaded in LM Studio."
            : "LM Studio is reachable but has no models downloaded.",
          metadata: { base: client.base, models: [] },
        };
      }
      const lines = list.map((m) => {
        const marker = m.loaded ? "●" : "○";
        const fmt = m.format ? `/${m.format}` : "";
        const ctx = m.maxContextLength ? `  ctx≤${m.maxContextLength}` : "";
        const loaded = m.loaded ? `  loaded(${m.loadedInstanceIds.join(", ")})` : "";
        return `${marker} ${m.key}  [${m.type}${fmt}]${ctx}${loaded}`;
      });
      return {
        content: `LM Studio @ ${client.base} — ${list.length} model(s):\n${lines.join("\n")}`,
        metadata: { base: client.base, models: list },
      };
    },
  };

  const loadTool: ToolDefinition<{
    model: string;
    contextLength?: number;
    flashAttention?: boolean;
    offloadKvCacheToGpu?: boolean;
    numExperts?: number;
  }> = {
    name: "lmstudio_load",
    description:
      "Load a model into memory in the local LM Studio instance via native REST (POST /api/v1/models/load) and return its instance id. GPU-offload ratio, a custom identifier, and idle-TTL are not accepted here — use the lms CLI bridge for those.",
    category: "models",
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model key to load, e.g. openai/gpt-oss-20b" },
        contextLength: { type: "integer", description: "Max context length in tokens" },
        flashAttention: { type: "boolean", description: "Enable flash attention (llama.cpp engine)" },
        offloadKvCacheToGpu: { type: "boolean", description: "Keep the KV cache on the GPU (false = CPU RAM)" },
        numExperts: { type: "integer", description: "Active experts for MoE models (llama.cpp engine)" },
      },
      required: ["model"],
    },
    async execute(args): Promise<ToolOutput> {
      const client = getClient();
      try {
        const r = await client.loadModel(args.model, {
          contextLength: args.contextLength,
          flashAttention: args.flashAttention,
          offloadKvCacheToGpu: args.offloadKvCacheToGpu,
          numExperts: args.numExperts,
          echoLoadConfig: true,
        });
        const timing = r.loadTimeSeconds !== undefined ? `, ${r.loadTimeSeconds}s` : "";
        return {
          content: `Loaded ${args.model} → instance "${r.instanceId}" (${r.status}${timing}).`,
          metadata: { ...r },
        };
      } catch (err) {
        return { content: unreachable(client, err), isError: true };
      }
    },
  };

  const unloadTool: ToolDefinition<{ instanceId: string }> = {
    name: "lmstudio_unload",
    description:
      "Unload a resident model instance from memory in the local LM Studio instance (POST /api/v1/models/unload). Pass an instance id from lmstudio_models or lmstudio_load.",
    category: "models",
    parameters: {
      type: "object",
      properties: { instanceId: { type: "string", description: "The loaded instance id to unload" } },
      required: ["instanceId"],
    },
    async execute(args): Promise<ToolOutput> {
      const client = getClient();
      try {
        const r = await client.unloadModel(args.instanceId);
        return { content: `Unloaded instance "${r.instanceId}".`, metadata: r };
      } catch (err) {
        return { content: unreachable(client, err), isError: true };
      }
    },
  };

  const downloadTool: ToolDefinition<{ model: string; quantization?: string }> = {
    name: "lmstudio_download",
    description:
      "Start downloading a model into the local LM Studio instance (POST /api/v1/models/download). `model` is a catalog id (e.g. ibm/granite-4-micro) or an exact Hugging Face URL. Returns a job id; poll it with lmstudio_download_status. `quantization` (e.g. Q4_K_M) applies only to Hugging Face URLs.",
    category: "models",
    dangerous: true,
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Catalog id or exact Hugging Face model URL" },
        quantization: { type: "string", description: "Quantization name (Hugging Face URLs only), e.g. Q4_K_M" },
      },
      required: ["model"],
    },
    async execute(args): Promise<ToolOutput> {
      const client = getClient();
      try {
        const job = await client.downloadModel(args.model, args.quantization);
        if (job.status === "already_downloaded") {
          return { content: `${args.model} is already downloaded.`, metadata: { ...job } };
        }
        const size = job.totalSizeBytes !== undefined ? ` (${formatBytes(job.totalSizeBytes)})` : "";
        const poll = job.jobId ? ` Poll lmstudio_download_status with jobId "${job.jobId}".` : "";
        return {
          content: `Started download of ${args.model}${size} — status: ${job.status}.${poll}`,
          metadata: { ...job },
        };
      } catch (err) {
        return { content: unreachable(client, err), isError: true };
      }
    },
  };

  const downloadStatusTool: ToolDefinition<{ jobId: string }> = {
    name: "lmstudio_download_status",
    description:
      "Check the progress of an in-flight LM Studio model download by its job id (GET /api/v1/models/download/status/:jobId).",
    category: "models",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { jobId: { type: "string", description: "The download job id from lmstudio_download" } },
      required: ["jobId"],
    },
    async execute(args): Promise<ToolOutput> {
      const client = getClient();
      try {
        const job = await client.downloadStatus(args.jobId);
        let progress = "";
        if (job.downloadedBytes !== undefined && job.totalSizeBytes) {
          const pct = ((job.downloadedBytes / job.totalSizeBytes) * 100).toFixed(1);
          const rate = job.bytesPerSecond !== undefined ? ` @ ${formatBytes(job.bytesPerSecond)}/s` : "";
          progress = ` — ${formatBytes(job.downloadedBytes)}/${formatBytes(job.totalSizeBytes)} (${pct}%)${rate}`;
        }
        return { content: `Download ${args.jobId}: ${job.status}${progress}.`, metadata: { ...job } };
      } catch (err) {
        return { content: unreachable(client, err), isError: true };
      }
    },
  };

  const embedTool: ToolDefinition<{ model: string; input: string[] }> = {
    name: "lmstudio_embed",
    description:
      "Compute embedding vectors for text with a loaded LM Studio embedding model (POST /v1/embeddings). Reports the vector count and dimensions; the raw vectors are returned in metadata.vectors.",
    category: "models",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Embedding model key, e.g. text-embedding-nomic-embed-text-v1.5" },
        input: {
          type: "array",
          items: { type: "string" },
          description: "One or more texts to embed",
        },
      },
      required: ["model", "input"],
    },
    async execute(args): Promise<ToolOutput> {
      const client = getClient();
      try {
        const res = await client.embed(args.model, args.input);
        const usage = res.usage?.totalTokens !== undefined ? ` (${res.usage.totalTokens} tokens)` : "";
        return {
          content: `Embedded ${res.vectors.length} input(s) with ${res.model} → ${res.dimensions}-dim vectors${usage}.`,
          metadata: {
            model: res.model,
            count: res.vectors.length,
            dimensions: res.dimensions,
            vectors: res.vectors,
            usage: res.usage,
          },
        };
      } catch (err) {
        return { content: unreachable(client, err), isError: true };
      }
    },
  };

  return [modelsTool, loadTool, unloadTool, downloadTool, downloadStatusTool, embedTool] as ToolDefinition[];
}
