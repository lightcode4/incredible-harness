import type { ToolDefinition } from "../types.ts";
import { getManagedAgentRegistry } from "../agent-registry.ts";

/**
 * Control surface for delegated agents: list the tree, inspect one agent,
 * send it an instruction mid-run, wait for it, or cancel it (with cascade).
 * Backed by the same durable registry `spawn_subagent` writes to, so it also
 * works across process restarts for agents recorded on disk.
 */
export function createAgentControlTool(): ToolDefinition<{
  action: "list" | "get" | "cancel" | "message" | "wait";
  agentId?: string;
  parentId?: string;
  status?: "queued" | "running" | "completed" | "error" | "cancelled";
  message?: string;
  cascade?: boolean;
  timeoutMs?: number;
}> {
  return {
    name: "agent_control",
    description:
      "Manage delegated agents. action=list (optionally filter by parentId/status), get, message (deliver an instruction to a running agent), wait (block until it finishes), cancel (aborts it and, by default, all of its descendants). Use this instead of re-spawning when a helper drifted or needs a correction.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "get", "cancel", "message", "wait"] },
        agentId: { type: "string", description: "Target agent id (required for get/cancel/message/wait)." },
        parentId: { type: "string", description: "For action=list: only direct children of this agent." },
        status: {
          type: "string",
          enum: ["queued", "running", "completed", "error", "cancelled"],
          description: "For action=list: filter by status.",
        },
        message: { type: "string", description: "For action=message: the instruction to deliver." },
        cascade: { type: "boolean", description: "For action=cancel: also cancel descendants (default true)." },
        timeoutMs: { type: "integer", description: "For action=wait: max wait in ms (default 120000)." },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const registry = getManagedAgentRegistry(ctx.workspaceDir);
      await registry.load();
      const summarize = (r: ReturnType<typeof registry.list>[number]) => ({
        id: r.id,
        parentId: r.parentId,
        role: r.role,
        agentType: r.agentType,
        status: r.status,
        turns: r.turns,
        toolCalls: r.toolCalls,
        task: r.task.slice(0, 140),
        filesTouched: r.filesTouched,
        error: r.error,
        createdAt: r.createdAt,
        endedAt: r.endedAt,
      });

      switch (args.action) {
        case "list": {
          const items = registry.list({ parentId: args.parentId, status: args.status });
          return {
            content: JSON.stringify({ count: items.length, agents: items.map(summarize) }, null, 2),
          };
        }
        case "get": {
          if (!args.agentId) return { content: "agentId is required for action=get.", isError: true };
          const rec = registry.get(args.agentId);
          if (!rec) return { content: `No managed agent with id ${args.agentId}.`, isError: true };
          return {
            content: JSON.stringify(
              {
                ...summarize(rec),
                workspaceDir: rec.workspaceDir,
                branch: rec.branch,
                output: rec.output,
                usage: rec.usage,
                messages: rec.messages.map((m) => ({ from: m.from, text: m.text, delivered: m.delivered })),
              },
              null,
              2,
            ),
          };
        }
        case "message": {
          if (!args.agentId || !args.message) {
            return { content: "agentId and message are required for action=message.", isError: true };
          }
          const rec = registry.get(args.agentId);
          if (!rec) return { content: `No managed agent with id ${args.agentId}.`, isError: true };
          if (rec.status !== "running" && rec.status !== "queued") {
            return {
              content: `Agent ${args.agentId} is ${rec.status}; messages are only delivered to running agents.`,
              isError: true,
            };
          }
          const msg = await registry.postMessage(args.agentId, args.message, "parent");
          return { content: `Queued instruction for ${args.agentId}: ${msg?.id ?? "?"}` };
        }
        case "wait": {
          if (!args.agentId) return { content: "agentId is required for action=wait.", isError: true };
          const rec = await registry.wait(args.agentId, args.timeoutMs ?? 120_000);
          if (!rec) return { content: `No managed agent with id ${args.agentId}.`, isError: true };
          return { content: JSON.stringify(summarize(rec), null, 2) };
        }
        case "cancel": {
          if (!args.agentId) return { content: "agentId is required for action=cancel.", isError: true };
          const cancelled = await registry.cancel(args.agentId, {
            cascade: args.cascade !== false,
            reason: "cancelled via agent_control",
          });
          if (cancelled.length === 0) {
            return { content: `Agent ${args.agentId} is already finished or unknown.`, isError: true };
          }
          return { content: `Cancelled: ${cancelled.join(", ")}` };
        }
        default:
          return { content: `Unknown action: ${args.action}`, isError: true };
      }
    },
  };
}
