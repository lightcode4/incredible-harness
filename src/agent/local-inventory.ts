import { mkdir, readdir, readFile, stat, statfs, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverLocalModelFiles, type LocalModelEntry } from "./providers/local.ts";

export type ToolSupportLevel = "yes" | "partial" | "no";
export type LocalRuntimeName = "ollama" | "lmstudio" | "llamacpp" | "strata" | "vllm" | "gguf";
export type LocalModelState = "running" | "loaded" | "stopped" | "server_down" | "missing";

export interface ModelCapabilities {
  tools: ToolSupportLevel;
  toolsVerified?: boolean;
  vision: boolean;
  reasoning: boolean;
  contextWindow: number;
  languages: string[];
  chatOnly: boolean;
}

export interface ModelBenchmarkRecord {
  key: string;
  model: string;
  provider: string;
  ok: boolean;
  tokensPerSec: number;
  ttftMs?: number;
  latencyMs: number;
  outputTokens?: number;
  source: "test" | "chat";
  testedAt: number;
  error?: string;
  verifiedTools?: ToolSupportLevel;
  toolsVerifiedAt?: number;
}

export interface LocalModelSettings {
  contextSize?: number;
  temperature?: number;
  keepAlive?: string;
  gpuLayers?: number;
}

export interface ServiceModelSelection {
  provider: string;
  model: string;
  modelPath?: string;
  displayName?: string;
  updatedAt: number;
}

export interface RecentModelEntry {
  provider: string;
  model: string;
  modelPath?: string;
  displayName?: string;
  isLocal: boolean;
  usedAt: number;
}

export interface LastActiveModelSelection {
  provider: string;
  model: string;
  modelPath?: string;
  displayName?: string;
  promptTools?: boolean;
  responseStyle?: string;
  effort?: string;
  openuiMode?: boolean;
  updatedAt: number;
}

export interface ServiceModelsState {
  serviceModels: Record<string, ServiceModelSelection>;
  recentModels: RecentModelEntry[];
  lastActive?: LastActiveModelSelection;
}

export interface NormalizedLocalModel {
  id: string;
  key: string;
  name: string;
  displayName: string;
  family: string;
  params: string;
  paramsBillions?: number;
  quant: string;
  sizeBytes: number;
  ramEstimateBytes: number;
  exceedsRam: boolean;
  ramWarning?: string;
  context: number;
  source: LocalRuntimeName;
  sourceLabel: string;
  state: LocalModelState;
  baseUrl?: string;
  path?: string;
  mtimeMs?: number;
  pinned?: boolean;
  tools: ToolSupportLevel;
  toolsVerified?: boolean;
  vision: boolean;
  reasoning: boolean;
  languages: string[];
  chatOnly: boolean;
  tok_s?: number;
  ttftMs?: number;
  lastTestedAt?: number;
  lastTestOk?: boolean;
  vramBytes?: number;
  settings?: LocalModelSettings;
  lastUsedAt?: number;
}

export interface LocalRuntimeHealth {
  id: string;
  runtime: LocalRuntimeName | "custom";
  label: string;
  base: string;
  reachable: boolean;
  latencyMs: number;
  modelsCount: number;
  loadedCount: number;
  startHint: string;
  isCustom?: boolean;
}

export interface MachineResourcesInfo {
  totalRamBytes: number;
  freeRamBytes: number;
  localModelsDiskBytes: number;
  freeDiskBytes: number;
  totalDiskBytes: number;
  modelsDir: string;
}

export interface RoutingSettings {
  fastProvider: string;
  fastModel: string;
  fastModelPath?: string;
  fallbackEnabled: boolean;
  fallbackProvider: string;
  fallbackModel: string;
  offlineLock?: boolean;
}

export interface LocalInventorySnapshot {
  health: LocalRuntimeHealth[];
  models: NormalizedLocalModel[];
  machine: MachineResourcesInfo;
  routing: RoutingSettings;
  serviceModels: Record<string, ServiceModelSelection>;
  recentModels: RecentModelEntry[];
  collectedAt: number;
}

export interface ParsedModelNameInfo {
  displayName: string;
  family: string;
  params: string;
  paramsBillions?: number;
  quant: string;
}

const FAMILY_RULES: Array<{ re: RegExp; family: string }> = [
  { re: /deepseek[-\s_]*r1/i, family: "DeepSeek-R1" },
  { re: /deepseek[-\s_]*coder/i, family: "DeepSeek-Coder" },
  { re: /deepseek[-\s_]*v3/i, family: "DeepSeek-V3" },
  { re: /deepseek/i, family: "DeepSeek" },
  { re: /qwq/i, family: "QwQ" },
  { re: /qwen\s*3(?:\.5)?/i, family: "Qwen 3" },
  { re: /qwen\s*2\.5[-\s_]*coder/i, family: "Qwen2.5-Coder" },
  { re: /qwen\s*2\.5[-\s_]*vl/i, family: "Qwen2.5-VL" },
  { re: /qwen\s*2\.5/i, family: "Qwen 2.5" },
  { re: /qwen\s*2[-\s_]*vl/i, family: "Qwen2-VL" },
  { re: /qwen/i, family: "Qwen" },
  { re: /llama[-\s_]*4/i, family: "Llama 4" },
  { re: /llama[-\s_]*3\.3/i, family: "Llama 3.3" },
  { re: /llama[-\s_]*3\.2/i, family: "Llama 3.2" },
  { re: /llama[-\s_]*3\.1/i, family: "Llama 3.1" },
  { re: /llama[-\s_]*3\b/i, family: "Llama 3" },
  { re: /codellama/i, family: "CodeLlama" },
  { re: /tinyllama/i, family: "TinyLlama" },
  { re: /llama/i, family: "Llama" },
  { re: /devstral/i, family: "Devstral" },
  { re: /codestral/i, family: "Codestral" },
  { re: /pixtral/i, family: "Pixtral" },
  { re: /magistral/i, family: "Magistral" },
  { re: /mixtral/i, family: "Mixtral" },
  { re: /mistral[-\s_]*small/i, family: "Mistral Small" },
  { re: /mistral[-\s_]*nemo/i, family: "Mistral Nemo" },
  { re: /mistral/i, family: "Mistral" },
  { re: /gemma[-\s_]*3/i, family: "Gemma 3" },
  { re: /gemma[-\s_]*2/i, family: "Gemma 2" },
  { re: /gemma/i, family: "Gemma" },
  { re: /phi[-\s_]*4/i, family: "Phi-4" },
  { re: /phi[-\s_]*3\.5/i, family: "Phi-3.5" },
  { re: /phi[-\s_]*3/i, family: "Phi-3" },
  { re: /phi\b/i, family: "Phi" },
  { re: /smollm\s*2/i, family: "SmolLM2" },
  { re: /smollm/i, family: "SmolLM" },
  { re: /granite/i, family: "Granite" },
  { re: /command[-\s_]*r/i, family: "Command-R" },
  { re: /starcoder\s*2/i, family: "StarCoder2" },
  { re: /starcoder/i, family: "StarCoder" },
  { re: /gpt[-\s_]*oss/i, family: "GPT-OSS" },
  { re: /hermes/i, family: "Hermes" },
  { re: /llava/i, family: "LLaVA" },
  { re: /minicpm/i, family: "MiniCPM" },
  { re: /moondream/i, family: "Moondream" },
  { re: /nomic[-\s_]*embed|mxbai[-\s_]*embed|bge[-\s_]|snowflake[-\s_]*arctic[-\s_]*embed/i, family: "Embedding" },
  { re: /\byi[-\s_]/i, family: "Yi" },
];

