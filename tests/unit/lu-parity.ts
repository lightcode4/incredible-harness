import { spawnSync } from "node:child_process";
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
}
