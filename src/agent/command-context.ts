import { execFile } from "node:child_process";
import { readdir, readFile, realpath as fsRealpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface SlashCommandDef {
  name: string;
  trigger: string;
  description: string;
  template: string;
  sourcePath: string;
  scope: "workspace" | "global";
}

export interface MentionProviderInfo {
  trigger: string;
  label: string;
  description: string;
  kind: "git" | "state" | "rules" | "web" | "tool" | "file";
}

export const BUILT_IN_MENTION_PROVIDERS: MentionProviderInfo[] = [
  { trigger: "@git", label: "@git", description: "Git status, branch & last 12 commits", kind: "git" },
  { trigger: "@diff", label: "@diff", description: "Uncommitted & staged git diff", kind: "git" },
  { trigger: "@commit", label: "@commit", description: "Recent git commit log with stats", kind: "git" },
  { trigger: "@state", label: "@state", description: "Live STATE.md & .harness/task.md progress", kind: "state" },
  { trigger: "@rules", label: "@rules", description: "Project rules (lightcode4.md / AGENTS.md / CLAUDE.md)", kind: "rules" },
  { trigger: "@repo", label: "@repo", description: "Hydrated repo map (.harness/repo-map.md)", kind: "rules" },
  { trigger: "@browser", label: "@browser", description: "Active Built-in Browser URL, title & console errors", kind: "tool" },
  { trigger: "@github", label: "@github", description: "Connected GitHub account & repo context", kind: "tool" },
  { trigger: "@https://", label: "@https://...", description: "Fetch live web page or docs URL into context", kind: "web" },
];

export interface ResolvedContextBlock {
  mention: string;
  source: string;
  kind: string;
  content: string;
  /**
   * Absolute, real path of the file/folder the block came from, when there is one.
   * Carried so the model can act on the file with tools (`read_file`, `edit_file`)
   * instead of only having been handed its text — a content block with no path is
   * information the agent cannot use.
   */
  path?: string;
  /** True when `content` is a prefix and the block says so in-band. */
  truncated?: boolean;
}

/** A mention that resolved to nothing, with the reason, so the UI can say why. */
export interface RejectedMention {
  mention: string;
  reason: string;
}

export interface PromptPreprocessResult {
  originalPrompt: string;
  finalPrompt: string;
  /** Mentions that were refused, e.g. a symlink pointing outside the workspace. */
  rejectedMentions?: RejectedMention[];
  matchedCommand?: {
    name: string;
    args: string;
    sourcePath: string;
  };
  resolvedContexts: ResolvedContextBlock[];
}

export interface MentionResolverHooks {
  getBrowserContext?: () => Promise<string | null> | string | null;
  getGitHubContext?: () => Promise<string | null> | string | null;
  getMcpContext?: (serverName?: string) => Promise<string | null> | string | null;
  fetchImpl?: typeof fetch;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      meta[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return { meta, body: m[2]!.trim() };
}

function execGitSafe(cwd: string, args: string[], timeout = 3500): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout, maxBuffer: 512 * 1024 }, (err, out) => {
      resolve(!err ? out.trim() : "");
    });
  });
}

/**
 * Heuristic binary sniff on a string already decoded as UTF-8: a NUL byte or a
 * heavy share of replacement characters means we are looking at bytes, not text.
 */
