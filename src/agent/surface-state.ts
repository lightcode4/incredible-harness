import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * FR-A03 · Surface state is preserved.
 *
 * "Each surface keeps scroll, filters and inputs when you leave and come back."
 * The spec's test is concrete: set a filter in Models, scroll, go to Chat, come
 * back — filter text and scroll position are unchanged.
 *
 * The state is kept per surface and stored on disk rather than only in memory,
 * so it also survives a reload (a browser refresh is "leaving and coming back"
 * by any reasonable reading). Two rules keep the file from becoming a junk
 * drawer:
 *
 *  - **Merge, never replace.** A surface that reports only its filter must not
 *    wipe the scroll position another part of the page saved a moment earlier.
 *  - **Bounded and typed.** Ids are `[a-z0-9_-]` up to 32 chars, at most 40
 *    surfaces, at most 32 fields each, keys and values capped in length, scroll
 *    a finite non-negative number. A hand-edited file yields an empty state
 *    instead of an exception, and anything unrecognised is dropped rather than
 *    carried forward.
 */

export const SURFACE_STATE_VERSION = 1;
export const MAX_SURFACES = 40;
export const MAX_FIELDS = 32;
export const MAX_KEY_LEN = 64;
export const MAX_VALUE_LEN = 400;
const SURFACE_ID = /^[a-z][a-z0-9_-]{0,31}$/;

export interface SurfaceSnapshot {
  /** Pixels scrolled inside the surface's own scrolling container. */
  scroll?: number;
  /** Filter and input values, keyed by their element id. */
  fields?: Record<string, string>;
  /** The chosen sub-filter chip, when a surface has one. */
  chip?: string;
  updatedAt?: number;
}

export interface SurfaceStateFile {
  version: number;
  surfaces: Record<string, SurfaceSnapshot>;
}

export function surfaceStateFile(home: string = os.homedir()): string {
  return path.join(home, ".lightcode4", "surface-state.json");
}

export function emptySurfaceState(): SurfaceStateFile {
  return { version: SURFACE_STATE_VERSION, surfaces: {} };
}

function clampString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  if (value.length > max) return value.slice(0, max);
  return value;
}

/** Repairs one snapshot: unknown shapes drop out instead of being trusted. */
export function sanitizeSnapshot(value: unknown): SurfaceSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const out: SurfaceSnapshot = {};

  if (raw.scroll !== undefined) {
    const n = typeof raw.scroll === "number" ? raw.scroll : Number(raw.scroll);
    if (Number.isFinite(n) && n >= 0) out.scroll = Math.min(Math.round(n), 5_000_000);
  }
  if (raw.chip !== undefined) {
    const chip = clampString(raw.chip, MAX_KEY_LEN);
    if (chip) out.chip = chip;
  }
  if (raw.fields !== undefined && raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields)) {
    const fields: Record<string, string> = {};
    let kept = 0;
    for (const [key, val] of Object.entries(raw.fields as Record<string, unknown>)) {
      if (kept >= MAX_FIELDS) break;
      const k = clampString(key, MAX_KEY_LEN);
      const v = clampString(val, MAX_VALUE_LEN);
      if (!k || v === null) continue;
      fields[k] = v;
      kept += 1;
    }
    if (kept > 0) out.fields = fields;
  }
  if (typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)) out.updatedAt = raw.updatedAt;

  return Object.keys(out).length > 0 ? out : null;
}

export async function loadSurfaceState(home: string = os.homedir()): Promise<SurfaceStateFile> {
  let raw: string;
  try {
    raw = await readFile(surfaceStateFile(home), "utf8");
  } catch {
    return emptySurfaceState();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptySurfaceState();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptySurfaceState();
  const surfacesRaw = (parsed as Record<string, unknown>).surfaces;
  if (!surfacesRaw || typeof surfacesRaw !== "object" || Array.isArray(surfacesRaw)) return emptySurfaceState();

  const surfaces: Record<string, SurfaceSnapshot> = {};
  let kept = 0;
  for (const [id, value] of Object.entries(surfacesRaw as Record<string, unknown>)) {
    if (kept >= MAX_SURFACES) break;
    if (!SURFACE_ID.test(id)) continue;
    const snapshot = sanitizeSnapshot(value);
    if (!snapshot) continue;
    surfaces[id] = snapshot;
    kept += 1;
  }
  return { version: SURFACE_STATE_VERSION, surfaces };
}

async function persist(state: SurfaceStateFile, home: string): Promise<SurfaceStateFile> {
  const file = surfaceStateFile(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(state, null, 2) + "\n", "utf8");
  return state;
}

export interface SurfaceUpdate {
  scroll?: unknown;
  fields?: unknown;
  chip?: unknown;
}

/**
 * Merge one surface's report into the stored state.
 *
 * Fields given in the update replace the stored ones key-by-key; a field the
 * caller did not mention is left alone, which is what makes a debounced
 * scroll-only save harmless.
 */
export async function putSurfaceState(
  surfaceId: string,
  update: SurfaceUpdate,
  home: string = os.homedir(),
): Promise<SurfaceStateFile> {
  if (!SURFACE_ID.test(surfaceId)) {
    throw new Error(`Invalid surface id: ${surfaceId}`);
  }
  const state = await loadSurfaceState(home);
  const existing = state.surfaces[surfaceId] ?? {};

  const incoming = sanitizeSnapshot({
    scroll: update.scroll,
    fields: update.fields,
    chip: update.chip,
  }) ?? {};

  const merged: SurfaceSnapshot = {
    scroll: incoming.scroll ?? existing.scroll,
    fields: { ...(existing.fields ?? {}), ...(incoming.fields ?? {}) },
    chip: incoming.chip ?? existing.chip,
    updatedAt: Date.now(),
  };
  if (merged.fields && Object.keys(merged.fields).length === 0) delete merged.fields;
  if (merged.scroll === undefined) delete merged.scroll;
  if (merged.chip === undefined) delete merged.chip;

  // Keep the store bounded even as new surfaces appear.
  const surfaces: Record<string, SurfaceSnapshot> = { ...state.surfaces, [surfaceId]: merged };
  const ids = Object.keys(surfaces);
  if (ids.length > MAX_SURFACES) {
    ids
      .sort((a, b) => (surfaces[a]!.updatedAt ?? 0) - (surfaces[b]!.updatedAt ?? 0))
      .slice(0, ids.length - MAX_SURFACES)
      .forEach((id) => delete surfaces[id]);
  }
  return persist({ version: SURFACE_STATE_VERSION, surfaces }, home);
}

export async function clearSurfaceState(home: string = os.homedir()): Promise<SurfaceStateFile> {
  return persist(emptySurfaceState(), home);
}
