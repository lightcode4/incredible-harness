import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { chmod, copyFile, cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { installFfmpegRuntime } from "../src/agent/ffmpeg-runtime.ts";
import { bundleLlamaRuntime } from "./bundle-llama.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const RELEASE_DIR = path.join(ROOT, "release");
const APP_NAME = "LightCode4";
const DISPLAY_NAME = "LightCode⁴";
const PKG_JSON = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version?: string };
const VERSION = PKG_JSON.version || "1.0.0-alpha.1";
const BUNDLE_VERSION = VERSION.replace(/-.*$/, "") || "1.0.0";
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

  await mkdir(RELEASE_DIR, { recursive: true });
  await rm(APP_DIR, { recursive: true, force: true });
  await rm(path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-${ARCH}.pkg`), { force: true });
  await rm(path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-${ARCH}.dmg`), { force: true });
  await mkdir(MACOS_DIR, { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "ui"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "assets"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "vendor", "fonts"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "extensions"), { recursive: true });
  await mkdir(path.join(RESOURCES_DIR, "bin"), { recursive: true });

  // 1. Compile standalone native engine binary directly into Contents/MacOS/lightcode-engine
  const bunBin = process.execPath.includes("bun") ? process.execPath : "bun";
  const engineOut = path.join(MACOS_DIR, "lightcode-engine");
  console.log("  [1/6] Compiling standalone native engine...");
  // The engine carries a copy of the dashboard so it also works as a lone binary;
  // Resources/ui is still shipped next to it, and disk wins at runtime.
  const embed = await run(process.execPath, ["scripts/embed-ui.mjs"]);
  if (embed.stdout.trim()) console.log(embed.stdout.trim());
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
    [path.join(nm, "@openuidev", "browser-bundle", "dist", "openui-bundle.min.js"), path.join(RESOURCES_DIR, "vendor", "openui-bundle.min.js")],
    [path.join(nm, "@openuidev", "browser-bundle", "dist", "openui-styles.css"), path.join(RESOURCES_DIR, "vendor", "openui-styles.css")],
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

  // Bundle static zero-dependency macOS ffmpeg + ffprobe into Contents/Resources/bin/
  const ffCacheDir = path.join(ROOT, ".cache", "ffmpeg-static", `darwin-${ARCH}`);
  const cachedFf = path.join(ffCacheDir, "ffmpeg");
  const cachedFp = path.join(ffCacheDir, "ffprobe");
  if (!existsSync(cachedFf) || !existsSync(cachedFp)) {
    console.log(`    Downloading static macOS (${ARCH}) ffmpeg + ffprobe to cache...`);
    await installFfmpegRuntime({
      targetDir: ffCacheDir,
      platform: "darwin",
      arch: ARCH,
    });
  }
  await copyFile(cachedFf, path.join(RESOURCES_DIR, "bin", "ffmpeg"));
  await copyFile(cachedFp, path.join(RESOURCES_DIR, "bin", "ffprobe"));
  await chmod(path.join(RESOURCES_DIR, "bin", "ffmpeg"), 0o755);
  await chmod(path.join(RESOURCES_DIR, "bin", "ffprobe"), 0o755);

  // Bundle llama.cpp (llama-server + Metal dylibs)
  console.log("    Bundling llama.cpp runtime (no AI model is included)...");
  const llamaTag = await bundleLlamaRuntime(RESOURCES_DIR, { platform: "darwin", arch: ARCH });
  console.log(`    llama.cpp ${llamaTag}`);

  // 3. Build Retina macOS AppIcon.icns from assets/lightcode4-logo.png
  console.log("  [3/6] Generating Retina AppIcon.icns...");
  const logoPng = await readFile(path.join(ROOT, "assets", "lightcode4-logo.png"));
  const icnsBuf = buildIcnsFrom1024Png(logoPng);
  await writeFile(path.join(RESOURCES_DIR, "AppIcon.icns"), icnsBuf);

  // 4. Write Info.plist + Compile Real Native macOS Cocoa/WKWebView Desktop App Binary
  console.log("  [4/6] Writing Info.plist & compiling native macOS Cocoa app (swiftc)...");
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
  <string>${BUNDLE_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
  await writeFile(path.join(CONTENTS, "Info.plist"), infoPlist, "utf8");

  const nativeBinOut = path.join(MACOS_DIR, APP_NAME);
  await run("/usr/bin/swiftc", [
    "-O",
    path.join(ROOT, "native", "LightCode4App.swift"),
    "-framework",
    "Cocoa",
    "-framework",
    "WebKit",
    "-o",
    nativeBinOut,
  ]);
  await chmod(nativeBinOut, 0o755);

  // Ad-hoc sign the .app bundle so macOS Gatekeeper accepts local launch cleanly
  // (sign the bundled llama.cpp executables/dylibs first: --deep skips Contents/Resources)
  try {
    const llamaDir = path.join(RESOURCES_DIR, "llama");
    for (const name of await readdir(llamaDir)) {
      await run("codesign", ["--force", "--sign", "-", path.join(llamaDir, name)]).catch(() => {});
    }
  } catch {
    // Non-fatal
  }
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
      BUNDLE_VERSION,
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
      "The llama.cpp engine is included; download a local model from the Models page to run offline.",
      "",
      "If macOS asks about an unidentified developer on first launch:",
      "Right-click LightCode4.app -> Open -> Open.",
      "",
    ].join("\n"),
    "utf8",
  );

  // Gidifix-branded drag-to-install window: dark background art + volume icon.
  const volName = "LightCode4";
  const bgDir = path.join(dmgStage, ".background");
  await mkdir(bgDir, { recursive: true });
  await copyFile(path.join(ROOT, "assets", "gidifix-dmg-background.png"), path.join(bgDir, "background.png"));
  await copyFile(path.join(ROOT, "assets", "gidifix.icns"), path.join(dmgStage, ".VolumeIcon.icns"));

  const dmgOut = path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-${ARCH}.dmg`);

  async function buildBrandedDmg(): Promise<void> {
    const rwDmg = path.join(RELEASE_DIR, "_rw.dmg");
    const mount = `/Volumes/${volName}`;
    await rm(rwDmg, { force: true });
    await run("hdiutil", ["detach", mount, "-force"]).catch(() => {});
    await run("hdiutil", [
      "create", "-volname", volName, "-srcfolder", dmgStage,
      "-ov", "-format", "UDRW", "-fs", "HFS+", rwDmg,
    ]);
    await run("hdiutil", ["attach", rwDmg, "-readwrite", "-noverify", "-noautoopen"]);
    try {
      await run("SetFile", ["-a", "C", mount]).catch(() => {});
      const osa = `
