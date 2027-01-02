import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { importWorkflow, type WorkflowParam } from "./comfy-workflow.ts";

/**
 * FR-F14 · Gallery.
 *
 * "Every result is kept (no 200-entry cap), sortable into folders and tags,
 * hideable, with how-it-was-made metadata, delete/open-location/fullscreen, and
 * restore of what ComfyUI saved in its output folder."
 *
 * The catalogue is a file on disk next to the media, not a list held in memory
 * that a restart empties, and `scan()` adopts anything present in the folder — so
 * the "no cap" clause is a property of the store rather than a promise in a
 * comment: the test asks for 250 entries and checks 250 come back.
 *
 * "How it was made" is not a form the user fills in. ComfyUI writes the whole API
 * graph into a PNG `tEXt` chunk named `prompt`; this reads that chunk and maps it
 * with the same `mapParams` the workflow importer uses, so the metadata row shows
 * the model, seed and steps that produced the file.
 *
 * Hidden, trashed and deleted are three different states, and the default view
 * excludes the first two — hiding is not deleting, which is what the spec's test
 * is about.
 */

export type MediaKind = "image" | "video" | "audio";

export interface GenerationMeta {
  engine?: string;
  model?: string;
  loras?: string[];
  seed?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  width?: number;
  height?: number;
  prompt?: string;
  negativePrompt?: string;
  /** `generate` when this app made it, `import` when it came from a ComfyUI output. */
  origin?: "generate" | "import";
}

export interface GalleryEntry {
  id: string;
  /** File name inside the media directory. */
  file: string;
  kind: MediaKind;
  size: number;
  addedAt: number;
  folder: string;
  tags: string[];
  hidden: boolean;
  trashedAt: number | null;
  meta: GenerationMeta;
}

export interface GalleryIndex {
  version: 1;
  folders: string[];
  entries: GalleryEntry[];
}

const IMG = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const VID = new Set([".mp4", ".webm", ".mov"]);
const AUD = new Set([".mp3", ".wav", ".ogg", ".m4a"]);

export const DEFAULT_FOLDER = "Unsorted";

export function mediaKindOf(file: string): MediaKind | null {
  const ext = path.extname(file).toLowerCase();
  if (IMG.has(ext)) return "image";
  if (VID.has(ext)) return "video";
  if (AUD.has(ext)) return "audio";
  return null;
}

/**
 * Read the PNG `tEXt` chunks. ComfyUI writes `prompt` (the API graph) and
 * `workflow` (the editor graph) this way; nothing else is required from the file.
 */
export function readPngTextChunks(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return out;
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    if (type === "tEXt" || type === "iTXt") {
      const data = buf.subarray(dataStart, dataEnd);
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = data.toString("latin1", 0, nul);
        // iTXt has extra header fields; only tEXt is read as plain text.
        const text = type === "tEXt" ? data.toString("latin1", nul + 1) : "";
        if (text) out[keyword] = text;
      }
    }
    if (type === "IEND") break;
    // length + type + data + crc(4)
    offset = dataEnd + 4;
  }
  return out;
}

const META_FIELDS = new Set([
  "prompt",
  "negativePrompt",
  "seed",
  "steps",
  "cfg",
  "sampler",
  "width",
  "height",
]);

/** Turn mapped workflow params into the fields the metadata row needs. */
export function metaFromParams(params: WorkflowParam[]): GenerationMeta {
  const meta: GenerationMeta = {};
  for (const p of params) {
    if (META_FIELDS.has(p.field)) {
      (meta as unknown as Record<string, unknown>)[p.field] = p.value;
    }
    if (p.field === "checkpoint" && typeof p.value === "string") meta.model = p.value;
    if (p.field === "lora" && typeof p.value === "string") meta.loras = [...(meta.loras ?? []), p.value];
  }
  return meta;
}

