import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { UiPrefsStore, uiPrefsPath } from "../../src/agent/ui-prefs.ts";

/**
 * FR-U02 · Collapsible rail.
 *
 * T-U02: "Collapse the rail, quit and reopen the app: the rail is still
 * collapsed, and expanding it again is one click."
 *
 * The point of the test is the *restart*, so the test restarts the real UI — the
 * preference has to live outside the renderer's memory to survive that. A store
 * test alone would pass with the value held in one process and lost on exit.
 */

export function register(th: TestHarness): void {
  th.test("ui prefs: a rail preference is a closed vocabulary, and it is on disk", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-prefs-"));
    try {
      const store = new UiPrefsStore(ws);
      // Nothing stored yet reads as an empty object, not a crash.
      expect(await store.all()).toEqual({});

      expect(await store.patch({ railCollapsed: true })).toEqual({ railCollapsed: true });
      // A second store on the same workspace sees it: this is a file, not memory.
      expect(await new UiPrefsStore(ws).all()).toEqual({ railCollapsed: true });
      const raw = JSON.parse(await readFile(uiPrefsPath(ws), "utf8")) as Record<string, unknown>;
      expect(raw.railCollapsed).toBe(true);

      expect((await store.patch({ railCollapsed: false })).railCollapsed).toBe(false);

      // Typos and wrong types are refused, and the file is left as it was.
      let typo = "";
      try {
        await store.patch({ railCollapsedd: true });
      } catch (err) {
        typo = String(err);
      }
      expect(typo).toContain("unknown ui preference");
      let wrongType = "";
      try {
        await store.patch({ railCollapsed: "yes" });
      } catch (err) {
        wrongType = String(err);
      }
      expect(wrongType).toContain("must be a boolean");
      let empty = "";
      try {
        await store.patch({});
      } catch (err) {
        empty = String(err);
      }
      expect(empty).toContain("empty");
      expect((await store.all()).railCollapsed).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("ui prefs: over HTTP the T-U02 arc holds — collapse, restart, still collapsed, one click opens it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-prefs-http-"));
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
    const port = 42500 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${port}`;

      // A workspace that has never been touched answers with nothing stored.
      const fresh = (await fetch(`${base}/api/ui-prefs`).then((r) => r.json())) as { prefs: Record<string, unknown> };
      expect(fresh.prefs).toEqual({});

      const collapsed = await fetch(`${base}/api/ui-prefs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ railCollapsed: true }),
      });
      expect(collapsed.status).toBe(200);
      expect(((await collapsed.json()) as { prefs: { railCollapsed: boolean } }).prefs.railCollapsed).toBe(true);

      // The page that ships carries both collapse affordances and the boot read.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="toggleSidebarBtn"');
      expect(page).toContain('id="sbCollapseBottomBtn"');
      expect(page).toContain("/api/ui-prefs");
      expect(page).toContain("applyRailCollapsed");

      // A bad patch is refused, and does not change what is stored.
      const bad = await fetch(`${base}/api/ui-prefs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ railCollapsedd: true }),
      });
      expect(bad.status).toBe(400);
      expect((await bad.json() as { error: string }).error).toContain("unknown ui preference");

      // ── The restart. This is the claim in T-U02. ──
      await stopUi(ui);
      ui = await startUi({ home, ws, port });
      const base2 = `http://127.0.0.1:${port}`;
      const after = (await fetch(`${base2}/api/ui-prefs`).then((r) => r.json())) as { prefs: { railCollapsed?: boolean } };
      expect(after.prefs.railCollapsed).toBe(true);

      // And expanding is a single write — no modal, no confirm.
      const opened = await fetch(`${base2}/api/ui-prefs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ railCollapsed: false }),
      });
      expect(opened.status).toBe(200);
      expect(((await opened.json()) as { prefs: { railCollapsed: boolean } }).prefs.railCollapsed).toBe(false);
      // Survives that restart too, so the pair of states is symmetric.
      await stopUi(ui);
      const third = await startUi({ home, ws, port });
      ui = third;
      const final = (await fetch(`${base2}/api/ui-prefs`).then((r) => r.json())) as { prefs: { railCollapsed?: boolean } };
      expect(final.prefs.railCollapsed).toBe(false);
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