export function looksBinary(text: string): boolean {
  if (text.includes("\u0000")) return true;
  const sample = text.slice(0, 8000);
  if (!sample.length) return false;
  let bad = 0;
  for (const ch of sample) if (ch === "\uFFFD") bad += 1;
  return bad / sample.length > 0.02;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export const BUILT_IN_SLASH_COMMANDS: SlashCommandDef[] = [
  {
    name: "ship",
    trigger: "/ship",
    description: "Run tests/typecheck, review diff for real logic bugs, commit with LightCode⁴ attribution, push, and open/update PR",
    scope: "global",
    sourcePath: "builtin:/ship",
    template: [
      "Execute the LightCode⁴ `/ship` release pipeline for the current branch:",
      "1. Run `git status` and `git diff` to inspect all uncommitted and unpushed changes.",
      "2. Run the project's test suite and typecheck/build commands. Fix any failures before proceeding.",
      "3. Perform a focused code review on the diff — skip trivial lint/compiler-caught noise and check specifically for logic bugs, race conditions, security regressions, or leaked secrets.",
      "4. Stage relevant files (never commit secrets or `.env`), write a clear conventional commit message with the trailer `Co-authored-by: LightCode4 <56872536+lightcode4@users.noreply.github.com>`, and push the branch.",
      "5. If on a feature branch (not main/master) and `gh` CLI is authenticated, open or update the Pull Request with a concise summary and test results.",
      "Additional instructions: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "init",
    trigger: "/init",
    description: "Analyze this repository and generate or update AGENTS.md & lightcode4.md with build, test, and architecture rules",
    scope: "global",
    sourcePath: "builtin:/init",
    template: [
      "Analyze this repository (package manifests, directory structure, test runners, linters, CI workflows, and existing docs) and create or update `AGENTS.md` (and `lightcode4.md` if absent) with concise, actionable engineering instructions:",
      "- Project overview & tech stack",
      "- Exact build, test, lint, and dev server commands",
      "- Key architectural boundaries & conventions",
      "- Files/directories that must not be modified recklessly",
      "Additional focus: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "swarm",
    trigger: "/swarm",
    description: "Start a shared-board multi-agent /swarm with named workers, file-ownership claims, and @mention handoffs",
    scope: "global",
    sourcePath: "builtin:/swarm",
    template: [
      "Coordinate a LightCode⁴ `/swarm` multi-agent execution for the goal below:",
      "1. Call `swarm_init` with a clear title and acceptance criteria.",
      "2. Partition the work into clean, non-overlapping file-ownership slices and call `swarm_register` for each named worker (e.g. `backend`, `frontend`, `verifier`).",
      "3. Spawn isolated subagents (`spawn_subagent` with `worktree` when editing in parallel) and track progress via `swarm_post` / `swarm_read`.",
      "4. Verify integration, run tests, and summarize the final result.",
      "Goal: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "rc",
    trigger: "/rc",
    description: "Enable Mobile Remote Control (/rc) to monitor live turns, approve/deny commands, and steer LightCode⁴ from your phone",
    scope: "global",
    sourcePath: "builtin:/rc",
    template: [
      "The user wants to start or inspect LightCode⁴ Mobile Remote Control (`/rc`).",
      "Explain that Mobile Remote Control is available at `POST /api/rc/start` (returning LAN/Tailscale pairing URLs for `/rc?token=...` where their phone can monitor live turns, approve/deny pending commands, and send prompts) and `POST /api/rc/stop` to revoke the pairing token immediately.",
      "Additional note: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "create-plugin",
    trigger: "/create-plugin",
    description: "Creator Mode: build and hot-mount a live composable UI widget or custom tool plugin into .harness/plugins/ without restarting",
    scope: "global",
    sourcePath: "builtin:/create-plugin",
    template: [
      "Creator Mode — build a self-contained, polished interactive UI widget or custom plugin for the user and hot-install it immediately using `creator_install_plugin`:",
      "- Design a clean dark-mode HTML/CSS/JS widget (zero external CDN dependencies so it works offline).",
      "- Call `creator_install_plugin` with `name`, `description`, and `widgetHtml` (and optional `commandTemplate`) so it mounts live in the Artifacts panel right away.",
      "User request: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "loop",
    trigger: "/loop",
    description: "Start a 30-day persistent autonomous loop or recurring check (e.g. '/loop every 15m watch CI and fix failures')",
    scope: "global",
    sourcePath: "builtin:/loop",
    template: [
      "Configure or execute a persistent autonomous `/loop` task (persists up to 30 days in LightCode⁴ Automations):",
      "- Parse the desired interval/cadence and recurring goal from the user input below.",
      "- Register it via LightCode⁴'s automation/loop system (`POST /api/loop` or scheduled task) or run an iterative verify-and-fix loop until all checks pass.",
      "- Report the loop schedule, expiration window (30 days), and how to pause/cancel it.",
      "Loop request: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "reload-skills",
    trigger: "/reload-skills",
    description: "Hot-reload workspace, global, and MCP server-bundled skills without restarting LightCode⁴",
    scope: "global",
    sourcePath: "builtin:/reload-skills",
    template: [
      "Hot-reload all workspace, global, and MCP server-bundled skills immediately (without restarting LightCode⁴) and report the refreshed skill count and any newly discovered `/server:skill` entries.",
      "Additional note: $ARGUMENTS",
    ].join("\n"),
  },
];

/**
 * Discover custom markdown slash commands from:
 *   1. `<workspace>/.harness/commands/*.md`
 *   2. `<workspace>/.claude/commands/*.md`
 *   3. `~/.harness/commands/*.md`
 *   4. `~/.claude/commands/*.md`
 * Built-in commands (`/ship`, `/init`, `/swarm`, `/rc`, `/create-plugin`, `/loop`, `/reload-skills`)
 * and optional MCP server-bundled skills (`/server:skill`) are merged seamlessly.
 */
export async function discoverSlashCommands(
  workspaceDir: string,
  extraCommands: SlashCommandDef[] = [],
): Promise<SlashCommandDef[]> {
  const ws = path.resolve(workspaceDir);
  const home = os.homedir();
  const dirs: Array<{ dir: string; scope: "workspace" | "global" }> = [
    { dir: path.join(ws, ".harness", "commands"), scope: "workspace" },
    { dir: path.join(ws, ".claude", "commands"), scope: "workspace" },
    { dir: path.join(home, ".harness", "commands"), scope: "global" },
    { dir: path.join(home, ".claude", "commands"), scope: "global" },
  ];

  const byName = new Map<string, SlashCommandDef>();
  for (const builtin of BUILT_IN_SLASH_COMMANDS) {
    byName.set(builtin.name, builtin);
  }
  for (const { dir, scope } of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isFile() || !e.name.endsWith(".md")) continue;
        const name = e.name.replace(/\.md$/i, "").toLowerCase();
        const existing = byName.get(name);
        if (existing && !existing.sourcePath.startsWith("builtin:")) continue;
        const abs = path.join(dir, e.name);
        const raw = await readFile(abs, "utf8");
        const { meta, body } = parseFrontmatter(raw);
        if (!body) continue;
        byName.set(name, {
          name,
          trigger: `/${name}`,
          description: meta.description || body.split(/\r?\n/)[0]?.slice(0, 90) || `Run /${name} template`,
          template: body,
          sourcePath: abs,
          scope,
        });
      }
    } catch {
      // optional commands dir
    }
  }
  for (const extra of extraCommands) {
    if (extra.name && !byName.has(extra.name)) {
      byName.set(extra.name, extra);
    }
  }
  return Array.from(byName.values());
}

export interface TemplateVariableValues {
  args?: string;
  selection?: string;
  model?: string;
  date?: string;
}

export const SUPPORTED_TEMPLATE_VARIABLES = [
  { token: "{{args}}", description: "Arguments passed after the /command" },
  { token: "{{branch}}", description: "Current active Git branch name" },
  { token: "{{diff}}", description: "Current uncommitted Git diff (up to 12 KB)" },
  { token: "{{files}}", description: "Modified and untracked files (git status --short)" },
  { token: "{{selection}}", description: "Currently selected text in editor or thread" },
  { token: "{{workspace}}", description: "Workspace folder name" },
  { token: "{{date}}", description: "Current ISO date (YYYY-MM-DD)" },
  { token: "{{model}}", description: "Active model identifier" },
] as const;

function execGitText(workspaceDir: string, gitArgs: string[], maxChars = 12_000): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", gitArgs, { cwd: workspaceDir, timeout: 4000, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) return resolve("");
      const out = String(stdout ?? "").trim();
      resolve(out.length > maxChars ? `${out.slice(0, maxChars)}\n... (truncated)` : out);
    });
  });
}

