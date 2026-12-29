import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installFfmpegRuntime } from "../src/agent/ffmpeg-runtime.ts";
import { bundleLlamaRuntime } from "./bundle-llama.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const RELEASE_DIR = path.join(ROOT, "release");
const APP_NAME = "LightCode4";
const DISPLAY_NAME = "LightCode⁴";
const PKG_JSON = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version?: string };
const VERSION = PKG_JSON.version || "1.0.0-alpha.3";

function toWinNumericVersion(semver: string): string {
  const m = semver.match(/^(\d+)\.(\d+)\.(\d+)(?:-[a-zA-Z]+\.(\d+))?/);
  if (!m) return "1.0.0.0";
  return `${m[1]}.${m[2]}.${m[3]}.${m[4] ?? "0"}`;
}

const WIN_VERSION = toWinNumericVersion(VERSION);

function run(cmd: string, args: string[], cwd = ROOT): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (process.platform !== "win32") {
      // macOS/Linux Homebrew makensis 3.x throws std::bad_alloc in Unicode True mode if LC_ALL/LANG is unset or "C"
      if (!env.LC_ALL || env.LC_ALL === "C" || env.LC_ALL === "POSIX") env.LC_ALL = "en_US.UTF-8";
      if (!env.LANG || env.LANG === "C" || env.LANG === "POSIX") env.LANG = "en_US.UTF-8";
    }
    execFile(cmd, args, { cwd, env, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || err.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Converts a 32-bit BMP file produced by macOS `sips -s format bmp` into a standard
 * Windows ICO DIB image payload (40-byte BITMAPINFOHEADER with 2x height, bottom-up
 * 32-bit BGRA pixel rows, plus 1bpp AND mask). Required by NSIS & Windows shell for
 * classic icon sizes (16/32/48/64px), while 256px uses standard Vista+ PNG-in-ICO.
 */
function bmp32ToIcoDib(bmp: Buffer, size: number): Buffer {
  const pixelOffset = bmp.readUInt32LE(10);
  const rawHeight = bmp.readInt32LE(22);
  const isTopDown = rawHeight < 0;
  const rowBytes = size * 4;
  const xorSize = rowBytes * size;
  const andRowBytes = Math.ceil(size / 32) * 4;
  const andSize = andRowBytes * size;

  const dib = Buffer.alloc(40 + xorSize + andSize);
  // BITMAPINFOHEADER (40 bytes)
  dib.writeUInt32LE(40, 0); // biSize
  dib.writeInt32LE(size, 4); // biWidth
  dib.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  dib.writeUInt16LE(1, 12); // biPlanes
  dib.writeUInt16LE(32, 14); // biBitCount
  dib.writeUInt32LE(0, 16); // biCompression = BI_RGB
  dib.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

  // Write bottom-up BGRA rows
  for (let y = 0; y < size; y++) {
    const srcRow = isTopDown ? size - 1 - y : y;
    const srcStart = pixelOffset + srcRow * rowBytes;
    const dstStart = 40 + y * rowBytes;
    bmp.copy(dib, dstStart, srcStart, srcStart + rowBytes);
  }
  // Build 1bpp AND mask from alpha channel (alpha == 0 => transparent bit 1)
  for (let y = 0; y < size; y++) {
    const xorRowStart = 40 + y * rowBytes;
    const andRowStart = 40 + xorSize + y * andRowBytes;
    for (let x = 0; x < size; x++) {
      const alpha = dib[xorRowStart + x * 4 + 3] ?? 255;
      if (alpha === 0) {
        dib[andRowStart + (x >> 3)]! |= 0x80 >> (x & 7);
      }
    }
  }
  return dib;
}

/**
 * Pure-TS multi-resolution Windows `.ico` builder (32-bit DIB for 16..64px + PNG for 256px).
 * Compatible with Windows Explorer, Start Menu, Desktop shortcuts, and NSIS makensis 3.x.
 */
function buildIcoFromFrames(frames: Array<{ size: number; data: Buffer }>): Buffer {
  const count = frames.length;
  const headerSize = 6 + count * 16;
  let totalSize = headerSize;
  for (const f of frames) totalSize += f.data.length;

  const out = Buffer.alloc(totalSize);
  // ICONDIR header
  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type = 1 (ICO)
  out.writeUInt16LE(count, 4); // image count

  let offset = headerSize;
  for (let i = 0; i < count; i++) {
    const f = frames[i]!;
    const entryOffset = 6 + i * 16;
    const dimByte = f.size >= 256 ? 0 : f.size;
    out.writeUInt8(dimByte, entryOffset + 0); // width (0 = 256)
    out.writeUInt8(dimByte, entryOffset + 1); // height (0 = 256)
    out.writeUInt8(0, entryOffset + 2); // color palette
    out.writeUInt8(0, entryOffset + 3); // reserved
    out.writeUInt16LE(1, entryOffset + 4); // color planes
    out.writeUInt16LE(32, entryOffset + 6); // bits per pixel
    out.writeUInt32LE(f.data.length, entryOffset + 8); // bytes in resource
    out.writeUInt32LE(offset, entryOffset + 12); // image offset
    f.data.copy(out, offset);
    offset += f.data.length;
  }

  return out;
}

async function ensureWindowsIcon(): Promise<string> {
  const icoPath = path.join(ROOT, "assets", "lightcode4.ico");
  const logoPngPath = path.join(ROOT, "assets", "lightcode4-logo.png");

  // On macOS, generate a spec-compliant multi-size ICO (16, 32, 48, 64 DIB + 256 PNG) and persist in assets/
  if (process.platform === "darwin") {
    const dibSizes = [16, 32, 48, 64];
    const tmpDir = path.join(os.tmpdir(), `lightcode4-ico-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });
    try {
      const frames: Array<{ size: number; data: Buffer }> = [];
      for (const size of dibSizes) {
        const outBmp = path.join(tmpDir, `icon-${size}.bmp`);
        await run("sips", ["-z", String(size), String(size), "-s", "format", "bmp", logoPngPath, "--out", outBmp]);
        const bmpBuf = await readFile(outBmp);
        frames.push({ size, data: bmp32ToIcoDib(bmpBuf, size) });
      }
      const out256 = path.join(tmpDir, "icon-256.png");
      await run("sips", ["-z", "256", "256", logoPngPath, "--out", out256]);
      frames.push({ size: 256, data: await readFile(out256) });

      const icoBuf = buildIcoFromFrames(frames);
      await writeFile(icoPath, icoBuf);
      return icoPath;
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (existsSync(icoPath)) {
    return icoPath;
  }

  // Fallback on Linux/Windows if lightcode4.ico is missing: embed raw PNG
  const rawPng = await readFile(logoPngPath);
  await writeFile(icoPath, buildIcoFromFrames([{ size: 256, data: rawPng }]));
  return icoPath;
}

async function createZipArchive(sourceDir: string, zipOut: string): Promise<void> {
  await rm(zipOut, { force: true });
  const parentDir = path.dirname(sourceDir);
  const folderName = path.basename(sourceDir);

  if (process.platform === "win32") {
    await run("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${sourceDir.replace(/'/g, "''")}' -DestinationPath '${zipOut.replace(/'/g, "''")}' -Force`,
    ]);
    return;
  }

  // macOS & Linux: standard zip preserving directory root
  await run("zip", ["-rq", zipOut, folderName], parentDir);
}

async function computeDirSizeKb(dir: string): Promise<number> {
  let bytes = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      bytes += (await computeDirSizeKb(full)) * 1024;
    } else if (ent.isFile()) {
      const st = await stat(full);
      bytes += st.size;
    }
  }
  return Math.max(1, Math.ceil(bytes / 1024));
}

