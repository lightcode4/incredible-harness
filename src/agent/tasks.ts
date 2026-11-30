import path from "node:path";
import { renderTaskMarkdown, writeFileAtomic } from "./crash-memory.ts";
import type { ToolDefinition } from "./types.ts";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
}

/**
 * Tracks a live checklist of tasks for long multi-step agent runs so work stays
 * structured and visible in both CLI and GUI.
 */
export class TaskTracker {
  private items: TaskItem[] = [];

  list(): TaskItem[] {
    return this.items.map((t) => ({ ...t }));
  }

  set(items: TaskItem[]): TaskItem[] {
    this.items = items.map((t, idx) => ({
      id: t.id || `task_${idx + 1}`,
      title: t.title,
      status: t.status ?? "pending",
    }));
    return this.list();
  }

  clear(): void {
    this.items = [];
  }
}

export function createTaskTool(
  tracker: TaskTracker,
): ToolDefinition<{
  tasks: Array<{ id?: string; title: string; status: TaskStatus }>;
}> {
  return {
    name: "task_write",
    description:
      "Create or update the structured task checklist for the current job. Call this at the start of multi-step work and tick items off as you finish them.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "Full updated list of tasks.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Stable short task ID." },
              title: { type: "string", description: "Concise task description." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"],
              },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["tasks"],
    },
    async execute(args, ctx) {
      const updated = tracker.set(
        args.tasks.map((t, idx) => ({
          id: t.id ?? `t${idx + 1}`,
          title: t.title,
          status: t.status,
        })),
      );
      if (ctx.workspaceDir) {
        try {
          await writeFileAtomic(
            path.join(ctx.workspaceDir, ".harness", "task.md"),
            renderTaskMarkdown(updated),
          );
        } catch {
          // non-fatal if workspace is read-only
        }
      }
      ctx.emit({ type: "tasks_updated", tasks: updated });
      const done = updated.filter((t) => t.status === "completed").length;
      return {
        content: `Updated task list (${done}/${updated.length} completed):\n${updated
          .map(
            (t) =>
              `- [${t.status === "completed" ? "x" : t.status === "in_progress" ? "/" : " "}] ${t.title}`,
          )
          .join("\n")}`,
      };
    },
  };
}
