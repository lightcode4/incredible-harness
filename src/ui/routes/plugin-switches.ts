import type { IncomingMessage, ServerResponse } from "node:http";
import { PLUGIN_DEFS, type PluginSwitchStore } from "../../agent/plugin-switches.ts";

/**
 * FR-H06 · plugin switches over HTTP.
 *
 *   GET  /api/plugins/switches            → { defs, state }
 *   POST /api/plugins/switches/:id        → { id, state, switches }
 *
 * `defs` ships with the state so the panel renders one row per plugin from the
 * server's own definition — the rail cannot drift from what the gate honours.
 */

export interface PluginSwitchDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  switches: PluginSwitchStore;
  isLoopback: (req: IncomingMessage) => boolean;
}

export async function handlePluginSwitchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PluginSwitchDeps,
): Promise<boolean> {
  const list = url.pathname === "/api/plugins/switches";
  const one = /^\/api\/plugins\/switches\/([^/]+)$/.exec(url.pathname);
  if (!list && !one) return false;

  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { error: "plugin switches are local-only" });
    return true;
  }

  if (list && req.method === "GET") {
    deps.sendJson(res, 200, { defs: PLUGIN_DEFS, state: await deps.switches.all() });
    return true;
  }

  if (one && req.method === "POST") {
    const id = decodeURIComponent(one[1]!);
    const body = await deps.readJsonBody<{ enabled?: unknown; settings?: unknown }>(req).catch(() => null);
    if (!body) {
      deps.sendJson(res, 400, { error: "body must be a JSON object" });
      return true;
    }
    try {
      const state = await deps.switches.patch(id, body);
      deps.sendJson(res, 200, { ok: true, id, state, switches: await deps.switches.all() });
    } catch (err) {
      deps.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  deps.sendJson(res, 405, { error: "method not allowed" });
  return true;
}
