import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { withTempWorkspace } from "../../src/index.ts";
import { SessionStore } from "../../src/agent/session.ts";

/** The rail's "remove from recents" contract: a flag, not a delete. */
export function register(th: TestHarness): void {
  const { describe, test } = th;

  describe("Session meta — dismissed hides a chat without touching its transcript", () => {
    test("a dismissed session keeps its messages and loses only its rail row", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new SessionStore(path.join(dir, ".harness", "sessions"));
        await store.init("s1");
        // Titles live in _meta.json — the rail's authority — not in the jsonl header.
        await store.updateMeta("s1", { title: "Keep me" });
        await store.appendMessage("s1", { role: "user", content: "hello" });

        await store.updateMeta("s1", { dismissed: true });
        const listed = await store.list();
        const row = listed.find((s) => s.sessionId === "s1");
        expect(Boolean(row?.dismissed)).toBe(true);
        // A dismissed chat is still readable — hiding is a rail concern, not a data one.
        const messages = await store.loadMessages("s1");
        expect(messages.length).toBe(1);

        // Restoring clears the flag without disturbing the rest of the meta.
        await store.updateMeta("s1", { dismissed: false });
        const back = (await store.list()).find((s) => s.sessionId === "s1");
        expect(Boolean(back?.dismissed)).toBe(false);
        expect(back?.title).toBe("Keep me");
      });
    });

    test("dismissing one chat leaves its neighbours visible", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new SessionStore(path.join(dir, ".harness", "sessions"));
        await store.init("a");
        await store.updateMeta("a", { title: "A" });
        await store.init("b");
        await store.updateMeta("b", { title: "B" });
        await store.updateMeta("a", { dismissed: true });
        const listed = await store.list();
        expect(listed.filter((s) => !s.dismissed).map((s) => s.sessionId)).toEqual(["b"]);
      });
    });
  });
}
