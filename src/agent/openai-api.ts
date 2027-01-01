import { endpointPath, parseEndpoint } from "./outbound-endpoint.ts";
import { ProviderApiError } from "./provider-errors.ts";
import { OpenAIProvider } from "./providers/openai.ts";
import type {
  Message,
  ProviderRequest,
  ProviderResponse,
  ProviderToolSpec,
  StreamChunk,
  TokenUsage,
} from "./types.ts";

export interface OpenAIApiConfig {
  /** Base address including the version, e.g. http://localhost:11434/v1 */
  endpoint?: string;
  apiKey?: string;
  model?: string;
  embeddingModel?: string;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  timeoutMs?: number;
}

export interface EmbeddingsResult {
  model: string;
  vectors: number[][];
  usage: TokenUsage;
}

export const DEFAULT_OPENAI_API_ENDPOINT = "http://localhost:11434/v1";

/** Client for any server that speaks the OpenAI HTTP API (Ollama, LM Studio, vLLM, OpenAI itself…). */
export class OpenAIApi {
  readonly endpoint: string;
  private readonly config: OpenAIApiConfig;
  private readonly provider: OpenAIProvider;

  constructor(config: OpenAIApiConfig = {}) {
    this.config = config;
    this.endpoint = parseEndpoint(config.endpoint || DEFAULT_OPENAI_API_ENDPOINT, "Server address")
      .toString()
      .replace(/\/+$/, "");
    this.provider = new OpenAIProvider({
      name: "openai-api",
      baseUrl: this.endpoint,
      // Explicitly empty when unset: the provider would otherwise send OPENAI_API_KEY to this server.
      apiKey: config.apiKey ?? "",
      defaultModel: config.model || "",
    });
  }

  chat(messages: Message[], tools: ProviderToolSpec[] = [], signal?: AbortSignal): Promise<ProviderResponse> {
    return this.provider.complete(this.request(messages, tools, this.signal(signal)));
  }

  /** Yields text as it arrives; the generator's return value is the complete response. */
  async *chatStream(
    messages: Message[],
    tools: ProviderToolSpec[] = [],
    signal?: AbortSignal,
  ): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    return yield* this.provider.stream(this.request(messages, tools, signal));
  }

  /** The older plain-text endpoint, for base models without a chat template. */
  async completions(prompt: string, signal?: AbortSignal): Promise<{ text: string; usage: TokenUsage }> {
    const data = await this.post<{ choices?: Array<{ text?: string }>; usage?: RawUsage }>(
      "/completions",
      { model: this.requireModel(), prompt, ...this.sampling(), ...this.limits() },
      signal,
    );
    const text = data.choices?.[0]?.text;
    if (typeof text !== "string") throw new Error("The server's reply contained no completion text.");
    return { text, usage: toUsage(data.usage) };
  }

  /** One vector per input, in input order. */
  async embeddings(input: string[], signal?: AbortSignal): Promise<EmbeddingsResult> {
    if (input.length === 0) return { model: "", vectors: [], usage: toUsage(undefined) };
    const model = this.config.embeddingModel || this.requireModel();
    const data = await this.post<{
      model?: string;
      data?: Array<{ index?: number; embedding?: number[] }>;
      usage?: RawUsage;
    }>("/embeddings", { model, input }, signal);
    const vectors: number[][] = [];
    (data.data ?? []).forEach((row, i) => {
      if (Array.isArray(row.embedding)) vectors[row.index ?? i] = row.embedding;
    });
    if (vectors.length !== input.length || vectors.includes(undefined as never)) {
      throw new Error(`The server returned ${data.data?.length ?? 0} vectors for ${input.length} texts.`);
    }
    return { model: data.model ?? model, vectors, usage: toUsage(data.usage) };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetch(endpointPath(this.endpoint, "/models"), {
      headers: this.headers(),
      signal: signal ?? AbortSignal.timeout(8_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ProviderApiError(res.status, text, "Model list");
    const data = parse<{ data?: Array<{ id?: string }> }>(text);
    return (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  }

  private request(messages: Message[], tools: ProviderToolSpec[], signal?: AbortSignal): ProviderRequest {
    return {
      model: this.requireModel(),
      messages,
      tools,
      temperature: this.config.temperature,
      maxTokens: this.config.maxTokens,
      providerParams: this.sampling(),
      signal,
    };
  }

  private sampling(): Record<string, unknown> {
    const { topP, frequencyPenalty, presencePenalty } = this.config;
    return {
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...(frequencyPenalty !== undefined ? { frequency_penalty: frequencyPenalty } : {}),
      ...(presencePenalty !== undefined ? { presence_penalty: presencePenalty } : {}),
    };
  }

  private limits(): Record<string, unknown> {
    const { temperature, maxTokens } = this.config;
    return {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    };
  }

  private requireModel(): string {
    if (!this.config.model) throw new Error("Choose a model first.");
    return this.config.model;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
    };
  }

  private signal(outer?: AbortSignal): AbortSignal {
    const limit = AbortSignal.timeout(this.config.timeoutMs ?? 300_000);
    return outer ? AbortSignal.any([outer, limit]) : limit;
  }

  private async post<T>(suffix: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(endpointPath(this.endpoint, suffix), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: this.signal(signal),
    });
    const text = await res.text();
    if (!res.ok) throw new ProviderApiError(res.status, text, "OpenAI-compatible server");
    return parse<T>(text);
  }
}

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

function toUsage(raw: RawUsage | undefined): TokenUsage {
  const inputTokens = raw?.prompt_tokens ?? 0;
  const outputTokens = raw?.completion_tokens ?? 0;
  return { inputTokens, outputTokens, totalTokens: raw?.total_tokens ?? inputTokens + outputTokens };
}

function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("The server's reply was not JSON. Check that the address ends in /v1.");
  }
}

export function createOpenAIApi(config: OpenAIApiConfig = {}): OpenAIApi {
  return new OpenAIApi(config);
}
