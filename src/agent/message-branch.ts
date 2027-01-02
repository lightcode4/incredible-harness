import { createHash } from "node:crypto";
import type { Message, SessionStore } from "./session.ts";

/**
 * FR-B15 · Branch and edit.
 *
 * The spec draws a sharp line that most chat UIs get wrong: editing an answer
 * must neither re-send it to the model nor delete what follows. So `editInPlace`
 * rewrites one message and nothing else — the transcript length is unchanged, the
 * later messages are byte-identical, and no engine call is made. The edit is
 * recorded as a revision so the original wording is not lost.
 *
 * Branching is the other half: a branch is a *new* session holding the prefix up
 * to the chosen message, with the source session untouched. That is verified by
 * hashing the source before and after, because "we didn't touch it" is a claim
 * that is cheap to make and easy to get wrong.
 */

export interface EditRequest {
  sessionId: string;
  /** Index into the message array as the UI sees it. */
  index: number;
  content: string;
  /** Optional note stored with the revision, e.g. why it was corrected. */
  note?: string;
}

export interface EditResult {
  ok: true;
  sessionId: string;
  index: number;
  /** Always false: an edit is local. Asserted because it is the spec's clause. */
  reSentToModel: false;
  originalContent: string;
  /** Revisions now stored on the message, oldest first. */
  revisions: Array<{ content: string; at: number; note?: string }>;
  messageCount: number;
  /** How many messages after the edited one survived untouched. */
  followingMessagesKept: number;
  /** True when the new text equals the old, so nothing was written. */
  unchanged: boolean;
}

/** Messages that carry an answer written by a model (or by the person). */
const EDITABLE_ROLES = new Set(["assistant", "user"]);

function messageHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function hashTranscript(messages: Message[]): string {
  return createHash("sha256")
    .update(messages.map((m) => `${m.role}:${messageHash(String(m.content ?? ""))}`).join("|"))
    .digest("hex");
}

/**
 * Rewrites one message in the transcript, keeping everything else exactly as it
 * was. Refuses tool and system messages: those are records of what happened, and
 * editing one would make the log lie about the run.
 */
export async function editInPlace(store: SessionStore, request: EditRequest): Promise<EditResult> {
  const sessionId = String(request.sessionId ?? "").trim();
  if (!sessionId) throw new Error("sessionId is required");
  const content = String(request.content ?? "");
  if (!content.trim()) throw new Error("an edit cannot be empty: delete the message instead");

  const messages = await store.loadMessages(sessionId);
  const index = Number(request.index);
  if (!Number.isInteger(index) || index < 0 || index >= messages.length) {
    throw new Error(
      `message ${request.index} is not in ${sessionId}: it has ${messages.length} message${messages.length === 1 ? "" : "s"}`,
    );
  }

  const target = messages[index];
  const role = String(target.role ?? "");
  if (!EDITABLE_ROLES.has(role)) {
    throw new Error(
      `a ${role} message cannot be edited: only model answers and your own prompts can be, because tool output is a record of what ran`,
    );
  }

  const originalContent = String(target.content ?? "");
  if (originalContent === content) {
    const existing = revisionsOf(target);
    return {
      ok: true,
      sessionId,
      index,
      reSentToModel: false,
      originalContent,
      revisions: existing,
      messageCount: messages.length,
      followingMessagesKept: messages.length - index - 1,
      unchanged: true,
    };
  }

  const revisions = [...revisionsOf(target), { content, at: Date.now(), note: request.note }];
  const edited: Message = {
    ...target,
    content,
    // The original wording survives in `revisions[0]`, so an edit is reversible
    // without a second store.
    editedAt: Date.now(),
    revisions,
    editOfOriginal: target.editOfOriginal ?? originalContent,
  } as Message;

  const next = [...messages];
  next[index] = edited;
  // Same length by construction: nothing is dropped, nothing is re-sent.
  if (next.length !== messages.length) throw new Error("internal: an edit must not change the message count");

  await store.saveMessages(sessionId, next);
  const reloaded = await store.loadMessages(sessionId);
  if (reloaded.length !== messages.length) {
    throw new Error(`internal: the saved transcript has ${reloaded.length} messages, expected ${messages.length}`);
  }

  return {
    ok: true,
    sessionId,
    index,
    reSentToModel: false,
    originalContent,
    revisions,
    messageCount: next.length,
    followingMessagesKept: next.length - index - 1,
    unchanged: false,
  };
}

