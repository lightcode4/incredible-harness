import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  McpConnectionPool,
  McpHttpClient,
  McpStdioClient,
  mcpConnectionSignature,
  normalizeMcpServerConfig,
} from "../../src/agent/mcp.ts";
import type { EgressPolicy, ToolDefinition } from "../../src/agent/types.ts";
import type { McpClient } from "../../src/agent/mcp.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

async function waitForFile(file: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const value = await readFile(file, "utf8");
      if (value) return value;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`MCP server did not write proxy environment to ${file}`);
}

export function register(th: TestHarness): void {
  th.test("stdio MCP servers receive an explicit egress proxy environment", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-mcp-proxy-"));
    const output = path.join(dir, "proxy.txt");
    const code = `require("node:fs").writeFileSync(process.argv[1], process.env.HTTPS_PROXY || ""); process.exit(0);`;
    const client = new McpStdioClient({
      name: "proxy-mcp",
      command: process.execPath,
      args: ["-e", code, output],
      egress: { proxyUrl: "http://lc:explicit-token@127.0.0.1:18123" },
    });

    try {
      await client.connect().catch(() => undefined);
      const proxyUrl = await waitForFile(output);
      if (proxyUrl !== "http://lc:explicit-token@127.0.0.1:18123") {
        throw new Error(`unexpected MCP proxy environment: ${proxyUrl}`);
      }
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("stdio MCP policy starts a local proxy and closes it with the server", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-mcp-local-proxy-"));
    const output = path.join(dir, "proxy.txt");
    const code = `require("node:fs").writeFileSync(process.argv[1], process.env.HTTPS_PROXY || ""); process.exit(0);`;
    const policy: EgressPolicy = {
      mode: "allowlist",
      allowedDomains: ["mcp.example.com"],
    };
    const client = new McpStdioClient({
      name: "policy-mcp",
      command: process.execPath,
      args: ["-e", code, output],
      egress: { policy },
    });

    try {
      await client.connect().catch(() => undefined);
      const proxyUrl = await waitForFile(output);
      if (!proxyUrl.startsWith("http://lc:") || !proxyUrl.includes("@127.0.0.1:")) {
        throw new Error(`local MCP proxy URL was not injected: ${proxyUrl}`);
      }
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("MCP UI configuration is normalized and retains structured egress policy", () => {
    const config = normalizeMcpServerConfig({
      name: " ui-mcp ",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer secret" },
      egress: {
        mode: "proxy",
        proxyUrl: "http://lc:token@127.0.0.1:8765",
        policy: {
          mode: "allowlist",
          allowedDomains: ["api.example.com"],
          allowedPorts: [443],
          allowLocal: false,
        },
      },
    });

    if (config.name !== "ui-mcp" || config.url !== "https://mcp.example.com/mcp") {
      throw new Error("MCP base configuration was not normalized.");
    }
    if (config.headers?.Authorization !== "Bearer secret") throw new Error("MCP headers were lost.");
    if (config.egress?.mode !== "proxy" || config.egress.policy?.allowedDomains?.[0] !== "api.example.com") {
      throw new Error("MCP egress configuration was not normalized.");
    }
  });

  th.test("MCP API rejects missing transport and contradictory egress settings", () => {
    const cases: Array<[unknown, string]> = [
      [{ name: "broken" }, "Either an MCP command or URL is required."],
      [
        {
          name: "none-proxy",
          command: "node",
          egress: { mode: "none", proxyUrl: "http://127.0.0.1:8765" },
        },
        'mode "none" cannot include',
      ],
      [
        {
          name: "bad-policy",
          url: "https://example.com/mcp",
          egress: { policy: { mode: "allowlist", allowedPorts: [70000] } },
        },
        "allowedPorts",
      ],
      [
        {
          name: "unknown-policy-field",
          url: "https://example.com/mcp",
          egress: { policy: { mode: "allowlist", explode: true } },
        },
        "Unknown MCP egress policy field",
      ],
    ];

    for (const [input, message] of cases) {
      try {
        normalizeMcpServerConfig(input);
        throw new Error(`Expected validation failure for ${message}`);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes(message)) {
          throw new Error(`Expected "${message}", got ${String(error)}`);
        }
      }
    }
  });

  th.test("remote MCP requests are denied before network access when policy does not allow the server", async () => {
    const policy: EgressPolicy = {
      mode: "allowlist",
      allowedDomains: ["allowed-mcp.example"],
    };
    const client = new McpHttpClient({
      name: "denied-remote-mcp",
      url: "https://blocked-mcp.example.com/mcp",
      egress: { policy },
    });

    let caught: unknown;
    try {
      await client.connect();
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error) || !caught.message.includes("not in the active allowlist")) {
      throw new Error(`expected egress denial, got: ${String(caught)}`);
    }
  });

  th.test("MCP connection signatures include egress and transport settings", () => {
    const base = normalizeMcpServerConfig({
      name: "signature-mcp",
      command: "node",
      args: ["./server.mjs"],
      egress: { mode: "proxy", proxyUrl: "http://127.0.0.1:8765" },
    });
    const changedPolicy = normalizeMcpServerConfig({
      name: "signature-mcp",
      command: "node",
      args: ["./server.mjs"],
      egress: {
        mode: "proxy",
        proxyUrl: "http://127.0.0.1:8765",
        policy: { mode: "allowlist", allowedDomains: ["api.example.com"] },
      },
    });
    const changedArgs = normalizeMcpServerConfig({
      name: "signature-mcp",
      command: "node",
      args: ["./other.mjs"],
      egress: { mode: "proxy", proxyUrl: "http://127.0.0.1:8765" },
    });

    if (mcpConnectionSignature(base) === mcpConnectionSignature(changedPolicy)) {
      throw new Error("egress policy changes did not alter the connection signature");
    }
    if (mcpConnectionSignature(base) === mcpConnectionSignature(changedArgs)) {
      throw new Error("stdio argument changes did not alter the connection signature");
    }
    if (mcpConnectionSignature(base) !== mcpConnectionSignature({ ...base })) {
      throw new Error("equivalent configurations did not produce the same signature");
    }
  });

  th.test("MCP pool reuses unchanged connections and restarts egress/disable/delete changes", async () => {
    interface FakeConnection {
      config: ReturnType<typeof normalizeMcpServerConfig>;
      connectCount: number;
      closeCount: number;
      connect(): Promise<void>;
      loadTools(): Promise<unknown[]>;
      close(): Promise<void>;
    }

    const connections = new Map<string, FakeConnection>();
    const pool = new McpConnectionPool({
      connectTimeoutMs: 1_000,
      createClient: (config) => {
        const connection: FakeConnection = {
          config,
          connectCount: 0,
          closeCount: 0,
          async connect() {
            connection.connectCount += 1;
          },
          async loadTools(): Promise<ToolDefinition[]> {
            return [];
          },
          async close() {
            connection.closeCount += 1;
          },
        };
        connections.set(config.name, connection);
        return connection as unknown as McpClient;
      },
    });

    const initial = normalizeMcpServerConfig({
      name: "restart-mcp",
      command: "node",
      egress: { policy: { mode: "allowlist", allowedDomains: ["old.example"] } },
    });
    await pool.sync([initial]);
    const first = connections.get("restart-mcp");
    if (!first || first.connectCount !== 1) throw new Error("initial MCP connection was not created");

    await pool.sync([initial]);
    if (first.connectCount !== 1 || first.closeCount !== 0) {
      throw new Error("unchanged MCP configuration restarted the connection");
    }

    const updated = normalizeMcpServerConfig({
      name: "restart-mcp",
      command: "node",
      egress: { policy: { mode: "allowlist", allowedDomains: ["new.example"] } },
    });
    await pool.sync([updated]);
    if (first.closeCount !== 1) throw new Error("old MCP connection was not closed after egress change");
    const second = connections.get("restart-mcp");
    if (!second || second === first || second.connectCount !== 1) {
      throw new Error("new MCP connection was not created after egress change");
    }

    const disabled = { ...updated, enabled: false };
    await pool.sync([disabled]);
    if (second.closeCount !== 1) throw new Error("disabled MCP connection was not closed");

    await pool.sync([updated]);
    const third = connections.get("restart-mcp");
    if (!third || third === second || third.connectCount !== 1) {
      throw new Error("re-enabled MCP connection was not created");
    }

    await pool.close("restart-mcp");
    if (third.closeCount !== 1) throw new Error("explicit MCP restart/close did not close the active connection");
  });
}
