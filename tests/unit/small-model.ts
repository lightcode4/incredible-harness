import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  collectSteps,
  isSmallModel,
  parseParamsBillions,
  planSmallModelMode,
  summarizeSteps,
  SMALL_MODEL_CORE_TOOLS,
  SmallModelStore,
  smallModelPath,
} from "../../src/agent/small-model.ts";
import { ToolRegistry } from "../../src/agent/tools/registry.ts";

/**
 * FR-L07 · Small-Model Mode.
 *
 * T-L07: "Turn on Small-Model Mode with a 4B model: the tool list the model is
 * sent shrinks to a core set, the prompt gains a one-call-per-turn rule and a
 * 'Steps so far' recap of what already happened, and with a 70B model the switch
 * says it does not apply instead of pretending."
 *
 * The claim that matters is the one a user can feel: fewer tool schemas actually
 * leave the provider list. So the middle test drives the real ToolRegistry, not a
 * copy of the policy.
 */

const dummy = (name: string) => ({
  name,
  description: name + " does a thing",
  parameters: { type: "object" as const, properties: {} },
  async run() {
    return { ok: true };
  },
});

function registryWith(names: string[]): ToolRegistry {
  const reg = new ToolRegistry();
  for (const n of names) reg.register(dummy(n) as never);
  return reg;
}

