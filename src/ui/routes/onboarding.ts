import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_API_KEY_ENV,
  OnboardingError,
  adoptConfiguredEngine,
  chooseMode,
  finishOnboarding,
  loadOnboarding,
  onboardingFile,
  resetOnboarding,
  setEngine,
} from "../../agent/onboarding.ts";

/**
 * FR-A08 · HTTP surface for first-run onboarding.
 *
 * `GET /api/onboarding` is what the UI asks on load: it answers with the state
 * and whether anything still needs asking. The three POSTs are the flow itself —
 * mode, then engine, then finish — and `finish` is the one that writes the choice
 * into `harness.config.json`, so "done" means the next turn uses that model.
 *
 * Mutations are loopback-only. Onboarding decides which model the machine runs;
 * a caller elsewhere on the LAN must not be able to re-open it or point the
 * harness at their own endpoint.
 */

export interface OnboardingRouteDeps {
  workspaceDir: string;
  homeDir?: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
}

export async function handleOnboardingRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: OnboardingRouteDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/onboarding" && !url.pathname.startsWith("/api/onboarding/")) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  try {
    if (req.method === "GET" && url.pathname === "/api/onboarding") {
      // A machine that already names a provider and model is onboarded; record
      // that once instead of asking someone to re-pick what is already running.
      const adopted = await adoptConfiguredEngine(deps.workspaceDir, deps.homeDir);
      const state = adopted ?? (await loadOnboarding(deps.homeDir));
      deps.sendJson(res, 200, {
        ok: true,
        state,
        needOnboarding: !state.onboardingDone,
        adoptedFromConfig: Boolean(adopted),
        file: onboardingFile(deps.homeDir),
        defaultApiKeyEnv: DEFAULT_API_KEY_ENV,
      });
      return true;
    }

    if (req.method !== "POST") {
      deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return true;
    }

    if (!deps.isLoopback(req)) {
      deps.sendJson(res, 403, { ok: false, error: "Onboarding can only be changed from this machine" });
      return true;
    }

    if (url.pathname === "/api/onboarding/mode") {
      const body = await deps.readJsonBody<{ mode?: unknown }>(req);
      const state = await chooseMode(body.mode, deps.homeDir);
      deps.sendJson(res, 200, { ok: true, state, needOnboarding: true });
      return true;
    }

    if (url.pathname === "/api/onboarding/engine") {
      const body = await deps.readJsonBody<Record<string, unknown>>(req);
      const state = await setEngine(body, deps.homeDir);
      deps.sendJson(res, 200, { ok: true, state, needOnboarding: true });
      return true;
    }

    if (url.pathname === "/api/onboarding/complete") {
      const result = await finishOnboarding(deps.workspaceDir, deps.homeDir);
      deps.sendJson(res, 200, {
        ok: true,
        state: result.state,
        needOnboarding: false,
        configChanged: result.changed,
      });
      return true;
    }

    if (url.pathname === "/api/onboarding/reset") {
      const state = await resetOnboarding(deps.homeDir);
      deps.sendJson(res, 200, { ok: true, state, needOnboarding: true });
      return true;
    }

    deps.sendJson(res, 404, { ok: false, error: "Unknown onboarding route" });
    return true;
  } catch (error) {
    if (error instanceof OnboardingError) {
      deps.sendJson(res, error.status, { ok: false, error: error.message });
      return true;
    }
    deps.sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return true;
  }
}
