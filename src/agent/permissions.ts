import {
  CommandApprovalError,
  type CommandApprovalStore,
} from "./command-approvals.ts";
import type {
  PermissionAction,
  PermissionRequest,
  PermissionResult,
  PermissionRule,
} from "./types.ts";

export type ApprovalPrompterResult = boolean | { allowed: boolean; reason?: string };
export type ApprovalPrompter = (
  req: PermissionRequest,
) => Promise<ApprovalPrompterResult> | ApprovalPrompterResult;

export interface PermissionEngineOptions {
  rules?: PermissionRule[];
  defaultAction?: PermissionAction;
  /** Automatically allow tools flagged `readOnly: true` unless explicitly denied. */
  allowReadOnly?: boolean;
  /** Interactive callback used when a rule resolves to "ask". */
  prompter?: ApprovalPrompter;
  /** Optional store for argument/session/workspace-bound approval tokens. */
  approvalStore?: CommandApprovalStore;
}

function matchToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === toolName;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

/**
 * Rule-based permission engine for controlling tool execution.
 * Evaluates rules in order (first matching rule wins), with safe defaults.
 */
export class PermissionEngine {
  private readonly rules: PermissionRule[];
  private readonly defaultAction: PermissionAction;
  private readonly allowReadOnly: boolean;
  private readonly prompter?: ApprovalPrompter;
  private readonly approvalStore?: CommandApprovalStore;
  private readonly sessionApprovals = new Set<string>();

  constructor(options: PermissionEngineOptions = {}) {
    this.rules = options.rules ?? [];
    this.defaultAction = options.defaultAction ?? "ask";
    this.allowReadOnly = options.allowReadOnly ?? true;
    this.prompter = options.prompter;
    this.approvalStore = options.approvalStore;
  }

  /** Approve a tool for the remainder of the session. */
  allowForSession(toolName: string): void {
    this.sessionApprovals.add(toolName);
  }

  resolveAction(req: PermissionRequest): { action: PermissionAction; reason?: string } {
    const haystack =
      typeof req.args.command === "string"
        ? req.args.command
        : JSON.stringify(req.args ?? {});

    for (const rule of this.rules) {
      if (!matchToolPattern(rule.tool, req.toolName)) continue;
      if (rule.pattern && !haystack.toLowerCase().includes(rule.pattern.toLowerCase())) continue;
      if (rule.when && !rule.when(req.args)) continue;
      return { action: rule.action, reason: rule.reason };
    }

    if (this.sessionApprovals.has(req.toolName)) {
      return { action: "allow", reason: "Approved for session" };
    }

    if (req.readOnly && this.allowReadOnly) {
      return { action: "allow", reason: "Read-only tool auto-allowed" };
    }

    return { action: this.defaultAction };
  }

  async check(req: PermissionRequest): Promise<PermissionResult> {
    const resolved = this.resolveAction(req);

    if (resolved.action === "allow") {
      return { allowed: true, reason: resolved.reason };
    }

    if (resolved.action === "deny") {
      return {
        allowed: false,
        reason: resolved.reason ?? `Tool "${req.toolName}" denied by permission policy`,
      };
    }

    if (req.approvalToken) {
      if (!this.approvalStore) {
        return {
          allowed: false,
          reason:
            "An approval token was supplied but no verifiable approval store is configured.",
        };
      }
      try {
        const consumed = this.approvalStore.consume({
          token: req.approvalToken,
          toolName: req.toolName,
          args: req.args,
          workspaceDir: req.workspaceDir,
          sessionId: req.sessionId,
          activeFilesystemGrantIds: req.filesystemGrantIds,
          activeEgressGrantIds: req.egressGrantIds,
          activeSensitiveAccess: req.sensitiveAccess,
          risk: req.dangerous
            ? "dangerous"
            : req.readOnly
              ? "read"
              : "mutation",
        });
        return {
          allowed: true,
          approvalId: consumed.approvalId,
          approvalUses: consumed.uses,
          reason:
            resolved.reason ??
            `Bound approval ${consumed.approvalId} consumed (${consumed.uses}/${consumed.maxUses}).`,
        };
      } catch (error) {
        if (!this.prompter) {
          return {
            allowed: false,
            reason:
              error instanceof CommandApprovalError
                ? error.message
                : "Approval token verification failed.",
          };
        }
        // A stale or mismatched token can be replaced by a fresh interactive
        // approval when the UI has a prompter. The token is never reused.
      }
    }

    if (!this.prompter) {
      return {
        allowed: false,
        reason: `Tool "${req.toolName}" requires approval, but no approval prompter is configured`,
      };
    }

    const outcome = await this.prompter(req);
    if (typeof outcome === "object" && outcome !== null) {
      return {
        allowed: outcome.allowed,
        reason: outcome.reason ?? (outcome.allowed ? "Approved by user" : "Denied by user"),
      };
    }
    return {
      allowed: outcome,
      reason: outcome ? "Approved by user" : "Denied by user",
    };
  }
}

/** Preset policies for common harness modes. */
export const PermissionPresets = {
  /** Allow everything (for isolated sandboxes, CI, and eval runs). */
  allowAll(): PermissionEngine {
    return new PermissionEngine({ defaultAction: "allow", allowReadOnly: true });
  },

  /** Only allow read-only tools; deny all mutations and shell commands. */
  readOnly(): PermissionEngine {
    return new PermissionEngine({ defaultAction: "deny", allowReadOnly: true });
  },

  /** Auto-allow read-only tools; prompt before writes or shell execution. */
  interactive(prompter: ApprovalPrompter): PermissionEngine {
    return new PermissionEngine({
      defaultAction: "ask",
      allowReadOnly: true,
      prompter,
    });
  },
};
