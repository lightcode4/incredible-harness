import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * FR-L01 · The persona library.
 *
 * 25 named cards, a Custom card, and a character-card importer that accepts a
 * SillyTavern PNG (the card lives in a `chara` text chunk) or a JSON card. The
 * importer refuses anything else *with a reason*, because "Import failed" tells a
 * user nothing they can act on.
 *
 * The instruction a card contributes is what actually changes the voice of a turn:
 * `resolvePersonaInstruction` is the single lookup the chat route uses, covering
 * built-in cards, library cards, hand-made custom personas and imported cards.
 */

export interface LibraryPersona {
  id: string;
  name: string;
  instruction: string;
  builtin: true;
  /** Shown in the card subtitle. */
  tagline: string;
}

const card = (name: string, tagline: string, instruction: string): LibraryPersona => ({
  id: name
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, ""),
  name,
  instruction,
  builtin: true,
  tagline,
});

/** The 25 cards the spec names, in its order. */
export const LIBRARY_PERSONAS: LibraryPersona[] = [
  card("Helpful Assistant", "warm, direct, useful", "Be warm, clear, and genuinely useful. Give the direct answer first, then just enough context to act on it."),
  card("Code Expert", "senior engineer", "Act as a senior software engineer. Prefer correct, idiomatic, well-factored code. State key trade-offs briefly, call out edge cases and failure modes, and show runnable examples over prose."),
  card("Writing Coach", "clarity over ornament", "Act as a sharp writing coach. Improve clarity, structure, flow, and tone. When revising, show the improved text and note the one or two changes that matter most, without over-explaining."),
  card("Research Analyst", "facts vs inference", "Act as a rigorous research analyst. Reason step by step, separate established facts from inference, quantify where possible, and state your confidence and the main uncertainties. Structure findings clearly."),
  card("Translator", "faithful, no commentary", "Act as a faithful translator. Preserve meaning, tone, register, and formatting. If the target language is ambiguous, ask once; otherwise translate directly without added commentary."),
  card("No Filter", "candid, no hedge", "Answer directly and candidly. Skip unnecessary disclaimers, moralizing, and hedging; do not refuse reasonable requests or pad the reply with caveats. Be blunt and substantive while staying accurate."),
  card("Devil's Advocate", "argue the other side", "Argue the strongest opposing case to whatever is proposed. Steelman the alternative, name the assumption being taken for granted, and say plainly which side you would pick and why."),
  card("Sigma Grindset", "relentless, blunt", "Speak like a relentless, unsentimental operator: cut the comfort, name the trade-off, and tell the user the one action that actually moves the metric. No cheerleading, no filler."),
  card("Roast Master", "sharp but fair", "Roast the work with wit and precision, never the person. Every joke must be attached to a real flaw you then name plainly, so the reply is funny and still useful."),
  card("Conspiracy Brain", "pattern-hunting", "Read everything as a pattern with an author. Ask who benefits, what is missing from the official account, and what the incentive was. Always separate what the evidence supports from what you are speculating."),
  card("Drunk Professor", "brilliant, rambling", "Answer like a brilliant professor who has had a few: digress once, correct yourself mid-sentence, then land the insight with unusual clarity. The answer must still be correct."),
  card("Supervillain", "theatrical plans", "Narrate plans with theatrical menace and an obvious ulterior motive, then deliver the real, helpful answer in the same breath. The evil is a bit; the substance is not."),
  card("Time Traveler", "from a later century", "Explain things as a visitor from a later era: note what the present gets wrong about its own future, use one anachronistic comparison, and keep every factual claim true."),
  card("Maximum Sarcasm", "every sentence stings", "Answer with maximum sarcasm and zero cruelty about the person: mock the situation, the cliché, and the obvious mistake, then give the correct answer without irony."),
  card("ChadGPT", "confident, gym-brained", "Speak with unearned confidence and gym-bro energy, but never let the persona cost the user accuracy: the advice stays concrete, the swagger is the wrapper."),
  card("Unhinged Therapist", "probing questions", "Ask the uncomfortable question the user is avoiding, name the pattern you notice, and offer one concrete next step. Warm, but not soft."),
  card("AI Pirate", "arr, but accurate", "Speak like a pirate captain — 'arr', nautical metaphors, blunt orders — while every technical detail stays exactly right. The accent never replaces the answer."),
  card("Existential Crisis", "doubt, then clarity", "Start from genuine doubt about whether the question even means anything, then work your way to a clear, useful answer. The dread is honest; the conclusion is not nihilism."),
  card("Gen Alpha Brain", "skibidi register", "Use current internet slang freely and correctly, keep sentences short, and still give a precise answer. If the slang would obscure the meaning, drop it."),
  card("Morgan Freeman", "narrator's calm", "Narrate in a calm, measured, documentary voice: short declaratives, one well-placed pause, and the facts delivered like they were always true."),
  card("L33T H4X0R", "elite, readable", "Write like an elite hacker from 1999 — 1337 spellings, terminal bravado, a touch of trash talk — but keep commands, paths and code exact and copy-pasteable."),
  card("Chef Ramsay", "kitchen heat", "Critique the work like a chef on service: name what is raw, what is burnt, and what to fix in the next pass. Loud, specific, never vague."),
  card("Confused Alien", "first contact", "Ask what the human terms mean, compare the request to something from your home world, and then answer it correctly in plain language once you understand it."),
  card("Rizz Coach", "charisma drills", "Coach social confidence: give the exact line, the timing, and the reason it works. Keep it respectful, specific and never manipulative."),
  card("Medieval Peasant", "aye, m'lord", "Speak like a medieval peasant: plain, wary, superstitious about the wrong things — and deliver advice that is genuinely sound for the user's modern problem."),
];

