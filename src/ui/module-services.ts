import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { createBillingManager, type BillingAlert, type BillingManager } from "../agent/billing.ts";
import { createCloudInference, type CloudInference } from "../agent/cloud-inference.ts";
import type { HarnessConfig } from "../agent/config.ts";
import { createFileJail, listFileJails, type FileJail } from "../agent/file-jail.ts";
import { isLocalProviderId, type RoutingConfigStore } from "../agent/local-inventory.ts";
import { createNativeSandbox, NativeSandbox, type SandboxProbe, type SandboxRunResult } from "../agent/native-sandbox.ts";
import { createOpenAIApi, type OpenAIApi } from "../agent/openai-api.ts";
import { isPrivateHost } from "../agent/outbound-endpoint.ts";
import type { SessionMetaRecord, SessionStore } from "../agent/session.ts";
import { createSyncManager, type SyncAdapter, type SyncItem, type SyncManager, type SyncReport } from "../agent/sync.ts";
import { startSyncHub, type SyncHub } from "../agent/sync-hub.ts";
import type { LLMProvider, Message, TokenUsage } from "../agent/types.ts";
import type { UsageTracker } from "../agent/usage.ts";
import { createWholeComputer, WholeComputer } from "../agent/whole-computer.ts";
import { ModuleSettingsStore, type ModuleName, type ModuleSettings } from "./module-settings.ts";

export interface ModuleServicesDeps {
  /** Private folder for this workspace's module data (outside the project). */
  stateDir: string;
  tracker: UsageTracker;
  chatSessions: SessionStore;
  codeSessions: SessionStore;
  routing: RoutingConfigStore;
  loadConfig: () => Promise<HarnessConfig>;
  saveConfig: (config: HarnessConfig) => Promise<void>;
  resolveProvider: (spec: { provider?: string; model?: string; modelPath?: string }) => Promise<LLMProvider>;
  probeLocalServers: () => Promise<Array<{ name: string; online: boolean }>>;
  estimateCostUsd: (usage: TokenUsage, provider: string, model: string) => number;
  /** Why cloud use is blocked right now by a budget cap, or null. */
  budgetBlock: () => Promise<string | null>;
  isSessionBusy: (sessionId: string) => boolean;
  notify: (entry: { title: string; detail?: string; status: "ok" | "warn" | "error" }) => void;
}

const MAX_BACKUPS = 200;

/** Settings that are safe to share: no keys, no folders, nothing that runs or allows commands. */
const SHARED_SETTINGS = ["replyLanguage", "responseStyle", "thinkingEffort", "modelPricing", "searchProvider"] as const;
const SHARED_ROUTING = ["fastProvider", "fastModel", "fallbackProvider", "fallbackModel"] as const;
const SHARED_META = ["title", "pinned", "archived", "tags"] as const;

interface SessionData {
  messages: Message[];
  meta: Partial<SessionMetaRecord>;
}

function pick<K extends string>(source: object, keys: readonly K[]): Partial<Record<K, unknown>> {
  const from = source as Partial<Record<K, unknown>>;
  return Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]])) as Partial<Record<K, unknown>>;
}

function parseSession(data: unknown): SessionData {
  const d = data as Partial<SessionData> | null;
  const roles = new Set(["system", "user", "assistant", "tool"]);
  const valid =
    Array.isArray(d?.messages) &&
    d.messages.every((m) => m && typeof m === "object" && roles.has(m.role) && typeof m.content === "string");
  if (!valid) throw new Error("A synced chat has an unknown format.");
  return { messages: d!.messages!, meta: pick(d!.meta ?? {}, SHARED_META) as SessionData["meta"] };
}

/** Connects sync to the app's chats, model choices and preferences. */
export class AppSyncAdapter implements SyncAdapter {
  private readonly deps: ModuleServicesDeps;

  constructor(deps: ModuleServicesDeps) {
    this.deps = deps;
  }

  async list(types: ReadonlySet<SyncItem["type"]>): Promise<SyncItem[]> {
    const items: SyncItem[] = [];
    if (types.has("message")) {
      for (const [prefix, store] of [["chat", this.deps.chatSessions], ["code", this.deps.codeSessions]] as const) {
        const [sessions, metas] = await Promise.all([store.list(), store.readAllMeta()]);
        for (const { sessionId, updatedAt } of sessions) {
          if (!/^[A-Za-z0-9_-]{1,190}$/.test(sessionId)) continue;
          const messages = await store.loadMessages(sessionId);
          if (messages.length === 0) continue;
          const data: SessionData = { messages, meta: pick(metas[sessionId] ?? {}, SHARED_META) as SessionData["meta"] };
          items.push({ id: `${prefix}:${sessionId}`, type: "message", data, updatedAt });
        }
      }
    }
    if (types.has("model")) {
      items.push({ id: "model:routing", type: "model", data: pick(await this.deps.routing.load(), SHARED_ROUTING) });
    }
    if (types.has("setting")) {
      const data = pick(await this.deps.loadConfig(), SHARED_SETTINGS);
      if (Object.keys(data).length > 0) items.push({ id: "setting:preferences", type: "setting", data });
    }
    return items;
  }

