import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildSchema,
  CANCEL_PREFIX,
  createVoiceToolRunner,
  LONG_RUNNING_TIMEOUT_MS,
  specsFromTools,
  VoiceToolSession,
  type VoiceToolSpec,
} from "../../src/agent/voice-tools.ts";
import { createBuiltinTools } from "../../src/agent/tools/builtins.ts";

/**
 * FR-E07 · Tools by voice, with cancellation.
 *
 * T-E07: "Ask by voice for a long job (e.g. 'render a picture of a cat'): speaking
 * continues, a filler line is said, and 'cancel that' removes it from the pending
 * list."
 *
 * So: the filler is asserted to have been *said*, the job is asserted to still be
 * running while the session is free for the next sentence, and "cancel that" is
 * asserted to take it out of pending and to abort the underlying work (not just
 * mark a flag). The other half of the spec — that non-long tools hold the answer
 * and are cancelled on interruption, while long ones are not — gets its own test
 * with both kinds running at once.
 */

function sessionWith(
  tools: VoiceToolSpec[],
  run: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
): VoiceToolSession {
  return new VoiceToolSession({
    tools,
    run: (name, args, ctx) => run(name, args, ctx.signal),
    sessionId: "s_test",
    workspaceDir: "/tmp",
  });
}

const LONG: VoiceToolSpec = {
  name: "render_image",
  description: "Render a picture. Slow.",
  parameters: { type: "object", properties: { prompt: { type: "string" } } },
  longRunning: true,
};
const SHORT: VoiceToolSpec = {
  name: "read_file",
  description: "Read a file. Fast.",
  parameters: { type: "object", properties: { path: { type: "string" } } },
  longRunning: false,
};

