import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { parsePromptToolCalls } from "./local.ts";

/**
 * Tool-call-normalizing OpenAI shim for local `llama-server`.
 *
 * Why this exists: external agent frameworks (e.g. a LiteLLM proxy) call a local
 * OpenAI-compatible `/v1/chat/completions` endpoint and expect assistant tool
 * calls to come back as structured `message.tool_calls`. `llama-server --jinja`
 * only emits native `tool_calls` when the model produces the exact template
 * format (`<tool_call>…`); smaller/quantized models frequently emit the call as
 * plain text instead (a ```json fence or a bare JSON object). The consumer then
 * sees no `tool_calls`, the agent calls nothing, and the run fails silently.
 *
 * This shim fronts the tuned `llama-server`: native `tool_calls` pass straight
 * through, and text-formatted calls are rescued into proper OpenAI `tool_calls`
 * using the same {@link parsePromptToolCalls} logic the in-process provider uses.
 */

interface ChatMessage {
  role?: string;
  content?: string | null;
  tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
}
interface ChatChoice {
  index?: number;
  message?: ChatMessage;
  finish_reason?: string | null;
}
interface ChatCompletion {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices?: ChatChoice[];
  [k: string]: unknown;
}
interface ChatRequest {
  model?: string;
  stream?: boolean;
  tools?: Array<{ type?: string; function?: { name?: string } }>;
  [k: string]: unknown;
}

/**
 * Rewrite any choice that carries a text-formatted tool call into OpenAI
 * `message.tool_calls`. Native `tool_calls` are left untouched. Rescue only runs
 * when the request declared tools (`validToolNames` non-null); when names are
 * known they also filter out JSON that doesn't match a real tool. Mutates and
 * returns `data`, plus whether anything was rescued.
 */
export function normalizeChatCompletion(
  data: ChatCompletion,
  validToolNames: string[] | null,
): { data: ChatCompletion; rescued: boolean } {
  if (validToolNames === null || !Array.isArray(data?.choices)) return { data, rescued: false };
  let rescued = false;

  for (const choice of data.choices) {
    const msg = choice?.message;
    if (!msg) continue;
    // Already native tool calls — leave as-is (the strong-model / correct path).
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) continue;
    if (typeof msg.content !== "string" || msg.content.trim() === "") continue;

    const { cleanContent, toolCalls } = parsePromptToolCalls(msg.content);
    if (toolCalls.length === 0) continue;

    const picked =
      validToolNames.length > 0 ? toolCalls.filter((tc) => validToolNames.includes(tc.name)) : toolCalls;
    if (picked.length === 0) continue;

    msg.tool_calls = picked.map((tc) => ({
      id: tc.id && /^call_/.test(tc.id) ? tc.id : `call_${randomUUID().slice(0, 24)}`,
      type: "function",
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
    }));
    const leftover = cleanContent.trim();
    msg.content = leftover.length > 0 ? leftover : null;
    choice.finish_reason = "tool_calls";
    rescued = true;
  }

  return { data, rescued };
}

/** Tool names a chat request declared, or null when it declared none. */
export function requestToolNames(body: ChatRequest): string[] | null {
  if (!Array.isArray(body?.tools) || body.tools.length === 0) return null;
  return body.tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string");
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as T;
}

export interface LocalOpenAIShimOptions {
  /** Base URL of the upstream llama-server (e.g. http://127.0.0.1:49855), no /v1 suffix. */
  upstreamBaseUrl: string;
  port?: number;
  host?: string;
}

/**
 * Start the shim HTTP server. Exposes `POST /v1/chat/completions` (tool-call
 * normalized) and proxies `GET /v1/models`, `/models`, `/props`, `/health` to
 * the upstream server. Buffers upstream (non-stream) for reliable tool-call
 * detection and re-emits SSE when the client asked for a stream.
 */
export async function startLocalOpenAIShim(options: LocalOpenAIShimOptions): Promise<{
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8080;
  const upstream = options.upstreamBaseUrl.replace(/\/+$/, "");

  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...cors });
    res.end(JSON.stringify(body));
  };

  const streamOut = (res: ServerResponse, data: ChatCompletion): void => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive", ...cors });
    const base = { id: data.id ?? `chatcmpl-${randomUUID().slice(0, 12)}`, object: "chat.completion.chunk", created: data.created ?? Math.floor(Date.now() / 1000), model: data.model };
    const choice = data.choices?.[0];
    const msg = choice?.message;
    const emit = (delta: Record<string, unknown>, finish: string | null = null): void => {
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    };
    emit({ role: "assistant" });
    if (msg?.tool_calls?.length) {
      emit({ tool_calls: msg.tool_calls.map((tc, index) => ({ index, id: tc.id, type: "function", function: tc.function })) });
    } else if (typeof msg?.content === "string" && msg.content.length > 0) {
      emit({ content: msg.content });
    }
    emit({}, choice?.finish_reason ?? "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);

      if (req.method === "GET" && ["/v1/models", "/models", "/props", "/health"].includes(url.pathname)) {
        const upRes = await fetch(`${upstream}${url.pathname}`);
        const text = await upRes.text();
        res.writeHead(upRes.status, { "Content-Type": upRes.headers.get("content-type") ?? "application/json", ...cors });
        res.end(text);
        return;
      }

      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
        const body = await readJson<ChatRequest>(req);
        const wantStream = body.stream === true;
        const names = requestToolNames(body);

        // Always buffer upstream so tool-call rescue sees the whole message.
        const upRes = await fetch(`${upstream}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, stream: false }),
        });
        const raw = await upRes.text();
        if (!upRes.ok) {
          res.writeHead(upRes.status, { "Content-Type": upRes.headers.get("content-type") ?? "application/json", ...cors });
          res.end(raw);
          return;
        }
        const { data } = normalizeChatCompletion(JSON.parse(raw) as ChatCompletion, names);
        if (wantStream) streamOut(res, data);
        else sendJson(res, 200, data);
        return;
      }

      sendJson(res, 404, { error: { message: "Not found" } });
    } catch (err) {
      sendJson(res, 502, { error: { message: err instanceof Error ? err.message : String(err) } });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    server,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
