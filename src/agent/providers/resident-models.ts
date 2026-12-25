import os from "node:os";

/**
 * A running local inference server (e.g. a `llama-server` subprocess) that the
 * {@link ResidentModelManager} keeps resident across requests and sessions.
 */
export interface ResidentHandle {
  /** Base URL the server listens on, e.g. `http://127.0.0.1:52345`. */
  baseUrl: string;
  /** Shut the server down and release its memory. Called by the manager on eviction. */
  stop: () => void | Promise<void>;
}

/** A borrow of a resident server. Hold it while in use; release when the turn ends. */
export interface ResidentLease {
  readonly key: string;
  readonly baseUrl: string;
  /**
   * Return the server to the pool.
   * - `evict: false` (default) parks it warm for instant reuse, subject to the
   *   idle TTL, the resident-count cap, and the RAM budget.
   * - `evict: true` tears it down as soon as no other lease holds it, freeing RAM now.
   */
  release: (opts?: { evict?: boolean }) => void;
}

export interface ResidentAcquireSpec {
  /**
   * Stable identity of the server. Two acquires with the same key share one
   * process; a different key is a different server. Encode everything that
   * changes the launched process (model path + perf-affecting flags), never the
   * ephemeral port.
   */
  key: string;
  /** Footprint estimate used for the RAM budget (model file size is a good proxy). */
  modelSizeBytes?: number;
  /** Launches the server. Called only on a cold key; reused keys never call it. */
  launch: () => Promise<ResidentHandle>;
}

export interface ResidentModelManagerOptions {
  /** Hard cap on simultaneously-resident servers (default 3). */
  maxResident?: number;
  /** Park a warm, unreferenced server at most this long before evicting it (default 15 min). */
  idleTtlMs?: number;
  /** Summed footprint budget; parked servers are LRU-evicted to stay under it (default 70% of RAM). */
  memoryBudgetBytes?: number;
  /** Idle-sweep cadence (default 60 s). */
  sweepIntervalMs?: number;
  now?: () => number;
  totalMemBytes?: () => number;
  /** Observability hook; errors thrown here are swallowed. */
  onEvent?: (event: ResidentEvent) => void;
}

export type EvictReason = "idle" | "lru" | "budget" | "explicit" | "shutdown";

export type ResidentEvent =
  | { type: "launch"; key: string }
  | { type: "reuse"; key: string }
  | { type: "evict"; key: string; reason: EvictReason }
  | { type: "launch_failed"; key: string; error: string };

export interface ResidentEntrySnapshot {
  key: string;
  baseUrl: string | null;
  refCount: number;
  modelSizeBytes: number;
  ageMs: number;
  idleMs: number;
  state: "starting" | "ready" | "stopping";
}

interface Entry {
  key: string;
  modelSizeBytes: number;
  refCount: number;
  lastUsedAt: number;
  createdAt: number;
  starting?: Promise<ResidentHandle>;
  handle?: ResidentHandle;
  /** Set when a holder released with `evict: true` while others still held it. */
  evictWhenIdle: boolean;
  stopping: boolean;
}

/**
 * Keeps local model servers warm and reuses them across requests, chats, and
 * subagents. The second and later acquires of a model pay zero startup cost; a
 * recently-used model stays resident for instant switch-back, bounded by an
 * idle TTL, a resident-count cap, and a RAM budget that LRU-evicts parked
 * servers under pressure. A server that is actively leased is never evicted.
 */
