import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export interface SshTargetConfig {
  id: string;
  label: string;
  host: string;
  user?: string;
  port?: number;
  remotePath?: string;
  identityFile?: string;
  lastConnectedAt?: number;
}

export interface SshExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  target: string;
}

const SSH_TARGETS_FILE = path.join(os.homedir(), ".lightcode4-ssh-targets.json");
const SSH_CONTROL_DIR = path.join(os.tmpdir(), "lc4-ssh-mux");

function sanitizeTargetId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "remote";
}

function buildSshDestination(t: Pick<SshTargetConfig, "host" | "user">): string {
  return t.user ? `${t.user}@${t.host}` : t.host;
}

/** Validate host/user strings to prevent option injection (e.g. leading `-`). */
export function validateSshTarget(t: Partial<SshTargetConfig>): string | null {
  const host = String(t.host || "").trim();
  if (!host || host.startsWith("-") || /[\s;&|`$<>]/.test(host)) {
    return "Invalid SSH host (must be a hostname or IP without whitespace or leading '-').";
  }
  if (t.user && (t.user.startsWith("-") || /[\s;&|`$<>@]/.test(t.user))) {
    return "Invalid SSH username.";
  }
  if (t.port !== undefined && (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)) {
    return "Invalid SSH port (must be 1..65535).";
  }
  return null;
}

export function buildSshBaseArgs(target: SshTargetConfig, controlPath?: string): string[] {
  const args = [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ServerAliveInterval=30",
  ];
  if (controlPath) {
    args.push("-o", "ControlMaster=auto", "-o", "ControlPersist=120", "-o", `ControlPath=${controlPath}`);
  }
  if (target.port && target.port !== 22) {
    args.push("-p", String(target.port));
  }
  if (target.identityFile) {
    args.push("-i", target.identityFile);
  }
  return args;
}

export class SshSessionManager {
  private readonly storeFile: string;

  constructor(storeFile: string = SSH_TARGETS_FILE) {
    this.storeFile = storeFile;
  }

  async listTargets(): Promise<SshTargetConfig[]> {
    try {
      const raw = await readFile(this.storeFile, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as SshTargetConfig[]) : [];
    } catch {
      return [];
    }
  }

  async saveTarget(input: Omit<SshTargetConfig, "id"> & { id?: string }): Promise<SshTargetConfig> {
    const err = validateSshTarget(input);
    if (err) throw new Error(err);
    const id = sanitizeTargetId(input.id || `${input.user ? `${input.user}-` : ""}${input.host}`);
    const list = await this.listTargets();
    const entry: SshTargetConfig = {
      id,
      label: input.label?.trim() || buildSshDestination(input),
      host: input.host.trim(),
      user: input.user?.trim() || undefined,
      port: input.port ?? 22,
      remotePath: input.remotePath?.trim() || "~",
      identityFile: input.identityFile?.trim() || undefined,
      lastConnectedAt: input.lastConnectedAt ?? Date.now(),
    };
    const next = [entry, ...list.filter((t) => t.id !== id)];
    await mkdir(path.dirname(this.storeFile), { recursive: true });
    await writeFile(this.storeFile, JSON.stringify(next, null, 2), "utf8");
    return entry;
  }

  async removeTarget(id: string): Promise<boolean> {
    const list = await this.listTargets();
    const next = list.filter((t) => t.id !== id);
    if (next.length === list.length) return false;
    await writeFile(this.storeFile, JSON.stringify(next, null, 2), "utf8");
    return true;
  }

  async getTarget(idOrHost: string): Promise<SshTargetConfig | null> {
    const list = await this.listTargets();
    return list.find((t) => t.id === idOrHost || buildSshDestination(t) === idOrHost || t.host === idOrHost) ?? null;
  }

