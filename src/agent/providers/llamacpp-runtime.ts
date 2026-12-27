import { execFile, execFileSync } from "node:child_process";
import { createWriteStream, existsSync, statSync } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cudaSeriesForDriver, detectGpu } from "./gpu-detect.ts";
import { readGgufMetadata } from "./gguf-metadata.ts";

export type LlamaKvCacheQuant = "f16" | "q8_0" | "q4_0";

export interface LlamaCppRuntimeConfig {
  gpuLayers: number;
  /**
   * Explicit context window the user pinned in Settings, or undefined when unset.
   * Left undefined so callers fall through to the harness tier's context
   * (e.g. 32768 on the Max tier) instead of a hardcoded default that would
   * shadow the tier and starve the agent's large system prompt.
   */
  contextSize?: number;
  flashAttention: boolean;
  kvCacheQuant: LlamaKvCacheQuant;
  autoDetectMmproj: boolean;
  /** Automatically pair sibling draft/dflash/dmtp GGUF for speculative decoding. */
  autoDetectDraft?: boolean;
  /** Enable Prompt Lookup n-gram speculative decoding for faster code edits. */
  promptLookup?: boolean;
  /** Keep KV cache in system RAM (`--no-kv-offload`) to fit 64K-128K contexts on smaller GPUs. */
  noKvOffload?: boolean;
  /** Automatically offload heavy MoE expert tensors to CPU when GGUF size exceeds GPU budget. */
  autoMoeOffload?: boolean;
  extraArgs?: string[];
}

export const DEFAULT_LLAMACPP_CONFIG: LlamaCppRuntimeConfig = {
  gpuLayers: 99,
  // contextSize intentionally omitted: unset means "use the harness tier's context".
  flashAttention: true,
  kvCacheQuant: "q8_0",
  autoDetectMmproj: true,
  autoDetectDraft: true,
  promptLookup: true,
  noKvOffload: false,
  autoMoeOffload: true,
};

