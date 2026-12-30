import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  ChatFilesystemPolicyStore,
  FilesystemPolicyError,
  type FilesystemAccessMode,
  type FilesystemGrant,
  type SensitiveGrantKind,
} from "../../agent/filesystem-policy.ts";

export interface FilesystemGrantRouteDeps {
  workspaceDir?: string;
  grantStore?: ChatFilesystemPolicyStore;
  grantFilePath?: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

const MODES = new Set<FilesystemAccessMode>(["read", "write", "read-write"]);
const SENSITIVE_KINDS = new Set<SensitiveGrantKind>(["files", "shell"]);
const STORE_CACHE = new Map<string, ChatFilesystemPolicyStore>();

export function getFilesystemGrantStore(
  workspaceDir: string,
  filePath?: string,
): ChatFilesystemPolicyStore {
  const resolvedPath = filePath ?? defaultFilesystemGrantFilePath(workspaceDir);
  const existing = STORE_CACHE.get(resolvedPath);
  if (existing) return existing;
  const store = new ChatFilesystemPolicyStore(workspaceDir, resolvedPath);
  STORE_CACHE.set(resolvedPath, store);
  return store;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new FilesystemPolicyError(
      "FS_GRANT_INVALID_REQUEST",
      "Expected a non-empty string.",
    );
  }
  return value.trim();
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body[key]);
  if (!value) {
    throw new FilesystemPolicyError(
      "FS_GRANT_INVALID_REQUEST",
      `Missing or invalid '${key}'.`,
    );
  }
  return value;
}

function statusForError(error: unknown): number {
  if (error instanceof FilesystemPolicyError) {
    if (error.code === "FS_GRANT_NOT_FOUND") return 404;
    if (error.code === "FS_GRANT_STORE_CORRUPT") return 500;
    return 400;
  }
  if (error instanceof Error) return 400;
  return 500;
}

function serializeGrant(grant: FilesystemGrant): FilesystemGrant {
  return {
    ...grant,
    roots: [...grant.roots],
    sensitiveAccess: [...grant.sensitiveAccess],
  };
}

export function defaultFilesystemGrantFilePath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), ".harness", "chat-filesystem-grants.json");
}

export async function handleFilesystemGrantRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: FilesystemGrantRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/filesystem-grants")) return false;

  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { error: "Method not allowed" });
    return true;
  }

  const workspaceDir = deps.workspaceDir ? path.resolve(deps.workspaceDir) : process.cwd();
  const store =
    deps.grantStore ?? getFilesystemGrantStore(workspaceDir, deps.grantFilePath);

  try {
    if (req.method === "GET" && url.pathname === "/api/filesystem-grants") {
      const sessionId = optionalString(url.searchParams.get("sessionId"));
      const activeOnly = url.searchParams.get("active") === "true";
      const now = Date.now();
      let grants = store.list(sessionId, now).map(serializeGrant);
      if (activeOnly) {
        grants = grants.filter(
          (grant) => !grant.revokedAt && (grant.expiresAt ?? 0) > now,
        );
      }
      deps.sendJson(res, 200, {
        grants,
        count: grants.length,
        persistence: deps.grantFilePath ? "custom-file" : "workspace-local",
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/filesystem-grants/issue") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) {
        throw new FilesystemPolicyError(
          "FS_GRANT_INVALID_REQUEST",
          "Expected a JSON object.",
        );
      }

      const sessionId = requiredString(body, "sessionId");
      if (!Array.isArray(body.roots) || body.roots.length === 0) {
        throw new FilesystemPolicyError(
          "FS_GRANT_INVALID_REQUEST",
          "Expected non-empty 'roots' array.",
        );
      }
      const roots = body.roots.map((root) => optionalString(root)).filter(Boolean) as string[];
      if (roots.length === 0) {
        throw new FilesystemPolicyError(
          "FS_GRANT_INVALID_REQUEST",
          "Every grant root must be a non-empty path string.",
        );
      }

      const mode = optionalString(body.mode) as FilesystemAccessMode | undefined;
      if (mode && !MODES.has(mode)) {
        throw new FilesystemPolicyError(
          "FS_GRANT_INVALID_REQUEST",
          `Unsupported filesystem access mode: ${mode}. Use read, write, or read-write.`,
        );
      }

      let sensitiveAccess: SensitiveGrantKind[] | undefined;
      if (body.sensitiveAccess !== undefined) {
        if (!Array.isArray(body.sensitiveAccess)) {
          throw new FilesystemPolicyError(
            "FS_GRANT_INVALID_REQUEST",
            "sensitiveAccess must be an array containing 'files' and/or 'shell'.",
          );
        }
        sensitiveAccess = body.sensitiveAccess.map((kind) => {
          if (kind !== "files" && kind !== "shell") {
            throw new FilesystemPolicyError(
              "FS_GRANT_INVALID_REQUEST",
              `Unsupported sensitive grant kind: ${String(kind)}.`,
            );
          }
          return kind;
        });
      }

      let expiresInMs: number | undefined;
      if (body.expiresInMs !== undefined) {
        expiresInMs = Number(body.expiresInMs);
        if (
          !Number.isFinite(expiresInMs) ||
          expiresInMs < 1_000 ||
          expiresInMs > 30 * 24 * 60 * 60 * 1000
        ) {
          throw new FilesystemPolicyError(
            "FS_GRANT_INVALID_REQUEST",
            "expiresInMs must be between 1000 and 2592000000 milliseconds.",
          );
        }
      }

      const grant = store.issue({
        sessionId,
        roots,
        mode,
        sensitiveAccess,
        expiresInMs,
        reason: optionalString(body.reason),
        approvedBy: optionalString(body.approvedBy),
      });

      deps.sendJson(res, 201, { grant: serializeGrant(grant) });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/filesystem-grants/revoke") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) {
        throw new FilesystemPolicyError(
          "FS_GRANT_INVALID_REQUEST",
          "Expected a JSON object.",
        );
      }
      const grantId = requiredString(body, "grantId");
      const grant = store.revoke(grantId);
      deps.sendJson(res, 200, { grant: serializeGrant(grant) });
      return true;
    }

    deps.sendJson(res, 404, { error: "Unknown filesystem-grant endpoint." });
    return true;
  } catch (error) {
    const status = statusForError(error);
    if (status >= 500) console.error("[filesystem-grants]", error);
    deps.sendJson(res, status, {
      error: error instanceof Error ? error.message : "Filesystem grant request failed.",
      code:
        error instanceof FilesystemPolicyError
          ? error.code
          : "FS_GRANT_INVALID_REQUEST",
    });
    return true;
  }
}