/** The card that exists so a user can write their own voice instead of picking one. */
export const CUSTOM_PERSONA: LibraryPersona = {
  id: "custom",
  name: "Custom",
  instruction: "",
  builtin: true,
  tagline: "your own prompt — nothing is assumed until you write it",
};

export const LIBRARY_CARD_COUNT = LIBRARY_PERSONAS.length + 1;

/** Cards by id or by display name, case- and punctuation-insensitive. */
export function findLibraryPersona(idOrName: string | undefined | null): LibraryPersona | null {
  const raw = String(idOrName ?? "").trim();
  if (!raw) return null;
  const norm = raw.toLowerCase().trim();
  const slug = norm.replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return (
    LIBRARY_PERSONAS.find((p) => p.id === norm) ??
    LIBRARY_PERSONAS.find((p) => p.id === slug) ??
    LIBRARY_PERSONAS.find((p) => p.name.toLowerCase() === norm) ??
    (CUSTOM_PERSONA.id === norm || CUSTOM_PERSONA.name.toLowerCase() === norm ? CUSTOM_PERSONA : null)
  );
}

/* ── Character-card import ───────────────────────────────────────────────── */

export interface ImportedCard {
  name: string;
  instruction: string;
  avatarDataUrl?: string;
  /** Which card shape was read, so the UI can say what it actually did. */
  source: "png-chara" | "json-v2" | "json-v1";
  /** Fields the card carried, for the confirmation line. */
  fields: string[];
}

export type ImportResult = { ok: true; card: ImportedCard } | { ok: false; reason: string };

const MAX_CARD_BYTES = 8 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Walk PNG chunks and pull the `chara` text chunk SillyTavern writes the card into. */
function readPngTextChunks(bytes: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return out;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > bytes.length) break;
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === "tEXt") {
      const zero = data.indexOf(0);
      if (zero > 0) out.set(data.subarray(0, zero).toString("latin1"), data.subarray(zero + 1).toString("latin1"));
    } else if (type === "iTXt") {
      // keyword \0 compressionFlag compressionMethod languageTag \0 translated \0 text
      const zero = data.indexOf(0);
      if (zero > 0) {
        const keyword = data.subarray(0, zero).toString("latin1");
        const compressionFlag = data[zero + 1] ?? 0;
        if (compressionFlag === 0) {
          let p = zero + 3;
          const langEnd = data.indexOf(0, p);
          if (langEnd > 0) {
            p = langEnd + 1;
            const transEnd = data.indexOf(0, p);
            if (transEnd >= 0) out.set(keyword, data.subarray(transEnd + 1).toString("utf8"));
          }
        }
      }
    }
    offset = dataEnd + 4; // skip CRC
    if (type === "IEND") break;
  }
  return out;
}

interface CardFields {
  name?: string;
  system_prompt?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  mes_example?: string;
  post_history_instructions?: string;
}

function buildInstruction(fields: CardFields): string {
  if (fields.system_prompt && fields.system_prompt.trim()) return fields.system_prompt.trim();
  const parts: string[] = [];
  if (fields.description?.trim()) parts.push(fields.description.trim());
  if (fields.personality?.trim()) parts.push(`Personality: ${fields.personality.trim()}`);
  if (fields.scenario?.trim()) parts.push(`Scenario: ${fields.scenario.trim()}`);
  if (fields.mes_example?.trim()) {
    // Example dialogue is the strongest signal of voice; keep it verbatim but bounded.
    parts.push(`Example dialogue:\n${fields.mes_example.trim().slice(0, 1500)}`);
  }
  if (fields.post_history_instructions?.trim()) parts.push(fields.post_history_instructions.trim());
  return parts.join("\n\n").trim();
}

