import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import { classifyAppleChip, type AppleChipTier } from "./apple-silicon.ts";

const execFileAsync = promisify(execFile);

/**
 * GPU detection and launch planning for local inference. Unlike a single-GPU
 * engine, llama.cpp runs CUDA across the whole NVIDIA range (Maxwell → Blackwell),
 * so the job here is to (a) pick the correct CUDA runtime build for the installed
 * driver and (b) offload exactly as many layers as fit in VRAM, scaling from a 6 GB
 * laptop GPU to a 32 GB workstation card instead of all-or-nothing.
 */

export type GpuVendor = "nvidia" | "apple" | "amd" | "intel" | "cpu";

export interface GpuInfo {
  vendor: GpuVendor;
  name: string;
  vramTotalBytes: number;
  vramFreeBytes: number | null;
  /** NVIDIA driver version string, e.g. "551.86". */
  driverVersion: string | null;
  /** CUDA compute capability, e.g. "8.9". */
  computeCapability: string | null;
  /** NVIDIA microarchitecture inferred from compute capability. */
  nvidiaArch: NvidiaArch | null;
  /** Apple Silicon chip tier (base/pro/max/ultra), or null on non-Apple. */
  appleChipTier: AppleChipTier | null;
  /** True for Apple Silicon unified memory (no discrete VRAM budget). */
  isUnifiedMemory: boolean;
}

export type NvidiaArch =
  | "maxwell"
  | "pascal"
  | "volta"
  | "turing"
  | "ampere"
  | "ada"
  | "hopper"
  | "blackwell"
  | "unknown";

/** Map CUDA compute capability (major.minor) to its microarchitecture name. */
export function classifyNvidiaArch(computeCapability: string | null): NvidiaArch {
  if (!computeCapability) return "unknown";
  const major = Number(computeCapability.split(".")[0]);
  const minor = Number(computeCapability.split(".")[1] ?? "0");
  if (!Number.isFinite(major)) return "unknown";
  if (major === 5) return "maxwell";
  if (major === 6) return "pascal";
  if (major === 7) return minor >= 5 ? "turing" : "volta";
  if (major === 8) return minor === 0 ? "ampere" : minor === 9 ? "ada" : "ampere";
  if (major === 9) return "hopper";
  if (major >= 10) return "blackwell";
  return "unknown";
}

/**
 * Which prebuilt CUDA series to install for a given driver. ggml-org ships
 * `cuda-13.x` and `cuda-12.x` Windows builds; CUDA 13 needs a recent driver
 * (~=580+), so older drivers get the 12.x build. Unknown driver → 12.x (widest
 * compatibility).
 */
export function cudaSeriesForDriver(driverVersion: string | null): "12" | "13" {
  if (!driverVersion) return "12";
  const major = Number(driverVersion.split(".")[0]);
  if (!Number.isFinite(major)) return "12";
  return major >= 580 ? "13" : "12";
}

/**
 * Parse `nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version,compute_cap
 * --format=csv,noheader,nounits` output. Returns the first (primary) GPU, or null.
 */
export function parseNvidiaSmiQuery(stdout: string): {
  name: string;
  vramTotalBytes: number;
  vramFreeBytes: number | null;
  driverVersion: string | null;
  computeCapability: string | null;
} | null {
  const first = stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!first) return null;
  const cols = first.split(",").map((s) => s.trim());
  const name = cols[0] || "NVIDIA GPU";
  const totalMiB = Number(cols[1]);
  const freeMiB = Number(cols[2]);
  const driver = cols[3] || null;
  const cc = cols[4] || null;
  if (!Number.isFinite(totalMiB) || totalMiB <= 0) return null;
  return {
    name,
    vramTotalBytes: Math.round(totalMiB * 1024 * 1024),
    vramFreeBytes: Number.isFinite(freeMiB) && freeMiB > 0 ? Math.round(freeMiB * 1024 * 1024) : null,
    driverVersion: driver,
    computeCapability: cc && /^\d/.test(cc) ? cc : null,
  };
}

