import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { SessionStore } from "../../agent/session.ts";

/**
 * FR-U03 · A conversation row is a row you can act on.
 *
 * The row already opens and deletes. What it could not do is *duplicate* — and
 * duplicating is the operation a person actually wants before a risky turn: keep
 * the thread you have, fork it, and try the other thing without losing the first.
 * Branches exist for messages, but a whole-chat copy is a different promise: same
 * title, new id, every message, and the original untouched.
 *
 * Relative time is here for the same reason the buttons are: a list of chats with
 * absolute timestamps makes you do date arithmetic to answer "which of these is
 * from this morning".
 */

export interface ChatRowsDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  resolveStore: (sessionId: string) => Promise<{ store: SessionStore; isGlobalChat: boolean }>;
  listSessions: () => Promise<Array<Record<string, unknown>>>;
  now?: () => number;
}

/** "3m ago", "2h ago", "5d ago" — the coarse end is deliberate: a list row is not a log line. */
export function relativeTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const delta = Math.max(0, now - ts);
  const sec = Math.round(delta / 1000);
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d ago`;
  const month = Math.round(day / 30);
  if (month < 12) return `${month}mo ago`;
  return `${Math.round(month / 12)}y ago`;
}

export interface DuplicateResult {
  ok: true;
  sessionId: string;
  title: string;
  messageCount: number;
  duplicatedFrom: string;
}

/**
 * Copy a conversation: every message in order, same title, a new id, and a
 * pointer back to where it came from. The source is only read.
 */
export async function duplicateSession(
  store: SessionStore,
  sourceId: string,
  options: { now?: number; newId?: string } = {},
): Promise<DuplicateResult> {
  const now = options.now ?? Date.now();
  const meta = await store.getMeta(sourceId);
  const messages = await store.loadMessages(sourceId);
  if (!meta && messages.length === 0) throw new Error(`No conversation ${sourceId} to duplicate`);
  const newId = options.newId ?? `${sourceId}_copy_${randomUUID().slice(0, 6)}`;
  const title = String((meta as { title?: string } | undefined)?.title ?? sourceId);
  await store.init(newId, { duplicatedFrom: sourceId });
  if (messages.length) await store.saveMessages(newId, messages);
  await store.updateMeta(newId, {
    ...(meta ?? {}),
    title,
    duplicatedFrom: sourceId,
    createdAt: now,
    updatedAt: now,
  });
  return { ok: true, sessionId: newId, title, messageCount: messages.length, duplicatedFrom: sourceId };
}

export async function handleChatRowRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ChatRowsDeps,
): Promise<boolean> {
  const dup = /^\/api\/sessions\/([^/]+)\/duplicate$/.exec(url.pathname);
  if (req.method === "POST" && dup) {
    const id = decodeURIComponent(dup[1]!);
    try {
      const resolved = await deps.resolveStore(id);
      const result = await duplicateSession(resolved.store, id);
      deps.sendJson(res, 200, { ...result, sessions: await deps.listSessions() });
    } catch (err) {
      deps.sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  return false;
}
