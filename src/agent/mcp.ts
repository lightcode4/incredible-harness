import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EgressPolicy, ImageAttachment, JsonSchema, MediaOutputItem, ToolDefinition } from "./types.ts";
import { assertEgressAllowed } from "./egress-policy.ts";
import {
  buildEgressProxyEnvironment,
  startProcessEgressProxy,
  type ProcessEgressProxy,
} from "./process-egress.ts";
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
  /**
   * Optional egress boundary for this long-lived MCP server. Stdio servers can
   * receive a proxy environment; remote HTTP servers are checked against the
   * policy. This is a startup snapshot and is not updated by chat grants.
   */
  egress?: McpEgressConfig;
}

export interface McpEgressConfig {
  mode?: "proxy" | "none";
  /** Existing proxy URL. When omitted and a restrictive policy is supplied, a local policy proxy is started. */
  proxyUrl?: string;
  policy?: EgressPolicy;
}

const MCP_EGRESS_POLICY_KEYS = [
  "mode",
  "allowedDomains",
  "allowedEndpoints",
  "allowedPorts",
  "deniedDomains",
  "deniedEndpoints",
  "allowLocal",
  "allowNonHttpSchemes",
] as const;

function isMcpRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMcpStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`MCP egress policy ${field} must be an array of non-empty strings.`);
  }
  return [...new Set(value.map((item) => item.trim()))];
}

function normalizeMcpPortArray(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((port) => typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    throw new Error("MCP egress policy allowedPorts must contain integers from 1 to 65535.");
  }
  return [...new Set(value)];
}

/** Validate and strictly normalize MCP egress settings supplied by the UI/API. */
export function normalizeMcpEgressConfig(input: unknown): McpEgressConfig | undefined {
  if (input === undefined || input === null) return undefined;
  if (!isMcpRecord(input)) throw new Error("MCP egress configuration must be an object.");

  for (const key of Object.keys(input)) {
    if (!["mode", "proxyUrl", "policy"].includes(key)) {
      throw new Error(`Unknown MCP egress setting: ${key}`);
    }
  }

  const mode = input.mode;
  if (mode !== undefined && mode !== "proxy" && mode !== "none") {
    throw new Error('MCP egress mode must be "proxy" or "none".');
  }

  let proxyUrl: string | undefined;
  if (input.proxyUrl !== undefined) {
    if (typeof input.proxyUrl !== "string" || !input.proxyUrl.trim()) {
      throw new Error("MCP egress proxy URL must be a non-empty string.");
    }
    const raw = input.proxyUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("MCP egress proxy URL is invalid.");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("MCP egress proxy URL must use HTTP or HTTPS.");
    }
    proxyUrl = parsed.toString();
  }

  let policy: EgressPolicy | undefined;
  if (input.policy !== undefined) {
    if (!isMcpRecord(input.policy)) throw new Error("MCP egress policy must be an object.");
    for (const key of Object.keys(input.policy)) {
      if (!MCP_EGRESS_POLICY_KEYS.includes(key as (typeof MCP_EGRESS_POLICY_KEYS)[number])) {
        throw new Error(`Unknown MCP egress policy field: ${key}`);
      }
    }

    const policyMode = input.policy.mode;
    if (
      policyMode !== "unrestricted" &&
      policyMode !== "allowlist" &&
      policyMode !== "denylist" &&
      policyMode !== "deny-all"
    ) {
      throw new Error("MCP egress policy mode is invalid.");
    }
    if (input.policy.allowLocal !== undefined && typeof input.policy.allowLocal !== "boolean") {
      throw new Error("MCP egress policy allowLocal must be a boolean.");
    }
    if (
      input.policy.allowNonHttpSchemes !== undefined &&
      typeof input.policy.allowNonHttpSchemes !== "boolean"
    ) {
      throw new Error("MCP egress policy allowNonHttpSchemes must be a boolean.");
    }

    const allowedDomains = normalizeMcpStringArray(input.policy.allowedDomains, "allowedDomains");
    const allowedEndpoints = normalizeMcpStringArray(input.policy.allowedEndpoints, "allowedEndpoints");
    const allowedPorts = normalizeMcpPortArray(input.policy.allowedPorts);
    const deniedDomains = normalizeMcpStringArray(input.policy.deniedDomains, "deniedDomains");
    const deniedEndpoints = normalizeMcpStringArray(input.policy.deniedEndpoints, "deniedEndpoints");

    policy = {
      mode: policyMode,
      ...(allowedDomains ? { allowedDomains } : {}),
      ...(allowedEndpoints ? { allowedEndpoints } : {}),
      ...(allowedPorts ? { allowedPorts } : {}),
      ...(deniedDomains ? { deniedDomains } : {}),
      ...(deniedEndpoints ? { deniedEndpoints } : {}),
      ...(typeof input.policy.allowLocal === "boolean" ? { allowLocal: input.policy.allowLocal } : {}),
      ...(typeof input.policy.allowNonHttpSchemes === "boolean"
        ? { allowNonHttpSchemes: input.policy.allowNonHttpSchemes }
        : {}),
    };
  }

  if (mode === "none" && (proxyUrl || policy)) {
    throw new Error('MCP egress mode "none" cannot include proxy or policy settings.');
  }
  if (mode === undefined && !proxyUrl && !policy) return undefined;

  return {
    ...(mode ? { mode } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(policy ? { policy } : {}),
  };
}

