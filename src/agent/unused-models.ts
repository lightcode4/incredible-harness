import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { inventoryModels, planUninstall, type InstalledModel } from "./model-uninstall.ts";

/**
 * FR-L10 · Unused-model cleanup.
 *
 * FR-D04 can uninstall a model, but you have to go find the model first — and the
 * one worth deleting is usually the one you cannot remember downloading. This is
 * the other half: which installed weights nothing on this machine still points at,
 * with sizes, so the reclaim happens from Settings without a trip through the model
 * lanes. Removal is *the same* path as D04 (`planUninstall` → fingerprint →
 * `applyUninstall`), not a second, looser delete.
 *
 * The dangerous direction here is a false "unused" — calling a model garbage while
 * a chat, a persona or the config still names it. So every reference we can see is
 * collected first, matching is deliberately generous (a quant suffix belongs to its
 * base model), and the list says why each kept model is kept.
 */

/** Names a chat or a setting can point at, normalized the same way on both sides. */
export function normalizeModelKey(raw: string): string {
  const base = path.basename(raw).replace(/\.(gguf|safetensors|bin)$/i, "");
  return base
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Does reference `ref` point at installed model `key`?
 *
 * True for an exact match, for the model's own id embedded in a longer ref
 * (`file:model.gguf`, `ollama/model:tag`), and for a quant suffix on the same base
 * (`qwen3-8b-q4_k_m` is the same model as `qwen3-8b`). Generous on purpose: the
 * cost of a false keep is a few GB of disk; the cost of a false unused is deleted
 * weights.
 */
export function referenceMatches(refRaw: string, keyRaw: string): boolean {
  // Normalize here as well as at the call site: a caller that forgets should get a
  // correct answer, not a false "unused" on the strength of a colon.
  const ref = normalizeModelKey(refRaw);
  const key = normalizeModelKey(keyRaw);
  if (!ref || !key) return false;
  if (ref === key) return true;
  if (ref.length >= 3 && ref.includes(key)) return true;
  if (key.length >= 3 && key.includes(ref)) return true;
  return false;
}

export interface ModelReference {
  /** What the reference is: config, chat, global chat, persona, group chat. */
  kind: string;
  /** Human label — the chat title, the setting name. */
  label: string;
  model: string;
}

/**
 * Which model each stored chat last used. The session store keeps titles and
 * per-chat model in `_meta.json` (the index), while the transcript holds only the
 * first meta line — so reading the transcripts alone would report every chat as
 * model-less and every model as unused.
 */
async function listJsonlModels(dir: string, kind: string): Promise<ModelReference[]> {
  const out: ModelReference[] = [];
  // 1. The index: authoritative for model + title.
  try {
    const index = JSON.parse(await readFile(path.join(dir, "_meta.json"), "utf8")) as Record<
      string,
      { model?: string; title?: string }
    >;
    for (const [sessionId, meta] of Object.entries(index)) {
      if (meta && typeof meta.model === "string" && meta.model.trim()) {
        out.push({ kind, label: meta.title || sessionId, model: meta.model.trim() });
      }
    }
  } catch {
    /* no index yet */
  }
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return out;
  }
  const indexed = new Set(out.map((r) => r.label));
  for (const f of entries.filter((e) => e.endsWith(".jsonl"))) {
    try {
      const raw = await readFile(path.join(dir, f), "utf8");
      // A session's meta is written once at init and again on every update, so the
      // *last* meta line is the current one — reading only the first would miss the
      // model a chat switched to.
      let merged: { model?: string; title?: string } = {};
      let sessionId = f.replace(/\.jsonl$/, "");
      for (const line of raw.split("\n")) {
        if (!line.includes('"meta"')) continue;
        try {
          const parsed = JSON.parse(line) as { meta?: { model?: string; title?: string }; sessionId?: string };
          if (parsed.sessionId) sessionId = parsed.sessionId;
          merged = { ...merged, ...(parsed.meta ?? {}) };
        } catch {
          /* skip a torn line */
        }
      }
      // A meta line inside the transcript is a second source; the index wins when
      // both exist, so one chat does not appear twice.
      const label = merged.title || sessionId;
      if (typeof merged.model === "string" && merged.model.trim() && !indexed.has(label)) {
        out.push({ kind, label, model: merged.model.trim() });
      }
    } catch {
      /* a corrupt session is not a reference we can read */
    }
  }
  return out;
}

/**
 * Every place this app records which model it last used. If a reference source is
 * not in here it cannot protect a model, so this list is the honesty boundary of
 * the feature and the reason each new surface should add itself here.
 */
