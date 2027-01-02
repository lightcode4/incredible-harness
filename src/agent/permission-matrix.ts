import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PermissionRule } from "./types.ts";

/**
 * FR-L06 · The permission matrix.
 *
 * Eight categories, each Blocked / Ask First / Auto, plus one global "Bypass
 * approvals". The matrix is a *policy* that produces ordinary `PermissionRule`s,
 * so it is enforced by the same engine that already guards every tool call instead
 * of a second, parallel gate that could disagree with it.
 *
 * One rule is not negotiable and comes first: reading inside the chat's working
 * folder never asks, whatever the matrix says. Otherwise choosing "Filesystem:
 * Blocked" would stop the agent from reading the file the user is looking at, which
 * is the opposite of what that switch is for.
 */

export type MatrixCategory =
  | "web"
  | "systemInfo"
  | "filesystem"
  | "imageGen"
  | "videoGen"
  | "workflows"
  | "mcp"
  | "terminal";

export type MatrixLevel = "blocked" | "ask" | "auto";

export interface PermissionMatrix {
  /** Global switch: lifts "ask" to "auto". It never lifts "blocked". */
  bypassApprovals: boolean;
  levels: Record<MatrixCategory, MatrixLevel>;
}

export const MATRIX_CATEGORIES: MatrixCategory[] = [
  "web",
  "systemInfo",
  "filesystem",
  "imageGen",
  "videoGen",
  "workflows",
  "mcp",
  "terminal",
];

export const MATRIX_LEVELS: MatrixLevel[] = ["blocked", "ask", "auto"];

/** The row labels and the one-line explanation shown next to each row. */
export const MATRIX_ROWS: Array<{ category: MatrixCategory; label: string; hint: string }> = [
  { category: "web", label: "Web Access", hint: "Searching and fetching pages outside this machine." },
  { category: "systemInfo", label: "System Info", hint: "Reading this machine's state: pulse, screenshots, security scan." },
  { category: "filesystem", label: "Filesystem", hint: "Reading, writing and deleting files. Reads inside the working folder never ask." },
  { category: "imageGen", label: "Image Generation", hint: "Rendering images and designs." },
  { category: "videoGen", label: "Video Generation", hint: "Rendering video." },
  { category: "workflows", label: "Workflows", hint: "Builds, tests, notebooks, swarm jobs and other multi-step runs." },
  { category: "mcp", label: "MCP / External Tools", hint: "Tools served by an MCP server or an external connector." },
  { category: "terminal", label: "Terminal / Shell", hint: "Anything that runs a command on this machine." },
];

/**
 * Conservative defaults: reading is cheap, writing and running commands are not.
 * A fresh install should ask before it runs `ls`, not before it reads a file it was
 * given, and should never silently reach the network.
 */
export const DEFAULT_MATRIX: PermissionMatrix = {
  bypassApprovals: false,
  levels: {
    web: "ask",
    systemInfo: "auto",
    filesystem: "ask",
    imageGen: "auto",
    videoGen: "auto",
    workflows: "ask",
    mcp: "ask",
    terminal: "ask",
  },
};

/** Which tools this build actually has, by category. Anything unlisted falls through. */
const CATEGORY_TOOLS: Record<MatrixCategory, string[]> = {
  web: ["web_search", "fetch_url", "deep_research", "map_places"],
  systemInfo: ["dev_pulse", "security_scan", "security_scope", "computer_screenshot"],
  filesystem: [
    "read_file",
    "write_file",
    "edit_file",
    "multi_edit",
    "delete_file",
    "list_dir",
    "list_files",
    "glob",
    "grep",
    "read_pdf",
    "read_document",
    "read_archive",
    "read_media",
    "analyze_media",
    "transcribe_audio",
    "show_media",
    "ffmpeg_media",
    "notebook_read",
    "notebook_edit",
    "notebook_run",
    "create_artifact",
    "share_artifact",
    "upload_cloud_file",
    "render_openui",
    "render_typst",
  ],
  imageGen: ["generate_image", "create_design"],
  videoGen: ["generate_video"],
  workflows: [
    "run_tests",
    "code_interpreter",
    "task_write",
    "memory_save",
    "agent_control",
    "swarm_init",
    "swarm_register",
    "swarm_post",
    "swarm_read",
    "syw_init",
    "syw_build",
    "syw_tarball",
    "creator_install_plugin",
    "creator_list_plugins",
    "creator_remove_plugin",
    "credential_proxy",
    "create_chart",
    "create_slide_deck",
    "select_toolchain",
    "tool_search",
  ],
  mcp: [],
  terminal: ["run_shell", "shell", "run_background", "ssh_read_file"],
};

const MCP_PREFIXES = ["mcp__", "mcp_"];

/** Which category a tool belongs to, or null when this build does not know it. */
export function classifyTool(toolName: string): MatrixCategory | null {
  const name = String(toolName ?? "").trim();
  if (!name) return null;
  if (MCP_PREFIXES.some((p) => name.startsWith(p))) return "mcp";
  for (const category of MATRIX_CATEGORIES) {
    if (CATEGORY_TOOLS[category].includes(name)) return category;
  }
  return null;
}

/** Tools that only read: the exemption and the UI both need this list. */
const READ_ONLY_TOOLS = new Set([
  "read_file",
  "list_dir",
  "list_files",
  "glob",
  "grep",
  "read_pdf",
  "read_document",
  "read_archive",
  "read_media",
  "notebook_read",
  "tool_search",
]);

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(String(toolName ?? "").trim());
}

