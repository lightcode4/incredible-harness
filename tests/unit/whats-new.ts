import { spawn } from "node:child_process";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  RELEASE_NOTES,
  listReleaseNotes,
  releaseNotesView,
  renderReleaseNotes,
} from "../../src/agent/whats-new.ts";
import { APP_VERSION } from "../../src/agent/version.ts";

/**
 * FR-H04 · What's new.
 *
 * The claim is "release notes ship inside the bundle and are readable offline".
 * Two ways that claim rots: the notes get fetched from somewhere (fine on the
 * developer's machine, invisible on a plane), or they become a wall of marketing
 * with no per-entry detail. So the tests poison `fetch` and check the shape of
 * every entry, rather than trusting the module to be well behaved.
 */

const REPO = process.cwd();

export function register(th: TestHarness): void {
  th.test("what's new: entries render offline and nothing reaches the network", () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("release notes must be readable with no network");
    }) as unknown as typeof fetch;
    try {
      const entries = listReleaseNotes();
      expect(entries.length >= 5).toBe(true);
      // Every entry carries a real title and a real explanation, not a stub.
      for (const entry of entries) {
        expect(entry.version.length > 0).toBe(true);
        expect(/^\d{4}-\d{2}-\d{2}$/.test(entry.date)).toBe(true);
        expect(entry.title.trim().length >= 8).toBe(true);
        expect(entry.detail.trim().length >= 60).toBe(true);
      }
      const text = renderReleaseNotes(entries);
      expect(text).toContain(entries[0]!.title);
      expect(text).toContain(entries[0]!.detail);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  th.test("what's new: newest first regardless of how the list is written", () => {
    const entries = listReleaseNotes();
    for (let i = 1; i < entries.length; i++) {
      // A new note added mid-file must not appear out of order in the UI.
      expect(entries[i - 1]!.date >= entries[i]!.date).toBe(true);
    }
    // The declaration order in the source is the unsorted one; sorting is real work.
    const declared = RELEASE_NOTES.map((e) => e.date);
    const sorted = [...declared].sort().reverse();
    expect(listReleaseNotes().map((e) => e.date)).toEqual(sorted);
    expect(listReleaseNotes(2).length).toBe(2);
    expect(releaseNotesView(3).count).toBe(3);
  });

  th.test("what's new: an empty bundle says so instead of rendering nothing", () => {
    expect(renderReleaseNotes([])).toBe("No release notes bundled.");
  });

  th.test("what's new: the version reported is the one the binary runs", () => {
    const view = releaseNotesView();
    expect(view.current).toBe(APP_VERSION);
    // The current build must be described by at least one bundled entry.
    expect(view.entries.some((e) => e.version === APP_VERSION)).toBe(true);
  });

  th.test("what's new: `harness whatsnew` prints them from the CLI with no network", async () => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "whatsnew", "--json"],
      {
        cwd: REPO,
        // Poison every proxy variable so a stray HTTP client has nowhere to go.
        env: { ...process.env, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.on("close", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    expect(code).toBe(0);
    expect(stderr.trim()).toBe("");
    const parsed = JSON.parse(stdout) as { current: string; entries: Array<{ title: string; detail: string }> };
    expect(parsed.current).toBe(APP_VERSION);
    expect(parsed.entries.length >= 5).toBe(true);
    expect(parsed.entries[0]!.title.length > 0).toBe(true);
  });
}
