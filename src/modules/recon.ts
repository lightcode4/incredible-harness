/**
 * Reconnaissance Module
 *
 * Subdomain enumeration, port scanning, technology fingerprinting,
 * DNS lookups, and URL crawling — all zero external dependencies.
 *
 * Every function is async, error-safe, and returns a structured result
 * so callers can inspect status without try/catch or log parsing.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { resolve4, resolveCname, resolveMx, resolveNs, resolveTxt } from "node:dns/promises";

// ── Types ────────────────────────────────────────────────────────

export interface ReconTarget {
  domain: string;
  ip?: string;
}

export interface SubdomainResult {
  subdomain: string;
  source: string;
  ip?: string;
}

export interface PortResult {
  port: number;
  protocol: "tcp" | "udp";
  state: "open" | "closed" | "filtered";
  service?: string;
  banner?: string;
}

export interface TechResult {
  name: string;
  version?: string;
  confidence: number; // 0–1
  evidence: string;
}

export interface DnsRecord {
  type: "A" | "CNAME" | "MX" | "NS" | "TXT";
  value: string;
  ttl?: number;
}

export interface HttpProbeResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  bodySnippet: string;
  title?: string;
  server?: string;
  contentType?: string;
}

export interface ReconResult {
  ok: boolean;
  target: ReconTarget;
  subdomains: SubdomainResult[];
  ports: PortResult[];
  techStack: TechResult[];
  dnsRecords: DnsRecord[];
  httpProbes: HttpProbeResult[];
  error?: string;
  durationMs: number;
  summary: string;
}

export interface ScanOptions {
  subdomainSources?: string[];
  portRange?: [number, number];
  commonPorts?: number[];
  concurrency?: number;
  timeoutMs?: number;
  httpProbe?: boolean;
  dnsLookup?: boolean;
}

// ── Defaults ──────────────────────────────────────────────────────

const COMMON_PORTS: number[] = [
  21, 22, 23, 25, 53, 80, 110, 111, 135, 139, 143, 443, 445,
  465, 587, 993, 995, 1433, 1521, 2049, 3306, 3389, 5432, 5900,
  5901, 6379, 6443, 8080, 8443, 9000, 9090, 27017,
];

const SUBDOMAIN_SOURCES = ["crtsh", "dns"];

const TECH_PATTERNS: Array<{ name: string; regex: RegExp; confidence: number }> = [
  { name: "nginx", regex: /nginx/i, confidence: 0.9 },
  { name: "Apache", regex: /Apache/i, confidence: 0.9 },
  { name: "Cloudflare", regex: /cloudflare/i, confidence: 0.8 },
  { name: "WordPress", regex: /wp-content|wp-includes|wordpress/i, confidence: 0.9 },
  { name: "React", regex: /_react|react\.js|react-dom/i, confidence: 0.7 },
  { name: "Next.js", regex: /__NEXT_DATA__|_next\/static/i, confidence: 0.9 },
  { name: "Vue.js", regex: /vue\.js|vue\.min\.js|__VUE/i, confidence: 0.9 },
  { name: "Angular", regex: /angular\.js|ng-app|ng-version/i, confidence: 0.8 },
  { name: "Django", regex: /django|csrfmiddlewaretoken/i, confidence: 0.8 },
  { name: "Rails", regex: /rails|csrf-param|csrf-token/i, confidence: 0.8 },
  { name: "Express", regex: /express/i, confidence: 0.6 },
  { name: "PHP", regex: /X-Powered-By:\s*PHP/i, confidence: 0.9 },
  { name: "Node.js", regex: /server:\s*node\.js/i, confidence: 0.8 },
  { name: "IIS", regex: /Microsoft-IIS/i, confidence: 0.9 },
  { name: "Joomla", regex: /joomla/i, confidence: 0.7 },
  { name: "Shopify", regex: /shopify|myshopify/i, confidence: 0.9 },
  { name: "GitHub Pages", regex: /GitHub\.com/i, confidence: 0.7 },
  { name: "Netlify", regex: /Netlify/i, confidence: 0.8 },
  { name: "Vercel", regex: /Vercel/i, confidence: 0.8 },
  { name: "Fastly", regex: /Fastly/i, confidence: 0.7 },
  { name: "Akamai", regex: /akamai/i, confidence: 0.7 },
];

// ── TCP Port Scanner ──────────────────────────────────────────────

async function tcpConnect(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<PortResult> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: timeoutMs });
    const started = Date.now();

    socket.on("connect", () => {
      const elapsed = Date.now() - started;
      socket.end();
      resolve({
        port,
        protocol: "tcp",
        state: "open",
        service: guessService(port),
        banner: `connected in ${elapsed}ms`,
      });
    });

    socket.on("error", (err: NodeJS.ErrnoException) => {
      socket.destroy();
      if (err.code === "ECONNREFUSED") {
        resolve({ port, protocol: "tcp", state: "closed", service: guessService(port) });
      } else if (err.code === "EHOSTUNREACH" || err.code === "ENETUNREACH") {
        resolve({ port, protocol: "tcp", state: "filtered", service: guessService(port) });
      } else {
        resolve({ port, protocol: "tcp", state: "closed", service: guessService(port) });
      }
    });

    socket.on("timeout", () => {
      socket.destroy();
      resolve({ port, protocol: "tcp", state: "filtered", service: guessService(port) });
    });
  });
}

function guessService(port: number): string {
  const map: Record<number, string> = {
    21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS",
    80: "HTTP", 110: "POP3", 111: "RPC", 135: "MSRPC", 139: "NetBIOS",
    143: "IMAP", 443: "HTTPS", 445: "SMB", 465: "SMTPS", 587: "SMTP",
    993: "IMAPS", 995: "POP3S", 1433: "MSSQL", 1521: "Oracle",
    2049: "NFS", 3306: "MySQL", 3389: "RDP", 5432: "PostgreSQL",
    5900: "VNC", 5901: "VNC-1", 6379: "Redis", 6443: "HTTPS-Alt",
    8080: "HTTP-Proxy", 8443: "HTTPS-Alt", 9000: "HTTP-Alt",
    9090: "HTTP-Alt", 27017: "MongoDB",
  };
  return map[port] ?? "unknown";
}

// ── Subdomain Enumeration ─────────────────────────────────────────

async function enumCrtsh(domain: string): Promise<SubdomainResult[]> {
  try {
    const res = await fetch(`https://crt.sh/?q=%25.${domain}&output=json`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{ name_value: string }>;
    const seen = new Set<string>();
    const results: SubdomainResult[] = [];
    for (const entry of data) {
      for (const name of entry.name_value.split("\n")) {
        const trimmed = name.trim().toLowerCase();
        if (trimmed.endsWith(`.${domain}`) && !seen.has(trimmed) && trimmed.includes(".")) {
          seen.add(trimmed);
          results.push({ subdomain: trimmed, source: "crtsh" });
        }
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function enumDns(domain: string): Promise<SubdomainResult[]> {
  // Basic: attempt common subdomain prefixes via A record lookup
  const prefixes = [
    "www", "mail", "admin", "api", "dev", "test", "staging", "blog",
    "cdn", "static", "assets", "img", "images", "media", "video",
    "docs", "help", "support", "status", "app", "portal", "webmail",
    "vpn", "remote", "git", "jenkins", "jira", "confluence", "wiki",
    "monitor", "grafana", "prometheus", "kibana", "ns1", "ns2",
    "mx", "smtp", "pop", "imap", "calendar", "drive", "cloud",
    "login", "auth", "sso", "idp", "console", "dashboard", "analytics",
  ];

  const results: SubdomainResult[] = [];
  for (const prefix of prefixes) {
    const sub = `${prefix}.${domain}`;
    try {
      const ips = await resolve4(sub);
      results.push({ subdomain: sub, source: "dns", ip: ips[0] });
    } catch {
      // no such host — skip
    }
  }
  return results;
}

// ── DNS Records ──────────────────────────────────────────────────

async function collectDnsRecords(domain: string): Promise<DnsRecord[]> {
  const records: DnsRecord[] = [];

  // A records
  try {
    const a = await resolve4(domain);
    for (const ip of a) records.push({ type: "A", value: ip });
  } catch { /* not found */ }

  // CNAME
  try {
    const cname = await resolveCname(domain);
    for (const c of cname) records.push({ type: "CNAME", value: c });
  } catch { /* not found */ }

  // MX
  try {
    const mx = await resolveMx(domain);
    for (const m of mx) records.push({ type: "MX", value: `${m.exchange} (priority ${m.priority})` });
  } catch { /* not found */ }

  // NS
  try {
    const ns = await resolveNs(domain);
    for (const n of ns) records.push({ type: "NS", value: n });
  } catch { /* not found */ }

  // TXT
  try {
    const txt = await resolveTxt(domain);
    for (const t of txt) records.push({ type: "TXT", value: t.join(" ") });
  } catch { /* not found */ }

  return records;
}

