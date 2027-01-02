import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildLaneHelp,
  LANES,
  laneById,
  type LaneHelpSectionKind,
} from "../../src/agent/lane-help.ts";

/**
 * FR-L12 · In-lane platform help.
 *
 * T-L12: "Open any Create lane: it carries a 'How <lane> works on a Mac' help that
 * says what runs locally, what needs installing first, and what leaves the machine
 * — and it is right about whether the engine is actually present."
 *
 * The failure mode being guarded against is a help text that says "ready" while the
 * lane 503s. So the ready state is computed from a passed-in probe result, and the
 * test drives both outcomes, plus the HTTP route's real probe on this machine.
 */

const kindsOf = (sections: Array<{ kind: LaneHelpSectionKind }>): LaneHelpSectionKind[] =>
  sections.map((s) => s.kind);

export function register(th: TestHarness): void {
  th.test("lane help: every Create lane answers local / install / cloud, titled for the machine", async () => {
    // The lane set must match the tabs the Create Studio actually renders.
    expect(LANES.map((l) => l.id)).toEqual(["cutout", "enhance", "extend", "scene", "sound", "threeD", "character"]);
    // Lookup is case-insensitive so a tab id and a human name both resolve.
    expect(laneById("threeD")?.label).toBe("3D");
    expect(laneById("threed")?.label).toBe("3D");
    expect(laneById("nope")).toBe(undefined);

    for (const lane of LANES) {
      // A missing engine: the install path is named, and it is the Mac path.
      const missing = buildLaneHelp(lane, { enginePath: null, platform: "darwin" });
      expect(missing.title).toBe("How " + lane.label + " works on a Mac");
      expect(missing.sections.length).toBeGreaterThan(1);
      // Local-vs-cloud is always answered explicitly, never left out.
      expect(kindsOf(missing.sections)).toContain("cloud");
      expect(missing.sections.find((s) => s.kind === "cloud")!.text).toContain("Nothing in this lane");
      if (lane.engine.kind === "builtin") {
        expect(missing.ready).toBe(true);
        expect(missing.status).toContain("built in");
      } else {
        expect(missing.ready).toBe(false);
        expect(missing.status).toContain("Not ready");
        // The fix is a concrete command or env var, not "go read the docs".
        const install = missing.sections.find((s) => s.kind === "install")!;
        expect(install.text).toContain(lane.engine.envVar ?? lane.engine.bins[0]!);
      }
    }

    // Windows and Linux get their own title and their own install line.
    const cutout = laneById("cutout")!;
    const win = buildLaneHelp(cutout, { enginePath: null, platform: "win32" });
    expect(win.title).toContain("Windows");
    expect(win.sections.find((s) => s.kind === "install")!.text).toContain("py -m pip install rembg");
    expect(buildLaneHelp(cutout, { enginePath: null, platform: "linux" }).title).toContain("Linux");

    // A found engine flips the state and names the path — the same path the lane
    // would exec, so help and reality are one value.
    const found = buildLaneHelp(cutout, { enginePath: "/opt/homebrew/bin/rembg", platform: "darwin" });
    expect(found.ready).toBe(true);
    expect(found.status).toContain("/opt/homebrew/bin/rembg");
    expect(found.sections.find((s) => s.kind === "local")!.text).toContain("/opt/homebrew/bin/rembg");
    expect(found.sections.some((s) => s.kind === "install")).toBe(false);

    // An env override that does not resolve is reported as such, not as "not found":
    // otherwise a user who set the variable gets told to install what they set.
    const broken = buildLaneHelp(laneById("sound")!, { enginePath: null, platform: "darwin", envOverride: "/nope/cli" });
    expect(broken.ready).toBe(false);
    const badSec = broken.sections[0]!;
    expect(badSec.label).toContain("does not resolve");
    expect(badSec.text).toContain("/nope/cli");
    expect(badSec.text).toContain("HARNESS_SOUND_CLI");

    // The lanes that expect an operator CLI say so in their own note, verbatim.
    expect(laneById("extend")!.engine.envVar).toBe("HARNESS_OUTPAINT_CLI");
    expect(buildLaneHelp(laneById("extend")!, { enginePath: null, platform: "darwin" }).sections
      .find((s) => s.kind === "note")!.text).toContain("<input> -o <output> -f <factor>");
    expect(laneById("sound")!.note).toContain("--seconds");
    expect(laneById("threeD")!.install.macos).toContain("HARNESS_3D_CLI");
  });

  th.test("lane help: over HTTP every lane reports the real probe, and an unknown lane is a 404", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-lanehelp-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3:4b" }), "utf8");
    const port = 43800 + Math.floor(Math.random() * 300);
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${port}`;

      const all = (await fetch(`${base}/api/create/lane-help`).then((r) => r.json())) as {
        ok: boolean;
        platform: string;
        lanes: Array<{ id: string; label: string; ready: boolean; status: string; title: string; enginePath: string | null }>;
      };
      expect(all.ok).toBe(true);
      // The set is the tabs, in order, each with a state line.
      expect(all.lanes.map((l) => l.id)).toEqual(["cutout", "enhance", "extend", "scene", "sound", "threeD", "character"]);
      expect(all.lanes.every((l) => l.title.startsWith("How ") && l.status.length > 0)).toBe(true);
      // Built-in lanes are always ready; engine lanes say ready only if a path was
      // resolved, and when ready the path is real (not an empty string).
      for (const lane of all.lanes) {
        if (lane.id === "scene" || lane.id === "character") expect(lane.ready).toBe(true);
        if (lane.ready && lane.id !== "scene" && lane.id !== "character") {
          expect(typeof lane.enginePath).toBe("string");
          expect(lane.enginePath!.length).toBeGreaterThan(0);
        }
        if (!lane.ready) expect(lane.status).toContain("Not ready");
      }

      // One lane by id, and an id that does not exist is refused with the real list.
      const one = (await fetch(`${base}/api/create/lane-help?lane=cutout`).then((r) => r.json())) as {
        ok: boolean;
        lane: { id: string; sections: Array<{ kind: string; text: string }> };
      };
      expect(one.ok).toBe(true);
      expect(one.lane.id).toBe("cutout");
      const cloudSec = one.lane.sections.find((s) => s.kind === "cloud")!;
      expect(cloudSec.text).toContain("Nothing in this lane");

      const missing = await fetch(`${base}/api/create/lane-help?lane=teleport`);
      expect(missing.status).toBe(404);
      const missBody = (await missing.json()) as { ok: boolean; lanes: string[] };
      expect(missBody.ok).toBe(false);
      expect(missBody.lanes).toContain("cutout");

      // The strip ships inside the Create Studio, above the pane, on every tab.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="csLaneHelp"');
      expect(page).toContain("paintLaneHelp");
      expect(page).toContain("/api/create/lane-help");
      expect(page.indexOf('id="csLaneHelp"') < page.indexOf('id="csPane"')).toBe(true);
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
