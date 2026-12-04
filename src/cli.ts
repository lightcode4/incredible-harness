#!/usr/bin/env bun
import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  AgentHarness,
  AnthropicProvider,
  AutomationEngine,
  CURATED_GGUF_MODELS,
  CheckpointManager,
  CodebaseIndex,
  CrashResilientMemory,
  GeminiProvider,
  LocalGgufProvider,
  getBundledModelsDir,
  LocalProviders,
  McpStdioClient,
  MemoryStore,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  PermissionPresets,
  PromptToolCallingAdapter,
  SessionStore,
  SwarmCoordinator,
  ToolRegistry,
  buildEnrichedSystemPrompt,
  configRulesToPermissionRules,
  createBuiltinTools,
  createClaudeAppTools,
  createCodeSearchTool,
  createEcosystemTools,
  createFfmpegTools,
  createMemoryTools,
  createRepomixTools,
  createRichMediaTools,
  createShowYourWorkTools,
  createSkillTools,
  createSkillRouterTools,
  createSubagentTool,
  createTypstTools,
  renderOpenUiTool,
  readArchiveTool,
  readDocumentTool,
  readMediaTool,
  readPdfTool,
  discoverLocalModelFiles,
  downloadGgufModel,
  loadHarnessConfig,
  resolveRuntimeProfile,
  loadWorkspaceRules,
  wireFfmpegIntoProcessEnv,
  loadWorkspaceSkills,
  preprocessPromptWithCommandsAndMentions,
  probeLocalServers,
  resolveCuratedOrUrl,
  startAgentGateway,
  writeDefaultConfig,
  type HarnessConfig,
  type LLMProvider,
} from "./agent/index.ts";
import {
  BenchmarkRunner,
  EvalRunner,
  compareBaseline,
  formatBenchmarkMatrix,
  formatSuiteReport,
  generateBenchmarkHtml,
  loadBaseline,
  saveBaseline,
  type EvalSuite,
} from "./eval/index.ts";
import { withTempWorkspace } from "./testing/index.ts";
import {
  ansi,
  formatColoredDiff,
  renderBanner,
  renderStatusBar,
  startDashboardServer,
} from "./ui/index.ts";

interface CliFlags {
  provider?: string;
  model?: string;
  modelPath?: string;
  baseUrl?: string;
  modelsDir?: string;
  promptTools: boolean;
  workspace: string;
  workspaceExplicit: boolean;
  host?: string;
  session?: string;
  autoApprove: boolean;
  plan: boolean;
  json: boolean;
  trials: number;
  port: number;
  htmlOut?: string;
  saveBaseline?: string;
  compareBaseline?: string;
}

function parseArgs(argv: string[]): { command: string; positional: string[]; flags: CliFlags } {
  const command = argv[0] ?? "help";
  const positional: string[] = [];
  const flags: CliFlags = {
    promptTools: false,
    workspace: process.cwd(),
    workspaceExplicit: false,
    autoApprove: false,
    plan: false,
    json: false,
    trials: 1,
    port: 4310,
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--provider" && argv[i + 1]) flags.provider = argv[++i]!;
    else if (arg === "--model" && argv[i + 1]) flags.model = argv[++i]!;
    else if (arg === "--model-path" && argv[i + 1]) flags.modelPath = argv[++i]!;
    else if (arg === "--base-url" && argv[i + 1]) flags.baseUrl = argv[++i]!;
    else if (arg === "--models-dir" && argv[i + 1]) flags.modelsDir = argv[++i]!;
    else if (arg === "--prompt-tools") flags.promptTools = true;
    else if (arg === "--workspace" && argv[i + 1]) {
      flags.workspace = path.resolve(argv[++i]!);
      flags.workspaceExplicit = true;
    }
    else if (arg === "--host" && argv[i + 1]) flags.host = argv[++i]!;
    else if (arg === "--session" && argv[i + 1]) flags.session = argv[++i]!;
    else if (arg === "--auto-approve" || arg === "-y") flags.autoApprove = true;
    else if (arg === "--plan") flags.plan = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--trials" && argv[i + 1]) flags.trials = Number(argv[++i]) || 1;
    else if (arg === "--port" && argv[i + 1]) flags.port = Number(argv[++i]) || 4310;
    else if (arg === "--html" && argv[i + 1]) flags.htmlOut = argv[++i]!;
    else if (arg === "--save-baseline" && argv[i + 1]) flags.saveBaseline = argv[++i]!;
    else if (arg === "--compare" && argv[i + 1]) flags.compareBaseline = argv[++i]!;
    else positional.push(arg);
  }

  return { command, positional, flags };
}

