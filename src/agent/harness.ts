import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compressToolOutput, type ToolCompressionMode } from "./caveman.ts";
import type { CheckpointManager } from "./checkpoint.ts";
import { ContextManager } from "./context.ts";
import { CRASH_RESILIENT_SYSTEM_PROTOCOL, type CrashResilientMemory } from "./crash-memory.ts";
import { removeApprovalMetadata } from "./command-approvals.ts";
import {
  ChatFilesystemPolicyStore,
  getChatFilesystemPolicyStore,
  type FilesystemAccessMode,
} from "./filesystem-policy.ts";
import { collectToolPaths } from "./autonomy.ts";
import {
  EgressGrantStore,
  extractHttpUrls,
  getEgressGrantStore,
} from "./egress-policy.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { fitPromptSections, type PromptSection } from "./prompt-budget.ts";
import { getProviderCircuitBreaker } from "./providers/circuit-breaker.ts";
import { ReplayDivergenceError, type ReplayRecorder } from "./replay.ts";
import { Tracer, type SpanHandle } from "./tracing.ts";
import {
  costFromCapabilities,
  resolveCapabilities,
  type CapabilityOverrides,
} from "./providers/capabilities.ts";
import {
  estimateJsonTokens,
  estimateTextTokens,
  estimateTextTokensUncalibrated,
  trimTextToTokens,
} from "./tokenizer.ts";
import { getTokenCalibrationStore, type TokenCalibrationStore } from "./token-calibration.ts";
import { modelSupportsVision } from "./providers/openai.ts";
import { SessionStore } from "./session.ts";
import { routeUserPrompt } from "./skill-router.ts";
import { resolveRagIndex, type RagIndex, type RagRetrievalConfig } from "./rag.ts";
import { loadSessionTasks } from "./tasks.ts";
import { createBuiltinTools } from "./tools/builtins.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { installToolSearch } from "./tools/tool-search.ts";
import { createAgentControlTool } from "./tools/agent-control.ts";
import { ModelEngine, createModelEngine } from "./model-engine.ts";
import { GpuVramPlanning, createGpuVramPlanning } from "./gpu-vram-planning.ts";
import { CloudInferenceManager, createCloudInferenceManager } from "./cloud-inference.ts";
import { BillingManager, createBillingManager } from "./billing.ts";
import { SyncManager, createSyncManager } from "./sync.ts";
import { OpenAIApi, createOpenAIApi } from "./openai-api.ts";
import { FileJail, createFileJail } from "./file-jail.ts";
import { NativeSandbox, createNativeSandbox } from "./native-sandbox.ts";
import { WholeComputerAgent, createWholeComputerAgent } from "./whole-computer.ts";
import { RemoteControlAgent, createRemoteControlAgent } from "./remote-control.ts";
import { RagMemory, createRagMemory } from "./rag-memory.ts";
import { GitWorkflow, createGitWorkflow } from "./git-workflow.ts";
import { MediaAgent, createMediaAgent } from "./media.ts";
import { VoiceAgent, createVoiceAgent } from "./voice.ts";
import {
  bridgeImageAttachments,
  isImageAttachment,
  resolveVisionBridgeConfig,
  type VisionBridgeConfig,
  type VisionBridgeConfigInput,
} from "./vision-bridge.ts";
import type {
  AgentEvent,
  AgentHooks,
  AgentRunResult,
  EgressPolicy,
  ImageAttachment,
  LLMProvider,
  Message,
  PermissionResult,
  ProviderResponse,
  StopReason,
  TokenUsage,
  ToolDefinition,
  ToolExecutionRecord,
  TurnTrigger,
} from "./types.ts";
import type { ModelEngine, GpuVramPlanning, VRAMPlan, GPUInfo } from "./model-engine.ts";
import type { Executor } from "./executor.ts";
import type { SubagentManager } from "./subagent-manager.ts";
import type { GitWorkflow } from "./git-workflow.ts";
import type { MediaAgent } from "./media.ts";
import type { VoiceAgent } from "./voice.ts";
import type { RemoteAgent } from "./remote-control.ts";
import type { RagMemory } from "./rag-memory.ts";
import type { CloudInferenceManager } from "./cloud-inference.ts";
import type { BillingManager } from "./billing.ts";
import type { SyncManager } from "./sync.ts";
import type { OpenAIApi } from "./openai-api.ts";
import type { FileJail } from "./file-jail.ts";
import type { NativeSandbox } from "./native-sandbox.ts";
import type { WholeComputerAgent } from "./whole-computer.ts";
import type { ModelTier } from "./model-engine.ts";