export class ResidentModelManager {
  private readonly entries = new Map<string, Entry>();
  private readonly maxResident: number;
  private readonly idleTtlMs: number;
  private readonly memoryBudgetBytes: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: ResidentEvent) => void;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private shuttingDown = false;

  constructor(options: ResidentModelManagerOptions = {}) {
    this.maxResident = Math.max(1, options.maxResident ?? 3);
    this.idleTtlMs = Math.max(0, options.idleTtlMs ?? 15 * 60_000);
    const totalMem = options.totalMemBytes ?? (() => os.totalmem());
    this.memoryBudgetBytes = Math.max(
      1,
      options.memoryBudgetBytes ?? Math.round(totalMem() * 0.7),
    );
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;

    const interval = Math.max(1_000, options.sweepIntervalMs ?? 60_000);
    this.sweepTimer = setInterval(() => this.sweepIdle(), interval);
    // Never keep the event loop alive just for the sweep.
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  private emit(event: ResidentEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Observability must never break inference.
    }
  }

  /** Borrow a resident server for `spec.key`, launching it only if not already warm. */
  async acquire(spec: ResidentAcquireSpec): Promise<ResidentLease> {
    if (this.shuttingDown) throw new Error("ResidentModelManager is shutting down");

    const existing = this.entries.get(spec.key);
    if (existing && !existing.stopping) {
      existing.refCount++;
      existing.lastUsedAt = this.now();
      existing.evictWhenIdle = false;
      this.emit({ type: "reuse", key: spec.key });
      const handle = existing.handle ?? (await this.awaitStart(existing));
      return this.makeLease(existing, handle.baseUrl);
    }

    // Cold key: make room, then launch.
    this.makeRoomFor(spec.modelSizeBytes ?? 0);

    const entry: Entry = {
      key: spec.key,
      modelSizeBytes: Math.max(0, spec.modelSizeBytes ?? 0),
      refCount: 1,
      lastUsedAt: this.now(),
      createdAt: this.now(),
      evictWhenIdle: false,
      stopping: false,
    };
    entry.starting = spec.launch();
    this.entries.set(spec.key, entry);
    this.emit({ type: "launch", key: spec.key });

    try {
      const handle = await this.awaitStart(entry);
      return this.makeLease(entry, handle.baseUrl);
    } catch (err) {
      // A failed launch must not leave a poisoned entry behind.
      if (this.entries.get(spec.key) === entry) this.entries.delete(spec.key);
      this.emit({
        type: "launch_failed",
        key: spec.key,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async awaitStart(entry: Entry): Promise<ResidentHandle> {
    if (entry.handle) return entry.handle;
    if (!entry.starting) throw new Error(`Resident entry ${entry.key} has no handle or launch`);
    const handle = await entry.starting;
    entry.handle = handle;
    entry.starting = undefined;
    return handle;
  }

  private makeLease(entry: Entry, baseUrl: string): ResidentLease {
    let released = false;
    return {
      key: entry.key,
      baseUrl,
      release: (opts) => {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        entry.lastUsedAt = this.now();
        if (opts?.evict) entry.evictWhenIdle = true;
        if (entry.refCount === 0 && entry.evictWhenIdle) {
          void this.evict(entry, "explicit");
        }
      },
    };
  }

  /** Sum of footprints of resident (ready or starting) entries. */
  private currentFootprint(): number {
    let total = 0;
    for (const e of this.entries.values()) {
      if (!e.stopping) total += e.modelSizeBytes;
    }
    return total;
  }

  private readyCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (!e.stopping) n++;
    return n;
  }

  /** Evict parked (unreferenced) LRU entries until a new model of `size` fits. */
  private makeRoomFor(size: number): void {
    const needsRoom = () =>
      this.readyCount() >= this.maxResident ||
      this.currentFootprint() + size > this.memoryBudgetBytes;

    while (needsRoom()) {
      const victim = this.pickLruEvictable();
      if (!victim) break; // everything left is actively leased — proceed anyway.
      const reason = this.readyCount() >= this.maxResident ? "lru" : "budget";
      void this.evict(victim, reason);
    }
  }

  private pickLruEvictable(): Entry | null {
    let lru: Entry | null = null;
    for (const e of this.entries.values()) {
      if (e.stopping || e.refCount > 0) continue;
      if (!lru || e.lastUsedAt < lru.lastUsedAt) lru = e;
    }
    return lru;
  }

  private sweepIdle(): void {
    if (this.idleTtlMs <= 0) return;
    const cutoff = this.now() - this.idleTtlMs;
    for (const e of this.entries.values()) {
      if (!e.stopping && e.refCount === 0 && e.lastUsedAt < cutoff) {
        void this.evict(e, "idle");
      }
    }
  }

  private async evict(entry: Entry, reason: EvictReason): Promise<void> {
    if (entry.stopping) return;
    entry.stopping = true;
    this.entries.delete(entry.key);
    this.emit({ type: "evict", key: entry.key, reason });
    try {
      const handle = entry.handle ?? (entry.starting ? await entry.starting.catch(() => undefined) : undefined);
      await handle?.stop();
    } catch {
      // Best-effort teardown; a dead process is already gone.
    }
  }

  /** Snapshot for UI/observability. */
  list(): ResidentEntrySnapshot[] {
    const now = this.now();
    return [...this.entries.values()].map((e) => ({
      key: e.key,
      baseUrl: e.handle?.baseUrl ?? null,
      refCount: e.refCount,
      modelSizeBytes: e.modelSizeBytes,
      ageMs: now - e.createdAt,
      idleMs: e.refCount > 0 ? 0 : now - e.lastUsedAt,
      state: e.stopping ? "stopping" : e.handle ? "ready" : "starting",
    }));
  }

  /** Stop every resident server and halt the idle sweep. Idempotent. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      all.map(async (entry) => {
        if (entry.stopping) return;
        entry.stopping = true;
        this.emit({ type: "evict", key: entry.key, reason: "shutdown" });
        try {
          const handle = entry.handle ?? (entry.starting ? await entry.starting.catch(() => undefined) : undefined);
          await handle?.stop();
        } catch {
          // ignore
        }
      }),
    );
  }
}

let singleton: ResidentModelManager | null = null;
let exitHooksInstalled = false;

/** Process-wide resident model pool, created on first use. */
export function getResidentModelManager(): ResidentModelManager {
  if (!singleton) {
    singleton = new ResidentModelManager();
    if (!exitHooksInstalled) {
      exitHooksInstalled = true;
      const cleanup = () => {
        void singleton?.shutdown();
      };
      process.once("exit", cleanup);
      process.once("SIGINT", cleanup);
      process.once("SIGTERM", cleanup);
    }
  }
  return singleton;
}

/** Test seam: replace the singleton (e.g. with injected clocks/memory). */
export function __setResidentModelManagerForTests(mgr: ResidentModelManager | null): void {
  singleton = mgr;
}
