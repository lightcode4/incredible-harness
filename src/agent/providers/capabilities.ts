import { loadHarnessConfig } from "../config.ts";
import type { TokenUsage } from "../types.ts";

/**
 * Provider capability manifests and a real cost table.
 *
 * The harness previously guessed cost from three hard-coded rate tiers keyed on
 * substrings ("haiku"/"mini"/"flash" → cheap, "opus" → expensive), which silently
 * misprices everything else — gpt-5-mini and claude-haiku landed in the same bucket,
 * and cache reads were assumed to cost 10% of input on every provider.
 *
 * This module keeps a manifest per model family: context window, output cap,
 * streaming/vision/tool support, and per-million-token rates (input, output,
 * cache read, cache write). Rates are USD list prices, deliberately conservative:
 * being slightly high is safer than pretending usage is free. Local runtimes resolve
 * to zero, and `harness.config.json` can override any entry via `modelPricing`.
 */

export interface ModelPricing {
  /** USD per 1M fresh input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read (hit) tokens. */
  cacheRead: number;
  /** USD per 1M cache-write (store) tokens. */
  cacheWrite: number;
}

export interface ProviderCapabilities {
  /** Manifest key that matched, or "default" when nothing did. */
  id: string;
  provider: string;
  model: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  tools: boolean;
  streaming: boolean;
  vision: boolean;
  jsonMode: boolean;
  promptCaching: boolean;
  /** True for local runtimes where tokens are free. */
  local: boolean;
  /** Peak (or flat) list rates — what the cost ledger charges. */
  pricing: ModelPricing;
  /** Off-peak rates, present only for providers with time-of-day pricing. */
  offPeakPricing?: ModelPricing;
  /** Where the numbers came from: "manifest" | "config" | "default". */
  source: "manifest" | "config" | "default";
}

interface ManifestEntry {
  id: string;
  /** Substrings matched against `provider/model`, lowercased. */
  match: string[];
  contextWindowTokens: number;
  maxOutputTokens: number;
  vision?: boolean;
  jsonMode?: boolean;
  promptCaching?: boolean;
  /** Rates actually billed. Peak rates when the provider has time-of-day pricing. */
  pricing: ModelPricing;
  /** Half-price window, when the provider halves rates off-peak (DeepSeek). */
  offPeakPricing?: ModelPricing;
}

const FREE: ModelPricing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * Ordered most-specific-first: the first entry whose every `match` token appears in
 * `provider model` wins, so "gpt-5-mini" must be listed before "gpt-5".
 */
