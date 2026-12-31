import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildEgressProxyEnvironment, startProcessEgressProxy } from "./process-egress.ts";
import {
  buildKernelSandboxArgv,
  detectKernelSandboxEngine,
  type KernelSandboxNetwork,
} from "./tools/builtins.ts";

export interface NativeSandboxConfig {
  enabled: boolean;
  /**
   * block: no network. allow: full network.
   * allowlist: only `allowedHosts`, through a filtering proxy (macOS only).
   */
  network?: "block" | "allow" | "allowlist";
  allowedHosts?: string[];
  allowedPorts?: number[];
  /** Linux only: macOS has no per-process memory limit. */
  maxMemoryMB?: number;
  maxCpuSeconds?: number;
  timeoutMs?: number;
}

export interface SandboxProbe {
  engine: "seatbelt" | "bwrap" | "none";
  /** True only after a test process was started and shown to be confined. */
  working: boolean;
  detail: string;
  memoryLimit: boolean;
  hostAllowlist: boolean;
}

export interface SandboxProcessInfo {
  id: string;
  pid: number;
  command: string;
  startedAt: number;
}

export interface SandboxRunResult {
  id: string;
  pid: number;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

const MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Runs commands under the OS sandbox (macOS Seatbelt, Linux Bubblewrap): they can
 * write only to their own folder, cannot read the home folder, get none of the
 * app's environment variables, and have no network unless it is allowed.
 * There is no fallback: without a working engine nothing runs.
 */
export class NativeSandbox {
  private readonly config: NativeSandboxConfig;
  private readonly running = new Map<string, { info: SandboxProcessInfo; child: ChildProcess }>();
  private probing?: Promise<SandboxProbe>;

  constructor(config: NativeSandboxConfig) {
    this.config = config;
  }

  /** Start a test process and check that it really is confined. The answer is remembered. */
  probe(refresh = false): Promise<SandboxProbe> {
    if (!this.probing || refresh) this.probing = this.runProbe();
    return this.probing;
  }

  async isSandboxed(): Promise<boolean> {
    return (await this.probe()).working;
  }

  /** Run one program inside `cwd`. `args` are passed as they are, without a shell. */
  async sandboxProcess(
    command: string,
    args: string[],
    options: { cwd: string; signal?: AbortSignal; stdin?: string },
  ): Promise<SandboxRunResult> {
    const probe = await this.probe();
    if (!probe.working) throw new Error(`Nothing was run: ${probe.detail}`);
    const mode = this.config.network ?? "block";
    const dir = await realpath(options.cwd);
    let env = this.environment(dir);
    let network: KernelSandboxNetwork = { kind: mode === "allow" ? "allow" : "block" };
    let proxy: Awaited<ReturnType<typeof startProcessEgressProxy>> | undefined;
    if (mode === "allowlist") {
      if (!probe.hostAllowlist) {
        throw new Error("Nothing was run: allowing only some hosts works on macOS only. Choose blocked or full network.");
      }
      if (!this.config.allowedHosts?.length) throw new Error("Nothing was run: the list of allowed hosts is empty.");
      proxy = await startProcessEgressProxy({
        policy: {
          mode: "allowlist",
          allowedDomains: this.config.allowedHosts,
          ...(this.config.allowedPorts?.length ? { allowedPorts: this.config.allowedPorts } : {}),
        },
      });
      env = buildEgressProxyEnvironment(proxy.url, env, command) as Record<string, string>;
      network = { kind: "loopback-proxy", port: proxy.port };
    }
    try {
      return await this.launch(command, args, dir, env, network, options);
    } finally {
      await proxy?.close().catch(() => undefined);
    }
  }

  /** Stop a running command and everything it started. */
  unsandboxProcess(id: string): boolean {
    const entry = this.running.get(id);
    if (!entry) return false;
    killTree(entry.child);
    return true;
  }

  getProcessList(): SandboxProcessInfo[] {
    return [...this.running.values()].map((e) => ({ ...e.info }));
  }

  dispose(): void {
    for (const id of this.running.keys()) this.unsandboxProcess(id);
  }

  private environment(dir: string): Record<string, string> {
    // Built from scratch: the app's own environment can hold API keys.
    return {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      LANG: process.env.LANG ?? "en_US.UTF-8",
      TERM: "dumb",
    };
  }

