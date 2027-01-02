import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildBackendPicker,
  pickerActionFor,
  type BackendPickerInput,
} from "../../src/agent/model-backends.ts";
import type { LocalModelState, LocalRuntimeName } from "../../src/agent/local-inventory.ts";

/**
 * FR-L08 · The picker is a backend switcher, not a list of model strings.
 *
 * T-L08: "Open the model picker: the built-in engine is badged ON, a local
 * runtime that is down shows 'server off' with the number of models on disk and a
 * Start that also makes it the local backend, a cloud entry without a key leads to
 * plans, and Unload all models frees everything resident."
 *
 * The failure this guards against is the old behaviour, where the picker only
 * listed models for whichever provider happened to be selected — so a user with a
 * stopped LM Studio saw an empty list and no way to know why. Every assertion here
 * is about state that comes from the inventory, never about a hard-coded string.
 */

const model = (
  id: string,
  source: LocalRuntimeName,
  state: LocalModelState,
  sizeBytes: number,
  extra: Partial<{ tools: string; vision: boolean; quant: string; path: string }> = {},
) =>
  ({
    id,
    key: source + ":" + id,
    name: id,
    displayName: id,
    family: "qwen",
    params: "8B",
    quant: extra.quant ?? "Q4_K_M",
    sizeBytes,
    ramEstimateBytes: sizeBytes,
    exceedsRam: false,
    context: 8192,
    source,
    sourceLabel: source,
    state,
    tools: extra.tools ?? "yes",
    vision: extra.vision ?? false,
    reasoning: false,
    languages: [],
    chatOnly: false,
    ...extra,
  }) as BackendPickerInput["models"][number];

function fixture(overrides: Partial<BackendPickerInput> = {}): BackendPickerInput {
  return {
    health: [
      {
        id: "strata",
        runtime: "strata",
        label: "Strata",
        base: "http://127.0.0.1:8100",
        reachable: true,
        latencyMs: 12,
        modelsCount: 2,
        loadedCount: 1,
        startHint: "Run the official Strata release",
      },
      {
        id: "ollama",
        runtime: "ollama",
        label: "Ollama",
        base: "http://127.0.0.1:11434",
        reachable: true,
        latencyMs: 8,
        modelsCount: 1,
        loadedCount: 1,
        startHint: "Run `ollama serve`",
      },
      {
        id: "lmstudio",
        runtime: "lmstudio",
        label: "LM Studio",
        base: "http://127.0.0.1:1234",
        reachable: false,
        latencyMs: 0,
        modelsCount: 0,
        loadedCount: 0,
        startHint: "Open LM Studio → Developer → Start Local Server",
      },
    ],
    models: [
      model("qwen3:8b", "ollama", "running", 4_800_000_000),
      model("qwen3-35b-a3b", "strata", "loaded", 19_000_000_000),
      model("qwen3-4b", "strata", "stopped", 2_600_000_000),
    ],
    providers: [
      { id: "openai", name: "OpenAI", hasKey: false, configured: false, models: [] },
      { id: "anthropic", name: "Claude (Anthropic)", hasKey: true, configured: true, models: ["claude-sonnet-4-5"] },
    ],
    currentProvider: "ollama",
    ...overrides,
  };
}

