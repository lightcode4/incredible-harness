import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildMacKeyScript,
  buildMacMouseScript,
  clampPoint,
  detectComputerPlatform,
  parseKeyChord,
  planMouseAction,
} from "../../src/agent/tools/computer-use.ts";
import { createBuiltinTools } from "../../src/agent/tools/builtins.ts";
import { mapWithLimit } from "../../src/agent/harness.ts";

/**
 * Computer use and bounded parallel tool calls. Everything asserted here is
 * pure — no screen is captured and no click is sent — so the suite runs in CI
 * on a headless box and still proves the event sequences are correct.
 */
export function register(th: TestHarness): void {
  th.test("Computer use — chords parse into flags and virtual key codes", async () => {
    const save = parseKeyChord("cmd+s");
    expect(save.literal).toBe(false);
    expect(save.flags).toBe(1 << 20);

    const all = parseKeyChord("Cmd+Shift+S");
    expect(all.flags).toBe((1 << 20) | (1 << 17));

    // `enter` is an alias, and a bare key has no modifiers.
    const enter = parseKeyChord("enter");
    expect(enter.flags).toBe(0);
    expect(enter.literal).toBe(false);

    // Symbols have no virtual code: they must be typed as text, not dropped.
    const plus = parseKeyChord("cmd++");
    expect(plus.literal).toBe(true);
    expect(plus.flags).toBe(1 << 20);

    expect(parseKeyChord("").key).toBe("");
  });

  th.test("Computer use — the key script carries the code and the flags", async () => {
    const script = buildMacKeyScript(parseKeyChord("cmd+shift+s"));
    expect(script).toContain("const code = 1;"); // s
    expect(script).toContain(`const flags = ${(1 << 20) | (1 << 17)};`);
    expect(script).toContain("CGEventCreateKeyboardEvent");
    expect(script).toContain("kCGHIDEventTap");
    // A literal chord goes through the unicode path instead.
    const literal = buildMacKeyScript(parseKeyChord("€"));
    expect(literal).toContain("CGEventKeyboardSetUnicodeString");
    expect(buildMacKeyScript(parseKeyChord(""))).toBe("");
  });

  th.test("Computer use — a click is move, down, up; a double click repeats the pair", async () => {
    const single = planMouseAction("click", { x: 0, y: 0 }, { x: 120, y: 340 });
    expect(single.events.map((e) => e.type)).toEqual(["move", "down", "up"]);
    expect(single.events[1]!.x).toBe(120);

    const double = planMouseAction("double_click", { x: 0, y: 0 }, { x: 10, y: 20 });
    expect(double.events.some((e) => e.clicks === 2)).toBe(true);

    const drag = planMouseAction("drag", { x: 5, y: 6 }, { x: 50, y: 60 });
    expect(drag.events.map((e) => e.type)).toEqual(["move", "down", "move", "up"]);
    expect(drag.events[3]!.x).toBe(50);

    const right = planMouseAction("right_click", { x: 0, y: 0 }, { x: 1, y: 1 }, { button: 1 });
    expect(right.events[1]!.button).toBe(1);

    const script = buildMacMouseScript(single);
    expect(script).toContain("kCGEventLeftMouseDown");
    expect(script).toContain("kCGEventLeftMouseUp");
    expect(script).toContain("{x:120, y:340}");
  });

  th.test("Computer use — coordinates are clamped and NaN cannot reach the OS", async () => {
    const bounds = { width: 1440, height: 900 };
    expect(clampPoint(10, 10, bounds)).toEqual({ x: 10, y: 10 });
    expect(clampPoint(-40, -1, bounds)).toEqual({ x: 0, y: 0 });
    expect(clampPoint(5000, 5000, bounds)).toEqual({ x: 1439, y: 899 });
    // A model that emits NaN or Infinity gets a safe zero, not a crashed script.
    expect(clampPoint(Number.NaN, Number.POSITIVE_INFINITY, bounds)).toEqual({ x: 0, y: 0 });
  });

  th.test("Computer use — platform detection matches what each branch supports", async () => {
    expect(detectComputerPlatform("darwin")).toBe("macos");
    expect(detectComputerPlatform("linux")).toBe("linux");
    expect(detectComputerPlatform("win32")).toBe("windows");
    expect(detectComputerPlatform("freebsd")).toBe("other");
  });

  th.test("Computer use — the two tools are registered as look (read-only) and act", async () => {
    const tools = createBuiltinTools();
    const shot = tools.find((t) => t.name === "computer_screenshot");
    const ctrl = tools.find((t) => t.name === "computer_control");
    expect(Boolean(shot)).toBe(true);
    expect(Boolean(ctrl)).toBe(true);
    // Capturing must never require write permission; clicking always does.
    expect(shot?.readOnly).toBe(true);
    expect(ctrl?.readOnly).toBe(false);
    const actions = (ctrl?.parameters.properties as Record<string, { enum?: string[] }>)?.action?.enum ?? [];
    expect(actions).toContain("drag");
    expect(actions).toContain("type");
    expect(actions).toContain("key");
  });

  th.test("Parallel tools — bounded fan-out keeps order and never exceeds the cap", async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: number[] = [];
    const out = await mapWithLimit([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5 + (n % 3) * 4));
      seen.push(n);
      inFlight--;
      return n * 2;
    });
    expect(peak).toBe(3);
    // Results stay in call order even though completion order was scrambled.
    expect(out).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(seen.length).toBe(10);
    // Degenerate inputs must not hang or spin up zero workers.
    expect(await mapWithLimit([], 4, async () => 1)).toEqual([]);
    expect(await mapWithLimit([7], 0, async (n) => n)).toEqual([7]);
  });
}
