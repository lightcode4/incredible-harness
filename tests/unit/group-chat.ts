import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  DEFAULT_ANSWER_RESERVE_TOKENS,
  describeWindow,
  estimateTokens,
  runGroupRound,
  speakerWindow,
  validateGroup,
  type GroupParticipant,
} from "../../src/agent/group-chat.ts";

/**
 * FR-B06 · Group chat.
 *
 * T-B06: "Start a 3-model group chat, ask one question: three labelled answers
 * arrive in order, and each speaker's context note shows its own budget minus
 * answer room."
 *
 * That is three assertions with teeth — order, attribution, and per-speaker
 * arithmetic — plus the spec's other two claims: a speaker that joined late did
 * not receive the earlier messages (the grey line), and a speaker whose window is
 * too small fails instead of being fed something invented.
 */

const PARTICIPANTS: GroupParticipant[] = [
  { id: "a", model: "llama3.1:8b", label: "Llama", contextBudget: 8192, answerReserve: 512 },
  { id: "b", model: "qwen2.5:7b", label: "Qwen", contextBudget: 4096, answerReserve: 256 },
  { id: "c", model: "mistral:7b", label: "Mistral", contextBudget: 2048, answerReserve: 640 },
];

export function register(th: TestHarness): void {
  th.test("group chat: a 3-model round answers in order, each labelled, each with its own budget minus answer room", async () => {
    const asked: Array<{ model: string; messages: number; maxTokens: number }> = [];
    const question = [{ role: "user", content: "What is the trade-off between latency and context size?" }];

    const turns = await runGroupRound(PARTICIPANTS, question, {
      engine: async ({ model, messages, maxTokens }) => {
        asked.push({ model, messages: messages.length, maxTokens });
        return `answer from ${model}`;
      },
    });

    // Three answers, in declared order, each attributed to its speaker and model.
    expect(turns).toHaveLength(3);
    expect(turns.map((t) => t.participantId)).toEqual(["a", "b", "c"]);
    expect(turns.map((t) => t.label)).toEqual(["Llama", "Qwen", "Mistral"]);
    expect(turns.map((t) => t.order)).toEqual([0, 1, 2]);
    expect(turns.map((t) => t.model)).toEqual(["llama3.1:8b", "qwen2.5:7b", "mistral:7b"]);
    expect(turns.every((t) => t.status === "done")).toBe(true);
    expect(turns[1].answer).toBe("answer from qwen2.5:7b");
    // The engine was asked once per speaker, with that speaker's own model.
    expect(asked.map((a) => a.model)).toEqual(["llama3.1:8b", "qwen2.5:7b", "mistral:7b"]);

    // Per-speaker arithmetic: budget − answer room, with the reserve as the cap.
    for (const turn of turns) {
      const speaker = PARTICIPANTS.find((p) => p.id === turn.participantId)!;
      const reserve = speaker.answerReserve ?? DEFAULT_ANSWER_RESERVE_TOKENS;
      expect(turn.window.contextBudget).toBe(speaker.contextBudget);
      expect(turn.window.answerReserve).toBe(reserve);
      expect(turn.window.contextAvailable).toBe(speaker.contextBudget - reserve);
      expect(turn.window.contextUsed).toBeLessThan(turn.window.contextAvailable + 1);
    }
    expect(asked.map((a) => a.maxTokens)).toEqual([512, 256, 640]);
    // Each note reads as its own numbers, not a shared one.
    expect(describeWindow(turns[0].window)).toContain("Llama:");
    // The note quotes that speaker's own room, not a shared number.
    expect(describeWindow(turns[2].window)).toContain("/1408 tokens");
    expect(describeWindow(turns[2].window)).toContain("640 reserved");
  });

  th.test("group chat: a late joiner did not receive the earlier messages, and the window says how many", async () => {
    const transcript = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer, quite long ".repeat(20) },
      { role: "user", content: "second question" },
    ];
    const early: GroupParticipant = { id: "early", model: "m-early", contextBudget: 4096, answerReserve: 256, joinedAt: 0 };
    const late: GroupParticipant = { id: "late", model: "m-late", contextBudget: 4096, answerReserve: 256, joinedAt: 2 };

    const earlyWindow = speakerWindow(early, transcript);
    const lateWindow = speakerWindow(late, transcript);

    // The late joiner's context starts at the message it joined on.
    expect(earlyWindow.notReceived).toEqual([]);
    expect(lateWindow.notReceived).toEqual([0, 1]);
    expect(lateWindow.included.map((m) => m.content)).toEqual(["second question"]);
    expect(earlyWindow.included.length).toBeGreaterThan(1);
    expect(describeWindow(lateWindow)).toContain("2 message(s) before it joined");

    // And a window that cannot hold everything trims the oldest first, reporting
    // the count rather than dropping silently.
    const tiny: GroupParticipant = { id: "tiny", model: "m-tiny", contextBudget: 200, answerReserve: 100 };
    const tight = speakerWindow(tiny, [
      { role: "user", content: "old ".repeat(200) }, // ~200 tokens, will not fit in 100
      { role: "user", content: "newest line" },
    ]);
    expect(tight.contextAvailable).toBe(100);
    expect(tight.included.map((m) => m.content)).toEqual(["newest line"]);
    expect(tight.droppedMessages).toBe(1);
    expect(describeWindow(tight)).toContain("1 older message(s) trimmed");

    // A message that cannot fit at all is an overflow, not a truncated send.
    const tooSmall: GroupParticipant = { id: "s", model: "m", contextBudget: 120, answerReserve: 100 };
    const overflow = speakerWindow(tooSmall, [{ role: "user", content: "x".repeat(4000) }]);
    expect(overflow.overflow).toBe(true);
    expect(overflow.included).toHaveLength(0);
  });

  th.test("group chat: a group that cannot run says why, and a failing speaker fails instead of borrowing another answer", async () => {
    // Size limits are the spec's own: two to four.
    const one = validateGroup([PARTICIPANTS[0]]);
    expect(one.some((i) => i.message.includes("needs 2–4"))).toBe(true);
    const five = validateGroup([...PARTICIPANTS, { id: "d", model: "m4", contextBudget: 4096 }, { id: "e", model: "m5", contextBudget: 4096 }]);
    expect(five.some((i) => i.message.includes("needs 2–4"))).toBe(true);

    // Duplicate ids would make two answers indistinguishable.
    const dupes = validateGroup([
      { id: "same", model: "m1", contextBudget: 4096 },
      { id: "same", model: "m2", contextBudget: 4096 },
    ]);
    expect(dupes.some((i) => i.message.includes("share the id"))).toBe(true);

    // A reserve that eats the window is an error; a snug one is a warning.
    const noRoom = validateGroup([
      { id: "a", model: "m", contextBudget: 512, answerReserve: 512 },
      { id: "b", model: "m", contextBudget: 4096 },
    ]);
    expect(noRoom.some((i) => i.level === "error" && i.message.includes("no room for context"))).toBe(true);
    const snug = validateGroup([
      { id: "a", model: "m", contextBudget: 600, answerReserve: 512 },
      { id: "b", model: "m", contextBudget: 4096 },
    ]);
    expect(snug.some((i) => i.level === "warning")).toBe(true);

    // Running an invalid group throws with the reasons joined, once.
    await expect(
      runGroupRound([PARTICIPANTS[0]], [], { engine: async () => "x" }),
    ).toReject("cannot run this group");

    // One speaker's engine failure stays that speaker's failure.
    const turns = await runGroupRound(PARTICIPANTS, [{ role: "user", content: "hi" }], {
      engine: async ({ model }) => {
        if (model === "qwen2.5:7b") throw new Error("connection refused");
        return `answer from ${model}`;
      },
    });
    expect(turns.map((t) => t.status)).toEqual(["done", "failed", "done"]);
    expect(turns[1].answer).toBe(undefined);
    expect(turns[1].error).toContain("connection refused");
    // The others are untouched: no substitution of another model's text.
    expect(turns[0].answer).toBe("answer from llama3.1:8b");
    expect(turns[2].answer).toBe("answer from mistral:7b");
  });

  th.test("group chat: the route runs a real round against an engine, and refuses a bad group with reasons", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-group-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    let engine: { server: Server; base: string; seen: string[] } | null = null;
    try {
      // A stand-in engine that answers as the model it was asked for, and records
      // what each call actually carried.
      const seen: string[] = [];
      const server = createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as { model?: string; messages?: Array<{ role: string; content: string }> };
          seen.push(JSON.stringify({ model: body.model, messages: body.messages?.length ?? 0, first: body.messages?.[0]?.content?.slice(0, 24) }));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: `[${body.model}] here is my view.` } }] }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      engine = { server, base: `http://127.0.0.1:${port}`, seen };

      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await mkdir(ws, { recursive: true });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));

      const uiPort = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port: uiPort, endpoint: engine.base });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (body: unknown) =>
        fetch(`${base}/api/group-chat/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      const run = await post({
        participants: PARTICIPANTS,
        transcript: [{ role: "user", content: "One question, three models." }],
      });
      expect(run.status).toBe(200);
      expect(run.body.ok).toBe(true);
      expect(run.body.turns).toHaveLength(3);
      expect(run.body.turns.map((t: { label: string }) => t.label)).toEqual(["Llama", "Qwen", "Mistral"]);
      expect(run.body.turns.map((t: { status: string }) => t.status)).toEqual(["done", "done", "done"]);
      // Each answer really came from its own model, in order.
      expect(run.body.turns[0].answer).toContain("llama3.1:8b");
      expect(run.body.turns[2].answer).toContain("mistral:7b");
      expect(engine.seen.map((s) => JSON.parse(s).model)).toEqual(["llama3.1:8b", "qwen2.5:7b", "mistral:7b"]);
      // The window arithmetic is in the response, per speaker.
      expect(run.body.turns[1].window.contextAvailable).toBe(4096 - 256);
      expect(run.body.turns[2].window.contextAvailable).toBe(2048 - 640);
      expect(run.body.windowNotes[0].startsWith("Llama")).toBe(true);
      expect(run.body.windowNotes[2].startsWith("Mistral")).toBe(true);
      expect(run.body.failed).toBe(0);

      // A group that cannot run is a 400 with every issue listed.
      const tooSmall = await post({ participants: [PARTICIPANTS[0]] });
      expect(tooSmall.status).toBe(400);
      expect(String(tooSmall.body.error)).toContain("needs 2–4");
      const dupes = await post({ participants: [PARTICIPANTS[0], { ...PARTICIPANTS[1], id: "a" }] });
      expect(dupes.status).toBe(400);
      expect(String(dupes.body.error)).toContain("share the id");

      // The panel exists in what the server serves.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openGroupChatModal");
      expect(page).toContain("/api/group-chat/run");
      expect(page).toContain("libGroupChatBtn");

      // GET is not a round.
      expect(await fetch(`${base}/api/group-chat/run`).then((r) => r.status)).toBe(405);
    } finally {
      if (ui) await stopUi(ui);
      if (engine) await new Promise<void>((r) => engine!.server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("group chat: token estimates and defaults are stated, not smuggled", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("a".repeat(400))).toBe(100);
    // The default reserve is a constant the caller can see, not a magic 4096.
    expect(DEFAULT_ANSWER_RESERVE_TOKENS).toBe(512);
    const window = speakerWindow({ id: "x", model: "m", contextBudget: 2048 });
    expect(window.answerReserve).toBe(DEFAULT_ANSWER_RESERVE_TOKENS);
    expect(window.contextAvailable).toBe(2048 - DEFAULT_ANSWER_RESERVE_TOKENS);
    expect(window.label).toBe("m");
  });
}

async function startUi(options: { home: string; ws: string; port: number; endpoint: string }): Promise<{
  proc: ChildProcess;
  port: number;
}> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    LC4_GROUP_ENDPOINT: options.endpoint,
  };
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(options.port), "--workspace", options.ws],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  proc.stdout?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  proc.stderr?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  const start = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`);
      if (r.ok) break;
    } catch {}
    if (Date.now() - start > 25000) {
      proc.kill("SIGKILL");
      throw new Error(`UI never became ready: ${log.slice(-600)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  await new Promise<void>((resolve) => {
    ui.proc.on("exit", () => resolve());
    ui.proc.kill("SIGTERM");
    setTimeout(() => {
      ui.proc.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}
