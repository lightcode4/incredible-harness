import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  describeSampling,
  loadPersonaSampling,
  mergeSampling,
  personaSamplingPath,
  SAMPLING_HELP,
  samplingDiffers,
  validateSampling,
} from "../../src/agent/persona-sampling.ts";

/**
 * FR-L02 · Per-persona sampling.
 *
 * T-L02: "Give a persona its own temperature/top-p/max tokens: that persona's turns
 * use them, a blank field inherits the chat setting, the card explains what it
 * differs on, and an out-of-range value is refused instead of silently clamped."
 *
 * The claim that matters is the one a user can feel: the value the persona carries
 * is the value the turn is built with. So the last test reads the effective sampling
 * the server hands the UI and then checks it survives a restart — a stored override
 * that is not read is the failure mode this test exists for.
 */

export function register(th: TestHarness): void {
  th.test("persona sampling: overrides inherit, out-of-range is refused, and the sentence names what differs", async () => {
    // Inheritance: blank fields take the chat value; set ones win.
    const chat = { temperature: 0.7 };
    const persona = { temperature: 1.35, topP: 0.9 };
    const merged = mergeSampling(chat, persona);
    expect(merged.temperature).toBe(1.35);
    expect(merged.topP).toBe(0.9);
    expect(merged.maxTokens).toBe(undefined);
    expect(merged.fromPersona).toEqual(["temperature", "topP"]);

    // Nothing set: nothing borrowed, nothing claimed.
    const empty = mergeSampling(chat, {});
    expect(empty.temperature).toBe(0.7);
    expect(empty.fromPersona).toEqual([]);
    expect(mergeSampling(undefined, undefined).fromPersona).toEqual([]);

    // The sentence a user reads: which value is in force, and where it came from.
    const line = describeSampling(chat, persona);
    expect(line).toContain("temperature 1.35 (chat 0.70)");
    expect(line).toContain("top-p 0.90");
    expect(line).toContain("max tokens default");
    expect(describeSampling(chat, {})).toContain("temperature 0.70");

    // Differing is a fact, not a vibe.
    expect(samplingDiffers(chat, persona)).toBe(true);
    expect(samplingDiffers(chat, {})).toBe(false);
    // The same number set by the persona still counts as the persona's own choice,
    // because it survives a change to the chat default.
    expect(samplingDiffers({ temperature: 1.35 }, { temperature: 1.35 })).toBe(true);
    expect(samplingDiffers({ temperature: 0.7 }, {})).toBe(false);

    // Refused, not clamped: a silent clamp makes the number in the field a lie.
    expect(() => validateSampling({ temperature: 2.5 })).toThrow();
    expect(() => validateSampling({ temperature: -0.1 })).toThrow();
    expect(() => validateSampling({ topP: 1.4 })).toThrow();
    expect(() => validateSampling({ maxTokens: 8 })).toThrow();
    expect(() => validateSampling({ temperature: "hot" })).toThrow();
    // The boundary values themselves are legal.
    expect(validateSampling({ temperature: 2, topP: 0, maxTokens: 16 })).toEqual({ temperature: 2, topP: 0, maxTokens: 16 });
    // Unknown keys are not smuggled through into the provider request.
    expect(validateSampling({ temperature: 1, top_k: 40 })).toEqual({ temperature: 1 });
    // The popover copy is four sentences about what each knob does.
    expect(SAMPLING_HELP.length).toBeGreaterThan(3);
    expect(SAMPLING_HELP).toContain("temperature");
    expect(SAMPLING_HELP).toContain("top-p");
  });

  th.test("persona sampling: an override saved in the card is what a later turn inherits, and it survives a restart", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l02-"));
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
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3:8b" }), "utf8");

    const base = "http://127.0.0.1:43937";
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port: 43937 });

      // A builtin persona starts with no override, so it inherits the chat value.
      const before = (await fetch(`${base}/api/personas/sampling?persona=concise&chat=0.7`).then((r) => r.json())) as {
        ok: boolean;
        sampling: Record<string, number>;
        effective: { temperature?: number };
        differs: boolean;
        describe: string;
        help: string;
      };
      expect(before.ok).toBe(true);
      expect(before.sampling).toEqual({});
      expect(before.effective.temperature).toBe(0.7);
      expect(before.differs).toBe(false);
      expect(before.help.length).toBeGreaterThan(40);

      const saved = await fetch(`${base}/api/personas/sampling`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persona: "concise", sampling: { temperature: 1.35, maxTokens: 2048 } }),
      });
      expect(saved.status).toBe(200);

      // The file is the store, so it is inspectable without the UI.
      expect(JSON.parse(await readFile(personaSamplingPath(ws), "utf8"))).toEqual({
        concise: { temperature: 1.35, maxTokens: 2048 },
      });

      const after = (await fetch(`${base}/api/personas/sampling?persona=concise&chat=0.7`).then((r) => r.json())) as {
        effective: { temperature?: number; maxTokens?: number };
        differs: boolean;
        describe: string;
      };
      expect(after.effective.temperature).toBe(1.35);
      expect(after.effective.maxTokens).toBe(2048);
      expect(after.differs).toBe(true);
      expect(after.describe).toContain("temperature 1.35 (chat 0.70)");

      // Out of range is a 400 and leaves the stored value alone.
      const bad = await fetch(`${base}/api/personas/sampling`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persona: "concise", sampling: { temperature: 9 } }),
      });
      expect(bad.status).toBe(400);
      expect((await loadPersonaSampling(ws)).concise.temperature).toBe(1.35);

      // Restart: the override is still the effective one. A store the server writes
      // but never re-reads would pass every test above and fail here.
      await stopUi(ui);
      ui = await startUi({ home, ws, port: 43937 });
      const rebooted = (await fetch(`${base}/api/personas/sampling?persona=concise&chat=0.7`).then((r) => r.json())) as {
        effective: { temperature?: number };
        differs: boolean;
      };
      expect(rebooted.effective.temperature).toBe(1.35);
      expect(rebooted.differs).toBe(true);

      // Clearing the fields removes the override entirely, back to inheritance.
      const cleared = await fetch(`${base}/api/personas/sampling`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persona: "concise", sampling: {} }),
      });
      expect(cleared.status).toBe(200);
      const plain = (await fetch(`${base}/api/personas/sampling?persona=concise&chat=0.7`).then((r) => r.json())) as {
        effective: { temperature?: number };
        differs: boolean;
      };
      expect(plain.effective.temperature).toBe(0.7);
      expect(plain.differs).toBe(false);

      // And the card ships with a path to this route.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("data-per-sampling");
      expect(page).toContain("/api/personas/sampling");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess }> {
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
    if (proc.exitCode !== null) throw new Error(`ui exited early (${proc.exitCode}): ${log.slice(-800)}`);
    try {
      const res = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`, { signal: AbortSignal.timeout(900) });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - start > 40_000) throw new Error(`ui did not become ready: ${log.slice(-800)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return { proc };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  if (ui.proc.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => ui.proc.once("exit", () => resolve()));
  ui.proc.kill("SIGTERM");
  const timer = setTimeout(() => ui.proc.kill("SIGKILL"), 4_000);
  await exited;
  clearTimeout(timer);
}
