/**
 * Dependency-free QR Code generator (ISO/IEC 18004), enough for pairing URLs.
 *
 * Supports numeric and byte mode, error-correction level M, versions 1–10
 * (byte capacity up to 216 bytes at level M — pairing URLs are well under that).
 * Output is a crisp, scalable SVG string with a 4-module quiet zone.
 *
 * The hardest, most error-prone parts (mode encoding, padding, Reed–Solomon
 * error correction) are locked down by a known-answer test against the spec's
 * worked example ("01234567", version 1, level M) in tests/unit/qr.ts.
 */

/* ── Galois field GF(256), primitive polynomial 0x11D ─────────────────────── */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]!;
}

/** Reed–Solomon ECC: returns `ecLen` error-correction codewords for `data`. */
export function rsEncode(data: number[], ecLen: number): number[] {
  // Generator polynomial of degree ecLen, stored without its leading 1 term:
  // g(x) = (x-α^0)(x-α^1)…(x-α^(ecLen-1)).
  const divisor = new Array<number>(ecLen).fill(0);
  divisor[ecLen - 1] = 1;
  let root = 1;
  for (let i = 0; i < ecLen; i++) {
    for (let j = 0; j < ecLen; j++) {
      divisor[j] = gfMul(divisor[j]!, root);
      if (j + 1 < ecLen) divisor[j]! ^= divisor[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  // Polynomial long division; the remainder is the EC codewords.
  const result = new Array<number>(ecLen).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    for (let i = 0; i < ecLen; i++) result[i]! ^= gfMul(divisor[i]!, factor);
  }
  return result;
}

/* ── Version tables for error-correction level M ──────────────────────────── */
// Per version: EC codewords per block, then blocks as [count, dataCodewordsPerBlock][].
interface VersionSpec {
  ecPerBlock: number;
  groups: Array<[count: number, dataPerBlock: number]>;
  aligns: number[]; // alignment pattern center coordinates
}
const VERSIONS: Record<number, VersionSpec> = {
  1: { ecPerBlock: 10, groups: [[1, 16]], aligns: [] },
  2: { ecPerBlock: 16, groups: [[1, 28]], aligns: [6, 18] },
  3: { ecPerBlock: 26, groups: [[1, 44]], aligns: [6, 22] },
  4: { ecPerBlock: 18, groups: [[2, 32]], aligns: [6, 26] },
  5: { ecPerBlock: 24, groups: [[2, 43]], aligns: [6, 30] },
  6: { ecPerBlock: 16, groups: [[4, 27]], aligns: [6, 34] },
  7: { ecPerBlock: 18, groups: [[4, 31]], aligns: [6, 22, 38] },
  8: { ecPerBlock: 22, groups: [[2, 38], [2, 39]], aligns: [6, 24, 42] },
  9: { ecPerBlock: 22, groups: [[3, 36], [2, 37]], aligns: [6, 26, 46] },
  10: { ecPerBlock: 26, groups: [[4, 43], [1, 44]], aligns: [6, 28, 50] },
};

export function totalDataCodewords(v: number): number {
  return VERSIONS[v]!.groups.reduce((sum, [count, per]) => sum + count * per, 0);
}

/* ── Bit buffer ───────────────────────────────────────────────────────────── */
class BitBuffer {
  bits: number[] = [];
  put(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
}

type Mode = "numeric" | "byte";

export function detectMode(text: string): Mode {
  return /^[0-9]+$/.test(text) ? "numeric" : "byte";
}

function charCountBits(mode: Mode, version: number): number {
  if (mode === "numeric") return version <= 9 ? 10 : 12;
  return version <= 9 ? 8 : 16; // byte
}

function encodeSegment(text: string, mode: Mode, version: number): BitBuffer {
  const bb = new BitBuffer();
  if (mode === "numeric") {
    bb.put(0b0001, 4);
    bb.put(text.length, charCountBits(mode, version));
    for (let i = 0; i < text.length; i += 3) {
      const chunk = text.slice(i, i + 3);
      bb.put(parseInt(chunk, 10), chunk.length === 3 ? 10 : chunk.length === 2 ? 7 : 4);
    }
  } else {
    const bytes = new TextEncoder().encode(text);
    bb.put(0b0100, 4);
    bb.put(bytes.length, charCountBits(mode, version));
    for (const b of bytes) bb.put(b, 8);
  }
  return bb;
}

export function chooseVersion(text: string, mode: Mode): number {
  for (let v = 1; v <= 10; v++) {
    const capacityBits = totalDataCodewords(v) * 8;
    const seg = encodeSegment(text, mode, v);
    if (seg.bits.length + 4 <= capacityBits) return v; // +4 headroom for terminator
  }
  throw new Error("QR: content too long for versions 1–10 at ECC level M");
}

/** Build the final, interleaved data+EC codeword stream for the content. */
export function buildCodewords(text: string, version: number, mode: Mode): number[] {
  const spec = VERSIONS[version]!;
  const totalData = totalDataCodewords(version);
  const capacityBits = totalData * 8;
  const bb = encodeSegment(text, mode, version);

  // Terminator (up to 4 zero bits) then pad to a byte boundary.
  for (let i = 0; i < 4 && bb.bits.length < capacityBits; i++) bb.bits.push(0);
  while (bb.bits.length % 8 !== 0) bb.bits.push(0);

  // Pack bits into data codewords, then pad with the alternating 0xEC/0x11 bytes.
  const data: number[] = [];
  for (let i = 0; i < bb.bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | (bb.bits[i + j] ?? 0);
    data.push(byte);
  }
  const PADS = [0xec, 0x11];
  for (let p = 0; data.length < totalData; p++) data.push(PADS[p % 2]!);

  // Split into blocks, compute EC per block.
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let pos = 0;
  for (const [count, per] of spec.groups) {
    for (let b = 0; b < count; b++) {
      const block = data.slice(pos, pos + per);
      pos += per;
      dataBlocks.push(block);
      ecBlocks.push(rsEncode(block, spec.ecPerBlock));
    }
  }

  // Interleave data codewords, then EC codewords.
  const out: number[] = [];
  const maxData = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) out.push(block[i]!);
  }
  return out;
}

/* ── Matrix construction ──────────────────────────────────────────────────── */
// Format-info 15-bit strings for ECC level M, masks 0–7 (BCH, spec table).
const FORMAT_INFO_M = [
  "101010000010010",
  "101000100100101",
  "101111001111100",
  "101101101001011",
  "100010111111001",
  "100000011001110",
  "100111110010111",
  "100101010100000",
];

type Cell = 0 | 1 | null; // null = free data module

function emptyMatrix(size: number): Cell[][] {
  return Array.from({ length: size }, () => new Array<Cell>(size).fill(null));
}

function placeFinder(m: Cell[][], row: number, col: number): void {
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || cc < 0 || rr >= m.length || cc >= m.length) continue;
      const inRing = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const isDark =
        inRing &&
        (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      m[rr]![cc] = isDark ? 1 : 0;
    }
  }
}

