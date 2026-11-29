import { exec, execFile } from "node:child_process";
import path from "node:path";
import type { LLMProvider } from "./types.ts";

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

export async function gitCommit(
  workspaceDir: string,
  message: string,
  stageAll = true,
): Promise<{ ok: boolean; output: string }> {
  const cwd = path.resolve(workspaceDir);
  if (!message.trim()) return { ok: false, output: "Commit message cannot be empty." };
  if (stageAll) {
    const addRes = await execGit(cwd, ["add", "-A"]);
    if (!addRes.ok) return { ok: false, output: addRes.stderr || "git add failed" };
  }
  const commitRes = await execGit(cwd, ["commit", "-m", message.trim()]);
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
