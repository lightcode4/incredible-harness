/**
 * FR-L09 · Explorer rail.
 *
 * The Code surface shows a folder tree, and the folders that are usually noise —
 * node_modules, .git, target, dist — are collapsed into one "hidden" group with a
 * count instead of being interleaved with the files someone actually opened. That
 * group can be shown or hidden in place, every entry carries its full path on
 * hover, the rail refreshes on demand, and while a run is in flight the tree is
 * locked: a file list that changes under a running agent is a way to read the
 * wrong file.
 */

import path from "node:path";

export const HIDDEN_DIR_NAMES = ["node_modules", ".git", "target", "dist", ".venv", "__pycache__", ".next", "build", "vendor"];

export interface ExplorerEntry {
  /** Workspace-relative path, forward slashes. */
  path: string;
  /** Full path for the hover tooltip. */
  fullPath: string;
  /** Immediate parent, "" at the root. */
  dir: string;
  hidden: boolean;
  /** Why it is hidden, e.g. "node_modules". */
  hiddenReason?: string;
}

export interface ExplorerGroup {
  dir: string;
  entries: ExplorerEntry[];
}

export interface ExplorerTree {
  groups: ExplorerGroup[];
  hidden: { count: number; dirs: string[]; entries: ExplorerEntry[] };
  total: number;
  visibleCount: number;
  locked: boolean;
  lockReason: string;
  refreshedAt: number;
}

export interface ExplorerLockState {
  locked: boolean;
  reason: string;
}

/** A run in flight locks the tree; so does an approval waiting on the user. */
export function explorerLock(input: {
  runsInFlight: number;
  awaitingApproval?: number;
}): ExplorerLockState {
  if (input.runsInFlight > 0) {
    return {
      locked: true,
      reason:
        input.runsInFlight === 1
          ? "Locked while 1 run is in flight — the tree will refresh when it finishes."
          : `Locked while ${input.runsInFlight} runs are in flight — the tree will refresh when they finish.`,
    };
  }
  if ((input.awaitingApproval ?? 0) > 0) {
    return { locked: true, reason: "Locked while an approval is waiting — the run is paused, not finished." };
  }
  return { locked: false, reason: "" };
}

function hiddenReasonFor(relPath: string): string | undefined {
  const parts = relPath.split("/");
  for (const part of parts) {
    if (HIDDEN_DIR_NAMES.includes(part)) return part;
  }
  return undefined;
}

/**
 * Build the tree from workspace-relative file paths.
 *
 * Only the first path segment of the parent is grouped, so the rail stays
 * shallow: a thousand files inside `src/` are one `src/` group, not a thousand
 * rows of nesting.
 */
export function buildExplorerTree(
  relPaths: string[],
  opts: { workspaceDir: string; lock?: ExplorerLockState; now?: number },
): ExplorerTree {
  const seen = new Set<string>();
  const entries: ExplorerEntry[] = [];
  for (const raw of relPaths) {
    const rel = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const reason = hiddenReasonFor(rel);
    entries.push({
      path: rel,
      fullPath: path.join(opts.workspaceDir, rel),
      dir,
      hidden: Boolean(reason),
      ...(reason ? { hiddenReason: reason } : {}),
    });
  }
  const visible = entries.filter((e) => !e.hidden).sort((a, b) => a.path.localeCompare(b.path));
  const hiddenEntries = entries.filter((e) => e.hidden).sort((a, b) => a.path.localeCompare(b.path));
  const byDir = new Map<string, ExplorerEntry[]>();
  for (const entry of visible) {
    const key = entry.dir;
    const list = byDir.get(key) ?? [];
    list.push(entry);
    byDir.set(key, list);
  }
  const groups = [...byDir.entries()]
    .sort((a, b) => (a[0] === "" ? -1 : b[0] === "" ? 1 : a[0].localeCompare(b[0])))
    .map(([dir, list]) => ({ dir, entries: list }));
  const hiddenDirs = [...new Set(hiddenEntries.map((e) => e.hiddenReason ?? ""))].filter(Boolean).sort();
  return {
    groups,
    hidden: { count: hiddenEntries.length, dirs: hiddenDirs, entries: hiddenEntries },
    total: entries.length,
    visibleCount: visible.length,
    locked: opts.lock?.locked ?? false,
    lockReason: opts.lock?.reason ?? "",
    refreshedAt: opts.now ?? Date.now(),
  };
}

/** The rail header line: counts, and the lock when there is one. */
export function explorerSummary(tree: ExplorerTree): string {
  const parts = [`${tree.visibleCount} files`, `${tree.hidden.count} hidden across ${tree.hidden.dirs.length} dirs`];
  if (tree.locked) parts.push("locked");
  return parts.join(" · ");
}
