import { execFile } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Browser, Page } from "playwright-core";
import type { ImageAttachment, ToolDefinition } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface BrowserActuationRules {
  allowedUrls: string[];
  deniedUrls: string[];
  downloadDir: string;
}

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  ts: number;
}

function matchUrlRulePattern(targetUrl: string, rawPattern: string): boolean {
  const pat = rawPattern.trim().toLowerCase();
  if (!pat) return false;
  const full = targetUrl.trim().toLowerCase();
  let host = "";
  try {
    host = new URL(full).hostname.toLowerCase();
  } catch {
    host = full;
  }
  if (pat.includes("*")) {
    const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    const re = new RegExp(`^${escaped}$`, "i");
    return re.test(full) || re.test(host);
  }
  if (pat.includes("://") || pat.includes("/")) {
    return full.startsWith(pat) || full.includes(pat);
  }
  return host === pat || host.endsWith(`.${pat}`) || full.includes(pat);
}

export interface BrowserConsoleEntry {
  ts: number;
  type: string;
  text: string;
}

export interface BrowserNetworkError {
  ts: number;
  url: string;
  status: number;
  method: string;
}

export interface BrowserDiagnostics {
  consoleErrors: BrowserConsoleEntry[];
  pageErrors: Array<{ ts: number; message: string }>;
  failedRequests: BrowserNetworkError[];
}

export interface BrowserRecordingState {
  active: boolean;
  id?: string;
  frameCount: number;
  startedAt?: number;
  lastVideoPath?: string;
  lastVideoFile?: string;
}

export interface BrowserRecordingResult {
  id: string;
  frameCount: number;
  durationMs: number;
  framesDir: string;
  videoPath?: string;
  videoFile?: string;
  storyboardHtml: string;
  actions: Array<{ frame: number; ts: number; label: string; url: string }>;
}

export interface BrowserVerifyStep {
  action:
    | "navigate"
    | "click"
    | "type"
    | "wait"
    | "assertText"
    | "assertSelector"
    | "assertNoErrors"
    | "assertNoOverflow";
  selector?: string;
  value?: string;
  url?: string;
  ms?: number;
}

export interface BrowserVerifyStepResult {
  index: number;
  action: string;
  target: string;
  passed: boolean;
  detail: string;
  durationMs: number;
}

export interface BrowserVerificationReport {
  url: string;
  passed: boolean;
  durationMs: number;
  steps: BrowserVerifyStepResult[];
  diagnostics: BrowserDiagnostics;
  overflowX: number;
  beforeScreenshotBase64?: string;
  afterScreenshotBase64?: string;
  beforeScreenshotPath?: string;
  afterScreenshotPath?: string;
  recording?: BrowserRecordingResult;
  summaryMarkdown: string;
}

export interface BrowserStateSnapshot {
  url: string;
  title: string;
  screenshotBase64?: string;
  screenshotPath?: string;
  updatedAt: number;
  engine: "playwright";
  browserBinary?: string;
  lastAction?: string;
  errorCount?: number;
  recording?: BrowserRecordingState;
}

const CHROMIUM_CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Arc.app/Contents/MacOS/Arc",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].filter((x): x is string => Boolean(x));

