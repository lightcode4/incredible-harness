import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { APP_NAME, APP_RELEASE_CODENAME, APP_RELEASE_DISPLAY, APP_VERSION } from "./version.ts";

export interface AcpJsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpSessionHandler {
  runPrompt: (opts: {
    sessionId: string;
    prompt: string;
    workspaceDir: string;
    signal: AbortSignal;
    onDelta: (text: string) => void;
    onThought?: (thought: string) => void;
    onToolStart?: (toolName: string, args: Record<string, unknown>) => void;
    onToolEnd?: (toolName: string, output: string, isError: boolean) => void;
  }) => Promise<{ output: string; stopReason?: string }>;
}

/**
 * Agent Client Protocol (ACP) JSON-RPC 2.0 Server over stdio (`lightcode4 --acp` / `--profile acp`).
 * Compatible with Zed, JetBrains, Neovim, VS Code, AgentsRoom, and any ACP-compliant terminal bridge.
 */
export class AcpStdioServer {
  private readonly workspaceDir: string;
  private readonly handler: AcpSessionHandler;
  private readonly sessions = new Map<string, { id: string; workspaceDir: string; createdAt: number }>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly output: Writable;

  constructor(opts: { workspaceDir: string; handler: AcpSessionHandler; output?: Writable }) {
    this.workspaceDir = opts.workspaceDir;
    this.handler = opts.handler;
    this.output = opts.output ?? process.stdout;
  }

  private writeJson(payload: unknown): void {
    this.output.write(JSON.stringify(payload) + "\n");
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  async handleMessage(req: AcpJsonRpcRequest): Promise<AcpJsonRpcResponse | null> {
    const id = req.id ?? null;
    try {
      switch (req.method) {
        case "initialize": {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2026-12",
              agentInfo: {
                name: APP_NAME,
                version: APP_VERSION,
                codename: APP_RELEASE_CODENAME,
                display: APP_RELEASE_DISPLAY,
              },
              capabilities: {
                streaming: true,
                thoughtChunks: true,
                toolCalls: true,
                multimodal: true,
                cancellation: true,
              },
            },
          };
        }

        case "session/new": {
          const sessionId = String(req.params?.sessionId || `acp_${randomUUID().slice(0, 8)}`);
          const dir = String(req.params?.cwd || this.workspaceDir);
          this.sessions.set(sessionId, { id: sessionId, workspaceDir: dir, createdAt: Date.now() });
          return {
            jsonrpc: "2.0",
            id,
            result: { sessionId, cwd: dir },
          };
        }

        case "session/cancel": {
          const sid = String(req.params?.sessionId || "");
          const ctrl = this.activeControllers.get(sid);
          if (ctrl) {
            ctrl.abort();
            this.activeControllers.delete(sid);
          }
          return { jsonrpc: "2.0", id, result: { cancelled: Boolean(ctrl) } };
        }

        case "session/prompt": {
          const sid = String(req.params?.sessionId || "default");
          const session = this.sessions.get(sid) ?? {
            id: sid,
            workspaceDir: String(req.params?.cwd || this.workspaceDir),
            createdAt: Date.now(),
          };
          this.sessions.set(sid, session);

          const rawPrompt = req.params?.prompt;
          const promptText =
            typeof rawPrompt === "string"
              ? rawPrompt
              : Array.isArray(rawPrompt)
                ? rawPrompt
                    .map((p: { type?: string; text?: string }) => (p?.type === "text" ? p.text ?? "" : ""))
                    .filter(Boolean)
                    .join("\n")
                : "";

          const ctrl = new AbortController();
          this.activeControllers.set(sid, ctrl);
          try {
            const res = await this.handler.runPrompt({
              sessionId: sid,
              prompt: promptText,
              workspaceDir: session.workspaceDir,
              signal: ctrl.signal,
              onDelta: (text) => {
                this.notify("session/update", {
                  sessionId: sid,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
                });
              },
              onThought: (thought) => {
                this.notify("session/update", {
                  sessionId: sid,
                  update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought } },
                });
              },
              onToolStart: (toolName, args) => {
                this.notify("session/update", {
                  sessionId: sid,
                  update: { sessionUpdate: "tool_call", toolName, args, status: "in_progress" },
                });
              },
              onToolEnd: (toolName, output, isError) => {
                this.notify("session/update", {
                  sessionId: sid,
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolName,
                    status: isError ? "failed" : "completed",
                    output: output.slice(0, 4000),
                  },
                });
              },
            });
            return {
              jsonrpc: "2.0",
              id,
              result: {
                sessionId: sid,
                stopReason: res.stopReason ?? "end_turn",
                output: res.output,
              },
            };
          } finally {
            this.activeControllers.delete(sid);
          }
        }

        case "shutdown": {
          return { jsonrpc: "2.0", id, result: { ok: true } };
        }

        default: {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          };
        }
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  /** Start reading newline-delimited JSON-RPC frames from stdin until EOF or `shutdown`. */
  async serve(input: Readable = process.stdin): Promise<void> {
    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let req: AcpJsonRpcRequest;
      try {
        req = JSON.parse(trimmed) as AcpJsonRpcRequest;
      } catch {
        this.writeJson({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON" },
        });
        continue;
      }
      const res = await this.handleMessage(req);
      if (res && req.id !== undefined) {
        this.writeJson(res);
      }
      if (req.method === "shutdown") {
        rl.close();
        break;
      }
    }
  }
}