/** A detected discrete GPU's memory, from DRM sysfs (amdgpu / xe), rocm-smi, etc. */
export interface GpuMemProbe {
  name: string;
  vramTotalBytes: number;
  vramFreeBytes: number | null;
}
/** @deprecated use GpuMemProbe */
export type AmdProbe = GpuMemProbe;

/**
 * Parse DRM sysfs VRAM counters (`mem_info_vram_total` / `mem_info_vram_used`, both
 * in bytes), as exposed by amdgpu and Intel's xe driver for discrete cards. Returns
 * null when the total is missing or unparseable.
 */
export function parseVramSysfs(totalStr: string, usedStr?: string | null): { vramTotalBytes: number; vramFreeBytes: number | null } | null {
  const total = Number(String(totalStr).trim());
  if (!Number.isFinite(total) || total <= 0) return null;
  const usedTrim = String(usedStr ?? "").trim();
  const used = usedTrim === "" ? NaN : Number(usedTrim); // Number("") is 0, not NaN — guard it
  const free = Number.isFinite(used) && used >= 0 && used <= total ? total - used : null;
  return { vramTotalBytes: Math.round(total), vramFreeBytes: free };
}
/** @deprecated use parseVramSysfs (name kept for the AMD-only call site). */
export function parseAmdVramBytes(totalStr: string, usedStr?: string | null): GpuMemProbe | null {
  const mem = parseVramSysfs(totalStr, usedStr);
  return mem ? { name: "AMD Radeon (amdgpu)", ...mem } : null;
}

/**
 * Scan Linux DRM sysfs for the first *discrete* card of a given PCI vendor and read
 * its VRAM. Integrated GPUs (shared system RAM, no `mem_info_vram_total`) return
 * null, so an Intel iGPU is not treated as a VRAM offload target. Non-Linux returns
 * null — there is no universal cross-OS query; such a machine still gets the Vulkan
 * build, just without VRAM-aware offload.
 */
async function scanDrmForVendor(
  platform: NodeJS.Platform,
  pciVendor: string,
  label: string,
): Promise<GpuMemProbe | null> {
  if (platform !== "linux") return null;
  for (let i = 0; i < 8; i++) {
    const dev = `/sys/class/drm/card${i}/device`;
    try {
      const vendor = (await readFile(`${dev}/vendor`, "utf8")).trim();
      if (vendor.toLowerCase() !== pciVendor) continue;
      const total = await readFile(`${dev}/mem_info_vram_total`, "utf8"); // discrete only
      let used: string | null = null;
      try {
        used = await readFile(`${dev}/mem_info_vram_used`, "utf8");
      } catch {
        // used counter is optional
      }
      const mem = parseVramSysfs(total, used);
      if (mem) return { name: label, ...mem };
    } catch {
      // card index absent or not readable (e.g. integrated GPU); try the next
    }
  }
  return null;
}

const defaultDetectAmd = (p: NodeJS.Platform) => scanDrmForVendor(p, "0x1002", "AMD Radeon (amdgpu)"); // 0x1002 = AMD/ATI
const defaultDetectIntel = (p: NodeJS.Platform) => scanDrmForVendor(p, "0x8086", "Intel Arc (xe)"); // 0x8086 = Intel

let cachedGpu: GpuInfo | null = null;
let gpuProbed = false;

/** Clear the detection cache (tests, or after a driver/GPU change). */
export function resetGpuDetectionCache(): void {
  cachedGpu = null;
  gpuProbed = false;
}

export interface DetectGpuOptions {
  /** Injectable command runner for tests. */
  runNvidiaSmi?: (args: string[]) => Promise<string>;
  /** Injectable sysctl runner for tests (Apple chip brand string). */
  runSysctl?: (args: string[]) => Promise<string>;
  /** Injectable AMD probe for tests; defaults to a Linux amdgpu-sysfs scan. */
  detectAmd?: (platform: NodeJS.Platform) => Promise<GpuMemProbe | null>;
  /** Injectable Intel probe for tests; defaults to a Linux xe-sysfs scan (discrete Arc only). */
  detectIntel?: (platform: NodeJS.Platform) => Promise<GpuMemProbe | null>;
  /** Injectable platform/arch for tests. */
  platform?: NodeJS.Platform;
  arch?: string;
  force?: boolean;
}

