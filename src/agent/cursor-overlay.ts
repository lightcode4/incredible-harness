import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  buildCursorOverlayHtml,
  clickAnimation,
  resolveCursorTheme,
  type CursorTheme,
} from "./cursor-themes.ts";

/**
 * The visible agent cursor.
 *
 * Computer use otherwise moves an invisible pointer: nothing on screen says a
 * click happened until a window changes. This controller draws a themed cursor
 * at true pointer size next to the system pointer and flashes a ring on click.
 *
 * Two transports, because the engine can run in two places:
 *   - `socket` — the packaged Electron app owns a local socket (main.js) and
 *     creates the always-on-top window itself. This is the normal path.
 *   - `child`  — standalone/CLI runs spawn `desktop/cursor-overlay.js` under the
 *     Electron binary and talk over stdin.
 * If neither exists (no Electron, headless CI, remote shell) the controller says
 * why it is off instead of failing the tool call.
 */

export type CursorOverlayMode = "socket" | "child" | "off";

export interface CursorOverlayOptions {
  theme?: string;
  enabled?: boolean;
  /** Force a specific Electron binary. */
  electronPath?: string;
  /** Override desktop/cursor-overlay.js. */
  scriptPath?: string;
  /** Override the bridge socket path. */
  socketPath?: string;
}

export interface CursorOverlayState {
  enabled: boolean;
  running: boolean;
  mode: CursorOverlayMode;
  theme: string;
  reason?: string;
}

export function cursorSocketPath(): string {
  if (process.platform === "win32") return "\\\\.\\pipe\\lc4-cursor-pipe";
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `lc4-cursor-${uid}.sock`);
}

function findElectron(explicit?: string): string | undefined {
  // An explicit path is a hard requirement: if it is wrong we fail instead of
  // silently hunting for some other Electron on the machine.
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  if (process.env.LIGHTCODE4_ELECTRON && existsSync(process.env.LIGHTCODE4_ELECTRON)) {
    return process.env.LIGHTCODE4_ELECTRON;
  }
  // Inside the packaged app we must not boot a second copy of the app; the socket
  // bridge covers that case instead.
  if (process.versions.electron) return undefined;

  const candidates: string[] = [];
  for (const base of [process.cwd(), path.resolve(process.cwd(), "..")]) {
    let resolved: unknown;
    try {
      const req = createRequire(path.join(base, "noop.js"));
      resolved = req("electron");
    } catch {
      resolved = undefined;
    }
    if (typeof resolved === "string" && existsSync(resolved)) candidates.push(resolved);
    for (const root of [base, path.join(base, "desktop")]) {
      candidates.push(
        path.join(root, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron"),
        path.join(root, "node_modules", "electron", "dist", "electron.exe"),
        path.join(root, "node_modules", "electron", "dist", "electron"),
      );
    }
  }
  return candidates.find((p) => existsSync(p));
}

function findScript(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env.LIGHTCODE4_CURSOR_OVERLAY,
    path.resolve(process.cwd(), "desktop", "cursor-overlay.js"),
    path.resolve(process.cwd(), "..", "desktop", "cursor-overlay.js"),
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(p));
}

export function toDataUrl(html: string): string {
  return `data:text/html;base64,${Buffer.from(html, "utf8").toString("base64")}`;
}

export class CursorOverlay {
  private child?: ChildProcessWithoutNullStreams;
  private socket?: net.Socket;
  private tmpDir?: string;
  private theme: CursorTheme;
  private readonly opts: CursorOverlayOptions;
  private reason?: string;
  private mode: CursorOverlayMode = "off";
  private startedAt = 0;

  constructor(opts: CursorOverlayOptions = {}) {
    this.opts = opts;
    this.theme = resolveCursorTheme(opts.theme);
  }

  getTheme(): CursorTheme {
    return this.theme;
  }

  setTheme(id: string): CursorTheme {
    this.theme = resolveCursorTheme(id);
    this.stop();
    return this.theme;
  }

  state(): CursorOverlayState {
    return {
      enabled: this.opts.enabled !== false,
      running: this.mode !== "off",
      mode: this.mode,
      theme: this.theme.id,
      ...(this.reason ? { reason: this.reason } : {}),
    };
  }

  private box(): number {
    return Math.round(this.theme.size * 4);
  }

