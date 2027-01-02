import type { IncomingMessage, ServerResponse } from "node:http";
import { buildLaneHelp, LANES, laneById, type LaneHelp } from "../../agent/lane-help.ts";

/**
 * FR-L12 · In-lane platform help.
 *
 *   GET /api/create/lane-help            → every lane, with its live ready state
 *   GET /api/create/lane-help?lane=cutout → the one popover's content
 *
 * Availability is probed with the same detectors the lanes themselves use
 * (`findEditEngine`, `findLaneEngine`), so "Ready" and a 503 can never disagree.
 */

export interface LaneHelpDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  isLoopback: (req: IncomingMessage) => boolean;
  /** Resolve a lane's engine binary; null when absent. */
  resolveEngine: (laneId: string) => Promise<string | null>;
  platform?: string;
}

export async function handleLaneHelpRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: LaneHelpDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/create/lane-help") return false;
  if (req.method !== "GET") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "lane help reads engines on this machine only" });
    return true;
  }
  const platform = deps.platform || process.platform;
  const wanted = (url.searchParams.get("lane") || "").trim();

  const helpFor = async (id: string): Promise<LaneHelp | null> => {
    const lane = laneById(id);
    if (!lane) return null;
    const enginePath = lane.engine.kind === "builtin" ? null : await deps.resolveEngine(lane.id).catch(() => null);
    const envOverride = lane.engine.envVar ? String(process.env[lane.engine.envVar] || "").trim() : "";
    return buildLaneHelp(lane, { enginePath, platform, envOverride });
  };

  if (wanted) {
    const help = await helpFor(wanted);
    if (!help) {
      deps.sendJson(res, 404, { ok: false, error: "no lane called " + wanted, lanes: LANES.map((l) => l.id) });
      return true;
    }
    deps.sendJson(res, 200, { ok: true, platform, lane: help });
    return true;
  }

  const lanes = await Promise.all(LANES.map((l) => helpFor(l.id)));
  deps.sendJson(res, 200, { ok: true, platform, lanes: lanes.filter(Boolean) });
  return true;
}
