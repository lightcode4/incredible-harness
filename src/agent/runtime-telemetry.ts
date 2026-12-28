import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import { readSystemMemory } from "./system-memory.ts";
import { detectPerformanceCores } from "./providers/llamacpp-runtime.ts";

const execFileAsync = promisify(execFile);

export type ModelFitTier = "gpu_fast" | "hybrid_moe" | "cpu_ram" | "tight" | "too_large";

export interface HardwareProfile {
  gpuName: string;
  gpuVendor: "apple" | "nvidia" | "amd" | "intel" | "cpu";
  isUnifiedMemory: boolean;
  vramTotalBytes: number;
  vramUsedBytes: number;
  gpuLoadPct: number | null;
  gpuTempC: number | null;
  thermalState: "nominal" | "fair" | "serious" | "critical";
  powerWatts: number | null;
  powerLimitWatts: number | null;
  bandwidthLabel: string;
  bandwidthMBps: number | null;
  cpuPct: number;
  cpuCores: number;
  cpuPerfCores: number;
  cpuModel: string;
  ramTotalBytes: number;
  ramUsedBytes: number;
  ramAvailableBytes: number;
  ramUsedPct: number;
  diskReadMBps: number;
  diskWriteMBps: number;
  platform: NodeJS.Platform;
  arch: string;
}

export interface ModelFitAssessment {
  tier: ModelFitTier;
  label: string;
  badgeColor: "green" | "amber" | "red";
  reason: string;
  estimatedRamBytes: number;
  safeBudgetBytes: number;
  recommendedCpuMoeLayers: number;
  allowMlock: boolean;
  suggestNoKvOffload: boolean;
}

export interface TelemetryRequestRecord {
  id: string;
  time: string;
  ts: number;
  model: string;
  provider: string;
  status: "Done" | "Live" | "Error";
  promptTokens: number;
  reusedTokens: number;
  outputTokens: number;
  tokPerSec: number;
  durationSec: number;
}

export type EnginePhase = "idle" | "reading" | "generating" | "queued" | "error";

export interface LiveTelemetrySnapshot {
  ts: number;
  phase: EnginePhase;
  statusText: string;
  activeModel: string;
  activeProvider: string;
  endpoint: string;
  contextUsed: number;
  contextMax: number;
  contextFillPct: number;
  currentPromptTokens: number;
  currentOutputTokens: number;
  currentTargetTokens: number;
  progressPct: number;
  speedTokPerSec: number;
  expertsCached: number | null;
  expertsCachedGb: number | null;
  slotsActive: number;
  slotsTotal: number;
  hardware: HardwareProfile;
  history: {
    speed: number[];
    gpu: number[];
    cpu: number[];
    disk: number[];
    ram: number[];
    bandwidth: number[];
  };
  recentRequests: TelemetryRequestRecord[];
}

/**
 * Pure, cross-platform "Will It Fit?" evaluator for dense and sparse MoE GGUF models.
 * Counts Apple Silicon unified memory once and always reserves OS headroom so heavy
 * models recommend safe MoE CPU expert offloading instead of OOM-crashing the machine.
 */
