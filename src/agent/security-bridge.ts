/**
 * The single bridge between the harness and the Python `lightcode4` scan engine.
 *
 * Before this file existed the dashboard had its own Python snippet, the CLI had
 * none, and the agent had no path at all — so scope, approval and unrestricted
 * mode would have been wired three different ways, or silently not wired. Every
 * caller now goes through `runSecurityScan` / `listSecurityModules` here, which
 * means:
 *
 *  - **One scope list.** `.harness/security-scope.json` (the dashboard's
 *    `SecurityScopeStore`) is translated into the regexes the Python
 *    `ScopeManager` actually evaluates. Before this, Python read its own
 *    `lightcode4/data/scope.txt`, which did not exist, and `ScopeManager`
 *    treats an empty rule set as "everything is in scope".
 *  - **Unrestricted mode is gated, not a silent switch.** It requires
 *    `offensiveMode` in that same manifest, which is fail-closed and audited.
 *  - **Approval stays separate from scope.** Enabling unrestricted bypasses
 *    scope and authorization; it does *not* turn off the approval gate. Only an
 *    explicit `approve: true` grants the named actions for that run, and the
 *    Python `_gate` records each decision.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SecurityScopeStore } from "./security-suite.ts";
import { childAllowed, readBreakGlass, securityView } from "./break-glass.ts";

/** The operations the Python registry puts behind `_gate`. */
export const UNRESTRICTED_ACTIONS = [
  "unrestricted_agent",
  "unrestricted_executor",
  "unrestricted_exploit_tool",
] as const;

export type SecuritIntensity = "passive" | "normal" | "aggressive";

export interface SecurityFinding {
  id: string | null;
  module: string | null;
  title: string;
  severity: string;
  cwe: string | null;
  confidence: string | null;
  description: string;
  remediation: string | null;
  refs: string[];
  tags: string[];
}

export interface SecurityScanRequest {
  workspaceDir: string;
  targets: string[];
  intensity?: SecuritIntensity;
  allowActive?: boolean;
  /** Restrict the run to these module names. */
  only?: string[];
  /** Ask for scope + authorization bypass. Only honored while a break-glass window is open. */
  unrestricted?: boolean;
  /** Ask to skip the per-action approval gate. Only honored while a window is open. */
  approve?: boolean;
  /** Which actions `approve` grants. Defaults to the selected ones, else all. */
  approveActions?: string[];
  /** Operator code for `unrestricted_executor`. */
  code?: string;
  timeoutMs?: number;
  /** Provenance, so an unattended turn or a subagent cannot inherit a window. */
  unattended?: boolean;
  depth?: number;
}

export interface ScopeRuleSet {
  /** Regexes handed to the Python `ScopeManager` as include rules. */
  allow: string[];
  deny: string[];
  /** Authorized hosts after expiry filtering. */
  hosts: string[];
  expired: string[];
  /** Stored hosts that are not addresses at all (legacy corruption), skipped. */
  invalid: string[];
  /** True when nothing authorizes, so the scan must deny every target. */
  failClosed: boolean;
  offensiveMode: boolean;
  /** Set when the old `offensiveMode: true` flag is still in the manifest but grants nothing. */
  legacyOffensiveFlag?: boolean;
  source: string;
}

export interface SecurityScanOutcome {
  ok: boolean;
  refused?: "no-break-glass" | "window-not-transferable";
  /** The window the decision was made under, when there was one. */
  breakGlass?: { active: boolean; expired?: boolean; expiresAt?: string; id?: string };
  /** True when the open window itself waived the approval gate. */
  approvalBypass?: boolean;
  error?: string;
  code: number;
  results: Array<{ target: string; findings: SecurityFinding[] }>;
  errors: string[];
  unrestricted: boolean;
  scopeBypassed: boolean;
  approvalRequired: boolean;
  approvedActions: string[];
  scope: ScopeRuleSet;
  durationMs: number;
  stderr?: string;
}

export interface SecurityModuleInfo {
  name: string;
  category: string;
  description: string;
  passive: boolean;
  targets: string;
  intensity: string;
}

/**
 * A pattern that matches nothing. Used when the scope manifest authorizes no
 * host: an empty rule set means "allow everything" to `ScopeManager`, so the
 * fail-closed direction has to be expressed as a rule that never matches.
 */
