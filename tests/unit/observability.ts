import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { AgentHarness, withTempWorkspace } from "../../src/index.ts";
import { Tracer, formatTraceTree, toOtlpResourceSpans } from "../../src/agent/tracing.ts";
import {
  ReplayDivergenceError,
  ReplayProvider,
  ReplayRecorder,
  RecordingProvider,
  hashRequest,
  loadReplay,
  listReplays,
} from "../../src/agent/replay.ts";
import { MockProvider } from "../../src/agent/providers/mock.ts";
import type { LLMProvider, ProviderRequest, ProviderResponse } from "../../src/agent/types.ts";

/** Spans, OTLP export and deterministic replay. */
export function register(th: TestHarness): void {
  const { describe, test } = th;

  describe("Observability — spans, OTLP export, deterministic replay", () => {
    const scriptedTurns = () => [
      {
        toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "note.txt" } }],
        inputTokens: 120,
        outputTokens: 12,
      },
      { content: "The note says hello.", inputTokens: 160, outputTokens: 9 },
    ];

    test("a run records a span tree with usage and tool spans", async () => {
      await withTempWorkspace({ "note.txt": "hello\n" }, async (dir) => {
        const tracer = new Tracer(dir, { sessionId: "sess_trace" });
        const harness = new AgentHarness({
          provider: new MockProvider(scriptedTurns()),
          workspaceDir: dir,
          tracer,
          model: "mock-v1",
        });
        const result = await harness.run("read the note");

        expect(result.traceId).toBe(tracer.traceId);
        const spans = tracer.records();
        const names = spans.map((s) => s.name);
        expect(names).toContain("agent.run");
        expect(names.filter((n) => n === "llm.request").length).toBe(2);
        expect(names).toContain("tool.read_file");

        const root = spans.find((s) => s.name === "agent.run")!;
        expect(root.parentSpanId).toBe(undefined);
        expect(root.status).toBe("ok");
        expect(root.attributes["agent.turns"]).toBe(2);

        const llm = spans.find((s) => s.name === "llm.request")!;
        expect(llm.parentSpanId).toBe(root.spanId);
        expect(llm.attributes["gen_ai.usage.input_tokens"]).toBe(120);

        // Persisted to disk, and readable back.
        const onDisk = await Tracer.readTrace(dir, tracer.traceId);
        expect(onDisk.length).toBe(spans.length);
        const listed = await Tracer.listTraces(dir);
        expect(listed.some((t) => t.traceId === tracer.traceId)).toBe(true);
      });
    });

    test("a failing tool is recorded as an error span, not a silent retry", async () => {
      await withTempWorkspace({}, async (dir) => {
        const tracer = new Tracer(dir, {});
        const harness = new AgentHarness({
          provider: new MockProvider([
            { toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "missing.txt" } }] },
            { content: "done" },
          ]),
          workspaceDir: dir,
          tracer,
        });
        await harness.run("read a missing file");
        const toolSpan = tracer.records().find((s) => s.name === "tool.read_file");
        expect(toolSpan !== undefined).toBe(true);
        expect(toolSpan!.status).toBe("error");
        expect(typeof toolSpan!.attributes["tool.error"]).toBe("string");
      });
    });

    test("OTLP export emits one well-formed request with hex ids", async () => {
      const dir = path.join(await mkdtemp(path.join(os.tmpdir(), "lc4-otlp-")));
      const calls: Array<{ url: string; body: any }> = [];
      const fakeFetch = (async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;

      const tracer = new Tracer(dir, { otlpEndpoint: "http://collector:4318", fetchImpl: fakeFetch });
      const span = tracer.startSpan("agent.run", { attributes: { sessionId: "s1" } });
      span.end("ok");
      await tracer.flush();

      expect(calls.length).toBe(1);
      expect(calls[0]!.url).toBe("http://collector:4318/v1/traces");
      const otlp = calls[0]!.body.resourceSpans[0].scopeSpans[0].spans[0];
      expect(/^[0-9a-f]{32}$/.test(otlp.traceId)).toBe(true);
      expect(/^[0-9a-f]{16}$/.test(otlp.spanId)).toBe(true);
      expect(otlp.status.code).toBe(1);
    });

    test("recording then replaying reproduces the final answer and tool calls", async () => {
      await withTempWorkspace({ "note.txt": "hello\n" }, async (dir) => {
        const recorder = new ReplayRecorder(dir, "sess_cli");
        const first = new AgentHarness({
          provider: new MockProvider(scriptedTurns()),
          workspaceDir: dir,
          replayRecorder: recorder,
          tracing: false,
          providerHealth: false,
        });
        const recorded = await first.run("read the note");
        expect(recorded.output).toContain("hello");

        const replay = await loadReplay(dir, "sess_cli");
        expect(replay.steps.length).toBe(2);
        expect(replay.prompt).toBe("read the note");

        const provider = new ReplayProvider(replay);
        const second = new AgentHarness({
          provider,
          workspaceDir: dir,
          tracing: false,
          providerHealth: false,
        });
        const replayed = await second.run("read the note");
        expect(replayed.output).toBe(recorded.output);
        expect(replayed.toolRecords.length).toBe(1);
        expect(replayed.toolRecords[0]!.call.name).toBe("read_file");
        expect(provider.divergences.length).toBe(0);
      });
    });

    test("replay refuses to paper over a diverged run", async () => {
      await withTempWorkspace({ "note.txt": "hello\n" }, async (dir) => {
        const recorder = new ReplayRecorder(dir, "sess_div");
        const first = new AgentHarness({
          provider: new MockProvider(scriptedTurns()),
          workspaceDir: dir,
          replayRecorder: recorder,
          tracing: false,
          providerHealth: false,
        });
        await first.run("read the note");

        const replay = await loadReplay(dir, "sess_div");
        const provider = new ReplayProvider(replay);
        const diverged = new AgentHarness({
          provider,
          workspaceDir: dir,
          tracing: false,
          providerHealth: false,
        });
        let caught: unknown;
        try {
          await diverged.run("a completely different question");
        } catch (err) {
          caught = err;
        }
        expect(caught instanceof ReplayDivergenceError).toBe(true);
        expect((caught as ReplayDivergenceError).stepIndex).toBe(0);
      });
    });

    test("an exhausted recording fails loudly instead of looping", async () => {
      const replay = {
        version: 1 as const,
        sessionId: "sess_short",
        provider: "mock",
        prompt: "p",
        startedAt: Date.now(),
        steps: [
          {
            index: 0,
            requestHash: hashRequest({ messages: [{ role: "user" as const, content: "p" }], tools: [] }),
            request: { messageCount: 1, toolNames: [], lastRole: "user" },
            response: {
              content: "",
              toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "x" } }],
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              stopReason: "tool_use" as const,
            },
            at: Date.now(),
          },
        ],
      };
      const provider = new ReplayProvider(replay, { onDivergence: "warn" });
      await provider.complete({ messages: [{ role: "user", content: "p" }], tools: [] });
      let message = "";
      try {
        await provider.complete({ messages: [{ role: "user", content: "p" }], tools: [] });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("Replay exhausted");
    });
  });
}
