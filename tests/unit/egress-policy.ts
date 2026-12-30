import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertEgressAllowed,
  clearEgressGrantStoreCache,
  EgressGrantStore,
  EgressPolicyError,
  egressPolicyOutput,
  evaluateEgress,
} from "../../src/agent/egress-policy.ts";
import { handleEgressGrantRoutes } from "../../src/ui/routes/egress-grants.ts";
import { fetchUrlTool } from "../../src/agent/tools/web.ts";
import type { ToolContext, ToolOutput } from "../../src/agent/types.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

function ctx(egressPolicy?: ToolContext["egressPolicy"]): ToolContext {
  return {
    workspaceDir: "/tmp/lc4",
    sessionId: "sess-egress",
    depth: 0,
    egressPolicy,
  };
}

export function register(th: TestHarness): void {
  th.test("egress policy matches exact domains and parent-domain suffixes", () => {
    const policy = {
      mode: "allowlist" as const,
      allowedDomains: ["example.com", ".internal.test"],
    };

    if (!evaluateEgress("https://example.com/path", policy).allowed) throw new Error("exact domain should be allowed");
    if (!evaluateEgress("https://api.example.com/v1", policy).allowed) throw new Error("subdomain should be allowed");
    if (!evaluateEgress("https://host.internal.test", policy).allowed) throw new Error("parent suffix should be allowed");
    if (evaluateEgress("https://evil-example.com/", policy).allowed) throw new Error("lookalike domain must be denied");
  });

  th.test("egress policy supports endpoint ports and denies local addresses by default", () => {
    const policy = {
      mode: "allowlist" as const,
      allowedEndpoints: ["api.example.com:8443"],
    };

    if (!evaluateEgress("https://api.example.com:8443/health", policy).allowed) {
      throw new Error("explicit host:port endpoint should be allowed");
    }
    if (evaluateEgress("https://api.example.com/", policy).allowed) throw new Error("wrong port must be denied");
    if (evaluateEgress("http://127.0.0.1:3000/", { mode: "allowlist" }).allowed) {
      throw new Error("loopback must be denied unless explicitly enabled");
    }
    if (!evaluateEgress("http://127.0.0.1:3000/", { mode: "allowlist", allowLocal: true }).allowed) {
      throw new Error("loopback should be allowed after explicit opt-in");
    }
  });

  th.test("egress policy fails closed for deny-all, invalid URLs, and non-HTTP schemes", () => {
    if (evaluateEgress("https://example.com", { mode: "deny-all" }).allowed) throw new Error("deny-all must block HTTPS");
    if (evaluateEgress("file:///etc/passwd", { mode: "allowlist" }).allowed) throw new Error("file scheme must be blocked");
    if (!evaluateEgress("file:///etc/passwd", { mode: "allowlist", allowNonHttpSchemes: true }).allowed) {
      throw new Error("explicit non-HTTP opt-in should allow file URLs");
    }
    try {
      assertEgressAllowed("not a url", { mode: "deny-all" });
      throw new Error("invalid URL should throw");
    } catch (error) {
      if (!(error instanceof EgressPolicyError) || error.code !== "EGRESS_INVALID_URL") throw error;
    }
  });

  th.test("session egress grants merge into allow/deny policies and match tool arguments", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-egress-grants-"));
    try {
      const store = new EgressGrantStore(dir);
      const allow = store.issue({
        sessionId: "sess-grant",
        domains: ["api.example.com"],
        endpoints: ["10.0.0.20:8443"],
        allowLocal: false,
      });
      const deny = store.issue({
        sessionId: "sess-grant",
        kind: "deny",
        domains: ["blocked.example.com"],
      });

      const policy = store.policyFor("sess-grant");
      if (!policy || policy.mode !== "allowlist") throw new Error("expected allowlist grant policy");
      if (!evaluateEgress("https://api.example.com/v1", policy).allowed) throw new Error("allowed domain missing");
      if (!evaluateEgress("https://10.0.0.20:8443/health", policy).allowed) throw new Error("allowed endpoint missing");
      if (evaluateEgress("https://blocked.example.com/", policy).allowed) throw new Error("deny grant did not take precedence");
      if (evaluateEgress("https://other.example.com/", policy).allowed) throw new Error("unlisted domain was allowed");

      const ids = store.grantIdsForCall("sess-grant", {
        url: "https://api.example.com/v1?x=1",
        nested: { source: "https://blocked.example.com/a" },
      });
      if (!ids.includes(allow.id) || ids.includes(deny.id)) {
        throw new Error(`wrong matching grant ids: ${ids.join(",")}`);
      }

      store.revoke(allow.id);
      const afterRevoke = store.policyFor("sess-grant");
      if (!afterRevoke?.deniedDomains?.includes("blocked.example.com")) throw new Error("deny grant lost after revoke");
      if (evaluateEgress("https://api.example.com/v1", afterRevoke).allowed) throw new Error("revoked allow grant still permitted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("host-scoped local grants do not broaden local-address access", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-scoped-egress-"));
    const store = new EgressGrantStore(dir);
    const grant = store.issue({
      sessionId: "scoped-local",
      domains: ["localhost"],
      allowLocal: true,
    });
    let schemeGrantId: string | undefined;
    try {
      const policy = store.policyFor("scoped-local")!;
      if (evaluateEgress("http://localhost:8080/", policy).allowed !== true) {
        throw new Error("explicit localhost grant should match");
      }
      if (evaluateEgress("http://10.0.0.20/", policy).allowed) {
        throw new Error("a localhost-scoped grant must not permit all RFC1918 addresses");
      }

      const fileUrl = "file:///etc/passwd";
      const schemeGrant = store.issue({
        sessionId: "scoped-scheme",
        domains: ["example.com"],
        allowNonHttpSchemes: true,
      });
      schemeGrantId = schemeGrant.id;
      const schemePolicy = store.policyFor("scoped-scheme")!;
      if (evaluateEgress(fileUrl, schemePolicy).allowed) {
        throw new Error("a host-scoped grant must not permit unrelated non-HTTP schemes");
      }
      if (!schemeGrant.id) throw new Error("grant id missing");
    } finally {
      store.revoke(grant.id);
      try {
        if (schemeGrantId) store.revoke(schemeGrantId);
      } catch {}
      clearEgressGrantStoreCache();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("egress grant HTTP API validates, lists, and revokes session grants", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-egress-http-"));
    try {
      const store = new EgressGrantStore(dir);
      const call = async (method: "GET" | "POST", route: string, body?: unknown) => {
        const req = { method } as unknown as import("node:http").IncomingMessage;
        const res = { statusCode: 0, body: undefined } as unknown as import("node:http").ServerResponse;
        const handled = await handleEgressGrantRoutes(
          req,
          res,
          new URL(`http://127.0.0.1${route}`),
          {
            workspaceDir: dir,
            grantStore: store,
            sendJson: (response: any, status: number, payload: unknown) => {
              response.statusCode = status;
              response.body = payload;
            },
            readJsonBody: (async () => body) as never,
          },
        );
        if (!handled) throw new Error(`route not handled: ${route}`);
        return { status: (res as any).statusCode, body: (res as any).body };
      };

      const invalid = await call("POST", "/api/egress-grants/issue", {
        sessionId: "http-session",
        domains: [],
      });
      if (invalid.status !== 400 || invalid.body.code !== "EGRESS_GRANT_INVALID") {
        throw new Error(`invalid egress request was accepted: ${JSON.stringify(invalid)}`);
      }

      const issued = await call("POST", "/api/egress-grants/issue", {
        sessionId: "http-session",
        domains: ["api.example.com"],
        endpoints: ["10.0.0.20:8443"],
        ports: [443],
        allowLocal: false,
      });
      if (issued.status !== 201 || !issued.body.grant?.id) {
        throw new Error(`egress issue failed: ${JSON.stringify(issued)}`);
      }

      const listed = await call(
        "GET",
        "/api/egress-grants?sessionId=http-session&active=true",
      );
      if (listed.status !== 200 || listed.body.count !== 1) {
        throw new Error(`egress list failed: ${JSON.stringify(listed)}`);
      }

      const revoked = await call("POST", "/api/egress-grants/revoke", {
        grantId: issued.body.grant.id,
      });
      if (revoked.status !== 200 || revoked.body.grant.revokedAt == null) {
        throw new Error(`egress revoke failed: ${JSON.stringify(revoked)}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("fetch_url returns structured egress denial without network access", async () => {
    let result: ToolOutput;
    try {
      const raw = await fetchUrlTool.execute(
        { url: "https://blocked.example.test/" },
        ctx({ mode: "allowlist", allowedDomains: ["allowed.example.test"] }),
      );
      result = typeof raw === "string" ? { content: raw, isError: true } : raw;
    } catch (error) {
      result = egressPolicyOutput(error) ?? {
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      };
    }

    if (!result.isError || result.metadata?.code !== "EGRESS_DENIED") {
      throw new Error(`expected structured egress denial, got ${JSON.stringify(result)}`);
    }
  });
}
