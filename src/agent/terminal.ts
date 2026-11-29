import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export type TerminalListener = (chunk: string) => void;

const MAX_BUFFER_CHARS = 64_000;

/**
 * Persistent interactive shell session rooted in `workspaceDir`.
 * Preserves `cd`, environment variables, and shell state across commands,
 * streams output to subscribers (SSE), and supports Ctrl+C interrupts.
 */
export class InteractiveTerminal {
  private workspaceDir: string;
  private proc?: ChildProcess;
  private buffer = "";
  private readonly listeners = new Set<TerminalListener>();

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
  }

  private emit(chunk: string): void {
    this.buffer = (this.buffer + chunk).slice(-MAX_BUFFER_CHARS);
    for (const fn of this.listeners) fn(chunk);
  }

  ensureStarted(): void {
    if (this.proc && this.proc.exitCode === null) return;

    const shell = "/bin/zsh";
    // `-f` skips rc files for instant startup and clean pipe execution while keeping full stateful `cd` & env
    this.proc = spawn(shell, ["-f"], {
      cwd: this.workspaceDir,
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.HOME ?? ""}/.bun/bin:${process.env.HOME ?? ""}/.local/bin:${process.env.PATH ?? ""}`,
        TERM: "xterm-256color",
        PS1: "",
        PROMPT: "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.emit(`\x1b[90m[terminal started in ${this.workspaceDir}]\x1b[0m\n`);

    const onData = (data: Buffer | string) => {
      this.emit(data.toString());
    };
    this.proc.stdout?.on("data", onData);
    this.proc.stderr?.on("data", onData);
    this.proc.on("exit", (code) => {
      this.emit(`\n\x1b[90m[shell exited with code ${code ?? 0} — type any command to restart]\x1b[0m\n`);
      this.proc = undefined;
    });
  }

  getBuffer(): string {
    return this.buffer;
  }

  clear(): void {
    this.buffer = "";
  }

  subscribe(listener: TerminalListener): () => void {
    this.ensureStarted();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  writeCommand(command: string): void {
    this.ensureStarted();
    const trimmed = command.replace(/\r?\n$/, "");
    this.emit(`\x1b[36m$\x1b[0m ${trimmed}\n`);
    this.proc?.stdin?.write(`${trimmed}\n`);
  }

  interrupt(): void {
    if (this.proc && this.proc.exitCode === null) {
      this.proc.kill("SIGINT");
      this.emit("^C\n");
    }
  }

  switchWorkspace(nextDir: string): void {
    this.workspaceDir = path.resolve(nextDir);
    if (this.proc && this.proc.exitCode === null) {
      this.proc.stdin?.write(`cd ${JSON.stringify(this.workspaceDir)}\n`);
      this.emit(`\x1b[90m[switched cwd -> ${this.workspaceDir}]\x1b[0m\n`);
    }
  }

  close(): void {
    if (this.proc && this.proc.exitCode === null) {
      this.proc.kill("SIGTERM");
    }
    this.proc = undefined;
    this.listeners.clear();
  }
}
