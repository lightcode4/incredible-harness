import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  evaluateFit,
  recommendModels,
  type CatalogModelInput,
  type HardwareProfile,
} from "../../src/agent/model-recommend.ts";

const GB = 1024 ** 3;

// A compact stand-in for the curated catalog: mainstream + unfiltered chat,
// plus a non-chat entry that must never be the headline pick.
const CATALOG: CatalogModelInput[] = [
  { id: "small-mainstream-8b", category: "chat", tier: "mainstream", name: "Mainstream 8B", sizeGb: 5, minRamGb: 8 },
  { id: "unfiltered-8b", category: "chat", tier: "unfiltered", name: "Unfiltered 8B", sizeGb: 5, minRamGb: 8 },
  { id: "unfiltered-14b", category: "chat", tier: "unfiltered", name: "Unfiltered 14B", sizeGb: 9, minRamGb: 16 },
  { id: "unfiltered-27b", category: "chat", tier: "unfiltered", name: "Unfiltered 27B", sizeGb: 18, minRamGb: 32 },
  { id: "image-model", category: "image", tier: "unfiltered", name: "Image XL", sizeGb: 6, minRamGb: 16 },
];

const hw = (ramGb: number, vramGb = 0, platform = "linux"): HardwareProfile => ({
  totalRamBytes: ramGb * GB,
  vramTotalBytes: vramGb * GB,
  platform,
});

export function register(th: TestHarness): void {
  th.test("recommend: always picks a chat model, never image/video", () => {
    for (const ram of [4, 8, 16, 32, 64]) {
      const rec = recommendModels(CATALOG, hw(ram));
      expect(rec.recommended).not.toBe("image-model");
      expect(rec.recommended).not.toBe(null);
    }
  });

  th.test("recommend: prefers an uncensored model over a same-size mainstream one", () => {
    const rec = recommendModels(CATALOG, hw(16));
    // 16 GB comfortably fits the 8B and 14B; pick must be unfiltered, not mainstream.
    expect(rec.recommended === "unfiltered-8b" || rec.recommended === "unfiltered-14b").toBe(true);
    expect(rec.recommended).not.toBe("small-mainstream-8b");
  });

  th.test("recommend: bigger RAM unlocks a larger uncensored model", () => {
    const small = recommendModels(CATALOG, hw(8));
    const big = recommendModels(CATALOG, hw(64));
    // 8 GB should not land on the 27B; 64 GB should prefer the most capable that fits.
    expect(small.recommended).not.toBe("unfiltered-27b");
    expect(big.recommended).toBe("unfiltered-27b");
  });

  th.test("recommend: a tiny machine still gets a (smallest) recommendation", () => {
    const rec = recommendModels(CATALOG, hw(4));
    expect(rec.recommended).not.toBe(null);
    // With 4 GB nothing fits cleanly; the pick is one of the 5 GB chat models.
    expect(["unfiltered-8b", "small-mainstream-8b"]).toContain(rec.recommended);
    expect(rec.reason.toLowerCase()).toContain("slow");
  });

  th.test("fit: a discrete GPU marks a model that fits VRAM as GPU-accelerated", () => {
    // 16 GB RAM but a 12 GB GPU: the 9 GB model (≈10.4 GB required) fits VRAM.
    const r = evaluateFit(CATALOG[2]!, hw(16, 12));
    expect(r.fitsVram).toBe(true);
    expect(r.fit).toBe("Runs fast on GPU");
    // Without a GPU the same model on 16 GB is a RAM fit, not GPU.
    const noGpu = evaluateFit(CATALOG[2]!, hw(16, 0));
    expect(noGpu.fitsVram).toBe(false);
    expect(noGpu.fit === "Runs on this machine" || noGpu.fit === "Tight fit").toBe(true);
  });

  th.test("fit: VRAM-aware budget uses the larger of RAM and VRAM", () => {
    // A 27B (18 GB, ~20.7 required) does not fit 16 GB RAM, but a 24 GB GPU runs it.
    const cpuOnly = evaluateFit(CATALOG[3]!, hw(16, 0));
    expect(cpuOnly.fitsMachine).toBe(false);
    expect(cpuOnly.fit).toBe("Needs more memory");
    const withGpu = evaluateFit(CATALOG[3]!, hw(16, 24));
    expect(withGpu.fitsMachine).toBe(true);
    expect(withGpu.fitsVram).toBe(true);
  });

  th.test("recommend: free RAM, when known, overrides the 80% assumption", () => {
    // 32 GB total but only 6 GB free → cannot comfortably run a 9 GB model.
    const profile: HardwareProfile = { totalRamBytes: 32 * GB, freeRamBytes: 6 * GB, platform: "linux" };
    const r = evaluateFit(CATALOG[2]!, profile);
    expect(r.fitsMachine).toBe(false);
    expect(r.fit).toBe("Needs more memory");
  });

  th.test("recommend: machine wording follows the platform", () => {
    expect(recommendModels(CATALOG, hw(16, 0, "darwin")).hardware.machine).toBe("this Mac");
    expect(recommendModels(CATALOG, hw(16, 0, "win32")).hardware.machine).toBe("this PC");
    expect(recommendModels(CATALOG, hw(16, 0, "linux")).hardware.machine).toBe("this machine");
  });

  th.test("recommend: items are ranked best-first and cover the whole catalog", () => {
    const rec = recommendModels(CATALOG, hw(32, 0));
    expect(rec.items.length).toBe(CATALOG.length);
    for (let i = 1; i < rec.items.length; i++) {
      expect(rec.items[i - 1]!.score >= rec.items[i]!.score).toBe(true);
    }
  });
}
