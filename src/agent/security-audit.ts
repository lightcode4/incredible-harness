import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export type FindingSeverity = "high" | "medium" | "low" | "info";

export interface SecurityFinding {
  id: string;
  ruleId: string;
  category: "secrets" | "injection" | "xss" | "crypto" | "config" | "auth";
  severity: FindingSeverity;
  title: string;
  file: string;
  line: number;
  snippet: string;
  owasp: string;
  remediation: string;
}

export interface SecurityAuditReport {
  workspaceDir: string;
  scannedFiles: number;
  durationMs: number;
  score: number;
  counts: Record<FindingSeverity, number>;
  findings: SecurityFinding[];
  hygieneChecks: Array<{
    id: string;
    label: string;
    passed: boolean;
    detail: string;
  }>;
}

interface StaticRule {
  ruleId: string;
  category: SecurityFinding["category"];
  severity: FindingSeverity;
  title: string;
  owasp: string;
  remediation: string;
  regex: RegExp;
  extensions?: string[];
  redactSnippet?: boolean;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".harness",
  ".venv",
  "venv",
  "__pycache__",
  "coverage",
  "vendor",
]);

const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".go",
  ".java",
  ".php",
  ".html",
  ".vue",
  ".svelte",
  ".json",
  ".yml",
  ".yaml",
  ".env",
]);

