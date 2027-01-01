/**
 * Local generate-style lanes for the Create Studio: Sound (text → audio) and
 * 3D (image → mesh). Unlike the image-edit lanes, these produce a new artifact
 * from a prompt or a single reference image.
 *
 * There is no single standard CLI for either on a laptop, so each lane probes a
 * short list of likely binaries AND honours an env-var override pointing at the
 * operator's own entrypoint (e.g. a `python run.py` wrapper). The invocation
 * contract is positional and documented below so an override can satisfy it.
 * Nothing is downloaded here; when no engine is present the lane fails soft with
 * a 503 and setup guidance. Detection and arg-building are pure and unit-tested.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type GenerateLane = "sound" | "model3d";

/** Candidate CLI binaries per lane, in preference order. */
const LANE_BINS: Record<GenerateLane, string[]> = {
  sound: ["stable-audio", "audiogen", "musicgen"],
  model3d: ["triposr", "tripo", "hunyuan3d", "trellis"],
};

/** Env var holding an absolute path to a user-supplied CLI for the lane. */
const LANE_ENV: Record<GenerateLane, string> = {
  sound: "HARNESS_SOUND_CLI",
  model3d: "HARNESS_3D_CLI",
};

/** File extension of the artifact each lane produces. */
const LANE_EXT: Record<GenerateLane, string> = {
  sound: ".wav",
  model3d: ".glb",
};

/** A short filesystem-safe slug for naming an output from a prompt or filename. */
export function laneSlug(basis: string): string {
  const s = String(basis ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "out";
}

/** Derive an output filename for a lane from a seed (prompt text or source name). */
export function laneOutputName(seed: string, lane: GenerateLane): string {
  return `${laneSlug(seed)}-${lane}${LANE_EXT[lane]}`;
}

/** Locate a lane's engine: env override first, then PATH candidates. */
export async function findLaneEngine(lane: GenerateLane): Promise<string | null> {
  const override = (process.env[LANE_ENV[lane]] || "").trim();
  if (override) return override;
  const probe = process.platform === "win32" ? "where" : "which";
  for (const bin of LANE_BINS[lane]) {
    try {
      const { stdout } = await execFileP(probe, [bin]);
      const resolved = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
      if (resolved) return resolved.trim();
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * Build argv for a lane. Pure, so it is unit-testable without the binary.
 *   sound:   <prompt> -o <output> [--seconds N]
 *   model3d: <inputImage> -o <output>
 * An env-override CLI must accept this positional contract.
 */
export function buildLaneArgs(
  lane: GenerateLane,
  primaryInput: string,
  outputAbs: string,
  opts: { seconds?: number } = {},
): string[] {
  if (lane === "sound") {
    const secs = Number.isFinite(opts.seconds) && (opts.seconds as number) > 0 ? Math.min(Math.floor(opts.seconds as number), 120) : 10;
    return [primaryInput, "-o", outputAbs, "--seconds", String(secs)];
  }
  // model3d: reference image in, mesh out
  return [primaryInput, "-o", outputAbs];
}

export interface LaneResult {
  ok: boolean;
  status: number;
  outputPath?: string;
  error?: string;
}

/**
 * Run a lane end to end: detect the engine, shell out, report the artifact.
 * Returns a 503 result (not a throw) when no engine is installed.
 */
export async function runLane(
  lane: GenerateLane,
  primaryInput: string,
  outputAbs: string,
  opts: { seconds?: number; timeoutMs?: number } = {},
): Promise<LaneResult> {
  const bin = await findLaneEngine(lane);
  if (!bin) {
    const how =
      lane === "sound"
        ? "set HARNESS_SOUND_CLI to a text-to-audio CLI (e.g. stable-audio / audiogen), or get a Sound model in Models"
        : "set HARNESS_3D_CLI to an image-to-3D CLI (e.g. TripoSR / Hunyuan3D), or get a 3D model in Models";
    return { ok: false, status: 503, error: `No local ${lane === "model3d" ? "3D" : "sound"} engine found — ${how}.` };
  }
  try {
    const args = buildLaneArgs(lane, primaryInput, outputAbs, opts);
    await execFileP(bin, args, { timeout: opts.timeoutMs ?? 300_000 });
    return { ok: true, status: 200, outputPath: outputAbs };
  } catch (err) {
    return { ok: false, status: 500, error: err instanceof Error ? err.message : `${lane} failed` };
  }
}
