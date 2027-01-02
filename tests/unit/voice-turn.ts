import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { VoiceTurn, FRAME_MS, NO_SOUND_HINT_MS, type VoiceTurnOptions } from "../../src/agent/voice-turn.ts";

/**
 * FR-E03 · FR-E04 · FR-E05 — the three voice-turn specs, asserted as decisions.
 *
 * T-E03: hold the key for two words → only that audio transcribes; release ends
 *        the turn even if the room stays noisy; 3 s of silence shows the hint.
 * T-E04: talk over an answer → audio stops at a clause boundary, and the new
 *        utterance becomes a new turn; a model that cannot answer asks once.
 * T-E05: "wait" followed by a question is not a cancel; "stop" alone is; yes/no
 *        need an open card; send/buy/delete always need a click.
 *
 * The clock is injected, so these are about behaviour rather than timing luck.
 */
function voice(options: VoiceTurnOptions = {}, start = 1000): VoiceTurn {
  let now = start;
  const turn = new VoiceTurn({ ...options, now: () => now });
  // Tests advance time explicitly through this closure.
  (turn as unknown as { advance: (ms: number) => void }).advance = (ms: number) => {
    now += ms;
  };
  return turn;
}
const advance = (turn: VoiceTurn, ms: number): void => {
  (turn as unknown as { advance: (ms: number) => void }).advance(ms);
};
const now = (turn: VoiceTurn): number => (turn as unknown as { clock: () => number }).clock();
const hush = -70;
const speech = -20;

