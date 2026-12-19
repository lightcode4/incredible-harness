#!/usr/bin/env node
/**
 * Copies src/ui/dashboard.html into every place a built copy of the app reads it from.
 *
 * The dashboard is loaded from disk when it exists next to the engine, which is why
 * editing src/ui/dashboard.html is a refresh in `npm run ui` — but a packaged app
 * (release/, desktop/dist/, /Applications) carries its own snapshot and keeps showing
 * the UI it was built with. Run this after UI edits to make them visible in those
 * copies without a full rebuild.
 */
import { existsSync } from "node:fs";
import { copyFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "src", "ui", "dashboard.html");

const targets = [
  "desktop/engine-resources/ui/dashboard.html",
  "release/LightCode4.app/Contents/Resources/ui/dashboard.html",
  "desktop/dist/mac-arm64/LightCode4.app/Contents/Resources/engine-resources/ui/dashboard.html",
  "desktop/dist/mac-universal/LightCode4.app/Contents/Resources/engine-resources/ui/dashboard.html",
  "desktop/dist/win-unpacked/resources/engine-resources/ui/dashboard.html",
  "desktop/dist/linux-unpacked/resources/engine-resources/ui/dashboard.html",
  path.join(os.homedir(), "Applications", "LightCode4.app", "Contents", "Resources", "engine-resources", "ui", "dashboard.html"),
  "/Applications/LightCode4.app/Contents/Resources/engine-resources/ui/dashboard.html",
];

const size = (await stat(source)).size;
let copied = 0;
for (const rel of targets) {
  const abs = path.isAbsolute(rel) ? rel : path.join(root, rel);
  if (!existsSync(abs)) {
    console.log(`skip   ${rel} (not built here)`);
    continue;
  }
  await copyFile(source, abs);
  copied += 1;
  console.log(`sync   ${rel}`);
}
console.log(`\n${copied} copy(ies) updated from src/ui/dashboard.html (${(size / 1024).toFixed(0)} KB).`);
console.log("Reload the app window (or quit and reopen it) to see the change.");
