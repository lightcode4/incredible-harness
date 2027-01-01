import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadHarnessConfig, type HarnessConfig } from "./config.ts";

/**
 * FR-A08 · Onboarding.
 *
 * First run asks local vs cloud, then engine/model setup (or cloud sign-in);
 * onboarding runs once and is not shown again. The observable promise, per the
 * spec's own test, is: fresh profile → onboarding appears; finish it; relaunch →
 * straight to Chat and `onboardingDone: true`.
 *
 * Two things make that claim real rather than decorative:
 *
 *  1. `onboardingDone` lives on disk, and a missing, truncated or hand-edited
 *     file reads as **not done** — never as done. An onboarding that can be
 *     re-triggered by `{}` is fine; one that silently claims completion is not.
 *  2. Finishing writes the chosen engine into the workspace's real
 *     `harness.config.json`, so the next launch is not merely "past the
 *     onboarding screen" — it is using the provider and model the human picked.
 *
 * The cloud branch here is honest about what this build can do: there is no
 * Locally Uncensored Cloud account, so "cloud" means a remote OpenAI-compatible
 * endpoint. The step records the endpoint, the model and **which environment
 * variable** holds the key; it does not write a secret to disk, and it refuses a
 * plain-http URL to anywhere but loopback, because sending a bearer token over
 * cleartext to a remote host is worse than not finishing setup.
 */

export type OnboardingMode = "local" | "cloud";
export type OnboardingStep = "mode" | "engine" | "done";

export interface OnboardingEngine {
  provider: string;
  model: string;
  baseUrl?: string;
  /** A local weights file, for the llama.cpp-style path. */
  modelPath?: string;
  /** Name of the env var holding the key. Never the key itself. */
  apiKeyEnv?: string;
  /** Where the pick came from, so a later screen can explain it. */
  source?: "local-server" | "local-file" | "manual" | "cloud-endpoint";
}

export interface OnboardingState {
  version: number;
  onboardingDone: boolean;
  appMode: OnboardingMode | null;
  step: OnboardingStep;
  engine: OnboardingEngine | null;
  completedAt: number | null;
}

export const ONBOARDING_VERSION = 1;
export const DEFAULT_API_KEY_ENV = "OPENAI_API_KEY";

export function onboardingFile(home: string = os.homedir()): string {
  return path.join(home, ".lightcode4", "onboarding.json");
}

export function defaultOnboardingState(): OnboardingState {
  return {
    version: ONBOARDING_VERSION,
    onboardingDone: false,
    appMode: null,
    step: "mode",
    engine: null,
    completedAt: null,
  };
}

/** Reads the state, repairing anything unreadable into "not done yet". */
export async function loadOnboarding(home: string = os.homedir()): Promise<OnboardingState> {
  const file = onboardingFile(home);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return defaultOnboardingState();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt file must not be read as "already onboarded".
    return defaultOnboardingState();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaultOnboardingState();
  const d = parsed as Record<string, unknown>;
  const base = defaultOnboardingState();

  // `onboardingDone` is only true when it is literally true. A file claiming
  // `"onboardingDone": "yes"` is a malformed file, not a finished onboarding.
  const done = d.onboardingDone === true;
  const mode = d.appMode === "local" || d.appMode === "cloud" ? d.appMode : null;
  const step: OnboardingStep =
    d.step === "engine" || d.step === "done" ? d.step : done ? "done" : mode ? "engine" : "mode";
  const engine = sanitizeEngine(d.engine);
  return {
    version: typeof d.version === "number" ? d.version : ONBOARDING_VERSION,
    onboardingDone: done && mode !== null && engine !== null,
    appMode: mode,
    step: done && mode !== null && engine !== null ? "done" : step,
    engine,
    completedAt: typeof d.completedAt === "number" ? d.completedAt : null,
  };
}

