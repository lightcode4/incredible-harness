import { exec, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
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

function resolveWorkspaceGitRelPath(workspaceDir: string, rawPath: string): { ok: true; rel: string; abs: string } | { ok: false; error: string } {
  const cwd = path.resolve(workspaceDir);
  const cleaned = String(rawPath || "").trim();
  if (!cleaned) return { ok: false, error: "File path is required." };
  // Handle git rename notation "old -> new" by taking the destination path
  const effective = cleaned.includes(" -> ") ? cleaned.split(" -> ").pop()!.trim() : cleaned;
  const abs = path.resolve(cwd, effective);
  const rel = path.relative(cwd, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, error: "Path must stay inside the workspace." };
  }
  const normalized = rel.split(path.sep).join("/");
  if (normalized === ".git" || normalized.startsWith(".git/")) {
    return { ok: false, error: "Cannot modify internal .git metadata." };
  }
  return { ok: true, rel: normalized, abs };
}

export async function gitStageFile(
  workspaceDir: string,
  relPath?: string,
  all = false,
): Promise<{ ok: boolean; output: string }> {
  const cwd = path.resolve(workspaceDir);
  if (all) {
    const res = await execGit(cwd, ["add", "-A"]);
    return { ok: res.ok, output: (res.stdout || res.stderr || "Staged all changes.").trim() };
  }
  const resolved = resolveWorkspaceGitRelPath(cwd, relPath ?? "");
  if (!resolved.ok) return { ok: false, output: resolved.error };
  const res = await execGit(cwd, ["add", "--", resolved.rel]);
  return { ok: res.ok, output: (res.stdout || res.stderr || `Staged ${resolved.rel}`).trim() };
}

export async function gitUnstageFile(
  workspaceDir: string,
  relPath?: string,
  all = false,
): Promise<{ ok: boolean; output: string }> {
  const cwd = path.resolve(workspaceDir);
  const hasHead = (await execGit(cwd, ["rev-parse", "--verify", "HEAD"])).ok;
  if (all) {
    const res = hasHead
      ? await execGit(cwd, ["reset", "HEAD"])
      : await execGit(cwd, ["rm", "-r", "--cached", "."]);
    return { ok: res.ok, output: (res.stdout || res.stderr || "Unstaged all changes.").trim() };
  }
  const resolved = resolveWorkspaceGitRelPath(cwd, relPath ?? "");
  if (!resolved.ok) return { ok: false, output: resolved.error };
  const res = hasHead
    ? await execGit(cwd, ["reset", "HEAD", "--", resolved.rel])
    : await execGit(cwd, ["rm", "--cached", "--", resolved.rel]);
  return { ok: res.ok, output: (res.stdout || res.stderr || `Unstaged ${resolved.rel}`).trim() };
}

