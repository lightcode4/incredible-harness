import { execFile } from "node:child_process";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { TaskItem } from "./tasks.ts";

/** Bun-only module, resolved at runtime so Node builds and typechecks stay clean. */
const BUN_SQLITE_MODULE = "bun:sqlite";

/* ── Layer 1 & 3 Primitives: Fsync Append & Atomic Rename ── */

/**
 * Append a single JSON line to a `.jsonl` log file and immediately call `fsync()`
 * so the OS flushes the entry to disk instead of leaving it buffered in RAM.
 */
export async function appendJsonlFsync(
  filePath: string,
  record: Record<string, unknown>,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const line = JSON.stringify(record) + "\n";
  const fh = await open(filePath, "a", 0o644);
  try {
    await fh.writeFile(line, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/**
 * Atomically write a UTF-8 file using write-to-temp + `fsync()` + OS atomic `rename()`.
 * Ensures a sudden power cut never leaves a half-written or empty file.
 */
async function writeTemporaryFile(filePath: string, content: string): Promise<string> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const fh = await open(tmpPath, "w", 0o644);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  } finally {
    await fh.close();
  }
  return tmpPath;
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 10 : 3;
  for (let attempt = 1; ; attempt += 1) {
    const tmpPath = await writeTemporaryFile(filePath, content);
    try {
      await renameWithRetry(tmpPath, filePath, maxAttempts);
      return;
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
      if (attempt >= maxAttempts || (code !== "ENOENT" && code !== "EEXIST")) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}

/**
 * Atomically move `from` → `to`. On Windows an antivirus scanner or the search
 * indexer can briefly hold a handle on either path, so `rename` intermittently
 * fails with EPERM/EACCES/EBUSY (and occasionally surfaces ENOENT/EEXIST) even
 * though the source was just written, fsynced and closed. Retry a few times with
 * a short backoff before giving up — the same mitigation write-file-atomic and
 * graceful-fs use. POSIX keeps the original single-attempt behaviour, so genuine
 * errors still surface immediately there.
 */
async function renameWithRetry(from: string, to: string, maxAttempts: number): Promise<void> {
  const transient = new Set(["EPERM", "EACCES", "EBUSY", "ENOENT", "EEXIST"]);
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
      if (attempt >= maxAttempts || !transient.has(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}

/* ── Layer 1: Crash-Tolerant JSONL Reader ── */

export interface SessionLogEvent {
  ts: number;
  type:
    | "run_start"
    | "turn_start"
    | "assistant_message"
    | "tool_start"
    | "tool_end"
    | "state_checkpoint"
    | "run_end"
    | "error"
    | "recovery";
  sessionId: string;
  turn?: number;
  toolName?: string;
  summary?: string;
  isError?: boolean;
  stopReason?: string;
}

export async function readLastValidJsonlLines(
  filePath: string,
  limit = 10,
): Promise<{ events: SessionLogEvent[]; totalValid: number; corruptedLinesSkipped: number }> {
  try {
    const raw = await readFile(filePath, "utf8");
    const valid: SessionLogEvent[] = [];
    let corruptedLinesSkipped = 0;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as SessionLogEvent;
        if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
          valid.push(parsed);
        } else {
          corruptedLinesSkipped++;
        }
      } catch {
        // Ignore truncated/corrupted partial line from a sudden crash
        corruptedLinesSkipped++;
      }
    }
    return {
      events: valid.slice(-Math.max(1, limit)),
      totalValid: valid.length,
      corruptedLinesSkipped,
    };
  } catch {
    return { events: [], totalValid: 0, corruptedLinesSkipped: 0 };
  }
}

/* ── Layer 3: Dynamic STATE.md + Structured task.md / plan.md ── */

export type StateRunStatus = "idle" | "in_progress" | "completed" | "aborted" | "error";

export interface DynamicStateData {
  sessionId: string;
  status: StateRunStatus;
  updatedAt: string;
  currentGoal: string;
  completedSteps: string[];
  activeStep: string;
  nextSteps: string[];
}

export function renderStateMarkdown(data: DynamicStateData): string {
  const completed = data.completedSteps.length
    ? data.completedSteps.map((s) => `- [x] ${s}`).join("\n")
    : "- (none yet)";
  const active = data.activeStep.trim() ? `- [/] ${data.activeStep.trim()}` : "- (none)";
  const next = data.nextSteps.length
    ? data.nextSteps.map((s) => `- [ ] ${s}`).join("\n")
    : "- (awaiting next instruction)";

  return [
    "# STATE",
    "",
    `<!-- lightcode4-state session=${data.sessionId} status=${data.status} updated=${data.updatedAt} -->`,
    "",
    "## Current Goal",
    data.currentGoal.trim() || "(idle)",
    "",
    "## Completed Steps",
    completed,
    "",
    "## Active Step",
    active,
    "",
    "## Next Steps",
    next,
    "",
  ].join("\n");
}

export function parseStateMarkdown(raw: string): DynamicStateData | null {
  if (!raw.trim()) return null;
  const metaMatch = raw.match(
    /<!--\s*lightcode4-state\s+session=([^\s]+)\s+status=([^\s]+)\s+updated=([^\s]+)\s*-->/,
  );
  const extractSection = (heading: string): string => {
    const re = new RegExp(`##\\s+${heading}\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s+|$)`, "i");
    return raw.match(re)?.[1]?.trim() ?? "";
  };
  const parseBullets = (block: string): string[] =>
    block
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*-\s*(\[[ x/~]\]\s*)?/, "").trim())
      .filter((l) => Boolean(l) && !/^\((none|none yet|idle|awaiting next instruction)\)$/i.test(l));

  const activeItems = parseBullets(extractSection("Active Step"));
  const rawStatus = (metaMatch?.[2] as StateRunStatus | undefined) ?? (activeItems.length > 0 ? "in_progress" : "idle");

  return {
    sessionId: metaMatch?.[1] ?? "unknown",
    status: rawStatus,
    updatedAt: metaMatch?.[3] ?? "",
    currentGoal: extractSection("Current Goal"),
    completedSteps: parseBullets(extractSection("Completed Steps")),
    activeStep: activeItems[0] ?? "",
    nextSteps: parseBullets(extractSection("Next Steps")),
  };
}

