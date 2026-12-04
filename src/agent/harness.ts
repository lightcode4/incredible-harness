import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compressToolOutput, type ToolCompressionMode } from "./caveman.ts";
import type { CheckpointManager } from "./checkpoint.ts";
import { ContextManager } from "./context.ts";
import { CRASH_RESILIENT_SYSTEM_PROTOCOL, type CrashResilientMemory } from "./crash-memory.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { modelSupportsVision } from "./providers/openai.ts";
import { SessionStore } from "./session.ts";
import { routeUserPrompt } from "./skill-router.ts";
import { loadSessionTasks } from "./tasks.ts";
import { createBuiltinTools } from "./tools/builtins.ts";
import { ToolRegistry } from "./tools/registry.ts";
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
  ImageAttachment,
  LLMProvider,
  Message,
  ProviderResponse,
  StopReason,
  TokenUsage,
  ToolDefinition,
  ToolExecutionRecord,
} from "./types.ts";

export interface AgentHarnessOptions {
  provider: LLMProvider;
  model?: string;
  systemPrompt?: string;
  workspaceDir?: string;
  /** Extra user-approved connected folders the agent may access alongside workspaceDir. */
  allowedDirs?: string[];
  tools?: ToolRegistry | ToolDefinition[];
  /** Include built-in filesystem & shell tools when `tools` is omitted (default: true). */
  includeBuiltins?: boolean;
  permissions?: PermissionEngine;
  context?: ContextManager;
  sessionStore?: SessionStore;
  sessionId?: string;
  checkpoints?: CheckpointManager;
  /** Optional 4-layer crash-resilient memory coordinator (STATE.md atomic micro-checkpoints, fsync JSONL, SQLite WAL). */
  crashMemory?: CrashResilientMemory;
  /** Automatically run the Skill Registry matching loop before each user prompt (default: auto when .harness/skills exists). */
  enableSkillRouting?: boolean;
  /** Minimum score threshold for automatic skill routing (default: 2.4). */
  skillRoutingThreshold?: number;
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
   * Native vision bridge: when the active model is text-only and a turn has image
   * attachments, transcribe them to text (via a configurable OpenAI-compatible
   * vision model) and substitute the text so the model can still "see". Omit to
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

/** Estimates USD cost for a TokenUsage block (returns $0 for local/mock providers). */
export function estimateUsageCostUsd(
  usage: TokenUsage,
  providerName: string,
  model?: string,
): number {
  const p = providerName.toLowerCase();
  if (
    p.includes("mock") ||
    p.includes("ollama") ||
    p.includes("local") ||
    p.includes("gguf")
  ) {
    return 0;
  }
  const m = (model ?? "").toLowerCase();
  // Approximate per-1M token rates (USD): [input, output, cacheRead]
  let rates: [number, number, number] = [3, 15, 0.3];
  if (m.includes("haiku") || m.includes("mini") || m.includes("flash")) {
    rates = [0.25, 1.25, 0.03];
  } else if (m.includes("opus")) {
    rates = [15, 75, 1.5];
  }
  const cacheRead = usage.cacheReadTokens ?? 0;
  const freshInput = Math.max(0, usage.inputTokens - cacheRead);
  return (
    (freshInput * rates[0] +
      usage.outputTokens * rates[1] +
      cacheRead * rates[2]) /
    1_000_000
  );
}

/**
 * Core AI Agent Harness:
 * Orchestrates the LLM <-> Tool execution loop with permissions, context compaction,
 * streaming events, lifecycle hooks, budget guards, and optional session persistence.
 */
export class AgentHarness {
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly allowedDirs: string[];
  readonly provider: LLMProvider;
  readonly tools: ToolRegistry;
  readonly permissions: PermissionEngine;
  readonly context: ContextManager;
  readonly sessionStore?: SessionStore;
  readonly checkpoints?: CheckpointManager;
  readonly depth: number;

