import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm, stat, readdir, copyFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export interface WorkspaceJailConfig {
  root: string;
  chatId: string;
  allowedDirs: string[];
  allowedTools: string[];
  readOnly?: boolean;
  sandboxMode?: "strict" | "relaxed" | "none";
  allowedCommands?: string[];
}

export interface WorkspaceJail {
  readonly root: string;
  readonly chatId: string;
  readonly allowedDirs: string[];
  readonly allowedTools: string[];
  readonly readOnly: boolean;
  init(): Promise<void>;
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  list(dir: string): Promise<string[]>;
  execute(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  uploadFile(src: string, dest: string): Promise<void>;
  downloadFile(src: string, dest: string): Promise<void>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  createFile(path: string, content?: string): Promise<void>;
  createDir(path: string): Promise<void>;
  copy(src: string, dest: string): Promise<void>;
  move(src: string, dest: string): Promise<void>;
}

export class ChatWorkspaceJail implements WorkspaceJail {
  private readonly root: string;
  private readonly chatId: string;
  private readonly allowedDirs: string[];
  private readonly allowedTools: string[];
  private readonly readOnly: boolean;
  private readonly sandboxMode: "strict" | "relaxed" | "none";
  private readonly allowedCommands: string[];

  constructor(config: WorkspaceJailConfig) {
    this.root = config.root;
    this.chatId = config.chatId;
    this.allowedDirs = config.allowedDirs;
    this.allowedTools = config.allowedTools;
    this.readOnly = config.readOnly ?? false;
    this.sandboxMode = config.sandboxMode ?? "strict";
    this.allowedCommands = config.allowedCommands ?? ["cat", "ls", "head", "tail", "grep", "wc"];
  }

  async init(): Promise<void> {
    const chatRoot = path.join(this.root, this.chatId);
    await mkdir(chatRoot, { recursive: true });
    for (const dir of this.allowedDirs) {
      const allowed = path.join(chatRoot, dir);
      await mkdir(allowed, { recursive: true });
    }

    // Create sandbox isolation files
    const isolationDir = path.join(chatRoot, ".sandbox");
    await mkdir(isolationDir, { recursive: true });

    // Create allowed commands list
    const allowedFile = path.join(isolationDir, "allowed");
    await writeFile(allowedFile, this.allowedCommands.join("\n"));
  }

  async read(relativePath: string): Promise<string | null> {
    const abs = path.join(this.root, this.chatId, relativePath);
    try {
      return await readFile(abs, "utf-8");
    } catch {
      return null;
    }
  }

  async write(relativePath: string, content: string): Promise<void> {
    if (this.readOnly) {
      throw new Error("Write disabled in read-only mode");
    }
    const abs = path.join(this.root, this.chatId, relativePath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf-8");
  }

  async list(relativePath: string): Promise<string[]> {
    const abs = path.join(this.root, this.chatId, relativePath);
    try {
      const stats = await stat(abs);
      if (!stats.isDirectory()) return [];
      const entries = await readdir(abs);
      return entries;
    } catch {
      return [];
    }
  }

  async execute(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    // Validate command against allowed list
    const baseCommand = command.split(" ")[0];
    if (this.sandboxMode === "strict") {
      if (!this.allowedCommands.includes(baseCommand)) {
        return {
          stdout: "",
          stderr: `Command '${baseCommand}' not in allowed list. Allowed: ${this.allowedCommands.join(", ")}`,
          exitCode: 1,
        };
      }
    }

    // Validate path arguments
    const args = command.split(" ").slice(1);
    for (const arg of args) {
      if (arg.startsWith("-")) continue; // Skip flags
      const absArg = path.join(this.root, this.chatId, arg);
      const stats = await stat(absArg).catch(() => null);
      if (!stats) {
        return {
          stdout: "",
          stderr: `Path '${arg}' not found in workspace jail`,
          exitCode: 1,
        };
      }
    }

    try {
      const result = await execFileAsync(baseCommand, args, {
        cwd: path.join(this.root, this.chatId),
        env: { ...process.env, PATH: process.env.PATH },
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.code ?? 0,
      };
    } catch (err: any) {
      return {
        stdout: "",
        stderr: err.message,
        exitCode: err.code ?? 1,
      };
    }
  }

  async uploadFile(src: string, dest: string): Promise<void> {
    const srcAbs = path.resolve(src);
    const destAbs = path.join(this.root, this.chatId, dest);
    await mkdir(path.dirname(destAbs), { recursive: true });
    await copyFile(srcAbs, destAbs);
  }

  async downloadFile(src: string, dest: string): Promise<void> {
    const srcAbs = path.join(this.root, this.chatId, src);
    const destAbs = path.resolve(dest);
    await copyFile(srcAbs, destAbs);
  }

  async delete(relativePath: string): Promise<void> {
    const abs = path.join(this.root, this.chatId, relativePath);
    await rm(abs, { recursive: true, force: true });
  }

  async exists(relativePath: string): Promise<boolean> {
    const abs = path.join(this.root, this.chatId, relativePath);
    return existsSync(abs);
  }

  async createFile(relativePath: string, content?: string): Promise<void> {
    const abs = path.join(this.root, this.chatId, relativePath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content ?? "", "utf-8");
  }

  async createDir(relativePath: string): Promise<void> {
    const abs = path.join(this.root, this.chatId, relativePath);
    await mkdir(abs, { recursive: true });
  }

  async copy(src: string, dest: string): Promise<void> {
    const srcAbs = path.resolve(src);
    const destAbs = path.join(this.root, this.chatId, dest);
    await mkdir(path.dirname(destAbs), { recursive: true });
    await copyFile(srcAbs, destAbs);
  }

  async move(src: string, dest: string): Promise<void> {
    const srcAbs = path.join(this.root, this.chatId, src);
    const destAbs = path.join(this.root, this.chatId, dest);
    await copyFile(srcAbs, destAbs);
    await rm(srcAbs, { recursive: true, force: true });
  }
}

export function createWorkspaceJail(config: WorkspaceJailConfig): WorkspaceJail {
  return new ChatWorkspaceJail(config);
}
export { sanitizeChatSlug, isSensitivePath, resolveContainedPath } from "./workspace-jail-helpers.ts";
