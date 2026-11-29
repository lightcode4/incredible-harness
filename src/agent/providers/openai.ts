import type {
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderResponse,
  StreamChunk,
  ToolCall,
} from "../types.ts";

export interface OpenAIProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
  headers?: Record<string, string>;
}

function toOpenAIMessages(systemPrompt: string | undefined, messages: Message[]): unknown[] {
  const out: unknown[] = [];
  if (systemPrompt) {
    out.push({ role: "system", content: systemPrompt });
  }
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      });
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId ?? "unknown",
        content: m.content,
      });
    } else if (m.role === "user" && m.attachments?.length) {
      const parts: unknown[] = [{ type: "text", text: m.content }];
      for (const att of m.attachments) {
        if (att.kind === "text" && att.textContent) {
          parts.push({
            type: "text",
            text: `\n<attached_file name="${att.name ?? "file"}">\n${att.textContent}\n</attached_file>`,
          });
        } else if (att.kind === "pdf" || att.mimeType === "application/pdf") {
          parts.push({
            type: "text",
            text: att.textContent
              ? `\n<attached_pdf name="${att.name ?? "document.pdf"}">\n${att.textContent}\n</attached_pdf>`
              : `\n[Attached PDF: ${att.name ?? "document.pdf"} (${Math.round((att.dataBase64.length * 3) / 4 / 1024)} KB)]`,
          });
        } else {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` },
          });
        }
      }
      out.push({ role: "user", content: parts });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

function parseJsonSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

/**
 * OpenAI-compatible Chat Completions provider.
 * Works with OpenAI, OpenRouter, Ollama, vLLM, Groq, LM Studio, and Gemini OpenAI endpoints.
 */
export class OpenAIProvider implements LLMProvider {
  readonly name = "openai";
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: OpenAIProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(
      /\/+$/,
      "",
    );
    this.defaultModel = options.defaultModel ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    this.extraHeaders = options.headers ?? {};
  }

  private buildBody(request: ProviderRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model ?? this.defaultModel,
      messages: toOpenAIMessages(request.systemPrompt, request.messages),
      stream,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.effort && /^(o1|o3|o4|gpt-5)/i.test(String(body.model))) {
      body.reasoning_effort =
        request.effort === "extra" || request.effort === "max" ? "high" : request.effort;
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }
    if (stream) {
      body.stream_options = { include_usage: true };
    }
    return body;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.extraHeaders,
    };
    if (this.apiKey) {
      h.Authorization = `Bearer ${this.apiKey}`;
    }
    return h;
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.buildBody(request, false)),
      signal: request.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI API error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
        finish_reason?: string;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };

    const choice = data.choices?.[0];
    const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? "";
    const rawContent = choice?.message?.content ?? "";
    const content = reasoning && !rawContent.includes("<think>")
      ? `<think>${reasoning}</think>\n${rawContent}`
      : rawContent;
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: parseJsonSafe(tc.function.arguments),
    }));

    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;

    return {
      content,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
      },
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      raw: data,
    };
  }

  async *stream(
    request: ProviderRequest,
  ): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.buildBody(request, true)),
      signal: request.signal,
    });

    if (!res.ok || !res.body) {
      const errText = await res.text();
      throw new Error(`OpenAI stream error (${res.status}): ${errText}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let inReasoning = false;
    const partialTools = new Map<number, { id: string; name: string; args: string }>();
    let inputTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") continue;

        let parsed: {
          choices?: Array<{
            delta?: {
              content?: string;
              reasoning_content?: string;
              reasoning?: string;
              tool_calls?: Array<{
                index: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens ?? inputTokens;
          outputTokens = parsed.usage.completion_tokens ?? outputTokens;
        }

        const delta = parsed.choices?.[0]?.delta;
        const reasoningDelta = delta?.reasoning_content ?? delta?.reasoning;
        if (reasoningDelta) {
          if (!inReasoning) {
            inReasoning = true;
            content += "<think>";
            yield { type: "text_delta", text: "<think>" };
          }
          content += reasoningDelta;
          yield { type: "text_delta", text: reasoningDelta };
        }
        if (delta?.content) {
          if (inReasoning) {
            inReasoning = false;
            content += "</think>\n";
            yield { type: "text_delta", text: "</think>\n" };
          }
          content += delta.content;
          yield { type: "text_delta", text: delta.content };
        }
        if (delta?.tool_calls) {
          if (inReasoning) {
            inReasoning = false;
            content += "</think>\n";
            yield { type: "text_delta", text: "</think>\n" };
          }
          for (const tc of delta.tool_calls) {
            const existing = partialTools.get(tc.index) ?? {
              id: tc.id ?? `call_${tc.index}`,
              name: "",
              args: "",
            };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name += tc.function.name;
            if (tc.function?.arguments) existing.args += tc.function.arguments;
            partialTools.set(tc.index, existing);
          }
        }
      }
    }
    if (inReasoning) {
      inReasoning = false;
      content += "</think>\n";
      yield { type: "text_delta", text: "</think>\n" };
    }

    const toolCalls: ToolCall[] = Array.from(partialTools.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name,
        arguments: parseJsonSafe(tc.args),
      }));

    for (const tc of toolCalls) {
      yield { type: "tool_call", toolCall: tc };
    }

    const usage = {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
    const response: ProviderResponse = {
      content,
      toolCalls,
      usage,
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
    };

    yield { type: "usage", usage };
    yield { type: "done", response };
    return response;
  }
}