export const SCOPE_DENY_ALL_PATTERN = "(?!x)x";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Turn one authorized host into the pattern `ScopeManager.is_in_scope` tests with `.search(host)`. */
export function hostToScopePattern(host: string): string {
  const h = String(host).trim().toLowerCase();
  if (h.startsWith("*.")) {
    return `(^|\\.)${escapeRegex(h.slice(2))}$`;
  }
  return `^${escapeRegex(h)}$`;
}

export function resolvePythonBin(workspaceDir: string): string {
  const venvPy = join(workspaceDir, ".harness", "venv", "bin", "python3");
  return existsSync(venvPy) ? venvPy : "python3";
}

/**
 * Read the dashboard's scope manifest and express it as Python scope rules.
 * Expired authorizations are dropped; an empty result is fail-closed.
 *
 * Manifests written by older builds can contain a host that is punctuation only
 * (`":"`, a mangled `::1`). Such a rule authorizes nothing real while hiding the
 * fact that IPv6 loopback is not covered, so it is reported, not enforced.
 */
export async function loadScopeRules(workspaceDir: string): Promise<ScopeRuleSet> {
  const store = new SecurityScopeStore(workspaceDir);
  const manifest = await store.loadManifest();
  const now = Date.now();
  const allow: string[] = [];
  const hosts: string[] = [];
  const expired: string[] = [];
  const invalid: string[] = [];

  for (const entry of manifest.entries) {
    const host = String(entry?.host ?? "").trim();
    if (!host) continue;
    if (/^[.:]+$/.test(host)) {
      invalid.push(host);
      continue;
    }
    if (typeof entry.expiresAt === "number" && entry.expiresAt <= now) {
      expired.push(host);
      continue;
    }
    hosts.push(host);
    allow.push(hostToScopePattern(host));
  }

  const failClosed = allow.length === 0;
  if (failClosed) allow.push(SCOPE_DENY_ALL_PATTERN);

  return {
    allow,
    deny: [],
    hosts,
    expired,
    invalid,
    failClosed,
    // The manifest's old boolean is inert: the window is the only truth.
    offensiveMode: securityView((await readBreakGlass(workspaceDir)).profile).unrestricted,
    legacyOffensiveFlag: manifest.offensiveMode === true,
    source: join(workspaceDir, ".harness", "security-scope.json"),
  };
}

