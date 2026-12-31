import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile, readdir, stat, rm } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export type ModelEngineMode = "auto" | "llama-cpp" | "ollama" | "vllm" | "mistral" | "custom";

export interface GPUInfo {
  count: number;
  totalMemoryMB: number;
  freeMemoryMB: number;
  deviceType: "cuda" | "metal" | "rocm" | "cpu";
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
}

export interface ModelEngine {
  detectGPU(): Promise<GPUInfo>;
  listModels(): Promise<ModelConfig[]>;
  loadModel(modelId: string): Promise<void>;
  unloadModel(modelId: string): Promise<void>;
  getActiveModel(): Promise<string | null>;
  planVRAM(models: ModelConfig[]): Promise<VRAMPlan[]>;
  execute(models: ModelConfig[]): Promise<void>;
  switchModel(modelId: string): Promise<void>;
  getUsage(): Promise<{ totalTokens: number; totalCostUsd: number }>;
}

export class ModelEngine {
  private gpuInfo: GPUInfo | null = null;
  private activeModel: string | null = null;
  private models: Map<string, ModelConfig> = new Map();
  private modelProcesses: Map<string, string> = new Map(); // modelId -> process name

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
      };
    } catch {
      this.gpuInfo = {
        count: 0,
        totalMemoryMB: 0,
        freeMemoryMB: 0,
        deviceType: "cpu",
      };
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
        });
      } catch {
        // Skip invalid configs
      }
    }

    return configs;
  }

  async loadModel(modelId: string): Promise<void> {
    const model = this.models.get(modelId);
    if (!model) throw new Error(`Model ${modelId} not found`);

    // Unload current model first
    if (this.activeModel) {
      await this.unloadModel(this.activeModel);
    }

    this.activeModel = modelId;

    // Execute model based on engine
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
    }
    // Auto mode: detect and use appropriate engine
    else {
      await this.autoLoadModel(model);
    }
  }

  async unloadModel(modelId: string): Promise<void> {
    if (this.activeModel === modelId) {
      this.activeModel = null;
      // Kill process based on engine
      const processName = this.modelProcesses.get(modelId);
      if (processName === "llama-server") {
        await execFileAsync("pkill", ["llama-server"]);
      } else if (processName === "ollama") {
        await execFileAsync("pkill", ["ollama"]);
      } else if (processName === "vllm") {
        await execFileAsync("pkill", ["vllm"]);
      } else if (processName === "mistral") {
        await execFileAsync("pkill", ["mistral"]);
      }
      this.modelProcesses.delete(modelId);
    }
  }

  async getActiveModel(): Promise<string | null> {
    return this.activeModel;
  }

  async planVRAM(models: ModelConfig[]): Promise<VRAMPlan[]> {
    const gpu = await this.detectGPU();
    const plans: VRAMPlan[] = [];

    for (const model of models) {
      // Estimate model size (rough approximation based on quantization)
      const quantSizeMB = {
        "q4_0": 4,
        "q4_k_m": 4.5,
        "q5_k_m": 5,
        "q8_0": 8,
        "f16": 16,
      }[model.quantization] || 4;

      const baseSizeMB = Math.floor(quantSizeMB * (model.id.length / 10));
      const kvCacheMB = Math.floor((model.contextLength || 4096) * 2);

      plans.push({
        modelId: model.id,
        modelPath: model.path,
        quantization: model.quantization,
        gpuIndex: model.gpuIndex ?? 0,
        memoryMB: baseSizeMB,
        kvCacheMB,
      });
    }

    return plans;
  }

  async execute(models: ModelConfig[]): Promise<void> {
    const plans = await this.planVRAM(models);
    const gpu = await this.detectGPU();

    // Sort by GPU index
    plans.sort((a, b) => (a.gpuIndex ?? 0) - (b.gpuIndex ?? 0));

    // Load models on appropriate GPUs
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
    // Placeholder for usage tracking
    return { totalTokens: 0, totalCostUsd: 0 };
  }

  private async autoLoadModel(model: ModelConfig): Promise<void> {
    // Auto-detect best engine based on available tools
    try {
      await execFileAsync("llama-server", ["--version"]);
      await this.loadModel(model.id);
    } catch {
      try {
        await execFileAsync("ollama", ["list"]);
        await this.loadModel(model.id);
      } catch {
        // Fall back to direct execution
        await execFileAsync("python", ["-m", model.path]);
      }
    }
  }
}

export function createModelEngine(): ModelEngine {
  return new ModelEngine();
}
