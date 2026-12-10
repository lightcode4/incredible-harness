import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { JsonSchema, ToolDefinition } from "./types.ts";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpServerConfig {
  name: string;
  /** Command for stdio transport; omitted for HTTP servers. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** HTTP/SSE endpoint. When set, the server is reached over the network instead of stdio. */
  url?: string;
  /** Explicitly disabled servers are listed in the UI but never connected. */
  enabled?: boolean;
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
    if (this.config.url) {
      throw new Error(
        `MCP server "${this.config.name}" is HTTP-based (${this.config.url}); this stdio client cannot connect to it.`,
      );
    }
    if (!this.config.command) {
      throw new Error(`MCP server "${this.config.name}" has no command to run.`);
    }
    const basePath = (this.config.env?.PATH ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const enrichedPath = Array.from(
      new Set([
        ...basePath,
        path.dirname(process.execPath),
        path.join(os.homedir(), ".bun", "bin"),
        path.join(os.homedir(), ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ]),
    ).join(path.delimiter);

    this.proc = spawn(this.config.command, this.config.args ?? [], {
      env: { ...process.env, ...this.config.env, PATH: enrichedPath },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rejectAll = (err: Error) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(err);
      }
      this.pending.clear();
    };

    let spawnError: Error | null = null;
    this.proc.on("error", (err) => {
      spawnError = err instanceof Error ? err : new Error(String(err));
      rejectAll(new Error(`MCP server "${this.config.name}" failed to start: ${spawnError.message}`));
    });
    this.proc.stdin?.on("error", () => {});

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
      rejectAll(new Error(`MCP server "${this.config.name}" exited with code ${code}`));
    });

    if (spawnError) throw spawnError;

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

  request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 8000): Promise<T> {
    if (!this.proc) return Promise.reject(new Error("MCP client not connected"));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`MCP request "${method}" on "${this.config.name}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this.proc!.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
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
