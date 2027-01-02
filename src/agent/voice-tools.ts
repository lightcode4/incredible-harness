import type { ToolDefinition } from "./types.ts";

/**
 * FR-E07 · Tools by voice, with cancellation.
 *
 * The spec's test is the design: "Ask by voice for a long job (e.g. 'render a
 * picture of a cat'): speaking continues, a filler line is said, and 'cancel
 * that' removes it from the pending list."
 *
 * Three decisions follow from that sentence, and each is enforced here:
 *
 *  1. **The session has the tool schema** — not a hand-written list of one or two
 *     tools, but the real registry's schema, so what voice can ask for is what the
 *     agent can actually do.
 *  2. **Long-running tools run beside the conversation** — a job starts, a filler
 *     line is said, and the session is immediately free for the next utterance.
 *     Each such tool is also exposed as `cancel_<tool>`, so "cancel that" is not a
 *     special case in the grammar but a tool the model can call. "Long-running"
 *     is the registry's own time budget (`timeoutMs >= 60 s`), stated as a rule
 *     rather than guessed per tool.
 *  3. **Everything else holds the answer** — a short tool blocks the reply, and an
 *     interruption cancels the held job. Long-running jobs deliberately survive an
 *     interruption: interrupting a sentence is not cancelling a render.
 */

/** A tool the registry budgets at least this long for is treated as long-running. */
export const LONG_RUNNING_TIMEOUT_MS = 60_000;
export const CANCEL_PREFIX = "cancel_";

export interface VoiceToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  longRunning: boolean;
}

export interface VoiceJob {
  id: string;
  name: string;
  args: Record<string, unknown>;
  longRunning: boolean;
  status: "running" | "done" | "failed" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  result?: unknown;
  error?: string;
}

export interface ToolSchemaEntry {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  longRunning: boolean;
  /** `true` for the generated `cancel_<tool>` companions. */
  cancels?: string;
}

export interface VoiceToolRunContext {
  signal: AbortSignal;
  sessionId: string;
  workspaceDir: string;
}

export type VoiceToolRunner = (
  name: string,
  args: Record<string, unknown>,
  ctx: VoiceToolRunContext,
) => Promise<unknown>;

/** The registry's schema, plus a `cancel_<tool>` companion for each long job. */
export function buildSchema(tools: VoiceToolSpec[]): ToolSchemaEntry[] {
  const entries: ToolSchemaEntry[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    longRunning: t.longRunning,
  }));
  for (const t of tools.filter((x) => x.longRunning)) {
    entries.push({
      name: `${CANCEL_PREFIX}${t.name}`,
      description: `Cancel a running ${t.name}. Use this when the user says "cancel that".`,
      parameters: {
        type: "object",
        properties: { jobId: { type: "string", description: "Omit to cancel the most recent one." } },
        required: [],
      },
      longRunning: false,
      cancels: t.name,
    });
  }
  return entries;
}

/** Derive specs from real tool definitions instead of a parallel hand-kept list. */
export function specsFromTools(tools: ToolDefinition[]): VoiceToolSpec[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters as unknown as Record<string, unknown>,
    longRunning: (t.timeoutMs ?? 0) >= LONG_RUNNING_TIMEOUT_MS,
  }));
}

export function createVoiceToolRunner(tools: ToolDefinition[]): VoiceToolRunner {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return async (name, args, ctx) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`no tool named ${name}`);
    const out = await tool.execute(args as never, {
      workspaceDir: ctx.workspaceDir,
      sessionId: ctx.sessionId,
      depth: 0,
      signal: ctx.signal,
    });
    return typeof out === "string" ? { text: out } : out;
  };
}

const FILLERS = [
  "Working on it — I'll keep you posted.",
  "On it. Say cancel if you change your mind.",
  "Started. Keep talking, I'm listening while that runs.",
];

export class VoiceToolSession {
  private readonly specs: VoiceToolSpec[];
  private readonly run: VoiceToolRunner;
  private readonly sessionId: string;
  private readonly workspaceDir: string;
  private readonly jobs: VoiceJob[] = [];
  private readonly aborters = new Map<string, AbortController>();
  private seq = 0;

  /** What has been said out loud, in order — the filler ledger. */
  readonly spoken: string[] = [];
  /** Set while a short tool is blocking the reply. */
  answerHeld = false;

  constructor(options: {
    tools: VoiceToolSpec[];
    run: VoiceToolRunner;
    sessionId: string;
    workspaceDir: string;
  }) {
    this.specs = options.tools;
    this.run = options.run;
    this.sessionId = options.sessionId;
    this.workspaceDir = options.workspaceDir;
  }

  get schema(): ToolSchemaEntry[] {
    return buildSchema(this.specs);
  }

  spec(name: string): VoiceToolSpec | undefined {
    return this.specs.find((t) => t.name === name);
  }

