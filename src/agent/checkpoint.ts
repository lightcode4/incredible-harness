import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export interface CheckpointMetadata {
  id: string;
  label: string;
  createdAt: number;
  fileCount: number;
}

export interface FileDiffEntry {
  path: string;
  status: "added" | "modified" | "deleted";
  diff: string;
}

interface StoredCheckpoint {
  meta: CheckpointMetadata;
  files: Record<string, string>;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".harness", "dist", ".next"]);
const MAX_SNAPSHOT_FILE_BYTES = 512_000;

/**
 * Computes a clean line-by-line diff between two text strings.
 */
export function computeUnifiedDiff(
  filePath: string,
  before: string,
  after: string,
): string {
  const oldLines = before === "" ? [] : before.split("\n");
  const newLines = after === "" ? [] : after.split("\n");
  const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

  const maxLen = Math.max(oldLines.length, newLines.length);
  let i = 0;
  while (i < maxLen) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a === b) {
      i++;
      continue;
    }
    // Emit small context window around changes
    const ctxStart = Math.max(0, i - 2);
    out.push(`@@ -${ctxStart + 1} +${ctxStart + 1} @@`);
    for (let c = ctxStart; c < i; c++) {
      if (oldLines[c] !== undefined) out.push(` ${oldLines[c]}`);
    }
    while (i < maxLen && oldLines[i] !== newLines[i]) {
      if (oldLines[i] !== undefined) out.push(`-${oldLines[i]}`);
      if (newLines[i] !== undefined) out.push(`+${newLines[i]}`);
      i++;
    }
    const ctxEnd = Math.min(maxLen, i + 2);
    for (let c = i; c < ctxEnd; c++) {
      if (oldLines[c] !== undefined && oldLines[c] === newLines[c]) {
        out.push(` ${oldLines[c]}`);
      }
    }
  }

  return out.join("\n");
}

/**
 * Lightweight workspace checkpoint & undo manager.
 * Works identically inside git repos and plain directories by storing text snapshots
 * under `<workspaceDir>/.harness/checkpoints/`.
 */
export class CheckpointManager {
  private readonly workspaceDir: string;
  private readonly storeDir: string;

  constructor(workspaceDir: string, storeDir?: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.storeDir = storeDir ?? path.join(this.workspaceDir, ".harness", "checkpoints");
  }

  private async snapshotWorkspace(): Promise<Record<string, string>> {
    const files: Record<string, string> = {};

    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          const info = await stat(full);
          if (info.size > MAX_SNAPSHOT_FILE_BYTES) continue;
          const content = await readFile(full, "utf8");
          if (content.includes("\0")) continue;
          const rel = path.relative(this.workspaceDir, full);
          files[rel] = content;
        }
      }
    };

    await walk(this.workspaceDir);
    return files;
  }

  async create(label = "auto"): Promise<CheckpointMetadata> {
    await mkdir(this.storeDir, { recursive: true });
    const files = await this.snapshotWorkspace();
    const id = `cp_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const meta: CheckpointMetadata = {
      id,
      label,
      createdAt: Date.now(),
      fileCount: Object.keys(files).length,
    };
    const record: StoredCheckpoint = { meta, files };
    await writeFile(path.join(this.storeDir, `${id}.json`), JSON.stringify(record), "utf8");
    return meta;
  }

  async list(): Promise<CheckpointMetadata[]> {
    try {
      const entries = await readdir(this.storeDir);
      const metas: CheckpointMetadata[] = [];
      for (const file of entries) {
        if (!file.endsWith(".json")) continue;
        const raw = await readFile(path.join(this.storeDir, file), "utf8");
        const parsed = JSON.parse(raw) as StoredCheckpoint;
        metas.push(parsed.meta);
      }
      return metas.sort((a, b) => b.createdAt - a.createdAt);
    } catch {
      return [];
    }
  }

  private async load(id: string): Promise<StoredCheckpoint> {
    const raw = await readFile(path.join(this.storeDir, `${id}.json`), "utf8");
    return JSON.parse(raw) as StoredCheckpoint;
  }

  /** Compare current workspace files against a checkpoint (defaults to latest). */
  async diff(checkpointId?: string): Promise<FileDiffEntry[]> {
    const id = checkpointId ?? (await this.list())[0]?.id;
    if (!id) return [];
    const saved = await this.load(id);
    const current = await this.snapshotWorkspace();
    const allPaths = new Set([...Object.keys(saved.files), ...Object.keys(current)]);
    const diffs: FileDiffEntry[] = [];

    for (const rel of Array.from(allPaths).sort()) {
      const prev = saved.files[rel];
      const curr = current[rel];
      if (prev === curr) continue;
      if (prev === undefined && curr !== undefined) {
        diffs.push({ path: rel, status: "added", diff: computeUnifiedDiff(rel, "", curr) });
      } else if (prev !== undefined && curr === undefined) {
        diffs.push({ path: rel, status: "deleted", diff: computeUnifiedDiff(rel, prev, "") });
      } else if (prev !== undefined && curr !== undefined) {
        diffs.push({ path: rel, status: "modified", diff: computeUnifiedDiff(rel, prev, curr) });
      }
    }
    return diffs;
  }

  /** Compare any two checkpoints (or a checkpoint against the live workspace when `toId === "current"`). */
  async diffBetween(fromId: string, toId: string = "current"): Promise<FileDiffEntry[]> {
    const validId = (v: string) => /^cp_[a-zA-Z0-9_-]+$/.test(v);
    if (!validId(fromId)) throw new Error(`Invalid checkpoint id: ${fromId}`);
    if (toId !== "current" && !validId(toId)) throw new Error(`Invalid target checkpoint id: ${toId}`);
    const fromSnap = (await this.load(fromId)).files;
    const toSnap = toId === "current" ? await this.snapshotWorkspace() : (await this.load(toId)).files;
    const allPaths = new Set([...Object.keys(fromSnap), ...Object.keys(toSnap)]);
    const diffs: FileDiffEntry[] = [];
    for (const rel of Array.from(allPaths).sort()) {
      const prev = fromSnap[rel];
      const curr = toSnap[rel];
      if (prev === curr) continue;
      if (prev === undefined && curr !== undefined) {
        diffs.push({ path: rel, status: "added", diff: computeUnifiedDiff(rel, "", curr) });
      } else if (prev !== undefined && curr === undefined) {
        diffs.push({ path: rel, status: "deleted", diff: computeUnifiedDiff(rel, prev, "") });
      } else if (prev !== undefined && curr !== undefined) {
        diffs.push({ path: rel, status: "modified", diff: computeUnifiedDiff(rel, prev, curr) });
      }
    }
    return diffs;
  }

  /** Restore workspace files back to the specified checkpoint (or latest). */
  async restore(checkpointId?: string): Promise<{
    checkpointId: string;
    restoredFiles: number;
    removedFiles: number;
  }> {
    const id = checkpointId ?? (await this.list())[0]?.id;
    if (!id) throw new Error("No checkpoints available to restore.");

    const saved = await this.load(id);
    const current = await this.snapshotWorkspace();

    let removedFiles = 0;
    for (const rel of Object.keys(current)) {
      if (!(rel in saved.files)) {
        await rm(path.join(this.workspaceDir, rel), { force: true });
        removedFiles++;
      }
    }

    let restoredFiles = 0;
    for (const [rel, content] of Object.entries(saved.files)) {
      if (current[rel] !== content) {
        const full = path.join(this.workspaceDir, rel);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, content, "utf8");
        restoredFiles++;
      }
    }

    return { checkpointId: id, restoredFiles, removedFiles };
  }
}