export interface AgentHarnessOptions {
  provider: LLMProvider;
  model?: string;
  /** Persisted circuit breaker for this provider/model (default: true). */
  providerHealth?: boolean;
  /** Existing tracer to attach this run to (subagents share the root trace). */
  tracer?: Tracer;
  /** Create a local tracer for this run when no tracer is passed (default: true). */
  tracing?: boolean;
  /** OTLP/HTTP collector base URL; when set, spans are exported there as well. */
  otelEndpoint?: string;
  /** Record every provider response so the run can be replayed deterministically. */
  replayRecorder?: ReplayRecorder;
  systemPrompt?: string;
  workspaceDir?: string;
  /** Extra user-approved connected folders the agent may access alongside workspaceDir. */
  allowedDirs?: string[];
  /** Session-scoped filesystem root, mode, and sensitive-access grants. */
  filesystemPolicy?: ChatFilesystemPolicyStore;
  /** Explicit base network egress policy; session grants are merged at execution. */
  egressPolicy?: EgressPolicy;
  /** Session-scoped egress domain/endpoint grants. */
  egressPolicyStore?: EgressGrantStore;
  tools?: ToolRegistry | ToolDefinition[];
  /** Include built-in filesystem & shell tools when `tools` is omitted (default: true). */
  includeBuiltins?: boolean;
  permissions?: PermissionEngine;
  context?: ContextManager;
  sessionStore?: SessionStore;
  sessionId?: string;
  /** Identity of this agent inside the managed agent registry (for nested delegation trees). */
  agentId?: string;
  checkpoints?: CheckpointManager;
  /** Optional 4-layer crash-resilient memory coordinator (STATE.md atomic micro-checkpoints, fsync JSONL, SQLite WAL). */
  crashMemory?: CrashResilientMemory;
  /** Automatically run the Skill Registry matching loop before each user prompt (default: auto when .harness/skills exists). */
  enableSkillRouting?: boolean;
  /** Minimum score threshold for automatic skill routing (default: 2.4). */
  skillRoutingThreshold?: number;
  /**
   * Automatically retrieve relevant chunks from the embeddings RAG index
   * before each user prompt and inject them into the system prompt. `true`
   * uses defaults; pass a config to tune topK / minScore / model. Skipped
   * silently when the index is empty or the embedder is unreachable.
   * Default: off.
   */
  ragRetrieval?: boolean | RagRetrievalConfig;
  /** Execute multiple read-only tool calls in a single turn concurrently (default: true). */
  parallelTools?: boolean;
  /**
   * Plan mode: the agent may read, search and propose a step-by-step plan, but every
   * mutating tool (write/edit/delete/shell/etc.) is blocked until the user approves.
   * Can also be toggled per-run with `setPlanMode()`. Default: false.
   */
  planMode?: boolean;
  /** Caveman recoverable tool-output compression ("auto" | "aggressive" | "off"; default: "auto"). */
  toolOutputCompression?: ToolCompressionMode;
  hooks?: AgentHooks;
  maxTurns?: number;
  maxTokenBudget?: number;
  /** Optional spending cap in USD for cloud models; halts cleanly if exceeded. */
  maxSpendUsd?: number;
  temperature?: number;
  maxTokens?: number;
  /** Optional reasoning/thinking effort ("low" | "medium" | "high" | "extra" | "max"). */
  effort?: "low" | "medium" | "high" | "extra" | "max";
  /** Optional initial conversation messages (used by forked subagents). */
  initialMessages?: Message[];
  /** Nesting depth for subagents (0 = root agent). */
  depth?: number;
  /**
   * How this run was triggered. Set to "cron"/"webhook"/"automation" for
   * unattended runs so the unattended-turn guardrail gates irreversible actions.
   * Absent (or "user") means attended. Subagents inherit the root run's value.
   */
  trigger?: TurnTrigger;
  /**
   * Native vision bridge: when the active model is text-only and a turn has image
   * attachments, transcribe them to text (via a configurable OpenAI-compatible
   * vision model) and substitute the text so the model can still
  */
  visionBridge?: VisionBridgeConfigInput;
  /**
   * Model engine for multi-engine model management and GPU/VRAM planning.
   * Enables hot-swapping models, VRAM-aware loading, and parallel model execution.
   */
  modelEngine?: ModelEngine;
  /**
   * GPU/VRAM planning configuration for multi-engine model management.
   * Enables automatic VRAM-aware model loading, hot-swapping, and parallel execution.
   */
  gpuVramPlanning?: {
    /** Enable automatic VRAM-aware model loading. */
    enabled?: boolean;
    /** Maximum VRAM to use in GB. */
    maxVramGb?: number;
    /** Minimum VRAM to use in GB. */
    minVramGb?: number;
    /** Preferred GPU device index (0 = primary). */
    preferredDeviceIndex?: number;
    /** Enable model parallelism across multiple GPUs. */
    enableModelParallelism?: boolean;
    /** Model parallelism chunk size in MB. */
    modelParallelismChunkSizeMb?: number;
    /** Auto-sum free VRAM across all GPUs for multi-GPU planning. */
    sumMultiGpuFreeVram?: boolean;
    /** Offload layers to CPU when VRAM is constrained. */
    enableCpuOffload?: boolean;
  };
  /**
   * Executor for parallel, audited, approval-aware agent execution.
   * Manages tool execution with approval gates, checkpoints, and audit logging.
   */
  executor?: Executor;
  /**
   * Model engine for multi-engine model management with GPU/VRAM planning.
   * Handles model loading, unloading, hot-swapping, and VRAM planning.
   */
  modelEngine?: ModelEngine;
  /**
   * Subagent manager for parallel, audited, approval-aware agent executor.
   * Manages subagent lifecycle, delegation, and coordination.
   */
  subagentManager?: SubagentManager;
  /**
   * Git workflow agent for coding-agent Git/test/diff workflows.
   * Handles repo management, test execution, and diff-based verification.
   */
  gitWorkflow?: GitWorkflow;
  /**
   * Media generation agent for ComfyUI/MLX media generation and character training.
   * Handles image/video generation, LoRA training, and media workflows.
   */
  mediaAgent?: MediaAgent;
  /**
   * Voice agent for local voice and computer-use agents.
   * Handles speech-to-text, text-to-speech, and voice-based interactions.
   */
  voiceAgent?: VoiceAgent;
  /**
   * Remote control agent for LAN/Cloudflare mobile remote access.
   * Handles remote device access, screen sharing, and remote execution.
   */
  remoteControl?: RemoteControlAgent;
  /**
   * RAG memory agent for durable conversations, memory compaction, and context management.
   * Handles long-term memory, context compaction, and conversation history.
   */
  ragMemory?: RagMemory;
  /**
   * GPU/VRAM planning for multi-GPU setups and memory optimization.
   */
  gpuVramPlanning?: GpuVramPlanning;
  /**
   * Cloud inference manager for optional cloud inference, billing, and synchronization.
   */
  cloudInference?: CloudInferenceManager;
  /**
   * Billing manager for tracking model usage costs.
   */
  billingManager?: BillingManager;
  /**
   * Sync manager for cross-device synchronization.
   */
  syncManager?: SyncManager;
  /**
   * OpenAI-compatible API client for external model endpoints.
   */
  openAIApi?: OpenAIApi;
  /**
   * File jail for per-chat filesystem isolation.
   */
  fileJail?: FileJail;
  /**
   * Native sandbox for optional native sandboxing.
   */
  nativeSandbox?: NativeSandbox;
  /**
   * Whole-computer access agent for optional whole-computer access.
   */
  wholeComputer?: WholeComputerAgent;
  /**
   * Optional vision bridge so text-only models can "see". Omit to
   * auto-resolve enablement + endpoint from `$VISION_API_KEY` / `$DASHSCOPE_API_KEY`
   * / `$DEEPSEEK_API_KEY` and the `VISION_BRIDGE_*` env vars.
   */
  visionBridge?: VisionBridgeConfigInput;
}

const DEFAULT_SYSTEM_PROMPT = [
  "You are LightCode⁴, a precise, capable AI assistant running inside a tool-calling agent harness.",
  "Use your available tools to inspect files, make edits, and verify results rather than guessing.",
  "Keep responses concise and accurate.",
].join("\n");

/** Instruction injected while plan mode is active. */
const PLAN_MODE_ADDENDUM = [
  "",
  "",
  "## PLAN MODE ACTIVE (read-only)",
  "The user asked you to plan first. You are READ-ONLY: every file edit, delete, and mutating shell command is BLOCKED until they approve.",
  "Do this instead:",
  "1. Explore with read-only tools (`read_file`, `list_dir`, `grep`, search) to understand what the request needs.",
  "2. Call `task_write` to lay out a clear, numbered, step-by-step checklist of what you WOULD do.",
  "3. Present the plan to the user and STOP. Ask them to approve the whole plan, pick specific numbered steps, or adjust it.",
  "Do NOT attempt edits — they will be denied. Wait for the user to approve before any changes are made.",
].join("\n");

/**
 * Detect a natural-language request to plan first (e.g. "plan this first",
 * "don't make changes yet", "just show me the steps"). Lets the user trigger
 * plan mode by asking, without flipping a UI toggle or passing a flag.
 */