const QUANT_RE =
  /(?:^|[-_.:/ ])(IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_(?:K_(?:XS|S|M|L|XL)|[01]|K)|F16|BF16|F32|FP8|FP16|MXFP4|INT4|INT8)(?=$|[-_.:/ ]|\.gguf)/i;

const PARAM_RE =
  /(?:^|[-_.:/ ])(\d+x\d+(?:\.\d+)?[bBmM]|\d+(?:\.\d+)?[bB]|\d{3,4}[mM])(?=$|[-_.:/ ]|\.gguf)/;

export function parseModelMetadataFromName(
  rawName: string,
  hints?: { family?: string; params?: string; quant?: string },
): ParsedModelNameInfo {
  const cleaned = path.basename(rawName).replace(/\.gguf$/i, "");
  let family = hints?.family?.trim() || "";
  if (family) {
    // Normalize lowercase ollama families like "qwen2" -> richer name if available from rawName
    for (const r of FAMILY_RULES) {
      if (r.re.test(cleaned)) {
        family = r.family;
        break;
      }
    }
    if (family === hints?.family) {
      family = family.charAt(0).toUpperCase() + family.slice(1);
    }
  } else {
    for (const r of FAMILY_RULES) {
      if (r.re.test(cleaned)) {
        family = r.family;
        break;
      }
    }
    if (!family) {
      const firstToken = cleaned.split(/[-_:/ ]+/)[0] || "Local";
      family = firstToken.charAt(0).toUpperCase() + firstToken.slice(1);
    }
  }

  let params = hints?.params?.trim().toUpperCase() || "";
  if (!params) {
    const pm = cleaned.match(PARAM_RE);
    if (pm?.[1]) {
      params = pm[1].toUpperCase();
    }
  }
  let paramsBillions: number | undefined;
  if (params) {
    const moe = params.match(/^(\d+)X(\d+(?:\.\d+)?)B$/i);
    if (moe) {
      paramsBillions = Number(moe[1]) * Number(moe[2]);
    } else if (params.endsWith("B")) {
      paramsBillions = parseFloat(params);
    } else if (params.endsWith("M")) {
      paramsBillions = parseFloat(params) / 1000;
    }
  }

  let quant = hints?.quant?.trim().toUpperCase() || "";
  if (!quant) {
    const qm = cleaned.match(QUANT_RE);
    if (qm?.[1]) quant = qm[1].toUpperCase();
  }

  // Build readable display name
  let displayName = cleaned
    .replace(QUANT_RE, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!displayName) displayName = cleaned;

  return {
    displayName,
    family,
    params,
    paramsBillions,
    quant,
  };
}

export function estimateRamBytes(sizeBytes: number, paramsBillions?: number, quant?: string): number {
  const GIB = 1024 ** 3;
  if (sizeBytes > 0) {
    // Weights + ~20% runtime/KV-cache overhead + 512 MiB floor
    return Math.round(sizeBytes * 1.2 + 0.5 * GIB);
  }
  if (paramsBillions && paramsBillions > 0) {
    const q = (quant || "Q4_K_M").toUpperCase();
    let bytesPerParam = 0.65; // Q4 default
    if (q.includes("F16") || q.includes("BF16") || q.includes("FP16")) bytesPerParam = 2.0;
    else if (q.includes("Q8") || q.includes("FP8") || q.includes("INT8")) bytesPerParam = 1.1;
    else if (q.includes("Q6")) bytesPerParam = 0.85;
    else if (q.includes("Q5")) bytesPerParam = 0.75;
    else if (q.includes("Q3") || q.includes("IQ3")) bytesPerParam = 0.5;
    else if (q.includes("Q2") || q.includes("IQ2")) bytesPerParam = 0.38;
    return Math.round(paramsBillions * bytesPerParam * GIB * 1.2 + 0.5 * GIB);
  }
  return 0;
}

