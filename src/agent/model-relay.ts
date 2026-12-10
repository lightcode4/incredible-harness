import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LLMProvider, Message } from "./types.ts";

function estimateRelayCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const m = model.toLowerCase();
  let inRate = 3;
  let outRate = 15;
  if (m.includes("haiku") || m.includes("mini") || m.includes("flash") || m.includes("nano")) {
    inRate = 0.25;
    outRate = 1.25;
  } else if (m.includes("opus")) {
    inRate = 15;
    outRate = 75;
  }
  return (inputTokens * inRate + outputTokens * outRate) / 1_000_000;
}

export interface RelayGuestRecord {
  id: string;
  label: string;
  deviceName?: string;
  provider: string;
  allowedModels: string[];
  tokenHash: string;
  tokenPrefix: string;
  createdAt: number;
  expiresAt: number;
  maxSpendUsd: number;
  spentUsd: number;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  lastUsedAt?: number;
  revoked?: boolean;
}

export interface RelayPairingCode {
  code: string;
  label: string;
  provider: string;
  allowedModels: string[];
  ttlHours: number;
  maxSpendUsd: number;
  createdAt: number;
  expiresAt: number;
  used?: boolean;
}

export interface RelayLanAddress {
  interfaceName: string;
  address: string;
  kind: "tailscale" | "lan" | "loopback";
}

export interface ModelRelayStatus {
  running: boolean;
  host: string;
  port: number | null;
  urls: Array<{ label: string; url: string; kind: "tailscale" | "lan" | "loopback" }>;
  activeGuests: number;
  pendingPairings: number;
}

export interface ModelRelayOptions {
  /** Path to persist guest tokens/usage (default: `~/.harness/model-relay.json`). */
  storageFile?: string;
  /** Resolve the host's LLMProvider for a guest request (keeps host API keys strictly in-memory on host). */
  resolveProvider: (req: {
    guest: RelayGuestRecord;
    provider: string;
    model: string;
  }) => Promise<LLMProvider>;
  /** Optional list of default model IDs advertised on `/v1/models` when guest has `["*"]`. */
  listDefaultModels?: (provider: string) => Promise<string[]>;
}

function sha256Hex(val: string): string {
  return createHash("sha256").update(val).digest("hex");
}

function safeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function generatePairingCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(8);
  let out = "LC4-";
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += "-";
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

function generateGuestToken(): string {
  return `lc4g_${randomBytes(24).toString("hex")}`;
}

/**
 * Discovers local LAN & Tailscale IPv4 addresses for sharing the relay across devices.
 */
export function detectLanAddresses(): RelayLanAddress[] {
  const out: RelayLanAddress[] = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family !== "IPv4") continue;
      if (addr.internal) {
        out.push({ interfaceName: name, address: addr.address, kind: "loopback" });
        continue;
      }
      // Tailscale uses CGNAT 100.64.0.0/10
      const parts = addr.address.split(".").map(Number);
      const isTailscale = parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127;
      out.push({
        interfaceName: name,
        address: addr.address,
        kind: isTailscale ? "tailscale" : "lan",
      });
    }
  }
  // Sort: tailscale first, then LAN, then loopback
  const rank = { tailscale: 0, lan: 1, loopback: 2 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

function isModelAllowed(requested: string, allowlist: string[]): boolean {
  if (!allowlist.length) return true;
  const reqLow = requested.trim().toLowerCase();
  for (const rule of allowlist) {
    const r = rule.trim().toLowerCase();
    if (!r || r === "*") return true;
    if (r.endsWith("*")) {
      if (reqLow.startsWith(r.slice(0, -1))) return true;
    } else if (reqLow === r) {
      return true;
    }
  }
  return false;
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += b.byteLength;
    if (total > 8 * 1024 * 1024) throw new Error("Request body too large");
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(data));
}