export function evaluateModelFit(
  model: {
    sizeBytes: number;
    isMoE?: boolean;
    activeParamsB?: number;
    totalParamsB?: number;
    contextSize?: number;
  },
  hw: {
    ramTotalBytes: number;
    ramAvailableBytes?: number;
    vramTotalBytes?: number;
    isUnifiedMemory?: boolean;
  },
): ModelFitAssessment {
  const GiB = 1024 ** 3;
  const sizeBytes = Math.max(0, model.sizeBytes || 0);
  const ramTotal = Math.max(4 * GiB, hw.ramTotalBytes || 16 * GiB);
  const isUnified = Boolean(hw.isUnifiedMemory);
  const vramTotal = isUnified
    ? Math.round(ramTotal * 0.72) // macOS Metal wired memory ceiling (~72-75% of unified RAM)
    : Math.max(0, hw.vramTotalBytes || 0);

  // Reserve Strata-style OS headroom so macOS/Windows never swap-thrash
  const osHeadroom = Math.max(3.5 * GiB, Math.min(16 * GiB, ramTotal * 0.2));
  const totalMemoryPool = isUnified ? ramTotal : ramTotal + vramTotal;
  const safeBudgetBytes = Math.max(2 * GiB, totalMemoryPool - osHeadroom);

  // KV cache + runtime scratch overhead (~0.8 GiB base, higher for 32K+ context)
  const ctx = model.contextSize ?? 8192;
  const kvOverhead = Math.max(0.6 * GiB, (ctx / 8192) * 0.55 * GiB);
  const estimatedRamBytes = Math.round(sizeBytes * 1.12 + kvOverhead);

  const allowMlock = estimatedRamBytes < ramTotal * 0.55;
  const suggestNoKvOffload = !isUnified && vramTotal > 0 && estimatedRamBytes > vramTotal * 0.85;

  // Estimate MoE CPU expert layers when model exceeds GPU VRAM budget
  let recommendedCpuMoeLayers = 0;
  if (model.isMoE && vramTotal > 0 && estimatedRamBytes > vramTotal * 0.9) {
    const overflowRatio = Math.min(0.85, (estimatedRamBytes - vramTotal * 0.75) / Math.max(1, estimatedRamBytes));
    recommendedCpuMoeLayers = Math.max(8, Math.min(48, Math.round(overflowRatio * 40)));
  }

  const sizeGb = (sizeBytes / GiB).toFixed(1);
  const budgetGb = (safeBudgetBytes / GiB).toFixed(1);
  const vramGb = (vramTotal / GiB).toFixed(0);

  if (sizeBytes === 0) {
    return {
      tier: "cpu_ram",
      label: "Size unknown",
      badgeColor: "amber",
      reason: "Model file size unavailable; check quantization before loading.",
      estimatedRamBytes,
      safeBudgetBytes,
      recommendedCpuMoeLayers,
      allowMlock,
      suggestNoKvOffload,
    };
  }

  if (estimatedRamBytes <= vramTotal * 0.92) {
    return {
      tier: "gpu_fast",
      label: isUnified ? "Fits Unified GPU · Fast" : "Fits in VRAM · Fast",
      badgeColor: "green",
      reason: `${sizeGb} GB weights fit comfortably in ${vramGb} GB ${isUnified ? "unified GPU pool" : "VRAM"}.`,
      estimatedRamBytes,
      safeBudgetBytes,
      recommendedCpuMoeLayers: 0,
      allowMlock,
      suggestNoKvOffload: false,
    };
  }

  if (model.isMoE && estimatedRamBytes <= safeBudgetBytes) {
    return {
      tier: "hybrid_moe",
      label: "Hybrid GPU+RAM MoE",
      badgeColor: "green",
      reason: `${sizeGb} GB MoE fits in ${budgetGb} GB safe budget with ~${recommendedCpuMoeLayers || 16} CPU expert layers.`,
      estimatedRamBytes,
      safeBudgetBytes,
      recommendedCpuMoeLayers: recommendedCpuMoeLayers || 16,
      allowMlock: false,
      suggestNoKvOffload,
    };
  }

  if (estimatedRamBytes <= safeBudgetBytes) {
    return {
      tier: "cpu_ram",
      label: "Fits in RAM · Hybrid",
      badgeColor: "amber",
      reason: `${sizeGb} GB exceeds GPU-only budget (${vramGb} GB); runs via GPU+RAM split.`,
      estimatedRamBytes,
      safeBudgetBytes,
      recommendedCpuMoeLayers,
      allowMlock: false,
      suggestNoKvOffload,
    };
  }

  if (estimatedRamBytes <= totalMemoryPool * 0.98) {
    return {
      tier: "tight",
      label: "Tight · Use IQ2 / Q4 KV",
      badgeColor: "amber",
      reason: `${sizeGb} GB leaves minimal OS headroom (${budgetGb} GB safe). Prefer Q4_0 KV or smaller quant.`,
      estimatedRamBytes,
      safeBudgetBytes,
      recommendedCpuMoeLayers: model.isMoE ? Math.max(24, recommendedCpuMoeLayers) : 0,
      allowMlock: false,
      suggestNoKvOffload: true,
    };
  }

  return {
    tier: "too_large",
    label: "Exceeds RAM",
    badgeColor: "red",
    reason: `${sizeGb} GB needs ~${(estimatedRamBytes / GiB).toFixed(1)} GB (safe budget ${budgetGb} GB). Pick IQ2_XS or Strata SSD+RAM.`,
    estimatedRamBytes,
    safeBudgetBytes,
    recommendedCpuMoeLayers: model.isMoE ? 32 : 0,
    allowMlock: false,
    suggestNoKvOffload: true,
  };
}

let cachedStaticGpu: {
  gpuName: string;
  gpuVendor: HardwareProfile["gpuVendor"];
  isUnifiedMemory: boolean;
  vramTotalBytes: number;
  bandwidthLabel: string;
  powerLimitWatts: number | null;
} | null = null;

