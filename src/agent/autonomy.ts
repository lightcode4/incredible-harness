import { readFile } from "node:fs/promises";
import path from "node:path";
import { evaluateEgress, extractHttpUrls } from "./egress-policy.ts";
import type { EgressPolicy, PermissionAction } from "./types.ts";

export const AUTONOMY_PROFILE_VERSION = 1;

export type AutonomyMode = "scoped" | "break-glass";
export type AutonomyOutOfScope = "ask" | "deny";

export interface AutonomyBudget {
  maxToolCalls?: number;
  maxDurationMs?: number;
  maxTokens?: number;
  maxSpendUsd?: number;
}

export interface AutonomyAutoApprovals {
  readOnly?: boolean;
  mutations?: boolean;
  shell?: boolean;
  code?: boolean;
  background?: boolean;
  mcp?: boolean;
  packageManagers?: boolean;
}

export interface AutonomySensitivePolicy {
  /** Command glob patterns that always require a fresh approval. */
  requireApprovalCommands?: string[];
  /**
   * Explicitly permit credential/persistence/network-destructive command shapes.
   * This is ignored unless the profile is a short-lived break-glass profile with
   * an approver and reason.
   */
  allowCommands?: string[];
}

/**
 * The security-run domain: the Python scanner's scope, approval and toolchain
 * decisions. Those live in another process and cannot read this profile on
 * their own, so the caller passes them down as derived values — but they are
 * declared here, once, and only a break-glass profile may open them.
 */
export interface AutonomySecurityPolicy {
  /** Lift the scope list and the authorization check for scanner targets. */
  scopeBypass?: boolean;
  /**
   * Skip the engine's per-action approval gate. Deliberately separate from
   * `scopeBypass`: widening where you may point is not the same decision as
   * letting an action run without a fresh yes.
   */
  approvalBypass?: boolean;
  /** Let an unrestricted run include the toolchain modules without naming them. */
  includeToolchain?: boolean;
  /** Permit operator-supplied source in `unrestricted_executor`. */
  allowArbitraryCode?: boolean;
}

export interface AutonomyProfile {
  version: 1;
  id: string;
  mode: AutonomyMode;
  createdAt: string;
  expiresAt?: string;
  reason?: string;
  approver?: string;
  workspaceRoot?: string;
  pathRoots?: string[];
  /** What happens when a write/read path is outside the declared roots. */
  outOfScopePaths?: AutonomyOutOfScope;
  allowedTools?: string[];
  deniedTools?: string[];
  allowedCommands?: string[];
  deniedCommands?: string[];
  network?: EgressPolicy;
  autoApprove?: AutonomyAutoApprovals;
  sensitive?: AutonomySensitivePolicy;
  /** Python-scanner domain. Break-glass only. */
  security?: AutonomySecurityPolicy;
  /**
   * Whether this profile may be used by an unattended turn (cron/webhook/
   * automation). Off by default: a scheduled job must not inherit a session's
   * break-glass decision. Break-glass only.
   */
  allowUnattended?: boolean;
  budget?: AutonomyBudget;
  approval?: {
    ttlMs?: number;
    maxUses?: number;
  };
}

export interface AutonomyEvaluationContext {
  toolName: string;
  args: Record<string, unknown>;
  readOnly: boolean;
  dangerous: boolean;
  workspaceDir: string;
  sessionId?: string;
  now?: number;
  /** Explicit path targets; otherwise common path fields are extracted. */
  targetPaths?: string[];
  /** Explicit URLs; otherwise HTTP(S) strings are extracted from args. */
  urls?: string[];
  command?: string;
  /** Nobody is watching this turn (cron/webhook/automation). */
  unattended?: boolean;
  /** 0 = root session; >0 = subagent. */
  depth?: number;
}

export interface AutonomyDecision {
  action: Exclude<PermissionAction, "allow"> | "allow";
  reason: string;
  matched?: string;
}

export class AutonomyPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AutonomyPolicyError";
    this.code = code;
  }
}

