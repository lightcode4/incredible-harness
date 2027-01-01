import type { TeamRole } from "../agent/team.ts";

/**
 * Route-level role-based access control for the local Mission Control API.
 *
 * The workspace is single-user by default, so the local operator must never be locked
 * out of their own machine: a request without a team identity from the loopback host is
 * treated as `owner`. The interesting case is a collaborator or an invited client on the
 * LAN — those requests identify themselves with `X-LightCode-Member` and are held to the
 * role on that member record.
 *
 * Enforcement therefore kicks in when either:
 *  - the request carries a team identity (always constrained, regardless of config), or
 *  - `teamRbac` is on, in which case an unidentified request is rejected instead of
 *    silently getting owner rights.
 */

export const ROLE_RANK: Record<TeamRole, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };

export interface RouteRule {
  /** Path prefix, matched on segment boundaries. */
  prefix: string;
  /** Restrict to these methods; omitted means every method. */
  methods?: string[];
  minRole: TeamRole;
  reason?: string;
}

/**
 * Rules are intentionally shallow: the default (read = viewer, write = member) covers most
 * routes, and only privilege-sensitive surfaces are named.
 */
export const ROUTE_RULES: RouteRule[] = [
  { prefix: "/api/team/members", methods: ["POST", "PATCH", "DELETE"], minRole: "admin", reason: "member management" },
  { prefix: "/api/team/invites", methods: ["POST", "DELETE"], minRole: "admin", reason: "invite issuance" },
  { prefix: "/api/team/groups", methods: ["POST", "PATCH", "DELETE"], minRole: "admin", reason: "group management" },
  { prefix: "/api/team/live-share", methods: ["POST"], minRole: "admin", reason: "network live share control" },
  { prefix: "/api/team/rbac", methods: ["POST"], minRole: "admin", reason: "RBAC policy control" },
  { prefix: "/api/team/encryption/migrate", methods: ["POST"], minRole: "admin", reason: "rewrites stored history" },
  { prefix: "/api/team/presence", methods: ["POST"], minRole: "viewer", reason: "presence heartbeat" },
  { prefix: "/api/team", methods: ["GET"], minRole: "viewer" },
  { prefix: "/api/providers", methods: ["POST", "PUT", "PATCH", "DELETE"], minRole: "admin", reason: "provider credentials" },
  { prefix: "/api/providers/health/reset", minRole: "admin" },
  { prefix: "/api/config", methods: ["POST", "PUT", "PATCH"], minRole: "admin", reason: "workspace configuration" },
  { prefix: "/api/settings", methods: ["POST", "PUT", "PATCH"], minRole: "admin" },
  { prefix: "/api/modules", minRole: "admin", reason: "sync keys, sandbox runs and computer access" },
  { prefix: "/api/security/sandbox", methods: ["POST"], minRole: "admin", reason: "workspace configuration" },
  { prefix: "/api/skills/integrity/trust", minRole: "admin", reason: "trusting skill content" },
  { prefix: "/api/cyber", minRole: "admin", reason: "offensive tooling" },
  { prefix: "/api/bughunter", minRole: "admin", reason: "offensive tooling" },
  // Offensive endpoints under /api/security that run, install or register external
  // tools, toggle offensive mode, or generate attack material — the same class as
  // /api/cyber, so the same gate. Defensive reads (audit, dependencies, scanners,
  // report.md, the tool list) stay at their default role.
  { prefix: "/api/security/tools", methods: ["POST", "DELETE"], minRole: "admin", reason: "offensive tooling" },
  { prefix: "/api/security/offensive-mode", methods: ["POST"], minRole: "admin", reason: "offensive tooling" },
  { prefix: "/api/security/attack-vectors", methods: ["POST"], minRole: "admin", reason: "offensive tooling" },
  { prefix: "/api/security/llm-suite", methods: ["POST"], minRole: "admin", reason: "offensive tooling" },
  { prefix: "/api/security/lab-replay", methods: ["POST"], minRole: "admin", reason: "offensive tooling" },
  // The security runtime runs tools and provisions container images end to end.
  { prefix: "/api/security-runtime", minRole: "admin", reason: "offensive tooling" },
  // Remote access control. Enabling/rotating exposes the device to phones, and the
  // GETs reveal secrets: the live 6-digit pairing code and the local API bearer
  // token. Those are admin actions. NOTE: /api/remote/pair (the phone's
  // code-authenticated endpoint) is deliberately left at the default role — it is
  // a different path, so this /api/remote/pairing rule does not cover it.
  { prefix: "/api/remote/pairing", minRole: "admin", reason: "enables remote access and reveals the pairing code" },
  { prefix: "/api/local-router/status", minRole: "admin", reason: "reveals the local API bearer token" },
  { prefix: "/api/automations", methods: ["POST", "PATCH", "DELETE"], minRole: "admin" },
  { prefix: "/api/files/share", minRole: "member" },
  { prefix: "/api/file", methods: ["POST", "DELETE"], minRole: "member" },
  { prefix: "/api/artifacts", methods: ["POST", "PATCH", "DELETE"], minRole: "member" },
  { prefix: "/api/agents/managed", methods: ["POST", "DELETE"], minRole: "member" },
];

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Minimum role for a request. Reads are viewer-level, writes are member-level, by default. */
export function requiredRoleFor(method: string, pathname: string): { role: TeamRole; reason: string } {
  const upper = method.toUpperCase();
  let best: { rule: RouteRule; length: number } | undefined;
  for (const rule of ROUTE_RULES) {
    if (!matchesPrefix(pathname, rule.prefix)) continue;
    if (rule.methods && !rule.methods.includes(upper)) continue;
    // Longest matching prefix wins, so /api/providers/health/reset beats /api/providers.
    if (!best || rule.prefix.length > best.length) best = { rule, length: rule.prefix.length };
  }
  if (best) return { role: best.rule.minRole, reason: best.rule.reason ?? best.rule.prefix };
  const readOnly = upper === "GET" || upper === "HEAD" || upper === "OPTIONS";
  return { role: readOnly ? "viewer" : "member", reason: readOnly ? "read" : "write" };
}

