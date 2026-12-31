import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BillingConfig } from "../agent/billing.ts";
import type { CloudInferenceConfig } from "../agent/cloud-inference.ts";
import type { NativeSandboxConfig } from "../agent/native-sandbox.ts";
import { DEFAULT_OPENAI_API_ENDPOINT, type OpenAIApiConfig } from "../agent/openai-api.ts";
import { parseEndpoint } from "../agent/outbound-endpoint.ts";
import type { SyncConfig } from "../agent/sync.ts";
import type { WholeComputerConfig } from "../agent/whole-computer.ts";

export interface JailSettings {
  maxSizeMB: number;
  maxFileCount: number;
  autoCleanup: boolean;
  maxAgeDays: number;
}

export interface ModuleSettings {
  billing: BillingConfig;
  cloud: CloudInferenceConfig;
  openai: OpenAIApiConfig;
  sync: SyncConfig;
  jail: JailSettings;
  sandbox: NativeSandboxConfig;
  computer: WholeComputerConfig;
}

export type ModuleName = keyof ModuleSettings;

/** Nothing here reaches the network, the screen or the microphone until it is switched on. */
export const DEFAULT_MODULE_SETTINGS: ModuleSettings = {
  billing: { enabled: false, endpoint: "", apiKey: "", enableAlerts: false, alertThreshold: 10, alertPeriod: "month", alertWebhook: "" },
  cloud: {
    enabled: false, provider: "", modelId: "", localProvider: "", localModel: "", autoFailover: true,
    localTimeoutMs: 60_000, maxConcurrency: 4, retryCount: 1, retryDelayMs: 1_000,
  },
  openai: { endpoint: DEFAULT_OPENAI_API_ENDPOINT, apiKey: "", model: "", embeddingModel: "" },
  sync: {
    enabled: false, endpoint: "", apiKey: "", passphrase: "", space: "default", intervalMs: 300_000, bidirectional: true,
    conflictResolution: "merge", selectiveSync: { messages: true, models: true, settings: true }, realtime: false,
  },
  jail: { maxSizeMB: 100, maxFileCount: 1_000, autoCleanup: false, maxAgeDays: 7 },
  sandbox: { enabled: false, network: "block", allowedHosts: [], maxMemoryMB: 0, maxCpuSeconds: 60, timeoutMs: 60_000 },
  computer: {
    enabled: false,
    screenCapture: { enabled: false },
    audioInput: { enabled: false, device: "", sampleRate: 16_000 },
    audioOutput: { enabled: false },
    systemControl: { enabled: false, allowedCommands: [] },
  },
};

/** Secret fields, with the address each one is sent to. */
const SECRETS: Partial<Record<ModuleName, { fields: string[]; sentTo: string }>> = {
  billing: { fields: ["apiKey"], sentTo: "endpoint" },
  openai: { fields: ["apiKey"], sentTo: "endpoint" },
  sync: { fields: ["apiKey", "passphrase"], sentTo: "endpoint" },
};

type Raw = Record<string, unknown>;

const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, fallback = "", max = 2_000): string => (typeof v === "string" ? v.trim().slice(0, max) : fallback);
const flag = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
const oneOf = <const T extends string>(v: unknown, options: readonly T[], fallback: NoInfer<T>): T =>
  options.includes(v as T) ? (v as T) : fallback;
function num(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function optionalNum(v: unknown, min: number, max: number): number | undefined {
  return v === "" || v === null || v === undefined ? undefined : num(v, min, min, max);
}
function list(v: unknown): string[] {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\n,]/) : [];
  return [...new Set(items.map((x) => text(x, "", 300)).filter(Boolean))].slice(0, 100);
}
const address = (v: unknown, label: string): string => {
  const value = text(v);
  if (value) parseEndpoint(value, label);
  return value;
};

