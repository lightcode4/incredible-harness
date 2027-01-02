import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CUSTOM_PERSONA,
  LIBRARY_CARD_COUNT,
  LIBRARY_PERSONAS,
  loadStoredPersonas,
  parseCharacterCard,
} from "../../agent/persona-library.ts";

/**
 * FR-L01 · The persona library over HTTP.
 *
 *   GET  /api/personas/library      → the 25 cards, the Custom card, and the imports
 *   POST /api/personas/import       → { fileName, mimeType, dataBase64 } → a persona
 *
 * Import answers a 200 with a reason when the *file* was readable but is not a
 * card (a JPEG, a PNG without a `chara` chunk), because that is a content verdict
 * the card panel shows in place; a malformed request body is a 400. Nothing is
 * written to the workspace unless the card parsed.
 */

export interface PersonaLibraryDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
}

const MAX_BASE64_CHARS = 12 * 1024 * 1024;

function slugFrom(name: string): string {
  return name
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || `card-${Date.now().toString(36)}`;
}

export async function handlePersonaLibraryRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PersonaLibraryDeps,
): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/api/personas/library" && p !== "/api/personas/import") return false;
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "the persona library is local to this machine" });
    return true;
  }
  const ws = deps.workspaceDir();

  if (p === "/api/personas/library") {
    if (req.method !== "GET") {
      deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
      return true;
    }
    const stored = await loadStoredPersonas(ws);
    const imported = stored.filter((s) => s.imported);
    const handMade = stored.filter((s) => !s.imported);
    deps.sendJson(res, 200, {
      ok: true,
      cards: LIBRARY_PERSONAS.map((c) => ({ id: c.id, name: c.name, tagline: c.tagline, builtin: true })),
      custom: { id: CUSTOM_PERSONA.id, name: CUSTOM_PERSONA.name, tagline: CUSTOM_PERSONA.tagline },
      count: LIBRARY_CARD_COUNT,
      imported: imported.map((s) => ({ id: s.id, name: s.name, avatarDataUrl: s.avatarDataUrl ?? null })),
      handMade: handMade.map((s) => ({ id: s.id, name: s.name })),
      accepts: ["image/png (with a `chara` text chunk)", "application/json (chara_card_v2 or v1)"],
      refuses: [
        "JPEG — there is no card block inside a JPEG to read",
        "a PNG with no `chara` chunk — the card was never embedded",
        "JSON with no name or no prompt text",
      ],
    });
    return true;
  }

  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }

  const body = await deps.readJsonBody<{ fileName?: unknown; mimeType?: unknown; dataBase64?: unknown; text?: unknown }>(req);
  const fileName = typeof body?.fileName === "string" ? body.fileName : "";
  const mimeType = typeof body?.mimeType === "string" ? body.mimeType : "";
  const dataBase64 = typeof body?.dataBase64 === "string" ? body.dataBase64 : "";
  const text = typeof body?.text === "string" ? body.text : undefined;
  if (!fileName && !text) {
    deps.sendJson(res, 400, { ok: false, error: "send fileName + dataBase64, or text" });
    return true;
  }
  if (dataBase64.length > MAX_BASE64_CHARS) {
    deps.sendJson(res, 413, { ok: false, error: "that file is too large to be a character card (12MB of base64)" });
    return true;
  }

  let bytes: Buffer | undefined;
  if (dataBase64) {
    bytes = Buffer.from(dataBase64, "base64");
  }

  const parsed = parseCharacterCard({ fileName, mimeType, bytes, text });
  if (!parsed.ok) {
    // A readable file that simply is not a card is a verdict, not a transport error.
    deps.sendJson(res, 200, { ok: false, reason: parsed.reason, refused: true });
    return true;
  }

  const id = slugFrom(parsed.card.name);
  const file = path.join(ws, ".harness", "personas.json");
  await mkdir(path.dirname(file), { recursive: true });
  let existing: Array<Record<string, unknown>> = [];
  try {
    const raw = await readFile(file, "utf8");
    const parsedFile = JSON.parse(raw) as unknown;
    if (Array.isArray(parsedFile)) existing = parsedFile as Array<Record<string, unknown>>;
  } catch {
    existing = [];
  }
  const record: Record<string, unknown> = {
    id,
    name: parsed.card.name,
    systemPrompt: parsed.card.instruction,
    instruction: parsed.card.instruction,
    imported: true,
    source: parsed.card.source,
    fields: parsed.card.fields,
    ...(parsed.card.avatarDataUrl ? { avatarDataUrl: parsed.card.avatarDataUrl } : {}),
  };
  const next = [...existing.filter((entry) => entry.id !== id), record];
  await writeFile(file, JSON.stringify(next, null, 2) + "\n", "utf8");

  deps.sendJson(res, 200, {
    ok: true,
    persona: { id, name: parsed.card.name, avatarDataUrl: parsed.card.avatarDataUrl ?? null, source: parsed.card.source },
    fields: parsed.card.fields,
    note:
      parsed.card.avatarDataUrl
        ? "The card's own image is now the avatar, and selecting this persona starts the chat in its voice."
        : "The card's prompt is now this persona's voice; there was no image to use as an avatar.",
  });
  return true;
}
