import {
  AgentHarness,
  MockProvider,
  PermissionPresets,
  ToolRegistry,
  type ToolDefinition,
} from "../src/index.ts";

/**
 * Minimal SDK example: embed AgentHarness in your own app with a custom tool.
 * Run with: bun run examples/custom-agent.ts
 */
const calculatorTool: ToolDefinition<{ expression: string }> = {
  name: "calculate",
  description: "Evaluate a simple arithmetic expression like '6 * 7'.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      expression: { type: "string", description: "Basic arithmetic expression." },
    },
    required: ["expression"],
  },
  execute({ expression }) {
    if (!/^[\d\s+\-*/().]+$/.test(expression)) {
      return { content: "Invalid characters in expression", isError: true };
    }
    const result = Function(`"use strict"; return (${expression});`)();
    return { content: String(result) };
  },
};

const provider = new MockProvider([
  {
    content: "Let me compute that for you.",
    toolCalls: [{ id: "calc_1", name: "calculate", arguments: { expression: "(14 + 28) * 3" } }],
  },
  {
    content: "The result of `(14 + 28) * 3` is 126.",
  },
]);

const harness = new AgentHarness({
  provider,
  tools: new ToolRegistry().register(calculatorTool),
  permissions: PermissionPresets.allowAll(),
});

const result = await harness.run("What is (14 + 28) * 3?");
console.log("Output:", result.output);
console.log("Turns:", result.turns, "| Tool calls:", result.toolRecords.length);
