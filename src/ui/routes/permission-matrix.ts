import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildMatrixRules,
  classifyTool,
  DEFAULT_MATRIX,
  MATRIX_CATEGORIES,
  MATRIX_LEVELS,
  MATRIX_ROWS,
  PermissionMatrixStore,
  validateMatrix,
} from "../../agent/permission-matrix.ts";

/**
 * FR-L06 · The permission matrix over HTTP.
 *
 *   GET  /api/settings/permission-matrix  → the eight rows, their levels, the bypass
 *   POST /api/settings/permission-matrix  → { bypassApprovals?, levels? }
 *
 * The response carries the rules the setting produces and a probe of what a few
 * real tool names resolve to, so the card can show that "Filesystem: Blocked" still
 * lets a read inside the working folder through — the one interaction that is easy
 * to get wrong and impossible to see from eight dropdowns.
 */

export interface PermissionMatrixDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
}

const PROBE_TOOLS = ["read_file", "write_file", "run_shell", "web_search", "generate_image", "mcp__github__search"];

export async function handlePermissionMatrixRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PermissionMatrixDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/settings/permission-matrix") return false;
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the permission matrix is local to this machine" });
    return true;
  }
  const ws = deps.workspaceDir();
  const store = new PermissionMatrixStore(ws);

  if (req.method === "POST") {
    const body = await deps.readJsonBody<Record<string, unknown>>(req);
    try {
      validateMatrix(body);
    } catch (err) {
      deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      return true;
    }
    // A row is set one at a time by the card, so a POST is a patch: only the keys
    // actually sent move, and the rest keep the value the user already chose.
    const current = await store.get();
    const rawLevels = (body?.levels && typeof body.levels === "object" ? body.levels : {}) as Record<string, unknown>;
    const merged = {
      bypassApprovals: body?.bypassApprovals === undefined ? current.bypassApprovals : body.bypassApprovals === true,
      levels: { ...current.levels },
    };
    for (const [category, level] of Object.entries(rawLevels)) {
      merged.levels[category as keyof typeof merged.levels] = level as (typeof merged.levels)[keyof typeof merged.levels];
    }
    await store.set(merged);
  }

  const matrix = await store.get();
  const { rules, summary } = buildMatrixRules(matrix, { workspaceDir: ws });
  deps.sendJson(res, 200, {
    ok: true,
    matrix,
    rows: MATRIX_ROWS,
    levels: MATRIX_LEVELS,
    categories: MATRIX_CATEGORIES,
    bypassApprovals: matrix.bypassApprovals,
    defaults: DEFAULT_MATRIX,
    summary,
    ruleCount: rules.length,
    // Reading inside the working folder is the documented exception; the card
    // states it rather than leaving the user to discover it.
    exemption: "A read inside this chat's working folder never asks, whatever the matrix says.",
    probe: PROBE_TOOLS.map((tool) => ({ tool, category: classifyTool(tool) })),
  });
  return true;
}