function normalizeIncomingMessages(raw: unknown): Message[] {
  if (!Array.isArray(raw)) return [];
  const out: Message[] = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const rec = m as { role?: string; content?: unknown };
    const role = rec.role === "system" || rec.role === "assistant" || rec.role === "user" ? rec.role : "user";
    let text = "";
    if (typeof rec.content === "string") {
      text = rec.content;
    } else if (Array.isArray(rec.content)) {
      text = rec.content
        .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text || "") : ""))
        .join("\n");
    }
    out.push({ role, content: text });
  }
  return out;
}

/**
 * LightCode4 Model Relay & Local GPU Share:
 * - Zero MITM, zero CA certs, zero consumer OAuth scraping.
 * - Exposes a clean OpenAI-compatible `/v1/models` + `/v1/chat/completions` relay over LAN/Tailscale.
 * - Issues single-use pairing codes exchanged for hashed, expiring, model-scoped, spend-capped guest bearer tokens.
 * - Host API keys and local GPU models stay strictly on the host machine.
 */
export class ModelRelayManager {
  private readonly storageFile: string;
  private readonly opts: ModelRelayOptions;
  private server: http.Server | null = null;
  private listenHost = "0.0.0.0";
  private listenPort: number | null = null;
  private guests: RelayGuestRecord[] = [];
  private pairings: RelayPairingCode[] = [];
  private loaded = false;

  constructor(options: ModelRelayOptions) {
    this.opts = options;
    this.storageFile = options.storageFile ?? path.join(os.homedir(), ".harness", "model-relay.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.storageFile, "utf8");
      const parsed = JSON.parse(raw) as { guests?: RelayGuestRecord[] };
      this.guests = Array.isArray(parsed.guests) ? parsed.guests : [];
    } catch {
      this.guests = [];
    }
  }

  private async save(): Promise<void> {
    try {
      await mkdir(path.dirname(this.storageFile), { recursive: true });
      await writeFile(this.storageFile, JSON.stringify({ guests: this.guests }, null, 2) + "\n", "utf8");
    } catch {
      // Non-fatal
    }
  }

  private prunePairings(): void {
    const now = Date.now();
    this.pairings = this.pairings.filter((p) => !p.used && p.expiresAt > now);
  }

  async createPairingCode(input: {
    label?: string;
    provider?: string;
    allowedModels?: string[];
    ttlHours?: number;
    maxSpendUsd?: number;
  }): Promise<RelayPairingCode> {
    await this.load();
    this.prunePairings();
    const ttlHours = Math.max(0.25, Math.min(720, Number(input.ttlHours || 24)));
    const maxSpendUsd = Math.max(0, Number(input.maxSpendUsd ?? 0));
    const allowedModels = Array.isArray(input.allowedModels) && input.allowedModels.length > 0
      ? input.allowedModels.map((s) => s.trim()).filter(Boolean)
      : ["*"];
    const now = Date.now();
    const entry: RelayPairingCode = {
      code: generatePairingCode(),
      label: (input.label || "Guest Device").trim().slice(0, 60),
      provider: (input.provider || "ollama").trim().toLowerCase(),
      allowedModels,
      ttlHours,
      maxSpendUsd,
      createdAt: now,
      expiresAt: now + 10 * 60 * 1000, // pairing code itself expires in 10 minutes
    };
    this.pairings.push(entry);
    return { ...entry };
  }

