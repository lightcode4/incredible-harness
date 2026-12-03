import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Caveman-inspired communication styles ("why use many token when few token do trick")
 * with Auto-Clarity guardrails: strips filler/pleasantries while keeping technical accuracy
 * and automatically switching to full clear prose for security warnings or destructive actions.
 */
export const CAVEMAN_RESPONSE_STYLES: Record<string, { label: string; instruction: string }> = {
  caveman: {
    label: "Caveman (terse)",
    instruction: [
      "Use Caveman terse technical style (~60% fewer output tokens): drop pleasantries, filler, hedging, and redundant transitions.",
      "Lead directly with the answer, diff, or action. Keep every file path, identifier, command, error message, and code block 100% exact and intact.",
      "Auto-Clarity rule: immediately switch to full clear unambiguous sentences for security warnings, destructive/irreversible operations, or when asking the user for confirmation.",
    ].join(" "),
  },
  ultracave: {
    label: "UltraCave (max)",
    instruction: [
      "Use UltraCave maximum token compression: telegraphic fragments, arrows (`->`), pipes (`|`), status symbols (`OK`/`ERR`), zero filler prose.",
      "Preserve exact file paths, symbol names, numbers, commands, and code blocks verbatim.",
      "Auto-Clarity rule: immediately switch to full clear unambiguous prose for security risks, destructive/irreversible actions, or confirmation prompts.",
    ].join(" "),
  },
};

export type ToolCompressionMode = "off" | "auto" | "aggressive";

export interface CompressToolOutputOptions {
  toolName: string;
  callId: string;
  content: string;
  workspaceDir?: string;
  isError?: boolean;
  mode?: ToolCompressionMode;
  /** Target soft cap for compressed output (default: 18_000 in auto, 8_000 in aggressive). */
  maxChars?: number;
}

export interface CompressToolOutputResult {
  text: string;
  compressed: boolean;
  originalChars: number;
  finalChars: number;
  savedChars: number;
  savedTokensEst: number;
  logPath?: string;
}

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const FILE_READ_TOOLS = new Set([
  "read_file",
  "read_pdf",
  "read_document",
  "read_notebook",
  "pack_repo",
  "pack_remote_repo",
]);

const IMPORTANT_LINE_RE =
  /(error|fail(?:ed|ure)?|exception|traceback|panic|warn(?:ing)?|assert|fatal|enoent|eaddrinuse|syntaxerror|typeerror|referenceerror|exit code|exited with|passed|failed|skipped|tests?:|\b[0-9]+\s+(?:passed|failed)|^\s*at\s+.+:\d+:\d+)/i;

const NOISY_PASS_LINE_RE =
  /^\s*(?:\[PASS\]|✓|✔|PASS\b|ok\s+\d+|downloading|extracting|resolving deltas|counting objects|compressing objects|writing objects|receiving objects)/i;

function sanitizeCallId(id: string): string {
  return (id || `call_${Date.now()}`).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64);
}

/**
 * Strips ANSI escapes and collapses runs of repeated lines while keeping
 * error/summary/stack lines intact.
 */
function collapseVerboseLines(raw: string, aggressive: boolean): string {
  const clean = raw.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  if (lines.length <= 28) return clean;

  // 1. Deduplicate consecutive identical lines
  const deduped: string[] = [];
  let prev = "";
  let repeatCount = 0;
  const flushRepeat = () => {
    if (repeatCount > 1) {
      deduped.push(`  ... [repeated ${repeatCount}x]`);
    }
    repeatCount = 0;
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && trimmed === prev) {
      repeatCount++;
    } else {
      flushRepeat();
      deduped.push(line);
      prev = trimmed;
    }
  }
  flushRepeat();

  // 2. Collapse long stretches of noisy passing/progress lines (keep first 3 + last 2 + all errors/summaries)
  const out: string[] = [];
  let passRun: string[] = [];
  const flushPassRun = () => {
    const keepHead = aggressive ? 2 : 4;
    const keepTail = aggressive ? 1 : 2;
    if (passRun.length > keepHead + keepTail + 2) {
      out.push(...passRun.slice(0, keepHead));
      out.push(`  ... [${passRun.length - keepHead - keepTail} passing/progress lines collapsed]`);
      out.push(...passRun.slice(-keepTail));
    } else {
      out.push(...passRun);
    }
    passRun = [];
  };

  for (const line of deduped) {
    if (NOISY_PASS_LINE_RE.test(line) && !/(fail|error|warn)/i.test(line)) {
      passRun.push(line);
    } else {
      flushPassRun();
      out.push(line);
    }
  }
  flushPassRun();

  // 3. In aggressive mode on very long outputs (>120 lines), keep head, tail, and all important/error lines
  if (aggressive && out.length > 120) {
    const headCount = 24;
    const tailCount = 32;
    const middleImportant: string[] = [];
    let skippedMid = 0;
    for (let i = headCount; i < out.length - tailCount; i++) {
      const l = out[i] ?? "";
      if (IMPORTANT_LINE_RE.test(l)) {
        if (skippedMid > 0) {
          middleImportant.push(`  ... [${skippedMid} non-critical lines omitted]`);
          skippedMid = 0;
        }
        middleImportant.push(l);
      } else {
        skippedMid++;
      }
    }
    if (skippedMid > 0) {
      middleImportant.push(`  ... [${skippedMid} non-critical lines omitted]`);
    }
    return [...out.slice(0, headCount), ...middleImportant, ...out.slice(-tailCount)].join("\n");
  }

  return out.join("\n");
}

