import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { evaluateShellCommand } from "../filesystem-policy.ts";
import { resolveContextPath } from "./policy.ts";
import type { ToolDefinition, ToolOutput } from "../types.ts";

export interface NotebookCell {
  cell_type: "code" | "markdown" | "raw";
  metadata: Record<string, unknown>;
  source: string[];
  execution_count?: number | null;
  outputs?: Array<Record<string, unknown>>;
}

export interface JupyterNotebook {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
}

function sourceToString(src: string[] | string): string {
  return Array.isArray(src) ? src.join("") : String(src ?? "");
}

function stringToSourceLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  return lines.map((l, idx) => (idx < lines.length - 1 ? `${l}\n` : l));
}

export const notebookReadTool: ToolDefinition<{ path: string }> = {
  name: "notebook_read",
  description: "Read a Jupyter notebook (.ipynb) cell-by-cell with cell indices, types, source, and outputs.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Relative path to the .ipynb file." } },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = (await resolveContextPath(ctx, args.path)).absPath;
    const nb = JSON.parse(await readFile(abs, "utf8")) as JupyterNotebook;
    const formatted = (nb.cells ?? [])
      .map((cell, idx) => {
        const src = sourceToString(cell.source);
        const outs = (cell.outputs ?? [])
          .map((o) => {
            if (Array.isArray(o.text)) return o.text.join("");
            if (typeof o.text === "string") return o.text;
            const data = o.data as Record<string, string[] | string> | undefined;
            if (data?.["text/plain"]) return sourceToString(data["text/plain"]);
            if (o.ename) return `${String(o.ename)}: ${String(o.evalue ?? "")}`;
            return "";
          })
          .filter(Boolean)
          .join("\n");
        return `### Cell ${idx} [${cell.cell_type}]\n${src}${outs ? `\n--- Output ---\n${outs}` : ""}`;
      })
      .join("\n\n");
    return { content: formatted || "(empty notebook)" };
  },
};

export const notebookEditTool: ToolDefinition<{
  path: string;
  action: "replace" | "insert" | "delete";
  cellIndex: number;
  cellType?: "code" | "markdown";
  source?: string;
}> = {
  name: "notebook_edit",
  description: "Replace, insert, or delete a cell in a Jupyter notebook (.ipynb) cleanly.",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to the .ipynb file." },
      action: { type: "string", enum: ["replace", "insert", "delete"] },
      cellIndex: { type: "integer", description: "0-based cell index." },
      cellType: { type: "string", enum: ["code", "markdown"], description: "Cell type for insert/replace." },
      source: { type: "string", description: "New cell source text." },
    },
    required: ["path", "action", "cellIndex"],
  },
  async execute(args, ctx) {
    const abs = (await resolveContextPath(ctx, args.path)).absPath;
    const nb = JSON.parse(await readFile(abs, "utf8")) as JupyterNotebook;
    nb.cells = nb.cells ?? [];

    if (args.action === "delete") {
      if (args.cellIndex < 0 || args.cellIndex >= nb.cells.length) {
        return { content: `Cell index ${args.cellIndex} out of range.`, isError: true };
      }
      nb.cells.splice(args.cellIndex, 1);
    } else if (args.action === "insert") {
      const cell: NotebookCell = {
        cell_type: args.cellType ?? "code",
        metadata: {},
        source: stringToSourceLines(args.source ?? ""),
        ...(args.cellType === "markdown" ? {} : { execution_count: null, outputs: [] }),
      };
      const idx = Math.max(0, Math.min(nb.cells.length, args.cellIndex));
      nb.cells.splice(idx, 0, cell);
    } else {
      const target = nb.cells[args.cellIndex];
      if (!target) {
        return { content: `Cell index ${args.cellIndex} out of range.`, isError: true };
      }
      if (args.cellType) target.cell_type = args.cellType;
      target.source = stringToSourceLines(args.source ?? "");
    }

    await writeFile(abs, JSON.stringify(nb, null, 2) + "\n", "utf8");
    return { content: `Updated ${args.path} (${args.action} at cell ${args.cellIndex}, total ${nb.cells.length} cells).` };
  },
};

export const notebookRunTool: ToolDefinition<{
  path: string;
  cellIndex?: number;
}> = {
  name: "notebook_run",
  description:
    "Execute code cell(s) in a Jupyter notebook (.ipynb) using python3 (or bun/node for JS/TS notebooks) and save outputs back to the notebook.",
  readOnly: false,
  dangerous: true,
  timeoutMs: 30_000,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to the .ipynb file." },
      cellIndex: { type: "integer", description: "Optional 0-based cell index (omit to run all code cells in sequence)." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = (await resolveContextPath(ctx, args.path)).absPath;
    const nb = JSON.parse(await readFile(abs, "utf8")) as JupyterNotebook;
    const lang = String(
      (nb.metadata?.kernelspec as { language?: string } | undefined)?.language ?? "python",
    ).toLowerCase();

    const indices =
      args.cellIndex !== undefined
        ? [args.cellIndex]
        : (nb.cells ?? [])
            .map((c, i) => (c.cell_type === "code" ? i : -1))
            .filter((i) => i >= 0);

    const codeToRun = indices
      .map((idx) => sourceToString(nb.cells?.[idx]?.source ?? []))
      .join("\n");
    const secretScan = evaluateShellCommand(codeToRun, {
      sensitiveShell: ctx.sensitiveShell === true,
    });
    if (secretScan.blocked) {
      return {
        content:
          "Notebook execution appears to access credential, environment, startup, or key material. " +
          "An explicit session-sensitive execution grant and human approval are required. " +
          secretScan.reason,
        isError: true,
        metadata: {
          code: "FS_SHELL_SENSITIVE_DENIED",
          label: secretScan.label,
          retryable: false,
        },
      } satisfies ToolOutput;
    }

    const summaries: string[] = [];
    let execCount = 0;

    for (const idx of indices) {
      const cell = nb.cells[idx];
      if (!cell || cell.cell_type !== "code") continue;
      const code = sourceToString(cell.source);
      const isJs = lang.includes("javascript") || lang.includes("typescript");
      const bin = isJs ? process.execPath : "python3";
      const flag = isJs ? "-e" : "-c";

      const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
        execFile(bin, [flag, code], { cwd: ctx.workspaceDir, timeout: 15_000 }, (err, stdout, stderr) => {
          resolve({
            exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
          });
        });
      });

      execCount++;
      cell.execution_count = execCount;
      cell.outputs = [];
      if (result.stdout) {
        cell.outputs.push({
          output_type: "stream",
          name: "stdout",
          text: stringToSourceLines(result.stdout),
        });
      }
      if (result.stderr) {
        cell.outputs.push({
          output_type: "stream",
          name: "stderr",
          text: stringToSourceLines(result.stderr),
        });
      }
      summaries.push(
        `Cell ${idx} (exit ${result.exitCode}): ${(result.stdout || result.stderr || "(no output)").trim().slice(0, 240)}`,
      );
    }

    await writeFile(abs, JSON.stringify(nb, null, 2) + "\n", "utf8");
    return { content: summaries.join("\n") || "No code cells executed." };
  },
};

export function createNotebookTools(): ToolDefinition[] {
  return [
    notebookReadTool as ToolDefinition,
    notebookEditTool as ToolDefinition,
    notebookRunTool as ToolDefinition,
  ];
}
