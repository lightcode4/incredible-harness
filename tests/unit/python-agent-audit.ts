import { auditPythonAgentSources } from "../../src/agent/python-agent-audit.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

export function register(th: TestHarness): void {
  th.test("Python audit flags boolean approvals, in-memory state, and eval context escape", () => {
    const report = auditPythonAgentSources([
      {
        path: "lightcode4/agent/authorization.py",
        content: [
          "class AuthorizationManager:",
          "    def __init__(self, approval_required=True):",
          "        self.approval_required = approval_required",
          "        self._pending_approvals = {}",
          "    def set_approval_required(self, required):",
          "        self.approval_required = required",
        ].join("\n"),
      },
      {
        path: "lightcode4/agent/executor.py",
        content: [
          "import os, sys",
          "def execute(code):",
          "    return eval(code, {'__builtins__': {}}, {'os': os, 'sys': sys})",
        ].join("\n"),
      },
    ]);

    const codes = report.findings.map((f) => f.code);
    if (!codes.includes("PY_APPROVAL_BOOLEAN_SWITCH")) throw new Error(`missing approval switch finding: ${codes.join(",")}`);
    if (!codes.includes("PY_APPROVAL_STATE_IN_MEMORY")) throw new Error(`missing persistence finding: ${codes.join(",")}`);
    if (!codes.includes("PY_EVAL_CONTEXT_ESCAPE")) throw new Error(`missing eval finding: ${codes.join(",")}`);
    if (report.summary.high < 2) throw new Error(`expected two high findings, got ${JSON.stringify(report.summary)}`);
    if (report.pythonFileCount !== 2) throw new Error("expected two Python modules");
  });

  th.test("Python audit extracts classes, functions, and capability tags", () => {
    const report = auditPythonAgentSources([
      {
        path: "lightcode4/agent/scope.py",
        content: [
          "class ScopeManager:",
          "    def is_allowed(self, target):",
          "        import subprocess",
          "        subprocess.run(['true'])",
        ].join("\n"),
      },
    ]);

    const mod = report.modules[0];
    if (!mod?.classes.includes("ScopeManager")) throw new Error("class not extracted");
    if (!mod.functions.includes("is_allowed")) throw new Error("function not extracted");
    if (!mod.capabilities.includes("subprocess")) throw new Error("subprocess capability not extracted");
  });
}
