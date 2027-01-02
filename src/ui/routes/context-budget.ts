import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeUsage, readContextConfig, reloadForContext, type UsageMessage } from "../../agent/context-budget.ts";

/**
 * FR-U10 · Context control over HTTP.
 *
 *   GET  /api/context/usage?sessionId=…  → live `used/total` for that chat
 *   POST /api/context/window             → pin a window, and reload the model so
 *                                          the chip is describing the window the
 *                                          model is actually running with
 *
 * The panel and the chip read the same numbers, so a chip that says 22.1K/32K and
 * a panel that says something else cannot both be on screen.
 */

export interface ContextBudgetDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: string;
  model: () => Promise<string>;
  messages: (sessionId: string) => Promise<UsageMessage[]>;
  fetchImpl?: typeof fetch;
}

export async function handleContextBudgetRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ContextBudgetDeps,
): Promise<boolean> {
  if (url.pathname === "/api/context/usage" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId") || "default";
    const [messages, model, cfg] = await Promise.all([deps.messages(sessionId), deps.model(), readContextConfig(deps.workspaceDir)]);
    deps.sendJson(res, 200, {
      ok: true,
      sessionId,
      usage: computeUsage({ messages, model, pinnedWindow: cfg.pinnedWindow ?? null }),
      /** The sentence the chip carries when you change the window. */
      changeNote: "Changing this reloads the model so the new window takes effect now.",
    });
    return true;
  }

  if (url.pathname === "/api/context/window" && req.method === "POST") {
    if (!deps.isLoopback(req)) {
      deps.sendJson(res, 403, { error: "the context window is local-only" });
      return true;
    }
    const body = await deps.readJsonBody<{ tokens?: unknown; sessionId?: unknown }>(req).catch(() => null);
    const tokens = Number((body as { tokens?: unknown } | null)?.tokens);
    if (!Number.isFinite(tokens) || tokens < 512 || tokens > 1_048_576) {
      deps.sendJson(res, 400, { error: "tokens must be a number between 512 and 1048576" });
      return true;
    }
    await mkdir(path.join(deps.workspaceDir, ".harness"), { recursive: true });
    await writeFile(path.join(deps.workspaceDir, ".harness", "context.json"), JSON.stringify({ pinnedWindow: tokens }, null, 2) + "\n", "utf8");

    const model = await deps.model();
    const outcome = await reloadForContext(model, tokens, { fetchImpl: deps.fetchImpl });
    const sessionId = typeof (body as { sessionId?: unknown } | null)?.sessionId === "string" ? String((body as { sessionId: string }).sessionId) : "default";
    const messages = await deps.messages(sessionId);
    deps.sendJson(res, 200, {
      ok: true,
      tokens,
      ...outcome,
      usage: computeUsage({ messages, model, pinnedWindow: tokens }),
    });
    return true;
  }

  return false;
}
