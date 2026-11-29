import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { JsonSchema, ToolDefinition } from "./types.ts";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Minimal zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio client.
 * Connects to any stdio MCP server, discovers tools via `tools/list`, and adapts
 * them into native `ToolDefinition`s for the harness `ToolRegistry`.
 */
export class McpStdioClient {
  private readonly config: McpServerConfig;
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  async connect(): Promise<void> {
    this.proc = spawn(this.config.command, this.config.args ?? [], {
      env: { ...process.env, ...this.config.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (msg.id !== undefined) {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              if (msg.error) {
                waiter.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
              } else {
                waiter.resolve(msg.result);
              }
            }
          }
        } catch {
          // Ignore non-JSON lines emitted on stdout
        }
      }
    });

    this.proc.on("exit", (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`MCP server "${this.config.name}" exited with code ${code}`));
      }
      this.pending.clear();
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "my-harness", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) throw new Error("MCP client not connected");
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.proc.stdin.write(payload);
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.proc) return Promise.reject(new Error("MCP client not connected"));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.proc!.stdin.write(payload);
    });
  }

  /** Discover all tools exposed by the MCP server and return them as harness ToolDefinitions. */
  async loadTools(): Promise<ToolDefinition[]> {
    const res = await this.request<{
      tools: Array<{ name: string; description?: string; inputSchema?: JsonSchema }>;
    }>("tools/list");

    return (res.tools ?? []).map((mcpTool) => ({
      name: `${this.config.name}__${mcpTool.name}`,
      description: mcpTool.description ?? `MCP tool ${mcpTool.name} from ${this.config.name}`,
      parameters: mcpTool.inputSchema ?? { type: "object", properties: {} },
      execute: async (args) => {
        const result = await this.request<{
          content?: Array<{ type: string; text?: string }>;
          isError?: boolean;
        }>("tools/call", { name: mcpTool.name, arguments: args });

        const text = (result.content ?? [])
          .map((c) => (c.type === "text" ? c.text ?? "" : JSON.stringify(c)))
          .join("\n");

        return {
          content: text || "(empty MCP tool output)",
          isError: result.isError ?? false,
        };
      },
    }));
  }

  close(): void {
    this.proc?.kill();
    this.proc = undefined;
  }
}
