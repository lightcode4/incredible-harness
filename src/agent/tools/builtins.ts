import { exec } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeUnifiedDiff } from "../checkpoint.ts";
import type { ToolDefinition } from "../types.ts";

/**
 * Resolves a path relative to workspaceDir and blocks path-traversal escapes.
 */
export function resolveSafePath(workspaceDir: string, targetPath: string): string {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, targetPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}"`);
  }
  return resolved;
}

export const readFileTool: ToolDefinition<{
  path: string;
  startLine?: number;
  endLine?: number;
}> = {
  name: "read_file",
  description: "Read a UTF-8 text file inside the workspace, with optional 1-based line range.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to the file." },
      startLine: { type: "integer", description: "1-based start line (inclusive)." },
      endLine: { type: "integer", description: "1-based end line (inclusive)." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    const text = await readFile(abs, "utf8");
    const lines = text.split("\n");
    const start = Math.max(1, args.startLine ?? 1);
    const end = Math.min(lines.length, args.endLine ?? lines.length);
    const slice = lines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}: ${line}`)
      .join("\n");
    return { content: slice, metadata: { totalLines: lines.length, start, end } };
  },
};

export const writeFileTool: ToolDefinition<{ path: string; content: string }> = {
  name: "write_file",
  description: "Create or overwrite a file inside the workspace (creates parent directories).",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to write." },
      content: { type: "string", description: "Full file contents." },
    },
    required: ["path", "content"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    let before = "";
    try {
      before = await readFile(abs, "utf8");
    } catch {
      // New file
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, args.content, "utf8");
    const diff = computeUnifiedDiff(args.path, before, args.content);
    return {
      content: `Wrote ${args.content.length} bytes to ${args.path}\n${diff}`,
      metadata: { diff, before, after: args.content },
    };
  },
};

export const editFileTool: ToolDefinition<{
  path: string;
  target: string;
  replacement: string;
}> = {
  name: "edit_file",
  description: "Replace an exact substring in an existing workspace file and return a unified diff.",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to edit." },
      target: { type: "string", description: "Exact existing text to replace." },
      replacement: { type: "string", description: "Replacement text." },
    },
    required: ["path", "target", "replacement"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    const content = await readFile(abs, "utf8");
    if (!content.includes(args.target)) {
      return { content: `Target text not found in ${args.path}`, isError: true };
    }
    const occurrences = content.split(args.target).length - 1;
    const updated = content.replaceAll(args.target, args.replacement);
    await writeFile(abs, updated, "utf8");
    const diff = computeUnifiedDiff(args.path, content, updated);
    return {
      content: `Replaced ${occurrences} occurrence(s) in ${args.path}\n${diff}`,
      metadata: { diff, before: content, after: updated },
    };
  },
};

export const multiEditFileTool: ToolDefinition<{
  path: string;
  edits: Array<{ target: string; replacement: string }>;
}> = {
  name: "multi_edit",
  description:
    "Apply multiple ordered exact text replacements to a single file atomically in one step and return a unified diff.",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to edit." },
      edits: {
        type: "array",
        description: "Ordered list of exact target/replacement pairs.",
        items: {
          type: "object",
          properties: {
            target: { type: "string", description: "Exact existing text." },
            replacement: { type: "string", description: "Replacement text." },
          },
          required: ["target", "replacement"],
        },
      },
    },
    required: ["path", "edits"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    const before = await readFile(abs, "utf8");
    let current = before;

    for (let i = 0; i < args.edits.length; i++) {
      const edit = args.edits[i]!;
      if (!current.includes(edit.target)) {
        return {
          content: `multi_edit aborted (no changes written): edit #${i + 1} target not found in ${args.path}`,
          isError: true,
        };
      }
      current = current.replace(edit.target, edit.replacement);
    }

    await writeFile(abs, current, "utf8");
    const diff = computeUnifiedDiff(args.path, before, current);
    return {
      content: `Applied ${args.edits.length} edit(s) to ${args.path}\n${diff}`,
      metadata: { diff, before, after: current },
    };
  },
};

/**
 * Generates a Before/After unified diff preview for a pending write/edit/multi_edit call
 * BEFORE executing it (used in interactive Allow / Always Allow / Deny approval prompts).
 */
