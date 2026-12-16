import { execFile } from "node:child_process";
import type { ToolDefinition, ToolOutput } from "./types.ts";

/**
 * LM Studio `lms` CLI bridge.
 *
 * The native REST client (lmstudio.ts) covers list/load/unload/download, but
 * three load knobs exist only on the CLI — GPU-offload ratio (`--gpu`), a
 * custom instance identifier (`--identifier`), and an idle TTL (`--ttl`) — and
 * only the CLI can bring the server up headless (`lms server start`,
 * `lms daemon up`). This module shells out to `lms` for exactly those gaps.
 *
 * The binary is `lms` on PATH by default (override with LMS_PATH). A `runner`
 * can be injected for tests. `--host` (LMSTUDIO_CLI_HOST) targets a remote
 * instance for the ops that accept it; it is never added to local server/daemon
 * control, which the CLI applies to the machine it runs on.
 */

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CliRunner = (bin: string, args: string[], timeoutMs: number) => Promise<CliResult>;

const defaultRunner: CliRunner = (bin, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const anyErr = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      if (anyErr && anyErr.code === "ENOENT") {
        resolve({ code: 127, stdout: "", stderr: `\`${bin}\` not found on PATH` });
        return;
      }
      const code = typeof anyErr?.code === "number" ? anyErr.code : anyErr ? 1 : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });

export interface LmStudioCliOptions {
  binPath?: string;
  runner?: CliRunner;
  timeoutMs?: number;
  host?: string;
}

export interface LmStudioCliLoadOptions {
  /** GPU offload: "0".."1", "off", or "max". */
  gpu?: string;
  identifier?: string;
  contextLength?: number;
  /** Unload after this many seconds of inactivity. */
  ttl?: number;
}

export interface LmStudioServerStartOptions {
  port?: number;
  cors?: boolean;
  bind?: string;
}

export class LmStudioCli {
  readonly bin: string;
  private readonly run: CliRunner;
  private readonly timeoutMs: number;
  private readonly host?: string;

  constructor(opts: LmStudioCliOptions = {}) {
    this.bin = opts.binPath ?? process.env.LMS_PATH ?? "lms";
    this.run = opts.runner ?? defaultRunner;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.host = opts.host ?? process.env.LMSTUDIO_CLI_HOST ?? undefined;
  }

  private hostArgs(): string[] {
    return this.host ? ["--host", this.host] : [];
  }

  private exec(args: string[], timeoutMs = this.timeoutMs): Promise<CliResult> {
    return this.run(this.bin, args, timeoutMs);
  }

  /** True when the `lms` binary is present (not whether a server is running). */
  async available(): Promise<boolean> {
    const r = await this.exec(["version"], Math.min(this.timeoutMs, 10_000));
    return r.code !== 127;
  }

  load(model: string, opts: LmStudioCliLoadOptions = {}): Promise<CliResult> {
    const args = ["load", model];
    if (opts.contextLength !== undefined) args.push("--context-length", String(opts.contextLength));
    if (opts.gpu) args.push("--gpu", opts.gpu);
    if (opts.identifier) args.push("--identifier", opts.identifier);
    if (opts.ttl !== undefined) args.push("--ttl", String(opts.ttl));
    return this.exec([...args, ...this.hostArgs()]);
  }

  unload(opts: { model?: string; all?: boolean }): Promise<CliResult> {
    const args = ["unload"];
    if (opts.all) args.push("--all");
    else if (opts.model) args.push(opts.model);
    return this.exec([...args, ...this.hostArgs()]);
  }

  ps(): Promise<CliResult> {
    return this.exec(["ps", "--json", ...this.hostArgs()]);
  }

  serverStart(opts: LmStudioServerStartOptions = {}): Promise<CliResult> {
    const args = ["server", "start"];
    if (opts.port !== undefined) args.push("--port", String(opts.port));
    if (opts.cors) args.push("--cors");
    if (opts.bind) args.push("--bind", opts.bind);
    return this.exec(args, Math.min(this.timeoutMs, 30_000));
  }

  serverStop(): Promise<CliResult> {
    return this.exec(["server", "stop"], Math.min(this.timeoutMs, 30_000));
  }

  serverStatus(): Promise<CliResult> {
    return this.exec(["server", "status"], Math.min(this.timeoutMs, 15_000));
  }

  daemonUp(): Promise<CliResult> {
    return this.exec(["daemon", "up", "--json"], Math.min(this.timeoutMs, 60_000));
  }

  daemonStatus(): Promise<CliResult> {
    return this.exec(["daemon", "status", "--json"], Math.min(this.timeoutMs, 15_000));
  }
}

function notInstalled(cli: LmStudioCli): string {
  return (
    `The \`${cli.bin}\` CLI is not available. Install LM Studio (https://lmstudio.ai) — ` +
    `\`lms\` ships with it and needs the app to have run once — or set LMS_PATH to the binary.`
  );
}