export function runPythonJson(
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

const MODULES_SCRIPT = [
  "import json, sys",
  "payload = json.loads(sys.stdin.read() or '{}')",
  "sys.path.insert(0, payload['workspaceDir'])",
  "import lightcode4.modules  # register built-in modules",
  "from lightcode4.registry import list_modules",
  "mods = list_modules()",
  "print(json.dumps([{'name': m.name, 'category': m.category, 'description': m.description,",
  "                   'passive': m.passive, 'targets': m.targets, 'intensity': m.intensity} for m in mods]))",
].join("\n");

const SCAN_SCRIPT = [
  "import asyncio, json, sys",
  "payload = json.loads(sys.stdin.read() or '{}')",
  "sys.path.insert(0, payload['workspaceDir'])",
  "import lightcode4.modules  # register built-in modules",
  "from lightcode4.config import Config",
  "from lightcode4.engine import ScanEngine",
  "",
  "def project(f):",
  "    sev = getattr(f, 'severity', None)",
  "    return {",
  "        'id': getattr(f, 'id', None),",
  "        'module': getattr(f, 'module', None) or (getattr(f, 'type', None).value if hasattr(getattr(f, 'type', None), 'value') else None),",
  "        'title': getattr(f, 'title', ''),",
  "        'severity': sev.value if hasattr(sev, 'value') else str(sev),",
  "        'cwe': getattr(f, 'cwe', None),",
  "        'confidence': getattr(f, 'confidence', None),",
  "        'description': getattr(f, 'description', ''),",
  "        'remediation': getattr(f, 'remediation', None),",
  "        'refs': getattr(f, 'refs', None) or getattr(f, 'references', []) or [],",
  "        'tags': getattr(f, 'tags', []) or [],",
  "    }",
  "",
  "async def main():",
  "    cfg = Config()",
  "    cfg.intensity = payload.get('intensity') or cfg.intensity",
  "    cfg.allow_active = bool(payload.get('allowActive', False))",
  "    only = list(payload.get('only') or [])",
  "    if only:",
  "        cfg.only = only",
  "    # Scope comes from the dashboard manifest, never from a permissive default.",
  "    cfg.scope_allow = list(payload.get('scopeAllow') or [])",
  "    cfg.scope_deny = list(payload.get('scopeDeny') or [])",
  "    cfg.unrestricted_allow_arbitrary_code = bool(payload.get('allowArbitraryCode', False))",
  "    code = payload.get('code')",
  "    if code and cfg.unrestricted_allow_arbitrary_code:",
  "        cfg.unrestricted_code = code",
  "    engine = ScanEngine(cfg)",
  "    if payload.get('unrestricted'):",
  "        engine.enable_unrestricted_mode(",
  "            scope_bypass=bool(payload.get('bypassScope', True)),",
  "            authorization_bypass=bool(payload.get('bypassAuthorization', True)),",
  "            execution_time=payload.get('executionTime'),",
  "        )",
  "        # Approval is a separate switch from the bypass: only an explicit",
  "        # operator approval grants these actions for this run.",
  "        approved = list(payload.get('approveActions') or [])",
  "        if approved:",
  "            engine.approve_actions(approved)",
  "    results = await engine.scan_from_strings(payload.get('targets') or [])",
  "    out = []",
  "    for target, findings in results:",
  "        out.append({",
  "            'target': getattr(target, 'url', '') or getattr(target, 'host', ''),",
  "            'findings': [project(f) for f in findings],",
  "        })",
  "    print(json.dumps({",
  "        'ok': True,",
  "        'scanId': payload.get('scanId'),",
  "        'unrestricted': engine.is_unrestricted_mode(),",
  "        'scopeBypassed': engine.is_scope_bypassed(),",
  "        'approvalRequired': bool(cfg.unrestricted_approval_required),",
  "        'approvedActions': sorted(engine.approved_actions),",
  "        'errors': engine.errors,",
  "        'results': out,",
  "    }))",
  "",
  "asyncio.run(main())",
].join("\n");

/** List the Python scanner's registered modules. */
export async function listSecurityModules(
  workspaceDir: string,
  timeoutMs = 30_000,
): Promise<{ ok: boolean; modules: SecurityModuleInfo[]; error?: string }> {
  const pythonCmd = resolvePythonBin(workspaceDir);
  const { code, stdout, stderr } = await runPythonJson(
    pythonCmd,
    MODULES_SCRIPT,
    workspaceDir,
    { workspaceDir },
    timeoutMs,
  );
  if (code !== 0) {
    return { ok: false, modules: [], error: (stderr || `exit ${code}`).slice(-2000) };
  }
  try {
    const parsed = JSON.parse(stdout.trim().split("\n").pop() || "[]") as SecurityModuleInfo[];
    return { ok: true, modules: Array.isArray(parsed) ? parsed : [] };
  } catch (e) {
    return { ok: false, modules: [], error: `Failed to parse modules output: ${String(e)}` };
  }
}

/**
 * Run a scan through the Python engine.
 *
 * Unrestricted mode is refused unless the workspace manifest has
 * `offensiveMode: true`; the refusal is audited by `SecurityScopeStore`. When
 * unrestricted is on with no explicit module list, the three toolchain modules
 * are excluded from the run — sweeping exploit tooling is something an operator
 * asks for by name, not a side effect of widening scope.
 */
export async function runSecurityScan(req: SecurityScanRequest): Promise<SecurityScanOutcome> {
  const started = Date.now();
  const workspaceDir = req.workspaceDir;
  const scope = await loadScopeRules(workspaceDir);
  const base: SecurityScanOutcome = {
    ok: false,
    code: -1,
    results: [],
    errors: [],
    unrestricted: false,
    scopeBypassed: false,
    approvalRequired: true,
    approvedActions: [],
    scope,
    durationMs: 0,
  };

  if (!Array.isArray(req.targets) || req.targets.length === 0) {
    return { ...base, error: "targets array required", durationMs: Date.now() - started };
  }

  const bg = await readBreakGlass(workspaceDir);
  const view = securityView(bg.profile);
  const unrestricted = req.unrestricted === true;
  const guard = childAllowed(bg.profile, { unattended: req.unattended === true, depth: req.depth });
  if (unrestricted) {
    if (!view.unrestricted) {
      return {
        ...base,
        refused: "no-break-glass",
        error:
          bg.expired
            ? `The break-glass window expired at ${bg.profile?.expiresAt}. Issue a new one (\`harness unrestricted --reason "..."\`) to bypass scope.`
            : "No break-glass window is open, so scope bypass is refused. Issue one with `harness unrestricted --reason \"...\"` after confirming authorization for the target.",
        breakGlass: { active: bg.active, expired: bg.expired === true, expiresAt: view.expiresAt, id: view.id },
        durationMs: Date.now() - started,
      };
    }
    if (!guard.ok) {
      return {
        ...base,
        refused: "window-not-transferable",
        error: String(guard.reason),
        breakGlass: { active: bg.active, expiresAt: view.expiresAt, id: view.id },
        durationMs: Date.now() - started,
      };
    }
    // The store gate still audits the allow, so the trail survives the profile.
    const store = new SecurityScopeStore(workspaceDir);
    const check = await store.assertOffensiveAllowed(`python-scan:${req.targets.join(",")}`);
    if (!check.allowed) {
      return {
        ...base,
        refused: "no-break-glass",
        error: check.reason,
        breakGlass: { active: bg.active, expiresAt: view.expiresAt, id: view.id },
        durationMs: Date.now() - started,
      };
    }
  }

  let only = Array.isArray(req.only) ? req.only.map(String).filter(Boolean) : [];
  if (unrestricted && only.length === 0) {
    const listed = await listSecurityModules(workspaceDir);
    if (!listed.ok) {
      return { ...base, error: `Could not list modules: ${listed.error}`, durationMs: Date.now() - started };
    }
    // Sweeping exploit tooling is a named decision in the profile, not an
    // implication of widening scope.
    only = listed.modules
      .map((m) => m.name)
      .filter((name) => view.includeToolchain || !(UNRESTRICTED_ACTIONS as readonly string[]).includes(name));
  }

  const gatedSelected = only.filter((name) => (UNRESTRICTED_ACTIONS as readonly string[]).includes(name));
  const approveActions =
    req.approve === true || view.approvalBypass
      ? (req.approveActions?.length ? req.approveActions.map(String) : gatedSelected.length ? gatedSelected : [...UNRESTRICTED_ACTIONS])
      : [];

  const timeoutMs = req.timeoutMs ?? (unrestricted ? 900_000 : 120_000);
  const pythonCmd = resolvePythonBin(workspaceDir);
  const { code, stdout, stderr } = await runPythonJson(
    pythonCmd,
    SCAN_SCRIPT,
    workspaceDir,
    {
      workspaceDir,
      scanId: `scan_${started.toString(36)}`,
      targets: req.targets.map(String),
      intensity: req.intensity ?? "normal",
      allowActive: req.allowActive === true,
      only,
      scopeAllow: scope.allow,
      scopeDeny: scope.deny,
      unrestricted,
      bypassScope: true,
      bypassAuthorization: true,
      executionTime: unrestricted ? 3_600 : undefined,
      approveActions,
      // Arbitrary source is its own switch in the profile, not a side effect of
      // opening scope: passing code does nothing unless the window says so.
      code: req.code,
      allowArbitraryCode: view.allowArbitraryCode,
    },
    timeoutMs,
  );

  if (code !== 0) {
    return {
      ...base,
      code,
      error: code === 124 ? `Scan timed out after ${timeoutMs}ms` : "Scan failed",
      stderr: (stderr || "").slice(-2000),
      durationMs: Date.now() - started,
    };
  }

  try {
    const data = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
      results?: Array<{ target: string; findings: SecurityFinding[] }>;
      errors?: string[];
      unrestricted?: boolean;
      scopeBypassed?: boolean;
      approvalRequired?: boolean;
      approvedActions?: string[];
    };
    return {
      ok: true,
      code,
      results: Array.isArray(data.results) ? data.results : [],
      errors: Array.isArray(data.errors) ? data.errors : [],
      unrestricted: data.unrestricted === true,
      scopeBypassed: data.scopeBypassed === true,
      approvalRequired: data.approvalRequired !== false,
      approvedActions: Array.isArray(data.approvedActions) ? data.approvedActions : [],
      scope,
      breakGlass: { active: bg.active, expiresAt: view.expiresAt, id: view.id },
      approvalBypass: view.approvalBypass,
      durationMs: Date.now() - started,
    };
  } catch (e) {
    return {
      ...base,
      code,
      error: `Failed to parse scan output: ${String(e)}`,
      stderr: stdout.slice(-2000),
      durationMs: Date.now() - started,
    };
  }
}
