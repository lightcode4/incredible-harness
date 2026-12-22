import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type BuiltInApiProviderId =
  | "anthropic"
  | "openai"
  | "openrouter"
  | "gemini"
  | "deepseek"
  | "groq"
  | "cerebras"
  | "nvidia"
  | "xai"
  | "mistral"
  | "cohere"
  | "together"
  | "fireworks"
  | "huggingface"
  | "github-models"
  | "sambanova"
  | "siliconflow"
  | "perplexity"
  | "zhipu"
  | "moonshot"
  | "qwen"
  | "requesty"
  | "pollinations"
  | "ovh"
  | "llm7"
  | "custom";

export type ApiProviderId = BuiltInApiProviderId | (string & {});

export type ApiProviderProtocol = "anthropic" | "openai" | "gemini";

export interface ApiProviderPreset {
  id: ApiProviderId;
  name: string;
  protocol: ApiProviderProtocol;
  defaultBaseUrl: string;
  envVar: string;
  keyPlaceholder: string;
  docsUrl: string;
  suggestedModels: string[];
  tierHint?: string;
  keyless?: boolean;
  keyPrefixes?: string[];
  aliases?: string[];
  isCustom?: boolean;
}

export interface SavedProviderConfig {
  name?: string;
  protocol?: ApiProviderProtocol;
  isCustom?: boolean;
  enabled?: boolean;
  apiKey?: string;
  baseUrl?: string;
  models?: string[];
  lastTestedAt?: number;
  lastStatus?: "connected" | "error";
  lastError?: string;
}

export interface ProviderPublicState {
  id: ApiProviderId;
  name: string;
  protocol: ApiProviderProtocol;
  baseUrl: string;
  defaultBaseUrl: string;
  docsUrl: string;
  tierHint?: string;
  keyless?: boolean;
  keyPrefixes?: string[];
  aliases?: string[];
  hasKey: boolean;
  configured: boolean;
  keyHint: string;
  models: string[];
  suggestedModels: string[];
  lastTestedAt?: number;
  lastStatus?: "connected" | "error";
  lastError?: string;
  keyPlaceholder: string;
  isCustom?: boolean;
}

