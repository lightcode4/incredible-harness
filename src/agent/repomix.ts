import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export type RepoPackFormat = "xml" | "markdown" | "json";

export interface PackRepoOptions {
  /** Directory to pack (defaults to workspaceDir). */
  rootDir: string;
  /** Optional relative subdirectory inside rootDir to pack. */
  subpath?: string;
  /** Output format: "xml" (default, Repomix style), "markdown", or "json". */
  format?: RepoPackFormat;
  /** Tree-sitter-inspired structural compression: keep imports/exports/types/signatures, strip bodies (~60-75% smaller). */
  compress?: boolean;
  /** Optional comma-separated or array of glob-like patterns to include (e.g. "src/**,*.ts"). */
  include?: string[];
  /** Optional glob-like patterns to ignore. */
  ignore?: string[];
  /** Skip files larger than this byte limit (default: 350 KB). */
  maxFileBytes?: number;
  /** Soft cap on total estimated tokens across packed files (default: 120_000). */
  maxTokens?: number;
  /** Redact common API keys / private keys automatically (default: true). */
  securityCheck?: boolean;
  /** Optional relative output path inside rootDir to save the packed bundle. */
  saveToFile?: string;
}

export interface PackedFileEntry {
  path: string;
  chars: number;
  tokensEst: number;
  compressed: boolean;
  content: string;
}

export interface PackRepoResult {
  format: RepoPackFormat;
  compressed: boolean;
  fileCount: number;
  skippedCount: number;
  redactedSecretsCount: number;
  totalChars: number;
  rawChars: number;
  totalTokensEst: number;
  rawTokensEst: number;
  compressionRatioPct: number;
  topFiles: Array<{ path: string; tokensEst: number }>;
  tree: string;
  output: string;
  savedPath?: string;
}

/**
 * Upstream Repomix v1.19.0 MCP server preset (stdio, SDK v2, 2026-07-28 protocol)
 * for users who also want the full external tree-sitter Repomix MCP server.
 */
export const REPOMIX_MCP_PRESET = {
  id: "repomix",
  name: "Repomix (v1.19.0 MCP)",
  description: "Pack local & remote repositories into AI-friendly XML/Markdown with tree-sitter --compress.",
  command: "npx",
  args: ["-y", "repomix@1.19.0", "--mcp"],
} as const;

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".harness",
  "dist",
  "build",
  "release",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "target",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
  "coverage",
  "_to_delete",
]);

const DEFAULT_IGNORE_FILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
  "composer.lock",
  ".DS_Store",
  "Thumbs.db",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".bmp", ".avif", ".tiff",
  ".mp4", ".mov", ".webm", ".m4v", ".avi", ".mkv", ".mp3", ".wav", ".m4a", ".ogg", ".flac",
  ".pdf", ".zip", ".tar", ".gz", ".7z", ".rar", ".dmg", ".pkg", ".exe", ".dll", ".so", ".dylib",
  ".wasm", ".gguf", ".bin", ".o", ".a", ".class", ".pyc", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".sqlite", ".db", ".docx", ".xlsx", ".pptx",
]);

const SECRET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g, label: "PRIVATE_KEY" },
  { re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, label: "API_KEY" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/g, label: "GITHUB_TOKEN" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: "AWS_ACCESS_KEY" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, label: "SLACK_TOKEN" },
];

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  let rx = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === "*" && norm[i + 1] === "*") {
      rx += ".*";
      i++;
      if (norm[i + 1] === "/") i++;
    } else if (ch === "*") {
      rx += "[^/]*";
    } else if (ch === "?") {
      rx += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      rx += "\\" + ch;
    } else {
      rx += ch;
    }
  }
  rx += "$";
  return new RegExp(rx, "i");
}

function matchesAnyPattern(relPath: string, patterns: RegExp[]): boolean {
  const base = path.posix.basename(relPath);
  for (const re of patterns) {
    if (re.test(relPath) || re.test(base)) return true;
  }
  return false;
}

async function loadGitignorePatterns(dir: string): Promise<RegExp[]> {
  const out: RegExp[] = [];
  for (const name of [".gitignore", ".repomixignore"]) {
    try {
      const raw = await readFile(path.join(dir, name), "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith("#") || t.startsWith("!")) continue;
        const cleaned = t.replace(/\/+$/, "");
        out.push(globToRegExp(cleaned));
        if (!cleaned.includes("/")) {
          out.push(globToRegExp(`**/${cleaned}`));
          out.push(globToRegExp(`**/${cleaned}/**`));
        } else {
          out.push(globToRegExp(`${cleaned}/**`));
        }
      }
    } catch {
      // Optional file
    }
  }
  return out;
}

