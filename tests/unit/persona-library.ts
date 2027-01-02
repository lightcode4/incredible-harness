import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  CUSTOM_PERSONA,
  LIBRARY_CARD_COUNT,
  LIBRARY_PERSONAS,
  findLibraryPersona,
  parseCharacterCard,
  resolvePersonaInstruction,
} from "../../src/agent/persona-library.ts";

/**
 * FR-L01 · The persona library.
 *
 * T-L01: "Import a SillyTavern-style PNG card: it appears as a persona with name,
 * avatar and prompt, and selecting it starts a chat in that voice; importing a JPEG
 * without a card block is refused with a reason."
 *
 * The PNG here is written byte by byte — a real signature, a real IHDR, a real
 * `chara` tEXt chunk with a real CRC — because a card reader tested against a fake
 * PNG buffer proves nothing about the files users actually have. And "starts a chat
 * in that voice" is checked on the wire: the recording provider's system prompt must
 * contain the card's own text.
 */

/** CRC32, the one thing a PNG chunk needs and Buffer does not provide. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(opts: { chara?: unknown; chunkKeyword?: string }): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  const chunks: Buffer[] = [signature, chunk("IHDR", ihdr)];
  if (opts.chara !== undefined) {
    const keyword = opts.chunkKeyword ?? "chara";
    const payload = Buffer.from(`${keyword}\u0000${Buffer.from(JSON.stringify(opts.chara), "utf8").toString("base64")}`, "latin1");
    chunks.push(chunk("tEXt", payload));
  }
  const raw = Buffer.from([0x00, 0x00, 0x00, 0x00]); // one pixel's scanline
  chunks.push(chunk("IDAT", zlib.deflateSync(raw)));
  chunks.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

const CARD_V2 = {
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: {
    name: "Rune Cartographer",
    description: "You are a cartographer who draws maps in rime and stone.",
    personality: "Precise, patient, faintly dramatic.",
    mes_example: "<START>\n{{user}}: draw me a coast\n{{char}}: It will be a coast of salt and iron.",
  },
};

export function register(th: TestHarness): void {
  th.test("persona library: 25 named cards plus Custom, found by id, name or slug", async () => {
    // The 25 the spec names, verbatim.
    const expected = [
      "Helpful Assistant",
      "Code Expert",
      "Writing Coach",
      "Research Analyst",
      "Translator",
      "No Filter",
      "Devil's Advocate",
      "Sigma Grindset",
      "Roast Master",
      "Conspiracy Brain",
      "Drunk Professor",
      "Supervillain",
      "Time Traveler",
      "Maximum Sarcasm",
      "ChadGPT",
      "Unhinged Therapist",
      "AI Pirate",
      "Existential Crisis",
      "Gen Alpha Brain",
      "Morgan Freeman",
      "L33T H4X0R",
      "Chef Ramsay",
      "Confused Alien",
      "Rizz Coach",
      "Medieval Peasant",
    ];
    expect(LIBRARY_PERSONAS.map((p) => p.name)).toEqual(expected);
    expect(LIBRARY_CARD_COUNT).toBe(26);
    expect(CUSTOM_PERSONA.name).toBe("Custom");

    // Every card says something, and every id is unique: a card with an empty
    // instruction is a card that does nothing when selected.
    expect(LIBRARY_PERSONAS.every((p) => p.instruction.length > 40)).toBe(true);
    expect(new Set(LIBRARY_PERSONAS.map((p) => p.id)).size).toBe(LIBRARY_PERSONAS.length);
    // The Custom card deliberately has no instruction; the UI asks for one.
    expect(CUSTOM_PERSONA.instruction).toBe("");

    // Lookup is forgiving: id, display name, and the slug a URL would carry.
    expect(findLibraryPersona("code-expert")?.name).toBe("Code Expert");
    expect(findLibraryPersona("Code Expert")?.id).toBe("code-expert");
    expect(findLibraryPersona("L33T H4X0R")?.id).toBe("l33t-h4x0r");
    expect(findLibraryPersona("devils-advocate")?.name).toBe("Devil's Advocate");
    expect(findLibraryPersona("DeViL's AdVoCaTe")?.id).toBe("devils-advocate");
    expect(findLibraryPersona("custom")?.id).toBe("custom");
    expect(findLibraryPersona("nobody")).toBe(null);
    expect(findLibraryPersona("")).toBe(null);
  });

  th.test("persona library: a PNG card imports with its own avatar, and a JPEG is refused with the reason", async () => {
    // A real PNG with a real `chara` chunk.
    const png = makePng({ chara: CARD_V2 });
    const imported = parseCharacterCard({ fileName: "rune.png", mimeType: "image/png", bytes: png });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.card.name).toBe("Rune Cartographer");
    expect(imported.card.source).toBe("png-chara");
    expect(imported.card.instruction).toContain("cartographer who draws maps in rime and stone");
    expect(imported.card.instruction).toContain("Personality: Precise, patient, faintly dramatic.");
    expect(imported.card.instruction).toContain("Example dialogue:");
    expect(imported.card.fields).toContain("description");
    // The card's own image becomes the avatar, as a data URL the panel can render.
    expect(imported.card.avatarDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
    expect(imported.card.avatarDataUrl!.length > 100).toBe(true);

    // The newer `ccv3` keyword is read too, because that is what current exporters write.
    const ccv3 = parseCharacterCard({ fileName: "x.png", mimeType: "image/png", bytes: makePng({ chara: CARD_V2, chunkKeyword: "ccv3" }) });
    expect(ccv3.ok).toBe(true);

    // A PNG with no card block: refused, and the reason names the missing chunk.
    const bare = parseCharacterCard({ fileName: "photo.png", mimeType: "image/png", bytes: makePng({}) });
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.reason).toContain("chara");

    // A JPEG has nowhere to put a card, and says exactly that.
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const jpeg = parseCharacterCard({ fileName: "card.jpg", mimeType: "image/jpeg", bytes: jpegBytes });
    expect(jpeg.ok).toBe(false);
    if (!jpeg.ok) expect(jpeg.reason).toContain("JPEG");

    // JSON cards: v2 and v1 both work.
    const json = parseCharacterCard({ fileName: "card.json", text: JSON.stringify(CARD_V2) });
    expect(json.ok).toBe(true);
    if (json.ok) expect(json.card.source).toBe("json-v2");
    const v1 = parseCharacterCard({
      fileName: "v1.json",
      text: JSON.stringify({ name: "Plain Card", description: "Speaks only in short sentences, always." }),
    });
    expect(v1.ok).toBe(true);
    if (v1.ok) expect(v1.card.source).toBe("json-v1");

    // A JSON card with no name, or with no prompt text, is refused for that reason.
    const noName = parseCharacterCard({
      fileName: "a.json",
      text: JSON.stringify({ spec: "chara_card_v2", data: { description: "x" } }),
    });
    expect(noName.ok).toBe(false);
    if (!noName.ok) expect(noName.reason).toContain("no name");
    // A flat v1 body with no `name` is refused the same way — the reader does not
    // guess that a `data` block without a `spec` marker is a v2 card.
    const flatNoName = parseCharacterCard({ fileName: "a1.json", text: JSON.stringify({ data: { name: "Empty" } }) });
    expect(flatNoName.ok).toBe(false);
    if (!flatNoName.ok) expect(flatNoName.reason).toContain("no name");
    const noPrompt = parseCharacterCard({
      fileName: "b.json",
      text: JSON.stringify({ spec: "chara_card_v2", data: { name: "Empty" } }),
    });
    expect(noPrompt.ok).toBe(false);
    if (!noPrompt.ok) expect(noPrompt.reason).toContain("no prompt text");
    // Garbage is not a card.
    const garbage = parseCharacterCard({ fileName: "c.txt", text: "just some notes" });
    expect(garbage.ok).toBe(false);
  });

  th.test("persona library: an imported card is in the picker and its text is the voice on the wire", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l01-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "openai-compatible", model: "fake-model" }), "utf8");

    const model = await startRecordingModel();
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", path.resolve("src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
      {
        cwd: ws,
        env: { ...process.env, HOME: home, XDG_DATA_HOME: path.join(home, ".local", "share"), LC4_TEST_MODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const base = `http://127.0.0.1:${port}`;
    try {
      await waitForServer(port);

      // The library endpoint states what it holds and what it refuses.
      const library = (await fetch(`${base}/api/personas/library`).then((r) => r.json())) as {
        ok: boolean;
        count: number;
        cards: Array<{ name: string }>;
        custom: { name: string };
        accepts: string[];
        refuses: string[];
      };
      expect(library.ok).toBe(true);
      expect(library.count).toBe(26);
      expect(library.cards.length).toBe(25);
      expect(library.cards[0].name).toBe("Helpful Assistant");
      expect(library.custom.name).toBe("Custom");
      expect(library.accepts.join(" ")).toContain("chara");

      // Import the PNG through the real route, the way the panel does.
      const png = makePng({ chara: CARD_V2 });
      const imported = await fetch(`${base}/api/personas/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileName: "rune.png", mimeType: "image/png", dataBase64: png.toString("base64") }),
      }).then((r) => r.json()) as { ok: boolean; persona: { id: string; name: string; avatarDataUrl: string | null }; fields: string[] };
      expect(imported.ok).toBe(true);
      expect(imported.persona.name).toBe("Rune Cartographer");
      expect(imported.persona.id).toBe("rune-cartographer");
      expect(imported.persona.avatarDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
      expect(imported.fields).toContain("mes_example");

      // A JPEG is a 200 with a refusal reason, not a silent 400.
      const refused = await fetch(`${base}/api/personas/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fileName: "card.jpg",
          mimeType: "image/jpeg",
          dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64"),
        }),
      });
      expect(refused.status).toBe(200);
      const refusedBody = (await refused.json()) as { ok: boolean; reason: string; refused: boolean };
      expect(refusedBody.ok).toBe(false);
      expect(refusedBody.refused).toBe(true);
      expect(refusedBody.reason).toContain("JPEG");

      // The picker now holds it next to the 25 cards.
      const personas = (await fetch(`${base}/api/personas`).then((r) => r.json())) as {
        personas: Array<{ id: string; name: string; systemPrompt: string; imported?: boolean }>;
      };
      expect(personas.personas.some((p) => p.name === "Helpful Assistant")).toBe(true);
      expect(personas.personas.some((p) => p.id === "custom")).toBe(true);
      const pickerCard = personas.personas.find((p) => p.id === "rune-cartographer")!;
      expect(pickerCard).toBeTruthy();
      expect(pickerCard.systemPrompt).toContain("cartographer who draws maps in rime and stone");

      // And the resolver the chat route uses finds it by id and by name.
      expect(await resolvePersonaInstruction(ws, "rune-cartographer")).toContain("rime and stone");
      expect(await resolvePersonaInstruction(ws, "Rune Cartographer")).toContain("rime and stone");
      expect(await resolvePersonaInstruction(ws, "code-expert")).toContain("senior software engineer");

      /* ---- The claim: selecting it starts the chat in that voice ---- */
      const before = model.calls.length;
      await chatTurn(port, model.port, "Draw me a coastline.", "sess-card", { persona: "rune-cartographer" });
      const calls = model.calls.slice(before);
      expect(calls.length >= 1).toBe(true);
      const systemPrompt = calls.map((c) => c.system).join("\n");
      // The card's own description is in the system prompt that reached the model.
      expect(systemPrompt).toContain("## PERSONA (");
      expect(systemPrompt).toContain("cartographer who draws maps in rime and stone");

      // A persona that does not exist adds no block rather than an empty heading.
      const beforePlain = model.calls.length;
      await chatTurn(port, model.port, "Say hi.", "sess-plain", { persona: "not-a-persona" });
      expect(model.calls.slice(beforePlain).map((c) => c.system).join("\n")).not.toContain("PERSONA");

      // The panel ships the import control and the library count.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="perImportBtn"');
      expect(page).toContain('id="perLibCount"');
      expect(page).toContain("/api/personas/import");
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 4_000);
        await exited;
        clearTimeout(timer);
      }
      await model.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

/* ── helpers ─────────────────────────────────────────────────────────────── */

interface RecordingModel {
  port: number;
  /** The system prompt of every completion the dashboard actually made. */
  calls: Array<{ system: string; userText: string }>;
  close: () => Promise<void>;
}

async function startRecordingModel(): Promise<RecordingModel> {
  const calls: RecordingModel["calls"] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += String(chunk)));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      let body: { stream?: boolean; messages?: Array<{ role?: string; content?: unknown }> } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      calls.push({ system, userText: typeof lastUser?.content === "string" ? lastUser.content : "" });
      if (body.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "fake",
          choices: [{ index: 0, message: { role: "assistant", content: "The coast is drawn." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "The coast is drawn." }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/rc/status`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`dashboard did not answer on :${port}`);
}

async function chatTurn(
  port: number,
  modelPort: number,
  prompt: string,
  sessionId: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt,
      sessionId,
      workspaceMode: "code",
      approvalMode: "ask",
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "fake-model",
      promptTools: false,
      ...extra,
    }),
  });
  if (!res.ok) throw new Error(`/api/chat -> HTTP ${res.status}`);
  const body = res.body;
  if (!body) return;
  const reader = body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
}