const MANIFEST: ManifestEntry[] = [
  // ---- Anthropic ----
  {
    id: "claude-opus-4",
    match: ["opus-4"],
    contextWindowTokens: 200_000,
    maxOutputTokens: 32_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  },
  // ---- Anthropic (Dec 2026: Claude 5.6 + 4.x) ----
  {
    id: "claude-opus-5-6",
    match: ["claude-opus-5-6", "claude-opus-5.6", "opus-5-6", "opus-5.6"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 64_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  },
  {
    id: "claude-sonnet-5-6",
    match: ["claude-sonnet-5-6", "claude-sonnet-5.6", "sonnet-5-6", "sonnet-5.6"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 64_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    id: "claude-sonnet-4",
    match: ["sonnet-4"],
    contextWindowTokens: 200_000,
    maxOutputTokens: 32_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    id: "claude-haiku",
    match: ["haiku"],
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    id: "claude-3-7-sonnet",
    match: ["claude-3-7"],
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    id: "claude-generic",
    match: ["claude"],
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_000,
    vision: true,
    promptCaching: true,
    pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  // ---- OpenAI (Dec 2026: GPT-6.2 Sol & Astra + GPT-5) ----
  {
    id: "gpt-6.2-astra",
    match: ["gpt-6.2-astra", "gpt-6-2-astra", "astra"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 5 },
  },
  {
    id: "gpt-6.2-sol",
    match: ["gpt-6.2-sol", "gpt-6-2-sol", "gpt-6.2"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 64_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 1.5 },
  },
  {
    id: "gpt-5-nano",
    match: ["gpt-5-nano"],
    contextWindowTokens: 400_000,
    maxOutputTokens: 32_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.05, output: 0.4, cacheRead: 0.025, cacheWrite: 0.05 },
  },
  {
    id: "gpt-5-mini",
    match: ["gpt-5-mini"],
    contextWindowTokens: 400_000,
    maxOutputTokens: 64_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  },
  {
    id: "gpt-5",
    match: ["gpt-5"],
    contextWindowTokens: 400_000,
    maxOutputTokens: 128_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  },
  {
    id: "gpt-4.1-mini",
    match: ["gpt-4.1-mini", "gpt-4-1-mini"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 32_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  },
  {
    id: "gpt-4.1",
    match: ["gpt-4.1", "gpt-4-1"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 32_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
  {
    id: "gpt-4o-mini",
    match: ["gpt-4o-mini", "4o-mini"],
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_000,
    vision: true,
    jsonMode: true,
    pricing: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  },
  {
    id: "gpt-4o",
    match: ["gpt-4o"],
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_000,
    vision: true,
    jsonMode: true,
    pricing: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  },
  {
    id: "o-series",
    match: ["o3", "o4"],
    contextWindowTokens: 200_000,
    maxOutputTokens: 100_000,
    vision: true,
    jsonMode: true,
    pricing: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
  // ---- Google (Dec 2026: Gemini 4 Neon/Hydrogen/Helium, 3.5 Flash, 2.5) ----
  {
    id: "gemini-4-neon",
    match: ["gemini-4-neon", "gemini-4-hydrogen", "gemini-neon", "gemini-hydrogen"],
    contextWindowTokens: 2_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 },
  },
  {
    id: "gemini-3.5-flash",
    match: ["gemini-3.5-flash", "gemini-3-5-flash", "gemini-helium"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.25, output: 2, cacheRead: 0.06, cacheWrite: 0.25 },
  },
  {
    id: "gemini-2.5-pro",
    match: ["gemini-2.5-pro", "gemini-2-5-pro"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 },
  },
  {
    id: "gemini-2.5-flash",
    match: ["gemini-2.5-flash", "gemini-2-5-flash", "gemini-flash"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  },
  {
    id: "gemini-generic",
    match: ["gemini"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 32_000,
    vision: true,
    jsonMode: true,
    pricing: { input: 0.5, output: 3, cacheRead: 0.125, cacheWrite: 0.5 },
  },
  // ---- DeepSeek ----
  // V4 family (2026). 1M context, 384k output cap, peak/off-peak rates where
  // off-peak is exactly half. Listed most-specific-first; the generic
  // `deepseek` row at the bottom catches anything else carrying the name.
  {
    id: "deepseek-v4-pro",
    match: ["deepseek-v4-pro", "deepseek-v4-pro-0813"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 384_000,
    vision: false,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 1.32 },
    offPeakPricing: { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0.66 },
  },
  {
    id: "deepseek-flash",
    match: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4.1-flash-1214", "deepseek-v4.1", "deepseek-v4-flash-vision-exp"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 384_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
    offPeakPricing: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  },
  {
    // `deepseek-chat` / `deepseek-reasoner` were retired in July 2026 and now
    // alias V4-Flash; they are text-only aliases of the flash row.
    id: "deepseek-legacy",
    match: ["deepseek-chat", "deepseek-reasoner", "deepseek-r1", "deepseek-v3", "deepseek-coder"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 384_000,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
    offPeakPricing: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  },
  {
    id: "deepseek",
    match: ["deepseek"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 384_000,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
    offPeakPricing: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  },
  // ---- xAI (Dec 2026: Grok Build 0.1 & Grok 4.7) ----
  {
    id: "grok-build-0.1",
    match: ["grok-build-0.1", "grok-build"],
    contextWindowTokens: 256_000,
    maxOutputTokens: 64_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 1 },
  },
  {
    id: "grok-4.7",
    match: ["grok-4.7", "grok-4-7", "grok-4"],
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 64_000,
    vision: true,
    jsonMode: true,
    promptCaching: true,
    pricing: { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  },
  {
    id: "grok",
    match: ["grok"],
    contextWindowTokens: 131_072,
    maxOutputTokens: 16_000,
    vision: true,
    pricing: { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  },
  {
    id: "qwen",
    match: ["qwen"],
    contextWindowTokens: 131_072,
    maxOutputTokens: 8_000,
    pricing: { input: 0.3, output: 1.2, cacheRead: 0.15, cacheWrite: 0.3 },
  },
  {
    id: "mistral",
    match: ["mistral", "mixtral", "codestral"],
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_000,
    pricing: { input: 0.4, output: 1.2, cacheRead: 0.1, cacheWrite: 0.4 },
  },
  {
    id: "llama",
    match: ["llama"],
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_000,
    pricing: { input: 0.2, output: 0.6, cacheRead: 0.05, cacheWrite: 0.2 },
  },
];

const DEFAULT_CAPS = {
  contextWindowTokens: 128_000,
  maxOutputTokens: 8_000,
  vision: false,
  jsonMode: false,
  promptCaching: false,
  pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } satisfies ModelPricing,
};

const LOCAL_PROVIDER_HINTS = ["ollama", "llamacpp", "llama.cpp", "local", "gguf", "vllm", "lmstudio"];

export function isLocalProvider(provider: string, model?: string): boolean {
  const p = provider.toLowerCase();
  const m = (model ?? "").toLowerCase();
  if (LOCAL_PROVIDER_HINTS.some((h) => p.includes(h))) return true;
  return /\.gguf$/.test(m);
}

export interface CapabilityOverrides {
  /** Keyed by manifest id, provider name, or exact model name. */
  pricing?: Record<string, Partial<ModelPricing>>;
}

/**
 * Resolve the manifest for a provider/model pair. Pure and synchronous, so it can be
 * called in a hot loop; config overrides are passed in rather than read from disk.
 */
export function resolveCapabilities(
  provider: string,
  model: string | undefined,
  overrides: CapabilityOverrides = {},
): ProviderCapabilities {
  const haystack = `${provider} ${model ?? ""}`.toLowerCase();
  const local = isLocalProvider(provider, model);
  const entry = MANIFEST.find((e) => e.match.some((m) => haystack.includes(m)));

  const base = entry ?? DEFAULT_CAPS;
  const pricing: ModelPricing = { ...(local ? FREE : base.pricing) };

  let source: ProviderCapabilities["source"] = entry ? "manifest" : "default";
  const overrideKeys = [
    local ? "" : `${provider}/${model ?? ""}`.toLowerCase(),
    (model ?? "").trim().toLowerCase(),
    entry?.id ?? "",
    provider.trim().toLowerCase(),
  ].filter(Boolean);

  for (const key of overrideKeys) {
    const patch = overrides.pricing?.[key];
    if (!patch) continue;
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const value = patch[field];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        pricing[field] = value;
      }
    }
    source = "config";
    break;
  }

  return {
    id: entry?.id ?? "default",
    provider,
    model: model ?? "",
    contextWindowTokens: base.contextWindowTokens,
    maxOutputTokens: base.maxOutputTokens,
    tools: true,
    streaming: true,
    vision: local ? false : (base.vision ?? false),
    jsonMode: base.jsonMode ?? false,
    promptCaching: local ? false : (base.promptCaching ?? false),
    local,
    pricing,
    ...(local || !("offPeakPricing" in base) || !base.offPeakPricing ? {} : { offPeakPricing: { ...base.offPeakPricing } }),
    source,
  };
}

/**
 * DeepSeek bills peak 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday, with
 * every other hour at half price. Chinese public holidays are also off-peak; we
 * do not carry that calendar, so a holiday is billed at peak — conservative.
 */
export function deepSeekPeakActive(now: Date = new Date()): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = now.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/**
 * Cost of one call under a manifest. Cache reads are billed separately, as providers do.
 *
 * Providers with time-of-day pricing (DeepSeek) are charged their off-peak rate
 * outside the peak windows, so the ledger matches the invoice instead of always
 * quoting the peak rate. Pass `now` to price a historical call.
 */
export function costFromCapabilities(
  caps: ProviderCapabilities,
  usage: TokenUsage,
  opts: { now?: Date } = {},
): number {
  if (caps.local) return 0;
  const rates =
    caps.offPeakPricing && !deepSeekPeakActive(opts.now ?? new Date())
      ? caps.offPeakPricing
      : caps.pricing;
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const freshInput = Math.max(0, usage.inputTokens - cacheRead);
  const usd =
    (freshInput * rates.input + usage.outputTokens * rates.output + cacheRead * rates.cacheRead) /
    1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

/** Resolve capabilities using the workspace config's `modelPricing` overrides. */
export async function resolveWorkspaceCapabilities(
  workspaceDir: string,
  provider: string,
  model?: string,
): Promise<ProviderCapabilities> {
  try {
    const { config } = await loadHarnessConfig(workspaceDir);
    return resolveCapabilities(provider, model, { pricing: config.modelPricing });
  } catch {
    return resolveCapabilities(provider, model);
  }
}

export function listManifest(): Array<{ id: string; match: string[]; contextWindowTokens: number; maxOutputTokens: number }> {
  return MANIFEST.map((e) => ({
    id: e.id,
    match: e.match,
    contextWindowTokens: e.contextWindowTokens,
    maxOutputTokens: e.maxOutputTokens,
  }));
}
