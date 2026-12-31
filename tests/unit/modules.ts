import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { BillingManager, type BillingAlert } from "../../src/agent/billing.ts";
import { CloudInference, withFirstTokenTimeout } from "../../src/agent/cloud-inference.ts";
import { FileJail, listFileJails } from "../../src/agent/file-jail.ts";
import { NativeSandbox } from "../../src/agent/native-sandbox.ts";
import { OpenAIApi } from "../../src/agent/openai-api.ts";
import { parseEndpoint } from "../../src/agent/outbound-endpoint.ts";
import { ProviderApiError } from "../../src/agent/provider-errors.ts";
import { startSyncHub } from "../../src/agent/sync-hub.ts";
import { SyncManager, type SyncAdapter, type SyncConfig, type SyncItem } from "../../src/agent/sync.ts";
import {
  buildKernelSandboxCommand,
  runShellTool,
  SandboxUnavailableError,
  shellQuote,
} from "../../src/agent/tools/builtins.ts";
import type { LLMProvider, ProviderResponse } from "../../src/agent/types.ts";
import { UsageTracker } from "../../src/agent/usage.ts";
import { WholeComputer } from "../../src/agent/whole-computer.ts";
import { ModuleSettingsStore, publicModuleSettings } from "../../src/ui/module-settings.ts";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