async function detectStaticGpuInfo(ramTotalBytes: number): Promise<NonNullable<typeof cachedStaticGpu>> {
  if (cachedStaticGpu) return cachedStaticGpu;

  if (process.platform === "darwin" && process.arch === "arm64") {
    let chip = "Apple Silicon";
    try {
      const { stdout } = await execFileAsync("sysctl", ["-n", "machdep.cpu.brand_string"], { timeout: 1500 });
      if (stdout.trim()) chip = stdout.trim();
    } catch {}
    // Estimate Apple Silicon memory bandwidth label by chip tier
    const bw = /ultra/i.test(chip)
      ? "Unified 800 GB/s"
      : /max/i.test(chip)
        ? "Unified 400 GB/s"
        : /pro/i.test(chip)
          ? "Unified 200 GB/s"
          : "Unified 120 GB/s";
    const pwrLim = /ultra/i.test(chip) ? 140 : /max/i.test(chip) ? 95 : /pro/i.test(chip) ? 55 : 30;
    cachedStaticGpu = {
      gpuName: chip,
      gpuVendor: "apple",
      isUnifiedMemory: true,
      vramTotalBytes: Math.round(ramTotalBytes * 0.72),
      bandwidthLabel: bw,
      powerLimitWatts: pwrLim,
    };
    return cachedStaticGpu;
  }

  // Try nvidia-smi on Linux/Windows
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,power.limit", "--format=csv,noheader,nounits"],
      { timeout: 2000 },
    );
    const first = stdout.trim().split(/\r?\n/)[0];
    if (first) {
      const [name = "NVIDIA GPU", memMiB = "0", pwrLim = "0"] = first.split(",").map((s) => s.trim());
      cachedStaticGpu = {
        gpuName: name,
        gpuVendor: "nvidia",
        isUnifiedMemory: false,
        vramTotalBytes: Math.round(Number(memMiB) * 1024 * 1024),
        bandwidthLabel: "PCIe GPU",
        powerLimitWatts: Number(pwrLim) > 0 ? Math.round(Number(pwrLim)) : null,
      };
      return cachedStaticGpu;
    }
  } catch {}

  cachedStaticGpu = {
    gpuName: os.cpus()[0]?.model?.slice(0, 34) || "CPU Runtime",
    gpuVendor: "cpu",
    isUnifiedMemory: false,
    vramTotalBytes: 0,
    bandwidthLabel: "System Bus",
    powerLimitWatts: null,
  };
  return cachedStaticGpu;
}

let prevCpuSnap: { idle: number; total: number } | null = null;
function sampleCpuPct(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  if (!prevCpuSnap) {
    prevCpuSnap = { idle, total };
    const la = process.platform !== "win32" ? os.loadavg()[0] ?? 0 : 0;
    return Math.max(1, Math.min(100, Math.round((la / Math.max(1, cpus.length)) * 100)));
  }
  const dIdle = idle - prevCpuSnap.idle;
  const dTotal = total - prevCpuSnap.total;
  prevCpuSnap = { idle, total };
  if (dTotal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
}

let prevDiskSnap: { readBytes: number; writeBytes: number; at: number } | null = null;
async function sampleDiskIoMBps(): Promise<{ readMBps: number; writeMBps: number }> {
  if (process.platform === "linux") {
    try {
      const raw = await readFile("/proc/diskstats", "utf8");
      let readSectors = 0;
      let writeSectors = 0;
      for (const line of raw.split("\n")) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        const dev = cols[2] || "";
        if (/^(sd[a-z]|nvme\d+n\d+|vd[a-z])$/.test(dev)) {
          readSectors += Number(cols[5]) || 0;
          writeSectors += Number(cols[9]) || 0;
        }
      }
      const now = Date.now();
      const readBytes = readSectors * 512;
      const writeBytes = writeSectors * 512;
      if (!prevDiskSnap) {
        prevDiskSnap = { readBytes, writeBytes, at: now };
        return { readMBps: 0, writeMBps: 0 };
      }
      const dtSec = Math.max(0.25, (now - prevDiskSnap.at) / 1000);
      const readMBps = Math.max(0, Math.round(((readBytes - prevDiskSnap.readBytes) / (1024 * 1024) / dtSec) * 10) / 10);
      const writeMBps = Math.max(0, Math.round(((writeBytes - prevDiskSnap.writeBytes) / (1024 * 1024) / dtSec) * 10) / 10);
      prevDiskSnap = { readBytes, writeBytes, at: now };
      return { readMBps, writeMBps };
    } catch {}
  }

  if (process.platform === "darwin") {
    try {
      // Fast non-blocking single-sample iostat gives MB/s since boot or recent delta via 2 samples of 0.2s? Keep instant via ioreg IOBlockStorageDriver
      const { stdout } = await execFileAsync("ioreg", ["-r", "-c", "IOBlockStorageDriver", "-d", "1"], { timeout: 1200 });
      let readBytes = 0;
      let writeBytes = 0;
      for (const m of stdout.matchAll(/"Bytes \(Read\)"=(\d+)/g)) readBytes += Number(m[1]) || 0;
      for (const m of stdout.matchAll(/"Bytes \(Write\)"=(\d+)/g)) writeBytes += Number(m[1]) || 0;
      const now = Date.now();
      if (!prevDiskSnap) {
        prevDiskSnap = { readBytes, writeBytes, at: now };
        return { readMBps: 0, writeMBps: 0 };
      }
      const dtSec = Math.max(0.25, (now - prevDiskSnap.at) / 1000);
      const readMBps = Math.max(0, Math.round(((readBytes - prevDiskSnap.readBytes) / (1024 * 1024) / dtSec) * 10) / 10);
      const writeMBps = Math.max(0, Math.round(((writeBytes - prevDiskSnap.writeBytes) / (1024 * 1024) / dtSec) * 10) / 10);
      prevDiskSnap = { readBytes, writeBytes, at: now };
      return { readMBps, writeMBps };
    } catch {}
  }

  return { readMBps: 0, writeMBps: 0 };
}

