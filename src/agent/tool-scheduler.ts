import { classifyToolRisk } from "./approval-tokens.ts";

export interface ScheduledToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ScheduledToolResult<T = unknown> {
  id: string;
  name: string;
  ok: boolean;
  value?: T;
  error?: string;
}

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/**
 * Strip ANSI escape codes and preserve BOTH head (60%) and error tail (40%)
 * when truncating large tool outputs so stack traces at the bottom are never lost.
 */
export function truncateToolOutput(raw: string, maxChars = 12_000): string {
  const clean = String(raw ?? "").replace(ANSI_RE, "");
  if (clean.length <= maxChars) return clean;
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.max(200, maxChars - headLen - 64);
  const omitted = clean.length - headLen - tailLen;
  return `${clean.slice(0, headLen)}\n\n[... ${omitted} chars truncated (head + tail preserved) ...]\n\n${clean.slice(-tailLen)}`;
}

/**
 * Side-effect-aware parallel tool scheduler:
 * - If any call in the batch is a shell/sensitive command, runs the whole batch
 *   serially in order (shell commands can mutate arbitrary files).
 * - Otherwise runs pure `read` calls in parallel and serializes `write` calls
 *   that target the same file path while running disjoint paths in parallel.
 * - Uses Promise.allSettled so one failure never drops sibling results.
 */
export async function scheduleToolBatch<T>(
  calls: ScheduledToolCall[],
  execute: (call: ScheduledToolCall) => Promise<T>,
): Promise<ScheduledToolResult<T>[]> {
  if (calls.length === 0) return [];

  const hasSerialBarrier = calls.some((c) => {
    const tier = classifyToolRisk(c.name);
    return tier === "shell" || tier === "sensitive";
  });

  const runOne = async (call: ScheduledToolCall): Promise<ScheduledToolResult<T>> => {
    try {
      const value = await execute(call);
      return { id: call.id, name: call.name, ok: true, value };
    } catch (err) {
      return {
        id: call.id,
        name: call.name,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  if (hasSerialBarrier) {
    const out: ScheduledToolResult<T>[] = [];
    for (const c of calls) out.push(await runOne(c));
    return out;
  }

  // Group write calls by target path; read calls each get their own parallel lane
  const lanes = new Map<string, ScheduledToolCall[]>();
  calls.forEach((c, idx) => {
    const tier = classifyToolRisk(c.name);
    const targetPath = String(c.arguments.path ?? c.arguments.Path ?? c.arguments.file ?? "");
    const key = tier === "read" || !targetPath ? `parallel:${idx}` : `write:${targetPath}`;
    const arr = lanes.get(key) ?? [];
    arr.push(c);
    lanes.set(key, arr);
  });

  const resultsById = new Map<string, ScheduledToolResult<T>>();
  await Promise.allSettled(
    Array.from(lanes.values()).map(async (lane) => {
      for (const call of lane) {
        resultsById.set(call.id, await runOne(call));
      }
    }),
  );

  return calls.map((c) => resultsById.get(c.id)!);
}
