/**
 * FR-L07 · Small-Model Mode.
 *
 * A 3B–8B model does not fail on knowledge, it fails on ceremony: forty tool
 * schemas it cannot hold, and no memory of the three steps it already took. So the
 * lean profile is two concrete changes, not a label:
 *
 *   1. Deferral. Every tool that is not one of the core eight is marked deferred,
 *      so it disappears from the provider's tool list until `tool_search` activates
 *      it. Fewer schemas in the prefill, exactly one way back.
 *   2. A compact instruction block, plus a `Steps so far:` recap built from the
 *      tool calls already in this session, so the model re-reads its own progress
 *      instead of re-deriving it.
 *
 * The profile is only honest for models it can help: outside 3B–8B it reports
 * `applies: false` with the reason, and changes nothing.
 */

import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";

export const SMALL_MODEL_MIN_BILLIONS = 3;
export const SMALL_MODEL_MAX_BILLIONS = 8;

/**
 * The tools a small model can actually hold in one context. Ordered: the first
 * ones are the ones a turn needs most, and `grep` comes last because `run_shell`
 * covers it when the schema budget is tight.
 */
export const SMALL_MODEL_CORE_TOOLS: string[] = [
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "run_shell",
  "grep",
  "task_write",
  "web_search",
];

/** Never deferred: without it, a deferred tool could not be brought back. */
const ALWAYS_VISIBLE = ["tool_search"];

/**
 * Parameter count from a model id. Generous on purpose — the id shapes in the wild
 * are `qwen3:4b`, `qwen3-4b-instruct-2507`, `llama-3.1-8b`, `mistral-7B-v0.3` —
 * and anything that does not name a size returns null rather than a guess.
 */
