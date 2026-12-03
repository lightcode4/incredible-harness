import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveSafePath } from "./tools/builtins.ts";
import { detectMediaItemFromPath } from "./tools/media.ts";
import type { ToolDefinition } from "./types.ts";

export interface TypstRuntimeStatus {
  installed: boolean;
  source: "bundled" | "managed" | "system" | "none";
  binaryPath: string | null;
  version: string | null;
  managedDir: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface TypstAssetLike {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface TypstInstallProgress {
  stage: "checking" | "downloading" | "extracting" | "verifying" | "done";
  message: string;
  percent?: number;
}

export interface CompileTypstOptions {
  source?: string;
  inputPath?: string;
  format?: "svg" | "pdf" | "png";
  outputPath?: string;
  theme?: "dark" | "light";
  workspaceDir?: string;
  ppi?: number;
}

export interface CompileTypstResult {
  ok: boolean;
  format: "svg" | "pdf" | "png";
  svgs?: string[];
  outputPath?: string;
  sizeBytes?: number;
  error?: string;
  missingBinary?: boolean;
}

export function getManagedTypstBinDir(): string {
  return path.join(os.homedir(), ".lightcode4", "bin");
}

function typstExeName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "typst.exe" : "typst";
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function execQuick(
  cmd: string,
  args: string[],
  timeoutMs = 30_000,
  cwd?: string,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ""),
        stderr: String(stderr || (err ? err.message : "")),
      });
    });
  });
}

/**
 * Resolves `typst` prioritizing bundled app resources, then `~/.lightcode4/bin/`,
 * then Homebrew/system PATH installations.
 */
export async function resolveTypstBinary(): Promise<{
  binaryPath: string | null;
  source: "bundled" | "managed" | "system" | "none";
}> {
  const exe = typstExeName();

  // 1. Bundled inside app resources
  const bundledDirs = [
    process.env.LIGHTCODE_RESOURCES_DIR ? path.join(process.env.LIGHTCODE_RESOURCES_DIR, "bin") : "",
    path.join(path.dirname(process.execPath), "resources", "bin"),
    path.join(path.dirname(process.execPath), "..", "Resources", "bin"),
  ].filter(Boolean);
  for (const d of bundledDirs) {
    const p = path.join(d, exe);
    if (await fileExists(p)) return { binaryPath: p, source: "bundled" };
  }

  // 2. Managed ~/.lightcode4/bin
  const managed = path.join(getManagedTypstBinDir(), exe);
  if (await fileExists(managed)) return { binaryPath: managed, source: "managed" };

  // 3. System candidates + PATH
  const sysCandidates =
    process.platform === "win32"
      ? [
          path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", exe),
          path.join(process.env.USERPROFILE || "", ".cargo", "bin", exe),
          path.join(process.env.ProgramFiles || "C:\\Program Files", "typst", exe),
        ]
      : [
          "/opt/homebrew/bin/typst",
          "/usr/local/bin/typst",
          path.join(os.homedir(), ".cargo", "bin", "typst"),
          "/usr/bin/typst",
        ];
  for (const c of sysCandidates) {
    if (c && (await fileExists(c))) return { binaryPath: c, source: "system" };
  }

  const locator = process.platform === "win32" ? "where" : "which";
  const found = await execQuick(locator, [exe], 3000);
  if (found.ok) {
    const hit = found.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (hit && (await fileExists(hit))) return { binaryPath: hit, source: "system" };
  }

  return { binaryPath: null, source: "none" };
}

export async function getTypstRuntimeStatus(): Promise<TypstRuntimeStatus> {
  const { binaryPath, source } = await resolveTypstBinary();
  let version: string | null = null;
  if (binaryPath) {
    const res = await execQuick(binaryPath, ["--version"], 5000);
    version = res.stdout.trim().split(/\r?\n/)[0]?.slice(0, 64) || null;
  }
  return {
    installed: Boolean(binaryPath),
    source,
    binaryPath,
    version,
    managedDir: getManagedTypstBinDir(),
    platform: process.platform,
    arch: process.arch,
  };
}

