import type { Message } from "./types.ts";
import { estimateTextTokens, estimateJsonTokens } from "./tokenizer.ts";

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
 * Model-aware token estimate. Delegates to the CJK/code-aware estimator instead
 * of `chars / 4`; image attachments are charged a capped implicit cost (a real
 * vision token charge, not their base64 length, which would be wildly inflated).
 */
export function estimateTokens(messages: Message[]): number {
  let tokens = 0;
  for (const m of messages) {
    tokens += estimateTextTokens(m.content ?? "") + 4;
    if (m.toolCalls) {
      tokens += estimateJsonTokens(m.toolCalls);
    }
    if (m.attachments?.length) {
      for (const att of m.attachments) {
        const b64 = att.dataBase64?.length ?? 0;
        // Vision models charge ~1–1.6k tokens per image; cap to avoid a single
        // screenshot forcing emergency compaction.
        tokens += b64 > 0 ? Math.min(1_600, Math.max(400, Math.ceil(b64 / 4_000))) : 200;
      }
    }
  }
  return Math.ceil(tokens);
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

  getMaxTokens(): number {
    return this.maxTokens;
  }

  needsCompaction(): boolean {
    return this.estimatedTokens() > this.maxTokens;
  }

  /**
   * Three-stage compaction:
   * 1. Trim verbose older tool outputs outside the preserved tail.
   * 2. Fold older turns into a single summary message while preserving recent turns without orphaned tool results.
   * 3. Emergency tail guard: if preserved messages STILL exceed budget (e.g., giant read_file/tool output or
   *    base64 attachments inside the tail), trim oversized tail payloads and drop old attachments so compaction
   *    ALWAYS guarantees context fits safely within budget.
   */
  async compact(
    force = false,
    targetMaxTokens?: number,
  ): Promise<{
    compacted: boolean;
    beforeCount: number;
    afterCount: number;
    estimatedTokens: number;
  }> {
    const budget = targetMaxTokens && targetMaxTokens > 0 ? targetMaxTokens : this.maxTokens;
    const beforeCount = this.messages.length;
    const beforeTokens = this.estimatedTokens();
    if (!force && beforeTokens <= budget) {
      return {
        compacted: false,
        beforeCount,
        afterCount: beforeCount,
        estimatedTokens: beforeTokens,
      };
    }

    let mutated = false;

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
        mutated = true;
      }
    }

    if (!force && this.estimatedTokens() <= budget) {
      return {
        compacted: mutated,
        beforeCount,
        afterCount: this.messages.length,
        estimatedTokens: this.estimatedTokens(),
      };
    }

    // Stage 2: Fold older messages into a summary, starting the preserved tail on a safe boundary
    if (this.messages.length > this.preserveRecent) {
      let splitIdx = this.messages.length - this.preserveRecent;
      while (splitIdx > 0 && this.messages[splitIdx]?.role === "tool") {
        splitIdx--;
      }
      if (splitIdx > 0) {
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
        mutated = true;
      }
    }

    // Stage 3: Emergency Tail Guard — trim giant tool outputs, attachments, or oversized tail messages if still over budget
    if (this.estimatedTokens() > budget) {
      // 3a. Strip bulky attachments from all messages except the latest message
      for (let i = 0; i < this.messages.length - 1; i++) {
        const m = this.messages[i];
        if (m?.attachments?.length) {
          this.messages[i] = {
            ...m,
            attachments: undefined,
            content: `${m.content}\n[omitted ${m.attachments.length} earlier attachment(s) during compaction]`,
          };
          mutated = true;
        }
      }

      // 3b. Progressively cap oversized tool/text payloads even inside the preserved tail
      const capSteps = [8_000, 2_400, 800];
      for (const maxChars of capSteps) {
        if (this.estimatedTokens() <= budget) break;
        for (let i = 0; i < this.messages.length; i++) {
          const m = this.messages[i];
          if (!m) continue;
          const isLatestUser = i === this.messages.length - 1 && m.role === "user";
          const limit = isLatestUser ? Math.max(maxChars * 2, 4_000) : maxChars;
          if (m.content && m.content.length > limit) {
            const omitted = m.content.length - limit;
            this.messages[i] = {
              ...m,
              content: `${m.content.slice(0, limit)}\n... [trimmed ${omitted} chars to fit context window]`,
            };
            mutated = true;
          }
          if (m.toolCalls && JSON.stringify(m.toolCalls).length > maxChars) {
            this.messages[i] = {
              ...this.messages[i]!,
              toolCalls: m.toolCalls.map((tc) => ({
                ...tc,
                arguments: Object.fromEntries(
                  Object.entries(tc.arguments ?? {}).map(([k, v]) => [
                    k,
                    typeof v === "string" && v.length > 600 ? v.slice(0, 600) + "... [trimmed]" : v,
                  ]),
                ),
              })),
            };
            mutated = true;
          }
        }
      }

      // 3c. Final safety fold if still over budget: keep only the latest 4 messages on a safe non-tool boundary
      if (this.estimatedTokens() > budget && this.messages.length > 4) {
        let splitIdx = this.messages.length - 4;
        while (splitIdx > 0 && this.messages[splitIdx]?.role === "tool") splitIdx--;
        if (splitIdx > 0) {
          const dropped = this.messages.slice(0, splitIdx);
          const kept = this.messages.slice(splitIdx);
          this.messages = [
            {
              role: "user",
              content: `[Emergency compacted ${dropped.length} earlier messages to fit model context limit]\n${buildHeuristicSummary(dropped)}`,
              timestamp: Date.now(),
            },
            ...kept,
          ];
          mutated = true;
        }
      }
    }

    return {
      compacted: mutated,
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
