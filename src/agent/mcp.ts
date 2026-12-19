import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { JsonSchema, ToolDefinition } from "./types.ts";
import { isMcpNotification, type McpNotificationHandler } from "./mcp-events.ts";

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
  /** Extra HTTP headers for remote servers, e.g. { Authorization: "Bearer …" }. */
  headers?: Record<string, string>;
  /** Explicitly disabled servers are listed in the UI but never connected. */
  enabled?: boolean;
}

/**
 * Transport-agnostic MCP client contract. Both the stdio and the remote
 * (Streamable HTTP / SSE) clients implement this, so the rest of the harness
 * never has to care how a given server is reached.
 */
export interface McpClient {
  connect(): Promise<void>;
  request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  loadTools(): Promise<ToolDefinition[]>;
  /** Register a handler for server-pushed JSON-RPC notifications (events). */
  onNotification?(handler: McpNotificationHandler): void;
  close(): void;
}

/**
 * Discover a connected server's tools via `tools/list` and adapt each into a
 * harness ToolDefinition whose `execute` proxies `tools/call`. Shared by every
 * transport so tool semantics stay identical regardless of how the server runs.
 */
export async function loadMcpTools(
  serverName: string,
  client: Pick<McpClient, "request">,
): Promise<ToolDefinition[]> {
  const res = await client.request<{
    tools: Array<{ name: string; description?: string; inputSchema?: JsonSchema }>;
  }>("tools/list");

  return (res.tools ?? []).map((mcpTool) => ({
    name: `${serverName}__${mcpTool.name}`,
    description: mcpTool.description ?? `MCP tool ${mcpTool.name} from ${serverName}`,
    parameters: mcpTool.inputSchema ?? { type: "object", properties: {} },
    execute: async (args) => {
      const result = await client.request<{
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

/** Pick the right transport for a server config: remote when `url` is set, else stdio. */
export function createMcpClient(config: McpServerConfig): McpClient {
  return config.url ? new McpHttpClient(config) : new McpStdioClient(config);
}

/**
 * Minimal zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio client.
 * Connects to any stdio MCP server, discovers tools via `tools/list`, and adapts
 * them into native `ToolDefinition`s for the harness `ToolRegistry`.
 */
export class McpStdioClient implements McpClient {
  private readonly config: McpServerConfig;
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly notificationHandlers: McpNotificationHandler[] = [];

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  onNotification(handler: McpNotificationHandler): void {
    this.notificationHandlers.push(handler);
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
          } else if (isMcpNotification(msg)) {
            this.dispatchNotification(msg);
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

  private dispatchNotification(n: { method: string; params?: Record<string, unknown> }): void {
    for (const h of this.notificationHandlers) {
      try {
        h({ jsonrpc: "2.0", method: n.method, params: n.params });
      } catch {
        /* a subscriber error must not break the read loop */
      }
    }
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
    return loadMcpTools(this.config.name, this);
  }

  close(): void {
    this.proc?.kill();
    this.proc = undefined;
  }
}

/**
 * Zero-dependency MCP client for remote servers over the Streamable HTTP
 * transport (MCP 2025-03-26+), with a fallback for legacy SSE responses.
 * Requests are JSON-RPC POSTs; the server may answer with a single JSON body
 * or an `text/event-stream`. A `Mcp-Session-Id` returned on `initialize` is
 * echoed on every later request. This is how the harness reaches the remote
 * connectors that Claude and ChatGPT expose (GitHub, Notion, Linear, …).
 */
export class McpHttpClient implements McpClient {
  private readonly config: McpServerConfig;
  private readonly url: string;
  private nextId = 1;
  private sessionId?: string;
  private readonly notificationHandlers: McpNotificationHandler[] = [];

  constructor(config: McpServerConfig) {
    if (!config.url) throw new Error(`MCP server "${config.name}" has no url for the HTTP transport.`);
    this.config = config;
    this.url = config.url;
  }

  onNotification(handler: McpNotificationHandler): void {
    this.notificationHandlers.push(handler);
  }

  private dispatchNotification(n: { method: string; params?: Record<string, unknown> }): void {
    for (const h of this.notificationHandlers) {
      try {
        h({ jsonrpc: "2.0", method: n.method, params: n.params });
      } catch {
        /* a subscriber error must not break the read loop */
      }
    }
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.config.headers ?? {}),
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    return headers;
  }

  async connect(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "my-harness", version: "0.1.0" },
    });
    // Best-effort initialized notification; servers that 202/empty it are fine.
    await this.notify("notifications/initialized", {});
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    try {
      await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      });
    } catch {
      // notifications are fire-and-forget
    }
  }

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<T> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const reason = err instanceof Error && err.name === "AbortError"
        ? `timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
      throw new Error(`MCP request "${method}" on "${this.config.name}" failed: ${reason}`);
    }

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    try {
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(
          `MCP server "${this.config.name}" returned HTTP ${res.status} for "${method}"${body ? `: ${body.slice(0, 200)}` : ""}`,
        );
      }
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream")) {
        return (await this.readEventStream(res, id, method)) as T;
      }
      const text = await res.text();
      if (!text.trim()) return undefined as T;
      const parsed = JSON.parse(text) as JsonRpcResponse | JsonRpcResponse[];
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const match = messages.find((m) => m.id === id) ?? messages[0];
      if (match?.error) throw new Error(`MCP error (${match.error.code}): ${match.error.message}`);
      return match?.result as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read an SSE response until the JSON-RPC message with our request id arrives. */
  private async readEventStream(res: Response, id: number, method: string): Promise<unknown> {
    const reader = res.body?.getReader();
    if (!reader) throw new Error(`MCP server "${this.config.name}" returned an empty stream for "${method}"`);
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const data = rawEvent
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .join("\n");
          if (!data || data === "[DONE]") continue;
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(data) as JsonRpcResponse;
          } catch {
            continue; // non-JSON keep-alive or comment
          }
          if (msg.id === id) {
            if (msg.error) throw new Error(`MCP error (${msg.error.code}): ${msg.error.message}`);
            return msg.result;
          }
          if (isMcpNotification(msg)) {
            this.dispatchNotification(msg as { method: string; params?: Record<string, unknown> });
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    }
    throw new Error(`MCP server "${this.config.name}" closed the stream without answering "${method}"`);
  }

  async loadTools(): Promise<ToolDefinition[]> {
    return loadMcpTools(this.config.name, this);
  }

  close(): void {
    if (this.sessionId) {
      // Streamable HTTP: a DELETE ends the server session. Best-effort.
      const headers = this.buildHeaders();
      fetch(this.url, { method: "DELETE", headers }).catch(() => {});
      this.sessionId = undefined;
    }
  }
}
