import { createHash } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { loadManifest, manifestPathFor, saveManifest } from "./model-health.ts";

/**
 * FR-D04 · Uninstall with a file inventory.
 *
 * The spec asks for three things and each of them is a way to get this wrong:
 *
 *   1. **"lists every file and the space freed"** — so the answer is a per-file
 *      ledger with byte counts, not a single number pulled from a summary.
 *   2. **"keeps files another model still needs"** — a `.gguf` model usually
 *      depends on a text encoder / vision projector sitting next to it, and two
 *      models in one folder often share it. Deleting the folder of model A
 *      because "A is gone" silently breaks model B. So an encoder is deleted only
 *      when the folder has no model left that uses it, and the bytes it keeps are
 *      *not* counted as freed.
 *   3. **"confirms"** — deletion is irreversible, so the plan carries a
 *      fingerprint over the exact (path, size) set it intends to delete. Apply
 *      recomputes the plan and refuses if the fingerprint no longer matches: a
 *      plan reviewed before a download finished is a plan for different bytes.
 *
 * Not deletable: anything outside the managed model directories. A model the
 * user keeps in `~/Downloads` is theirs, and "uninstall" is not an invitation
 * for this app to reach into arbitrary folders.
 */

const MODEL_EXTENSIONS = [".gguf", ".safetensors", ".bin"];
const SKIP_SUFFIXES = [".partial", ".download", ".tmp", ".lock"];

/** A weights file a model depends on but does not own alone. */
const ENCODER_RE = /(^|[-_.])(mmproj|mm[-_]?proj|text[-_]?encoder|textenc|clip|projector|vision[-_]?enc)/i;
/** `-00001-of-00003` shard suffix, or a plain `.gguf`. */
const SHARD_RE = /-(\d{5})-of-(\d{5})$/;

export type ModelFileRole = "weights" | "shard" | "encoder";

export interface ModelFile {
  path: string;
  name: string;
  size: number;
  role: ModelFileRole;
  /** Set for encoders: the model ids that would break without this file. */
  usedBy?: string[];
}

export interface InstalledModel {
  id: string;
  dir: string;
  files: ModelFile[];
  /** Bytes of this model's own files, excluding encoders it merely uses. */
  bytes: number;
  /** Encoders in its folder, which it uses but does not own. */
  sharedEncoders: string[];
}

export interface ModelInventory {
  models: InstalledModel[];
  /** Every model-shaped file found, including encoders with no model. */
  files: ModelFile[];
  totalBytes: number;
  /** Encoders that no model in their folder uses — orphans, listed not hidden. */
  orphans: string[];
}

function isModelFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (SKIP_SUFFIXES.some((s) => lower.endsWith(s))) return false;
  return MODEL_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function stripExt(name: string): string {
  const ext = path.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

/** Group key for shards so `m-00001-of-00003.gguf` and its siblings are one model. */
function modelIdFor(name: string): string {
  return stripExt(name).replace(SHARD_RE, "");
}

/** One directory becomes one or more models plus the encoders that live with them. */
async function scanDir(dir: string): Promise<{ models: InstalledModel[]; encoders: ModelFile[]; files: ModelFile[] }> {
  let entries: Array<{ name: string; isFile: () => boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { models: [], encoders: [], files: [] };
  }
  const files: ModelFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isModelFile(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    let size = 0;
    try {
      size = (await stat(abs)).size;
    } catch {
      continue;
    }
    const enc = ENCODER_RE.test(entry.name);
    files.push({
      path: abs,
      name: entry.name,
      size,
      role: enc ? "encoder" : SHARD_RE.test(stripExt(entry.name)) ? "shard" : "weights",
    });
  }
  if (files.length === 0) return { models: [], encoders: [], files: [] };

  const encoders = files.filter((f) => f.role === "encoder");
  const groups = new Map<string, ModelFile[]>();
  for (const file of files) {
    if (file.role === "encoder") continue;
    const id = modelIdFor(file.name);
    const list = groups.get(id) ?? [];
    list.push(file);
    groups.set(id, list);
  }
  const models: InstalledModel[] = [];
  for (const [id, group] of groups) {
    models.push({
      id,
      dir,
      files: group,
      bytes: group.reduce((sum, f) => sum + f.size, 0),
      sharedEncoders: encoders.map((e) => e.path),
    });
  }
  return { models, encoders, files };
}

/** Walks the managed model directories (one level of family folders). */
export async function inventoryModels(modelsDir: string): Promise<ModelInventory> {
  const root = path.resolve(modelsDir);
  const models: InstalledModel[] = [];
  const files: ModelFile[] = [];
  const orphans: string[] = [];

  const dirs = [root];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== ".git") dirs.push(path.join(root, entry.name));
    }
  } catch {
    // A missing models dir is an empty inventory, not an error.
  }

  for (const dir of dirs) {
    const scanned = await scanDir(dir);
    files.push(...scanned.files);
    models.push(...scanned.models);
    const users = scanned.models.map((m) => m.id);
    for (const enc of scanned.encoders) {
      const target = files.find((f) => f.path === enc.path);
      if (!target) continue;
      target.role = "encoder";
      target.usedBy = users;
      if (users.length === 0) orphans.push(enc.path);
    }
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    models,
    files,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    orphans: orphans.sort(),
  };
}

