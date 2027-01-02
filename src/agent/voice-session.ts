import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PERSONA_PRESETS, personaInstruction } from "./customization.ts";
import type { Message } from "./types.ts";
import type { SessionStore } from "./session.ts";

/**
 * FR-E11 · A voice session that is a chat session.
 *
 * The spec's own test: "Start voice inside a persona chat: the greeting style
 * matches the persona, and 'Open in Chat' shows the same transcript in that
 * chat."
 *
 * That sentence is the whole design. A voice session is not a parallel transcript
 * that gets copied over later — it *is* the chat's thread. Opening voice from a
 * chat binds to that chat's id, inherits its persona, provider and model, and
 * every spoken turn is appended to the same JSONL the chat reads. "Open in Chat"
 * therefore returns the same id and the same messages, which is a fact a test can
 * check rather than a promise the UI keeps.
 *
 * The plus button creates a genuinely new chat (new id, meta written so it shows
 * up in the session list) and binds voice to that, so starting voice from nowhere
 * does not silently inherit somebody else's persona.
 *
 * Inheritance is reported, not assumed: when the chat has no persona or no
 * provider on record, the session says where each value actually came from
 * (`chat`, `workspace config`, or `none`) instead of presenting a default as the
 * chat's choice.
 */

export const VOICE_SESSIONS_LEDGER = path.join(".lc4", "voice-sessions.json");
const LEDGER_MAX = 40;

/** Per-preset greeting, keyed exactly like PERSONA_PRESETS. */
const PERSONA_GREETINGS: Record<string, string> = {
  "helpful assistant": "Hi — what can I help you with?",
  "code expert": "Ready when you are. What are we building or fixing?",
  "writing coach": "Let's tighten something up — what are we working on?",
  "research analyst": "What should I dig into? I'll separate what's established from what's inference.",
  translator: "What would you like me to translate, and into which language?",
  "no filter": "Ask away. I'll answer straight.",
  "devil's advocate": "Give me a position and I'll argue the other side.",
};

export type InheritedFrom = "chat" | "workspace config" | "none";

export interface VoiceSessionDescriptor {
  /** The chat this voice session speaks into. */
  chatId: string;
  persona: string | null;
  personaInstruction: string;
  provider: string | null;
  model: string | null;
  /** Where each inherited value came from, for the panel to show. */
  lineage: { persona: InheritedFrom; provider: InheritedFrom; model: InheritedFrom };
  /** What the assistant says first; persona-shaped, not generic. */
  greeting: string;
  openedAt: number;
  /** Turns spoken in this session so far. */
  turns: number;
}

export interface OpenVoiceSessionResult {
  ok: boolean;
  session?: VoiceSessionDescriptor;
  error?: string;
  /** Set when a value had to fall back, phrased for a human. */
  warnings: string[];
}

export function greetingFor(persona: string | null): string {
  if (!persona) return "Voice is listening. Ask me anything.";
  const key = persona.trim().toLowerCase();
  const preset = PERSONA_PRESETS[key];
  if (PERSONA_GREETINGS[key]) return PERSONA_GREETINGS[key];
  // A custom persona we have never seen: still greet in its name rather than
  // pretending there is no persona.
  if (preset) return `${preset.label} here. What do you need?`;
  return `${persona.trim()} here. What do you need?`;
}

async function readLedger(workspaceDir: string): Promise<{ v: 1; sessions: VoiceSessionDescriptor[] }> {
  try {
    const parsed = JSON.parse(await readFile(path.join(workspaceDir, VOICE_SESSIONS_LEDGER), "utf8")) as {
      sessions?: VoiceSessionDescriptor[];
    };
    if (Array.isArray(parsed.sessions)) return { v: 1, sessions: parsed.sessions };
  } catch {
    /* first run */
  }
  return { v: 1, sessions: [] };
}

