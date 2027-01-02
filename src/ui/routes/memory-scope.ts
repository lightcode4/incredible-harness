import type { IncomingMessage, ServerResponse } from "node:http";
import {
  filterMemoriesForRequest,
  embeddableMemories,
  memoryJsonExport,
  memoryMarkdownExport,
  MemoryScopeStore,
  type MemoryStore,
} from "../../agent/index.ts";

/**
 * FR-L05 · HTTP surface for memory scoping and sensitivity.
 *
 *   GET  /api/memory/scope?conversationId=…   → this conversation's switch + project
 *   POST /api/memory/scope  { conversationId, sendMemories?, projectId? }
 *   GET  /api/memory/export?format=md|json    → the two exports that diverge
 *   POST /api/memory/flags  { key, sensitive?, projectId? } → flag one memory
 *
 * Everything here reports what would actually be sent, using the same filter the
 * prompt and `memory_recall` use, so the panel can't drift from the runtime.
 */

export interface MemoryScopeDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
  memoryStore: () => MemoryStore;
}

export async function handleMemoryScopeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: MemoryScopeDeps,
): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/api/memory/scope" && p !== "/api/memory/export" && p !== "/api/memory/flags") return false;
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "memory scope is local to this machine" });
    return true;
  }
  const store = deps.memoryStore();

  if (p === "/api/memory/export") {
    if (req.method !== "GET") {
      deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
      return true;
    }
    const format = (url.searchParams.get("format") || "md").toLowerCase();
    const items = await store.list();
    if (format === "json") {
      const body = memoryJsonExport(items);
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("content-disposition", 'attachment; filename="workspace-memory.json"');
      res.end(body);
      return true;
    }
    if (format !== "md") {
      deps.sendJson(res, 400, { ok: false, error: "format must be md or json" });
      return true;
    }
    const body = memoryMarkdownExport(items);
    res.statusCode = 200;
    res.setHeader("content-type", "text/markdown; charset=utf-8");
    res.setHeader("content-disposition", 'attachment; filename="workspace-memory.md"');
    res.end(body);
    return true;
  }

  if (p === "/api/memory/flags") {
    if (req.method !== "POST") {
      deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
      return true;
    }
    const body = await deps.readJsonBody<{ key?: unknown; sensitive?: unknown; projectId?: unknown }>(req);
    const key = typeof body?.key === "string" ? body.key : "";
    if (!key) {
      deps.sendJson(res, 400, { ok: false, error: "key is required" });
      return true;
    }
    if (body.sensitive !== undefined && typeof body.sensitive !== "boolean") {
      deps.sendJson(res, 400, { ok: false, error: "sensitive must be a boolean" });
      return true;
    }
    if (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== "string") {
      deps.sendJson(res, 400, { ok: false, error: "projectId must be a string" });
      return true;
    }
    const updated = await store.setFlags(key, {
      sensitive: body.sensitive as boolean | undefined,
      projectId: body.projectId === undefined ? undefined : (body.projectId as string | null),
    });
    if (!updated) {
      deps.sendJson(res, 404, { ok: false, error: "no memory named " + key });
      return true;
    }
    deps.sendJson(res, 200, { ok: true, item: updated });
    return true;
  }

  // /api/memory/scope
  const scopeStore = new MemoryScopeStore(deps.workspaceDir());
  if (req.method === "GET") {
    const conversationId = url.searchParams.get("conversationId") || "default";
    const scope = await scopeStore.forConversation(conversationId);
    const items = await store.list();
    const filtered = filterMemoriesForRequest(items, scope);
    deps.sendJson(res, 200, {
      ok: true,
      conversationId,
      ...scope,
      total: items.length,
      included: filtered.included.length,
      excluded: filtered.excluded,
      embeddable: embeddableMemories(items).length,
    items: items.map((i) => ({
      key: i.key,
      value: i.value,
      tags: i.tags,
      sensitive: Boolean(i.sensitive),
      projectId: (i.projectId || "").trim() || null,
    })),
    });
    return true;
  }
  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  const body = await deps.readJsonBody<{ conversationId?: unknown; sendMemories?: unknown; projectId?: unknown }>(req);
  const conversationId = typeof body?.conversationId === "string" && body.conversationId.trim()
    ? body.conversationId.trim()
    : "default";
  if (body.sendMemories !== undefined && typeof body.sendMemories !== "boolean") {
    deps.sendJson(res, 400, { ok: false, error: "sendMemories must be a boolean" });
    return true;
  }
  if (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== "string") {
    deps.sendJson(res, 400, { ok: false, error: "projectId must be a string" });
    return true;
  }
  await scopeStore.patchConversation(conversationId, {
    sendMemories: body.sendMemories as boolean | undefined,
    projectId: body.projectId === undefined ? undefined : (body.projectId as string | null),
  });
  const scope = await scopeStore.forConversation(conversationId);
  const items = await store.list();
  const filtered = filterMemoriesForRequest(items, scope);
  deps.sendJson(res, 200, {
    ok: true,
    conversationId,
    ...scope,
    total: items.length,
    included: filtered.included.length,
    excluded: filtered.excluded,
    embeddable: embeddableMemories(items).length,
    items: items.map((i) => ({
      key: i.key,
      value: i.value,
      tags: i.tags,
      sensitive: Boolean(i.sensitive),
      projectId: (i.projectId || "").trim() || null,
    })),
  });
  return true;
}
