import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildAttackSurfaceAndThreatModel,
  maskSecretValue,
  SecurityScopeStore,
} from "./security-suite.ts";

export interface RedactedRequestSnapshot {
  id: string;
  label: string;
  ts: number;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBodyPreview?: string;
  status: number;
  statusText: string;
  latencyMs: number;
  responseHeaders: Record<string, string>;
  bodyPreview: string;
  bodyBytes: number;
  bodyHash: string;
  /** Engagement the authorized host belongs to — ties this exchange to the scope decision that permitted it. */
  engagementId?: string;
  /** id of the scope audit event that authorized this request. */
  scopeDecisionId?: string;
}

export interface EndpointProbeRow {
  method: string;
  path: string;
  sourceFile?: string;
  sourceLine?: number;
  unauthStatus: number | null;
  authStatus: number | null;
  latencyMs: number;
  group: "public" | "protected" | "needs_review" | "other";
  flagReason?: string;
}

export interface HeaderAuditCheck {
  header: string;
  present: boolean;
  value?: string;
  status: "pass" | "warn" | "fail";
  recommendation: string;
}

export interface CookieAuditCheck {
  name: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  issues: string[];
}

export interface TechStackExposureItem {
  signal: string;
  value: string;
  risk: "medium" | "low" | "info";
  note: string;
}

export interface HeaderCookieStackReport {
  targetUrl: string;
  status: number;
  latencyMs: number;
  score: number;
  headers: HeaderAuditCheck[];
  cookies: CookieAuditCheck[];
  techStack: TechStackExposureItem[];
}

export interface AuthzMatrixRow {
  path: string;
  anonStatus: number | null;
  userAStatus: number | null;
  userBStatus: number | null;
  adminStatus: number | null;
  verticalRisk: "ok" | "flag" | "na";
  horizontalRisk: "ok" | "flag" | "na";
  note: string;
}

export interface InputSinkMappingItem {
  file: string;
  inputs: Array<{ line: number; kind: string; snippet: string }>;
  sinks: Array<{ line: number; kind: string; snippet: string }>;
  risk: "high" | "medium" | "low";
  recommendation: string;
}

export interface TargetAuditState {
  targetBaseUrl: string;
  snapshots: RedactedRequestSnapshot[];
  updatedAt: number;
}

const SENSITIVE_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api-key|x-csrf-token)$/i;

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_RE.test(k.trim())) {
      out[k] = "<REDACTED>";
    } else {
      out[k] = maskSecretValue(String(v));
    }
  }
  return out;
}

export function redactBodyText(body: string, maxLen = 1500): string {
  return body
    .slice(0, maxLen)
    .split("\n")
    .map((line) => maskSecretValue(line))
    .join("\n");
}

export class TargetAuditStore {
  private readonly filePath: string;

  constructor(workspaceDir: string) {
    this.filePath = path.join(path.resolve(workspaceDir), ".harness", "target-audit.json");
  }

  async load(): Promise<TargetAuditState> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TargetAuditState>;
      return {
        targetBaseUrl: typeof parsed.targetBaseUrl === "string" ? parsed.targetBaseUrl : "http://127.0.0.1:4310",
        snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return { targetBaseUrl: "http://127.0.0.1:4310", snapshots: [], updatedAt: 0 };
    }
  }

  async setTargetBaseUrl(targetBaseUrl: string): Promise<TargetAuditState> {
    const cur = await this.load();
    cur.targetBaseUrl = targetBaseUrl.trim().replace(/\/+$/, "");
    cur.updatedAt = Date.now();
    await this.save(cur);
    return cur;
  }

  async addSnapshot(snap: RedactedRequestSnapshot): Promise<TargetAuditState> {
    const cur = await this.load();
    cur.snapshots = [snap, ...cur.snapshots].slice(0, 30);
    cur.updatedAt = Date.now();
    await this.save(cur);
    return cur;
  }

  async clearSnapshots(): Promise<TargetAuditState> {
    const cur = await this.load();
    cur.snapshots = [];
    cur.updatedAt = Date.now();
    await this.save(cur);
    return cur;
  }

  private async save(state: TargetAuditState): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }
}