export function detectPlanModeRequest(prompt: string): boolean {
  const p = (prompt || "").toLowerCase();
  return (
    /\b(plan|outline|game ?plan)\b[^.]*\b(first|before you start|before starting)\b/.test(p) ||
    /\b(draft|write|make|create|give me|show me) (a|an|your|the) (plan|game ?plan)\b/.test(p) ||
    /\bdon'?t (make|apply|do|start) (any )?(changes|edits|edit|work)\b/.test(p) ||
    /\b(without (making|applying) (any )?(changes|edits)|no edits yet|don'?t edit (anything|yet))\b/.test(p) ||
    /\b(just|only) (show|tell|give) me (the|a) (plan|steps|approach)\b/.test(p) ||
    /\bwhat('?s| is) your plan\b/.test(p)
  );
}

/**
 * Detect an inline approval of a pending plan. Returns which steps the user
 * green-lit: "all" for a blanket approve, or a 1-based list for "approve 1,3".
 * Returns null when the message is not an approval.
 */
export function detectPlanApproval(prompt: string): { steps: number[] | "all" } | null {
  const p = (prompt || "").trim().toLowerCase();
  if (!/\b(approve|approved|go ahead|proceed|do it|execute|run it|lgtm|ship it|yes,? (go|do|proceed|execute))\b/.test(p)) {
    return null;
  }
  // Pull explicit step numbers if present: "approve 1,3", "do steps 2 and 4", "proceed with 1-3".
  const nums = new Set<number>();
  const rangeRe = /\b(\d+)\s*(?:-|to|through|–)\s*(\d+)\b/g;
  let rm: RegExpExecArray | null;
  while ((rm = rangeRe.exec(p))) {
    const a = Number(rm[1]);
    const b = Number(rm[2]);
    if (a > 0 && b >= a && b - a < 100) for (let i = a; i <= b; i++) nums.add(i);
  }
  const listPart = p.replace(rangeRe, " ");
  for (const m of listPart.matchAll(/\b(\d+)\b/g)) {
    const n = Number(m[1]);
    if (n > 0 && n < 1000) nums.add(n);
  }
  return nums.size > 0 ? { steps: [...nums].sort((a, b) => a - b) } : { steps: "all" };
}

/** Format host OS cleanly (e.g. "macOS (Darwin 25.0.0, arm64)"). */
export function formatHostOs(): string {
  const plat = os.platform();
  const rel = os.release();
  const arch = os.arch();
  if (plat === "darwin") return `macOS (Darwin ${rel}, ${arch})`;
  if (plat === "win32") return `Windows (${rel}, ${arch})`;
  if (plat === "linux") return `Linux (${rel}, ${arch})`;
  return `${plat} (${rel}, ${arch})`;
}

/**
 * Build the live runtime identity prompt for LightCode⁴.
 * Regenerated on every turn so switching models/providers mid-chat updates immediately.
 */
export function buildLightCodeIdentityPrompt(opts: {
  providerLabel: string;
  modelLabel: string;
  now?: Date;
  osLabel?: string;
}): string {
  const now = opts.now ?? new Date();
  const dateLong = new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(now);
  const dateIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const osLabel = opts.osLabel ?? formatHostOs();
  const providerLabel = opts.providerLabel.trim() || "Unknown Provider";
  const modelLabel = opts.modelLabel.trim() || "default";

  return [
    "## IDENTITY & LIVE RUNTIME CONTEXT",
    "- Name: **LightCode⁴**",
    `- Active Model: \`${modelLabel}\``,
    `- Active Provider: \`${providerLabel}\``,
    `- Today's Date: ${dateLong} (${dateIso})`,
    `- Operating System: ${osLabel}`,
    "",
    "Strict identity & greeting rules:",
    "1. You are **LightCode⁴**.",
    "2. Do **NOT** introduce yourself or state your name, active model, provider, date, or OS on normal requests, coding tasks, or follow-up turns.",
    `3. **ONLY** state your intro (**LightCode⁴**, active model \`${modelLabel}\`, active provider \`${providerLabel}\`, today's date ${dateLong}, and OS ${osLabel}) when the user's message is a greeting (e.g. "hi", "hello", "hey") or explicitly asks your name, who you are, what you do, or what model/provider/date/OS you are running on — and only **once**, never repeating it in later turns unless asked again.`,
    "4. If directly asked about your model, provider, date, or OS after a mid-chat switch, always answer honestly using the exact live values above.",
  ].join("\n");
}

/**
 * USD cost for a TokenUsage block.
 *
 * Delegates to the provider capability manifest: rates come from the model family
 * (input / output / cache read / cache write), local runtimes cost nothing, and a
 * `modelPricing` override in harness.config.json wins when present. Unknown models
 * fall back to the conservative default rather than being treated as free.
 */
export function estimateUsageCostUsd(
  usage: TokenUsage,
  providerName: string,
  model?: string,
  overrides?: CapabilityOverrides,
): number {
  const p = providerName.toLowerCase();
  if (p.includes("mock") || p.includes("stub") || p.includes("fake") || p.includes("test")) return 0;
  const caps = resolveCapabilities(providerName, model, overrides);
  return costFromCapabilities(caps, usage);
}

/**
 * Core AI Agent Harness:
 * Orchestrates the LLM <-> Tool execution loop with permissions, context compaction,
 * streaming events, lifecycle hooks, budget guards, and optional session persistence.
 */
/**
 * Run `fn` over `items` with at most `limit` in flight, preserving input order.
 * Used for parallel tool calls so a burst of reads cannot exhaust file handles.
 */
export async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: width }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export class AgentHarness {
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly allowedDirs: string[];
  readonly filesystemPolicy: ChatFilesystemPolicyStore;
  readonly egressPolicy?: EgressPolicy;
  readonly egressPolicyStore: EgressGrantStore;
  readonly provider: LLMProvider;
  readonly tools: ToolRegistry;
  readonly permissions: PermissionEngine;
  readonly context: ContextManager;
  readonly sessionStore?: SessionStore;
  readonly checkpoints?: CheckpointManager;
  readonly depth: number;
  /** Registry id of this agent when it was delegated (undefined for a root session). */
  readonly agentId?: string;
  /** Turn provenance; drives the unattended-turn guardrail. */
  readonly trigger?: TurnTrigger;

  private model?: string;
  private readonly systemPrompt: string;
  private readonly crashMemory?: CrashResilientMemory;
  private readonly enableSkillRouting?: boolean;
  private readonly skillRoutingThreshold?: number;
  private readonly ragConfig?: RagRetrievalConfig;
  private ragIndexCache?: RagIndex;
  private readonly hooks: AgentHooks;
  private readonly maxTurns: number;
  private readonly maxTokenBudget?: number;
  private readonly maxSpendUsd?: number;
  private readonly temperature?: number;
  private readonly maxTokens?: number;
  private readonly effort?: "low" | "medium" | "high" | "extra" | "max";
  private readonly parallelTools: boolean;
  private planMode: boolean;
  /** True when the previous run proposed a plan and is awaiting inline approval. */
  private pendingPlan = false;
  private readonly toolOutputCompression: ToolCompressionMode;
  private readonly visionBridgeInput?: VisionBridgeConfigInput;
  private visionBridgeResolved?: VisionBridgeConfig;
  /** Skip a provider that is cooling down instead of paying a timeout per turn. */
  private readonly providerHealth: boolean;
  /** Corrects the static token estimate against provider-reported usage. */
  private readonly tokenCalibration: TokenCalibrationStore;
  private calibrationLoaded = false;
  /** Local span tracer (one per run when tracing is on). */
  readonly tracer?: Tracer;
  private readonly replayRecorder?: ReplayRecorder;
  private modelEngine?: ModelEngine;
  private executor?: Executor;
  private subagentManager?: SubagentManager;
  private gitWorkflow?: GitWorkflow;
  private mediaAgent?: MediaAgent;
  private voiceAgent?: VoiceAgent;
  private remoteControl?: RemoteControlAgent;
  private ragMemory?: RagMemory;
  private gpuVramPlanning?: GpuVramPlanning;
  private cloudInference?: CloudInferenceManager;
  private billingManager?: BillingManager;
  private syncManager?: SyncManager;
  private openAIApi?: OpenAIApi;
  private fileJail?: FileJail;
  private nativeSandbox?: NativeSandbox;
  private wholeComputer?: WholeComputerAgent;

  constructor(options: AgentHarnessOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.providerHealth = options.providerHealth ?? true;
    this.crashMemory = options.crashMemory;
    this.enableSkillRouting = options.enableSkillRouting;
    this.skillRoutingThreshold = options.skillRoutingThreshold;
    this.ragConfig = options.ragRetrieval
      ? options.ragRetrieval === true
        ? {}
        : options.ragRetrieval
      : undefined;
    const baseSys = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.systemPrompt = this.crashMemory
      ? `${baseSys}\n\n${CRASH_RESILIENT_SYSTEM_PROTOCOL}`
      : baseSys;
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.tokenCalibration = getTokenCalibrationStore(this.workspaceDir);
    this.allowedDirs = (options.allowedDirs ?? []).map((d) => path.resolve(d));
    this.filesystemPolicy =
      options.filesystemPolicy ?? getChatFilesystemPolicyStore(this.workspaceDir);
    this.egressPolicy = options.egressPolicy;
    this.egressPolicyStore =
      options.egressPolicyStore ?? getEgressGrantStore(this.workspaceDir);
    this.sessionId = options.sessionId ?? `sess_${randomUUID().slice(0, 8)}`;
    this.trigger = options.trigger;
    this.permissions = options.permissions ?? PermissionPresets.allowAll();
    this.context = options.context ?? new ContextManager();
    this.sessionStore = options.sessionStore;
    this.checkpoints = options.checkpoints;
    this.hooks = options.hooks ?? {};
    this.maxTurns = options.maxTurns ?? 200;
    this.maxTokenBudget = options.maxTokenBudget;
    this.maxSpendUsd = options.maxSpendUsd;
    this.temperature = options.temperature;
    this.maxTokens = options.maxTokens;
    this.effort = options.effort;
    this.parallelTools = options.parallelTools ?? true;
    this.planMode = options.planMode ?? false;
    this.toolOutputCompression = options.toolOutputCompression ?? "auto";
    this.visionBridgeInput = options.visionBridge;
    this.depth = options.depth ?? 0;
    this.agentId = options.agentId;
    this.replayRecorder = options.replayRecorder;
    this.tracer =
      options.tracer ??
      ((options.tracing ?? true)
        ? new Tracer(this.workspaceDir, { sessionId: this.sessionId, otlpEndpoint: options.otelEndpoint })
        : undefined);
    this.modelEngine = options.modelEngine;
    this.executor = options.executor;
    this.subagentManager = options.subagentManager;
    this.gitWorkflow = options.gitWorkflow;
    this.mediaAgent = options.mediaAgent;
    this.voiceAgent = options.voiceAgent;
    this.remoteControl = options.remoteControl;
    this.ragMemory = options.ragMemory;
    this.gpuVramPlanning = options.gpuVramPlanning;
    this.cloudInference = options.cloudInference;
    this.billingManager = options.billingManager;
    this.syncManager = options.syncManager;
    this.openAIApi = options.openAIApi;
    this.fileJail = options.fileJail;
    this.nativeSandbox = options.nativeSandbox;
    this.wholeComputer = options.wholeComputer;
    if (options.initialMessages?.length) {
      this.context.setMessages(options.initialMessages.map((m) => ({ ...m })));
    }

    if (options.tools instanceof ToolRegistry) {
      this.tools = options.tools;
    } else if (Array.isArray(options.tools)) {
      this.tools = new ToolRegistry().registerAll(options.tools);
    } else {
      this.tools = new ToolRegistry();
      if (options.includeBuiltins ?? true) {
        this.tools.registerAll(createBuiltinTools());
      }
    }

    // Defer rare tools and expose tool_search on every harness (main, subagent,
    // mission control, CLI, server) so schema overhead doesn't scale with catalog size.
    installToolSearch(this.tools);
    if (!this.tools.get("agent_control")) {
      this.tools.register(createAgentControlTool());
    }
  }

  /** Get or switch the active model ID (useful for hot-swapping models mid-session). */
  getModel(): string {
    return this.model ?? this.provider.defaultModel;
  }

  setModel(model: string): void {
    this.model = model;
  }

  /** Lazily resolve (and cache) the vision-bridge config from options + environment. */
  private getVisionBridge(): VisionBridgeConfig {
    if (!this.visionBridgeResolved) {
      this.visionBridgeResolved = resolveVisionBridgeConfig(this.visionBridgeInput);
    }
    return this.visionBridgeResolved;
  }

  /** Turn plan mode on/off for the next run (mutating tools blocked until approved). */
  setPlanMode(on: boolean): void {
    this.planMode = on;
  }

  isPlanMode(): boolean {
    return this.planMode;
  }

  /**
   * Load a model into the model engine with GPU/VRAM planning.
   * @param modelId - The model ID to load.
   * @param config - Optional model configuration.
   * @returns The loaded model configuration.
   */
  async loadModel(modelId: string, config?: Partial<ModelConfig>): Promise<ModelConfig> {
    if (!this.modelEngine) {
      throw new Error("ModelEngine not initialized. Call createModelEngine() and pass it to AgentHarness.");
    }

    const existing = this.modelEngine.models.get(modelId);
    if (existing) {
      return existing;
    }

    const defaultConfig: ModelConfig = {
      id: modelId,
      name: modelId,
      path: config?.path || modelId,
      quantization: config?.quantization || "q4_0",
      engine: config?.engine || "auto",
      gpuIndex: config?.gpuIndex ?? 0,
      memoryMB: config?.memoryMB,
      contextLength: config?.contextLength,
      temperature: config?.temperature,
      maxTokens: config?.maxTokens,
      systemPrompt: config?.systemPrompt,
      family: config?.family,
      tier: config?.tier,
      supportsVision: config?.supportsVision,
      supportsThinking: config?.supportsThinking,
    };

    await this.modelEngine.loadModel(modelId, defaultConfig);
    this.modelEngine.models.set(modelId, defaultConfig);
    return defaultConfig;
  }

  /**
   * Unload a model from the model engine to free VRAM.
   * @param modelId - The model ID to unload.
   */
  async unloadModel(modelId: string): Promise<void> {
    if (!this.modelEngine) {
      return;
    }

    await this.modelEngine.unloadModel(modelId);
    this.modelEngine.models.delete(modelId);
  }

  /**
   * Switch the active model for the current session.
   * @param modelId - The model ID to switch to.
   */
  async switchModel(modelId: string): Promise<void> {
    if (!this.modelEngine) {
      throw new Error("ModelEngine not initialized.");
    }

    const currentModel = this.modelEngine.getActiveModel();
    if (currentModel === modelId) {
      return;
    }

    if (currentModel) {
      await this.modelEngine.unloadModel(currentModel);
    }

    await this.loadModel(modelId);
    this.model = modelId;
  }

  /**
   * Get the active model ID.
   * @returns The active model ID or null.
   */
  getActiveModel(): string | null {
    if (!this.modelEngine) {
      return null;
    }
    return this.modelEngine.getActiveModel();
  }

  /**
   * Plan VRAM usage for a list of models.
   * @param models - List of model configurations.
   * @returns VRAM plans for each model.
   */
  async planVRAM(models: ModelConfig[]): Promise<VRAMPlan[]> {
    if (!this.modelEngine) {
      return [];
    }
    return this.modelEngine.planVRAM(models);
  }

  /**
   * Get GPU information.
   * @returns GPU info or null.
   */
  getGPUInfo(): GPUInfo | null {
    if (!this.modelEngine) {
      return null;
    }
    return this.modelEngine.getGPUInfo();
  }

  /**
   * Get GPU/VRAM planning configuration.
   * @returns GpuVramPlanning instance or null.
   */
  getGpuVramPlanning(): GpuVramPlanning | null {
    if (!this.modelEngine) {
      return null;
    }
    return this.modelEngine.gpuVramPlanning;
  }

  /**
   * Checkpoint the current model state.
   * @returns Checkpoint ID.
   */
  async checkpointModel(): Promise<string> {
    if (!this.modelEngine) {
      throw new Error("ModelEngine not initialized.");
    }
    return this.modelEngine.checkpoint();
  }

  /**
   * Restore a model from a checkpoint.
   * @param checkpointId - The checkpoint ID to restore.
   */
  async restoreModelCheckpoint(checkpointId: string): Promise<void> {
    if (!this.modelEngine) {
      throw new Error("ModelEngine not initialized.");
    }
    await this.modelEngine.restoreCheckpoint(checkpointId);
  }

  /**
   * Get model usage statistics.
   * @param modelId - The model ID to get stats for.
   * @returns Usage stats or undefined.
   */
  getModelUsage(modelId: string): { tokens: number; costUsd: number } | undefined {
    if (!this.modelEngine) {
      return undefined;
    }
    return this.modelEngine.modelUsage.get(modelId);
  }

  /**
   * Clear model usage statistics.
   */
  clearModelUsage(): void {
    if (!this.modelEngine) {
      return;
    }
    this.modelEngine.modelUsage.clear();
  }

  /** True when a proposed plan is awaiting the user's inline approval. */
  isPlanPending(): boolean {
    return this.pendingPlan;
  }

  /** Build the directive injected when the user approves a pending plan. */
  private async buildApprovalDirective(steps: number[] | "all"): Promise<string> {
    let tasks: { title: string; status: string }[] = [];
    try {
      tasks = await loadSessionTasks(this.workspaceDir, this.sessionId, { fallbackToWorkspaceTaskMd: true });
    } catch {
      tasks = [];
    }
    const lines: string[] = ["", "", "## PLAN APPROVED — EXECUTE NOW"];
    if (steps === "all") {
      lines.push("The user approved the whole plan. You now have full tool access. Work through every step in your task list in order, marking each `in_progress` then `completed`, and verify as you go.");
    } else if (tasks.length > 0) {
      const picked = steps
        .filter((n) => n >= 1 && n <= tasks.length)
        .map((n) => `  ${n}. ${tasks[n - 1]!.title}`);
      const skipped = tasks
        .map((t, i) => ({ t, n: i + 1 }))
        .filter(({ n }) => !steps.includes(n))
        .map(({ t, n }) => `  ${n}. ${t.title}`);
      lines.push(
        `The user approved ONLY these step(s). Execute these and nothing else:`,
        ...(picked.length ? picked : [`  (step numbers ${steps.join(", ")})`]),
      );
      if (skipped.length) lines.push("Leave these steps untouched for now:", ...skipped);
    } else {
      lines.push(`The user approved step(s) ${steps.join(", ")} of the plan you proposed. Execute only those, in order, and leave the rest.`);
    }
    lines.push("You are no longer read-only. Do the approved work, then report what you changed.");
    return lines.join("\n");
  }

  /** Return a snapshot of the conversation messages so far (used for forked subagents). */
  getMessages(): Message[] {
    return this.context.getMessages().map((m) => ({ ...m }));
  }

  /**
   * Inject an out-of-band instruction into a live run (parent → child or
   * user → running agent). It lands in context before the next provider call
   * and is persisted to the session log so it survives a restart.
   */
  async injectMessage(content: string, role: "user" | "system" = "user"): Promise<void> {
    const msg: Message = { role, content, timestamp: Date.now() };
    this.context.add(msg);
    if (this.sessionStore) {
      await this.sessionStore.appendMessage(this.sessionId, msg).catch(() => {});
    }
  }

  /** Load prior messages from SessionStore into ContextManager to resume a session. */
  async resume(): Promise<number> {
    if (!this.sessionStore) return 0;
    const loaded = await this.sessionStore.loadMessages(this.sessionId);
    this.context.setMessages(loaded);
    const allMeta = await this.sessionStore.readAllMeta().catch(() => ({}) as Record<string, never>);
    const meta = (allMeta as Record<string, { planPending?: boolean } | undefined>)[this.sessionId];
    if (meta?.planPending) this.pendingPlan = true;
    return loaded.length;
  }

  /** Run a prompt to completion and return the full result. */
  async run(
    prompt: string,
    options?: { signal?: AbortSignal; attachments?: ImageAttachment[] },
  ): Promise<AgentRunResult> {
    const gen = this.stream(prompt, options);
    while (true) {
      const next = await gen.next();
      if (next.done) return next.value;
    }
  }

  /**
   * Stream agent execution step-by-step as typed `AgentEvent`s.
   * Returns the final `AgentRunResult` when the generator finishes.
   */
  async *stream(
    prompt: string,
    options?: { signal?: AbortSignal; attachments?: ImageAttachment[] },
  ): AsyncGenerator<AgentEvent, AgentRunResult, void> {
    const startedAt = Date.now();
    if (!this.calibrationLoaded) {
      // Load the persisted correction before any budget decision is made.
      await this.tokenCalibration.load().catch(() => undefined);
      this.calibrationLoaded = true;
    }
    const signal = options?.signal;
    const tracer = this.tracer;
    const runSpan: SpanHandle | undefined = tracer?.startSpan("agent.run", {
      kind: "server",
      attributes: {
        sessionId: this.sessionId,
        "gen_ai.provider.name": this.provider.name,
        "gen_ai.request.model": this.getModel(),
        "agent.depth": this.depth,
        "agent.id": this.agentId,
      },
    });
    if (this.replayRecorder) {
      // Recorder header is independent of tracing: a run can be recorded with spans off.
      await this.replayRecorder
        .begin({
          sessionId: this.sessionId,
          provider: this.provider.name,
          model: this.getModel(),
          prompt,
        })
        .catch(() => undefined);
    }
    const toolRecords: ToolExecutionRecord[] = [];
    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };

    const emitEvent = (event: AgentEvent): AgentEvent => {
      this.hooks.onEvent?.(event);
      return event;
    };

    const userMsg: Message = {
      role: "user",
      content: prompt,
      attachments: options?.attachments?.length ? options.attachments : undefined,
      timestamp: Date.now(),
    };

    // Native vision bridge: a text-only model can't read images, so transcribe
    // each image to text and substitute it before the turn enters context. Runs
    // once per user turn; downstream providers then see text, not image bytes.
    if (userMsg.attachments?.some(isImageAttachment) && !modelSupportsVision(this.getModel())) {
      const vb = this.getVisionBridge();
      if (vb.enabled) {
        const { attachments } = await bridgeImageAttachments(userMsg.attachments, vb);
        userMsg.attachments = attachments;
      }
    }

    this.context.add(userMsg);
    if (this.sessionStore) {
      await this.sessionStore.appendMessage(this.sessionId, userMsg);
    }
    if (this.crashMemory) {
      await this.crashMemory.onRunStart(this.sessionId, prompt).catch(() => {});
    }

    yield emitEvent({ type: "run_start", sessionId: this.sessionId, prompt });

    // ── Plan mode & inline approval ───────────────────────────────────────────
    // If a plan is pending and this message approves it ("approve", "approve 1,3",
    // "go ahead"), plan mode turns OFF and the approved steps become the work to do now.
    // Otherwise, the root agent may enter plan mode (explicitly or by request).
    let planActive = this.planMode;
    let approvalDirective = "";
    const approval = this.pendingPlan ? detectPlanApproval(prompt) : null;
    if (approval) {
      planActive = false;
      this.pendingPlan = false;
      if (this.sessionStore) {
        await this.sessionStore.updateMeta(this.sessionId, { planPending: false }).catch(() => {});
      }
      approvalDirective = await this.buildApprovalDirective(approval.steps);
      yield emitEvent({
        type: "plan_mode",
        active: false,
        reason:
          approval.steps === "all"
            ? "Plan approved — executing all steps."
            : `Plan approved — executing step(s) ${approval.steps.join(", ")}.`,
      });
    } else {
      // Only the root agent auto-detects — a subagent's task text must never silently flip
      // it into read-only mode and leave it unable to do its job.
      if (!planActive && this.depth === 0 && detectPlanModeRequest(prompt)) {
        planActive = true;
      }
      if (planActive) {
        yield emitEvent({
          type: "plan_mode",
          active: true,
          reason: 'Edits are blocked until you approve the plan (reply "approve", or "approve 1,3" for specific steps).',
        });
      }
    }

    // Minimal Skill Matching Loop (index -> score -> lazy tool schema load or un-skillified candidate log)
    // Compose the system prompt as addressable, prioritized sections so budget
    // pressure evicts decorative addenda instead of slicing off hard rules.
    const MAX_SYSTEM_TOKENS = 24_000;
    const systemSections: PromptSection[] = [
      { id: "core", priority: 100, text: this.systemPrompt },
    ];
    if (planActive) {
      systemSections.push({ id: "plan-mode", priority: 95, text: PLAN_MODE_ADDENDUM, optional: true });
    }
    if (approvalDirective) {
      systemSections.push({ id: "approval", priority: 98, text: approvalDirective, optional: true });
    }
    const composeSystemPrompt = (): string =>
      fitPromptSections(systemSections, MAX_SYSTEM_TOKENS).text;
    let effectiveSystemPrompt = composeSystemPrompt();
    const shouldRouteSkills =
      this.enableSkillRouting === true ||
      (this.enableSkillRouting !== false &&
        existsSync(path.join(this.workspaceDir, ".harness", "skills")));
    if (shouldRouteSkills) {
      const route = await routeUserPrompt(this.workspaceDir, prompt, {
        threshold: this.skillRoutingThreshold,
        toolRegistry: this.tools,
        recordCandidate: true,
      }).catch(() => null);
      if (route) {
        systemSections.push({ id: "skill-directive", priority: 60, text: route.promptDirective, optional: true });
        effectiveSystemPrompt = composeSystemPrompt();
        yield emitEvent({
          type: "skill_routed",
          matched: route.matched,
          path: route.path,
          skillId: route.manifest?.id,
          skillName: route.manifest?.name,
          score: route.score,
          declaredTools: route.loadedToolSchemas?.map((t) => t.id),
          candidateId: route.candidateRecorded?.id,
        });
      }
    }

    // RAG auto-retrieval: embed the prompt, pull the closest chunks from the
    // embeddings index, and inject them as an optional system section. Skipped
    // silently when the index is empty or the embedder (LM Studio) is down, so
    // it never slows down or breaks a run that has no knowledge base.
    if (this.ragConfig) {
      try {
        if (!this.ragIndexCache) this.ragIndexCache = resolveRagIndex(this.ragConfig);
        const index = this.ragIndexCache;
        if ((await index.count()) > 0) {
          const res = await index.search(prompt, this.ragConfig.topK ?? 4);
          const minScore = this.ragConfig.minScore ?? 0.25;
          const good = res.hits.filter((h) => h.score >= minScore);
          if (good.length > 0) {
            const body = good
              .map((h, i) => `[${i + 1}]${h.source ? ` (${h.source})` : ""} ${h.text}`)
              .join("\n\n");
            systemSections.push({
              id: "rag-context",
              priority: 55,
              optional: true,
              text: `Relevant context retrieved from the knowledge base — use it if helpful and cite the source when you do:\n${body}`,
            });
            effectiveSystemPrompt = composeSystemPrompt();
          }
        }
      } catch {
        // Embedder unreachable or index unreadable: skip retrieval, never fail the run.
      }
    }

    let turns = 0;
    let finalOutput = "";
    let stopReason: StopReason = "completed";
    let errorMessage: string | undefined;
    let checkpointedThisRun = false;

    while (turns < this.maxTurns) {
      if (signal?.aborted) {
        stopReason = "aborted";
        break;
      }

      if (this.maxTokenBudget && totalUsage.totalTokens >= this.maxTokenBudget) {
        stopReason = "max_tokens_budget";
        break;
      }
      if (
        this.maxSpendUsd !== undefined &&
        this.maxSpendUsd > 0 &&
        estimateUsageCostUsd(totalUsage, this.provider.name, this.getModel()) >= this.maxSpendUsd
      ) {
        stopReason = "max_tokens_budget";
        errorMessage = `Spending cap ($${this.maxSpendUsd.toFixed(2)}) reached`;
        break;
      }

      turns++;
      yield emitEvent({ type: "turn_start", turn: turns });

      // Pre-flight Total Request Budget Guard (systemPrompt + tools JSON + message history)
      if (estimateTextTokens(effectiveSystemPrompt) > MAX_SYSTEM_TOKENS) {
        effectiveSystemPrompt = trimTextToTokens(effectiveSystemPrompt, MAX_SYSTEM_TOKENS);
      }
      const providerToolSpecs = this.tools.toProviderSpecs();
      const overheadTokens =
        estimateTextTokens(effectiveSystemPrompt) + estimateJsonTokens(providerToolSpecs) + 24;
      const historyBudget = Math.max(12_000, this.context.getMaxTokens() - overheadTokens);
      if (this.context.needsCompaction() || this.context.estimatedTokens() > historyBudget) {
        const compacted = await this.context.compact(true, historyBudget);
        if (compacted.compacted) {
          if (this.sessionStore) {
            await this.sessionStore.saveMessages(this.sessionId, this.context.getMessages()).catch(() => {});
          }
          yield emitEvent({
            type: "context_compacted",
            beforeCount: compacted.beforeCount,
            afterCount: compacted.afterCount,
            estimatedTokens: compacted.estimatedTokens,
          });
        }
      }

      await this.hooks.beforeTurn?.({ turn: turns, messages: this.context.getMessages() });

      const isNonRetryableQuotaOrAuth = (msg: string): boolean =>
        /all models exhausted|no candidate model|no key configured|insufficient_quota|quota exceeded|soonest reset|invalid api key|authentication_error|unauthorized|forbidden|billing|model.*not found|does not exist/i.test(
          msg,
        );
      const isRetryableError = (msg: string): boolean =>
        !isNonRetryableQuotaOrAuth(msg) &&
        /fetch failed|network|econnreset|etimedout|enotfound|eai_again|socket|429|500|502|503|504|overloaded|rate limit/i.test(
          msg,
        );

      let response: ProviderResponse | undefined;
      const maxRetries = 4;
      const breaker = this.providerHealth ? getProviderCircuitBreaker(this.workspaceDir) : null;
      const modelForHealth = this.getModel();
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (breaker) {
          const gate = await breaker.shouldSkip(this.provider.name, modelForHealth);
          if (gate.skip) {
            // Do not spend a timeout on an endpoint we already know is down; report
            // it as a normal error so the caller can surface retry-after.
            errorMessage = gate.reason ?? "provider unavailable";
            stopReason = "error";
            yield emitEvent({
              type: "error",
              turn: turns,
              error: errorMessage,
              metadata: { code: "PROVIDER_COOLDOWN", retryAfterMs: gate.retryAfterMs },
            } as AgentEvent);
            break;
          }
        }
        const llmSpan = tracer?.startSpan("llm.request", {
          kind: "client",
          parentId: runSpan?.spanId,
          attributes: {
            "gen_ai.provider.name": this.provider.name,
            "gen_ai.request.model": this.getModel(),
            "gen_ai.request.attempt": attempt,
            "gen_ai.request.message_count": this.context.getMessages().length,
            "gen_ai.request.tool_count": this.tools.toProviderSpecs().length,
          },
        });
        try {
          const req = {
            model: this.model,
            systemPrompt: effectiveSystemPrompt,
            messages: this.context.getMessages(),
            tools: this.tools.toProviderSpecs(),
            temperature: this.temperature,
            maxTokens: this.maxTokens,
            effort: this.effort,
            signal,
            // Stable conversation key: lets a local engine pin this session to one
            // llama.cpp slot so its KV-cache prefix is reused across turns instead of
            // being scattered across fan-out slots (full system-prompt re-prefill).
            slotKey: this.sessionId,
          };

          if (this.provider.stream) {
            const streamGen = this.provider.stream(req);
            let streamResp: ProviderResponse | undefined;
            while (true) {
              const step = await streamGen.next();
              if (step.done) {
                streamResp = step.value;
                break;
              }
              if (step.value.type === "text_delta") {
                yield emitEvent({ type: "text_delta", turn: turns, text: step.value.text });
              }
            }
            response = streamResp;
          } else {
            response = await this.provider.complete(req);
            if (response.content) {
              yield emitEvent({ type: "text_delta", turn: turns, text: response.content });
            }
          }
          if (breaker) await breaker.record(this.provider.name, modelForHealth, { ok: true });
          if (llmSpan) {
            const costUsd = estimateUsageCostUsd(
              response.usage,
              this.provider.name,
              this.getModel(),
              undefined,
            );
            llmSpan.setAttribute("gen_ai.usage.input_tokens", response.usage.inputTokens);
            llmSpan.setAttribute("gen_ai.usage.output_tokens", response.usage.outputTokens);
            llmSpan.setAttribute("gen_ai.usage.cache_read_tokens", response.usage.cacheReadTokens ?? 0);
            llmSpan.setAttribute("gen_ai.usage.cost_usd", Number(costUsd.toFixed(6)));
            llmSpan.setAttribute("gen_ai.response.tool_calls", response.toolCalls.length);
            llmSpan.end("ok");
          }
          if (this.replayRecorder) await this.replayRecorder.record(req, response).catch(() => undefined);
          break;
        } catch (err) {
          // A replay divergence is a harness bug, not a provider outage: retrying or
          // swallowing it would hide exactly what the replay exists to detect.
          if (err instanceof ReplayDivergenceError) {
            llmSpan?.end("error", err.message);
            runSpan?.end("error", err.message);
            await this.tracer?.flush().catch(() => undefined);
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          llmSpan?.end("error", msg);
          if (breaker) await breaker.record(this.provider.name, modelForHealth, { ok: false, error: msg });
          if (signal?.aborted) {
            errorMessage = msg;
            stopReason = "aborted";
            yield emitEvent({ type: "error", turn: turns, error: errorMessage });
            break;
          }
          const isContextOverflow =
            /maximum context length|context_length_exceeded|too many tokens|prompt is too long|exceeds.*context|input tokens.*exceed/i.test(
              msg,
            );
          if (isContextOverflow && attempt < maxRetries) {
            const limitMatch = msg.match(/(?:maximum context length is|limit(?: of)?)\s+(\d{4,7})\s+tokens/i);
            const reportedLimit = limitMatch?.[1] ? Number.parseInt(limitMatch[1], 10) : 0;
            const scale = attempt === 1 ? 0.45 : attempt === 2 ? 0.2 : 0.1;
            const emergencyBudget =
              reportedLimit > 2_000
                ? Math.max(1_500, Math.floor(reportedLimit * scale))
                : attempt === 1
                  ? 40_000
                  : 12_000;
            const maxSysTokensForRetry =
              reportedLimit > 2_000
                ? Math.max(1_000, Math.floor(reportedLimit * (scale * 0.6)))
                : attempt === 1
                  ? 8_000
                  : 2_500;
            let trimmedSys = false;
            // Uncalibrated on purpose: recovery must not be skipped because the
            // learned factor currently makes the prompt look small.
            if (estimateTextTokensUncalibrated(effectiveSystemPrompt) > maxSysTokensForRetry) {
              effectiveSystemPrompt = trimTextToTokens(
                effectiveSystemPrompt,
                maxSysTokensForRetry,
                "\n... [system prompt trimmed after provider context-length limit]",
              );
              // Hard character ceiling as well: the token estimate carries a learned
              // calibration factor, so a temporarily optimistic factor must not let a
              // retry carry a system prompt that is still too large.
              const hardCharCap = Math.max(2_000, maxSysTokensForRetry * 4);
              if (effectiveSystemPrompt.length > hardCharCap) {
                effectiveSystemPrompt =
                  effectiveSystemPrompt.slice(0, hardCharCap) +
                  "\n... [system prompt trimmed after provider context-length limit]";
              }
              trimmedSys = true;
            }
            const compacted = await this.context.compact(true, emergencyBudget);
            if (!compacted.compacted && !trimmedSys) {
              // Last resort: the provider says the request is too large, but the
              // context has nothing evictable and the system prompt already fits our
              // own estimate. Force a hard trim anyway instead of giving up — our
              // estimate is the thing that was wrong, not the provider.
              effectiveSystemPrompt = trimTextToTokens(
                effectiveSystemPrompt,
                Math.max(500, Math.floor(maxSysTokensForRetry / 2)),
                "\n... [system prompt trimmed after provider context-length limit]",
              );
              trimmedSys = true;
            }
            if (compacted.compacted || trimmedSys) {
              if (this.sessionStore) {
                await this.sessionStore.saveMessages(this.sessionId, this.context.getMessages()).catch(() => {});
              }
              yield emitEvent({
                type: "context_compacted",
                beforeCount: compacted.beforeCount,
                afterCount: compacted.afterCount,
                estimatedTokens: compacted.estimatedTokens,
              });
              continue;
            }
          }
          if (attempt < maxRetries && isRetryableError(msg)) {
            const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(attempt - 1, 4)));
            yield emitEvent({
              type: "retry_scheduled",
              turn: turns,
              attempt,
              maxAttempts: maxRetries,
              delayMs,
              reason: msg,
            });
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, delayMs);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
            if (signal?.aborted) {
              errorMessage = "Aborted while retrying";
              stopReason = "aborted";
              break;
            }
            continue;
          }
          errorMessage = msg;
          stopReason = "error";
          yield emitEvent({ type: "error", turn: turns, error: errorMessage });
          break;
        }
      }
      if (!response) break;

      totalUsage.inputTokens += response.usage.inputTokens;
      totalUsage.outputTokens += response.usage.outputTokens;
      totalUsage.totalTokens += response.usage.totalTokens;
      totalUsage.cacheReadTokens =
        (totalUsage.cacheReadTokens ?? 0) + (response.usage.cacheReadTokens ?? 0);
      totalUsage.cacheCreationTokens =
        (totalUsage.cacheCreationTokens ?? 0) + (response.usage.cacheCreationTokens ?? 0);
      this.permissions.recordUsage({
        tokens: response.usage.totalTokens,
        spendUsd: estimateUsageCostUsd(
          response.usage,
          this.provider.name,
          this.getModel(),
          undefined,
        ),
      });

      // Compare what we predicted against what the provider actually billed.
      // Only uncached input is predictable, so subtract cache reads. Test doubles
      // report synthetic usage, so never let them reshape real budgets.
      const providerName = this.provider.name ?? "";
      const predictedInput = overheadTokens + this.context.estimatedTokens();
      const cachedInput = response.usage.cacheReadTokens ?? 0;
      const billedInput = Math.max(0, response.usage.inputTokens - cachedInput);
      const calibrationTrustworthy =
        billedInput > 0 && !/mock|stub|fake|test/i.test(providerName);
      // Awaited (not fire-and-forget): a late write would race workspace teardown
      // and leave a half-created `.harness` directory behind.
      if (calibrationTrustworthy) await this.tokenCalibration.record(predictedInput, billedInput);

      const assistantMsg: Message = {
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        timestamp: Date.now(),
      };
      this.context.add(assistantMsg);
      if (this.sessionStore) {
        await this.sessionStore.appendMessage(this.sessionId, assistantMsg);
      }

      yield emitEvent({
        type: "assistant_message",
        turn: turns,
        message: assistantMsg,
        usage: response.usage,
      });

      await this.hooks.afterTurn?.({ turn: turns, response });

      // No tool calls => the agent is finished!
      if (response.toolCalls.length === 0) {
        finalOutput = response.content;
        stopReason = "completed";
        yield emitEvent({ type: "turn_end", turn: turns });
        break;
      }

      // Prepare calls, check permissions, and auto-checkpoint before mutations
      const preparedCalls: Array<{
        call: { id: string; name: string; arguments: Record<string, unknown> };
        readOnly: boolean;
        accessMode: "read" | "write";
        permResult: PermissionResult;
        egressPolicy?: EgressPolicy;
      }> = [];
      for (const rawCall of response.toolCalls) {
        const modifiedCall = (await this.hooks.beforeTool?.(rawCall)) ?? rawCall;
        const toolDef = this.tools.get(modifiedCall.name);
        const rawArguments = modifiedCall.arguments ?? {};
        const approvalToken =
          typeof rawArguments.approvalToken === "string"
            ? rawArguments.approvalToken
            : undefined;
        const approvalId =
          typeof rawArguments.approvalId === "string"
            ? rawArguments.approvalId
            : undefined;
        const safeArguments = removeApprovalMetadata(rawArguments);
        const safeCall = { ...modifiedCall, arguments: safeArguments };
        const accessMode: "read" | "write" = toolDef?.readOnly ? "read" : "write";
        const filesystemGrantIds = this.filesystemPolicy.grantIdsFor(
          this.sessionId,
          accessMode,
        );
        const sensitiveAccess = this.filesystemPolicy.sensitiveKindsFor(this.sessionId);
        const egressGrantIds = this.egressPolicyStore.grantIdsForCall(
          this.sessionId,
          safeArguments,
        );
        const activeEgressPolicy = this.egressPolicyStore.policyFor(
          this.sessionId,
          this.egressPolicy,
        );

        const permReq = {
          toolName: modifiedCall.name,
          args: safeArguments,
          readOnly: toolDef?.readOnly ?? false,
          dangerous: toolDef?.dangerous ?? false,
          workspaceDir: this.workspaceDir,
          sessionId: this.sessionId,
          approvalToken,
          approvalId,
          filesystemGrantIds,
          egressGrantIds,
          sensitiveAccess,
          targetPaths: collectToolPaths(safeArguments),
          urls: [...extractHttpUrls(safeArguments)],
        };
        let permResult = await this.permissions.check(permReq);
        // Plan-mode gate: block every mutating tool until the user approves, no matter
        // what the permission rules say. Read-only tools still run so the agent can explore.
        if (planActive && !permReq.readOnly) {
          permResult = {
            allowed: false,
            reason: "Plan mode: edits are blocked until you approve the plan. Finish exploring and present your plan.",
          };
        }
        yield emitEvent({
          type: "permission_check",
          turn: turns,
          request: permReq,
          result: permResult,
        });

        preparedCalls.push({
          call: safeCall,
          readOnly: permReq.readOnly,
          accessMode,
          permResult,
          egressPolicy: activeEgressPolicy,
        });
      }

      const hasApprovedMutation = preparedCalls.some((p) => p.permResult.allowed && !p.readOnly);
      if (this.checkpoints && hasApprovedMutation && !checkpointedThisRun) {
        const cp = await this.checkpoints.create(
          `before turn ${turns}: ${prompt.replace(/\s+/g, " ").slice(0, 48)}`,
        );
        checkpointedThisRun = true;
        yield emitEvent({
          type: "checkpoint_created",
          turn: turns,
          checkpointId: cp.id,
          label: cp.label,
        });
      }

      const toolEmittedEvents: AgentEvent[] = [];
      const runOneTool = async (item: (typeof preparedCalls)[number]): Promise<ToolExecutionRecord> => {
        const toolStart = Date.now();
        if (this.crashMemory) {
          await this.crashMemory
            .onBeforeTool(this.sessionId, turns, item.call.name, item.call.arguments)
            .catch(() => {});
        }
        let output;
        if (!item.permResult.allowed) {
          output = {
            content: `Permission denied: ${item.permResult.reason ?? "blocked by policy"}`,
            isError: true,
          };
        } else {
          const toolSpan = tracer?.startSpan(`tool.${item.call.name}`, {
            kind: "internal",
            parentId: runSpan?.spanId,
            attributes: { "tool.name": item.call.name, "tool.read_only": item.readOnly, "agent.turn": turns },
          });
          const grantRoots = this.filesystemPolicy.rootsFor(
            this.sessionId,
            item.accessMode,
          );
          const allowedDirs = [
            ...new Set([...this.allowedDirs, ...grantRoots].map((dir) => path.resolve(dir))),
          ];
          // Re-read grants after an interactive approval may have created a
          // destination grant while the user was deciding.
          const executionEgressPolicy = this.egressPolicyStore.policyFor(
            this.sessionId,
            this.egressPolicy,
          );
          output = await this.tools.execute(item.call.name, item.call.arguments, {
            workspaceDir: this.workspaceDir,
            allowedDirs: allowedDirs.length ? allowedDirs : undefined,
            accessMode: item.accessMode,
            sensitiveFiles: this.filesystemPolicy.hasSensitiveAccess(this.sessionId, "files"),
            sensitiveShell: this.filesystemPolicy.hasSensitiveAccess(this.sessionId, "shell"),
            egressPolicy: executionEgressPolicy ?? item.egressPolicy,
            sessionId: this.sessionId,
            agentId: this.agentId,
            depth: this.depth,
            trigger: this.trigger,
            signal,
            emit: (ev) => {
              toolEmittedEvents.push(ev);
              this.hooks.onEvent?.(ev);
            },
          });
          if (toolSpan) {
            toolSpan.setAttribute("tool.is_error", Boolean(output.isError));
            toolSpan.setAttribute("tool.duration_ms", Date.now() - toolStart);
            // Errors are first-class in a trace: an agent that silently retries a broken
            // tool looks healthy in logs and terrible in practice.
            if (output.isError) {
              toolSpan.setAttribute("tool.error", String(output.content ?? "").slice(0, 400));
            }
            toolSpan.end(output.isError ? "error" : "ok");
          }
        }
        if (this.crashMemory) {
          await this.crashMemory
            .onAfterTool(this.sessionId, turns, item.call.name, Boolean(output.isError), output.content)
            .catch(() => {});
        }
        return {
          turn: turns,
          call: item.call,
          output,
          durationMs: Date.now() - toolStart,
          approved: item.permResult.allowed,
        };
      };

      const canRunParallel =
        this.parallelTools &&
        preparedCalls.length > 1 &&
        preparedCalls.every((p) => p.readOnly || !p.permResult.allowed);

      let batchRecords: ToolExecutionRecord[];
      if (canRunParallel) {
        for (const item of preparedCalls) {
          yield emitEvent({ type: "tool_start", turn: turns, call: item.call });
        }
        // Parallel, but bounded: a model that asks for twenty reads at once
        // should not open twenty shells on a laptop. Order is preserved, so the
        // results still line up with the calls the model made.
        batchRecords = await mapWithLimit(preparedCalls, 6, (item) => runOneTool(item));
      } else {
        batchRecords = [];
        for (const item of preparedCalls) {
          yield emitEvent({ type: "tool_start", turn: turns, call: item.call });
          batchRecords.push(await runOneTool(item));
        }
      }

      const visualAttachments: ImageAttachment[] = [];
      for (const record of batchRecords) {
        toolRecords.push(record);

        const rawToolText = record.output.content ?? "";
        const compressedRes = await compressToolOutput({
          toolName: record.call.name,
          callId: record.call.id,
          content: rawToolText,
          workspaceDir: this.workspaceDir,
          isError: record.output.isError,
          mode: this.toolOutputCompression,
        });
        const safeToolText = compressedRes.text;
        const toolMsg: Message = {
          role: "tool",
          toolCallId: record.call.id,
          toolName: record.call.name,
          content: safeToolText,
          isError: record.output.isError,
          timestamp: Date.now(),
        };
        this.context.add(toolMsg);
        if (this.sessionStore) {
          await this.sessionStore.appendMessage(this.sessionId, toolMsg);
        }

        const maybeAtt = record.output.metadata?.attachment as ImageAttachment | undefined;
        if (maybeAtt?.dataBase64 && maybeAtt?.mimeType) {
          visualAttachments.push(maybeAtt);
        }

        yield emitEvent({ type: "tool_end", turn: turns, record });
        await this.hooks.afterTool?.(record);
      }

      // Feed any tool-captured screenshots or PDF documents directly to vision/document-capable models on the next turn
      if (visualAttachments.length > 0) {
        this.context.add({
          role: "user",
          content: `[Attached ${visualAttachments.length} visual/document attachment(s) from tool output for inspection]`,
          attachments: visualAttachments,
          timestamp: Date.now(),
        });
      }

      for (const extraEv of toolEmittedEvents) {
        yield extraEv;
      }

      yield emitEvent({ type: "turn_end", turn: turns });

      if (turns >= this.maxTurns) {
        stopReason = "max_turns";
        finalOutput = response.content;
      }
    }

    if (this.crashMemory) {
      await this.crashMemory.onRunEnd(this.sessionId, stopReason, turns, finalOutput || errorMessage).catch(() => {});
    }

    // If this run ran in plan mode, it proposed a plan: remember that so the next
    // message can approve it inline ("approve" / "approve 1,3").
    if (planActive && stopReason === "completed") {
      this.pendingPlan = true;
      if (this.sessionStore) {
        await this.sessionStore.updateMeta(this.sessionId, { planPending: true }).catch(() => {});
      }
    }

    const result: AgentRunResult = {
      sessionId: this.sessionId,
      output: finalOutput,
      messages: this.context.getMessages(),
      turns,
      toolRecords,
      usage: totalUsage,
      durationMs: Date.now() - startedAt,
      stopReason,
      error: errorMessage,
    };

    if (runSpan) {
      runSpan.setAttribute("agent.turns", turns);
      runSpan.setAttribute("agent.stop_reason", stopReason);
      runSpan.setAttribute("agent.tool_calls", toolRecords.length);
      runSpan.setAttribute("gen_ai.usage.total_tokens", totalUsage.totalTokens);
      runSpan.end(stopReason === "error" ? "error" : "ok", errorMessage);
    }
    // Trace flush is awaited: a fire-and-forget write races workspace teardown in tests
    // and leaves an empty trace file behind.
    await this.tracer?.flush().catch(() => undefined);
    if (runSpan) result.traceId = runSpan.traceId;

    yield emitEvent({ type: "run_end", result });
    return result;
  }
}
