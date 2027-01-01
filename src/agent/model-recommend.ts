/**
 * Hardware-aware local-model recommender.
 *
 * Turns a detected hardware profile (RAM + VRAM) and the curated model catalog
 * into (a) a single recommended model to run — preferring an uncensored/unfiltered
 * pick that comfortably fits — and (b) a per-model fit verdict that accounts for
 * GPU memory, not RAM alone. Pure and dependency-free so it is fully unit-tested
 * and reusable on first-run onboarding.
 */

const GB = 1024 ** 3;

export interface HardwareProfile {
  totalRamBytes: number;
  /** Free RAM if known; otherwise a fraction of total is assumed usable. */
  freeRamBytes?: number | null;
  /** Total GPU VRAM in bytes (0 when there is no usable discrete/unified GPU). */
  vramTotalBytes?: number | null;
  vramFreeBytes?: number | null;
  /** "darwin" | "linux" | "win32" — controls wording only. */
  platform?: string;
}

/** The catalog fields the recommender needs (a subset of a catalog entry). */
export interface CatalogModelInput {
  id: string;
  category: string; // "chat" | "image" | "video" | "music" | "lora" …
  tier: string; // "mainstream" | "unfiltered"
  name: string;
  sizeGb: number;
  minRamGb: number;
}

export type FitVerdict =
  | "Runs fast on GPU"
  | "Runs on this machine"
  | "Tight fit"
  | "Needs more memory";

export interface RankedModel {
  id: string;
  fit: FitVerdict;
  fitsMachine: boolean;
  /** True when the model's weights fit within available VRAM (GPU-accelerated). */
  fitsVram: boolean;
  /** 0–100 desirability for recommendation on this hardware. */
  score: number;
}