const PROFILE_KEYS = new Set([
  "version", "id", "mode", "createdAt", "expiresAt", "reason", "approver",
  "workspaceRoot", "pathRoots", "outOfScopePaths", "allowedTools", "deniedTools",
  "allowedCommands", "deniedCommands", "network", "autoApprove", "sensitive",
  "security", "allowUnattended", "budget", "approval",
]);
const SECURITY_KEYS = new Set(["scopeBypass", "approvalBypass", "includeToolchain", "allowArbitraryCode"]);
const AUTO_KEYS = new Set([
  "readOnly", "mutations", "shell", "code", "background", "mcp", "packageManagers",
]);
const SENSITIVE_KEYS = new Set(["requireApprovalCommands", "allowCommands"]);
const BUDGET_KEYS = new Set(["maxToolCalls", "maxDurationMs", "maxTokens", "maxSpendUsd"]);
const APPROVAL_KEYS = new Set(["ttlMs", "maxUses"]);
const PATH_KEY_PATTERN = /(^|[-_])(path|dir|directory|folder|root|cwd|file|filename|source|destination|target)([-_]|$)/i;
const DANGEROUS_COMMAND_PATTERNS = [
  /\brm\s+-rf?\s+(\/|~|\$HOME|\/Users|\/home)\b/i,
  /\bmkfs\b/i,
  /\bdd\b[^\n|]*\bof=\/dev\//i,
  /\b(curl|wget|fetch)\b[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/i,
  /\b(sudo\s+)?(apt|dnf|yum|brew)\s+(install|remove|purge|update|upgrade)\b/i,
  /\b(chmod|chown)\s+-R\s+[0-7]{3,}\s+(\/|~|\$HOME)/i,
  /\b(ssh|scp|sftp)\b[^\n]*(authorized_keys|known_hosts|\.ssh)/i,
  /\b(crontab|launchctl|systemctl)\b/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", `${field} must be an array of strings.`);
  }
  return [...new Set(value.map((item) => item.trim()).filter(Boolean))];
}

function positiveNumber(value: unknown, field: string, integer = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", `${field} must be a positive finite number.`);
  }
  return value;
}

function isoTime(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", `${field} must be an ISO timestamp.`);
  }
  return value;
}

/**
 * Normalize and validate an autonomy profile. A break-glass profile has a short
 * expiry and an explicit human reason/approver. Ordinary scoped profiles may
 * still be broad, but cannot silently disable command-sensitive approval.
 */