/**
 * Selects the official prebuilt `typst/typst` GitHub Release archive for the host OS/arch.
 */
export function selectTypstReleaseAsset(
  assets: TypstAssetLike[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): TypstAssetLike | null {
  const patterns: RegExp[] =
    platform === "darwin"
      ? arch === "arm64"
        ? [/typst-aarch64-apple-darwin\.tar\.xz$/i]
        : [/typst-x86_64-apple-darwin\.tar\.xz$/i]
      : platform === "win32"
        ? [/typst-x86_64-pc-windows-msvc\.zip$/i]
        : arch === "arm64"
          ? [/typst-aarch64-unknown-linux-musl\.tar\.xz$/i]
          : [/typst-x86_64-unknown-linux-musl\.tar\.xz$/i];

  for (const re of patterns) {
    const hit = assets.find((a) => re.test(a.name));
    if (hit) return hit;
  }
  return null;
}

async function findFileRecursive(dir: string, targetName: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isFile() && ent.name === targetName) return full;
    if (ent.isDirectory()) {
      const sub = await findFileRecursive(full, targetName);
      if (sub) return sub;
    }
  }
  return null;
}

/**
 * 1-Click managed installer for official `typst/typst` prebuilt binary into `~/.lightcode4/bin/`.
 */
export async function installTypstRuntime(options?: {
  onProgress?: (p: TypstInstallProgress) => void;
  releaseApiUrl?: string;
}): Promise<TypstRuntimeStatus> {
  const emit = options?.onProgress ?? (() => {});
  const apiUrl = options?.releaseApiUrl ?? "https://api.github.com/repos/typst/typst/releases/latest";

  emit({ stage: "checking", message: "Checking latest typst/typst release…" });
  const relRes = await fetch(apiUrl, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "LightCode4-Typst-Installer" },
  });
  if (!relRes.ok) {
    throw new Error(`Failed to fetch typst release metadata (HTTP ${relRes.status})`);
  }
  const relJson = (await relRes.json()) as { tag_name?: string; assets?: TypstAssetLike[] };
  const asset = selectTypstReleaseAsset(relJson.assets ?? []);
  if (!asset) {
    throw new Error(`No compatible Typst binary found for ${process.platform}/${process.arch}.`);
  }

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "lc4-typst-"));
  const archivePath = path.join(tmpRoot, asset.name);
  const extractDir = path.join(tmpRoot, "extract");
  await mkdir(extractDir, { recursive: true });

  try {
    emit({ stage: "downloading", message: `Downloading ${asset.name} (${relJson.tag_name ?? "latest"})…`, percent: 0 });
    const dlRes = await fetch(asset.browser_download_url, {
      headers: { "User-Agent": "LightCode4-Typst-Installer" },
      redirect: "follow",
    });
    if (!dlRes.ok || !dlRes.body) {
      throw new Error(`Failed downloading ${asset.name} (HTTP ${dlRes.status})`);
    }
    const total = Number(dlRes.headers.get("content-length") || asset.size || 0);
    let loaded = 0;
    let lastEmit = 0;
    const reader = dlRes.body.getReader();
    const readable = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          loaded += value.byteLength;
          const now = Date.now();
          if (now - lastEmit > 250) {
            lastEmit = now;
            const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : undefined;
            emit({ stage: "downloading", message: `Downloading ${asset.name}… ${pct ?? 0}%`, percent: pct });
          }
          this.push(Buffer.from(value));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });
    await pipeline(readable, createWriteStream(archivePath));

    emit({ stage: "extracting", message: "Extracting typst to ~/.lightcode4/bin…", percent: 100 });
    if (/\.zip$/i.test(asset.name)) {
      if (process.platform === "win32") {
        const ps = await execQuick(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          90_000,
        );
        if (!ps.ok) throw new Error(`Extract failed: ${ps.stderr}`);
      } else {
        const uz = await execQuick("unzip", ["-oq", archivePath, "-d", extractDir], 90_000);
        if (!uz.ok) throw new Error(`Extract failed: ${uz.stderr}`);
      }
    } else {
      const tar = await execQuick("tar", ["-xJf", archivePath, "-C", extractDir], 90_000);
      if (!tar.ok) throw new Error(`Extract failed: ${tar.stderr}`);
    }

    const binName = typstExeName();
    const extractedBin = await findFileRecursive(extractDir, binName);
    if (!extractedBin) throw new Error(`Archive ${asset.name} did not contain ${binName}.`);

    const managedDir = getManagedTypstBinDir();
    await mkdir(managedDir, { recursive: true });
    const dst = path.join(managedDir, binName);
    await copyFile(extractedBin, dst);
    if (process.platform !== "win32") await chmod(dst, 0o755);

    emit({ stage: "verifying", message: "Verifying typst binary…" });
    const status = await getTypstRuntimeStatus();
    emit({ stage: "done", message: `Installed ${status.version || "typst"} ready!`, percent: 100 });
    return status;
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Wraps inline Typst snippets with theme-aware auto-height page defaults (inspired by
 * `cc-intelligent-ui`) unless the user already declared `#set page(...)`.
 */
