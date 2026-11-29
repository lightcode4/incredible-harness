import type { AgentHarness } from "../agent/harness.ts";
import type { AgentRunResult, TokenUsage } from "../agent/types.ts";

export interface GradeInput {
  evalCase: EvalCase;
  result: AgentRunResult;
  workspaceDir: string;
}

export interface GradeResult {
  grader: string;
  passed: boolean;
  /** Score normalized to [0, 1]. */
  score: number;
  reason: string;
}

export interface Grader {
  name: string;
  weight?: number;
  grade: (input: GradeInput) => Promise<GradeResult> | GradeResult;
}

export interface EvalCase {
  id: string;
  description?: string;
  prompt: string;
  /** Files seeded into an isolated temporary workspace before the agent runs. */
  setupFiles?: Record<string, string>;
  graders: Grader[];
  tags?: string[];
  timeoutMs?: number;
}

export interface EvalSuite {
  name: string;
  description?: string;
  cases: EvalCase[];
  /** Factory creating a fresh AgentHarness for each case/trial. */
  createAgent: (ctx: {
    workspaceDir: string;
    evalCase: EvalCase;
    trial: number;
  }) => Promise<AgentHarness> | AgentHarness;
}

export interface TrialReport {
  trial: number;
  passed: boolean;
  score: number;
  grades: GradeResult[];
  output: string;
  turns: number;
  toolCallCount: number;
  usage: TokenUsage;
  durationMs: number;
  stopReason: AgentRunResult["stopReason"];
  error?: string;
}

export interface CaseReport {
  id: string;
  description?: string;
  tags: string[];
  passed: boolean;
  /** Fraction of trials that passed (pass@1 estimate). */
  passRate: number;
  /** True if at least one trial passed (pass@k). */
  passAtK: boolean;
  meanScore: number;
  avgDurationMs: number;
  totalTokens: number;
  trials: TrialReport[];
}

export interface SuiteReport {
  suite: string;
  timestamp: string;
  trialsPerCase: number;
  totalCases: number;
  passedCases: number;
  passRate: number;
  meanScore: number;
  totalTokens: number;
  totalDurationMs: number;
  cases: CaseReport[];
}

export interface BaselineDiff {
  improved: string[];
  regressed: string[];
  unchanged: string[];
  scoreDelta: number;
  passRateDelta: number;
}
