import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentHarness,
  AutomationEngine,
  BackgroundProcessManager,
  BenchmarkRunner,
  BrowserController,
  CheckpointManager,
  CodebaseIndex,
  ContextManager,
  EvalRunner,
  Graders,
  InteractiveTerminal,
  MemoryStore,
  MockProvider,
  OllamaProvider,
  PermissionEngine,
  PermissionPresets,
  PromptToolCallingAdapter,
  SessionStore,
  SwarmCoordinator,
  TaskTracker,
  TestHarness,
  ToolRegistry,
  applySelectedDiffHunks,
  buildEnrichedSystemPrompt,
  codeIntelTool,
  compareBaseline,
  computeUnifiedDiff,
  createBackgroundTools,
  createBrowserTools,
  createBuiltinTools,
  createClaudeAppTools,
  createCodeSearchTool,
  createMemoryTools,
  createNotebookTools,
  createSpy,
  createSubagentTool,
  createTaskTool,
  discoverLocalModelFiles,
  downloadGgufModel,
  estimateUsageCostUsd,
  expect,
  expectToolCalled,
  extractPdfPages,
  formatBenchmarkMatrix,
  formatColoredDiff,
  generateAiCommitMessage,
  generateBenchmarkHtml,
  getGitStatus,
  gitCreateBranch,
  gitCreateWorktree,
  gitListBranches,
  gitListWorktrees,
  gitRemoveWorktree,
  loadHarnessConfig,
  loadWorkspaceRules,
  loadWorkspaceSkills,
  parseDiffHunks,
  parsePageRange,
  parsePromptToolCalls,
  previewToolEditDiff,
  readPdfTool,
  renderBanner,
  resolveCuratedOrUrl,
  resolveSafePath,
  runConfiguredHooks,
  runPostEditDiagnostics,
  runWorkspaceCommand,
  validateArgs,
  withTempWorkspace,
  writeDefaultConfig,
  type EvalSuite,
} from "../src/index.ts";

