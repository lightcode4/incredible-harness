import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { PLUGIN_DEFS, PluginSwitchStore, pluginSwitchesPath } from "../../src/agent/plugin-switches.ts";

/**
 * FR-H06 · Plugin switches.
 *
 * T-H06: "Toggle each plugin off and on, restart: every switch keeps its state
 * and the settings under it collapse/expand accordingly."
 *
 * Two claims, so two kinds of assertion. The switches and their settings are
 * checked through the real UI process *and across a restart*, because a switch
 * that resets on launch is the thing the spec is complaining about. The gates are
 * checked at the endpoints they protect — a switch that writes a boolean nobody
 * reads would pass a persistence test and still be a lie.
 */

export function register(th: TestHarness): void {
  th.test("plugin switches: six rows, each with settings that are validated against its own spec", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-plugins-"));
    try {
      const store = new PluginSwitchStore(ws);
      const state = await store.all();
      // Six rows, one switch each, in the order the panel shows them.
      expect(Object.keys(state)).toEqual(PLUGIN_DEFS.map((d) => d.id));
      expect(PLUGIN_DEFS.length).toBe(6);
      for (const def of PLUGIN_DEFS) {
        expect(state[def.id].enabled).toBe(true);
        // Every row carries at least one setting, so every row has something to fold.
        expect(def.settings.length).toBeGreaterThan(0);
      }

      // Toggle off, read back from a second store on the same workspace.
      expect((await store.patch("group-chat", { enabled: false })).enabled).toBe(false);
      expect((await new PluginSwitchStore(ws).all())["group-chat"].enabled).toBe(false);

      // A setting is stored, and survives on disk next to the switch.
      await store.patch("caveman", { settings: { level: "ultra" } });
      const raw = JSON.parse(await readFile(pluginSwitchesPath(ws), "utf8")) as Record<string, { enabled: boolean; settings: Record<string, unknown> }>;
      expect(raw["group-chat"].enabled).toBe(false);
      expect(raw.caveman.settings.level).toBe("ultra");

      // Validation is per-row, so a typo cannot ride in on a legal plugin.
      const refusals: string[] = [];
      for (const [patch, expectSubstr] of [
        [() => store.patch("nope", { enabled: false }), "unknown plugin"],
        [() => store.patch("caveman", { enabled: "off" }), "must be a boolean"],
        [() => store.patch("caveman", { settings: { lvl: "ultra" } }), "unknown setting"],
        [() => store.patch("caveman", { settings: { level: "very" } }), "must be one of"],
        [() => store.patch("rea", { settings: { depth: 3 } }), "must be a string"],
        [() => store.patch("create", { settings: { imagesPerRun: 99 } }), "between 1 and 8"],
        [() => store.patch("create", { settings: { imagesPerRun: 0 } }), "between 1 and 8"],
      ] as const) {
        let msg = "";
        try {
          await patch();
        } catch (err) {
          msg = String(err);
        }
        expect(msg).toContain(expectSubstr);
        refusals.push(msg);
      }
      // None of the refused patches reached the file.
      const after = await new PluginSwitchStore(ws).all();
      expect(after.caveman.settings.level).toBe("ultra");
      expect(after.create.settings.imagesPerRun).toBe(1);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("plugin switches: over HTTP the T-H06 arc holds — off, restart, still off, and the gates really close", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-plugins-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }), "utf8");
    const port = 42700 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${port}`;

      const list = (await fetch(`${base}/api/plugins/switches`).then((r) => r.json())) as {
        defs: Array<{ id: string; label: string; settings: Array<{ key: string }> }>;
        state: Record<string, { enabled: boolean; settings: Record<string, unknown> }>;
      };
      // The panel renders from the server's own definition, so it cannot drift.
      expect(list.defs.map((d) => d.id)).toEqual(["create", "rea", "neurons", "caveman", "persona", "group-chat"]);
      expect(list.defs.every((d) => d.settings.length > 0)).toBe(true);
      expect(Object.keys(list.state).length).toBe(6);

      // Every gate is open before we touch anything.
      expect((await fetch(`${base}/api/personas`)).status).toBe(200);
      const groupOpen = await fetch(`${base}/api/group-chat/run`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ participants: [] }),
      });
      const groupOpenBody = (await groupOpen.json()) as { error?: string };
      // Switched on, the refusal is about the request (bad participants), not the switch.
      expect(String(groupOpenBody.error).includes("switched off")).toBe(false);

      // Toggle persona off through the row's own endpoint.
      const offRes = await fetch(`${base}/api/plugins/switches/persona`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
      });
      expect(offRes.status).toBe(200);
      expect(((await offRes.json()) as { state: { enabled: boolean } }).state.enabled).toBe(false);

      // The gate closes: personas now refuse with a message naming the switch.
      const personasOff = await fetch(`${base}/api/personas`);
      expect(personasOff.status).toBe(409);
      expect(((await personasOff.json()) as { error: string }).error).toContain("switched off");
      // And the same for group chat, whose endpoint is otherwise reachable.
      await fetch(`${base}/api/plugins/switches/group-chat`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
      });
      const groupOff = await fetch(`${base}/api/group-chat/run`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
      });
      expect(groupOff.status).toBe(409);
      expect(((await groupOff.json()) as { error: string }).error).toContain("switched off");
      // Create refuses to render while it is off.
      await fetch(`${base}/api/plugins/switches/create`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }),
      });
      const createOff = await fetch(`${base}/api/media/generate`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "a cat" }),
      });
      expect(createOff.status).toBe(409);
      expect(((await createOff.json()) as { error: string }).error).toContain("Create is switched off");

      // A bad setting is refused over the wire too.
      const badSetting = await fetch(`${base}/api/plugins/switches/create`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: { imagesPerRun: 12 } }),
      });
      expect(badSetting.status).toBe(400);

      // Settings under a switch are stored per plugin.
      const cav = await fetch(`${base}/api/plugins/switches/caveman`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: { level: "lite" } }),
      });
      expect(cav.status).toBe(200);

      // The shipped page carries the panel, the switch, and the disclosure control.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="stTab-plugins"');
      expect(page).toContain("loadPluginSwitches");
      expect(page).toContain("Hide settings");

      // ── The restart. Every switch keeps its state. ──
      await stopUi(ui);
      ui = await startUi({ home, ws, port });
      const base2 = `http://127.0.0.1:${port}`;
      const afterRestart = (await fetch(`${base2}/api/plugins/switches`).then((r) => r.json())) as {
        state: Record<string, { enabled: boolean; settings: Record<string, unknown> }>;
      };
      expect(afterRestart.state.persona.enabled).toBe(false);
      expect(afterRestart.state["group-chat"].enabled).toBe(false);
      expect(afterRestart.state.create.enabled).toBe(false);
      expect(afterRestart.state.caveman.settings.level).toBe("lite");
      // The ones we left alone came back on, so this is state and not a global off.
      expect(afterRestart.state.rea.enabled).toBe(true);
      expect(afterRestart.state.neurons.enabled).toBe(true);
      // And the gates are still closed after the restart.
      expect((await fetch(`${base2}/api/personas`)).status).toBe(409);

      // ── Toggle them back on: the gates reopen, and that survives too. ──
      for (const id of ["persona", "group-chat", "create"]) {
        const on = await fetch(`${base2}/api/plugins/switches/${id}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }),
        });
        expect(on.status).toBe(200);
      }
      expect((await fetch(`${base2}/api/personas`)).status).toBe(200);
      await stopUi(ui);
      ui = await startUi({ home, ws, port });
      const final = (await fetch(`http://127.0.0.1:${port}/api/plugins/switches`).then((r) => r.json())) as {
        state: Record<string, { enabled: boolean }>;
      };
      expect(final.state.persona.enabled).toBe(true);
      expect(final.state["group-chat"].enabled).toBe(true);
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess }> {
  const env = { ...process.env, HOME: options.home, XDG_DATA_HOME: path.join(options.home, ".local", "share"), LC4_TEST_MODE: "1" };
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
