import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export type SwarmWorkerState = "waiting" | "working" | "done" | "blocked" | "killed";

export interface SwarmWorker {
  name: string;
  role: string;
  model?: string;
  worktreePath?: string;
  ownedFiles: string[];
  state: SwarmWorkerState;
  updatedAt: number;
}

export interface SwarmMessage {
  id: string;
  from: string;
  mentions: string[];
  body: string;
  timestamp: number;
}

export interface SwarmState {
  id: string;
  title: string;
  goal: string;
  createdAt: number;
  updatedAt: number;
  workers: Record<string, SwarmWorker>;
  messages: SwarmMessage[];
}

function extractMentions(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/@([a-zA-Z0-9_-]{2,24})/g)) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  return Array.from(out);
}

/**
 * Shared-Board `/swarm` Multi-Agent Coordinator:
 * Maintains a persistent workspace message board, worker roster, file-ownership claims
 * (preventing merge collisions), and `@mention` handoffs across parallel workers.
 */
export class SwarmBoardStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, swarmId = "active") {
    this.filePath = path.join(workspaceDir, ".harness", "swarm", `${swarmId}.json`);
  }

  async load(): Promise<SwarmState | null> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      return JSON.parse(raw) as SwarmState;
    } catch {
      return null;
    }
  }

  private async save(state: SwarmState): Promise<void> {
    state.updatedAt = Date.now();
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }

  async init(title: string, goal: string): Promise<SwarmState> {
    const now = Date.now();
    const state: SwarmState = {
      id: `swarm_${randomUUID().slice(0, 8)}`,
      title: title.trim() || "LightCode⁴ Swarm",
      goal: goal.trim(),
      createdAt: now,
      updatedAt: now,
      workers: {
        coordinator: {
          name: "coordinator",
          role: "Swarm Coordinator",
          ownedFiles: [],
          state: "working",
          updatedAt: now,
        },
      },
      messages: [
        {
          id: `msg_${randomUUID().slice(0, 6)}`,
          from: "coordinator",
          mentions: [],
          body: `Swarm initialized: **${title}**\nGoal: ${goal}`,
          timestamp: now,
        },
      ],
    };
    await this.save(state);
    return state;
  }

  async registerWorker(input: {
    name: string;
    role: string;
    model?: string;
    worktreePath?: string;
    ownedFiles?: string[];
    brief?: string;
  }): Promise<{ state: SwarmState; conflicts: string[] }> {
    const state = (await this.load()) ?? (await this.init("LightCode⁴ Swarm", "Collaborative task"));
    const name = input.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 24);
    const wantedFiles = input.ownedFiles ?? [];
    const conflicts: string[] = [];
    for (const [otherName, worker] of Object.entries(state.workers)) {
      if (otherName === name || worker.state === "killed") continue;
      for (const f of wantedFiles) {
        if (worker.ownedFiles.includes(f)) {
          conflicts.push(`${f} (already owned by @${otherName})`);
        }
      }
    }
    const now = Date.now();
    state.workers[name] = {
      name,
      role: input.role,
      model: input.model,
      worktreePath: input.worktreePath,
      ownedFiles: wantedFiles,
      state: "working",
      updatedAt: now,
    };
    if (input.brief) {
      state.messages.push({
        id: `msg_${randomUUID().slice(0, 6)}`,
        from: "coordinator",
        mentions: [name, ...extractMentions(input.brief)],
        body: `@${name} — ${input.brief}`,
        timestamp: now,
      });
    }
    await this.save(state);
    return { state, conflicts };
  }

  async post(from: string, body: string, nextState?: SwarmWorkerState): Promise<SwarmMessage> {
    const state = (await this.load()) ?? (await this.init("LightCode⁴ Swarm", "Collaborative task"));
    const sender = from.trim().toLowerCase();
    const now = Date.now();
    if (state.workers[sender] && nextState) {
      state.workers[sender]!.state = nextState;
      state.workers[sender]!.updatedAt = now;
    }
    const msg: SwarmMessage = {
      id: `msg_${randomUUID().slice(0, 6)}`,
      from: sender,
      mentions: extractMentions(body),
      body,
      timestamp: now,
    };
    state.messages.push(msg);
    if (state.messages.length > 300) {
      state.messages = state.messages.slice(-300);
    }
    await this.save(state);
    return msg;
  }
}

