import type { IncomingMessage, ServerResponse } from "node:http";
import {
  describeWindow,
  runGroupRound,
  validateGroup,
  MAX_GROUP,
  type GroupParticipant,
  type GroupTurn,
} from "../../agent/group-chat.ts";

/**
 * FR-B06 · HTTP surface for group chat.
 *
 * One round, N speakers, in declared order. Everything the spec asks for is in
 * the response: each turn is labelled with speaker + model, each carries its own
 * window arithmetic (budget, answer room, what fit, what was trimmed, what it
 * never received), and `describeWindow` gives the same numbers as a line of text
 * for the grey divider.
 *
 * The engine is OpenAI-compatible HTTP, so it works against Ollama, LM Studio,
 * llama.cpp or anything else on the machine. No answer is invented: a speaker
 * that cannot be reached is `failed` with the transport error.
 */

export interface GroupChatDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  /** Base URL of the OpenAI-compatible engine, e.g. http://127.0.0.1:11434/v1. */
  engineBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export async function handleGroupChatRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: GroupChatDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/group-chat/run") return false;
  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "Group chat runs models on this machine only" });
    return true;
  }

  type Body = {
    participants?: GroupParticipant[];
    transcript?: Array<{ role: string; content: string }>;
    endpoint?: string;
  };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);
  const participants = Array.isArray(body.participants) ? body.participants : [];
  const transcript = Array.isArray(body.transcript) ? body.transcript : [];

  // Validation is reported in full, so a bad group says what is wrong with it
  // rather than "invalid request".
  const issues = validateGroup(participants);
  if (issues.some((i) => i.level === "error")) {
    deps.sendJson(res, 400, { ok: false, issues, error: issues.find((i) => i.level === "error")?.message ?? null });
    return true;
  }
  if (!participants.length || participants.length > MAX_GROUP) {
    deps.sendJson(res, 400, { ok: false, issues, error: `a group chat needs 2–${MAX_GROUP} models` });
    return true;
  }

  const base = (String(body.endpoint ?? "").trim() || deps.engineBaseUrl || "").replace(/\/+$/, "");
  if (!base) {
    deps.sendJson(res, 400, {
      ok: false,
      error: "no engine endpoint configured: set LC4_GROUP_ENDPOINT (or pass endpoint) to an OpenAI-compatible base URL",
    });
    return true;
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  const turns = await runGroupRound(participants, transcript, {
    systemFor: (p) => `You are "${p.label || p.model}" in a group chat with other models. Answer briefly as yourself.`,
    engine: async ({ model, messages, maxTokens }) => {
      const r = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages, max_tokens: Math.max(64, maxTokens), stream: false }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        throw new Error(`${base} returned HTTP ${r.status} for ${model}${text ? `: ${text.slice(0, 200)}` : ""}`);
      }
      const json = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const content = json.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw new Error(`${base} returned no answer text for ${model}`);
      }
      return content;
    },
  });

  deps.sendJson(res, 200, {
    ok: true,
    endpoint: base,
    participants: participants.map((p) => ({ id: p.id, label: p.label || p.model, model: p.model })),
    turns: turns.map(summarizeTurn),
    // The grey divider's text, derived from the same numbers the turns carry.
    windowNotes: turns.map((t) => describeWindow(t.window)),
    failed: turns.filter((t) => t.status === "failed").length,
  });
  return true;
}

function summarizeTurn(turn: GroupTurn): Record<string, unknown> {
  return {
    index: turn.index,
    order: turn.order,
    participantId: turn.participantId,
    label: turn.label,
    model: turn.model,
    status: turn.status,
    answer: turn.answer ?? null,
    error: turn.error ?? null,
    window: {
      contextBudget: turn.window.contextBudget,
      answerReserve: turn.window.answerReserve,
      contextAvailable: turn.window.contextAvailable,
      contextUsed: turn.window.contextUsed,
      droppedMessages: turn.window.droppedMessages,
      notReceived: turn.window.notReceived,
      overflow: turn.window.overflow,
    },
  };
}
