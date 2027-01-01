import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export type FilesystemAccessMode = "read" | "write" | "read-write";
export type SensitiveGrantKind = "files" | "shell";
export type FilesystemPolicyErrorCode =
  | "FS_PATH_EMPTY"
  | "FS_PATH_ESCAPE"
  | "FS_PATH_NOT_GRANTED"
  | "FS_SENSITIVE_HARD_DENIED"
  | "FS_SENSITIVE_GRANT_REQUIRED"
  | "FS_SHELL_SENSITIVE_DENIED"
  | "FS_GRANT_EXPIRED"
  | "FS_GRANT_REVOKED"
  | "FS_GRANT_NOT_FOUND"
  | "FS_GRANT_STORE_CORRUPT"
  | "FS_GRANT_INVALID_REQUEST";

export class FilesystemPolicyError extends Error {
  readonly code: FilesystemPolicyErrorCode;
  readonly path?: string;

  constructor(
    code: FilesystemPolicyErrorCode,
    message: string,
    targetPath?: string,
  ) {
    super(message);
    this.name = "FilesystemPolicyError";
    this.code = code;
    this.path = targetPath;
  }
}

export interface FilesystemGrant {
  id: string;
  sessionId: string;
  roots: string[];
  mode: FilesystemAccessMode;
  sensitiveAccess: SensitiveGrantKind[];
  reason?: string;
  approvedBy?: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface IssueFilesystemGrantInput {
  sessionId: string;
  roots: string[];
  mode?: FilesystemAccessMode;
  sensitiveAccess?: SensitiveGrantKind[];
  reason?: string;
  approvedBy?: string;
  expiresInMs?: number;
  now?: number;
}

export interface ResolveToolPathOptions {
  workspaceDir: string;
  targetPath: string;
  allowedDirs?: string[];
  mode?: "read" | "write" | "delete";
  sensitiveFiles?: boolean;
  now?: number;
}

export interface ResolvedToolPath {
  absPath: string;
  realPath: string;
  root: string;
  sensitiveClass: "hard-deny" | "restricted" | null;
}

const HARD_DENIED_DIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  "library/keychains",
  "appdata/local/google/chrome/user data",
  "appdata/roaming/mozilla/firefox/profiles",
];

const HARD_DENIED_FILE_SUFFIXES = [
  "/.git/config",
  "/.git-credentials",
  "/.netrc",
  "/.bashrc",
  "/.bash_profile",
  "/.bash_login",
  "/.profile",
  "/.zshrc",
  "/.zprofile",
  "/.zlogin",
  "/.config/fish/config.fish",
];

const RESTRICTED_FILE_PATTERNS: Array<{ label: string; test: (normalized: string) => boolean }> = [
  {
    label: "environment secrets",
    test: (p) => /(?:^|\/)\.env(?:\.[^/]+)?$/.test(p),
  },
  {
    label: "npm tokens",
    test: (p) => /(?:^|\/)\.npmrc$/.test(p),
  },
  {
    label: "Python package credentials",
    test: (p) => /(?:^|\/)\.pypirc$/.test(p),
  },
  {
    label: "Git configuration",
    test: (p) => /(?:^|\/)\.gitconfig$/.test(p),
  },
  {
    label: "private key material",
    test: (p) =>
      /\.(?:pem|key|p12|pfx|ppk|ovpn)$/i.test(p) ||
      /\/id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/.test(p),
  },
  {
    label: "certificate material",
    test: (p) => /\.(?:crt|cer|der|jks|keystore)$/i.test(p),
  },
];