export function normalizeAutonomyProfile(input: unknown, now = Date.now()): AutonomyProfile {
  if (!isRecord(input)) throw new AutonomyPolicyError("AUTONOMY_INVALID_PROFILE", "Autonomy profile must be a JSON object.");
  for (const key of Object.keys(input)) {
    if (!PROFILE_KEYS.has(key)) throw new AutonomyPolicyError("AUTONOMY_UNKNOWN_FIELD", `Unknown autonomy field: ${key}`);
  }

  const version = input.version;
  if (version !== AUTONOMY_PROFILE_VERSION) {
    throw new AutonomyPolicyError("AUTONOMY_UNSUPPORTED_VERSION", `Unsupported profile version: ${String(version)}.`);
  }
  const id = typeof input.id === "string" && input.id.trim() ? input.id.trim() : `aut_${Date.now().toString(36)}`;
  const mode = input.mode === "break-glass" ? "break-glass" : input.mode === "scoped" ? "scoped" : undefined;
  if (!mode) throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "mode must be \"scoped\" or \"break-glass\".");

  const createdAt = isoTime(input.createdAt, "createdAt") ?? new Date(now).toISOString();
  let expiresAt = isoTime(input.expiresAt, "expiresAt");
  const reason = typeof input.reason === "string" ? input.reason.trim() : undefined;
  const approver = typeof input.approver === "string" ? input.approver.trim() : undefined;

  if (mode === "break-glass") {
    if (!reason || !approver) {
      throw new AutonomyPolicyError("AUTONOMY_BREAK_GLASS_REQUIRES_CONTEXT", "Break-glass profiles require reason and approver.");
    }
    if (!expiresAt) {
      expiresAt = new Date(now + 60 * 60 * 1000).toISOString();
    }
    const ttl = Date.parse(expiresAt) - now;
    if (ttl <= 0 || ttl > 24 * 60 * 60 * 1000) {
      throw new AutonomyPolicyError("AUTONOMY_BREAK_GLASS_TTL", "Break-glass expiry must be between now and 24 hours.");
    }
  } else if (!expiresAt) {
    expiresAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();
  } else if (Date.parse(expiresAt) <= now) {
    throw new AutonomyPolicyError("AUTONOMY_EXPIRED", "Autonomy profile is already expired.");
  }

  const workspaceRoot = typeof input.workspaceRoot === "string" && input.workspaceRoot.trim()
    ? path.resolve(input.workspaceRoot.trim())
    : undefined;
  const pathRoots = stringArray(input.pathRoots, "pathRoots")?.map((root) => path.resolve(root));
  const outOfScopePaths = input.outOfScopePaths === undefined
    ? "ask"
    : input.outOfScopePaths === "ask" || input.outOfScopePaths === "deny"
      ? input.outOfScopePaths
      : undefined;
  if (!outOfScopePaths) throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "outOfScopePaths must be \"ask\" or \"deny\".");

  const allowedTools = stringArray(input.allowedTools, "allowedTools");
  const deniedTools = stringArray(input.deniedTools, "deniedTools");
  const allowedCommands = stringArray(input.allowedCommands, "allowedCommands");
  const deniedCommands = stringArray(input.deniedCommands, "deniedCommands");

  let network: EgressPolicy | undefined;
  if (input.network !== undefined) {
    if (!isRecord(input.network)) {
      throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "network must be an EgressPolicy object.");
    }
    const validModes = new Set(["unrestricted", "allowlist", "denylist", "deny-all"]);
    if (typeof input.network.mode !== "string" || !validModes.has(input.network.mode)) {
      throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "network.mode must be a supported egress mode.");
    }
    network = input.network as unknown as EgressPolicy;
  }

  let autoApprove: AutonomyAutoApprovals | undefined;
  if (input.autoApprove !== undefined) {
    if (!isRecord(input.autoApprove)) throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "autoApprove must be an object.");
    for (const key of Object.keys(input.autoApprove)) {
      if (!AUTO_KEYS.has(key)) throw new AutonomyPolicyError("AUTONOMY_UNKNOWN_FIELD", `Unknown autoApprove field: ${key}`);
    }
    autoApprove = {};
    for (const key of AUTO_KEYS) {
      const value = input.autoApprove[key as keyof AutonomyAutoApprovals];
      if (value !== undefined && typeof value !== "boolean") {
        throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", `autoApprove.${key} must be boolean.`);
      }
      if (typeof value === "boolean") autoApprove[key as keyof AutonomyAutoApprovals] = value;
    }
  }

  let sensitive: AutonomySensitivePolicy | undefined;
  if (input.sensitive !== undefined) {
    if (!isRecord(input.sensitive)) throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "sensitive must be an object.");
    for (const key of Object.keys(input.sensitive)) {
      if (!SENSITIVE_KEYS.has(key)) throw new AutonomyPolicyError("AUTONOMY_UNKNOWN_FIELD", `Unknown sensitive field: ${key}`);
    }
    const requireApprovalCommands = stringArray(
      input.sensitive.requireApprovalCommands,
      "sensitive.requireApprovalCommands",
    );
    requireApprovalCommands?.forEach((pattern) => {
      try {
        new RegExp(pattern, "i");
      } catch (error) {
        throw new AutonomyPolicyError(
          "AUTONOMY_INVALID_REGEX",
          `Invalid sensitive command regex: ${pattern}: ${(error as Error).message}`,
        );
      }
    });
    sensitive = {
      requireApprovalCommands,
      allowCommands: stringArray(input.sensitive.allowCommands, "sensitive.allowCommands"),
    };
  }

  let security: AutonomySecurityPolicy | undefined;
  if (input.security !== undefined) {
    if (!isRecord(input.security)) {
      throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "security must be an object.");
    }
    for (const key of Object.keys(input.security)) {
      if (!SECURITY_KEYS.has(key)) throw new AutonomyPolicyError("AUTONOMY_UNKNOWN_FIELD", `Unknown security field: ${key}`);
    }
    if (mode !== "break-glass") {
      throw new AutonomyPolicyError(
        "AUTONOMY_SECURITY_REQUIRES_BREAK_GLASS",
        "security settings (scope/approval bypass, toolchain, arbitrary code) require a break-glass profile.",
      );
    }
    security = {};
    for (const key of SECURITY_KEYS) {
      const value = input.security[key as keyof AutonomySecurityPolicy];
      if (value !== undefined && typeof value !== "boolean") {
        throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", `security.${key} must be boolean.`);
      }
      if (typeof value === "boolean") security[key as keyof AutonomySecurityPolicy] = value;
    }
    if (!Object.keys(security).length) security = undefined;
  }

  let allowUnattended: boolean | undefined;
  if (input.allowUnattended !== undefined) {
    if (typeof input.allowUnattended !== "boolean") {
      throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "allowUnattended must be boolean.");
    }
    if (input.allowUnattended && mode !== "break-glass") {
      throw new AutonomyPolicyError(
        "AUTONOMY_SECURITY_REQUIRES_BREAK_GLASS",
        "allowUnattended requires a break-glass profile.",
      );
    }
    allowUnattended = input.allowUnattended;
  }

  let budget: AutonomyBudget | undefined;
  if (input.budget !== undefined) {
    if (!isRecord(input.budget)) throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "budget must be an object.");
    for (const key of Object.keys(input.budget)) {
      if (!BUDGET_KEYS.has(key)) throw new AutonomyPolicyError("AUTONOMY_UNKNOWN_FIELD", `Unknown budget field: ${key}`);
    }
    budget = {
      maxToolCalls: positiveNumber(input.budget.maxToolCalls, "budget.maxToolCalls", true),
      maxDurationMs: positiveNumber(input.budget.maxDurationMs, "budget.maxDurationMs"),
      maxTokens: positiveNumber(input.budget.maxTokens, "budget.maxTokens", true),
      maxSpendUsd: positiveNumber(input.budget.maxSpendUsd, "budget.maxSpendUsd"),
    };
  }

  let approval: AutonomyProfile["approval"];
  if (input.approval !== undefined) {
    if (!isRecord(input.approval)) throw new AutonomyPolicyError("AUTONOMY_INVALID_FIELD", "approval must be an object.");
    for (const key of Object.keys(input.approval)) {
      if (!APPROVAL_KEYS.has(key)) throw new AutonomyPolicyError("AUTONOMY_UNKNOWN_FIELD", `Unknown approval field: ${key}`);
    }
    approval = {
      ttlMs: positiveNumber(input.approval.ttlMs, "approval.ttlMs"),
      maxUses: positiveNumber(input.approval.maxUses, "approval.maxUses", true),
    };
  }

  return {
    version: AUTONOMY_PROFILE_VERSION,
    id,
    mode,
    createdAt,
    expiresAt,
    ...(reason ? { reason } : {}),
    ...(approver ? { approver } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(pathRoots?.length ? { pathRoots } : {}),
    outOfScopePaths,
    ...(allowedTools?.length ? { allowedTools } : {}),
    ...(deniedTools?.length ? { deniedTools } : {}),
    ...(allowedCommands?.length ? { allowedCommands } : {}),
    ...(deniedCommands?.length ? { deniedCommands } : {}),
    ...(network ? { network } : {}),
    ...(autoApprove ? { autoApprove } : {}),
    ...(sensitive ? { sensitive } : {}),
    ...(security ? { security } : {}),
    ...(allowUnattended !== undefined ? { allowUnattended } : {}),
    ...(budget ? { budget } : {}),
    ...(approval ? { approval } : {}),
  };
}

