import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildLaneArgs, laneOutputName, laneSlug, runLane } from "../../src/ui/media-lanes.ts";

export function register(th: TestHarness): void {
  th.test("media-lanes: slug is filesystem-safe and bounded", () => {
    expect(laneSlug("Ocean waves at DAWN!!")).toBe("ocean-waves-at-dawn");
    expect(laneSlug("")).toBe("out");
    expect(laneSlug("!!!")).toBe("out");
  });

  th.test("media-lanes: sound outputs .wav, 3d outputs .glb", () => {
    expect(laneOutputName("rain on a tin roof", "sound")).toBe("rain-on-a-tin-roof-sound.wav");
    expect(laneOutputName("face.png", "model3d")).toBe("face-png-model3d.glb");
  });

  th.test("media-lanes: sound args carry the prompt, output and clamped seconds", () => {
    expect(buildLaneArgs("sound", "a bark", "/out.wav")).toEqual(["a bark", "-o", "/out.wav", "--seconds", "10"]);
    expect(buildLaneArgs("sound", "a bark", "/out.wav", { seconds: 999 })).toEqual(["a bark", "-o", "/out.wav", "--seconds", "120"]);
    expect(buildLaneArgs("sound", "a bark", "/out.wav", { seconds: 5 })).toEqual(["a bark", "-o", "/out.wav", "--seconds", "5"]);
  });

  th.test("media-lanes: 3d args are positional image in, mesh out", () => {
    expect(buildLaneArgs("model3d", "/in.png", "/out.glb")).toEqual(["/in.png", "-o", "/out.glb"]);
  });

  th.test("media-lanes: runLane fails soft with 503 + guidance when no engine", async () => {
    const r = await runLane("sound", "a whistle", "/tmp/x-sound.wav");
    if (!r.ok) {
      expect(r.status).toBe(503);
      expect((r.error ?? "").toLowerCase()).toContain("sound engine");
    } else {
      expect(typeof r.outputPath).toBe("string");
    }
    const r3 = await runLane("model3d", "/tmp/in.png", "/tmp/x-model3d.glb");
    if (!r3.ok) {
      expect(r3.status).toBe(503);
      expect((r3.error ?? "").toLowerCase()).toContain("3d engine");
    }
  });
}
