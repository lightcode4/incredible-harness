// Pre-bundles official Strata (github.com/Niko1221/Strata, MIT) Control + Metal engines
// into LightCode4's desktop engine-resources/strata/ folder with SHA-256 verification.
//
// Usage:
//   node scripts/bundle-strata.mjs --platform=mac|win|linux|current --out=<dir> [--arch=arm64|x64]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, writeSync, readFileSync, readdirSync, rmSync, renameSync, chmodSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = path.join(ROOT, ".cache", "strata");
const FEED_BASE = "https://github.com/Niko1221/Strata/releases/latest/download";

function getArg(name, fallback = "") {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`));
  return found ? found.split("=").slice(1).join("=") : fallback;
}

const rawPlatform = getArg("platform", "current");
const rawArch = getArg("arch", process.arch);
const outDir = path.resolve(getArg("out", path.join(ROOT, "desktop", "engine-resources", "strata")));
const optional = process.argv.includes("--optional");

function resolveStrataPlatform(plat, arch) {
  const p = plat === "current" ? (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux") : plat;
  if (p === "mac") return arch === "arm64" ? "macos-arm64" : null;
  if (p === "win") return "windows-x86_64";
  if (p === "linux") return arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
  return null;
}

function sha256File(filePath) {
  const h = createHash("sha256");
  h.update(readFileSync(filePath));
  return h.digest("hex");
}

async function downloadParallel(url, dest, expectedSha256, conns = 8) {
  mkdirSync(path.dirname(dest), { recursive: true });
  if (existsSync(dest)) {
    if (!expectedSha256 || sha256File(dest) === expectedSha256) {
      console.log(`  [strata] cached ${path.basename(dest)} (sha256 ok)`);
      return;
    }
    rmSync(dest, { force: true });
  }

  console.log(`  [strata] downloading ${path.basename(dest)}...`);
  const probe = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "LightCode4-Strata-Bundler", Range: "bytes=0-0" },
  });
  if (!probe.ok && probe.status !== 206) throw new Error(`HTTP ${probe.status} fetching ${url}`);
  const finalUrl = probe.url;
  const contentRange = probe.headers.get("content-range") || "";
  const rangeTotal = /\/(\d+)$/.exec(contentRange)?.[1];
  const supportsRange = probe.status === 206 && Boolean(rangeTotal);
  const total = Number(rangeTotal || probe.headers.get("content-length") || 0);
  if (probe.body) try { await probe.body.cancel(); } catch {}

  const tmp = `${dest}.part`;
  if (!supportsRange || !total || total < 2 * 1024 * 1024) {
    const r = await fetch(finalUrl, { headers: { "User-Agent": "LightCode4-Strata-Bundler" } });
    if (!r.ok) throw new Error(`HTTP ${r.status} downloading ${finalUrl}`);
    writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  } else {
    const fd = openSync(tmp, "w");
    let gotBytes = 0;
    let lastLog = 0;
    try {
      const chunk = Math.ceil(total / conns);
      await Promise.all(
        Array.from({ length: conns }, async (_, i) => {
          const start = i * chunk;
          const end = Math.min(total - 1, start + chunk - 1);
          if (start > end) return;
          let offset = start;
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              const r = await fetch(finalUrl, {
                headers: { "User-Agent": "LightCode4-Strata-Bundler", Range: `bytes=${offset}-${end}` },
              });
              if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status} on range part ${i} of ${path.basename(dest)}`);
              const reader = r.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                writeSync(fd, value, 0, value.byteLength, offset);
                offset += value.byteLength;
                gotBytes += value.byteLength;
                const now = Date.now();
                if (now - lastLog > 2500) {
                  lastLog = now;
                  console.log(`    ${path.basename(dest)}: ${Math.min(99, Math.round((gotBytes / total) * 100))}% (${(gotBytes / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`);
                }
              }
              break;
            } catch (err) {
              if (attempt >= 5) throw err;
              await new Promise((res) => setTimeout(res, 1200 * attempt));
            }
          }
        }),
      );
    } finally {
      closeSync(fd);
    }
  }

  if (expectedSha256) {
    const got = sha256File(tmp);
    if (got !== expectedSha256) {
      rmSync(tmp, { force: true });
      throw new Error(`SHA-256 mismatch for ${path.basename(dest)}: got ${got}, expected ${expectedSha256}`);
    }
  }
  renameSync(tmp, dest);
  console.log(`  [strata] verified ${path.basename(dest)} (${(statSync(dest).size / 1048576).toFixed(1)} MB)`);
}

