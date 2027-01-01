import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  MAX_FIELDS,
  MAX_SURFACES,
  MAX_VALUE_LEN,
  emptySurfaceState,
  loadSurfaceState,
  putSurfaceState,
  sanitizeSnapshot,
  surfaceStateFile,
} from "../../src/agent/surface-state.ts";

/**
 * FR-A03 · Surface state is preserved.
 *
 * T-A03: "In Models set a search filter and scroll; go to Chat, return; filter
 * text and scroll position are unchanged."
 *
 * What is asserted here is the half that can be asserted honestly from Node: the
 * store's semantics (a scroll-only save must not wipe the filter it reported a
 * moment earlier), its bounds, and the real HTTP transport the dashboard uses —
 * including that the state is still there after the server is restarted. The
 * DOM capture/restore itself lives in the dashboard's `switchView`; the served
 * page is asserted to carry it, and the limitation is recorded in the parity
 * note rather than papered over.
 */

const REPO = process.cwd();

async function tempProfile(): Promise<{ home: string; ws: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), "lc4-surface-"));
  const ws = path.join(home, "ws");
  await mkdir(ws, { recursive: true });
  return { home, ws };
}

export function register(th: TestHarness): void {
  th.test("surface state: leaving a view saves scroll, filters and chip, and a later save does not wipe them", async () => {
    const { home } = await tempProfile();
    try {
      expect(await loadSurfaceState(home)).toEqual(emptySurfaceState());

      // Leaving Models after typing a filter and scrolling.
      await putSurfaceState(
        "models",
        { scroll: 640, fields: { globalModelSearch: "qwen2.5-coder", modelSizeFilter: "small" }, chip: "local" },
        home,
      );
      let state = await loadSurfaceState(home);
      expect(state.surfaces.models?.scroll).toBe(640);
      expect(state.surfaces.models?.fields?.globalModelSearch).toBe("qwen2.5-coder");
      expect(state.surfaces.models?.chip).toBe("local");

      // A later save that only knows about scroll must merge, not replace: this is
      // the failure that would make the filter vanish on the second switch.
      await putSurfaceState("models", { scroll: 120 }, home);
      state = await loadSurfaceState(home);
      expect(state.surfaces.models?.scroll).toBe(120);
      expect(state.surfaces.models?.fields?.globalModelSearch).toBe("qwen2.5-coder");

      // One field changes, the others stay.
      await putSurfaceState("models", { fields: { globalModelSearch: "" } }, home);
      state = await loadSurfaceState(home);
      expect(state.surfaces.models?.fields?.globalModelSearch).toBe("");
      expect(state.surfaces.models?.fields?.modelSizeFilter).toBe("small");

      // Surfaces are independent: Chat has its own inputs.
      await putSurfaceState("chat", { fields: { composer: "draft text" } }, home);
      const after = await loadSurfaceState(home);
      expect(after.surfaces.chat?.fields?.composer).toBe("draft text");
      expect(after.surfaces.models?.fields?.globalModelSearch).toBe("");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("surface state: junk is dropped and the file stays bounded", async () => {
    const { home } = await tempProfile();
    try {
      // Ids are constrained: no paths, no traversal, no surprises in a filename.
      let bad: unknown = null;
      await putSurfaceState("../etc/passwd", { scroll: 1 }, home).catch((e) => (bad = e));
      expect(String(bad)).toContain("Invalid surface id");
      let upper: unknown = null;
      await putSurfaceState("Models", { scroll: 1 }, home).catch((e) => (upper = e));
      expect(String(upper)).toContain("Invalid surface id");

      const snapshot = sanitizeSnapshot({
        scroll: -5,
        fields: { ok: "yes", bad: 7, long: "x".repeat(MAX_VALUE_LEN + 50) },
        chip: 12,
      });
      // Negative scroll is meaningless, a non-string value is not a field, and the
      // chip must be a string. What survives is sanitised to the cap.
      expect(snapshot?.scroll).toBe(undefined);
      expect(snapshot?.fields?.ok).toBe("yes");
      expect(Object.keys(snapshot?.fields ?? {}).includes("bad")).toBe(false);
      expect(snapshot?.fields?.long?.length).toBe(MAX_VALUE_LEN);
      expect(snapshot?.chip).toBe(undefined);

      // Field count is capped, and the scroll is clamped to something finite.
      const many: Record<string, string> = {};
      for (let i = 0; i < MAX_FIELDS + 10; i++) many["f" + i] = "v" + i;
      const capped = sanitizeSnapshot({ scroll: 1e12, fields: many });
      expect(Object.keys(capped?.fields ?? {}).length).toBe(MAX_FIELDS);
      expect((capped?.scroll ?? 0) <= 5_000_000).toBe(true);

      // A corrupt file reads as empty rather than throwing.
      await mkdir(path.dirname(surfaceStateFile(home)), { recursive: true });
      await writeFile(surfaceStateFile(home), "{broken", "utf8");
      expect(await loadSurfaceState(home)).toEqual(emptySurfaceState());

      // A file with junk surfaces keeps only the valid ones.
      await writeFile(
        surfaceStateFile(home),
        JSON.stringify({ surfaces: { models: { scroll: 10 }, "../x": { scroll: 1 }, chat: "nope" } }),
        "utf8",
      );
      const repaired = await loadSurfaceState(home);
      expect(Object.keys(repaired.surfaces)).toEqual(["models"]);

      // The store evicts the least-recently-updated surface, not the newest.
      for (let i = 0; i < MAX_SURFACES + 3; i++) {
        await putSurfaceState("s" + i, { scroll: i }, home);
      }
      const bounded = await loadSurfaceState(home);
      expect(Object.keys(bounded.surfaces).length).toBe(MAX_SURFACES);
      expect(bounded.surfaces["s" + (MAX_SURFACES + 2)]?.scroll).toBe(MAX_SURFACES + 2);
      expect(bounded.surfaces.s0).toBe(undefined);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("surface state: the dashboard's own transport saves it and keeps it across a restart", async () => {
    const { home, ws } = await tempProfile();
    let child: ChildProcess | undefined;
    try {
      /* ---- First boot: the flow the UI performs ---- */
      const port = await freePort();
      const first = spawnDashboard(port, ws, home);
      child = first.child;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${first.tail()}`);
      });

      // Nothing saved yet.
      const initial = await fetch(`http://127.0.0.1:${port}/api/surface-state`).then((r) => r.json());
      expect(Object.keys(initial.surfaces).length).toBe(0);

      // The page carries the wiring: capture on leave, restore on arrival.
      const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      expect(html.includes("captureSurface")).toBe(true);
      expect(html.includes("restoreSurface")).toBe(true);
      expect(html.includes("/api/surface-state/")).toBe(true);

      // Models: filter typed, scrolled, then the user leaves.
      await post(port, "/api/surface-state/models", {
        scroll: 900,
        fields: { globalModelSearch: "qwen", modelSizeFilter: "medium" },
        chip: "local",
      });
      // Chat, then back to Models — the scroll-only report that a naive store loses.
      await post(port, "/api/surface-state/chat", { scroll: 42, fields: { "composerDraft": "half a thought" } });
      await post(port, "/api/surface-state/models", { scroll: 900 });

      const read = await fetch(`http://127.0.0.1:${port}/api/surface-state`).then((r) => r.json());
      expect(read.surfaces.models.scroll).toBe(900);
      expect(read.surfaces.models.fields.globalModelSearch).toBe("qwen");
      expect(read.surfaces.models.fields.modelSizeFilter).toBe("medium");
      expect(read.surfaces.models.chip).toBe("local");
      expect(read.surfaces.chat.fields.composerDraft).toBe("half a thought");

      // A bad id over HTTP is a 400 with a reason, not a silently dropped save.
      const badRes = await fetch(`http://127.0.0.1:${port}/api/surface-state/..%2Fescape`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scroll: 1 }),
      });
      expect(badRes.status).toBe(400);

      await stopChild(child);
      child = undefined;

      /* ---- Restart: the state is on disk, not in the process ---- */
      const port2 = await freePort();
      const second = spawnDashboard(port2, ws, home);
      child = second.child;
      await waitForServer(port2).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${second.tail()}`);
      });
      const relaunched = await fetch(`http://127.0.0.1:${port2}/api/surface-state`).then((r) => r.json());
      expect(relaunched.surfaces.models.scroll).toBe(900);
      expect(relaunched.surfaces.models.fields.globalModelSearch).toBe("qwen");

      // And the file itself is readable JSON with the shape the loader expects.
      const raw = JSON.parse(await readFile(surfaceStateFile(home), "utf8"));
      expect(raw.version).toBe(1);
      expect(raw.surfaces.models.fields.modelSizeFilter).toBe("medium");
    } finally {
      await stopChild(child);
      await new Promise((r) => setTimeout(r, 200));
      await rm(home, { recursive: true, force: true });
    }
  });
}

/* ───────────────────────── real dashboard plumbing ───────────────────────── */

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function spawnDashboard(port: number, ws: string, home: string): { child: ChildProcess; tail: () => string } {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
    { cwd: ws, env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderrTail = "";
  child.stdout?.resume();
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2_000);
  });
  return { child, tail: () => stderrTail };
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    setTimeout(() => resolve(), 5_000);
  });
  child.kill("SIGTERM");
  await closed;
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  let last = "no attempt";
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/surface-state`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`dashboard did not answer on :${port} (${last})`);
}

async function post(port: number, route: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
}
