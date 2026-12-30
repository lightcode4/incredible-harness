import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  EgressGrantStore,
  EgressPolicyError,
  defaultEgressGrantPath,
  getEgressGrantStore,
  type EgressGrant,
} from "../../agent/egress-policy.ts";

export interface EgressGrantRouteDeps {
  workspaceDir?: string;
  grantStore?: EgressGrantStore;
  grantFilePath?: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new EgressPolicyError("EGRESS_GRANT_INVALID", "Expected a non-empty string.");
  }
  return value.trim();
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body[key]);
  if (!value) {
    throw new EgressPolicyError("EGRESS_GRANT_INVALID", `Missing or invalid '${key}'.`);
  }
  return value;
}

function stringArray(value: unknown, key: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new EgressPolicyError("EGRESS_GRANT_INVALID", `'${key}' must be an array of strings.`);
  }
  return value.map((item) => optionalString(item)).filter((item): item is string => Boolean(item));
}

function numberArray(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new EgressPolicyError("EGRESS_GRANT_INVALID", "ports must be an array of numbers.");
  }
  return value.map((item) => Number(item));
}

function booleanValue(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new EgressPolicyError("EGRESS_GRANT_INVALID", "Boolean fields must be true or false.");
  }
  return value;
}

function statusForError(error: unknown): number {
  if (error instanceof EgressPolicyError) {
    if (error.code === "EGRESS_GRANT_NOT_FOUND") return 404;
    if (error.code === "EGRESS_GRANT_STORE_CORRUPT") return 500;
    return 400;
  }
  return error instanceof Error ? 400 : 500;
}

function serialize(grant: EgressGrant): EgressGrant {
  return {
    ...grant,
    domains: [...grant.domains],
    endpoints: [...grant.endpoints],
    ports: [...grant.ports],
  };
}

export const defaultEgressGrantFilePath = defaultEgressGrantPath;
export { getEgressGrantStore };

export async function handleEgressGrantRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: EgressGrantRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/egress-grants")) return false;

  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { error: "Method not allowed" });
    return true;
  }

  const workspaceDir = deps.workspaceDir ? path.resolve(deps.workspaceDir) : process.cwd();
  const store =
    deps.grantStore ?? getEgressGrantStore(workspaceDir, deps.grantFilePath);

  try {
    if (req.method === "GET" && url.pathname === "/api/egress-grants") {
      const sessionId = optionalString(url.searchParams.get("sessionId"));
      const activeOnly = url.searchParams.get("active") === "true";
      const now = Date.now();
      let grants = store.list(sessionId, now).map(serialize);
      if (activeOnly) {
        grants = grants.filter((grant) => !grant.revokedAt && grant.expiresAt > now);
      }
      deps.sendJson(res, 200, {
        grants,
        count: grants.length,
        persistence: deps.grantFilePath ? "custom-file" : "workspace-local",
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/egress-grants/issue") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) {
        throw new EgressPolicyError("EGRESS_GRANT_INVALID", "Expected a JSON object.");
      }

      const kind = optionalString(body.kind) ?? "allow";
      if (kind !== "allow" && kind !== "deny") {
        throw new EgressPolicyError("EGRESS_GRANT_INVALID", "kind must be 'allow' or 'deny'.");
      }

      const expiresInMs =
        body.expiresInMs === undefined ? undefined : Number(body.expiresInMs);
      if (
        expiresInMs !== undefined &&
        (!Number.isFinite(expiresInMs) ||
          expiresInMs < 1_000 ||
          expiresInMs > 30 * 24 * 60 * 60 * 1000)
      ) {
        throw new EgressPolicyError(
          "EGRESS_GRANT_INVALID",
          "expiresInMs must be between 1000 and 2592000000 milliseconds.",
        );
      }

      const grant = store.issue({
        sessionId: requiredString(body, "sessionId"),
        kind,
        domains: stringArray(body.domains, "domains"),
        endpoints: stringArray(body.endpoints, "endpoints"),
        ports: numberArray(body.ports),
        allowLocal: booleanValue(body.allowLocal),
        allowNonHttpSchemes: booleanValue(body.allowNonHttpSchemes),
        reason: optionalString(body.reason),
        approvedBy: optionalString(body.approvedBy),
        expiresInMs,
      });
      deps.sendJson(res, 201, { grant: serialize(grant) });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/egress-grants/revoke") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) {
        throw new EgressPolicyError("EGRESS_GRANT_INVALID", "Expected a JSON object.");
      }
      const grant = store.revoke(requiredString(body, "grantId"));
      deps.sendJson(res, 200, { grant: serialize(grant) });
      return true;
    }

    deps.sendJson(res, 404, { error: "Unknown egress-grant endpoint." });
    return true;
  } catch (error) {
    const status = statusForError(error);
    if (status >= 500) console.error("[egress-grants]", error);
    deps.sendJson(res, status, {
      error: error instanceof Error ? error.message : "Egress grant request failed.",
      code:
        error instanceof EgressPolicyError
          ? error.code
          : "EGRESS_GRANT_INVALID",
    });
    return true;
  }
}
