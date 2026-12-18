import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { resolveSafePath } from "./tools/builtins.ts";
import { detectMediaItemFromPath } from "./tools/media.ts";
import type { ToolDefinition } from "./types.ts";

export const FFMPEG_STATIC_RELEASE_TAG = "b6.1.1";
export const FFMPEG_STATIC_BASE_URL = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_STATIC_RELEASE_TAG}`;

export interface FfmpegBinaryResolution {
  ffmpegPath: string | null;
  ffprobePath: string | null;
  source: "bundled" | "managed" | "system" | "none";
  binDir: string | null;
}

export interface FfmpegRuntimeStatus extends FfmpegBinaryResolution {
  installed: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
  managedDir: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface FfmpegInstallProgress {
  stage: "checking" | "downloading" | "verifying" | "done";
  binary?: "ffmpeg" | "ffprobe";
  message: string;
  percent?: number;
}

export function getManagedFfmpegBinDir(): string {
  return path.join(os.homedir(), ".lightcode4", "bin");
}

function exeSuffix(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? ".exe" : "";
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function execBin(
  cmd: string,
  args: string[],
  timeoutMs = 120_000,
  cwd?: string,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : err ? 1 : 0;
      resolve({
        ok: !err,
        stdout: String(stdout || ""),
        stderr: String(stderr || (err ? err.message : "")),
        code,
      });
    });
  });
}

/**
 * Returns the exact static asset filename on `eugeneware/ffmpeg-static` (`b6.1.1`)
 * for the requested binary (`ffmpeg` or `ffprobe`), platform, and CPU architecture.
 */
export function getFfmpegStaticAssetName(
  binary: "ffmpeg" | "ffprobe",
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin") {
    if (arch === "arm64") return `${binary}-darwin-arm64`;
    if (arch === "x64") return `${binary}-darwin-x64`;
    return null;
  }
  if (platform === "win32") {
    if (arch === "x64" || arch === "arm64") return `${binary}-win32-x64`;
    if (arch === "ia32") return `${binary}-win32-ia32`;
    return null;
  }
  if (platform === "linux") {
    if (arch === "x64") return `${binary}-linux-x64`;
    if (arch === "arm64") return `${binary}-linux-arm64`;
    return null;
  }
  return null;
}

function getBundledBinDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.LIGHTCODE_RESOURCES_DIR) {
    dirs.push(path.join(process.env.LIGHTCODE_RESOURCES_DIR, "bin"));
  }
  const execDir = path.dirname(process.execPath);
  dirs.push(
    path.join(execDir, "resources", "bin"),
    path.join(execDir, "..", "Resources", "bin"),
  );
  return Array.from(new Set(dirs.map((d) => path.resolve(d))));
}

async function resolveSingleFromPath(binName: string): Promise<string | null> {
  const locator = process.platform === "win32" ? "where" : "which";
  const res = await execBin(locator, [binName], 3000);
  if (!res.ok) return null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && (await fileExists(trimmed))) return trimmed;
  }
  return null;
}

/**
 * Resolves `ffmpeg` and `ffprobe` in priority order:
 * 1. Bundled inside LightCode4 app resources (`Resources/bin/` or `resources/bin/`)
 * 2. Managed LightCode4 bin directory (`~/.lightcode4/bin/`)
 * 3. Explicit env override (`LIGHTCODE_FFMPEG_PATH` / `FFMPEG_PATH`)
 * 4. System installs (Homebrew, `/usr/local/bin`, Windows `Program Files`, or `PATH`)
 */
export async function resolveFfmpegBinaries(): Promise<FfmpegBinaryResolution> {
  const ext = exeSuffix();
  const ffName = `ffmpeg${ext}`;
  const fpName = `ffprobe${ext}`;

  // 1. Bundled inside LightCode4.app or Windows LightCode4 resources/bin
  for (const dir of getBundledBinDirs()) {
    const ff = path.join(dir, ffName);
    if (await fileExists(ff)) {
      const fp = path.join(dir, fpName);
      return {
        ffmpegPath: ff,
        ffprobePath: (await fileExists(fp)) ? fp : null,
        source: "bundled",
        binDir: dir,
      };
    }
  }

  // 2. Managed ~/.lightcode4/bin
  const managedDir = getManagedFfmpegBinDir();
  const managedFf = path.join(managedDir, ffName);
  if (await fileExists(managedFf)) {
    const managedFp = path.join(managedDir, fpName);
    return {
      ffmpegPath: managedFf,
      ffprobePath: (await fileExists(managedFp)) ? managedFp : null,
      source: "managed",
      binDir: managedDir,
    };
  }

  // 3. Explicit environment variable override
  const envFf = process.env.LIGHTCODE_FFMPEG_PATH || process.env.FFMPEG_PATH;
  if (envFf && (await fileExists(envFf))) {
    const envFp =
      process.env.LIGHTCODE_FFPROBE_PATH ||
      process.env.FFPROBE_PATH ||
      path.join(path.dirname(envFf), fpName);
    return {
      ffmpegPath: envFf,
      ffprobePath: envFp && (await fileExists(envFp)) ? envFp : null,
      source: "system",
      binDir: path.dirname(envFf),
    };
  }

  // 4. System locations + PATH
  const sysDirs =
    process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles || "C:\\Program Files", "ffmpeg", "bin"),
          path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links"),
          "C:\\ffmpeg\\bin",
        ]
      : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

  for (const dir of sysDirs) {
    const ff = path.join(dir, ffName);
    if (dir && (await fileExists(ff))) {
      const fp = path.join(dir, fpName);
      return {
        ffmpegPath: ff,
        ffprobePath: (await fileExists(fp)) ? fp : null,
        source: "system",
        binDir: dir,
      };
    }
  }

  const pathFf = await resolveSingleFromPath(ffName);
  const pathFp = await resolveSingleFromPath(fpName);
  if (pathFf) {
    return {
      ffmpegPath: pathFf,
      ffprobePath: pathFp,
      source: "system",
      binDir: path.dirname(pathFf),
    };
  }

  return { ffmpegPath: null, ffprobePath: null, source: "none", binDir: null };
}

/**
 * Wires LightCode4's resolved `ffmpeg` + `ffprobe` into `process.env` (`PATH`, `FFMPEG_PATH`,
 * `FFPROBE_PATH`) so EVERY child process, `run_shell`, `run_background`, terminal, Python script,
 * Remotion render, `yt-dlp`, subagent, MCP server, and skill can invoke `ffmpeg` / `ffprobe`
 * automatically without any manual setup.
 */
export async function wireFfmpegIntoProcessEnv(): Promise<FfmpegBinaryResolution> {
  const resolved = await resolveFfmpegBinaries();
  if (resolved.ffmpegPath) {
    process.env.FFMPEG_PATH = resolved.ffmpegPath;
  }
  if (resolved.ffprobePath) {
    process.env.FFPROBE_PATH = resolved.ffprobePath;
  }
  if (resolved.binDir) {
    const sep = path.delimiter;
    const currentPath = process.env.PATH || "";
    const parts = currentPath.split(sep).filter(Boolean);
    const normTarget = process.platform === "win32" ? resolved.binDir.toLowerCase() : resolved.binDir;
    const alreadyPresent = parts.some(
      (p) => (process.platform === "win32" ? p.toLowerCase() : p) === normTarget,
    );
    if (!alreadyPresent) {
      process.env.PATH = [resolved.binDir, ...parts].join(sep);
    }
  }
  return resolved;
}

export async function getFfmpegRuntimeStatus(): Promise<FfmpegRuntimeStatus> {
  const resolved = await resolveFfmpegBinaries();
  let ffmpegVersion: string | null = null;
  let ffprobeVersion: string | null = null;
  if (resolved.ffmpegPath) {
    const r = await execBin(resolved.ffmpegPath, ["-version"], 5000);
    const first = r.stdout.split(/\r?\n/)[0]?.trim() || "";
    const m = first.match(/ffmpeg version\s+([^\s]+)/i);
    ffmpegVersion = m?.[1] || first.slice(0, 60) || null;
  }
  if (resolved.ffprobePath) {
    const r = await execBin(resolved.ffprobePath, ["-version"], 5000);
    const first = r.stdout.split(/\r?\n/)[0]?.trim() || "";
    const m = first.match(/ffprobe version\s+([^\s]+)/i);
    ffprobeVersion = m?.[1] || first.slice(0, 60) || null;
  }
  return {
    ...resolved,
    installed: Boolean(resolved.ffmpegPath),
    ffmpegVersion,
    ffprobeVersion,
    managedDir: getManagedFfmpegBinDir(),
    platform: process.platform,
    arch: process.arch,
  };
}

/**
 * Download with a few retries. The static-binary host occasionally stalls a
 * connection on CI runners, and undici aborts the stalled stream after ~5 min
 * with a TimeoutError — which failed an entire release build on a single flake.
 * Retry with backoff before giving up. No per-attempt timeout is added on
 * purpose, so slow-but-healthy connections (end-user 1-click installs over a
 * slow link) keep working exactly as before.
 */
async function downloadGzippedStaticBinary(opts: {
  url: string;
  destPath: string;
  binary: "ffmpeg" | "ffprobe";
  onProgress?: (p: FfmpegInstallProgress) => void;
}): Promise<void> {
  const maxAttempts = 3;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await downloadGzippedStaticBinaryOnce(opts);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) break;
      opts.onProgress?.({
        stage: "downloading",
        binary: opts.binary,
        message: `Download of ${opts.binary} failed (attempt ${attempt}/${maxAttempts}): ${err instanceof Error ? err.message : String(err)} — retrying…`,
      });
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function downloadGzippedStaticBinaryOnce(opts: {
  url: string;
  destPath: string;
  binary: "ffmpeg" | "ffprobe";
  onProgress?: (p: FfmpegInstallProgress) => void;
}): Promise<void> {
  const tmpPath = `${opts.destPath}.tmp.${Date.now()}`;
  const res = await fetch(opts.url, {
    headers: { "User-Agent": "LightCode4-FFmpeg-Installer" },
    redirect: "follow",
  });
  if (!res.ok || !res.body) {
    throw new Error(`Failed downloading ${opts.binary} (${res.status}) from ${opts.url}`);
  }
  const totalBytes = Number(res.headers.get("content-length") || 0);
  let downloaded = 0;
  let lastEmit = 0;

  const reader = res.body.getReader();
  const nodeReadable = new Readable({
    async read() {
      try {
        const { done, value } = await reader.read();
        if (done) {
          this.push(null);
          return;
        }
        downloaded += value.byteLength;
        const now = Date.now();
        if (now - lastEmit > 250) {
          lastEmit = now;
          const pct = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : undefined;
          opts.onProgress?.({
            stage: "downloading",
            binary: opts.binary,
            percent: pct,
            message: `Downloading static ${opts.binary}… ${pct !== undefined ? `${pct}%` : `${Math.round(downloaded / 1048576)} MB`}`,
          });
        }
        this.push(Buffer.from(value));
      } catch (err) {
        this.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  try {
    await mkdir(path.dirname(opts.destPath), { recursive: true });
    await pipeline(nodeReadable, createGunzip(), createWriteStream(tmpPath));
    await copyFile(tmpPath, opts.destPath);
    if (!opts.destPath.endsWith(".exe")) {
      await chmod(opts.destPath, 0o755);
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * Downloads static zero-dependency `ffmpeg` + `ffprobe` binaries for any target OS/arch
 * from `eugeneware/ffmpeg-static` (`b6.1.1`). Used by BOTH:
 * - Build scripts (`build-installer.ts` & `build-windows.ts`) to bake FFmpeg into app installers
 * - Runtime 1-click installer (`~/.lightcode4/bin/`) for standalone CLI/dev setups
 */
export async function installFfmpegRuntime(options?: {
  targetDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  onProgress?: (p: FfmpegInstallProgress) => void;
}): Promise<{ ffmpegPath: string; ffprobePath: string }> {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const targetDir = options?.targetDir ?? getManagedFfmpegBinDir();
  const ext = exeSuffix(platform);
  const emit = options?.onProgress ?? (() => {});

  const ffAsset = getFfmpegStaticAssetName("ffmpeg", platform, arch);
  const fpAsset = getFfmpegStaticAssetName("ffprobe", platform, arch);
  if (!ffAsset || !fpAsset) {
    throw new Error(`No prebuilt static FFmpeg binary available for ${platform}/${arch}.`);
  }

  const ffmpegPath = path.join(targetDir, `ffmpeg${ext}`);
  const ffprobePath = path.join(targetDir, `ffprobe${ext}`);
  await mkdir(targetDir, { recursive: true });

  emit({ stage: "checking", message: `Preparing static FFmpeg ${FFMPEG_STATIC_RELEASE_TAG} (${platform}/${arch})…` });
  await downloadGzippedStaticBinary({
    url: `${FFMPEG_STATIC_BASE_URL}/${ffAsset}.gz`,
    destPath: ffmpegPath,
    binary: "ffmpeg",
    onProgress: emit,
  });
  await downloadGzippedStaticBinary({
    url: `${FFMPEG_STATIC_BASE_URL}/${fpAsset}.gz`,
    destPath: ffprobePath,
    binary: "ffprobe",
    onProgress: emit,
  });

  if (platform === process.platform && arch === process.arch) {
    emit({ stage: "verifying", message: "Verifying built-in ffmpeg & ffprobe…" });
    await wireFfmpegIntoProcessEnv();
  }
  emit({ stage: "done", message: `Static FFmpeg ${FFMPEG_STATIC_RELEASE_TAG} ready!`, percent: 100 });
  return { ffmpegPath, ffprobePath };
}

/**
 * First-class `ffmpeg_media` tool backed by LightCode4's built-in FFmpeg/FFprobe runtime.
 * Automatically emits `media_output` so newly generated videos/images/GIFs/audio display inline in chat.
 */
export function createFfmpegTools(): ToolDefinition[] {
  const ffmpegMediaTool: ToolDefinition<{
    action: "status" | "probe" | "transcode" | "thumbnail" | "trim" | "gif" | "extract_audio" | "concat" | "custom";
    input?: string;
    inputs?: string[];
    output?: string;
    start?: string | number;
    duration?: string | number;
    atSec?: number;
    width?: number;
    fps?: number;
    crf?: number;
    args?: string[];
  }> = {
    name: "ffmpeg_media",
    description:
      "Run LightCode4's built-in FFmpeg & FFprobe directly on workspace audio/video/images: probe metadata, transcode to web-safe H.264/AAC MP4 (yuv420p + faststart), extract thumbnails, trim clips, create high-quality GIFs, extract audio, concat clips, or run custom FFmpeg args. Automatically displays generated media inline in chat.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "probe", "transcode", "thumbnail", "trim", "gif", "extract_audio", "concat", "custom"],
          description: "Operation to perform.",
        },
        input: { type: "string", description: "Input file path relative to workspace (for probe/transcode/thumbnail/trim/gif/extract_audio/custom)." },
        inputs: { type: "array", items: { type: "string" }, description: "Input file paths (for concat)." },
        output: { type: "string", description: "Output file path relative to workspace." },
        start: { type: "string", description: "Start timestamp for trim (e.g. '00:00:05' or '5')." },
        duration: { type: "string", description: "Duration for trim (e.g. '10' or '00:00:10')." },
        atSec: { type: "number", description: "Timestamp in seconds for thumbnail extraction (default: 0.5)." },
        width: { type: "number", description: "Optional target width in pixels (maintains aspect ratio)." },
        fps: { type: "number", description: "Optional target FPS (e.g. 12 for GIF, 30 for MP4)." },
        crf: { type: "number", description: "H.264 CRF quality (default: 22; lower = higher quality)." },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Custom FFmpeg arguments array (for action='custom'; placeholders {input} and {output} are auto-resolved).",
        },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const bins = await wireFfmpegIntoProcessEnv();
      if (args.action === "status") {
        const st = await getFfmpegRuntimeStatus();
        return { content: JSON.stringify(st, null, 2), metadata: { status: st } };
      }

      if (args.action === "probe") {
        if (!args.input) return { content: "probe requires 'input' file path.", isError: true };
        if (!bins.ffprobePath) return { content: "ffprobe binary not found.", isError: true };
        const absIn = resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs);
        const res = await execBin(bins.ffprobePath, [
          "-v", "error",
          "-show_format",
          "-show_streams",
          "-print_format", "json",
          absIn,
        ], 30_000);
        if (!res.ok) return { content: `ffprobe failed: ${res.stderr}`, isError: true };
        return { content: res.stdout.trim() || "{}", metadata: { ffprobe: bins.ffprobePath } };
      }

      if (!bins.ffmpegPath) {
        return {
          content: "FFmpeg binary not found. Install via Models/Settings or `brew install ffmpeg`.",
          isError: true,
        };
      }

      const emitOutputMedia = async (absOut: string) => {
        const item = await detectMediaItemFromPath(ctx.workspaceDir, absOut, {
          allowedDirs: ctx.allowedDirs,
        }).catch(() => null);
        if (item) {
          ctx.emit?.({ type: "media_output", item });
        }
        return item;
      };

      const resolveOut = async (rawOut?: string, fallbackName?: string): Promise<string> => {
        const chosen = rawOut || fallbackName;
        if (!chosen) throw new Error("Missing 'output' file path.");
        const absOut = resolveSafePath(ctx.workspaceDir, chosen, ctx.allowedDirs);
        await mkdir(path.dirname(absOut), { recursive: true });
        return absOut;
      };

      try {
        let ffArgs: string[] = [];
        let absOut = "";

        if (args.action === "transcode") {
          if (!args.input) return { content: "transcode requires 'input'.", isError: true };
          const absIn = resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs);
          absOut = await resolveOut(args.output, args.input.replace(/\.[^.]+$/, ".web.mp4"));
          const vfParts: string[] = [];
          if (args.width) vfParts.push(`scale=${Math.max(16, Math.round(args.width))}:-2`);
          if (args.fps) vfParts.push(`fps=${Math.max(1, Math.min(120, args.fps))}`);
          ffArgs = [
            "-y", "-i", absIn,
            ...(vfParts.length ? ["-vf", vfParts.join(",")] : []),
            "-c:v", "libx264",
            "-pix_fmt", "yuv420p",
            "-crf", String(args.crf ?? 22),
            "-preset", "veryfast",
            "-c:a", "aac",
            "-b:a", "128k",
            "-movflags", "+faststart",
            absOut,
          ];
        } else if (args.action === "thumbnail") {
          if (!args.input) return { content: "thumbnail requires 'input'.", isError: true };
          const absIn = resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs);
          absOut = await resolveOut(args.output, args.input.replace(/\.[^.]+$/, ".jpg"));
          const at = typeof args.atSec === "number" && Number.isFinite(args.atSec) ? Math.max(0, args.atSec) : 0.5;
          ffArgs = [
            "-y", "-ss", String(at), "-i", absIn,
            "-frames:v", "1",
            ...(args.width ? ["-vf", `scale=${Math.max(16, Math.round(args.width))}:-2`] : []),
            "-q:v", "2",
            absOut,
          ];
        } else if (args.action === "trim") {
          if (!args.input) return { content: "trim requires 'input'.", isError: true };
          const absIn = resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs);
          absOut = await resolveOut(args.output, args.input.replace(/(\.[^.]+)$/, ".trimmed$1"));
          ffArgs = [
            "-y",
            ...(args.start !== undefined ? ["-ss", String(args.start)] : []),
            "-i", absIn,
            ...(args.duration !== undefined ? ["-t", String(args.duration)] : []),
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
            absOut,
          ];
        } else if (args.action === "gif") {
          if (!args.input) return { content: "gif requires 'input'.", isError: true };
          const absIn = resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs);
          absOut = await resolveOut(args.output, args.input.replace(/\.[^.]+$/, ".gif"));
          const fps = Math.max(4, Math.min(30, args.fps ?? 12));
          const w = Math.max(120, Math.round(args.width ?? 640));
          ffArgs = [
            "-y", "-i", absIn,
            "-vf", `fps=${fps},scale=${w}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
            absOut,
          ];
        } else if (args.action === "extract_audio") {
          if (!args.input) return { content: "extract_audio requires 'input'.", isError: true };
          const absIn = resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs);
          absOut = await resolveOut(args.output, args.input.replace(/\.[^.]+$/, ".mp3"));
          ffArgs = ["-y", "-i", absIn, "-vn", absOut];
        } else if (args.action === "concat") {
          const list = Array.isArray(args.inputs) ? args.inputs.filter(Boolean) : [];
          if (list.length < 2) return { content: "concat requires at least 2 files in 'inputs'.", isError: true };
          absOut = await resolveOut(args.output, "concat-output.mp4");
          const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lc4-ffconcat-"));
          const listFile = path.join(tmpDir, "list.txt");
          try {
            const lines = list.map((p) => {
              const abs = resolveSafePath(ctx.workspaceDir, p, ctx.allowedDirs).replace(/'/g, "'\\''");
              return `file '${abs}'`;
            });
            await writeFile(listFile, lines.join("\n") + "\n", "utf8");
            const res = await execBin(bins.ffmpegPath, [
              "-y", "-f", "concat", "-safe", "0", "-i", listFile,
              "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
              absOut,
            ], 300_000);
            if (!res.ok) return { content: `ffmpeg concat failed: ${res.stderr.slice(-1500)}`, isError: true };
            const item = await emitOutputMedia(absOut);
            const relOut = path.relative(ctx.workspaceDir, absOut).replaceAll("\\", "/");
            return {
              content: `Concatenated ${list.length} clips -> ${relOut}`,
              metadata: { output: relOut, media: item ?? undefined },
            };
          } finally {
            await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          }
        } else if (args.action === "custom") {
          if (!Array.isArray(args.args) || args.args.length === 0) {
            return { content: "custom action requires non-empty 'args' array.", isError: true };
          }
          const absIn = args.input ? resolveSafePath(ctx.workspaceDir, args.input, ctx.allowedDirs) : "";
          absOut = args.output ? await resolveOut(args.output) : "";
          ffArgs = args.args.map((tok) =>
            String(tok)
              .replaceAll("{input}", absIn)
              .replaceAll("{output}", absOut),
          );
        }

        const runRes = await execBin(bins.ffmpegPath, ffArgs, 300_000, ctx.workspaceDir);
        if (!runRes.ok) {
          return { content: `ffmpeg ${args.action} failed (code ${runRes.code}):\n${runRes.stderr.slice(-1800)}`, isError: true };
        }
        const item = absOut ? await emitOutputMedia(absOut) : null;
        const st = absOut ? await stat(absOut).catch(() => null) : null;
        const relOut = absOut ? path.relative(ctx.workspaceDir, absOut).replaceAll("\\", "/") : "";
        return {
          content: relOut
            ? `FFmpeg ${args.action} complete -> ${relOut}${st ? ` (${Math.round(st.size / 1024)} KB)` : ""}`
            : `FFmpeg ${args.action} complete.`,
          metadata: { output: relOut, sizeBytes: st?.size, media: item ?? undefined, ffmpeg: bins.ffmpegPath },
        };
      } catch (err) {
        return { content: `ffmpeg_media error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };

  return [ffmpegMediaTool as ToolDefinition];
}
