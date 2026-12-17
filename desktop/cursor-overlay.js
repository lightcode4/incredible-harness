// Standalone cursor overlay host for LightCode⁴ computer use.
//
// Used when the engine is NOT already inside an Electron app (CLI runs, dev):
//
//   <electron> desktop/cursor-overlay.js --data-url=<file with data URL> --box=112
//
// Newline-delimited JSON on stdin:
//   {"type":"show","dataUrl":"data:text/html;base64,…","box":112}
//   {"type":"pulse","button":"left","color":"#dfbd69"}
//   {"type":"press","down":true}
//   {"type":"quit"}
//
// Inside the packaged app the socket bridge in main.js is used instead, so this
// file never spawns a second GUI process there.

const { app } = require("electron");
const fs = require("node:fs");
const { openCursorWindow } = require("./cursor-window.js");

const args = new Map(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf("=");
    return i === -1 ? [a.replace(/^--/, ""), ""] : [a.slice(2, i), a.slice(i + 1)];
  }),
);

let handle = null;

function showFromArgs() {
  const file = args.get("data-url-file");
  const box = Number(args.get("box")) || 112;
  if (!file || !fs.existsSync(file)) return false;
  const dataUrl = fs.readFileSync(file, "utf8").trim();
  if (!dataUrl.startsWith("data:text/html")) return false;
  handle = openCursorWindow(dataUrl, { box });
  return true;
}

app.disableHardwareAcceleration();
app.whenReady().then(() => {
  if (!showFromArgs()) {
    process.stderr.write("cursor-overlay: no --data-url-file\n");
    app.quit();
  }
});

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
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
    if (msg.type === "quit") return app.quit();
    if (msg.type === "show" && msg.dataUrl && !handle) {
      handle = openCursorWindow(msg.dataUrl, { box: msg.box });
    }
    if (!handle) continue;
    if (msg.type === "pulse") handle.send({ pulse: { color: msg.color ?? null, button: msg.button ?? "left" } });
    if (msg.type === "press") handle.send({ press: Boolean(msg.down) });
  }
});
process.stdin.on("end", () => app.quit());
app.on("window-all-closed", () => app.quit());
