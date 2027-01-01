import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runWorkspaceCommand } from "./git.ts";
import { loadHarnessConfig, resolveRuntimeProfile } from "./config.ts";
import { buildEnrichedSystemPrompt } from "./customization.ts";
import { AgentHarness } from "./harness.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { readBreakGlass, unattendedAllowed } from "./break-glass.ts";
import { UnattendedGuardrailStore } from "./unattended-guardrail.ts";
import type { LLMProvider } from "./types.ts";

export type AutomationTrigger =
  | { type: "interval"; intervalSeconds: number }
  | { type: "watch"; dir: string; debounceMs?: number };

export type AutomationAction =
  | { type: "command"; command: string }
  | { type: "agent"; prompt: string; readOnly?: boolean };

export interface AutomationJob {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  action: AutomationAction;
  createdAt: number;
}

export interface AutomationRunRecord {
  id: string;
  jobId: string;
  jobName: string;
  reason: string;
  status: "ok" | "error";
  output: string;
  durationMs: number;
  timestamp: number;
}

export interface AutomationEngineOptions {
  workspaceDir: string;
  createProvider?: () => LLMProvider;
  onRun?: (record: AutomationRunRecord) => void;
}

/**
 * Background Automation & File Watcher engine.
 * Supports recurring interval jobs and debounced workspace file watchers,
 * executing either shell commands (e.g. auto-tests) or read-only agent prompts.
 */
export class AutomationEngine {
  private readonly workspaceDir: string;
  private readonly storePath: string;
  private readonly createProvider?: () => LLMProvider;
  private readonly onRun?: (record: AutomationRunRecord) => void;

  private jobs: AutomationJob[] = [];
  private history: AutomationRunRecord[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly runningJobs = new Set<string>();

  constructor(options: AutomationEngineOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.storePath = path.join(this.workspaceDir, ".harness", "automations.json");
    this.createProvider = options.createProvider;
    this.onRun = options.onRun;
  }

  async load(): Promise<AutomationJob[]> {
    try {
      const raw = await readFile(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as AutomationJob[];
      this.jobs = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.jobs = [];
    }
    this.syncSchedulers();
    return this.jobs.slice();
  }

  private async persist(): Promise<void> {
    await mkdir(path.dirname(this.storePath), { recursive: true });
    await writeFile(this.storePath, JSON.stringify(this.jobs, null, 2) + "\n", "utf8");
  }

  listJobs(): AutomationJob[] {
    return this.jobs.slice();
  }

  listHistory(limit = 30): AutomationRunRecord[] {
    return this.history.slice(-limit).reverse();
  }

  async addJob(input: Omit<AutomationJob, "id" | "createdAt">): Promise<AutomationJob> {
    const job: AutomationJob = {
      ...input,
      id: `auto_${randomUUID().slice(0, 6)}`,
      createdAt: Date.now(),
    };
    this.jobs.push(job);
    await this.persist();
    this.syncSchedulers();
    return job;
  }

  async toggleJob(id: string, enabled?: boolean): Promise<AutomationJob | undefined> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return undefined;
    job.enabled = enabled ?? !job.enabled;
    await this.persist();
    this.syncSchedulers();
    return job;
  }

  async deleteJob(id: string): Promise<boolean> {
    const prev = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    if (this.jobs.length === prev) return false;
    await this.persist();
    this.syncSchedulers();
    return true;
  }

  private stopJobScheduler(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(id);
    }
    const watcher = this.watchers.get(id);
    if (watcher) {
      watcher.close();
      this.watchers.delete(id);
    }
  }

  stopAll(): void {
    for (const id of Array.from(this.timers.keys())) this.stopJobScheduler(id);
    for (const id of Array.from(this.watchers.keys())) this.stopJobScheduler(id);
  }

