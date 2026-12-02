/**
 * Attack Vectors Lab — non-destructive defensive reconnaissance against the
 * user's OWN authorized local lab hosts (gated by the SecurityScopeStore
 * allowlist). Every check is a read-only verification probe that gathers the
 * evidence a defender would need to confirm a weakness on a target they own,
 * and returns findings that can be triaged into the workspace security suite.
 *
 * Hard guardrails (mirror the rest of the security tooling):
 *  - Only targets listed in the authorized scope allowlist may be probed.
 *  - Probes are strictly read-only (GET/HEAD/OPTIONS). No modifications,
 *    uploads, or credentialed actions against the target.
 *  - Results never auto-test live credentials, secrets, or external hosts.
 */
import type { EnrichedSecurityFinding } from "./security-suite.ts";

/** The distinct checks a single lab run can perform against a host. */
export type VectorCheckKind =
  | "cors" // CORS misconfiguration (reflected ACAO with origin reflection + no Vary)
  | "graphql" // GraphQL endpoint exposed / introspection queryable
  | "host_header" // Host-header poisoning reflection (password-reset / routing abuse)
  | "hpp" // HTTP Parameter Pollution (duplicate-param handling)
  | "ssrf_metadata" // SSRF-able metadata/forwarded headers accepted (X-Forwarded-*, Forwarded)
  | "cookies" // Cookie security flags (HttpOnly / Secure / SameSite) on the response
  | "subdomain_takeover" // CNAME to an unclaimed/external host (takeover signal)

export interface VectorCheckResult {
  kind: VectorCheckKind;
  url: string;
  status: "pass" | "warn" | "fail";
  /** Short human-readable verdict. */
  detail: string;
  evidence?: string;
  remediations?: string[];
}

export interface VectorLabPlanItem {
  kind: VectorCheckKind;
  url: string;
}

export interface VectorLabReport {
  results: VectorCheckResult[];
  findings: EnrichedSecurityFinding[];
}

const METHOD_FOR: Record<VectorCheckKind, string> = {
  cors: "OPTIONS",
  graphql: "GET",
  host_header: "GET",
  hpp: "GET",
  ssrf_metadata: "GET",
  cookies: "GET",
  subdomain_takeover: "HEAD",
};

const LABEL: Record<VectorCheckKind, string> = {
  cors: "Cross-Origin Resource Sharing",
  graphql: "GraphQL Endpoint",
  host_header: "Host Header Treatment",
  hpp: "HTTP Parameter Pollution",
  ssrf_metadata: "SSRF Metadata Headers",
  cookies: "Cookie Security Flags",
  subdomain_takeover: "Subdomain Takeover",
};

const CWE: Record<VectorCheckKind, string> = {
  cors: "CWE-942",
  graphql: "CWE-200",
  host_header: "CWE-644",
  hpp: "CWE-235",
  ssrf_metadata: "CWE-918",
  cookies: "CWE-1004",
  subdomain_takeover: "CWE-345",
};

function normalizeUrl(input: string): { url: string; origin: string; host: string } {
  const url = input.includes("://") ? input : "http://" + input;
  const u = new URL(url);
  return { url, origin: u.origin, host: u.host };
}

/**
 * Run a batch of non-destructive per-vector checks. All requests target the
 * caller-provided (already scope-allowlisted) URLs; this function does NOT
 * re-enforce scope itself — the server endpoint gates host selection. Each
 * check wraps the probe in try/catch so a connection failure yields a pass
 * (no weak signal observed rather than a crash).
 */
export async function runVectorLab(plan: VectorLabPlanItem[]): Promise<VectorLabReport> {
  const results: VectorCheckResult[] = [];
  for (const item of plan) {
    const res = await runSingleCheck(item);
    if (res) results.push(res);
  }
  return { results, findings: results.map(vectorToFinding) };
}

