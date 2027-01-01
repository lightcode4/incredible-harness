import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Role } from "./types.ts";
import type { SessionStore } from "./session.ts";

/**
 * Import another chatbot's export as LightCode⁴ chats.
 *
 * Two rules shape this module:
 *  * The importer never fetches. A ChatGPT export references images by pointer
 *    into OpenAI's storage; copying them would mean reaching out to a network
 *    with the user's data in hand. Instead each image becomes a placeholder that
 *    says, in the transcript, that something was there and was not copied — a
 *    silent gap would be worse than the gap.
 *  * Dates are preserved exactly. An import that stamps everything "today" makes
 *    the archive useless for remembering when something was actually decided.
 */

/** Placeholder text is part of the contract: the UI and tests both match on it. */
export function imagePlaceholder(detail?: string): string {
  return detail
    ? `[image not imported — ${detail} stays in your ChatGPT export]`
    : "[image not imported — it stays in your ChatGPT export]";
}

export interface ImportedMessage {
  role: Role;
  content: string;
  /** Milliseconds, taken from the export where it has one. */
  timestamp: number;
  /** True when this message's text contains at least one image placeholder. */
  hasImagePlaceholder?: boolean;
}

export interface ImportedChat {
  /** Conversation id from the export, prefixed so it cannot collide with ours. */
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ImportedMessage[];
  imageCount: number;
}

export interface ImportResult {
  chats: ImportedChat[];
  /** Conversations that could not be used, with the reason, so nothing vanishes silently. */
  skipped: Array<{ id: string; reason: string }>;
}

interface RawNode {
  id?: string;
  parent?: string | null;
  message?: {
    author?: { role?: string };
    content?: { content_type?: string; parts?: unknown[]; text?: string };
    create_time?: number | null;
  } | null;
}

interface RawConversation {
  id?: string;
  title?: string;
  create_time?: number | null;
  update_time?: number | null;
  mapping?: Record<string, RawNode>;
  current_node?: string;
}

const ROLE_MAP: Record<string, Role> = {
  user: "user",
  assistant: "assistant",
  system: "system",
  tool: "tool",
  function: "tool",
};

function toMs(seconds: number | null | undefined, fallback: number): number {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return fallback;
  // Exports carry unix seconds, sometimes as a float.
  return Math.round(seconds * 1000);
}

/** Flatten one node's content into text plus any image placeholders it carried. */
function readContent(node: RawNode): { text: string; images: number } {
  const content = node.message?.content;
  if (!content) return { text: "", images: 0 };
  if (typeof content.text === "string" && !Array.isArray(content.parts)) {
    return { text: content.text.trim(), images: 0 };
  }
  const pieces: string[] = [];
  let images = 0;
  for (const part of content.parts ?? []) {
    if (typeof part === "string") {
      pieces.push(part);
      continue;
    }
    if (part && typeof part === "object") {
      const obj = part as {
        content_type?: string;
        asset_pointer?: string;
        width?: number;
        height?: number;
        text?: string;
      };
      if (obj.content_type === "image_asset_pointer") {
        images += 1;
        const size = obj.width && obj.height ? `${obj.width}×${obj.height} ` : "";
        const ptr = obj.asset_pointer ? obj.asset_pointer.replace(/^file-service:\/\//, "") : "";
        pieces.push(imagePlaceholder(`${size}asset${ptr ? ` ${ptr}` : ""}`.trim()));
        continue;
      }
      if (typeof obj.text === "string") pieces.push(obj.text);
    }
  }
  if (content.content_type === "code" && pieces.length > 0) {
    return { text: "```\n" + pieces.join("\n") + "\n```", images };
  }
  return { text: pieces.join("\n").trim(), images };
}

/** Walk `current_node` back to the root, then reverse, so order is the real order. */
function orderedNodes(conv: RawConversation): RawNode[] {
  const mapping = conv.mapping ?? {};
  const byId = new Map<string, RawNode>();
  for (const [key, node] of Object.entries(mapping)) byId.set(node.id ?? key, node);

  const chain: RawNode[] = [];
  let cursorId: string | undefined = conv.current_node;
  if (!cursorId) {
    // No current node: take the deepest leaf so the transcript is still complete.
    const parents = new Set<string>();
    for (const node of byId.values()) if (node.parent) parents.add(node.parent);
    cursorId = [...byId.keys()].find((id) => !parents.has(id)) ?? byId.keys().next().value;
  }
  const seen = new Set<string>();
  while (cursorId && !seen.has(cursorId)) {
    seen.add(cursorId);
    const node = byId.get(cursorId);
    if (!node) break;
    chain.push(node);
    cursorId = node.parent ?? undefined;
  }
  return chain.reverse();
}

function normalizeRoot(raw: unknown): RawConversation[] {
  if (Array.isArray(raw)) return raw as RawConversation[];
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.conversations)) return obj.conversations as RawConversation[];
    // The other common shape: a map keyed by conversation id.
    const values = Object.values(obj).filter((v) => v && typeof v === "object" && "mapping" in (v as object));
    if (values.length > 0) return values as RawConversation[];
  }
  return [];
}

