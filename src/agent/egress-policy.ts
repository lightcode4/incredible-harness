import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { EgressPolicy as ToolEgressPolicy, ToolContext, ToolOutput } from "./types.ts";

export type EgressMode = "unrestricted" | "allowlist" | "denylist" | "deny-all";
export type EgressErrorCode =
  | "EGRESS_DENIED"
  | "EGRESS_INVALID_URL"
  | "EGRESS_SCHEME_DENIED"
  | "EGRESS_GRANT_INVALID"
  | "EGRESS_GRANT_NOT_FOUND"
  | "EGRESS_GRANT_STORE_CORRUPT";

export type EgressPolicy = ToolEgressPolicy;

export interface EgressGrant {
  id: string;
  sessionId: string;
  kind: "allow" | "deny";
  domains: string[];
  endpoints: string[];
  ports: number[];
  allowLocal: boolean;
  allowNonHttpSchemes: boolean;
  reason?: string;
  approvedBy?: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
}

export interface IssueEgressGrantInput {
  sessionId: string;
  kind?: "allow" | "deny";
  domains?: string[];
  endpoints?: string[];
  ports?: number[];
  allowLocal?: boolean;
  allowNonHttpSchemes?: boolean;
  /** If true, this grant may cover private/local addresses. Scoped grants match their host directly. */
  expiresInMs?: number;
  reason?: string;
  approvedBy?: string;
  now?: number;
}

export type EgressDecision =
  | { allowed: true; url: URL }
  | { allowed: false; code: EgressErrorCode; reason: string; url?: URL };

export class EgressPolicyError extends Error {
  readonly code: EgressErrorCode;
  readonly url?: string;

  constructor(code: EgressErrorCode, message: string, url?: string) {
    super(message);
    this.name = "EgressPolicyError";
    this.code = code;
    this.url = url;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "localhost.localdomain"]);
const SHARED_STORE_CACHE = new Map<string, EgressGrantStore>();

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

function normalizeDomain(value: string): string {
  const withoutScheme = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  return normalizeHost(withoutScheme.split("/")[0]?.split("?")[0]?.split("#")[0] ?? value);
}

function hostMatches(hostname: string, pattern: string): boolean {
  const host = normalizeHost(hostname);
  const wanted = normalizeDomain(pattern);
  if (!wanted) return false;
  if (host === wanted) return true;
  return wanted.startsWith(".") ? host.endsWith(wanted) : host.endsWith(`.${wanted}`);
}

function isLocalAddress(hostname: string): boolean {
  if (LOCAL_HOSTS.has(hostname)) return true;
  if (hostname.startsWith("[::1]") || hostname === "::1") return true;
  if (hostname.startsWith("127.")) return true;
  if (hostname.startsWith("10.")) return true;
  if (/^192\.168\./.test(hostname)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)) return true;
  if (hostname.startsWith("169.254.")) return true;
  if (hostname.startsWith("fe80:")) return true;
  return false;
}

function endpointMatches(url: URL, endpoint: string): boolean {
  const normalized = endpoint.trim().toLowerCase();
  const portMatch = normalized.match(/^\[?([^\]]+)\]?:(\d+)$/);
  if (portMatch) {
    const [, host, port] = portMatch;
    return (
      hostMatches(url.hostname, host ?? "") &&
      Number(port) === Number(url.port || (url.protocol === "https:" ? 443 : 80))
    );
  }
  return hostMatches(url.hostname, normalized);
}

function validateHost(value: string): string {
  const normalized = normalizeDomain(value);
  if (!normalized) throw new EgressPolicyError("EGRESS_GRANT_INVALID", "Egress host/domain is empty.");
  try {
    new URL(`http://${normalized}`);
  } catch {
    throw new EgressPolicyError("EGRESS_GRANT_INVALID", `Invalid egress host or domain: ${value}`);
  }
  return normalized;
}

function validateEndpoint(value: string): string {
  const raw = value.trim().toLowerCase();
  const match = raw.match(/^\[?([^\]]+)\]?:(\d+)$/);
  const host = normalizeDomain(match?.[1] ?? raw);
  validateHost(host);
  if (match?.[2]) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new EgressPolicyError("EGRESS_GRANT_INVALID", `Invalid egress port in endpoint: ${value}`);
    }
    return `${host}:${port}`;
  }
  return host;
}

function normalizeStringArray(values: string[] | undefined, validator: (value: string) => string): string[] {
  if (!values) return [];
  return [...new Set(values.map((value) => validator(value)).filter(Boolean))];
}

function clampTtl(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 24 * 60 * 60 * 1000;
  return Math.min(30 * 24 * 60 * 60 * 1000, Math.max(1_000, Math.floor(value)));
}

