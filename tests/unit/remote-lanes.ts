import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  LANE_CLAIM_TTL_MS,
  claimNextLaneItem,
  completeLaneItem,
  enqueueLaneItem,
  laneItemsForPhone,
  laneQueuePath,
  loadLaneQueue,
  readCreateSidecar,
  saveLaneQueue,
} from "../../src/agent/remote-lanes.ts";

/**
 * FR-G03 · Phone lanes.
 *
 * T-G03: "Ask for an image from the phone: the job runs on the computer, and the
 * gallery entry keeps the seed and steps the phone did not choose."
 *
 * The bug this replaces was not a missing feature, it was a lie: `/api/rc/send`
 * answered `{queued: true}` and pushed one activity row while nothing was queued
 * and nothing ever ran. So the tests here are about the queue being a queue —
 * exclusive claims, terminal states, a claim that expires instead of wedging —
 * and about the two sentences in the spec that are easy to fake:
 *
 *  - "explicit off-by-default shell/code rights": a phone sending `shell: "true"`
 *    must not get shell;
 *  - "keeps the seed and steps the phone did not choose": the phone's own seed
 *    request is ignored and recorded as ignored, the server's value is what the
 *    engine gets and what the sidecar keeps, and a runner that reports a different
 *    seed is refused.
 */

const REPO = process.cwd();

async function bytes(file: string): Promise<number> {
  const st = await stat(file);
  return st.size;
}

