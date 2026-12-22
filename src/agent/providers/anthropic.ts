import { providerFetch } from "../provider-errors.ts";
import type {
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderResponse,
  ToolCall,
} from "../types.ts";

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}

function toAnthropicMessages(messages: Message[]): unknown[] {
  const out: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];

  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "assistant") {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: tc.arguments,
        });
      }
      out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
    } else if (m.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: m.toolCallId ?? "unknown",
        content: m.content,
        is_error: m.isError ?? false,
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user") {
        prev.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    } else {
      const blocks: unknown[] = [{ type: "text", text: m.content }];
      for (const att of m.attachments ?? []) {
        if (att.kind === "text" && att.textContent) {
          blocks.push({
            type: "text",
            text: `\n<attached_file name="${att.name ?? "file"}">\n${att.textContent}\n</attached_file>`,
          });
        } else if (att.kind === "pdf" || att.mimeType === "application/pdf") {
          blocks.push({
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: att.dataBase64 },
          });
        } else if (
          att.kind === "audio" ||
          att.kind === "video" ||
          att.kind === "file" ||
          att.kind === "folder" ||
          (att.mimeType && !att.mimeType.startsWith("image/"))
        ) {
          blocks.push({
            type: "text",
            text: att.textContent
              ? `\n<attached_file name="${att.name ?? "attachment"}">\n${att.textContent}\n</attached_file>`
              : `\n[Attached ${att.kind ?? "file"}: ${att.name ?? "attachment"} (${att.mimeType || "application/octet-stream"})${att.savedPath ? ` saved at ${att.savedPath}` : ""}]`,
          });
        } else {
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: att.mimeType || "image/png", data: att.dataBase64 },
          });
        }
      }
      out.push({ role: "user", content: blocks });
    }
  }

  return out;
}

/**
 * Anthropic Messages API provider (zero-dependency fetch implementation).
 */
export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: AnthropicProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com/v1").replace(/\/+$/, "");
    this.defaultModel =
      options.defaultModel ?? process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514";
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const effort = request.effort;
    const defaultMaxTokens =
      effort === "max"
        ? 32768
        : effort === "extra"
          ? 24576
          : effort === "high"
            ? 16384
            : effort === "medium"
              ? 8192
              : 4096;
    const body: Record<string, unknown> = {
      model: request.model ?? this.defaultModel,
      max_tokens: request.maxTokens ?? defaultMaxTokens,
      messages: toAnthropicMessages(request.messages),
    };
    if (request.systemPrompt) body.system = request.systemPrompt;
    if (effort === "medium" || effort === "high" || effort === "extra" || effort === "max") {
      const budget =
        effort === "max"
          ? 28000
          : effort === "extra"
            ? 18000
            : effort === "high"
              ? 10000
              : 4000;
      body.thinking = {
        type: "enabled",
        budget_tokens: budget,
      };
    } else if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.tools.length > 0) {
      // Deterministic sort + optional defer_loading keeps prompt-cache prefixes byte-identical
      const sortedTools = [...request.tools].sort((a, b) => a.name.localeCompare(b.name));
      body.tools = sortedTools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(t.deferLoading ? { defer_loading: true } : {}),
      }));
    }

    const res = await providerFetch(`${this.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal: request.signal,
    }, { provider: "Anthropic", baseUrl: this.baseUrl, model: String(body.model) });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Anthropic API error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      content?: Array<
        | { type: "thinking"; thinking?: string }
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
      >;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };

    let content = "";
    const toolCalls: ToolCall[] = [];

    for (const block of data.content ?? []) {
      if (block.type === "thinking" && block.thinking) {
        content += `<think>${block.thinking}</think>\n`;
      } else if (block.type === "text") {
        content += block.text;
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: block.input ?? {},
        });
      }
    }

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;

    return {
      content,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        cacheReadTokens: data.usage?.cache_read_input_tokens ?? 0,
        cacheCreationTokens: data.usage?.cache_creation_input_tokens ?? 0,
      },
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      raw: data,
    };
  }
}
