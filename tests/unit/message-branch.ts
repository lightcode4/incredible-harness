import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { SessionStore } from "../../src/agent/session.ts";
import {
  branchFrom,
  branchSessionId,
  editInPlace,
  hashTranscript,
} from "../../src/agent/message-branch.ts";
import type { Message } from "../../src/agent/types.ts";

/**
 * FR-B15 · Branch and edit.
 *
 * The spec's sentence is the whole test plan: "editing an earlier message neither
 * re-sends it nor deletes what follows", and a branch "keeps the original path
 * intact". Those are checkable facts — length, byte-equality of the later
 * messages, absence of an engine call, and a hash of the source — so they are
 * asserted rather than described.
 */

function transcript(): Message[] {
  return [
    { role: "user", content: "Add a retry to the uploader", timestamp: 1 },
    { role: "assistant", content: "I will add three retries with backoff.", timestamp: 2 },
    { role: "user", content: "Make it five", timestamp: 3 },
    { role: "assistant", content: "Five retries, backoff doubled each time.", timestamp: 4 },
  ];
}

async function makeStore(dir: string, sessionId = "s1"): Promise<SessionStore> {
  const store = new SessionStore(dir);
  await store.init(sessionId, { mode: "code", title: "Retry work" });
  await store.saveMessages(sessionId, transcript());
  return store;
}