function sanitizeEngine(value: unknown): OnboardingEngine | null {
  if (!value || typeof value !== "object") return null;
  const e = value as Record<string, unknown>;
  if (typeof e.provider !== "string" || !e.provider.trim()) return null;
  if (typeof e.model !== "string" || !e.model.trim()) return null;
  const out: OnboardingEngine = { provider: e.provider.trim(), model: e.model.trim() };
  if (typeof e.baseUrl === "string" && e.baseUrl.trim()) out.baseUrl = e.baseUrl.trim();
  if (typeof e.modelPath === "string" && e.modelPath.trim()) out.modelPath = e.modelPath.trim();
  if (typeof e.apiKeyEnv === "string" && e.apiKeyEnv.trim()) out.apiKeyEnv = e.apiKeyEnv.trim();
  if (e.source === "local-server" || e.source === "local-file" || e.source === "manual" || e.source === "cloud-endpoint") {
    out.source = e.source;
  }
  return out;
}

async function saveOnboarding(state: OnboardingState, home: string): Promise<OnboardingState> {
  const file = onboardingFile(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(state, null, 2) + "\n", "utf8");
  return state;
}

export async function needsOnboarding(home: string = os.homedir()): Promise<boolean> {
  return !(await loadOnboarding(home)).onboardingDone;
}

export class OnboardingError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function chooseMode(
  mode: unknown,
  home: string = os.homedir(),
): Promise<OnboardingState> {
  if (mode !== "local" && mode !== "cloud") {
    throw new OnboardingError('mode must be "local" or "cloud"', 400);
  }
  const state = await loadOnboarding(home);
  return saveOnboarding(
    {
      ...state,
      appMode: mode,
      // Changing the mode invalidates an engine chosen for the other road.
      engine: state.appMode === mode ? state.engine : null,
      step: "engine",
      onboardingDone: false,
      completedAt: null,
    },
    home,
  );
}

/** True when the URL is cleartext to somewhere that is not this machine. */
function isInsecureRemote(url: URL): boolean {
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return !(host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]");
}

export async function setEngine(
  engine: unknown,
  home: string = os.homedir(),
): Promise<OnboardingState> {
  const state = await loadOnboarding(home);
  if (!state.appMode) {
    throw new OnboardingError("Choose local or cloud before choosing an engine", 400);
  }
  if (!engine || typeof engine !== "object") {
    throw new OnboardingError("engine must be an object", 400);
  }
  const raw = engine as Record<string, unknown>;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!provider) throw new OnboardingError("engine.provider is required", 400);
  if (!model) throw new OnboardingError("engine.model is required", 400);

  const next: OnboardingEngine = { provider, model };
  if (state.appMode === "cloud") {
    const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
    if (!baseUrl) throw new OnboardingError("engine.baseUrl is required for a cloud endpoint", 400);
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new OnboardingError("engine.baseUrl must be a URL", 400);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new OnboardingError("engine.baseUrl must be http(s)", 400);
    }
    if (isInsecureRemote(url)) {
      throw new OnboardingError(
        "A remote endpoint must use https — a bearer token over cleartext is not an option",
        400,
      );
    }
    next.baseUrl = url.toString().replace(/\/+$/, "");
    const envName = typeof raw.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : DEFAULT_API_KEY_ENV;
    if (!/^[A-Z][A-Z0-9_]*$/.test(envName)) {
      throw new OnboardingError("engine.apiKeyEnv must look like an environment variable name", 400);
    }
    next.apiKeyEnv = envName;
    next.source = "cloud-endpoint";
  } else {
    if (typeof raw.modelPath === "string" && raw.modelPath.trim()) {
      const modelPath = raw.modelPath.trim();
      if (!path.isAbsolute(modelPath)) {
        throw new OnboardingError("engine.modelPath must be an absolute path", 400);
      }
      if (!existsSync(modelPath)) {
        throw new OnboardingError(`No model file at ${modelPath}`, 400);
      }
      next.modelPath = modelPath;
    }
    if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) {
      next.baseUrl = raw.baseUrl.trim().replace(/\/+$/, "");
    }
    const source = raw.source;
    next.source =
      source === "local-server" || source === "local-file" || source === "manual"
        ? source
        : next.modelPath
          ? "local-file"
          : next.baseUrl
            ? "local-server"
            : "manual";
  }
  return saveOnboarding({ ...state, engine: next, step: "engine" }, home);
}