/** Evaluate a URL against an explicit egress policy. */
export function evaluateEgress(urlValue: string, policy: EgressPolicy | undefined): EgressDecision {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return { allowed: false, code: "EGRESS_INVALID_URL", reason: `Invalid URL: ${urlValue}` };
  }

  if (!policy || policy.mode === "unrestricted") return { allowed: true, url };
  if (policy.mode === "deny-all") {
    return {
      allowed: false,
      code: "EGRESS_DENIED",
      reason: `Network egress is denied for this session (${url.hostname}).`,
      url,
    };
  }

  const deniedDomain = (policy.deniedDomains ?? []).some((domain) => hostMatches(url.hostname, domain));
  const deniedEndpoint = (policy.deniedEndpoints ?? []).some((endpoint) => endpointMatches(url, endpoint));
  if (deniedDomain || deniedEndpoint) {
    return {
      allowed: false,
      code: "EGRESS_DENIED",
      reason: `Egress to "${url.hostname}" is explicitly denied by an egress grant.`,
      url,
    };
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    if (policy.allowNonHttpSchemes === true) return { allowed: true, url };
    return {
      allowed: false,
      code: "EGRESS_SCHEME_DENIED",
      reason: `URL scheme "${url.protocol}" is not allowed by the egress policy.`,
      url,
    };
  }

  if (isLocalAddress(url.hostname)) {
    if (policy.allowLocal === true) {
      return { allowed: true, url };
    }
    const explicitLocalDomain = (policy.allowedDomains ?? []).some((domain) => hostMatches(url.hostname, domain));
    const explicitLocalEndpoint = (policy.allowedEndpoints ?? []).some((endpoint) => endpointMatches(url, endpoint));
    if (!explicitLocalDomain && !explicitLocalEndpoint) {
      return {
        allowed: false,
        code: "EGRESS_DENIED",
        reason: `Local/private network access to "${url.hostname}" requires an explicit grant.`,
        url,
      };
    }
  }

  const domainAllowed = (policy.allowedDomains ?? []).some((domain) => hostMatches(url.hostname, domain));
  const endpointAllowed = (policy.allowedEndpoints ?? []).some((endpoint) => endpointMatches(url, endpoint));
  const portAllowed =
    (policy.allowedPorts?.length ?? 0) > 0 &&
    policy.allowedPorts!.includes(Number(url.port || (url.protocol === "https:" ? 443 : 80)));
  const hasHostScope = (policy.allowedDomains?.length ?? 0) > 0 || (policy.allowedEndpoints?.length ?? 0) > 0;

  if (domainAllowed || endpointAllowed || (portAllowed && hasHostScope)) {
    return { allowed: true, url };
  }

  return {
    allowed: false,
    code: "EGRESS_DENIED",
    reason: `Egress to "${url.hostname}${url.port ? `:${url.port}` : ""}" is not in the active allowlist.`,
    url,
  };
}

/** Throw a typed policy error for tool call sites. */
export function assertEgressAllowed(urlValue: string, policy: EgressPolicy | undefined): URL {
  const decision = evaluateEgress(urlValue, policy);
  if (decision.allowed) return decision.url;
  throw new EgressPolicyError(decision.code, decision.reason, urlValue);
}

/** Fetch through the active tool-context egress policy. */
export async function fetchWithEgress(
  urlValue: string,
  ctx: ToolContext,
  init?: RequestInit,
): Promise<Response> {
  const url = assertEgressAllowed(urlValue, ctx.egressPolicy);
  return fetch(url, init);
}

/** Convert a typed egress rejection into the standard tool error contract. */
export function egressPolicyOutput(error: unknown): ToolOutput | null {
  if (!(error instanceof EgressPolicyError)) return null;
  return {
    content: error.message,
    isError: true,
    metadata: {
      code: error.code,
      url: error.url,
      retryable: false,
      hint: "Request an explicit network egress allowlist entry or session policy change.",
    },
  };
}

export function defaultEgressGrantPath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), ".harness", "chat-egress-grants.json");
}

export function getEgressGrantStore(workspaceDir: string, filePath?: string): EgressGrantStore {
  const resolved = filePath ? path.resolve(filePath) : defaultEgressGrantPath(workspaceDir);
  const existing = SHARED_STORE_CACHE.get(resolved);
  if (existing) return existing;
  const store = new EgressGrantStore(workspaceDir, resolved);
  SHARED_STORE_CACHE.set(resolved, store);
  return store;
}

export function clearEgressGrantStoreCache(): void {
  SHARED_STORE_CACHE.clear();
}

