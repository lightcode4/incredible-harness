import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildComfyGraph, clampDimension } from "../../src/ui/media-generate.ts";

/**
 * The ComfyUI graph builder turns an /api/media/generate request into a node
 * graph. These lock in dimension sanitizing (no negative / zero / oversized /
 * non-multiple-of-8 values reaching EmptyLatentImage) and the LoRA chain.
 */
export function register(th: TestHarness): void {
  th.test("media: clampDimension rejects bad values and snaps to a multiple of 8", () => {
    expect(clampDimension(-100, 512)).toBe(512); // negative -> fallback
    expect(clampDimension(0, 512)).toBe(512); // zero -> fallback
    expect(clampDimension(NaN, 768)).toBe(768); // NaN -> fallback
    expect(clampDimension("abc", 512)).toBe(512); // non-numeric -> fallback
    expect(clampDimension(99999, 512)).toBe(2048); // oversized -> max
    expect(clampDimension(40, 512)).toBe(64); // below min -> min
    expect(clampDimension(513, 512)).toBe(512); // snaps to nearest /8
    expect(clampDimension(1020, 512)).toBe(1024); // snaps up to /8
    expect(clampDimension(1024, 512) % 8).toBe(0);
  });

  th.test("media: EmptyLatentImage always gets a valid, /8 resolution", () => {
    const graph = buildComfyGraph(
      { prompt: "a cat", width: -5, height: 99999 },
      "sd_xl_base.safetensors",
      [],
    );
    const latent = graph.latent!.inputs as { width: number; height: number };
    // width fell back to the XL default (1024); height clamped from 99999 to 2048.
    expect(latent.width).toBe(1024);
    expect(latent.height).toBe(2048);
    expect(latent.width % 8).toBe(0);
    expect(latent.height % 8).toBe(0);
  });

  th.test("media: steps stay clamped to 1..50 and the LoRA chain is wired", () => {
    const graph = buildComfyGraph(
      { prompt: "p", steps: 999 },
      "dreamshaper.safetensors",
      [
        { comfyName: "a.safetensors", strength: 0.8 },
        { comfyName: "b.safetensors", strength: 0.5 },
      ],
    );
    const sampler = graph.sampler!.inputs as { steps: number; model: [string, number] };
    expect(sampler.steps).toBe(50);
    // The sampler's model input should come from the last LoRA loader in the chain.
    expect(sampler.model[0]).toBe("lora2");
    expect(graph.lora1!.class_type).toBe("LoraLoader");
    expect(graph.lora2!.class_type).toBe("LoraLoader");
    // Non-XL checkpoint defaults to 512 when no size is given.
    const latent = graph.latent!.inputs as { width: number; height: number };
    expect(latent.width).toBe(512);
    expect(latent.height).toBe(512);
  });
}
