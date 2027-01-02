import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  PERSONA_PRESETS,
  personaInstruction,
} from "../../src/agent/customization.ts";
import { SessionStore } from "../../src/agent/session.ts";
import {
  appendVoiceTurn,
  createVoiceSession,
  openInChat,
  openVoiceSessionFromChat,
  VOICE_SESSIONS_LEDGER,
} from "../../src/agent/voice-session.ts";

/**
 * FR-E11 · Voice session from a chat.
 *
 * T-E11: "Start voice inside a persona chat: the greeting style matches the
 * persona, and 'Open in Chat' shows the same transcript in that chat."
 *
 * Both halves are asserted as facts rather than labels. The greeting is compared
 * against a neutral greeting and against the persona's own preset, and "the same
 * transcript" means the voice turns were appended to the chat's own JSONL — so
 * reading the chat afterwards returns them, in order, with the chat's earlier
 * messages still there. A copy-correctly bug would pass a UI check and fail here.
 */

async function store(dir: string): Promise<SessionStore> {
  const s = new SessionStore(path.join(dir, ".harness", "sessions"));
  return s;
}

export function register(th: TestHarness): void {
  th.test("voice session: opening inside a persona chat inherits its persona and provider, and the greeting is the persona's", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-vs-open-"));
    try {
      const s = await store(dir);
      const chatId = "chat_persona";
      await s.init(chatId, { title: "Refactor chat" });
      await s.updateMeta(chatId, {
        title: "Refactor chat",
        mode: "chat",
        persona: "Code Expert",
        provider: "ollama",
        model: "llama3.1:8b",
      });
      await s.appendMessage(chatId, { role: "user", content: "why is my build slow?" });

      const opened = await openVoiceSessionFromChat({
        store: s,
        chatId,
        workspaceDir: dir,
        config: { provider: "something-else", model: "other-model" },
      });
      expect(opened.ok).toBe(true);
      const session = opened.session!;
      // The chat's own record wins over the workspace default.
      expect(session.persona).toBe("Code Expert");
      expect(session.provider).toBe("ollama");
      expect(session.model).toBe("llama3.1:8b");
      expect(session.lineage).toEqual({ persona: "chat", provider: "chat", model: "chat" });
      expect(opened.warnings).toEqual([]);
      // The persona's instruction comes from the same preset the chat uses.
      expect(session.personaInstruction).toBe(personaInstruction("Code Expert"));
      expect(session.personaInstruction.length).toBeGreaterThan(20);

      // Greeting style matches the persona: it is the persona's line, and it is
      // not the neutral one, and it is not some other persona's line.
      expect(session.greeting).toContain("building or fixing");
      expect(session.greeting).not.toBe(opened.session === undefined ? "" : "Voice is listening. Ask me anything.");
      expect(session.greeting).not.toContain("translate");
      // And a different persona greets differently.
      const writer = await store(path.join(dir, "other"));
      await writer.init("chat_writer", { title: "w" });
      await writer.updateMeta("chat_writer", { persona: "Writing Coach" });
      const w = await openVoiceSessionFromChat({ store: writer, chatId: "chat_writer", workspaceDir: dir });
      expect(w.session!.greeting).toContain("tighten");
      expect(w.session!.greeting).not.toBe(session.greeting);

      // Voice turns land in the chat's own thread, so the transcript is shared.
      const one = await appendVoiceTurn({ store: s, session, text: "how do I cache the build", workspaceDir: dir });
      expect(one.ok).toBe(true);
      expect(one.turns).toBe(2);
      await appendVoiceTurn({ store: s, session, text: "use a remote cache", role: "assistant", workspaceDir: dir });

      const back = await openInChat({ store: s, session });
      expect(back.ok).toBe(true);
      expect(back.chatId).toBe(chatId);
      expect(back.title).toBe("Refactor chat");
      expect(back.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
      // The original chat message is still first: nothing was replaced.
      expect(back.messages[0].content).toBe("why is my build slow?");
      expect(back.messages[1].content).toBe("[voice] how do I cache the build");
      expect(back.messages[2].content).toBe("[voice] use a remote cache");

      // Empty turns are not written, so the transcript cannot gain blank lines.
      const blank = await appendVoiceTurn({ store: s, session, text: "   ", workspaceDir: dir });
      expect(blank.ok).toBe(false);
      expect((await s.loadMessages(chatId)).length).toBe(3);

      // The ledger remembers the binding, including where each value came from.
      const ledger = JSON.parse(await readFileSafe(path.join(dir, VOICE_SESSIONS_LEDGER)));
      const entry = ledger.sessions.find((x: { chatId: string }) => x.chatId === chatId);
      expect(entry.persona).toBe("Code Expert");
      expect(entry.lineage.provider).toBe("chat");
      expect(entry.turns).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("voice session: the plus button makes a new chat, and a chat with nothing on record says it fell back", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-vs-new-"));
    try {
      const s = await store(dir);

      // Plus button: a new chat, listed, with the persona that was chosen — not
      // one inherited from whatever chat happened to be open.
      const created = await createVoiceSession({
        store: s,
        workspaceDir: dir,
        persona: "Research Analyst",
        config: { provider: "ollama", model: "qwen2.5:7b" },
      });
      expect(created.ok).toBe(true);
      const fresh = created.session!;
      expect(fresh.chatId.startsWith("voice_")).toBe(true);
      expect(fresh.persona).toBe("Research Analyst");
      expect(fresh.greeting).toContain("dig into");
      expect(fresh.lineage).toEqual({ persona: "chat", provider: "workspace config", model: "workspace config" });
      // It is a real chat: meta written, and it shows up in the list.
      const listed = await s.list();
      expect(listed.some((x) => x.sessionId === fresh.chatId)).toBe(true);
      const meta = await s.getMeta(fresh.chatId);
      expect(meta?.persona).toBe("Research Analyst");
      expect(meta?.mode).toBe("chat");
      expect(meta?.title?.startsWith("Voice ")).toBe(true);

      // Two plus presses are two chats, not one reused id.
      const again = await createVoiceSession({ store: s, workspaceDir: dir, config: { provider: "ollama", model: "m" } });
      expect(again.session!.chatId).not.toBe(fresh.chatId);
      // With no persona chosen: the neutral greeting, and the lineage says none.
      expect(again.session!.greeting).toBe("Voice is listening. Ask me anything.");
      expect(again.session!.lineage.persona).toBe("none");

      // A chat with messages but no persona/provider on record: fall back and say so.
      const legacy = "chat_legacy";
      await s.init(legacy, { title: "Old chat" });
      await s.appendMessage(legacy, { role: "user", content: "hello from before" });
      const opened = await openVoiceSessionFromChat({
        store: s,
        chatId: legacy,
        workspaceDir: dir,
        config: { provider: "ollama", model: "llama3.1:8b" },
      });
      expect(opened.ok).toBe(true);
      expect(opened.session!.persona).toBe(null);
      expect(opened.session!.lineage.provider).toBe("workspace config");
      expect(opened.session!.lineage.model).toBe("workspace config");
      expect(opened.warnings.join(" ")).toContain("workspace default");
      expect(opened.session!.greeting).toBe("Voice is listening. Ask me anything.");

      // A chat that does not exist is not invented.
      const missing = await openVoiceSessionFromChat({ store: s, chatId: "chat_nope", workspaceDir: dir });
      expect(missing.ok).toBe(false);
      expect(String(missing.error)).toContain("no chat chat_nope");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("voice session: open, turn, open-in-chat over HTTP — the same transcript comes back", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-vs-http-"));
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

      const port = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (body: unknown) =>
        fetch(`${base}/api/voice/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      // The plus button, over the wire: a new chat for voice.
      const created = await post({ action: "new", persona: "Code Expert" });
      expect(created.status).toBe(200);
      expect(created.body.ok).toBe(true);
      const chatId = created.body.session.chatId;
      expect(created.body.session.persona).toBe("Code Expert");
      expect(created.body.session.greeting).toContain("building or fixing");
      // The workspace config is where provider and model came from, and it says so.
      expect(created.body.session.lineage.provider).toBe("workspace config");

      // A spoken turn is written to that chat.
      const turn = await post({ action: "turn", chatId, text: "open the file that fails" });
      expect(turn.status).toBe(200);
      expect(turn.body.turns).toBe(1);

      // Opening voice from that chat inherits what the chat now has on record.
      const reopened = await post({ action: "open", chatId });
      expect(reopened.status).toBe(200);
      expect(reopened.body.session.persona).toBe("Code Expert");

      // "Open in Chat": same id, same transcript.
      const inChat = await post({ action: "open-chat", chatId });
      expect(inChat.status).toBe(200);
      expect(inChat.body.chatId).toBe(chatId);
      expect(inChat.body.messages).toHaveLength(1);
      expect(inChat.body.messages[0].content).toBe("[voice] open the file that fails");

      // Refusals: voice on a chat that was never opened, and open without an id.
      expect((await post({ action: "turn", chatId: "chat_unknown", text: "x" })).status).toBe(404);
      expect((await post({ action: "open" })).status).toBe(400);
      expect((await post({ action: "open", chatId: "chat_missing" })).status).toBe(404);
      expect((await post({ action: "levitate" })).status).toBe(400);

      // GET lists what this process opened.
      const listed = await fetch(`${base}/api/voice/session`).then((r) => r.json());
      expect(listed.sessions.some((x: { chatId: string }) => x.chatId === chatId)).toBe(true);
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function readFileSafe(file: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(file, "utf8");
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
