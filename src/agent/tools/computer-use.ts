import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ImageAttachment, ToolContext, ToolDefinition } from "../types.ts";
import { loadHarnessConfig } from "../config.ts";
import { CuaConsentPolicy, getFrontmostAppName } from "../cua-consent.ts";
import { isBlockedWindow } from "../computer-control-guard.ts";
import { getCursorOverlay, type CursorOverlay } from "../cursor-overlay.ts";

/** Resolved once per process: the theme rarely changes mid-session. */
let cursorCfg: { enabled?: boolean; theme?: string } | undefined;
async function overlayFor(ctx: ToolContext): Promise<CursorOverlay> {
  if (!cursorCfg) {
    try {
      const { config } = await loadHarnessConfig(ctx.workspaceDir);
      cursorCfg = config.cursorOverlay ?? {};
    } catch {
      cursorCfg = {};
    }
  }
  return getCursorOverlay({ theme: cursorCfg.theme, enabled: cursorCfg.enabled });
}

/**
 * Computer use: look at the screen, then drive it.
 *
 * The models we talk to can already read images and emit tool calls; what they
 * could not do is *reach* the machine. This module closes that loop with two
 * separate tools so permissions stay honest:
 *
 *   - `computer_screenshot` is read-only. It captures the display and returns it
 *     as an image attachment, so a vision model sees pixels, not a description.
 *   - `computer_control` mutates: click, drag, type, key chords, scroll.
 *
 * macOS is driven through JXA (CoreGraphics events), which needs Accessibility
 * permission once. Linux goes through xdotool when it is installed. Anything
 * else reports what is missing instead of pretending to have clicked.
 */

export type ComputerPlatform = "macos" | "linux" | "windows" | "other";

export function detectComputerPlatform(platform: string = process.platform): ComputerPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return "other";
}

// ---------------------------------------------------------------------------
// Key chords (pure, so they can be tested without a GUI)
// ---------------------------------------------------------------------------

/** Apple virtual key codes for the chords an agent actually uses. */
const MAC_KEYCODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
  q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35,
  l: 37, j: 38, k: 40, n: 45, m: 46,
  "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28,
  "9": 25, "0": 29,
  return: 36, enter: 36, tab: 48, space: 49, escape: 53, esc: 53,
  backspace: 51, delete: 51, forwarddelete: 117,
  left: 123, right: 124, down: 125, up: 126,
  home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97,
  minus: 27, equal: 24, comma: 43, period: 47, slash: 44, backslash: 42,
  semicolon: 41, quote: 39, grave: 50, bracketleft: 33, bracketright: 30,
};

/** CGEventFlags for the modifiers we accept. */
const MAC_FLAGS: Record<string, number> = {
  cmd: 1 << 20,
  command: 1 << 20,
  meta: 1 << 20,
  shift: 1 << 17,
  alt: 1 << 19,
  option: 1 << 19,
  ctrl: 1 << 18,
  control: 1 << 18,
};

export interface KeyChord {
  key: string;
  flags: number;
  /** True when the key has no virtual code and must be typed as text instead. */
  literal: boolean;
}

/**
 * Parse `cmd+shift+s`, `ctrl+alt+delete`, `enter`, `space`.
 * Unknown keys fall back to a literal keystroke, which is what a user typing
 * "⌘+" would expect rather than a silent no-op.
 */
export function parseKeyChord(chord: string): KeyChord {
  const trimmed = chord.trim().toLowerCase();
  // "+" is itself a key, so `cmd++` must not split into nothing.
  const trailingPlus = trimmed.length > 1 && trimmed.endsWith("+");
  const body = trailingPlus ? trimmed.slice(0, -1) : trimmed;
  const parts = body
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (trailingPlus) parts.push("+");
  if (parts.length === 0) return { key: "", flags: 0, literal: true };
  const key = parts.pop() as string;
  let flags = 0;
  for (const mod of parts) {
    const flag = MAC_FLAGS[mod];
    if (flag === undefined) continue;
    flags |= flag;
  }
  return { key, flags, literal: MAC_KEYCODES[key] === undefined };
}

