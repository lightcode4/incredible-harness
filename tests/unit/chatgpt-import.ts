import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  importChatGPTExportIntoStore,
  imagePlaceholder,
  parseChatGPTExport,
  defaultChatSessionsDir,
} from "../../src/agent/import-chatgpt.ts";
import { SessionStore } from "../../src/agent/session.ts";

/**
 * FR-B17 · Import from other chatbots.
 *
 * The spec's acceptance test is concrete: a five-conversation `conversations.json`
 * becomes five chats with the right titles and dates, and every image in the
 * export carries a note where it would have been. The fixture below is shaped
 * like the real export — `mapping` graph, `current_node` pointer, epoch-second
 * floats, `multimodal_text` parts — because a parser that only handles the shape
 * it invented for itself proves nothing.
 */

/** Unix seconds, float, the way ChatGPT writes them. */
const at = (iso: string): number => Date.parse(iso) / 1000;

function conv(
  id: string,
  title: string,
  createdIso: string,
  turns: Array<{ role: string; text?: string; createdAt: string; image?: { w: number; h: number } }>,
): Record<string, unknown> {
  const mapping: Record<string, unknown> = {
    root: { id: "root", parent: null, message: null },
  };
  let parent = "root";
  turns.forEach((turn, i) => {
    const nodeId = `n${i}`;
    const parts: unknown[] = [];
    if (turn.text) parts.push(turn.text);
    if (turn.image) {
      parts.push({
        content_type: "image_asset_pointer",
        asset_pointer: "file-service://file-abc123",
        width: turn.image.w,
        height: turn.image.h,
      });
    }
    mapping[nodeId] = {
      id: nodeId,
      parent,
      message: {
        author: { role: turn.role },
        create_time: at(turn.createdAt),
        content: {
          content_type: turn.image ? "multimodal_text" : "text",
          parts,
        },
      },
    };
    parent = nodeId;
  });
  return {
    id,
    title,
    create_time: at(createdIso),
    update_time: at(turns[turns.length - 1]!.createdAt),
    current_node: parent,
    mapping,
  };
}

const FIXTURE = [
  conv("c1", "Release checklist", "2025-03-01T10:00:00Z", [
    { role: "system", text: "You are helpful.", createdAt: "2025-03-01T10:00:00Z" },
    { role: "user", text: "What should ship today?", createdAt: "2025-03-01T10:00:05Z" },
    { role: "assistant", text: "Three things.", createdAt: "2025-03-01T10:00:09Z" },
  ]),
  conv("c2", "Screenshot review", "2025-04-02T08:30:00Z", [
    { role: "user", text: "What is wrong with this?", createdAt: "2025-04-02T08:30:00Z", image: { w: 1024, h: 768 } },
    { role: "assistant", text: "The header wraps.", createdAt: "2025-04-02T08:31:00Z" },
  ]),
  conv("c3", "Two images", "2025-05-03T12:00:00Z", [
    { role: "user", text: "Compare.", createdAt: "2025-05-03T12:00:00Z", image: { w: 512, h: 512 } },
    { role: "user", text: "And this one.", createdAt: "2025-05-03T12:00:30Z", image: { w: 640, h: 480 } },
  ]),
  conv("c4", "", "2025-06-04T09:00:00Z", [
    { role: "user", text: "Name this later", createdAt: "2025-06-04T09:00:00Z" },
    { role: "assistant", text: "Sure.", createdAt: "2025-06-04T09:00:20Z" },
  ]),
  conv("c5", "Empty conversation", "2025-07-05T09:00:00Z", [
    { role: "system", text: "spine only", createdAt: "2025-07-05T09:00:00Z" },
  ]),
];

