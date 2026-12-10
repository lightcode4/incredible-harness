import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./crash-memory.ts";

/** Bun-only module, resolved at runtime so Node builds and typechecks stay clean. */
const BUN_SQLITE_MODULE = "bun:sqlite";

export type DiscoverySource =
  | "claude"
  | "codex"
  | "cursor"
  | "antigravity"
  | "lightcode4"
  | "markers";

export interface DiscoveredWorkspace {
  path: string;
  name: string;
  exists: boolean;
  sources: DiscoverySource[];
  markers: string[];
  hasGit: boolean;
  gitBranch?: string;
  gitDirtyCount: number;
  lastCommitAt?: number;
  lastCommitSubject?: string;
  lastActivityAt: number;
  score: number;
}

export interface DiscoveryResult {
  projects: DiscoveredWorkspace[];
  missing: DiscoveredWorkspace[];
  filteredNoiseCount: number;
  scannedSources: string[];
  scannedAt: number;
}

export interface HydratedInstructionFile {
  name: string;
  relativePath: string;
  chars: number;
  preview: string;
}

export interface HydratedManifest {
  file: string;
  kind: "node" | "python" | "rust" | "go" | "docker" | "env" | "make";
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: string[];
}

export interface RepoSymbolSummary {
  file: string;
  exports: string[];
  imports: string[];
}

export interface ContextHydrationReport {
  workspaceDir: string;
  projectName: string;
  hydratedAt: number;
  instructions: HydratedInstructionFile[];
  manifests: HydratedManifest[];
  detectedStack: string[];
  commands: {
    dev?: string;
    build?: string;
    test?: string;
    lint?: string;
  };
  repoTree: string;
  fileCount: number;
  symbolFiles: RepoSymbolSummary[];
  totalSymbols: number;
  git: {
    isRepo: boolean;
    branch?: string;
    dirtyCount: number;
    statusPreview: string;
    recentCommits: Array<{ hash: string; date: string; subject: string }>;
  };
  hasLightCodeRules: boolean;
  compactSummary: string;
}

/* ── Smart Noisy-Folder Filtering ── */

const NOISY_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "site-packages",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  ".trash",
  ".npm",
  ".bun",
  ".cargo",
  ".rustup",
  ".pyenv",
  ".nvm",
  ".claude",
  ".claude-mem",
  ".codex",
  ".cursor",
  ".local",
  "library",
  "applications",
  "caches",
  "temp",
  "tmp",
  "empty-window",
]);

const GENERIC_HOME_CONTAINERS = new Set([
  "desktop",
  "documents",
  "downloads",
  "movies",
  "music",
  "pictures",
  "public",
  "projects",
  "code",
  "developer",
  "dev",
  "repos",
  "workspace",
]);

const PROJECT_MARKERS = [
  "lightcode4.md",
  "AGENTS.md",
  "CLAUDE.md",
  "HARNESS.md",
  ".cursorrules",
  ".cursor",
  ".harness",
  ".git",
];

const MANIFEST_FILES = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Dockerfile",
  "docker-compose.yml",
  ".env.example",
  "Makefile",
];

const INSTRUCTION_CANDIDATES = [
  "lightcode4.md",
  "AGENTS.md",
  "CLAUDE.md",
  "HARNESS.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
  "README.md",
];

// A recorded `cwd` is absolute if it is POSIX-absolute ("/...") OR
// Windows-absolute ("C:\\..." / "C:/..."). Agent registries written on Windows
// store native drive paths, so a POSIX-only check would silently drop every
// real workspace there.
function isAbsoluteCwd(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

export function isNoisyWorkspacePath(rawPath: string, homeDir = os.homedir()): boolean {
  const norm = path.resolve(rawPath);
  const home = path.resolve(homeDir);
  if (norm === "/" || norm === home) return true;
  const insideHome = norm.startsWith(home + path.sep);
  // Match POSIX system/temp prefixes against the raw path with separators
  // normalized to "/", so a literal "/private/var/..." is still recognised as
  // noisy even when evaluated on Windows (where path.resolve would rewrite it
  // to a bogus drive-rooted "C:\private\var\...").
  const posixRaw = rawPath.replaceAll("\\", "/");
  // A POSIX registry entry (e.g. "/private/var/...") read on Windows gets
  // path.resolve()'d to a bogus drive-rooted "C:/private/var/..."; strip the
  // leading drive letter so the POSIX prefixes below still match.
  const driveStripped = posixRaw.replace(/^[A-Za-z]:/, "");
  const isPosixSystemPath = (p: string): boolean =>
    p.startsWith("/tmp") ||
    p.startsWith("/private/tmp") ||
    p.startsWith("/private/var/") ||
    p.startsWith("/var/") ||
    p.startsWith("/System") ||
    p.startsWith("/Library") ||
    p.startsWith("/Applications") ||
    p.startsWith("/usr") ||
    p.startsWith("/opt") ||
    p.startsWith("/proc") ||
    p.startsWith("/sys");
  if (!insideHome && (isPosixSystemPath(norm) || isPosixSystemPath(posixRaw) || isPosixSystemPath(driveStripped))) {
    return true;
  }
  if (
    norm.includes("/.gemini/antigravity/brain") ||
    norm.includes("/.gemini/antigravity/browser_sandbox") ||
    norm.includes("/.gemini/antigravity/builtin")
  ) {
    return true;
  }
  const relFromHome = insideHome ? norm.slice(home.length + 1) : norm;
  const parts = relFromHome.split(path.sep).filter(Boolean).map((p) => p.toLowerCase());
  for (const seg of parts) {
    if (NOISY_SEGMENTS.has(seg)) return true;
  }
  return false;
}

async function pathIsDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function execGit(cwd: string, args: string[], timeout = 2800): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout, maxBuffer: 256 * 1024 }, (err, out) => {
      resolve(!err ? out.trim() : "");
    });
  });
}