function resolveProvider(
  flags: CliFlags,
  config: HarnessConfig,
): { provider: LLMProvider; cleanup: () => void } {
  let cleanup = () => {};
  const promptTools = flags.promptTools || Boolean(config.promptToolCalling);
  const model = flags.model ?? config.model;
  const baseUrl = flags.baseUrl ?? config.baseUrl;
  const modelPath = flags.modelPath ?? config.modelPath;
  const providerChoice = (flags.provider ?? config.provider ?? process.env.HARNESS_PROVIDER ?? "auto").toLowerCase();

  const wrap = (p: LLMProvider): { provider: LLMProvider; cleanup: () => void } => ({
    provider: promptTools ? new PromptToolCallingAdapter(p) : p,
    cleanup,
  });

  if (modelPath) {
    const gguf = new LocalGgufProvider({ modelPath, promptToolCalling: promptTools });
    cleanup = () => gguf.close();
    return { provider: gguf, cleanup };
  }

  if (providerChoice === "ollama") {
    return { provider: LocalProviders.ollama({ baseUrl, defaultModel: model, promptToolCalling: promptTools }), cleanup };
  }
  if (providerChoice === "lmstudio" || providerChoice === "lm-studio") {
    return { provider: LocalProviders.lmStudio({ baseUrl, model, promptToolCalling: promptTools }), cleanup };
  }
  if (providerChoice === "llamacpp" || providerChoice === "llama.cpp") {
    return { provider: LocalProviders.llamaCppServer({ baseUrl, model, promptToolCalling: promptTools }), cleanup };
  }
  if (providerChoice === "mlx") {
    return { provider: LocalProviders.mlx({ baseUrl, model, promptToolCalling: promptTools }), cleanup };
  }
  if (providerChoice === "vllm") {
    return { provider: LocalProviders.vllm({ baseUrl, model, promptToolCalling: promptTools }), cleanup };
  }
  if (providerChoice === "local") {
    return wrap(new OpenAIProvider({ baseUrl: baseUrl ?? "http://127.0.0.1:8080/v1", apiKey: "local", defaultModel: model ?? "local-model" }));
  }
  if (providerChoice === "openai") return wrap(new OpenAIProvider({ baseUrl, defaultModel: model }));
  if (providerChoice === "anthropic") return wrap(new AnthropicProvider({ baseUrl, defaultModel: model }));
  if (providerChoice === "gemini") return wrap(new GeminiProvider({ baseUrl, defaultModel: model }));
  if (providerChoice === "mock") {
    return wrap(
      new MockProvider((req) => {
        const last = req.messages[req.messages.length - 1];
        return {
          content: `[MockProvider] Received ${req.messages.length} message(s). Last input: "${last?.content.slice(0, 100) ?? ""}"`,
        };
      }),
    );
  }

  if (process.env.ANTHROPIC_API_KEY) return wrap(new AnthropicProvider({ baseUrl, defaultModel: model }));
  if (process.env.OPENAI_API_KEY) return wrap(new OpenAIProvider({ baseUrl, defaultModel: model }));
  if (process.env.GEMINI_API_KEY) return wrap(new GeminiProvider({ baseUrl, defaultModel: model }));
  if (process.env.OLLAMA_HOST || process.env.OLLAMA_MODEL) {
    return { provider: LocalProviders.ollama({ baseUrl, defaultModel: model, promptToolCalling: promptTools }), cleanup };
  }

  // Packaged builds ship an offline model: use it before falling back to the mock provider.
  const bundledDir = getBundledModelsDir();
  if (bundledDir && existsSync(bundledDir)) {
    const bundledModel = readdirSync(bundledDir)
      .filter((n) => n.toLowerCase().endsWith(".gguf") && !/mmproj/i.test(n))
      .sort()[0];
    if (bundledModel) {
      const gguf = new LocalGgufProvider({ modelPath: path.join(bundledDir, bundledModel), promptToolCalling: true });
      cleanup = () => gguf.close();
      return { provider: gguf, cleanup };
    }
  }

  console.error(
    "[harness] No API key or local provider specified. Use --provider ollama|lmstudio|llamacpp|mlx or --model-path <file.gguf>. Falling back to MockProvider.",
  );
  return resolveProvider({ ...flags, provider: "mock" }, config);
}