async function sampleLiveGpuMetrics(staticGpu: NonNullable<typeof cachedStaticGpu>, ramUsedBytes: number): Promise<{
  gpuLoadPct: number | null;
  vramUsedBytes: number;
  gpuTempC: number | null;
  thermalState: HardwareProfile["thermalState"];
  powerWatts: number | null;
  bandwidthMBps: number | null;
}> {
  if (staticGpu.gpuVendor === "nvidia") {
    try {
      const { stdout } = await execFileAsync(
        "nvidia-smi",
        ["--query-gpu=utilization.gpu,memory.used,temperature.gpu,power.draw", "--format=csv,noheader,nounits"],
        { timeout: 1500 },
      );
      const first = stdout.trim().split(/\r?\n/)[0];
      if (first) {
        const [util = "0", usedMiB = "0", temp = "0", pwr = "0"] = first.split(",").map((s) => s.trim());
        const t = Number(temp) || null;
        const thermalState: HardwareProfile["thermalState"] =
          t && t >= 85 ? "critical" : t && t >= 75 ? "serious" : t && t >= 65 ? "fair" : "nominal";
        return {
          gpuLoadPct: Number.isFinite(Number(util)) ? Math.round(Number(util)) : null,
          vramUsedBytes: Math.round((Number(usedMiB) || 0) * 1024 * 1024),
          gpuTempC: t,
          thermalState,
          powerWatts: Number.isFinite(Number(pwr)) ? Math.round(Number(pwr)) : null,
          bandwidthMBps: null,
        };
      }
    } catch {}
  }

  if (staticGpu.gpuVendor === "apple" && process.platform === "darwin") {
    let gpuLoadPct: number | null = null;
    let vramUsedBytes = Math.min(staticGpu.vramTotalBytes, ramUsedBytes);
    try {
      const { stdout } = await execFileAsync("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"], { timeout: 1200 });
      const utilM = stdout.match(/"Device Utilization %"=(\d+)/);
      if (utilM && utilM[1]) gpuLoadPct = Math.min(100, Number(utilM[1]));
      const allocM = stdout.match(/"In use system memory"=(\d+)/);
      if (allocM && allocM[1]) {
        const inUse = Number(allocM[1]);
        if (inUse > 0) vramUsedBytes = inUse;
      }
    } catch {}
    let thermalState: HardwareProfile["thermalState"] = "nominal";
    try {
      const { stdout } = await execFileAsync("pmset", ["-g", "therm"], { timeout: 1000 });
      if (/CPU_Speed_Limit\s*=\s*(\d+)/.test(stdout)) {
        const lim = Number(RegExp.$1);
        if (lim < 60) thermalState = "critical";
        else if (lim < 85) thermalState = "serious";
        else if (lim < 100) thermalState = "fair";
      }
    } catch {}
    return {
      gpuLoadPct,
      vramUsedBytes,
      gpuTempC: null,
      thermalState,
      powerWatts: null,
      bandwidthMBps: null,
    };
  }

  return {
    gpuLoadPct: null,
    vramUsedBytes: 0,
    gpuTempC: null,
    thermalState: "nominal",
    powerWatts: null,
    bandwidthMBps: null,
  };
}

export async function collectHardwareSnapshot(): Promise<HardwareProfile> {
  const mem = await readSystemMemory();
  const staticGpu = await detectStaticGpuInfo(mem.totalBytes);
  const [gpuLive, diskIo] = await Promise.all([
    sampleLiveGpuMetrics(staticGpu, mem.usedBytes),
    sampleDiskIoMBps(),
  ]);
  const cpuPct = sampleCpuPct();
  const cpuCores = os.cpus().length;
  const cpuPerfCores = detectPerformanceCores();
  const cpuModel = os.cpus()[0]?.model?.trim() || "CPU";

  return {
    gpuName: staticGpu.gpuName,
    gpuVendor: staticGpu.gpuVendor,
    isUnifiedMemory: staticGpu.isUnifiedMemory,
    vramTotalBytes: staticGpu.vramTotalBytes,
    vramUsedBytes: gpuLive.vramUsedBytes,
    gpuLoadPct: gpuLive.gpuLoadPct,
    gpuTempC: gpuLive.gpuTempC,
    thermalState: gpuLive.thermalState,
    powerWatts: gpuLive.powerWatts,
    powerLimitWatts: staticGpu.powerLimitWatts,
    bandwidthLabel: staticGpu.bandwidthLabel,
    bandwidthMBps: gpuLive.bandwidthMBps,
    cpuPct,
    cpuCores,
    cpuPerfCores,
    cpuModel,
    ramTotalBytes: mem.totalBytes,
    ramUsedBytes: mem.usedBytes,
    ramAvailableBytes: mem.availableBytes,
    ramUsedPct: mem.usedPct,
    diskReadMBps: diskIo.readMBps,
    diskWriteMBps: diskIo.writeMBps,
    platform: process.platform,
    arch: process.arch,
  };
}

function fmtClockTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export interface ParsedStrataMetrics {
  expertsCached?: number;
  expertsCachedGb?: number;
  vramUsedBytes?: number;
  vramTotalBytes?: number;
  gpuLoadPct?: number;
  diskReadMBps?: number;
  diskWriteMBps?: number;
  tokPerSec?: number;
  slotsActive?: number;
  slotsTotal?: number;
  kvReusedTokens?: number;
  contextUsed?: number;
  contextMax?: number;
  activeModel?: string;
}

/**
 * Pure parser for Strata `/metrics` telemetry.
 * Supports:
 *   1. Official Strata v0.1.90 nested JSON (`/metrics`: `engine`, `live`, `hardware`, `conversation_cache`, `totals`)
 *   2. Flat JSON metrics objects
 *   3. Prometheus text exposition format
 */
export function parseStrataMetrics(raw: string): ParsedStrataMetrics {
  const out: ParsedStrataMetrics = {};
  const trimmed = String(raw || "").trim();
  if (!trimmed) return out;

  // 1. JSON payload support (both real Strata nested schema + flat JSON)
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const numFrom = (src: Record<string, unknown> | undefined, ...keys: string[]): number | undefined => {
        if (!src) return undefined;
        for (const k of keys) {
          const v = src[k];
          if (typeof v === "number" && Number.isFinite(v)) return v;
          if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
        }
        return undefined;
      };
      const eng = (obj.engine && typeof obj.engine === "object" ? obj.engine : undefined) as Record<string, unknown> | undefined;
      const live = (obj.live && typeof obj.live === "object" ? obj.live : undefined) as Record<string, unknown> | undefined;
      const hw = (obj.hardware && typeof obj.hardware === "object" ? obj.hardware : undefined) as Record<string, unknown> | undefined;
      const conv = (obj.conversation_cache && typeof obj.conversation_cache === "object" ? obj.conversation_cache : undefined) as Record<string, unknown> | undefined;

      if (eng && typeof eng.model === "string" && eng.model.trim()) {
        out.activeModel = eng.model.trim();
      }

      const exp =
        numFrom(obj, "experts_cached", "expertsCached", "cached_experts") ??
        numFrom(eng, "experts_cached", "expert_slots", "expert_slots_primary");
      if (exp !== undefined) out.expertsCached = Math.max(0, Math.round(exp));

      const expGb = numFrom(obj, "experts_vram_gb", "expertsCachedGb", "experts_gb");
      const expBytes = numFrom(obj, "experts_vram_bytes", "expertsBytes");
      const expMib = numFrom(eng, "expert_cache_mib", "expert_cache_primary_mib");
      if (expGb !== undefined) out.expertsCachedGb = Number(expGb.toFixed(2));
      else if (expBytes !== undefined) out.expertsCachedGb = Number((expBytes / 1024 ** 3).toFixed(2));
      else if (expMib !== undefined) out.expertsCachedGb = Number((expMib / 1024).toFixed(2));

      const vramBytes = numFrom(obj, "vram_used_bytes", "vramUsedBytes") ?? numFrom(hw, "gpu_mem_used");
      const vramGb = numFrom(obj, "vram_used_gb", "vramUsedGb");
      if (vramBytes !== undefined) out.vramUsedBytes = Math.max(0, Math.round(vramBytes));
      else if (vramGb !== undefined) out.vramUsedBytes = Math.max(0, Math.round(vramGb * 1024 ** 3));

      const vramTotal = numFrom(hw, "gpu_mem_total");
      if (vramTotal !== undefined && vramTotal > 0) out.vramTotalBytes = Math.round(vramTotal);

      const gpuUtil = numFrom(hw, "gpu_util");
      if (gpuUtil !== undefined) out.gpuLoadPct = Math.max(0, Math.min(100, Math.round(gpuUtil)));

      const diskR = numFrom(hw, "disk_read_mb");
      if (diskR !== undefined) out.diskReadMBps = Number(diskR.toFixed(1));
      const diskW = numFrom(hw, "disk_write_mb");
      if (diskW !== undefined) out.diskWriteMBps = Number(diskW.toFixed(1));

      const tps =
        numFrom(live, "tok_s", "tok_s_mean") ??
        numFrom(obj, "tok_per_sec", "decode_tok_s", "speed_tok_s", "tokens_per_second") ??
        numFrom(hw, "tok_s");
      if (tps !== undefined) out.tokPerSec = Number(tps.toFixed(1));

      const liveBusy = live && typeof live.state === "string" && live.state !== "idle" ? 1 : undefined;
      const sa = numFrom(obj, "slots_active", "active_slots", "busy_slots") ?? liveBusy;
      if (sa !== undefined) out.slotsActive = Math.max(0, Math.round(sa));

      const st = numFrom(obj, "slots_total", "total_slots", "max_slots") ?? numFrom(conv, "slots") ?? (eng ? 1 : undefined);
      if (st !== undefined) out.slotsTotal = Math.max(1, Math.round(st));

      const kv =
        numFrom(live, "reused") ??
        numFrom(obj, "kv_reused_tokens", "prompt_cache_reused_tokens", "reused_tokens") ??
        numFrom(conv, "reused_tokens", "last_reused");
      if (kv !== undefined) out.kvReusedTokens = Math.max(0, Math.round(kv));

      const livePrompt = numFrom(live, "prompt_tokens") ?? 0;
      const liveGen = numFrom(live, "generated") ?? 0;
      const cu =
        numFrom(obj, "context_used", "kv_tokens_used", "n_past") ??
        (livePrompt + liveGen > 0 ? livePrompt + liveGen : undefined);
      if (cu !== undefined) out.contextUsed = Math.max(0, Math.round(cu));

      const cm = numFrom(obj, "context_max", "n_ctx", "max_context") ?? numFrom(eng, "max_context", "context");
      if (cm !== undefined) out.contextMax = Math.max(1, Math.round(cm));
      return out;
    } catch {
      // fall through to Prometheus text parsing
    }
  }

  // 2. Prometheus text exposition format (`metric_name{labels} value`)
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#")) continue;
    const match = clean.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/);
    if (!match) continue;
    const name = match[1]!.toLowerCase();
    const val = Number(match[2]);
    if (!Number.isFinite(val)) continue;

    if (name.includes("experts_cached") || name.includes("cached_experts")) {
      out.expertsCached = Math.max(0, Math.round(val));
    } else if (name.includes("experts_vram_gb") || name.includes("experts_cache_gb")) {
      out.expertsCachedGb = Number(val.toFixed(2));
    } else if (name.includes("experts_vram_bytes") || name.includes("experts_cache_bytes")) {
      out.expertsCachedGb = Number((val / 1024 ** 3).toFixed(2));
    } else if (name.includes("vram_used_bytes")) {
      out.vramUsedBytes = Math.max(0, Math.round(val));
    } else if (name.includes("vram_used_gb")) {
      out.vramUsedBytes = Math.max(0, Math.round(val * 1024 ** 3));
    } else if (name.includes("decode_tok_s") || name.includes("tok_per_sec") || name.includes("predicted_tokens_seconds")) {
      out.tokPerSec = Number(val.toFixed(1));
    } else if (name.includes("slots_active") || name.includes("requests_processing")) {
      out.slotsActive = Math.max(0, Math.round(val));
    } else if (name.includes("slots_total") || name.includes("slots_max")) {
      out.slotsTotal = Math.max(1, Math.round(val));
    } else if (name.includes("kv_reused_tokens") || name.includes("prompt_cache_reused")) {
      out.kvReusedTokens = Math.max(0, Math.round(val));
    } else if (name.includes("kv_cache_tokens") || name.includes("context_used")) {
      out.contextUsed = Math.max(0, Math.round(val));
    } else if (name.includes("context_max") || name.includes("n_ctx")) {
      out.contextMax = Math.max(1, Math.round(val));
    }
  }
  return out;
}

