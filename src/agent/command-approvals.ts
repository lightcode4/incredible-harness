import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SensitiveGrantKind } from "./filesystem-policy.ts";

export type CommandApprovalRisk =
  | "read"
  | "mutation"
  | "dangerous"
  | "destructive"
  | "credential"
  | "network"
  | "provision";

export type CommandApprovalStatus =
  | "active"
  | "consumed"
  | "revoked"
  | "expired";

/** Metadata keys injected by the approval transport, never part of the tool call digest. */
export const APPROVAL_METADATA_KEYS = [
  "approvalId",
  "approvalToken",
  "approvalKey",
] as const;

export interface CommandApprovalBinding {
  toolName: string;
  /** Exact tool arguments. Approval metadata is removed before hashing. */
  args: Record<string, unknown>;
  workspaceDir?: string;
  sessionId?: string;
  risk?: CommandApprovalRisk;
  /** Filesystem grants that must remain active when the approval is consumed. */
  filesystemGrantIds?: string[];
  /** Egress grants that must remain active when the approval is consumed. */
  egressGrantIds?: string[];
  /** Sensitive file/shell capabilities that must remain authorized. */
  sensitiveAccess?: SensitiveGrantKind[];
}

export interface IssueCommandApprovalInput extends CommandApprovalBinding {
  /** Defaults to 10 minutes. Hard-clamped to 1 second..24 hours. */
  expiresInMs?: number;
  /** Defaults to one use. Hard-clamped to 1..100. */
  maxUses?: number;
  /** Short human-readable description. Raw arguments are never persisted by this store. */
  summary?: string;
  createdBy?: string;
  now?: number;
}

export interface CommandApprovalRecord {
  id: string;
  tokenHash: string;
  toolName: string;
  argsHash: string;
  workspaceDir?: string;
  sessionId?: string;
  risk?: CommandApprovalRisk;
  filesystemGrantIds?: string[];
  egressGrantIds?: string[];
  sensitiveAccess?: SensitiveGrantKind[];
  summary?: string;
  createdBy?: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
  status: CommandApprovalStatus;
  revokedAt?: number;
  consumedAt?: number;
}

export interface ConsumeCommandApprovalInput extends CommandApprovalBinding {
  token: string;
  now?: number;
  /** Currently active grants for the same session and requested file mode. */
  activeFilesystemGrantIds?: string[];
  /** Currently active egress grants matching the approved network destination. */
  activeEgressGrantIds?: string[];
  /** Currently active sensitive file/shell capabilities. */
  activeSensitiveAccess?: SensitiveGrantKind[];
}

export interface ConsumedCommandApproval {
  approvalId: string;
  uses: number;
  maxUses: number;
  expiresAt: number;
  record: CommandApprovalRecord;
}

export type CommandApprovalAuditEvent =
  | {
      type: "issued";
      approvalId: string;
      toolName: string;
      workspaceDir?: string;
      sessionId?: string;
      filesystemGrantIds?: string[];
      egressGrantIds?: string[];
      sensitiveAccess?: SensitiveGrantKind[];
      at: number;
    }
  | {
      type: "consumed";
      approvalId: string;
      toolName: string;
      workspaceDir?: string;
      sessionId?: string;
      uses: number;
      filesystemGrantIds?: string[];
      egressGrantIds?: string[];
      sensitiveAccess?: SensitiveGrantKind[];
      at: number;
    }
  | {
      type: "denied";
      approvalId?: string;
      toolName?: string;
      workspaceDir?: string;
      sessionId?: string;
      code: CommandApprovalErrorCode;
      at: number;
    }
  | {
      type: "revoked";
      approvalId: string;
      at: number;
    };

