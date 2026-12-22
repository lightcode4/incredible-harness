// LightCode4 desktop shell (Electron).
//
// Bundles its own Chromium, so it is fully standalone — no system browser and no
// browser chrome. On launch it spawns the self-contained LightCode4 engine binary
// in headless UI-server mode, waits for its local URL, and renders it in a native
// window carrying the LightCode4 icon.

const { app, BrowserWindow, shell, dialog, session, systemPreferences } = require("electron");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const IS_WIN = process.platform === "win32";

// ---------------------------------------------------------------------------
// Agent cursor bridge
//
// The engine (a separate process) draws a themed cursor while computer_control
// drives the machine. Only the Electron main process can float a window above
// other apps, so the engine talks to us over a unix socket / named pipe and we
// own the window. Everything here is best-effort: a failure must never stop the
// app from booting.
// ---------------------------------------------------------------------------
const CURSOR_SOCKET = IS_WIN
  ? "\\\\.\\pipe\\lc4-cursor-pipe"
  : path.join(os.tmpdir(), `lc4-cursor-${process.getuid ? process.getuid() : "user"}.sock`);

let cursorHandle = null;
let cursorServer = null;

function cursorShow(dataUrl, box) {
  try {
    const { openCursorWindow } = require("./cursor-window.js");
    if (cursorHandle) {
      cursorHandle.close();
      cursorHandle = null;
    }
    cursorHandle = openCursorWindow(dataUrl, { box });
    return true;
  } catch {
    return false;
  }
}

function startCursorBridge() {
  try {
    if (!IS_WIN && fs.existsSync(CURSOR_SOCKET)) fs.unlinkSync(CURSOR_SOCKET);
    cursorServer = net.createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.type === "show" && msg.dataUrl) cursorShow(msg.dataUrl, msg.box);
          else if (msg.type === "pulse" && cursorHandle) {
            cursorHandle.send({ pulse: { color: msg.color ?? null, button: msg.button ?? "left" } });
          } else if (msg.type === "press" && cursorHandle) {
            cursorHandle.send({ press: Boolean(msg.down) });
          } else if (msg.type === "hide") {
            if (cursorHandle) cursorHandle.close();
            cursorHandle = null;
          }
        }
      });
    });
    cursorServer.on("error", () => {});
    cursorServer.listen(CURSOR_SOCKET);
  } catch {
    /* no bridge: the engine falls back to a standalone overlay */
  }
}

function stopCursorBridge() {
  try {
    if (cursorHandle) cursorHandle.close();
  } catch {}
  cursorHandle = null;
  try {
    cursorServer?.close();
    if (!IS_WIN && fs.existsSync(CURSOR_SOCKET)) fs.unlinkSync(CURSOR_SOCKET);
  } catch {}
}
const ENGINE_NAME = IS_WIN ? "lightcode.exe" : "lightcode-engine";

// The engine binary is shipped as an electron-builder extraResource under
// resources/engine/. In dev it falls back to a sibling build.
function enginePath() {
  const packaged = path.join(process.resourcesPath || "", "engine", ENGINE_NAME);
  if (fs.existsSync(packaged)) return packaged;
  const dev = path.join(__dirname, "engine", ENGINE_NAME);
  return dev;
}

let engine = null;
let mainWindow = null;

