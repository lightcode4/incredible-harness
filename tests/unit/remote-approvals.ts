import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  approvalFingerprint,
  decidePhoneApproval,
  exactTarget,
  phoneApprovalCard,
  type PendingApprovalMeta,
} from "../../src/agent/remote-approvals.ts";

/**
 * FR-G05 · Remote approvals.
 *
 * T-G05: "Trigger a command from the phone's agent lane: the approval card
 * arrives on the phone, denying it leaves the workspace untouched."
 *
 * The first test is the unit shape of the same guarantee — what a phone is
 * allowed to decide, and what it is refused — because the interesting failures
 * live in the refusal paths: a card whose fingerprint no longer matches the live
 * request must not be able to spend it, and `"false"` (a truthy string) is not a
 * denial.
 *
 * The second test boots the real dashboard, drives a real agent turn whose tool
 * call needs a human, and decides it entirely over the phone's HTTP transport —
 * `GET /api/rc/feed` for the card, `POST /api/rc/approve` for the verdict — so
 * "the card arrives on the phone and denying leaves the workspace untouched" is
 * asserted against bytes on disk, not against a mocked prompter.
 */

const REPO = process.cwd();

function meta(id: string, over: Partial<PendingApprovalMeta> = {}): PendingApprovalMeta {
  const args = { command: "rm -rf build && npm test" };
  return {
    approvalId: id,
    sessionId: "s1",
    title: "Run command",
    detail: args.command,
    ts: Date.now(),
    request: { toolName: "run_command", args },
    fingerprint: approvalFingerprint("run_command", args),
    ...over,
  };
}

/** A live store pair as the server holds them, plus what the waiter saw. */
function storeOf(cards: PendingApprovalMeta[]): {
  live: {
    pending: Map<string, { resolve: (v: { decision: "allow" | "deny"; feedback?: string }) => void; timer?: unknown }>;
    meta: Map<string, PendingApprovalMeta>;
  };
  decisions: Array<{ decision: string; feedback?: string }>;
  /** The 120s expiry handle the server arms; cleared means it can never fire. */
  timerDestroyed: (id: string) => boolean;
} {
  const decisions: Array<{ decision: string; feedback?: string }> = [];
  const timers = new Map<string, NodeJS.Timeout>();
  const pending = new Map<string, { resolve: (v: { decision: "allow" | "deny"; feedback?: string }) => void; timer?: unknown }>();
  const m = new Map<string, PendingApprovalMeta>();
  for (const card of cards) {
    // Real handle, long deadline: the test's own cleanup must not leave a timer.
    const timer = setTimeout(() => {}, 60_000);
    timer.unref?.();
    timers.set(card.approvalId, timer);
    pending.set(card.approvalId, { resolve: (v) => decisions.push(v), timer });
    m.set(card.approvalId, card);
  }
  return {
    live: { pending, meta: m },
    decisions,
    timerDestroyed: (id) => Boolean((timers.get(id) as unknown as { _destroyed?: boolean })?._destroyed),
  };
}