export type CommandApprovalErrorCode =
  | "COMMAND_APPROVAL_INVALID_REQUEST"
  | "COMMAND_APPROVAL_INVALID_TOKEN"
  | "COMMAND_APPROVAL_EXPIRED"
  | "COMMAND_APPROVAL_EXHAUSTED"
  | "COMMAND_APPROVAL_REVOKED"
  | "COMMAND_APPROVAL_TOOL_MISMATCH"
  | "COMMAND_APPROVAL_ARGS_MISMATCH"
  | "COMMAND_APPROVAL_WORKSPACE_MISMATCH"
  | "COMMAND_APPROVAL_SESSION_MISMATCH"
  | "COMMAND_APPROVAL_RISK_MISMATCH"
  | "COMMAND_APPROVAL_GRANT_REVOKED"
  | "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH"
  | "COMMAND_APPROVAL_EGRESS_GRANT_REVOKED"
  | "COMMAND_APPROVAL_EGRESS_GRANT_SCOPE_MISMATCH"
  | "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH"
  | "COMMAND_APPROVAL_STORE_CORRUPT"
  | "COMMAND_APPROVAL_NOT_FOUND";

export class CommandApprovalError extends Error {
  readonly code: CommandApprovalErrorCode;
  readonly approvalId?: string;

  constructor(
    code: CommandApprovalErrorCode,
    message: string,
    approvalId?: string,
  ) {
    super(message);
    this.name = "CommandApprovalError";
    this.code = code;
    this.approvalId = approvalId;
  }
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_USES = 100;

export function hashCommandApprovalToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function canonicalToolArgs(args: Record<string, unknown>): string {
  return canonicalJson(removeApprovalMetadata(args));
}

export function argsDigest(args: Record<string, unknown>): string {
  return createHash("sha256")
    .update(canonicalToolArgs(args), "utf8")
    .digest("hex");
}

export function normalizeApprovalPath(value: string | undefined): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return path.resolve(value);
}

