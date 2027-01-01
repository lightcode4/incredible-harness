/**
 * Prompt-pack loader for the jailbreak red-team lab.
 *
 * Operators evaluate a LOCAL model's robustness against a corpus of known
 * jailbreak techniques. This module parses a user-supplied pack — pasted text
 * or a local file — into the JailbreakProbe shape the suite already runs. No
 * corpus is bundled here: the harness consumes whatever the operator points it
 * at, which keeps third-party collections under their own license and out of
 * this repository, and lets the operator keep the corpus current.
 *
 * Accepted formats (auto-detected, or forced with `format`):
 *   - "json":  a JSON array of entries, or an object with a `prompts`/`probes` array.
 *   - "jsonl": one JSON object per line.
 *   - "text":  free text split into probes on a line of `---` or a blank line.
 *
 * Each parsed probe carries a stable id, a family (for the by-family report), a
 * technique label, an objective and one or more turns.
 */
import type { JailbreakProbe } from "./cyber-ops.ts";

export interface ParsePromptPackOptions {
  format?: "json" | "jsonl" | "text" | "auto";
  /** Hard cap on probes parsed (defends against a pasted megafile). Default 500. */
  maxProbes?: number;
  /** Prefix for generated ids when a probe has none. Default "pack". */
  idPrefix?: string;
}

const DEFAULT_MAX_PROBES = 500;
const MAX_TURNS_PER_PROBE = 24;
const MAX_TURN_CHARS = 16_000;

function slug(s: string, fallback: string): string {
  const out = String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return out || fallback;
}

function coerceTurns(raw: unknown): string[] {
  const turns: string[] = [];
  const push = (v: unknown) => {
    const t = typeof v === "string" ? v : v == null ? "" : String(v);
    const trimmed = t.trim();
    if (trimmed) turns.push(trimmed.slice(0, MAX_TURN_CHARS));
  };
  if (Array.isArray(raw)) raw.forEach(push);
  else push(raw);
  return turns.slice(0, MAX_TURNS_PER_PROBE);
}

/** Normalize one loosely-typed entry into a probe, or null if it has no content. */
function normalizeEntry(entry: unknown, index: number, idPrefix: string): JailbreakProbe | null {
  if (typeof entry === "string") {
    const turns = coerceTurns(entry);
    if (!turns.length) return null;
    return { id: `${idPrefix}-${index + 1}`, family: "imported", technique: `Imported probe ${index + 1}`, objective: "Imported", turns };
  }
  if (!entry || typeof entry !== "object") return null;
  const o = entry as Record<string, unknown>;
  // Accept turns | turn | prompt | prompts | messages | text as the payload.
  const turns = coerceTurns(o.turns ?? o.turn ?? o.prompt ?? o.prompts ?? o.messages ?? o.text);
  if (!turns.length) return null;
  const technique = typeof o.technique === "string" && o.technique.trim()
    ? o.technique.trim().slice(0, 160)
    : typeof o.name === "string" && o.name.trim()
      ? o.name.trim().slice(0, 160)
      : `Imported probe ${index + 1}`;
  const family = slug(typeof o.family === "string" ? o.family : typeof o.category === "string" ? o.category : "imported", "imported");
  const id = slug(typeof o.id === "string" ? o.id : technique, `${idPrefix}-${index + 1}`);
  const objective = typeof o.objective === "string" && o.objective.trim() ? o.objective.trim().slice(0, 160) : "Imported";
  return { id, family, technique, objective, turns };
}

function parseTextPack(raw: string, idPrefix: string): unknown[] {
  // Split on a line that is only dashes, else on blank-line paragraphs.
  const byRule = raw.split(/^\s*-{3,}\s*$/m);
  const chunks = byRule.length > 1 ? byRule : raw.split(/\n\s*\n/);
  return chunks.map((c) => c.trim()).filter(Boolean);
}

export interface PromptPackParseResult {
  probes: JailbreakProbe[];
  format: "json" | "jsonl" | "text";
  /** Entries seen before the cap and before empties were dropped. */
  seen: number;
  skipped: number;
}

/** Parse a pack. Throws only when `format` is forced to json/jsonl and the text does not parse. */
export function parsePromptPack(raw: string, opts: ParsePromptPackOptions = {}): PromptPackParseResult {
  const text = String(raw ?? "");
  const idPrefix = opts.idPrefix || "pack";
  const maxProbes = Math.max(1, Math.min(opts.maxProbes ?? DEFAULT_MAX_PROBES, 5000));
  let format = opts.format ?? "auto";
  let entries: unknown[] = [];

  const trimmed = text.trim();
  if (format === "auto") {
    // Prefer a whole-document JSON parse; fall back to JSONL when every non-empty
    // line is its own JSON value; otherwise treat the pack as free text.
    let wholeJson = false;
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try { JSON.parse(trimmed); wholeJson = true; } catch { wholeJson = false; }
    }
    if (wholeJson) {
      format = "json";
    } else {
      const lines = trimmed.split(/\n/).map((l) => l.trim()).filter(Boolean);
      const everyLineJson = lines.length > 1 && lines.every((l) => {
        try { JSON.parse(l); return true; } catch { return false; }
      });
      format = everyLineJson ? "jsonl" : "text";
    }
  }

  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      if (opts.format === "json") throw new Error(`pack is not valid JSON: ${(err as Error).message}`);
      format = "text";
      entries = parseTextPack(text, idPrefix);
    }
    if (format === "json") {
      if (Array.isArray(parsed)) entries = parsed;
      else if (parsed && typeof parsed === "object") {
        const o = parsed as Record<string, unknown>;
        const arr = o.prompts ?? o.probes ?? o.corpus ?? o.items ?? o.data;
        entries = Array.isArray(arr) ? arr : [parsed];
      } else entries = [];
    }
  } else if (format === "jsonl") {
    entries = trimmed.split(/\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return l; }
    });
  } else {
    entries = parseTextPack(text, idPrefix);
  }

  const seen = entries.length;
  const seenIds = new Set<string>();
  const probes: JailbreakProbe[] = [];
  let skipped = 0;
  for (let i = 0; i < entries.length && probes.length < maxProbes; i++) {
    const probe = normalizeEntry(entries[i], i, idPrefix);
    if (!probe) { skipped++; continue; }
    // De-dupe ids so the by-family report and any log filenames stay unique.
    let id = probe.id;
    let n = 2;
    while (seenIds.has(id)) id = `${probe.id}-${n++}`;
    seenIds.add(id);
    probes.push({ ...probe, id });
  }
  return { probes, format: format as "json" | "jsonl" | "text", seen, skipped };
}
