import { access, readFile } from "node:fs/promises";
import path from "node:path";
import type { LLMProvider } from "../agent/types.ts";
import type { Grader } from "./types.ts";

export const Graders = {
  exactMatch(
    expected: string,
    opts?: { trim?: boolean; ignoreCase?: boolean; name?: string },
  ): Grader {
    const trim = opts?.trim ?? true;
    const ignoreCase = opts?.ignoreCase ?? false;
    return {
      name: opts?.name ?? "exactMatch",
      grade({ result }) {
        let actual = trim ? result.output.trim() : result.output;
        let target = trim ? expected.trim() : expected;
        if (ignoreCase) {
          actual = actual.toLowerCase();
          target = target.toLowerCase();
        }
        const passed = actual === target;
        return {
          grader: this.name,
          passed,
          score: passed ? 1 : 0,
          reason: passed
            ? "Output matched expected string"
            : `Expected "${target}", got "${actual.slice(0, 120)}"`,
        };
      },
    };
  },

  contains(
    substring: string,
    opts?: { ignoreCase?: boolean; name?: string },
  ): Grader {
    return {
      name: opts?.name ?? `contains("${substring.slice(0, 24)}")`,
      grade({ result }) {
        const hay = opts?.ignoreCase ? result.output.toLowerCase() : result.output;
        const needle = opts?.ignoreCase ? substring.toLowerCase() : substring;
        const passed = hay.includes(needle);
        return {
          grader: this.name,
          passed,
          score: passed ? 1 : 0,
          reason: passed
            ? `Output contains "${substring}"`
            : `Output missing "${substring}"`,
        };
      },
    };
  },

  matchesRegex(pattern: RegExp | string, opts?: { name?: string }): Grader {
    const regex = typeof pattern === "string" ? new RegExp(pattern) : pattern;
    return {
      name: opts?.name ?? `regex(${regex.source})`,
      grade({ result }) {
        const passed = regex.test(result.output);
        return {
          grader: this.name,
          passed,
          score: passed ? 1 : 0,
          reason: passed
            ? `Output matched /${regex.source}/`
            : `Output did not match /${regex.source}/`,
        };
      },
    };
  },

  /** Verifies that the agent called a specific tool (and optionally matched its args). */
  usedTool(
    toolName: string,
    opts?: {
      minCalls?: number;
      argMatch?: (args: Record<string, unknown>) => boolean;
      name?: string;
    },
  ): Grader {
    const minCalls = opts?.minCalls ?? 1;
    return {
      name: opts?.name ?? `usedTool(${toolName})`,
      grade({ result }) {
        const matching = result.toolRecords.filter((r) => {
          if (r.call.name !== toolName) return false;
          if (opts?.argMatch && !opts.argMatch(r.call.arguments)) return false;
          return true;
        });
        const passed = matching.length >= minCalls;
        return {
          grader: this.name,
          passed,
          score: passed ? 1 : 0,
          reason: passed
            ? `Tool "${toolName}" called ${matching.length} time(s)`
            : `Expected "${toolName}" >= ${minCalls} call(s), got ${matching.length}`,
        };
      },
    };
  },

  /** Verifies that a file exists in the trial's isolated workspace. */
  fileExists(relPath: string): Grader {
    return {
      name: `fileExists(${relPath})`,
      async grade({ workspaceDir }) {
        try {
          await access(path.join(workspaceDir, relPath));
          return {
            grader: this.name,
            passed: true,
            score: 1,
            reason: `File "${relPath}" exists`,
          };
        } catch {
          return {
            grader: this.name,
            passed: false,
            score: 0,
            reason: `File "${relPath}" was not created`,
          };
        }
      },
    };
  },

  /** Verifies that a workspace file contains expected text or matches a regex. */
  fileContains(relPath: string, expected: string | RegExp): Grader {
    return {
      name: `fileContains(${relPath})`,
      async grade({ workspaceDir }) {
        try {
          const content = await readFile(path.join(workspaceDir, relPath), "utf8");
          const passed =
            typeof expected === "string"
              ? content.includes(expected)
              : expected.test(content);
          return {
            grader: this.name,
            passed,
            score: passed ? 1 : 0,
            reason: passed
              ? `File "${relPath}" matched expectation`
              : `File "${relPath}" did not contain expected content`,
          };
        } catch (err) {
          return {
            grader: this.name,
            passed: false,
            score: 0,
            reason: `Could not read "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    };
  },

  /** Checks agent efficiency by capping allowed turns. */
  maxTurns(limit: number): Grader {
    return {
      name: `maxTurns(${limit})`,
      grade({ result }) {
        const passed = result.turns <= limit;
        return {
          grader: this.name,
          passed,
          score: passed ? 1 : 0,
          reason: `Completed in ${result.turns}/${limit} turn(s)`,
        };
      },
    };
  },

  /** LLM-as-a-Judge grader using any configured LLMProvider. */
  llmJudge(opts: {
    provider: LLMProvider;
    rubric: string;
    model?: string;
    passThreshold?: number;
    name?: string;
  }): Grader {
    const threshold = opts.passThreshold ?? 0.7;
    return {
      name: opts.name ?? "llmJudge",
      async grade({ evalCase, result }) {
        const judgePrompt = [
          "You are a strict evaluation judge. Grade the assistant's response against the rubric.",
          'Respond ONLY with valid JSON: {"score": <0.0 to 1.0>, "reason": "<brief explanation>"}',
          "",
          `Task Prompt:\n${evalCase.prompt}`,
          "",
          `Rubric:\n${opts.rubric}`,
          "",
          `Assistant Output:\n${result.output}`,
        ].join("\n");

        const resp = await opts.provider.complete({
          model: opts.model,
          messages: [{ role: "user", content: judgePrompt }],
          tools: [],
          temperature: 0,
        });

        try {
          const match = resp.content.match(/\{[\s\S]*\}/);
          const parsed = JSON.parse(match ? match[0] : resp.content) as {
            score?: number;
            reason?: string;
          };
          const score = Math.max(0, Math.min(1, Number(parsed.score ?? 0)));
          return {
            grader: this.name,
            passed: score >= threshold,
            score,
            reason: parsed.reason ?? "Graded by LLM judge",
          };
        } catch {
          return {
            grader: this.name,
            passed: false,
            score: 0,
            reason: `Judge returned unparseable output: ${resp.content.slice(0, 120)}`,
          };
        }
      },
    };
  },
};
