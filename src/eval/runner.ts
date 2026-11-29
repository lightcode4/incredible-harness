import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  BaselineDiff,
  CaseReport,
  EvalCase,
  EvalSuite,
  GradeResult,
  SuiteReport,
  TrialReport,
} from "./types.ts";

export interface EvalRunnerOptions {
  /** Number of trials per case for pass@k reliability metrics (default: 1). */
  trials?: number;
  /** Number of cases to execute concurrently (default: 4). */
  concurrency?: number;
  /** Filter cases by tag. */
  tags?: string[];
  /** Callback fired as each case finishes. */
  onCaseComplete?: (report: CaseReport) => void;
}

export class EvalRunner {
  async run(suite: EvalSuite, options: EvalRunnerOptions = {}): Promise<SuiteReport> {
    const startedAt = Date.now();
    const trials = Math.max(1, options.trials ?? 1);
    const concurrency = Math.max(1, options.concurrency ?? 4);

    const cases = options.tags?.length
      ? suite.cases.filter((c) => c.tags?.some((t) => options.tags!.includes(t)))
      : suite.cases;

    const results: CaseReport[] = new Array(cases.length);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < cases.length) {
        const idx = cursor++;
        const evalCase = cases[idx]!;
        const report = await this.runCase(suite, evalCase, trials);
        results[idx] = report;
        options.onCaseComplete?.(report);
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, cases.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const passedCases = results.filter((r) => r.passed).length;
    const meanScore =
      results.length > 0
        ? results.reduce((sum, r) => sum + r.meanScore, 0) / results.length
        : 0;
    const totalTokens = results.reduce((sum, r) => sum + r.totalTokens, 0);

    return {
      suite: suite.name,
      timestamp: new Date().toISOString(),
      trialsPerCase: trials,
      totalCases: results.length,
      passedCases,
      passRate: results.length > 0 ? passedCases / results.length : 0,
      meanScore,
      totalTokens,
      totalDurationMs: Date.now() - startedAt,
      cases: results,
    };
  }

  private async runCase(
    suite: EvalSuite,
    evalCase: EvalCase,
    trials: number,
  ): Promise<CaseReport> {
    const trialReports: TrialReport[] = [];

    for (let t = 1; t <= trials; t++) {
      const workspaceDir = await mkdtemp(path.join(os.tmpdir(), `harness-eval-${evalCase.id}-`));
      try {
        // Seed isolated workspace files
        if (evalCase.setupFiles) {
          for (const [relPath, content] of Object.entries(evalCase.setupFiles)) {
            const full = path.join(workspaceDir, relPath);
            await mkdir(path.dirname(full), { recursive: true });
            await writeFile(full, content, "utf8");
          }
        }

        const agent = await suite.createAgent({ workspaceDir, evalCase, trial: t });
        const controller = new AbortController();
        const timeout = evalCase.timeoutMs
          ? setTimeout(() => controller.abort(), evalCase.timeoutMs)
          : undefined;

        const runResult = await agent.run(evalCase.prompt, { signal: controller.signal });
        if (timeout) clearTimeout(timeout);

        const grades: GradeResult[] = [];
        let weightedScore = 0;
        let totalWeight = 0;

        for (const grader of evalCase.graders) {
          const weight = grader.weight ?? 1;
          const grade = await grader.grade({
            evalCase,
            result: runResult,
            workspaceDir,
          });
          grades.push(grade);
          weightedScore += grade.score * weight;
          totalWeight += weight;
        }

        const score = totalWeight > 0 ? weightedScore / totalWeight : 1;
        const passed = grades.every((g) => g.passed);

        trialReports.push({
          trial: t,
          passed,
          score,
          grades,
          output: runResult.output,
          turns: runResult.turns,
          toolCallCount: runResult.toolRecords.length,
          usage: runResult.usage,
          durationMs: runResult.durationMs,
          stopReason: runResult.stopReason,
          error: runResult.error,
        });
      } finally {
        await rm(workspaceDir, { recursive: true, force: true });
      }
    }

    const passedTrials = trialReports.filter((r) => r.passed).length;
    const passRate = passedTrials / trialReports.length;
    const meanScore =
      trialReports.reduce((sum, r) => sum + r.score, 0) / trialReports.length;
    const avgDurationMs =
      trialReports.reduce((sum, r) => sum + r.durationMs, 0) / trialReports.length;
    const totalTokens = trialReports.reduce((sum, r) => sum + r.usage.totalTokens, 0);

    return {
      id: evalCase.id,
      description: evalCase.description,
      tags: evalCase.tags ?? [],
      passed: passRate === 1,
      passRate,
      passAtK: passedTrials > 0,
      meanScore,
      avgDurationMs,
      totalTokens,
      trials: trialReports,
    };
  }
}

/** Save a suite report JSON to disk as a baseline for future regression checks. */
export async function saveBaseline(filePath: string, report: SuiteReport): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(report, null, 2), "utf8");
}

/** Load a previously saved baseline report. */
export async function loadBaseline(filePath: string): Promise<SuiteReport> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as SuiteReport;
}

/** Compare a new suite report against a baseline report to spot regressions. */
export function compareBaseline(current: SuiteReport, baseline: SuiteReport): BaselineDiff {
  const baseById = new Map(baseline.cases.map((c) => [c.id, c]));
  const improved: string[] = [];
  const regressed: string[] = [];
  const unchanged: string[] = [];

  for (const c of current.cases) {
    const prev = baseById.get(c.id);
    if (!prev) continue;
    const delta = c.meanScore - prev.meanScore;
    if (delta > 0.001) improved.push(c.id);
    else if (delta < -0.001) regressed.push(c.id);
    else unchanged.push(c.id);
  }

  return {
    improved,
    regressed,
    unchanged,
    scoreDelta: current.meanScore - baseline.meanScore,
    passRateDelta: current.passRate - baseline.passRate,
  };
}

/** Format a SuiteReport as a readable CLI scorecard. */
export function formatSuiteReport(report: SuiteReport): string {
  const lines: string[] = [];
  lines.push(`\n=== Eval Suite: ${report.suite} ===`);
  lines.push(
    `Passed: ${report.passedCases}/${report.totalCases} (${(report.passRate * 100).toFixed(1)}%) | ` +
      `Mean Score: ${(report.meanScore * 100).toFixed(1)}% | ` +
      `Tokens: ${report.totalTokens} | Time: ${report.totalDurationMs}ms`,
  );
  lines.push("-".repeat(78));

  for (const c of report.cases) {
    const icon = c.passed ? "PASS" : "FAIL";
    lines.push(
      `[${icon}] ${c.id.padEnd(26)} score=${(c.meanScore * 100).toFixed(0).padStart(3)}%  ` +
        `pass@1=${(c.passRate * 100).toFixed(0).padStart(3)}%  ` +
        `tokens=${String(c.totalTokens).padStart(5)}  ${Math.round(c.avgDurationMs)}ms`,
    );
    const failedGrades = c.trials.flatMap((t) => t.grades.filter((g) => !g.passed));
    for (const fg of failedGrades.slice(0, 3)) {
      lines.push(`       -> ${fg.grader}: ${fg.reason}`);
    }
  }
  lines.push("-".repeat(78));
  return lines.join("\n");
}
