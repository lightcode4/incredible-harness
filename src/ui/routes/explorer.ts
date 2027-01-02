import type { IncomingMessage, ServerResponse } from "node:http";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { buildExplorerTree, explorerLock, explorerSummary, HIDDEN_DIR_NAMES, type ExplorerTree } from "../../agent/explorer-rail.ts";

/**
 * The rail needs the paths the library walk deliberately hides.
 *
 * `listWorkspaceFiles` skips `node_modules`, `.git` and friends so a knowledge index
 * never ingests them. The rail's whole point is to report those folders *as* a counted
 * hidden group, so it has to see them: this walk descends normally outside a hidden
 * folder and only one level inside one, which keeps the count honest without paying
 * for a full `node_modules` traversal.
 */
const MAX_RAIL_ENTRIES = 600;
const MAX_DEPTH = 4;

export async function listExplorerFiles(workspaceDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number, insideHidden: boolean): Promise<void> {
    if (results.length >= MAX_RAIL_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_RAIL_ENTRIES) return;
      const full = path.join(dir, entry.name);
      const rel = path.relative(workspaceDir, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        const hidden = insideHidden || HIDDEN_DIR_NAMES.includes(entry.name);
        if (!hidden && depth >= MAX_DEPTH) continue;
        // Inside a hidden folder one level is enough to report it with a count.
        if (insideHidden) {
          for (const child of await readdir(full, { withFileTypes: true }).catch(() => [])) {
            if (results.length >= MAX_RAIL_ENTRIES) return;
            if (child.isDirectory()) continue;
            results.push(path.relative(workspaceDir, path.join(full, child.name)).split(path.sep).join("/"));
          }
          continue;
        }
        await walk(full, depth + 1, hidden);
      } else {
        results.push(rel);
      }
    }
  }
  await walk(workspaceDir, 0, false);
  return results;
}

/** Last walked tree per workspace; a locked rail serves this instead of re-walking. */
const cache = new Map<string, ExplorerTree>();

/**
 * FR-L09 · The explorer rail's HTTP surface.
 *
 *   GET /api/explorer?refresh=1
 *
 * One read returns the grouped tree, the hidden group with its count, and the lock
 * state derived from runs actually in flight — so "locked while a run is in flight"
 * is the same fact the rest of the server uses, not a UI guess.
 */

export interface ExplorerDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
  listFiles?: (workspaceDir: string) => Promise<string[]>;
  /** Runs currently executing, and approvals waiting on the user. */
  activity: () => { runsInFlight: number; awaitingApproval: number };
}

export async function handleExplorerRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ExplorerDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/explorer") return false;
  if (req.method !== "GET") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the explorer reads this machine's workspace" });
    return true;
  }
  const ws = deps.workspaceDir();
  const lock = explorerLock(deps.activity());
  // A locked rail serves the tree it already walked: re-walking mid-run is exactly
  // what the lock exists to prevent, so `refresh=1` cannot sneak past it.
  let tree = cache.get(ws);
  if (!tree || (!lock.locked && url.searchParams.get("refresh") !== "0")) {
    const files = await (deps.listFiles ? deps.listFiles(ws) : listExplorerFiles(ws)).catch(() => [] as string[]);
    tree = buildExplorerTree(files, { workspaceDir: ws, lock });
    cache.set(ws, tree);
  } else {
    tree = { ...tree, locked: lock.locked, lockReason: lock.reason };
  }
  deps.sendJson(res, 200, {
    ok: true,
    workspace: ws,
    summary: explorerSummary(tree),
    hiddenDirs: HIDDEN_DIR_NAMES,
    tree,
  });
  return true;
}