const SHELL_SECRET_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: "SSH, cloud, or Kubernetes credentials",
    pattern:
      /(?:^|[\s"'=;&|(])~\/(?:\.ssh|\.aws|\.gnupg|\.kube)\b|\$(?:HOME|home)\/(?:\.ssh|\.aws|\.gnupg|\.kube)\b|\$\{?(?:HOME|home)\}?\/(?:\.ssh|\.aws|\.gnupg|\.kube)\b|\/(?:users|home)\/[^/\s"'$]+\/(?:\.ssh|\.aws|\.gnupg|\.kube)\b/i,
  },
  {
    label: "Git, npm, Python, or netrc credentials",
    pattern:
      /(?:^|\/)\.git-credentials\b|(?:^|\/)\.netrc\b|(?:^|\/)\.npmrc\b|(?:^|\/)\.pypirc\b|\/\.git\/config\b/i,
  },
  {
    label: "shell startup files",
    pattern:
      /(?:^|[\s"'=;&|(])~?\/?(?:\.bashrc|\.bash_profile|\.bash_login|\.profile|\.zshrc|\.zprofile|\.zlogin)\b|\/\.config\/fish\/config\.fish\b/i,
  },
  {
    label: "environment files and private keys",
    pattern:
      /(?:^|[\s"'=;&|(])\.env(?:\.[^\s"'/]+)?\b|\.(?:pem|key|p12|pfx|ppk)\b|\/id_(?:rsa|dsa|ecdsa|ed25519)\b/i,
  },
];

/** Normalize Windows and POSIX separators, lowercase for case-insensitive matching. */
export function normalizePathForMatch(value: string): string {
  return value.replace(/\\/g, "/").toLowerCase();
}

/**
 * Return the access class for a normalized path.
 *
 * - `hard-deny`: credential, browser, shell-startup, or keychain locations that
 *   cannot be opened by an agent file/shell tool even with a normal workspace grant.
 * - `restricted`: secret-bearing project files that require an explicit per-chat
 *   `files` sensitive-access grant.
 * - `null`: ordinary workspace file.
 */
export function classifySensitivePath(absPath: string): "hard-deny" | "restricted" | null {
  const normalized = normalizePathForMatch(path.resolve(absPath));
  const withTrailingSlash = `${normalized}/`;

  for (const dir of HARD_DENIED_DIRS) {
    const segment = `/${dir}/`;
    if (withTrailingSlash.includes(segment)) return "hard-deny";
  }
  for (const suffix of HARD_DENIED_FILE_SUFFIXES) {
    if (normalized.endsWith(suffix)) return "hard-deny";
  }
  for (const rule of RESTRICTED_FILE_PATTERNS) {
    if (rule.test(normalized)) return "restricted";
  }
  return null;
}

/** Backwards-compatible name for the previous narrow credential detector. */
export function isSensitivePath(absPath: string): boolean {
  return classifySensitivePath(absPath) === "hard-deny";
}

export function isPathWithin(parent: string, child: string): boolean {
  const parentResolved = path.resolve(parent);
  const childResolved = path.resolve(child);
  const relative = path.relative(parentResolved, childResolved);
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  const segments = relative.split(path.sep);
  return segments[0] !== ".." && !relative.startsWith(`..${path.sep}`);
}

export function expandHomePath(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

async function realExistingAncestor(target: string): Promise<string> {
  let current = path.resolve(target);
  for (;;) {
    try {
      return await realpathSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Resolve and authorize a file-tool path.
 *
 * The lexical check blocks `..` and duplicate drive prefixes. The realpath
 * ancestor check catches symlink escapes for both existing files and files
 * whose parent directories are symlinked.
 */
export async function resolveToolPath(
  options: ResolveToolPathOptions,
): Promise<ResolvedToolPath> {
  const raw = String(options.targetPath ?? "").trim();
  if (!raw) {
    throw new FilesystemPolicyError("FS_PATH_EMPTY", "Empty path.");
  }
  if (/^[a-zA-Z]:[a-zA-Z]:/.test(raw)) {
    throw new FilesystemPolicyError(
      "FS_PATH_ESCAPE",
      "Malformed duplicate Windows drive prefix.",
      raw,
    );
  }

  const root = path.resolve(options.workspaceDir);
  const expanded = expandHomePath(raw);
  const absPath = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(root, expanded);

  const roots = [root, ...(options.allowedDirs ?? []).map((d) => path.resolve(d))];
  // macOS /tmp and some Linux temp layouts are symlinks. Canonicalize granted
  // roots as well as the target so a grant for /var/.../tmp also covers /private/.../tmp.
  const canonicalRoots = await Promise.all(roots.map((candidate) => realExistingAncestor(candidate)));
  const realCandidate = await realExistingAncestor(absPath);
  const lexicalRoot = roots.find((candidate) => isPathWithin(candidate, absPath));
  // A path that misses the lexical check can still be legitimately inside: on
  // macOS `/var/x` canonicalizes to `/private/var/x`, so a caller holding the
  // canonical form (an @mention block, a tool result, a resolved symlink) was
  // rejected even though it pointed at a granted root. Accept it when either the
  // lexical or the canonical comparison says it is inside.
  if (!lexicalRoot && !canonicalRoots.some((candidate) => isPathWithin(candidate, realCandidate))) {
    throw new FilesystemPolicyError(
      "FS_PATH_ESCAPE",
      `Path escapes the granted workspace roots: ${raw}`,
      absPath,
    );
  }

  const sensitiveClass = classifySensitivePath(absPath);
  if (sensitiveClass === "hard-deny") {
    throw new FilesystemPolicyError(
      "FS_SENSITIVE_HARD_DENIED",
      `Access to a credential, shell-startup, browser-profile, or keychain path is denied: ${raw}`,
      absPath,
    );
  }
  if (sensitiveClass === "restricted" && !options.sensitiveFiles) {
    throw new FilesystemPolicyError(
      "FS_SENSITIVE_GRANT_REQUIRED",
      `This path may contain secrets and requires an explicit per-chat file-access grant: ${raw}`,
      absPath,
    );
  }

  const realPath = await realExistingAncestor(absPath);
  if (!canonicalRoots.some((candidate) => isPathWithin(candidate, realPath))) {
    throw new FilesystemPolicyError(
      "FS_PATH_ESCAPE",
      `Path resolves through a symlink outside the granted workspace roots: ${raw}`,
      absPath,
    );
  }

  const realSensitiveClass = classifySensitivePath(realPath);
  if (realSensitiveClass === "hard-deny") {
    throw new FilesystemPolicyError(
      "FS_SENSITIVE_HARD_DENIED",
      `Symlink target is a hard-denied sensitive path: ${raw}`,
      realPath,
    );
  }
  if (realSensitiveClass === "restricted" && !options.sensitiveFiles) {
    throw new FilesystemPolicyError(
      "FS_SENSITIVE_GRANT_REQUIRED",
      `Symlink target requires an explicit sensitive-file grant: ${raw}`,
      realPath,
    );
  }

  return { absPath, realPath, root: lexicalRoot, sensitiveClass };
}

export interface ShellSensitiveMatch {
  blocked: boolean;
  reason?: string;
  label?: string;
}

/**
 * Best-effort static command scan for obvious credential/startup access.
 * Shell redirection and variable expansion can obfuscate paths; this is a
 * defense-in-depth control and does not replace OS sandboxing or approval.
 */
export function evaluateShellCommand(
  command: string,
  options: { sensitiveShell?: boolean } = {},
): ShellSensitiveMatch {
  if (options.sensitiveShell) return { blocked: false };
  const normalized = normalizePathForMatch(command);
  for (const rule of SHELL_SECRET_PATTERNS) {
    if (rule.pattern.test(normalized)) {
      return {
        blocked: true,
        label: rule.label,
        reason:
          `Shell command appears to access ${rule.label}. ` +
          "An explicit per-chat shell-sensitive grant and human approval are required.",
      };
    }
  }
  return { blocked: false };
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Session-scoped filesystem grants. A grant may cover one or more connected
 * roots, a read/write mode, sensitive file/shell access, and an expiry.
 */
export function defaultChatFilesystemGrantPath(workspaceDir: string): string {
  return path.join(
    path.resolve(workspaceDir),
    ".harness",
    "chat-filesystem-grants.json",
  );
}

const SHARED_STORE_CACHE = new Map<string, ChatFilesystemPolicyStore>();

/**
 * Processes share one store per resolved grant file. This keeps HTTP mutations
 * visible to long-lived harness instances and avoids whole-file write races
 * between requests for the same workspace.
 */
export function getChatFilesystemPolicyStore(
  workspaceDir: string,
  filePath?: string,
): ChatFilesystemPolicyStore {
  const resolvedPath = filePath
    ? path.resolve(filePath)
    : defaultChatFilesystemGrantPath(workspaceDir);
  const existing = SHARED_STORE_CACHE.get(resolvedPath);
  if (existing) return existing;
  const store = new ChatFilesystemPolicyStore(workspaceDir, resolvedPath);
  SHARED_STORE_CACHE.set(resolvedPath, store);
  return store;
}

export function clearChatFilesystemPolicyStoreCache(): void {
  SHARED_STORE_CACHE.clear();
}

export class ChatFilesystemPolicyStore {
  private readonly filePath: string;
  private grants = new Map<string, FilesystemGrant>();
  private fileSignature = "";

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath = filePath
      ? path.resolve(filePath)
      : defaultChatFilesystemGrantPath(workspaceDir);
    this.load();
    this.refreshSignature();
  }

  issue(input: IssueFilesystemGrantInput): FilesystemGrant {
    this.reloadIfChanged();
    const sessionId = input.sessionId?.trim();
    if (!sessionId) throw new Error("sessionId is required");
    const roots = (input.roots ?? [])
      .map((root) => expandHomePath(root))
      .map((root) => path.resolve(root))
      .filter((root, index, all) => root && all.indexOf(root) === index);
    if (roots.length === 0) throw new Error("At least one absolute grant root is required");

    const now = input.now ?? Date.now();
    const ttl = clampInteger(input.expiresInMs, 1_000, 30 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000);
    const mode: FilesystemAccessMode = input.mode ?? "read-write";
    const sensitiveAccess = [...new Set(input.sensitiveAccess ?? [])].filter(
      (kind): kind is SensitiveGrantKind => kind === "files" || kind === "shell",
    );
    const grant: FilesystemGrant = {
      id: `fsr_${randomBytes(12).toString("hex")}`,
      sessionId,
      roots,
      mode,
      sensitiveAccess,
      reason: input.reason?.trim() || undefined,
      approvedBy: input.approvedBy?.trim() || undefined,
      createdAt: now,
      expiresAt: now + ttl,
    };
    this.grants.set(grant.id, grant);
    this.persist();
    return { ...grant };
  }

  revoke(id: string, now = Date.now()): FilesystemGrant {
    this.reloadIfChanged();
    const grant = this.grants.get(id);
    if (!grant) {
      throw new FilesystemPolicyError(
        "FS_GRANT_NOT_FOUND",
        `Unknown filesystem grant ${id}.`,
        id,
      );
    }
    grant.revokedAt = now;
    this.persist();
    return { ...grant };
  }

  list(sessionId?: string, now = Date.now()): FilesystemGrant[] {
    this.reloadIfChanged();
    this.prune(now);
    return [...this.grants.values()]
      .filter((grant) => !sessionId || grant.sessionId === sessionId)
      .map((grant) => ({ ...grant, roots: [...grant.roots], sensitiveAccess: [...grant.sensitiveAccess] }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  rootsFor(
    sessionId: string,
    mode: "read" | "write" = "read",
    now = Date.now(),
  ): string[] {
    return this.activeGrantsForMode(sessionId, mode, now).flatMap((grant) => grant.roots);
  }

  grantIdsFor(
    sessionId: string,
    mode: "read" | "write" = "read",
    now = Date.now(),
  ): string[] {
    return this.activeGrantsForMode(sessionId, mode, now).map((grant) => grant.id);
  }

  sensitiveKindsFor(sessionId: string, now = Date.now()): SensitiveGrantKind[] {
    return [
      ...new Set(
        this.active(sessionId, now).flatMap((grant) => grant.sensitiveAccess),
      ),
    ].sort();
  }

  isGrantActive(grantId: string, sessionId: string, now = Date.now()): boolean {
    this.reloadIfChanged();
    const grant = this.grants.get(grantId);
    return Boolean(
      grant &&
        grant.sessionId === sessionId &&
        !grant.revokedAt &&
        (grant.expiresAt ?? 0) > now,
    );
  }

  hasSensitiveAccess(
    sessionId: string,
    kind: SensitiveGrantKind,
    now = Date.now(),
  ): boolean {
    return this.sensitiveKindsFor(sessionId, now).includes(kind);
  }

  private activeGrantsForMode(
    sessionId: string,
    mode: "read" | "write",
    now: number,
  ): FilesystemGrant[] {
    return this.active(sessionId, now).filter(
      (grant) => grant.mode === "read-write" || grant.mode === mode,
    );
  }

  private active(sessionId: string, now: number): FilesystemGrant[] {
    this.reloadIfChanged();
    return [...this.grants.values()].filter(
      (grant) =>
        grant.sessionId === sessionId &&
        !grant.revokedAt &&
        (!grant.expiresAt || grant.expiresAt > now),
    );
  }

  private prune(now: number): void {
    let changed = false;
    for (const [id, grant] of this.grants) {
      if (grant.expiresAt && grant.expiresAt <= now && !grant.revokedAt) {
        grant.revokedAt = grant.expiresAt;
        changed = true;
      }
      if (grant.revokedAt && now - grant.revokedAt > 30 * 24 * 60 * 60 * 1000) {
        this.grants.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private refreshSignature(): void {
    try {
      const stats = statSync(this.filePath);
      this.fileSignature = `${stats.mtimeMs}:${stats.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.fileSignature = "";
        return;
      }
      throw error;
    }
  }

  private reloadIfChanged(): void {
    let signature = "";
    try {
      const stats = statSync(this.filePath);
      signature = `${stats.mtimeMs}:${stats.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (signature === this.fileSignature) return;
    this.load();
    this.fileSignature = signature;
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.grants = new Map();
        return;
      }
      throw new FilesystemPolicyError(
        "FS_GRANT_STORE_CORRUPT",
        `Cannot read filesystem grant store ${this.filePath}.`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new FilesystemPolicyError(
        "FS_GRANT_STORE_CORRUPT",
        `Filesystem grant store ${this.filePath} is not valid JSON.`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new FilesystemPolicyError(
        "FS_GRANT_STORE_CORRUPT",
        `Filesystem grant store ${this.filePath} must contain an array.`,
      );
    }

    const loaded = new Map<string, FilesystemGrant>();
    for (const item of parsed) {
      const grant = item as Partial<FilesystemGrant>;
      if (
        typeof grant.id !== "string" ||
        typeof grant.sessionId !== "string" ||
        !Array.isArray(grant.roots) ||
        grant.roots.some((root) => typeof root !== "string") ||
        typeof grant.createdAt !== "number"
      ) {
        throw new FilesystemPolicyError(
          "FS_GRANT_STORE_CORRUPT",
          `Filesystem grant store ${this.filePath} contains an invalid grant.`,
        );
      }
      loaded.set(grant.id, grant as FilesystemGrant);
    }
    this.grants = loaded;
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, JSON.stringify([...this.grants.values()], null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.filePath);
      chmodSync(this.filePath, 0o600);
      this.refreshSignature();
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure; the previous file remains intact.
      }
      throw error;
    }
  }
}