export async function loadAutonomyProfile(filePath: string, now = Date.now()): Promise<AutonomyProfile> {
  const raw = await readFile(filePath, "utf8");
  return normalizeAutonomyProfile(JSON.parse(raw), now);
}

export function matchAutonomyPattern(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === value;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function matchesAny(patterns: string[] | undefined, value: string): string | undefined {
  return patterns?.find((pattern) => matchAutonomyPattern(pattern, value));
}

/** Extract likely filesystem targets from tool arguments without executing the tool. */
export function collectToolPaths(args: Record<string, unknown>, depth = 0): string[] {
  if (depth > 4) return [];
  const paths = new Set<string>();
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && PATH_KEY_PATTERN.test(key) && value.trim()) {
      paths.add(value.trim());
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && PATH_KEY_PATTERN.test(key) && item.trim()) {
          paths.add(item.trim());
        } else if (isRecord(item)) {
          for (const nested of collectToolPaths(item, depth + 1)) paths.add(nested);
        }
      }
    } else if (isRecord(value)) {
      for (const nested of collectToolPaths(value, depth + 1)) paths.add(nested);
    }
  }
  return [...paths];
}

function commandOf(ctx: AutonomyEvaluationContext): string {
  if (typeof ctx.command === "string") return ctx.command;
  if (typeof ctx.args.command === "string") return ctx.args.command;
  if (typeof ctx.args.script === "string") return ctx.args.script;
  return "";
}

