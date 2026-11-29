import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export interface BackgroundProcessInfo {
  id: string;
  command: string;
  cwd: string;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  logTail: string;
}

interface ManagedProcess {
  info: BackgroundProcessInfo;
  proc: ChildProcess;
  logs: string;
}

const MAX_LOG_CHARS = 32_000;

/**
 * Manages long-running background shell commands (dev servers, watchers, builds)
 * so the agent can continue working while processes stay alive.
 */
export class BackgroundProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();

  start(command: string, workspaceDir: string): BackgroundProcessInfo {
    const id = `bg_${randomUUID().slice(0, 6)}`;
    const cwd = path.resolve(workspaceDir);
    const proc = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const entry: ManagedProcess = {
      proc,
      logs: "",
      info: {
        id,
        command,
        cwd,
        status: "running",
        exitCode: null,
        startedAt: Date.now(),
        logTail: "",
      },
    };

    const append = (chunk: Buffer | string) => {
      entry.logs = (entry.logs + chunk.toString()).slice(-MAX_LOG_CHARS);
      entry.info.logTail = entry.logs.slice(-1200);
    };

    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    proc.on("exit", (code) => {
      entry.info.status = "exited";
      entry.info.exitCode = code;
      entry.info.endedAt = Date.now();
    });

    this.processes.set(id, entry);
    return { ...entry.info };
  }

  list(): BackgroundProcessInfo[] {
    return Array.from(this.processes.values())
      .map((p) => ({ ...p.info }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  logs(id: string, tailChars = 4000): { info: BackgroundProcessInfo; logs: string } | undefined {
    const entry = this.processes.get(id);
    if (!entry) return undefined;
    return {
      info: { ...entry.info },
      logs: entry.logs.slice(-tailChars),
    };
  }

  stop(id: string): boolean {
    const entry = this.processes.get(id);
    if (!entry) return false;
    if (entry.info.status === "running") {
      entry.proc.kill("SIGTERM");
    }
    return true;
  }

  stopAll(): void {
    for (const id of this.processes.keys()) this.stop(id);
  }
}

export function createBackgroundTools(manager: BackgroundProcessManager): ToolDefinition[] {
  const startTool: ToolDefinition<{ command: string }> = {
    name: "run_background",
    description:
      "Start a long-running background shell command (such as a dev server or build watcher) and return its process ID immediately.",
    readOnly: false,
    dangerous: true,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run in the background." },
      },
      required: ["command"],
    },
    execute(args, ctx) {
      const info = manager.start(args.command, ctx.workspaceDir);
      return {
        content: `Started background job ${info.id}: ${info.command}`,
        metadata: { process: info },
      };
    },
  };

  const logsTool: ToolDefinition<{ id: string; tailChars?: number }> = {
    name: "bg_logs",
    description: "Read recent stdout/stderr output and status of a background command.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Background process ID (e.g. bg_a1b2c3)." },
        tailChars: { type: "integer", description: "Max trailing characters to return (default 4000)." },
      },
      required: ["id"],
    },
    execute(args) {
      const res = manager.logs(args.id, args.tailChars ?? 4000);
      if (!res) return { content: `Background job "${args.id}" not found.`, isError: true };
      return {
        content: `[${res.info.id} | ${res.info.status}${res.info.exitCode !== null ? ` (exit ${res.info.exitCode})` : ""}]\n${res.logs || "(no output yet)"}`,
      };
    },
  };

  const stopTool: ToolDefinition<{ id: string }> = {
    name: "bg_stop",
    description: "Stop a running background command by ID.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Background process ID to terminate." },
      },
      required: ["id"],
    },
    execute(args) {
      const ok = manager.stop(args.id);
      return ok
        ? { content: `Sent SIGTERM to background job ${args.id}.` }
        : { content: `Background job "${args.id}" not found.`, isError: true };
    },
  };

  const listTool: ToolDefinition<Record<string, never>> = {
    name: "bg_list",
    description: "List all active and recently exited background commands.",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    execute() {
      const list = manager.list();
      if (list.length === 0) return { content: "No background commands running." };
      return {
        content: list
          .map(
            (p) =>
              `- ${p.id} [${p.status}${p.exitCode !== null ? `:${p.exitCode}` : ""}] ${p.command}`,
          )
          .join("\n"),
      };
    },
  };

  return [
    startTool as ToolDefinition,
    logsTool as ToolDefinition,
    stopTool as ToolDefinition,
    listTool as ToolDefinition,
  ];
}
