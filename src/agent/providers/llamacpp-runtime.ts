import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type LlamaKvCacheQuant = "f16" | "q8_0" | "q4_0";

export interface LlamaCppRuntimeConfig {
  gpuLayers: number;
  contextSize: number;
  flashAttention: boolean;
  kvCacheQuant: LlamaKvCacheQuant;
  autoDetectMmproj: boolean;
  extraArgs?: string[];
}

export const DEFAULT_LLAMACPP_CONFIG: LlamaCppRuntimeConfig = {
  gpuLayers: 99,
  contextSize: 8192,
  flashAttention: true,
  kvCacheQuant: "q8_0",
  autoDetectMmproj: true,
};

export interface LlamaCppRuntimeStatus {
  installed: boolean;
  source: "managed" | "system" | "none";
  binaryPath: string | null;
  version: string | null;
  managedDir: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface GithubReleaseAssetLike {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface LlamaCppInstallProgress {
  stage: "checking" | "downloading" | "extracting" | "verifying" | "done";
  message: string;
  percent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  tag?: string;
  assetName?: string;
}

export function getManagedLlamaBinDir(): string {
  return path.join(os.homedir(), ".lightcode4", "bin");
}

export function getLlamaCppConfigPath(): string {
  return path.join(os.homedir(), ".harness", "llamacpp-config.json");
}

export async function loadLlamaCppConfig(): Promise<LlamaCppRuntimeConfig> {
  try {
    const raw = await readFile(getLlamaCppConfigPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<LlamaCppRuntimeConfig>;
    const kv = parsed.kvCacheQuant === "f16" || parsed.kvCacheQuant === "q4_0" ? parsed.kvCacheQuant : "q8_0";
    return {
      gpuLayers: typeof parsed.gpuLayers === "number" && Number.isFinite(parsed.gpuLayers) ? Math.max(0, Math.round(parsed.gpuLayers)) : DEFAULT_LLAMACPP_CONFIG.gpuLayers,
      contextSize: typeof parsed.contextSize === "number" && Number.isFinite(parsed.contextSize) ? Math.max(1024, Math.round(parsed.contextSize)) : DEFAULT_LLAMACPP_CONFIG.contextSize,
      flashAttention: typeof parsed.flashAttention === "boolean" ? parsed.flashAttention : DEFAULT_LLAMACPP_CONFIG.flashAttention,
      kvCacheQuant: kv,
      autoDetectMmproj: typeof parsed.autoDetectMmproj === "boolean" ? parsed.autoDetectMmproj : DEFAULT_LLAMACPP_CONFIG.autoDetectMmproj,
      extraArgs: Array.isArray(parsed.extraArgs) ? parsed.extraArgs.map(String) : undefined,
    };
  } catch {
    return { ...DEFAULT_LLAMACPP_CONFIG };
  }
}

export async function saveLlamaCppConfig(patch: Partial<LlamaCppRuntimeConfig>): Promise<LlamaCppRuntimeConfig> {
  const cur = await loadLlamaCppConfig();
  const next: LlamaCppRuntimeConfig = {
    ...cur,
    ...patch,
  };
  const cfgPath = getLlamaCppConfigPath();
  await mkdir(path.dirname(cfgPath), { recursive: true });
  await writeFile(cfgPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

function exeName(): string {
  return process.platform === "win32" ? "llama-server.exe" : "llama-server";
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function runCommandQuick(cmd: string, args: string[], timeoutMs = 8000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

/**
 * Resolves `llama-server` prioritizing LightCode4's managed runtime (`~/.lightcode4/bin`),
 * then system installations (Homebrew, PATH, standard Windows directories).
 */
export async function resolveLlamaServerBinary(explicitBinary?: string): Promise<{
  binaryPath: string | null;
  source: "managed" | "system" | "none";
}> {
  if (explicitBinary) {
    return { binaryPath: explicitBinary, source: "system" };
  }

  const binName = exeName();
  const managedPath = path.join(getManagedLlamaBinDir(), binName);
  if (await fileExists(managedPath)) {
    return { binaryPath: managedPath, source: "managed" };
  }

  const systemCandidates =
    process.platform === "win32"
      ? [
          path.join(process.env.LOCALAPPDATA || "", "llama.cpp", binName),
          path.join(process.env.ProgramFiles || "C:\\Program Files", "llama.cpp", binName),
        ]
      : ["/opt/homebrew/bin/llama-server", "/usr/local/bin/llama-server", "/usr/bin/llama-server"];

  for (const c of systemCandidates) {
    if (c && (await fileExists(c))) {
      return { binaryPath: c, source: "system" };
    }
  }

  // Fallback to PATH lookup
  const locator = process.platform === "win32" ? "where" : "which";
  const found = await runCommandQuick(locator, [binName], 3000);
  if (found.ok) {
    const first = found.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && (await fileExists(first))) {
      return { binaryPath: first, source: "system" };
    }
  }

  return { binaryPath: null, source: "none" };
}

export async function getLlamaCppRuntimeStatus(explicitBinary?: string): Promise<LlamaCppRuntimeStatus> {
  const managedDir = getManagedLlamaBinDir();
  const { binaryPath, source } = await resolveLlamaServerBinary(explicitBinary);
  let version: string | null = null;
  if (binaryPath) {
    const ver = await runCommandQuick(binaryPath, ["--version"], 5000);
    const combined = `${ver.stdout}\n${ver.stderr}`.trim();
    const m = combined.match(/version:\s*([^\n]+)|b\d{4,6}/i);
    version = (m?.[1] || m?.[0] || combined.split(/\r?\n/)[0] || "").trim().slice(0, 80) || null;
  }
  return {
    installed: Boolean(binaryPath),
    source,
    binaryPath,
    version,
    managedDir,
    platform: process.platform,
    arch: process.arch,
  };
}

/**
 * Selects the best official prebuilt `ggml-org/llama.cpp` GitHub Release asset for the target OS/arch.
 */
export function selectLlamaCppReleaseAsset(
  assets: GithubReleaseAssetLike[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): GithubReleaseAssetLike | null {
  const isArchive = (name: string) => /\.(tar\.gz|tgz|zip)$/i.test(name);
  const pool = assets.filter((a) => isArchive(a.name) && !/cudart|xcframework/i.test(a.name));

  const patterns: RegExp[] =
    platform === "darwin"
      ? arch === "arm64"
        ? [/bin-macos-arm64\.(tar\.gz|zip)$/i, /macos-arm64\.(tar\.gz|zip)$/i]
        : [/bin-macos-x64\.(tar\.gz|zip)$/i, /macos-x64\.(tar\.gz|zip)$/i]
      : platform === "win32"
        ? arch === "arm64"
          ? [/bin-win-cpu-arm64\.zip$/i, /win-.*arm64\.zip$/i]
          : [/bin-win-vulkan-x64\.zip$/i, /bin-win-cpu-x64\.zip$/i, /bin-win-avx2-x64\.zip$/i]
        : arch === "arm64"
          ? [/bin-ubuntu-.*arm64\.(tar\.gz|zip)$/i]
          : [/bin-ubuntu-x64\.(tar\.gz|zip)$/i, /ubuntu-vulkan-x64\.(tar\.gz|zip)$/i];

  for (const re of patterns) {
    const hit = pool.find((a) => re.test(a.name));
    if (hit) return hit;
  }
  return null;
}

/**
 * Finds a companion multimodal vision projector (`*mmproj*.gguf`) in the same folder as a GGUF model.
 */
export async function findCompanionMmproj(modelPath: string): Promise<string | null> {
  try {
    const abs = path.resolve(modelPath);
    const dir = path.dirname(abs);
    const modelBase = path.basename(abs, ".gguf").toLowerCase();
    const entries = await readdir(dir, { withFileTypes: true });
    const mmprojs = entries
      .filter((e) => e.isFile() && /mmproj.*\.gguf$/i.test(e.name) && path.join(dir, e.name) !== abs)
      .map((e) => e.name);
    if (!mmprojs.length) return null;
    // Prefer mmproj whose stem shares the most prefix with the model filename
    const modelPrefix = modelBase.split(/[-_]/).slice(0, 2).join("-");
    const matched = mmprojs.find((n) => n.toLowerCase().includes(modelPrefix)) ?? mmprojs[0]!;
    return path.join(dir, matched);
  } catch {
    return null;
  }
}

export interface BuildLlamaServerArgsOptions {
  modelPath: string;
  port: number;
  host?: string;
  contextSize?: number;
  gpuLayers?: number;
  flashAttention?: boolean;
  kvCacheQuant?: LlamaKvCacheQuant;
  mmprojPath?: string | null;
  extraArgs?: string[];
}

/**
 * Pure CLI argument builder for `llama-server` supporting GPU offload (`-ngl`),
 * Flash Attention (`--flash-attn on`), KV-cache quantization (`-ctk`/`-ctv`),
 * multimodal vision (`--mmproj`), and Jinja tool calling (`--jinja`).
 */
export function buildLlamaServerArgs(opts: BuildLlamaServerArgsOptions): string[] {
  const gpuLayers = opts.gpuLayers ?? 99;
  const args: string[] = [
    "-m",
    opts.modelPath,
    "--host",
    opts.host ?? "127.0.0.1",
    "--port",
    String(opts.port),
    "-c",
    String(opts.contextSize ?? 8192),
    "-ngl",
    String(gpuLayers),
  ];

  if (gpuLayers === 0) {
    args.push("--device", "none");
  }
  if (opts.flashAttention) {
    args.push("--flash-attn", "on");
  }
  if (opts.kvCacheQuant && opts.kvCacheQuant !== "f16") {
    args.push("-ctk", opts.kvCacheQuant, "-ctv", opts.kvCacheQuant);
  }
  if (opts.mmprojPath) {
    args.push("--mmproj", opts.mmprojPath);
  }
  args.push("--jinja");
  if (opts.extraArgs?.length) {
    args.push(...opts.extraArgs);
  }
  return args;
}

async function collectRuntimeFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await collectRuntimeFiles(full)));
    } else if (ent.isFile()) {
      if (
        ent.name === "llama-server" ||
        ent.name === "llama-server.exe" ||
        /\.(dylib|dll|so(\.\d+)*|metal)$/i.test(ent.name)
      ) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * 1-Click managed installer for official `ggml-org/llama.cpp` prebuilt `llama-server` binaries.
 * Installs cleanly into `~/.lightcode4/bin/` with companion Metal/CUDA/Vulkan shared libraries.
 */
export async function installLlamaCppRuntime(options?: {
  onProgress?: (p: LlamaCppInstallProgress) => void;
  releaseApiUrl?: string;
}): Promise<LlamaCppRuntimeStatus> {
  const emit = options?.onProgress ?? (() => {});
  const releaseApiUrl =
    options?.releaseApiUrl ?? "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest";

  emit({ stage: "checking", message: "Checking latest ggml-org/llama.cpp release…" });
  const relRes = await fetch(releaseApiUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "LightCode4-LlamaCpp-Installer",
    },
  });
  if (!relRes.ok) {
    throw new Error(`Failed to fetch llama.cpp release metadata (HTTP ${relRes.status})`);
  }
  const relJson = (await relRes.json()) as {
    tag_name?: string;
    assets?: GithubReleaseAssetLike[];
  };
  const asset = selectLlamaCppReleaseAsset(relJson.assets ?? []);
  if (!asset) {
    throw new Error(`No compatible prebuilt llama.cpp binary found for ${process.platform}/${process.arch}.`);
  }

  const tmpRoot = path.join(os.tmpdir(), `lc4-llamacpp-${Date.now()}`);
  const archivePath = path.join(tmpRoot, asset.name);
  const extractDir = path.join(tmpRoot, "extracted");
  await mkdir(extractDir, { recursive: true });

  try {
    emit({
      stage: "downloading",
      message: `Downloading ${asset.name} (${relJson.tag_name ?? "latest"})…`,
      percent: 0,
      tag: relJson.tag_name,
      assetName: asset.name,
      totalBytes: asset.size,
    });

    const dlRes = await fetch(asset.browser_download_url, {
      headers: { "User-Agent": "LightCode4-LlamaCpp-Installer" },
      redirect: "follow",
    });
    if (!dlRes.ok || !dlRes.body) {
      throw new Error(`Download failed for ${asset.name} (HTTP ${dlRes.status})`);
    }
    const totalBytes = Number(dlRes.headers.get("content-length") || asset.size || 0);
    let downloadedBytes = 0;
    let lastEmitAt = 0;

    const reader = dlRes.body.getReader();
    const outStream = createWriteStream(archivePath);
    const nodeReadable = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          downloadedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastEmitAt > 250) {
            lastEmitAt = now;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : undefined;
            emit({
              stage: "downloading",
              message: `Downloading ${asset.name}… ${percent !== undefined ? `${percent}%` : `${Math.round(downloadedBytes / 1048576)} MB`}`,
              percent,
              downloadedBytes,
              totalBytes,
              tag: relJson.tag_name,
              assetName: asset.name,
            });
          }
          this.push(Buffer.from(value));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });
    await pipeline(nodeReadable, outStream);

    emit({ stage: "extracting", message: `Extracting ${asset.name} to ~/.lightcode4/bin…`, percent: 100 });
    if (/\.zip$/i.test(asset.name)) {
      if (process.platform === "win32") {
        const ps = await runCommandQuick(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          120_000,
        );
        if (!ps.ok) throw new Error(`Failed to extract zip: ${ps.stderr}`);
      } else {
        const uz = await runCommandQuick("unzip", ["-oq", archivePath, "-d", extractDir], 120_000);
        if (!uz.ok) throw new Error(`Failed to extract zip: ${uz.stderr}`);
      }
    } else {
      const tar = await runCommandQuick("tar", ["-xzf", archivePath, "-C", extractDir], 120_000);
      if (!tar.ok) throw new Error(`Failed to extract tar.gz: ${tar.stderr}`);
    }

    const managedDir = getManagedLlamaBinDir();
    await mkdir(managedDir, { recursive: true });
    const runtimeFiles = await collectRuntimeFiles(extractDir);
    const serverFile = runtimeFiles.find((f) => path.basename(f) === exeName());
    if (!serverFile) {
      throw new Error(`Archive ${asset.name} did not contain ${exeName()}`);
    }

    for (const src of runtimeFiles) {
      const dst = path.join(managedDir, path.basename(src));
      await copyFile(src, dst);
      if (process.platform !== "win32" && path.basename(src) === "llama-server") {
        await chmod(dst, 0o755);
      }
    }

    emit({ stage: "verifying", message: "Verifying llama-server binary…" });
    const status = await getLlamaCppRuntimeStatus();
    if (!status.installed) {
      throw new Error("llama-server was extracted but could not be verified.");
    }
    emit({
      stage: "done",
      message: `Installed llama.cpp ${status.version || relJson.tag_name || ""} ready!`,
      percent: 100,
      tag: relJson.tag_name,
    });
    return status;
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}
