/**
 * Parallel TCP port scanner — lightweight, zero-dependency network inventory
 * sweep against a host the operator owns or is authorized to test. Uses
 * node:net sockets so it runs identically on Bun and Node 22+, with a
 * concurrency-bounded probe pool so it never exhausts file descriptors.
 *
 * Guardrails:
 *  - Probes only establish a TCP connection (port open check); no payloads,
 *    no service interaction, no modifications to the target.
 *  - Concurrency is capped; per-host timeouts prevent slow targets from
 *    stalling the sweep.
 *  - Intended for authorized lab/QA targets (the same scope the rest of the
 *    security tooling enforces).
 */

import * as net from "node:net";

// ── Types ──────────────────────────────────────────────────────

export interface PortScanOptions {
  /** Max concurrent connection attempts (default 512). */
  concurrency?: number;
  /** Per-port connect timeout in ms (default 1000). */
  timeoutMs?: number;
  /** Only report open ports when true (default true). */
  openOnly?: boolean;
  /** Optional service-name hint for well-known ports. */
  serviceNames?: boolean;
}

export interface PortScanResult {
  host: string;
  scanned: number;
  openPorts: number[];
  elapsedMs: number;
  services: Record<number, string>;
  opened: Array<{ port: number; service: string }>;
}

export interface ScanTarget {
  host: string;
  start: number;
  end: number;
}

const WELL_KNOWN: Record<number, string> = {
  21: "ftp", 22: "ssh", 23: "telnet", 25: "smtp", 53: "dns",
  80: "http", 110: "pop3", 111: "rpcbind", 135: "msrpc",
  139: "netbios-ssn", 143: "imap", 443: "https", 445: "microsoft-ds",
  993: "imaps", 995: "pop3s", 1433: "mssql", 1521: "oracle",
  2049: "nfs", 3306: "mysql", 3389: "rdp", 5432: "postgresql",
  5900: "vnc", 6379: "redis", 8000: "http-alt", 8080: "http-proxy",
  8443: "https-alt", 9200: "elasticsearch", 27017: "mongodb",
};

function serviceName(port: number, enabled: boolean): string {
  if (!enabled) return "";
  return WELL_KNOWN[port] ?? "";
}

/**
 * Probe a single port. Resolves true only if a TCP connection is accepted
 * within the timeout. Rejects invalid ranges defensively.
 */
function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (open: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

/**
 * Run a parallel sweep over [start, end] on the given host. Concurrency is
 * bounded by a simple semaphore so we never open more sockets than allowed.
 */
export async function runParallelScan(
  host: string,
  start: number,
  end: number,
  options: PortScanOptions = {},
): Promise<PortScanResult> {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 512));
  const timeoutMs = options.timeoutMs ?? 1000;
  const serviceNames = options.serviceNames ?? true;

  const lo = Math.max(1, Math.floor(start));
  const hi = Math.min(65535, Math.floor(end));
  const ports: number[] = [];
  for (let p = lo; p <= hi; p++) ports.push(p);

  const t0 = Date.now();
  const openPorts: number[] = [];
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= ports.length) break;
      const port = ports[idx];
      if (port === undefined) break;
      if (await probePort(host, port, timeoutMs)) openPorts.push(port);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, ports.length) }, () => worker());
  await Promise.all(workers);

  openPorts.sort((a, b) => a - b);
  const services: Record<number, string> = {};
  const opened = openPorts.map((p) => {
    const s = serviceName(p, serviceNames);
    if (s) services[p] = s;
    return { port: p, service: s };
  });

  return {
    host,
    scanned: ports.length,
    openPorts,
    elapsedMs: Date.now() - t0,
    services,
    opened,
  };
}

/**
 * Scan a list of targets in parallel (each target itself is a bounded sweep).
 * Useful for sweeping several lab hosts at once.
 */
export async function runParallelScanMany(
  targets: ScanTarget[],
  options: PortScanOptions = {},
): Promise<PortScanResult[]> {
  return Promise.all(
    targets.map((t) => runParallelScan(t.host, t.start, t.end, options)),
  );
}

/** Parse a "host" or "host:start-end" (or "host:single") spec. */
export function parseScanTarget(spec: string): ScanTarget {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("empty scan target");
  if (!trimmed.includes(":")) return { host: trimmed, start: 1, end: 65535 };
  const colon = trimmed.lastIndexOf(":");
  const host = trimmed.slice(0, colon);
  const range = trimmed.slice(colon + 1);
  if (!host) throw new Error(`invalid target: ${spec}`);
  if (range.includes("-")) {
    const parts = range.split("-").map((s) => parseInt(s.trim(), 10));
    const a = parts[0];
    const b = parts[1];
    if (
      a === undefined || b === undefined ||
      !Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > 65535 || a > b
    ) {
      throw new Error(`invalid port range: ${range}`);
    }
    return { host, start: a, end: b };
  }
  const single = parseInt(range.trim(), 10);
  if (!Number.isInteger(single) || single < 1 || single > 65535) {
    throw new Error(`invalid port: ${range}`);
  }
  return { host, start: single, end: single };
}