import { ProviderApiError, providerFetch } from "../provider-errors.ts";
import type {
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderResponse,
  StreamChunk,
  ToolCall,
} from "../types.ts";

export interface OpenAIProviderOptions {
  /** Provider identity, used in logs/budgets (defaults to "openai"). */
  name?: string;
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
  headers?: Record<string, string>;
}

const LEARNED_NO_IMAGE_MODELS = new Set<string>();

export function markModelNoImage(model: string): void {
  const key = model.trim().toLowerCase();
  if (key) LEARNED_NO_IMAGE_MODELS.add(key);
}

/**
 * Proactive detection for models known to be text-only (e.g. DeepSeek chat/reasoner/v3/v4,
 * Qwen Coder, Codestral, Devstral) so switching from a vision model back to a text-only model
 * mid-thread strips prior image payloads upfront with zero wasted 404/400 round-trip.
 */
/**
 * Name-based heuristic for models that natively accept image input. Shared with
 * the vision bridge so a non-vision model's images get transcribed to text.
 */
export function modelSupportsVision(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return false;
  return /\b(?:vl|vision|multimodal|omni|4o|gemini|claude|pixtral|llava|minicpm-v|internvl|moondream|bakllava)\b/.test(m);
}

export function isKnownTextOnlyModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return false;
  if (LEARNED_NO_IMAGE_MODELS.has(m)) return true;
  if (modelSupportsVision(m)) {
    return false;
  }
  // DeepSeek V4.1-Flash is natively multimodal, so the family rule below (which
  // exists for text-only DeepSeek/R1 builds) must not strip its images. V4-Pro
  // and the legacy chat/reasoner aliases stay text-only.
  if (/deepseek-(?:flash|v4[.-]?1|v4-flash)/.test(m)) return false;
  return /(?:^|\/)(?:deepseek|qwen[^/]*coder|codestral|devstral|starcoder|codellama|o1-mini|r1)/i.test(m);
}

function hasImageAttachments(messages: Message[]): boolean {
  return messages.some(
    (m) =>
      m.role === "user" &&
      Array.isArray(m.attachments) &&
      m.attachments.some(
        (att) =>
          att.kind !== "text" &&
          att.kind !== "pdf" &&
          att.mimeType !== "application/pdf" &&
          (!att.mimeType || att.mimeType.startsWith("image/")),
      ),
  );
}

export function isImageInputUnsupportedError(status: number, errText: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422 && status !== 500) return false;
  return /support image input|filter by image support|does not support image|not support image|image_url.*not supported|images? (?:are |is )?not supported|image input is not|cannot (?:process|read|accept) images?|multimodal.*not supported|does not support multimodal|vision.*not supported|missing.*(?:mmproj|vision projector)|mmproj|unknown content type.*image/i.test(
    errText,
  );
}