/** Read how-it-was-made metadata out of a PNG, if the file carries it. */
export function readImageMeta(filePath: string): GenerationMeta {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    return {};
  }
  const chunks = readPngTextChunks(buf);
  const raw = chunks.prompt ?? chunks.parameters;
  if (!raw) return {};
  // A1111 writes a `parameters` blob of plain text; ComfyUI writes JSON.
  if (!raw.trim().startsWith("{")) {
    const meta: GenerationMeta = {};
    const seed = /(?:^|\n)Seed:\s*(\d+)/.exec(raw);
    const steps = /(?:^|\n)Steps:\s*(\d+)/.exec(raw);
    const cfg = /(?:^|\n)CFG scale:\s*([\d.]+)/.exec(raw);
    const sampler = /(?:^|\n)Sampler:\s*([^,\n]+)/.exec(raw);
    if (seed) meta.seed = Number(seed[1]);
    if (steps) meta.steps = Number(steps[1]);
    if (cfg) meta.cfg = Number(cfg[1]);
    if (sampler) meta.sampler = sampler[1].trim();
    const first = raw.split("\n")[0]?.trim();
    if (first && first.length < 400) meta.prompt = first;
    return meta;
  }
  try {
    const graph = JSON.parse(raw) as unknown;
    const meta = metaFromParams(importWorkflow(graph).params);
    meta.origin = "import";
    return meta;
  } catch {
    return {};
  }
}

/** One line for the metadata row: model · seed · steps. */
export function metadataRow(entry: GalleryEntry): string {
  const parts: string[] = [];
  if (entry.meta.model) parts.push(entry.meta.model);
  if (entry.meta.loras?.length) parts.push(`${entry.meta.loras.length} LoRA`);
  if (typeof entry.meta.seed === "number") parts.push(`seed ${entry.meta.seed}`);
  if (typeof entry.meta.steps === "number") parts.push(`${entry.meta.steps} steps`);
  if (typeof entry.meta.cfg === "number") parts.push(`cfg ${entry.meta.cfg}`);
  if (entry.meta.sampler) parts.push(entry.meta.sampler);
  return parts.length ? parts.join(" · ") : "no how-it-was-made metadata";
}

export type GalleryFilter = "default" | "hidden" | "trash" | "all";

/**
 * The catalogue. Entries live in `index.json` beside the media, so a restart does
 * not lose folders, tags or hidden state, and `scan()` adopts files that appeared
 * while the app was not running (including anything ComfyUI wrote itself).
 */
export class MediaGallery {
  readonly mediaDir: string;
  readonly indexPath: string;
  #index: GalleryIndex;

  constructor(mediaDir: string) {
    this.mediaDir = mediaDir;
    this.indexPath = path.join(mediaDir, "index.json");
    this.#index = this.#read();
  }

