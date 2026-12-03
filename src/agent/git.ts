import { exec, execFile } from "node:child_process";
import path from "node:path";
import type { LLMProvider, ToolDefinition } from "./types.ts";

export interface GitCommitSummary {
  hash: string;
  subject: string;
  relativeTime: string;
}

export interface GitStatusReport {
  isRepo: boolean;
  branch: string;
  staged: string[];
  modified: string[];
  untracked: string[];
  recentCommits: GitCommitSummary[];
}

export interface ShellRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function execGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
      });
    });
  });
}

export async function getGitStatus(workspaceDir: string): Promise<GitStatusReport> {
  const cwd = path.resolve(workspaceDir);
  const check = await execGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") {
    return {
      isRepo: false,
      branch: "",
      staged: [],
      modified: [],
      untracked: [],
      recentCommits: [],
    };
  }

  const [branchRes, statusRes, logRes] = await Promise.all([
    execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    execGit(cwd, ["status", "--porcelain=v1"]),
    execGit(cwd, ["log", "-n", "8", "--pretty=format:%h\t%s\t%cr"]),
  ]);

  const staged: string[] = [];
  const modified: string[] = [];
  const untracked: string[] = [];

  for (const line of statusRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    const file = line.slice(3).trim();
    if (x === "?" && y === "?") {
      untracked.push(file);
    } else {
      if (x !== " ") staged.push(file);
      if (y !== " ") modified.push(file);
    }
  }

  const recentCommits: GitCommitSummary[] = logRes.stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((line) => {
      const [hash = "", subject = "", relativeTime = ""] = line.split("\t");
      return { hash, subject, relativeTime };
    });

  return {
    isRepo: true,
    branch: branchRes.stdout.trim() || "HEAD",
    staged,
    modified,
    untracked,
    recentCommits,
  };
}

export async function getGitDiff(workspaceDir: string, staged = false): Promise<string> {
  const cwd = path.resolve(workspaceDir);
  const args = staged ? ["diff", "--cached"] : ["diff"];
  const res = await execGit(cwd, args);
  return res.stdout;
}