export function inferModelCapabilities(input: {
  name: string;
  family?: string;
  paramsBillions?: number;
  ollamaCapabilities?: string[];
  ollamaContextLength?: number;
}): ModelCapabilities {
  const lower = `${input.name} ${input.family ?? ""}`.toLowerCase();
  const caps = new Set((input.ollamaCapabilities ?? []).map((c) => c.toLowerCase()));

  const isEmbedding = /embed|bge-|e5-|rerank/i.test(lower);
  const vision =
    caps.has("vision") ||
    /llava|qwen2(?:\.5)?-vl|llama[-\s_]*3\.2[-\s_]*vision|pixtral|minicpm-v|moondream|bakllava|gemma[-\s_]*3(?::(?:4b|12b|27b)|\b.*(?:4b|12b|27b))|vision|vl\b/i.test(
      lower,
    );
  const reasoning =
    caps.has("thinking") ||
    caps.has("reasoning") ||
    /deepseek[-\s_]*r1|qwq|qwen\s*3|magistral|reasoning|think|o1|o3|o4|phi[-\s_]*4[-\s_]*reasoning/i.test(lower);

  let tools: ToolSupportLevel = "partial";
  if (isEmbedding) {
    tools = "no";
  } else if (caps.has("tools")) {
    tools = "yes";
  } else if (
    /tinyllama|smollm|starcoder|codellama|orca|vicuna|moondream|bakllava|llava(?!-next)|phi[-\s_]*3(?:[:_-]?mini)?\b|gemma(?:2)?[:-]?2b\b/i.test(
      lower,
    )
  ) {
    tools = "no";
  } else if (
    input.paramsBillions !== undefined &&
    input.paramsBillions > 0 &&
    input.paramsBillions < 2.0 &&
    !/qwen\s*2\.5|qwen\s*3|llama[-\s_]*3\.2/i.test(lower)
  ) {
    tools = "no";
  } else if (
    /qwen\s*2\.5|qwen\s*3|llama[-\s_]*3\.[123]|llama[-\s_]*4|mistral[-\s_]*(?:nemo|small|large)|codestral|devstral|command[-\s_]*r|granite[-\s_]*3|hermes|firefunction|tool|gpt[-\s_]*oss/i.test(
      lower,
    )
  ) {
    tools = "yes";
  } else if (/deepseek|mistral|mixtral|phi[-\s_]*4|gemma[-\s_]*3|llama[-\s_]*3|yi/i.test(lower)) {
    tools = "partial";
  } else {
    tools = "no";
  }

  let contextWindow = input.ollamaContextLength || 8192;
  if (!input.ollamaContextLength) {
    if (/llama[-\s_]*3\.[123]|llama[-\s_]*4|gemma[-\s_]*3|mistral[-\s_]*nemo|command[-\s_]*r|gpt[-\s_]*oss/i.test(lower)) {
      contextWindow = 131072;
    } else if (/deepseek/i.test(lower)) {
      contextWindow = 65536;
    } else if (/qwen\s*2\.5|qwen\s*3|qwq|mistral|mixtral|codestral|devstral/i.test(lower)) {
      contextWindow = 32768;
    } else if (/phi[-\s_]*4|granite|codellama/i.test(lower)) {
      contextWindow = 16384;
    } else if (/gemma[-\s_]*2|phi[-\s_]*3|smollm/i.test(lower)) {
      contextWindow = 8192;
    } else if (/tinyllama/i.test(lower)) {
      contextWindow = 2048;
    }
  }

  const languages: string[] = [];
  if (/coder|codestral|devstral|starcoder|codellama|qwen|llama|deepseek|mistral|granite|phi-4|gpt-oss/i.test(lower)) {
    languages.push("Code");
  }
  if (/qwen|deepseek|yi|minicpm/i.test(lower)) {
    languages.unshift("EN", "ZH");
  } else if (/llama[-\s_]*3\.[123]|llama[-\s_]*4|gemma|command-r|granite|gpt-oss/i.test(lower)) {
    languages.unshift("Multilingual");
  } else if (/mistral|mixtral|codestral|devstral|pixtral/i.test(lower)) {
    languages.unshift("EN", "EU");
  } else {
    languages.unshift("EN");
  }

  return {
    tools,
    vision,
    reasoning,
    contextWindow,
    languages,
    chatOnly: tools === "no",
  };
}

export function makeBenchmarkKey(provider: string, modelOrPath: string): string {
  const p = provider.toLowerCase();
  if (p === "gguf" || p === "local-gguf" || modelOrPath.toLowerCase().endsWith(".gguf")) {
    return `gguf:${path.resolve(modelOrPath).toLowerCase()}`;
  }
  return `${p}:${modelOrPath.trim().toLowerCase()}`;
}

/**
 * Canonical check for a provider id that runs the model on this machine.
 * Used by chat routing to decide whether a cloud fallback is even meaningful.
 */
export function isLocalProviderId(p?: string): boolean {
  const low = (p || "").toLowerCase();
  return (
    low === "ollama" ||
    low === "lmstudio" ||
    low === "llamacpp" ||
    low === "mlx" ||
    low === "vllm" ||
    low === "gguf" ||
    low === "local-gguf"
  );
}

/**
 * True when the request is a direct instruction to use a specific local model —
 * a gguf path, or a local provider id chosen directly rather than via hybrid/auto
 * routing. On such a request a local failure must surface the real local error
 * instead of silently falling back to the cloud (which cannot honor the request
 * and, when unreachable, hides the true cause behind a network error). Hybrid
 * routing is explicitly NOT a pin: there, cloud fallback is the intended behavior.
 */
export function isExplicitLocalPin(opts: {
  provider?: string;
  modelPath?: string;
  hybridRouting?: boolean;
}): boolean {
  if (opts.hybridRouting) return false;
  return Boolean(opts.modelPath) || isLocalProviderId(opts.provider);
}

export class ModelBenchmarkStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "model-benchmarks.json");
  }

  async getAll(): Promise<Record<string, ModelBenchmarkRecord>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, ModelBenchmarkRecord>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  async get(key: string): Promise<ModelBenchmarkRecord | undefined> {
    const all = await this.getAll();
    return all[key];
  }

  async record(entry: Omit<ModelBenchmarkRecord, "key"> & { key?: string }): Promise<ModelBenchmarkRecord> {
    const key = entry.key ?? makeBenchmarkKey(entry.provider, entry.model);
    const all = await this.getAll();
    const prev = all[key];
    const full: ModelBenchmarkRecord = {
      ...prev,
      ...entry,
      key,
      verifiedTools: entry.verifiedTools ?? prev?.verifiedTools,
      toolsVerifiedAt: entry.toolsVerifiedAt ?? prev?.toolsVerifiedAt,
    };
    all[key] = full;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(all, null, 2), "utf8");
    return full;
  }

  async recordToolVerification(
    key: string,
    provider: string,
    model: string,
    verifiedTools: ToolSupportLevel,
  ): Promise<ModelBenchmarkRecord> {
    const all = await this.getAll();
    const prev = all[key];
    const full: ModelBenchmarkRecord = {
      key,
      provider: prev?.provider ?? provider,
      model: prev?.model ?? model,
      ok: prev?.ok ?? true,
      tokensPerSec: prev?.tokensPerSec ?? 0,
      ttftMs: prev?.ttftMs,
      latencyMs: prev?.latencyMs ?? 0,
      outputTokens: prev?.outputTokens,
      source: prev?.source ?? "test",
      testedAt: prev?.testedAt ?? Date.now(),
      verifiedTools,
      toolsVerifiedAt: Date.now(),
    };
    all[key] = full;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(all, null, 2), "utf8");
    return full;
  }
}

export const DEFAULT_ROUTING_SETTINGS: RoutingSettings = {
  fastProvider: "ollama",
  fastModel: "",
  fastModelPath: "",
  fallbackEnabled: true,
  fallbackProvider: "",
  fallbackModel: "",
  offlineLock: false,
};