  private model?: string;
  private readonly systemPrompt: string;
  private readonly crashMemory?: CrashResilientMemory;
  private readonly enableSkillRouting?: boolean;
  private readonly skillRoutingThreshold?: number;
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

  constructor(options: AgentHarnessOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.crashMemory = options.crashMemory;
    this.enableSkillRouting = options.enableSkillRouting;
    this.skillRoutingThreshold = options.skillRoutingThreshold;
    const baseSys = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.systemPrompt = this.crashMemory
      ? `${baseSys}\n\n${CRASH_RESILIENT_SYSTEM_PROTOCOL}`
      : baseSys;
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.allowedDirs = (options.allowedDirs ?? []).map((d) => path.resolve(d));
    this.sessionId = options.sessionId ?? `sess_${randomUUID().slice(0, 8)}`;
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

  /** Load prior messages from SessionStore into ContextManager to resume a session. */
  async resume(): Promise<number> {
    if (!this.sessionStore) return 0;
    const loaded = await this.sessionStore.loadMessages(this.sessionId);
    this.context.setMessages(loaded);
    const meta = (await this.sessionStore.readAllMeta().catch(() => ({})))[this.sessionId];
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
    const signal = options?.signal;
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
    let effectiveSystemPrompt =
      (planActive ? this.systemPrompt + PLAN_MODE_ADDENDUM : this.systemPrompt) + approvalDirective;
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
        effectiveSystemPrompt = `${effectiveSystemPrompt}\n\n${route.promptDirective}`;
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
      const MAX_SYS_CHARS = 96_000;
      if (effectiveSystemPrompt.length > MAX_SYS_CHARS) {
        effectiveSystemPrompt =
          effectiveSystemPrompt.slice(0, MAX_SYS_CHARS) +
          `\n... [trimmed ${effectiveSystemPrompt.length - MAX_SYS_CHARS} chars of system context to fit model window]`;
      }
      const providerToolSpecs = this.tools.toProviderSpecs();
      const overheadTokens = Math.ceil(
        (effectiveSystemPrompt.length + JSON.stringify(providerToolSpecs).length) / 4,
      );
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
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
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
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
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
            const maxSysForRetry =
              reportedLimit > 2_000
                ? Math.max(4_000, Math.floor(reportedLimit * (scale * 0.6)) * 4)
                : attempt === 1
                  ? 32_000
                  : 10_000;
            let trimmedSys = false;
            if (effectiveSystemPrompt.length > maxSysForRetry) {
              effectiveSystemPrompt =
                effectiveSystemPrompt.slice(0, maxSysForRetry) +
                "\n... [system prompt trimmed after provider context-length limit]";
              trimmedSys = true;
            }
            const compacted = await this.context.compact(true, emergencyBudget);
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
      const preparedCalls = [];
      for (const rawCall of response.toolCalls) {
        const modifiedCall = (await this.hooks.beforeTool?.(rawCall)) ?? rawCall;
        const toolDef = this.tools.get(modifiedCall.name);

        const permReq = {
          toolName: modifiedCall.name,
          args: modifiedCall.arguments,
          readOnly: toolDef?.readOnly ?? false,
          dangerous: toolDef?.dangerous ?? false,
          workspaceDir: this.workspaceDir,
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
          call: modifiedCall,
          readOnly: permReq.readOnly,
          permResult,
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
          output = await this.tools.execute(item.call.name, item.call.arguments, {
            workspaceDir: this.workspaceDir,
            allowedDirs: this.allowedDirs.length ? this.allowedDirs : undefined,
            sessionId: this.sessionId,
            depth: this.depth,
            signal,
            emit: (ev) => {
              toolEmittedEvents.push(ev);
              this.hooks.onEvent?.(ev);
            },
          });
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
        batchRecords = await Promise.all(preparedCalls.map((item) => runOneTool(item)));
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

    yield emitEvent({ type: "run_end", result });
    return result;
  }
}