export class EgressGrantStore {
  private readonly filePath: string;
  private grants = new Map<string, EgressGrant>();
  private fileSignature = "";

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath = filePath ? path.resolve(filePath) : defaultEgressGrantPath(workspaceDir);
    this.load();
    this.refreshSignature();
  }

  issue(input: IssueEgressGrantInput): EgressGrant {
    this.reloadIfChanged();
    const sessionId = input.sessionId?.trim();
    if (!sessionId) throw new EgressPolicyError("EGRESS_GRANT_INVALID", "sessionId is required.");
    const kind = input.kind ?? "allow";
    if (kind !== "allow" && kind !== "deny") {
      throw new EgressPolicyError("EGRESS_GRANT_INVALID", "kind must be 'allow' or 'deny'.");
    }

    const domains = normalizeStringArray(input.domains, validateHost);
    const endpoints = normalizeStringArray(input.endpoints, validateEndpoint);
    const ports = [...new Set((input.ports ?? []).map((port) => Number(port)))].filter(
      (port) => Number.isInteger(port) && port >= 1 && port <= 65535,
    );
    if (!domains.length && !endpoints.length) {
      throw new EgressPolicyError(
        "EGRESS_GRANT_INVALID",
        "At least one domain or endpoint is required for an egress grant.",
      );
    }

    const now = input.now ?? Date.now();
    const grant: EgressGrant = {
      id: `egr_${randomBytes(12).toString("hex")}`,
      sessionId,
      kind,
      domains,
      endpoints,
      ports,
      allowLocal: input.allowLocal === true,
      allowNonHttpSchemes: input.allowNonHttpSchemes === true,
      reason: input.reason?.trim() || undefined,
      approvedBy: input.approvedBy?.trim() || undefined,
      createdAt: now,
      expiresAt: now + clampTtl(input.expiresInMs),
    };
    this.grants.set(grant.id, grant);
    this.persist();
    return { ...grant };
  }

  revoke(id: string, now = Date.now()): EgressGrant {
    this.reloadIfChanged();
    const grant = this.grants.get(id);
    if (!grant) {
      throw new EgressPolicyError("EGRESS_GRANT_NOT_FOUND", `Unknown egress grant ${id}.`, id);
    }
    grant.revokedAt = now;
    this.persist();
    return { ...grant };
  }

  list(sessionId?: string, now = Date.now()): EgressGrant[] {
    this.reloadIfChanged();
    this.prune(now);
    return [...this.grants.values()]
      .filter((grant) => !sessionId || grant.sessionId === sessionId)
      .map((grant) => ({
        ...grant,
        domains: [...grant.domains],
        endpoints: [...grant.endpoints],
        ports: [...grant.ports],
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  isGrantActive(id: string, sessionId: string, now = Date.now()): boolean {
    this.reloadIfChanged();
    const grant = this.grants.get(id);
    return Boolean(
      grant &&
        grant.sessionId === sessionId &&
        !grant.revokedAt &&
        grant.expiresAt > now,
    );
  }

  active(sessionId: string, now = Date.now()): EgressGrant[] {
    return this.list(sessionId, now).filter((grant) => !grant.revokedAt && grant.expiresAt > now);
  }

  grantIdsForUrl(sessionId: string, urlValue: string, now = Date.now()): string[] {
    const url = new URL(urlValue);
    return this.active(sessionId, now)
      .filter((grant) => grant.kind === "allow" && this.grantMatchesUrl(grant, url))
      .map((grant) => grant.id);
  }

  grantIdsForCall(sessionId: string, args: unknown, now = Date.now()): string[] {
    const urls = extractHttpUrls(args);
    const ids = new Set<string>();
    for (const url of urls) {
      for (const id of this.grantIdsForUrl(sessionId, url, now)) ids.add(id);
    }
    return [...ids].sort();
  }

  /** Create one minimal allow grant per URL that is not already covered. */
  provisionGrantsForCall(input: {
    sessionId: string;
    args: unknown;
    expiresInMs?: number;
    reason?: string;
    approvedBy?: string;
    now?: number;
  }): { urls: string[]; grantIds: string[]; createdGrants: EgressGrant[] } {
    const now = input.now ?? Date.now();
    const urls = [...extractHttpUrls(input.args)];
    const grantIds = new Set<string>();
    const createdGrants: EgressGrant[] = [];

    for (const urlValue of urls) {
      const url = new URL(urlValue);
      const existing = this.grantIdsForUrl(input.sessionId, urlValue, now);
      if (existing.length) {
        existing.forEach((id) => grantIds.add(id));
        continue;
      }

      const host = url.hostname.replace(/^\[|\]$/g, "");
      const port = url.port ? Number(url.port) : undefined;
      const grant = this.issue({
        sessionId: input.sessionId,
        kind: "allow",
        domains: [host],
        endpoints: port ? [`${host}:${port}`] : undefined,
        ports: port ? [port] : undefined,
        // The exact host/endpoint is sufficient for private addresses; the
        // broad local switch must not be enabled by a URL-derived grant.
        allowLocal: false,
        allowNonHttpSchemes: false,
        expiresInMs: input.expiresInMs,
        reason: input.reason ?? `Auto-provisioned destination grant for ${url.host}`,
        approvedBy: input.approvedBy,
        now,
      });
      createdGrants.push(grant);
      grantIds.add(grant.id);
    }

    return { urls, grantIds: [...grantIds].sort(), createdGrants };
  }

  policyFor(sessionId: string, base?: EgressPolicy, now = Date.now()): EgressPolicy | undefined {
    const grants = this.active(sessionId, now);
    if (!grants.length) return base;
    if (base?.mode === "deny-all") return base;

    const allow = grants.filter((grant) => grant.kind === "allow");
    const deny = grants.filter((grant) => grant.kind === "deny");
    const union = (values: string[] | undefined, extra: string[]): string[] | undefined => {
      const merged = [...new Set([...(values ?? []), ...extra])];
      return merged.length ? merged : undefined;
    };
    const ports = [...new Set([...(base?.allowedPorts ?? []), ...allow.flatMap((g) => g.ports)])];
    const hasAllowScope =
      allow.some((g) => g.domains.length || g.endpoints.length) ||
      Boolean(base?.allowedDomains?.length || base?.allowedEndpoints?.length);
    // A host-scoped grant's local/scheme opt-ins must not become global switches.
    // The specific host/endpoint matcher already permits that exact destination.
    const broadAllow = allow.filter((grant) => !grant.domains.length && !grant.endpoints.length);

    return {
      mode: hasAllowScope || base?.mode === "allowlist" ? "allowlist" : "denylist",
      allowedDomains: union(base?.allowedDomains, allow.flatMap((g) => g.domains)),
      allowedEndpoints: union(base?.allowedEndpoints, allow.flatMap((g) => g.endpoints)),
      allowedPorts: ports.length ? ports : undefined,
      deniedDomains: union(base?.deniedDomains, deny.flatMap((g) => g.domains)),
      deniedEndpoints: union(base?.deniedEndpoints, deny.flatMap((g) => g.endpoints)),
      allowLocal: base?.allowLocal === true || broadAllow.some((g) => g.allowLocal),
      allowNonHttpSchemes:
        base?.allowNonHttpSchemes === true ||
        broadAllow.some((g) => g.allowNonHttpSchemes),
    };
  }

  grantMatchesUrl(grant: EgressGrant, url: URL): boolean {
    if (grant.kind === "deny") {
      return (
        grant.domains.some((domain) => hostMatches(url.hostname, domain)) ||
        grant.endpoints.some((endpoint) => endpointMatches(url, endpoint))
      );
    }
    return evaluateEgress(url.toString(), {
      mode: "allowlist",
      allowedDomains: grant.domains,
      allowedEndpoints: grant.endpoints,
      allowedPorts: grant.ports,
      allowLocal: grant.allowLocal,
      allowNonHttpSchemes: grant.allowNonHttpSchemes,
    }).allowed;
  }

  private prune(now: number): void {
    let changed = false;
    for (const [id, grant] of this.grants) {
      if (grant.expiresAt <= now && !grant.revokedAt) {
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
      throw new EgressPolicyError(
        "EGRESS_GRANT_STORE_CORRUPT",
        `Cannot read egress grant store ${this.filePath}.`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new EgressPolicyError(
        "EGRESS_GRANT_STORE_CORRUPT",
        `Egress grant store ${this.filePath} is not valid JSON.`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new EgressPolicyError(
        "EGRESS_GRANT_STORE_CORRUPT",
        `Egress grant store ${this.filePath} must contain an array.`,
      );
    }

    const loaded = new Map<string, EgressGrant>();
    for (const item of parsed) {
      const grant = item as Partial<EgressGrant>;
      if (
        typeof grant.id !== "string" ||
        typeof grant.sessionId !== "string" ||
        (grant.kind !== "allow" && grant.kind !== "deny") ||
        !Array.isArray(grant.domains) ||
        !Array.isArray(grant.endpoints) ||
        typeof grant.createdAt !== "number"
      ) {
        throw new EgressPolicyError(
          "EGRESS_GRANT_STORE_CORRUPT",
          `Egress grant store ${this.filePath} contains an invalid grant.`,
        );
      }
      loaded.set(grant.id, grant as EgressGrant);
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
        // The original rename/write error is more useful.
      }
      throw error;
    }
  }
}

export function extractHttpUrls(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") {
    const matches = value.match(/https?:\/\/[^\s"'`<>\\)]+/gi) ?? [];
    for (const candidate of matches) {
      try {
        const url = new URL(candidate);
        if (url.protocol === "http:" || url.protocol === "https:") found.add(url.toString());
      } catch {
        // Ignore malformed embedded URLs; exact argument digest still binds approval.
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) extractHttpUrls(item, found);
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      extractHttpUrls(child, found);
    }
  }
  return found;
}
