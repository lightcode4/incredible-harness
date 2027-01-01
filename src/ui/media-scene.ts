/**
 * Scene lane for the Create Studio: composite a foreground image (for example a
 * Cutout with alpha) onto a background at a given position and scale, producing a
 * single flattened PNG. Unlike the generate lanes this is a deterministic local
 * operation, so it runs wherever ImageMagick is installed — no model needed.
 *
 * The engine is ImageMagick (`magick` on v7, `convert` on v6); an operator can
 * point at their own compositor via HARNESS_COMPOSITE_CLI, which must accept the
 * positional contract `<bg> <fg> <out> <x> <y> <scalePercent>`. Detection and
 * arg-building are pure and unit-tested; the spawn path runs only when a binary
 * exists, and otherwise fails soft with a 503 and guidance.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const ENGINE_ENV = "HARNESS_COMPOSITE_CLI";
const ENGINE_BINS = ["magick", "convert"];

export interface SceneOptions {
  /** Top-left offset of the foreground on the background, in px (may be negative). */
  x?: number;
  y?: number;
  /** Foreground resize, percent of its own size. 100 = unchanged. Clamped 1–500. */
  scalePercent?: number;
}

/** Normalize a raw scale into an integer percent within [1, 500]. */
export function normalizeScalePercent(raw: unknown): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 100;
  return Math.max(1, Math.min(500, n));
}

/** Derive the composited output filename from the background's name. */
export function sceneOutputName(backgroundPath: string): string {
  const ext = path.extname(backgroundPath);
  return `${path.basename(backgroundPath, ext)}-scene.png`;
}

/** Locate the compositor: env override first, then ImageMagick on PATH. */
export async function findSceneEngine(): Promise<string | null> {
  const override = (process.env[ENGINE_ENV] || "").trim();
  if (override) return override;
  const probe = process.platform === "win32" ? "where" : "which";
  for (const bin of ENGINE_BINS) {
    try {
      const { stdout } = await execFileP(probe, [bin]);
      const hit = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
      if (hit) return hit.trim();
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Format a signed geometry offset the way ImageMagick expects (+x+y / -x+y). */
function geometry(x: number, y: number): string {
  const sx = x < 0 ? String(x) : `+${x}`;
  const sy = y < 0 ? String(y) : `+${y}`;
  return `${sx}${sy}`;
}

/**
 * Build argv (without the binary) for the compositor. Pure, so it is unit-testable.
 * ImageMagick v6 and v7 take identical operators here; only the program differs.
 * A HARNESS_COMPOSITE_CLI override instead gets the positional contract.
 */
export function buildSceneArgs(
  bin: string,
  bgAbs: string,
  fgAbs: string,
  outAbs: string,
  opts: SceneOptions = {},
): string[] {
  const x = Number.isFinite(opts.x) ? Math.round(opts.x as number) : 0;
  const y = Number.isFinite(opts.y) ? Math.round(opts.y as number) : 0;
  const pct = normalizeScalePercent(opts.scalePercent ?? 100);
  const base = path.basename(bin).toLowerCase();
  if (base === "magick" || base.startsWith("magick") || base === "convert") {
    // magick bg ( fg -resize PCT% ) -geometry +X+Y -composite out
    return [bgAbs, "(", fgAbs, "-resize", `${pct}%`, ")", "-geometry", geometry(x, y), "-composite", outAbs];
  }
  // Operator-supplied CLI: positional contract.
  return [bgAbs, fgAbs, outAbs, String(x), String(y), String(pct)];
}

export interface SceneResult {
  ok: boolean;
  status: number;
  outputPath?: string;
  error?: string;
}

/** Run the compositor end to end; 503 (not a throw) when no engine is installed. */
export async function runScene(
  bgAbs: string,
  fgAbs: string,
  outAbs: string,
  opts: SceneOptions & { timeoutMs?: number } = {},
): Promise<SceneResult> {
  const bin = await findSceneEngine();
  if (!bin) {
    return {
      ok: false,
      status: 503,
      error: "No local compositor found — install ImageMagick (`magick`/`convert`) or set HARNESS_COMPOSITE_CLI.",
    };
  }
  try {
    const args = buildSceneArgs(bin, bgAbs, fgAbs, outAbs, opts);
    await execFileP(bin, args, { timeout: opts.timeoutMs ?? 120_000 });
    return { ok: true, status: 200, outputPath: outAbs };
  } catch (err) {
    return { ok: false, status: 500, error: err instanceof Error ? err.message : "scene composite failed" };
  }
}