export async function gitDiscardFile(
  workspaceDir: string,
  relPath: string,
  untracked = false,
): Promise<{ ok: boolean; output: string }> {
  const cwd = path.resolve(workspaceDir);
  const resolved = resolveWorkspaceGitRelPath(cwd, relPath);
  if (!resolved.ok) return { ok: false, output: resolved.error };
  const isUntrackedCheck = await execGit(cwd, ["ls-files", "--others", "--exclude-standard", "--", resolved.rel]);
  const reallyUntracked = Boolean(isUntrackedCheck.stdout.trim());
  if (untracked || reallyUntracked) {
    if (!reallyUntracked) {
      return { ok: false, output: `${resolved.rel} is tracked; refusing to delete as untracked.` };
    }
    try {
      await rm(resolved.abs, { recursive: true, force: true });
      return { ok: true, output: `Removed untracked file ${resolved.rel}` };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }
  const res = await execGit(cwd, ["checkout", "--", resolved.rel]);
  return { ok: res.ok, output: (res.stdout || res.stderr || `Discarded changes in ${resolved.rel}`).trim() };
}

export interface GitTeamSyncResult {
  ok: boolean;
  isRepo: boolean;
  committed: boolean;
  pulled: boolean;
  pushed: boolean;
  hasUpstream: boolean;
  files: string[];
  summary: string;
  error?: string;
}

export async function gitTeamSync(
  workspaceDir: string,
  opts?: { actorName?: string; pull?: boolean; push?: boolean },
): Promise<GitTeamSyncResult> {
  const cwd = path.resolve(workspaceDir);
  const check = await execGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") {
    return {
      ok: false,
      isRepo: false,
      committed: false,
      pulled: false,
      pushed: false,
      hasUpstream: false,
      files: [],
      summary: "Workspace is not a Git repository.",
      error: "Workspace is not a Git repository.",
    };
  }

  // Always guarantee .harness/team.key is ignored and never staged/committed.
  const gitignorePath = path.join(cwd, ".gitignore");
  let gitignoreUpdated = false;
  try {
    const existingGi = existsSync(gitignorePath) ? await readFile(gitignorePath, "utf8") : "";
    const hasKeyIgnore = existingGi
      .split(/\r?\n/)
      .some((line) => line.trim() === ".harness/team.key" || line.trim() === ".harness/*.key");
    if (!hasKeyIgnore) {
      const prefix = existingGi.length > 0 && !existingGi.endsWith("\n") ? "\n" : "";
      await writeFile(
        gitignorePath,
        `${existingGi}${prefix}# LightCode4 local team encryption key (never commit)\n.harness/team.key\n`,
        "utf8",
      );
      gitignoreUpdated = true;
    }
  } catch {
    // Non-fatal if .gitignore cannot be written
  }
  await execGit(cwd, ["reset", "HEAD", "--", ".harness/team.key"]);

  const candidatePaths: string[] = [];
  if (existsSync(path.join(cwd, ".harness", "team.json"))) candidatePaths.push(".harness/team.json");
  if (existsSync(path.join(cwd, ".harness", "team-projects"))) candidatePaths.push(".harness/team-projects");

  if (gitignoreUpdated) {
    await execGit(cwd, ["add", "--", ".gitignore"]);
  }
  if (candidatePaths.length > 0) {
    // Force-add only encrypted team state files in case .harness/ is broadly gitignored; team.key is explicitly excluded.
    await execGit(cwd, ["add", "-f", "--", ...candidatePaths]);
    await execGit(cwd, ["reset", "HEAD", "--", ".harness/team.key"]);
  }

  const commitScope = [...candidatePaths, ...(gitignoreUpdated ? [".gitignore"] : [])];
  let committed = false;
  let files: string[] = [];
  if (commitScope.length > 0) {
    const stagedCheck = await execGit(cwd, ["diff", "--cached", "--name-only", "--", ...commitScope]);
    files = stagedCheck.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s && s !== ".harness/team.key");
    if (files.length > 0) {
      const actor = opts?.actorName ? ` (${opts.actorName})` : "";
      const msg = withLightCodeCoAuthor(`chore(team): sync encrypted team state${actor}`);
      const commitRes = await execGit(cwd, ["commit", "-m", msg, "--", ...files]);
      if (!commitRes.ok) {
        const errText = (commitRes.stderr || commitRes.stdout || "Git commit failed").trim();
        return {
          ok: false,
          isRepo: true,
          committed: false,
          pulled: false,
          pushed: false,
          hasUpstream: false,
          files,
          summary: `Team sync commit failed: ${errText}`,
          error: errText,
        };
      }
      committed = true;
    }
  }

  const upstreamRes = await execGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  const hasUpstream = upstreamRes.ok && Boolean(upstreamRes.stdout.trim());
  let pulled = false;
  let pushed = false;

  if (hasUpstream && opts?.pull !== false) {
    const pullRes = await execGit(cwd, ["pull", "--rebase", "--autostash"]);
    if (!pullRes.ok) {
      const errText = (pullRes.stderr || pullRes.stdout || "git pull --rebase failed").trim();
      return {
        ok: false,
        isRepo: true,
        committed,
        pulled: false,
        pushed: false,
        hasUpstream: true,
        files,
        summary: `Pull failed: ${errText}`,
        error: errText,
      };
    }
    pulled = true;
  }

  if (hasUpstream && opts?.push !== false) {
    const pushRes = await execGit(cwd, ["push"]);
    if (!pushRes.ok) {
      const errText = (pushRes.stderr || pushRes.stdout || "git push failed").trim();
      return {
        ok: false,
        isRepo: true,
        committed,
        pulled,
        pushed: false,
        hasUpstream: true,
        files,
        summary: `Push failed: ${errText}`,
        error: errText,
      };
    }
    pushed = true;
  }

  const parts: string[] = [];
  if (committed) parts.push(`committed ${files.length} file${files.length === 1 ? "" : "s"}`);
  else parts.push("no new local team changes");
  if (hasUpstream) {
    if (pulled) parts.push("pulled latest");
    if (pushed) parts.push("pushed to remote");
  } else {
    parts.push("no git remote upstream configured (saved locally)");
  }

  return {
    ok: true,
    isRepo: true,
    committed,
    pulled,
    pushed,
    hasUpstream,
    files,
    summary: `Team Git Sync complete: ${parts.join(", ")}.`,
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

export interface GitWorktreeDiffResult {
  ok: boolean;
  path: string;
  branch: string;
  baseBranch: string;
  aheadCount: number;
  dirtyCount: number;
  files: Array<{ path: string; status: string; additions: number; deletions: number }>;
  stat: string;
  diff: string;
  error?: string;
}

async function resolveRegisteredWorktree(
  workspaceDir: string,
  worktreePath: string,
): Promise<{ rootReal: string; entry: GitWorktreeEntry } | null> {
  const rootReal = await realpath(path.resolve(workspaceDir)).catch(() => path.resolve(workspaceDir));
  const targetReal = await realpath(path.resolve(worktreePath)).catch(() => path.resolve(worktreePath));
  const list = await gitListWorktrees(rootReal);
  for (const entry of list) {
    const entryReal = await realpath(path.resolve(entry.path)).catch(() => path.resolve(entry.path));
    if (entryReal === targetReal) {
      return { rootReal, entry: { ...entry, path: entryReal } };
    }
  }
  return null;
}

/**
 * Computes a complete review diff of an isolated worktree (committed + uncommitted + untracked)
 * relative to the main workspace's current HEAD so the user can review before merging back.
 */
export async function gitWorktreeDiff(
  workspaceDir: string,
  worktreePath: string,
): Promise<GitWorktreeDiffResult> {
  const matched = await resolveRegisteredWorktree(workspaceDir, worktreePath);
  if (!matched) {
    return {
      ok: false,
      path: worktreePath,
      branch: "",
      baseBranch: "",
      aheadCount: 0,
      dirtyCount: 0,
      files: [],
      stat: "",
      diff: "",
      error: "Path is not a registered git worktree of the active workspace.",
    };
  }
  const { rootReal, entry } = matched;
  const [baseBranchRes, baseHeadRes, aheadRes, statusRes] = await Promise.all([
    execGit(rootReal, ["rev-parse", "--abbrev-ref", "HEAD"]),
    execGit(rootReal, ["rev-parse", "HEAD"]),
    execGit(entry.path, ["rev-list", "--count", `${(await execGit(rootReal, ["rev-parse", "HEAD"])).stdout.trim() || "HEAD"}..HEAD`]),
    execGit(entry.path, ["status", "--porcelain"]),
  ]);
  const baseBranch = baseBranchRes.ok ? baseBranchRes.stdout.trim() : "main";
  const baseRef = baseHeadRes.ok && baseHeadRes.stdout.trim() ? baseHeadRes.stdout.trim() : "HEAD";
  const aheadCount = aheadRes.ok ? Number(aheadRes.stdout.trim()) || 0 : 0;

  const porcelainLines = statusRes.ok
    ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : [];
  const dirtyCount = porcelainLines.length;
  const untrackedFiles = porcelainLines
    .filter((l) => l.startsWith("?? "))
    .map((l) => l.slice(3).trim())
    .filter(Boolean);

  const [numstatRes, statRes, diffRes] = await Promise.all([
    execGit(entry.path, ["diff", "--numstat", baseRef]),
    execGit(entry.path, ["diff", "--stat", baseRef]),
    execGit(entry.path, ["diff", baseRef]),
  ]);

  const files: Array<{ path: string; status: string; additions: number; deletions: number }> = [];
  const seen = new Set<string>();
  if (numstatRes.ok) {
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      const parts = line.split("\t");
      if (parts.length >= 3) {
        const additions = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
        const deletions = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
        const fpath = parts.slice(2).join("\t");
        seen.add(fpath);
        files.push({ path: fpath, status: "modified", additions, deletions });
      }
    }
  }
  const extraDiffs: string[] = [];
  for (const uf of untrackedFiles) {
    if (!seen.has(uf)) {
      const abs = path.join(entry.path, uf);
      const text = await readFile(abs, "utf8").catch(() => "");
      const lines = text ? text.split("\n") : [];
      files.push({ path: uf, status: "added", additions: lines.length, deletions: 0 });
      const preview = lines.slice(0, 80).map((l) => `+${l}`).join("\n");
      extraDiffs.push(`--- /dev/null\n+++ b/${uf}\n@@ -0,0 +1,${Math.min(lines.length, 80)} @@\n${preview}`);
    }
  }

  const combinedDiff = [diffRes.ok ? diffRes.stdout.trim() : "", ...extraDiffs]
    .filter(Boolean)
    .join("\n")
    .slice(0, 48_000);

  return {
    ok: true,
    path: entry.path,
    branch: entry.branch,
    baseBranch,
    aheadCount,
    dirtyCount,
    files,
    stat: statRes.ok ? statRes.stdout.trim() : "",
    diff: combinedDiff,
  };
}

