import { exec, execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ImageAttachment, ToolDefinition } from "./types.ts";

export interface DiagnosticReport {
  file: string;
  ok: boolean;
  checker: string;
  output: string;
}

export type HookEventName =
  | "session_start"
  | "prompt_submit"
  | "UserPromptSubmit"
  | "before_tool"
  | "after_edit"
  | "before_finish";

export interface HookAttachmentSummary {
  name?: string;
  kind?: string;
  mimeType?: string;
  savedPath?: string;
  sizeBytes?: number;
}

export interface PromptSubmitHookPayload {
  prompt?: string;
  attachments?: HookAttachmentSummary[];
}

export interface ConfiguredHook {
  event: HookEventName;
  command: string;
  /** Optional file/tool filter substring (e.g. ".ts" or "edit_file"). */
  match?: string;
}

/**
 * Automatic post-edit syntax/type diagnostics for TypeScript, JavaScript, JSON, and Python files.
 * Feeds compiler errors straight back to the agent after an edit so it fixes issues immediately.
 */
export async function runPostEditDiagnostics(
  workspaceDir: string,
  relPath: string,
): Promise<DiagnosticReport | null> {
  const abs = path.resolve(workspaceDir, relPath);
  const ext = path.extname(relPath).toLowerCase();

  if (ext === ".json") {
    try {
      JSON.parse(await readFile(abs, "utf8"));
      return { file: relPath, ok: true, checker: "json-parse", output: "Valid JSON" };
    } catch (err) {
      return {
        file: relPath,
        ok: false,
        checker: "json-parse",
        output: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs") {
    // Fast syntax & transpile check via Bun (if available) or `node --check`
    const hasBun = Boolean((globalThis as { Bun?: unknown }).Bun);
    if (hasBun) {
      try {
        const text = await readFile(abs, "utf8");
        const loader = ext === ".tsx" ? "tsx" : ext === ".ts" ? "ts" : "js";
        const transpiler = new (globalThis as unknown as {
          Bun: { Transpiler: new (o: { loader: string }) => { transformSync(c: string): string } };
        }).Bun.Transpiler({ loader });
        transpiler.transformSync(text);
        return { file: relPath, ok: true, checker: "bun-transpiler", output: "No syntax errors" };
      } catch (err) {
        return {
          file: relPath,
          ok: false,
          checker: "bun-transpiler",
          output: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (ext === ".ts" || ext === ".tsx") {
      try {
        const mod = (await import("node:module")) as {
          stripTypeScriptTypes?: (code: string) => string;
        };
        if (typeof mod.stripTypeScriptTypes === "function") {
          const text = await readFile(abs, "utf8");
          mod.stripTypeScriptTypes(text);
          return { file: relPath, ok: true, checker: "node-strip-types", output: "No syntax errors" };
        }
      } catch (err) {
        return {
          file: relPath,
          ok: false,
          checker: "node-strip-types",
          output: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return new Promise((resolve) => {
      execFile(process.execPath, ["--check", abs], { cwd: workspaceDir, timeout: 8_000 }, (err, _out, stderr) => {
        resolve({
          file: relPath,
          ok: !err,
          checker: "node --check",
          output: err ? (stderr || err.message).trim() : "No syntax errors",
        });
      });
    });
  }

  if (ext === ".py") {
    return new Promise((resolve) => {
      execFile("python3", ["-m", "py_compile", abs], { cwd: workspaceDir, timeout: 8_000 }, (err, _out, stderr) => {
        resolve({
          file: relPath,
          ok: !err,
          checker: "py_compile",
          output: err ? (stderr || err.message).trim() : "No Python syntax errors",
        });
      });
    });
  }

  return null;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".harness", "dist", ".next"]);

/**
 * Lightweight code intelligence ("go to definition" & "find all references")
 * across TypeScript, JavaScript, and Python workspaces.
 */
export async function findSymbolLocations(
  workspaceDir: string,
  symbol: string,
  mode: "definition" | "references",
): Promise<Array<{ path: string; line: number; text: string }>> {
  const root = path.resolve(workspaceDir);
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defRe = new RegExp(
    `\\b(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function|class|interface|type|const|let|var|def)\\s+${escaped}\\b`,
  );
  const refRe = new RegExp(`\\b${escaped}\\b`);
  const hits: Array<{ path: string; line: number; text: string }> = [];

  async function walk(dir: string): Promise<void> {
    if (hits.length >= 60) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (hits.length >= 60) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(ts|tsx|js|jsx|mjs|py|go|rs)$/i.test(entry.name)) {
        const content = await readFile(full, "utf8").catch(() => "");
        const rel = path.relative(root, full).replaceAll("\\", "/");
        const lines = content.split("\n");
        for (let i = 0; i < lines.length && hits.length < 60; i++) {
          const line = lines[i]!;
          if (mode === "definition" ? defRe.test(line) : refRe.test(line)) {
            hits.push({ path: rel, line: i + 1, text: line.trim().slice(0, 140) });
          }
        }
      }
    }
  }

  await walk(root);
  return hits;
}

export const codeIntelTool: ToolDefinition<{
  action: "definition" | "references";
  symbol: string;
}> = {
  name: "code_intel",
  description:
    "Code intelligence: jump to a symbol's definition or find all references across the workspace.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["definition", "references"] },
      symbol: { type: "string", description: "Exact function, class, interface, or variable name." },
    },
    required: ["action", "symbol"],
  },
  async execute(args, ctx) {
    const hits = await findSymbolLocations(ctx.workspaceDir, args.symbol, args.action);
    if (hits.length === 0) {
      return { content: `No ${args.action} found for symbol "${args.symbol}".` };
    }
    return {
      content: hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join("\n"),
      metadata: { count: hits.length },
    };
  },
};

function execHookCommand(
  workspaceDir: string,
  command: string,
  extraEnv: Record<string, string>,
  timeoutMs = 20_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd: workspaceDir,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, ...extraEnv },
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as NodeJS.ErrnoException).code === "number"
            ? Number((err as NodeJS.ErrnoException).code)
            : err
              ? 1
              : 0;
        resolve({ exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

/**
 * Executes configured lifecycle hooks (`session_start`, `prompt_submit` / `UserPromptSubmit`,
 * `before_tool`, `after_edit`, `before_finish`) defined in `harness.config.json`.
 * For `prompt_submit` / `UserPromptSubmit`, passes attached image/file metadata via
 * `HARNESS_HOOK_ATTACHMENTS` and `HARNESS_HOOK_PAYLOAD` (matching Claude Code v2.1.348).
 */
export async function runConfiguredHooks(
  workspaceDir: string,
  hooks: ConfiguredHook[] | undefined,
  event: HookEventName,
  matchTarget = "",
  payload?: PromptSubmitHookPayload & { rawAttachments?: ImageAttachment[] },
): Promise<Array<{ command: string; exitCode: number; output: string }>> {
  const results: Array<{ command: string; exitCode: number; output: string }> = [];
  const isPromptSubmit = event === "prompt_submit" || event === "UserPromptSubmit";
  const attachments: HookAttachmentSummary[] =
    payload?.attachments ??
    (payload?.rawAttachments ?? []).map((a) => ({
      name: a.name,
      kind: a.kind ?? "image",
      mimeType: a.mimeType,
      savedPath: a.savedPath,
      sizeBytes: a.sizeBytes,
    }));

  const extraEnv: Record<string, string> = {
    HARNESS_HOOK_EVENT: event,
    HARNESS_HOOK_TARGET: matchTarget,
  };
  if (isPromptSubmit || attachments.length > 0) {
    extraEnv.HARNESS_HOOK_ATTACHMENTS = JSON.stringify(attachments);
    extraEnv.HARNESS_HOOK_PAYLOAD = JSON.stringify({
      event,
      prompt: payload?.prompt ?? matchTarget,
      attachments,
    });
  }

  for (const h of hooks ?? []) {
    const matchesEvent =
      h.event === event ||
      (isPromptSubmit && (h.event === "prompt_submit" || h.event === "UserPromptSubmit"));
    if (!matchesEvent) continue;
    if (h.match && !matchTarget.includes(h.match)) continue;
    const res = await execHookCommand(workspaceDir, h.command, extraEnv, 20_000);
    results.push({
      command: h.command,
      exitCode: res.exitCode,
      output: [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n"),
    });
  }
  return results;
}