  /** Connect to the app bridge if one is listening; never blocks long. */
  private connectSocket(): Promise<boolean> {
    const target = this.opts.socketPath ?? cursorSocketPath();
    if (process.platform !== "win32" && !existsSync(target)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const sock = net.createConnection(target);
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (ok) {
          sock.removeAllListeners("connect");
          sock.on("error", () => this.stop());
          sock.on("close", () => {
            this.socket = undefined;
            if (this.mode === "socket") this.mode = "off";
          });
          this.socket = sock;
          this.mode = "socket";
          this.startedAt = Date.now();
          this.write({
            type: "show",
            dataUrl: toDataUrl(buildCursorOverlayHtml(this.theme)),
            box: this.box(),
          });
        } else {
          sock.destroy();
        }
        resolve(ok);
      };
      sock.setTimeout(400, () => settle(false));
      sock.once("connect", () => {
        sock.setTimeout(0);
        settle(true);
      });
      sock.once("error", () => settle(false));
    });
  }

  private spawnChild(): boolean {
    const electron = findElectron(this.opts.electronPath);
    if (!electron) {
      this.reason =
        "Electron was not found and the desktop app is not running, so the cursor overlay stays off. Start the LightCode⁴ desktop app or set LIGHTCODE4_ELECTRON.";
      return false;
    }
    const script = findScript(this.opts.scriptPath);
    if (!script) {
      this.reason = "desktop/cursor-overlay.js is missing from this build";
      return false;
    }

    this.tmpDir = mkdtempSync(path.join(os.tmpdir(), "lc4-cursor-"));
    const urlFile = path.join(this.tmpDir, "overlay.url");
    writeFileSync(urlFile, toDataUrl(buildCursorOverlayHtml(this.theme)), "utf8");

    try {
      this.child = spawn(electron, [script, `--data-url-file=${urlFile}`, `--box=${this.box()}`], {
        stdio: ["pipe", "ignore", "ignore"],
        detached: false,
        env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      }) as unknown as ChildProcessWithoutNullStreams;
    } catch (err) {
      this.reason = `could not launch the cursor overlay: ${(err as Error).message}`;
      return false;
    }
    this.mode = "child";
    this.startedAt = Date.now();
    this.child.on("exit", () => {
      if (this.mode === "child") this.mode = "off";
      this.child = undefined;
    });
    this.child.on("error", (err) => {
      this.reason = `cursor overlay failed: ${err.message}`;
      this.mode = "off";
      this.child = undefined;
    });
    return true;
  }

  /** Start whichever transport is available. */
  async ensure(): Promise<boolean> {
    if (this.opts.enabled === false) {
      this.reason = "cursor overlay disabled in settings";
      this.mode = "off";
      return false;
    }
    if (this.mode !== "off") return true;
    if (["darwin", "linux", "win32"].includes(process.platform)) {
      if (await this.connectSocket()) return true;
      if (this.spawnChild()) return true;
    } else {
      this.reason = `cursor overlay is not supported on ${process.platform}`;
    }
    this.mode = "off";
    return false;
  }

  private write(payload: Record<string, unknown>): void {
    const line = `${JSON.stringify(payload)}\n`;
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(line);
      } catch {
        /* the app closed between check and write */
      }
      return;
    }
    if (this.child && this.child.stdin.writable) {
      try {
        this.child.stdin.write(line);
      } catch {
        /* child died */
      }
    }
  }

  /** Wake the overlay without a click (first time the agent acts). */
  wake(): void {
    if (this.mode !== "off") this.write({ type: "press", down: false });
  }

  press(down: boolean): void {
    this.write({ type: "press", down });
  }

  pulse(button: "left" | "right" | "middle" = "left"): void {
    if (this.mode === "off") return;
    this.write({
      type: "pulse",
      button,
      color: button === "right" ? "#ff7a7a" : this.theme.glow,
      durationMs: clickAnimation(this.theme, button).durationMs,
    });
  }

  /** Press + pulse + release: the sequence every pointer action uses. */
  click(button: "left" | "right" | "middle" = "left"): void {
    this.press(true);
    this.pulse(button);
    setTimeout(() => this.press(false), 90).unref?.();
  }

  stop(): void {
    if (this.mode === "off") return;
    try {
      this.write({ type: "quit" });
    } catch {
      /* ignore */
    }
    const child = this.child;
    const sock = this.socket;
    this.child = undefined;
    this.socket = undefined;
    this.mode = "off";
    setTimeout(() => {
      try {
        sock?.destroy();
      } catch {}
      try {
        if (child && !child.killed) child.kill();
      } catch {}
    }, 250).unref?.();
    if (this.tmpDir) {
      const dir = this.tmpDir;
      this.tmpDir = undefined;
      setTimeout(() => rmSync(dir, { recursive: true, force: true }), 400).unref?.();
    }
  }

  uptimeMs(): number {
    return this.mode === "off" ? 0 : Date.now() - this.startedAt;
  }
}

let shared: CursorOverlay | undefined;

/** One overlay per process: clicks come from many turns and must reuse it. */
export function getCursorOverlay(opts: CursorOverlayOptions = {}): CursorOverlay {
  if (!shared) shared = new CursorOverlay(opts);
  return shared;
}

export function resetCursorOverlayForTests(): void {
  shared?.stop();
  shared = undefined;
}
