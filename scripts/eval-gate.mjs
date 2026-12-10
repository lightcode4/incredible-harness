#!/usr/bin/env node
/**
 * CI gate: one command that fails the build on a real regression.
 *
 * Four independent signals:
 *   1. the unit/integration suite (`tests/run.ts`) — must be all green and not shrink,
 *   2. the golden replay evals (`tests/golden.ts`) — deterministic, offline, no keys,
 *   3. the HTTP contract suite (`tests/http/contract.ts`) — real server, real sockets,
 *   4. coverage thresholds — see `scripts/coverage.mjs` / `coverage.json`.
 *
 * Thresholds live in `eval-gate.json` so CI and a local run enforce the same numbers.
 * Usage: node scripts/eval-gate.mjs [--json] [--min-tests N] [--min-golden-rate 0..1]
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const configPath = path.join(root, "eval-gate.json");
const defaults = { minUnitTests: 200, maxUnitFailures: 0, minGoldenPassRate: 1, goldenCases: 3 };

function loadConfig() {
  if (!existsSync(configPath)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(readFileSync(configPath, "utf8")) };
  } catch {
    console.error(`eval-gate.json is not valid JSON; using defaults.`);
    return defaults;
  }
}

function run(script, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", script, ...args], {
      cwd: root,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

function parseUnitSummary(out) {
  const m = /Tests:\s+(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+skipped/.exec(out);
  if (!m) return { passed: 0, failed: Number.POSITIVE_INFINITY, skipped: 0, parsed: false };
  return { passed: Number(m[1]), failed: Number(m[2]), skipped: Number(m[3]), parsed: true };
}

function parseGoldenSummary(out) {
  const m = /Golden evals:\s+(\d+)\s+passed,\s+(\d+)\s+failed/.exec(out);
  if (!m) return { passed: 0, failed: Number.POSITIVE_INFINITY, parsed: false };
  return { passed: Number(m[1]), failed: Number(m[2]), parsed: true };
}

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const cfg = loadConfig();
const minTestsArg = argv.indexOf("--min-tests");
if (minTestsArg !== -1 && argv[minTestsArg + 1]) cfg.minUnitTests = Number(argv[minTestsArg + 1]);
const rateArg = argv.indexOf("--min-golden-rate");
if (rateArg !== -1 && argv[rateArg + 1]) cfg.minGoldenPassRate = Number(argv[rateArg + 1]);

const startedAt = Date.now();
const unit = await run("tests/run.ts");
const unitSummary = parseUnitSummary(unit.out);
const golden = await run("tests/golden.ts");
const goldenSummary = parseGoldenSummary(golden.out);
const httpContract = await run("tests/http/contract.ts");
const httpSummary = parseUnitSummary(httpContract.out);
const httpTotal = httpSummary.passed + httpSummary.failed;
const coverage = await run("scripts/coverage.mjs", ["--json"]);
let coverageReport = null;
try {
  coverageReport = JSON.parse(coverage.out.slice(coverage.out.indexOf("{")));
} catch {
  coverageReport = null;
}
const goldenTotal = goldenSummary.passed + goldenSummary.failed;
const goldenRate = goldenTotal > 0 ? goldenSummary.passed / goldenTotal : 0;

const checks = [
  {
    name: "unit suite parsed",
    ok: unitSummary.parsed,
    detail: unitSummary.parsed ? "summary line found" : "no 'Tests: X passed' line in output",
  },
  {
    name: `unit failures ≤ ${cfg.maxUnitFailures}`,
    ok: unitSummary.failed <= cfg.maxUnitFailures,
    detail: `${unitSummary.failed} failed`,
  },
  {
    name: `unit test count ≥ ${cfg.minUnitTests}`,
    ok: unitSummary.passed >= cfg.minUnitTests,
    detail: `${unitSummary.passed} passed (deleting tests is not fixing them)`,
  },
  {
    name: "golden evals parsed",
    ok: goldenSummary.parsed,
    detail: goldenSummary.parsed ? "summary line found" : "no 'Golden evals' line in output",
  },
  {
    name: `golden pass rate ≥ ${(cfg.minGoldenPassRate * 100).toFixed(0)}%`,
    ok: goldenRate >= cfg.minGoldenPassRate,
    detail: `${goldenSummary.passed}/${goldenTotal}`,
  },
  {
    name: "HTTP contract suite parsed",
    ok: httpSummary.parsed,
    detail: httpSummary.parsed ? `${httpTotal} request(s) asserted` : "no summary line in output",
  },
  {
    name: "HTTP contract failures = 0",
    ok: httpSummary.failed === 0,
    detail: `${httpSummary.failed} failed`,
  },
  {
    name: "coverage report parsed",
    ok: coverageReport !== null,
    detail: coverageReport ? `${coverageReport.linePct}% lines / ${coverageReport.fnPct}% fns` : "no JSON from coverage.mjs",
  },
  {
    name: `coverage ≥ ${cfg.minLineCoverage ?? 0}% lines`,
    ok: (coverageReport?.linePct ?? 0) >= (cfg.minLineCoverage ?? 0),
    detail: `${coverageReport?.linePct ?? 0}% (floor ${cfg.minLineCoverage ?? 0}%, kept in coverage.json)`,
  },
  {
    name: `golden cases ≥ ${cfg.goldenCases}`,
    ok: goldenTotal >= cfg.goldenCases,
    detail: `${goldenTotal} case(s) executed`,
  },
];

const failed = checks.filter((c) => !c.ok);
const report = {
  ok: failed.length === 0,
  durationMs: Date.now() - startedAt,
  unit: unitSummary,
  golden: { ...goldenSummary, rate: Number(goldenRate.toFixed(3)) },
  http: httpSummary,
  coverage: coverageReport ? { linePct: coverageReport.linePct, fnPct: coverageReport.fnPct } : null,
  checks,
  thresholds: cfg,
};

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("\nEval gate");
  for (const c of checks) console.log(`  ${c.ok ? "✔" : "✘"} ${c.name} — ${c.detail}`);
  console.log(
    `\n${report.ok ? "GATE PASSED" : "GATE FAILED"} in ${(report.durationMs / 1000).toFixed(1)}s ` +
      `(${unitSummary.passed} unit tests, ${goldenSummary.passed} golden evals, ` +
      `${httpSummary.passed} HTTP assertions, ${coverageReport?.linePct ?? 0}% lines)`,
  );
  if (!report.ok) {
    const tail = unit.out.split("\n").filter((l) => l.includes("[FAIL]")).slice(0, 10);
    if (tail.length) console.log(`\nFailing unit tests:\n${tail.join("\n")}`);
  }
}

process.exit(report.ok ? 0 : 1);
