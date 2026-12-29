import type { IncomingMessage, ServerResponse } from "node:http";
import { SecurityScopeStore } from "../../agent/security-suite.ts";
import {
  SECURITY_CONTENT_BUNDLES,
  SECURITY_TOOL_MANIFEST,
  SecurityPolicyError,
  SecurityToolRuntime,
  argsDigest,
  type SecurityRiskTier,
} from "../../agent/security-runtime.ts";

export interface SecurityRuntimeRouteDeps {
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  runtime?: SecurityToolRuntime;
}

const RISK_TIERS = new Set<SecurityRiskTier>([
  "passive",
  "analysis",
  "active",
  "credential",
  "exploit",
  "persistence",
  "provision",
]);

function statusForError(error: unknown): number {
  if (error instanceof SecurityPolicyError) {
    switch (error.code) {
      case "unknown_tool":
      case "invalid_arguments":
      case "invalid_target":
      case "engagement_required":
      case "provisioning_disabled":
      case "invalid_container_spec":
        return 400;
      case "approval_required":
      case "approval_invalid":
      case "egress_not_enforced":
        return 409;
      case "target_out_of_scope":
      case "offensive_mode_disabled":
        return 403;
      case "docker_unavailable":
        return 503;
      default:
        return 400;
    }
  }
  return 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new SecurityPolicyError("invalid_arguments", `Missing or invalid '${key}'.`);
  }
  return value.trim();
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new SecurityPolicyError("invalid_arguments", "Expected an array of strings.");
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

export async function handleSecurityRuntimeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SecurityRuntimeRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/security-runtime")) return false;
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { error: "Method not allowed" });
    return true;
  }

  const runtime = deps.runtime ?? new SecurityToolRuntime(deps.workspaceDir);
  const scope = new SecurityScopeStore(deps.workspaceDir);

  try {
    if (req.method === "GET" && url.pathname === "/api/security-runtime/catalog") {
      const offensiveMode = await scope.getOffensiveMode();
      deps.sendJson(res, 200, {
        tools: SECURITY_TOOL_MANIFEST.map((tool) => ({
          id: tool.id,
          label: tool.label,
          category: tool.category,
          purpose: tool.purpose,
          risk: tool.risk,
          network: tool.network,
          versionArgs: tool.versionArgs,
          packages: tool.packages ?? [],
          capabilities: tool.capabilities ?? [],
          specialist: Boolean(tool.specialist),
          interactiveOnly: Boolean(tool.interactiveOnly),
        })),
        content: SECURITY_CONTENT_BUNDLES,
        offensiveMode,
        highRiskTiers: ["credential", "exploit", "persistence", "provision"],
      });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/security-runtime/audit") {
      const limitRaw = Number(url.searchParams.get("limit") ?? "200");
      const limit = Number.isFinite(limitRaw) ? Math.min(1000, Math.max(1, Math.floor(limitRaw))) : 200;
      const all = await runtime.auditLog.readAll();
      const verification = await runtime.auditLog.verify();
      deps.sendJson(res, 200, {
        verification,
        total: all.length,
        events: all.slice(-limit),
        auditPath: runtime.auditLog.path,
      });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/security-runtime/approvals") {
      const records = await runtime.approvalsStore.list();
      deps.sendJson(res, 200, { approvals: records });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/security-runtime/approvals") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) throw new SecurityPolicyError("invalid_arguments", "Expected a JSON object.");
      const engagementId = requireString(body, "engagementId");
      const toolId = requireString(body, "toolId");
      const risk = requireString(body, "risk") as SecurityRiskTier;
      if (!RISK_TIERS.has(risk)) throw new SecurityPolicyError("invalid_arguments", "Invalid approval risk tier.");
      const approvedBy = requireString(body, "approvedBy");
      const reason = requireString(body, "reason");
      const expiresInMs = Number(body.expiresInMs ?? 60 * 60 * 1000);
      if (!Number.isFinite(expiresInMs) || expiresInMs < 60_000 || expiresInMs > 24 * 60 * 60 * 1000) {
        throw new SecurityPolicyError("invalid_arguments", "expiresInMs must be between 60000 and 86400000.");
      }
      const targetHost = typeof body.targetHost === "string" ? body.targetHost.trim() || undefined : undefined;
      const args = optionalStringArray(body.args);
      const approval = await runtime.issueApproval({
        engagementId,
        toolId,
        risk,
        targetHost,
        approvedBy,
        reason,
        expiresAt: Date.now() + expiresInMs,
        maxUses: typeof body.maxUses === "number" ? Math.max(1, Math.min(10, Math.floor(body.maxUses))) : 1,
        argsHash: args ? argsDigest(args) : typeof body.argsHash === "string" ? body.argsHash : undefined,
      });
      deps.sendJson(res, 201, {
        ...approval,
        warning: "Store this token immediately. It is shown only once and is required to consume the approval.",
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/security-runtime/run") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) throw new SecurityPolicyError("invalid_arguments", "Expected a JSON object.");
      const result = await runtime.execute({
        workspaceDir: deps.workspaceDir,
        engagementId: requireString(body, "engagementId"),
        toolId: requireString(body, "toolId"),
        target: typeof body.target === "string" ? body.target : undefined,
        args: optionalStringArray(body.args),
        approvalId: typeof body.approvalId === "string" ? body.approvalId : undefined,
        approvalToken: typeof body.approvalToken === "string" ? body.approvalToken : undefined,
        environment: isRecord(body.environment) ? body.environment as Record<string, string> : undefined,
        timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
        network: body.network === "none" || body.network === "target" || body.network === "egress"
          ? body.network
          : undefined,
        allowUnfilteredEgress: body.allowUnfilteredEgress === true,
        image: typeof body.image === "string" ? body.image : undefined,
      });
      deps.sendJson(res, 200, result);
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/security-runtime/provision/image") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) throw new SecurityPolicyError("invalid_arguments", "Expected a JSON object.");
      const result = await runtime.provisionKaliImage({
        engagementId: requireString(body, "engagementId"),
        approvedBy: requireString(body, "approvedBy"),
        reason: requireString(body, "reason"),
        baseImage: requireString(body, "baseImage"),
        packages: optionalStringArray(body.packages),
        timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
        allowMutableBase: body.allowMutableBase === true,
      });
      deps.sendJson(res, 200, result);
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/security-runtime/provision/content") {
      const body = await deps.readJsonBody<unknown>(req);
      if (!isRecord(body)) throw new SecurityPolicyError("invalid_arguments", "Expected a JSON object.");
      const result = await runtime.provisionContent({
        engagementId: requireString(body, "engagementId"),
        bundleId: requireString(body, "bundleId"),
        approvedBy: requireString(body, "approvedBy"),
        reason: requireString(body, "reason"),
        timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
      });
      deps.sendJson(res, 200, result);
      return true;
    }

    deps.sendJson(res, 404, { error: "Unknown security-runtime endpoint." });
    return true;
  } catch (error) {
    const status = statusForError(error);
    if (status >= 500) console.error("[security-runtime]", error);
    deps.sendJson(res, status, {
      error: error instanceof Error ? error.message : "Security runtime request failed.",
      code: error instanceof SecurityPolicyError ? error.code : "internal_error",
    });
    return true;
  }
}
