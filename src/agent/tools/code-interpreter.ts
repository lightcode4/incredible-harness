import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateShellCommand } from "../filesystem-policy.ts";
import { buildKernelSandboxCommand, sandboxNetworkFor } from "./builtins.ts";
import { planShellEgress } from "../process-egress.ts";
import type { ToolDefinition, ToolOutput } from "../types.ts";

/**
 * Code interpreter — parity with ChatGPT's "Code Interpreter" / Claude's code
 * execution tool. Runs a snippet of Python / JavaScript / TypeScript / bash in an
 * *ephemeral* sandbox directory (NOT the user's workspace), captures stdout/stderr,
 * and reports any artifact files the snippet wrote into its scratch dir.
 *
 * The sandbox dir is created fresh per call and removed afterwards, so a snippet
 * cannot clobber the user's files. On macOS, when HARNESS_SANDBOX_COMMANDS=1, the
 * run is additionally wrapped in sandbox-exec to deny network and restrict writes.
 */

export type InterpreterLanguage = "python" | "javascript" | "typescript" | "bash";

const LANGUAGE_ALIASES: Record<string, InterpreterLanguage> = {
  python: "python",
  py: "python",
  python3: "python",
  javascript: "javascript",
  js: "javascript",
  node: "javascript",
  typescript: "typescript",
  ts: "typescript",
  bash: "bash",
  sh: "bash",
  shell: "bash",
};

const SCRIPT_FILENAME: Record<InterpreterLanguage, string> = {
  python: "snippet.py",
  javascript: "snippet.js",
  typescript: "snippet.ts",
  bash: "snippet.sh",
};

/** Candidate interpreter binaries per language, in preference order. */
const INTERPRETERS: Record<InterpreterLanguage, string[]> = {
  python: ["python3", "python"],
  javascript: ["node", "bun"],
  typescript: ["bun", "node"],
  bash: ["bash", "sh"],
};

/** Finds the first candidate binary that exists on PATH; returns its name, or null. */
export function findExecutable(candidates: string[]): string | null {
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const name of candidates) {
    if (path.isAbsolute(name) && existsSync(name)) return name;
    for (const dir of pathDirs) {
      for (const ext of exts) {
        if (existsSync(path.join(dir, name + ext))) return name;
      }
    }
  }
  return null;
}

/** Builds the argv that runs `scriptPath` with the resolved interpreter for a language. */
export function buildRunCommand(
  lang: InterpreterLanguage,
  binary: string,
  scriptPath: string,
): string {
  const q = (s: string) => JSON.stringify(s);
  if (lang === "typescript" && binary === "node") {
    // Node without a TS loader: fall back to bun-less tsx if present, else node strips types (Node >= 23.6).
    return `${q(binary)} ${q(scriptPath)}`;
  }
  if (lang === "typescript" && binary === "bun") return `${q(binary)} run ${q(scriptPath)}`;
  if (lang === "javascript" && binary === "bun") return `${q(binary)} run ${q(scriptPath)}`;
  return `${q(binary)} ${q(scriptPath)}`;
}

const MAX_OUTPUT_CHARS = 32_000;

function clampOutput(raw: string): string {
  if (raw.length <= MAX_OUTPUT_CHARS) return raw;
  return `${raw.slice(0, 12_000)}\n\n... [omitted ${raw.length - MAX_OUTPUT_CHARS} middle chars] ...\n\n${raw.slice(-18_000)}`;
}

