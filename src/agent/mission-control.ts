import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadHarnessConfig, resolveRuntimeProfile } from "./config.ts";
import { buildEnrichedSystemPrompt } from "./customization.ts";
import { AgentHarness, buildLightCodeIdentityPrompt } from "./harness.ts";
import { PermissionEngine } from "./permissions.ts";
import type { PermissionRule } from "./types.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { LLMProvider, ToolDefinition } from "./types.ts";

export type MissionRole =
  | "architect"
  | "frontend"
  | "backend"
  | "tester"
  | "browser-qa"
  | "security"
  | "custom";

export type AutonomyPolicy = "ask" | "smart" | "turbo";

export type MissionStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

export interface RoleModelAssignment {
  role: MissionRole;
  label: string;
  provider: string;
  model: string;
  modelPath?: string;
  autonomy: AutonomyPolicy;
  systemHint: string;
}

export interface MissionLogEntry {
  ts: number;
  kind: "info" | "tool" | "text" | "guidance" | "error";
  message: string;
}

export interface MissionRecord {
  id: string;
  name: string;
  role: MissionRole;
  goal: string;
  workspaceDir: string;
  provider: string;
  providerLabel: string;
  model: string;
  modelPath?: string;
  autonomy: AutonomyPolicy;
  status: MissionStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  turns: number;
  toolCalls: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  lastAction: string;
  output: string;
  error?: string;
  logs: MissionLogEntry[];
}

export interface LaunchMissionInput {
  name?: string;
  role?: MissionRole;
  goal: string;
  workspaceDir?: string;
  provider?: string;
  providerLabel?: string;
  model?: string;
  modelPath?: string;
  autonomy?: AutonomyPolicy;
  maxTurns?: number;
}

export interface MissionControlEvent {
  type: "mission_updated" | "mission_log" | "mission_removed";
  missionId: string;
  mission?: MissionRecord;
  log?: MissionLogEntry;
}

export const DEFAULT_ROLE_ASSIGNMENTS: Record<MissionRole, RoleModelAssignment> = {
  architect: {
    role: "architect",
    label: "Architect & Planner",
    provider: "mock",
    model: "",
    autonomy: "smart",
    systemHint:
      "Design clean architecture, inspect project structure, produce concise implementation plans, and define interfaces before edits.",
  },
  frontend: {
    role: "frontend",
    label: "Frontend & UI Engineer",
    provider: "mock",
    model: "",
    autonomy: "smart",
    systemHint:
      "Build responsive, accessible, visually polished user interfaces and verify layout, styling, and interactive states.",
  },
  backend: {
    role: "backend",
    label: "Backend & API Engineer",
    provider: "mock",
    model: "",
    autonomy: "smart",
    systemHint:
      "Implement reliable APIs, data persistence, validation, and error handling with strong typing and zero regressions.",
  },
  tester: {
    role: "tester",
    label: "QA & Test Engineer",
    provider: "mock",
    model: "",
    autonomy: "turbo",
    systemHint:
      "Write thorough unit/integration tests, run the test suite, verify edge cases, and report exact pass/fail evidence.",
  },
  "browser-qa": {
    role: "browser-qa",
    label: "Browser QA & Visual Verifier",
    provider: "mock",
    model: "",
    autonomy: "smart",
    systemHint:
      "Verify live UI behavior in the browser, inspect visual state and console errors, flag bugs, and verify fixes.",
  },
  security: {
    role: "security",
    label: "Defensive Security Auditor",
    provider: "mock",
    model: "",
    autonomy: "ask",
    systemHint:
      "Perform strictly defensive static auditing, OWASP checks, secret hygiene, and safe hardening patches on the user's own workspace.",
  },
  custom: {
    role: "custom",
    label: "General Autonomous Agent",
    provider: "mock",
    model: "",
    autonomy: "smart",
    systemHint:
      "Work iteratively toward the assigned goal: inspect files, make minimal clean changes, and verify results.",
  },
};

