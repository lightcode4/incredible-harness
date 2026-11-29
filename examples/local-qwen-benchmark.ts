import os from "node:os";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import {
  BenchmarkRunner,
  Graders,
  LocalGgufProvider,
  formatBenchmarkMatrix,
  generateBenchmarkHtml,
  type BenchmarkTarget,
  type EvalCase,
} from "../src/index.ts";

const modelsDir = path.join(os.homedir(), "models");

/**
 * Real Local GGUF Coding Benchmark:
 * Compares Qwen2.5-Coder 3B vs SmolLM2 135M on real tool-calling workspace tasks
 * using managed local `llama-server` instances (reused warm across cases per model).
 */
export const benchmarkCases: EvalCase[] = [
  {
    id: "read-secret",
    description: "Use read_file to inspect version.txt and report the version",
    prompt: "Use the read_file tool to read version.txt, then reply with the exact version string inside it.",
    setupFiles: { "version.txt": "RELEASE_VERSION=4.2.9\n" },
    graders: [Graders.usedTool("read_file"), Graders.contains("4.2.9")],
    timeoutMs: 45_000,
  },
  {
    id: "fix-bug",
    description: "Use edit_file to fix a subtraction bug in math.ts",
    prompt:
      "Read math.ts using read_file, then fix the bug in add(a, b) so it returns a + b instead of a - b using edit_file.",
    setupFiles: {
      "math.ts": "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    },
    graders: [
      Graders.usedTool("edit_file"),
      Graders.fileContains("math.ts", "a + b"),
    ],
    timeoutMs: 60_000,
  },
  {
    id: "write-config",
    description: "Use write_file to create app.json with port 8080",
    prompt: 'Use write_file to create app.json containing valid JSON: {"port": 8080}',
    graders: [
      Graders.usedTool("write_file"),
      Graders.fileExists("app.json"),
      Graders.fileContains("app.json", "8080"),
    ],
    timeoutMs: 45_000,
  },
];

function makeWarmGgufTarget(
  id: string,
  label: string,
  filename: string,
  promptToolCalling: boolean,
): BenchmarkTarget {
  const fullPath = path.join(modelsDir, filename);
  let shared: LocalGgufProvider | undefined;
  return {
    id,
    label,
    model: filename,
    createProvider: () => {
      if (!shared) {
        shared = new LocalGgufProvider({
          modelPath: fullPath,
          contextSize: 4096,
          gpuLayers: 99,
          promptToolCalling,
        });
      }
      return shared;
    },
    cleanup: () => {
      shared?.close();
      shared = undefined;
    },
  };
}

export const benchmarkTargets: BenchmarkTarget[] = [
  makeWarmGgufTarget(
    "qwen3b-native",
    "Qwen2.5-Coder 3B (Native)",
    "qwen2.5-coder-3b-instruct-q4_k_m.gguf",
    false,
  ),
  makeWarmGgufTarget(
    "qwen3b-xml",
    "Qwen2.5-Coder 3B (XML)",
    "qwen2.5-coder-3b-instruct-q4_k_m.gguf",
    true,
  ),
  makeWarmGgufTarget(
    "smollm2-135m",
    "SmolLM2 135M (XML)",
    "SmolLM2-135M-Instruct-Q4_K_M.gguf",
    true,
  ),
];

if (import.meta.main || process.argv[1]?.endsWith("local-qwen-benchmark.ts")) {
  const runner = new BenchmarkRunner();
  const report = await runner.run("local-gguf-coding-bench", benchmarkCases, benchmarkTargets, {
    concurrency: 1,
    trials: 1,
    maxTurns: 4,
    onCaseComplete: (c) => {
      const preview = (c.trials[0]?.output ?? "").replace(/\s+/g, " ").slice(0, 90);
      console.log(
        `  [${c.passed ? "PASS" : "FAIL"}] ${c.id.padEnd(14)} score=${Math.round(c.meanScore * 100)}% (${Math.round(c.avgDurationMs)}ms) ${c.passed ? "" : `| out: ${preview}`}`,
      );
    },
  });
  console.log(formatBenchmarkMatrix(report));
  const htmlPath = path.resolve(import.meta.dirname, "../local-benchmark-report.html");
  await writeFile(htmlPath, generateBenchmarkHtml(report), "utf8");
  console.log(`\nSaved HTML report to: ${htmlPath}`);
}
