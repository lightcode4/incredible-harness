import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { RemoteAgent } from "../../src/agent/remote-control.ts";
import { WebSocket } from "ws";
import http from "node:http";

/**
 * The RemoteAgent WebSocket server runs `bash -c <command>` for `execute`
 * messages. These lock in that it is NOT an unauthenticated RCE: a connection
 * without the access token is closed (1008) before any command runs, and only
 * a client presenting the token can run a command.
 */

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

function closeAgent(agent: RemoteAgent): void {
  const a = agent as unknown as { wsServer?: { close?: () => void }; server?: { close?: () => void } };
  try {
    a.wsServer?.close?.();
  } catch {
    /* ignore */
  }
  try {
    a.server?.close?.();
  } catch {
    /* ignore */
  }
}

export function register(th: TestHarness): void {
  th.test(
    "remote-agent: WS rejects a connection without the access token (1008)",
    async () => {
      const agent = new RemoteAgent();
      const port = await freePort();
      await agent.start({ mode: "direct", host: "127.0.0.1", port });
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=wrong`);
        const code = await new Promise<number>((resolve) => {
          ws.on("error", () => {});
          ws.on("open", () =>
            ws.send(JSON.stringify({ type: "execute", command: "printf pwned" })),
          );
          ws.on("close", (c: number) => resolve(c));
        });
        expect(code).toBe(1008);
      } finally {
        closeAgent(agent);
      }
    },
    8000,
  );

  th.test(
    "remote-agent: WS with the correct token runs a command",
    async () => {
      const agent = new RemoteAgent();
      const port = await freePort();
      await agent.start({
        mode: "direct",
        host: "127.0.0.1",
        port,
        accessToken: "fixed-test-token",
      });
      expect(agent.accessToken).toBe("fixed-test-token");
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=fixed-test-token`);
        const out = await new Promise<string>((resolve, reject) => {
          ws.on("error", reject);
          ws.on("open", () =>
            ws.send(JSON.stringify({ type: "execute", command: "printf lc4ok" })),
          );
          ws.on("message", (d: unknown) => {
            try {
              const m = JSON.parse(String(d)) as { type?: string; data?: unknown };
              if (m.type === "output") resolve(String(m.data));
            } catch {
              /* keep waiting */
            }
          });
        });
        expect(out.includes("lc4ok")).toBe(true);
        ws.close();
      } finally {
        closeAgent(agent);
      }
    },
    8000,
  );

  th.test("remote-agent: start() generates a token when none is supplied", async () => {
    const agent = new RemoteAgent();
    const port = await freePort();
    await agent.start({ mode: "direct", host: "127.0.0.1", port });
    try {
      expect(agent.accessToken.length >= 16).toBe(true);
    } finally {
      closeAgent(agent);
    }
  });
}