function placeAlignment(m: Cell[][], centers: number[]): void {
  const size = m.length;
  for (const r of centers) {
    for (const c of centers) {
      // Skip the three that collide with finder patterns.
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const isDark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          m[r + dr]![c + dc] = isDark ? 1 : 0;
        }
      }
    }
  }
}

function reserveFormatArea(m: Cell[][], mark: Cell): void {
  const size = m.length;
  for (let i = 0; i <= 8; i++) {
    if (m[8]![i] === null) m[8]![i] = mark;
    if (m[i]![8] === null) m[i]![8] = mark;
  }
  for (let i = 0; i < 8; i++) {
    if (m[size - 1 - i]![8] === null) m[size - 1 - i]![8] = mark;
    if (m[8]![size - 1 - i] === null) m[8]![size - 1 - i] = mark;
  }
}

function buildFunctionMatrix(version: number): { m: Cell[][]; reserved: boolean[][] } {
  const size = version * 4 + 17;
  const m = emptyMatrix(size);
  // Finders + separators.
  placeFinder(m, 0, 0);
  placeFinder(m, 0, size - 7);
  placeFinder(m, size - 7, 0);
  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    const bit = (i % 2 === 0 ? 1 : 0) as Cell;
    if (m[6]![i] === null) m[6]![i] = bit;
    if (m[i]![6] === null) m[i]![6] = bit;
  }
  // Alignment patterns.
  placeAlignment(m, VERSIONS[version]!.aligns);
  // Dark module.
  m[size - 8]![8] = 1;
  // Reserve the format-info area so data placement skips it.
  reserveFormatArea(m, 0);

  const reserved = m.map((row) => row.map((cell) => cell !== null));
  return { m, reserved };
}

