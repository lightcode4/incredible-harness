import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isSmallModel,
  parseParamsBillions,
  planSmallModelMode,
  SmallModelStore,
  SMALL_MODEL_CORE_TOOLS,
  SMALL_MODEL_MAX_BILLIONS,
  SMALL_MODEL_MIN_BILLIONS,
} from "../../agent/small-model.ts";

/**
 * FR-L07 · HTTP surface for Small-Model Mode, shown next to the context chip.
 *
 *   GET  /api/settings/small-model → { enabled, applies, model, keep, defer, reason }
 *   POST /api/settings/small-model { enabled } → the same report, after persisting
 *
 * The report is computed from the model this workspace is configured to run, so the
 * chip can say "does not apply to this model" before the user turns it on and
 * wonders why nothing changed.
 */

export interface SmallModelDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
  /** Model id the workspace is configured to run, and the tools it would expose. */
  currentModel: () => Promise<{ model: string; toolNames: string[] }>;
}

export async function handleSmallModelRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SmallModelDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/settings/small-model") return false;
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "this switch is local to this machine" });
    return true;
  }

  const store = new SmallModelStore(deps.workspaceDir());

  if (req.method === "POST") {
    const body = await deps.readJsonBody<{ enabled?: unknown }>(req);
    if (typeof body?.enabled !== "boolean") {
      deps.sendJson(res, 400, { ok: false, error: "enabled must be true or false" });
      return true;
    }
    await store.setEnabled(body.enabled);
  }

  const enabled = await store.enabled();
  let current: { model: string; toolNames: string[] };
  try {
    current = await deps.currentModel();
  } catch {
    current = { model: "", toolNames: [] };
  }
  const plan = planSmallModelMode({
    enabled,
    modelId: current.model,
    toolNames: current.toolNames ?? [],
  });

  deps.sendJson(res, 200, {
    ok: true,
    enabled,
    applies: plan.applies,
    model: plan.model,
    paramsBillions: plan.paramsBillions,
    isSmall: isSmallModel(current.model),
    keep: plan.keep,
    deferCount: plan.defer.length,
    defer: plan.defer.slice(0, 40),
    core: SMALL_MODEL_CORE_TOOLS,
    range: { min: SMALL_MODEL_MIN_BILLIONS, max: SMALL_MODEL_MAX_BILLIONS },
    reason: plan.reason || (plan.paramsBillions === null ? "no parameter count in the model id" : ""),
    // The chip's own one-liner: on and applicable, on but inert, or off.
    chipLabel: !enabled
      ? "Lean off"
      : plan.applies
        ? "Lean on · " + plan.paramsBillions + "B"
        : "Lean n/a",
    parsed: parseParamsBillions(current.model),
  });
  return true;
}
