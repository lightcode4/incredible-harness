/**
 * Apple Silicon tuning for local inference. Unified memory means the GPU shares the
 * machine's RAM, so the right llama.cpp config scales with both the chip tier (GPU
 * core budget) and the installed memory — a 16 GB M-series must stay inside a tight
 * wired-memory budget (smaller batches, quantized KV, clamped context, no mlock)
 * while a 64 GB+ Max/Ultra can push large prefill batches and keep weights resident.
 */

export type AppleChipTier = "base" | "pro" | "max" | "ultra" | "unknown";

export type AppleKvQuant = "f16" | "q8_0" | "q4_0";

/** Classify the chip tier from the CPU brand string (`machdep.cpu.brand_string`). */
export function classifyAppleChip(brand: string | null | undefined): {
  tier: AppleChipTier;
  label: string;
} {
  const label = (brand ?? "").trim() || "Apple Silicon";
  const s = label.toLowerCase();
  // Order matters: "Ultra" and "Max" before the bare "Apple M<n>" base match.
  if (/\bultra\b/.test(s)) return { tier: "ultra", label };
  if (/\bmax\b/.test(s)) return { tier: "max", label };
  if (/\bpro\b/.test(s)) return { tier: "pro", label };
  if (/\bapple m\d/.test(s)) return { tier: "base", label };
  return { tier: "unknown", label };
}

export interface PlanAppleSiliconInput {
  unifiedRamBytes: number;
  modelSizeBytes: number;
  /** GGUF layer count; null leaves `-ngl` to the runtime default (all). */
  blockCount: number | null;
  /** GGUF trained context, used to clamp the ceiling. */
  trainedContext?: number | null;
  chipTier: AppleChipTier;
  isMoE?: boolean;
  /** Context the caller asked for; defaults to 8192 when unset. */
  requestedContext?: number;
}

export interface AppleSiliconTuning {
  /** `-ngl`; undefined means the runtime default (99 / all). */
  gpuLayers: number | undefined;
  /** Set only when fit forced a reduction below the requested/default context. */
  contextSize: number | undefined;
  kvCacheQuant: AppleKvQuant;
  batchSize: number;
  ubatchSize: number;
  mlock: boolean;
  flashAttention: boolean;
  /** True when weights + KV fit inside the wired-memory budget. */
  fits: boolean;
  /** For big-RAM Macs: suggested `iogpu.wired_limit_mb` (needs sudo; advisory only). */
  recommendWiredLimitMb: number | null;
  reason: string;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** Fraction of unified RAM the GPU may wire down, by installed memory. */
function wiredFraction(ramGb: number): number {
  if (ramGb <= 16) return 0.68;
  if (ramGb <= 36) return 0.72;
  return 0.75; // macOS lifts the wired ceiling on 36 GB+ machines
}

/** Rough KV-cache footprint for a typical 7–14B model at a given context and quant. */
function kvBytes(context: number, quant: AppleKvQuant): number {
  const f16PerToken = (1.0 * GiB) / 8192; // ~1 GiB of f16 KV per 8k context, order-of-magnitude
  const scale = quant === "q4_0" ? 0.25 : quant === "q8_0" ? 0.5 : 1;
  return context * f16PerToken * scale;
}

/**
 * Compute Apple Silicon launch tuning that scales from a 16 GB base chip up to a
 * 192 GB Ultra. Fills in batch/ubatch, KV quant, mlock, and (only when needed to
 * fit) a reduced context. All layers go to the GPU; Metal shares unified memory.
 */
export function planAppleSiliconTuning(input: PlanAppleSiliconInput): AppleSiliconTuning {
  const ramBytes = Math.max(GiB, input.unifiedRamBytes);
  const ramGb = ramBytes / GiB;
  const usable = ramBytes * wiredFraction(ramGb);
  const tier = input.chipTier;

  // Prefill batch scales with the GPU core budget (chip tier), then is capped by RAM.
  let batchSize = tier === "ultra" || tier === "max" ? 4096 : tier === "pro" ? 2048 : 1024;
  let ubatchSize = tier === "ultra" || tier === "max" ? 1024 : tier === "pro" ? 768 : 512;
  if (ramGb <= 16) {
    batchSize = Math.min(batchSize, 1024);
    ubatchSize = Math.min(ubatchSize, 512);
  }

  const flashAttention = true; // Metal flash-attention is a win across the range
  const gpuLayers = input.blockCount && input.blockCount > 0 ? input.blockCount + 1 : undefined;

  // Fit search: start at q8_0 (half the KV memory of f16) and the requested context,
  // then step down quant, then context, until weights + KV sit inside the budget.
  const target = Math.max(1024, input.requestedContext ?? 8192);
  const trainedCeiling = input.trainedContext && input.trainedContext > 0 ? input.trainedContext : target;
  let context = Math.min(target, trainedCeiling);
  const weights = input.modelSizeBytes * 1.1;
  let quant: AppleKvQuant = "q8_0";

  const needed = () => weights + kvBytes(context, quant);
  if (needed() > usable) quant = "q4_0"; // halve KV again before touching context
  while (needed() > usable && context > 4096) {
    context = Math.max(4096, Math.floor(context / 2));
  }
  const fits = needed() <= usable;

  // Keep weights resident only when weights + KV leave comfortable wired headroom,
  // and never on a 16 GB machine (where pinning starves the system).
  const mlock = ramGb >= 32 && needed() <= usable * 0.85;

  // The context we output is advisory only when fit forced it below what was asked.
  const askedContext = Math.min(target, trainedCeiling);
  const contextSize = context < askedContext ? context : undefined;

  const recommendWiredLimitMb = ramGb >= 64 ? Math.round((ramBytes * 0.85) / MiB) : null;

  const reason = fits
    ? `${(weights / GiB).toFixed(1)} GiB weights + ${quant} KV fit the ${ramGb.toFixed(0)} GB ${tier} wired budget (${(usable / GiB).toFixed(1)} GiB).`
    : `${(weights / GiB).toFixed(1)} GiB weights exceed the ${(usable / GiB).toFixed(1)} GiB wired budget even at ${quant} KV / ${context} ctx; expect paging.`;

  return {
    gpuLayers,
    contextSize,
    kvCacheQuant: quant,
    batchSize,
    ubatchSize,
    mlock,
    flashAttention,
    fits,
    recommendWiredLimitMb,
    reason,
  };
}
