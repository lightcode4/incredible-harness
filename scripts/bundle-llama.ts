/**
 * Fetches (and caches under `.cache/`) the llama.cpp `llama-server` runtime and the default
 * offline GGUF model that the macOS and Windows installers ship inside their resources folder.
 *
 * Layout written into `<resources>`:
 *   llama/llama-server[.exe] + companion shared libraries
 *   models/<default model>.gguf
 */
import { execFile } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { findLlamaCppReleaseAsset } from "../src/agent/providers/llamacpp-runtime.ts";
import { CURATED_GGUF_MODELS } from "../src/agent/providers/downloader.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const CACHE_DIR = path.join(ROOT, ".cache");

/**
 * Default model shipped in the installers. Kept under ~1.2 GB so the Windows NSIS setup
 * stays below its 2 GB installer limit. Override with LIGHTCODE_BUNDLED_MODEL=<curated id>.
 */
export const BUNDLED_MODEL_ID = process.env.LIGHTCODE_BUNDLED_MODEL || "qwen2.5-coder-1.5b";

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024 }, (err, _out, stderr) =>
      err ? reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || err.message}`)) : resolve(),
    );
  });
}

async function download(url: string, dest: string, label: string): Promise<void> {
  const res = await fetch(url, { headers: { "User-Agent": "LightCode4-Build" }, redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`Download failed for ${label} (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length") || 0);
  let done = 0;
  let lastPct = -1;
  const reader = res.body.getReader();
  const src = new Readable({
    async read() {
      const { done: end, value } = await reader.read();
      if (end) return void this.push(null);
      done += value.byteLength;
      const pct = total ? Math.floor((done / total) * 100) : -1;
      if (pct >= 0 && pct % 10 === 0 && pct !== lastPct) {
        lastPct = pct;
        console.log(`      ${label}: ${pct}% (${Math.round(done / 1048576)} MB)`);
      }
      this.push(Buffer.from(value));
    },
  });
  const tmp = `${dest}.part`;
  await pipeline(src, createWriteStream(tmp));
  if (total && (await stat(tmp)).size !== total) throw new Error(`Incomplete download for ${label}`);
  await rename(tmp, dest);
}

async function collectRuntimeFiles(dir: string, exe: string): Promise<string[]> {
  const out: string[] = [];
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await collectRuntimeFiles(full, exe)));
    else if (ent.name === exe || /\.(dylib|dll|so(\.\d+)*|metal)$/i.test(ent.name)) out.push(full);
  }
  return out;
}

/** Ensures a cached llama.cpp runtime for the target and copies it to `<resourcesDir>/llama`. */
export async function bundleLlamaRuntime(
  resourcesDir: string,
  target: { platform: "darwin" | "win32"; arch: string },
): Promise<string> {
  const exe = target.platform === "win32" ? "llama-server.exe" : "llama-server";
  const cacheDir = path.join(CACHE_DIR, "llama-cpp", `${target.platform}-${target.arch}`);
  const stampPath = path.join(cacheDir, "release.txt");

  if (!existsSync(path.join(cacheDir, exe))) {
    const found = await findLlamaCppReleaseAsset({ platform: target.platform, arch: target.arch });
    if (!found) throw new Error(`No prebuilt llama.cpp for ${target.platform}/${target.arch}`);
    console.log(`    Downloading llama.cpp ${found.tag} (${found.asset.name})...`);
    const tmp = path.join(CACHE_DIR, `llama-dl-${Date.now()}`);
    const extract = path.join(tmp, "x");
    await mkdir(extract, { recursive: true });
    try {
      const archive = path.join(tmp, found.asset.name);
      await download(found.asset.browser_download_url, archive, found.asset.name);
      if (/\.zip$/i.test(archive)) {
        // Windows runners have no `unzip`; bsdtar (`tar`) extracts .zip there.
        if (process.platform === "win32") await run("tar", ["-xf", archive, "-C", extract]);
        else await run("unzip", ["-oq", archive, "-d", extract]);
      } else await run("tar", ["-xzf", archive, "-C", extract]);
      const files = await collectRuntimeFiles(extract, exe);
      if (!files.some((f) => path.basename(f) === exe)) throw new Error(`${found.asset.name} has no ${exe}`);
      await rm(cacheDir, { recursive: true, force: true });
      await mkdir(cacheDir, { recursive: true });
      for (const f of files) await copyFile(f, path.join(cacheDir, path.basename(f)));
      await writeFile(stampPath, `${found.tag ?? "unknown"}\n${found.asset.name}\n`, "utf8");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  const outDir = path.join(resourcesDir, "llama");
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  for (const name of await readdir(cacheDir)) {
    if (name === "release.txt") continue;
    await copyFile(path.join(cacheDir, name), path.join(outDir, name));
    if (target.platform !== "win32") await chmod(path.join(outDir, name), 0o755);
  }
  const tag = existsSync(stampPath) ? (await readFile(stampPath, "utf8")).split("\n")[0] : "cached";
  return tag || "cached";
}

/** Ensures the default GGUF model is cached and copies it to `<resourcesDir>/models`. */
export async function bundleDefaultModel(resourcesDir: string): Promise<{ filename: string; sizeBytes: number }> {
  const model = CURATED_GGUF_MODELS.find((m) => m.id === BUNDLED_MODEL_ID);
  if (!model) throw new Error(`Unknown bundled model id: ${BUNDLED_MODEL_ID}`);
  const cacheDir = path.join(CACHE_DIR, "models");
  const cached = path.join(cacheDir, model.filename);
  if (!existsSync(cached)) {
    await mkdir(cacheDir, { recursive: true });
    console.log(`    Downloading default model ${model.name} (${model.sizeLabel})...`);
    await download(model.url, cached, model.filename);
  }
  const outDir = path.join(resourcesDir, "models");
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await copyFile(cached, path.join(outDir, model.filename));
  return { filename: model.filename, sizeBytes: (await stat(cached)).size };
}
