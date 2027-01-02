/**
 * FR-B06 · Group chat.
 *
 * Two to four local models answer in turn in one conversation. The spec is
 * specific about three things, and each is a place a "group chat" implementation
 * usually fudges:
 *
 *   - "each labelled" — every turn carries speaker, label and model, so an answer
 *     can always be attributed;
 *   - "each with its own context budget" — every speaker's window is computed
 *     from *its own* budget minus room for its answer, not one shared number;
 *   - "a grey line marks messages a speaker never received" — a speaker only sees
 *     transcript written after it joined, and the messages it never saw are
 *     reported explicitly rather than silently included or silently dropped.
 *
 * The module is engine-agnostic: callers pass an `ask` function. No model is
 * invented, and a failed speaker fails loudly instead of producing filler.
 */

export const GROUP_MIN = 2;
export const GROUP_MAX = 4;
export const MAX_GROUP = GROUP_MAX;
export const DEFAULT_ANSWER_RESERVE_TOKENS = 512;

export interface GroupParticipant {
  /** Stable id used for attribution. */
  id: string;
  /** Model name as the engine knows it. */
  model: string;
  /** Short label shown beside the answer. Defaults to the model name. */
  label?: string;
  /** Total context window in tokens for this speaker. */
  contextBudget: number;
  /** Tokens held back for the answer itself. */
  answerReserve?: number;
  /**
   * Index into the transcript at which this speaker joined. Messages before it
   * were never received by this speaker, which is what the UI's grey line marks.
   */
  joinedAt?: number;
}

export interface GroupConfig {
  participants: GroupParticipant[];
  /**
   * Existing transcript the turn is answered against. Only the message text is
   * used for budgeting, so it stays engine-agnostic.
   */
  transcript?: Array<{ role: string; content: string }>;
}

export interface GroupIssue {
  participantId: string;
  level: "error" | "warning";
  message: string;
}

export interface SpeakerWindow {
  participantId: string;
  label: string;
  model: string;
  /** The speaker's whole window. */
  contextBudget: number;
  answerReserve: number;
  /** What is actually available for transcript: budget − answer room. */
  contextAvailable: number;
  /** Tokens of transcript that made it in. */
  contextUsed: number;
  /** Messages cut from the start to fit; the count, not a claim. */
  droppedMessages: number;
  /** Messages this speaker never received because it joined later. */
  notReceived: number[];
  /** The messages that would be sent, oldest first. */
  included: Array<{ role: string; content: string }>;
  /** True when even the newest single message does not fit. */
  overflow: boolean;
}

