#!/usr/bin/env node
/**
 * LU parity sweep.
 *
 * `docs/SPECS/LU-BEHAVIOURAL-SPEC.md` claims 121 features, each with exactly one
 * acceptance test. A claim like that rots the moment nobody checks it, so this
 * tool makes coverage falsifiable: it parses the spec, reads a per-feature map,
 * and refuses any entry whose evidence does not resolve to something real —
 * a registered test title, or a file that exists.
 *
 *   node --experimental-strip-types scripts/lu-parity.ts            # validate + report
 *   node --experimental-strip-types scripts/lu-parity.ts --list     # every feature, with status
 *   node --experimental-strip-types scripts/lu-parity.ts --freshen  # add new spec IDs as `missing`
 *
 * Evidence syntax in docs/SPECS/lu-parity.json:
 *   "test:<substring of a registered test title>"   resolved against the live suites
 *   "path:<repo-relative path>"                     resolved with existsSync
 * A `status: "implemented"` entry needs at least one resolving evidence item.
 * `status: "partial"` needs the same, plus a `note` saying what is missing.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SPEC = path.join(ROOT, "docs/SPECS/LU-BEHAVIOURAL-SPEC.md");
const MAP = path.join(ROOT, "docs/SPECS/lu-parity.json");

type Status = "implemented" | "partial" | "missing" | "out-of-scope" | "unassessed";
interface Entry {
  status: Status;
  evidence?: string[];
  note?: string;
}

interface ParityMap {
  $comment?: string;
  features: Record<string, Entry>;
}

function specFeatures(): Array<{ id: string; title: string; group: string }> {
  const text = readFileSync(SPEC, "utf8");
  const out: Array<{ id: string; title: string; group: string }> = [];
  const re = /\*\*(FR-([A-H])\d{2}) · ([^*\n]+?)\*\*/g;
  for (const match of text.matchAll(re)) {
    out.push({ id: match[1]!, title: match[3]!.trim(), group: match[2]! });
  }
  return out;
}

/** Titles registered by the live suites, so evidence cannot name a test that does not exist. */
async function registeredTitles(): Promise<string[]> {
  const titles: string[] = [];
  // Mirror the runner's harness surface: suites call test/skip, and some call
  // describe() to prefix their titles.
  const prefix: string[] = [];
  const withSuite = (name: string) => (prefix.length ? `${prefix.join(" > ")} > ${name}` : name);
  const stub = {
    describe: (name: string, fn: () => void) => {
      prefix.push(name);
      try {
        fn();
      } finally {
        prefix.pop();
      }
    },
    test: (name: string) => titles.push(withSuite(name)),
    skip: (name: string) => titles.push(withSuite(name)),
    beforeEach: () => undefined,
    afterEach: () => undefined,
  };
  const registry = await import(path.join(ROOT, "tests/unit/registry.ts"));
  registry.registerUnitSuites(stub);
  // The runner keeps its own inline suites; they are still real tests.
  const runner = readFileSync(path.join(ROOT, "tests/run.ts"), "utf8");
  for (const match of runner.matchAll(/\btest\(\s*"(.*?)"/g)) titles.push(match[1]!);
  return titles;
}

function readMap(): ParityMap {
  if (!existsSync(MAP)) return { features: {} };
  const parsed = JSON.parse(readFileSync(MAP, "utf8")) as ParityMap;
  if (!parsed.features || typeof parsed.features !== "object") {
    throw new Error(`${MAP} must contain a "features" object.`);
  }
  return parsed;
}

function resolveEvidence(item: string, titles: string[]): { ok: boolean; why: string } {
  const [kind, ...rest] = item.split(":");
  const value = rest.join(":");
  if (kind === "test") {
    const hit = titles.find((title) => title.includes(value));
    return hit ? { ok: true, why: hit } : { ok: false, why: "no registered test title contains this" };
  }
  if (kind === "path") {
    return existsSync(path.join(ROOT, value)) ? { ok: true, why: value } : { ok: false, why: "path does not exist" };
  }
  return { ok: false, why: `unknown evidence kind "${kind}" (use test: or path:)` };
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const features = specFeatures();
  const map = readMap();
  const titles = await registeredTitles();

  if (args.has("--freshen")) {
    let added = 0;
    for (const feature of features) {
      if (!map.features[feature.id]) {
        map.features[feature.id] = { status: "missing", note: `Spec: ${feature.title}` };
        added += 1;
      }
    }
    const known = new Set(features.map((f) => f.id));
    for (const id of Object.keys(map.features)) {
      if (!known.has(id)) delete (map.features as Record<string, Entry>)[id];
    }
    writeFileSync(MAP, `${JSON.stringify(map, null, 2)}\n`, "utf8");
    console.log(`freshened ${MAP}: ${features.length} features, ${added} added`);
    return;
  }

  const problems: string[] = [];
  const counts: Record<Status, number> = { implemented: 0, partial: 0, missing: 0, "out-of-scope": 0, unassessed: 0 };

  for (const feature of features) {
    const entry = map.features[feature.id];
    if (!entry) {
      problems.push(`${feature.id} is in the spec but not in the map ("${feature.title}")`);
      continue;
    }
    if (!(entry.status in counts)) {
      problems.push(`${feature.id} has an unknown status "${entry.status}"`);
      continue;
    }
    counts[entry.status] += 1;
    if (entry.status === "implemented" || entry.status === "partial") {
      if (!entry.evidence?.length) {
        problems.push(`${feature.id} is "${entry.status}" with no evidence`);
        continue;
      }
      const results = entry.evidence.map((item) => ({ item, ...resolveEvidence(item, titles) }));
      const broken = results.filter((r) => !r.ok);
      for (const bad of broken) problems.push(`${feature.id}: evidence "${bad.item}" does not resolve — ${bad.why}`);
      if (entry.status === "partial" && !entry.note) {
        problems.push(`${feature.id} is "partial" but does not say what is missing`);
      }
    }
    if (args.has("--list")) {
      console.log(`${feature.id}  ${entry.status.padEnd(11)} ${feature.title}`);
    }
  }

  const total = features.length;
  const covered = counts.implemented;
  const partial = counts.partial;
  console.log(`\nLU parity: ${total} features tracked`);
  console.log(`  implemented ${covered}  partial ${partial}  missing ${counts.missing}  out-of-scope ${counts["out-of-scope"]}  unassessed ${counts.unassessed}`);
  console.log(`  resolution ${covered + partial}/${total} claimed, ${counts.missing + counts["out-of-scope"]} not claimed, ${counts.unassessed} never judged`);

  if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log("  every claimed feature resolves to a real test or file");
}

await main();
