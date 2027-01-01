import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { endpointPath, parseEndpoint } from "./outbound-endpoint.ts";
import type { PushChange, PushResult, SealedItem } from "./sync-hub.ts";

export type SyncItemType = "message" | "model" | "setting";
export type ConflictResolution = "last-write-wins" | "merge" | "manual";

export interface SyncConfig {
  enabled: boolean;
  /** Address of a sync hub (see sync-hub.ts). */
  endpoint: string;
  /** The hub's key. */
  apiKey: string;
  /** Encrypts everything before it leaves this device. Must match on every device. */
  passphrase: string;
  /** Devices share data when they use the same space name. */
  space: string;
  /** Sync on a timer; 0 means only when asked. */
  intervalMs?: number;
  /** When false this device only sends. */
  bidirectional?: boolean;
  conflictResolution?: ConflictResolution;
  selectiveSync?: { messages?: boolean; models?: boolean; settings?: boolean };
  /** Keep a connection open and fetch changes as soon as another device sends them. */
  realtime?: boolean;
}

export interface SyncItem {
  id: string;
  type: SyncItemType;
  data: unknown;
  /** When the content last changed. Omit it if unknown; the time the change was noticed is used. */
  updatedAt?: number;
}

/** Reads and writes the app's own data. */
export interface SyncAdapter {
  list(types: ReadonlySet<SyncItemType>): Promise<SyncItem[]>;
  /** Store an incoming item. Return false when it is in use right now; it is tried again later. */
  apply(item: SyncItem): Promise<boolean>;
  /** Keep the version that is about to be replaced. Must succeed before `apply` is called. */
  backup(item: SyncItem): Promise<void>;
  /** Combine two versions. `keepCopy` is stored as a separate item so nothing is lost. */
  merge(local: SyncItem, remote: SyncItem): { merged: SyncItem; keepCopy?: SyncItem };
}

export interface SyncConflict {
  id: string;
  type: SyncItemType;
  localUpdatedAt: number;
  remoteUpdatedAt: number;
}

export interface SyncReport {
  at: number;
  pulled: number;
  pushed: number;
  /** Local changes the hub has not confirmed yet. */
  pending: number;
  conflicts: SyncConflict[];
  /** Items left out this time, with the reason. */
  skipped: Array<{ id: string; reason: string }>;
}

interface SyncState {
  target: string;
  deviceId: string;
  cursor: number;
  /** Identifies the hub's data; see sync-hub.ts. */
  epoch?: string;
  /** The kinds of data `cursor` covers; it restarts when this changes. */
  types: string;
  /** Last version of each item that this device and the hub agreed on. */
  base: Record<string, { hash: string; rev: number }>;
  /** First time each current local version was seen. */
  seen: Record<string, { hash: string; at: number }>;
  conflicts: Record<string, { rev: number; remote: SyncItem }>;
  lastSyncTime?: number;
}

export interface SyncDeps {
  adapter: SyncAdapter;
  stateFile: string;
  assertReachable?: (url: URL) => Promise<void> | void;
  onReport?: (report: SyncReport) => void;
  onError?: (error: Error) => void;
}

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ITEM_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_BYTES = 24 * 1024 * 1024;
const MIN_INTERVAL_MS = 15_000;
const MAX_ROUNDS = 3;
const TYPES: ReadonlySet<string> = new Set(["message", "model", "setting"]);

/** JSON with sorted keys, so the same content always has the same hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function hashOf(item: SyncItem): string {
  return createHash("sha256").update(`${item.type}\n${canonical(item.data)}`).digest("hex");
}

/**
 * Encrypted sync between devices through a hub.
 *
 * What still has to be sent is always worked out by comparing the current data
 * with the last version the hub confirmed. There is no queue that could be
 * emptied by mistake: a change stays pending until the hub has accepted it.
 */
export class SyncManager {
  private readonly config: SyncConfig;
  private readonly deps: SyncDeps;
  private readonly key: Buffer;
  private readonly url: URL;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private readonly stopped = new AbortController();
  private connected = false;
  private lastError: string | null = null;

  constructor(config: SyncConfig, deps: SyncDeps) {
    if (!config.apiKey) throw new Error("Enter the hub key.");
    if ((config.passphrase ?? "").length < 8) throw new Error("The passphrase must have at least 8 characters.");
    if (!config.space?.trim()) throw new Error("Enter a space name.");
    this.url = parseEndpoint(config.endpoint, "Hub address");
    this.config = config;
    this.deps = deps;
    const salt = createHash("sha256").update(`lightcode4-sync:${config.space}`).digest();
    this.key = scryptSync(config.passphrase, salt, 32);
  }