/**
 * Parse a `conversations.json` from ChatGPT. Pure: no disk, no network, so the
 * test can hand it a fixture and get the same answer every time.
 */
export function parseChatGPTExport(raw: unknown, options: { idPrefix?: string } = {}): ImportResult {
  const prefix = options.idPrefix ?? "cgpt_";
  const chats: ImportedChat[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const conv of normalizeRoot(raw)) {
    const rawId = conv.id ?? "unknown";
    const nodes = orderedNodes(conv);
    if (nodes.length === 0) {
      skipped.push({ id: rawId, reason: "no messages" });
      continue;
    }
    const fallbackTs = Date.now();
    const createdAt = toMs(conv.create_time, toMs(nodes[0]?.message?.create_time, fallbackTs));
    const messages: ImportedMessage[] = [];
    let imageCount = 0;

    for (const node of nodes) {
      const rawRole = node.message?.author?.role;
      if (!node.message || !rawRole) continue; // metadata-only nodes (titles, system spine)
      const role = ROLE_MAP[rawRole];
      if (!role) continue;
      const { text, images } = readContent(node);
      if (!text) continue;
      imageCount += images;
      messages.push({
        role,
        content: text,
        timestamp: toMs(node.message.create_time, createdAt),
        ...(images > 0 ? { hasImagePlaceholder: true } : {}),
      });
    }

    if (messages.length === 0) {
      skipped.push({ id: rawId, reason: "no readable messages" });
      continue;
    }
    // A conversation that only ever carried a system prompt has nothing to read.
    // Importing it would put an empty chat in the list, which is worse than
    // saying plainly that it was skipped.
    if (!messages.some((m) => m.role === "user" || m.role === "assistant")) {
      skipped.push({ id: rawId, reason: "no messages besides the system prompt" });
      continue;
    }

    const firstUser = messages.find((m) => m.role === "user");
    const title =
      (typeof conv.title === "string" && conv.title.trim()) ||
      (firstUser ? firstUser.content.slice(0, 60).replace(/\s+/g, " ").trim() : "") ||
      "Imported chat";

    chats.push({
      id: `${prefix}${rawId}`,
      title,
      createdAt,
      updatedAt: toMs(conv.update_time, messages[messages.length - 1]!.timestamp),
      messages,
      imageCount,
    });
  }

  return { chats, skipped };
}

export interface ImportIntoStoreOptions {
  /** Path to conversations.json, or the parsed JSON value directly. */
  source: string | unknown;
  store: SessionStore;
  idPrefix?: string;
  /** Optional hook so callers can log which chat landed where. */
  onChat?: (chat: ImportedChat) => void;
}

export interface ImportIntoStoreResult extends ImportResult {
  written: string[];
}

/**
 * Write the parsed chats into a session store. Idempotent per conversation id:
 * re-importing the same export overwrites the same chat rather than piling up
 * duplicates, which is what makes "try the import again" a safe action.
 */
export async function importChatGPTExportIntoStore(
  options: ImportIntoStoreOptions,
): Promise<ImportIntoStoreResult> {
  const raw =
    typeof options.source === "string" ? JSON.parse(await readFile(options.source, "utf8")) : options.source;
  const result = parseChatGPTExport(raw, { idPrefix: options.idPrefix });
  const written: string[] = [];
  for (const chat of result.chats) {
    await options.store.saveMessages(
      chat.id,
      chat.messages.map((m) => ({
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
      })),
    );
    await options.store.updateMeta(chat.id, {
      title: chat.title,
      mode: "chat",
      importedFrom: "chatgpt",
      importedAt: new Date().toISOString(),
      createdAt: new Date(chat.createdAt).toISOString(),
      imagePlaceholders: chat.imageCount,
    });
    written.push(chat.id);
    options.onChat?.(chat);
  }
  return { ...result, written };
}

/** The default place personal chats live, matching the dashboard's global store. */
export function defaultChatSessionsDir(): string {
  return path.join(os.homedir(), ".lightcode4", "chats");
}
