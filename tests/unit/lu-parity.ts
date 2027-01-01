import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * The parity sweep has to be falsifiable, or it is just a table of optimism.
 *
 * `scripts/lu-parity.ts` parses the LU spec, then refuses any feature that
 * claims `implemented` or `partial` without evidence resolving to a registered
 * test title or a file that exists. Running it here means the claim breaks the
 * suite the moment somebody renames a test, deletes a module, or adds a spec
 * feature without judging it.
 */
export function register(th: TestHarness): void {
  th.test("LU parity: every claimed feature resolves to a registered test or a real file", () => {
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", path.resolve("scripts/lu-parity.ts")],
      { encoding: "utf8", cwd: process.cwd() },
    );

    expect(run.status).toBe(0);
    const out = `${run.stdout}${run.stderr}`;
    expect(out).toContain("every claimed feature resolves");
    // A silently empty map would also "pass"; the sweep must actually see the spec.
    expect(out).toContain("121 features tracked");
  });

  th.test("LU parity: the map covers the spec one-to-one, with nothing invented", () => {
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", path.resolve("scripts/lu-parity.ts"), "--list"],
      { encoding: "utf8", cwd: process.cwd() },
    );
    expect(run.status).toBe(0);
    const ids = new Set(
      run.stdout
        .split("\n")
        .filter((line) => line.startsWith("FR-"))
        .map((line) => line.slice(0, 6)),
    );
    expect(ids.size).toBe(121);
    // Rotation spot-check: the security spine must not drift back to "unassessed".
    const line = run.stdout.split("\n").find((l) => l.startsWith("FR-C07")) ?? "";
    expect(line.includes("implemented")).toBe(true);
  });

  th.test("LU parity: every judged feature carries the reason it is not implemented", () => {
    const map = JSON.parse(readFileSync(path.resolve("docs/SPECS/lu-parity.json"), "utf8")) as {
      features: Record<string, { status: string; evidence?: string[]; note?: string }>;
    };
    const allowed = new Set([
      "implemented",
      "partial",
      "missing",
      "out-of-scope",
      "unassessed",
    ]);
    const problems: string[] = [];

    for (const [id, entry] of Object.entries(map.features)) {
      if (!allowed.has(entry.status)) problems.push(`${id}: unknown status ${entry.status}`);
      if (entry.status === "implemented" && !(entry.evidence?.length ?? 0)) {
        problems.push(`${id}: implemented with no evidence`);
      }
      // A "partial"/"missing"/"out-of-scope" verdict without a note is unarguable:
      // the reader cannot tell what is absent or why it does not apply.
      if (entry.status !== "implemented" && (entry.note ?? "").trim().length < 20) {
        problems.push(`${id}: ${entry.status} with no explanatory note`);
      }
    }

    const unassessed = Object.values(map.features).filter((e) => e.status === "unassessed");
    if (unassessed.length > 0) problems.push(`${unassessed.length} features still unjudged`);

    expect(problems.join("\n")).toBe("");
  });
}