function isShellTool(toolName: string): boolean {
  return /(^|[_-])(shell|bash|terminal|exec|command|run)([_-]|$)/i.test(toolName) || toolName === "code_interpreter";
}
function isCodeTool(toolName: string): boolean {
  return /(code|python|interpret|notebook|jupyter)/i.test(toolName);
}
function isBackgroundTool(toolName: string): boolean {
  return /(background|bg|async|daemon)/i.test(toolName);
}
function isMcpTool(toolName: string): boolean {
  return /^mcp[._-]/i.test(toolName) || /(mcp|connector|server)/i.test(toolName);
}
function isPackageManagerCommand(command: string): boolean {
  return /(^|[;&|]\s*)(?:sudo\s+)?(?:(?:npx|corepack)\s+)?(npm|pnpm|yarn|pip3?|python(?:3(?:\.\d+)?)?\s+-m\s+pip|cargo|go)\b/i.test(command);
}

export class AutonomyRunState {
  toolCalls = 0;
  readonly startedAt: number;
  tokens = 0;
  spendUsd = 0;

  constructor(startedAt = Date.now()) {
    this.startedAt = startedAt;
  }

  recordToolCall(now = Date.now()): void {
    this.toolCalls += 1;
    void now;
  }

  recordUsage(usage: { tokens?: number; spendUsd?: number }): void {
    if (typeof usage.tokens === "number" && Number.isFinite(usage.tokens) && usage.tokens > 0) {
      this.tokens += usage.tokens;
    }
    if (typeof usage.spendUsd === "number" && Number.isFinite(usage.spendUsd) && usage.spendUsd > 0) {
      this.spendUsd += usage.spendUsd;
    }
  }

  budgetViolation(profile: AutonomyProfile, now = Date.now()): string | undefined {
    const budget = profile.budget;
    if (!budget) return undefined;
    if (budget.maxToolCalls !== undefined && this.toolCalls >= budget.maxToolCalls) {
      return `Autonomy tool-call budget reached (${this.toolCalls}/${budget.maxToolCalls}).`;
    }
    if (budget.maxDurationMs !== undefined && now - this.startedAt >= budget.maxDurationMs) {
      return `Autonomy duration budget reached (${Math.round(now - this.startedAt)}ms/${budget.maxDurationMs}ms).`;
    }
    if (budget.maxTokens !== undefined && this.tokens >= budget.maxTokens) {
      return `Autonomy token budget reached (${this.tokens}/${budget.maxTokens}).`;
    }
    if (budget.maxSpendUsd !== undefined && this.spendUsd >= budget.maxSpendUsd) {
      return `Autonomy spend budget reached ($${this.spendUsd.toFixed(2)}/$${budget.maxSpendUsd.toFixed(2)}).`;
    }
    return undefined;
  }
}

function withinRoots(profile: AutonomyProfile, workspaceDir: string, targets: string[]): boolean {
  const roots = [workspaceDir, ...(profile.pathRoots ?? [])].map((root) => path.resolve(root));
  return targets.every((raw) => {
    const expanded = raw.replace(/^~(?=\/|$)/, process.env.HOME ?? "");
    const absolute = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workspaceDir, expanded);
    return roots.some((root) => {
      const relative = path.relative(root, absolute);
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    });
  });
}

/**
 * Evaluate whether an action may continue without an interactive prompt.
 * Explicit denials, budgets, expiry, out-of-scope roots, and unresolved network
 * policy fail closed. Other ambiguous actions become "ask" and are consumed by
 * the existing hash-bound approval/token flow.
 */