export const API_PROVIDER_PRESETS: ApiProviderPreset[] = [
  {
    id: "anthropic",
    name: "Claude (Anthropic)",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    envVar: "ANTHROPIC_API_KEY",
    keyPlaceholder: "sk-ant-...",
    docsUrl: "https://console.anthropic.com/settings/keys",
    tierHint: "API key",
    keyPrefixes: ["sk-ant-"],
    aliases: ["claude", "anthropic", "sonnet", "opus"],
    suggestedModels: [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-3-5-haiku-latest",
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    envVar: "OPENAI_API_KEY",
    keyPlaceholder: "sk-proj-...",
    docsUrl: "https://platform.openai.com/api-keys",
    tierHint: "API key",
    keyPrefixes: ["sk-proj-", "sk-svcacct-"],
    aliases: ["chatgpt", "gpt", "gpt-4o", "o3", "o4"],
    suggestedModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-4.1", "gpt-4o", "o4-mini"],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openai",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    envVar: "OPENROUTER_API_KEY",
    keyPlaceholder: "sk-or-v1-...",
    docsUrl: "https://openrouter.ai/keys",
    tierHint: "Free models + paid",
    keyPrefixes: ["sk-or-v1-", "sk-or-"],
    aliases: ["or", "router", "free"],
    suggestedModels: [
      "anthropic/claude-opus-5-6",
      "anthropic/claude-sonnet-5-6",
      "openai/gpt-6.2-sol",
      "google/gemini-3.5-flash",
      "x-ai/grok-build-0.1",
      "deepseek/deepseek-v4.1-flash-1214",
    ],
  },
  {
    id: "gemini",
    name: "Google AI Studio (Gemini)",
    protocol: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envVar: "GEMINI_API_KEY",
    keyPlaceholder: "AIza...",
    docsUrl: "https://aistudio.google.com/apikey",
    tierHint: "Free tier",
    keyPrefixes: ["AIza"],
    aliases: ["google", "aistudio", "gemini"],
    suggestedModels: ["gemini-4-neon", "gemini-3.5-flash", "gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "groq",
    name: "Groq",
    protocol: "openai",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    envVar: "GROQ_API_KEY",
    keyPlaceholder: "gsk_...",
    docsUrl: "https://console.groq.com/keys",
    tierHint: "Free tier · fast",
    keyPrefixes: ["gsk_"],
    aliases: ["groq", "llama", "fast"],
    suggestedModels: ["llama-3.3-70b-versatile", "qwen-qwq-32b", "mixtral-8x7b-32768"],
  },
  {
    id: "cerebras",
    name: "Cerebras",
    protocol: "openai",
    defaultBaseUrl: "https://api.cerebras.ai/v1",
    envVar: "CEREBRAS_API_KEY",
    keyPlaceholder: "csk-...",
    docsUrl: "https://cloud.cerebras.ai",
    tierHint: "Free tier · ultra-fast",
    keyPrefixes: ["csk-"],
    aliases: ["cerebras", "wafer", "fast"],
    suggestedModels: ["llama-3.3-70b", "qwen-3-32b", "llama3.1-8b"],
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    protocol: "openai",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    envVar: "NVIDIA_API_KEY",
    keyPlaceholder: "nvapi-...",
    docsUrl: "https://build.nvidia.com/settings/api-keys",
    tierHint: "Free credits",
    keyPrefixes: ["nvapi-"],
    aliases: ["nvidia", "nim", "nemotron"],
    suggestedModels: [
      "meta/llama-3.3-70b-instruct",
      "deepseek-ai/deepseek-r1",
      "nvidia/llama-3.1-nemotron-70b-instruct",
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    envVar: "DEEPSEEK_API_KEY",
    keyPlaceholder: "sk-...",
    docsUrl: "https://platform.deepseek.com/api_keys",
    tierHint: "API key",
    aliases: ["deepseek", "v4", "flash", "r1", "v3"],
    // V4 naming since 2026: `deepseek-chat`/`deepseek-reasoner` were retired and
    // now alias V4-Flash, so they are offered last as compatibility names.
    suggestedModels: ["deepseek-v4-pro", "deepseek-v4.1-flash-1214", "deepseek-flash", "deepseek-chat"],
  },
  {
    id: "xai",
    name: "xAI (Grok)",
    protocol: "openai",
    defaultBaseUrl: "https://api.x.ai/v1",
    envVar: "XAI_API_KEY",
    keyPlaceholder: "xai-...",
    docsUrl: "https://console.x.ai/",
    tierHint: "API key",
    keyPrefixes: ["xai-"],
    aliases: ["grok", "xai", "twitter"],
    suggestedModels: ["grok-build-0.1", "grok-4.7", "grok-3", "grok-3-mini"],
  },
  {
    id: "mistral",
    name: "Mistral AI",
    protocol: "openai",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    envVar: "MISTRAL_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://console.mistral.ai/api-keys/",
    tierHint: "Free tier",
    aliases: ["mistral", "codestral", "devstral"],
    suggestedModels: ["mistral-large-latest", "codestral-latest", "mistral-small-latest"],
  },
  {
    id: "cohere",
    name: "Cohere",
    protocol: "openai",
    defaultBaseUrl: "https://api.cohere.ai/compatibility/v1",
    envVar: "COHERE_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://dashboard.cohere.com/api-keys",
    tierHint: "Free trial key",
    aliases: ["cohere", "command-r", "command-a"],
    suggestedModels: ["command-a-03-2025", "command-r-plus", "command-r"],
  },
  {
    id: "huggingface",
    name: "HuggingFace Router",
    protocol: "openai",
    defaultBaseUrl: "https://router.huggingface.co/v1",
    envVar: "HF_TOKEN",
    keyPlaceholder: "hf_...",
    docsUrl: "https://huggingface.co/settings/tokens",
    tierHint: "Free tier",
    keyPrefixes: ["hf_"],
    aliases: ["hf", "huggingface", "hugging face"],
    suggestedModels: [
      "meta-llama/Llama-3.3-70B-Instruct",
      "Qwen/Qwen2.5-Coder-32B-Instruct",
      "deepseek-ai/DeepSeek-R1",
    ],
  },
  {
    id: "github-models",
    name: "GitHub Models",
    protocol: "openai",
    defaultBaseUrl: "https://models.inference.ai.azure.com",
    envVar: "GITHUB_TOKEN",
    keyPlaceholder: "ghp_... or github_pat_...",
    docsUrl: "https://github.com/settings/tokens",
    tierHint: "Free with GitHub PAT",
    keyPrefixes: ["ghp_", "github_pat_"],
    aliases: ["github", "azure", "gh"],
    suggestedModels: ["gpt-4o", "gpt-4o-mini", "DeepSeek-R1", "Llama-3.3-70B-Instruct"],
  },
  {
    id: "sambanova",
    name: "SambaNova Cloud",
    protocol: "openai",
    defaultBaseUrl: "https://api.sambanova.ai/v1",
    envVar: "SAMBANOVA_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://cloud.sambanova.ai/apis",
    tierHint: "Free tier · fast",
    aliases: ["sambanova", "samba"],
    suggestedModels: ["Meta-Llama-3.3-70B-Instruct", "DeepSeek-R1", "Qwen2.5-Coder-32B-Instruct"],
  },
  {
    id: "together",
    name: "Together AI",
    protocol: "openai",
    defaultBaseUrl: "https://api.together.xyz/v1",
    envVar: "TOGETHER_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://api.together.xyz/settings/api-keys",
    tierHint: "API key",
    aliases: ["together"],
    suggestedModels: [
      "meta-llama/Llama-3.3-70B-Instruct-Turbo",
      "Qwen/Qwen2.5-Coder-32B-Instruct",
      "deepseek-ai/DeepSeek-R1",
    ],
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    protocol: "openai",
    defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
    envVar: "FIREWORKS_API_KEY",
    keyPlaceholder: "fw_...",
    docsUrl: "https://fireworks.ai/account/api-keys",
    tierHint: "API key",
    keyPrefixes: ["fw_"],
    aliases: ["fireworks"],
    suggestedModels: [
      "accounts/fireworks/models/deepseek-v3",
      "accounts/fireworks/models/llama-v3p3-70b-instruct",
    ],
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    protocol: "openai",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    envVar: "SILICONFLOW_API_KEY",
    keyPlaceholder: "sk-...",
    docsUrl: "https://siliconflow.com",
    tierHint: "Free tier",
    aliases: ["siliconflow", "sf"],
    suggestedModels: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-Coder-32B-Instruct"],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    protocol: "openai",
    defaultBaseUrl: "https://api.perplexity.ai",
    envVar: "PERPLEXITY_API_KEY",
    keyPlaceholder: "pplx-...",
    docsUrl: "https://www.perplexity.ai/settings/api",
    tierHint: "Web search models",
    keyPrefixes: ["pplx-"],
    aliases: ["perplexity", "sonar"],
    suggestedModels: ["sonar-pro", "sonar", "sonar-reasoning-pro"],
  },
  {
    id: "zhipu",
    name: "Zhipu AI (Z.ai / GLM)",
    protocol: "openai",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    envVar: "ZHIPU_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://z.ai/manage-apikey/apikey-list",
    tierHint: "Free GLM-4-Flash",
    aliases: ["zhipu", "zai", "z.ai", "glm"],
    suggestedModels: ["glm-4-flash", "glm-4-plus"],
  },
  {
    id: "moonshot",
    name: "Moonshot AI (Kimi)",
    protocol: "openai",
    defaultBaseUrl: "https://api.moonshot.ai/v1",
    envVar: "MOONSHOT_API_KEY",
    keyPlaceholder: "sk-...",
    docsUrl: "https://platform.moonshot.ai/console/api-keys",
    tierHint: "API key",
    aliases: ["kimi", "moonshot"],
    suggestedModels: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
  },
  {
    id: "qwen",
    name: "Qwen / DashScope",
    protocol: "openai",
    defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    envVar: "DASHSCOPE_API_KEY",
    keyPlaceholder: "sk-...",
    docsUrl: "https://dashscope.console.aliyun.com/apiKey",
    tierHint: "Free quota",
    aliases: ["qwen", "alibaba", "dashscope"],
    suggestedModels: ["qwen-max", "qwen-plus", "qwen-coder-plus"],
  },
  {
    id: "requesty",
    name: "Requesty",
    protocol: "openai",
    defaultBaseUrl: "https://router.requesty.ai/v1",
    envVar: "REQUESTY_API_KEY",
    keyPlaceholder: "rqsty-...",
    docsUrl: "https://www.requesty.ai",
    tierHint: "Free router key",
    keyPrefixes: ["rqsty-"],
    aliases: ["requesty", "router"],
    suggestedModels: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
  },
  {
    id: "pollinations",
    name: "Pollinations",
    protocol: "openai",
    defaultBaseUrl: "https://text.pollinations.ai/openai",
    envVar: "POLLINATIONS_API_KEY",
    keyPlaceholder: "Optional — works without a key",
    docsUrl: "https://enter.pollinations.ai",
    tierHint: "No key needed",
    keyless: true,
    aliases: ["pollinations", "free", "keyless"],
    suggestedModels: ["openai", "mistral", "deepseek"],
  },
  {
    id: "ovh",
    name: "OVH AI Endpoints",
    protocol: "openai",
    defaultBaseUrl: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
    envVar: "OVH_AI_ENDPOINTS_ACCESS_TOKEN",
    keyPlaceholder: "Optional — works without a key",
    docsUrl: "https://endpoints.ai.cloud.ovh.net",
    tierHint: "No key needed",
    keyless: true,
    aliases: ["ovh", "free", "keyless"],
    suggestedModels: ["Meta-Llama-3_3-70B-Instruct", "Qwen2.5-Coder-32B-Instruct"],
  },
  {
    id: "llm7",
    name: "LLM7",
    protocol: "openai",
    defaultBaseUrl: "https://api.llm7.io/v1",
    envVar: "LLM7_API_KEY",
    keyPlaceholder: "Optional — works without a key",
    docsUrl: "https://llm7.io",
    tierHint: "No key needed",
    keyless: true,
    aliases: ["llm7", "free", "keyless"],
    suggestedModels: ["gpt-4.1-mini", "deepseek-r1"],
  },
  {
    id: "custom",
    name: "Custom OpenAI-Compatible",
    protocol: "openai",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    envVar: "CUSTOM_OPENAI_API_KEY",
    keyPlaceholder: "sk-... (optional for local)",
    docsUrl: "",
    tierHint: "Custom URL",
    keyless: true,
    aliases: ["custom", "local", "vllm", "litellm", "llama.cpp"],
    suggestedModels: [],
    isCustom: true,
  },
];

export function detectProviderFromKey(apiKey: string): BuiltInApiProviderId | undefined {
  const clean = apiKey.trim();
  if (!clean) return undefined;
  for (const preset of API_PROVIDER_PRESETS) {
    if (!preset.keyPrefixes?.length) continue;
    if (preset.keyPrefixes.some((pfx) => clean.startsWith(pfx))) {
      return preset.id as BuiltInApiProviderId;
    }
  }
  return undefined;
}

function maskKey(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 5)}••••${key.slice(-4)}`;
}

/**
 * Stores user API provider keys & live-fetched model catalogs in `~/.harness/providers.json`
 * (outside project repos so keys stay private and work across all folders!).
 */
export class ProviderKeyStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "providers.json");
  }

  async readAll(): Promise<Partial<Record<ApiProviderId, SavedProviderConfig>>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      return (JSON.parse(raw) as Partial<Record<ApiProviderId, SavedProviderConfig>>) ?? {};
    } catch {
      return {};
    }
  }

  async writeAll(data: Partial<Record<ApiProviderId, SavedProviderConfig>>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
    await chmod(this.filePath, 0o600).catch(() => {});
  }

  getPreset(id: string): ApiProviderPreset | undefined {
    return API_PROVIDER_PRESETS.find((p) => p.id === id.toLowerCase());
  }

  async resolvePreset(
    id: string,
    allOverride?: Record<string, SavedProviderConfig | undefined>,
  ): Promise<ApiProviderPreset | undefined> {
    const cleanId = id.toLowerCase();
    const builtIn = this.getPreset(cleanId);
    if (builtIn) return builtIn;
    const all = allOverride ?? (await this.readAll());
    const saved = all[cleanId];
    if (!saved && !cleanId.startsWith("custom-")) return undefined;
    return {
      id: cleanId,
      name: saved?.name?.trim() || cleanId.replace(/^custom-/, "").replace(/-/g, " "),
      protocol: saved?.protocol ?? "openai",
      defaultBaseUrl: saved?.baseUrl || "http://127.0.0.1:8000/v1",
      envVar: "CUSTOM_OPENAI_API_KEY",
      keyPlaceholder: "sk-... (optional for local)",
      docsUrl: "",
      suggestedModels: [],
      isCustom: true,
    };
  }

  async resolveCredentials(id: ApiProviderId): Promise<{
    preset: ApiProviderPreset;
    apiKey: string;
    baseUrl: string;
  }> {
    const all = await this.readAll();
    const cleanId = id.toLowerCase();
    const preset = await this.resolvePreset(cleanId, all);
    if (!preset) throw new Error(`Unknown API provider: ${id}`);
    const saved = all[cleanId];
    const apiKey = saved?.apiKey || (preset.isCustom ? "" : process.env[preset.envVar] || "");
    const baseUrl = (saved?.baseUrl?.trim() || preset.defaultBaseUrl).replace(/\/+$/, "");
    return { preset, apiKey, baseUrl };
  }

  async createCustomProvider(input: {
    name: string;
    baseUrl: string;
    apiKey?: string;
    protocol?: ApiProviderProtocol;
    models?: string[];
    lastStatus?: "connected" | "error";
    lastTestedAt?: number;
  }): Promise<ProviderPublicState> {
    const name = (input.name || "").trim();
    const baseUrl = (input.baseUrl || "").trim().replace(/\/+$/, "");
    if (!name) throw new Error("Please enter a name for your custom provider.");
    if (!baseUrl) throw new Error("Please enter a Base URL (e.g. http://127.0.0.1:8000/v1).");
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "endpoint";
    const all = await this.readAll();
    let id = `custom-${slug}`;
    let n = 2;
    while (all[id] || this.getPreset(id)) {
      id = `custom-${slug}-${n++}`;
    }
    const protocol: ApiProviderProtocol =
      input.protocol === "anthropic" || input.protocol === "gemini" ? input.protocol : "openai";
    const next: SavedProviderConfig = {
      name,
      protocol,
      isCustom: true,
      enabled: true,
      baseUrl,
    };
    if (input.apiKey?.trim()) next.apiKey = input.apiKey.trim();
    if (Array.isArray(input.models) && input.models.length > 0) {
      next.models = Array.from(new Set(input.models.map((m) => String(m).trim()).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b),
      );
    }
    if (input.lastStatus) {
      next.lastStatus = input.lastStatus;
      next.lastTestedAt = input.lastTestedAt ?? Date.now();
    }
    all[id] = next;
    await this.writeAll(all);
    return (await this.listPublic()).find((p) => p.id === id)!;
  }

  async deleteCustomProvider(id: string): Promise<boolean> {
    const cleanId = id.toLowerCase();
    if (this.getPreset(cleanId)) {
      throw new Error("Built-in providers cannot be deleted.");
    }
    const all = await this.readAll();
    if (!(cleanId in all)) return false;
    delete all[cleanId];
    await this.writeAll(all);
    return true;
  }

  async saveProvider(
    id: ApiProviderId,
    patch: {
      name?: string;
      protocol?: ApiProviderProtocol;
      /** Alias for `protocol` (older UI callers wrote `kind`). */
      kind?: ApiProviderProtocol;
      apiKey?: string;
      baseUrl?: string;
      clearKey?: boolean;
      models?: string[];
      defaultModel?: string;
      lastStatus?: "connected" | "error";
      lastTestedAt?: number;
      lastError?: string;
    },
  ): Promise<ProviderPublicState> {
    const cleanId = id.toLowerCase();
    const all = await this.readAll();
    const preset = await this.resolvePreset(cleanId, all);
    if (!preset) throw new Error(`Unknown API provider: ${id}`);
    const cur = all[cleanId] ?? {};
    const next: SavedProviderConfig = { ...cur };
    if (preset.isCustom) next.isCustom = true;
    if (patch.name !== undefined && patch.name.trim()) {
      next.name = patch.name.trim();
    }
    if (patch.protocol === "anthropic" || patch.protocol === "openai" || patch.protocol === "gemini") {
      next.protocol = patch.protocol;
    }
    if (patch.clearKey) {
      delete next.apiKey;
      next.enabled = false;
      next.lastStatus = undefined;
      next.lastError = undefined;
      next.models = undefined;
    } else {
      if (patch.apiKey !== undefined && patch.apiKey.trim()) {
        next.apiKey = patch.apiKey.trim();
      }
      if (next.apiKey || preset.keyless || preset.isCustom) {
        next.enabled = true;
      }
    }
    if (patch.baseUrl !== undefined) {
      next.baseUrl = patch.baseUrl.trim().replace(/\/+$/, "") || undefined;
    }
    if (Array.isArray(patch.models) && patch.models.length > 0) {
      next.models = Array.from(new Set(patch.models.map((m) => String(m).trim()).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b),
      );
    }
    if (patch.lastStatus !== undefined) {
      next.lastStatus = patch.lastStatus;
      next.lastTestedAt = patch.lastTestedAt ?? Date.now();
      next.lastError = patch.lastStatus === "connected" ? undefined : patch.lastError;
    } else if (patch.lastError !== undefined) {
      next.lastError = patch.lastError;
    }
    all[cleanId] = next;
    await this.writeAll(all);
    return (await this.listPublic()).find((p) => p.id === cleanId)!;
  }

  async listPublic(): Promise<ProviderPublicState[]> {
    const all = await this.readAll();
    const builtInIds = new Set<string>(API_PROVIDER_PRESETS.map((p) => p.id));
    const list: ProviderPublicState[] = API_PROVIDER_PRESETS.map((preset) => {
      const saved = all[preset.id];
      const effectiveKey = saved?.apiKey || process.env[preset.envVar] || "";
      const hasKey = Boolean(effectiveKey);
      const configured = hasKey || Boolean(saved?.enabled) || saved?.lastStatus === "connected";
      return {
        id: preset.id,
        name: saved?.name || preset.name,
        protocol: saved?.protocol || preset.protocol,
        baseUrl: saved?.baseUrl || preset.defaultBaseUrl,
        defaultBaseUrl: preset.defaultBaseUrl,
        docsUrl: preset.docsUrl,
        tierHint: preset.tierHint,
        keyless: Boolean(preset.keyless),
        keyPrefixes: preset.keyPrefixes,
        aliases: preset.aliases,
        hasKey,
        configured,
        keyHint: maskKey(effectiveKey),
        models: saved?.models?.length ? saved.models : preset.suggestedModels,
        suggestedModels: preset.suggestedModels,
        lastTestedAt: saved?.lastTestedAt,
        lastStatus: saved?.lastStatus,
        lastError: saved?.lastError,
        keyPlaceholder: preset.keyPlaceholder,
        isCustom: preset.id === "custom",
      };
    });

    for (const [id, saved] of Object.entries(all)) {
      if (!saved || builtInIds.has(id)) continue;
      const effectiveKey = saved.apiKey || "";
      list.push({
        id,
        name: saved.name || id.replace(/^custom-/, "").replace(/-/g, " "),
        protocol: saved.protocol || "openai",
        baseUrl: saved.baseUrl || "http://127.0.0.1:8000/v1",
        defaultBaseUrl: saved.baseUrl || "http://127.0.0.1:8000/v1",
        docsUrl: "",
        tierHint: "Custom endpoint",
        keyless: true,
        hasKey: Boolean(effectiveKey),
        configured: true,
        keyHint: maskKey(effectiveKey),
        models: saved.models?.length ? saved.models : [],
        suggestedModels: [],
        lastTestedAt: saved.lastTestedAt,
        lastStatus: saved.lastStatus,
        lastError: saved.lastError,
        keyPlaceholder: "sk-... (optional for local)",
        isCustom: true,
      });
    }
    return list;
  }

  /**
   * Connects live to the provider's official `/models` endpoint, verifies the API key,
   * fetches all live models, and caches them for instant search & switching!
   */
  async testAndFetchModels(
    id: ApiProviderId,
    override?: {
      apiKey?: string;
      baseUrl?: string;
      protocol?: ApiProviderProtocol;
      persist?: boolean;
      fetchImpl?: typeof fetch;
    },
  ): Promise<{
    ok: boolean;
    latencyMs: number;
    models: string[];
    error?: string;
    provider: ProviderPublicState;
  }> {
    const cleanId = id.toLowerCase();
    const persist = override?.persist !== false;
    if (persist && (override?.apiKey?.trim() || override?.baseUrl !== undefined || override?.protocol !== undefined)) {
      await this.saveProvider(cleanId, {
        apiKey: override.apiKey,
        baseUrl: override.baseUrl,
        protocol: override.protocol,
      });
    }
    const resolved = await this.resolveCredentials(cleanId);
    const preset = resolved.preset;
    const protocol: ApiProviderProtocol = override?.protocol ?? preset.protocol;
    const apiKey = override?.apiKey?.trim() || resolved.apiKey;
    const baseUrl = (override?.baseUrl?.trim() || resolved.baseUrl).replace(/\/+$/, "");
    const fetchFn = override?.fetchImpl ?? globalThis.fetch;
    const started = Date.now();
    const isCustom = cleanId === "custom" || Boolean(preset.isCustom);
    const isKeyless = Boolean(preset.keyless) || isCustom;

    if (!apiKey && !isKeyless) {
      return {
        ok: false,
        latencyMs: 0,
        models: preset.suggestedModels,
        error: `Please paste your ${preset.name} API key first.`,
        provider: (await this.listPublic()).find((p) => p.id === cleanId)!,
      };
    }

    try {
      let models: string[] = [];

      if (protocol === "anthropic") {
        const res = await fetchFn(`${baseUrl}/models`, {
          headers: {
            ...(apiKey ? { "x-api-key": apiKey } : {}),
            "anthropic-version": "2023-06-01",
          },
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        models = (data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
      } else if (protocol === "gemini") {
        const keyParam = apiKey ? `key=${encodeURIComponent(apiKey)}&` : "";
        const res = await fetchFn(
          `${baseUrl}/models?${keyParam}pageSize=100`,
          { signal: AbortSignal.timeout(12_000) },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
        const data = (await res.json()) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
        };
        models = (data.models ?? [])
          .filter(
            (m) =>
              !m.supportedGenerationMethods ||
              m.supportedGenerationMethods.includes("generateContent"),
          )
          .map((m) => (m.name ?? "").replace(/^models\//, ""))
          .filter(Boolean);
      } else {
        const headers: Record<string, string> = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        if (cleanId === "openrouter") {
          headers["HTTP-Referer"] = "http://127.0.0.1:4310";
          headers["X-Title"] = "LightCode4";
          // OpenRouter's /models endpoint is public; verify the API key via /auth/key on live calls.
          if (!override?.fetchImpl && apiKey) {
            const keyRes = await fetchFn(`${baseUrl}/auth/key`, {
              headers,
              signal: AbortSignal.timeout(12_000),
            });
            if (!keyRes.ok) {
              throw new Error(`Invalid OpenRouter API key (HTTP ${keyRes.status}): ${(await keyRes.text()).slice(0, 140)}`);
            }
          }
        }
        const res = await fetchFn(`${baseUrl}/models`, {
          headers,
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        models = (data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
      }

      models = Array.from(new Set(models)).sort((a, b) => a.localeCompare(b));
      const finalModels = models.length > 0 ? models : preset.suggestedModels;
      if (persist) {
        const all = await this.readAll();
        all[cleanId] = {
          ...(all[cleanId] ?? {}),
          models: finalModels,
          lastTestedAt: Date.now(),
          lastStatus: "connected",
          lastError: undefined,
        };
        await this.writeAll(all);
      }

      return {
        ok: true,
        latencyMs: Date.now() - started,
        models: finalModels,
        provider: (await this.listPublic()).find((p) => p.id === cleanId)!,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (persist) {
        const all = await this.readAll();
        all[cleanId] = {
          ...(all[cleanId] ?? {}),
          lastTestedAt: Date.now(),
          lastStatus: "error",
          lastError: msg,
        };
        await this.writeAll(all);
      }
      return {
        ok: false,
        latencyMs: Date.now() - started,
        models: preset.suggestedModels,
        error: msg,
        provider: (await this.listPublic()).find((p) => p.id === cleanId)!,
      };
    }
  }
}
