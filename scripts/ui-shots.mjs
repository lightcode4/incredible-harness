#!/usr/bin/env node
/**
 * Regenerate the screenshots under docs/ui-shots.
 *
 *   node --experimental-strip-types scripts/ui-shots.mjs [--out docs/ui-shots]
 *
 * Boots the dashboard in-process against a throwaway workspace (port 0), so it
 * never touches your real .harness state or binds a fixed port.
 */
import { chromium } from "playwright-core";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { startDashboardServer } from "../src/ui/server.ts";

const argv = process.argv.slice(2);
const argOf = (flag, dflt) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const OUT = path.resolve(argOf("--out", "docs/ui-shots"));
const CHROME =
  process.env.UI_AUDIT_CHROME || "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";

const VIEWS = ["chat", "skills", "git", "team", "swarm", "evals", "models", "security", "usage", "auto"];

if (!fs.existsSync(CHROME)) {
  console.error(`No chromium binary at ${CHROME}. Set UI_AUDIT_CHROME to one.`);
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lc-shots-"));
const ws = path.join(tmpRoot, "luminth-app");
fs.mkdirSync(ws, { recursive: true });
fs.writeFileSync(path.join(ws, "a.txt"), "hello\n");
fs.mkdirSync(path.join(ws, "src"), { recursive: true });
fs.writeFileSync(path.join(ws, "src", "notes.ts"), "export const note = 1;\n");

const srv = await startDashboardServer({
  workspaceDir: ws,
  port: 0,
  host: "127.0.0.1",
  restoreWorkspace: false,
  lastWorkspaceFile: path.join(ws, ".harness", "l.json"),
  recentWorkspacesFile: path.join(ws, ".harness", "r.json"),
  serviceModelsFile: path.join(ws, ".harness", "m.json"),
});
const url = `http://127.0.0.1:${srv.server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
await page.goto(url, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);

const shot = async (name, ms = 900) => {
  await page.waitForTimeout(ms);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log(`  ${name}.png`);
};

// Every view, then the two states worth documenting at length.
for (const v of VIEWS) {
  await page.evaluate((id) => document.querySelector(`.sb-btn[data-view="${id}"]`)?.click(), v);
  await shot(v, v === "skills" ? 2500 : 900);
}

await page.evaluate(() => {
  document.querySelector('.sb-btn[data-view="skills"]')?.click();
});
await page.waitForTimeout(2200);
// The windowing footer only appears once a tab has more cards than one page,
// so shrink the page for this shot and force a re-render.
await page.evaluate(() => {
  window.GALLERY_PAGE_SIZE = 9;
  const filter = document.getElementById("galleryFilterInput");
  filter?.dispatchEvent(new Event("input", { bubbles: true }));
});
await page.waitForTimeout(500);
await page.evaluate(() => document.querySelector("#galleryMoreBtn")?.scrollIntoView({ block: "center" }));
await shot("skills-more", 700);

await page.evaluate(() => {
  document.querySelector('.sb-btn[data-view="chat"]')?.click();
});
await page.waitForTimeout(600);
await page.evaluate(() => document.querySelector("#openFilesBtn")?.click());
await page.waitForTimeout(900);
await page.evaluate(() => document.querySelector("#newFileBtn")?.click());
await page.waitForTimeout(400);
await page.fill("#lcDialogInput", "src/notes.ts");
await shot("dialog", 300);

// Two sessions side by side: tab two holds a draft, its own queue bubble, and
// tab one is untouched — the state this round's fixes are about.
await page.keyboard.press("Escape");
await page.evaluate(() => document.getElementById("addTabBtn")?.click());
await page.waitForTimeout(400);
await page.fill("#promptInput", "Second session draft — stays with this tab.");
await page.evaluate(() => { activeTab().streaming = true; });
await page.fill("#promptInput", "Queued follow-up for this session only");
await page.keyboard.press("Enter");
await page.waitForTimeout(600);
await shot("sessions", 500);
await page.evaluate(() => {
  state.tabs.forEach((t) => { t.streaming = false; t.queue = []; });
  if (typeof renderQueueBar === "function") renderQueueBar();
});

await page.setViewportSize({ width: 390, height: 844 });
await page.keyboard.press("Escape");
await page.waitForTimeout(700);
await shot("mobile", 700);

await browser.close();
await srv.close();
console.log(`\nWrote ${VIEWS.length + 4} screenshots to ${OUT}`);