/**
 * Caveman recoverable tool-output compressor:
 * Shrinks noisy shell/test/build/grep outputs before they enter LLM context while saving
 * the full unmodified output to `.harness/tool-outputs/<callId>.log` so the agent can always
 * recover any omitted detail via `read_file`.
 */
export async function compressToolOutput(
  opts: CompressToolOutputOptions,
): Promise<CompressToolOutputResult> {
  const raw = opts.content ?? "";
  const originalChars = raw.length;
  const mode: ToolCompressionMode = opts.mode ?? "auto";

  if (mode === "off" || originalChars === 0) {
    return {
      text: raw,
      compressed: false,
      originalChars,
      finalChars: originalChars,
      savedChars: 0,
      savedTokensEst: 0,
    };
  }

  const aggressive = mode === "aggressive";
  const isFileRead = FILE_READ_TOOLS.has(opts.toolName);
  const softCap = opts.maxChars ?? (isFileRead ? 60_000 : aggressive ? 8_000 : 18_000);

  let candidate = raw;
  // Only apply structural line/pass collapsing on command/search/log tools (never corrupt file reads!)
  if (!isFileRead && originalChars > (aggressive ? 1_200 : 3_000)) {
    candidate = collapseVerboseLines(raw, aggressive);
  }

  // Apply smart head + tail clipping if still above softCap
  if (candidate.length > softCap) {
    const headLen = Math.floor(softCap * 0.55);
    const tailLen = Math.floor(softCap * 0.4);
    const omitted = candidate.length - headLen - tailLen;
    candidate = `${candidate.slice(0, headLen)}\n... [${omitted} chars omitted from middle of ${opts.toolName} output] ...\n${candidate.slice(-tailLen)}`;
  }

  const savedChars = originalChars - candidate.length;
  const meaningfullyCompressed = savedChars >= 350 && savedChars / Math.max(1, originalChars) >= 0.12;

  if (!meaningfullyCompressed && candidate.length <= softCap) {
    return {
      text: raw,
      compressed: false,
      originalChars,
      finalChars: originalChars,
      savedChars: 0,
      savedTokensEst: 0,
    };
  }

  // Persist full raw output on disk so nothing is ever truly lost (recoverable compression)
  let relLogPath: string | undefined;
  if (opts.workspaceDir) {
    try {
      const logDir = path.join(path.resolve(opts.workspaceDir), ".harness", "tool-outputs");
      await mkdir(logDir, { recursive: true });
      const fileName = `${sanitizeCallId(opts.callId)}.log`;
      const absLog = path.join(logDir, fileName);
      await writeFile(absLog, raw, "utf8");
      relLogPath = `.harness/tool-outputs/${fileName}`;
    } catch {
      // Non-fatal if workspace is read-only
    }
  }

  const pct = Math.round((savedChars / Math.max(1, originalChars)) * 100);
  const footer = relLogPath
    ? `\n[caveman: compressed ${originalChars.toLocaleString()} -> ${candidate.length.toLocaleString()} chars (-${pct}%) · full output saved to ${relLogPath} — use read_file to inspect]`
    : `\n[caveman: compressed ${originalChars.toLocaleString()} -> ${candidate.length.toLocaleString()} chars (-${pct}%)]`;

  const finalText = candidate + footer;
  const netSaved = Math.max(0, originalChars - finalText.length);
  return {
    text: finalText,
    compressed: true,
    originalChars,
    finalChars: finalText.length,
    savedChars: netSaved,
    savedTokensEst: Math.round(netSaved / 4),
    logPath: relLogPath,
  };
}