const NORMALIZE: { [K in ModuleName]: (raw: Raw) => ModuleSettings[K] } = {
  billing: (r) => ({
    enabled: flag(r.enabled, false),
    endpoint: address(r.endpoint, "Report address"),
    apiKey: text(r.apiKey),
    enableAlerts: flag(r.enableAlerts, false),
    alertThreshold: num(r.alertThreshold, 10, 0, 1_000_000),
    alertPeriod: oneOf(r.alertPeriod, ["day", "month"], "month"),
    alertWebhook: address(r.alertWebhook, "Alert webhook"),
  }),
  cloud: (r) => ({
    enabled: flag(r.enabled, false),
    provider: text(r.provider, "", 100),
    modelId: text(r.modelId, "", 300),
    localProvider: text(r.localProvider, "", 100),
    localModel: text(r.localModel),
    autoFailover: flag(r.autoFailover, true),
    localTimeoutMs: num(r.localTimeoutMs, 60_000, 1_000, 1_800_000),
    maxConcurrency: Math.round(num(r.maxConcurrency, 4, 1, 32)),
    retryCount: Math.round(num(r.retryCount, 1, 0, 5)),
    retryDelayMs: num(r.retryDelayMs, 1_000, 100, 60_000),
  }),
  openai: (r) => ({
    endpoint: address(r.endpoint, "Server address") || DEFAULT_OPENAI_API_ENDPOINT,
    apiKey: text(r.apiKey),
    model: text(r.model, "", 300),
    embeddingModel: text(r.embeddingModel, "", 300),
    maxTokens: optionalNum(r.maxTokens, 1, 1_000_000),
    temperature: optionalNum(r.temperature, 0, 2),
    topP: optionalNum(r.topP, 0, 1),
    frequencyPenalty: optionalNum(r.frequencyPenalty, -2, 2),
    presencePenalty: optionalNum(r.presencePenalty, -2, 2),
  }),
  sync: (r) => {
    const pick = isRecord(r.selectiveSync) ? r.selectiveSync : {};
    const interval = num(r.intervalMs, 300_000, 0, 86_400_000);
    return {
      enabled: flag(r.enabled, false),
      endpoint: address(r.endpoint, "Hub address"),
      apiKey: text(r.apiKey),
      // Not trimmed: spaces are part of a passphrase.
      passphrase: typeof r.passphrase === "string" ? r.passphrase.slice(0, 1_000) : "",
      space: text(r.space, "default", 100) || "default",
      intervalMs: interval === 0 ? 0 : Math.max(15_000, interval),
      bidirectional: flag(r.bidirectional, true),
      conflictResolution: oneOf(r.conflictResolution, ["last-write-wins", "merge", "manual"], "merge"),
      selectiveSync: { messages: flag(pick.messages, true), models: flag(pick.models, true), settings: flag(pick.settings, true) },
      realtime: flag(r.realtime, false),
    };
  },
  jail: (r) => ({
    maxSizeMB: num(r.maxSizeMB, 100, 1, 10_240),
    maxFileCount: Math.round(num(r.maxFileCount, 1_000, 1, 100_000)),
    autoCleanup: flag(r.autoCleanup, false),
    maxAgeDays: num(r.maxAgeDays, 7, 1, 3_650),
  }),
  sandbox: (r) => ({
    enabled: flag(r.enabled, false),
    network: oneOf(r.network, ["block", "allow", "allowlist"], "block"),
    allowedHosts: list(r.allowedHosts),
    maxMemoryMB: Math.round(num(r.maxMemoryMB, 0, 0, 1_048_576)),
    maxCpuSeconds: Math.round(num(r.maxCpuSeconds, 60, 0, 3_600)),
    timeoutMs: num(r.timeoutMs, 60_000, 1_000, 600_000),
  }),
  computer: (r) => {
    const part = (key: string): Raw => (isRecord(r[key]) ? (r[key] as Raw) : {});
    return {
      enabled: flag(r.enabled, false),
      screenCapture: { enabled: flag(part("screenCapture").enabled, false) },
      audioInput: {
        enabled: flag(part("audioInput").enabled, false),
        device: text(part("audioInput").device, "", 200),
        sampleRate: num(part("audioInput").sampleRate, 16_000, 8_000, 48_000),
      },
      audioOutput: { enabled: flag(part("audioOutput").enabled, false) },
      systemControl: {
        enabled: flag(part("systemControl").enabled, false),
        allowedCommands: list(part("systemControl").allowedCommands),
      },
    };
  },
};

export function isModuleName(value: unknown): value is ModuleName {
  return typeof value === "string" && Object.hasOwn(NORMALIZE, value);
}

function originOf(value: unknown): string {
  try {
    return new URL(String(value)).origin;
  } catch {
    return "";
  }
}

/**
 * Settings of the seven modules for one workspace. Kept in the user's home folder,
 * not in the project: they hold keys, and a project someone else made must not be
 * able to switch sync or computer access on.
 */
export class ModuleSettingsStore {
  private readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.file = path.join(stateDir, "settings.json");
  }

  async load(): Promise<ModuleSettings> {
    let raw: Raw = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (isRecord(parsed)) raw = parsed;
    } catch {
      // First use, or unreadable: everything stays off.
    }
    const out = structuredClone(DEFAULT_MODULE_SETTINGS);
    for (const name of Object.keys(NORMALIZE) as ModuleName[]) {
      if (!isRecord(raw[name])) continue;
      try {
        this.assign(out, name, raw[name] as Raw);
      } catch {
        // A hand-edited, invalid address: this module falls back to off.
      }
    }
    return out;
  }

  /**
   * Change one module's settings. A secret that is left out or empty keeps its
   * value; null removes it. Pointing a module at a different server also removes
   * its secrets, so a saved key is never sent somewhere it was not entered for.
   */
  save(name: ModuleName, patch: Raw): Promise<ModuleSettings> {
    const run = this.queue.then(async () => {
      const all = await this.load();
      const current = all[name] as unknown as Raw;
      const next: Raw = { ...current, ...patch };
      const secrets = SECRETS[name];
      if (secrets) {
        const moved = originOf(next[secrets.sentTo]) !== originOf(current[secrets.sentTo]);
        for (const field of secrets.fields) {
          const given = patch[field];
          if (given === null) next[field] = "";
          else if (typeof given !== "string" || given === "") next[field] = moved && field === "apiKey" ? "" : current[field];
        }
      }
      this.assign(all, name, next);
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.tmp`;
      await writeFile(temp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
      await rename(temp, this.file);
      return all;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private assign<K extends ModuleName>(out: ModuleSettings, name: K, raw: Raw): void {
    out[name] = NORMALIZE[name](raw);
  }
}

/** Settings as the page may see them: each secret is replaced by whether it is set. */
export function publicModuleSettings(settings: ModuleSettings): Record<ModuleName, Raw> {
  const out = structuredClone(settings) as unknown as Record<ModuleName, Raw>;
  for (const [name, secrets] of Object.entries(SECRETS) as Array<[ModuleName, { fields: string[] }]>) {
    for (const field of secrets.fields) {
      out[name][`${field}Set`] = Boolean(out[name][field]);
      delete out[name][field];
    }
  }
  return out;
}
