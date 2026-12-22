import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface CloudflaredAssetSpec {
  url: string;
  archive: "tgz" | "raw";
  binName: string;
}

const RELEASE_BASE = "https://github.com/cloudflare/cloudflared/releases/latest/download";

/** Resolve the official Cloudflare release asset for the current OS & CPU architecture. */
export function resolveCloudflaredAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CloudflaredAssetSpec | null {
  if (platform === "darwin") {
    const file = arch === "arm64" ? "cloudflared-darwin-arm64.tgz" : "cloudflared-darwin-amd64.tgz";
    return { url: `${RELEASE_BASE}/${file}`, archive: "tgz", binName: "cloudflared" };
  }
  if (platform === "win32") {
    const file = arch === "ia32" ? "cloudflared-windows-386.exe" : "cloudflared-windows-amd64.exe";
    return { url: `${RELEASE_BASE}/${file}`, archive: "raw", binName: "cloudflared.exe" };
  }
  if (platform === "linux") {
    const file = arch === "arm64" ? "cloudflared-linux-arm64" : "cloudflared-linux-amd64";
    return { url: `${RELEASE_BASE}/${file}`, archive: "raw", binName: "cloudflared" };
  }
  return null;
}

export function managedCloudflaredPath(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const name = platform === "win32" ? "cloudflared.exe" : "cloudflared";
  return path.join(homeDir, ".lightcode4", "bin", name);
}

/** Locate an already-installed cloudflared binary (managed ~/.lightcode4/bin first, then system PATH). */
export function findCloudflaredBinary(): string | null {
  const managed = managedCloudflaredPath();
  if (existsSync(managed)) return managed;

  const candidates = [
    "/opt/homebrew/bin/cloudflared",
    "/usr/local/bin/cloudflared",
    "/usr/bin/cloudflared",
    "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
    "C:\\Program Files\\cloudflared\\cloudflared.exe",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const bin = path.join(dir, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
    if (existsSync(bin)) return bin;
  }
  return null;
}

let inFlightInstall: Promise<{ ok: boolean; binPath?: string; downloaded?: boolean; error?: string }> | null = null;

/**
 * Ensure a working `cloudflared` binary exists for Public Link tunnels.
 * Uses any existing system/managed install, or downloads the official Cloudflare
 * release directly into `~/.lightcode4/bin/cloudflared` (macOS, Windows, Linux).
 */
export async function ensureCloudflaredBinary(): Promise<{
  ok: boolean;
  binPath?: string;
  downloaded?: boolean;
  error?: string;
}> {
  const existing = findCloudflaredBinary();
  if (existing) return { ok: true, binPath: existing, downloaded: false };
  if (inFlightInstall) return inFlightInstall;

  inFlightInstall = (async () => {
    const spec = resolveCloudflaredAsset();
    if (!spec) {
      return { ok: false, error: `Unsupported platform for automatic tunnel setup (${process.platform}/${process.arch}).` };
    }
    const targetBin = managedCloudflaredPath();
    const binDir = path.dirname(targetBin);
    await mkdir(binDir, { recursive: true });

    try {
      const res = await fetch(spec.url, {
        redirect: "follow",
        headers: { "User-Agent": "LightCode4" },
      });
      if (!res.ok) {
        return { ok: false, error: `Failed to download cloudflared (HTTP ${res.status}).` };
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length < 1_000_000) {
        return { ok: false, error: "Downloaded cloudflared binary was unexpectedly small." };
      }

      if (spec.archive === "tgz") {
        const tmpTgz = path.join(binDir, `.cloudflared-${Date.now()}.tgz`);
        await writeFile(tmpTgz, bytes);
        try {
          await new Promise<void>((resolve, reject) => {
            execFile("tar", ["-xzf", tmpTgz, "-C", binDir], { timeout: 30_000 }, (err) =>
              err ? reject(err) : resolve(),
            );
          });
        } finally {
          await unlink(tmpTgz).catch(() => {});
        }
      } else {
        const tmpBin = `${targetBin}.tmp.${Date.now()}`;
        await writeFile(tmpBin, bytes);
        await rename(tmpBin, targetBin);
      }

      if (!existsSync(targetBin)) {
        return { ok: false, error: "cloudflared archive extracted without expected binary." };
      }
      if (process.platform !== "win32") {
        await chmod(targetBin, 0o755).catch(() => {});
      }
      return { ok: true, binPath: targetBin, downloaded: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  })();

  try {
    return await inFlightInstall;
  } finally {
    inFlightInstall = null;
  }
}
