import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  MediaEngineRegistry,
  createEngineGate,
  defaultDraft,
  detectEngines,
  diagnoseEngine,
  parseNvidiaSmi,
  planGpu,
  planLaunch,
  probeNvidia,
  startEngineRecords,
} from "../../src/agent/media-engine.ts";

/**
 * FR-F17 · Local media engines.
 *
 * T-F17: "Install a separate ComfyUI next to a detected one: the path field
 * applies only on Connect, the engine starts, and a curl to its port without LU's
 * token is refused."
 *
 * Three of those are decisions and are asserted as decisions: the draft path does
 * not move the committed path, a missing GPU falls back to CPU *with the reason
 * stated*, and a split without two cards says which card it is on. The fourth is
 * real — this test starts an actual process that actually serves HTTP, then checks
 * that the port LC4 advertises refuses an unauthenticated request while LC4's own
 * request reaches the engine.
 *
 * The engine here is a stand-in interpreter, set through the configurable
 * `python` field (which is how a venv is pointed at). It is not ComfyUI: nothing
 * here proves ComfyUI's own model graph runs.
 */

/** A stand-in interpreter: answers /system_stats the way ComfyUI does. */
const STUB_ENGINE = `#!/usr/bin/env node
const http = require("node:http");
let port = 8190;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--port") port = Number(argv[i + 1]);
}
http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url.startsWith("/system_stats")) {
      res.end(JSON.stringify({ system: { os: process.platform }, marker: "stub-engine", argv }));
      return;
    }
    res.end(JSON.stringify({ ok: true, path: req.url }));
  })
  .listen(port, "127.0.0.1");
`;

