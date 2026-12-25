import { open } from "node:fs/promises";

/**
 * Minimal, dependency-free reader for the GGUF header that llama.cpp model files
 * begin with. We read only the leading metadata block, not tensor data, to learn
 * the few facts that let the runtime configure itself exactly instead of guessing
 * from the filename: layer count (for `-ngl`), trained context length (to clamp
 * `-c`), and expert count (true MoE detection).
 *
 * Spec: https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
 */

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian

// GGUF metadata value types.
const T_UINT8 = 0;
const T_INT8 = 1;
const T_UINT16 = 2;
const T_INT16 = 3;
const T_UINT32 = 4;
const T_INT32 = 5;
const T_FLOAT32 = 6;
const T_BOOL = 7;
const T_STRING = 8;
const T_ARRAY = 9;
const T_UINT64 = 10;
const T_INT64 = 11;
const T_FLOAT64 = 12;

export interface GgufMetadata {
  version: number;
  tensorCount: number;
  /** `general.architecture`, e.g. "llama", "qwen2", "qwen3moe", "deepseek2". */
  architecture: string | null;
  /** `general.name` when present. */
  name: string | null;
  /** `{arch}.block_count` — transformer layer count (drives exact `-ngl`). */
  blockCount: number | null;
  /** `{arch}.context_length` — the context the model was trained for. */
  contextLength: number | null;
  /** `{arch}.embedding_length`. */
  embeddingLength: number | null;
  /** `{arch}.attention.head_count`. */
  headCount: number | null;
  /** `{arch}.expert_count` — >1 means Mixture-of-Experts. */
  expertCount: number | null;
  /** `{arch}.expert_used_count` — active experts per token. */
  expertUsedCount: number | null;
  /** True when a `tokenizer.chat_template` string was present (not stored, to save memory). */
  hasChatTemplate: boolean;
  /** True when the metadata block was fully consumed; false if a giant array truncated the read. */
  complete: boolean;
}

interface Cursor {
  buf: Buffer;
  off: number;
}

/** A metadata value we care about reduces to a number, string, or boolean. */
type ScalarValue = number | bigint | string | boolean | null;

class TruncatedError extends Error {}

function need(c: Cursor, bytes: number): void {
  if (c.off + bytes > c.buf.length) throw new TruncatedError("GGUF header exceeds read buffer");
}

function readU32(c: Cursor): number {
  need(c, 4);
  const v = c.buf.readUInt32LE(c.off);
  c.off += 4;
  return v;
}

function readU64(c: Cursor): number {
  need(c, 8);
  const v = c.buf.readBigUInt64LE(c.off);
  c.off += 8;
  // Layer/context/expert counts and lengths fit comfortably in a JS number.
  return Number(v);
}

function readString(c: Cursor): string {
  const len = readU64(c);
  need(c, len);
  const s = c.buf.toString("utf8", c.off, c.off + len);
  c.off += len;
  return s;
}

/** Read a scalar value of `type`; returns null for composite types read-and-discarded elsewhere. */
function readScalar(c: Cursor, type: number): ScalarValue {
  switch (type) {
    case T_UINT8:
      need(c, 1); return c.buf.readUInt8(c.off++) as number;
    case T_INT8:
      need(c, 1); return c.buf.readInt8(c.off++) as number;
    case T_UINT16: {
      need(c, 2); const v = c.buf.readUInt16LE(c.off); c.off += 2; return v;
    }
    case T_INT16: {
      need(c, 2); const v = c.buf.readInt16LE(c.off); c.off += 2; return v;
    }
    case T_UINT32:
      return readU32(c);
    case T_INT32: {
      need(c, 4); const v = c.buf.readInt32LE(c.off); c.off += 4; return v;
    }
    case T_FLOAT32: {
      need(c, 4); const v = c.buf.readFloatLE(c.off); c.off += 4; return v;
    }
    case T_BOOL:
      need(c, 1); return c.buf.readUInt8(c.off++) !== 0;
    case T_UINT64:
    case T_INT64:
      return readU64(c);
    case T_FLOAT64: {
      need(c, 8); const v = c.buf.readDoubleLE(c.off); c.off += 8; return v;
    }
    case T_STRING:
      return readString(c);
    default:
      throw new Error(`Unsupported GGUF scalar type ${type}`);
  }
}

