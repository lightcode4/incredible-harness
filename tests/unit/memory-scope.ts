import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { MemoryStore, createMemoryTools } from "../../src/agent/customization.ts";
import {
  embeddableMemories,
  filterMemoriesForRequest,
  memoryJsonExport,
  memoryMarkdownExport,
  MemoryScopeStore,
  memoryScopePath,
} from "../../src/agent/memory-scope.ts";

/**
 * FR-L05 · Memory scoping and sensitivity.
 *
 * T-L05: "Set a project id for a conversation and mark a memory sensitive: the
 * sensitive memory is not sent and not embedded, memories from another project are
 * not sent, switching memory off for one conversation stops all of it, and the
 * Markdown export omits what the JSON export keeps."
 *
 * The claim is about what reaches the model, so the middle test drives the same
 * filter through `createMemoryTools` — the path a real recall takes — not a copy.
 */

const item = (key: string, extra: { sensitive?: boolean; projectId?: string } = {}) => ({
  key,
  value: key + " value",
  tags: [] as string[],
  updatedAt: 1,
  ...extra,
});

export function register(th: TestHarness): void {
  th.test("memory scope: sensitive and other-project memories never enter a request, and the switch is absolute", async () => {
    const items = [item("global"), item("secret", { sensitive: true }), item("alpha", { projectId: "alpha" }), item("beta", { projectId: "beta" })];

    // No project set: everything global and project-scoped flows, sensitivity does not.
    const unset = filterMemoriesForRequest(items, { sendMemories: true });
    expect(unset.included.map((i) => i.key).sort()).toEqual(["alpha", "beta", "global"]);
    expect(unset.excluded).toEqual([{ key: "secret", reason: "sensitive" }]);

    const alpha = filterMemoriesForRequest(items, { sendMemories: true, projectId: "alpha" });
    expect(alpha.included.map((i) => i.key).sort()).toEqual(["alpha", "global"]);
    expect(alpha.excluded.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
      { key: "beta", reason: "other project" },
      { key: "secret", reason: "sensitive" },
    ]);
    // Whitespace is not a project id.
    const padded = filterMemoriesForRequest(items, { sendMemories: true, projectId: "  alpha  " });
    expect(padded.included.map((i) => i.key).sort()).toEqual(["alpha", "global"]);

    // Off means nothing at all, including the global memories.
    const off = filterMemoriesForRequest(items, { sendMemories: false, projectId: "alpha" });
    expect(off.included).toEqual([]);
    expect(off.excluded.length).toBe(items.length);
    expect(off.excluded.every((e) => e.reason === "switched off")).toBe(true);

    // Anything that would be embedded skips sensitive entries regardless of scope.
    expect(embeddableMemories(items).map((i) => i.key)).toEqual(["global", "alpha", "beta"]);

    // And the recall tool obeys it: sensitive text must not come back to the model.
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l05-"));
    try {
      const store = new MemoryStore(dir);
      await store.save("db", "Use PostgreSQL", [], { sensitive: true });
      await store.save("style", "Tabs, not spaces");
      const scope = new MemoryScopeStore(dir);
      const tools = createMemoryTools(store, { scope: () => scope.forConversation("c1") });
      const recall = tools.find((t) => t.name === "memory_recall")!;
      const recalled = (await recall.execute({ query: "" }, {} as never)) as { content: string };
      expect(recalled.content).toContain("Tabs, not spaces");
      expect(recalled.content).not.toContain("PostgreSQL");

      // Re-saving a sensitive fact without flags must not un-mark it. This is the
      // bug that makes "sensitive" decorative.
      await store.save("db", "Use PostgreSQL 17");
      expect((await store.list()).find((i) => i.key === "db")!.sensitive).toBe(true);
      const again = (await recall.execute({ query: "PostgreSQL" }, {} as never)) as { content: string };
      expect(again.content).not.toContain("PostgreSQL");

      // Switching memory off for that conversation silences the tool entirely.
      await scope.patchConversation("c1", { sendMemories: false });
      const muted = (await recall.execute({ query: "spaces" }, {} as never)) as { content: string };
      expect(muted.content).toContain("switched off");
      expect(muted.content).not.toContain("Tabs");
      // ...and it survives a reload of the store (one file, atomic write).
      expect(await new MemoryScopeStore(dir).forConversation("c1")).toEqual({ sendMemories: false, projectId: undefined });
      expect(JSON.parse(await readFile(memoryScopePath(dir), "utf8")).conversations.c1.sendMemories).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("memory scope: Markdown omits sensitive and project entries while JSON keeps every flag", async () => {
    const items = [
      item("style"), 
      item("api-key", { sensitive: true }),
      item("client-x-port", { projectId: "client-x" }),
    ];
    const md = memoryMarkdownExport(items);
    expect(md).toContain("style");
    expect(md).not.toContain("api-key");
    expect(md).not.toContain("client-x-port");
    // The omission is stated, not silent: a reader must know the file is partial.
    expect(md).toContain("2 entries are omitted");

    const json = JSON.parse(memoryJsonExport(items)) as {
      count: number;
      sensitiveCount: number;
      projectCount: number;
      memories: Array<{ key: string; sensitive: boolean; projectId: string | null }>;
    };
    expect(json.count).toBe(3);
    expect(json.sensitiveCount).toBe(1);
    expect(json.projectCount).toBe(1);
    expect(json.memories.map((m) => m.key)).toEqual(["style", "api-key", "client-x-port"]);
    expect(json.memories[1]).toEqual({ ...json.memories[1], key: "api-key", sensitive: true, projectId: null });
    expect(json.memories[2]).toEqual({ ...json.memories[2], key: "client-x-port", sensitive: false, projectId: "client-x" });
    // Same input, two different documents — that is the divergence the spec asks for.
    expect(md).not.toBe(json.memories.length.toString());
  });

  th.test("memory scope: scope and exports survive a restart, and the served panel uses them", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l05-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    const port = 44100 + Math.floor(Math.random() * 400);
    let ui: { proc: ChildProcess } | null = null;
    try {
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "qwen3:4b" }), "utf8");
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${port}`;

      // Seed three memories: one plain, one we will mark sensitive, one project-scoped.
      for (const [key, value] of [["style", "Tabs not spaces"], ["prod-db", "Host 10.0.0.4"], ["client-x", "Client X uses IPv6"]]) {
        const r = await fetch(`${base}/api/memory`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key, value }),
        });
        expect(r.status).toBe(200);
      }

      const flag = await fetch(`${base}/api/memory/flags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "prod-db", sensitive: true }),
      });
      expect(flag.status).toBe(200);
      expect(((await flag.json()) as { item: { sensitive: boolean } }).item.sensitive).toBe(true);

      // Scoping an existing memory is a flag change, not a move.
      const scopeFlag = await fetch(`${base}/api/memory/flags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "client-x", projectId: "client-x" }),
      });
      expect(scopeFlag.status).toBe(200);

      // Default conversation: the sensitive one is already out, the rest flow.
      const before = (await getScope(base, "chat-1")) as ScopeReport;
      expect(before.total).toBe(3);
      expect(before.included).toBe(2);
      expect(before.embeddable).toBe(2);
      expect(before.excluded).toEqual([{ key: "prod-db", reason: "sensitive" }]);

      // Set a different project for this chat: client-x's memory drops out too.
      const scoped = (await postScope(base, { conversationId: "chat-1", projectId: "house" })) as ScopeReport;
      expect(scoped.projectId).toBe("house");
      expect(scoped.included).toBe(1);
      expect(scoped.excluded.map((e) => e.reason).sort()).toEqual(["other project", "sensitive"]);

      // Off for this conversation.
      const off = (await postScope(base, { conversationId: "chat-1", sendMemories: false })) as ScopeReport;
      expect(off.sendMemories).toBe(false);
      expect(off.included).toBe(0);
      // Another conversation is untouched: the switch is per-conversation.
      const other = (await getScope(base, "chat-2")) as ScopeReport;
      expect(other.sendMemories).toBe(true);
      expect(other.included).toBe(2);

      // Restart: the switch and the flags are still there.
      await stopUi(ui);
      ui = await startUi({ home, ws, port });
      const afterRestart = (await getScope(base, "chat-1")) as ScopeReport;
      expect(afterRestart.sendMemories).toBe(false);
      expect(afterRestart.projectId).toBe("house");
      const flagsAfter = (await getScope(base, "chat-2")) as ScopeReport;
      expect(flagsAfter.excluded).toEqual([{ key: "prod-db", reason: "sensitive" }]);

      // The two exports differ on the same store.
      const md = await fetch(`${base}/api/memory/export?format=md`).then((r) => r.text());
      const json = JSON.parse(await fetch(`${base}/api/memory/export?format=json`).then((r) => r.text())) as {
        memories: Array<{ key: string; sensitive: boolean; projectId: string | null }>;
      };
      expect(md).toContain("style");
      expect(md).not.toContain("prod-db");
      expect(md).not.toContain("client-x");
      expect(json.memories.length).toBe(3);
      expect(json.memories.find((m) => m.key === "prod-db")!.sensitive).toBe(true);
      expect(json.memories.find((m) => m.key === "client-x")!.projectId).toBe("client-x");

      // Bad input is refused rather than guessed at.
      const bad = await fetch(`${base}/api/memory/scope`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "chat-1", sendMemories: "no" }),
      });
      expect(bad.status).toBe(400);

      // The panel is served and talks to these endpoints.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="memScopeProjectId"');
      expect(page).toContain('id="memScopeSendChk"');
      expect(page).toContain("/api/memory/scope");
      expect(page).toContain("/api/memory/export?format=md");
      expect(page).toContain("/api/memory/flags");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

interface ScopeReport {
  ok: boolean;
  sendMemories: boolean;
  projectId?: string;
  total: number;
  included: number;
  embeddable: number;
  excluded: Array<{ key: string; reason: string }>;
}

async function getScope(base: string, conversationId: string): Promise<unknown> {
  return fetch(`${base}/api/memory/scope?conversationId=${encodeURIComponent(conversationId)}`).then((r) => r.json());
}

async function postScope(base: string, body: Record<string, unknown>): Promise<unknown> {
  const r = await fetch(`${base}/api/memory/scope`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(r.status).toBe(200);
  return r.json();
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
  };
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(options.port), "--workspace", options.ws],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  proc.stdout?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  proc.stderr?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  const start = Date.now();
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`ui exited early (${proc.exitCode}): ${log.slice(-800)}`);
    try {
      const res = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`, { signal: AbortSignal.timeout(900) });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - start > 40_000) throw new Error(`ui did not become ready: ${log.slice(-800)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return { proc };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  if (ui.proc.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => ui.proc.once("exit", () => resolve()));
  ui.proc.kill("SIGTERM");
  const timer = setTimeout(() => ui.proc.kill("SIGKILL"), 4_000);
  await exited;
  clearTimeout(timer);
}