  /** Begin timed and live sync, as configured. */
  start(): void {
    const every = this.config.intervalMs ?? 0;
    const tick = (): void => void this.sync().catch(() => undefined);
    if (every > 0 && !this.timer) {
      this.timer = setInterval(tick, Math.max(MIN_INTERVAL_MS, every));
      this.timer.unref?.();
    }
    if (every > 0 || this.config.realtime) tick();
    if (this.config.realtime && this.config.bidirectional !== false) void this.watch();
  }

  /** Stop for good. Resolves when nothing is being read or written any more. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopped.abort();
    await this.queue;
  }

  /** Whether the most recent exchange with the hub worked. */
  isConnected(): boolean {
    return this.connected;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  /** Fetch, resolve and send. Calls never overlap. */
  sync(): Promise<SyncReport> {
    return this.run(this.config.bidirectional !== false, true);
  }

  pullChanges(): Promise<SyncReport> {
    return this.run(true, false);
  }

  pushChanges(): Promise<SyncReport> {
    return this.run(false, true);
  }

  async getPendingChanges(): Promise<Array<{ id: string; type: SyncItemType }>> {
    const state = await this.loadState();
    return this.pending(state, await this.localItems(state)).map(({ item }) => ({ id: item.id, type: item.type }));
  }

  async getState(): Promise<{ deviceId: string; lastSyncTime: number | null; conflicts: SyncConflict[] }> {
    const state = await this.loadState();
    return {
      deviceId: state.deviceId,
      lastSyncTime: state.lastSyncTime ?? null,
      conflicts: this.conflictList(state, await this.localItems(state)),
    };
  }

  /** Settle a conflict that was left for the user, then sync. */
  resolveConflict(id: string, keep: "local" | "remote"): Promise<SyncReport> {
    const step = this.exclusive(async () => {
      const state = await this.loadState();
      const conflict = Object.hasOwn(state.conflicts, id) ? state.conflicts[id] : undefined;
      if (!conflict) throw new Error("This conflict no longer exists.");
      if (keep === "remote") {
        const local = (await this.localItems(state)).get(id);
        if (local) await this.deps.adapter.backup(local);
        if (!(await this.deps.adapter.apply(conflict.remote))) {
          throw new Error("This chat is answering right now. Try again when it has finished.");
        }
      }
      // Either way the hub's version has been dealt with; a kept local version is now a newer change.
      state.base[id] = { hash: hashOf(conflict.remote), rev: conflict.rev };
      delete state.conflicts[id];
      await this.saveState(state);
    });
    return step.then(() => this.sync());
  }

  private run(pull: boolean, push: boolean): Promise<SyncReport> {
    return this.exclusive(async () => {
      try {
        if (this.stopped.signal.aborted) throw new Error("Sync was stopped.");
        const report = await this.exchange(pull, push);
        this.connected = true;
        this.lastError = null;
        this.deps.onReport?.(report);
        return report;
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.connected = false;
        this.lastError = error.message;
        if (!this.stopped.signal.aborted) this.deps.onError?.(error);
        throw error;
      }
    });
  }

  private async exchange(pull: boolean, push: boolean): Promise<SyncReport> {
    const state = await this.loadState();
    let pulled = 0;
    let pushed = 0;
    let skipped: SyncReport["skipped"] = [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      skipped = [];
      if (pull) pulled += await this.pull(state, skipped);
      if (!push) break;
      const sent = await this.push(state, skipped);
      pushed += sent.accepted;
      // A refusal means another device was faster: fetch its version and try again.
      if (!pull || sent.refused === 0) break;
    }
    state.lastSyncTime = Date.now();
    const local = await this.localItems(state);
    await this.saveState(state);
    return {
      at: state.lastSyncTime,
      pulled,
      pushed,
      pending: this.pending(state, local).length,
      conflicts: this.conflictList(state, local),
      skipped,
    };
  }

  private async pull(state: SyncState, skipped: SyncReport["skipped"]): Promise<number> {
    let applied = 0;
    let blockedAt: number | null = null;
    let since = state.cursor;
    for (;;) {
      const page = await this.request<{ items: SealedItem[]; cursor: number; more: boolean; epoch: string }>("GET", { since });
      if (page.epoch !== state.epoch) {
        // A new, emptied or replaced hub: nothing agreed with an earlier one still holds.
        state.epoch = page.epoch;
        state.base = {};
        if (since > 0) {
          state.cursor = since = 0;
          continue;
        }
      }
      // Decrypt the whole page first: with a wrong passphrase nothing at all may change.
      const incoming = page.items.map((sealed) => ({ sealed, item: this.open(sealed) }));
      const local = await this.localItems(state);
      const wanted = this.types();
      for (const { sealed, item } of incoming) {
        const base = own(state.base, item.id);
        if (base && sealed.rev <= base.rev) continue;
        if (!wanted.has(item.type)) continue;
        const outcome = await this.receive(state, item, sealed.rev, local.get(item.id));
        if (outcome === "applied") applied += 1;
        if (outcome === "busy") {
          skipped.push({ id: item.id, reason: "in use right now" });
          blockedAt ??= sealed.rev;
        }
      }
      since = page.cursor;
      // Stay just before an item that could not be stored, so that it is offered again.
      state.cursor = blockedAt === null ? page.cursor : Math.min(page.cursor, blockedAt - 1);
      await this.saveState(state);
      if (!page.more) return applied;
    }
  }

  private async receive(
    state: SyncState,
    remote: SyncItem,
    rev: number,
    local: SyncItem | undefined,
  ): Promise<"applied" | "unchanged" | "busy"> {
    const { adapter } = this.deps;
    const agreed = (): void => {
      state.base[remote.id] = { hash: hashOf(remote), rev };
      delete state.conflicts[remote.id];
    };
    const take = async (item: SyncItem): Promise<"applied" | "busy"> => {
      if (local) await adapter.backup(local);
      if (!(await adapter.apply(item))) return "busy";
      agreed();
      return "applied";
    };

    if (!local) return take(remote);
    const localHash = hashOf(local);
    if (localHash === hashOf(remote)) {
      agreed();
      return "unchanged";
    }
    const base = own(state.base, remote.id);
    if (base?.hash === localHash) return take(remote);

    // Both sides changed.
    const policy = this.config.conflictResolution ?? "merge";
    if (policy === "manual") {
      state.conflicts[remote.id] = { rev, remote };
      return "unchanged";
    }
    // A device joining for the first time must not replace shared settings with its defaults.
    if (!base && remote.type !== "message") return take(remote);
    if (policy === "last-write-wins") {
      if ((local.updatedAt ?? 0) > (remote.updatedAt ?? 0)) {
        await adapter.backup(remote);
        agreed(); // the local version now counts as a change on top of the hub's
        return "unchanged";
      }
      return take(remote);
    }
    const { merged, keepCopy } = adapter.merge(local, remote);
    if (keepCopy && !(await adapter.apply(keepCopy))) return "busy";
    if (hashOf(merged) === localHash) {
      agreed();
      return "unchanged";
    }
    return take(merged);
  }

  private async push(state: SyncState, skipped: SyncReport["skipped"]): Promise<{ accepted: number; refused: number }> {
    const changes: Array<{ change: PushChange; hash: string; bytes: number }> = [];
    for (const { item, hash } of this.pending(state, await this.localItems(state))) {
      const sealed = this.seal(item);
      if (sealed.ct.length > MAX_ITEM_BYTES) {
        skipped.push({ id: item.id, reason: "larger than 16 MB" });
        continue;
      }
      const baseRev = own(state.base, item.id)?.rev ?? 0;
      changes.push({ change: { id: item.id, baseRev, sealed }, hash, bytes: sealed.ct.length });
    }
    let accepted = 0;
    let refused = 0;
    while (changes.length > 0) {
      const batch: typeof changes = [];
      let bytes = 0;
      while (changes[0] && batch.length < 200 && (batch.length === 0 || bytes + changes[0].bytes <= MAX_BATCH_BYTES)) {
        bytes += changes[0].bytes;
        batch.push(changes.shift()!);
      }
      const { results } = await this.request<{ results: PushResult[] }>("POST", {}, {
        device: state.deviceId,
        changes: batch.map((b) => b.change),
      });
      const byId = new Map(results.map((r) => [r.id, r]));
      for (const { change, hash } of batch) {
        const result = byId.get(change.id);
        if (result?.accepted) {
          state.base[change.id] = { hash, rev: result.rev };
          accepted += 1;
        } else {
          refused += 1;
          // The hub no longer has this item at all, so send it again as a new one.
          if (result?.rev === 0) delete state.base[change.id];
          if (this.config.bidirectional === false) {
            skipped.push({ id: change.id, reason: "changed on another device; this device only sends" });
          }
        }
      }
      await this.saveState(state);
    }
    return { accepted, refused };
  }

  private pending(state: SyncState, local: Map<string, SyncItem>): Array<{ item: SyncItem; hash: string }> {
    const out: Array<{ item: SyncItem; hash: string }> = [];
    for (const item of local.values()) {
      if (Object.hasOwn(state.conflicts, item.id)) continue;
      const hash = hashOf(item);
      if (own(state.base, item.id)?.hash !== hash) out.push({ item, hash });
    }
    return out;
  }

  private conflictList(state: SyncState, local: Map<string, SyncItem>): SyncConflict[] {
    return Object.entries(state.conflicts).map(([id, c]) => ({
      id,
      type: c.remote.type,
      localUpdatedAt: local.get(id)?.updatedAt ?? 0,
      remoteUpdatedAt: c.remote.updatedAt ?? 0,
    }));
  }

  private types(): ReadonlySet<SyncItemType> {
    const pick = this.config.selectiveSync ?? {};
    const out = new Set<SyncItemType>();
    if (pick.messages !== false) out.add("message");
    if (pick.models !== false) out.add("model");
    if (pick.settings !== false) out.add("setting");
    return out;
  }

  private async localItems(state: SyncState): Promise<Map<string, SyncItem>> {
    const out = new Map<string, SyncItem>();
    for (const item of await this.deps.adapter.list(this.types())) {
      const hash = hashOf(item);
      const seen = own(state.seen, item.id);
      const at = seen?.hash === hash ? seen.at : Date.now();
      state.seen[item.id] = { hash, at };
      out.set(item.id, { ...item, updatedAt: item.updatedAt ?? at });
    }
    return out;
  }

  private async watch(): Promise<void> {
    const { signal } = this.stopped;
    while (!signal.aborted) {
      let pause = 2_000;
      try {
        const { cursor } = await this.loadState();
        const page = await this.request<{ items: unknown[] }>("GET", { since: cursor, wait: 25 }, undefined, signal);
        if (page.items.length > 0) await this.sync();
      } catch {
        pause = 30_000;
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, pause);
        timer.unref?.();
        signal.addEventListener("abort", done, { once: true });
        if (signal.aborted) done();
      });
    }
  }

  private async request<T>(
    method: "GET" | "POST",
    query: Record<string, number>,
    body?: unknown,
    signal: AbortSignal = this.stopped.signal,
  ): Promise<T> {
    await this.deps.assertReachable?.(this.url);
    const params = new URLSearchParams({ space: this.config.space });
    for (const [k, v] of Object.entries(query)) params.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(`${endpointPath(this.url.toString(), "/v1/changes")}?${params}`, {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch (error) {
      if (signal.aborted) throw new Error("Sync was stopped.");
      throw new Error(`The sync hub at ${this.url.host} cannot be reached.`, { cause: error });
    }
    const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok || !data) throw new Error(data?.error ?? `The sync hub answered with HTTP ${res.status}.`);
    return data;
  }

  private seal(item: SyncItem): SealedItem["sealed"] {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    // Bound to the id, so the hub cannot hand one item out as another.
    cipher.setAAD(Buffer.from(item.id, "utf8"));
    const text = JSON.stringify({ type: item.type, data: item.data, updatedAt: item.updatedAt });
    const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64") };
  }

  private open(sealed: SealedItem): SyncItem {
    let text: string;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(sealed.sealed.iv, "base64"), {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(sealed.id, "utf8"));
      decipher.setAuthTag(Buffer.from(sealed.sealed.tag, "base64"));
      text = Buffer.concat([decipher.update(Buffer.from(sealed.sealed.ct, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("The data on the hub cannot be decrypted. Use the same passphrase on every device.");
    }
    const { type, data, updatedAt } = JSON.parse(text) as SyncItem;
    if (!/^[a-z]+:[A-Za-z0-9_-]{1,200}$/.test(sealed.id)) throw new Error("The hub holds an item with an invalid name.");
    if (!TYPES.has(type)) throw new Error(`The hub holds an unknown kind of item ("${String(type)}").`);
    return { id: sealed.id, type, data, updatedAt };
  }

  private async loadState(): Promise<SyncState> {
    // What was agreed with one hub says nothing about another.
    const target = createHash("sha256").update(`${this.url.toString()}\n${this.config.space}`).digest("hex");
    let raw: string | null = null;
    try {
      raw = await readFile(this.deps.stateFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let saved: SyncState | null = null;
    try {
      saved = raw ? (JSON.parse(raw) as SyncState) : null;
    } catch {
      saved = null; // unreadable: start over; every item is compared with the hub again
    }
    const types = [...this.types()].join(",");
    if (saved?.target === target) return saved.types === types ? saved : { ...saved, types, cursor: 0 };
    return {
      target,
      deviceId: saved?.deviceId ?? randomUUID(),
      cursor: 0,
      types,
      base: {},
      seen: saved?.seen ?? {},
      conflicts: {},
    };
  }

  private async saveState(state: SyncState): Promise<void> {
    await mkdir(path.dirname(this.deps.stateFile), { recursive: true });
    const temp = `${this.deps.stateFile}.tmp`;
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
    await rename(temp, this.deps.stateFile);
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function createSyncManager(config: SyncConfig | undefined, deps: SyncDeps): SyncManager | undefined {
  return config?.enabled ? new SyncManager(config, deps) : undefined;
}