/* ── Registry Parsers (Claude, Codex, Cursor, Antigravity, LightCode⁴) ── */

/**
 * Resolve a Claude Code encoded project directory name (e.g. `-Users-Apple-Desktop-agent-harness`)
 * back to its true filesystem path by inspecting `.jsonl` transcripts for `cwd` first,
 * then falling back to a filesystem-guided hyphen resolver.
 */
export async function decodeClaudeProjectDir(
  encodedName: string,
  projectDirAbs?: string,
): Promise<string | null> {
  // 1. Prefer exact `cwd` recorded inside Claude Code JSONL transcripts
  if (projectDirAbs) {
    try {
      const files = (await readdir(projectDirAbs)).filter((f) => f.endsWith(".jsonl")).slice(0, 4);
      for (const f of files) {
        try {
          const raw = await readFile(path.join(projectDirAbs, f), "utf8");
          for (const line of raw.split("\n").slice(0, 20)) {
            if (!line.includes('"cwd"')) continue;
            const parsed = JSON.parse(line) as { cwd?: string };
            if (typeof parsed.cwd === "string" && isAbsoluteCwd(parsed.cwd)) {
              return path.resolve(parsed.cwd);
            }
          }
        } catch {
          // continue
        }
      }
    } catch {
      // continue
    }
  }

  // 2. Filesystem-guided hyphen decoder (handles hyphens in folder names like `agent-harness`)
  if (!encodedName.startsWith("-")) return null;
  const tokens = encodedName.slice(1).split("-").filter(Boolean);
  if (tokens.length === 0) return null;

  let current = "/";
  let idx = 0;
  while (idx < tokens.length) {
    let matched = false;
    // Try longest hyphen-joined segment first (up to 5 tokens)
    const maxSpan = Math.min(tokens.length - idx, 5);
    for (let span = maxSpan; span >= 1; span--) {
      const candidateName = tokens.slice(idx, idx + span).join("-");
      const candidatePath = path.join(current, candidateName);
      if (await pathIsDir(candidatePath)) {
        current = candidatePath;
        idx += span;
        matched = true;
        break;
      }
    }
    if (!matched) {
      // Remaining path likely missing/moved: join remaining as single segments
      current = path.join(current, ...tokens.slice(idx));
      break;
    }
  }
  return path.resolve(current);
}

async function scanClaudeRegistry(homeDir: string): Promise<Array<{ dir: string; ts: number }>> {
  const out: Array<{ dir: string; ts: number }> = [];
  const root = path.join(homeDir, ".claude", "projects");
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const abs = path.join(root, e.name);
      const st = await stat(abs).catch(() => null);
      const decoded = await decodeClaudeProjectDir(e.name, abs);
      if (decoded) {
        out.push({ dir: decoded, ts: st?.mtimeMs ?? Date.now() });
      }
    }
  } catch {
    // Claude not installed
  }
  return out;
}

