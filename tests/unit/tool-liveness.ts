import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentHarness } from "../../src/agent/harness.ts";
import { PermissionEngine, PermissionPresets } from "../../src/agent/permissions.ts";
import { MockProvider } from "../../src/agent/providers/mock.ts";
import { createBuiltinTools } from "../../src/agent/tools/builtins.ts";
import { readPdfTool } from "../../src/agent/tools/pdf.ts";
import { readArchiveTool, readDocumentTool, readMediaTool } from "../../src/agent/tools/documents.ts";
import { ToolRegistry } from "../../src/agent/tools/registry.ts";
import { createClaudeAppTools } from "../../src/agent/tools/web.ts";
import { createTaskTool, TaskTracker } from "../../src/agent/tasks.ts";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import type { AgentEvent } from "../../src/agent/types.ts";

/**
 * A floor proves a tool is *present*. This proves it is *alive*.
 *
 * The approval store was present on every surface and still dead: nothing read
 * it, and a token issued in the dashboard could never be spent by the agent
 * process. Presence is a schema check; liveness is a turn that calls the tool and
 * an effect that can be observed afterwards — a byte on disk, an event on the
 * stream, a process that actually ran.
 *
 * One assertion per tool in the core tier, driven through a real `AgentHarness`
 * (not `tool.execute` directly) so the path includes dispatch, permission
 * evaluation, tool-record capture and result formatting. The chat tier gets the
 * same treatment for the tools its prompt promises.
 */

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-live-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });

type Records = Array<{ call: { name: string }; output: { isError?: boolean; content: string }; approved: boolean }>;

const named = (records: Records, name: string) => records.find((r) => r.call.name === name);

function turnThrowsOnError(records: Records, name: string) {
  const record = named(records, name);
  if (!record) throw new Error(`${name} was never called`);
  if (record.output.isError) throw new Error(`${name} failed on its turn: ${record.output.content}`);
  return record.output;
}

