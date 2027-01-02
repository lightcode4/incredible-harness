import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  assistPrompt,
  ASSIST_SLOTS,
  REFERENCE_ENTRY,
  slotsForLane,
  validateReferences,
} from "../../src/agent/prompt-assist.ts";

/**
 * FR-L11 · Prompt assistant and the explicit reference entry point.
 *
 * T-L11: "Ask the assistant to rewrite a thin prompt: your own sentence survives
 * word for word and only the slots this lane uses and you left empty are added, so
 * a Sound lane is not asked for lighting; the reference entry point is a named
 * button that says where the images go, not a hidden drop zone; and a bad file type
 * is refused before anything is attached."
 *
 * The claim that matters is that nothing of the user's wording is lost, so
 * `preservedOriginal` is checked against the exact original string.
 */

export function register(th: TestHarness): void {
  th.test("prompt assistant: the user's sentence survives, only this lane's empty slots are added, and bad references are refused", async () => {
    const thin = "a lighthouse";
    const scene = assistPrompt(thin, "scene");
    // The original is in there, untouched and first.
    expect(scene.preservedOriginal).toBe(true);
    expect(scene.rewritten.startsWith(thin)).toBe(true);
    expect(scene.rewritten).toContain(thin);
    // Scene wants subject/medium/composition/light/exclude; "lighthouse" is not a
    // subject word, so the subject slot is offered rather than assumed filled.
    expect(scene.added.length).toBeGreaterThan(2);
    expect(scene.added.map((a) => a.id)).toContain("light");
    expect(scene.rewritten).toContain("Light:");
    expect(scene.rewritten).toContain("left them blank rather than inventing detail");
    expect(scene.note).toContain("Your wording is untouched");

    // A prompt that already covers a slot does not get that slot added again.
    const rich = assistPrompt("A close-up of a cat, lit by golden hour backlight, no text", "scene");
    expect(rich.filled).toContain("light");
    expect(rich.filled).toContain("exclude");
    expect(rich.added.map((a) => a.id)).not.toContain("light");
    // Fully covered: the prompt comes back byte-identical and says so.
    const complete = assistPrompt(
      "A photograph, wide shot, of a woman lit by neon rim light, no watermark",
      "scene",
    );
    expect(complete.added).toEqual([]);
    expect(complete.rewritten).toBe(complete.original);
    expect(complete.note).toContain("unchanged");

    // Lanes differ: Sound is asked for medium (its material), never for lighting.
    const soundSlots = slotsForLane("sound").map((s) => s.id);
    expect(soundSlots).toEqual(["medium"]);
    expect(soundSlots).not.toContain("light");
    const sound = assistPrompt("rain on a tin roof", "sound");
    expect(sound.rewritten).not.toContain("Light:");
    expect(sound.rewritten).toContain("Medium:");
    // Cutout is about the edge, so it gets subject and exclude but no composition.
    expect(slotsForLane("cutout").map((s) => s.id)).toEqual(["subject", "exclude"]);

    // Empty input is not rewritten into something the user did not ask for.
    const empty = assistPrompt("   ", "scene");
    expect(empty.empty).toBe(true);
    expect(empty.rewritten).toBe("");
    expect(empty.note).toContain("describe the subject");

    // Every slot names the lane set it applies to, so no lane invents its own.
    expect(ASSIST_SLOTS.map((s) => s.id)).toEqual(["subject", "medium", "composition", "light", "exclude"]);

    // The reference entry point is explicit: a label, a limit, an accept list, a destination.
    expect(REFERENCE_ENTRY.label).toBe("Reference images?");
    expect(REFERENCE_ENTRY.maxFiles).toBe(4);
    expect(REFERENCE_ENTRY.accept).toContain("image/png");
    expect(REFERENCE_ENTRY.accept).not.toContain("gif");
    expect(REFERENCE_ENTRY.destination).toContain("same request");

    const good = validateReferences([
      { name: "a.png", type: "image/png", size: 100 },
      { name: "b.jpg", type: "image/jpeg", size: 200 },
    ]);
    expect(good.ok).toBe(true);
    expect(good.count).toBe(2);
    expect(good.rejected).toEqual([]);
    // A .gif and a .txt are refused by name, before anything is attached.
    const mixed = validateReferences([
      { name: "a.png", type: "image/png" },
      { name: "anim.gif", type: "image/gif" },
      { name: "notes.txt", type: "text/plain" },
    ]);
    expect(mixed.count).toBe(1);
    expect(mixed.rejected.length).toBe(2);
    expect(mixed.rejected[0]).toContain("anim.gif");
    expect(mixed.rejected[1]).toContain("notes.txt");
    // Over the limit: the extras are named, not silently dropped.
    const tooMany = validateReferences(
      Array.from({ length: 6 }, (_, i) => ({ name: `r${i}.png`, type: "image/png" })),
    );
    expect(tooMany.count).toBe(4);
    expect(tooMany.rejected.length).toBe(2);
    expect(tooMany.rejected[0]).toContain("over the 4-image limit");
    // Zero files is a valid empty state, not an error.
    expect(validateReferences([])).toEqual({ ok: true, count: 0, rejected: [] });
  });

  th.test("prompt assistant: the panel is reachable over HTTP and the rewrite lands where the lane reads it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l11-"));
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

    const base = "http://127.0.0.1:43941";
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port: 43941 });

      const contract = (await fetch(`${base}/api/create/prompt-assist`).then((r) => r.json())) as {
        ok: boolean;
        slots: Array<{ id: string }>;
        byLane: Record<string, string[]>;
        reference: { label: string };
        mode: string;
      };
      expect(contract.ok).toBe(true);
      expect(contract.slots.length).toBe(5);
      expect(contract.byLane.sound).toEqual(["medium"]);
      expect(contract.reference.label).toBe("Reference images?");
      // Honest about what it is: a deterministic editor, not a model call.
      expect(contract.mode).toContain("deterministic");

      const rewrite = (await fetch(`${base}/api/create/prompt-assist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a lighthouse on a cliff", lane: "scene" }),
      }).then((r) => r.json())) as {
        ok: boolean;
        lane: string;
        result: { original: string; rewritten: string; preservedOriginal: boolean; added: Array<{ id: string }> };
      };
      expect(rewrite.ok).toBe(true);
      expect(rewrite.lane).toBe("scene");
      expect(rewrite.result.original).toBe("a lighthouse on a cliff");
      expect(rewrite.result.preservedOriginal).toBe(true);
      expect(rewrite.result.rewritten).toContain("a lighthouse on a cliff");
      expect(rewrite.result.added.length).toBeGreaterThan(0);

      // An unknown lane falls back to scene rather than 500ing or inventing lanes.
      const fallback = (await fetch(`${base}/api/create/prompt-assist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a lighthouse", lane: "telepathy" }),
      }).then((r) => r.json())) as { lane: string };
      expect(fallback.lane).toBe("scene");

      // The reference endpoint reports what will be attached and what was refused.
      const refs = (await fetch(`${base}/api/create/references`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: [{ name: "ok.png", type: "image/png" }, { name: "bad.gif", type: "image/gif" }] }),
      }).then((r) => r.json())) as { ok: boolean; report: { count: number; rejected: string[] }; entry: { destination: string } };
      expect(refs.report.count).toBe(1);
      expect(refs.report.rejected[0]).toContain("bad.gif");
      expect(refs.entry.destination).toContain("same request");

      // The Create Studio ships the panel and both entry points.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="csAssist"');
      expect(page).toContain('id="csAssistBtn"');
      expect(page).toContain('id="csRefBtn"');
      expect(page).toContain("/api/create/prompt-assist");
      expect(page.indexOf('id="csAssist"') > page.indexOf('id="csLaneHelp"')).toBe(true);
      expect(page.indexOf('id="csAssist"') < page.indexOf('id="csPane"')).toBe(true);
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
