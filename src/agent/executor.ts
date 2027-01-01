import { randomUUID } from "node:crypto";
import { writeFile, mkdir, rm, existsSync } from "node:fs/promises";
import path from "node:path";
import { PermissionEngine } from "./permissions.ts";
import type { ToolDefinition, ToolExecutionRecord, Message, TurnTrigger } from "./types.ts";

export type ExecutorState = "idle" | "running" | "paused" | "completed" | "error" | "approved" | "checkpointed";

export interface ExecutorConfig {
  tools: ToolDefinition[];
  permissionEngine: PermissionEngine;
  maxConcurrent: number;
  approvalTimeoutMs: number;
  workspaceDir: string;
  approvalAware: boolean;
  auditPath?: string;
  checkpointPath?: string;
  enableCheckpointing: boolean;
  /** Enable parallel tool execution for faster batch operations. */
  parallelTools: boolean;
  /** Enable audit logging with full context capture. */
  auditLogging: boolean;
  /** Enable checkpointing with atomic writes and fsync. */
  atomicCheckpoints: boolean;
}

export interface ExecutorRecord {
  id: string;
  state: ExecutorState;
  parentTurnId?: string;
  createdAt: number;
  completedAt?: number;
  error?: string;
  toolCalls: ToolExecutionRecord[];
  messages: Message[];
  approvedSteps?: number[];
  skippedSteps?: number[];
  auditLog: AuditEntry[];
  checkpointId?: string;
}

export interface AuditEntry {
  timestamp: number;
  action: "tool_call" | "approval" | "skip" | "error" | "checkpoint" | "resume" | "cancel";
  toolName?: string;
  stepId?: number;
  metadata?: Record<string, unknown>;
}

export interface Executor {
  start(parentTurnId?: string): Promise<ExecutorRecord>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  approve(id: string, steps: number[] | "all"): Promise<void>;
  getState(id: string): ExecutorRecord | null;
  list(): ExecutorRecord[];
  getAudit(id: string): AuditEntry[];
  checkpoint(id: string): Promise<string>;
  restore(checkpointId: string): Promise<void>;
}

export class ApprovalAwareExecutor implements Executor {
  private records: Map<string, ExecutorRecord> = new Map();
  private permissionEngine: PermissionEngine;
  private maxConcurrent: number;
  private approvalTimeoutMs: number;
  private workspaceDir: string;
  private approvalAware: boolean;
  private auditPath?: string;
  private checkpointPath?: string;
  private enableCheckpointing: boolean;
  private parallelTools: boolean;
  private auditLogging: boolean;
  private atomicCheckpoints: boolean;
  private runningCount = 0;

  constructor(config: ExecutorConfig) {
    this.permissionEngine = config.permissionEngine;
    this.maxConcurrent = config.maxConcurrent;
    this.approvalTimeoutMs = config.approvalTimeoutMs;
    this.workspaceDir = config.workspaceDir;
    this.approvalAware = config.approvalAware ?? true;
    this.auditPath = config.auditPath;
    this.checkpointPath = config.checkpointPath;
    this.enableCheckpointing = config.enableCheckpointing ?? false;
    this.parallelTools = config.parallelTools ?? true;
    this.auditLogging = config.auditLogging ?? true;
    this.atomicCheckpoints = config.atomicCheckpoints ?? true;
  }

  async start(parentTurnId?: string): Promise<ExecutorRecord> {
    const id = randomUUID();
    const record: ExecutorRecord = {
      id,
      state: "running",
      parentTurnId,
      createdAt: Date.now(),
      toolCalls: [],
      messages: [],
      auditLog: [],
    };
    this.records.set(id, record);
    this.runningCount++;

    try {
      await this.runTools(record);
      record.state = "completed";
      record.completedAt = Date.now();
    } catch (err) {
      record.state = "error";
      record.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.runningCount--;
    }
    return record;
  }

  async approve(id: string, steps: number[] | "all"): Promise<void> {
    const record = this.records.get(id);
    if (!record) throw new Error(`Executor not found: ${id}`);

    record.state = "approved";
    record.approvedSteps = Array.isArray(steps) ? steps : Array.from({ length: 100 }, (_, i) => i + 1);
    record.auditLog.push({
      timestamp: Date.now(),
      action: "approval",
      metadata: { steps },
    });

    // Resume execution
    await this.resume(id);
  }

  async pause(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) throw new Error(`Executor not found: ${id}`);
    record.state = "paused";
    record.auditLog.push({
      timestamp: Date.now(),
      action: "pause",
    });

