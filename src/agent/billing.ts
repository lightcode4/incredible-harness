/**
 * Billing Manager
 * 
 * Tracks and reports usage costs across local and cloud inference.
 * Supports per-model pricing, usage aggregation, and cost reporting.
 */

import type { TokenUsage } from "./types.ts";

export interface BillingConfig {
  /** Enable billing tracking. */
  enabled?: boolean;
  /** Billing endpoint for cost reporting. */
  endpoint?: string;
  /** API key for billing service. */
  apiKey?: string;
  /** Currency for cost reporting. */
  currency?: string;
  /** Enable cost alerts. */
  enableAlerts?: boolean;
  /** Alert threshold in USD. */
  alertThreshold?: number;
  /** Alert webhook URL. */
  alertWebhook?: string;
}

export interface BillingRecord {
  modelId: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd: number;
  timestamp: number;
}

export interface BillingManager {
  config: BillingConfig;
  recordUsage(usage: TokenUsage, modelId: string, provider: string, costUsd: number): Promise<void>;
  getUsageHistory(): BillingRecord[];
  getTotalCost(): Promise<number>;
  getCostByModel(): Promise<Map<string, number>>;
  getCostByProvider(): Promise<Map<string, number>>;
  getCostByDate(): Promise<Map<string, number>>;
  sendBillingReport(): Promise<void>;
  clearHistory(): Promise<void>;
}

export class BillingManager implements BillingManager {
  private config: BillingConfig;
  private readonly records: BillingRecord[] = [];
  private readonly MAX_HISTORY = 1000;

  constructor(config: BillingConfig) {
    this.config = config;
  }

  async recordUsage(
    usage: TokenUsage,
    modelId: string,
    provider: string,
    costUsd: number,
  ): Promise<void> {
    const record: BillingRecord = {
      modelId,
      provider,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      costUsd,
      timestamp: Date.now(),
    };
    this.records.push(record);
    if (this.records.length > this.MAX_HISTORY) {
      this.records.shift();
    }

    if (this.config.enableAlerts && this.config.alertThreshold) {
      const totalCost = await this.getTotalCost();
      if (totalCost >= this.config.alertThreshold) {
        // Send alert
      }
    }

    if (this.config.endpoint) {
      // POST to billing endpoint
    }
  }

  getUsageHistory(): BillingRecord[] {
    return this.records;
  }

  async getTotalCost(): Promise<number> {
    return this.records.reduce((sum, r) => sum + r.costUsd, 0);
  }

  async getCostByModel(): Promise<Map<string, number>> {
    const byModel = new Map<string, number>();
    for (const r of this.records) {
      const current = byModel.get(r.modelId) || 0;
      byModel.set(r.modelId, current + r.costUsd);
    }
    return byModel;
  }

  async getCostByProvider(): Promise<Map<string, number>> {
    const byProvider = new Map<string, number>();
    for (const r of this.records) {
      const current = byProvider.get(r.provider) || 0;
      byProvider.set(r.provider, current + r.costUsd);
    }
    return byProvider;
  }

  async getCostByDate(): Promise<Map<string, number>> {
    const byDate = new Map<string, number>();
    for (const r of this.records) {
      const date = new Date(r.timestamp).toISOString().split("T")[0];
      const current = byDate.get(date) || 0;
      byDate.set(date, current + r.costUsd);
    }
    return byDate;
  }

  async sendBillingReport(): Promise<void> {
    if (!this.config.endpoint) return;
    // POST billing report to endpoint
  }

  async clearHistory(): Promise<void> {
    this.records.length = 0;
  }
}

export function createBillingManager(config?: BillingConfig): BillingManager | undefined {
  if (!config?.enabled) return undefined;
  return new BillingManager(config);
}
