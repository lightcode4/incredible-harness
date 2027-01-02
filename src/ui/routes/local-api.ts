import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LocalApiFront, LOCAL_API_CLIENT_GUIDE, type EngineEndpoint } from "../../agent/local-api-front.ts";

/**
 * FR-H09 · The one address other apps talk to.
 *
 *   GET  /api/local-api/status         what the address is, what it fronts, the client guide
 *   GET  /api/local-api/models         same inventory, in the dashboard's own shape
 *   POST /api/local-api/token/rotate   new token (the old one stops working immediately)
 *   GET  /v1/models                    OpenAI model list — every installed engine model
 *   POST /v1/chat/completions          routed to the owning engine, loaded on demand
 *
 * The token is not decoration: both `/v1` routes answer 401 without it, and it
 * is read from the workspace, so it survives a restart and never has to be
 * regenerated per launch.
 */

export interface LocalApiRoutesDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  workspaceDir: () => string;
  /** Override the engine endpoints (tests point them at fixtures). */
  endpoints?: () => EngineEndpoint[];
  secretEquals: (a: string, b: string) => boolean;
}

let front: LocalApiFront | null = null;
let frontKey = "";

function frontFor(endpoints: EngineEndpoint[]): LocalApiFront {
  const key = endpoints.map((e) => `${e.id}=${e.baseUrl}`).join("|");
  if (!front || frontKey !== key) {
    front = new LocalApiFront({ endpoints });
    frontKey = key;
  }
  return front;
}

const TOKEN_FILE = "local-api-token.json";

function tokenPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", TOKEN_FILE);
}

/** Env wins (that is how a container or test pins it), then the file, then a fresh one. */
export function ensureLocalApiToken(workspaceDir: string): { token: string; origin: "env" | "file" | "generated"; path: string } {
  const file = tokenPath(workspaceDir);
  const envToken = process.env.LIGHTCODE_LOCAL_API_TOKEN?.trim();
  if (envToken) return { token: envToken, origin: "env", path: file };
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { token?: string };
      if (parsed.token && String(parsed.token).trim()) return { token: String(parsed.token), origin: "file", path: file };
    }
  } catch {
    /* a corrupt token file is replaced, not fatal */
  }
  const token = `lc4_${randomBytes(18).toString("hex")}`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ token, createdAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* read-only workspace: the token still works for this process */
  }
  return { token, origin: "generated", path: file };
}

export async function handleLocalApiRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: LocalApiRoutesDeps,
): Promise<boolean> {
  const ws = deps.workspaceDir();
  const host = frontFor(deps.endpoints ? deps.endpoints() : (await import("../../agent/local-api-front.ts")).resolveEngineEndpoints());

  const authorized = (): boolean => {
    const { token } = ensureLocalApiToken(ws);
    const auth = String(req.headers.authorization || "");
    if (deps.secretEquals(auth, `Bearer ${token}`)) return true;
    // OpenAI clients often send the key as a bare value; accept that too, but
    // only as an exact constant-time match.
    return deps.secretEquals(auth, token);
  };

  if (req.method === "GET" && (url.pathname === "/api/local-api/status" || url.pathname === "/api/local-router/status")) {
    const t = ensureLocalApiToken(ws);
    deps.sendJson(res, 200, {
      ok: true,
      address: { models: "/v1/models", chatCompletions: "/v1/chat/completions" },
      token: t.token,
      tokenOrigin: t.origin,
      tokenPath: t.path,
      endpoints: host.engineEndpoints,
      guide: LOCAL_API_CLIENT_GUIDE,
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/local-api/token/rotate") {
    const token = `lc4_${randomBytes(18).toString("hex")}`;
    const file = tokenPath(ws);
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ token, createdAt: Date.now() }, null, 2)}\n`, { mode: 0o600 });
    } catch {
      /* still rotated in memory below */
    }
    process.env.LIGHTCODE_LOCAL_API_TOKEN = token;
    deps.sendJson(res, 200, { ok: true, token, note: "the previous token no longer authenticates" });
    return true;
  }

  if (req.method === "GET" && (url.pathname === "/api/local-api/models" || url.pathname === "/api/local-router/models")) {
    const r = await host.discover();
    deps.sendJson(res, 200, { ok: true, models: r.models, unreachable: r.unreachable });
    return true;
  }

  if (url.pathname === "/v1/models" || url.pathname === "/models") {
    if (req.method !== "GET") {
      deps.sendJson(res, 405, { error: { message: "Use GET for the model list", type: "method_not_allowed" } });
      return true;
    }
    if (!authorized()) {
      deps.sendJson(res, 401, { error: { message: "Invalid or missing Bearer token for the Local API", type: "auth_error" } });
      return true;
    }
    const r = await host.discover();
    deps.sendJson(res, 200, {
      object: "list",
      data: r.models.map((m) => ({
        id: m.id,
        object: "model",
        owned_by: m.engine,
        // Extra fields: OpenAI clients ignore them, the dashboard uses them.
        resident: m.resident,
        model: m.model,
      })),
      engines: host.engineEndpoints.map((e) => ({ id: e.id, label: e.label, baseUrl: e.baseUrl })),
      unreachable: r.unreachable,
    });
    return true;
  }

  if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
    if (!authorized()) {
      deps.sendJson(res, 401, { error: { message: "Invalid or missing Bearer token for the Local API", type: "auth_error" } });
      return true;
    }
    const body = await deps.readJsonBody<Record<string, unknown>>(req).catch(() => null);
    const model = typeof body?.model === "string" ? body.model : "";
    if (!body || !model) {
      deps.sendJson(res, 400, { error: { message: 'A request body with a "model" is required', type: "invalid_request_error" } });
      return true;
    }
    const out = await host.chat(model, body);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (out.engine) headers["x-lightcode4-engine"] = out.engine;
    if (out.model) headers["x-lightcode4-model"] = out.model;
    if (out.loadedNow) headers["x-lightcode4-loaded-on-demand"] = "1";
    res.writeHead(out.status, headers);
    res.end(out.text);
    return true;
  }

  return false;
}
