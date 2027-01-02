import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { SessionStore } from "../../src/agent/session.ts";
import { duplicateSession, relativeTime } from "../../src/ui/routes/chat-rows.ts";

/**
 * FR-U03 · Chat rows.
 *
 * T-U03: "Duplicate a chat: a new row appears next to it with the same title and a
 * distinct id; delete it and the original is untouched."
 *
 * The source chat here is a real session store, written the way the app writes it
 * (JSONL + `_meta.json`), and the duplicate runs through the HTTP route the row's
 * menu actually calls. The assertion that matters is the one about the original:
 * a copy that damages its source is worse than no copy.
 */

const SOURCE = "chat_alpha";
const MESSAGES = [
  { role: "user" as const, content: "what does this repo do?", timestamp: 1_700_000_000_000 },
  { role: "assistant" as const, content: "It is a local harness.", timestamp: 1_700_000_001_000 },
  { role: "user" as const, content: "fork it before the risky turn", timestamp: 1_700_000_002_000 },
];

async function seed(ws: string): Promise<SessionStore> {
  const store = new SessionStore(path.join(ws, ".harness", "sessions"));
  await store.init(SOURCE, { title: "Repo walkthrough" });
  await store.saveMessages(SOURCE, MESSAGES as never);
  await store.updateMeta(SOURCE, { title: "Repo walkthrough", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_010_000 });
  return store;
}

export function register(th: TestHarness): void {
  th.test("chat rows: relative time is coarse and honest, never a fake precision", async () => {
    const now = 1_700_000_000_000;
    expect(relativeTime(now - 5_000, now)).toBe("just now");
    expect(relativeTime(now - 90_000, now)).toBe("2m ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(relativeTime(now - 5 * 86_400_000, now)).toBe("5d ago");
    expect(relativeTime(now - 60 * 86_400_000, now)).toBe("2mo ago");
    // A clock skew must not print a negative age.
    expect(relativeTime(now + 60_000, now)).toBe("just now");
    expect(relativeTime(0, now)).toBe("");
  });

  th.test("chat rows: duplicating copies every message under a distinct id and leaves the source alone", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-rows-"));
    try {
      const store = await seed(ws);
      const beforeSource = await store.loadMessages(SOURCE);
      const result = await duplicateSession(store, SOURCE, { newId: "chat_alpha_copy_a1" });

      expect(result.ok).toBe(true);
      expect(result.sessionId).toBe("chat_alpha_copy_a1");
      // Same title, distinct id — the pair of claims in T-U03.
      expect(result.title).toBe("Repo walkthrough");
      expect(result.sessionId === SOURCE).toBe(false);
      expect(result.messageCount).toBe(3);

      const copy = await store.loadMessages("chat_alpha_copy_a1");
      expect(copy.map((m) => (m as { content: string }).content)).toEqual(MESSAGES.map((m) => m.content));
      const copyMeta = await store.getMeta("chat_alpha_copy_a1");
      expect(copyMeta?.title).toBe("Repo walkthrough");
      expect((copyMeta as { duplicatedFrom?: string } | undefined)?.duplicatedFrom).toBe(SOURCE);

      // The source is byte-for-byte what it was: a copy that mutates its source is a bug.
      const afterSource = await store.loadMessages(SOURCE);
      expect(afterSource.length).toBe(beforeSource.length);
      expect(afterSource.map((m) => (m as { content: string }).content)).toEqual(MESSAGES.map((m) => m.content));

      // Renaming the copy does not rename the original.
      await store.updateMeta("chat_alpha_copy_a1", { title: "Copy — risky turn" });
      expect((await store.getMeta(SOURCE))?.title).toBe("Repo walkthrough");
      expect((await store.getMeta("chat_alpha_copy_a1"))?.title).toBe("Copy — risky turn");

      // And a missing source is refused rather than silently producing an empty chat.
      let refused = false;
      try {
        await duplicateSession(store, "chat_missing");
      } catch (err) {
        refused = String(err).includes("chat_missing");
      }
      expect(refused).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("chat rows: over HTTP the T-U03 arc holds — duplicate, list with relative time, delete the copy", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-rows-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }), "utf8");
    await seed(ws);
    const port = 42250 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${ui.port}`;

      // The row list the rail renders: title, id and a relative time per row.
      const list = (await fetch(`${base}/api/sessions`).then((r) => r.json())) as {
        sessions: Array<{ sessionId: string; title?: string; relativeTime?: string }>;
      };
      const source = list.sessions.find((s) => s.sessionId === SOURCE);
      expect(source?.title).toBe("Repo walkthrough");
      expect(typeof source?.relativeTime).toBe("string");
      expect(String(source?.relativeTime).endsWith("ago") || source?.relativeTime === "just now").toBe(true);

      const dupRes = await fetch(`${base}/api/sessions/${encodeURIComponent(SOURCE)}/duplicate`, { method: "POST" });
      expect(dupRes.status).toBe(200);
      const dup = (await dupRes.json()) as { ok: boolean; sessionId: string; title: string; messageCount: number };
      expect(dup.ok).toBe(true);
      expect(dup.sessionId === SOURCE).toBe(false);
      expect(dup.title).toBe("Repo walkthrough");
      expect(dup.messageCount).toBe(3);

      // Both rows are in the list now, with the same title.
      const after = (await fetch(`${base}/api/sessions`).then((r) => r.json())) as {
        sessions: Array<{ sessionId: string; title?: string }>;
      };
      const titles = after.sessions.filter((s) => s.title === "Repo walkthrough").map((s) => s.sessionId).sort();
      expect(titles).toEqual([SOURCE, dup.sessionId].sort());

      // The messages really moved, not just the metadata row.
      const copiedMessages = (await fetch(`${base}/api/sessions/${encodeURIComponent(dup.sessionId)}/bundle`).then((r) => r.json())) as {
        messages?: Array<{ content?: string }>;
      };
      expect(copiedMessages.messages?.length).toBe(3);
      expect(copiedMessages.messages?.[2]?.content).toBe("fork it before the risky turn");

      // Delete the copy: the original is still there, still complete.
      const delRes = await fetch(`${base}/api/sessions/${encodeURIComponent(dup.sessionId)}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      const remaining = (await fetch(`${base}/api/sessions`).then((r) => r.json())) as {
        sessions: Array<{ sessionId: string }>;
      };
      expect(remaining.sessions.map((s) => s.sessionId)).toEqual([SOURCE]);
      const original = (await fetch(`${base}/api/sessions/${encodeURIComponent(SOURCE)}/bundle`).then((r) => r.json())) as {
        messages?: Array<{ content?: string }>;
      };
      expect(original.messages?.length).toBe(3);

      // A row for a chat that does not exist says so instead of inventing one.
      const missing = await fetch(`${base}/api/sessions/chat_missing/duplicate`, { method: "POST" });
      expect(missing.status).toBe(404);

      // The menu the rows carry is in the shipped page.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("Duplicate chat");
      expect(page).toContain("/duplicate");
      expect(page).toContain("row-when");
      expect(page).toContain("Rename");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess; port: number }> {
  const env = { ...process.env, HOME: options.home, XDG_DATA_HOME: path.join(options.home, ".local", "share"), LC4_TEST_MODE: "1" };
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
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  const exited = new Promise<void>((resolve) => ui.proc.once("exit", () => resolve()));
  ui.proc.kill("SIGTERM");
  const timer = setTimeout(() => ui.proc.kill("SIGKILL"), 4_000);
  await exited;
  clearTimeout(timer);
}