async function record(workspaceDir: string, session: VoiceSessionDescriptor): Promise<void> {
  const ledger = await readLedger(workspaceDir);
  const existing = ledger.sessions.findIndex((s) => s.chatId === session.chatId);
  if (existing >= 0) ledger.sessions[existing] = session;
  else ledger.sessions.push(session);
  if (ledger.sessions.length > LEDGER_MAX) ledger.sessions = ledger.sessions.slice(-LEDGER_MAX);
  const file = path.join(workspaceDir, VOICE_SESSIONS_LEDGER);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

export async function listVoiceSessions(workspaceDir: string): Promise<VoiceSessionDescriptor[]> {
  return (await readLedger(workspaceDir)).sessions;
}

/**
 * Open voice inside an existing chat. The chat's own record decides the persona
 * and provider; the workspace config is only a fallback, and the lineage field
 * says which one was used.
 */
export async function openVoiceSessionFromChat(options: {
  store: SessionStore;
  chatId: string;
  workspaceDir: string;
  /** `{ provider, model }` from the workspace config, for the fallback path. */
  config?: { provider?: string | null; model?: string | null };
}): Promise<OpenVoiceSessionResult> {
  const { store, chatId, workspaceDir } = options;
  const messages = await store.loadMessages(chatId).catch(() => [] as Message[]);
  const meta = await store.getMeta(chatId);
  if (!meta && messages.length === 0) {
    return { ok: false, error: `there is no chat ${chatId} to start voice from`, warnings: [] };
  }

  const warnings: string[] = [];
  const persona = typeof meta?.persona === "string" && meta.persona.trim() ? meta.persona.trim() : null;
  const chatProvider = typeof meta?.provider === "string" && meta.provider.trim() ? meta.provider.trim() : null;
  const chatModel = typeof meta?.model === "string" && meta.model.trim() ? meta.model.trim() : null;
  const cfgProvider = options.config?.provider?.trim() || null;
  const cfgModel = options.config?.model?.trim() || null;

  const provider = chatProvider ?? cfgProvider;
  const model = chatModel ?? cfgModel;
  if (!chatProvider && cfgProvider) warnings.push("this chat has no provider on record; using the workspace default");
  if (!chatModel && cfgModel) warnings.push("this chat has no model on record; using the workspace default");

  const session: VoiceSessionDescriptor = {
    chatId,
    persona,
    personaInstruction: personaInstruction(persona),
    provider,
    model,
    lineage: {
      persona: persona ? "chat" : "none",
      provider: chatProvider ? "chat" : cfgProvider ? "workspace config" : "none",
      model: chatModel ? "chat" : cfgModel ? "workspace config" : "none",
    },
    greeting: greetingFor(persona),
    openedAt: Date.now(),
    turns: messages.length,
  };
  await record(workspaceDir, session);
  return { ok: true, session, warnings };
}

/**
 * The plus button: a new chat, with its own id, created so it appears in the
 * session list. A persona may be passed in deliberately — what it must not do is
 * inherit one by accident.
 */
export async function createVoiceSession(options: {
  store: SessionStore;
  workspaceDir: string;
  persona?: string | null;
  config?: { provider?: string | null; model?: string | null };
  title?: string;
}): Promise<OpenVoiceSessionResult> {
  const { store, workspaceDir } = options;
  const persona = options.persona?.trim() ? options.persona.trim() : null;
  const provider = options.config?.provider?.trim() || null;
  const model = options.config?.model?.trim() || null;
  const chatId = `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const title = options.title?.trim() || `Voice ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  await store.init(chatId, { title, mode: "chat", ...(persona ? { persona } : {}) });
  await store.updateMeta(chatId, {
    title,
    mode: "chat",
    ...(persona ? { persona } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  });
  const session: VoiceSessionDescriptor = {
    chatId,
    persona,
    personaInstruction: personaInstruction(persona),
    provider,
    model,
    lineage: {
      persona: persona ? "chat" : "none",
      provider: provider ? "workspace config" : "none",
      model: model ? "workspace config" : "none",
    },
    greeting: greetingFor(persona),
    openedAt: Date.now(),
    turns: 0,
  };
  await record(workspaceDir, session);
  return { ok: true, session, warnings: [] };
}

/**
 * A spoken turn, appended to the chat's own thread. Same JSONL the chat reads, so
 * there is nothing to sync and nothing to lose.
 */
export async function appendVoiceTurn(options: {
  store: SessionStore;
  session: VoiceSessionDescriptor;
  text: string;
  role?: "user" | "assistant";
  workspaceDir: string;
}): Promise<{ ok: boolean; turns?: number; message?: Message; error?: string }> {
  const text = options.text.trim();
  if (!text) return { ok: false, error: "an empty turn is not written" };
  const role = options.role ?? "user";
  const message: Message = {
    role,
    content: `[voice] ${text}`,
    timestamp: Date.now(),
  } as Message;
  await options.store.appendMessage(options.session.chatId, message);
  const messages = await options.store.loadMessages(options.session.chatId).catch(() => [] as Message[]);
  options.session.turns = messages.length;
  await record(options.workspaceDir, options.session);
  return { ok: true, turns: messages.length, message };
}

/**
 * "Open in Chat": the same id, the same messages. Returning them lets the caller
 * assert it rather than trust the label on a button.
 */
export async function openInChat(options: {
  store: SessionStore;
  session: VoiceSessionDescriptor;
  limit?: number;
}): Promise<{ ok: boolean; chatId: string; title?: string; messages: Message[]; error?: string }> {
  const messages = await options.store.loadMessages(options.session.chatId).catch(() => [] as Message[]);
  const meta = await options.store.getMeta(options.session.chatId);
  if (!meta && messages.length === 0) {
    return { ok: false, chatId: options.session.chatId, messages: [], error: "that chat no longer exists" };
  }
  const limit = Math.max(1, Math.min(500, options.limit ?? 200));
  return { ok: true, chatId: options.session.chatId, title: meta?.title, messages: messages.slice(-limit) };
}
