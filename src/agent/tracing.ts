import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Minimal span tracer with two sinks:
 *  - local JSONL in `.harness/traces/<traceId>.jsonl` (always, when tracing is on),
 *  - optional OTLP/HTTP JSON export to `config.otelEndpoint` + `/v1/traces`.
 *
 * Deliberately dependency-free: the interesting question for a local agent runtime is
 * "which turn, which model call, which tool, how long, how many tokens, did it fail",
 * and that fits in a flat record. Span ids are real 16-hex ids and trace ids 32-hex so
 * the OTLP mapping is lossless.
 */

export type SpanStatus = "ok" | "error" | "unset";
export type SpanKind = "internal" | "client" | "server";
export type SpanAttributeValue = string | number | boolean | null | undefined;

export interface SpanEvent {
  name: string;
  atMs: number;
  attributes?: Record<string, SpanAttributeValue>;
}

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  serviceName: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  status: SpanStatus;
  statusMessage?: string;
  attributes: Record<string, SpanAttributeValue>;
  events: SpanEvent[];
}

export interface SpanHandle {
  readonly spanId: string;
  readonly traceId: string;
  setAttribute(key: string, value: SpanAttributeValue): void;
  addEvent(name: string, attributes?: Record<string, SpanAttributeValue>): void;
  end(status?: SpanStatus, statusMessage?: string): SpanRecord;
}

export interface TraceSummary {
  traceId: string;
  spanCount: number;
  rootName?: string;
  startedAt: number;
  durationMs: number;
  errors: number;
  sessionId?: string;
  model?: string;
}