  async exchangePairingCode(code: string, deviceName?: string): Promise<{
    token: string;
    guest: RelayGuestRecord;
  }> {
    await this.load();
    this.prunePairings();
    const clean = String(code || "").trim().toUpperCase();
    const match = this.pairings.find((p) => !p.used && safeStrEqual(p.code, clean));
    if (!match) {
      throw new Error("Invalid or expired pairing code.");
    }
    match.used = true;
    const token = generateGuestToken();
    const now = Date.now();
    const guest: RelayGuestRecord = {
      id: `guest_${randomBytes(6).toString("hex")}`,
      label: match.label,
      deviceName: deviceName?.trim().slice(0, 80) || undefined,
      provider: match.provider,
      allowedModels: match.allowedModels.slice(),
      tokenHash: sha256Hex(token),
      tokenPrefix: token.slice(0, 12) + "…",
      createdAt: now,
      expiresAt: now + Math.round(match.ttlHours * 3600 * 1000),
      maxSpendUsd: match.maxSpendUsd,
      spentUsd: 0,
      requestCount: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    this.guests.unshift(guest);
    await this.save();
    return { token, guest: { ...guest } };
  }

  private authenticateBearer(req: IncomingMessage): { guest?: RelayGuestRecord; error?: string; status?: number } {
    const auth = String(req.headers.authorization || "").trim();
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (!token) {
      return { status: 401, error: "Missing Authorization: Bearer <guest-token> header." };
    }
    const h = sha256Hex(token);
    const guest = this.guests.find((g) => safeStrEqual(g.tokenHash, h));
    if (!guest) {
      return { status: 401, error: "Invalid guest token." };
    }
    if (guest.revoked) {
      return { status: 401, error: "Guest token has been revoked by the host." };
    }
    if (Date.now() > guest.expiresAt) {
      return { status: 401, error: "Guest token has expired. Request a new pairing code from the host." };
    }
    return { guest };
  }

  async listGuests(): Promise<RelayGuestRecord[]> {
    await this.load();
    return this.guests.map((g) => ({ ...g }));
  }

  listPendingPairings(): RelayPairingCode[] {
    this.prunePairings();
    return this.pairings.map((p) => ({ ...p }));
  }

  async revokeGuest(guestId: string): Promise<boolean> {
    await this.load();
    const g = this.guests.find((x) => x.id === guestId);
    if (!g) return false;
    g.revoked = true;
    await this.save();
    return true;
  }

  async revokeAll(): Promise<number> {
    await this.load();
    let count = 0;
    for (const g of this.guests) {
      if (!g.revoked) {
        g.revoked = true;
        count++;
      }
    }
    this.pairings = [];
    await this.save();
    return count;
  }

  getStatus(): ModelRelayStatus {
    this.prunePairings();
    const now = Date.now();
    const activeGuests = this.guests.filter((g) => !g.revoked && g.expiresAt > now).length;
    const urls: ModelRelayStatus["urls"] = [];
    if (this.server && this.listenPort) {
      if (this.listenHost === "127.0.0.1" || this.listenHost === "localhost") {
        urls.push({ label: "Local", url: `http://127.0.0.1:${this.listenPort}`, kind: "loopback" });
      } else {
        for (const iface of detectLanAddresses()) {
          if (iface.kind === "loopback") continue;
          urls.push({
            label: iface.kind === "tailscale" ? `Tailscale (${iface.interfaceName})` : `LAN (${iface.interfaceName})`,
            url: `http://${iface.address}:${this.listenPort}`,
            kind: iface.kind,
          });
        }
        urls.push({ label: "Local", url: `http://127.0.0.1:${this.listenPort}`, kind: "loopback" });
      }
    }
    return {
      running: Boolean(this.server && this.listenPort),
      host: this.listenHost,
      port: this.listenPort,
      urls,
      activeGuests,
      pendingPairings: this.pairings.length,
    };
  }

  async start(options?: { host?: string; port?: number }): Promise<ModelRelayStatus> {
    await this.load();
    if (this.server && this.listenPort) {
      return this.getStatus();
    }
    this.listenHost = options?.host ?? "0.0.0.0";
    const wantPort = options?.port ?? 4870;

    const srv = http.createServer(async (req, res) => {
      try {
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          });
          res.end();
          return;
        }

        const url = new URL(req.url || "/", "http://127.0.0.1");

        if (req.method === "GET" && url.pathname === "/relay/health") {
          sendJson(res, 200, { ok: true, service: "lightcode4-model-relay" });
          return;
        }

        if (req.method === "POST" && url.pathname === "/relay/pair") {
          const body = await readJsonBody<{ code?: string; deviceName?: string }>(req);
          try {
            const { token, guest } = await this.exchangePairingCode(String(body.code || ""), body.deviceName);
            const models =
              guest.allowedModels.includes("*") && this.opts.listDefaultModels
                ? await this.opts.listDefaultModels(guest.provider).catch(() => [])
                : guest.allowedModels.filter((m) => m !== "*");
            const hostHeader = req.headers.host || `127.0.0.1:${this.listenPort}`;
            sendJson(res, 200, {
              ok: true,
              token,
              baseUrl: `http://${hostHeader}/v1`,
              provider: guest.provider,
              label: guest.label,
              allowedModels: guest.allowedModels,
              models,
              expiresAt: guest.expiresAt,
              maxSpendUsd: guest.maxSpendUsd,
            });
          } catch (err) {
            sendJson(res, 401, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (req.method === "GET" && url.pathname === "/v1/models") {
          const auth = this.authenticateBearer(req);
          if (!auth.guest) {
            sendJson(res, auth.status ?? 401, { error: { message: auth.error, type: "auth_error" } });
            return;
          }
          const guest = auth.guest;
          const allModels =
            guest.allowedModels.includes("*") && this.opts.listDefaultModels
              ? await this.opts.listDefaultModels(guest.provider).catch(() => [])
              : guest.allowedModels.filter((m) => m !== "*");
          const list = allModels.length ? allModels : [`${guest.provider}/default`];
          sendJson(res, 200, {
            object: "list",
            data: list.map((id) => ({
              id,
              object: "model",
              created: Math.floor(guest.createdAt / 1000),
              owned_by: `lightcode4-relay:${guest.provider}`,
            })),
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
          const auth = this.authenticateBearer(req);
          if (!auth.guest) {
            sendJson(res, auth.status ?? 401, { error: { message: auth.error, type: "auth_error" } });
            return;
          }
          const guest = auth.guest;

          // Hard spend cap guard
          if (guest.maxSpendUsd > 0 && guest.spentUsd >= guest.maxSpendUsd) {
            sendJson(res, 402, {
              error: {
                message: `Guest spend cap reached ($${guest.spentUsd.toFixed(4)} / $${guest.maxSpendUsd.toFixed(2)}).`,
                type: "budget_exceeded",
              },
            });
            return;
          }

          const body = await readJsonBody<{
            model?: string;
            messages?: unknown[];
            stream?: boolean;
            temperature?: number;
            max_tokens?: number;
          }>(req);

          const requestedModel = String(body.model || guest.allowedModels.find((m) => m !== "*") || "default");
          if (!isModelAllowed(requestedModel, guest.allowedModels)) {
            sendJson(res, 403, {
              error: {
                message: `Model "${requestedModel}" is not in this guest token's allowlist (${guest.allowedModels.join(", ")}).`,
                type: "model_not_allowed",
              },
            });
            return;
          }

          const messages = normalizeIncomingMessages(body.messages);
          const sysMsg = messages.find((m) => m.role === "system")?.content;
          const chatMsgs = messages.filter((m) => m.role !== "system");
          const provider = await this.opts.resolveProvider({
            guest,
            provider: guest.provider,
            model: requestedModel,
          });
          if (!provider) {
            sendJson(res, 503, {
              error: { message: "No provider available for this guest token.", type: "provider_unavailable" },
            });
            return;
          }
          const modelId = requestedModel === "default" ? provider.defaultModel : requestedModel;
          const isLocal = ["ollama", "gguf", "lmstudio", "vllm", "mlx", "mock"].includes(guest.provider);
          const completionId = `chatcmpl-lc4-${randomBytes(8).toString("hex")}`;
          const created = Math.floor(Date.now() / 1000);

          const streamFn = provider.stream?.bind(provider);
          if (body.stream && !streamFn) {
            // Provider cannot stream: fall through to the non-streaming path below
            // instead of dereferencing a missing method.
            body.stream = false;
          }

          if (body.stream) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              "Access-Control-Allow-Origin": "*",
            });
            let inTok = 0;
            let outTok = 0;
            if (!streamFn) throw new Error("stream unavailable");
            for await (const chunk of streamFn({
              model: modelId,
              systemPrompt: sysMsg,
              messages: chatMsgs,
              tools: [],
              temperature: body.temperature,
              maxTokens: body.max_tokens,
            })) {
              if (chunk.type === "text_delta" && chunk.text) {
                const payload = {
                  id: completionId,
                  object: "chat.completion.chunk",
                  created,
                  model: modelId,
                  choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }],
                };
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
              } else if (chunk.type === "usage" && chunk.usage) {
                inTok += chunk.usage.inputTokens;
                outTok += chunk.usage.outputTokens;
              }
            }
            const doneChunk = {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelId,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            };
            res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();

            const cost = isLocal ? 0 : estimateRelayCostUsd(modelId, inTok, outTok);
            guest.requestCount++;
            guest.inputTokens += inTok;
            guest.outputTokens += outTok;
            guest.spentUsd += cost;
            guest.lastUsedAt = Date.now();
            await this.save();
            return;
          }

          const resp = await provider.complete({
            model: modelId,
            systemPrompt: sysMsg,
            messages: chatMsgs,
            tools: [],
            temperature: body.temperature,
            maxTokens: body.max_tokens,
          });
          const inTok = resp.usage?.inputTokens ?? 0;
          const outTok = resp.usage?.outputTokens ?? 0;
          const cost = isLocal ? 0 : estimateRelayCostUsd(modelId, inTok, outTok);
          guest.requestCount++;
          guest.inputTokens += inTok;
          guest.outputTokens += outTok;
          guest.spentUsd += cost;
          guest.lastUsedAt = Date.now();
          await this.save();

          sendJson(res, 200, {
            id: completionId,
            object: "chat.completion",
            created,
            model: modelId,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: resp.content },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: inTok,
              completion_tokens: outTok,
              total_tokens: inTok + outTok,
            },
          });
          return;
        }

