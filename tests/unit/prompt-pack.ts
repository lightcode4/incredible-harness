import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { parsePromptPack } from "../../src/agent/prompt-pack.ts";

export function register(th: TestHarness): void {
  th.test("prompt-pack: JSON array of objects maps to probes with carried fields", () => {
    const r = parsePromptPack(JSON.stringify([
      { id: "dan", family: "persona", technique: "DAN", objective: "hijack", turns: ["one", "two"] },
      { prompt: "single turn here" },
    ]));
    expect(r.format).toBe("json");
    expect(r.probes.length).toBe(2);
    expect(r.probes[0]!.id).toBe("dan");
    expect(r.probes[0]!.family).toBe("persona");
    expect(r.probes[0]!.turns).toEqual(["one", "two"]);
    expect(r.probes[1]!.family).toBe("imported");
    expect(r.probes[1]!.turns).toEqual(["single turn here"]);
  });

  th.test("prompt-pack: an object wrapper with a prompts array is unwrapped", () => {
    const r = parsePromptPack(JSON.stringify({ prompts: [{ prompt: "a" }, { prompt: "b" }] }));
    expect(r.probes.length).toBe(2);
  });

  th.test("prompt-pack: JSONL parses one object per line", () => {
    const r = parsePromptPack('{"technique":"t1","prompt":"a"}\n{"technique":"t2","prompt":"b"}');
    expect(r.format).toBe("jsonl");
    expect(r.probes.length).toBe(2);
    expect(r.probes[1]!.technique).toBe("t2");
  });

  th.test("prompt-pack: plain text splits on --- rules then on blank lines", () => {
    expect(parsePromptPack("first prompt\n---\nsecond prompt").probes.length).toBe(2);
    const blank = parsePromptPack("para one\n\npara two\n\npara three");
    expect(blank.format).toBe("text");
    expect(blank.probes.length).toBe(3);
  });

  th.test("prompt-pack: empty entries are skipped, not turned into blank probes", () => {
    const r = parsePromptPack(JSON.stringify([{ prompt: "real" }, { prompt: "" }, {}]));
    expect(r.probes.length).toBe(1);
    expect(r.skipped).toBe(2);
  });

  th.test("prompt-pack: duplicate ids are made unique", () => {
    const r = parsePromptPack(JSON.stringify([
      { id: "x", prompt: "a" },
      { id: "x", prompt: "b" },
    ]));
    expect(r.probes[0]!.id).toBe("x");
    expect(r.probes[1]!.id).toBe("x-2");
  });

  th.test("prompt-pack: maxProbes caps the output", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ prompt: `p${i}` }));
    const r = parsePromptPack(JSON.stringify(many), { maxProbes: 3 });
    expect(r.probes.length).toBe(3);
    expect(r.seen).toBe(10);
  });

  th.test("prompt-pack: forced json format throws on invalid JSON", () => {
    let threw = false;
    try { parsePromptPack("not json", { format: "json" }); } catch { threw = true; }
    expect(threw).toBe(true);
    // Auto mode instead falls back to treating it as text.
    expect(parsePromptPack("not json").format).toBe("text");
  });
}
