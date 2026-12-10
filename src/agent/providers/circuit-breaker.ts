import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Persisted circuit breaker for provider calls.
 *
 * A local llama.cpp server that died, an expired API key, or a provider returning
 * 529 every time used to mean every turn paid the full timeout before failing.
 * Breakers stop that: after N consecutive failures the (provider, model) pair is
 * skipped for a cooldown, with exponential backoff, and the state survives a restart
 * so a fresh process does not immediately hammer the same broken endpoint.
 *
 * Deliberately separate from retry logic: retries handle *transient* single-call
 * errors, breakers handle a dependency that is down for a while.
 */

export type BreakerState = "closed" | "open" | "half-open";

export interface BreakerRecord {
  key: string;
  provider: string;
  model: string;
  state: BreakerState;
  /** Consecutive failures while closed, or failures observed while half-open. */
  failures: number;
  /** Consecutive successes, used to close the breaker again. */
  successes: number;
  openedAt?: number;
  openUntil?: number;
  lastError?: string;
  lastOutcomeAt: number;
  /** How many times this breaker has opened; used for backoff growth. */
  openCount: number;
}

export interface BreakerFile {
  version: 1;
  breakers: Record<string, BreakerRecord>;
}

export interface BreakerPolicy {
  /** Consecutive failures that open the breaker. */
  failureThreshold: number;
  /** First cooldown; doubles per reopen. */
  baseCooldownMs: number;
  /** Cooldown ceiling. */
  maxCooldownMs: number;
  /** Successes (in half-open) needed to close. */
  successThreshold: number;
}

export const DEFAULT_BREAKER_POLICY: BreakerPolicy = {
  failureThreshold: 3,
  baseCooldownMs: 60_000,
  maxCooldownMs: 15 * 60_000,
  successThreshold: 1,
};

/** Errors that mean "the dependency is down", not "this request was malformed". */
export function isBreakerWorthy(message: string): boolean {
  const m = message.toLowerCase();
  if (/context length|context_length_exceeded|too many tokens|prompt is too long/.test(m)) return false;
  if (/invalid api key|unauthorized|401|403|not found|404|400|invalid_request|bad request/.test(m)) return false;
  return /timeout|timed out|econnrefused|econnreset|enotfound|eai_again|socket hang up|network|fetch failed|529|503|502|500|overloaded|rate limit|429|aborted/.test(
    m,
  );
}

export function breakerKey(provider: string, model?: string): string {
  return `${provider.toLowerCase()}::${(model ?? "").toLowerCase()}`;
}

export class ProviderCircuitBreaker {
  private readonly file: string;
  private readonly policy: BreakerPolicy;
  private data: BreakerFile = { version: 1, breakers: {} };
  private loaded = false;
  /** mtime of the file as last read/written, so out-of-band changes are picked up. */
  private lastMtimeMs = 0;
  private reloadInFlight?: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(workspaceDir: string, policy: Partial<BreakerPolicy> = {}) {
    this.file = path.join(path.resolve(workspaceDir), ".harness", "provider-health.json");
    this.policy = { ...DEFAULT_BREAKER_POLICY, ...policy };
  }

  /**
   * Reload when the file changed underneath us. A second process (or a manual edit)
   * must not leave this instance believing a stale set of breakers.
   */
  private async refreshIfChanged(): Promise<void> {
    if (!this.loaded) return;
    try {
      const st = await stat(this.file);
      if (st.mtimeMs === this.lastMtimeMs) return;
    } catch {
      return;
    }
    // Parallel tool calls all notice the change at once; one read is enough.
    this.reloadInFlight =
      this.reloadInFlight ??
      this.readFromDisk().finally(() => {
        this.reloadInFlight = undefined;
      });
    await this.reloadInFlight;
  }

