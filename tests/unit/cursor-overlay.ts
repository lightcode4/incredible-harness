import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  CURSOR_THEMES,
  buildCursorOverlayHtml,
  clickAnimation,
  listCursorThemes,
  resolveCursorTheme,
} from "../../src/agent/cursor-themes.ts";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  CursorOverlay,
  cursorSocketPath,
  resetCursorOverlayForTests,
  toDataUrl,
} from "../../src/agent/cursor-overlay.ts";

/**
 * The on-screen agent cursor. Themes and the overlay page are pure data, so the
 * whole visual contract — real pointer size, a real glow filter, a click ring —
 * is asserted here without ever opening a window.
 */
export function register(th: TestHarness): void {
  th.test("Cursor themes — every cursor is true pointer size with a real glow", async () => {
    expect(CURSOR_THEMES.length >= 4).toBe(true);
    for (const theme of CURSOR_THEMES) {
      // The macOS/Linux arrow is 24–28 px; anything wildly bigger is not a pointer.
      expect(theme.size >= 24).toBe(true);
      expect(theme.size <= 32).toBe(true);
      expect(theme.svg.startsWith("<svg")).toBe(true);
      // Drawn on a 24 or 32 unit grid, scaled to `size` at render time.
      expect(/viewBox="0 0 (24|32) (24|32)"/.test(theme.svg)).toBe(true);
      // Glow must be an SVG filter, not a CSS box-shadow that clips.
      expect(theme.svg).toContain("feGaussianBlur");
      expect(theme.svg).toContain(`flood-color="${theme.glow}"`);
      expect(theme.hotspot.x >= 0 && theme.hotspot.x <= 1).toBe(true);
      expect(theme.hotspot.y >= 0 && theme.hotspot.y <= 1).toBe(true);
    }
    // Ids are the stored setting, so they must be unique and URL-safe.
    const ids = CURSOR_THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^[a-z0-9-]+$/.test(id))).toBe(true);
  });

  th.test("Cursor themes — unknown ids fall back, and the list is what the CLI shows", async () => {
    expect(resolveCursorTheme("mascot-luna").id).toBe("mascot-luna");
    expect(resolveCursorTheme("MASCOT-LUNA").id).toBe("mascot-luna");
    expect(resolveCursorTheme("nope").id).toBe("glow-arrow");
    expect(resolveCursorTheme(undefined).id).toBe("glow-arrow");
    const listed = listCursorThemes();
    expect(listed.length).toBe(CURSOR_THEMES.length);
    expect(typeof listed[0]!.label).toBe("string");
    expect(typeof listed[0]!.size).toBe("number");
  });

  th.test("Cursor themes — one pointer per app mascot, drawn in the mascot palette", async () => {
    // These ids are the mascot ids in the dashboard catalog; the pointer must
    // reuse the same colours so the pointer and the mascot read as one character.
    const palette: Record<string, string> = {
      "mascot-lux": "#dfbd69",
      "mascot-sunny": "#e8c46a",
      "mascot-lumen": "#f4d06f",
      "mascot-nova": "#f5cd5b",
      "mascot-byte": "#34d399",
      "mascot-luna": "#c4d6ff",
      "mascot-comet": "#fde68a",
    };
    const ids = new Set(CURSOR_THEMES.map((t) => t.id));
    for (const [id, glow] of Object.entries(palette)) {
      expect(ids.has(id)).toBe(true);
      expect(resolveCursorTheme(id).glow).toBe(glow);
    }
    // Every mascot pointer keeps the arrow tip on the hotspot so clicks land right.
    for (const id of Object.keys(palette)) {
      expect(resolveCursorTheme(id).hotspot.x <= 0.15).toBe(true);
      expect(resolveCursorTheme(id).hotspot.y <= 0.1).toBe(true);
    }
    expect(ids.size).toBe(CURSOR_THEMES.length);
  });

  th.test("Cursor themes — the click ring scales with the cursor and right-clicks linger", async () => {
    const small = clickAnimation(resolveCursorTheme("dot"));
    const big = clickAnimation(resolveCursorTheme("mascot-byte"));
    expect(big.radius > small.radius).toBe(true);
    const left = clickAnimation(resolveCursorTheme("glow-arrow"), "left");
    const right = clickAnimation(resolveCursorTheme("glow-arrow"), "right");
    expect(right.durationMs > left.durationMs).toBe(true);
    expect(right.ringWidth > left.ringWidth).toBe(true);
  });

  th.test("Cursor overlay page — sized to the theme, with the pulse wired", async () => {
    const theme = resolveCursorTheme("mascot-nova");
    const html = buildCursorOverlayHtml(theme);
    expect(html).toContain(`width:${theme.size}px`);
    expect(html).toContain("window.__cursor");
    expect(html).toContain("@keyframes pulse");
    expect(html).toContain(theme.glow);
    // Transparent background is the whole point: no white box over the desktop.
    expect(html).toContain("background:transparent");
    // A bigger ring box for the glow, but not unbounded.
    expect(html).toContain(`window.__size = ${theme.size * 4}`);
  });

  th.test("Cursor overlay — disabled settings and missing Electron explain themselves", async () => {
    resetCursorOverlayForTests();
    const off = new CursorOverlay({ enabled: false });
    expect(await off.ensure()).toBe(false);
    expect(off.state().mode).toBe("off");
    expect(off.state().reason).toContain("disabled");

    // A bogus binary path plus a socket that cannot exist must fail softly.
    const broken = new CursorOverlay({
      electronPath: "/nonexistent/electron",
      scriptPath: "/nonexistent/cursor-overlay.js",
      socketPath: "/tmp/lc4-no-such-cursor.sock",
    });
    expect(await broken.ensure()).toBe(false);
    const st = broken.state();
    expect(st.running).toBe(false);
    expect(st.reason && st.reason.length > 10).toBe(true);
    // Calling the event methods on an off overlay must not throw.
    broken.wake();
    broken.press(true);
    broken.pulse("left");
    broken.click("right");
    broken.stop();
  });

  th.test("Cursor overlay — theme switching restarts cleanly and data URLs are valid", async () => {
    const ov = new CursorOverlay({ enabled: false });
    expect(ov.getTheme().id).toBe("glow-arrow");
    const next = ov.setTheme("mascot-byte");
    expect(next.id).toBe("mascot-byte");
    expect(ov.state().theme).toBe("mascot-byte");
    expect(ov.state().mode).toBe("off");

    const url = toDataUrl("<html>hi</html>");
    expect(url.startsWith("data:text/html;base64,")).toBe(true);
    expect(Buffer.from(url.split(",")[1] ?? "", "base64").toString("utf8")).toBe("<html>hi</html>");

    // The socket path is per-user and stable across calls.
    expect(cursorSocketPath()).toBe(cursorSocketPath());
    expect(cursorSocketPath()).toContain("lc4-cursor-");
    resetCursorOverlayForTests();
  });

  th.test("Cursor overlay — the app bridge protocol carries show, press, pulse and quit", async () => {
    const sockPath = path.join(os.tmpdir(), `lc4-cursor-test-${process.pid}.sock`);
    const seen: Array<Record<string, unknown>> = [];
    const server = net.createServer((socket) => {
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) seen.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
    });
    await new Promise<void>((r) => server.listen(sockPath, () => r()));

    try {
      const ov = new CursorOverlay({ socketPath: sockPath, theme: "mascot-luna" });
      expect(await ov.ensure()).toBe(true);
      expect(ov.state().mode).toBe("socket");
      ov.click("left");
      ov.press(false);
      ov.pulse("right");
      await new Promise((r) => setTimeout(r, 150));

      // First message must be the page, so the window exists before clicks land.
      expect(seen[0]!.type).toBe("show");
      expect(String(seen[0]!.dataUrl).startsWith("data:text/html;base64,")).toBe(true);
      expect(seen[0]!.box).toBe(resolveCursorTheme("mascot-luna").size * 4);
      expect(seen.some((m) => m.type === "press" && m.down === true)).toBe(true);
      expect(seen.some((m) => m.type === "pulse" && m.button === "right")).toBe(true);

      ov.stop();
      await new Promise((r) => setTimeout(r, 300));
      expect(ov.state().mode).toBe("off");
    } finally {
      server.close();
    }
  });
}