/**
 * Detect the primary GPU. Apple Silicon is unified memory; otherwise probe
 * `nvidia-smi`. Any failure resolves to a CPU profile — detection is advisory and
 * never throws. Result is cached for the process.
 */
export async function detectGpu(opts: DetectGpuOptions = {}): Promise<GpuInfo> {
  if (!opts.force && gpuProbed && cachedGpu) return cachedGpu;

  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;

  if (platform === "darwin" && arch === "arm64") {
    const runSysctl =
      opts.runSysctl ??
      (async (args: string[]) => {
        const { stdout } = await execFileAsync("sysctl", args, { timeout: 1500 });
        return stdout;
      });
    let brand = "Apple Silicon";
    try {
      const out = (await runSysctl(["-n", "machdep.cpu.brand_string"])).trim();
      if (out) brand = out;
    } catch {
      // keep the generic label
    }
    const { tier, label } = classifyAppleChip(brand);
    const info: GpuInfo = {
      vendor: "apple",
      name: label,
      vramTotalBytes: Math.round(os.totalmem() * 0.72),
      vramFreeBytes: null,
      driverVersion: null,
      computeCapability: null,
      nvidiaArch: null,
      appleChipTier: tier,
      isUnifiedMemory: true,
    };
    cachedGpu = info;
    gpuProbed = true;
    return info;
  }

  const run =
    opts.runNvidiaSmi ??
    (async (args: string[]) => {
      const { stdout } = await execFileAsync("nvidia-smi", args, { timeout: 2500 });
      return stdout;
    });

  try {
    const stdout = await run([
      "--query-gpu=name,memory.total,memory.free,driver_version,compute_cap",
      "--format=csv,noheader,nounits",
    ]);
    const parsed = parseNvidiaSmiQuery(stdout);
    if (parsed) {
      const info: GpuInfo = {
        vendor: "nvidia",
        name: parsed.name,
        vramTotalBytes: parsed.vramTotalBytes,
        vramFreeBytes: parsed.vramFreeBytes,
        driverVersion: parsed.driverVersion,
        computeCapability: parsed.computeCapability,
        nvidiaArch: classifyNvidiaArch(parsed.computeCapability),
        appleChipTier: null,
        isUnifiedMemory: false,
      };
      cachedGpu = info;
      gpuProbed = true;
      return info;
    }
  } catch {
    // no NVIDIA GPU / nvidia-smi not installed
  }

  // AMD: no universal query like nvidia-smi, so read amdgpu sysfs on Linux. A card
  // with known VRAM gets the same VRAM-aware partial offload as NVIDIA; elsewhere it
  // still runs the Vulkan build (just with the runtime's default layer count).
  try {
    const amd = await (opts.detectAmd ?? defaultDetectAmd)(platform);
    if (amd) {
      const info: GpuInfo = {
        vendor: "amd",
        name: amd.name,
        vramTotalBytes: amd.vramTotalBytes,
        vramFreeBytes: amd.vramFreeBytes,
        driverVersion: null,
        computeCapability: null,
        nvidiaArch: null,
        appleChipTier: null,
        isUnifiedMemory: false,
      };
      cachedGpu = info;
      gpuProbed = true;
      return info;
    }
  } catch {
    // no AMD GPU / sysfs unreadable
  }

  // Intel discrete Arc: same DRM-sysfs path (xe driver exposes VRAM). Integrated
  // Intel iGPUs have no dedicated VRAM and are intentionally skipped — forcing
  // Vulkan offload onto shared-memory graphics is usually slower than CPU.
  try {
    const intel = await (opts.detectIntel ?? defaultDetectIntel)(platform);
    if (intel) {
      const info: GpuInfo = {
        vendor: "intel",
        name: intel.name,
        vramTotalBytes: intel.vramTotalBytes,
        vramFreeBytes: intel.vramFreeBytes,
        driverVersion: null,
        computeCapability: null,
        nvidiaArch: null,
        appleChipTier: null,
        isUnifiedMemory: false,
      };
      cachedGpu = info;
      gpuProbed = true;
      return info;
    }
  } catch {
    // no Intel discrete GPU / sysfs unreadable
  }

  const cpu: GpuInfo = {
    vendor: "cpu",
    name: os.cpus()[0]?.model?.slice(0, 40) || "CPU",
    vramTotalBytes: 0,
    vramFreeBytes: null,
    driverVersion: null,
    computeCapability: null,
    nvidiaArch: null,
    appleChipTier: null,
    isUnifiedMemory: false,
  };
  cachedGpu = cpu;
  gpuProbed = true;
  return cpu;
}

