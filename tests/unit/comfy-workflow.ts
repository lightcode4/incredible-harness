import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  bindToModel,
  importWorkflow,
  importWorkflowFile,
  mapParams,
  packForNode,
  readInventory,
  runWorkflow,
  validateWorkflow,
} from "../../src/agent/comfy-workflow.ts";

/**
 * FR-F13 · Workflows.
 *
 * T-F13: "Import a workflow using a node pack that is missing: validation shows
 * red with the pack named and an install hint; after installing the pack it turns
 * green and runs."
 *
 * So the test walks that exact arc: import → red (pack named, hint present) →
 * the engine now reports the class → green → run. Running is asserted against the
 * real protocol: `POST /prompt` must carry the API graph and a client id, the run
 * only counts when `/history` names output files, and a 200 from `/prompt` alone
 * is not a result.
 */

const API_WORKFLOW = {
  // An unattached style encoder, listed first. It exists so the mapping cannot be
  // satisfied by "the other encoder": only the sampler's links say which one is
  // negative.
  "2": { class_type: "CLIPTextEncode", inputs: { text: "cinematic, film grain", clip: ["4", 0] } },
  "3": {
    class_type: "KSampler",
    inputs: {
      seed: 12345,
      steps: 24,
      cfg: 6.5,
      sampler_name: "euler",
      scheduler: "normal",
      denoise: 1,
      model: ["4", 0],
      positive: ["6", 0],
      negative: ["7", 0],
      latent_image: ["5", 0],
    },
  },
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "a lighthouse at dusk", clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry, low quality", clip: ["4", 1] } },
  "8": { class_type: "LoraLoader", inputs: { lora_name: "paint-v2.safetensors", strength_model: 0.8, model: ["4", 0], clip: ["4", 1] } },
  "10": { class_type: "IPAdapterApply", inputs: { model: ["8", 0], image: ["11", 0] } },
  "11": { class_type: "LoadImage", inputs: { image: "reference.png" } },
  "12": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["3", 0] } },
};

/** `/object_info` as the engine really shapes it: enums live in required[field][0]. */
function objectInfo(classes: string[], checkpoints: string[], loras: string[]) {
  const info: Record<string, unknown> = {};
  for (const c of classes) info[c] = { input: { required: {} } };
  if (classes.includes("CheckpointLoaderSimple")) {
    info.CheckpointLoaderSimple = { input: { required: { ckpt_name: [checkpoints] } } };
  }
  if (classes.includes("LoraLoader")) {
    info.LoraLoader = { input: { required: { lora_name: [loras], strength_model: ["FLOAT"] } } };
  }
  return info;
}

function coreClasses(extra: string[] = []): string[] {
  return ["KSampler", "CheckpointLoaderSimple", "EmptyLatentImage", "CLIPTextEncode", "LoraLoader", "LoadImage", "SaveImage", ...extra];
}

async function engineFixture(handlers: {
  objectInfo: () => unknown;
  onPrompt?: (body: unknown) => void;
  history?: (promptId: string) => unknown;
}): Promise<{ server: Server; base: string; prompts: unknown[]; clientIds: string[] }> {
  const prompts: unknown[] = [];
  const clientIds: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/object_info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(handlers.objectInfo()));
      return;
    }
    if (url.pathname === "/prompt" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { prompt?: unknown; client_id?: string };
        prompts.push(body.prompt);
        clientIds.push(String(body.client_id ?? ""));
        handlers.onPrompt?.(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "p_1", number: 1 }));
      });
      return;
    }
    if (url.pathname.startsWith("/history/")) {
      const id = url.pathname.slice("/history/".length);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(handlers.history ? handlers.history(id) : {}));
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, base: `http://127.0.0.1:${port}`, prompts, clientIds };
}