export interface LlamaCppRuntimeStatus {
  installed: boolean;
  source: "managed" | "bundled" | "system" | "none";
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

/**
 * llama.cpp runtime shipped inside the installer (`<resources>/llama/`), present when the
 * app runs from a packaged build that sets `LIGHTCODE_RESOURCES_DIR`.
 */
export function getBundledLlamaBinDir(): string | null {
  const res = resolvePackagedResourcesDir();
  return res ? path.join(res, "llama") : null;
}

/**
 * Resources folder of a packaged build: `LIGHTCODE_RESOURCES_DIR` when set, otherwise the
 * folder next to the compiled executable (`<exe dir>/resources` on Windows,
 * `Contents/Resources` inside the macOS .app). Null when running from source.
 */
export function resolvePackagedResourcesDir(): string | null {
  if (process.env.LIGHTCODE_RESOURCES_DIR) return path.resolve(process.env.LIGHTCODE_RESOURCES_DIR);
  const execBase = path.basename(process.execPath).toLowerCase();
  if (/^(bun|node)(\.exe)?$/.test(execBase)) return null;
  const execDir = path.dirname(process.execPath);
  for (const dir of [path.join(execDir, "resources"), path.resolve(execDir, "..", "Resources")]) {
    if (existsSync(path.join(dir, "llama")) || existsSync(path.join(dir, "models"))) return dir;
  }
  return null;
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
      contextSize: typeof parsed.contextSize === "number" && Number.isFinite(parsed.contextSize) ? Math.max(1024, Math.round(parsed.contextSize)) : undefined,
      flashAttention: typeof parsed.flashAttention === "boolean" ? parsed.flashAttention : DEFAULT_LLAMACPP_CONFIG.flashAttention,
      kvCacheQuant: kv,
      autoDetectMmproj: typeof parsed.autoDetectMmproj === "boolean" ? parsed.autoDetectMmproj : DEFAULT_LLAMACPP_CONFIG.autoDetectMmproj,
      autoDetectDraft: typeof parsed.autoDetectDraft === "boolean" ? parsed.autoDetectDraft : DEFAULT_LLAMACPP_CONFIG.autoDetectDraft,
      promptLookup: typeof parsed.promptLookup === "boolean" ? parsed.promptLookup : DEFAULT_LLAMACPP_CONFIG.promptLookup,
      noKvOffload: typeof parsed.noKvOffload === "boolean" ? parsed.noKvOffload : DEFAULT_LLAMACPP_CONFIG.noKvOffload,
      autoMoeOffload: typeof parsed.autoMoeOffload === "boolean" ? parsed.autoMoeOffload : DEFAULT_LLAMACPP_CONFIG.autoMoeOffload,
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
 * then the runtime bundled with the installer, then system installations (Homebrew, PATH, standard Windows directories).
 */
export async function resolveLlamaServerBinary(explicitBinary?: string): Promise<{
  binaryPath: string | null;
  source: "managed" | "bundled" | "system" | "none";
}> {
  if (explicitBinary) {
    return { binaryPath: explicitBinary, source: "system" };
  }

  const binName = exeName();
  const managedPath = path.join(getManagedLlamaBinDir(), binName);
  if (await fileExists(managedPath)) {
    return { binaryPath: managedPath, source: "managed" };
  }

  const bundledDir = getBundledLlamaBinDir();
  if (bundledDir) {
    const bundledPath = path.join(bundledDir, binName);
    if (await fileExists(bundledPath)) {
      return { binaryPath: bundledPath, source: "bundled" };
    }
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

/** Compares two `[major, minor, patch]` tuples; >0 when `a` is newer. */
function compareLibVersion(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Ensure major-version shared-library symlinks (e.g. `libllama-common.1.1.1.dylib` ->
 * `libllama-common.1.dylib` & `libllama-common.dylib`) point at the NEWEST extracted
 * build in `binDir`, so llama.cpp tarballs never fail with
 * `dyld: Library not loaded: @rpath/lib*.1.dylib` — and, critically, an upgrade that
 * drops a newer versioned dylib next to a stale symlink repoints the link instead of
 * leaving the fresh server bound to the old, ABI-mismatched library.
 */
export async function ensureLlamaSharedLibSymlinks(binDir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(binDir);
  } catch {
    return;
  }
  // Pick the highest version per stem so the links always track the latest install.
  const best = new Map<string, { file: string; ver: number[]; links: string[] }>();
  const consider = (key: string, file: string, ver: number[], links: string[]): void => {
    const cur = best.get(key);
    if (!cur || compareLibVersion(ver, cur.ver) > 0) best.set(key, { file, ver, links });
  };
  for (const name of entries) {
    const macMatch = /^(lib.+)\.(\d+)\.(\d+)\.(\d+)\.dylib$/.exec(name);
    if (macMatch) {
      const [, stem, a, b, c] = macMatch;
      consider(`mac:${stem}`, name, [+a!, +b!, +c!], [`${stem}.${a}.dylib`, `${stem}.dylib`]);
      continue;
    }
    const linMatch = /^(lib.+\.so)\.(\d+)\.(\d+)\.(\d+)$/.exec(name);
    if (linMatch) {
      const [, stem, a, b, c] = linMatch;
      consider(`lin:${stem}`, name, [+a!, +b!, +c!], [`${stem}.${a}`, stem!]);
    }
  }
  for (const { file, links } of best.values()) {
    for (const linkName of links) {
      const linkPath = path.join(binDir, linkName);
      try {
        const st = await lstat(linkPath).catch(() => null);
        if (st && !st.isSymbolicLink()) continue; // never clobber a real file
        if (st) await rm(linkPath, { force: true }); // refresh a stale/old-target symlink
        await symlink(file, linkPath);
      } catch {}
    }
  }
}

/**
 * ggml-org's prebuilt macOS binaries are *linker-signed* ad-hoc (`flags=0x20002`).
 * Once relocated into the managed dir, taskgated rejects a linker-signed Mach-O at
 * launch with SIGKILL "Code Signature Invalid" — even though `codesign -v` passes.
 * Re-signing with a plain ad-hoc signature drops the linker-signed flag and lets the
 * server launch. Best-effort and macOS-only; dependencies are signed before the
 * binaries that load them.
 */
export async function resignLlamaBinariesAdhoc(binDir: string): Promise<void> {
  if (process.platform !== "darwin") return;
  let dirents;
  try {
    dirents = await readdir(binDir, { withFileTypes: true });
  } catch {
    return;
  }
  const files = dirents.filter((e) => e.isFile()).map((e) => e.name); // isFile() excludes symlinks
  // Sign dylibs first, then the llama-* executables that depend on them.
  const dylibs = files.filter((n) => n.endsWith(".dylib"));
  const bins = files.filter((n) => /^llama-/.test(n) && !n.endsWith(".dylib"));
  for (const name of [...dylibs, ...bins]) {
    await runCommandQuick("codesign", ["-f", "-s", "-", path.join(binDir, name)], 10_000).catch(() => {});
  }
}

export async function getLlamaCppRuntimeStatus(explicitBinary?: string): Promise<LlamaCppRuntimeStatus> {
  const managedDir = getManagedLlamaBinDir();
  await ensureLlamaSharedLibSymlinks(managedDir);
  const { binaryPath, source } = await resolveLlamaServerBinary(explicitBinary);
  let version: string | null = null;
  let healthy = Boolean(binaryPath);
  if (binaryPath) {
    await ensureLlamaSharedLibSymlinks(path.dirname(binaryPath));
    let ver = await runCommandQuick(binaryPath, ["--version"], 5000);
    let combined = `${ver.stdout}\n${ver.stderr}`.trim();
    // Self-heal a managed install that won't launch: a linker-signed binary that
    // taskgated SIGKILLs (Code Signature Invalid) exits non-zero with no output.
    // Re-sign ad-hoc + refresh symlinks once, then retry before reporting broken.
    if (!ver.ok && process.platform === "darwin" && path.dirname(binaryPath) === managedDir) {
      await resignLlamaBinariesAdhoc(managedDir);
      ver = await runCommandQuick(binaryPath, ["--version"], 5000);
      combined = `${ver.stdout}\n${ver.stderr}`.trim();
    }
    if (!ver.ok || /dyld:|Library not loaded|cannot open shared object/i.test(combined)) {
      healthy = false;
      version = `broken runtime (${combined.split(/\r?\n/)[0]?.slice(0, 64) || "failed to launch"})`;
    } else {
      const m = combined.match(/version:\s*([^\n]+)|b\d{4,6}/i);
      version = (m?.[1] || m?.[0] || combined.split(/\r?\n/)[0] || "").trim().slice(0, 80) || null;
    }
  }
  return {
    installed: healthy,
    source,
    binaryPath,
    version,
    managedDir,
    platform: process.platform,
    arch: process.arch,
  };
}

/** GPU hint used to prefer a CUDA build on NVIDIA machines. */
export interface GpuSelectionHint {
  vendor: string;
  driverVersion?: string | null;
}

/**
 * Selects the best official prebuilt `ggml-org/llama.cpp` GitHub Release asset for the
 * target OS/arch. When `gpu` reports an NVIDIA card, a CUDA build is preferred over
 * Vulkan/CPU — on Windows the CUDA series (13.x vs 12.x) is chosen from the driver
 * version, with the other series and then Vulkan/CPU as fallbacks. Without an NVIDIA
 * hint the selection is unchanged.
 */
export function selectLlamaCppReleaseAsset(
  assets: GithubReleaseAssetLike[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  gpu?: GpuSelectionHint,
): GithubReleaseAssetLike | null {
  const isArchive = (name: string) => /\.(tar\.gz|tgz|zip)$/i.test(name);
  // The main server build never includes the cudart runtime archive or xcframework.
  const pool = assets.filter((a) => isArchive(a.name) && !/^cudart|xcframework/i.test(a.name));

  const nvidia = gpu?.vendor === "nvidia";
  const series = cudaSeriesForDriver(gpu?.driverVersion ?? null); // "13" | "12"
  const cudaPref = (a: RegExp, b: RegExp, any: RegExp): RegExp[] =>
    series === "13" ? [a, b, any] : [b, a, any];

  const base: RegExp[] =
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

  // On NVIDIA, prepend CUDA patterns so a CUDA build wins when the release ships one.
  let patterns = base;
  if (nvidia) {
    if (platform === "win32" && arch !== "arm64") {
      patterns = [
        ...cudaPref(
          /bin-win-cuda-13\.\d+-x64\.zip$/i,
          /bin-win-cuda-12\.\d+-x64\.zip$/i,
          /bin-win-cuda-[\d.]+-x64\.zip$/i,
        ),
        ...base,
      ];
    } else if (platform === "win32" && arch === "arm64") {
      patterns = [/bin-win-cuda-[\d.]+-arm64\.zip$/i, ...base];
    } else if (platform === "linux" && arch !== "arm64") {
      // ggml-org rarely ships Linux CUDA prebuilts; prefer one if present, else Vulkan.
      patterns = [/bin-ubuntu-cuda-[\d.]+-x64\.(tar\.gz|zip)$/i, /ubuntu-cuda.*x64\.(tar\.gz|zip)$/i, ...base];
    }
  } else if (gpu?.vendor === "amd") {
    // AMD runs via Vulkan across RDNA/Vega on Linux and Windows (ROCm/HIP prebuilts
    // are rarely published, so prefer one if present, then Vulkan). Crucially this
    // puts Vulkan ahead of the plain CPU build, which the Linux default lists first.
    const rocm =
      platform === "win32"
        ? [/bin-win-(?:hip|rocm)[-\w.]*x64\.zip$/i]
        : [/ubuntu-(?:hip|rocm)[-\w.]*x64\.(tar\.gz|zip)$/i];
    const vulkan =
      platform === "win32"
        ? [/bin-win-vulkan-x64\.zip$/i]
        : [/ubuntu-vulkan-x64\.(tar\.gz|zip)$/i, /bin-ubuntu-vulkan.*x64\.(tar\.gz|zip)$/i];
    patterns = [...rocm, ...vulkan, ...base];
  } else if (gpu?.vendor === "intel") {
    // Intel Arc runs via Vulkan on Linux and Windows. We deliberately do NOT prefer
    // the SYCL build: it needs the Intel oneAPI runtime, which we don't bundle, so it
    // would fail to launch out of the box — Vulkan is self-contained. As with AMD,
    // put Vulkan ahead of the plain CPU build that the Linux default lists first.
    const vulkan =
      platform === "win32"
        ? [/bin-win-vulkan-x64\.zip$/i]
        : [/ubuntu-vulkan-x64\.(tar\.gz|zip)$/i, /bin-ubuntu-vulkan.*x64\.(tar\.gz|zip)$/i];
    patterns = [...vulkan, ...base];
  }

  for (const re of patterns) {
    const hit = pool.find((a) => re.test(a.name));
    if (hit) return hit;
  }
  return null;
}

/**
 * Windows CUDA builds ship the runtime DLLs in a separate `cudart-*` archive that
 * must be extracted alongside the server. Given the chosen main asset, find its
 * matching cudart companion (same cuda series + arch), or null when none applies.
 */
export function findCudartCompanionAsset(
  mainAssetName: string,
  assets: GithubReleaseAssetLike[],
): GithubReleaseAssetLike | null {
  const m = /bin-win-cuda-([\d.]+)-(x64|arm64)\.zip$/i.exec(mainAssetName);
  if (!m) return null;
  const [, ver, arch] = m;
  // cudart archives are published without a build number, e.g. cudart-llama-bin-win-cuda-12.4-x64.zip
  const exact = new RegExp(`cudart.*cuda-${ver!.replace(/\./g, "\\.")}-${arch}\\.zip$`, "i");
  const sameSeries = new RegExp(`cudart.*cuda-${ver!.split(".")[0]}\\.\\d+-${arch}\\.zip$`, "i");
  return (
    assets.find((a) => exact.test(a.name)) ??
    assets.find((a) => sameSeries.test(a.name)) ??
    null
  );
}

/**
 * Finds the newest ggml-org/llama.cpp release that has a prebuilt binary for this platform.
 * llama.cpp publishes its `bNNNN` builds as prereleases, so `/releases/latest` can point at a
 * release with no binaries; fall back to scanning the recent release list.
 */
export async function findLlamaCppReleaseAsset(options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  releaseApiUrl?: string;
  fetchImpl?: typeof fetch;
  /** NVIDIA hint; when set, a CUDA build (and its cudart companion) is preferred. */
  gpu?: GpuSelectionHint;
}): Promise<{
  tag: string | undefined;
  asset: GithubReleaseAssetLike;
  cudartAsset: GithubReleaseAssetLike | null;
} | null> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "LightCode4-LlamaCpp-Installer" };
  type Rel = { tag_name?: string; assets?: GithubReleaseAssetLike[] };

  const urls = options?.releaseApiUrl
    ? [options.releaseApiUrl]
    : [
        "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest",
        "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20",
      ];
  let lastStatus = 0;
  for (const url of urls) {
    const res = await fetchImpl(url, { headers });
    if (!res.ok) {
      lastStatus = res.status;
      continue;
    }
    const body = (await res.json()) as Rel | Rel[];
    for (const rel of Array.isArray(body) ? body : [body]) {
      const assetList = rel.assets ?? [];
      const asset = selectLlamaCppReleaseAsset(assetList, platform, arch, options?.gpu);
      if (asset) {
        return { tag: rel.tag_name, asset, cudartAsset: findCudartCompanionAsset(asset.name, assetList) };
      }
    }
  }
  if (lastStatus) throw new Error(`Failed to fetch llama.cpp release metadata (HTTP ${lastStatus})`);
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

/**
 * Collapses a GGUF `general.architecture` to its vocabulary family: drops a MoE
 * suffix and a trailing version number so dense/MoE siblings of one family match
 * (`qwen3moe` ↔ `qwen3` → `qwen`) while distinct families stay apart
 * (`llama` vs `qwen`). A proxy for llama.cpp's exact draft-vocab check, tuned to
 * never reject a legitimate same-family pairing.
 */
function architectureFamily(arch: string | null | undefined): string | null {
  if (!arch) return null;
  const lowered = arch.toLowerCase();
  const family = lowered.replace(/moe$/, "").replace(/\d+$/, "");
  return family || lowered;
}

/**
 * Finds a companion speculative-decoding drafter GGUF (`*draft*.gguf`, `*dflash*.gguf`, `*dmtp*.gguf`)
 * in the same folder as a heavy model. llama.cpp's `-md` requires the drafter to
 * share the target's vocabulary, so pairing is gated on a matching architecture
 * family — a cross-family drafter would make the server refuse to start. When the
 * architectures can't be read, the name heuristic stands so existing setups keep working.
 */
export async function findCompanionDraftModel(modelPath: string): Promise<string | null> {
  try {
    const abs = path.resolve(modelPath);
    const dir = path.dirname(abs);
    const modelBase = path.basename(abs, ".gguf").toLowerCase();
    const entries = await readdir(dir, { withFileTypes: true });
    const drafts = entries
      .filter(
        (e) =>
          e.isFile() &&
          /(?:draft|dflash|dmtp).*\.gguf$/i.test(e.name) &&
          !/mmproj/i.test(e.name) &&
          path.join(dir, e.name) !== abs,
      )
      .map((e) => e.name);
    if (!drafts.length) return null;

    // Rank candidates by name affinity first (keeps the previous preference order).
    const modelPrefix = modelBase.split(/[-_]/).slice(0, 2).join("-");
    const ranked = [...drafts].sort((a, b) => {
      const am = a.toLowerCase().includes(modelPrefix) ? 0 : 1;
      const bm = b.toLowerCase().includes(modelPrefix) ? 0 : 1;
      return am - bm;
    });

    const targetFamily = architectureFamily((await readGgufMetadata(abs).catch(() => null))?.architecture);
    // No readable target architecture: stay lenient and keep the name-ranked pick.
    if (!targetFamily) return path.join(dir, ranked[0]!);

    let sawReadableCandidate = false;
    for (const name of ranked) {
      const cand = path.join(dir, name);
      const candFamily = architectureFamily((await readGgufMetadata(cand).catch(() => null))?.architecture);
      if (!candFamily) continue; // unreadable drafter — can't vet, skip for the family gate
      sawReadableCandidate = true;
      if (candFamily === targetFamily) return cand;
    }
    // Every readable drafter was a different family → refuse rather than crash launch.
    // If none were readable, fall back to the name heuristic (don't regress working setups).
    return sawReadableCandidate ? null : path.join(dir, ranked[0]!);
  } catch {
    return null;
  }
}

export type LocalSpeedPreset = "auto" | "max_speed" | "long_context" | "moe_hybrid" | "safe";

export interface LocalEnginePerfSettings {
  speedPreset: LocalSpeedPreset;
  flashAttention: boolean;
  kvCacheQuant: LlamaKvCacheQuant;
  promptCacheReuse: boolean;
  fastPrefillBatch: boolean;
  moeCpuOffload: boolean;
  moeCpuLayers: number;
  mlock: boolean;
  draftModelPath: string;
  basaltEnabled: boolean;
  basaltUrl: string;
}

export const DEFAULT_LOCAL_PERF_SETTINGS: LocalEnginePerfSettings = {
  speedPreset: "auto",
  flashAttention: true,
  kvCacheQuant: "q8_0",
  promptCacheReuse: true,
  fastPrefillBatch: true,
  moeCpuOffload: false,
  moeCpuLayers: 16,
  mlock: false,
  draftModelPath: "",
  basaltEnabled: true,
  basaltUrl: "http://127.0.0.1:8080",
};

let cachedPerfCores: number | null = null;

/** Detect Apple Silicon Performance cores (or physical half of logical cores on Linux/Windows). */
export function detectPerformanceCores(): number {
  if (cachedPerfCores !== null) return cachedPerfCores;
  const totalLogical = Math.max(2, os.cpus().length || 4);
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("sysctl", ["-n", "hw.perflevel0.physicalcpu"], {
        encoding: "utf8",
        timeout: 1500,
      }).trim();
      const n = Number(out);
      if (Number.isInteger(n) && n >= 2 && n <= totalLogical) {
        cachedPerfCores = n;
        return n;
      }
    } catch {}
  }
  cachedPerfCores = Math.max(2, Math.min(16, Math.floor(totalLogical / 2)));
  return cachedPerfCores;
}

/** Detect whether a GGUF filename/path belongs to a Mixture-of-Experts (MoE) architecture. */
export function isLikelyMoEModel(modelPath: string): boolean {
  const s = path.basename(modelPath || "").toLowerCase();
  return /\b(a2b|a3b|a4b|a7b|a14b|a22b|8x7b|8x22b|moe|mixtral|nemochonk|hy4|flash[-_.]?next|muse[-_.]?glimmer|ling[-_.]?3)\b|deepseek[-_.]?(v[234]|r1)|qwen[34](?:\.\d)?[._-]?(30b|35b|80b|122b|235b)|gemma[-_.]?4[-_.]?26b|glm[-_.]?(4\.5|5)|llama[-_.]?4[-_.]?(scout|maverick)/i.test(s);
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
  speedPreset?: LocalSpeedPreset;
  batchSize?: number;
  ubatchSize?: number;
  /**
   * Number of `llama-server` slots (`-np`). Undefined picks a deterministic small
   * default from system RAM so concurrent subagent/swarm fan-out behaves the same no
   * matter which `llama-server` binary resolves (older/system builds default to 1).
   */
  parallelSlots?: number;
  /** Pin continuous (dynamic) batching `--cont-batching` on (default true). */
  contBatching?: boolean;
  cacheReuse?: number;
  threads?: number;
  mlock?: boolean;
  draftModelPath?: string | null;
  /** Max tokens drafted per speculation step (`--spec-draft-n-max`). Defaults to 8. */
  draftMax?: number;
  /** Minimum drafted tokens per step (`--spec-draft-n-min`). Emitted only when set. */
  draftMin?: number;
  /**
   * Greedy probability floor for speculation (`--spec-draft-p-min`): the drafter
   * won't propose a token it's less than this confident about, so low-confidence
   * guesses don't cost a wasted verify pass. Defaults to 0.75 when a draft model is
   * active (the build default is 0.00 = always speculate); 0 restores that. The
   * `safe` preset opts out.
   */
  draftPMin?: number;
  /**
   * GPU layers for the speculative draft model (`-ngld`). Undefined mirrors the
   * target: when the target is on the GPU the tiny drafter is fully offloaded too,
   * so it doesn't run on CPU and eat the speculative speedup. Pass 0 to force the
   * drafter onto the CPU.
   */
  draftGpuLayers?: number;
  moeCpuExperts?: number;
  /** Auto-compute safe MoE expert CPU offload and RAM headroom guard from model file size. */
  autoMoeOffload?: boolean;
  /** Enable Prompt Lookup n-gram speculative decoding for faster code edits. */
  promptLookup?: boolean;
  /** Keep KV cache in system RAM (`--no-kv-offload`) for long contexts on tight VRAM. */
  noKvOffload?: boolean;
  /**
   * Authoritative MoE flag from the GGUF header (`expert_count > 1`). When set it
   * overrides the filename-regex guess in {@link isLikelyMoEModel}.
   */
  isMoEOverride?: boolean;
  /**
   * The context length the model was trained for (GGUF `{arch}.context_length`).
   * The resolved context is clamped to this so KV cache is never sized for a window
   * the weights cannot use.
   */
  trainedContextTokens?: number;
  /** Optional model size override (used for pure unit tests without touching disk). */
  modelSizeBytes?: number;
  /** Optional total system RAM override (used for pure unit tests). */
  totalRamBytesOverride?: number;
  extraArgs?: string[];
}

/**
 * Pure CLI argument builder for `llama-server` supporting GPU offload (`-ngl`),
 * Flash Attention (`--flash-attn on`), KV-cache quantization (`-ctk`/`-ctv`),
 * fast prefill batching (`-b`/`-ub`), prompt KV-cache reuse (`--cache-reuse`),
 * speculative decoding (`-md`), MoE CPU expert offload (`--n-cpu-moe`),
 * P-core threading (`-t`), multimodal vision (`--mmproj`), and Jinja tool calling (`--jinja`).
 */
export function buildLlamaServerArgs(opts: BuildLlamaServerArgsOptions): string[] {
  const preset = opts.speedPreset;
  // Prefer the GGUF header's expert_count over the filename heuristic when available.
  const isMoE = opts.isMoEOverride ?? isLikelyMoEModel(opts.modelPath);
  const totalRamBytes = opts.totalRamBytesOverride ?? os.totalmem();
  const totalRamGb = Math.round(totalRamBytes / (1024 ** 3));
  let modelSizeBytes = opts.modelSizeBytes ?? 0;
  if (!modelSizeBytes && opts.modelPath) {
    try {
      modelSizeBytes = statSync(opts.modelPath).size;
    } catch {}
  }

  let flashAttention = opts.flashAttention;
  let kvCacheQuant = opts.kvCacheQuant;
  let batchSize = opts.batchSize;
  let ubatchSize = opts.ubatchSize;
  let cacheReuse = opts.cacheReuse;
  let threads = opts.threads;
  let mlock = opts.mlock;
  let moeCpuExperts = opts.moeCpuExperts;
  let contextSize = opts.contextSize ?? 8192;
  let noKvOffload = opts.noKvOffload;

  if (preset && preset !== "safe") {
    if (flashAttention === undefined) flashAttention = true;
    if (kvCacheQuant === undefined) {
      kvCacheQuant = preset === "long_context" ? "q4_0" : "q8_0";
    }
    if (batchSize === undefined) {
      batchSize = preset === "max_speed" && totalRamGb >= 32 ? 4096 : 2048;
    }
    if (ubatchSize === undefined) {
      ubatchSize = preset === "max_speed" && totalRamGb >= 32 ? 1024 : 512;
    }
    if (cacheReuse === undefined) cacheReuse = 256;
    if (threads === undefined) threads = detectPerformanceCores();
    if (preset === "max_speed" && mlock === undefined) mlock = true;
    if (preset === "long_context" && opts.contextSize === undefined) contextSize = 32768;
    if (preset === "moe_hybrid" && isMoE && moeCpuExperts === undefined) moeCpuExperts = 16;
  }

  // Prompt KV-cache reuse on by default for the agent path, not only under a preset.
  // Multi-turn agents resend a growing shared prefix (system prompt + history); reusing
  // it via KV shifting saves a full prefill every turn. `safe` opts out; an explicit
  // value — including 0 to disable — always wins.
  if (cacheReuse === undefined && preset !== "safe") {
    cacheReuse = 256;
  }

  // Heavy-model safety guards (Strata-style RAM headroom + auto MoE expert offloading):
  // Never mlock a model that exceeds 55% of system RAM (prevents macOS/Windows swap lockups).
  if (modelSizeBytes > 0 && modelSizeBytes > totalRamBytes * 0.55) {
    mlock = false;
  }
  // When a heavy MoE model exceeds ~62% of system RAM, automatically spill cold experts to CPU
  // so attention, routers, shared experts, and hot layers stay fast on GPU without OOMing.
  if (opts.autoMoeOffload !== false && isMoE && moeCpuExperts === undefined && modelSizeBytes > totalRamBytes * 0.62) {
    const overflow = Math.min(0.85, (modelSizeBytes - totalRamBytes * 0.5) / Math.max(1, modelSizeBytes));
    moeCpuExperts = Math.max(12, Math.min(48, Math.round(overflow * 44)));
  }
  if (noKvOffload === undefined && modelSizeBytes > totalRamBytes * 0.72 && contextSize >= 32768) {
    noKvOffload = true;
  }

  // Never request a context the weights were not trained for.
  if (opts.trainedContextTokens && opts.trainedContextTokens > 0 && contextSize > opts.trainedContextTokens) {
    contextSize = opts.trainedContextTokens;
  }

  // Deterministic server slots + continuous batching. A fallback system/Homebrew
  // llama.cpp can still default `--parallel` to 1 with cont-batching off, which
  // silently serializes concurrent subagent/swarm requests; pinning both makes the
  // managed and system binaries behave identically. The default is small and
  // RAM-scaled.
  const parallelSlots = opts.parallelSlots ?? (totalRamGb >= 32 ? 4 : 2);
  const contBatching = opts.contBatching ?? true;
  // CRITICAL: with `--parallel N` llama.cpp splits `-c` into N isolated per-slot
  // buffers (n_ctx_slot = c / N) UNLESS the KV cache is unified. Without this flag a
  // 4-slot server launched with `-c 8192` gives each conversation only 2048 tokens,
  // so the agent's system prompt overflows and the server returns HTTP 400 — which
  // used to trip the cloud fallback and make local models look broken. `--kv-unified`
  // makes all slots share one `-c`-sized buffer, so a lone request uses the whole
  // window and concurrent fan-out shares it (queuing only past the budget).
  const kvUnified = parallelSlots > 1;

  // Concurrency headroom for the shared unified KV buffer. When a caller declares
  // real fan-out (explicit parallelSlots > 1) and the machine has RAM to spare,
  // widen the shared `-c` so concurrent sequences don't queue for KV cells. Gated
  // off on tight RAM and for heavy models (weights already near the RAM budget) to
  // avoid a KV-cache OOM — on a 16 GB unified-memory Mac the factor stays 1.
  let contextForArgs = contextSize;
  if (opts.parallelSlots !== undefined && opts.parallelSlots > 1) {
    const modelTight = modelSizeBytes > 0 && modelSizeBytes > totalRamBytes * 0.5;
    const factor = modelTight ? 1 : totalRamGb >= 64 ? 2 : totalRamGb >= 32 ? 1.5 : 1;
    contextForArgs = Math.round(contextSize * factor);
    // The clamp above bounded the pre-widen size; widening can push back above the
    // trained window, so re-clamp. Fan-out only grows `-c` into trained headroom we
    // conservatively left on the table, never past what the weights support.
    if (opts.trainedContextTokens && opts.trainedContextTokens > 0 && contextForArgs > opts.trainedContextTokens) {
      contextForArgs = opts.trainedContextTokens;
    }
  }

  const gpuLayers = opts.gpuLayers ?? 99;
  const args: string[] = [
    "-m",
    opts.modelPath,
    "--host",
    opts.host ?? "127.0.0.1",
    "--port",
    String(opts.port),
    "-c",
    String(contextForArgs),
    "-ngl",
    String(gpuLayers),
  ];

  if (gpuLayers === 0) {
    args.push("--device", "none");
  }
  if (parallelSlots > 0) {
    args.push("--parallel", String(parallelSlots));
  }
  if (kvUnified) {
    // Share one `-c`-sized KV buffer across all slots (see note above) so each
    // conversation can use the full context instead of `-c / parallelSlots`.
    args.push("--kv-unified");
  }
  if (contBatching) {
    args.push("--cont-batching");
  }
  if (flashAttention) {
    args.push("--flash-attn", "on");
  }
  if (kvCacheQuant && kvCacheQuant !== "f16") {
    args.push("-ctk", kvCacheQuant, "-ctv", kvCacheQuant);
  }
  if (batchSize && batchSize > 0) {
    args.push("-b", String(batchSize));
  }
  if (ubatchSize && ubatchSize > 0) {
    args.push("-ub", String(ubatchSize));
  }
  if (cacheReuse && cacheReuse > 0) {
    args.push("--cache-reuse", String(cacheReuse));
  }
  if (threads && threads > 0) {
    args.push("-t", String(threads));
  }
  if (mlock) {
    args.push("--mlock");
  }
  if (moeCpuExperts && moeCpuExperts > 0) {
    args.push("--n-cpu-moe", String(moeCpuExperts));
  }
  if (noKvOffload) {
    args.push("--no-kv-offload");
  }
  const hasDraftModel = Boolean(opts.draftModelPath && existsSync(opts.draftModelPath));
  // A paired draft model is the stronger speculator, so don't also run n-gram
  // prompt-lookup — the two are redundant and lookup would just add overhead.
  if (opts.promptLookup && !hasDraftModel) {
    // Enable dynamic n-gram (prompt-lookup) speculation. In build 13729 this is
    // `--spec-type ngram-cache`; the old `--lookup-cache-dynamic` is now only the
    // *path* to persist that cache (it takes a FNAME) and does NOT enable lookup.
    // Pushing it bare silently swallowed the next arg (e.g. `--jinja`) as the
    // filename and left speculation off, so emit the spec-type switch instead.
    args.push("--spec-type", "ngram-cache");
  }
  if (hasDraftModel) {
    // NB: build 13729 renamed the draft knobs to `--spec-draft-*`; the old
    // `--draft-max` is a *removed* argument and makes the server error at startup.
    args.push("-md", opts.draftModelPath!, "--spec-draft-n-max", String(opts.draftMax ?? 8));
    // Skip drafting tokens the drafter isn't confident about. The build default
    // (0.00) speculates unconditionally, burning a verify pass on every low-prob
    // guess; a 0.75 greedy floor cuts those. `safe` and an explicit value opt out.
    const draftPMin = opts.draftPMin ?? (preset === "safe" ? 0 : 0.75);
    if (draftPMin > 0) {
      args.push("--spec-draft-p-min", String(draftPMin));
    }
    if (opts.draftMin !== undefined && opts.draftMin >= 0) {
      args.push("--spec-draft-n-min", String(opts.draftMin));
    }
    // Offload the (tiny) drafter to the same accelerator as the target. Left on the
    // CPU while the target runs on GPU, the extra draft pass can cancel out — or
    // reverse — the speculative speedup. Mirror the target's placement by default.
    const draftGpuLayers = opts.draftGpuLayers ?? (gpuLayers > 0 ? 99 : 0);
    if (draftGpuLayers > 0) {
      args.push("-ngld", String(draftGpuLayers));
    }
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
  /** NVIDIA hint; auto-detected via nvidia-smi when omitted. Drives CUDA build selection. */
  gpu?: GpuSelectionHint;
}): Promise<LlamaCppRuntimeStatus> {
  const emit = options?.onProgress ?? (() => {});
  emit({ stage: "checking", message: "Checking latest ggml-org/llama.cpp release…" });
  // Auto-detect the GPU so NVIDIA machines install the CUDA build instead of Vulkan/CPU.
  const gpu =
    options?.gpu ??
    (await detectGpu()
      .then((g) => ({ vendor: g.vendor, driverVersion: g.driverVersion }))
      .catch(() => undefined));
  if (gpu?.vendor === "nvidia") {
    emit({ stage: "checking", message: "NVIDIA GPU detected — selecting CUDA build…" });
  } else if (gpu?.vendor === "amd") {
    emit({ stage: "checking", message: "AMD GPU detected — selecting Vulkan build…" });
  } else if (gpu?.vendor === "intel") {
    emit({ stage: "checking", message: "Intel Arc GPU detected — selecting Vulkan build…" });
  }
  const found = await findLlamaCppReleaseAsset({ releaseApiUrl: options?.releaseApiUrl, gpu });
  if (!found) {
    throw new Error(`No compatible prebuilt llama.cpp binary found for ${process.platform}/${process.arch}.`);
  }
  const { asset, cudartAsset } = found;
  const relJson = { tag_name: found.tag };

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

    // CUDA Windows builds ship their runtime DLLs in a separate cudart archive that
    // must land alongside llama-server, or it fails to launch. Fetch and extract it
    // into the same folder. Best-effort: a missing companion still installs the build
    // (a system-wide CUDA runtime may satisfy it).
    if (cudartAsset) {
      try {
        emit({ stage: "downloading", message: `Downloading CUDA runtime ${cudartAsset.name}…`, tag: relJson.tag_name, assetName: cudartAsset.name });
        const cudartPath = path.join(tmpRoot, cudartAsset.name);
        const cRes = await fetch(cudartAsset.browser_download_url, {
          headers: { "User-Agent": "LightCode4-LlamaCpp-Installer" },
          redirect: "follow",
        });
        if (cRes.ok && cRes.body) {
          await pipeline(Readable.fromWeb(cRes.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(cudartPath));
          emit({ stage: "extracting", message: `Extracting CUDA runtime ${cudartAsset.name}…` });
          if (process.platform === "win32") {
            await runCommandQuick(
              "powershell.exe",
              [
                "-NoProfile",
                "-Command",
                `Expand-Archive -Path '${cudartPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
              ],
              120_000,
            );
          } else {
            await runCommandQuick("unzip", ["-oq", cudartPath, "-d", extractDir], 120_000);
          }
        }
      } catch {
        // Non-fatal: proceed with the main build and let verification report any gap.
      }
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

    // Point version symlinks at the files just extracted, then re-sign on macOS so
    // taskgated accepts the linker-signed binaries — both must happen before verify,
    // or the fresh install fails to launch exactly as a stale one would.
    await ensureLlamaSharedLibSymlinks(managedDir);
    await resignLlamaBinariesAdhoc(managedDir);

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
