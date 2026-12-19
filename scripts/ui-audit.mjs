#!/usr/bin/env node
/**
 * UI audit: drives the real dashboard in a real browser and reports what is broken.
 *
 * Unlike the HTTP contract tests (which assert response shapes), this walks the actual
 * DOM: every nav view is opened, buttons are exercised, and console errors, page
 * exceptions, failed requests, layout overflow, untranslated placeholders ("undefined",
 * "NaN", "[object Object]") and unreachable controls are recorded per view.
 *
 * Usage:
 *   node scripts/ui-audit.mjs                 # full sweep, text report
 *   node scripts/ui-audit.mjs --json          # machine-readable
 *   node scripts/ui-audit.mjs --only chat     # one view
 *   node scripts/ui-audit.mjs --shots /tmp/ui # also write PNGs
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { startDashboardServer } from "../src/ui/server.ts";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const onlyIdx = argv.indexOf("--only");
const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : undefined;
const shotsIdx = argv.indexOf("--shots");
const shotsDir = shotsIdx >= 0 ? argv[shotsIdx + 1] : undefined;

const CHROME_CANDIDATES = [
  process.env.UI_AUDIT_CHROME,
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].filter(Boolean);

const VIEWS = [
  { id: "chat", label: "Sessions / chat" },
  { id: "library", label: "Library" },
  { id: "skills", label: "Skills & Connectors" },
  { id: "git", label: "Git" },
  { id: "team", label: "Team" },
  { id: "swarm", label: "Swarm" },
  { id: "evals", label: "Evals" },
  { id: "models", label: "Models" },
  { id: "security", label: "Security" },
  { id: "usage", label: "Usage" },
  { id: "auto", label: "Automation" },
];

const findings = [];
const record = (view, level, code, detail) => findings.push({ view, level, code, detail });

async function seedWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-ui-"));
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(
    path.join(dir, "README.md"),
    "# Demo workspace\n\nUsed by the UI audit.\n",
    "utf8",
  );
  await writeFile(
    path.join(dir, "src", "app.ts"),
    "export function add(a: number, b: number) {\n  return a + b;\n}\n",
    "utf8",
  );
  await writeFile(path.join(dir, "notes.txt"), "alpha\nbeta\n", "utf8");

  /* A project with sessions under it, so the rail is audited on a shape that
     actually has the nesting it claims to support rather than on an empty list. */
  const harnessDir = path.join(dir, ".harness");
  const sessDir = path.join(harnessDir, "sessions");
  await mkdir(sessDir, { recursive: true });
  const now = Date.now();
  const projects = [
    {
      id: "proj_audit_core",
      name: "incredible-harness-lightcode4-rail-audit",
      description: "",
      instructions: "",
      referenceFiles: [],
      sessionIds: ["audit-s1", "audit-s2", "audit-s3"],
      createdAt: now - 3000,
      updatedAt: now - 1000,
    },
    {
      id: "proj_audit_other",
      name: "KestremDM",
      description: "",
      instructions: "",
      referenceFiles: [],
      sessionIds: ["audit-s4"],
      createdAt: now - 4000,
      updatedAt: now - 2000,
    },
  ];
  await writeFile(path.join(harnessDir, "projects.json"), JSON.stringify(projects, null, 2) + "\n", "utf8");
  const meta = {};
  const seedSession = async (id, title, projectId, age) => {
    meta[id] = { title, projectId, mode: "code" };
    const lines = [
      { type: "meta", timestamp: now - age, sessionId: id, meta: { title, projectId, mode: "code" } },
      { type: "message", timestamp: now - age, sessionId: id, message: { role: "user", content: title } },
      { type: "message", timestamp: now - age, sessionId: id, message: { role: "assistant", content: "ok" } },
    ];
    await writeFile(path.join(sessDir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  };
  await seedSession("audit-s1", "Stream timing repro", "proj_audit_core", 5000);
  await seedSession("audit-s2", "Camera pipeline notes", "proj_audit_core", 4000);
  await seedSession("audit-s3", "Internet Download Manager Differences and gaps", "proj_audit_core", 3000);
  await seedSession("audit-s4", "How to use live features", "proj_audit_other", 2000);
  await writeFile(path.join(sessDir, "_meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  return dir;
}

async function launch() {
  for (const executablePath of CHROME_CANDIDATES) {
    try {
      return await chromium.launch({ executablePath, args: ["--no-first-run", "--no-default-browser-check"] });
    } catch {
      // try the next candidate
    }
  }
  throw new Error("No Chromium-family browser found. Set UI_AUDIT_CHROME=/path/to/browser");
}

async function main() {
  const workspace = await seedWorkspace();
  const srv = await startDashboardServer({
    workspaceDir: workspace,
    port: 0,
    host: "127.0.0.1",
    restoreWorkspace: false,
    lastWorkspaceFile: path.join(workspace, ".harness", "audit-last.json"),
    recentWorkspacesFile: path.join(workspace, ".harness", "audit-recent.json"),
    serviceModelsFile: path.join(workspace, ".harness", "audit-models.json"),
  });
  const addr = srv.server.address();
  const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  if (shotsDir) await mkdir(shotsDir, { recursive: true });

  const browser = await launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  let currentView = "boot";
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // A missing favicon or an aborted stream is not a UI defect.
    if (/favicon|net::ERR_ABORTED|ERR_NETWORK_CHANGED/i.test(text)) return;
    if (/Failed to load resource/i.test(text) && !/127\.0\.0\.1|localhost/.test(text)) return;
    consoleErrors.push({ view: currentView, text });
  });
  page.on("pageerror", (err) => pageErrors.push({ view: currentView, text: String(err?.message ?? err) }));
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText ?? "";
    if (/ERR_ABORTED/.test(failure)) return;
    // Third-party avatars/CDNs are not this app's UI surface.
    if (!req.url().startsWith(url)) return;
    failedRequests.push({ view: currentView, url: req.url(), failure });
  });

  const started = Date.now();
  const load = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  if (load?.status() !== 200) record("boot", "error", "BOOT_STATUS", `HTTP ${load?.status()}`);
  await page.waitForTimeout(1500);

  const title = await page.title();
  if (!title || /undefined|my-harness/i.test(title) === false) {
    record("boot", "info", "TITLE", `document title is "${title}"`);
  }

  /** Text-level junk that means a render function got bad input. */
  async function scanJunk(view) {
    const junk = await page.evaluate(() => {
      const body = document.body.innerText || "";
      const hits = [];
      for (const token of ["undefined", "NaN", "[object Object]", "null%"]) {
        const idx = body.indexOf(token);
        if (idx >= 0) hits.push(`${token} … ${body.slice(Math.max(0, idx - 40), idx + 40).replace(/\s+/g, " ")}`);
      }
      // Inline handlers that throw synchronously when the app boots.
      const broken = [...document.querySelectorAll("[onclick]")].filter((el) => {
        const attr = el.getAttribute("onclick") || "";
        return /undefined/.test(attr);
      }).length;
      return { hits, broken };
    });
    for (const hit of junk.hits) record(view, "warn", "JUNK_TEXT", hit);
    if (junk.broken) record(view, "warn", "BROKEN_HANDLER", `${junk.broken} element(s) with "undefined" in an onclick attribute`);
  }

  /** Hidden-until-needed panels must not overflow the viewport when shown. */
  async function scanLayout(view) {
    const layout = await page.evaluate(() => {
      const doc = document.documentElement;
      const overflowX = doc.scrollWidth - doc.clientWidth;
      const clipped = [...document.querySelectorAll("button, .btn, .sb-btn")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const label = (el.textContent || "").trim();
          return label.length > 0 && el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflow === "hidden" && getComputedStyle(el).textOverflow !== "ellipsis";
        })
        .slice(0, 5)
        .map((el) => (el.textContent || "").trim().slice(0, 40));
      return { overflowX, clipped };
    });
    if (layout.overflowX > 4) record(view, "warn", "H_OVERFLOW", `page scrolls horizontally by ${layout.overflowX}px`);
    for (const label of layout.clipped) record(view, "warn", "CLIPPED_BUTTON", `"${label}" is clipped by its own box`);
  }

  async function openView(view) {
    currentView = view;
    const nav = page.locator(`[data-view="${view}"]`).first();
    if ((await nav.count()) === 0) {
      record(view, "error", "NO_NAV", "no navigation entry for this view");
      return false;
    }
    // Dismiss any transient overlay (slash menu, tooltip, toast) first, then dispatch the
    // click directly so a hover tooltip cannot swallow it, and report what covered the
    // button if the view still does not switch.
    await page.keyboard.press("Escape").catch(() => {});
    await page.evaluate((v) => document.querySelector(`[data-view="${v}"]`)?.click(), view);
    const coverer = await page.evaluate((v) => {
      const el = document.querySelector(`[data-view="${v}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const ok = hit === el || el.contains(hit);
      // On a phone the rail is intentionally off-canvas; that is not a covered control.
      if (ok || (window.innerWidth <= 760 && r.x < 0)) return null;
      return `${(hit?.id || hit?.className || hit?.tagName || "?").toString().slice(0, 40)} @ ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)} vw=${window.innerWidth}`;
    }, view);
    if (coverer) record(view, "error", "NAV_COVERED", `nav item is covered by "${coverer}" and cannot be clicked`);
    await page.waitForTimeout(900);
    const active = await page.evaluate((v) => {
      const el = document.querySelector(`[data-view="${v}"]`);
      return el ? el.classList.contains("active") || el.getAttribute("aria-current") === "page" : false;
    }, view);
    if (!active) record(view, "warn", "NAV_NOT_MARKED", "clicked nav item did not become active");
    await scanJunk(view);
    await scanLayout(view);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${view}.png`) }).catch(() => {});
    return true;
  }

  const targets = only ? VIEWS.filter((v) => v.id === only || (only === "studio" && v.id === "skills")) : VIEWS;
  for (const view of targets) await openView(view.id);

  // ---- Chat: the single most important flow -------------------------------
  if (!only || only === "chat") {
    currentView = "chat";
    await openView("chat");
    const composer = page.locator("#promptInput");
    if ((await composer.count()) === 0) {
      record("chat", "error", "NO_COMPOSER", "#promptInput is missing");
    } else {
      const visible = await composer.isVisible();
      if (!visible) record("chat", "warn", "COMPOSER_HIDDEN", "composer exists but is not visible on load");
      await composer.click();
      await composer.fill("Hello from the UI audit");
      const before = await page.locator(".turn").count();
      await composer.press("Enter");
      // The reply arrives over SSE; wait for a real assistant turn rather than a timer.
      await page
        .waitForFunction((n) => document.querySelectorAll(".turn").length > n, before, { timeout: 30_000 })
        .catch(() => record("chat", "error", "NO_REPLY", "sending a message produced no transcript turn"));
      await page.waitForTimeout(2500);
      const after = await page.locator(".turn").count();
      if (after <= before) record("chat", "error", "NO_REPLY", "sending a message produced no transcript turn");

      const transcript = await page.evaluate(() => (document.getElementById("chatInner") || document.body).innerText);
      if (!/audit/i.test(transcript)) {
        record("chat", "warn", "ECHO_MISSING", "the sent text does not appear anywhere in the transcript");
      }
      if (!/error|no model|api key|provider|mock/i.test(transcript)) {
        record("chat", "warn", "NO_PROVIDER_STATE", "the reply does not say which model/provider answered");
      }
      // A message that never arrives must show a visible, copyable error inside the transcript.
      const stopState = await page.evaluate(() => document.getElementById("composerActionBtn")?.dataset.state);
      record("chat", "info", "COMPOSER_STATE", `composer action button is "${stopState}" after the reply`);

      // Slash menu.
      await composer.fill("");
      await composer.type("/");
      await page.waitForTimeout(500);
      const slashMenu = await page.evaluate(() => {
        const nodes = [...document.querySelectorAll("*")].filter((el) => {
          const s = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return s.display !== "none" && r.height > 20 && /command|slash|/i.test(el.className?.toString?.() ?? "") && r.top < window.innerHeight;
        });
        return nodes.length;
      });
      if (slashMenu === 0) record("chat", "warn", "NO_SLASH_MENU", "typing / did not reveal a command menu");

      // Attachment affordance.
      const fileInput = await page.locator('input[type="file"]').count();
      if (fileInput === 0) record("chat", "warn", "NO_FILE_INPUT", "no file input for attachments");
      await composer.fill("");
    }
  }

  // ---- Sessions: tabs, drafts, queues, projects, composer -------------------
  /* Tab bar geometry: the chrome is the one surface every view shares, so its
     calm has to be enforced rather than eyeballed. Tall tabs, mixed icon sizes,
     or a fallback glyph instead of a real branch icon all read as noise. */
  if (!only || only === "tabbar") {
    const tb = await page.evaluate(() => {
      const tab = document.querySelector(".thread-tab");
      const icons = [...document.querySelectorAll(".tabbar-right .tb-iconbtn")];
      const rects = icons.map((el) => el.getBoundingClientRect());
      const branch = document.getElementById("headerBranchTag");
      return {
        tabHeight: tab ? Math.round(tab.getBoundingClientRect().height) : null,
        iconSizes: [...new Set(rects.map((r) => `${Math.round(r.width)}x${Math.round(r.height)}`))],
        iconCount: icons.length,
        branchHtml: branch ? branch.innerHTML.slice(0, 40) : "",
        branchText: branch ? branch.textContent : "",
        tabIdle: getComputedStyle(document.documentElement).getPropertyValue("--tab-idle").trim(),
        barHeight: Math.round(document.querySelector(".tabbar")?.getBoundingClientRect().height || 0),
      };
    });
    if (tb.tabHeight && tb.tabHeight > 34) {
      record("tabbar", "warn", "TABBAR_TAB_TOO_TALL", `tabs are ${tb.tabHeight}px tall; the bar should stay under 34`);
    }
    if (tb.iconSizes.length > 1) {
      record("tabbar", "warn", "TABBAR_ICON_MIXED", `icon buttons use ${tb.iconSizes.join(" / ")} instead of one size`);
    }
    if (tb.iconCount >= 6) {
      record("tabbar", "info", "TABBAR_DENSITY", `${tb.iconCount} icon buttons on the right of the tab bar`);
    }
    if (tb.branchText && !tb.branchHtml.includes("<svg")) {
      record("tabbar", "warn", "BRANCH_GLYPH_TEXT", `branch tag renders as text "${tb.branchText}" instead of an icon + label`);
    }
    if (!tb.tabIdle) {
      record("tabbar", "warn", "TAB_TOKEN_MISSING", "idle tabs have no surface token, so they read as floating text");
    }
    if (tb.barHeight > 48) {
      record("tabbar", "warn", "TABBAR_TOO_TALL", `the tab bar is ${tb.barHeight}px; 44px is the ceiling`);
    }
  }

  /* Icon family: one rail, one weight. A stray 1.2px stroke or a 13px icon in a
     15px row is invisible in review and obvious on screen, so the numbers are
     read off computed styles rather than the source markup. */
  if (!only || only === "icons") {
    const icons = await page.evaluate(() => {
      const read = (el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          w: Math.round(r.width),
          h: Math.round(r.height),
          stroke: parseFloat(cs.strokeWidth),
          cap: cs.strokeLinecap,
          fill: cs.fill,
        };
      };
      const nav = [...document.querySelectorAll(".sb-nav svg.ic")].map(read);
      const rail = [
        ...document.querySelectorAll("#projectsList .proj-row svg"),
        ...document.querySelectorAll("#projectsList .proj-kid svg"),
      ].map(read);
      return {
        navCount: nav.length,
        navSizes: [...new Set(nav.map((i) => i.w + "x" + i.h))],
        navStrokes: [...new Set(nav.map((i) => i.stroke))],
        navCaps: [...new Set(nav.map((i) => i.cap))],
        filled: [...document.querySelectorAll(".sb-nav svg.ic, #projectsList svg")]
          .filter((el) => getComputedStyle(el).fill !== "none").length,
        railCount: rail.length,
        railStrokes: [...new Set(rail.map((i) => i.stroke))],
        railSizesOver: rail.filter((i) => i.w > 15).length,
      };
    });
    if (icons.navStrokes.length > 1) {
      record("icons", "warn", "ICON_STROKE_MIXED", `sidebar icons use stroke widths ${icons.navStrokes.join(" / ")}`);
    }
    if (icons.navSizes.length > 1) {
      record("icons", "warn", "ICON_SIZE_MIXED", `sidebar icons are sized ${icons.navSizes.join(" / ")}`);
    }
    if (icons.navCaps.length > 1) {
      record("icons", "warn", "ICON_CAP_MIXED", `sidebar icons mix line caps ${icons.navCaps.join(" / ")}`);
    }
    if (icons.filled) {
      record("icons", "warn", "ICON_FILLED", `${icons.filled} icon(s) are filled instead of outlined`);
    }
    if (icons.railStrokes.length > 1) {
      record("icons", "warn", "RAIL_ICON_STROKE_MIXED", `project/session glyphs use strokes ${icons.railStrokes.join(" / ")}`);
    }
    if (icons.railSizesOver) {
      record("icons", "warn", "RAIL_ICON_TOO_BIG", `${icons.railSizesOver} rail glyph(s) are wider than the 15px row grid`);
    }
    record("icons", "info", "ICON_FAMILY", `${icons.navCount} nav icon(s), ${icons.railCount} rail glyph(s), stroke ${icons.navStrokes.join("/") || "?"}`);
  }

  /* Projects rail: each project row carries its recent sessions on an indent,
     and the indent is a claim — these sessions resolve paths against that
     folder. Cheap to render, easy to drift: a truncated name with no tooltip, a
     nested row as tall as its parent, an indent that means nothing. */
  if (!only || only === "rail") {
    const rail = await page.evaluate(() => {
      const row = document.querySelector("#projectsList .proj-row");
      const kids = [...document.querySelectorAll("#projectsList .proj-kid")];
      const kid = kids[0] || null;
      const rootRow = document.querySelector("#projectsList .proj-row.is-root");
      const counted = [...document.querySelectorAll("#projectsList .proj-count")]
        .map((el) => el.textContent.trim());
      return {
        projects: document.querySelectorAll("#projectsList .proj-row").length,
        kidsRows: kids.length,
        rowTitle: row ? (row.getAttribute("title") || "").trim() : null,
        kidTitle: kid ? (kid.getAttribute("title") || "").trim() : null,
        kidHeight: kid ? Math.round(kid.getBoundingClientRect().height) : 0,
        kidFont: kid ? parseFloat(getComputedStyle(kid).fontSize) : 0,
        rowHeight: row ? Math.round(row.getBoundingClientRect().height) : 0,
        indent: kid
          ? Math.round(
              parseFloat(getComputedStyle(kid.parentElement).marginLeft) +
                parseFloat(getComputedStyle(kid.parentElement).paddingLeft),
            )
          : 0,
        hasRootRow: Boolean(rootRow),
        activeProjTag: Boolean(document.querySelector("#projectsList .proj-row.is-root .proj-root-tag")),
        emptyCounts: counted.filter((c) => c === "0").length,
      };
    });
    if (rail.projects && rail.kidsRows) {
      if (!rail.rowTitle) {
        record("rail", "warn", "PROJ_ROW_NO_TOOLTIP", "project rows truncate without a title, so the full name is unreachable");
      }
      if (!rail.kidTitle) {
        record("rail", "warn", "PROJ_KID_NO_TOOLTIP", "nested session rows truncate without a title");
      }
      if (rail.kidHeight > rail.rowHeight) {
        record("rail", "warn", "PROJ_KID_TALLER", `nested rows are ${rail.kidHeight}px against a ${rail.rowHeight}px parent`);
      }
      if (rail.kidFont && rail.kidFont < 11) {
        record("rail", "warn", "PROJ_KID_TOO_SMALL", `nested rows are ${rail.kidFont}px; 11px is the floor`);
      }
      if (rail.indent > 26) {
        record("rail", "warn", "PROJ_INDENT_DEEP", `sessions sit ${rail.indent}px in; the rail reads as a tree after 26px`);
      }
      if (rail.hasRootRow && !rail.activeProjTag) {
        record("rail", "warn", "PROJ_ROOT_UNMARKED", "a project is active but nothing marks it as the current root");
      }
      if (rail.emptyCounts) {
        record("rail", "info", "PROJ_COUNT_NOISE", `${rail.emptyCounts} project(s) still print a "0" session count`);
      }
      record("rail", "info", "RAIL_SHAPE", `${rail.projects} project(s), ${rail.kidsRows} nested session row(s)`);
    }
  }

  /* Library: an index has to behave like one — real rows, real counts, a single
     hairline rhythm, and a filter that actually narrows. A panel showing "0"
     everywhere, or a tab that leaks the other kind, fails here. */
  if (!only || only === "library") {
    /* Seed one artifact through the API so the write -> index path is exercised,
       not just whatever the workspace happened to contain. */
    const seededArt = await page.evaluate(async () => {
      const r = await fetch("/api/artifacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Audit artifact", kind: "markdown", content: "# audit\n", folder: "Audit", pinned: true }),
      }).then((x) => x.json()).catch(() => null);
      return r?.artifact?.id || null;
    });
    if (!seededArt) record("library", "warn", "LIBRARY_SEED_FAILED", "could not create an artifact through POST /api/artifacts");
    await openView("library");
    await page.waitForTimeout(1200);
    const lib = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#libList .lib-row")];
      const heights = rows.map((r) => Math.round(r.getBoundingClientRect().height));
      const listEl = document.getElementById("libList");
      return {
        rows: rows.length,
        kinds: [...new Set(rows.map((r) => r.dataset.libkind))],
        groups: [...document.querySelectorAll("#libList .lib-group")].map((g) => g.textContent.trim()),
        stats: ["libStatArtifacts", "libStatFiles", "libStatIndexed", "libStatBytes"].map((id) => (document.getElementById(id)?.textContent || "").trim()),
        maxHeight: heights.length ? Math.max(...heights) : 0,
        truncatedNoTitle: rows.filter((r) => {
          const t = r.querySelector(".lib-title");
          return t && t.scrollWidth > t.clientWidth + 2 && !r.getAttribute("title");
        }).length,
        overflowX: listEl ? listEl.scrollWidth - listEl.clientWidth : 0,
      };
    });
    if (!lib.rows) record("library", "error", "LIBRARY_EMPTY", "the index rendered no rows against a seeded workspace");
    if (seededArt) {
      const artRow = await page.evaluate(() => {
        const row = [...document.querySelectorAll("#libList .lib-row")].find((r) => r.querySelector(".lib-title")?.textContent === "Audit artifact");
        if (!row) return null;
        const group = row.closest(".pv-list")?.querySelectorAll(".lib-group") ?? [];
        return { kind: row.dataset.libkind, grouped: [...group].some((g) => g.textContent.trim() === "Audit") };
      });
      if (!artRow) record("library", "error", "LIBRARY_ARTIFACT_MISSING", "an artifact created moments earlier does not appear in the index");
      else {
        if (artRow.kind !== "artifact") record("library", "warn", "LIBRARY_ARTIFACT_KIND", `the artifact row is tagged "${artRow.kind}"`);
        if (!artRow.grouped) record("library", "warn", "LIBRARY_FOLDER_UNGROUPED", "the artifact is listed outside its folder group");
      }
    }
    if (lib.stats.some((v) => !v || v === "—")) record("library", "warn", "LIBRARY_STAT_BLANK", `stat card blank: ${lib.stats.join(" / ")}`);
    if (lib.truncatedNoTitle) record("library", "warn", "LIBRARY_TRUNC_NO_TOOLTIP", `${lib.truncatedNoTitle} truncated row(s) carry no title`);
    if (lib.maxHeight > 48) record("library", "warn", "LIBRARY_ROWS_TALL", `rows reach ${lib.maxHeight}px; 48px is the ceiling for a list`);
    if (lib.overflowX > 1) record("library", "warn", "LIBRARY_OVERFLOW_X", `the list scrolls ${lib.overflowX}px horizontally`);

    await page.fill("#libSearch", "zzz-no-such-thing");
    await page.waitForTimeout(400);
    const filtered = await page.locator("#libList .lib-row").count();
    if (filtered !== 0) record("library", "warn", "LIBRARY_FILTER_DEAD", `a nonsense query still shows ${filtered} row(s)`);
    await page.fill("#libSearch", "");
    await page.waitForTimeout(300);

    await page.click('#libTabs [data-ltab="files"]');
    await page.waitForTimeout(400);
    const fileKinds = await page.evaluate(() => [...new Set([...document.querySelectorAll("#libList .lib-row")].map((r) => r.dataset.libkind))]);
    if (fileKinds.includes("artifact")) record("library", "warn", "LIBRARY_TAB_LEAK", "the Files tab is still showing artifacts");
    await page.click('#libTabs [data-ltab="all"]');
    await page.waitForTimeout(300);

    record("library", "info", "LIBRARY_SHAPE", `${lib.rows} row(s) across ${lib.groups.length} group(s); kinds: ${lib.kinds.join(", ") || "none"}`);

    /* Chats: the old Rollup modal is gone and this tab owns its data. The failure
       worth catching is a tab that looks switched but searches nothing. */
    const modalGone = await page.evaluate(() => !document.getElementById("crossSearchBg"));
    if (!modalGone) record("library", "warn", "LIBRARY_ROLLUP_MODAL_DUP", "the old cross-search modal is still in the DOM");

    await page.click('#libTabs [data-ltab="chats"]');
    await page.waitForTimeout(500);
    const chrome = await page.evaluate(() => ({
      statsHidden: document.getElementById("libStats")?.style.display === "none",
      daysShown: getComputedStyle(document.getElementById("libDays")).display !== "none",
      placeholder: document.getElementById("libSearch")?.placeholder || "",
    }));
    if (!chrome.daysShown) record("library", "warn", "LIBRARY_CHATS_NO_WINDOW", "the Chats tab hides the time window");
    if (!chrome.statsHidden) record("library", "warn", "LIBRARY_CHATS_STATS", "the file/artifact counters stay up while searching chats");
    if (!/chat/i.test(chrome.placeholder)) record("library", "warn", "LIBRARY_CHATS_PLACEHOLDER", `the field still says: ${chrome.placeholder}`);

    // The seeded sessions all contain their own title in a user message.
    await page.fill("#libSearch", "stream timing");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1400);
    const chats = await page.evaluate(() => ({
      hits: [...document.querySelectorAll("#libList .lib-hit")].map((h) => h.dataset.session),
      count: document.getElementById("libCount")?.textContent || "",
    }));
    if (chats.hits.length === 0) record("library", "error", "LIBRARY_CHATS_EMPTY", "searching a seeded session title returned no hits");
    if (new Set(chats.hits).size !== chats.hits.length) record("library", "warn", "LIBRARY_CHATS_DUPES", "the same chat is listed more than once");
    if (!/\d+ chats?/.test(chats.count)) record("library", "warn", "LIBRARY_CHATS_NO_COUNT", `hit count reads "${chats.count}"`);

    await page.click('#libTabs [data-ltab="all"]');
    await page.waitForTimeout(900);
    const restored = await page.evaluate(() => ({
      rows: document.querySelectorAll("#libList .lib-row").length,
      statsShown: document.getElementById("libStats")?.style.display !== "none",
      daysHidden: getComputedStyle(document.getElementById("libDays")).display === "none",
    }));
    if (!restored.rows) record("library", "warn", "LIBRARY_TAB_RESTORE", "returning to All did not restore the index");
    if (!restored.statsShown || !restored.daysHidden) record("library", "warn", "LIBRARY_CHROME_STUCK", "the Chats chrome did not revert");

    record("library", "info", "LIBRARY_CHATS", `${chats.hits.length} chat hit(s) for a seeded title, ${chats.count}`);
  }

  /* Rails and empty states: a scroll container must not cut a row in half, and
     a chart with nothing in it must say so instead of drawing bare axes. */
  if (!only || only === "evals" || only === "usage" || only === "rail") {
    currentView = "rail";
    await openView("chat");
    const rail = await page.evaluate(() => {
      const box = document.getElementById("railScroll");
      if (!box) return { missing: true };
      const br = box.getBoundingClientRect();
      const kids = [...box.querySelectorAll(".proj-kid")];
      const cut = kids.filter((k) => {
        const r = k.getBoundingClientRect();
        const visible = Math.min(r.bottom, br.bottom) - Math.max(r.top, br.top);
        return r.bottom > br.bottom + 1 && visible > 0 && visible < r.height * 0.55;
      }).length;
      const overflow = box.scrollHeight > box.clientHeight + 2;
      return { cut, overflow, faded: box.classList.contains("rail-fade") };
    });
    if (!rail.missing) {
      if (rail.cut) record("rail", "warn", "RAIL_CLIP", `${rail.cut} project chat row(s) cut through by the rail's scroll edge`);
      if (rail.faded && !rail.overflow) record("rail", "warn", "RAIL_FADE_STUCK", "the rail keeps its bottom fade with nothing left to scroll");
    } else {
      record("rail", "error", "RAIL_MISSING", "#railScroll is gone");
    }
    /* Search is a single magnifier in the header, like the reference client. The
       full-width field appears only while searching and must span the rail. */
    const searchClosed = await page.evaluate(() => {
      const btn = document.getElementById("sbSearchBtn");
      const row = document.getElementById("railSearchRow");
      if (!btn || !row) return null;
      return {
        inHeader: !!btn.closest(".sb-head"),
        expanded: btn.getAttribute("aria-expanded"),
        rowShown: getComputedStyle(row).display !== "none",
      };
    });
    if (!searchClosed) record("rail", "error", "RAIL_SEARCH_MISSING", "header search button or search row is gone");
    else {
      if (!searchClosed.inHeader) record("rail", "warn", "RAIL_SEARCH_POSITION", "the search control is not in the sidebar header");
      if (searchClosed.rowShown) record("rail", "warn", "RAIL_SEARCH_ALWAYS_OPEN", "the search field is visible before it is asked for");
      await page.click("#sbSearchBtn");
      await page.waitForTimeout(300);
      const opened = await page.evaluate(() => {
        const row = document.getElementById("railSearchRow");
        const bar = document.querySelector(".rail-search");
        const inp = document.getElementById("sessionSearchInput");
        const focused = document.activeElement === inp;
        const br = bar?.getBoundingClientRect();
        const pr = bar?.parentElement.getBoundingClientRect();
        return {
          shown: row ? getComputedStyle(row).display !== "none" : false,
          expanded: document.getElementById("sbSearchBtn")?.getAttribute("aria-expanded"),
          focused,
          ratio: br && pr && pr.width ? br.width / pr.width : 0,
          icon: !!bar?.querySelector(".rs-ic"),
        };
      });
      if (!opened.shown) record("rail", "warn", "RAIL_SEARCH_NOT_OPENING", "clicking the magnifier did not reveal the field");
      if (!opened.focused) record("rail", "warn", "RAIL_SEARCH_NOT_FOCUSED", "the field is revealed but not focused");
      if (opened.ratio < 0.9) record("rail", "warn", "RAIL_SEARCH_NARROW", `open search fills only ${Math.round(opened.ratio * 100)}% of the rail`);
      if (!opened.icon) record("rail", "warn", "RAIL_SEARCH_NO_ICON", "open search has no magnifier inside the field");
      await page.keyboard.type("zzzznothing");
      await page.waitForTimeout(500);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(500);
      const after = await page.evaluate(() => ({
        shown: document.getElementById("railSearchRow") ? getComputedStyle(document.getElementById("railSearchRow")).display !== "none" : true,
        value: document.getElementById("sessionSearchInput")?.value,
        rows: document.querySelectorAll("#savedChatsList [data-sid]").length,
      }));
      if (after.shown) record("rail", "warn", "RAIL_SEARCH_NO_ESCAPE", "Escape does not close the search field");
      if (after.value) record("rail", "warn", "RAIL_SEARCH_STALE_QUERY", "closing search left the query in the field");
      if (after.rows === 0) record("rail", "warn", "RAIL_SEARCH_STALE_FILTER", "the list is still filtered after search was closed");
      record("rail", "info", "RAIL_SEARCH", `${Math.round(opened.ratio * 100)}% wide, header=${searchClosed.inHeader}, escape clears=${!after.shown && !after.value}`);
    }

    /* The duplicate second list is gone for good. */
    const otherGone = await page.evaluate(() => ({
      wrap: !!document.getElementById("allProjectsWrap"),
      fn: typeof window.loadAllProjectsHistory,
    }));
    if (otherGone.wrap || otherGone.fn !== "undefined") record("rail", "warn", "RAIL_OTHER_FOLDERS_BACK", "the Other folders section reappeared");


    currentView = "usage";
    await openView("usage");
    const charts = await page.evaluate(() => ({
      empty: [...document.querySelectorAll("#usageDayChart .chart-empty, #usageWeekChart .chart-empty")].length,
      zeroRuns: (document.getElementById("usageModelRows")?.innerText || "").includes("No runs recorded"),
    }));
    if (charts.zeroRuns && charts.empty < 2) record("usage", "warn", "USAGE_EMPTY_CHART", "charts draw axes with no data instead of an empty-state note");
    record("usage", "info", "USAGE_CHARTS", `${charts.empty} empty-state note(s)`);

    currentView = "evals";
    await openView("evals");
    const ceHint = await page.evaluate(() => ({
      cases: document.querySelectorAll("#ceGrid .card").length,
      hint: /No custom cases yet/.test(document.getElementById("ceGrid")?.textContent || ""),
    }));
    if (ceHint.cases === 0 && !ceHint.hint) record("evals", "warn", "EVAL_EMPTY_HINT", "the custom-eval list is blank with no hint about where cases live");
  }

  /* A long tab strip must scroll, not wrap: a second ragged line of tabs reads
     as a layout bug, and a clipped last tab needs the edge fade to look scrollable. */
  if (!only || only === "security") {
    currentView = "security";
    await openView("security");
    const seg = await page.evaluate(() => {
      const el = document.getElementById("secTabs");
      if (!el) return null;
      const tops = new Set([...el.querySelectorAll("button")].map((b) => Math.round(b.getBoundingClientRect().top)));
      return {
        wrap: getComputedStyle(el).flexWrap,
        lines: tops.size,
        more: el.classList.contains("seg-more"),
        hidden: el.scrollWidth - el.clientWidth,
      };
    });
    if (!seg) record("security", "error", "SEC_TABS_MISSING", "#secTabs is gone");
    else {
      if (seg.wrap !== "nowrap") record("security", "warn", "TAB_STRIP_WRAP", `#secTabs still wraps (${seg.wrap})`);
      if (seg.lines > 1) record("security", "warn", "TAB_STRIP_MULTILINE", `${seg.lines} rows of tabs — the strip should scroll on one line`);
      if (seg.hidden > 6 && !seg.more) record("security", "warn", "TAB_STRIP_NO_FADE", `${seg.hidden}px of tabs are clipped with no edge fade`);
      record("security", "info", "SEC_TABS", `${seg.lines} row(s), ${Math.max(0, seg.hidden)}px off-screen, fade=${seg.more}`);
    }

    currentView = "usage";
    await openView("usage");
  }

  /* Automations and Mission Control: blank panels must explain themselves, and a
     zero KPI must not shout in a status colour. */
  if (!only || only === "auto" || only === "swarm") {
    currentView = "auto";
    await openView("auto");
    const auto = await page.evaluate(() => ({
      grid: (document.getElementById("autoGrid")?.textContent || "").trim(),
      runs: (document.getElementById("autoHistory")?.textContent || "").trim(),
      remLabel: (document.getElementById("addRemBtn")?.textContent || "").trim(),
    }));
    if (!/automation|job/i.test(auto.grid)) record("auto", "warn", "AUTO_EMPTY_HINT", "the empty automations panel says nothing about how to add a job");
    if (!/run/i.test(auto.runs)) record("auto", "warn", "AUTO_RUNS_HINT", "the Recent runs area is blank instead of saying what will appear there");
    if (/\(s\)/.test(auto.remLabel)) record("auto", "warn", "AUTO_UNIT_IN_LABEL", "the reminder button hides its unit in the label");
    record("auto", "info", "AUTO_EMPTY", `${auto.grid.slice(0, 40)}…`);

    currentView = "swarm";
    await openView("swarm");
    const kpi = await page.evaluate(() => {
      const ids = ["mcKpiRunning", "mcKpiPaused", "mcKpiDone"];
      return ids.map((id) => {
        const el = document.getElementById(id);
        return el ? { id, n: el.textContent.trim(), muted: /text-3/.test(el.style.color) } : null;
      }).filter(Boolean);
    });
    const loud = kpi.filter((k) => k.n === "0" && !k.muted).map((k) => k.id);
    if (loud.length) record("swarm", "warn", "KPI_ZERO_LOUD", `${loud.join(", ")} show a coloured zero`);
    record("swarm", "info", "KPI_ZEROS", kpi.map((k) => `${k.id}=${k.n}${k.muted ? "(quiet)" : ""}`).join(" "));
  }

  /* Updates: the panel must speak from the API, not from static markup. The
     interesting failure is silent drift — a version label that says 1.0.0
     forever, or a pill that appears for a release that does not exist. */
  if (!only || only === "updates") {
    const upd = await page.evaluate(async () => {
      const api = await fetch("/api/update").then((r) => r.json()).catch(() => null);
      if (window.openAppSettings) window.openAppSettings("about");
      await new Promise((r) => setTimeout(r, 1400));
      const txt = (id) => (document.getElementById(id)?.textContent || "").trim();
      return {
        api,
        version: txt("stAboutVersionText"),
        status: txt("stUpdateStatusText"),
        lastChecked: txt("stLastCheckedText"),
        pillVisible: document.getElementById("sbUpdatePill")?.classList.contains("visible") ?? null,
        installShown: document.getElementById("stInstallUpdateBtn")?.style.display !== "none",
      };
    });
    if (!upd.api) {
      record("updates", "error", "UPDATE_API_DEAD", "/api/update did not return JSON");
    } else {
      if (upd.version !== "Version " + upd.api.current) {
        record("updates", "warn", "UPDATE_VERSION_DRIFT", `About shows "${upd.version}" but the build reports ${upd.api.current}`);
      }
      if (!upd.status) record("updates", "error", "UPDATE_NO_STATUS", "the About tab shows no update status at all");
      if (/^Last checked: not yet/i.test(upd.lastChecked) && upd.api.checkedAt) {
        record("updates", "warn", "UPDATE_TIMESTAMP_STALE", `API checked at ${upd.api.checkedAt} but the panel says "${upd.lastChecked}"`);
      }
      if (Boolean(upd.api.available) !== Boolean(upd.pillVisible)) {
        record("updates", "warn", "UPDATE_PILL_MISMATCH", `available=${upd.api.available} but the sidebar pill visible=${upd.pillVisible}`);
      }
      if (upd.installShown && !(upd.api.available && upd.api.asset)) {
        record("updates", "warn", "UPDATE_INSTALL_OFFERED", "Install button is offered with no downloadable asset");
      }
    }
    await page.evaluate(() => document.getElementById("appBgClose")?.click?.());
    await page.evaluate(() => document.querySelector("#appSettingsBg")?.classList.remove("open"));
    await page.waitForTimeout(200);
  }

  if (!only || only === "sessions") {
    currentView = "chat";
    await openView("chat");
    const tabs = () => page.locator("#tabsStrip .thread-tab").count();
    const activeTabId = () => page.evaluate(() => state.activeTabId);
    const selectTabAt = async (i) => {
      await page.evaluate((idx) => {
        const tabsEls = [...document.querySelectorAll("#tabsStrip .thread-tab")];
        if (tabsEls[idx]) window.selectTab(tabsEls[idx].dataset.tid);
      }, i);
      await page.waitForTimeout(350);
    };

    // A new tab must start genuinely empty — not a copy of the one on screen.
    const beforeTabs = await tabs();
    await page.evaluate(() => document.getElementById("addTabBtn").click());
    await page.waitForTimeout(500);
    if ((await tabs()) !== beforeTabs + 1) record("sessions", "warn", "NO_NEW_TAB", "the + button did not add a tab");
    const freshTurns = await page.evaluate(() => document.querySelectorAll("#chatInner .turn").length);
    if (freshTurns !== 0) record("sessions", "error", "NEW_TAB_LEAKS_TRANSCRIPT", `a brand-new tab already shows ${freshTurns} transcript turn(s)`);
    const freshDraft = await page.evaluate(() => document.getElementById("promptInput").value);
    if (freshDraft) record("sessions", "warn", "NEW_TAB_LEAKS_DRAFT", `a brand-new tab inherited the composer text "${freshDraft.slice(0, 40)}"`);

    // Drafts belong to the tab they were typed in.
    await page.fill("#promptInput", "draft for tab two");
    await selectTabAt(0);
    const draftInFirst = await page.evaluate(() => document.getElementById("promptInput").value);
    if (draftInFirst === "draft for tab two") record("sessions", "error", "DRAFT_LEAK", "switching tabs carried the other tab's unsent draft into this one");
    await page.fill("#promptInput", "draft for tab one");
    await selectTabAt(beforeTabs);
    const draftBack = await page.evaluate(() => document.getElementById("promptInput").value);
    if (draftBack !== "draft for tab two") record("sessions", "warn", "DRAFT_NOT_RESTORED", `coming back to a tab lost its draft (composer shows "${draftBack.slice(0, 40)}")`);
    await page.fill("#promptInput", "");

    // The follow-up queue is per session. A prompt queued here must not appear
    // (or be sent) in another tab.
    await page.evaluate(() => { activeTab().streaming = true; });
    await page.fill("#promptInput", "queued follow-up for tab two");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
    const queuedHere = await page.evaluate(() => tabQueue().length);
    if (queuedHere !== 1) record("sessions", "warn", "QUEUE_LOST", "a prompt typed during a run was not queued");
    await selectTabAt(0);
    const queueElsewhere = await page.evaluate(() => ({
      len: tabQueue().length,
      visible: !!document.getElementById("queueBubbles")?.classList.contains("visible"),
      text: document.getElementById("queueBubblesList")?.innerText || "",
    }));
    if (queueElsewhere.len !== 0 || queueElsewhere.visible || /queued follow-up/.test(queueElsewhere.text)) {
      record("sessions", "error", "QUEUE_LEAK", "another tab shows a queue item that was queued in a different session");
    }
    const transcriptElsewhere = await page.evaluate(() => document.getElementById("chatInner").innerText);
    if (/queued follow-up/.test(transcriptElsewhere)) record("sessions", "error", "QUEUE_SENT_WRONG_TAB", "a queued prompt leaked into the transcript of another session");

    // End-to-end: a run streaming in tab A must never paint into tab B, and
    // coming back must show the reply once — not twice.
    await page.evaluate(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (input, init) => {
        if (String(input).includes("/api/chat") && !String(input).includes("/stop")) {
          const enc = new TextEncoder();
          const body = new ReadableStream({
            start(c) {
              const send = (t) => c.enqueue(enc.encode("data: " + JSON.stringify({ type: "text_delta", text: t }) + "\n\n"));
              send("Starting the slow reply.");
              setTimeout(() => { try { send(" Second part arrives."); } catch {} }, 1500);
              setTimeout(() => { try { c.close(); } catch {} }, 3400);
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        return window.__origFetch(input, init);
      };
    });
    await selectTabAt(0);
    await page.fill("#promptInput", "stream isolation probe");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
    await selectTabAt(beforeTabs);
    await page.waitForTimeout(700);
    const otherTabText = await page.evaluate(() => document.getElementById("chatInner").innerText);
    if (/Starting the slow reply/i.test(otherTabText)) record("sessions", "error", "STREAM_LEAKS_INTO_OTHER_TAB", "a reply streamed in one session appeared in another session's transcript");
    await selectTabAt(0);
    await page.waitForTimeout(1500);
    const backText = await page.evaluate(() => document.getElementById("chatInner").innerText);
    if (!/Starting the slow reply/i.test(backText)) record("sessions", "warn", "LIVE_TURN_LOST", "coming back to a running tab did not show the in-progress reply");
    if (!/Second part arrives/i.test(backText)) record("sessions", "warn", "LIVE_TURN_STALLED", "after returning to a running tab the reply stopped updating (the run kept writing into a detached node)");
    await page.waitForTimeout(3000);
    const done = await page.evaluate(() => {
      const t = document.getElementById("chatInner").innerText;
      return { starts: (t.match(/Starting the slow reply/gi) || []).length, full: /Starting the slow reply\.\s*Second part arrives\./i.test(t) };
    });
    if (done.starts > 1) record("sessions", "warn", "LIVE_REPLY_DUPLICATED", `the finished reply appears ${done.starts} times after switching away and back`);
    if (!done.full) record("sessions", "warn", "LIVE_REPLY_INCOMPLETE", "the finished reply is missing its second half in the transcript");
    await page.evaluate(() => { if (window.__origFetch) window.fetch = window.__origFetch; });

    // Clean up the synthetic run + queue so later probes start from a quiet app.
    await page.evaluate(() => {
      state.tabs.forEach((t) => { t.streaming = false; t.queue = []; });
      const inp = document.getElementById("promptInput");
      if (inp) inp.value = "";
      if (typeof renderQueueBar === "function") renderQueueBar();
      if (typeof window.closeTab === "function") {
        const extra = state.tabs[state.tabs.length - 1];
        if (state.tabs.length > 1 && extra && extra.id === state.activeTabId) window.closeTab(extra.id);
      }
    });
    await page.waitForTimeout(400);

    // Composer mechanics: Enter sends, Shift+Enter is a newline, and the box grows.
    const startTurns = await page.locator("#chatInner .turn").count();
    const h1 = await page.evaluate(() => document.getElementById("promptInput").getBoundingClientRect().height);
    await page.fill("#promptInput", "line one");
    for (let i = 2; i <= 5; i++) {
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("line " + i);
    }
    const multiline = await page.evaluate(() => document.getElementById("promptInput").value);
    const h2 = await page.evaluate(() => document.getElementById("promptInput").getBoundingClientRect().height);
    if (!multiline.includes("\n")) record("sessions", "error", "SHIFT_ENTER_SENDS", "Shift+Enter sent the message instead of adding a newline");
    if (h2 <= h1) record("sessions", "warn", "COMPOSER_NO_AUTOSIZE", `the composer stayed ${Math.round(h2)}px tall for five lines (started ${Math.round(h1)}px)`);
    if ((await page.locator("#chatInner .turn").count()) !== startTurns) record("sessions", "error", "SHIFT_ENTER_SENT_TURN", "a newline created a transcript turn");
    await page.fill("#promptInput", "");

    // Projects: create one through the modal, see it in the rail, delete it.
    await page.evaluate(() => document.getElementById("newProjectBtn")?.click());
    await page.waitForTimeout(500);
    const projOpen = await page.evaluate(() => document.getElementById("projBg")?.classList.contains("open"));
    if (!projOpen) record("sessions", "warn", "PROJECT_MODAL_DEAD", "the + button next to Projects opened nothing");
    else {
      await page.fill("#projNameIn", "Audit Project");
      await page.evaluate(() => document.getElementById("saveProjBtn").click());
      await page.waitForTimeout(1200);
      const listed = await page.evaluate(async () => {
        const r = await fetch("/api/projects").then((x) => x.json()).catch(() => ({}));
        return (r.projects || []).some((p) => p.name === "Audit Project");
      });
      if (!listed) record("sessions", "warn", "PROJECT_NOT_SAVED", "saving a project did not reach /api/projects");
      const inRail = await page.evaluate(() => (document.getElementById("projectsList")?.innerText || "").includes("Audit Project"));
      if (!inRail) record("sessions", "warn", "PROJECT_NOT_RENDERED", "a saved project is missing from the sidebar Projects list");
      await page.evaluate(async () => {
        const r = await fetch("/api/projects").then((x) => x.json()).catch(() => ({}));
        const p = (r.projects || []).find((x) => x.name === "Audit Project");
        if (p) await fetch("/api/projects/" + encodeURIComponent(p.id), { method: "DELETE" });
        // Deleting through the API leaves the active-project filter pointing at
        // a dead id, which would hide every session from the rail.
        state.activeProjectId = "";
        if (typeof loadProjects === "function") loadProjects();
        if (typeof loadSavedHistory === "function") await loadSavedHistory();
      });
    }

    await page.waitForTimeout(400); // let the project cleanup's own reload settle
    // A project id that no longer exists must not filter the whole rail away.
    const staleFilter = await page.evaluate(async () => {
      state.activeProjectId = "project-that-was-deleted";
      await loadProjects();
      return state.activeProjectId;
    });
    if (staleFilter) record("sessions", "warn", "STALE_PROJECT_FILTER", "a deleted project id stayed active and would hide every session");

    // Session list: paged, and clicking a row opens exactly one tab.
    await page.evaluate(() => {
      window.__origFetch2 = window.fetch;
      window.fetch = async (input, init) => {
        if (String(input).includes("/api/sessions") && !String(input).includes("/sessions/")) {
          const fake = Array.from({ length: 45 }, (_, i) => ({ sessionId: "stub-" + i, title: "Stub session " + (i + 1), mode: state.workspaceMode }));
          return new Response(JSON.stringify({ sessions: fake }), { headers: { "content-type": "application/json" } });
        }
        return window.__origFetch2(input, init);
      };
      sessionListLimit = SESSION_PAGE;
    });
    await page.evaluate(() => loadSavedHistory());
    await page.waitForTimeout(600);
    const paged = await page.evaluate(() => ({
      rows: document.querySelectorAll("#savedChatsList .sb-thread").length,
      label: document.getElementById("sessionMoreBtn")?.textContent || "",
    }));
    if (paged.rows !== 40) record("sessions", "warn", "SESSION_LIST_UNPAGED", `the rail rendered ${paged.rows} session rows instead of one page of 40`);
    if (!/Show 5 more/.test(paged.label)) record("sessions", "warn", "SESSION_MORE_MISSING", `the rail gave no way to reach older sessions (footer: "${paged.label}")`);
    await page.evaluate(() => document.getElementById("sessionMoreBtn")?.click());
    await page.waitForTimeout(600);
    const expanded = await page.evaluate(() => document.querySelectorAll("#savedChatsList .sb-thread").length);
    if (expanded !== 45) record("sessions", "warn", "SESSION_MORE_DEAD", `"Show more" listed ${expanded} of 45 sessions`);
    await page.evaluate(async () => { window.fetch = window.__origFetch2; window.sessionListLimit = 40; await loadSavedHistory(); });
    await page.waitForTimeout(700);

    const realRows = await page.locator("#savedChatsList .sb-thread").count();
    if (realRows > 0) {
      const sid = await page.evaluate(() => document.querySelector("#savedChatsList .sb-thread")?.dataset.sid || "");
      const tabsBefore = await tabs();
      await page.evaluate(() => document.querySelector("#savedChatsList .sb-thread")?.click());
      await page.waitForTimeout(1200);
      const opened = await page.evaluate(() => ({
        active: state.activeTabId,
        turns: document.querySelectorAll("#chatInner .turn").length,
        tabs: document.querySelectorAll("#tabsStrip .thread-tab").length,
      }));
      if (sid && opened.active !== sid) record("sessions", "warn", "HISTORY_ROW_DEAD", `clicking the rail row for "${sid}" left "${opened.active}" active`);
      if (sid && opened.active === sid && opened.turns === 0) record("sessions", "warn", "HISTORY_ROW_EMPTY", "the session opened with an empty transcript");
      if (opened.tabs > tabsBefore + 1) record("sessions", "warn", "HISTORY_ROW_SPAWNED_TABS", `one click opened ${opened.tabs - tabsBefore} tabs`);
      await page.evaluate(() => document.querySelector("#savedChatsList .sb-thread")?.click());
      await page.waitForTimeout(900);
      if ((await tabs()) > opened.tabs) record("sessions", "warn", "HISTORY_ROW_DUPLICATES_TAB", "re-opening the same session opened a second tab for it");
    }

    // Calm: the stop control uses the product's warm ink (not neutral black),
    // and the working mascot breathes on a slow cycle instead of hopping.
    const calm = await page.evaluate(async () => {
      const btn = document.getElementById("composerActionBtn");
      const prev = btn?.dataset.state;
      const toRgb = (css) => {
        if (!css || !/^rgba?\(/.test(css)) return [];
        return (css.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
      };
      if (btn) btn.dataset.state = "stop";
      // The control cross-fades between states; read after the transition
      // settles or we would report the outgoing colour as the new one.
      await new Promise((r) => setTimeout(r, 360));
      const bg = toRgb(getComputedStyle(btn).backgroundColor);
      if (btn) btn.dataset.state = prev || "mic";
      const host = document.createElement("div");
      host.className = "is-working";
      host.style.cssText = "position:fixed;left:-9999px;top:0";
      host.innerHTML = '<svg class="lc-mascot-svg"></svg>';
      document.body.appendChild(host);
      const svg = host.querySelector("svg");
      const an = getComputedStyle(svg);
      const anim = { name: an.animationName, duration: an.animationDuration, iteration: an.animationIterationCount };
      host.remove();
      return { bg, anim };
    });
    const [br, bgG, bb] = calm.bg;
    if ([br, bgG, bb].every((n) => Number.isFinite(n))) {
      const spread = Math.max(br, bgG, bb) - Math.min(br, bgG, bb);
      if (spread <= 8) record("sessions", "warn", "STOP_NOT_THEMED", `the stop button is still neutral black (rgb(${calm.bg.slice(0, 3).join(",")})) in the warm palette`);
      else if (br < bgG || bgG < bb) record("sessions", "warn", "STOP_COLD_HUE", "the stop button is tinted cool instead of warm");
    }
    if (calm.anim.name && calm.anim.name !== "none") {
      const dur = parseFloat(calm.anim.duration) * (/ms$/.test(calm.anim.duration) ? 0.001 : 1);
      const loopsForever = /infinite/.test(calm.anim.iteration || "");
      if (loopsForever && dur < 2) record("sessions", "warn", "MASCOT_TOO_BUSY", `the working mascot loops "${calm.anim.name}" every ${dur}s — too fast to read as calm`);
    } else record("sessions", "warn", "MASCOT_NO_MOTION", "the working mascot has no motion at all");

    // The rail remembers its collapsed state; a fresh page must honour it.
    await page.evaluate(() => document.getElementById("toggleSidebarBtn")?.click());
    await page.waitForTimeout(300);
    const collapsedNow = await page.evaluate(() => document.getElementById("sidebar")?.classList.contains("collapsed"));
    if (!collapsedNow) record("sessions", "warn", "SIDEBAR_NO_COLLAPSE", "the collapse control did not collapse the rail");
    const persisted = await page.evaluate(() => localStorage.getItem("lightcode4-sidebar-collapsed"));
    if (persisted !== "1") record("sessions", "warn", "SIDEBAR_NOT_PERSISTED", "the collapsed state was not written to storage");
    const p2 = await context.newPage();
    await p2.goto(url, { waitUntil: "domcontentloaded" });
    await p2.waitForTimeout(1600);
    const restored = await p2.evaluate(() => document.getElementById("sidebar")?.classList.contains("collapsed"));
    if (!restored) record("sessions", "warn", "SIDEBAR_STATE_LOST", "a reload brought the rail back expanded");
    await p2.close();
    await page.evaluate(() => document.getElementById("sbPinBtn")?.click());
    await page.waitForTimeout(300);

    // The </> switch hides the engineering rail and returns to chat instead of
    // stranding you on a view whose nav entry just disappeared.
    await page.evaluate(() => document.querySelector('#workspaceModeSwitch [data-wmode="chat"]')?.click());
    await page.waitForTimeout(700);
    const chatMode = await page.evaluate(() => ({
      hidden: getComputedStyle(document.querySelector('.sb-btn[data-view="git"]')).display === "none",
      view: document.querySelector(".view.active")?.id,
      label: document.getElementById("navThreadsLabel")?.textContent,
    }));
    if (!chatMode.hidden) record("sessions", "warn", "CODE_NAV_IN_CHAT_MODE", "engineering-only nav is still visible in chat mode");
    if (chatMode.view !== "view-chat") record("sessions", "warn", "MODE_SWITCH_STRANDED", `switching to chat mode left the app on ${chatMode.view}`);
    if (chatMode.label !== "Chats") record("sessions", "warn", "MODE_LABEL", `chat mode still labels the list "${chatMode.label}"`);
    await page.evaluate(() => document.querySelector('#workspaceModeSwitch [data-wmode="code"]')?.click());
    await page.waitForTimeout(600);
    const backToCode = await page.evaluate(() => ({
      shown: getComputedStyle(document.querySelector('.sb-btn[data-view="git"]')).display !== "none",
      label: document.getElementById("navThreadsLabel")?.textContent,
    }));
    if (!backToCode.shown) record("sessions", "warn", "CODE_NAV_MISSING", "returning to code mode did not restore the engineering nav");
  }

  // ---- Coding loop: create → edit → mark dirty → save → verify on disk -----
  if (!only || only === "skills" || only === "studio") {
    currentView = "studio";
    await openView("skills");
    // The file drawer is closed on boot; open it the way a user would. (A hover
    // tooltip can sit over the button, so dispatch the click directly.)
    await page.evaluate(() => document.getElementById("openFilesBtn")?.click());
    await page.waitForTimeout(800);
    await page.locator('.file-row').first().waitFor({ timeout: 8000 }).catch(() => {});
    const fileItem = page.locator('.file-row').first();
    if ((await page.locator('.file-row').count()) === 0) {
      record("studio", "warn", "NO_FILE_TREE", "no file rows rendered in the Files drawer");
    } else {
      await page.evaluate((rel) => window.openFile?.(rel), await fileItem.getAttribute("data-path").catch(() => null) ?? await page.evaluate(() => document.querySelector(".file-row")?.textContent.trim()));
      await page.waitForTimeout(1200);
      const editorText = await page.locator("#fileEditor").inputValue().catch(() => "");
      if (!editorText) record("studio", "warn", "EDITOR_EMPTY", "clicking a file did not load its content into #fileEditor");
      const listed = await page.evaluate(() => [...document.querySelectorAll(".file-row")].map((r) => r.textContent.trim()));
      const noise = listed.filter((f) => f.startsWith(".harness/") || f.startsWith("node_modules/") || f.endsWith(".DS_Store"));
      if (noise.length) record("studio", "warn", "INTERNAL_FILES_LISTED", `workspace listing exposes ${noise.slice(0, 3).join(", ")}`);
    }

    // End-to-end editing loop inside a throwaway workspace.
    // The drawer may have been dismissed by the earlier probes; re-open it so the
    // editor is actually on screen for the loop below.
    await page.evaluate(() => {
      const d = document.getElementById("rightDrawer");
      if (!d || !d.classList.contains("open")) document.getElementById("openFilesBtn")?.click();
    });
    await page.waitForTimeout(700);

    const probeRel = "audit-note.txt";
    const nativeDialogs = [];
    const onDialog = async (d) => { nativeDialogs.push(d.message()); await d.dismiss(); };
    page.on("dialog", onDialog);
    await page.evaluate(() => document.getElementById("newFileBtn")?.click());
    await page.waitForTimeout(500);
    const askOpen = await page.evaluate(() => document.getElementById("lcDialogBg")?.classList.contains("open"));
    if (!askOpen) record("studio", "warn", "NATIVE_PROMPT", `+ New still uses a native prompt (${nativeDialogs[0] || "no dialog"})`);
    else {
      await page.fill("#lcDialogInput", probeRel);
      await page.keyboard.press("Enter");
    }
    await page.waitForTimeout(1200);
    page.off("dialog", onDialog);
    if (nativeDialogs.length) record("studio", "warn", "NATIVE_PROMPT", `a native dialog appeared: ${nativeDialogs[0]}`);
    let created = false;
    for (let i = 0; i < 20 && !created; i++) {
      await page.waitForTimeout(200);
      created = await page.evaluate(async (rel) => (await fetch("/api/file?path=" + encodeURIComponent(rel))).ok, probeRel);
    }
    if (!created) record("studio", "warn", "NEW_FILE_DEAD", `the + New button (prompt: "${dialogs[0] || "none"}") created no file`);
    await page.evaluate((rel) => window.openFile?.(rel), probeRel);
    let loaded = "";
    for (let i = 0; i < 25; i++) {
      await page.waitForTimeout(200);
      loaded = await page.evaluate(() => document.getElementById("editingPath")?.textContent?.trim() || "");
      if (loaded === probeRel) break;
    }
    if (loaded !== probeRel) record("studio", "warn", "EDITOR_NOT_BOUND", `openFile("${probeRel}") did not bind the editor (header shows "${loaded}")`);
    else {
      await page.fill("#fileEditor", "line one\nline two from the audit\n");
      await page.waitForTimeout(200);
      const dirty = await page.evaluate(() => getComputedStyle(document.getElementById("fileDirtyDot")).display !== "none");
      if (!dirty) record("studio", "warn", "NO_DIRTY_INDICATOR", "editing a file did not surface the unsaved indicator");
      await page.keyboard.press("Meta+s");
      await page.waitForTimeout(800);
      const persisted = await page.evaluate(async (rel) => {
        const r = await fetch("/api/file?path=" + encodeURIComponent(rel));
        if (!r.ok) return false;
        const j = await r.json();
        return (j.content || "").includes("line two from the audit");
      }, probeRel);
      if (!persisted) record("studio", "warn", "SAVE_FAILED", "⌘S did not persist the edited file");
    }
    await page.evaluate((rel) => fetch("/api/file?path=" + encodeURIComponent(rel), { method: "DELETE" }), probeRel);
    await page.evaluate(() => document.getElementById("closeDrawerBtn")?.click());
    await page.waitForTimeout(200);
  }


  // ---- Feature depth: the affordances inside chat that make it usable ------
  if (!only || only === "chat") {
    currentView = "features";
    await openView("chat");

    const bars = await page.evaluate(() => {
      const agent = document.querySelector(".turn.agent .reply-actions");
      const userActs = document.querySelector(".turn.user .turn-acts, .turn.user .msg-acts, .turn.user .user-acts");
      return {
        agentActs: agent ? [...agent.querySelectorAll(".reply-act")].map((b) => b.dataset.a) : null,
        userActs: userActs ? [...userActs.querySelectorAll("button")].map((b) => (b.dataset.a || b.title || "").trim()).filter(Boolean).length : null,
        hasTrail: !!(agent && agent.querySelector("[data-a='trail']")),
      };
    });
    if (!bars.agentActs) record("features", "warn", "NO_REPLY_ACTIONS", "assistant turns render no action bar");
    else {
      for (const need of ["copy", "retry", "fork", "speak"]) {
        if (!bars.agentActs.includes(need)) record("features", "warn", "MISSING_REPLY_ACTION", `assistant action bar has no "${need}"`);
      }
    }

    // Help overlay through its real keyboard entry point.
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("?");
    await page.waitForTimeout(350);
    const help = await page.evaluate(() => {
      const bg = document.getElementById("helpBg");
      if (!bg || !bg.classList.contains("open")) return { open: false, rows: 0 };
      return { open: true, rows: bg.querySelectorAll("kbd, .kbd, tr, li").length };
    });
    if (!help.open) record("features", "warn", "NO_SHORTCUT_HELP", `"?" did not open a shortcuts overlay`);
    else if (help.rows < 8) record("features", "warn", "THIN_SHORTCUT_HELP", `shortcut overlay lists only ${help.rows} entries`);
    await page.keyboard.press("Escape");

    // Command palette must expose real commands, not an empty shell.
    await page.keyboard.press("Meta+k");
    await page.waitForTimeout(300);
    const pal = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#palList .pal-row")];
      return { open: document.getElementById("palBg")?.classList.contains("open"), n: rows.length, first: rows.slice(0, 5).map((r) => r.textContent.trim()) };
    });
    if (!pal.open) record("features", "warn", "NO_PALETTE", "Meta+K did not open the command palette");
    else if (pal.n < 5) record("features", "warn", "THIN_PALETTE", `palette exposes only ${pal.n} commands`);
    await page.keyboard.press("Escape");

    // Advertised shortcuts must actually be wired.
    const tabsBefore = await page.evaluate(() => document.querySelectorAll("#tabsStrip .thread-tab").length);
    await page.keyboard.press("Meta+t");
    await page.waitForTimeout(400);
    const tabsAfter = await page.evaluate(() => document.querySelectorAll("#tabsStrip .thread-tab").length);
    if (tabsAfter <= tabsBefore) record("features", "warn", "SHORTCUT_DEAD", "⌘T is advertised but created no tab");

    await page.keyboard.press("Meta+,");
    await page.waitForTimeout(400);
    const settingsOpen = await page.evaluate(() => document.getElementById("appSettingsBg")?.classList.contains("open"));
    if (!settingsOpen) record("features", "warn", "SHORTCUT_DEAD", "⌘, is advertised but opened no settings");
    await page.keyboard.press("Escape");

    // Streaming must flip the composer into a stoppable state.
    const turnsBefore = await page.locator(".turn").count();
    await page.fill("#promptInput", "count slowly to fifty, one number per line");
    await page.keyboard.press("Enter");
    let sawStop = false;
    for (let i = 0; i < 60; i++) {
      await page.waitForTimeout(80);
      const st = await page.evaluate(() => document.getElementById("composerActionBtn")?.dataset.state || "");
      if (st === "stop" || st === "recording") { sawStop = true; break; }
    }
    const turnsAfter = await page.locator(".turn").count();
    if (turnsAfter <= turnsBefore) record("features", "warn", "SEND_FAILED", "pressing Enter in the composer added no turn");
    else if (!sawStop) record("features", "warn", "NO_STOP_STATE", "composer never offered a stop control while the reply streamed");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(600);
    const residue = await page.evaluate(() => document.getElementById("composerActionBtn")?.dataset.state || "");
    if (residue === "stop") record("features", "warn", "STOP_STUCK", "stop control stayed active after Escape");
  }

  // ---- Dialogs: in-app, focus-trapped, focus restoring ---------------------
  currentView = "dialogs";
  await openView("chat");
  const openerFocused = await page.evaluate(() => {
    const b = document.getElementById("openAppSettingsBtn");
    b.focus();
    b.click();
    return document.activeElement?.id;
  });
  await page.waitForTimeout(500);
  const modalState = await page.evaluate(() => {
    const bg = document.getElementById("appSettingsBg");
    const last = [...bg.querySelectorAll("button, a[href], input:not([hidden]), select, textarea")]
      .filter((el) => el.getBoundingClientRect().width > 1)[0];
    const insidenow = bg.contains(document.activeElement);
    // Jump to the last focusable and Tab: focus must wrap, not escape.
    const items = [...bg.querySelectorAll("button, a[href], input, select, textarea")]
      .filter((el) => el.getBoundingClientRect().width > 1);
    const lastEl = items[items.length - 1];
    lastEl?.focus();
    return { insideOnOpen: insidenow, hasLast: !!lastEl };
  });
  await page.keyboard.press("Tab");
  const trapped = await page.evaluate(() => document.getElementById("appSettingsBg").contains(document.activeElement));
  if (!modalState.insideOnOpen) record("dialogs", "warn", "MODAL_NO_FOCUS", "opening a modal did not move focus inside it");
  if (modalState.hasLast && !trapped) record("dialogs", "warn", "MODAL_FOCUS_ESCAPE", "Tab escapes the open modal into the page behind");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const restored = await page.evaluate(() => document.activeElement?.id || "");
  if (restored !== "openAppSettingsBtn") record("dialogs", "warn", "MODAL_FOCUS_NOT_RESTORED", `focus returned to "${restored || "body"}" instead of the opener`);

  // ---- Skills grid must window its render --------------------------------
  currentView = "skills-grid";
  await openView("skills");
  await page.evaluate(() => {
    window.GALLERY_PAGE_SIZE = 8;
    // Re-run the render so the new page size takes effect.
    document.getElementById("galleryFilterInput").dispatchEvent(new Event("input"));
  });
  await page.waitForTimeout(1200);
  const firstPage = await page.evaluate(() => ({
    cards: document.querySelectorAll("#galleryGrid .sk-card").length,
    more: !!document.getElementById("galleryMoreBtn"),
  }));
  if (firstPage.cards > 9) record("skills-grid", "warn", "GALLERY_UNWINDOWED", `grid rendered ${firstPage.cards} cards despite a page size of 8`);
  if (firstPage.more) {
    await page.evaluate(() => document.getElementById("galleryMoreBtn").click());
    await page.waitForTimeout(600);
    const grown = await page.evaluate(() => document.querySelectorAll("#galleryGrid .sk-card").length);
    if (grown <= firstPage.cards) record("skills-grid", "warn", "GALLERY_MORE_DEAD", `"Show more" did not add cards (${firstPage.cards} → ${grown})`);
  }
  await page.evaluate(() => { delete window.GALLERY_PAGE_SIZE; });

  // ---- Panels must survive a view switch -----------------------------------
  currentView = "layout";
  await openView("git");
  await page.evaluate(() => document.getElementById("openFilesBtn")?.click());
  await page.waitForTimeout(700);
  const offChat = await page.evaluate(() => {
    const d = document.getElementById("rightDrawer");
    const r = d.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), inBody: d.parentElement === document.body };
  });
  if (offChat.w < 200 || offChat.h < 200) {
    record("layout", "warn", "DRAWER_INVISIBLE_OFF_CHAT", `Files drawer opens at ${offChat.w}x${offChat.h} outside the chat view`);
  }
  // On a wide viewport the page must make room for the drawer instead of being
  // covered, and the drawer's own tab strip must not clip its close button.
  const fit = await page.evaluate(() => {
    const d = document.getElementById("rightDrawer").getBoundingClientRect();
    const page = document.querySelector(".view.active .page-wrap, .view.active .page")?.getBoundingClientRect();
    const close = document.getElementById("closeDrawerBtn")?.getBoundingClientRect();
    return {
      overlap: page ? Math.round(page.right - d.left) : 0,
      closeInside: close ? close.right <= d.right + 1 && close.width > 0 : false,
      vw: innerWidth,
    };
  });
  if (fit.vw >= 1280 && fit.overlap > 1) {
    record("layout", "warn", "DRAWER_COVERS_CONTENT", `at ${fit.vw}px the drawer covers ${fit.overlap}px of page content instead of reserving space`);
  }
  if (!fit.closeInside) record("layout", "warn", "DRAWER_CLOSE_CLIPPED", "the drawer close button sits outside the drawer");
  await page.evaluate(() => document.getElementById("closeDrawerBtn")?.click());
  await openView("chat");
  await page.evaluate(() => document.getElementById("openFilesBtn")?.click());
  await page.waitForTimeout(600);
  const onChat = await page.evaluate(() => {
    const d = document.getElementById("rightDrawer");
    const r = d.getBoundingClientRect();
    return { w: Math.round(r.width), docked: d.parentElement !== document.body };
  });
  if (!(onChat.w > 200) || !onChat.docked) {
    record("layout", "warn", "DRAWER_NOT_REDOCKED", `Files drawer in chat is ${onChat.w}px wide (docked: ${onChat.docked})`);
  }
  await page.evaluate(() => document.getElementById("closeDrawerBtn")?.click());

  // ---- Interactive controls that must actually do something -----------------
  currentView = "controls";
  const controlProbes = [
    {
      name: "Settings modal",
      open: async () => page.evaluate(() => document.getElementById("openAppSettingsBtn")?.click()),
      visible: async () => page.evaluate(() => document.getElementById("appSettingsBg")?.classList.contains("open")),
      close: () => page.keyboard.press("Escape"),
    },
    {
      name: "Command palette (⌘K)",
      open: async () => page.keyboard.press("Meta+k"),
      visible: async () => page.evaluate(() => document.getElementById("palBg")?.classList.contains("open")),
      close: () => page.keyboard.press("Escape"),
    },
    {
      name: "Model picker",
      open: async () => page.evaluate(() => document.getElementById("modelPopBtn")?.click()),
      visible: async () =>
        page.evaluate(() => {
          const el = document.getElementById("modelPopover");
          if (!el) return false;
          return el.classList.contains("open") && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 10;
        }),
      close: () => page.keyboard.press("Escape"),
    },
    {
      name: "Terminal pane",
      open: () => page.evaluate(() => document.getElementById("openTerminalBtn")?.click()),
      visible: async () =>
        (await page.evaluate(() => {
          const el = document.getElementById("dp-terminal");
          return !!el && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 20;
        })),
      close: async () => {
        await page.evaluate(() => document.getElementById("closeDrawerBtn")?.click());
      },
    },
    {
      name: "New session tab",
      open: () => page.evaluate(() => document.getElementById("addTabBtn")?.click()),
      visible: async () => page.evaluate(() => document.querySelectorAll("#tabsStrip .thread-tab").length >= 2),
      close: async () => {},
    },
  ];
  for (const probe of controlProbes) {
    await page.keyboard.press("Escape").catch(() => {});
    const beforeCount = await page.evaluate(() => document.querySelectorAll("#tabsStrip .thread-tab").length);
    await probe.open().catch(() => {});
    await page.waitForTimeout(400);
    let ok = await probe.visible().catch(() => false);
    if (!ok) {
      // Some controls sit behind a closing overlay or need a second activation.
      await page.waitForTimeout(300);
      await probe.open().catch(() => {});
      await page.waitForTimeout(400);
      ok = await probe.visible().catch(() => false);
    }
    if (!ok) record("controls", "warn", "CONTROL_DEAD", `"${probe.name}" did not produce a visible result`);
    const afterCount = await page.evaluate(() => document.querySelectorAll("#tabsStrip .thread-tab").length);
    if (probe.name === "New session tab" && afterCount <= beforeCount) {
      record("controls", "warn", "TAB_NOT_CREATED", `clicking + left the tab count at ${beforeCount}`);
    }
    await probe.close().catch(() => {});
    await page.waitForTimeout(250);
  }

  // ---- Accessibility: keyboard reachability of the primary action ---------
  currentView = "a11y";
  const a11y = await page.evaluate(() => {
    const focusables = [...document.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')];
    const visible = focusables.filter((el) => el.getBoundingClientRect().width > 0);
    const unlabelled = visible.filter((el) => {
      const label = (el.getAttribute("aria-label") || el.textContent || "").trim();
      const title = el.getAttribute("title") || "";
      const imgAlt = el.querySelector?.("img[alt]")?.getAttribute("alt") || "";
      return !label && !title && !imgAlt && !el.id;
    });
    const imgs = [...document.querySelectorAll("img")].filter((i) => !i.hasAttribute("alt"));
    return { visible: visible.length, unlabelled: unlabelled.length, imgsNoAlt: imgs.length };
  });
  if (a11y.unlabelled > 0) record("a11y", "warn", "UNLABELLED_CONTROLS", `${a11y.unlabelled}/${a11y.visible} focusable controls have no accessible name`);
  if (a11y.imgsNoAlt > 0) record("a11y", "warn", "IMG_NO_ALT", `${a11y.imgsNoAlt} <img> without alt`);

  // ---- Responsive: the same shell at 390px --------------------------------
  currentView = "responsive";
  // The composer only exists inside the chat view; the sweep above ends elsewhere.
  await openView("chat");
  // Close any drawer left open by earlier steps so the measurement is of the bare shell.
  await page.evaluate(() => {
    document.getElementById("closeDrawerBtn")?.click();
    document.getElementById("mobileNavScrim")?.remove();
    document.getElementById("sidebar")?.classList.remove("mobile-open");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(700);
  const mobile = await page.evaluate(() => {
    const doc = document.documentElement;
    const composer = document.querySelector("#promptInput");
    const r = composer?.getBoundingClientRect();
    // On-screen is not enough: something may be layered over it (an open drawer).
    const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
    const reachable = !!hit && (hit === composer || composer.contains(hit));
    return {
      overflowX: doc.scrollWidth - doc.clientWidth,
      composerWidth: r ? Math.round(r.width) : 0,
      composerVisible: !!r && r.width > 120 && r.bottom <= window.innerHeight + 1,
      reachable,
      coverer: reachable ? null : (hit?.id || hit?.className || "").toString().slice(0, 40),
    };
  });
  if (mobile.overflowX > 4) record("responsive", "warn", "MOBILE_H_OVERFLOW", `390px viewport scrolls horizontally by ${mobile.overflowX}px`);
  if (!mobile.composerVisible) record("responsive", "warn", "MOBILE_COMPOSER", `composer is clipped at 390px (width ${mobile.composerWidth}px)`);
  if (!mobile.reachable) record("responsive", "warn", "MOBILE_COMPOSER_COVERED", `composer is covered by "${mobile.coverer}" at 390px`);
  const clippedChips = await page.evaluate(() => {
    const card = document.querySelector(".composer-card")?.getBoundingClientRect();
    if (!card) return ["<no composer>"];
    return [...document.querySelectorAll(".composer-actions .comp-left > *, .composer-actions .comp-right > *")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > card.right + 1 || r.left < card.left - 1);
      })
      .map((el) => (el.id || el.className || el.textContent.trim()).slice(0, 24));
  });
  if (clippedChips.length) record("responsive", "warn", "MOBILE_CHIP_CLIPPED", `composer controls overflow at 390px: ${clippedChips.slice(0, 4).join(", ")}`);
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, "mobile.png") }).catch(() => {});

  // ---- Reduced motion: honour the OS preference ---------------------------
  currentView = "motion";
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(250);
  const motion = await page.evaluate(() => {
    const offenders = [];
    for (const el of [...document.querySelectorAll("body *")].slice(0, 4000)) {
      const cs = getComputedStyle(el);
      if (cs.animationName === "none") continue;
      const d = parseFloat(cs.animationDuration) || 0;
      if (d > 0.1) offenders.push((el.id || el.className || el.tagName).toString().slice(0, 40) + ":" + d + "s");
    }
    return offenders.slice(0, 4);
  });
  if (motion.length) record("motion", "warn", "MOTION_NOT_REDUCED", `animations still run under prefers-reduced-motion: ${motion.join(", ")}`);
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // ---- Dark mode ----------------------------------------------------------
  currentView = "theme";
  // Widen first: the nav rail is off-canvas while the viewport is still phone-sized.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await openView("chat");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(400);
  const contrast = await page.evaluate(() => {
    const parse = (c) => {
      const m = /rgba?\(([^)]+)\)/.exec(c);
      if (!m) return null;
      const [r, g, b, a = "1"] = m[1].split(",").map((v) => parseFloat(v));
      return { r, g, b, a: parseFloat(a) };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bgOf = (el) => {
      let node = el;
      while (node) {
        const c = parse(getComputedStyle(node).backgroundColor);
        if (c && c.a > 0.5) return c;
        node = node.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const bad = [];
    for (const el of [...document.querySelectorAll("p, span, div, button, a, label")].slice(0, 4000)) {
      if (!el.textContent?.trim()) continue;
      if (el.children.length > 0) continue;
      if (el.closest("[aria-hidden='true']")) continue;
      // Decorative glyph runs (ambient animation) are not readable text.
      const t = el.textContent.trim();
      if (!/[A-Za-z]{2,}|[0-9]{2,}|\s/.test(t) || /^[^A-Za-z0-9\u00C0-\uFFFF]+$/.test(t)) continue;
      if (t.length < 3) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const fg = parse(getComputedStyle(el).color);
      if (!fg) continue;
      const bg = bgOf(el);
      const l1 = lum(fg);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 3) bad.push({ text: el.textContent.trim().slice(0, 40), ratio: Number(ratio.toFixed(2)) });
      if (bad.length > 12) break;
    }
    return bad;
  });
  for (const c of contrast) record("theme", "warn", "LOW_CONTRAST", `"${c.text}" is ${c.ratio}:1 on its background (light mode)`);

  const summary = {
    url,
    workspace,
    views: targets.map((v) => v.id),
    elapsedMs: Date.now() - started,
    consoleErrors,
    pageErrors,
    failedRequests,
    findings,
  };

  await context.close();
  await browser.close();
  await srv.close().catch(() => {});

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const byLevel = (lvl) => findings.filter((f) => f.level === lvl);
    console.log(`UI audit — ${url} (${((Date.now() - started) / 1000).toFixed(1)}s, ${targets.length} views)`);
    console.log(`  console errors: ${consoleErrors.length} · page exceptions: ${pageErrors.length} · failed requests: ${failedRequests.length}`);
    for (const f of findings) console.log(`  [${f.level.toUpperCase()}] ${f.view} · ${f.code} — ${f.detail}`);
    if (consoleErrors.length) {
      console.log("\n  Console errors:");
      for (const e of consoleErrors.slice(0, 20)) console.log(`   ${e.view}: ${e.text.slice(0, 200)}`);
    }
    if (pageErrors.length) {
      console.log("\n  Page exceptions:");
      for (const e of pageErrors.slice(0, 20)) console.log(`   ${e.view}: ${e.text.slice(0, 200)}`);
    }
    if (failedRequests.length) {
      console.log("\n  Failed requests:");
      for (const r of failedRequests.slice(0, 20)) console.log(`   ${r.view}: ${r.url} (${r.failure})`);
    }
    console.log(
      `\n  ${byLevel("error").length} error(s), ${byLevel("warn").length} warning(s), ${byLevel("info").length} note(s)`,
    );
  }
}

await main();
