import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { SessionStore } from "../../src/agent/session.ts";
import { collectModelReferences, normalizeModelKey, referenceMatches, scanUnusedModels } from "../../src/agent/unused-models.ts";
import { planUninstall } from "../../src/agent/model-uninstall.ts";

/**
 * FR-L10 · Unused-model cleanup.
 *
 * T-L10: "Install a model, never reference it, open Unused models: it is listed
 * with its size, removal reports the same file list FR-D04 would, and a model
 * used by any chat is not listed."
 *
 * The dangerous direction is a false "unused": calling a model garbage while a
 * chat or the config still names it. So the test seeds a folder with two models,
 * names one of them from a real session and the other from the config, leaves a
 * third unreferenced, and asserts the split. The removal half is checked against
 * `planUninstall` directly rather than against a screenshot of the same code.
 */

async function seedModels(dir: string): Promise<void> {
  await mkdir(path.join(dir, "qwen3-8b"), { recursive: true });
  await mkdir(path.join(dir, "z-image-q4"), { recursive: true });
  await mkdir(path.join(dir, "mistral-nemo"), { recursive: true });
  // Distinct sizes so a "size" assertion cannot pass by accident.
  await writeFile(path.join(dir, "qwen3-8b", "qwen3-8b-Q4_K_M.gguf"), Buffer.alloc(2048, 1));
  await writeFile(path.join(dir, "z-image-q4", "z-image-q4.gguf"), Buffer.alloc(1024, 2));
  await writeFile(path.join(dir, "mistral-nemo", "mistral-nemo-instruct-Q5.gguf"), Buffer.alloc(3072, 3));
}