export interface TracerOptions {
  sessionId?: string;
  serviceName?: string;
  /** Local JSONL sink. Default true. */
  local?: boolean;
  /** OTLP/HTTP collector base URL, e.g. http://127.0.0.1:4318. */
  otlpEndpoint?: string;
  /** Extra resource attributes merged into every span. */
  resource?: Record<string, SpanAttributeValue>;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  /** Directory override (tests). Defaults to `<workspace>/.harness/traces`. */
  traceDir?: string;
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function cleanAttrs(input?: Record<string, SpanAttributeValue>): Record<string, SpanAttributeValue> {
  const out: Record<string, SpanAttributeValue> = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

export class Tracer {
  readonly traceId: string;
  readonly serviceName: string;
  private readonly traceDir: string;
  private readonly local: boolean;
  private readonly otlpEndpoint?: string;
  private readonly resource: Record<string, SpanAttributeValue>;
  private readonly fetchImpl: typeof fetch;
  private readonly spans: SpanRecord[] = [];
  private readonly pending: Promise<void>[] = [];
  private flushed = false;

  constructor(workspaceDir: string, options: TracerOptions = {}) {
    this.traceId = hex(16);
    this.serviceName = options.serviceName ?? "lightcode4";
    this.traceDir = options.traceDir ?? path.join(path.resolve(workspaceDir), ".harness", "traces");
    this.local = options.local ?? true;
    this.otlpEndpoint = options.otlpEndpoint?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.resource = cleanAttrs({
      sessionId: options.sessionId,
      ...options.resource,
    });
  }

  /** Root span attributes are re-applied to every child so a trace is queryable by session. */
  startSpan(
    name: string,
    opts: { kind?: SpanKind; attributes?: Record<string, SpanAttributeValue>; parentId?: string | null } = {},
  ): SpanHandle {
    const record: SpanRecord = {
      traceId: this.traceId,
      spanId: hex(8),
      parentSpanId: opts.parentId ?? undefined,
      name,
      kind: opts.kind ?? "internal",
      serviceName: this.serviceName,
      startTimeMs: Date.now(),
      endTimeMs: 0,
      durationMs: 0,
      status: "unset",
      attributes: { ...this.resource, ...cleanAttrs(opts.attributes) },
      events: [],
    };
    const tracer = this;
    return {
      spanId: record.spanId,
      traceId: record.traceId,
      setAttribute(key, value) {
        if (value !== undefined) record.attributes[key] = value;
      },
      addEvent(eventName, attributes) {
        record.events.push({ name: eventName, atMs: Date.now(), attributes: cleanAttrs(attributes) });
      },
      end(status = "ok", statusMessage) {
        record.endTimeMs = Date.now();
        record.durationMs = Math.max(0, record.endTimeMs - record.startTimeMs);
        record.status = status;
        if (statusMessage) record.statusMessage = statusMessage;
        tracer.spans.push(record);
        return record;
      },
    };
  }

  /** Convenience wrapper: time an async unit of work and always end the span. */
  async withSpan<T>(
    name: string,
    opts: { kind?: SpanKind; attributes?: Record<string, SpanAttributeValue>; parentId?: string | null },
    fn: (span: SpanHandle) => Promise<T>,
  ): Promise<T> {
    const span = this.startSpan(name, opts);
    try {
      const out = await fn(span);
      span.end("ok");
      return out;
    } catch (err) {
      span.end("error", err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  records(): SpanRecord[] {
    return this.spans.map((s) => ({ ...s, attributes: { ...s.attributes } }));
  }

  /** Write the whole trace once. Safe to call twice; the second call is a no-op. */
  async flush(): Promise<void> {
    if (this.flushed) return;
    this.flushed = true;
    if (!this.local && !this.otlpEndpoint) return;
    if (this.local) {
      await mkdir(this.traceDir, { recursive: true }).catch(() => {});
      const lines = this.spans.map((s) => JSON.stringify(s)).join("\n");
      if (lines) {
        // One file per trace keeps listing cheap and avoids interleaved writers.
        await appendFile(path.join(this.traceDir, `${this.traceId}.jsonl`), lines + "\n", "utf8").catch(() => {});
      }
    }
    if (this.otlpEndpoint) {
      const body = toOtlpResourceSpans(this.spans, this.serviceName);
      if (!body) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const post = this.fetchImpl(`${this.otlpEndpoint.replace(/\/$/, "")}/v1/traces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => clearTimeout(timer));
      this.pending.push(post);
      await post;
    }
  }

  static async readTrace(workspaceDir: string, traceId: string, traceDir?: string): Promise<SpanRecord[]> {
    const dir = traceDir ?? path.join(path.resolve(workspaceDir), ".harness", "traces");
    const raw = await readFile(path.join(dir, `${traceId}.jsonl`), "utf8");
    return raw
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as SpanRecord)
      .sort((a, b) => a.startTimeMs - b.startTimeMs);
  }

  static async listTraces(workspaceDir: string, traceDir?: string): Promise<TraceSummary[]> {
    const dir = traceDir ?? path.join(path.resolve(workspaceDir), ".harness", "traces");
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }
    const out: TraceSummary[] = [];
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const traceId = file.slice(0, -6);
      let spans: SpanRecord[];
      try {
        spans = await Tracer.readTrace(workspaceDir, traceId, dir);
      } catch {
        continue;
      }
      if (spans.length === 0) continue;
      const root = spans.find((s) => !s.parentSpanId) ?? spans[0]!;
      const start = Math.min(...spans.map((s) => s.startTimeMs));
      const end = Math.max(...spans.map((s) => s.endTimeMs));
      out.push({
        traceId,
        spanCount: spans.length,
        rootName: root.name,
        startedAt: start,
        durationMs: end - start,
        errors: spans.filter((s) => s.status === "error").length,
        sessionId: typeof root.attributes.sessionId === "string" ? root.attributes.sessionId : undefined,
        model: typeof root.attributes["gen_ai.request.model"] === "string" ? (root.attributes["gen_ai.request.model"] as string) : undefined,
      });
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }
}

function attrValue(v: SpanAttributeValue): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (Number.isInteger(v)) return { intValue: String(v) };
  if (typeof v === "number" && Number.isFinite(v)) return { doubleValue: v };
  return { stringValue: String(v) };
}

const KIND_MAP: Record<SpanKind, number> = { internal: 1, server: 2, client: 3 };

/** OTLP/HTTP JSON encoding (proto3 JSON mapping). */
export function toOtlpResourceSpans(spans: SpanRecord[], serviceName: string): Record<string, unknown> | null {
  if (spans.length === 0) return null;
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
        },
        scopeSpans: [
          {
            scope: { name: "lightcode4.tracing", version: "1" },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: KIND_MAP[s.kind],
              startTimeUnixNano: String(BigInt(Math.round(s.startTimeMs)) * 1_000_000n),
              endTimeUnixNano: String(BigInt(Math.round(s.endTimeMs)) * 1_000_000n),
              status: {
                code: s.status === "ok" ? 1 : s.status === "error" ? 2 : 0,
                ...(s.statusMessage ? { message: s.statusMessage } : {}),
              },
              attributes: Object.entries(s.attributes)
                .map(([key, value]) => {
                  const v = attrValue(value);
                  return v ? { key, value: v } : null;
                })
                .filter((x): x is { key: string; value: Record<string, unknown> } => x !== null),
              events: s.events.map((e) => ({
                name: e.name,
                timeUnixNano: String(BigInt(Math.round(e.atMs)) * 1_000_000n),
                attributes: Object.entries(e.attributes ?? {})
                  .map(([key, value]) => {
                    const v = attrValue(value);
                    return v ? { key, value: v } : null;
                  })
                  .filter((x): x is { key: string; value: Record<string, unknown> } => x !== null),
              })),
            })),
          },
        ],
      },
    ],
  };
}

/** Human-readable timing tree, used by `harness trace <id>`. */
export function formatTraceTree(spans: SpanRecord[]): string {
  const byParent = new Map<string | undefined, SpanRecord[]>();
  for (const s of spans) {
    const key = s.parentSpanId;
    const list = byParent.get(key) ?? [];
    list.push(s);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.startTimeMs - b.startTimeMs);
  const lines: string[] = [];
  const walk = (parent: string | undefined, depth: number) => {
    for (const span of byParent.get(parent) ?? []) {
      const pad = "  ".repeat(depth);
      const status = span.status === "error" ? " ✗" : "";
      const attrs = Object.entries(span.attributes)
        .filter(([k]) => !["sessionId"].includes(k))
        .slice(0, 4)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(" ");
      lines.push(`${pad}${span.name} ${span.durationMs}ms${status}${attrs ? ` · ${attrs}` : ""}`);
      walk(span.spanId, depth + 1);
    }
  };
  walk(undefined, 0);
  return lines.join("\n");
}
