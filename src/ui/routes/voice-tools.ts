import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createVoiceToolRunner,
  specsFromTools,
  VoiceToolSession,
  type VoiceJob,
} from "../../agent/voice-tools.ts";
import type { ToolDefinition } from "../../agent/types.ts";

/**
 * FR-E07 · HTTP surface for voice tools.
 *
 * `list` returns the real registry's schema, including the generated
 * `cancel_<tool>` companions, so "cancel that" is a tool call rather than a
 * special case in the grammar.
 *
 * `start` runs a tool: a long-running one answers at once with its filler line and
 * stays in `pending`, a short one holds the answer until it finishes. `cancel` and
 * `interrupt` are the two different cancellations the spec distinguishes —
 * interruption kills holding tools and leaves long jobs alone.
 *
 * Loopback-only: this executes tools.
 */
export interface VoiceToolRouteDeps {
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  /** The tool set this session may use. Defaults are the built-ins. */
  tools: () => Promise<ToolDefinition[]> | ToolDefinition[];
  /** Identify the caller's session for the tool context. */
  sessionId: (req: IncomingMessage) => string;
}

const PATH = "/api/voice/tools";

const sessions = new Map<string, VoiceToolSession>();

export function resetVoiceToolSessions(): void {
  sessions.clear();
}

function summarise(job: VoiceJob): Record<string, unknown> {
  return {
    id: job.id,
    name: job.name,
    longRunning: job.longRunning,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt ?? null,
    error: job.error ?? null,
    hasResult: job.result !== undefined,
  };
}

async function sessionFor(deps: VoiceToolRouteDeps, id: string): Promise<VoiceToolSession> {
  const existing = sessions.get(id);
  if (existing) return existing;
  const tools = await deps.tools();
  const session = new VoiceToolSession({
    tools: specsFromTools(tools),
    run: createVoiceToolRunner(tools),
    sessionId: id,
    workspaceDir: deps.workspaceDir,
  });
  sessions.set(id, session);
  return session;
}

export async function handleVoiceToolRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: VoiceToolRouteDeps,
): Promise<boolean> {
  if (url.pathname !== PATH) return false;
  const sessionId = deps.sessionId(req);
  const session = await sessionFor(deps, sessionId);

  if (req.method === "GET") {
    const action = url.searchParams.get("view") ?? "schema";
    if (action === "pending") {
      deps.sendJson(res, 200, { ok: true, pending: session.pending().map(summarise), answerHeld: session.answerHeld });
      return true;
    }
    if (action === "history") {
      deps.sendJson(res, 200, { ok: true, jobs: session.history().map(summarise), spoken: session.spoken });
      return true;
    }
    deps.sendJson(res, 200, {
      ok: true,
      tools: session.schema,
      pending: session.pending().map(summarise),
      answerHeld: session.answerHeld,
      spoken: session.spoken,
    });
    return true;
  }

  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "Voice tools run on this machine only" });
    return true;
  }

  type Body = { action?: string; name?: string; args?: Record<string, unknown>; text?: string };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);
  const action = String(body.action ?? "");

  if (action === "list") {
    deps.sendJson(res, 200, { ok: true, tools: session.schema });
    return true;
  }

  if (action === "start") {
    const name = String(body.name ?? "").trim();
    if (!name) {
      deps.sendJson(res, 400, { ok: false, error: "start needs a tool name" });
      return true;
    }
    if (!session.spec(name)) {
      deps.sendJson(res, 400, { ok: false, error: `there is no tool called ${name} in this session` });
      return true;
    }
    const args = body.args && typeof body.args === "object" ? body.args : {};
    const started = await session.start(name, args);
    deps.sendJson(res, started.ok ? 200 : 502, {
      ok: started.ok,
      job: started.job ? summarise(started.job) : null,
      filler: started.filler ?? null,
      answerHeld: started.answerHeld ?? false,
      result: started.result ?? null,
      error: started.error ?? null,
      pending: session.pending().map(summarise),
      spoken: session.spoken,
    });
    return true;
  }

  if (action === "cancel") {
    const name = String(body.name ?? "").trim() || undefined;
    const { cancelled } = session.cancel(name);
    if (cancelled.length === 0) {
      deps.sendJson(res, 404, {
        ok: false,
        error: name ? `nothing is running for ${name}` : "nothing is running to cancel",
        pending: session.pending().map(summarise),
      });
      return true;
    }
    deps.sendJson(res, 200, { ok: true, cancelled: cancelled.map(summarise), pending: session.pending().map(summarise) });
    return true;
  }

  if (action === "interrupt") {
    const result = session.interrupt();
    deps.sendJson(res, 200, {
      ok: true,
      cancelled: result.cancelled.map(summarise),
      continued: result.continued.map(summarise),
      answerHeld: session.answerHeld,
    });
    return true;
  }

  if (action === "heard") {
    const heard = session.heardCommand(String(body.text ?? ""));
    deps.sendJson(res, 200, { ok: true, ...heard, pending: session.pending().map(summarise) });
    return true;
  }

  deps.sendJson(res, 400, { ok: false, error: `unknown action "${action}" — one of list, start, cancel, interrupt, heard` });
  return true;
}
