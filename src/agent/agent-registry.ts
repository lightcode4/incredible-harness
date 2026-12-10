import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "./crash-memory.ts";
import type { TokenUsage, ToolExecutionRecord } from "./types.ts";

/**
 * Durable registry of delegated agents.
 *
 * The old `spawn_subagent` returned a text blob and forgot the child existed, so
 * there was no way to list, inspect, message, or cancel a running agent, and a
 * crash lost the whole tree. This registry gives every delegated agent an id and
 * a record on disk under `.harness/agents/`, so the tree survives restarts and
 * the UI/tools can address individual agents.
 */

export type ManagedAgentStatus = "queued" | "running" | "completed" | "error" | "cancelled";

export interface AgentMessage {
  id: string;
  from: "parent" | "user" | "system";
  text: string;
  at: number;
  delivered: boolean;
}

export interface ManagedAgentRecord {
  id: string;
  parentId: string | null;
  rootId: string;
  role: string;
  agentType?: string | null;
  task: string;
  status: ManagedAgentStatus;
  workspaceDir: string;
  branch?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  turns: number;
  toolCalls: number;
  usage?: TokenUsage;
  output?: string;
  error?: string;
  filesTouched: string[];
  messages: AgentMessage[];
  /** Histogram of tools used, persisted at finish so reports survive restarts. */
  toolCounts?: Record<string, number>;
}

export interface SubagentReport {
  agentId: string;
  status: ManagedAgentStatus;
  role: string;
  agentType: string | null;
  summary: string;
  turns: number;
  toolCalls: number;
  tools: Record<string, number>;
  filesTouched: string[];
  usage?: TokenUsage;
  error?: string;
  workspaceDir: string;
  branch?: string;
  durationMs?: number;
}

export interface CreateAgentInput {
  parentId?: string | null;
  rootId?: string;
  role: string;
  agentType?: string | null;
  task: string;
  workspaceDir: string;
  branch?: string;
}

const MUTATING_FILE_TOOLS = new Set(["write_file", "edit_file", "multi_edit", "delete_file", "apply_patch"]);

function deriveFilesTouched(records: ToolExecutionRecord[]): string[] {
  const files = new Set<string>();
  for (const rec of records) {
    const name = rec.call?.name ?? "";
    if (!MUTATING_FILE_TOOLS.has(name)) continue;
    const args = (rec.call?.arguments ?? {}) as Record<string, unknown>;
    const p = args.path ?? args.file ?? args.filePath;
    if (typeof p === "string" && p.trim()) files.add(p.trim());
    if (name === "multi_edit" && Array.isArray(args.edits)) files.add("<multi_edit>");
  }
  return Array.from(files).sort();
}