  private async readFromDisk(): Promise<void> {
    try {
      const st = await stat(this.file);
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<BreakerFile>;
      if (parsed && typeof parsed === "object" && parsed.breakers) {
        const next: Record<string, BreakerRecord> = {};
        for (const [key, rec] of Object.entries(parsed.breakers)) {
          if (rec && typeof rec === "object" && typeof rec.failures === "number") {
            next[key] = rec as BreakerRecord;
          }
        }
        this.data.breakers = next;
      }
      this.lastMtimeMs = st.mtimeMs;
    } catch {
      // No history yet: every breaker starts closed.
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      await this.refreshIfChanged();
      return;
    }
    this.loaded = true;
    await this.readFromDisk();
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2) + "\n";
    // Serialize writes: a burst of parallel tool calls must not interleave.
    // `.harness/` may not exist yet in a brand-new workspace, and silently losing
    // the file would mean breakers never persist across a restart.
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        await writeFile(this.file, snapshot, "utf8");
        try {
          this.lastMtimeMs = (await stat(this.file)).mtimeMs;
        } catch {
          // Best effort: the next read will re-stat anyway.
        }
      })
      .catch(() => {});
    return this.writeQueue;
  }

  async record(provider: string, model: string | undefined, opts: { ok: boolean; error?: string }): Promise<BreakerRecord> {
    await this.ensureLoaded();
    const key = breakerKey(provider, model);
    const now = Date.now();
    const existing = this.data.breakers[key];
    const record: BreakerRecord = existing ?? {
      key,
      provider,
      model: model ?? "",
      state: "closed",
      failures: 0,
      successes: 0,
      lastOutcomeAt: now,
      openCount: 0,
    };

    record.lastOutcomeAt = now;

    if (opts.ok) {
      record.failures = 0;
      record.successes += 1;
      if (record.state !== "closed" && record.successes >= this.policy.successThreshold) {
        record.state = "closed";
        record.successes = 0;
        record.openUntil = undefined;
        record.openedAt = undefined;
        record.lastError = undefined;
      }
      this.data.breakers[key] = record;
      await this.persist();
      return record;
    }

    const error = opts.error ?? "unknown error";
    // A malformed request is not evidence the dependency is down.
    if (!isBreakerWorthy(error)) {
      record.lastError = error;
      this.data.breakers[key] = record;
      await this.persist();
      return record;
    }

    record.failures += 1;
    record.successes = 0;
    record.lastError = error;

    if (record.state === "closed" && record.failures >= this.policy.failureThreshold) {
      record.state = "open";
      record.openCount += 1;
      record.openedAt = now;
      const cooldown = Math.min(
        this.policy.maxCooldownMs,
        this.policy.baseCooldownMs * Math.pow(2, Math.max(0, record.openCount - 1)),
      );
      record.openUntil = now + cooldown;
    } else if (record.state === "half-open") {
      // The probe failed: reopen with a longer cooldown.
      record.state = "open";
      record.openCount += 1;
      record.openedAt = now;
      const cooldown = Math.min(
        this.policy.maxCooldownMs,
        this.policy.baseCooldownMs * Math.pow(2, Math.max(0, record.openCount - 1)),
      );
      record.openUntil = now + cooldown;
    }

    this.data.breakers[key] = record;
    await this.persist();
    return record;
  }

  /**
   * Should this call be skipped? Returns the reason and the record when open.
   * Once the cooldown expires the breaker becomes half-open: one probe is allowed.
   */
  async shouldSkip(
    provider: string,
    model?: string,
  ): Promise<{ skip: boolean; reason?: string; record?: BreakerRecord; retryAfterMs?: number }> {
    await this.ensureLoaded();
    const key = breakerKey(provider, model);
    const record = this.data.breakers[key];
    if (!record) return { skip: false };
    if (record.state === "closed") return { skip: false, record };
    const now = Date.now();
    if (record.state === "open" && record.openUntil && record.openUntil > now) {
      return {
        skip: true,
        record,
        retryAfterMs: record.openUntil - now,
        reason: `provider "${provider}"${model ? ` (${model})` : ""} is cooling down after ${record.failures} failure(s): ${
          record.lastError ?? "unknown"
        }`,
      };
    }
    // Cooldown elapsed → allow a single probe call.
    record.state = "half-open";
    this.data.breakers[key] = record;
    await this.persist();
    return { skip: false, record };
  }

  async reset(provider?: string, model?: string): Promise<string[]> {
    await this.ensureLoaded();
    if (!provider) {
      const keys = Object.keys(this.data.breakers);
      this.data.breakers = {};
      await this.persist();
      return keys;
    }
    const key = breakerKey(provider, model);
    const existed = Boolean(this.data.breakers[key]);
    delete this.data.breakers[key];
    await this.persist();
    return existed ? [key] : [];
  }

  async list(): Promise<BreakerRecord[]> {
    await this.ensureLoaded();
    return Object.values(this.data.breakers).sort((a, b) => b.lastOutcomeAt - a.lastOutcomeAt);
  }

  async policySnapshot(): Promise<BreakerPolicy> {
    return { ...this.policy };
  }
}

const breakerCache = new Map<string, ProviderCircuitBreaker>();

/** One breaker set per workspace, so concurrent turns share failure state. */
export function getProviderCircuitBreaker(workspaceDir: string): ProviderCircuitBreaker {
  const key = path.resolve(workspaceDir);
  const existing = breakerCache.get(key);
  if (existing) return existing;
  const created = new ProviderCircuitBreaker(key);
  breakerCache.set(key, created);
  return created;
}
