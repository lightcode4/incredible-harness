import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { preprocessPromptWithCommandsAndMentions, resolveAtMentions } from "../../src/agent/command-context.ts";
import { readFileTool } from "../../src/agent/tools/builtins.ts";
import type { ToolContext } from "../../src/agent/types.ts";

/**
 * FR-C21 · `@` file mentions.
 *
 * The feature is claimed as: typing `@` inserts a file reference, the message
 * carries the *resolved* path, and the model acts on that exact file. The trap
 * this suite exists to catch: inlining the file's text while dropping the path.
 * That reads like the feature works — the model "sees" the file — but the agent
 * can no longer read, edit or diff it, and the acceptance criterion ("the model
 * reads that exact file") is silently unmet. So test 1 does the real thing: it
 * takes the path out of the block and drives `read_file` with it.
 *
 * The second trap is containment. `@link` where `link` is a symlink to a file
 * outside the workspace passes a purely lexical path check and pulls a host file
 * into the prompt. Containment is asserted on the resolved real path instead.
 */

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function ctx(workspaceDir: string): ToolContext {
  return { workspaceDir, sessionId: "chat-mentions", depth: 0 };
}

export function register(th: TestHarness): void {
  th.test("@mention: file block carries a resolved path and read_file returns that exact file", async () => {
    const ws = await tempDir("lc4-mention-file-");
    const outside = await tempDir("lc4-mention-outside-");
    try {
      await mkdir(path.join(ws, "src"), { recursive: true });
      const marker = "export const ANSWER = 42; // mention-fixture";
      await writeFile(path.join(ws, "src", "app.ts"), `${marker}\n`, "utf8");

      const { finalPrompt, contexts } = await resolveAtMentions("explain @src/app.ts", ws);
      expect(contexts.length).toBe(1);
      const block = contexts[0]!;
      expect(block.kind).toBe("file");
      expect(block.content.includes(marker)).toBe(true);

      // The path the message carries must be absolute, real, and the file itself.
      const carried = block.path;
      expect(typeof carried).toBe("string");
      expect(path.isAbsolute(carried!)).toBe(true);
      expect(finalPrompt.includes(`path="${carried}"`)).toBe(true);

      // …and a tool pointed at that path reads the same bytes the block inlined.
      const read = await readFileTool.execute({ path: carried }, ctx(ws));
      expect(read.isError === true).toBe(false);
      expect(read.content.includes(marker)).toBe(true);

      // The relative form is preserved for the human reader, the absolute one for tools.
      expect(block.source).toBe("src/app.ts");
      expect(carried!.endsWith(path.join("src", "app.ts"))).toBe(true);
      expect(carried!.startsWith(outside)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  th.test("@mention: a symlink pointing outside the workspace is refused, not inlined", async () => {
    const ws = await tempDir("lc4-mention-link-");
    try {
      const secret = path.join(ws, "..", `lc4-secret-${Date.now()}.txt`);
      const secretBody = "PRIVATE KEY MATERIAL — must never enter a prompt";
      await writeFile(secret, secretBody, "utf8");
      await symlink(secret, path.join(ws, "leak.txt"));

      const { finalPrompt, contexts, rejected } = await resolveAtMentions("look at @leak.txt", ws);
      expect(contexts.length).toBe(0);
      expect(finalPrompt.includes("PRIVATE KEY MATERIAL")).toBe(false);
      expect(rejected.length).toBe(1);
      expect(rejected[0]!.mention).toBe("@leak.txt");
      expect(/outside the workspace/.test(rejected[0]!.reason)).toBe(true);
      await rm(secret, { force: true });
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("@mention: a folder mention lists entries and carries the folder path, without walking into it", async () => {
    const ws = await tempDir("lc4-mention-dir-");
    try {
      await mkdir(path.join(ws, "src", "nested"), { recursive: true });
      await writeFile(path.join(ws, "src", "nested", "deep.ts"), "const deep = 'should-not-be-inlined';", "utf8");
      await writeFile(path.join(ws, "src", "b.ts"), "b", "utf8");

      const { contexts } = await resolveAtMentions("see @src", ws);
      expect(contexts.length).toBe(1);
      const block = contexts[0]!;
      expect(block.kind).toBe("folder");
      expect(block.path).toBe(await (await import("node:fs/promises")).realpath(path.join(ws, "src")));
      // Directories are listed, one level deep — child contents stay out of the prompt.
      expect(block.content.includes("nested/")).toBe(true);
      expect(block.content.includes("b.ts")).toBe(true);
      expect(block.content.includes("should-not-be-inlined")).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("@mention: truncation is declared in-band instead of silently dropping the tail", async () => {
    const ws = await tempDir("lc4-mention-big-");
    try {
      const body = `${"A".repeat(30_000)}TAIL_SENTINEL`;
      await writeFile(path.join(ws, "big.txt"), body, "utf8");

      const { finalPrompt, contexts } = await resolveAtMentions("summarise @big.txt", ws);
      expect(contexts.length).toBe(1);
      const block = contexts[0]!;
      expect(block.truncated).toBe(true);
      expect(block.content.includes("TAIL_SENTINEL")).toBe(false);
      expect(/truncated: showing 24000 of \d+ characters/.test(block.content)).toBe(true);
      expect(finalPrompt.includes('truncated="true"')).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("@mention: a binary file is refused rather than inlined as mojibake", async () => {
    const ws = await tempDir("lc4-mention-bin-");
    try {
      await writeFile(path.join(ws, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x42]));
      const { contexts, rejected } = await resolveAtMentions("open @blob.bin", ws);
      expect(contexts.length).toBe(0);
      expect(rejected.length).toBe(1);
      expect(/binary/.test(rejected[0]!.reason)).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("@mention: email addresses and unresolved names leave the prompt untouched", async () => {
    const ws = await tempDir("lc4-mention-none-");
    try {
      const prompt = "mail me at user@example.com and also @definitely-not-here.ts";
      const { finalPrompt, contexts } = await resolveAtMentions(prompt, ws);
      expect(contexts.length).toBe(0);
      expect(finalPrompt).toBe(prompt);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("@mention: the full preprocessor surfaces refusals to the caller", async () => {
    const ws = await tempDir("lc4-mention-pre-");
    try {
      const secret = path.join(ws, "..", `lc4-secret2-${Date.now()}.txt`);
      await writeFile(secret, "SECRET2", "utf8");
      await symlink(secret, path.join(ws, "leak2.txt"));
      const pre = await preprocessPromptWithCommandsAndMentions("@leak2.txt please", ws);
      expect(pre.rejectedMentions?.length).toBe(1);
      expect(pre.finalPrompt.includes("SECRET2")).toBe(false);
      expect(pre.resolvedContexts.length).toBe(0);
      await rm(secret, { force: true });
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
}
