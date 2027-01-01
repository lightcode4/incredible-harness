import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * The join between the two halves of the approval story.
 *
 * `approval-consumption` proves the store's semantics on its own; `approval-live`
 * proves a token crosses an OS-process boundary. Neither proves the thing the
 * product actually promises: that *the agent's own tool call* is what gets
 * approved — a permission request raised inside a live model turn, surfaced to a
 * human over the dashboard's real prompt, decided over HTTP, and only then
 * executed by the agent, with the next identical intent asking again.
 *
 * Everything here is the real machinery:
 *   - a `harness ui` child process (the real routes, the real harness assembly);
 *   - a real provider adapter (OpenAI-compatible) pointed at a local fake model
 *     that emits a `write_file` tool call, so nothing is stubbed inside the agent;
 *   - the real PermissionEngine in `ask` mode with the dashboard's real prompter;
 *   - real SSE from `/api/chat` and a real POST to `/api/approve`.
 *
 * The assertions are about observable effects: the file must not exist while the
 * human is being asked, must exist with the exact bytes after `allow`, and must
 * stay absent after `deny` — with a fresh approval id for the second intent,
 * because a one-shot allow is not a standing rule.
 */

const REPO = process.cwd();

/**
 * A port the OS just told us is free, rather than a guess in a fixed range: two
 * runs of this suite (or a stale `harness ui` from an earlier one) must never end
 * up talking to each other's server, because the silent version of that failure
 * is a test that passes against the wrong process.
 */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** SIGTERM and wait for the exit, so the next test cannot inherit the listener. */
async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    setTimeout(() => resolve(), 5_000);
  });
  child.kill("SIGTERM");
  await closed;
  if (child.exitCode === null) child.kill("SIGKILL");
}

interface FakeModel {
  port: number;
  /** One entry per model call the dashboard's provider actually made. */
  calls: Array<{ userText: string; toolResultSeen: boolean }>;
  close: () => Promise<void>;
}

/**
 * A local OpenAI-compatible model. Turn 1 asks to write a file; once the tool
 * result comes back it says it is done. The target path is chosen from the user
 * text so two intents in one session are distinguishable.
 */
async function startFakeModel(): Promise<FakeModel> {
  const calls: FakeModel["calls"] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += String(chunk)));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      let body: {
        messages?: Array<{
          role?: string;
          content?: unknown;
          tool_calls?: unknown[];
        }>;
      } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      // A turn is "done" only when the request ends with a tool result for the call
      // this fake just asked for. Scanning the whole history would be wrong: on the
      // second user intent the earlier turn's tool call is still in the transcript,
      // and treating that as "already answered" would silently skip the tool call —
      // the exact shape of bug that makes a governance test pass without testing.
      const toolResultSeen = messages.length > 0 && messages[messages.length - 1]?.role === "tool";
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const userText =
        typeof lastUser?.content === "string"
          ? lastUser.content
          : JSON.stringify(lastUser?.content ?? "");
      calls.push({ userText, toolResultSeen });

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (obj: unknown): void => {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };

      if (toolResultSeen) {
        send({ choices: [{ index: 0, delta: { content: "Written." }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } else {
        const target = /second/i.test(userText) ? "second.txt" : "agent-wrote.txt";
        send({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_fake_1",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({ path: target, content: "approved by human\n" }),
                    },
                  },
                ],
              },
            },
          ],
        });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      }
      send({ usage: { prompt_tokens: 10, completion_tokens: 5 } });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Drains a `/api/chat` SSE body into `events` so a test can wait on the order of them. */
class StreamTap {
  readonly events: Array<Record<string, unknown>> = [];

  constructor(res: Response) {
    void this.pump(res);
  }

  private async pump(res: Response): Promise<void> {
    const body = res.body;
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            this.events.push(JSON.parse(payload) as Record<string, unknown>);
          } catch {
            // A non-JSON frame is not something this test needs to interpret.
          }
        }
      }
    } catch {
      // The connection closing is a normal end; the assertions read what landed.
    }
  }

  async waitFor(
    match: (event: Record<string, unknown>) => boolean,
    label: string,
    deadlineMs = 60_000,
  ): Promise<Record<string, unknown>> {
    const started = Date.now();
    while (Date.now() - started < deadlineMs) {
      const hit = this.events.find(match);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 40));
    }
    const seen = this.events.map((e) => String(e.type)).join(", ") || "(none)";
    throw new Error(`never saw ${label}; events so far: ${seen}`);
  }
}

interface Dashboard {
  child: ChildProcess;
  /** The child's own words, so a boot failure is reported instead of guessed at. */
  tail: () => string;
}