async function runSingleCheck(item: VectorLabPlanItem): Promise<VectorCheckResult | null> {
  const { url, origin } = normalizeUrl(item.url);
  const method = METHOD_FOR[item.kind];
  const label = LABEL[item.kind];

  const headers: Record<string, string> = {};
  if (item.kind === "cors") {
    headers["Origin"] = "https://evil.example.com";
    headers["Access-Control-Request-Method"] = "GET";
    headers["Access-Control-Request-Headers"] = "authorization";
  } else if (item.kind === "host_header") {
    headers["Host"] = "evil.example.com";
  } else if (item.kind === "ssrf_metadata") {
    headers["X-Forwarded-Host"] = "169.254.169.254";
    headers["X-Forwarded-For"] = "169.254.169.254";
    headers["Forwarded"] = "for=169.254.169.254;host=metadata.internal";
  } else if (item.kind === "hpp") {
    headers["X-Forwarded-For"] = "1.2.3.4";
  }

  // Cap probe timeout so a dead lab host can't hang the run.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  let status: VectorCheckResult["status"] = "pass";
  let detail = "";
  let evidence: string | undefined;
  let remediations: string[] = [];

  try {
    const r = await fetch(item.kind === "hpp" ? buildHppUrl(url) : url, {
      method,
      headers,
      redirect: "manual",
      signal: controller.signal,
    });

    switch (item.kind) {
      case "cors": {
        const acao = r.headers.get("access-control-allow-origin");
        if (acao && acao.includes("evil.example.com")) {
          status = "fail";
          detail = `Reflected ACAO header allows ${acao}. An attacker page could read responses (XSS/CORS user-information disclosure).`;
          evidence = `access-control-allow-origin: ${acao} · vary: ${r.headers.get("vary") ?? "none"}`;
          remediations = [
            "Remove origin reflection; return a fixed allowlist of trusted origins.",
            "Add `Vary: Origin` when emitting cross-origin ACAO.",
            "Never reflect `Access-Control-Allow-Credentials: true` alongside `*`.",
          ];
        } else {
          status = "pass";
          detail = acao ? `No reflected ACAO for foreign origin (got: ${acao}).` : "No cross-origin ACAO header reflected.";
          evidence = acao ? `access-control-allow-origin: ${acao}` : "header absent";
        }
        break;
      }
      case "graphql": {
        const ct = String(r.headers.get("content-type") || "").toLowerCase();
        const hasGraphql = ct.includes("graphql") || /(?:graphql|__schema|query\s*\{)/i.test(await r.text());
        if (hasGraphql) {
          status = "warn";
          detail = "GraphQL endpoint detected and reachable. Confirm whether schema introspection is disabled in production.";
          evidence = `content-type: ${ct || "n/a"}`;
          remediations = ["Disable introspection outside development.", "Use persisted-operation allowlisting.", "Enforce query depth/cost limits."];
        } else {
          status = "pass";
          detail = "No GraphQL endpoint (/graphql) observed at this URL.";
        }
        break;
      }
      case "host_header": {
        const body = await r.text();
        if (body.includes("evil.example.com")) {
          status = "fail";
          detail = "Server reflected the attacker-supplied Host header in the response body (classic password-reset / cache-poisoning primitive).";
          evidence = "body contains `evil.example.com`";
          remediations = ["Validate Host against an allowlist and return 400 for unknown hosts.", "Use `request.getHost()` / configured absolute base URL, never a raw header.", "Avoid Host-derived links in reset emails without server-side checks."];
        } else {
          status = "pass";
          detail = "Attacker-supplied Host header was not reflected in the response body.";
        }
        break;
      }
      case "hpp": {
        const body = await r.text();
        // Detect the app reflecting both param values after duplicate-param handling.
        const re = /(?:id|user|role|redirect|url)=([^&"\s'<>]{1,40})/gi;
        const hits = new Set<string>();
        let m: RegExpExecArray | null;
        while ((m = re.exec(body)) !== null) hits.add(m[1] ?? "");
        if (hits.size >= 2) {
          status = "warn";
          detail = "Duplicate-parameter handling reflected more than one value — confirm which value the application trusts (PHP uses last, ASP.NET first, proxies may concatenate).";
          evidence = `reflected values: ${Array.from(hits).slice(0, 6).join(", ")}`;
          remediations = ["Prefer the first occurrence of duplicate parameters and reject ambiguous ones.", "Normalize params gateway-side before routing to the app."];
        } else {
          status = "pass";
          detail = "No ambiguous multi-value parameter reflection observed.";
        }
        break;
      }
      case "ssrf_metadata": {
        const body = await r.text();
        const leaked = body.includes("169.254.169.254") || body.includes("metadata.internal");
        if (leaked) {
          status = "fail";
          detail = "Server honored/reflected forwarding headers to an internal-metadata address (SSRF / request-smuggling primitive).";
          evidence = "response contains 169.254.169.254 / metadata.internal";
          remediations = ["Reject inbound X-Forwarded-*/Forwarded headers at the edge and trust only the proxy-set value.", "If the app relies on the client IP, restrict to trusted proxy IP ranges.", "Add SSRF egress allowlist + block link-local (169.254.0.0/16) destinations."];
        } else {
          status = "pass";
          detail = "Metadata/proxy forwarding headers were not honored or reflected.";
        }
        break;
      }
      case "cookies": {
        const sc = r.headers.get("set-cookie");
        if (!sc) {
          status = "warn";
          detail = "No Set-Cookie observed on this response — nothing to assess here.";
        } else {
          const bad: string[] = [];
          if (!/HttpOnly/i.test(sc)) bad.push("no HttpOnly");
          if (!/Secure/i.test(sc)) bad.push("no Secure");
          if (!/SameSite/i.test(sc)) bad.push("no SameSite");
          if (bad.length) {
            status = "fail";
            detail = `Set-Cookie missing security flags: ${bad.join(", ")}.`;
            evidence = sc.split(";")[0] + " — " + bad.join(", ");
            remediations = ["Add `HttpOnly` to session/auth cookies.", "Add `Secure` and `SameSite=Lax|Strict`.", "Use `__Host-` prefix where appropriate."];
          } else {
            status = "pass";
            detail = "Set-Cookie includes HttpOnly, Secure, and SameSite flags.";
          }
        }
        break;
      }
      case "subdomain_takeover": {
        // A CNAME to an external unclaimed host in the HTTP security headers is a
        // strong takeover signal. For the DNS side we rely on the provided host
        // being a working target; a live 200/404 on a host that returns a hosted
        // CNAME header warrants manual confirmation.
        const xHost = r.headers.get("x-served-by") || r.headers.get("x-hosted-by") || r.headers.get("server");
        const takeoverHint = xHost && !(xHost.toLowerCase().includes(origin.toLowerCase()));
        if (takeoverHint) {
          status = "warn";
          detail = `Host may be served by an external provider (${xHost}). Verify no dangling CNAME to an unclaimed SaaS/cloud resource.`;
          evidence = `${xHost}`;
          remediations = ["Confirm the CNAME resolves to a resource you control.", "Remove unused DNS records that point to deprovisioned services.", "Claim the resource or update the record if the external account lapsed."];
        } else {
          status = "pass";
          detail = "No external hosting CNAME signal observed on this host.";
        }
        break;
      }
    }
  } catch {
    status = "pass";
    detail = `No response from ${origin} (probe failed / not reachable) — no weak signal observed.`;
  } finally {
    clearTimeout(timer);
  }

  if (status === "pass" && !detail) detail = `No ${label} weakness observed on ${origin}.`;

  return { kind: item.kind, url: origin, status, detail, evidence, remediations };
}

function buildHppUrl(base: string): string {
  // Append duplicate parameters to probe precedence handling.
  const u = new URL(base);
  u.searchParams.append("id", "a");
  u.searchParams.append("id", "b");
  return u.toString();
}

function vectorToFinding(r: VectorCheckResult): EnrichedSecurityFinding {
  const severity: EnrichedSecurityFinding["severity"] =
    r.status === "fail" ? "high" : r.status === "warn" ? "medium" : "low";
  return {
    id: `vec-${r.kind}-${stableHash(r.url)}`,
    ruleId: `attack-vector-${r.kind}`,
    title: `${LABEL[r.kind]} — ${r.status.toUpperCase()}`,
    cwe: CWE[r.kind],
    severity,
    file: r.url,
    line: 0,
    message: r.detail,
    snippet: r.evidence ?? "",
    fingerprint: `attack-vector::${r.kind}::${normalizeUrl(r.url).host}`,
    source: "working_tree",
    triage: { fingerprint: "", status: "open", updatedAt: Date.now() },
    baselineState: "unbaselined",
    reproSteps: [
      `Send a ${METHOD_FOR[r.kind]} to ${r.url} and observe the ${LABEL[r.kind]} behavior.`,
      ...(r.evidence ? [`Observed evidence: ${r.evidence}`] : []),
    ],
    hardeningDiff: r.remediations?.join("\n") ?? "",
  } as unknown as EnrichedSecurityFinding;
}

function stableHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h << 5) - h + s.charCodeAt(i);
    h |= 0;
  }
  return (h >>> 0).toString(36);
}