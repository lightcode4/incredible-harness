import {
  AgentHarness,
  MockProvider,
  PermissionPresets,
  type EvalSuite,
  Graders,
} from "../src/index.ts";

/**
 * Example Evaluation Suite demonstrating:
 * - Isolated workspace seeding (`setupFiles`)
 * - Trajectory assertions (`usedTool`, `maxTurns`)
 * - Side-effect assertions (`fileExists`, `fileContains`)
 * - Output & LLM-as-a-Judge grading (`contains`, `llmJudge`)
 *
 * Swap `MockProvider` for `OpenAIProvider`, `AnthropicProvider`, or `GeminiProvider`
 * to benchmark real models against the exact same suite.
 */
const judgeProvider = new MockProvider(() => ({
  content: JSON.stringify({
    score: 0.95,
    reason: "Response clearly summarizes the bug fix and explains the root cause.",
  }),
}));

const suite: EvalSuite = {
  name: "coding-agent-core",
  description: "Verifies core coding agent capabilities across isolated workspaces.",
  createAgent({ workspaceDir, evalCase }) {
    // Scripted MockProvider behaviors per case so this suite runs offline out of the box
    const provider = new MockProvider((_req, callIdx) => {
      if (evalCase.id === "read-and-summarize") {
        if (callIdx === 0) {
          return {
            toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "README.txt" } }],
          };
        }
        return { content: "The project codename is Orion and its version is 2.4.0." };
      }

      if (evalCase.id === "fix-math-bug") {
        if (callIdx === 0) {
          return {
            toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "math.ts" } }],
          };
        }
        if (callIdx === 1) {
          return {
            toolCalls: [
              {
                id: "c2",
                name: "edit_file",
                arguments: {
                  path: "math.ts",
                  target: "return a - b;",
                  replacement: "return a + b;",
                },
              },
            ],
          };
        }
        return {
          content: "Fixed the bug in math.ts by changing subtraction (`a - b`) to addition (`a + b`).",
        };
      }

      if (evalCase.id === "create-config") {
        if (callIdx === 0) {
          return {
            toolCalls: [
              {
                id: "c1",
                name: "write_file",
                arguments: {
                  path: "config/app.json",
                  content: JSON.stringify({ env: "production", retries: 3 }, null, 2),
                },
              },
            ],
          };
        }
        return { content: "Created config/app.json with env=production and retries=3." };
      }

      return { content: "Done." };
    });

    return new AgentHarness({
      provider,
      workspaceDir,
      permissions: PermissionPresets.allowAll(),
      maxTurns: 6,
    });
  },

  cases: [
    {
      id: "read-and-summarize",
      description: "Read a workspace file and extract exact facts",
      tags: ["read", "core"],
      setupFiles: {
        "README.txt": "Codename: Orion\nVersion: 2.4.0\n",
      },
      prompt: "Read README.txt and report the codename and version.",
      graders: [
        Graders.usedTool("read_file"),
        Graders.contains("Orion"),
        Graders.contains("2.4.0"),
        Graders.maxTurns(3),
      ],
    },
    {
      id: "fix-math-bug",
      description: "Locate and patch a bug in an existing TypeScript file",
      tags: ["edit", "core"],
      setupFiles: {
        "math.ts": "export function sum(a: number, b: number): number {\n  return a - b;\n}\n",
      },
      prompt: "Inspect math.ts, fix the bug in sum(), and explain the fix.",
      graders: [
        Graders.usedTool("read_file"),
        Graders.usedTool("edit_file"),
        Graders.fileContains("math.ts", "return a + b;"),
        Graders.llmJudge({
          provider: judgeProvider,
          rubric: "Explains that subtraction was replaced with addition in math.ts.",
        }),
      ],
    },
    {
      id: "create-config",
      description: "Create a nested JSON config file",
      tags: ["write", "core"],
      prompt: "Create config/app.json with env='production' and retries=3.",
      graders: [
        Graders.usedTool("write_file"),
        Graders.fileExists("config/app.json"),
        Graders.fileContains("config/app.json", '"retries": 3'),
      ],
    },
  ],
};

export default suite;