export function register(th: TestHarness): void {
  th.test("phone lanes: a create job keeps the seed and steps the phone did not choose", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-g03-create-"));
    try {
      const item = await enqueueLaneItem(ws, {
        lane: "create",
        prompt: "a lighthouse at dusk, oil painting",
        // The phone tries to own the sampling. It cannot.
        extra: { seed: 7, steps: 1, cfg: 1, width: 64, height: 64, sampler: "euler" },
      });

      expect(item.lane).toBe("create");
      expect(item.status).toBe("queued");
      expect(item.params === undefined ? "missing" : typeof item.params.seed).toBe("number");
      const params = item.params!;
      // Server-chosen, and not the numbers the phone sent.
      expect(params.seed === 7).toBe(false);
      expect(params.steps).toBe(28);
      expect(params.cfg).toBe(4.5);
      expect(params.width).toBe(1024);
      // Every override attempt is named, so the phone can be told it was ignored.
      for (const key of ["params.seed", "params.steps", "params.cfg", "params.width", "params.height", "params.sampler"]) {
        expect((item.ignored ?? []).includes(key)).toBe(true);
      }

      /* The runner produces a file. The requesting phone never chose seed/steps,
         so whatever the gallery keeps had to come from the computer. */
      const claimed = await claimNextLaneItem(ws, "test-runner");
      expect(claimed?.id).toBe(item.id);
      expect(claimed?.status).toBe("claimed");

      const file = path.join(".harness", "media", "phone-1.png");
      await mkdir(path.join(ws, ".harness", "media"), { recursive: true });
      await writeFile(path.join(ws, file), Buffer.alloc(64, 1));

      const done = await completeLaneItem(ws, item.id, {
        file,
        result: "rendered",
        params: { seed: params.seed, steps: params.steps, cfg: params.cfg, width: params.width, height: params.height },
      });
      expect(done.status).toBe("done");
      expect(done.file).toBe(file);

      const sidecar = await readCreateSidecar(ws, file);
      expect(sidecar === null ? "missing" : sidecar.seed).toBe(params.seed);
      expect(sidecar?.steps).toBe(params.steps);
      expect(sidecar?.cfg).toBe(params.cfg);
      expect(sidecar?.lane).toBe("phone-create");
      expect(sidecar?.itemId).toBe(item.id);
      expect(sidecar?.prompt).toBe("a lighthouse at dusk, oil painting");

      // A finished item cannot be finished twice.
      let twice = "";
      try {
        await completeLaneItem(ws, item.id, { result: "again" });
      } catch (error) {
        twice = error instanceof Error ? error.message : String(error);
      }
      expect(twice.includes("already finished")).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("phone lanes: a runner that used a different seed is refused, and nothing is recorded as done", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-g03-lie-"));
    try {
      const item = await enqueueLaneItem(ws, { lane: "create", prompt: "a cat" });
      await claimNextLaneItem(ws, "runner");
      const file = path.join(".harness", "media", "phone-2.png");
      await mkdir(path.join(ws, ".harness", "media"), { recursive: true });
      await writeFile(path.join(ws, file), Buffer.alloc(16, 2));

      let refused = "";
      try {
        await completeLaneItem(ws, item.id, { file, params: { seed: 123456 } });
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error);
      }
      expect(refused.includes("was rendered with seed=")).toBe(true);

      // The claim is intact, so a correct runner can still finish the item; and
      // no sidecar claims a seed that was never used.
      const queue = await loadLaneQueue(ws);
      expect(queue.items[0].status).toBe("claimed");
      expect(await readCreateSidecar(ws, file)).toBe(null);

      await completeLaneItem(ws, item.id, { file, params: { seed: item.params!.seed } });
      expect((await readCreateSidecar(ws, file))?.seed).toBe(item.params!.seed);

      // A create item with no file is refused too: a phone picture has to exist.
      const second = await enqueueLaneItem(ws, { lane: "create", prompt: "a dog" });
      await claimNextLaneItem(ws, "runner");
      let noFile = "";
      try {
        await completeLaneItem(ws, second.id, { result: "done, trust me" });
      } catch (error) {
        noFile = error instanceof Error ? error.message : String(error);
      }
      expect(noFile.includes("must report the file")).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("phone lanes: shell and code rights are off unless the request says true, and claims are exclusive", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-g03-rights-"));
    try {
      // Truthy-but-not-true values grant nothing.
      const sneaky = await enqueueLaneItem(ws, {
        lane: "agent",
        prompt: "rm -rf /tmp/x",
        rights: { shell: "true", code: 1 },
      });
      expect(sneaky.rights.shell).toBe(false);
      expect(sneaky.rights.code).toBe(false);
      expect((sneaky.ignored ?? []).includes("rights.shell")).toBe(true);
      expect((sneaky.ignored ?? []).includes("rights.code")).toBe(true);

      // The literal booleans do.
      const granted = await enqueueLaneItem(ws, {
        lane: "agent",
        prompt: "run the tests",
        rights: { shell: true, code: true },
      });
      expect(granted.rights.shell).toBe(true);
      expect(granted.rights.code).toBe(true);

      // A chat turn carries no rights at all by default.
      const chat = await enqueueLaneItem(ws, { lane: "chat", prompt: "what changed today?" });
      expect(chat.rights).toEqual({ shell: false, code: false });
      expect(chat.ignored).toBe(undefined);

      // Anything that is not a known lane becomes chat rather than a new lane.
      const weird = await enqueueLaneItem(ws, { lane: "nonsense", prompt: "hello" });
      expect(weird.lane).toBe("chat");

      // Exclusive claims: two pollers never get the same id.
      const a = await claimNextLaneItem(ws, "dashboard-1");
      const b = await claimNextLaneItem(ws, "dashboard-2");
      expect(a?.id).toBe(sneaky.id);
      expect(b?.id).toBe(granted.id);
      expect(a?.id === b?.id).toBe(false);

      // An abandoned claim expires instead of wedging the queue forever.
      const queue = await loadLaneQueue(ws);
      const stuck = queue.items.find((i) => i.id === granted.id)!;
      stuck.claimedAt = Date.now() - LANE_CLAIM_TTL_MS - 1_000;
      await saveLaneQueue(ws, queue);
      const reclaimed = await claimNextLaneItem(ws, "dashboard-3");
      expect(reclaimed?.id).toBe(granted.id);

      // Empty and oversized prompts are refused at the door.
      let empty = "";
      try {
        await enqueueLaneItem(ws, { prompt: "   " });
      } catch (error) {
        empty = error instanceof Error ? error.message : String(error);
      }
      expect(empty.includes("Empty prompt")).toBe(true);
      let huge = "";
      try {
        await enqueueLaneItem(ws, { prompt: "x".repeat(4001) });
      } catch (error) {
        huge = error instanceof Error ? error.message : String(error);
      }
      expect(huge.includes("longer than 4000")).toBe(true);

      // The queue is on disk, so a restart of the process is not a reset.
      const again = await loadLaneQueue(ws);
      expect(again.items.length).toBe(4);
      expect(await bytes(laneQueuePath(ws)) > 0).toBe(true);
      const phone = laneItemsForPhone(again);
      expect(phone.length).toBe(4);
      // The phone does not see the desktop's claim bookkeeping.
      expect(Object.keys(phone[0]).includes("claimedBy")).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("phone lanes: a real dashboard queues what the phone sends, and the desktop claims and finishes it", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lc4-g03-http-"));
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-g03-ws-"));
    let child: ChildProcess | undefined;
    try {
      const port = await freePort();
      const spawned = spawnDashboard(port, ws, home);
      child = spawned.child;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${spawned.tail()}`);
      });

      // Pair a phone.
      const started = await call(port, "POST", "/api/rc/start", {});
      const token = String(started.token ?? "");
      expect(token.length > 10).toBe(true);
      const q = `token=${encodeURIComponent(token)}`;

      // No token, no queue: an unauthenticated box is not a queue writer.
      const anon = await fetch(`http://127.0.0.1:${port}/api/rc/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hi" }),
      });
      expect(anon.status).toBe(401);

      // A phone image request with its own sampling numbers.
      const sent = await fetch(`http://127.0.0.1:${port}/api/rc/send?${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lane: "create",
          prompt: "a phone picture of a bridge",
          seed: 424242,
          steps: 2,
          rights: { shell: "yes" },
        }),
      });
      expect(sent.status).toBe(202);
      const queued = (await sent.json()) as { ok: boolean; item: Record<string, unknown> };
      expect(queued.ok).toBe(true);
      expect(queued.item.status).toBe("queued");
      expect((queued.item.params as { seed: number }).seed === 424242).toBe(false);
      expect((queued.item.ignored as string[]).includes("params.seed")).toBe(true);
      expect((queued.item.ignored as string[]).includes("rights.shell")).toBe(true);

      // The phone can read back its own queue over the same token.
      const listed = await call(port, "GET", `/api/rc/lane?${q}`);
      const items = listed.items as Array<Record<string, unknown>>;
      expect(items.length).toBe(1);
      expect(items[0].id).toBe(queued.item.id);

      /* Claiming runs a create item on this machine. There is no MLX engine in a
         test environment, so the honest outcome is a *recorded failure* that says
         why — not a green light and not a hang. */
      const claim = await call(port, "POST", "/api/rc/lane/claim", {});
      const claimed = claim.item as Record<string, unknown>;
      expect(claim.ran).toBe(true);
      expect(claimed.id).toBe(queued.item.id);
      expect(["done", "failed"].includes(String(claimed.status))).toBe(true);
      if (claimed.status === "failed") {
        expect(String(claimed.error)).length > 20;
        expect(String(claimed.error).includes("MLX") || String(claimed.error).includes("engine")).toBe(true);
      }

      // The queue is drained: nothing left to claim.
      const empty = await call(port, "POST", "/api/rc/lane/claim", {});
      expect(empty.item).toBe(null);

      /* A chat item is claimed but not run by the server — the desktop hands it to
         its own session — and completion is what turns it into a result. */
      const chatSend = await fetch(`http://127.0.0.1:${port}/api/rc/send?${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lane: "chat", prompt: "summarise the repo" }),
      });
      const chatQueued = (await chatSend.json()) as { item: Record<string, unknown> };
      const chatClaim = await call(port, "POST", "/api/rc/lane/claim", {});
      expect((chatClaim.item as Record<string, unknown>).id).toBe(chatQueued.item.id);
      expect(chatClaim.ran).toBe(false);

      const finished = await call(port, "POST", "/api/rc/lane/complete", {
        id: chatQueued.item.id,
        result: "12 modules, 0 failing tests",
      });
      expect((finished.item as Record<string, unknown>).status).toBe("done");

      const after = await call(port, "GET", `/api/rc/lane?${q}`);
      const afterItems = after.items as Array<Record<string, unknown>>;
      const chatItem = afterItems.find((i) => i.id === chatQueued.item.id)!;
      expect(chatItem.status).toBe("done");
      expect(chatItem.result === undefined).toBe(false);
    } finally {
      await stopChild(child);
      await new Promise((r) => setTimeout(r, 200));
      await rm(home, { recursive: true, force: true });
      await rm(ws, { recursive: true, force: true });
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
      const res = await fetch(`http://127.0.0.1:${port}/api/rc/status`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`dashboard did not answer on :${port} (${last})`);
}

async function call(
  port: number,
  method: "GET" | "POST",
  route: string,
  body?: Record<string, unknown>,
  expectStatus = 200,
): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (res.status !== expectStatus) {
    throw new Error(`${route} -> HTTP ${res.status} (wanted ${expectStatus}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}
