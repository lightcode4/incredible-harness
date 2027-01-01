import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { isPathWithin } from "./filesystem-policy.ts";

export interface FileJailConfig {
  baseDir: string;
  maxSizeBytes?: number;
  maxFileCount?: number;
  /** Periodically delete files that were not touched for `maxAgeMs`. Off by default. */
  autoCleanup?: boolean;
  cleanupIntervalMs?: number;
  maxAgeMs?: number;
}

export interface JailEntry {
  /** Path inside the jail, always with forward slashes. */
  path: string;
  type: "file" | "directory" | "link" | "other";
  sizeBytes: number;
  modifiedAt: number;
}

export type FileJailErrorCode = "INVALID_ID" | "OUTSIDE_JAIL" | "NOT_FOUND" | "NOT_A_FILE" | "TOO_LARGE" | "TOO_MANY_FILES";

export class FileJailError extends Error {
  readonly code: FileJailErrorCode;
  constructor(code: FileJailErrorCode, message: string) {
    super(message);
    this.name = "FileJailError";
    this.code = code;
  }
}

export const DEFAULT_JAIL_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_JAIL_MAX_FILES = 1_000;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PREFIX = "file-jail-";

function assertJailId(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    throw new FileJailError("INVALID_ID", "A jail name may only use letters, numbers, - and _ (64 at most).");
  }
  return id;
}

/** Jails that exist under a base folder. */
export async function listFileJails(baseDir: string): Promise<string[]> {
  const entries = await readdir(baseDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && e.name.startsWith(PREFIX))
    .map((e) => e.name.slice(PREFIX.length))
    .sort();
}

/**
 * A folder with size and file-count limits that its methods never reach out of.
 * Links are never followed, so a link planted by a program that ran in the jail
 * cannot be used to read or overwrite files elsewhere.
 */
export class FileJail {
  readonly jailId: string;
  readonly jailPath: string;
  readonly maxSizeBytes: number;
  readonly maxFileCount: number;
  private readonly config: FileJailConfig;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;

  constructor(config: FileJailConfig, jailId: string) {
    this.config = config;
    this.jailId = assertJailId(jailId);
    this.jailPath = path.join(path.resolve(config.baseDir), `${PREFIX}${jailId}`);
    this.maxSizeBytes = config.maxSizeBytes ?? DEFAULT_JAIL_MAX_BYTES;
    this.maxFileCount = config.maxFileCount ?? DEFAULT_JAIL_MAX_FILES;
  }

  async create(): Promise<string> {
    await mkdir(this.jailPath, { recursive: true, mode: 0o700 });
    const info = await lstat(this.jailPath);
    if (!info.isDirectory()) throw new FileJailError("OUTSIDE_JAIL", "The jail folder is a link, not a folder.");
    if (this.config.autoCleanup && !this.timer) {
      this.timer = setInterval(() => {
        void this.cleanup().catch(() => undefined);
      }, Math.max(60_000, this.config.cleanupIntervalMs ?? 3_600_000));
      this.timer.unref?.();
    }
    return this.jailPath;
  }

  /** Stop the cleanup timer; files stay. */
  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Delete the jail and everything in it. */
  destroy(): Promise<void> {
    this.dispose();
    // rm removes links themselves and does not descend through them.
    return this.exclusive(() => rm(this.jailPath, { recursive: true, force: true }));
  }

  /** Whether a path, once links are resolved, is inside this jail. */
  async isWithinJail(target: string): Promise<boolean> {
    const absolute = path.resolve(this.jailPath, target);
    if (!isPathWithin(this.jailPath, absolute)) return false;
    try {
      const root = await realpath(this.jailPath);
      let current = absolute;
      for (;;) {
        try {
          return isPathWithin(root, await realpath(current));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
          // A dangling link has no real path yet, but writing through it would create one outside.
          if (await lstat(current).then((s) => s.isSymbolicLink(), () => false)) return false;
          current = path.dirname(current);
        }
      }
    } catch {
      return false;
    }
  }

