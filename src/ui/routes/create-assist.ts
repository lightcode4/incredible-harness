import type { IncomingMessage, ServerResponse } from "node:http";
import { assistPrompt, ASSIST_SLOTS, REFERENCE_ENTRY, slotsForLane, validateReferences, type CreateLane } from "../../agent/prompt-assist.ts";

/**
 * FR-L11 · Prompt assistant and the reference entry point.
 *
 *   GET  /api/create/prompt-assist            → the slots, the entry point, the contract
 *   POST /api/create/prompt-assist { prompt, lane } → the rewrite
 *   POST /api/create/references { files:[{name,type,size}] } → what will be attached
 *
 * The rewrite is deterministic and returns the user's own words untouched plus the
 * slots that were empty, because "the model rewrote it" is not something this route
 * can promise and this route does not claim it.
 */

const LANES: CreateLane[] = ["cutout", "enhance", "extend", "scene", "sound", "threeD", "character", "video"];

export interface CreateAssistDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
}

export async function handleCreateAssistRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: CreateAssistDeps,
): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/api/create/prompt-assist" && p !== "/api/create/references") return false;
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the prompt assistant runs locally" });
    return true;
  }

  if (p === "/api/create/references") {
    if (req.method !== "POST") {
      deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
      return true;
    }
    const body = await deps.readJsonBody<{ files?: Array<{ name?: string; type?: string; size?: number }> }>(req);
    const files = Array.isArray(body?.files) ? body.files : [];
    deps.sendJson(res, 200, { ok: true, entry: REFERENCE_ENTRY, report: validateReferences(files) });
    return true;
  }

  if (req.method === "GET") {
    deps.sendJson(res, 200, {
      ok: true,
      slots: ASSIST_SLOTS,
      byLane: Object.fromEntries(LANES.map((l) => [l, slotsForLane(l).map((s) => s.id)])),
      reference: REFERENCE_ENTRY,
      mode: "deterministic editor",
      note: "The assistant keeps your sentence and adds only the slots this lane needs and you left empty.",
    });
    return true;
  }
  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  const body = await deps.readJsonBody<{ prompt?: unknown; lane?: unknown }>(req);
  const prompt = typeof body?.prompt === "string" ? body.prompt : "";
  const laneRaw = typeof body?.lane === "string" ? body.lane : "scene";
  const lane = (LANES.includes(laneRaw as CreateLane) ? laneRaw : "scene") as CreateLane;
  deps.sendJson(res, 200, { ok: true, lane, result: assistPrompt(prompt, lane), reference: REFERENCE_ENTRY });
  return true;
}
