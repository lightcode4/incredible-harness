import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentHarness } from "../../src/agent/harness.ts";
import { PermissionEngine, PermissionPresets } from "../../src/agent/permissions.ts";
import { MockProvider } from "../../src/agent/providers/mock.ts";
import { createBuiltinTools } from "../../src/agent/tools/builtins.ts";
import { ToolRegistry } from "../../src/agent/tools/registry.ts";
import {
  detectTestCommand,
  extractFailureLines,
  parseTestSummary,
  runTestsTool,
} from "../../src/agent/tools/tests.ts";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * Two capabilities the harness only had on one entry point, or in a worse form.
 *
 * `task_write` existed but was registered by the dashboard's own registry, so a
 * plain `harness run` / TUI session had no todo list; it now hangs off the
 * harness itself. `run_tests` did not exist at all — the agent could run `shell`
 * and re-read a 3000-line log to discover the exit code.
 *
 * These assertions are behavioural: a real temp workspace, a real child process,
 * and the parsed verdict checked against the same command's true exit status.
 */

const ctx = (ws: string) => ({ workspaceDir: ws, sessionId: "entry-parity", depth: 0, trigger: "user" as const });

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-entry-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function register(th: TestHarness): void {
  th.test("entry parity: every harness has run_tests and task_write, not just the dashboard", async () => {
    // The builtin set is what CLI, TUI, gateway and subagents all start from.
    const builtin = createBuiltinTools().map((t) => t.name);
    expect(builtin.includes("run_tests")).toBe(true);

    // A harness built the way `harness run` builds one: no dashboard registry.
    const harness = new AgentHarness({
      provider: new MockProvider([{ content: "ok" }]),
      workspaceDir: os.tmpdir(),
      sessionId: "entry-parity",
      trigger: "user",
      permissions: PermissionPresets.allowAll(),
    });
    const names = harness.tools.list().map((t) => t.name);
    expect(names.includes("run_tests")).toBe(true);
    expect(names.includes("task_write")).toBe(true);

    // A registry handed in by a caller (the dashboard) keeps its own tracker and
    // is not double-registered.
    const supplied = new ToolRegistry().registerAll(createBuiltinTools());
    const harness2 = new AgentHarness({
      provider: new MockProvider([{ content: "ok" }]),
      workspaceDir: os.tmpdir(),
      sessionId: "entry-parity-2",
      trigger: "user",
      tools: supplied,
      permissions: PermissionPresets.allowAll(),
    });
    expect(harness2.tools.get("task_write") !== undefined).toBe(true);
    expect(supplied.get("run_tests") !== undefined).toBe(true);
  });

  th.test("task_write: the checklist persists per session and blocks dependents", async () => {
    await withTemp(async (ws) => {
      const harness = new AgentHarness({
        provider: new MockProvider([{ content: "ok" }]),
        workspaceDir: ws,
        sessionId: "todo-session",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      const tool = harness.tools.get("task_write");
      expect(tool !== undefined).toBe(true);

      const out = await tool!.execute(
        {
          tasks: [
            { id: "a", title: "first", status: "completed" },
            { id: "b", title: "second", status: "pending", blockedBy: ["a"] },
            { id: "c", title: "third", status: "pending", blockedBy: ["b"] },
          ],
        },
        // The persistence key is the *tool context* session, which is what the
        // run actually carries — not the harness option.
        { ...ctx(ws), sessionId: "todo-session" },
      );
      // b is unblocked by a; c is still blocked by b — the graph decides, not order.
      expect(out.content).toContain("Ready now: b");
      expect(out.content).not.toContain("Ready now: c");

      const stored = JSON.parse(
        await (await import("node:fs/promises")).readFile(path.join(ws, ".harness", "tasks", "todo-session.json"), "utf8"),
      ) as { tasks: Array<{ id: string; status: string }> };
      expect(stored.tasks.length).toBe(3);
      expect(stored.tasks.find((t) => t.id === "a")?.status).toBe("completed");
    });
  });

  th.test("task_write: a resumed session starts from the plan already on disk", async () => {
    await withTemp(async (ws) => {
      await mkdir(path.join(ws, ".harness", "tasks"), { recursive: true });
      await writeFile(
        path.join(ws, ".harness", "tasks", "resume.json"),
        JSON.stringify({ sessionId: "resume", tasks: [{ id: "a", title: "stored step", status: "pending" }] }),
      );

      const harness = new AgentHarness({
        provider: new MockProvider([{ content: "ok" }]),
        workspaceDir: ws,
        sessionId: "resume",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      // Before the first turn the tracker is empty; a fresh run hydrates it.
      expect(harness.getTaskTracker().list().length).toBe(0);
      await harness.run("continue the plan");
      expect(harness.getTaskTracker().list()[0]?.title).toBe("stored step");
    });
  });

  th.test("run_tests: a failing suite comes back as counts and failing lines, matching the real exit code", async () => {
    await withTemp(async (ws) => {
      // A command whose output speaks this repo's dialect and then fails.
      const command =
        "node -e 'console.log(\"[PASS] a works\");console.log(\"[FAIL] b breaks\");" +
        "console.log(\"AssertionError: expected 1 to be 2\");console.log(\"Tests: 1 passed, 1 failed, 0 skipped (2 total)\");process.exit(1)'";

      const out = await runTestsTool.execute({ command }, ctx(ws));
      expect(out.isError).toBe(true);
      const meta = out.metadata as { exitCode: number; passed?: number; failed?: number; failures: string[] };
      expect(meta.exitCode).toBe(1);
      expect(meta.passed).toBe(1);
      expect(meta.failed).toBe(1);
      expect(meta.failures.some((l) => l.includes("b breaks"))).toBe(true);
      expect(out.content.startsWith("FAIL")).toBe(true);
      expect(out.content).toContain("1 passed, 1 failed");
    });
  });

  th.test("run_tests: a green suite is not an error and carries exit code 0", async () => {
    await withTemp(async (ws) => {
      const command = "node -e 'console.log(\"Tests: 3 passed, 0 failed (3 total)\")'";
      const out = await runTestsTool.execute({ command }, ctx(ws));
      expect(out.isError).toBe(false);
      expect((out.metadata as { exitCode: number }).exitCode).toBe(0);
      expect(out.content).toContain("PASS");
      expect((out.metadata as { failures: string[] }).failures.length).toBe(0);
    });
  });

  th.test("run_tests: detects the project's own test command instead of guessing", async () => {
    await withTemp(async (ws) => {
      // A bare "no test specified" script is not a test command.
      await writeFile(
        path.join(ws, "package.json"),
        JSON.stringify({ name: "x", scripts: { test: "echo \"Error: no test specified\" && exit 1" } }),
      );
      expect(detectTestCommand(ws)).toBe(null);

      await writeFile(
        path.join(ws, "package.json"),
        JSON.stringify({ name: "x", scripts: { test: "node --test tests/" } }),
      );
      expect(detectTestCommand(ws)?.source).toBe("package.json");

      // A repo with no test story at all: refuse rather than run something odd.
      await rm(path.join(ws, "package.json"));
      await mkdir(path.join(ws, "pkg"), { recursive: true });
      await writeFile(path.join(ws, "pkg", "package.json"), JSON.stringify({ scripts: { test: "jest" } }));
      const out = await runTestsTool.execute({}, ctx(ws));
      expect(out.isError).toBe(true);
      expect(out.content).toContain("No test command found");
      expect((out.metadata as { code?: string }).code).toBe("NO_TEST_COMMAND");
    });
  });

  th.test("run_tests: parses the dialects it claims to, and does not invent counts", () => {
    // This repo's runner.
    expect(JSON.stringify(parseTestSummary("Tests: 617 passed, 0 failed, 1 skipped (618 total)"))).toBe(
      JSON.stringify({ passed: 617, failed: 0, skipped: 1 }),
    );
    // node --test.
    expect(parseTestSummary("ℹ pass 5\nℹ fail 1\nℹ skipped 0").passed).toBe(5);
    // pytest / jest / cargo.
    expect(parseTestSummary("1 failed, 2 passed in 0.42s").failed).toBe(1);
    expect(parseTestSummary("Tests: 1 failed, 2 passed, 3 total").passed).toBe(2);
    expect(parseTestSummary("test result: FAILED. 3 passed; 1 failed; 0 ignored").failed).toBe(1);
    // Silence must stay silence: unknown output yields no counts, never zeros.
    expect(parseTestSummary("something went sideways").passed).toBe(undefined);

    const failing = ["[FAIL] one", "AssertionError: nope", "[PASS] ok"];
    expect(extractFailureLines(failing.join("\n")).length).toBe(2);
  });

  th.test("run_tests: goes through the shell gate, so a sensitive path is refused before it runs", async () => {
    await withTemp(async (ws) => {
      // No sensitiveShell grant: the same block `shell` would apply.
      const out = await runTestsTool.execute(
        { command: "cd ~/.ssh && npm test" },
        { ...ctx(ws), sensitiveShell: false },
      );
      expect(out.isError).toBe(true);
      expect(out.content.toLowerCase()).toContain("sensitive");
      // It was refused, not run: nothing suggests a test verdict was produced.
      expect(out.content).not.toContain("PASS `");
    });
  });

  th.test("run_tests: a workspace without a suite tells the model what is missing, not a stack trace", async () => {
    await withTemp(async (ws) => {
      expect(existsSync(ws)).toBe(true);
      const out = await runTestsTool.execute({}, ctx(ws));
      expect(out.isError).toBe(true);
      expect(out.content).toContain("Pass `command` explicitly");
    });
  });
}
