/**
 * FR-L11 · Prompt assistant and references.
 *
 * Two things the Create surface was missing: a way to have your prompt rewritten
 * before rendering, and a visible "Reference images?" entry point instead of a
 * drop zone nobody could find.
 *
 * The rewrite is deterministic. It reads the prompt for the slots an image prompt
 * needs — subject, medium, composition, light, and the things that must not appear
 * — keeps every word the user wrote, and adds only the slots that are empty, as a
 * labelled block the user can edit. That is honest: it is an editor, not a second
 * model guessing at intent. Where a provider is configured the route can hand the
 * same slot list to it, but the deterministic version is what always runs, so the
 * button never silently does nothing.
 */

export type CreateLane = "cutout" | "enhance" | "extend" | "scene" | "sound" | "threeD" | "character" | "video";

export interface AssistSlot {
  id: "subject" | "medium" | "composition" | "light" | "exclude";
  label: string;
  /** What the assistant says when the slot is empty. */
  suggestion: string;
  /** Whether this slot matters for the lane. */
  lanes: CreateLane[];
}

export const ASSIST_SLOTS: AssistSlot[] = [
  {
    id: "subject",
    label: "Subject",
    suggestion: "the one thing the frame is about, with its state or action",
    lanes: ["scene", "character", "video", "cutout", "enhance", "extend"],
  },
  {
    id: "medium",
    label: "Medium",
    suggestion: "photograph, ink drawing, 3D render — or the sound's material for audio lanes",
    lanes: ["scene", "character", "video", "sound", "threeD"],
  },
  {
    id: "composition",
    label: "Composition",
    suggestion: "shot size, angle and where the subject sits in frame",
    lanes: ["scene", "character", "video", "extend"],
  },
  {
    id: "light",
    label: "Light",
    suggestion: "time of day, source and direction",
    lanes: ["scene", "character", "video"],
  },
  {
    id: "exclude",
    label: "Exclude",
    suggestion: "what must not appear — text, extra limbs, a watermark",
    lanes: ["scene", "character", "video", "cutout", "enhance"],
  },
];

const SLOT_PATTERNS: Record<AssistSlot["id"], RegExp> = {
  subject: /\b(subject|who|a man|a woman|a cat|a dog|portrait|close-up of)\b/i,
  medium: /\b(photo|photograph|oil|ink|watercolour|watercolor|render|3d|cinematic|analogue|film|pencil|sound|audio|music)\b/i,
  composition: /\b(wide|close[- ]?up|medium shot|low angle|high angle|from above|rule of thirds|centred|centered|symmetr)/i,
  light: /\b(light|lighting|backlit|golden hour|dusk|dawn|neon|shadow|rim|sunset|sunrise|noir)\b/i,
  exclude: /\b(no text|without text|avoid|exclude|not include|no watermark|no logo)\b/i,
};

export interface PromptAssistResult {
  original: string;
  rewritten: string;
  /** Slots the prompt already covers. */
  filled: AssistSlot["id"][];
  /** Slots the assistant added, and what it said. */
  added: Array<{ id: AssistSlot["id"]; label: string; text: string }>;
  /** Every sentence of the original survives: this is an editor, not a filter. */
  preservedOriginal: boolean;
  empty: boolean;
  note: string;
}

/** Which slots this lane actually uses, so a Sound lane is not asked for lighting. */
export function slotsForLane(lane: CreateLane): AssistSlot[] {
  return ASSIST_SLOTS.filter((s) => s.lanes.includes(lane));
}

export function assistPrompt(prompt: string, lane: CreateLane = "scene"): PromptAssistResult {
  const original = String(prompt ?? "").trim();
  const slots = slotsForLane(lane);
  if (!original) {
    return {
      original,
      rewritten: "",
      filled: [],
      added: [],
      preservedOriginal: true,
      empty: true,
      note: "Nothing to rewrite yet — describe the subject first, then ask again.",
    };
  }
  const filled: AssistSlot["id"][] = [];
  const added: PromptAssistResult["added"] = [];
  for (const slot of slots) {
    if (SLOT_PATTERNS[slot.id].test(original)) {
      filled.push(slot.id);
      continue;
    }
    added.push({ id: slot.id, label: slot.label, text: slot.suggestion });
  }
  if (!added.length) {
    return {
      original,
      rewritten: original,
      filled,
      added,
      preservedOriginal: true,
      empty: false,
      note: "Every slot this lane uses is already covered — the prompt is unchanged.",
    };
  }
  const block = added.map((a) => `- ${a.label}: ${a.text}`).join("\n");
  const rewritten = `${original}\n\nFill these in (the assistant left them blank rather than inventing detail):\n${block}`;
  return {
    original,
    rewritten,
    filled,
    added,
    preservedOriginal: rewritten.includes(original),
    empty: false,
    note: `${added.length} slot${added.length === 1 ? "" : "s"} added, ${filled.length} already covered. Your wording is untouched.`,
  };
}

/** The explicit entry point the UI shows instead of a hidden drop zone. */
export const REFERENCE_ENTRY = {
  label: "Reference images?",
  hint: "Attach up to 4 images to steer subject, style or palette. They are sent with the prompt and are not uploaded anywhere else.",
  accept: "image/png,image/jpeg,image/webp",
  maxFiles: 4,
  /** Named so the panel can state exactly where they go. */
  destination: "the same request as the prompt, as reference images",
};

export interface ReferenceReport {
  ok: boolean;
  count: number;
  rejected: string[];
  error?: string;
}

/** Validate what the entry point accepted, before anything is attached. */
export function validateReferences(files: Array<{ name?: string; type?: string; size?: number }>): ReferenceReport {
  const accepted = REFERENCE_ENTRY.accept.split(",");
  const rejected: string[] = [];
  const kept: string[] = [];
  for (const f of files) {
    const name = f.name || "(unnamed)";
    const type = (f.type || "").toLowerCase();
    if (!accepted.includes(type)) {
      rejected.push(`${name}: not a ${accepted.map((a) => a.split("/")[1]).join("/")} image`);
      continue;
    }
    kept.push(name);
  }
  if (files.length > REFERENCE_ENTRY.maxFiles) {
    for (const f of files.slice(REFERENCE_ENTRY.maxFiles)) rejected.push(`${f.name || "(unnamed)"}: over the ${REFERENCE_ENTRY.maxFiles}-image limit`);
  }
  const count = Math.min(kept.length, REFERENCE_ENTRY.maxFiles);
  return { ok: count > 0 || files.length === 0, count, rejected };
}