export class RuntimeTelemetryTracker {
  private phase: EnginePhase = "idle";
  private statusText = "Ready";
  private activeModel = "";
  private activeProvider = "";
  private endpoint = "http://127.0.0.1:4333";
  private contextUsed = 0;
  private contextMax = 8192;
  private currentPromptTokens = 0;
  private currentOutputTokens = 0;
  private currentTargetTokens = 0;
  private speedTokPerSec = 0;
  private runStartedAt = 0;
  private firstTokenAt = 0;
  private recentRequests: TelemetryRequestRecord[] = [];
  private readonly history = {
    speed: [] as number[],
    gpu: [] as number[],
    cpu: [] as number[],
    disk: [] as number[],
    ram: [] as number[],
    bandwidth: [] as number[],
  };

  private pushHist(arr: number[], val: number, cap = 28): void {
    arr.push(Number.isFinite(val) ? Math.max(0, Math.round(val * 10) / 10) : 0);
    if (arr.length > cap) arr.splice(0, arr.length - cap);
  }

  onTurnStart(info: {
    model: string;
    provider: string;
    endpoint?: string;
    promptTokens?: number;
    contextMax?: number;
  }): void {
    this.phase = "reading";
    this.statusText = "Reading prompt";
    this.activeModel = info.model || this.activeModel;
    this.activeProvider = info.provider || this.activeProvider;
    if (info.endpoint) this.endpoint = info.endpoint;
    this.currentPromptTokens = Math.max(0, Math.round(info.promptTokens ?? 0));
    if (info.contextMax && info.contextMax > 0) this.contextMax = info.contextMax;
    this.currentOutputTokens = 0;
    this.currentTargetTokens = Math.max(256, Math.min(4096, Math.round(this.currentPromptTokens * 0.6) || 512));
    this.contextUsed = this.currentPromptTokens;
    this.runStartedAt = Date.now();
    this.firstTokenAt = 0;
    this.speedTokPerSec = 0;
  }