function placeData(m: Cell[][], reserved: boolean[][], codewords: number[]): void {
  const size = m.length;
  const bits: number[] = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--; // skip the vertical timing column
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (let c = 0; c < 2; c++) {
        const cc = col - c;
        if (reserved[row]![cc]) continue;
        m[row]![cc] = ((bits[bitIdx++] ?? 0) as Cell);
      }
    }
    upward = !upward;
  }
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(m: Cell[][], reserved: boolean[][], mask: number): Cell[][] {
  return m.map((row, r) =>
    row.map((cell, c) => {
      if (reserved[r]![c]) return cell;
      return (((cell ?? 0) ^ (maskBit(mask, r, c) ? 1 : 0)) as Cell);
    }),
  );
}

function placeFormatInfo(m: Cell[][], mask: number): void {
  const size = m.length;
  const bitsStr = FORMAT_INFO_M[mask]!;
  const bits = bitsStr.split("").map((b) => Number(b) as Cell);
  // Around top-left finder.
  for (let i = 0; i <= 5; i++) m[8]![i] = bits[i]!;
  m[8]![7] = bits[6]!;
  m[8]![8] = bits[7]!;
  m[7]![8] = bits[8]!;
  for (let i = 9; i <= 14; i++) m[14 - i]![8] = bits[i]!;
  // Second copy: bits 0–6 up the bottom-left column (rows size-1 .. size-7, which
  // stops short of the dark module at size-8), bits 7–14 along the top-right row.
  for (let i = 0; i <= 6; i++) m[size - 1 - i]![8] = bits[i]!;
  for (let i = 7; i <= 14; i++) m[8]![size - 15 + i] = bits[i]!;
}

function penalty(m: Cell[][]): number {
  const size = m.length;
  let score = 0;
  const at = (r: number, c: number): number =>
    r >= 0 && c >= 0 && r < size && c < size && m[r]![c] ? 1 : 0;

  // Rule 1: runs of 5+ equal modules in each row and column.
  for (let i = 0; i < size; i++) {
    let runRow = 1;
    let runCol = 1;
    for (let j = 1; j < size; j++) {
      // rows
      if (at(i, j) === at(i, j - 1)) runRow++;
      else {
        if (runRow >= 5) score += 3 + (runRow - 5);
        runRow = 1;
      }
      // columns
      if (at(j, i) === at(j - 1, i)) runCol++;
      else {
        if (runCol >= 5) score += 3 + (runCol - 5);
        runCol = 1;
      }
    }
    if (runRow >= 5) score += 3 + (runRow - 5);
    if (runCol >= 5) score += 3 + (runCol - 5);
  }

  // Rule 2: 2x2 blocks of one color.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c);
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3;
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns (with a 4-module light border).
  const pat1 = "10111010000";
  const pat2 = "00001011101";
  for (let a = 0; a < size; a++) {
    for (let b = 0; b <= size - 11; b++) {
      let row = "";
      let col = "";
      for (let k = 0; k < 11; k++) {
        row += at(a, b + k);
        col += at(b + k, a);
      }
      if (row === pat1 || row === pat2) score += 40;
      if (col === pat1 || col === pat2) score += 40;
    }
  }

  // Rule 4: dark/light balance.
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += at(r, c);
  const ratio = (dark / (size * size)) * 100;
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;
  return score;
}

/** Produce the final black/white module matrix for `text`. */
export function qrMatrix(text: string): boolean[][] {
  const mode = detectMode(text);
  const version = chooseVersion(text, mode);
  const codewords = buildCodewords(text, version, mode);
  const { m: base, reserved } = buildFunctionMatrix(version);
  placeData(base, reserved, codewords);

  let best: Cell[][] | null = null;
  let bestScore = Infinity;
  let bestMask = 0;
  for (let mask = 0; mask < 8; mask++) {
    const masked = applyMask(base, reserved, mask);
    placeFormatInfo(masked, mask);
    const score = penalty(masked);
    if (score < bestScore) {
      bestScore = score;
      best = masked;
      bestMask = mask;
    }
  }
  void bestMask;
  return best!.map((row) => row.map((cell) => cell === 1));
}

/** Render `text` as a QR code SVG string (modules scaled, 4-module quiet zone). */
export function qrSvg(text: string, opts: { scale?: number; quiet?: number } = {}): string {
  const scale = Math.max(1, Math.floor(opts.scale ?? 4));
  const quiet = opts.quiet ?? 4;
  const matrix = qrMatrix(text);
  const size = matrix.length;
  const dim = (size + quiet * 2) * scale;
  let rects = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r]![c]) {
        const x = (c + quiet) * scale;
        const y = (r + quiet) * scale;
        rects += `<rect x="${x}" y="${y}" width="${scale}" height="${scale}"/>`;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    `<rect width="${dim}" height="${dim}" fill="#ffffff"/>` +
    `<g fill="#000000">${rects}</g></svg>`
  );
}
