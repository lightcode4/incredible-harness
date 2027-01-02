/**
 * FR-L04 · Extraction cadence.
 *
 * Auto-extraction is a *second, hidden* completion: the reply the user reads is
 * finished before it runs, so the cost is time and memory bandwidth, never money
 * the user has to think about. It fires every third turn by default, can be
 * stretched, can be turned off, and outside Agent Mode it is off unless the user
 * says otherwise — an unattended background call in a plain chat is a surprise,
 * and surprises are not a feature.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export type CadenceMode = "off" | "everyThird" | "everyN";

export interface ExtractionCadence {
  mode: CadenceMode;
  /** Only meaningful for everyN. */
  everyN?: number;
  /** Whether it may run outside Agent Mode. Default false. */
  outsideAgentMode?: boolean;
}

export const DEFAULT_CADENCE: ExtractionCadence = { mode: "everyThird", outsideAgentMode: false };
export const CADENCE_MIN_N = 2;
export const CADENCE_MAX_N = 50;

/** The sentence the card shows. Time and memory, explicitly not money. */
export function describeCadence(c: ExtractionCadence): string {
  const scope = c.outsideAgentMode ? "in any chat" : "in Agent Mode only";
  if (c.mode === "off") return "Extraction is off: nothing is written to memory behind your back.";
  if (c.mode === "everyN") {
    return `Extraction runs every ${c.everyN ?? 3} turns, ${scope}. The second call costs time and memory, not money — it runs after your reply is already on screen.`;
  }
  return `Extraction runs every third turn, ${scope}. The second call costs time and memory, not money — it runs after your reply is already on screen.`;
}

export function everyTurns(c: ExtractionCadence): number {
  if (c.mode === "off") return 0;
  if (c.mode === "everyN") return c.everyN ?? 3;
  return 3;
}

export function validateCadence(input: unknown): ExtractionCadence {
  if (!input || typeof input !== "object") throw new Error("cadence must be an object");
  const raw = input as Record<string, unknown>;
  const mode = raw.mode;
  if (mode !== "off" && mode !== "everyThird" && mode !== "everyN") {
    throw new Error("mode must be off, everyThird or everyN");
  }
  const out: ExtractionCadence = { mode, outsideAgentMode: raw.outsideAgentMode === true };
  if (mode === "everyN") {
    const n = raw.everyN;
    if (typeof n !== "number" || !Number.isFinite(n)) throw new Error("everyN must be a number");
    if (n < CADENCE_MIN_N || n > CADENCE_MAX_N) {
      throw new Error(`everyN must be between ${CADENCE_MIN_N} and ${CADENCE_MAX_N}`);
    }
    out.everyN = Math.round(n);
  }
  return out;
}

export interface ExtractionPlan {
  run: boolean;
  reason: string;
  /** Which completed assistant turn triggered it. */
  turn: number;
  everyTurns: number;
  cost: "time and memory";
  prompt: string;
}

export const EXTRACTION_PROMPT_PREFIX = [
  "You are the memory extractor for one chat turn. Read the exchange and return at most three facts worth remembering.",
  "Output only a JSON array; no prose, no code fence. Each item: {\"fact\": string, \"category\": \"preference\"|\"decision\"|\"architecture\"|\"constraint\"|\"fact\", \"confidence\": 0..1}.",
  "A fact is durable and reusable: a stated preference, a decision with its reason, a constraint, an architectural choice.",
  "Do not record one-off task details, restatements of the question, or anything the user did not actually assert.",
  "If nothing qualifies, output [].",
].join("\n");

/**
 * Decide whether this turn fires the hidden call.
 *
 * `assistantTurns` counts completed assistant replies in this session, including
 * this one: with every-third cadence, turns 3, 6, 9 fire.
 */
export function planExtraction(input: {
  assistantTurns: number;
  cadence: ExtractionCadence;
  agentMode: boolean;
}): ExtractionPlan {
  const cadence = input.cadence;
  const n = everyTurns(cadence);
  const base = { run: false, turn: input.assistantTurns, everyTurns: n, cost: "time and memory" as const, prompt: "" };
  if (n === 0 || cadence.mode === "off") {
    return { ...base, reason: "extraction is switched off" };
  }
  if (!input.agentMode && !cadence.outsideAgentMode) {
    return { ...base, reason: "outside Agent Mode, and extraction is limited to Agent Mode" };
  }
  if (!Number.isFinite(input.assistantTurns) || input.assistantTurns < 1) {
    return { ...base, reason: "no completed turn yet" };
  }
  if (input.assistantTurns % n !== 0) {
    return {
      ...base,
      reason: `turn ${input.assistantTurns} is not a multiple of ${n}; next at turn ${Math.ceil(input.assistantTurns / n) * n}`,
    };
  }
  return {
    run: true,
    reason: `turn ${input.assistantTurns} is a multiple of ${n}`,
    turn: input.assistantTurns,
    everyTurns: n,
    cost: "time and memory",
    prompt: EXTRACTION_PROMPT_PREFIX,
  };
}

export interface ExtractedFact {
  fact: string;
  category: "preference" | "decision" | "architecture" | "constraint" | "fact";
  confidence: number;
}

const CATEGORIES = new Set(["preference", "decision", "architecture", "constraint", "fact"]);

/**
 * Parse the extractor's answer. Tolerant of a code fence because models add one
 * whether or not they were told not to; strict about everything else, and it
 * returns [] rather than inventing a fact from prose.
 */
export function parseExtractedFacts(text: string, limit = 3): ExtractedFact[] {
  const stripped = String(text || "")
    .replace(/^\s*```(?:json)?/i, "")
    .replace(/```\s*$/, "")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: ExtractedFact[] = [];
  for (const row of parsed) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const fact = typeof r.fact === "string" ? r.fact.trim().replace(/\s+/g, " ") : "";
    if (!fact || fact.length < 8) continue;
    const category = typeof r.category === "string" && CATEGORIES.has(r.category) ? (r.category as ExtractedFact["category"]) : "fact";
    const confidence =
      typeof r.confidence === "number" && Number.isFinite(r.confidence)
        ? Math.max(0, Math.min(1, r.confidence))
        : 0.5;
    out.push({ fact: fact.slice(0, 320), category, confidence });
    if (out.length >= limit) break;
  }
  return out;
}

export function extractionCadencePath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "extraction-cadence.json");
}

export class CadenceStore {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  path(): string {
    return extractionCadencePath(this.workspaceDir);
  }

  async get(): Promise<ExtractionCadence> {
    try {
      const raw = JSON.parse(await readFile(this.path(), "utf8")) as unknown;
      return validateCadence(raw);
    } catch {
      return { ...DEFAULT_CADENCE };
    }
  }

  async set(input: unknown): Promise<ExtractionCadence> {
    const next = validateCadence(input);
    const file = this.path();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await rename(tmp, file);
    return next;
  }
}