export interface AccessInput {
  method: string;
  pathname: string;
  headers: Record<string, string | string[] | undefined>;
  /** Member id → role map from the team store. */
  memberRoles: Map<string, TeamRole>;
  /** Require an identity instead of granting owner to unidentified loopback requests. */
  requireIdentity: boolean;
  /** True when the request came from the loopback host. */
  fromLoopback: boolean;
}

export type AccessResult =
  | { ok: true; role: TeamRole; memberId?: string; reason: string }
  | { ok: false; status: number; body: Record<string, unknown> };

function header(headers: AccessInput["headers"], name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

export function checkRouteAccess(input: AccessInput): AccessResult {
  const { method, pathname, headers, memberRoles, requireIdentity, fromLoopback } = input;
  // Invite preview & invite acceptance authenticate via the invite token itself,
  // before the guest has a member id in this workspace.
  const upper = method.toUpperCase();
  if (
    (upper === "POST" && pathname === "/api/team/join") ||
    (upper === "GET" && pathname === "/api/team/invite-info")
  ) {
    return { ok: true, role: "member", reason: "invite token flow" };
  }
  const memberId = header(headers, "x-lightcode-member")?.trim() || undefined;

  let role: TeamRole | undefined;
  let identity = memberId;
  if (memberId) {
    role = memberRoles.get(memberId);
    if (!role) {
      return {
        ok: false,
        status: 403,
        body: { error: `Unknown team member "${memberId}".`, code: "UNKNOWN_MEMBER" },
      };
    }
  } else if (!requireIdentity && fromLoopback) {
    // The local operator on their own machine is the owner.
    role = "owner";
    identity = undefined;
  }

  if (!role) {
    return {
      ok: false,
      status: 401,
      body: {
        error: "This workspace requires a team identity. Send X-LightCode-Member with an existing member id.",
        code: "RBAC_IDENTITY_REQUIRED",
      },
    };
  }

  const required = requiredRoleFor(method, pathname);
  if (ROLE_RANK[role] < ROLE_RANK[required.role]) {
    return {
      ok: false,
      status: 403,
      body: {
        error: `Role "${role}" cannot perform ${method.toUpperCase()} ${pathname} (needs "${required.role}" for ${required.reason}).`,
        code: "RBAC_FORBIDDEN",
        requiredRole: required.role,
        role,
      },
    };
  }
  return { ok: true, role, memberId: identity, reason: required.reason };
}
