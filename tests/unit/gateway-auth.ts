import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { startAgentGateway } from "../../src/agent/gateway.ts";
import type { LLMProvider, ProviderResponse } from "../../src/agent/types.ts";

/**
 * Tests for the OpenAI-compatible agent gateway's bearer-token auth gate.
 *
 * The gateway can be bound to a non-localhost host (LAN / tunnel), so the key
 * check must not leak the key through response timing and must treat the key
 * length as part of the secret. These lock in the constant-time comparison and
 * the reject/accept behavior. The `GET /v1/models` path is used because it
 * exercises the auth gate without invoking the provider.
 */

// Minimal provider: the /v1/models route never calls complete(), but the type
// requires it, so a throwing stub documents that it must not be reached here.
const stubProvider: LLMProvider = {
  name: "stub",
  defaultModel: "stub-model",
  complete(): Promise<ProviderResponse> {
    throw new Error("provider.complete must not be called by /v1/models");
  },
};

export function register(th: TestHarness): void {
  th.test("gateway: /v1/models rejects a missing bearer token with 401", async () => {
    const gw = await startAgentGateway({
      workspaceDir: process.cwd(),
      provider: stubProvider,
      host: "127.0.0.1",
      port: 0,
      apiKey: "s3cret-key",
    });
    try {
      const res = await fetch(`${gw.url}/v1/models`);
      expect(res.status).toBe(401);
    } finally {
      await gw.close();
    }
  });

  th.test("gateway: /v1/models rejects a wrong bearer token with 401", async () => {
    const gw = await startAgentGateway({
      workspaceDir: process.cwd(),
      provider: stubProvider,
      host: "127.0.0.1",
      port: 0,
      apiKey: "s3cret-key",
    });
    try {
      const res = await fetch(`${gw.url}/v1/models`, {
        headers: { authorization: "Bearer wrong-key" },
      });
      expect(res.status).toBe(401);
    } finally {
      await gw.close();
    }
  });

  th.test("gateway: a wrong-length key is rejected (length is part of the secret)", async () => {
    const gw = await startAgentGateway({
      workspaceDir: process.cwd(),
      provider: stubProvider,
      host: "127.0.0.1",
      port: 0,
      apiKey: "s3cret-key",
    });
    try {
      // A prefix of the real key must not pass — the length guard comes before
      // timingSafeEqual (which throws on unequal-length buffers).
      const res = await fetch(`${gw.url}/v1/models`, {
        headers: { authorization: "Bearer s3cret" },
      });
      expect(res.status).toBe(401);
    } finally {
      await gw.close();
    }
  });

  th.test("gateway: the correct bearer token is accepted with 200", async () => {
    const gw = await startAgentGateway({
      workspaceDir: process.cwd(),
      provider: stubProvider,
      host: "127.0.0.1",
      port: 0,
      apiKey: "s3cret-key",
    });
    try {
      const res = await fetch(`${gw.url}/v1/models`, {
        headers: { authorization: "Bearer s3cret-key" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: string; data: unknown[] };
      expect(body.object).toBe("list");
      expect(Array.isArray(body.data)).toBe(true);
    } finally {
      await gw.close();
    }
  });

  th.test("gateway: with no apiKey configured, /v1/models is open", async () => {
    const gw = await startAgentGateway({
      workspaceDir: process.cwd(),
      provider: stubProvider,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const res = await fetch(`${gw.url}/v1/models`);
      expect(res.status).toBe(200);
    } finally {
      await gw.close();
    }
  });
}
