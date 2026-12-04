// LightCode4 desktop shell (Electron).
//
// Bundles its own Chromium, so it is fully standalone — no system browser and no
// browser chrome. On launch it spawns the self-contained LightCode4 engine binary
// in headless UI-server mode, waits for its local URL, and renders it in a native
// window carrying the LightCode4 icon.

const { app, BrowserWindow, shell, dialog } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const IS_WIN = process.platform === "win32";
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

function pickPort() {
  return 4300 + Math.floor(Math.random() * 400);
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
    const port = pickPort();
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

app.whenReady().then(createWindow);

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("window-all-closed", () => {
  stopEngine();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", stopEngine);
app.on("will-quit", stopEngine);
process.on("exit", stopEngine);
