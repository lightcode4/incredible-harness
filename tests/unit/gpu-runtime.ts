import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  classifyNvidiaArch,
  cudaSeriesForDriver,
  detectGpu,
  parseAmdVramBytes,
  parseNvidiaSmiQuery,
  planGpuOffload,
  resetGpuDetectionCache,
} from "../../src/agent/providers/gpu-detect.ts";
import {
  findCudartCompanionAsset,
  findLlamaCppReleaseAsset,
  selectLlamaCppReleaseAsset,
  type GithubReleaseAssetLike,
} from "../../src/agent/providers/llamacpp-runtime.ts";

const GiB = 1024 ** 3;

/**
 * Making local inference run well on the whole NVIDIA range (not one Blackwell card):
 * detect the GPU and driver, install the matching CUDA build instead of Vulkan/CPU,
 * and offload exactly as many layers as fit in VRAM. All logic here is pure or uses
 * injected command/fetch runners — no GPU, no network, no real install.
 */
export function register(th: TestHarness): void {
  // ---- GPU detection ----------------------------------------------------------
  th.test("gpu — compute capability maps to the right NVIDIA architecture", async () => {
    expect(classifyNvidiaArch("5.2")).toBe("maxwell");
    expect(classifyNvidiaArch("6.1")).toBe("pascal");
    expect(classifyNvidiaArch("7.0")).toBe("volta");
    expect(classifyNvidiaArch("7.5")).toBe("turing");
    expect(classifyNvidiaArch("8.0")).toBe("ampere");
    expect(classifyNvidiaArch("8.6")).toBe("ampere");
    expect(classifyNvidiaArch("8.9")).toBe("ada");
    expect(classifyNvidiaArch("9.0")).toBe("hopper");
    expect(classifyNvidiaArch("12.0")).toBe("blackwell"); // RTX 50-series
    expect(classifyNvidiaArch(null)).toBe("unknown");
  });

  th.test("gpu — CUDA series is chosen from the driver version", async () => {
    expect(cudaSeriesForDriver("551.86")).toBe("12"); // older driver
    expect(cudaSeriesForDriver("580.88")).toBe("13"); // new enough for CUDA 13
    expect(cudaSeriesForDriver("600.0")).toBe("13");
    expect(cudaSeriesForDriver(null)).toBe("12"); // unknown -> widest compat
  });

  th.test("gpu — nvidia-smi CSV parses into VRAM, driver, and compute capability", async () => {
    const line = "NVIDIA GeForce RTX 4090, 24564, 23000, 551.86, 8.9";
    const p = parseNvidiaSmiQuery(line)!;
    expect(p.name).toBe("NVIDIA GeForce RTX 4090");
    expect(p.vramTotalBytes).toBe(24564 * 1024 * 1024);
    expect(p.vramFreeBytes).toBe(23000 * 1024 * 1024);
    expect(p.driverVersion).toBe("551.86");
    expect(p.computeCapability).toBe("8.9");
    expect(parseNvidiaSmiQuery("")).toBe(null);
    expect(parseNvidiaSmiQuery("some GPU, notanumber, x, y, z")).toBe(null);
  });

  th.test("gpu — detectGpu classifies NVIDIA, falls back to CPU, and handles Apple", async () => {
    resetGpuDetectionCache();
    const nv = await detectGpu({
      platform: "linux",
      arch: "x64",
      force: true,
      runNvidiaSmi: async () => "NVIDIA RTX A6000, 49140, 40000, 580.88, 8.6\n",
    });
    expect(nv.vendor).toBe("nvidia");
    expect(nv.nvidiaArch).toBe("ampere");
    expect(nv.vramTotalBytes).toBe(49140 * 1024 * 1024);

    resetGpuDetectionCache();
    const cpu = await detectGpu({
      platform: "linux",
      arch: "x64",
      force: true,
      runNvidiaSmi: async () => {
        throw new Error("nvidia-smi not found");
      },
    });
    expect(cpu.vendor).toBe("cpu");
    expect(cpu.vramTotalBytes).toBe(0);

    resetGpuDetectionCache();
    const apple = await detectGpu({ platform: "darwin", arch: "arm64", force: true });
    expect(apple.vendor).toBe("apple");
    expect(apple.isUnifiedMemory).toBe(true);
    resetGpuDetectionCache();
  });

  // ---- Offload planning -------------------------------------------------------
  th.test("gpu — a model that fits VRAM offloads every layer", async () => {
    const plan = planGpuOffload({
      modelSizeBytes: 8 * GiB,
      blockCount: 32,
      gpu: { vendor: "nvidia", vramTotalBytes: 24 * GiB, vramFreeBytes: 23 * GiB, isUnifiedMemory: false },
    });
    expect(plan.fitsInVram).toBe(true);
    expect(plan.gpuLayers).toBe(33); // 32 layers + output
  });

  th.test("gpu — a model larger than VRAM offloads a partial, computed layer count", async () => {
    // ~40 GiB model, 80 layers, 24 GiB card: expect a partial split, strictly between 0 and 80.
    const plan = planGpuOffload({
      modelSizeBytes: 40 * GiB,
      blockCount: 80,
      gpu: { vendor: "nvidia", vramTotalBytes: 24 * GiB, vramFreeBytes: 24 * GiB, isUnifiedMemory: false },
    });
    expect(plan.fitsInVram).toBe(false);
    expect(plan.gpuLayers !== undefined && plan.gpuLayers > 0).toBe(true);
    expect(plan.gpuLayers! < 80).toBe(true);
    expect(plan.offloadedLayers).toBe(plan.gpuLayers ?? null);
  });

  th.test("gpu — unified memory and unknown VRAM defer to the runtime default", async () => {
    const apple = planGpuOffload({
      modelSizeBytes: 100 * GiB,
      blockCount: 80,
      gpu: { vendor: "apple", vramTotalBytes: 0, vramFreeBytes: null, isUnifiedMemory: true },
    });
    expect(apple.gpuLayers).toBe(undefined);
    expect(apple.fitsInVram).toBe(true);

    const cpu = planGpuOffload({
      modelSizeBytes: 8 * GiB,
      blockCount: 32,
      gpu: { vendor: "cpu", vramTotalBytes: 0, vramFreeBytes: null, isUnifiedMemory: false },
    });
    expect(cpu.gpuLayers).toBe(undefined);
  });

  th.test("gpu — an oversized model with no layer count defers; a tiny-VRAM card goes CPU", async () => {
    const unknownLayers = planGpuOffload({
      modelSizeBytes: 40 * GiB,
      blockCount: null,
      gpu: { vendor: "nvidia", vramTotalBytes: 8 * GiB, vramFreeBytes: 8 * GiB, isUnifiedMemory: false },
    });
    expect(unknownLayers.gpuLayers).toBe(undefined); // can't split without layer count

    const belowReserve = planGpuOffload({
      modelSizeBytes: 40 * GiB,
      blockCount: 80,
      gpu: { vendor: "nvidia", vramTotalBytes: 1 * GiB, vramFreeBytes: 1 * GiB, isUnifiedMemory: false },
    });
    expect(belowReserve.gpuLayers).toBe(0); // below the reserve headroom -> CPU
  });

  // ---- AMD: Vulkan backend + the same VRAM-aware offload -----------------------
  th.test("amd — amdgpu sysfs VRAM counters parse into total/free", async () => {
    const p = parseAmdVramBytes(String(16 * GiB), String(2 * GiB))!;
    expect(p.vramTotalBytes).toBe(16 * GiB);
    expect(p.vramFreeBytes).toBe(14 * GiB);
    expect(parseAmdVramBytes(String(8 * GiB))!.vramFreeBytes).toBe(null); // no "used" counter
    expect(parseAmdVramBytes("", "x")).toBe(null);
    expect(parseAmdVramBytes("0")).toBe(null);
  });

  th.test("amd — detectGpu reports an AMD card via the injected probe", async () => {
    resetGpuDetectionCache();
    const g = await detectGpu({
      platform: "linux",
      arch: "x64",
      force: true,
      runNvidiaSmi: async () => {
        throw new Error("no nvidia");
      },
      detectAmd: async () => ({ name: "AMD Radeon RX 7900 XTX", vramTotalBytes: 24 * GiB, vramFreeBytes: 23 * GiB }),
    });
    expect(g.vendor).toBe("amd");
    expect(g.vramTotalBytes).toBe(24 * GiB);
    expect(g.isUnifiedMemory).toBe(false);
    resetGpuDetectionCache();
  });

  th.test("amd — offload planning is vendor-neutral: full fit and partial split", async () => {
    const fits = planGpuOffload({
      modelSizeBytes: 8 * GiB,
      blockCount: 32,
      gpu: { vendor: "amd", vramTotalBytes: 24 * GiB, vramFreeBytes: 23 * GiB, isUnifiedMemory: false },
    });
    expect(fits.fitsInVram).toBe(true);
    expect(fits.gpuLayers).toBe(33);

    const partial = planGpuOffload({
      modelSizeBytes: 20 * GiB,
      blockCount: 40,
      gpu: { vendor: "amd", vramTotalBytes: 8 * GiB, vramFreeBytes: 8 * GiB, isUnifiedMemory: false },
    });
    expect(partial.fitsInVram).toBe(false);
    expect(partial.gpuLayers !== undefined && partial.gpuLayers > 0 && partial.gpuLayers < 40).toBe(true);
  });

  th.test("amd — selects the Vulkan build ahead of the CPU build (Linux) and on Windows", async () => {
    const linux: GithubReleaseAssetLike[] = [
      { name: "llama-b6123-bin-ubuntu-x64.zip", browser_download_url: "cpu" },
      { name: "llama-b6123-bin-ubuntu-vulkan-x64.zip", browser_download_url: "vk" },
    ];
    // Without a hint the Linux default would pick the CPU build first...
    expect(selectLlamaCppReleaseAsset(linux, "linux", "x64")!.name).toBe("llama-b6123-bin-ubuntu-x64.zip");
    // ...but an AMD hint must prefer Vulkan.
    expect(selectLlamaCppReleaseAsset(linux, "linux", "x64", { vendor: "amd" })!.name).toBe(
      "llama-b6123-bin-ubuntu-vulkan-x64.zip",
    );

    const win: GithubReleaseAssetLike[] = [
      { name: "llama-b6123-bin-win-vulkan-x64.zip", browser_download_url: "vk" },
      { name: "llama-b6123-bin-win-cpu-x64.zip", browser_download_url: "cpu" },
    ];
    expect(selectLlamaCppReleaseAsset(win, "win32", "x64", { vendor: "amd" })!.name).toBe(
      "llama-b6123-bin-win-vulkan-x64.zip",
    );
  });

  // ---- Intel Arc: Vulkan backend, discrete-only, same offload ------------------
  th.test("intel — detectGpu reports a discrete Arc via the injected probe", async () => {
    resetGpuDetectionCache();
    const g = await detectGpu({
      platform: "linux",
      arch: "x64",
      force: true,
      runNvidiaSmi: async () => {
        throw new Error("no nvidia");
      },
      detectAmd: async () => null,
      detectIntel: async () => ({ name: "Intel Arc A770", vramTotalBytes: 16 * GiB, vramFreeBytes: 15 * GiB }),
    });
    expect(g.vendor).toBe("intel");
    expect(g.vramTotalBytes).toBe(16 * GiB);
    expect(g.isUnifiedMemory).toBe(false);
    resetGpuDetectionCache();
  });

  th.test("intel — an integrated iGPU (no probe) falls through to the CPU profile", async () => {
    resetGpuDetectionCache();
    const g = await detectGpu({
      platform: "linux",
      arch: "x64",
      force: true,
      runNvidiaSmi: async () => {
        throw new Error("no nvidia");
      },
      detectAmd: async () => null,
      detectIntel: async () => null, // iGPU: no dedicated VRAM -> not an offload target
    });
    expect(g.vendor).toBe("cpu");
    resetGpuDetectionCache();
  });

  th.test("intel — offload planning is vendor-neutral (partial split on a 16 GB Arc)", async () => {
    const partial = planGpuOffload({
      modelSizeBytes: 30 * GiB,
      blockCount: 60,
      gpu: { vendor: "intel", vramTotalBytes: 16 * GiB, vramFreeBytes: 16 * GiB, isUnifiedMemory: false },
    });
    expect(partial.fitsInVram).toBe(false);
    expect(partial.gpuLayers !== undefined && partial.gpuLayers > 0 && partial.gpuLayers < 60).toBe(true);
  });

  th.test("intel — selects Vulkan over CPU (never SYCL, which needs oneAPI)", async () => {
    const linux: GithubReleaseAssetLike[] = [
      { name: "llama-b6123-bin-ubuntu-x64.zip", browser_download_url: "cpu" },
      { name: "llama-b6123-bin-ubuntu-vulkan-x64.zip", browser_download_url: "vk" },
    ];
    expect(selectLlamaCppReleaseAsset(linux, "linux", "x64", { vendor: "intel" })!.name).toBe(
      "llama-b6123-bin-ubuntu-vulkan-x64.zip",
    );

    // A SYCL build present must NOT be chosen over Vulkan (it would fail without oneAPI).
    const win: GithubReleaseAssetLike[] = [
      { name: "llama-b6123-bin-win-sycl-x64.zip", browser_download_url: "sycl" },
      { name: "llama-b6123-bin-win-vulkan-x64.zip", browser_download_url: "vk" },
      { name: "llama-b6123-bin-win-cpu-x64.zip", browser_download_url: "cpu" },
    ];
    expect(selectLlamaCppReleaseAsset(win, "win32", "x64", { vendor: "intel" })!.name).toBe(
      "llama-b6123-bin-win-vulkan-x64.zip",
    );
  });

  // ---- CUDA-aware asset selection --------------------------------------------
  const winAssets = (): GithubReleaseAssetLike[] => [
    { name: "llama-b6123-bin-win-cuda-13.4-x64.zip", browser_download_url: "c13" },
    { name: "llama-b6123-bin-win-cuda-12.4-x64.zip", browser_download_url: "c12" },
    { name: "cudart-llama-bin-win-cuda-13.4-x64.zip", browser_download_url: "rt13" },
    { name: "cudart-llama-bin-win-cuda-12.4-x64.zip", browser_download_url: "rt12" },
    { name: "llama-b6123-bin-win-vulkan-x64.zip", browser_download_url: "vk" },
    { name: "llama-b6123-bin-win-cpu-x64.zip", browser_download_url: "cpu" },
  ];

  th.test("asset — NVIDIA Windows prefers the CUDA build matching the driver's series", async () => {
    const newDriver = selectLlamaCppReleaseAsset(winAssets(), "win32", "x64", { vendor: "nvidia", driverVersion: "580.88" });
    expect(newDriver!.name).toBe("llama-b6123-bin-win-cuda-13.4-x64.zip");

    const oldDriver = selectLlamaCppReleaseAsset(winAssets(), "win32", "x64", { vendor: "nvidia", driverVersion: "551.86" });
    expect(oldDriver!.name).toBe("llama-b6123-bin-win-cuda-12.4-x64.zip");
  });

  th.test("asset — a new driver with only a CUDA 12 build falls back to it, then Vulkan", async () => {
    const only12 = winAssets().filter((a) => !/cuda-13/.test(a.name));
    const pick = selectLlamaCppReleaseAsset(only12, "win32", "x64", { vendor: "nvidia", driverVersion: "580.88" });
    expect(pick!.name).toBe("llama-b6123-bin-win-cuda-12.4-x64.zip");

    const noCuda = winAssets().filter((a) => !/cuda/.test(a.name));
    const vk = selectLlamaCppReleaseAsset(noCuda, "win32", "x64", { vendor: "nvidia", driverVersion: "580.88" });
    expect(vk!.name).toBe("llama-b6123-bin-win-vulkan-x64.zip");
  });

  th.test("asset — without an NVIDIA hint, selection is unchanged (Vulkan on Windows)", async () => {
    const pick = selectLlamaCppReleaseAsset(winAssets(), "win32", "x64");
    expect(pick!.name).toBe("llama-b6123-bin-win-vulkan-x64.zip"); // CUDA never auto-selected without a GPU hint
  });

  th.test("asset — the cudart companion is matched to the chosen CUDA build, else null", async () => {
    expect(findCudartCompanionAsset("llama-b6123-bin-win-cuda-12.4-x64.zip", winAssets())!.name).toBe(
      "cudart-llama-bin-win-cuda-12.4-x64.zip",
    );
    expect(findCudartCompanionAsset("llama-b6123-bin-win-cuda-13.4-x64.zip", winAssets())!.name).toBe(
      "cudart-llama-bin-win-cuda-13.4-x64.zip",
    );
    expect(findCudartCompanionAsset("llama-b6123-bin-win-vulkan-x64.zip", winAssets())).toBe(null);
  });

  th.test("asset — findLlamaCppReleaseAsset returns the CUDA build and its cudart companion", async () => {
    const rel = { tag_name: "b6123", assets: winAssets() };
    const fetchImpl = (async () => ({ ok: true, status: 200, json: async () => rel })) as unknown as typeof fetch;

    const nvidia = await findLlamaCppReleaseAsset({
      platform: "win32",
      arch: "x64",
      releaseApiUrl: "https://example.test/releases",
      fetchImpl,
      gpu: { vendor: "nvidia", driverVersion: "551.86" },
    });
    expect(nvidia!.asset.name).toBe("llama-b6123-bin-win-cuda-12.4-x64.zip");
    expect(nvidia!.cudartAsset!.name).toBe("cudart-llama-bin-win-cuda-12.4-x64.zip");

    const plain = await findLlamaCppReleaseAsset({
      platform: "win32",
      arch: "x64",
      releaseApiUrl: "https://example.test/releases",
      fetchImpl,
    });
    expect(plain!.asset.name).toBe("llama-b6123-bin-win-vulkan-x64.zip");
    expect(plain!.cudartAsset).toBe(null); // no cudart for a non-CUDA build
  });
}
