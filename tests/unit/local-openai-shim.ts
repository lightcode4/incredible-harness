import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { normalizeChatCompletion, requestToolNames } from "../../src/agent/providers/local-openai-shim.ts";

/**
 * Tests for the local OpenAI shim's tool-call normalizer — the piece that makes
 * a tuned local llama-server safe to put behind an external agent framework
 * (e.g. Decepticon's LiteLLM proxy). Weak/quantized models emit tool calls as
 * plain text instead of native `tool_calls`; without rescue the consumer calls
 * nothing and the run fails silently. These lock in the rescue behavior.
 */

const completion = (message: Record<string, unknown>, finish = "stop") => ({
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 0,
  model: "local",
  choices: [{ index: 0, message, finish_reason: finish }],
});

export function register(th: TestHarness): void {
  th.test("shim: native tool_calls pass through untouched", () => {
    const native = [{ id: "call_x", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }];
    const { data, rescued } = normalizeChatCompletion(completion({ role: "assistant", content: null, tool_calls: native }), ["get_weather"]);
    expect(rescued).toBe(false);
    expect(data.choices![0]!.message!.tool_calls).toEqual(native);
  });

  th.test("shim: ```json fenced tool call is rescued into OpenAI tool_calls", () => {
    const content = 'Sure.\n```json\n{"name":"get_weather","arguments":{"city":"Paris"}}\n```';
    const { data, rescued } = normalizeChatCompletion(completion({ role: "assistant", content }), ["get_weather"]);
    expect(rescued).toBe(true);
    const choice = data.choices![0]!;
    expect(choice.finish_reason).toBe("tool_calls");
    const tc = choice.message!.tool_calls![0]!;
    expect(tc.type).toBe("function");
    expect(tc.function!.name).toBe("get_weather");
    // arguments MUST be a JSON string per the OpenAI contract.
    expect(typeof tc.function!.arguments).toBe("string");
    expect(JSON.parse(tc.function!.arguments as string)).toEqual({ city: "Paris" });
    expect(tc.id!.startsWith("call_")).toBe(true);
  });

  th.test("shim: <tool_call> XML format is rescued", () => {
    const content = '<tool_call>{"name":"run_cmd","arguments":{"cmd":"nmap -sV 10.0.0.5"}}</tool_call>';
    const { data, rescued } = normalizeChatCompletion(completion({ role: "assistant", content }), ["run_cmd"]);
    expect(rescued).toBe(true);
    expect(data.choices![0]!.message!.tool_calls![0]!.function!.name).toBe("run_cmd");
  });

  th.test("shim: no rescue when the request declared no tools", () => {
    const content = '```json\n{"name":"get_weather","arguments":{"city":"Paris"}}\n```';
    // validToolNames === null means the request sent no tools; JSON content is a real answer, not a call.
    const { data, rescued } = normalizeChatCompletion(completion({ role: "assistant", content }), null);
    expect(rescued).toBe(false);
    expect(data.choices![0]!.message!.content).toBe(content);
    expect(data.choices![0]!.message!.tool_calls).toBeFalsy();
  });

  th.test("shim: JSON naming an unknown tool is not rescued", () => {
    const content = '```json\n{"name":"not_a_registered_tool","arguments":{}}\n```';
    const { rescued } = normalizeChatCompletion(completion({ role: "assistant", content }), ["get_weather", "run_cmd"]);
    expect(rescued).toBe(false);
  });

  th.test("shim: plain prose with tools declared stays prose", () => {
    const { data, rescued } = normalizeChatCompletion(
      completion({ role: "assistant", content: "I need more information before I can proceed." }),
      ["get_weather"],
    );
    expect(rescued).toBe(false);
    expect(data.choices![0]!.message!.content).toBe("I need more information before I can proceed.");
  });

  th.test("shim: leftover prose around a rescued call is preserved as content", () => {
    const content = 'Let me check that.\n```json\n{"name":"get_weather","arguments":{"city":"Lima"}}\n```';
    const { data } = normalizeChatCompletion(completion({ role: "assistant", content }), ["get_weather"]);
    expect(data.choices![0]!.message!.content).toBe("Let me check that.");
  });

  th.test("shim: requestToolNames extracts names or null", () => {
    expect(requestToolNames({ tools: [{ type: "function", function: { name: "a" } }, { type: "function", function: { name: "b" } }] })).toEqual(["a", "b"]);
    expect(requestToolNames({})).toBe(null);
    expect(requestToolNames({ tools: [] })).toBe(null);
  });
}