/** JXA source that posts one key chord. Kept as a string so it can be asserted on. */
export function buildMacKeyScript(chord: KeyChord): string {
  if (!chord.key) return "";
  if (chord.literal) {
    // Symbols and non-Latin characters have no virtual code: type them.
    return [
      'ObjC.import("Cocoa");',
      `const text = ${JSON.stringify(chord.key)};`,
      'const src = $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);',
      "for (const ch of text) {",
      "  const down = $.CGEventCreateKeyboardEvent(src, 0, true);",
      "  $.CGEventKeyboardSetUnicodeString(down, ch.length, ch);",
      "  $.CGEventPost($.kCGHIDEventTap, down);",
      "  const up = $.CGEventCreateKeyboardEvent(src, 0, false);",
      "  $.CGEventKeyboardSetUnicodeString(up, ch.length, ch);",
      "  $.CGEventPost($.kCGHIDEventTap, up);",
      "}",
    ].join("\n");
  }
  const code = MAC_KEYCODES[chord.key];
  const downFlags = chord.flags || 0;
  const upFlags = chord.flags || 0;
  return [
    'ObjC.import("Cocoa");',
    `const code = ${code};`,
    `const flags = ${downFlags};`,
    "const src = $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);",
    "const down = $.CGEventCreateKeyboardEvent(src, code, true);",
    "if (flags) $.CGEventSetFlags(down, flags);",
    "$.CGEventPost($.kCGHIDEventTap, down);",
    "const up = $.CGEventCreateKeyboardEvent(src, code, false);",
    `if (${upFlags}) $.CGEventSetFlags(up, upFlags);`,
    "$.CGEventPost($.kCGHIDEventTap, up);",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Pointer geometry (pure)
// ---------------------------------------------------------------------------

export interface ScreenBounds {
  width: number;
  height: number;
}

/** Clamp a requested point into the display so a stray coordinate cannot miss. */
export function clampPoint(x: number, y: number, bounds: ScreenBounds): { x: number; y: number } {
  const clamp = (v: number, max: number) =>
    Math.max(0, Math.min(Math.round(max <= 0 ? 0 : max - 1), Math.round(Number.isFinite(v) ? v : 0)));
  return { x: clamp(x, bounds.width), y: clamp(y, bounds.height) };
}

export type MouseAction = "click" | "double_click" | "right_click" | "move" | "drag" | "scroll";

export interface MousePlan {
  events: Array<{ type: "move" | "down" | "up" | "scroll"; x: number; y: number; button: number; clicks: number }>;
}

/**
 * Turn one high-level action into the exact event sequence, so the tool sends
 * "move → down → up" instead of a single click event that some apps ignore.
 */
export function planMouseAction(
  action: MouseAction,
  from: { x: number; y: number },
  to: { x: number; y: number },
  opts: { clicks?: number; button?: number; scrollY?: number } = {},
): MousePlan {
  const button = opts.button ?? 0;
  if (action === "move") return { events: [{ type: "move", x: to.x, y: to.y, button, clicks: 0 }] };
  if (action === "scroll") {
    return { events: [{ type: "scroll", x: to.x, y: to.y, button, clicks: opts.scrollY ?? 0 }] };
  }
  if (action === "drag") {
    return {
      events: [
        { type: "move", x: from.x, y: from.y, button, clicks: 0 },
        { type: "down", x: from.x, y: from.y, button, clicks: 1 },
        { type: "move", x: to.x, y: to.y, button, clicks: 0 },
        { type: "up", x: to.x, y: to.y, button, clicks: 1 },
      ],
    };
  }
  const clickCount = action === "double_click" ? 2 : 1;
  return {
    events: [
      { type: "move", x: to.x, y: to.y, button, clicks: 0 },
      { type: "down", x: to.x, y: to.y, button, clicks: clickCount },
      { type: "up", x: to.x, y: to.y, button, clicks: clickCount },
    ],
  };
}

/** JXA that replays a MousePlan through CoreGraphics. */
export function buildMacMouseScript(plan: MousePlan): string {
  const lines = [
    'ObjC.import("Cocoa");',
    'const src = $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);',
    "const post = (ev) => $.CGEventPost($.kCGHIDEventTap, ev);",
    "const sleep = (ms) => $.NSThread.sleepForTimeInterval(ms / 1000);",
  ];
  for (const ev of plan.events) {
    if (ev.type === "move") {
      lines.push(`post($.CGEventCreateMouseEvent(src, $.kCGEventMouseMoved, {x:${ev.x}, y:${ev.y}}, 0));`);
    } else if (ev.type === "down") {
      const evt = ev.button === 1 ? "kCGEventRightMouseDown" : "kCGEventLeftMouseDown";
      lines.push(`post($.CGEventCreateMouseEvent(src, $.${evt}, {x:${ev.x}, y:${ev.y}}, ${ev.button}));`);
      if (ev.clicks > 1) {
        lines.push(`post($.CGEventCreateMouseEvent(src, $.kCGEventLeftMouseDown, {x:${ev.x}, y:${ev.y}}, 1));`);
      }
    } else if (ev.type === "up") {
      const evt = ev.button === 1 ? "kCGEventRightMouseUp" : "kCGEventLeftMouseUp";
      lines.push(`post($.CGEventCreateMouseEvent(src, $.${evt}, {x:${ev.x}, y:${ev.y}}, ${ev.button}));`);
      if (ev.clicks > 1) {
        lines.push(`post($.CGEventCreateMouseEvent(src, $.kCGEventLeftMouseUp, {x:${ev.x}, y:${ev.y}}, 1));`);
      }
    } else {
      lines.push(`post($.CGEventCreateScrollWheelEvent(src, 0, 1, ${ev.clicks}));`);
    }
    lines.push("sleep(12);");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: stdout ?? "", err: (stderr ?? "") || (err ? String(err.message) : "") });
    });
  });
}

