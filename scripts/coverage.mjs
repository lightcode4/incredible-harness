#!/usr/bin/env node
/**
 * Coverage gate.
 *
 * Runs the unit suite and the HTTP contract suite with Node's built-in V8 coverage
 * (`NODE_V8_COVERAGE`), then converts the byte-offset ranges in those profile files
 * into line and function coverage for `src/`. No c8/istanbul dependency: the V8 range
 * format is simple enough to read directly, and this keeps the repo dependency-free.
 *
 * Usage:
 *   node scripts/coverage.mjs               # enforce thresholds from coverage.json
 *   node scripts/coverage.mjs --report      # print the table, never fail
 *   node scripts/coverage.mjs --json        # machine-readable summary
 *   node scripts/coverage.mjs --min-lines 35 --min-functions 50
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const reportOnly = args.includes("--report");
const asJson = args.includes("--json");
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const config = JSON.parse(await readFile(path.join(ROOT, "coverage.json"), "utf8"));
const minLines = Number(valueOf("--min-lines") ?? config.minLineCoverage);
const minFunctions = Number(valueOf("--min-functions") ?? config.minFunctionCoverage);
const includePrefixes = config.include ?? ["src/"];
const excludePatterns = (config.exclude ?? []).map((p) => new RegExp(p));

function run(command, argv) {
  return new Promise((resolve) => {
    const child = spawn(command, argv, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("close", (code) => resolve({ code, out }));
  });
}

/** Line start offsets for a source file, 0-indexed line numbers. */
function lineIndex(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function offsetToLine(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

async function main(covDir) {
  const suites = [
    ["tests/run.ts", []],
    ["tests/http/contract.ts", []],
  ];
  const suiteResults = [];
  try {
    for (const [file, extra] of suites) {
      const started = Date.now();
      const res = await run(process.execPath, ["--experimental-strip-types", file, ...extra]);
      const summary = /Tests:\s+(\d+) passed,\s+(\d+) failed/.exec(res.out);
      suiteResults.push({
        file,
        code: res.code,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        passed: summary ? Number(summary[1]) : 0,
        failed: summary ? Number(summary[2]) : res.code === 0 ? 0 : 1,
      });
      if (!asJson && !reportOnly) process.stderr.write(`  ${file}: ${summary?.[0] ?? "no summary"}\n`);
      if (!summary && res.code !== 0) {
        // A suite that cannot even start must not be scored as "0% covered and fine".
        process.stderr.write(res.out.slice(-2000));
      }
    }

    // Merge every process's profile: same script seen N times keeps the max count.
    const perScript = new Map();
    const files = (await readdir(covDir).catch(() => [])).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const profile = JSON.parse(await readFile(path.join(covDir, f), "utf8"));
      for (const script of profile.result ?? []) {
        if (!script.url?.startsWith("file://")) continue;
        const rel = path.relative(ROOT, new URL(script.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
        if (!includePrefixes.some((p) => rel.split(path.sep).join("/").startsWith(p))) continue;
        if (excludePatterns.some((re) => re.test(rel))) continue;
        const existing = perScript.get(rel);
        const incoming = script.functions ?? [];
        if (!existing) perScript.set(rel, incoming);
        else {
          for (const fn of incoming) {
            const prev = existing.find((e) => e.functionName === fn.functionName && e.ranges[0]?.startOffset === fn.ranges[0]?.startOffset);
            if (!prev) existing.push(fn);
            else for (const r of fn.ranges) {
              const match = prev.ranges.find((p) => p.startOffset === r.startOffset && p.endOffset === r.endOffset);
              if (match) match.count = Math.max(match.count, r.count);
              else prev.ranges.push(r);
            }
          }
        }
      }
    }

    const perFile = [];
    const totals = { linesCovered: 0, linesTotal: 0, fnsCovered: 0, fnsTotal: 0 };
    for (const [rel, functions] of [...perScript.entries()].sort()) {
      const abs = path.join(ROOT, rel);
      if (!existsSync(abs)) continue;
      const size = (await stat(abs)).size;
      if (size > 4_000_000) continue;
      const source = await readFile(abs, "utf8");
      const starts = lineIndex(source);
      const lineCount = starts.length;

      // V8 reports nested ranges; the module wrapper's range spans the whole file and its
      // count is always > 0, so taking any containing range would score everything as
      // covered. Score each line by its *innermost* range instead.
      const bestSpan = new Float64Array(lineCount).fill(Number.POSITIVE_INFINITY);
      const bestCount = new Float64Array(lineCount).fill(-1);
      const rootSpan = source.length;
      for (const fn of functions) {
        for (const r of fn.ranges) {
          if (r.endOffset <= r.startOffset) continue;
          const span = r.endOffset - r.startOffset;
          if (span >= rootSpan * 0.98) continue; // module wrapper, not a real block
          const from = offsetToLine(starts, r.startOffset);
          const to = Math.min(lineCount - 1, offsetToLine(starts, Math.max(r.startOffset, r.endOffset - 1)));
          for (let l = from; l <= to; l++) {
            if (span < bestSpan[l]) {
              bestSpan[l] = span;
              bestCount[l] = r.count;
            } else if (span === bestSpan[l] && r.count > bestCount[l]) {
              bestCount[l] = r.count;
            }
          }
        }
      }
      const covered = new Uint8Array(lineCount);
      const reached = new Uint8Array(lineCount);
      for (let l = 0; l < lineCount; l++) {
        if (bestSpan[l] === Number.POSITIVE_INFINITY) continue;
        reached[l] = 1;
        if (bestCount[l] > 0) covered[l] = 1;
      }
      let lc = 0;
      let lt = 0;
      for (let l = 0; l < lineCount; l++) {
        if (!reached[l]) continue;
        lt++;
        if (covered[l]) lc++;
      }
      const fns = functions.filter((f) => f.ranges.length > 0 && f.ranges[0].endOffset - f.ranges[0].startOffset < rootSpan * 0.98);
      const fc = fns.filter((f) => f.ranges[0].count > 0).length;
      if (lt === 0) continue;
      perFile.push({
        file: rel.split(path.sep).join("/"),
        linePct: lt ? +(100 * (lc / lt)).toFixed(1) : 0,
        lines: lt,
        fns: fns.length,
        fnPct: fns.length ? +(100 * (fc / fns.length)).toFixed(1) : 0,
      });
      totals.linesCovered += lc;
      totals.linesTotal += lt;
      totals.fnsCovered += fc;
      totals.fnsTotal += fns.length;
    }

    const linePct = totals.linesTotal ? +(100 * (totals.linesCovered / totals.linesTotal)).toFixed(1) : 0;
    const fnPct = totals.fnsTotal ? +(100 * (totals.fnsCovered / totals.fnsTotal)).toFixed(1) : 0;

    const checks = [
      { name: `line coverage ≥ ${minLines}%`, ok: linePct >= minLines, detail: `${linePct}% (${totals.linesCovered}/${totals.linesTotal})` },
      { name: `function coverage ≥ ${minFunctions}%`, ok: fnPct >= minFunctions, detail: `${fnPct}% (${totals.fnsCovered}/${totals.fnsTotal})` },
      {
        name: "all suites executed",
        ok: suiteResults.every((s) => s.failed === 0),
        detail: suiteResults.map((s) => `${path.basename(s.file)}:${s.passed}p/${s.failed}f`).join(" "),
      },
      {
        name: "src/ files were actually loaded",
        ok: perFile.length >= (config.minFiles ?? 20),
        detail: `${perFile.length} file(s) instrumented`,
      },
    ];

    if (asJson) {
      console.log(JSON.stringify({ linePct, fnPct, totals, files: perFile, suites: suiteResults, checks }, null, 2));
    } else {
      console.log("Coverage (V8 block coverage, line granularity)");
      const worst = [...perFile].sort((a, b) => a.linePct - b.linePct).slice(0, 8);
      for (const f of worst) {
        console.log(`  ${String(f.linePct).padStart(5)}% lines  ${String(f.fnPct).padStart(5)}% fns  ${f.file}`);
      }
      console.log(`  … ${perFile.length} files total (worst 8 shown)`);
      for (const c of checks) console.log(`  ${c.ok ? "✔" : "✘"} ${c.name} — ${c.detail}`);
      const failed = checks.filter((c) => !c.ok).length;
      if (failed === 0) console.log(`\nCOVERAGE GATE PASSED (${linePct}% lines, ${fnPct}% functions)`);
      else console.log(`\nCOVERAGE GATE FAILED (${failed} check(s))`);
    }

    const failed = checks.filter((c) => !c.ok).length;
    if (reportOnly) return 0;
    return failed === 0 ? 0 : 1;
  } finally {
    await rm(covDir, { recursive: true, force: true }).catch(() => {});
  }
}

// NODE_V8_COVERAGE must point at the same directory this script reads afterwards, and
// must be in the environment before the child suites are spawned.
const covDir = await mkdtemp(path.join(os.tmpdir(), "lc4-cov-"));
process.env.NODE_V8_COVERAGE = covDir;
const exitCode = await main(covDir);
await rm(covDir, { recursive: true, force: true }).catch(() => {});
process.exit(exitCode);
