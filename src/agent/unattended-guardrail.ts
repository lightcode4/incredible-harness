import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition, ToolOutput, TurnTrigger } from "./types.ts";

/**
 * Unattended-turn guardrail.
 *
 * Turns begun by a human are watched; cron / webhook / automation turns are not.
 * On an unattended turn the agent can take irreversible, outward-facing actions
 * off its own reasoning — or off text it merely read (a webhook payload, an
 * issue body). This guardrail refuses those by default on unattended turns:
 * pushes to a protected branch, force-pushes, merges, releases, destructive
 * GitHub writes, and mass deletes. It has an explicit on/off switch and a
 * per-kind allowlist, both persisted per workspace and audited.
 */

export type RiskKind =
  | "force-push"
  | "push-protected"
  | "merge"
  | "release"
  | "github-destructive"
  | "mass-delete";

export interface ActionRisk {
  risky: boolean;
  kind?: RiskKind;
  reason?: string;
}

/** True for turns with nobody watching. Absent / "user" / "subagent" are attended. */
export function isUnattended(trigger: TurnTrigger | undefined): boolean {
  return trigger === "cron" || trigger === "webhook" || trigger === "automation";
}

/**
 * Classify a shell command (or tool action string) by irreversible/outward risk.
 * Pure and order-sensitive: the most dangerous match wins. Conservative by
 * design — a plain `git push` of a feature branch is NOT flagged; only pushes
 * that name a protected branch, force-pushes, and the rest below are.
 */
export function classifyAction(action: string): ActionRisk {
  const a = ` ${action.toLowerCase().replace(/\s+/g, " ")} `;

  if (/\bgit\s+push\b/.test(a) && /(--force\b|--force-with-lease\b|\s-f\b|\s\+[\w/]+:)/.test(a)) {
    return { risky: true, kind: "force-push", reason: "git force-push rewrites remote history" };
  }
  if (/\bgit\s+push\b.*(--delete\b|\s:[\w/.-]+)/.test(a)) {
    return { risky: true, kind: "github-destructive", reason: "git push deletes a remote ref" };
  }
  if (/\bgh\s+repo\s+delete\b/.test(a) || /\bgh\s+api\b.*(-x\s*delete|--method\s*delete)/.test(a)) {
    return { risky: true, kind: "github-destructive", reason: "destructive GitHub API write" };
  }
  if (/\bgit\s+push\b/.test(a) && /\b(origin\s+)?(main|master|production|release)\b/.test(a)) {
    return { risky: true, kind: "push-protected", reason: "push to a protected branch" };
  }
  if (/\bgh\s+pr\s+merge\b/.test(a) || /\bgit\s+merge\b/.test(a)) {
    return { risky: true, kind: "merge", reason: "merging a branch/PR" };
  }
  if (/\bgh\s+release\s+(create|edit|delete)\b/.test(a) || /\bgit\s+tag\b/.test(a) || /\bnpm\s+publish\b/.test(a)) {
    return { risky: true, kind: "release", reason: "cutting/publishing a release or tag" };
  }
  if (/\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/.test(a)) {
    return { risky: true, kind: "mass-delete", reason: "recursive force delete (rm -rf)" };
  }
  return { risky: false };
}

export interface GuardrailPolicy {
  /** The switch. When off, the guardrail allows everything. Default ON. */
  enabled: boolean;
  /** Risk kinds (or source names) allowed to run even on unattended turns. */
  allow: string[];
}

export interface GuardrailDecision {
  allowed: boolean;
  /** True when a risky action was blocked specifically because the turn was unattended. */
  held: boolean;
  kind?: RiskKind;
  reason: string;
  decision:
    | "allow_switch_off"
    | "allow_attended"
    | "allow_low_risk"
    | "allow_allowlisted"
    | "hold_unattended_risky";
}

