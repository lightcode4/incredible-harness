import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  CommandApprovalError,
  CommandApprovalStore,
  type CommandApprovalRisk,
} from "../../agent/command-approvals.ts";
import {
  ChatFilesystemPolicyStore,
  type SensitiveGrantKind,
} from "../../agent/filesystem-policy.ts";

export interface CommandApprovalRouteDeps {
  workspaceDir?: string;
  approvalStore?: CommandApprovalStore;
  approvalFilePath?: string;
  grantStore?: ChatFilesystemPolicyStore;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

const RISKS = new Set<CommandApprovalRisk>([
  "read",
  "mutation",
  "dangerous",
  "destructive",
  "credential",
  "network",
  "provision",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new CommandApprovalError(
      "COMMAND_APPROVAL_INVALID_REQUEST",
      "Expected a non-empty string.",
    );
  }
  return value.trim();
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body[key]);
  if (!value) {
    throw new CommandApprovalError(
      "COMMAND_APPROVAL_INVALID_REQUEST",
      `Missing or invalid '${key}'.`,
    );
  }
  return value;
}

function optionalStringArray(
  body: Record<string, unknown>,
  key: string,
  allowed?: ReadonlySet<string>,
): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new CommandApprovalError(
      "COMMAND_APPROVAL_INVALID_REQUEST",
      `Expected '${key}' to be an array of strings.`,
    );
  }
  const normalized = value.map((item) => optionalString(item)).filter(Boolean) as string[];
  if (allowed) {
    for (const item of normalized) {
      if (!allowed.has(item)) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          `Unsupported value in '${key}': ${item}`,
        );
      }
    }
  }
  return [...new Set(normalized)];
}

function statusForError(error: unknown): number {
  if (error instanceof CommandApprovalError) {
    switch (error.code) {
      case "COMMAND_APPROVAL_NOT_FOUND":
        return 404;
      case "COMMAND_APPROVAL_STORE_CORRUPT":
        return 500;
      case "COMMAND_APPROVAL_EXPIRED":
      case "COMMAND_APPROVAL_EXHAUSTED":
      case "COMMAND_APPROVAL_REVOKED":
      case "COMMAND_APPROVAL_ARGS_MISMATCH":
      case "COMMAND_APPROVAL_TOOL_MISMATCH":
      case "COMMAND_APPROVAL_WORKSPACE_MISMATCH":
      case "COMMAND_APPROVAL_SESSION_MISMATCH":
      case "COMMAND_APPROVAL_RISK_MISMATCH":
      case "COMMAND_APPROVAL_GRANT_REVOKED":
      case "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH":
      case "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH":
        return 409;
      default:
        return 400;
    }
  }
  return 400;
}

export function defaultCommandApprovalFilePath(): string {
  return path.join(os.homedir(), ".lightcode4", "command-approvals.json");
}

