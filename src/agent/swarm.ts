import { loadHarnessConfig, resolveRuntimeProfile } from "./config.ts";
import { buildEnrichedSystemPrompt } from "./customization.ts";
import { AgentHarness } from "./harness.ts";
import { PermissionPresets } from "./permissions.ts";
import { createBuiltinTools } from "./tools/builtins.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { LLMProvider, TokenUsage, ToolDefinition } from "./types.ts";

export interface SwarmWorkerSpec {
  id: string;
  role: string;
  systemPrompt: string;
  task: string;
  readOnly?: boolean;
  /** Optional worker IDs that must finish before this worker starts (DAG handoff). */
  dependsOn?: string[];
}

export interface SwarmBoardMessage {
  id: string;
  author: string;
  role: string;
  content: string;
  timestamp: number;
}

export interface SwarmWorkerResult {
  id: string;
  role: string;
  status: "done" | "error";
  output: string;
  turns: number;
  toolCalls: number;
  usage: TokenUsage;
  durationMs: number;
  error?: string;
}

export type SwarmEvent =
  | { type: "swarm_start"; goal: string; workers: Array<{ id: string; role: string; dependsOn: string[] }> }
  | { type: "worker_start"; workerId: string; role: string }
  | { type: "worker_delta"; workerId: string; text: string }
  | { type: "worker_tool"; workerId: string; toolName: string; args: Record<string, unknown> }
  | { type: "board_post"; message: SwarmBoardMessage }
  | { type: "worker_done"; result: SwarmWorkerResult }
  | { type: "swarm_done"; results: SwarmWorkerResult[]; board: SwarmBoardMessage[]; durationMs: number };

export interface SwarmCoordinatorOptions {
  workspaceDir: string;
  createProvider: (worker: SwarmWorkerSpec) => LLMProvider;
  model?: string;
  maxTurnsPerWorker?: number;
  onEvent?: (event: SwarmEvent) => void;
}

/**
 * Multi-Agent Swarm Coordinator:
 * Orchestrates specialized agents (e.g. Planner, Coder, Reviewer) in parallel or
 * DAG dependency waves, sharing a live message board so downstream workers see
 * upstream findings automatically.
 */
export class SwarmCoordinator {
  private readonly options: SwarmCoordinatorOptions;
  private readonly board: SwarmBoardMessage[] = [];
  private postCounter = 0;

  constructor(options: SwarmCoordinatorOptions) {
    this.options = options;
  }

  private emit(event: SwarmEvent): void {
    this.options.onEvent?.(event);
  }

  private postToBoard(author: string, role: string, content: string): SwarmBoardMessage {
    const msg: SwarmBoardMessage = {
      id: `post_${++this.postCounter}`,
      author,
      role,
      content,
      timestamp: Date.now(),
    };
    this.board.push(msg);
    this.emit({ type: "board_post", message: msg });
    return msg;
  }

  /**
   * Default 3-agent coding swarm preset:
   * Wave 1: Planner + Scout (parallel read-only)
   * Wave 2: Reviewer / Synthesizer (depends on Wave 1)
   */
  static createDefaultWorkers(goal: string): SwarmWorkerSpec[] {
    return [
      {
        id: "architect",
        role: "Architect",
        readOnly: true,
        systemPrompt:
          "You are the Architect in a multi-agent swarm. Inspect the workspace structure and post a concise step-by-step plan.",
        task: `Analyze the workspace and design a clear implementation plan for: ${goal}`,
      },
      {
        id: "scout",
        role: "Code Scout",
        readOnly: true,
        systemPrompt:
          "You are the Code Scout in a multi-agent swarm. Find key files, patterns, and potential edge cases relevant to the goal.",
        task: `Inspect files in the workspace and identify key modules, risks, and test points for: ${goal}`,
      },
      {
        id: "reviewer",
        role: "Lead Synthesizer",
        readOnly: true,
        dependsOn: ["architect", "scout"],
        systemPrompt:
          "You are the Lead Synthesizer. Combine the Architect's plan and Code Scout's findings from the shared board into a final actionable recommendation.",
        task: `Synthesize the shared board findings into a crisp final engineering verdict and action checklist for: ${goal}`,
      },
    ];
  }

