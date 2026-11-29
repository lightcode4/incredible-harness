import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";

export type TerminalListener = (chunk: string) => void;

const MAX_BUFFER_CHARS = 96_000;

interface BunTerminalHandle {
  write(data: string | Uint8Array): void;
  resize?(cols: number, rows: number): void;
  close?(): void;
}

interface BunSubprocessLike {
  terminal?: BunTerminalHandle;
  kill(signal?: string | number): void;
  exitCode: number | null;
}

/**
 * Real cross-platform interactive terminal session:
 * - On Bun (macOS/Linux): uses native built-in PTY (`Bun.spawn(..., { terminal })`) with full
 *   `zsh`/`bash` line discipline, colors, resize (`cols`/`rows`), tab completion, and Ctrl+C.
 * - On Windows: launches native `powershell.exe`.
 * - On Node.js: falls back cleanly to stateful pipe shell (`zsh -f` / `powershell.exe`).
 */
export class InteractiveTerminal {
  private workspaceDir: string;
  private bunProc?: BunSubprocessLike;
  private nodeProc?: ChildProcess;
  private cols = 90;
  private rows = 26;
  private buffer = "";
  private readonly listeners = new Set<TerminalListener>();
  readonly shellName: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.shellName =
      process.platform === "win32"
        ? "powershell.exe"
        : process.platform === "darwin"
          ? "/bin/zsh"
          : process.env.SHELL || "/bin/bash";
  }

  private emit(chunk: string): void {
    this.buffer = (this.buffer + chunk).slice(-MAX_BUFFER_CHARS);
    for (const fn of this.listeners) fn(chunk);
  }

  private buildEnv(): Record<string, string> {
    const base = Object.fromEntries(
      Object.entries(process.env).filter((kv): kv is [string, string] => kv[1] !== undefined),
    );
    if (process.platform === "win32") return base;
    const home = os.homedir();
    return {
      ...base,
      PATH: `/opt/homebrew/bin:/usr/local/bin:${home}/.bun/bin:${home}/.local/bin:${base.PATH ?? ""}`,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    };
  }

  ensureStarted(): void {
    if (this.bunProc && this.bunProc.exitCode === null) return;
    if (this.nodeProc && this.nodeProc.exitCode === null) return;

    const bunGlobal = (globalThis as unknown as {
      Bun?: {
        spawn: (
          cmd: string[],
          opts: {
            cwd: string;
            env: Record<string, string>;
            terminal: {
              cols: number;
              rows: number;
              data: (_term: unknown, data: Uint8Array) => void;
            };
          },
        ) => BunSubprocessLike;
      };
    }).Bun;

    if (bunGlobal && process.platform !== "win32") {
      try {
        const decoder = new TextDecoder();
        this.bunProc = bunGlobal.spawn([this.shellName, "-f"], {
          cwd: this.workspaceDir,
          env: this.buildEnv(),
          terminal: {
            cols: this.cols,
            rows: this.rows,
            data: (_term, data) => {
              this.emit(decoder.decode(data, { stream: true }));
            },
          },
        });
        return;
      } catch {
        // Fall through to child_process pipe fallback
      }
    }

    const args =
      process.platform === "win32" ? ["-NoLogo", "-NoExit"] : ["-f"];
    this.nodeProc = spawn(this.shellName, args, {
      cwd: this.workspaceDir,
      env: this.buildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.emit(`\x1b[90m[${path.basename(this.shellName)} started in ${this.workspaceDir}]\x1b[0m\r\n`);
    const onData = (d: Buffer | string) => this.emit(d.toString());
    this.nodeProc.stdout?.on("data", onData);
    this.nodeProc.stderr?.on("data", onData);
    this.nodeProc.on("exit", (code) => {
      this.emit(`\r\n\x1b[90m[shell exited (${code ?? 0})]\x1b[0m\r\n`);
      this.nodeProc = undefined;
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

  /** Forward raw keystrokes from xterm.js directly to the PTY/shell. */
  writeRaw(data: string): void {
    this.ensureStarted();
    if (this.bunProc?.terminal) {
      this.bunProc.terminal.write(data);
    } else if (this.nodeProc?.stdin) {
      this.nodeProc.stdin.write(data);
    }
  }

  /** Run a full line command (also used by programmatic callers and tests). */
  writeCommand(command: string): void {
    this.ensureStarted();
    const clean = command.replace(/\r?\n$/, "");
    if (this.bunProc?.terminal) {
      this.bunProc.terminal.write(`${clean}\r`);
    } else {
      this.emit(`\x1b[36m$\x1b[0m ${clean}\r\n`);
      this.nodeProc?.stdin?.write(`${clean}\n`);
    }
  }

  resize(cols: number, rows: number): void {
    this.cols = Math.max(20, Math.min(300, Math.floor(cols)));
    this.rows = Math.max(5, Math.min(120, Math.floor(rows)));
    this.bunProc?.terminal?.resize?.(this.cols, this.rows);
  }

  interrupt(): void {
    if (this.bunProc?.terminal) {
      this.bunProc.terminal.write("\x03");
    } else if (this.nodeProc && this.nodeProc.exitCode === null) {
      this.nodeProc.kill("SIGINT");
      this.emit("^C\r\n");
    }
  }

  switchWorkspace(nextDir: string): void {
    this.workspaceDir = path.resolve(nextDir);
    if (this.bunProc?.terminal) {
      this.bunProc.terminal.write(`cd ${JSON.stringify(this.workspaceDir)}\r`);
    } else if (this.nodeProc && this.nodeProc.exitCode === null) {
      this.nodeProc.stdin?.write(`cd ${JSON.stringify(this.workspaceDir)}\n`);
    }
  }

  close(): void {
    try {
      this.bunProc?.terminal?.close?.();
      this.bunProc?.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.bunProc = undefined;
    if (this.nodeProc && this.nodeProc.exitCode === null) {
      this.nodeProc.kill("SIGTERM");
    }
    this.nodeProc = undefined;
    this.listeners.clear();
  }
}
