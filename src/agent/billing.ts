import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseEndpoint } from "./outbound-endpoint.ts";
import type { TokenUsage } from "./types.ts";
import type { UsageRecord, UsageTracker } from "./usage.ts";

export interface BillingConfig {
  enabled: boolean;
  /** Receives cost reports as a JSON POST. Reports never contain prompts or replies. */
  endpoint?: string;
  apiKey?: string;
  enableAlerts?: boolean;
  /** Spend in USD that triggers one alert per period. */
  alertThreshold?: number;
  alertPeriod?: "day" | "month";
  /** Optional URL that also receives the alert as a JSON POST. */
  alertWebhook?: string;
}

export interface CostBucket {
  key: string;
  runs: number;
  totalTokens: number;
  costUsd: number;
}

export interface BillingAlert {
  /** UTC day (2026-12-31) or month (2026-12) the alert belongs to. */
  period: string;
  thresholdUsd: number;
  spentUsd: number;
  at: number;
  webhook: "none" | "sent" | "failed";
  webhookError?: string;
}

export interface BillingStatus {
  totalCostUsd: number;
  periodCostUsd: number;
  period: string;
  byProvider: CostBucket[];
  byModel: CostBucket[];
  byDate: CostBucket[];
  alert: BillingAlert | null;
}

export interface BillingDeps {
  /** The app's own usage log, so billing and the usage screen can never disagree. */
  tracker: UsageTracker;
  /** Remembers which period already alerted, across restarts. */
  stateFile: string;
  onAlert?: (alert: BillingAlert) => void;
  /** Throws when outbound traffic to this address is currently not allowed. */
  assertReachable?: (url: URL) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const REQUEST_TIMEOUT_MS = 15_000;

export class BillingManager {
  private readonly config: BillingConfig;
  private readonly deps: BillingDeps;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: BillingConfig, deps: BillingDeps) {
    this.config = config;
    this.deps = deps;
  }

  /** Add a run to the usage log, then check the alert threshold. */
  async recordUsage(usage: TokenUsage, modelId: string, provider: string, costUsd: number): Promise<void> {
    await this.deps.tracker.record({
      ts: this.now(),
      sessionId: "billing",
      provider,
      model: modelId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      totalTokens: usage.totalTokens,
      costUsd,
    });
    await this.checkAlert();
  }

  getUsageHistory(): Promise<UsageRecord[]> {
    return this.deps.tracker.readAll();
  }

  async getTotalCost(): Promise<number> {
    return (await this.getUsageHistory()).reduce((sum, r) => sum + cost(r), 0);
  }

  getCostByModel(): Promise<Map<string, number>> {
    return this.costBy((r) => `${r.provider}/${r.model || "default"}`);
  }

  getCostByProvider(): Promise<Map<string, number>> {
    return this.costBy((r) => r.provider);
  }

  getCostByDate(): Promise<Map<string, number>> {
    return this.costBy((r) => utcDay(r.ts));
  }

  async getStatus(): Promise<BillingStatus> {
    const records = await this.getUsageHistory();
    const period = this.currentPeriod();
    const alert = await this.readAlert();
    return {
      totalCostUsd: records.reduce((sum, r) => sum + cost(r), 0),
      periodCostUsd: this.periodCost(records, period),
      period,
      byProvider: bucketBy(records, (r) => r.provider),
      byModel: bucketBy(records, (r) => `${r.provider}/${r.model || "default"}`),
      byDate: bucketBy(records, (r) => utcDay(r.ts)).sort((a, b) => a.key.localeCompare(b.key)),
      // Show an alert only while it still describes the current period and threshold.
      alert: alert && alert.period === period && alert.thresholdUsd === this.config.alertThreshold ? alert : null,
    };
  }