function toOpenAIMessages(
  systemPrompt: string | undefined,
  messages: Message[],
  opts?: { stripImages?: boolean; model?: string },
): unknown[] {
  const stripImages = Boolean(opts?.stripImages);
  const modelLabel = opts?.model || "current model";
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
      const textChunks: string[] = [m.content];
      const parts: unknown[] = [{ type: "text", text: m.content }];
      let hasImagePart = false;

      for (const att of m.attachments) {
        if (att.kind === "text" && att.textContent) {
          const block = `\n<attached_file name="${att.name ?? "file"}">\n${att.textContent}\n</attached_file>`;
          textChunks.push(block);
          parts.push({ type: "text", text: block });
        } else if (att.kind === "pdf" || att.mimeType === "application/pdf") {
          const block = att.textContent
            ? `\n<attached_pdf name="${att.name ?? "document.pdf"}">\n${att.textContent}\n</attached_pdf>`
            : `\n[Attached PDF: ${att.name ?? "document.pdf"} (${Math.round((att.dataBase64.length * 3) / 4 / 1024)} KB)]`;
          textChunks.push(block);
          parts.push({ type: "text", text: block });
        } else if (
          att.kind !== "audio" &&
          att.kind !== "video" &&
          att.kind !== "file" &&
          att.kind !== "folder" &&
          (!att.mimeType || att.mimeType.startsWith("image/"))
        ) {
          if (stripImages) {
            const note = `\n[Image attachment omitted: "${att.name ?? "image"}" (${att.mimeType || "image"}) — "${modelLabel}" does not accept image input. Switch to a vision-capable model (e.g. Claude, GPT-4o, Gemini) to inspect images visually.]`;
            textChunks.push(note);
            parts.push({ type: "text", text: note });
          } else {
            hasImagePart = true;
            parts.push({
              type: "image_url",
              image_url: { url: `data:${att.mimeType || "image/png"};base64,${att.dataBase64}` },
            });
          }
        } else {
          const block = att.textContent
            ? `\n<attached_file name="${att.name ?? "attachment"}">\n${att.textContent}\n</attached_file>`
            : `\n[Attached file: ${att.name ?? "attachment"} (${att.mimeType})]`;
          textChunks.push(block);
          parts.push({ type: "text", text: block });
        }
      }

      // Send plain string content when no image_url parts exist (prevents strict text-only endpoints from rejecting content arrays)
      out.push({ role: "user", content: hasImagePart ? parts : textChunks.join("") });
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
  readonly name: string;
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: OpenAIProviderOptions = {}) {
    this.name = options.name ?? "openai";
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(
      /\/+$/,
      "",
    );
    this.defaultModel = options.defaultModel ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    this.extraHeaders = options.headers ?? {};
  }

  private buildBody(
    request: ProviderRequest,
    stream: boolean,
    opts?: { stripImages?: boolean },
  ): Record<string, unknown> {
    const model = request.model ?? this.defaultModel;
    const body: Record<string, unknown> = {
      model,
      messages: toOpenAIMessages(request.systemPrompt, request.messages, {
        stripImages: opts?.stripImages,
        model,
      }),
      stream,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    const modelId = String(body.model ?? "");
    if (request.effort && /^(o1|o3|o4|gpt-5)/i.test(modelId)) {
      body.reasoning_effort =
        request.effort === "extra" || request.effort === "max" ? "high" : request.effort;
    } else if (request.effort && /^deepseek-(v4|flash)/i.test(modelId)) {
      // DeepSeek V4 exposes low/high/max only; anything above high means max and
      // `medium` has no equivalent, so it rounds up rather than silently down.
      body.reasoning_effort =
        request.effort === "extra" || request.effort === "max"
          ? "max"
          : request.effort === "low"
            ? "low"
            : "high";
    }
    if (request.tools.length > 0) {
      // Deterministic sort preserves prompt-cache prefix across turns (98% savings on DeepSeek)
      const isDeepSeek = this.name === "deepseek" || /deepseek/i.test(modelId) || this.baseUrl.includes("deepseek");
      const sortedTools = [...request.tools].sort((a, b) => a.name.localeCompare(b.name));
      body.tools = sortedTools.map((t) => ({
        type: "function",
        ...(isDeepSeek && t.deferLoading ? { defer_loading: true } : {}),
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
    // Provider-specific passthrough (e.g. llama.cpp `id_slot` / `cache_prompt`),
    // merged last so local engines can steer slot/caching. Only local engines set it.
    if (request.providerParams) {
      Object.assign(body, request.providerParams);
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
    const activeModel = request.model ?? this.defaultModel;
    const stripUpfront = isKnownTextOnlyModel(activeModel);
    const fetchMeta = { provider: this.name, baseUrl: this.baseUrl, model: activeModel };
    let res = await providerFetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.buildBody(request, false, { stripImages: stripUpfront })),
      signal: request.signal,
    }, fetchMeta);

    if (!res.ok) {
      const errText = await res.text();
      if (!stripUpfront && isImageInputUnsupportedError(res.status, errText) && hasImageAttachments(request.messages)) {
        LEARNED_NO_IMAGE_MODELS.add(activeModel.trim().toLowerCase());
        res = await providerFetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(this.buildBody(request, false, { stripImages: true })),
          signal: request.signal,
        }, fetchMeta);
        if (!res.ok) {
          const retryErr = await res.text();
          throw new ProviderApiError(res.status, retryErr, "OpenAI API");
        }
      } else {
        throw new ProviderApiError(res.status, errText, "OpenAI API");
      }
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
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_cache_hit_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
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
    const cacheReadTokens =
      data.usage?.prompt_cache_hit_tokens ?? data.usage?.prompt_tokens_details?.cached_tokens ?? 0;

    return {
      content,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      },
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      raw: data,
    };
  }

  async *stream(
    request: ProviderRequest,
  ): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const activeModel = request.model ?? this.defaultModel;
    const stripUpfront = isKnownTextOnlyModel(activeModel);
    const fetchMeta = { provider: this.name, baseUrl: this.baseUrl, model: activeModel };
    let res = await providerFetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.buildBody(request, true, { stripImages: stripUpfront })),
      signal: request.signal,
    }, fetchMeta);

    if (!res.ok || !res.body) {
      const errText = await res.text();
      if (!stripUpfront && isImageInputUnsupportedError(res.status, errText) && hasImageAttachments(request.messages)) {
        LEARNED_NO_IMAGE_MODELS.add(activeModel.trim().toLowerCase());
        res = await providerFetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(this.buildBody(request, true, { stripImages: true })),
          signal: request.signal,
        }, fetchMeta);
        if (!res.ok || !res.body) {
          const retryErr = await res.text();
          throw new ProviderApiError(res.status, retryErr, "OpenAI stream");
        }
      } else {
        throw new ProviderApiError(res.status, errText, "OpenAI stream");
      }
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let inReasoning = false;
    const partialTools = new Map<number, { id: string; name: string; args: string }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;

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
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            prompt_cache_hit_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number };
          };
        };
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens ?? inputTokens;
          outputTokens = parsed.usage.completion_tokens ?? outputTokens;
          const hit = parsed.usage.prompt_cache_hit_tokens ?? parsed.usage.prompt_tokens_details?.cached_tokens;
          if (typeof hit === "number" && hit > 0) cacheReadTokens = hit;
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
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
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
