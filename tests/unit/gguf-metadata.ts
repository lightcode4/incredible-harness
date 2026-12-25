import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  clampContextToTrained,
  isMoEFromMetadata,
  parseGgufMetadata,
  readGgufMetadata,
  recommendedGpuLayers,
} from "../../src/agent/providers/gguf-metadata.ts";
import { buildLlamaServerArgs } from "../../src/agent/providers/llamacpp-runtime.ts";

// --- Minimal GGUF v3 writer, little-endian, mirroring the on-disk layout. ---
const T = { U32: 4, F32: 6, BOOL: 7, STRING: 8, ARRAY: 9, U64: 10 } as const;

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}
function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}
function gstr(s: string): Buffer {
  const body = Buffer.from(s, "utf8");
  return Buffer.concat([u64(body.length), body]);
}
function kvU32(key: string, val: number): Buffer {
  return Buffer.concat([gstr(key), u32(T.U32), u32(val)]);
}
function kvStr(key: string, val: string): Buffer {
  return Buffer.concat([gstr(key), u32(T.STRING), gstr(val)]);
}
function kvBool(key: string, val: boolean): Buffer {
  return Buffer.concat([gstr(key), u32(T.BOOL), Buffer.from([val ? 1 : 0])]);
}
/** A STRING array; `declaredCount` may exceed the real items to simulate truncation. */
function kvStrArray(key: string, items: string[], declaredCount = items.length): Buffer {
  return Buffer.concat([
    gstr(key),
    u32(T.ARRAY),
    u32(T.STRING),
    u64(declaredCount),
    ...items.map(gstr),
  ]);
}
function buildGguf(kvs: Buffer[], opts?: { version?: number; tensorCount?: number }): Buffer {
  return Buffer.concat([
    u32(0x46554747), // "GGUF"
    u32(opts?.version ?? 3),
    u64(opts?.tensorCount ?? 0),
    u64(kvs.length),
    ...kvs,
  ]);
}

/**
 * GGUF header introspection — the runtime reads the model's real layer count,
 * trained context, and expert count from the file header instead of guessing from
 * its filename, so `-ngl`, `-c`, and MoE handling are set from truth. The parser
 * is exercised against hand-built headers; no real model file is needed.
 */
