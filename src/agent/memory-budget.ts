/**
 * FR-L03 · Memory budget is arithmetic, not vibes.
 *
 * The card has to state a live number ("32K ctx, up to 15 memories and 1,000
 * tokens per request"), let the user pin both ceilings, and keep each individual
 * memory short enough to read. Blank means auto, and auto is capped at half the
 * context — a budget that can eat the whole window is not a budget.
 *
 * The cut is at a sentence boundary. A memory chopped mid-clause reads as a
 * different claim than the one that was saved, so `capMemoryText` backs up to the
 * last sentence end that still fits and reports that it did. When it truncates,
 * the prompt says so, because a model that believes it has the whole memory will
 * answer as if it does.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const MEMORY_CHAR_CAP = 3000;
export const DEFAULT_MAX_MEMORIES = 15;
export const AUTO_TOKEN_CEILING_RATIO = 0.5;

export interface MemoryBudget {
  /** Blank/undefined = auto. */
  maxMemories?: number;
  /** Blank/undefined = auto, capped at half the context window. */
  maxTokens?: number;
}

export interface BudgetReport {
  contextWindow: number;
  auto: { maxMemories: number; maxTokens: number };
  effective: { maxMemories: number; maxTokens: number };
  pinned: { maxMemories: boolean; maxTokens: boolean };
  /** The sentence the card prints. */
  line: string;
  note: string;
  charCap: number;
}

function halfContextTokens(contextWindow: number): number {
  return Math.max(256, Math.floor((contextWindow * AUTO_TOKEN_CEILING_RATIO) / 256) * 256);
}

/** Auto memory count scales with the window but never exceeds what a human reads. */
function autoMemoryCount(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return DEFAULT_MAX_MEMORIES;
  const byWindow = Math.floor(contextWindow / 2048);
  return Math.max(5, Math.min(DEFAULT_MAX_MEMORIES, byWindow || DEFAULT_MAX_MEMORIES));
}

export function approxTokens(text: string): number {
  // Deliberately crude and labelled as such wherever it is shown: 3.6 chars per
  // token, the same estimate the context chip uses for provider-agnostic counts.
  return Math.ceil(text.length / 3.6);
}

export function budgetReport(contextWindow: number, budget: MemoryBudget = {}): BudgetReport {
  const ctx = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 8192;
  const autoTokens = halfContextTokens(ctx);
  const autoCount = autoMemoryCount(ctx);
  const pinnedMemories = typeof budget.maxMemories === "number" && Number.isFinite(budget.maxMemories);
  const pinnedTokens = typeof budget.maxTokens === "number" && Number.isFinite(budget.maxTokens);
  // A pinned value is still capped: half the window for tokens, 15 for count.
  const maxTokens = pinnedTokens ? Math.min(Math.max(64, Math.floor(budget.maxTokens!)), autoTokens) : autoTokens;
  const maxMemories = pinnedMemories ? Math.min(Math.max(1, Math.floor(budget.maxMemories!)), DEFAULT_MAX_MEMORIES) : autoCount;
  const ctxLabel = ctx % 1024 === 0 ? `${ctx / 1024}K` : String(ctx);
  const line = `${ctxLabel} ctx, up to ${maxMemories} ${maxMemories === 1 ? "memory" : "memories"} and ${maxTokens.toLocaleString("en-US")} tokens per request`;
  const notes: string[] = [];
  if (pinnedTokens && Math.floor(budget.maxTokens!) > autoTokens) {
    notes.push(`Pinned ${Math.floor(budget.maxTokens!).toLocaleString("en-US")} tokens, capped at half the window (${autoTokens.toLocaleString("en-US")}).`);
  }
  if (pinnedMemories && Math.floor(budget.maxMemories!) > DEFAULT_MAX_MEMORIES) {
    notes.push(`Pinned ${Math.floor(budget.maxMemories!)} memories, capped at ${DEFAULT_MAX_MEMORIES}.`);
  }
  if (!pinnedTokens) notes.push("Tokens are auto: half the context window.");
  if (!pinnedMemories) notes.push("Count is auto: 15, fewer on a small window.");
  return {
    contextWindow: ctx,
    auto: { maxMemories: autoCount, maxTokens: autoTokens },
    effective: { maxMemories, maxTokens },
    pinned: { maxMemories: pinnedMemories, maxTokens: pinnedTokens },
    line,
    note: notes.join(" "),
    charCap: MEMORY_CHAR_CAP,
  };
}

export interface CappedText {
  text: string;
  truncated: boolean;
  /** True when the cut landed on a sentence end rather than the hard cap. */
  atSentenceEnd: boolean;
  originalChars: number;
}

/**
 * Cap one memory's value at 3,000 characters on a sentence boundary.
 *
 * The search for a boundary walks back from the cap over the last 40% of the
 * allowed text: further than that and the memory would be mostly gone, which is
 * worse than a clean hard cut with an explicit ellipsis.
 */
