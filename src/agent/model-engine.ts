import { execFile } from "node:child_process";
import { readFile, writeFile, readdir, appendFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import path from "node:path";

const execFileAsync = promisify(execFile);

import { GpuVramPlanning, createGpuVramPlanning, type GpuVramPlanningConfig } from "./gpu-vram-planning.ts";

/**
 * Multi-engine model management with GPU/VRAM planning
 * Supports: llama-cpp, ollama, vllm, mistral, lmstudio, koboldcpp, localai, sglang, aphrodite, text-generation-webui
 * Features: Auto-detect GPU, VRAM-aware model loading, hot-swapping, parallel execution, model tier filtering
 */

export type ModelEngineMode = "auto" | "llama-cpp" | "ollama" | "vllm" | "mistral" | "custom" | "lmstudio" | "koboldcpp" | "localai" | "sglang" | "aphrodite" | "text-generation-webui";

export interface GPUInfo {
  count: number;
  totalMemoryMB: number;
  freeMemoryMB: number;
  deviceType: "cuda" | "metal" | "rocm" | "cpu";
  tier: "lightweight" | "mid-range" | "high-end";
}

export interface ModelTier {
  name: string;
  minVramGb: number;
  maxVramGb?: number;
  description: string;
}

export interface VRAMPlan {
  modelId: string;
  modelPath: string;
  quantization: "q4_0" | "q4_k_m" | "q5_k_m" | "q8_0" | "f16";
  gpuIndex: number;
  memoryMB: number;
  kvCacheMB: number;
}

export interface ModelConfig {
  id: string;
  name: string;
  path: string;
  quantization: string;
  engine: ModelEngineMode;
  gpuIndex?: number;
  memoryMB?: number;
  contextLength?: number;
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  family?: "text" | "image" | "video" | "multimodal";
  tier?: "lightweight" | "mid-range" | "high-end";
  supportsVision?: boolean;
  supportsThinking?: boolean;
}

export interface ModelEngine {
  detectGPU(): Promise<GPUInfo>;
  listModels(): Promise<ModelConfig[]>;
  listModelsByTier(tier: "lightweight" | "mid-range" | "high-end"): Promise<ModelConfig[]>;
  loadModel(modelId: string): Promise<void>;
  unloadModel(modelId: string): Promise<void>;
  getActiveModel(): Promise<string | null>;
  planVRAM(models: ModelConfig[]): Promise<VRAMPlan[]>;
  execute(models: ModelConfig[]): Promise<void>;
  switchModel(modelId: string): Promise<void>;
  getUsage(): Promise<{ totalTokens: number; totalCostUsd: number }>;
  hotSwapModel(currentModelId: string, newModelId: string): Promise<void>;
  getLiveMemoryUsage(): Promise<{ vramUsedMB: number; vramFreeMB: number; ramUsedMB: number; ramFreeMB: number }>;
  detectBackends(): Promise<Record<string, boolean>>;
  getSupportedFamilies(): Promise<Set<string>>;
}

export class ModelEngine {
  private gpuInfo: GPUInfo | null = null;
  private activeModel: string | null = null;
  private models: Map<string, ModelConfig> = new Map();
  private modelProcesses: Map<string, string> = new Map();
  private modelUsage: Map<string, { tokens: number; costUsd: number }> = new Map();
  private gpuVramPlanning: GpuVramPlanning | null = null;

  constructor() {
    this.gpuVramPlanning = createGpuVramPlanning();
  }

  async detectGPU(): Promise<GPUInfo> {
    if (this.gpuInfo) return this.gpuInfo;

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

      this.gpuInfo = {
        count,
        totalMemoryMB: Math.floor(totalMB),
        freeMemoryMB: Math.floor(freeMB),
        deviceType: "cuda",
        tier: freeMB > 16384 ? "high-end" : freeMB > 10240 ? "mid-range" : "lightweight",
      };
    } catch {
      try {
        const sysctl = await execFileAsync("sysctl", ["-n", "kern.osversion"]);
        if (sysctl.stdout.includes("macOS")) {
          this.gpuInfo = {
            count: 1,
            totalMemoryMB: 8192,
            freeMemoryMB: 4096,
            deviceType: "metal",
            tier: "mid-range",
          };
        } else {
          this.gpuInfo = {
            count: 0,
            totalMemoryMB: 0,
            freeMemoryMB: 0,
            deviceType: "cpu",
            tier: "lightweight",
          };
        }
      } catch {
        this.gpuInfo = {
          count: 0,
          totalMemoryMB: 0,
          freeMemoryMB: 0,
          deviceType: "cpu",
          tier: "lightweight",
        };
      }
    }

    return this.gpuInfo;
  }

  async listModels(): Promise<ModelConfig[]> {
    const modelsDir = path.join(process.cwd(), ".harness", "models");
    const files = await readdir(modelsDir).catch(() => []);
    const configs: ModelConfig[] = [];

    for (const file of files) {
      const configPath = path.join(modelsDir, file, "config.json");
      try {
        const config = JSON.parse(await readFile(configPath, "utf-8"));
        configs.push({
          id: file,
          name: config.name || file,
          path: path.join(modelsDir, file),
          quantization: config.quantization || "q4_0",
          engine: config.engine || "auto",
          gpuIndex: config.gpuIndex,
          memoryMB: config.memoryMB,
          contextLength: config.contextLength,
          temperature: config.temperature,
          maxTokens: config.maxTokens,
          systemPrompt: config.systemPrompt,
          family: config.family || "text",
          tier: config.tier || "lightweight",
          supportsVision: config.supportsVision || false,
          supportsThinking: config.supportsThinking || false,
        });
      } catch {
        // Skip invalid configs
      }
    }

    return configs;
  }

  async listModelsByTier(tier: "lightweight" | "mid-range" | "high-end"): Promise<ModelConfig[]> {
    const allModels = await this.listModels();
    return allModels.filter(m => m.tier === tier);
  }

  async loadModel(modelId: string): Promise<void> {
    const model = this.models.get(modelId);
    if (!model) throw new Error(`Model ${modelId} not found`);

    if (this.activeModel) {
      await this.unloadModel(this.activeModel);
    }

    this.activeModel = modelId;

    const engine = model.engine;
    if (engine === "llama-cpp") {
      await execFileAsync("llama-server", ["-m", model.path, "-c", String(model.contextLength || 4096)]);
      this.modelProcesses.set(modelId, "llama-server");
    } else if (engine === "ollama") {
      await execFileAsync("ollama", ["run", model.name, model.path]);
      this.modelProcesses.set(modelId, "ollama");
    } else if (engine === "vllm") {
      await execFileAsync("vllm", ["serve", model.path]);
      this.modelProcesses.set(modelId, "vllm");
    } else if (engine === "mistral") {
      await execFileAsync("mistral", ["serve", model.path]);
      this.modelProcesses.set(modelId, "mistral");
    } else if (engine === "lmstudio") {
      await execFileAsync("lmstudio", ["serve", model.path]);
      this.modelProcesses.set(modelId, "lmstudio");
    } else if (engine === "koboldcpp") {
      await execFileAsync("koboldcpp", ["serve", model.path]);
      this.modelProcesses.set(modelId, "koboldcpp");
    } else if (engine === "localai") {
      await execFileAsync("localai", ["serve", model.path]);
      this.modelProcesses.set(modelId, "localai");
    } else if (engine === "sglang") {
      await execFileAsync("sglang", ["serve", model.path]);
      this.modelProcesses.set(modelId, "sglang");
    } else if (engine === "aphrodite") {
      await execFileAsync("aphrodite", ["serve", model.path]);
      this.modelProcesses.set(modelId, "aphrodite");
    } else if (engine === "text-generation-webui") {
      await execFileAsync("text-generation-webui", ["serve", model.path]);
      this.modelProcesses.set(modelId, "text-generation-webui");
    } else {
      await this.autoLoadModel(model);
    }
  }

  async unloadModel(modelId: string): Promise<void> {
    if (this.activeModel === modelId) {
      this.activeModel = null;
      const processName = this.modelProcesses.get(modelId);
      if (processName === "llama-server") {
        await execFileAsync("pkill", ["llama-server"]);
      } else if (processName === "ollama") {
        await execFileAsync("pkill", ["ollama"]);
      } else if (processName === "vllm") {
        await execFileAsync("pkill", ["vllm"]);
      } else if (processName === "mistral") {
        await execFileAsync("pkill", ["mistral"]);
      } else if (processName === "lmstudio") {
        await execFileAsync("pkill", ["lmstudio"]);
      } else if (processName === "koboldcpp") {
        await execFileAsync("pkill", ["koboldcpp"]);
      } else if (processName === "localai") {
        await execFileAsync("pkill", ["localai"]);
      } else if (processName === "sglang") {
        await execFileAsync("pkill", ["sglang"]);
      } else if (processName === "aphrodite") {
        await execFileAsync("pkill", ["aphrodite"]);
      } else if (processName === "text-generation-webui") {
        await execFileAsync("pkill", ["text-generation-webui"]);
      }
      this.modelProcesses.delete(modelId);
    }
  }

  async getActiveModel(): Promise<string | null> {
    return this.activeModel;
  }

  async checkpoint(): Promise<string> {
    const checkpointDir = path.join(process.cwd(), ".harness", "checkpoints");
    await mkdir(checkpointDir, { recursive: true }).catch(() => {});

    const checkpointId = `checkpoint_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const checkpointPath = path.join(checkpointDir, `${checkpointId}.json`);

    const checkpointData: Record<string, ModelConfig> = {};
    for (const [id, model] of this.models) {
      checkpointData[id] = { ...model };
    }

    await writeFile(checkpointPath, JSON.stringify(checkpointData, null, 2));
    return checkpointId;
  }

  async restoreCheckpoint(checkpointId: string): Promise<void> {
    const checkpointDir = path.join(process.cwd(), ".harness", "checkpoints");
    const checkpointPath = path.join(checkpointDir, `${checkpointId}.json`);

    if (!existsSync(checkpointPath)) {
      throw new Error(`Checkpoint not found: ${checkpointId}`);
    }

    const checkpointData = JSON.parse(await readFile(checkpointPath, "utf-8"));
    this.models.clear();
    for (const [id, model] of Object.entries(checkpointData)) {
      this.models.set(id, model as ModelConfig);
    }
    this.activeModel = Object.keys(checkpointData)[0] || null;
  }

  async planVRAM(models: ModelConfig[]): Promise<VRAMPlan[]> {
    const gpu = await this.detectGPU();
    const plans: VRAMPlan[] = [];

    for (const model of models) {
      const quantizations: Record<string, { memoryMB: number; kvCacheMB: number }> = {
        "q4_0": { memoryMB: 4096, kvCacheMB: 2048 },
        "q4_k_m": { memoryMB: 4500, kvCacheMB: 2048 },
        "q5_k_m": { memoryMB: 5000, kvCacheMB: 2048 },
        "q8_0": { memoryMB: 6000, kvCacheMB: 2048 },
        "f16": { memoryMB: 8000, kvCacheMB: 2048 },
      };

      const quant = model.quantization || "q4_0";
      const baseMemory = quantizations[quant]?.memoryMB || 4096;
      const kvCache = quantizations[quant]?.kvCacheMB || 2048;

      plans.push({
        modelId: model.id,
        modelPath: model.path,
        quantization: quant,
        gpuIndex: model.gpuIndex ?? 0,
        memoryMB: baseMemory,
        kvCacheMB: kvCache,
      });
    }

    // Use GpuVramPlanning for optimized VRAM planning
    if (this.gpuVramPlanning) {
      return this.gpuVramPlanning.planVRAM(models.map(m => ({
        id: m.id,
        path: m.path,
        quantization: m.quantization || this.gpuVramPlanning.defaultQuantization,
        memoryMB: m.memoryMB,
      })));
    }

    return plans;
  }

  async execute(models: ModelConfig[]): Promise<void> {
    const plans = await this.planVRAM(models);
    const gpu = await this.detectGPU();

    plans.sort((a, b) => (a.gpuIndex ?? 0) - (b.gpuIndex ?? 0));

    for (const plan of plans) {
      const model = this.models.get(plan.modelId);
      if (model) {
        model.gpuIndex = plan.gpuIndex;
        await this.loadModel(plan.modelId);
      }
    }
  }

  async switchModel(modelId: string): Promise<void> {
    await this.unloadModel(this.activeModel || "");
    await this.loadModel(modelId);
  }

  async getUsage(): Promise<{ totalTokens: number; totalCostUsd: number }> {
    let totalTokens = 0;
    let totalCostUsd = 0;

    for (const [id, usage] of this.modelUsage) {
      totalTokens += usage.tokens;
      totalCostUsd += usage.costUsd;
    }

    return { totalTokens, totalCostUsd };
  }

  async hotSwapModel(currentModelId: string, newModelId: string): Promise<void> {
    if (currentModelId) {
      await this.unloadModel(currentModelId);
    }

    const newModel = this.models.get(newModelId);
    if (newModel) {
      this.activeModel = newModelId;
      await this.loadModel(newModelId);
    }
  }

  async getLiveMemoryUsage(): Promise<{ vramUsedMB: number; vramFreeMB: number; ramUsedMB: number; ramFreeMB: number }> {
    const gpu = await this.detectGPU();
    const vramUsedMB = gpu.totalMemoryMB - gpu.freeMemoryMB;

    try {
      const result = await execFileAsync("free", ["-m"]);
      const lines = result.stdout.trim().split("\n");
      const ramParts = lines[1]?.split(/\s+/) || [];
      const ramUsedMB = Number(ramParts[1]) || 0;
      const ramFreeMB = Number(ramParts[3]) || 0;
      return { vramUsedMB, vramFreeMB: gpu.freeMemoryMB, ramUsedMB, ramFreeMB };
    } catch {
      return { vramUsedMB, vramFreeMB: gpu.freeMemoryMB, ramUsedMB: 0, ramFreeMB: 0 };
    }
  }

  async detectBackends(): Promise<Record<string, boolean>> {
    const backends: Record<string, boolean> = {};

    try { await execFileAsync("llama-server", ["--version"]); backends.llamaCpp = true; } catch {}
    try { await execFileAsync("ollama", ["list"]); backends.ollama = true; } catch {}
    try { await execFileAsync("lmstudio", ["--version"]); backends.lmstudio = true; } catch {}
    try { await execFileAsync("vllm", ["--version"]); backends.vllm = true; } catch {}
    try { await execFileAsync("mistral", ["--version"]); backends.mistral = true; } catch {}
    try { await execFileAsync("koboldcpp", ["--version"]); backends.koboldcpp = true; } catch {}
    try { await execFileAsync("localai", ["--version"]); backends.localai = true; } catch {}
    try { await execFileAsync("sglang", ["--version"]); backends.sglang = true; } catch {}
    try { await execFileAsync("aphrodite", ["--version"]); backends.aphrodite = true; } catch {}
    try { await execFileAsync("text-generation-webui", ["--version"]); backends.textGenerationWebui = true; } catch {}

    return backends;
  }

  async getSupportedFamilies(): Promise<Set<string>> {
    const models = await this.listModels();
    const families = new Set(models.map(m => m.family || "text"));
    return families;
  }

  private async autoLoadModel(model: ModelConfig): Promise<void> {
    try {
      await execFileAsync("llama-server", ["--version"]);
      await this.loadModel(model.id);
    } catch {
      try {
        await execFileAsync("ollama", ["list"]);
        await this.loadModel(model.id);
      } catch {
        await execFileAsync("python", ["-m", model.path]);
      }
    }
  }

  recordUsage(modelId: string, tokens: number, costUsd: number): void {
    if (!this.modelUsage.has(modelId)) {
      this.modelUsage.set(modelId, { tokens: 0, costUsd: 0 });
    }
    const usage = this.modelUsage.get(modelId)!;
    usage.tokens += tokens;
    usage.costUsd += costUsd;
  }
}

export function createModelEngine(): ModelEngine {
  return new ModelEngine();
}