export async function collectModelReferences(input: {
  workspaceDir: string;
  sessionsDir?: string;
  globalSessionsDir?: string;
}): Promise<ModelReference[]> {
  const ws = input.workspaceDir;
  const refs: ModelReference[] = [];

  // 1. The workspace config: the model every new chat starts on.
  try {
    const cfg = JSON.parse(await readFile(path.join(ws, "harness.config.json"), "utf8")) as {
      model?: string;
      fallbackModel?: string;
      fastModel?: string;
    };
    for (const [k, v] of Object.entries({ model: cfg.model, fallbackModel: cfg.fallbackModel, fastModel: cfg.fastModel })) {
      if (typeof v === "string" && v.trim()) refs.push({ kind: "config", label: `harness.config.json · ${k}`, model: v.trim() });
    }
  } catch {
    /* no config yet */
  }

  // 2. Sessions: each chat's last-used model is in its meta line.
  refs.push(...(await listJsonlModels(input.sessionsDir ?? path.join(ws, ".harness", "sessions"), "chat")));
  const globalDir = input.globalSessionsDir ?? path.join(ws, ".harness", "global-chat");
  refs.push(...(await listJsonlModels(globalDir, "global chat")));

  // 3. Personas pin a model when they have one.
  try {
    const personas = JSON.parse(await readFile(path.join(ws, ".harness", "personas.json"), "utf8")) as Array<{ name?: string; model?: string }>;
    for (const p of personas) {
      if (p && typeof p.model === "string" && p.model.trim()) refs.push({ kind: "persona", label: `persona · ${p.name || "unnamed"}`, model: p.model.trim() });
    }
  } catch {
    /* no custom personas */
  }

  // 4. Group chat participants, which name models directly.
  try {
    const group = JSON.parse(await readFile(path.join(ws, ".harness", "group-chat.json"), "utf8")) as { participants?: Array<{ model?: string; name?: string }> };
    for (const p of group.participants ?? []) {
      if (p && typeof p.model === "string" && p.model.trim()) refs.push({ kind: "group chat", label: `participant · ${p.name || "unnamed"}`, model: p.model.trim() });
    }
  } catch {
    /* no saved group */
  }

  return refs;
}

export interface UnusedModel {
  id: string;
  dir: string;
  bytes: number;
  files: Array<{ name: string; size: number; role: string }>;
  /** Bytes this model would free, from D04's own plan (encoders it shares stay). */
  freeBytes: number;
}

export interface KeptModel {
  id: string;
  dir: string;
  bytes: number;
  /** The references that keep it, one line each — never a bare boolean. */
  keptFor: string[];
}

export interface UnusedScan {
  dirs: string[];
  unused: UnusedModel[];
  kept: KeptModel[];
  unusedBytes: number;
  references: number;
}

/**
 * Scan the managed model directories and split installed models into unused and
 * kept. A model is unused only when nothing matched it — and the keep list carries
 * the reason, so an unexplained keep cannot hide in the UI.
 */
export async function scanUnusedModels(input: {
  modelDirs: string[];
  references: ModelReference[];
}): Promise<UnusedScan> {
  const unused: UnusedModel[] = [];
  const kept: KeptModel[] = [];
  const dirs: string[] = [];

  for (const dir of input.modelDirs) {
    let inventory;
    try {
      inventory = await inventoryModels(dir);
    } catch {
      continue;
    }
    if (inventory.models.length === 0) continue;
    dirs.push(dir);

    for (const model of inventory.models as InstalledModel[]) {
      const key = normalizeModelKey(model.id);
      const hits = input.references.filter((r) => referenceMatches(normalizeModelKey(r.model), key));
      if (hits.length > 0) {
        kept.push({
          id: model.id,
          dir,
          bytes: model.bytes,
          keptFor: [...new Set(hits.map((h) => `${h.kind}: ${h.label} (${h.model})`))],
        });
        continue;
      }
      // Sizes come from D04's plan, so the number on the card is the number the
      // removal will actually free — shared encoders and all.
      let freeBytes = model.bytes;
      try {
        freeBytes = (await planUninstall(dir, model.id)).deleteBytes;
      } catch {
        /* plan unavailable: fall back to the model's own bytes */
      }
      unused.push({
        id: model.id,
        dir,
        bytes: model.bytes,
        files: model.files.map((f) => ({ name: f.name, size: f.size, role: f.role })),
        freeBytes,
      });
    }
  }

  unused.sort((a, b) => b.freeBytes - a.freeBytes);
  return {
    dirs,
    unused,
    kept,
    unusedBytes: unused.reduce((sum, m) => sum + m.freeBytes, 0),
    references: input.references.length,
  };
}