export function capMemoryText(value: string, cap = MEMORY_CHAR_CAP): CappedText {
  if (value.length <= cap) return { text: value, truncated: false, atSentenceEnd: false, originalChars: value.length };
  const window = value.slice(0, cap);
  const floor = Math.floor(cap * 0.6);
  const boundary = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? "),
    window.lastIndexOf(".\n"),
    window.lastIndexOf("\n\n"),
  );
  if (boundary >= floor) {
    const text = window.slice(0, boundary + 1).trimEnd();
    return { text, truncated: true, atSentenceEnd: true, originalChars: value.length };
  }
  return { text: window.trimEnd() + "…", truncated: true, atSentenceEnd: false, originalChars: value.length };
}

/**
 * What the prompt says when a cut happened. Silent truncation is the thing this
 * exists to prevent, so silence is not an option here.
 */
export function declaredCutLine(capped: Array<{ key: string; truncated: boolean; atSentenceEnd: boolean; originalChars: number }>): string {
  const cut = capped.filter((c) => c.truncated);
  if (!cut.length) return "";
  const names = cut.map((c) => `"${c.key}" (${c.originalChars} chars, cut${c.atSentenceEnd ? " at a sentence end" : ""})`);
  return (
    `Memory budget: ${cut.length} ${cut.length === 1 ? "memory was" : "memories were"} trimmed to ${MEMORY_CHAR_CAP} characters before this request — ` +
    names.join(", ") +
    ". Ask for the full text if the tail matters."
  );
}

export interface MemoryBudgetPlan {
  report: BudgetReport;
  /** In budget order (oldest first), already capped. */
  taken: Array<{ key: string; text: string; tokens: number; truncated: boolean; atSentenceEnd: boolean; originalChars: number }>;
  dropped: Array<{ key: string; reason: "over count" | "over tokens" | "empty after cut" }>;
  tokensUsed: number;
  charCap: number;
  cutLine: string;
}

/**
 * Decide which memories fit. Newest wins when the budget is tight: a fact saved
 * five minutes ago is more likely to matter than one from last week, and the count
 * cap keeps the tail rather than the head for the same reason.
 */
export function planMemoryBudget(
  items: Array<{ key: string; value: string }>,
  report: BudgetReport,
): MemoryBudgetPlan {
  const dropped: MemoryBudgetPlan["dropped"] = [];
  const cappedRows = items.map((i) => ({ key: i.key, ...capMemoryText(i.value, report.charCap) }));
  // Keep the newest N that the count allows.
  const keepFromEnd = cappedRows.slice(-report.effective.maxMemories);
  for (const row of cappedRows.slice(0, Math.max(0, cappedRows.length - keepFromEnd.length))) {
    dropped.push({ key: row.key, reason: "over count" });
  }
  const taken: MemoryBudgetPlan["taken"] = [];
  let tokensUsed = 0;
  for (const row of keepFromEnd) {
    if (!row.text.trim()) {
      dropped.push({ key: row.key, reason: "empty after cut" });
      continue;
    }
    const tokens = approxTokens(`${row.key}: ${row.text}`);
    if (tokensUsed + tokens > report.effective.maxTokens) {
      dropped.push({ key: row.key, reason: "over tokens" });
      continue;
    }
    tokensUsed += tokens;
    taken.push({
      key: row.key,
      text: row.text,
      tokens,
      truncated: row.truncated,
      atSentenceEnd: row.atSentenceEnd,
      originalChars: row.originalChars,
    });
  }
  return {
    report,
    taken,
    dropped,
    tokensUsed,
    charCap: report.charCap,
    cutLine: declaredCutLine(taken),
  };
}

export function memoryBudgetPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "memory-budget.json");
}

export class MemoryBudgetStore {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  path(): string {
    return memoryBudgetPath(this.workspaceDir);
  }

  async get(): Promise<MemoryBudget> {
    try {
      const raw = JSON.parse(await readFile(this.path(), "utf8")) as MemoryBudget;
      const out: MemoryBudget = {};
      if (typeof raw?.maxMemories === "number" && Number.isFinite(raw.maxMemories)) out.maxMemories = raw.maxMemories;
      if (typeof raw?.maxTokens === "number" && Number.isFinite(raw.maxTokens)) out.maxTokens = raw.maxTokens;
      return out;
    } catch {
      return {};
    }
  }

  /** `null` clears a pin back to auto; `undefined` leaves it alone. */
  async patch(patch: MemoryBudget): Promise<MemoryBudget> {
    const current = await this.get();
    const next: MemoryBudget = { ...current };
    if (patch.maxMemories !== undefined) {
      if (patch.maxMemories === null) delete next.maxMemories;
      else {
        if (typeof patch.maxMemories !== "number" || !Number.isFinite(patch.maxMemories) || patch.maxMemories < 1) {
          throw new Error("maxMemories must be a positive number or null");
        }
        next.maxMemories = Math.floor(patch.maxMemories);
      }
    }
    if (patch.maxTokens !== undefined) {
      if (patch.maxTokens === null) delete next.maxTokens;
      else {
        if (typeof patch.maxTokens !== "number" || !Number.isFinite(patch.maxTokens) || patch.maxTokens < 64) {
          throw new Error("maxTokens must be at least 64, or null for auto");
        }
        next.maxTokens = Math.floor(patch.maxTokens);
      }
    }
    const file = this.path();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await rename(tmp, file);
    return next;
  }
}