  async run(
    goal: string,
    workers: SwarmWorkerSpec[] = SwarmCoordinator.createDefaultWorkers(goal),
  ): Promise<{ results: SwarmWorkerResult[]; board: SwarmBoardMessage[]; durationMs: number }> {
    const startedAt = Date.now();
    this.emit({
      type: "swarm_start",
      goal,
      workers: workers.map((w) => ({
        id: w.id,
        role: w.role,
        dependsOn: w.dependsOn ?? [],
      })),
    });

    const completed = new Map<string, SwarmWorkerResult>();
    const pending = new Set(workers.map((w) => w.id));
    const byId = new Map(workers.map((w) => [w.id, w]));

    while (pending.size > 0) {
      const ready: SwarmWorkerSpec[] = [];
      for (const id of pending) {
        const spec = byId.get(id)!;
        const deps = spec.dependsOn ?? [];
        if (deps.every((d) => completed.has(d))) {
          ready.push(spec);
        }
      }

      if (ready.length === 0) {
        throw new Error("Circular dependency detected in swarm worker graph.");
      }

      for (const spec of ready) pending.delete(spec.id);

      // Run all ready workers in this wave concurrently!
      const waveResults = await Promise.all(ready.map((spec) => this.runWorker(spec)));
      for (const res of waveResults) {
        completed.set(res.id, res);
      }
    }

    const orderedResults = workers.map((w) => completed.get(w.id)!);
    const durationMs = Date.now() - startedAt;
    this.emit({
      type: "swarm_done",
      results: orderedResults,
      board: this.board.slice(),
      durationMs,
    });

    return { results: orderedResults, board: this.board.slice(), durationMs };
  }

  private async runWorker(spec: SwarmWorkerSpec): Promise<SwarmWorkerResult> {
    this.emit({ type: "worker_start", workerId: spec.id, role: spec.role });
    const wStart = Date.now();

    const boardTool: ToolDefinition<{ message: string }> = {
      name: "post_board",
      description: "Post a concise finding or status update to the shared swarm board for teammates.",
      readOnly: true,
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "Update to share with the swarm." },
        },
        required: ["message"],
      },
      execute: ({ message }) => {
        this.postToBoard(spec.id, spec.role, message);
        return { content: "Posted to shared swarm board." };
      },
    };

    const tools = new ToolRegistry().registerAll(createBuiltinTools()).register(boardTool);

    const boardContext =
      this.board.length > 0
        ? "\n\n## Shared Swarm Board So Far\n" +
          this.board.map((m) => `[${m.role} (${m.author})]: ${m.content}`).join("\n\n")
        : "";

    const { config: swarmConfig } = await loadHarnessConfig(this.options.workspaceDir).catch(() => ({ config: {} }));
    const rtProfile = resolveRuntimeProfile(swarmConfig);
    const baseWorkerPrompt = spec.systemPrompt + boardContext;
    const enrichedWorker = await buildEnrichedSystemPrompt(baseWorkerPrompt, this.options.workspaceDir, {
      skillLoadDepth: rtProfile.skillLoadDepth,
      skillPreloadScope: rtProfile.skillPreloadScope,
    }).catch(() => ({ systemPrompt: baseWorkerPrompt }));

    const harness = new AgentHarness({
      provider: this.options.createProvider(spec),
      model: this.options.model,
      effort: rtProfile.effort,
      parallelTools: rtProfile.parallelTools,
      systemPrompt: enrichedWorker.systemPrompt,
      workspaceDir: this.options.workspaceDir,
      tools,
      permissions: spec.readOnly ? PermissionPresets.readOnly() : PermissionPresets.allowAll(),
      maxTurns: this.options.maxTurnsPerWorker ?? rtProfile.swarmMaxTurns,
    });

    try {
      let finalRes;
      for await (const ev of harness.stream(spec.task)) {
        if (ev.type === "text_delta") {
          this.emit({ type: "worker_delta", workerId: spec.id, text: ev.text });
        } else if (ev.type === "tool_start") {
          this.emit({
            type: "worker_tool",
            workerId: spec.id,
            toolName: ev.call.name,
            args: ev.call.arguments,
          });
        } else if (ev.type === "run_end") {
          finalRes = ev.result;
        }
      }

      const output = finalRes?.output ?? "";
      if (output) {
        this.postToBoard(spec.id, spec.role, output);
      }

      const workerResult: SwarmWorkerResult = {
        id: spec.id,
        role: spec.role,
        status: finalRes?.stopReason === "error" ? "error" : "done",
        output,
        turns: finalRes?.turns ?? 1,
        toolCalls: finalRes?.toolRecords.length ?? 0,
        usage: finalRes?.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        durationMs: Date.now() - wStart,
        error: finalRes?.error,
      };
      this.emit({ type: "worker_done", result: workerResult });
      return workerResult;
    } catch (err) {
      const workerResult: SwarmWorkerResult = {
        id: spec.id,
        role: spec.role,
        status: "error",
        output: "",
        turns: 0,
        toolCalls: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        durationMs: Date.now() - wStart,
        error: err instanceof Error ? err.message : String(err),
      };
      this.emit({ type: "worker_done", result: workerResult });
      return workerResult;
    }
  }
}
