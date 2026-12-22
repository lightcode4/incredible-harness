import path from "node:path";
import os from "node:os";
import { mkdtemp, readFile, writeFile, mkdir, stat, rm } from "node:fs/promises";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  APP_VERSION,
  classifyAsset,
  compareVersions,
  isNewer,
  parseVersion,
  pickAsset,
} from "../../src/agent/version.ts";
import {
  checkForUpdate,
  describeUpdate,
  downloadAsset,
  installUpdate,
  isPackagedBinary,
  replaceBinary,
} from "../../src/agent/updater.ts";

/** The endpoint lists releases; each entry can be marked prerelease. */
const release = (tag: string, assets: Array<{ name: string; size?: number; digest?: string }> = [], prerelease = false) => ({
  tag_name: tag,
  prerelease,
  html_url: `https://github.com/lightcode4/incredible-harness/releases/tag/${tag}`,
  body: `Notes for ${tag}`,
  published_at: "2026-12-01T00:00:00Z",
  assets: assets.map((a) => ({
    name: a.name,
    size: a.size ?? 1234,
    digest: a.digest,
    browser_download_url: `https://example.test/${a.name}`,
  })),
});

const releaseJson = (tag: string, assets: Array<{ name: string; size?: number; digest?: string }>) => ({
  ok: true,
  status: 200,
  json: async () => [release(tag, assets, Boolean(tag.includes("-")))],
});

const releaseList = (entries: unknown[]) => ({
  ok: true,
  status: 200,
  json: async () => entries,
});

const fakeFetch = (impl: () => unknown): typeof fetch =>
  (async () => impl()) as unknown as typeof fetch;

