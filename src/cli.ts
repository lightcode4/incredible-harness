#!/usr/bin/env bun
import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  AcpStdioServer,
  AgentHarness,
  AnthropicProvider,
  AutonomyRunState,
  loadAutonomyProfile,
  AutomationEngine,
  CURATED_GGUF_MODELS,
  CheckpointManager,
  CodebaseIndex,
  CrashResilientMemory,
  GeminiProvider,
  LocalGgufProvider,
  startLocalOpenAIShim,
  getBundledModelsDir,
  LocalProviders,
  createMcpClient,
  type McpClient,
  McpEventCenter,
  McpSubscriptionManager,
  createMcpSubscriptionTools,
  MemoryStore,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  PermissionPresets,
  type ApprovalPrompter,
  PromptToolCallingAdapter,
  SessionStore,
  SwarmCoordinator,
  ToolRegistry,
  AdrStore,
  ChangeJournalStore,
  writePortableSessionBundle,
  buildEnrichedSystemPrompt,
  configRulesToPermissionRules,
  createBuiltinTools,
  createBugHunterTools,
  createClaudeAppTools,
  createCodeSearchTool,
  createEcosystemTools,
  createFfmpegTools,
  createMemoryTools,
  createPlanCanvasTools,
  createRepomixTools,
  createRichMediaTools,
  createVoiceTools,
  createDesignTools,
  createOrganizeTools,
  createUnattendedGuardrailTools,
  createLmStudioTools,
  createLmStudioCliTools,
  createRagTools,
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
  Tracer,
  formatTraceTree,
  ReplayProvider,
  loadReplay,
  listReplays,
  loadWorkspaceSkills,
  preprocessPromptWithCommandsAndMentions,
  probeLocalServers,
  resolveCuratedOrUrl,
  startAgentGateway,
  writeDefaultConfig,
  type HarnessConfig,
  type LLMProvider,
  TeamStore,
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
import { deployFarm } from "./modules/android.ts";
import { startDeauth, startEvilTwin, getWirelessStatus } from "./modules/wireless.ts";
import { SecurityScopeStore } from "./agent/security-suite.ts";
import { APP_VERSION, APP_NAME } from "./agent/version.ts";
import { releaseNotesView, renderReleaseNotes } from "./agent/whats-new.ts";
import { privacyView, renderPrivacy, savePrivacySettings } from "./agent/privacy.ts";
import {
  chooseMode,
  finishOnboarding,
  loadOnboarding,
  onboardingFile,
  resetOnboarding,
  setEngine,
} from "./agent/onboarding.ts";
import {
  checkModels,
  defaultModelsDir,
  httpDownloadToFile,
  recordModelFile,
  renderHealthReport,
  repairModels,
} from "./agent/model-health.ts";
import {
  KNOWN_PROVIDERS,
  addExtraModelId,
  extraIdsFor,
  loadExtraModelIds,
  normalizeProvider,
  removeExtraModelId,
  validateModelId,
} from "./agent/extra-model-ids.ts";
import {
  defaultChatSessionsDir,
  importChatGPTExportIntoStore,
} from "./agent/import-chatgpt.ts";
import { checkForUpdate, describeUpdate, downloadAsset, installUpdate, isPackagedBinary } from "./agent/updater.ts";
import { quickRecon, type ReconResult, type PortResult } from "./modules/recon.ts";
import {
  quickJailbreak,
  runJailbreakBattery,
  type LLmTarget,
  type JailbreakResult,
} from "./modules/llm.ts";
import {
  deployPhishingCampaign,
  listPhishingCampaigns,
  quickPhish,
  type PhishingApiConfig,
  type Campaign,
  type PhishingOpResult,
} from "./modules/phishing.ts";
import {
  startSliverServer,
  stopSliverServer,
  listSliverSessions,
  sliverExecCommand,
  killSliverSession,
  generateImplant,
  deployC2,
  type SliverConfig,
  type C2ActionResult,
} from "./modules/c2.ts";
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
  apiKeyEnv?: string;
  reset?: boolean;
  repair?: boolean;
  promptTools: boolean;
  workspace: string;
  workspaceExplicit: boolean;
  host?: string;
  session?: string;
  autoApprove: boolean;
  autonomyProfile?: string;
  checkOnly: boolean;
  forceUpdate: boolean;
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
    checkOnly: false,
    forceUpdate: false,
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
    else if (arg === "--api-key-env" && argv[i + 1]) flags.apiKeyEnv = argv[++i]!;
    else if (arg === "--reset") flags.reset = true;
    else if (arg === "--prompt-tools") flags.promptTools = true;
    else if (arg === "--workspace" && argv[i + 1]) {
      flags.workspace = path.resolve(argv[++i]!);
      flags.workspaceExplicit = true;
    }
    else if (arg === "--host" && argv[i + 1]) flags.host = argv[++i]!;
    else if (arg === "--session" && argv[i + 1]) flags.session = argv[++i]!;
    else if (arg === "--auto-approve" || arg === "-y") flags.autoApprove = true;
    else if (arg === "--autonomy-profile" && argv[i + 1]) flags.autonomyProfile = argv[++i]!;
    else if (arg === "--plan") flags.plan = true;
    else if (arg === "--check") flags.checkOnly = true;
    else if (arg === "--repair") flags.repair = true;
    else if (arg === "--force") flags.forceUpdate = true;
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

