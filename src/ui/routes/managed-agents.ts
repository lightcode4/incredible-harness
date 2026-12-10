import type { IncomingMessage, ServerResponse } from "node:http";
import { getManagedAgentRegistry } from "../../agent/agent-registry.ts";

/**
 * HTTP surface for the durable delegation tree.
 *
 * These routes used to live inline in the 10k-line `server.ts`. They are the
 * first extracted domain module: the handler returns `true` when it owned the
 * request, so `server.ts` only needs a one-line dispatch and new domains can
 * follow the same shape instead of growing the monolith.
 *
 * Deliberately namespaced under `/api/agents/managed` so it never collides with
 * `/api/agents` (file-defined custom sub-agent definitions).
 */
export interface ManagedAgentRouteDeps {
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

export async function handleManagedAgentRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ManagedAgentRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/agents/managed")) return false;

  const { sendJson, readJsonBody, workspaceDir } = deps;
  const registry = getManagedAgentRegistry(workspaceDir);
  await registry.load();

  if (req.method === "GET" && url.pathname === "/api/agents/managed") {
    const parentId = url.searchParams.get("parentId") ?? undefined;
    const status = (url.searchParams.get("status") ?? undefined) as
      | "queued"
      | "running"
      | "completed"
      | "error"
      | "cancelled"
      | undefined;
    sendJson(res, 200, { agents: registry.list({ parentId, status }) });
    return true;
  }

  const managed = /^\/api\/agents\/managed\/([^/]+)(?:\/(cancel|message))?$/.exec(url.pathname);
  if (!managed) {
    sendJson(res, 404, { error: "Not found" });
    return true;
  }

  const agentId = decodeURIComponent(managed[1] ?? "");
  const sub = managed[2];

  if (!sub && req.method === "GET") {
    const rec = registry.get(agentId);
    if (!rec) {
      sendJson(res, 404, { error: "Unknown managed agent" });
      return true;
    }
    const report = registry.report(agentId);
    sendJson(res, 200, { agent: rec, report });
    return true;
  }

  if (sub === "cancel" && req.method === "POST") {
    const cancelled = await registry.cancel(agentId, { cascade: true, reason: "cancelled via API" });
    sendJson(res, cancelled.length ? 200 : 404, { cancelled });
    return true;
  }

  if (sub === "message" && req.method === "POST") {
    const body = await readJsonBody<{ message?: string }>(req);
    const text = (body.message ?? "").trim();
    if (!text) {
      sendJson(res, 400, { error: "message is required" });
      return true;
    }
    const rec = registry.get(agentId);
    if (!rec) {
      sendJson(res, 404, { error: "Unknown managed agent" });
      return true;
    }
    // Queued instructions only reach a live agent; telling a finished run to "hurry" is a bug.
    if (rec.status !== "running" && rec.status !== "queued") {
      sendJson(res, 409, { error: `Agent is ${rec.status}; messages only reach running agents.` });
      return true;
    }
    const msg = await registry.postMessage(agentId, text, "user");
    sendJson(res, 200, { message: msg });
    return true;
  }

  sendJson(res, 405, { error: "Method not allowed" });
  return true;
}
