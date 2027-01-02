import type { IncomingMessage, ServerResponse } from "node:http";
import {
  appendVoiceTurn,
  createVoiceSession,
  listVoiceSessions,
  openInChat,
  openVoiceSessionFromChat,
  type VoiceSessionDescriptor,
} from "../../agent/voice-session.ts";
import type { SessionStore } from "../../agent/session.ts";

/**
 * FR-E11 · HTTP surface for voice sessions bound to chats.
 *
 * open      — start voice inside an existing chat, inheriting its persona/provider
 * new       — the plus button: a genuinely new chat, created and listed
 * turn      — a spoken turn, appended to that chat's own thread
 * open-chat — "Open in Chat": the same id and the same messages, returned so the
 *             caller can check rather than trust the button
 *
 * Loopback-only: this writes into the user's chats.
 */
export interface VoiceSessionRouteDeps {
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  /** The store that owns these chats. */
  resolveStore: (chatId: string | undefined) => Promise<SessionStore>;
  /** Workspace provider/model, used only as a stated fallback. */
  config: () => Promise<{ provider?: string | null; model?: string | null }>;
}

const PATH = "/api/voice/session";

/** Sessions opened in this process, so `open-chat` needs only the chat id. */
const openSessions = new Map<string, VoiceSessionDescriptor>();

export function resetVoiceSessions(): void {
  openSessions.clear();
}

export async function handleVoiceSessionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: VoiceSessionRouteDeps,
): Promise<boolean> {
  if (url.pathname !== PATH) return false;

  if (req.method === "GET") {
    const opened = [...openSessions.values()];
    deps.sendJson(res, 200, { ok: true, sessions: opened, recorded: await listVoiceSessions(deps.workspaceDir) });
    return true;
  }
  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "Voice sessions live on this machine only" });
    return true;
  }

  type Body = {
    action?: string;
    chatId?: string;
    text?: string;
    role?: "user" | "assistant";
    persona?: string;
    title?: string;
    limit?: number;
  };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);
  const action = String(body.action ?? "");

  if (action === "open") {
    const chatId = String(body.chatId ?? "").trim();
    if (!chatId) {
      deps.sendJson(res, 400, { ok: false, error: "open needs a chatId: voice starts from a chat, not from nothing" });
      return true;
    }
    const store = await deps.resolveStore(chatId);
    const opened = await openVoiceSessionFromChat({
      store,
      chatId,
      workspaceDir: deps.workspaceDir,
      config: await deps.config(),
    });
    if (!opened.ok || !opened.session) {
      deps.sendJson(res, 404, opened);
      return true;
    }
    openSessions.set(chatId, opened.session);
    deps.sendJson(res, 200, opened);
    return true;
  }

  if (action === "new") {
    const store = await deps.resolveStore(undefined);
    const created = await createVoiceSession({
      store,
      workspaceDir: deps.workspaceDir,
      persona: body.persona ?? null,
      title: body.title,
      config: await deps.config(),
    });
    if (created.session) openSessions.set(created.session.chatId, created.session);
    deps.sendJson(res, 200, created);
    return true;
  }

  if (action === "turn") {
    const chatId = String(body.chatId ?? "").trim();
    const session = openSessions.get(chatId);
    if (!session) {
      deps.sendJson(res, 404, { ok: false, error: `voice was not opened on ${chatId || "(no chat)"}` });
      return true;
    }
    const store = await deps.resolveStore(chatId);
    const appended = await appendVoiceTurn({
      store,
      session,
      text: String(body.text ?? ""),
      role: body.role === "assistant" ? "assistant" : "user",
      workspaceDir: deps.workspaceDir,
    });
    deps.sendJson(res, appended.ok ? 200 : 400, { ...appended, session });
    return true;
  }

  if (action === "open-chat") {
    const chatId = String(body.chatId ?? "").trim();
    const session = openSessions.get(chatId);
    if (!session) {
      deps.sendJson(res, 404, { ok: false, error: `voice was not opened on ${chatId || "(no chat)"}` });
      return true;
    }
    const store = await deps.resolveStore(chatId);
    const opened = await openInChat({ store, session, limit: body.limit });
    deps.sendJson(res, opened.ok ? 200 : 404, opened);
    return true;
  }

  deps.sendJson(res, 400, { ok: false, error: `unknown action "${action}" — one of open, new, turn, open-chat` });
  return true;
}
