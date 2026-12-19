import { appendFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionStore } from "./session.ts";
import type { ProjectStore } from "./projects.ts";
import { estimateUsageCostUsd } from "./harness.ts";

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/* ============================================================================
 * 1. Editable Fact-Level Memory Ledger
 * ============================================================================ */

export interface MemoryFact {
  id: string;
  fact: string;
  category: "preference" | "decision" | "architecture" | "constraint" | "fact";
  sourceSessionId?: string;
  sourceSessionTitle?: string;
  projectId?: string;
  confidence: number; // 0.0 - 1.0
  starred: boolean;
  createdAt: number;
  updatedAt: number;
}

export class MemoryLedgerStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "memory-ledger.json");
  }

  async list(filter?: { projectId?: string; starredOnly?: boolean; q?: string }): Promise<MemoryFact[]> {
    const items = await readJsonFile<MemoryFact[]>(this.filePath, []);
    const q = (filter?.q || "").trim().toLowerCase();
    return items
      .filter((item) => {
        if (filter?.projectId && item.projectId !== filter.projectId) return false;
        if (filter?.starredOnly && !item.starred) return false;
        if (
          q &&
          !item.fact.toLowerCase().includes(q) &&
          !(item.sourceSessionTitle || "").toLowerCase().includes(q) &&
          !item.category.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => Number(b.starred) - Number(a.starred) || b.updatedAt - a.updatedAt);
  }

  async add(input: {
    fact: string;
    category?: MemoryFact["category"];
    sourceSessionId?: string;
    sourceSessionTitle?: string;
    projectId?: string;
    confidence?: number;
    starred?: boolean;
  }): Promise<MemoryFact> {
    const clean = input.fact.trim().replace(/\s+/g, " ").slice(0, 320);
    if (!clean) throw new Error("Fact text is required.");
    const items = await readJsonFile<MemoryFact[]>(this.filePath, []);
    const norm = clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const existing = items.find(
      (i) => i.fact.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() === norm,
    );
    const now = Date.now();
    if (existing) {
      existing.fact = clean;
      existing.updatedAt = now;
      if (input.confidence !== undefined) {
        existing.confidence = Math.max(existing.confidence, clampConfidence(input.confidence));
      }
      if (input.sourceSessionId) existing.sourceSessionId = input.sourceSessionId;
      if (input.sourceSessionTitle) existing.sourceSessionTitle = input.sourceSessionTitle;
      if (input.projectId) existing.projectId = input.projectId;
      if (input.starred !== undefined) existing.starred = input.starred;
      await writeJsonFile(this.filePath, items);
      return existing;
    }

    const row: MemoryFact = {
      id: makeId("fact"),
      fact: clean,
      category: input.category ?? "fact",
      sourceSessionId: input.sourceSessionId || undefined,
      sourceSessionTitle: input.sourceSessionTitle || undefined,
      projectId: input.projectId || undefined,
      confidence: clampConfidence(input.confidence ?? 0.85),
      starred: Boolean(input.starred),
      createdAt: now,
      updatedAt: now,
    };
    items.unshift(row);
    await writeJsonFile(this.filePath, items.slice(0, 500));
    return row;
  }

  async update(
    id: string,
    patch: Partial<Pick<MemoryFact, "fact" | "category" | "projectId" | "confidence" | "starred">>,
  ): Promise<MemoryFact | null> {
    const items = await readJsonFile<MemoryFact[]>(this.filePath, []);
    const item = items.find((i) => i.id === id);
    if (!item) return null;
    if (typeof patch.fact === "string" && patch.fact.trim()) {
      item.fact = patch.fact.trim().replace(/\s+/g, " ").slice(0, 320);
    }
    if (patch.category) item.category = patch.category;
    if (patch.projectId !== undefined) item.projectId = patch.projectId || undefined;
    if (typeof patch.confidence === "number") item.confidence = clampConfidence(patch.confidence);
    if (typeof patch.starred === "boolean") item.starred = patch.starred;
    item.updatedAt = Date.now();
    await writeJsonFile(this.filePath, items);
    return item;
  }

  async remove(id: string): Promise<boolean> {
    const items = await readJsonFile<MemoryFact[]>(this.filePath, []);
    const next = items.filter((i) => i.id !== id);
    if (next.length === items.length) return false;
    await writeJsonFile(this.filePath, next);
    return true;
  }

  /**
   * Auto-extract durable facts/preferences/decisions from a completed turn.
   * Deduplicates against existing ledger rows and returns only newly saved facts.
   */
  async extractAndSaveFromTurn(input: {
    userPrompt: string;
    assistantReply: string;
    sessionId?: string;
    sessionTitle?: string;
    projectId?: string;
  }): Promise<MemoryFact[]> {
    const candidates = extractFactCandidates(input.userPrompt, input.assistantReply);
    if (candidates.length === 0) return [];
    const before = await readJsonFile<MemoryFact[]>(this.filePath, []);
    const existingKeys = new Set(
      before.map((f) => f.fact.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()),
    );
    const saved: MemoryFact[] = [];
    for (const c of candidates.slice(0, 4)) {
      const key = c.fact.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!key || key.length < 12 || existingKeys.has(key)) continue;
      existingKeys.add(key);
      const row = await this.add({
        fact: c.fact,
        category: c.category,
        confidence: c.confidence,
        sourceSessionId: input.sessionId,
        sourceSessionTitle: input.sessionTitle,
        projectId: input.projectId,
      });
      saved.push(row);
    }
    return saved;
  }

  async buildPromptBlock(projectId?: string, limit = 18): Promise<string> {
    const all = await this.list();
    if (all.length === 0) return "";
    const prioritized = all
      .filter((f) => !projectId || !f.projectId || f.projectId === projectId)
      .slice(0, limit);
    if (prioritized.length === 0) return "";
    return (
      "\n## Editable Memory Ledger\n" +
      prioritized
        .map(
          (f) =>
            `- ${f.starred ? "[★] " : ""}[${f.category} · ${Math.round(f.confidence * 100)}%] ${f.fact}`,
        )
        .join("\n")
    );
  }
}

