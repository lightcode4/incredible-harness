import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * FR-L02 + FR-L04 · the two claims that only a real turn can settle.
 *
 * T-L02 says "the request for that persona carries 1.3". T-L04 says "exactly one
 * extra completion is issued on the third turn and the fact appears in the memory
 * list". Both are statements about what leaves the dashboard, so this suite boots
 * the real `harness ui`, points it at a local OpenAI-compatible model that records
 * every request it receives, and reads the recorded requests back:
 *
 *   - persona override 1.35 with chat default 0.70 → the captured turn carries 1.35,
 *     and the next turn without a persona carries 0.70 again (nothing leaked);
 *   - three turns with the default every-third cadence → turns 1 and 2 issue one
 *     completion each, turn 3 issues two, and the second one is the extractor
 *     (its system prompt asks for a JSON array, no tools, temperature 0);
 *   - the extracted fact then really is in the memory ledger;
 *   - with the cadence switched off, the fourth turn issues one completion only.
 *
 * Nothing inside the agent is stubbed: the assertions are on the bytes that crossed
 * the wire to the model and on the ledger the user reads.
 */

const REPO = process.cwd();

interface Captured {
  system: string;
  temperature: number | null;
  maxTokens: number | null;
  hasTools: boolean;
  userText: string;
  stream: boolean;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface FakeModel {
  port: number;
  calls: Captured[];
  close: () => Promise<void>;
}

/**
 * OpenAI-compatible, records what it was sent, and answers the extractor with a
 * JSON array so the save path is exercised rather than falling back to heuristics.
 */
async function startFakeModel(): Promise<FakeModel> {
  const calls: Captured[] = [];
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
        stream?: boolean;
        temperature?: number;
        max_tokens?: number;
        tools?: unknown[];
        messages?: Array<{ role?: string; content?: unknown }>;
      } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n");
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
      const stream = body.stream !== false;
      calls.push({
        system,
        temperature: typeof body.temperature === "number" ? body.temperature : null,
        maxTokens: typeof body.max_tokens === "number" ? body.max_tokens : null,
        hasTools: Array.isArray(body.tools) && body.tools.length > 0,
        userText,
        stream,
      });

