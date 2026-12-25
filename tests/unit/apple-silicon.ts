import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  classifyAppleChip,
  planAppleSiliconTuning,
  type AppleChipTier,
} from "../../src/agent/providers/apple-silicon.ts";
import { detectGpu, resetGpuDetectionCache } from "../../src/agent/providers/gpu-detect.ts";

const GiB = 1024 ** 3;

/**
 * Running well on Apple Silicon from a 16 GB base chip up to a 192 GB Ultra: the
 * tuning must scale prefill batches with the chip tier, quantize KV and clamp
 * context to fit the wired-memory budget on small machines, and only keep weights
 * resident (mlock) when there is comfortable headroom. Pure functions + injected
 * sysctl — no real hardware probe.
 */
export function register(th: TestHarness): void {
  th.test("apple — chip tier is classified from the CPU brand string", async () => {
    expect(classifyAppleChip("Apple M1 Pro").tier).toBe("pro");
    expect(classifyAppleChip("Apple M3 Max").tier).toBe("max");
    expect(classifyAppleChip("Apple M2 Ultra").tier).toBe("ultra");
    expect(classifyAppleChip("Apple M4").tier).toBe("base");
    expect(classifyAppleChip("Apple M4").label).toBe("Apple M4");
    expect(classifyAppleChip("").tier).toBe("unknown");
    expect(classifyAppleChip(null).label).toBe("Apple Silicon");
  });

  th.test("apple — detectGpu reads the chip tier via injected sysctl", async () => {
    resetGpuDetectionCache();
    const g = await detectGpu({
      platform: "darwin",
      arch: "arm64",
      force: true,
      runSysctl: async () => "Apple M3 Max\n",
    });
    expect(g.vendor).toBe("apple");
    expect(g.appleChipTier).toBe("max");
    expect(g.name).toBe("Apple M3 Max");
    resetGpuDetectionCache();
  });

  const plan = (ramGb: number, modelGb: number, tier: AppleChipTier, blockCount = 32, requestedContext?: number) =>
    planAppleSiliconTuning({
      unifiedRamBytes: ramGb * GiB,
      modelSizeBytes: modelGb * GiB,
      blockCount,
      trainedContext: 32768,
      chipTier: tier,
      ...(requestedContext !== undefined ? { requestedContext } : {}),
    });

  th.test("apple — a 16 GB base chip stays small: capped batch, quantized KV, no mlock", async () => {
    const p = plan(16, 4, "base");
    expect(p.batchSize).toBe(1024); // capped for 16 GB
    expect(p.ubatchSize).toBe(512);
    expect(p.mlock).toBe(false); // never pin weights near a full 16 GB
    expect(p.kvCacheQuant === "q8_0" || p.kvCacheQuant === "q4_0").toBe(true);
    expect(p.gpuLayers).toBe(33); // all 32 layers + output offloaded to Metal
    expect(p.flashAttention).toBe(true);
    expect(p.recommendWiredLimitMb).toBe(null); // don't starve the OS on 16 GB
  });

  th.test("apple — a 16 GB chip clamps context and drops to q4_0 for a too-large model", async () => {
    // A ~13 GB model on 16 GB can't also hold a big f16/q8 KV at 8k — expect tightening.
    const p = plan(16, 13, "pro", 40, 8192);
    expect(p.kvCacheQuant).toBe("q4_0");
    expect(p.contextSize !== undefined && p.contextSize < 8192).toBe(true);
    expect(p.contextSize! >= 4096).toBe(true); // never below the 4k floor
    expect(p.mlock).toBe(false);
  });

  th.test("apple — a 64 GB Max pushes large prefill batches and keeps weights resident", async () => {
    const p = plan(64, 20, "max", 80);
    expect(p.batchSize).toBe(4096);
    expect(p.ubatchSize).toBe(1024);
    expect(p.mlock).toBe(true); // comfortable headroom -> pin weights
    expect(p.fits).toBe(true);
    expect(p.contextSize).toBe(undefined); // default context fits; no clamp
    expect(p.gpuLayers).toBe(81);
    expect(p.recommendWiredLimitMb !== null && p.recommendWiredLimitMb > 0).toBe(true);
  });

  th.test("apple — a 128 GB Ultra fits a large model and advises a higher wired limit", async () => {
    const p = plan(128, 70, "ultra", 80);
    expect(p.batchSize).toBe(4096);
    expect(p.ubatchSize).toBe(1024);
    expect(p.fits).toBe(true);
    expect(p.mlock).toBe(true);
    // ~85% of 128 GiB, expressed in MiB
    expect(p.recommendWiredLimitMb).toBe(Math.round((128 * GiB * 0.85) / (1024 ** 2)));
  });

  th.test("apple — batch scales monotonically with tier at equal RAM", async () => {
    const base = plan(32, 8, "base").batchSize;
    const pro = plan(32, 8, "pro").batchSize;
    const max = plan(32, 8, "max").batchSize;
    expect(base <= pro).toBe(true);
    expect(pro <= max).toBe(true);
  });

  th.test("apple — an unknown layer count still offloads via the runtime default", async () => {
    const p = plan(32, 8, "pro", 0);
    expect(p.gpuLayers).toBe(undefined); // no block count -> let the runtime use 99/all
  });
}
