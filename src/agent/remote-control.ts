import { createServer, Server } from "node:http";
import { WebSocketServer } from "ws";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export type RemoteMode = "lan" | "cloudflare" | "direct";

export interface RemoteConfig {
  mode: RemoteMode;
  host: string;
  port: number;
  cloudflareToken?: string;
  cloudflareZone?: string;
  lanBroadcast?: string;
  /**
   * Access token required on the WebSocket upgrade URL (`?token=…`) before any
   * command may be executed. Generated if omitted; exposed via `accessToken`.
   */
  accessToken?: string;
}

export interface RemoteSession {
  id: string;
  clientIp: string;
  connectedAt: number;
  lastActivity: number;
  commands: string[];
  outputs: string[];
  permissions: string[];
  trustLevel: "low" | "medium" | "high";
}

export interface RemoteAgent {
  start(config: RemoteConfig): Promise<RemoteSession>;
  execute(command: string): Promise<string>;
  listSessions(): RemoteSession[];
  terminate(sessionId: string): Promise<void>;
  uploadFile(sessionId: string, localPath: string, remotePath: string): Promise<void>;
  downloadFile(sessionId: string, remotePath: string, localPath: string): Promise<void>;
  screenshot(): Promise<string>;
  listFiles(sessionId: string, dir?: string): Promise<string[]>;
  executeWithApproval(sessionId: string, command: string): Promise<{ success: boolean; output: string }>;
}

export interface RemoteControlAgent {
  start(port: number, publicBaseUrl?: string): RemoteControlStatus;
  stop(): RemoteControlStatus;
  isTokenValid(token: string | null | undefined): boolean;
  status(): RemoteControlStatus;
  renderHtml(): string;
  sendPrompt(prompt: string): Promise<void>;
  approveRequest(requestId: string, approved: boolean): Promise<void>;
}

export class RemoteAgent {
  private config: RemoteConfig;
  private sessions: Map<string, RemoteSession> = new Map();
  private server: Server | null = null;
  private wsServer: any | null = null;
  private readonly sessionDir: string;
  private wsToken = "";

  constructor() {
    this.sessionDir = path.join(process.cwd(), ".harness", "remote");
  }

  /** The access token a WebSocket client must present (`?token=…`) to control this agent. */
  get accessToken(): string {
    return this.wsToken;
  }

  /** Constant-time check of the token on a WebSocket upgrade URL. */
  private verifyWsToken(url: string | undefined): boolean {
    if (!this.wsToken) return false;
    let presented = "";
    try {
      presented = new URL(url ?? "", "http://localhost").searchParams.get("token") ?? "";
    } catch {
      presented = "";
    }
    const a = Buffer.from(this.wsToken, "utf8");
    const b = Buffer.from(presented, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async init(): Promise<void> {
    await mkdir(this.sessionDir, { recursive: true }).catch(() => {});
  }

  async start(config: RemoteConfig): Promise<RemoteSession> {
    this.config = config;
    this.wsToken = config.accessToken || randomBytes(24).toString("base64url");
    const id = randomUUID();
    const session: RemoteSession = {
      id,
      clientIp: "0.0.0.0",
      connectedAt: Date.now(),
      lastActivity: Date.now(),
      commands: [],
      outputs: [],
      permissions: ["execute", "read"],
      trustLevel: "low",
    };
    this.sessions.set(id, session);

    // Start cloudflared if using cloud mode
    if (config.mode === "cloudflare" && config.cloudflareToken) {
      await execFileAsync("cloudflared", ["tcp", "--token", config.cloudflareToken]);
    }

    // Start HTTP server for remote access
    this.server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Remote agent running");
    });
    this.server.listen(config.port, config.host);

    // Start WebSocket server for real-time control
    this.wsServer = new WebSocketServer({ server: this.server });
    this.wsServer.on("connection", (ws: any, req: any) => {
      // Reject any connection that does not present the access token. Without
      // this the WS server is an unauthenticated `bash -c` RCE for anyone who
      // can reach config.host:config.port.
      if (!this.verifyWsToken(req?.url)) {
        try {
          ws.close(1008, "unauthorized");
        } catch {
          /* already closing */
        }
        return;
      }
      ws.on("message", (data: any) => {
        let message: { type?: string; command?: unknown };
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message.type === "execute" && typeof message.command === "string") {
          // Honor the session's execute permission, same as executeWithApproval.
          const session = Array.from(this.sessions.values()).pop();
          if (!session || !session.permissions.includes("execute")) {
            ws.send(JSON.stringify({ type: "error", data: "execute permission denied" }));
            return;
          }
          this.execute(message.command).then((output) => {
            ws.send(JSON.stringify({ type: "output", data: output }));
          });
        }
      });
    });