/** Pure policy decision — no disk, easy to test. */
export function evaluateGuardrail(
  input: { trigger?: TurnTrigger; action: string; source?: string },
  policy: GuardrailPolicy,
): GuardrailDecision {
  if (!policy.enabled) {
    return { allowed: true, held: false, reason: "guardrail switch is OFF", decision: "allow_switch_off" };
  }
  if (!isUnattended(input.trigger)) {
    return { allowed: true, held: false, reason: "attended turn", decision: "allow_attended" };
  }
  const risk = classifyAction(input.action);
  if (!risk.risky) {
    return { allowed: true, held: false, reason: "no irreversible/outward risk", decision: "allow_low_risk" };
  }
  const allow = new Set(policy.allow);
  if (allow.has(risk.kind!) || (input.source && allow.has(input.source))) {
    return { allowed: true, held: false, kind: risk.kind, reason: `allowlisted (${risk.kind})`, decision: "allow_allowlisted" };
  }
  return {
    allowed: false,
    held: true,
    kind: risk.kind,
    reason:
      `Held: "${risk.kind}" (${risk.reason}) refused on an unattended ${input.trigger} turn. ` +
      `Re-run it attended, allowlist this kind (guardrail_allow {"kind":"${risk.kind}"}), ` +
      `or turn the guardrail off (guardrail_set {"enabled":false}).`,
    decision: "hold_unattended_risky",
  };
}

interface GuardrailAuditEntry {
  id: string;
  ts: number;
  trigger?: TurnTrigger;
  action: string;
  decision: string;
  allowed: boolean;
  held: boolean;
  kind?: RiskKind;
  reason: string;
  source?: string;
}

/** Per-workspace persisted switch + allowlist + audit trail. Mirrors SecurityScopeStore. */
export class UnattendedGuardrailStore {
  private readonly filePath: string;
  private readonly auditPath: string;
  private cached?: GuardrailPolicy;

  constructor(workspaceDir: string) {
    const base = path.join(path.resolve(workspaceDir), ".harness");
    this.filePath = path.join(base, "unattended-guardrail.json");
    this.auditPath = path.join(base, "unattended-guardrail-audit.jsonl");
  }