export function register(th: TestHarness): void {
  th.test("workflows: an import maps its own parameters, following the sampler's links rather than guessing", async () => {
    const wf = importWorkflow(API_WORKFLOW);
    expect(wf.format).toBe("api");
    expect(wf.nodeTypes).toContain("KSampler");
    const field = (name: string) => wf.params.find((p) => p.field === name);
    expect(field("prompt")?.value).toBe("a lighthouse at dusk");
    expect(field("prompt")?.nodeId).toBe("6");
    // The negative encoder is the one the sampler's `negative` link points at.
    expect(field("negativePrompt")?.value).toBe("blurry, low quality");
    expect(field("negativePrompt")?.nodeId).toBe("7");
    expect(field("seed")?.value).toBe(12345);
    expect(field("steps")?.value).toBe(24);
    expect(field("cfg")?.value).toBe(6.5);
    expect(field("width")?.value).toBe(1024);
    expect(field("checkpoint")?.value).toBe("sdxl_base.safetensors");
    expect(field("lora")?.value).toBe("paint-v2.safetensors");
    expect(field("image")?.value).toBe("reference.png");
    // Every value carries the node it came from, so the mapping is auditable.
    for (const p of wf.params) expect(typeof p.nodeId).toBe("string");

    // A UI export of the same graph resolves its links into the same fields.
    const ui = {
      nodes: [
        { id: 3, type: "KSampler", inputs: [{ name: "positive", link: 1 }, { name: "negative", link: 2 }], widgets_values: [999, "randomize", 30, 7.5, "dpmpp_2m", "karras"] },
        { id: 4, type: "CheckpointLoaderSimple", widgets_values: ["flux-dev.safetensors"] },
        { id: 6, type: "CLIPTextEncode", widgets_values: ["a copper kettle"] },
        { id: 7, type: "CLIPTextEncode", widgets_values: ["watermark"] },
      ],
      links: [
        [1, 6, 0, 3, 0, "CONDITIONING"],
        [2, 7, 0, 3, 1, "CONDITIONING"],
      ],
    };
    const fromUi = importWorkflow(ui);
    expect(fromUi.format).toBe("ui");
    const uiField = (name: string) => fromUi.params.find((p) => p.field === name);
    expect(uiField("prompt")?.value).toBe("a copper kettle");
    expect(uiField("negativePrompt")?.value).toBe("watermark");
    expect(uiField("seed")?.value).toBe(999);
    expect(uiField("steps")?.value).toBe(30); // index 2: index 1 is control_after_generate
    expect(uiField("checkpoint")?.value).toBe("flux-dev.safetensors");

    // A graph with no sampler contributes no seed — nothing is invented.
    const bare = importWorkflow({ "1": { class_type: "CLIPTextEncode", inputs: { text: "only text" } } });
    expect(bare.params.find((p) => p.field === "seed")).toBe(undefined);
    expect(bare.params.map((p) => p.field)).toEqual(["prompt"]);

    // A file that is not a workflow says so, with the file name.
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-wf-"));
    try {
      const bad = path.join(dir, "not-a-workflow.json");
      await writeFile(bad, JSON.stringify({ hello: "world" }), "utf8");
      let error = "";
      await importWorkflowFile(bad).catch((e) => (error = String(e)));
      expect(error).toContain("not-a-workflow.json");
      expect(error).toContain("expected an API node map");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("workflows: a missing node pack shows red naming the pack, and turns green once the engine has it", async () => {
    const wf = importWorkflow(API_WORKFLOW);
    // The engine has everything except IPAdapterApply.
    const red = validateWorkflow(wf, readInventory(objectInfo(coreClasses(), ["sdxl_base.safetensors"], ["paint-v2.safetensors"])));
    expect(red.light).toBe("red");
    expect(red.missingNodes).toEqual(["IPAdapterApply"]);
    const nodeIssue = red.issues.find((i) => i.kind === "node")!;
    expect(nodeIssue.subject).toBe("IPAdapterApply");
    expect(nodeIssue.pack).toBe("ComfyUI_IPAdapter_plus");
    expect(nodeIssue.hint).toContain("ComfyUI_IPAdapter_plus");
    expect(nodeIssue.hint).toContain("custom_nodes");
    // The pack lookup is a stated table, and an unknown node says so rather than
    // naming a repo that may not exist.
    expect(packForNode("SomebodysCustomNode").pack).toBe(undefined);
    expect(packForNode("SomebodysCustomNode").hint).toContain("no known pack");

    // Same workflow, engine now reports the class: green, and it runs.
    const green = validateWorkflow(wf, readInventory(objectInfo(coreClasses(["IPAdapterApply"]), ["sdxl_base.safetensors"], ["paint-v2.safetensors"])));
    expect(green.light).toBe("green");
    expect(green.issues).toEqual([]);
    expect(green.missingNodes).toEqual([]);

    // A model that is not installed is red too, and named — the traffic light is
    // about this engine, not about the workflow in the abstract.
    const noCkpt = validateWorkflow(wf, readInventory(objectInfo(coreClasses(["IPAdapterApply"]), ["something-else.safetensors"], ["paint-v2.safetensors"])));
    expect(noCkpt.light).toBe("red");
    expect(noCkpt.missingModels).toEqual([{ name: "sdxl_base.safetensors", nodeId: "4", kind: "checkpoint" }]);
    expect(noCkpt.issues.find((i) => i.kind === "model")!.hint).toContain("models/checkpoints");

    const noLora = validateWorkflow(wf, readInventory(objectInfo(coreClasses(["IPAdapterApply"]), ["sdxl_base.safetensors"], [])));
    expect(noLora.missingModels[0]).toEqual({ name: "paint-v2.safetensors", nodeId: "8", kind: "lora" });

    // Amber, not red: a graph without a sampler can still be post-processing.
    const poster = importWorkflow({ "1": { class_type: "LoadImage", inputs: { image: "x.png" } } });
    const amber = validateWorkflow(poster, readInventory(objectInfo(["LoadImage"], [], [])));
    expect(amber.light).toBe("amber");
    expect(amber.issues[0].level).toBe("warning");

    // Assignment to a model keeps the mapping and the workflow together.
    const bound = bindToModel(wf, "flux-dev");
    expect(bound.model).toBe("flux-dev");
    expect(bound.params.length).toBe(wf.params.length);
    // And the mapping function is the one used on import, not a second copy.
    expect(mapParams(wf.api).length).toBe(wf.params.length);
  });

  th.test("workflows: running posts the graph and waits for history to name the files", async () => {
    const wf = importWorkflow(API_WORKFLOW);
    let calls = 0;
    const fx = await engineFixture({
      objectInfo: () => objectInfo(coreClasses(["IPAdapterApply"]), ["sdxl_base.safetensors"], ["paint-v2.safetensors"]),
      history: () => {
        calls += 1;
        // First poll: the engine has no entry yet, so nothing has finished. The
        // POST's 200 is not a result. Second: done, with a file.
        if (calls === 1) return {};
        return { p_1: { status: { status_str: "success" }, outputs: { "12": { images: [{ filename: "out_0001.png", subfolder: "", type: "output" }] } } } };
      },
    });
    try {
      const run = await runWorkflow({ base: fx.base, workflow: wf, clientId: "client-abc", pollMs: 5 });
      // A 200 from /prompt was not accepted as a result: the first history entry
      // said success with no files, and the run kept polling.
      expect(run.ok).toBe(true);
      expect(run.promptId).toBe("p_1");
      expect(run.images).toEqual([{ filename: "out_0001.png", subfolder: "", type: "output" }]);
      expect(calls).toBe(2);
      // The body carried the API graph itself and a client id.
      expect(fx.clientIds).toEqual(["client-abc"]);
      const posted = fx.prompts[0] as Record<string, Record<string, unknown>>;
      expect(posted["3"].class_type).toBe("KSampler");
      expect(posted["6"].inputs.text).toBe("a lighthouse at dusk");

      // The engine says success but never names a file: a failure with the real
      // reason, not a green result with nothing in it.
      const hollow = await engineFixture({
        objectInfo: () => objectInfo(coreClasses(["IPAdapterApply"]), ["sdxl_base.safetensors"], ["paint-v2.safetensors"]),
        history: () => ({ p_1: { status: { status_str: "success" }, outputs: {} } }),
      });
      try {
        const never = await runWorkflow({ base: hollow.base, workflow: wf, clientId: "c", pollMs: 5, timeoutMs: 60 });
        expect(never.ok).toBe(false);
        expect(String(never.error)).toContain("named no output images");
      } finally {
        hollow.server.close();
      }

      // An engine-side error is reported as an error, not as a slow run.
      const errored = await engineFixture({
        objectInfo: () => objectInfo(coreClasses(["IPAdapterApply"]), ["sdxl_base.safetensors"], ["paint-v2.safetensors"]),
        history: () => ({ p_1: { status: { status_str: "error" }, outputs: {} } }),
      });
      try {
        const bad = await runWorkflow({ base: errored.base, workflow: wf, clientId: "c", pollMs: 5, timeoutMs: 2000 });
        expect(bad.ok).toBe(false);
        expect(String(bad.error)).toContain("reported an error");
      } finally {
        errored.server.close();
      }

      // Nothing listening: the message says which base it could not reach.
      const dead = await runWorkflow({ base: "http://127.0.0.1:1", workflow: wf, clientId: "c", pollMs: 5, timeoutMs: 200 });
      expect(dead.ok).toBe(false);
      expect(String(dead.error)).toContain("cannot reach");
    } finally {
      fx.server.close();
    }
  });

  th.test("workflows: over HTTP the whole arc holds — import, red naming the pack, install, green, run, files delivered", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-comfy-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    // The engine's class list is mutable: installing the pack means the engine
    // now reports the class, which is the only thing that can turn the light.
    let hasPack = false;
    let historyCalls = 0;
    const fixture = await engineFixture({
      objectInfo: () => objectInfo(coreClasses(hasPack ? ["IPAdapterApply"] : []), ["sdxl_base.safetensors"], ["paint-v2.safetensors"]),
      history: () => {
        historyCalls += 1;
        if (historyCalls === 1) return {};
        return { p_1: { status: { status_str: "success" }, outputs: { "12": { images: [{ filename: "out_0001.png", subfolder: "", type: "output" }] } } } };
      },
    });
    try {
      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await mkdir(ws, { recursive: true });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));
      const wfPath = path.join(ws, "workflow_api.json");
      await writeFile(wfPath, JSON.stringify(API_WORKFLOW), "utf8");

      const uiPort = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port: uiPort, comfy: fixture.base });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (route: string, body: unknown) =>
        fetch(`${base}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> }));

      // What the engine has, read from the engine.
      const inv = await fetch(`${base}/api/comfy/inventory`).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, any> }));
      expect(inv.status).toBe(200);
      expect(inv.body.classes).toContain("KSampler");
      expect(inv.body.checkpoints).toEqual(["sdxl_base.safetensors"]);
      expect(inv.body.classes.includes("IPAdapterApply")).toBe(false);

      // Import: the workflow's own parameters, mapped, with the node it came from.
      const imported = await post("/api/comfy/workflows/import", { path: wfPath });
      expect(imported.status).toBe(200);
      expect(imported.body.ok).toBe(true);
      expect(imported.body.format).toBe("api");
      const param = (name: string) => (imported.body.params as Array<Record<string, any>>).find((p) => p.field === name);
      expect(param("prompt").value).toBe("a lighthouse at dusk");
      expect(param("negativePrompt").value).toBe("blurry, low quality");
      expect(param("seed").nodeId).toBe("3");

      // Red, naming the pack and how to install it.
      const red = await post("/api/comfy/workflows/validate", { path: wfPath });
      expect(red.status).toBe(200);
      expect(red.body.light).toBe("red");
      expect(red.body.missingNodes).toEqual(["IPAdapterApply"]);
      expect(red.body.issues[0].pack).toBe("ComfyUI_IPAdapter_plus");
      expect(red.body.issues[0].hint).toContain("custom_nodes");

      // Install the pack: same request, same file, the engine now has the class.
      hasPack = true;
      const green = await post("/api/comfy/workflows/validate", { path: wfPath });
      expect(green.body.light).toBe("green");
      expect(green.body.issues).toEqual([]);

      // Run it. The 200 from /prompt was not the result; history named the file.
      const run = await post("/api/comfy/workflows/run", { path: wfPath, clientId: "create-tab" });
      expect(run.status).toBe(200);
      expect(run.body.ok).toBe(true);
      expect(run.body.promptId).toBe("p_1");
      expect(run.body.images).toEqual([{ filename: "out_0001.png", subfolder: "", type: "output" }]);
      expect(historyCalls).toBe(2);
      expect(fixture.clientIds).toContain("create-tab");

      // The workflow file that is not a workflow is refused with its name.
      const bad = path.join(ws, "notes.json");
      await writeFile(bad, JSON.stringify({ not: "a workflow" }), "utf8");
      const refused = await post("/api/comfy/workflows/import", { path: bad });
      expect(refused.status).toBe(400);
      expect(String(refused.body.error)).toContain("notes.json");

      // An engine that is not there says so instead of reporting a green light.
      const nowhere = await post("/api/comfy/workflows/validate", { path: wfPath, base: "http://127.0.0.1:1" });
      expect(nowhere.status).toBe(502);
      expect(String(nowhere.body.error)).toContain("cannot reach");

      // The panel is in what the server actually serves. (String-level check: this
      // test does not drive the browser, so it does not claim to have seen it.)
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openWorkflowModal");
      expect(page).toContain("libWorkflowBtn");
      expect(page).toContain("/api/comfy/workflows/validate");
      expect(page).toContain("/api/comfy/workflows/run");
      expect(page).toContain("Workflows (ComfyUI)");
    } finally {
      if (ui) await stopUi(ui);
      fixture.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number; comfy: string }): Promise<{
  proc: ChildProcess;
  port: number;
}> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    COMFYUI_URL: options.comfy,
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