export function renderTaskMarkdown(tasks: TaskItem[], goal?: string): string {
  const lines = ["# Tasks", ""];
  if (goal?.trim()) {
    lines.push(`> Goal: ${goal.trim()}`, "");
  }
  if (tasks.length === 0) {
    lines.push("- [ ] No active tasks");
  } else {
    for (const t of tasks) {
      const box = t.status === "completed" ? "x" : t.status === "in_progress" ? "/" : " ";
      lines.push(`- [${box}] ${t.title} <!-- id:${t.id} -->`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function parseTaskMarkdown(raw: string): TaskItem[] {
  const out: TaskItem[] = [];
  let idx = 0;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s*\[([ xX/~])\]\s+(.+?)\s*(?:<!--\s*id:([^\s]+)\s*-->)?\s*$/);
    if (!m) continue;
    const mark = m[1]!;
    const title = m[2]!.trim();
    if (!title || title === "No active tasks") continue;
    idx++;
    const status: TaskItem["status"] =
      mark === "x" || mark === "X" ? "completed" : mark === "/" || mark === "~" ? "in_progress" : "pending";
    out.push({ id: m[3] || `t${idx}`, title, status });
  }
  return out;
}

/* ── Layer 4: Local Workspace State Database (SQLite with WAL Mode) ── */

interface SqliteAdapter {
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): void;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
  close(): void;
  driver: "bun:sqlite" | "node:sqlite";
}

async function openDualRuntimeSqlite(dbPath: string): Promise<SqliteAdapter> {
  await mkdir(path.dirname(dbPath), { recursive: true });
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

  if (isBun) {
    const mod = (await import(BUN_SQLITE_MODULE)) as {
      Database: new (p: string) => {
        exec(sql: string): void;
        query(sql: string): {
          run(...args: unknown[]): void;
          get(...args: unknown[]): unknown;
          all(...args: unknown[]): unknown[];
        };
        close(): void;
      };
    };
    const db = new mod.Database(dbPath);
    return {
      driver: "bun:sqlite",
      exec: (sql) => db.exec(sql),
      run: (sql, params = []) => {
        db.query(sql).run(...params);
      },
      get: <T>(sql: string, params: unknown[] = []) =>
        (db.query(sql).get(...params) ?? undefined) as T | undefined,
      all: <T>(sql: string, params: unknown[] = []) => db.query(sql).all(...params) as T[],
      close: () => db.close(),
    };
  }

  const nodeMod = (await import("node:sqlite")) as {
    DatabaseSync: new (p: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...args: unknown[]): void;
        get(...args: unknown[]): unknown;
        all(...args: unknown[]): unknown[];
      };
      close(): void;
    };
  };
  const db = new nodeMod.DatabaseSync(dbPath);
  return {
    driver: "node:sqlite",
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => {
      db.prepare(sql).run(...params);
    },
    get: <T>(sql: string, params: unknown[] = []) =>
      (db.prepare(sql).get(...params) ?? undefined) as T | undefined,
    all: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...params) as T[],
    close: () => db.close(),
  };
}