    return session;
  }

  async execute(command: string): Promise<string> {
    // Find active session or use last one
    const session = Array.from(this.sessions.values()).pop();
    if (!session) throw new Error("No active session");

    session.commands.push(command);
    session.lastActivity = Date.now();

    try {
      const result = await execFileAsync("bash", ["-c", command]);
      return result.stdout;
    } catch (err) {
      return String(err);
    }
  }

  async executeWithApproval(sessionId: string, command: string): Promise<{ success: boolean; output: string }> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Session not found");

    // Check permissions
    if (!session.permissions.includes("execute")) {
      return { success: false, output: "Execute permission denied" };
    }

    try {
      const result = await execFileAsync("bash", ["-c", command]);
      return { success: true, output: result.stdout };
    } catch (err) {
      return { success: false, output: String(err) };
    }
  }

  listSessions(): RemoteSession[] {
    return Array.from(this.sessions.values());
  }

  async terminate(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.sessions.delete(sessionId);
      // Stop cloudflared if running
      try {
        await execFileAsync("pkill", ["cloudflared"]);
      } catch {}
    }
  }

  async uploadFile(sessionId: string, localPath: string, remotePath: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Session not found");

    const content = await readFile(localPath);
    const remoteDir = path.dirname(remotePath);
    await mkdir(path.join(this.sessionDir, sessionId, remoteDir), { recursive: true });
    await writeFile(path.join(this.sessionDir, sessionId, remotePath), content);
  }

  async downloadFile(sessionId: string, remotePath: string, localPath: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Session not found");

    const remoteFile = path.join(this.sessionDir, sessionId, remotePath);
    const content = await readFile(remoteFile);
    await writeFile(localPath, content);
  }

  async screenshot(): Promise<string> {
    try {
      const output = await execFileAsync("screencapture", ["-x", "/tmp/screenshot.png"]);
      return output.stdout;
    } catch {
      return "screenshot-placeholder";
    }
  }

  async listFiles(sessionId: string, dir?: string): Promise<string[]> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Session not found");

    const sessionDir = path.join(this.sessionDir, sessionId);
    const targetDir = dir ? path.join(sessionDir, dir) : sessionDir;

    try {
      const entries = await readdir(targetDir, { withFileTypes: true });
      return entries.map(e => e.name);
    } catch {
      return [];
    }
  }

  async setTrustLevel(sessionId: string, level: "low" | "medium" | "high"): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.trustLevel = level;
      if (level === "high") {
        session.permissions = ["execute", "read", "write", "admin"];
      } else if (level === "medium") {
        session.permissions = ["execute", "read", "write"];
      }
    }
  }

  async listSessionsWithDetails(): Promise<RemoteSession[]> {
    const sessions = Array.from(this.sessions.values());
    return sessions.map(s => ({
      ...s,
      trustLevel: s.trustLevel,
      permissions: s.permissions,
    }));
  }
}

export function createRemoteAgent(config: RemoteConfig): RemoteAgent {
  return new RemoteAgent();
}

// RemoteControlAgent implementation for harness integration
export class RemoteControlAgent {
  private manager: any = null;
  private readonly status: RemoteControlStatus = { enabled: false, urls: [] };

  constructor() {}

  start(port: number, publicBaseUrl?: string): RemoteControlStatus {
    const mgr = new RemoteControlManager();
    this.manager = mgr;
    return mgr.start(port, publicBaseUrl);
  }

  stop(): RemoteControlStatus {
    return this.manager?.stop() ?? this.status;
  }

  isTokenValid(token: string | null | undefined): boolean {
    return this.manager?.isTokenValid(token) ?? false;
  }

  status(): RemoteControlStatus {
    return this.manager?.status(0) ?? this.status;
  }

  renderHtml(): string {
    return this.manager?.renderRemoteControlHtml() ?? "";
  }

  async sendPrompt(prompt: string): Promise<void> {
    if (this.manager) {
      // Send to active remote control session
      try {
        const res = await fetch(this.status().urls[0], {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        });
        if (res.ok) await res.text();
      } catch {
        // Ignore network errors
      }
    }
  }

  async approveRequest(requestId: string, approved: boolean): Promise<void> {
    if (this.manager) {
      try {
        const res = await fetch(this.status().urls[0], {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: requestId, approved }),
        });
        if (res.ok) await res.text();
      } catch {
        // Ignore network errors
      }
    }
  }
}

export function createRemoteControlAgent(): RemoteControlAgent {
  return new RemoteControlAgent();
}
