import os from "node:os";
import path from "node:path";

export interface SandboxOptions {
  workspaceDir: string;
  allowNetwork?: boolean;
  platform?: NodeJS.Platform;
}

export interface SandboxedCommand {
  command: string;
  args: string[];
  engine: "seatbelt" | "bwrap" | "none";
  profile?: string;
}

/**
 * Build a macOS Seatbelt (sandbox-exec) profile that confines writes to
 * workspaceDir + /tmp, hard-denies sensitive credential directories, and
 * optionally blocks outbound network access.
 */
export function buildMacSeatbeltProfile(opts: SandboxOptions): string {
  const ws = path.resolve(opts.workspaceDir).replace(/"/g, '\\"');
  const home = os.homedir().replace(/"/g, '\\"');
  const netRule = opts.allowNetwork ? "(allow network*)" : "(deny network*)";
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath "${ws}") (subpath "/tmp") (subpath "/private/tmp"))`,
    `(deny file-read* file-write* (subpath "${home}/.ssh") (subpath "${home}/.aws") (subpath "${home}/.gnupg"))`,
    netRule,
  ].join("\n");
}

/**
 * Wrap a command + args in an OS-level sandbox (macOS Seatbelt or Linux Bubblewrap).
 */
export function buildSandboxedCommand(
  command: string,
  args: string[],
  opts: SandboxOptions,
): SandboxedCommand {
  const plat = opts.platform ?? process.platform;
  if (plat === "darwin") {
    const profile = buildMacSeatbeltProfile(opts);
    return {
      command: "sandbox-exec",
      args: ["-p", profile, command, ...args],
      engine: "seatbelt",
      profile,
    };
  }
  if (plat === "linux") {
    const ws = path.resolve(opts.workspaceDir);
    const bwrapArgs = [
      "--ro-bind", "/", "/",
      "--bind", ws, ws,
      "--bind", "/tmp", "/tmp",
      "--dev", "/dev",
      "--proc", "/proc",
    ];
    if (!opts.allowNetwork) bwrapArgs.push("--unshare-net");
    bwrapArgs.push("--", command, ...args);
    return {
      command: "bwrap",
      args: bwrapArgs,
      engine: "bwrap",
    };
  }
  return { command, args, engine: "none" };
}
