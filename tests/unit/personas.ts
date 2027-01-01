import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  PERSONA_PRESETS,
  personaInstruction,
  REA_MODE_INSTRUCTION,
} from "../../src/agent/customization.ts";

// The nine presets shown in the composer's persona quick-pick.
const EXPECTED = [
  "Helpful Assistant",
  "Code Expert",
  "Writing Coach",
  "Research Analyst",
  "Translator",
  "No Filter",
  "Devil's Advocate",
  "Sigma Grindset",
  "Perfect Cartographer",
];

export function register(th: TestHarness): void {
  th.test("personas: all nine quick-pick presets have a steering instruction", () => {
    for (const name of EXPECTED) {
      const instr = personaInstruction(name);
      expect(instr.length > 0).toBe(true);
    }
    expect(Object.keys(PERSONA_PRESETS).length).toBe(EXPECTED.length);
  });

  th.test("personas: lookup is case-insensitive and trims whitespace", () => {
    expect(personaInstruction("CODE EXPERT")).toBe(personaInstruction("Code Expert"));
    expect(personaInstruction("  no filter  ")).toBe(personaInstruction("No Filter"));
    expect(personaInstruction("Devil's Advocate").length > 0).toBe(true);
  });

  th.test("personas: unknown or empty names yield no instruction", () => {
    expect(personaInstruction("")).toBe("");
    expect(personaInstruction(undefined)).toBe("");
    expect(personaInstruction(null)).toBe("");
    expect(personaInstruction("Not A Persona")).toBe("");
  });

  th.test("personas: each preset carries its display label", () => {
    for (const name of EXPECTED) {
      expect(PERSONA_PRESETS[name.toLowerCase()]!.label).toBe(name);
    }
  });

  th.test("personas: distinct personas give distinct steering", () => {
    const codeExpert = personaInstruction("Code Expert");
    const translator = personaInstruction("Translator");
    const devil = personaInstruction("Devil's Advocate");
    expect(codeExpert).not.toBe(translator);
    expect(codeExpert).not.toBe(devil);
    expect(translator).not.toBe(devil);
  });

  th.test("personas: Perfect Cartographer carries the full Rune-Carto v13.1 codex", () => {
    const doc = personaInstruction("Perfect Cartographer");
    expect(doc).toBe(personaInstruction("PERFECT CARTOGRAPHER"));
    expect(doc.length > 20_000).toBe(true);
    expect(doc.startsWith("ᚱᚢᚾᛟ-ᚲᚨᚱᛏᛟ v13.1: THE PERFECT CARTOGRAPHER")).toBe(true);
    expect(doc).toContain("ᚾ.1 THE FOUR WALLS");
    expect(doc).toContain("A4 BANNED REGISTER");
    expect(doc).toContain("SEAL: PERFECT-CARTO-6f549391");
  });

  // A9: the 8 hex is the first eight characters of SHA-256 over every byte
  // strictly before the seal line. Recompute it instead of trusting the copy,
  // so any edit to the codex that forgets to reseal fails here.
  th.test("personas: Perfect Cartographer's seal recomputes to its stated value", () => {
    const doc = personaInstruction("Perfect Cartographer");
    const marker = "SEAL: PERFECT-CARTO-";
    const at = doc.lastIndexOf(marker);
    expect(at > 0).toBe(true);
    const sealed = doc.slice(0, at);
    const stated = doc.slice(at + marker.length).trim();
    const computed = createHash("sha256")
      .update(Buffer.from(sealed, "utf8"))
      .digest("hex")
      .slice(0, 8);
    expect(stated).toBe(computed);
    // The document ends the instant after the seal line and one newline.
    expect(doc.endsWith(`${marker}${stated}`)).toBe(true);
  });

  th.test("personas: dashboard quick-pick lists every server preset", async () => {
    const html = await readFile(new URL("../../src/ui/dashboard.html", import.meta.url), "utf8");
    const block = html.slice(html.indexOf("const PERSONAS = ["), html.indexOf("];", html.indexOf("const PERSONAS = [")));
    for (const name of EXPECTED) {
      expect(block).toContain(`"${name}"`);
    }
  });

  th.test("personas: REA mode instruction is defined and mentions reverse engineering", () => {
    expect(REA_MODE_INSTRUCTION.length > 0).toBe(true);
    expect(REA_MODE_INSTRUCTION.toLowerCase()).toContain("reverse-engineering");
  });
}
