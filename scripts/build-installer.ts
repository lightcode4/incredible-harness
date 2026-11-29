import { execFile } from "node:child_process";
import { chmod, copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const RELEASE_DIR = path.join(ROOT, "release");
const APP_NAME = "LightCode4";
const DISPLAY_NAME = "LightCode⁴";
const VERSION = "1.0.0";
const ARCH = process.arch === "arm64" ? "arm64" : "x64";

const APP_DIR = path.join(RELEASE_DIR, `${APP_NAME}.app`);
const CONTENTS = path.join(APP_DIR, "Contents");
const MACOS_DIR = path.join(CONTENTS, "MacOS");
const RESOURCES_DIR = path.join(CONTENTS, "Resources");

function run(cmd: string, args: string[], cwd = ROOT): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || err.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Pure-TS Retina macOS `.icns` builder wrapping a 1024x1024 PNG inside an `'ic10'` chunk.
 * Works 100% offline with zero external ImageIO / iconutil dependencies.
 */
function buildIcnsFrom1024Png(pngBytes: Uint8Array): Buffer {
  const chunkLen = 8 + pngBytes.length;
  const totalLen = 8 + chunkLen;
  const out = Buffer.alloc(totalLen);
  out.write("icns", 0, 4, "ascii");
  out.writeUInt32BE(totalLen, 4);
  out.write("ic10", 8, 4, "ascii");
  out.writeUInt32BE(chunkLen, 12);
  Buffer.from(pngBytes).copy(out, 16);
  return out;
}

async function main(): Promise<void> {
  console.log(`Building ${DISPLAY_NAME} v${VERSION} (${ARCH}) macOS Installer...`);

  await rm(RELEASE_DIR, { recursive: true, force: true });
  await mkdir(MACOS_DIR, { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "ui"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "assets"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "vendor", "fonts"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "extensions"), { recursive: true });

  // 1. Compile standalone native engine binary directly into Contents/MacOS/lightcode-engine
  const bunBin = process.execPath.includes("bun") ? process.execPath : "bun";
  const engineOut = path.join(MACOS_DIR, "lightcode-engine");
  console.log("  [1/6] Compiling standalone native engine...");
  await run(bunBin, [
    "build",
    "--compile",
    "--external",
    "playwright-core",
    "src/cli.ts",
    "--outfile",
    engineOut,
  ]);
  await chmod(engineOut, 0o755);

  // 2. Copy UI, Logos, Offline Vendor Bundle, and Chrome Bridge Extension into Contents/Resources
  console.log("  [2/6] Bundling offline UI, logos, vendor libraries & Chrome extension...");
  await copyFile(
    path.join(ROOT, "src", "ui", "dashboard.html"),
    path.join(RESOURCES_DIR, "ui", "dashboard.html"),
  );
  await copyFile(
    path.join(ROOT, "assets", "lightcode4-logo.png"),
    path.join(RESOURCES_DIR, "assets", "lightcode4-logo.png"),
  );
  await copyFile(
    path.join(ROOT, "assets", "lightcode4-logo-dark.svg"),
    path.join(RESOURCES_DIR, "assets", "lightcode4-logo-dark.svg"),
  );

  const nm = path.join(ROOT, "node_modules");
  const vendorCopies: Array<[string, string]> = [
    [path.join(nm, "@xterm", "xterm", "lib", "xterm.js"), path.join(RESOURCES_DIR, "vendor", "xterm.js")],
    [path.join(nm, "@xterm", "xterm", "css", "xterm.css"), path.join(RESOURCES_DIR, "vendor", "xterm.css")],
    [path.join(nm, "@xterm", "addon-fit", "lib", "addon-fit.js"), path.join(RESOURCES_DIR, "vendor", "xterm-addon-fit.js")],
    [path.join(nm, "katex", "dist", "katex.min.js"), path.join(RESOURCES_DIR, "vendor", "katex.min.js")],
    [path.join(nm, "katex", "dist", "katex.min.css"), path.join(RESOURCES_DIR, "vendor", "katex.min.css")],
    [path.join(nm, "mermaid", "dist", "mermaid.min.js"), path.join(RESOURCES_DIR, "vendor", "mermaid.min.js")],
    [path.join(nm, "echarts", "dist", "echarts.min.js"), path.join(RESOURCES_DIR, "vendor", "echarts.min.js")],
  ];
  for (const [src, dst] of vendorCopies) {
    await copyFile(src, dst);
  }
  await cp(path.join(nm, "katex", "dist", "fonts"), path.join(RESOURCES_DIR, "vendor", "fonts"), {
    recursive: true,
  });
  await cp(
    path.join(ROOT, "extensions", "chrome-bridge"),
    path.join(RESOURCES_DIR, "extensions", "chrome-bridge"),
    { recursive: true },
  );

  // 3. Build Retina macOS AppIcon.icns from assets/lightcode4-logo.png
  console.log("  [3/6] Generating Retina AppIcon.icns...");
  const logoPng = await readFile(path.join(ROOT, "assets", "lightcode4-logo.png"));
  const icnsBuf = buildIcnsFrom1024Png(logoPng);
  await writeFile(path.join(RESOURCES_DIR, "AppIcon.icns"), icnsBuf);

  // 4. Write Info.plist + Native App Launcher Script
  console.log("  [4/6] Writing Info.plist & macOS App launcher...");
  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.lightcode4.studio</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${DISPLAY_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
</dict>
</plist>
`;
  await writeFile(path.join(CONTENTS, "Info.plist"), infoPlist, "utf8");

  const launcherScript = `#!/bin/bash
set -euo pipefail

APP_MACOS_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_CONTENTS_DIR="$(cd "$APP_MACOS_DIR/.." && pwd)"
RESOURCES_DIR="$APP_CONTENTS_DIR/Resources"
ENGINE="$APP_MACOS_DIR/lightcode-engine"
PORT="\${LIGHTCODE_PORT:-4310}"
HOST="\${LIGHTCODE_HOST:-127.0.0.1}"
URL="http://\${HOST}:\${PORT}"
LOG_DIR="$HOME/Library/Logs"
LOG_FILE="$LOG_DIR/LightCode4.log"
mkdir -p "$LOG_DIR"

export LIGHTCODE_RESOURCES_DIR="$RESOURCES_DIR"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"

# Pick last workspace or default to $HOME
DEFAULT_WS="$HOME"
if [ -d "$HOME/Projects" ]; then
  DEFAULT_WS="$HOME/Projects"
fi
WS="\${LIGHTCODE_WORKSPACE:-$DEFAULT_WS}"

# Start engine if not already listening on port
if ! curl -fsS --max-time 1 "$URL/api/providers" >/dev/null 2>&1; then
  nohup "$ENGINE" ui --workspace "$WS" --host "$HOST" --port "$PORT" >>"$LOG_FILE" 2>&1 </dev/null &
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 1 "$URL/api/providers" >/dev/null 2>&1; then
      break
    fi
    sleep 0.15
  done
fi

# Open in a clean standalone desktop app window if Chrome/Brave/Edge is installed, else default browser
if [ -d "/Applications/Google Chrome.app" ]; then
  open -na "Google Chrome" --args --app="$URL"
elif [ -d "/Applications/Brave Browser.app" ]; then
  open -na "Brave Browser" --args --app="$URL"
elif [ -d "/Applications/Microsoft Edge.app" ]; then
  open -na "Microsoft Edge" --args --app="$URL"
else
  open "$URL"
fi
`;
  const launcherPath = path.join(MACOS_DIR, APP_NAME);
  await writeFile(launcherPath, launcherScript, "utf8");
  await chmod(launcherPath, 0o755);

  // Ad-hoc sign the .app bundle so macOS Gatekeeper accepts local launch cleanly
  try {
    await run("codesign", ["--force", "--deep", "--sign", "-", APP_DIR]);
  } catch {
    // Non-fatal if codesign is unavailable inside a restricted environment
  }

  // 5. Build Guided macOS .pkg Installer (installs LightCode4.app -> /Applications + CLI wrapper)
  console.log("  [5/6] Building macOS .pkg installer...");
  const pkgRoot = path.join(RELEASE_DIR, "_pkgroot");
  const pkgScripts = path.join(RELEASE_DIR, "_pkgscripts");
  await mkdir(path.join(pkgRoot, "Applications"), { recursive: true });
  await mkdir(pkgScripts, { recursive: true });
  await cp(APP_DIR, path.join(pkgRoot, "Applications", `${APP_NAME}.app`), { recursive: true });

  const postinstall = `#!/bin/bash
set -e
mkdir -p /usr/local/bin
cat << 'EOF' > /usr/local/bin/lightcode
#!/bin/bash
export LIGHTCODE_RESOURCES_DIR="/Applications/LightCode4.app/Contents/Resources"
exec "/Applications/LightCode4.app/Contents/MacOS/lightcode-engine" "$@"
EOF
chmod 755 /usr/local/bin/lightcode
exit 0
`;
  const postinstallPath = path.join(pkgScripts, "postinstall");
  await writeFile(postinstallPath, postinstall, "utf8");
  await chmod(postinstallPath, 0o755);

  const pkgOut = path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-${ARCH}.pkg`);
  try {
    await run("pkgbuild", [
      "--root",
      pkgRoot,
      "--scripts",
      pkgScripts,
      "--identifier",
      "dev.lightcode4.studio",
      "--version",
      VERSION,
      "--install-location",
      "/",
      pkgOut,
    ]);
    console.log(`    Created: ${pkgOut}`);
  } catch (err) {
    console.warn(`    Skipped .pkg (${err instanceof Error ? err.message : String(err)})`);
  }

  // 6. Build Drag-to-Applications macOS .dmg Disk Image
  console.log("  [6/6] Building macOS .dmg installer...");
  const dmgStage = path.join(RELEASE_DIR, "_dmgstage");
  await mkdir(dmgStage, { recursive: true });
  await cp(APP_DIR, path.join(dmgStage, `${APP_NAME}.app`), { recursive: true });
  await symlink("/Applications", path.join(dmgStage, "Applications"));

  const installCliCmd = `#!/bin/bash
set -e
TARGET_BIN="$HOME/.local/bin"
if [ -w "/usr/local/bin" ]; then
  TARGET_BIN="/usr/local/bin"
fi
mkdir -p "$TARGET_BIN"
cat << 'EOF' > "$TARGET_BIN/lightcode"
#!/bin/bash
export LIGHTCODE_RESOURCES_DIR="/Applications/LightCode4.app/Contents/Resources"
exec "/Applications/LightCode4.app/Contents/MacOS/lightcode-engine" "$@"
EOF
chmod 755 "$TARGET_BIN/lightcode"
echo ""
echo "Installed LightCode4 CLI to: $TARGET_BIN/lightcode"
echo "Run 'lightcode ui' or 'lightcode chat' from any terminal."
echo ""
read -p "Press Enter to close..."
`;
  const cliCmdPath = path.join(dmgStage, "Install CLI (lightcode).command");
  await writeFile(cliCmdPath, installCliCmd, "utf8");
  await chmod(cliCmdPath, 0o755);

  await writeFile(
    path.join(dmgStage, "README.txt"),
    [
      `LightCode⁴ v${VERSION} — A little light. A lot of possibility.`,
      "",
      "How to install:",
      "1. Drag LightCode4.app into the Applications folder.",
      "2. Double-click LightCode4 in Applications to launch.",
      "3. (Optional) Double-click 'Install CLI (lightcode).command' to use 'lightcode' in Terminal.",
      "",
      "If macOS asks about an unidentified developer on first launch:",
      "Right-click LightCode4.app -> Open -> Open.",
      "",
    ].join("\n"),
    "utf8",
  );

  const dmgOut = path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-${ARCH}.dmg`);
  await run("hdiutil", [
    "create",
    "-volname",
    "LightCode4 Installer",
    "-srcfolder",
    dmgStage,
    "-ov",
    "-format",
    "UDZO",
    dmgOut,
  ]);
  console.log(`    Created: ${dmgOut}`);

  // Clean up temporary staging folders
  await rm(pkgRoot, { recursive: true, force: true });
  await rm(pkgScripts, { recursive: true, force: true });
  await rm(dmgStage, { recursive: true, force: true });

  console.log("\nDone! Release artifacts ready in:", RELEASE_DIR);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