export async function completeOnboarding(home: string = os.homedir()): Promise<OnboardingState> {
  const state = await loadOnboarding(home);
  if (!state.appMode) throw new OnboardingError("Finish the mode step first", 409);
  if (!state.engine) throw new OnboardingError("Finish the engine step first", 409);
  return saveOnboarding(
    { ...state, onboardingDone: true, step: "done", completedAt: state.completedAt ?? Date.now() },
    home,
  );
}

export async function resetOnboarding(home: string = os.homedir()): Promise<OnboardingState> {
  return saveOnboarding(defaultOnboardingState(), home);
}

/**
 * Writes the chosen engine into the workspace config, so "finished onboarding"
 * means the harness actually runs the picked provider/model on the next turn.
 */
export async function applyOnboardingToConfig(
  workspaceDir: string,
  engine: OnboardingEngine,
): Promise<{ config: HarnessConfig; path: string; changed: string[] }> {
  const { config: existing } = await loadHarnessConfig(workspaceDir);
  const next: HarnessConfig = { ...existing, provider: engine.provider, model: engine.model };
  const changed: string[] = [];
  if (existing.provider !== engine.provider) changed.push("provider");
  if (existing.model !== engine.model) changed.push("model");
  if (engine.baseUrl) {
    next.baseUrl = engine.baseUrl;
    if (existing.baseUrl !== engine.baseUrl) changed.push("baseUrl");
  } else if (engine.modelPath) {
    next.modelPath = engine.modelPath;
    if (existing.modelPath !== engine.modelPath) changed.push("modelPath");
  }
  const target = path.join(workspaceDir, "harness.config.json");
  await writeFile(target, JSON.stringify(next, null, 2) + "\n", "utf8");
  return { config: next, path: target, changed };
}

/**
 * An install that is already configured is already onboarded.
 *
 * Asking a working machine to pick its model again on first upgrade would be a
 * bug dressed as a feature. When the workspace config already names a provider
 * and a model, that *is* the answer to both questions, so the state is written
 * from it once — recorded as adopted, with the mode inferred from where the
 * engine points (a remote endpoint is "cloud", anything else is "local").
 */
export async function adoptConfiguredEngine(
  workspaceDir: string,
  home: string = os.homedir(),
): Promise<OnboardingState | null> {
  const state = await loadOnboarding(home);
  if (state.onboardingDone) return state;
  const { config } = await loadHarnessConfig(workspaceDir);
  if (!config.provider || !config.model) return null;
  const baseUrl = config.baseUrl ?? "";
  let mode: OnboardingMode = "local";
  if (baseUrl) {
    try {
      const url = new URL(baseUrl);
      const host = url.hostname.toLowerCase();
      const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
      mode = loopback ? "local" : "cloud";
    } catch {
      mode = "local";
    }
  }
  const engine: OnboardingEngine = {
    provider: config.provider,
    model: config.model,
    source: mode === "cloud" ? "cloud-endpoint" : config.modelPath ? "local-file" : "local-server",
  };
  if (baseUrl) engine.baseUrl = baseUrl;
  if (config.modelPath) engine.modelPath = config.modelPath;
  return saveOnboarding(
    {
      version: ONBOARDING_VERSION,
      onboardingDone: true,
      appMode: mode,
      step: "done",
      engine,
      completedAt: Date.now(),
    },
    home,
  );
}

/** One call the UI uses: persist the engine choice and move the config with it. */
export async function finishOnboarding(
  workspaceDir: string,
  home: string = os.homedir(),
): Promise<{ state: OnboardingState; config: HarnessConfig; changed: string[] }> {
  const state = await loadOnboarding(home);
  if (!state.appMode) throw new OnboardingError("Finish the mode step first", 409);
  if (!state.engine) throw new OnboardingError("Finish the engine step first", 409);
  const applied = await applyOnboardingToConfig(workspaceDir, state.engine);
  const done = await completeOnboarding(home);
  return { state: done, config: applied.config, changed: applied.changed };
}
