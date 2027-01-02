import type { IncomingMessage, ServerResponse } from "node:http";
import {
  listSourceCatalog,
  planSourceDownload,
  parseSourceInput,
  type SourceCatalog,
  type SourceKind,
} from "../../agent/model-sources.ts";

/**
 * FR-D03 · HTTP surface for sources and revisions.
 *
 * `catalog` lists versions and their files; `plan` returns the URL that would be
 * fetched for the chosen version + file. Planning is read-only — it never starts a
 * download — so the panel can show "this is exactly what you would get" before
 * gigabytes move.
 */

export interface SourceRouteDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  /** Injectable for tests so the suite never touches the real APIs. */
  fetchImpl?: typeof fetch;
  civitaiHost?: string;
  hfHost?: string;
  token?: { civitai?: string; hf?: string };
}

const PATHS = new Set(["/api/models/sources/catalog", "/api/models/sources/plan"]);

export async function handleSourceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SourceRouteDeps,
): Promise<boolean> {
  if (!PATHS.has(url.pathname)) return false;
  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  if (url.pathname === "/api/models/sources/catalog") {
    type Body = { source?: SourceKind; id?: string; input?: string; versionId?: string; token?: string };
    const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);
    try {
      const parsed = body.id && body.source ? { source: body.source, id: body.id } : parseSourceInput(String(body.input ?? body.id ?? ""));
      const catalog = await listSourceCatalog(
        { source: parsed.source, id: parsed.id, versionId: body.versionId },
        {
          fetchImpl: deps.fetchImpl,
          civitaiHost: deps.civitaiHost,
          hfHost: deps.hfHost,
          token: body.token || (parsed.source === "civitai" ? deps.token?.civitai : deps.token?.hf),
        },
      );
      deps.sendJson(res, 200, { ok: true, catalog: summarize(catalog) });
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err);
      const needsKey = /API key/i.test(message);
      // 428 means "a key would fix this"; anything else is a bad request, not an
      // upstream failure — the catalog is only 502 when a source actually answered badly.
      deps.sendJson(res, needsKey ? 428 : 400, { ok: false, error: message, needsKey });
    }
    return true;
  }

  // plan
  type PlanBody = {
    source?: SourceKind;
    id?: string;
    input?: string;
    versionId?: string;
    file?: string;
    token?: string;
  };
  const body = await deps.readJsonBody<PlanBody>(req).catch(() => ({}) as PlanBody);
  try {
    const parsed = body.id && body.source ? { source: body.source, id: body.id } : parseSourceInput(String(body.input ?? body.id ?? ""));
    const catalog = await listSourceCatalog(
      { source: parsed.source, id: parsed.id, versionId: body.versionId },
      {
        fetchImpl: deps.fetchImpl,
        civitaiHost: deps.civitaiHost,
        hfHost: deps.hfHost,
        token: body.token || (parsed.source === "civitai" ? deps.token?.civitai : deps.token?.hf),
      },
    );
    const plan = planSourceDownload(catalog, { versionId: body.versionId, file: body.file });
    deps.sendJson(res, 200, { ok: true, plan, catalog: summarize(catalog) });
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err);
    const needsKey = /API key/i.test(message);
    deps.sendJson(res, needsKey ? 428 : 400, { ok: false, error: message, needsKey });
  }
  return true;
}

/** Trims a catalog to what the panel draws; file URLs stay so the pick is visible. */
function summarize(catalog: SourceCatalog): Record<string, unknown> {
  return {
    source: catalog.source,
    id: catalog.id,
    name: catalog.name,
    description: catalog.description,
    notes: catalog.notes,
    versions: catalog.versions.map((v) => ({
      id: v.id,
      name: v.name,
      baseModel: v.baseModel,
      newest: v.newest,
      publishedAt: v.publishedAt,
      files: v.files.map((f) => ({
        id: f.id,
        name: f.name,
        sizeBytes: f.sizeBytes,
        precision: f.precision,
        primary: f.primary,
        url: f.url,
        sha256: f.sha256,
      })),
    })),
  };
}
