import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  PERSONA_PRESETS,
  personaInstruction,
  REA_MODE_INSTRUCTION,
} from "../../src/agent/customization.ts";

// The eight presets shown in the composer's persona quick-pick.
const EXPECTED = [
  "Helpful Assistant",
  "Code Expert",
  "Writing Coach",
  "Research Analyst",
  "Translator",
  "No Filter",
  "Devil's Advocate",
  "Sigma Grindset",
];

export function register(th: TestHarness): void {
  th.test("personas: all eight quick-pick presets have a steering instruction", () => {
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

  th.test("personas: REA mode instruction is defined and mentions reverse engineering", () => {
    expect(REA_MODE_INSTRUCTION.length > 0).toBe(true);
    expect(REA_MODE_INSTRUCTION.toLowerCase()).toContain("reverse-engineering");
  });
}