export async function previewToolEditDiff(
  workspaceDir: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ path: string; diff: string; before: string; after: string } | null> {
  if (toolName !== "edit_file" && toolName !== "write_file" && toolName !== "multi_edit") {
    return null;
  }
  const relPath = typeof args.path === "string" ? args.path : "";
  if (!relPath) return null;
  try {
    const abs = resolveSafePath(workspaceDir, relPath);
    let before = "";
    try {
      before = await readFile(abs, "utf8");
    } catch {
      before = "";
    }
    let after = before;
    if (toolName === "write_file") {
      after = String(args.content ?? "");
    } else if (toolName === "edit_file") {
      after = before.replaceAll(String(args.target ?? ""), String(args.replacement ?? ""));
    } else if (toolName === "multi_edit" && Array.isArray(args.edits)) {
      for (const e of args.edits as Array<{ target?: string; replacement?: string }>) {
        if (typeof e.target === "string") {
          after = after.replace(e.target, String(e.replacement ?? ""));
        }
      }
    }
    return { path: relPath, before, after, diff: computeUnifiedDiff(relPath, before, after) };
  } catch {
    return null;
  }
}

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", ".harness"]);

export const listFilesTool: ToolDefinition<{ dir?: string; maxDepth?: number }> = {
  name: "list_files",
  description: "List files and directories inside the workspace.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      dir: { type: "string", description: "Subdirectory relative to workspace (default '.')." },
      maxDepth: { type: "integer", description: "Maximum recursion depth (default 4)." },
    },
  },
  async execute(args, ctx) {
    const root = resolveSafePath(ctx.workspaceDir, args.dir ?? ".");
    const maxDepth = args.maxDepth ?? 4;
    const results: string[] = [];

    async function walk(current: string, depth: number): Promise<void> {
      if (depth > maxDepth || results.length >= 300) return;
      const entries = await readdir(current, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        const rel = path.relative(ctx.workspaceDir, full);
        if (entry.isDirectory()) {
          results.push(`${rel}/`);
          await walk(full, depth + 1);
        } else {
          results.push(rel);
        }
      }
    }

    await walk(root, 0);
    return { content: results.length > 0 ? results.join("\n") : "(empty directory)" };
  },
};

export const grepTool: ToolDefinition<{
  pattern: string;
  dir?: string;
  maxResults?: number;
}> = {
  name: "grep",
  description: "Search for a regex or literal pattern across workspace text files.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "JavaScript regex pattern to search for." },
      dir: { type: "string", description: "Subdirectory relative to workspace (default '.')." },
      maxResults: { type: "integer", description: "Maximum matching lines (default 50)." },
    },
    required: ["pattern"],
  },
  async execute(args, ctx) {
    const root = resolveSafePath(ctx.workspaceDir, args.dir ?? ".");
    const regex = new RegExp(args.pattern);
    const maxResults = args.maxResults ?? 50;
    const matches: string[] = [];

    async function walk(current: string): Promise<void> {
      if (matches.length >= maxResults) return;
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= maxResults) return;
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          const info = await stat(full);
          if (info.size > 512_000) continue; // skip large / binary files
          const content = await readFile(full, "utf8");
          if (content.includes("\0")) continue;
          const rel = path.relative(ctx.workspaceDir, full);
          const lines = content.split("\n");
          for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
            const line = lines[i]!;
            if (regex.test(line)) {
              matches.push(`${rel}:${i + 1}: ${line.trim()}`);
            }
          }
        }
      }
    }

    await walk(root);
    return { content: matches.length > 0 ? matches.join("\n") : "No matches found." };
  },
};

export const shellTool: ToolDefinition<{ command: string; timeoutMs?: number }> = {
  name: "shell",
  description: "Run a shell command inside the workspace directory and return stdout/stderr.",
  readOnly: false,
  dangerous: true,
  timeoutMs: 60_000,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute." },
      timeoutMs: { type: "integer", description: "Command timeout in ms (default 15000)." },
    },
    required: ["command"],
  },
  execute(args, ctx) {
    const timeout = Math.min(args.timeoutMs ?? 15_000, 60_000);
    return new Promise((resolve) => {
      exec(
        args.command,
        {
          cwd: ctx.workspaceDir,
          timeout,
          maxBuffer: 1024 * 1024,
          signal: ctx.signal,
        },
        (error, stdout, stderr) => {
          const combined = [
            stdout ? `STDOUT:\n${stdout.trimEnd()}` : "",
            stderr ? `STDERR:\n${stderr.trimEnd()}` : "",
          ]
            .filter(Boolean)
            .join("\n");

          if (error) {
            resolve({
              content: `Exit code ${error.code ?? 1}\n${combined || error.message}`,
              isError: true,
            });
          } else {
            resolve({
              content: combined || "(no output)",
              isError: false,
            });
          }
        },
      );
    });
  },
};

export function createBuiltinTools(): ToolDefinition[] {
  return [
    readFileTool as ToolDefinition,
    writeFileTool as ToolDefinition,
    editFileTool as ToolDefinition,
    multiEditFileTool as ToolDefinition,
    listFilesTool as ToolDefinition,
    grepTool as ToolDefinition,
    shellTool as ToolDefinition,
  ];
}
