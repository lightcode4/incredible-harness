import type {
  LLMProvider,
  ProviderRequest,
  ProviderResponse,
  StreamChunk,
  ToolCall,
} from "../types.ts";

export interface MockTurn {
  content?: string;
  toolCalls?: ToolCall[];
  inputTokens?: number;
  outputTokens?: number;
  delayMs?: number;
}

export type MockHandler = (
  request: ProviderRequest,
  callIndex: number,
) => Promise<MockTurn> | MockTurn;

/**
 * Deterministic mock LLM provider for offline demos, unit tests, and CI evals.
 * Accepts either a fixed queue of turns or a dynamic handler function.
 */
export class MockProvider implements LLMProvider {
  readonly name = "mock";
  readonly defaultModel = "mock-v1";
  readonly requests: ProviderRequest[] = [];

  private readonly turns: MockTurn[];
  private readonly handler?: MockHandler;
  private callIndex = 0;

  constructor(turnsOrHandler: MockTurn[] | MockHandler) {
    if (typeof turnsOrHandler === "function") {
      this.turns = [];
      this.handler = turnsOrHandler;
    } else {
      this.turns = turnsOrHandler;
    }
  }

  private async nextTurn(request: ProviderRequest): Promise<ProviderResponse> {
    const { signal: _signal, ...cloneable } = request;
    this.requests.push(structuredClone(cloneable));
    const idx = this.callIndex++;

    const turn: MockTurn = this.handler
      ? await this.handler(request, idx)
      : (this.turns[idx] ?? { content: "(mock: no more scripted turns)" });

    if (turn.delayMs && turn.delayMs > 0) {
      await new Promise((r) => setTimeout(r, turn.delayMs));
    }

    const content = turn.content ?? "";
    const toolCalls = turn.toolCalls ?? [];
    const inputTokens =
      turn.inputTokens ??
      Math.ceil(JSON.stringify(request.messages).length / 4);
    const outputTokens =
      turn.outputTokens ??
      Math.ceil((content.length + JSON.stringify(toolCalls).length) / 4);

    return {
      content,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      },
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
    };
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    return this.nextTurn(request);
  }

  async *stream(
    request: ProviderRequest,
  ): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const response = await this.nextTurn(request);
    if (response.content) {
      // Emit in small word-sized chunks to exercise streaming code paths
      const chunks = response.content.match(/\S+\s*/g) ?? [response.content];
      for (const piece of chunks) {
        yield { type: "text_delta", text: piece };
      }
    }
    for (const tc of response.toolCalls) {
      yield { type: "tool_call", toolCall: tc };
    }
    yield { type: "usage", usage: response.usage };
    yield { type: "done", response };
    return response;
  }
}
