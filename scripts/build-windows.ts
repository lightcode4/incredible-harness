import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
    execFile(cmd, args, { cwd, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || err.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Pure-TS multi-resolution Windows `.ico` builder wrapping PNG frames
 * (standard Windows Vista+ PNG-in-ICO format, zero external dependencies).
 */
function buildIcoFromPngFrames(frames: Array<{ size: number; png: Buffer }>): Buffer {
  const count = frames.length;
  const headerSize = 6 + count * 16;
  let totalSize = headerSize;
  for (const f of frames) totalSize += f.png.length;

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
    out.writeUInt32LE(f.png.length, entryOffset + 8); // bytes in resource
    out.writeUInt32LE(offset, entryOffset + 12); // image offset
    f.png.copy(out, offset);
    offset += f.png.length;
  }

  return out;
}

async function ensureWindowsIcon(): Promise<string> {
  const icoPath = path.join(ROOT, "assets", "lightcode4.ico");
  const logoPngPath = path.join(ROOT, "assets", "lightcode4-logo.png");

  // On macOS, generate a crisp multi-size ICO (16, 32, 48, 64, 256) via sips and persist in assets/
  if (process.platform === "darwin") {
    const sizes = [16, 32, 48, 64, 256];
    const tmpDir = path.join(os.tmpdir(), `lightcode4-ico-${Date.now()}`);
    await mkdir(tmpDir, { recursive: true });
    try {
      const frames: Array<{ size: number; png: Buffer }> = [];
      for (const size of sizes) {
        const outPng = path.join(tmpDir, `icon-${size}.png`);
        await run("sips", ["-z", String(size), String(size), logoPngPath, "--out", outPng]);
        frames.push({ size, png: await readFile(outPng) });
      }
      const icoBuf = buildIcoFromPngFrames(frames);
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
  await writeFile(icoPath, buildIcoFromPngFrames([{ size: 256, png: rawPng }]));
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

async function main(): Promise<void> {
  console.log(`Building ${DISPLAY_NAME} v${VERSION} (Windows x64)...`);

  const winStage = path.join(RELEASE_DIR, `${APP_NAME}-win-x64`);
  const resourcesDir = path.join(winStage, "resources");

  await rm(winStage, { recursive: true, force: true });
  await mkdir(path.join(resourcesDir, "ui"), { recursive: true });
  await mkdir(path.join(resourcesDir, "assets"), { recursive: true });
  await mkdir(path.join(resourcesDir, "vendor", "fonts"), { recursive: true });
  await mkdir(path.join(resourcesDir, "extensions"), { recursive: true });

  // 1. Ensure multi-resolution Windows icon
  console.log("  [1/5] Generating Windows application icon (lightcode4.ico)...");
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

  console.log("  [2/5] Compiling Windows Desktop App (LightCode4.exe, x64)...");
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

  console.log("  [3/5] Compiling Windows CLI Engine (lightcode.exe, x64)...");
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
  console.log("  [4/5] Bundling offline UI, vendor assets, Chrome bridge & Windows installer scripts...");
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
  ];
  for (const [src, dst] of vendorCopies) {
    await copyFile(src, dst);
  }
  await cp(path.join(nm, "katex", "dist", "fonts"), path.join(resourcesDir, "vendor", "fonts"), { recursive: true });
  await cp(path.join(ROOT, "extensions", "chrome-bridge"), path.join(resourcesDir, "extensions", "chrome-bridge"), {
    recursive: true,
  });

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

  // 5. Package portable + installer ZIP archive
  console.log("  [5/5] Packaging Windows x64 ZIP archive...");
  const zipOut = path.join(RELEASE_DIR, `${APP_NAME}-${VERSION}-win-x64.zip`);
  await createZipArchive(winStage, zipOut);

  console.log(`\nDone! Windows x64 build ready:`);
  console.log(`  - Folder : ${winStage}`);
  console.log(`  - Archive: ${zipOut}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