export class RoutingConfigStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "routing-config.json");
  }

  async load(): Promise<RoutingSettings> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RoutingSettings>;
      return {
        ...DEFAULT_ROUTING_SETTINGS,
        ...parsed,
      };
    } catch {
      return { ...DEFAULT_ROUTING_SETTINGS };
    }
  }

  async save(patch: Partial<RoutingSettings>): Promise<RoutingSettings> {
    const cur = await this.load();
    const next: RoutingSettings = {
      fastProvider: typeof patch.fastProvider === "string" ? patch.fastProvider : cur.fastProvider,
      fastModel: typeof patch.fastModel === "string" ? patch.fastModel : cur.fastModel,
      fastModelPath: typeof patch.fastModelPath === "string" ? patch.fastModelPath : cur.fastModelPath,
      fallbackEnabled: typeof patch.fallbackEnabled === "boolean" ? patch.fallbackEnabled : cur.fallbackEnabled,
      fallbackProvider: typeof patch.fallbackProvider === "string" ? patch.fallbackProvider : cur.fallbackProvider,
      fallbackModel: typeof patch.fallbackModel === "string" ? patch.fallbackModel : cur.fallbackModel,
      offlineLock: typeof patch.offlineLock === "boolean" ? patch.offlineLock : Boolean(cur.offlineLock),
    };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(next, null, 2), "utf8");
    return next;
  }
}

export class LocalModelSettingsStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "local-model-settings.json");
  }

  async getAll(): Promise<Record<string, LocalModelSettings>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, LocalModelSettings>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  async get(key: string): Promise<LocalModelSettings | undefined> {
    const all = await this.getAll();
    return all[key];
  }

  async save(key: string, patch: LocalModelSettings): Promise<LocalModelSettings> {
    const all = await this.getAll();
    const prev = all[key] ?? {};
    const next: LocalModelSettings = {};
    const ctx = patch.contextSize !== undefined ? patch.contextSize : prev.contextSize;
    if (typeof ctx === "number" && Number.isFinite(ctx) && ctx >= 512) {
      next.contextSize = Math.round(ctx);
    }
    const temp = patch.temperature !== undefined ? patch.temperature : prev.temperature;
    if (typeof temp === "number" && Number.isFinite(temp) && temp >= 0 && temp <= 2) {
      next.temperature = Number(temp.toFixed(2));
    }
    const ka = patch.keepAlive !== undefined ? patch.keepAlive : prev.keepAlive;
    if (typeof ka === "string" && ka.trim()) {
      next.keepAlive = ka.trim();
    }
    const ngl = patch.gpuLayers !== undefined ? patch.gpuLayers : prev.gpuLayers;
    if (typeof ngl === "number" && Number.isFinite(ngl) && ngl >= 0) {
      next.gpuLayers = Math.round(ngl);
    }
    all[key] = next;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(all, null, 2), "utf8");
    return next;
  }
}

export class ServiceModelsStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "service-models.json");
  }

  async load(): Promise<ServiceModelsState> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ServiceModelsState>;
      const serviceModels =
        parsed.serviceModels && typeof parsed.serviceModels === "object" ? parsed.serviceModels : {};
      const recentModels = Array.isArray(parsed.recentModels) ? parsed.recentModels : [];
      let lastActive: LastActiveModelSelection | undefined;
      if (parsed.lastActive && typeof parsed.lastActive === "object" && typeof parsed.lastActive.provider === "string" && parsed.lastActive.provider.trim()) {
        lastActive = {
          provider: parsed.lastActive.provider.trim().toLowerCase(),
          model: typeof parsed.lastActive.model === "string" ? parsed.lastActive.model : "",
          modelPath: typeof parsed.lastActive.modelPath === "string" && parsed.lastActive.modelPath.trim() ? parsed.lastActive.modelPath.trim() : undefined,
          displayName: typeof parsed.lastActive.displayName === "string" ? parsed.lastActive.displayName : undefined,
          promptTools: typeof parsed.lastActive.promptTools === "boolean" ? parsed.lastActive.promptTools : undefined,
          responseStyle: typeof parsed.lastActive.responseStyle === "string" && parsed.lastActive.responseStyle.trim() ? parsed.lastActive.responseStyle.trim() : undefined,
          effort: typeof parsed.lastActive.effort === "string" && parsed.lastActive.effort.trim() ? parsed.lastActive.effort.trim() : undefined,
          openuiMode: typeof parsed.lastActive.openuiMode === "boolean" ? parsed.lastActive.openuiMode : undefined,
          updatedAt: typeof parsed.lastActive.updatedAt === "number" ? parsed.lastActive.updatedAt : Date.now(),
        };
      } else if (recentModels.length > 0 && recentModels[0]?.provider) {
        const top = recentModels[0];
        lastActive = {
          provider: top.provider.trim().toLowerCase(),
          model: top.model || "",
          modelPath: top.modelPath,
          displayName: top.displayName || top.model,
          updatedAt: top.usedAt || Date.now(),
        };
      }
      return { serviceModels, recentModels, ...(lastActive ? { lastActive } : {}) };
    } catch {
      return { serviceModels: {}, recentModels: [] };
    }
  }

  async recordSelection(input: {
    provider: string;
    model: string;
    modelPath?: string;
    displayName?: string;
    isLocal: boolean;
    promptTools?: boolean;
    responseStyle?: string;
    effort?: string;
    openuiMode?: boolean;
  }): Promise<ServiceModelsState> {
    const prov = input.provider.trim().toLowerCase();
    const mod = (input.model || "").trim();
    const mp = (input.modelPath || "").trim();
    if (!prov) return this.load();

    const state = await this.load();
    const now = Date.now();
    const prev = state.lastActive;
    const resolvedModel = mod || (mp ? path.basename(mp) : "");

    state.lastActive = {
      provider: prov,
      model: resolvedModel,
      modelPath: mp || undefined,
      displayName: input.displayName || resolvedModel || prov,
      promptTools: typeof input.promptTools === "boolean" ? input.promptTools : prev?.promptTools,
      responseStyle:
        typeof input.responseStyle === "string" && input.responseStyle.trim()
          ? input.responseStyle.trim()
          : prev?.responseStyle,
      effort:
        typeof input.effort === "string" && input.effort.trim()
          ? input.effort.trim()
          : prev?.effort,
      openuiMode: typeof input.openuiMode === "boolean" ? input.openuiMode : prev?.openuiMode,
      updatedAt: now,
    };

    if (prov !== "mock" && (mod || mp)) {
      state.serviceModels[prov] = {
        provider: prov,
        model: resolvedModel,
        modelPath: mp || undefined,
        displayName: input.displayName || resolvedModel,
        updatedAt: now,
      };

      const dedupKey = `${prov}:${(mp || mod).toLowerCase()}`;
      const filtered = state.recentModels.filter(
        (r) => `${r.provider.toLowerCase()}:${(r.modelPath || r.model).toLowerCase()}` !== dedupKey,
      );
      filtered.unshift({
        provider: prov,
        model: resolvedModel,
        modelPath: mp || undefined,
        displayName: input.displayName || resolvedModel,
        isLocal: input.isLocal,
        usedAt: now,
      });
      state.recentModels = filtered.slice(0, 12);
    }

    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
    return state;
  }
}

