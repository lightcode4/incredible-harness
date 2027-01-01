import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildCodewords,
  chooseVersion,
  detectMode,
  qrMatrix,
  qrSvg,
  rsEncode,
} from "../../src/agent/qr.ts";

/**
 * QR encoder correctness. The mode-encoding + Reed–Solomon pipeline is pinned to
 * the ISO/IEC 18004 worked example ("01234567", version 1, ECC level M), whose
 * data and error-correction codewords are canonical and widely published. If the
 * hard parts are right, the codewords match exactly.
 */
const KAT_DATA = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
const KAT_EC = [0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55];

export function register(th: TestHarness): void {
  th.test("qr: Reed–Solomon matches the spec worked example", () => {
    expect(rsEncode(KAT_DATA, 10)).toEqual(KAT_EC);
  });

  th.test("qr: codeword assembly matches the spec worked example (01234567, v1-M)", () => {
    expect(detectMode("01234567")).toBe("numeric");
    expect(chooseVersion("01234567", "numeric")).toBe(1);
    const cw = buildCodewords("01234567", 1, "numeric");
    expect(cw).toEqual([...KAT_DATA, ...KAT_EC]);
  });

  th.test("qr: mode detection picks byte for a URL", () => {
    expect(detectMode("http://192.168.1.5:8080/rc?token=abc")).toBe("byte");
  });

  th.test("qr: matrix has the right size and the three finder patterns", () => {
    const m = qrMatrix("http://192.168.1.5:8080/rc?token=deadbeef");
    const size = m.length;
    // size must be 4*version+17 for some supported version.
    expect((size - 17) % 4).toBe(0);
    const v = (size - 17) / 4;
    expect(v >= 1 && v <= 10).toBe(true);

    // Finder pattern: dark 7x7 ring with a 3x3 core, at all three corners.
    const finderOk = (r0: number, c0: number) => {
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 7; c++) {
          const ring = r === 0 || r === 6 || c === 0 || c === 6;
          const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          const expectDark = ring || core;
          if (m[r0 + r]![c0 + c] !== expectDark) return false;
        }
      }
      return true;
    };
    expect(finderOk(0, 0)).toBe(true);
    expect(finderOk(0, size - 7)).toBe(true);
    expect(finderOk(size - 7, 0)).toBe(true);

    // Dark module is always set just above the bottom-left finder.
    expect(m[size - 8]![8]).toBe(true);

    // Timing row alternates between the finders.
    for (let c = 8; c < size - 8; c++) {
      expect(m[6]![c]).toBe(c % 2 === 0);
    }
  });

  th.test("qr: SVG is well-formed with the expected dimensions and quiet zone", () => {
    const svg = qrSvg("http://192.168.1.5:8080/rc?token=abc123", { scale: 4, quiet: 4 });
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg.includes("</svg>")).toBe(true);
    expect(svg.includes("<rect")).toBe(true);
    const m = qrMatrix("http://192.168.1.5:8080/rc?token=abc123");
    const dim = (m.length + 8) * 4;
    expect(svg.includes(`width="${dim}"`)).toBe(true);
    expect(svg.includes(`viewBox="0 0 ${dim} ${dim}"`)).toBe(true);
  });

  th.test("qr: refuses content that is too long for versions 1–10", () => {
    let threw = false;
    try {
      qrMatrix("x".repeat(400));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
}
