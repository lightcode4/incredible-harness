import { createHash } from "node:crypto";
import { readFile, readdir, rm, stat, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * FR-D18 · Health check and repair.
 *
 * "Check files" re-hashes the model files on disk and names the ones that are
 * wrong; "Repair" re-fetches *only* those. Two things make that honest:
 *
 *   1. **There has to be an expected hash to compare against.** Recording the
 *      hash the first time a file is seen (trust-on-first-use) is the only way a
 *      local-first app can verify files that no server vouches for — and it has
 *      to say so, because a file that was already corrupt on first sight gets
 *      blessed. So unverified-at-recording is reported as `recorded`, never as
 *      `healthy`, and the record keeps the trust level.
 *   2. **Repair must not invent a source.** A file with no recorded URL cannot be
 *      re-fetched from anywhere; reporting `no source recorded` is the correct
 *      answer. Guessing a URL (Hugging Face naming conventions look deceptively
 *      guessable) is how "repair" turns into downloading someone else's bytes.
 *
 * The Z-Image / sharded-GGUF case is the point: a model is `-00001-of-00003`
 * shards, and one corrupt shard must name exactly that shard.
 */

export const MANIFEST_FILENAME = ".lc4-model-manifest.json";
const MODEL_EXTENSIONS = [".gguf", ".safetensors", ".bin"];
const SKIP_SUFFIXES = [".partial", ".download", ".tmp"];

export interface ManifestEntry {
  sha256: string;
  size: number;
  /** Where these bytes came from, when the download path knew. Needed by repair. */
  sourceUrl?: string;
  /** `true` when the hash was observed on this machine rather than published. */
  trustOnFirstUse?: boolean;
  recordedAt?: string;
}

export interface ModelManifest {
  v: 1;
  files: Record<string, ManifestEntry>;
}

export function manifestPathFor(modelsDir: string, explicit?: string): string {
  return explicit ?? path.join(modelsDir, MANIFEST_FILENAME);
}

export async function loadManifest(file: string): Promise<ModelManifest> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<ModelManifest>;
    if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
      return { v: 1, files: {} };
    }
    const files: Record<string, ManifestEntry> = {};
    for (const [name, entry] of Object.entries(parsed.files)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as unknown as Record<string, unknown>;
      if (typeof e.sha256 !== "string" || typeof e.size !== "number") continue;
      files[name] = {
        sha256: e.sha256.toLowerCase(),
        size: e.size,
        ...(typeof e.sourceUrl === "string" && e.sourceUrl ? { sourceUrl: e.sourceUrl } : {}),
        ...(e.trustOnFirstUse === true ? { trustOnFirstUse: true } : {}),
        ...(typeof e.recordedAt === "string" ? { recordedAt: e.recordedAt } : {}),
      };
    }
    return { v: 1, files };
  } catch {
    return { v: 1, files: {} };
  }
}

export async function saveManifest(file: string, manifest: ModelManifest): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

/** sha256 of a file, streamed so a 40 GB shard does not have to fit in memory. */
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  const { open } = await import("node:fs/promises");
  const handle = await open(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

function isModelFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (SKIP_SUFFIXES.some((s) => lower.endsWith(s))) return false;
  return MODEL_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Model files under `modelsDir`, one level of subfolders deep (family folders). */
export async function listModelFiles(modelsDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 2) return;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        await walk(abs, depth + 1);
      } else if (entry.isFile() && isModelFile(entry.name)) {
        out.push(abs);
      }
    }
  };
  await walk(modelsDir, 0);
  return out.sort();
}

export interface FileVerdict {
  name: string;
  file: string;
  size: number;
  sha256?: string;
  expectedSha256?: string;
  sourceUrl?: string;
}

export interface HealthReport {
  ok: boolean;
  modelsDir: string;
  manifestPath: string;
  /** Present, hashed, matches the recorded hash. */
  healthy: FileVerdict[];
  /** Present but the bytes differ from what was recorded — this is the "corrupt shard". */
  corrupt: FileVerdict[];
  /** In the manifest, absent from disk. */
  missing: Array<{ name: string; expectedSha256: string; size: number; sourceUrl?: string }>;
  /** Hashed for the first time this run; the hash was recorded instead of verified. */
  recorded: FileVerdict[];
  /** Hashed, differs from a *published* hash (not trust-on-first-use). */
  mismatchedPublished: FileVerdict[];
  scannedAt: string;
}

