import { randomUUID } from "node:crypto";
import { loadCustomSubagents } from "./customization.ts";
import { gitCreateWorktree, gitRemoveWorktree } from "./git.ts";
import { loadHarnessConfig, resolveRuntimeProfile } from "./config.ts";
import { buildEnrichedSystemPrompt } from "./customization.ts";
import { AgentHarness } from "./harness.ts";
import { getManagedAgentRegistry } from "./agent-registry.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { LLMProvider, Message, ToolDefinition } from "./types.ts";

export type BuiltinSubagentType = "explore" | "plan" | "general-purpose" | "fork";

export interface SubagentToolOptions {
  /** Factory returning an LLMProvider for the child subagent. */
  createProvider: (role: string) => LLMProvider;
  /** Optional model override for subagents (e.g. a cheaper/faster model like Haiku or mini). */
  model?: string;
  /** Parent tool registry whose tools the child may inherit (excluding spawn_subagent at maxDepth). */
  parentTools: ToolRegistry;
  /** Optional callback returning the parent conversation history for `fork` subagents. */
  getParentMessages?: () => Message[];
  /** Maximum nesting depth to prevent infinite recursion (default: 2). */
  maxDepth?: number;
  /** Max turns per subagent run (default: 15). */
  maxTurns?: number;
  /** Max concurrent live children per parent agent (default: 8). Guards runaway fan-out. */
  maxChildren?: number;
  /**
   * The parent's permission engine. A writable child inherits it so that the
   * user's approvals, scope and break-glass window still apply inside the child;
   * without it a child used to fall back to allow-all, which quietly punched a
   * hole through every gate the parent had.
   */
  getParentPermissions?: () => PermissionEngine | undefined;
}

const BUILTIN_SUBAGENT_PROMPTS: Record<BuiltinSubagentType, { systemPrompt: string; defaultReadOnly: boolean }> = {
  explore: {
    defaultReadOnly: true,
    systemPrompt:
      "You are an Explore subagent. Search and inspect the codebase thoroughly using read-only tools (list_dir, read_file, grep, code_search, code_intel). Do NOT modify any files. Return exact file paths, symbols, line numbers, and concise findings.",
  },
  plan: {
    defaultReadOnly: true,
    systemPrompt:
      "You are a Plan subagent. Explore the codebase read-only, design a clear implementation approach, highlight the key files to change, call out trade-offs and risks, and return a concrete step-by-step plan without modifying any files.",
  },
  "general-purpose": {
    defaultReadOnly: false,
    systemPrompt:
      "You are a General-Purpose coding subagent. Execute the assigned multi-step task end-to-end inside your working folder, run tests/checks to verify your work, and return a clear summary of all changes and results.",
  },
  fork: {
    defaultReadOnly: false,
    systemPrompt:
      "You are a Forked subagent who already has the full parent conversation context. Continue seamlessly on the assigned subtask and return a concise, actionable report to the parent agent.",
  },
};

function sanitizeForkHistory(messages: Message[]): Message[] {
  // Drop any trailing assistant message with pending tool calls (the parent is currently executing spawn_subagent)
  const copy = messages.map((m) => ({ ...m }));
  while (copy.length > 0) {
    const last = copy[copy.length - 1]!;
    if (last.role === "assistant" && last.toolCalls && last.toolCalls.length > 0) {
      copy.pop();
    } else {
      break;
    }
  }
  return copy;
}

/**
 * Creates a `spawn_subagent` tool supporting:
 * - Built-in specialized modes: `explore` (read-only search), `plan` (read-only design),
 *   `general-purpose` (multi-step execution), and `fork` (inherits parent conversation).
 * - Custom `.claude/agents/*.md` roles.
 * - Optional isolated git worktree (`worktree: true`) so a helper works on its own branch/folder.
 */