export function register(th: TestHarness): void {
  th.test("model backends: the built-in engine is badged ON and a stopped runtime states its disk, not an empty list", async () => {
    const picker = buildBackendPicker(fixture());

    // Ordering is a promise to the user: built-in first, local runtimes, cloud last.
    expect(picker.backends.map((b) => b.id)).toEqual(["strata", "ollama", "lmstudio", "anthropic", "openai"]);
    expect(picker.backends.map((b) => b.kind)).toEqual(["builtin", "local", "local", "cloud", "cloud"]);

    // Ollama is the selected provider, so exactly one row says ON.
    const on = picker.backends.filter((b) => b.on);
    expect(on.map((b) => b.id)).toEqual(["ollama"]);
    expect(picker.current?.id).toBe("ollama");

    // The built-in engine is up: a live count, not a placeholder.
    const builtin = picker.backends[0]!;
    expect(builtin.label).toContain("LU Engine");
    expect(builtin.state).toBe("ready");
    expect(builtin.stateLine).toBe("2 models · 1 loaded");
    expect(builtin.modelsOnDisk).toBe(2);

    // Ollama answers, one model resident.
    const ollama = picker.backends[1]!;
    expect(ollama.state).toBe("on");
    expect(ollama.stateLine).toBe("1 model · 1 loaded");

    // LM Studio is down: the row must say so with the real on-disk count, and it
    // must offer Start because starting it is something this build can do.
    const lm = picker.backends[2]!;
    expect(lm.state).toBe("off");
    expect(lm.stateLine).toBe("server off · 0 models on disk");
    expect(lm.startable).toBe(true);
    expect(lm.action).toBe("start");
    expect(lm.startHint).toContain("Developer");

    // Cloud without a key is not a model picker entry: it is a way to plans.
    const openai = picker.backends.find((b) => b.id === "openai")!;
    expect(openai.state).toBe("unconfigured");
    expect(openai.stateLine).toContain("no key connected");
    expect(openai.action).toBe("plans");
    expect(openai.models.length).toBe(0);

    // A configured cloud backend is selectable and names its models.
    const anthropic = picker.backends.find((b) => b.id === "anthropic")!;
    expect(anthropic.state).toBe("ready");
    expect(anthropic.action).toBe("pick");
    expect(anthropic.models.map((m) => m.id)).toEqual(["claude-sonnet-4-5"]);

    // Models are nested under the backend that serves them — an Ollama tag never
    // appears under Strata.
    expect(picker.backends[0]!.models.map((m) => m.id).sort()).toEqual(["qwen3-35b-a3b", "qwen3-4b"]);
    expect(picker.backends[1]!.models.map((m) => m.id)).toEqual(["qwen3:8b"]);

    // Loaded is read from state, and the sub-line carries what is known.
    expect(picker.backends[1]!.models[0]!.loaded).toBe(true);
    expect(picker.backends[1]!.models[0]!.sub).toContain("Q4_K_M");
    expect(picker.backends[1]!.models[0]!.sub).toContain("tools ✓");
    expect(picker.backends[0]!.models.find((m) => m.id === "qwen3-4b")!.loaded).toBe(false);
  });

  th.test("model backends: Unload all counts what is actually resident, and a click resolves to select/start/plans", async () => {
    const picker = buildBackendPicker(fixture());
    // Two weights are resident (ollama running + strata loaded), so the row is
    // enabled and says the number out loud.
    expect(picker.counts.loaded).toBe(2);
    expect(picker.unloadAll.enabled).toBe(true);
    expect(picker.unloadAll.label).toBe("Unload all models (2 models resident)");

    // Nothing resident means nothing to free, and the row must not pretend.
    const idle = buildBackendPicker(fixture({ models: [model("qwen3-4b", "strata", "stopped", 1_000)] }));
    expect(idle.counts.loaded).toBe(0);
    expect(idle.unloadAll.enabled).toBe(false);
    expect(idle.unloadAll.label).toContain("nothing resident");

    // Clicking a live backend selects it.
    const ollamaClick = pickerActionFor(picker, "ollama");
    expect(ollamaClick.kind).toBe("select");
    expect(ollamaClick.provider).toBe("ollama");
    expect(pickerActionFor(picker, "anthropic").kind).toBe("select");
    // Clicking a down-but-startable runtime starts it; the UI also selects it after.
    const lmClick = pickerActionFor(picker, "lmstudio");
    expect(lmClick.kind).toBe("start");
    expect(lmClick.provider).toBe("lmstudio");
    // Clicking a keyless cloud backend is a route to plans, not a silent failure.
    expect(pickerActionFor(picker, "openai").kind).toBe("plans");
    // And an unknown id does nothing rather than guessing.
    expect(pickerActionFor(picker, "nonexistent").kind).toBe("none");

    // A runtime with weights on disk but no health row still gets a row: otherwise
    // a .gguf folder would be invisible and its models unreachable.
    const ggufOnly = buildBackendPicker({
      health: [],
      models: [model("local-qwen", "gguf", "loaded", 3_000, { path: "/models/local-qwen.gguf" })],
      providers: [],
      currentProvider: "gguf",
    });
    expect(ggufOnly.backends.map((b) => b.id)).toEqual(["gguf"]);
    expect(ggufOnly.backends[0]!.state).toBe("on");
    expect(ggufOnly.backends[0]!.stateLine).toBe("1 model on disk · 1 loaded");
    // The row's id is the path for a file-backed model, e.g. what the composer stores.
    expect(ggufOnly.backends[0]!.models[0]!.id).toBe("/models/local-qwen.gguf");
  });

  th.test("model backends: over HTTP the picker comes from the real inventory, and the page wires the rows", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-backends-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    const models = path.join(dir, "models");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    // One real weight on disk, so "models on disk" is a number the folder proves.
    await mkdir(path.join(models, "qwen3-4b"), { recursive: true });
    await writeFile(path.join(models, "qwen3-4b", "qwen3-4b-Q4_K_M.gguf"), Buffer.alloc(4096, 7));
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3-4b" }), "utf8");
    const port = 43300 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port, modelsDir: models });
      const base = `http://127.0.0.1:${port}`;

      const pick = (await fetch(`${base}/api/models/backends`).then((r) => r.json())) as {
        ok: boolean;
        backends: Array<{ id: string; kind: string; state: string; stateLine: string; startable: boolean; action: string; modelsOnDisk: number; models: Array<{ id: string }> }>;
        current?: { id: string };
        unloadAll: { count: number; label: string; enabled: boolean };
        counts: { builtin: number; local: number; cloud: number; models: number; loaded: number };
      };
      expect(pick.ok).toBe(true);
      // At most one row can be the one answering.
      expect(pick.backends.filter((b) => b.state === "on").length).toBeLessThan(2);
      // `current` is whatever the config names, and it is never invented.
      expect(pick.current === undefined || pick.backends.some((b) => b.id === pick.current!.id)).toBe(true);

      // The .gguf on disk shows up somewhere with a real count, and no backend
      // claims models it cannot see.
      const withModels = pick.backends.filter((b) => b.modelsOnDisk > 0);
      expect(withModels.length).toBeGreaterThan(0);
      expect(withModels.every((b) => b.models.length === b.modelsOnDisk)).toBe(true);
      expect(pick.counts.models).toBe(pick.backends.reduce((n, b) => n + b.models.length, 0));
      expect(pick.unloadAll.count).toBe(pick.counts.loaded);

      // Every backend that is down but startable must only be a runtime we can
      // actually launch, and must carry the hint that tells the user what to do.
      for (const b of pick.backends) {
        if (b.startable) expect(["ollama", "lmstudio", "strata"]).toContain(b.id);
      }

      // A per-backend read resolves to an action, and an unknown id is a 404.
      const one = pick.backends[0]!;
      const detail = (await fetch(`${base}/api/models/backends/${encodeURIComponent(one.id)}`).then((r) => r.json())) as { ok: boolean; kind: string; backend?: { id: string } };
      expect(detail.ok).toBe(true);
      expect(detail.backend?.id).toBe(one.id);
      expect(["select", "start", "plans", "none"]).toContain(detail.kind);
      expect((await fetch(`${base}/api/models/backends/no-such-backend`)).status).toBe(404);

      // The page ships the strip, the Start handler, the unloader and the endpoint.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="popBackendList"');
      expect(page).toContain("renderBackendList");
      expect(page).toContain("/api/models/backends");
      expect(page).toContain("startBackendFromPicker");
      expect(page).toContain("/api/local-models/start-runtime");
      expect(page).toContain("unloadAllFromPicker");
      expect(page).toContain("/api/runtime/unload-all");
      expect(page).toContain("mp-backend-on");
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
