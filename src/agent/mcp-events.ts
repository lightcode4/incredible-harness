import type { ToolDefinition, ToolOutput } from "./types.ts";

/**
 * MCP event subscriptions (parity with "remote MCP servers + event subscriptions").
 *
 * MCP servers push JSON-RPC *notifications* — messages with a `method` and no
 * `id`: `notifications/resources/updated`, `.../tools/list_changed`,
 * `.../message` (logging), `.../progress`, and so on. The transport clients used
 * to drop these. This module lets the harness route them to handlers, keep a
 * subscription to specific resources alive, and inspect recent events.
 */

export interface McpNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

/** A JSON-RPC message is a notification when it carries a method and no id. */
export function isMcpNotification(msg: unknown): msg is McpNotification {
  if (typeof msg !== "object" || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return m.jsonrpc === "2.0" && typeof m.method === "string" && m.id === undefined;
}

export type McpNotificationHandler = (n: McpNotification) => void;

/** Method-keyed fan-out for MCP notifications. `"*"` receives every event. */
export class McpEventBus {
  private readonly handlers = new Map<string, Set<McpNotificationHandler>>();
  private readonly last = new Map<string, McpNotification>();

  /** Register a handler; returns an unsubscribe function. */
  on(method: string, handler: McpNotificationHandler): () => void {
    const set = this.handlers.get(method) ?? new Set<McpNotificationHandler>();
    set.add(handler);
    this.handlers.set(method, set);
    return () => this.off(method, handler);
  }

  off(method: string, handler: McpNotificationHandler): void {
    this.handlers.get(method)?.delete(handler);
  }

  /** Dispatch a notification; a throwing handler never breaks the others. Returns handlers invoked. */
  emit(n: McpNotification): number {
    this.last.set(n.method, n);
    let count = 0;
    for (const key of [n.method, "*"]) {
      for (const h of this.handlers.get(key) ?? []) {
        try {
          h(n);
          count++;
        } catch {
          /* a misbehaving subscriber must not take down the bus */
        }
      }
    }
    return count;
  }

  lastSeen(method: string): McpNotification | undefined {
    return this.last.get(method);
  }
}

/** The slice of an MCP client this layer needs: request/response + a notification feed. */
export interface SubscribableClient {
  request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  onNotification?(handler: McpNotificationHandler): void;
}

/**
 * Keeps resource subscriptions for one server and bridges its notification feed
 * into an {@link McpEventBus}.
 */
export class McpSubscriptionManager {
  readonly bus: McpEventBus;
  private readonly client: SubscribableClient;
  private readonly resources = new Set<string>();

  constructor(client: SubscribableClient, bus = new McpEventBus()) {
    this.client = client;
    this.bus = bus;
    this.client.onNotification?.((n) => this.bus.emit(n));
  }

  async subscribeResource(uri: string): Promise<void> {
    await this.client.request("resources/subscribe", { uri });
    this.resources.add(uri);
  }

  async unsubscribeResource(uri: string): Promise<void> {
    await this.client.request("resources/unsubscribe", { uri });
    this.resources.delete(uri);
  }

  subscribedResources(): string[] {
    return [...this.resources];
  }

  onResourceUpdated(cb: (uri: string, n: McpNotification) => void): () => void {
    return this.bus.on("notifications/resources/updated", (n) => {
      cb(typeof n.params?.uri === "string" ? (n.params.uri as string) : "", n);
    });
  }

  onToolListChanged(cb: McpNotificationHandler): () => void {
    return this.bus.on("notifications/tools/list_changed", cb);
  }

  onLog(cb: McpNotificationHandler): () => void {
    return this.bus.on("notifications/message", cb);
  }
}

export interface McpEventRecord {
  server: string;
  method: string;
  params?: Record<string, unknown>;
  at: number;
}

/**
 * Aggregates subscription managers across every connected server and keeps a
 * bounded ring buffer of recent notifications for inspection.
 */
export class McpEventCenter {
  private readonly managers = new Map<string, McpSubscriptionManager>();
  private readonly recentBuf: McpEventRecord[] = [];
  private readonly cap: number;
  private now: () => number;

  constructor(cap = 100, now: () => number = Date.now) {
    this.cap = cap;
    this.now = now;
  }

  register(server: string, manager: McpSubscriptionManager): void {
    this.managers.set(server, manager);
    manager.bus.on("*", (n) => {
      this.recentBuf.push({ server, method: n.method, params: n.params, at: this.now() });
      if (this.recentBuf.length > this.cap) this.recentBuf.shift();
    });
  }

  servers(): string[] {
    return [...this.managers.keys()];
  }

  /** Most recent notifications first. */
  recent(limit = 20): McpEventRecord[] {
    return this.recentBuf.slice(-limit).reverse();
  }

  subscriptions(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [name, m] of this.managers) out[name] = m.subscribedResources();
    return out;
  }

  async subscribe(server: string, uri: string): Promise<void> {
    const m = this.managers.get(server);
    if (!m) throw new Error(`No connected MCP server "${server}"`);
    await m.subscribeResource(uri);
  }

  async unsubscribe(server: string, uri: string): Promise<void> {
    const m = this.managers.get(server);
    if (!m) throw new Error(`No connected MCP server "${server}"`);
    await m.unsubscribeResource(uri);
  }
}

