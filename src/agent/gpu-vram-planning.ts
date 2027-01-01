import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

/**
 * GPU/VRAM Planning for multi-engine model management
 * Integrates with ModelEngine for intelligent model loading/unloading based on GPU memory
 */

export interface GPUInfo {
  count: number;
  totalMemoryMB: number;
  freeMemoryMB: number;
  deviceType: "cuda" | "metal" | "rocm" | "cpu";
  tier: "lightweight" | "mid-range" | "high-end";
}

export interface VRAMPlan {
  modelId: string;
  modelPath: string;
  quantization: "q4_0" | "q4_k_m" | "q5_k_m" | "q8_0" | "f16";
  gpuIndex: number;
  memoryMB: number;
  kvCacheMB: number;
}

export interface GpuVramPlanningConfig {
  /** Path to persist GPU/VRAM state (default: `~/.harness/gpu-vram.json`) */
  storageFile?: string;
  /** Default quantization for models (default: "q4_0") */
  defaultQuantization?: "q4_0" | "q4_k_m" | "q5_k_m" | "q8_0" | "f16";
  /** KV cache size in MB (default: 2048) */
  defaultKvCacheMB?: number;
  /** Memory overhead multiplier for model loading (default: 1.2) */
  memoryOverheadMultiplier?: number;
}

export interface GpuVramPlanningState {
  gpuInfo: GPUInfo | null;
  activeModels: Map<string, VRAMPlan>;
  totalVramUsedMB: number;
  lastCheckpointAt: number;
}

export class GpuVramPlanning {
  private storageFile: string;
  private defaultQuantization: string;
  private defaultKvCacheMB: number;
  private memoryOverheadMultiplier: number;
  private state: GpuVramPlanningState | null = null;

  constructor(config: GpuVramPlanningConfig = {}) {
    this.storageFile = config.storageFile ?? path.join(os.homedir(), ".harness", "gpu-vram.json");
    this.defaultQuantization = config.defaultQuantization ?? "q4_0";
    this.defaultKvCacheMB = config.defaultKvCacheMB ?? 2048;
    this.memoryOverheadMultiplier = config.memoryOverheadMultiplier ?? 1.2;
  }

  async detectGPU(): Promise<GPUInfo> {
    if (this.state?.gpuInfo) return this.state.gpuInfo;

    try {
      const result = await execFileAsync("nvidia-smi", ["--query-gpu=index,name,memory.total,memory.free,driver_version", "--format=csv,noheader"]);
      const lines = result.stdout.trim().split("\n");
      const count = lines.length;
      const totalMB = lines.reduce((sum, line) => {
        const parts = line.split(",");
        return sum + Number(parts[2]);
      }, 0);
      const freeMB = lines.reduce((sum, line) => {
        const parts = line.split(",");
        return sum + Number(parts[3]);
      }, 0);

      this.state = {
        gpuInfo: {
          count,
          totalMemoryMB: Math.floor(totalMB),
          freeMemoryMB: Math.floor(freeMB),
          deviceType: "cuda",
          tier: freeMB > 16384 ? "high-end" : freeMB > 10240 ? "mid-range" : "lightweight",
        },
        activeModels: new Map(),
        totalVramUsedMB: 0,
        lastCheckpointAt: Date.now(),
      };
    } catch {
      try {
        const sysctl = await execFileAsync("sysctl", ["-n", "kern.osversion"]);
        if (sysctl.stdout.includes("macOS")) {
          this.state = {
            gpuInfo: {
              count: 1,
              totalMemoryMB: 8192,
              freeMemoryMB: 4096,
              deviceType: "metal",
              tier: "mid-range",
            },
            activeModels: new Map(),
            totalVramUsedMB: 0,
            lastCheckpointAt: Date.now(),
          };
        } else {
          this.state = {
            gpuInfo: {
              count: 0,
              totalMemoryMB: 0,
              freeMemoryMB: 0,
              deviceType: "cpu",
              tier: "lightweight",
            },
            activeModels: new Map(),
            totalVramUsedMB: 0,
            lastCheckpointAt: Date.now(),
          };
        }
      } catch {
        this.state = {
          gpuInfo: {
            count: 0,
            totalMemoryMB: 0,
            freeMemoryMB: 0,
            deviceType: "cpu",
            tier: "lightweight",
          },
          activeModels: new Map(),
          totalVramUsedMB: 0,
          lastCheckpointAt: Date.now(),
        };
      }
    }

    return this.state.gpuInfo!;
  }

