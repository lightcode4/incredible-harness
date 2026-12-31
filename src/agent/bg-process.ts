import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { evaluateShellCommand } from "./filesystem-policy.ts";
import { buildKernelSandboxCommand, sandboxNetworkFor } from "./tools/builtins.ts";
import { planShellEgress } from "./process-egress.ts";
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
  egress?: { mode: string; warning?: string };
}

export interface BackgroundStartOptions {
  env?: NodeJS.ProcessEnv;
  sandboxCommand?: string;
  cleanup?: () => void | Promise<void>;
  egress?: BackgroundProcessInfo["egress"];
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

  start(command: string, workspaceDir: string, options: BackgroundStartOptions = {}): BackgroundProcessInfo {
    const id = `bg_${randomUUID().slice(0, 6)}`;
    const cwd = path.resolve(workspaceDir);
    const proc = spawn(options.sandboxCommand ?? command, {
      cwd,
      shell: true,
      env: options.env ?? process.env,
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
        egress: options.egress,
      },
    };

    const append = (chunk: Buffer | string) => {
      entry.logs = (entry.logs + chunk.toString()).slice(-MAX_LOG_CHARS);
      entry.info.logTail = entry.logs.slice(-1200);
    };

    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    const cleanup = () =>
      Promise.resolve(options.cleanup?.()).catch(() => undefined);
    proc.on("exit", (code) => {
      entry.info.status = "exited";
      entry.info.exitCode = code;
      entry.info.endedAt = Date.now();
      void cleanup();
    });
    proc.on("error", () => {
      void cleanup();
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

  /**
   * Monitor a background process until it exits, matches an optional regex pattern
   * in its stdout/stderr, or `timeoutMs` elapses.
   */
  async monitor(
    id: string,
    opts?: { waitForPattern?: string; timeoutMs?: number; tailChars?: number; signal?: AbortSignal },
  ): Promise<
    | {
        info: BackgroundProcessInfo;
        logs: string;
        reason: "exited" | "pattern_matched" | "timeout" | "aborted";
        matchedLine?: string;
        elapsedMs: number;
      }
    | undefined
  > {
    const entry = this.processes.get(id);
    if (!entry) return undefined;
    const started = Date.now();
    const timeoutMs = Math.max(100, Math.min(opts?.timeoutMs ?? 15_000, 120_000));
    const tailChars = opts?.tailChars ?? 4000;
    const regex = opts?.waitForPattern ? new RegExp(opts.waitForPattern, "m") : null;

    const findMatch = (): string | undefined => {
      if (!regex) return undefined;
      const m = entry.logs.match(regex);
      return m ? m[0] : undefined;
    };

    const existing = findMatch();
    if (existing) {
      return {
        info: { ...entry.info },
        logs: entry.logs.slice(-tailChars),
        reason: "pattern_matched",
        matchedLine: existing,
        elapsedMs: 0,
      };
    }
    if (entry.info.status === "exited") {
      return {
        info: { ...entry.info },
        logs: entry.logs.slice(-tailChars),
        reason: "exited",
        elapsedMs: 0,
      };
    }

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (reason: "exited" | "pattern_matched" | "timeout" | "aborted", matchedLine?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        opts?.signal?.removeEventListener("abort", onAbort);
        resolve({
          info: { ...entry.info },
          logs: entry.logs.slice(-tailChars),
          reason,
          matchedLine,
          elapsedMs: Date.now() - started,
        });
      };
      const onAbort = () => finish("aborted");
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      const poll = setInterval(() => {
        const hit = findMatch();
        if (hit) finish("pattern_matched", hit);
        else if (entry.info.status === "exited") finish("exited");
      }, 60);
    });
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
    async execute(args, ctx) {
      const shellPolicy = evaluateShellCommand(args.command, {
        sensitiveShell: ctx.sensitiveShell === true,
      });
      if (shellPolicy.blocked) {
        return {
          content: shellPolicy.reason ?? "Background command access to a sensitive path was blocked.",
          isError: true,
          metadata: {
            code: "FS_SHELL_SENSITIVE_DENIED",
            sensitiveKind: shellPolicy.label,
            retryable: false,
            hint: "Request an explicit per-chat shell-sensitive grant if this access is authorized.",
          },
        };
      }

      const useSandbox = process.env.HARNESS_SANDBOX_COMMANDS === "1";
      const egressPlan = await planShellEgress({
        policy: ctx.egressPolicy,
        enforce: process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT === "1",
        sandboxEnabled: useSandbox,
        command: args.command,
      });
      let sandboxCommand: string | undefined;
      if (useSandbox) {
        try {
          sandboxCommand = buildKernelSandboxCommand(args.command, ctx.workspaceDir, {
            network: sandboxNetworkFor(egressPlan.sandboxNetwork),
          });
        } catch (error) {
          await egressPlan.proxy?.close().catch(() => undefined);
          return { content: error instanceof Error ? error.message : String(error), isError: true };
        }
      }

      const info = manager.start(args.command, ctx.workspaceDir, {
        env: egressPlan.env ?? process.env,
        sandboxCommand,
        egress: { mode: egressPlan.mode, warning: egressPlan.warning },
        cleanup: () => egressPlan.proxy?.close(),
      });
      return {
        content: `Started background job ${info.id}: ${info.command}`,
        metadata: {
          process: info,
          processEgress: egressPlan.mode,
          ...(egressPlan.warning ? { egressWarning: egressPlan.warning } : {}),
        },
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

  const monitorTool: ToolDefinition<{
    id: string;
    waitForPattern?: string;
    timeoutMs?: number;
    tailChars?: number;
  }> = {
    name: "bg_monitor",
    description:
      "Monitor a running background build, test suite, or server until it exits, prints a line matching waitForPattern (regex), or timeoutMs elapses.",
    readOnly: true,
    timeoutMs: 125_000,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Background process ID (e.g. bg_a1b2c3)." },
        waitForPattern: {
          type: "string",
          description: "Optional regex pattern to wait for in stdout/stderr (e.g. 'listening on|tests passed').",
        },
        timeoutMs: { type: "integer", description: "Max milliseconds to wait (default 15000, max 120000)." },
        tailChars: { type: "integer", description: "Max trailing log characters to return (default 4000)." },
      },
      required: ["id"],
    },
    async execute(args, ctx) {
      const res = await manager.monitor(args.id, {
        waitForPattern: args.waitForPattern,
        timeoutMs: args.timeoutMs,
        tailChars: args.tailChars,
        signal: ctx.signal,
      });
      if (!res) return { content: `Background job "${args.id}" not found.`, isError: true };
      const head = `[${res.info.id} | ${res.info.status}${res.info.exitCode !== null ? ` (exit ${res.info.exitCode})` : ""} | ${res.reason} in ${res.elapsedMs}ms${res.matchedLine ? ` | matched: ${res.matchedLine}` : ""}]`;
      return {
        content: `${head}\n${res.logs || "(no output yet)"}`,
        metadata: { process: res.info, reason: res.reason, matchedLine: res.matchedLine, elapsedMs: res.elapsedMs },
      };
    },
  };

  return [
    startTool as ToolDefinition,
    logsTool as ToolDefinition,
    monitorTool as ToolDefinition,
    stopTool as ToolDefinition,
    listTool as ToolDefinition,
  ];
}
