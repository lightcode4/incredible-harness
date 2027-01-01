import { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
  runFullAuditWithLifecycle,
  runSecretDeepScan,
  runDependencyLicenseAudit,
  runLlmAppSecuritySuite,
} from "../agent/security-suite.ts";
import { listSecurityModules, runSecurityScan } from "../agent/security-bridge.ts";

interface SecurityScanBody {
  targets: string[];
  modules?: string[];
  intensity?: "passive" | "normal" | "aggressive";
  allowActive?: boolean;
  only?: string[];
  format?: "json" | "text" | "html";
  /** Scope + authorization bypass. Requires offensive mode in the workspace manifest. */
  unrestricted?: boolean;
  /** Operator consent for the gated unrestricted actions in this run. */
  approve?: boolean;
  approveActions?: string[];
  /** Source for `unrestricted_executor`. */
  code?: string;
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

const VALID_INTENSITIES = new Set(["passive", "normal", "aggressive"]);

export async function handleSecurityScan(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/api/security/scan") {
    return false;
  }

  const startTime = Date.now();

  // GET /api/security/scan -> full workspace security scan for the Security Scan dashboard tab
  if (req.method === "GET") {
    try {
      const [auditRes, secretRes, depRes, llmRes] = await Promise.all([
        runFullAuditWithLifecycle(workspaceDir).catch(() => null),
        runSecretDeepScan(workspaceDir).catch(() => null),
        runDependencyLicenseAudit(workspaceDir).catch(() => null),
        runLlmAppSecuritySuite(workspaceDir).catch(() => null),
      ]);

      const findings: Array<Record<string, unknown>> = [];

      for (const f of auditRes?.findings ?? []) {
        findings.push({
          type: "sast",
          severity: String(f.severity || "medium").toLowerCase(),
          cwe: f.cwe || "CWE",
          owasp: f.owasp || "OWASP",
          rule: f.ruleId || f.category || "sast",
          file: f.file || "",
          line: f.line || "",
          message: f.title || f.remediation || "",
        });
      }

      for (const s of secretRes?.findings ?? []) {
        findings.push({
          type: "secret",
          severity: String((s as { severity?: string }).severity || "high").toLowerCase(),
          file: (s as { file?: string }).file || "",
          line: (s as { line?: number | string }).line || "",
          message:
            (s as { ruleName?: string; message?: string; kind?: string }).ruleName ||
            (s as { message?: string }).message ||
            (s as { kind?: string }).kind ||
            "Potential secret detected",
        });
      }

      const depIssues =
        (depRes as { vulnerabilities?: unknown[]; issues?: unknown[]; advisories?: unknown[] } | null)?.vulnerabilities ??
        (depRes as { issues?: unknown[] } | null)?.issues ??
        [];
      for (const d of depIssues as Array<Record<string, unknown>>) {
        findings.push({
          type: "sca",
          severity: String(d.severity || "medium").toLowerCase(),
          package: String(d.package || d.name || ""),
          version: String(d.version || ""),
          message: String(d.message || d.title || d.advisory || "Dependency issue"),
          fix: String(d.fix || d.patchedVersion || "update"),
        });
      }

      const llmChecks =
        (llmRes as { checks?: Array<Record<string, unknown>>; findings?: Array<Record<string, unknown>> } | null)?.checks ??
        (llmRes as { findings?: Array<Record<string, unknown>> } | null)?.findings ??
        [];
      // The suite reports `held`, not `passed`, so every guardrail that worked was
      // being listed as a medium-severity finding — six passes reading as six problems.
      for (const c of llmChecks) {
        if (c.held === true || c.passed === true || c.status === "pass") continue;
        findings.push({
          type: "llm-guardrail",
          severity: String(c.severity || "high").toLowerCase(),
          check: String(c.id || c.name || c.check || "guardrail"),
          message: String(c.message || c.detail || c.description || "Guardrail check failed"),
        });
      }

      // Soft-deleted copies (`_to_delete/`) and vendored trees report every finding
      // twice — once for the file you can fix, once for a file that no longer exists.
      const JUNK = /(^|\/)(_to_delete|node_modules|\.git|dist|build|vendor)\//;
      const reportable = findings.filter((f) => !JUNK.test(String((f as { file?: string }).file || "")));

      const owaspMap = new Map<string, number>();
      for (const f of reportable) {
        const key = String(f.owasp || "");
        if (key && key !== "OWASP") owaspMap.set(key, (owaspMap.get(key) || 0) + 1);
      }
      const owaspTop10 = [
        { id: "A01:2021", title: "Broken Access Control" },
        { id: "A02:2021", title: "Cryptographic Failures" },
        { id: "A03:2021", title: "Injection" },
        { id: "A04:2021", title: "Insecure Design" },
        { id: "A05:2021", title: "Security Misconfiguration" },
        { id: "A06:2021", title: "Vulnerable and Outdated Components" },
        { id: "A07:2021", title: "Identification and Authentication Failures" },
        { id: "A08:2021", title: "Software and Data Integrity Failures" },
        { id: "A09:2021", title: "Security Logging and Monitoring Failures" },
        { id: "A10:2021", title: "Server-Side Request Forgery (SSRF)" },
      ];
      const owasp = owaspTop10.map((o) => {
        const hits = Array.from(owaspMap.entries())
          .filter(([k]) => k.startsWith(o.id.slice(0, 3)))
          .reduce((sum, [, n]) => sum + n, 0);
        return { ...o, status: hits > 0 ? "warn" : "pass", count: hits };
      });

      sendJson(res, 200, {
        ok: true,
        scanId: randomUUID(),
        durationMs: Date.now() - startTime,
        findings: reportable,
        owasp,
        guardrails: llmRes
          ? { passed: llmRes.passed ?? null, total: llmRes.total ?? null, score: llmRes.score ?? null }
          : null,
      });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e) });
    }
    return true;
  }

  // POST /api/security/scan -> invoke Python lightcode4 ScanEngine against target URLs/hosts
  if (req.method !== "POST") {
    return false;
  }

  let body: SecurityScanBody;
  try {
    body = await readJsonBody<SecurityScanBody>(req);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body" });
    return true;
  }

  if (!body.targets || !Array.isArray(body.targets) || body.targets.length === 0) {
    sendJson(res, 400, { error: "targets array required" });
    return true;
  }

  const scanId = randomUUID();
  const intensity = VALID_INTENSITIES.has(String(body.intensity || "")) ? body.intensity! : "normal";
  const only = Array.isArray(body.only) ? body.only.map(String) : [];
  const targets = body.targets.map(String);

  try {
    const outcome = await runSecurityScan({
      workspaceDir,
      targets,
      intensity,
      allowActive: Boolean(body.allowActive),
      only,
      unrestricted: body.unrestricted === true,
      approve: body.approve === true,
      approveActions: Array.isArray(body.approveActions) ? body.approveActions.map(String) : undefined,
      code: typeof body.code === "string" ? body.code : undefined,
    });

    // 403, not 500: unrestricted without offensive mode is a refusal, and the
    // reason says how to enable it. The dashboard renders `error` either way.
    if (outcome.refused) {
      sendJson(res, 403, {
        ok: false,
        scanId,
        refused: outcome.refused,
        error: outcome.error,
        breakGlass: outcome.breakGlass,
        scope: outcome.scope,
        durationMs: outcome.durationMs,
      });
      return true;
    }

    if (!outcome.ok) {
      sendJson(res, 500, {
        ok: false,
        scanId,
        error: outcome.error || "Scan failed",
        details: outcome.stderr,
        durationMs: outcome.durationMs,
      });
      return true;
    }

    sendJson(res, 200, {
      ok: true,
      scanId,
      results: outcome.results,
      errors: outcome.errors,
      unrestricted: outcome.unrestricted,
      scopeBypassed: outcome.scopeBypassed,
      breakGlass: outcome.breakGlass,
      approvalBypass: outcome.approvalBypass === true,
      approvalRequired: outcome.approvalRequired,
      approvedActions: outcome.approvedActions,
      scope: outcome.scope,
      durationMs: outcome.durationMs || Date.now() - startTime,
    });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String(e) });
  }
  return true;
}

export async function handleSecurityModules(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!(req.method === "GET" && url.pathname === "/api/security/modules")) {
    return false;
  }

  try {
    const listed = await listSecurityModules(workspaceDir);
    if (!listed.ok) {
      sendJson(res, 500, { ok: false, error: "Failed to list modules", details: listed.error });
      return true;
    }
    sendJson(res, 200, { ok: true, modules: listed.modules });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String(e) });
  }
  return true;
}
