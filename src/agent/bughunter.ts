import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { domainToASCII } from "node:url";
import type { ToolDefinition } from "./types.ts";

/* ── 1. Deterministic Fail-Closed Scope Engine ──────────────────────────── */

export interface ScopeRuleSet {
  name: string;
  inScope: string[];
  outOfScope: string[];
  seeds: string[];
  notes?: string;
  updatedAt: number;
}

export interface ScopeCheckResult {
  target: string;
  normalizedHost: string | null;
  inScope: boolean;
  decision: "allow" | "deny_explicit" | "deny_default" | "deny_invalid";
  matchedRule?: string;
  reason: string;
}

const ALLOWED_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out >>> 0;
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [net, prefixStr] = cidr.split("/");
  if (!net || !prefixStr || !/^\d{1,2}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return false;
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(net);
  if (ipInt === null || netInt === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

/**
 * Extracts and canonicalizes the target hostname while failing closed on
 * parser-differential ambiguity (backslashes in authority, control characters,
 * curl globbing braces/brackets, or non-HTTP/WS schemes).
 */
export function normalizeScopeHost(target: string): { host: string | null; error?: string } {
  const raw = String(target || "").trim();
  if (!raw) return { host: null, error: "Empty target." };

  const hasScheme = raw.includes("://");
  const candidate = hasScheme ? raw : `https://${raw}`;

  // Reject authority-level parser differentials before URL parsing
  const afterScheme = hasScheme ? raw.slice(raw.indexOf("://") + 3) : raw;
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;

  if (!rawAuthority) return { host: null, error: "Missing authority/host." };
  for (let i = 0; i < rawAuthority.length; i++) {
    const code = rawAuthority.charCodeAt(i);
    if (rawAuthority[i] === "\\" || code <= 0x20 || code === 0x7f) {
      return { host: null, error: "Rejected ambiguous authority character (backslash/whitespace/control)." };
    }
  }
  const hostPort = rawAuthority.includes("@") ? rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1) : rawAuthority;
  if (hostPort.includes("{") || hostPort.includes("}")) {
    return { host: null, error: "Rejected curl URL-globbing braces in authority." };
  }
  if ((hostPort.includes("[") || hostPort.includes("]")) && !/^\[[0-9a-fA-F:]+\](?::\d+)?$/.test(hostPort)) {
    return { host: null, error: "Rejected non-IPv6 bracket expression in authority." };
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { host: null, error: "Malformed URL or hostname." };
  }
  if (hasScheme && !ALLOWED_SCHEMES.has(parsed.protocol.toLowerCase())) {
    return { host: null, error: `Disallowed URL scheme: ${parsed.protocol}` };
  }

  let host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { host: null, error: "Could not resolve hostname." };

  // Strip IPv6 brackets if retained
  if (host.startsWith("[") && host.endsWith("]")) {
    return { host: host.slice(1, -1) };
  }

  // Canonicalize IDNA/Unicode hostnames to ASCII A-labels (fail closed if invalid)
  if (!/^[\x00-\x7f]+$/.test(host)) {
    const ascii = domainToASCII(host);
    if (!ascii) return { host: null, error: "Failed IDNA punycode canonicalization." };
    host = ascii.toLowerCase();
  }
  return { host };
}

function normalizePattern(rule: string): string {
  const noScheme = rule.trim().replace(/^https?:\/\//i, "").trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(noScheme)) return noScheme;
  return noScheme.replace(/\/.*$/, "").trim();
}

function matchesScopePattern(host: string, rawPattern: string): boolean {
  const trimmed = rawPattern.trim();
  if (!trimmed) return false;

  // Explicit regex: re:<pattern>
  if (trimmed.startsWith("re:")) {
    try {
      const rx = new RegExp(trimmed.slice(3), "i");
      return rx.test(host);
    } catch {
      return false;
    }
  }

  const pat = normalizePattern(trimmed).toLowerCase().replace(/\.$/, "");
  if (!pat) return false;

  // IPv4 CIDR
  if (pat.includes("/")) {
    return ipInCidr(host, pat);
  }

  // Wildcard subdomain (*.example.com matches sub.example.com, NOT bare example.com)
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(2);
    const asciiSuffix = /^[\x00-\x7f]+$/.test(suffix) ? suffix : domainToASCII(suffix).toLowerCase();
    if (!asciiSuffix) return false;
    return host.endsWith(`.${asciiSuffix}`) && host.length > asciiSuffix.length + 1;
  }

  // Exact apex or subdomain (example.com matches example.com AND api.example.com)
  const asciiPat = /^[\x00-\x7f]+$/.test(pat) ? pat : domainToASCII(pat).toLowerCase();
  if (!asciiPat) return false;
  return host === asciiPat || host.endsWith(`.${asciiPat}`);
}

/**
 * Deterministic, fail-closed scope evaluation (deny-wins, default-deny).
 */
export function evaluateScope(target: string, rules: Pick<ScopeRuleSet, "inScope" | "outOfScope">): ScopeCheckResult {
  const { host, error } = normalizeScopeHost(target);
  if (!host) {
    return {
      target,
      normalizedHost: null,
      inScope: false,
      decision: "deny_invalid",
      reason: error ?? "Invalid target host (fail-closed).",
    };
  }

  // Deny wins: check out-of-scope rules first
  for (const rule of rules.outOfScope ?? []) {
    if (matchesScopePattern(host, rule)) {
      return {
        target,
        normalizedHost: host,
        inScope: false,
        decision: "deny_explicit",
        matchedRule: rule,
        reason: `Explicitly excluded by out-of-scope rule "${rule}".`,
      };
    }
  }

  for (const rule of rules.inScope ?? []) {
    if (matchesScopePattern(host, rule)) {
      return {
        target,
        normalizedHost: host,
        inScope: true,
        decision: "allow",
        matchedRule: rule,
        reason: `Authorized by in-scope rule "${rule}".`,
      };
    }
  }

  return {
    target,
    normalizedHost: host,
    inScope: false,
    decision: "deny_default",
    reason: `Host "${host}" does not match any in-scope rule (default-deny).`,
  };
}

/**
 * Parses scope definitions from JSON, HackerOne/Bugcrowd CSV, or Markdown/newline lists.
 */
export function parseScopeText(raw: string, fallbackName = "default-engagement"): ScopeRuleSet {
  const text = String(raw || "").trim();
  const inScope = new Set<string>();
  const outOfScope = new Set<string>();
  const seeds = new Set<string>();
  let name = fallbackName;

  // 1. JSON format ({ name, in_scope/inScope, out_of_scope/outOfScope, seeds })
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.name === "string" && parsed.name.trim()) name = parsed.name.trim();
      const ins = (parsed.in_scope ?? parsed.inScope ?? []) as unknown[];
      const outs = (parsed.out_of_scope ?? parsed.outOfScope ?? []) as unknown[];
      const sds = (parsed.seeds ?? []) as unknown[];
      if (Array.isArray(ins)) ins.forEach((x) => typeof x === "string" && x.trim() && inScope.add(x.trim()));
      if (Array.isArray(outs)) outs.forEach((x) => typeof x === "string" && x.trim() && outOfScope.add(x.trim()));
      if (Array.isArray(sds)) sds.forEach((x) => typeof x === "string" && x.trim() && seeds.add(x.trim()));
      return {
        name,
        inScope: Array.from(inScope),
        outOfScope: Array.from(outOfScope),
        seeds: Array.from(seeds),
        updatedAt: Date.now(),
      };
    } catch {
      // fall through to line parser
    }
  }

  // 2. CSV (HackerOne / Bugcrowd export with identifier + eligible_for_submission / in_scope)
  const lines = text.split(/\r?\n/);
  const firstLine = (lines[0] ?? "").toLowerCase();
  if (firstLine.includes(",") && (firstLine.includes("identifier") || firstLine.includes("asset") || firstLine.includes("target"))) {
    const headers = firstLine.split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
    const idIdx = headers.findIndex((h) => h === "identifier" || h === "asset_identifier" || h === "target" || h === "asset");
    const eligIdx = headers.findIndex((h) => h.includes("eligible") || h.includes("in_scope") || h === "scope");
    if (idIdx >= 0) {
      for (const line of lines.slice(1)) {
        if (!line.trim()) continue;
        const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
        const asset = cols[idIdx];
        if (!asset) continue;
        const elig = eligIdx >= 0 ? (cols[eligIdx] ?? "").toLowerCase() : "true";
        const isOut = elig === "false" || elig === "no" || elig.includes("out");
        if (isOut) outOfScope.add(asset);
        else inScope.add(asset);
      }
      return {
        name,
        inScope: Array.from(inScope),
        outOfScope: Array.from(outOfScope),
        seeds: Array.from(seeds),
        updatedAt: Date.now(),
      };
    }
  }

  // 3. Markdown / Plaintext sections
  let mode: "in" | "out" = "in";
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^#+\s*out[\s_-]*of[\s_-]*scope/i.test(t) || /^out[\s_-]*of[\s_-]*scope:?$/i.test(t)) {
      mode = "out";
      continue;
    }
    if (/^#+\s*in[\s_-]*scope/i.test(t) || /^in[\s_-]*scope:?$/i.test(t)) {
      mode = "in";
      continue;
    }
    if (t.startsWith("#")) continue;
    const cleaned = t.replace(/^[-*•]\s+/, "").replace(/`/g, "").split(/\s+#/)[0]?.trim() ?? "";
    if (!cleaned) continue;
    if (/^https?:\/\//i.test(cleaned)) {
      seeds.add(cleaned);
      const { host } = normalizeScopeHost(cleaned);
      if (host) {
        if (mode === "out") outOfScope.add(host);
        else inScope.add(host);
      }
    } else if (cleaned.startsWith("re:") || /^(\*\.)?[a-z0-9.-]+(\/\d{1,2})?$/i.test(cleaned)) {
      if (mode === "out") outOfScope.add(cleaned);
      else inScope.add(cleaned);
    }
  }

  return {
    name,
    inScope: Array.from(inScope),
    outOfScope: Array.from(outOfScope),
    seeds: Array.from(seeds),
    updatedAt: Date.now(),
  };
}

/* ── 2. 7-Question Triage Validation Gate ───────────────────────────────── */

export interface TriageGateInput {
  title: string;
  target?: string;
  vulnClass?: string;
  /** Q1: Concrete reproducible evidence already verified? */
  q1ReproducibleNow: boolean;
  /** Q2: Vulnerability impact class accepted by program policy? */
  q2AcceptedImpact: boolean;
  /** Q3: Target asset verified in-scope and owned by the authorized program? */
  q3InScopeAsset: boolean;
  /** Q4: Reproducible without privileged/admin-only role? */
  q4NoAdminRequired: boolean;
  /** Q5: Confirmed not documented/intended or previously disclosed? */
  q5NotKnownOrIntended: boolean;
  /** Q6: Concrete impact proven beyond bare 200 status or theoretical speculation? */
  q6ConcreteImpactProven: boolean;
  /** Q7: Not an informational/never-submit item (or backed by a validated impact chain)? */
  q7NotNeverSubmitOrChained: boolean;
  chainedImpactNote?: string;
  summary?: string;
  remediation?: string;
  cvssScore?: number;
  cwe?: string;
}

export interface TriageGateResult {
  verdict: "GO" | "CHAIN_REQUIRED" | "DOWNGRADE" | "KILL";
  passedCount: number;
  totalQuestions: 7;
  failedGates: Array<{ id: string; question: string; reason: string }>;
  scopeCheck?: ScopeCheckResult;
  recommendation: string;
}

export function evaluateTriageGate(
  input: TriageGateInput,
  activeScope?: Pick<ScopeRuleSet, "inScope" | "outOfScope">,
): TriageGateResult {
  const failedGates: Array<{ id: string; question: string; reason: string }> = [];
  let scopeCheck: ScopeCheckResult | undefined;

  let q3Effective = Boolean(input.q3InScopeAsset);
  if (input.target && activeScope && (activeScope.inScope.length > 0 || activeScope.outOfScope.length > 0)) {
    scopeCheck = evaluateScope(input.target, activeScope);
    if (!scopeCheck.inScope) q3Effective = false;
  }

  if (!input.q1ReproducibleNow) {
    failedGates.push({ id: "Q1", question: "Reproducible evidence right now?", reason: "Gather deterministic verification evidence before reporting." });
  }
  if (!input.q2AcceptedImpact) {
    failedGates.push({ id: "Q2", question: "Impact accepted by program?", reason: "Category is excluded by program policy." });
  }
  if (!q3Effective) {
    failedGates.push({
      id: "Q3",
      question: "Asset verified in-scope?",
      reason: scopeCheck ? scopeCheck.reason : "Target asset is not confirmed in-scope.",
    });
  }
  if (!input.q4NoAdminRequired) {
    failedGates.push({ id: "Q4", question: "Works without admin access?", reason: "Admin-only actions are typically non-qualifying unless privilege escalation exists." });
  }
  if (!input.q5NotKnownOrIntended) {
    failedGates.push({ id: "Q5", question: "Not known or intended behavior?", reason: "Matches documented/intended functionality or known disclosure." });
  }
  if (!input.q6ConcreteImpactProven) {
    failedGates.push({ id: "Q6", question: "Concrete impact proven?", reason: "Only theoretical risk or status code observed; prove concrete security impact or downgrade." });
  }
  if (!input.q7NotNeverSubmitOrChained) {
    failedGates.push({
      id: "Q7",
      question: "Not on never-submit list (or chained)?",
      reason: "Informational-only item (e.g. missing header, bare redirect, self-only issue) requires an accepted impact chain.",
    });
  }

  const passedCount = 7 - failedGates.length;
  const hardFailIds = new Set(["Q1", "Q2", "Q3", "Q4", "Q5"]);
  const hasHardFail = failedGates.some((g) => hardFailIds.has(g.id));

  let verdict: TriageGateResult["verdict"];
  let recommendation: string;
  if (failedGates.length === 0) {
    verdict = "GO";
    recommendation = "All 7 validation gates passed. Ready for structured report generation with redacted evidence and remediation guidance.";
  } else if (hasHardFail) {
    verdict = "KILL";
    recommendation = `Do not submit (${failedGates.map((g) => g.id).join(", ")} failed). Resolve scope/authorization or drop finding.`;
  } else if (failedGates.some((g) => g.id === "Q7")) {
    verdict = "CHAIN_REQUIRED";
    recommendation = "Standalone informational issue — either demonstrate an accepted security impact chain or log as hardening-only.";
  } else {
    verdict = "DOWNGRADE";
    recommendation = "Concrete impact is unproven (Q6) — verify real impact in an authorized test environment or downgrade severity to Informational/Low.";
  }

  return { verdict, passedCount, totalQuestions: 7, failedGates, scopeCheck, recommendation };
}

/* ── 3. 24-Class OWASP / CWE Defensive Review Taxonomy ─────────────────── */

export interface DefensiveReviewClass {
  id: string;
  name: string;
  cwe: string;
  owasp: string;
  priorityWeight: number;
  category: "web-app" | "auth-identity" | "api-data" | "infra-cloud" | "ai-supply-chain";
  paramHints: string[];
  pathHints: string[];
  reviewChecks: string[];
  remediation: string;
}

export const DEFENSIVE_REVIEW_TAXONOMY: DefensiveReviewClass[] = [
  {
    id: "ssrf",
    name: "Server-Side Request Forgery (SSRF)",
    cwe: "CWE-918",
    owasp: "A10:2021",
    priorityWeight: 95,
    category: "web-app",
    paramHints: ["url", "uri", "webhook", "callback", "endpoint", "target", "dest", "proxy", "fetch", "feed", "avatar_url", "image_url", "import_url"],
    pathHints: ["/webhook", "/proxy", "/fetch", "/preview", "/import", "/screenshot", "/pdf", "/oembed"],
    reviewChecks: [
      "Verify outbound HTTP client resolves DNS first and blocks RFC1918, loopback (127.0.0.0/8, ::1), and link-local metadata (169.254.169.254).",
      "Confirm HTTP redirects are either disabled or re-validated against the same IP/host allowlist.",
      "Ensure only http/https schemes are permitted (block file://, gopher://, dict://).",
    ],
    remediation: "Enforce an explicit domain allowlist or egress proxy, validate resolved IP addresses post-DNS lookup, and disable automatic redirects on server-side fetchers.",
  },
  {
    id: "idor",
    name: "Broken Object-Level Authorization (IDOR / BOLA)",
    cwe: "CWE-639",
    owasp: "A01:2021",
    priorityWeight: 94,
    category: "auth-identity",
    paramHints: ["id", "user_id", "userId", "account_id", "accountId", "org_id", "tenant_id", "order_id", "invoice_id", "doc_id", "file_id", "project_id"],
    pathHints: ["/api/", "/users/", "/orders/", "/invoices/", "/documents/", "/projects/", "/accounts/", "/orgs/"],
    reviewChecks: [
      "Verify every read/write query scopes object lookup by the authenticated session's userId/tenantId (not solely client-supplied IDs).",
      "Check bulk/export/batch endpoints and GraphQL resolvers for consistent object-level authorization middleware.",
      "Confirm predictable numeric IDs are backed by strict ownership checks (UUIDs alone are not authorization).",
    ],
    remediation: "Enforce centralized object-ownership checks in the service/repository layer scoped to `session.userId` and `session.tenantId` on every GET/PUT/PATCH/DELETE.",
  },
  {
    id: "sqli",
    name: "SQL Injection",
    cwe: "CWE-89",
    owasp: "A03:2021",
    priorityWeight: 96,
    category: "web-app",
    paramHints: ["q", "query", "search", "filter", "sort", "order", "orderBy", "column", "limit", "offset", "where"],
    pathHints: ["/search", "/report", "/export", "/query", "/filter"],
    reviewChecks: [
      "Inspect raw SQL calls (`query`, `execute`, `raw`, `knex.raw`, `$queryRawUnsafe`) for string interpolation or concatenation.",
      "Verify dynamic `ORDER BY` / column / table names are strictly mapped through an explicit static allowlist.",
    ],
    remediation: "Use parameterized prepared statements everywhere and map any dynamic sort/column identifiers through a fixed allowlist dictionary.",
  },
  {
    id: "rce",
    name: "Command & Code Injection",
    cwe: "CWE-78",
    owasp: "A03:2021",
    priorityWeight: 99,
    category: "web-app",
    paramHints: ["cmd", "command", "exec", "shell", "script", "code", "eval", "args", "host", "ip", "domain"],
    pathHints: ["/exec", "/run", "/eval", "/compile", "/convert", "/ping", "/diagnostics"],
    reviewChecks: [
      "Audit `exec`, `execSync`, `spawn(..., { shell: true })`, `eval`, `new Function`, and Python `os.system`/`subprocess(..., shell=True)`.",
      "Verify user-controlled filenames or flags cannot inject shell metacharacters or argument flags (`--`).",
    ],
    remediation: "Avoid shells entirely: invoke binaries with `execFile`/`spawn` argument arrays (`shell: false`), validate inputs strictly, and pass `--` before positional file arguments.",
  },
  {
    id: "auth-bypass",
    name: "Authentication & Middleware Bypass",
    cwe: "CWE-287",
    owasp: "A07:2021",
    priorityWeight: 96,
    category: "auth-identity",
    paramHints: ["token", "auth", "session", "role", "admin", "isAdmin", "bypass", "impersonate"],
    pathHints: ["/admin", "/internal", "/debug", "/api/v1", "/api/v2", "/graphql", "/metrics"],
    reviewChecks: [
      "Verify auth middleware applies by default to all protected routes (fail-closed) rather than opt-in per handler.",
      "Check path-normalization consistency (trailing slashes, URL-encoded segments, HTTP method overrides) between reverse proxy and app router.",
    ],
    remediation: "Adopt deny-by-default authentication middleware at the router root with explicit allowlists only for public routes, and normalize paths before authorization checks.",
  },
  {
    id: "xss",
    name: "Cross-Site Scripting (XSS)",
    cwe: "CWE-79",
    owasp: "A03:2021",
    priorityWeight: 82,
    category: "web-app",
    paramHints: ["html", "markup", "comment", "bio", "message", "title", "name", "q", "search", "markdown", "template"],
    pathHints: ["/render", "/preview", "/comment", "/profile", "/search"],
    reviewChecks: [
      "Audit `innerHTML`, `outerHTML`, `dangerouslySetInnerHTML`, `document.write`, and unescaped template blocks.",
      "Verify Markdown/HTML sanitizers strip `javascript:`/`data:` URLs and inline event handlers, and enforce a strict Content-Security-Policy (CSP).",
    ],
    remediation: "Use context-aware text binding (`textContent`), sanitize any intentional HTML with a maintained sanitizer (e.g. DOMPurify), and ship a nonce-based CSP.",
  },
  {
    id: "lfi",
    name: "Path Traversal & Arbitrary File Read",
    cwe: "CWE-22",
    owasp: "A01:2021",
    priorityWeight: 90,
    category: "web-app",
    paramHints: ["file", "filename", "path", "filepath", "dir", "folder", "template", "include", "download", "doc"],
    pathHints: ["/download", "/file", "/files", "/export", "/static", "/attachments", "/read"],
    reviewChecks: [
      "Verify `path.resolve(baseDir, userInput)` is checked with `resolved.startsWith(baseDir + path.sep)` after resolving symlinks (`fs.realpath`).",
      "Check archive extraction (`.zip`/`.tar`) for Zip-Slip entries containing `../`.",
    ],
    remediation: "Canonicalize paths with `path.resolve` + `realpath`, assert strict containment within the allowed base directory, and reject absolute or `..` segments.",
  },
  {
    id: "ssti",
    name: "Server-Side Template Injection (SSTI)",
    cwe: "CWE-1336",
    owasp: "A03:2021",
    priorityWeight: 93,
    category: "web-app",
    paramHints: ["template", "tpl", "layout", "email_body", "subject", "format", "render", "theme"],
    pathHints: ["/template", "/email", "/invoice", "/pdf", "/preview"],
    reviewChecks: [
      "Ensure user input is passed as template *data variables*, never concatenated directly into template source strings.",
      "Verify sandboxed logic-less templates (e.g. Mustache/Handlebars with strict mode) are used for user-editable layouts.",
    ],
    remediation: "Never compile user-supplied strings as server-side templates; bind user values purely as escaped context variables or use logic-less templates.",
  },
  {
    id: "xxe",
    name: "XML External Entity (XXE)",
    cwe: "CWE-611",
    owasp: "A05:2021",
    priorityWeight: 88,
    category: "web-app",
    paramHints: ["xml", "svg", "saml", "soap", "rss", "feed", "docx", "xlsx"],
    pathHints: ["/xml", "/soap", "/saml", "/upload", "/import", "/rss"],
    reviewChecks: [
      "Verify XML/SVG/Office parsers explicitly disable DTDs (`disallow-doctype-decl`) and external general/parameter entities.",
    ],
    remediation: "Disable DTD processing and external entity resolution in all XML parser configurations, or prefer JSON where possible.",
  },
  {
    id: "oauth",
    name: "OAuth 2.0 / OIDC Flow Misconfiguration",
    cwe: "CWE-601",
    owasp: "A07:2021",
    priorityWeight: 89,
    category: "auth-identity",
    paramHints: ["redirect_uri", "state", "code", "client_id", "scope", "nonce", "code_verifier", "code_challenge"],
    pathHints: ["/oauth", "/authorize", "/callback", "/oidc", "/sso", "/login"],
    reviewChecks: [
      "Verify `redirect_uri` uses exact string matching (not prefix/regex/subdomain wildcards).",
      "Confirm cryptographic `state` + PKCE (`S256`) are enforced and authorization codes are single-use.",
    ],
    remediation: "Enforce exact `redirect_uri` allowlist matching, mandatory PKCE with `S256`, CSRF-bound `state` tokens, and strict `Referer-Policy: no-referrer` on callback pages.",
  },
  {
    id: "saml",
    name: "SAML / Enterprise SSO Validation",
    cwe: "CWE-347",
    owasp: "A07:2021",
    priorityWeight: 91,
    category: "auth-identity",
    paramHints: ["SAMLResponse", "SAMLRequest", "RelayState", "acs"],
    pathHints: ["/saml", "/acs", "/sso", "/metadata"],
    reviewChecks: [
      "Verify full XML signature validation covers the exact Assertion element consumed by the application (prevent XML Signature Wrapping).",
      "Check `Audience`, `Recipient`, `InResponseTo`, and `NotOnOrAfter` timestamps strictly.",
    ],
    remediation: "Use a maintained SAML library in strict mode, reject unsigned assertions, bind `InResponseTo`, and validate `RelayState` against an allowlist.",
  },
  {
    id: "jwt-crypto",
    name: "JWT & Cryptographic Verification Flaws",
    cwe: "CWE-347",
    owasp: "A02:2021",
    priorityWeight: 88,
    category: "auth-identity",
    paramHints: ["jwt", "token", "id_token", "access_token", "refresh_token", "kid", "jku"],
    pathHints: ["/auth", "/token", "/refresh", "/verify", "/.well-known/jwks.json"],
    reviewChecks: [
      "Confirm `jwt.verify` pins an explicit `algorithms` allowlist (reject `none` and prevent RS256/HS256 algorithm confusion).",
      "Verify `kid`/`jku`/`x5u` headers are never used for arbitrary URL fetches or path lookups.",
    ],
    remediation: "Pin explicit signing algorithms in `verify()`, use strong secret/key rotation, never trust unverified JWT header URLs, and enforce short expiry + revocation.",
  },
  {
    id: "csrf",
    name: "Cross-Site Request Forgery (CSRF)",
    cwe: "CWE-352",
    owasp: "A01:2021",
    priorityWeight: 74,
    category: "web-app",
    paramHints: ["csrf", "_token", "xsrf", "email", "password", "settings"],
    pathHints: ["/settings", "/account", "/profile", "/delete", "/transfer", "/billing"],
    reviewChecks: [
      "Verify state-changing cookie-authenticated endpoints enforce CSRF tokens (synchronizer/double-submit) or `Fetch Metadata` (`Sec-Fetch-Site`) checks.",
      "Ensure session cookies set `SameSite=Lax` or `SameSite=Strict`, `HttpOnly`, and `Secure`.",
    ],
    remediation: "Enforce anti-CSRF tokens on all state-changing cookie-authenticated routes, validate `Origin`/`Sec-Fetch-Site`, and set `SameSite=Lax`/`Strict` on session cookies.",
  },
  {
    id: "cors",
    name: "Permissive CORS Configuration",
    cwe: "CWE-942",
    owasp: "A05:2021",
    priorityWeight: 76,
    category: "api-data",
    paramHints: ["origin", "cors"],
    pathHints: ["/api/", "/graphql", "/v1/", "/v2/"],
    reviewChecks: [
      "Check that `Access-Control-Allow-Origin` never blindly reflects arbitrary `Origin` headers or `null` when `Access-Control-Allow-Credentials: true`.",
      "Audit origin regex patterns for unescaped dots or missing end-of-string anchors (`$`).",
    ],
    remediation: "Match `Origin` against an exact static allowlist of trusted origins and avoid `Access-Control-Allow-Credentials: true` on public endpoints.",
  },
  {
    id: "open-redirect",
    name: "Unvalidated Redirects & Forwards",
    cwe: "CWE-601",
    owasp: "A01:2021",
    priorityWeight: 68,
    category: "web-app",
    paramHints: ["next", "return", "returnTo", "redirect", "redirect_to", "continue", "goto", "dest", "r", "url"],
    pathHints: ["/login", "/logout", "/auth", "/redirect", "/go"],
    reviewChecks: [
      "Confirm post-login redirect targets only accept relative paths starting with a single `/` (rejecting `//evil.example` and `/\\evil.example`).",
    ],
    remediation: "Restrict redirect parameters to validated relative paths (`/^\\/(?!\\/|\\\\)/`) or an explicit host allowlist.",
  },
  {
    id: "graphql",
    name: "GraphQL Authorization, Batching & Introspection",
    cwe: "CWE-285",
    owasp: "A01:2021",
    priorityWeight: 84,
    category: "api-data",
    paramHints: ["query", "operationName", "variables", "graphql"],
    pathHints: ["/graphql", "/api/graphql", "/gql"],
    reviewChecks: [
      "Verify field-level and resolver-level authorization on every query/mutation (not just top-level auth).",
      "Check query depth limits, complexity caps, alias/batching limits, and production introspection settings.",
    ],
    remediation: "Apply per-resolver authorization checks, enforce query depth/cost limits and batching caps, and disable introspection in production where unnecessary.",
  },
  {
    id: "file-upload",
    name: "Unrestricted File Upload",
    cwe: "CWE-434",
    owasp: "A04:2021",
    priorityWeight: 87,
    category: "web-app",
    paramHints: ["file", "upload", "avatar", "attachment", "image", "document"],
    pathHints: ["/upload", "/media", "/avatar", "/attachments", "/import"],
    reviewChecks: [
      "Verify server-side allowlist of extensions + magic-byte inspection (never trust client `Content-Type` or filename).",
      "Ensure uploaded files are renamed to random UUIDs, stored outside webroot/exec paths, and served from a separate sandbox domain with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.",
    ],
    remediation: "Validate file magic bytes and size limits, re-encode images, store uploads in isolated object storage with randomized keys, and serve with `nosniff`.",
  },
  {
    id: "deserialization",
    name: "Insecure Deserialization",
    cwe: "CWE-502",
    owasp: "A08:2021",
    priorityWeight: 95,
    category: "web-app",
    paramHints: ["data", "payload", "state", "viewstate", "serialized", "pickle", "yaml", "object"],
    pathHints: ["/deserialize", "/import", "/session", "/state"],
    reviewChecks: [
      "Audit `pickle.loads`, `yaml.load` (without `SafeLoader`), Java `ObjectInputStream`, PHP `unserialize`, and `node-serialize`.",
    ],
    remediation: "Replace native object serialization with strict schema-validated JSON and safe YAML loaders (`yaml.safe_load`).",
  },
  {
    id: "race-condition",
    name: "Race Conditions & TOCTOU",
    cwe: "CWE-362",
    owasp: "A04:2021",
    priorityWeight: 85,
    category: "api-data",
    paramHints: ["amount", "qty", "quantity", "coupon", "promo", "voucher", "balance", "credit", "redeem", "transfer"],
    pathHints: ["/checkout", "/redeem", "/coupon", "/transfer", "/withdraw", "/billing", "/invite"],
    reviewChecks: [
      "Verify financial, quota, coupon, and single-use token flows use database transactions (`SELECT ... FOR UPDATE`), unique constraints, or idempotency keys.",
    ],
    remediation: "Enforce atomic database constraints, row-level locking, and server-side idempotency keys on all balance/quota/redemption mutations.",
  },
  {
    id: "business-logic",
    name: "Business Logic & State Machine Integrity",
    cwe: "CWE-840",
    owasp: "A04:2021",
    priorityWeight: 86,
    category: "api-data",
    paramHints: ["price", "total", "discount", "step", "status", "tier", "plan", "role", "quantity"],
    pathHints: ["/checkout", "/order", "/subscribe", "/upgrade", "/approve", "/workflow"],
    reviewChecks: [
      "Confirm prices, totals, discounts, and workflow step transitions are computed and validated strictly server-side.",
      "Check boundary conditions: negative/zero quantities, integer overflow, skipped multi-step verification.",
    ],
    remediation: "Validate all workflow state transitions, pricing calculations, and numeric bounds server-side against authoritative records.",
  },
  {
    id: "secrets",
    name: "Exposed Secrets & Sensitive Data Leakage",
    cwe: "CWE-798",
    owasp: "A02:2021",
    priorityWeight: 97,
    category: "infra-cloud",
    paramHints: ["api_key", "apiKey", "secret", "password", "passwd", "private_key", "dsn", "connection_string"],
    pathHints: ["/.env", "/config", "/debug", "/health", "/status", "/.git"],
    reviewChecks: [
      "Scan frontend bundles, source maps, config files, and error handlers for hardcoded credentials or PII leakage.",
      "Verify error responses suppress stack traces and internal paths in production.",
    ],
    remediation: "Move all credentials to environment variables or a secret manager, rotate any exposed keys immediately, and disable source maps/debug endpoints in production.",
  },
  {
    id: "host-cache",
    name: "Host Header & Web Cache Integrity",
    cwe: "CWE-644",
    owasp: "A05:2021",
    priorityWeight: 79,
    category: "infra-cloud",
    paramHints: ["host", "forwarded", "x-forwarded-host", "x-forwarded-proto"],
    pathHints: ["/reset-password", "/forgot-password", "/invite", "/verify-email"],
    reviewChecks: [
      "Verify password-reset, email-verification, and absolute link generators read a fixed configured `APP_BASE_URL` instead of request `Host` / `X-Forwarded-Host`.",
      "Ensure CDN/proxy cache keys include all headers that vary rendered output (`Vary`).",
    ],
    remediation: "Generate absolute URLs exclusively from a trusted server-side `APP_BASE_URL` config and restrict trusted proxy headers to verified upstream hops.",
  },
  {
    id: "llm-ai",
    name: "LLM Prompt Injection & Agent Tool Guardrails",
    cwe: "CWE-77",
    owasp: "LLM01:2025",
    priorityWeight: 88,
    category: "ai-supply-chain",
    paramHints: ["prompt", "messages", "system", "context", "document", "rag", "tool", "agent"],
    pathHints: ["/api/chat", "/api/completions", "/api/agent", "/api/rag", "/ai/"],
    reviewChecks: [
      "Verify untrusted retrieved content (web pages, emails, RAG docs) is isolated from privileged tool execution and requires approval gates.",
      "Confirm RAG/vector queries filter strictly by authenticated tenant/user permissions.",
    ],
    remediation: "Enforce least-privilege tool scoping, human approval gates for mutating/external actions, tenant-scoped RAG retrieval, and strict output validation.",
  },
  {
    id: "cloud-cicd",
    name: "Cloud, Kubernetes & CI/CD Security Posture",
    cwe: "CWE-732",
    owasp: "A05:2021",
    priorityWeight: 87,
    category: "infra-cloud",
    paramHints: ["bucket", "s3", "gcs", "blob", "kube", "workflow", "runner", "iam"],
    pathHints: ["/.github/workflows", "/terraform", "/k8s", "/helm", "/Dockerfile"],
    reviewChecks: [
      "Audit GitHub Actions workflows for `pull_request_target` with untrusted checkout or unquoted `${{ github.event.* }}` shell interpolation.",
      "Verify cloud buckets block public ACLs, IAM policies follow least privilege, and containers run as non-root.",
    ],
    remediation: "Pin third-party actions by commit SHA, pass workflow expressions via environment variables, enable S3/GCS public-access blocks, and enforce minimal IAM scopes.",
  },
];

