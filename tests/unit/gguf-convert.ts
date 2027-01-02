import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { GGUF_MAGIC, probeConverter, readGgufMagic, convertToGguf } from "../../src/agent/gguf-convert.ts";
import { planQuantize, type QuantizeCapabilities } from "../../src/agent/quantize.ts";

/**
 * Safetensors → GGUF, and the handoff that made it worth writing.
 *
 * The gap this closes: FR-D16 finishes with safetensors and `llama-quantize` only
 * accepts `.gguf`, so without a conversion the abliteration lane produced weights
 * nothing in the harness could load. These tests hold the two ends of that:
 * the converter refuses to lie about its output, and the file it produces is
 * accepted by the quantiser's own planning step — no extension blocker, real
 * bytes, real magic.
 */

async function fakeConverter(dir: string, options: { magic?: string; writeNothing?: boolean; noOutfile?: boolean } = {}): Promise<string> {
  const file = path.join(dir, `convert-${Math.random().toString(36).slice(2, 7)}.mjs`);
  const help = options.noOutfile
    ? 'console.log("usage: convert_hf_to_gguf.py model_dir");'
    : 'console.log("usage: convert_hf_to_gguf.py model_dir [--outfile OUT] [--outtype f16]");';
  const body = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2);
if (argv.includes("--help")) { ${help} process.exit(0); }
const out = argv[argv.indexOf("--outfile") + 1];
${options.writeNothing ? "" : `mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([Buffer.from(${JSON.stringify(options.magic ?? "GGUF")}, "utf8"), Buffer.alloc(256, 3)]));`}
process.exit(0);
`;
  await writeFile(file, body, "utf8");
  await chmod(file, 0o755);
  return file;
}

const QUANT_CAPS: QuantizeCapabilities = {
  bin: "llama-quantize",
  available: true,
  types: ["Q4_K_M", "Q5_K_M"],
  typesFromHelp: true,
  flags: { allowRequantize: true, dryRun: true, targetBpw: false },
  help: "usage: llama-quantize",
};

export function register(th: TestHarness): void {
  th.test("gguf convert: the converter is probed for --outfile before it is trusted with a model", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-conv-probe-"));
    const saved = process.env.LC4_CONVERT_GGUF;
    const savedPy = process.env.LC4_PYTHON;
    try {
      delete process.env.LC4_CONVERT_GGUF;
      const none = await probeConverter({ python: process.execPath });
      expect(none.available).toBe(false);
      expect(String(none.error)).toContain("LC4_CONVERT_GGUF");
      expect(String(none.error)).toContain("convert_hf_to_gguf.py");

      const missing = await probeConverter({ script: path.join(dir, "nope.py"), python: process.execPath });
      expect(missing.available).toBe(false);
      expect(String(missing.error)).toContain("no such converter script");

      // A script that does not offer --outfile cannot be told where to write, and
      // guessing a path is how an artifact lands somewhere nobody looks.
      const blind = await probeConverter({ script: await fakeConverter(dir, { noOutfile: true }), python: process.execPath });
      expect(blind.available).toBe(false);
      expect(String(blind.error)).toContain("did not offer --outfile");

      const good = await probeConverter({ script: await fakeConverter(dir), python: process.execPath });
      expect(good.available).toBe(true);
      expect(good.flags.outfile).toBe(true);
      expect(good.flags.outtype).toBe(true);

      // The env var is a working entry point, not decoration.
      process.env.LC4_CONVERT_GGUF = await fakeConverter(dir);
      process.env.LC4_PYTHON = process.execPath;
      const viaEnv = await probeConverter();
      expect(viaEnv.available).toBe(true);
      expect(viaEnv.python).toBe(process.execPath);
    } finally {
      if (saved === undefined) delete process.env.LC4_CONVERT_GGUF;
      else process.env.LC4_CONVERT_GGUF = saved;
      if (savedPy === undefined) delete process.env.LC4_PYTHON;
      else process.env.LC4_PYTHON = savedPy;
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gguf convert: exit 0 is not success — the file must exist, be non-empty, and start with GGUF", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-conv-run-"));
    try {
      const source = path.join(dir, "weights");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "model.safetensors"), "shard bytes", "utf8");
      await writeFile(path.join(source, "config.json"), "{}", "utf8");

      // The happy path: a real file with the real magic.
      const ok = await convertToGguf({
        sourceDir: source,
        outPath: path.join(dir, "out", "model-f16.gguf"),
        script: await fakeConverter(dir),
        python: process.execPath,
      });
      expect(ok.ok).toBe(true);
      expect(ok.outtype).toBe("f16");
      expect(ok.bytes).toBeGreaterThan(4);
      expect(await readGgufMagic(ok.outPath)).toBe("GGUF");
      expect(GGUF_MAGIC.toString("utf8")).toBe("GGUF");
      // --outtype was passed because the probe found it.
      expect((ok.argv ?? []).join(" ")).toContain("--outtype f16");

      // Exit 0, nothing written: a failure, not a done step.
      const nothing = await convertToGguf({
        sourceDir: source,
        outPath: path.join(dir, "out2", "model-f16.gguf"),
        script: await fakeConverter(dir, { writeNothing: true }),
        python: process.execPath,
      });
      expect(nothing.ok).toBe(false);
      expect(String(nothing.error)).toContain("wrote no file");

      // Wrote something, but not a GGUF.
      const junk = await convertToGguf({
        sourceDir: source,
        outPath: path.join(dir, "out3", "model-f16.gguf"),
        script: await fakeConverter(dir, { magic: "JUNK" }),
        python: process.execPath,
      });
      expect(junk.ok).toBe(false);
      expect(String(junk.error)).toContain("does not start with the GGUF magic");

      // Refusals that happen before anything is spawned.
      const inSource = await convertToGguf({
        sourceDir: source,
        outPath: path.join(source, "model-f16.gguf"),
        script: await fakeConverter(dir),
        python: process.execPath,
      });
      expect(inSource.ok).toBe(false);
      expect(String(inSource.error)).toContain("must not be written inside the source directory");
      expect((await stat(path.join(source, "model-f16.gguf")).catch(() => null))).toBe(null);

      const wrongExt = await convertToGguf({ sourceDir: source, outPath: path.join(dir, "model.bin") });
      expect(wrongExt.ok).toBe(false);
      expect(String(wrongExt.error)).toContain("must be named *.gguf");

      const emptyDir = path.join(dir, "empty");
      await mkdir(emptyDir, { recursive: true });
      const noWeights = await convertToGguf({
        sourceDir: emptyDir,
        outPath: path.join(dir, "out4", "x.gguf"),
        script: await fakeConverter(dir),
        python: process.execPath,
      });
      expect(noWeights.ok).toBe(false);
      expect(String(noWeights.error)).toContain("no Hugging Face weights");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gguf convert: the converted file is what the quantiser accepts, so the chain actually closes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-conv-chain-"));
    try {
      const source = path.join(dir, "weights");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "model.safetensors"), "shard bytes", "utf8");

      // Before conversion: the safetensors file is refused by the quantiser with
      // the exact sentence that made this step necessary.
      const safetensorsPlan = await planQuantize(
        { inputPath: path.join(source, "model.safetensors"), quant: "Q4_K_M", modelsDir: path.join(dir, "models") },
        { capabilities: QUANT_CAPS },
      );
      expect(safetensorsPlan.ok).toBe(false);
      expect(safetensorsPlan.blockers.join(" ")).toContain("inputPath must be a .gguf file");

      // After: the same plan accepts the converted artifact and names an output
      // that is not the input.
      const converted = await convertToGguf({
        sourceDir: source,
        outPath: path.join(dir, "out", "abliterated-f16.gguf"),
        script: await fakeConverter(dir),
        python: process.execPath,
      });
      expect(converted.ok).toBe(true);
      const plan = await planQuantize(
        { inputPath: converted.outPath, quant: "Q4_K_M", modelsDir: path.join(dir, "models") },
        { capabilities: QUANT_CAPS },
      );
      expect(plan.blockers).toEqual([]);
      expect(plan.ok).toBe(true);
      expect(plan.quant).toBe("Q4_K_M");
      expect(plan.outputPath.endsWith(".gguf")).toBe(true);
      expect(plan.outputPath).toContain("Q4_K_M");
      expect(plan.outputPath).not.toBe(converted.outPath);
      expect(plan.nonDestructive).toBe(true);
      // The bytes are still the converter's, not touched by planning.
      expect(await readFile(converted.outPath).then((b) => b.subarray(0, 4).toString("utf8"))).toBe("GGUF");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