export async function runAllTests(filter?: string): Promise<number> {
  const th = new TestHarness();
  const { describe, test } = th;

  describe("Software Testing Harness", () => {
    test("expect matchers & spies work", () => {
      const add = createSpy((a: number, b: number) => a + b);
      expect(add(2, 3)).toBe(5);
      expect(add.calls).toEqual([[2, 3]]);
      expect(add.results).toEqual([5]);
      expect("hello world").toContain("world");
      expect("abc123").toMatch(/\d+/);
      expect([1, 2, 3]).toHaveLength(3);
      expect(() => {
        throw new Error("boom");
      }).toThrow("boom");
      expect(42).not.toBe(43);
    });
  });

  describe("ToolRegistry & Builtins", () => {
    test("validates tool JSON Schema arguments", () => {
      const errs = validateArgs(
        {
          type: "object",
          properties: {
            path: { type: "string" },
            count: { type: "integer" },
            mode: { type: "string", enum: ["fast", "full"] },
          },
          required: ["path"],
        },
        { count: 1.5, mode: "invalid" },
      );
      expect(errs.length).toBeGreaterThan(2);
    });

    test("blocks path traversal outside workspace", () => {
      expect(() => resolveSafePath("/tmp/safe-root", "../etc/passwd")).toThrow("escapes workspace");
    });

    test("executes builtin file & grep tools inside temp workspace", async () => {
      await withTempWorkspace({ "src/hello.ts": "export const greeting = 'hi';\n" }, async (dir) => {
        const reg = new ToolRegistry().registerAll(createBuiltinTools());
        const ctx = { workspaceDir: dir, sessionId: "t1", depth: 0, emit: () => {} };

        const readRes = await reg.execute("read_file", { path: "src/hello.ts" }, ctx);
        expect(readRes.isError).toBeFalsy();
        expect(readRes.content).toContain("greeting");

        const editRes = await reg.execute(
          "edit_file",
          { path: "src/hello.ts", target: "'hi'", replacement: "'hello'" },
          ctx,
        );
        expect(editRes.isError).toBeFalsy();

        const grepRes = await reg.execute("grep", { pattern: "hello" }, ctx);
        expect(grepRes.content).toContain("src/hello.ts:1:");

        const listRes = await reg.execute("list_files", {}, ctx);
        expect(listRes.content).toContain("src/hello.ts");
      });
    });

    test("enforces tool execution timeout", async () => {
      const reg = new ToolRegistry().register({
        name: "slow_tool",
        description: "Sleeps too long",
        timeoutMs: 30,
        parameters: { type: "object", properties: {} },
        async execute() {
          await new Promise((r) => setTimeout(r, 200));
          return "done";
        },
      });
      const res = await reg.execute("slow_tool", {}, {
        workspaceDir: process.cwd(),
        sessionId: "t",
        depth: 0,
        emit: () => {},
      });
      expect(res.isError).toBe(true);
      expect(res.content).toContain("timed out");
    });
  });

  describe("PermissionEngine", () => {
    test("evaluates rules, readOnly auto-allow, and session approvals", async () => {
      const prompter = createSpy(() => true);
      const perms = new PermissionEngine({
        rules: [
          {
            tool: "shell",
            action: "deny",
            when: (args) => String(args.command ?? "").includes("rm -rf"),
            reason: "Destructive rm blocked",
          },
        ],
        defaultAction: "ask",
        allowReadOnly: true,
        prompter,
      });

      const readCheck = await perms.check({
        toolName: "read_file",
        args: { path: "a.ts" },
        readOnly: true,
        dangerous: false,
        workspaceDir: "/tmp",
      });
      expect(readCheck.allowed).toBe(true);
      expect(prompter.calls).toHaveLength(0);

      const rmCheck = await perms.check({
        toolName: "shell",
        args: { command: "rm -rf /" },
        readOnly: false,
        dangerous: true,
        workspaceDir: "/tmp",
      });
      expect(rmCheck.allowed).toBe(false);
      expect(rmCheck.reason).toContain("Destructive rm blocked");

      const writeCheck = await perms.check({
        toolName: "write_file",
        args: { path: "x.txt", content: "ok" },
        readOnly: false,
        dangerous: false,
        workspaceDir: "/tmp",
      });
      expect(writeCheck.allowed).toBe(true);
      expect(prompter.calls).toHaveLength(1);

      perms.allowForSession("write_file");
      const writeCheck2 = await perms.check({
        toolName: "write_file",
        args: { path: "y.txt", content: "ok" },
        readOnly: false,
        dangerous: false,
        workspaceDir: "/tmp",
      });
      expect(writeCheck2.allowed).toBe(true);
      expect(prompter.calls).toHaveLength(1);
    });
  });

  describe("ContextManager", () => {
    test("compacts verbose history while preserving recent turns without orphaned tools", async () => {
      const ctx = new ContextManager({ maxTokens: 80, preserveRecent: 2, maxOldToolChars: 40 });
      ctx.add({ role: "user", content: "Read big file" });
      ctx.add({
        role: "assistant",
        content: "Reading...",
        toolCalls: [{ id: "1", name: "read_file", arguments: { path: "big.txt" } }],
      });
      ctx.add({ role: "tool", toolCallId: "1", toolName: "read_file", content: "X".repeat(2000) });
      ctx.add({ role: "assistant", content: "Done reading big file." });
      ctx.add({ role: "user", content: "Now write summary" });
      ctx.add({ role: "assistant", content: "Summary written." });

      expect(ctx.needsCompaction()).toBe(true);
      const info = await ctx.compact(true);
      expect(info.compacted).toBe(true);
      expect(info.afterCount).toBeLessThan(info.beforeCount);
      // First message after compaction should be summary user message, never an orphaned tool message
      const msgs = ctx.getMessages();
      expect(msgs[0]?.role).toBe("user");
      expect(msgs[0]?.content).toContain("Compacted context");
    });
  });

  describe("AgentHarness Core Loop, Sessions & Subagents", () => {
    test("runs multi-turn tool loop, streams events, and persists JSONL sessions", async () => {
      await withTempWorkspace({ "note.txt": "secret=42\n" }, async (dir) => {
        const sessionStore = new SessionStore(path.join(dir, ".sessions"));
        const provider = new MockProvider([
          {
            content: "Checking note.txt",
            toolCalls: [{ id: "tc1", name: "read_file", arguments: { path: "note.txt" } }],
          },
          {
            content: "Updating note.txt",
            toolCalls: [
              {
                id: "tc2",
                name: "edit_file",
                arguments: { path: "note.txt", target: "42", replacement: "99" },
              },
            ],
          },
          { content: "Updated secret from 42 to 99." },
        ]);

        const seenEvents: string[] = [];
        const harness = new AgentHarness({
          provider,
          workspaceDir: dir,
          sessionStore,
          sessionId: "sess-demo",
          permissions: PermissionPresets.allowAll(),
          hooks: {
            onEvent: (ev) => seenEvents.push(ev.type),
          },
        });

        const result = await harness.run("Update secret to 99");
        expect(result.stopReason).toBe("completed");
        expect(result.turns).toBe(3);
        expect(result.output).toContain("99");
        expectToolCalled(result, "read_file", 1);
        expectToolCalled(result, "edit_file", 1);
        expect(seenEvents).toContain("text_delta");
        expect(seenEvents).toContain("tool_end");

        const updated = await readFile(path.join(dir, "note.txt"), "utf8");
        expect(updated).toContain("secret=99");

        // Resume & fork session
        const resumedMsgs = await sessionStore.loadMessages("sess-demo");
        expect(resumedMsgs.length).toBeGreaterThan(4);
        const forked = await sessionStore.fork("sess-demo", "sess-branch");
        expect(forked).toHaveLength(resumedMsgs.length);
      });
    });

    test("supports subagent delegation with readOnly enforcement & depth limit", async () => {
      await withTempWorkspace({ "data.txt": "alpha" }, async (dir) => {
        const tools = new ToolRegistry().registerAll(createBuiltinTools());
        tools.register(
          createSubagentTool({
            parentTools: tools,
            maxDepth: 1,
            createProvider: () =>
              new MockProvider([
                {
                  toolCalls: [
                    {
                      id: "sub_write",
                      name: "write_file",
                      arguments: { path: "blocked.txt", content: "nope" },
                    },
                  ],
                },
                { content: "Write was blocked as expected." },
              ]),
          }),
        );

        const parentProvider = new MockProvider([
          {
            toolCalls: [
              {
                id: "p1",
                name: "spawn_subagent",
                arguments: { role: "Auditor", task: "Try writing a file", readOnly: true },
              },
            ],
          },
          { content: "Subagent finished." },
        ]);

        const harness = new AgentHarness({
          provider: parentProvider,
          workspaceDir: dir,
          tools,
          permissions: PermissionPresets.allowAll(),
        });

        const res = await harness.run("Run read-only auditor");
        expectToolCalled(res, "spawn_subagent", 1);
        expect(res.toolRecords[0]?.output.content).toContain("Write was blocked");
      });
    });
  });

  describe("Local Downloaded Models Support", () => {
    test("PromptToolCallingAdapter parses <tool_call> XML for small local models", async () => {
      const parsed = parsePromptToolCalls(
        'Checking file...\n<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_call>',
      );
      expect(parsed.cleanContent).toBe("Checking file...");
      expect(parsed.toolCalls).toHaveLength(1);
      expect(parsed.toolCalls[0]?.name).toBe("read_file");

      await withTempWorkspace({ "a.txt": "local-model-ok" }, async (dir) => {
        const rawLocal = new MockProvider([
          {
            content:
              'Let me read it.\n<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_call>',
          },
          { content: "File says: local-model-ok" },
        ]);
        const adapter = new PromptToolCallingAdapter(rawLocal);
        const harness = new AgentHarness({
          provider: adapter,
          workspaceDir: dir,
          permissions: PermissionPresets.allowAll(),
        });
        const res = await harness.run("Read a.txt");
        expect(res.output).toContain("local-model-ok");
        expectToolCalled(res, "read_file", 1);
        // Inner provider should receive tools=[] and prompt-injected tool schema
        expect(rawLocal.requests[0]?.tools).toHaveLength(0);
        expect(rawLocal.requests[0]?.systemPrompt).toContain("<tool_call>");
      });
    });

    test("OllamaProvider communicates over /api/chat (streaming + tools) and /api/tags", async () => {
      const mockFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/tags")) {
          return new Response(
            JSON.stringify({ models: [{ name: "qwen2.5-coder:7b", size: 4_500_000_000 }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/chat")) {
          const ndjson = [
            JSON.stringify({ message: { content: "Hello " } }),
            JSON.stringify({
              message: { content: "from Ollama!" },
              prompt_eval_count: 12,
              eval_count: 4,
              done: true,
            }),
          ].join("\n") + "\n";
          return new Response(ndjson, {
            status: 200,
            headers: { "Content-Type": "application/x-ndjson" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const ollama = new OllamaProvider({
        baseUrl: "http://127.0.0.1:11434",
        defaultModel: "qwen2.5-coder:7b",
        fetchImpl: mockFetch,
      });

      const models = await ollama.listModels();
      expect(models[0]?.name).toBe("qwen2.5-coder:7b");

      const harness = new AgentHarness({
        provider: ollama,
        includeBuiltins: false,
      });
      const res = await harness.run("Say hi");
      expect(res.output).toBe("Hello from Ollama!");
      expect(res.usage.totalTokens).toBe(16);
    });

    test("discoverLocalModelFiles finds downloaded .gguf files in custom directories", async () => {
      await withTempWorkspace(
        { "qwen2.5-coder-7b-q4_k_m.gguf": "GGUF-DUMMY-HEADER" },
        async (dir) => {
          const found = await discoverLocalModelFiles([dir]);
          const match = found.find((m) => m.id === "qwen2.5-coder-7b-q4_k_m.gguf");
          expect(match).toBeTruthy();
          expect(match?.source).toBe("gguf-file");
          expect(match?.sizeBytes).toBeGreaterThan(0);
        },
      );
    });

    test("downloadGgufModel resolves curated presets and streams atomic .gguf downloads", async () => {
      const resolved = resolveCuratedOrUrl("qwen2.5-coder-3b");
      expect(resolved.filename).toBe("qwen2.5-coder-3b-instruct-q4_k_m.gguf");
      expect(resolved.url).toContain("huggingface.co");

      await withTempWorkspace({}, async (dir) => {
        const payload = "GGUF-MOCK-WEIGHTS-1234567890";
        const progressEvents: number[] = [];
        const mockFetch = (async () =>
          new Response(payload, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          })) as unknown as typeof fetch;

        const done = await downloadGgufModel({
          url: "https://example.com/test-model.gguf",
          destDir: dir,
          fetchImpl: mockFetch,
          onProgress: (p) => progressEvents.push(p.percent),
        });

        expect(done.filename).toBe("test-model.gguf");
        expect(done.bytes).toBe(payload.length);
        expect(progressEvents[progressEvents.length - 1]).toBe(100);
        expect(await readFile(done.path, "utf8")).toBe(payload);
      });
    });
  });

  describe("EvalRunner & Graders", () => {
    test("runs multi-trial eval suite, grades workspace side effects, and computes baseline diff", async () => {
      const suite: EvalSuite = {
        name: "unit-eval",
        createAgent: ({ workspaceDir }) =>
          new AgentHarness({
            workspaceDir,
            permissions: PermissionPresets.allowAll(),
            provider: new MockProvider([
              {
                toolCalls: [
                  {
                    id: "w1",
                    name: "write_file",
                    arguments: { path: "out.txt", content: "status=OK" },
                  },
                ],
              },
              { content: "Wrote out.txt successfully." },
            ]),
          }),
        cases: [
          {
            id: "write-status",
            prompt: "Write status=OK to out.txt",
            graders: [
              Graders.usedTool("write_file"),
              Graders.fileExists("out.txt"),
              Graders.fileContains("out.txt", "status=OK"),
              Graders.contains("successfully"),
            ],
          },
        ],
      };

      const runner = new EvalRunner();
      const report = await runner.run(suite, { trials: 2 });
      expect(report.passedCases).toBe(1);
      expect(report.passRate).toBe(1);
      expect(report.cases[0]?.trials).toHaveLength(2);

      // Baseline regression check
      const weakerBaseline = structuredClone(report);
      weakerBaseline.meanScore = 0.5;
      weakerBaseline.cases[0]!.meanScore = 0.5;
      const diff = compareBaseline(report, weakerBaseline);
      expect(diff.improved).toEqual(["write-status"]);
      expect(diff.regressed).toHaveLength(0);
    });

    test("BenchmarkRunner compares multiple models and generates matrix + HTML report", async () => {
      const mod = await import("../examples/benchmark-matrix.ts");
      const runner = new BenchmarkRunner();
      const matrix = await runner.run("test-matrix", mod.benchmarkCases, mod.benchmarkTargets);
      expect(matrix.targets).toHaveLength(3);
      expect(matrix.targets[0]?.id).toBe("frontier-mock");
      expect(matrix.targets[0]?.report.passRate).toBe(1);

      const textTable = formatBenchmarkMatrix(matrix);
      expect(textTable).toContain("Frontier Model (Mock)");
      expect(textTable).toContain("Per-Case Breakdown");

      const html = generateBenchmarkHtml(matrix);
      expect(html).toContain("<!doctype html>");
      expect(html).toContain("Benchmark Matrix: test-matrix");
    });
  });

  describe("Production Features: Checkpoints, Parallel Tools, Config & TUI", () => {
    test("auto-checkpoints before mutations, computes diffs, and restores cleanly on undo", async () => {
      await withTempWorkspace({ "code.ts": "export const x = 1;\n" }, async (dir) => {
        const checkpoints = new CheckpointManager(dir);
        const provider = new MockProvider([
          {
            toolCalls: [
              {
                id: "e1",
                name: "edit_file",
                arguments: { path: "code.ts", target: "x = 1", replacement: "x = 42" },
              },
              {
                id: "w1",
                name: "write_file",
                arguments: { path: "extra.txt", content: "temp" },
              },
            ],
          },
          { content: "Edited code.ts and added extra.txt" },
        ]);

        const seenEvents: string[] = [];
        const harness = new AgentHarness({
          provider,
          workspaceDir: dir,
          checkpoints,
          permissions: PermissionPresets.allowAll(),
          hooks: { onEvent: (e) => seenEvents.push(e.type) },
        });

        await harness.run("Update x to 42");
        expect(seenEvents).toContain("checkpoint_created");

        const diffs = await checkpoints.diff();
        expect(diffs).toHaveLength(2);
        const colored = formatColoredDiff(diffs);
        expect(colored).toContain("code.ts");
        expect(colored).toContain("extra.txt");

        const restored = await checkpoints.restore();
        expect(restored.restoredFiles).toBe(1);
        expect(restored.removedFiles).toBe(1);
        expect(await readFile(path.join(dir, "code.ts"), "utf8")).toBe("export const x = 1;\n");
      });
    });

    test("executes multiple read-only tool calls in parallel when parallelTools is enabled", async () => {
      const tools = new ToolRegistry().register({
        name: "slow_read",
        description: "Simulated read latency",
        readOnly: true,
        parameters: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        async execute(args) {
          await new Promise((r) => setTimeout(r, 40));
          return `read:${String(args.id)}`;
        },
      });

      const provider = new MockProvider([
        {
          toolCalls: [
            { id: "1", name: "slow_read", arguments: { id: "a" } },
            { id: "2", name: "slow_read", arguments: { id: "b" } },
            { id: "3", name: "slow_read", arguments: { id: "c" } },
          ],
        },
        { content: "All three read." },
      ]);

      const harness = new AgentHarness({
        provider,
        tools,
        parallelTools: true,
        permissions: PermissionPresets.allowAll(),
      });

      const start = Date.now();
      const res = await harness.run("Read a, b, c");
      const elapsed = Date.now() - start;
      expect(res.toolRecords).toHaveLength(3);
      // 3 x 40ms sequential would take >=120ms; parallel finishes around ~45-85ms
      expect(elapsed).toBeLessThan(115);
    });

    test("loads and writes harness.config.json and renders TUI banner", async () => {
      await withTempWorkspace({}, async (dir) => {
        const cfgPath = await writeDefaultConfig(dir);
        const loaded = await loadHarnessConfig(dir);
        expect(loaded.path).toBe(cfgPath);
        expect(loaded.config.parallelTools).toBe(true);
        expect(loaded.config.checkpoints).toBe(true);

        const banner = renderBanner({
          provider: "ollama",
          model: "qwen2.5-coder:7b",
          sessionId: "sess_1",
          workspaceDir: dir,
          configPath: cfgPath,
        });
        expect(banner).toContain("my-harness");
        expect(banner).toContain("qwen2.5-coder:7b");
      });
    });

    test("SwarmCoordinator runs parallel wave 1 workers and hands board context to wave 2", async () => {
      await withTempWorkspace({ "index.ts": "export const ok = true;\n" }, async (dir) => {
        const events: string[] = [];
        let reviewerPromptSeen = "";

        const swarm = new SwarmCoordinator({
          workspaceDir: dir,
          onEvent: (ev) => events.push(ev.type),
          createProvider: (worker) =>
            new MockProvider((req) => {
              if (worker.id === "reviewer") {
                reviewerPromptSeen = req.systemPrompt ?? "";
                return { content: "Final synthesis complete." };
              }
              return { content: `${worker.role} completed cleanly.` };
            }),
        });

        const out = await swarm.run("Audit codebase");
        expect(out.results).toHaveLength(3);
        expect(out.board).toHaveLength(3);
        expect(reviewerPromptSeen).toContain("Architect completed cleanly.");
        expect(reviewerPromptSeen).toContain("Code Scout completed cleanly.");
        expect(events).toContain("swarm_done");
      });
    });

    test("Skills, Rules & Persistent Memory load, enrich system prompt, and save/recall via tools", async () => {
      await withTempWorkspace(
        {
          "HARNESS.md": "Always keep functions pure.",
          ".harness/rules/security.md": "Never leak secrets.",
          ".harness/skills/audit/SKILL.md":
            "---\nname: audit\ndescription: Security audit workflow\n---\nCheck every input.",
        },
        async (dir) => {
          const rules = await loadWorkspaceRules(dir);
          const skills = await loadWorkspaceSkills(dir);
          expect(rules).toHaveLength(2);
          expect(skills).toHaveLength(1);
          expect(skills[0]?.name).toBe("audit");

          const memStore = new MemoryStore(dir);
          const tools = new ToolRegistry().registerAll(createMemoryTools(memStore));
          const ctx = { workspaceDir: dir, sessionId: "m1", depth: 0, emit: () => {} };

          const saveRes = await tools.execute(
            "memory_save",
            { key: "pkg_manager", value: "bun", tags: ["tooling"] },
            ctx,
          );
          expect(saveRes.isError).toBeFalsy();

          const recallRes = await tools.execute("memory_recall", { query: "bun" }, ctx);
          expect(recallRes.content).toContain("pkg_manager");

          const enriched = await buildEnrichedSystemPrompt("Base prompt.", dir);
          expect(enriched.systemPrompt).toContain("Always keep functions pure.");
          expect(enriched.systemPrompt).toContain("Security audit workflow");
          expect(enriched.systemPrompt).toContain("pkg_manager: bun");
        },
      );
    });

    test("Git helpers, AI commit generator, Terminal runner, and AutomationEngine work end-to-end", async () => {
      await withTempWorkspace({ "hello.txt": "v1\n" }, async (dir) => {
        const init = await runWorkspaceCommand(dir, "git init -b main");
        expect(init.exitCode).toBe(0);

        const st = await getGitStatus(dir);
        expect(st.isRepo).toBe(true);
        expect(st.untracked).toContain("hello.txt");

        const commitRes = await generateAiCommitMessage(
          new MockProvider(() => ({ content: "feat: add hello.txt" })),
          dir,
        );
        expect(commitRes.message).toBe("feat: add hello.txt");

        const auto = new AutomationEngine({ workspaceDir: dir });
        const job = await auto.addJob({
          name: "echo-check",
          enabled: false,
          trigger: { type: "interval", intervalSeconds: 60 },
          action: { type: "command", command: "echo automation-ok" },
        });
        const rec = await auto.runJob(job.id, "test-trigger");
        expect(rec.status).toBe("ok");
        expect(rec.output).toContain("automation-ok");
        expect(auto.listHistory()).toHaveLength(1);
        auto.stopAll();
      });
    });

    test("CodebaseIndex builds BM25 + symbol index and serves code_search tool", async () => {
      await withTempWorkspace(
        {
          "src/auth.ts":
            "export function verifyJwtToken(token: string): boolean {\n  return token.startsWith('jwt_');\n}\n",
          "src/math.ts":
            "export function multiplyNumbers(a: number, b: number): number {\n  return a * b;\n}\n",
        },
        async (dir) => {
          const idx = new CodebaseIndex(dir);
          const stats = await idx.indexWorkspace();
          expect(stats.fileCount).toBe(2);
          expect(stats.chunkCount).toBeGreaterThan(1);

          const reloaded = new CodebaseIndex(dir);
          expect(await reloaded.load()).toBe(true);

          const tools = new ToolRegistry().register(createCodeSearchTool(reloaded));
          const res = await tools.execute(
            "code_search",
            { query: "verifyJwtToken jwt", topK: 3 },
            { workspaceDir: dir, sessionId: "r1", depth: 0, emit: () => {} },
          );
          expect(res.isError).toBeFalsy();
          expect(res.content).toContain("src/auth.ts");
          expect(res.content).toContain("verifyJwtToken");
        },
      );
    });

    test("Live Artifacts tool emits artifact_created event and multimodal attachments flow through AgentHarness", async () => {
      const provider = new MockProvider([
        {
          content: "<think>Creating an SVG badge.</think>",
          toolCalls: [
            {
              id: "art1",
              name: "create_artifact",
              arguments: { title: "Badge", kind: "svg", content: "<svg></svg>" },
            },
          ],
        },
        { content: "Published your SVG artifact!" },
      ]);

      const tools = new ToolRegistry().registerAll(createClaudeAppTools());
      const harness = new AgentHarness({
        provider,
        tools,
        permissions: PermissionPresets.allowAll(),
      });

      const seenTypes: string[] = [];
      for await (const ev of harness.stream("Make an SVG badge", {
        attachments: [{ mimeType: "image/png", dataBase64: "iVBORw0KGgo=", name: "ref.png" }],
      })) {
        seenTypes.push(ev.type);
      }

      expect(seenTypes).toContain("artifact_created");
      expect(provider.requests[0]?.messages[0]?.attachments).toHaveLength(1);
    });

    test("multi_edit applies batch edits atomically with unified diff and previewToolEditDiff previews before approval", async () => {
      await withTempWorkspace({ "app.ts": "const a = 1;\nconst b = 2;\n" }, async (dir) => {
        const preview = await previewToolEditDiff(dir, "multi_edit", {
          path: "app.ts",
          edits: [
            { target: "a = 1", replacement: "a = 10" },
            { target: "b = 2", replacement: "b = 20" },
          ],
        });
        expect(preview?.diff).toContain("-const a = 1;");
        expect(preview?.diff).toContain("+const a = 10;");

        const reg = new ToolRegistry().registerAll(createBuiltinTools());
        const res = await reg.execute(
          "multi_edit",
          {
            path: "app.ts",
            edits: [
              { target: "a = 1", replacement: "a = 10" },
              { target: "b = 2", replacement: "b = 20" },
            ],
          },
          { workspaceDir: dir, sessionId: "me1", depth: 0, emit: () => {} },
        );
        expect(res.isError).toBeFalsy();
        expect(res.content).toContain("+const b = 20;");
        expect(await readFile(path.join(dir, "app.ts"), "utf8")).toBe("const a = 10;\nconst b = 20;\n");
      });
    });

    test("TaskTracker, BackgroundProcessManager, CLAUDE.md, pattern permission rules & cost estimator work", async () => {
      await withTempWorkspace({ "CLAUDE.md": "Always use Bun for tests." }, async (dir) => {
        const rules = await loadWorkspaceRules(dir);
        expect(rules[0]?.name).toBe("CLAUDE.md");

        const perms = new PermissionEngine({
          rules: [
            { tool: "shell", pattern: "npm test", action: "allow" },
            { tool: "shell", pattern: "rm -rf", action: "deny", reason: "Blocked" },
          ],
          defaultAction: "ask",
        });
        const okTest = await perms.check({
          toolName: "shell",
          args: { command: "npm test -- --watch" },
          readOnly: false,
          dangerous: true,
          workspaceDir: dir,
        });
        expect(okTest.allowed).toBe(true);
        const badRm = await perms.check({
          toolName: "shell",
          args: { command: "rm -rf /tmp/x" },
          readOnly: false,
          dangerous: true,
          workspaceDir: dir,
        });
        expect(badRm.allowed).toBe(false);

        const tracker = new TaskTracker();
        const bg = new BackgroundProcessManager();
        const tools = new ToolRegistry()
          .register(createTaskTool(tracker))
          .registerAll(createBackgroundTools(bg));

        const emitted: string[] = [];
        await tools.execute(
          "task_write",
          { tasks: [{ title: "Step 1", status: "completed" }, { title: "Step 2", status: "in_progress" }] },
          { workspaceDir: dir, sessionId: "t1", depth: 0, emit: (e) => emitted.push(e.type) },
        );
        expect(emitted).toContain("tasks_updated");
        expect(tracker.list()).toHaveLength(2);

        const startRes = await tools.execute(
          "run_background",
          { command: "echo bg-hello && sleep 0.05" },
          { workspaceDir: dir, sessionId: "t1", depth: 0, emit: () => {} },
        );
        expect(startRes.isError).toBeFalsy();
        await new Promise((r) => setTimeout(r, 120));
        expect(bg.list()).toHaveLength(1);
        bg.stopAll();

        const cost = estimateUsageCostUsd(
          { inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000, cacheReadTokens: 500_000 },
          "anthropic",
          "claude-sonnet-4",
        );
        expect(cost).toBeGreaterThan(2);
        expect(estimateUsageCostUsd({ inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 }, "local-gguf")).toBe(0);
      });
    });

    test("InteractiveTerminal runs stateful shell commands in workspace and streams output", async () => {
      await withTempWorkspace({ "sub/marker.txt": "ok\n" }, async (dir) => {
        const term = new InteractiveTerminal(dir);
        let received = "";
        const unsub = term.subscribe((chunk) => {
          received += chunk;
        });

        term.writeCommand("cd sub && ls");
        await new Promise((r) => setTimeout(r, 250));
        expect(received).toContain("marker.txt");

        unsub();
        term.close();
      });
    });

    test("Browser tools register cleanly and AgentHarness forwards tool screenshots to vision models", async () => {
      await withTempWorkspace({}, async (dir) => {
        const browser = new BrowserController(dir);
        const browserTools = createBrowserTools(browser);
        expect(browserTools.map((t) => t.name)).toContain("browser_navigate");
        expect(browserTools.map((t) => t.name)).toContain("browser_screenshot");

        // Verify AgentHarness forwards tool-captured screenshot attachments to the next LLM turn
        const mockShotTool = new ToolRegistry().register({
          name: "browser_screenshot",
          description: "Mock screenshot",
          readOnly: true,
          parameters: { type: "object", properties: {} },
          execute() {
            return {
              content: "Captured screenshot",
              metadata: {
                attachment: {
                  kind: "image",
                  mimeType: "image/png",
                  dataBase64: "iVBORw0KGgo=",
                  name: "browser.png",
                },
              },
            };
          },
        });

        const provider = new MockProvider([
          { toolCalls: [{ id: "b1", name: "browser_screenshot", arguments: {} }] },
          { content: "I see the rendered page clearly!" },
        ]);

        const harness = new AgentHarness({
          provider,
          tools: mockShotTool,
          permissions: PermissionPresets.allowAll(),
        });
        const res = await harness.run("Check the browser page visually");
        expect(res.output).toContain("rendered page");
        // Second LLM call should contain the injected screenshot attachment!
        const secondReqMsgs = provider.requests[1]?.messages ?? [];
        const imgMsg = secondReqMsgs.find((m) => m.attachments && m.attachments.length > 0);
        expect(imgMsg).toBeTruthy();
        expect(imgMsg?.attachments?.[0]?.mimeType).toBe("image/png");
      });
    });

    test("PDF support: parsePageRange, extractPdfPages, read_pdf tool, and read_file on .pdf files", async () => {
      expect(parsePageRange("1-2,4", 5)).toEqual([1, 2, 4]);
      const syntheticPdf = Buffer.from(
        "%PDF-1.4\n" +
          "1 0 obj << /Type /Page >> endobj\n" +
          "2 0 obj << /Length 44 >>\nstream\nBT /F1 12 Tf (Hello Harness PDF Page 1) Tj ET\nendstream\nendobj\n" +
          "3 0 obj << /Type /Page >> endobj\n" +
          "4 0 obj << /Length 44 >>\nstream\nBT /F1 12 Tf (Second Page Quarterly Metrics) Tj ET\nendstream\nendobj\n" +
          "%%EOF\n",
        "latin1",
      );

      const parsed = await extractPdfPages(syntheticPdf, "2");
      expect(parsed.pageCount).toBe(2);
      expect(parsed.selectedPages).toEqual([2]);
      expect(parsed.text).toContain("Second Page Quarterly Metrics");
      expect(parsed.text).not.toContain("Hello Harness PDF Page 1");

      await withTempWorkspace({}, async (dir) => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(path.join(dir, "report.pdf"), syntheticPdf);
        const tools = new ToolRegistry().registerAll(createBuiltinTools()).register(readPdfTool);
        const ctx = { workspaceDir: dir, sessionId: "pdf1", depth: 0, emit: () => {} };

        const r1 = await tools.execute("read_pdf", { source: "report.pdf", pages: "1-2" }, ctx);
        expect(r1.isError).toBeFalsy();
        expect(r1.content).toContain("Hello Harness PDF Page 1");
        expect(r1.content).toContain("Second Page Quarterly Metrics");
        expect((r1.metadata?.attachment as { mimeType?: string })?.mimeType).toBe("application/pdf");

        const r2 = await tools.execute("read_file", { path: "report.pdf" }, ctx);
        expect(r2.isError).toBeFalsy();
        expect(r2.content).toContain("Hello Harness PDF Page 1");
      });
    });

    test("Jupyter notebook tools read, edit, and execute .ipynb cells", async () => {
      const sampleNb = JSON.stringify(
        {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: { kernelspec: { language: "javascript" } },
          cells: [
            { cell_type: "markdown", metadata: {}, source: ["# Demo Notebook\n"] },
            { cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: ["console.log(6 * 7);\n"] },
          ],
        },
        null,
        2,
      );

      await withTempWorkspace({ "demo.ipynb": sampleNb }, async (dir) => {
        const tools = new ToolRegistry().registerAll(createNotebookTools());
        const ctx = { workspaceDir: dir, sessionId: "nb1", depth: 0, emit: () => {} };

        const rd = await tools.execute("notebook_read", { path: "demo.ipynb" }, ctx);
        expect(rd.isError).toBeFalsy();
        expect(rd.content).toContain("console.log(6 * 7)");

        const ed = await tools.execute(
          "notebook_edit",
          { path: "demo.ipynb", action: "replace", cellIndex: 1, source: "console.log(21 * 2);" },
          ctx,
        );
        expect(ed.isError).toBeFalsy();

        const run = await tools.execute("notebook_run", { path: "demo.ipynb", cellIndex: 1 }, ctx);
        expect(run.isError).toBeFalsy();
        expect(run.content).toContain("42");

        const saved = JSON.parse(await readFile(path.join(dir, "demo.ipynb"), "utf8")) as {
          cells: Array<{ outputs?: Array<{ text?: string[] }> }>;
        };
        expect(saved.cells[1]?.outputs?.[0]?.text?.join("")).toContain("42");
      });
    });

    test("Post-edit diagnostics, code_intel, lifecycle hooks, and hunk-by-hunk diff approval work", async () => {
      await withTempWorkspace(
        {
          "src/calc.ts": "export function computeTotal(x: number) {\n  return x + 1;\n}\n",
          "src/main.ts": "import { computeTotal } from './calc.ts';\nconsole.log(computeTotal(5));\n",
          "bad.json": "{ broken json",
        },
        async (dir) => {
          const badDiag = await runPostEditDiagnostics(dir, "bad.json");
          expect(badDiag?.ok).toBe(false);
          const okDiag = await runPostEditDiagnostics(dir, "src/calc.ts");
          expect(okDiag?.ok).toBe(true);

          const tools = new ToolRegistry().register(codeIntelTool);
          const ctx = { workspaceDir: dir, sessionId: "ci1", depth: 0, emit: () => {} };
          const defRes = await tools.execute(
            "code_intel",
            { action: "definition", symbol: "computeTotal" },
            ctx,
          );
          expect(defRes.content).toContain("src/calc.ts:1:");

          const refRes = await tools.execute(
            "code_intel",
            { action: "references", symbol: "computeTotal" },
            ctx,
          );
          expect(refRes.content).toContain("src/main.ts:2:");

          const hookOut = await runConfiguredHooks(
            dir,
            [{ event: "after_edit", match: ".ts", command: "echo hook-fired" }],
            "after_edit",
            "src/calc.ts",
          );
          expect(hookOut).toHaveLength(1);
          expect(hookOut[0]?.output).toContain("hook-fired");

          // Verify piece-by-piece hunk selection applies ONLY selected hunks
          const before = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10";
          const after = "LINE1_NEW\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nLINE10_NEW";
          const diff = computeUnifiedDiff("f.txt", before, after);
          const hunks = parseDiffHunks(diff);
          expect(hunks.length).toBe(2);
          const onlyFirst = applySelectedDiffHunks(before, diff, [0]);
          expect(onlyFirst).toContain("LINE1_NEW");
          expect(onlyFirst).toContain("line10");
          expect(onlyFirst).not.toContain("LINE10_NEW");
        },
      );
    });

    test("Git branches and parallel worktrees create, list, and clean up properly", async () => {
      await withTempWorkspace({ "README.md": "# Test\n" }, async (dir) => {
        await runWorkspaceCommand(dir, "git init -b main");
        await runWorkspaceCommand(dir, 'git config user.email "test@example.com"');
        await runWorkspaceCommand(dir, 'git config user.name "Harness Test"');
        await runWorkspaceCommand(dir, 'git add -A && git commit -m "init"');

        const br = await gitCreateBranch(dir, "feat/demo", false);
        expect(br.ok).toBe(true);
        const list = await gitListBranches(dir);
        expect(list.branches).toContain("main");
        expect(list.branches).toContain("feat/demo");

        const wtPath = path.join(dir, ".tmp-wt-exp");
        const created = await gitCreateWorktree(dir, "exp-wt", wtPath);
        expect(created.ok).toBe(true);
        const wts = await gitListWorktrees(dir);
        expect(wts.some((w) => w.branch === "exp-wt")).toBe(true);

        const removed = await gitRemoveWorktree(dir, wtPath);
        expect(removed.ok).toBe(true);
      });
    });
  });

  const summary = await th.run({ filter });
  return summary.failed;
}

if (import.meta.main || process.argv[1]?.endsWith("tests/run.ts")) {
  const filter = process.argv[2];
  runAllTests(filter).then((failed) => {
    if (failed > 0) process.exitCode = 1;
  });
}