export function createSubagentTool(
  options: SubagentToolOptions,
): ToolDefinition<{
  role: string;
  task: string;
  agentType?: BuiltinSubagentType;
  readOnly?: boolean;
  worktree?: boolean;
  branch?: string;
  cleanupWorktree?: boolean;
}> {
  const maxDepth = options.maxDepth ?? 2;

  return {
    name: "spawn_subagent",
    description:
      "Delegate a focused subtask to a helper subagent (types: explore, plan, general-purpose, fork, or a custom role). Set worktree=true to isolate the helper on its own git branch/folder.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", description: "Role title or preset name ('explore', 'plan', 'general-purpose', 'fork', or custom)." },
        agentType: {
          type: "string",
          enum: ["explore", "plan", "general-purpose", "fork"],
          description: "Optional specialized subagent preset (explore=read-only search, plan=read-only design, general-purpose=full coding, fork=inherits conversation history).",
        },
        task: { type: "string", description: "Clear, self-contained task description." },
        readOnly: {
          type: "boolean",
          description: "If true, child agent can only run read-only tools.",
        },
        worktree: {
          type: "boolean",
          description: "If true, spin up an isolated git worktree branch/folder for this subagent so it cannot touch the main checkout.",
        },
        branch: {
          type: "string",
          description: "Optional git branch name when worktree=true (defaults to subagent/<id>).",
        },
        cleanupWorktree: {
          type: "boolean",
          description: "If true with worktree=true, remove the temporary worktree after the subagent finishes.",
        },
      },
      required: ["role", "task"],
    },
    async execute(args, ctx) {
      if (ctx.depth >= maxDepth) {
        return {
          content: `Cannot spawn subagent: max nesting depth (${maxDepth}) reached.`,
          isError: true,
        };
      }

      const childTools = options.parentTools.clone();
      if (ctx.depth + 1 >= maxDepth) {
        childTools.unregister("spawn_subagent");
      }

      const normalizedRole = args.role.trim().toLowerCase();
      const resolvedType: BuiltinSubagentType | undefined =
        args.agentType ??
        (normalizedRole === "explore" ||
        normalizedRole === "plan" ||
        normalizedRole === "general-purpose" ||
        normalizedRole === "fork"
          ? normalizedRole
          : undefined);

      const customAgents = await loadCustomSubagents(ctx.workspaceDir);
      const matched = customAgents.find((a) => a.name.toLowerCase() === normalizedRole);
      const preset = resolvedType ? BUILTIN_SUBAGENT_PROMPTS[resolvedType] : undefined;

      let runDir = ctx.workspaceDir;
      let createdWorktree: { path: string; branch: string } | null = null;
      if (args.worktree) {
        const branchName = args.branch?.trim() || `subagent/${randomUUID().slice(0, 6)}`;
        const wt = await gitCreateWorktree(ctx.workspaceDir, branchName);
        if (!wt.ok || !wt.path) {
          return {
            content: `Failed to create isolated git worktree for subagent: ${wt.output}`,
            isError: true,
          };
        }
        runDir = wt.path;
        createdWorktree = { path: wt.path, branch: branchName };
      }

      const isReadOnly = args.readOnly ?? matched?.readOnly ?? preset?.defaultReadOnly ?? false;
      const initialMessages =
        resolvedType === "fork" && options.getParentMessages
          ? sanitizeForkHistory(options.getParentMessages())
          : undefined;

      const baseSubPrompt = matched
        ? matched.systemPrompt
        : preset
          ? `${preset.systemPrompt}\nWorking folder: ${runDir}`
          : `You are a focused subagent acting as: ${args.role}. Complete the assigned task thoroughly and return a concise report.`;

      const { config: subConfig } = await loadHarnessConfig(runDir).catch(() => ({ config: {} }));
      const rtProfile = resolveRuntimeProfile(subConfig);
      const enrichedSub = await buildEnrichedSystemPrompt(baseSubPrompt, runDir, {
        skillLoadDepth: rtProfile.skillLoadDepth,
        skillPreloadScope: rtProfile.skillPreloadScope,
      }).catch(() => ({ systemPrompt: baseSubPrompt }));

      const registry = getManagedAgentRegistry(ctx.workspaceDir);
      await registry.load();

      // Fan-out guard: a single parent must not be able to spawn unbounded helpers.
      const maxChildren = options.maxChildren ?? 8;
      const parentId = ctx.agentId ?? null;
      const liveChildren = registry
        .list({ parentId })
        .filter((r) => r.status === "running" || r.status === "queued");
      if (liveChildren.length >= maxChildren) {
        return {
          content: `Cannot spawn subagent: this agent already has ${liveChildren.length} live children (limit ${maxChildren}). Cancel one with agent_control (action "cancel") or wait for it to finish.`,
          isError: true,
          metadata: { code: "MAX_CHILDREN", live: liveChildren.map((r) => r.id), limit: maxChildren },
        };
      }

      const parentRecord = ctx.agentId ? registry.get(ctx.agentId) : undefined;
      const record = await registry.create({
        parentId: ctx.agentId ?? null,
        rootId: parentRecord?.rootId,
        role: args.role,
        agentType: resolvedType ?? matched?.name ?? null,
        task: args.task,
        workspaceDir: runDir,
        branch: createdWorktree?.branch,
      });

      // A read-only child may only narrow further. A writable child runs under
      // the parent's engine when one is available, so scope, approvals and the
      // break-glass window (which denies depth > 0 unless the window allows
      // unattended work) are evaluated by the same policy object. With no parent
      // engine it asks and fails closed, because nothing can prompt.
      const parentPermissions = options.getParentPermissions?.();
      const childPermissions = isReadOnly
        ? PermissionPresets.readOnly()
        : parentPermissions ??
          new PermissionEngine({ defaultAction: "ask", allowReadOnly: true });

      const controller = new AbortController();
      registry.attachController(record.id, controller);
      const signal = ctx.signal
        ? AbortSignal.any([ctx.signal, controller.signal])
        : controller.signal;

      let toolCalls = 0;
      let turns = 0;

      try {
        const child = new AgentHarness({
          provider: options.createProvider(args.role),
          model: matched?.model || options.model,
          effort: rtProfile.effort,
          parallelTools: rtProfile.parallelTools,
          systemPrompt: enrichedSub.systemPrompt,
          workspaceDir: runDir,
          tools: childTools,
          // The child clones the parent's registry, so it inherits whatever floor
          // the parent cleared — declared here so the source audit can see it.
          capabilityFloor: isReadOnly ? "readonly" : "core",
          surface: `subagent (${args.role})`,
          initialMessages,
          agentId: record.id,
          permissions: childPermissions,
          trigger: ctx.trigger,
          maxTurns: options.maxTurns ?? rtProfile.subagentMaxTurns,
          depth: ctx.depth + 1,
          hooks: {
            beforeTurn: async (state) => {
              turns = state.turn;
              // Deliver any instructions queued while the agent was running.
              for (const text of registry.drainMessages(record.id)) {
                await child.injectMessage(text);
              }
              await registry.update(record.id, { turns });
            },
            afterTool: () => {
              toolCalls++;
            },
            afterTurn: async () => {
              await registry.update(record.id, { turns, toolCalls });
            },
          },
        });

        await registry.update(record.id, { status: "running", startedAt: Date.now() });
        const result = await child.run(args.task, { signal });

        const status =
          result.stopReason === "aborted"
            ? "cancelled"
            : result.stopReason === "error"
              ? "error"
              : "completed";
        await registry.finish(record.id, {
          status,
          output: result.output,
          error: result.error,
          turns: result.turns,
          toolCalls: result.toolRecords.length,
          usage: result.usage,
          records: result.toolRecords,
        });

        const report = registry.report(record.id, result.toolRecords, result.durationMs);
        const wtLabel = createdWorktree ? ` | worktree=${createdWorktree.branch} (${createdWorktree.path})` : "";
        const typeLabel = resolvedType ? ` | type=${resolvedType}` : "";
        return {
          content: `[Subagent: ${args.role}${typeLabel}${wtLabel} | agentId=${record.id}]\n${JSON.stringify(report ?? { agentId: record.id, status, summary: result.output }, null, 2)}`,
          isError: status === "error",
          metadata: {
            agentId: record.id,
            report,
            subagentSessionId: result.sessionId,
            agentType: resolvedType,
            readOnly: isReadOnly,
            forkedMessages: initialMessages?.length ?? 0,
            worktreePath: createdWorktree?.path,
            worktreeBranch: createdWorktree?.branch,
            turns: result.turns,
            usage: result.usage,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await registry.finish(record.id, { status: "error", error: message, turns, toolCalls }).catch(() => {});
        return {
          content: `Subagent ${record.id} (${args.role}) failed: ${message}`,
          isError: true,
          metadata: { agentId: record.id },
        };
      } finally {
        registry.detachController(record.id);
        if (createdWorktree && args.cleanupWorktree) {
          await gitRemoveWorktree(ctx.workspaceDir, createdWorktree.path).catch(() => {});
        }
      }
    },
  };
}
