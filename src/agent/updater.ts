// Update checks and installs against GitHub Releases.
//
// Design notes, because "auto-update" is where trust is easiest to lose:
//  * Nothing here runs by itself. checkForUpdate() only *reports*; installing is
//    always an explicit action (CLI flag, or a click in the UI).
//  * Checks are cached on disk (default 6h) so opening the app twenty times does
//    not spend the anonymous GitHub rate limit, and so a flaky network does not
//    turn into a banner that flickers.
//  * Downloads are verified against the release's `digest` when GitHub provides
//    one (sha256). No digest + a size mismatch = refuse.
//  * The swap is a rename dance: write beside the target, rename the old binary
//    aside, rename the new one in, restore the old one if that fails. The running
//    process keeps executing from the old inode, so this is safe mid-session.
//  * macOS/Windows installers are *opened*, not silently applied: a .dmg or an
//    .exe wants the user's consent, and replacing a signed .app from outside is
//    how you get a broken bundle.
import { copyFile, chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";
import {
  APP_VERSION,
  GITHUB_REPO,
  classifyAsset,
  compareVersions,
  isNewer,
  parseVersion,
  pickAsset,
  type ReleaseAsset,
} from "./version.ts";

export interface UpdateInfo {
  ok: boolean;
  /** Why the check failed, when ok is false. Never thrown at the caller. */
  error?: string;
  current: string;
  latest: string | null;
  available: boolean;
  releaseUrl: string | null;
  notes: string | null;
  publishedAt: string | null;
  asset: ReleaseAsset | null;
  assets: ReleaseAsset[];
  checkedAt: number;
  /** True when this answer came from the on-disk cache instead of the network. */
  cached: boolean;
  repo: string;
}

export interface CheckOptions {
  repo?: string;
  /** Bypass the cache. */
  force?: boolean;
  /** Cache lifetime for automatic checks. */
  ttlMs?: number;
  timeoutMs?: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  cacheFile?: string;
  now?: number;
  platform?: NodeJS.Platform | string;
  arch?: string;
  /** Include prereleases. Defaults to "only if the running build is a prerelease". */
  allowPrerelease?: boolean;
}

export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export function defaultUpdateCacheFile(): string {
  return path.join(os.homedir(), ".lightcode4", "update-check.json");
}

interface CachedPayload {
  checkedAt: number;
  repo: string;
  latest: string;
  releaseUrl: string | null;
  notes: string | null;
  publishedAt: string | null;
  assets: ReleaseAsset[];
}

async function readCache(file: string): Promise<CachedPayload | null> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as CachedPayload;
    if (!parsed || typeof parsed.checkedAt !== "number" || !parsed.latest) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeCache(file: string, payload: CachedPayload): Promise<void> {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(payload, null, 2), "utf8");
  } catch {
    // A cache that cannot be written is not an error; it just costs one API call.
  }
}

/** What a cached payload means for *this* machine right now. */
function toInfo(
  payload: Pick<CachedPayload, "checkedAt" | "latest" | "releaseUrl" | "notes" | "publishedAt" | "assets" | "repo">,
  current: string,
  platform: string,
  arch: string,
  cached: boolean,
): UpdateInfo {
  const assets = payload.assets.map((a) => classifyAsset(a.name, a.url, a.size, a.digest));
  return {
    ok: true,
    current,
    latest: payload.latest,
    available: isNewer(payload.latest, current),
    releaseUrl: payload.releaseUrl,
    notes: payload.notes,
    publishedAt: payload.publishedAt,
    asset: pickAsset(assets, platform as never, arch),
    assets,
    checkedAt: payload.checkedAt,
    cached,
    repo: payload.repo,
  };
}