  async apply(item: SyncItem): Promise<boolean> {
    if (item.type === "model") {
      await this.deps.routing.save(pick(item.data as object, SHARED_ROUTING) as Record<string, string>);
      return true;
    }
    if (item.type === "setting") {
      await this.deps.saveConfig({
        ...(await this.deps.loadConfig()),
        ...(pick(item.data as object, SHARED_SETTINGS) as Partial<HarnessConfig>),
      });
      return true;
    }
    const [prefix, sessionId = ""] = item.id.split(":");
    const store = prefix === "chat" ? this.deps.chatSessions : prefix === "code" ? this.deps.codeSessions : null;
    if (!store) throw new Error(`A synced chat has an unknown name ("${item.id}").`);
    // Replacing a chat under a running answer would lose that answer.
    if (this.deps.isSessionBusy(sessionId)) return false;
    const { messages, meta } = parseSession(item.data);
    await store.saveMessages(sessionId, messages);
    await store.updateMeta(sessionId, { ...meta, mode: prefix as "chat" | "code" });
    return true;
  }

  async backup(item: SyncItem): Promise<void> {
    const dir = path.join(this.deps.stateDir, "sync-backups");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}-${item.id.replace(/[^\w-]/g, "_").slice(0, 80)}.json`;
    await writeFile(path.join(dir, name), JSON.stringify(item, null, 2), { mode: 0o600 });
    const old = (await readdir(dir)).sort().slice(0, -MAX_BACKUPS);
    await Promise.all(old.map((file) => rm(path.join(dir, file), { force: true })));
  }

  merge(local: SyncItem, remote: SyncItem): { merged: SyncItem; keepCopy?: SyncItem } {
    const [older, newer] = (local.updatedAt ?? 0) > (remote.updatedAt ?? 0) ? [remote, local] : [local, remote];
    if (local.type !== "message") {
      return { merged: { ...newer, data: { ...(older.data as object), ...(newer.data as object) } } };
    }
    const a = parseSession(local.data);
    const b = parseSession(remote.data);
    const meta = { ...parseSession(older.data).meta, ...parseSession(newer.data).meta };
    const [short, long] = a.messages.length <= b.messages.length ? [a, b] : [b, a];
    const continues = short.messages.every((m, i) => sameMessage(m, long.messages[i]!));
    if (continues) return { merged: { ...newer, data: { messages: long.messages, meta } satisfies SessionData } };

    // Two different continuations cannot be woven together, so keep both as separate chats.
    const suffix = createHash("sha256").update(JSON.stringify(a.messages)).digest("hex").slice(0, 8);
    const title = a.meta.title || a.messages.find((m) => m.role === "user")?.content.slice(0, 42) || "Chat";
    return {
      merged: remote,
      keepCopy: {
        ...local,
        id: `${local.id}-copy-${suffix}`,
        data: { messages: a.messages, meta: { ...a.meta, title: `${title} (copy from this device)` } } satisfies SessionData,
      },
    };
  }
}

function sameMessage(a: Message, b: Message): boolean {
  return (
    a.role === b.role &&
    a.content === b.content &&
    a.toolCallId === b.toolCallId &&
    JSON.stringify(a.toolCalls ?? []) === JSON.stringify(b.toolCalls ?? [])
  );
}

/** Owns the seven modules for one workspace and restarts them when settings change. */
export class ModuleServices {
  readonly settingsStore: ModuleSettingsStore;
  private readonly deps: ModuleServicesDeps;
  private settings!: ModuleSettings;
  private readonly jails = new Map<string, FileJail>();
  private hub: SyncHub | null = null;
  private lastSync: SyncReport | null = null;
  private syncProblem: string | null = null;
  private disposed = false;

  billing?: BillingManager;
  cloud?: CloudInference;
  openai!: OpenAIApi;
  sync?: SyncManager;
  sandbox?: NativeSandbox;
  computer?: WholeComputer;

  private constructor(deps: ModuleServicesDeps) {
    this.deps = deps;
    this.settingsStore = new ModuleSettingsStore(deps.stateDir);
  }

  static async start(deps: ModuleServicesDeps): Promise<ModuleServices> {
    const services = new ModuleServices(deps);
    services.settings = await services.settingsStore.load();
    for (const name of ["billing", "cloud", "openai", "sync", "jail", "sandbox", "computer"] as const) services.build(name);
    return services;
  }

  getSettings(): ModuleSettings {
    return this.settings;
  }

  async updateSettings(name: ModuleName, patch: Record<string, unknown>): Promise<void> {
    this.settings = await this.settingsStore.save(name, patch);
    if (!this.disposed) this.build(name);
    if (name === "billing") await this.billing?.checkAlert();
  }

  /** Record a run made by a module in the usage log. */
  async recordUsage(usage: TokenUsage, provider: string, model: string): Promise<void> {
    await this.deps.tracker.record({
      ts: Date.now(),
      sessionId: "modules",
      provider,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      totalTokens: usage.totalTokens,
      costUsd: this.deps.estimateCostUsd(usage, provider, model),
    });
    this.usageRecorded();
  }

  /** Call after anything was added to the usage log. */
  usageRecorded(): void {
    void this.billing?.checkAlert().catch(() => undefined);
  }

  /** The cloud settings while the module is on; chat uses them for its own failover. */
  chatFailover(): { provider: string; model: string; allowed: boolean; localTimeoutMs: number } | null {
    const c = this.settings.cloud;
    if (!c.enabled) return null;
    return {
      provider: c.provider,
      model: c.modelId ?? "",
      allowed: c.autoFailover !== false,
      localTimeoutMs: c.localTimeoutMs ?? 60_000,
    };
  }

  /** Offline Lock also covers the modules; addresses on the user's own network stay usable. */
  async assertReachable(url: URL): Promise<void> {
    if (isPrivateHost(url.hostname)) return;
    if ((await this.deps.routing.load()).offlineLock) {
      throw new Error("Offline Lock is on, so nothing was sent. Turn it off under Models → Routing.");
    }
  }

  // ── Sync ────────────────────────────────────────────────────────────────

  async syncStatus(): Promise<Record<string, unknown>> {
    const hub = this.hub && { url: this.hub.url, lanUrls: this.hub.lanUrls, key: this.hub.token };
    if (!this.sync) return { running: false, error: this.syncProblem, hub };
    const [state, pending] = await Promise.all([this.sync.getState(), this.sync.getPendingChanges()]);
    return {
      running: true,
      connected: this.sync.isConnected(),
      error: this.sync.getLastError(),
      ...state,
      pending: pending.length,
      lastReport: this.lastSync,
      hub,
    };
  }

  async startHub(options: { port?: number; lan?: boolean }): Promise<SyncHub> {
    if (this.hub) return this.hub;
    const dir = path.join(this.deps.stateDir, "sync-hub");
    const keyFile = path.join(dir, "hub.key");
    let token = await readFile(keyFile, "utf8").then((s) => s.trim(), () => "");
    if (token.length < 16) {
      token = randomBytes(24).toString("base64url");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(keyFile, `${token}\n`, { mode: 0o600 });
    }
    this.hub = await startSyncHub({ dir: path.join(dir, "data"), token, port: options.port, lan: options.lan });
    return this.hub;
  }

  async stopHub(): Promise<void> {
    const hub = this.hub;
    this.hub = null;
    await hub?.close();
  }

  // ── File jails and sandbox ──────────────────────────────────────────────

  private get jailBase(): string {
    return path.join(this.deps.stateDir, "jails");
  }

  listJails(): Promise<string[]> {
    return listFileJails(this.jailBase);
  }

  /** One object per jail, because it is what keeps concurrent writes within the limits. */
  jail(id: string): FileJail {
    let jail = this.jails.get(id);
    if (!jail) {
      const s = this.settings.jail;
      jail = createFileJail(
        {
          baseDir: this.jailBase,
          maxSizeBytes: s.maxSizeMB * 1024 * 1024,
          maxFileCount: s.maxFileCount,
          autoCleanup: s.autoCleanup,
          maxAgeMs: s.maxAgeDays * 86_400_000,
        },
        id,
      )!;
      this.jails.set(id, jail);
    }
    return jail;
  }

  async existingJail(id: string): Promise<FileJail> {
    if (!(await this.listJails()).includes(id)) throw new Error(`There is no jail named "${id}".`);
    return this.jail(id);
  }

  async destroyJail(id: string): Promise<void> {
    await (await this.existingJail(id)).destroy();
    this.jails.delete(id);
  }

  sandboxProbe(refresh: boolean): Promise<SandboxProbe> {
    return (this.sandbox ?? new NativeSandbox({ enabled: false })).probe(refresh);
  }

  async runInSandbox(command: string, jailId: string, signal: AbortSignal): Promise<SandboxRunResult & { overLimit: boolean }> {
    if (!this.sandbox) throw new Error("The native sandbox is turned off.");
    const jail = await this.existingJail(jailId);
    const result = await this.sandbox.sandboxProcess("/bin/sh", ["-c", command], { cwd: jail.jailPath, signal });
    // Programs write directly to disk, so the jail's limits can only be checked afterwards.
    const [bytes, files] = await Promise.all([jail.getUsedBytes(), jail.getUsedFiles()]);
    return { ...result, overLimit: bytes > jail.maxSizeBytes || files > jail.maxFileCount };
  }

  computerInfo(): ReturnType<WholeComputer["getSystemInfo"]> {
    return (this.computer ?? new WholeComputer({ enabled: false })).getSystemInfo();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.sync?.stop();
    this.sandbox?.dispose();
    for (const jail of this.jails.values()) jail.dispose();
    await this.stopHub();
  }

  private build(name: ModuleName): void {
    const s = this.settings;
    switch (name) {
      case "billing":
        this.billing = createBillingManager(s.billing, {
          tracker: this.deps.tracker,
          stateFile: path.join(this.deps.stateDir, "billing-alert.json"),
          assertReachable: (url) => this.assertReachable(url),
          onAlert: (alert: BillingAlert) =>
            this.deps.notify({
              title: `Spend alert: $${alert.spentUsd.toFixed(2)} of $${alert.thresholdUsd.toFixed(2)} (${alert.period})`,
              detail: alert.webhook === "failed" ? `The webhook failed: ${alert.webhookError}` : undefined,
              status: "warn",
            }),
        });
        break;
      case "cloud":
        this.cloud = createCloudInference(s.cloud, {
          local: () => this.localProvider(),
          probeLocal: () => this.localIsUp(),
          cloud: s.cloud.provider
            ? async () => {
                if (isLocalProviderId(s.cloud.provider)) throw new Error("The cloud provider must not be a local one.");
                return this.deps.resolveProvider({ provider: s.cloud.provider, model: s.cloud.modelId });
              }
            : undefined,
          assertCloudAllowed: async () => {
            if ((await this.deps.routing.load()).offlineLock) {
              throw new Error("Offline Lock is on, so nothing was sent to the cloud. Turn it off under Models → Routing.");
            }
            const blocked = await this.deps.budgetBlock();
            if (blocked) throw new Error(blocked);
          },
          onCloudUsage: (usage, response) => this.recordUsage(response.usage, usage.provider, usage.modelId),
        });
        break;
      case "openai":
        this.openai = createOpenAIApi(s.openai);
        break;
      case "sync": {
        // The old one may still be writing its state file; the new one starts after it.
        const previous = this.sync?.stop() ?? Promise.resolve();
        this.sync = undefined;
        this.syncProblem = null;
        try {
          this.sync = createSyncManager(s.sync, {
            adapter: new AppSyncAdapter(this.deps),
            stateFile: path.join(this.deps.stateDir, "sync-state.json"),
            assertReachable: (url) => this.assertReachable(url),
            onReport: (report) => {
              this.lastSync = report;
            },
          });
          const created = this.sync;
          void previous.then(() => {
            if (created && created === this.sync && !this.disposed) created.start();
          });
        } catch (error) {
          this.syncProblem = error instanceof Error ? error.message : String(error);
        }
        break;
      }
      case "jail":
        for (const jail of this.jails.values()) jail.dispose();
        this.jails.clear();
        if (s.jail.autoCleanup) {
          void this.listJails()
            .then((ids) => Promise.all(ids.map((id) => (this.disposed ? undefined : this.jail(id).create()))))
            .catch(() => undefined);
        }
        break;
      case "sandbox":
        this.sandbox?.dispose();
        this.sandbox = createNativeSandbox(s.sandbox);
        break;
      case "computer":
        this.computer = createWholeComputer(s.computer);
        break;
    }
  }

  private async localSpec(): Promise<{ provider: string; model: string }> {
    const { localProvider, localModel } = this.settings.cloud;
    if (localProvider) return { provider: localProvider, model: localModel ?? "" };
    const routing = await this.deps.routing.load();
    return { provider: routing.fastProvider, model: routing.fastModelPath || routing.fastModel };
  }

  private async localProvider(): Promise<LLMProvider> {
    const { provider, model } = await this.localSpec();
    if (!isLocalProviderId(provider)) throw new Error(`"${provider}" is not a local provider.`);
    return this.deps.resolveProvider(provider === "gguf" ? { modelPath: model } : { provider, model });
  }

  private async localIsUp(): Promise<boolean> {
    const { provider } = await this.localSpec();
    const id = provider.toLowerCase();
    const server = (await this.deps.probeLocalServers()).find((s) => s.name.toLowerCase().replace(/[^a-z]/g, "").includes(id));
    // Engines without a fixed port cannot be probed; trying them is the test.
    return server ? server.online : true;
  }
}
