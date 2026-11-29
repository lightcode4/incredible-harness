import { AgentHarness } from "../agent/harness.ts";
import { PermissionPresets } from "../agent/permissions.ts";
import { PromptToolCallingAdapter } from "../agent/providers/local.ts";
import type { LLMProvider } from "../agent/types.ts";
import { EvalRunner, type EvalRunnerOptions } from "./runner.ts";
import type { EvalCase, SuiteReport } from "./types.ts";

export interface BenchmarkTarget {
  id: string;
  label: string;
  model?: string;
  promptToolCalling?: boolean;
  createProvider: (ctx: {
    workspaceDir: string;
    evalCase: EvalCase;
    trial: number;
  }) => Promise<LLMProvider> | LLMProvider;
  cleanup?: () => Promise<void> | void;
}

export interface BenchmarkTargetResult {
  id: string;
  label: string;
  model: string;
  report: SuiteReport;
}

export interface BenchmarkMatrixReport {
  name: string;
  timestamp: string;
  caseIds: string[];
  targets: BenchmarkTargetResult[];
}

export class BenchmarkRunner {
  async run(
    name: string,
    cases: EvalCase[],
    targets: BenchmarkTarget[],
    options: EvalRunnerOptions & { maxTurns?: number } = {},
  ): Promise<BenchmarkMatrixReport> {
    const evalRunner = new EvalRunner();
    const results: BenchmarkTargetResult[] = [];

    for (const target of targets) {
      let resolvedModel = target.model ?? target.id;
      try {
        const suiteReport = await evalRunner.run(
          {
            name: `${name} (${target.label})`,
            cases,
            createAgent: async ({ workspaceDir, evalCase, trial }) => {
              const rawProvider = await target.createProvider({ workspaceDir, evalCase, trial });
              const provider = target.promptToolCalling
                ? new PromptToolCallingAdapter(rawProvider)
                : rawProvider;
              resolvedModel = target.model ?? provider.defaultModel;
              return new AgentHarness({
                provider,
                model: target.model,
                workspaceDir,
                permissions: PermissionPresets.allowAll(),
                maxTurns: options.maxTurns ?? 8,
              });
            },
          },
          options,
        );

        results.push({
          id: target.id,
          label: target.label,
          model: resolvedModel,
          report: suiteReport,
        });
      } finally {
        await target.cleanup?.();
      }
    }

    // Rank highest meanScore, then passRate, then lowest duration
    results.sort(
      (a, b) =>
        b.report.meanScore - a.report.meanScore ||
        b.report.passRate - a.report.passRate ||
        a.report.totalDurationMs - b.report.totalDurationMs,
    );

    return {
      name,
      timestamp: new Date().toISOString(),
      caseIds: cases.map((c) => c.id),
      targets: results,
    };
  }
}