export function register(th: TestHarness): void {
  const moeHeader = () =>
    buildGguf([
      kvStr("general.architecture", "qwen3moe"),
      kvStr("general.name", "Qwen3 MoE Test"),
      kvU32("qwen3moe.block_count", 48),
      kvU32("qwen3moe.context_length", 262144),
      kvU32("qwen3moe.embedding_length", 4096),
      kvU32("qwen3moe.attention.head_count", 32),
      kvU32("qwen3moe.expert_count", 128),
      kvU32("qwen3moe.expert_used_count", 8),
      kvBool("general.some_flag", true),
      kvStr("tokenizer.chat_template", "{% for m in messages %}{{m.content}}{% endfor %}"),
    ]);

  th.test("gguf — reads architecture, layers, context, and experts from the header", async () => {
    const meta = parseGgufMetadata(moeHeader());
    expect(meta !== null).toBe(true);
    expect(meta!.version).toBe(3);
    expect(meta!.architecture).toBe("qwen3moe");
    expect(meta!.name).toBe("Qwen3 MoE Test");
    expect(meta!.blockCount).toBe(48);
    expect(meta!.contextLength).toBe(262144);
    expect(meta!.embeddingLength).toBe(4096);
    expect(meta!.headCount).toBe(32);
    expect(meta!.expertCount).toBe(128);
    expect(meta!.expertUsedCount).toBe(8);
    expect(meta!.hasChatTemplate).toBe(true);
    expect(meta!.complete).toBe(true);
  });

  th.test("gguf — arch-prefixed keys resolve even when they precede general.architecture", async () => {
    // block_count written BEFORE general.architecture, to prove order-independence.
    const buf = buildGguf([
      kvU32("llama.block_count", 32),
      kvU32("llama.context_length", 8192),
      kvStr("general.architecture", "llama"),
    ]);
    const meta = parseGgufMetadata(buf)!;
    expect(meta.architecture).toBe("llama");
    expect(meta.blockCount).toBe(32);
    expect(meta.contextLength).toBe(8192);
    expect(meta.expertCount).toBe(null); // dense model: key absent
  });

  th.test("gguf — recommendedGpuLayers is block_count+1, or 99 when unknown", async () => {
    const meta = parseGgufMetadata(moeHeader())!;
    expect(recommendedGpuLayers(meta)).toBe(49); // 48 layers + output
    expect(recommendedGpuLayers(null)).toBe(99);
    const dense = parseGgufMetadata(buildGguf([kvStr("general.architecture", "llama")]))!;
    expect(recommendedGpuLayers(dense)).toBe(99); // block_count unknown
  });

  th.test("gguf — MoE is detected from expert_count, not the filename", async () => {
    expect(isMoEFromMetadata(parseGgufMetadata(moeHeader()))).toBe(true);
    const dense = parseGgufMetadata(
      buildGguf([kvStr("general.architecture", "llama"), kvU32("llama.expert_count", 1)]),
    );
    expect(isMoEFromMetadata(dense)).toBe(false); // exactly 1 expert = dense
    const noKey = parseGgufMetadata(buildGguf([kvStr("general.architecture", "llama")]));
    expect(isMoEFromMetadata(noKey)).toBe(undefined); // unknown -> caller keeps its heuristic
  });

  th.test("gguf — context is clamped to the trained window, never beyond", async () => {
    const meta = parseGgufMetadata(moeHeader())!; // trained 262144
    expect(clampContextToTrained(1_000_000, meta)).toBe(262144);
    expect(clampContextToTrained(32768, meta)).toBe(32768); // under trained -> unchanged
    expect(clampContextToTrained(undefined, meta)).toBe(undefined);
    expect(clampContextToTrained(999, null)).toBe(999); // unknown trained -> unchanged
  });

  th.test("gguf — non-GGUF, too-short, and v1 buffers return null", async () => {
    expect(parseGgufMetadata(Buffer.from("not a gguf file at all"))).toBe(null);
    expect(parseGgufMetadata(Buffer.alloc(4))).toBe(null);
    const v1 = buildGguf([kvStr("general.architecture", "llama")], { version: 1 });
    expect(parseGgufMetadata(v1)).toBe(null);
  });

  th.test("gguf — a token array that overruns the buffer yields partial metadata, not a throw", async () => {
    const full = buildGguf([
      kvStr("general.architecture", "llama"),
      kvU32("llama.block_count", 80),
      kvU32("llama.context_length", 131072),
      // Declares 1,000,000 tokens but only ships 2 — the rest is "off the end".
      kvStrArray("tokenizer.ggml.tokens", ["<a>", "<b>"], 1_000_000),
    ]);
    // Cut the buffer right after the two real tokens so the declared count overruns.
    const truncated = full.subarray(0, full.length - 4);
    const meta = parseGgufMetadata(truncated)!;
    expect(meta.complete).toBe(false); // stopped early on the giant array
    expect(meta.architecture).toBe("llama"); // but the facts before it survived
    expect(meta.blockCount).toBe(80);
    expect(meta.contextLength).toBe(131072);
  });

  th.test("gguf — readGgufMetadata reads a real file head and tolerates bad paths", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gguf-test-"));
    try {
      const modelPath = path.join(dir, "test-model.gguf");
      await writeFile(modelPath, moeHeader());
      const meta = await readGgufMetadata(modelPath);
      expect(meta !== null).toBe(true);
      expect(meta!.blockCount).toBe(48);
      expect(meta!.expertCount).toBe(128);

      // A non-GGUF file parses to null; a missing path returns null without throwing.
      const junk = path.join(dir, "notes.txt");
      await writeFile(junk, "hello world");
      expect(await readGgufMetadata(junk)).toBe(null);
      expect(await readGgufMetadata(path.join(dir, "nope.gguf"))).toBe(null);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  th.test("gguf — the arg builder clamps -c to trained context and honours the MoE override", async () => {
    // Requested 1,000,000 but trained for 32,768 -> clamp.
    const clamped = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      contextSize: 1_000_000,
      trainedContextTokens: 32768,
    });
    const ci = clamped.indexOf("-c");
    expect(clamped[ci + 1]).toBe("32768");

    // A non-MoE filename, but the header says MoE: the moe_hybrid preset must offload experts.
    const forcedMoE = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      speedPreset: "moe_hybrid",
      isMoEOverride: true,
      modelSizeBytes: 1000,
      totalRamBytesOverride: 64 * 1024 ** 3,
    });
    expect(forcedMoE).toContain("--n-cpu-moe");

    // A MoE filename, but the header says dense: the override suppresses expert offload.
    const forcedDense = buildLlamaServerArgs({
      modelPath: "/models/mixtral-8x7b.gguf",
      port: 9090,
      speedPreset: "moe_hybrid",
      isMoEOverride: false,
      modelSizeBytes: 1000,
      totalRamBytesOverride: 64 * 1024 ** 3,
    });
    expect(forcedDense).not.toContain("--n-cpu-moe");
  });
}
