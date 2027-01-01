/**
 * Local image-editing lanes for the Create Studio: Cutout (background removal)
 * and Enhance (upscaling). Both take an image on disk and write a new image.
 *
 * The heavy work runs through a local engine on the user's own machine — `rembg`
 * for cutout, `realesrgan-ncnn-vulkan` (or a Python Real-ESRGAN) for enhance.
 * This module only detects the engine, validates inputs, and shells out; it never
 * downloads a model. When no engine is present it reports that clearly so the UI
 * can point the user at setup. Pure detection/arg-building is unit-tested; the
 * spawn path is exercised only when an engine exists.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type EditKind = "cutout" | "enhance" | "extend";

/** Candidate CLI binaries for each lane, in preference order. */
const ENGINE_BINS: Record<EditKind, string[]> = {
  cutout: ["rembg"],
  enhance: ["realesrgan-ncnn-vulkan", "realesrgan"],
  // Generative outpaint needs a diffusion backend; there is no single standard
  // binary, so an operator points at their own CLI via HARNESS_OUTPAINT_CLI.
  extend: ["sd-outpaint", "outpaint"],
};

/** Optional env var holding an absolute path to a user-supplied CLI for a lane. */
const ENGINE_ENV: Partial<Record<EditKind, string>> = {
  extend: "HARNESS_OUTPAINT_CLI",
};

/** Locate a lane's engine binary on PATH, or null if none is installed. */
export async function findEditEngine(kind: EditKind): Promise<string | null> {
  const envVar = ENGINE_ENV[kind];
  const override = envVar ? (process.env[envVar] || "").trim() : "";
  if (override) return override;
  const probe = process.platform === "win32" ? "where" : "which";
  for (const bin of ENGINE_BINS[kind]) {
    try {
      const { stdout } = await execFileP(probe, [bin]);
      const resolved = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
      if (resolved) return resolved.trim();
    } catch {
      /* not found; try the next candidate */
    }
  }
  return null;
}

/** Derive the output filename for an edit (keeps it beside the source lane). */
export function editOutputName(inputPath: string, kind: EditKind, scale = 4): string {
  const ext = path.extname(inputPath);
  const base = path.basename(inputPath, ext);
  const suffix = kind === "cutout" ? "-cutout" : kind === "extend" ? "-extended" : `-x${scale}`;
  // Cutout and extend emit PNG (alpha / fresh canvas); enhance keeps the source extension.
  const outExt = kind === "enhance" ? ext || ".png" : ".png";
  return `${base}${suffix}${outExt}`;
}

/**
 * Build the argv for a lane's engine. Pure so it can be unit-tested without the
 * binary present. Arguments are passed as an array (never a shell string).
 */
export function buildEditArgs(
  kind: EditKind,
  bin: string,
  inputAbs: string,
  outputAbs: string,
  opts: { scale?: number } = {},
): string[] {
  if (kind === "cutout") {
    // rembg i <input> <output>
    return ["i", inputAbs, outputAbs];
  }
  if (kind === "extend") {
    // Generative outpaint CLI contract: <input> -o <output> [-f <factor>]
    const factor = opts.scale && opts.scale > 1 ? opts.scale : 2;
    return [inputAbs, "-o", outputAbs, "-f", String(factor)];
  }
  // Real-ESRGAN (ncnn): -i in -o out -s <scale>
  const scale = opts.scale === 2 ? 2 : 4;
  if (bin.includes("ncnn")) {
    return ["-i", inputAbs, "-o", outputAbs, "-s", String(scale)];
  }
  // Python realesrgan CLI: -i in -o outdir -s scale
  return ["-i", inputAbs, "-o", path.dirname(outputAbs), "-s", String(scale)];
}

export interface EditResult {
  ok: boolean;
  status: number;
  outputPath?: string;
  error?: string;
}

/**
 * Run a lane end to end: detect the engine, shell out, and report the output.
 * Returns a 503 result (not a throw) when no engine is installed, so the route
 * can surface a clear "set up the engine" message.
 */
export async function runEdit(
  kind: EditKind,
  inputAbs: string,
  outputAbs: string,
  opts: { scale?: number; timeoutMs?: number } = {},
): Promise<EditResult> {
  const bin = await findEditEngine(kind);
  if (!bin) {
    const how =
      kind === "cutout"
        ? "install `rembg` (pip install rembg) or get a Cutout model in Models"
        : kind === "extend"
          ? "set HARNESS_OUTPAINT_CLI to a diffusion outpaint CLI, or get an Extend model in Models"
          : "install Real-ESRGAN or get an Enhance model in Models";
    return { ok: false, status: 503, error: `No local ${kind} engine found — ${how}.` };
  }
  try {
    const args = buildEditArgs(kind, bin, inputAbs, outputAbs, opts);
    await execFileP(bin, args, { timeout: opts.timeoutMs ?? 120_000 });
    return { ok: true, status: 200, outputPath: outputAbs };
  } catch (err) {
    return { ok: false, status: 500, error: err instanceof Error ? err.message : `${kind} failed` };
  }
}
