import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { SessionStore } from "../../src/agent/session.ts";
import { computeUsage, estimateTokens, formatTokens, reloadForContext } from "../../src/agent/context-budget.ts";

/**
 * FR-U10 · Context control.
 *
 * T-U10 (spec): "The composer's `Context window 22.1K/32K` chip shows live usage
 * and says that changing it reloads the model so it takes effect now."
 *
 * Three things have to be true for that sentence to be honest:
 *   1. the numbers are the conversation's, not a placeholder;
 *   2. the window is the model's, or the one the user pinned;
 *   3. changing it really reloads — and when no engine answers, the chip says the
 *      window applies on the next load instead of claiming a reload that did not
 *      happen.
 *
 * (3) is the one that could easily be faked, so the test stands up a fake Ollama
 * that records what it was asked: unload with keep_alive 0, then load with num_ctx.
 */

interface OllamaCall {
  model?: string;
  keep_alive?: unknown;
  prompt?: unknown;
  options?: { num_ctx?: number };
}

async function fakeOllama(records: OllamaCall[]): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (b) => (body += b.toString("utf8")));
    req.on("end", () => {
      if (req.url === "/api/generate") {
        try {
          records.push(JSON.parse(body || "{}") as OllamaCall);
        } catch {
          records.push({});
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ response: "", done: true }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, base: `http://127.0.0.1:${port}` };
}

export function register(th: TestHarness): void {
  th.test("context budget: usage is the conversation's own size, and the window is the model's", async () => {
    // 720 chars of prose is ~200 tokens by the estimator, not a constant.
    const long = "a".repeat(720);
    expect(estimateTokens(long)).toBe(200);
    expect(estimateTokens("")).toBe(0);
    expect(formatTokens(22_100)).toBe("22.1K");
    expect(formatTokens(32_000)).toBe("32K");
    expect(formatTokens(812)).toBe("812");

    const usage = computeUsage({
      messages: [
        { role: "user", content: long },
        { role: "assistant", content: "short" },
      ],
      model: "llama3.1:8b",
    });
    // Two messages of different sizes: the total is their sum, not one of them.
    expect(usage.used).toBe(200 + estimateTokens("short"));
    // 131072 is what a llama 3.1 model actually carries, so the chip does not
    // claim 32K for a model that has 128K.
    expect(usage.total).toBe(131072);
    expect(usage.pinnedWindow).toBe(false);
    expect(usage.free).toBe(usage.total - usage.used);
    expect(usage.ratio > 0 && usage.ratio < 1).toBe(true);

    // A pinned window wins over the model's, and says so.
    const pinned = computeUsage({ messages: [{ role: "user", content: long }], model: "llama3.1:8b", pinnedWindow: 32_000 });
    expect(pinned.total).toBe(32_000);
    expect(pinned.pinnedWindow).toBe(true);
    // Even when the estimate overflows, the ratio stays a ratio.
    const filled = computeUsage({ messages: [{ role: "user", content: "b".repeat(400_000) }], model: "llama3.1:8b", pinnedWindow: 8192 });
    expect(filled.ratio).toBe(1);
    expect(filled.free).toBe(0);
  });

  th.test("context budget: changing the window reloads the model, and says so only when it did", async () => {
    const calls: OllamaCall[] = [];
    const fake = await fakeOllama(calls);
    try {
      const ok = await reloadForContext("llama3.1:8b", 32_000, { engineBase: fake.base });
      expect(ok.reloaded).toBe(true);
      expect(ok.engine).toBe("ollama");
      expect(ok.statement).toContain("32K");
      // Two calls, in this order: unload (keep_alive 0, no prompt), then load (num_ctx).
      expect(calls.length).toBe(2);
      expect(calls[0]!.keep_alive).toBe(0);
      expect(calls[0]!.options).toBe(undefined);
      expect(calls[1]!.options!.num_ctx).toBe(32_000);
      expect(calls[1]!.prompt).toBe("");

      // No engine: the honest answer is "next load", not "reloaded".
      const down = await reloadForContext("llama3.1:8b", 8192, { engineBase: "http://127.0.0.1:9" });
      expect(down.reloaded).toBe(false);
      expect(down.statement).toContain("next load");
      expect(down.statement.includes("Reloaded")).toBe(false);
    } finally {
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
  });

  th.test("context budget: over HTTP the chip reports this chat's numbers and a window change round-trips", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-ctx-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3:8b" }), "utf8");
    // A real session with a known shape, so "live usage" means something.
    const store = new SessionStore(path.join(ws, ".harness", "sessions"));
    await store.init("ctx_chat", { title: "Context" });
    await store.saveMessages("ctx_chat", [
      { role: "user", content: "x".repeat(720) },
      { role: "assistant", content: "y".repeat(360) },
    ] as never);

    const calls: OllamaCall[] = [];
    const fake = await fakeOllama(calls);
    const port = 42900 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port, ollama: fake.base });
      const base = `http://127.0.0.1:${port}`;

      const usageRes = await fetch(`${base}/api/context/usage?sessionId=ctx_chat`);
      expect(usageRes.status).toBe(200);
      const usage = (await usageRes.json()) as {
        usage: { used: number; total: number; label: string; model: string; pinnedWindow: boolean; ratio: number };
        changeNote: string;
      };
      // 720 chars → 200 tokens, 360 chars → 100: the chip is this chat's size.
      expect(usage.usage.used).toBe(300);
      expect(usage.usage.model).toBe("qwen3:8b");
      expect(usage.usage.pinnedWindow).toBe(false);
      expect(usage.usage.label).toBe(`300/${formatTokens(usage.usage.total)}`);
      // The sentence about reloading travels with the number, so the UI cannot
      // show the chip without it.
      expect(usage.changeNote).toContain("reloads the model");

      // An empty chat is 0, not the same number as a full one.
      const empty = (await fetch(`${base}/api/context/usage?sessionId=nope`).then((r) => r.json())) as { usage: { used: number } };
      expect(empty.usage.used).toBe(0);

      // Changing the window: the fake engine must be told, unload then load.
      const setRes = await fetch(`${base}/api/context/window`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokens: 32_000, sessionId: "ctx_chat" }),
      });
      expect(setRes.status).toBe(200);
      const set = (await setRes.json()) as { reloaded: boolean; statement: string; usage: { total: number; pinnedWindow: boolean; used: number } };
      expect(set.reloaded).toBe(true);
      expect(set.usage.total).toBe(32_000);
      expect(set.usage.pinnedWindow).toBe(true);
      expect(set.usage.used).toBe(300);
      expect(calls.length).toBe(2);
      expect(calls[0]!.keep_alive).toBe(0);
      expect(calls[1]!.options!.num_ctx).toBe(32_000);

      // The pin is on disk, and the next read reports the pinned window.
      const stored = JSON.parse(await readFile(path.join(ws, ".harness", "context.json"), "utf8")) as { pinnedWindow: number };
      expect(stored.pinnedWindow).toBe(32_000);
      const again = (await fetch(`${base}/api/context/usage?sessionId=ctx_chat`).then((r) => r.json())) as { usage: { total: number; pinnedWindow: boolean } };
      expect(again.usage.total).toBe(32_000);
      expect(again.usage.pinnedWindow).toBe(true);

      // Nonsense windows are refused, and the stored one is left alone.
      for (const tokens of [0, 100, "many", -5]) {
        const bad = await fetch(`${base}/api/context/window`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tokens }),
        });
        expect(bad.status).toBe(400);
      }
      const stillPinned = JSON.parse(await readFile(path.join(ws, ".harness", "context.json"), "utf8")) as { pinnedWindow: number };
      expect(stillPinned.pinnedWindow).toBe(32_000);

      // The shipped page carries the chip, its label, and the reload sentence.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="ctxChipBtn"');
      expect(page).toContain('id="ctxChipLabel"');
      expect(page).toContain("/api/context/usage");
      expect(page).toContain("reloads the model so the new window takes effect now");
    } finally {
      if (ui) await stopUi(ui);
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number; ollama: string }): Promise<{ proc: ChildProcess }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    OLLAMA_HOST: options.ollama,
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