  pending(): VoiceJob[] {
    return this.jobs.filter((j) => j.status === "running");
  }

  history(): VoiceJob[] {
    return [...this.jobs];
  }

  /** The conversation is not blocked by a long job — that is the whole point. */
  get conversationOpen(): boolean {
    return !this.answerHeld;
  }

  /**
   * Start a tool. A long-running one returns at once with its filler, so the next
   * sentence is already being heard while it runs; a short one holds the answer
   * until it finishes.
   */
  async start(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{
    ok: boolean;
    job?: VoiceJob;
    filler?: string;
    answerHeld?: boolean;
    result?: unknown;
    error?: string;
  }> {
    const spec = this.spec(name);
    if (!spec) return { ok: false, error: `there is no tool called ${name} in this session` };
    const controller = new AbortController();
    const job: VoiceJob = {
      id: `job_${++this.seq}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      args,
      longRunning: spec.longRunning,
      status: "running",
      startedAt: Date.now(),
    };
    this.jobs.push(job);
    this.aborters.set(job.id, controller);

    const execution = this.run(name, args, {
      signal: controller.signal,
      sessionId: this.sessionId,
      workspaceDir: this.workspaceDir,
    });
    // Never leave an unhandled rejection behind when the caller does not await a
    // long job; the job's own status records the failure instead.
    const settled = execution.then(
      (value) => {
        if (job.status === "running") {
          job.status = "done";
          job.result = value;
          job.finishedAt = Date.now();
        }
        this.aborters.delete(job.id);
        return value;
      },
      (err: unknown) => {
        if (job.status === "running") {
          job.status = "failed";
          job.error = err instanceof Error ? err.message : String(err);
          job.finishedAt = Date.now();
        }
        this.aborters.delete(job.id);
        return undefined;
      },
    );

    if (spec.longRunning) {
      const filler = FILLERS[this.jobs.length % FILLERS.length];
      this.spoken.push(filler);
      // Deliberately not awaited: the job continues while the conversation does.
      void settled;
      return { ok: true, job, filler, answerHeld: false };
    }

    // A short tool holds the answer: the reply waits for it.
    this.answerHeld = true;
    const result = await settled;
    this.answerHeld = false;
    return { ok: job.status === "done", job, answerHeld: true, result, error: job.error };
  }

  /** `cancel_<tool>`, or the newest running one when no name is given. */
  cancel(name?: string): { cancelled: VoiceJob[] } {
    const target = name ? this.pending().filter((j) => j.name === name) : this.pending().slice(-1);
    const cancelled: VoiceJob[] = [];
    for (const job of target) {
      const controller = this.aborters.get(job.id);
      job.status = "cancelled";
      job.finishedAt = Date.now();
      this.aborters.delete(job.id);
      controller?.abort();
      cancelled.push(job);
    }
    if (cancelled.length === 0 && !name) {
      // Nothing was running: say so rather than pretend.
      this.spoken.push("Nothing is running to cancel.");
    }
    return { cancelled };
  }

  /**
   * The answer was interrupted. Holding tools die with it; long jobs keep going,
   * because interrupting a sentence is not cancelling a render.
   */
  interrupt(): { cancelled: VoiceJob[]; continued: VoiceJob[] } {
    const holding = this.pending().filter((j) => !j.longRunning);
    const cancelled: VoiceJob[] = [];
    for (const job of holding) {
      const controller = this.aborters.get(job.id);
      job.status = "cancelled";
      job.finishedAt = Date.now();
      this.aborters.delete(job.id);
      controller?.abort();
      cancelled.push(job);
    }
    this.answerHeld = false;
    return { cancelled, continued: this.pending().filter((j) => j.longRunning) };
  }

  /** Route a spoken cancellation to the tool, the way a model would. */
  heardCommand(text: string): { kind: "cancel" | "cancel-all" | "none"; cancelled: VoiceJob[]; said?: string } {
    const said = text.toLowerCase().replace(/[.,!?]+/g, " ").replace(/\s+/g, " ").trim();
    if (/^(cancel that|cancel it|cancel|stop that job|stop the job|never mind that)$/.test(said)) {
      const { cancelled } = this.cancel();
      return { kind: "cancel", cancelled, said: this.spoken.slice(-1)[0] };
    }
    if (/^(cancel everything|cancel all|stop everything)$/.test(said)) {
      const all = this.pending();
      const cancelled: VoiceJob[] = [];
      for (const job of all) {
        const controller = this.aborters.get(job.id);
        job.status = "cancelled";
        job.finishedAt = Date.now();
        this.aborters.delete(job.id);
        controller?.abort();
        cancelled.push(job);
      }
      return { kind: "cancel-all", cancelled };
    }
    return { kind: "none", cancelled: [] };
  }
}
