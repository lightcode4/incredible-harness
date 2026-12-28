import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  costFromCapabilities,
  deepSeekPeakActive,
  resolveCapabilities,
} from "../../src/agent/providers/capabilities.ts";
import { API_PROVIDER_PRESETS } from "../../src/agent/providers/registry.ts";
import { OpenAIProvider, isKnownTextOnlyModel } from "../../src/agent/providers/openai.ts";

/**
 * DeepSeek V4 (2026) — the numbers here come from the vendor's own price sheet,
 * so a silent drift in the manifest shows up as a failing test rather than as a
 * wrong cost reading in the UI.
 */
export function register(th: TestHarness): void {
  th.test("DeepSeek V4 — Pro and Flash carry 1M context and a 384k output cap", async () => {
    const pro = resolveCapabilities("deepseek", "deepseek-v4-pro");
    expect(pro.id).toBe("deepseek-v4-pro");
    expect(pro.contextWindowTokens).toBe(1_000_000);
    expect(pro.maxOutputTokens).toBe(384_000);
    // V4-Pro is text-only; the vision bridge must still engage for it.
    expect(pro.vision).toBe(false);
    expect(pro.pricing.input).toBe(1.32);
    expect(pro.pricing.output).toBe(3.96);
    expect(pro.offPeakPricing?.input).toBe(0.66);

    const flash = resolveCapabilities("deepseek", "deepseek-flash");
    expect(flash.id).toBe("deepseek-flash");
    expect(flash.vision).toBe(true);
    expect(flash.contextWindowTokens).toBe(1_000_000);
    expect(flash.pricing.input).toBe(0.3);
    expect(flash.offPeakPricing?.output).toBe(0.6);
  });

  th.test("DeepSeek V4 — retired model names still resolve, at Flash rates", async () => {
    // These three are what older configs and other providers' model lists use.
    for (const name of ["deepseek-chat", "deepseek-reasoner", "deepseek-r1"]) {
      const caps = resolveCapabilities("deepseek", name);
      expect(caps.id).toBe("deepseek-legacy");
      expect(caps.contextWindowTokens).toBe(1_000_000);
      // The legacy names are text-only aliases: R1 never took images.
      expect(caps.vision).toBe(false);
      expect(caps.pricing.input).toBe(0.3);
    }
    // A retired vision-preview name forwards to Flash, which does see images.
    expect(resolveCapabilities("deepseek", "deepseek-v4-flash-vision-exp").id).toBe("deepseek-flash");
    // An unknown `deepseek-something` still lands on the family row, not the default tier.
    expect(resolveCapabilities("deepseek", "deepseek-v9-experimental").id).toBe("deepseek");
  });

  th.test("DeepSeek V4 — peak windows are 01–04 and 06–10 UTC on weekdays", async () => {
    // 2026-12-14 is a Monday.
    const at = (iso: string) => new Date(iso);
    expect(deepSeekPeakActive(at("2026-12-14T01:00:00Z"))).toBe(true);
    expect(deepSeekPeakActive(at("2026-12-14T03:59:00Z"))).toBe(true);
    expect(deepSeekPeakActive(at("2026-12-14T04:00:00Z"))).toBe(false);
    expect(deepSeekPeakActive(at("2026-12-14T06:00:00Z"))).toBe(true);
    expect(deepSeekPeakActive(at("2026-12-14T09:59:00Z"))).toBe(true);
    expect(deepSeekPeakActive(at("2026-12-14T10:00:00Z"))).toBe(false);
    expect(deepSeekPeakActive(at("2026-12-14T00:30:00Z"))).toBe(false);
    // Weekends are off-peak in full.
    expect(deepSeekPeakActive(at("2026-12-19T02:00:00Z"))).toBe(false);
    expect(deepSeekPeakActive(at("2026-12-20T07:00:00Z"))).toBe(false);
  });

  th.test("DeepSeek V4 — thinking effort maps onto low/high/max, never medium", async () => {
    const originalFetch = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;

    try {
      const build = async (model: string, effort: "low" | "medium" | "high" | "extra" | "max") => {
        const p = new OpenAIProvider({ name: "deepseek", apiKey: "sk-test", defaultModel: model });
        await p.complete({
          systemPrompt: "s",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          effort,
        });
        return sent[sent.length - 1]!.reasoning_effort;
      };

      // `medium` has no DeepSeek equivalent and must not fall through to a
      // provider-side rejection — it rounds up to high.
      expect(await build("deepseek-flash", "low")).toBe("low");
      expect(await build("deepseek-flash", "medium")).toBe("high");
      expect(await build("deepseek-flash", "high")).toBe("high");
      expect(await build("deepseek-v4-pro", "max")).toBe("max");
      expect(await build("deepseek-v4-pro", "extra")).toBe("max");
      // Other providers keep their own mapping: gpt-5 tops out at high.
      expect(await build("gpt-5", "max")).toBe("high");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  th.test("DeepSeek V4 — the ledger charges the off-peak rate outside peak hours", async () => {
    const caps = resolveCapabilities("deepseek", "deepseek-flash");
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 };
    // 1M in + 1M out at peak = 0.3 + 1.2.
    expect(costFromCapabilities(caps, usage, { now: new Date("2026-12-14T02:00:00Z") })).toBe(1.5);
    // The same call at 12:00 UTC costs exactly half.
    expect(costFromCapabilities(caps, usage, { now: new Date("2026-12-14T12:00:00Z") })).toBe(0.75);
    // Cache reads are priced from the same window, not the peak table.
    const cached = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000, cacheReadTokens: 1_000_000 };
    expect(costFromCapabilities(caps, cached, { now: new Date("2026-12-14T12:00:00Z") })).toBe(0.003);
  });

  th.test("DeepSeek V4 — Flash keeps its images, Pro and the legacy aliases stay text-only", async () => {
    // Regression: the `deepseek` family rule used to strip images from every
    // DeepSeek model, including the multimodal ones.
    expect(isKnownTextOnlyModel("deepseek-flash")).toBe(false);
    expect(isKnownTextOnlyModel("deepseek-v4-flash")).toBe(false);
    expect(isKnownTextOnlyModel("deepseek-v4-pro")).toBe(true);
    expect(isKnownTextOnlyModel("deepseek-reasoner")).toBe(true);
    expect(isKnownTextOnlyModel("deepseek-r1")).toBe(true);
  });

  th.test("DeepSeek V4 — the provider offers V4 names first", async () => {
    const ds = API_PROVIDER_PRESETS.find((p) => p.id === "deepseek");
    expect(ds?.defaultBaseUrl).toBe("https://api.deepseek.com/v1");
    expect(ds?.suggestedModels[0]).toBe("deepseek-v4-pro");
    expect(ds?.suggestedModels).toContain("deepseek-flash");
    expect(ds?.aliases).toContain("v4");
  });
}