  onTextDelta(deltaChars: number): void {
    if (this.phase !== "generating") {
      this.phase = "generating";
      this.statusText = "Generating a reply";
      this.firstTokenAt = Date.now();
    }
    const estTokens = Math.max(1, Math.round(deltaChars / 4));
    this.currentOutputTokens += estTokens;
    this.contextUsed = this.currentPromptTokens + this.currentOutputTokens;
    if (this.currentOutputTokens > this.currentTargetTokens * 0.9) {
      this.currentTargetTokens = Math.round(this.currentOutputTokens * 1.35);
    }
    const elapsedSec = Math.max(0.15, (Date.now() - (this.firstTokenAt || this.runStartedAt || Date.now())) / 1000);
    this.speedTokPerSec = Math.round((this.currentOutputTokens / elapsedSec) * 10) / 10;
  }

  onTurnEnd(info: {
    id: string;
    model?: string;
    provider?: string;
    status: "Done" | "Error";
    promptTokens?: number;
    reusedTokens?: number;
    outputTokens?: number;
    tokPerSec?: number;
    durationMs?: number;
  }): void {
    const now = Date.now();
    const durationSec = Math.round(((info.durationMs ?? Math.max(100, now - (this.runStartedAt || now))) / 1000) * 10) / 10;
    const promptTokens = Math.max(0, Math.round(info.promptTokens ?? this.currentPromptTokens));
    const outputTokens = Math.max(0, Math.round(info.outputTokens ?? this.currentOutputTokens));
    const reusedTokens = Math.max(0, Math.min(promptTokens, Math.round(info.reusedTokens ?? 0)));
    const tps =
      typeof info.tokPerSec === "number" && info.tokPerSec > 0
        ? Math.round(info.tokPerSec * 10) / 10
        : outputTokens > 0 && durationSec > 0
          ? Math.round((outputTokens / durationSec) * 10) / 10
          : this.speedTokPerSec;

    this.recentRequests.unshift({
      id: info.id,
      time: fmtClockTime(now),
      ts: now,
      model: info.model || this.activeModel || "model",
      provider: info.provider || this.activeProvider || "local",
      status: info.status,
      promptTokens,
      reusedTokens,
      outputTokens,
      tokPerSec: tps,
      durationSec,
    });
    if (this.recentRequests.length > 20) this.recentRequests.length = 20;

    this.contextUsed = promptTokens + outputTokens;
    this.phase = info.status === "Error" ? "error" : "idle";
    this.statusText = info.status === "Error" ? "Last request failed" : "Idle · ready";
    if (tps > 0) this.speedTokPerSec = tps;
  }

  private async probeStrataMetrics(strataBaseUrl?: string): Promise<ParsedStrataMetrics> {
    if (!strataBaseUrl) return {};
    const clean = strataBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    for (const suffix of ["/metrics", "/v1/metrics", "/stats"]) {
      try {
        const res = await fetch(`${clean}${suffix}`, { signal: AbortSignal.timeout(600) });
        if (!res.ok) continue;
        const text = await res.text();
        const parsed = parseStrataMetrics(text);
        if (Object.keys(parsed).length > 0) return parsed;
      } catch {
        // try next endpoint
      }
    }
    return {};
  }

  private async probeLocalSlots(endpointUrls: string[]): Promise<{
    slotsActive: number;
    slotsTotal: number;
    contextMax?: number;
    contextUsed?: number;
    endpoint?: string;
    expertsCached?: number | null;
  }> {
    for (const base of endpointUrls) {
      if (!base) continue;
      const clean = base.replace(/\/+$/, "").replace(/\/v1$/, "");
      try {
        const res = await fetch(`${clean}/slots`, { signal: AbortSignal.timeout(650) });
        if (res.ok) {
          const slots = (await res.json()) as Array<{
            is_processing?: boolean;
            n_ctx?: number;
            n_past?: number;
          }>;
          if (Array.isArray(slots) && slots.length > 0) {
            const active = slots.filter((s) => s.is_processing).length;
            const ctxMax = slots[0]?.n_ctx;
            const ctxUsed = slots.reduce((m, s) => Math.max(m, s.n_past || 0), 0);
            return {
              slotsActive: active,
              slotsTotal: slots.length,
              contextMax: ctxMax && ctxMax > 0 ? ctxMax : undefined,
              contextUsed: ctxUsed > 0 ? ctxUsed : undefined,
              endpoint: clean,
            };
          }
        }
      } catch {}
    }
    return { slotsActive: this.phase === "generating" || this.phase === "reading" ? 1 : 0, slotsTotal: 1 };
  }

