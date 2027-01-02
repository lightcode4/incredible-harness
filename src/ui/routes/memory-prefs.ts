import type { IncomingMessage, ServerResponse } from "node:http";
import {
  budgetReport,
  MemoryBudgetStore,
  planMemoryBudget,
  capMemoryText,
  MEMORY_CHAR_CAP,
} from "../../agent/memory-budget.ts";
import {
  CadenceStore,
  describeCadence,
  planExtraction,
  validateCadence,
  everyTurns,
} from "../../agent/extraction-cadence.ts";
import type { MemoryItem } from "../../agent/customization.ts";

/**
 * FR-L03 + FR-L04 · The two memory settings that are arithmetic, not taste.
 *
 *   GET  /api/settings/memory-budget   → live line, auto vs pinned, what fits
 *   POST /api/settings/memory-budget   { maxMemories?, maxTokens? }  (null = auto)
 *   GET  /api/settings/extraction-cadence → cadence, its sentence, next due turn
 *   POST /api/settings/extraction-cadence { mode, everyN?, outsideAgentMode? }
 *
 * Both reports are computed from the real store and the real context window, so
 * the card cannot show "up to 15 memories" while the prompt is sent twenty.
 */

export interface MemoryPrefsDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
  memoryItems: () => Promise<MemoryItem[]>;
  /** Real context window for the configured model. */
  contextWindow: () => Promise<number>;
  /** Completed assistant turns in the active session, for the cadence card. */
  assistantTurns: () => Promise<number>;
  agentMode: () => boolean;
}

async function budgetPayload(deps: MemoryPrefsDeps): Promise<Record<string, unknown>> {
  const store = new MemoryBudgetStore(deps.workspaceDir());
  const [budget, ctx, items] = await Promise.all([
    store.get(),
    deps.contextWindow().catch(() => 8192),
    deps.memoryItems().catch(() => [] as MemoryItem[]),
  ]);
  const report = budgetReport(ctx, budget);
  const plan = planMemoryBudget(items.map((i) => ({ key: i.key, value: i.value })), report);
  return {
    ok: true,
    budget,
    report,
    line: report.line,
    note: report.note,
    charCap: MEMORY_CHAR_CAP,
    fits: {
      stored: items.length,
      sent: plan.taken.length,
      dropped: plan.dropped,
      tokensUsed: plan.tokensUsed,
      tokenCeiling: report.effective.maxTokens,
      cutLine: plan.cutLine,
    },
    // What one over-long memory would become, so the cap is visible, not abstract.
    example: (() => {
      const longest = items.map((i) => i.value).sort((a, b) => b.length - a.length)[0] ?? "";
      return longest.length > MEMORY_CHAR_CAP ? capMemoryText(longest) : null;
    })(),
  };
}

async function cadencePayload(deps: MemoryPrefsDeps): Promise<Record<string, unknown>> {
  const store = new CadenceStore(deps.workspaceDir());
  const cadence = await store.get();
  const turns = await deps.assistantTurns().catch(() => 0);
  const plan = planExtraction({ assistantTurns: turns, cadence, agentMode: deps.agentMode() });
  const n = everyTurns(cadence);
  return {
    ok: true,
    cadence,
    describe: describeCadence(cadence),
    everyTurns: n,
    assistantTurns: turns,
    nextDueTurn: n === 0 ? null : Math.ceil((turns + 1) / n) * n,
    wouldRunNow: plan.run,
    reason: plan.reason,
    // The card promises these two, and nothing else.
    cost: "time and memory",
    note: "The extraction call runs after your reply is on screen, so it costs time and memory, not money.",
  };
}

export async function handleMemoryPrefsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: MemoryPrefsDeps,
): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/api/settings/memory-budget" && p !== "/api/settings/extraction-cadence") return false;
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "this setting is local to this machine" });
    return true;
  }

  if (p === "/api/settings/memory-budget") {
    if (req.method === "POST") {
      const body = await deps.readJsonBody<{ maxMemories?: number | null; maxTokens?: number | null }>(req);
      const patch: { maxMemories?: number | null; maxTokens?: number | null } = {};
      for (const key of ["maxMemories", "maxTokens"] as const) {
        const v = body?.[key];
        if (v === undefined) continue;
        if (v === null) {
          patch[key] = null;
          continue;
        }
        if (typeof v !== "number" || !Number.isFinite(v)) {
          deps.sendJson(res, 400, { ok: false, error: `${key} must be a number, or null for auto` });
          return true;
        }
        patch[key] = v;
      }
      try {
        await new MemoryBudgetStore(deps.workspaceDir()).patch(patch);
      } catch (err) {
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
        return true;
      }
    }
    deps.sendJson(res, 200, await budgetPayload(deps));
    return true;
  }

  if (req.method === "POST") {
    const body = await deps.readJsonBody<Record<string, unknown>>(req);
    try {
      validateCadence(body);
    } catch (err) {
      deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      return true;
    }
    await new CadenceStore(deps.workspaceDir()).set(body);
  }
  deps.sendJson(res, 200, await cadencePayload(deps));
  return true;
}
