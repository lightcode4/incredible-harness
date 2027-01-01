import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ToolDefinition, ToolOutput } from "../types.ts";

/**
 * The repo's own test command, run as one structured call.
 *
 * A model that only has `shell` has to guess the command, then guess again at
 * what the output means: "Tests: 618 passed, 0 failed, 1 skipped" and
 * "test result: FAILED. 1 passed; 1 failed" are the same fact in two dialects,
 * and a 3000-line log hides it. This tool resolves the command from the project
 * files, runs it through the *shell* tool (so approvals, the workspace guard,
 * egress planning and the kernel sandbox all apply exactly as they would for a
 * hand-typed command), and returns a parsed summary plus only the failing lines.
 *
 * Everything here is best-effort parsing: the exit code is the authority and the
 * counts are reported alongside it, never instead of it.
 */

export type TestCommandSource =
  | "package.json"
  | "justfile"
  | "makefile"
  | "pyproject.toml"
  | "cargo.toml"
  | "go.mod";

export interface TestResultSummary {
  command: string;
  source?: TestCommandSource;
  exitCode: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  durationMs: number;
  failures: string[];
}

export interface DetectedTestCommand {
  command: string;
  source: TestCommandSource;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Pick the test command the project itself declares, newest convention first. */
export function detectTestCommand(workspaceDir: string): DetectedTestCommand | null {
  const pkgText = readText(path.join(workspaceDir, "package.json"));
  if (pkgText !== null) {
    try {
      const pkg = JSON.parse(pkgText) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) {
        // `npm test` on some projects is a bare "echo no test specified"; the
        // runner we actually want is whatever the script says.
        const script = pkg.scripts.test.trim();
        if (!/^echo\b/i.test(script) && !/no test specified/i.test(script)) {
          return { command: "npm test --silent", source: "package.json" };
        }
      }
    } catch {
      // A malformed package.json is not a test command; fall through.
    }
  }

  for (const name of ["justfile", "Justfile"]) {
    const text = readText(path.join(workspaceDir, name));
    if (text && /^test(\s|\:)/m.test(text)) return { command: "just test", source: "justfile" };
  }

  for (const name of ["Makefile", "makefile"]) {
    const text = readText(path.join(workspaceDir, name));
    if (text && /^test\s*:/m.test(text)) return { command: "make test", source: "makefile" };
  }

  const pyproject = readText(path.join(workspaceDir, "pyproject.toml"));
  if (pyproject && /\[tool\.pytest/.test(pyproject)) {
    return { command: "python -m pytest -q", source: "pyproject.toml" };
  }
  if (existsSync(path.join(workspaceDir, "pytest.ini")) || existsSync(path.join(workspaceDir, "setup.cfg"))) {
    const cfg = readText(path.join(workspaceDir, "setup.cfg")) ?? "";
    if (existsSync(path.join(workspaceDir, "pytest.ini")) || /\[tool:pytest\]/.test(cfg)) {
      return { command: "python -m pytest -q", source: "pyproject.toml" };
    }
  }

  if (existsSync(path.join(workspaceDir, "Cargo.toml"))) {
    return { command: "cargo test", source: "cargo.toml" };
  }
  if (existsSync(path.join(workspaceDir, "go.mod"))) {
    return { command: "go test ./...", source: "go.mod" };
  }

  return null;
}

/** Pull pass/fail counts out of the dialects the harness and its targets speak. */
export function parseTestSummary(output: string): { passed?: number; failed?: number; skipped?: number } {
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");

  // "Tests: 617 passed, 0 failed, 1 skipped (618 total)" — this repo's runner.
  const harness = text.match(/Tests:\s*(\d+)\s*passed,\s*(\d+)\s*failed(?:,\s*(\d+)\s*skipped)?/i);
  if (harness) {
    return {
      passed: Number(harness[1]),
      failed: Number(harness[2]),
      skipped: harness[3] === undefined ? undefined : Number(harness[3]),
    };
  }

  // "ℹ pass 617 / ℹ fail 0 / ℹ skipped 1" — node --test.
  const nodePass = text.match(/^ℹ?\s*pass (\d+)$/m);
  const nodeFail = text.match(/^ℹ?\s*fail (\d+)$/m);
  if (nodePass) {
    return {
      passed: Number(nodePass[1]),
      failed: nodeFail ? Number(nodeFail[1]) : 0,
      skipped: (() => {
        const m = text.match(/^ℹ?\s*(?:skipped|cancelled) (\d+)$/m);
        return m ? Number(m[1]) : undefined;
      })(),
    };
  }

  // "1 failed, 2 passed, 1 skipped in 0.42s" — pytest; "Tests: 1 failed, 2 passed" — jest.
  const pytest = text.match(/(\d+)\s+failed,\s*(\d+)\s+passed/);
  if (pytest) return { failed: Number(pytest[1]), passed: Number(pytest[2]) };
  const jest = text.match(/Tests:\s*(?:(\d+)\s*failed,\s*)?(\d+)\s*passed/);
  if (jest) {
    return {
      failed: jest[1] === undefined ? 0 : Number(jest[1]),
      passed: Number(jest[2]),
    };
  }

  // "test result: FAILED. 3 passed; 1 failed; 0 ignored" — cargo.
  const cargo = text.match(/test result:.*?(\d+) passed;\s*(\d+) failed(?:;\s*(\d+) ignored)?/);
  if (cargo) {
    return {
      passed: Number(cargo[1]),
      failed: Number(cargo[2]),
      skipped: cargo[3] === undefined ? undefined : Number(cargo[3]),
    };
  }

  return {};
}

/** Lines that carry a failure, so the model reads the break instead of 3000 lines. */
export function extractFailureLines(output: string, limit = 40): string[] {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  const picked: string[] = [];
  for (const line of lines) {
    if (/\[FAIL\]|✗|FAILED|AssertionError|^not ok |Error:.*expected|expected .* to /i.test(line)) {
      const trimmed = line.trim();
      if (!picked.includes(trimmed)) picked.push(trimmed);
      if (picked.length >= limit) break;
    }
  }
  return picked;
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.4));
  const tail = text.slice(-Math.floor(maxChars * 0.6));
  return `${head}\n… (${text.length - maxChars} chars clipped) …\n${tail}`;
}