export function createSwarmTools(): ToolDefinition[] {
  const swarmInitTool: ToolDefinition<{ title: string; goal: string }> = {
    name: "swarm_init",
    category: "orchestration",
    description: "Initialize a shared-board /swarm workspace for multi-agent parallel collaboration.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short swarm title." },
        goal: { type: "string", description: "Clear shared goal and acceptance criteria." },
      },
      required: ["title", "goal"],
    },
    async execute(args, ctx) {
      const store = new SwarmBoardStore(ctx.workspaceDir);
      const state = await store.init(args.title, args.goal);
      return {
        content: `Swarm "${state.title}" (${state.id}) initialized.\nGoal: ${state.goal}\nRegister workers with \`swarm_register\` and coordinate via \`swarm_post\` / \`swarm_read\`.`,
        metadata: { swarmId: state.id },
      };
    },
  };

  const swarmRegisterTool: ToolDefinition<{
    name: string;
    role: string;
    brief: string;
    ownedFiles?: string[];
    worktreePath?: string;
    model?: string;
  }> = {
    name: "swarm_register",
    category: "orchestration",
    description:
      "Register a named worker on the shared /swarm board with explicit file-ownership claims (detects collisions) and post its assignment brief.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Worker roster name (e.g. frontend, backend, reviewer)." },
        role: { type: "string", description: "Worker role description." },
        brief: { type: "string", description: "Assignment posted publicly on the swarm board." },
        ownedFiles: { type: "array", items: { type: "string" }, description: "Files/globs exclusively owned by this worker." },
        worktreePath: { type: "string", description: "Optional isolated git worktree path." },
        model: { type: "string", description: "Optional model name." },
      },
      required: ["name", "role", "brief"],
    },
    async execute(args, ctx) {
      const store = new SwarmBoardStore(ctx.workspaceDir);
      const { conflicts } = await store.registerWorker(args);
      const warn = conflicts.length ? `\n⚠️ Ownership overlap detected: ${conflicts.join(", ")}` : "";
      return {
        content: `Registered @${args.name} (${args.role}) on the swarm board.${warn}`,
        metadata: { conflicts },
      };
    },
  };

  const swarmPostTool: ToolDefinition<{ from: string; message: string; state?: SwarmWorkerState }> = {
    name: "swarm_post",
    category: "orchestration",
    description: "Post a status update, handoff, or @mention message on the shared /swarm message board.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "Sender roster name (e.g. coordinator, backend)." },
        message: { type: "string", description: "Message body (supports @mentions)." },
        state: { type: "string", enum: ["waiting", "working", "done", "blocked", "killed"], description: "Optional updated worker state." },
      },
      required: ["from", "message"],
    },
    async execute(args, ctx) {
      const store = new SwarmBoardStore(ctx.workspaceDir);
      const msg = await store.post(args.from, args.message, args.state);
      return {
        content: `Posted on swarm board (${msg.id}) from @${msg.from}${msg.mentions.length ? ` -> ${msg.mentions.map((m) => `@${m}`).join(" ")}` : ""}.`,
      };
    },
  };

  const swarmReadTool: ToolDefinition<{ limit?: number }> = {
    name: "swarm_read",
    category: "orchestration",
    description: "Read the current /swarm roster, file ownership, worker states, and recent board messages.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "Max recent messages to return (default 25)." },
      },
    },
    async execute(args, ctx) {
      const store = new SwarmBoardStore(ctx.workspaceDir);
      const state = await store.load();
      if (!state) return { content: "No active swarm in this workspace. Call `swarm_init` to start one." };
      const roster = Object.values(state.workers)
        .map((w) => `- @${w.name} [${w.state}] (${w.role})${w.ownedFiles.length ? ` · owns: ${w.ownedFiles.join(", ")}` : ""}`)
        .join("\n");
      const msgs = state.messages
        .slice(-(args.limit ?? 25))
        .map((m) => `[${new Date(m.timestamp).toISOString().slice(11, 19)}] @${m.from}: ${m.body}`)
        .join("\n");
      return {
        content: `Swarm: ${state.title} (${state.id})\nGoal: ${state.goal}\n\nRoster:\n${roster}\n\nMessages:\n${msgs}`,
        metadata: { state },
      };
    },
  };

  return [
    swarmInitTool as ToolDefinition,
    swarmRegisterTool as ToolDefinition,
    swarmPostTool as ToolDefinition,
    swarmReadTool as ToolDefinition,
  ];
}