export function parseParamsBillions(modelId: string): number | null {
  const id = String(modelId || "").toLowerCase();
  if (!id) return null;
  // "35b-a3b" is a 35B total MoE with 3B active: total size governs memory and
  // schema budget, so read the first figure and ignore the active one.
  const re = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/;
  const m = re.exec(id);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function isSmallModel(modelId: string): boolean {
  const p = parseParamsBillions(modelId);
  return p !== null && p >= SMALL_MODEL_MIN_BILLIONS && p <= SMALL_MODEL_MAX_BILLIONS;
}

export interface ChatLikeMessage {
  role?: string;
  content?: unknown;
  toolCalls?: Array<{ name?: string; args?: unknown }>;
  tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
}

interface StepLine {
  name: string;
  detail: string;
}

function shorten(v: unknown, max = 42): string {
  if (v === undefined || v === null) return "";
  let text: string;
  if (typeof v === "string") text = v;
  else {
    try {
      text = JSON.stringify(v);
    } catch {
      text = String(v);
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function argDetail(args: unknown): string {
  if (!args || typeof args !== "object") return shorten(args);
  const rec = args as Record<string, unknown>;
  for (const key of ["path", "filePath", "file_path", "command", "cmd", "query", "name", "title"]) {
    if (typeof rec[key] === "string" && String(rec[key]).trim()) return shorten(rec[key]);
  }
  return shorten(args);
}

/** Every tool call the session already made, in order, from any of the shapes we store. */
export function collectSteps(messages: ChatLikeMessage[] | undefined): StepLine[] {
  const steps: StepLine[] = [];
  for (const msg of messages ?? []) {
    if (!msg || typeof msg !== "object") continue;
    const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
    for (const b of blocks) {
      if (b && typeof b === "object" && (b.type === "tool_use" || b.type === "tool_call")) {
        const name = String(b.name ?? (b as { tool?: string }).tool ?? "").trim();
        if (name) steps.push({ name, detail: argDetail(b.input ?? b.args) });
      }
    }
    for (const call of msg.toolCalls ?? []) {
      const name = String(call?.name ?? "").trim();
      if (name) steps.push({ name, detail: argDetail(call?.args) });
    }
    for (const call of msg.tool_calls ?? []) {
      const name = String(call?.function?.name ?? "").trim();
      if (!name) continue;
      let args: unknown = call?.function?.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          /* keep the raw string; shorten() handles it */
        }
      }
      steps.push({ name, detail: argDetail(args) });
    }
  }
  return steps;
}

/**
 * The recap line the small model re-reads each turn. Last N steps, numbered, so
 * "I already did 3 of 5" is a fact in the prompt rather than an inference.
 */
export function summarizeSteps(messages: ChatLikeMessage[] | undefined, limit = 6): string {
  const steps = collectSteps(messages);
  if (!steps.length) return "";
  const tail = steps.slice(-Math.max(1, limit));
  const first = steps.length - tail.length;
  return tail.map((s, i) => `${first + i + 1}. \`${s.name}\`${s.detail ? " " + s.detail : ""}`).join("\n");
}

export interface SmallModelPlanInput {
  enabled: boolean;
  modelId: string;
  /** Tool names currently registered, in registration order. */
  toolNames: string[];
  messages?: ChatLikeMessage[];
  recapLimit?: number;
}

export interface SmallModelPlan {
  enabled: boolean;
  /** True only when the profile is switched on AND the model is in range. */
  applies: boolean;
  model: string;
  paramsBillions: number | null;
  /** Empty when it does not apply, never a partial list. */
  keep: string[];
  defer: string[];
  promptBlock: string;
  recap: string;
  reason: string;
}

/**
 * Decide what the lean profile does for this model. Pure: the caller applies
 * `defer` to the registry and appends `promptBlock`.
 */
export function planSmallModelMode(input: SmallModelPlanInput): SmallModelPlan {
  const modelId = String(input.modelId || "").trim();
  const params = parseParamsBillions(modelId);
  const empty: SmallModelPlan = {
    enabled: Boolean(input.enabled),
    applies: false,
    model: modelId,
    paramsBillions: params,
    keep: [],
    defer: [],
    promptBlock: "",
    recap: "",
    reason: "",
  };
  if (!input.enabled) return { ...empty, reason: "Small-Model Mode is off" };
  if (params === null) return { ...empty, reason: "the model id names no parameter count, so the lean profile cannot be sized" };
  if (params < SMALL_MODEL_MIN_BILLIONS || params > SMALL_MODEL_MAX_BILLIONS) {
    return {
      ...empty,
      reason:
        "the lean profile is for " +
        SMALL_MODEL_MIN_BILLIONS +
        "B–" +
        SMALL_MODEL_MAX_BILLIONS +
        "B models; " +
        modelId +
        " is " +
        params +
        "B, so nothing changed",
    };
  }

  const names = input.toolNames ?? [];
  const present = new Set(names);
  const keep = SMALL_MODEL_CORE_TOOLS.filter((n) => present.has(n));
  for (const n of ALWAYS_VISIBLE) if (present.has(n)) keep.push(n);
  const keepSet = new Set(keep);
  const defer = names.filter((n) => !keepSet.has(n));

  const recap = summarizeSteps(input.messages, input.recapLimit ?? 6);
  const lines = [
    "## SMALL-MODEL MODE (lean profile)",
    `This turn runs on \`${modelId}\` (${params}B). Follow these rules exactly:`,
    "- Make **one tool call per turn**, then stop and read the result before the next one.",
    "- Only these tools are enabled: " + keep.map((n) => "`" + n + "`").join(", ") + ".",
    "- If you need a tool that is not in that list, call `tool_search` first — that enables it for the next turn.",
    "- Keep replies short. No preamble, no recap of your own plan.",
    "- Carry a single line starting `Steps so far:` in your working notes, updated after every tool result.",
  ];
  if (recap) {
    lines.push("", "### Steps so far (from this session's own tool calls)", recap);
  }
  lines.push("", `(${defer.length} tool(s) deferred to keep the schema list small.)`);

  return {
    enabled: true,
    applies: true,
    model: modelId,
    paramsBillions: params,
    keep,
    defer,
    promptBlock: "\n\n" + lines.join("\n"),
    recap,
    reason: "lean profile active for " + params + "B model",
  };
}

export function smallModelPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "small-model.json");
}

interface StoredState {
  enabled: boolean;
}

/**
 * One switch, persisted. Strict on read: a hand-edited or half-written file must
 * not silently turn a profile on, so anything but `{enabled: boolean}` reads as off.
 */
export class SmallModelStore {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  path(): string {
    return smallModelPath(this.workspaceDir);
  }

  async state(): Promise<StoredState> {
    try {
      const raw = JSON.parse(await readFile(this.path(), "utf8")) as Partial<StoredState>;
      return { enabled: raw?.enabled === true };
    } catch {
      return { enabled: false };
    }
  }

  async enabled(): Promise<boolean> {
    return (await this.state()).enabled;
  }

  async setEnabled(enabled: boolean): Promise<StoredState> {
    if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
    const next: StoredState = { enabled };
    const file = this.path();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    // tmp + rename: a killed write must not leave a truncated file that reads as on.
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await rename(tmp, file);
    return next;
  }
}