/** Boots the real dashboard the way the CLI does, in an isolated HOME. */
function spawnDashboard(port: number, ws: string, home: string): Dashboard {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
    {
      cwd: ws,
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrTail = "";
  // Keep both pipes drained: a chatty child blocking on a full buffer looks
  // exactly like a server that never came up.
  child.stdout?.resume();
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2_000);
  });
  return { child, tail: () => stderrTail };
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  let lastError = "no attempt";
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/command-approvals`);
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`dashboard did not answer on :${port} (${lastError})`);
}

async function post(
  port: number,
  route: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

function chatTurn(
  port: number,
  modelPort: number,
  prompt: string,
  sessionId: string,
  approvalMode = "ask",
): Promise<StreamTap> {
  return fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt,
      sessionId,
      workspaceMode: "code",
      approvalMode,
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "fake-model",
      promptTools: false,
    }),
  }).then((res) => {
    if (!res.ok) throw new Error(`/api/chat -> HTTP ${res.status}`);
    return new StreamTap(res);
  });
}

type ApprovalRequestEvent = {
  approvalId: string;
  request?: { toolName?: string; args?: Record<string, unknown> };
};

export function register(th: TestHarness): void {
  th.test(
    "live agent turn: the agent's own tool call waits for a human, runs once, and is not a standing rule",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "lc4-agent-approval-"));
      const ws = path.join(home, "ws");
      await mkdir(ws, { recursive: true });
      const wrote = path.join(ws, "agent-wrote.txt");
      const second = path.join(ws, "second.txt");

      const model = await startFakeModel();
      const port = await freePort();
      let server: ChildProcess | undefined;
      try {
        const dashboard = spawnDashboard(port, ws, home);
        server = dashboard.child;
        await waitForServer(port).catch((error) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nchild stderr:\n${dashboard.tail()}`);
        });

        /* ---- Turn 1: the agent asks, we allow, the write lands ---- */
        const turn1 = await chatTurn(port, model.port, "write the proof file", "agent-loop");
        const ask = (await turn1.waitFor(
          (e) => e.type === "approval_request",
          "the agent's approval request",
        )) as unknown as ApprovalRequestEvent;
        expect(ask.request?.toolName).toBe("write_file");
        expect(ask.request?.args?.path).toBe("agent-wrote.txt");
        // Nothing has run yet: the gate is before the side effect, not after it.
        expect(existsSync(wrote)).toBe(false);

        await post(port, "/api/approve", { approvalId: ask.approvalId, decision: "allow" });
        await turn1.waitFor((e) => e.type === "run_end", "turn 1 to finish");

        // The record is the harness's own verdict on the call: it ran, and it ran
        // as an approved call rather than slipping through as read-only or allowed.
        const writeEnd = turn1.events.find(
          (e) => e.type === "tool_end" && (e as { record?: { call?: { name?: string } } }).record?.call?.name === "write_file",
        ) as { record?: { approved?: boolean; output?: { isError?: boolean } } } | undefined;
        expect(Boolean(writeEnd)).toBe(true);
        expect(writeEnd?.record?.approved).toBe(true);
        expect(Boolean(writeEnd?.record?.output?.isError)).toBe(false);
        expect(existsSync(wrote)).toBe(true);
        expect(await readFile(wrote, "utf8")).toBe("approved by human\n");

        /* ---- Turn 2: the same tool, a new intent, asks again ---- */
        const turn2 = await chatTurn(port, model.port, "now do the second pass", "agent-loop");
        const ask2 = (await turn2.waitFor(
          (e) => e.type === "approval_request",
          "the second approval request",
        )) as unknown as ApprovalRequestEvent;
        // A one-shot allow is not a standing rule: a new id, a new question.
        expect(ask2.approvalId === ask.approvalId).toBe(false);
        expect(ask2.request?.args?.path).toBe("second.txt");
        expect(existsSync(second)).toBe(false);

        await post(port, "/api/approve", { approvalId: ask2.approvalId, decision: "deny" });
        await turn2.waitFor((e) => e.type === "run_end", "turn 2 to finish");

        const deniedEnd = turn2.events.find(
          (e) => e.type === "tool_end" && (e as { record?: { call?: { name?: string } } }).record?.call?.name === "write_file",
        ) as { record?: { approved?: boolean; output?: { isError?: boolean; content?: string } } } | undefined;
        expect(Boolean(deniedEnd)).toBe(true);
        expect(deniedEnd?.record?.approved).toBe(false);
        expect(deniedEnd?.record?.output?.isError).toBe(true);
        expect(String(deniedEnd?.record?.output?.content ?? "")).toContain("Denied by user");
        // Deny means the bytes never appeared, and the earlier approval is intact.
        expect(existsSync(second)).toBe(false);
        expect(await readFile(wrote, "utf8")).toBe("approved by human\n");

        // The provider really was the model's decision point: each intent opened
        // with a tool-call turn, and at least one later call carried the tool
        // result back — i.e. a real loop, not a single canned response.
        const toolCallTurns = model.calls.filter((c) => !c.toolResultSeen).length;
        expect(toolCallTurns >= 2).toBe(true);
        expect(model.calls.some((c) => c.toolResultSeen)).toBe(true);
      } finally {
        await stopChild(server);
        await model.close().catch(() => {});
        await new Promise((r) => setTimeout(r, 300));
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  /**
   * The control. If the test above passed because write_file is silently allowed
   * anyway, it proves nothing. Here the same turn runs with approvals off: no
   * prompt may appear and the file must be written on its own. That difference —
   * same model, same tool, same bytes, only the gate changed — is what makes the
   * first test evidence that the human gate exists rather than decoration.
   */
  th.test(
    "control: the same agent turn without approval mode writes immediately and never asks",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "lc4-agent-noapproval-"));
      const ws = path.join(home, "ws");
      await mkdir(ws, { recursive: true });
      const wrote = path.join(ws, "agent-wrote.txt");

      const model = await startFakeModel();
      const port = await freePort();
      let server: ChildProcess | undefined;
      try {
        const dashboard = spawnDashboard(port, ws, home);
        server = dashboard.child;
        await waitForServer(port).catch((error) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nchild stderr:\n${dashboard.tail()}`);
        });

        const turn = await chatTurn(port, model.port, "write the proof file", "no-approval", "allow");
        await turn.waitFor((e) => e.type === "run_end", "the unattended turn to finish");

        expect(turn.events.some((e) => e.type === "approval_request")).toBe(false);
        expect(existsSync(wrote)).toBe(true);
        expect(await readFile(wrote, "utf8")).toBe("approved by human\n");
      } finally {
        await stopChild(server);
        await model.close().catch(() => {});
        await new Promise((r) => setTimeout(r, 300));
        await rm(home, { recursive: true, force: true });
      }
    },
  );
}
