import { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  runFullAuditWithLifecycle,
  runSecretDeepScan,
  runDependencyLicenseAudit,
  runLlmAppSecuritySuite,
} from "../agent/security-suite.ts";

interface SecurityScanBody {
  targets: string[];
  modules?: string[];
  intensity?: "passive" | "normal" | "aggressive";
  allowActive?: boolean;
  only?: string[];
  format?: "json" | "text" | "html";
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

function resolvePythonBin(workspaceDir: string): string {
  const venvPy = join(workspaceDir, ".harness", "venv", "bin", "python3");
  return existsSync(venvPy) ? venvPy : "python3";
}

function runPythonJson(
  pythonCmd: string,
  script: string,
  workspaceDir: string,
  stdinPayload?: unknown,
  timeoutMs = 120_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number, stdout: string, stderr: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };

    const proc = spawn(pythonCmd, ["-c", script], {
      cwd: workspaceDir,
      env: { ...process.env, PYTHONPATH: workspaceDir },
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("error", (err) => finish(127, stdout, `Failed to spawn ${pythonCmd}: ${err.message}`));
    proc.on("close", (code) => finish(code ?? 1, stdout, stderr));

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {}
      finish(124, stdout, stderr || `Timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    if (stdinPayload !== undefined) {
      proc.stdin.end(JSON.stringify(stdinPayload));
    } else {
      proc.stdin.end();
    }
  });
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
    const pythonCmd = resolvePythonBin(workspaceDir);
    const script = [
      "import asyncio, json, sys",
      "payload = json.loads(sys.stdin.read() or '{}')",
      "sys.path.insert(0, payload['workspaceDir'])",
      "import lightcode4.modules  # register built-in modules",
      "from lightcode4.config import Config",
      "from lightcode4.engine import ScanEngine",
      "",
      "async def main():",
      "    cfg = Config()",
      "    cfg.intensity = payload.get('intensity', 'normal')",
      "    cfg.allow_active = bool(payload.get('allowActive', False))",
      "    only = payload.get('only') or []",
      "    if only:",
      "        cfg.only = only",
      "    engine = ScanEngine(cfg)",
      "    results = await engine.scan_from_strings(payload.get('targets', []))",
      "    out = []",
      "    for target, findings in results:",
      "        out.append({",
      "            'target': getattr(target, 'url', '') or getattr(target, 'host', ''),",
      "            'findings': [",
      "                {",
      "                    'id': getattr(f, 'id', None),",
      "                    'module': getattr(f, 'module', None) or (getattr(f, 'type', None).value if hasattr(getattr(f, 'type', None), 'value') else None),",
      "                    'title': getattr(f, 'title', ''),",
      "                    'severity': f.severity.value if hasattr(f.severity, 'value') else str(f.severity),",
      "                    'cwe': getattr(f, 'cwe', None),",
      "                    'confidence': getattr(f, 'confidence', None),",
      "                    'description': getattr(f, 'description', ''),",
      "                    'remediation': getattr(f, 'remediation', None),",
      "                    'refs': getattr(f, 'refs', None) or getattr(f, 'references', []),",
      "                    'tags': getattr(f, 'tags', []),",
      "                }",
      "                for f in findings",
      "            ],",
      "        })",
      "    print(json.dumps({'ok': True, 'scanId': payload['scanId'], 'results': out}))",
      "",
      "asyncio.run(main())",
    ].join("\n");

    const { code, stdout, stderr } = await runPythonJson(pythonCmd, script, workspaceDir, {
      workspaceDir,
      scanId,
      intensity,
      allowActive: Boolean(body.allowActive),
      only,
      targets,
    });

    if (code !== 0) {
      sendJson(res, 500, { ok: false, error: "Scan failed", details: stderr.slice(-2000) });
      return true;
    }

    try {
      const lastLine = stdout.trim().split("\n").pop() || "";
      const data = JSON.parse(lastLine) as Record<string, unknown>;
      sendJson(res, 200, { ...data, durationMs: Date.now() - startTime });
    } catch {
      sendJson(res, 500, { ok: false, error: "Failed to parse scan output", raw: stdout.slice(-2000) });
    }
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
    const pythonCmd = resolvePythonBin(workspaceDir);
    const script = [
      "import json, sys",
      "payload = json.loads(sys.stdin.read() or '{}')",
      "sys.path.insert(0, payload['workspaceDir'])",
      "import lightcode4.modules  # register built-in modules",
      "from lightcode4.registry import list_modules",
      "mods = list_modules()",
      "print(json.dumps([{'name': m.name, 'category': m.category, 'description': m.description, 'passive': m.passive, 'targets': m.targets, 'intensity': m.intensity} for m in mods]))",
    ].join("\n");

    const { code, stdout, stderr } = await runPythonJson(pythonCmd, script, workspaceDir, {
      workspaceDir,
    }, 30_000);

    if (code !== 0) {
      sendJson(res, 500, { ok: false, error: "Failed to list modules", details: stderr.slice(-1000) });
      return true;
    }
    try {
      const data = JSON.parse(stdout.trim().split("\n").pop() || "[]");
      sendJson(res, 200, { ok: true, modules: data });
    } catch {
      sendJson(res, 500, { ok: false, error: "Failed to parse modules output" });
    }
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String(e) });
  }
  return true;
}