      const isExtractor = system.includes("memory extractor for one chat turn");
      if (isExtractor) {
        const payload = JSON.stringify([
          {
            fact: "The staging cluster lives on the west coast and deploys weekly",
            category: "architecture",
            confidence: 0.9,
          },
        ]);
        if (!stream) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "fake",
              choices: [{ index: 0, message: { role: "assistant", content: payload }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: payload }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const answer = "Understood — the staging cluster deploys weekly.";
      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "fake",
            choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 8 },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/rc/status`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`dashboard did not answer on :${port}`);
}

async function drain(res: Response): Promise<void> {
  const body = res.body;
  if (!body) return;
  const reader = body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
}

async function chatTurn(port: number, modelPort: number, prompt: string, sessionId: string, extra: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt,
      sessionId,
      workspaceMode: "code",
      approvalMode: "auto",
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "fake-model",
      promptTools: false,
      ...extra,
    }),
  });
  if (!res.ok) throw new Error(`/api/chat -> HTTP ${res.status}`);
  await drain(res);
}

export function register(th: TestHarness): void {
  th.test("LU live wiring: a persona's own temperature is the one on the wire, and extraction issues one extra call on the third turn", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-lu-live-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "openai-compatible", model: "fake-model" }), "utf8");

    const model = await startFakeModel();
    const port = await freePort();
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
      {
        cwd: ws,
        env: { ...process.env, HOME: home, XDG_DATA_HOME: path.join(home, ".local", "share"), LC4_TEST_MODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let tail = "";
    child.stdout?.resume();
    child.stderr?.on("data", (chunk) => {
      tail = (tail + String(chunk)).slice(-2000);
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      await waitForServer(port);

      /* ── FR-L02: the persona's sampling is what the request carries ────── */
      const saved = await fetch(`${base}/api/personas/sampling`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ persona: "concise", sampling: { temperature: 1.35, maxTokens: 2048 } }),
      });
      expect(saved.status).toBe(200);

      const before = model.calls.length;
      await chatTurn(port, model.port, "Say hi.", "sess-persona-1", { persona: "concise", temperature: 0.7 });
      const personaCalls = model.calls.slice(before);
      // One turn, one completion: the assistant reply. No tools were offered, so
      // any extra call here would mean the extraction gate leaked.
      expect(personaCalls.length).toBe(1);
      expect(personaCalls[0].temperature).toBe(1.35);

      // Switching back to raw chat returns to 0.7 without rewriting the persona.
      const beforePlain = model.calls.length;
      await chatTurn(port, model.port, "Say hi again.", "sess-persona-2", { temperature: 0.7 });
      const plainCalls = model.calls.slice(beforePlain);
      expect(plainCalls.length).toBe(1);
      expect(plainCalls[0].temperature).toBe(0.7);
      const stillStored = (await fetch(`${base}/api/personas/sampling?persona=concise`).then((r) => r.json())) as {
        sampling: { temperature: number };
      };
      expect(stillStored.sampling.temperature).toBe(1.35);

      /* ── FR-L04: the third turn issues exactly one hidden second call ──── */
      const turnCalls: number[] = [];
      for (let turn = 1; turn <= 3; turn++) {
        const beforeTurn = model.calls.length;
        await chatTurn(port, model.port, `Turn ${turn}: the staging cluster is on the west coast.`, "sess-cadence");
        turnCalls.push(model.calls.length - beforeTurn);
      }
      // Turns 1 and 2 are a single completion; turn 3 is the user's turn plus the
      // extractor. This is the arithmetic T-L04 asserts.
      expect(turnCalls[0]).toBe(1);
      expect(turnCalls[1]).toBe(1);
      expect(turnCalls[2]).toBe(2);

      const thirdTurnCalls = model.calls.slice(model.calls.length - 2);
      const extractor = thirdTurnCalls.find((c) => c.system.includes("memory extractor for one chat turn"))!;
      expect(extractor).toBeTruthy();
      // The hidden call is cheap and tool-free, as the card promises.
      expect(extractor.temperature).toBe(0);
      expect(extractor.maxTokens).toBe(400);
      expect(extractor.hasTools).toBe(false);
      // And it is handed the exchange, not the whole transcript.
      expect(extractor.userText).toContain("USER:");
      expect(extractor.userText).toContain("ASSISTANT:");

      // The fact it returned is really in the ledger the user reads.
      const ledger = (await fetch(`${base}/api/memory-ledger`).then((r) => r.json())) as {
        facts: Array<{ fact: string; category: string }>;
      };
      const stored = ledger.facts.find((f) => f.fact.includes("west coast and deploys weekly"));
      expect(stored).toBeTruthy();
      expect(stored!.category).toBe("architecture");

      /* ── FR-L04: off means no second call at all ──────────────────────── */
      const offRes = await fetch(`${base}/api/settings/extraction-cadence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "off" }),
      });
      expect(offRes.status).toBe(200);
      const factsBefore = ledger.facts.length;
      const beforeOff = model.calls.length;
      await chatTurn(port, model.port, "Turn 4: another durable fact about the west coast.", "sess-cadence");
      expect(model.calls.length - beforeOff).toBe(1);
      const ledgerAfterOff = (await fetch(`${base}/api/memory-ledger`).then((r) => r.json())) as { facts: unknown[] };
      expect(ledgerAfterOff.facts.length).toBe(factsBefore);
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 4_000);
        await exited;
        clearTimeout(timer);
      }
      await model.close();
      await rm(dir, { recursive: true, force: true });
    }
    if (tail.includes("Error")) {
      // A stderr error that did not fail an assertion is still worth surfacing.
      expect(tail.includes("Error")).toBe(false);
    }
  });
}