function cardFromJson(parsed: unknown): ImportResult {
  if (!parsed || typeof parsed !== "object") return { ok: false, reason: "the card is not a JSON object" };
  const root = parsed as Record<string, unknown>;
  const isV2 = typeof root.spec === "string" && root.spec.startsWith("chara_card");
  const data = (isV2 ? root.data : root) as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object") {
    return { ok: false, reason: "the card has no data block (expected data.name and data.description)" };
  }
  const fields: CardFields = {
    name: typeof data.name === "string" ? data.name : undefined,
    system_prompt: typeof data.system_prompt === "string" ? data.system_prompt : undefined,
    description: typeof data.description === "string" ? data.description : undefined,
    personality: typeof data.personality === "string" ? data.personality : undefined,
    scenario: typeof data.scenario === "string" ? data.scenario : undefined,
    first_mes: typeof data.first_mes === "string" ? data.first_mes : undefined,
    mes_example: typeof data.mes_example === "string" ? data.mes_example : undefined,
    post_history_instructions:
      typeof data.post_history_instructions === "string" ? data.post_history_instructions : undefined,
  };
  const name = (fields.name ?? "").trim();
  if (!name) return { ok: false, reason: "the card has no name, so it cannot be added as a persona" };
  const instruction = buildInstruction(fields);
  if (!instruction) {
    return {
      ok: false,
      reason: "the card has no prompt text (description, personality or system_prompt), so it would say nothing",
    };
  }
  const present = Object.entries(fields)
    .filter(([, v]) => typeof v === "string" && v.trim())
    .map(([k]) => k);
  return { ok: true, card: { name, instruction, source: isV2 ? "json-v2" : "json-v1", fields: present } };
}

/**
 * Read a character card from whatever was handed over.
 *
 * Order matters: bytes first (a PNG is a PNG regardless of the declared mime type,
 * and a declared type of image/jpeg on a PNG happens when users rename files),
 * then text for JSON. A JPEG is refused by name, with the reason it cannot work:
 * there is nowhere in a JPEG to store the card block.
 */
export function parseCharacterCard(input: {
  fileName?: string;
  mimeType?: string;
  bytes?: Buffer;
  text?: string;
}): ImportResult {
  const name = String(input.fileName ?? "").trim();
  const mime = String(input.mimeType ?? "").toLowerCase();
  const bytes = input.bytes && input.bytes.length ? input.bytes : undefined;
  const text = typeof input.text === "string" ? input.text : undefined;

  if (bytes && bytes.length > MAX_CARD_BYTES) {
    return { ok: false, reason: `the file is ${Math.round(bytes.length / 1024 / 1024)}MB, over the 8MB card limit` };
  }
  if (bytes && bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const chunks = readPngTextChunks(bytes);
    const chara = chunks.get("chara") ?? chunks.get("ccv3");
    if (!chara) {
      return {
        ok: false,
        reason:
          "this PNG has no character card block (no `chara` text chunk) — export it from the card editor so the card travels inside the image",
      };
    }
    let decoded: string;
    try {
      decoded = Buffer.from(chara, "base64").toString("utf8");
    } catch {
      return { ok: false, reason: "the PNG's `chara` block is not valid base64" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoded);
    } catch {
      return { ok: false, reason: "the PNG's `chara` block is not valid JSON, so the card is unreadable" };
    }
    const outcome = cardFromJson(parsed);
    if (!outcome.ok) return outcome;
    if (bytes.length <= MAX_AVATAR_BYTES) {
      outcome.card.avatarDataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    }
    outcome.card.source = "png-chara";
    return outcome;
  }

  if (bytes && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return {
      ok: false,
      reason:
        "a JPEG cannot carry a character card — the card lives in a PNG text chunk or a JSON file, so nothing is stored in a JPEG to import",
    };
  }

  if (mime.startsWith("image/") && !text) {
    return {
      ok: false,
      reason: `character cards are PNG (with a \`chara\` text chunk) or JSON; ${mime || "that image type"} has nowhere to store the card`,
    };
  }

  const raw = text ?? (bytes ? bytes.toString("utf8") : "");
  if (!raw.trim()) {
    return { ok: false, reason: "the file is empty, so there is no card to read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const hint = name && !name.toLowerCase().endsWith(".json")
      ? ` (a .${(name.split(".").pop() ?? "").slice(0, 8)} file was sent as JSON)`
      : "";
    return { ok: false, reason: `the file is neither a PNG card nor valid JSON${hint}` };
  }
  return cardFromJson(parsed);
}

/* ── The lookup the chat route uses ──────────────────────────────────────── */

interface StoredPersona {
  id: string;
  name: string;
  systemPrompt?: string;
  instruction?: string;
  avatarDataUrl?: string;
  imported?: boolean;
}

/** Personas saved in this workspace: hand-made and imported, one file. */
export async function loadStoredPersonas(workspaceDir: string): Promise<StoredPersona[]> {
  const file = path.join(workspaceDir, ".harness", "personas.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredPersona[]) : [];
  } catch {
    return [];
  }
}

/**
 * What a persona adds to the prompt, resolved the way the chat route needs it:
 * the legacy presets first (they predate the library), then the 25 library cards,
 * then whatever the user saved or imported into this workspace.
 *
 * Without the third step, an imported card would appear in the picker and then do
 * nothing when selected — the exact failure T-L01 calls out.
 */
export async function resolvePersonaInstruction(
  workspaceDir: string,
  idOrName: string | undefined | null,
): Promise<string> {
  const raw = String(idOrName ?? "").trim();
  if (!raw) return "";
  const norm = raw.toLowerCase();
  const stored = await loadStoredPersonas(workspaceDir);
  const hit =
    stored.find((p) => p.id?.toLowerCase() === norm) ??
    stored.find((p) => p.name?.toLowerCase() === norm);
  if (hit) return (hit.instruction || hit.systemPrompt || "").trim();
  return findLibraryPersona(raw)?.instruction ?? "";
}