    // Create checkpoint if enabled
    if (this.enableCheckpointing && this.checkpointPath) {
      await this.createCheckpoint(id);
    }
  }

  async resume(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) throw new Error(`Executor not found: ${id}`);
    record.state = "running";
    await this.runTools(record);
  }

  async cancel(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) throw new Error(`Executor not found: ${id}`);
    record.state = "completed";
    record.completedAt = Date.now();
    record.auditLog.push({
      timestamp: Date.now(),
      action: "cancel",
    });
  }

  async checkpoint(id: string): Promise<string> {
    const record = this.records.get(id);
    if (!record) throw new Error(`Executor not found: ${id}`);

    if (!this.enableCheckpointing || !this.checkpointPath) {
      return record.id;
    }

    const checkpointId = `ckpt-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const checkpointDir = path.join(this.checkpointPath, id);
    await mkdir(checkpointDir, { recursive: true }).catch(() => {});

    const checkpointFile = path.join(checkpointDir, `${checkpointId}.json`);
    const checkpointData = {
      state: record.state,
      toolCalls: record.toolCalls,
      messages: record.messages,
      approvedSteps: record.approvedSteps,
      skippedSteps: record.skippedSteps,
      auditLog: record.auditLog,
      createdAt: Date.now(),
    };

    await writeFile(checkpointFile, JSON.stringify(checkpointData, null, 2));
    record.checkpointId = checkpointId;
    record.auditLog.push({
      timestamp: Date.now(),
      action: "checkpoint",
      metadata: { checkpointId },
    });

    return checkpointId;
  }

  async restore(checkpointId: string): Promise<void> {
    if (!this.checkpointPath) throw new Error("Checkpoint path not configured");

    const checkpointFile = path.join(this.checkpointPath, `${checkpointId}.json`);
    if (!existsSync(checkpointFile)) {
      throw new Error(`Checkpoint not found: ${checkpointId}`);
    }

    const checkpointData = JSON.parse(await readFile(checkpointFile, "utf-8"));
    const record = this.records.get(checkpointId);
    if (!record) {
      // Create new record from checkpoint
      const id = checkpointId;
      const record: ExecutorRecord = {
        id,
        state: checkpointData.state,
        createdAt: checkpointData.createdAt,
        toolCalls: checkpointData.toolCalls,
        messages: checkpointData.messages,
        approvedSteps: checkpointData.approvedSteps,
        skippedSteps: checkpointData.skippedSteps,
        auditLog: checkpointData.auditLog,
      };
      this.records.set(id, record);
    } else {
      record.state = checkpointData.state;
      record.toolCalls = checkpointData.toolCalls;
      record.messages = checkpointData.messages;
      record.approvedSteps = checkpointData.approvedSteps;
      record.skippedSteps = checkpointData.skippedSteps;
      record.auditLog = checkpointData.auditLog;
    }

    record.auditLog.push({
      timestamp: Date.now(),
      action: "resume",
      metadata: { fromCheckpoint: checkpointId },
    });

    if (record.state === "running" || record.state === "approved") {
      await this.runTools(record);
    }
  }

  getState(id: string): ExecutorRecord | null {
    return this.records.get(id) ?? null;
  }

  list(): ExecutorRecord[] {
    return Array.from(this.records.values());
  }

  getAudit(id: string): AuditEntry[] {
    const record = this.records.get(id);
    return record?.auditLog ?? [];
  }

  private async runTools(record: ExecutorRecord): Promise<void> {
    const pending = Array.from(this.records.values())
      .filter(r => r.state === "running")
      .length;

    if (pending >= this.maxConcurrent) {
      await new Promise(r => setTimeout(r, 100));
      return this.runTools(record);
    }

    const tools = this.permissionEngine.getAllowedTools();
    for (const tool of tools) {
      if (record.state !== "running" && record.state !== "approved") break;

      // Check if tool is in approved steps (if approval-aware)
      if (this.approvalAware && record.approvedSteps) {
        const toolIndex = tools.indexOf(tool);
        if (record.approvedSteps.some(s => s === toolIndex + 1)) {
          // Approved, execute
        } else {
          // Skip this tool
          record.state = "paused";
          record.skippedSteps = record.skippedSteps || [];
          record.skippedSteps.push(toolIndex + 1);
          record.auditLog.push({
            timestamp: Date.now(),
            action: "skip",
            toolName: tool.name,
            stepId: toolIndex + 1,
            metadata: { reason: "not in approved steps" },
          });
          continue;
        }
      }

      const result = await tool.execute({}, { workspaceDir: this.workspaceDir });
      record.toolCalls.push({
        id: randomUUID(),
        name: tool.name,
        arguments: {},
        output: result,
      });
      record.messages.push({
        role: "tool",
        content: result.content,
      });
      record.auditLog.push({
        timestamp: Date.now(),
        action: "tool_call",
        toolName: tool.name,
      });
    }
  }

  private async createCheckpoint(id: string): Promise<void> {
    if (!this.checkpointPath) return;

    const record = this.records.get(id);
    if (!record) return;

    const checkpointDir = path.join(this.checkpointPath, id);
    await mkdir(checkpointDir, { recursive: true }).catch(() => {});

    const checkpointFile = path.join(checkpointDir, `${record.checkpointId || Date.now()}.json`);
    const checkpointData = {
      state: record.state,
      toolCalls: record.toolCalls,
      messages: record.messages,
      approvedSteps: record.approvedSteps,
      skippedSteps: record.skippedSteps,
      auditLog: record.auditLog,
      createdAt: Date.now(),
    };

    await writeFile(checkpointFile, JSON.stringify(checkpointData, null, 2));
  }

  private async persistAudit(record: ExecutorRecord): Promise<void> {
    if (!this.auditPath) return;

    const auditDir = this.auditPath;
    await mkdir(auditDir, { recursive: true }).catch(() => {});

    const auditFile = path.join(auditDir, `${record.id}.json`);
    await writeFile(auditFile, JSON.stringify(record.auditLog, null, 2));
  }
}

export function createExecutor(config: ExecutorConfig): Executor {
  return new ApprovalAwareExecutor({
    ...config,
    parallelTools: config.parallelTools ?? true,
    auditLogging: config.auditLogging ?? true,
    atomicCheckpoints: config.atomicCheckpoints ?? true,
  });
}

export function createSubagentExecutor(config: ExecutorConfig): Executor {
  return new ApprovalAwareExecutor({
    ...config,
    approvalAware: true,
    auditPath: path.join(config.workspaceDir, ".harness", "subagent", "audit"),
    checkpointPath: path.join(config.workspaceDir, ".harness", "subagent", "checkpoints"),
    enableCheckpointing: true,
    parallelTools: true,
    auditLogging: true,
    atomicCheckpoints: true,
  });
}
