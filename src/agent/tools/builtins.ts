import { exec } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeUnifiedDiff } from "../checkpoint.ts";
import { runPostEditDiagnostics } from "../diagnostics.ts";
import { isUnattended, UnattendedGuardrailStore } from "../unattended-guardrail.ts";
import {
  classifySensitivePath,
  evaluateShellCommand,
  isPathWithin,
  resolveToolPath,
  type FilesystemAccessMode,
} from "../filesystem-policy.ts";
import { planShellEgress, type ShellEgressPlan } from "../process-egress.ts";
import { runLogFor } from "../run-log.ts";
import {
  buildImageReadResult,
  extractOfficeDocument,
  inspectArchiveBuffer,
  inspectAudioVideoFile,
  isArchivePath,
  isAudioVideoPath,
  isImagePath,
  isOfficeDocumentPath,
} from "./documents.ts";
import { extractPdfPages } from "./pdf.ts";
import { createComputerControlTool, createComputerScreenshotTool } from "./computer-use.ts";
import { codeInterpreterTool } from "./code-interpreter.ts";
import { runTestsTool } from "./tests.ts";
import { createSecurityTools } from "./security.ts";
import type { ImageAttachment, ToolDefinition } from "../types.ts";

/**
 * Resolves a path relative to workspaceDir (or an absolute path inside an explicitly
 * connected folder in `allowedDirs`) and blocks path-traversal escapes.
 */
export function resolveSafePath(
  workspaceDir: string,
  targetPath: string,
  allowedDirs?: string[],
): string {
  const root = path.resolve(workspaceDir);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(root, targetPath);
  const roots = [root, ...(allowedDirs ?? []).map((d) => path.resolve(d))];
  if (!roots.some((allowed) => isPathWithin(allowed, resolved))) {
    throw new Error(
      `Path "${targetPath}" escapes workspace root "${root}"${allowedDirs?.length ? " and connected folders" : ""}`,
    );
  }
  if (classifySensitivePath(resolved) === "hard-deny") {
    throw new Error(`Access to a sensitive credential or startup path is denied: ${targetPath}`);
  }
  return resolved;
}

async function resolveContextPath(
  ctx: ToolContextLike,
  targetPath: string,
  mode: Extract<FilesystemAccessMode, "read" | "write"> | "delete",
): Promise<string> {
  const resolved = await resolveToolPath({
    workspaceDir: ctx.workspaceDir,
    targetPath,
    allowedDirs: ctx.allowedDirs,
    mode,
    sensitiveFiles: ctx.sensitiveFiles,
  });
  return resolved.absPath;
}