/** Validate and strictly normalize an MCP server configuration from an API request. */
export function normalizeMcpServerConfig(input: unknown): McpServerConfig {
  if (!isMcpRecord(input)) throw new Error("MCP server configuration must be an object.");
  const name = input.name;
  if (typeof name !== "string" || !name.trim()) throw new Error("MCP server name is required.");

  const command = input.command;
  const url = input.url;
  if (command !== undefined && typeof command !== "string") {
    throw new Error("MCP command must be a string.");
  }
  if (url !== undefined) {
    if (typeof url !== "string" || !url.trim()) throw new Error("MCP URL must be a non-empty string.");
    try {
      new URL(url.trim());
    } catch {
      throw new Error("MCP URL is invalid.");
    }
  }
  if ((!command || !command.trim()) && (!url || !url.trim())) {
    throw new Error("Either an MCP command or URL is required.");
  }

  let args: string[] | undefined;
  if (input.args !== undefined) {
    if (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== "string")) {
      throw new Error("MCP args must be an array of strings.");
    }
    args = input.args;
  }

  let env: Record<string, string> | undefined;
  if (input.env !== undefined) {
    if (!isMcpRecord(input.env)) throw new Error("MCP environment must be an object of strings.");
    env = {};
    for (const [key, value] of Object.entries(input.env)) {
      if (typeof value !== "string") throw new Error(`MCP environment value for ${key} must be a string.`);
      env[key] = value;
    }
  }

  let headers: Record<string, string> | undefined;
  if (input.headers !== undefined) {
    if (!isMcpRecord(input.headers)) throw new Error("MCP headers must be an object of strings.");
    headers = {};
    for (const [key, value] of Object.entries(input.headers)) {
      if (typeof value !== "string") throw new Error(`MCP header value for ${key} must be a string.`);
      headers[key] = value;
    }
  }

  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new Error("MCP enabled must be a boolean.");
  }

  const egress = normalizeMcpEgressConfig(input.egress);

  return {
    name: name.trim(),
    ...(command?.trim() ? { command: command.trim() } : {}),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(url?.trim() ? { url: url.trim() } : {}),
    ...(headers ? { headers } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(egress ? { egress } : {}),
  };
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
  close(): void | Promise<void>;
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
    execute: async (args, ctx) => {
      const result = await client.request<{
        content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        isError?: boolean;
      }>("tools/call", { name: mcpTool.name, arguments: args });

      const textParts: string[] = [];
      let firstAttachment: ImageAttachment | undefined;
      let firstMedia: MediaOutputItem | undefined;
      let imgCount = 0;

      for (const c of result.content ?? []) {
        if (c.type === "text") {
          if (c.text) textParts.push(c.text);
        } else if (c.type === "image" && c.data) {
          imgCount += 1;
          const mimeType = c.mimeType || "image/png";
          const ext = mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : mimeType.includes("webp") ? "webp" : mimeType.includes("gif") ? "gif" : "png";
          const safeSlug = `${serverName}-${mcpTool.name}`.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48);
          const relPath = `.harness/media/mcp-${safeSlug}-${randomUUID().slice(0, 6)}.${ext}`;
          let sizeBytes = Math.round((c.data.length * 3) / 4);
          if (ctx?.workspaceDir) {
            try {
              const absPath = path.join(ctx.workspaceDir, relPath);
              const imgBuf = Buffer.from(c.data, "base64");
              sizeBytes = imgBuf.byteLength;
              await mkdir(path.dirname(absPath), { recursive: true });
              await writeFile(absPath, imgBuf);
              const mediaItem: MediaOutputItem = {
                id: `mcp_img_${Date.now()}_${randomUUID().slice(0, 4)}`,
                kind: "image",
                path: relPath,
                title: `${serverName}/${mcpTool.name} image ${imgCount}`,
                mimeType,
                sizeBytes,
                mtimeMs: Date.now(),
              };
              if (!firstMedia) firstMedia = mediaItem;
              ctx.emit?.({ type: "media_output", item: mediaItem });
            } catch {
              // non-fatal; still forward base64 attachment to the vision model
            }
          }
          if (!firstAttachment) {
            firstAttachment = {
              kind: "image",
              mimeType,
              dataBase64: c.data,
              name: path.basename(relPath),
              savedPath: relPath,
              sizeBytes,
            };
          }
          textParts.push(`[MCP image returned: ${relPath} (${mimeType}, ${Math.max(1, Math.round(sizeBytes / 1024))} KB) — attached visually]`);
        } else {
          textParts.push(JSON.stringify(c));
        }
      }

      const text = textParts.join("\n");
      return {
        content: text || "(empty MCP tool output)",
        isError: result.isError ?? false,
        metadata: firstAttachment || firstMedia ? { attachment: firstAttachment, media: firstMedia } : undefined,
      };
    },
  }));
}

