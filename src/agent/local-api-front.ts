import { LmStudioClient } from "./lmstudio.ts";

/**
 * FR-H09 · One OpenAI-compatible address in front of every local engine.
 *
 * The point of a front is not a nicer model list; it is that a client such as
 * SillyTavern can point at one address and ask for a model that is installed
 * but *not running yet*. So this module does three things, and each one is a
 * protocol fact rather than a guess:
 *
 *  - `discover()` asks each engine what it actually has. Ollama splits that in
 *    two (`/api/tags` installs, `/api/ps` resident), LM Studio reports
 *    `loaded_instances` in `/api/v1/models`, the LU engine reports `/v1/models`.
 *  - `ensureLoaded()` loads what is installed but unloaded: Ollama is loaded by
 *    asking it to generate with an empty prompt and a `keep_alive`, then waiting
 *    for `/api/ps` to list it — the same call `ollama run` makes. LM Studio is
 *    loaded by its own REST `POST /api/v1/models/load`.
 *  - `chat()` strips the engine qualifier off the model name before forwarding,
 *    because no engine knows what `ollama/` means.
 *
 * A client that asks for an unloaded model gets an answer, not a 404 telling it
 * to go and load things by hand. That is T-H09.
 */

export type LocalEngineId = "lu" | "ollama" | "lmstudio";

export interface EngineEndpoint {
  id: LocalEngineId;
  label: string;
  baseUrl: string;
}

export interface FrontedModel {
  /** Qualified id a client asks for, e.g. `ollama/llama3.1:8b`. */
  id: string;
  /** The name the engine itself uses. */
  model: string;
  engine: LocalEngineId;
  engineLabel: string;
  /** true = in memory now, false = installed but not running, null = not reported. */
  resident: boolean | null;
}

export interface EngineProbeFailure {
  engine: LocalEngineId;
  label: string;
  baseUrl: string;
  error: string;
}

export interface LoadOutcome {
  ok: boolean;
  engine?: LocalEngineId;
  model?: string;
  /** Did we have to ask the engine to load it, or was it already resident? */
  loadedNow: boolean;
  alreadyResident?: boolean;
  waitedMs: number;
  detail?: string;
  error?: string;
}

export interface ChatOutcome {
  status: number;
  text: string;
  engine?: LocalEngineId;
  model?: string;
  loadedNow?: boolean;
  error?: string;
}

export interface LocalApiFrontDeps {
  endpoints?: EngineEndpoint[];
  fetchImpl?: typeof fetch;
  /** Poll interval and ceiling while waiting for an engine to report residency. */
  pollIntervalMs?: number;
  loadTimeoutMs?: number;
  timeoutMs?: number;
}

function trimBase(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** Ollama accepts `host:port` as well as a URL; `/v1` suffix is a client thing. */
function normalizeOllamaBase(raw: string): string {
  let base = trimBase(raw);
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  return base.replace(/\/v1$/i, "");
}

/**
 * Where the engines are. Defaults are each engine's own convention; every one
 * can be pointed elsewhere by env, which is also how the tests point them at
 * fixtures.
 */
export function resolveEngineEndpoints(env: NodeJS.ProcessEnv = process.env): EngineEndpoint[] {
  return [
    {
      id: "lu",
      label: "LU Engine",
      baseUrl: trimBase(env.LC4_LU_ENGINE_URL || "http://127.0.0.1:18500"),
    },
    {
      id: "ollama",
      label: "Ollama",
      baseUrl: normalizeOllamaBase(env.OLLAMA_HOST || env.OLLAMA_API || "http://127.0.0.1:11434"),
    },
    {
      id: "lmstudio",
      label: "LM Studio",
      baseUrl: trimBase(env.LMSTUDIO_URL || env.LMSTUDIO_HOST || "http://127.0.0.1:1234"),
    },
  ];
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error) return `${err.message}: ${cause.message}`;
    return err.message;
  }
  return String(err);
}

export class LocalApiFront {
  private readonly endpoints: EngineEndpoint[];
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly loadTimeoutMs: number;
  private readonly timeoutMs: number;

  constructor(deps: LocalApiFrontDeps = {}) {
    this.endpoints = deps.endpoints ?? resolveEngineEndpoints();
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.pollIntervalMs = deps.pollIntervalMs ?? 200;
    this.loadTimeoutMs = deps.loadTimeoutMs ?? 20_000;
    this.timeoutMs = deps.timeoutMs ?? 8_000;
  }

  get engineEndpoints(): EngineEndpoint[] {
    return this.endpoints.map((e) => ({ ...e }));
  }