export function register(th: TestHarness): void {
  th.test("liveness: core file tools read, write, edit, list and grep through a real turn", async () => {
    await withTemp(async (ws) => {
      const provider = new MockProvider([
        { toolCalls: [call("1", "write_file", { path: "notes.txt", content: "alpha marker\n" })] },
        { toolCalls: [call("2", "read_file", { path: "notes.txt" })] },
        { toolCalls: [call("3", "edit_file", { path: "notes.txt", target: "alpha", replacement: "beta" })] },
        { toolCalls: [call("4", "list_files", { dir: "." })] },
        { toolCalls: [call("5", "grep", { pattern: "beta", path: "." })] },
        { content: "all five done" },
      ]);
      const harness = new AgentHarness({
        provider,
        workspaceDir: ws,
        sessionId: "live-core",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      const result = await harness.run("exercise the file tools");
      const records = result.toolRecords;

      // Effects on disk, not just tool contents.
      expect(existsSync(path.join(ws, "notes.txt"))).toBe(true);
      expect(await readFile(path.join(ws, "notes.txt"), "utf8")).toBe("beta marker\n");
      expect(turnThrowsOnError(records, "read_file").content).toContain("alpha marker");
      expect(turnThrowsOnError(records, "list_files").content).toContain("notes.txt");
      expect(turnThrowsOnError(records, "grep").content).toContain("beta");
    });
  });

  th.test("liveness: shell and run_tests actually execute and report a real exit status", async () => {
    await withTemp(async (ws) => {
      await writeFile(path.join(ws, "package.json"), JSON.stringify({ scripts: { test: "node suite.js" } }));
      await writeFile(path.join(ws, "suite.js"), "console.log('Tests: 2 passed, 0 failed (2 total)');\n");
      const provider = new MockProvider([
        { toolCalls: [call("1", "run_shell", { command: "echo shell-alive" })] },
        { toolCalls: [call("2", "run_tests", {})] },
        { content: "verified" },
      ]);
      const harness = new AgentHarness({
        provider,
        workspaceDir: ws,
        sessionId: "live-exec",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      const result = await harness.run("run the shell and the suite");
      expect(turnThrowsOnError(result.toolRecords, "run_shell").content).toContain("shell-alive");

      const tests = turnThrowsOnError(result.toolRecords, "run_tests");
      expect(tests.content).toContain("PASS");
      expect(tests.content).toContain("2 passed");
      // The declared command was resolved and run, not guessed.
      expect((tests.metadata as { command?: string; exitCode?: number }).exitCode).toBe(0);
      expect((tests.metadata as { command?: string }).command).toBe("npm test --silent");

      // And a failing suite reaches the model as an error, not a shrug.
      await writeFile(path.join(ws, "suite.js"), "console.log('[FAIL] broken');console.log('Tests: 1 passed, 1 failed');process.exit(1);\n");
      const failing = new AgentHarness({
        provider: new MockProvider([{ toolCalls: [call("1", "run_tests", { command: "node suite.js" })] }, { content: "seen" }]),
        workspaceDir: ws,
        sessionId: "live-exec-fail",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      const failRun = await failing.run("run it again");
      const failRecord = failRun.toolRecords[0]!;
      expect(failRecord.output.isError).toBe(true);
      expect((failRecord.output.metadata as { exitCode?: number }).exitCode).toBe(1);
    });
  });

  th.test("liveness: task_write reaches disk through a turn, not only when called directly", async () => {
    await withTemp(async (ws) => {
      const harness = new AgentHarness({
        provider: new MockProvider([
          {
            toolCalls: [
              call("1", "task_write", {
                tasks: [
                  { id: "a", title: "investigate", status: "completed" },
                  { id: "b", title: "fix", status: "in_progress" },
                ],
              }),
            ],
          },
          { content: "tracked" },
        ]),
        workspaceDir: ws,
        sessionId: "live-tasks",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      await harness.run("plan the work");
      const stored = path.join(ws, ".harness", "tasks", "live-tasks.json");
      expect(existsSync(stored)).toBe(true);
      const parsed = JSON.parse(await readFile(stored, "utf8")) as { tasks: Array<{ title: string; status: string }> };
      expect(parsed.tasks.length).toBe(2);
      expect(parsed.tasks[1]?.status).toBe("in_progress");
    });
  });

  th.test("liveness: tool_search activation changes what the model can see next", async () => {
    await withTemp(async (ws) => {
      const harness = new AgentHarness({
        provider: new MockProvider([
          { toolCalls: [call("1", "tool_search", { query: "chart" })] },
          { content: "searched" },
        ]),
        workspaceDir: ws,
        sessionId: "live-search",
        trigger: "user",
        permissions: PermissionPresets.allowAll(),
      });
      // Register a tool the first turn cannot see, so activation is the only way
      // to reach it — the same shape as the deferred catalog.
      harness.tools.register({
        name: "create_chart",
        description: "Build a chart",
        readOnly: true,
        parameters: { type: "object", properties: {} },
        execute: () => ({ content: "chart" }),
      });
      harness.tools.markDeferred(["create_chart"]);
      const before = harness.tools.toProviderSpecs().map((s) => s.name);
      expect(before.includes("create_chart")).toBe(false);

      await harness.run("find the chart tool");
      const after = harness.tools.toProviderSpecs().map((s) => s.name);
      expect(after.includes("create_chart")).toBe(true);
    });
  });

  th.test("liveness: the chat surface can fetch a page and publish an artifact", async () => {
    await withTemp(async (ws) => {
      // A real loopback server: the chat prompt promises web reach, so the check
      // is a fetch that returns bytes, not a schema field.
      const server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>chat-liveness-page</h1></body></html>");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;

      try {
        const chatTools = new ToolRegistry()
          .registerAll(createClaudeAppTools())
          .registerAll([readPdfTool, readDocumentTool, readArchiveTool, readMediaTool])
          .register(createTaskTool(new TaskTracker()));

        const events: AgentEvent[] = [];
        const harness = new AgentHarness({
          provider: new MockProvider([
            { toolCalls: [call("1", "fetch_url", { url: `http://127.0.0.1:${port}/` })] },
            {
              toolCalls: [
                call("2", "create_artifact", { title: "Badge", kind: "svg", content: "<svg>chat</svg>" }),
              ],
            },
            { content: "chat verified" },
          ]),
          workspaceDir: ws,
          sessionId: "live-chat",
          trigger: "user",
          tools: chatTools,
          capabilityFloor: "chat",
          surface: "dashboard chat session",
          egressPolicy: { mode: "allowlist", allowedDomains: ["127.0.0.1"], allowLocal: true },
          permissions: PermissionPresets.allowAll(),
        });

        const stream = harness.stream("read the page and publish a badge");
        let final: { toolRecords: Records } | undefined;
        while (true) {
          const step = await stream.next();
          if (step.done) {
            final = step.value as unknown as { toolRecords: Records };
            break;
          }
          events.push(step.value);
        }

        // The fetched bytes reached the model as a tool result…
        expect(turnThrowsOnError(final!.toolRecords, "fetch_url").content).toContain("chat-liveness-page");
        // …and publishing an artifact reached the stream, not just the tool.
        expect(events.some((e) => e.type === "artifact_created")).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  th.test("liveness: a read-only surface can read but its write path is refused, not merely absent", async () => {
    await withTemp(async (ws) => {
      await writeFile(path.join(ws, "input.txt"), "read-only-visible\n");
      const harness = new AgentHarness({
        provider: new MockProvider([
          { toolCalls: [call("1", "read_file", { path: "input.txt" })] },
          { toolCalls: [call("2", "write_file", { path: "output.txt", content: "should not exist\n" })] },
          { content: "done" },
        ]),
        workspaceDir: ws,
        sessionId: "live-readonly",
        trigger: "user",
        capabilityFloor: "readonly",
        surface: "read-only child",
        // Even with a permissive registry, a read-only *engine* is what refuses.
        tools: new ToolRegistry().registerAll(createBuiltinTools()),
        permissions: PermissionPresets.readOnly(),
      });
      const result = await harness.run("read then try to write");
      expect(turnThrowsOnError(result.toolRecords, "read_file").content).toContain("read-only-visible");
      expect(existsSync(path.join(ws, "output.txt"))).toBe(false);
      const write = named(result.toolRecords, "write_file");
      expect(write?.output.isError).toBe(true);
    });
  });

  th.test("liveness: an ask-mode engine stops a write and records the denial instead of pretending", async () => {
    await withTemp(async (ws) => {
      const harness = new AgentHarness({
        provider: new MockProvider([
          { toolCalls: [call("1", "write_file", { path: "denied.txt", content: "nope\n" })] },
          { content: "blocked" },
        ]),
        workspaceDir: ws,
        sessionId: "live-ask",
        trigger: "user",
        permissions: new PermissionEngine({ defaultAction: "ask", allowReadOnly: true }),
      });
      const result = await harness.run("write without approval");
      expect(existsSync(path.join(ws, "denied.txt"))).toBe(false);
      const denied = result.toolRecords[0]!;
      expect(denied.output.isError).toBe(true);
      // The refusal has to be legible to the model, not a silent no-op.
      expect(denied.output.content.toLowerCase()).toMatch(/approval|denied|permission/);
    });
  });
}
