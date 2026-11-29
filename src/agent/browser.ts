import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright-core";
import type { ImageAttachment, ToolDefinition } from "./types.ts";

export interface BrowserStateSnapshot {
  url: string;
  title: string;
  screenshotBase64?: string;
  screenshotPath?: string;
  updatedAt: number;
  engine: "playwright";
  browserBinary?: string;
  lastAction?: string;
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

/**
 * Playwright-backed live browser controller.
 * Both the AI agent AND the user (via the Browser side panel) can navigate, click,
 * scroll, type directly with the keyboard, and capture PNG screenshots that vision
 * models (Claude / GPT-4o / Gemini) inspect to verify their own UI work.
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
  };
  private readonly listeners = new Set<(snap: BrowserStateSnapshot) => void>();

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
  }

  setWorkspace(dir: string): void {
    this.workspaceDir = path.resolve(dir);
  }

  getState(): BrowserStateSnapshot {
    return { ...this.state };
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
    this.state.browserBinary = executablePath ? path.basename(executablePath) : "playwright-chromium";
    return this.page;
  }

  async screenshot(actionLabel = "screenshot"): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    const buf = await page.screenshot({ type: "png" });
    const base64 = buf.toString("base64");

    const shotsDir = path.join(this.workspaceDir, ".harness", "screenshots");
    await mkdir(shotsDir, { recursive: true });
    const shotPath = path.join(shotsDir, "latest.png");
    await writeFile(shotPath, buf);

    this.state = {
      ...this.state,
      url: page.url(),
      title: (await page.title().catch(() => "")) || page.url(),
      screenshotBase64: base64,
      screenshotPath: shotPath,
      updatedAt: Date.now(),
      lastAction: actionLabel,
    };
    this.broadcast();
    return this.getState();
  }

  async navigate(url: string): Promise<BrowserStateSnapshot> {
    const page = await this.ensurePage();
    const target = /^https?:\/\//i.test(url) ? url : `http://${url}`;
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(350);
    return this.screenshot(`navigate ${target}`);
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
    } as ToolDefinition,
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
    } as ToolDefinition,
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
    } as ToolDefinition,
    {
      name: "browser_screenshot",
      description: "Capture a fresh PNG screenshot of the Playwright browser for visual verification.",
      readOnly: true,
      parameters: { type: "object", properties: {} },
      async execute() {
        const snap = await browser.screenshot("agent_screenshot");
        return wrapSnap(snap, `Captured screenshot of ${snap.url} ("${snap.title}") -> ${snap.screenshotPath}`);
      },
    } as ToolDefinition,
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
    } as ToolDefinition,
  ];
}