export interface McpBundledSkill {
  serverName: string;
  name: string;
  /** Prefixed slash command name (`server:skill`) matching Claude Code's MCP-bundled skills convention. */
  qualifiedName: string;
  trigger: string;
  description: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

/**
 * Discover skills/prompts bundled inside a connected MCP server via `prompts/list`
 * and prefix them as `server:skill` (`/server:skill`) for the slash-command menu.
 */
export async function loadMcpPrompts(
  serverName: string,
  client: Pick<McpClient, "request">,
): Promise<McpBundledSkill[]> {
  try {
    const res = await client.request<{
      prompts?: Array<{
        name: string;
        description?: string;
        arguments?: Array<{ name: string; description?: string; required?: boolean }>;
      }>;
    }>("prompts/list");
    return (res.prompts ?? []).map((p) => {
      const cleanServer = serverName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      const cleanPrompt = p.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      const qualifiedName = `${cleanServer}:${cleanPrompt}`;
      return {
        serverName,
        name: p.name,
        qualifiedName,
        trigger: `/${qualifiedName}`,
        description: p.description || `MCP skill ${p.name} from ${serverName}`,
        arguments: p.arguments,
      };
    });
  } catch {
    // Server does not advertise prompts/list — completely fine
    return [];
  }
}

/** Resolve an MCP server-bundled skill's prompt body via `prompts/get`. */
export async function resolveMcpPrompt(
  client: Pick<McpClient, "request">,
  promptName: string,
  args: Record<string, string> = {},
): Promise<string> {
  const res = await client.request<{
    messages?: Array<{ role?: string; content?: { type?: string; text?: string } | string }>;
  }>("prompts/get", { name: promptName, arguments: args });
  return (res.messages ?? [])
    .map((m) => (typeof m.content === "string" ? m.content : m.content?.text ?? ""))
    .filter(Boolean)
    .join("\n\n");
}

/** Pick the right transport for a server config: remote when `url` is set, else stdio. */
export function createMcpClient(config: McpServerConfig): McpClient {
  return config.url ? new McpHttpClient(config) : new McpStdioClient(config);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Every field that affects a live MCP connection is part of its restart
 * signature. Chat-scoped egress grants intentionally do not appear here because
 * they cannot be applied to an already-running long-lived process.
 */
export function mcpConnectionSignature(config: McpServerConfig): string {
  return stableJson(config);
}

export interface McpConnectionPoolOptions {
  createClient?: (config: McpServerConfig) => McpClient;
  connectTimeoutMs?: number;
}

interface McpPoolEntry {
  signature: string;
  client: McpClient;
  tools: ToolDefinition[];
}

/**
 * Serializes connection lifecycle changes so a save, delete, disable, or
 * workspace switch cannot race with tool discovery and leave an old MCP process
 * alive alongside a newly created one.
 */
export class McpConnectionPool {
  private readonly entries = new Map<string, McpPoolEntry>();
  private chain: Promise<void> = Promise.resolve();
  private readonly createClient: (config: McpServerConfig) => McpClient;
  private readonly connectTimeoutMs: number;

  constructor(options: McpConnectionPoolOptions = {}) {
    this.createClient = options.createClient ?? createMcpClient;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 6_000;
  }

  sync(servers: McpServerConfig[] | undefined): Promise<ToolDefinition[]> {
    const result = this.enqueue(() => this.syncUnlocked(servers ?? []));
    return result;
  }

  close(name: string): Promise<void> {
    return this.enqueue(async () => {
      const entry = this.entries.get(name);
      if (!entry) return;
      this.entries.delete(name);
      await McpConnectionPool.closeQuiet(entry.client);
    });
  }

  closeAll(): Promise<void> {
    return this.enqueue(async () => {
      const entries = Array.from(this.entries.values());
      this.entries.clear();
      await Promise.all(entries.map((entry) => McpConnectionPool.closeQuiet(entry.client)));
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async syncUnlocked(servers: McpServerConfig[]): Promise<ToolDefinition[]> {
    const enabled = servers.filter((server) => server.enabled !== false);
    const activeNames = new Set(enabled.map((server) => server.name));

    for (const [name, entry] of this.entries) {
      if (!activeNames.has(name)) {
        this.entries.delete(name);
        await McpConnectionPool.closeQuiet(entry.client);
      }
    }

    const allTools: ToolDefinition[] = [];
    for (const server of enabled) {
      const signature = mcpConnectionSignature(server);
      const cached = this.entries.get(server.name);
      if (cached && cached.signature === signature) {
        allTools.push(...cached.tools);
        continue;
      }

      if (cached) {
        this.entries.delete(server.name);
        await McpConnectionPool.closeQuiet(cached.client);
      }

      const client = this.createClient(server);
      try {
        const tools = await this.connectAndDiscover(client, server.name);
        this.entries.set(server.name, { signature, client, tools });
        allTools.push(...tools);
      } catch {
        await McpConnectionPool.closeQuiet(client);
        this.entries.delete(server.name);
      }
    }

    return allTools;
  }

  private async connectAndDiscover(
    client: McpClient,
    serverName: string,
  ): Promise<ToolDefinition[]> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error(`MCP server "${serverName}" timed out`));
          }, this.connectTimeoutMs);
        }),
      ]);
      return await client.loadTools();
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private static async closeQuiet(client: McpClient): Promise<void> {
    try {
      await client.close();
    } catch {
      // A failed shutdown must not prevent the next server from starting.
    }
  }
}