/**
 * Resolve built-in prompt template variables (`{{args}}`, `{{branch}}`, `{{diff}}`,
 * `{{files}}`, `{{selection}}`, `{{workspace}}`, `{{date}}`, `{{model}}`, and `$ARGUMENTS`).
 * Git commands are executed lazily only when the corresponding tokens appear in the template.
 */
export async function expandTemplateVariables(
  template: string,
  workspaceDir: string,
  vars: TemplateVariableValues = {},
): Promise<{ expanded: string; usedTokens: string[] }> {
  let out = String(template ?? "");
  const used = new Set<string>();
  const argsVal = (vars.args ?? "").trim();
  const selVal = (vars.selection ?? "").trim();
  const modelVal = (vars.model ?? "").trim();
  const dateVal = (vars.date ?? new Date().toISOString().slice(0, 10)).trim();
  const wsName = path.basename(path.resolve(workspaceDir)) || workspaceDir;

  const hasToken = (re: RegExp) => re.test(out);
  const needBranch = hasToken(/\{\{\s*branch\s*\}\}/i);
  const needDiff = hasToken(/\{\{\s*diff\s*\}\}/i);
  const needFiles = hasToken(/\{\{\s*files\s*\}\}/i);

  const [branchOut, diffOut, filesOut] = await Promise.all([
    needBranch ? execGitText(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"], 200) : Promise.resolve(""),
    needDiff ? execGitText(workspaceDir, ["diff"], 12_000) : Promise.resolve(""),
    needFiles ? execGitText(workspaceDir, ["status", "--short"], 4_000) : Promise.resolve(""),
  ]);

  const replaceToken = (re: RegExp, key: string, val: string) => {
    if (re.test(out)) {
      used.add(key);
      out = out.replace(re, () => val);
    }
  };

  replaceToken(/\$ARGUMENTS/g, "$ARGUMENTS", argsVal || "(none specified)");
  replaceToken(/\{\{\s*(?:args|input)\s*\}\}/gi, "{{args}}", argsVal || "(none specified)");
  replaceToken(/\{\{\s*branch\s*\}\}/gi, "{{branch}}", branchOut || "(not a git repo)");
  replaceToken(/\{\{\s*diff\s*\}\}/gi, "{{diff}}", diffOut || "(working tree clean)");
  replaceToken(/\{\{\s*files\s*\}\}/gi, "{{files}}", filesOut || "(no changed files)");
  replaceToken(/\{\{\s*selection\s*\}\}/gi, "{{selection}}", selVal || "(no selection)");
  replaceToken(/\{\{\s*workspace\s*\}\}/gi, "{{workspace}}", wsName);
  replaceToken(/\{\{\s*date\s*\}\}/gi, "{{date}}", dateVal);
  replaceToken(/\{\{\s*model\s*\}\}/gi, "{{model}}", modelVal || "(active model)");

  return { expanded: out, usedTokens: Array.from(used) };
}

/**
 * Expand a `/command [args]` prompt if a matching markdown template, built-in command, or MCP `/server:skill` exists.
 */
export async function expandSlashCommand(
  rawPrompt: string,
  workspaceDir: string,
  extraCommands: SlashCommandDef[] = [],
  vars: TemplateVariableValues = {},
): Promise<{
  matched: boolean;
  command?: SlashCommandDef;
  args: string;
  expandedPrompt: string;
}> {
  const trimmed = rawPrompt.trim();
  if (!trimmed.startsWith("/")) {
    return { matched: false, args: "", expandedPrompt: rawPrompt };
  }
  const m = trimmed.match(/^\/([a-zA-Z0-9_:-]+)(?:\s+([\s\S]*))?$/);
  if (!m?.[1]) return { matched: false, args: "", expandedPrompt: rawPrompt };

  const cmdName = m[1].toLowerCase();
  const args = (m[2] ?? "").trim();
  const commands = await discoverSlashCommands(workspaceDir, extraCommands);
  const found = commands.find((c) => c.name === cmdName);
  if (!found) {
    return { matched: false, args, expandedPrompt: rawPrompt };
  }

  const hasArgPlaceholder =
    found.template.includes("$ARGUMENTS") || /\{\{\s*(?:args|input)\s*\}\}/i.test(found.template);
  const varResult = await expandTemplateVariables(found.template, workspaceDir, {
    ...vars,
    args,
  });
  let expanded = varResult.expanded;
  if (!hasArgPlaceholder && args) {
    expanded = `${expanded}\n\nUser input: ${args}`;
  }

  return {
    matched: true,
    command: found,
    args,
    expandedPrompt: expanded.trim(),
  };
}

async function searchSymbolInWorkspace(workspaceDir: string, symbol: string): Promise<{ file: string; snippet: string } | null> {
  if (!/^[A-Za-z_][A-Za-z0-9_]{2,64}$/.test(symbol)) return null;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defRe = new RegExp(
    `(?:export\\s+)?(?:async\\s+)?(?:function|class|interface|type|const|def|func|struct|trait)\\s+${escaped}\\b`,
  );
  const skip = new Set(["node_modules", ".git", "dist", "build", "release", ".venv", ".harness"]);
  let checked = 0;

  const walk = async (dir: string, depth: number): Promise<{ file: string; snippet: string } | null> => {
    if (depth > 4 || checked > 150) return null;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      if (checked > 150) return null;
      if (skip.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        const hit = await walk(abs, depth + 1);
        if (hit) return hit;
      } else if (e.isFile() && /\.(ts|tsx|js|jsx|py|go|rs)$/i.test(e.name)) {
        checked++;
        try {
          const st = await stat(abs);
          if (st.size > 200_000) continue;
          const raw = await readFile(abs, "utf8");
          const lines = raw.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (defRe.test(lines[i]!)) {
              const snippet = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 28)).join("\n");
              return { file: path.relative(workspaceDir, abs).replaceAll("\\", "/"), snippet };
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return null;
  };
  return walk(workspaceDir, 0);
}

/**
 * Extract & resolve `@mentions` anywhere in a prompt into clean `<context source="...">` blocks.
 */
export async function resolveAtMentions(
  prompt: string,
  workspaceDir: string,
  hooks?: MentionResolverHooks,
): Promise<{ finalPrompt: string; contexts: ResolvedContextBlock[]; rejected: RejectedMention[] }> {
  const root = path.resolve(workspaceDir);
  // Containment is judged on real paths, not on the string the user typed. A
  // lexical check passes for a symlink inside the repo that points at ~/.ssh.
  const realRoot = await fsRealpath(root).catch(() => root);
  const fetchFn = hooks?.fetchImpl ?? fetch;

  // Match @tokens preceded by start-of-string or whitespace/open-paren/backtick (avoids user@email.com!)
  const re = /(?:^|[\s(`])@(https?:\/\/[^\s)`"']+|[A-Za-z0-9_./:-]+)/g;
  const seen = new Set<string>();
  const targets: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    const rawTarget = (m[1] ?? "").replace(/[.,;!?]+$/, "");
    if (!rawTarget || seen.has(rawTarget)) continue;
    seen.add(rawTarget);
    targets.push(rawTarget);
  }

  if (targets.length === 0) {
    return { finalPrompt: prompt, contexts: [], rejected: [] };
  }

  const contexts: ResolvedContextBlock[] = [];
  const rejected: RejectedMention[] = [];

  for (const target of targets.slice(0, 10)) {
    const lower = target.toLowerCase();

    // 1. Git providers (@git, @diff, @commit)
    if (lower === "git" || lower === "commit") {
      const [branch, status, log, diffStat] = await Promise.all([
        execGitSafe(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
        execGitSafe(root, ["status", "--short"]),
        execGitSafe(root, ["log", "-n", "12", "--oneline"]),
        execGitSafe(root, ["diff", "--stat"]),
      ]);
      const content = [
        branch ? `Branch: ${branch}` : "",
        status ? `Status:\n${status}` : "Status: clean working tree",
        diffStat ? `Diff Stat:\n${diffStat}` : "",
        log ? `Recent Commits:\n${log}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (content) contexts.push({ mention: `@${target}`, source: `git:${target}`, kind: "git", content });
      continue;
    }

    if (lower === "diff") {
      const [unstaged, staged] = await Promise.all([
        execGitSafe(root, ["diff"]),
        execGitSafe(root, ["diff", "--cached"]),
      ]);
      const combined = [
        staged ? `=== STAGED DIFF ===\n${staged}` : "",
        unstaged ? `=== UNSTAGED DIFF ===\n${unstaged}` : "",
      ]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 18_000);
      contexts.push({
        mention: `@${target}`,
        source: "git:diff",
        kind: "git",
        content: combined || "(No staged or unstaged git diff)",
      });
      continue;
    }

    // 2. Crash-resilient STATE.md & task.md (@state)
    if (lower === "state") {
      const parts: string[] = [];
      for (const rel of ["STATE.md", path.join(".harness", "task.md")]) {
        try {
          const txt = (await readFile(path.join(root, rel), "utf8")).trim();
          if (txt) parts.push(`### ${rel}\n${txt}`);
        } catch {
          // optional
        }
      }
      if (parts.length > 0) {
        contexts.push({ mention: "@state", source: "STATE.md", kind: "state", content: parts.join("\n\n") });
      }
      continue;
    }

    // 3. Project rules (@rules)
    if (lower === "rules") {
      const parts: string[] = [];
      for (const rel of ["lightcode4.md", "AGENTS.md", "CLAUDE.md", "HARNESS.md", ".cursorrules"]) {
        try {
          const txt = (await readFile(path.join(root, rel), "utf8")).trim();
          if (txt) parts.push(`### ${rel}\n${txt.slice(0, 4000)}`);
        } catch {
          // optional
        }
      }
      if (parts.length > 0) {
        contexts.push({ mention: "@rules", source: "workspace-rules", kind: "rules", content: parts.join("\n\n") });
      }
      continue;
    }

    // 4. Hydrated Repo Map (@repo / @map)
    if (lower === "repo" || lower === "map") {
      try {
        const txt = (await readFile(path.join(root, ".harness", "repo-map.md"), "utf8")).trim();
        if (txt) {
          contexts.push({ mention: `@${target}`, source: ".harness/repo-map.md", kind: "rules", content: txt.slice(0, 12_000) });
        }
      } catch {
        // optional
      }
      continue;
    }

    // 5. Built-in Browser, GitHub, and MCP providers
    if (lower === "browser" && hooks?.getBrowserContext) {
      const txt = await hooks.getBrowserContext();
      if (txt) contexts.push({ mention: "@browser", source: "browser", kind: "tool", content: txt });
      continue;
    }
    if (lower === "github" && hooks?.getGitHubContext) {
      const txt = await hooks.getGitHubContext();
      if (txt) contexts.push({ mention: "@github", source: "github", kind: "tool", content: txt });
      continue;
    }
    if (lower.startsWith("mcp:") && hooks?.getMcpContext) {
      const srv = target.slice(4);
      const txt = await hooks.getMcpContext(srv);
      if (txt) contexts.push({ mention: `@${target}`, source: `mcp:${srv}`, kind: "tool", content: txt });
      continue;
    }

    // 6. Live Web / Docs URL (@https://...)
    if (/^https?:\/\//i.test(target)) {
      try {
        const res = await fetchFn(target, {
          headers: { "User-Agent": "LightCode4-ContextResolver/1.0" },
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const raw = await res.text();
          const cleaned = raw
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 10_000);
          if (cleaned) {
            contexts.push({ mention: `@${target}`, source: target, kind: "web", content: cleaned });
          }
        }
      } catch {
        // ignore unreachable URL
      }
      continue;
    }

    // 7. Local File or Folder inside workspace (@src/app.ts, @src/agent/)
    const candidateAbs = path.resolve(root, target);
    if (isInsideRoot(root, candidateAbs)) {
      try {
        // `realpath` follows symlinks before the containment test, so an @mention
        // of a link cannot pull a file from outside the workspace into the prompt.
        const realAbs = await fsRealpath(candidateAbs);
        if (!isInsideRoot(realRoot, realAbs)) {
          rejected.push({
            mention: `@${target}`,
            reason: "resolves outside the workspace (symlink) — not loaded",
          });
          continue;
        }
        const st = await stat(realAbs);
        if (st.isFile() && st.size <= 250_000) {
          const raw = await readFile(realAbs, "utf8");
          // A binary read as utf8 is noise that looks like content. Refuse and say
          // so, rather than inlining mojibake the model will try to interpret.
          if (looksBinary(raw)) {
            rejected.push({ mention: `@${target}`, reason: "binary file — attach it instead" });
            continue;
          }
          const limit = 24_000;
          const truncated = raw.length > limit;
          const content = truncated
            ? `${raw.slice(0, limit)}\n... [truncated: showing ${limit} of ${raw.length} characters; the rest is on disk at the path above]`
            : raw;
          contexts.push({
            mention: `@${target}`,
            source: path.relative(root, candidateAbs).replaceAll("\\", "/") || target,
            kind: "file",
            content,
            path: realAbs,
            ...(truncated ? { truncated: true } : {}),
          });
          continue;
        }
        if (st.isDirectory()) {
          const entries = await readdir(realAbs, { withFileTypes: true });
          const listing = entries
            .filter((e) => e.name !== "node_modules" && e.name !== ".git")
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
            .slice(0, 80)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            .join("\n");
          contexts.push({
            mention: `@${target}`,
            source: (path.relative(root, candidateAbs).replaceAll("\\", "/") || ".") + "/",
            kind: "folder",
            content: listing || "(empty directory)",
            path: realAbs,
          });
          continue;
        }
        if (st.size > 250_000) {
          rejected.push({ mention: `@${target}`, reason: "larger than 250 KB — read it with a tool instead" });
          continue;
        }
      } catch {
        // Not a file/folder — try symbol fallback below
      }
    }

    // 8. Symbol fallback (@functionName / @ClassName)
    const sym = await searchSymbolInWorkspace(root, target);
    if (sym) {
      contexts.push({
        mention: `@${target}`,
        source: `${sym.file}#${target}`,
        kind: "symbol",
        content: sym.snippet,
      });
    }
  }

  if (contexts.length === 0) {
    return { finalPrompt: prompt, contexts: [], rejected };
  }

  // The path travels with the block: the model can now read, edit or diff the
  // exact file it was handed, instead of only having seen a copy of its text.
  const header = contexts
    .map((c) => {
      const attrs = [`source="${c.source}"`];
      if (c.path) attrs.push(`path="${c.path}"`);
      if (c.truncated) attrs.push(`truncated="true"`);
      return `<context ${attrs.join(" ")}>\n${c.content}\n</context>`;
    })
    .join("\n\n");

  return {
    finalPrompt: `${header}\n\n${prompt}`,
    contexts,
    rejected,
  };
}

/**
 * Full input preprocessing pipeline:
 *   1. Expand `/command` markdown prompt template (if matched)
 *   2. Resolve all `@mentions` into `<context source="...">` blocks at the top of the prompt
 */
export async function preprocessPromptWithCommandsAndMentions(
  rawPrompt: string,
  workspaceDir: string,
  hooks?: MentionResolverHooks,
): Promise<PromptPreprocessResult> {
  const slash = await expandSlashCommand(rawPrompt, workspaceDir);
  const { finalPrompt, contexts, rejected } = await resolveAtMentions(slash.expandedPrompt, workspaceDir, hooks);
  return {
    originalPrompt: rawPrompt,
    finalPrompt,
    rejectedMentions: rejected,
    matchedCommand:
      slash.matched && slash.command
        ? { name: slash.command.name, args: slash.args, sourcePath: slash.command.sourcePath }
        : undefined,
    resolvedContexts: contexts,
  };
}