export interface CollectLocalInventoryOptions {
  extraDirs?: string[];
  pinnedFiles?: string[];
  warmModel?: { modelPath: string; baseUrl?: string; loadedAt?: number } | null;
  customEndpoints?: Array<{ id: string; name: string; baseUrl: string }>;
  benchmarkStore?: ModelBenchmarkStore;
  routingStore?: RoutingConfigStore;
  settingsStore?: LocalModelSettingsStore;
  serviceModelsStore?: ServiceModelsStore;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  ollamaHost?: string;
  lmStudioBaseUrl?: string;
  llamaCppBaseUrl?: string;
  vllmBaseUrl?: string;
  skipDiskScan?: boolean;
  totalRamBytesOverride?: number;
}

interface OllamaTagModel {
  name: string;
  size?: number;
  modified_at?: string;
  details?: {
    family?: string;
    families?: string[];
    parameter_size?: string;
    quantization_level?: string;
  };
}

interface OllamaPsModel {
  name: string;
  size?: number;
  size_vram?: number;
  expires_at?: string;
  details?: {
    family?: string;
    parameter_size?: string;
    quantization_level?: string;
  };
}

async function fetchJsonWithTimeout<T>(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ ok: true; data: T; latencyMs: number } | { ok: false; latencyMs: number }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    const latencyMs = Math.max(1, Date.now() - started);
    if (!res.ok) return { ok: false, latencyMs };
    const data = (await res.json()) as T;
    return { ok: true, data, latencyMs };
  } catch {
    return { ok: false, latencyMs: Math.max(1, Date.now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** An entry from LM Studio's native /api/v1/models response. */
export interface LmStudioNativeModel {
  key?: string;
  type?: string;
  format?: string | null;
  max_context_length?: number | null;
  quantization?: { name?: string | null } | null;
  loaded_instances?: Array<{ id?: string }>;
  architecture?: string | null;
}

/** The legacy /api/v0 item shape the LM Studio inventory builder consumes. */
export interface LmStudioV0Item {
  id: string;
  state?: string;
  quantization?: string;
  arch?: string;
  max_context_length?: number;
  loaded_context_length?: number;
}

/**
 * Normalize native v1 model entries into the v0 item shape the inventory
 * builder already understands. Loaded state comes from loaded_instances
 * (native v1 has no boolean `loaded` / string `state` field).
 */
export function normalizeLmStudioNativeToV0(models: LmStudioNativeModel[]): LmStudioV0Item[] {
  return models
    .filter((m): m is LmStudioNativeModel & { key: string } => typeof m.key === "string" && m.key.length > 0)
    .map((m) => ({
      id: m.key,
      state: (m.loaded_instances?.length ?? 0) > 0 ? "loaded" : "not-loaded",
      quantization: m.quantization?.name ?? undefined,
      arch: m.architecture ?? undefined,
      max_context_length: m.max_context_length ?? undefined,
    }));
}

export async function collectLocalInventory(
  opts: CollectLocalInventoryOptions = {},
): Promise<LocalInventorySnapshot> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 900;
  const totalRamBytes = opts.totalRamBytesOverride ?? os.totalmem();
  const freeRamBytes = os.freemem();

  const ollamaBase = (opts.ollamaHost ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434")
    .replace(/\/v1\/?$/, "")
    .replace(/\/+$/, "");
  const lmStudioBase = (opts.lmStudioBaseUrl ?? process.env.LMSTUDIO_BASE_URL ?? "http://127.0.0.1:1234")
    .replace(/\/v1\/?$/, "")
    .replace(/\/+$/, "");
  const llamaCppBase = (opts.llamaCppBaseUrl ?? process.env.LLAMACPP_BASE_URL ?? "http://127.0.0.1:8080")
    .replace(/\/v1\/?$/, "")
    .replace(/\/+$/, "");
  const strataBase = (process.env.STRATA_BASE_URL ?? "http://127.0.0.1:18500")
    .replace(/\/v1\/?$/, "")
    .replace(/\/+$/, "");
  const vllmBase = (opts.vllmBaseUrl ?? process.env.VLLM_BASE_URL ?? "http://127.0.0.1:8000")
    .replace(/\/v1\/?$/, "")
    .replace(/\/+$/, "");

  const benchmarkStore = opts.benchmarkStore ?? new ModelBenchmarkStore();
  const routingStore = opts.routingStore ?? new RoutingConfigStore();
  const settingsStore = opts.settingsStore ?? new LocalModelSettingsStore();
  const serviceModelsStore = opts.serviceModelsStore ?? new ServiceModelsStore();

  const [
    ollamaTagsRes,
    ollamaPsRes,
    lmV1NativeRes,
    lmV0Res,
    lmV1Res,
    llamaCppRes,
    strataRes,
    vllmRes,
    diskEntries,
    benchmarks,
    routing,
    allSettings,
    serviceState,
  ] = await Promise.all([
    fetchJsonWithTimeout<{ models?: OllamaTagModel[] }>(fetchImpl, `${ollamaBase}/api/tags`, timeoutMs),
    fetchJsonWithTimeout<{ models?: OllamaPsModel[] }>(fetchImpl, `${ollamaBase}/api/ps`, timeoutMs),
    fetchJsonWithTimeout<{ models?: LmStudioNativeModel[] }>(
      fetchImpl,
      `${lmStudioBase}/api/v1/models`,
      timeoutMs,
    ),
    fetchJsonWithTimeout<{
      data?: Array<{
        id: string;
        state?: string;
        quantization?: string;
        arch?: string;
        max_context_length?: number;
        loaded_context_length?: number;
      }>;
    }>(fetchImpl, `${lmStudioBase}/api/v0/models`, timeoutMs),
    fetchJsonWithTimeout<{ data?: Array<{ id: string }> }>(fetchImpl, `${lmStudioBase}/v1/models`, timeoutMs),
    fetchJsonWithTimeout<{ data?: Array<{ id: string }> }>(fetchImpl, `${llamaCppBase}/v1/models`, timeoutMs),
    fetchJsonWithTimeout<{ data?: Array<{ id: string }> }>(fetchImpl, `${strataBase}/v1/models`, timeoutMs),
    fetchJsonWithTimeout<{ data?: Array<{ id: string }> }>(fetchImpl, `${vllmBase}/v1/models`, timeoutMs),
    opts.skipDiskScan ? Promise.resolve<LocalModelEntry[]>([]) : discoverLocalModelFiles(opts.extraDirs ?? []),
    benchmarkStore.getAll(),
    routingStore.load(),
    settingsStore.getAll(),
    serviceModelsStore.load(),
  ]);

  const recentByKey = new Map<string, number>();
  for (const r of serviceState.recentModels) {
    const k = makeBenchmarkKey(r.provider, r.modelPath || r.model);
    if (!recentByKey.has(k)) recentByKey.set(k, r.usedAt);
  }

  const health: LocalRuntimeHealth[] = [];
  const models: NormalizedLocalModel[] = [];
  const seenKeys = new Set<string>();

  const attachBenchmarkAndRam = (
    partial: Omit<
      NormalizedLocalModel,
      | "ramEstimateBytes"
      | "exceedsRam"
      | "ramWarning"
      | "tok_s"
      | "ttftMs"
      | "lastTestedAt"
      | "lastTestOk"
      | "paramsBillions"
      | "settings"
      | "lastUsedAt"
    >,
    paramsBillions?: number,
  ): NormalizedLocalModel => {
    const ramEstimateBytes = estimateRamBytes(partial.sizeBytes, paramsBillions, partial.quant);
    const exceedsRam = ramEstimateBytes > 0 && ramEstimateBytes > totalRamBytes * 0.8;
    const ramWarning = exceedsRam
      ? `Est. ${formatGiB(ramEstimateBytes)} RAM exceeds 80% of machine RAM (${formatGiB(totalRamBytes)})`
      : undefined;
    const bench =
      benchmarks[partial.key] ||
      (partial.path ? benchmarks[makeBenchmarkKey("gguf", partial.path)] : undefined) ||
      benchmarks[makeBenchmarkKey(partial.source, partial.id)];
    const settings =
      allSettings[partial.key] ||
      (partial.path ? allSettings[makeBenchmarkKey("gguf", partial.path)] : undefined) ||
      allSettings[makeBenchmarkKey(partial.source, partial.id)];
    const lastUsedAt =
      recentByKey.get(partial.key) ||
      (partial.path ? recentByKey.get(makeBenchmarkKey("gguf", partial.path)) : undefined) ||
      recentByKey.get(makeBenchmarkKey(partial.source, partial.id));
    const resolvedTools = bench?.verifiedTools ?? partial.tools;
    return {
      ...partial,
      tools: resolvedTools,
      toolsVerified: Boolean(bench?.verifiedTools),
      chatOnly: resolvedTools === "no",
      paramsBillions,
      context: settings?.contextSize || partial.context,
      ramEstimateBytes,
      exceedsRam,
      ramWarning,
      tok_s: bench?.ok && bench.tokensPerSec > 0 ? bench.tokensPerSec : undefined,
      ttftMs: bench?.ttftMs,
      lastTestedAt: bench?.testedAt,
      lastTestOk: bench ? bench.ok : undefined,
      settings,
      lastUsedAt,
    };
  };

  // 1. Ollama (/api/tags + /api/ps)
  const ollamaPsMap = new Map<string, OllamaPsModel>();
  if (ollamaPsRes.ok) {
    for (const m of ollamaPsRes.data.models ?? []) {
      ollamaPsMap.set(m.name.toLowerCase(), m);
    }
  }
  const ollamaModels = ollamaTagsRes.ok ? (ollamaTagsRes.data.models ?? []) : [];
  health.push({
    id: "ollama",
    runtime: "ollama",
    label: "Ollama",
    base: ollamaBase,
    reachable: ollamaTagsRes.ok,
    latencyMs: ollamaTagsRes.latencyMs,
    modelsCount: ollamaModels.length,
    loadedCount: ollamaPsMap.size,
    startHint: "Run `ollama serve` or open the Ollama app",
  });

  for (const m of ollamaModels) {
    const key = makeBenchmarkKey("ollama", m.name);
    seenKeys.add(key);
    const ps = ollamaPsMap.get(m.name.toLowerCase());
    const parsed = parseModelMetadataFromName(m.name, {
      family: m.details?.family,
      params: m.details?.parameter_size,
      quant: m.details?.quantization_level,
    });
    const caps = inferModelCapabilities({
      name: m.name,
      family: parsed.family,
      paramsBillions: parsed.paramsBillions,
    });
    models.push(
      attachBenchmarkAndRam(
        {
          id: m.name,
          key,
          name: m.name,
          displayName: parsed.displayName,
          family: parsed.family,
          params: parsed.params,
          quant: parsed.quant,
          sizeBytes: m.size ?? 0,
          context: caps.contextWindow,
          source: "ollama",
          sourceLabel: "Ollama",
          state: ps ? "loaded" : "stopped",
          baseUrl: ollamaBase,
          path: path.join(os.homedir(), ".ollama", "models"),
          mtimeMs: m.modified_at ? Date.parse(m.modified_at) || undefined : undefined,
          tools: caps.tools,
          vision: caps.vision,
          reasoning: caps.reasoning,
          languages: caps.languages,
          chatOnly: caps.chatOnly,
          vramBytes: ps?.size_vram,
        },
        parsed.paramsBillions,
      ),
    );
  }

  // 2. LM Studio — native /api/v1/models preferred (richest: loaded_instances,
  //    format, context), then legacy /api/v0/models, then OpenAI-compat /v1.
  const lmNative = lmV1NativeRes.ok ? (lmV1NativeRes.data.models ?? []) : [];
  const lmReachable = lmV1NativeRes.ok || lmV0Res.ok || lmV1Res.ok;
  const lmV0List =
    lmNative.length > 0
      ? normalizeLmStudioNativeToV0(lmNative)
      : lmV0Res.ok
        ? (lmV0Res.data.data ?? [])
        : [];
  const lmV1List = lmV1Res.ok ? (lmV1Res.data.data ?? []) : [];
  const lmLoadedCount = lmV0List.filter((m) => m.state === "loaded").length;
  health.push({
    id: "lmstudio",
    runtime: "lmstudio",
    label: "LM Studio",
    base: lmStudioBase,
    reachable: lmReachable,
    latencyMs: lmV1NativeRes.ok ? lmV1NativeRes.latencyMs : lmV0Res.ok ? lmV0Res.latencyMs : lmV1Res.latencyMs,
    modelsCount: lmV0List.length || lmV1List.length,
    loadedCount: lmLoadedCount,
    startHint: "Open LM Studio → Developer → Start Local Server (port 1234)",
  });

  if (lmV0List.length > 0) {
    for (const m of lmV0List) {
      const key = makeBenchmarkKey("lmstudio", m.id);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const parsed = parseModelMetadataFromName(m.id, {
        family: m.arch,
        quant: m.quantization,
      });
      const caps = inferModelCapabilities({
        name: m.id,
        family: parsed.family,
        paramsBillions: parsed.paramsBillions,
        ollamaContextLength: m.loaded_context_length || m.max_context_length,
      });
      models.push(
        attachBenchmarkAndRam(
          {
            id: m.id,
            key,
            name: m.id,
            displayName: parsed.displayName,
            family: parsed.family,
            params: parsed.params,
            quant: parsed.quant,
            sizeBytes: 0,
            context: caps.contextWindow,
            source: "lmstudio",
            sourceLabel: "LM Studio",
            state: m.state === "loaded" ? "loaded" : "stopped",
            baseUrl: `${lmStudioBase}/v1`,
            tools: caps.tools,
            vision: caps.vision,
            reasoning: caps.reasoning,
            languages: caps.languages,
            chatOnly: caps.chatOnly,
          },
          parsed.paramsBillions,
        ),
      );
    }
  } else if (lmV1List.length > 0) {
    for (const m of lmV1List) {
      const key = makeBenchmarkKey("lmstudio", m.id);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const parsed = parseModelMetadataFromName(m.id);
      const caps = inferModelCapabilities({
        name: m.id,
        family: parsed.family,
        paramsBillions: parsed.paramsBillions,
      });
      models.push(
        attachBenchmarkAndRam(
          {
            id: m.id,
            key,
            name: m.id,
            displayName: parsed.displayName,
            family: parsed.family,
            params: parsed.params,
            quant: parsed.quant,
            sizeBytes: 0,
            context: caps.contextWindow,
            source: "lmstudio",
            sourceLabel: "LM Studio",
            state: "loaded",
            baseUrl: `${lmStudioBase}/v1`,
            tools: caps.tools,
            vision: caps.vision,
            reasoning: caps.reasoning,
            languages: caps.languages,
            chatOnly: caps.chatOnly,
          },
          parsed.paramsBillions,
        ),
      );
    }
  }

  // 3. llama.cpp / MLX (:8080)
  const llamaCppList = llamaCppRes.ok ? (llamaCppRes.data.data ?? []) : [];
  health.push({
    id: "llamacpp",
    runtime: "llamacpp",
    label: "llama.cpp / MLX",
    base: llamaCppBase,
    reachable: llamaCppRes.ok,
    latencyMs: llamaCppRes.latencyMs,
    modelsCount: llamaCppList.length,
    loadedCount: llamaCppList.length,
    startHint: "Run `llama-server -m model.gguf --port 8080` or `mlx_lm.server`",
  });
  for (const m of llamaCppList) {
    const key = makeBenchmarkKey("llamacpp", m.id);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const parsed = parseModelMetadataFromName(m.id);
    const caps = inferModelCapabilities({ name: m.id, family: parsed.family, paramsBillions: parsed.paramsBillions });
    models.push(
      attachBenchmarkAndRam(
        {
          id: m.id,
          key,
          name: m.id,
          displayName: parsed.displayName,
          family: parsed.family,
          params: parsed.params,
          quant: parsed.quant,
          sizeBytes: 0,
          context: caps.contextWindow,
          source: "llamacpp",
          sourceLabel: "llama.cpp",
          state: "running",
          baseUrl: `${llamaCppBase}/v1`,
          tools: caps.tools,
          vision: caps.vision,
          reasoning: caps.reasoning,
          languages: caps.languages,
          chatOnly: caps.chatOnly,
        },
        parsed.paramsBillions,
      ),
    );
  }

  // 3b. Strata MoE Engine (:18500)
  const strataList = strataRes.ok ? (strataRes.data.data ?? []) : [];
  health.push({
    id: "strata",
    runtime: "strata",
    label: "Strata MoE",
    base: strataBase,
    reachable: strataRes.ok,
    latencyMs: strataRes.latencyMs,
    modelsCount: strataList.length,
    loadedCount: strataList.length,
    startHint: "Run `strata launch --family qwen --model q2_0 --port 18500`",
  });
  for (const m of strataList) {
    const key = makeBenchmarkKey("strata", m.id);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const parsed = parseModelMetadataFromName(m.id);
    const caps = inferModelCapabilities({ name: m.id, family: parsed.family, paramsBillions: parsed.paramsBillions });
    models.push(
      attachBenchmarkAndRam(
        {
          id: m.id,
          key,
          name: m.id,
          displayName: parsed.displayName,
          family: parsed.family,
          params: parsed.params,
          quant: parsed.quant,
          sizeBytes: 0,
          context: caps.contextWindow,
          source: "strata",
          sourceLabel: "Strata MoE",
          state: "running",
          baseUrl: `${strataBase}/v1`,
          tools: caps.tools,
          vision: caps.vision,
          reasoning: caps.reasoning,
          languages: caps.languages,
          chatOnly: caps.chatOnly,
        },
        parsed.paramsBillions,
      ),
    );
  }

  // 4. vLLM (:8000)
  const vllmList = vllmRes.ok ? (vllmRes.data.data ?? []) : [];
  health.push({
    id: "vllm",
    runtime: "vllm",
    label: "vLLM",
    base: vllmBase,
    reachable: vllmRes.ok,
    latencyMs: vllmRes.latencyMs,
    modelsCount: vllmList.length,
    loadedCount: vllmList.length,
    startHint: "Run `vllm serve <model> --port 8000`",
  });
  for (const m of vllmList) {
    const key = makeBenchmarkKey("vllm", m.id);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const parsed = parseModelMetadataFromName(m.id);
    const caps = inferModelCapabilities({ name: m.id, family: parsed.family, paramsBillions: parsed.paramsBillions });
    models.push(
      attachBenchmarkAndRam(
        {
          id: m.id,
          key,
          name: m.id,
          displayName: parsed.displayName,
          family: parsed.family,
          params: parsed.params,
          quant: parsed.quant,
          sizeBytes: 0,
          context: caps.contextWindow,
          source: "vllm",
          sourceLabel: "vLLM",
          state: "running",
          baseUrl: `${vllmBase}/v1`,
          tools: caps.tools,
          vision: caps.vision,
          reasoning: caps.reasoning,
          languages: caps.languages,
          chatOnly: caps.chatOnly,
        },
        parsed.paramsBillions,
      ),
    );
  }

  // 5. Custom local endpoints (e.g. custom llama.cpp / local OpenAI-compatible URL)
  if (opts.customEndpoints?.length) {
    const customProbes = await Promise.all(
      opts.customEndpoints.map(async (ep) => {
        const clean = ep.baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
        const res = await fetchJsonWithTimeout<{ data?: Array<{ id: string }> }>(
          fetchImpl,
          `${clean}/v1/models`,
          timeoutMs,
        );
        return { ep, clean, res };
      }),
    );
    for (const { ep, clean, res } of customProbes) {
      const list = res.ok ? (res.data.data ?? []) : [];
      health.push({
        id: ep.id,
        runtime: "custom",
        label: ep.name || ep.id,
        base: clean,
        reachable: res.ok,
        latencyMs: res.latencyMs,
        modelsCount: list.length,
        loadedCount: list.length,
        startHint: `Check custom server at ${clean}`,
        isCustom: true,
      });
    }
  }

  // 6. On-disk models: Ollama manifests (when daemon is down!) + GGUF files + pinned files
  const ggufByAbs = new Map<string, { entry: LocalModelEntry; pinned?: boolean }>();
  for (const entry of diskEntries) {
    if (entry.source === "ollama") {
      const key = makeBenchmarkKey("ollama", entry.id);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      // Manifest exists on disk, but Ollama daemon is not reachable -> "server_down"
      const parsed = parseModelMetadataFromName(entry.id);
      const caps = inferModelCapabilities({
        name: entry.id,
        family: parsed.family,
        paramsBillions: parsed.paramsBillions,
      });
      models.push(
        attachBenchmarkAndRam(
          {
            id: entry.id,
            key,
            name: entry.id,
            displayName: parsed.displayName,
            family: parsed.family,
            params: parsed.params,
            quant: parsed.quant,
            sizeBytes: entry.sizeBytes ?? 0,
            context: caps.contextWindow,
            source: "ollama",
            sourceLabel: "Ollama",
            state: ollamaTagsRes.ok ? "stopped" : "server_down",
            baseUrl: ollamaBase,
            path: entry.path,
            tools: caps.tools,
            vision: caps.vision,
            reasoning: caps.reasoning,
            languages: caps.languages,
            chatOnly: caps.chatOnly,
          },
          parsed.paramsBillions,
        ),
      );
    } else if ((entry.source === "gguf-file" || entry.source === "lmstudio") && entry.path) {
      const abs = path.resolve(entry.path);
      const norm = process.platform === "darwin" ? abs.toLowerCase() : abs;
      if (!ggufByAbs.has(norm)) {
        ggufByAbs.set(norm, { entry: { ...entry, path: abs } });
      }
    }
  }

  // Also include directly downloaded ~/Downloads/*.gguf & explicitly pinned files
  if (!opts.skipDiskScan) {
    try {
      const dlDir = path.join(os.homedir(), "Downloads");
      const dlEntries = await readdir(dlDir, { withFileTypes: true });
      for (const e of dlEntries) {
        if (e.isFile() && e.name.toLowerCase().endsWith(".gguf")) {
          const abs = path.resolve(path.join(dlDir, e.name));
          const norm = process.platform === "darwin" ? abs.toLowerCase() : abs;
          if (!ggufByAbs.has(norm)) {
            try {
              const st = await stat(abs);
              ggufByAbs.set(norm, {
                entry: { id: e.name, source: "gguf-file", path: abs, sizeBytes: st.size },
              });
            } catch {}
          }
        }
      }
    } catch {}
  }

  for (const fp of opts.pinnedFiles ?? []) {
    const expanded = fp.startsWith("~/") ? path.join(os.homedir(), fp.slice(2)) : fp;
    const abs = path.resolve(expanded);
    const norm = process.platform === "darwin" ? abs.toLowerCase() : abs;
    try {
      const st = await stat(abs);
      if (st.isFile()) {
        ggufByAbs.set(norm, {
          entry: { id: path.basename(abs), source: "gguf-file", path: abs, sizeBytes: st.size },
          pinned: true,
        });
      }
    } catch {}
  }

  const warmAbs = opts.warmModel?.modelPath ? path.resolve(opts.warmModel.modelPath) : "";
  for (const { entry, pinned } of ggufByAbs.values()) {
    const abs = entry.path!;
    const key = makeBenchmarkKey("gguf", abs);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    let sizeBytes = entry.sizeBytes ?? 0;
    let mtimeMs: number | undefined;
    try {
      const st = await stat(abs);
      sizeBytes = st.size;
      mtimeMs = st.mtimeMs;
    } catch {}

    const parsed = parseModelMetadataFromName(entry.id);
    const caps = inferModelCapabilities({
      name: entry.id,
      family: parsed.family,
      paramsBillions: parsed.paramsBillions,
    });
    const isWarm = warmAbs && (process.platform === "darwin" ? warmAbs.toLowerCase() === abs.toLowerCase() : warmAbs === abs);
    models.push(
      attachBenchmarkAndRam(
        {
          id: entry.id,
          key,
          name: entry.id,
          displayName: parsed.displayName,
          family: parsed.family,
          params: parsed.params,
          quant: parsed.quant,
          sizeBytes,
          context: caps.contextWindow,
          source: entry.source === "lmstudio" ? "lmstudio" : "gguf",
          sourceLabel: pinned ? "Hard Drive GGUF" : entry.source === "lmstudio" ? "LM Studio GGUF" : "Local GGUF",
          state: isWarm ? "loaded" : "stopped",
          baseUrl: isWarm ? opts.warmModel?.baseUrl || "http://127.0.0.1 (managed)" : undefined,
          path: abs,
          mtimeMs,
          pinned,
          tools: caps.tools,
          vision: caps.vision,
          reasoning: caps.reasoning,
          languages: caps.languages,
          chatOnly: caps.chatOnly,
        },
        parsed.paramsBillions,
      ),
    );
  }

  // Sort: loaded/running first, then tools=yes, then largest/recent
  const stateRank: Record<LocalModelState, number> = {
    running: 0,
    loaded: 1,
    stopped: 2,
    server_down: 3,
    missing: 4,
  };
  const toolRank: Record<ToolSupportLevel, number> = { yes: 0, partial: 1, no: 2 };
  models.sort(
    (a, b) =>
      stateRank[a.state] - stateRank[b.state] ||
      toolRank[a.tools] - toolRank[b.tools] ||
      a.displayName.localeCompare(b.displayName),
  );

  // Machine disk metrics
  const modelsDir = path.join(os.homedir(), "models");
  let freeDiskBytes = 0;
  let totalDiskBytes = 0;
  try {
    const fsStats = await statfs(os.homedir());
    freeDiskBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
    totalDiskBytes = Number(fsStats.blocks) * Number(fsStats.bsize);
  } catch {}

  const localModelsDiskBytes = models.reduce((acc, m) => acc + (m.sizeBytes || 0), 0);

  return {
    health,
    models,
    machine: {
      totalRamBytes,
      freeRamBytes,
      localModelsDiskBytes,
      freeDiskBytes,
      totalDiskBytes,
      modelsDir,
    },
    routing,
    serviceModels: serviceState.serviceModels,
    recentModels: serviceState.recentModels,
    collectedAt: Date.now(),
  };
}
