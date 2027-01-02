import type { IncomingMessage, ServerResponse } from "node:http";
import type { LocalInventorySnapshot } from "../../agent/local-inventory.ts";
import {
  buildBackendPicker,
  pickerActionFor,
  type ProviderLike,
} from "../../agent/model-backends.ts";

/**
 * FR-L08 · HTTP surface for the picker-as-backend-switcher.
 *
 *   GET /api/models/backends        → grouped backends with inline state
 *   GET /api/models/backends/:id    → what clicking that row would do
 *
 * The picker itself renders from this; Start still uses the existing
 * `/api/local-models/start-runtime`, and "Unload all models" still uses
 * `/api/runtime/unload-all`, so there is one launcher and one unloader.
 */

export interface ModelBackendsDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  isLoopback: (req: IncomingMessage) => boolean;
  inventory: () => Promise<LocalInventorySnapshot>;
  providers: () => Promise<ProviderLike[]>;
  currentProvider: () => Promise<string>;
}

export async function handleModelBackendRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ModelBackendsDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/models/backends")) return false;
  if (req.method !== "GET") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the model picker reads this machine only" });
    return true;
  }

  const rest = url.pathname.slice("/api/models/backends".length).replace(/^\/+/, "");
  const [inv, providers] = await Promise.all([deps.inventory(), deps.providers().catch(() => [])]);
  const picker = buildBackendPicker({
    health: inv.health,
    models: inv.models,
    providers,
    currentProvider: await deps.currentProvider(),
  });

  if (!rest) {
    deps.sendJson(res, 200, { ok: true, ...picker });
    return true;
  }

  const action = pickerActionFor(picker, decodeURIComponent(rest));
  if (action.kind === "none" && !action.backend) {
    deps.sendJson(res, 404, { ok: false, error: "no backend called " + rest });
    return true;
  }
  deps.sendJson(res, 200, {
    ok: true,
    kind: action.kind,
    backend: action.backend,
    provider: action.provider ?? null,
  });
  return true;
}
