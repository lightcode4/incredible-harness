import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseTaskMarkdown, renderTaskMarkdown, writeFileAtomic } from "./crash-memory.ts";
import type { ToolDefinition } from "./types.ts";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
}

function safeTaskSessionFilename(sessionId: string): string {
  const clean = String(sessionId || "default").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return `${clean || "default"}.json`;
}

export function normalizeTaskItems(items: Array<{ id?: string; title?: string; status?: string }>): TaskItem[] {
  const out: TaskItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    const title = String(raw?.title ?? "").trim();
    if (!title) continue;
    const st = raw?.status === "completed" || raw?.status === "in_progress" ? raw.status : "pending";
    out.push({
      id: String(raw?.id || `t${i + 1}`),
      title,
      status: st,
    });
  }
  return out;
}

export async function saveSessionTasks(
  workspaceDir: string,
  sessionId: string,
  items: TaskItem[],
): Promise<TaskItem[]> {
  const normalized = normalizeTaskItems(items);
  const root = path.resolve(workspaceDir);
  const perSessionPath = path.join(root, ".harness", "tasks", safeTaskSessionFilename(sessionId));
  await writeFileAtomic(
    perSessionPath,
    JSON.stringify({ sessionId, updatedAt: Date.now(), tasks: normalized }, null, 2) + "\n",
  );
  await writeFileAtomic(path.join(root, ".harness", "task.md"), renderTaskMarkdown(normalized));
  return normalized;
}

export async function loadSessionTasks(
  workspaceDir: string,
  sessionId: string,
  options?: { fallbackToWorkspaceTaskMd?: boolean },
): Promise<TaskItem[]> {
  const root = path.resolve(workspaceDir);
  const perSessionPath = path.join(root, ".harness", "tasks", safeTaskSessionFilename(sessionId));
  try {
    const raw = await readFile(perSessionPath, "utf8");
    const parsed = JSON.parse(raw) as { tasks?: Array<{ id?: string; title?: string; status?: string }> };
    if (Array.isArray(parsed?.tasks)) return normalizeTaskItems(parsed.tasks);
  } catch {
    // fall through to optional workspace task.md fallback
  }
  if (options?.fallbackToWorkspaceTaskMd) {
    try {
      const md = await readFile(path.join(root, ".harness", "task.md"), "utf8");
      return normalizeTaskItems(parseTaskMarkdown(md));
    } catch {
      // no workspace task.md yet
    }
  }
  return [];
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
      "Create or update the live Session Tasks checklist. For multi-step jobs: create the list first, mark the current step `in_progress` BEFORE starting it, and mark each step `completed` IMMEDIATELY after finishing it so the user sees real-time progress without delay.",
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
          await saveSessionTasks(ctx.workspaceDir, ctx.sessionId || "default", updated);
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