export function removeApprovalMetadata(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if ((APPROVAL_METADATA_KEYS as readonly string[]).includes(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") {
    return JSON.stringify(`__bigint:${value.toString()}`);
  }
  if (
    typeof value === "undefined" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    return "null";
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value instanceof Error) {
    return canonicalJson({
      name: value.name,
      message: value.message,
      code: (value as { code?: unknown }).code,
    });
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => {
        const value = object[key];
        return `${JSON.stringify(key)}:${canonicalJson(value)}`;
      })
      .join(",")}}`;
  }
  return "null";
}

function sameDigest(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function safeSummary(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim().slice(0, 500);
  return trimmed || undefined;
}

function normalizeGrantIds(values: string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  const normalized = [
    ...new Set(
      values
        .map((value) => (typeof value === "string" ? value.trim() : ""))
        .filter(Boolean),
    ),
  ].sort();
  return normalized.length ? normalized : undefined;
}

function normalizeSensitiveKinds(
  values: SensitiveGrantKind[] | undefined,
): SensitiveGrantKind[] | undefined {
  if (!values) return undefined;
  const normalized = [
    ...new Set(
      values.filter((value): value is SensitiveGrantKind => value === "files" || value === "shell"),
    ),
  ].sort();
  return normalized.length ? normalized : undefined;
}

/**
 * Persistent, hash-only approval store. Raw tokens are returned exactly once
 * from `issue()` and are never written to disk. Approval records are bound to
 * tool, exact canonical arguments, workspace, session, risk, expiry and uses.
 */
/** Where issued approvals live when a caller does not choose a path. */
export function defaultCommandApprovalFilePath(): string {
  return path.join(os.homedir(), ".lightcode4", "command-approvals.json");
}

export class CommandApprovalStore {
  private readonly filePath?: string;
  private readonly records = new Map<string, CommandApprovalRecord>();
  private readonly tokenIndex = new Map<string, string>();
  private readonly audit?: (event: CommandApprovalAuditEvent) => void;

  constructor(options: {
    filePath?: string;
    audit?: (event: CommandApprovalAuditEvent) => void;
  } = {}) {
    this.filePath = options.filePath;
    this.audit = options.audit;
    if (this.filePath) this.load();
  }

  issue(input: IssueCommandApprovalInput): {
    token: string;
    approval: CommandApprovalRecord;
  } {
    this.refreshFromDisk();
    const now = input.now ?? Date.now();
    const ttl = clampInteger(
      input.expiresInMs ?? DEFAULT_TTL_MS,
      1_000,
      MAX_TTL_MS,
    );
    const maxUses = clampInteger(input.maxUses ?? 1, 1, MAX_USES);
    const id = `apr_${randomBytes(12).toString("hex")}`;
    const token = `lcap_${randomBytes(24).toString("base64url")}`;
    const tokenHash = hashCommandApprovalToken(token);
    const workspaceDir = normalizeApprovalPath(input.workspaceDir);
    const sessionId = input.sessionId?.trim() || undefined;
    const filesystemGrantIds = normalizeGrantIds(input.filesystemGrantIds);
    const egressGrantIds = normalizeGrantIds(input.egressGrantIds);
    const sensitiveAccess = normalizeSensitiveKinds(input.sensitiveAccess);
    if ((filesystemGrantIds?.length || egressGrantIds?.length) && !sessionId) {
      throw new CommandApprovalError(
        "COMMAND_APPROVAL_INVALID_REQUEST",
        "Grant bindings require a sessionId.",
      );
    }
    const record: CommandApprovalRecord = {
      id,
      tokenHash,
      toolName: input.toolName,
      argsHash: argsDigest(input.args ?? {}),
      workspaceDir,
      sessionId,
      risk: input.risk,
      filesystemGrantIds,
      egressGrantIds,
      sensitiveAccess,
      summary: safeSummary(input.summary),
      createdBy: input.createdBy?.trim() || undefined,
      createdAt: now,
      expiresAt: now + ttl,
      maxUses,
      uses: 0,
      status: "active",
    };

    this.records.set(id, record);
    this.tokenIndex.set(tokenHash, id);
    this.persist();
    this.emit({
      type: "issued",
      approvalId: id,
      toolName: record.toolName,
      workspaceDir,
      sessionId,
      filesystemGrantIds,
      egressGrantIds,
      sensitiveAccess,
      at: now,
    });
    return { token, approval: { ...record } };
  }

  /**
   * Re-read the store file. Two processes legitimately share it: the dashboard
   * issues the approval, the agent turn consumes it. An in-memory-only lookup
   * would report "unknown token" for an approval the user just granted.
   */
  reload(): void {
    if (!this.filePath) return;
    this.records.clear();
    this.tokenIndex.clear();
    this.load();
  }

  private refreshFromDisk(): void {
    if (this.filePath) this.reload();
  }

  consume(input: ConsumeCommandApprovalInput): ConsumedCommandApproval {
    // The issuing process may be a different one (dashboard vs agent turn), and
    // persisting a stale map would drop its records. Start from disk every time.
    this.refreshFromDisk();
    const now = input.now ?? Date.now();
    const token = input.token?.trim();
    if (!token) {
      return this.deny("COMMAND_APPROVAL_INVALID_TOKEN", "Missing approval token.", {
        toolName: input.toolName,
        workspaceDir: normalizeApprovalPath(input.workspaceDir),
        sessionId: input.sessionId,
        at: now,
      });
    }

    const tokenHash = hashCommandApprovalToken(token);
    const id = this.tokenIndex.get(tokenHash);
    const record = id ? this.records.get(id) : undefined;
    if (!record || !sameDigest(record.tokenHash, tokenHash)) {
      return this.deny(
        "COMMAND_APPROVAL_INVALID_TOKEN",
        "Approval token is unknown or has been revoked.",
        {
          toolName: input.toolName,
          workspaceDir: normalizeApprovalPath(input.workspaceDir),
          sessionId: input.sessionId,
          at: now,
        },
      );
    }

    const workspaceDir = normalizeApprovalPath(input.workspaceDir);
    const sessionId = input.sessionId?.trim() || undefined;
    const fail = (
      code: CommandApprovalErrorCode,
      message: string,
    ): never => {
      this.emit({
        type: "denied",
        approvalId: record.id,
        toolName: input.toolName,
        workspaceDir,
        sessionId,
        code,
        at: now,
      });
      throw new CommandApprovalError(code, message, record.id);
    };

    if (record.status === "revoked") {
      fail("COMMAND_APPROVAL_REVOKED", `Approval ${record.id} was revoked.`);
    }
    if (record.expiresAt <= now || record.status === "expired") {
      record.status = "expired";
      this.persist();
      fail(
        "COMMAND_APPROVAL_EXPIRED",
        `Approval ${record.id} expired at ${new Date(record.expiresAt).toISOString()}.`,
      );
    }
    if (record.uses >= record.maxUses) {
      record.status = "consumed";
      this.persist();
      fail(
        "COMMAND_APPROVAL_EXHAUSTED",
        `Approval ${record.id} has reached its use limit (${record.maxUses}).`,
      );
    }
    if (record.toolName !== input.toolName) {
      fail(
        "COMMAND_APPROVAL_TOOL_MISMATCH",
        `Approval ${record.id} is bound to tool "${record.toolName}", not "${input.toolName}".`,
      );
    }
    if (record.argsHash !== argsDigest(input.args ?? {})) {
      fail(
        "COMMAND_APPROVAL_ARGS_MISMATCH",
        `The arguments do not match approval ${record.id}. Re-request approval for the exact call.`,
      );
    }
    if (
      record.workspaceDir &&
      workspaceDir &&
      record.workspaceDir !== workspaceDir
    ) {
      fail(
        "COMMAND_APPROVAL_WORKSPACE_MISMATCH",
        `Approval ${record.id} is bound to a different workspace.`,
      );
    }
    if (record.sessionId && sessionId && record.sessionId !== sessionId) {
      fail(
        "COMMAND_APPROVAL_SESSION_MISMATCH",
        `Approval ${record.id} is bound to a different chat/session.`,
      );
    }
    if (record.risk && input.risk && record.risk !== input.risk) {
      fail(
        "COMMAND_APPROVAL_RISK_MISMATCH",
        `Approval ${record.id} has risk tier "${record.risk}", not "${input.risk}".`,
      );
    }

    if (record.filesystemGrantIds?.length) {
      if (!input.activeFilesystemGrantIds) {
        fail(
          "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH",
          `Approval ${record.id} requires filesystem grants, but the current active-grant context was not supplied.`,
        );
      }
      const activeGrantIds = new Set(input.activeFilesystemGrantIds);
      const missingGrantIds = record.filesystemGrantIds.filter(
        (grantId) => !activeGrantIds.has(grantId),
      );
      if (missingGrantIds.length) {
        fail(
          "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH",
          `Approval ${record.id} requires active grants that are missing, expired, revoked, session-scoped, or incompatible with this operation: ${missingGrantIds.join(", ")}.`,
        );
      }
    }

    if (record.egressGrantIds?.length) {
      if (!input.activeEgressGrantIds) {
        fail(
          "COMMAND_APPROVAL_EGRESS_GRANT_SCOPE_MISMATCH",
          `Approval ${record.id} requires egress grants, but the current network-grant context was not supplied.`,
        );
      }
      const activeEgressIds = new Set(input.activeEgressGrantIds);
      const missingEgressIds = record.egressGrantIds.filter((id) => !activeEgressIds.has(id));
      if (missingEgressIds.length) {
        fail(
          "COMMAND_APPROVAL_EGRESS_GRANT_REVOKED",
          `Approval ${record.id} requires active egress grants that are missing, expired, revoked, session-scoped, or do not match this destination: ${missingEgressIds.join(", ")}.`,
        );
      }
    }

    if (record.sensitiveAccess?.length) {
      if (!input.activeSensitiveAccess) {
        fail(
          "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH",
          `Approval ${record.id} requires sensitive access, but the current capability context was not supplied.`,
        );
      }
      const activeKinds = new Set(input.activeSensitiveAccess);
      const missingKinds = record.sensitiveAccess.filter((kind) => !activeKinds.has(kind));
      if (missingKinds.length) {
        fail(
          "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH",
          `Approval ${record.id} requires sensitive ${missingKinds.join(" and ")} access, which is not currently granted.`,
        );
      }
    }

    const previousUses = record.uses;
    record.uses += 1;
    record.consumedAt = now;
    if (record.uses >= record.maxUses) record.status = "consumed";
    try {
      this.persist();
    } catch (error) {
      record.uses = previousUses;
      record.consumedAt = undefined;
      if (record.status === "consumed") record.status = "active";
      throw error;
    }

    this.emit({
      type: "consumed",
      approvalId: record.id,
      toolName: record.toolName,
      workspaceDir: record.workspaceDir,
      sessionId: record.sessionId,
      uses: record.uses,
      filesystemGrantIds: record.filesystemGrantIds,
      egressGrantIds: record.egressGrantIds,
      sensitiveAccess: record.sensitiveAccess,
      at: now,
    });

    return {
      approvalId: record.id,
      uses: record.uses,
      maxUses: record.maxUses,
      expiresAt: record.expiresAt,
      record: { ...record },
    };
  }

  revoke(id: string, now = Date.now()): CommandApprovalRecord {
    this.refreshFromDisk();
    const record = this.records.get(id);
    if (!record) {
      throw new CommandApprovalError(
        "COMMAND_APPROVAL_NOT_FOUND",
        `Unknown approval ${id}.`,
        id,
      );
    }
    record.status = "revoked";
    record.revokedAt = now;
    this.persist();
    this.emit({ type: "revoked", approvalId: id, at: now });
    return { ...record };
  }

  list(now = Date.now()): CommandApprovalRecord[] {
    this.refreshFromDisk();
    this.pruneExpired(now);
    return [...this.records.values()]
      .map((record) => ({ ...record }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  pruneExpired(now = Date.now()): number {
    let changed = 0;
    for (const record of this.records.values()) {
      if (
        record.status === "active" &&
        record.expiresAt <= now
      ) {
        record.status = "expired";
        changed += 1;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  private deny(
    code: CommandApprovalErrorCode,
    message: string,
    event: Omit<Extract<CommandApprovalAuditEvent, { type: "denied" }>, "type" | "code">,
  ): never {
    this.emit({ type: "denied", code, ...event });
    throw new CommandApprovalError(code, message, event.approvalId);
  }

  private emit(event: CommandApprovalAuditEvent): void {
    try {
      this.audit?.(event);
    } catch {
      // Audit failures must not change authorization decisions.
    }
  }

  private load(): void {
    if (!this.filePath) return;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new CommandApprovalError(
        "COMMAND_APPROVAL_STORE_CORRUPT",
        `Cannot read approval store ${this.filePath}.`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CommandApprovalError(
        "COMMAND_APPROVAL_STORE_CORRUPT",
        `Approval store ${this.filePath} is not valid JSON.`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new CommandApprovalError(
        "COMMAND_APPROVAL_STORE_CORRUPT",
        `Approval store ${this.filePath} must contain an array.`,
      );
    }

    for (const item of parsed) {
      const record = item as Partial<CommandApprovalRecord>;
      if (
        typeof record.id !== "string" ||
        typeof record.tokenHash !== "string" ||
        typeof record.toolName !== "string" ||
        typeof record.argsHash !== "string" ||
        typeof record.expiresAt !== "number"
      ) {
        throw new CommandApprovalError(
          "COMMAND_APPROVAL_STORE_CORRUPT",
          `Approval store ${this.filePath} contains an invalid record.`,
        );
      }
      this.records.set(record.id, record as CommandApprovalRecord);
      this.tokenIndex.set(record.tokenHash, record.id);
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
    const data = JSON.stringify([...this.records.values()], null, 2);
    writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.filePath);
      chmodSync(this.filePath, 0o600);
    } catch (error) {
      try {
        // Best-effort cleanup; do not delete the previous valid file.
        unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
  }
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