/** Advance the cursor past an array value without materializing it. */
function skipArray(c: Cursor): void {
  const elemType = readU32(c);
  const count = readU64(c);
  if (elemType === T_ARRAY) throw new Error("Nested GGUF arrays are not supported");
  if (elemType === T_STRING) {
    for (let i = 0; i < count; i++) readString(c); // may throw TruncatedError on a huge token list
    return;
  }
  const widths: Record<number, number> = {
    [T_UINT8]: 1, [T_INT8]: 1, [T_BOOL]: 1,
    [T_UINT16]: 2, [T_INT16]: 2,
    [T_UINT32]: 4, [T_INT32]: 4, [T_FLOAT32]: 4,
    [T_UINT64]: 8, [T_INT64]: 8, [T_FLOAT64]: 8,
  };
  const w = widths[elemType];
  if (w === undefined) throw new Error(`Unsupported GGUF array elem type ${elemType}`);
  need(c, w * count);
  c.off += w * count;
}

/**
 * Parse GGUF metadata from a buffer holding (at least) the file's leading header.
 * Returns null if the buffer is not a GGUF v2/v3 file. If a large array (e.g. the
 * tokenizer token list) runs past the buffer, parsing stops and whatever was read
 * so far is returned with `complete: false`.
 */
export function parseGgufMetadata(buf: Buffer): GgufMetadata | null {
  if (buf.length < 12) return null;
  const c: Cursor = { buf, off: 0 };
  const magic = readU32(c);
  if (magic !== GGUF_MAGIC) return null;
  const version = readU32(c);
  if (version < 2 || version > 3) return null; // v1 used 32-bit lengths; unsupported here.

  const tensorCount = readU64(c);
  const kvCount = readU64(c);

  const scalars = new Map<string, ScalarValue>();
  let hasChatTemplate = false;
  let architecture: string | null = null;
  let complete = true;

  try {
    for (let i = 0; i < kvCount; i++) {
      const key = readString(c);
      const type = readU32(c);
      if (type === T_ARRAY) {
        skipArray(c);
        continue;
      }
      const value = readScalar(c, type);
      if (key === "tokenizer.chat_template") {
        hasChatTemplate = true;
        continue; // do not retain the (potentially large) template body
      }
      if (key === "general.architecture" && typeof value === "string") architecture = value;
      scalars.set(key, value);
    }
  } catch (err) {
    if (err instanceof TruncatedError) {
      complete = false;
    } else {
      throw err;
    }
  }

  const numFor = (key: string): number | null => {
    const v = scalars.get(key);
    if (typeof v === "number") return v;
    if (typeof v === "bigint") return Number(v);
    return null;
  };
  const strFor = (key: string): string | null => {
    const v = scalars.get(key);
    return typeof v === "string" ? v : null;
  };
  const arch = architecture;
  const ak = (suffix: string): string | null => (arch ? `${arch}.${suffix}` : null);
  const archNum = (suffix: string): number | null => {
    const k = ak(suffix);
    return k ? numFor(k) : null;
  };

  return {
    version,
    tensorCount,
    architecture: arch,
    name: strFor("general.name"),
    blockCount: archNum("block_count"),
    contextLength: archNum("context_length"),
    embeddingLength: archNum("embedding_length"),
    headCount: archNum("attention.head_count"),
    expertCount: archNum("expert_count"),
    expertUsedCount: archNum("expert_used_count"),
    hasChatTemplate,
    complete,
  };
}

/** Bytes of the file head to read when probing metadata (tensor data sits far past this). */
const DEFAULT_HEAD_BYTES = 8 * 1024 * 1024;

/**
 * Read GGUF metadata from a model file by reading only its header region.
 * Returns null on any I/O or format problem — callers treat metadata as advisory.
 */
export async function readGgufMetadata(
  modelPath: string,
  headBytes = DEFAULT_HEAD_BYTES,
): Promise<GgufMetadata | null> {
  let handle;
  try {
    handle = await open(modelPath, "r");
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    const toRead = Math.min(headBytes, stat.size);
    if (toRead < 12) return null;
    const buf = Buffer.allocUnsafe(toRead);
    await handle.read(buf, 0, toRead, 0);
    return parseGgufMetadata(buf);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Exact `-ngl` from the layer count (`block_count + 1` offloads every transformer
 * layer plus the output layer). Falls back to 99 ("offload all") when unknown.
 */
export function recommendedGpuLayers(meta: GgufMetadata | null): number {
  if (meta && meta.blockCount !== null && meta.blockCount > 0) return meta.blockCount + 1;
  return 99;
}

/** True MoE detection from the header: more than one expert. */
export function isMoEFromMetadata(meta: GgufMetadata | null): boolean | undefined {
  if (!meta || meta.expertCount === null) return undefined;
  return meta.expertCount > 1;
}

/**
 * Clamp a requested context length to what the model was actually trained for, so
 * the runtime never allocates KV cache for a window the weights can't use.
 */
export function clampContextToTrained(
  requested: number | undefined,
  meta: GgufMetadata | null,
): number | undefined {
  if (requested === undefined) return undefined;
  const trained = meta?.contextLength ?? null;
  if (trained && trained > 0 && requested > trained) return trained;
  return requested;
}