  private async getJson<T>(url: string, label: string): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, { signal: ctrl.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(`${label} answered HTTP ${res.status}: ${text.slice(0, 200)}`);
      if (!text.trim()) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`${label} did not answer JSON: ${text.slice(0, 120)}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async ollamaInventory(ep: EngineEndpoint): Promise<FrontedModel[]> {
    const tags = await this.getJson<{ models?: Array<{ name?: string; model?: string }> }>(
      `${ep.baseUrl}/api/tags`,
      `${ep.label} /api/tags`,
    );
    // Residency is a separate question from installation, and Ollama answers it
    // separately. If /api/ps is missing we say "not reported" rather than lie.
    let residentNames: Set<string> | null = null;
    try {
      const ps = await this.getJson<{ models?: Array<{ name?: string; model?: string }> }>(
        `${ep.baseUrl}/api/ps`,
        `${ep.label} /api/ps`,
      );
      residentNames = new Set((ps.models ?? []).map((m) => String(m.name ?? m.model ?? "")));
    } catch {
      residentNames = null;
    }
    const seen = new Set<string>();
    const out: FrontedModel[] = [];
    for (const m of tags.models ?? []) {
      const model = String(m.name ?? m.model ?? "").trim();
      if (!model || seen.has(model)) continue;
      seen.add(model);
      out.push({
        id: `${ep.id}/${model}`,
        model,
        engine: ep.id,
        engineLabel: ep.label,
        resident: residentNames ? residentNames.has(model) : null,
      });
    }
    return out;
  }

  private async lmStudioInventory(ep: EngineEndpoint): Promise<FrontedModel[]> {
    const client = new LmStudioClient({
      baseUrl: ep.baseUrl,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
    const models = await client.listModels();
    const out: FrontedModel[] = [];
    const seen = new Set<string>();
    for (const m of models) {
      // LM Studio's own name for a model is `key`; `/v1/models` calls it `id`.
      const model = String(m.key ?? m.id ?? "").trim();
      if (!model || seen.has(model)) continue;
      seen.add(model);
      out.push({
        id: `${ep.id}/${model}`,
        model,
        engine: ep.id,
        engineLabel: ep.label,
        resident: m.loaded,
      });
    }
    return out;
  }

  private async luInventory(ep: EngineEndpoint): Promise<FrontedModel[]> {
    const body = await this.getJson<{ data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> }>(
      `${ep.baseUrl}/v1/models`,
      `${ep.label} /v1/models`,
    );
    const ids = [
      ...(body.data ?? []).map((m) => String(m.id ?? "")),
      ...(body.models ?? []).map((m) => String(m.id ?? m.name ?? "")),
    ];
    const seen = new Set<string>();
    const out: FrontedModel[] = [];
    for (const model of ids) {
      const trimmed = model.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push({
        id: `${ep.id}/${trimmed}`,
        model: trimmed,
        engine: ep.id,
        engineLabel: ep.label,
        resident: null,
      });
    }
    return out;
  }

  /**
   * Every model of every engine that answers, qualified by engine. An engine
   * that is not running is reported as unreachable — not silently dropped, so
   * the settings page can say which engine is down instead of pretending the
   * model does not exist.
   */
  async discover(): Promise<{ models: FrontedModel[]; unreachable: EngineProbeFailure[] }> {
    const models: FrontedModel[] = [];
    const unreachable: EngineProbeFailure[] = [];
    for (const ep of this.endpoints) {
      try {
        let list: FrontedModel[];
        if (ep.id === "ollama") list = await this.ollamaInventory(ep);
        else if (ep.id === "lmstudio") list = await this.lmStudioInventory(ep);
        else list = await this.luInventory(ep);
        models.push(...list);
      } catch (err) {
        unreachable.push({ engine: ep.id, label: ep.label, baseUrl: ep.baseUrl, error: errorText(err) });
      }
    }
    return { models, unreachable };
  }

  /** Qualified id first, then the raw engine name if exactly one engine has it. */
  async resolve(modelId: string): Promise<{ model?: FrontedModel; available: FrontedModel[] }> {
    const { models } = await this.discover();
    const want = modelId.trim();
    const exact = models.find((m) => m.id === want);
    if (exact) return { model: exact, available: models };
    const raw = models.filter((m) => m.model === want);
    if (raw.length === 1) return { model: raw[0], available: models };
    return { available: models };
  }

  private async ollamaResident(ep: EngineEndpoint, model: string): Promise<boolean | null> {
    try {
      const ps = await this.getJson<{ models?: Array<{ name?: string; model?: string }> }>(
        `${ep.baseUrl}/api/ps`,
        `${ep.label} /api/ps`,
      );
      const names = new Set((ps.models ?? []).map((m) => String(m.name ?? m.model ?? "")));
      return names.has(model);
    } catch {
      return null;
    }
  }

  private async loadOllama(ep: EngineEndpoint, model: string): Promise<LoadOutcome> {
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.loadTimeoutMs);
    try {
      // This is how `ollama run` loads a model: one generate with an empty
      // prompt. `keep_alive` is what stops it unloading again between turns.
      const res = await this.fetchImpl(`${ep.baseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt: "", stream: false, keep_alive: "15m" }),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, engine: "ollama", model, loadedNow: false, waitedMs: Date.now() - started, error: `Ollama /api/generate answered HTTP ${res.status}: ${text.slice(0, 200)}` };
      }
      const deadline = started + this.loadTimeoutMs;
      let resident: boolean | null = false;
      while (Date.now() < deadline) {
        resident = await this.ollamaResident(ep, model);
        if (resident === true) break;
        if (resident === null) break; // engine does not report residency; generate already succeeded
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
      if (resident === false) {
        return { ok: false, engine: "ollama", model, loadedNow: false, waitedMs: Date.now() - started, error: `Ollama accepted the load but /api/ps still does not list ${model}` };
      }
      return { ok: true, engine: "ollama", model, loadedNow: true, alreadyResident: false, waitedMs: Date.now() - started, detail: `loaded with keep_alive 15m, resident per /api/ps` };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Make sure the model is in memory. Reads before it writes: a resident model
   * is never reloaded, so a hot client does not pay a load on every turn.
   */
  async ensureLoaded(modelId: string): Promise<LoadOutcome> {
    const { model, available } = await this.resolve(modelId);
    if (!model) {
      return {
        ok: false,
        loadedNow: false,
        waitedMs: 0,
        error: `No local engine has "${modelId}". Installed: ${available.map((m) => m.id).join(", ") || "none"}`,
      };
    }
    if (model.resident === true) {
      return { ok: true, engine: model.engine, model: model.model, loadedNow: false, alreadyResident: true, waitedMs: 0, detail: "already resident" };
    }
    const ep = this.endpoints.find((e) => e.id === model.engine);
    if (!ep) return { ok: false, loadedNow: false, waitedMs: 0, error: `No endpoint configured for ${model.engine}` };
    if (model.engine === "ollama") return this.loadOllama(ep, model.model);
    if (model.engine === "lmstudio") {
      const started = Date.now();
      try {
        const client = new LmStudioClient({ baseUrl: ep.baseUrl, fetchImpl: this.fetchImpl, timeoutMs: this.loadTimeoutMs });
        const r = await client.loadModel(model.model);
        return { ok: true, engine: "lmstudio", model: model.model, loadedNow: true, alreadyResident: false, waitedMs: Date.now() - started, detail: `loaded as instance ${r.instanceId} (${r.status})` };
      } catch (err) {
        return { ok: false, engine: "lmstudio", model: model.model, loadedNow: false, waitedMs: Date.now() - started, error: errorText(err) };
      }
    }
    // The LU engine loads on first request by design; there is nothing to push.
    return { ok: true, engine: "lu", model: model.model, loadedNow: false, waitedMs: 0, detail: "engine loads on first request" };
  }

  /**
   * Forward a chat completion to the engine that owns the model, after making
   * sure that model is loaded. The client's `model` is rewritten to the engine's
   * own name, because `ollama/llama3.1:8b` means nothing to Ollama.
   */
  async chat(modelId: string, payload: Record<string, unknown>): Promise<ChatOutcome> {
    const loaded = await this.ensureLoaded(modelId);
    if (!loaded.ok) return { status: 404, text: JSON.stringify({ error: { message: loaded.error ?? "model unavailable", type: "model_not_found" } }), error: loaded.error };
    const ep = this.endpoints.find((e) => e.id === loaded.engine);
    if (!ep) return { status: 500, text: JSON.stringify({ error: { message: `No endpoint for ${loaded.engine}` } }), error: "no endpoint" };
    const forward: Record<string, unknown> = { ...payload, model: loaded.model };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(this.timeoutMs, 120_000));
    try {
      const res = await this.fetchImpl(`${ep.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(forward),
        signal: ctrl.signal,
      });
      const text = await res.text();
      return { status: res.status, text, engine: loaded.engine, model: loaded.model, loadedNow: loaded.loadedNow };
    } catch (err) {
      return { status: 502, text: JSON.stringify({ error: { message: `Could not reach ${ep.label}: ${errorText(err)}` } }), engine: ep.id, model: loaded.model, error: errorText(err) };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The SillyTavern instructions Settings shows (H09 asks for a guide there). */
export const LOCAL_API_CLIENT_GUIDE = [
  "Point your app at this address (OpenAI-compatible), on this machine: http://127.0.0.1:<port>/v1",
  "Paste the Local API token below into the app's API key field. It is the only credential the address accepts.",
  "Use any model id from the list — including one that is installed but not running. It is loaded on demand.",
  "In SillyTavern: API = OpenAI-compatible, Endpoint = Custom, then paste the address and the token.",
];