function logDir() {
  const base =
    process.env.LOCALAPPDATA ||
    (process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Logs")
      : path.join(os.homedir(), ".local", "state"));
  const dir = path.join(base, "LightCode4");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

function log(msg) {
  try {
    fs.appendFileSync(path.join(logDir(), "desktop.log"), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

// Spawn the engine's headless UI server and resolve with its URL once it prints it.
function startEngine(port) {
  return new Promise((resolve, reject) => {
    const bin = enginePath();
    if (!fs.existsSync(bin)) {
      reject(new Error(`Engine binary not found at ${bin}`));
      return;
    }
    const workspace = app.getPath("documents") || os.homedir();
    const args = ["ui", "--port", String(port), "--workspace", workspace];
    // The engine reads its UI/vendor assets from this folder (bundled as an extraResource).
    const resourcesDir = fs.existsSync(path.join(process.resourcesPath || "", "engine-resources"))
      ? path.join(process.resourcesPath, "engine-resources")
      : path.join(__dirname, "engine-resources");
    log(`spawning engine: ${bin} ${args.join(" ")} (resources: ${resourcesDir})`);
    engine = spawn(bin, args, {
      cwd: path.dirname(bin),
      env: { ...process.env, LIGHTCODE_EMBEDDED: "1", LIGHTCODE_RESOURCES_DIR: resourcesDir },
      windowsHide: true,
    });

    let settled = false;
    const onData = (buf) => {
      const text = buf.toString();
      log(`engine: ${text.trim()}`);
      const m = text.match(/https?:\/\/[^\s]+/);
      if (m && !settled) {
        settled = true;
        resolve(m[0].replace(/[.,)]+$/, ""));
      }
    };
    engine.stdout.on("data", onData);
    engine.stderr.on("data", onData);
    engine.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    engine.on("exit", (code) => {
      log(`engine exited: ${code}`);
      if (!settled) {
        settled = true;
        reject(new Error(`Engine exited early (code ${code})`));
      }
    });
    // Fallback: assume the chosen port if nothing is parsed in time.
    setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(`http://127.0.0.1:${port}`);
      }
    }, 8000);
  });
}

// The window loads http://127.0.0.1:<port>, and the browser scopes localStorage
// (themes, settings, mascot, etc.) per origin — which includes the port. A random
// port every launch meant a fresh, empty localStorage each time, so after a
// force-close (which kills the engine) the user's themes/settings/mascot appeared
// to "reset". We persist the chosen port and reuse it so the origin stays stable,
// only picking a new one if the saved port is genuinely in use.
const PORT_FILE = path.join(logDir(), "port");

function randomPort() {
  return 4300 + Math.floor(Math.random() * 400);
}

function readSavedPort() {
  try {
    const n = parseInt(fs.readFileSync(PORT_FILE, "utf8").trim(), 10);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n;
  } catch {}
  return null;
}

function savePort(p) {
  try {
    fs.writeFileSync(PORT_FILE, String(p));
  } catch {}
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

// Prefer the previously-used port so localStorage persists across launches; fall
// back to a fresh free port (and remember it) only if the saved one is taken.
async function pickPort() {
  const saved = readSavedPort();
  if (saved && (await isPortFree(saved))) return saved;
  for (let i = 0; i < 80; i++) {
    const cand = randomPort();
    if (await isPortFree(cand)) {
      savePort(cand);
      return cand;
    }
  }
  const fallback = randomPort();
  savePort(fallback);
  return fallback;
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: "LightCode4",
    backgroundColor: "#f5efdf",
    icon: path.join(__dirname, "build", process.platform === "win32" ? "icon.ico" : "icon.png"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Open external links (target=_blank, http(s)) in the user's real browser, not a child window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url)) return { action: "allow" };
    shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  try {
    const port = await pickPort();
    const url = await startEngine(port);
    log(`loading ${url}`);
    await mainWindow.loadURL(url);
  } catch (err) {
    log(`startup failed: ${err && err.message}`);
    dialog.showErrorBox("LightCode4", `Could not start the LightCode4 engine.\n\n${err && err.message}`);
    app.quit();
  }
}

function stopEngine() {
  if (engine && !engine.killed) {
    try {
      engine.kill();
    } catch {}
    engine = null;
  }
}

function configureMediaPermissions() {
  try {
    const ses = session.defaultSession;
    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
      if (permission === "media" || permission === "microphone" || permission === "audioCapture") {
        return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(requestingOrigin || "");
      }
      return false;
    });
    ses.setPermissionRequestHandler(async (_wc, permission, callback, details) => {
      const origin = details && details.requestingUrl ? details.requestingUrl : "";
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(origin);
      if (isLocal && (permission === "media" || permission === "microphone" || permission === "audioCapture")) {
        if (process.platform === "darwin" && typeof systemPreferences.askForMediaAccess === "function") {
          try {
            const granted = await systemPreferences.askForMediaAccess("microphone");
            callback(Boolean(granted));
            return;
          } catch {
            callback(false);
            return;
          }
        }
        callback(true);
        return;
      }
      callback(false);
    });
  } catch {}
}

app.whenReady().then(() => {
  configureMediaPermissions();
  startCursorBridge();
  createWindow();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("window-all-closed", () => {
  stopEngine();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  stopCursorBridge();
  stopEngine();
});
app.on("will-quit", stopEngine);
process.on("exit", stopEngine);
