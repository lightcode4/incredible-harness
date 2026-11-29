import { loadCustomSubagents } from "./customization.ts";
import { AgentHarness } from "./harness.ts";
import { PermissionPresets } from "./permissions.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { LLMProvider, ToolDefinition } from "./types.ts";

export interface SubagentToolOptions {
  /** Factory returning an LLMProvider for the child subagent. */
  createProvider: (role: string) => LLMProvider;
  /** Optional model override for subagents (e.g. a cheaper/faster model like Haiku or mini). */
  model?: string;
  /** Parent tool registry whose tools the child may inherit (excluding spawn_subagent at maxDepth). */
  parentTools: ToolRegistry;
  /** Maximum nesting depth to prevent infinite recursion (default: 2). */
  maxDepth?: number;
  /** Max turns per subagent run (default: 10). */
  maxTurns?: number;
}

/**
 * Creates a `spawn_subagent` tool that delegates a focused task to an isolated
 * child `AgentHarness` with fresh context and optional read-only mode.
 */
export function createSubagentTool(
  options: SubagentToolOptions,
): ToolDefinition<{ role: string; task: string; readOnly?: boolean }> {
  const maxDepth = options.maxDepth ?? 2;

  return {
    name: "spawn_subagent",
    description:
      "Delegate a focused subtask to a child agent with fresh context. Returns the child agent's final summary.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", description: "Short role title (e.g. 'Code Researcher')." },
        task: { type: "string", description: "Clear, self-contained task description." },
        readOnly: {
          type: "boolean",
          description: "If true, child agent can only run read-only tools.",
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

      const customAgents = await loadCustomSubagents(ctx.workspaceDir);
      const matched = customAgents.find(
        (a) => a.name.toLowerCase() === args.role.trim().toLowerCase(),
      );

      const child = new AgentHarness({
        provider: options.createProvider(args.role),
        model: matched?.model || options.model,
        systemPrompt: matched
          ? matched.systemPrompt
          : `You are a focused subagent acting as: ${args.role}. Complete the assigned task thoroughly and return a concise report.`,
        workspaceDir: ctx.workspaceDir,
        tools: childTools,
        permissions:
          (args.readOnly ?? matched?.readOnly)
            ? PermissionPresets.readOnly()
            : PermissionPresets.allowAll(),
        maxTurns: options.maxTurns ?? 15,
        depth: ctx.depth + 1,
      });

      const result = await child.run(args.task, { signal: ctx.signal });
      return {
        content: `[Subagent: ${args.role} | turns=${result.turns} | status=${result.stopReason}]\n${result.output}`,
        isError: result.stopReason === "error",
        metadata: {
          subagentSessionId: result.sessionId,
          turns: result.turns,
          usage: result.usage,
        },
      };
    },
  };
}