function toolHistogram(records: ToolExecutionRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const rec of records) {
    const name = rec.call?.name ?? "unknown";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

export class ManagedAgentRegistry {
  private readonly root: string;
  private readonly dir: string;
  private readonly records = new Map<string, ManagedAgentRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;

  constructor(workspaceDir: string) {
    this.root = path.resolve(workspaceDir);
    this.dir = path.join(this.root, ".harness", "agents");
  }

  getDir(): string {
    return this.dir;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const indexRaw = await readFile(path.join(this.dir, "index.json"), "utf8");
        const index = JSON.parse(indexRaw) as { ids?: string[] };
        for (const id of index.ids ?? []) {
          try {
            const raw = await readFile(path.join(this.dir, `${id}.json`), "utf8");
            const rec = JSON.parse(raw) as ManagedAgentRecord;
            // Crash recovery: an agent cannot still be running in a fresh process.
            if (rec.status === "running" || rec.status === "queued") {
              rec.status = "error";
              rec.endedAt = Date.now();
              rec.error = rec.error ?? "interrupted by process restart";
            }
            this.records.set(rec.id, rec);
          } catch {
            /* skip unreadable record */
          }
        }
      } catch {
        /* no registry yet */
      }
      this.loaded = true;
    })();
    return this.loadPromise;
  }

  private async persist(rec: ManagedAgentRecord): Promise<void> {
    await writeFileAtomic(path.join(this.dir, `${rec.id}.json`), JSON.stringify(rec, null, 2) + "\n");
    const ids = Array.from(this.records.keys());
    await writeFileAtomic(path.join(this.dir, "index.json"), JSON.stringify({ ids, updatedAt: Date.now() }, null, 2) + "\n");
  }

  private notify(id: string): void {
    for (const cb of this.listeners.get(id) ?? []) {
      try {
        cb();
      } catch {
        /* listener errors must not break the agent */
      }
    }
  }

  async create(input: CreateAgentInput): Promise<ManagedAgentRecord> {
    await this.load();
    const id = `sa_${randomUUID().slice(0, 8)}`;
    const rec: ManagedAgentRecord = {
      id,
      parentId: input.parentId ?? null,
      rootId: input.rootId ?? input.parentId ?? id,
      role: input.role,
      agentType: input.agentType ?? null,
      task: input.task,
      status: "queued",
      workspaceDir: input.workspaceDir,
      branch: input.branch,
      createdAt: Date.now(),
      turns: 0,
      toolCalls: 0,
      filesTouched: [],
      messages: [],
    };
    this.records.set(id, rec);
    await this.persist(rec);
    return { ...rec };
  }

  async update(id: string, patch: Partial<ManagedAgentRecord>): Promise<ManagedAgentRecord | undefined> {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    Object.assign(rec, patch);
    await this.persist(rec);
    this.notify(id);
    return { ...rec };
  }

  get(id: string): ManagedAgentRecord | undefined {
    const rec = this.records.get(id);
    return rec ? { ...rec, messages: rec.messages.map((m) => ({ ...m })) } : undefined;
  }

  list(filter: { parentId?: string | null; rootId?: string; status?: ManagedAgentStatus } = {}): ManagedAgentRecord[] {
    return Array.from(this.records.values())
      .filter((r) => (filter.parentId === undefined ? true : r.parentId === filter.parentId))
      .filter((r) => (filter.rootId === undefined ? true : r.rootId === filter.rootId))
      .filter((r) => (filter.status === undefined ? true : r.status === filter.status))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({ ...r, messages: r.messages.map((m) => ({ ...m })) }));
  }

  directChildren(id: string): ManagedAgentRecord[] {
    return this.list({ parentId: id });
  }

  attachController(id: string, controller: AbortController): void {
    this.controllers.set(id, controller);
  }

  detachController(id: string): void {
    this.controllers.delete(id);
  }

  /** Cancel one agent; with cascade (default) every descendant is cancelled too. */
  async cancel(id: string, opts: { cascade?: boolean; reason?: string } = {}): Promise<string[]> {
    const cancelled: string[] = [];
    const targets = opts.cascade === false ? [id] : [id, ...this.collectDescendants(id)];
    for (const target of new Set(targets)) {
      const rec = this.records.get(target);
      if (!rec) continue;
      if (rec.status === "completed" || rec.status === "cancelled" || rec.status === "error") continue;
      this.controllers.get(target)?.abort();
      this.controllers.delete(target);
      rec.status = "cancelled";
      rec.endedAt = Date.now();
      rec.error = opts.reason ?? "cancelled by parent";
      await this.persist(rec);
      this.notify(target);
      cancelled.push(target);
    }
    return cancelled;
  }

  private collectDescendants(id: string): string[] {
    const out: string[] = [];
    const stack = [id];
    while (stack.length) {
      const current = stack.pop()!;
      for (const child of this.directChildren(current)) {
        out.push(child.id);
        stack.push(child.id);
      }
    }
    return out;
  }

  /** Queue an instruction for a running agent; it is injected before its next turn. */
  async postMessage(id: string, text: string, from: AgentMessage["from"] = "parent"): Promise<AgentMessage | undefined> {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    const msg: AgentMessage = { id: `msg_${randomUUID().slice(0, 8)}`, from, text, at: Date.now(), delivered: false };
    rec.messages.push(msg);
    await this.persist(rec);
    this.notify(id);
    return { ...msg };
  }

  /** Return undelivered instructions and mark them delivered. */
  drainMessages(id: string): string[] {
    const rec = this.records.get(id);
    if (!rec) return [];
    const pending = rec.messages.filter((m) => !m.delivered);
    for (const m of pending) m.delivered = true;
    if (pending.length) void this.persist(rec);
    return pending.map((m) => m.text);
  }

  onUpdate(id: string, cb: () => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(cb);
    this.listeners.set(id, set);
    return () => set.delete(cb);
  }

  async wait(id: string, timeoutMs = 120_000): Promise<ManagedAgentRecord | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rec = this.records.get(id);
      if (!rec) return undefined;
      if (rec.status !== "running" && rec.status !== "queued") return this.get(id);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 150);
        const off = this.onUpdate(id, () => {
          clearTimeout(timer);
          off();
          resolve();
        });
      });
    }
    return this.get(id);
  }

  report(id: string, records: ToolExecutionRecord[] = [], durationMs?: number): SubagentReport | undefined {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    return {
      agentId: rec.id,
      status: rec.status,
      role: rec.role,
      agentType: rec.agentType ?? null,
      summary: rec.output ?? rec.error ?? "",
      turns: rec.turns,
      toolCalls: rec.toolCalls,
      tools: records.length ? toolHistogram(records) : (rec.toolCounts ?? {}),
      filesTouched: records.length ? deriveFilesTouched(records) : rec.filesTouched,
      usage: rec.usage,
      error: rec.error,
      workspaceDir: rec.workspaceDir,
      branch: rec.branch,
      durationMs,
    };
  }

  /** Persist the final run outcome in one write. */
  async finish(
    id: string,
    outcome: {
      status: ManagedAgentStatus;
      output?: string;
      error?: string;
      turns: number;
      toolCalls: number;
      usage?: TokenUsage;
      records?: ToolExecutionRecord[];
    },
  ): Promise<void> {
    const rec = this.records.get(id);
    if (!rec) return;
    rec.status = outcome.status;
    rec.output = outcome.output;
    rec.error = outcome.error;
    rec.turns = outcome.turns;
    rec.toolCalls = outcome.toolCalls;
    rec.usage = outcome.usage;
    rec.endedAt = Date.now();
    if (outcome.records) {
      rec.filesTouched = deriveFilesTouched(outcome.records);
      rec.toolCounts = toolHistogram(outcome.records);
    }
    await this.persist(rec);
    this.notify(id);
  }

  /** Test/dev helper: forget in-memory state but keep files. */
  resetMemory(): void {
    this.records.clear();
    this.controllers.clear();
    this.listeners.clear();
    this.loaded = false;
    this.loadPromise = null;
  }
}

const registryCache = new Map<string, ManagedAgentRegistry>();

/** One registry per workspace, shared by the harness tool and the HTTP routes. */
export function getManagedAgentRegistry(workspaceDir: string): ManagedAgentRegistry {
  const key = path.resolve(workspaceDir);
  let reg = registryCache.get(key);
  if (!reg) {
    reg = new ManagedAgentRegistry(key);
    registryCache.set(key, reg);
  }
  return reg;
}