/**
 * Is this a read the matrix must not interrupt: a read-only file tool whose path
 * resolves inside the chat's working folder? Shell commands are never exempt, and a
 * path that escapes the folder is not exempt either.
 */
export function isWorkingFolderRead(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDir: string,
): boolean {
  if (!isReadOnlyTool(toolName)) return false;
  const raw = args?.path ?? args?.file ?? args?.dir;
  if (typeof raw !== "string" || !raw.trim()) return false;
  // Anything carrying new content is a write wearing a read tool's name.
  if (args?.content !== undefined || args?.newText !== undefined || args?.replacement !== undefined) return false;
  const ws = path.resolve(workspaceDir || ".");
  const target = path.resolve(ws, raw);
  return target === ws || target.startsWith(ws + path.sep);
}

export interface MatrixRuleSet {
  /** Ordered: the exemption first, then blocked, then ask, then auto. */
  rules: PermissionRule[];
  /** One line per category, for the card. */
  summary: string;
}

/**
 * Turn the matrix into rules the real engine evaluates.
 *
 * The working-folder read exemption is a `when` predicate rather than a tool-name
 * rule because it depends on the arguments, and it is deliberately first: a
 * "blocked" filesystem must not beat it.
 */
export function buildMatrixRules(
  matrix: PermissionMatrix,
  opts: { workspaceDir: string },
): MatrixRuleSet {
  const rules: PermissionRule[] = [];
  // The exemption is per read-only tool rather than one tool-agnostic `when`,
  // because a `*` rule with a path predicate would also swallow a write that
  // happens to carry a path. One rule per reader keeps it to actual reads.
  for (const name of READ_ONLY_TOOLS) {
    rules.push({
      tool: name,
      action: "allow",
      when: (args) => isWorkingFolderRead(name, args, opts.workspaceDir),
      reason: "A read inside the chat's working folder never asks.",
    });
  }

  const push = (level: MatrixLevel, category: MatrixCategory): void => {
    const effective: MatrixLevel = level === "ask" && matrix.bypassApprovals ? "auto" : level;
    const action = effective === "blocked" ? "deny" : effective === "auto" ? "allow" : "ask";
    const label = MATRIX_ROWS.find((r) => r.category === category)?.label ?? category;
    const reason =
      effective === "blocked"
        ? `${label} is Blocked in the permission matrix.`
        : effective === "auto" && matrix.bypassApprovals && level === "ask"
          ? `${label} is Ask First, and "Bypass approvals" is on.`
          : effective === "auto"
            ? `${label} is Auto in the permission matrix.`
            : `${label} is Ask First in the permission matrix.`;
    for (const tool of CATEGORY_TOOLS[category]) rules.push({ tool, action, reason });
    if (category === "mcp") {
      for (const prefix of MCP_PREFIXES) rules.push({ tool: prefix + "*", action, reason });
    }
  };

  // Blocked first so a category's deny can never be shadowed by another category's
  // allow; then ask; then auto. Categories are disjoint today, but ordering them
  // this way keeps that from mattering if one grows later.
  for (const level of ["blocked", "ask", "auto"] as MatrixLevel[]) {
    for (const category of MATRIX_CATEGORIES) {
      if (matrix.levels[category] === level) push(level, category);
    }
  }

  const counts = MATRIX_LEVELS.map((level) => {
    const n = MATRIX_CATEGORIES.filter((c) => matrix.levels[c] === level).length;
    const word = level === "blocked" ? "blocked" : level === "ask" ? "ask first" : "auto";
    return `${n} ${word}`;
  });
  const summary =
    `${counts.join(" · ")}${matrix.bypassApprovals ? " · bypass approvals on" : ""}`;
  return { rules, summary };
}

export class MatrixError extends Error {}

/** Validate a matrix body: unknown categories and levels are refused, not ignored. */
export function validateMatrix(input: unknown): PermissionMatrix {
  if (!input || typeof input !== "object") throw new MatrixError("matrix must be an object");
  const raw = input as Record<string, unknown>;
  const out: PermissionMatrix = { bypassApprovals: raw.bypassApprovals === true, levels: { ...DEFAULT_MATRIX.levels } };
  const levels = raw.levels;
  if (levels !== undefined) {
    if (!levels || typeof levels !== "object") throw new MatrixError("levels must be an object");
    for (const [key, value] of Object.entries(levels as Record<string, unknown>)) {
      if (!MATRIX_CATEGORIES.includes(key as MatrixCategory)) {
        throw new MatrixError(`unknown category "${key}"`);
      }
      if (!MATRIX_LEVELS.includes(value as MatrixLevel)) {
        throw new MatrixError(`${key} must be blocked, ask or auto`);
      }
      out.levels[key as MatrixCategory] = value as MatrixLevel;
    }
  }
  return out;
}

export function permissionMatrixPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "permission-matrix.json");
}

/** The matrix as the user set it; a damaged file falls back to the defaults. */
export class PermissionMatrixStore {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  path(): string {
    return permissionMatrixPath(this.workspaceDir);
  }

  async get(): Promise<PermissionMatrix> {
    const file = this.path();
    if (!existsSync(file)) return { ...DEFAULT_MATRIX, levels: { ...DEFAULT_MATRIX.levels } };
    try {
      return validateMatrix(JSON.parse(await readFile(file, "utf8")));
    } catch {
      return { ...DEFAULT_MATRIX, levels: { ...DEFAULT_MATRIX.levels } };
    }
  }

  async set(input: unknown): Promise<PermissionMatrix> {
    const next = validateMatrix(input);
    const file = this.path();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await rename(tmp, file);
    return next;
  }
}
