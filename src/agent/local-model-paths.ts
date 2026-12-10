import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Persistence for extra local-model folders/files the user has registered
 * (`~/.harness/local-models.json`).
 *
 * These helpers used to be declared *inside* one HTTP handler in `server.ts`,
 * which meant the model-download path referenced them from a different scope and
 * silently failed under a `catch {}` — downloads never registered their folder.
 */

export interface LocalModelPaths {
  folders: string[];
  files: string[];
}

export function localModelPathsFile(): string {
  return path.join(os.homedir(), ".harness", "local-models.json");
}

export async function loadLocalModelPaths(file = localModelPathsFile()): Promise<LocalModelPaths> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as { folders?: unknown; files?: unknown };
    return {
      folders: Array.isArray(parsed.folders) ? parsed.folders.filter((x): x is string => typeof x === "string") : [],
      files: Array.isArray(parsed.files) ? parsed.files.filter((x): x is string => typeof x === "string") : [],
    };
  } catch {
    return { folders: [], files: [] };
  }
}

export async function saveLocalModelPaths(data: LocalModelPaths, file = localModelPathsFile()): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2), "utf8");
}