  writeFile(relativePath: string, content: string | Uint8Array): Promise<JailEntry> {
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    return this.exclusive(async () => {
      const target = await this.locate(relativePath);
      const existing = await lstat(target).catch(() => null);
      if (existing && !existing.isFile()) {
        throw new FileJailError("NOT_A_FILE", `"${relativePath}" is not a regular file.`);
      }
      const usage = await this.measure();
      if (usage.bytes - (existing?.size ?? 0) + data.byteLength > this.maxSizeBytes) {
        throw new FileJailError("TOO_LARGE", `This would exceed the jail's limit of ${formatBytes(this.maxSizeBytes)}.`);
      }
      if (!existing && usage.files + 1 > this.maxFileCount) {
        throw new FileJailError("TOO_MANY_FILES", `This jail may hold at most ${this.maxFileCount} files.`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      // Write beside the target and rename: a crash never leaves half a file, and
      // rename replaces a link instead of writing through it.
      const temp = path.join(path.dirname(target), `.jail-${randomBytes(8).toString("hex")}.tmp`);
      try {
        const handle = await open(temp, "wx", 0o600);
        try {
          await handle.writeFile(data);
        } finally {
          await handle.close();
        }
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      return this.entry(target);
    });
  }

  async readFile(relativePath: string): Promise<Buffer> {
    const target = await this.locate(relativePath);
    let handle;
    try {
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new FileJailError("NOT_FOUND", `"${relativePath}" does not exist.`);
      if (code === "ELOOP") throw new FileJailError("OUTSIDE_JAIL", `"${relativePath}" is a link and was not followed.`);
      throw error;
    }
    try {
      if (!(await handle.stat()).isFile()) {
        throw new FileJailError("NOT_A_FILE", `"${relativePath}" is not a regular file.`);
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  deleteFile(relativePath: string): Promise<void> {
    return this.exclusive(async () => {
      const target = await this.locate(relativePath);
      if (!(await lstat(target).catch(() => null))) {
        throw new FileJailError("NOT_FOUND", `"${relativePath}" does not exist.`);
      }
      await rm(target, { recursive: true });
    });
  }

  /** Everything in the jail, folders included. */
  async listFiles(): Promise<JailEntry[]> {
    const out: JailEntry[] = [];
    await this.walk(this.jailPath, async (absolute) => {
      const entry = await this.entry(absolute).catch(() => null);
      if (entry) out.push(entry);
    });
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async getUsedBytes(): Promise<number> {
    return (await this.measure()).bytes;
  }

  async getUsedFiles(): Promise<number> {
    return (await this.measure()).files;
  }

  /** Delete files not modified for `maxAgeMs`. Returns how many were removed. */
  cleanup(now = Date.now()): Promise<number> {
    const limit = now - (this.config.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    return this.exclusive(async () => {
      let removed = 0;
      for (const entry of (await this.listFiles()).reverse()) {
        const absolute = path.join(this.jailPath, entry.path);
        if (entry.type === "directory") await rmdir(absolute).catch(() => undefined); // only when empty
        else if (entry.modifiedAt < limit) {
          await rm(absolute, { force: true });
          removed += 1;
        }
      }
      return removed;
    });
  }

  private async locate(relativePath: string): Promise<string> {
    const raw = String(relativePath ?? "");
    const target = path.resolve(this.jailPath, raw);
    if (
      !raw.trim() ||
      raw.includes("\0") ||
      path.isAbsolute(raw) ||
      target === this.jailPath ||
      !isPathWithin(this.jailPath, target) ||
      // The parent must be real; the last part itself is checked by each operation.
      !(await this.isWithinJail(path.dirname(target)))
    ) {
      throw new FileJailError("OUTSIDE_JAIL", `"${raw}" is not a path inside the jail.`);
    }
    return target;
  }

  private async entry(absolute: string): Promise<JailEntry> {
    const info = await lstat(absolute);
    return {
      path: path.relative(this.jailPath, absolute).split(path.sep).join("/"),
      type: info.isFile() ? "file" : info.isDirectory() ? "directory" : info.isSymbolicLink() ? "link" : "other",
      sizeBytes: info.isFile() ? info.size : 0,
      modifiedAt: info.mtimeMs,
    };
  }

  private async measure(): Promise<{ bytes: number; files: number }> {
    let bytes = 0;
    let files = 0;
    await this.walk(this.jailPath, async (absolute) => {
      const info = await lstat(absolute).catch(() => null);
      if (!info || info.isDirectory()) return;
      files += 1;
      bytes += info.size;
    });
    return { bytes, files };
  }

  private async walk(dir: string, visit: (absolute: string) => Promise<void>): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      await visit(absolute);
      // isDirectory() is false for a link to a directory, so links are never entered.
      if (entry.isDirectory()) await this.walk(absolute, visit);
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MB` : `${Math.round(n / 1024)} KB`;
}

export function createFileJail(config: Partial<FileJailConfig> | undefined, jailId: string): FileJail | undefined {
  return config?.baseDir ? new FileJail({ ...config, baseDir: config.baseDir }, jailId) : undefined;
}