/** Agent tools for inspecting and driving MCP event subscriptions. */
export function createMcpSubscriptionTools(center: McpEventCenter): ToolDefinition[] {
  const eventsTool: ToolDefinition<{ limit?: number }> = {
    name: "mcp_events",
    description: "List recent MCP server notifications (resource updates, tool-list changes, logs) and active subscriptions.",
    category: "mcp",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max recent events (default 20)." } },
    },
    execute(args): ToolOutput {
      const recent = center.recent(args.limit ?? 20);
      const subs = center.subscriptions();
      const lines = recent.length
        ? recent.map((e) => `${new Date(e.at).toISOString()} ${e.server} ${e.method}`)
        : ["(no events yet)"];
      return {
        content: `Servers: ${center.servers().join(", ") || "(none)"}\n\nRecent:\n${lines.join("\n")}`,
        metadata: { servers: center.servers(), subscriptions: subs, recent },
      };
    },
  };

  const subscribeTool: ToolDefinition<{ server: string; uri: string }> = {
    name: "mcp_subscribe",
    description: "Subscribe to updates for a resource URI on a connected MCP server (resources/subscribe).",
    category: "mcp",
    parameters: {
      type: "object",
      properties: { server: { type: "string" }, uri: { type: "string" } },
      required: ["server", "uri"],
    },
    async execute(args): Promise<ToolOutput> {
      try {
        await center.subscribe(args.server, args.uri);
        return { content: `Subscribed to ${args.uri} on ${args.server}.`, metadata: { server: args.server, uri: args.uri } };
      } catch (e) {
        return { content: e instanceof Error ? e.message : String(e), isError: true };
      }
    },
  };

  const unsubscribeTool: ToolDefinition<{ server: string; uri: string }> = {
    name: "mcp_unsubscribe",
    description: "Stop receiving updates for a resource URI on a connected MCP server (resources/unsubscribe).",
    category: "mcp",
    parameters: {
      type: "object",
      properties: { server: { type: "string" }, uri: { type: "string" } },
      required: ["server", "uri"],
    },
    async execute(args): Promise<ToolOutput> {
      try {
        await center.unsubscribe(args.server, args.uri);
        return { content: `Unsubscribed from ${args.uri} on ${args.server}.`, metadata: { server: args.server, uri: args.uri } };
      } catch (e) {
        return { content: e instanceof Error ? e.message : String(e), isError: true };
      }
    },
  };

  return [eventsTool, subscribeTool, unsubscribeTool] as ToolDefinition[];
}
