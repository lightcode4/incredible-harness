import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadHarnessConfig } from "../agent/config.ts";

/**
 * Request-time hardening for the local Mission Control API.
 *
 * The server binds 127.0.0.1 by default, but a localhost bind alone does not stop
 * DNS rebinding, cross-site form/fetch CSRF, or a prompt-injected page driving the
 * offensive-lab routes. This guard is deliberately fail-closed and cheap:
 *
 *  1. Host allowlist      — defeats DNS rebinding (Host: attacker.tld).
 *  2. Origin allowlist    — rejects cross-site mutations from any web page.
 *  3. Optional API token  — set LIGHTCODE_API_TOKEN to require a shared secret.
 *  4. Offensive-lab gate  — /api/cyber/* offense routes need explicit opt-in
 *                           (config.labEnabled) plus a signed-off scope file.
 */

export interface GuardInput {
  method: string;
  pathname: string;
  headers: Record<string, string | string[] | undefined>;
  boundHost: string;
  port: number;
  workspaceDir: string;
  apiToken?: string;
}

export interface GuardBlock {
  status: number;
  body: Record<string, unknown>;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Paths that perform active offensive actions or synthesize attack tooling. */
const OFFENSIVE_PREFIXES = [
  "/api/cyber/run",
  "/api/cyber/c2",
  "/api/cyber/bruter",
  "/api/cyber/dirfuzz",
  "/api/cyber/payload",
  "/api/cyber/jailbreak",
  "/api/cyber/spam",
  "/api/cyber/listener",
  "/api/cyber/wifi",
  "/api/cyber/wireless",
  "/api/cyber/lab",
  "/api/cyber/post",
  "/api/cyber/osint",
  "/api/cyber/breach-check",
  "/api/cyber/cloud-enum",
  "/api/cyber/port-scan",
  "/api/cyber/smb-scan",
  "/api/cyber/snmp-scan",
  "/api/cyber/env/exec",
  "/api/cyber/env/hashcrack",
];

function headerValue(headers: GuardInput["headers"], name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

function isMutating(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

function hostnameOf(value: string): string | undefined {
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isOffensive(pathname: string): boolean {
  return OFFENSIVE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

async function hasScopeAttestation(workspaceDir: string): Promise<{ ok: boolean; reason: string }> {
  const file = path.join(workspaceDir, ".harness", "security-scope.json");
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as {
      attested?: boolean;
      entries?: Array<{ host?: string; expiresAt?: number | null }>;
    };
    const entries = Array.isArray(raw.entries) ? raw.entries : [];
    if (entries.length === 0) return { ok: false, reason: "scope file has no authorized targets" };
    const live = entries.filter((e) => e.expiresAt == null || e.expiresAt > Date.now());
    if (live.length === 0) return { ok: false, reason: "all scope entries are expired" };
    if (raw.attested !== true) {
      return { ok: false, reason: 'add "attested": true to .harness/security-scope.json after reviewing the targets' };
    }
    return { ok: true, reason: `${live.length} authorized target(s)` };
  } catch {
    return { ok: false, reason: `missing or unreadable ${file}` };
  }
}

export async function evaluateRequestGuard(input: GuardInput): Promise<GuardBlock | null> {
  const { method, pathname, headers, boundHost, port, apiToken, workspaceDir } = input;

  // 1) Host allowlist — only when we are bound to loopback. If the operator
  //    explicitly bound to 0.0.0.0 they have chosen LAN exposure.
  if (LOOPBACK.has(boundHost)) {
    const hostHeader = headerValue(headers, "host");
    const host = hostHeader ? hostnameOf(hostHeader) : undefined;
    if (host && !LOOPBACK.has(host)) {
      return { status: 403, body: { error: "Host not allowed (possible DNS rebinding).", code: "BAD_HOST" } };
    }
  }

  // 2) Origin allowlist. Applied to reads as well as writes: a page on another site
  //    can issue simple GETs at localhost, and refusing them outright is cheaper than
  //    reasoning about which handlers happen to have side effects. Non-browser clients
  //    send no Origin and are unaffected, as are <img>/link loads.
  //    When Live Share / LAN binding (!LOOPBACK.has(boundHost)) is active, allow
  //    strictly same-origin requests (Origin host + port match the Host header) so
  //    teammates on LAN, Tailscale, or a tunnel can collaborate without CSRF bypass.
  {
    const origin = headerValue(headers, "origin");
    if (origin) {
      const ohost = hostnameOf(origin);
      const rawHost = headerValue(headers, "host") ?? "";
      const hostHeaderHost = rawHost ? hostnameOf(rawHost) : undefined;
      const hostHeaderPort = (() => {
        const m = /:(\d+)$/.exec(rawHost);
        if (m?.[1]) return m[1];
        if (rawHost && !LOOPBACK.has(hostHeaderHost ?? "")) {
          return origin.startsWith("https://") ? "443" : "80";
        }
        return String(port);
      })();
      const originPort = (() => {
        try {
          return new URL(origin).port || (origin.startsWith("https") ? "443" : "80");
        } catch {
          return "";
        }
      })();
      const isLoopbackOrigin = ohost !== undefined && LOOPBACK.has(ohost) && originPort === hostHeaderPort;
      const isSameOriginNonLoopback =
        !LOOPBACK.has(boundHost) &&
        ohost !== undefined &&
        hostHeaderHost !== undefined &&
        ohost === hostHeaderHost &&
        originPort === hostHeaderPort;
      const ok = isLoopbackOrigin || isSameOriginNonLoopback;
      if (!ok) {
        return { status: 403, body: { error: "Cross-origin request blocked.", code: "BAD_ORIGIN" } };
      }
    }
  }

  if (isMutating(method)) {
    // 3) Optional shared-secret token (off by default so the bundled UI works).
    if (apiToken) {
      const provided = headerValue(headers, "x-lightcode-token");
      if (provided !== apiToken) {
        return { status: 401, body: { error: "Missing or invalid X-LightCode-Token.", code: "UNAUTHORIZED" } };
      }
    }
  }

  // 4) Offensive lab gate — fail closed regardless of scope file.
  if (isOffensive(pathname)) {
    const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as { labEnabled?: boolean } }));
    if (!config.labEnabled) {
      return {
        status: 403,
        body: {
          error: "Offensive security lab is disabled. Defense-only scanners remain available.",
          code: "LAB_DISABLED",
          hint: 'Set "labEnabled": true in harness.config.json only for authorized engagements.',
        },
      };
    }
    const scope = await hasScopeAttestation(workspaceDir);
    if (!scope.ok) {
      return {
        status: 403,
        body: { error: `Offensive lab blocked: ${scope.reason}.`, code: "SCOPE_NOT_ATTESTED" },
      };
    }
  }

  return null;
}
