import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { AgentHarness } from "./harness.ts";
import type { LLMProvider, Message, ToolRegistry } from "./types.ts";
import { PermissionEngine, PermissionPresets } from "./permissions.ts";
import { ToolRegistry as ToolRegistryClass } from "./tools/registry.ts";
import { ApprovalAwareExecutor } from "./executor.ts";
import { createModelEngine } from "./model-engine.ts";
import { createRagMemory } from "./rag-memory.ts";

export type SubagentRole = "explore" | "plan" | "general-purpose" | "fork" | "coder" | "tester" | "reviewer" | "coder" | "tester" | "reviewer";

export interface SubagentConfig {
  role: SubagentRole;
  model?: string;
  tools: ToolRegistry;
  maxTurns?: number;
  maxDepth?: number;
  readOnly?: boolean;
  systemPrompt?: string;
  workspaceJail?: string;
  enableRag?: boolean;
  ragPath?: string;
}

export interface SubagentRecord {
  id: string;
  role: SubagentRole;
  state: "idle" | "running" | "completed" | "error" | "paused";
  parentHarness: AgentHarness;
  harness: AgentHarness;
  executor: ApprovalAwareExecutor;
  messages: Message[];
  toolCalls: any[];
  createdAt: number;
  completedAt?: number;
  error?: string;
  workspaceDir?: string;
  ragMemory?: any;
}

export interface SubagentManager {
  spawn(config: SubagentConfig, parentHarness: AgentHarness): Promise<SubagentRecord>;
  list(): SubagentRecord[];
  getState(id: string): SubagentRecord | null;
  cancel(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  terminateAll(): Promise<void>;
  fork(id: string, prompt: string): Promise<SubagentRecord>;
}

export class SubagentManager {
  private records: Map<string, SubagentRecord> = new Map();

  async spawn(config: SubagentConfig, parentHarness: AgentHarness): Promise<SubagentRecord> {
    const id = randomUUID();
    const tools = new ToolRegistryClass();
    tools.addAll(config.tools);

    const systemPrompt = config.systemPrompt ?? this.getSystemPrompt(config.role);
    
    // Create workspace jail if specified
    let workspaceDir = config.workspaceJail;
    if (workspaceDir) {
      await mkdir(workspaceDir, { recursive: true }).catch(() => {});
    }

    // Create RAG memory if enabled
    let ragMemory: any = undefined;
    if (config.enableRag && config.ragPath) {
      ragMemory = createRagMemory({
        index: "chroma",
        embeddingModel: "all-MiniLM-L6-v2",
        chunkSize: 512,
        chunkOverlap: 50,
        persistPath: config.ragPath,
      });
    }

    const harness = new AgentHarness({
      provider: config.model ? { ...parentHarness.provider, model: config.model } : parentHarness.provider,
      model: config.model,
      tools: tools,
      systemPrompt,
      maxTurns: config.maxTurns ?? 15,
      readOnly: config.readOnly ?? (config.role === "explore" || config.role === "plan"),
      approvalStore: parentHarness.approvalStore,
      sessionStore: parentHarness.sessionStore,
      contextManager: parentHarness.contextManager,
      permissionEngine: new PermissionEngine({
        rules: [{ toolName: "*", action: "ask" }],
        defaultAction: "ask",
      }),
      workspaceDir: workspaceDir,
    });

    // Create approval-aware executor with parallel, audited, checkpointed execution
    const executor = new ApprovalAwareExecutor({
      tools: tools.getAll(),
      permissionEngine: harness.permissionEngine,
      maxConcurrent: 3,
      approvalTimeoutMs: 30000,
      workspaceDir: workspaceDir || parentHarness.workspaceDir,
      approvalAware: true,
      parallelTools: true,
      auditLogging: true,
      atomicCheckpoints: true,
    });

    const record: SubagentRecord = {
      id,
      role: config.role,
      state: "idle",
      parentHarness,
      harness,
      executor,
      messages: [],
      toolCalls: [],
      createdAt: Date.now(),
      workspaceDir,
      ragMemory,
    };

    this.records.set(id, record);
    return record;
  }

  private getSystemPrompt(role: SubagentRole): string {
    const prompts: Record<SubagentRole, string> = {
      explore: "You are an Explore subagent. Search and inspect the codebase using read-only tools. Return exact file paths, symbols, and findings.",
      plan: "You are a Plan subagent. Design a clear implementation approach. Highlight key files, trade-offs, and return a step-by-step plan.",
      "general-purpose": "You are a General-Purpose coding subagent. Execute multi-step tasks end-to-end. Run tests and return a summary.",
      fork: "You are a Forked subagent. Continue the parent's work with full context. Maintain consistency with prior turns.",
      coder: "You are a Coder subagent. Write, refactor, and test code. Follow best practices and add type safety.",
      tester: "You are a Tester subagent. Write and run tests. Report pass/fail status and coverage.",
      reviewer: "You are a Reviewer subagent. Review code changes for correctness, security, and style. Report findings.",
    };
    return prompts[role];
  }

  list(): SubagentRecord[] {
    return Array.from(this.records.values());
  }

  getState(id: string): SubagentRecord | null {
    return this.records.get(id) ?? null;
  }

  async cancel(id: string): Promise<void> {
    const record = this.records.get(id);
    if (record) {
      record.state = "completed";
      record.completedAt = Date.now();
    }
  }

  async resume(id: string): Promise<void> {
    const record = this.records.get(id);
    if (record) {
      record.state = "running";
      await record.executor.resume(id);
    }
  }

  async pause(id: string): Promise<void> {
    const record = this.records.get(id);
    if (record) {
      record.state = "paused";
      await record.executor.pause(id);
    }
  }

  async terminateAll(): Promise<void> {
    for (const record of this.records.values()) {
      await this.cancel(record.id);
    }
  }

  async fork(id: string, prompt: string): Promise<SubagentRecord> {
    const parent = this.records.get(id);
    if (!parent) throw new Error(`Subagent not found: ${id}`);

    // Create forked subagent with parent's context
    const forkConfig: SubagentConfig = {
      role: "fork",
      model: parent.harness.getModel(),
      tools: parent.harness.tools,
      maxTurns: parent.harness.maxTurns,
      readOnly: parent.harness.readOnly,
      systemPrompt: `You are a forked subagent continuing work from parent. Context:\n${parent.messages.slice(-10).map(m => `${m.role}: ${m.content.slice(0, 200)}...`).join("\n")}`,
      workspaceJail: parent.workspaceDir,
      enableRag: parent.ragMemory !== undefined,
      ragPath: parent.ragMemory ? parent.ragMemory.persistPath : undefined,
    };

    return this.spawn(forkConfig, parent.parentHarness);
  }
}

export function createSubagentManager(): SubagentManager {
  return new SubagentManager();
}