  #read(): GalleryIndex {
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, "utf8")) as GalleryIndex;
      if (raw && Array.isArray(raw.entries)) {
        return {
          version: 1,
          folders: Array.isArray(raw.folders) && raw.folders.length ? raw.folders : [DEFAULT_FOLDER],
          entries: raw.entries.map((e) => ({
            ...e,
            tags: Array.isArray(e.tags) ? e.tags : [],
            folder: e.folder || DEFAULT_FOLDER,
            hidden: !!e.hidden,
            trashedAt: e.trashedAt ?? null,
            meta: e.meta ?? {},
          })),
        };
      }
    } catch {}
    return { version: 1, folders: [DEFAULT_FOLDER], entries: [] };
  }

  async save(): Promise<void> {
    await mkdir(this.mediaDir, { recursive: true });
    await writeFile(this.indexPath, `${JSON.stringify(this.#index, null, 2)}\n`, "utf8");
  }

  folders(): string[] {
    return [...this.#index.folders];
  }

  /** Folders keep the order the user put them in; a new one is appended. */
  setFolderOrder(names: string[]): string[] {
    const cleaned = names.map((n) => String(n).trim()).filter(Boolean);
    const known = new Set(cleaned);
    for (const folder of this.#index.folders) if (!known.has(folder)) cleaned.push(folder);
    for (const e of this.#index.entries) if (!known.has(e.folder)) cleaned.push(e.folder);
    this.#index.folders = [...new Set(cleaned)];
    return this.folders();
  }

  /** Adopt every media file present in the folder. No cap, by construction. */
  async scan(): Promise<{ added: number; total: number }> {
    let names: string[] = [];
    try {
      names = readdirSync(this.mediaDir).filter((n) => !n.startsWith(".") && n !== "index.json");
    } catch {
      return { added: 0, total: this.#index.entries.length };
    }
    const byFile = new Map(this.#index.entries.map((e) => [e.file, e]));
    let added = 0;
    for (const name of names) {
      const kind = mediaKindOf(name);
      if (!kind) continue;
      let size = 0;
      try {
        size = statSync(path.join(this.mediaDir, name)).size;
      } catch {
        continue;
      }
      const existing = byFile.get(name);
      if (existing) {
        existing.size = size;
        continue;
      }
      this.#index.entries.push({
        id: `gi_${randomUUID().slice(0, 8)}`,
        file: name,
        kind,
        size,
        addedAt: Date.now(),
        folder: DEFAULT_FOLDER,
        tags: [],
        hidden: false,
        trashedAt: null,
        meta: kind === "image" ? readImageMeta(path.join(this.mediaDir, name)) : {},
      });
      added += 1;
    }
    if (added) await this.save();
    return { added, total: this.#index.entries.length };
  }

  /**
   * Restore what ComfyUI saved in its own output folder: copy anything not yet in
   * the catalogue, with the metadata carried inside the file.
   */
  async importFromOutputs(outputsDir: string): Promise<{ imported: string[]; skipped: string[] }> {
    const imported: string[] = [];
    const skipped: string[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(outputsDir, { recursive: true } as never) as unknown as string[];
    } catch {
      return { imported, skipped: [outputsDir] };
    }
    await mkdir(this.mediaDir, { recursive: true });
    const known = new Set(this.#index.entries.map((e) => e.file));
    for (const rel of names) {
      if (typeof rel !== "string") continue;
      const name = path.basename(rel);
      const kind = mediaKindOf(name);
      if (!kind) continue;
      const src = path.join(outputsDir, rel);
      if (!existsSync(src) || !statSync(src).isFile()) continue;
      if (known.has(name)) {
        skipped.push(name);
        continue;
      }
      const dest = path.join(this.mediaDir, name);
      if (!existsSync(dest)) await copyFile(src, dest);
      this.#index.entries.push({
        id: `gi_${randomUUID().slice(0, 8)}`,
        file: name,
        kind,
        size: statSync(dest).size,
        addedAt: Date.now(),
        folder: DEFAULT_FOLDER,
        tags: [],
        hidden: false,
        trashedAt: null,
        meta: { ...(kind === "image" ? readImageMeta(dest) : {}), origin: "import" },
      });
      known.add(name);
      imported.push(name);
    }
    if (imported.length) await this.save();
    return { imported, skipped };
  }

  add(input: { file: string; meta?: GenerationMeta; tags?: string[]; folder?: string }): GalleryEntry {
    const kind = mediaKindOf(input.file);
    if (!kind) throw new Error(`${input.file} is not an image, video or audio file`);
    const folder = input.folder || DEFAULT_FOLDER;
    if (!this.#index.folders.includes(folder)) this.#index.folders.push(folder);
    let size = 0;
    try {
      size = statSync(path.join(this.mediaDir, input.file)).size;
    } catch {}
    const entry: GalleryEntry = {
      id: `gi_${randomUUID().slice(0, 8)}`,
      file: input.file,
      kind,
      size,
      addedAt: Date.now(),
      folder,
      tags: (input.tags ?? []).map((t) => String(t).trim()).filter(Boolean),
      hidden: false,
      trashedAt: null,
      meta: input.meta ?? (kind === "image" ? readImageMeta(path.join(this.mediaDir, input.file)) : {}),
    };
    this.#index.entries.push(entry);
    return entry;
  }

  get(id: string): GalleryEntry | undefined {
    return this.#index.entries.find((e) => e.id === id);
  }

  /**
   * The default view is what a person sees: not hidden, not trashed. The hidden
   * and trash filters are the only way to see those, and `all` shows everything.
   */
  list(options: { filter?: GalleryFilter; tag?: string; folder?: string } = {}): GalleryEntry[] {
    const filter = options.filter ?? "default";
    const tag = options.tag?.trim().toLowerCase();
    return this.#index.entries
      .filter((e) => {
        if (filter === "default") return !e.hidden && e.trashedAt === null;
        if (filter === "hidden") return e.hidden && e.trashedAt === null;
        if (filter === "trash") return e.trashedAt !== null;
        return true;
      })
      .filter((e) => (tag ? e.tags.some((t) => t.toLowerCase() === tag) : true))
      .filter((e) => (options.folder ? e.folder === options.folder : true))
      .sort((a, b) => b.addedAt - a.addedAt);
  }

  tagCounts(): Array<{ tag: string; count: number }> {
    const counts = new Map<string, number>();
    for (const e of this.#index.entries) {
      if (e.trashedAt !== null) continue;
      for (const t of e.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag));
  }

  hide(id: string, hidden = true): GalleryEntry {
    const entry = this.#require(id);
    entry.hidden = hidden;
    return entry;
  }

  setFolder(id: string, folder: string): GalleryEntry {
    const entry = this.#require(id);
    const name = String(folder).trim() || DEFAULT_FOLDER;
    if (!this.#index.folders.includes(name)) this.#index.folders.push(name);
    entry.folder = name;
    return entry;
  }

  setTags(id: string, tags: string[]): GalleryEntry {
    const entry = this.#require(id);
    entry.tags = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
    return entry;
  }

  addTag(id: string, tag: string): GalleryEntry {
    const entry = this.#require(id);
    const clean = String(tag).trim();
    if (clean && !entry.tags.includes(clean)) entry.tags.push(clean);
    return entry;
  }

  removeTag(id: string, tag: string): GalleryEntry {
    const entry = this.#require(id);
    entry.tags = entry.tags.filter((t) => t !== tag);
    return entry;
  }

  /** Trash is a state, not a deletion: the bytes stay until `remove`. */
  trash(id: string): GalleryEntry {
    const entry = this.#require(id);
    entry.trashedAt = Date.now();
    entry.hidden = false;
    return entry;
  }

  restore(id: string): GalleryEntry {
    const entry = this.#require(id);
    entry.trashedAt = null;
    entry.hidden = false;
    return entry;
  }

  /** Where the file is, for "open location". */
  locationOf(id: string): string {
    return path.join(this.mediaDir, this.#require(id).file);
  }

  /** Permanent: the file goes, and so does the row. */
  async remove(id: string): Promise<void> {
    const entry = this.#require(id);
    await rm(path.join(this.mediaDir, entry.file), { force: true });
    this.#index.entries = this.#index.entries.filter((e) => e.id !== id);
    await this.save();
  }

  #require(id: string): GalleryEntry {
    const entry = this.#index.entries.find((e) => e.id === id);
    if (!entry) throw new Error(`no gallery entry ${id}`);
    return entry;
  }
}

/** Read a gallery index for a workspace without constructing a store. */
export async function readGallery(mediaDir: string): Promise<GalleryIndex> {
  const raw = await readFile(path.join(mediaDir, "index.json"), "utf8").catch(() => "");
  if (!raw) return { version: 1, folders: [DEFAULT_FOLDER], entries: [] };
  try {
    return JSON.parse(raw) as GalleryIndex;
  } catch {
    return { version: 1, folders: [DEFAULT_FOLDER], entries: [] };
  }
}
