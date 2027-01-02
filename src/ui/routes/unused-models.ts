import type { IncomingMessage, ServerResponse } from "node:http";
import { collectModelReferences, scanUnusedModels } from "../../agent/unused-models.ts";
import { formatBytes } from "../../agent/model-uninstall.ts";

/**
 * FR-L10 · HTTP surface for the unused-model sweep.
 *
 *   GET /api/settings/unused-models → { unused: [...], kept: [...], unusedBytes }
 *
 * Removal deliberately has no route here: the button calls D04's own
 * `/api/models/uninstall/preview` and `/api/models/uninstall`, so there is one
 * delete path with one fingerprint check, not a second looser one.
 */

export interface UnusedModelsDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
  modelDirs: () => Promise<string[]>;
  sessionsDir?: () => string;
  globalSessionsDir?: () => string;
}

export async function handleUnusedModelRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: UnusedModelsDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/settings/unused-models") return false;
  if (req.method !== "GET") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the model sweep runs on this machine only" });
    return true;
  }

  const ws = deps.workspaceDir();
  const [references, dirs] = await Promise.all([
    collectModelReferences({
      workspaceDir: ws,
      sessionsDir: deps.sessionsDir?.(),
      globalSessionsDir: deps.globalSessionsDir?.(),
    }),
    deps.modelDirs(),
  ]);
  const scan = await scanUnusedModels({ modelDirs: dirs, references });

  deps.sendJson(res, 200, {
    ok: true,
    dirs: scan.dirs,
    unused: scan.unused.map((m) => ({ ...m, human: formatBytes(m.bytes), freeHuman: formatBytes(m.freeBytes) })),
    kept: scan.kept.map((m) => ({ ...m, human: formatBytes(m.bytes) })),
    unusedBytes: scan.unusedBytes,
    unusedHuman: formatBytes(scan.unusedBytes),
    references: scan.references,
  });
  return true;
}