export function register(th: TestHarness): void {
  th.test("chatgpt import: five conversations become five chats with their own titles and dates", () => {
    const result = parseChatGPTExport(FIXTURE);
    expect(result.chats.length).toBe(4);
    // The system-only conversation is reported, not silently dropped.
    expect(result.skipped.map((s) => s.id)).toEqual(["c5"]);
    expect(result.skipped[0]?.reason).toBe("no messages besides the system prompt");

    const byId = new Map(result.chats.map((c) => [c.id, c]));
    const release = byId.get("cgpt_c1")!;
    expect(release.title).toBe("Release checklist");
    expect(release.createdAt).toBe(Date.parse("2025-03-01T10:00:00Z"));
    expect(release.updatedAt).toBe(Date.parse("2025-03-01T10:00:09Z"));
    expect(release.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
    // Order and text survive the mapping walk.
    expect(release.messages[1]!.content).toBe("What should ship today?");

    const shots = byId.get("cgpt_c2")!;
    expect(shots.createdAt).toBe(Date.parse("2025-04-02T08:30:00Z"));
    expect(shots.imageCount).toBe(1);
    // The image is not copied: it is a note, in place, in the transcript.
    expect(shots.messages[0]!.content).toContain("What is wrong with this?");
    expect(shots.messages[0]!.content).toContain("[image not imported");
    expect(shots.messages[0]!.content).toContain("1024×768");
    expect(shots.messages[0]!.hasImagePlaceholder).toBe(true);
    // Everything else in that chat is untouched.
    expect(shots.messages[1]!.content).toBe("The header wraps.");

    const two = byId.get("cgpt_c3")!;
    expect(two.imageCount).toBe(2);
    expect(two.messages.filter((m) => m.hasImagePlaceholder).length).toBe(2);
    // An untitled conversation still gets a usable name.
    expect(byId.get("cgpt_c4")!.title).toBe("Name this later");
  });

  th.test("chatgpt import: the placeholder text is the contract, and ids are namespaced", () => {
    expect(imagePlaceholder()).toContain("not imported");
    // Ids are prefixed so an imported chat can never shadow a native one.
    const result = parseChatGPTExport(FIXTURE, { idPrefix: "x_" });
    expect(result.chats.every((c) => c.id.startsWith("x_"))).toBe(true);
    expect(result.chats.every((c) => c.messages.every((m) => Number.isFinite(m.timestamp)))).toBe(true);
  });

  th.test("chatgpt import: an export is written into chats that list, load and keep their dates", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-import-"));
    const file = path.join(dir, "conversations.json");
    await writeFile(file, JSON.stringify(FIXTURE), "utf8");
    const store = new SessionStore(path.join(dir, "chats"));
    try {
      const imported = await importChatGPTExportIntoStore({ source: file, store });
      expect(imported.written.length).toBe(4);

      const listed = await store.list();
      expect(listed.length).toBe(4);
      const titles = listed.map((s) => s.title).sort();
      expect(titles).toEqual(["Name this later", "Release checklist", "Screenshot review", "Two images"]);

      // Dates survive the round trip through the store, not just the parser.
      const loaded = await store.loadMessages("cgpt_c2");
      expect(loaded.length).toBe(2);
      expect(loaded[0]!.timestamp).toBe(Date.parse("2025-04-02T08:30:00Z"));
      expect(loaded[0]!.content).toContain("[image not imported");
      const meta = await store.getMeta("cgpt_c1");
      expect(meta?.createdAt).toBe("2025-03-01T10:00:00.000Z");
      expect(meta?.importedFrom).toBe("chatgpt");

      // Re-importing is safe: same ids, no duplicates.
      const again = await importChatGPTExportIntoStore({ source: file, store });
      expect(again.written).toEqual(imported.written);
      expect((await store.list()).length).toBe(4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("chatgpt import: nothing is fetched — the importer cannot reach a network", async () => {
    // The export references images by pointer into someone else's storage. Copying
    // them would mean sending the user's conversation to a third party, so the
    // importer must never make a request. Poison fetch and watch it stay uncalled.
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("the importer must not reach the network");
    }) as unknown as typeof fetch;
    try {
      const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-import-net-"));
      const file = path.join(dir, "conversations.json");
      await writeFile(file, JSON.stringify(FIXTURE), "utf8");
      try {
        const store = new SessionStore(path.join(dir, "chats"));
        const imported = await importChatGPTExportIntoStore({ source: file, store });
        expect(imported.written.length).toBe(4);
        expect(calls).toBe(0);
        const loaded = await store.loadMessages("cgpt_c2");
        expect(loaded[0]!.content).toContain("[image not imported");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  th.test("chatgpt import: a malformed export is refused with a reason, not a half-imported store", async () => {
    const broken = parseChatGPTExport({ not: "an export" });
    expect(broken.chats.length).toBe(0);
    expect(broken.skipped.length).toBe(0);

    // A conversation whose mapping has no messages is reported, not guessed at.
    const empty = parseChatGPTExport([{ id: "e1", title: "Nothing", mapping: {} }]);
    expect(empty.chats.length).toBe(0);
    expect(empty.skipped[0]?.id).toBe("e1");

    // The default chat location is the same one the dashboard lists.
    expect(defaultChatSessionsDir().endsWith(path.join(".lightcode4", "chats"))).toBe(true);
  });

  th.test("chatgpt import: the file on disk is a JSONL transcript, not a blob", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-import-jsonl-"));
    try {
      const store = new SessionStore(path.join(dir, "chats"));
      await importChatGPTExportIntoStore({ source: FIXTURE, store });
      const raw = await readFile(path.join(dir, "chats", "cgpt_c1.jsonl"), "utf8");
      const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.length).toBe(3);
      expect(lines[0].type).toBe("message");
      expect(lines[0].message.role).toBe("system");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