export function register(th: TestHarness): void {
  th.test("media engines: the path field only takes effect on Connect, and a separate install keeps its own ports", async () => {
    const registry = new MediaEngineRegistry({ ...defaultDraft("auto"), path: "/tmp/committed-comfy" });

    // Typing a new path edits the draft and nothing else.
    registry.editDraft({ path: "/tmp/separate-comfy" });
    expect(registry.draftConfig().path).toBe("/tmp/separate-comfy");
    expect(registry.committedConfig().path).toBe("/tmp/committed-comfy");

    // Connect is the commit.
    const committed = registry.commit();
    expect(committed.path).toBe("/tmp/separate-comfy");
    expect(registry.committedConfig().path).toBe("/tmp/separate-comfy");

    // A separate install is its own record with its own port pair, so a detected
    // engine is never reconfigured by installing another one next to it.
    const separate = registry.addInstall({ path: "/tmp/separate-comfy", modelsDir: "/tmp/models" });
    expect(separate.source).toBe("installed");
    expect(separate.path).toBe("/tmp/separate-comfy");
    expect(separate.gatePort).toBe(separate.port + 1);
    const second = registry.addInstall({ path: "/tmp/third-comfy" });
    expect(second.port === separate.port).toBe(false);
    expect(second.gatePort === separate.gatePort).toBe(false);
    expect(registry.records()).toHaveLength(2);

    // Detection is read-only and claims only what is on disk.
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-engines-"));
    try {
      const real = path.join(dir, "ComfyUI");
      const empty = path.join(dir, "not-comfy");
      await mkdir(real, { recursive: true });
      await mkdir(empty, { recursive: true });
      await writeFile(path.join(real, "main.py"), "# comfyui\n", "utf8");
      const found = detectEngines([real, empty]);
      expect(found).toHaveLength(1);
      expect(found[0].path).toBe(real);
      expect(found[0].source).toBe("detected");
      expect(found[0].status).toBe("stopped");

      // Repair advice names the problem and the fix, in order.
      const problems = diagnoseEngine(
        { id: "x", kind: "comfyui", path: empty, python: "python3", port: 1, gatePort: 2, source: "detected", status: "stopped" },
        true,
      );
      expect(problems.map((p) => p.code)).toEqual(["not-comfyui"]);
      expect(problems[0].fix).toContain("main.py");
      const missing = diagnoseEngine(
        { id: "y", kind: "comfyui", path: path.join(dir, "gone"), python: "python3", port: 1, gatePort: 2, source: "detected", status: "stopped" },
        false,
      );
      expect(missing.map((p) => p.code)).toEqual(["path-missing", "python-missing"]);
      const healthy = diagnoseEngine(
        { id: "z", kind: "comfyui", path: real, python: "python3", port: 1, gatePort: 2, source: "detected", status: "stopped" },
        true,
      );
      expect(healthy).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("media engines: GPU choice is a plan — one card per engine, a real two-card split, and CPU with its reason", async () => {
    expect(parseNvidiaSmi("0, NVIDIA GeForce RTX 4090, 24564 MiB\n1, NVIDIA RTX 3090, 24576 MiB\n")).toEqual([
      { index: 0, name: "NVIDIA GeForce RTX 4090", memoryMiB: 24564 },
      { index: 1, name: "NVIDIA RTX 3090", memoryMiB: 24576 },
    ]);
    expect(parseNvidiaSmi("")).toEqual([]);

    const cards = parseNvidiaSmi("0, RTX 4090, 24564 MiB\n1, RTX 3090, 24576 MiB");
    const one = parseNvidiaSmi("0, RTX 4090, 24564 MiB");

    // Nothing found is CPU, and the reason is a sentence a settings row can show.
    const none = planGpu("auto", []);
    expect(none.mode).toBe("cpu");
    expect(String(none.reason)).toContain("nvidia-smi");
    expect(planGpu("cpu", cards).reason).toBe("CPU mode was chosen explicitly");

    // Per engine: one card, pinned.
    const single = planGpu("auto", cards);
    expect(single.mode).toBe("cuda");
    expect(single.devices.map((d) => d.index)).toEqual([0]);

    // Split across two cards is one process per card, each pinned to its own
    // device and its own port — that is what divides the work.
    const split = planGpu("cuda-split", cards);
    expect(split.mode).toBe("cuda-split");
    const launches = planLaunch({ path: "/tmp/comfy", python: "python3", port: 8210, plan: split, modelsDir: "/tmp/models" });
    expect(launches).toHaveLength(2);
    expect(launches[0].argv).toEqual([
      "python3",
      "main.py",
      "--port",
      "8210",
      "--listen",
      "127.0.0.1",
      "--cuda-device",
      "0",
      "--extra-model-paths-config",
      "/tmp/models",
    ]);
    expect(launches[1].argv).toContain("8211");
    expect(launches[1].argv[launches[1].argv.indexOf("--cuda-device") + 1]).toBe("1");
    expect(launches[1].env.CUDA_VISIBLE_DEVICES).toBe("1");

    // Split without two cards is not silently pretended: it says which card it is on.
    const oneCardSplit = planGpu("cuda-split", one);
    expect(oneCardSplit.mode).toBe("cuda");
    expect(String(oneCardSplit.reason)).toContain("split needs two cards");

    // CPU puts --cpu in the argv; cuda does not.
    const cpuLaunch = planLaunch({ path: "/tmp/comfy", python: "python3", port: 8210, plan: planGpu("cpu", cards) });
    expect(cpuLaunch[0].argv).toContain("--cpu");
    const cudaLaunch = planLaunch({ path: "/tmp/comfy", python: "python3", port: 8210, plan: single });
    expect(cudaLaunch[0].argv.includes("--cpu")).toBe(false);
    expect(cudaLaunch[0].argv[cudaLaunch[0].argv.indexOf("--cuda-device") + 1]).toBe("0");

    // The probe treats "no output" as an answer, not as an error.
    expect(await probeNvidia(async () => "")).toEqual([]);
    expect(await probeNvidia(async () => "0, RTX 4070, 12282 MiB")).toHaveLength(1);
  });

  th.test("media engines: over HTTP the T-F17 arc holds — detected next to separate, draft before Connect, running, token-gated", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-engine-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      // A checkout the detector will find, and a separate one to install next to it.
      const detectedDir = path.join(home, ".lightcode4", "ComfyUI");
      const separateDir = path.join(dir, "ComfyUI-separate");
      for (const d of [detectedDir, separateDir, ws]) await mkdir(d, { recursive: true });
      await writeFile(path.join(detectedDir, "main.py"), "# detected checkout\n", "utf8");
      await writeFile(path.join(separateDir, "main.py"), "# separate checkout\n", "utf8");
      const stub = path.join(dir, "python-stub");
      await writeFile(stub, STUB_ENGINE, "utf8");
      await chmod(stub, 0o755);

      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));

      const port = 8800 + Math.floor(Math.random() * 300);
      const uiPort = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port: uiPort });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (route: string, body: unknown) =>
        fetch(`${base}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
          .then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> }));
      const status = () => fetch(`${base}/api/media/engine/status`).then(async (r) => (await r.json()) as Record<string, any>);

      // The detected checkout is visible, and nothing has been started from it.
      const before = await status();
      expect(before.detected.map((e: { path: string }) => e.path)).toContain(detectedDir);
      expect(before.running).toEqual([]);
      expect(before.committed.path).toBe(separateDir === before.committed.path ? "" : before.committed.path);

      // Typing the separate path is a draft change: the committed path does not move.
      const drafted = await post("/api/media/engine/draft", { path: separateDir });
      expect(drafted.status).toBe(200);
      expect(drafted.body.draft.path).toBe(separateDir);
      expect(drafted.body.committed.path === separateDir).toBe(false);
      expect(drafted.body.pendingChanges).toBe(true);
      const afterDraft = await status();
      expect(afterDraft.committed.path === separateDir).toBe(false);

      // Connect commits and starts. The standalone interpreter is configured the
      // way a venv would be, so the engine that starts is a real serving process.
      const connected = await post("/api/media/engine/connect", { path: separateDir, python: stub, port });
      expect(connected.status).toBe(200);
      expect(connected.body.ok).toBe(true);
      expect(connected.body.committed.path).toBe(separateDir);
      const engine = connected.body.engines[0];
      expect(engine.status).toBe("running");
      expect(engine.url).toBe(`http://127.0.0.1:${port + 1}`);
      expect(engine.gatePort === engine.port).toBe(false);

      // The curl in T-F17, against the port LC4 advertises.
      const refused = await fetch(`${engine.url}/system_stats`);
      expect(refused.status).toBe(403);
      expect(String(((await refused.json()) as { error?: string }).error)).toContain("answers only to LightCode4");
      const allowed = await fetch(`${engine.url}/system_stats`, { headers: { "x-lightcode4-token": engine.token } });
      expect(allowed.status).toBe(200);
      expect(((await allowed.json()) as { marker?: string }).marker).toBe("stub-engine");

      // It is running as far as status is concerned, and it is a separate record —
      // the detected engine was not turned into it.
      const running = await status();
      expect(running.running).toHaveLength(1);
      expect(running.running[0].url).toBe(engine.url);
      expect(running.detected.map((e: { status: string }) => e.status)).toEqual(["stopped"]);

      // Stop really stops: the gate is gone.
      const stopped = await post("/api/media/engine/stop", { id: engine.id });
      expect(stopped.status).toBe(200);
      await new Promise((r) => setTimeout(r, 200));
      const dead = await fetch(`${engine.url}/system_stats`).catch(() => null);
      expect(dead === null || dead.status !== 200).toBe(true);
      expect((await status()).running).toEqual([]);

      // Diagnose names what is wrong with a path that is not a checkout.
      const notComfy = await post("/api/media/engine/diagnose", { path: ws, python: stub });
      expect(notComfy.status).toBe(200);
      expect(notComfy.body.problems.map((p: { code: string }) => p.code)).toContain("not-comfyui");
      expect(notComfy.body.healthy).toBe(false);

      // The panel is in what the server serves. (String-level: this test does not
      // drive the browser, so it does not claim to have seen the panel.)
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openMediaEngineModal");
      expect(page).toContain("libMediaEngineBtn");
      expect(page).toContain("/api/media/engine/connect");
      expect(page).toContain("cuda-split");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("media engines: a start really serves, and the port LC4 advertises refuses anyone without its token", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-engine-run-"));
    const stub = path.join(dir, "python-stub");
    await writeFile(stub, STUB_ENGINE, "utf8");
    await chmod(stub, 0o755);
    const port = 8400 + Math.floor(Math.random() * 400);
    try {
      const record = {
        id: "install-1",
        kind: "comfyui" as const,
        path: dir,
        python: stub,
        port,
        gatePort: port + 1,
        source: "installed" as const,
        status: "stopped" as const,
      };
      const launches = planLaunch({ path: dir, python: stub, port, plan: planGpu("cpu", []) });
      const started = await startEngineRecords(launches, [record], { timeoutMs: 15_000 });
      const engine = started[0];
      try {
        expect(engine.record.status).toBe("running");
        expect(typeof engine.record.pid).toBe("number");
        // The advertised URL is the gate, not the engine's own port.
        expect(engine.record.url).toBe(`http://127.0.0.1:${port + 1}`);
        expect(engine.record.gatePort === engine.record.port).toBe(false);
        expect(String(engine.record.token).length).toBeGreaterThan(16);

        // Without the token: refused, and it says why. This is the curl in T-F17.
        const refused = await fetch(`${engine.record.url}/system_stats`);
        expect(refused.status).toBe(403);
        const body = (await refused.json()) as { error?: string };
        expect(String(body.error)).toContain("answers only to LightCode4");

        // With the token: through the gate, to the engine, real bytes back.
        const allowed = await fetch(`${engine.record.url}/system_stats`, {
          headers: { "x-lightcode4-token": String(engine.record.token) },
        });
        expect(allowed.status).toBe(200);
        const passed = (await allowed.json()) as { marker?: string; argv?: string[] };
        expect(passed.marker).toBe("stub-engine");
        // The argv the engine was really given carries CPU mode, because this
        // machine reports no CUDA device.
        expect(passed.argv).toContain("--cpu");
      } finally {
        for (const p of engine.processes) p.kill("SIGTERM");
        for (const g of engine.gates) g.close();
      }

      // An engine that cannot start is reported failed with its own output, not as
      // a running engine holding a dead URL.
      const broken = planLaunch({ path: dir, python: path.join(dir, "no-such-python"), port: port + 4, plan: planGpu("cpu", []) });
      const failedStart = await startEngineRecords(
        broken,
        [{ ...record, id: "bad", port: port + 4, gatePort: port + 5 }],
        { timeoutMs: 4000 },
      );
      expect(failedStart[0].record.status).toBe("failed");
      expect(String(failedStart[0].record.reason)).toContain("exited with code");
      expect(failedStart[0].record.url).toBe(undefined);

      // The gate is a listener in its own right: without an engine behind it, it
      // answers 502 for a tokened request instead of hanging or pretending.
      const gate = createEngineGate({ token: "t0ken", upstreamPort: 1 });
      await new Promise<void>((r) => gate.listen(0, "127.0.0.1", r));
      const addr = gate.address();
      const gatePort = typeof addr === "object" && addr ? addr.port : 0;
      try {
        const noToken = await fetch(`http://127.0.0.1:${gatePort}/prompt`);
        expect(noToken.status).toBe(403);
        const withQueryToken = await fetch(`http://127.0.0.1:${gatePort}/prompt?token=t0ken`);
        expect(withQueryToken.status).toBe(502);
        const wrongToken = await fetch(`http://127.0.0.1:${gatePort}/prompt`, {
          headers: { "x-lightcode4-token": "not-the-token" },
        });
        expect(wrongToken.status).toBe(403);
      } finally {
        gate.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess; port: number }> {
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
    try {
      const r = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`);
      if (r.ok) break;
    } catch {}
    if (Date.now() - start > 25000) {
      proc.kill("SIGKILL");
      throw new Error(`UI never became ready: ${log.slice(-600)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  await new Promise<void>((resolve) => {
    ui.proc.on("exit", () => resolve());
    ui.proc.kill("SIGTERM");
    setTimeout(() => {
      ui.proc.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}