async function attachMcpServers(
  tools: ToolRegistry,
  config: HarnessConfig,
): Promise<McpStdioClient[]> {
  const clients: McpStdioClient[] = [];
  for (const srv of config.mcpServers ?? []) {
    try {
      const client = new McpStdioClient(srv);
      await client.connect();
      const mcpTools = await client.loadTools();
      tools.registerAll(mcpTools);
      clients.push(client);
    } catch (err) {
      console.error(
        `[mcp] Failed to connect "${srv.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return clients;
}

function formatBytes(bytes?: number): string {
  if (!bytes) return "";
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return ` (${gb.toFixed(2)} GB)`;
  return ` (${(bytes / 1024 ** 2).toFixed(0)} MB)`;
}

async function runModelsDiscovery(flags: CliFlags): Promise<void> {
  const extraDirs = flags.modelsDir ? [flags.modelsDir] : [];
  const [servers, files] = await Promise.all([
    probeLocalServers(),
    discoverLocalModelFiles(extraDirs),
  ]);

  if (flags.json) {
    console.log(JSON.stringify({ servers, files }, null, 2));
    return;
  }

  console.log(ansi.bold("=== Running Local Inference Servers ==="));
  for (const s of servers) {
    const status = s.online ? ansi.green("ONLINE ") : ansi.dim("offline");
    console.log(`  [${status}] ${s.name.padEnd(16)} ${s.baseUrl}`);
    for (const m of s.models) console.log(`            -> ${ansi.cyan(m)}`);
  }

  console.log("\n" + ansi.bold("=== Locally Downloaded Models on Disk ==="));
  if (files.length === 0) {
    console.log("  (none found in ~/.ollama, ~/.lmstudio, ~/.cache/huggingface, or ~/models)");
    console.log("  Tip: pass --models-dir /path/to/your/gguf-folder to scan another directory.");
  } else {
    for (const f of files) {
      console.log(`  [${ansi.cyan(f.source.padEnd(11))}] ${ansi.bold(f.id)}${formatBytes(f.sizeBytes)}`);
      if (f.path) console.log(`                ${ansi.dim(f.path)}`);
    }
  }
}

function printHelp(): void {
  console.log(`
${ansi.bold(ansi.cyan("my-harness"))} — Unified AI Agent, Local Models, Eval & Testing Harness

Usage:
  harness init                       Create a starter harness.config.json in the workspace
  harness demo                       Run an offline end-to-end demo (no API key needed)
  harness models [flags]             Discover locally downloaded models & running local servers
  harness pull <preset|url>          Download a HuggingFace GGUF model to ~/models
  harness chat [flags]               Start the rich interactive TUI agent REPL
  harness ui [--port 4310]           Launch the local Web Dashboard (chat, models, sessions, evals)
  harness serve [--port 4320]        Start an OpenAI-compatible /v1/chat/completions Agent Gateway
  harness index [query]              Build/search the local BM25 + symbol codebase RAG index
  harness run "<prompt>" [flags]     Run a one-shot headless agent task
  harness swarm "<goal>" [flags]     Run a 3-agent parallel Swarm (Architect, Scout, Synthesizer)
  harness watch "<command>" [flags]  Watch workspace files and auto-run a command on save
  harness eval [suite.ts] [flags]    Run an LLM evaluation suite & scorecard
  harness benchmark [--html out.html] Run the multi-model benchmark matrix
  harness test [filter]              Run the software test suite

Providers:
  Cloud:  openai | anthropic | gemini
  Local:  ollama | lmstudio | llamacpp | mlx | vllm | local | --model-path <file.gguf>

Flags:
  --provider <name>                  Select provider (default: auto or harness.config.json)
  --model <model-id>                 Model name (e.g. qwen2.5-coder:7b, gpt-4o-mini)
  --model-path <file.gguf>           Run a downloaded .gguf file directly via llama-server
  --base-url <url>                   Override API base URL
  --models-dir <dir>                 Extra directory to scan in 'harness models'
  --prompt-tools                     Use XML <tool_call> fallback for local models
  --workspace <dir>                  Workspace root (default: cwd)
  --session <id>                     Resume or name a persistent JSONL session
  --auto-approve, -y                 Auto-approve all tool executions
  --plan                             Plan mode: explore read-only and propose a numbered plan; edits blocked until approved
  --port <n>                         Port for 'harness ui' (default: 4310)
  --html <file>                      Export HTML report for 'harness benchmark'
  --json                             Emit JSON output
  --trials <n>                       Trials per eval case (pass@k)
  --save-baseline / --compare <file> Save or diff eval baselines
`);
}

async function runDemo(): Promise<void> {
  console.log(ansi.bold(ansi.cyan("=== my-harness Offline Demo ===\n")));
  console.log("1) Running AgentHarness with tools, auto-checkpoints, diff & subagent...\n");

  await withTempWorkspace(
    {
      "app.ts": "export function add(a: number, b: number): number {\n  return a - b; // BUG!\n}\n",
    },
    async (workspaceDir) => {
      const checkpoints = new CheckpointManager(workspaceDir);
      const provider = new MockProvider([
        {
          content: "Let me inspect app.ts first.",
          toolCalls: [{ id: "tc_1", name: "read_file", arguments: { path: "app.ts" } }],
        },
        {
          content: "I found a bug (`a - b` instead of `a + b`). Fixing it now.",
          toolCalls: [
            {
              id: "tc_2",
              name: "edit_file",
              arguments: { path: "app.ts", target: "return a - b; // BUG!", replacement: "return a + b;" },
            },
          ],
        },
        {
          content: "Delegating a read-only verification check to a subagent.",
          toolCalls: [
            {
              id: "tc_3",
              name: "spawn_subagent",
              arguments: { role: "Code Reviewer", task: "Verify app.ts returns a + b.", readOnly: true },
            },
          ],
        },
        { content: "Fixed `add()` in `app.ts` and verified via the Code Reviewer subagent." },
      ]);

      const tools = new ToolRegistry().registerAll(createBuiltinTools());
      tools.register(
        createSubagentTool({
          parentTools: tools,
          createProvider: () =>
            new MockProvider([
              { toolCalls: [{ id: "sub_1", name: "read_file", arguments: { path: "app.ts" } }] },
              { content: "Verified: `app.ts` now returns `a + b` cleanly." },
            ]),
        }),
      );

      const harness = new AgentHarness({
        provider,
        workspaceDir,
        tools,
        checkpoints,
        permissions: PermissionPresets.allowAll(),
      });

      for await (const event of harness.stream("Find and fix the bug in app.ts, then verify.")) {
        if (event.type === "text_delta") process.stdout.write(event.text);
        else if (event.type === "checkpoint_created") {
          console.log(`\n  ${ansi.magenta("[checkpoint]")} saved ${event.checkpointId}`);
        } else if (event.type === "tool_start") {
          console.log(`\n  ${ansi.yellow("[tool]")} ${event.call.name}(${JSON.stringify(event.call.arguments)})`);
        } else if (event.type === "tool_end") {
          console.log(`  ${ansi.green("[ok]")} (${event.record.durationMs}ms) ${event.record.output.content.replace(/\s+/g, " ").slice(0, 90)}`);
        } else if (event.type === "run_end") {
          console.log("\n" + renderStatusBar({
            turns: event.result.turns,
            toolCalls: event.result.toolRecords.length,
            tokens: event.result.usage.totalTokens,
            durationMs: event.result.durationMs,
            model: harness.getModel(),
          }));
        }
      }

      console.log("\n  Workspace diff since auto-checkpoint:");
      console.log(formatColoredDiff(await checkpoints.diff()));
    },
  );

  console.log("\n2) Running built-in Eval Suite...\n");
  const evalMod = (await import("../examples/eval-suite.ts")) as { default: EvalSuite };
  const report = await new EvalRunner().run(evalMod.default, { trials: 1, concurrency: 2 });
  console.log(formatSuiteReport(report));

  console.log("\n3) Running Multi-Model Benchmark Matrix...");
  const benchMod = (await import("../examples/benchmark-matrix.ts")) as {
    benchmarkCases: Parameters<BenchmarkRunner["run"]>[1];
    benchmarkTargets: Parameters<BenchmarkRunner["run"]>[2];
  };
  const matrix = await new BenchmarkRunner().run(
    "local-vs-frontier",
    benchMod.benchmarkCases,
    benchMod.benchmarkTargets,
  );
  console.log(formatBenchmarkMatrix(matrix));
}

async function runOneShot(prompt: string, flags: CliFlags): Promise<void> {
  const { config } = await loadHarnessConfig(flags.workspace);
  const rtProfile = resolveRuntimeProfile(config);
  const { provider, cleanup } = resolveProvider(flags, config);
  const tools = new ToolRegistry().registerAll(createBuiltinTools());
  const mcpClients = await attachMcpServers(tools, config);

  try {
    const sessionStore = flags.session
      ? new SessionStore(path.join(flags.workspace, ".harness", "sessions"))
      : undefined;

    const baseOneShotPrompt =
      config.systemPrompt ??
      "You are LightCode⁴, a precise, capable AI assistant running inside a tool-calling agent harness.";
    const enrichedOneShot = await buildEnrichedSystemPrompt(baseOneShotPrompt, flags.workspace, {
      skillLoadDepth: rtProfile.skillLoadDepth,
      skillPreloadScope: rtProfile.skillPreloadScope,
    }).catch(() => ({ systemPrompt: baseOneShotPrompt }));

    const harness = new AgentHarness({
      provider,
      model: flags.model ?? config.model,
      effort: rtProfile.effort,
      systemPrompt: enrichedOneShot.systemPrompt,
      workspaceDir: flags.workspace,
      tools,
      sessionStore,
      sessionId: flags.session,
      checkpoints: config.checkpoints ? new CheckpointManager(flags.workspace) : undefined,
      parallelTools: rtProfile.parallelTools,
      planMode: flags.plan,
      maxTurns: rtProfile.maxTurns,
      maxTokenBudget: config.maxTokenBudget,
      permissions: flags.autoApprove ? PermissionPresets.allowAll() : PermissionPresets.readOnly(),
    });

    if (flags.session) await harness.resume();

    if (flags.json) {
      console.log(JSON.stringify(await harness.run(prompt), null, 2));
      return;
    }

    for await (const event of harness.stream(prompt)) {
      if (event.type === "text_delta") process.stdout.write(event.text);
      else if (event.type === "plan_mode") {
        console.error(
          event.active
            ? `\n[plan mode] Read-only. ${event.reason ?? ""}`
            : `\n[plan approved] ${event.reason ?? ""}`,
        );
      } else if (event.type === "tool_start") {
        console.error(`\n[tool] ${event.call.name} ${JSON.stringify(event.call.arguments)}`);
      } else if (event.type === "error") {
        console.error(`\n[error] ${event.error}`);
        process.exitCode = 1;
      } else if (event.type === "run_end") console.log("");
    }
  } finally {
    for (const c of mcpClients) c.close();
    cleanup();
  }
}

async function runChat(flags: CliFlags): Promise<void> {
  const rl = createInterface({ input, output });
  const { config, path: configPath } = await loadHarnessConfig(flags.workspace);
  const { provider, cleanup } = resolveProvider(flags, config);
  const sessionStore = new SessionStore(path.join(flags.workspace, ".harness", "sessions"));
  const checkpoints = new CheckpointManager(flags.workspace);

  let permEngine: PermissionEngine;
  if (flags.autoApprove) {
    permEngine = PermissionPresets.allowAll();
  } else {
    permEngine = new PermissionEngine({
      rules: configRulesToPermissionRules(config.permissions?.rules),
      defaultAction: config.permissions?.defaultAction ?? "ask",
      allowReadOnly: config.permissions?.allowReadOnly ?? true,
      prompter: async (req) => {
        const answer = await rl.question(
          `\n${ansi.yellow("[approve?]")} ${ansi.bold(req.toolName)}(${JSON.stringify(req.args)}) [y/N/always]: `,
        );
        const norm = answer.trim().toLowerCase();
        if (norm === "always" || norm === "a") {
          permEngine.allowForSession(req.toolName);
          return true;
        }
        return norm === "y" || norm === "yes";
      },
    });
  }

  const memoryStore = new MemoryStore(flags.workspace);
  const crashMemory = new CrashResilientMemory(flags.workspace);
  const codeIndex = new CodebaseIndex(flags.workspace);
  const tools = new ToolRegistry()
    .registerAll(createBuiltinTools())
    .registerAll(createEcosystemTools())
    .registerAll(createMemoryTools(memoryStore))
    .registerAll(createSkillTools())
    .registerAll(createClaudeAppTools())
    .registerAll(createRichMediaTools())
    .registerAll(createRepomixTools())
    .registerAll(createFfmpegTools())
    .registerAll(createShowYourWorkTools())
    .registerAll(createTypstTools())
    .register(renderOpenUiTool)
    .register(readPdfTool)
    .register(readDocumentTool)
    .register(readArchiveTool)
    .register(readMediaTool)
    .register(createCodeSearchTool(codeIndex));
  tools.register(createSubagentTool({ parentTools: tools, createProvider: () => provider }));
  tools.registerAll(createSkillRouterTools(flags.workspace, tools));
  const mcpClients = await attachMcpServers(tools, config);
  const rtProfile = resolveRuntimeProfile(config);
  const enriched = await buildEnrichedSystemPrompt(
    config.systemPrompt ??
      "You are a precise, capable AI assistant running inside a tool-calling agent harness.",
    flags.workspace,
    { skillLoadDepth: rtProfile.skillLoadDepth, skillPreloadScope: rtProfile.skillPreloadScope },
  );

  const harness = new AgentHarness({
    provider,
    model: flags.model ?? config.model,
    effort: rtProfile.effort,
    maxTurns: rtProfile.maxTurns,
    parallelTools: rtProfile.parallelTools,
    systemPrompt: enriched.systemPrompt,
    workspaceDir: flags.workspace,
    tools,
    permissions: permEngine,
    sessionStore,
    sessionId: flags.session,
    checkpoints,
    crashMemory,
    parallelTools: config.parallelTools ?? true,
    maxTurns: config.maxTurns,
    maxTokenBudget: config.maxTokenBudget,
  });

  const resumed = flags.session ? await harness.resume() : 0;
  let sessionTokens = 0;
  let sessionTurns = 0;

  console.log(
    renderBanner({
      provider: provider.name,
      model: harness.getModel(),
      sessionId: harness.sessionId,
      workspaceDir: flags.workspace,
      resumedMessages: resumed,
      configPath,
    }),
  );

  // Startup Recovery Routine: inspect git status/diff, lightcode4.md, STATE.md, task.md, session.jsonl, SQLite WAL
  const recovery = await crashMemory.runStartupRecoveryCheck();
  if (recovery.needsRecovery) {
    console.log(ansi.yellow("\n[Crash Recovery] Previous session ended unexpectedly:"));
    for (const r of recovery.reasons) console.log(ansi.dim(`  - ${r}`));
    const ans = (await rl.question(ansi.yellow("Inject recovery prompt and resume now? [Y/n] "))).trim().toLowerCase();
    if (!ans || ans === "y" || ans === "yes") {
      console.log(ansi.dim("\nRunning startup recovery prompt..."));
      for await (const ev of harness.stream(recovery.recoveryPrompt)) {
        if (ev.type === "text_delta") process.stdout.write(ev.text);
        else if (ev.type === "tool_start") console.log(ansi.dim(`\n[tool] ${ev.call.name}`));
      }
      console.log();
    } else {
      await crashMemory.markRecoveredOrDismissed();
    }
  }

  try {
    while (true) {
      const line = (await rl.question(`\n${ansi.bold(ansi.cyan("you>"))} `)).trim();
      if (!line) continue;
      if (line === "/exit" || line === "/quit") break;

      if (line === "/help") {
        console.log("  /models           Discover local downloaded models & running servers");
        console.log("  /model <id>       Hot-swap the active model ID mid-session");
        console.log("  /tools            List registered tools (including MCP)");
        console.log("  /diff             Show colorized workspace diff since last checkpoint");
        console.log("  /undo [id]        Restore workspace to latest (or specified) checkpoint");
        console.log("  /checkpoints      List saved checkpoints");
        console.log("  /sessions         List saved JSONL sessions");
        console.log("  /stats            Show session token & turn statistics");
        console.log("  /compact          Compact conversation context now");
        console.log("  /clear            Clear conversation history");
        console.log("  /exit             Quit");
        continue;
      }
      if (line === "/models") {
        await runModelsDiscovery(flags);
        continue;
      }
      if (line.startsWith("/model ")) {
        const nextModel = line.slice(7).trim();
        if (nextModel) {
          harness.setModel(nextModel);
          console.log(`  Switched active model to ${ansi.yellow(nextModel)}`);
        }
        continue;
      }
      if (line === "/tools") {
        for (const t of harness.tools.list()) {
          const tag = t.readOnly ? ansi.green(" [read-only]") : t.dangerous ? ansi.red(" [dangerous]") : "";
          console.log(`  - ${ansi.bold(t.name)}${tag}: ${t.description}`);
        }
        continue;
      }
      if (line === "/skills") {
        const skills = await loadWorkspaceSkills(flags.workspace);
        if (!skills.length) console.log("  (no skills in .harness/skills/)");
        for (const s of skills) console.log(`  - ${ansi.cyan(s.name)}: ${s.description}`);
        continue;
      }
      if (line === "/rules") {
        const rules = await loadWorkspaceRules(flags.workspace);
        if (!rules.length) console.log("  (no rules in HARNESS.md or .harness/rules/)");
        for (const r of rules) console.log(`  - ${ansi.green(r.name)} (${r.path})`);
        continue;
      }
      if (line === "/memory") {
        const mems = await memoryStore.list();
        if (!mems.length) console.log("  (no workspace memories saved)");
        for (const m of mems) console.log(`  - ${ansi.cyan(m.key)}: ${m.value}`);
        continue;
      }
      if (line === "/diff") {
        console.log(formatColoredDiff(await checkpoints.diff()));
        continue;
      }
      if (line === "/undo" || line.startsWith("/undo ")) {
        const cpId = line.slice(5).trim() || undefined;
        try {
          const res = await checkpoints.restore(cpId);
          console.log(
            `  ${ansi.green("Restored")} ${res.checkpointId} (restored=${res.restoredFiles}, removed=${res.removedFiles})`,
          );
        } catch (err) {
          console.log(`  ${ansi.red(err instanceof Error ? err.message : String(err))}`);
        }
        continue;
      }
      if (line === "/checkpoints") {
        const list = await checkpoints.list();
        if (!list.length) console.log("  (no checkpoints yet)");
        for (const cp of list.slice(0, 10)) {
          console.log(`  - ${ansi.magenta(cp.id)} (${cp.fileCount} files) ${cp.label}`);
        }
        continue;
      }
      if (line === "/sessions") {
        for (const s of (await sessionStore.list()).slice(0, 10)) {
          console.log(`  - ${s.sessionId} (${s.messageCount} messages)`);
        }
        continue;
      }
      if (line === "/stats") {
        console.log(
          `  model=${harness.getModel()} | turns=${sessionTurns} | tokens=${sessionTokens} | estContext=${harness.context.estimatedTokens()}`,
        );
        continue;
      }
      if (line === "/compact") {
        const info = await harness.context.compact(true);
        console.log(`  Compacted: ${info.beforeCount} -> ${info.afterCount} messages (~${info.estimatedTokens} tokens)`);
        continue;
      }
      if (line === "/clear") {
        harness.context.clear();
        console.log("  Context cleared.");
        continue;
      }

      const pre = await preprocessPromptWithCommandsAndMentions(line, flags.workspace);
      if (pre.matchedCommand) {
        console.log(ansi.dim(`  [/${pre.matchedCommand.name}] expanded from ${pre.matchedCommand.sourcePath}`));
      }
      if (pre.resolvedContexts.length > 0) {
        console.log(ansi.dim(`  [@context] attached ${pre.resolvedContexts.map((c) => c.source).join(", ")}`));
      }

      process.stdout.write(`\n${ansi.bold(ansi.green("agent>"))} `);
      for await (const event of harness.stream(pre.finalPrompt)) {
        if (event.type === "text_delta") {
          process.stdout.write(event.text);
        } else if (event.type === "checkpoint_created") {
          console.log(`\n  ${ansi.magenta("[checkpoint]")} ${event.checkpointId}`);
        } else if (event.type === "tool_start") {
          console.log(`\n  ${ansi.yellow("[tool]")} ${event.call.name}(${JSON.stringify(event.call.arguments)})`);
        } else if (event.type === "tool_end") {
          const tag = event.record.output.isError ? ansi.red("[ERR]") : ansi.green("[OK]");
          console.log(`  ${tag} (${event.record.durationMs}ms) ${event.record.output.content.slice(0, 140).replace(/\n/g, " ")}`);
          process.stdout.write(`${ansi.bold(ansi.green("agent>"))} `);
        } else if (event.type === "error") {
          console.error(`\n${ansi.red("[error]")} ${event.error}`);
        } else if (event.type === "run_end") {
          sessionTokens += event.result.usage.totalTokens;
          sessionTurns += event.result.turns;
          console.log("\n" + renderStatusBar({
            turns: event.result.turns,
            toolCalls: event.result.toolRecords.length,
            tokens: event.result.usage.totalTokens,
            durationMs: event.result.durationMs,
            model: harness.getModel(),
          }));
        }
      }
    }
  } finally {
    for (const c of mcpClients) c.close();
    rl.close();
    cleanup();
  }
}

async function runEval(suiteArg: string | undefined, flags: CliFlags): Promise<void> {
  const suitePath = suiteArg
    ? path.resolve(suiteArg)
    : path.resolve(import.meta.dirname, "../examples/eval-suite.ts");
  const mod = (await import(suitePath)) as { default?: EvalSuite; suite?: EvalSuite };
  const suite = mod.default ?? mod.suite;
  if (!suite) throw new Error(`No default or named 'suite' export found in ${suitePath}`);

  const report = await new EvalRunner().run(suite, { trials: flags.trials });
  if (flags.saveBaseline) await saveBaseline(flags.saveBaseline, report);

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatSuiteReport(report));
    if (flags.compareBaseline) {
      const diff = compareBaseline(report, await loadBaseline(flags.compareBaseline));
      console.log(
        `Baseline diff: score ${(diff.scoreDelta * 100).toFixed(1)}%, ` +
          `improved=[${diff.improved.join(", ")}], regressed=[${diff.regressed.join(", ")}]`,
      );
    }
  }
  if (report.passedCases < report.totalCases) process.exitCode = 1;
}

async function runBenchmark(suiteArg: string | undefined, flags: CliFlags): Promise<void> {
  const targetPath = suiteArg
    ? path.resolve(suiteArg)
    : path.resolve(import.meta.dirname, "../examples/benchmark-matrix.ts");
  const mod = (await import(targetPath)) as {
    benchmarkCases?: Parameters<BenchmarkRunner["run"]>[1];
    benchmarkTargets?: Parameters<BenchmarkRunner["run"]>[2];
  };
  if (!mod.benchmarkCases || !mod.benchmarkTargets) {
    throw new Error(`Module ${targetPath} must export benchmarkCases and benchmarkTargets`);
  }

  const report = await new BenchmarkRunner().run(
    path.basename(targetPath, ".ts"),
    mod.benchmarkCases,
    mod.benchmarkTargets,
    { trials: flags.trials },
  );

  if (flags.htmlOut) {
    const outPath = path.resolve(flags.htmlOut);
    await writeFile(outPath, generateBenchmarkHtml(report), "utf8");
    console.log(`Wrote HTML benchmark report to ${outPath}`);
  }

  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatBenchmarkMatrix(report));
}

async function main(): Promise<void> {
  await wireFfmpegIntoProcessEnv().catch(() => {});
  const { command, positional, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case "init": {
      const file = await writeDefaultConfig(flags.workspace);
      console.log(`Created ${file}`);
      break;
    }
    case "demo":
      await runDemo();
      break;
    case "models":
      await runModelsDiscovery(flags);
      break;
    case "pull": {
      const targetArg = positional[0];
      if (!targetArg) {
        console.log("Available curated GGUF presets:\n");
        for (const m of CURATED_GGUF_MODELS) {
          console.log(`  ${ansi.cyan(m.id.padEnd(20))} ${m.sizeLabel.padEnd(10)} ${m.name}`);
        }
        console.log("\nUsage: harness pull <preset-id | https://huggingface.co/.../model.gguf>");
        break;
      }
      const resolved = resolveCuratedOrUrl(targetArg);
      console.log(`Downloading ${ansi.bold(resolved.filename)} to ~/models...`);
      const done = await downloadGgufModel({
        url: resolved.url,
        filename: resolved.filename,
        destDir: flags.modelsDir,
        onProgress: (p) => {
          const mb = (p.downloadedBytes / (1024 * 1024)).toFixed(1);
          const tot = p.totalBytes ? (p.totalBytes / (1024 * 1024)).toFixed(1) : "?";
          const speed = (p.bytesPerSec / (1024 * 1024)).toFixed(1);
          process.stdout.write(`\r  ${p.percent.toFixed(1).padStart(5)}% (${mb}/${tot} MB) @ ${speed} MB/s   `);
        },
      });
      console.log(`\n${ansi.green("Saved:")} ${done.path}`);
      break;
    }
    case "chat":
      await runChat(flags);
      break;
    case "ui": {
      const { config } = await loadHarnessConfig(flags.workspace);
      const srv = await startDashboardServer({
        workspaceDir: flags.workspace,
        restoreWorkspace: !flags.workspaceExplicit,
        host: flags.host,
        port: flags.port,
        modelsDirs: config.modelsDirs,
      });
      console.log(ansi.bold(ansi.cyan(`my-harness Web Dashboard running at ${srv.url}`)));
      console.log(ansi.dim("Press Ctrl+C to stop."));
      break;
    }
    case "serve": {
      const { config } = await loadHarnessConfig(flags.workspace);
      const { provider, cleanup } = resolveProvider(flags, config);
      const gwPort = flags.port === 4310 ? 4320 : flags.port;
      const gw = await startAgentGateway({
        workspaceDir: flags.workspace,
        provider,
        model: flags.model ?? config.model,
        port: gwPort,
        permissions: flags.autoApprove ? PermissionPresets.allowAll() : PermissionPresets.readOnly(),
      });
      console.log(ansi.bold(ansi.cyan(`my-harness OpenAI Gateway running at ${gw.url}/v1`)));
      console.log(ansi.dim(`Example: OPENAI_BASE_URL=${gw.url}/v1  model=${flags.model ?? provider.defaultModel}`));
      process.once("SIGINT", async () => {
        await gw.close();
        cleanup();
        process.exit(0);
      });
      break;
    }
    case "index": {
      const idx = new CodebaseIndex(flags.workspace);
      const stats = await idx.indexWorkspace();
      console.log(
        `${ansi.green("Indexed")} ${stats.fileCount} files into ${stats.chunkCount} chunks (${stats.durationMs}ms)`,
      );
      const query = positional.join(" ").trim();
      if (query) {
        const hits = idx.search(query, 5);
        console.log(`\nTop matches for "${query}":`);
        for (const h of hits) {
          console.log(
            `  - ${ansi.cyan(`${h.path}:${h.startLine}-${h.endLine}`)} (score=${h.score}) ${h.symbols.join(", ")}`,
          );
        }
      }
      break;
    }
    case "run": {
      const prompt = positional.join(" ").trim();
      if (!prompt) {
        console.error('Usage: harness run "<prompt>"');
        process.exitCode = 1;
        return;
      }
      await runOneShot(prompt, flags);
      break;
    }
    case "swarm": {
      const goal = positional.join(" ").trim() || "Review workspace architecture and key risks";
      const { config } = await loadHarnessConfig(flags.workspace);
      const { provider, cleanup } = resolveProvider(flags, config);
      try {
        console.log(ansi.bold(ansi.cyan(`=== Multi-Agent Swarm: ${goal} ===\n`)));
        const coordinator = new SwarmCoordinator({
          workspaceDir: flags.workspace,
          model: flags.model ?? config.model,
          createProvider: () => provider,
          onEvent: (ev) => {
            if (ev.type === "worker_start") {
              console.log(ansi.yellow(`[start] ${ev.role} (${ev.workerId})`));
            } else if (ev.type === "worker_tool") {
              console.log(ansi.dim(`  [${ev.workerId}] tool -> ${ev.toolName}`));
            } else if (ev.type === "worker_done") {
              console.log(
                ansi.green(`[done]  ${ev.result.role} (${ev.result.durationMs}ms, ${ev.result.turns} turns)\n`) +
                  `  ${ev.result.output.replace(/\n/g, "\n  ")}\n`,
              );
            }
          },
        });
        await coordinator.run(goal);
      } finally {
        cleanup();
      }
      break;
    }
    case "watch": {
      const cmd = positional.join(" ").trim() || "bun run tests/run.ts";
      const engine = new AutomationEngine({
        workspaceDir: flags.workspace,
        onRun: (rec) => {
          const badge = rec.status === "ok" ? ansi.green("PASS") : ansi.red("FAIL");
          console.log(`\n[${badge}] ${rec.reason} (${rec.durationMs}ms)\n${rec.output}`);
        },
      });
      await engine.addJob({
        name: "cli-watch",
        enabled: true,
        trigger: { type: "watch", dir: ".", debounceMs: 800 },
        action: { type: "command", command: cmd },
      });
      console.log(ansi.bold(ansi.cyan(`Watching ${flags.workspace} -> running: ${cmd}`)));
      console.log(ansi.dim("Press Ctrl+C to stop."));
      await new Promise(() => {});
      break;
    }
    case "eval":
      await runEval(positional[0], flags);
      break;
    case "benchmark":
      await runBenchmark(positional[0], flags);
      break;
    case "test": {
      const testRunnerPath = path.resolve(import.meta.dirname, "../tests/run.ts");
      const mod = (await import(testRunnerPath)) as { runAllTests: (f?: string) => Promise<number> };
      const failed = await mod.runAllTests(positional[0]);
      if (failed > 0) process.exitCode = 1;
      break;
    }
    default:
      printHelp();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
