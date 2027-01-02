import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { LocalApiFront, LOCAL_API_CLIENT_GUIDE } from "../../src/agent/local-api-front.ts";

/**
 * FR-H09 · Local API for other apps.
 *
 * T-H09: "From SillyTavern, request an installed-but-unloaded model: it loads
 * on demand and answers, and `/v1/models` lists every installed engine model."
 *
 * The engines here are real HTTP fixtures that behave like the engines do:
 * Ollama splits installs (`/api/tags`) from residency (`/api/ps`), loads only
 * when asked through `/api/generate`, and refuses `/v1/chat/completions` with
 * 503 while a model is not resident. That refusal is what makes the on-demand
 * test real: if the front does not load first, the chat cannot succeed.
 */

interface OllamaFixture {
  server: Server;
  port: number;
  installed: string[];
  resident: Set<string>;
  generateCalls: Array<{ model: string; prompt: string; keep_alive: string; stream: boolean }>;
  chatCalls: Array<Record<string, unknown>>;
  chatStatuses: number[];
  close: () => Promise<void>;
}

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : port;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) raw += chunk.toString("utf8");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

async function startOllama(installed: string[], initiallyResident: string[]): Promise<OllamaFixture> {
  const resident = new Set(initiallyResident);
  const generateCalls: OllamaFixture["generateCalls"] = [];
  const chatCalls: OllamaFixture["chatCalls"] = [];
  const chatStatuses: number[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/tags") {
      send(res, 200, { models: installed.map((name) => ({ name, model: name })) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/ps") {
      send(res, 200, { models: [...resident].map((name) => ({ name, model: name })) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/generate") {
      const body = (await readBody(req)) as { model?: string; prompt?: string; keep_alive?: string; stream?: boolean };
      const model = String(body.model || "");
      generateCalls.push({
        model,
        prompt: String(body.prompt ?? ""),
        keep_alive: String(body.keep_alive ?? ""),
        stream: body.stream === true,
      });
      // Ollama's load is not instant: residency appears after the call returns,
      // which is exactly why the front has to poll /api/ps instead of assuming.
      setTimeout(() => resident.add(model), 25);
      send(res, 200, { model, response: "", done: true, done_reason: "load" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const body = await readBody(req);
      chatCalls.push(body);
      const model = String(body.model || "");
      if (!resident.has(model)) {
        chatStatuses.push(503);
        send(res, 503, { error: { message: `model "${model}" is not loaded` } });
        return;
      }
      chatStatuses.push(200);
      send(res, 200, {
        id: "chatcmpl-ollama",
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: `answered by ${model}` }, finish_reason: "stop" }],
      });
      return;
    }
    send(res, 404, { error: "not found" });
  });
  const port = await listen(server);
  return {
    server,
    port,
    installed,
    resident,
    generateCalls,
    chatCalls,
    chatStatuses,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface LmStudioFixture {
  port: number;
  loaded: Set<string>;
  loadCalls: string[];
  chatCalls: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startLmStudio(models: string[], loaded: string[]): Promise<LmStudioFixture> {
  const resident = new Set(loaded);
  const loadCalls: string[] = [];
  const chatCalls: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/models") {
      send(res, 200, {
        models: models.map((key) => ({
          type: "llm",
          key,
          display_name: key,
          loaded_instances: resident.has(key) ? [{ id: `${key}-inst` }] : [],
        })),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/models/load") {
      const body = (await readBody(req)) as { model?: string };
      const model = String(body.model || "");
      loadCalls.push(model);
      resident.add(model);
      send(res, 200, { instance_id: `${model}-inst`, status: "loaded", load_time_seconds: 0.4 });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const body = await readBody(req);
      chatCalls.push(body);
      send(res, 200, {
        id: "chatcmpl-lmstudio",
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "answered by lmstudio" }, finish_reason: "stop" }],
      });
      return;
    }
    send(res, 404, { error: "not found" });
  });
  const port = await listen(server);
  return {
    port,
    loaded: resident,
    loadCalls,
    chatCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function register(th: TestHarness): void {
  th.test("local api: every engine's models are listed with the truth about what is running", async () => {
    const ollama = await startOllama(["llama3.1:8b", "qwen2.5:7b"], ["qwen2.5:7b"]);
    const lms = await startLmStudio(["qwen2.5-coder-7b-instruct"], ["qwen2.5-coder-7b-instruct"]);
    try {
      const front = new LocalApiFront({
        endpoints: [
          { id: "ollama", label: "Ollama", baseUrl: `http://127.0.0.1:${ollama.port}` },
          { id: "lmstudio", label: "LM Studio", baseUrl: `http://127.0.0.1:${lms.port}` },
          // Nothing listens here: an engine that is down must be named, not hidden.
          { id: "lu", label: "LU Engine", baseUrl: "http://127.0.0.1:1" },
        ],
      });
      const { models, unreachable } = await front.discover();

      const byId = new Map(models.map((m) => [m.id, m]));
      expect(models.map((m) => m.id)).toEqual([
        "ollama/llama3.1:8b",
        "ollama/qwen2.5:7b",
        "lmstudio/qwen2.5-coder-7b-instruct",
      ]);
      // Installed-but-unloaded is distinct from installed-and-running, per engine.
      expect(byId.get("ollama/llama3.1:8b")?.resident).toBe(false);
      expect(byId.get("ollama/qwen2.5:7b")?.resident).toBe(true);
      expect(byId.get("lmstudio/qwen2.5-coder-7b-instruct")?.resident).toBe(true);
      // The engine owns its own name; the qualifier is the front's business.
      expect(byId.get("ollama/llama3.1:8b")?.model).toBe("llama3.1:8b");

      expect(unreachable.map((u) => u.engine)).toEqual(["lu"]);
      expect(unreachable[0].error.length > 0).toBe(true);
    } finally {
      await ollama.close();
      await lms.close();
    }
  });

  th.test("local api: a model that is installed but not loaded is loaded, then answers, under its own name", async () => {
    const ollama = await startOllama(["llama3.1:8b"], []);
    try {
      const front = new LocalApiFront({
        endpoints: [{ id: "ollama", label: "Ollama", baseUrl: `http://127.0.0.1:${ollama.port}` }],
        pollIntervalMs: 20,
        loadTimeoutMs: 8_000,
      });
      // A SillyTavern-style call: the client knows only the qualified id.
      const out = await front.chat("ollama/llama3.1:8b", {
        model: "ollama/llama3.1:8b",
        messages: [{ role: "user", content: "hi" }],
      });

      // The answer exists only because the load happened first: the fixture
      // refuses chat with 503 until the model is resident.
      expect(out.status).toBe(200);
      expect(out.loadedNow).toBe(true);
      expect(out.engine).toBe("ollama");
      expect(out.text).toContain("answered by llama3.1:8b");

      // The load is Ollama's own load: empty prompt, keep_alive, not streamed.
      expect(ollama.generateCalls).toHaveLength(1);
      expect(ollama.generateCalls[0].model).toBe("llama3.1:8b");
      expect(ollama.generateCalls[0].prompt).toBe("");
      expect(ollama.generateCalls[0].keep_alive).toBe("15m");
      expect(ollama.generateCalls[0].stream).toBe(false);
      // Residency was confirmed by /api/ps, not assumed from the 200.
      expect(ollama.resident.has("llama3.1:8b")).toBe(true);

      // The qualifier never reaches the engine, which does not know it.
      expect(ollama.chatCalls).toHaveLength(1);
      expect(ollama.chatCalls[0].model).toBe("llama3.1:8b");
      expect(ollama.chatStatuses).toEqual([200]);
    } finally {
      await ollama.close();
    }
  });

  th.test("local api: a model that is already running is not loaded again, and an unknown model is named back", async () => {
    const ollama = await startOllama(["llama3.1:8b", "qwen2.5:7b"], ["qwen2.5:7b"]);
    const lms = await startLmStudio(["qwen2.5-coder-7b-instruct"], []);
    try {
      const front = new LocalApiFront({
        endpoints: [
          { id: "ollama", label: "Ollama", baseUrl: `http://127.0.0.1:${ollama.port}` },
          { id: "lmstudio", label: "LM Studio", baseUrl: `http://127.0.0.1:${lms.port}` },
        ],
        pollIntervalMs: 20,
        loadTimeoutMs: 8_000,
      });

      // Resident: no /api/generate call at all, on either turn.
      for (let i = 0; i < 2; i++) {
        const out = await front.chat("ollama/qwen2.5:7b", { model: "qwen2.5:7b", messages: [] });
        expect(out.status).toBe(200);
        expect(out.loadedNow).toBe(false);
      }
      expect(ollama.generateCalls).toHaveLength(0);

      // LM Studio loads through its own REST load, not by generating.
      const studio = await front.chat("lmstudio/qwen2.5-coder-7b-instruct", {
        model: "qwen2.5-coder-7b-instruct",
        messages: [],
      });
      expect(studio.status).toBe(200);
      expect(studio.loadedNow).toBe(true);
      expect(lms.loadCalls).toEqual(["qwen2.5-coder-7b-instruct"]);
      expect(lms.chatCalls[0].model).toBe("qwen2.5-coder-7b-instruct");

      // An unqualified name resolves only when exactly one engine has it.
      const bare = await front.chat("qwen2.5:7b", { model: "qwen2.5:7b", messages: [] });
      expect(bare.status).toBe(200);
      expect(bare.engine).toBe("ollama");

      const missing = await front.chat("ollama/llama3.3:70b", { model: "ollama/llama3.3:70b", messages: [] });
      expect(missing.status).toBe(404);
      expect(missing.text).toContain("llama3.3:70b");
      // The error names what does exist, so the client can fix its config.
      expect(missing.text).toContain("ollama/llama3.1:8b");
      expect(ollama.generateCalls).toHaveLength(0);
    } finally {
      await ollama.close();
      await lms.close();
    }
  });

  th.test("local api: over HTTP the T-H09 arc holds — token, full model list, on-demand load, guide", async () => {
    const ollama = await startOllama(["llama3.1:8b", "qwen2.5:7b"], ["qwen2.5:7b"]);
    const lms = await startLmStudio(["qwen2.5-coder-7b-instruct"], ["qwen2.5-coder-7b-instruct"]);
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-local-api-"));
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
    const token = "lc4_test_token_0123456789";
    const port = 41700 + Math.floor(Math.random() * 300);
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      ui = await startUi({
        home,
        ws,
        port,
        extraEnv: {
          OLLAMA_HOST: `http://127.0.0.1:${ollama.port}`,
          LMSTUDIO_URL: `http://127.0.0.1:${lms.port}`,
          // Nothing listens on 18500 in the test; the LU engine must be reported
          // as unreachable rather than invented.
          LC4_LU_ENGINE_URL: "http://127.0.0.1:2",
          LIGHTCODE_LOCAL_API_TOKEN: token,
        },
      });
      const base = `http://127.0.0.1:${ui.port}`;
      const auth = { Authorization: `Bearer ${token}` };

      // Without the token the address refuses, which is the whole point of H08/H09 sharing a token.
      const anon = await fetch(`${base}/v1/models`);
      expect(anon.status).toBe(401);
      const wrong = await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer nope" } });
      expect(wrong.status).toBe(401);

      // With it: every installed engine model, including the one that is not running.
      const modelsRes = await fetch(`${base}/v1/models`, { headers: auth });
      expect(modelsRes.status).toBe(200);
      const models = (await modelsRes.json()) as {
        object: string;
        data: Array<{ id: string; object: string; owned_by: string; resident: boolean | null }>;
        unreachable: Array<{ engine: string }>;
      };
      expect(models.object).toBe("list");
      expect(models.data.map((m) => m.id)).toEqual([
        "ollama/llama3.1:8b",
        "ollama/qwen2.5:7b",
        "lmstudio/qwen2.5-coder-7b-instruct",
      ]);
      expect(models.data[0].owned_by).toBe("ollama");
      expect(models.data[0].resident).toBe(false);
      expect(models.unreachable.map((u) => u.engine)).toEqual(["lu"]);

      // The unloaded model still answers: load, then forward.
      const chatRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ model: "ollama/llama3.1:8b", messages: [{ role: "user", content: "hello" }] }),
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get("x-lightcode4-engine")).toBe("ollama");
      expect(chatRes.headers.get("x-lightcode4-loaded-on-demand")).toBe("1");
      const completion = (await chatRes.json()) as { model: string; choices: Array<{ message: { content: string } }> };
      expect(completion.model).toBe("llama3.1:8b");
      expect(completion.choices[0].message.content).toContain("answered by llama3.1:8b");
      expect(ollama.generateCalls).toHaveLength(1);

      // A second turn does not pay the load again.
      const again = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ model: "ollama/llama3.1:8b", messages: [{ role: "user", content: "again" }] }),
      });
      expect(again.status).toBe(200);
      expect(again.headers.get("x-lightcode4-loaded-on-demand")).toBe(null);
      expect(ollama.generateCalls).toHaveLength(1);

      // An unknown model is a 404 that says what is installed.
      const unknown = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ model: "ollama/llama3.3:70b", messages: [] }),
      });
      expect(unknown.status).toBe(404);
      const unknownBody = await unknown.text();
      expect(unknownBody).toContain("ollama/llama3.1:8b");

      // The address carries the client guide, which is what Settings shows.
      const statusRes = await fetch(`${base}/api/local-api/status`);
      const statusBody = (await statusRes.json()) as { guide: string[]; address: { chatCompletions: string }; endpoints: Array<{ id: string }> };
      expect(statusBody.address.chatCompletions).toBe("/v1/chat/completions");
      expect(statusBody.endpoints.map((e) => e.id)).toEqual(["lu", "ollama", "lmstudio"]);
      expect(statusBody.guide.join(" ")).toContain("SillyTavern");
      expect(LOCAL_API_CLIENT_GUIDE.join(" ")).toContain("SillyTavern");

      // Rotating the token really invalidates the old one.
      const rotate = await fetch(`${base}/api/local-api/token/rotate`, { method: "POST" });
      const rotated = (await rotate.json()) as { token: string };
      expect(rotated.token !== token).toBe(true);
      const stale = await fetch(`${base}/v1/models`, { headers: auth });
      expect(stale.status).toBe(401);
      const fresh = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${rotated.token}` } });
      expect(fresh.status).toBe(200);

      // And the panel says what it fronts, without pretending the LU engine exists.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openRemotePairingModal");
      expect(page).toContain("/api/local-api/status");
      expect(page).toContain("/api/local-api/models");
      expect(page).toContain("lrRotateBtn");
    } finally {
      if (ui) await stopUi(ui);
      await ollama.close();
      await lms.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: {
  home: string;
  ws: string;
  port: number;
  extraEnv?: Record<string, string>;
}): Promise<{ proc: ChildProcess; port: number }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    ...(options.extraEnv ?? {}),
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
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  const exited = new Promise<void>((resolve) => ui.proc.once("exit", () => resolve()));
  ui.proc.kill("SIGTERM");
  const timer = setTimeout(() => ui.proc.kill("SIGKILL"), 4_000);
  await exited;
  clearTimeout(timer);
}
