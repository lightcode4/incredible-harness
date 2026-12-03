import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compressToolOutput, type ToolCompressionMode } from "./caveman.ts";
import type { CheckpointManager } from "./checkpoint.ts";
import { ContextManager } from "./context.ts";
import { CRASH_RESILIENT_SYSTEM_PROTOCOL, type CrashResilientMemory } from "./crash-memory.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { SessionStore } from "./session.ts";
import { routeUserPrompt } from "./skill-router.ts";
import { createBuiltinTools } from "./tools/builtins.ts";
import { ToolRegistry } from "./tools/registry.ts";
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
}

const DEFAULT_SYSTEM_PROMPT = [
  "You are LightCode⁴, a precise, capable AI assistant running inside a tool-calling agent harness.",
  "Use your available tools to inspect files, make edits, and verify results rather than guessing.",
  "Keep responses concise and accurate.",
].join("\n");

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
  private readonly toolOutputCompression: ToolCompressionMode;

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
    this.toolOutputCompression = options.toolOutputCompression ?? "auto";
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

  /** Return a snapshot of the conversation messages so far (used for forked subagents). */
  getMessages(): Message[] {
    return this.context.getMessages().map((m) => ({ ...m }));
  }

  /** Load prior messages from SessionStore into ContextManager to resume a session. */
  async resume(): Promise<number> {
    if (!this.sessionStore) return 0;
    const loaded = await this.sessionStore.loadMessages(this.sessionId);
    this.context.setMessages(loaded);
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
    this.context.add(userMsg);
    if (this.sessionStore) {
      await this.sessionStore.appendMessage(this.sessionId, userMsg);
    }
    if (this.crashMemory) {
      await this.crashMemory.onRunStart(this.sessionId, prompt).catch(() => {});
    }

    yield emitEvent({ type: "run_start", sessionId: this.sessionId, prompt });

    // Minimal Skill Matching Loop (index -> score -> lazy tool schema load or un-skillified candidate log)
    let effectiveSystemPrompt = this.systemPrompt;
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
        effectiveSystemPrompt = `${this.systemPrompt}\n\n${route.promptDirective}`;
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
        const permResult = await this.permissions.check(permReq);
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