/* ── 4. Deterministic $0 Local Workspace Defensive Surface Mapper ───────── */

export interface DefensiveSurfaceItem {
  id: string;
  file: string;
  line: number;
  kind: "route" | "param" | "config" | "workflow";
  symbol: string;
  method?: string;
  matchedClasses: string[];
  topCwe: string;
  priorityScore: number;
  reviewFocus: string;
}

export interface DefensiveSurfaceMap {
  workspaceDir: string;
  generatedAt: string;
  filesScanned: number;
  items: DefensiveSurfaceItem[];
  classCounts: Record<string, number>;
  markdown: string;
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".harness", "dist", "build", "release", ".next", ".nuxt",
  "coverage", ".cache", "vendor", "__pycache__", ".venv", "venv", "target",
]);

const CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rb", ".php", ".java", ".cs", ".rs", ".yml", ".yaml", ".json",
]);

async function walkWorkspaceFiles(dir: string, root: string, out: string[], maxFiles = 350): Promise<void> {
  if (out.length >= maxFiles) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= maxFiles) break;
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walkWorkspaceFiles(full, root, out, maxFiles);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (!CODE_EXTS.has(ext) && ent.name !== "Dockerfile") continue;
      try {
        const st = await stat(full);
        if (st.size > 400_000) continue;
      } catch {
        continue;
      }
      out.push(full);
    }
  }
}