function clampConfidence(v: number): number {
  if (!Number.isFinite(v)) return 0.8;
  return Math.max(0.1, Math.min(1, Math.round(v * 100) / 100));
}

export function extractFactCandidates(
  userPrompt: string,
  assistantReply: string,
): Array<{ fact: string; category: MemoryFact["category"]; confidence: number }> {
  const out: Array<{ fact: string; category: MemoryFact["category"]; confidence: number }> = [];
  const seen = new Set<string>();

  const pushCandidate = (
    raw: string,
    category: MemoryFact["category"],
    confidence: number,
  ) => {
    const clean = raw
      .replace(/^[-*•\d.)\s]+/, "")
      .replace(/[`*_#]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[;,\s]+$/, "");
    if (clean.length < 14 || clean.length > 220) return;
    if (/^(hi|hello|thanks|ok|yes|no|continue|please)$/i.test(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ fact: clean, category, confidence });
  };

  const userSentences = userPrompt
    .split(/(?:\r?\n|(?<=[.!?])\s+)/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const s of userSentences) {
    const remMatch = s.match(/^(?:please\s+)?remember(?:\s+that)?[:\s]+(.+)$/i);
    if (remMatch?.[1]) {
      pushCandidate(remMatch[1], "preference", 0.96);
      continue;
    }
    if (/\b(i prefer|we prefer|always use|never use|please always|don't ever|do not use|my stack is|our stack is|we use)\b/i.test(s)) {
      pushCandidate(s, /\b(never|don't|do not)\b/i.test(s) ? "constraint" : "preference", 0.9);
      continue;
    }
    if (/\b(we decided|let'?s standardize|decision:|we chose|we are migrating to|architecture uses)\b/i.test(s)) {
      pushCandidate(s, "decision", 0.92);
      continue;
    }
  }

  // Also capture explicit decision bullets from the assistant reply if clearly marked
  const replyLines = assistantReply.split(/\r?\n/);
  for (const line of replyLines) {
    const m = line.match(/^(?:[-*•]\s*)?(?:Decision|Architecture|Constraint|Convention):\s*(.+)$/i);
    if (m?.[1]) {
      pushCandidate(m[1], "decision", 0.84);
    }
  }

  return out;
}

/* ============================================================================
 * 2. Change Journal with Diff-Level Restore
 * ============================================================================ */

export interface JournalFileChange {
  path: string;
  action: "add" | "modify" | "delete" | "rename";
  oldPath?: string;
  diff: string;
  beforeContent?: string | null;
  afterContent?: string | null;
  linesAdded: number;
  linesRemoved: number;
}

export interface JournalEntry {
  id: string;
  sessionId: string;
  turnIndex: number;
  promptPreview: string;
  checkpointId?: string;
  tag?: string; // e.g. "before", "after", "milestone"
  ts: number;
  files: JournalFileChange[];
}

export function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of String(diff || "").split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

export class ChangeJournalStore {
  private readonly filePath: string;
  private readonly workspaceDir: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath =
      filePath ?? path.join(this.workspaceDir, ".harness", "change-journal.json");
  }

  async list(sessionId?: string): Promise<JournalEntry[]> {
    const entries = await readJsonFile<JournalEntry[]>(this.filePath, []);
    const filtered = sessionId ? entries.filter((e) => e.sessionId === sessionId) : entries;
    return filtered.sort((a, b) => b.ts - a.ts);
  }

  async recordTurn(input: {
    sessionId: string;
    turnIndex: number;
    promptPreview: string;
    checkpointId?: string;
    tag?: string;
    files: Array<Omit<JournalFileChange, "linesAdded" | "linesRemoved"> & { linesAdded?: number; linesRemoved?: number }>;
  }): Promise<JournalEntry | null> {
    if (!input.files || input.files.length === 0) return null;
    const entries = await readJsonFile<JournalEntry[]>(this.filePath, []);
    const normalizedFiles: JournalFileChange[] = input.files.map((f) => {
      const counts = countDiffLines(f.diff);
      return {
        path: f.path,
        action: f.action,
        oldPath: f.oldPath,
        diff: (f.diff || "").slice(0, 24_000),
        beforeContent:
          f.beforeContent === undefined
            ? undefined
            : f.beforeContent === null
              ? null
              : f.beforeContent.slice(0, 80_000),
        afterContent:
          f.afterContent === undefined
            ? undefined
            : f.afterContent === null
              ? null
              : f.afterContent.slice(0, 80_000),
        linesAdded: f.linesAdded ?? counts.added,
        linesRemoved: f.linesRemoved ?? counts.removed,
      };
    });
    const entry: JournalEntry = {
      id: makeId("jrn"),
      sessionId: input.sessionId,
      turnIndex: input.turnIndex,
      promptPreview: input.promptPreview.slice(0, 120),
      checkpointId: input.checkpointId,
      tag: input.tag,
      ts: Date.now(),
      files: normalizedFiles,
    };
    entries.unshift(entry);
    await writeJsonFile(this.filePath, entries.slice(0, 250));
    return entry;
  }

  async setTag(entryId: string, tag: string): Promise<JournalEntry | null> {
    const entries = await readJsonFile<JournalEntry[]>(this.filePath, []);
    const entry = entries.find((e) => e.id === entryId);
    if (!entry) return null;
    entry.tag = tag.trim().slice(0, 32) || undefined;
    await writeJsonFile(this.filePath, entries);
    return entry;
  }

  /**
   * Surgically restore a single file from a journal entry to either its "before" or "after" snapshot
   * WITHOUT touching any other files or nuking later turns.
   */
  async restoreSingleFile(
    entryId: string,
    targetPath: string,
    point: "before" | "after" = "before",
    overrideWorkspaceDir?: string,
  ): Promise<{ ok: boolean; action?: string; path?: string; error?: string }> {
    const entries = await readJsonFile<JournalEntry[]>(this.filePath, []);
    const entry = entries.find((e) => e.id === entryId);
    if (!entry) return { ok: false, error: "Journal entry not found." };
    const fileRec = entry.files.find((f) => f.path === targetPath);
    if (!fileRec) return { ok: false, error: `File "${targetPath}" not found in journal entry.` };

    const wsRoot = path.resolve(overrideWorkspaceDir || this.workspaceDir);
    const abs = path.resolve(wsRoot, fileRec.path);
    if (abs !== wsRoot && !abs.startsWith(wsRoot + path.sep)) {
      return { ok: false, error: "Path escapes workspace boundary." };
    }

    const snapshot = point === "before" ? fileRec.beforeContent : fileRec.afterContent;
    if (snapshot === undefined) {
      return {
        ok: false,
        error: `No ${point} snapshot captured for "${fileRec.path}".`,
      };
    }
    if (snapshot === null) {
      await unlink(abs).catch(() => {});
      return { ok: true, action: "removed", path: fileRec.path };
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, snapshot, "utf8");
    return { ok: true, action: `restored_${point}`, path: fileRec.path };
  }
}

/* ============================================================================
 * 3. Permission Audit Trail (Persistent Local JSONL)
 * ============================================================================ */

export type AuditEntryType = "command" | "file_write" | "network" | "approval" | "tool";
export type AuditOutcome = "allowed" | "denied" | "error" | "auto";

export interface AuditEntry {
  id: string;
  ts: number;
  sessionId?: string;
  projectId?: string;
  turnIndex?: number;
  type: AuditEntryType;
  toolName: string;
  summary: string;
  command?: string;
  path?: string;
  url?: string;
  outcome: AuditOutcome;
  decision?: string;
  durationMs?: number;
}

export function classifyToolAuditType(toolName: string): AuditEntryType {
  if (["shell", "run_shell", "run_command", "run_background"].includes(toolName)) return "command";
  if (["write_file", "edit_file", "multi_edit", "delete_file", "notebook_edit"].includes(toolName)) {
    return "file_write";
  }
  if (
    [
      "web_search",
      "fetch_url",
      "deep_research",
      "map_places",
      "generate_image",
      "upload_cloud_file",
    ].includes(toolName) ||
    toolName.startsWith("browser_")
  ) {
    return "network";
  }
  return "tool";
}

export class PermissionAuditStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "audit-trail.jsonl");
  }

  async append(input: Omit<AuditEntry, "id" | "ts"> & { ts?: number }): Promise<AuditEntry> {
    const entry: AuditEntry = {
      id: makeId("aud"),
      ts: input.ts ?? Date.now(),
      ...input,
      summary: String(input.summary || input.toolName).slice(0, 320),
    };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  }

  async list(filter?: {
    projectId?: string;
    sessionId?: string;
    type?: AuditEntryType | "";
    outcome?: AuditOutcome | "";
    q?: string;
    limit?: number;
  }): Promise<AuditEntry[]> {
    let raw = "";
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch {
      return [];
    }
    const q = (filter?.q || "").trim().toLowerCase();
    const out: AuditEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as AuditEntry;
        if (filter?.projectId && row.projectId !== filter.projectId) continue;
        if (filter?.sessionId && row.sessionId !== filter.sessionId) continue;
        if (filter?.type && row.type !== filter.type) continue;
        if (filter?.outcome && row.outcome !== filter.outcome) continue;
        if (
          q &&
          !row.summary.toLowerCase().includes(q) &&
          !row.toolName.toLowerCase().includes(q) &&
          !(row.command || "").toLowerCase().includes(q) &&
          !(row.path || "").toLowerCase().includes(q)
        ) {
          continue;
        }
        out.push(row);
      } catch {
        // Ignore malformed JSONL lines
      }
    }
    out.sort((a, b) => b.ts - a.ts);
    const max = Math.max(1, Math.min(2000, filter?.limit ?? 200));
    return out.slice(0, max);
  }

  async getById(id: string): Promise<AuditEntry | null> {
    const all = await this.list({ limit: 2000 });
    return all.find((e) => e.id === id) ?? null;
  }

  async exportFormatted(format: "json" | "jsonl" | "csv"): Promise<{ content: string; contentType: string; ext: string }> {
    const rows = await this.list({ limit: 2000 });
    if (format === "jsonl") {
      return {
        content: rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
        contentType: "application/x-ndjson; charset=utf-8",
        ext: "jsonl",
      };
    }
    if (format === "csv") {
      const escCsv = (v: unknown) => {
        const s = String(v ?? "");
        return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const hdr = "id,timestamp,type,toolName,outcome,decision,projectId,sessionId,summary,command,path,url,durationMs";
      const lines = rows.map((r) =>
        [
          r.id,
          new Date(r.ts).toISOString(),
          r.type,
          r.toolName,
          r.outcome,
          r.decision || "",
          r.projectId || "",
          r.sessionId || "",
          r.summary,
          r.command || "",
          r.path || "",
          r.url || "",
          r.durationMs ?? "",
        ]
          .map(escCsv)
          .join(","),
      );
      return {
        content: [hdr, ...lines].join("\n") + "\n",
        contentType: "text/csv; charset=utf-8",
        ext: "csv",
      };
    }
    return {
      content: JSON.stringify({ exportedAt: new Date().toISOString(), count: rows.length, entries: rows }, null, 2) + "\n",
      contentType: "application/json; charset=utf-8",
      ext: "json",
    };
  }
}

/* ============================================================================
 * 4. Saved Playbooks (Reusable Parameterized Agent Workflows)
 * ============================================================================ */

export interface SavedPlaybook {
  id: string;
  name: string;
  description: string;
  projectId?: string;
  promptTemplate: string;
  variables: string[];
  attachedSkills: string[];
  provider?: string;
  model?: string;
  effort?: string;
  responseStyle?: string;
  referenceFiles: string[];
  expectedSteps: string[];
  sourceSessionId?: string;
  createdAt: number;
  updatedAt: number;
  runCount: number;
}

export function extractPlaybookVariables(template: string): string[] {
  const vars = new Set<string>();
  const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template))) {
    if (m[1]) vars.add(m[1]);
  }
  return Array.from(vars);
}

export function renderPlaybookTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    const v = values[key];
    return v !== undefined && v !== "" ? v : `{{${key}}}`;
  });
}

export class PlaybookStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "playbooks.json");
  }

  async list(projectId?: string): Promise<SavedPlaybook[]> {
    const all = await readJsonFile<SavedPlaybook[]>(this.filePath, []);
    const filtered = projectId ? all.filter((p) => p.projectId === projectId) : all;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(id: string): Promise<SavedPlaybook | null> {
    const all = await readJsonFile<SavedPlaybook[]>(this.filePath, []);
    return all.find((p) => p.id === id) ?? null;
  }

  async save(input: {
    id?: string;
    name: string;
    description?: string;
    projectId?: string;
    promptTemplate: string;
    attachedSkills?: string[];
    provider?: string;
    model?: string;
    effort?: string;
    responseStyle?: string;
    referenceFiles?: string[];
    expectedSteps?: string[];
    sourceSessionId?: string;
  }): Promise<SavedPlaybook> {
    const name = input.name.trim();
    if (!name) throw new Error("Playbook name is required.");
    const promptTemplate = input.promptTemplate.trim();
    if (!promptTemplate) throw new Error("Playbook prompt template is required.");

    const all = await readJsonFile<SavedPlaybook[]>(this.filePath, []);
    const now = Date.now();
    const variables = extractPlaybookVariables(promptTemplate);
    const existing = input.id ? all.find((p) => p.id === input.id) : undefined;
    if (existing) {
      existing.name = name;
      existing.description = (input.description ?? existing.description).trim();
      existing.projectId = input.projectId || undefined;
      existing.promptTemplate = promptTemplate;
      existing.variables = variables;
      existing.attachedSkills = input.attachedSkills ?? existing.attachedSkills;
      existing.provider = input.provider ?? existing.provider;
      existing.model = input.model ?? existing.model;
      existing.effort = input.effort ?? existing.effort;
      existing.responseStyle = input.responseStyle ?? existing.responseStyle;
      existing.referenceFiles = input.referenceFiles ?? existing.referenceFiles;
      existing.expectedSteps = input.expectedSteps ?? existing.expectedSteps;
      existing.updatedAt = now;
      await writeJsonFile(this.filePath, all);
      return existing;
    }

    const pb: SavedPlaybook = {
      id: makeId("pb"),
      name,
      description: (input.description || "").trim(),
      projectId: input.projectId || undefined,
      promptTemplate,
      variables,
      attachedSkills: (input.attachedSkills || []).filter(Boolean),
      provider: input.provider || undefined,
      model: input.model || undefined,
      effort: input.effort || undefined,
      responseStyle: input.responseStyle || undefined,
      referenceFiles: (input.referenceFiles || []).filter(Boolean),
      expectedSteps: (input.expectedSteps || []).filter(Boolean),
      sourceSessionId: input.sourceSessionId || undefined,
      createdAt: now,
      updatedAt: now,
      runCount: 0,
    };
    all.unshift(pb);
    await writeJsonFile(this.filePath, all);
    return pb;
  }

  async bumpRunCount(id: string): Promise<SavedPlaybook | null> {
    const all = await readJsonFile<SavedPlaybook[]>(this.filePath, []);
    const pb = all.find((p) => p.id === id);
    if (!pb) return null;
    pb.runCount = (pb.runCount || 0) + 1;
    pb.updatedAt = Date.now();
    await writeJsonFile(this.filePath, all);
    return pb;
  }

  async remove(id: string): Promise<boolean> {
    const all = await readJsonFile<SavedPlaybook[]>(this.filePath, []);
    const next = all.filter((p) => p.id !== id);
    if (next.length === all.length) return false;
    await writeJsonFile(this.filePath, next);
    return true;
  }
}

/* ============================================================================
 * 5. Local/Cloud Hybrid Routing with Visible Decision & Cost Savings
 * ============================================================================ */

export interface HybridRouteDecision {
  tier: "local" | "cloud";
  provider: string;
  model: string;
  reason: string;
  complexity: "trivial" | "moderate" | "heavy";
  estimatedSavedUsd: number;
  localAvailable: boolean;
  offlineFallback: boolean;
}

export interface RoutingStats {
  localTurns: number;
  cloudTurns: number;
  totalSavedUsd: number;
  lastDecision?: HybridRouteDecision & { ts: number };
}

const HEAVY_SIGNALS =
  /\b(architect|refactor|redesign|migration|migrate|security audit|vulnerability|race condition|deadlock|debug|root cause|multi-?file|implement .* end-to-end|plan mode|write tests? for|benchmark|optimize performance|database schema|distributed)\b/i;
const TRIVIAL_SIGNALS =
  /\b(summarize|summary|tldr|tl;dr|typo|rename|format|explain this|what does .* mean|commit message|changelog|rewrite|rephrase|shorten|bullet points|translate|quick question|draft a short)\b/i;

export function decideHybridRoute(input: {
  prompt: string;
  cloudProvider: string;
  cloudModel: string;
  localAvailable: boolean;
  localProvider?: string;
  localModel?: string;
  offline?: boolean;
  hasAttachments?: boolean;
  isPlanMode?: boolean;
}): HybridRouteDecision {
  const prompt = (input.prompt || "").trim();
  const localProv = input.localProvider || "ollama";
  const localMod = input.localModel || "llama3.2";
  const cloudProv = input.cloudProvider || "anthropic";
  const cloudMod = input.cloudModel || "claude-sonnet-4-20250514";

  // Rough token estimate for a trivial/moderate turn if it had gone to cloud
  const estInTok = Math.max(800, Math.ceil(prompt.length / 3.5) + 600);
  const estOutTok = 450;
  const estCloudCost = Math.max(
    0.002,
    estimateUsageCostUsd(
      { inputTokens: estInTok, outputTokens: estOutTok, totalTokens: estInTok + estOutTok },
      cloudProv,
      cloudMod,
    ) || 0.009,
  );

  if (input.offline && input.localAvailable) {
    return {
      tier: "local",
      provider: localProv,
      model: localMod,
      reason: "Offline mode — routed cleanly to local model",
      complexity: "moderate",
      estimatedSavedUsd: Number(estCloudCost.toFixed(4)),
      localAvailable: true,
      offlineFallback: true,
    };
  }

  const isHeavy =
    input.isPlanMode ||
    input.hasAttachments ||
    prompt.length > 420 ||
    HEAVY_SIGNALS.test(prompt);
  const isTrivial = !isHeavy && (TRIVIAL_SIGNALS.test(prompt) || prompt.length <= 160);

  if (isTrivial && input.localAvailable) {
    return {
      tier: "local",
      provider: localProv,
      model: localMod,
      reason: TRIVIAL_SIGNALS.test(prompt)
        ? "Summary / light edit → Local model (private, $0)"
        : "Short prompt → Local model (fast, $0)",
      complexity: "trivial",
      estimatedSavedUsd: Number(estCloudCost.toFixed(4)),
      localAvailable: true,
      offlineFallback: false,
    };
  }

  return {
    tier: "cloud",
    provider: cloudProv,
    model: cloudMod,
    reason: !input.localAvailable
      ? "Cloud model (no local model detected)"
      : isHeavy
        ? "Heavy planning / code task → Cloud model"
        : "Standard reasoning → Cloud model",
    complexity: isHeavy ? "heavy" : "moderate",
    estimatedSavedUsd: 0,
    localAvailable: input.localAvailable,
    offlineFallback: false,
  };
}

export class RoutingStatsStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "routing-stats.json");
  }

  async get(): Promise<RoutingStats> {
    return readJsonFile<RoutingStats>(this.filePath, {
      localTurns: 0,
      cloudTurns: 0,
      totalSavedUsd: 0,
    });
  }

  async record(decision: HybridRouteDecision): Promise<RoutingStats> {
    const stats = await this.get();
    if (decision.tier === "local") {
      stats.localTurns += 1;
      stats.totalSavedUsd = Number((stats.totalSavedUsd + decision.estimatedSavedUsd).toFixed(4));
    } else {
      stats.cloudTurns += 1;
    }
    stats.lastDecision = { ...decision, ts: Date.now() };
    await writeJsonFile(this.filePath, stats);
    return stats;
  }
}

/* ============================================================================
 * 6. Cross-Chat Search + Knowledge Rollup
 * ============================================================================ */

export interface CrossChatHit {
  sessionId: string;
  sessionTitle: string;
  projectId: string;
  projectName: string;
  role: string;
  snippet: string;
  updatedAt: number;
  score: number;
  /** How many messages in this session matched. One session is one row. */
  matches: number;
}

export interface CrossChatProjectGroup {
  projectId: string;
  projectName: string;
  hitCount: number;
  hits: CrossChatHit[];
}

export interface KnowledgeRollupResult {
  query: string;
  totalHits: number;
  groups: CrossChatProjectGroup[];
  decisions: Array<{
    text: string;
    sessionId: string;
    sessionTitle: string;
    projectId: string;
    projectName: string;
  }>;
  summary: string;
}

export async function searchCrossChatGrouped(
  sessionStore: SessionStore,
  projectStore: ProjectStore,
  query: string,
  options?: { projectId?: string; days?: number; maxHits?: number },
): Promise<KnowledgeRollupResult> {
  const q = query.trim();
  const terms = q
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const sessions = await sessionStore.list();
  const projects = await projectStore.list();
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  const cutoff =
    options?.days && options.days > 0 ? Date.now() - options.days * 86_400_000 : 0;

  const hits: CrossChatHit[] = [];

  for (const s of sessions) {
    if (options?.projectId && (s.projectId || "") !== options.projectId) continue;
    if (cutoff && s.updatedAt < cutoff) continue;
    const msgs = await sessionStore.loadMessages(s.sessionId);
    for (const m of msgs) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const content = String(m.content || "");
      if (!content.trim()) continue;
      const low = content.toLowerCase();
      let score = 0;
      if (q && low.includes(q.toLowerCase())) score += 5;
      for (const t of terms) {
        if (low.includes(t)) score += 2;
      }
      if (score === 0 && terms.length > 0) continue;

      const idx = terms.length > 0 ? Math.max(0, low.indexOf(terms[0]!)) : 0;
      /* Cut on word boundaries: a snippet that opens mid-word ("…ecision: rotate
         auth tokens") reads as corruption rather than as an excerpt. */
      let start = Math.max(0, idx - 70);
      if (start > 0) {
        const sp = content.indexOf(" ", start);
        if (sp !== -1 && sp < idx) start = sp + 1;
      }
      let end = Math.min(content.length, start + 220);
      if (end < content.length) {
        const sp = content.lastIndexOf(" ", end);
        if (sp > start + 80) end = sp;
      }
      const snippet =
        (start > 0 ? "…" : "") +
        content.slice(start, end).replace(/\s+/g, " ").trim() +
        (end < content.length ? "…" : "");

      const pid = s.projectId || "__general__";
      hits.push({
        sessionId: s.sessionId,
        sessionTitle: s.title || s.sessionId,
        projectId: pid,
        projectName: projectMap.get(pid) || "General",
        role: m.role,
        snippet,
        updatedAt: s.updatedAt,
        score,
        matches: 1,
      });
    }
  }

  /* One row per session. A chat where both the question and the answer mention
     the topic is still one conversation, and a single chatty session must not
     consume the cap that every other session also shares. */
  const bestBySession = new Map<string, CrossChatHit>();
  for (const h of hits) {
    const prev = bestBySession.get(h.sessionId);
    if (!prev) { bestBySession.set(h.sessionId, h); continue; }
    const winner = h.score > prev.score ? h : prev;
    bestBySession.set(h.sessionId, { ...winner, matches: prev.matches + 1 });
  }
  const collapsed = Array.from(bestBySession.values()).sort(
    (a, b) => b.score - a.score || b.updatedAt - a.updatedAt,
  );
  const capped = collapsed.slice(0, options?.maxHits ?? 40);

  const byProject = new Map<string, CrossChatProjectGroup>();
  for (const h of capped) {
    let g = byProject.get(h.projectId);
    if (!g) {
      g = { projectId: h.projectId, projectName: h.projectName, hitCount: 0, hits: [] };
      byProject.set(h.projectId, g);
    }
    g.hitCount += 1;
    g.hits.push(h);
  }

  const groups = Array.from(byProject.values()).sort((a, b) => b.hitCount - a.hitCount);

  // Synthesize candidate decisions / takeaways from top matching snippets
  const decisions: KnowledgeRollupResult["decisions"] = [];
  const seenDec = new Set<string>();
  for (const h of capped) {
    const sentences = h.snippet.split(/(?<=[.!?])\s+/);
    const best =
      sentences.find((s) =>
        /\b(decided|choose|chose|use|using|switched|prefer|standardize|architecture|keep|never|always|agreed)\b/i.test(
          s,
        ),
      ) || sentences[0];
    if (!best) continue;
    const clean = best.replace(/^…|…$/g, "").trim();
    if (clean.length < 16) continue;
    const key = clean.toLowerCase();
    if (seenDec.has(key)) continue;
    seenDec.add(key);
    decisions.push({
      text: clean.slice(0, 220),
      sessionId: h.sessionId,
      sessionTitle: h.sessionTitle,
      projectId: h.projectId === "__general__" ? "" : h.projectId,
      projectName: h.projectName,
    });
    if (decisions.length >= 6) break;
  }

  const summary =
    capped.length === 0
      ? `No matching discussions found for "${q}".`
      : `Found ${capped.length} match(es) across ${groups.length} project group(s) for "${q}". Top takeaways:\n` +
        decisions.map((d) => `- [${d.projectName} · ${d.sessionTitle}] ${d.text}`).join("\n");

  return {
    query: q,
    totalHits: capped.length,
    groups,
    decisions,
    summary,
  };
}