export function register(th: TestHarness): void {
  th.test("small model: 3B–8B is read from the id, and the plan keeps a core set and defers the rest", async () => {
    // Sizes are read from ids in the shapes that actually exist on disk.
    expect(parseParamsBillions("qwen3:4b")).toBe(4);
    expect(parseParamsBillions("qwen3-4b-instruct-2507")).toBe(4);
    expect(parseParamsBillions("llama-3.1-8b")).toBe(8);
    expect(parseParamsBillions("mistral-7B-v0.3")).toBe(7);
    expect(parseParamsBillions("qwen3-0.6b")).toBe(0.6);
    // A total/active MoE id reports the total, which is what governs the budget.
    expect(parseParamsBillions("qwen3-35b-a3b")).toBe(35);
    // No count, no guess.
    expect(parseParamsBillions("gpt-4o")).toBe(null);
    expect(parseParamsBillions("claude-sonnet-4-5")).toBe(null);
    expect(parseParamsBillions("")).toBe(null);

    expect(isSmallModel("qwen3:4b")).toBe(true);
    expect(isSmallModel("llama-3.1-8b")).toBe(true);
    expect(isSmallModel("qwen3-0.6b")).toBe(false);
    expect(isSmallModel("qwen3-35b-a3b")).toBe(false);
    expect(isSmallModel("gpt-4o")).toBe(false);

    const toolNames = [...SMALL_MODEL_CORE_TOOLS, "tool_search", "browser_open", "ffmpeg_media", "syw_build", "spawn_subagent"];
    const on = planSmallModelMode({ enabled: true, modelId: "qwen3:4b", toolNames });
    expect(on.applies).toBe(true);
    expect(on.paramsBillions).toBe(4);
    // Exactly the core set plus the one tool that can un-defer anything.
    expect(on.keep.sort()).toEqual([...SMALL_MODEL_CORE_TOOLS, "tool_search"].sort());
    expect(on.defer.sort()).toEqual(["browser_open", "ffmpeg_media", "spawn_subagent", "syw_build"]);
    // The prompt block states the rule and names the tools that survive.
    expect(on.promptBlock).toContain("one tool call per turn");
    expect(on.promptBlock).toContain("`read_file`");
    expect(on.promptBlock).toContain("`tool_search`");
    expect(on.promptBlock).toContain("4 tool(s) deferred");

    // Off is off: no deferral, no prompt, nothing half-applied.
    const off = planSmallModelMode({ enabled: false, modelId: "qwen3:4b", toolNames });
    expect(off.applies).toBe(false);
    expect(off.defer).toEqual([]);
    expect(off.promptBlock).toBe("");
    expect(off.reason).toContain("off");

    // A big model is refused with the number in the sentence, not silently ignored.
    const big = planSmallModelMode({ enabled: true, modelId: "llama-3.1-70b-instruct", toolNames });
    expect(big.applies).toBe(false);
    expect(big.defer).toEqual([]);
    expect(big.reason).toContain("70B");
    // And an id with no size cannot be sized, so it is refused too.
    const unknown = planSmallModelMode({ enabled: true, modelId: "gpt-4o", toolNames });
    expect(unknown.applies).toBe(false);
    expect(unknown.reason).toContain("parameter count");
  });

  th.test("small model: deferring really shrinks the provider tool list, and tool_search brings a tool back", async () => {
    const names = [...SMALL_MODEL_CORE_TOOLS, "tool_search", "browser_open", "ffmpeg_media", "syw_build", "spawn_subagent"];
    const reg = registryWith(names);
    // Baseline: everything is exposed.
    expect(reg.toProviderSpecs().map((s) => s.name).sort()).toEqual([...names].sort());
    expect(reg.listDeferred()).toEqual([]);

    const plan = planSmallModelMode({ enabled: true, modelId: "qwen3:4b", toolNames: names });
    const activated = reg.markDeferred(plan.defer);
    expect(activated).toBe(reg);

    // The model is now sent the core set + tool_search only. This is the claim.
    expect(reg.toProviderSpecs().map((s) => s.name).sort()).toEqual([...plan.keep].sort());
    expect(reg.toProviderSpecs().length).toBe(plan.keep.length);
    expect(reg.toProviderSpecs().length).toBeLessThan(names.length);
    expect(reg.listDeferred().sort()).toEqual(plan.defer.sort());

    // tool_search can still find and activate a deferred tool, and only then does
    // its schema come back. Deferral is not deletion.
    const hits = reg.searchTools("browser");
    expect(hits.map((h) => h.name)).toEqual(["browser_open"]);
    expect(reg.activate(["browser_open"])).toEqual(["browser_open"]);
    expect(reg.toProviderSpecs().map((s) => s.name)).toContain("browser_open");
    expect(reg.toProviderSpecs().length).toBe(plan.keep.length + 1);
    expect(reg.listDeferred()).not.toContain("browser_open");

    // The recap is built from the session's own tool calls, in every shape we store.
    const messages = [
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", name: "read_file", input: { path: "src/a.ts" } },
          { type: "tool_use", name: "run_shell", input: { command: "npm test" } },
        ],
      },
      { role: "assistant", toolCalls: [{ name: "edit_file", args: { path: "src/a.ts" } }] },
      {
        role: "assistant",
        tool_calls: [{ function: { name: "write_file", arguments: JSON.stringify({ path: "src/b.ts" }) } }],
      },
    ];
    const steps = collectSteps(messages);
    expect(steps.map((s) => s.name)).toEqual(["read_file", "run_shell", "edit_file", "write_file"]);
    expect(steps[0]!.detail).toBe("src/a.ts");
    expect(steps[1]!.detail).toBe("npm test");

    const recap = summarizeSteps(messages, 2);
    expect(recap).toContain("3. `edit_file`");
    expect(recap).toContain("4. `write_file`");
    expect(recap).not.toContain("read_file");
    expect(recap.split("\n").length).toBe(2);

    // The plan threads that recap into the prompt, so the model re-reads progress.
    const withRecap = planSmallModelMode({ enabled: true, modelId: "qwen3:4b", toolNames: names, messages });
    // The rule line always names the convention; the *recap section* only exists
    // when there were steps to recap.
    expect(withRecap.promptBlock).toContain("### Steps so far");
    expect(withRecap.promptBlock).toContain("`read_file` src/a.ts");
    // No prior tools means no empty heading.
    const empty = planSmallModelMode({ enabled: true, modelId: "qwen3:4b", toolNames: names, messages: [] });
    expect(empty.promptBlock).not.toContain("### Steps so far");
    expect(empty.recap).toBe("");
  });

  th.test("small model: the switch persists across a restart and reports honestly over HTTP", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-small-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    const port = 43500 + Math.floor(Math.random() * 300);
    let ui: { proc: ChildProcess } | null = null;
    try {
      // A 4B model in the config: the profile applies.
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3:4b" }), "utf8");
      ui = await startUi({ home, ws, port });

      const base = `http://127.0.0.1:${port}`;
      const initial = (await get(base)) as SmallReport;
      expect(initial.ok).toBe(true);
      expect(initial.enabled).toBe(false);
      expect(initial.chipLabel).toBe("Lean off");
      // Off means nothing is claimed and nothing is deferred.
      expect(initial.applies).toBe(false);
      expect(initial.deferCount).toBe(0);

      const enabled = (await post(base, true)) as SmallReport;
      expect(enabled.ok).toBe(true);
      expect(enabled.enabled).toBe(true);
      expect(enabled.applies).toBe(true);
      expect(enabled.paramsBillions).toBe(4);
      expect(enabled.chipLabel).toBe("Lean on · 4B");
      expect(enabled.reason).toContain("4B");

      // The file on disk is the store's, and it is written atomically through a tmp.
      const saved = JSON.parse(await readFile(smallModelPath(ws), "utf8")) as { enabled: boolean };
      expect(saved).toEqual({ enabled: true });

      // A bad body is refused and does not flip the switch.
      const bad = await fetch(`${base}/api/settings/small-model`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: "yes" }),
      });
      expect(bad.status).toBe(400);
      expect((await get(base) as SmallReport).enabled).toBe(true);

      // Restart: the switch is still on (this is the point of persisting it).
      await stopUi(ui);
      ui = await startUi({ home, ws, port });
      const afterRestart = (await get(base)) as SmallReport;
      expect(afterRestart.enabled).toBe(true);
      expect(afterRestart.applies).toBe(true);
      expect(afterRestart.chipLabel).toBe("Lean on · 4B");

      // Switch the workspace to a 70B model: on, but honest that it does nothing.
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama-3.1-70b-instruct" }), "utf8");
      const big = (await get(base)) as SmallReport;
      expect(big.enabled).toBe(true);
      expect(big.applies).toBe(false);
      expect(big.chipLabel).toBe("Lean n/a");
      expect(big.reason).toContain("70B");
      expect(big.deferCount).toBe(0);

      // And a model id with no size is refused for the honest reason.
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "anthropic", model: "claude-sonnet-4-5" }), "utf8");
      const unsized = (await get(base)) as SmallReport;
      expect(unsized.applies).toBe(false);
      expect(unsized.reason).toContain("parameter count");

      // Turning it off again persists too.
      const off = (await post(base, false)) as SmallReport;
      expect(off.enabled).toBe(false);
      expect(off.chipLabel).toBe("Lean off");
      expect(JSON.parse(await readFile(smallModelPath(ws), "utf8"))).toEqual({ enabled: false });

      // The chip ships next to the context chip and talks to this endpoint.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="smChipBtn"');
      expect(page).toContain('id="smChipLabel"');
      expect(page).toContain("/api/settings/small-model");
      expect(page).toContain("refreshSmallModelChip");
      // It sits right after the context chip, in the same pill row.
      expect(page.indexOf('id="ctxChipBtn"') < page.indexOf('id="smChipBtn"')).toBe(true);
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

interface SmallReport {
  ok: boolean;
  enabled: boolean;
  applies: boolean;
  model: string;
  paramsBillions: number | null;
  chipLabel: string;
  reason: string;
  deferCount: number;
}

async function get(base: string): Promise<unknown> {
  return fetch(`${base}/api/settings/small-model`).then((r) => r.json());
}

async function post(base: string, enabled: boolean): Promise<unknown> {
  const r = await fetch(`${base}/api/settings/small-model`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  expect(r.status).toBe(200);
  return r.json();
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