async function scanCodexRegistry(homeDir: string): Promise<Array<{ dir: string; ts: number }>> {
  const out: Array<{ dir: string; ts: number }> = [];
  const codexDir = path.join(homeDir, ".codex");
  if (!(await pathIsDir(codexDir))) return out;

  // 1. Read-only SQLite scan of ~/.codex/state*.sqlite
  try {
    const entries = await readdir(codexDir);
    const dbFiles = entries.filter((f) => /^state.*\.sqlite$/i.test(f));
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    for (const dbFile of dbFiles) {
      const dbPath = path.join(codexDir, dbFile);
      try {
        if (isBun) {
          const mod = (await import(BUN_SQLITE_MODULE)) as {
            Database: new (p: string, opts?: { readonly?: boolean }) => {
              query(sql: string): { all(): Array<{ cwd?: string; u?: number; root_path?: string }> };
              close(): void;
            };
          };
          const db = new mod.Database(dbPath, { readonly: true });
          try {
            const rows = db
              .query("SELECT DISTINCT cwd, MAX(updated_at) as u FROM threads WHERE cwd IS NOT NULL GROUP BY cwd")
              .all();
            for (const r of rows) {
              if (r.cwd) out.push({ dir: path.resolve(r.cwd), ts: (r.u ?? 0) * 1000 || Date.now() });
            }
          } catch {
            // table may vary across Codex versions
          } finally {
            db.close();
          }
        } else {
          const mod = (await import("node:sqlite")) as {
            DatabaseSync: new (p: string, opts?: { readOnly?: boolean }) => {
              prepare(sql: string): { all(): Array<{ cwd?: string; u?: number }> };
              close(): void;
            };
          };
          const db = new mod.DatabaseSync(dbPath, { readOnly: true });
          try {
            const rows = db
              .prepare("SELECT DISTINCT cwd, MAX(updated_at) as u FROM threads WHERE cwd IS NOT NULL GROUP BY cwd")
              .all();
            for (const r of rows) {
              if (r.cwd) out.push({ dir: path.resolve(r.cwd), ts: (r.u ?? 0) * 1000 || Date.now() });
            }
          } catch {
            // ignore schema mismatch
          } finally {
            db.close();
          }
        }
      } catch {
        // ignore locked/unreadable db
      }
    }
  } catch {
    // ignore
  }

  // 2. Scan recent JSONL files under ~/.codex/sessions/
  const sessionsDir = path.join(codexDir, "sessions");
  const walkJsonl = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || out.length > 60) return;
    try {
      const items = await readdir(dir, { withFileTypes: true });
      for (const item of items.slice(-20)) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          await walkJsonl(full, depth + 1);
        } else if (item.isFile() && item.name.endsWith(".jsonl")) {
          try {
            const raw = await readFile(full, "utf8");
            const firstLine = raw.split("\n", 2)[0] ?? "";
            if (firstLine.includes('"cwd"')) {
              const parsed = JSON.parse(firstLine) as { payload?: { cwd?: string }; cwd?: string };
              const cwd = parsed.payload?.cwd || parsed.cwd;
              if (typeof cwd === "string" && isAbsoluteCwd(cwd)) {
                const st = await stat(full).catch(() => null);
                out.push({ dir: path.resolve(cwd), ts: st?.mtimeMs ?? Date.now() });
              }
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  };
  await walkJsonl(sessionsDir, 0);
  return out;
}

async function scanCursorRegistry(homeDir: string): Promise<Array<{ dir: string; ts: number }>> {
  const out: Array<{ dir: string; ts: number }> = [];
  const roots = [
    path.join(homeDir, "Library", "Application Support", "Cursor", "User", "workspaceStorage"),
    path.join(homeDir, ".config", "Cursor", "User", "workspaceStorage"),
  ];
  for (const root of roots) {
    try {
      const entries = await readdir(root, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const wsJson = path.join(root, e.name, "workspace.json");
        try {
          const raw = await readFile(wsJson, "utf8");
          const parsed = JSON.parse(raw) as { folder?: string };
          if (parsed.folder?.startsWith("file://")) {
            const folderPath = decodeURIComponent(parsed.folder.replace(/^file:\/\//, ""));
            const st = await stat(wsJson).catch(() => null);
            out.push({ dir: path.resolve(folderPath), ts: st?.mtimeMs ?? Date.now() });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // Cursor not present
    }
  }
  return out;
}

async function scanAntigravityRegistry(homeDir: string): Promise<Array<{ dir: string; ts: number }>> {
  const out: Array<{ dir: string; ts: number }> = [];
  const scratchDir = path.join(homeDir, ".gemini", "antigravity", "scratch");
  try {
    const entries = await readdir(scratchDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const abs = path.join(scratchDir, e.name);
      const st = await stat(abs).catch(() => null);
      out.push({ dir: abs, ts: st?.mtimeMs ?? Date.now() });
    }
  } catch {
    // ignore
  }
  return out;
}

async function scanMarkerRoots(
  homeDir: string,
  extraRoots: string[] = [],
): Promise<Array<{ dir: string; ts: number }>> {
  const out: Array<{ dir: string; ts: number }> = [];
  const roots = [
    ...extraRoots,
    path.join(homeDir, "Projects"),
    path.join(homeDir, "Code"),
    path.join(homeDir, "Developer"),
    path.join(homeDir, "Dev"),
    path.join(homeDir, "Repos"),
    path.join(homeDir, "Workspace"),
    path.join(homeDir, "Desktop"),
    path.join(homeDir, "Documents"),
  ];

  const hasAnyMarker = async (dir: string): Promise<boolean> => {
    for (const m of [...PROJECT_MARKERS, "package.json", "pyproject.toml", "Cargo.toml", "go.mod"]) {
      if (await pathExists(path.join(dir, m))) return true;
    }
    return false;
  };

  const seenRoots = new Set<string>();
  for (const r of roots) {
    const absRoot = path.resolve(r);
    if (seenRoots.has(absRoot) || !(await pathIsDir(absRoot))) continue;
    seenRoots.add(absRoot);
    try {
      const entries = await readdir(absRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".")) continue;
        const child = path.join(absRoot, e.name);
        if (isNoisyWorkspacePath(child, homeDir)) continue;
        if (await hasAnyMarker(child)) {
          const st = await stat(child).catch(() => null);
          out.push({ dir: child, ts: st?.mtimeMs ?? Date.now() });
        }
      }
    } catch {
      // ignore permission errors on e.g. Desktop/Documents
    }
  }
  return out;
}

/* ── Dismissed & Recent Registry Persistence ── */

const DISMISSED_FILE = path.join(os.homedir(), ".harness", "import-dismissed.json");
const RECENT_FILE = path.join(os.homedir(), ".harness", "recent-workspaces.json");
const LAST_WORKSPACE_FILE = path.join(os.homedir(), ".harness", "last-workspace.json");

export async function recordLastWorkspace(targetDir: string, filePath = LAST_WORKSPACE_FILE): Promise<void> {
  const norm = path.resolve(targetDir);
  await writeFileAtomic(filePath, JSON.stringify({ dir: norm, ts: Date.now() }, null, 2) + "\n");
}

export async function loadLastWorkspace(filePath = LAST_WORKSPACE_FILE): Promise<string | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as { dir?: string };
    const dir = parsed?.dir ? path.resolve(parsed.dir) : null;
    if (dir) {
      const st = await stat(dir);
      if (st.isDirectory()) return dir;
    }
  } catch {
    /* missing/invalid → caller falls back to default */
  }
  return null;
}

export async function loadDismissedImportPaths(filePath = DISMISSED_FILE): Promise<string[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function dismissImportPath(targetDir: string, filePath = DISMISSED_FILE): Promise<string[]> {
  const norm = path.resolve(targetDir);
  const list = await loadDismissedImportPaths(filePath);
  if (!list.includes(norm)) list.push(norm);
  await writeFileAtomic(filePath, JSON.stringify(list, null, 2) + "\n");
  return list;
}

export async function recordRecentWorkspace(targetDir: string, filePath = RECENT_FILE): Promise<void> {
  const norm = path.resolve(targetDir);
  let list: Array<{ dir: string; ts: number }> = [];
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Array<{ dir: string; ts: number }>;
    if (Array.isArray(parsed)) list = parsed;
  } catch {
    list = [];
  }
  list = [{ dir: norm, ts: Date.now() }, ...list.filter((x) => x.dir !== norm)].slice(0, 30);
  await writeFileAtomic(filePath, JSON.stringify(list, null, 2) + "\n");
}

export async function loadRecentWorkspaces(filePath = RECENT_FILE): Promise<Array<{ dir: string; ts: number }>> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Array<{ dir: string; ts: number }>;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/* ── Main Auto-Discovery Function ── */

export async function discoverAgentWorkspaces(options?: {
  homeDir?: string;
  extraRoots?: string[];
  includeDismissed?: boolean;
  dismissedFilePath?: string;
  recentFilePath?: string;
}): Promise<DiscoveryResult> {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());
  const dismissed = options?.includeDismissed
    ? new Set<string>()
    : new Set(await loadDismissedImportPaths(options?.dismissedFilePath));

  const [claudeList, codexList, cursorList, agyList, recentList, markerList] = await Promise.all([
    scanClaudeRegistry(homeDir),
    scanCodexRegistry(homeDir),
    scanCursorRegistry(homeDir),
    scanAntigravityRegistry(homeDir),
    loadRecentWorkspaces(options?.recentFilePath),
    scanMarkerRoots(homeDir, options?.extraRoots),
  ]);

  const byPath = new Map<string, { sources: Set<DiscoverySource>; lastSeenAt: number }>();
  let filteredNoiseCount = 0;

  const ingest = (items: Array<{ dir: string; ts: number }>, source: DiscoverySource) => {
    for (const item of items) {
      const norm = path.resolve(item.dir);
      if (isNoisyWorkspacePath(norm, homeDir)) {
        filteredNoiseCount++;
        continue;
      }
      if (dismissed.has(norm)) continue;
      const cur = byPath.get(norm);
      if (cur) {
        cur.sources.add(source);
        cur.lastSeenAt = Math.max(cur.lastSeenAt, item.ts);
      } else {
        byPath.set(norm, { sources: new Set([source]), lastSeenAt: item.ts });
      }
    }
  };

  ingest(claudeList, "claude");
  ingest(codexList, "codex");
  ingest(cursorList, "cursor");
  ingest(agyList, "antigravity");
  ingest(recentList, "lightcode4");
  ingest(markerList, "markers");

  const projects: DiscoveredWorkspace[] = [];
  const missing: DiscoveredWorkspace[] = [];

  for (const [dir, info] of byPath.entries()) {
    const exists = await pathIsDir(dir);
    const relFromHome = dir.startsWith(homeDir + path.sep) ? dir.slice(homeDir.length + 1) : "";
    const isGenericContainer = !relFromHome.includes(path.sep) && GENERIC_HOME_CONTAINERS.has(relFromHome.toLowerCase());

    if (!exists) {
      if (isGenericContainer) {
        filteredNoiseCount++;
        continue;
      }
      missing.push({
        path: dir,
        name: path.basename(dir) || dir,
        exists: false,
        sources: Array.from(info.sources),
        markers: [],
        hasGit: false,
        gitDirtyCount: 0,
        lastActivityAt: info.lastSeenAt,
        score: 0,
      });
      continue;
    }

    const markers: string[] = [];
    for (const m of [...PROJECT_MARKERS, "package.json", "pyproject.toml", "Cargo.toml", "go.mod"]) {
      if (await pathExists(path.join(dir, m))) markers.push(m);
    }

    // Filter bare generic home folders (like ~/Documents) unless they are actually a repo/project
    if (isGenericContainer && markers.length === 0) {
      filteredNoiseCount++;
      continue;
    }

    const hasGit = markers.includes(".git");
    let gitBranch: string | undefined;
    let gitDirtyCount = 0;
    let lastCommitAt: number | undefined;
    let lastCommitSubject: string | undefined;

    if (hasGit) {
      const [branchOut, statusOut, logOut] = await Promise.all([
        execGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
        execGit(dir, ["status", "--porcelain"]),
        execGit(dir, ["log", "-1", "--format=%ct|%s"]),
      ]);
      if (branchOut) gitBranch = branchOut;
      if (statusOut) gitDirtyCount = statusOut.split("\n").filter(Boolean).length;
      if (logOut) {
        const [secStr, ...subj] = logOut.split("|");
        const sec = Number(secStr);
        if (Number.isFinite(sec) && sec > 0) lastCommitAt = sec * 1000;
        lastCommitSubject = subj.join("|").trim() || undefined;
      }
    }

    const st = await stat(dir).catch(() => null);
    const lastActivityAt = Math.max(info.lastSeenAt, lastCommitAt ?? 0, st?.mtimeMs ?? 0);

    // Recency + richness score
    const ageDays = Math.max(0, (Date.now() - lastActivityAt) / 86_400_000);
    const recencyScore = Math.max(0, 100 - ageDays * 2);
    const agentMarkerBoost = markers.some((m) =>
      ["lightcode4.md", "AGENTS.md", "CLAUDE.md", ".cursorrules", ".harness"].includes(m),
    )
      ? 25
      : 0;
    const dirtyBoost = gitDirtyCount > 0 ? 18 : 0;
    const registryBoost = info.sources.size * 8;
    const score = Math.round(recencyScore + agentMarkerBoost + dirtyBoost + registryBoost);

    projects.push({
      path: dir,
      name: path.basename(dir) || dir,
      exists: true,
      sources: Array.from(info.sources),
      markers,
      hasGit,
      gitBranch,
      gitDirtyCount,
      lastCommitAt,
      lastCommitSubject,
      lastActivityAt,
      score,
    });
  }

  projects.sort((a, b) => b.score - a.score || b.lastActivityAt - a.lastActivityAt);
  missing.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return {
    projects,
    missing,
    filteredNoiseCount,
    scannedSources: ["Claude Code", "Codex", "Cursor", "Antigravity", "LightCode⁴", "Workspace Roots"],
    scannedAt: Date.now(),
  };
}

/* ── Context Hydration & Brownfield Ingestion Pipeline ── */

const TREE_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "release",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".harness",
  ".cache",
  "coverage",
  "vendor",
]);

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs"]);

