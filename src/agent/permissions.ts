import {
  AutonomyRunState,
  evaluateAutonomy,
  type AutonomyProfile,
} from "./autonomy.ts";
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
  /** Optional bounded autonomy profile. It can tighten but not bypass rules. */
  autonomyProfile?: AutonomyProfile;
  autonomyState?: AutonomyRunState;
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
  private approvalStore?: CommandApprovalStore;
  private readonly autonomyProfile?: AutonomyProfile;
  private readonly autonomyState?: AutonomyRunState;
  private readonly sessionApprovals = new Set<string>();

  constructor(options: PermissionEngineOptions = {}) {
    this.rules = options.rules ?? [];
    this.defaultAction = options.defaultAction ?? "ask";
    this.allowReadOnly = options.allowReadOnly ?? true;
    this.prompter = options.prompter;
    this.approvalStore = options.approvalStore;
    this.autonomyProfile = options.autonomyProfile;
    this.autonomyState = options.autonomyState ?? new AutonomyRunState();
  }

  /** Approve a tool for the remainder of the session. */
  allowForSession(toolName: string): void {
    this.sessionApprovals.add(toolName);
  }

  /** Record provider token/cost usage for active autonomy budgets. */
  recordUsage(usage: { tokens?: number; spendUsd?: number }): void {
    this.autonomyState?.recordUsage(usage);
  }

  resolveAction(req: PermissionRequest): { action: PermissionAction; reason?: string } {
    const haystack =
      typeof req.args.command === "string"
        ? req.args.command
        : JSON.stringify(req.args ?? {});

    // A configured autonomy profile is a scope/budget guard. Its denials and
    // interactive escalations take precedence over broad allow rules. An
    // autonomy allow still yields to explicit deny/ask rules; otherwise it
    // authorizes the bounded action without another approval prompt.
    let autonomyAllows = false;
    if (this.autonomyProfile) {
      const autonomy = evaluateAutonomy(
        this.autonomyProfile,
        {
          toolName: req.toolName,
          args: req.args,
          readOnly: req.readOnly,
          dangerous: req.dangerous,
          workspaceDir: req.workspaceDir,
          sessionId: req.sessionId,
          targetPaths: req.targetPaths,
          urls: req.urls,
          unattended: req.trigger === "cron" || req.trigger === "webhook" || req.trigger === "automation",
          depth: req.depth,
        },
        this.autonomyState,
      );
      if (autonomy.action !== "allow") {
        return { action: autonomy.action, reason: autonomy.reason };
      }
      autonomyAllows = true;
    }

    for (const rule of this.rules) {
      if (!matchToolPattern(rule.tool, req.toolName)) continue;
      if (rule.pattern && !haystack.toLowerCase().includes(rule.pattern.toLowerCase())) continue;
      if (rule.when && !rule.when(req.args)) continue;
      // Explicit deny and ask rules remain authoritative even when an autonomy
      // profile would otherwise allow the action.
      return { action: rule.action, reason: rule.reason };
    }

    // A deny-by-default execution mode (notably dashboard plan/read-only mode)
    // remains fail-closed. Autonomy can authorize ordinary ask/allow runs, but
    // cannot silently lift an explicit read-only or plan-mode baseline.
    if (autonomyAllows && this.defaultAction !== "deny") {
      return {
        action: "allow",
        reason: "Action matches the active scoped autonomy profile.",
      };
    }

    if (this.sessionApprovals.has(req.toolName)) {
      return { action: "allow", reason: "Approved for session" };
    }

    if (req.readOnly && this.allowReadOnly) {
      return { action: "allow", reason: "Read-only tool auto-allowed" };
    }

    return { action: this.defaultAction };
  }

  /**
   * Attach the approval store after construction. Engines are often built by a
   * preset or by the dashboard before the store exists; without this, every
   * supplied token is rejected as "no verifiable approval store".
   */
  useApprovalStore(store: CommandApprovalStore): this {
    if (!this.approvalStore) this.approvalStore = store;
    return this;
  }

  private recordAllowedToolCall(): void {
    this.autonomyState?.recordToolCall();
  }

  async check(req: PermissionRequest): Promise<PermissionResult> {
    const resolved = this.resolveAction(req);

    if (resolved.action === "allow") {
      this.recordAllowedToolCall();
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
        this.recordAllowedToolCall();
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
    const allowed = typeof outcome === "boolean" ? outcome : outcome.allowed;
    if (allowed) this.recordAllowedToolCall();
    if (typeof outcome === "object" && outcome !== null) {
      return {
        allowed,
        reason: outcome.reason ?? (allowed ? "Approved by user" : "Denied by user"),
      };
    }
    return {
      allowed,
      reason: allowed ? "Approved by user" : "Denied by user",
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

  /** Allow everything, with approvals still verifiable if one is supplied. */
  allowAllWithStore(store: CommandApprovalStore): PermissionEngine {
    return new PermissionEngine({ defaultAction: "allow", allowReadOnly: true, approvalStore: store });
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