export const runTestsTool: ToolDefinition<{
  command?: string;
  timeoutMs?: number;
  fullOutput?: boolean;
}> = {
  name: "run_tests",
  description:
    "Run the repository's test command and get a structured verdict back: the resolved command, exit code, passed/failed/skipped counts and only the failing lines. The command is detected from package.json / justfile / Makefile / pyproject.toml / Cargo.toml / go.mod unless you pass one explicitly. Runs through the normal shell path, so the same approvals, workspace guard, egress policy and sandbox apply.",
  readOnly: false,
  dangerous: true,
  timeoutMs: 300_000,
  category: "code",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Explicit test command. Omit to use the one the project declares.",
      },
      timeoutMs: {
        type: "integer",
        description: "Timeout in ms (default 300000, max 600000).",
      },
      fullOutput: {
        type: "boolean",
        description: "Return the whole log instead of the clipped verdict (default false).",
      },
    },
  },
  async execute(args, ctx): Promise<ToolOutput> {
    const detected = args.command ? null : detectTestCommand(ctx.workspaceDir);
    const command = args.command ?? detected?.command;
    if (!command) {
      return {
        content:
          "No test command found: no package.json test script, justfile/makefile test target, pyproject pytest config, Cargo.toml or go.mod in the workspace root. Pass `command` explicitly.",
        isError: true,
        metadata: { code: "NO_TEST_COMMAND", retryable: false },
      };
    }

    const timeoutMs = Math.min(args.timeoutMs ?? 300_000, 600_000);
    const started = Date.now();
    // Delegate to the shell tool rather than spawning here: approvals, the
    // sensitive-path block, egress planning and the kernel sandbox must apply
    // exactly as they would for a command the model typed itself.
    // Imported lazily: builtins.ts is what registers this tool, so a top-level
    // import back into it would be a cycle for no gain.
    const { shellTool } = await import("./builtins.ts");
    const raw = await shellTool.execute({ command, timeoutMs }, ctx);
    const durationMs = Date.now() - started;
    const text = raw.content;
    const exitCode = typeof raw.metadata?.exitCode === "number" ? raw.metadata.exitCode : undefined;

    if (raw.isError && exitCode === undefined) {
      // Blocked before it ran (guardrail, approval, sandbox construction).
      return {
        content: `run_tests could not run \`${command}\`:\n${text}`,
        isError: true,
        metadata: { ...(raw.metadata ?? {}), command, source: detected?.source, phase: "blocked" },
      };
    }

    const counts = parseTestSummary(text);
    const failures = exitCode === 0 ? [] : extractFailureLines(text);
    const summary: TestResultSummary = {
      command,
      source: detected?.source,
      exitCode: exitCode ?? -1,
      passed: counts.passed,
      failed: counts.failed ?? (exitCode === 0 ? 0 : undefined),
      skipped: counts.skipped,
      durationMs,
      failures,
    };

    const verdict = summary.exitCode === 0 ? "PASS" : "FAIL";
    const countText = [
      summary.passed === undefined ? null : `${summary.passed} passed`,
      summary.failed === undefined ? null : `${summary.failed} failed`,
      summary.skipped === undefined ? null : `${summary.skipped} skipped`,
    ]
      .filter(Boolean)
      .join(", ");

    const body = args.fullOutput
      ? clip(text, 40_000)
      : failures.length
        ? failures.join("\n")
        : clip(text.trim().split("\n").slice(-12).join("\n"), 4_000);

    return {
      content: [
        `${verdict} \`${command}\` — exit ${summary.exitCode}${countText ? `, ${countText}` : ""} (${Math.round(durationMs / 100) / 10}s)`,
        body ? `\n${body}` : "",
      ].join(""),
      isError: summary.exitCode !== 0,
      metadata: { ...summary, countsParsed: counts.passed !== undefined || counts.failed !== undefined },
    };
  },
};