export function formatBenchmarkMatrix(matrix: BenchmarkMatrixReport): string {
  const lines: string[] = [];
  lines.push(`\n=== Benchmark Matrix: ${matrix.name} ===`);
  lines.push("Model Ranking:");
  lines.push(
    "  " +
      "Model".padEnd(28) +
      "Pass".padEnd(13) +
      "Score".padEnd(9) +
      "Tokens".padEnd(10) +
      "Time",
  );
  lines.push("  " + "-".repeat(69));

  for (const t of matrix.targets) {
    const passStr = `${t.report.passedCases}/${t.report.totalCases} (${Math.round(t.report.passRate * 100)}%)`;
    const scoreStr = `${(t.report.meanScore * 100).toFixed(1)}%`;
    lines.push(
      "  " +
        t.label.slice(0, 26).padEnd(28) +
        passStr.padEnd(13) +
        scoreStr.padEnd(9) +
        String(t.report.totalTokens).padEnd(10) +
        `${t.report.totalDurationMs}ms`,
    );
  }

  lines.push("\nPer-Case Breakdown:");
  const header =
    "  " +
    "Case".padEnd(24) +
    matrix.targets.map((t) => t.id.slice(0, 14).padEnd(16)).join("");
  lines.push(header);
  lines.push("  " + "-".repeat(24 + matrix.targets.length * 16));

  for (const caseId of matrix.caseIds) {
    const cols = matrix.targets.map((t) => {
      const c = t.report.cases.find((x) => x.id === caseId);
      if (!c) return "-".padEnd(16);
      const cell = `${c.passed ? "PASS" : "FAIL"} ${Math.round(c.meanScore * 100)}%`;
      return cell.padEnd(16);
    });
    lines.push("  " + caseId.slice(0, 22).padEnd(24) + cols.join(""));
  }

  return lines.join("\n");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Generate a standalone dark-mode HTML comparison report for a BenchmarkMatrixReport. */
export function generateBenchmarkHtml(matrix: BenchmarkMatrixReport): string {
  const rows = matrix.targets
    .map((t) => {
      const scorePct = (t.report.meanScore * 100).toFixed(1);
      const passPct = (t.report.passRate * 100).toFixed(0);
      return `<tr>
        <td><strong>${escapeHtml(t.label)}</strong><div class="sub">${escapeHtml(t.model)}</div></td>
        <td>${t.report.passedCases}/${t.report.totalCases} (${passPct}%)</td>
        <td><div class="bar"><span style="width:${scorePct}%"></span></div> ${scorePct}%</td>
        <td>${t.report.totalTokens}</td>
        <td>${t.report.totalDurationMs}ms</td>
      </tr>`;
    })
    .join("\n");

  const caseRows = matrix.caseIds
    .map((cid) => {
      const cells = matrix.targets
        .map((t) => {
          const c = t.report.cases.find((x) => x.id === cid);
          if (!c) return "<td>-</td>";
          const cls = c.passed ? "pass" : "fail";
          return `<td class="${cls}">${c.passed ? "PASS" : "FAIL"} (${Math.round(c.meanScore * 100)}%)</td>`;
        })
        .join("");
      return `<tr><td><code>${escapeHtml(cid)}</code></td>${cells}</tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>my-harness Benchmark — ${escapeHtml(matrix.name)}</title>
<style>
  body { background:#0f172a; color:#e2e8f0; font-family:ui-sans-serif,system-ui,sans-serif; padding:32px; max-width:1040px; margin:auto; }
  h1,h2 { color:#f8fafc; }
  .meta { color:#94a3b8; font-size:13px; margin-bottom:24px; }
  table { width:100%; border-collapse:collapse; margin-bottom:28px; background:#1e293b; border-radius:10px; overflow:hidden; }
  th,td { padding:12px 14px; text-align:left; border-bottom:1px solid #334155; font-size:14px; }
  th { background:#0b1220; color:#94a3b8; font-weight:600; }
  .sub { color:#94a3b8; font-size:12px; }
  .bar { display:inline-block; width:100px; height:8px; background:#334155; border-radius:99px; overflow:hidden; vertical-align:middle; margin-right:8px; }
  .bar span { display:block; height:100%; background:linear-gradient(90deg,#38bdf8,#34d399); }
  .pass { color:#34d399; font-weight:600; }
  .fail { color:#f87171; font-weight:600; }
</style>
</head>
<body>
  <h1>Benchmark Matrix: ${escapeHtml(matrix.name)}</h1>
  <div class="meta">Generated ${escapeHtml(matrix.timestamp)}</div>
  <h2>Model Ranking</h2>
  <table>
    <thead><tr><th>Model</th><th>Pass Rate</th><th>Mean Score</th><th>Tokens</th><th>Total Time</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <h2>Per-Case Results</h2>
  <table>
    <thead><tr><th>Case</th>${matrix.targets.map((t) => `<th>${escapeHtml(t.label)}</th>`).join("")}</tr></thead>
    <tbody>${caseRows}</tbody>
  </table>
</body>
</html>`;
}
