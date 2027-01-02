import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  applyUninstall,
  formatBytes,
  inventoryModels,
  planUninstall,
} from "../../agent/model-uninstall.ts";

/**
 * FR-D04 · HTTP surface for the uninstall flow.
 *
 * Two calls, deliberately: `POST /api/models/uninstall/preview` lists every file
 * and the space freed, and `POST /api/models/uninstall` performs it. The second
 * one needs the fingerprint the first one returned, so the bytes that get deleted
 * are the bytes that were shown — a confirmation that does not name what it
 * confirms is not a confirmation.
 *
 * Every route here is loopback-only, reads included: this is the filesystem, not
 * a dashboard view.
 */

export interface ModelUninstallRouteDeps {
  /** Managed model directories. Deletion never reaches outside them. */
  modelDirs: () => Promise<string[]>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
}

async function scanAll(dirs: string[]) {
  const perDir = await Promise.all(
    dirs.map(async (dir) => ({ dir, inventory: await inventoryModels(dir) })),
  );
  return perDir.filter((d) => d.inventory.files.length > 0);
}

export async function handleModelUninstallRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ModelUninstallRouteDeps,
): Promise<boolean> {
  const PATHS = new Set([
    "/api/models/uninstall",
    "/api/models/uninstall/preview",
    "/api/models/uninstall/inventory",
  ]);
  if (!PATHS.has(url.pathname)) return false;

  try {
    if (!deps.isLoopback(req)) {
      deps.sendJson(res, 403, { ok: false, error: "Uninstall runs on this machine only" });
      return true;
    }
    if (req.method !== "POST" && req.method !== "GET") {
      deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return true;
    }

    const dirs = await deps.modelDirs();

    if (url.pathname === "/api/models/uninstall/inventory" && req.method === "GET") {
      const scanned = await scanAll(dirs);
      deps.sendJson(res, 200, {
        ok: true,
        dirs,
        inventories: scanned.map((s) => ({
          dir: s.dir,
          totalBytes: s.inventory.totalBytes,
          totalHuman: formatBytes(s.inventory.totalBytes),
          models: s.inventory.models.map((m) => ({
            id: m.id,
            bytes: m.bytes,
            human: formatBytes(m.bytes),
            files: m.files.map((f) => ({ name: f.name, size: f.size, role: f.role })),
            sharedEncoders: m.sharedEncoders.map((p) => p.split(/[\\/]/).pop()),
          })),
          orphans: s.inventory.orphans.map((p) => p.split(/[\\/]/).pop()),
        })),
      });
      return true;
    }

    const body = await deps.readJsonBody<{
      model?: unknown;
      dir?: unknown;
      path?: unknown;
      fingerprint?: unknown;
      confirm?: unknown;
    }>(req);
    let model = typeof body.model === "string" ? body.model.trim() : "";
    const wantedPath = typeof body.path === "string" && body.path ? path.resolve(body.path) : "";

    /* Which directory: the one asked for, else the only one that has this model. */
    const scanned = await scanAll(dirs);
    let candidates = model
      ? scanned.filter((s) => s.inventory.models.some((m) => m.id === model))
      : [];
    if (!model && wantedPath) {
      /* The dashboard knows a file, not this module's grouping. Resolve it here
         rather than re-deriving names in the browser: one source of truth for
         "which model does this file belong to". */
      for (const s of scanned) {
        const owner = s.inventory.models.find((m) => m.files.some((f) => path.resolve(f.path) === wantedPath));
        if (owner) {
          model = owner.id;
          candidates = [{ dir: s.dir, inventory: s.inventory }];
          break;
        }
      }
      if (!model) {
        /* A shared encoder has no model of its own, and deleting it directly
           breaks every model in its folder — including one the user is not
           looking at. Refuse, and say which models depend on it. */
        const shared = scanned
          .flatMap((s) => s.inventory.files)
          .find((f) => f.role === "encoder" && path.resolve(f.path) === wantedPath);
        const insideManaged = dirs.some((d) => wantedPath.startsWith(path.resolve(d) + path.sep));
        if (shared) {
          deps.sendJson(res, 409, {
            ok: false,
            sharedEncoder: true,
            usedBy: shared.usedBy ?? [],
            error: `${path.basename(wantedPath)} is shared by ${(shared.usedBy ?? []).join(", ")} — uninstall a model instead, and it goes with the last one that uses it`,
          });
          return true;
        }
        deps.sendJson(res, 404, {
          ok: false,
          notManaged: !insideManaged,
          error: insideManaged
            ? `${body.path} is not part of a model this app manages`
            : `${body.path} is not part of a managed model — it is not the app's to delete`,
        });
        return true;
      }
    }
    if (!model) {
      deps.sendJson(res, 400, { ok: false, error: "model is required" });
      return true;
    }

    /* `dir` may name the inventory root or the model's own folder (preview
       returns the latter, because that is what the ledger is about), so accept
       both rather than making a caller guess which one this wants. */
    const wantedDir = typeof body.dir === "string" && body.dir ? path.resolve(body.dir) : "";
    const picked = wantedDir
      ? candidates.find(
          (c) =>
            path.resolve(c.dir) === wantedDir ||
            c.inventory.models.some((m) => m.id === model && path.resolve(m.dir) === wantedDir),
        )
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!picked) {
      deps.sendJson(res, 404, {
        ok: false,
        error: candidates.length > 1 ? `${model} exists in more than one directory — pass dir` : `No installed model named ${model}`,
        dirs: candidates.map((c) => c.dir),
      });
      return true;
    }

    if (url.pathname === "/api/models/uninstall/preview") {
      const plan = await planUninstall(picked.dir, model);
      deps.sendJson(res, 200, {
        ok: true,
        dir: picked.dir,
        ...plan,
        deleteHuman: formatBytes(plan.deleteBytes),
        keptHuman: formatBytes(plan.keptBytes),
        files: plan.files.map((f) => ({ ...f, human: formatBytes(f.size) })),
      });
      return true;
    }

    if (req.method !== "POST") {
      deps.sendJson(res, 405, { ok: false, error: "Uninstall needs a POST" });
      return true;
    }
    const result = await applyUninstall(picked.dir, model, {
      confirm: body.confirm === true,
      fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : "",
    });
    const status = result.ok ? 200 : 409;
    deps.sendJson(res, status, { ...result, freedHuman: formatBytes(result.freedBytes) });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.startsWith("No installed model") ? 404 : 400;
    deps.sendJson(res, status, { ok: false, error: message });
    return true;
  }
}
