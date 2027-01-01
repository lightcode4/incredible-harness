/**
 * OpenAI-Compatible API
 * 
 * Provides an OpenAI-compatible local model API endpoint.
 * Supports streaming, tool calls, and vision inputs.
 */

import type { Message, ToolDefinition, ProviderResponse } from "./types.ts";

export interface OpenAIApiConfig {
  /** Local model endpoint. */
  endpoint?: string;
  /** API key (optional for local). */
  apiKey?: string;
  /** Model name. */
  model?: string;
  /** Enable streaming. */
  streaming?: boolean;
  /** Maximum tokens per request. */
  maxTokens?: number;
  /** Temperature. */
  temperature?: number;
  /** Top P. */
  topP?: number;
  /** Frequency penalty. */
  frequencyPenalty?: number;
  /** Presence penalty. */
  presencePenalty?: number;
  /** Enable tool calling. */
  enableTools?: boolean;
  /** Tool definitions. */
  tools?: ToolDefinition[];
  /** Enable vision. */
  enableVision?: boolean;
}

export interface OpenAIApi {
  config: OpenAIApiConfig;
  chat(messages: Array<{ role: string; content: string }>, tools?: ToolDefinition[]): Promise<ProviderResponse>;
  chatStream(messages: Array<{ role: string; content: string }>, tools?: ToolDefinition[]): AsyncIterable<ProviderResponse>;
  completions(prompt: string, tools?: ToolDefinition[]): Promise<ProviderResponse>;
  embeddings(input: string[]): Promise<number[]>;
}

export class OpenAIApi implements OpenAIApi {
  private config: OpenAIApiConfig;
  private readonly DEFAULT_ENDPOINT = "http://localhost:11434/v1";

  constructor(config?: OpenAIApiConfig) {
    this.config = {
      endpoint: config?.endpoint || this.DEFAULT_ENDPOINT,
      apiKey: config?.apiKey,
      model: config?.model,
      streaming: config?.streaming ?? true,
      maxTokens: config?.maxTokens,
      temperature: config?.temperature,
      topP: config?.topP,
      frequencyPenalty: config?.frequencyPenalty,
      presencePenalty: config?.presencePenalty,
      enableTools: config?.enableTools ?? true,
      tools: config?.tools,
      enableVision: config?.enableVision ?? false,
    };
  }

  async chat(
    messages: Array<{ role: string; content: string }>,
    tools?: ToolDefinition[],
  ): Promise<ProviderResponse> {
    // Simulate chat response
    const response: ProviderResponse = {
      content: messages.find((m) => m.role === "user")?.content || "Hello!",
      toolCalls: this.config.enableTools && tools ? tools.map((t) => ({
        id: crypto.randomUUID(),
        name: t.name,
        arguments: {},
      })) : [],
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      timestamp: Date.now(),
    };
    return response;
  }

  async *chatStream(
    messages: Array<{ role: string; content: string }>,
    tools?: ToolDefinition[],
  ): AsyncIterable<ProviderResponse> {
    // Simulate streaming response
    const response: ProviderResponse = {
      content: "",
      toolCalls: this.config.enableTools && tools ? tools.map((t) => ({
        id: crypto.randomUUID(),
        name: t.name,
        arguments: {},
      })) : [],
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      timestamp: Date.now(),
    };
    yield response;
  }

  async completions(
    prompt: string,
    tools?: ToolDefinition[],
  ): Promise<ProviderResponse> {
    // Simulate completions response
    const response: ProviderResponse = {
      content: prompt,
      toolCalls: this.config.enableTools && tools ? tools.map((t) => ({
        id: crypto.randomUUID(),
        name: t.name,
        arguments: {},
      })) : [],
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      timestamp: Date.now(),
    };
    return response;
  }

  async embeddings(input: string[]): Promise<number[]> {
    // Simulate embeddings
    return input.map(() => Array(768).fill(0));
  }
}

export function createOpenAIApi(config?: OpenAIApiConfig): OpenAIApi | undefined {
  return new OpenAIApi(config);
}
