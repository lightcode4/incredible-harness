import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Local image generation for Create Studio: ComfyUI first, then mflux on Apple Silicon.
 *
 * Environment overrides (also what lets the tests use stand-ins for the real engines):
 *   COMFYUI_URL            ComfyUI base URL (default http://127.0.0.1:8188)
 *   COMFYUI_CHECKPOINT     checkpoint file name (default: the first one ComfyUI lists)
 *   LIGHTCODE_MFLUX_BIN    mflux-generate executable (default: the mlx-env venv, macOS only)
 *   LIGHTCODE_MFLUX_MODEL  mflux model name (default schnell, which suits 4 steps)
 */

export interface LoraItem {
  name: string;
  path: string;
  strength: number;
}

export interface GenerateRequest {
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  steps?: number;
  /** Sampling identity. Without these the engine picks its own and nobody can
   *  reproduce the image — which is exactly what FR-G03 says a phone picture must
   *  keep. */
  seed?: number;
  cfg?: number;
}

/** What this request will actually be sampled with, engine-independent. */
export function resolveGenerationParams(req: GenerateRequest): {
  seed: number;
  steps: number;
  cfg: number;
  width: number;
  height: number;
} {
  const seed = Number.isFinite(Number(req.seed)) && Number(req.seed) >= 0
    ? Math.floor(Number(req.seed))
    : Math.floor(Math.random() * 2 ** 48);
  return {
    seed,
    steps: Math.max(1, Math.min(50, Number(req.steps) || 20)),
    cfg: Number.isFinite(Number(req.cfg)) ? Math.min(30, Math.max(1, Number(req.cfg))) : 7,
    width: clampDimension(req.width, 512),
    height: clampDimension(req.height, 512),
  };
}

export interface MediaReply {
  status: number;
  body: Record<string, unknown>;
}

export interface MediaJob {
  id: string;
  kind: "media-generate";
  status: "running" | "done" | "failed" | "cancelled";
  cmd: string;
  log: string;
  exitCode: number | null;
  startedAt: number;
  outputPath: string;
}

export const MAX_LORAS = 8;
/** Pinned: mflux has changed its command-line options between releases. */
export const MFLUX_PACKAGE = "mflux==0.25.0";

const PRESET_STYLES: Record<string, string> = {
  "Photoreal 8K": "photorealistic, natural light, fine detail, 8k",
  "Cinematic Film": "cinematic film still, dramatic lighting, shallow depth of field, film grain",
  "Anime Lineart": "anime style, clean line art, flat colors",
  "Product Studio": "studio product photograph, softbox lighting, seamless backdrop",
};

export function applyPreset(prompt: string, preset: unknown): string {
  const style = typeof preset === "string" && Object.hasOwn(PRESET_STYLES, preset) ? PRESET_STYLES[preset] : undefined;
  return style ? `${prompt}, ${style}` : prompt;
}

export function normalizeLoras(items: unknown): LoraItem[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((it): it is Record<string, unknown> => Boolean(it) && typeof it === "object")
    .map((it) => ({
      name: String(it.name || "lora"),
      path: String(it.path || ""),
      strength: Math.max(0.1, Math.min(1.5, Number(it.strength ?? 0.8) || 0.8)),
    }));
}

export function comfyBaseUrl(): string {
  return (process.env.COMFYUI_URL || "http://127.0.0.1:8188").replace(/\/+$/, "");
}

/**
 * Sanitize a requested image dimension before it reaches ComfyUI's
 * EmptyLatentImage. An unvalidated value from /api/media/generate could be
 * negative, zero, absurdly large (OOM on the local GPU), or not a multiple of
 * 8 (which the latent space requires). Clamp to a sane range and snap to /8.
 */
export function clampDimension(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const clamped = Math.max(64, Math.min(2048, Math.round(n)));
  return Math.round(clamped / 8) * 8;
}

/* ── ComfyUI ─────────────────────────────────────────────────────────── */

/** ComfyUI describes a dropdown as [[...names], {}] or, in newer versions, ["COMBO", { options }]. */
function comboOptions(info: unknown, node: string, input: string): string[] {
  const def = (info as any)?.[node]?.input?.required?.[input];
  const options = Array.isArray(def?.[0]) ? def[0] : def?.[1]?.options;
  return Array.isArray(options) ? options.filter((o): o is string => typeof o === "string") : [];
}

export function buildComfyGraph(
  req: GenerateRequest,
  checkpoint: string,
  loras: Array<{ comfyName: string; strength: number }>,
): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const size = /xl|sd3|flux/i.test(checkpoint) ? 1024 : 512;
  const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {
    ckpt: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
  };
  let model: [string, number] = ["ckpt", 0];
  let clip: [string, number] = ["ckpt", 1];
  loras.forEach((l, i) => {
    const id = `lora${i + 1}`;
    graph[id] = {
      class_type: "LoraLoader",
      inputs: { model, clip, lora_name: l.comfyName, strength_model: l.strength, strength_clip: l.strength },
    };
    model = [id, 0];
    clip = [id, 1];
  });
  graph.positive = { class_type: "CLIPTextEncode", inputs: { clip, text: req.prompt } };
  graph.negative = { class_type: "CLIPTextEncode", inputs: { clip, text: String(req.negativePrompt || "") } };
  graph.latent = {
    class_type: "EmptyLatentImage",
    inputs: {
      width: clampDimension(req.width, size),
      height: clampDimension(req.height, size),
      batch_size: 1,
    },
  };
  const sampling = resolveGenerationParams(req);
  graph.sampler = {
    class_type: "KSampler",
    inputs: {
      model,
      positive: ["positive", 0],
      negative: ["negative", 0],
      latent_image: ["latent", 0],
      seed: sampling.seed,
      steps: sampling.steps,
      cfg: sampling.cfg,
      sampler_name: "euler",
      scheduler: "normal",
      denoise: 1,
    },
  };
  graph.decode = { class_type: "VAEDecode", inputs: { samples: ["sampler", 0], vae: ["ckpt", 2] } };
  graph.save = { class_type: "SaveImage", inputs: { images: ["decode", 0], filename_prefix: "lightcode4" } };
  return graph;
}