  /**
   * Raise the threshold alert once per period. A webhook that failed is retried on
   * the next check; one that succeeded is never sent again for that period.
   */
  checkAlert(): Promise<BillingAlert | null> {
    const run = this.queue.then(() => this.checkAlertNow());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async checkAlertNow(): Promise<BillingAlert | null> {
    const threshold = this.config.alertThreshold ?? 0;
    if (!this.config.enableAlerts || threshold <= 0) return null;
    const period = this.currentPeriod();
    const spentUsd = this.periodCost(await this.getUsageHistory(), period);
    if (spentUsd < threshold) return null;

    const previous = await this.readAlert();
    const known = previous?.period === period && previous.thresholdUsd === threshold ? previous : null;
    if (known && known.webhook !== "failed") return known;

    const alert: BillingAlert = { period, thresholdUsd: threshold, spentUsd, at: known?.at ?? this.now(), webhook: "none" };
    if (this.config.alertWebhook) {
      try {
        await this.post(this.config.alertWebhook, "Alert webhook", {
          type: "billing_alert",
          text: `LightCode4 spend reached $${spentUsd.toFixed(2)} (alert set at $${threshold.toFixed(2)}, ${period}).`,
          period,
          thresholdUsd: threshold,
          spentUsd,
        });
        alert.webhook = "sent";
      } catch (error) {
        alert.webhook = "failed";
        alert.webhookError = message(error);
      }
    }
    await this.writeAlert(alert);
    if (!known) this.deps.onAlert?.(alert);
    return alert;
  }

  /** POST the totals to the configured endpoint. Resolves only once the server accepted them. */
  async sendBillingReport(): Promise<{ sentAt: number; status: number }> {
    if (!this.config.endpoint) throw new Error("Set a report address first.");
    const { alert: _alert, ...totals } = await this.getStatus();
    const status = await this.post(
      this.config.endpoint,
      "Report address",
      { type: "billing_report", generatedAt: new Date(this.now()).toISOString(), currency: "USD", ...totals },
      this.config.apiKey,
    );
    return { sentAt: this.now(), status };
  }

  /**
   * Start a fresh usage log. The old one is renamed, not deleted. Budget caps read
   * the same log, so they restart from zero too.
   */
  clearHistory(): Promise<string | null> {
    return this.deps.tracker.archive(this.now());
  }

  private async post(address: string, label: string, body: unknown, apiKey?: string): Promise<number> {
    const url = parseEndpoint(address, label);
    await this.deps.assertReachable?.(url);
    const res = await (this.deps.fetchImpl ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error(`${label} answered with HTTP ${res.status}.`);
    return res.status;
  }

  private async costBy(key: (r: UsageRecord) => string): Promise<Map<string, number>> {
    return new Map(bucketBy(await this.getUsageHistory(), key).map((b) => [b.key, b.costUsd]));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private currentPeriod(): string {
    return utcDay(this.now()).slice(0, this.config.alertPeriod === "day" ? 10 : 7);
  }

  private periodCost(records: UsageRecord[], period: string): number {
    return records.reduce((sum, r) => (utcDay(r.ts).startsWith(period) ? sum + cost(r) : sum), 0);
  }

  private async readAlert(): Promise<BillingAlert | null> {
    try {
      return JSON.parse(await readFile(this.deps.stateFile, "utf8")) as BillingAlert;
    } catch {
      return null;
    }
  }

  private async writeAlert(alert: BillingAlert): Promise<void> {
    await mkdir(path.dirname(this.deps.stateFile), { recursive: true });
    const tmp = `${this.deps.stateFile}.tmp`;
    await writeFile(tmp, JSON.stringify(alert, null, 2), "utf8");
    await rename(tmp, this.deps.stateFile);
  }
}

function cost(r: UsageRecord): number {
  return Number(r.costUsd) || 0;
}

function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bucketBy(records: UsageRecord[], key: (r: UsageRecord) => string): CostBucket[] {
  const map = new Map<string, CostBucket>();
  for (const r of records) {
    const k = key(r);
    const b = map.get(k) ?? { key: k, runs: 0, totalTokens: 0, costUsd: 0 };
    b.runs += 1;
    b.totalTokens += Number(r.totalTokens) || 0;
    b.costUsd += cost(r);
    map.set(k, b);
  }
  return [...map.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
}

export function createBillingManager(
  config: BillingConfig | undefined,
  deps: BillingDeps,
): BillingManager | undefined {
  return config?.enabled ? new BillingManager(config, deps) : undefined;
}