export function evaluateAutonomy(
  profile: AutonomyProfile,
  ctx: AutonomyEvaluationContext,
  state?: AutonomyRunState,
  now = ctx.now ?? Date.now(),
): AutonomyDecision {
  if (Date.parse(profile.expiresAt ?? "") <= now) {
    return { action: "deny", reason: "Autonomy profile expired." };
  }
  const budgetViolation = state?.budgetViolation(profile, now);
  if (budgetViolation) return { action: "deny", reason: budgetViolation };

  // A break-glass window is issued for a human at a keyboard. An unattended turn
  // (cron/webhook/automation) or a subagent must not inherit it: whatever the
  // window auto-approves would otherwise run off a payload nobody vetted.
  if (profile.mode === "break-glass" && !profile.allowUnattended && (ctx.unattended || (ctx.depth ?? 0) > 0)) {
    return {
      action: "deny",
      reason: ctx.unattended
        ? "Break-glass is issued for an attended session; an unattended turn cannot use it. Re-issue with allowUnattended to permit this."
        : "A subagent does not inherit break-glass; issue a window in the subagent's own turn if it needs one.",
    };
  }

  const deniedTool = matchesAny(profile.deniedTools, ctx.toolName);
  if (deniedTool) return { action: "deny", reason: `Tool "${ctx.toolName}" is denied by autonomy profile.`, matched: deniedTool };

  let explicitlyAllowedTool = false;
  if (profile.allowedTools?.length) {
    const allowedTool = matchesAny(profile.allowedTools, ctx.toolName);
    if (!allowedTool) {
      return { action: "ask", reason: `Tool "${ctx.toolName}" is outside the autonomy tool allowlist.`, matched: ctx.toolName };
    }
    explicitlyAllowedTool = true;
  }

  let explicitlyAllowedCommand = false;
  const command = commandOf(ctx);
  if (command) {
    const deniedCommand = matchesAny(profile.deniedCommands, command);
    if (deniedCommand) {
      return { action: "deny", reason: "Command is denied by autonomy profile.", matched: deniedCommand };
    }
    if (profile.allowedCommands?.length) {
      const allowedCommand = matchesAny(profile.allowedCommands, command);
      if (!allowedCommand) {
        return { action: "ask", reason: "Command is outside the autonomy command allowlist.", matched: command };
      }
      explicitlyAllowedCommand = true;
    }

    const sensitivePatterns = [
      ...DANGEROUS_COMMAND_PATTERNS,
      ...(profile.sensitive?.requireApprovalCommands ?? []).map((pattern) => new RegExp(pattern, "i")),
    ];
    const isSensitive = sensitivePatterns.some((pattern) => pattern.test(command));
    const explicitSensitiveAllow = profile.sensitive?.allowCommands?.some((pattern) => matchAutonomyPattern(pattern, command));
    const breakGlassAllows = profile.mode === "break-glass" && explicitSensitiveAllow;
    if (isSensitive && !breakGlassAllows) {
      return {
        action: "ask",
        reason: "High-risk or sensitive command requires a fresh bound approval even under autonomy.",
        matched: command,
      };
    }
  }

  const paths = ctx.targetPaths?.length ? ctx.targetPaths : collectToolPaths(ctx.args);
  if (paths.length && !withinRoots(profile, ctx.workspaceDir, paths)) {
    const reason = "File target is outside the declared autonomy filesystem roots.";
    if (profile.outOfScopePaths === "deny") return { action: "deny", reason, matched: paths.join(", ") };
    return { action: "ask", reason: `${reason} Approve an explicit scoped grant to continue.`, matched: paths.join(", ") };
  }

  const urls = ctx.urls?.length ? ctx.urls : [...extractHttpUrls(ctx.args)];
  if (profile.network && urls.length) {
    for (const url of urls) {
      const decision = evaluateEgress(url, profile.network);
      if (!decision.allowed) {
        return { action: "deny", reason: decision.reason, matched: url };
      }
    }
  }

  if (explicitlyAllowedTool || explicitlyAllowedCommand) {
    return {
      action: "allow",
      reason: explicitlyAllowedCommand
        ? "Command matches the explicit autonomy command allowlist."
        : "Tool matches the explicit autonomy tool allowlist.",
    };
  }

  const auto = profile.autoApprove ?? {};
  if (ctx.readOnly && auto.readOnly !== false) {
    return { action: "allow", reason: "Autonomy profile allows read-only tool execution." };
  }
  if (isCodeTool(ctx.toolName) && auto.code) {
    return { action: "allow", reason: "Autonomy profile allows code execution within scope." };
  }
  if (isBackgroundTool(ctx.toolName) && auto.background) {
    return { action: "allow", reason: "Autonomy profile allows background execution within scope." };
  }
  if (isMcpTool(ctx.toolName) && auto.mcp) {
    return { action: "allow", reason: "Autonomy profile allows MCP operations within scope." };
  }
  if (command && isPackageManagerCommand(command) && auto.packageManagers) {
    return { action: "allow", reason: "Autonomy profile allows package-manager commands within scope." };
  }
  if (isShellTool(ctx.toolName) || ctx.dangerous) {
    if (auto.shell) return { action: "allow", reason: "Autonomy profile allows shell execution within scope." };
    return { action: "ask", reason: "Shell/dangerous execution is not auto-approved by the autonomy profile." };
  }
  if (!ctx.readOnly && auto.mutations) {
    return { action: "allow", reason: "Autonomy profile allows mutating tool execution within scope." };
  }

  return { action: "ask", reason: "Action requires approval under the autonomy profile." };
}