const SENSITIVE_ROUTE_RE =
  /\/(?:admin|users|account|profile|settings|config|keys|secrets|tokens|billing|audit|export|backup|internal|debug|metrics|env|permissions)/i;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 4500,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal, redirect: "manual" });
  } finally {
    clearTimeout(timer);
  }
}

export async function runEndpointInventory(input: {
  workspaceDir: string;
  targetBaseUrl: string;
  sessionHeaders?: Record<string, string>;
  extraPaths?: string[];
  fetchImpl?: typeof fetch;
}): Promise<{
  targetBaseUrl: string;
  totalProbed: number;
  counts: Record<EndpointProbeRow["group"], number>;
  endpoints: EndpointProbeRow[];
}> {
  const scope = new SecurityScopeStore(input.workspaceDir);
  const check = await scope.isUrlAllowed(input.targetBaseUrl);
  if (!check.allowed) {
    throw new Error(check.reason || "Target URL is outside the authorized scope allowlist.");
  }

  const base = input.targetBaseUrl.trim().replace(/\/+$/, "");
  const surf = await buildAttackSurfaceAndThreatModel(input.workspaceDir, []);
  const routeMap = new Map<string, { file?: string; line?: number }>();
  routeMap.set("/", {});
  for (const r of surf.surfaces.routes) {
    if (r.label.startsWith("/") && !r.label.includes("*") && !r.label.includes(":")) {
      if (!routeMap.has(r.label)) routeMap.set(r.label, { file: r.file, line: r.line });
    }
  }
  for (const ep of input.extraPaths ?? []) {
    const clean = ep.trim();
    if (clean.startsWith("/") && !routeMap.has(clean)) routeMap.set(clean, {});
  }

  const entries = Array.from(routeMap.entries()).slice(0, 28);
  const hasSession = Boolean(input.sessionHeaders && Object.keys(input.sessionHeaders).length > 0);
  const endpoints: EndpointProbeRow[] = [];

  for (const [routePath, meta] of entries) {
    const target = `${base}${routePath}`;
    const started = Date.now();
    let unauthStatus: number | null = null;
    let authStatus: number | null = null;
    try {
      const r1 = await fetchWithTimeout(target, { method: "GET" }, 2500, input.fetchImpl);
      unauthStatus = r1.status;
    } catch {
      unauthStatus = null;
    }
    if (hasSession) {
      try {
        const r2 = await fetchWithTimeout(
          target,
          { method: "GET", headers: input.sessionHeaders },
          2500,
          input.fetchImpl,
        );
        authStatus = r2.status;
      } catch {
        authStatus = null;
      }
    }
    const latencyMs = Math.max(1, Date.now() - started);

    let group: EndpointProbeRow["group"] = "other";
    let flagReason: string | undefined;
    if (unauthStatus === 401 || unauthStatus === 403) {
      group = "protected";
    } else if (unauthStatus !== null && unauthStatus >= 200 && unauthStatus < 300) {
      if (SENSITIVE_ROUTE_RE.test(routePath)) {
        group = "needs_review";
        flagReason = "Sensitive-looking endpoint returned 2xx without authentication — verify intended access control.";
      } else {
        group = "public";
      }
    }
    endpoints.push({
      method: "GET",
      path: routePath,
      sourceFile: meta.file,
      sourceLine: meta.line,
      unauthStatus,
      authStatus,
      latencyMs,
      group,
      flagReason,
    });
  }

  const counts: Record<EndpointProbeRow["group"], number> = {
    public: 0,
    protected: 0,
    needs_review: 0,
    other: 0,
  };
  for (const e of endpoints) counts[e.group]++;

  return {
    targetBaseUrl: base,
    totalProbed: endpoints.length,
    counts,
    endpoints,
  };
}