type ToolContextLike = {
  workspaceDir: string;
  allowedDirs?: string[];
  sensitiveFiles?: boolean;
};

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
    const abs = await resolveContextPath(ctx, args.path, "read");
    if (args.path.toLowerCase().endsWith(".pdf")) {
      const buf = await readFile(abs);
      const parsed = await extractPdfPages(buf);
      const att: ImageAttachment | undefined =
        buf.byteLength <= 10 * 1024 * 1024
          ? {
              kind: "pdf",
              mimeType: "application/pdf",
              dataBase64: parsed.base64,
              textContent: parsed.text.slice(0, 16_000),
              name: args.path,
            }
          : undefined;
      return {
        content: `PDF "${args.path}" (${parsed.pageCount} page(s)):\n\n${parsed.text.slice(0, 16_000)}`,
        metadata: { pageCount: parsed.pageCount, attachment: att },
      };
    }
    if (isOfficeDocumentPath(args.path)) {
      const buf = await readFile(abs);
      const docText = extractOfficeDocument(args.path, buf);
      return {
        content: `Document "${args.path}":\n\n${docText.slice(0, 20_000)}`,
        metadata: { chars: docText.length },
      };
    }
    if (isImagePath(args.path)) {
      const buf = await readFile(abs);
      return buildImageReadResult(args.path, buf);
    }
    if (isArchivePath(args.path)) {
      const buf = await readFile(abs);
      const out = inspectArchiveBuffer(args.path, buf);
      return { content: out.summary, metadata: { entryCount: out.entryCount, entries: out.entries.slice(0, 100) } };
    }
    if (isAudioVideoPath(args.path)) {
      const buf = await readFile(abs);
      const out = await inspectAudioVideoFile(args.path, abs, buf);
      return { content: out.summary, metadata: out.metadata };
    }
    const text = await readFile(abs, "utf8");
    const lines = text.split("\n");
    const MAX_READ_LINES = 600;
    const MAX_READ_CHARS = 48_000;
    const start = Math.max(1, args.startLine ?? 1);
    const requestedEnd = Math.min(lines.length, args.endLine ?? lines.length);
    const cappedEnd = Math.min(requestedEnd, start + MAX_READ_LINES - 1);
    const formatted: string[] = [];
    let charBudget = 0;
    let actualEnd = start - 1;
    let truncated = cappedEnd < requestedEnd;
    for (let idx = start - 1; idx < cappedEnd; idx++) {
      const lineStr = `${idx + 1}: ${lines[idx] ?? ""}`;
      if (charBudget + lineStr.length + 1 > MAX_READ_CHARS && formatted.length > 0) {
        truncated = true;
        break;
      }
      formatted.push(lineStr);
      charBudget += lineStr.length + 1;
      actualEnd = idx + 1;
    }
    let slice = formatted.join("\n");
    if (truncated) {
      slice += `\n\n... [truncated: showing lines ${start}-${actualEnd} of ${lines.length} total lines (${Math.round(text.length / 1024)} KB). Call read_file with startLine=${actualEnd + 1} to read more.]`;
    }
    return { content: slice, metadata: { totalLines: lines.length, start, end: actualEnd, truncated } };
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
    const abs = await resolveContextPath(ctx, args.path, "write");
    let before = "";
    try {
      before = await readFile(abs, "utf8");
    } catch {
      // New file
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, args.content, "utf8");
    const diff = computeUnifiedDiff(args.path, before, args.content);
    const diag = await runPostEditDiagnostics(ctx.workspaceDir, args.path);
    const diagNote = diag && !diag.ok ? `\n\n[Post-Edit Diagnostic Error (${diag.checker})]:\n${diag.output}` : "";
    return {
      content: `Wrote ${args.content.length} bytes to ${args.path}\n${diff}${diagNote}`,
      metadata: { diff, before, after: args.content, diagnostic: diag ?? undefined },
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
    const abs = await resolveContextPath(ctx, args.path, "write");
    const content = await readFile(abs, "utf8");
    const override = (args as Record<string, unknown>).__overrideContent;
    let updated: string;
    let occurrences = 1;
    if (typeof override === "string") {
      updated = override;
    } else {
      if (!content.includes(args.target)) {
        return { content: `Target text not found in ${args.path}`, isError: true };
      }
      occurrences = content.split(args.target).length - 1;
      updated = content.replaceAll(args.target, args.replacement);
    }
    await writeFile(abs, updated, "utf8");
    const diff = computeUnifiedDiff(args.path, content, updated);
    const diag = await runPostEditDiagnostics(ctx.workspaceDir, args.path);
    const diagNote = diag && !diag.ok ? `\n\n[Post-Edit Diagnostic Error (${diag.checker})]:\n${diag.output}` : "";
    return {
      content: `Replaced ${occurrences} occurrence(s) in ${args.path}\n${diff}${diagNote}`,
      metadata: { diff, before: content, after: updated, diagnostic: diag ?? undefined },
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
    const abs = await resolveContextPath(ctx, args.path, "write");
    const before = await readFile(abs, "utf8");
    const override = (args as Record<string, unknown>).__overrideContent;
    let current = before;

    if (typeof override === "string") {
      current = override;
    } else {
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
    }

    await writeFile(abs, current, "utf8");
    const diff = computeUnifiedDiff(args.path, before, current);
    const diag = await runPostEditDiagnostics(ctx.workspaceDir, args.path);
    const diagNote = diag && !diag.ok ? `\n\n[Post-Edit Diagnostic Error (${diag.checker})]:\n${diag.output}` : "";
    return {
      content: `Applied ${args.edits.length} edit(s) to ${args.path}\n${diff}${diagNote}`,
      metadata: { diff, before, after: current, diagnostic: diag ?? undefined },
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

export interface DiffHunkInfo {
  index: number;
  header: string;
  lines: string[];
}

/** Splits a unified diff into selectable hunks for piece-by-piece approval. */
export function parseDiffHunks(unifiedDiff: string): DiffHunkInfo[] {
  const lines = unifiedDiff.split("\n");
  const hunks: DiffHunkInfo[] = [];
  let current: DiffHunkInfo | null = null;
  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      if (current) hunks.push(current);
      current = { index: hunks.length, header: line, lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

/**
 * Reconstructs file content by applying only the user-selected hunk indices from `before -> after`.
 */
export function applySelectedDiffHunks(
  before: string,
  unifiedDiff: string,
  selectedIndices: number[],
): string {
  const hunks = parseDiffHunks(unifiedDiff);
  if (hunks.length === 0) return before;
  const chosen = new Set(selectedIndices);
  const origLines = before.split("\n");
  const out: string[] = [];
  let cursor = 0; // 0-based index into origLines

  for (const hunk of hunks) {
    const m = hunk.header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!m) continue;
    const oldStart = Math.max(0, Number(m[1]) - 1);
    while (cursor < oldStart && cursor < origLines.length) {
      out.push(origLines[cursor++]!);
    }
    const applyThis = chosen.has(hunk.index);
    for (const hl of hunk.lines) {
      if (hl.startsWith(" ")) {
        out.push(origLines[cursor] ?? hl.slice(1));
        cursor++;
      } else if (hl.startsWith("-")) {
        if (!applyThis) out.push(origLines[cursor] ?? hl.slice(1));
        cursor++;
      } else if (hl.startsWith("+")) {
        if (applyThis) out.push(hl.slice(1));
      }
    }
  }
  while (cursor < origLines.length) {
    out.push(origLines[cursor++]!);
  }
  return out.join("\n");
}

/**
 * Reverts a single hunk from an already-applied unified diff on current disk content.
 * Uses the hunk's new-side lines as anchor with a fuzzy +/-60-line window (falling back
 * to a full-file scan) so reverting hunk #2 still works cleanly after hunk #1 was reverted.
 */
export function revertDiffHunk(
  currentContent: string,
  unifiedDiff: string,
  hunkIndex: number,
): { ok: boolean; content: string; error?: string } {
  const hunks = parseDiffHunks(unifiedDiff);
  const hunk = hunks.find((h) => h.index === hunkIndex);
  if (!hunk) {
    return { ok: false, content: currentContent, error: `Hunk #${hunkIndex} not found in diff.` };
  }
  const m = hunk.header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!m) {
    return { ok: false, content: currentContent, error: `Invalid hunk header: ${hunk.header}` };
  }
  const newStart = Math.max(0, Number(m[3]) - 1);
  const afterLines: string[] = [];
  const beforeLines: string[] = [];
  for (const hl of hunk.lines) {
    if (hl.startsWith(" ")) {
      afterLines.push(hl.slice(1));
      beforeLines.push(hl.slice(1));
    } else if (hl.startsWith("+")) {
      afterLines.push(hl.slice(1));
    } else if (hl.startsWith("-")) {
      beforeLines.push(hl.slice(1));
    }
  }

  const fileLines = currentContent.split("\n");
  if (afterLines.length === 0) {
    const insertAt = Math.max(0, Math.min(fileLines.length, newStart));
    const next = [...fileLines.slice(0, insertAt), ...beforeLines, ...fileLines.slice(insertAt)];
    return { ok: true, content: next.join("\n") };
  }

  const matchesAt = (start: number): boolean => {
    if (start < 0 || start + afterLines.length > fileLines.length) return false;
    for (let i = 0; i < afterLines.length; i++) {
      if (fileLines[start + i] !== afterLines[i]) return false;
    }
    return true;
  };

  let matchIdx = -1;
  const maxOffset = Math.min(60, fileLines.length);
  for (let delta = 0; delta <= maxOffset; delta++) {
    if (matchesAt(newStart + delta)) { matchIdx = newStart + delta; break; }
    if (delta > 0 && matchesAt(newStart - delta)) { matchIdx = newStart - delta; break; }
  }
  if (matchIdx === -1) {
    for (let i = 0; i <= fileLines.length - afterLines.length; i++) {
      if (matchesAt(i)) { matchIdx = i; break; }
    }
  }
  if (matchIdx === -1) {
    return {
      ok: false,
      content: currentContent,
      error: "Hunk no longer matches file on disk (already reverted or modified).",
    };
  }

  const next = [
    ...fileLines.slice(0, matchIdx),
    ...beforeLines,
    ...fileLines.slice(matchIdx + afterLines.length),
  ];
  return { ok: true, content: next.join("\n") };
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
    const root = await resolveContextPath(ctx, args.dir ?? ".", "read");
    const maxDepth = args.maxDepth ?? 4;
    const results: string[] = [];

    async function walk(current: string, depth: number): Promise<void> {
      if (depth > maxDepth || results.length >= 300) return;
      const entries = await readdir(current, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        const sensitiveClass = classifySensitivePath(full);
        if (
          sensitiveClass === "hard-deny" ||
          (sensitiveClass === "restricted" && !ctx.sensitiveFiles)
        ) {
          continue;
        }
        const rel = path.relative(ctx.workspaceDir, full).replaceAll("\\", "/");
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
    const root = await resolveContextPath(ctx, args.dir ?? ".", "read");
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
          try {
            await resolveToolPath({
              workspaceDir: ctx.workspaceDir,
              targetPath: full,
              allowedDirs: ctx.allowedDirs,
              mode: "read",
              sensitiveFiles: ctx.sensitiveFiles,
            });
          } catch {
            continue;
          }
          const info = await stat(full);
          if (info.size > 512_000) continue; // skip large / binary files
          const content = await readFile(full, "utf8");
          if (content.includes("\0")) continue;
          const rel = path.relative(ctx.workspaceDir, full).replaceAll("\\", "/");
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
  async execute(args, ctx) {
    // Unattended-turn guardrail: on cron/webhook/automation turns, refuse
    // irreversible/outward actions (push to main, force-push, merge, release,
    // destructive GitHub writes, rm -rf) unless the switch is off or the kind
    // is allowlisted. Attended turns skip this entirely (zero disk cost).
    if (isUnattended(ctx.trigger)) {
      const verdict = await new UnattendedGuardrailStore(ctx.workspaceDir).evaluate({
        trigger: ctx.trigger,
        action: args.command,
      });
      if (!verdict.allowed) {
        return { content: verdict.reason, isError: true };
      }
    }
    const shellPolicy = evaluateShellCommand(args.command, {
      sensitiveShell: ctx.sensitiveShell,
    });
    if (shellPolicy.blocked) {
      return {
        content: shellPolicy.reason ?? "Shell access to a sensitive path was blocked.",
        isError: true,
        metadata: {
          code: "FS_SHELL_SENSITIVE_DENIED",
          sensitiveKind: shellPolicy.label,
          retryable: false,
          hint: "Request an explicit per-chat shell-sensitive grant if this access is authorized.",
        },
      };
    }

    const timeout = Math.min(args.timeoutMs ?? 15_000, 60_000);
    const useSandbox = process.env.HARNESS_SANDBOX_COMMANDS === "1";
    const egressPlan = await planShellEgress({
      policy: ctx.egressPolicy,
      enforce: process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT === "1",
      sandboxEnabled: useSandbox,
      command: args.command,
    });
    let cmdToRun = args.command;
    if (useSandbox) {
      try {
        cmdToRun = buildKernelSandboxCommand(args.command, ctx.workspaceDir, {
          network: sandboxNetworkFor(egressPlan.sandboxNetwork),
        });
      } catch (error) {
        await egressPlan.proxy?.close().catch(() => undefined);
        return { content: error instanceof Error ? error.message : String(error), isError: true };
      }
    }
    const startedAt = Date.now();
    try {
      const result = await new Promise<{
        content: string;
        isError: boolean;
        metadata?: Record<string, unknown>;
      }>((resolve) => {
        exec(
          cmdToRun,
          {
            cwd: ctx.workspaceDir,
            timeout,
            maxBuffer: 1024 * 1024,
            signal: ctx.signal,
            env: egressPlan.env ?? process.env,
          },
          (error, stdout, stderr) => {
            const rawCombined = [
              stdout ? `STDOUT:\n${stdout.trimEnd()}` : "",
              stderr ? `STDERR:\n${stderr.trimEnd()}` : "",
            ]
              .filter(Boolean)
              .join("\n");
            const MAX_SHELL_CHARS = 32_000;
            const combined =
              rawCombined.length > MAX_SHELL_CHARS
                ? `${rawCombined.slice(0, 12_000)}\n\n... [omitted ${rawCombined.length - MAX_SHELL_CHARS} middle chars of shell output] ...\n\n${rawCombined.slice(-18_000)}`
                : rawCombined;

            if (error) {
              resolve({
                content: `Exit code ${error.code ?? 1}\n${combined || error.message}`,
                isError: true,
                metadata: {
                  processEgress: egressPlan.mode,
                  // Structured exit status: a caller that needs the code should
                  // not have to parse it back out of "Exit code 1\n..." text.
                  exitCode: typeof error.code === "number" ? error.code : 1,
                  durationMs: Date.now() - startedAt,
                  timedOut: error.killed === true,
                  ...(egressPlan.warning ? { egressWarning: egressPlan.warning } : {}),
                },
              });
            } else {
              resolve({
                content: combined || "(no output)",
                isError: false,
                metadata: {
                  processEgress: egressPlan.mode,
                  exitCode: 0,
                  durationMs: Date.now() - startedAt,
                  timedOut: false,
                  ...(egressPlan.warning ? { egressWarning: egressPlan.warning } : {}),
                },
              });
            }
          },
        );
      });
      // FR-H05: the step and its exit status go into the log with the version
      // already on the line, so a pasted log answers "which build" without asking.
      const exitCode = typeof result.metadata?.exitCode === "number" ? result.metadata.exitCode : null;
      runLogFor(ctx.workspaceDir).append(
        result.isError ? "WARN" : "INFO",
        "tool.shell",
        {
          tool: "shell",
          exitCode,
          durationMs: typeof result.metadata?.durationMs === "number" ? result.metadata.durationMs : null,
          timedOut: result.metadata?.timedOut === true,
          cwd: ctx.workspaceDir,
          command: args.command,
        },
      );
      return result;
    } finally {
      await egressPlan.proxy?.close().catch(() => undefined);
    }
  },
};

export const listDirTool: ToolDefinition<{ path?: string; dir?: string; maxDepth?: number }> = {
  name: "list_dir",
  description: "Browse the directory tree inside the working folder.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Subdirectory relative to workspace (default '.')." },
      dir: { type: "string", description: "Alias for path (default '.')." },
      maxDepth: { type: "integer", description: "Maximum recursion depth (default 4)." },
    },
  },
  execute(args, ctx) {
    return listFilesTool.execute({ dir: args.path ?? args.dir ?? ".", maxDepth: args.maxDepth }, ctx);
  },
};

export type KernelSandboxNetwork =
  | { kind: "block" }
  | { kind: "allow" }
  | { kind: "loopback-proxy"; port: number }
  | {
      kind: "namespace-proxy";
      port: number;
      token: string;
      policyEncoded: string;
    }
  | {
      kind: "namespace-relay";
      port: number;
      token: string;
      upstreamPath: string;
      socketDir: string;
    };

export interface KernelSandboxOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  network?: KernelSandboxNetwork;
  /** Write roots for tools with their own ephemeral scratch directory. */
  writeRoots?: string[];
  /** Hide the contents of the whole home directory (except `workspaceDir`), not just credential folders. */
  hideHome?: boolean;
  /** Give the command its own process list (Linux). */
  isolateProcesses?: boolean;
  bwrapPath?: string;
  fileExists?: (path: string) => boolean;
  runtime?: { execPath: string; entry: string };
}

/** The OS sandbox was requested but this machine has no engine for it. */
export class SandboxUnavailableError extends Error {
  constructor(platform: string) {
    super(
      platform === "linux"
        ? "The command sandbox is on, but Bubblewrap (bwrap) is not installed, so the command was not run. Install bubblewrap or turn the sandbox off in Settings."
        : `The command sandbox is on, but it is not supported on ${platform}, so the command was not run. Turn the sandbox off in Settings to run commands without it.`,
    );
    this.name = "SandboxUnavailableError";
  }
}

const MAC_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const LINUX_BWRAP = "/usr/bin/bwrap";

/** Which sandbox engine this machine has, without running anything. */
export function detectKernelSandboxEngine(
  platform: NodeJS.Platform = process.platform,
  fileExists: (path: string) => boolean = existsSync,
): "seatbelt" | "bwrap" | "none" {
  if (platform === "darwin" && fileExists(MAC_SANDBOX_EXEC)) return "seatbelt";
  if (platform === "linux" && fileExists(LINUX_BWRAP)) return "bwrap";
  return "none";
}

/** Network rule for sandboxed shell tools: an egress plan wins, then the workspace setting. */
export function sandboxNetworkFor(planned: KernelSandboxNetwork | undefined): KernelSandboxNetwork | undefined {
  return planned ?? (process.env.HARNESS_SANDBOX_NETWORK === "1" ? { kind: "allow" } : undefined);
}

/**
 * Build the argv of an OS kernel-level sandboxed process:
 * - macOS: Seatbelt (`sandbox-exec`) denying network, credential dirs (~/.ssh, ~/.aws, ~/.gnupg, ~/.kube),
 *   and writes outside workspaceDir + /tmp.
 * - Linux: Bubblewrap (`bwrap`), with `--unshare-net`, read-only root, writable workspace,
 *   and tmpfs masking over credential directories.
 *
 * Throws {@link SandboxUnavailableError} when there is no engine: a command the user
 * asked to confine must never quietly run unconfined.
 */
/**
 * The path the kernel will actually see.
 *
 * On macOS `/var` is a symlink to `/private/var`, so a workspace under
 * `os.tmpdir()` is handed to Seatbelt as `/var/folders/...` while the kernel
 * compares it against `/private/var/folders/...`: every write is denied and the
 * sandbox looks broken. Canonicalize first, keep the lexical form as a second
 * allowed root so a caller that still uses it is not surprised.
 */
function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function buildKernelSandboxArgv(
  argv: string[],
  workspaceDir: string,
  options: KernelSandboxOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  if (platform === "darwin") {
    const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const sensitiveSubpaths = [".ssh", ".aws", ".gnupg", ".kube"]
      .map((d) => `(subpath "${esc(path.posix.join(homeDir, d))}")`)
      .join(" ");
    const sensitiveLiterals = [".netrc", ".git-credentials"]
      .map((f) => `(literal "${esc(path.posix.join(homeDir, f))}")`)
      .join(" ");
    const networkRules = options.network?.kind === "allow" ? [] : ["(deny network*)"];
    if (options.network?.kind === "loopback-proxy") {
      // Seatbelt only accepts "localhost" or "*" here; an IP makes it reject the whole profile.
      networkRules.push(`(allow network* (remote tcp "localhost:${options.network.port}"))`);
    }
    const writeRoots = (options.writeRoots ?? [workspaceDir, "/tmp", "/private/tmp"]).flatMap((root) => {
      const canonical = canonicalPath(root);
      return canonical === root ? [root] : [root, canonical];
    });
    const writePaths = [...new Set(writeRoots)]
      .map((writeRoot) => `(subpath "${esc(writeRoot)}")`)
      .join(" ");
    // Later rules win in Seatbelt, so the credential denial stays last among the read rules.
    const homeRules = options.hideHome
      ? [
          `(deny file-read-data (subpath "${esc(homeDir)}"))`,
          `(allow file-read-data (subpath "${esc(workspaceDir)}"))`,
        ]
      : [];
    const sandboxProfile = [
      "(version 1)",
      "(allow default)",
      ...networkRules,
      ...homeRules,
      `(deny file-read* ${sensitiveSubpaths} ${sensitiveLiterals})`,
      "(deny file-write*)",
      `(allow file-write* ${writePaths} (literal "/dev/null"))`,
    ].join("");
    return [MAC_SANDBOX_EXEC, "-p", sandboxProfile, ...argv];
  }
  const bwrapPath = options.bwrapPath ?? LINUX_BWRAP;
  const fileExists = options.fileExists ?? existsSync;
  if (platform === "linux" && fileExists(bwrapPath)) {
    // Same reasoning as the Seatbelt branch: bind the path the kernel resolves,
    // otherwise a workspace under /var/... mounts nothing and cwd fails.
    const ws = canonicalPath(workspaceDir);
    const args = [bwrapPath, "--die-with-parent"];
    if (options.network?.kind !== "allow") args.push("--unshare-net");
    if (options.isolateProcesses) args.push("--unshare-pid");
    args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
    if (options.hideHome) args.push("--tmpfs", homeDir);
    args.push("--bind", ws, ws);
    if (!options.hideHome) {
      for (const secretDir of [".ssh", ".aws", ".gnupg", ".kube"]) {
        const full = path.join(homeDir, secretDir);
        if (fileExists(full)) {
          args.push("--tmpfs", full);
        }
      }
    }

    const namespaceProxy = options.network?.kind === "namespace-proxy" ? options.network : undefined;
    const relayProxy = options.network?.kind === "namespace-relay" ? options.network : undefined;
    if (namespaceProxy) {
      const runtimeExec = options.runtime?.execPath ?? process.execPath;
      const runtimeEntry = options.runtime?.entry ?? process.argv[1];
      if (!runtimeEntry) {
        throw new Error("Linux namespace egress requires the LightCode runtime entrypoint.");
      }
      args.push(
        ...runtimeBind(options.runtime, homeDir),
        "--setenv", "LC4_EGRESS_PORT", String(namespaceProxy.port),
        "--setenv", "LC4_EGRESS_TOKEN", namespaceProxy.token,
        "--setenv", "LC4_EGRESS_POLICY_B64", namespaceProxy.policyEncoded,
        "--chdir", ws,
        runtimeExec,
        runtimeEntry,
        "__egress-exec",
        "--",
        ...argv,
      );
    } else if (relayProxy) {
      // The proxy listens outside the sandbox; this process only runs a relay
      // from its own loopback to the socket. Re-bind the socket directory after
      // `--tmpfs /tmp`, because the socket normally lives under /tmp and would
      // otherwise be hidden by that tmpfs.
      const runtimeExec = options.runtime?.execPath ?? process.execPath;
      const runtimeEntry = options.runtime?.entry ?? process.argv[1];
      if (!runtimeEntry) {
        throw new Error("Linux namespace egress requires the LightCode runtime entrypoint.");
      }
      args.push(
        "--ro-bind", relayProxy.socketDir, relayProxy.socketDir,
        // The runtime entry has to stay reachable: it is commonly installed under
        // $HOME (masked by --tmpfs when hideHome is on) or under /tmp (masked by
        // its own tmpfs). Re-binding its directory after those masks is what lets
        // the in-sandbox launcher start at all.
        ...runtimeBind(options.runtime, homeDir),
        "--setenv", "LC4_EGRESS_PORT", String(relayProxy.port),
        "--setenv", "LC4_EGRESS_TOKEN", relayProxy.token,
        "--setenv", "LC4_EGRESS_UPSTREAM_SOCKET", relayProxy.upstreamPath,
        "--chdir", ws,
        runtimeExec,
        runtimeEntry,
        "__egress-exec",
        "--",
        ...argv,
      );
    } else {
      args.push("--chdir", ws, ...argv);
    }
    return args;
  }
  throw new SandboxUnavailableError(platform);
}

/**
 * Re-bind the LightCode package after the home and /tmp masks.
 *
 * Both masks exist to hide the host's data, and both can hide the runtime itself:
 * an install under $HOME or a checkout under /tmp becomes invisible, so
 * `__egress-exec` cannot start and every sandboxed command fails for a reason that
 * looks like a broken sandbox. Binding the package root (nearest ancestor with a
 * `package.json`) also restores `node_modules`, which the launcher needs to boot.
 *
 * When that root *is* the masked home directory there is nothing narrower to bind,
 * so this returns nothing rather than silently un-masking the whole home.
 */
function runtimeBind(
  runtime: { execPath: string; entry: string } | undefined,
  homeDir: string,
): string[] {
  if (!runtime?.entry) return [];
  let dir = path.dirname(runtime.entry);
  let root = "";
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, "package.json"))) {
      root = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!root) root = path.dirname(runtime.entry);
  if (!root || root === "/" || root === homeDir) return [];
  return ["--ro-bind", root, root];
}

