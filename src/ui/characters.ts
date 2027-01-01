/**
 * Character store for the Create Studio's Character lane: a named subject built
 * from a few reference photos, saved immediately and optionally trained into a
 * LoRA later for the best likeness. Characters can then be used for Image, Swap,
 * Motion and Talk (and in Chat).
 *
 * Persistence is a single JSON file under the workspace; training itself runs on
 * the user's machine (a LoRA trainer) and is only detected here, never bundled.
 * The record-building and validation are pure and unit-tested.
 */
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type CharacterStatus = "saved" | "training" | "ready";

export interface Character {
  id: string;
  name: string;
  createdAt: number;
  /** Workspace-relative reference photo paths. */
  photos: string[];
  /** Workspace-relative path to a trained LoRA, once training finishes. */
  loraPath?: string;
  status: CharacterStatus;
}

export interface CharacterInput {
  name: string;
  photos: string[];
}

/** Photo-count bounds mirror the UI guidance ("4 to 30 photos"). */
export const MIN_PHOTOS = 1; // one is enough to save; 4+ recommended for training
export const RECOMMENDED_MIN_PHOTOS = 4;
export const MAX_PHOTOS = 30;

/** Validate create input. Returns an error message, or null when valid. */
export function validateCharacterInput(name: unknown, photos: unknown): string | null {
  if (typeof name !== "string" || name.trim().length === 0) return "name is required";
  if (name.trim().length > 80) return "name is too long (max 80 characters)";
  if (!Array.isArray(photos) || photos.length < MIN_PHOTOS) return "at least one photo is required";
  if (photos.length > MAX_PHOTOS) return `at most ${MAX_PHOTOS} photos are allowed`;
  if (!photos.every((p) => typeof p === "string" && p.trim().length > 0)) {
    return "each photo must be a non-empty path";
  }
  return null;
}

/** Build a character record (pure; caller supplies id and clock). */
export function buildCharacterRecord(input: CharacterInput, id: string, now: number): Character {
  return {
    id,
    name: input.name.trim(),
    createdAt: now,
    photos: input.photos.map((p) => p.trim()),
    status: "saved",
  };
}

/** True once a character has enough photos to train a good likeness. */
export function canTrain(character: Character): boolean {
  return character.photos.length >= RECOMMENDED_MIN_PHOTOS;
}

/** Candidate LoRA-trainer binaries, in preference order. */
const TRAINER_BINS = ["ai-toolkit", "sd-scripts", "accelerate", "kohya_ss"];

/** Locate a LoRA trainer on PATH, or null if none is installed. */
export async function findCharacterTrainer(): Promise<string | null> {
  const probe = process.platform === "win32" ? "where" : "which";
  for (const bin of TRAINER_BINS) {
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

function storePath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "characters.json");
}

export async function loadCharacters(workspaceDir: string): Promise<Character[]> {
  try {
    const raw = await readFile(storePath(workspaceDir), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Character[]) : [];
  } catch {
    return [];
  }
}

export async function saveCharacters(workspaceDir: string, list: Character[]): Promise<void> {
  const p = storePath(workspaceDir);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(list, null, 2), "utf8");
}