async function withDir(work: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-modules-"));
  try {
    await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  work: (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function errorOf(work: () => unknown): Promise<string> {
  try {
    await work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected an error, but it succeeded");
}

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const reply = (content: string): ProviderResponse => ({ content, toolCalls: [], usage, stopReason: "end_turn" });
const provider = (complete: LLMProvider["complete"]): LLMProvider => ({ name: "fake", defaultModel: "fake-1", complete });

/** An in-memory device: what the app's chats are to the real adapter. */
class Device implements SyncAdapter {
  items = new Map<string, SyncItem>();
  backups: SyncItem[] = [];
  busy = new Set<string>();

  set(id: string, value: unknown, updatedAt?: number): void {
    this.items.set(id, { id, type: id.startsWith("setting") ? "setting" : "message", data: value, updatedAt });
  }
  get(id: string): unknown {
    return this.items.get(id)?.data;
  }
  async list(types: ReadonlySet<SyncItem["type"]>): Promise<SyncItem[]> {
    return [...this.items.values()].filter((i) => types.has(i.type));
  }
  async apply(item: SyncItem): Promise<boolean> {
    if (this.busy.has(item.id)) return false;
    this.items.set(item.id, item);
    return true;
  }
  async backup(item: SyncItem): Promise<void> {
    this.backups.push(item);
  }
  merge(local: SyncItem, remote: SyncItem): { merged: SyncItem; keepCopy?: SyncItem } {
    return { merged: remote, keepCopy: { ...local, id: `${local.id}-copy` } };
  }
}

export function register(th: TestHarness): void {
  // ── Billing ──
  th.test("billing alerts once per period, retries a failed webhook, and re-arms on a new threshold", () =>
    withDir(async (dir) => {
      const alerts: BillingAlert[] = [];
      const hooks: Array<Record<string, unknown>> = [];
      let failing = true;
      await withServer(
        (_req, res, body) => {
          hooks.push(JSON.parse(body));
          res.statusCode = failing ? 500 : 200;
          res.end();
        },
        async (url) => {
          const tracker = new UsageTracker(dir);
          const make = (alertThreshold: number): BillingManager =>
            new BillingManager(
              { enabled: true, enableAlerts: true, alertThreshold, alertPeriod: "month", alertWebhook: url },
              { tracker, stateFile: path.join(dir, "alert.json"), onAlert: (a) => alerts.push(a) },
            );
          const billing = make(1);
          await billing.recordUsage(usage, "m1", "openai", 0.6);
          expect(hooks.length).toBe(0);
          await billing.recordUsage(usage, "m2", "anthropic", 0.6);
          expect(hooks.length).toBe(1);
          expect((await billing.getStatus()).alert?.webhook).toBe("failed");
          failing = false;
          // A new instance stands for an app restart.
          await make(1).checkAlert();
          await make(1).checkAlert();
          expect(hooks.length).toBe(2);
          expect(alerts.length).toBe(1);
          await make(1.1).checkAlert();
          expect(alerts.length).toBe(2);
          expect((await billing.getCostByProvider()).get("anthropic")).toBe(0.6);
          expect((await billing.getTotalCost()).toFixed(2)).toBe("1.20");
        },
      );
    }),
  );

  th.test("billing report sends totals with the key and reports a refusal", () =>
    withDir(async (dir) => {
      let status = 200;
      let seen: { auth?: string; body?: Record<string, unknown> } = {};
      await withServer(
        (req, res, body) => {
          seen = { auth: req.headers.authorization, body: JSON.parse(body) };
          res.statusCode = status;
          res.end();
        },
        async (url) => {
          const billing = new BillingManager(
            { enabled: true, endpoint: `${url}/report`, apiKey: "k1" },
            { tracker: new UsageTracker(dir), stateFile: path.join(dir, "a.json") },
          );
          await billing.recordUsage(usage, "m", "openai", 2);
          expect((await billing.sendBillingReport()).status).toBe(200);
          expect(seen.auth).toBe("Bearer k1");
          expect(seen.body?.totalCostUsd).toBe(2);
          status = 403;
          expect((await errorOf(() => billing.sendBillingReport())).includes("403")).toBe(true);
          const archive = await billing.clearHistory();
          expect(existsSync(archive!)).toBe(true);
          expect(await billing.getTotalCost()).toBe(0);
        },
      );
    }),
  );

  // ── Cloud inference ──
  th.test("cloud inference uses the local model first and the cloud only after a real failure", async () => {
    let cloudCalls = 0;
    const cloud = async (): Promise<LLMProvider> => provider(async () => (cloudCalls++, reply("cloud")));
    const base = { enabled: true, provider: "openai", localTimeoutMs: 60, retryDelayMs: 1 };
    const ok = new CloudInference(base, { local: async () => provider(async () => reply("local")), cloud });
    expect((await ok.executeHybrid("hi")).ranOn).toBe("local");
    expect(cloudCalls).toBe(0);

    const silent = provider(() => new Promise(() => undefined));
    const slow = new CloudInference(base, { local: async () => silent, cloud });
    const moved = await slow.executeHybrid("hi");
    expect(moved.ranOn).toBe("cloud");
    expect(moved.localError!.includes("sent nothing")).toBe(true);

    const stay = new CloudInference({ ...base, autoFailover: false }, { local: async () => silent, cloud });
    await errorOf(() => stay.executeHybrid("hi"));
    const stop = new AbortController();
    const stopped = errorOf(() => new CloudInference({ ...base, localTimeoutMs: 5_000 }, { local: async () => silent, cloud }).executeHybrid("hi", [], stop.signal));
    setTimeout(() => stop.abort(new Error("stopped by user")), 10);
    expect(await stopped).toBe("stopped by user");
    expect(cloudCalls).toBe(1);
  });

  th.test("cloud inference retries only temporary errors, checks the lock, and limits concurrency", async () => {
    let calls = 0;
    const flaky = (status: number): CloudInference =>
      new CloudInference(
        { enabled: true, provider: "openai", retryCount: 2, retryDelayMs: 1 },
        { cloud: async () => provider(async () => { calls++; if (calls < 3) throw new ProviderApiError(status, "x"); return reply("ok"); }) },
      );
    expect((await flaky(503).executeCloud("hi")).response.content).toBe("ok");
    expect(calls).toBe(3);
    calls = 0;
    await errorOf(() => flaky(401).executeCloud("hi"));
    expect(calls).toBe(1);

    calls = 0;
    const locked = new CloudInference({ enabled: true, provider: "openai" }, {
      cloud: async () => provider(async () => (calls++, reply("no"))),
      assertCloudAllowed: () => { throw new Error("locked"); },
    });
    expect(await errorOf(() => locked.executeCloud("hi"))).toBe("locked");
    expect(calls).toBe(0);

    let active = 0;
    let peak = 0;
    const limited = new CloudInference({ enabled: true, provider: "openai", maxConcurrency: 2 }, {
      cloud: async () => provider(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return reply("ok");
      }),
    });
    await Promise.all(Array.from({ length: 7 }, () => limited.executeCloud("hi")));
    expect(peak).toBe(2);
    expect(limited.getUsageHistory().length).toBe(7);
  });

  th.test("the first-token timeout ends a silent stream but never a slow one", async () => {
    const stream = (firstMs: number, nextMs: number): LLMProvider => ({
      ...provider(async () => reply("")),
      async *stream() {
        await new Promise((r) => setTimeout(r, firstMs));
        yield { type: "text_delta" as const, text: "a" };
        await new Promise((r) => setTimeout(r, nextMs));
        return reply("a");
      },
    });
    const run = async (p: LLMProvider): Promise<string> => {
      let text = "";
      for await (const c of p.stream!({ messages: [], tools: [] })) if (c.type === "text_delta") text += c.text;
      return text;
    };
    expect(await run(withFirstTokenTimeout(stream(1, 120), 60))).toBe("a");
    expect((await errorOf(() => run(withFirstTokenTimeout(stream(400, 1), 40)))).includes("sent nothing")).toBe(true);
  });

  // ── OpenAI API ──
  th.test("OpenAI client chats, streams, completes, embeds and lists models over HTTP", async () => {
    const seen: Array<{ url?: string; auth?: string; body: Record<string, unknown> }> = [];
    await withServer(
      (req, res, raw) => {
        const body = raw ? JSON.parse(raw) : {};
        seen.push({ url: req.url, auth: req.headers.authorization, body });
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }));
        else if (req.url === "/v1/completions") res.end(JSON.stringify({ choices: [{ text: "done" }] }));
        else if (req.url === "/v1/embeddings") {
          // Deliberately out of order: the index decides.
          res.end(JSON.stringify({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }));
        } else if (body.stream) {
          for (const t of ["He", "y"]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
          res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
        } else res.end(JSON.stringify({ choices: [{ message: { content: "Hey" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
      },
      async (url) => {
        const saved = process.env.OPENAI_API_KEY;
        process.env.OPENAI_API_KEY = "sk-must-not-leak";
        try {
          const api = new OpenAIApi({ endpoint: `${url}/v1/`, model: "m1", topP: 0.5 });
          expect((await api.chat([{ role: "user", content: "hi" }])).content).toBe("Hey");
          expect(seen[0]!.auth).toBe(undefined);
          expect(seen[0]!.body.top_p).toBe(0.5);
          let text = "";
          for await (const c of api.chatStream([{ role: "user", content: "hi" }])) if (c.type === "text_delta") text += c.text;
          expect(text).toBe("Hey");
          expect((await api.completions("x")).text).toBe("done");
          expect(JSON.stringify((await api.embeddings(["a", "b"])).vectors)).toBe("[[1],[2]]");
          expect((await errorOf(() => api.embeddings(["a"]))).includes("2 vectors for 1")).toBe(true);
          expect((await api.listModels()).join()).toBe("m1,m2");
        } finally {
          if (saved === undefined) delete process.env.OPENAI_API_KEY;
          else process.env.OPENAI_API_KEY = saved;
        }
      },
    );
    await errorOf(() => new OpenAIApi({ endpoint: "http://example.com/v1" }));
    await errorOf(() => parseEndpoint("http://169.254.169.254/", "x"));
    parseEndpoint("http://192.168.1.4:4330", "x");
  });

  // ── Sync ──
  const pair = (work: (ctx: {
    dir: string;
    hub: Awaited<ReturnType<typeof startSyncHub>>;
    device: (name: string, over?: Partial<SyncConfig>) => { data: Device; sync: SyncManager };
  }) => Promise<void>) => () =>
    withDir(async (dir) => {
      const token = "hub-key-0123456789";
      const hub = await startSyncHub({ dir: path.join(dir, "hub"), token, port: 0 });
      const device = (name: string, over: Partial<SyncConfig> = {}): { data: Device; sync: SyncManager } => {
        const data = new Device();
        const sync = new SyncManager(
          { enabled: true, endpoint: hub.url, apiKey: token, passphrase: "correct horse", space: "s", ...over },
          { adapter: data, stateFile: path.join(dir, `${name}.json`) },
        );
        return { data, sync };
      };
      try {
        await work({ dir, hub, device });
      } finally {
        await hub.close();
      }
    });

  th.test("sync carries chats between two devices, encrypted on the hub", pair(async ({ dir, device }) => {
    const a = device("a");
    const b = device("b");
    a.data.set("chat:1", "secret plan", 1);
    expect((await a.sync.sync()).pushed).toBe(1);
    expect((await b.sync.sync()).pulled).toBe(1);
    expect(b.data.get("chat:1")).toBe("secret plan");
    b.data.set("chat:1", "secret plan, continued", 2);
    await b.sync.sync();
    await a.sync.sync();
    expect(a.data.get("chat:1")).toBe("secret plan, continued");
    const again = await a.sync.sync();
    expect(again.pulled + again.pushed + again.pending).toBe(0);

    const spaces = await readdir(path.join(dir, "hub"));
    const files = await readdir(path.join(dir, "hub", spaces[0]!));
    const stored = await readFile(path.join(dir, "hub", spaces[0]!, files[0]!), "utf8");
    expect(stored.includes("secret")).toBe(false);
    expect(stored.includes(Buffer.from("secret plan").toString("base64").slice(0, 12))).toBe(false);
  }));

  th.test("sync keeps changes pending until the hub confirms them", pair(async ({ hub, dir, device }) => {
    const a = device("a");
    a.data.set("chat:1", "v1", 1);
    const port = hub.port;
    await hub.close();
    expect((await errorOf(() => a.sync.sync())).includes("cannot be reached")).toBe(true);
    expect(a.sync.isConnected()).toBe(false);
    expect((await a.sync.getPendingChanges()).length).toBe(1);
    const back = await startSyncHub({ dir: path.join(dir, "hub"), token: hub.token, port });
    try {
      expect((await a.sync.sync()).pushed).toBe(1);
      expect((await a.sync.getPendingChanges()).length).toBe(0);
    } finally {
      await back.close();
    }
    // A hub that lost its data gets everything again.
    await rm(path.join(dir, "hub"), { recursive: true });
    const empty = await startSyncHub({ dir: path.join(dir, "hub"), token: hub.token, port });
    try {
      expect((await a.sync.sync()).pushed).toBe(1);
      const b = device("b");
      await b.sync.sync();
      expect(b.data.get("chat:1")).toBe("v1");
    } finally {
      await empty.close();
    }
  }));

  for (const policy of ["merge", "last-write-wins", "manual"] as const) {
    th.test(`sync conflict handling: ${policy} loses nothing`, pair(async ({ device }) => {
      const a = device("a", { conflictResolution: policy });
      const b = device("b", { conflictResolution: policy });
      a.data.set("chat:1", "start", 1);
      await a.sync.sync();
      await b.sync.sync();
      a.data.set("chat:1", "from a", 5);
      b.data.set("chat:1", "from b", 9);
      await a.sync.sync();
      const report = await b.sync.sync();
      if (policy === "merge") {
        expect(b.data.get("chat:1")).toBe("from a");
        expect(b.data.get("chat:1-copy")).toBe("from b");
        await a.sync.sync();
        expect(a.data.get("chat:1-copy")).toBe("from b");
      } else if (policy === "last-write-wins") {
        await a.sync.sync();
        expect(a.data.get("chat:1")).toBe("from b");
        expect(b.data.backups.some((i) => i.data === "from a")).toBe(true);
        expect(a.data.backups.some((i) => i.data === "from a")).toBe(true);
      } else {
        expect(report.conflicts.length).toBe(1);
        expect(b.data.get("chat:1")).toBe("from b");
        expect((await b.sync.sync()).pushed).toBe(0);
        const settled = await b.sync.resolveConflict("chat:1", "local");
        expect(settled.conflicts.length).toBe(0);
        await a.sync.sync();
        expect(a.data.get("chat:1")).toBe("from b");
      }
    }));
  }

  th.test("sync changes nothing with a wrong passphrase or key, and retries a chat that was busy", pair(async ({ device }) => {
    const a = device("a");
    a.data.set("chat:1", "one", 1);
    a.data.set("chat:2", "two", 1);
    await a.sync.sync();
    const wrong = device("w", { passphrase: "something else" });
    wrong.data.set("chat:1", "mine", 1);
    expect((await errorOf(() => wrong.sync.sync())).includes("same passphrase")).toBe(true);
    expect(wrong.data.get("chat:1")).toBe("mine");
    expect((await errorOf(() => device("k", { apiKey: "nope" }).sync.sync())).includes("hub key")).toBe(true);

    const b = device("b");
    b.data.busy.add("chat:1");
    expect((await b.sync.sync()).skipped.length).toBe(1);
    expect(b.data.get("chat:2")).toBe("two");
    b.data.busy.clear();
    await b.sync.sync();
    expect(b.data.get("chat:1")).toBe("one");
  }));

  th.test("sync: a new device takes shared settings instead of overwriting them, and a type can be added later", pair(async ({ device }) => {
    const a = device("a");
    a.data.set("setting:preferences", { language: "de" });
    a.data.set("chat:1", "hello", 1);
    await a.sync.sync();
    const b = device("b", { selectiveSync: { messages: false } });
    b.data.set("setting:preferences", { language: "en" });
    await b.sync.sync();
    expect(JSON.stringify(b.data.get("setting:preferences"))).toBe('{"language":"de"}');
    expect(b.data.get("chat:1")).toBe(undefined);
    const wider = device("b");
    await wider.sync.sync();
    expect(wider.data.get("chat:1")).toBe("hello");
  }));

  th.test("live sync delivers a change without a timer", pair(async ({ device }) => {
    const a = device("a");
    const b = device("b", { realtime: true });
    b.sync.start();
    try {
      await b.sync.sync();
      a.data.set("chat:1", "now", 1);
      await a.sync.sync();
      const until = Date.now() + 8_000;
      while (b.data.get("chat:1") !== "now" && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      expect(b.data.get("chat:1")).toBe("now");
    } finally {
      await b.sync.stop();
    }
  }));

  // ── File jail ──
  th.test("file jail stores real files and refuses every way out", () =>
    withDir(async (dir) => {
      const base = path.join(dir, "jails");
      const jail = new FileJail({ baseDir: base }, "one");
      await jail.create();
      await writeFile(path.join(dir, "outside.txt"), "outside");
      // "file-jail-one-evil" starts with the jail's own path: a prefix check would let it through.
      await mkdir(path.join(base, "file-jail-one-evil"));
      await jail.writeFile("sub/a.txt", "hello");
      expect((await jail.readFile("sub/a.txt")).toString()).toBe("hello");
      expect((await jail.listFiles()).map((f) => f.path).join()).toBe("sub,sub/a.txt");
      await symlink(path.join(dir, "outside.txt"), path.join(jail.jailPath, "link.txt"));
      await symlink(dir, path.join(jail.jailPath, "linkdir"));
      await symlink(path.join(dir, "made-by-link.txt"), path.join(jail.jailPath, "dangling"));
      for (const bad of ["../outside.txt", "../file-jail-one-evil/x", path.join(dir, "outside.txt"), "", ".", "sub/../../x", "link.txt", "linkdir/outside.txt"]) {
        await errorOf(() => jail.readFile(bad));
        await errorOf(() => jail.writeFile(bad, "x"));
      }
      await errorOf(() => jail.writeFile("dangling", "x"));
      await errorOf(() => jail.deleteFile("linkdir/outside.txt"));
      expect(existsSync(path.join(dir, "made-by-link.txt"))).toBe(false);
      expect(await jail.isWithinJail("sub/a.txt")).toBe(true);
      expect(await jail.isWithinJail("linkdir/x")).toBe(false);
      for (const id of ["../x", "a/b", "", "a.b"]) await errorOf(() => new FileJail({ baseDir: base }, id));
      expect((await listFileJails(base)).join()).toBe("one,one-evil");
      await jail.destroy();
      expect(existsSync(jail.jailPath)).toBe(false);
      expect(await readFile(path.join(dir, "outside.txt"), "utf8")).toBe("outside");
    }),
  );

  th.test("file jail limits hold under parallel writes, and cleanup removes only old files", () =>
    withDir(async (dir) => {
      const jail = new FileJail({ baseDir: dir, maxSizeBytes: 100, maxFileCount: 3, maxAgeMs: 1_000 }, "q");
      await jail.create();
      const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => jail.writeFile(`f${i}`, "x".repeat(10))));
      expect(results.filter((r) => r.status === "fulfilled").length).toBe(3);
      await jail.writeFile("f0", "y".repeat(80)); // replacing counts only the difference
      expect(await jail.getUsedBytes()).toBe(100);
      await errorOf(() => jail.writeFile("f0", "y".repeat(81)));
      expect((await jail.readFile("f0")).toString()).toBe("y".repeat(80));
      expect(await jail.cleanup()).toBe(0);
      expect(await jail.cleanup(Date.now() + 5_000)).toBe(3);
    }),
  );

  // ── Sandbox ──
  th.test("sandboxed shell commands are quoted so nothing runs before the sandbox starts", async () => {
    const command = `echo $(whoami) \`id\` "$HOME" 'x'`;
    const line = buildKernelSandboxCommand(command, "/tmp/ws", { platform: "darwin", homeDir: "/Users/t" });
    expect(line.endsWith(` '/bin/sh' '-c' ${shellQuote(command)}`)).toBe(true);
    expect(line.replace(/'(?:[^']|'\\'')*'/g, "").trim()).toBe("");
    for (const platform of ["linux", "win32"] as const) {
      let thrown: unknown;
      try {
        buildKernelSandboxCommand("true", "/tmp/ws", { platform, fileExists: () => false });
      } catch (error) {
        thrown = error;
      }
      expect(thrown instanceof SandboxUnavailableError).toBe(true);
    }
  });

  th.test("native sandbox confines real processes, or runs nothing at all", () =>
    withDir(async (dir) => {
      const sandbox = new NativeSandbox({ enabled: true, timeoutMs: 1_500, maxCpuSeconds: 30 });
      const probe = await sandbox.probe();
      const marker = path.join(os.homedir(), `.lc4-test-${process.pid}`);
      const sh = (script: string, box = sandbox) => box.sandboxProcess("/bin/sh", ["-c", script], { cwd: dir });
      if (!probe.working) {
        expect((await errorOf(() => sh(`touch ${dir}/ran`))).startsWith("Nothing was run")).toBe(true);
        expect(existsSync(path.join(dir, "ran"))).toBe(false);
        return;
      }
      process.env.LC4_TEST_SECRET = "leak-me";
      try {
        const res = await sh(`echo hi > made; ls -A ${os.homedir()} 2>/dev/null | head -3; echo x > ${marker}; echo "[$LC4_TEST_SECRET]"; exit 3`);
        expect(res.exitCode).toBe(3);
        expect(res.stdout.trim()).toBe("[]");
        expect(await readFile(path.join(dir, "made"), "utf8")).toBe("hi\n");
        expect(existsSync(marker)).toBe(false);

        await withServer(
          (_req, res2) => void res2.end("reached"),
          async (url) => {
            const fetchIt = `node -e "fetch('${url}').then(r=>r.text()).then(console.log,()=>console.log('blocked'))"`;
            expect((await sh(fetchIt)).stdout.trim()).toBe("blocked");
          },
        );
        const started = Date.now();
        const stuck = await sh("sleep 30 & sleep 30");
        expect(stuck.timedOut).toBe(true);
        expect(Date.now() - started < 6_000).toBe(true);
        // A child left behind must not keep the call open.
        expect((await sh("sleep 30 & echo ok")).stdout).toBe("ok\n");
        expect(sandbox.getProcessList().length).toBe(0);
      } finally {
        delete process.env.LC4_TEST_SECRET;
        await rm(marker, { force: true });
      }
    }),
  );

  th.test("run_shell with the sandbox on never falls back to running unconfined", () =>
    withDir(async (dir) => {
      const saved = process.env.HARNESS_SANDBOX_COMMANDS;
      process.env.HARNESS_SANDBOX_COMMANDS = "1";
      try {
        const outside = path.join(os.homedir(), `.lc4-shell-${process.pid}`);
        await runShellTool.execute({ command: `echo $(touch ${outside}); touch ${outside}` }, { workspaceDir: dir, sessionId: "t", depth: 0 });
        const escaped = existsSync(outside);
        await rm(outside, { force: true });
        expect(escaped).toBe(false);
      } finally {
        if (saved === undefined) delete process.env.HARNESS_SANDBOX_COMMANDS;
        else process.env.HARNESS_SANDBOX_COMMANDS = saved;
      }
    }),
  );

  // ── Computer access ──
  th.test("computer access: each part has its own switch, protected apps block screenshots, commands need the list", async () => {
    const image = { kind: "image" as const, mimeType: "image/png", dataBase64: "AA==" };
    const consent = { evaluate: async (app: string) => ({ app, decision: app === "Mail" ? "deny" : "ask", reason: "" }) as never };
    const at = (app: string | null) =>
      new WholeComputer({ enabled: true, screenCapture: { enabled: true } }, { platform: "darwin", frontmostApp: async () => app, consent, screenshot: async () => image });
    expect((await at("Safari").captureScreen()).dataBase64).toBe("AA==");
    for (const app of ["1Password", "Terminal", "Mail", null]) await errorOf(() => at(app).captureScreen());
    expect((await errorOf(() => at("Safari").captureAudio(1_000))).includes("turned off")).toBe(true);

    const control = new WholeComputer({ enabled: true, systemControl: { enabled: true, allowedCommands: ["echo", "false", "no-such-program"] } });
    expect((await control.executeSystemCommand("echo", ["$(id)", ";ls"])).stdout.trim()).toBe("$(id) ;ls");
    expect((await control.executeSystemCommand("false")).exitCode).toBe(1);
    expect((await errorOf(() => control.executeSystemCommand("ls"))).includes("not on the list")).toBe(true);
    expect((await errorOf(() => control.executeSystemCommand("no-such-program"))).includes("not installed")).toBe(true);
    const info = await control.getSystemInfo();
    expect(info.cpu.cores).toBe(os.cpus().length);
    expect(info.memory.totalMB).toBe(Math.round(os.totalmem() / 1024 / 1024));
  });

  // ── Settings ──
  th.test("module settings start off, hide secrets, and drop a key when the server changes", () =>
    withDir(async (dir) => {
      const store = new ModuleSettingsStore(dir);
      const first = await store.load();
      expect([first.billing.enabled, first.cloud.enabled, first.sync.enabled, first.sandbox.enabled, first.computer.enabled].includes(true)).toBe(false);
      await store.save("openai", { endpoint: "https://a.example/v1", apiKey: "sk-1" });
      expect((await store.save("openai", { model: "m", apiKey: "" })).openai.apiKey).toBe("sk-1");
      const shown = JSON.stringify(publicModuleSettings(await store.load()));
      expect(shown.includes("sk-1")).toBe(false);
      expect(shown.includes('"apiKeySet":true')).toBe(true);
      expect((await store.save("openai", { endpoint: "https://b.example/v1" })).openai.apiKey).toBe("");
      await errorOf(() => store.save("sync", { endpoint: "http://hub.example" }));
      await errorOf(() => store.save("billing", { alertWebhook: "file:///etc/passwd" }));
    }),
  );
}
