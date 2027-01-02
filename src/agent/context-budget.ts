import { readFile } from "node:fs/promises";
import path from "node:path";
import { inferModelCapabilities } from "./local-inventory.ts";

/**
 * FR-U10 · Context control.
 *
 * The composer's chip answers one question — *how full is this window?* — and a
 * second one when you touch it: changing the window reloads the model, or it does
 * nothing until the next load. Those are different promises, and the chip says
 * which one it is making instead of pretending they are the same.
 */

/** Cheap, conservative token estimate: ~3.6 chars per token for English+code. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.6));
}

export interface UsageMessage {
  role?: string;
  content?: unknown;
}

export function messageText(m: UsageMessage): string {
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: string }).text === "string" ? (part as { text: string }).text : ""))
      .join("");
  }
  return "";
}

export interface ContextUsage {
  used: number;
  total: number;
  free: number;
  model: string;
  /** Share of the window in use, 0..1 — the number the chip's arc draws. */
  ratio: number;
  /** True when the window was pinned by the user rather than inferred from the model. */
  pinnedWindow: boolean;
  label: string;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1000) {
    const k = n / 1000;
    // "22.1K" and "32K": one decimal while it carries information, none when it
    // is a whole number of thousands (which is what a window usually is).
    const rounded = Number.isInteger(k) ? String(k) : String(Math.round(k * 10) / 10);
    return `${rounded}K`;
  }
  return String(Math.round(n));
}

export function computeUsage(input: {
  messages: UsageMessage[];
  model: string;
  pinnedWindow?: number | null;
  systemOverheadTokens?: number;
}): ContextUsage {
  const overhead = input.systemOverheadTokens ?? 0;
  const used = input.messages.reduce((sum, m) => sum + estimateTokens(messageText(m)), 0) + overhead;
  const inferred = inferModelCapabilities({ name: input.model }).contextWindow || 8192;
  const pinned = typeof input.pinnedWindow === "number" && input.pinnedWindow > 0 ? input.pinnedWindow : null;
  const total = pinned ?? inferred;
  return {
    used,
    total,
    free: Math.max(0, total - used),
    model: input.model,
    ratio: total > 0 ? Math.min(1, used / total) : 0,
    pinnedWindow: pinned !== null,
    // What the chip shows: "22.1K/32K".
    label: `${formatTokens(used)}/${formatTokens(total)}`,
  };
}

export interface ContextConfig {
  pinnedWindow?: number;
}

export async function readContextConfig(workspaceDir: string): Promise<ContextConfig> {
  try {
    const raw = JSON.parse(await readFile(path.join(workspaceDir, ".harness", "context.json"), "utf8")) as ContextConfig;
    return typeof raw.pinnedWindow === "number" && raw.pinnedWindow > 0 ? { pinnedWindow: raw.pinnedWindow } : {};
  } catch {
    return {};
  }
}

export interface ReloadOutcome {
  /** True when the model was actually reloaded in this call. */
  reloaded: boolean;
  /** The engine that was told, when one answered. */
  engine?: "ollama" | "lmstudio";
  /** What the chip must say: now, or on the next load. */
  statement: string;
  error?: string;
}

const OLLAMA_BASE = () => process.env.OLLAMA_HOST?.replace(/\/v1\/?$/, "").replace(/\/$/, "") || "http://127.0.0.1:11434";

/**
 * A window is a load-time parameter, not a per-message one: shrinking it without
 * reloading would leave the chip lying about the window the model is running with.
 * So this tries to unload and reload through the engine, and reports honestly when
 * no engine answered.
 */
export async function reloadForContext(
  model: string,
  tokens: number,
  options: { fetchImpl?: typeof fetch; engineBase?: string } = {},
): Promise<ReloadOutcome> {
  const f = options.fetchImpl ?? fetch;
  const base = options.engineBase ?? OLLAMA_BASE();
  try {
    // Unload: a zero keep_alive drops the model and its window.
    const unload = await f(`${base}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(4000),
    });
    if (!unload.ok) throw new Error(`unload answered ${unload.status}`);
    // Load with the new window: num_ctx is what actually changes the size.
    const load = await f(`${base}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt: "", keep_alive: "15m", options: { num_ctx: tokens } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!load.ok) throw new Error(`load answered ${load.status}`);
    return { reloaded: true, engine: "ollama", statement: `Reloaded ${model} with a ${formatTokens(tokens)} window.` };
  } catch (err) {
    return {
      reloaded: false,
      statement: `Saved. ${model} is not reachable, so the ${formatTokens(tokens)} window takes effect on its next load.`,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