  private syncSchedulers(): void {
    const activeIds = new Set(this.jobs.filter((j) => j.enabled).map((j) => j.id));
    for (const id of Array.from(this.timers.keys())) {
      if (!activeIds.has(id)) this.stopJobScheduler(id);
    }
    for (const id of Array.from(this.watchers.keys())) {
      if (!activeIds.has(id)) this.stopJobScheduler(id);
    }

    for (const job of this.jobs) {
      if (!job.enabled) continue;
      if (job.trigger.type === "interval" && !this.timers.has(job.id)) {
        const ms = Math.max(5, job.trigger.intervalSeconds) * 1000;
        const timer = setInterval(() => {
          void this.runJob(job.id, `interval (${job.trigger.type === "interval" ? job.trigger.intervalSeconds : 0}s)`);
        }, ms);
        timer.unref?.();
        this.timers.set(job.id, timer);
      } else if (job.trigger.type === "watch" && !this.watchers.has(job.id)) {
        const watchDir = path.resolve(this.workspaceDir, job.trigger.dir || ".");
        const debounceMs = job.trigger.debounceMs ?? 1200;
        let pendingTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const watcher = watch(watchDir, { recursive: true }, (_ev, filename) => {
            if (!filename || filename.includes(".harness") || filename.includes("node_modules")) {
              return;
            }
            if (pendingTimer) clearTimeout(pendingTimer);
            pendingTimer = setTimeout(() => {
              void this.runJob(job.id, `file changed: ${filename}`);
            }, debounceMs);
          });
          this.watchers.set(job.id, watcher);
        } catch {
          // Ignore watch error if dir doesn't exist yet
        }
      }
    }
  }

  async runJob(id: string, reason = "manual"): Promise<AutomationRunRecord> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new Error(`Automation job "${id}" not found`);

    if (this.runningJobs.has(id)) {
      return {
        id: `run_${randomUUID().slice(0, 6)}`,
        jobId: job.id,
        jobName: job.name,
        reason,
        status: "ok",
        output: "Skipped: previous run still in progress.",
        durationMs: 0,
        timestamp: Date.now(),
      };
    }

    this.runningJobs.add(id);
    const startedAt = Date.now();
    try {
      let status: "ok" | "error" = "ok";
      let output = "";

      if (job.action.type === "command") {
        // Unattended-turn guardrail: this job runs with nobody watching, so
        // refuse irreversible/outward commands (push to main, release, rm -rf…)
        // unless the switch is off or the kind is allowlisted.
        const verdict = await new UnattendedGuardrailStore(this.workspaceDir).evaluate({
          trigger: "automation",
          action: job.action.command,
          source: job.name,
        });
        if (!verdict.allowed) {
          status = "error";
          output = verdict.reason;
        } else {
          const res = await runWorkspaceCommand(this.workspaceDir, job.action.command);
          status = res.exitCode === 0 ? "ok" : "error";
          output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n") || `(exit ${res.exitCode})`;
        }
      } else {
        if (!this.createProvider) {
          throw new Error("No LLM provider configured for agent automation jobs.");
        }
        const { config: autoCfg } = await loadHarnessConfig(this.workspaceDir).catch(() => ({ config: {} }));
        const rtProfile = resolveRuntimeProfile(autoCfg);
        const enrichedAuto = await buildEnrichedSystemPrompt(
          "You are LightCode⁴ executing a scheduled/triggered workspace automation job.",
          this.workspaceDir,
          { skillLoadDepth: rtProfile.skillLoadDepth, skillPreloadScope: rtProfile.skillPreloadScope },
        ).catch(() => ({ systemPrompt: undefined }));
        // A writable job normally runs with allow-all, which carries no profile at
        // all — so it would never see a break-glass window, its expiry, or the
        // attended-only rule. An open window outranks the job's own preset.
        let permissions: PermissionEngine;
        const window = await readBreakGlass(this.workspaceDir);
        if (job.action.readOnly !== false) {
          permissions = PermissionPresets.readOnly();
        } else if (window.active && window.profile) {
          permissions = new PermissionEngine({ autonomyProfile: window.profile, defaultAction: "allow", allowReadOnly: true });
        } else {
          permissions = PermissionPresets.allowAll();
        }

        if (window.active && !unattendedAllowed(window.profile)) {
          // Fail the job with one clear sentence instead of a pile of denials.
          status = "error";
          output =
            "A break-glass window is open, but it was issued for an attended session, " +
            "so this unattended job cannot use it. Re-issue it with allowUnattended to permit this.";
        } else {
          const harness = new AgentHarness({
            provider: this.createProvider(),
            effort: rtProfile.effort,
            parallelTools: rtProfile.parallelTools,
            systemPrompt: enrichedAuto.systemPrompt,
            workspaceDir: this.workspaceDir,
            trigger: "automation",
            permissions,
            maxTurns: rtProfile.automationMaxTurns,
          });
          const res = await harness.run(`${job.action.prompt}\n\nTrigger context: ${reason}`);
          status = res.stopReason === "error" ? "error" : "ok";
          output = res.error ? `Error: ${res.error}` : res.output;
        }
      }

      const record: AutomationRunRecord = {
        id: `run_${randomUUID().slice(0, 6)}`,
        jobId: job.id,
        jobName: job.name,
        reason,
        status,
        output: output.slice(0, 2000),
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      };
      this.history.push(record);
      if (this.history.length > 100) this.history.shift();
      this.onRun?.(record);
      return record;
    } finally {
      this.runningJobs.delete(id);
    }
  }
}
