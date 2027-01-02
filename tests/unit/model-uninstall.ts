import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  applyUninstall,
  formatBytes,
  inventoryModels,
  planUninstall,
} from "../../src/agent/model-uninstall.ts";

/**
 * FR-D04 · Uninstall with a file inventory.
 *
 * T-D04: "Uninstall a model sharing a text encoder with another installed model:
 * the shared encoder stays and the freed size excludes it."
 *
 * That sentence is the whole feature. The easy version of uninstall deletes the
 * model's folder, prints a number, and breaks the model that was still fine — so
 * the first test here checks the *surviving* model, not just the deleted one, and
 * checks that the reported freed size excludes the bytes that stayed. The second
 * and third are the two other ways this goes wrong: a sharded model where one
 * shard is forgotten (so the "uninstall" leaves 40 GB behind and claims a model
 * is gone), and a deletion that runs on a plan the user never saw.
 */

const REPO = process.cwd();

async function bytes(file: string): Promise<number> {
  const st = await stat(file);
  return st.size;
}

async function makeFile(file: string, size: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.alloc(size, 7));
}

export function register(th: TestHarness): void {
  th.test("uninstall: a model sharing a text encoder with another model keeps it, and the freed size excludes it", async () => {
    const models = await mkdtemp(path.join(os.tmpdir(), "lc4-d04-shared-"));
    try {
      const family = path.join(models, "qwen-family");
      // Two models, one shared vision encoder — the exact shape of T-D04.
      await makeFile(path.join(family, "qwen-vl-a.gguf"), 4096);
      await makeFile(path.join(family, "qwen-vl-b.gguf"), 2048);
      await makeFile(path.join(family, "mmproj-model-f16.gguf"), 1024);

      const inventory = await inventoryModels(models);
      expect(inventory.models.map((m) => m.id).includes("qwen-vl-a")).toBe(true);
      expect(inventory.models.map((m) => m.id).includes("qwen-vl-b")).toBe(true);
      // The encoder is not a model of its own, and it is not an orphan either.
      expect(inventory.models.some((m) => m.id.includes("mmproj"))).toBe(false);
      expect(inventory.orphans.length).toBe(0);

      const plan = await planUninstall(models, "qwen-vl-a");
      expect(plan.deleteBytes).toBe(4096);
      expect(plan.keptBytes).toBe(1024);
      const kept = plan.files.filter((f) => !f.delete);
      expect(kept.length).toBe(1);
      expect(kept[0].name).toBe("mmproj-model-f16.gguf");
      expect((kept[0].keptFor ?? []).includes("qwen-vl-b")).toBe(true);
      // It says why, rather than silently keeping a file.
      expect(plan.warnings.some((w) => w.includes("qwen-vl-b"))).toBe(true);

      const result = await applyUninstall(models, "qwen-vl-a", {
        confirm: true,
        fingerprint: plan.fingerprint,
      });
      expect(result.ok).toBe(true);
      expect(result.freedBytes).toBe(4096);
      expect(result.freedBytes).toBe(plan.deleteBytes);

      // The deleted one is gone, the survivor and its encoder are intact.
      let gone = false;
      try {
        await stat(path.join(family, "qwen-vl-a.gguf"));
      } catch {
        gone = true;
      }
      expect(gone).toBe(true);
      expect(await bytes(path.join(family, "qwen-vl-b.gguf"))).toBe(2048);
      expect(await bytes(path.join(family, "mmproj-model-f16.gguf"))).toBe(1024);

      // And the second model is still a complete, uninstallable model afterwards.
      const after = await inventoryModels(models);
      const survivor = after.models.find((m) => m.id === "qwen-vl-b");
      expect(survivor === undefined ? "missing" : survivor.files.length).toBe(1);
      expect(after.models.some((m) => m.id === "qwen-vl-a")).toBe(false);
    } finally {
      await rm(models, { recursive: true, force: true });
    }
  });

  th.test("uninstall: a sharded model deletes every shard, and the last model in a folder takes its encoder with it", async () => {
    const models = await mkdtemp(path.join(os.tmpdir(), "lc4-d04-shards-"));
    try {
      const family = path.join(models, "z-image");
      await makeFile(path.join(family, "z-image-Q4_K_M-00001-of-00003.gguf"), 1000);
      await makeFile(path.join(family, "z-image-Q4_K_M-00002-of-00003.gguf"), 1000);
      await makeFile(path.join(family, "z-image-Q4_K_M-00003-of-00003.gguf"), 1000);
      await makeFile(path.join(family, "text-encoder-f16.gguf"), 500);
      await makeFile(path.join(family, "notes.txt"), 10); // not a model file

      const inventory = await inventoryModels(models);
      // Three shards are one model, named once, and `notes.txt` is not counted.
      expect(inventory.models.length).toBe(1);
      expect(inventory.models[0].id).toBe("z-image-Q4_K_M");
      expect(inventory.models[0].files.length).toBe(3);
      expect(inventory.totalBytes).toBe(3500);

      const plan = await planUninstall(models, "z-image-Q4_K_M");
      expect(plan.deleteBytes).toBe(3500); // shards + encoder, nothing else
      expect(plan.files.filter((f) => f.delete).length).toBe(4);
      expect(plan.warnings.some((w) => w.includes("stay because"))).toBe(false);

      const result = await applyUninstall(models, "z-image-Q4_K_M", {
        confirm: true,
        fingerprint: plan.fingerprint,
      });
      expect(result.ok).toBe(true);
      expect(result.deleted.length).toBe(4);
      expect(result.kept.length).toBe(0);

      // `notes.txt` is not ours to delete.
      expect(await bytes(path.join(family, "notes.txt"))).toBe(10);
      const after = await inventoryModels(models);
      expect(after.models.length).toBe(0);
      expect(after.totalBytes).toBe(0);
    } finally {
      await rm(models, { recursive: true, force: true });
    }
  });

  th.test("uninstall: no confirmation, a stale plan, and a path outside the models dir all refuse", async () => {
    const models = await mkdtemp(path.join(os.tmpdir(), "lc4-d04-refuse-"));
    try {
      await makeFile(path.join(models, "solo.gguf"), 256);
      const plan = await planUninstall(models, "solo");

      const unconfirmed = await applyUninstall(models, "solo", {
        confirm: false,
        fingerprint: plan.fingerprint,
      });
      expect(unconfirmed.ok).toBe(false);
      expect(String(unconfirmed.refused).includes("confirmation")).toBe(true);
      expect(await bytes(path.join(models, "solo.gguf"))).toBe(256);

      // Wrong fingerprint: nothing happens, even with confirm: true.
      const stale = await applyUninstall(models, "solo", {
        confirm: true,
        fingerprint: "0".repeat(32),
      });
      expect(stale.ok).toBe(false);
      expect(String(stale.refused).includes("changed")).toBe(true);
      expect(await bytes(path.join(models, "solo.gguf"))).toBe(256);

      // The plan was made against 256 bytes; the file grew before apply ran.
      await makeFile(path.join(models, "solo.gguf"), 512);
      const raced = await applyUninstall(models, "solo", {
        confirm: true,
        fingerprint: plan.fingerprint,
      });
      expect(raced.ok).toBe(false);
      expect(await bytes(path.join(models, "solo.gguf"))).toBe(512);

      // A plan made now is accepted — the guard is against staleness, not work.
      const fresh = await planUninstall(models, "solo");
      const done = await applyUninstall(models, "solo", { confirm: true, fingerprint: fresh.fingerprint });
      expect(done.ok).toBe(true);
      expect(done.freedBytes).toBe(512);

      // An unknown model is an error, not a silent no-op.
      let threw = "";
      try {
        await planUninstall(models, "not-installed");
      } catch (error) {
        threw = error instanceof Error ? error.message : String(error);
      }
      expect(threw.includes("No installed model")).toBe(true);

      expect(formatBytes(1536)).toBe("1.5 KB");
    } finally {
      await rm(models, { recursive: true, force: true });
    }
  });

  th.test("uninstall: the dashboard lists the inventory, previews a plan, and needs its fingerprint to delete", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lc4-d04-http-"));
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-d04-ws-"));
    let child: ChildProcess | undefined;
    try {
      const family = path.join(home, ".lightcode4", "models", "shared-family");
      await makeFile(path.join(family, "big-a.gguf"), 3000);
      await makeFile(path.join(family, "big-b.gguf"), 1200);
      await makeFile(path.join(family, "mmproj-a.gguf"), 700);
      // A model outside the managed dir must not be reachable from the API.
      const outside = path.join(home, "Downloads");
      await makeFile(path.join(outside, "mine.gguf"), 99);

      const port = await freePort();
      const spawned = spawnDashboard(port, ws, home);
      child = spawned.child;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${spawned.tail()}`);
      });

      const inventory = await call(port, "GET", "/api/models/uninstall/inventory");
      const inv = (inventory.inventories as Array<Record<string, unknown>>)[0] as {
        models: Array<{ id: string; human: string; files: Array<{ name: string }> }>;
        totalBytes: number;
      };
      expect(inv.models.map((m) => m.id).sort().join(",")).toBe("big-a,big-b");
      expect(inv.models.every((m) => m.files.length === 1)).toBe(true);
      expect(inv.totalBytes).toBe(4900);

      const plan = await call(port, "POST", "/api/models/uninstall/preview", { model: "big-a" });
      expect(plan.deleteBytes).toBe(3000);
      expect(plan.keptBytes).toBe(700);
      expect(String((plan.files as Array<Record<string, unknown>>).find((f) => f.delete === true)?.human)).toBe("2.9 KB");

      // Confirmation without the fingerprint is refused, and nothing is deleted.
      const noFp = await call(port, "POST", "/api/models/uninstall", { model: "big-a", confirm: true }, 409);
      expect(noFp.ok).toBe(false);

      const done = await call(port, "POST", "/api/models/uninstall", {
        model: "big-a",
        confirm: true,
        fingerprint: plan.fingerprint,
      });
      expect(done.ok).toBe(true);
      expect(done.freedBytes).toBe(3000);
      expect(await bytes(path.join(family, "big-b.gguf"))).toBe(1200);
      expect(await bytes(path.join(family, "mmproj-a.gguf"))).toBe(700);

      // The API cannot see, let alone delete, a file outside the managed dirs.
      const outsidePlan = await call(port, "POST", "/api/models/uninstall/preview", { model: "mine" }, 404);
      expect(outsidePlan.ok).toBe(false);
      expect(await bytes(path.join(outside, "mine.gguf"))).toBe(99);

      // And once only one model is left, the encoder still belongs to it.
      const after = await call(port, "GET", "/api/models/uninstall/inventory");
      const invAfter = (after.inventories as Array<Record<string, unknown>>)[0] as {
        models: Array<{ id: string }>;
      };
      expect(invAfter.models.map((m) => m.id).join(",")).toBe("big-b");

      /* Deleting the shared encoder on its own would break the model that is
         still installed, so it is refused by name rather than quietly allowed. */
      const shared = await call(
        port,
        "POST",
        "/api/models/uninstall/preview",
        { path: path.join(family, "mmproj-a.gguf") },
        409,
      );
      expect(shared.sharedEncoder).toBe(true);
      expect((shared.usedBy as string[]).join(",")).toBe("big-b");
      expect(await bytes(path.join(family, "mmproj-a.gguf"))).toBe(700);

      /* A `dir` hint is accepted in either form — the dashboard sends the folder
         the ledger is about, which is the model's own, not the inventory root.
         Getting this wrong made the confirm button do nothing at all. */
      const lastPlan = await call(port, "POST", "/api/models/uninstall/preview", {
        model: "big-b",
        dir: String(plan.dir),
      });
      expect(lastPlan.model).toBe("big-b");
      const lastDone = await call(port, "POST", "/api/models/uninstall", {
        model: "big-b",
        dir: String(plan.dir),
        confirm: true,
        fingerprint: lastPlan.fingerprint,
      });
      expect(lastDone.ok).toBe(true);
      // Last model in the folder: its encoder finally goes with it.
      expect(lastDone.freedBytes).toBe(1900);
      expect(await bytes(path.join(family, "mmproj-a.gguf")).catch(() => 0)).toBe(0);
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
      const res = await fetch(`http://127.0.0.1:${port}/api/models/uninstall/inventory`);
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
