import type { Message } from "./types.ts";

export interface ContextManagerOptions {
  /** Approximate token budget before compaction triggers. */
  maxTokens?: number;
  /** Number of most recent messages to preserve verbatim during compaction. */
  preserveRecent?: number;
  /** Max characters kept for old tool outputs when trimming. */
  maxOldToolChars?: number;
  /** Optional custom summarizer (e.g. an LLM call) to condense dropped messages. */
  summarizer?: (messages: Message[]) => Promise<string> | string;
}

/**
 * Fast, model-agnostic token estimator (~4 chars per token + framing overhead).
 */
export function estimateTokens(messages: Message[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content?.length ?? 0) + 16;
    if (m.toolCalls) {
      chars += JSON.stringify(m.toolCalls).length;
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Manages conversation history, token budgets, and context compaction.
 * Prevents context-window overflow in long multi-turn agent loops while
 * keeping tool_call / tool_result pairs structurally intact.
 */
export class ContextManager {
  private messages: Message[] = [];
  private readonly maxTokens: number;
  private readonly preserveRecent: number;
  private readonly maxOldToolChars: number;
  private readonly summarizer?: (messages: Message[]) => Promise<string> | string;

  constructor(options: ContextManagerOptions = {}) {
    this.maxTokens = options.maxTokens ?? 100_000;
    this.preserveRecent = options.preserveRecent ?? 10;
    this.maxOldToolChars = options.maxOldToolChars ?? 600;
    this.summarizer = options.summarizer;
  }

  add(message: Message): void {
    this.messages.push({
      ...message,
      timestamp: message.timestamp ?? Date.now(),
    });
  }

  getMessages(): Message[] {
    return this.messages.slice();
  }

  setMessages(messages: Message[]): void {
    this.messages = messages.slice();
  }

  clear(): void {
    this.messages = [];
  }

  estimatedTokens(): number {
    return estimateTokens(this.messages);
  }

  needsCompaction(): boolean {
    return this.estimatedTokens() > this.maxTokens;
  }

  /**
   * Two-stage compaction:
   * 1. Trim verbose older tool outputs first (cheap & lossless to recent state).
   * 2. If still over budget, fold older turns into a single summary message while
   *    preserving recent messages and avoiding orphaned tool results.
   */
  async compact(force = false): Promise<{
    compacted: boolean;
    beforeCount: number;
    afterCount: number;
    estimatedTokens: number;
  }> {
    const beforeCount = this.messages.length;
    if (!force && !this.needsCompaction()) {
      return {
        compacted: false,
        beforeCount,
        afterCount: beforeCount,
        estimatedTokens: this.estimatedTokens(),
      };
    }

    // Stage 1: Trim verbose tool outputs outside the preserved tail
    const cutoff = Math.max(0, this.messages.length - this.preserveRecent);
    for (let i = 0; i < cutoff; i++) {
      const msg = this.messages[i];
      if (msg && msg.role === "tool" && msg.content.length > this.maxOldToolChars) {
        const omitted = msg.content.length - this.maxOldToolChars;
        this.messages[i] = {
          ...msg,
          content: `${msg.content.slice(0, this.maxOldToolChars)}\n... [truncated ${omitted} chars during compaction]`,
        };
      }
    }

    if (!force && !this.needsCompaction()) {
      return {
        compacted: true,
        beforeCount,
        afterCount: this.messages.length,
        estimatedTokens: this.estimatedTokens(),
      };
    }

    // Stage 2: Fold older messages into a summary, starting the preserved tail on a safe boundary
    if (this.messages.length <= this.preserveRecent) {
      return {
        compacted: false,
        beforeCount,
        afterCount: this.messages.length,
        estimatedTokens: this.estimatedTokens(),
      };
    }

    let splitIdx = this.messages.length - this.preserveRecent;
    // Never start the kept tail with an orphaned "tool" message
    while (splitIdx > 0 && this.messages[splitIdx]?.role === "tool") {
      splitIdx--;
    }
    if (splitIdx <= 0) {
      return {
        compacted: false,
        beforeCount,
        afterCount: this.messages.length,
        estimatedTokens: this.estimatedTokens(),
      };
    }

    const dropped = this.messages.slice(0, splitIdx);
    const kept = this.messages.slice(splitIdx);

    const summaryText = this.summarizer
      ? await this.summarizer(dropped)
      : buildHeuristicSummary(dropped);

    this.messages = [
      {
        role: "user",
        content: `[Compacted context from ${dropped.length} earlier messages]\n${summaryText}`,
        timestamp: Date.now(),
      },
      ...kept,
    ];

    return {
      compacted: true,
      beforeCount,
      afterCount: this.messages.length,
      estimatedTokens: this.estimatedTokens(),
    };
  }
}

function buildHeuristicSummary(messages: Message[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      lines.push(`- User: ${m.content.replace(/\s+/g, " ").slice(0, 180)}`);
    } else if (m.role === "assistant") {
      const tools = m.toolCalls?.map((t) => t.name).join(", ");
      const text = m.content.replace(/\s+/g, " ").slice(0, 160);
      lines.push(`- Assistant: ${text}${tools ? ` [called: ${tools}]` : ""}`);
    } else if (m.role === "tool") {
      lines.push(`- Tool(${m.toolName ?? "unknown"}): ${m.isError ? "ERROR " : ""}${m.content.length} chars`);
    }
  }
  return lines.slice(-20).join("\n");
}