  private argv(command: string, args: string[], dir: string, network: KernelSandboxNetwork): string[] {
    const limits: string[] = [];
    const { maxCpuSeconds, maxMemoryMB } = this.config;
    if (maxCpuSeconds) limits.push(`ulimit -t ${Math.max(1, Math.floor(maxCpuSeconds))} || exit 126`);
    if (maxMemoryMB && process.platform === "linux") {
      limits.push(`ulimit -v ${Math.max(16, Math.floor(maxMemoryMB)) * 1024} || exit 126`);
    }
    return buildKernelSandboxArgv(
      ["/bin/sh", "-c", [...limits, 'exec "$@"'].join("; "), "sandbox", command, ...args],
      dir,
      { network, writeRoots: [dir], hideHome: true, isolateProcesses: true },
    );
  }

  private launch(
    command: string,
    args: string[],
    dir: string,
    env: Record<string, string>,
    network: KernelSandboxNetwork,
    options: { signal?: AbortSignal; stdin?: string },
  ): Promise<SandboxRunResult> {
    options.signal?.throwIfAborted();
    const [program, ...rest] = this.argv(command, args, dir, network);
    const startedAt = Date.now();
    const id = randomUUID().slice(0, 8);
    return new Promise((resolve, reject) => {
      // Its own process group, so that stopping it also stops its children.
      const child = spawn(program!, rest, { cwd: dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const size = { stdout: 0, stderr: 0 };
      let truncated = false;
      let timedOut = false;
      const collect = (name: "stdout" | "stderr") => (chunk: Buffer) => {
        const room = MAX_OUTPUT_BYTES - size[name];
        if (chunk.length > room) truncated = true;
        if (room > 0) out[name].push(chunk.subarray(0, room));
        size[name] += Math.min(chunk.length, Math.max(0, room));
      };
      child.stdout.on("data", collect("stdout"));
      child.stderr.on("data", collect("stderr"));
      child.stdin.on("error", () => undefined); // the command may exit without reading it
      child.stdin.end(options.stdin ?? "");

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const onAbort = (): void => killTree(child);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.running.delete(id);
      };

      if (child.pid) {
        this.running.set(id, {
          child,
          info: { id, pid: child.pid, command: [command, ...args].join(" "), startedAt },
        });
      }
      child.on("error", (error) => {
        cleanup();
        reject(error);
      });
      // A leftover background child would hold the pipes open; end the group with its leader.
      child.on("exit", () => killTree(child));
      child.on("close", (exitCode, signal) => {
        cleanup();
        resolve({
          id,
          pid: child.pid ?? 0,
          exitCode,
          signal,
          stdout: Buffer.concat(out.stdout).toString("utf8"),
          stderr: Buffer.concat(out.stderr).toString("utf8"),
          timedOut,
          truncated,
          durationMs: Date.now() - startedAt,
        });
      });
    });
  }

  private async runProbe(): Promise<SandboxProbe> {
    const engine = detectKernelSandboxEngine();
    const base = { engine, memoryLimit: engine === "bwrap", hostAllowlist: engine === "seatbelt" };
    if (engine === "none") {
      return {
        ...base,
        working: false,
        detail:
          process.platform === "linux"
            ? "Bubblewrap is not installed on this computer."
            : `There is no sandbox engine for ${process.platform}.`,
      };
    }
    let dir: string | undefined;
    try {
      dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "lc4-sandbox-")));
      const outside = path.join(os.homedir(), `.lc4-sandbox-probe-${randomUUID()}`);
      const script = 'echo in > inside && cat inside; if (echo x > "$1") 2>/dev/null; then echo escaped; fi';
      const res = await this.launch("/bin/sh", ["-c", script, "probe", outside], dir, this.environment(dir), {
        kind: "block",
      }, {});
      const { existsSync } = await import("node:fs");
      const leaked = existsSync(outside);
      if (leaked) await rm(outside, { force: true });
      if (res.exitCode === 0 && res.stdout.startsWith("in") && !leaked) {
        return { ...base, working: true, detail: "A test process could write in its own folder and nowhere else." };
      }
      return {
        ...base,
        working: false,
        detail: leaked
          ? "The test process could write outside its folder."
          : `The test process failed: ${(res.stderr || `exit code ${res.exitCode}`).trim().slice(0, 300)}`,
      };
    } catch (error) {
      return { ...base, working: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The whole group has already ended.
  }
}

export function createNativeSandbox(config: NativeSandboxConfig | undefined): NativeSandbox | undefined {
  return config?.enabled ? new NativeSandbox(config) : undefined;
}