// ── HTTP Probing ──────────────────────────────────────────────────

async function httpProbe(
  host: string,
  port: number,
  useTls: boolean,
  timeoutMs: number,
): Promise<HttpProbeResult | null> {
  const protocol = useTls ? "https" : "http";
  const url = `${protocol}://${host}:${port}/`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
      headers: { "User-Agent": "LightCode4-Recon/1.0" },
    });
    const body = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => { headers[k] = v; });

    // Extract title
    const titleMatch = body.match(/<title[^>]*>([^<]+)<\/title>/i);
    const titleRaw = titleMatch?.[1];
    const title = titleRaw ? titleRaw.trim() : undefined;

    return {
      url,
      status: res.status,
      headers,
      bodySnippet: body.slice(0, 500).replace(/\s+/g, " ").trim(),
      title,
      server: headers["server"],
      contentType: headers["content-type"],
    };
  } catch {
    return null;
  }
}

function fingerprintTech(headers: Record<string, string>, body: string): TechResult[] {
  const found: TechResult[] = [];
  const combined = `${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n")}\n${body}`;

  for (const pattern of TECH_PATTERNS) {
    const match = combined.match(pattern.regex);
    if (match) {
      found.push({
        name: pattern.name,
        confidence: pattern.confidence,
        evidence: match[0].slice(0, 120),
      });
    }
  }

  return found;
}

