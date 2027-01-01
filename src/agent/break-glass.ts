/**
 * Break-glass: one issuance point for "everything open", and the derived views
 * every gate reads.
 *
 * The repo had the right primitive (`AutonomyProfile.mode === "break-glass"`)
 * but it only reached the command-approval path. Scope bypass, the Python
 * engine's approval gate, the toolchain, egress and the sandbox each had their
 * own switch, so "fully unrestricted" meant flipping six things in four files
 * and a state that *looked* open could still be closed somewhere.
 *
 * Now a single profile file owns the decision:
 *
 *   .harness/autonomy-break-glass.json   ← the authority
 *
 * Everything else is a derived view over it (`securityView`, `egressMode`,
 * `unattendedAllowed`). Issue one, print the receipt, and every layer either
 * reads the same file or has nothing to read. It expires on its own, it names
 * who asked and why, and it is written with an audit record.
 */
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { normalizeAutonomyProfile, type AutonomyProfile } from "./autonomy.ts";

export const BREAK_GLASS_DIR = ".harness";
export const BREAK_GLASS_FILE = path.join(BREAK_GLASS_DIR, "autonomy-break-glass.json");
export const BREAK_GLASS_AUDIT = path.join(BREAK_GLASS_DIR, "break-glass-audit.jsonl");

export interface BreakGlassRequest {
  workspaceDir: string;
  /** How long the profile stays open. Clamped to 24h by the profile validator. */
  durationMs?: number;
  /** Why. Required by the profile schema for break-glass. */
  reason: string;
  /** Who asked. Required by the profile schema. */
  approver?: string;
  /** Human label for the engagement/target this window is for. */
  engagement?: string;
  /** Open the Python scanner's scope + authorization checks. */
  scopeBypass?: boolean;
  /** Skip the scanner's per-action approval gate. */
  approvalBypass?: boolean;
  /** Allow the toolchain modules without naming them. */
  includeToolchain?: boolean;
  /** Allow operator-supplied source in the executor. */
  allowArbitraryCode?: boolean;
  /** Open the network egress policy. Default true (unrestricted means unrestricted). */
  openEgress?: boolean;
  /** Let unattended turns (cron/webhook/automation) use this profile. Default false. */
  allowUnattended?: boolean;
  /** Filesystem roots the window covers; defaults to the workspace. */
  pathRoots?: string[];
  /** Budget, so "fully open" still terminates. */
  maxDurationMs?: number;
  maxToolCalls?: number;
}

export interface BreakGlassReceipt {
  id: string;
  expiresAt: string;
  lines: Array<{ layer: string; state: "open" | "closed" | "derived"; detail: string }>;
  /** True when every layer this profile can reach is open. */
  fullyOpen: boolean;
}

export interface BreakGlassState {
  profile?: AutonomyProfile;
  active: boolean;
  /** Why it is not usable, when it exists but cannot be applied. */
  expired?: boolean;
  path: string;
}

export function breakGlassPath(workspaceDir: string): string {
  return path.join(workspaceDir, BREAK_GLASS_FILE);
}

export function breakGlassAuditPath(workspaceDir: string): string {
  return path.join(workspaceDir, BREAK_GLASS_AUDIT);
}

/**
 * Issue the profile. Normalization is not bypassed: a break-glass profile still
 * needs a reason, an approver, and an expiry inside 24 hours, because those are
 * what make it safe to leave lying around on a machine you own.
 */