export async function checkForUpdate(options: CheckOptions = {}): Promise<UpdateInfo> {
  const repo = options.repo || GITHUB_REPO;
  const cacheFile = options.cacheFile || defaultUpdateCacheFile();
  const ttl = options.ttlMs ?? UPDATE_CACHE_TTL_MS;
  const now = options.now ?? Date.now();
  const platform = String(options.platform || process.platform);
  const arch = String(options.arch || process.arch);

  if (!options.force) {
    const cached = await readCache(cacheFile);
    if (cached && cached.repo === repo && now - cached.checkedAt < ttl) {
      return toInfo(cached, APP_VERSION, platform, arch, true);
    }
  }

  const fetchImpl = options.fetchImpl || fetch;
  try {
    /* `/releases/latest` answers 404 whenever every release is a prerelease, which
       is exactly the alpha case this project ships. Listing releases and choosing
       by semver is both correct and lets the beta channel be a real setting. */
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `lightcode4/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });
    if (!res.ok) {
      // 404 means the repo exists but has published nothing: a normal state for a
      // young project, not a failure the user should be alarmed by.
      if (res.status === 404) {
        const empty: UpdateInfo = {
          ok: true,
          current: APP_VERSION,
          latest: null,
          available: false,
          releaseUrl: null,
          notes: null,
          publishedAt: null,
          asset: null,
          assets: [],
          checkedAt: now,
          cached: false,
          repo,
        };
        return empty;
      }
      const hint =
        res.status === 403 || res.status === 429
          ? "GitHub rate limit (try again later)"
          : `GitHub answered ${res.status}`;
      const stale = await readCache(cacheFile);
      const base = stale && stale.repo === repo
        ? toInfo(stale, APP_VERSION, platform, arch, true)
        : {
            ok: true,
            current: APP_VERSION,
            latest: null,
            available: false,
            releaseUrl: null,
            notes: null,
            publishedAt: null,
            asset: null,
            assets: [],
            checkedAt: now,
            cached: false,
            repo,
          };
      // Keep an old answer usable, but say why it is old.
      return { ...base, ok: false, error: hint } as UpdateInfo;
    }
    const raw = (await res.json()) as unknown;
    const list = Array.isArray(raw) ? raw : [];
    const allowPre =
      options.allowPrerelease ?? Boolean(parseVersion(APP_VERSION)?.pre.length);
    const candidates = list
      .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object")
      .map((r) => ({
        tag: String(r.tag_name || r.name || "").trim(),
        prerelease: Boolean(r.prerelease) || Boolean(parseVersion(String(r.tag_name || ""))?.pre.length),
        htmlUrl: typeof r.html_url === "string" ? r.html_url : null,
        notes: typeof r.body === "string" ? r.body : null,
        publishedAt: typeof r.published_at === "string" ? r.published_at : null,
        assets: Array.isArray(r.assets) ? r.assets as Array<{ name?: string; browser_download_url?: string; size?: number; digest?: string }> : [],
      }))
      .filter((r) => r.tag && (allowPre || !r.prerelease))
      .sort((a, b) => compareVersions(b.tag, a.tag));
    const chosen = candidates[0];
    if (!chosen) {
      // Releases exist but every one is a prerelease and this build is on stable.
      return {
        ok: true,
        current: APP_VERSION,
        latest: null,
        available: false,
        releaseUrl: null,
        notes: null,
        publishedAt: null,
        asset: null,
        assets: [],
        checkedAt: now,
        cached: false,
        repo,
      };
    }
    const body = { tag_name: chosen.tag, html_url: chosen.htmlUrl, body: chosen.notes, published_at: chosen.publishedAt, assets: chosen.assets };
    const latest = chosen.tag;
    if (!latest) {
      return {
        ok: false,
        error: "release has no tag name",
        current: APP_VERSION,
        latest: null,
        available: false,
        releaseUrl: body.html_url ?? null,
        notes: null,
        publishedAt: null,
        asset: null,
        assets: [],
        checkedAt: now,
        cached: false,
        repo,
      };
    }
    const assets = (body.assets || [])
      .filter((a) => a && a.name && a.browser_download_url)
      .map((a) => classifyAsset(String(a.name), String(a.browser_download_url), Number(a.size) || 0, a.digest));
    const payload: CachedPayload = {
      checkedAt: now,
      repo,
      latest,
      releaseUrl: body.html_url ?? null,
      notes: body.body ?? null,
      publishedAt: body.published_at ?? null,
      assets,
    };
    await writeCache(cacheFile, payload);
    return toInfo(payload, APP_VERSION, platform, arch, false);
  } catch (err) {
    const stale = await readCache(cacheFile);
    const reason = err instanceof Error ? err.message : String(err);
    if (stale && stale.repo === repo) {
      return { ...toInfo(stale, APP_VERSION, platform, arch, true), ok: false, error: `offline (${reason})` };
    }
    return {
      ok: false,
      error: `offline (${reason})`,
      current: APP_VERSION,
      latest: null,
      available: false,
      releaseUrl: null,
      notes: null,
      publishedAt: null,
      asset: null,
      assets: [],
      checkedAt: now,
      cached: false,
      repo,
    };
  }
}

/** True when we are the compiled engine rather than `node`/`bun` running the TS source. */
export function isPackagedBinary(execPath: string = process.execPath): boolean {
  const base = path.basename(execPath).toLowerCase();
  if (base === "node" || base === "node.exe" || base === "bun" || base === "bun.exe") return false;
  return true;
}

export interface DownloadResult {
  file: string;
  bytes: number;
  sha256: string;
  verified: "digest" | "size" | "none";
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  const buf = await readFile(file);
  hash.update(buf);
  return hash.digest("hex");
}

export async function downloadAsset(
  asset: ReleaseAsset,
  options: { dir?: string; fetchImpl?: typeof fetch; onProgress?: (received: number, total: number) => void } = {},
): Promise<DownloadResult> {
  const dir = options.dir || path.join(os.tmpdir(), "lightcode4-update");
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, path.basename(asset.name));
  const fetchImpl = options.fetchImpl || fetch;
  const res = await fetchImpl(asset.url, {
    headers: { "User-Agent": `lightcode4/${APP_VERSION}` },
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);

  const total = Number(res.headers.get("content-length")) || asset.size || 0;
  let received = 0;
  const body = Readable.fromWeb(res.body as never);
  body.on("data", (chunk: Buffer) => {
    received += chunk.length;
    options.onProgress?.(received, total);
  });
  await pipeline(body, createWriteStream(target));

  if (total && received !== total) {
    await rm(target, { force: true });
    throw new Error(`download truncated: ${received} of ${total} bytes`);
  }
  const sha = await sha256Of(target);
  const expected = (asset.digest || "").replace(/^sha256:/i, "").toLowerCase();
  if (expected) {
    if (expected !== sha) {
      await rm(target, { force: true });
      throw new Error("download failed checksum verification");
    }
    return { file: target, bytes: received, sha256: sha, verified: "digest" };
  }
  return { file: target, bytes: received, sha256: sha, verified: total ? "size" : "none" };
}

/**
 * Replace the running executable with `downloaded` and keep the old one as
 * `<name>.old`. Only for a packaged binary: swapping a `node` binary would be
 * catastrophic, so that is refused rather than "helpfully" attempted.
 */
export async function replaceBinary(
  downloaded: string,
  execPath: string = process.execPath,
): Promise<{ installed: string; backup: string }> {
  if (!isPackagedBinary(execPath)) {
    throw new Error("refusing to replace a runtime binary (this is running from source)");
  }
  const info = await stat(execPath);
  if (!info.isFile()) throw new Error(`${execPath} is not a regular file`);
  const backup = `${execPath}.old`;
  const staged = `${execPath}.new`;
  await copyFile(downloaded, staged);
  await chmod(staged, 0o755);
  await rm(backup, { force: true });
  await rename(execPath, backup);
  try {
    await rename(staged, execPath);
  } catch (err) {
    await rename(backup, execPath).catch(() => {});
    await rm(staged, { force: true });
    throw err;
  }
  return { installed: execPath, backup };
}

const openDetached = (cmd: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });

export type InstallAction = "replaced-binary" | "opened-installer" | "downloaded-only";

export interface InstallResult {
  action: InstallAction;
  detail: string;
  file: string;
}

/**
 * Hand the downloaded file to the OS in the way that platform expects.
 * macOS/Windows: open the installer and let the user finish. Linux/portable:
 * replace the binary. A .zip cannot be applied blindly, so it is left on disk
 * with a message instead of a half-finished upgrade.
 */
export async function installUpdate(
  asset: ReleaseAsset,
  downloaded: DownloadResult,
): Promise<InstallResult> {
  const name = asset.name.toLowerCase();
  if (/\.dmg$/.test(name)) {
    await openDetached("open", [downloaded.file]);
    return { action: "opened-installer", detail: "Opened the disk image — drag LightCode⁴ into Applications to finish.", file: downloaded.file };
  }
  if (/\.pkg$/.test(name)) {
    await openDetached("open", [downloaded.file]);
    return { action: "opened-installer", detail: "Opened the installer package — follow its steps to finish.", file: downloaded.file };
  }
  if (/\.(msi|exe)$/.test(name)) {
    await openDetached("open", [downloaded.file]).catch(() => openDetached(downloaded.file, []));
    return { action: "opened-installer", detail: "Launched the Windows installer.", file: downloaded.file };
  }
  if (isPackagedBinary() && !/\.(zip|tar\.gz|tgz)$/.test(name)) {
    const { backup } = await replaceBinary(downloaded.file);
    return {
      action: "replaced-binary",
      detail: `Replaced the binary. Previous version kept at ${backup} — restart to run the new one.`,
      file: downloaded.file,
    };
  }
  return {
    action: "downloaded-only",
    detail: `Downloaded to ${downloaded.file}. Automatic install is not available for this build — upgrade manually.`,
    file: downloaded.file,
  };
}

/** One line for a CLI, written for humans. */
export function describeUpdate(info: UpdateInfo): string {
  if (!info.ok && !info.latest) return `Update check failed: ${info.error || "unknown error"}`;
  if (!info.available) {
    const at = info.latest ? ` (latest ${info.latest})` : "";
    return `Up to date: ${info.current}${at}`;
  }
  const asset = info.asset ? ` — ${info.asset.name}` : " — no matching asset for this platform";
  return `Update available: ${info.current} → ${info.latest}${asset}`;
}

export { compareVersions };
