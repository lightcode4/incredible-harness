import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type ApiProviderId =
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

export interface ApiProviderPreset {
  id: ApiProviderId;
  name: string;
  protocol: "anthropic" | "openai" | "gemini";
  defaultBaseUrl: string;
  envVar: string;
  keyPlaceholder: string;
  docsUrl: string;
  suggestedModels: string[];
}

export interface SavedProviderConfig {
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
  protocol: "anthropic" | "openai" | "gemini";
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

  async resolveCredentials(id: ApiProviderId): Promise<{
    preset: ApiProviderPreset;
    apiKey: string;
    baseUrl: string;
  }> {
    const preset = this.getPreset(id);
    if (!preset) throw new Error(`Unknown API provider: ${id}`);
    const saved = (await this.readAll())[id];
    const apiKey = saved?.apiKey || process.env[preset.envVar] || "";
    const baseUrl = (saved?.baseUrl?.trim() || preset.defaultBaseUrl).replace(/\/+$/, "");
    return { preset, apiKey, baseUrl };
  }

  async saveProvider(
    id: ApiProviderId,
    patch: {
      apiKey?: string;
      baseUrl?: string;
      clearKey?: boolean;
      models?: string[];
      lastStatus?: "connected" | "error";
      lastTestedAt?: number;
      lastError?: string;
    },
  ): Promise<ProviderPublicState> {
    const preset = this.getPreset(id);
    if (!preset) throw new Error(`Unknown API provider: ${id}`);
    const all = await this.readAll();
    const cur = all[id] ?? {};
    const next: SavedProviderConfig = { ...cur };
    if (patch.clearKey) {
      delete next.apiKey;
      next.lastStatus = undefined;
      next.lastError = undefined;
      next.models = undefined;
    } else if (patch.apiKey !== undefined && patch.apiKey.trim()) {
      next.apiKey = patch.apiKey.trim();
    }
    if (patch.baseUrl !== undefined) {
      next.baseUrl = patch.baseUrl.trim() || undefined;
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
    all[id] = next;
    await this.writeAll(all);
    return (await this.listPublic()).find((p) => p.id === id)!;
  }

  async listPublic(): Promise<ProviderPublicState[]> {
    const all = await this.readAll();
    return API_PROVIDER_PRESETS.map((preset) => {
      const saved = all[preset.id];
      const effectiveKey = saved?.apiKey || process.env[preset.envVar] || "";
      return {
        id: preset.id,
        name: preset.name,
        protocol: preset.protocol,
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
      };
    });
  }

  /**
   * Connects live to the provider's official `/models` endpoint, verifies the API key,
   * fetches all live models, and caches them for instant search & switching!
   */
  async testAndFetchModels(
    id: ApiProviderId,
    override?: { apiKey?: string; baseUrl?: string; persist?: boolean; fetchImpl?: typeof fetch },
  ): Promise<{
    ok: boolean;
    latencyMs: number;
    models: string[];
    error?: string;
    provider: ProviderPublicState;
  }> {
    const persist = override?.persist !== false;
    if (persist && (override?.apiKey?.trim() || override?.baseUrl !== undefined)) {
      await this.saveProvider(id, {
        apiKey: override.apiKey,
        baseUrl: override.baseUrl,
      });
    }
    const resolved = await this.resolveCredentials(id);
    const preset = resolved.preset;
    const apiKey = override?.apiKey?.trim() || resolved.apiKey;
    const baseUrl = (override?.baseUrl?.trim() || resolved.baseUrl).replace(/\/+$/, "");
    const fetchFn = override?.fetchImpl ?? globalThis.fetch;
    const started = Date.now();

    if (!apiKey && id !== "custom") {
      return {
        ok: false,
        latencyMs: 0,
        models: preset.suggestedModels,
        error: `Please paste your ${preset.name} API key first.`,
        provider: (await this.listPublic()).find((p) => p.id === id)!,
      };
    }

    try {
      let models: string[] = [];

      if (preset.protocol === "anthropic") {
        const res = await fetchFn(`${baseUrl}/models`, {
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        models = (data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
      } else if (preset.protocol === "gemini") {
        const res = await fetchFn(
          `${baseUrl}/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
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
        if (id === "openrouter") {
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
        all[id] = {
          ...(all[id] ?? {}),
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
        provider: (await this.listPublic()).find((p) => p.id === id)!,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (persist) {
        const all = await this.readAll();
        all[id] = {
          ...(all[id] ?? {}),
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
        provider: (await this.listPublic()).find((p) => p.id === id)!,
      };
    }
  }
}