export function register(th: TestHarness): void {
  th.test("voice: only the audio held under the key is the turn, release ends it, and 3 s of silence says so", () => {
    const turn = voice();

    // Noise in the room before the press is not input.
    for (let i = 0; i < 10; i += 1) {
      expect(turn.frame(speech).counted).toBe(false);
      advance(turn, FRAME_MS);
    }
    expect(turn.events.length).toBe(0);

    // Two words' worth of audio under the key.
    turn.press(now(turn));
    for (let i = 0; i < 40; i += 1) {
      expect(turn.frame(speech).counted).toBe(true);
      advance(turn, FRAME_MS);
    }
    const held = turn.release(now(turn));
    expect(held.audible).toBe(true);
    expect(held.sentToAsr).toBe(true);
    expect(held.voicedMs).toBe(40 * FRAME_MS);
    expect(held.hint).toBe(null);
    expect(held.state).toBe("listening");

    // The room keeps talking after release. That is not the turn continuing.
    const before = held.voicedMs;
    for (let i = 0; i < 20; i += 1) {
      expect(turn.frame(speech).counted).toBe(false);
      advance(turn, FRAME_MS);
    }
    expect(turn.state).toBe("listening");
    expect(held.voicedMs).toBe(before);

    // A long press with nothing above threshold: the hint, and nothing sent.
    const quiet = voice();
    quiet.press(now(quiet));
    for (let i = 0; i < NO_SOUND_HINT_MS / FRAME_MS; i += 1) {
      quiet.frame(hush);
      advance(quiet, FRAME_MS);
    }
    const silent = quiet.release(now(quiet));
    expect(silent.audible).toBe(false);
    expect(silent.sentToAsr).toBe(false);
    expect(silent.hint).toBe("No sound from mic");
    expect(silent.state).toBe("idle");
    expect(quiet.events.join(" ")).toContain("no-sound-hint");

    // The mic test is the same comparison capture uses, and it says which side.
    expect(quiet.micTest(speech).passes).toBe(true);
    expect(quiet.micTest(hush).passes).toBe(false);
    expect(quiet.micTest(hush).threshold).toBe(-45);

    // A short press that hears nothing is not a hint — it was too quick to be one.
    const tap = voice();
    tap.press(now(tap));
    tap.frame(hush);
    advance(tap, 100);
    expect(tap.release(now(tap)).hint).toBe(null);
  });

  th.test("voice: barge-in stops at the next clause boundary and the new utterance becomes a new turn", () => {
    const turn = voice({ bargeInMs: 200 });
    turn.beginTurn();
    expect(turn.state).toBe("thinking");
    turn.beginSpeaking();
    expect(turn.state).toBe("speaking");

    // Echo protection: frames while our own audio plays are not input, so a short
    // blip neither barges in nor opens a capture.
    for (let i = 0; i < 4; i += 1) {
      const r = turn.frame(speech);
      expect(r.counted).toBe(false);
      expect(r.bargeIn).toBe(false);
      advance(turn, FRAME_MS);
    }
    // The user starts talking: held voice reaches the barge-in window.
    let barged = false;
    for (let i = 0; i < 20; i += 1) {
      if (turn.frame(speech).bargeIn) {
        barged = true;
        break;
      }
      advance(turn, FRAME_MS);
    }
    expect(barged).toBe(true);
    expect(turn.events.join(" ")).toContain("barge-in");

    // The cut lands on a clause boundary, not mid-clause: the answer keeps its
    // current clause, and playback stops when the clause is done.
    expect(turn.state).toBe("speaking");
    expect(turn.clauseBoundary()).toBe(true);
    expect(turn.state).toBe("idle");
    expect(turn.cancelled).toBe(true);
    expect(turn.events.join(" ")).toContain("stopped-at-clause-boundary");
    // Nothing left to stop: a second boundary is a no-op, so no double cut.
    expect(turn.clauseBoundary()).toBe(false);

    // And the new utterance is a new turn: press/release captures again, and the
    // cancelled flag belongs to the old turn.
    turn.press(now(turn));
    for (let i = 0; i < 20; i += 1) turn.frame(speech);
    const fresh = turn.release(now(turn));
    expect(fresh.audible).toBe(true);
    turn.beginTurn();
    expect(turn.cancelled).toBe(false);

    // A model that cannot answer yet asks exactly once, not every frame.
    const held = voice();
    held.beginTurn();
    expect(held.holdAsk()).toEqual({ asked: true });
    expect(held.state).toBe("hold");
    const again = held.holdAsk();
    expect(again.asked).toBe(false);
    expect(String(again.reason)).toContain("already said once");
  });

  th.test("voice: 'wait' is held and released by the next words; 'stop' alone stops; yes/no need a card", () => {
    const turn = voice({ graceMs: 800 }, 1000);

    // T-E05 exactly: say "wait" then continue with a question — not cancelled.
    const held = turn.heard("wait", 1000);
    expect(held.kind).toBe("held");
    expect(held.cancelledTurn).toBe(false);
    expect(held.graceUntil).toBe(1800);
    // Nothing has expired yet, so the turn is still alive.
    expect(turn.tick(1500).expired).toBe(false);
    const resumed = turn.heard("what is two plus two", 1600);
    expect(resumed.kind).toBe("resume");
    expect(resumed.cancelledTurn).toBe(false);
    expect(turn.cancelled).toBe(false);
    // And the pending wait is gone: a later tick cannot retroactively cancel.
    expect(turn.tick(9000).expired).toBe(false);

    // "wait" with nothing after it: the grace expires and it interrupts.
    const alone = voice({ graceMs: 800 }, 2000);
    expect(alone.heard("wait", 2000).kind).toBe("held");
    const expired = alone.tick(2800);
    expect(expired.expired).toBe(true);
    expect(expired.heard).toBe("wait");
    expect(alone.cancelled).toBe(true);
    expect(alone.state).toBe("idle");

    // "stop" alone is immediate, with no grace at all.
    const stop = voice();
    const stopped = stop.heard("Stop it.");
    expect(stopped.kind).toBe("interrupt");
    expect(stopped.cancelledTurn).toBe(true);
    expect(stopped.state).toBe("idle");
    expect(stop.heard("never mind").kind).toBe("interrupt");
    // A command word inside a question is a question: only the whole utterance counts.
    const asked = voice();
    expect(asked.heard("how do I stop the server from crashing").kind).toBe("utterance");

    // yes/no without an open card does nothing, and says why.
    const noCard = voice();
    const bare = noCard.heard("yes");
    expect(bare.kind).toBe("none");
    expect(String(bare.reason)).toContain("no open card");
    noCard.setCardOpen(true);
    const answered = noCard.heard("yes");
    expect(answered.kind).toBe("card-answer");
    expect(answered.answer).toBe(true);
    expect(noCard.heard("no").answer).toBe(false);

    // Anything that spends, destroys or grants needs a click — and outranks "yes".
    for (const phrase of ["send it", "yes, send it", "buy this one", "delete that file", "grant the permission", "install it"]) {
      const c = voice().heard(phrase);
      expect(c.kind).toBe("needs-click");
      expect(c.cancelledTurn).toBe(false);
      expect(String(c.reason)).toContain("needs a click");
      expect(typeof c.action).toBe("string");
    }
    // The precedence is deliberate: a card being open does not authorise a click verb.
    const carded = voice();
    carded.setCardOpen(true);
    expect(carded.heard("yes, delete it").kind).toBe("needs-click");
  });

  th.test("voice: the turn is served over HTTP on loopback, event by event, with the same decisions", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-voice-http-"));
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

      const port = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${ui.port}`;
      const send = (body: unknown) =>
        fetch(`${base}/api/voice/turn`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      // A press, two words, a release: the utterance is what the frames carried.
      expect((await send({ event: "press" })).body.session.state).toBe("capturing");
      for (let i = 0; i < 40; i += 1) await send({ event: "frame", db: -20 });
      const released = await send({ event: "release" });
      expect(released.body.utterance.audible).toBe(true);
      expect(released.body.utterance.sentToAsr).toBe(true);
      expect(released.body.utterance.voicedMs).toBe(40 * FRAME_MS);

      // Speaking, then barge-in, then a boundary — through the same endpoint.
      await send({ event: "speaking" });
      let barged = false;
      for (let i = 0; i < 20; i += 1) {
        const r = await send({ event: "frame", db: -20 });
        if (r.body.bargeIn) {
          barged = true;
          break;
        }
      }
      expect(barged).toBe(true);
      expect((await send({ event: "clause" })).body.stop).toBe(true);

      // Commands carry their verdict, including the click requirement.
      expect((await send({ event: "heard", text: "stop" })).body.outcome.kind).toBe("interrupt");
      const heldWord = await send({ event: "heard", text: "wait" });
      expect(heldWord.body.outcome.kind).toBe("held");
      expect((await send({ event: "heard", text: "what is two plus two" })).body.outcome.kind).toBe("resume");
      const click = await send({ event: "heard", text: "yes, delete it" });
      expect(click.body.outcome.kind).toBe("needs-click");
      expect(String(click.body.outcome.reason)).toContain("needs a click");

      // GET is the state, and a frame without a level is refused rather than defaulted.
      const state = await fetch(`${base}/api/voice/turn`).then((r) => r.json());
      expect(state.ok).toBe(true);
      expect(Array.isArray(state.session.events)).toBe(true);
      expect((await send({ event: "frame" })).status).toBe(400);
      expect((await send({ event: "teleport" })).status).toBe(400);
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