function extractArchive(archivePath, destDir) {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith(".zip")) {
    if (process.platform === "win32") {
      // Windows bsdtar (System32\tar.exe) handles long paths inside Strata's Python tree;
      // PowerShell 5.1 Expand-Archive silently drops deep paths.
      const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
      if (existsSync(sysTar)) {
        execFileSync(sysTar, ["-xf", archivePath, "-C", destDir], { stdio: "inherit" });
      } else {
        execFileSync(
          "powershell.exe",
          ["-NoProfile", "-Command", `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
          { stdio: "inherit" },
        );
      }
    } else {
      execFileSync("unzip", ["-oq", archivePath, "-d", destDir], { stdio: "inherit" });
    }
  } else {
    execFileSync("tar", ["-xzf", archivePath, "-C", destDir], { stdio: "inherit" });
  }
}

function findBinaryRecursive(dir, names) {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && names.includes(ent.name)) return full;
    }
  }
  return null;
}

async function main() {
  const strataPlatform = resolveStrataPlatform(rawPlatform, rawArch);
  if (!strataPlatform) {
    console.log(`[strata] skipping pre-bundle: no official Strata build for ${rawPlatform}/${rawArch}`);
    return;
  }

  console.log(`[strata] pre-bundling official Niko1221/Strata for ${strataPlatform} -> ${outDir}`);
  const [manifestRes, sumsRes] = await Promise.all([
    fetch(`${FEED_BASE}/install-manifest.txt`, { headers: { "User-Agent": "LightCode4-Strata-Bundler" } }),
    fetch(`${FEED_BASE}/SHA256SUMS.txt`, { headers: { "User-Agent": "LightCode4-Strata-Bundler" } }),
  ]);
  if (!manifestRes.ok) throw new Error(`Failed to fetch Strata install-manifest.txt (HTTP ${manifestRes.status})`);
  const manifestText = await manifestRes.text();
  const sumsMap = new Map();
  if (sumsRes.ok) {
    for (const line of (await sumsRes.text()).split(/\r?\n/)) {
      const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
      if (m) sumsMap.set(m[2].trim(), m[1].toLowerCase());
    }
  }

  let version = "";
  let controlFile = "";
  let controlSha = "";
  for (const line of manifestText.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === strataPlatform && parts.length >= 4) {
      version = parts[1];
      controlFile = parts[2];
      controlSha = parts[3].toLowerCase();
      break;
    }
  }
  if (!controlFile) throw new Error(`Strata manifest has no entry for ${strataPlatform}`);

  mkdirSync(CACHE_DIR, { recursive: true });
  const controlArchive = path.join(CACHE_DIR, controlFile);
  await downloadParallel(`${FEED_BASE}/${controlFile}`, controlArchive, controlSha, 8);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const controlDir = path.join(outDir, "control");
  extractArchive(controlArchive, controlDir);

  // Unwrap single top-level directory if present so bin/strata lives cleanly under control/
  const topItems = readdirSync(controlDir);
  if (topItems.length === 1) {
    const single = path.join(controlDir, topItems[0]);
    if (statSync(single).isDirectory() && existsSync(path.join(single, "bin"))) {
      const tmpMove = `${controlDir}.unwrap`;
      renameSync(single, tmpMove);
      rmSync(controlDir, { recursive: true, force: true });
      renameSync(tmpMove, controlDir);
    }
  }

  const exeNames = strataPlatform.startsWith("windows") ? ["strata.exe", "strata.cmd", "strata.bat"] : ["strata"];
  const binAbs = findBinaryRecursive(controlDir, exeNames);
  if (!binAbs) throw new Error(`Bundled Strata control archive missing ${exeNames.join("/")} in ${controlDir}`);
  if (!strataPlatform.startsWith("windows")) {
    try { chmodSync(binAbs, 0o755); } catch {}
  }

  const enginesBundled = [];
  if (strataPlatform === "macos-arm64") {
    const metalAssets = [
      { id: "metal", name: `strata-engine-${version}-macos-arm64-metal.tar.gz` },
      { id: "glimmer-metal", name: `strata-glimmer-${version}-macos-arm64-metal.tar.gz` },
    ];
    for (const asset of metalAssets) {
      const sha = sumsMap.get(asset.name);
      const cached = path.join(CACHE_DIR, asset.name);
      try {
        await downloadParallel(`${FEED_BASE}/${asset.name}`, cached, sha, 4);
        extractArchive(cached, path.join(outDir, "engines", asset.id));
        enginesBundled.push(asset.id);
      } catch (err) {
        console.warn(`  [strata] optional engine ${asset.name} skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const manifest = {
    version,
    platform: strataPlatform,
    controlBinary: path.relative(outDir, binAbs).split(path.sep).join("/"),
    enginesBundled,
    repo: "https://github.com/Niko1221/Strata",
    license: "MIT",
    bundledAt: new Date().toISOString(),
  };
  writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`[strata] pre-bundled v${version} (${strataPlatform}, bin=${manifest.controlBinary}, engines=[${enginesBundled.join(", ")}])`);
}

main().catch((err) => {
  console.error(`[strata] bundle failed: ${err instanceof Error ? err.message : String(err)}`);
  if (!optional) process.exit(1);
});