  async snapshot(opts?: {
    localEndpoints?: string[];
    strataEndpoint?: string;
    defaultModel?: string;
    defaultProvider?: string;
    defaultContextMax?: number;
  }): Promise<LiveTelemetrySnapshot> {
    const [hardware, slotInfo, strataMetrics] = await Promise.all([
      collectHardwareSnapshot(),
      this.probeLocalSlots(opts?.localEndpoints ?? ["http://127.0.0.1:8080"]),
      this.probeStrataMetrics(opts?.strataEndpoint),
    ]);

    if (strataMetrics.vramUsedBytes && strataMetrics.vramUsedBytes > 0) {
      hardware.vramUsedBytes = strataMetrics.vramUsedBytes;
    }
    if (strataMetrics.vramTotalBytes && strataMetrics.vramTotalBytes > 0) {
      hardware.vramTotalBytes = strataMetrics.vramTotalBytes;
    }
    if (typeof strataMetrics.gpuLoadPct === "number") {
      hardware.gpuLoadPct = strataMetrics.gpuLoadPct;
    }
    if (typeof strataMetrics.diskReadMBps === "number" && strataMetrics.diskReadMBps > 0) {
      hardware.diskReadMBps = strataMetrics.diskReadMBps;
    }
    if (typeof strataMetrics.diskWriteMBps === "number" && strataMetrics.diskWriteMBps > 0) {
      hardware.diskWriteMBps = strataMetrics.diskWriteMBps;
    }

    const ctxMax = strataMetrics.contextMax ?? slotInfo.contextMax ?? opts?.defaultContextMax ?? this.contextMax ?? 8192;
    const ctxUsed = strataMetrics.contextUsed ?? slotInfo.contextUsed ?? this.contextUsed;
    const contextFillPct = ctxMax > 0 ? Math.min(100, Math.round((ctxUsed / ctxMax) * 100)) : 0;

    const progressPct =
      this.phase === "generating" && this.currentTargetTokens > 0
        ? Math.min(99, Math.round((this.currentOutputTokens / this.currentTargetTokens) * 100))
        : this.phase === "reading"
          ? 12
          : 0;

    const reportedSpeed = this.speedTokPerSec > 0 ? this.speedTokPerSec : (strataMetrics.tokPerSec ?? 0);
    const liveSpeed = this.phase === "generating" ? reportedSpeed : 0;
    this.pushHist(this.history.speed, liveSpeed > 0 ? liveSpeed : reportedSpeed);
    this.pushHist(this.history.gpu, hardware.gpuLoadPct ?? (this.phase === "generating" ? 65 : 8));
    this.pushHist(this.history.cpu, hardware.cpuPct);
    this.pushHist(this.history.disk, hardware.diskReadMBps + hardware.diskWriteMBps);
    this.pushHist(this.history.ram, hardware.ramUsedPct);
    this.pushHist(this.history.bandwidth, hardware.bandwidthMBps ?? (this.phase === "generating" ? Math.round(liveSpeed * 32) : 0));

    return {
      ts: Date.now(),
      phase: this.phase,
      statusText: this.statusText,
      activeModel: this.activeModel || strataMetrics.activeModel || opts?.defaultModel || "No active model",
      activeProvider: this.activeProvider || opts?.defaultProvider || "local",
      endpoint: opts?.strataEndpoint || slotInfo.endpoint || this.endpoint,
      contextUsed: ctxUsed,
      contextMax: ctxMax,
      contextFillPct,
      currentPromptTokens: this.currentPromptTokens,
      currentOutputTokens: this.currentOutputTokens,
      currentTargetTokens: this.currentTargetTokens,
      progressPct,
      speedTokPerSec: reportedSpeed,
      expertsCached: strataMetrics.expertsCached ?? slotInfo.expertsCached ?? null,
      expertsCachedGb: strataMetrics.expertsCachedGb ?? null,
      slotsActive: strataMetrics.slotsActive ?? slotInfo.slotsActive,
      slotsTotal: strataMetrics.slotsTotal ?? slotInfo.slotsTotal,
      hardware,
      history: {
        speed: [...this.history.speed],
        gpu: [...this.history.gpu],
        cpu: [...this.history.cpu],
        disk: [...this.history.disk],
        ram: [...this.history.ram],
        bandwidth: [...this.history.bandwidth],
      },
      recentRequests: [...this.recentRequests],
    };
  }
}