function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const { re, label } of SECRET_PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return `[REDACTED_${label}]`;
    });
  }
  return { text: out, count };
}

/**
 * Fast structural code compressor modeled after Repomix v1.19.0 `--compress`:
 * Keeps imports, exports, classes, structs, traits, interfaces, type aliases, enums,
 * C/C++ `#define`/`typedef`, Rust/Java/C# fields, CSS at-rules, and function/method signatures
 * while stripping implementation bodies to cut token usage by ~60-75%.
 */
export function compressSourceCode(content: string, filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length <= 24) return content;

  // Python / Ruby indentation-based structural compression
  if (ext === ".py" || ext === ".rb") {
    const out: string[] = [];
    const declRe =
      ext === ".py"
        ? /^(?:import\s|from\s|class\s|def\s|async\s+def\s|@|\s+(?:def\s|async\s+def\s|class\s|@)|[A-Z_][A-Z0-9_]*\s*[:=])/
        : /^(?:require|module\s|class\s|def\s|\s+(?:def\s|attr_|include\s|extend\s))/;
    let skipped = false;
    for (const line of lines) {
      if (declRe.test(line)) {
        out.push(line);
        skipped = false;
      } else if (!skipped && out.length > 0 && line.trim()) {
        out.push("    # ...");
        skipped = true;
      }
    }
    return out.length >= 3 ? out.join("\n") : content;
  }

  // Brace-delimited languages (TS, JS, Go, Rust, Java, C#, C/C++, Swift, CSS/SCSS)
  const braceLangs = new Set([
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ".go", ".rs", ".java", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".swift", ".kt", ".css", ".scss",
  ]);
  if (!braceLangs.has(ext)) {
    // For Markdown/JSON/YAML/HTML: keep headings/top lines compactly
    if (ext === ".md") {
      const headings = lines.filter((l) => /^#{1,4}\s/.test(l) || /^[-*]\s+\*\*/.test(l));
      return headings.length >= 4 && lines.length > 80 ? headings.join("\n") : content;
    }
    return content;
  }

  const keepDeclRe =
    /^(?:\s*)(?:import\b|export\b|declare\b|type\s|interface\s|enum\s|class\s|abstract\s+class\s|function\b|async\s+function\b|const\s+\w+\s*(?::|=)|let\s+\w+\s*:|package\s|func\s|struct\s|pub\s|fn\s|impl\s|trait\s|mod\s|use\s|#include\b|#define\b|typedef\b|public\s|private\s|protected\s|static\s|protocol\s|extension\s|@[a-zA-Z-]+)/;

  const out: string[] = [];
  let braceDepth = 0;
  let insideBody = false;
  let bodyStartDepth = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;

    if (insideBody) {
      braceDepth += opens - closes;
      if (braceDepth <= bodyStartDepth) {
        insideBody = false;
      }
      continue;
    }

    // Keep top-level or class-level declarations (depth 0 or 1)
    if (braceDepth <= 1 && (keepDeclRe.test(line) || trimmed === "}" || trimmed === "};")) {
      // Check if this declaration opens a function/method body (vs a type/interface/class/struct/enum container)
      const isContainer = /\b(?:class|interface|enum|struct|trait|impl|namespace|module|protocol|extension)\b/.test(trimmed);
      const isFuncLike =
        !isContainer &&
        (/\b(?:function|fn|func|def)\b/.test(trimmed) ||
          /=>\s*\{/.test(trimmed) ||
          /^\s*(?:public|private|protected|async|static|override|export)?\s*[a-zA-Z_$][\w$]*\s*\([^)]*\)[^{]*\{/.test(line));

      if (isFuncLike && opens > closes) {
        out.push(line.replace(/\{.*$/, "{ /* ... */ }"));
        bodyStartDepth = braceDepth;
        braceDepth += opens - closes;
        insideBody = true;
        continue;
      }
      out.push(line);
    }

    braceDepth = Math.max(0, braceDepth + opens - closes);
  }

  // Deduplicate consecutive identical/blank lines
  const deduped: string[] = [];
  for (const l of out) {
    if (l.trim() === "" && deduped[deduped.length - 1]?.trim() === "") continue;
    deduped.push(l);
  }
  const result = deduped.join("\n").trim();
  return result.length >= 40 && result.length < content.length ? result : content;
}

function buildDirectoryTree(relPaths: string[]): string {
  const root: Record<string, unknown> = {};
  for (const rel of relPaths) {
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (i === parts.length - 1) {
        cur[p] = null;
      } else {
        if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
        cur = cur[p] as Record<string, unknown>;
      }
    }
  }
  const lines: string[] = [];
  const render = (node: Record<string, unknown>, prefix: string) => {
    const keys = Object.keys(node).sort((a, b) => {
      const aDir = node[a] !== null;
      const bDir = node[b] !== null;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.localeCompare(b);
    });
    keys.forEach((k, idx) => {
      const isLast = idx === keys.length - 1;
      const connector = isLast ? "└── " : "├── ";
      const isDir = node[k] !== null;
      lines.push(prefix + connector + k + (isDir ? "/" : ""));
      if (isDir) {
        render(node[k] as Record<string, unknown>, prefix + (isLast ? "    " : "│   "));
      }
    });
  };
  render(root, "");
  return lines.join("\n");
}

function escapeXmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Packs a local repository (or subdirectory) into a single token-counted XML, Markdown, or JSON
 * bundle with `.gitignore` filtering, secret redaction, and optional structural `--compress`.
 */
export async function packRepo(options: PackRepoOptions): Promise<PackRepoResult> {
  const rootDir = path.resolve(options.rootDir);
  const scanRoot = options.subpath ? path.resolve(rootDir, options.subpath) : rootDir;
  if (!scanRoot.startsWith(rootDir)) {
    throw new Error(`subpath escapes workspace root: ${options.subpath}`);
  }

  const format: RepoPackFormat = options.format ?? "xml";
  const compress = Boolean(options.compress);
  const maxFileBytes = options.maxFileBytes ?? 350_000;
  const maxTokens = options.maxTokens ?? 120_000;
  const securityCheck = options.securityCheck !== false;

  const includeRes = (options.include ?? []).filter(Boolean).map(globToRegExp);
  const ignoreRes = [
    ...(await loadGitignorePatterns(rootDir)),
    ...(options.ignore ?? []).filter(Boolean).map(globToRegExp),
  ];

  const collectedPaths: string[] = [];
  let skippedCount = 0;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 10) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(rootDir, abs).replaceAll("\\", "/");
      if (ent.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(ent.name) || matchesAnyPattern(rel, ignoreRes)) {
          skippedCount++;
          continue;
        }
        await walk(abs, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (DEFAULT_IGNORE_FILES.has(ent.name) || BINARY_EXTS.has(ext) || matchesAnyPattern(rel, ignoreRes)) {
          skippedCount++;
          continue;
        }
        if (includeRes.length > 0 && !matchesAnyPattern(rel, includeRes)) {
          skippedCount++;
          continue;
        }
        collectedPaths.push(rel);
      }
    }
  };

  await walk(scanRoot, 0);

  const files: PackedFileEntry[] = [];
  let rawChars = 0;
  let totalChars = 0;
  let totalTokensEst = 0;
  let redactedSecretsCount = 0;

  for (const rel of collectedPaths) {
    const abs = path.join(rootDir, rel);
    try {
      const st = await stat(abs);
      if (st.size === 0 || st.size > maxFileBytes) {
        skippedCount++;
        continue;
      }
      const buf = await readFile(abs);
      // Skip NUL-containing binary files
      if (buf.subarray(0, 4096).includes(0)) {
        skippedCount++;
        continue;
      }
      let text = buf.toString("utf8");
      rawChars += text.length;

      if (securityCheck) {
        const sec = redactSecrets(text);
        text = sec.text;
        redactedSecretsCount += sec.count;
      }

      const finalContent = compress ? compressSourceCode(text, rel) : text;
      const tokensEst = Math.max(1, Math.ceil(finalContent.length / 4));
      if (totalTokensEst + tokensEst > maxTokens && files.length > 0) {
        skippedCount++;
        continue;
      }
      totalChars += finalContent.length;
      totalTokensEst += tokensEst;
      files.push({
        path: rel,
        chars: finalContent.length,
        tokensEst,
        compressed: compress && finalContent.length < text.length,
        content: finalContent,
      });
    } catch {
      skippedCount++;
    }
  }

  const rawTokensEst = Math.max(1, Math.ceil(rawChars / 4));
  const compressionRatioPct =
    rawChars > 0 ? Math.max(0, Math.round(((rawChars - totalChars) / rawChars) * 100)) : 0;
  const tree = buildDirectoryTree(files.map((f) => f.path));
  const topFiles = files
    .slice()
    .sort((a, b) => b.tokensEst - a.tokensEst)
    .slice(0, 10)
    .map((f) => ({ path: f.path, tokensEst: f.tokensEst }));

  let output: string;
  if (format === "json") {
    output = JSON.stringify(
      {
        summary: {
          fileCount: files.length,
          skippedCount,
          compressed: compress,
          totalTokensEst,
          rawTokensEst,
          compressionRatioPct,
          redactedSecretsCount,
        },
        directoryStructure: tree,
        files: files.map((f) => ({ path: f.path, tokensEst: f.tokensEst, content: f.content })),
      },
      null,
      2,
    );
  } else if (format === "markdown") {
    const parts = [
      `# Packed Repository (${files.length} files · ~${totalTokensEst.toLocaleString()} tokens${compress ? ` · -${compressionRatioPct}% compressed` : ""})`,
      "",
      "## Directory Structure",
      "```text",
      tree,
      "```",
      "",
      "## Files",
    ];
    for (const f of files) {
      const lang = path.extname(f.path).slice(1) || "text";
      parts.push(`\n### ${f.path}\n\`\`\`${lang}\n${f.content}\n\`\`\``);
    }
    output = parts.join("\n");
  } else {
    const parts = [
      `<repomix_pack files="${files.length}" tokens_est="${totalTokensEst}" compressed="${compress}" saved_pct="${compressionRatioPct}">`,
      `<directory_structure>\n${tree}\n</directory_structure>`,
      `<files>`,
    ];
    for (const f of files) {
      parts.push(`<file path="${escapeXmlAttr(f.path)}">\n${f.content}\n</file>`);
    }
    parts.push(`</files>`, `</repomix_pack>`);
    output = parts.join("\n");
  }

  let savedPath: string | undefined;
  if (options.saveToFile) {
    const dst = path.resolve(rootDir, options.saveToFile);
    if (!dst.startsWith(rootDir)) {
      throw new Error(`saveToFile escapes workspace root: ${options.saveToFile}`);
    }
    await mkdir(path.dirname(dst), { recursive: true });
    await writeFile(dst, output, "utf8");
    savedPath = path.relative(rootDir, dst).replaceAll("\\", "/");
  }

  return {
    format,
    compressed: compress,
    fileCount: files.length,
    skippedCount,
    redactedSecretsCount,
    totalChars,
    rawChars,
    totalTokensEst,
    rawTokensEst,
    compressionRatioPct,
    topFiles,
    tree,
    output,
    savedPath,
  };
}