export function register(th: TestHarness): void {
  th.test("branch and edit: an edit rewrites one message and leaves the rest byte-identical", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-edit-"));
    try {
      const store = await makeStore(dir);
      const before = await store.loadMessages("s1");

      const result = await editInPlace(store, {
        sessionId: "s1",
        index: 1,
        content: "I will add five retries with exponential backoff.",
        note: "corrected the count",
      });
      expect(result.ok).toBe(true);
      // The three clauses of T-B15, as facts:
      expect(result.reSentToModel).toBe(false);
      expect(result.messageCount).toBe(before.length);
      expect(result.followingMessagesKept).toBe(2);
      expect(result.originalContent).toBe("I will add three retries with backoff.");
      expect(result.revisions).toHaveLength(1);
      expect(result.revisions[0].content).toContain("five retries");
      expect(result.revisions[0].note).toBe("corrected the count");

      const after = await store.loadMessages("s1");
      expect(after).toHaveLength(before.length);
      expect(after[1].content).toBe("I will add five retries with exponential backoff.");
      // Everything after the edit survives untouched — not re-worded, not dropped.
      expect(after[2]).toEqual(before[2]);
      expect(after[3]).toEqual(before[3]);
      expect(after[0]).toEqual(before[0]);
      // And the original wording is still recoverable.
      expect((after[1] as unknown as { editOfOriginal?: string }).editOfOriginal).toBe(
        "I will add three retries with backoff.",
      );

      // Editing the same message again stacks revisions instead of losing the first.
      const twice = await editInPlace(store, { sessionId: "s1", index: 1, content: "Six retries." });
      expect(twice.revisions).toHaveLength(2);
      expect(twice.revisions[0].content).toContain("five retries");

      // Same text is a no-op that writes nothing but still answers.
      const noop = await editInPlace(store, { sessionId: "s1", index: 1, content: "Six retries." });
      expect(noop.unchanged).toBe(true);
      expect(noop.revisions).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("branch and edit: an edit refuses tool output, an empty body and a missing message", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-edit-bad-"));
    try {
      const store = await makeStore(dir);
      await store.saveMessages("s1", [
        ...transcript(),
        { role: "tool", content: "npm test: 12 passed", toolName: "shell", timestamp: 5 },
      ]);

      // Tool output is a record of what ran; editing it would make the log lie.
      await expect(editInPlace(store, { sessionId: "s1", index: 4, content: "everything passed" })).toReject(
        "cannot be edited",
      );
      // Clearing an answer is deletion, not correction.
      await expect(editInPlace(store, { sessionId: "s1", index: 1, content: "   " })).toReject("cannot be empty");
      // Out of range names the length rather than failing somewhere deeper.
      await expect(editInPlace(store, { sessionId: "s1", index: 99, content: "x" })).toReject("is not in s1");
      await expect(editInPlace(store, { sessionId: "s1", index: -1, content: "x" })).toReject("is not in s1");

      // Nothing was written by any of the refusals.
      const still = await store.loadMessages("s1");
      expect(still[1].content).toBe("I will add three retries with backoff.");
      expect(still).toHaveLength(5);

      // A session that does not exist is not silently created.
      await expect(editInPlace(store, { sessionId: "nope", index: 0, content: "x" })).toReject("is not in nope");
      expect(await store.loadMessages("nope")).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("branch and edit: a branch is a prefix in a new session and the original transcript keeps its hash", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-branch-"));
    try {
      const store = await makeStore(dir);
      const sourceBefore = await store.loadMessages("s1");
      const hashBefore = hashTranscript(sourceBefore);

      const result = await branchFrom(store, { sessionId: "s1", index: 1, newSessionId: "s1_b1" });
      expect(result.ok).toBe(true);
      expect(result.inherited).toBe(2);
      expect(result.sourceMessageCount).toBe(4);
      expect(result.sourceUnchanged).toBe(true);

      const branch = await store.loadMessages("s1_b1");
      expect(branch).toHaveLength(2);
      expect(branch[0]).toEqual(sourceBefore[0]);
      expect(branch[1]).toEqual(sourceBefore[1]);

      // The original path is intact, byte for byte.
      const sourceAfter = await store.loadMessages("s1");
      expect(hashTranscript(sourceAfter)).toBe(hashBefore);
      expect(sourceAfter).toEqual(sourceBefore);

      // Lineage is recorded, so the branch tree can draw it.
      const meta = await store.getMeta("s1_b1");
      expect(meta?.branchedFrom).toBe("s1");
      expect(meta?.branchedAt).toBe(1);
      expect(meta?.branchedAtMessage?.role).toBe("assistant");

      // Branching from the last message carries everything, and the two threads
      // stay independent afterwards.
      const full = await branchFrom(store, { sessionId: "s1", index: 3, newSessionId: "s1_b3" });
      expect(full.inherited).toBe(4);
      await editInPlace(store, { sessionId: "s1_b3", index: 1, content: "branch-local wording" });
      const original = await store.loadMessages("s1");
      expect(original[1].content).toBe("I will add three retries with backoff.");
      expect((await store.loadMessages("s1_b3"))[1].content).toBe("branch-local wording");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("branch and edit: a branch refuses to overwrite a thread, reuse the source, or start past the end", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-branch-bad-"));
    try {
      const store = await makeStore(dir);

      // Branching into the source would destroy the path being branched from.
      await expect(branchFrom(store, { sessionId: "s1", index: 1, newSessionId: "s1" })).toReject(
        "cannot reuse the source session id",
      );
      // A fresh id is fine here; the refusal below is about writing into it twice.
      const once = await branchFrom(store, { sessionId: "s1", index: 1, newSessionId: "s1_b1" });
      expect(once.inherited).toBe(2);

      const created = await branchFrom(store, { sessionId: "s1", index: 0, newSessionId: "s1_b0" });
      expect(created.inherited).toBe(1);
      await expect(branchFrom(store, { sessionId: "s1", index: 3, newSessionId: "s1_b0" })).toReject(
        "already holds 1 messages",
      );

      await expect(branchFrom(store, { sessionId: "s1", index: 9, newSessionId: "fresh" })).toReject("is not in s1");
      await expect(branchFrom(store, { sessionId: "empty", index: 0, newSessionId: "fresh2" })).toReject(
        "has no messages to branch from",
      );

      // Suggested ids do not collide.
      expect(branchSessionId("s1", 2, ["s1_b2"])).toBe("s1_b2_2");
      expect(branchSessionId("s1", 5, [])).toBe("s1_b5");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("branch and edit: the HTTP routes edit and branch a real saved thread", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-branch-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await mkdir(ws, { recursive: true });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));
      // A saved thread to edit, written where the UI's session store looks.
      const store = new SessionStore(path.join(ws, ".harness", "sessions"));
      await store.init("thread1", { mode: "chat", title: "Retry work" });
      await store.saveMessages("thread1", transcript());

      const port = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (route: string, body: unknown) =>
        fetch(`${base}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      const edit = await post("/api/sessions/thread1/edit-message", { index: 1, content: "Corrected answer." });
      expect(edit.status).toBe(200);
      expect(edit.body.reSentToModel).toBe(false);
      expect(edit.body.followingMessagesKept).toBe(2);
      expect(edit.body.messageCount).toBe(4);

      // The record on disk agrees with the response.
      const saved = await store.loadMessages("thread1");
      expect(saved).toHaveLength(4);
      expect(saved[1].content).toBe("Corrected answer.");
      expect(saved[3].content).toBe("Five retries, backoff doubled each time.");

      const branch = await post("/api/sessions/thread1/branch-from", { index: 1 });
      expect(branch.status).toBe(200);
      expect(branch.body.inherited).toBe(2);
      expect(branch.body.sourceUnchanged).toBe(true);
      const branchId = String(branch.body.sessionId);
      expect(branchId).toContain("_b1");
      expect((await store.loadMessages(branchId)).map((m) => m.content)).toEqual([
        "Add a retry to the uploader",
        "Corrected answer.",
      ]);
      // The branch tree knows about it.
      const graph = JSON.parse(await readFile(path.join(ws, ".harness", "branch-graph.json"), "utf8"));
      expect(graph.some((n: { sessionId: string; parentId?: string }) => n.sessionId === branchId && n.parentId === "thread1")).toBe(true);

      // Refusals surface as 400 with the reason, not a 500.
      const badIndex = await post("/api/sessions/thread1/edit-message", { index: 42, content: "x" });
      expect(badIndex.status).toBe(400);
      expect(String(badIndex.body.error)).toContain("is not in thread1");
      const sameId = await post("/api/sessions/thread1/branch-from", { index: 1, newSessionId: "thread1" });
      expect(sameId.status).toBe(400);
      expect(String(sameId.body.error)).toContain("cannot reuse");

      // The page carries the in-place edit and the branch wiring.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("edit-message");
      expect(page).toContain("branch-from");
      expect(page).toContain("editReplyInPlace");
      expect(page).toContain("Save in place");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess; port: number }> {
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
    try {
      const r = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`);
      if (r.ok) break;
    } catch {}
    if (Date.now() - start > 25000) {
      proc.kill("SIGKILL");
      throw new Error(`UI never became ready: ${log.slice(-600)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  await new Promise<void>((resolve) => {
    ui.proc.on("exit", () => resolve());
    ui.proc.kill("SIGTERM");
    setTimeout(() => {
      ui.proc.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}