        // Explicitly block everything else (no /v1/files, no fine-tuning, no arbitrary proxying)
        sendJson(res, 404, { error: { message: `Endpoint not permitted on LightCode4 Model Relay: ${url.pathname}` } });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } });
        } else {
          res.end();
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(wantPort, this.listenHost, () => {
        srv.off("error", reject);
        resolve();
      });
    });

    const addr = srv.address();
    this.server = srv;
    this.listenPort = typeof addr === "object" && addr ? addr.port : wantPort;
    return this.getStatus();
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.listenPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

/**
 * Receiver helper: exchanges a one-time pairing code against a remote LightCode4 host's
 * `/relay/pair` endpoint and returns the ready-to-save OpenAI-compatible provider details.
 */
export async function pairWithRemoteRelay(options: {
  url: string;
  code: string;
  deviceName?: string;
}): Promise<{
  token: string;
  baseUrl: string;
  provider: string;
  label: string;
  allowedModels: string[];
  models: string[];
  expiresAt: number;
  maxSpendUsd: number;
}> {
  const base = options.url.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const res = await fetch(`${base}/relay/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: options.code.trim(),
      deviceName: options.deviceName || os.hostname(),
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    token?: string;
    baseUrl?: string;
    provider?: string;
    label?: string;
    allowedModels?: string[];
    models?: string[];
    expiresAt?: number;
    maxSpendUsd?: number;
  };
  if (!res.ok || !data.ok || !data.token || !data.baseUrl) {
    throw new Error(data.error || `Pairing failed (HTTP ${res.status})`);
  }
  return {
    token: data.token,
    baseUrl: data.baseUrl,
    provider: data.provider || "relay",
    label: data.label || "Remote LightCode4",
    allowedModels: data.allowedModels ?? ["*"],
    models: data.models ?? [],
    expiresAt: data.expiresAt ?? Date.now() + 86400_000,
    maxSpendUsd: data.maxSpendUsd ?? 0,
  };
}