export interface CheckOptions {
  modelsDir: string;
  manifestPath?: string;
  /** Injected for tests; defaults to the streaming sha256 above. */
  hasher?: (file: string) => Promise<string>;
  /** Published hashes (e.g. from a curated preset) that outrank trust-on-first-use. */
  published?: Record<string, string>;
  now?: () => Date;
}

/**
 * Check every model file: hash it, compare with the manifest, record what is new.
 * The manifest is written back, so a first run *establishes* the baseline and a
 * later run *verifies* against it.
 */
export async function checkModels(options: CheckOptions): Promise<HealthReport> {
  const hasher = options.hasher ?? hashFile;
  const manifestPath = manifestPathFor(options.modelsDir, options.manifestPath);
  const manifest = await loadManifest(manifestPath);
  const published = options.published ?? {};
  const report: HealthReport = {
    ok: true,
    modelsDir: options.modelsDir,
    manifestPath,
    healthy: [],
    corrupt: [],
    missing: [],
    recorded: [],
    mismatchedPublished: [],
    scannedAt: (options.now ?? (() => new Date()))().toISOString(),
  };

  const onDisk = await listModelFiles(options.modelsDir);
  const seen = new Set<string>();

  for (const file of onDisk) {
    const name = path.relative(options.modelsDir, file).split(path.sep).join("/");
    seen.add(name);
    const info = await stat(file);
    const sha256 = await hasher(file);
    const entry = manifest.files[name];
    const publishedHash = (published[name] ?? "").toLowerCase() || undefined;

    if (publishedHash && publishedHash !== sha256) {
      report.mismatchedPublished.push({
        name,
        file,
        size: info.size,
        sha256,
        expectedSha256: publishedHash,
      });
      // A published hash wins over whatever was recorded locally.
      manifest.files[name] = {
        sha256: publishedHash,
        size: entry?.size ?? info.size,
        ...(entry?.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
        recordedAt: entry?.recordedAt ?? report.scannedAt,
      };
      continue;
    }

    if (entry && entry.sha256 === sha256) {
      report.healthy.push({ name, file, size: info.size, sha256, expectedSha256: entry.sha256 });
      continue;
    }
    if (entry) {
      report.corrupt.push({
        name,
        file,
        size: info.size,
        sha256,
        expectedSha256: entry.sha256,
        ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
      });
      continue;
    }

    // No record: this is the baseline being established, and it is said out loud.
    manifest.files[name] = {
      sha256,
      size: info.size,
      trustOnFirstUse: !publishedHash,
      recordedAt: report.scannedAt,
    };
    report.recorded.push({ name, file, size: info.size, sha256, expectedSha256: sha256 });
  }

  for (const [name, entry] of Object.entries(manifest.files)) {
    if (seen.has(name)) continue;
    report.missing.push({
      name,
      expectedSha256: entry.sha256,
      size: entry.size,
      ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
    });
  }

  await saveManifest(manifestPath, manifest);

  report.ok =
    report.corrupt.length === 0 &&
    report.missing.length === 0 &&
    report.mismatchedPublished.length === 0;
  return report;
}

export interface RepairTarget {
  name: string;
  /** Downloaded bytes go here; the caller decides the transport. */
  file: string;
  sourceUrl?: string;
}

export interface RepairResult {
  downloaded: RepairTarget[];
  failed: Array<{ name: string; reason: string }>;
  /** Files that are still wrong after the download, with the reason. */
  stillBad: Array<{ name: string; reason: string }>;
}

export interface RepairOptions {
  modelsDir: string;
  manifestPath?: string;
  /** Transport. Must write the whole file to `target.file` (or throw). */
  download: (target: RepairTarget) => Promise<void>;
  hasher?: (file: string) => Promise<string>;
  now?: () => Date;
}

/**
 * Re-fetch exactly what `checkModels` called corrupt or missing — nothing else.
 * Each repaired file is re-hashed afterwards: a download that wrote the wrong
 * bytes is a failure, not a success.
 */
export async function repairModels(
  report: HealthReport,
  options: RepairOptions,
): Promise<RepairResult> {
  const hasher = options.hasher ?? hashFile;
  const manifestPath = manifestPathFor(options.modelsDir, options.manifestPath);
  const manifest = await loadManifest(manifestPath);
  const result: RepairResult = { downloaded: [], failed: [], stillBad: [] };

  const wanted: Array<{ name: string; expected: string; sourceUrl?: string; wasCorrupt: boolean }> = [
    ...report.corrupt.map((c) => ({
      name: c.name,
      expected: c.expectedSha256 ?? "",
      ...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
      wasCorrupt: true,
    })),
    ...report.missing.map((m) => ({
      name: m.name,
      expected: m.expectedSha256,
      ...(m.sourceUrl ? { sourceUrl: m.sourceUrl } : {}),
      wasCorrupt: false,
    })),
  ];

  for (const item of wanted) {
    if (!item.sourceUrl) {
      // Never guess a URL: without a recorded source there is nothing honest to fetch.
      result.failed.push({ name: item.name, reason: "no source recorded for this file — re-download it manually" });
      continue;
    }
    const file = path.join(options.modelsDir, item.name);
    const target: RepairTarget = { name: item.name, file, sourceUrl: item.sourceUrl };
    try {
      if (item.wasCorrupt) await rm(file, { force: true });
      await options.download(target);
      const actual = await hasher(file);
      if (actual !== item.expected) {
        await rm(file, { force: true });
        result.stillBad.push({
          name: item.name,
          reason: `downloaded bytes hash to ${actual.slice(0, 12)}… but the manifest expects ${item.expected.slice(0, 12)}…`,
        });
        result.downloaded.push(target);
        continue;
      }
      result.downloaded.push(target);
      manifest.files[item.name] = {
        sha256: item.expected,
        size: (await stat(file)).size,
        ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
        recordedAt: (options.now ?? (() => new Date()))().toISOString(),
      };
    } catch (error) {
      result.failed.push({
        name: item.name,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await saveManifest(manifestPath, manifest);
  return result;
}

export interface RecordFileOptions {
  modelsDir: string;
  /** Absolute path of the file that was just downloaded. */
  file: string;
  sourceUrl?: string;
  manifestPath?: string;
  hasher?: (file: string) => Promise<string>;
  now?: () => Date;
}

/**
 * Record a freshly downloaded model file: its hash and where it came from.
 *
 * Called by the download path so that a later "Repair" has something honest to
 * fetch from. Without this the manifest only ever knows what it has *seen*, and
 * repair degenerates into "no source recorded" for every file.
 */
export async function recordModelFile(options: RecordFileOptions): Promise<ManifestEntry> {
  const manifestPath = manifestPathFor(options.modelsDir, options.manifestPath);
  const manifest = await loadManifest(manifestPath);
  const name = path.relative(options.modelsDir, options.file).split(path.sep).join("/");
  const info = await stat(options.file);
  const sha256 = await (options.hasher ?? hashFile)(options.file);
  const entry: ManifestEntry = {
    sha256,
    size: info.size,
    ...(options.sourceUrl ? { sourceUrl: options.sourceUrl } : {}),
    recordedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
  manifest.files[name] = entry;
  await saveManifest(manifestPath, manifest);
  return entry;
}

export function renderHealthReport(report: HealthReport): string {
  const lines = [`Model files in ${report.modelsDir}`];
  if (report.ok) {
    lines.push(`  all ${report.healthy.length} file(s) match their recorded checksums`);
  }
  if (report.corrupt.length) {
    lines.push(`  corrupt (${report.corrupt.length}):`);
    for (const c of report.corrupt) {
      lines.push(`    ${c.name} — on-disk ${c.sha256.slice(0, 12)}… vs recorded ${String(c.expectedSha256).slice(0, 12)}…`);
    }
  }
  if (report.mismatchedPublished.length) {
    lines.push(`  does not match the published hash (${report.mismatchedPublished.length}):`);
    for (const c of report.mismatchedPublished) lines.push(`    ${c.name}`);
  }
  if (report.missing.length) {
    lines.push(`  missing (${report.missing.length}):`);
    for (const m of report.missing) lines.push(`    ${m.name}`);
  }
  if (report.recorded.length) {
    lines.push(
      `  recorded for the first time (${report.recorded.length}) — hashes are observed on this machine, not published:`,
    );
    for (const r of report.recorded) lines.push(`    ${r.name}`);
  }
  if (!report.ok) {
    lines.push("");
    lines.push("Repair re-fetches only the files listed above that have a recorded source.");
  }
  return lines.join("\n");
}

/**
 * The default repair transport: plain HTTP GET to a recorded source URL.
 * Anything that is not http(s) is refused — a "repair" that reads a `file:` or
 * `data:` URL is not a repair of the file you had.
 */
export async function httpDownloadToFile(target: RepairTarget): Promise<void> {
  const url = target.sourceUrl ?? "";
  if (!/^https?:\/\//i.test(url)) throw new Error(`refusing to download from ${url || "(empty)"}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  await mkdir(path.dirname(target.file), { recursive: true });
  await writeFile(target.file, bytes);
}

export function defaultModelsDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".lightcode4", "models");
}
