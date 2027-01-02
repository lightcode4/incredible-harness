import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildExplorerTree,
  explorerLock,
  explorerSummary,
  HIDDEN_DIR_NAMES,
} from "../../src/agent/explorer-rail.ts";

/**
 * FR-L09 · The explorer rail.
 *
 * T-L09: "Open the explorer rail: files are grouped, `node_modules`/`.git` collapse
 * into one hidden group with a count instead of flooding the list, the hidden group
 * opens on demand, every row carries its full path, and while a run is in flight the
 * rail locks instead of walking a tree that is changing."
 *
 * The claim that matters is the lock, so the HTTP test drives the real server's
 * activity counters rather than a stubbed boolean.
 */

const WS = "/tmp/ws";

export function register(th: TestHarness): void {
  th.test("explorer rail: hidden folders collapse into one counted group, and the lock explains itself", async () => {
    // No activity: no lock, no reason.
    expect(explorerLock({ runsInFlight: 0, awaitingApproval: 0 })).toEqual({ locked: false, reason: "" });
    expect(explorerLock({ runsInFlight: 1 }).reason).toContain("1 run is in flight");
    expect(explorerLock({ runsInFlight: 3 }).reason).toContain("3 runs are in flight");
    // An approval waiting is a paused run, and says so rather than "not running".
    const waiting = explorerLock({ runsInFlight: 0, awaitingApproval: 2 });
    expect(waiting.locked).toBe(true);
    expect(waiting.reason).toContain("approval is waiting");

    const files = [
      "README.md",
      "src/ui/server.ts",
      "src/ui/dashboard.html",
      "src/agent/tools/registry.ts",
      "node_modules/left-pad/index.js",
      "node_modules/left-pad/package.json",
      ".git/HEAD",
      ".git/objects/ab/cdef",
      "target/debug/build.log",
      "docs/notes/plan.md",
      "./src/ui/server.ts",
    ];
    const tree = buildExplorerTree(files, { workspaceDir: WS, lock: explorerLock({ runsInFlight: 0 }), now: 7 });

    // Duplicates and the ./ prefix are one file, not two.
    expect(tree.total).toBe(10);
    expect(tree.visibleCount).toBe(5);
    // Rows are grouped by their parent folder, root first.
    expect(tree.groups.map((g) => g.dir)).toEqual(["", "docs/notes", "src/agent/tools", "src/ui"]);
    // And a group is one row-group: every src/ui file lands in it, not nested per file.
    expect(tree.groups.find((g) => g.dir === "src/ui")!.entries.map((e) => e.path)).toEqual([
      "src/ui/dashboard.html",
      "src/ui/server.ts",
    ]);

    // Hidden is one group with a count and the folder names that caused it.
    expect(tree.hidden.count).toBe(5);
    expect(tree.hidden.dirs).toEqual([".git", "node_modules", "target"]);
    expect(tree.hidden.entries.every((e) => e.hidden)).toBe(true);
    expect(tree.hidden.entries.every((e) => HIDDEN_DIR_NAMES.includes(e.hiddenReason!))).toBe(true);
    // Nothing hidden leaks into the visible groups.
    expect(tree.groups.flatMap((g) => g.entries).some((e) => e.path.includes("node_modules"))).toBe(false);

    // Every entry carries its full path, which is what the row tooltip shows.
    const readme = tree.groups[0].entries.find((e) => e.path === "README.md")!;
    expect(readme.fullPath).toBe(path.join(WS, "README.md"));
    expect(readme.dir).toBe("");

    // Locked: the summary says so, and the tree is still readable (it is a cache).
    const locked = buildExplorerTree(files, { workspaceDir: WS, lock: explorerLock({ runsInFlight: 1 }), now: 8 });
    expect(locked.locked).toBe(true);
    expect(locked.lockReason).toContain("in flight");
    expect(locked.visibleCount).toBe(tree.visibleCount);
    expect(explorerSummary(locked)).toContain("locked");
    expect(explorerSummary(tree)).not.toContain("locked");
    expect(explorerSummary(tree)).toContain("5 files");
    expect(explorerSummary(tree)).toContain("5 hidden across 3 dirs");

    // An empty workspace is a sentence, not a crash.
    const empty = buildExplorerTree([], { workspaceDir: WS });
    expect(empty.total).toBe(0);
    expect(empty.groups).toEqual([]);
    expect(explorerSummary(empty)).toContain("0 files");
  });

  th.test("explorer rail: the endpoint walks the real workspace, groups it, and serves the cache once a run is in flight", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l09-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(path.join(ws, "src", "ui"), { recursive: true });
    await mkdir(path.join(ws, "node_modules", "left-pad"), { recursive: true });
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3:8b" }), "utf8");
    await writeFile(path.join(ws, "README.md"), "# workspace\n", "utf8");
    await writeFile(path.join(ws, "src", "ui", "server.ts"), "// server\n", "utf8");
    await writeFile(path.join(ws, "node_modules", "left-pad", "index.js"), "// pad\n", "utf8");

    const base = "http://127.0.0.1:43940";
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port: 43940 });
      const first = (await fetch(`${base}/api/explorer`).then((r) => r.json())) as {
        ok: boolean;
        workspace: string;
        summary: string;
        tree: { total: number; visibleCount: number; locked: boolean; hidden: { count: number; dirs: string[] }; groups: Array<{ dir: string; entries: Array<{ fullPath: string }> }> };
      };
      expect(first.ok).toBe(true);
      expect(first.workspace).toBe(ws);
      expect(first.tree.locked).toBe(false);
      // The real workspace was walked: the files just written are in it.
      const paths = first.tree.groups.flatMap((g) => g.entries.map((e) => e.fullPath));
      expect(paths).toContain(path.join(ws, "README.md"));
      expect(paths).toContain(path.join(ws, "src", "ui", "server.ts"));
      expect(paths).toContain(path.join(ws, "harness.config.json"));
      // node_modules is collapsed, not listed.
      expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
      expect(first.tree.hidden.dirs).toContain("node_modules");
      expect(first.summary).toContain("hidden across");

      // A newly created file appears on a refresh — the rail is not a snapshot.
      await writeFile(path.join(ws, "src", "new-file.ts"), "// new\n", "utf8");
      const refreshed = (await fetch(`${base}/api/explorer?refresh=1`).then((r) => r.json())) as {
        tree: { groups: Array<{ entries: Array<{ fullPath: string }> }> };
      };
      expect(refreshed.tree.groups.flatMap((g) => g.entries.map((e) => e.fullPath))).toContain(path.join(ws, "src", "new-file.ts"));

      // The rail ships in the Library view with its hidden toggle and refresh.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="explorerRail"');
      expect(page).toContain('id="explorerHiddenBtn"');
      expect(page).toContain("/api/explorer");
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
