import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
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
}

export interface PromptPreprocessResult {
  originalPrompt: string;
  finalPrompt: string;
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

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Discover custom markdown slash commands from:
 *   1. `<workspace>/.harness/commands/*.md`
 *   2. `<workspace>/.claude/commands/*.md`
 *   3. `~/.harness/commands/*.md`
 *   4. `~/.claude/commands/*.md`
 */
export async function discoverSlashCommands(workspaceDir: string): Promise<SlashCommandDef[]> {
  const ws = path.resolve(workspaceDir);
  const home = os.homedir();
  const dirs: Array<{ dir: string; scope: "workspace" | "global" }> = [
    { dir: path.join(ws, ".harness", "commands"), scope: "workspace" },
    { dir: path.join(ws, ".claude", "commands"), scope: "workspace" },
    { dir: path.join(home, ".harness", "commands"), scope: "global" },
    { dir: path.join(home, ".claude", "commands"), scope: "global" },
  ];

  const byName = new Map<string, SlashCommandDef>();
  for (const { dir, scope } of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isFile() || !e.name.endsWith(".md")) continue;
        const name = e.name.replace(/\.md$/i, "").toLowerCase();
        if (byName.has(name)) continue;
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
  return Array.from(byName.values());
}

/**
 * Expand a `/command [args]` prompt if a matching markdown template exists.
 */
export async function expandSlashCommand(
  rawPrompt: string,
  workspaceDir: string,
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
  const m = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!m?.[1]) return { matched: false, args: "", expandedPrompt: rawPrompt };

  const cmdName = m[1].toLowerCase();
  const args = (m[2] ?? "").trim();
  const commands = await discoverSlashCommands(workspaceDir);
  const found = commands.find((c) => c.name === cmdName);
  if (!found) {
    return { matched: false, args, expandedPrompt: rawPrompt };
  }

  let expanded: string;
  if (found.template.includes("$ARGUMENTS")) {
    expanded = found.template.replace(/\$ARGUMENTS/g, args || "(none specified)");
  } else if (args) {
    expanded = `${found.template}\n\nUser input: ${args}`;
  } else {
    expanded = found.template;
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
): Promise<{ finalPrompt: string; contexts: ResolvedContextBlock[] }> {
  const root = path.resolve(workspaceDir);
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
    return { finalPrompt: prompt, contexts: [] };
  }

  const contexts: ResolvedContextBlock[] = [];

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
        const st = await stat(candidateAbs);
        if (st.isFile() && st.size <= 250_000) {
          const content = (await readFile(candidateAbs, "utf8")).slice(0, 24_000);
          contexts.push({
            mention: `@${target}`,
            source: path.relative(root, candidateAbs).replaceAll("\\", "/") || target,
            kind: "file",
            content,
          });
          continue;
        }
        if (st.isDirectory()) {
          const entries = await readdir(candidateAbs, { withFileTypes: true });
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
          });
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
    return { finalPrompt: prompt, contexts: [] };
  }

  const header = contexts
    .map((c) => `<context source="${c.source}">\n${c.content}\n</context>`)
    .join("\n\n");

  return {
    finalPrompt: `${header}\n\n${prompt}`,
    contexts,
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
  const { finalPrompt, contexts } = await resolveAtMentions(slash.expandedPrompt, workspaceDir, hooks);
  return {
    originalPrompt: rawPrompt,
    finalPrompt,
    matchedCommand:
      slash.matched && slash.command
        ? { name: slash.command.name, args: slash.args, sourcePath: slash.command.sourcePath }
        : undefined,
    resolvedContexts: contexts,
  };
}
