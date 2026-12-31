import { appendFile, mkdir, readFile, rename } from "node:fs/promises";
import path from "node:path";

export interface UsageRecord {
  ts: number;
  sessionId: string;
  projectId?: string;
  mode?: "chat" | "code";
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageBucket {
  key: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageSummary {
  totalRuns: number;
  totalTokens: number;
  totalCostUsd: number;
  todayCostUsd: number;
  todayTokens: number;
  weekCostUsd: number;
  weekTokens: number;
  byDay: UsageBucket[];
  byWeek: UsageBucket[];
  byModel: UsageBucket[];
}

function isoDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function isoWeekKey(ts: number): string {
  const d = new Date(ts);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - day + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Persistent cross-session usage tracker (`.harness/usage.jsonl`).
 * Aggregates cost & tokens by day, week, and model across all chats.
 */
export class UsageTracker {
  private readonly filePath: string;

  constructor(workspaceDir: string) {
    this.filePath = path.join(path.resolve(workspaceDir), ".harness", "usage.jsonl");
  }

  async record(entry: UsageRecord): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(entry) + "\n", "utf8");
  }

  /** Move the current log aside and start empty. Returns the archive path, or null if there was no log. */
  async archive(now = Date.now()): Promise<string | null> {
    const target = this.filePath.replace(/\.jsonl$/, `-archive-${now}.jsonl`);
    try {
      await rename(this.filePath, target);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async readAll(): Promise<UsageRecord[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const out: UsageRecord[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as UsageRecord);
        } catch {
          // Ignore corrupted line
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async getSummary(nowTs = Date.now()): Promise<UsageSummary> {
    const records = await this.readAll();
    const todayKey = isoDay(nowTs);
    const weekAgo = nowTs - 7 * 24 * 60 * 60 * 1000;

    const dayMap = new Map<string, UsageBucket>();
    const weekMap = new Map<string, UsageBucket>();
    const modelMap = new Map<string, UsageBucket>();

    // Pre-populate last 14 days so charts have continuous axes
    for (let i = 13; i >= 0; i--) {
      const k = isoDay(nowTs - i * 86_400_000);
      dayMap.set(k, {
        key: k,
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      });
    }

    const add = (map: Map<string, UsageBucket>, key: string, r: UsageRecord): void => {
      const b = map.get(key) ?? {
        key,
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      b.runs += 1;
      b.inputTokens += r.inputTokens;
      b.outputTokens += r.outputTokens;
      b.cacheReadTokens += r.cacheReadTokens;
      b.totalTokens += r.totalTokens;
      b.costUsd += r.costUsd;
      map.set(key, b);
    };

    let totalTokens = 0;
    let totalCostUsd = 0;
    let todayCostUsd = 0;
    let todayTokens = 0;
    let weekCostUsd = 0;
    let weekTokens = 0;

    for (const r of records) {
      totalTokens += r.totalTokens;
      totalCostUsd += r.costUsd;
      const dKey = isoDay(r.ts);
      if (dKey === todayKey) {
        todayCostUsd += r.costUsd;
        todayTokens += r.totalTokens;
      }
      if (r.ts >= weekAgo) {
        weekCostUsd += r.costUsd;
        weekTokens += r.totalTokens;
      }
      if (dayMap.has(dKey)) add(dayMap, dKey, r);
      add(weekMap, isoWeekKey(r.ts), r);
      add(modelMap, `${r.provider}/${r.model || "default"}`, r);
    }

    const byDay = Array.from(dayMap.values()).sort((a, b) => a.key.localeCompare(b.key));
    const byWeek = Array.from(weekMap.values())
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(-8);
    const byModel = Array.from(modelMap.values()).sort(
      (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens,
    );

    return {
      totalRuns: records.length,
      totalTokens,
      totalCostUsd,
      todayCostUsd,
      todayTokens,
      weekCostUsd,
      weekTokens,
      byDay,
      byWeek,
      byModel,
    };
  }
}
