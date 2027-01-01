import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildCharacterRecord,
  canTrain,
  validateCharacterInput,
  MAX_PHOTOS,
} from "../../src/ui/characters.ts";

export function register(th: TestHarness): void {
  th.test("characters: validation requires a name and at least one photo", () => {
    expect(validateCharacterInput("", ["a.png"])).toBe("name is required");
    expect(validateCharacterInput("   ", ["a.png"])).toBe("name is required");
    expect(validateCharacterInput("Ada", [])).toBe("at least one photo is required");
    expect(validateCharacterInput("Ada", "a.png")).toBe("at least one photo is required");
    expect(validateCharacterInput("Ada", ["a.png"])).toBe(null);
  });

  th.test("characters: validation rejects too many photos and empty entries", () => {
    const tooMany = Array.from({ length: MAX_PHOTOS + 1 }, (_, i) => `p${i}.png`);
    expect(validateCharacterInput("Ada", tooMany)).toContain("at most");
    expect(validateCharacterInput("Ada", ["a.png", ""])).toBe("each photo must be a non-empty path");
  });

  th.test("characters: a new record is trimmed and starts in the saved state", () => {
    const rec = buildCharacterRecord({ name: "  Ada  ", photos: [" a.png ", "b.png"] }, "id-1", 1234);
    expect(rec.name).toBe("Ada");
    expect(rec.photos).toEqual(["a.png", "b.png"]);
    expect(rec.id).toBe("id-1");
    expect(rec.createdAt).toBe(1234);
    expect(rec.status).toBe("saved");
    expect(rec.loraPath).toBe(undefined);
  });

  th.test("characters: canTrain needs the recommended 4+ photos", () => {
    const few = buildCharacterRecord({ name: "A", photos: ["1.png", "2.png", "3.png"] }, "i", 0);
    const enough = buildCharacterRecord({ name: "A", photos: ["1.png", "2.png", "3.png", "4.png"] }, "i", 0);
    expect(canTrain(few)).toBe(false);
    expect(canTrain(enough)).toBe(true);
  });
}
