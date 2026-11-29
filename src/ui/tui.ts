import type { FileDiffEntry } from "../agent/checkpoint.ts";

const useColor = (): boolean => !process.env.NO_COLOR && Boolean(process.stdout.isTTY);

const wrap =
  (code: string) =>
  (text: string): string =>
    useColor() ? `\x1b[${code}m${text}\x1b[0m` : text;

export const ansi = {
  bold: wrap("1"),
  dim: wrap("2"),
  cyan: wrap("36"),
  green: wrap("32"),
  yellow: wrap("33"),
  red: wrap("31"),
  magenta: wrap("35"),
  blue: wrap("34"),
  gray: wrap("90"),
};

/** Render a sleek top banner for interactive chat mode. */
export function renderBanner(info: {
  provider: string;
  model: string;
  sessionId: string;
  workspaceDir: string;
  resumedMessages?: number;
  configPath?: string;
}): string {
  const title = ansi.bold(ansi.cyan("my-harness")) + ansi.dim(" — Agent · Local Models · Eval · Test");
  const lines = [
    "",
    ansi.gray("┌" + "─".repeat(74) + "┐"),
    `  ${title}`,
    `  ${ansi.dim("provider:")} ${ansi.green(info.provider)}  ${ansi.dim("model:")} ${ansi.yellow(info.model)}  ${ansi.dim("session:")} ${info.sessionId}`,
    `  ${ansi.dim("workspace:")} ${info.workspaceDir}`,
  ];
  if (info.resumedMessages) {
    lines.push(`  ${ansi.dim("resumed:")} ${info.resumedMessages} prior message(s)`);
  }
  if (info.configPath) {
    lines.push(`  ${ansi.dim("config:")} ${info.configPath}`);
  }
  lines.push(
    `  ${ansi.dim("commands:")} /help /models /model <id> /tools /diff /undo /checkpoints /sessions /stats /compact /clear /exit`,
  );
  lines.push(ansi.gray("└" + "─".repeat(74) + "┘"));
  return lines.join("\n");
}

/** Format a compact status bar printed after each agent turn. */
export function renderStatusBar(stats: {
  turns: number;
  toolCalls: number;
  tokens: number;
  durationMs: number;
  model: string;
}): string {
  return ansi.dim(
    `  [model=${stats.model} | turns=${stats.turns} | tools=${stats.toolCalls} | tokens=${stats.tokens} | ${stats.durationMs}ms]`,
  );
}

/** Colorize a unified diff string for terminal output. */
export function formatColoredDiff(diffs: FileDiffEntry[]): string {
  if (diffs.length === 0) return ansi.dim("  (no workspace changes since last checkpoint)");
  const blocks: string[] = [];
  for (const entry of diffs) {
    const badge =
      entry.status === "added"
        ? ansi.green("[ADDED]")
        : entry.status === "deleted"
          ? ansi.red("[DELETED]")
          : ansi.yellow("[MODIFIED]");
    blocks.push(`\n  ${badge} ${ansi.bold(entry.path)}`);
    for (const line of entry.diff.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) {
        blocks.push(`  ${ansi.dim(line)}`);
      } else if (line.startsWith("@@")) {
        blocks.push(`  ${ansi.cyan(line)}`);
      } else if (line.startsWith("+")) {
        blocks.push(`  ${ansi.green(line)}`);
      } else if (line.startsWith("-")) {
        blocks.push(`  ${ansi.red(line)}`);
      } else {
        blocks.push(`  ${ansi.dim(line)}`);
      }
    }
  }
  return blocks.join("\n");
}