async function findChromiumBinary(): Promise<string | undefined> {
  for (const candidate of CHROMIUM_CANDIDATES) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

async function findFfmpegBinary(): Promise<string | undefined> {
  const { resolveFfmpegBinaries } = await import("./ffmpeg-runtime.ts");
  const resolved = await resolveFfmpegBinaries();
  return resolved.ffmpegPath ?? undefined;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Playwright-backed live browser controller with:
 * - Direct agent & user interaction (navigate, click, scroll, type, screenshot)
 * - Live console, uncaught pageerror, and HTTP 4xx/5xx telemetry
 * - Session video recording (.mp4 via ffmpeg + self-contained HTML storyboard)
 * - Declarative autonomous verification runner for visual self-healing loops
 */
export class BrowserController {
  private workspaceDir: string;
  private browser?: Browser;
  private page?: Page;
  private state: BrowserStateSnapshot = {
    url: "about:blank",
    title: "New Browser",
    updatedAt: Date.now(),
    engine: "playwright",
    errorCount: 0,
    recording: { active: false, frameCount: 0 },
  };
  private diagnostics: BrowserDiagnostics = {
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
  };
  private activeRec: {
    id: string;
    startedAt: number;
    framesDir: string;
    frameCount: number;
    actions: Array<{ frame: number; ts: number; label: string; url: string; b64?: string }>;
  } | null = null;
  private actuationRules: BrowserActuationRules = {
    allowedUrls: [],
    deniedUrls: [],
    downloadDir: path.join(os.homedir(), "Downloads"),
  };
  private history: BrowserHistoryEntry[] = [];
  private readonly listeners = new Set<(snap: BrowserStateSnapshot) => void>();

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
  }

  setWorkspace(dir: string): void {
    this.workspaceDir = path.resolve(dir);
  }

  setActuationRules(rules: Partial<BrowserActuationRules>): void {
    if (Array.isArray(rules.allowedUrls)) {
      this.actuationRules.allowedUrls = rules.allowedUrls.map((s) => s.trim()).filter(Boolean);
    }
    if (Array.isArray(rules.deniedUrls)) {
      this.actuationRules.deniedUrls = rules.deniedUrls.map((s) => s.trim()).filter(Boolean);
    }
    if (typeof rules.downloadDir === "string" && rules.downloadDir.trim()) {
      this.actuationRules.downloadDir = rules.downloadDir.trim();
    }
  }

  getActuationRules(): BrowserActuationRules {
    return {
      allowedUrls: [...this.actuationRules.allowedUrls],
      deniedUrls: [...this.actuationRules.deniedUrls],
      downloadDir: this.actuationRules.downloadDir,
    };
  }

  checkUrlPolicy(rawUrl: string): { allowed: boolean; reason?: string } {
    const target = /^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
    for (const denied of this.actuationRules.deniedUrls) {
      if (matchUrlRulePattern(target, denied)) {
        return {
          allowed: false,
          reason: `Blocked by Browser Actuation Rules (matches denied pattern "${denied}")`,
        };
      }
    }
    if (this.actuationRules.allowedUrls.length > 0) {
      const ok = this.actuationRules.allowedUrls.some((pat) => matchUrlRulePattern(target, pat));
      if (!ok) {
        return {
          allowed: false,
          reason: "Blocked by Browser Actuation Rules (URL does not match any allowed pattern)",
        };
      }
    }
    return { allowed: true };
  }

  getHistory(): BrowserHistoryEntry[] {
    return [...this.history];
  }

  clearHistory(): void {
    this.history = [];
  }

  getState(): BrowserStateSnapshot {
    return {
      ...this.state,
      errorCount:
        this.diagnostics.consoleErrors.length +
        this.diagnostics.pageErrors.length +
        this.diagnostics.failedRequests.length,
      recording: this.activeRec
        ? {
            active: true,
            id: this.activeRec.id,
            frameCount: this.activeRec.frameCount,
            startedAt: this.activeRec.startedAt,
            lastVideoPath: this.state.recording?.lastVideoPath,
            lastVideoFile: this.state.recording?.lastVideoFile,
          }
        : {
            active: false,
            frameCount: 0,
            lastVideoPath: this.state.recording?.lastVideoPath,
            lastVideoFile: this.state.recording?.lastVideoFile,
          },
    };
  }

  getDiagnostics(): BrowserDiagnostics {
    return {
      consoleErrors: [...this.diagnostics.consoleErrors],
      pageErrors: [...this.diagnostics.pageErrors],
      failedRequests: [...this.diagnostics.failedRequests],
    };
  }

  clearDiagnostics(): void {
    this.diagnostics = { consoleErrors: [], pageErrors: [], failedRequests: [] };
    this.broadcast();
  }

  subscribe(fn: (snap: BrowserStateSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private broadcast(): void {
    const snap = this.getState();
    for (const fn of this.listeners) fn(snap);
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;

    const { chromium } = await import("playwright-core");
    const executablePath = await findChromiumBinary();

    this.browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-gpu-sandbox"],
    });

    const context = await this.browser.newContext({
      viewport: { width: 1280, height: 820 },
      deviceScaleFactor: 1,
    });
    this.page = await context.newPage();
    this.page.on("console", (msg) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        if (msg.type() === "error") {
          this.diagnostics.consoleErrors.push({
            ts: Date.now(),
            type: msg.type(),
            text: msg.text().slice(0, 400),
          });
          if (this.diagnostics.consoleErrors.length > 50) {
            this.diagnostics.consoleErrors.shift();
          }
          this.broadcast();
        }
      }
    });
    this.page.on("pageerror", (err) => {
      this.diagnostics.pageErrors.push({
        ts: Date.now(),
        message: (err?.message || String(err)).slice(0, 400),
      });
      if (this.diagnostics.pageErrors.length > 50) {
        this.diagnostics.pageErrors.shift();
      }
      this.broadcast();
    });
    this.page.on("response", (res) => {
      if (res.status() >= 400) {
        this.diagnostics.failedRequests.push({
          ts: Date.now(),
          url: res.url().slice(0, 300),
          status: res.status(),
          method: res.request().method(),
        });
        if (this.diagnostics.failedRequests.length > 50) {
          this.diagnostics.failedRequests.shift();
        }
        this.broadcast();
      }
    });
    this.state.browserBinary = executablePath ? path.basename(executablePath) : "playwright-chromium";
    return this.page;
  }

  /** Start capturing every browser action frame into `.harness/recordings/<id>/`. */
  async startRecording(label = "session"): Promise<BrowserRecordingState> {
    if (this.activeRec) return this.getState().recording!;
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 24) || "session";
    const id = `rec_${Date.now().toString(36)}_${safeLabel}`;
    const framesDir = path.join(this.workspaceDir, ".harness", "recordings", id);
    await mkdir(framesDir, { recursive: true });
    this.activeRec = {
      id,
      startedAt: Date.now(),
      framesDir,
      frameCount: 0,
      actions: [],
    };
    this.broadcast();
    if (this.page && !this.page.isClosed()) {
      await this.screenshot("recording_start").catch(() => {});
    }
    return this.getState().recording!;
  }

  /** Stop recording, encode `.mp4` via ffmpeg (if installed), and build an HTML Replay Storyboard. */
  async stopRecording(): Promise<BrowserRecordingResult> {
    if (!this.activeRec) {
      throw new Error("No active browser recording to stop.");
    }
    if (this.page && !this.page.isClosed() && this.activeRec.frameCount === 0) {
      await this.screenshot("recording_end").catch(() => {});
    }
    const rec = this.activeRec;
    this.activeRec = null;

    let videoPath: string | undefined;
    let videoFile: string | undefined;
    const ffmpeg = await findFfmpegBinary();
    if (ffmpeg && rec.frameCount > 0) {
      const outFile = `${rec.id}.mp4`;
      const outPath = path.join(this.workspaceDir, ".harness", "recordings", outFile);
      try {
        await execFileAsync(
          ffmpeg,
          [
            "-y",
            "-framerate",
            "2",
            "-i",
            path.join(rec.framesDir, "frame_%04d.png"),
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-vf",
            "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            "-movflags",
            "+faststart",
            outPath,
          ],
          { timeout: 30_000 },
        );
        videoPath = outPath;
        videoFile = outFile;
      } catch {
        // Fall back gracefully to HTML storyboard
      }
    }

    const durationMs = Math.max(1, Date.now() - rec.startedAt);
    const sampleFrames = rec.actions.slice(0, 12);
    const storyboardHtml = [
      "<!doctype html><html><head><meta charset='utf-8'><style>",
      "body{margin:0;padding:18px;background:#12110e;color:#f3efe6;font-family:-apple-system,system-ui,sans-serif}",
      "h2{margin:0 0 6px;font-size:17px} .meta{font-size:12px;color:#a89f8d;margin-bottom:14px}",
      "video{width:100%;max-height:420px;border-radius:10px;border:1px solid #302b22;background:#000;margin-bottom:16px}",
      ".strip{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}",
      ".frame{background:#1b1914;border:1px solid #302b22;border-radius:10px;overflow:hidden}",
      ".frame img{width:100%;display:block} .cap{padding:7px 10px;font-size:11.5px;color:#d6cebe;font-family:ui-monospace,monospace}",
      "</style></head><body>",
      `<h2>Browser Recording · ${escapeHtml(rec.id)}</h2>`,
      `<div class="meta">${rec.frameCount} frame(s) captured in ${(durationMs / 1000).toFixed(1)}s${videoFile ? ` · MP4 ready (${escapeHtml(videoFile)})` : " · Filmstrip Storyboard"}</div>`,
      videoFile
        ? `<video controls playsinline src="/api/browser/recording/${encodeURIComponent(videoFile)}"></video>`
        : "",
      '<div class="strip">',
      ...sampleFrames.map(
        (f) =>
          `<div class="frame">${f.b64 ? `<img src="data:image/png;base64,${f.b64}" />` : ""}<div class="cap">#${f.frame} · ${escapeHtml(f.label)}</div></div>`,
      ),
      "</div></body></html>",
    ].join("\n");

    this.state = {
      ...this.state,
      recording: {
        active: false,
        frameCount: 0,
        lastVideoPath: videoPath,
        lastVideoFile: videoFile,
      },
    };
    this.broadcast();

    return {
      id: rec.id,
      frameCount: rec.frameCount,
      durationMs,
      framesDir: rec.framesDir,
      videoPath,
      videoFile,
      storyboardHtml,
      actions: rec.actions.map(({ frame, ts, label, url }) => ({ frame, ts, label, url })),
    };
  }

  async screenshot(actionLabel = "screenshot"): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    const buf = await page.screenshot({ type: "png" });
    const base64 = buf.toString("base64");

    const shotsDir = path.join(this.workspaceDir, ".harness", "screenshots");
    await mkdir(shotsDir, { recursive: true });
    const shotPath = path.join(shotsDir, "latest.png");
    await writeFile(shotPath, buf);

    const currentUrl = page.url();
    if (this.activeRec) {
      this.activeRec.frameCount++;
      const frameNum = String(this.activeRec.frameCount).padStart(4, "0");
      const framePath = path.join(this.activeRec.framesDir, `frame_${frameNum}.png`);
      await writeFile(framePath, buf);
      this.activeRec.actions.push({
        frame: this.activeRec.frameCount,
        ts: Date.now(),
        label: actionLabel,
        url: currentUrl,
        b64: this.activeRec.actions.length < 12 ? base64 : undefined,
      });
    }

    this.state = {
      ...this.state,
      url: currentUrl,
      title: (await page.title().catch(() => "")) || currentUrl,
      screenshotBase64: base64,
      screenshotPath: shotPath,
      updatedAt: Date.now(),
      lastAction: actionLabel,
    };
    this.broadcast();
    return this.getState();
  }

  async navigate(url: string): Promise<BrowserStateSnapshot> {
    const target = /^https?:\/\//i.test(url) ? url : `http://${url}`;
    const policy = this.checkUrlPolicy(target);
    if (!policy.allowed) {
      throw new Error(policy.reason || "Blocked by Browser Actuation Rules");
    }
    const page = await this.ensurePage();
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(350);
    const snap = await this.screenshot(`navigate ${target}`);
    this.history.unshift({ url: snap.url || target, title: snap.title || target, ts: Date.now() });
    if (this.history.length > 200) this.history.length = 200;
    return snap;
  }

  async back(): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
    return this.screenshot("back");
  }

  async reload(): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
    return this.screenshot("reload");
  }

  async click(selector: string): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    await page.locator(selector).first().click({ timeout: 8_000 });
    await page.waitForTimeout(250);
    return this.screenshot(`click ${selector}`);
  }

  async clickAt(x: number, y: number): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    await page.mouse.click(x, y);
    await page.waitForTimeout(250);
    return this.screenshot(`click (${Math.round(x)}, ${Math.round(y)})`);
  }

  async scroll(deltaY: number): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    await page.mouse.wheel(0, deltaY);
    await page.waitForTimeout(150);
    return this.screenshot(`scroll ${deltaY > 0 ? "down" : "up"}`);
  }

  async type(selector: string, text: string, submit = false): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    const loc = page.locator(selector).first();
    await loc.click({ timeout: 8_000 });
    await loc.fill(text);
    if (submit) await loc.press("Enter");
    await page.waitForTimeout(250);
    return this.screenshot(`type ${selector}`);
  }

  /** Forward direct user keyboard typing/keys into whichever element is currently focused in the browser! */
  async keyboardInput(opts: { key?: string; text?: string }): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    if (opts.text) {
      await page.keyboard.type(opts.text);
    } else if (opts.key) {
      await page.keyboard.press(opts.key);
    }
    await page.waitForTimeout(180);
    return this.screenshot(opts.key ? `key ${opts.key}` : `type "${(opts.text ?? "").slice(0, 16)}"`);
  }

  /**
   * Autonomous Browser Verification & Self-Healing Runner:
   * Navigates to a live URL, executes UI interactions & assertions, captures before/after
   * screenshots + console/page/HTTP errors + optional MP4 video recording, and returns a
   * structured pass/fail report the agent can use to diagnose bugs, patch code, and re-verify.
   */
  async runVerification(spec: {
    url?: string;
    steps?: BrowserVerifyStep[];
    record?: boolean;
  }): Promise<BrowserVerificationReport> {
    const startedAt = Date.now();
    this.clearDiagnostics();

    const startedRecHere = Boolean(spec.record && !this.activeRec);
    if (startedRecHere) {
      await this.startRecording("verify");
    }

    const shotsDir = path.join(this.workspaceDir, ".harness", "screenshots");
    await mkdir(shotsDir, { recursive: true });

    let beforeSnap: BrowserStateSnapshot;
    if (spec.url?.trim()) {
      beforeSnap = await this.navigate(spec.url.trim());
    } else {
      beforeSnap = await this.screenshot("verify_before");
    }
    const beforePath = path.join(shotsDir, `verify_before_${startedAt}.png`);
    if (beforeSnap.screenshotBase64) {
      await writeFile(beforePath, Buffer.from(beforeSnap.screenshotBase64, "base64"));
    }

    const steps = spec.steps?.length
      ? spec.steps
      : ([{ action: "assertNoErrors" }, { action: "assertNoOverflow" }] as BrowserVerifyStep[]);
    const results: BrowserVerifyStepResult[] = [];
    const page = await this.ensurePage();

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]!;
      const t0 = Date.now();
      const target = s.selector || s.url || s.value || s.action;
      try {
        if (s.action === "navigate") {
          await this.navigate(s.url || s.value || "");
          results.push({ index: i + 1, action: s.action, target, passed: true, detail: `Navigated to ${page.url()}`, durationMs: Date.now() - t0 });
        } else if (s.action === "click") {
          await this.click(s.selector || "");
          results.push({ index: i + 1, action: s.action, target, passed: true, detail: `Clicked ${s.selector}`, durationMs: Date.now() - t0 });
        } else if (s.action === "type") {
          await this.type(s.selector || "", s.value || "");
          results.push({ index: i + 1, action: s.action, target, passed: true, detail: `Typed into ${s.selector}`, durationMs: Date.now() - t0 });
        } else if (s.action === "wait") {
          await page.waitForTimeout(Math.min(10_000, Math.max(50, s.ms ?? 300)));
          results.push({ index: i + 1, action: s.action, target: `${s.ms ?? 300}ms`, passed: true, detail: "Waited", durationMs: Date.now() - t0 });
        } else if (s.action === "assertText") {
          const expected = s.value ?? "";
          const actual = s.selector
            ? (await page.locator(s.selector).first().innerText({ timeout: 5_000 }).catch(() => ""))
            : (await page.evaluate(() => document.body?.innerText || ""));
          const ok = actual.includes(expected);
          results.push({
            index: i + 1,
            action: s.action,
            target: s.selector ? `${s.selector} contains "${expected}"` : `page contains "${expected}"`,
            passed: ok,
            detail: ok ? `Matched "${expected}"` : `Expected "${expected}", got "${actual.trim().slice(0, 140)}"`,
            durationMs: Date.now() - t0,
          });
        } else if (s.action === "assertSelector") {
          const count = await page.locator(s.selector || "").count();
          const ok = count > 0;
          results.push({
            index: i + 1,
            action: s.action,
            target: s.selector || "",
            passed: ok,
            detail: ok ? `Found ${count} matching element(s)` : `Selector "${s.selector}" not found`,
            durationMs: Date.now() - t0,
          });
        } else if (s.action === "assertNoErrors") {
          const diag = this.getDiagnostics();
          const total = diag.pageErrors.length + diag.consoleErrors.length + diag.failedRequests.length;
          const ok = total === 0;
          results.push({
            index: i + 1,
            action: s.action,
            target: "console / pageerror / HTTP >= 400",
            passed: ok,
            detail: ok
              ? "0 runtime or network errors"
              : `${diag.pageErrors.length} page error(s), ${diag.consoleErrors.length} console error(s), ${diag.failedRequests.length} HTTP error(s)`,
            durationMs: Date.now() - t0,
          });
        } else if (s.action === "assertNoOverflow") {
          const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
          const ok = overflow <= 2;
          results.push({
            index: i + 1,
            action: s.action,
            target: "horizontal layout",
            passed: ok,
            detail: ok ? "No horizontal overflow (0px)" : `Horizontal overflow detected (${overflow}px)`,
            durationMs: Date.now() - t0,
          });
        }
      } catch (err) {
        results.push({
          index: i + 1,
          action: s.action,
          target,
          passed: false,
          detail: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - t0,
        });
      }
    }

    const afterSnap = await this.screenshot("verify_after");
    const afterPath = path.join(shotsDir, `verify_after_${startedAt}.png`);
    if (afterSnap.screenshotBase64) {
      await writeFile(afterPath, Buffer.from(afterSnap.screenshotBase64, "base64"));
    }

    const overflowX = await page
      .evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth))
      .catch(() => 0);

    const recording = startedRecHere ? await this.stopRecording().catch(() => undefined) : undefined;
    const diagnostics = this.getDiagnostics();
    const totalErrors =
      diagnostics.pageErrors.length +
      diagnostics.consoleErrors.length +
      diagnostics.failedRequests.length;
    const passed = results.every((r) => r.passed) && totalErrors === 0;
    const durationMs = Math.max(1, Date.now() - startedAt);

    const lines = [
      `## Browser Verification ${passed ? "PASSED ✓" : "FAILED ✗"}`,
      `- **URL**: \`${afterSnap.url}\``,
      `- **Duration**: ${durationMs}ms · **Horizontal Overflow**: ${overflowX}px`,
      `- **Diagnostics**: ${diagnostics.pageErrors.length} page error(s), ${diagnostics.consoleErrors.length} console error(s), ${diagnostics.failedRequests.length} failed HTTP request(s)`,
      ...(recording?.videoPath ? [`- **Video Recording**: \`${recording.videoPath}\` (${recording.frameCount} frames)`] : []),
      "",
      "### Steps",
      ...results.map(
        (r) => `- ${r.passed ? "[PASS]" : "[FAIL]"} **${r.action}** (\`${r.target}\`): ${r.detail}`,
      ),
    ];
    if (diagnostics.pageErrors.length > 0) {
      lines.push("", "### Uncaught Page Errors", ...diagnostics.pageErrors.map((e) => `- \`${e.message}\``));
    }
    if (diagnostics.consoleErrors.length > 0) {
      lines.push("", "### Console Errors", ...diagnostics.consoleErrors.map((e) => `- \`${e.text}\``));
    }
    if (diagnostics.failedRequests.length > 0) {
      lines.push(
        "",
        "### Failed Network Requests",
        ...diagnostics.failedRequests.map((e) => `- \`${e.method} ${e.url}\` → HTTP ${e.status}`),
      );
    }

    return {
      url: afterSnap.url,
      passed,
      durationMs,
      steps: results,
      diagnostics,
      overflowX,
      beforeScreenshotBase64: beforeSnap.screenshotBase64,
      afterScreenshotBase64: afterSnap.screenshotBase64,
      beforeScreenshotPath: beforePath,
      afterScreenshotPath: afterPath,
      recording,
      summaryMarkdown: lines.join("\n"),
    };
  }

  async inspectPage(): Promise<{
    url: string;
    title: string;
    textPreview: string;
    interactive: Array<{ tag: string; text: string; selector: string }>;
  }> {
    const page = await this.ensurePage();
    return page.evaluate(() => {
      const nodes = Array.from(
        document.querySelectorAll('a,button,input,textarea,select,[role="button"]'),
      ).slice(0, 45);
      const interactive = nodes.map((el) => {
        const htmlEl = el as HTMLElement & { value?: string };
        const id = htmlEl.id ? `#${htmlEl.id}` : "";
        const cls =
          !id && typeof htmlEl.className === "string" && htmlEl.className.trim()
            ? "." + htmlEl.className.trim().split(/\s+/).slice(0, 2).join(".")
            : "";
        const selector = id || `${htmlEl.tagName.toLowerCase()}${cls}`;
        const text = (
          htmlEl.innerText ||
          htmlEl.getAttribute("aria-label") ||
          htmlEl.getAttribute("placeholder") ||
          htmlEl.value ||
          ""
        )
          .trim()
          .slice(0, 60);
        return { tag: htmlEl.tagName.toLowerCase(), text, selector };
      });
      return {
        url: location.href,
        title: document.title,
        textPreview: (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 1800),
        interactive,
      };
    });
  }

  async close(): Promise<void> {
    this.activeRec = null;
    try {
      await this.browser?.close();
    } catch {
      // ignore
    }
    this.browser = undefined;
    this.page = undefined;
  }
}

