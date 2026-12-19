// Cursor overlay window, shared by the packaged app (main.js) and the standalone
// helper (cursor-overlay.js).
//
// A frameless, transparent, always-on-top, click-through window that follows the
// system pointer. It polls the pointer itself at ~60 Hz so callers only send
// clicks, and it renders whatever HTML they hand it (the theme lives in
// src/agent/cursor-themes.ts and arrives as a data URL).

const { BrowserWindow, screen } = require("electron");

const MAX_BOX = 480;

function clampBox(box) {
  const n = Number(box) || 112;
  return Math.max(48, Math.min(MAX_BOX, Math.round(n)));
}

/**
 * @param {string} dataUrl data:text/html;base64,… built by the engine
 * @param {{box?: number}} opts
 */
function openCursorWindow(dataUrl, opts = {}) {
  const box = clampBox(opts.box);
  const start = screen.getCursorScreenPoint();

  const win = new BrowserWindow({
    width: box,
    height: box,
    x: Math.round(start.x - box / 2),
    y: Math.round(start.y - box / 2),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    show: false,
    roundedCorners: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  win.setIgnoreMouseEvents(true, { forward: true });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadURL(dataUrl);

  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.showInactive();
  });

  let lastX = null;
  let lastY = null;
  const timer = setInterval(() => {
    if (win.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    if (p.x === lastX && p.y === lastY) return;
    lastX = p.x;
    lastY = p.y;
    const bounds = win.getBounds();
    const display = screen.getDisplayNearestPoint(p);
    // Bail out if the pointer is far outside every display (remote/headless).
    if (
      p.x < display.bounds.x - 16 ||
      p.y < display.bounds.y - 16 ||
      p.x > display.bounds.x + display.bounds.width + 16 ||
      p.y > display.bounds.y + display.bounds.height + 16
    ) {
      return;
    }
    win.setBounds({
      x: Math.round(p.x - bounds.width / 2),
      y: Math.round(p.y - bounds.height / 2),
      width: bounds.width,
      height: bounds.height,
    });
  }, 16);

  function send(payload) {
    if (win.isDestroyed()) return;
    win.webContents
      .executeJavaScript(`window.__cursor && window.__cursor.update(${JSON.stringify(payload)})`, true)
      .catch(() => {});
  }

  function close() {
    clearInterval(timer);
    if (!win.isDestroyed()) win.destroy();
  }

  return { win, send, close, box };
}

module.exports = { openCursorWindow };