/**
 * Submit to ComfyUI. Returns null only when ComfyUI is offline: once it has answered the
 * ping, every later problem is reported, never retried on MLX, because the job may be queued.
 */
export async function generateWithComfy(
  req: GenerateRequest,
  loras: LoraItem[],
  timeouts: { ping?: number; submit?: number } = {},
): Promise<MediaReply | null> {
  const base = comfyBaseUrl();
  try {
    const ping = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(timeouts.ping ?? 1000) });
    if (!ping.ok) return null;
  } catch {
    return null;
  }

  const fail = (status: number, error: string): MediaReply => ({ status, body: { ok: false, engine: "comfyui", error } });
  const nodeInfo = async (node: string): Promise<unknown> => {
    const r = await fetch(`${base}/object_info/${node}`, { signal: AbortSignal.timeout(timeouts.submit ?? 5000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };

  let checkpoint: string | undefined;
  const used: Array<{ comfyName: string; strength: number }> = [];
  const skippedLoras: string[] = [];
  try {
    checkpoint =
      process.env.COMFYUI_CHECKPOINT ||
      comboOptions(await nodeInfo("CheckpointLoaderSimple"), "CheckpointLoaderSimple", "ckpt_name")[0];
    if (loras.length) {
      // ComfyUI loads LoRAs by name from its own models/loras folder, not by path.
      const known = comboOptions(await nodeInfo("LoraLoader"), "LoraLoader", "lora_name");
      for (const l of loras) {
        const file = path.basename(l.path || l.name);
        const comfyName = known.find((k) => k.split(/[\\/]/).pop() === file);
        if (comfyName) used.push({ comfyName, strength: l.strength });
        else skippedLoras.push(`${file} (not in ComfyUI's models/loras folder)`);
      }
    }
  } catch (err) {
    return fail(502, `ComfyUI is running but its model list could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!checkpoint) return fail(503, "ComfyUI is running but has no checkpoint. Add one to its models/checkpoints folder.");

  let submit: Response;
  try {
    submit = await fetch(`${base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: buildComfyGraph(req, checkpoint, used) }),
      signal: AbortSignal.timeout(timeouts.submit ?? 5000),
    });
  } catch {
    return fail(504, "ComfyUI did not confirm the job in time. It may still be queued, so check ComfyUI before trying again.");
  }
  const data = (await submit.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    status: submit.ok ? 200 : submit.status,
    body: { ok: submit.ok, engine: "comfyui", promptId: data.prompt_id ?? null, loraCount: used.length, skippedLoras },
  };
}

/* ── MLX (mflux-generate) ────────────────────────────────────────────── */