export async function executeTargetRequest(input: {
  workspaceDir: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  label?: string;
  fetchImpl?: typeof fetch;
}): Promise<RedactedRequestSnapshot> {
  const scope = new SecurityScopeStore(input.workspaceDir);
  const check = await scope.isUrlAllowed(input.url, { action: "target_request" });
  if (!check.allowed) {
    throw new Error(check.reason || "Target URL is outside the authorized scope allowlist.");
  }

  const method = (input.method || "GET").toUpperCase();
  if (!["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"].includes(method)) {
    throw new Error(`Method "${method}" is disabled in non-destructive Target Audit mode.`);
  }

  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (k.trim()) reqHeaders[k.trim()] = String(v);
  }

  const started = Date.now();
  const res = await fetchWithTimeout(
    input.url,
    {
      method,
      headers: reqHeaders,
      body: method !== "GET" && method !== "HEAD" && input.body ? input.body : undefined,
    },
    6000,
    input.fetchImpl,
  );
  const latencyMs = Math.max(1, Date.now() - started);
  const rawText = method === "HEAD" ? "" : await res.text().catch(() => "");
  const bodyBytes = Buffer.byteLength(rawText, "utf8");
  const bodyHash = createHash("sha256").update(rawText).digest("hex").slice(0, 12);

  const respHeadersRaw: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    respHeadersRaw[k] = v;
  });

  // Always redact secrets/tokens in saved snapshots and reports
  return {
    id: `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    label: (input.label || `${method} ${new URL(input.url).pathname}`).slice(0, 80),
    ts: Date.now(),
    method,
    url: input.url,
    requestHeaders: redactHeaders(reqHeaders),
    requestBodyPreview: input.body ? redactBodyText(input.body, 500) : undefined,
    status: res.status,
    statusText: res.statusText || "",
    latencyMs,
    responseHeaders: redactHeaders(respHeadersRaw),
    bodyPreview: redactBodyText(rawText, 1800),
    bodyBytes,
    bodyHash,
    engagementId: check.engagementId,
    scopeDecisionId: check.decisionId,
  };
}

export async function runHeaderCookieStackAudit(input: {
  workspaceDir: string;
  targetUrl: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): Promise<HeaderCookieStackReport> {
  const scope = new SecurityScopeStore(input.workspaceDir);
  const check = await scope.isUrlAllowed(input.targetUrl);
  if (!check.allowed) {
    throw new Error(check.reason || "Target URL is outside the authorized scope allowlist.");
  }

  const started = Date.now();
  const res = await fetchWithTimeout(
    input.targetUrl,
    { method: "GET", headers: input.headers },
    5000,
    input.fetchImpl,
  );
  const latencyMs = Math.max(1, Date.now() - started);
  const h = res.headers;

  const headerRules: Array<{
    name: string;
    validate: (val: string | null) => { status: "pass" | "warn" | "fail"; rec: string };
  }> = [
    {
      name: "Strict-Transport-Security",
      validate: (v) =>
        v && /max-age=\d{5,}/i.test(v)
          ? { status: "pass", rec: "HSTS enabled with strong max-age." }
          : { status: "warn", rec: "Add `Strict-Transport-Security: max-age=31536000; includeSubDomains` over HTTPS." },
    },
    {
      name: "Content-Security-Policy",
      validate: (v) =>
        !v
          ? { status: "fail", rec: "Add a Content-Security-Policy restricting script-src and frame-ancestors." }
          : /unsafe-eval|unsafe-inline/i.test(v)
            ? { status: "warn", rec: "CSP present, but avoid `'unsafe-inline'` / `'unsafe-eval'` where possible." }
            : { status: "pass", rec: "CSP configured." },
    },
    {
      name: "X-Frame-Options",
      validate: (v) =>
        v && /^(?:DENY|SAMEORIGIN)$/i.test(v.trim())
          ? { status: "pass", rec: "Clickjacking protection set." }
          : { status: "fail", rec: "Set `X-Frame-Options: DENY` (or CSP `frame-ancestors 'none'`)." },
    },
    {
      name: "X-Content-Type-Options",
      validate: (v) =>
        v?.toLowerCase().includes("nosniff")
          ? { status: "pass", rec: "MIME sniffing disabled." }
          : { status: "fail", rec: "Set `X-Content-Type-Options: nosniff`." },
    },
    {
      name: "Referrer-Policy",
      validate: (v) =>
        v
          ? { status: "pass", rec: "Referrer-Policy set." }
          : { status: "warn", rec: "Add `Referrer-Policy: strict-origin-when-cross-origin`." },
    },
    {
      name: "Permissions-Policy",
      validate: (v) =>
        v
          ? { status: "pass", rec: "Permissions-Policy set." }
          : { status: "warn", rec: "Add Permissions-Policy to disable unused browser APIs (camera, mic, geolocation)." },
    },
    {
      name: "Access-Control-Allow-Origin",
      validate: (v) =>
        !v
          ? { status: "pass", rec: "No wildcard CORS header exposed." }
          : v.trim() === "*"
            ? { status: "warn", rec: "Wildcard CORS (`*`) detected — verify no authenticated data is returned." }
            : { status: "pass", rec: `Explicit CORS origin: ${v}` },
    },
  ];

  const headerChecks: HeaderAuditCheck[] = headerRules.map((rule) => {
    const val = h.get(rule.name);
    const out = rule.validate(val);
    return {
      header: rule.name,
      present: Boolean(val),
      value: val ? maskSecretValue(val) : undefined,
      status: out.status,
      recommendation: out.rec,
    };
  });

  // Parse Set-Cookie headers safely (never store cookie value!)
  const rawCookies: string[] =
    typeof (h as { getSetCookie?: () => string[] }).getSetCookie === "function"
      ? (h as { getSetCookie: () => string[] }).getSetCookie()
      : h.get("set-cookie")
        ? [h.get("set-cookie")!]
        : [];

  const cookies: CookieAuditCheck[] = rawCookies.map((raw) => {
    const parts = raw.split(";").map((p) => p.trim());
    const name = (parts[0] ?? "cookie").split("=")[0]?.trim() || "cookie";
    const lower = parts.slice(1).map((p) => p.toLowerCase());
    const httpOnly = lower.includes("httponly");
    const secure = lower.includes("secure");
    const ssPart = lower.find((p) => p.startsWith("samesite="));
    const sameSite = ssPart ? ssPart.split("=")[1] || "none" : "unset";
    const issues: string[] = [];
    if (!httpOnly) issues.push("Missing HttpOnly flag");
    if (!secure) issues.push("Missing Secure flag");
    if (sameSite === "unset" || sameSite === "none") issues.push(`Weak SameSite (${sameSite})`);
    return { name, httpOnly, secure, sameSite, issues };
  });

  // Passive tech-stack & exposure header signals
  const techStack: TechStackExposureItem[] = [];
  const passiveHeaders = ["server", "x-powered-by", "x-aspnet-version", "x-generator", "via", "x-runtime"];
  for (const name of passiveHeaders) {
    const v = h.get(name);
    if (!v) continue;
    const hasVer = /\d+\.\d+/.test(v);
    techStack.push({
      signal: name,
      value: v,
      risk: hasVer ? "medium" : "low",
      note: hasVer
        ? "Exposes exact software version banner — consider stripping or generalizing in production."
        : "Identifies runtime/proxy layer.",
    });
  }

  let score = 100;
  for (const c of headerChecks) {
    if (c.status === "fail") score -= 14;
    else if (c.status === "warn") score -= 6;
  }
  for (const ck of cookies) score -= ck.issues.length * 5;
  score = Math.max(0, Math.min(100, score));

  return {
    targetUrl: input.targetUrl,
    status: res.status,
    latencyMs,
    score,
    headers: headerChecks,
    cookies,
    techStack,
  };
}

export async function runAuthzBoundaryMatrix(input: {
  workspaceDir: string;
  targetBaseUrl: string;
  paths: string[];
  userAHeaders?: Record<string, string>;
  userBHeaders?: Record<string, string>;
  adminHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): Promise<{ targetBaseUrl: string; rows: AuthzMatrixRow[] }> {
  const scope = new SecurityScopeStore(input.workspaceDir);
  const check = await scope.isUrlAllowed(input.targetBaseUrl);
  if (!check.allowed) {
    throw new Error(check.reason || "Target URL is outside the authorized scope allowlist.");
  }

  const base = input.targetBaseUrl.trim().replace(/\/+$/, "");
  const probe = async (url: string, headers?: Record<string, string>): Promise<{ status: number | null; hash: string }> => {
    try {
      const r = await fetchWithTimeout(url, { method: "GET", headers }, 3000, input.fetchImpl);
      const txt = await r.text().catch(() => "");
      const hash = createHash("sha256").update(txt).digest("hex").slice(0, 12);
      return { status: r.status, hash };
    } catch {
      return { status: null, hash: "" };
    }
  };

  const rows: AuthzMatrixRow[] = [];
  const hasA = Boolean(input.userAHeaders && Object.keys(input.userAHeaders).length);
  const hasB = Boolean(input.userBHeaders && Object.keys(input.userBHeaders).length);
  const hasAdmin = Boolean(input.adminHeaders && Object.keys(input.adminHeaders).length);

  for (const rawPath of input.paths.slice(0, 15)) {
    const p = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const url = `${base}${p}`;
    const anon = await probe(url);
    const userA = hasA ? await probe(url, input.userAHeaders) : { status: null, hash: "" };
    const userB = hasB ? await probe(url, input.userBHeaders) : { status: null, hash: "" };
    const admin = hasAdmin ? await probe(url, input.adminHeaders) : { status: null, hash: "" };

    const isPrivileged = /\/(?:admin|manage|internal|audit|keys|billing|system)/i.test(p);
    let verticalRisk: AuthzMatrixRow["verticalRisk"] = "na";
    let horizontalRisk: AuthzMatrixRow["horizontalRisk"] = "na";
    const notes: string[] = [];

    if (isPrivileged) {
      if ((anon.status !== null && anon.status < 300) || (userA.status !== null && userA.status < 300)) {
        verticalRisk = "flag";
        notes.push("Privileged route returned 2xx to non-admin context — verify vertical RBAC guard.");
      } else {
        verticalRisk = "ok";
        notes.push("Privileged route rejected unprivileged request.");
      }
    } else if (hasAdmin && admin.status !== null && admin.status < 300 && userA.status !== null && userA.status >= 400) {
      verticalRisk = "ok";
    }

    if (hasA && hasB && userA.status !== null && userA.status < 300 && userB.status !== null && userB.status < 300) {
      if (userA.hash && userA.hash === userB.hash && /\/(?:users|accounts|orders|projects|sessions|profile|me)\//i.test(p)) {
        horizontalRisk = "flag";
        notes.push("User B received identical 2xx body as User A on user-scoped path — verify object-level ownership (IDOR/BOLA).");
      } else {
        horizontalRisk = "ok";
      }
    }

    rows.push({
      path: p,
      anonStatus: anon.status,
      userAStatus: userA.status,
      userBStatus: userB.status,
      adminStatus: admin.status,
      verticalRisk,
      horizontalRisk,
      note: notes.join(" ") || "Observed status codes recorded.",
    });
  }

  return { targetBaseUrl: base, rows };
}

export async function buildInputReflectionSinkMap(workspaceDir: string): Promise<{
  scannedFiles: number;
  mappings: InputSinkMappingItem[];
}> {
  const root = path.resolve(workspaceDir);
  const SKIP = new Set(["node_modules", ".git", "dist", "build", ".harness", ".venv", "venv", "coverage"]);
  const mappings: InputSinkMappingItem[] = [];
  let scannedFiles = 0;

  const INPUT_RE = /\b(req\.(?:query|body|params|headers)|url\.searchParams\.get|readJsonBody|location\.(?:search|hash)|document\.cookie)\b/;
  const SINK_RE = /\b(innerHTML|outerHTML|dangerouslySetInnerHTML|document\.write|eval\s*\(|new\s+Function|execSync|exec\s*\(|res\.end\s*\(|SELECT\s+.+\$\{)\b/;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5 || scannedFiles >= 200) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (scannedFiles >= 200) break;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) await walk(path.join(dir, e.name), depth + 1);
        continue;
      }
      if (!/\.(?:ts|tsx|js|jsx|mjs|html|py)$/.test(e.name.toLowerCase())) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      try {
        const st = await stat(full);
        if (st.size > 400_000) continue;
        const lines = (await readFile(full, "utf8")).split("\n");
        scannedFiles++;
        const inputs: InputSinkMappingItem["inputs"] = [];
        const sinks: InputSinkMappingItem["sinks"] = [];
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i]!;
          const im = ln.match(INPUT_RE);
          if (im && inputs.length < 8) {
            inputs.push({ line: i + 1, kind: im[1]!, snippet: ln.trim().slice(0, 95) });
          }
          const sm = ln.match(SINK_RE);
          if (sm && sinks.length < 8) {
            sinks.push({ line: i + 1, kind: sm[1]!, snippet: ln.trim().slice(0, 95) });
          }
        }
        if (inputs.length > 0 && sinks.length > 0) {
          const hasHighSink = sinks.some((s) => /innerHTML|dangerouslySetInnerHTML|eval|Function|exec|SELECT/i.test(s.kind));
          mappings.push({
            file: rel,
            inputs,
            sinks,
            risk: hasHighSink ? "high" : "medium",
            recommendation: hasHighSink
              ? "Validate and schema-check inputs before reaching HTML/DOM, SQL, or shell sinks; use textContent/parameterized queries/execFile."
              : "Encode dynamic values with explicit Content-Type headers before writing to responses.",
          });
        }
      } catch {}
    }
  };
  await walk(root, 0);

  mappings.sort((a, b) => (a.risk === "high" ? 0 : 1) - (b.risk === "high" ? 0 : 1) || a.file.localeCompare(b.file));
  return { scannedFiles, mappings: mappings.slice(0, 40) };
}

export function formatTargetAuditMarkdown(input: {
  targetBaseUrl: string;
  allowedHosts: string[];
  snapshots: RedactedRequestSnapshot[];
  headerReport?: HeaderCookieStackReport;
}): string {
  const lines: string[] = [
    "# LightCode⁴ Web Target Audit Evidence Report (Redacted)",
    "",
    `- **Target:** \`${input.targetBaseUrl}\``,
    `- **Authorized Scope Allowlist:** ${input.allowedHosts.map((h) => `\`${h}\``).join(", ")}`,
    `- **Generated:** ${new Date().toISOString()}`,
    "- **Safety:** Non-destructive inspection; Authorization, Cookie, and secret tokens are redacted.",
    "",
  ];
  if (input.headerReport) {
    lines.push(`## Security Headers & Cookies (Score: ${input.headerReport.score}/100)`, "");
    for (const hc of input.headerReport.headers) {
      lines.push(`- **${hc.header}** [${hc.status.toUpperCase()}]: ${hc.present ? `\`${hc.value}\`` : "missing"} — ${hc.recommendation}`);
    }
    if (input.headerReport.cookies.length) {
      lines.push("", "### Cookies", "");
      for (const c of input.headerReport.cookies) {
        lines.push(`- \`${c.name}\`: HttpOnly=${c.httpOnly}, Secure=${c.secure}, SameSite=${c.sameSite}${c.issues.length ? ` (Issues: ${c.issues.join(", ")})` : ""}`);
      }
    }
    if (input.headerReport.techStack.length) {
      lines.push("", "### Tech-Stack & Exposure Headers", "");
      for (const t of input.headerReport.techStack) {
        lines.push(`- \`${t.signal}: ${t.value}\` [${t.risk}] — ${t.note}`);
      }
    }
    lines.push("");
  }
  lines.push(`## Saved Redacted Request/Response Evidence (${input.snapshots.length})`, "");
  if (!input.snapshots.length) {
    lines.push("No request snapshots saved yet.");
  } else {
    for (const s of input.snapshots) {
      lines.push(`### ${s.label} — HTTP ${s.status} (${s.latencyMs}ms)`);
      lines.push(`- **URL:** \`${s.method} ${s.url}\``);
      lines.push(`- **Captured:** ${new Date(s.ts).toISOString()} · **Body:** ${s.bodyBytes} bytes (sha256:${s.bodyHash})`);
      lines.push(`- **Request Headers (redacted):** \`${JSON.stringify(s.requestHeaders)}\``);
      lines.push("", "```text", s.bodyPreview.slice(0, 600), "```", "");
    }
  }
  return lines.join("\n");
}