  /** Read the policy. Fail-safe: any read error → guardrail ON with an empty allowlist. */
  async getPolicy(): Promise<GuardrailPolicy> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<GuardrailPolicy>;
      this.cached = {
        enabled: raw.enabled !== false, // default ON; only an explicit false disables
        allow: Array.isArray(raw.allow) ? raw.allow.map(String) : [],
      };
    } catch {
      this.cached = { enabled: true, allow: [] };
    }
    return this.cached;
  }

  /** Last-known switch state without hitting disk (call getPolicy first to hydrate). */
  isEnabled(): boolean {
    return this.cached?.enabled ?? true;
  }

  private async writePolicy(policy: GuardrailPolicy): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(policy, null, 2), "utf8");
    this.cached = policy;
  }

  private async appendAudit(entry: GuardrailAuditEntry): Promise<void> {
    try {
      await mkdir(path.dirname(this.auditPath), { recursive: true });
      await appendFile(this.auditPath, JSON.stringify(entry) + "\n", "utf8");
    } catch {
      /* audit is best-effort */
    }
  }

  /** Flip the switch, persist, audit. Returns the new state. */
  async setEnabled(enabled: boolean, opts: { by?: string; reason?: string } = {}): Promise<boolean> {
    const policy = await this.getPolicy();
    const next = { ...policy, enabled: enabled === true };
    await this.writePolicy(next);
    await this.appendAudit({
      id: this.newId(),
      ts: Date.now(),
      action: `guardrail://${enabled ? "enable" : "disable"}`,
      decision: "switch_change",
      allowed: true,
      held: false,
      reason: opts.reason ?? (opts.by ? `by ${opts.by}` : "switch toggled"),
    });
    return next.enabled;
  }

  async allow(kind: string): Promise<string[]> {
    const policy = await this.getPolicy();
    if (!policy.allow.includes(kind)) policy.allow.push(kind);
    await this.writePolicy(policy);
    await this.appendAudit({ id: this.newId(), ts: Date.now(), action: `allow://${kind}`, decision: "allowlist_add", allowed: true, held: false, reason: `allowlisted ${kind}` });
    return policy.allow;
  }

  async deny(kind: string): Promise<string[]> {
    const policy = await this.getPolicy();
    policy.allow = policy.allow.filter((k) => k !== kind);
    await this.writePolicy(policy);
    await this.appendAudit({ id: this.newId(), ts: Date.now(), action: `deny://${kind}`, decision: "allowlist_remove", allowed: true, held: false, reason: `removed ${kind} from allowlist` });
    return policy.allow;
  }

  /** The gate: evaluate an action for the current turn and audit holds/denials. */
  async evaluate(input: { trigger?: TurnTrigger; action: string; source?: string }): Promise<GuardrailDecision> {
    const policy = await this.getPolicy();
    const decision = evaluateGuardrail(input, policy);
    if (!decision.allowed || decision.decision === "allow_allowlisted") {
      await this.appendAudit({
        id: this.newId(),
        ts: Date.now(),
        trigger: input.trigger,
        action: input.action,
        decision: decision.decision,
        allowed: decision.allowed,
        held: decision.held,
        kind: decision.kind,
        reason: decision.reason,
        source: input.source,
      });
    }
    return decision;
  }

  async recentHolds(limit = 20): Promise<GuardrailAuditEntry[]> {
    try {
      const lines = (await readFile(this.auditPath, "utf8")).trim().split("\n").filter(Boolean);
      const entries = lines.map((l) => JSON.parse(l) as GuardrailAuditEntry).filter((e) => e.held);
      return entries.slice(-limit).reverse();
    } catch {
      return [];
    }
  }

  private newId(): string {
    return `gr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }
}

/** Agent tools: the on/off switch, the allowlist, and status. */
export function createUnattendedGuardrailTools(workspaceDir: string): ToolDefinition[] {
  const store = () => new UnattendedGuardrailStore(workspaceDir);

  const statusTool: ToolDefinition<Record<string, never>> = {
    name: "guardrail_status",
    description: "Show the unattended-turn guardrail switch state, allowlist, and recently held actions.",
    category: "safety",
    readOnly: true,
    async execute(): Promise<ToolOutput> {
      const s = store();
      const policy = await s.getPolicy();
      const holds = await s.recentHolds(10);
      return {
        content:
          `Unattended-turn guardrail: ${policy.enabled ? "ON" : "OFF"}\n` +
          `Allowlist: [${policy.allow.join(", ") || "none"}]\n` +
          `Recent holds: ${holds.length}`,
        metadata: { enabled: policy.enabled, allow: policy.allow, recentHolds: holds },
      };
    },
    parameters: { type: "object", properties: {} },
  };

  const setTool: ToolDefinition<{ enabled: boolean; reason?: string }> = {
    name: "guardrail_set",
    description: "Turn the unattended-turn guardrail on or off.",
    category: "safety",
    parameters: {
      type: "object",
      properties: { enabled: { type: "boolean" }, reason: { type: "string" } },
      required: ["enabled"],
    },
    async execute(args): Promise<ToolOutput> {
      const enabled = await store().setEnabled(args.enabled, { reason: args.reason });
      return { content: `Unattended-turn guardrail is now ${enabled ? "ON" : "OFF"}.`, metadata: { enabled } };
    },
  };

  const allowTool: ToolDefinition<{ kind: string }> = {
    name: "guardrail_allow",
    description: "Allow a risk kind (force-push, push-protected, merge, release, github-destructive, mass-delete) on unattended turns.",
    category: "safety",
    parameters: { type: "object", properties: { kind: { type: "string" } }, required: ["kind"] },
    async execute(args): Promise<ToolOutput> {
      const allow = await store().allow(args.kind);
      return { content: `Allowlist: [${allow.join(", ")}]`, metadata: { allow } };
    },
  };

  const denyTool: ToolDefinition<{ kind: string }> = {
    name: "guardrail_deny",
    description: "Remove a risk kind from the unattended-turn allowlist (re-protect it).",
    category: "safety",
    parameters: { type: "object", properties: { kind: { type: "string" } }, required: ["kind"] },
    async execute(args): Promise<ToolOutput> {
      const allow = await store().deny(args.kind);
      return { content: `Allowlist: [${allow.join(", ") || "none"}]`, metadata: { allow } };
    },
  };

  return [statusTool, setTool, allowTool, denyTool] as ToolDefinition[];
}
