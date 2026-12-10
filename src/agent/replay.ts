import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  LLMProvider,
  ProviderRequest,
  ProviderResponse,
  StreamChunk,
  ToolCall,
  TokenUsage,
} from "./types.ts";

/**
 * Deterministic replay of a model conversation.
 *
 * A recorded session is a JSONL file with one header plus one line per provider
 * response. Replaying it through the real harness (same prompt, same tools) proves the
 * *scaffolding* is deterministic — routing, permissions, tool execution, compaction —
 * without spending tokens or needing a key. That is what makes an offline eval gate possible.
 *
 * Divergence is the interesting failure: if the harness sends a different request than
 * the one that produced a recorded answer, the answer no longer explains the run, so we
 * surface the first differing message instead of silently returning stale output.
 */

export interface ReplayStep {
  index: number;
  requestHash: string;
  /** Diagnostic slice of the request that produced this answer. */
  request: { model?: string; messageCount: number; toolNames: string[]; lastRole?: string };
  response: {
    content: string;
    toolCalls: ToolCall[];
    usage: TokenUsage;
    stopReason: ProviderResponse["stopReason"];
  };
  at: number;
}

export interface ReplayHeader {
  version: 1;
  sessionId: string;
  provider: string;
  model?: string;
  prompt: string;
  systemPromptHash?: string;
  startedAt: number;
  /** True when this file was authored by hand as a fixture. */
  fixture?: boolean;
}

export interface ReplayFile extends ReplayHeader {
  steps: ReplayStep[];
}