const STATIC_RULES: StaticRule[] = [
  {
    ruleId: "SEC-001",
    category: "secrets",
    severity: "high",
    title: "Potential hardcoded API key or private credential",
    owasp: "A02:2021 Cryptographic Failures",
    remediation: "Move credentials to environment variables or a secret manager and rotate any exposed key.",
    regex: /\b(sk-[a-zA-Z0-9_-]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/,
    redactSnippet: true,
  },
  {
    ruleId: "SEC-002",
    category: "secrets",
    severity: "high",
    title: "Private key material embedded in source",
    owasp: "A02:2021 Cryptographic Failures",
    remediation: "Remove private key blocks from source control, add to .gitignore, and load keys at runtime.",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    redactSnippet: true,
  },
  {
    ruleId: "SEC-003",
    category: "injection",
    severity: "high",
    title: "Dynamic code execution via eval() or new Function()",
    owasp: "A03:2021 Injection",
    remediation: "Replace eval()/new Function() with structured parsers (e.g., JSON.parse) or explicit allowlisted handlers.",
    regex: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  },
  {
    ruleId: "SEC-004",
    category: "injection",
    severity: "medium",
    title: "Shell command execution with template interpolation",
    owasp: "A03:2021 Injection",
    remediation: "Prefer execFile/spawn with an explicit argument array instead of interpolating variables into a shell string.",
    regex: /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{/,
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  },
  {
    ruleId: "SEC-005",
    category: "injection",
    severity: "high",
    title: "Potential SQL query string interpolation",
    owasp: "A03:2021 Injection",
    remediation: "Use parameterized queries or prepared statements instead of interpolating values into SQL strings.",
    regex: /`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b[^`]*\$\{[^}]+\}[^`]*`/i,
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  },
  {
    ruleId: "SEC-006",
    category: "xss",
    severity: "medium",
    title: "Unsafe HTML sink (dangerouslySetInnerHTML / document.write)",
    owasp: "A03:2021 Injection (XSS)",
    remediation: "Use textContent or framework auto-escaping; if rich HTML is required, sanitize with a vetted sanitizer like DOMPurify.",
    regex: /\b(?:dangerouslySetInnerHTML|document\.write\s*\()/,
    extensions: [".ts", ".tsx", ".js", ".jsx", ".html"],
  },
  {
    ruleId: "SEC-007",
    category: "crypto",
    severity: "medium",
    title: "TLS certificate verification disabled (rejectUnauthorized: false)",
    owasp: "A02:2021 Cryptographic Failures",
    remediation: "Keep TLS certificate verification enabled in production; configure a trusted CA bundle if using internal certs.",
    regex: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0/,
  },
  {
    ruleId: "SEC-008",
    category: "crypto",
    severity: "low",
    title: "Legacy hash algorithm (MD5/SHA-1) usage",
    owasp: "A02:2021 Cryptographic Failures",
    remediation: "Use SHA-256+ for integrity checks and Argon2id/scrypt/bcrypt for password hashing.",
    regex: /createHash\s*\(\s*["'](?:md5|sha1)["']\s*\)|hashlib\.(?:md5|sha1)\s*\(/i,
  },
  {
    ruleId: "SEC-009",
    category: "config",
    severity: "low",
    title: "Permissive CORS wildcard with credentials or broad origin",
    owasp: "A05:2021 Security Misconfiguration",
    remediation: "Restrict Access-Control-Allow-Origin to explicit trusted origins, especially on authenticated endpoints.",
    regex: /Access-Control-Allow-Origin["']?\s*[:=]\s*["']\*["']/,
  },
  {
    ruleId: "SEC-010",
    category: "auth",
    severity: "medium",
    title: "Hardcoded password or JWT secret literal",
    owasp: "A07:2021 Identification & Authentication Failures",
    remediation: "Load authentication secrets from environment variables with sufficient entropy rather than source literals.",
    regex: /\b(?:jwt_?secret|api_?secret|db_?password|admin_?password)\s*[:=]\s*["'][^"']{6,}["']/i,
    redactSnippet: true,
  },
];

function redactLine(line: string): string {
  return line
    .replace(/\b(sk-[a-zA-Z0-9_-]{4})[a-zA-Z0-9_-]{12,}/g, "$1••••REDACTED••••")
    .replace(/\b(ghp_[a-zA-Z0-9]{4})[a-zA-Z0-9]{12,}/g, "$1••••REDACTED••••")
    .replace(/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{10,}/g, "$1••••REDACTED••••")
    .replace(/(["'])[^"']{8,}(["'])/g, "$1••••REDACTED••••$2")
    .trim()
    .slice(0, 140);
}

/**
 * Run a read-only defensive static security audit on workspace source files.
 * Never modifies files or executes untrusted code.
 */
export async function runDefensiveSecurityAudit(
  workspaceDir: string,
  options: { maxFiles?: number } = {},
): Promise<SecurityAuditReport> {
  const start = Date.now();
  const root = path.resolve(workspaceDir);
  const maxFiles = options.maxFiles ?? 400;
  const findings: SecurityFinding[] = [];
  let scannedFiles = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 8 || scannedFiles >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scannedFiles >= maxFiles) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!CODE_EXTS.has(ext) && entry.name !== ".env") continue;

      let info;
      try {
        info = await stat(full);
      } catch {
        continue;
      }
      if (info.size > 400_000) continue; // skip large bundles/minified assets

      let content: string;
      try {
        content = await readFile(full, "utf8");
      } catch {
        continue;
      }

      scannedFiles++;
      const rel = path.relative(root, full).replace(/\\/g, "/");
      // Skip auditing the scanner's own rule definitions
      if (rel === "src/agent/security-audit.ts") continue;

      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i] ?? "";
        if (!lineText.trim() || lineText.length > 600) continue;
        for (const rule of STATIC_RULES) {
          if (rule.extensions && !rule.extensions.includes(ext)) continue;
          if (!rule.regex.test(lineText)) continue;
          findings.push({
            id: `f_${findings.length + 1}`,
            ruleId: rule.ruleId,
            category: rule.category,
            severity: rule.severity,
            title: rule.title,
            file: rel,
            line: i + 1,
            snippet: rule.redactSnippet ? redactLine(lineText) : lineText.trim().slice(0, 140),
            owasp: rule.owasp,
            remediation: rule.remediation,
          });
          if (findings.length >= 120) return;
        }
      }
    }
  }

  await walk(root, 0);

  // Defensive workspace hygiene checks
  const hygieneChecks: SecurityAuditReport["hygieneChecks"] = [];
  let gitignoreText = "";
  try {
    gitignoreText = await readFile(path.join(root, ".gitignore"), "utf8");
  } catch {}
  hygieneChecks.push({
    id: "hyg-env-ignore",
    label: ".gitignore excludes .env secrets",
    passed: /(^|\n)\s*\.env(\b|\*)/m.test(gitignoreText),
    detail: gitignoreText
      ? "Checked workspace .gitignore for .env pattern."
      : "No .gitignore file found in workspace root.",
  });

  let hasLockfile = false;
  for (const lf of ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
    try {
      await stat(path.join(root, lf));
      hasLockfile = true;
      break;
    } catch {}
  }
  hygieneChecks.push({
    id: "hyg-lockfile",
    label: "Dependency lockfile present",
    passed: hasLockfile,
    detail: hasLockfile
      ? "Lockfile detected for reproducible dependency integrity."
      : "Consider committing a lockfile to pin dependency versions.",
  });

  let hasEnvFile = false;
  try {
    await stat(path.join(root, ".env"));
    hasEnvFile = true;
  } catch {}
  hygieneChecks.push({
    id: "hyg-no-unignored-env",
    label: "No unignored .env file in workspace",
    passed: !hasEnvFile || /(^|\n)\s*\.env(\b|\*)/m.test(gitignoreText),
    detail: hasEnvFile
      ? ".env exists in workspace root — confirm it is gitignored and never committed."
      : "No root .env file detected.",
  });

  const counts: Record<FindingSeverity, number> = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const penalty = counts.high * 15 + counts.medium * 6 + counts.low * 2;
  const score = Math.max(0, Math.min(100, 100 - penalty));

  return {
    workspaceDir: root,
    scannedFiles,
    durationMs: Date.now() - start,
    score,
    counts,
    findings,
    hygieneChecks,
  };
}

export const DEFENSIVE_SECURITY_GUARD_INSTRUCTION = [
  "## DEFENSIVE SECURITY GUARD ACTIVE",
  "Follow secure coding best practices across all edits and reviews:",
  "- Never hardcode API keys, tokens, passwords, or private keys in source files; use environment variables or secret stores.",
  "- Use parameterized queries, strict output escaping/sanitization, and argument arrays (execFile/spawn) instead of shell interpolation.",
  "- Validate and sanitize untrusted inputs at system boundaries and enforce least-privilege access controls.",
  "- Keep TLS verification enabled, use modern cryptography (SHA-256+, Argon2id/scrypt), and flag security risks defensively with concrete patches.",
].join("\n");