export async function handleCommandApprovalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: CommandApprovalRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/command-approvals")) return false;

  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { error: "Method not allowed" });
    return true;
  }

  const store =
    deps.approvalStore ??
    new CommandApprovalStore({
      filePath: deps.approvalFilePath ?? defaultCommandApprovalFilePath(),
    });

  try {
    if (req.method === "GET" && url.pathname === "/api/command-approvals") {
      const limitRaw = Number(url.searchParams.get("limit") ?? "200");
      const limit = Number.isFinite(limitRaw)
        ? Math.min(1000, Math.max(1, Math.floor(limitRaw)))
        : 200;
      const approvals = store.list().slice(0, limit);
      deps.sendJson(res, 200, {
        approvals,
        count: approvals.length,
        tokenStorage: "sha256-hash-only",
      });
      return true;
    }

    if (
      req.method === "POST" &&
      url.pathname === "/api/command-approvals/issue"
    ) {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          "Expected a JSON object.",
        );
      }

      const toolName = requiredString(body, "toolName");
      if (!isRecord(body.args)) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          "Expected 'args' to be a JSON object.",
        );
      }

      const risk = optionalString(body.risk) as CommandApprovalRisk | undefined;
      if (risk && !RISKS.has(risk)) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          `Unsupported approval risk tier: ${risk}`,
        );
      }

      const sessionId = optionalString(body.sessionId);
      const filesystemGrantIds = optionalStringArray(body, "filesystemGrantIds");
      const sensitiveAccess = optionalStringArray(
        body,
        "sensitiveAccess",
        new Set<SensitiveGrantKind>(["files", "shell"]),
      ) as SensitiveGrantKind[] | undefined;

      if ((filesystemGrantIds?.length || sensitiveAccess?.length) && !sessionId) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          "Filesystem-grant bindings require a non-empty sessionId.",
        );
      }

      if (filesystemGrantIds?.length || sensitiveAccess?.length) {
        const workspaceDir = deps.workspaceDir
          ? path.resolve(deps.workspaceDir)
          : process.cwd();
        const grantStore =
          deps.grantStore ??
          new ChatFilesystemPolicyStore(
            workspaceDir,
            path.join(workspaceDir, ".harness", "chat-filesystem-grants.json"),
          );

        for (const grantId of filesystemGrantIds ?? []) {
          if (!grantStore.isGrantActive(grantId, sessionId!)) {
            throw new CommandApprovalError(
              "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH",
              `Filesystem grant ${grantId} is missing, expired, revoked, or belongs to another session.`,
              grantId,
            );
          }
        }

        const activeKinds = new Set(grantStore.sensitiveKindsFor(sessionId!));
        for (const kind of sensitiveAccess ?? []) {
          if (!activeKinds.has(kind)) {
            throw new CommandApprovalError(
              "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH",
              `Session ${sessionId} does not have an active ${kind} sensitive-access grant.`,
            );
          }
        }
      }

      const expiresInMs =
        body.expiresInMs === undefined
          ? undefined
          : Number(body.expiresInMs);
      if (
        expiresInMs !== undefined &&
        (!Number.isFinite(expiresInMs) ||
          expiresInMs < 1_000 ||
          expiresInMs > 24 * 60 * 60 * 1000)
      ) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          "expiresInMs must be between 1000 and 86400000 milliseconds.",
        );
      }

      const maxUses =
        body.maxUses === undefined ? undefined : Number(body.maxUses);
      if (
        maxUses !== undefined &&
        (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 100)
      ) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          "maxUses must be between 1 and 100.",
        );
      }

      const issued = store.issue({
        toolName,
        args: body.args,
        workspaceDir:
          optionalString(body.workspaceDir) ??
          (deps.workspaceDir ? path.resolve(deps.workspaceDir) : undefined),
        sessionId,
        risk,
        filesystemGrantIds,
        sensitiveAccess,
        summary: optionalString(body.summary),
        createdBy: optionalString(body.createdBy),
        expiresInMs,
        maxUses,
      });

      deps.sendJson(res, 201, {
        approval: issued.approval,
        token: issued.token,
        warning:
          "Store this token immediately. It is shown once and is required to consume the exact approved tool call.",
      });
      return true;
    }

    if (
      req.method === "POST" &&
      url.pathname === "/api/command-approvals/revoke"
    ) {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_INVALID_REQUEST",
          "Expected a JSON object.",
        );
      }
      const approvalId = requiredString(body, "approvalId");
      const approval = store.revoke(approvalId);
      deps.sendJson(res, 200, { approval });
      return true;
    }

    deps.sendJson(res, 404, { error: "Unknown command-approvals endpoint." });
    return true;
  } catch (error) {
    const status = statusForError(error);
    if (status >= 500) console.error("[command-approvals]", error);
    deps.sendJson(res, status, {
      error: error instanceof Error ? error.message : "Approval request failed.",
      code:
        error instanceof CommandApprovalError
          ? error.code
          : "invalid_request",
    });
    return true;
  }
}