export const codeInterpreterTool: ToolDefinition<{
  code: string;
  language?: string;
  timeoutMs?: number;
  stdin?: string;
}> = {
  name: "code_interpreter",
  description:
    "Execute a snippet of Python, JavaScript, TypeScript, or bash in an isolated ephemeral sandbox and return its output. " +
    "The snippet runs in a fresh scratch directory separate from the workspace, so it cannot modify the user's files. " +
    "Files the snippet writes into its working directory are reported back as artifacts. Use this for calculations, " +
    "data transforms, plotting, or scripting that should not touch the project tree.",
  category: "compute",
  readOnly: false,
  dangerous: true,
  timeoutMs: 60_000,
  parameters: {
    type: "object",
    properties: {
      code: { type: "string", description: "Source code to run." },
      language: {
        type: "string",
        description: "One of: python (default), javascript, typescript, bash.",
        enum: ["python", "py", "javascript", "js", "node", "typescript", "ts", "bash", "sh", "shell"],
      },
      timeoutMs: { type: "integer", description: "Execution timeout in ms (default 15000, max 60000)." },
      stdin: { type: "string", description: "Optional text piped to the snippet's stdin." },
    },
    required: ["code"],
  },
  async execute(args, ctx): Promise<ToolOutput> {
    const lang = LANGUAGE_ALIASES[(args.language ?? "python").toLowerCase()];
    if (!lang) {
      return {
        content: `Unsupported language "${args.language}". Use python, javascript, typescript, or bash.`,
        isError: true,
      };
    }

    const secretAccess = evaluateShellCommand(args.code, {
      sensitiveShell: ctx.sensitiveShell === true,
    });
    if (secretAccess.blocked) {
      return {
        content:
          "Code execution appears to access credential, environment, startup, or key material. " +
          "An explicit session-sensitive execution grant and human approval are required. " +
          secretAccess.reason,
        isError: true,
        metadata: {
          code: "FS_SHELL_SENSITIVE_DENIED",
          label: secretAccess.label,
        },
      };
    }

    const binary = findExecutable(INTERPRETERS[lang]);
    if (!binary) {
      return {
        content: `No interpreter available for ${lang} (looked for: ${INTERPRETERS[lang].join(", ")}). Install one and retry.`,
        isError: true,
      };
    }

    const timeout = Math.min(Math.max(args.timeoutMs ?? 15_000, 1), 60_000);
    const sandboxDir = await mkdtemp(path.join(tmpdir(), "lc4-ci-"));
    const scriptPath = path.join(sandboxDir, SCRIPT_FILENAME[lang]);
    let egressProxy: Awaited<ReturnType<typeof planShellEgress>>["proxy"];

    try {
      await writeFile(scriptPath, args.code, "utf8");
      const runCmd = buildRunCommand(lang, binary, scriptPath);

      const useSandbox =
        process.env.HARNESS_SANDBOX_COMMANDS === "1" && process.platform === "darwin";
      const egressPlan = await planShellEgress({
        policy: ctx.egressPolicy,
        enforce: process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT === "1",
        sandboxEnabled: useSandbox,
        command: args.code,
      });
      egressProxy = egressPlan.proxy;
      const cmdToRun = useSandbox
        ? buildKernelSandboxCommand(runCmd, sandboxDir, {
            network: sandboxNetworkFor(egressPlan.sandboxNetwork),
            writeRoots: [sandboxDir, "/tmp", "/private/tmp"],
          })
        : runCmd;

      const result = await new Promise<{ exit: number; combined: string; error: boolean }>(
        (resolve) => {
          const child = exec(
            cmdToRun,
            {
              cwd: sandboxDir,
              timeout,
              maxBuffer: 1024 * 1024,
              signal: ctx.signal,
              env: egressPlan.env ?? process.env,
            },
            (error, stdout, stderr) => {
              const raw = [
                stdout ? `STDOUT:\n${stdout.trimEnd()}` : "",
                stderr ? `STDERR:\n${stderr.trimEnd()}` : "",
              ]
                .filter(Boolean)
                .join("\n");
              resolve({
                exit: error?.code != null ? Number(error.code) : error ? 1 : 0,
                combined: clampOutput(raw),
                error: Boolean(error),
              });
            },
          );
          if (args.stdin != null && child.stdin) {
            child.stdin.write(args.stdin);
            child.stdin.end();
          }
        },
      );

      // Collect artifacts the snippet produced (anything other than the script itself).
      const artifacts: { name: string; bytes: number }[] = [];
      for (const entry of await readdir(sandboxDir)) {
        if (entry === SCRIPT_FILENAME[lang]) continue;
        try {
          const st = await stat(path.join(sandboxDir, entry));
          if (st.isFile()) artifacts.push({ name: entry, bytes: st.size });
        } catch {
          /* ignore */
        }
      }

      const header = `[${lang} via ${binary}] exit ${result.exit}`;
      const artifactLine = artifacts.length
        ? `\n\nArtifacts written: ${artifacts.map((a) => `${a.name} (${a.bytes}B)`).join(", ")}`
        : "";
      return {
        content: `${header}\n${result.combined || "(no output)"}${artifactLine}`,
        isError: result.error,
        metadata: {
          language: lang,
          interpreter: binary,
          exitCode: result.exit,
          artifacts,
          processEgress: egressPlan.mode,
          ...(egressPlan.warning ? { egressWarning: egressPlan.warning } : {}),
        },
      };
    } finally {
      await egressProxy?.close().catch(() => undefined);
      await rm(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
        () => {},
      );
    }
  },
};
