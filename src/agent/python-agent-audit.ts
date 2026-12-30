import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type PythonAuditSeverity = "high" | "medium" | "low" | "info";

export interface PythonAgentFinding {
  severity: PythonAuditSeverity;
  code: string;
  file: string;
  title: string;
  detail: string;
  recommendation: string;
}

export interface PythonAgentModuleSummary {
  path: string;
  lines: number;
  classes: string[];
  functions: string[];
  capabilities: string[];
}

export interface PythonAgentAuditReport {
  ok: boolean;
  root: string;
  scannedAt: string;
  pythonFileCount: number;
  modules: PythonAgentModuleSummary[];
  findings: PythonAgentFinding[];
  summary: {
    high: number;
    medium: number;
    low: number;
    info: number;
  };
}

export interface PythonSourceFile {
  path: string;
  content: string;
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function extractNames(content: string, kind: "class" | "def"): string[] {
  const pattern = kind === "class" ? /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/gm : /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  return Array.from(content.matchAll(pattern), (match) => match[1])
    .filter((name): name is string => Boolean(name))
    .slice(0, 80);
}

function addFinding(
  findings: PythonAgentFinding[],
  file: string,
  severity: PythonAuditSeverity,
  code: string,
  title: string,
  detail: string,
  recommendation: string,
): void {
  if (!findings.some((item) => item.code === code && item.file === file)) {
    findings.push({ severity, code, file, title, detail, recommendation });
  }
}

function auditSourceFile(file: PythonSourceFile, findings: PythonAgentFinding[]): PythonAgentModuleSummary {
  const rel = normalizePath(file.path);
  const content = file.content;
  const capabilities: string[] = [];
  const classes = extractNames(content, "class");
  const functions = extractNames(content, "def");

  if (/\beval\s*\(/.test(content)) capabilities.push("eval");
  if (/\bexec\s*\(/.test(content)) capabilities.push("exec");
  if (/\bsubprocess\.(run|Popen|call|check_output)\b/.test(content)) capabilities.push("subprocess");
  if (/\bos\.(system|popen|exec[lv]p?)\b/.test(content)) capabilities.push("os command execution");
  if (/\bshutil\.(copy|move|rmtree)\b/.test(content)) capabilities.push("filesystem mutation");
  if (/\bopen\s*\(/.test(content)) capabilities.push("file access");
  if (/\brequests\.(get|post|put|delete|request)\b|urlopen\s*\(/.test(content)) capabilities.push("network access");
  if (/\bjson\.dump\b|write_text\s*\(|write_bytes\s*\(/.test(content)) capabilities.push("persistence");

  if (rel.endsWith("authorization.py")) {
    if (/set_approval_required\s*\(/.test(content)) {
      addFinding(
        findings,
        rel,
        "high",
        "PY_APPROVAL_BOOLEAN_SWITCH",
        "Approval policy is a process-wide boolean",
        "The Python authorization manager can switch between approval and no-approval mode. It does not bind approvals to a tool, target, exact arguments, engagement, expiry, use count, or hash chain.",
        "Keep the default approval path and replace the boolean switch with target/argument-bound, expiring, audited approvals equivalent to the TypeScript command-approval store.",
      );
    }
    if (!/\b(open|Path\([^)]*\)\.write_text|json\.dump|sqlite3|hashlib)\b/.test(content)) {
      addFinding(
        findings,
        rel,
        "medium",
        "PY_APPROVAL_STATE_IN_MEMORY",
        "Approval history is not persisted",
        "Pending, approved, denied, and history lists are instance state. Restarting the Python process loses approvals and audit evidence.",
        "Persist approval records and hash-chained audit events in a restrictive local file or database with atomic writes and least-privilege file permissions.",
      );
    }
    if (/approval_required\s*=\s*False/.test(content)) {
      addFinding(
        findings,
        rel,
        "high",
        "PY_APPROVAL_DEFAULT_DISABLED",
        "Default approval mode appears disabled",
        "The constructor default is approval_required=False or an explicit caller sets it false. This is unsafe for active security operations.",
        "Default to required approval, fail closed when an approver or audit store is unavailable, and require an explicit engagement/scope attestation for any non-interactive execution.",
      );
    }
  }

  if (rel.endsWith("executor.py")) {
    if (/\beval\s*\(/.test(content) && /\b(?:os|sys)\b/.test(content)) {
      addFinding(
        findings,
        rel,
        "high",
        "PY_EVAL_CONTEXT_ESCAPE",
        "eval receives dangerous runtime objects",
        "Passing an empty __builtins__ dictionary does not isolate Python code when os, sys, Path, tempfile, and other rich objects are injected into the evaluation globals. This is not an OS sandbox.",
        "Do not expose arbitrary code execution to model-generated input. Use a fixed-tool/argv runner, container isolation, read-only rootfs, dropped capabilities, resource limits, egress control, and separate target scoping.",
      );
    }
    if (/sys\.path\.insert\s*\(/.test(content)) {
      addFinding(
        findings,
        rel,
        "medium",
        "PY_PATH_INSERT_MODULE_HIJACK",
        "Temporary directory is inserted into sys.path",
        "Inserting a writable execution directory into sys.path can allow imported modules to shadow standard-library or application modules during execution.",
        "Run untrusted code as a separate process with a controlled working directory and no module-path mutation, or avoid dynamic imports from attacker-writable directories.",
      );
    }
    if (/shutil\.copy2\s*\(/.test(content) || /\b__import__\s*\(/.test(content)) {
      addFinding(
        findings,
        rel,
        "medium",
        "PY_FILE_EXECUTION_COPY_IMPORT",
        "File execution copies and imports attacker-controlled code",
        "The executor copies a requested file into a temporary directory and imports its module. File path validation, symlink handling, and post-copy integrity are not enforced by this code.",
        "Resolve and allowlist the exact file, validate its hash/extension, execute with least privilege, and avoid importing files outside an approved read-only source root.",
      );
    }
  }

  if (rel.endsWith("scope.py") || rel.endsWith("session.py")) {
    addFinding(
      findings,
      rel,
      "info",
      "PY_SCOPE_MODULE_PRESENT",
      "Python scope/session module exists",
      "Target scope and session state are implemented in the Python runtime. Verify that scope checks are enforced before every network/tool action and that session state is not used as an authorization token.",
      "Add negative tests for out-of-scope hosts, expired engagements, argument mutation, replay, and missing approval metadata.",
    );
  }

  if (/registry\.py|toolchain/.test(rel) || capabilities.includes("subprocess")) {
    addFinding(
      findings,
      rel,
      "info",
      "PY_TOOLCHAIN_EXECUTION_SURFACE",
      "Python tool/process execution surface",
      `This file exposes process, filesystem, or network capabilities (${capabilities.join(", ") || "metadata only"}). Exact argv construction and target validation must be reviewed against the fixed TypeScript tool manifest.`,
      "Prefer pinned installed binaries, static argument arrays, no shell interpolation, output caps, timeouts, audit logs, and per-tool approval binding.",
    );
  }

  return { path: rel, lines: content.split(/\r?\n/).length, classes, functions, capabilities };
}

export function auditPythonAgentSources(files: PythonSourceFile[]): PythonAgentAuditReport {
  const findings: PythonAgentFinding[] = [];
  const modules = files
    .filter((file) => file.path.endsWith(".py"))
    .map((file) => auditSourceFile(file, findings));

  const severityCounts = { high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) severityCounts[finding.severity] += 1;

  return {
    ok: true,
    root: "lightcode4",
    scannedAt: new Date().toISOString(),
    pythonFileCount: modules.length,
    modules,
    findings,
    summary: severityCounts,
  };
}

export async function auditPythonAgentRoot(rootDir: string): Promise<PythonAgentAuditReport> {
  const agentDir = path.join(rootDir, "lightcode4");
  const files: PythonSourceFile[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth < 0) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__" || entry.name.startsWith(".")) continue;
        await walk(full, depth - 1);
      } else if (entry.isFile() && entry.name.endsWith(".py")) {
        try {
          const content = await readFile(full, "utf8");
          files.push({ path: path.relative(rootDir, full), content });
        } catch {
          // Unreadable files are skipped; route-level callers can report the missing root.
        }
      }
    }
  }

  await walk(agentDir, 3);
  return auditPythonAgentSources(files);
}
