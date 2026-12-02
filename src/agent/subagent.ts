import { randomUUID } from "node:crypto";
import { loadCustomSubagents } from "./customization.ts";
import { gitCreateWorktree, gitRemoveWorktree } from "./git.ts";
import { loadHarnessConfig, resolveRuntimeProfile } from "./config.ts";
import { buildEnrichedSystemPrompt } from "./customization.ts";
import { AgentHarness } from "./harness.ts";
import { PermissionPresets } from "./permissions.ts";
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

      try {
        const child = new AgentHarness({
          provider: options.createProvider(args.role),
          model: matched?.model || options.model,
          effort: rtProfile.effort,
          parallelTools: rtProfile.parallelTools,
          systemPrompt: enrichedSub.systemPrompt,
          workspaceDir: runDir,
          tools: childTools,
          initialMessages,
          permissions: isReadOnly ? PermissionPresets.readOnly() : PermissionPresets.allowAll(),
          maxTurns: options.maxTurns ?? rtProfile.subagentMaxTurns,
          depth: ctx.depth + 1,
        });

        const result = await child.run(args.task, { signal: ctx.signal });
        const wtLabel = createdWorktree ? ` | worktree=${createdWorktree.branch} (${createdWorktree.path})` : "";
        const typeLabel = resolvedType ? ` | type=${resolvedType}` : "";
        return {
          content: `[Subagent: ${args.role}${typeLabel}${wtLabel} | turns=${result.turns} | status=${result.stopReason}]\n${result.output}`,
          isError: result.stopReason === "error",
          metadata: {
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
      } finally {
        if (createdWorktree && args.cleanupWorktree) {
          await gitRemoveWorktree(ctx.workspaceDir, createdWorktree.path).catch(() => {});
        }
      }
    },
  };
}
