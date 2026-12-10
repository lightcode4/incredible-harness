import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseTaskMarkdown, renderTaskMarkdown, writeFileAtomic } from "./crash-memory.ts";
import type { ToolDefinition } from "./types.ts";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
  /** Parent task for hierarchical plans (durable in the per-session JSON). */
  parentId?: string;
  /** Task IDs that must complete before this one can start. */
  blockedBy?: string[];
  /** Role or agent id responsible, when tasks are delegated. */
  owner?: string;
}

/** True when any dependency is still not completed. */
export function isTaskBlocked(items: TaskItem[], id: string): boolean {
  const task = items.find((t) => t.id === id);
  if (!task?.blockedBy?.length) return false;
  return task.blockedBy.some((dep) => {
    const depTask = items.find((t) => t.id === dep);
    return !depTask || depTask.status !== "completed";
  });
}

/** Pending tasks whose dependencies are all satisfied — safe to start now. */
export function readyTasks(items: TaskItem[]): TaskItem[] {
  return items.filter((t) => t.status === "pending" && !isTaskBlocked(items, t.id));
}

/** Tasks that are pending but still waiting on a dependency. */
export function blockedTasks(items: TaskItem[]): TaskItem[] {
  return items.filter((t) => t.status === "pending" && isTaskBlocked(items, t.id));
}

/** Stable execution order: parents before children, dependencies respected. */
export function topologicalTaskOrder(items: TaskItem[]): TaskItem[] {
  const byId = new Map(items.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const out: TaskItem[] = [];
  const visit = (task: TaskItem, stack: Set<string>) => {
    if (visited.has(task.id) || stack.has(task.id)) return;
    stack.add(task.id);
    for (const dep of task.blockedBy ?? []) {
      const d = byId.get(dep);
      if (d) visit(d, stack);
    }
    if (task.parentId) {
      const p = byId.get(task.parentId);
      if (p) visit(p, stack);
    }
    stack.delete(task.id);
    visited.add(task.id);
    out.push(task);
  };
  for (const t of items) visit(t, new Set());
  return out;
}

/** All descendant task ids of a given task. */
export function taskDescendants(items: TaskItem[], id: string): string[] {
  const out: string[] = [];
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const t of items) {
      if (t.parentId === cur) {
        out.push(t.id);
        stack.push(t.id);
      }
    }
  }
  return out;
}

function safeTaskSessionFilename(sessionId: string): string {
  const clean = String(sessionId || "default").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return `${clean || "default"}.json`;
}

export function normalizeTaskItems(items: Array<{ id?: string; title?: string; status?: string; parentId?: string; blockedBy?: string[]; owner?: string }>): TaskItem[] {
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
      ...(raw?.parentId ? { parentId: String(raw.parentId) } : {}),
      ...(Array.isArray(raw?.blockedBy) && raw.blockedBy.length
        ? { blockedBy: raw.blockedBy.map(String) }
        : {}),
      ...(raw?.owner ? { owner: String(raw.owner) } : {}),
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
    this.items = normalizeTaskItems(items);
    return this.list();
  }

  clear(): void {
    this.items = [];
  }
}

export function createTaskTool(
  tracker: TaskTracker,
): ToolDefinition<{
  tasks: Array<{ id?: string; title: string; status: TaskStatus; parentId?: string; blockedBy?: string[]; owner?: string }>;
}> {
  return {
    name: "task_write",
    description:
      "Create or update the live Session Tasks checklist (a dependency-aware plan graph). For multi-step jobs: create the list first, mark the current step `in_progress` BEFORE starting it, and mark each step `completed` IMMEDIATELY after finishing it. Use parentId for subtasks and blockedBy for prerequisites; a task stays blocked until every dependency is completed.",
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
              parentId: { type: "string", description: "Optional parent task id for subtasks." },
              blockedBy: {
                type: "array",
                items: { type: "string" },
                description: "Task ids that must be completed before this one starts.",
              },
              owner: { type: "string", description: "Optional role or agent id responsible." },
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
          parentId: t.parentId,
          blockedBy: t.blockedBy,
          owner: t.owner,
        })),
      );
      if (ctx.workspaceDir) {
        try {
          await saveSessionTasks(ctx.workspaceDir, ctx.sessionId || "default", updated);
        } catch {
          // non-fatal if workspace is read-only
        }
      }
      ctx.emit?.({ type: "tasks_updated", tasks: updated });
      const done = updated.filter((t) => t.status === "completed").length;
      const ready = readyTasks(updated);
      const lines = updated.map((t) => {
        const box = t.status === "completed" ? "x" : t.status === "in_progress" ? "/" : " ";
        const dep = isTaskBlocked(updated, t.id) ? ` (blocked by ${(t.blockedBy ?? []).join(", ")})` : "";
        return `- [${box}] ${t.title}${dep}`;
      });
      return {
        content:
          `Updated task list (${done}/${updated.length} completed).\n${lines.join("\n")}` +
          (ready.length ? `\n\nReady now: ${ready.map((t) => t.id).join(", ")}` : ""),
      };
    },
  };
}