export function register(th: TestHarness): void {
  th.test("voice tools: the session carries the registry schema, and every long job gets a cancel_ companion", async () => {
    // The rule for "long-running" is the registry's own budget, not a guess.
    const real = createBuiltinTools();
    const specs = specsFromTools(real);
    expect(specs.length).toBe(real.length);
    expect(specs.every((s) => typeof s.description === "string" && s.description.length > 0)).toBe(true);
    expect(specs.every((s) => typeof s.longRunning === "boolean")).toBe(true);

    // At least one real tool is long-running by that rule, and the fast ones are not.
    const longSpecs = specs.filter((s) => s.longRunning);
    expect(longSpecs.length).toBeGreaterThan(0);
    expect(specs.find((s) => s.name === "read_file")!.longRunning).toBe(false);
    // The real tools' own budgets are what decided it.
    const budgeted = real.filter((t) => (t.timeoutMs ?? 0) >= LONG_RUNNING_TIMEOUT_MS).map((t) => t.name);
    expect(longSpecs.map((s) => s.name).sort()).toEqual(budgeted.sort());
    expect(LONG_RUNNING_TIMEOUT_MS).toBe(60_000);

    const schema = buildSchema(specs);
    // Every long tool is exposed as cancel_<tool>; short tools are not.
    for (const name of budgeted) {
      expect(schema.some((e) => e.name === `${CANCEL_PREFIX}${name}` && e.cancels === name)).toBe(true);
    }
    expect(schema.some((e) => e.name === `${CANCEL_PREFIX}read_file`)).toBe(false);
    // The companions are ordinary tools with ordinary parameter schemas.
    const companion = schema.find((e) => e.cancels)!;
    expect(companion.longRunning).toBe(false);
    expect((companion.parameters as { type: string }).type).toBe("object");
  });

  th.test("voice tools: a long job says a filler, keeps running while we talk, and 'cancel that' takes it out of pending", async () => {
    let aborted = false;
    let finish: ((value: string) => void) | null = null;
    const session = sessionWith([LONG, SHORT], (_name, args, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });

    const started = await session.start("render_image", { prompt: "a cat" });
    expect(started.ok).toBe(true);
    expect(started.job?.status).toBe("running");
    expect(started.job?.longRunning).toBe(true);
    // The filler was said out loud, and the answer is not held.
    expect(typeof started.filler).toBe("string");
    expect(started.filler!.length).toBeGreaterThan(10);
    expect(session.spoken).toContain(started.filler);
    expect(started.answerHeld).toBe(false);
    // Speaking continues: the conversation is open while the job runs.
    expect(session.conversationOpen).toBe(true);
    expect(session.pending().map((j) => j.name)).toEqual(["render_image"]);
    // Nothing has finished behind our back.
    expect(session.history()[0].status).toBe("running");

    // "cancel that" removes it from the pending list and aborts the work itself.
    const heard = session.heardCommand("cancel that");
    expect(heard.kind).toBe("cancel");
    expect(heard.cancelled.map((j) => j.name)).toEqual(["render_image"]);
    expect(session.pending()).toEqual([]);
    expect(aborted).toBe(true);
    expect(session.history()[0].status).toBe("cancelled");
    // The underlying work resolving later does not resurrect a cancelled job.
    finish!("too late");
    await new Promise((r) => setTimeout(r, 10));
    expect(session.history()[0].status).toBe("cancelled");

    // Cancelling with nothing running says so instead of claiming a cancel.
    const empty = sessionWith([LONG], async () => "x");
    const nothing = empty.heardCommand("cancel that");
    expect(nothing.cancelled).toEqual([]);
    expect(empty.spoken.join(" ")).toContain("Nothing is running to cancel");
    // And a non-command is not a cancel.
    expect(empty.heardCommand("what is a cat").kind).toBe("none");
  });

  th.test("voice tools: short tools hold the answer and die on interruption; long jobs survive it", async () => {
    const abortLog: string[] = [];
    let releaseLong: ((v: string) => void) | null = null;
    const session = sessionWith([LONG, SHORT], (name, _args, signal) => {
      signal.addEventListener("abort", () => abortLog.push(name));
      if (name === "render_image") {
        return new Promise<string>((resolve) => {
          releaseLong = resolve;
        });
      }
      return new Promise<string>((resolve) => {
        // Never resolves on its own: only an interruption ends it.
        void resolve;
      });
    });

    const long = await session.start("render_image", { prompt: "a cat" });
    expect(long.answerHeld).toBe(false);

    // A short tool holds the answer: start() does not return until it would finish,
    // so prove the holding state from a second session that we interrupt mid-flight.
    const holding = sessionWith([LONG, SHORT], (name, _args, signal) => {
      signal.addEventListener("abort", () => abortLog.push(`${name}:holding`));
      return new Promise<string>(() => {});
    });
    void holding.start("read_file", { path: "/etc/hosts" });
    // The await above has not resolved: the answer is being held.
    await new Promise((r) => setTimeout(r, 20));
    expect(holding.answerHeld).toBe(true);
    expect(holding.conversationOpen).toBe(false);

    const interrupted = holding.interrupt();
    expect(interrupted.cancelled.map((j) => j.name)).toEqual(["read_file"]);
    expect(holding.answerHeld).toBe(false);
    expect(holding.conversationOpen).toBe(true);
    expect(abortLog).toContain("read_file:holding");

    // On the session with both kinds live, interrupting kills the holding one only.
    const mixed = sessionWith([LONG, SHORT], (name, _args, signal) => {
      signal.addEventListener("abort", () => abortLog.push(`mixed:${name}`));
      return new Promise<string>((resolve) => {
        if (name === "render_image") releaseLong = resolve;
      });
    });
    await mixed.start("render_image", { prompt: "a cat" });
    void mixed.start("read_file", { path: "/etc/hosts" });
    await new Promise((r) => setTimeout(r, 10));
    const mix = mixed.interrupt();
    expect(mix.cancelled.map((j) => j.name)).toEqual(["read_file"]);
    // The render continues: interrupting a sentence is not cancelling a render.
    expect(mix.continued.map((j) => j.name)).toEqual(["render_image"]);
    expect(mixed.pending().map((j) => j.name)).toEqual(["render_image"]);
    expect(abortLog).toEqual(["read_file:holding", "mixed:read_file"]);
    releaseLong!("done");
    await new Promise((r) => setTimeout(r, 10));
    expect(mixed.history().find((j) => j.name === "render_image")!.status).toBe("done");

    // An unknown tool is refused by name, not silently ignored.
    const unknown = await mixed.start("rm_rf_everything");
    expect(unknown.ok).toBe(false);
    expect(String(unknown.error)).toContain("no tool called rm_rf_everything");
  });

  th.test("voice tools: the route serves the real registry, runs a real short tool, and refuses what it cannot do", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-vt-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await mkdir(ws, { recursive: true });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));
      await writeFile(path.join(ws, "hello.txt"), "hello from the workspace", "utf8");

      const port = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (body: unknown) =>
        fetch(`${base}/api/voice/tools`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      // The schema is the registry's, with cancel_ companions for the slow ones.
      const listed = await fetch(`${base}/api/voice/tools`).then((r) => r.json());
      expect(listed.ok).toBe(true);
      const names = listed.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("read_file");
      expect(names).toContain("list_dir");
      const companions = listed.tools.filter((t: { cancels?: string }) => t.cancels);
      expect(companions.length).toBeGreaterThan(0);
      expect(names).toContain(`${CANCEL_PREFIX}${companions[0].cancels}`);

      // A real short tool, really executed: it reads a file this test wrote.
      const read = await post({ action: "start", name: "read_file", args: { path: path.join(ws, "hello.txt") } });
      expect(read.status).toBe(200);
      expect(read.body.ok).toBe(true);
      expect(JSON.stringify(read.body.result)).toContain("hello from the workspace");
      expect(read.body.answerHeld).toBe(true);
      expect(read.body.pending).toEqual([]);

      // Refusals: unknown tool, missing name, cancel with nothing running.
      const unknown = await post({ action: "start", name: "definitely_not_a_tool" });
      expect(unknown.status).toBe(400);
      expect(String(unknown.body.error)).toContain("no tool called definitely_not_a_tool");
      expect((await post({ action: "start" })).status).toBe(400);
      const nothing = await post({ action: "cancel" });
      expect(nothing.status).toBe(404);
      expect(String(nothing.body.error)).toContain("nothing is running to cancel");
      expect((await post({ action: "teleport" })).status).toBe(400);

      // Interrupting an idle session is an empty, honest answer.
      const interrupt = await post({ action: "interrupt" });
      expect(interrupt.status).toBe(200);
      expect(interrupt.body.cancelled).toEqual([]);
      expect(interrupt.body.continued).toEqual([]);

      // A spoken "cancel that" with nothing running routes to the same refusal.
      const heard = await post({ action: "heard", text: "cancel that" });
      expect(heard.status).toBe(200);
      expect(heard.body.kind).toBe("cancel");
      expect(heard.body.cancelled).toEqual([]);
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess; port: number }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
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