async function findMakensis(): Promise<string> {
  const candidates = [
    process.env.MAKENSIS,
    "makensis",
    "/opt/homebrew/bin/makensis",
    "/usr/local/bin/makensis",
    "C:\\Program Files (x86)\\NSIS\\makensis.exe",
    "C:\\Program Files\\NSIS\\makensis.exe",
  ].filter((c): c is string => Boolean(c));

  for (const bin of candidates) {
    try {
      await run(bin, ["-VERSION"]);
      return bin;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "NSIS (makensis) is required to build the standalone Windows installer .exe. " +
      "Install it with: macOS `brew install makensis`, Linux `sudo apt install nsis`, Windows `winget install NSIS.NSIS`.",
  );
}

function escapeNsisStr(s: string): string {
  return s.replace(/"/g, '$\\"');
}

async function buildStandaloneSetupExe(opts: {
  stageDir: string;
  installerIcoPath: string;
  welcomeBmpPath: string;
  headerBmpPath: string;
  setupExeOut: string;
}): Promise<void> {
  const makensis = await findMakensis();
  const estSizeKb = await computeDirSizeKb(opts.stageDir);
  const tmpNsi = path.join(os.tmpdir(), `lightcode4-setup-${Date.now()}.nsi`);
  const uninstallRegKey = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}`;

  // Convert host paths to forward-slash/native forms NSIS handles cleanly on macOS, Linux, and Windows
  const hostPath = (p: string) => (process.platform === "win32" ? p : p.replace(/\\/g, "/"));

  const nsiScript = `!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "WinMessages.nsh"

Unicode True
ManifestDPIAware true
ManifestSupportedOS all
Name "${APP_NAME}"
OutFile "${escapeNsisStr(hostPath(opts.setupExeOut))}"
InstallDir "$LOCALAPPDATA\\${APP_NAME}"
InstallDirRegKey HKCU "${uninstallRegKey}" "InstallLocation"
RequestExecutionLevel user
SetCompressor lzma
SetCompressorDictSize 8

VIProductVersion "${WIN_VERSION}"
VIAddVersionKey "ProductName" "LightCode4"
VIAddVersionKey "CompanyName" "LightCode4"
VIAddVersionKey "FileDescription" "LightCode4 v${VERSION} Setup"
VIAddVersionKey "FileVersion" "${WIN_VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (c) LightCode4"

!define MUI_ABORTWARNING
; Setup/uninstaller window icon + Gidifix brand artwork (the installed app keeps its own LightCode4 icon)
!define MUI_ICON "${escapeNsisStr(hostPath(opts.installerIcoPath))}"
!define MUI_UNICON "${escapeNsisStr(hostPath(opts.installerIcoPath))}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "${escapeNsisStr(hostPath(opts.headerBmpPath))}"
!define MUI_HEADERIMAGE_UNBITMAP "${escapeNsisStr(hostPath(opts.headerBmpPath))}"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${escapeNsisStr(hostPath(opts.welcomeBmpPath))}"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${escapeNsisStr(hostPath(opts.welcomeBmpPath))}"

!define MUI_WELCOMEPAGE_TITLE "Welcome to LightCode4 Setup"
!define MUI_WELCOMEPAGE_TEXT "This wizard will install LightCode4 v${VERSION} (Desktop App + CLI + Offline OpenUI & Docs Runtime) on your computer.$\\r$\\n$\\r$\\nNo administrator privileges are required. Click Next to continue."
!define MUI_FINISHPAGE_TITLE "LightCode4 Installed"
!define MUI_FINISHPAGE_TEXT "LightCode4 v${VERSION} has been installed.$\\r$\\n$\\r$\\nYou can launch the Desktop App from your Start Menu or Desktop, or run 'lightcode' from any new PowerShell or Terminal window."
!define MUI_FINISHPAGE_RUN "$INSTDIR\\LightCode4.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Launch LightCode4 now"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

Section "Install LightCode4" SecMain
  SectionIn RO

  ; Close any running instance cleanly so upgrades never hit file locks
  nsExec::ExecToLog '"$SYSDIR\\taskkill.exe" /F /IM LightCode4.exe'
  nsExec::ExecToLog '"$SYSDIR\\taskkill.exe" /F /IM lightcode.exe'

  SetOutPath "$INSTDIR"
  File "${escapeNsisStr(hostPath(path.join(opts.stageDir, "LightCode4.exe")))}"
  File "${escapeNsisStr(hostPath(path.join(opts.stageDir, "lightcode.exe")))}"
  File "${escapeNsisStr(hostPath(path.join(opts.stageDir, "README-Windows.txt")))}"

  ; Refresh resources directory cleanly
  RMDir /r "$INSTDIR\\resources"
  SetOutPath "$INSTDIR\\resources"
  File /r "${escapeNsisStr(hostPath(path.join(opts.stageDir, "resources")))}${process.platform === "win32" ? "\\*.*" : "/*"}"

  ; Write native uninstaller
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\\Uninstall.exe"

  ; Start Menu & Desktop shortcuts
  CreateDirectory "$SMPROGRAMS\\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\LightCode4.lnk" "$INSTDIR\\LightCode4.exe" "" "$INSTDIR\\resources\\assets\\lightcode4.ico" 0 SW_SHOWNORMAL "" "LightCode4 - Local-First AI Agent Harness & Mission Control"
  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\Uninstall LightCode4.lnk" "$INSTDIR\\Uninstall.exe" "" "$INSTDIR\\resources\\assets\\lightcode4.ico" 0
  CreateShortCut "$DESKTOP\\LightCode4.lnk" "$INSTDIR\\LightCode4.exe" "" "$INSTDIR\\resources\\assets\\lightcode4.ico" 0 SW_SHOWNORMAL "" "LightCode4 - Local-First AI Agent Harness & Mission Control"

  ; Register in Windows Apps & Features / Add or Remove Programs (per-user HKCU)
  WriteRegStr HKCU "${uninstallRegKey}" "DisplayName" "LightCode4"
  WriteRegStr HKCU "${uninstallRegKey}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${uninstallRegKey}" "Publisher" "LightCode4"
  WriteRegStr HKCU "${uninstallRegKey}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${uninstallRegKey}" "DisplayIcon" "$INSTDIR\\resources\\assets\\lightcode4.ico"
  WriteRegStr HKCU "${uninstallRegKey}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
  WriteRegStr HKCU "${uninstallRegKey}" "QuietUninstallString" '"$INSTDIR\\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${uninstallRegKey}" "NoModify" 1
  WriteRegDWORD HKCU "${uninstallRegKey}" "NoRepair" 1
  WriteRegDWORD HKCU "${uninstallRegKey}" "EstimatedSize" ${estSizeKb}

  ; Add $INSTDIR to User PATH safely (supports long PATHs > 1024 chars)
  nsExec::ExecToLog \`"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$$d = '$INSTDIR'; $$p = [Environment]::GetEnvironmentVariable('Path','User'); if (-not $$p) { $$p = '' }; $$parts = @($$p -split ';' | Where-Object { $$_ -and $$_.Trim() -ne '' }); if (-not ($$parts | Where-Object { $$_.ToLower() -eq $$d.ToLower() })) { [Environment]::SetEnvironmentVariable('Path', (($$parts + $$d) -join ';'), 'User') }"\`
  SendMessage \${HWND_BROADCAST} \${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog '"$SYSDIR\\taskkill.exe" /F /IM LightCode4.exe'
  nsExec::ExecToLog '"$SYSDIR\\taskkill.exe" /F /IM lightcode.exe'

  ; Remove shortcuts
  Delete "$DESKTOP\\LightCode4.lnk"
  Delete "$SMPROGRAMS\\${APP_NAME}\\LightCode4.lnk"
  Delete "$SMPROGRAMS\\${APP_NAME}\\Uninstall LightCode4.lnk"
  RMDir "$SMPROGRAMS\\${APP_NAME}"

  ; Remove from User PATH cleanly
  nsExec::ExecToLog \`"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$$d = '$INSTDIR'.ToLower(); $$p = [Environment]::GetEnvironmentVariable('Path','User'); if ($$p) { $$parts = @($$p -split ';' | Where-Object { $$_ -and $$_.Trim().ToLower() -ne $$d }); [Environment]::SetEnvironmentVariable('Path', ($$parts -join ';'), 'User') }"\`
  SendMessage \${HWND_BROADCAST} \${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000

  ; Remove Uninstall registry entry
  DeleteRegKey HKCU "${uninstallRegKey}"

  ; Remove application files
  Delete "$INSTDIR\\LightCode4.exe"
  Delete "$INSTDIR\\lightcode.exe"
  Delete "$INSTDIR\\README-Windows.txt"
  Delete "$INSTDIR\\Uninstall.exe"
  RMDir /r "$INSTDIR\\resources"
  RMDir "$INSTDIR"
SectionEnd
`;

  await rm(opts.setupExeOut, { force: true });
  // UTF-8 BOM guarantees NSIS parses the script cleanly in Unicode True mode across macOS, Linux, and Windows
  await writeFile(tmpNsi, "\ufeff" + nsiScript, "utf8");
  try {
    await run(makensis, ["-V2", tmpNsi]);
  } finally {
    await rm(tmpNsi, { force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  console.log(`Building ${DISPLAY_NAME} v${VERSION} (Windows x64)...`);

  const winStage = path.join(RELEASE_DIR, `${APP_NAME}-win-x64`);
  const resourcesDir = path.join(winStage, "resources");

  await rm(winStage, { recursive: true, force: true });
  await mkdir(path.join(resourcesDir, "ui"), { recursive: true });
  await mkdir(path.join(resourcesDir, "assets"), { recursive: true });
  await mkdir(path.join(resourcesDir, "vendor", "fonts"), { recursive: true });
  await mkdir(path.join(resourcesDir, "extensions"), { recursive: true });
  await mkdir(path.join(resourcesDir, "bin"), { recursive: true });

  // 1. Ensure multi-resolution Windows icon
  console.log("  [1/6] Generating Windows application icon (lightcode4.ico)...");
  const icoPath = await ensureWindowsIcon();

  // 2. Cross-compile standalone Windows x64 Desktop GUI (.exe) & CLI (.exe)
  const bunBin = process.execPath.includes("bun") ? process.execPath : "bun";
  const desktopExe = path.join(winStage, "LightCode4.exe");
  const cliExe = path.join(winStage, "lightcode.exe");
  const isWinHost = process.platform === "win32";

  // Note: Bun's PE resource flags (--windows-icon / --windows-title / etc.) only run on a Windows host
  // (e.g., native Windows or GitHub Actions windows-latest); cross-compiling from macOS/Linux still
  // builds full native x64 PE32+ executables + --windows-hide-console, and Install-LightCode4.ps1
  // applies resources/assets/lightcode4.ico to all Start Menu & Desktop shortcuts.
  const winMetaDesktop = isWinHost
    ? [
        `--windows-icon=${icoPath}`,
        `--windows-title=${APP_NAME}`,
        "--windows-publisher=LightCode4",
        `--windows-version=${WIN_VERSION}`,
        "--windows-description=LightCode4 — Local-First AI Agent Harness & Mission Control",
      ]
    : [];
  const winMetaCli = isWinHost
    ? [
        `--windows-icon=${icoPath}`,
        `--windows-title=${APP_NAME} CLI`,
        "--windows-publisher=LightCode4",
        `--windows-version=${WIN_VERSION}`,
        "--windows-description=LightCode4 Command-Line Interface & Agent Engine",
      ]
    : [];

  const embedUi = await run(process.execPath, ["scripts/embed-ui.mjs"]);
  if (embedUi.stdout.trim()) console.log(embedUi.stdout.trim());
  console.log("  [2/6] Compiling Windows Desktop App (LightCode4.exe, x64)...");
  await run(bunBin, [
    "build",
    "--compile",
    "--target=bun-windows-x64",
    "--windows-hide-console",
    ...winMetaDesktop,
    "--external",
    "playwright-core",
    "src/win-desktop.ts",
    "--outfile",
    desktopExe,
  ]);

  console.log("  [3/6] Compiling Windows CLI Engine (lightcode.exe, x64)...");
  await run(bunBin, [
    "build",
    "--compile",
    "--target=bun-windows-x64",
    ...winMetaCli,
    "--external",
    "playwright-core",
    "src/cli.ts",
    "--outfile",
    cliExe,
  ]);

  // 3. Bundle Offline UI, Logos, Vendor Libraries & Chrome Extension
  console.log("  [4/6] Bundling offline UI, vendor assets, Chrome bridge & Windows installer scripts...");
  await copyFile(path.join(ROOT, "src", "ui", "dashboard.html"), path.join(resourcesDir, "ui", "dashboard.html"));
  await copyFile(path.join(ROOT, "assets", "lightcode4-logo.png"), path.join(resourcesDir, "assets", "lightcode4-logo.png"));
  await copyFile(path.join(ROOT, "assets", "lightcode4-logo-dark.svg"), path.join(resourcesDir, "assets", "lightcode4-logo-dark.svg"));
  await copyFile(icoPath, path.join(resourcesDir, "assets", "lightcode4.ico"));

  const nm = path.join(ROOT, "node_modules");
  const vendorCopies: Array<[string, string]> = [
    [path.join(nm, "@xterm", "xterm", "lib", "xterm.js"), path.join(resourcesDir, "vendor", "xterm.js")],
    [path.join(nm, "@xterm", "xterm", "css", "xterm.css"), path.join(resourcesDir, "vendor", "xterm.css")],
    [path.join(nm, "@xterm", "addon-fit", "lib", "addon-fit.js"), path.join(resourcesDir, "vendor", "xterm-addon-fit.js")],
    [path.join(nm, "katex", "dist", "katex.min.js"), path.join(resourcesDir, "vendor", "katex.min.js")],
    [path.join(nm, "katex", "dist", "katex.min.css"), path.join(resourcesDir, "vendor", "katex.min.css")],
    [path.join(nm, "mermaid", "dist", "mermaid.min.js"), path.join(resourcesDir, "vendor", "mermaid.min.js")],
    [path.join(nm, "echarts", "dist", "echarts.min.js"), path.join(resourcesDir, "vendor", "echarts.min.js")],
    [path.join(nm, "@openuidev", "browser-bundle", "dist", "openui-bundle.min.js"), path.join(resourcesDir, "vendor", "openui-bundle.min.js")],
    [path.join(nm, "@openuidev", "browser-bundle", "dist", "openui-styles.css"), path.join(resourcesDir, "vendor", "openui-styles.css")],
  ];
  for (const [src, dst] of vendorCopies) {
    await copyFile(src, dst);
  }
  await cp(path.join(nm, "katex", "dist", "fonts"), path.join(resourcesDir, "vendor", "fonts"), { recursive: true });
  await cp(path.join(ROOT, "extensions", "chrome-bridge"), path.join(resourcesDir, "extensions", "chrome-bridge"), {
    recursive: true,
  });

  // Bundle static zero-dependency Windows x64 ffmpeg.exe + ffprobe.exe into resources/bin/
  const winFfCacheDir = path.join(ROOT, ".cache", "ffmpeg-static", "win32-x64");
  const winCachedFf = path.join(winFfCacheDir, "ffmpeg.exe");
  const winCachedFp = path.join(winFfCacheDir, "ffprobe.exe");
  if (!existsSync(winCachedFf) || !existsSync(winCachedFp)) {
    console.log("    Downloading static Windows (x64) ffmpeg.exe + ffprobe.exe to cache...");
    await installFfmpegRuntime({
      targetDir: winFfCacheDir,
      platform: "win32",
      arch: "x64",
    });
  }
  await copyFile(winCachedFf, path.join(resourcesDir, "bin", "ffmpeg.exe"));
  await copyFile(winCachedFp, path.join(resourcesDir, "bin", "ffprobe.exe"));

  // Bundle llama.cpp (llama-server.exe + Vulkan/CPU DLLs)
  console.log("    Bundling llama.cpp runtime (no AI model is included)...");
  const llamaTag = await bundleLlamaRuntime(resourcesDir, { platform: "win32", arch: "x64" });
  console.log(`    llama.cpp ${llamaTag}`);

  // 4. Write 1-Click Windows Installer (.bat + .ps1), Uninstaller, and README
  const installPs1 = `$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$InstallDir = Join-Path $env:LOCALAPPDATA "LightCode4"

Write-Host ""
Write-Host "Installing LightCode4 v${VERSION} to $InstallDir ..." -ForegroundColor Cyan

if (-not (Test-Path $InstallDir)) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

Copy-Item -Path (Join-Path $SourceDir "LightCode4.exe") -Destination (Join-Path $InstallDir "LightCode4.exe") -Force
Copy-Item -Path (Join-Path $SourceDir "lightcode.exe") -Destination (Join-Path $InstallDir "lightcode.exe") -Force
Copy-Item -Path (Join-Path $SourceDir "Uninstall-LightCode4.ps1") -Destination (Join-Path $InstallDir "Uninstall-LightCode4.ps1") -Force

$ResDst = Join-Path $InstallDir "resources"
if (Test-Path $ResDst) { Remove-Item -Path $ResDst -Recurse -Force }
Copy-Item -Path (Join-Path $SourceDir "resources") -Destination $ResDst -Recurse -Force

# Add to User PATH (no administrator privileges required)
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath) { $UserPath = "" }
$Parts = $UserPath -split ";" | Where-Object { $_ -and $_.Trim() -ne "" }
if ($Parts -notcontains $InstallDir) {
  $NewPath = ($Parts + $InstallDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  Write-Host "  + Added $InstallDir to your User PATH (run 'lightcode' in any new terminal)." -ForegroundColor Green
}

# Create Start Menu & Desktop Shortcuts
$WshShell = New-Object -ComObject WScript.Shell
$IconPath = Join-Path $InstallDir "resources\\assets\\lightcode4.ico"
$ExePath = Join-Path $InstallDir "LightCode4.exe"

$StartMenuDir = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"
$StartShortcut = $WshShell.CreateShortcut((Join-Path $StartMenuDir "LightCode4.lnk"))
$StartShortcut.TargetPath = $ExePath
$StartShortcut.WorkingDirectory = $env:USERPROFILE
$StartShortcut.IconLocation = $IconPath
$StartShortcut.Description = "LightCode4 — Local-First AI Agent Harness & Mission Control"
$StartShortcut.Save()

$DesktopShortcut = $WshShell.CreateShortcut((Join-Path ([Environment]::GetFolderPath("Desktop")) "LightCode4.lnk"))
$DesktopShortcut.TargetPath = $ExePath
$DesktopShortcut.WorkingDirectory = $env:USERPROFILE
$DesktopShortcut.IconLocation = $IconPath
$DesktopShortcut.Description = "LightCode4 — Local-First AI Agent Harness & Mission Control"
$DesktopShortcut.Save()

Write-Host ""
Write-Host "LightCode4 v${VERSION} installed successfully!" -ForegroundColor Green
Write-Host "  - Desktop App : Start Menu / Desktop shortcut -> LightCode4"
Write-Host "  - CLI Command : Open a new PowerShell/Terminal and run 'lightcode ui' or 'lightcode chat'"
Write-Host ""
$launch = Read-Host "Launch LightCode4 now? [Y/n]"
if ($launch -eq "" -or $launch -match "^[Yy]") {
  Start-Process -FilePath $ExePath -WorkingDirectory $env:USERPROFILE
}
`;

  const installBat = `@echo off
setlocal
echo Launching LightCode4 v${VERSION} Windows Installer...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-LightCode4.ps1"
if errorlevel 1 (
  echo.
  echo Installation encountered an error.
  pause
)
`;

  const uninstallPs1 = `$ErrorActionPreference = "SilentlyContinue"
$InstallDir = Join-Path $env:LOCALAPPDATA "LightCode4"

Write-Host "Uninstalling LightCode4..." -ForegroundColor Yellow

# Remove Start Menu & Desktop shortcuts
Remove-Item (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\LightCode4.lnk") -Force
Remove-Item (Join-Path ([Environment]::GetFolderPath("Desktop")) "LightCode4.lnk") -Force

# Remove from User PATH
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($UserPath) {
  $Parts = $UserPath -split ";" | Where-Object { $_ -and $_.Trim().ToLower() -ne $InstallDir.ToLower() }
  [Environment]::SetEnvironmentVariable("Path", ($Parts -join ";"), "User")
}

# Remove install folder (preserving WebProfile if user wants, or full clean)
if (Test-Path $InstallDir) {
  Remove-Item -Path $InstallDir -Recurse -Force
}

Write-Host "LightCode4 has been removed." -ForegroundColor Green
`;

  const readmeTxt = [
    `LightCode4 v${VERSION} for Windows (x64)`,
    "A little light. A lot of possibility.",
    "",
    "================================================================",
    "OPTION 1 — 1-Click Install (Recommended, No Admin Required)",
    "================================================================",
    "1. Extract this entire ZIP folder first (do not run from inside the ZIP).",
    "2. Double-click 'Install-LightCode4.bat'.",
    "   - Installs to %LOCALAPPDATA%\\LightCode4",
    "   - Adds 'lightcode' to your User PATH",
    "   - Creates Start Menu & Desktop shortcuts for LightCode4",
    "",
    "================================================================",
    "OPTION 2 — Portable Mode (Run Directly)",
    "================================================================",
    "- Double-click 'LightCode4.exe' to launch the Desktop App window.",
    "- Or open PowerShell/Terminal in this folder and run:",
    "    .\\lightcode.exe ui        (start web dashboard)",
    "    .\\lightcode.exe chat      (interactive terminal chat)",
    "    .\\lightcode.exe models    (discover local Ollama/LM Studio/GGUF models)",
    "    .\\lightcode.exe --help    (all CLI commands)",
    "",
    "================================================================",
    "NOTES",
    "================================================================",
    "- Keep the 'resources' folder next to LightCode4.exe / lightcode.exe.",
    "- The llama.cpp engine is included; download a local model from the Models page to run offline.",
    "- If Windows SmartScreen warns on first launch (unsigned alpha build):",
    "  Click 'More info' -> 'Run anyway'.",
    "- Startup logs are written to: %LOCALAPPDATA%\\LightCode4\\desktop.log",
    "- To uninstall later: right-click Uninstall-LightCode4.ps1 -> Run with PowerShell.",
    "",
  ].join("\r\n");

  await writeFile(path.join(winStage, "Install-LightCode4.ps1"), installPs1.replace(/\n/g, "\r\n"), "utf8");
  await writeFile(path.join(winStage, "Install-LightCode4.bat"), installBat.replace(/\n/g, "\r\n"), "utf8");
  await writeFile(path.join(winStage, "Uninstall-LightCode4.ps1"), uninstallPs1.replace(/\n/g, "\r\n"), "utf8");
  await writeFile(path.join(winStage, "README-Windows.txt"), readmeTxt, "utf8");

  // 5. Build standalone single-file Windows GUI Setup Installer (.exe) via NSIS
  console.log("  [5/6] Building standalone Windows Setup Installer (.exe, LZMA)...");
  const setupExeOut = path.join(RELEASE_DIR, `${APP_NAME}-Setup-${VERSION}-win-x64.exe`);
  await buildStandaloneSetupExe({
    stageDir: winStage,
    installerIcoPath: path.join(ROOT, "assets", "gidifix.ico"),
    welcomeBmpPath: path.join(ROOT, "assets", "gidifix-welcome.bmp"),
    headerBmpPath: path.join(ROOT, "assets", "gidifix-header.bmp"),
    setupExeOut,
  });

  // 6. Package portable + script ZIP archive alongside the standalone .exe
  console.log("  [6/6] Packaging Windows x64 portable ZIP archive...");
  const zipOut = path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-win-x64.zip`);
  await createZipArchive(winStage, zipOut);

  console.log(`\nDone! Windows x64 build ready:`);
  console.log(`  - Setup EXE : ${setupExeOut}`);
  console.log(`  - Portable  : ${zipOut}`);
  console.log(`  - Folder    : ${winStage}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
