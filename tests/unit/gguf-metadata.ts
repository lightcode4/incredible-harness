import { mkdtemp, readlink, rm, symlink, writeFile } from "node:fs/promises";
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
import {
  buildLlamaServerArgs,
  ensureLlamaSharedLibSymlinks,
  findCompanionDraftModel,
} from "../../src/agent/providers/llamacpp-runtime.ts";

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

  th.test("gguf — the arg builder pins continuous batching, slots, and prompt-cache reuse", () => {
    const valueOf = (args: string[], flag: string): string | undefined => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const GiB = 1024 ** 3;

    // Default agent path: deterministic slots + cont-batching + cache-reuse on,
    // independent of whichever llama-server binary resolves. Slots scale with RAM.
    const small = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      totalRamBytesOverride: 16 * GiB,
    });
    expect(small).toContain("--cont-batching");
    expect(valueOf(small, "--parallel")).toBe("2"); // < 32 GB
    expect(valueOf(small, "--cache-reuse")).toBe("256");
    // Multi-slot MUST unify the KV cache, or `-c` is split per slot (n_ctx_slot =
    // c / parallel) and the agent's system prompt overflows -> HTTP 400 -> cloud
    // fallback. This is the core "local model unusable" bug.
    expect(small).toContain("--kv-unified");

    const big = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      totalRamBytesOverride: 64 * GiB,
    });
    expect(valueOf(big, "--parallel")).toBe("4"); // >= 32 GB
    expect(big).toContain("--kv-unified");

    // A single slot needs no unified buffer (it already owns the whole -c).
    const oneSlot = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      parallelSlots: 1,
      totalRamBytesOverride: 16 * GiB,
    });
    expect(valueOf(oneSlot, "--parallel")).toBe("1");
    expect(oneSlot).not.toContain("--kv-unified");

    // Explicit overrides win; cont-batching can be turned off.
    const explicit = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      parallelSlots: 6,
      contBatching: false,
      totalRamBytesOverride: 16 * GiB,
    });
    expect(valueOf(explicit, "--parallel")).toBe("6");
    expect(explicit).not.toContain("--cont-batching");

    // The `safe` preset opts out of prompt-cache reuse; an explicit 0 also disables it.
    const safe = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      speedPreset: "safe",
      totalRamBytesOverride: 16 * GiB,
    });
    expect(safe).not.toContain("--cache-reuse");
    const noReuse = buildLlamaServerArgs({
      modelPath: "/models/plain-7b.gguf",
      port: 9090,
      cacheReuse: 0,
      totalRamBytesOverride: 16 * GiB,
    });
    expect(noReuse).not.toContain("--cache-reuse");
  });

  th.test("gguf — explicit fan-out widens the shared -c only when RAM allows", () => {
    const valueOf = (args: string[], flag: string): string => {
      const i = args.indexOf(flag);
      return args[i + 1]!;
    };
    const GiB = 1024 ** 3;
    const base = { modelPath: "/models/plain-7b.gguf", port: 9090, contextSize: 8192, parallelSlots: 4 };

    // 16 GB unified memory: no headroom multiplier — never risk a KV-cache OOM.
    expect(valueOf(buildLlamaServerArgs({ ...base, totalRamBytesOverride: 16 * GiB }), "-c")).toBe("8192");
    // 64 GB: double the shared context so four concurrent sequences don't queue.
    expect(valueOf(buildLlamaServerArgs({ ...base, totalRamBytesOverride: 64 * GiB }), "-c")).toBe("16384");
    // A heavy model (weights > 50% of RAM) suppresses the bump even on a big box.
    expect(
      valueOf(
        buildLlamaServerArgs({ ...base, totalRamBytesOverride: 64 * GiB, modelSizeBytes: 40 * GiB }),
        "-c",
      ),
    ).toBe("8192");
    // Headroom is opt-in: the RAM-scaled default slot count must not inflate -c.
    expect(
      valueOf(buildLlamaServerArgs({ modelPath: base.modelPath, port: 9090, contextSize: 8192, totalRamBytesOverride: 64 * GiB }), "-c"),
    ).toBe("8192");

    // Widening must re-clamp to the trained window. 64 GB doubles 32,768 to 65,536,
    // but a model trained for 32,768 stays pinned at its ceiling (no untrained KV).
    expect(
      valueOf(
        buildLlamaServerArgs({ ...base, contextSize: 32768, trainedContextTokens: 32768, totalRamBytesOverride: 64 * GiB }),
        "-c",
      ),
    ).toBe("32768");
    // Overshooting the ceiling clamps: 20,000 * 2 = 40,000 -> 32,768.
    expect(
      valueOf(
        buildLlamaServerArgs({ ...base, contextSize: 20000, trainedContextTokens: 32768, totalRamBytesOverride: 64 * GiB }),
        "-c",
      ),
    ).toBe("32768");
    // Within the ceiling, fan-out still grows into the trained headroom we left free.
    expect(
      valueOf(
        buildLlamaServerArgs({ ...base, contextSize: 12000, trainedContextTokens: 32768, totalRamBytesOverride: 64 * GiB }),
        "-c",
      ),
    ).toBe("24000");
  });

  th.test("gguf — a paired draft model offloads to GPU and supersedes prompt-lookup", async () => {
    const valueOf = (args: string[], flag: string): string | undefined => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const dir = await mkdtemp(path.join(os.tmpdir(), "draft-args-"));
    try {
      const draft = path.join(dir, "qwen3-0.5b-draft.gguf");
      await writeFile(draft, Buffer.from("not-a-real-gguf")); // existsSync is all the builder checks

      // Target on GPU: the tiny drafter must ride the same accelerator (-ngld), and
      // the draft model supersedes n-gram prompt-lookup (don't run both).
      const onGpu = buildLlamaServerArgs({
        modelPath: "/models/qwen3-32b.gguf",
        port: 9090,
        gpuLayers: 99,
        draftModelPath: draft,
        promptLookup: true,
      });
      expect(valueOf(onGpu, "-md")).toBe(draft);
      expect(valueOf(onGpu, "--spec-draft-n-max")).toBe("8");
      expect(valueOf(onGpu, "-ngld")).toBe("99");
      // Low-confidence speculation is skipped by default (0.75 greedy floor).
      expect(valueOf(onGpu, "--spec-draft-p-min")).toBe("0.75");
      // A draft model supersedes n-gram prompt-lookup; don't also run ngram-cache.
      expect(onGpu).not.toContain("ngram-cache");
      // The removed llama.cpp spellings must never be emitted (they error / mis-parse).
      expect(onGpu).not.toContain("--draft-max");
      expect(onGpu).not.toContain("--lookup-cache-dynamic");

      // Target on CPU: no draft GPU offload is emitted.
      const onCpu = buildLlamaServerArgs({
        modelPath: "/models/qwen3-32b.gguf",
        port: 9090,
        gpuLayers: 0,
        draftModelPath: draft,
      });
      expect(onCpu).toContain("-md");
      expect(onCpu).not.toContain("-ngld");

      // Explicit acceptance-tuning overrides, and n-min emitted only when set.
      const tuned = buildLlamaServerArgs({
        modelPath: "/models/qwen3-32b.gguf",
        port: 9090,
        gpuLayers: 99,
        draftModelPath: draft,
        draftMax: 16,
        draftMin: 2,
        draftPMin: 0.9,
      });
      expect(valueOf(tuned, "--spec-draft-n-max")).toBe("16");
      expect(valueOf(tuned, "--spec-draft-n-min")).toBe("2");
      expect(valueOf(tuned, "--spec-draft-p-min")).toBe("0.9");

      // The `safe` preset opts out of the confidence floor (speculate conservatively off).
      const safe = buildLlamaServerArgs({
        modelPath: "/models/qwen3-32b.gguf",
        port: 9090,
        gpuLayers: 99,
        draftModelPath: draft,
        speedPreset: "safe",
      });
      expect(safe).not.toContain("--spec-draft-p-min");
      expect(safe).not.toContain("--spec-draft-n-min"); // never auto-emitted

      // Without a draft, prompt-lookup is still emitted (suppression is draft-only),
      // as `--spec-type ngram-cache` — never the bare `--lookup-cache-dynamic`, which
      // in build 13729 needs a FNAME and silently swallows the following arg.
      const lookupOnly = buildLlamaServerArgs({
        modelPath: "/models/qwen3-32b.gguf",
        port: 9090,
        gpuLayers: 99,
        promptLookup: true,
      });
      expect(valueOf(lookupOnly, "--spec-type")).toBe("ngram-cache");
      expect(lookupOnly).not.toContain("--lookup-cache-dynamic");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gguf — draft auto-pairing is gated on a matching architecture family", async () => {
    const archGguf = (arch: string): Buffer =>
      buildGguf([
        kvStr("general.architecture", arch),
        kvU32(`${arch}.block_count`, 4),
        kvU32(`${arch}.context_length`, 4096),
      ]);
    const dir = await mkdtemp(path.join(os.tmpdir(), "draft-pair-"));
    try {
      const target = path.join(dir, "qwen3-32b.gguf");
      const qwenDraft = path.join(dir, "qwen3-0.5b-draft.gguf"); // dense sibling of a MoE target
      const llamaDraft = path.join(dir, "tinyllama-draft.gguf"); // wrong family
      await writeFile(target, archGguf("qwen3moe"));
      await writeFile(qwenDraft, archGguf("qwen3"));
      await writeFile(llamaDraft, archGguf("llama"));

      // Same family (qwen3moe target ↔ qwen3 draft) pairs even across MoE/dense.
      expect(await findCompanionDraftModel(target)).toBe(qwenDraft);

      // A lone cross-family drafter is refused rather than crashing the launch.
      await rm(qwenDraft, { force: true });
      expect(await findCompanionDraftModel(target)).toBe(null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gguf — version symlinks are repointed to the newest extracted lib on upgrade", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "llama-syms-"));
    try {
      // Simulate a prior install (1.2.0) with its symlinks, then a 1.3.0 drop on top.
      await writeFile(path.join(dir, "libggml-base.1.2.0.dylib"), "old");
      await writeFile(path.join(dir, "libggml-base.1.3.0.dylib"), "new");
      await symlink("libggml-base.1.2.0.dylib", path.join(dir, "libggml-base.1.dylib"));
      await symlink("libggml-base.1.2.0.dylib", path.join(dir, "libggml-base.dylib"));

      await ensureLlamaSharedLibSymlinks(dir);

      // Both links must now track the newest version, not the stale one.
      expect(await readlink(path.join(dir, "libggml-base.1.dylib"))).toBe("libggml-base.1.3.0.dylib");
      expect(await readlink(path.join(dir, "libggml-base.dylib"))).toBe("libggml-base.1.3.0.dylib");

      // A real (non-symlink) file of the same name is never clobbered.
      await rm(path.join(dir, "libggml-base.dylib"));
      await writeFile(path.join(dir, "libggml-base.dylib"), "handwritten");
      await ensureLlamaSharedLibSymlinks(dir);
      const { readFile } = await import("node:fs/promises");
      expect(await readFile(path.join(dir, "libggml-base.dylib"), "utf8")).toBe("handwritten");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