export function prepareTypstSnippet(source: string, theme: "dark" | "light" = "dark"): string {
  const trimmed = source.trim();
  if (/#set\s+page\s*\(/i.test(trimmed)) return trimmed;
  const fg = theme === "light" ? "#1c1917" : "#ececec";
  const bg = theme === "light" ? "none" : "none";
  const preamble = [
    `#set page(width: 480pt, height: auto, margin: 14pt, fill: ${bg})`,
    `#set text(font: ("Inter", "SF Pro Text", "Segoe UI", "DejaVu Sans"), size: 10.5pt, fill: rgb("${fg}"))`,
  ].join("\n");
  return `${preamble}\n\n${trimmed}\n`;
}

/**
 * Compiles Typst markup (or a workspace `.typ` file) to crisp SVG pages, PDF, or PNG.
 * Gracefully returns `{ ok: false, error, missingBinary }` so callers fall back cleanly.
 */
export async function compileTypst(options: CompileTypstOptions): Promise<CompileTypstResult> {
  const format = options.format ?? "svg";
  const { binaryPath } = await resolveTypstBinary();
  if (!binaryPath) {
    return {
      ok: false,
      format,
      missingBinary: true,
      error: "Typst binary not installed. Install via 1-click button or `brew install typst`.",
    };
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lc4-typst-compile-"));
  try {
    let inputFile = options.inputPath ? path.resolve(options.inputPath) : "";
    if (!inputFile) {
      const prepared =
        format === "svg"
          ? prepareTypstSnippet(options.source ?? "", options.theme ?? "dark")
          : String(options.source ?? "");
      inputFile = path.join(tmpDir, "snippet.typ");
      await writeFile(inputFile, prepared, "utf8");
    }

    const rootArgs = options.workspaceDir ? ["--root", path.resolve(options.workspaceDir)] : [];

    if (format === "svg" && !options.outputPath) {
      const outTpl = path.join(tmpDir, "page-{p}.svg");
      const res = await execQuick(binaryPath, ["compile", ...rootArgs, "--format", "svg", inputFile, outTpl], 30_000);
      if (!res.ok) {
        return { ok: false, format, error: (res.stderr || res.stdout || "Typst compile failed").trim().slice(0, 1200) };
      }
      const files = (await readdir(tmpDir))
        .filter((f) => f.endsWith(".svg"))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const svgs: string[] = [];
      for (const f of files) {
        svgs.push(await readFile(path.join(tmpDir, f), "utf8"));
      }
      return { ok: svgs.length > 0, format, svgs };
    }

    const outAbs = options.outputPath
      ? path.resolve(options.outputPath)
      : path.join(tmpDir, `output.${format}`);
    await mkdir(path.dirname(outAbs), { recursive: true });
    const ppiArgs = format === "png" ? ["--ppi", String(options.ppi ?? 180)] : [];
    const res = await execQuick(
      binaryPath,
      ["compile", ...rootArgs, ...ppiArgs, "--format", format, inputFile, outAbs],
      60_000,
    );
    if (!res.ok) {
      return { ok: false, format, error: (res.stderr || res.stdout || "Typst compile failed").trim().slice(0, 1200) };
    }
    const buf = await readFile(outAbs);
    return {
      ok: true,
      format,
      outputPath: outAbs,
      sizeBytes: buf.byteLength,
      svgs: format === "svg" ? [buf.toString("utf8")] : undefined,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * First-class `render_typst` agent tool: compiles Typst markup or `.typ` files into
 * publication-grade SVG diagrams, PNG figures, or multi-page PDF reports.
 */
export function createTypstTools(): ToolDefinition[] {
  const renderTypstTool: ToolDefinition<{
    title?: string;
    source?: string;
    inputPath?: string;
    outputPath?: string;
    format?: "svg" | "pdf" | "png";
    theme?: "dark" | "light";
  }> = {
    name: "render_typst",
    description:
      "Compile Typst markup or a workspace .typ document into publication-grade vector SVG, high-DPI PNG, or multi-page PDF (ideal for academic papers, equations, tables, diagrams, and ShowYourWork reports).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Title for the artifact or output." },
        source: { type: "string", description: "Inline Typst markup source (alternative to inputPath)." },
        inputPath: { type: "string", description: "Path to an existing .typ file in the workspace." },
        outputPath: { type: "string", description: "Optional output path in workspace (e.g. 'reports/paper.pdf' or 'figures/diagram.svg')." },
        format: { type: "string", enum: ["svg", "pdf", "png"], description: "Target format (default: svg for snippets, pdf if outputPath ends in .pdf)." },
        theme: { type: "string", enum: ["dark", "light"], description: "Theme hint for inline SVG snippets." },
      },
    },
    async execute(args, ctx) {
      const format =
        args.format ??
        (args.outputPath?.toLowerCase().endsWith(".pdf")
          ? "pdf"
          : args.outputPath?.toLowerCase().endsWith(".png")
            ? "png"
            : "svg");
      const absIn = args.inputPath ? resolveSafePath(ctx.workspaceDir, args.inputPath, ctx.allowedDirs) : undefined;
      const absOut = args.outputPath ? resolveSafePath(ctx.workspaceDir, args.outputPath, ctx.allowedDirs) : undefined;
      const res = await compileTypst({
        source: args.source,
        inputPath: absIn,
        outputPath: absOut,
        format,
        theme: args.theme ?? "dark",
        workspaceDir: ctx.workspaceDir,
      });
      if (!res.ok) {
        return { content: `Typst compile error: ${res.error}`, isError: true };
      }
      if (format === "svg" && res.svgs?.[0] && !absOut) {
        ctx.emit?.({
          type: "artifact_created",
          artifact: {
            id: `typst_${Date.now()}`,
            title: args.title || "Typst Render",
            kind: "svg",
            content: res.svgs.join("\n"),
          },
        });
      }
      if (absOut) {
        const item = await detectMediaItemFromPath(ctx.workspaceDir, absOut, { allowedDirs: ctx.allowedDirs }).catch(() => null);
        if (item) ctx.emit?.({ type: "media_output", item });
        const relOut = path.relative(ctx.workspaceDir, absOut).replaceAll("\\", "/");
        return {
          content: `Compiled Typst ${format.toUpperCase()} -> ${relOut} (${Math.round((res.sizeBytes ?? 0) / 1024)} KB).`,
          metadata: { outputPath: relOut, format, sizeBytes: res.sizeBytes },
        };
      }
      return {
        content: `Compiled Typst ${format.toUpperCase()} (${res.svgs?.length ?? 1} page(s)) and opened in Artifacts panel.`,
        metadata: { format, pages: res.svgs?.length ?? 1 },
      };
    },
  };

  return [renderTypstTool as ToolDefinition];
}