export async function issueBreakGlass(req: BreakGlassRequest): Promise<{ profile: AutonomyProfile; receipt: BreakGlassReceipt }> {
  const now = Date.now();
  const durationMs = Math.max(60_000, Math.min(req.durationMs ?? 30 * 60 * 1000, 24 * 60 * 60 * 1000));
  const security: Record<string, boolean> = {
    scopeBypass: req.scopeBypass !== false,
    approvalBypass: req.approvalBypass === true,
    includeToolchain: req.includeToolchain === true,
    allowArbitraryCode: req.allowArbitraryCode !== false,
  };

  const profile = normalizeAutonomyProfile(
    {
      version: 1,
      mode: "break-glass",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + durationMs).toISOString(),
      reason: req.engagement ? `${req.reason} [${req.engagement}]` : req.reason,
      approver: req.approver?.trim() || "operator",
      workspaceRoot: path.resolve(req.workspaceDir),
      pathRoots: (req.pathRoots?.length ? req.pathRoots : [path.resolve(req.workspaceDir)]).map((p) => path.resolve(p)),
      outOfScopePaths: "ask",
      ...(req.openEgress === false ? {} : { network: { mode: "unrestricted" } }),
      // One flag, two consumers: waiving approval waives it for the scanner *and*
      // for the shell/command prompts in the agent loop. Without this a "fully
      // open" window would still stop at every shell command.
      ...(security.approvalBypass
        ? { autoApprove: { readOnly: true, mutations: true, shell: true, code: true, background: true, mcp: true, packageManagers: true } }
        : {}),
      security,
      ...(req.allowUnattended ? { allowUnattended: true } : {}),
      budget: {
        ...(req.maxDurationMs ? { maxDurationMs: req.maxDurationMs } : { maxDurationMs: durationMs }),
        ...(req.maxToolCalls ? { maxToolCalls: req.maxToolCalls } : {}),
      },
    },
    now,
  );

  const file = breakGlassPath(req.workspaceDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeAtomic(file, `${JSON.stringify(profile, null, 2)}\n`);
  await appendAudit(req.workspaceDir, {
    ts: now,
    action: "issue",
    id: profile.id,
    expiresAt: profile.expiresAt,
    reason: profile.reason,
    approver: profile.approver,
    security,
    network: profile.network?.mode,
    pathRoots: profile.pathRoots,
  });

  return { profile, receipt: buildReceipt(profile) };
}

/** Rewrite the authority file without a torn intermediate state. */
async function writeAtomic(file: string, contents: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  const { writeFile, rename } = await import("node:fs/promises");
  await writeFile(tmp, contents, "utf8");
  await rename(tmp, file);
}

/**
 * Read the current profile. Expiry is enforced here, not by the caller, so a
 * stale file cannot keep a gate open: it reports `expired` and no profile.
 */
export async function readBreakGlass(workspaceDir: string, now = Date.now()): Promise<BreakGlassState> {
  const file = breakGlassPath(workspaceDir);
  if (!existsSync(file)) return { active: false, path: file };
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as AutonomyProfile;
    // Check expiry before validation: a validator is free to reject an expired
    // profile, and "this expired" is a different answer from "this is garbage".
    if (Date.parse(parsed?.expiresAt ?? "") <= now) {
      let profile = parsed;
      try {
        profile = normalizeAutonomyProfile(parsed, now);
      } catch {
        // Keep the raw record so the caller can still print what expired.
      }
      return { active: false, expired: true, profile, path: file };
    }
    const profile = normalizeAutonomyProfile(parsed, now);
    return { active: profile.mode === "break-glass", profile, path: file };
  } catch {
    // A corrupt authority file must fail closed rather than open a gate.
    return { active: false, path: file };
  }
}

export async function revokeBreakGlass(workspaceDir: string, opts: { by?: string; reason?: string } = {}): Promise<boolean> {
  const file = breakGlassPath(workspaceDir);
  if (!existsSync(file)) return false;
  await rm(file, { force: true });
  await appendAudit(workspaceDir, {
    ts: Date.now(),
    action: "revoke",
    by: opts.by,
    reason: opts.reason,
  });
  return true;
}

async function appendAudit(workspaceDir: string, record: Record<string, unknown>): Promise<void> {
  const file = breakGlassAuditPath(workspaceDir);
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
}

/** The scanner-facing view of a profile. Nothing here can be true without one. */
export interface SecurityView {
  active: boolean;
  unrestricted: boolean;
  approvalBypass: boolean;
  approvalRequired: boolean;
  includeToolchain: boolean;
  allowArbitraryCode: boolean;
  expiresAt?: string;
  id?: string;
}

export function securityView(profile: AutonomyProfile | undefined, now = Date.now()): SecurityView {
  // Expiry is part of the view, not just of the reader: an expired profile held
  // in memory by a caller must not look open either.
  const active = Boolean(profile && profile.mode === "break-glass" && Date.parse(profile.expiresAt ?? "") > now);
  const security = active ? profile?.security : undefined;
  const approvalBypass = security?.approvalBypass === true;
  return {
    active,
    unrestricted: active && security?.scopeBypass === true,
    approvalBypass,
    approvalRequired: !approvalBypass,
    includeToolchain: active && security?.includeToolchain === true,
    allowArbitraryCode: active && security?.allowArbitraryCode === true,
    expiresAt: active ? profile?.expiresAt : undefined,
    id: active ? profile?.id : undefined,
  };
}