/**
 * Minimal zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio client.
 * Connects to any stdio MCP server, discovers tools via `tools/list`, and adapts
 * them into native `ToolDefinition`s for the harness `ToolRegistry`.
 */
export class McpStdioClient implements McpClient {
  private readonly config: McpServerConfig;
  private proc?: ChildProcessWithoutNullStreams;
  private egressProxy?: ProcessEgressProxy;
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

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.config.env,
      PATH: enrichedPath,
    };
    const env = await this.prepareEgressEnvironment(baseEnv);

    this.proc = spawn(this.config.command, this.config.args ?? [], {
      env,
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
      void this.closeEgressProxy();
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
      void this.closeEgressProxy();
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

  private resolveEgressConfig(): McpEgressConfig | undefined {
    if (this.config.egress?.mode === "none") return undefined;
    if (this.config.egress) return this.config.egress;

    const proxyUrl = process.env.HARNESS_MCP_EGRESS_PROXY_URL;
    const encodedPolicy = process.env.HARNESS_MCP_EGRESS_POLICY_B64;
    const rawPolicy = process.env.HARNESS_MCP_EGRESS_POLICY;
    if (!proxyUrl && !encodedPolicy && !rawPolicy) return undefined;

    let policy: EgressPolicy | undefined;
    if (encodedPolicy) {
      policy = JSON.parse(Buffer.from(encodedPolicy, "base64url").toString("utf8")) as EgressPolicy;
    } else if (rawPolicy) {
      policy = JSON.parse(rawPolicy) as EgressPolicy;
    }
    return { proxyUrl, policy };
  }

  private async prepareEgressEnvironment(baseEnv: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    const egress = this.resolveEgressConfig();
    if (!egress || egress.mode === "none") return baseEnv;

    let proxyUrl = egress.proxyUrl;
    if (!proxyUrl) {
      if (!egress.policy || egress.policy.mode === "unrestricted") return baseEnv;
      this.egressProxy = await startProcessEgressProxy({ policy: egress.policy });
      proxyUrl = this.egressProxy.url;
    }
    return buildEgressProxyEnvironment(proxyUrl, baseEnv);
  }

  private async closeEgressProxy(): Promise<void> {
    const proxy = this.egressProxy;
    this.egressProxy = undefined;
    if (proxy) await proxy.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.proc?.kill();
    this.proc = undefined;
    await this.closeEgressProxy();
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

  private assertEgressAllowed(): void {
    const policy = this.config.egress?.policy;
    if (!policy || policy.mode === "unrestricted") return;
    assertEgressAllowed(this.url, policy);
  }

  private async fetchAllowed(input: string, init?: RequestInit): Promise<Response> {
    this.assertEgressAllowed();
    return fetch(input, init);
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
      await this.fetchAllowed(this.url, {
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
      res = await this.fetchAllowed(this.url, {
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
      this.fetchAllowed(this.url, { method: "DELETE", headers }).catch(() => {});
      this.sessionId = undefined;
    }
  }
}