// ── Rate-limited concurrency ──────────────────────────────────────

async function* concurrencyLimiter<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): AsyncGenerator<R> {
  const queue = [...items];
  const results: R[] = [];

  // Bounded worker pool: spawn up to `concurrency` workers, each of which pulls
  // the next item off the shared queue until it is drained. No index tracking,
  // no re-racing of settled promises — the pool terminates deterministically.
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  async function worker(): Promise<void> {
    while (queue.length > 0) {
      const item = queue.shift()!;
      results.push(await fn(item));
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  for (const r of results) yield r;
}

// ── Main scan orchestrator ────────────────────────────────────────

export interface FullReconOptions {
  subdomainSources?: string[];
  portRange?: [number, number];
  commonPorts?: number[];
  concurrency?: number;
  timeoutMs?: number;
  httpProbe?: boolean;
  dnsLookup?: boolean;
  domain: string;
}

/**
 * Run full reconnaissance against a domain.
 *
 * Enumerates subdomains (crt.sh + DNS brute), scans common/open ports,
 * fingerprints HTTP services, and collects DNS records.
 *
 * Always returns a structured ReconResult — never throws.
 */
export async function fullRecon(options: FullReconOptions): Promise<ReconResult> {
  const startedAt = Date.now();
  const domain = options.domain.toLowerCase().trim();
  const timeoutMs = options.timeoutMs ?? 8_000;
  const concurrency = options.concurrency ?? 20;
  const doHttp = options.httpProbe !== false;
  const doDns = options.dnsLookup !== false;

  const result: ReconResult = {
    ok: false,
    target: { domain },
    subdomains: [],
    ports: [],
    techStack: [],
    dnsRecords: [],
    httpProbes: [],
    durationMs: 0,
    summary: "",
  };

  try {
    // ── Phase 1: Subdomain enumeration ──
    const [crtshResults, dnsResults] = await Promise.all([
      enumCrtsh(domain),
      enumDns(domain),
    ]);

    // Merge & deduplicate subdomains
    const seenSubs = new Set<string>();
    for (const s of [...crtshResults, ...dnsResults]) {
      if (!seenSubs.has(s.subdomain)) {
        seenSubs.add(s.subdomain);
        result.subdomains.push(s);
      }
    }

    // Collect unique IPs from subdomains
    const uniqueIps = new Set<string>();
    for (const s of result.subdomains) {
      if (s.ip) uniqueIps.add(s.ip);
    }

    // Also resolve the root domain
    try {
      const rootIps = await resolve4(domain);
      for (const ip of rootIps) uniqueIps.add(ip);
    } catch { /* root domain may not have A record */ }

    const targetsForPortScan = uniqueIps.size > 0
      ? [...uniqueIps]
      : [domain];

    // ── Phase 2: Port scanning ──
    const portsToScan = options.commonPorts ?? COMMON_PORTS;
    if (options.portRange) {
      const [start, end] = options.portRange;
      for (let p = start; p <= end; p++) {
        if (!portsToScan.includes(p)) portsToScan.push(p);
      }
    }

    const openPorts: PortResult[] = [];
    for (const host of targetsForPortScan) {
      for (const portResult of await scanPorts(host, portsToScan, timeoutMs, concurrency)) {
        if (portResult.state === "open") {
          openPorts.push(portResult);
        }
      }
    }
    result.ports = openPorts;

    // ── Phase 3: HTTP probing ──
    if (doHttp) {
      const httpPorts = openPorts.filter((p) => [80, 443, 8080, 8443, 6443, 9090, 9000].includes(p.port));
      const probeHosts = targetsForPortScan.slice(0, 5); // limit to first 5 IPs

      for (const host of probeHosts) {
        for (const p of httpPorts) {
          const useTls = [443, 8443, 6443].includes(p.port);
          const probeResult = await httpProbe(host, p.port, useTls, timeoutMs);
          if (probeResult) {
            result.httpProbes.push(probeResult);
            const detectedTech = fingerprintTech(probeResult.headers, probeResult.bodySnippet);
            for (const t of detectedTech) {
              const existing = result.techStack.findIndex((e) => e.name === t.name);
              const current = existing >= 0 ? result.techStack[existing] : undefined;
              if (current) {
                current.confidence = Math.max(current.confidence, t.confidence);
              } else {
                result.techStack.push(t);
              }
            }
          }
        }
      }
    }

    // ── Phase 4: DNS records ──
    if (doDns) {
      result.dnsRecords = await collectDnsRecords(domain);
    }

    result.ok = true;
  } catch (err) {
    result.error = String(err);
  }

  result.durationMs = Date.now() - startedAt;
  result.summary = buildSummary(result);
  return result;
}

// ── Standalone port scan ─────────────────────────────────────────

/**
 * Port scan a single host. Returns all results (open, closed, filtered).
 */
export async function scanPorts(
  host: string,
  ports: number[],
  timeoutMs = 8_000,
  concurrency = 50,
): Promise<PortResult[]> {
  const results: PortResult[] = [];

  const generator = concurrencyLimiter(ports, async (port) => {
    return await tcpConnect(host, port, timeoutMs);
  }, concurrency);

  for await (const r of generator) {
    results.push(r);
  }

  return results.sort((a, b) => a.port - b.port);
}

// ── Simple one-shot recon ─────────────────────────────────────────

/**
 * Quick recon — subdomain enumeration + port scan on common ports + HTTP fingerprinting.
 * Wraps fullRecon with sensible defaults.
 */
export async function quickRecon(domain: string): Promise<ReconResult> {
  return fullRecon({ domain, httpProbe: true, dnsLookup: true });
}

// ── Helpers ───────────────────────────────────────────────────────

function buildSummary(r: ReconResult): string {
  const parts: string[] = [];
  if (r.subdomains.length > 0) parts.push(`${r.subdomains.length} subdomain(s)`);
  if (r.ports.length > 0) parts.push(`${r.ports.length} open port(s)`);
  if (r.techStack.length > 0) parts.push(`${r.techStack.length} tech fingerprint(s)`);
  if (r.dnsRecords.length > 0) parts.push(`${r.dnsRecords.length} DNS record(s)`);
  if (r.error) parts.push(`error: ${r.error}`);
  if (parts.length === 0) parts.push("no data collected");
  return parts.join(", ");
}

// ── Standalone recon entry point ────────────────────────────────

/**
 * Run recon from a JSON body (aligns with cyber-labs pattern).
 */
export async function runRecon(body: {
  domain: string;
  portRange?: [number, number];
  commonPorts?: number[];
  concurrency?: number;
  timeoutMs?: number;
  httpProbe?: boolean;
  dnsLookup?: boolean;
}): Promise<ReconResult> {
  return fullRecon({
    domain: body.domain,
    portRange: body.portRange,
    commonPorts: body.commonPorts,
    concurrency: body.concurrency,
    timeoutMs: body.timeoutMs,
    httpProbe: body.httpProbe,
    dnsLookup: body.dnsLookup,
  });
}