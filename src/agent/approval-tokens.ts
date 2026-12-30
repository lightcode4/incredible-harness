import { createHash, randomBytes } from "node:crypto";

export type ToolRiskTier = "read" | "write" | "shell" | "sensitive";

export interface ApprovalToken {
  token: string;
  tool: string;
  argsFingerprint: string;
  cwd: string;
  chatId: string;
  createdAt: number;
  expiresAt: number;
  remainingUses: number;
}

const READ_TOOLS = new Set([
  "read_file",
  "list_dir",
  "grep_search",
  "find_by_name",
  "git_status",
  "git_diff",
  "web_search",
  "recall",
]);

const SHELL_TOOLS = new Set([
  "run_shell",
  "run_command",
  "run_background",
  "execute_code",
]);

const SENSITIVE_TOOLS = new Set([
  "delete_file",
  "git_push",
  "computer_control",
  "deploy",
]);

export function classifyToolRisk(toolName: string): ToolRiskTier {
  const n = toolName.toLowerCase();
  if (READ_TOOLS.has(n) || n.startsWith("read_") || n.startsWith("get_") || n.startsWith("list_")) {
    return "read";
  }
  if (SENSITIVE_TOOLS.has(n) || n.includes("delete") || n.includes("drop")) {
    return "sensitive";
  }
  if (SHELL_TOOLS.has(n) || n.includes("shell") || n.includes("exec")) {
    return "shell";
  }
  return "write";
}

export function fingerprintArgs(args: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(args ?? {}))
    .digest("hex")
    .slice(0, 24);
}

/**
 * One-time cryptographic approval tokens bound to (tool, args, cwd, chatId, expiry).
 */
export class ApprovalTokenStore {
  private readonly tokens = new Map<string, ApprovalToken>();

  mint(params: {
    tool: string;
    args: unknown;
    cwd: string;
    chatId: string;
    ttlMs?: number;
    maxUses?: number;
  }): ApprovalToken {
    const now = Date.now();
    const record: ApprovalToken = {
      token: randomBytes(16).toString("hex"),
      tool: params.tool,
      argsFingerprint: fingerprintArgs(params.args),
      cwd: params.cwd,
      chatId: params.chatId,
      createdAt: now,
      expiresAt: now + (params.ttlMs ?? 10 * 60 * 1000),
      remainingUses: Math.max(1, params.maxUses ?? 1),
    };
    this.tokens.set(record.token, record);
    return record;
  }

  consume(params: {
    token: string;
    tool: string;
    args: unknown;
    cwd: string;
    chatId: string;
  }): { ok: true } | { ok: false; reason: string } {
    const rec = this.tokens.get(params.token);
    if (!rec) return { ok: false, reason: "Unknown approval token" };
    if (Date.now() > rec.expiresAt) {
      this.tokens.delete(params.token);
      return { ok: false, reason: "Approval token expired" };
    }
    if (rec.remainingUses <= 0) {
      this.tokens.delete(params.token);
      return { ok: false, reason: "Approval token already consumed" };
    }
    if (
      rec.tool !== params.tool ||
      rec.cwd !== params.cwd ||
      rec.chatId !== params.chatId ||
      rec.argsFingerprint !== fingerprintArgs(params.args)
    ) {
      return { ok: false, reason: "Approval token binding mismatch" };
    }
    rec.remainingUses -= 1;
    if (rec.remainingUses <= 0) this.tokens.delete(params.token);
    return { ok: true };
  }
}
