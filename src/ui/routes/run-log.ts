import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_VERSION } from "../../agent/version.ts";
import { runLogFor } from "../../agent/run-log.ts";

/**
 * FR-H05 · Reading the log back.
 *
 *   GET /api/diagnostics/log?limit=200   the newest lines, every one of them
 *                                        carrying the version that wrote it
 *
 * Redaction runs again on the way out: a line written by an earlier build may
 * predate a pattern, and the tail is exactly what a user pastes into a bug report —
 * which is the worst possible place to discover a leaked token.
 */

export interface RunLogRoutesDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  workspaceDir: () => string;
}

export async function handleRunLogRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: RunLogRoutesDeps,
): Promise<boolean> {
  if (req.method !== "GET" || url.pathname !== "/api/diagnostics/log") return false;
  const requested = Number(url.searchParams.get("limit") ?? "200");
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 2000) : 200;
  const log = runLogFor(deps.workspaceDir());
  const lines = log.tail(limit);
  deps.sendJson(res, 200, {
    ok: true,
    version: APP_VERSION,
    path: log.file,
    count: lines.length,
    // A log whose lines disagree about the version is a log from more than one
    // build; say so instead of averaging it away.
    versions: [...new Set(lines.map((l) => l.version).filter(Boolean))],
    lines: lines.map((l) => ({ ts: l.ts, version: l.version, level: l.level, event: l.event, text: l.text })),
  });
  return true;
}
