import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./crash-memory.ts";
import { getTokenCalibrationFactor, setTokenCalibrationFactor } from "./tokenizer.ts";

/**
 * Self-correcting token estimate.
 *
 * A static "chars / N" heuristic is always wrong for some model: o200k vs
 * cl100k vs Qwen differ by 20–40% on code and tool schemas, and being wrong in
 * the optimistic direction is what produced context overflows. So the harness
 * compares its prediction with the provider's own `usage.inputTokens` after each
 * turn and nudges one multiplier (EMA), persisted per workspace.
 *
 * The estimate is what we control; the provider's number is the ground truth.
 */

export interface TokenCalibrationState {
  factor: number;
  samples: number;
  updatedAt: number;
  /** Mean absolute relative error of the last observation, for observability. */
  lastErrorRatio?: number;
}

const MIN_SAMPLES_FOR_TRUST = 3;
const EMA_ALPHA = 0.25;

function clampFactor(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(4, Math.max(0.25, value));
}

export class TokenCalibrationStore {
  private readonly file: string;
  private state: TokenCalibrationState = { factor: 1, samples: 0, updatedAt: 0 };
  private loaded = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(workspaceDir: string) {
    this.file = path.join(path.resolve(workspaceDir), ".harness", "token-calibration.json");
  }

  get factor(): number {
    return this.state.factor;
  }

  get snapshot(): TokenCalibrationState {
    return { ...this.state };
  }

  /** Load persisted calibration and push it into the shared estimator. */
  async load(): Promise<TokenCalibrationState> {
    if (this.loaded) return this.snapshot;
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<TokenCalibrationState>;
      this.state = {
        factor: clampFactor(parsed.factor ?? 1),
        samples: Math.max(0, parsed.samples ?? 0),
        updatedAt: parsed.updatedAt ?? 0,
        lastErrorRatio: parsed.lastErrorRatio,
      };
    } catch {
      /* first run, or unreadable file: keep the neutral factor */
    }
    this.loaded = true;
    setTokenCalibrationFactor(this.state.factor);
    return this.snapshot;
  }

  /**
   * Record a prediction/actual pair. `estimated` must be the value produced by
   * the (already calibrated) estimator, so the correction is multiplicative and
   * cannot oscillate.
   */
  async record(estimated: number, actual: number): Promise<TokenCalibrationState> {
    if (estimated < 200 || actual <= 0) return this.snapshot;
    // Bound a single observation: one pathological turn (huge cached prefix, or a
    // provider that reports framing separately) must not yank the factor.
    const observed = Math.min(2.5, Math.max(0.4, actual / estimated));
    if (!Number.isFinite(observed) || observed <= 0) return this.snapshot;

    const next = clampFactor(this.state.factor * Math.pow(observed, EMA_ALPHA));
    this.state = {
      factor: next,
      samples: this.state.samples + 1,
      updatedAt: Date.now(),
      lastErrorRatio: Number((1 - observed).toFixed(4)),
    };
    // Only trust the correction after a few observations: a single turn's mix of
    // cache hits and tiny prompts is too noisy to reshape every budget decision.
    if (this.state.samples >= MIN_SAMPLES_FOR_TRUST) setTokenCalibrationFactor(next);
    await this.persist();
    return this.snapshot;
  }

  /** Persist current state; writes are serialized so concurrent turns cannot interleave. */
  private persist(): Promise<void> {
    const payload = JSON.stringify(this.state, null, 2) + "\n";
    this.writes = this.writes
      .then(() => writeFileAtomic(this.file, payload))
      .catch(() => {
        /* a failed write must never break a run */
      });
    return this.writes;
  }

  /** Test helper: forget the cached state (the file is left alone). */
  resetMemory(): void {
    this.loaded = false;
    this.state = { factor: 1, samples: 0, updatedAt: 0 };
    setTokenCalibrationFactor(1);
  }

  /** True once enough observations exist for the factor to mean something. */
  get isCalibrated(): boolean {
    return this.state.samples >= MIN_SAMPLES_FOR_TRUST;
  }

  /** Current estimator factor (mirrors the tokenizer's global state). */
  get activeFactor(): number {
    return getTokenCalibrationFactor();
  }
}

const cache = new Map<string, TokenCalibrationStore>();

/** One calibration store per workspace, shared by every harness in the process. */
export function getTokenCalibrationStore(workspaceDir: string): TokenCalibrationStore {
  const key = path.resolve(workspaceDir);
  let store = cache.get(key);
  if (!store) {
    store = new TokenCalibrationStore(key);
    cache.set(key, store);
  }
  return store;
}
