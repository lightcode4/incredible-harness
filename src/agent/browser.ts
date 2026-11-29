import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ImageAttachment, ToolDefinition } from "./types.ts";

export interface BrowserStateSnapshot {
  url: string;
  title: string;
  screenshotBase64?: string;
  screenshotPath?: string;
  updatedAt: number;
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
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].filter((x): x is string => Boolean(x));

async function findChromiumBinary(): Promise<string | null> {
  for (const candidate of CHROMIUM_CANDIDATES) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try next
    }
  }
  return null;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 9222;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Zero-dependency real Chromium browser controller speaking Chrome DevTools Protocol (CDP)
 * directly over standard WebSocket. Supports navigation, clicking, typing, DOM inspection,
 * and PNG screenshots that vision models (Claude / GPT / Gemini) can inspect directly.
 */
export class BrowserController {
  private workspaceDir: string;
  private proc?: ChildProcess;
  private userDataDir?: string;
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private state: BrowserStateSnapshot = {
    url: "about:blank",
    title: "New Browser",
    updatedAt: Date.now(),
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

  private async ensureConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    const binary = await findChromiumBinary();
    if (!binary) {
      throw new Error(
        "No Chromium browser found (Chrome, Brave, Arc, Edge, or Chromium). Set CHROME_BIN to your browser binary.",
      );
    }

    const port = await getFreePort();
    this.userDataDir = await mkdtemp(path.join(os.tmpdir(), "harness-browser-"));

    this.proc = spawn(
      binary,
      [
        "--headless=new",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${this.userDataDir}`,
        "--window-size=1280,820",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu-sandbox",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const deadline = Date.now() + 15_000;
    let wsUrl = "";
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as Array<{
            type: string;
            webSocketDebuggerUrl?: string;
          }>;
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // Still starting
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    if (!wsUrl) {
      await this.close();
      throw new Error(`Timed out connecting to Chromium CDP on port ${port}`);
    }

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("CDP WebSocket connection failed"));
      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            result?: unknown;
            error?: { message?: string };
          };
          if (msg.id !== undefined) {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              if (msg.error) waiter.reject(new Error(msg.error.message ?? "CDP error"));
              else waiter.resolve(msg.result);
            }
          }
        } catch {
          // ignore events
        }
      };
      socket.onclose = () => {
        for (const [, w] of this.pending) w.reject(new Error("CDP socket closed"));
        this.pending.clear();
      };
    });

    this.state.browserBinary = path.basename(binary);
    await this.cdp("Page.enable");
    await this.cdp("Runtime.enable");
    await this.cdp("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  private cdp<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Browser CDP not connected"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    await this.ensureConnected();
    const res = await this.cdp<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? "Browser evaluation error");
    }
    return res.result?.value as T;
  }

  async screenshot(actionLabel = "screenshot"): Promise<BrowserStateSnapshot> {
    await this.ensureConnected();
    const [meta, shot] = await Promise.all([
      this.evaluate<{ url: string; title: string }>(
        "({ url: location.href, title: document.title || location.href })",
      ),
      this.cdp<{ data: string }>("Page.captureScreenshot", { format: "png" }),
    ]);

    const shotsDir = path.join(this.workspaceDir, ".harness", "screenshots");
    await mkdir(shotsDir, { recursive: true });
    const shotPath = path.join(shotsDir, "latest.png");
    await writeFile(shotPath, Buffer.from(shot.data, "base64"));

    this.state = {
      ...this.state,
      url: meta?.url ?? this.state.url,
      title: meta?.title ?? this.state.title,
      screenshotBase64: shot.data,
      screenshotPath: shotPath,
      updatedAt: Date.now(),
      lastAction: actionLabel,
    };
    this.broadcast();
    return this.getState();
  }

  async navigate(url: string): Promise<BrowserStateSnapshot> {
    await this.ensureConnected();
    const target = /^https?:\/\//i.test(url) ? url : `http://${url}`;
    await this.cdp("Page.navigate", { url: target });
    // Wait briefly for network/DOM paint
    await new Promise((r) => setTimeout(r, 900));
    return this.screenshot(`navigate ${target}`);
  }

  async click(selector: string): Promise<BrowserStateSnapshot> {
    await this.ensureConnected();
    const clicked = await this.evaluate<boolean>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`,
    );
    if (!clicked) throw new Error(`Element not found for selector: ${selector}`);
    await new Promise((r) => setTimeout(r, 350));
    return this.screenshot(`click ${selector}`);
  }

  async clickAt(x: number, y: number): Promise<BrowserStateSnapshot> {
    await this.ensureConnected();
    await this.cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 350));
    return this.screenshot(`click (${Math.round(x)}, ${Math.round(y)})`);
  }

  async type(selector: string, text: string, submit = false): Promise<BrowserStateSnapshot> {
    await this.ensureConnected();
    const ok = await this.evaluate<boolean>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        if ('value' in el) {
          el.value = ${JSON.stringify(text)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (${Boolean(submit)}) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          el.form?.requestSubmit?.();
        }
        return true;
      })()`,
    );
    if (!ok) throw new Error(`Input not found for selector: ${selector}`);
    await new Promise((r) => setTimeout(r, 350));
    return this.screenshot(`type ${selector}`);
  }

  async inspectPage(): Promise<{
    url: string;
    title: string;
    textPreview: string;
    interactive: Array<{ tag: string; text: string; selector: string }>;
  }> {
    await this.ensureConnected();
    return this.evaluate(
      `(() => {
        const nodes = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"]')).slice(0, 40);
        const interactive = nodes.map((el, i) => {
          const id = el.id ? '#' + el.id : '';
          const cls = !id && el.className && typeof el.className === 'string'
            ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
            : '';
          const selector = id || (el.tagName.toLowerCase() + cls);
          const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').trim().slice(0, 60);
          return { tag: el.tagName.toLowerCase(), text, selector };
        });
        return {
          url: location.href,
          title: document.title,
          textPreview: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1500),
          interactive,
        };
      })()`,
    );
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = undefined;
    if (this.proc && this.proc.exitCode === null) {
      this.proc.kill("SIGTERM");
    }
    this.proc = undefined;
    if (this.userDataDir) {
      await rm(this.userDataDir, { recursive: true, force: true }).catch(() => {});
      this.userDataDir = undefined;
    }
  }
}

/**
 * Built-in agent tools giving Claude / GPT / Gemini / local agents full control
 * over the built-in browser panel, including visual screenshot verification.
 */
export function createBrowserTools(browser: BrowserController): ToolDefinition[] {
  const navTool: ToolDefinition<{ url: string }> = {
    name: "browser_navigate",
    description:
      "Navigate the built-in browser to a URL (e.g. http://127.0.0.1:3000) and capture a screenshot.",
    readOnly: true,
    timeoutMs: 25_000,
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "URL to open." } },
      required: ["url"],
    },
    async execute(args) {
      const snap = await browser.navigate(args.url);
      const attachment: ImageAttachment | undefined = snap.screenshotBase64
        ? { mimeType: "image/png", dataBase64: snap.screenshotBase64, name: "browser.png", kind: "image" }
        : undefined;
      return {
        content: `Navigated to ${snap.url} ("${snap.title}"). Screenshot saved to ${snap.screenshotPath}.`,
        metadata: { attachment, url: snap.url, title: snap.title },
      };
    },
  };

  const clickTool: ToolDefinition<{ selector: string }> = {
    name: "browser_click",
    description: "Click an element by CSS selector in the built-in browser and capture an updated screenshot.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { selector: { type: "string", description: "CSS selector (e.g. '#submit', 'button.primary')." } },
      required: ["selector"],
    },
    async execute(args) {
      const snap = await browser.click(args.selector);
      const attachment: ImageAttachment | undefined = snap.screenshotBase64
        ? { mimeType: "image/png", dataBase64: snap.screenshotBase64, name: "browser.png", kind: "image" }
        : undefined;
      return {
        content: `Clicked "${args.selector}" on ${snap.url}.`,
        metadata: { attachment },
      };
    },
  };

  const typeTool: ToolDefinition<{ selector: string; text: string; submit?: boolean }> = {
    name: "browser_type",
    description: "Type text into an input/textarea by CSS selector in the built-in browser.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "CSS selector of the input element." },
        text: { type: "string", description: "Text to type." },
        submit: { type: "boolean", description: "Press Enter / submit form after typing." },
      },
      required: ["selector", "text"],
    },
    async execute(args) {
      const snap = await browser.type(args.selector, args.text, args.submit);
      const attachment: ImageAttachment | undefined = snap.screenshotBase64
        ? { mimeType: "image/png", dataBase64: snap.screenshotBase64, name: "browser.png", kind: "image" }
        : undefined;
      return {
        content: `Typed into "${args.selector}" on ${snap.url}.`,
        metadata: { attachment },
      };
    },
  };

  const shotTool: ToolDefinition<Record<string, never>> = {
    name: "browser_screenshot",
    description:
      "Take a fresh PNG screenshot of the built-in browser so you can visually inspect the rendered UI.",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute() {
      const snap = await browser.screenshot("agent_screenshot");
      const attachment: ImageAttachment | undefined = snap.screenshotBase64
        ? { mimeType: "image/png", dataBase64: snap.screenshotBase64, name: "browser.png", kind: "image" }
        : undefined;
      return {
        content: `Captured screenshot of ${snap.url} ("${snap.title}") -> ${snap.screenshotPath}`,
        metadata: { attachment },
      };
    },
  };

  const inspectTool: ToolDefinition<Record<string, never>> = {
    name: "browser_inspect",
    description: "Inspect the current browser page text and list interactive CSS selectors.",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute() {
      const info = await browser.inspectPage();
      const elems = info.interactive
        .map((e) => `- <${e.tag}> ${e.selector}${e.text ? `: "${e.text}"` : ""}`)
        .join("\n");
      return {
        content: `URL: ${info.url}\nTitle: ${info.title}\n\nVisible Text:\n${info.textPreview}\n\nInteractive Elements:\n${elems}`,
      };
    },
  };

  return [
    navTool as ToolDefinition,
    clickTool as ToolDefinition,
    typeTool as ToolDefinition,
    shotTool as ToolDefinition,
    inspectTool as ToolDefinition,
  ];
}