/**
 * Commits any dirty changes in the worktree (with LightCode4 attribution), merges the
 * worktree branch cleanly into the main workspace's current branch, aborts safely on
 * conflict, and optionally removes the worktree + temp branch after a clean merge.
 */
export async function gitMergeWorktree(
  workspaceDir: string,
  worktreePath: string,
  opts?: { commitMessage?: string; removeAfter?: boolean },
): Promise<{
  ok: boolean;
  branch: string;
  baseBranch: string;
  merged: boolean;
  removed: boolean;
  conflicts?: boolean;
  output: string;
}> {
  const matched = await resolveRegisteredWorktree(workspaceDir, worktreePath);
  if (!matched) {
    return {
      ok: false,
      branch: "",
      baseBranch: "",
      merged: false,
      removed: false,
      output: "Path is not a registered git worktree of the active workspace.",
    };
  }
  const { rootReal, entry } = matched;
  if (entry.path === rootReal) {
    return {
      ok: false,
      branch: entry.branch,
      baseBranch: entry.branch,
      merged: false,
      removed: false,
      output: "Cannot merge the main workspace into itself.",
    };
  }
  const baseBranchRes = await execGit(rootReal, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseBranch = baseBranchRes.ok ? baseBranchRes.stdout.trim() : "main";

  // Auto-commit dirty changes inside the worktree so nothing is left behind
  const stRes = await execGit(entry.path, ["status", "--porcelain"]);
  if (stRes.ok && stRes.stdout.trim().length > 0) {
    const addRes = await execGit(entry.path, ["add", "-A"]);
    if (!addRes.ok) {
      return {
        ok: false,
        branch: entry.branch,
        baseBranch,
        merged: false,
        removed: false,
        output: `Failed to stage worktree edits: ${addRes.stderr || addRes.stdout}`.trim(),
      };
    }
    const baseMsg = (opts?.commitMessage || `Merge worktree ${entry.branch}`).trim();
    const fullMsg = baseMsg.includes("Co-authored-by:")
      ? baseMsg
      : `${baseMsg}\n\nCo-authored-by: LightCode4 <56872536+lightcode4@users.noreply.github.com>`;
    const commitRes = await execGit(entry.path, ["commit", "-m", fullMsg]);
    if (!commitRes.ok) {
      return {
        ok: false,
        branch: entry.branch,
        baseBranch,
        merged: false,
        removed: false,
        output: `Failed to commit worktree edits: ${commitRes.stderr || commitRes.stdout}`.trim(),
      };
    }
  }

  const mergeRes = await execGit(rootReal, ["merge", "--no-edit", entry.branch]);
  if (!mergeRes.ok) {
    // Keep main workspace clean if there are conflicts
    await execGit(rootReal, ["merge", "--abort"]).catch(() => {});
    return {
      ok: false,
      branch: entry.branch,
      baseBranch,
      merged: false,
      removed: false,
      conflicts: true,
      output: (mergeRes.stderr || mergeRes.stdout || "Merge conflict detected; merge aborted cleanly.").trim(),
    };
  }

  let removed = false;
  if (opts?.removeAfter !== false) {
    const rmRes = await gitRemoveWorktree(rootReal, entry.path);
    removed = rmRes.ok;
    if (removed && entry.branch && entry.branch !== baseBranch && entry.branch !== "detached") {
      await execGit(rootReal, ["branch", "-d", entry.branch]).catch(() => {});
    }
  }

  return {
    ok: true,
    branch: entry.branch,
    baseBranch,
    merged: true,
    removed,
    output: (mergeRes.stdout || mergeRes.stderr || `Merged ${entry.branch} into ${baseBranch}`).trim(),
  };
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