export interface WorkspaceDbSessionRow {
  session_id: string;
  workspace_path: string;
  title: string;
  status: string;
  active_step: string;
  turn_count: number;
  updated_at: number;
}

export interface WorkspaceDbMappingRow {
  workspace_path: string;
  active_session_id: string;
  last_status: string;
  last_goal: string;
  updated_at: number;
}

/**
 * Local SQLite database using Write-Ahead Logging (WAL) to map workspace paths
 * to session IDs and record crash-safe execution state across restarts.
 */
export class WorkspaceStateDb {
  private readonly dbPath: string;
  private db: SqliteAdapter | null = null;
  private initPromise: Promise<SqliteAdapter> | null = null;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
  }

  getPath(): string {
    return this.dbPath;
  }

  private async ready(): Promise<SqliteAdapter> {
    if (this.db) return this.db;
    if (!this.initPromise) {
      this.initPromise = openDualRuntimeSqlite(this.dbPath).then((adapter) => {
        adapter.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = FULL;
          PRAGMA busy_timeout = 5000;
          CREATE TABLE IF NOT EXISTS workspaces (
            workspace_path TEXT PRIMARY KEY,
            active_session_id TEXT NOT NULL,
            last_status TEXT NOT NULL DEFAULT 'idle',
            last_goal TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS sessions (
            session_id TEXT PRIMARY KEY,
            workspace_path TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'idle',
            active_step TEXT NOT NULL DEFAULT '',
            turn_count INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS micro_checkpoints (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            workspace_path TEXT NOT NULL,
            phase TEXT NOT NULL,
            tool_name TEXT NOT NULL DEFAULT '',
            summary TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
          );
        `);
        this.db = adapter;
        return adapter;
      });
    }
    return this.initPromise;
  }

  async getJournalMode(): Promise<{ journalMode: string; driver: string }> {
    const db = await this.ready();
    const row = db.get<{ journal_mode?: string }>("PRAGMA journal_mode;");
    return {
      journalMode: String(row?.journal_mode ?? "wal").toLowerCase(),
      driver: db.driver,
    };
  }

  async upsertWorkspaceSession(input: {
    workspacePath: string;
    sessionId: string;
    title?: string;
    goal?: string;
    status: StateRunStatus;
    activeStep?: string;
    turnCount?: number;
  }): Promise<void> {
    const db = await this.ready();
    const now = Date.now();
    const ws = path.resolve(input.workspacePath);
    db.run(
      `INSERT INTO workspaces (workspace_path, active_session_id, last_status, last_goal, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_path) DO UPDATE SET
         active_session_id = excluded.active_session_id,
         last_status = excluded.last_status,
         last_goal = CASE WHEN excluded.last_goal != '' THEN excluded.last_goal ELSE workspaces.last_goal END,
         updated_at = excluded.updated_at`,
      [ws, input.sessionId, input.status, input.goal ?? "", now],
    );
    db.run(
      `INSERT INTO sessions (session_id, workspace_path, title, status, active_step, turn_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         workspace_path = excluded.workspace_path,
         title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
         status = excluded.status,
         active_step = excluded.active_step,
         turn_count = CASE WHEN excluded.turn_count > 0 THEN excluded.turn_count ELSE sessions.turn_count END,
         updated_at = excluded.updated_at`,
      [
        input.sessionId,
        ws,
        input.title ?? "",
        input.status,
        input.activeStep ?? "",
        input.turnCount ?? 0,
        now,
      ],
    );
  }

  async recordCheckpoint(input: {
    sessionId: string;
    workspacePath: string;
    phase: string;
    toolName?: string;
    summary?: string;
  }): Promise<void> {
    const db = await this.ready();
    db.run(
      `INSERT INTO micro_checkpoints (session_id, workspace_path, phase, tool_name, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        input.sessionId,
        path.resolve(input.workspacePath),
        input.phase,
        input.toolName ?? "",
        (input.summary ?? "").slice(0, 400),
        Date.now(),
      ],
    );
  }

  async getWorkspaceMapping(workspacePath: string): Promise<WorkspaceDbMappingRow | undefined> {
    const db = await this.ready();
    return db.get<WorkspaceDbMappingRow>(
      "SELECT * FROM workspaces WHERE workspace_path = ?",
      [path.resolve(workspacePath)],
    );
  }

  async listWorkspaceSessions(workspacePath: string, limit = 20): Promise<WorkspaceDbSessionRow[]> {
    const db = await this.ready();
    return db.all<WorkspaceDbSessionRow>(
      "SELECT * FROM sessions WHERE workspace_path = ? ORDER BY updated_at DESC LIMIT ?",
      [path.resolve(workspacePath), limit],
    );
  }

  async getInterruptedSessions(workspacePath: string): Promise<WorkspaceDbSessionRow[]> {
    const db = await this.ready();
    return db.all<WorkspaceDbSessionRow>(
      "SELECT * FROM sessions WHERE workspace_path = ? AND status = 'in_progress' ORDER BY updated_at DESC",
      [path.resolve(workspacePath)],
    );
  }

  async countCheckpoints(workspacePath: string): Promise<number> {
    const db = await this.ready();
    const row = db.get<{ cnt?: number }>(
      "SELECT COUNT(*) as cnt FROM micro_checkpoints WHERE workspace_path = ?",
      [path.resolve(workspacePath)],
    );
    return Number(row?.cnt ?? 0);
  }

  close(): void {
    if (this.db) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // ignore checkpoint errors if DB is read-only or busy
      }
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
      this.initPromise = null;
    }
  }
}

/* ── Unified 4-Layer Crash-Resilient Memory Coordinator ── */

export const CRASH_RESILIENT_SYSTEM_PROTOCOL = [
  "## Crash-Resilient Memory Protocol",
  "- Permanent project rules live in `lightcode4.md` (and `CLAUDE.md` / `AGENTS.md`). Always honor them.",
  "- Live execution state is checkpointed atomically to `STATE.md` (Current Goal, Completed Steps, Active Step, Next Steps) before and after every tool execution.",
  "- Structured task checklists persist to `.harness/task.md` (`[x]` done, `[/]` in progress/interrupted, `[ ]` pending). Use `task_write` for multi-step work so progress survives crashes.",
].join("\n");

export interface CrashRecoveryReport {
  needsRecovery: boolean;
  reasons: string[];
  workspaceDir: string;
  rulesFile?: string;
  rulesContent?: string;
  stateFilePath: string;
  stateData: DynamicStateData | null;
  stateMarkdown?: string;
  interruptedTasks: TaskItem[];
  lastEvents: SessionLogEvent[];
  totalValidEvents: number;
  corruptedLinesSkipped: number;
  gitStatusSummary: string;
  gitDirtyCount: number;
  gitDiffPreview: string;
  walSessionsInterrupted: WorkspaceDbSessionRow[];
  recoveryPrompt: string;
  layers: {
    jsonlPath: string;
    jsonlValidEvents: number;
    rulesFile: string | null;
    stateExists: boolean;
    taskMdExists: boolean;
    planMdExists: boolean;
    sqlitePath: string;
    sqliteJournalMode: string;
    sqliteDriver: string;
    checkpointCount: number;
  };
}

function execGitSafe(cwd: string, args: string[], timeout = 3500): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout, maxBuffer: 256 * 1024 }, (err, out) => {
      resolve(!err ? out.trim() : "");
    });
  });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export class CrashResilientMemory {
  private readonly workspaceDir: string;
  private readonly db: WorkspaceStateDb;
  private currentState: DynamicStateData | null = null;

  constructor(workspaceDir: string, customDbPath?: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.db = new WorkspaceStateDb(
      customDbPath ?? path.join(this.workspaceDir, ".harness", "workspace-state.db"),
    );
  }

  get statePath(): string {
    return path.join(this.workspaceDir, "STATE.md");
  }

  get rulesPath(): string {
    return path.join(this.workspaceDir, "lightcode4.md");
  }

  get jsonlPath(): string {
    return path.join(this.workspaceDir, ".harness", "session.jsonl");
  }

  get taskPath(): string {
    return path.join(this.workspaceDir, ".harness", "task.md");
  }

  get planPath(): string {
    return path.join(this.workspaceDir, ".harness", "plan.md");
  }

  getStateDb(): WorkspaceStateDb {
    return this.db;
  }

  /** Create a starter `lightcode4.md` static rules file if it does not already exist. */
  async ensureRulesFile(customContent?: string): Promise<{ path: string; created: boolean }> {
    if (await fileExists(this.rulesPath)) {
      return { path: this.rulesPath, created: false };
    }
    const folderName = path.basename(this.workspaceDir);
    const content =
      customContent ??
      [
        `# ${folderName} — LightCode⁴ Project Rules`,
        "",
        "## Tech Stack & Runtime",
        "- Document your primary languages, frameworks, and runtime versions here.",
        "",
        "## Build & Test Commands",
        "- Build: `npm run build`",
        "- Test: `npm test`",
        "",
        "## Directory Structure",
        "- `src/` — Application source code",
        "- `tests/` — Automated test suites",
        "",
        "## Hard Constraints",
        "- Never commit secrets, API keys, or local `.env` files.",
        "- Verify edits with tests before marking a task complete.",
        "",
      ].join("\n");
    await writeFileAtomic(this.rulesPath, content);
    return { path: this.rulesPath, created: true };
  }

  /** Atomically write `STATE.md` via `.tmp` + `fsync` + `rename`. */
  async writeState(data: DynamicStateData): Promise<void> {
    this.currentState = {
      ...data,
      completedSteps: [...data.completedSteps],
      nextSteps: [...data.nextSteps],
    };
    await writeFileAtomic(this.statePath, renderStateMarkdown(this.currentState));
  }

  async readState(): Promise<{ data: DynamicStateData | null; raw?: string }> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      return { data: parseStateMarkdown(raw), raw };
    } catch {
      return { data: null };
    }
  }

  /** Atomically persist structured tasks to `.harness/task.md`. */
  async writeTasks(tasks: TaskItem[], goal?: string): Promise<void> {
    await writeFileAtomic(this.taskPath, renderTaskMarkdown(tasks, goal));
  }

  async readTasks(): Promise<TaskItem[]> {
    try {
      const raw = await readFile(this.taskPath, "utf8");
      return parseTaskMarkdown(raw);
    } catch {
      return [];
    }
  }

  /** Atomically persist an architectural plan to `.harness/plan.md`. */
  async writePlan(markdown: string): Promise<void> {
    await writeFileAtomic(this.planPath, markdown.trim() + "\n");
  }

  /** Append an event line to `.harness/session.jsonl` with immediate `fsync()`. */
  async logEvent(ev: Omit<SessionLogEvent, "ts">): Promise<void> {
    await appendJsonlFsync(this.jsonlPath, { ts: Date.now(), ...ev });
  }

  /* ── Micro-Checkpoint Lifecycle Hooks (Called Automatically by AgentHarness) ── */

  async onRunStart(sessionId: string, prompt: string, nextSteps: string[] = []): Promise<void> {
    const goal = prompt.replace(/\s+/g, " ").trim().slice(0, 260);
    const nowIso = new Date().toISOString();
    await this.writeState({
      sessionId,
      status: "in_progress",
      updatedAt: nowIso,
      currentGoal: goal,
      completedSteps: [],
      activeStep: "Analyzing request and planning next tool call",
      nextSteps,
    });
    await this.logEvent({ type: "run_start", sessionId, summary: goal });
    await this.db.upsertWorkspaceSession({
      workspacePath: this.workspaceDir,
      sessionId,
      title: goal.slice(0, 64),
      goal,
      status: "in_progress",
      activeStep: "Analyzing request",
      turnCount: 0,
    });
    await this.db.recordCheckpoint({
      sessionId,
      workspacePath: this.workspaceDir,
      phase: "run_start",
      summary: goal,
    });
  }

  async onBeforeTool(sessionId: string, turn: number, toolName: string, args: Record<string, unknown>): Promise<void> {
    const argPreview = JSON.stringify(args ?? {}).slice(0, 140);
    const stepLabel = `Turn ${turn}: ${toolName}(${argPreview})`;
    const base = this.currentState ?? {
      sessionId,
      status: "in_progress" as StateRunStatus,
      updatedAt: new Date().toISOString(),
      currentGoal: "",
      completedSteps: [],
      activeStep: "",
      nextSteps: [],
    };
    await this.writeState({
      ...base,
      sessionId,
      status: "in_progress",
      updatedAt: new Date().toISOString(),
      activeStep: stepLabel,
    });
    await this.logEvent({
      type: "tool_start",
      sessionId,
      turn,
      toolName,
      summary: stepLabel,
    });
    await this.db.upsertWorkspaceSession({
      workspacePath: this.workspaceDir,
      sessionId,
      goal: base.currentGoal,
      status: "in_progress",
      activeStep: stepLabel,
      turnCount: turn,
    });
    await this.db.recordCheckpoint({
      sessionId,
      workspacePath: this.workspaceDir,
      phase: "before_tool",
      toolName,
      summary: stepLabel,
    });
  }

  async onAfterTool(
    sessionId: string,
    turn: number,
    toolName: string,
    isError: boolean,
    outputSummary: string,
  ): Promise<void> {
    const shortOut = outputSummary.replace(/\s+/g, " ").trim().slice(0, 120);
    const doneLabel = `Turn ${turn}: ${toolName} → ${isError ? "ERROR: " : "ok: "}${shortOut}`;
    const base = this.currentState ?? {
      sessionId,
      status: "in_progress" as StateRunStatus,
      updatedAt: new Date().toISOString(),
      currentGoal: "",
      completedSteps: [],
      activeStep: "",
      nextSteps: [],
    };
    const completedSteps = [...base.completedSteps, doneLabel].slice(-25);
    await this.writeState({
      ...base,
      sessionId,
      status: "in_progress",
      updatedAt: new Date().toISOString(),
      completedSteps,
      activeStep: "",
    });
    await this.logEvent({
      type: "tool_end",
      sessionId,
      turn,
      toolName,
      isError,
      summary: doneLabel,
    });
    await this.db.upsertWorkspaceSession({
      workspacePath: this.workspaceDir,
      sessionId,
      goal: base.currentGoal,
      status: "in_progress",
      activeStep: "",
      turnCount: turn,
    });
    await this.db.recordCheckpoint({
      sessionId,
      workspacePath: this.workspaceDir,
      phase: "after_tool",
      toolName,
      summary: doneLabel,
    });
  }

  async onRunEnd(
    sessionId: string,
    stopReason: string,
    turns: number,
    outputSummary?: string,
  ): Promise<void> {
    const finalStatus: StateRunStatus =
      stopReason === "completed"
        ? "completed"
        : stopReason === "aborted"
          ? "aborted"
          : "error";
    const base = this.currentState ?? {
      sessionId,
      status: finalStatus,
      updatedAt: new Date().toISOString(),
      currentGoal: "",
      completedSteps: [],
      activeStep: "",
      nextSteps: [],
    };
    await this.writeState({
      ...base,
      sessionId,
      status: finalStatus,
      updatedAt: new Date().toISOString(),
      activeStep: finalStatus === "completed" ? "" : base.activeStep,
      nextSteps: finalStatus === "completed" ? [] : base.nextSteps,
    });
    await this.logEvent({
      type: "run_end",
      sessionId,
      turn: turns,
      stopReason,
      summary: (outputSummary ?? "").replace(/\s+/g, " ").trim().slice(0, 180),
    });
    await this.db.upsertWorkspaceSession({
      workspacePath: this.workspaceDir,
      sessionId,
      goal: base.currentGoal,
      status: finalStatus,
      activeStep: finalStatus === "completed" ? "" : base.activeStep,
      turnCount: turns,
    });
    await this.db.recordCheckpoint({
      sessionId,
      workspacePath: this.workspaceDir,
      phase: "run_end",
      summary: `${stopReason} (${turns} turns)`,
    });
    // When a run completes cleanly, close out any lingering [/] in_progress task left by the LLM
    // so the next startup does not falsely claim "Previous session ended unexpectedly".
    if (finalStatus === "completed") {
      try {
        const tasks = await this.readTasks();
        if (tasks.some((t) => t.status === "in_progress")) {
          const settled = tasks.map((t) =>
            t.status === "in_progress" ? { ...t, status: "completed" as const } : t,
          );
          await this.writeTasks(settled, base.currentGoal || undefined);
        }
      } catch {
        // non-fatal
      }
    }
  }

  /** Clear/acknowledge a crash state (e.g. when user clicks Dismiss). */
  async markRecoveredOrDismissed(sessionId?: string): Promise<void> {
    const { data } = await this.readState();
    const sid = sessionId || data?.sessionId || "recovered";
    await this.writeState({
      sessionId: sid,
      status: "completed",
      updatedAt: new Date().toISOString(),
      currentGoal: data?.currentGoal || "(recovered)",
      completedSteps: data?.completedSteps ?? [],
      activeStep: "",
      nextSteps: [],
    });
    // Clear every orphaned in_progress row in SQLite for this workspace
    const interruptedRows = await this.db.getInterruptedSessions(this.workspaceDir).catch(() => []);
    for (const row of interruptedRows) {
      await this.db.upsertWorkspaceSession({
        workspacePath: this.workspaceDir,
        sessionId: row.session_id,
        status: "completed",
        activeStep: "",
      });
    }
    await this.db.upsertWorkspaceSession({
      workspacePath: this.workspaceDir,
      sessionId: sid,
      status: "completed",
      activeStep: "",
    });
    // Clear any interrupted [/] entries in .harness/task.md so the banner stays dismissed
    try {
      const tasks = await this.readTasks();
      if (tasks.some((t) => t.status === "in_progress")) {
        const cleared = tasks.map((t) =>
          t.status === "in_progress" ? { ...t, status: "pending" as const } : t,
        );
        await this.writeTasks(cleared, data?.currentGoal || undefined);
      }
    } catch {
      // non-fatal
    }
    await this.logEvent({ type: "recovery", sessionId: sid, summary: "Crash state acknowledged/cleared" });
  }

  /**
   * Startup Recovery Pre-Flight Check:
   * Inspects `git status`/`git diff`, `lightcode4.md`, `STATE.md`, `.harness/task.md`,
   * the last 10 valid lines of `.harness/session.jsonl` (ignoring partial crash lines),
   * and the SQLite WAL state database.
   */
  async runStartupRecoveryCheck(): Promise<CrashRecoveryReport> {
    const [
      stateRead,
      tasks,
      jsonl,
      gitStatusRaw,
      gitDiffStat,
      gitDiffShort,
      interruptedDbRows,
      walInfo,
      checkpointCount,
      taskMdExists,
      planMdExists,
    ] = await Promise.all([
      this.readState(),
      this.readTasks(),
      readLastValidJsonlLines(this.jsonlPath, 10),
      execGitSafe(this.workspaceDir, ["status", "--porcelain"]),
      execGitSafe(this.workspaceDir, ["diff", "--stat"]),
      execGitSafe(this.workspaceDir, ["diff", "--unified=2"]),
      this.db.getInterruptedSessions(this.workspaceDir),
      this.db.getJournalMode(),
      this.db.countCheckpoints(this.workspaceDir),
      fileExists(this.taskPath),
      fileExists(this.planPath),
    ]);

    let rulesFile: string | undefined;
    let rulesContent: string | undefined;
    for (const candidate of ["lightcode4.md", "CLAUDE.md", "AGENTS.md", "HARNESS.md"]) {
      const abs = path.join(this.workspaceDir, candidate);
      try {
        const txt = (await readFile(abs, "utf8")).trim();
        if (txt) {
          rulesFile = candidate;
          rulesContent = txt;
          break;
        }
      } catch {
        // try next
      }
    }

    const interruptedTasks = tasks.filter((t) => t.status === "in_progress");
    const dirtyLines = gitStatusRaw ? gitStatusRaw.split("\n").filter(Boolean) : [];
    const reasons: string[] = [];

    if (stateRead.data?.status === "in_progress") {
      reasons.push(
        stateRead.data.activeStep
          ? `STATE.md has an interrupted Active Step: "${stateRead.data.activeStep}"`
          : "STATE.md shows previous session was still in progress",
      );
    }
    if (interruptedDbRows.length > 0) {
      reasons.push(`SQLite WAL DB has ${interruptedDbRows.length} session(s) marked in_progress`);
    }
    if (interruptedTasks.length > 0) {
      reasons.push(
        `task.md has ${interruptedTasks.length} interrupted subtask(s) marked [/]: ${interruptedTasks.map((t) => t.title).join(", ")}`,
      );
    }
    if (jsonl.corruptedLinesSkipped > 0) {
      reasons.push(
        `Skipped ${jsonl.corruptedLinesSkipped} truncated/corrupted partial line(s) at end of .harness/session.jsonl`,
      );
    }
    const lastEv = jsonl.events[jsonl.events.length - 1];
    if (lastEv && lastEv.type !== "run_end" && lastEv.type !== "recovery") {
      reasons.push(`Last flushed event in session.jsonl was "${lastEv.type}" without a closing run_end`);
    }

    const needsRecovery = reasons.length > 0;
    const recentEventsBlock = jsonl.events
      .map(
        (e) =>
          `- [${new Date(e.ts).toISOString()}] ${e.type}${e.toolName ? ` (${e.toolName})` : ""}: ${e.summary || e.stopReason || ""}`,
      )
      .join("\n");

    const gitDiffPreview = [gitDiffStat, gitDiffShort.slice(0, 1800)].filter(Boolean).join("\n\n");

    const recoveryPrompt = [
      "The previous session ended unexpectedly. Review lightcode4.md, STATE.md, and the current git diff. Verify the integrity of the Active Step, fix any partial edits, and resume execution.",
      "",
      rulesFile ? `### Project Rules (${rulesFile})\n${(rulesContent ?? "").slice(0, 1500)}` : "",
      stateRead.raw ? `### STATE.md\n${stateRead.raw.trim()}` : "",
      interruptedTasks.length > 0
        ? `### Interrupted Tasks (.harness/task.md)\n${interruptedTasks.map((t) => `- [/] ${t.title}`).join("\n")}`
        : "",
      recentEventsBlock ? `### Last ${jsonl.events.length} Valid Events (.harness/session.jsonl)\n${recentEventsBlock}` : "",
      gitStatusRaw ? `### Uncommitted Git Status\n\`\`\`\n${gitStatusRaw.slice(0, 1000)}\n\`\`\`` : "",
      gitDiffStat ? `### Git Diff Stat\n\`\`\`\n${gitDiffStat.slice(0, 1000)}\n\`\`\`` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    return {
      needsRecovery,
      reasons,
      workspaceDir: this.workspaceDir,
      rulesFile,
      rulesContent,
      stateFilePath: this.statePath,
      stateData: stateRead.data,
      stateMarkdown: stateRead.raw,
      interruptedTasks,
      lastEvents: jsonl.events,
      totalValidEvents: jsonl.totalValid,
      corruptedLinesSkipped: jsonl.corruptedLinesSkipped,
      gitStatusSummary: gitStatusRaw,
      gitDirtyCount: dirtyLines.length,
      gitDiffPreview,
      walSessionsInterrupted: interruptedDbRows,
      recoveryPrompt,
      layers: {
        jsonlPath: this.jsonlPath,
        jsonlValidEvents: jsonl.totalValid,
        rulesFile: rulesFile ?? null,
        stateExists: Boolean(stateRead.data),
        taskMdExists,
        planMdExists,
        sqlitePath: this.db.getPath(),
        sqliteJournalMode: walInfo.journalMode,
        sqliteDriver: walInfo.driver,
        checkpointCount,
      },
    };
  }

  async getActiveSessionId(): Promise<string | undefined> {
    const mapping = await this.db.getWorkspaceMapping(this.workspaceDir);
    return mapping?.active_session_id || undefined;
  }

  close(): void {
    this.db.close();
  }
}