function normalizeRemoteRepoUrl(repo: string): string {
  const trimmed = repo.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return `https://github.com/${trimmed}.git`;
  }
  throw new Error(`Invalid remote repo specifier: "${repo}". Use "owner/repo" or an https:// Git URL.`);
}

/**
 * Shallow-clones a remote Git repository (`owner/repo` or `https://...`) into an isolated
 * temp folder, packs it with `packRepo`, and cleans up automatically.
 */
export async function packRemoteRepo(
  options: Omit<PackRepoOptions, "rootDir"> & { repo: string; branch?: string },
): Promise<PackRepoResult> {
  const url = normalizeRemoteRepoUrl(options.repo);
  const tmpDir = path.join(os.tmpdir(), `lc4-repomix-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  await mkdir(tmpDir, { recursive: true });
  try {
    const cloneArgs = ["clone", "--depth", "1", "--single-branch"];
    if (options.branch) cloneArgs.push("--branch", options.branch);
    cloneArgs.push(url, tmpDir);

    await new Promise<void>((resolve, reject) => {
      execFile("git", cloneArgs, { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 }, (err, _stdout, stderr) => {
        if (err) reject(new Error(`git clone failed: ${stderr || err.message}`));
        else resolve();
      });
    });

    return await packRepo({
      ...options,
      rootDir: tmpDir,
      saveToFile: undefined,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Built-in Repomix tools (`pack_repo` & `pack_remote_repo`) for LightCode4 agents.
 */
export function createRepomixTools(): ToolDefinition[] {
  const packRepoTool: ToolDefinition<{
    subpath?: string;
    format?: RepoPackFormat;
    compress?: boolean;
    include?: string[];
    ignore?: string[];
    maxTokens?: number;
    saveToFile?: string;
  }> = {
    name: "pack_repo",
    description:
      "Pack the workspace (or a subdirectory) into a single AI-friendly XML/Markdown/JSON bundle with directory tree, token counts, .gitignore + secret redaction, and optional structural --compress (~65% fewer tokens).",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        subpath: { type: "string", description: "Optional subdirectory relative to workspace root (e.g. 'src/agent')" },
        format: { type: "string", enum: ["xml", "markdown", "json"], description: "Output format (default: xml)" },
        compress: {
          type: "boolean",
          description: "Enable structural code compression (keep imports/exports/types/signatures, strip bodies; default: true)",
        },
        include: { type: "array", items: { type: "string" }, description: "Optional glob patterns to include" },
        ignore: { type: "array", items: { type: "string" }, description: "Optional glob patterns to ignore" },
        maxTokens: { type: "number", description: "Max estimated tokens to include (default: 40000 for inline tool output)" },
        saveToFile: { type: "string", description: "Optional relative file path to write the packed output (e.g. '.harness/repo-pack.xml')" },
      },
    },
    async execute(args, ctx) {
      const res = await packRepo({
        rootDir: ctx.workspaceDir,
        subpath: args.subpath,
        format: args.format ?? "xml",
        compress: args.compress ?? true,
        include: args.include,
        ignore: args.ignore,
        maxTokens: args.maxTokens ?? 40_000,
        saveToFile: args.saveToFile,
      });
      const header = [
        `Packed ${res.fileCount} files (~${res.totalTokensEst.toLocaleString()} tok${res.compressed ? `, -${res.compressionRatioPct}% compressed from ~${res.rawTokensEst.toLocaleString()} tok` : ""}${res.redactedSecretsCount ? `, ${res.redactedSecretsCount} secret(s) redacted` : ""}${res.savedPath ? `, saved to ${res.savedPath}` : ""}).`,
        res.topFiles.length ? `Top files: ${res.topFiles.slice(0, 5).map((f) => `${f.path} (~${f.tokensEst}t)`).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        content: args.saveToFile ? `${header}\n\nDirectory Tree:\n${res.tree}` : `${header}\n\n${res.output}`,
        metadata: {
          fileCount: res.fileCount,
          totalTokensEst: res.totalTokensEst,
          compressionRatioPct: res.compressionRatioPct,
          savedPath: res.savedPath,
        },
      };
    },
  };

  const packRemoteRepoTool: ToolDefinition<{
    repo: string;
    branch?: string;
    subpath?: string;
    format?: RepoPackFormat;
    compress?: boolean;
    include?: string[];
    maxTokens?: number;
  }> = {
    name: "pack_remote_repo",
    description:
      "Shallow-clone and pack a remote GitHub repository (e.g. 'owner/repo' or https://github.com/...) into a compressed architectural overview with directory tree and token stats.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "GitHub 'owner/repo' or https:// Git URL" },
        branch: { type: "string", description: "Optional branch or tag name" },
        subpath: { type: "string", description: "Optional subdirectory inside the remote repo" },
        format: { type: "string", enum: ["xml", "markdown", "json"], description: "Output format (default: xml)" },
        compress: { type: "boolean", description: "Enable structural compression (default: true)" },
        include: { type: "array", items: { type: "string" }, description: "Optional glob patterns to include" },
        maxTokens: { type: "number", description: "Max estimated tokens to return (default: 35000)" },
      },
      required: ["repo"],
    },
    async execute(args) {
      const res = await packRemoteRepo({
        repo: args.repo,
        branch: args.branch,
        subpath: args.subpath,
        format: args.format ?? "xml",
        compress: args.compress ?? true,
        include: args.include,
        maxTokens: args.maxTokens ?? 35_000,
      });
      return {
        content: `Packed remote repo ${args.repo}: ${res.fileCount} files (~${res.totalTokensEst.toLocaleString()} tok${res.compressed ? `, -${res.compressionRatioPct}% compressed` : ""}).\n\n${res.output}`,
        metadata: {
          repo: args.repo,
          fileCount: res.fileCount,
          totalTokensEst: res.totalTokensEst,
          compressionRatioPct: res.compressionRatioPct,
        },
      };
    },
  };

  return [packRepoTool as ToolDefinition, packRemoteRepoTool as ToolDefinition];
}
