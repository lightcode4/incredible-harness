import type { IncomingMessage, ServerResponse } from "node:http";
import type { UiPrefsStore } from "../../agent/ui-prefs.ts";

/**
 * FR-U02 · the rail state, over HTTP.
 *
 * GET  /api/ui-prefs  → { prefs: { railCollapsed?: boolean } }
 * POST /api/ui-prefs  → merge a patch, return the stored state
 *
 * Loopback-only, like every other workspace-mutating route: a preference file is
 * small, but it is still the user's machine.
 */

export interface UiPrefsDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  prefs: UiPrefsStore;
  isLoopback: (req: IncomingMessage) => boolean;
}

export async function handleUiPrefsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: UiPrefsDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/ui-prefs") return false;

  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { error: "ui preferences are local-only" });
    return true;
  }

  if (req.method === "GET") {
    deps.sendJson(res, 200, { prefs: await deps.prefs.all() });
    return true;
  }

  if (req.method === "POST") {
    const body = await deps.readJsonBody<Record<string, unknown>>(req).catch(() => null);
    if (!body) {
      deps.sendJson(res, 400, { error: "body must be a JSON object" });
      return true;
    }
    try {
      deps.sendJson(res, 200, { prefs: await deps.prefs.patch(body) });
    } catch (err) {
      deps.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  deps.sendJson(res, 405, { error: "method not allowed" });
  return true;
}
