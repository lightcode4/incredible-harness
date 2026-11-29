import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export interface ScheduledReminder {
  id: string;
  sessionId: string;
  message: string;
  dueAt: number;
  status: "pending" | "fired" | "cancelled";
  createdAt: number;
  firedAt?: number;
}

/**
 * Persistent in-chat reminder store (`.harness/reminders.json`) with live timers
 * that fire back into the originating chat session when due.
 */
export class ReminderStore {
  private readonly filePath: string;
  private readonly onTrigger?: (r: ScheduledReminder) => void;
  private reminders: ScheduledReminder[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(workspaceDir: string, onTrigger?: (r: ScheduledReminder) => void) {
    this.filePath = path.join(path.resolve(workspaceDir), ".harness", "reminders.json");
    this.onTrigger = onTrigger;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as ScheduledReminder[];
      this.reminders = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.reminders = [];
    }
    for (const r of this.reminders) {
      if (r.status === "pending") this.armTimer(r);
    }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.reminders.slice(-200), null, 2) + "\n", "utf8");
  }

  private armTimer(r: ScheduledReminder): void {
    const existing = this.timers.get(r.id);
    if (existing) clearTimeout(existing);
    const delayMs = Math.max(0, r.dueAt - Date.now());
    const timer = setTimeout(() => {
      this.timers.delete(r.id);
      if (r.status !== "pending") return;
      r.status = "fired";
      r.firedAt = Date.now();
      this.save().catch(() => {});
      this.onTrigger?.({ ...r });
    }, Math.min(delayMs, 2_147_483_647));
    if (typeof timer.unref === "function") timer.unref();
    this.timers.set(r.id, timer);
  }

  async schedule(input: {
    sessionId: string;
    message: string;
    delaySeconds?: number;
    dueAt?: number | string;
  }): Promise<ScheduledReminder> {
    const now = Date.now();
    let dueAt = now + Math.max(1, Number(input.delaySeconds ?? 60)) * 1000;
    if (input.dueAt !== undefined) {
      const parsed = typeof input.dueAt === "number" ? input.dueAt : Date.parse(input.dueAt);
      if (!Number.isNaN(parsed)) dueAt = parsed;
    }
    const r: ScheduledReminder = {
      id: `rem_${randomUUID().slice(0, 8)}`,
      sessionId: input.sessionId || "default",
      message: input.message.trim(),
      dueAt,
      status: "pending",
      createdAt: now,
    };
    this.reminders.push(r);
    await this.save();
    this.armTimer(r);
    return { ...r };
  }

  list(opts?: { sessionId?: string; status?: ScheduledReminder["status"] }): ScheduledReminder[] {
    let out = this.reminders.slice();
    if (opts?.sessionId) out = out.filter((r) => r.sessionId === opts.sessionId);
    if (opts?.status) out = out.filter((r) => r.status === opts.status);
    return out.sort((a, b) => a.dueAt - b.dueAt).map((r) => ({ ...r }));
  }

  async cancel(id: string): Promise<boolean> {
    const r = this.reminders.find((x) => x.id === id);
    if (!r || r.status !== "pending") return false;
    const t = this.timers.get(id);
    if (t) {
      clearTimeout(t);
      this.timers.delete(id);
    }
    r.status = "cancelled";
    await this.save();
    return true;
  }

  stopAll(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

export function createReminderTools(store: ReminderStore): ToolDefinition[] {
  const setTool: ToolDefinition<{ message: string; delaySeconds?: number; dueAt?: string }> = {
    name: "set_reminder",
    description:
      "Schedule a one-shot reminder back into this chat session after delaySeconds (or at an ISO dueAt timestamp).",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "What to remind or check on when the timer fires." },
        delaySeconds: { type: "number", description: "Seconds from now until the reminder fires (e.g. 300 for 5 minutes)." },
        dueAt: { type: "string", description: "Optional ISO-8601 timestamp (overrides delaySeconds)." },
      },
      required: ["message"],
    },
    async execute(args, ctx) {
      const rem = await store.schedule({
        sessionId: ctx.sessionId,
        message: args.message,
        delaySeconds: args.delaySeconds,
        dueAt: args.dueAt,
      });
      return {
        content: `Reminder ${rem.id} scheduled for ${new Date(rem.dueAt).toISOString()}: "${rem.message}"`,
        metadata: { reminder: rem },
      };
    },
  };

  const listTool: ToolDefinition<{ includeFired?: boolean }> = {
    name: "list_reminders",
    description: "List pending (or all) reminders scheduled for this workspace.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        includeFired: { type: "boolean", description: "If true, include already fired/cancelled reminders." },
      },
    },
    execute(args) {
      const list = store.list(args.includeFired ? undefined : { status: "pending" });
      if (list.length === 0) return { content: "No reminders scheduled." };
      return {
        content: list
          .map((r) => `- ${r.id} [${r.status}] at ${new Date(r.dueAt).toISOString()} (${r.sessionId}): ${r.message}`)
          .join("\n"),
        metadata: { reminders: list },
      };
    },
  };

  const cancelTool: ToolDefinition<{ id: string }> = {
    name: "cancel_reminder",
    description: "Cancel a pending reminder by its ID.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Reminder ID (e.g. rem_a1b2c3d4)." },
      },
      required: ["id"],
    },
    async execute(args) {
      const ok = await store.cancel(args.id);
      return ok
        ? { content: `Cancelled reminder ${args.id}.` }
        : { content: `Pending reminder "${args.id}" not found.`, isError: true };
    },
  };

  return [setTool as ToolDefinition, listTool as ToolDefinition, cancelTool as ToolDefinition];
}