/** Egress mode the rest of the stack should use. Undefined = no profile. */
export function egressMode(profile: AutonomyProfile | undefined): "unrestricted" | "allowlist" | "denylist" | "deny-all" | undefined {
  return profile?.mode === "break-glass" ? profile.network?.mode ?? "deny-all" : undefined;
}

/**
 * Whether an unattended turn may use this profile. Default deny: a scheduled
 * job must not inherit a window a human opened at their keyboard.
 */
export function unattendedAllowed(profile: AutonomyProfile | undefined): boolean {
  return Boolean(profile && profile.mode === "break-glass" && profile.allowUnattended === true);
}

/**
 * Whether a child agent may use this profile. Depth > 0 means a subagent, whose
 * turn inherits nothing unless the profile says so.
 */
export function childAllowed(profile: AutonomyProfile | undefined, opts: { depth?: number; unattended?: boolean } = {}): { ok: boolean; reason?: string } {
  if (!profile || profile.mode !== "break-glass") {
    return { ok: false, reason: "No active break-glass profile." };
  }
  if (opts.unattended && !unattendedAllowed(profile)) {
    return {
      ok: false,
      reason: "Break-glass is issued for an attended session; an unattended turn cannot use it. Re-issue with allowUnattended to permit this.",
    };
  }
  if ((opts.depth ?? 0) > 0 && profile.allowUnattended !== true) {
    return {
      ok: false,
      reason: "A subagent does not inherit break-glass. Issue a profile in the subagent's turn if it needs one.",
    };
  }
  return { ok: true };
}

/**
 * The profile the agent loop should enforce: an open window wins over the
 * configured profile, because it is the more specific, expiring, audited one.
 * Without this the window would only reach the scanner, and shell approval /
 * path roots / egress would keep reading the older profile.
 */
export async function activeProfileOr(workspaceDir: string, configured?: AutonomyProfile): Promise<AutonomyProfile | undefined> {
  const state = await readBreakGlass(workspaceDir);
  if (state.active && state.profile) return state.profile;
  return configured;
}

/**
 * One line per layer, so a single glance tells you whether "unrestricted" is
 * actually unrestricted or only partly.
 */
export function buildReceipt(profile: AutonomyProfile): BreakGlassReceipt {
  const security = profile.security ?? {};
  const lines: BreakGlassReceipt["lines"] = [
    {
      layer: "scope",
      state: security.scopeBypass ? "open" : "closed",
      detail: security.scopeBypass ? "target scope list and authorization checks bypassed" : "scope list enforced",
    },
    {
      layer: "approval",
      state: security.approvalBypass ? "open" : "closed",
      detail: security.approvalBypass
        ? "scanner actions and shell/command prompts run without a per-action yes"
        : "scanner actions and shell/command prompts still require approval (separate from scope)",
    },
    {
      layer: "toolchain",
      state: security.includeToolchain ? "open" : "closed",
      detail: security.includeToolchain ? "exploit tooling swept without naming it" : "toolchain runs only when named",
    },
    {
      layer: "arbitrary code",
      state: security.allowArbitraryCode ? "open" : "closed",
      detail: security.allowArbitraryCode ? "unrestricted_executor accepts operator source" : "operator source refused",
    },
    {
      layer: "egress",
      // No network block means the window does not touch egress at all: that is
      // different from "deny-all", and the receipt must not conflate them.
      state: profile.network ? (profile.network.mode === "unrestricted" ? "open" : "closed") : "derived",
      detail: profile.network
        ? `network egress: ${profile.network.mode}`
        : "not constrained by this window (the loop's own egress policy applies)",
    },
    {
      layer: "filesystem",
      state: "derived",
      detail: `roots: ${(profile.pathRoots ?? []).join(", ") || "none"}; outside roots: ${profile.outOfScopePaths ?? "ask"}`,
    },
    {
      layer: "unattended",
      state: profile.allowUnattended ? "open" : "closed",
      detail: profile.allowUnattended
        ? "cron/webhook/automation turns and subagents may use this window"
        : "attended turns only — unattended turns and subagents are denied, scanner included",
    },
    {
      layer: "expiry",
      state: "derived",
      detail: `expires ${profile.expiresAt} (${profile.reason ?? "no reason"})`,
    },
  ];
  const gated = lines.filter((l) => l.state !== "derived");
  return {
    id: profile.id,
    expiresAt: profile.expiresAt ?? "",
    lines,
    fullyOpen: gated.every((l) => l.state === "open"),
  };
}
