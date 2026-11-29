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
  | "xai"
  | "mistral"
  | "together"
  | "fireworks"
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
  isCustom?: boolean;
}

export interface SavedProviderConfig {
  name?: string;
  protocol?: ApiProviderProtocol;
  isCustom?: boolean;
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
  hasKey: boolean;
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
    docsUrl: "https://console.anthropic.com/",
    suggestedModels: [
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-3-7-sonnet-latest",
      "claude-3-5-haiku-latest",
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    envVar: "OPENAI_API_KEY",
    keyPlaceholder: "sk-...",
    docsUrl: "https://platform.openai.com/api-keys",
    suggestedModels: ["gpt-4.1", "gpt-4o", "gpt-4o-mini", "o3-mini", "o4-mini"],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openai",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    envVar: "OPENROUTER_API_KEY",
    keyPlaceholder: "sk-or-v1-...",
    docsUrl: "https://openrouter.ai/keys",
    suggestedModels: [
      "anthropic/claude-sonnet-4",
      "openai/gpt-4.1",
      "google/gemini-2.5-pro",
      "deepseek/deepseek-r1",
      "qwen/qwen-2.5-coder-32b-instruct",
    ],
  },
  {
    id: "gemini",
    name: "Google Gemini",
    protocol: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envVar: "GEMINI_API_KEY",
    keyPlaceholder: "AIza...",
    docsUrl: "https://aistudio.google.com/apikey",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    envVar: "DEEPSEEK_API_KEY",
    keyPlaceholder: "sk-...",
    docsUrl: "https://platform.deepseek.com/api_keys",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "groq",
    name: "Groq",
    protocol: "openai",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    envVar: "GROQ_API_KEY",
    keyPlaceholder: "gsk_...",
    docsUrl: "https://console.groq.com/keys",
    suggestedModels: ["llama-3.3-70b-versatile", "qwen-qwq-32b", "mixtral-8x7b-32768"],
  },
  {
    id: "xai",
    name: "xAI (Grok)",
    protocol: "openai",
    defaultBaseUrl: "https://api.x.ai/v1",
    envVar: "XAI_API_KEY",
    keyPlaceholder: "xai-...",
    docsUrl: "https://console.x.ai/",
    suggestedModels: ["grok-3", "grok-3-mini", "grok-2-latest"],
  },
  {
    id: "mistral",
    name: "Mistral AI",
    protocol: "openai",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    envVar: "MISTRAL_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://console.mistral.ai/api-keys/",
    suggestedModels: ["mistral-large-latest", "codestral-latest", "mistral-small-latest"],
  },
  {
    id: "together",
    name: "Together AI",
    protocol: "openai",
    defaultBaseUrl: "https://api.together.xyz/v1",
    envVar: "TOGETHER_API_KEY",
    keyPlaceholder: "...",
    docsUrl: "https://api.together.xyz/settings/api-keys",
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
    suggestedModels: [
      "accounts/fireworks/models/deepseek-v3",
      "accounts/fireworks/models/llama-v3p3-70b-instruct",
    ],
  },
  {
    id: "custom",
    name: "Custom OpenAI-Compatible",
    protocol: "openai",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    envVar: "CUSTOM_OPENAI_API_KEY",
    keyPlaceholder: "sk-... (optional for local)",
    docsUrl: "",
    suggestedModels: [],
  },
];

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
      apiKey?: string;
      baseUrl?: string;
      clearKey?: boolean;
      models?: string[];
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
      next.lastStatus = undefined;
      next.lastError = undefined;
      next.models = undefined;
    } else if (patch.apiKey !== undefined && patch.apiKey.trim()) {
      next.apiKey = patch.apiKey.trim();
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
      return {
        id: preset.id,
        name: saved?.name || preset.name,
        protocol: saved?.protocol || preset.protocol,
        baseUrl: saved?.baseUrl || preset.defaultBaseUrl,
        defaultBaseUrl: preset.defaultBaseUrl,
        hasKey: Boolean(effectiveKey),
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
        hasKey: Boolean(effectiveKey),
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

    if (!apiKey && !isCustom) {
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
