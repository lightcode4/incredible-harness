/**
 * Agent-facing tools for the Python scanner. Thin wrappers over
 * `security-bridge.ts` so the agent cannot reach the engine except through the
 * same scope/approval/unrestricted contract the dashboard and CLI use.
 */
import type { ToolDefinition } from "../types.ts";
import { listSecurityModules, loadScopeRules, runSecurityScan } from "../security-bridge.ts";
import { isUnattended } from "../unattended-guardrail.ts";

export const securityScanTool: ToolDefinition<{
  targets: string[];
  intensity?: "passive" | "normal" | "aggressive";
  allowActive?: boolean;
  only?: string[];
  unrestricted?: boolean;
  approve?: boolean;
  code?: string;
}> = {
  name: "security_scan",
  description:
    "Scan targets with the Python lightcode4 engine. Targets must be authorized in " +
    ".harness/security-scope.json; the scope check is enforced inside the engine. " +
    "`unrestricted: true` bypasses scope and authorization, but only while a break-glass " +
    "window is open (the user issues one with `harness unrestricted --reason \"...\"`, or " +
    "from the dashboard). It does NOT waive approval unless the window itself does: pass " +
    "`approve: true` only when the user has agreed, otherwise the run holds the actions.",
  category: "security",
  dangerous: true,
  parameters: {
    type: "object",
    properties: {
      targets: {
        type: "array",
        items: { type: "string" },
        description: "URLs or hosts to scan, e.g. ['https://example.com', '10.0.0.5:443'].",
      },
      intensity: { type: "string", enum: ["passive", "normal", "aggressive"], description: "Scan intensity (default normal)." },
      allowActive: { type: "boolean", description: "Allow modules that send active probes." },
      only: { type: "array", items: { type: "string" }, description: "Restrict to these module names." },
      unrestricted: {
        type: "boolean",
        description: "Bypass scope/authorization and raise the intensity ceiling. Needs an open break-glass window.",
      },
      approve: {
        type: "boolean",
        description: "Operator consent for gated actions (unrestricted_executor/agent/exploit_tool) in this run.",
      },
      code: { type: "string", description: "Python source for unrestricted_executor when that module is selected." },
    },
    required: ["targets"],
  },
  async execute(args, ctx) {
    const outcome = await runSecurityScan({
      workspaceDir: ctx.workspaceDir,
      targets: args.targets.map(String),
      intensity: args.intensity,
      allowActive: args.allowActive === true,
      only: Array.isArray(args.only) ? args.only.map(String) : [],
      unrestricted: args.unrestricted === true,
      approve: args.approve === true,
      code: typeof args.code === "string" ? args.code : undefined,
      // The agent runs inside the same turn, so the window's unattended and
      // subagent guards apply to it exactly as they apply to a cron job.
      unattended: isUnattended(ctx.trigger),
      depth: ctx.depth,
    });

    if (outcome.refused) {
      return {
        content: `Refused: ${outcome.error}`,
        isError: true,
        data: { refused: outcome.refused, breakGlass: outcome.breakGlass, scope: outcome.scope },
      };
    }
    if (!outcome.ok) {
      return { content: `Scan failed: ${outcome.error ?? "unknown error"}`, isError: true };
    }

    const lines: string[] = [];
    for (const r of outcome.results) {
      lines.push(`${r.target} — ${r.findings.length} finding(s)`);
      for (const f of r.findings) {
        lines.push(`  [${f.severity.toUpperCase()}] ${f.title} (${f.module ?? "?"}${f.cwe ? `, ${f.cwe}` : ""})`);
      }
    }
    if (!outcome.results.length) lines.push("No targets survived the scope check.");
    lines.push(
      `mode: ${outcome.unrestricted ? "unrestricted (scope bypassed)" : "scoped"}; ` +
        `approval: ${outcome.approvalBypass ? "bypassed by the open window" : outcome.approvalRequired ? "required" : "not required"}` +
        (outcome.approvedActions.length ? `; approved: ${outcome.approvedActions.join(", ")}` : ""),
    );
    if (outcome.errors.length) {
      lines.push("held/skipped:");
      for (const e of outcome.errors) lines.push(`  ${e}`);
    }

    const heldOnly =
      outcome.results.every((r) => r.findings.length === 0) &&
      outcome.errors.some((e) => e.includes("held for approval"));

    return {
      content: lines.join("\n"),
      isError: heldOnly,
      data: {
        unrestricted: outcome.unrestricted,
        scopeBypassed: outcome.scopeBypassed,
        approvalRequired: outcome.approvalRequired,
        approvalBypass: outcome.approvalBypass === true,
        breakGlass: outcome.breakGlass,
        approvedActions: outcome.approvedActions,
        errors: outcome.errors,
        findings: outcome.results.flatMap((r) => r.findings),
      },
    };
  },
};

export const securityScopeTool: ToolDefinition<Record<string, never>> = {
  name: "security_scope",
  description:
    "Show the scope rules the Python scanner will enforce (from .harness/security-scope.json), " +
    "the offensive-mode state, and list the scanner's modules. Use before scanning to check " +
    "whether a target is authorized.",
  category: "security",
  readOnly: true,
  parameters: { type: "object", properties: {}, required: [] },
  async execute(_args, ctx) {
    const scope = await loadScopeRules(ctx.workspaceDir);
    const listed = await listSecurityModules(ctx.workspaceDir);
    const lines = [
      `scope source: ${scope.source}`,
      `offensive mode: ${scope.offensiveMode ? "ON" : "off (unrestricted scans are refused)"}`,
      `authorized hosts: ${scope.hosts.join(", ") || "none"}`,
      scope.expired.length ? `expired: ${scope.expired.join(", ")}` : "",
      scope.invalid.length ? `invalid (skipped): ${scope.invalid.join(", ")}` : "",
      scope.failClosed ? "fail-closed: no unexpired host, every target will be refused" : "",
      `patterns: ${scope.allow.join(" , ")}`,
      "",
    ].filter(Boolean);
    if (listed.ok) {
      lines.push(`${listed.modules.length} module(s): ${listed.modules.map((m) => m.name).join(", ")}`);
    } else {
      lines.push(`module list unavailable: ${listed.error}`);
    }
    return {
      content: lines.join("\n"),
      isError: listed.ok ? false : true,
      data: { scope, modules: listed.modules },
    };
  },
};

export function createSecurityTools(): ToolDefinition[] {
  return [securityScanTool as unknown as ToolDefinition, securityScopeTool as unknown as ToolDefinition];
}