function extractSignaturesFromSource(ext: string, content: string): { exports: string[]; imports: string[] } {
  const exports: string[] = [];
  const imports: string[] = [];
  const lines = content.split(/\r?\n/).slice(0, 350);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;

    if ([".ts", ".tsx", ".js", ".jsx", ".mjs"].includes(ext)) {
      const imp = trimmed.match(/^import\s+.*?\s+from\s+["']([^"']+)["']/);
      if (imp?.[1] && imports.length < 8) imports.push(imp[1]);

      const expFn = trimmed.match(/^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+\s*\([^)]*\))/);
      if (expFn?.[1]) exports.push(`fn ${expFn[1]}`);
      const expCls = trimmed.match(/^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/);
      if (expCls?.[1]) exports.push(`class ${expCls[1]}`);
      const expIface = trimmed.match(/^export\s+(?:interface|type)\s+([A-Za-z0-9_$]+)/);
      if (expIface?.[1]) exports.push(`type ${expIface[1]}`);
      const expConst = trimmed.match(/^export\s+const\s+([A-Za-z0-9_$]+)\s*=/);
      if (expConst?.[1]) exports.push(`const ${expConst[1]}`);
    } else if (ext === ".py") {
      const imp = trimmed.match(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/);
      const mod = imp?.[1] || imp?.[2];
      if (mod && imports.length < 8) imports.push(mod);

      const fn = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z0-9_]+\s*\([^)]*\))/);
      if (fn?.[1] && !fn[1].startsWith("_")) exports.push(`def ${fn[1]}`);
      const cls = trimmed.match(/^class\s+([A-Za-z0-9_]+)/);
      if (cls?.[1] && !cls[1].startsWith("_")) exports.push(`class ${cls[1]}`);
    } else if (ext === ".go") {
      const fn = trimmed.match(/^func\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*\s*\([^)]*\))/);
      if (fn?.[1]) exports.push(`func ${fn[1]}`);
      const tp = trimmed.match(/^type\s+([A-Z][A-Za-z0-9_]*)\s+(?:struct|interface)/);
      if (tp?.[1]) exports.push(`type ${tp[1]}`);
    } else if (ext === ".rs") {
      const fn = trimmed.match(/^pub\s+(?:async\s+)?fn\s+([A-Za-z0-9_]+\s*\([^)]*\))/);
      if (fn?.[1]) exports.push(`pub fn ${fn[1]}`);
      const st = trimmed.match(/^pub\s+(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/);
      if (st?.[1]) exports.push(`pub ${st[1]}`);
    }
    if (exports.length >= 12) break;
  }

  return {
    exports: Array.from(new Set(exports)),
    imports: Array.from(new Set(imports)),
  };
}