export function findMfluxBin(): string | null {
  const override = process.env.LIGHTCODE_MFLUX_BIN;
  if (override) return existsSync(override) ? override : null;
  if (process.platform !== "darwin") return null;
  const bin = path.join(os.homedir(), ".lightcode4", "mlx-env", "bin", "mflux-generate");
  return existsSync(bin) ? bin : null;
}

export function buildMfluxArgs(req: GenerateRequest, loras: LoraItem[], outFile: string): string[] {
  const args = [
    "--model", process.env.LIGHTCODE_MFLUX_MODEL || "schnell",
    // One argument: argparse reads a separate value such as "-minimal" as an option.
    `--prompt=${req.prompt}`,
    "--steps", String(Math.max(1, Math.min(50, Number(req.steps || 4)))),
    "--output", outFile,
  ];
  // A chosen seed has to reach the engine, or the recorded one is fiction.
  if (Number.isFinite(Number(req.seed))) args.push("--seed", String(Math.floor(Number(req.seed))));
  // Each flag once with every value: a repeated flag replaces the earlier one.
  if (loras.length) {
    args.push("--lora-paths", ...loras.map((l) => l.path), "--lora-scales", ...loras.map((l) => String(l.strength)));
  }
  return args;
}

const mediaJobs: MediaJob[] = [];
let active: { job: MediaJob; proc: ChildProcess } | null = null;

export function listMediaJobs(): MediaJob[] {
  return mediaJobs.slice(-10);
}

/** Waits for one MLX job to finish, so a lane item can report a real outcome. */
export async function waitForMediaJob(id: string, timeoutMs = 300_000): Promise<MediaJob | null> {
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  while (Date.now() < deadline) {
    const job = mediaJobs.find((j) => j.id === id);
    if (!job) return null;
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 400));
  }
  return mediaJobs.find((j) => j.id === id) ?? null;
}

/** Stop the running MLX job. Returns false when nothing is running. */
export function cancelMediaJob(): boolean {
  if (!active) return false;
  active.job.status = "cancelled";
  active.proc.kill("SIGTERM");
  return true;
}

// Covers exits that do not go through the dashboard's own shutdown.
process.once("exit", () => active?.proc.kill("SIGTERM"));

export function generateWithMflux(bin: string, workspaceDir: string, req: GenerateRequest, loras: LoraItem[]): MediaReply {
  if (active) {
    return {
      status: 409,
      body: { ok: false, engine: "mlx", error: "An image is already being generated. Wait for it or cancel it.", job: active.job },
    };
  }
  const usable: LoraItem[] = [];
  const skippedLoras: string[] = [];
  for (const l of loras) {
    if (!/\.safetensors$/i.test(l.path)) skippedLoras.push(`${l.name} (MLX needs a .safetensors file)`);
    else if (!existsSync(l.path)) skippedLoras.push(`${l.name} (file not found)`);
    else usable.push(l);
  }

  // Same folder that /api/media/gallery reads.
  const mediaDir = path.join(workspaceDir, ".harness", "media");
  mkdirSync(mediaDir, { recursive: true });
  const id = `mg_${Date.now()}_${randomUUID().slice(0, 6)}`;
  const outputPath = path.join(mediaDir, `mlx-${id.slice(3)}.png`);
  const args = buildMfluxArgs(req, usable, outputPath);
  const job: MediaJob = {
    id,
    kind: "media-generate",
    status: "running",
    cmd: [bin, ...args].join(" "),
    log: "",
    exitCode: null,
    startedAt: Date.now(),
    outputPath,
  };

  const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
  active = { job, proc };
  mediaJobs.push(job);
  if (mediaJobs.length > 20) mediaJobs.shift();

  const append = (chunk: Buffer): void => { job.log = (job.log + chunk.toString("utf8")).slice(-8000); };
  const finish = (code: number, note = ""): void => {
    if (active?.job === job) active = null;
    if (job.exitCode !== null) return;
    job.exitCode = code;
    if (note) job.log = `${job.log}\n${note}`.trim();
    if (job.status === "running") job.status = code === 0 ? "done" : "failed";
  };
  proc.stdout?.on("data", append);
  proc.stderr?.on("data", append);
  // Without this listener a launch failure would be an uncaught exception.
  proc.on("error", (err) => finish(-1, String(err)));
  // "close" rather than "exit", so the log is complete when the status changes.
  proc.on("close", (code) => {
    if (code === 0 && !existsSync(outputPath)) finish(-1, "mflux-generate finished without writing an image.");
    else finish(code ?? -1);
  });

  return { status: 200, body: { ok: true, engine: "mlx", outputPath, job, loraCount: usable.length, skippedLoras } };
}