tell application "Finder"
  tell disk "${volName}"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {200, 120, 900, 600}
    set theVO to the icon view options of container window
    set arrangement of theVO to not arranged
    set icon size of theVO to 112
    set text size of theVO to 12
    set background picture of theVO to file ".background:background.png"
    set position of item "${APP_NAME}.app" of container window to {170, 206}
    set position of item "Applications" of container window to {530, 206}
    set position of item "README.txt" of container window to {120, 452}
    set position of item "Install CLI (lightcode).command" of container window to {580, 452}
    update without registering applications
    delay 1
    close
  end tell
end tell`;
      await run("osascript", ["-e", osa]);
      await run("sync", []).catch(() => {});
    } finally {
      await run("hdiutil", ["detach", mount]).catch(async () => {
        await run("hdiutil", ["detach", mount, "-force"]).catch(() => {});
      });
    }
    await rm(dmgOut, { force: true });
    await run("hdiutil", ["convert", rwDmg, "-format", "UDZO", "-imagekey", "zlib-level=9", "-o", dmgOut]);
    await rm(rwDmg, { force: true });
  }

  try {
    await buildBrandedDmg();
    console.log(`    Created (branded window): ${dmgOut}`);
  } catch (err) {
    // Headless/CI without Finder scripting: fall back to a plain compressed image.
    console.warn(`    Branded DMG theming unavailable (${err instanceof Error ? err.message : String(err)}); building plain .dmg`);
    await run("hdiutil", ["create", "-volname", volName, "-srcfolder", dmgStage, "-ov", "-format", "UDZO", dmgOut]);
    console.log(`    Created: ${dmgOut}`);
  }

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
