import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildSceneArgs, normalizeScalePercent, runScene, sceneOutputName } from "../../src/ui/media-scene.ts";

export function register(th: TestHarness): void {
  th.test("media-scene: output is a PNG named after the background", () => {
    expect(sceneOutputName("/w/.harness/media/beach.jpg")).toBe("beach-scene.png");
    expect(sceneOutputName("/w/room.PNG")).toBe("room-scene.png");
  });

  th.test("media-scene: scale percent is clamped to 1–500 and defaults to 100", () => {
    expect(normalizeScalePercent(undefined)).toBe(100);
    expect(normalizeScalePercent(0)).toBe(100);
    expect(normalizeScalePercent(-5)).toBe(100);
    expect(normalizeScalePercent(9999)).toBe(500);
    expect(normalizeScalePercent(50)).toBe(50);
  });

  th.test("media-scene: ImageMagick args resize the fg and composite at a signed geometry", () => {
    expect(buildSceneArgs("magick", "/bg.png", "/fg.png", "/out.png", { x: 10, y: 20, scalePercent: 50 })).toEqual([
      "/bg.png", "(", "/fg.png", "-resize", "50%", ")", "-geometry", "+10+20", "-composite", "/out.png",
    ]);
    // Negative offsets keep their sign; convert (IM6) uses the same operators.
    expect(buildSceneArgs("convert", "/bg.png", "/fg.png", "/out.png", { x: -5, y: 8 })).toEqual([
      "/bg.png", "(", "/fg.png", "-resize", "100%", ")", "-geometry", "-5+8", "-composite", "/out.png",
    ]);
  });

  th.test("media-scene: an override CLI gets the positional contract", () => {
    expect(buildSceneArgs("/opt/my-compose", "/bg.png", "/fg.png", "/out.png", { x: 3, y: 4, scalePercent: 120 })).toEqual([
      "/bg.png", "/fg.png", "/out.png", "3", "4", "120",
    ]);
  });

  th.test("media-scene: runScene reports a clear status (503 no engine, 500 bad input, 200 ok)", async () => {
    const r = await runScene("/tmp/nope-bg.png", "/tmp/nope-fg.png", "/tmp/out-scene.png");
    if (!r.ok) {
      // 503 when no compositor is installed; 500 when one ran but the inputs were bad.
      expect([500, 503]).toContain(r.status);
      if (r.status === 503) expect((r.error ?? "").toLowerCase()).toContain("compositor");
    } else {
      expect(typeof r.outputPath).toBe("string");
    }
  });
}