export interface GpuOffloadPlan {
  /** Layers to pass to `-ngl`; undefined means "let the caller default" (e.g. 99). */
  gpuLayers: number | undefined;
  /** True when the whole model is expected to fit in VRAM. */
  fitsInVram: boolean;
  /** Layers chosen for GPU when a partial split was computed, else null. */
  offloadedLayers: number | null;
  reason: string;
}

export interface PlanGpuOffloadInput {
  modelSizeBytes: number;
  /** Transformer layer count from the GGUF header; null disables partial planning. */
  blockCount: number | null;
  gpu: Pick<GpuInfo, "vendor" | "vramTotalBytes" | "vramFreeBytes" | "isUnifiedMemory">;
  /** VRAM to hold back for the GPU context, KV cache, and the OS (default 1.6 GiB). */
  reserveBytes?: number;
  /** Fraction of the model's bytes added for KV/scratch when checking fit (default 0.12). */
  overheadFactor?: number;
}

/**
 * Decide how many layers to offload to the GPU. When the model fits, offload all;
 * when it doesn't, offload as many whole layers as VRAM allows (the rest stay on
 * CPU) instead of forcing an all-or-nothing choice that OOMs and falls back to pure
 * CPU. Unified-memory (Apple) and unknown-VRAM machines defer to the caller default.
 */
export function planGpuOffload(input: PlanGpuOffloadInput): GpuOffloadPlan {
  const GiB = 1024 ** 3;
  const { gpu, modelSizeBytes, blockCount } = input;
  const reserve = input.reserveBytes ?? Math.round(1.6 * GiB);
  const overhead = input.overheadFactor ?? 0.12;

  if (gpu.isUnifiedMemory) {
    return { gpuLayers: undefined, fitsInVram: true, offloadedLayers: null, reason: "Unified memory: offload all layers." };
  }
  // Any discrete GPU with a known VRAM budget (NVIDIA/CUDA, AMD/Vulkan, …) gets the
  // same fit math; the split is vendor-neutral once VRAM is known. Unknown VRAM
  // defers to the runtime default.
  if (gpu.vramTotalBytes <= 0) {
    return { gpuLayers: undefined, fitsInVram: false, offloadedLayers: null, reason: "No discrete GPU VRAM detected." };
  }

  const budget = (gpu.vramFreeBytes ?? gpu.vramTotalBytes) - reserve;
  const needed = modelSizeBytes * (1 + overhead);

  if (budget <= 0) {
    return { gpuLayers: 0, fitsInVram: false, offloadedLayers: 0, reason: "VRAM below reserve headroom: run on CPU." };
  }
  if (needed <= budget) {
    const all = blockCount && blockCount > 0 ? blockCount + 1 : undefined;
    return {
      gpuLayers: all,
      fitsInVram: true,
      offloadedLayers: blockCount ?? null,
      reason: `Model fits in VRAM (${(needed / GiB).toFixed(1)}/${(budget / GiB).toFixed(1)} GiB usable).`,
    };
  }

  // Partial offload: fit whole layers into the VRAM budget.
  if (!blockCount || blockCount <= 0 || modelSizeBytes <= 0) {
    return {
      gpuLayers: undefined,
      fitsInVram: false,
      offloadedLayers: null,
      reason: "Model exceeds VRAM but layer count is unknown; deferring to runtime default.",
    };
  }
  const perLayer = (modelSizeBytes * (1 + overhead)) / blockCount;
  const layers = Math.max(0, Math.min(blockCount, Math.floor(budget / perLayer)));
  return {
    gpuLayers: layers,
    fitsInVram: false,
    offloadedLayers: layers,
    reason: `Model exceeds VRAM: offloading ${layers}/${blockCount} layers to GPU, the rest to CPU.`,
  };
}
