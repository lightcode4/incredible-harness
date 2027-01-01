import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildEditArgs, editOutputName, runEdit } from "../../src/ui/media-edit.ts";

export function register(th: TestHarness): void {
  th.test("media-edit: cutout output is always a PNG with a -cutout suffix", () => {
    expect(editOutputName("/w/.harness/media/photo.jpg", "cutout")).toBe("photo-cutout.png");
    expect(editOutputName("/w/pic.PNG", "cutout")).toBe("pic-cutout.png");
  });

  th.test("media-edit: enhance output keeps the extension and tags the scale", () => {
    expect(editOutputName("/w/pic.png", "enhance", 4)).toBe("pic-x4.png");
    expect(editOutputName("/w/pic.jpg", "enhance", 2)).toBe("pic-x2.jpg");
  });

  th.test("media-edit: cutout args call rembg with input then output", () => {
    expect(buildEditArgs("cutout", "rembg", "/in.jpg", "/out.png")).toEqual(["i", "/in.jpg", "/out.png"]);
  });

  th.test("media-edit: ncnn upscaler args carry -i/-o/-s with the scale", () => {
    expect(buildEditArgs("enhance", "realesrgan-ncnn-vulkan", "/in.png", "/out.png", { scale: 4 })).toEqual([
      "-i", "/in.png", "-o", "/out.png", "-s", "4",
    ]);
    // Non-ncnn Python CLI writes to the output directory, not the file.
    expect(buildEditArgs("enhance", "realesrgan", "/a/in.png", "/b/out.png", { scale: 2 })).toEqual([
      "-i", "/a/in.png", "-o", "/b", "-s", "2",
    ]);
  });

  th.test("media-edit: extend emits a PNG with an -extended suffix and an outpaint-factor argv", () => {
    expect(editOutputName("/w/scene.jpg", "extend")).toBe("scene-extended.png");
    expect(buildEditArgs("extend", "sd-outpaint", "/in.png", "/out.png", { scale: 3 })).toEqual([
      "/in.png", "-o", "/out.png", "-f", "3",
    ]);
    // Default factor is 2 when none is given.
    expect(buildEditArgs("extend", "sd-outpaint", "/in.png", "/out.png")).toEqual([
      "/in.png", "-o", "/out.png", "-f", "2",
    ]);
  });

  th.test("media-edit: invalid enhance scale falls back to 4x", () => {
    const args = buildEditArgs("enhance", "realesrgan-ncnn-vulkan", "/in.png", "/out.png", { scale: 7 });
    expect(args[args.length - 1]).toBe("4");
  });

  th.test("media-edit: runEdit reports 503 with guidance when no engine is installed", async () => {
    // No cutout/enhance engine exists in CI, so this exercises the fail-soft path.
    const r = await runEdit("cutout", "/tmp/nope.png", "/tmp/nope-cutout.png");
    if (!r.ok) {
      expect(r.status).toBe(503);
      expect((r.error ?? "").toLowerCase()).toContain("cutout engine");
    } else {
      // If an engine happens to be present, it should still name an output.
      expect(typeof r.outputPath).toBe("string");
    }
  });
}