export class ReplayDivergenceError extends Error {
  readonly stepIndex: number;
  readonly expectedHash: string;
  readonly actualHash: string;
  readonly detail: string;
  constructor(stepIndex: number, expectedHash: string, actualHash: string, detail: string) {
    super(`Replay diverged at step ${stepIndex}: ${detail}`);
    this.name = "ReplayDivergenceError";
    this.stepIndex = stepIndex;
    this.expectedHash = expectedHash;
    this.actualHash = actualHash;
    this.detail = detail;
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/**
 * Signature of a request as the *model* sees it. The system prompt is deliberately
 * excluded: the harness legitimately trims it between retries, and hashing it would
 * report divergence for a run that is semantically identical.
 */
export function hashRequest(req: ProviderRequest): string {
  const payload = {
    model: req.model ?? "",
    tools: (req.tools ?? []).map((t) => t.name).sort(),
    messages: (req.messages ?? []).map((m) => ({
      role: m.role,
      content: m.content,
      toolCallId: m.toolCallId,
      toolCalls: (m.toolCalls ?? []).map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    })),
  };
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}

export function hashSystemPrompt(systemPrompt?: string): string | undefined {
  if (!systemPrompt) return undefined;
  return createHash("sha256").update(systemPrompt).digest("hex").slice(0, 16);
}

function describeDivergence(expected: ReplayStep, req: ProviderRequest): string {
  const exp = expected.request;
  const actualTools = (req.tools ?? []).map((t) => t.name).sort();
  if (exp.messageCount !== (req.messages ?? []).length) {
    return `message count ${exp.messageCount} in the recording vs ${(req.messages ?? []).length} now`;
  }
  if (exp.toolNames.join(",") !== actualTools.join(",")) {
    return `tool list changed (${exp.toolNames.length} → ${actualTools.length})`;
  }
  const lastMessage = req.messages?.[req.messages.length - 1];
  return `messages differ at the tail (role ${lastMessage?.role ?? "?"} vs recorded ${exp.lastRole ?? "?"})`;
}

export class ReplayRecorder {
  private readonly dir: string;
  private readonly file: string;
  private stepIndex = 0;
  private started = false;

  constructor(workspaceDir: string, sessionId: string, dirOverride?: string) {
    this.dir = dirOverride ?? path.join(path.resolve(workspaceDir), ".harness", "replay");
    this.file = path.join(this.dir, `${sessionId}.jsonl`);
  }

  get path(): string {
    return this.file;
  }

  async begin(header: Omit<ReplayHeader, "version" | "startedAt">): Promise<void> {
    if (this.started) return;
    this.started = true;
    await mkdir(this.dir, { recursive: true });
    const line: ReplayHeader = { version: 1, startedAt: Date.now(), ...header };
    await appendFile(this.file, JSON.stringify({ type: "header", ...line }) + "\n", "utf8");
  }

  async record(request: ProviderRequest, response: ProviderResponse): Promise<ReplayStep> {
    const step: ReplayStep = {
      index: this.stepIndex++,
      requestHash: hashRequest(request),
      request: {
        model: request.model,
        messageCount: request.messages.length,
        toolNames: request.tools.map((t) => t.name).sort(),
        lastRole: request.messages[request.messages.length - 1]?.role,
      },
      response: {
        content: response.content,
        toolCalls: response.toolCalls,
        usage: response.usage,
        stopReason: response.stopReason,
      },
      at: Date.now(),
    };
    await mkdir(this.dir, { recursive: true }).catch(() => {});
    await appendFile(this.file, JSON.stringify({ type: "step", ...step }) + "\n", "utf8");
    return step;
  }
}

export async function loadReplay(workspaceDir: string, sessionIdOrPath: string): Promise<ReplayFile> {
  const file = path.isAbsolute(sessionIdOrPath)
    ? sessionIdOrPath
    : path.join(path.resolve(workspaceDir), ".harness", "replay", `${sessionIdOrPath}.jsonl`);
  const raw = await readFile(file, "utf8");
  let header: ReplayHeader | undefined;
  const steps: ReplayStep[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as { type?: string } & Record<string, unknown>;
    if (rec.type === "header") header = rec as unknown as ReplayHeader;
    else if (rec.type === "step") steps.push(rec as unknown as ReplayStep);
  }
  if (!header) throw new Error(`Replay file ${file} has no header line.`);
  return { ...header, steps };
}

export async function listReplays(workspaceDir: string): Promise<Array<{ sessionId: string; prompt: string; steps: number; startedAt: number; path: string }>> {
  const dir = path.join(path.resolve(workspaceDir), ".harness", "replay");
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ sessionId: string; prompt: string; steps: number; startedAt: number; path: string }> = [];
  for (const file of files.filter((f) => f.endsWith(".jsonl"))) {
    try {
      const replay = await loadReplay(workspaceDir, path.join(dir, file));
      out.push({
        sessionId: replay.sessionId,
        prompt: replay.prompt,
        steps: replay.steps.length,
        startedAt: replay.startedAt,
        path: path.join(dir, file),
      });
    } catch {
      // Ignore a half-written recording from a crashed run.
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

export interface ReplayProviderOptions {
  /** "throw" (default) fails fast on divergence; "warn" keeps going from the recording. */
  onDivergence?: "throw" | "warn";
  onDivergenceNote?: (note: string) => void;
}

/**
 * LLM provider backed by a recording. Everything the harness does around the model call
 * is real; only the model's answers are pre-recorded.
 */
export class ReplayProvider implements LLMProvider {
  readonly name = "replay";
  readonly defaultModel: string;
  private index = 0;
  private readonly steps: ReplayStep[];
  private readonly options: ReplayProviderOptions;
  readonly divergences: string[] = [];
  readonly replay: ReplayFile;

  constructor(replay: ReplayFile, options: ReplayProviderOptions = {}) {
    this.replay = replay;
    this.steps = replay.steps;
    this.defaultModel = replay.model ?? replay.provider;
    this.options = options;
  }

  get exhausted(): boolean {
    return this.index >= this.steps.length;
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const step = this.steps[this.index];
    if (!step) {
      throw new Error(
        `Replay exhausted after ${this.steps.length} step(s): the harness asked for another model call. ` +
          "This means the replayed run took a different path than the recording.",
      );
    }
    const actual = hashRequest(request);
    if (actual !== step.requestHash) {
      const detail = describeDivergence(step, request);
      this.divergences.push(`step ${this.index}: ${detail}`);
      if ((this.options.onDivergence ?? "throw") === "throw") {
        throw new ReplayDivergenceError(this.index, step.requestHash, actual, detail);
      }
      this.options.onDivergenceNote?.(`replay divergence at step ${this.index}: ${detail}`);
    }
    this.index += 1;
    return {
      content: step.response.content,
      toolCalls: step.response.toolCalls,
      usage: step.response.usage,
      stopReason: step.response.stopReason,
    };
  }

  /** Streaming replay: the recording has no deltas, so emit the whole answer at once. */
  async *stream(request: ProviderRequest): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    const response = await this.complete(request);
    if (response.content) yield { type: "text_delta", text: response.content };
    for (const toolCall of response.toolCalls) yield { type: "tool_call", toolCall };
    yield { type: "usage", usage: response.usage };
    yield { type: "done", response };
    return response;
  }
}

/** Pass-through provider that records every answer. */
export class RecordingProvider implements LLMProvider {
  readonly name: string;
  readonly defaultModel: string;
  private readonly inner: LLMProvider;
  private readonly recorder: ReplayRecorder;

  constructor(inner: LLMProvider, recorder: ReplayRecorder) {
    this.inner = inner;
    this.name = inner.name;
    this.defaultModel = inner.defaultModel;
    this.recorder = recorder;
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const response = await this.inner.complete(request);
    await this.recorder.record(request, response);
    return response;
  }

  async *stream(request: ProviderRequest): AsyncGenerator<StreamChunk, ProviderResponse, void> {
    if (!this.inner.stream) {
      const response = await this.complete(request);
      yield { type: "done", response };
      return response;
    }
    const gen = this.inner.stream(request);
    let final: ProviderResponse | undefined;
    while (true) {
      const step = await gen.next();
      if (step.done) {
        final = step.value;
        break;
      }
      yield step.value;
    }
    if (final) await this.recorder.record(request, final);
    return final as ProviderResponse;
  }
}