export interface PlannedFile {
  path: string;
  name: string;
  size: number;
  delete: boolean;
  /** Why a file survives — the model ids that still need it. */
  keptFor?: string[];
}

export interface UninstallPlan {
  model: string;
  dir: string;
  files: PlannedFile[];
  deleteBytes: number;
  keptBytes: number;
  /** What the model itself occupies, encoders excluded. */
  modelBytes: number;
  fingerprint: string;
  warnings: string[];
}

function fingerprintOf(files: PlannedFile[]): string {
  const rows = files
    .filter((f) => f.delete)
    .map((f) => `${f.path}\u0000${f.size}`)
    .sort();
  return createHash("sha256").update(rows.join("\u0001")).digest("hex").slice(0, 32);
}

/** What uninstalling `modelId` would actually delete, file by file. */
export async function planUninstall(modelsDir: string, modelId: string, manifestFile?: string): Promise<UninstallPlan> {
  const inventory = await inventoryModels(modelsDir);
  const model = inventory.models.find((m) => m.id === modelId);
  if (!model) {
    throw new Error(`No installed model named ${modelId}`);
  }

  const planned: PlannedFile[] = model.files.map((f) => ({
    path: f.path,
    name: f.name,
    size: f.size,
    delete: true,
  }));

  /* Encoders in the same folder: they survive if any *other* model stays. */
  const siblings = inventory.models.filter((m) => m.dir === model.dir && m.id !== model.id);
  const keptFor = siblings.map((m) => m.id);
  const encoderFiles = inventory.files.filter((f) => f.role === "encoder" && path.dirname(f.path) === model.dir);
  for (const enc of encoderFiles) {
    if (siblings.length > 0) {
      planned.push({ path: enc.path, name: enc.name, size: enc.size, delete: false, keptFor });
    } else {
      planned.push({ path: enc.path, name: enc.name, size: enc.size, delete: true });
    }
  }

  const warnings: string[] = [];
  if (keptFor.length > 0 && encoderFiles.length > 0) {
    warnings.push(
      `${encoderFiles.length} shared file(s) stay because ${keptFor.join(", ")} still use them — the freed size excludes them.`,
    );
  }
  const manifest = await loadManifest(manifestPathFor(modelsDir, manifestFile));
  const untracked = planned.filter((f) => f.delete && !manifest.files[f.name] && !manifest.files[path.basename(f.path)]);
  if (untracked.length > 0) {
    warnings.push(`${untracked.length} file(s) have no recorded hash, so the inventory is what vouches for them.`);
  }

  const deleteBytes = planned.filter((f) => f.delete).reduce((sum, f) => sum + f.size, 0);
  const keptBytes = planned.filter((f) => !f.delete).reduce((sum, f) => sum + f.size, 0);
  return {
    model: model.id,
    dir: model.dir,
    files: planned.sort((a, b) => a.path.localeCompare(b.path)),
    deleteBytes,
    keptBytes,
    modelBytes: model.bytes,
    fingerprint: fingerprintOf(planned),
    warnings,
  };
}

export interface UninstallResult {
  ok: boolean;
  model: string;
  deleted: string[];
  freedBytes: number;
  kept: string[];
  /** Set when the plan was stale — nothing was deleted. */
  refused?: string;
}

export interface ApplyUninstallOptions {
  confirm: boolean;
  fingerprint: string;
  manifestFile?: string;
}

/**
 * Deletes the plan's files. Refuses unless `confirm` is true and the plan is
 * still current; also refuses any path outside `modelsDir`.
 */
export async function applyUninstall(
  modelsDir: string,
  modelId: string,
  options: ApplyUninstallOptions,
): Promise<UninstallResult> {
  const root = path.resolve(modelsDir) + path.sep;
  if (options.confirm !== true) {
    return { ok: false, model: modelId, deleted: [], freedBytes: 0, kept: [], refused: "Uninstall needs an explicit confirmation" };
  }

  const fresh = await planUninstall(modelsDir, modelId, options.manifestFile);
  if (fresh.fingerprint !== options.fingerprint) {
    return {
      ok: false,
      model: modelId,
      deleted: [],
      freedBytes: 0,
      kept: fresh.files.filter((f) => !f.delete).map((f) => f.path),
      refused: "The files changed since this plan was made — review it again",
    };
  }
  for (const file of fresh.files) {
    if (!path.resolve(file.path).startsWith(root)) {
      throw new Error(`Refusing to uninstall outside ${modelsDir}: ${file.path}`);
    }
  }

  const deleted: string[] = [];
  const kept = fresh.files.filter((f) => !f.delete).map((f) => f.path);
  let freedBytes = 0;
  for (const file of fresh.files) {
    if (!file.delete) continue;
    await rm(file.path, { force: true });
    deleted.push(file.path);
    freedBytes += file.size;
  }

  /* Keep the manifest honest: an entry for a file that no longer exists would
     make the next health check report a model as missing rather than gone. */
  const manifestFile = manifestPathFor(modelsDir, options.manifestFile);
  const manifest = await loadManifest(manifestFile);
  let touched = false;
  for (const file of deleted) {
    const base = path.basename(file);
    for (const key of [base, path.relative(modelsDir, file)]) {
      if (manifest.files[key]) {
        delete manifest.files[key];
        touched = true;
      }
    }
  }
  if (touched) await saveManifest(manifestFile, manifest);

  return { ok: true, model: modelId, deleted, freedBytes, kept };
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