async function captureWith(
  candidates: Array<{ cmd: string; args: string[]; file: (dir: string) => string }>,
  dir: string,
): Promise<{ ok: boolean; file?: string; error?: string }> {
  const errors: string[] = [];
  for (const c of candidates) {
    const file = c.file(dir);
    const res = await run(c.cmd, c.args.map((a) => a.replace("{out}", file)), 20_000);
    if (res.ok) return { ok: true, file };
    if (!/not found|ENOENT/i.test(res.err)) errors.push(`${c.cmd}: ${res.err.split("\n")[0]}`);
  }
  return { ok: false, error: errors.join("; ") || "no screenshot utility available" };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export interface ScreenshotOptions {
  /** Cap the returned image size so a 5K display doesn't blow the context. */
  maxBytes?: number;
}

export function createComputerScreenshotTool(opts: ScreenshotOptions = {}): ToolDefinition<{ note?: string }> {
  const maxBytes = opts.maxBytes ?? 6 * 1024 * 1024;
  return {
    name: "computer_screenshot",
    description:
      "Capture the current display and return it as an image so you can see the screen before acting. Use with computer_control to drive the desktop.",
    readOnly: true,
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        note: { type: "string", description: "Optional reminder of what you are looking for on screen." },
      },
    },
    async execute(_args, ctx: ToolContext) {
      const platform = detectComputerPlatform();
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-shot-"));
      try {
        const out = path.join(dir, "screen.png");
        let captured: { ok: boolean; file?: string; error?: string };
        if (platform === "macos") {
          captured = await captureWith(
            [{ cmd: "screencapture", args: ["-x", "-t", "png", "{out}"], file: () => out }],
            dir,
          );
        } else if (platform === "linux") {
          captured = await captureWith(
            [
              { cmd: "gnome-screenshot", args: ["-f", "{out}"], file: () => out },
              { cmd: "scrot", args: ["-o", "{out}"], file: () => out },
              { cmd: "import", args: ["-window", "root", "{out}"], file: () => out },
            ],
            dir,
          );
        } else {
          return {
            content:
              platform === "windows"
                ? "Screen capture is not wired for Windows in this build. Use run_shell with PowerShell if you need a manual capture."
                : `Screen capture is not supported on ${platform}.`,
            isError: true,
          };
        }
        if (!captured.ok || !captured.file) {
          const hint =
            platform === "macos"
              ? "Grant Screen Recording to the app running the harness (System Settings → Privacy & Security → Screen Recording), then retry."
              : "Install gnome-screenshot, scrot, or ImageMagick and retry.";
          return { content: `Could not capture the screen: ${captured.error}. ${hint}`, isError: true };
        }
        const buf = await readFile(captured.file);
        if (buf.byteLength === 0) {
          return { content: "Screen capture produced an empty file — the display may be locked.", isError: true };
        }
        if (buf.byteLength > maxBytes) {
          return {
            content: `Screen capture is ${Math.round(buf.byteLength / 1024 / 1024)} MB, above the ${Math.round(
              maxBytes / 1024 / 1024,
            )} MB cap. Capture a window or lower the display resolution.`,
            isError: true,
          };
        }
        const attachment: ImageAttachment = {
          kind: "image",
          mimeType: "image/png",
          dataBase64: buf.toString("base64"),
          name: "screen.png",
        };
        return {
          content: `Captured the display (${Math.round(buf.byteLength / 1024)} KB). ${
            _args.note ? `Looking for: ${_args.note}` : "Coordinates in computer_control are screen pixels from the top-left."
          }`,
          metadata: { attachment, bytes: buf.byteLength, platform },
        };
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

export interface ComputerControlArgs {
  action: MouseAction | "type" | "key";
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  text?: string;
  chord?: string;
  scrollY?: number;
  button?: "left" | "right";
  clicks?: number;
}

export function createComputerControlTool(): ToolDefinition<ComputerControlArgs> {
  return {
    name: "computer_control",
    description:
      "Drive the desktop: click, double_click, right_click, move, drag, scroll, type text, or press a key chord (e.g. cmd+shift+s). Take a computer_screenshot first to see where things are.",
    readOnly: false,
    dangerous: false,
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "double_click", "right_click", "move", "drag", "scroll", "type", "key"],
        },
        x: { type: "integer", description: "Screen x in pixels (from the left) for pointer actions." },
        y: { type: "integer", description: "Screen y in pixels (from the top) for pointer actions." },
        toX: { type: "integer", description: "Drag destination x." },
        toY: { type: "integer", description: "Drag destination y." },
        text: { type: "string", description: "Text to type for action=type." },
        chord: { type: "string", description: 'Key chord for action=key, e.g. "cmd+s" or "enter".' },
        scrollY: { type: "integer", description: "Scroll amount for action=scroll (positive scrolls up)." },
        button: { type: "string", enum: ["left", "right"], description: "Mouse button for clicks." },
        clicks: { type: "integer", description: "Click count when action=click (1 or 2)." },
      },
      required: ["action"],
    },
    async execute(args, ctx: ToolContext) {
      const platform = detectComputerPlatform();
      const action = args.action;
      if (!action) return { content: "action is required", isError: true };

      // Enforce per-app Computer-Use consent + LU window blocklist guardrail
      if (platform === "macos" && process.env.LIGHTCODE_SKIP_CUA_CONSENT !== "1") {
        const frontApp = await getFrontmostAppName().catch(() => null);
        // Fail closed: if we cannot identify the frontmost app we cannot know it
        // is safe to act on, so refuse rather than click/type blind. (Previously
        // a null frontApp skipped the whole guard and the action proceeded.)
        if (!frontApp) {
          return {
            content:
              "Computer Control Guard blocked: cannot identify the frontmost app (grant Screen Recording / Accessibility permission, then retry).",
            isError: true,
          };
        }
        const guardVerdict = isBlockedWindow({ appName: frontApp });
        if (guardVerdict.blocked) {
          return {
            content: `Computer Control Guard blocked "${frontApp}": ${guardVerdict.reason}`,
            isError: true,
          };
        }
        const verdict = await new CuaConsentPolicy().evaluate(frontApp);
        if (verdict.decision === "deny") {
          return {
            content: `Computer Use blocked for frontmost app "${frontApp}": ${verdict.reason}`,
            isError: true,
          };
        }
      }

      if (action === "type") {
        if (!args.text) return { content: "text is required for action=type", isError: true };
        {
          const ov = await overlayFor(ctx);
          await ov.ensure();
          ov.wake();
        }
        if (platform === "macos") {
          const res = await run(
            "osascript",
            [
              "-e",
              "on run argv",
              "-e",
              'tell application "System Events" to keystroke (item 1 of argv)',
              "-e",
              "end run",
              "--",
              args.text,
            ],
            20_000,
          );
          if (!res.ok) return { content: `Typing failed: ${res.err}. ${macPermissionHint()}`, isError: true };
          return { content: `Typed ${args.text.length} character(s).` };
        }
        if (platform === "linux") {
          const res = await run("xdotool", ["type", "--delay", "12", args.text], 20_000);
          if (!res.ok) return { content: `Typing failed: ${res.err}. Install xdotool and retry.`, isError: true };
          return { content: `Typed ${args.text.length} character(s).` };
        }
        return { content: "Typing is only wired for macOS and Linux in this build.", isError: true };
      }

      if (action === "key") {
        if (!args.chord) return { content: "chord is required for action=key", isError: true };
        {
          const ov = await overlayFor(ctx);
          await ov.ensure();
          ov.click("left");
        }
        const chord = parseKeyChord(args.chord);
        if (!chord.key) return { content: `Could not parse chord "${args.chord}"`, isError: true };
        if (platform === "macos") {
          const script = buildMacKeyScript(chord);
          const res = await run("osascript", ["-l", "JavaScript", "-e", script], 20_000);
          if (!res.ok) return { content: `Key press failed: ${res.err}. ${macPermissionHint()}`, isError: true };
          return { content: `Pressed ${args.chord}.` };
        }
        if (platform === "linux") {
          const combo = [args.chord.replace(/\+/g, "+")];
          const res = await run("xdotool", ["key", ...combo], 20_000);
          if (!res.ok) return { content: `Key press failed: ${res.err}. Install xdotool and retry.`, isError: true };
          return { content: `Pressed ${args.chord}.` };
        }
        return { content: "Key chords are only wired for macOS and Linux in this build.", isError: true };
      }

      // Pointer actions.
      if (typeof args.x !== "number" || typeof args.y !== "number") {
        return { content: `x and y are required for action=${action}`, isError: true };
      }
      // The display bounds are not probed per call (that would cost another
      // round trip); we only sanitise for NaN/negatives and let the OS clamp.
      const unbounded = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };
      const from = clampPoint(args.x, args.y, unbounded);
      const to =
        action === "drag" && typeof args.toX === "number" && typeof args.toY === "number"
          ? clampPoint(args.toX, args.toY, unbounded)
          : from;
      const button = args.button === "right" || action === "right_click" ? 1 : 0;
      const overlay = await overlayFor(ctx);
      await overlay.ensure();
      overlay.press(true);
      if (action !== "move") overlay.pulse(args.button === "right" || action === "right_click" ? "right" : "left");

      const plan = planMouseAction(action as MouseAction, from, to, {
        button,
        scrollY: args.scrollY,
        clicks: args.clicks,
      });

      if (platform === "macos") {
        const res = await run("osascript", ["-l", "JavaScript", "-e", buildMacMouseScript(plan)], 20_000);
        setTimeout(() => overlay.press(false), 90);
        if (!res.ok) return { content: `Pointer action failed: ${res.err}. ${macPermissionHint()}`, isError: true };
        return { content: `Performed ${action} at (${to.x}, ${to.y}).`, metadata: { plan } };
      }
      if (platform === "linux") {
        const steps: string[][] = [];
        for (const ev of plan.events) {
          if (ev.type === "move") steps.push(["mousemove", "--sync", String(ev.x), String(ev.y)]);
          else if (ev.type === "down") steps.push(["mousedown", ev.button === 1 ? "3" : "1"]);
          else if (ev.type === "up") steps.push(["mouseup", ev.button === 1 ? "3" : "1"]);
          else steps.push(["click", String(ev.button === 1 ? 3 : 1), "--repeat", String(Math.max(1, Math.abs(ev.clicks)))]);
        }
        for (const step of steps) {
          const res = await run("xdotool", step, 20_000);
          if (!res.ok) return { content: `Pointer action failed: ${res.err}. Install xdotool and retry.`, isError: true };
        }
        setTimeout(() => overlay.press(false), 90);
        return { content: `Performed ${action} at (${to.x}, ${to.y}).`, metadata: { plan } };
      }
      return {
        content: "Pointer control is only wired for macOS and Linux in this build.",
        isError: true,
      };
    },
  };
}

function macPermissionHint(): string {
  return "If nothing happened, grant Accessibility to the app running the harness (System Settings → Privacy & Security → Accessibility).";
}
