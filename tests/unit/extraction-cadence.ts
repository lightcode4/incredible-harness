import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  CADENCE_MAX_N,
  CadenceStore,
  DEFAULT_CADENCE,
  describeCadence,
  everyTurns,
  extractionCadencePath,
  parseExtractedFacts,
  planExtraction,
  validateCadence,
} from "../../src/agent/extraction-cadence.ts";

/**
 * FR-L04 · Memory extraction cadence.
 *
 * T-L04: "Leave the cadence at every third turn: extraction runs on the third,
 * sixth and ninth turn and not the others; set it off and nothing is written behind
 * your back; a non-Agent-Mode chat does not extract unless you say it may, and the
 * card says the second call costs time and memory, not money."
 *
 * The claim that matters is when the extra provider call fires, so the gate the
 * server uses (`planExtraction`) is driven turn by turn.
 */

export function register(th: TestHarness): void {
  th.test("extraction cadence: every third turn, off is silent, and outside Agent Mode needs permission", async () => {
    const everyThird = { mode: "everyThird" as const, outsideAgentMode: false };
    expect(everyTurns(everyThird)).toBe(3);

    // Turns 1–9: only 3, 6 and 9 fire.
    const fired: number[] = [];
    for (let turn = 1; turn <= 9; turn++) {
      const plan = planExtraction({ assistantTurns: turn, cadence: everyThird, agentMode: true });
      if (plan.run) fired.push(turn);
    }
    expect(fired).toEqual([3, 6, 9]);

    // A skipped turn says which turn it is waiting for, not just "not now".
    const skipped = planExtraction({ assistantTurns: 4, cadence: everyThird, agentMode: true });
    expect(skipped.run).toBe(false);
    expect(skipped.reason).toContain("next at turn 6");

    // Off writes nothing, and says so in words a user can act on.
    const off = planExtraction({ assistantTurns: 6, cadence: { mode: "off", outsideAgentMode: true }, agentMode: true });
    expect(off.run).toBe(false);
    expect(off.reason).toContain("switched off");
    expect(describeCadence({ mode: "off", outsideAgentMode: true })).toContain("nothing is written to memory");

    // Outside Agent Mode: refused by default, allowed when the switch is on.
    const chat = planExtraction({ assistantTurns: 3, cadence: everyThird, agentMode: false });
    expect(chat.run).toBe(false);
    expect(chat.reason).toContain("Agent Mode");
    const chatAllowed = planExtraction({ assistantTurns: 3, cadence: { mode: "everyThird", outsideAgentMode: true }, agentMode: false });
    expect(chatAllowed.run).toBe(true);
    expect(describeCadence({ mode: "everyThird", outsideAgentMode: true })).toContain("in any chat");

    // No completed turn: nothing to extract from yet.
    expect(planExtraction({ assistantTurns: 0, cadence: everyThird, agentMode: true }).run).toBe(false);

    // everyN is honoured and its boundaries are enforced, not clamped.
    const everyFifth = validateCadence({ mode: "everyN", everyN: 5 });
    expect(everyFifth).toEqual({ mode: "everyN", everyN: 5, outsideAgentMode: false });
    expect(everyTurns(everyFifth)).toBe(5);
    const fifth = [];
    for (let turn = 1; turn <= 10; turn++) {
      if (planExtraction({ assistantTurns: turn, cadence: everyFifth, agentMode: true }).run) fifth.push(turn);
    }
    expect(fifth).toEqual([5, 10]);
    expect(() => validateCadence({ mode: "everyN", everyN: 1 })).toThrow();
    expect(() => validateCadence({ mode: "everyN", everyN: CADENCE_MAX_N + 1 })).toThrow();
    expect(() => validateCadence({ mode: "hourly" })).toThrow();
    expect(() => validateCadence({ mode: "everyN" })).toThrow();

    // The prompt asks for the JSON shape the parser reads, and the parser refuses prose.
    const plan = planExtraction({ assistantTurns: 3, cadence: everyThird, agentMode: true });
    expect(plan.prompt).toContain("JSON");
    const parsed = parseExtractedFacts(
      '```json\n[{"fact":"Deploys to the west coast staging cluster","category":"decision","confidence":0.9},' +
        '{"fact":"short","category":"fact","confidence":0.4},' +
        '{"fact":"Prefers tabs over spaces, always","category":"preference","confidence":2}]\n```',
    );
    expect(parsed.length).toBe(2);
    expect(parsed[0].fact).toContain("west coast");
    expect(parsed[0].category).toBe("decision");
    expect(parsed[1].category).toBe("preference");
    // Confidence is clamped into 0–1 rather than trusted.
    expect(parsed[1].confidence).toBe(1);
    // A too-short "fact" is dropped instead of saved as noise.
    expect(parsed.map((p) => p.fact)).not.toContain("short");
    // Prose, an object, and garbage all yield [] — never a made-up fact.
    expect(parseExtractedFacts("I learned that you like tabs.")).toEqual([]);
    expect(parseExtractedFacts('{"fact":"Deploys to the west coast staging cluster"}')).toEqual([]);
    expect(parseExtractedFacts("")).toEqual([]);
    // The category falls back to "fact" when the model invents one.
    const unknownCategory = parseExtractedFacts('[{"fact":"Uses a 4090 for local inference","category":"vibes","confidence":0.5}]');
    expect(unknownCategory[0].category).toBe("fact");
    // The limit is respected.
    const many = parseExtractedFacts(
      JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ fact: "Memory number " + i + " about the project", category: "fact" }))),
    );
    expect(many.length).toBe(3);
  });

  th.test("extraction cadence: the setting persists, and the card's next-due turn matches the gate", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l04-ui-"));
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

    const base = "http://127.0.0.1:43939";
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port: 43939 });

      // Default: every third turn, Agent Mode only, and the cost sentence is explicit.
      const def = (await fetch(`${base}/api/settings/extraction-cadence`).then((r) => r.json())) as {
        ok: boolean;
        cadence: { mode: string; outsideAgentMode: boolean };
        describe: string;
        everyTurns: number;
        nextDueTurn: number | null;
        cost: string;
        note: string;
      };
      expect(def.ok).toBe(true);
      expect(def.cadence).toEqual(DEFAULT_CADENCE);
      expect(def.everyTurns).toBe(3);
      expect(def.describe).toContain("every third turn");
      expect(def.describe).toContain("costs time and memory, not money");
      expect(def.cost).toBe("time and memory");
      expect(def.note).toContain("not money");

      const custom = await fetch(`${base}/api/settings/extraction-cadence`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "everyN", everyN: 5, outsideAgentMode: true }),
      });
      expect(custom.status).toBe(200);
      const customBody = (await custom.json()) as { everyTurns: number; describe: string; cadence: { everyN: number } };
      expect(customBody.everyTurns).toBe(5);
      expect(customBody.cadence.everyN).toBe(5);
      expect(customBody.describe).toContain("every 5 turns");
      expect(customBody.describe).toContain("in any chat");
      expect(JSON.parse(await readFile(extractionCadencePath(ws), "utf8"))).toEqual({
        mode: "everyN",
        everyN: 5,
        outsideAgentMode: true,
      });

      // An out-of-range body is refused and the stored cadence is untouched.
      const bad = await fetch(`${base}/api/settings/extraction-cadence`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "everyN", everyN: 1 }),
      });
      expect(bad.status).toBe(400);
      expect((await new CadenceStore(ws).get()).everyN).toBe(5);

      // Off persists and reads back as off, with nextDueTurn null rather than 0.
      const off = await fetch(`${base}/api/settings/extraction-cadence`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "off" }),
      });
      expect(off.status).toBe(200);
      const offBody = (await off.json()) as { everyTurns: number; nextDueTurn: number | null; wouldRunNow: boolean };
      expect(offBody.everyTurns).toBe(0);
      expect(offBody.nextDueTurn).toBe(null);
      expect(offBody.wouldRunNow).toBe(false);

      // Restart: still off. A cadence that resets to every-third after a reboot
      // would extract behind the user's back, which is what "off" promises not to.
      await stopUi(ui);
      ui = await startUi({ home, ws, port: 43939 });
      const rebooted = (await fetch(`${base}/api/settings/extraction-cadence`).then((r) => r.json())) as {
        cadence: { mode: string };
        wouldRunNow: boolean;
      };
      expect(rebooted.cadence.mode).toBe("off");
      expect(rebooted.wouldRunNow).toBe(false);

      // The Memory tab carries the cadence card wired to this route.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="exCadenceMode"');
      expect(page).toContain("/api/settings/extraction-cadence");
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