/** Version identity, semver ordering, release asset selection and the update path. */
export function register(th: TestHarness): void {
  const { describe, test } = th;

  describe("Updates — version identity, semver, release assets", () => {
    test("APP_VERSION matches package.json", async () => {
      const raw = await readFile(path.resolve(import.meta.dirname, "../../package.json"), "utf8");
      expect(JSON.parse(raw).version).toBe(APP_VERSION);
    });

    test("parseVersion accepts tags, rejects junk", () => {
      expect(parseVersion("v1.2.3")?.major).toBe(1);
      expect(parseVersion("1.2.3-alpha.9")?.pre).toEqual(["alpha", 9]);
      expect(parseVersion("1.2") == null).toBe(true);
      expect(parseVersion("nightly") == null).toBe(true);
    });

    test("semver precedence follows §11 including prerelease ordering", () => {
      expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
      expect(compareVersions("1.0.1", "1.0.0")).toBe(1);
      expect(compareVersions("1.0.0-alpha.9", "1.0.0-alpha.10")).toBe(-1);
      expect(compareVersions("1.0.0-alpha", "1.0.0")).toBe(-1);
      expect(compareVersions("1.0.0-beta", "1.0.0-alpha")).toBe(1);
      expect(compareVersions("1.0.0-alpha.1", "1.0.0-alpha")).toBe(1);
      // Numeric identifiers sort below alphanumeric ones.
      expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    });

    test("isNewer never upgrades on junk", () => {
      expect(isNewer("1.0.0-alpha.10", "1.0.0-alpha.9")).toBe(true);
      expect(isNewer("1.0.0-alpha.9", "1.0.0-alpha.9")).toBe(false);
      expect(isNewer("garbage", "1.0.0-alpha.9")).toBe(false);
    });

    test("asset classification and platform preference", () => {
      const dmg = classifyAsset("LightCode4-1.0.0-alpha.9-arm64.dmg");
      expect(dmg.platform).toBe("darwin");
      expect(dmg.arch).toBe("arm64");
      expect(dmg.kind).toBe("app");

      const assets = [
        classifyAsset("LightCode4-1.0.0-alpha.9-arm64.pkg"),
        classifyAsset("LightCode4-1.0.0-alpha.9-arm64.dmg"),
      ];
      expect(pickAsset(assets, "darwin", "arm64")?.name).toContain(".dmg");

      const win = [
        classifyAsset("LightCode4-Setup-1.0.0-alpha.9.exe"),
        classifyAsset("LightCode4-portable-windows-x64.zip"),
      ];
      expect(pickAsset(win, "win32", "x64")?.name).toContain("Setup");

      // A universal build satisfies either arch.
      const universal = [classifyAsset("LightCode4-universal.dmg")];
      expect(pickAsset(universal, "darwin", "x64")?.arch).toBe("universal");

      // No matching platform must yield null rather than the wrong download.
      expect(pickAsset([classifyAsset("LightCode4-setup.exe")], "linux", "x64")).toBe(null);
    });

    test("check reports an available update and caches it", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-upd-"));
      const cacheFile = path.join(dir, "update.json");
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        return releaseJson("v9999.9.9", [
          { name: "LightCode4-9999.9.9-arm64.dmg", digest: "sha256:deadbeef" },
          { name: "LightCode4-Setup-9999.9.9.exe" },
        ]);
      }) as unknown as typeof fetch;

      const first = await checkForUpdate({ repo: "o/r", cacheFile, fetchImpl, platform: "darwin", arch: "arm64" });
      expect(first.ok).toBe(true);
      expect(first.available).toBe(true);
      expect(first.latest).toBe("v9999.9.9");
      expect(first.asset?.name).toContain(".dmg");
      expect(first.cached).toBe(false);

      const second = await checkForUpdate({ repo: "o/r", cacheFile, fetchImpl, platform: "darwin", arch: "arm64" });
      expect(second.cached).toBe(true);
      expect(calls).toBe(1);

      const forced = await checkForUpdate({ repo: "o/r", cacheFile, fetchImpl, force: true, platform: "darwin", arch: "arm64" });
      expect(forced.cached).toBe(false);
      expect(calls).toBe(2);
      await rm(dir, { recursive: true, force: true });
    });

    test("prereleases are chosen by semver, and only when the channel allows them", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-pre-"));
      const cacheFile = path.join(dir, "update.json");
      // Deliberately unsorted, with a prerelease that outranks the stable tag.
      const entries = () => [
        release("v1.3.0-beta.1", [{ name: "LightCode4-1.3.0-arm64.dmg" }], true),
        release("v1.2.0", [{ name: "LightCode4-1.2.0-arm64.dmg" }], false),
        release("v1.1.9", [{ name: "LightCode4-1.1.9-arm64.dmg" }], false),
      ];

      const stableOnly = await checkForUpdate({
        repo: "o/r", cacheFile, platform: "darwin", arch: "arm64",
        allowPrerelease: false,
        fetchImpl: (async () => releaseList(entries())) as unknown as typeof fetch,
      });
      expect(stableOnly.latest).toBe("v1.2.0");

      const beta = await checkForUpdate({
        repo: "o/r", cacheFile, platform: "darwin", arch: "arm64",
        allowPrerelease: true, force: true,
        fetchImpl: (async () => releaseList(entries())) as unknown as typeof fetch,
      });
      // A prerelease only wins when it is actually newer than the stable tag
      // (1.3.0-beta.1 beats 1.2.0; 1.2.0-beta.1 would not).
      expect(beta.latest).toBe("v1.3.0-beta.1");

      const noStable = await checkForUpdate({
        repo: "o/r", cacheFile: path.join(dir, "b.json"), platform: "darwin", arch: "arm64",
        allowPrerelease: false,
        fetchImpl: (async () => releaseList([release("v2.0.0-alpha.1", [], true)])) as unknown as typeof fetch,
      });
      expect(noStable.ok).toBe(true);
      expect(noStable.latest).toBe(null);
      await rm(dir, { recursive: true, force: true });
    });

    test("check reports up-to-date and failures without throwing", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-upd-"));
      const cacheFile = path.join(dir, "update.json");
      const same = await checkForUpdate({
        repo: "o/r",
        cacheFile,
        platform: "linux",
        arch: "x64",
        fetchImpl: fakeFetch(() => releaseJson(`v${APP_VERSION}`, [{ name: "LightCode4-x86_64.AppImage" }])),
      });
      expect(same.ok).toBe(true);
      expect(same.available).toBe(false);

      const offline = await checkForUpdate({
        repo: "o/r",
        cacheFile: path.join(dir, "none.json"),
        platform: "linux",
        arch: "x64",
        fetchImpl: (async () => {
          throw new Error("ENOTFOUND");
        }) as unknown as typeof fetch,
      });
      expect(offline.ok).toBe(false);
      expect(String(offline.error)).toContain("offline");
      expect(offline.latest).toBe(null);

      // A 404 means "nothing published yet": an empty success, not an error banner.
      const noReleases = await checkForUpdate({
        repo: "o/r",
        cacheFile: path.join(dir, "none2.json"),
        platform: "linux",
        arch: "x64",
        fetchImpl: fakeFetch(() => ({ ok: false, status: 404 })),
      });
      expect(noReleases.ok).toBe(true);
      expect(noReleases.latest).toBe(null);
      expect(noReleases.available).toBe(false);

      // A rate limit is an error, and it keeps the last known good answer usable.
      const limited = await checkForUpdate({
        repo: "o/r",
        cacheFile,
        platform: "linux",
        arch: "x64",
        force: true,
        fetchImpl: fakeFetch(() => ({ ok: false, status: 403 })),
      });
      expect(limited.ok).toBe(false);
      expect(String(limited.error)).toContain("rate limit");
      // The previous answer is reused rather than thrown away, and it still says
      // "nothing newer" — a rate limit must never look like an available update.
      expect(limited.latest).toBe(`v${APP_VERSION}`);
      expect(limited.available).toBe(false);
      await rm(dir, { recursive: true, force: true });
    });

    test("describeUpdate speaks plainly in each state", async () => {
      const upToDate = describeUpdate({
        ok: true, current: "1.0.0", latest: "1.0.0", available: false,
        releaseUrl: null, notes: null, publishedAt: null, asset: null, assets: [],
        checkedAt: 0, cached: false, repo: "o/r",
      });
      expect(upToDate).toContain("Up to date");
      const pending = describeUpdate({
        ok: true, current: "1.0.0", latest: "1.0.1", available: true,
        releaseUrl: null, notes: null, publishedAt: null,
        asset: classifyAsset("LightCode4-1.0.1-arm64.dmg"), assets: [], checkedAt: 0, cached: false, repo: "o/r",
      });
      expect(pending).toContain("1.0.0 → 1.0.1");
    });

    test("replaceBinary refuses to touch a runtime binary", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-bin-"));
      const target = path.join(dir, "harness");
      await writeFile(target, "old-binary");
      const downloaded = path.join(dir, "harness.new.download");
      await writeFile(downloaded, "new-binary");
      expect(isPackagedBinary(target)).toBe(true);
      // A node/bun execPath is not ours to overwrite.
      let refused = false;
      try {
        await replaceBinary(downloaded, path.join(dir, "node"));
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);

      const result = await replaceBinary(downloaded, target);
      expect(await readFile(target, "utf8")).toBe("new-binary");
      expect(await readFile(result.backup, "utf8")).toBe("old-binary");
      // Windows has no POSIX execute bit; only assert it where it means something.
      if (process.platform !== "win32") {
        const mode = (await stat(target)).mode & 0o777;
        expect(mode & 0o100).toBeTruthy();
      }
      await rm(dir, { recursive: true, force: true });
    });

    test("installUpdate leaves an unsupported archive on disk with instructions", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-inst-"));
      const file = path.join(dir, "LightCode4-portable.zip");
      await writeFile(file, "zip");
      const result = await installUpdate(
        classifyAsset("LightCode4-portable-linux-x64.zip"),
        { file, bytes: 3, sha256: "x", verified: "size" },
      );
      expect(result.action).toBe("downloaded-only");
      expect(result.detail).toContain(file);
      await rm(dir, { recursive: true, force: true });
    });

    test("downloadAsset verifies a sha256 digest and rejects a mismatch", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-dl-"));
      const payload = "the-bytes";
      const crypto = await import("node:crypto");
      const sha = crypto.createHash("sha256").update(payload).digest("hex");
      const okFetch = (async () =>
        new Response(payload, { headers: { "content-length": String(payload.length) } })) as unknown as typeof fetch;

      const good = await downloadAsset(
        classifyAsset("harness-linux-x64", "https://example.test/a", payload.length, `sha256:${sha}`),
        { dir, fetchImpl: okFetch },
      );
      expect(good.verified).toBe("digest");

      const bad = classifyAsset("harness-linux-x64", "https://example.test/a", payload.length, "sha256:0011");
      let failed = false;
      try {
        await downloadAsset(bad, { dir, fetchImpl: okFetch });
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      await rm(dir, { recursive: true, force: true });
    });
  });
}