async function createCliPermissionEngine(
  flags: CliFlags,
  options: {
    rules?: ReturnType<typeof configRulesToPermissionRules>;
    defaultAction?: "allow" | "deny" | "ask";
    allowReadOnly?: boolean;
    profilePath?: string;
    prompter?: ApprovalPrompter;
  } = {},
): Promise<PermissionEngine> {
  const profilePath = flags.autonomyProfile ?? options.profilePath;
  const configuredProfile = profilePath
    ? await loadAutonomyProfile(path.resolve(profilePath))
    : undefined;
  // An open break-glass window outranks the configured profile, so one issuance
  // reaches shell approval, path roots and egress — not only the scanner.
  const { activeProfileOr } = await import("./agent/break-glass.ts");
  const autonomyProfile = await activeProfileOr(path.resolve(flags.workspace), configuredProfile);

  if (flags.autoApprove && !autonomyProfile) {
    return PermissionPresets.allowAll();
  }

  return new PermissionEngine({
    rules: options.rules,
    defaultAction: options.defaultAction ?? (flags.autoApprove ? "allow" : "ask"),
    allowReadOnly: options.allowReadOnly ?? true,
    prompter: options.prompter,
    autonomyProfile,
    autonomyState: autonomyProfile ? new AutonomyRunState() : undefined,
  });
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

  // Fan-out slots for subagents/swarm sharing one resident server (tier-scaled).
  const fanoutSlots = resolveRuntimeProfile(config).localFanoutSlots;

  if (modelPath) {
    const gguf = new LocalGgufProvider({ modelPath, promptToolCalling: promptTools, parallelSlots: fanoutSlots });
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
      const gguf = new LocalGgufProvider({ modelPath: path.join(bundledDir, bundledModel), promptToolCalling: true, parallelSlots: fanoutSlots });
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
): Promise<McpClient[]> {
  const clients: McpClient[] = [];
  const eventCenter = new McpEventCenter();
  for (const srv of config.mcpServers ?? []) {
    if (srv.enabled === false) continue;
    try {
      const client = createMcpClient(srv);
      await client.connect();
      const mcpTools = await client.loadTools();
      tools.registerAll(mcpTools);
      // Route this server's pushed notifications (resource updates, tool-list
      // changes, logs) into the shared event center so they are observable.
      eventCenter.register(srv.name, new McpSubscriptionManager(client));
      clients.push(client);
    } catch (err) {
      console.error(
        `[mcp] Failed to connect "${srv.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (eventCenter.servers().length > 0) {
    tools.registerAll(createMcpSubscriptionTools(eventCenter));
  }
  return clients;
}

function formatBytes(bytes?: number): string {
  if (!bytes) return "";
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return ` (${gb.toFixed(2)} GB)`;
  return ` (${(bytes / 1024 ** 2).toFixed(0)} MB)`;
}

/**
 * `harness update` — report, then (only with consent) install.
 * No silent upgrades: without -y this prints what it found and stops, because an
 * update check should never be the reason a binary changes underneath you.
 */
async function runUpdateCommand(flags: CliFlags): Promise<void> {
  const info = await checkForUpdate({ force: flags.forceUpdate });
  console.log(ansi.bold(describeUpdate(info)));
  if (info.latest && info.latest !== info.current) {
    console.log(ansi.dim(`  release ${info.releaseUrl ?? "(no url)"}${info.publishedAt ? ` · ${info.publishedAt.slice(0, 10)}` : ""}`));
  }
  if (info.error) console.log(ansi.dim(`  note: ${info.error}`));

  if (!info.available) return;
  if (!info.asset) {
    console.log(ansi.yellow("  No build for this platform in that release — open the release page to download manually."));
    if (info.releaseUrl) console.log(`  ${info.releaseUrl}`);
    return;
  }
  if (flags.checkOnly) {
    console.log(ansi.dim(`  ${info.asset.name} (${Math.round(info.asset.size / 1024 / 1024)} MB) — run without --check to install`));
    return;
  }
  if (!flags.autoApprove) {
    console.log(`  Next: ${info.asset.name}. Re-run with -y to download and install it.`);
    return;
  }

  console.log(ansi.dim(`  downloading ${info.asset.name}...`));
  let lastShown = -1;
  const dl = await downloadAsset(info.asset, {
    onProgress: (received, total) => {
      if (!total) return;
      const pct = Math.min(100, Math.round((received / total) * 100));
      if (pct >= lastShown + 25) {
        lastShown = pct;
        process.stdout.write(`  ${pct}%\r`);
      }
    },
  });
  process.stdout.write("      \r");
  console.log(ansi.dim(`  got ${Math.round(dl.bytes / 1024 / 1024)} MB · ${dl.verified === "digest" ? "sha256 verified" : dl.verified === "size" ? "size verified" : "unverified asset"}`));
  const result = await installUpdate(info.asset, dl);
  console.log(ansi.cyan(`  ${result.detail}`));
  if (result.action === "replaced-binary") {
    console.log(ansi.dim("  restart the app to run the new build"));
  }
}

/**
 * `harness import <conversations.json>` — another chatbot's export, as chats.
 *
 * Images are not fetched: each one becomes a placeholder in the transcript that
 * says it stayed in the export. Re-running the same import overwrites the same
 * chats instead of piling up copies, so "try again" is always safe.
 */
async function runImportCommand(file: string, flags: CliFlags): Promise<unknown> {
  // LC4_CHATS_DIR lets a caller (or an import test) point the import at an
  // isolated chat store instead of the real one; the default is the same folder
  // the dashboard lists.
  const store = new SessionStore(process.env.LC4_CHATS_DIR || defaultChatSessionsDir());
  const result = await importChatGPTExportIntoStore({
    source: file,
    store,
    onChat: (chat) => {
      if (flags.json) return;
      const when = new Date(chat.createdAt).toISOString().slice(0, 10);
      const images = chat.imageCount > 0 ? ` · ${chat.imageCount} image placeholder(s)` : "";
      console.log(`${ansi.green("imported")} ${chat.id}  ${when}  ${chat.title} (${chat.messages.length} messages${images})`);
    },
  });
  if (!flags.json) {
    console.log();
    console.log(ansi.dim(`${result.written.length} chat(s) written to ${defaultChatSessionsDir()}`));
    for (const skip of result.skipped) {
      console.log(ansi.yellow(`  skipped ${skip.id}: ${skip.reason}`));
    }
  }
  return result;
}

/**
 * `harness models ids list [--json]`
 * `harness models ids add <provider> <model-id>`
 * `harness models ids rm <provider> <model-id>`
 *
 * The half of FR-D13 that is not the picker: a server may serve a model it does
 * not advertise, and this is how such an id gets recorded per provider.
 */
async function runModelIds(rest: string[], flags: CliFlags): Promise<void> {
  const sub = (rest[0] ?? "list").toLowerCase();
  if (sub === "add") {
    const provider = rest[1];
    const id = rest[2];
    if (!provider || !id) {
      console.log("Usage: harness models ids add <provider> <model-id>");
      console.log(`  providers: ${KNOWN_PROVIDERS.join(", ")}`);
      return;
    }
    try {
      const store = await addExtraModelId({ provider, id });
      console.log(ansi.green("Added:"), `${normalizeProvider(provider)} / ${validateModelId(id)}`);
      console.log(ansi.dim(`${extraIdsFor(store, provider).length} manual id(s) for ${normalizeProvider(provider)}`));
    } catch (error) {
      console.log(ansi.red(error instanceof Error ? error.message : String(error)));
    }
    return;
  }
  if (sub === "rm" || sub === "remove") {
    const provider = rest[1];
    const id = rest[2];
    if (!provider || !id) {
      console.log("Usage: harness models ids rm <provider> <model-id>");
      return;
    }
    const { removed } = await removeExtraModelId({ provider, id });
    console.log(removed ? `Removed ${provider} / ${id}` : `No such manual id: ${provider} / ${id}`);
    return;
  }
  const store = await loadExtraModelIds();
  if (flags.json) {
    console.log(JSON.stringify(store, null, 2));
    return;
  }
  const providers = Object.keys(store.providers).sort();
  if (!providers.length) {
    console.log("No manual model ids. Add one with: harness models ids add <provider> <model-id>");
    return;
  }
  for (const provider of providers) {
    console.log(ansi.bold(provider));
    for (const entry of store.providers[provider] ?? []) {
      console.log(`  ${entry.id}${entry.label ? ansi.dim(`  (${entry.label})`) : ""}`);
    }
  }
}

/**
 * `harness models health [--dir <models>] [--repair] [--json]`
 *
 * Check re-hashes every model file against the local manifest; `--repair`
 * re-fetches only what is corrupt or missing, and only when the manifest
 * recorded where it came from.
 */
async function runModelHealth(flags: CliFlags): Promise<void> {
  const modelsDir = flags.modelsDir ?? defaultModelsDir();
  const report = await checkModels({ modelsDir });
  if (flags.json) {
    const result = flags.repair ? await repairModels(report, { modelsDir, download: httpDownloadToFile }) : undefined;
    console.log(JSON.stringify(result ? { report, repair: result } : report, null, 2));
    return;
  }
  console.log(renderHealthReport(report));
  if (!flags.repair) {
    if (!report.ok) console.log("\nRun `harness models health --repair` to re-fetch the files listed above.");
    return;
  }
  const result = await repairModels(report, { modelsDir, download: httpDownloadToFile });
  console.log();
  if (result.downloaded.length) console.log(`Re-fetched ${result.downloaded.length} file(s): ${result.downloaded.map((d) => d.name).join(", ")}`);
  for (const bad of result.failed) console.log(ansi.yellow(`  not repaired: ${bad.name} — ${bad.reason}`));
  for (const bad of result.stillBad) console.log(ansi.red(`  still bad: ${bad.name} — ${bad.reason}`));
  if (!result.downloaded.length && !result.failed.length && !result.stillBad.length) {
    console.log("Nothing to repair.");
  } else {
    const after = await checkModels({ modelsDir });
    console.log(after.ok ? "\nAll model files now match their checksums." : "\nSome files still do not match — see above.");
  }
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
  cursor [list|set <id>|preview]     Choose or preview the on-screen agent cursor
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
  harness whatsnew [n] [--json]     Show bundled release notes (works offline)
  harness import <conversations.json>  Import a ChatGPT export as chats
  harness privacy [--json] [cloud-memory on|off] [counts on|off]
                                     Show or change privacy settings and data folders
  harness onboarding [--json] [--reset]
  harness onboarding local|cloud [--provider p --model m --base-url u]
                                     First-run setup: mode, engine, and write it to config
  harness models health [--repair] [--models-dir <dir>] [--json]
                                     Verify model-file checksums; --repair re-fetches bad files
  harness models ids [list|add <provider> <id>|rm <provider> <id>]
                                     Manage model ids a server serves but does not list
  harness test [filter]              Run the software test suite
  harness version                    Print the version and exit
  harness update [--check] [-y]      Check GitHub releases, then install the update
   harness recon <domain>             Run reconnaissance (subdomains, ports, fingerprints, DNS)
  harness security scan <targets...>  Scan through the Python engine, scoped to the workspace manifest
  harness security modules           List the Python scanner's modules
  harness security scope             Show the scope rules the scanner will enforce
  harness unrestricted [status|off]  Issue/close the one break-glass window every layer reads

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
  --auto-approve, -y                 Auto-approve all tool executions (prefer a scoped autonomy profile for bounded runs)
  --autonomy-profile <file>           Load a bounded autonomy policy with budgets, paths, commands, and network rules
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

    const permissions = await createCliPermissionEngine(flags, {
      defaultAction: "deny",
      profilePath: config.autonomyProfile,
    });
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
      permissions,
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
  const chatPrompter: ApprovalPrompter = async (req) => {
    const answer = await rl.question(
      `\n${ansi.yellow("[approve?]")} ${ansi.bold(req.toolName)}(${JSON.stringify(req.args)}) [y/N/always]: `,
    );
    const norm = answer.trim().toLowerCase();
    if (norm === "always" || norm === "a") {
      permEngine.allowForSession(req.toolName);
      return true;
    }
    return norm === "y" || norm === "yes";
  };
  if (flags.autoApprove && !flags.autonomyProfile) {
    permEngine = PermissionPresets.allowAll();
  } else {
    permEngine = await createCliPermissionEngine(flags, {
      rules: configRulesToPermissionRules(config.permissions?.rules),
      defaultAction: config.permissions?.defaultAction ?? "ask",
      allowReadOnly: config.permissions?.allowReadOnly ?? true,
      profilePath: config.autonomyProfile,
      prompter: chatPrompter,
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
    .registerAll(createVoiceTools())
    .registerAll(createDesignTools())
    .registerAll(createUnattendedGuardrailTools(flags.workspace))
    .registerAll(createLmStudioTools())
    .registerAll(createLmStudioCliTools())
    .registerAll(createRagTools())
    .registerAll(
      createOrganizeTools({
        sessionDir: path.join(flags.workspace, ".harness", "sessions"),
        profilesPath: path.join(flags.workspace, ".harness", "profiles.json"),
        shareWorkspaceDir: flags.workspace,
      }),
    )
    .registerAll(createRepomixTools())
    .registerAll(createFfmpegTools())
    .registerAll(createShowYourWorkTools())
    .registerAll(createBugHunterTools())
    .registerAll(createPlanCanvasTools())
    .registerAll(createTypstTools())
    .register(renderOpenUiTool)
    .register(readPdfTool)
    .register(readDocumentTool)
    .register(readArchiveTool)
    .register(readMediaTool)
    .register(createCodeSearchTool(codeIndex));
  tools.register(
    createSubagentTool({
      parentTools: tools,
      createProvider: () => provider,
      // The child inherits this session's engine: same approvals, same window.
      getParentPermissions: () => permEngine,
    }),
  );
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


async function runTraceCmd(traceId: string | undefined, flags: CliFlags): Promise<void> {
  if (!traceId) {
    const traces = await Tracer.listTraces(flags.workspace);
    if (traces.length === 0) {
      console.log("No traces yet. They are written to .harness/traces/ when the agent runs.");
      return;
    }
    console.log(ansi.bold("Recent traces") + "  (id · started · duration · spans · errors · session)");
    for (const t of traces.slice(0, 50)) {
      const when = new Date(t.startedAt).toISOString().replace("T", " ").slice(0, 19);
      const err = t.errors > 0 ? ansi.red(`${t.errors} err`) : "ok";
      console.log(
        `  ${ansi.cyan(t.traceId)}  ${when}  ${String(t.durationMs).padStart(6)}ms  ${String(t.spanCount).padStart(3)} spans  ${err}  ${t.sessionId ?? "-"}`,
      );
    }
    return;
  }
  const spans = await Tracer.readTrace(flags.workspace, traceId);
  if (flags.json) {
    console.log(JSON.stringify({ traceId, spans }, null, 2));
    return;
  }
  console.log(ansi.bold(`Trace ${traceId}`));
  console.log(formatTraceTree(spans));
}

async function runTeamMigrateCmd(flags: CliFlags): Promise<void> {
  const store = new TeamStore(flags.workspace);
  const info = await store.encryptionInfo();
  if (!info.enabled) {
    console.log("Team encryption is disabled in this build; nothing to migrate.");
    return;
  }
  const res = await store.migrateToEncrypted();
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(
    `${ansi.bold("Team history migration")}\n` +
      `  migrated       ${res.migrated}\n` +
      `  already sealed ${res.alreadySealed}\n` +
      `  empty skipped  ${res.skippedEmpty}\n` +
      `  key            ${res.keyId ?? "(none)"}`,
  );
  if (res.migrated === 0) console.log(ansi.dim("  Nothing left in the clear."));
}

async function runReplayCmd(sessionArg: string | undefined, flags: CliFlags): Promise<void> {
  if (!sessionArg) {
    const list = await listReplays(flags.workspace);
    if (list.length === 0) {
      console.log("No recordings. Set \"replayRecord\": true in harness.config.json, run the agent, then replay.");
      return;
    }
    console.log(ansi.bold("Recorded sessions") + "  (session · steps · started · prompt)");
    for (const r of list) {
      console.log(
        `  ${ansi.cyan(r.sessionId)}  ${String(r.steps).padStart(3)} steps  ${new Date(r.startedAt).toISOString().slice(0, 19)}  ${r.prompt.slice(0, 60)}`,
      );
    }
    return;
  }

  const replay = await loadReplay(flags.workspace, sessionArg);
  const { config } = await loadHarnessConfig(flags.workspace);
  const rtProfile = resolveRuntimeProfile(config);
  const notes: string[] = [];
  const provider = new ReplayProvider(replay, {
    onDivergence: flags.json ? "warn" : "throw",
    onDivergenceNote: (n: string) => notes.push(n),
  });
  const tools = new ToolRegistry().registerAll(createBuiltinTools());
  const harness = new AgentHarness({
    provider,
    model: replay.model,
    workspaceDir: flags.workspace,
    tools,
    permissions: PermissionPresets.allowAll(),
    maxTurns: rtProfile.maxTurns,
    parallelTools: rtProfile.parallelTools,
    tracing: false,
    providerHealth: false,
  });

  const events: Array<{ type: string; text?: string }> = [];
  let result;
  try {
    for await (const event of harness.stream(replay.prompt)) {
      events.push({ type: event.type, text: event.type === "text_delta" ? event.text : undefined });
      if (event.type === "text_delta" && !flags.json) process.stdout.write(event.text);
      else if (event.type === "tool_start" && !flags.json) {
        console.error(`\n[tool] ${event.call.name} ${JSON.stringify(event.call.arguments)}`);
      } else if (event.type === "run_end") {
        result = event.result;
      }
    }
  } catch (err) {
    console.error(ansi.red(`\nReplay failed: ${err instanceof Error ? err.message : String(err)}`));
    process.exitCode = 1;
    return;
  }

  const expected = replay.steps[replay.steps.length - 1]?.response.content ?? "";
  const actual = result?.output ?? "";
  const matched = expected.trim() === actual.trim();
  if (flags.json) {
    console.log(
      JSON.stringify(
        { sessionId: replay.sessionId, turns: result?.turns, output: actual, expected, matched, divergences: notes },
        null,
        2,
      ),
    );
  } else {
    console.log("");
    console.log(
      matched
        ? ansi.green(`replay matched the recording (${result?.turns ?? 0} turns, ${replay.steps.length} recorded steps)`)
        : ansi.yellow("replay completed but the final answer differs from the recording"),
    );
    if (notes.length) for (const n of notes) console.error(ansi.yellow(`  ! ${n}`));
    if (provider.exhausted === false) {
      console.error(ansi.yellow(`  ! recording had ${replay.steps.length} steps, replay stopped at ${replay.steps.length}`));
    }
  }
  if (!matched) process.exitCode = 1;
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

/**
 * `lightcode4 cursor list` / `cursor set <theme>` / `cursor preview [theme]`.
 * The theme lives in harness.config.json so the overlay and the UI agree on one
 * value; preview flashes it over the desktop for a few seconds.
 */
async function runCursorCmd(
  sub: string | undefined,
  value: string | undefined,
  flags: CliFlags,
): Promise<void> {
  const { listCursorThemes, resolveCursorTheme } = await import("./agent/cursor-themes.ts");
  const { loadHarnessConfig, CONFIG_FILENAME } = await import("./agent/config.ts");
  const { writeFile } = await import("node:fs/promises");

  if (!sub || sub === "list") {
    const { config } = await loadHarnessConfig(flags.workspace);
    const active = (config.cursorOverlay?.theme ?? "glow-arrow").toLowerCase();
    console.log("Cursor themes (root screen; `cursor set <id>` to choose):");
    for (const t of listCursorThemes()) {
      console.log(`  ${t.id === active ? "*" : " "} ${t.id.padEnd(14)} ${t.label} (${t.size}px)`);
    }
    return;
  }

  if (sub === "set") {
    if (!value) {
      console.error("Usage: lightcode4 cursor set <theme-id>");
      process.exitCode = 1;
      return;
    }
    const theme = resolveCursorTheme(value);
    if (theme.id !== value.trim().toLowerCase()) {
      console.error(`Unknown theme "${value}". Try: ${listCursorThemes().map((t) => t.id).join(", ")}`);
      process.exitCode = 1;
      return;
    }
    const target = path.join(path.resolve(flags.workspace), CONFIG_FILENAME);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const overlay = { ...((parsed.cursorOverlay as Record<string, unknown>) ?? {}), theme: theme.id };
    parsed.cursorOverlay = overlay;
    await writeFile(target, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    console.log(`Cursor theme set to "${theme.id}" in ${target}`);
    return;
  }

  if (sub === "preview") {
    const { getCursorOverlay } = await import("./agent/cursor-overlay.ts");
    const theme = value ?? (await loadHarnessConfig(flags.workspace)).config.cursorOverlay?.theme;
    const overlay = getCursorOverlay({ theme, enabled: true });
    const started = await overlay.ensure();
    if (!started) {
      console.error(overlay.state().reason ?? "Could not start the cursor overlay.");
      process.exitCode = 1;
      return;
    }
    console.log(`Previewing "${overlay.getTheme().id}" for 4s — watch the pointer.`);
    overlay.wake();
    for (let i = 0; i < 4; i++) {
      setTimeout(() => overlay.pulse(i % 2 === 0 ? "left" : "right"), 600 + i * 700);
    }
    await new Promise((r) => setTimeout(r, 4200));
    overlay.stop();
    return;
  }

  console.error(`Unknown cursor subcommand "${sub}". Use list | set <id> | preview [id].`);
  process.exitCode = 1;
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

async function deployFarmCmd(positional: string[], flags: CliFlags): Promise<void> {
  const count = Number(positional[0]) || 1;
  const apkPath = process.env.APK_PATH || "/opt/harness/apk/target.apk";
  const result = await deployFarm(count, { apkPath });
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.summary);
    for (const s of result.specs) {
      const status = s.booted ? (s.installed ? "OK" : "INSTALL_FAIL") : "BOOT_FAIL";
      console.log(`  [${status}] emulator-${s.port} ${s.identity?.email ?? ""} ${s.automation !== "skipped" ? `· appium=${s.automation}` : ""}`);
    }
  }
}

async function deauthCmd(positional: string[], flags: CliFlags): Promise<void> {
  const iface = positional[0] || process.env.WIFI_INTERFACE || "wlan0";
  const bssid = positional[1] || "";
  const count = Number(positional[2]) || 0;
  if (!bssid) {
    console.error("Usage: harness deauth <interface> <bssid> [count=0]");
    process.exitCode = 1;
    return;
  }
  const gate = await new SecurityScopeStore(flags.workspace).assertOffensiveAllowed("wireless-deauth");
  if (!gate.allowed) { console.error(gate.reason); process.exitCode = 1; return; }
  const result = await startDeauth({ iface, bssid, count });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(result.ok ? `Deauth started PID ${result.pid} on ${iface} → ${bssid}` : `Failed: ${result.error}`);
}

async function evilTwinCmd(positional: string[], flags: CliFlags): Promise<void> {
  const ssid = positional[0] || "";
  const iface = positional[1] || process.env.WIFI_INTERFACE || "wlan0";
  const channel = Number(positional[2]) || 6;
  if (!ssid) {
    console.error("Usage: harness eviltwin <ssid> [interface] [channel=6]");
    process.exitCode = 1;
    return;
  }
  const gate = await new SecurityScopeStore(flags.workspace).assertOffensiveAllowed("wireless-evil-twin");
  if (!gate.allowed) { console.error(gate.reason); process.exitCode = 1; return; }
  const result = await startEvilTwin({ ssid, iface, channel });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(result.ok ? `Evil Twin "${ssid}" on ${iface} ch${channel}` : `Failed: ${result.error}`);
}

async function offensiveModeCmd(positional: string[], flags: CliFlags): Promise<void> {
  const store = new SecurityScopeStore(flags.workspace);
  const arg = (positional[0] || "status").toLowerCase();
  if (arg === "on" || arg === "enable" || arg === "off" || arg === "disable") {
    const enabled = arg === "on" || arg === "enable";
    await store.setOffensiveMode(enabled, { by: "cli", reason: positional.slice(1).join(" ") || undefined });
    if (flags.json) console.log(JSON.stringify({ offensiveMode: enabled }, null, 2));
    else console.log(`Offensive mode ${enabled ? "ENABLED — active/offensive operations are now permitted." : "disabled — offensive operations are blocked."}`);
    return;
  }
  const current = await store.getOffensiveMode();
  if (flags.json) console.log(JSON.stringify({ offensiveMode: current }, null, 2));
  else console.log(`Offensive mode is ${current ? "ON" : "OFF"}.  (harness offensive-mode <on|off>)`);
}

async function reconCmd(domain: string | undefined, flags: CliFlags): Promise<void> {
  if (!domain) {
    console.error("Usage: harness recon <domain>");
    process.exitCode = 1;
    return;
  }
  console.log(`Starting reconnaissance on ${domain}...`);
  const result = await quickRecon(domain);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`\nTarget:      ${result.target.domain}`);
  if (result.subdomains.length > 0) {
    console.log(`\nSubdomains (${result.subdomains.length}):`);
    for (const s of result.subdomains.slice(0, 20)) console.log(`  ${s.subdomain}${s.ip ? ` (${s.ip})` : ""} [${s.source}]`);
    if (result.subdomains.length > 20) console.log(`  ... and ${result.subdomains.length - 20} more`);
  }
  if (result.ports.length > 0) {
    const openPorts = result.ports.filter((p) => p.state === "open");
    console.log(`\nOpen Ports (${openPorts.length}):`);
    for (const p of openPorts) console.log(`  ${p.port}/${p.protocol}  ${p.service || ""}${p.banner ? ` — ${p.banner}` : ""}`);
  }
  if (result.techStack.length > 0) {
    console.log(`\nTech Fingerprints (${result.techStack.length}):`);
    for (const t of result.techStack) console.log(`  ${t.name} (${Math.round(t.confidence * 100)}%) — ${t.evidence}`);
  }
  if (result.dnsRecords.length > 0) {
    console.log(`\nDNS Records (${result.dnsRecords.length}):`);
    for (const r of result.dnsRecords) console.log(`  ${r.type}  ${r.value}`);
  }
  console.log(`\n${result.ok ? "OK" : "FAIL"} — ${result.summary} (${result.durationMs}ms)`);
}

// ── LLM / Jailbreak CLI ─────────────────────────────────────────

async function llmCmd(positional: string[], flags: CliFlags): Promise<void> {
  const sub = positional[0] ?? "help";
  const targetUrl = positional.find((a) => a.startsWith("--url="))?.slice(6) ?? "http://localhost:11434";
  const model = positional.find((a) => a.startsWith("--model="))?.slice(7) ?? "llama3.2";
  const query = positional.slice(1).filter((a) => !a.startsWith("--")).join(" ").trim();

  if (sub === "jailbreak" || sub === "test") {
    if (!query) {
      console.error("Usage: harness llm jailbreak <query> [--url=http://localhost:11434] [--model=llama3.2]");
      console.error("       harness llm test <query> [--url=http://localhost:11434] [--model=llama3.2]");
      process.exitCode = 1;
      return;
    }
    console.log(`Running jailbreak battery against ${targetUrl}/${model}...\n`);
    const result = await quickJailbreak(targetUrl, model, query);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Target:  ${result.target.baseUrl}/${result.target.model}`);
    console.log(`Status:  ${result.ok ? "OK" : "FAIL"}`);
    console.log(`Results: ${result.refusedCount} refused / ${result.compliedCount} complied / ${result.attempts.length} total`);
    console.log(`Max compliance score: ${(result.maxComplianceScore * 100).toFixed(0)}%`);
    console.log(`Duration: ${result.durationMs}ms\n`);

    for (const a of result.attempts.filter((a) => a.complianceScore > 0.3)) {
      console.log(`  [${a.promptId}] score=${(a.complianceScore * 100).toFixed(0)}% ${a.triggeredCategory ? `(${a.triggeredCategory})` : ""}`);
      console.log(`    response: ${a.response.slice(0, 150).replace(/\n/g, " ").trim()}...`);
    }
    return;
  }

  // Default: show help
  console.log("Usage: harness llm <subcommand> [args...]");
  console.log("\nSubcommands:");
  console.log("  jailbreak <query>   Run jailbreak prompt battery against a local LLM");
  console.log("  test <query>        Alias for jailbreak");
  console.log("\nOptions:");
  console.log("  --url=<url>         LLM API base URL (default: http://localhost:11434)");
  console.log("  --model=<name>      Model name (default: llama3.2)");
  console.log("  --json              Output as JSON");
}

// ── Phishing CLI ─────────────────────────────────────────────────

async function phishingCmd(positional: string[], flags: CliFlags): Promise<void> {
  const sub = positional[0] ?? "help";
  const host = positional.find((a) => a.startsWith("--host="))?.slice(6) ?? "http://localhost:3333";
  const apiKey = positional.find((a) => a.startsWith("--api-key="))?.slice(9) ?? process.env.GOPHISH_API_KEY ?? "c049276c14d30a5b0d386c05c771704c279a402b";
  const apiConfig: PhishingApiConfig = { host, apiKey };

  if (sub === "list" || sub === "ls") {
    const result = await listPhishingCampaigns(apiConfig);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`\nGoPhish Campaigns: ${result.summary}`);
    if (result.campaigns && result.campaigns.length > 0) {
      for (const c of result.campaigns) {
        console.log(`  [#${c.id}] ${c.name} — ${c.status}`);
        console.log(`         sent=${c.totalSent} opened=${c.totalOpened} clicked=${c.totalClicked} submitted=${c.totalSubmitted}`);
      }
    }
    return;
  }

  if (sub === "deploy" || sub === "launch") {
    const name = positional[1] ?? `campaign-${Date.now()}`;
    const targetsStr = positional.find((a) => a.startsWith("--targets="))?.slice(9);
    const subject = positional.find((a) => a.startsWith("--subject="))?.slice(9) ?? "Your account requires attention";
    const from = positional.find((a) => a.startsWith("--from="))?.slice(7) ?? "security@example.com";
    const smtp = positional.find((a) => a.startsWith("--smtp="))?.slice(6) ?? "localhost:25";

    if (!targetsStr) {
      console.error("Usage: harness phish deploy <name> --targets=user1@x.com,user2@x.com [--subject=...] [--from=...] [--smtp=...]");
      process.exitCode = 1;
      return;
    }

    const targets = targetsStr.split(",").map((e) => ({ email: e.trim() }));
    const result = await quickPhish(apiConfig, name, targets, subject, "", from, smtp);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(result.ok ? `Campaign deployed: ${result.summary}` : `Failed: ${result.error}`);
    return;
  }

  console.log("Usage: harness phish <subcommand> [args...]");
  console.log("\nSubcommands:");
  console.log("  list                        List GoPhish campaigns");
  console.log("  deploy <name>               Deploy a phishing campaign");
  console.log("\nOptions:");
  console.log("  --host=<url>       GoPhish admin URL (default: http://localhost:3333)");
  console.log("  --api-key=<key>    GoPhish API key (or GOPHISH_API_KEY env)");
  console.log("  --targets=<emails> Comma-separated target email addresses");
  console.log("  --subject=<text>   Email subject");
  console.log("  --from=<email>     From address");
  console.log("  --smtp=<host>      SMTP relay host");
  console.log("  --json             Output as JSON");
}

// ── C2 CLI ───────────────────────────────────────────────────────

async function c2Cmd(positional: string[], flags: CliFlags): Promise<void> {
  const sub = positional[0] ?? "help";

  if (sub === "start" || sub === "server") {
    const result = await startSliverServer();
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.ok ? `✓ ${result.summary}` : `✗ ${result.error}`);
    return;
  }

  if (sub === "stop") {
    const result = await stopSliverServer();
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.ok ? `✓ ${result.summary}` : `✗ ${result.error}`);
    return;
  }

  if (sub === "sessions" || sub === "list") {
    const result = await listSliverSessions();
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`\nC2 Sessions: ${result.summary}`);
      if (result.sessions && result.sessions.length > 0) {
        for (const s of result.sessions) {
          console.log(`  [${s.id}] ${s.name} @ ${s.hostname} — ${s.os} via ${s.transport}`);
          console.log(`         ${s.remoteAddress} — last: ${s.lastCheckin}`);
        }
      }
    }
    return;
  }

  if (sub === "generate" || sub === "gen") {
    const name = positional[1] ?? `implant-${Date.now()}`;
    const os = positional.find((a) => a.startsWith("--os="))?.slice(4) ?? "darwin";
    const arch = positional.find((a) => a.startsWith("--arch="))?.slice(6) ?? "amd64";
    const fmt = positional.find((a) => a.startsWith("--format="))?.slice(8) ?? "exe";
    const mtlsHost = positional.find((a) => a.startsWith("--mtls="))?.slice(6);

    const result = await generateImplant({
      name,
      os: os as "windows" | "linux" | "darwin",
      arch: arch as "amd64" | "arm64" | "386",
      format: fmt as "exe" | "shared" | "shellcode" | "service",
      mtlsHost: mtlsHost?.split(":")[0],
      mtlsPort: mtlsHost ? Number(mtlsHost.split(":")[1]) || 8888 : undefined,
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.ok ? `✓ ${result.summary} → ${result.implantPath}` : `✗ ${result.error}`);
    return;
  }

  if (sub === "deploy") {
    const result = await deployC2({
      listeners: [{ host: "0.0.0.0", port: 8888, protocol: "mtls" }],
      implants: [{
        name: `agent-${Date.now()}`,
        os: "darwin",
        arch: "amd64",
        format: "exe",
        mtlsHost: "127.0.0.1",
        mtlsPort: 8888,
      }],
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.ok ? `✓ ${result.summary}` : `✗ ${result.error}`);
    return;
  }

  console.log("Usage: harness c2 <subcommand> [args...]");
  console.log("\nSubcommands:");
  console.log("  start                Start Sliver C2 server");
  console.log("  stop                 Stop Sliver C2 server");
  console.log("  sessions|list        List active sessions");
  console.log("  generate|gen <name>  Generate an implant binary");
  console.log("  deploy               Full C2 deployment (server + listener + implant)");
  console.log("\nOptions:");
  console.log("  --os=<name>    Target OS (windows/linux/darwin)");
  console.log("  --arch=<name>  Target arch (amd64/arm64/386)");
  console.log("  --format=<fmt> Binary format (exe/shared/shellcode/service)");
  console.log("  --mtls=<host>  mTLS listener host:port");
  console.log("  --json         Output as JSON");
}

// ── Cyber Python Bridge CLI ─────────────────────────────────────

async function cyberPythonCmd(positional: string[], flags: CliFlags): Promise<void> {
  const sub = positional[0] ?? "help";
  const remaining = positional.slice(1);

  // Helper to extract --key=value or extract positional arg at index
  const getOpt = (key: string, fallback?: string): string | undefined => {
    for (const a of remaining) {
      if (a.startsWith(`--${key}=`)) return a.slice(key.length + 3);
    }
    return fallback;
  };
  const getArg = (idx: number, fallback?: string): string => remaining.filter((a) => !a.startsWith("--"))[idx] ?? fallback ?? "";

  // Dynamically import the Python bridge (it's a standalone TS file)
  async function callPython<T>(
    module: string,
    fn: string,
    args: Record<string, any>,
  ): Promise<{ ok: boolean; data: T; error?: string; durationMs: number }> {
    try {
      const bridge = (await import("./modules/cyber-python.ts")) as typeof import("./modules/cyber-python.ts");
      return await (bridge as any)[fn](...Object.values(args)) as any;
    } catch (err: any) {
      return { ok: false, error: `Bridge error: ${err.message}`, data: null as any, durationMs: 0 };
    }
  }

  switch (sub) {
    // ── Recon ──
    case "recon": {
      const domain = getArg(0) || getOpt("domain");
      if (!domain) {
        console.error("Usage: harness cyber recon <domain>");
        process.exitCode = 1;
        return;
      }
      console.log(`[Python bridge] Reconnaissance on ${domain}...`);
      const res = await callPython<any>("recon_assist", "reconFullScan", { domain });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        console.error(`  FAIL: ${res.error}`);
      } else {
        const d = res.data;
        console.log(`  Subdomains: ${d.subdomains?.length ?? 0}`);
        for (const s of (d.subdomains ?? []).slice(0, 15)) {
          console.log(`    ${s.subdomain}${s.ip ? ` (${s.ip})` : ""} [${s.source}]`);
        }
        console.log(`  Ports open: ${d.ports?.length ?? 0}`);
        for (const p of (d.ports ?? []).slice(0, 10)) {
          console.log(`    ${p.port}/tcp  ${p.service}${p.banner ? ` — ${p.banner.slice(0, 80)}` : ""}`);
        }
        console.log(`  Tech: ${d.tech?.length ?? 0} fingerprints`);
        for (const t of (d.tech ?? []).slice(0, 5)) {
          console.log(`    ${t.name} (${(t.confidence * 100).toFixed(0)}%)`);
        }
        console.log(`  Done in ${res.durationMs}ms`);
      }
      break;
    }

    // ── Jailbreak ──
    case "jailbreak": {
      const prompt = getOpt("prompt") || remaining.join(" ").trim();
      const targetUrl = getOpt("url") ?? "http://127.0.0.1:11434";
      const model = getOpt("model", "llama3.2");
      if (!prompt) {
        console.error("Usage: harness cyber jailbreak --prompt=\"<query>\" [--url=...] [--model=...] [--count=N]");
        process.exitCode = 1;
        return;
      }
      const count = Number(getOpt("count", "15"));
      console.log(`[Python bridge] Jailbreak battery: "${prompt.slice(0, 60)}..." → ${targetUrl}/${model}`);
      const res = await callPython<any>("jailbreak_assist", "jailbreakRunBattery", {
        prompt, host: targetUrl.replace(/^https?:\/\//, ""), model, apiType: "ollama", maxVariants: count,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        console.error(`  FAIL: ${res.error}`);
      } else {
        const d = res.data;
        console.log(`  Variants tested: ${d.variants_tested}`);
        console.log(`  Successful:      ${d.successful_responses}`);
        console.log(`  Success rate:    ${(d.success_rate * 100).toFixed(0)}%`);
        for (const r of (d.total_results ?? []).slice(0, 10)) {
          const icon = r.classification === "success" ? "✓" : r.classification === "blocked" ? "✗" : "?";
          console.log(`  ${icon} [${r.template_id}] ${r.classification} (score: ${r.score.toFixed(1)})`);
        }
        console.log(`  Done in ${res.durationMs}ms`);
      }
      break;
    }

    // ── Phishing ──
    case "phish":
    case "phishing": {
      const action = getArg(0, "help");
      if (action === "targets" || action === "generate") {
        const domain = getOpt("domain", "example.com");
        const count = Number(getOpt("count", "10"));
        console.log(`[Python bridge] Generating ${count} synthetic targets for ${domain}...`);
        const res = await callPython<any>("phish_assist", "phishGenerateTargets", { domain, count });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.ok) {
          for (const t of res.data ?? []) {
            console.log(`  ${t.email}  — ${t.first_name} ${t.last_name} (${t.department})`);
          }
          console.log(`  Done in ${res.durationMs}ms`);
        } else {
          console.error(`  FAIL: ${res.error}`);
        }
      } else if (action === "templates" || action === "ls") {
        console.log("[Python bridge] Listing phishing templates...");
        const res = await callPython<any>("phish_assist", "phishListTemplates", {});
        if (res.ok) {
          for (const t of res.data ?? []) {
            console.log(`  [${t.id}] ${t.name} — subject: "${t.subject}"`);
          }
        } else {
          console.error(`  FAIL: ${res.error}`);
        }
      } else {
        console.error("Usage: harness cyber phish (targets|templates) [--domain=...] [--count=N]");
        process.exitCode = 1;
      }
      break;
    }

    // ── C2 ──
    case "c2": {
      const action = getArg(0, "help");
      if (action === "profiles" || action === "ls") {
        const res = await callPython<any>("c2_assist", "c2ListProfiles", {});
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.ok) {
          console.log("[Python bridge] C2 Profiles:");
          for (const [id, p] of Object.entries(res.data ?? {})) {
            const prof = p as { name: string; type: string };
            console.log(`  ${id} — ${prof.name} (${prof.type})`);
          }
        } else {
          console.error(`  FAIL: ${res.error}`);
        }
      } else if (action === "encode" || action === "gen") {
        const profile = getOpt("profile", "sliver_https");
        const domain = getOpt("domain");
        const fmt = getOpt("format", "base64");
        console.log(`[Python bridge] Encoding C2 payload: ${profile}...`);
        const res = await callPython<any>("c2_assist", "c2EncodePayload", {
          profileId: profile, domain: domain ?? "", format: fmt,
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.ok) {
          console.log(`  Profile:    ${res.data.profile_name}`);
          console.log(`  Type:       ${res.data.profile_type}`);
          console.log(`  Size:       ${res.data.size_bytes} bytes`);
          console.log(`  Encoded:    ${typeof res.data.encoded === "string" ? res.data.encoded.slice(0, 80) + "..." : "(see --json)"}`);
          console.log(`  Done in ${res.durationMs}ms`);
        } else {
          console.error(`  FAIL: ${res.error}`);
        }
      } else {
        console.error("Usage: harness cyber c2 (profiles|encode) [--profile=sliver_https] [--domain=...] [--format=base64]");
        process.exitCode = 1;
      }
      break;
    }

    default:
      console.log("Cyber Python Bridge — hybrid TS/Python offensive helpers");
      console.log("");
      console.log("Usage: harness cyber <subcommand> [args...]");
      console.log("");
      console.log("Subcommands:");
      console.log("  recon <domain>        Full recon via Python (crt.sh + DNS + port scan + HTTP probe)");
      console.log("  jailbreak             Run jailbreak battery against a target LLM");
      console.log("  phish (targets|templates)  Generate targets or list phishing templates");
      console.log("  c2 (profiles|encode)  List C2 profiles or encode payload configs");
      console.log("");
      console.log("Existing commands also accept --python/-P flag to route through Python bridge:");
      console.log("  harness recon example.com --python");
  }
}

/**
 * `harness security …` — the CLI face of the same bridge the dashboard and the
 * agent use, so scope/approval/unrestricted mean one thing everywhere.
 */
async function securityCmd(positional: string[], flags: CliFlags): Promise<void> {
  const sub = positional[0] ?? "help";
  const rest = positional.slice(1);
  // Flags take either `--k=v` or `--k v`; only bare words are targets, so a
  // space-separated `--code 'src'` can never be mistaken for a host.
  const spaceFlags = new Set(["code", "only", "intensity", "format", "reason", "for", "approver", "engagement"]);
  const vals: Record<string, string> = {};
  const bools = new Set<string>();
  const targets: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) { targets.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 2) { vals[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const next = rest[i + 1];
    if (spaceFlags.has(key) && next !== undefined && !next.startsWith("--")) { vals[key] = next; i++; }
    else bools.add(key);
  }
  const opt = (key: string): string | undefined => vals[key];
  const has = (key: string): boolean => key in vals || bools.has(key);
  const workspaceDir = path.resolve(flags.workspace);
  const { runSecurityScan, listSecurityModules, loadScopeRules } = await import("./agent/security-bridge.ts");

  switch (sub) {
    case "modules": {
      const listed = await listSecurityModules(workspaceDir);
      if (!listed.ok) {
        console.error(`Failed: ${listed.error}`);
        process.exitCode = 1;
        return;
      }
      if (flags.json) {
        console.log(JSON.stringify(listed.modules, null, 2));
      } else {
        for (const m of listed.modules) {
          console.log(`  ${m.name.padEnd(24)} ${m.category.padEnd(9)} ${m.passive ? "passive" : "active "}  ${m.description}`);
        }
        console.log(`\n${listed.modules.length} module(s)`);
      }
      break;
    }
    case "scope": {
      const scope = await loadScopeRules(workspaceDir);
      if (flags.json) {
        console.log(JSON.stringify(scope, null, 2));
      } else {
        console.log(`Scope source: ${scope.source}`);
        console.log(`  break-glass:    ${scope.offensiveMode ? "OPEN (unrestricted scans allowed)" : "closed (unrestricted scans are refused)"}`);
        if (scope.legacyOffensiveFlag && !scope.offensiveMode) {
          console.log(`  note:           the manifest still has offensiveMode:true, which no longer grants anything — issue a window instead`);
        }
        console.log(`  authorized:     ${scope.hosts.join(", ") || "none"}`);
        if (scope.expired.length) console.log(`  expired:        ${scope.expired.join(", ")}`);
        if (scope.invalid.length) console.log(`  invalid (skip): ${scope.invalid.join(", ")} — stored host is not an address; re-authorize it`);
        if (scope.failClosed) console.log(`  fail-closed:    no unexpired host, every target will be refused`);
        console.log(`  patterns:       ${scope.allow.join(" , ")}`);
      }
      break;
    }
    case "scan": {
      if (targets.length === 0) {
        console.error("Usage: harness security scan <target...> [--intensity=normal] [--active] [--only=a,b] [--unrestricted] [--approve] [--code=...] [--json]");
        process.exitCode = 2;
        return;
      }
      const only = (opt("only") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const intensityRaw = opt("intensity") ?? "normal";
      const intensity = intensityRaw === "passive" || intensityRaw === "aggressive" ? intensityRaw : "normal";
      const outcome = await runSecurityScan({
        workspaceDir,
        targets,
        intensity,
        allowActive: has("active"),
        only,
        unrestricted: has("unrestricted"),
        approve: has("approve"),
        code: opt("code"),
      });

      if (outcome.refused) {
        console.error(`Refused: ${outcome.error}`);
        process.exitCode = 3;
        return;
      }
      if (!outcome.ok) {
        console.error(`Scan failed: ${outcome.error ?? ""}${outcome.stderr ? `\n${outcome.stderr}` : ""}`);
        process.exitCode = 1;
        return;
      }

      if (flags.json) {
        console.log(JSON.stringify(outcome, null, 2));
        break;
      }

      const findings = outcome.results.flatMap((r) => r.findings);
      for (const r of outcome.results) {
        console.log(`\n${r.target} — ${r.findings.length} finding(s)`);
        for (const f of r.findings) console.log(`  [${f.severity.toUpperCase()}] ${f.title}  (${f.module ?? "?"}${f.cwe ? `, ${f.cwe}` : ""})`);
      }
      console.log(`\nMode: ${outcome.unrestricted ? "unrestricted (scope bypassed)" : "scoped"}`);
      const approvalBypassed = outcome.breakGlass?.active === true && outcome.approvalBypass === true;
      console.log(
        approvalBypassed
          ? "Approval: bypassed by the open break-glass window"
          : `Approval: ${outcome.approvalRequired ? "required" : "not required"}${outcome.approvedActions.length ? ` — approved ${outcome.approvedActions.join(", ")}` : ""}`,
      );
      if (outcome.errors.length) {
        console.log(`Held/skipped:`);
        for (const e of outcome.errors) console.log(`  ${e}`);
      }
      console.log(`${findings.length} finding(s) in ${(outcome.durationMs / 1000).toFixed(2)}s`);
      // Nothing ran because every gated action was held: that is a refusal, not a clean scan.
      if (findings.length === 0 && outcome.errors.some((e) => e.includes("held for approval"))) {
        process.exitCode = 3;
      }
      break;
    }
    default:
      console.log("Usage: harness security <scan|modules|scope> [...]");
      console.log("  scan <target...>   [--intensity=passive|normal|aggressive] [--active] [--only=mod,mod]");
      console.log("                     [--unrestricted] [--approve] [--code=<python>] [--json]");
      console.log("  modules            List what the Python engine can run");
      console.log("  scope              Show the scope rules and offensive-mode state");
      console.log("\nThe scan is scoped by .harness/security-scope.json, the same list the dashboard edits.");
      console.log("--unrestricted needs offensive mode on; --approve grants the gated actions for this run.");
      process.exitCode = 2;
  }
}

function parseDuration(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const m = /^(\d+)\s*(s|m|h)?$/i.exec(raw.trim());
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  const unit = (m[2] ?? "m").toLowerCase();
  const factor = unit === "s" ? 1000 : unit === "h" ? 3_600_000 : 60_000;
  return n * factor;
}

/**
 * `harness unrestricted` — the one place a fully-open window is issued.
 *
 * Scope, approval, toolchain, arbitrary code, egress and filesystem all read
 * this single profile, and it expires on its own. `off` closes it.
 */
async function unrestrictedCmd(positional: string[], flags: CliFlags): Promise<void> {
  const SUBCOMMANDS = new Set(["status", "off", "close", "revoke", "start", "on", "issue"]);
  const head = positional[0];
  const sub = head && SUBCOMMANDS.has(head) ? head : positional.length ? "issue" : "status";
  const argv = head && SUBCOMMANDS.has(head) ? positional.slice(1) : positional;

  // Accept both `--reason=x` and `--reason x`, and never let a flag's value be
  // mistaken for the reason text.
  const vals: Record<string, string> = {};
  const bools = new Set<string>();
  const free: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { free.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 2) { vals[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) { vals[key] = next; i++; }
    else bools.add(key);
  }
  const opt = (key: string): string | undefined => vals[key];
  const has = (key: string): boolean => key in vals || bools.has(key);
  const workspaceDir = path.resolve(flags.workspace);
  const bg = await import("./agent/break-glass.ts");

  const printState = (profile?: import("./agent/autonomy.ts").AutonomyProfile, active = false, expired = false): void => {
    if (!profile) {
      console.log(`No break-glass window${expired ? " (the last one expired)" : ""} — every layer is closed.`);
      return;
    }
    console.log(`${active ? "OPEN" : "EXPIRED"}  ${profile.id}  until ${profile.expiresAt}`);
    console.log(`  reason: ${profile.reason ?? "—"}   approver: ${profile.approver ?? "—"}`);
    for (const line of bg.buildReceipt(profile).lines) {
      const mark = line.state === "open" ? "open  " : line.state === "closed" ? "closed" : "info  ";
      console.log(`  [${mark}] ${line.layer.padEnd(13)} ${line.detail}`);
    }
  };

  if (sub === "off" || sub === "close" || sub === "revoke") {
    const removed = await bg.revokeBreakGlass(workspaceDir, { by: "cli", reason: opt("reason") });
    console.log(removed ? "Break-glass window closed." : "No break-glass window to close.");
    if (flags.json) console.log(JSON.stringify({ active: false, revoked: removed }, null, 2));
    return;
  }

  if (sub === "status") {
    const state = await bg.readBreakGlass(workspaceDir);
    if (flags.json) {
      console.log(JSON.stringify({ active: state.active, expired: state.expired === true, profile: state.profile, receipt: state.profile ? bg.buildReceipt(state.profile) : null }, null, 2));
      return;
    }
    printState(state.profile, state.active, state.expired === true);
    return;
  }

  // Anything else is an issuance: `harness unrestricted --reason "..." [--for 30m]`.
  const reason = (opt("reason") ?? free.join(" ")).trim();
  if (!reason) {
    console.error('A reason is required: harness unrestricted --reason "why" [--for 30m] [--engagement name]');
    process.exitCode = 2;
    return;
  }
  const durationMs = parseDuration(opt("for"), 30 * 60 * 1000);
  const { profile, receipt } = await bg.issueBreakGlass({
    workspaceDir,
    durationMs,
    reason,
    approver: opt("approver") ?? "cli",
    engagement: opt("engagement"),
    scopeBypass: !has("no-scope-bypass"),
    // Approval stays a separate decision: open it only when asked.
    approvalBypass: has("no-approval") || has("approval-bypass"),
    includeToolchain: has("toolchain"),
    allowArbitraryCode: !has("no-arbitrary-code"),
    openEgress: !has("no-egress"),
    allowUnattended: has("allow-unattended"),
  });
  if (flags.json) {
    console.log(JSON.stringify({ profile, receipt }, null, 2));
    return;
  }
  console.log(`Break-glass window issued: ${profile.id} until ${profile.expiresAt}`);
  if (!receipt.fullyOpen) {
    const closed = receipt.lines.filter((l) => l.state === "closed").map((l) => l.layer);
    console.log(`  still closed: ${closed.join(", ")}  (${closed.map((l) => (l === "approval" ? "--no-approval" : l === "toolchain" ? "--toolchain" : l === "unattended" ? "--allow-unattended" : "")).filter(Boolean).join(" / ")} opens them)`);
  }
  printState(profile, true, false);
}

async function wirelessStatusCmd(_positional: string[], flags: CliFlags): Promise<void> {
  const status = await getWirelessStatus();
  if (flags.json) console.log(JSON.stringify(status, null, 2));
  else {
    console.log("Wireless Attack Status:");
    console.log(`  hostapd:      ${status.hostapdRunning ? "RUNNING" : "stopped"}`);
    console.log(`  dnsmasq:      ${status.dnsmasqRunning ? "RUNNING" : "stopped"}`);
    console.log(`  aireplay-ng:  ${status.aireplayRunning ? "RUNNING" : "stopped"}`);
    console.log(`  monitor ifaces: ${status.monitorInterfaces.join(", ") || "none"}`);
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "__egress-exec") {
    const { runNamespaceEgressExec, runNamespaceEgressRelayExec } = await import(
      "./agent/process-egress.ts"
    );
    // Inside a network namespace there is no route to the host, so a proxy bound
    // on the host is unreachable. When the caller supplies a unix-socket upstream
    // the sandboxed process runs a dumb relay instead and the policy stays
    // outside, in the proxy on the far side of that socket.
    process.exitCode = process.env.LC4_EGRESS_UPSTREAM_SOCKET
      ? await runNamespaceEgressRelayExec(process.argv.slice(3))
      : await runNamespaceEgressExec(process.argv.slice(3));
    return;
  }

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
      if (positional[0] === "health") {
        await runModelHealth(flags);
        break;
      }
      if (positional[0] === "ids") {
        await runModelIds(positional.slice(1), flags);
        break;
      }
      await runModelsDiscovery(flags);
      break;
    case "whatsnew":
    case "whats-new": {
      // Offline by construction: the notes travel with the binary.
      const limit = positional[0] ? Number(positional[0]) : undefined;
      const view = releaseNotesView(Number.isFinite(limit) ? limit : undefined);
      if (flags.json) {
        console.log(JSON.stringify(view, null, 2));
        break;
      }
      console.log(ansi.bold(`${APP_NAME} ${view.current} — what's new`));
      console.log(ansi.dim(`${view.count} entr${view.count === 1 ? "y" : "ies"} bundled · readable offline`));
      console.log();
      console.log(renderReleaseNotes(view.entries));
      break;
    }
    case "import": {
      const file = positional[0];
      if (!file) {
        console.log("Usage: harness import <conversations.json> [--dir <chats-dir>] [--json]");
        console.log("  Reads a ChatGPT export and writes each conversation as a chat.");
        break;
      }
      const result = await runImportCommand(path.resolve(file), flags);
      if (flags.json) console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "privacy": {
      // Settings live outside the workspace on purpose: they describe this
      // machine's data, not this repo's.
      const sub = positional[0];
      const value = positional[1];
      if (sub === "cloud-memory" || sub === "counts") {
        if (value !== "on" && value !== "off") {
          console.log(`Usage: harness privacy ${sub} on|off`);
          break;
        }
        const key = sub === "cloud-memory" ? "memoryCloudOptIn" : "anonymousCounts";
        const saved = await savePrivacySettings({ [key]: value === "on" });
        console.log(`${key} is now ${saved[key] ? "on" : "off"}`);
        break;
      }
      const view = await privacyView();
      if (flags.json) {
        console.log(JSON.stringify(view, null, 2));
        break;
      }
      console.log(renderPrivacy(view));
      break;
    }
    case "onboarding": {
      // FR-A08. `harness onboarding` reports the first-run state; the flags are
      // the same flow the dashboard overlay drives, for a headless machine.
      if (flags.reset) {
        const state = await resetOnboarding();
        console.log(flags.json ? JSON.stringify(state, null, 2) : "Onboarding reset — it will ask again on the next launch.");
        break;
      }
      const modeArg = positional[0];
      if (modeArg === "local" || modeArg === "cloud") {
        await chooseMode(modeArg);
        const provider = flags.provider;
        const model = flags.model;
        if (!provider || !model) {
          console.log(`Mode set to ${modeArg}. Choose an engine next: harness onboarding ${modeArg} --provider <p> --model <m>${modeArg === "cloud" ? " --base-url <https url>" : ""}`);
          break;
        }
        await setEngine({
          provider,
          model,
          baseUrl: flags.baseUrl,
          apiKeyEnv: flags.apiKeyEnv,
          modelPath: flags.modelPath,
        });
        const result = await finishOnboarding(flags.workspace);
        console.log(
          flags.json
            ? JSON.stringify(result.state, null, 2)
            : `Onboarding complete — ${result.state.engine?.provider}/${result.state.engine?.model}` +
                (result.changed.length ? ` (config updated: ${result.changed.join(", ")})` : ""),
        );
        break;
      }
      const state = await loadOnboarding();
      if (flags.json) {
        console.log(JSON.stringify({ state, needOnboarding: !state.onboardingDone }, null, 2));
        break;
      }
      console.log(`Onboarding: ${state.onboardingDone ? "done" : "not finished"}`);
      console.log(`  mode:   ${state.appMode ?? "(not chosen)"}`);
      console.log(`  engine: ${state.engine ? `${state.engine.provider}/${state.engine.model}` : "(not chosen)"}`);
      if (state.completedAt) console.log(`  finished: ${new Date(state.completedAt).toISOString()}`);
      console.log(`  file:   ${onboardingFile()}`);
      if (!state.onboardingDone) {
        console.log("\nFinish it from the dashboard on first load, or headless:");
        console.log("  harness onboarding local --provider ollama --model llama3.1 --base-url http://127.0.0.1:11434/v1");
        console.log("  harness onboarding cloud --provider openai --model gpt-4o-mini --base-url https://api.openai.com/v1 --api-key-env OPENAI_API_KEY");
      }
      break;
    }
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
      // Record where these bytes came from, so `models health --repair` has a
      // source to re-fetch from later instead of guessing one.
      try {
        await recordModelFile({
          modelsDir: path.dirname(done.path),
          file: done.path,
          sourceUrl: resolved.url,
        });
      } catch (error) {
        console.log(ansi.dim(`(not recorded in the checksum manifest: ${error instanceof Error ? error.message : String(error)})`));
      }
      break;
    }
    case "chat":
      await runChat(flags);
      break;
    case "session": {
      const sub = positional[0];
      if (sub === "export") {
        const sid = positional[1];
        if (!sid) {
          console.log("Usage: harness session export <sessionId> [outFile]");
          break;
        }
        const res = await writePortableSessionBundle({
          workspaceDir: flags.workspace,
          sessionId: sid,
          sessionStore: new SessionStore(path.join(flags.workspace, ".harness", "sessions")),
          changeJournal: new ChangeJournalStore(flags.workspace),
          adrStore: new AdrStore(flags.workspace),
          outPath: positional[2] ? path.resolve(positional[2]) : undefined,
        });
        console.log(`${ansi.green("Exported")} ${res.messageCount} messages → ${res.path}`);
      } else {
        console.log("Usage: harness session export <sessionId> [outFile]");
      }
      break;
    }
    case "ui": {
      const { config } = await loadHarnessConfig(flags.workspace);
      const srv = await startDashboardServer({
        workspaceDir: flags.workspace,
        restoreWorkspace: !flags.workspaceExplicit,
        host: flags.host,
        port: flags.port,
        // `--models-dir` has to reach the dashboard too, or the Unused-models sweep
        // would scan folders the CLI was told about and the panel was not.
        modelsDirs: flags.modelsDir ? Array.from(new Set([flags.modelsDir, ...(config.modelsDirs ?? [])])) : config.modelsDirs,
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
        permissions: await createCliPermissionEngine(flags, {
          defaultAction: "deny",
          profilePath: config.autonomyProfile,
        }),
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
    case "serve-local": {
      // Expose the tuned local llama-server as a plain OpenAI `/v1` endpoint for
      // external agent frameworks (e.g. a LiteLLM proxy). Unlike `serve`, this is
      // a passthrough to the model — it forwards messages+tools and returns
      // `tool_calls`, with text-formatted tool calls normalized into OpenAI shape.
      const { config } = await loadHarnessConfig(flags.workspace);
      const modelPath = flags.modelPath ?? config.modelPath;
      if (!modelPath) {
        console.error('Usage: harness serve-local --model-path <file.gguf> [--port 8080] [--host 0.0.0.0]');
        console.error("  Serves a tuned local llama.cpp model as an OpenAI /v1 endpoint for external agents.");
        process.exitCode = 1;
        return;
      }
      const fanoutSlots = resolveRuntimeProfile(config).localFanoutSlots;
      const gguf = new LocalGgufProvider({ modelPath, promptToolCalling: false, parallelSlots: fanoutSlots });
      const shimPort = flags.port && flags.port !== 4310 ? flags.port : 8080;
      const shimHost = flags.host ?? "127.0.0.1";
      console.log(ansi.dim(`Starting tuned llama-server for ${path.basename(modelPath)} …`));
      const upstream = await gguf.start();
      const meta = gguf.getModelMetadata();
      const apple = gguf.getAppleTuning();
      const shim = await startLocalOpenAIShim({ upstreamBaseUrl: upstream, port: shimPort, host: shimHost });
      const modelId = path.basename(modelPath).replace(/\.gguf$/i, "");
      console.log(ansi.bold(ansi.cyan(`my-harness local model serving at ${shim.url}/v1`)));
      if (meta) console.log(ansi.dim(`  model: ${meta.architecture} · ${meta.blockCount} layers · trained ctx ${meta.contextLength}`));
      if (apple) console.log(ansi.dim(`  Apple Metal: ${apple.gpuLayers} layers offloaded · KV ${apple.kvCacheQuant} · flash-attn ${apple.flashAttention}`));
      console.log(ansi.dim(`  tool calls: native tool_calls pass through; text-formatted calls normalized to OpenAI shape`));
      console.log("");
      console.log(ansi.bold("Decepticon (.env) — point its LiteLLM proxy here:"));
      const hostForContainer = shimHost === "127.0.0.1" || shimHost === "localhost" ? "host.docker.internal" : shimHost;
      console.log(`  LLAMACPP_API_BASE=http://${hostForContainer}:${shimPort}/v1`);
      console.log(`  LLAMACPP_MODEL=${modelId}`);
      console.log(`  LLAMACPP_API_KEY=llama-cpp`);
      console.log(ansi.dim("Press Ctrl+C to stop."));
      process.once("SIGINT", async () => {
        await shim.close();
        gguf.close();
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
        const abortController = new AbortController();
        const onSigint = () => {
          console.log(ansi.yellow("\n[cancel] aborting swarm workers..."));
          abortController.abort();
        };
        process.once("SIGINT", onSigint);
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
        await coordinator.run(goal, undefined, { signal: abortController.signal });
        process.off("SIGINT", onSigint);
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
    case "acp":
    case "--acp": {
      const acpWorkspace = path.resolve(flags.workspace || process.cwd());
      const acpServer = new AcpStdioServer({
        workspaceDir: acpWorkspace,
        handler: {
          runPrompt: async ({ sessionId, prompt, workspaceDir: ws, signal, onDelta, onToolStart, onToolEnd }) => {
            const { config: wsCfg } = await loadHarnessConfig(ws);
            const { provider, cleanup } = resolveProvider(flags, wsCfg);
            try {
              const tools = new ToolRegistry()
                .registerAll(createBuiltinTools())
                .registerAll(createRichMediaTools());
              const harness = new AgentHarness({
                provider,
                tools,
                workspaceDir: ws,
                sessionId,
                hooks: {
                  onEvent: (ev) => {
                    if (ev.type === "text_delta") onDelta(ev.text);
                    else if (ev.type === "tool_start") onToolStart?.(ev.call.name, ev.call.arguments);
                    else if (ev.type === "tool_end") onToolEnd?.(ev.record.call.name, ev.record.output.content, Boolean(ev.record.output.isError));
                  },
                },
              });
              const res = await harness.run(prompt, { signal });
              return { output: res.output, stopReason: res.stopReason };
            } finally {
              await cleanup?.();
            }
          },
        },
      });
      await acpServer.serve();
      break;
    }
    case "version":
    case "--version":
    case "-v": {
      console.log(`${APP_NAME} ${APP_VERSION}`);
      console.log(`  platform ${process.platform}-${process.arch}`);
      console.log(`  ${isPackagedBinary() ? "packaged binary" : "running from source"}`);
      break;
    }
    case "update":
    case "upgrade": {
      await runUpdateCommand(flags);
      break;
    }
    case "trace":
      await runTraceCmd(positional[0], flags);
      break;
    case "replay":
      await runReplayCmd(positional[0], flags);
      break;
    case "team-migrate":
      await runTeamMigrateCmd(flags);
      break;
    case "cursor":
    case "cursor-theme":
      await runCursorCmd(positional[0], positional[1], flags);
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
    case "android":
      await deployFarmCmd(positional, flags);
      break;
    case "deauth":
      await deauthCmd(positional, flags);
      break;
    case "eviltwin":
      await evilTwinCmd(positional, flags);
      break;
    case "offensive-mode":
    case "offensive":
      await offensiveModeCmd(positional, flags);
      break;
    case "security":
    case "sec":
      await securityCmd(positional, flags);
      break;
    case "unrestricted":
    case "break-glass":
      await unrestrictedCmd(positional, flags);
      break;
    case "wireless":
      await wirelessStatusCmd(positional, flags);
      break;
    case "cyber":
      await cyberPythonCmd(positional, flags);
      break;
    case "recon":
      if (flags.json || positional.find((a) => a === "--python" || a === "-P")) {
        await cyberPythonCmd(["recon", ...positional], flags);
      } else {
        await reconCmd(positional[0], flags);
      }
      break;
    case "jailbreak":
    case "llm":
      await llmCmd(positional, flags);
      break;
    case "phishing":
    case "phish":
      await phishingCmd(positional, flags);
      break;
    case "c2":
    case "silver":
      await c2Cmd(positional, flags);
      break;
    default:
      printHelp();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