function render(result: CliResult): string {
  const out = result.stdout.trim();
  const err = result.stderr.trim();
  if (result.code === 0) return out || "(ok)";
  return `${out}${out && err ? "\n" : ""}${err}`.trim() || `exited with code ${result.code}`;
}

export interface CreateLmStudioCliToolsOptions {
  cli?: LmStudioCli;
}

/** Tools for the CLI-only capabilities: GPU/identifier/TTL load, and headless server control. */
export function createLmStudioCliTools(opts: CreateLmStudioCliToolsOptions = {}): ToolDefinition[] {
  const getCli = () => opts.cli ?? new LmStudioCli();

  const loadTool: ToolDefinition<{
    model: string;
    gpu?: string;
    identifier?: string;
    contextLength?: number;
    ttl?: number;
  }> = {
    name: "lmstudio_load_cli",
    description:
      "Load a model into LM Studio via the `lms` CLI, with options the REST endpoint can't take: gpu offload ('0'..'1', 'off', 'max'), a custom identifier, and an idle ttl (seconds). Use lmstudio_load (REST) when you don't need these.",
    category: "models",
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model key to load, e.g. openai/gpt-oss-20b" },
        gpu: { type: "string", description: "GPU offload: '0'..'1', 'off', or 'max'" },
        identifier: { type: "string", description: "Custom instance identifier to address the loaded model by" },
        contextLength: { type: "integer", description: "Max context length in tokens" },
        ttl: { type: "integer", description: "Auto-unload after this many seconds of inactivity" },
      },
      required: ["model"],
    },
    async execute(args): Promise<ToolOutput> {
      const cli = getCli();
      if (!(await cli.available())) return { content: notInstalled(cli), isError: true };
      const r = await cli.load(args.model, {
        gpu: args.gpu,
        identifier: args.identifier,
        contextLength: args.contextLength,
        ttl: args.ttl,
      });
      return {
        content:
          r.code === 0
            ? `Loaded ${args.model} via lms CLI.\n${render(r)}`
            : `lms load failed (code ${r.code}):\n${render(r)}`,
        isError: r.code !== 0,
        metadata: { code: r.code },
      };
    },
  };

  const unloadTool: ToolDefinition<{ model?: string; all?: boolean }> = {
    name: "lmstudio_unload_cli",
    description:
      "Unload models via the `lms` CLI. Pass a model key/identifier, or all:true to unload every loaded model (which REST cannot do in one call).",
    category: "models",
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model key or identifier to unload" },
        all: { type: "boolean", description: "Unload every loaded model" },
      },
    },
    async execute(args): Promise<ToolOutput> {
      const cli = getCli();
      if (!args.all && !args.model) {
        return { content: "Provide a model key/identifier, or all:true.", isError: true };
      }
      if (!(await cli.available())) return { content: notInstalled(cli), isError: true };
      const r = await cli.unload({ model: args.model, all: args.all });
      return {
        content: r.code === 0 ? `Unloaded ${args.all ? "all models" : args.model}.\n${render(r)}` : render(r),
        isError: r.code !== 0,
        metadata: { code: r.code },
      };
    },
  };

  const serverTool: ToolDefinition<{
    action: "status" | "start" | "stop" | "daemon-up" | "daemon-status";
    port?: number;
    cors?: boolean;
    bind?: string;
  }> = {
    name: "lmstudio_server",
    description:
      "Control the local LM Studio server/daemon headless via the `lms` CLI: status, start (port/cors/bind), stop, daemon-up (headless llmster), daemon-status. Lets the harness bring LM Studio up when its REST API isn't reachable.",
    category: "models",
    dangerous: true,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "start", "stop", "daemon-up", "daemon-status"],
          description: "Which server/daemon action to run",
        },
        port: { type: "integer", description: "Port for 'start' (default: last used)" },
        cors: { type: "boolean", description: "Enable CORS on 'start'" },
        bind: { type: "string", description: "Bind address for 'start', e.g. 0.0.0.0 (default 127.0.0.1)" },
      },
      required: ["action"],
    },
    async execute(args): Promise<ToolOutput> {
      const cli = getCli();
      if (!(await cli.available())) return { content: notInstalled(cli), isError: true };
      let r: CliResult;
      switch (args.action) {
        case "start":
          r = await cli.serverStart({ port: args.port, cors: args.cors, bind: args.bind });
          break;
        case "stop":
          r = await cli.serverStop();
          break;
        case "daemon-up":
          r = await cli.daemonUp();
          break;
        case "daemon-status":
          r = await cli.daemonStatus();
          break;
        case "status":
        default:
          r = await cli.serverStatus();
          break;
      }
      return {
        content: r.code === 0 ? render(r) : `lms ${args.action} failed (code ${r.code}):\n${render(r)}`,
        isError: r.code !== 0,
        metadata: { code: r.code, action: args.action },
      };
    },
  };

  return [loadTool, unloadTool, serverTool] as ToolDefinition[];
}