  async exec(
    target: SshTargetConfig,
    command: string,
    opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SshExecResult> {
    const err = validateSshTarget(target);
    if (err) return { ok: false, code: 1, stdout: "", stderr: err, target: target.host };

    await mkdir(SSH_CONTROL_DIR, { recursive: true }).catch(() => {});
    const controlPath = path.join(SSH_CONTROL_DIR, `${sanitizeTargetId(target.id)}.sock`);
    const dest = buildSshDestination(target);
    const remoteDir = opts?.cwd || target.remotePath;
    const wrappedCmd = remoteDir
      ? `cd ${JSON.stringify(remoteDir)} && ${command}`
      : command;
    const args = [...buildSshBaseArgs(target, controlPath), "--", dest, wrappedCmd];
    const timeout = Math.min(opts?.timeoutMs ?? 30_000, 120_000);

    return new Promise((resolve) => {
      execFile("ssh", args, { timeout, maxBuffer: 4 * 1024 * 1024, signal: opts?.signal }, (error, stdout, stderr) => {
        const code = error && typeof (error as NodeJS.ErrnoException).code === "number"
          ? Number((error as NodeJS.ErrnoException).code)
          : error ? 1 : 0;
        resolve({
          ok: !error,
          code,
          stdout: String(stdout || ""),
          stderr: String(stderr || (error ? error.message : "")),
          target: dest,
        });
      });
    });
  }

  async testConnection(target: SshTargetConfig): Promise<{ ok: boolean; info: string; error?: string }> {
    const res = await this.exec(target, "uname -a && pwd", { timeoutMs: 12_000 });
    if (!res.ok) return { ok: false, info: "", error: res.stderr.trim() || `SSH exit ${res.code}` };
    return { ok: true, info: res.stdout.trim() };
  }

  async readRemoteFile(target: SshTargetConfig, remoteFilePath: string, maxBytes = 128_000): Promise<SshExecResult> {
    const cmd = `head -c ${Math.max(1024, Math.min(maxBytes, 512_000))} -- ${JSON.stringify(remoteFilePath)}`;
    return this.exec(target, cmd, { timeoutMs: 20_000 });
  }

  async writeRemoteFile(target: SshTargetConfig, remoteFilePath: string, content: string): Promise<SshExecResult> {
    const b64 = Buffer.from(content, "utf8").toString("base64");
    const cmd = `mkdir -p "$(dirname -- ${JSON.stringify(remoteFilePath)})" && printf %s ${JSON.stringify(b64)} | base64 -d > ${JSON.stringify(remoteFilePath)}`;
    return this.exec(target, cmd, { timeoutMs: 25_000 });
  }
}

export function createSshTools(manager: SshSessionManager = new SshSessionManager()): ToolDefinition[] {
  const sshConnectTool: ToolDefinition<{
    host: string;
    user?: string;
    port?: number;
    remotePath?: string;
    identityFile?: string;
    label?: string;
  }> = {
    name: "ssh_connect",
    category: "remote",
    description:
      "Save and verify a persistent SSH remote session target (uses SSH ControlMaster multiplexing) for running commands and editing files on remote Linux/macOS/GPU servers.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        host: { type: "string", description: "Remote hostname or IP address." },
        user: { type: "string", description: "Optional SSH username." },
        port: { type: "integer", description: "SSH port (default 22)." },
        remotePath: { type: "string", description: "Default remote working directory (default '~')." },
        identityFile: { type: "string", description: "Optional path to SSH private key file." },
        label: { type: "string", description: "Friendly label for this remote machine." },
      },
      required: ["host"],
    },
    async execute(args) {
      const target = await manager.saveTarget({
        host: args.host,
        user: args.user,
        port: args.port,
        remotePath: args.remotePath,
        identityFile: args.identityFile,
        label: args.label || args.host,
      });
      const probe = await manager.testConnection(target);
      if (!probe.ok) {
        return {
          content: `Saved SSH target "${target.id}", but connection test failed: ${probe.error}`,
          isError: true,
          metadata: { target },
        };
      }
      return {
        content: `Connected to SSH target "${target.id}" (${buildSshDestination(target)}:${target.port})\n${probe.info}`,
        metadata: { target },
      };
    },
  };

  const sshExecTool: ToolDefinition<{ target: string; command: string; cwd?: string; timeoutMs?: number }> = {
    name: "ssh_exec",
    category: "remote",
    description: "Run a shell command on a connected SSH remote host.",
    dangerous: true,
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Saved SSH target id or user@host." },
        command: { type: "string", description: "Shell command to execute remotely." },
        cwd: { type: "string", description: "Optional remote working directory override." },
        timeoutMs: { type: "integer", description: "Command timeout in ms (default 30000)." },
      },
      required: ["target", "command"],
    },
    async execute(args, ctx) {
      const t = await manager.getTarget(args.target);
      if (!t) return { content: `Unknown SSH target "${args.target}". Connect first with ssh_connect.`, isError: true };
      const res = await manager.exec(t, args.command, { cwd: args.cwd, timeoutMs: args.timeoutMs, signal: ctx.signal });
      const combined = [res.stdout.trimEnd(), res.stderr ? `STDERR:\n${res.stderr.trimEnd()}` : ""].filter(Boolean).join("\n");
      return {
        content: res.ok ? combined || "(no output)" : `SSH exit ${res.code}\n${combined}`,
        isError: !res.ok,
      };
    },
  };

  const sshReadFileTool: ToolDefinition<{ target: string; path: string }> = {
    name: "ssh_read_file",
    category: "remote",
    description: "Read a text/code file from a connected SSH remote host.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Saved SSH target id or user@host." },
        path: { type: "string", description: "Remote file path (absolute or relative to remotePath)." },
      },
      required: ["target", "path"],
    },
    async execute(args) {
      const t = await manager.getTarget(args.target);
      if (!t) return { content: `Unknown SSH target "${args.target}". Connect first with ssh_connect.`, isError: true };
      const res = await manager.readRemoteFile(t, args.path);
      return {
        content: res.ok ? res.stdout : `Failed to read remote file "${args.path}": ${res.stderr}`,
        isError: !res.ok,
      };
    },
  };

  const sshWriteFileTool: ToolDefinition<{ target: string; path: string; content: string }> = {
    name: "ssh_write_file",
    category: "remote",
    description: "Write UTF-8 content to a file on a connected SSH remote host.",
    dangerous: true,
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Saved SSH target id or user@host." },
        path: { type: "string", description: "Remote file path." },
        content: { type: "string", description: "UTF-8 file contents." },
      },
      required: ["target", "path", "content"],
    },
    async execute(args) {
      const t = await manager.getTarget(args.target);
      if (!t) return { content: `Unknown SSH target "${args.target}". Connect first with ssh_connect.`, isError: true };
      const res = await manager.writeRemoteFile(t, args.path, args.content);
      return {
        content: res.ok ? `Wrote ${Buffer.byteLength(args.content, "utf8")} bytes to ${t.host}:${args.path}` : `Failed to write remote file: ${res.stderr}`,
        isError: !res.ok,
      };
    },
  };

  return [
    sshConnectTool as ToolDefinition,
    sshExecTool as ToolDefinition,
    sshReadFileTool as ToolDefinition,
    sshWriteFileTool as ToolDefinition,
  ];
}
