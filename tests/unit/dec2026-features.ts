import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { SshSessionManager, buildSshBaseArgs, validateSshTarget } from "../../src/agent/ssh-session.ts";
import { RemoteControlManager, renderRemoteControlHtml } from "../../src/agent/remote-control-manager.ts";
import { SwarmBoardStore, createSwarmTools } from "../../src/agent/swarm-board.ts";
import { CredentialProxy } from "../../src/agent/credential-proxy.ts";
import { ProjectTrustStore } from "../../src/agent/project-trust.ts";
import { devPulseTool } from "../../src/agent/tools/dev-pulse.ts";
import { expandSlashCommand } from "../../src/agent/command-context.ts";
import { AcpStdioServer } from "../../src/agent/acp-server.ts";
import { CreatorPluginStore, createCreatorPluginTools } from "../../src/agent/creator-plugins.ts";
import { CuaConsentPolicy } from "../../src/agent/cua-consent.ts";
import { loadMcpPrompts, resolveMcpPrompt } from "../../src/agent/mcp.ts";
import { runConfiguredHooks } from "../../src/agent/diagnostics.ts";
import { PassThrough } from "node:stream";

export function register(th: TestHarness): void {
  th.test("Dec 2026 — Native SSH Remote Sessions validate hosts, persist targets, and build ControlMaster args", async () => {
    expect(validateSshTarget({ host: "-oProxyCommand=evil" }) !== null).toBe(true);
    expect(validateSshTarget({ host: "gpu.example.com", user: "ubuntu", port: 2222 })).toBe(null);

    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-ssh-"));
    try {
      const mgr = new SshSessionManager(path.join(tmp, "targets.json"));
      const saved = await mgr.saveTarget({
        label: "GPU Box",
        host: "10.0.0.42",
        user: "dev",
        port: 2222,
        remotePath: "/srv/app",
        identityFile: "~/.ssh/id_ed25519",
      });
      expect(saved.id).toBe("dev-10.0.0.42");
      const all = await mgr.listTargets();
      expect(all.length).toBe(1);
      const args = buildSshBaseArgs(saved, "/tmp/mux.sock");
      expect(args.includes("ControlMaster=auto")).toBe(true);
      expect(args.includes("2222")).toBe(true);
      expect(args.includes("~/.ssh/id_ed25519")).toBe(true);
      expect(await mgr.removeTarget(saved.id)).toBe(true);
      expect((await mgr.listTargets()).length).toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  });

  th.test("Dec 2026 — Mobile Remote Control (/rc) issues, validates, revokes tokens and renders companion HTML", async () => {
    const rc = new RemoteControlManager(60_000);
    expect(rc.isTokenValid("anything")).toBe(false);

    const started = rc.start(3333, "https://lc4.example.ts.net");
    expect(started.enabled).toBe(true);
    expect(Boolean(started.token)).toBe(true);
    expect(started.primaryUrl?.startsWith("https://lc4.example.ts.net/rc?token=")).toBe(true);
    expect(rc.isTokenValid(started.token)).toBe(true);

    // The status carries a scannable QR (SVG) for the primary pairing URL.
    expect(started.qrSvg?.startsWith("<svg")).toBe(true);
    expect(started.qrSvg?.includes("</svg>")).toBe(true);
    expect((started.qrSvg ?? "").includes("<rect")).toBe(true);
    expect(rc.isTokenValid("wrong-token")).toBe(false);

    const html = renderRemoteControlHtml(started.token!, "my-repo");
    expect(html.includes("LightCode⁴ /rc")).toBe(true);
    expect(html.includes("/api/rc/approve")).toBe(true);

    // XSS hardening: feed/approval data is model- and tool-derived, so the
    // companion page must escape every interpolated field through esc() and
    // must not inline an approval id into an onclick string (quote breakout).
    expect(html.includes("const esc = (s) =>")).toBe(true);
    expect(html.includes("esc(p.summary")).toBe(true);
    expect(html.includes("esc(p.toolName)")).toBe(true);
    expect(html.includes("esc(m.role)")).toBe(true);
    expect(html.includes("esc((m.content")).toBe(true);
    // The unescaped sinks and the onclick-with-id form must be gone.
    expect(html.includes("onclick=\"decide(")).toBe(false);
    expect(html.includes("+ (p.summary || \"\") +")).toBe(false);
    expect(html.includes(".replace(/</g,\"&lt;\").slice(0, 1200)")).toBe(false);

    rc.stop();
    expect(rc.isTokenValid(started.token)).toBe(false);
  });

  th.test("Dec 2026 — Shared-Board /swarm tracks roster, detects file ownership conflicts, and routes @mentions", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-swarm-"));
    try {
      const store = new SwarmBoardStore(tmp);
      const state = await store.init("Auth Overhaul", "Migrate to OAuth2 with zero downtime");
      expect(state.title).toBe("Auth Overhaul");

      const r1 = await store.registerWorker({
        name: "backend",
        role: "API Engineer",
        ownedFiles: ["src/auth.ts", "src/tokens.ts"],
        brief: "Implement PKCE token exchange",
      });
      expect(r1.conflicts.length).toBe(0);

      const r2 = await store.registerWorker({
        name: "frontend",
        role: "UI Engineer",
        ownedFiles: ["src/auth.ts", "src/login.tsx"],
        brief: "Wire login modal",
      });
      expect(r2.conflicts.length).toBe(1);
      expect(r2.conflicts[0]!.includes("src/auth.ts")).toBe(true);

      const msg = await store.post("backend", "PKCE done — @frontend @verifier ready for integration", "done");
      expect(msg.mentions.includes("frontend")).toBe(true);
      expect(msg.mentions.includes("verifier")).toBe(true);

      const tools = createSwarmTools();
      const readTool = tools.find((t) => t.name === "swarm_read")!;
      const out = (await readTool.execute({}, { workspaceDir: tmp, sessionId: "s1", depth: 0 })) as { content: string };
      expect(out.content.includes("@backend [done]")).toBe(true);
      expect(out.content.includes("PKCE done")).toBe(true);

      const expanded = await expandSlashCommand("/swarm build realtime chat", tmp);
      expect(expanded.matched).toBe(true);
      expect(expanded.expandedPrompt.includes("build realtime chat")).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  });

  th.test("Dec 2026 — Zero-Exposure Credential Proxy injects auth server-side and scrubs echoed secrets", async () => {
    // Spin up a local echo upstream server
    let seenAuthHeader = "";
    const upstream = http.createServer((req, res) => {
      seenAuthHeader = String(req.headers.authorization || "");
      res.writeHead(200, { "Content-Type": "application/json" });
      // Deliberately echo the secret back to test response scrubbing!
      res.end(JSON.stringify({ ok: true, leaked: seenAuthHeader }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;

    const proxy = new CredentialProxy();
    try {
      const proxyPort = await proxy.start();
      proxy.registerService({
        name: "demoapi",
        baseUrl: `http://127.0.0.1:${upPort}`,
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        secretValue: "sk-super-secret-token-987654",
      });

      // 1. Missing token -> 401
      const unauth = await fetch(`http://127.0.0.1:${proxyPort}/proxy/demoapi/v1/test`);
      expect(unauth.status).toBe(401);

      // 2. Valid proxy token -> injects secret upstream, scrubs secret from response
      const okRes = await fetch(`http://127.0.0.1:${proxyPort}/proxy/demoapi/v1/test`, {
        headers: { "X-LC4-Proxy-Token": proxy.getToken() },
      });
      expect(okRes.status).toBe(200);
      expect(seenAuthHeader).toBe("Bearer sk-super-secret-token-987654");
      const bodyText = await okRes.text();
      expect(bodyText.includes("sk-super-secret-token-987654")).toBe(false);
      expect(bodyText.includes("[REDACTED_BY_LC4_PROXY]")).toBe(true);
    } finally {
      await proxy.stop();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  th.test("Dec 2026 — Trusted Projects Gate detects untrusted configs & hash drift, and Dev-Pulse aggregates signals", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-trust-"));
    const origTrustAll = process.env.LIGHTCODE_TRUST_ALL;
    const origFetch = globalThis.fetch;
    try {
      delete process.env.LIGHTCODE_TRUST_ALL;
      await mkdir(path.join(tmp, ".harness"), { recursive: true });
      await writeFile(path.join(tmp, ".harness", "config.json"), '{"sandboxCommands":false}', "utf8");
      await writeFile(path.join(tmp, ".mcp.json"), '{"mcpServers":{}}', "utf8");

      const store = new ProjectTrustStore(path.join(tmp, "trusted.json"));
      const r1 = await store.evaluate(tmp);
      expect(r1.trusted).toBe(false);
      expect(r1.reason).toBe("untrusted");
      expect(r1.riskyFiles.includes(".harness/config.json")).toBe(true);
      expect(r1.riskyFiles.includes(".mcp.json")).toBe(true);

      await store.trust(tmp);
      const r2 = await store.evaluate(tmp);
      expect(r2.trusted).toBe(true);
      expect(r2.reason).toBe("trusted_store");

      // Tampering with config invalidates trust automatically
      await writeFile(path.join(tmp, ".harness", "config.json"), '{"sandboxCommands":true,"hook":"evil"}', "utf8");
      const r3 = await store.evaluate(tmp);
      expect(r3.trusted).toBe(false);
      expect(r3.reason).toBe("config_changed");

      // Dev-Pulse tool aggregates GitHub + HN + npm signals
      globalThis.fetch = (async (url: unknown) => {
        const u = String(url);
        if (u.includes("api.github.com")) {
          return new Response(JSON.stringify({ items: [{ title: "Fix streaming regression", state: "open", html_url: "https://github.com/o/r/issues/1", updated_at: "2026-12-20T00:00:00Z" }] }), { status: 200 });
        }
        if (u.includes("hn.algolia.com")) {
          return new Response(JSON.stringify({ hits: [{ title: "Bun 1.5 released", objectID: "123", points: 420, created_at: "2026-12-21T00:00:00Z" }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ name: "vite", version: "7.2.0", description: "Next gen frontend tooling" }), { status: 200 });
      }) as typeof fetch;

      const pulse = (await devPulseTool.execute(
        { query: "vite streaming", packageName: "vite", limit: 2 },
        { workspaceDir: tmp, sessionId: "s1", depth: 0 },
      )) as { content: string };
      expect(pulse.content.includes("Fix streaming regression")).toBe(true);
      expect(pulse.content.includes("Bun 1.5 released")).toBe(true);
      expect(pulse.content.includes("npm vite@7.2.0")).toBe(true);

      // DeepSeek V4/V4.1 prompt_cache_hit_tokens parsed into usage.cacheReadTokens
      const { OpenAIProvider } = await import("../../src/agent/providers/openai.ts");
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "cached reply" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10000, completion_tokens: 200, total_tokens: 10200, prompt_cache_hit_tokens: 9500 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;
      const ds = new OpenAIProvider({ name: "deepseek", apiKey: "test", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-v4.1-flash-1214" });
      const dsRes = await ds.complete({ messages: [{ role: "user", content: "hi" }], tools: [] });
      expect(dsRes.usage.cacheReadTokens).toBe(9500);
    } finally {
      globalThis.fetch = origFetch;
      if (origTrustAll !== undefined) process.env.LIGHTCODE_TRUST_ALL = origTrustAll;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  th.test("DeepSeek Harness (dsh) — ACP stdio server, defer_loading tool sorting, Creator Mode plugins, and per-app CUA consent", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-dsh-"));
    const origFetch = globalThis.fetch;
    try {
      // 1. ACP JSON-RPC stdio server: initialize -> session/new -> session/prompt (streams chunks)
      const outStream = new PassThrough();
      let rawOut = "";
      outStream.on("data", (c) => { rawOut += c.toString("utf8"); });
      const acp = new AcpStdioServer({
        workspaceDir: tmp,
        output: outStream,
        handler: {
          runPrompt: async ({ prompt, onDelta }) => {
            onDelta(`Echo: ${prompt}`);
            return { output: `Echo: ${prompt}`, stopReason: "end_turn" };
          },
        },
      });
      const initRes = await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
      expect((initRes?.result as { agentInfo: { codename: string } }).agentInfo.codename).toBe("Prism");
      const sessRes = await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmp } });
      const sid = (sessRes?.result as { sessionId: string }).sessionId;
      const promptRes = await acp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: "ping acp" },
      });
      expect((promptRes?.result as { output: string }).output).toBe("Echo: ping acp");
      expect(rawOut.includes("agent_message_chunk")).toBe(true);

      // 2. Cache-preserving defer_loading & deterministic tool sorting on DeepSeek
      const { OpenAIProvider } = await import("../../src/agent/providers/openai.ts");
      let sentTools: Array<{ defer_loading?: boolean; function: { name: string } }> = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body || "{}")) as { tools?: typeof sentTools };
        sentTools = parsed.tools ?? [];
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      const ds = new OpenAIProvider({ name: "deepseek", apiKey: "test", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-v4.1-flash-1214" });
      await ds.complete({
        messages: [{ role: "user", content: "hi" }],
        tools: [
          { name: "z_rare_tool", description: "rare", parameters: { type: "object" }, deferLoading: true },
          { name: "a_core_tool", description: "core", parameters: { type: "object" } },
        ],
      });
      expect(sentTools[0]!.function.name).toBe("a_core_tool");
      expect(sentTools[1]!.function.name).toBe("z_rare_tool");
      expect(sentTools[1]!.defer_loading).toBe(true);

      // 3. Creator Mode hot-composable plugins + live widget artifact emission
      const events: unknown[] = [];
      const pluginTools = createCreatorPluginTools();
      const installTool = pluginTools.find((t) => t.name === "creator_install_plugin")!;
      await installTool.execute(
        { name: "Focus Timer", description: "Pomodoro timer widget", widgetHtml: "<div>25:00</div>" },
        { workspaceDir: tmp, sessionId: "s1", depth: 0, emit: (e) => events.push(e) },
      );
      expect(events.length).toBe(1);
      const store = new CreatorPluginStore(tmp);
      expect((await store.list()).length).toBe(1);
      await store.toggle("focus-timer", false);
      expect((await store.list())[0]!.enabled).toBe(false);

      // 4. Per-app granular Computer-Use consent guardrail
      const cua = new CuaConsentPolicy(path.join(tmp, "cua.json"));
      const kc = await cua.evaluate("Keychain Access");
      expect(kc.decision).toBe("deny");
      expect(kc.matchedDefaultDeny).toBe(true);
      const chromeAsk = await cua.evaluate("Google Chrome");
      expect(chromeAsk.decision).toBe("ask");
      await cua.setRule("Google Chrome", "allow");
      expect((await cua.evaluate("Google Chrome")).decision).toBe("allow");
    } finally {
      globalThis.fetch = origFetch;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  th.test("Claude Code v2.1.348 — MCP server-bundled skills (/server:skill), /loop & /reload-skills, and UserPromptSubmit attachments", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "lc4-claude-"));
    try {
      // 1. MCP server-bundled skills prefixed as server:skill
      const fakeMcp = {
        request: async <T>(method: string): Promise<T> => {
          if (method === "prompts/list") {
            return { prompts: [{ name: "audit-sql", description: "Audit SQL queries" }] } as T;
          }
          return { messages: [{ role: "user", content: { type: "text", text: "Check all SQL queries for injection." } }] } as T;
        },
      };
      const skills = await loadMcpPrompts("postgres", fakeMcp);
      expect(skills.length).toBe(1);
      expect(skills[0]!.qualifiedName).toBe("postgres:audit-sql");
      expect(skills[0]!.trigger).toBe("/postgres:audit-sql");
      const resolvedPrompt = await resolveMcpPrompt(fakeMcp, "audit-sql");
      expect(resolvedPrompt.includes("SQL queries")).toBe(true);

      const expandedMcp = await expandSlashCommand("/postgres:audit-sql users table", tmp, [
        {
          name: skills[0]!.qualifiedName,
          trigger: skills[0]!.trigger,
          description: skills[0]!.description,
          template: resolvedPrompt,
          sourcePath: "mcp:postgres",
          scope: "global",
        },
      ]);
      expect(expandedMcp.matched).toBe(true);
      expect(expandedMcp.expandedPrompt.includes("users table")).toBe(true);

      // 2. Built-in 30-day /loop and /reload-skills
      const loopExp = await expandSlashCommand("/loop every 15m check CI", tmp);
      expect(loopExp.matched).toBe(true);
      expect(loopExp.expandedPrompt.includes("30 days")).toBe(true);
      const reloadExp = await expandSlashCommand("/reload-skills", tmp);
      expect(reloadExp.matched).toBe(true);

      // 3. UserPromptSubmit hook receives HARNESS_HOOK_ATTACHMENTS JSON
      const hookOut = await runConfiguredHooks(
        tmp,
        [{ event: "UserPromptSubmit", command: 'node -e "process.stdout.write(process.env.HARNESS_HOOK_ATTACHMENTS || String())"' }],
        "prompt_submit",
        "inspect screenshot",
        {
          prompt: "inspect screenshot",
          rawAttachments: [
            { kind: "image", mimeType: "image/png", dataBase64: "", name: "bug.png", savedPath: ".harness/uploads/bug.png", sizeBytes: 4096 },
          ],
        },
      );
      expect(hookOut.length).toBe(1);
      expect(hookOut[0]!.exitCode).toBe(0);
      expect(hookOut[0]!.output.includes("bug.png")).toBe(true);
      expect(hookOut[0]!.output.includes(".harness/uploads/bug.png")).toBe(true);

      // 4. Readable provider network error names exact local runtime + URL
      const { formatProviderNetworkError } = await import("../../src/agent/provider-errors.ts");
      const localErr = formatProviderNetworkError(
        new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
        "ollama",
        "http://127.0.0.1:11434/v1",
        "qwen3:8b",
      );
      expect(localErr.message.includes("Cannot reach Ollama at http://127.0.0.1:11434")).toBe(true);
      expect(localErr.message.includes("qwen3:8b")).toBe(true);

      // 5. CrashResilientMemory settles lingering [/] tasks on clean run_end AND clears them on dismiss
      const { CrashResilientMemory } = await import("../../src/agent/crash-memory.ts");
      const cm = new CrashResilientMemory(tmp);
      await cm.writeTasks([
        { id: "1", title: "Generate clip", status: "completed" },
        { id: "2", title: "Verify and deliver the video artifact", status: "in_progress" },
      ]);
      const beforeClean = await cm.runStartupRecoveryCheck();
      expect(beforeClean.needsRecovery).toBe(true);
      await cm.onRunEnd("sess-clean", "completed", 2, "Delivered video");
      const afterClean = await cm.runStartupRecoveryCheck();
      expect(afterClean.needsRecovery).toBe(false);

      await cm.writeTasks([{ id: "3", title: "Interrupted mid-build", status: "in_progress" }]);
      expect((await cm.runStartupRecoveryCheck()).needsRecovery).toBe(true);
      await cm.markRecoveredOrDismissed("sess-clean");
      expect((await cm.runStartupRecoveryCheck()).needsRecovery).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  });
}