export function createBrowserTools(browser: BrowserController): ToolDefinition[] {
  const wrapSnap = (snap: BrowserStateSnapshot, msg: string) => {
    const attachment: ImageAttachment | undefined = snap.screenshotBase64
      ? {
          kind: "image",
          mimeType: "image/png",
          dataBase64: snap.screenshotBase64,
          name: "browser.png",
        }
      : undefined;
    return {
      content: msg,
      metadata: { attachment, url: snap.url, title: snap.title },
    };
  };

  return [
    {
      name: "browser_navigate",
      description: "Navigate the Playwright browser to a URL and take a screenshot for visual inspection.",
      readOnly: true,
      timeoutMs: 25_000,
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "Target URL." } },
        required: ["url"],
      },
      async execute(args: { url: string }) {
        const snap = await browser.navigate(args.url);
        return wrapSnap(snap, `Navigated to ${snap.url} ("${snap.title}"). Screenshot saved to ${snap.screenshotPath}.`);
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_click",
      description: "Click a CSS selector in the Playwright browser and capture a screenshot.",
      readOnly: true,
      parameters: {
        type: "object",
        properties: { selector: { type: "string", description: "CSS or Playwright selector." } },
        required: ["selector"],
      },
      async execute(args: { selector: string }) {
        const snap = await browser.click(args.selector);
        return wrapSnap(snap, `Clicked "${args.selector}" on ${snap.url}.`);
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_type",
      description: "Fill/type text into an element in the Playwright browser.",
      readOnly: true,
      parameters: {
        type: "object",
        properties: {
          selector: { type: "string", description: "CSS selector." },
          text: { type: "string", description: "Text to type." },
          submit: { type: "boolean", description: "Press Enter after typing." },
        },
        required: ["selector", "text"],
      },
      async execute(args: { selector: string; text: string; submit?: boolean }) {
        const snap = await browser.type(args.selector, args.text, args.submit);
        return wrapSnap(snap, `Typed into "${args.selector}" on ${snap.url}.`);
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_screenshot",
      description: "Capture a fresh PNG screenshot of the Playwright browser for visual verification.",
      readOnly: true,
      parameters: { type: "object", properties: {} },
      async execute() {
        const snap = await browser.screenshot("agent_screenshot");
        return wrapSnap(snap, `Captured screenshot of ${snap.url} ("${snap.title}") -> ${snap.screenshotPath}`);
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_inspect",
      description: "Inspect visible page text and interactive element selectors in the Playwright browser.",
      readOnly: true,
      parameters: { type: "object", properties: {} },
      async execute() {
        const info = await browser.inspectPage();
        return {
          content:
            `URL: ${info.url}\nTitle: ${info.title}\n\nVisible Text:\n${info.textPreview}\n\nInteractive Elements:\n` +
            info.interactive.map((e) => `- <${e.tag}> ${e.selector}${e.text ? `: "${e.text}"` : ""}`).join("\n"),
        };
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_console",
      description: "Inspect live browser console errors, uncaught JS page errors, and failed HTTP 4xx/5xx requests.",
      readOnly: true,
      parameters: {
        type: "object",
        properties: { clear: { type: "boolean", description: "Clear recorded diagnostics after reading." } },
      },
      async execute(args: { clear?: boolean }) {
        const d = browser.getDiagnostics();
        if (args.clear) browser.clearDiagnostics();
        const total = d.pageErrors.length + d.consoleErrors.length + d.failedRequests.length;
        if (total === 0) return { content: "Browser diagnostics clean: 0 page errors, 0 console errors, 0 failed HTTP requests." };
        const parts: string[] = [];
        if (d.pageErrors.length) parts.push("Page Errors:\n" + d.pageErrors.map((e) => `- ${e.message}`).join("\n"));
        if (d.consoleErrors.length) parts.push("Console Errors:\n" + d.consoleErrors.map((e) => `- ${e.text}`).join("\n"));
        if (d.failedRequests.length) parts.push("Failed HTTP:\n" + d.failedRequests.map((e) => `- ${e.method} ${e.url} (${e.status})`).join("\n"));
        return { content: parts.join("\n\n") };
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_record",
      description: "Start or stop recording browser interactions into a playable MP4 video and visual storyboard.",
      readOnly: true,
      timeoutMs: 35_000,
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["start", "stop"], description: "Start or stop recording." },
          label: { type: "string", description: "Optional short label when starting." },
        },
        required: ["action"],
      },
      async execute(args: { action: "start" | "stop"; label?: string }) {
        if (args.action === "start") {
          const st = await browser.startRecording(args.label || "agent");
          return { content: `Started browser recording (${st.id}). Subsequent browser actions will be captured.` };
        }
        const res = await browser.stopRecording();
        return {
          content: `Stopped recording ${res.id}: ${res.frameCount} frame(s) in ${(res.durationMs / 1000).toFixed(1)}s.${res.videoPath ? ` Saved MP4: ${res.videoPath}` : ""}`,
        };
      },
    } as unknown as ToolDefinition,
    {
      name: "browser_verify",
      description:
        "Run an autonomous browser verification flow (navigate, click, type, assertText, assertSelector, assertNoErrors, assertNoOverflow) with before/after screenshots and optional MP4 video recording. Use this to test live apps and self-heal UI bugs.",
      readOnly: true,
      timeoutMs: 45_000,
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Target URL to verify (optional if already on page)." },
          record: { type: "boolean", description: "Record an MP4 video + storyboard of the verification run." },
          steps: {
            type: "array",
            description: "Ordered list of verification steps & assertions.",
            items: {
              type: "object",
              properties: {
                action: {
                  type: "string",
                  enum: ["navigate", "click", "type", "wait", "assertText", "assertSelector", "assertNoErrors", "assertNoOverflow"],
                },
                selector: { type: "string" },
                value: { type: "string" },
                url: { type: "string" },
                ms: { type: "number" },
              },
              required: ["action"],
            },
          },
        },
      },
      async execute(args: { url?: string; record?: boolean; steps?: BrowserVerifyStep[] }) {
        const report = await browser.runVerification(args);
        const attachment: ImageAttachment | undefined = report.afterScreenshotBase64
          ? {
              kind: "image",
              mimeType: "image/png",
              dataBase64: report.afterScreenshotBase64,
              name: "verify_after.png",
            }
          : undefined;
        return {
          content: report.summaryMarkdown,
          isError: !report.passed,
          metadata: {
            attachment,
            passed: report.passed,
            videoPath: report.recording?.videoPath,
            beforeScreenshotPath: report.beforeScreenshotPath,
            afterScreenshotPath: report.afterScreenshotPath,
          },
        };
      },
    } as unknown as ToolDefinition,
  ];
}
