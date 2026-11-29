import {
  BenchmarkRunner,
  Graders,
  MockProvider,
  formatBenchmarkMatrix,
  type BenchmarkTarget,
  type EvalCase,
} from "../src/index.ts";

/**
 * Multi-Model Benchmark Matrix example.
 * Compares 3 model profiles side-by-side (swap with LocalProviders.ollama / LocalProviders.gguf /
 * OpenAIProvider / AnthropicProvider to benchmark real local & cloud models!).
 */
export const benchmarkCases: EvalCase[] = [
  {
    id: "read-version",
    prompt: "Read version.txt and report the version.",
    setupFiles: { "version.txt": "v3.1.4\n" },
    graders: [Graders.usedTool("read_file"), Graders.contains("v3.1.4")],
  },
  {
    id: "fix-typo",
    prompt: "Replace 'helol' with 'hello' in greet.txt.",
    setupFiles: { "greet.txt": "helol world\n" },
    graders: [
      Graders.usedTool("edit_file"),
      Graders.fileContains("greet.txt", "hello world"),
    ],
  },
  {
    id: "create-notes",
    prompt: "Write 'ready=true' into status.cfg.",
    graders: [
      Graders.usedTool("write_file"),
      Graders.fileExists("status.cfg"),
      Graders.fileContains("status.cfg", "ready=true"),
    ],
  },
];

export const benchmarkTargets: BenchmarkTarget[] = [
  {
    id: "frontier-mock",
    label: "Frontier Model (Mock)",
    model: "frontier-v1",
    createProvider: ({ evalCase }) =>
      new MockProvider((_req, idx) => {
        if (evalCase.id === "read-version") {
          return idx === 0
            ? { toolCalls: [{ id: "1", name: "read_file", arguments: { path: "version.txt" } }] }
            : { content: "The version is v3.1.4." };
        }
        if (evalCase.id === "fix-typo") {
          return idx === 0
            ? {
                toolCalls: [
                  {
                    id: "1",
                    name: "edit_file",
                    arguments: { path: "greet.txt", target: "helol", replacement: "hello" },
                  },
                ],
              }
            : { content: "Fixed typo in greet.txt." };
        }
        return idx === 0
          ? {
              toolCalls: [
                {
                  id: "1",
                  name: "write_file",
                  arguments: { path: "status.cfg", content: "ready=true\n" },
                },
              ],
            }
          : { content: "Created status.cfg." };
      }),
  },
  {
    id: "local-7b-mock",
    label: "Local 7B + XML Tools (Mock)",
    model: "qwen2.5-coder:7b",
    promptToolCalling: true,
    createProvider: ({ evalCase }) =>
      new MockProvider((_req, idx) => {
        if (evalCase.id === "read-version") {
          return idx === 0
            ? { content: '<tool_call>{"name":"read_file","arguments":{"path":"version.txt"}}</tool_call>' }
            : { content: "Version found: v3.1.4" };
        }
        if (evalCase.id === "fix-typo") {
          return idx === 0
            ? {
                content:
                  '<tool_call>{"name":"edit_file","arguments":{"path":"greet.txt","target":"helol","replacement":"hello"}}</tool_call>',
              }
            : { content: "Done." };
        }
        // Simulate missing one edge case to illustrate matrix comparison
        return { content: "I wrote status.cfg (simulated miss)." };
      }),
  },
  {
    id: "tiny-135m-mock",
    label: "Tiny Local 135M (Mock)",
    model: "SmolLM2-135M-Q4",
    promptToolCalling: true,
    createProvider: ({ evalCase }) =>
      new MockProvider((_req, idx) => {
        if (evalCase.id === "read-version") {
          return idx === 0
            ? { content: '<tool_call>{"name":"read_file","arguments":{"path":"version.txt"}}</tool_call>' }
            : { content: "v3.1.4" };
        }
        return { content: "Unable to edit file." };
      }),
  },
];

if (import.meta.main || process.argv[1]?.endsWith("benchmark-matrix.ts")) {
  const runner = new BenchmarkRunner();
  const report = await runner.run("local-vs-frontier", benchmarkCases, benchmarkTargets);
  console.log(formatBenchmarkMatrix(report));
}