export async function generateAiCommitMessage(
  provider: LLMProvider,
  workspaceDir: string,
  model?: string,
): Promise<{ message: string; diffChars: number }> {
  const [stagedDiff, unstagedDiff, status] = await Promise.all([
    getGitDiff(workspaceDir, true),
    getGitDiff(workspaceDir, false),
    getGitStatus(workspaceDir),
  ]);

  const combinedDiff = [stagedDiff, unstagedDiff].filter(Boolean).join("\n").slice(0, 6000);
  const fileSummary = [
    ...status.staged.map((f) => `staged: ${f}`),
    ...status.modified.map((f) => `modified: ${f}`),
    ...status.untracked.map((f) => `new: ${f}`),
  ].join("\n");

  if (!combinedDiff && !fileSummary) {
    return { message: "chore: no pending changes", diffChars: 0 };
  }

  const resp = await provider.complete({
    model,
    temperature: 0.2,
    tools: [],
    systemPrompt:
      "You write concise conventional git commit messages (e.g. 'feat: add live git panel'). Reply ONLY with a single-line commit subject under 72 characters. No quotes, no markdown.",
    messages: [
      {
        role: "user",
        content: `Changed files:\n${fileSummary || "(none)"}\n\nDiff preview:\n${combinedDiff || "(untracked files only)"}`,
      },
    ],
  });

  const clean = resp.content
    .trim()
    .split("\n")[0]!
    .replace(/^["'`]+|["'`]+$/g, "")
    .slice(0, 72);

  return {
    message: clean || "chore: update workspace files",
    diffChars: combinedDiff.length,
  };
}

export const LIGHTCODE4_COAUTHOR_TRAILER =
  "Co-authored-by: LightCode4 <56872536+lightcode4@users.noreply.github.com>";

export function withLightCodeCoAuthor(message: string, coAuthor = true): string {
  const trimmed = message.trim();
  if (!trimmed || !coAuthor) return trimmed;
  const envOverride = (process.env.LIGHTCODE4_COAUTHOR ?? "").trim();
  if (envOverride.toLowerCase() === "off" || envOverride === "0" || envOverride.toLowerCase() === "false") {
    return trimmed;
  }
  const trailer = envOverride || LIGHTCODE4_COAUTHOR_TRAILER;
  if (/co-authored-by:\s*lightcode4/i.test(trimmed) || trimmed.toLowerCase().includes(trailer.toLowerCase())) {
    return trimmed;
  }
  return `${trimmed}\n\n${trailer}`;
}

export async function gitCommit(
  workspaceDir: string,
  message: string,
  stageAll = true,
  opts?: { coAuthor?: boolean },
): Promise<{ ok: boolean; output: string }> {
  const cwd = path.resolve(workspaceDir);
  if (!message.trim()) return { ok: false, output: "Commit message cannot be empty." };
  if (stageAll) {
    const addRes = await execGit(cwd, ["add", "-A"]);
    if (!addRes.ok) return { ok: false, output: addRes.stderr || "git add failed" };
  }
  const finalMessage = withLightCodeCoAuthor(message, opts?.coAuthor !== false);
  const commitRes = await execGit(cwd, ["commit", "-m", finalMessage]);
  return {
    ok: commitRes.ok,
    output: (commitRes.stdout || commitRes.stderr).trim(),
  };
}

export interface GitWorktreeEntry {
  path: string;
  head: string;
  branch: string;
}

export async function gitListBranches(workspaceDir: string): Promise<{
  current: string;
  branches: string[];
}> {
  const cwd = path.resolve(workspaceDir);
  const [cur, list] = await Promise.all([
    execGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    execGit(cwd, ["branch", "--format=%(refname:short)"]),
  ]);
  return {
    current: cur.stdout.trim(),
    branches: list.stdout
      .split("\n")
      .map((b) => b.trim())
      .filter(Boolean),
  };
}

export async function gitCreateBranch(
  workspaceDir: string,
  name: string,
  checkout = true,
): Promise<{ ok: boolean; output: string }> {
  const clean = name.trim();
  if (!clean || /[\s~^:?*\\[]/.test(clean)) {
    return { ok: false, output: "Invalid branch name." };
  }
  const args = checkout ? ["checkout", "-b", clean] : ["branch", clean];
  const res = await execGit(path.resolve(workspaceDir), args);
  return { ok: res.ok, output: (res.stdout || res.stderr).trim() };
}

export async function gitSwitchBranch(
  workspaceDir: string,
  name: string,
): Promise<{ ok: boolean; output: string }> {
  const res = await execGit(path.resolve(workspaceDir), ["checkout", name.trim()]);
  return { ok: res.ok, output: (res.stdout || res.stderr).trim() };
}

export async function gitListWorktrees(workspaceDir: string): Promise<GitWorktreeEntry[]> {
  const res = await execGit(path.resolve(workspaceDir), ["worktree", "list", "--porcelain"]);
  if (!res.ok) return [];
  const entries: GitWorktreeEntry[] = [];
  let cur: Partial<GitWorktreeEntry> = {};
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) {
      if (cur.path) {
        entries.push({ path: cur.path, head: cur.head ?? "", branch: cur.branch ?? "detached" });
      }
      cur = {};
      continue;
    }
    if (line.startsWith("worktree ")) cur.path = line.slice("worktree ".length).trim();
    else if (line.startsWith("HEAD ")) cur.head = line.slice("HEAD ".length).trim().slice(0, 8);
    else if (line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  if (cur.path) {
    entries.push({ path: cur.path, head: cur.head ?? "", branch: cur.branch ?? "detached" });
  }
  return entries;
}

export async function gitCreateWorktree(
  workspaceDir: string,
  branchName: string,
  targetPath?: string,
): Promise<{ ok: boolean; path: string; branch: string; output: string }> {
  const cleanBranch = branchName.trim().replace(/[^\w./-]+/g, "-");
  const root = path.resolve(workspaceDir);
  const wtPath = targetPath
    ? path.resolve(targetPath)
    : path.join(path.dirname(root), `${path.basename(root)}-wt-${cleanBranch.replace(/\//g, "-")}`);
  const res = await execGit(root, ["worktree", "add", "-b", cleanBranch, wtPath]);
  if (!res.ok) {
    // Fallback if branch already exists
    const res2 = await execGit(root, ["worktree", "add", wtPath, cleanBranch]);
    return {
      ok: res2.ok,
      path: wtPath,
      branch: cleanBranch,
      output: (res2.stdout || res2.stderr || res.stderr).trim(),
    };
  }
  return {
    ok: true,
    path: wtPath,
    branch: cleanBranch,
    output: (res.stdout || res.stderr).trim(),
  };
}

export async function gitRemoveWorktree(
  workspaceDir: string,
  worktreePath: string,
): Promise<{ ok: boolean; output: string }> {
  const res = await execGit(path.resolve(workspaceDir), ["worktree", "remove", "--force", worktreePath]);
  return { ok: res.ok, output: (res.stdout || res.stderr).trim() };
}

export async function gitCreatePr(
  workspaceDir: string,
  title: string,
  body = "",
): Promise<{ ok: boolean; output: string }> {
  const cwd = path.resolve(workspaceDir);
  return new Promise((resolve) => {
    execFile(
      "gh",
      ["pr", "create", "--title", title.trim(), "--body", body || "Created via Harness Studio"],
      { cwd, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            output:
              stderr?.trim() ||
              "GitHub CLI (`gh`) not available or not authenticated. Run `gh auth login` or push your branch first.",
          });
        } else {
          resolve({ ok: true, output: stdout.trim() });
        }
      },
    );
  });
}