/** Build a PermissionEngine implementing Ask / Smart (AI Decides) / Turbo (Sandboxed Auto). */
export function buildAutonomyPermissions(
  autonomy: AutonomyPolicy,
  extraRules: PermissionRule[] = [],
): PermissionEngine {
  if (autonomy === "turbo") {
    return new PermissionEngine({
      rules: [
        { tool: "shell", pattern: "rm -rf /", action: "deny", reason: "Blocked destructive root delete in Turbo sandbox" },
        { tool: "run_shell", pattern: "rm -rf /", action: "deny", reason: "Blocked destructive root delete in Turbo sandbox" },
        { tool: "delete_file", action: "deny", reason: "Turbo mode blocks permanent deletion; use safe move or ask" },
        ...extraRules,
      ],
      defaultAction: "allow",
      allowReadOnly: true,
    });
  }
  if (autonomy === "smart") {
    // AI Decides / Smart: auto-allows read-only & scoped workspace file edits; blocks raw shell/destructive ops in unattended async runs
    return new PermissionEngine({
      rules: [
        { tool: "read_file", action: "allow" },
        { tool: "list_dir", action: "allow" },
        { tool: "list_files", action: "allow" },
        { tool: "grep", action: "allow" },
        { tool: "glob", action: "allow" },
        { tool: "code_search", action: "allow" },
        { tool: "write_file", action: "allow" },
        { tool: "edit_file", action: "allow" },
        { tool: "multi_edit", action: "allow" },
        ...extraRules,
      ],
      defaultAction: "deny",
      allowReadOnly: true,
    });
  }
  // Ask / strict read-only safe posture for unattended background agents (must approve before edits)
  return new PermissionEngine({
    rules: extraRules.filter((r) => r.action === "deny"),
    defaultAction: "deny",
    allowReadOnly: true,
  });
}

interface LiveMissionControlHandle {
  controller: AbortController;
  paused: boolean;
  resumeWaiters: Array<() => void>;
  guidanceQueue: string[];
}

export interface MissionControlDeps {
  defaultWorkspaceDir: string;
  resolveProvider: (spec: {
    provider?: string;
    model?: string;
    modelPath?: string;
  }) => Promise<{ provider: LLMProvider; providerLabel: string; modelLabel: string }>;
  createTools: (workspaceDir: string, autonomy: AutonomyPolicy) => ToolDefinition[];
}

/**
 * Mission Control (Agent Manager):
 * Launch, monitor, pause, resume, guide, and coordinate multiple asynchronous AI agents
 * running simultaneously across different tasks or completely separate workspaces.
 */
export class MissionControlManager {
  private readonly defaultWorkspaceDir: string;
  private readonly stateFile: string;
  private readonly rolesFile: string;
  private readonly deps: MissionControlDeps;
  private readonly missions = new Map<string, MissionRecord>();
  private readonly handles = new Map<string, LiveMissionControlHandle>();
  private readonly listeners = new Set<(ev: MissionControlEvent) => void>();
  private roleAssignments: Record<MissionRole, RoleModelAssignment> = structuredClone(
    DEFAULT_ROLE_ASSIGNMENTS,
  );
  private loaded = false;

  constructor(deps: MissionControlDeps) {
    this.deps = deps;
    this.defaultWorkspaceDir = path.resolve(deps.defaultWorkspaceDir);
    this.stateFile = path.join(this.defaultWorkspaceDir, ".harness", "missions.json");
    this.rolesFile = path.join(this.defaultWorkspaceDir, ".harness", "mission-roles.json");
  }