export function register(th: TestHarness): void {
  th.test("phone approvals: a card carries the exact command and a fingerprint over it", async () => {
    const card = phoneApprovalCard(meta("apr_1"));
    expect(card.toolName).toBe("run_command");
    expect(card.command).toBe("rm -rf build && npm test");
    expect(card.fingerprint).toBe(approvalFingerprint("run_command", { command: "rm -rf build && npm test" }));
    // Key order is not part of the command: the same args, reordered, is the same
    // request and must not look like drift.
    expect(approvalFingerprint("run_command", { a: 1, b: 2 })).toBe(approvalFingerprint("run_command", { b: 2, a: 1 }));
    // A different command, or a different tool, is a different fingerprint.
    expect(approvalFingerprint("run_command", { command: "npm test" }) === card.fingerprint).toBe(false);
    expect(approvalFingerprint("write_file", { command: "rm -rf build && npm test" }) === card.fingerprint).toBe(false);
    // A file write shows its path and size, which is what a human can judge.
    expect(exactTarget("write_file", { path: "src/a.ts", content: "abc" })).toBe("src/a.ts (3 bytes of content)");
  });

  th.test("phone approvals: the decision refuses a fake denial, a stale card, and a spent approval", async () => {
    const s = storeOf([meta("apr_1")]);
    const fingerprint = s.live.meta.get("apr_1")!.fingerprint;

    // A string is not a boolean. `"false"` used to be truthy and meant "allow".
    const fake = decidePhoneApproval({ id: "apr_1", approved: "false" as unknown as boolean }, s.live);
    expect(fake.status).toBe(400);
    expect(s.decisions.length).toBe(0);
    expect(s.live.pending.has("apr_1")).toBe(true);

    // A card that no longer describes the live request cannot spend it.
    const stale = decidePhoneApproval({ id: "apr_1", approved: false, fingerprint: "deadbeef" }, s.live);
    expect(stale.status).toBe(409);
    expect(s.decisions.length).toBe(0);
    expect(s.live.pending.has("apr_1")).toBe(true);

    // An unknown or already-consumed id is a 404, not a silent success.
    expect(decidePhoneApproval({ id: "apr_nope", approved: true }, s.live).status).toBe(404);
    expect(decidePhoneApproval({ id: "", approved: true }, s.live).status).toBe(400);
    expect(decidePhoneApproval({ approved: true }, s.live).status).toBe(400);

    // The real card decides, once, and reports what it decided.
    const ok = decidePhoneApproval({ id: "apr_1", approved: false, fingerprint }, s.live);
    expect(ok.status).toBe(200);
    expect(ok.body.decision).toBe("deny");
    expect(s.decisions.length).toBe(1);
    expect(s.decisions[0]!.decision).toBe("deny");
    // The expiry handle was cleared, not left armed to deny later.
    expect(s.timerDestroyed("apr_1")).toBe(true);
    // Consumed: the request is gone from both stores, so a replay cannot re-decide.
    expect(s.live.pending.has("apr_1")).toBe(false);
    expect(s.live.meta.has("apr_1")).toBe(false);
    expect(decidePhoneApproval({ id: "apr_1", approved: true, fingerprint }, s.live).status).toBe(404);
    expect(s.decisions.length).toBe(1);
  });

  th.test("phone approvals: a real dashboard sends the card to the phone and a denial leaves the workspace untouched", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lc4-phone-approval-"));
    const ws = path.join(home, "ws");
    await mkdir(ws, { recursive: true });
    const target = path.join(ws, "phone-wrote.txt");

    const model = await startFakeModel();
    const port = await freePort();
    let child: ChildProcess | undefined;
    try {
      const dashboard = spawnDashboard(port, ws, home);
      child = dashboard.child;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nchild stderr:\n${dashboard.tail()}`);
      });

      // Pair the phone: the desktop starts remote control and hands over the token.
      const started = await post(port, "/api/rc/start", {});
      const token = String(started.token ?? "");
      expect(token.length > 10).toBe(true);

      // The feed is not public: without a token it is refused outright.
      const anon = await fetch(`http://127.0.0.1:${port}/api/rc/feed`);
      expect(anon.status).toBe(401);

      const turn = chatTurn(port, model.port, "write the phone file", "phone-session");
      type Card = { id: string; toolName: string; command: string; args: Record<string, unknown>; fingerprint: string; sessionId: string };
      const card = (await waitForCard(port, token)) as Card;

      // The card is bound to the exact command, not a summary of it.
      expect(card.toolName).toBe("write_file");
      expect(card.args.path).toBe("phone-wrote.txt");
      // Path and size, computed from the bytes the model actually asked to write.
      expect(card.command).toBe(`phone-wrote.txt (${"phone wrote it\n".length} bytes of content)`);
      expect(card.fingerprint).toBe(approvalFingerprint("write_file", card.args));
      expect(card.sessionId).toBe("phone-session");
      // Nothing has run while the phone showed the card.
      expect(existsSync(target)).toBe(false);

      // Deny from the phone with the fingerprint the card was showing.
      const denied = await post(port, `/api/rc/approve?token=${encodeURIComponent(token)}`, {
        id: card.id,
        approved: false,
        fingerprint: card.fingerprint,
      });
      expect(denied.decision).toBe("deny");
      await turn.waitFor((e) => e.type === "run_end", "the denied turn to finish");

      // The workspace is untouched, and the refusal is on the record as one.
      expect(existsSync(target)).toBe(false);
      const record = turn.events.find(
        (e) => e.type === "tool_end" && (e as { record?: { call?: { name?: string } } }).record?.call?.name === "write_file",
      ) as { record?: { approved?: boolean; output?: { isError?: boolean; content?: string } } } | undefined;
      expect(record?.record?.approved).toBe(false);
      expect(record?.record?.output?.isError).toBe(true);

      // A replayed decision cannot act on an approval that is already spent.
      const replay = await fetch(`http://127.0.0.1:${port}/api/rc/approve?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: card.id, approved: true, fingerprint: card.fingerprint }),
      });
      expect(replay.status).toBe(404);
      expect(existsSync(target)).toBe(false);

      // And the phone's card list is empty again once the request is gone.
      const after = await fetch(`http://127.0.0.1:${port}/api/rc/feed?token=${encodeURIComponent(token)}`).then((r) => r.json());
      expect((after.pendingApprovals ?? []).length).toBe(0);
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 400));
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      await model.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("phone approvals: an approval from the phone runs the exact command, and a string \"false\" cannot allow", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lc4-phone-allow-"));
    const ws = path.join(home, "ws");
    await mkdir(ws, { recursive: true });
    const target = path.join(ws, "phone-wrote.txt");

    const model = await startFakeModel();
    const port = await freePort();
    let child: ChildProcess | undefined;
    try {
      const dashboard = spawnDashboard(port, ws, home);
      child = dashboard.child;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nchild stderr:\n${dashboard.tail()}`);
      });
      const token = String((await post(port, "/api/rc/start", {})).token ?? "");
      const turn = chatTurn(port, model.port, "write the phone file", "phone-allow");
      const card = (await waitForCard(port, token)) as { id: string; fingerprint: string; args: Record<string, unknown> };

      // The truthy-string hole, exercised over the real route: "false" is not a denial,
      // it is not an approval either — it is a 400, and the request stays pending.
      const bogus = await fetch(`http://127.0.0.1:${port}/api/rc/approve?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: card.id, approved: "false", fingerprint: card.fingerprint }),
      });
      expect(bogus.status).toBe(400);
      expect(existsSync(target)).toBe(false);
      const still = await fetch(`http://127.0.0.1:${port}/api/rc/feed?token=${encodeURIComponent(token)}`).then((r) => r.json());
      expect((still.pendingApprovals ?? []).length).toBe(1);

      // A card that no longer matches the live request is refused, and also leaves
      // the request pending for the human to decide properly.
      const stale = await fetch(`http://127.0.0.1:${port}/api/rc/approve?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: card.id, approved: true, fingerprint: "deadbeef" }),
      });
      expect(stale.status).toBe(409);
      expect(existsSync(target)).toBe(false);

      const allowed = await post(port, `/api/rc/approve?token=${encodeURIComponent(token)}`, {
        id: card.id,
        approved: true,
        fingerprint: card.fingerprint,
      });
      expect(allowed.decision).toBe("allow");
      await turn.waitFor((e) => e.type === "run_end", "the approved turn to finish");

      // The phone's approval is what let the bytes land, and they are exact.
      expect(existsSync(target)).toBe(true);
      expect(await readFile(target, "utf8")).toBe("phone wrote it\n");
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 400));
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      await model.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      await rm(home, { recursive: true, force: true });
    }
  });
}

/* ───────────────────────── real dashboard plumbing ───────────────────────── */

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface FakeModel {
  port: number;
  close: () => Promise<void>;
}

/** OpenAI-compatible fake: turn 1 asks to write a file, then it says it is done. */
async function startFakeModel(): Promise<FakeModel> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += String(c)));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      let body: { messages?: Array<{ role?: string }> } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const toolResultSeen = messages.length > 0 && messages[messages.length - 1]?.role === "tool";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const send = (obj: unknown): void => void res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (toolResultSeen) {
        send({ choices: [{ index: 0, delta: { content: "Understood." }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } else {
        send({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_phone_1",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({ path: "phone-wrote.txt", content: "phone wrote it\n" }),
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
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function spawnDashboard(port: number, ws: string, home: string): { child: ChildProcess; tail: () => string } {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
    { cwd: ws, env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderrTail = "";
  child.stdout?.resume();
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2_000);
  });
  return { child, tail: () => stderrTail };
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  let last = "no attempt";
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/command-approvals`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`dashboard did not answer on :${port} (${last})`);
}

async function post(port: number, route: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/** Polls the phone's own feed until an approval card shows up. */
async function waitForCard(port: number, token: string, deadlineMs = 60_000): Promise<Record<string, unknown>> {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    const feed = await fetch(`http://127.0.0.1:${port}/api/rc/feed?token=${encodeURIComponent(token)}`).then((r) => r.json());
    const cards = Array.isArray(feed.pendingApprovals) ? feed.pendingApprovals : [];
    if (cards.length > 0) return cards[0] as Record<string, unknown>;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the approval card never reached the phone's feed");
}

function chatTurn(port: number, modelPort: number, prompt: string, sessionId: string): { waitFor: (m: (e: Record<string, unknown>) => boolean, label: string) => Promise<Record<string, unknown>>; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const resPromise = fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt,
      sessionId,
      workspaceMode: "code",
      approvalMode: "ask",
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "fake-model",
      promptTools: false,
    }),
  });
  void resPromise.then(async (res) => {
    if (!res.ok || !res.body) return;
    const reader = res.body.getReader();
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
            events.push(JSON.parse(payload) as Record<string, unknown>);
          } catch {
            // Non-JSON frames are not part of what this test reads.
          }
        }
      }
    } catch {
      // The stream ending is the normal end of a turn.
    }
  });
  return {
    events,
    waitFor: async (match, label, deadlineMs = 60_000) => {
      const started = Date.now();
      while (Date.now() - started < deadlineMs) {
        const hit = events.find(match);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 40));
      }
      const seen = events.map((e) => String(e.type)).join(", ") || "(none)";
      throw new Error(`never saw ${label}; events so far: ${seen}`);
    },
  };
}
