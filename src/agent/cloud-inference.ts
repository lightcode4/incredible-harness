import { ProviderApiError } from "./provider-errors.ts";
import type {
  LLMProvider,
  ProviderRequest,
  ProviderResponse,
  ProviderToolSpec,
  StreamChunk,
} from "./types.ts";

export interface CloudInferenceConfig {
  enabled: boolean;
  /** Cloud provider id and model, using the keys already saved under Models. */
  provider: string;
  modelId?: string;
  /** Local provider id and model to try first. */
  localProvider?: string;
  localModel?: string;
  /** When false, a local failure is reported and nothing is sent to the cloud. */
  autoFailover?: boolean;
  /** How long the local model may stay silent before the cloud takes over. */
  localTimeoutMs?: number;
  maxConcurrency?: number;
  /** Extra cloud attempts after a rate limit, server error or dropped connection. */
  retryCount?: number;
  retryDelayMs?: number;
}

export interface CloudUsage {
  provider: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  timestamp: number;
}

export interface HybridResult {
  response: ProviderResponse;
  ranOn: "local" | "cloud";
  provider: string;
  model: string;
  latencyMs: number;
  /** Why the local model was not used, when the cloud answered. */
  localError?: string;
}

export interface CloudInferenceDeps {
  local?: () => Promise<LLMProvider>;
  cloud?: () => Promise<LLMProvider>;
  /** Quick check that the local server answers. */
  probeLocal?: () => Promise<boolean>;
  /** Throws when cloud use is currently not allowed (offline lock, budget cap). */
  assertCloudAllowed?: () => Promise<void> | void;
  onCloudUsage?: (usage: CloudUsage, response: ProviderResponse) => Promise<void> | void;
}

export const DEFAULT_LOCAL_TIMEOUT_MS = 60_000;
const MAX_HISTORY = 200;

export class LocalModelTimeoutError extends Error {
  constructor(ms: number) {
    super(`The local model sent nothing for ${Math.round(ms / 1000)} seconds.`);
    this.name = "LocalModelTimeoutError";
  }
}