export async function hydrateWorkspaceContext(
  workspaceDir: string,
  options?: { persist?: boolean; generateRules?: boolean },
): Promise<ContextHydrationReport> {
  const root = path.resolve(workspaceDir);
  const projectName = path.basename(root) || root;

  // 1. Cross-Agent Instruction Discovery
  const instructions: HydratedInstructionFile[] = [];
  for (const rel of INSTRUCTION_CANDIDATES) {
    const abs = path.join(root, rel);
    try {
      const txt = (await readFile(abs, "utf8")).trim();
      if (txt) {
        instructions.push({
          name: path.basename(rel),
          relativePath: rel,
          chars: txt.length,
          preview: txt.slice(0, 600),
        });
      }
    } catch {
      // optional
    }
  }
  // Also scan .cursor/rules/*.mdc or *.md
  try {
    const curDir = path.join(root, ".cursor", "rules");
    const entries = await readdir(curDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !/\.(mdc|md)$/i.test(e.name)) continue;
      const txt = (await readFile(path.join(curDir, e.name), "utf8")).trim();
      if (txt) {
        instructions.push({
          name: e.name,
          relativePath: `.cursor/rules/${e.name}`,
          chars: txt.length,
          preview: txt.slice(0, 400),
        });
      }
    }
  } catch {
    // no .cursor/rules
  }

  // 2. Manifest & Config Inspection
  const manifests: HydratedManifest[] = [];
  const stackSet = new Set<string>();
  const commands: ContextHydrationReport["commands"] = {};

  for (const file of MANIFEST_FILES) {
    const abs = path.join(root, file);
    if (!(await pathExists(abs))) continue;
    try {
      const raw = await readFile(abs, "utf8");
      if (file === "package.json") {
        const pkg = JSON.parse(raw) as {
          name?: string;
          scripts?: Record<string, string>;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const deps = [
          ...Object.keys(pkg.dependencies ?? {}),
          ...Object.keys(pkg.devDependencies ?? {}),
        ];
        const hasTsConfig = await pathExists(path.join(root, "tsconfig.json"));
        stackSet.add(deps.includes("typescript") || hasTsConfig ? "TypeScript" : "JavaScript/Node.js");
        if (await pathExists(path.join(root, "bun.lock")) || await pathExists(path.join(root, "bun.lockb"))) {
          stackSet.add("Bun");
        }
        if (deps.includes("react")) stackSet.add("React");
        if (deps.includes("next")) stackSet.add("Next.js");
        if (deps.includes("vue")) stackSet.add("Vue");
        if (deps.includes("vite")) stackSet.add("Vite");
        if (deps.includes("tailwindcss")) stackSet.add("Tailwind CSS");
        if (pkg.scripts?.dev) commands.dev = pkg.scripts.dev;
        if (pkg.scripts?.build) commands.build = pkg.scripts.build;
        if (pkg.scripts?.test) commands.test = pkg.scripts.test;
        if (pkg.scripts?.lint) commands.lint = pkg.scripts.lint;
        manifests.push({
          file,
          kind: "node",
          name: pkg.name,
          scripts: pkg.scripts,
          dependencies: deps.slice(0, 18),
        });
      } else if (file === "pyproject.toml" || file === "requirements.txt") {
        stackSet.add("Python");
        if (/pytest/i.test(raw) && !commands.test) commands.test = "pytest";
        manifests.push({ file, kind: "python" });
      } else if (file === "Cargo.toml") {
        stackSet.add("Rust");
        if (!commands.build) commands.build = "cargo build";
        if (!commands.test) commands.test = "cargo test";
        manifests.push({ file, kind: "rust" });
      } else if (file === "go.mod") {
        stackSet.add("Go");
        if (!commands.build) commands.build = "go build ./...";
        if (!commands.test) commands.test = "go test ./...";
        manifests.push({ file, kind: "go" });
      } else if (file === "Dockerfile" || file === "docker-compose.yml") {
        stackSet.add("Docker");
        manifests.push({ file, kind: "docker" });
      } else if (file === ".env.example") {
        manifests.push({ file, kind: "env" });
      } else if (file === "Makefile") {
        manifests.push({ file, kind: "make" });
      }
    } catch {
      // ignore malformed manifest
    }
  }

  // 3. Lightweight Repo Mapping (Compact Directory Tree + Exported Signatures)
  const treeLines: string[] = [];
  const symbolFiles: RepoSymbolSummary[] = [];
  let fileCount = 0;
  let totalSymbols = 0;

  const walk = async (dir: string, depth: number, prefix: string): Promise<void> => {
    if (depth > 4 || fileCount >= 180) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = entries
      .filter((e) => !TREE_SKIP_DIRS.has(e.name) && (!e.name.startsWith(".") || e.name === ".env.example"))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

    for (const e of sorted) {
      if (fileCount >= 180) break;
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs);
      if (e.isDirectory()) {
        if (treeLines.length < 95) treeLines.push(`${prefix}${e.name}/`);
        await walk(abs, depth + 1, `${prefix}  `);
      } else if (e.isFile()) {
        fileCount++;
        if (treeLines.length < 95) treeLines.push(`${prefix}${e.name}`);
        const ext = path.extname(e.name).toLowerCase();
        if (CODE_EXTENSIONS.has(ext) && symbolFiles.length < 45) {
          try {
            const st = await stat(abs);
            if (st.size <= 160_000) {
              const src = await readFile(abs, "utf8");
              const sig = extractSignaturesFromSource(ext, src);
              if (sig.exports.length > 0) {
                totalSymbols += sig.exports.length;
                symbolFiles.push({ file: rel, exports: sig.exports, imports: sig.imports });
              }
            }
          } catch {
            // ignore unreadable source file
          }
        }
      }
    }
  };
  await walk(root, 0, "");

  // 4. Git History & Diff Analysis
  const isGitRepo = await pathExists(path.join(root, ".git"));
  let gitBranch: string | undefined;
  let gitDirtyCount = 0;
  let statusPreview = "";
  const recentCommits: Array<{ hash: string; date: string; subject: string }> = [];

  if (isGitRepo) {
    const [br, stRaw, logRaw] = await Promise.all([
      execGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
      execGit(root, ["status", "--porcelain"]),
      execGit(root, ["log", "-n", "10", "--pretty=format:%h|%cs|%s"]),
    ]);
    if (br) gitBranch = br;
    if (stRaw) {
      const lines = stRaw.split("\n").filter(Boolean);
      gitDirtyCount = lines.length;
      statusPreview = lines.slice(0, 15).join("\n");
    }
    if (logRaw) {
      for (const line of logRaw.split("\n").filter(Boolean)) {
        const [hash = "", date = "", ...rest] = line.split("|");
        recentCommits.push({ hash, date, subject: rest.join("|") });
      }
    }
  }

  const detectedStack = Array.from(stackSet);
  const hasLightCodeRules = await pathExists(path.join(root, "lightcode4.md"));

  const symbolLines = symbolFiles
    .slice(0, 22)
    .map((sf) => `- \`${sf.file}\`: ${sf.exports.slice(0, 8).join(", ")}`)
    .join("\n");

  const compactSummary = [
    `# Context Hydration Blueprint (${projectName})`,
    detectedStack.length ? `**Stack:** ${detectedStack.join(", ")}` : "",
    Object.keys(commands).length
      ? `**Commands:** ${Object.entries(commands)
          .map(([k, v]) => `${k}=\`${v}\``)
          .join(" · ")}`
      : "",
    instructions.length
      ? `**Cross-Agent Rules:** ${instructions.map((i) => i.relativePath).join(", ")}`
      : "",
    isGitRepo
      ? `**Git:** branch \`${gitBranch || "main"}\` · ${gitDirtyCount} uncommitted change(s)`
      : "",
    recentCommits.length
      ? `### Recent Commits\n${recentCommits
          .slice(0, 6)
          .map((c) => `- \`${c.hash}\` (${c.date}) ${c.subject}`)
          .join("\n")}`
      : "",
    symbolLines ? `### Key Symbols & Signatures (Repo Map)\n${symbolLines}` : "",
    "Use `code_search`, `grep`, and `read_file` on demand for progressive disclosure instead of loading full files upfront.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const report: ContextHydrationReport = {
    workspaceDir: root,
    projectName,
    hydratedAt: Date.now(),
    instructions,
    manifests,
    detectedStack,
    commands,
    repoTree: treeLines.join("\n"),
    fileCount,
    symbolFiles,
    totalSymbols,
    git: {
      isRepo: isGitRepo,
      branch: gitBranch,
      dirtyCount: gitDirtyCount,
      statusPreview,
      recentCommits,
    },
    hasLightCodeRules,
    compactSummary,
  };

  if (options?.persist !== false) {
    try {
      await mkdir(path.join(root, ".harness"), { recursive: true });
      await writeFileAtomic(
        path.join(root, ".harness", "context-hydration.json"),
        JSON.stringify(report, null, 2) + "\n",
      );
      await writeFileAtomic(
        path.join(root, ".harness", "repo-map.md"),
        `${compactSummary}\n\n### Directory Tree\n\`\`\`\n${report.repoTree}\n\`\`\`\n`,
      );
    } catch {
      // ignore if read-only dir
    }
  }

  if (options?.generateRules && !hasLightCodeRules) {
    const generated = [
      `# ${projectName} — LightCode⁴ Project Rules`,
      "",
      "## Tech Stack",
      detectedStack.length ? `- ${detectedStack.join(", ")}` : "- (Auto-detected on import)",
      "",
      "## Build & Test Commands",
      commands.dev ? `- Dev: \`${commands.dev}\`` : "",
      commands.build ? `- Build: \`${commands.build}\`` : "",
      commands.test ? `- Test: \`${commands.test}\`` : "",
      commands.lint ? `- Lint: \`${commands.lint}\`` : "",
      "",
      instructions.length
        ? `## Inherited Cross-Agent Instructions\nLoaded automatically alongside: ${instructions.map((i) => `\`${i.relativePath}\``).join(", ")}.`
        : "",
      "",
      "## Hard Constraints",
      "- Verify edits with tests before marking tasks complete.",
      "- Never commit secrets, API keys, or local `.env` files.",
      "",
    ]
      .filter(Boolean)
      .join("\n");
    await writeFileAtomic(path.join(root, "lightcode4.md"), generated + "\n");
    report.hasLightCodeRules = true;
  }

  return report;
}

/** Load persisted compact hydration context for injection into system prompt. */
export async function loadHydratedContextSummary(workspaceDir: string): Promise<string | null> {
  try {
    const raw = await readFile(path.join(path.resolve(workspaceDir), ".harness", "context-hydration.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<ContextHydrationReport>;
    return typeof parsed.compactSummary === "string" && parsed.compactSummary.trim()
      ? parsed.compactSummary.trim()
      : null;
  } catch {
    return null;
  }
}
