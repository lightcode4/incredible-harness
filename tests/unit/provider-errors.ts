import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  ProviderApiError,
  describeApiError,
  isServerToolRejection,
  shouldTryNextFallback,
} from "../../src/agent/provider-errors.ts";

export function register(th: TestHarness): void {
  th.test("Provider errors — a server tool on the wrong API is explained, not dumped", async () => {
    // Verbatim shape of the OpenRouter 400 that killed a cloud fallback:
    // `@preset/free-models` carries the server-side tool `openrouter:shell`,
    // which chat-completions cannot express.
    const body = JSON.stringify({
      error: {
        message:
          "Tool 'openrouter:shell' is not available for the 'chat-completions' API. It is only supported for: responses, anthropic-messages.",
        code: 400,
        metadata: { provider_name: null },
      },
    });

    const detail = describeApiError(400, body);
    expect(detail.tool).toBe("openrouter:shell");
    expect(detail.summary).toContain("openrouter:shell");
    expect(detail.summary).toContain("server-side tool");
    expect(detail.summary).toContain("chat-completions");
    // The user needs an action, not just a diagnosis.
    expect(detail.hint || "").toContain("preset");
    expect(detail.raw).toBe(body);
    // Raw JSON must not survive into the sentence shown in the transcript.
    expect(detail.summary.includes("{")).toBe(false);

    expect(isServerToolRejection(400, body)).toBe(true);
    expect(isServerToolRejection(500, body)).toBe(false);

    const err = new ProviderApiError(400, body, "OpenAI API");
    expect(err.name).toBe("ProviderApiError");
    expect(err.status).toBe(400);
    expect(err.detail.tool).toBe("openrouter:shell");
    expect(err.message.startsWith("OpenAI API error (400):")).toBe(true);
    expect(err.message).toContain("openrouter:shell");
  });

  th.test("Provider errors — the usual failures each get one usable sentence", async () => {
    const ctx = describeApiError(
      400,
      JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens. However, you requested 12000 tokens." } }),
    );
    expect(ctx.summary).toContain("context window");
    expect(ctx.summary.includes("requested 12000")).toBe(false);

    const auth = describeApiError(401, JSON.stringify({ error: "Incorrect API key provided" }));
    expect(auth.summary).toContain("401");

    const rate = describeApiError(429, JSON.stringify({ error: { message: "Rate limit reached" } }));
    expect(rate.summary).toContain("rate limiting");

    const billing = describeApiError(402, JSON.stringify({ error: { message: "Insufficient credits" } }));
    expect(billing.summary).toContain("out of credit");

    const model = describeApiError(404, JSON.stringify({ error: { message: "The model `x/y` does not exist" } }));
    expect(model.summary).toContain("model id");

    const down = describeApiError(503, "<html>bad gateway</html>");
    expect(down.summary).toContain("503");
  });

  th.test("Provider errors — plain-text and empty bodies still say something", async () => {
    const plain = describeApiError(400, "upstream request timeout");
    expect(plain.summary).toBe("upstream request timeout");

    const empty = describeApiError(418, "");
    expect(empty.summary).toContain("418");

    // A very long provider sentence is shortened rather than flooding the note.
    const long = describeApiError(400, "x".repeat(900));
    expect(long.summary.length <= 240).toBe(true);
    expect(long.summary.endsWith("…")).toBe(true);
  });

  th.test("Fallback chain — retries a wrong target, not a broken network", async () => {
    const serverTool = JSON.stringify({
      error: { message: "Tool 'openrouter:shell' is not available for the 'chat-completions' API." },
    });
    // Configuration problems: the next cloud provider may well answer.
    expect(shouldTryNextFallback(400, serverTool)).toBe(true);
    expect(shouldTryNextFallback(404, JSON.stringify({ error: { message: "The model `x` does not exist" } }))).toBe(true);
    expect(shouldTryNextFallback(401, JSON.stringify({ error: "Incorrect API key" }))).toBe(true);
    expect(shouldTryNextFallback(402, JSON.stringify({ error: { message: "Insufficient credits" } }))).toBe(true);
    expect(shouldTryNextFallback(429, JSON.stringify({ error: { message: "Rate limit reached" } }))).toBe(true);

    // Transport problems: walking the chain would just fail several times slower.
    expect(shouldTryNextFallback(500, "internal error")).toBe(false);
    expect(shouldTryNextFallback(503, "bad gateway")).toBe(false);
    expect(shouldTryNextFallback(400, JSON.stringify({ error: { message: "malformed request body" } }))).toBe(false);
  });
}
