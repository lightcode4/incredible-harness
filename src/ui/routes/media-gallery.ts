import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { MediaGallery, metadataRow, type GalleryFilter } from "../../agent/media-gallery.ts";

/**
 * FR-F14 · HTTP surface for the media gallery.
 *
 *   GET  /api/media/library?filter=default|hidden|trash|all&tag=…&folder=…
 *   POST /api/media/library/scan            adopt files present in the folder (no cap)
 *   POST /api/media/library/import          restore what ComfyUI saved in its output folder
 *   POST /api/media/library/hide            {id, hidden}
 *   POST /api/media/library/tag             {id, tag} / {id, tags} / {id, tag, remove:true}
 *   POST /api/media/library/folder          {id, folder}
 *   POST /api/media/library/folders/order   {folders}
 *   POST /api/media/library/trash|restore|delete {id}
 *   GET  /api/media/library/location?id=…
 *
 * Every row carries its how-it-was-made metadata and the one-line `metadataRow`
 * the gallery prints under the thumbnail — read from the file, not from a form.
 */

export interface MediaGalleryDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
}

const stores = new Map<string, MediaGallery>();

function storeFor(mediaDir: string): MediaGallery {
  let store = stores.get(mediaDir);
  if (!store) {
    store = new MediaGallery(mediaDir);
    stores.set(mediaDir, store);
  }
  return store;
}

export async function handleMediaGalleryRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: MediaGalleryDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/media/library")) return false;
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the gallery is served to this machine only" });
    return true;
  }
  const mediaDir = path.join(deps.workspaceDir(), ".harness", "media");
  const store = storeFor(mediaDir);

  const row = (entry: ReturnType<MediaGallery["list"]>[number]) => ({
    ...entry,
    metadataRow: metadataRow(entry),
    url: `/api/file-raw?path=${encodeURIComponent(path.join(".harness", "media", entry.file))}`,
    location: path.join(mediaDir, entry.file),
  });

  if (url.pathname === "/api/media/library" && req.method === "GET") {
    const filter = (url.searchParams.get("filter") ?? "default") as GalleryFilter;
    if (!["default", "hidden", "trash", "all"].includes(filter)) {
      deps.sendJson(res, 400, { ok: false, error: `unknown filter ${filter}` });
      return true;
    }
    const items = store.list({
      filter,
      tag: url.searchParams.get("tag") ?? undefined,
      folder: url.searchParams.get("folder") ?? undefined,
    });
    deps.sendJson(res, 200, {
      ok: true,
      filter,
      // Counts for every filter at once, so the tab badges do not need three calls.
      counts: {
        default: store.list({ filter: "default" }).length,
        hidden: store.list({ filter: "hidden" }).length,
        trash: store.list({ filter: "trash" }).length,
        all: store.list({ filter: "all" }).length,
      },
      folders: store.folders(),
      tags: store.tagCounts(),
      items: items.map(row),
    });
    return true;
  }

  if (url.pathname === "/api/media/library/meta" && req.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    const entry = store.get(id);
    if (!entry) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    deps.sendJson(res, 200, { ok: true, item: row(entry), metadataRow: metadataRow(entry) });
    return true;
  }

  if (url.pathname === "/api/media/library/location" && req.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    const entry = store.get(id);
    if (!entry) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    // The path, not a shell command: opening it is the caller's business, which is
    // why this route cannot be used to run anything.
    deps.sendJson(res, 200, { ok: true, path: store.locationOf(id) });
    return true;
  }

  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  type Body = {
    id?: string;
    hidden?: boolean;
    tag?: string;
    tags?: string[];
    remove?: boolean;
    folder?: string;
    folders?: string[];
    dir?: string;
  };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);

  if (url.pathname === "/api/media/library/scan") {
    const result = await store.scan();
    deps.sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (url.pathname === "/api/media/library/import") {
    const dir = String(body.dir ?? "").trim();
    if (!dir) {
      deps.sendJson(res, 400, { ok: false, error: "pass `dir`: the folder ComfyUI saved into, e.g. <ComfyUI>/output" });
      return true;
    }
    const result = await store.importFromOutputs(dir);
    deps.sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (url.pathname === "/api/media/library/hide") {
    const id = String(body.id ?? "");
    if (!store.get(id)) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    const entry = store.hide(id, body.hidden !== false);
    await store.save();
    deps.sendJson(res, 200, { ok: true, item: row(entry) });
    return true;
  }

  if (url.pathname === "/api/media/library/tag") {
    const id = String(body.id ?? "");
    if (!store.get(id)) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    let entry;
    if (Array.isArray(body.tags)) entry = store.setTags(id, body.tags);
    else if (body.tag && body.remove) entry = store.removeTag(id, String(body.tag));
    else if (body.tag) entry = store.addTag(id, String(body.tag));
    else {
      deps.sendJson(res, 400, { ok: false, error: "pass `tag` (to add or remove) or `tags` (to replace)" });
      return true;
    }
    await store.save();
    deps.sendJson(res, 200, { ok: true, item: row(entry), tags: store.tagCounts() });
    return true;
  }

  if (url.pathname === "/api/media/library/folder") {
    const id = String(body.id ?? "");
    if (!store.get(id)) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    const entry = store.setFolder(id, String(body.folder ?? ""));
    await store.save();
    deps.sendJson(res, 200, { ok: true, item: row(entry), folders: store.folders() });
    return true;
  }

  if (url.pathname === "/api/media/library/folders/order") {
    const folders = store.setFolderOrder(Array.isArray(body.folders) ? body.folders.map(String) : []);
    await store.save();
    deps.sendJson(res, 200, { ok: true, folders });
    return true;
  }

  if (url.pathname === "/api/media/library/trash" || url.pathname === "/api/media/library/restore") {
    const id = String(body.id ?? "");
    if (!store.get(id)) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    const entry = url.pathname.endsWith("/trash") ? store.trash(id) : store.restore(id);
    await store.save();
    deps.sendJson(res, 200, { ok: true, item: row(entry) });
    return true;
  }

  if (url.pathname === "/api/media/library/delete") {
    const id = String(body.id ?? "");
    if (!store.get(id)) {
      deps.sendJson(res, 404, { ok: false, error: `no gallery entry ${id}` });
      return true;
    }
    await store.remove(id);
    deps.sendJson(res, 200, { ok: true, deleted: id, counts: { all: store.list({ filter: "all" }).length } });
    return true;
  }

  return false;
}
