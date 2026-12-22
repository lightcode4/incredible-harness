// Prepares the Electron payload: compiles the self-contained LightCode4 engine for the
// target platform and assembles the resources folder (UI, vendor libs, ffmpeg, extensions)
// that the engine reads at runtime. Run by the dist:* scripts before electron-builder.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DESKTOP, "..");
const ENGINE_DIR = path.join(DESKTOP, "engine");
const RES_DIR = path.join(DESKTOP, "engine-resources");

const arg = (process.argv.find((a) => a.startsWith("--platform=")) || "--platform=current").split("=")[1];
const platform = arg === "mac" ? "mac" : arg === "win" ? "win" : arg === "linux" ? "linux" : "current";

function bunTarget() {
  if (platform === "win") return "bun-windows-x64";
  if (platform === "mac") return process.arch === "arm64" ? "bun-darwin-arm64" : "bun-darwin-x64";
  if (platform === "linux") return "bun-linux-x64";
  return null; // current host
}

function engineName() {
  return platform === "win" ? "lightcode.exe" : "lightcode-engine";
}

function compileEngine() {
  console.log("[ui] running scripts/embed-ui.mjs integrity gate...");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "embed-ui.mjs")], { cwd: ROOT, stdio: "inherit" });
  rmSync(ENGINE_DIR, { recursive: true, force: true });
  mkdirSync(ENGINE_DIR, { recursive: true });
  const out = path.join(ENGINE_DIR, engineName());
  const args = ["build", "--compile"];
  const target = bunTarget();
  if (target) args.push(`--target=${target}`);
  args.push("--external", "playwright-core", path.join(ROOT, "src", "cli.ts"), "--outfile", out);
  console.log(`[engine] bun ${args.join(" ")}`);
  execFileSync("bun", args, { cwd: ROOT, stdio: "inherit" });
}

function assembleResources() {
  rmSync(RES_DIR, { recursive: true, force: true });
  for (const d of ["ui", "assets", "vendor", "vendor/fonts", "extensions", "bin"]) {
    mkdirSync(path.join(RES_DIR, d), { recursive: true });
  }

  copyFileSync(path.join(ROOT, "src", "ui", "dashboard.html"), path.join(RES_DIR, "ui", "dashboard.html"));
  for (const a of ["lightcode4-logo.png", "lightcode4-logo-dark.svg", "lightcode4.ico"]) {
    const src = path.join(ROOT, "assets", a);
    if (existsSync(src)) copyFileSync(src, path.join(RES_DIR, "assets", a));
  }

  const nm = path.join(ROOT, "node_modules");
  const vendor = [
    ["@xterm/xterm/lib/xterm.js", "xterm.js"],
    ["@xterm/xterm/css/xterm.css", "xterm.css"],
    ["@xterm/addon-fit/lib/addon-fit.js", "xterm-addon-fit.js"],
    ["katex/dist/katex.min.js", "katex.min.js"],
    ["katex/dist/katex.min.css", "katex.min.css"],
    ["mermaid/dist/mermaid.min.js", "mermaid.min.js"],
    ["echarts/dist/echarts.min.js", "echarts.min.js"],
    ["@openuidev/browser-bundle/dist/openui-bundle.min.js", "openui-bundle.min.js"],
    ["@openuidev/browser-bundle/dist/openui-styles.css", "openui-styles.css"],
  ];
  for (const [rel, dst] of vendor) {
    const src = path.join(nm, rel);
    if (existsSync(src)) copyFileSync(src, path.join(RES_DIR, "vendor", dst));
    else console.warn(`[resources] missing vendor file: ${rel}`);
  }
  const fonts = path.join(nm, "katex", "dist", "fonts");
  if (existsSync(fonts)) cpSync(fonts, path.join(RES_DIR, "vendor", "fonts"), { recursive: true });
  const ext = path.join(ROOT, "extensions", "chrome-bridge");
  if (existsSync(ext)) cpSync(ext, path.join(RES_DIR, "extensions", "chrome-bridge"), { recursive: true });

  // ffmpeg/ffprobe are optional; copy if a prior installer build left matching platform binaries.
  const ffSrc =
    platform === "win"
      ? path.join(ROOT, "release", "LightCode4-win-x64", "resources", "bin")
      : platform === "linux"
        ? path.join(ROOT, "release", "LightCode4-linux-x64", "resources", "bin")
        : path.join(ROOT, "release", "LightCode4.app", "Contents", "Resources", "bin");
  if (existsSync(ffSrc)) {
    cpSync(ffSrc, path.join(RES_DIR, "bin"), { recursive: true });
    console.log("[resources] bundled ffmpeg/ffprobe");
  } else {
    console.warn("[resources] ffmpeg not found (media features will be limited)");
  }

  // Pre-bundle official Strata MoE Control (+ Metal engines on macOS arm64) from github.com/Niko1221/Strata.
  // Skips gracefully if building offline (--skip-strata) or on unsupported arch (macOS Intel x64).
  if (!process.argv.includes("--skip-strata") && process.env.LIGHTCODE_SKIP_STRATA !== "1") {
    try {
      console.log(`[resources] pre-bundling official Strata engine for ${platform}...`);
      execFileSync(
        process.execPath,
        [
          path.join(ROOT, "scripts", "bundle-strata.mjs"),
          `--platform=${platform}`,
          `--arch=${process.arch}`,
          `--out=${path.join(RES_DIR, "strata")}`,
          "--optional",
        ],
        { cwd: ROOT, stdio: "inherit" },
      );
    } catch (err) {
      console.warn(`[resources] Strata pre-bundle skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`[resources] assembled at ${RES_DIR}`);
}

compileEngine();
assembleResources();
console.log(`[done] engine=${engineName()} platform=${platform}`);
