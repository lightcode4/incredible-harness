#!/usr/bin/env node
/**
 * Generate crisp, unclipped Gidifix Creations & Service installer branding
 * for macOS (.dmg 1x + @2x), Windows NSIS (setup.exe sidebar + header),
 * and Windows WiX (.msi dialog + banner).
 *
 * Outputs into both `assets/` (used by scripts/build-installer.ts &
 * scripts/build-windows.ts) and `desktop/build/` (used by electron-builder).
 */
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function findChromiumBinary() {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  const pwCache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (existsSync(pwCache)) {
    for (const dir of readdirSync(pwCache).sort().reverse()) {
      if (dir.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(pwCache, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
          path.join(pwCache, dir, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
        );
      }
    }
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("No headless Chromium binary found");
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ASSETS = path.join(ROOT, "assets");
const DESKTOP_BUILD = path.join(ROOT, "desktop", "build");
mkdirSync(ASSETS, { recursive: true });
mkdirSync(DESKTOP_BUILD, { recursive: true });

// Extract the Gidifix gold shield vector path from assets/gidifix-logo.svg
const rawSvg = readFileSync(path.join(ASSETS, "gidifix-logo.svg"), "utf8");
const pathMatch = rawSvg.match(/<path d="([^"]+)"/);
if (!pathMatch) throw new Error("Could not extract shield path from assets/gidifix-logo.svg");
const SHIELD_PATH = pathMatch[1];

// Load LightCode4 app icon as base64 data URI
const appIconB64 = readFileSync(path.join(DESKTOP_BUILD, "icon.png")).toString("base64");
const APP_ICON_URI = `data:image/png;base64,${appIconB64}`;

function gidifixEmblemSvg(size, withRing = true) {
  // Fractured geometric ring around the shield (matching the Gidifix emblem)
  const ring = withRing
    ? `<g fill="none" stroke="url(#gold)" stroke-width="16" stroke-linecap="round" opacity="0.85">
        <path d="M 650 510 A 455 455 0 0 1 945 438"/>
        <path d="M 1030 438 A 455 455 0 0 1 1390 660"/>
        <path d="M 1435 765 A 455 455 0 0 1 1335 1235"/>
        <path d="M 1240 1310 A 455 455 0 0 1 770 1310"/>
        <path d="M 665 1230 A 455 455 0 0 1 560 790"/>
      </g>
      <g fill="none" stroke="url(#gold)" stroke-width="10" opacity="0.65">
        <polygon points="1310,550 1370,610 1295,645"/>
        <polygon points="1395,685 1445,750 1370,770"/>
        <polygon points="1380,820 1445,875 1370,925"/>
        <polygon points="1340,975 1405,1035 1320,1080"/>
        <polygon points="1265,1125 1315,1190 1220,1215"/>
        <polygon points="695,1145 645,1205 735,1235"/>
        <polygon points="620,995 570,1055 650,1085"/>
        <polygon points="585,840 545,905 620,930"/>
      </g>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="480 390 1040 1040">
    <defs>
      <linearGradient id="gold" x1="560" y1="360" x2="1480" y2="1500" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#f0d598"/>
        <stop offset="0.5" stop-color="#c9a05d"/>
        <stop offset="1" stop-color="#8f6a32"/>
      </linearGradient>
    </defs>
    ${ring}
    <g transform="translate(1000 910) scale(0.76) translate(-996 -890)">
      <path d="${SHIELD_PATH}" fill="url(#gold)" fill-rule="evenodd"/>
    </g>
  </svg>`;
}

const BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Inter, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .gold-text {
    background: linear-gradient(180deg, #f0d598 0%, #c9a05d 60%, #9b7338 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }
`;

// 1. macOS DMG background (700x480 logical, rendered at 1x and 2x)
function dmgHtml() {
  const chevrons = `
    <svg width="46" height="28" viewBox="0 0 46 28" fill="none">
      <path d="M4 5L13 14L4 23" stroke="#9f7d45" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" opacity="0.45"/>
      <path d="M17 5L26 14L17 23" stroke="#c39a58" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"/>
      <path d="M30 5L39 14L30 23" stroke="#e5c583" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  return `<!doctype html><html><head><style>${BASE_CSS}
    body {
      background: radial-gradient(ellipse 68% 62% at 50% 42%, #292216 0%, #16130e 58%, #0d0c0a 100%);
      display: flex; flex-direction: column; justify-content: space-between;
      color: #f3efe6;
    }
    .stage {
      position: relative; width: 700px; height: 392px;
      display: flex; align-items: center; justify-content: center;
    }
    .center-brand {
      display: flex; flex-direction: column; align-items: center;
      transform: translateY(8px);
    }
    .wordmark {
      margin-top: 8px; font-size: 32px; font-weight: 800; letter-spacing: 3.5px; line-height: 1;
    }
    .submark {
      margin-top: 6px; font-size: 9.5px; font-weight: 600; letter-spacing: 2.2px;
      color: #bfa16a; text-transform: uppercase;
    }
    .chev-left  { position: absolute; left: 204px; top: 181px; }
    .chev-right { position: absolute; right: 204px; top: 181px; }
    .footer {
      height: 88px; width: 700px;
      border-top: 1px solid rgba(212, 175, 106, 0.16);
      background: rgba(8, 8, 7, 0.55);
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 6px; padding: 0 24px;
    }
    .footer-title { font-size: 16px; font-weight: 700; color: #f6f3eb; letter-spacing: 0.1px; }
    .footer-sub { font-size: 11px; color: #9c9588; text-align: center; }
  </style></head><body>
    <div class="stage">
      <div class="chev-left">${chevrons}</div>
      <div class="center-brand">
        ${gidifixEmblemSvg(178, true)}
        <div class="wordmark gold-text">GIDIFIX</div>
        <div class="submark">CREATIONS &amp; SERVICE</div>
      </div>
      <div class="chev-right">${chevrons}</div>
    </div>
    <div class="footer">
      <div class="footer-title">Drag LightCode4 onto Applications</div>
      <div class="footer-sub">If macOS stops it the first time, open System Settings &rsaquo; Privacy &amp; Security, and click Open Anyway.</div>
    </div>
  </body></html>`;
}

// 2. Windows NSIS Sidebar (164x314)
function nsisSidebarHtml() {
  return `<!doctype html><html><head><style>${BASE_CSS}
    body {
      width: 164px; height: 314px;
      background: radial-gradient(ellipse 95% 60% at 50% 38%, #2a2216 0%, #14120e 65%, #0c0b09 100%);
      display: flex; flex-direction: column; justify-content: space-between;
      align-items: center; padding: 34px 10px 0 10px;
    }
    .top {
      display: flex; flex-direction: column; align-items: center; width: 100%;
    }
    .wordmark {
      margin-top: 12px; font-size: 23px; font-weight: 800; letter-spacing: 2px; line-height: 1;
    }
    .submark {
      margin-top: 5px; font-size: 7.5px; font-weight: 700; letter-spacing: 1.1px;
      color: #c2a062; white-space: nowrap;
    }
    .bottom {
      width: 164px; height: 58px;
      border-top: 1px solid rgba(212, 175, 106, 0.22);
      background: rgba(8, 8, 7, 0.65);
      display: flex; align-items: center; justify-content: center; gap: 8px;
      padding: 0 10px;
    }
    .bottom img { width: 24px; height: 24px; border-radius: 6px; }
    .bottom span { font-size: 13px; font-weight: 700; color: #f5f1e8; letter-spacing: 0.2px; }
  </style></head><body>
    <div class="top">
      ${gidifixEmblemSvg(112, true)}
      <div class="wordmark gold-text">GIDIFIX</div>
      <div class="submark">CREATIONS &amp; SERVICE</div>
    </div>
    <div class="bottom">
      <img src="${APP_ICON_URI}" alt="LightCode4"/>
      <span>LightCode4</span>
    </div>
  </body></html>`;
}

// 3. Windows NSIS Header (150x57)
function nsisHeaderHtml() {
  return `<!doctype html><html><head><style>${BASE_CSS}
    body {
      width: 150px; height: 57px;
      background: linear-gradient(135deg, #1f1911 0%, #110f0c 70%, #0b0a08 100%);
      display: flex; align-items: center; justify-content: center; gap: 8px;
      padding: 0 8px;
      border-bottom: 1px solid rgba(212, 175, 106, 0.25);
    }
    .text { display: flex; flex-direction: column; justify-content: center; }
    .wordmark { font-size: 16px; font-weight: 800; letter-spacing: 1.4px; line-height: 1.05; }
    .submark {
      margin-top: 2px; font-size: 5.8px; font-weight: 700; letter-spacing: 0.7px;
      color: #c2a062; white-space: nowrap;
    }
  </style></head><body>
    ${gidifixEmblemSvg(38, true)}
    <div class="text">
      <div class="wordmark gold-text">GIDIFIX</div>
      <div class="submark">CREATIONS &amp; SERVICE</div>
    </div>
  </body></html>`;
}

// 4. Windows WiX .msi Dialog (493x312: left 164px dark Gidifix sidebar, right 329px white)
function wixDialogHtml() {
  return `<!doctype html><html><head><style>${BASE_CSS}
    body { width: 493px; height: 312px; display: flex; background: #ffffff; }
    .side {
      width: 164px; height: 312px;
      background: radial-gradient(ellipse 95% 60% at 50% 38%, #2a2216 0%, #14120e 65%, #0c0b09 100%);
      display: flex; flex-direction: column; justify-content: space-between;
      align-items: center; padding: 32px 10px 0 10px;
    }
    .top { display: flex; flex-direction: column; align-items: center; }
    .wordmark { margin-top: 12px; font-size: 23px; font-weight: 800; letter-spacing: 2px; line-height: 1; }
    .submark {
      margin-top: 5px; font-size: 7.5px; font-weight: 700; letter-spacing: 1.1px;
      color: #c2a062; white-space: nowrap;
    }
    .bottom {
      width: 164px; height: 56px;
      border-top: 1px solid rgba(212, 175, 106, 0.22);
      background: rgba(8, 8, 7, 0.65);
      display: flex; align-items: center; justify-content: center; gap: 8px;
    }
    .bottom img { width: 24px; height: 24px; border-radius: 6px; }
    .bottom span { font-size: 13px; font-weight: 700; color: #f5f1e8; }
    .main { flex: 1; background: #ffffff; }
  </style></head><body>
    <div class="side">
      <div class="top">
        ${gidifixEmblemSvg(112, true)}
        <div class="wordmark gold-text">GIDIFIX</div>
        <div class="submark">CREATIONS &amp; SERVICE</div>
      </div>
      <div class="bottom">
        <img src="${APP_ICON_URI}" alt="LightCode4"/>
        <span>LightCode4</span>
      </div>
    </div>
    <div class="main"></div>
  </body></html>`;
}

// 5. Windows WiX .msi Banner (493x58: left white, right 76px dark Gidifix emblem)
function wixBannerHtml() {
  return `<!doctype html><html><head><style>${BASE_CSS}
    body { width: 493px; height: 58px; display: flex; background: #ffffff; }
    .main { flex: 1; background: #ffffff; }
    .badge {
      width: 76px; height: 58px;
      background: radial-gradient(circle at 50% 50%, #261f14 0%, #0f0e0b 100%);
      display: flex; align-items: center; justify-content: center;
    }
  </style></head><body>
    <div class="main"></div>
    <div class="badge">${gidifixEmblemSvg(46, true)}</div>
  </body></html>`;
}

function pngTo24BitBmp(pngPath, bmpPath) {
  execFileSync("python3", [
    "-c",
    `from PIL import Image; Image.open(${JSON.stringify(pngPath)}).convert("RGB").save(${JSON.stringify(bmpPath)}, format="BMP")`,
  ]);
}

async function main() {
  const chromeBin = findChromiumBinary();
  let idx = 0;
  function renderPng(html, width, height, outPath, deviceScaleFactor = 1) {
    const htmlPath = path.join("/tmp", `gidifix-brand-${++idx}.html`);
    writeFileSync(htmlPath, html, "utf8");
    execFileSync(
      chromeBin,
      [
        "--headless",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-sandbox",
        `--window-size=${width},${height}`,
        `--force-device-scale-factor=${deviceScaleFactor}`,
        `--screenshot=${outPath}`,
        `file://${htmlPath}`,
      ],
      { stdio: "pipe" },
    );
  }

  // macOS DMG 1x & 2x
  const dmg1x = path.join(ASSETS, "gidifix-dmg-background.png");
  const dmg2x = path.join(DESKTOP_BUILD, "background@2x.png");
  renderPng(dmgHtml(), 700, 480, dmg1x, 1);
  renderPng(dmgHtml(), 700, 480, dmg2x, 2);
  copyFileSync(dmg1x, path.join(DESKTOP_BUILD, "background.png"));

  // Windows NSIS sidebar (164x314)
  const tmpSide = path.join("/tmp", "gidifix-welcome.png");
  renderPng(nsisSidebarHtml(), 164, 314, tmpSide, 1);
  pngTo24BitBmp(tmpSide, path.join(ASSETS, "gidifix-welcome.bmp"));
  copyFileSync(path.join(ASSETS, "gidifix-welcome.bmp"), path.join(DESKTOP_BUILD, "installerSidebar.bmp"));

  // Windows NSIS header (150x57)
  const tmpHead = path.join("/tmp", "gidifix-header.png");
  renderPng(nsisHeaderHtml(), 150, 57, tmpHead, 1);
  pngTo24BitBmp(tmpHead, path.join(ASSETS, "gidifix-header.bmp"));
  copyFileSync(path.join(ASSETS, "gidifix-header.bmp"), path.join(DESKTOP_BUILD, "installerHeader.bmp"));

  // Windows WiX MSI dialog (493x312) & banner (493x58)
  const tmpDlg = path.join("/tmp", "gidifix-wix-dialog.png");
  renderPng(wixDialogHtml(), 493, 312, tmpDlg, 1);
  pngTo24BitBmp(tmpDlg, path.join(ASSETS, "gidifix-wix-dialog.bmp"));
  copyFileSync(path.join(ASSETS, "gidifix-wix-dialog.bmp"), path.join(DESKTOP_BUILD, "msiDialog.bmp"));

  const tmpBan = path.join("/tmp", "gidifix-wix-banner.png");
  renderPng(wixBannerHtml(), 493, 58, tmpBan, 1);
  pngTo24BitBmp(tmpBan, path.join(ASSETS, "gidifix-wix-banner.bmp"));
  copyFileSync(path.join(ASSETS, "gidifix-wix-banner.bmp"), path.join(DESKTOP_BUILD, "msiBanner.bmp"));

  console.log("Generated all Gidifix installer branding assets.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