export function register(th: TestHarness): void {
  th.test("unused models: names match generously, so a quant is the same model as its base", async () => {
    expect(normalizeModelKey("qwen3-8b-Q4_K_M.gguf")).toBe("qwen3-8b-q4-k-m");
    // An engine-prefixed id reduces to the model itself, so `ollama/qwen3:8b` in a
    // config still protects `qwen3-8b.gguf` on disk.
    expect(normalizeModelKey("ollama/qwen3:8b")).toBe("qwen3-8b");
    // Exact, embedded, and base-vs-quant all count as a reference.
    expect(referenceMatches("qwen3-8b", "qwen3-8b")).toBe(true);
    expect(referenceMatches("qwen3-8b-q4-k-m", "qwen3-8b")).toBe(true);
    expect(referenceMatches("qwen3:8b", "qwen3-8b")).toBe(true);
    // A different model does not, even when they share a vendor prefix.
    expect(referenceMatches("qwen3-32b", "qwen3-8b")).toBe(false);
    expect(referenceMatches("", "qwen3-8b")).toBe(false);
  });

  th.test("unused models: a referenced model is kept with its reason, an unreferenced one is listed with its size", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "lc4-unused-"));
    try {
      const models = path.join(root, "models");
      const ws = path.join(root, "ws");
      await seedModels(models);
      await mkdir(path.join(ws, ".harness", "sessions"), { recursive: true });

      // A chat that used qwen3-8b, and a config that names mistral-nemo.
      const store = new SessionStore(path.join(ws, ".harness", "sessions"));
      await store.init("chat_one", { title: "Ask qwen" });
      await store.updateMeta("chat_one", { title: "Ask qwen", model: "qwen3:8b", provider: "ollama" });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "mistral-nemo" }), "utf8");

      const references = await collectModelReferences({ workspaceDir: ws });
      // Both surfaces were actually read: the chat's model and the config's.
      expect(references.some((r) => r.kind === "chat" && r.model === "qwen3:8b")).toBe(true);
      expect(references.some((r) => r.kind === "config" && r.model === "mistral-nemo")).toBe(true);

      const scan = await scanUnusedModels({ modelDirs: [models], references });
      expect(scan.unused.map((m) => m.id)).toEqual(["z-image-q4"]);
      // Model ids are the file stems, so the kept list names the weights themselves.
      expect(scan.kept.map((k) => k.id).sort()).toEqual(["mistral-nemo-instruct-Q5", "qwen3-8b-Q4_K_M"]);

      // The listed model carries its real size, read from disk.
      const zimage = scan.unused[0]!;
      expect(zimage.bytes).toBe(1024);
      expect(zimage.files.map((f) => f.name)).toEqual(["z-image-q4.gguf"]);
      expect(zimage.freeBytes).toBe(1024);
      expect(scan.unusedBytes).toBe(1024);

      // And each kept model says *why*, not just that it is kept.
      const qwen = scan.kept.find((k) => k.id === "qwen3-8b-Q4_K_M")!;
      expect(qwen.keptFor.join(" ")).toContain("chat: Ask qwen");
      const mistral = scan.kept.find((k) => k.id === "mistral-nemo-instruct-Q5")!;
      expect(mistral.keptFor.join(" ")).toContain("harness.config.json");

      // The removal plan is FR-D04's, so the bytes on the card are the bytes freed.
      const plan = await planUninstall(models, "z-image-q4");
      expect(plan.deleteBytes).toBe(zimage.freeBytes);
      expect(plan.files.filter((f) => f.delete).map((f) => f.name)).toEqual(["z-image-q4.gguf"]);

      // Removing the chat drops the reference: now qwen is unused too. Nothing is
      // remembered from a previous scan.
      await store.delete("chat_one");
      const afterDelete = await scanUnusedModels({
        modelDirs: [models],
        references: await collectModelReferences({ workspaceDir: ws }),
      });
      expect(afterDelete.unused.map((m) => m.id).sort()).toEqual(["qwen3-8b-Q4_K_M", "z-image-q4"]);
      expect(afterDelete.unusedBytes).toBe(2048 + 1024);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  th.test("unused models: over HTTP the panel's numbers match the folder and the removal frees exactly the plan", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-unused-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    const models = path.join(dir, "models");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await seedModels(models);
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    // The app's config names mistral, so exactly that one must survive.
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "mistral-nemo" }), "utf8");
    const port = 43100 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port, modelsDir: models });
      const base = `http://127.0.0.1:${port}`;

      const scan = (await fetch(`${base}/api/settings/unused-models`).then((r) => r.json())) as {
        ok: boolean;
        unused: Array<{ id: string; bytes: number; freeBytes: number; human: string; freeHuman: string; files: Array<{ name: string; size: number }> }>;
        kept: Array<{ id: string; keptFor: string[] }>;
        unusedBytes: number;
        unusedHuman: string;
        references: number;
        dirs: string[];
      };
      expect(scan.ok).toBe(true);
      expect(scan.dirs).toContain(models);
      // Two of three are unreferenced; the config keeps mistral out of the list.
      expect(scan.unused.map((m) => m.id).sort()).toEqual(["qwen3-8b-Q4_K_M", "z-image-q4"]);
      expect(scan.kept.map((k) => k.id)).toEqual(["mistral-nemo-instruct-Q5"]);
      expect(scan.references).toBeGreaterThan(0);
      const zimage = scan.unused.find((m) => m.id === "z-image-q4")!;
      expect(zimage.bytes).toBe(1024);
      expect(zimage.human).toContain("KB");
      expect(zimage.files[0]!.size).toBe(1024);
      expect(scan.unusedBytes).toBe(1024 + 2048);

      // The removal path is D04's: preview lists the files, apply needs the fingerprint.
      const preview = await fetch(`${base}/api/models/uninstall/preview`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "z-image-q4", dir: models }),
      });
      expect(preview.status).toBe(200);
      const plan = (await preview.json()) as { ok: boolean; files: Array<{ name: string; delete: boolean; human: string }>; fingerprint: string; deleteBytes: number; deleteHuman: string };
      expect(plan.files.map((f) => f.name)).toEqual(["z-image-q4.gguf"]);
      // The panel's "free" figure and the plan's "delete" figure are one number.
      expect(plan.deleteBytes).toBe(zimage.freeBytes);

      // A wrong fingerprint is refused, and the bytes stay on disk.
      const stale = await fetch(`${base}/api/models/uninstall`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "z-image-q4", dir: models, confirm: true, fingerprint: "0".repeat(32) }),
      });
      expect(stale.status).toBe(409);
      expect((await stat(path.join(models, "z-image-q4", "z-image-q4.gguf"))).size).toBe(1024);

      const applied = await fetch(`${base}/api/models/uninstall`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "z-image-q4", dir: models, confirm: true, fingerprint: plan.fingerprint }),
      });
      expect(applied.status).toBe(200);
      const out = (await applied.json()) as { ok: boolean; deleted: string[]; freedBytes: number };
      expect(out.ok).toBe(true);
      expect(out.freedBytes).toBe(1024);
      expect(out.deleted.length).toBe(1);

      // Gone from disk, and gone from the next scan; the kept model is untouched.
      let gone = false;
      try {
        await stat(path.join(models, "z-image-q4", "z-image-q4.gguf"));
      } catch {
        gone = true;
      }
      expect(gone).toBe(true);
      expect((await stat(path.join(models, "mistral-nemo", "mistral-nemo-instruct-Q5.gguf"))).size).toBe(3072);

      const rescanned = (await fetch(`${base}/api/settings/unused-models`).then((r) => r.json())) as {
        unused: Array<{ id: string }>;
        kept: Array<{ id: string }>;
      };
      expect(rescanned.unused.map((m) => m.id)).toEqual(["qwen3-8b-Q4_K_M"]);
      expect(rescanned.kept.map((k) => k.id)).toEqual(["mistral-nemo-instruct-Q5"]);

      // The panel ships in the settings page, with the D04 preview wired to it.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="stUnusedModels"');
      expect(page).toContain("loadUnusedModels");
      expect(page).toContain("/api/models/uninstall/preview");
      expect(page).toContain("/api/settings/unused-models");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number; modelsDir: string }): Promise<{ proc: ChildProcess }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    LC4_MODELS_DIR: options.modelsDir,
  };
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(options.port), "--workspace", options.ws, "--models-dir", options.modelsDir],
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