export function runWorkspaceCommand(
  workspaceDir: string,
  command: string,
  timeoutMs = 30_000,
): Promise<ShellRunResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd: path.resolve(workspaceDir),
        timeout: Math.min(timeoutMs, 60_000),
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          durationMs: Date.now() - startedAt,
        });
      },
    );
  });
}

/* ── Severity-Ranked Code Review ────────────────────────────────────── */

export type ReviewSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface CodeReviewFinding {
  severity: ReviewSeverity;
  file: string;
  line?: number;
  ruleId: string;
  title: string;
  detail: string;
  snippet?: string;
  suggestion: string;
}

export interface CodeReviewReport {
  branch: string;
  baseRef?: string;
  changedFiles: string[];
  addedLines: number;
  removedLines: number;
  counts: Record<ReviewSeverity, number>;
  findings: CodeReviewFinding[];
  summary: string;
}

const SEVERITY_RANK: Record<ReviewSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

interface DiffRule {
  id: string;
  severity: ReviewSeverity;
  pattern: RegExp;
  title: string;
  detail: string;
  suggestion: string;
  redact?: boolean;
}

const CODE_REVIEW_RULES: DiffRule[] = [
  {
    id: "CR-001",
    severity: "critical",
    pattern: /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/,
    title: "Hard-coded secret or private key in diff",
    detail: "A secret token, API key, or private key was added to tracked code.",
    suggestion: "Remove the secret immediately, rotate it if exposed, and load from environment variables or a secret store.",
    redact: true,
  },
  {
    id: "CR-002",
    severity: "critical",
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    title: "Dynamic code execution (eval / new Function)",
    detail: "Executing dynamic strings as code risks remote code execution if untrusted input reaches it.",
    suggestion: "Replace with a safe parser, explicit dispatch table, or JSON.parse.",
  },
  {
    id: "CR-003",
    severity: "critical",
    pattern: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0/,
    title: "TLS certificate verification disabled",
    detail: "Disabling TLS verification exposes HTTPS connections to man-in-the-middle interception.",
    suggestion: "Remove rejectUnauthorized: false and configure trusted CA certificates instead.",
  },
  {
    id: "CR-004",
    severity: "high",
    pattern: /\.innerHTML\s*=|dangerouslySetInnerHTML/,
    title: "Unescaped HTML injection sink",
    detail: "Direct innerHTML / dangerouslySetInnerHTML assignment can introduce XSS if input is not sanitized.",
    suggestion: "Use textContent, DOM element creation, or a strict HTML sanitizer.",
  },
  {
    id: "CR-005",
    severity: "high",
    pattern: /(?:SELECT|INSERT|UPDATE|DELETE)\b[^`'";\n]*\$\{/i,
    title: "Possible SQL injection via template interpolation",
    detail: "Interpolating variables directly into a SQL string can allow SQL injection.",
    suggestion: "Use parameterized queries / prepared statements instead of string interpolation.",
  },
  {
    id: "CR-006",
    severity: "high",
    pattern: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/,
    title: "Empty catch block silently swallows errors",
    detail: "Swallowing exceptions without handling or logging hides failures and complicates debugging.",
    suggestion: "Handle the expected error explicitly or log/rethrow unexpected failures.",
  },
  {
    id: "CR-007",
    severity: "medium",
    pattern: /@ts-ignore|@ts-nocheck/,
    title: "TypeScript safety check suppressed",
    detail: "Suppressing type checks can mask real null/type bugs at runtime.",
    suggestion: "Fix the underlying type mismatch or narrow with a runtime guard instead of @ts-ignore.",
  },
  {
    id: "CR-008",
    severity: "medium",
    pattern: /\bdebugger\b/,
    title: "Leftover debugger statement",
    detail: "A debugger breakpoint statement was introduced in the diff.",
    suggestion: "Remove the debugger statement before merging.",
  },
  {
    id: "CR-009",
    severity: "low",
    pattern: /\b(?:TODO|FIXME|HACK|XXX)\b/,
    title: "Unresolved TODO / FIXME marker added",
    detail: "New code introduces an unfinished TODO/FIXME note.",
    suggestion: "Resolve before merge or track with a linked issue.",
  },
  {
    id: "CR-010",
    severity: "low",
    pattern: /\bconsole\.log\s*\(/,
    title: "Debug console.log added",
    detail: "Temporary console.log statements can clutter production logs.",
    suggestion: "Remove debug logging or replace with structured logger if intentional.",
  },
];

function redactSnippet(line: string, redact?: boolean): string {
  const trimmed = line.trim().slice(0, 140);
  if (!redact) return trimmed;
  return trimmed.replace(/(sk-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+/g, "$1***REDACTED***")
    .replace(/(ghp_[A-Za-z0-9]{4})[A-Za-z0-9]+/g, "$1***REDACTED***")
    .replace(/(AKIA[0-9A-Z]{4})[0-9A-Z]+/g, "$1***REDACTED***");
}

/**
 * Reviews uncommitted workspace changes (or diff against `baseRef`) and returns
 * severity-ranked findings (`critical` -> `high` -> `medium` -> `low` -> `info`).
 */
export async function reviewGitChanges(
  workspaceDir: string,
  opts?: { baseRef?: string },
): Promise<CodeReviewReport> {
  const cwd = path.resolve(workspaceDir);
  const status = await getGitStatus(cwd);
  let diffText = "";
  if (opts?.baseRef?.trim()) {
    const res = await execGit(cwd, ["diff", "--unified=0", `${opts.baseRef.trim()}...HEAD`]);
    diffText = res.stdout;
  } else {
    const unstaged = await execGit(cwd, ["diff", "--unified=0"]);
    const staged = await execGit(cwd, ["diff", "--cached", "--unified=0"]);
    diffText = [staged.stdout, unstaged.stdout].filter(Boolean).join("\n");
  }

  const findings: CodeReviewFinding[] = [];
  const changedFilesSet = new Set<string>();
  const addedPerFile = new Map<string, number>();
  let currentFile = "";
  let currentLine = 0;
  let addedLines = 0;
  let removedLines = 0;

  for (const rawLine of diffText.split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).trim();
      if (currentFile) changedFilesSet.add(currentFile);
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = rawLine.match(/\+(\d+)/);
      currentLine = m ? Number(m[1]) : 1;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const code = rawLine.slice(1);
      addedLines++;
      if (currentFile) {
        addedPerFile.set(currentFile, (addedPerFile.get(currentFile) ?? 0) + 1);
      }
      for (const rule of CODE_REVIEW_RULES) {
        if (rule.pattern.test(code)) {
          findings.push({
            severity: rule.severity,
            file: currentFile || "(unknown)",
            line: currentLine,
            ruleId: rule.id,
            title: rule.title,
            detail: rule.detail,
            snippet: redactSnippet(code, rule.redact),
            suggestion: rule.suggestion,
          });
        }
      }
      currentLine++;
    } else if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
      removedLines++;
    }
  }

  for (const [file, count] of addedPerFile.entries()) {
    if (count > 400) {
      findings.push({
        severity: "medium",
        file,
        ruleId: "CR-SIZE",
        title: `Large diff in single file (+${count} lines)`,
        detail: `${file} adds ${count} lines in a single change, increasing review risk.`,
        suggestion: "Consider splitting into smaller, focused commits or modules.",
      });
    }
  }

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const counts: Record<ReviewSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of findings) counts[f.severity]++;

  const changedFiles = Array.from(changedFilesSet);
  const summary =
    changedFiles.length === 0
      ? "No diff changes to review."
      : `Reviewed ${changedFiles.length} file(s) (+${addedLines}/-${removedLines}): ${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low.`;

  return {
    branch: status.branch,
    baseRef: opts?.baseRef,
    changedFiles,
    addedLines,
    removedLines,
    counts,
    findings,
    summary,
  };
}

export const codeReviewTool: ToolDefinition<{ baseRef?: string }> = {
  name: "code_review",
  description:
    "Review current git changes (or diff against an optional baseRef) and report code/security findings ranked by severity (critical -> high -> medium -> low).",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      baseRef: { type: "string", description: "Optional git base branch/ref (e.g. 'main') to diff against HEAD." },
    },
  },
  async execute(args, ctx) {
    const report = await reviewGitChanges(ctx.workspaceDir, { baseRef: args.baseRef });
    if (report.findings.length === 0) {
      return { content: `${report.summary}\nNo issues found.`, metadata: { report } };
    }
    const lines = report.findings.map(
      (f) =>
        `[${f.severity.toUpperCase()}] ${f.file}${f.line ? `:${f.line}` : ""} (${f.ruleId}) — ${f.title}\n  ${f.detail}\n  Fix: ${f.suggestion}${f.snippet ? `\n  Code: ${f.snippet}` : ""}`,
    );
    return {
      content: `${report.summary}\n\n${lines.join("\n\n")}`,
      metadata: { report },
    };
  },
};