function classifySurfaceSymbol(symbol: string, fileRel: string): DefensiveReviewClass[] {
  const hay = `${symbol} ${fileRel}`.toLowerCase();
  const matched: DefensiveReviewClass[] = [];
  for (const cls of DEFENSIVE_REVIEW_TAXONOMY) {
    const hitParam = cls.paramHints.some((p) => {
      const rx = new RegExp(`(^|[^a-z0-9])${p.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
      return rx.test(hay);
    });
    const hitPath = cls.pathHints.some((p) => hay.includes(p.toLowerCase()));
    if (hitParam || hitPath) matched.push(cls);
  }
  return matched.sort((a, b) => b.priorityWeight - a.priorityWeight);
}

/**
 * Deterministic ($0, offline, read-only) local workspace route & parameter mapper
 * producing prioritized OWASP/CWE defensive code-review checklists.
 */
export async function mapWorkspaceDefensiveSurface(workspaceDir: string, maxFiles = 300): Promise<DefensiveSurfaceMap> {
  const root = path.resolve(workspaceDir);
  const files: string[] = [];
  await walkWorkspaceFiles(root, root, files, maxFiles);

  const items: DefensiveSurfaceItem[] = [];
  const seen = new Set<string>();
  const classCounts: Record<string, number> = {};

  const routeRegexes: Array<{ rx: RegExp; methodGroup?: number; pathGroup: number }> = [
    // Express / Hono / Fastify: app.get("/api/users/:id", ...)
    { rx: /\b(?:app|router|server)\.(get|post|put|patch|delete|all)\s*\(\s*["'`]([^"'`\n]{2,120})["'`]/gi, methodGroup: 1, pathGroup: 2 },
    // Node HTTP server: url.pathname === "/api/..."
    { rx: /url\.pathname\s*(?:===|\.startsWith\()\s*["'`]([^"'`\n]{2,120})["'`]/g, pathGroup: 1 },
    // FastAPI / Flask: @app.get("/...") or @router.post("/...")
    { rx: /@(?:app|router|bp)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"'\n]{2,120})["']/gi, methodGroup: 1, pathGroup: 2 },
  ];

  const paramRx = /\b(?:req\.(?:query|params|body)|url\.searchParams\.get|request\.(?:args|form|json)\.get)\s*(?:\[\s*["'`]([a-zA-Z0-9_-]{2,40})["'`]\s*\]|\(\s*["'`]([a-zA-Z0-9_-]{2,40})["'`]\s*\)|\.([a-zA-Z0-9_]{2,40}))/g;

  for (const full of files) {
    const rel = path.relative(root, full).replace(/\\/g, "/");
    let content: string;
    try {
      content = await readFile(full, "utf8");
    } catch {
      continue;
    }

    // CI/CD workflow files
    if (rel.startsWith(".github/workflows/") && (rel.endsWith(".yml") || rel.endsWith(".yaml"))) {
      const cls = DEFENSIVE_REVIEW_TAXONOMY.find((c) => c.id === "cloud-cicd")!;
      classCounts[cls.id] = (classCounts[cls.id] ?? 0) + 1;
      items.push({
        id: `surf_${items.length + 1}`,
        file: rel,
        line: 1,
        kind: "workflow",
        symbol: rel,
        matchedClasses: [cls.id],
        topCwe: cls.cwe,
        priorityScore: cls.priorityWeight,
        reviewFocus: cls.reviewChecks[0] ?? cls.remediation,
      });
      continue;
    }

    const lines = content.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] ?? "";
      for (const { rx, methodGroup, pathGroup } of routeRegexes) {
        rx.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = rx.exec(line)) !== null) {
          const routePath = m[pathGroup]?.trim();
          if (!routePath) continue;
          const method = methodGroup ? m[methodGroup]?.toUpperCase() : undefined;
          const key = `route:${rel}:${method ?? ""}:${routePath}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const classes = classifySurfaceSymbol(routePath, rel);
          if (classes.length === 0) continue;
          const top = classes[0]!;
          for (const c of classes) classCounts[c.id] = (classCounts[c.id] ?? 0) + 1;
          items.push({
            id: `surf_${items.length + 1}`,
            file: rel,
            line: idx + 1,
            kind: "route",
            symbol: routePath,
            method,
            matchedClasses: classes.slice(0, 4).map((c) => c.id),
            topCwe: top.cwe,
            priorityScore: top.priorityWeight,
            reviewFocus: top.reviewChecks[0] ?? top.remediation,
          });
        }
      }

      paramRx.lastIndex = 0;
      let pm: RegExpExecArray | null;
      while ((pm = paramRx.exec(line)) !== null) {
        const paramName = pm[1] || pm[2] || pm[3];
        if (!paramName) continue;
        const key = `param:${rel}:${paramName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const classes = classifySurfaceSymbol(paramName, rel);
        if (classes.length === 0) continue;
        const top = classes[0]!;
        for (const c of classes) classCounts[c.id] = (classCounts[c.id] ?? 0) + 1;
        items.push({
          id: `surf_${items.length + 1}`,
          file: rel,
          line: idx + 1,
          kind: "param",
          symbol: paramName,
          matchedClasses: classes.slice(0, 3).map((c) => c.id),
          topCwe: top.cwe,
          priorityScore: top.priorityWeight,
          reviewFocus: top.reviewChecks[0] ?? top.remediation,
        });
      }
    }
  }

  items.sort((a, b) => b.priorityScore - a.priorityScore || a.file.localeCompare(b.file));
  const topItems = items.slice(0, 120);
  const generatedAt = new Date().toISOString();

  const mdLines = [
    `# LightCode⁴ BugHunter — Defensive Review Surface Map`,
    ``,
    `- **Workspace**: \`${root}\``,
    `- **Generated**: ${generatedAt}`,
    `- **Files Scanned**: ${files.length}`,
    `- **Prioritized Review Points**: ${topItems.length}`,
    ``,
    `## Top Prioritized Routes & Parameters`,
    ``,
    `| Priority | Type | Symbol | Location | OWASP/CWE Review Classes | Primary Defensive Check |`,
    `|---:|---|---|---|---|---|`,
    ...topItems.slice(0, 60).map(
      (it) =>
        `| ${it.priorityScore} | ${it.kind} | \`${it.method ? `${it.method} ` : ""}${it.symbol}\` | \`${it.file}:${it.line}\` | ${it.matchedClasses.join(", ")} (${it.topCwe}) | ${it.reviewFocus.replace(/\|/g, "\\|")} |`,
    ),
    ``,
  ];

  return {
    workspaceDir: root,
    generatedAt,
    filesScanned: files.length,
    items: topItems,
    classCounts,
    markdown: mdLines.join("\n"),
  };
}

/* ── 5. Persistent Engagement Store & Structured Disclosure Report ──────── */

export interface TriagedFindingRecord {
  id: string;
  createdAt: string;
  title: string;
  target: string;
  vulnClass: string;
  cwe: string;
  cvssScore?: number;
  verdict: TriageGateResult["verdict"];
  passedCount: number;
  failedGates: TriageGateResult["failedGates"];
  summary: string;
  remediation: string;
}

export interface BugHunterEngagementState {
  version: 1;
  engagementName: string;
  scope: ScopeRuleSet;
  lastSurfaceMap?: {
    generatedAt: string;
    filesScanned: number;
    itemCount: number;
    classCounts: Record<string, number>;
    topItems: DefensiveSurfaceItem[];
  };
  findings: TriagedFindingRecord[];
  updatedAt: number;
}

export function formatBugHunterReportMarkdown(state: BugHunterEngagementState, researcher = "LightCode⁴ Security Review"): string {
  const goFindings = state.findings.filter((f) => f.verdict === "GO");
  const otherFindings = state.findings.filter((f) => f.verdict !== "GO");

  const lines: string[] = [
    `# Security Assessment & Triage Report — ${state.engagementName}`,
    ``,
    `- **Assessor**: ${researcher}`,
    `- **Generated**: ${new Date().toISOString()}`,
    `- **In-Scope Rules**: ${state.scope.inScope.length > 0 ? state.scope.inScope.map((s) => `\`${s}\``).join(", ") : "_None configured_"}`,
    `- **Out-of-Scope Rules**: ${state.scope.outOfScope.length > 0 ? state.scope.outOfScope.map((s) => `\`${s}\``).join(", ") : "_None_"}`,
    `- **Validated Findings (7/7 Gate GO)**: ${goFindings.length}`,
    `- **Held / Filtered Findings**: ${otherFindings.length}`,
    ``,
    `## Validated Findings (Ready for Submission / Remediation)`,
    ``,
  ];

  if (goFindings.length === 0) {
    lines.push(`_No findings have passed all 7 validation gates yet._`, ``);
  } else {
    goFindings.forEach((f, idx) => {
      const tax = DEFENSIVE_REVIEW_TAXONOMY.find((c) => c.id === f.vulnClass);
      lines.push(
        `### ${idx + 1}. ${f.title}`,
        ``,
        `- **Target**: \`${f.target || "workspace"}\``,
        `- **Classification**: ${tax ? `${tax.name} (${tax.cwe} / ${tax.owasp})` : `${f.vulnClass} (${f.cwe})`}`,
        `- **CVSS 3.1**: ${typeof f.cvssScore === "number" ? f.cvssScore.toFixed(1) : "TBD"}`,
        `- **7-Question Triage Gate**: **GO** (${f.passedCount}/7 passed)`,
        ``,
        `#### Summary & Impact`,
        f.summary || "_Add verified, redacted evidence and impact description._",
        ``,
        `#### Recommended Remediation`,
        f.remediation || tax?.remediation || "_Apply least-privilege validation and defensive hardening._",
        ``,
      );
    });
  }

  if (otherFindings.length > 0) {
    lines.push(`## Filtered / Held Findings (Did Not Pass 7-Question Gate)`, ``);
    lines.push(`| Title | Target | Verdict | Failed Gates |`);
    lines.push(`|---|---|---|---|`);
    for (const f of otherFindings) {
      lines.push(`| ${f.title.replace(/\|/g, "\\|")} | \`${f.target || "-"}\` | **${f.verdict}** | ${f.failedGates.map((g) => g.id).join(", ") || "-"} |`);
    }
    lines.push(``);
  }

  return lines.join("\n");
}

export class BugHunterStore {
  private readonly baseDir: string;
  private readonly statePath: string;
  private readonly reviewMapPath: string;
  private readonly reportPath: string;

  constructor(workspaceDir: string) {
    this.baseDir = path.join(path.resolve(workspaceDir), ".harness", "bughunter");
    this.statePath = path.join(this.baseDir, "state.json");
    this.reviewMapPath = path.join(this.baseDir, "review-map.md");
    this.reportPath = path.join(this.baseDir, "report.md");
  }

  async load(): Promise<BugHunterEngagementState> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BugHunterEngagementState>;
      return {
        version: 1,
        engagementName: parsed.engagementName || "default-engagement",
        scope: {
          name: parsed.scope?.name || parsed.engagementName || "default-engagement",
          inScope: Array.isArray(parsed.scope?.inScope) ? parsed.scope.inScope : [],
          outOfScope: Array.isArray(parsed.scope?.outOfScope) ? parsed.scope.outOfScope : [],
          seeds: Array.isArray(parsed.scope?.seeds) ? parsed.scope.seeds : [],
          notes: parsed.scope?.notes,
          updatedAt: parsed.scope?.updatedAt ?? Date.now(),
        },
        lastSurfaceMap: parsed.lastSurfaceMap,
        findings: Array.isArray(parsed.findings) ? parsed.findings : [],
        updatedAt: parsed.updatedAt ?? Date.now(),
      };
    } catch {
      return {
        version: 1,
        engagementName: "default-engagement",
        scope: { name: "default-engagement", inScope: [], outOfScope: [], seeds: [], updatedAt: Date.now() },
        findings: [],
        updatedAt: Date.now(),
      };
    }
  }

  async save(state: BugHunterEngagementState): Promise<BugHunterEngagementState> {
    state.updatedAt = Date.now();
    await mkdir(this.baseDir, { recursive: true });
    await writeFile(this.statePath, JSON.stringify(state, null, 2), "utf8");
    return state;
  }

  async setScope(scope: ScopeRuleSet): Promise<BugHunterEngagementState> {
    const st = await this.load();
    st.engagementName = scope.name || st.engagementName;
    st.scope = { ...scope, updatedAt: Date.now() };
    return this.save(st);
  }

  async saveSurfaceMap(map: DefensiveSurfaceMap): Promise<{ state: BugHunterEngagementState; mapPath: string }> {
    const st = await this.load();
    st.lastSurfaceMap = {
      generatedAt: map.generatedAt,
      filesScanned: map.filesScanned,
      itemCount: map.items.length,
      classCounts: map.classCounts,
      topItems: map.items.slice(0, 60),
    };
    await this.save(st);
    await writeFile(this.reviewMapPath, map.markdown, "utf8");
    return { state: st, mapPath: this.reviewMapPath };
  }

  async recordTriagedFinding(input: TriageGateInput): Promise<{
    finding: TriagedFindingRecord;
    gate: TriageGateResult;
    state: BugHunterEngagementState;
  }> {
    const st = await this.load();
    const gate = evaluateTriageGate(input, st.scope);
    const tax = DEFENSIVE_REVIEW_TAXONOMY.find((c) => c.id === input.vulnClass);
    const finding: TriagedFindingRecord = {
      id: `bh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
      title: input.title.trim(),
      target: (input.target ?? "").trim(),
      vulnClass: input.vulnClass || "other",
      cwe: input.cwe || tax?.cwe || "CWE-200",
      cvssScore: typeof input.cvssScore === "number" ? input.cvssScore : undefined,
      verdict: gate.verdict,
      passedCount: gate.passedCount,
      failedGates: gate.failedGates,
      summary: (input.summary ?? "").trim(),
      remediation: (input.remediation ?? tax?.remediation ?? "").trim(),
    };
    st.findings.unshift(finding);
    await this.save(st);
    return { finding, gate, state: st };
  }

  async generateReport(researcher?: string): Promise<{ markdown: string; reportPath: string; state: BugHunterEngagementState }> {
    const st = await this.load();
    const markdown = formatBugHunterReportMarkdown(st, researcher);
    await mkdir(this.baseDir, { recursive: true });
    await writeFile(this.reportPath, markdown, "utf8");
    return { markdown, reportPath: this.reportPath, state: st };
  }
}

/* ── 6. First-Class Agent Tools (createBugHunterTools) ──────────────────── */

export function createBugHunterTools(): ToolDefinition[] {
  const scopeTool: ToolDefinition<{
    action: "get" | "import" | "check";
    scopeText?: string;
    engagementName?: string;
    target?: string;
  }> = {
    name: "bughunter_scope",
    description:
      "Manage deterministic fail-closed BugHunter engagement scope (import HackerOne/Bugcrowd/Markdown/JSON rules, inspect active scope, or verify whether a URL/host is authorized in-scope).",
    category: "read",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "import", "check"], description: "Operation to perform." },
        scopeText: { type: "string", description: "Raw scope rules (JSON, CSV, or newline/Markdown list) for action='import'." },
        engagementName: { type: "string", description: "Optional engagement name for action='import'." },
        target: { type: "string", description: "Target URL or hostname to test for action='check'." },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const store = new BugHunterStore(ctx.workspaceDir);
      if (args.action === "get") {
        const st = await store.load();
        return { content: JSON.stringify({ engagementName: st.engagementName, scope: st.scope }, null, 2) };
      }
      if (args.action === "import") {
        if (!args.scopeText?.trim()) return { content: "scopeText is required for action='import'.", isError: true };
        const parsed = parseScopeText(args.scopeText, args.engagementName || "default-engagement");
        const saved = await store.setScope(parsed);
        return {
          content: `Imported scope for "${saved.engagementName}": ${saved.scope.inScope.length} in-scope rule(s), ${saved.scope.outOfScope.length} out-of-scope rule(s).`,
        };
      }
      if (!args.target?.trim()) return { content: "target is required for action='check'.", isError: true };
      const st = await store.load();
      const res = evaluateScope(args.target, st.scope);
      return { content: JSON.stringify(res, null, 2) };
    },
  };

  const reviewMapTool: ToolDefinition<{ maxFiles?: number }> = {
    name: "bughunter_review_map",
    description:
      "Deterministically ($0, offline) scan the local workspace for routes, API parameters, and CI workflows, mapping each to prioritized OWASP/CWE defensive code-review checklists and saving .harness/bughunter/review-map.md.",
    category: "read",
    parameters: {
      type: "object",
      properties: {
        maxFiles: { type: "number", description: "Maximum workspace files to scan (default 300)." },
      },
    },
    async execute(args, ctx) {
      const map = await mapWorkspaceDefensiveSurface(ctx.workspaceDir, args.maxFiles ?? 300);
      const store = new BugHunterStore(ctx.workspaceDir);
      const { mapPath } = await store.saveSurfaceMap(map);
      return {
        content: `Mapped ${map.items.length} defensive review point(s) across ${map.filesScanned} files -> ${path.relative(ctx.workspaceDir, mapPath)}\n\n${map.markdown.slice(0, 6000)}`,
      };
    },
  };

  const triageTool: ToolDefinition<TriageGateInput> = {
    name: "bughunter_triage",
    description:
      "Run the deterministic 7-Question Triage Validation Gate (reproducibility, accepted impact, in-scope check, non-admin, not-known, proven impact, not-informational-only) on a candidate finding and persist the verdict.",
    category: "write",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Concise finding title." },
        target: { type: "string", description: "Affected URL, endpoint, or file path." },
        vulnClass: { type: "string", description: "Taxonomy ID (e.g. idor, ssrf, sqli, xss, auth-bypass, oauth, race-condition)." },
        q1ReproducibleNow: { type: "boolean", description: "Q1: Verified with concrete evidence right now?" },
        q2AcceptedImpact: { type: "boolean", description: "Q2: Impact category accepted by program?" },
        q3InScopeAsset: { type: "boolean", description: "Q3: Asset verified in-scope?" },
        q4NoAdminRequired: { type: "boolean", description: "Q4: Reproducible without admin-only privileges?" },
        q5NotKnownOrIntended: { type: "boolean", description: "Q5: Not documented/intended or already known?" },
        q6ConcreteImpactProven: { type: "boolean", description: "Q6: Concrete security impact proven beyond bare status/theory?" },
        q7NotNeverSubmitOrChained: { type: "boolean", description: "Q7: Not an informational-only exclusion (or backed by an accepted chain)?" },
        summary: { type: "string", description: "Concise verified summary & redacted evidence." },
        remediation: { type: "string", description: "Recommended defensive fix." },
        cvssScore: { type: "number", description: "Optional CVSS 3.1 base score (0.0 - 10.0)." },
        cwe: { type: "string", description: "Optional CWE identifier (e.g. CWE-639)." },
      },
      required: [
        "title",
        "q1ReproducibleNow",
        "q2AcceptedImpact",
        "q3InScopeAsset",
        "q4NoAdminRequired",
        "q5NotKnownOrIntended",
        "q6ConcreteImpactProven",
        "q7NotNeverSubmitOrChained",
      ],
    },
    async execute(args, ctx) {
      const store = new BugHunterStore(ctx.workspaceDir);
      const { finding, gate } = await store.recordTriagedFinding(args);
      return {
        content: JSON.stringify({ id: finding.id, verdict: gate.verdict, passedCount: gate.passedCount, recommendation: gate.recommendation, failedGates: gate.failedGates, scopeCheck: gate.scopeCheck }, null, 2),
      };
    },
  };

  const checklistTool: ToolDefinition<{ query?: string; category?: string }> = {
    name: "bughunter_checklist",
    description:
      "Search LightCode⁴'s 24-class OWASP/CWE defensive security review taxonomy for code-review checks and concrete remediation guidance.",
    category: "read",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword, vulnerability class ID, or CWE (e.g. 'idor', 'oauth', 'CWE-918')." },
        category: { type: "string", enum: ["web-app", "auth-identity", "api-data", "infra-cloud", "ai-supply-chain"] },
      },
    },
    async execute(args) {
      const q = (args.query ?? "").trim().toLowerCase();
      const list = DEFENSIVE_REVIEW_TAXONOMY.filter((item) => {
        if (args.category && item.category !== args.category) return false;
        if (!q) return true;
        return (
          item.id.toLowerCase().includes(q) ||
          item.name.toLowerCase().includes(q) ||
          item.cwe.toLowerCase().includes(q) ||
          item.owasp.toLowerCase().includes(q) ||
          item.paramHints.some((p) => p.toLowerCase().includes(q))
        );
      });
      return { content: JSON.stringify({ count: list.length, classes: list }, null, 2) };
    },
  };

  const reportTool: ToolDefinition<{ researcher?: string }> = {
    name: "bughunter_report",
    description:
      "Generate a structured HackerOne/Bugcrowd-ready Markdown security assessment & remediation report (.harness/bughunter/report.md) from validated (GO) findings.",
    category: "write",
    parameters: {
      type: "object",
      properties: {
        researcher: { type: "string", description: "Assessor/researcher name to stamp on the report." },
      },
    },
    async execute(args, ctx) {
      const store = new BugHunterStore(ctx.workspaceDir);
      const { markdown, reportPath } = await store.generateReport(args.researcher);
      return { content: `Saved report to ${path.relative(ctx.workspaceDir, reportPath)}\n\n${markdown}` };
    },
  };

  return [
    scopeTool as ToolDefinition,
    reviewMapTool as ToolDefinition,
    triageTool as unknown as ToolDefinition,
    checklistTool as ToolDefinition,
    reportTool as ToolDefinition,
  ];
}
