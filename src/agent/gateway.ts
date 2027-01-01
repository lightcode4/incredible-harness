import { randomUUID, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { loadHarnessConfig, resolveRuntimeProfile } from "./config.ts";
import { buildEnrichedSystemPrompt, createMemoryTools, MemoryStore } from "./customization.ts";
import { createSkillRouterTools } from "./skill-router.ts";
import { createSkillTools } from "./skills-loader.ts";
import { AgentHarness } from "./harness.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { CodebaseIndex, createCodeSearchTool } from "./rag.ts";
import { createBuiltinTools } from "./tools/builtins.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { ImageAttachment, LLMProvider } from "./types.ts";

export interface AgentGatewayOptions {
  workspaceDir: string;
  provider: LLMProvider;
  model?: string;
  port?: number;
  host?: string;
  /** Optional API key required via `Authorization: Bearer <key>`. */
  apiKey?: string;
  permissions?: PermissionEngine;
}

interface OpenAIChatRequest {
  model?: string;
  stream?: boolean;
  messages?: Array<{
    role: string;
    content:
      | string
      | Array<
          | { type: "text"; text: string }
          | { type: "image_url"; image_url: { url: string } }
        >;
  }>;
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as T;
}

function extractLastUserTurn(messages: OpenAIChatRequest["messages"] = []): {
  prompt: string;
  attachments: ImageAttachment[];
} {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return { prompt: "", attachments: [] };
  if (typeof lastUser.content === "string") {
    return { prompt: lastUser.content, attachments: [] };
  }
  const textParts: string[] = [];
  const attachments: ImageAttachment[] = [];
  for (const part of lastUser.content) {
    if (part.type === "text") textParts.push(part.text);
    else if (part.type === "image_url" && part.image_url?.url.startsWith("data:")) {
      const m = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
      if (m && m[1] && m[2]) {
        attachments.push({ mimeType: m[1], dataBase64: m[2] });
      }
    }
  }
  return { prompt: textParts.join("\n"), attachments };
}

/**
 * OpenAI-compatible HTTP Agent Gateway (`POST /v1/chat/completions`, `GET /v1/models`).
 * Lets external IDEs, CLIs, or OpenAI SDK clients call your full `my-harness` agent
 * (including tools, codebase RAG, workspace rules, and persistent memory).
 */
export async function startAgentGateway(options: AgentGatewayOptions): Promise<{
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}> {
  const workspaceDir = path.resolve(options.workspaceDir);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4320;
  const memoryStore = new MemoryStore(workspaceDir);
  const codeIndex = new CodebaseIndex(workspaceDir);
  await codeIndex.load();

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      });
      res.end();
      return;
    }

    if (options.apiKey) {
      const auth = req.headers.authorization ?? "";
      const prefix = "Bearer ";
      const presented = auth.startsWith(prefix) ? auth.slice(prefix.length) : "";
      // Constant-time comparison so a wrong key cannot be recovered by timing
      // the 401 response (mirrors remote-control-manager.ts). Length is part of
      // the secret, so equal-length buffers are required before timingSafeEqual.
      const expected = Buffer.from(options.apiKey, "utf8");
      const got = Buffer.from(presented, "utf8");
      const ok = got.length === expected.length && timingSafeEqual(got, expected);
      if (!ok) {
        sendJson(res, 401, { error: { message: "Invalid API key" } });
        return;
      }
    }

    const url = new URL(req.url ?? "/", `http://${host}:${port}`);

    try {
      if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
        const modelId = options.model ?? options.provider.defaultModel;
        sendJson(res, 200, {
          object: "list",
          data: [
            { id: "my-harness", object: "model", owned_by: "my-harness" },
            { id: modelId, object: "model", owned_by: options.provider.name },
          ],
        });
        return;
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")
      ) {
        const body = await readJson<OpenAIChatRequest>(req);
        const { prompt, attachments } = extractLastUserTurn(body.messages);
        const completionId = `chatcmpl-${randomUUID().slice(0, 12)}`;
        const created = Math.floor(Date.now() / 1000);
        const responseModel = body.model ?? options.model ?? options.provider.defaultModel;

        const tools = new ToolRegistry()
          .registerAll(createBuiltinTools())
          .registerAll(createMemoryTools(memoryStore))
          .registerAll(createSkillTools())
          .register(createCodeSearchTool(codeIndex));
        tools.registerAll(createSkillRouterTools(workspaceDir, tools));

        const { config: gwConfig } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} }));
        const rtProfile = resolveRuntimeProfile(gwConfig);
        const enriched = await buildEnrichedSystemPrompt(
          "You are my-harness running via the OpenAI-compatible Agent Gateway.",
          workspaceDir,
          { skillLoadDepth: rtProfile.skillLoadDepth, skillPreloadScope: rtProfile.skillPreloadScope },
        );

        const harness = new AgentHarness({
          provider: options.provider,
          model: options.model,
          effort: rtProfile.effort,
          maxTurns: rtProfile.maxTurns,
          parallelTools: rtProfile.parallelTools,
          systemPrompt: enriched.systemPrompt,
          workspaceDir,
          tools,
          permissions: options.permissions ?? PermissionPresets.readOnly(),
        });

        // Pre-seed prior conversation history (excluding the final user message which stream() adds)
        const prior = (body.messages ?? []).slice(0, -1);
        for (const m of prior) {
          if (m.role === "user" || m.role === "assistant") {
            harness.context.add({
              role: m.role,
              content: typeof m.content === "string" ? m.content : "",
            });
          }
        }

        if (body.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "Access-Control-Allow-Origin": "*",
          });

          const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
            res.write(
              `data: ${JSON.stringify({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [{ index: 0, delta, finish_reason: finishReason }],
              })}\n\n`,
            );
          };

          writeChunk({ role: "assistant" });
          for await (const ev of harness.stream(prompt, { attachments })) {
            if (ev.type === "text_delta") {
              writeChunk({ content: ev.text });
            } else if (ev.type === "run_end") {
              writeChunk({}, "stop");
            }
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const result = await harness.run(prompt, { attachments });
        sendJson(res, 200, {
          id: completionId,
          object: "chat.completion",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: result.output },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: result.usage.inputTokens,
            completion_tokens: result.usage.outputTokens,
            total_tokens: result.usage.totalTokens,
          },
        });
        return;
      }

      sendJson(res, 404, { error: { message: "Not found" } });
    } catch (err) {
      sendJson(res, 500, {
        error: { message: err instanceof Error ? err.message : String(err) },
      });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
