import type { IncomingMessage, ServerResponse } from "node:http";
import {
  clearSurfaceState,
  loadSurfaceState,
  putSurfaceState,
  surfaceStateFile,
} from "../../agent/surface-state.ts";

/**
 * FR-A03 · HTTP surface for per-surface UI state.
 *
 * `GET /api/surface-state` is what the dashboard reads once at load to put each
 * view back where it was; `POST /api/surface-state/<id>` merges one surface's
 * report (scroll / fields / chip) and is what `switchView` sends as it leaves a
 * view. Storing it server-side is what makes the state survive a reload, not
 * just a tab switch.
 *
 * Mutations are loopback-only: this is inert UI state, but it is still this
 * machine's dashboard state, and there is no reason for the LAN to write it.
 */

export interface SurfaceStateRouteDeps {
  homeDir?: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
}

export async function handleSurfaceStateRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SurfaceStateRouteDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/surface-state" && !url.pathname.startsWith("/api/surface-state/")) {
    return false;
  }

  try {
    if (req.method === "GET" && url.pathname === "/api/surface-state") {
      const state = await loadSurfaceState(deps.homeDir);
      deps.sendJson(res, 200, { ok: true, ...state, file: surfaceStateFile(deps.homeDir) });
      return true;
    }

    if (req.method !== "POST") {
      deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return true;
    }
    if (!deps.isLoopback(req)) {
      deps.sendJson(res, 403, { ok: false, error: "Surface state can only be changed from this machine" });
      return true;
    }

    if (url.pathname === "/api/surface-state/reset") {
      const state = await clearSurfaceState(deps.homeDir);
      deps.sendJson(res, 200, { ok: true, ...state });
      return true;
    }

    const id = decodeURIComponent(url.pathname.slice("/api/surface-state/".length));
    const body = await deps.readJsonBody<{ scroll?: unknown; fields?: unknown; chip?: unknown }>(req);
    const state = await putSurfaceState(
      id,
      { scroll: body.scroll, fields: body.fields, chip: body.chip },
      deps.homeDir,
    );
    deps.sendJson(res, 200, { ok: true, saved: state.surfaces[id] ?? null, ...state });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.startsWith("Invalid surface id") ? 400 : 500;
    deps.sendJson(res, status, { ok: false, error: message });
    return true;
  }
}