/** Quote one word for /bin/sh so that nothing inside it is expanded. */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * {@link buildKernelSandboxArgv} as a single shell command line. Every word is
 * single-quoted: with double quotes, `$(...)` in the command would be expanded by
 * the outer shell, i.e. run before the sandbox exists.
 */
export function buildKernelSandboxCommand(
  command: string,
  workspaceDir: string,
  options: KernelSandboxOptions = {},
): string {
  return buildKernelSandboxArgv(["/bin/sh", "-c", command], workspaceDir, options).map(shellQuote).join(" ");
}

export const runShellTool: ToolDefinition<{ command: string; timeoutMs?: number }> = {
  name: "run_shell",
  description: "Run a shell command inside the working folder (build, tests, git, grep, anything) and return stdout/stderr.",
  readOnly: false,
  dangerous: true,
  timeoutMs: 60_000,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute in the working folder." },
      timeoutMs: { type: "integer", description: "Command timeout in ms (default 15000, max 60000)." },
    },
    required: ["command"],
  },
  execute(args, ctx) {
    return shellTool.execute(args, ctx);
  },
};

export const deleteFileTool: ToolDefinition<{ path: string; permanent?: boolean }> = {
  name: "delete_file",
  description:
    "Safely delete a file inside the workspace. By default (permanent=false), moves the file into `_to_delete/` so nothing is lost. Only permanently removes the file when permanent=true and approved.",
  readOnly: false,
  dangerous: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative workspace path to delete." },
      permanent: {
        type: "boolean",
        description: "If true (requires approval), permanently remove instead of moving to `_to_delete/`.",
      },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = await resolveContextPath(ctx, args.path, "delete");
    const root = path.resolve(ctx.workspaceDir);
    if (abs === root) {
      return { content: "Refusing to delete workspace root directory.", isError: true };
    }
    const rel = path.relative(root, abs).replaceAll("\\", "/");
    if (args.permanent) {
      await rm(abs, { recursive: true, force: false });
      return {
        content: `Permanently deleted "${rel}".`,
        metadata: { path: rel, mode: "permanent" },
      };
    }
    const trashRel = path.join("_to_delete", `${Date.now()}_${rel}`);
    const trashAbs = resolveSafePath(ctx.workspaceDir, trashRel);
    await mkdir(path.dirname(trashAbs), { recursive: true });
    await rename(abs, trashAbs);
    const trashRelDisplay = trashRel.replaceAll("\\", "/");
    return {
      content: `Safe-deleted "${rel}" -> moved to "${trashRelDisplay}" (reversible).`,
      metadata: { path: rel, movedTo: trashRelDisplay, mode: "trash" },
    };
  },
};

export function createBuiltinTools(): ToolDefinition[] {
  return [
    readFileTool as ToolDefinition,
    writeFileTool as ToolDefinition,
    editFileTool as ToolDefinition,
    deleteFileTool as ToolDefinition,
    listDirTool as ToolDefinition,
    runShellTool as ToolDefinition,
    multiEditFileTool as ToolDefinition,
    listFilesTool as ToolDefinition,
    grepTool as ToolDefinition,
    shellTool as ToolDefinition,
    codeInterpreterTool as ToolDefinition,
    // The Python scanner, reached through the same scope/approval bridge as the
    // dashboard and CLI — the agent has no side channel into the engine.
    ...createSecurityTools(),
    // Screen reach: look first, then act. Separate tools so a read-only capture
    // is never blocked by the same policy as a click.
    createComputerScreenshotTool() as ToolDefinition,
    createComputerControlTool() as unknown as ToolDefinition,
    // Structured test verdicts. The shell tool could always run a test suite;
    // this one also knows which command the project declares and what the
    // output means, so failures come back as counts and failing lines instead
    // of a 3000-line log the model has to re-read.
    runTestsTool as ToolDefinition,
  ];
}