/** Run `work` with a deadline. On expiry its signal aborts, so the request does not linger. */
async function withDeadline<T>(
  ms: number,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  outer?.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOuterAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new LocalModelTimeoutError(ms);
      reject(error);
      controller.abort(error);
    }, ms);
    onOuterAbort = () => {
      reject(outer!.reason);
      controller.abort(outer!.reason);
    };
    outer?.addEventListener("abort", onOuterAbort, { once: true });
  });
  try {
    return await Promise.race([work(controller.signal), stop]);
  } finally {
    clearTimeout(timer);
    if (onOuterAbort) outer?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Wrap a provider so that a model which never starts answering fails after `ms`,
 * instead of holding the turn open forever. Once the first chunk arrives a stream
 * may take as long as it likes. All other members behave as on the original.
 */
export function withFirstTokenTimeout(provider: LLMProvider, ms: number): LLMProvider {
  const complete = (request: ProviderRequest): Promise<ProviderResponse> =>
    withDeadline(ms, request.signal, (signal) => provider.complete({ ...request, signal }));

  async function* stream(request: ProviderRequest): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const controller = new AbortController();
    const forward = (): void => controller.abort(request.signal?.reason);
    if (request.signal?.aborted) forward();
    else request.signal?.addEventListener("abort", forward, { once: true });
    const inner = provider.stream!({ ...request, signal: controller.signal });
    let finished = false;
    try {
      let step = await withDeadline(ms, request.signal, () => inner.next());
      while (!step.done) {
        yield step.value;
        step = await inner.next();
      }
      finished = true;
      return step.value;
    } finally {
      request.signal?.removeEventListener("abort", forward);
      if (!finished) {
        controller.abort();
        // Not awaited: a generator stuck on a silent server would never settle.
        void inner.return(undefined as never).catch(() => undefined);
      }
    }
  }

  return new Proxy(provider, {
    get(target, key) {
      if (key === "complete") return complete;
      if (key === "stream") return target.stream ? stream : undefined;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function isRetryable(error: unknown): boolean {
  if (error instanceof ProviderApiError) {
    const { status } = error.detail;
    return status === 429 || status >= 500;
  }
  // fetch reports refused, reset and DNS failures as TypeError.
  return error instanceof TypeError || (error instanceof Error && /ECONN|Cannot reach|Timed out|socket/i.test(error.message));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Local model first; the cloud only when the local one fails and failover is on. */
export class CloudInference {
  private readonly config: CloudInferenceConfig;
  private readonly deps: CloudInferenceDeps;
  private readonly history: CloudUsage[] = [];
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(config: CloudInferenceConfig, deps: CloudInferenceDeps) {
    this.config = config;
    this.deps = deps;
  }

  isCloudAvailable(): boolean {
    return this.config.enabled && Boolean(this.config.provider && this.deps.cloud);
  }

  async isLocalAvailable(): Promise<boolean> {
    if (!this.deps.local) return false;
    return this.deps.probeLocal ? this.deps.probeLocal().catch(() => false) : true;
  }

  async selectProvider(): Promise<"local" | "cloud" | "none"> {
    if (await this.isLocalAvailable()) return "local";
    return this.isCloudAvailable() && this.config.autoFailover !== false ? "cloud" : "none";
  }

  async executeCloud(prompt: string, tools: ProviderToolSpec[] = [], signal?: AbortSignal): Promise<HybridResult> {
    if (!this.isCloudAvailable()) throw new Error("Choose a cloud provider first.");
    return this.limited(async () => {
      const provider = await this.deps.cloud!();
      const retries = Math.max(0, this.config.retryCount ?? 1);
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        // Checked before every attempt: the lock may have been turned on meanwhile.
        await this.deps.assertCloudAllowed?.();
        const startedAt = Date.now();
        try {
          const response = await provider.complete(this.request(prompt, tools, this.config.modelId, signal));
          const model = this.config.modelId || provider.defaultModel;
          const usage: CloudUsage = {
            provider: this.config.provider,
            modelId: model,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            totalTokens: response.usage.totalTokens,
            latencyMs: Date.now() - startedAt,
            timestamp: Date.now(),
          };
          this.history.push(usage);
          if (this.history.length > MAX_HISTORY) this.history.shift();
          await this.deps.onCloudUsage?.(usage, response);
          return { response, ranOn: "cloud", provider: this.config.provider, model, latencyMs: usage.latencyMs };
        } catch (error) {
          if (signal?.aborted || attempt >= retries || !isRetryable(error)) throw error;
          await sleep((this.config.retryDelayMs ?? 1_000) * 2 ** attempt, signal);
        }
      }
    });
  }

  async executeHybrid(prompt: string, tools: ProviderToolSpec[] = [], signal?: AbortSignal): Promise<HybridResult> {
    let localError: string;
    try {
      if (!this.deps.local) throw new Error("No local model is set.");
      if (!(await this.isLocalAvailable())) throw new Error("The local model server is not running.");
      const provider = await this.deps.local();
      const startedAt = Date.now();
      const response = await withDeadline(this.config.localTimeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS, signal, (inner) =>
        provider.complete(this.request(prompt, tools, this.config.localModel, inner)),
      );
      return {
        response,
        ranOn: "local",
        provider: this.config.localProvider || provider.name,
        model: this.config.localModel || provider.defaultModel,
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      // The user pressing Stop is not a local failure.
      if (signal?.aborted) throw error;
      localError = error instanceof Error ? error.message : String(error);
    }
    if (this.config.autoFailover === false || !this.isCloudAvailable()) {
      throw new Error(`The local model failed and nothing was sent to the cloud: ${localError}`);
    }
    return { ...(await this.executeCloud(prompt, tools, signal)), localError };
  }

  getUsageHistory(): CloudUsage[] {
    return [...this.history];
  }

  clearUsageHistory(): void {
    this.history.length = 0;
  }

  private request(
    prompt: string,
    tools: ProviderToolSpec[],
    model: string | undefined,
    signal?: AbortSignal,
  ): ProviderRequest {
    return { model: model || undefined, messages: [{ role: "user", content: prompt }], tools, signal };
  }

  private async limited<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= Math.max(1, this.config.maxConcurrency ?? 4)) {
      // The finishing call hands its slot over, so `active` stays unchanged here.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

export function createCloudInference(
  config: CloudInferenceConfig | undefined,
  deps: CloudInferenceDeps,
): CloudInference | undefined {
  return config?.enabled ? new CloudInference(config, deps) : undefined;
}