  subscribe(listener: (ev: MissionControlEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(ev: MissionControlEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // Ignore subscriber failure
      }
    }
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.stateFile, "utf8");
      const parsed = JSON.parse(raw) as MissionRecord[];
      if (Array.isArray(parsed)) {
        for (const m of parsed) {
          if (!m?.id) continue;
          // Any mission left running/paused from a previous server process becomes stopped cleanly
          const status =
            m.status === "running" || m.status === "paused" || m.status === "queued"
              ? "stopped"
              : m.status;
          this.missions.set(m.id, { ...m, status });
        }
      }
    } catch {
      // Fresh state
    }
    try {
      const raw = await readFile(this.rolesFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<Record<MissionRole, Partial<RoleModelAssignment>>>;
      for (const role of Object.keys(DEFAULT_ROLE_ASSIGNMENTS) as MissionRole[]) {
        if (parsed[role]) {
          this.roleAssignments[role] = {
            ...DEFAULT_ROLE_ASSIGNMENTS[role],
            ...parsed[role],
            role,
          };
        }
      }
    } catch {
      // Default role assignments
    }
  }

  private async persist(): Promise<void> {
    try {
      await mkdir(path.dirname(this.stateFile), { recursive: true });
      const arr = Array.from(this.missions.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 60);
      await writeFile(this.stateFile, JSON.stringify(arr, null, 2) + "\n", "utf8");
    } catch {
      // Ignore transient disk write failure
    }
  }

  async getRoleAssignments(): Promise<Record<MissionRole, RoleModelAssignment>> {
    await this.load();
    return structuredClone(this.roleAssignments);
  }

  async updateRoleAssignment(
    role: MissionRole,
    patch: Partial<Omit<RoleModelAssignment, "role">>,
  ): Promise<Record<MissionRole, RoleModelAssignment>> {
    await this.load();
    if (!DEFAULT_ROLE_ASSIGNMENTS[role]) {
      throw new Error(`Unknown mission role: ${role}`);
    }
    this.roleAssignments[role] = {
      ...this.roleAssignments[role],
      ...patch,
      role,
    };
    await mkdir(path.dirname(this.rolesFile), { recursive: true });
    await writeFile(
      this.rolesFile,
      JSON.stringify(this.roleAssignments, null, 2) + "\n",
      "utf8",
    );
    return this.getRoleAssignments();
  }

  async list(): Promise<MissionRecord[]> {
    await this.load();
    return Array.from(this.missions.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  async get(id: string): Promise<MissionRecord | undefined> {
    await this.load();
    return this.missions.get(id);
  }

  private appendLog(m: MissionRecord, kind: MissionLogEntry["kind"], message: string): void {
    const entry: MissionLogEntry = { ts: Date.now(), kind, message: message.slice(0, 400) };
    m.logs.push(entry);
    if (m.logs.length > 80) m.logs.splice(0, m.logs.length - 80);
    m.lastAction = entry.message;
    this.emit({ type: "mission_log", missionId: m.id, log: entry, mission: { ...m } });
  }

  /** Launch a new asynchronous background agent on any valid workspace directory. */
  async launch(input: LaunchMissionInput): Promise<MissionRecord> {
    await this.load();
    const goal = (input.goal ?? "").trim();
    if (!goal) throw new Error("Mission goal is required");

    const role: MissionRole = input.role && DEFAULT_ROLE_ASSIGNMENTS[input.role] ? input.role : "custom";
    const roleCfg = this.roleAssignments[role];

    const targetWs = path.resolve(input.workspaceDir?.trim() || this.defaultWorkspaceDir);
    const wsStat = await stat(targetWs).catch(() => null);
    if (!wsStat?.isDirectory()) {
      throw new Error(`Workspace folder does not exist: ${targetWs}`);
    }

    const providerId = input.provider?.trim() || roleCfg.provider || "mock";
    const modelId = input.model !== undefined ? input.model.trim() : roleCfg.model;
    const modelPath = input.modelPath !== undefined ? input.modelPath.trim() : roleCfg.modelPath;
    const autonomy: AutonomyPolicy = input.autonomy ?? roleCfg.autonomy ?? "smart";

    const id = `msn_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`;
    const record: MissionRecord = {
      id,
      name: input.name?.trim() || `${roleCfg.label} · ${path.basename(targetWs)}`,
      role,
      goal,
      workspaceDir: targetWs,
      provider: modelPath ? "gguf" : providerId,
      providerLabel: input.providerLabel?.trim() || (modelPath ? "Local GGUF" : providerId),
      model: modelPath ? path.basename(modelPath) : modelId || providerId,
      modelPath: modelPath || undefined,
      autonomy,
      status: "queued",
      createdAt: Date.now(),
      turns: 0,
      toolCalls: 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      lastAction: "Queued in Mission Control",
      output: "",
      logs: [],
    };

    this.missions.set(id, record);
    const handle: LiveMissionControlHandle = {
      controller: new AbortController(),
      paused: false,
      resumeWaiters: [],
      guidanceQueue: [],
    };
    this.handles.set(id, handle);
    this.emit({ type: "mission_updated", missionId: id, mission: { ...record } });
    await this.persist();

    // Start asynchronously without blocking the HTTP response
    void this.runMission(record, handle, input.maxTurns ?? 12);
    return { ...record };
  }

  /** Launch multiple parallel agents simultaneously as a coordinated squad. */
  async launchSquad(input: {
    goal: string;
    workspaceDir?: string;
    roles?: MissionRole[];
    provider?: string;
    model?: string;
    modelPath?: string;
    autonomy?: AutonomyPolicy;
  }): Promise<MissionRecord[]> {
    const roles: MissionRole[] =
      input.roles && input.roles.length > 0 ? input.roles : ["architect", "backend", "tester"];
    const launched: MissionRecord[] = [];
    for (const role of roles) {
      const cfg = this.roleAssignments[role] ?? DEFAULT_ROLE_ASSIGNMENTS.custom;
      const roleGoal = `[Squad Role: ${cfg.label}]\nOverall Goal: ${input.goal}\nFocus strictly on your role: ${cfg.systemHint}`;
      const m = await this.launch({
        name: `${cfg.label}`,
        role,
        goal: roleGoal,
        workspaceDir: input.workspaceDir,
        provider: input.provider || cfg.provider,
        model: input.model !== undefined ? input.model : cfg.model,
        modelPath: input.modelPath !== undefined ? input.modelPath : cfg.modelPath,
        autonomy: input.autonomy || cfg.autonomy,
      });
      launched.push(m);
    }
    return launched;
  }

  private async waitIfPaused(record: MissionRecord, handle: LiveMissionControlHandle): Promise<void> {
    if (!handle.paused || handle.controller.signal.aborted) return;
    record.status = "paused";
    this.appendLog(record, "info", "Paused — waiting for Resume or Guidance");
    this.emit({ type: "mission_updated", missionId: record.id, mission: { ...record } });
    await this.persist();

    await new Promise<void>((resolve) => {
      const done = () => resolve();
      handle.resumeWaiters.push(done);
      handle.controller.signal.addEventListener("abort", done, { once: true });
    });

    if (!handle.controller.signal.aborted && record.status === "paused") {
      record.status = "running";
      this.appendLog(record, "info", "Resumed execution");
      this.emit({ type: "mission_updated", missionId: record.id, mission: { ...record } });
    }
  }

  private async runMission(
    record: MissionRecord,
    handle: LiveMissionControlHandle,
    maxTurns: number,
  ): Promise<void> {
    record.status = "running";
    record.startedAt = Date.now();
    this.appendLog(record, "info", `Started on workspace ${record.workspaceDir} (${record.autonomy} policy)`);
    this.emit({ type: "mission_updated", missionId: record.id, mission: { ...record } });

    try {
      const resolved = await this.deps.resolveProvider({
        provider: record.provider,
        model: record.modelPath ? "" : record.model,
        modelPath: record.modelPath,
      });
      record.providerLabel = resolved.providerLabel;
      record.model = resolved.modelLabel;

      const { config: mcConfig } = await loadHarnessConfig(record.workspaceDir).catch(() => ({ config: {} }));
      const rtProfile = resolveRuntimeProfile(mcConfig);
      const roleCfg = this.roleAssignments[record.role] ?? DEFAULT_ROLE_ASSIGNMENTS.custom;
      const identity = buildLightCodeIdentityPrompt({
        providerLabel: resolved.providerLabel,
        modelLabel: resolved.modelLabel,
      });
      const baseSystemPrompt = [
        identity,
        `You are operating as an asynchronous Mission Control agent (${roleCfg.label}) in workspace \`${record.workspaceDir}\`.`,
        `Role focus: ${roleCfg.systemHint}`,
        `Autonomy policy: \`${record.autonomy}\`. Produce a concise, concrete report of findings, edits, and verification steps.`,
      ].join("\n\n");
      const enriched = await buildEnrichedSystemPrompt(baseSystemPrompt, record.workspaceDir, {
        skillLoadDepth: rtProfile.skillLoadDepth,
        skillPreloadScope: rtProfile.skillPreloadScope,
      }).catch(() => ({ systemPrompt: baseSystemPrompt }));
      const systemPrompt = enriched.systemPrompt;

      const registry = new ToolRegistry().registerAll(
        this.deps.createTools(record.workspaceDir, record.autonomy),
      );
      const permissions = buildAutonomyPermissions(record.autonomy);

      const harness = new AgentHarness({
        provider: resolved.provider,
        model: record.modelPath ? undefined : record.model || undefined,
        effort: rtProfile.effort,
        parallelTools: rtProfile.parallelTools,
        systemPrompt,
        workspaceDir: record.workspaceDir,
        tools: registry,
        permissions,
        // `ask` autonomy hands the mission a read-only slice of the builtins, so
        // it declares the read-only floor instead of failing the core one.
        capabilityFloor: record.autonomy === "ask" ? "readonly" : "core",
        surface: `mission control (${record.autonomy})`,
        maxTurns: rtProfile.maxRuntime ? Math.max(maxTurns, rtProfile.maxTurns) : maxTurns,
        hooks: {
          beforeTurn: async () => {
            await this.waitIfPaused(record, handle);
            if (handle.guidanceQueue.length > 0) {
              const notes = handle.guidanceQueue.splice(0);
              for (const n of notes) {
                harness.context.add({
                  role: "user",
                  content: `[Live Mission Control Guidance from User]: ${n}`,
                });
              }
            }
          },
          beforeTool: async (call) => {
            await this.waitIfPaused(record, handle);
            return call;
          },
        },
      });

      for await (const ev of harness.stream(record.goal, { signal: handle.controller.signal })) {
        if (ev.type === "turn_start") {
          record.turns = ev.turn;
          this.emit({ type: "mission_updated", missionId: record.id, mission: { ...record } });
        } else if (ev.type === "tool_start") {
          record.toolCalls++;
          this.appendLog(record, "tool", `Running ${ev.call.name}`);
        } else if (ev.type === "tool_end") {
          this.appendLog(
            record,
            ev.record.output.isError ? "error" : "tool",
            `${ev.record.call.name} ${ev.record.output.isError ? "failed" : "completed"} (${ev.record.durationMs}ms)`,
          );
        } else if (ev.type === "text_delta") {
          record.output += ev.text;
        } else if (ev.type === "error") {
          record.error = ev.error;
          this.appendLog(record, "error", ev.error);
        } else if (ev.type === "run_end") {
          record.tokensIn = ev.result.usage.inputTokens;
          record.tokensOut = ev.result.usage.outputTokens;
          record.finishedAt = Date.now();
          if (ev.result.stopReason === "aborted" || handle.controller.signal.aborted) {
            record.status = "stopped";
            this.appendLog(record, "info", "Stopped by user");
          } else if (ev.result.stopReason === "error") {
            record.status = "failed";
            record.error = ev.result.error || record.error || "Mission failed";
          } else {
            record.status = "completed";
            this.appendLog(record, "info", `Completed in ${record.turns} turn(s), ${record.toolCalls} tool call(s)`);
          }
        }
      }

      if (record.status === "running" || (record.status as string) === "paused") {
        record.status = handle.controller.signal.aborted ? "stopped" : "completed";
        record.finishedAt = Date.now();
      }
    } catch (err) {
      record.finishedAt = Date.now();
      if (handle.controller.signal.aborted) {
        record.status = "stopped";
        this.appendLog(record, "info", "Stopped by user");
      } else {
        record.status = "failed";
        record.error = err instanceof Error ? err.message : String(err);
        this.appendLog(record, "error", record.error);
      }
    } finally {
      this.handles.delete(record.id);
      this.emit({ type: "mission_updated", missionId: record.id, mission: { ...record } });
      await this.persist();
    }
  }

  async pause(id: string): Promise<MissionRecord> {
    await this.load();
    const record = this.missions.get(id);
    const handle = this.handles.get(id);
    if (!record) throw new Error(`Mission not found: ${id}`);
    if (!handle || (record.status !== "running" && record.status !== "queued")) {
      return { ...record };
    }
    handle.paused = true;
    record.status = "paused";
    this.appendLog(record, "info", "Pause requested");
    this.emit({ type: "mission_updated", missionId: id, mission: { ...record } });
    await this.persist();
    return { ...record };
  }

  async resume(id: string): Promise<MissionRecord> {
    await this.load();
    const record = this.missions.get(id);
    const handle = this.handles.get(id);
    if (!record) throw new Error(`Mission not found: ${id}`);
    if (!handle) return { ...record };
    handle.paused = false;
    if (record.status === "paused") record.status = "running";
    const waiters = handle.resumeWaiters.splice(0);
    for (const w of waiters) w();
    this.appendLog(record, "info", "Resumed by user");
    this.emit({ type: "mission_updated", missionId: id, mission: { ...record } });
    await this.persist();
    return { ...record };
  }

  async stop(id: string): Promise<MissionRecord> {
    await this.load();
    const record = this.missions.get(id);
    const handle = this.handles.get(id);
    if (!record) throw new Error(`Mission not found: ${id}`);
    if (handle) {
      handle.paused = false;
      handle.controller.abort();
      const waiters = handle.resumeWaiters.splice(0);
      for (const w of waiters) w();
    }
    record.status = "stopped";
    record.finishedAt = Date.now();
    this.appendLog(record, "info", "Stop requested by user");
    this.emit({ type: "mission_updated", missionId: id, mission: { ...record } });
    await this.persist();
    return { ...record };
  }

  async sendGuidance(id: string, note: string): Promise<MissionRecord> {
    await this.load();
    const record = this.missions.get(id);
    const handle = this.handles.get(id);
    if (!record) throw new Error(`Mission not found: ${id}`);
    const clean = note.trim();
    if (!clean) throw new Error("Guidance note cannot be empty");
    if (handle) {
      handle.guidanceQueue.push(clean);
    }
    this.appendLog(record, "guidance", `User guidance: ${clean}`);
    this.emit({ type: "mission_updated", missionId: id, mission: { ...record } });
    await this.persist();
    return { ...record };
  }

  async remove(id: string): Promise<boolean> {
    await this.load();
    const handle = this.handles.get(id);
    if (handle) {
      handle.controller.abort();
      this.handles.delete(id);
    }
    const deleted = this.missions.delete(id);
    if (deleted) {
      this.emit({ type: "mission_removed", missionId: id });
      await this.persist();
    }
    return deleted;
  }
}
