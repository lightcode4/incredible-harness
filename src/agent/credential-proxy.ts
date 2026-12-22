import { randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolDefinition } from "./types.ts";

export interface ProxyServiceEntry {
  name: string;
  baseUrl: string;
  headerName: string;
  headerPrefix?: string;
  secretValue: string;
  allowedMethods?: string[];
}

export interface ProxyServicePublicInfo {
  name: string;
  baseUrl: string;
  headerName: string;
  allowedMethods: string[];
  proxyUrl: string;
}

function readBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Proxy request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Zero-Exposure Credential / Agent Proxy:
 * Binds to `127.0.0.1` on an ephemeral port and injects API keys/auth headers
 * server-side for registered upstream services so secrets never enter the agent's
 * shell environment (`process.env`) and any accidental secret echo is scrubbed.
 */
export class CredentialProxy {
  private readonly services = new Map<string, ProxyServiceEntry>();
  private readonly token = randomBytes(24).toString("base64url");
  private server: http.Server | null = null;
  private port = 0;
  private requestCount = 0;

  registerService(entry: ProxyServiceEntry): void {
    const key = entry.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    if (!key) throw new Error("Invalid proxy service name");
    const parsed = new URL(entry.baseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Proxy service baseUrl must be http(s)");
    }
    this.services.set(key, {
      ...entry,
      name: key,
      baseUrl: entry.baseUrl.replace(/\/+$/, ""),
      allowedMethods: entry.allowedMethods?.length ? entry.allowedMethods.map((m) => m.toUpperCase()) : ["GET", "POST", "PUT", "PATCH", "DELETE"],
    });
  }

  removeService(name: string): boolean {
    return this.services.delete(name.trim().toLowerCase());
  }

  getToken(): string {
    return this.token;
  }

  getPort(): number {
    return this.port;
  }

  isRunning(): boolean {
    return this.server !== null && this.port > 0;
  }

  listServices(): ProxyServicePublicInfo[] {
    const base = this.port ? `http://127.0.0.1:${this.port}` : "http://127.0.0.1:<port>";
    return Array.from(this.services.values()).map((s) => ({
      name: s.name,
      baseUrl: s.baseUrl,
      headerName: s.headerName,
      allowedMethods: s.allowedMethods ?? ["GET", "POST", "PUT", "PATCH", "DELETE"],
      proxyUrl: `${base}/proxy/${s.name}`,
    }));
  }

  stats(): { running: boolean; port: number; serviceCount: number; requestCount: number; services: ProxyServicePublicInfo[] } {
    return {
      running: this.isRunning(),
      port: this.port,
      serviceCount: this.services.size,
      requestCount: this.requestCount,
      services: this.listServices(),
    };
  }

  private verifyToken(candidate: string | undefined): boolean {
    if (!candidate) return false;
    const a = Buffer.from(this.token, "utf8");
    const b = Buffer.from(candidate, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Scrub any registered secret from response text so an upstream echo endpoint cannot leak keys. */
  scrubSecrets(text: string): string {
    let out = text;
    for (const s of this.services.values()) {
      if (s.secretValue && s.secretValue.length >= 6 && out.includes(s.secretValue)) {
        out = out.split(s.secretValue).join("[REDACTED_BY_LC4_PROXY]");
      }
    }
    return out;
  }

  async start(): Promise<number> {
    if (this.server && this.port) return this.port;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address() as AddressInfo | null;
        this.port = addr?.port ?? 0;
        resolve();
      });
    });
    return this.port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const authToken = String(req.headers["x-lc4-proxy-token"] || "");
    if (!this.verifyToken(authToken)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid or missing X-LC4-Proxy-Token" }));
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
    const match = /^\/proxy\/([a-z0-9_-]+)(\/.*)?$/i.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Route must be /proxy/<service>/<path>" }));
      return;
    }

    const svcName = match[1]!.toLowerCase();
    const tailPath = match[2] || "";
    const svc = this.services.get(svcName);
    if (!svc) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Unknown proxy service "${svcName}"` }));
      return;
    }

    const method = (req.method || "GET").toUpperCase();
    if (svc.allowedMethods && !svc.allowedMethods.includes(method)) {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Method ${method} not allowed for service "${svcName}"` }));
      return;
    }

    try {
      this.requestCount += 1;
      const upstreamUrl = `${svc.baseUrl}${tailPath}${url.search}`;
      const fwdHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (["host", "connection", "content-length", "x-lc4-proxy-token", "authorization", svc.headerName.toLowerCase()].includes(lower)) {
          continue;
        }
        if (typeof v === "string") fwdHeaders[k] = v;
      }
      fwdHeaders[svc.headerName] = svc.headerPrefix ? `${svc.headerPrefix}${svc.secretValue}` : svc.secretValue;

      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
      const upstreamRes = await fetch(upstreamUrl, {
        method,
        headers: fwdHeaders,
        body: body && body.length ? new Uint8Array(body) : undefined,
      });

      const ct = upstreamRes.headers.get("content-type") || "application/octet-stream";
      const isTextLike = /text|json|xml|javascript|form/i.test(ct);
      if (isTextLike) {
        const rawText = await upstreamRes.text();
        const scrubbed = this.scrubSecrets(rawText);
        res.writeHead(upstreamRes.status, { "Content-Type": ct });
        res.end(scrubbed);
      } else {
        const buf = Buffer.from(await upstreamRes.arrayBuffer());
        res.writeHead(upstreamRes.status, { "Content-Type": ct });
        res.end(buf);
      }
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Proxy upstream error: ${err instanceof Error ? err.message : String(err)}` }));
    }
  }
}

export function createCredentialProxyTool(proxy: CredentialProxy): ToolDefinition {
  return {
    name: "credential_proxy",
    category: "security",
    description:
      "Inspect the Zero-Exposure Credential Proxy status and list registered upstream proxy URLs (secrets are injected server-side outside the shell environment and scrubbed from responses).",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "list"], description: "Action to perform (default: status)." },
      },
    },
    async execute() {
      if (!proxy.isRunning()) {
        await proxy.start().catch(() => {});
      }
      const st = proxy.stats();
      const lines = [
        `Credential Proxy: ${st.running ? `RUNNING on 127.0.0.1:${st.port}` : "STOPPED"} (${st.serviceCount} services, ${st.requestCount} requests)`,
        ...st.services.map((s) => `- ${s.name}: ${s.proxyUrl} -> ${s.baseUrl} (injects ${s.headerName})`),
      ];
      return { content: lines.join("\n"), metadata: st };
    },
  };
}
