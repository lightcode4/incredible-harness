import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { classifyAsset, pickAsset } from "../../src/agent/version.ts";

/**
 * The landing page ships its own copy of the asset classifier because it is a
 * static file with no build step. A copy drifts: the page once called every
 * `.dmg` "Apple Silicon" and offered "the first asset for your OS", which is
 * whatever order GitHub returns. These tests evaluate `docs/release-pick.js`
 * for real and require it to agree with the updater on every name we ship.
 */
type SitePick = {
  platformOf(name: string): string;
  archOf(name: string): string;
  kindOf(name: string): string;
  pick(names: string[], platform: string, arch: string): { name: string } | null;
  copyFor(name: string): { label: string; sub: string } | null;
};

async function loadSitePicker(): Promise<SitePick> {
  const file = path.join(process.cwd(), "docs", "release-pick.js");
  const src = await readFile(file, "utf8");
  const win: { LCReleasePick?: SitePick } = {};
  // The file is a classic browser script that assigns onto `window`.
  new Function("window", src)(win);
  if (!win.LCReleasePick) throw new Error("docs/release-pick.js did not define LCReleasePick");
  return win.LCReleasePick;
}

/** Every asset name the release workflow can produce, plus a few decoys. */
const ASSETS = [
  "LightCode4-1.0.0-alpha.12-arm64-electron.dmg",
  "LightCode4-1.0.0-alpha.12-arm64.pkg",
  "LightCode4-1.0.0-alpha.12-x64-electron.dmg",
  "LightCode4-Setup-1.0.0-alpha.12-win-x64.exe",
  "LightCode4-Setup-1.0.0-alpha.12-x64.exe",
  "LightCode4-1.0.0-alpha.12-win-x64.zip",
  "LightCode4-1.0.0-alpha.12-x86_64.AppImage",
  "LightCode4-1.0.0-alpha.12-amd64.deb",
  "LightCode4-1.0.0-alpha.12-x86_64.rpm",
  "LightCode4-1.0.0-alpha.12-x64.pacman",
  "LightCode4-1.0.0-alpha.12-x64.tar.gz",
  "checksums.txt",
  "harness",
];

export function register(th: TestHarness): void {
  const { describe, test } = th;

  describe("Landing page — the download it offers is the file the updater would install", () => {
    test("classification agrees with src/agent/version.ts for every shipped name", async () => {
      const site = await loadSitePicker();
      for (const name of ASSETS) {
        const ours = classifyAsset(name);
        expect(site.platformOf(name)).toBe(ours.platform);
        expect(site.archOf(name)).toBe(ours.arch);
        expect(site.kindOf(name)).toBe(ours.kind);
      }
    });

    test("the picker chooses the same asset the updater chooses, per platform", async () => {
      const site = await loadSitePicker();
      const assets = ASSETS.map((name) => classifyAsset(name));
      const cases: Array<[string, string]> = [
        ["darwin", "arm64"],
        ["darwin", "x64"],
        ["win32", "x64"],
        ["linux", "x64"],
        ["linux", "arm64"],
      ];
      for (const [platform, arch] of cases) {
        const ours = pickAsset(assets, platform as never, arch)?.name ?? null;
        const theirs = site.pick(ASSETS, platform, arch)?.name ?? null;
        expect(theirs).toBe(ours);
      }
    });

    test("a Linux visitor is offered the AppImage, not whichever asset came first", async () => {
      const site = await loadSitePicker();
      // GitHub returns assets in upload order; the .deb typically lands before
      // the AppImage, and "first match wins" used to hand a Linux visitor a .deb.
      const ordered = [
        "LightCode4-1.0.0-alpha.12-amd64.deb",
        "LightCode4-1.0.0-alpha.12-x86_64.AppImage",
      ];
      expect(site.pick(ordered, "linux", "x64")?.name).toBe("LightCode4-1.0.0-alpha.12-x86_64.AppImage");
    });

    test("an unknown platform yields no pick instead of a wrong one", async () => {
      const site = await loadSitePicker();
      expect(site.pick(ASSETS, "unknown", "x64")).toBe(null);
      expect(site.pick(ASSETS, "linux", "x64")?.name).toBeTruthy();
    });
  });

  describe("Landing page — the published docs/ copy stays in sync with site/", () => {
    test("docs/index.html is byte-identical to site/index.html (GitHub Pages serves dev:/docs)", async () => {
      // The landing is authored in site/index.html, but GitHub Pages publishes
      // from dev:/docs. When the two drift, the live page at
      // lightcode4.github.io/incredible-harness goes stale while site/ looks
      // current — exactly how the eleven-surfaces redesign sat unpublished.
      // docs/index.html must stay a verbatim copy: cp site/index.html docs/index.html
      const [siteHtml, docsHtml] = await Promise.all([
        readFile(path.join(process.cwd(), "site", "index.html"), "utf8"),
        readFile(path.join(process.cwd(), "docs", "index.html"), "utf8"),
      ]);
      const status =
        siteHtml === docsHtml
          ? "in-sync"
          : `docs/index.html is STALE — run: cp site/index.html docs/index.html ` +
            `(site=${siteHtml.length}B, docs=${docsHtml.length}B)`;
      expect(status).toBe("in-sync");
    });
  });
}
