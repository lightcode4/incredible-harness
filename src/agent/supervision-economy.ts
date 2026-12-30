import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Supervision Economy primitives (from docs/SPECS/LU-BEHAVIOURAL-SPEC.md §6.4):
 * 1. Bundled engine config with per-launch LLAMA_API_KEY + disk KV-slot reuse + idle unload
 * 2. Calibrated VRAM store (engine-memory.json) with unload-before-render handoff
 * 3. Resumable pinned download state (HTTP Range + SHA-256 verification)
 * 4. Token-gated sidecar launch env that binds loopback and dies with parent stdin
 */

export interface SupervisedEngineConfig {
  port: number;
  embeddingsPort: number;
  apiKey: string;
  kvSlotDir: string;
  slots: number;
  nCtx: number;
  idleUnloadMinutes: number;
  maxAutoRestarts: number;
  args: string[];
}

export function buildSupervisedEngineConfig(opts: {
  dataDir: string;
  modelPath: string;
  mmprojPath?: string;
  port?: number;
  embeddingsPort?: number;
  slots?: number;
  nCtx?: number;
  idleUnloadMinutes?: number;
}): SupervisedEngineConfig {
  const port = opts.port ?? 8127;
  const embeddingsPort = opts.embeddingsPort ?? 8128;
  const slots = opts.slots ?? 4;
  const nCtx = opts.nCtx ?? 32768;
  const idleUnloadMinutes = opts.idleUnloadMinutes ?? 30;
  const apiKey = `lc_eng_${randomBytes(20).toString("hex")}`;
  const kvSlotDir = path.join(opts.dataDir, "kv-slots");
  const args = [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--model", opts.modelPath,
    "--ctx-size", String(nCtx),
    "--parallel", String(slots),
    "--slot-save-path", kvSlotDir,
    "--api-key", apiKey,
  ];
  if (opts.mmprojPath) {
    args.push("--mmproj", opts.mmprojPath);
  }
  return {
    port,
    embeddingsPort,
    apiKey,
    kvSlotDir,
    slots,
    nCtx,
    idleUnloadMinutes,
    maxAutoRestarts: 1,
    args,
  };
}

export interface VramCalibrationData {
  machineOverheadMb: number;
  models: Record<string, { measuredMb: number; updatedAt: number }>;
}

export class VramCalibrationStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "engine-memory.json");
  }

  async load(): Promise<VramCalibrationData> {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<VramCalibrationData>;
        return {
          machineOverheadMb: typeof parsed.machineOverheadMb === "number" ? parsed.machineOverheadMb : 1200,
          models: parsed.models && typeof parsed.models === "object" ? parsed.models : {},
        };
      }
    } catch {}
    return { machineOverheadMb: 1200, models: {} };
  }

  async recordModel(modelId: string, measuredMb: number): Promise<VramCalibrationData> {
    const data = await this.load();
    data.models[modelId] = { measuredMb: Math.max(0, Math.round(measuredMb)), updatedAt: Date.now() };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
    return data;
  }

  shouldUnloadBeforeRender(availableMb: number, renderNeedMb: number, loadedModelMb: number): boolean {
    return availableMb < renderNeedMb && availableMb + loadedModelMb >= renderNeedMb;
  }
}

export interface PinnedDownloadSpec {
  id: string;
  url: string;
  destPath: string;
  expectedSha256?: string;
  existingBytes?: number;
}

export function buildResumableHeaders(existingBytes = 0): Record<string, string> {
  return existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {};
}

export function verifyBufferSha256(buf: Uint8Array, expectedSha256: string): boolean {
  const actual = createHash("sha256").update(buf).digest("hex").toLowerCase();
  return actual === expectedSha256.trim().toLowerCase();
}

export interface SidecarLaunchEnv {
  bindHost: "127.0.0.1";
  token: string;
  exitOnStdinClose: boolean;
  env: Record<string, string>;
}

export function buildSidecarLaunchEnv(serviceName: string): SidecarLaunchEnv {
  const token = `lc_sc_${randomBytes(20).toString("hex")}`;
  return {
    bindHost: "127.0.0.1",
    token,
    exitOnStdinClose: true,
    env: {
      LC_SIDECAR_NAME: serviceName,
      LC_SIDECAR_HOST: "127.0.0.1",
      LC_SIDECAR_TOKEN: token,
      LC_EXIT_ON_STDIN_CLOSE: "1",
    },
  };
}