export interface Recommendation {
  /** The single best model id to run now, or null if the catalog has no chat model. */
  recommended: string | null;
  /** Why it was picked, in one human sentence. */
  reason: string;
  hardware: {
    totalRamGb: number;
    usableRamGb: number;
    vramGb: number;
    hasGpu: boolean;
    machine: string;
  };
  /** Every input model with its fit/score, ranked best-first. */
  items: RankedModel[];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

function machineLabel(platform?: string): string {
  switch (platform) {
    case "darwin":
      return "this Mac";
    case "win32":
      return "this PC";
    default:
      return "this machine";
  }
}

/** Load overhead beyond raw weights (KV cache, context, runtime). */
const OVERHEAD = 1.15;
/** Comfortable-headroom margin, in GB, above the required footprint. */
const COMFORT_GB = 4;

function usableRamGb(hw: HardwareProfile): number {
  const totalGb = hw.totalRamBytes / GB;
  // Reserve memory for the OS and other apps: use free RAM when known, else 80%.
  if (hw.freeRamBytes != null && hw.freeRamBytes > 0) {
    // Never claim more usable than a sane fraction of total, even if free is high.
    return Math.min(hw.freeRamBytes / GB, totalGb * 0.9);
  }
  return totalGb * 0.8;
}

function vramGbOf(hw: HardwareProfile): number {
  const total = hw.vramTotalBytes ?? 0;
  if (!total || total <= 0) return 0;
  if (hw.vramFreeBytes != null && hw.vramFreeBytes > 0) return hw.vramFreeBytes / GB;
  return total / GB;
}

/**
 * Evaluate how one model fits the hardware. Weights can load into system RAM
 * (CPU inference) or into VRAM (GPU-accelerated); the effective budget is the
 * larger of the two, which also models Apple unified memory correctly.
 */
export function evaluateFit(model: CatalogModelInput, hw: HardwareProfile): RankedModel {
  const requiredGb = model.sizeGb * OVERHEAD;
  const ramGb = usableRamGb(hw);
  const vramGb = vramGbOf(hw);
  const budgetGb = Math.max(ramGb, vramGb);

  const fitsVram = vramGb >= requiredGb;
  const fitsMachine = budgetGb >= requiredGb;

  let fit: FitVerdict;
  if (fitsVram) fit = "Runs fast on GPU";
  else if (budgetGb >= requiredGb + COMFORT_GB) fit = "Runs on this machine";
  else if (fitsMachine) fit = "Tight fit";
  else fit = "Needs more memory";

  // Score: must-fit dominates; then comfort headroom, GPU acceleration, and a
  // nudge toward uncensored + more-capable (larger) models among those that fit.
  let score = 0;
  if (fitsMachine) {
    score += 50;
    const headroom = budgetGb - requiredGb;
    score += Math.max(0, Math.min(20, headroom)); // up to +20 for breathing room
    if (fitsVram) score += 12;
    if (model.tier === "unfiltered") score += 10;
    // Prefer larger models among those that comfortably fit (more capable),
    // but only once comfort is satisfied so we never over-reach.
    if (budgetGb >= requiredGb + COMFORT_GB) score += Math.min(8, model.sizeGb / 4);
  } else {
    // Below the line: smaller is better (closer to runnable), lightly scored.
    score += Math.max(0, 20 - (requiredGb - budgetGb));
  }
  return { id: model.id, fit, fitsMachine, fitsVram, score: round1(Math.max(0, Math.min(100, score))) };
}

/**
 * Recommend a single model to run on this hardware and rank the rest.
 * The primary pick is a chat model (the harness's conversational default),
 * preferring an uncensored/unfiltered one that fits with comfortable headroom.
 */
export function recommendModels(
  catalog: CatalogModelInput[],
  hw: HardwareProfile,
): Recommendation {
  const ranked = new Map<string, RankedModel>();
  for (const m of catalog) ranked.set(m.id, evaluateFit(m, hw));

  const items = [...catalog]
    .map((m) => ranked.get(m.id)!)
    .sort((a, b) => b.score - a.score);

  const ramGb = usableRamGb(hw);
  const vramGb = vramGbOf(hw);
  const hasGpu = vramGb >= 1;
  const machine = machineLabel(hw.platform);

  // Candidate pool for the headline recommendation: chat models only.
  const chat = catalog.filter((m) => m.category === "chat");
  const withFit = chat.map((m) => ({ m, r: ranked.get(m.id)! }));

  const byPreference = (
    a: { m: CatalogModelInput; r: RankedModel },
    b: { m: CatalogModelInput; r: RankedModel },
  ) => {
    // Uncensored first, then higher score, then larger (more capable).
    const au = a.m.tier === "unfiltered" ? 1 : 0;
    const bu = b.m.tier === "unfiltered" ? 1 : 0;
    if (au !== bu) return bu - au;
    if (b.r.score !== a.r.score) return b.r.score - a.r.score;
    return b.m.sizeGb - a.m.sizeGb;
  };

  let pick: { m: CatalogModelInput; r: RankedModel } | undefined;
  let reason: string;

  const comfortable = withFit.filter((x) => x.r.fit === "Runs fast on GPU" || x.r.fit === "Runs on this machine");
  const tight = withFit.filter((x) => x.r.fit === "Tight fit");

  if (comfortable.length > 0) {
    pick = [...comfortable].sort(byPreference)[0];
    const unc = pick!.m.tier === "unfiltered";
    reason = `${pick!.m.name} runs comfortably on ${machine} (${round1(Math.max(ramGb, vramGb))} GB available)${unc ? " and is uncensored" : ""}.`;
  } else if (tight.length > 0) {
    pick = [...tight].sort(byPreference)[0];
    reason = `${pick!.m.name} is the largest model ${machine} can run (a tight fit at ${round1(Math.max(ramGb, vramGb))} GB available).`;
  } else if (withFit.length > 0) {
    // Nothing fits cleanly: recommend the smallest chat model as the best shot.
    pick = [...withFit].sort((a, b) => a.m.sizeGb - b.m.sizeGb)[0];
    reason = `${pick!.m.name} is the smallest chat model; ${machine} is below its recommended memory, so expect slow or partial loading.`;
  } else {
    reason = "No chat model is available in the catalog to recommend.";
  }

  return {
    recommended: pick ? pick.m.id : null,
    reason,
    hardware: {
      totalRamGb: round1(hw.totalRamBytes / GB),
      usableRamGb: round1(ramGb),
      vramGb: round1(vramGb),
      hasGpu,
      machine,
    },
    items,
  };
}
