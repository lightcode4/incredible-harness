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
  private readonly sessionApprovals = new Set<string>();

  constructor(options: PermissionEngineOptions = {}) {
    this.rules = options.rules ?? [];
    this.defaultAction = options.defaultAction ?? "ask";
    this.allowReadOnly = options.allowReadOnly ?? true;
    this.prompter = options.prompter;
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