export interface GroupTurn {
  index: number;
  participantId: string;
  label: string;
  model: string;
  /** Speaker order position, 0-based, matching the order answers arrive in. */
  order: number;
  window: SpeakerWindow;
  status: "pending" | "done" | "failed";
  answer?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

/** Rough, deterministic token estimate: about four characters per token. */
export function estimateTokens(text: string): number {
  const trimmed = String(text ?? "");
  if (!trimmed) return 0;
  return Math.ceil(trimmed.length / 4);
}

/** Checks a group is something that can actually run, and says what is wrong. */
export function validateGroup(participants: GroupParticipant[]): GroupIssue[] {
  const issues: GroupIssue[] = [];
  const list = Array.isArray(participants) ? participants : [];
  if (list.length < GROUP_MIN || list.length > GROUP_MAX) {
    issues.push({
      participantId: "*",
      level: "error",
      message: `a group chat needs ${GROUP_MIN}–${GROUP_MAX} models; this group has ${list.length}`,
    });
  }
  const ids = new Set<string>();
  for (const p of list) {
    const label = p?.label || p?.model || p?.id || "?";
    if (!p?.id || !String(p.id).trim()) {
      issues.push({ participantId: label, level: "error", message: "every speaker needs an id, so its answer can be attributed" });
      continue;
    }
    if (ids.has(p.id)) {
      issues.push({ participantId: p.id, level: "error", message: `two speakers share the id "${p.id}", so their answers would be indistinguishable` });
    }
    ids.add(p.id);
    if (!p.model || !String(p.model).trim()) {
      issues.push({ participantId: p.id, level: "error", message: "a speaker without a model cannot answer" });
    }
    const budget = Number(p.contextBudget);
    if (!Number.isFinite(budget) || budget <= 0) {
      issues.push({ participantId: p.id, level: "error", message: "contextBudget must be a positive number of tokens" });
      continue;
    }
    const reserve = Number(p.answerReserve ?? DEFAULT_ANSWER_RESERVE_TOKENS);
    if (!Number.isFinite(reserve) || reserve < 0) {
      issues.push({ participantId: p.id, level: "error", message: "answerReserve must be zero or more tokens" });
    } else if (reserve >= budget) {
      issues.push({
        participantId: p.id,
        level: "error",
        message: `answerReserve (${reserve}) leaves no room for context in a ${budget}-token window`,
      });
    } else if (budget - reserve < 200) {
      issues.push({
        participantId: p.id,
        level: "warning",
        message: `only ${budget - reserve} tokens are left for context once ${reserve} are reserved for the answer`,
      });
    }
  }
  return issues;
}

/**
 * Computes one speaker's window: its own budget minus its answer room, filled
 * newest-first from the part of the transcript it actually received.
 */
export function speakerWindow(
  participant: GroupParticipant,
  transcript: Array<{ role: string; content: string }> = [],
): SpeakerWindow {
  const budget = Number(participant.contextBudget);
  const reserve = Number(participant.answerReserve ?? DEFAULT_ANSWER_RESERVE_TOKENS);
  const available = Math.max(0, budget - reserve);
  const joinedAt = Math.max(0, Number(participant.joinedAt ?? 0));

  // What was said before this speaker joined is not in its context; the count is
  // reported so the UI can draw the line rather than imply it saw everything.
  const seen = transcript.slice(joinedAt);
  const notReceived = transcript.slice(0, joinedAt).map((_, i) => i);

  const included: Array<{ role: string; content: string }> = [];
  let used = 0;
  let dropped = 0;
  for (let i = seen.length - 1; i >= 0; i -= 1) {
    const message = { role: String(seen[i].role ?? "user"), content: String(seen[i].content ?? "") };
    const cost = estimateTokens(message.content);
    if (used + cost > available) {
      // Everything older than this point is dropped; count them all.
      dropped = i + 1;
      break;
    }
    included.unshift(message);
    used += cost;
  }
  if (!included.length && seen.length) dropped = seen.length;

  return {
    participantId: participant.id,
    label: participant.label || participant.model,
    model: participant.model,
    contextBudget: budget,
    answerReserve: reserve,
    contextAvailable: available,
    contextUsed: used,
    droppedMessages: dropped,
    notReceived,
    included,
    overflow: included.length === 0 && seen.length > 0,
  };
}

export type GroupEngine = (request: {
  model: string;
  messages: Array<{ role: string; content: string }>;
  maxTokens: number;
}) => Promise<string>;

export interface RunGroupOptions {
  engine: GroupEngine;
  /** Extra instruction prepended to each speaker's context, e.g. "you are A". */
  systemFor?: (participant: GroupParticipant) => string | undefined;
}

/**
 * Runs one round: every speaker answers in declared order, each from its own
 * window. A speaker that fails is failed with the reason; it is never filled in
 * with another speaker's text.
 */
export async function runGroupRound(
  participants: GroupParticipant[],
  transcript: Array<{ role: string; content: string }>,
  options: RunGroupOptions,
): Promise<GroupTurn[]> {
  const issues = validateGroup(participants);
  const fatal = issues.filter((i) => i.level === "error");
  if (fatal.length) {
    throw new Error(`cannot run this group: ${fatal.map((i) => i.message).join("; ")}`);
  }

  const turns: GroupTurn[] = [];
  for (let order = 0; order < participants.length; order += 1) {
    const participant = participants[order];
    const window = speakerWindow(participant, transcript);
    const turn: GroupTurn = {
      index: turns.length,
      participantId: participant.id,
      label: participant.label || participant.model,
      model: participant.model,
      order,
      window,
      status: "pending",
      startedAt: Date.now(),
    };

    if (window.overflow) {
      turn.status = "failed";
      turn.error = `"${turn.label}" has ${window.contextAvailable} tokens for context and the newest message alone does not fit`;
      turn.finishedAt = Date.now();
      turns.push(turn);
      continue;
    }

    const messages: Array<{ role: string; content: string }> = [];
    const system = options.systemFor?.(participant);
    if (system) messages.push({ role: "system", content: system });
    messages.push(...window.included);

    try {
      const answer = await options.engine({ model: participant.model, messages, maxTokens: window.answerReserve });
      turn.status = "done";
      turn.answer = String(answer ?? "");
    } catch (err) {
      turn.status = "failed";
      turn.error = err instanceof Error ? err.message : String(err);
    }
    turn.finishedAt = Date.now();
    turns.push(turn);
  }
  return turns;
}

/**
 * A one-line summary of who saw what, for the log or the grey line label. Kept
 * here so the wording matches the numbers the API returns.
 */
export function describeWindow(window: SpeakerWindow): string {
  const parts = [
    `${window.label}: ${window.contextUsed}/${window.contextAvailable} tokens`,
    `${window.answerReserve} reserved for the answer`,
  ];
  if (window.droppedMessages) parts.push(`${window.droppedMessages} older message(s) trimmed`);
  if (window.notReceived.length) parts.push(`${window.notReceived.length} message(s) before it joined`);
  return parts.join(" · ");
}