function revisionsOf(message: Message): Array<{ content: string; at: number; note?: string }> {
  const raw = (message as unknown as { revisions?: unknown }).revisions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is { content: string; at: number; note?: string } => !!r && typeof r === "object" && typeof (r as { content?: unknown }).content === "string")
    .map((r) => ({ content: String(r.content), at: Number(r.at ?? 0), note: r.note }));
}

export interface BranchRequest {
  sessionId: string;
  /** The message the branch ends at; the branch holds messages 0..index. */
  index: number;
  newSessionId: string;
}

export interface BranchResult {
  ok: true;
  sessionId: string;
  sourceSessionId: string;
  /** Messages carried into the branch (index + 1). */
  inherited: number;
  sourceMessageCount: number;
  /** True when the source transcript is bit-identical after the branch. */
  sourceUnchanged: boolean;
  branchedAt: number;
}

/**
 * Copies the prefix of a transcript into a new session. The source is read, never
 * written, and that is checked rather than asserted.
 */
export async function branchFrom(store: SessionStore, request: BranchRequest): Promise<BranchResult> {
  const sourceSessionId = String(request.sessionId ?? "").trim();
  const newSessionId = String(request.newSessionId ?? "").trim();
  if (!sourceSessionId) throw new Error("sessionId is required");
  if (!newSessionId) throw new Error("newSessionId is required");
  if (newSessionId === sourceSessionId) {
    throw new Error("a branch cannot reuse the source session id: that would overwrite the path you are branching from");
  }

  const source = await store.loadMessages(sourceSessionId);
  if (!source.length) throw new Error(`${sourceSessionId} has no messages to branch from`);
  const index = Number(request.index);
  if (!Number.isInteger(index) || index < 0 || index >= source.length) {
    throw new Error(
      `message ${request.index} is not in ${sourceSessionId}: it has ${source.length} messages`,
    );
  }

  const existing = await store.loadMessages(newSessionId);
  if (existing.length) {
    throw new Error(`${newSessionId} already holds ${existing.length} messages; a branch never writes into an existing thread`);
  }

  const before = hashTranscript(source);
  const prefix = source.slice(0, index + 1);
  const lineage = {
    branchedFrom: sourceSessionId,
    branchedAt: index,
    branchedAtMessage: {
      role: source[index].role,
      content: String(source[index].content ?? "").slice(0, 400),
    },
  };
  await store.init(newSessionId, lineage);
  // `init` only writes the JSONL header; the session *index* lives in `_meta.json`,
  // and a branch that is not in the index does not appear in the thread list at all.
  await store.updateMeta(newSessionId, lineage as Parameters<SessionStore["updateMeta"]>[1]);
  await store.saveMessages(newSessionId, prefix);

  const after = hashTranscript(await store.loadMessages(sourceSessionId));
  const sourceUnchanged = before === after;
  if (!sourceUnchanged) {
    throw new Error("the source transcript changed while branching: the branch would not be a clean fork of what was read");
  }

  return {
    ok: true,
    sessionId: newSessionId,
    sourceSessionId,
    inherited: prefix.length,
    sourceMessageCount: source.length,
    sourceUnchanged,
    branchedAt: index,
  };
}

/** Suggests a session id for a branch, so the caller does not have to invent one. */
export function branchSessionId(sourceSessionId: string, index: number, existing: string[] = []): string {
  const base = `${sourceSessionId}_b${index}`;
  if (!existing.includes(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base}_${n}`;
    if (!existing.includes(candidate)) return candidate;
  }
  throw new Error(`cannot find a free branch id for ${base}`);
}
