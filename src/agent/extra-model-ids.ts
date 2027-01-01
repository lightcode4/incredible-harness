import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * FR-D13 · Extra model IDs.
 *
 * A server can serve a model it does not advertise — a freshly pulled Ollama
 * tag, an `--alias` on llama.cpp, a gateway that hides part of its catalogue.
 * Without a way to type the id in, that model is unreachable no matter how many
 * tokens it can produce.
 *
 * Two rules keep this honest:
 *
 *   1. The listing merge is additive and non-destructive: a manual id appears
 *      *beside* what the server reported and is marked `manual`, so the picker
 *      never claims the server serves it and a dead id is visibly the user's.
 *   2. An id is validated as a single token (`my-org/my-model`, `qwen3:8b`,
 *      `meta-llama/Llama-3-8B`). Whitespace, quotes and control characters are
 *      refused — they would land in a JSON body unquoted-looking or split an
 *      argument, and "the id is just a string" is how that becomes a request
 *      forgery.
 */

export interface ExtraModelId {
  id: string;
  provider: string;
  label?: string;
  addedAt: string;
}

export interface ExtraModelStore {
  v: 1;
  /** provider -> ids, in the order the user added them. */
  providers: Record<string, ExtraModelId[]>;
}

export const EMPTY_EXTRA_MODELS: ExtraModelStore = { v: 1, providers: {} };

/** Provider names this store accepts (the engines the app can talk to by id). */
export const KNOWN_PROVIDERS = [
  "ollama",
  "lmstudio",
  "llamacpp",
  "mlx",
  "vllm",
  "openai",
  "openrouter",
  "groq",
  "together",
  "custom",
] as const;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export function extraModelIdsFile(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".lightcode4", "extra-model-ids.json");
}

export class ExtraModelIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtraModelIdError";
  }
}

export function normalizeProvider(provider: string): string {
  const p = String(provider ?? "").trim().toLowerCase();
  if (!p) throw new ExtraModelIdError("provider is required, e.g. ollama");
  if (p === "lm-studio") return "lmstudio";
  if (p === "llama.cpp") return "llamacpp";
  return p;
}

/**
 * Validate a hand-typed model id. Deliberately strict: one token, no whitespace,
 * no quotes or newlines, no leading punctuation.
 */
export function validateModelId(raw: string): string {
  const id = String(raw ?? "").trim();
  if (!id) throw new ExtraModelIdError("model id is required, e.g. my-org/my-model");
  if (/\s/.test(id)) throw new ExtraModelIdError("model id must not contain whitespace");
  if (!ID_PATTERN.test(id)) {
    throw new ExtraModelIdError(
      "model id may only contain letters, digits, and . _ : / @ + - (starting with a letter or digit)",
    );
  }
  return id;
}

export async function loadExtraModelIds(file: string = extraModelIdsFile()): Promise<ExtraModelStore> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<ExtraModelStore>;
    const providers: Record<string, ExtraModelId[]> = {};
    if (parsed && typeof parsed === "object" && parsed.providers && typeof parsed.providers === "object") {
      for (const [provider, list] of Object.entries(parsed.providers)) {
        if (!Array.isArray(list)) continue;
        const rows: ExtraModelId[] = [];
        for (const entry of list) {
          if (!entry || typeof entry !== "object") continue;
          const e = entry as unknown as Record<string, unknown>;
          if (typeof e.id !== "string") continue;
          try {
            rows.push({
              id: validateModelId(e.id),
              provider,
              ...(typeof e.label === "string" && e.label.trim() ? { label: e.label.trim() } : {}),
              addedAt: typeof e.addedAt === "string" ? e.addedAt : new Date(0).toISOString(),
            });
          } catch {
            // A corrupt row is dropped rather than failing the whole store.
          }
        }
        if (rows.length) providers[provider] = rows;
      }
    }
    return { v: 1, providers };
  } catch {
    return { v: 1, providers: {} };
  }
}

export async function saveExtraModelIds(store: ExtraModelStore, file: string = extraModelIdsFile()): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

export interface AddExtraModelOptions {
  provider: string;
  id: string;
  label?: string;
  file?: string;
  now?: () => Date;
}

/** Add an id for a provider. Adding the same id twice is a no-op, not an error. */
export async function addExtraModelId(options: AddExtraModelOptions): Promise<ExtraModelStore> {
  const provider = normalizeProvider(options.provider);
  const id = validateModelId(options.id);
  const file = options.file ?? extraModelIdsFile();
  const store = await loadExtraModelIds(file);
  const list = store.providers[provider] ?? [];
  if (list.some((entry) => entry.id === id)) return store;
  list.push({
    id,
    provider,
    ...(options.label?.trim() ? { label: options.label.trim() } : {}),
    addedAt: (options.now ?? (() => new Date()))().toISOString(),
  });
  store.providers[provider] = list;
  await saveExtraModelIds(store, file);
  return store;
}

export async function removeExtraModelId(options: {
  provider: string;
  id: string;
  file?: string;
}): Promise<{ store: ExtraModelStore; removed: boolean }> {
  const provider = normalizeProvider(options.provider);
  const file = options.file ?? extraModelIdsFile();
  const store = await loadExtraModelIds(file);
  const list = store.providers[provider] ?? [];
  const next = list.filter((entry) => entry.id !== options.id.trim());
  const removed = next.length !== list.length;
  if (next.length) store.providers[provider] = next;
  else delete store.providers[provider];
  if (removed) await saveExtraModelIds(store, file);
  return { store, removed };
}

export function extraIdsFor(store: ExtraModelStore, provider: string): string[] {
  const key = normalizeProvider(provider);
  return (store.providers[key] ?? []).map((entry) => entry.id);
}

export interface MergedModel {
  id: string;
  /** `server` = the engine listed it; `manual` = the user typed it in. */
  source: "server" | "manual";
  label?: string;
}

/**
 * Merge a server's advertised models with the user's manual ids for that
 * provider: advertised first, in the server's order, then manual ones.
 */
export function mergeModelList(
  provider: string,
  advertised: string[],
  store: ExtraModelStore,
): MergedModel[] {
  const out: MergedModel[] = [];
  const seen = new Set<string>();
  for (const id of advertised) {
    const clean = String(id ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push({ id: clean, source: "server" });
  }
  let key: string;
  try {
    key = normalizeProvider(provider);
  } catch {
    return out;
  }
  for (const entry of store.providers[key] ?? []) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push({ id: entry.id, source: "manual", ...(entry.label ? { label: entry.label } : {}) });
  }
  return out;
}

export interface ServerWithModels {
  name: string;
  models: string[];
}

/**
 * Apply the merge across every probed server, and attach the manual ids so the
 * UI can show and remove them without re-reading the file.
 */
export function mergeServersWithExtraIds<T extends ServerWithModels>(
  servers: T[],
  store: ExtraModelStore,
): Array<T & { models: string[]; manualModels: string[] }> {
  return servers.map((server) => {
    const merged = mergeModelList(server.name, server.models, store);
    return {
      ...server,
      models: merged.map((m) => m.id),
      manualModels: merged.filter((m) => m.source === "manual").map((m) => m.id),
    };
  });
}