  async planVRAM(models: Array<{ id: string; path: string; quantization?: string; memoryMB?: number }>): Promise<VRAMPlan[]> {
    const gpu = await this.detectGPU();
    const plans: VRAMPlan[] = [];

    for (const model of models) {
      const quantization = model.quantization ?? this.defaultQuantization;
      const memoryMB = model.memoryMB ?? this.estimateModelMemory(model.path, quantization);
      const kvCacheMB = model.memoryMB ? Math.floor(memoryMB * 0.1) : this.defaultKvCacheMB;

      plans.push({
        modelId: model.id,
        modelPath: model.path,
        quantization,
        gpuIndex: 0,
        memoryMB: Math.floor(memoryMB * this.memoryOverheadMultiplier),
        kvCacheMB,
      });
    }

    return plans;
  }

  private estimateModelMemory(modelPath: string, quantization: string): number {
    // Estimate model memory based on file size and quantization
    try {
      const stats = require("fs").statSync(modelPath);
      const fileSizeMB = stats.size / (1024 * 1024);
      
      const quantSize: Record<string, number> = {
        "q4_0": 0.4,
        "q4_k_m": 0.45,
        "q5_k_m": 0.5,
        "q8_0": 0.8,
        "f16": 1.0,
      };
      
      const sizeMultiplier = quantSize[quantization] ?? 0.4;
      return fileSizeMB * sizeMultiplier;
    } catch {
      // Fallback: estimate based on common model sizes
      const quantSize: Record<string, number> = {
        "q4_0": 0.4,
        "q4_k_m": 0.45,
        "q5_k_m": 0.5,
        "q8_0": 0.8,
        "f16": 1.0,
      };
      return 4 * (quantSize[quantization] ?? 0.4) * 1024; // Default 4GB base
    }
  }

  async loadModel(modelId: string, modelPath: string, quantization?: string): Promise<VRAMPlan | null> {
    const gpu = await this.detectGPU();
    const memoryMB = quantization ? this.estimateModelMemory(modelPath, quantization) : 4096;
    const kvCacheMB = this.defaultKvCacheMB;
    const memoryMBWithOverhead = Math.floor(memoryMB * this.memoryOverheadMultiplier);

    if (gpu.freeMemoryMB < memoryMBWithOverhead) {
      // Unload least recently used model first
      await this.unloadModelLeastRecentlyUsed();
    }

    const plan: VRAMPlan = {
      modelId,
      modelPath,
      quantization: quantization ?? this.defaultQuantization,
      gpuIndex: 0,
      memoryMB: memoryMBWithOverhead,
      kvCacheMB,
    };

    this.state!.activeModels.set(modelId, plan);
    this.state!.totalVramUsedMB += memoryMBWithOverhead;

    await this.persistState();
    return plan;
  }

  async unloadModel(modelId: string): Promise<void> {
    const plan = this.state!.activeModels.get(modelId);
    if (!plan) return;

    this.state!.activeModels.delete(modelId);
    this.state!.totalVramUsedMB -= plan.memoryMB;

    await this.persistState();
  }

  async unloadModelLeastRecentlyUsed(): Promise<void> {
    if (this.state!.activeModels.size === 0) return;

    // For now, unload the first model (can be enhanced with LRU tracking)
    const firstModelId = Array.from(this.state!.activeModels.keys())[0];
    await this.unloadModel(firstModelId);
  }

  async getActiveModels(): Promise<VRAMPlan[]> {
    return Array.from(this.state!.activeModels.values());
  }

  async getTotalVRAMUsed(): Promise<number> {
    return this.state!.totalVramUsedMB;
  }

  async getAvailableVRAM(): Promise<number> {
    const gpu = await this.detectGPU();
    return gpu.freeMemoryMB - this.state!.totalVramUsedMB;
  }

  async persistState(): Promise<void> {
    const stateDir = path.dirname(this.storageFile);
    await mkdir(stateDir, { recursive: true }).catch(() => {});
    await writeFile(this.storageFile, JSON.stringify(this.state, null, 2));
  }

  async loadState(): Promise<void> {
    try {
      const data = await readFile(this.storageFile, "utf-8");
      const loadedState = JSON.parse(data) as GpuVramPlanningState;
      this.state = loadedState;
    } catch {
      // State doesn't exist yet, will be created on first use
    }
  }

  async checkpoint(): Promise<void> {
    await this.persistState();
  }

  async restoreFromCheckpoint(): Promise<void> {
    await this.loadState();
  }
}

export function createGpuVramPlanning(config?: GpuVramPlanningConfig): GpuVramPlanning {
  return new GpuVramPlanning(config);
}