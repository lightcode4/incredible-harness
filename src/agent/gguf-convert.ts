import { spawn } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Safetensors → GGUF, so an abliterated model becomes a model you can serve.
 *
 * FR-D16 ends with safetensors: Heretic writes shards, the merge step writes the
 * index, and `llama-quantize` then hard-rejects the result because it only takes
 * `.gguf`. Without this step the lane produces weights nothing in the harness can
 * load, which is the difference between "the pipeline ran" and "you have an
 * abliterated model".
 *
 * The conversion itself is llama.cpp's `convert_hf_to_gguf.py`, not ours: it
 * understands every architecture's tensor naming, and a home-grown converter
 * would quietly produce a GGUF that loads and answers wrong. So this is a driver,
 * with the two things a driver owes a caller:
 *
 *  - **probe before driving** — the script is asked for `--help` and must offer
 *    `--outfile`, otherwise the step refuses with that sentence rather than
 *    discovering it after writing half a file;
 *  - **verify the artifact** — success means a file exists whose first four bytes
 *    are `GGUF` and whose size is non-zero. A converter that exits 0 and writes
 *    nothing is a failure, not a done step.
 */

export const CONVERT_SCRIPT_ENV = "LC4_CONVERT_GGUF";
export const CONVERT_PYTHON_ENV = "LC4_PYTHON";
export const GGUF_MAGIC = Buffer.from("GGUF", "ascii");

export interface ConvertCapabilities {
  available: boolean;
  /** Interpreter that will run the script. */
  python: string;
  /** The `convert_hf_to_gguf.py` that was found, when one was. */
  script?: string;
  /** Why it is unavailable, phrased for a caller to show. */
  error?: string;
  /** What the script's own `--help` said it supports. */
  flags: { outfile: boolean; outtype: boolean };
}

export interface ConvertResult {
  ok: boolean;
  outPath: string;
  bytes: number;
  outtype: string;
  error?: string;
  log?: string;
  argv?: string[];
}

function resolveScript(explicit?: string): string | undefined {
  const fromOption = explicit?.trim();
  if (fromOption) return fromOption;
  const fromEnv = process.env[CONVERT_SCRIPT_ENV]?.trim();
  if (fromEnv) return fromEnv;
  return undefined;
}

function resolvePython(explicit?: string): string {
  return explicit?.trim() || process.env[CONVERT_PYTHON_ENV]?.trim() || "python3";
}

function run(argv: string[], timeoutMs = 20_000): Promise<{ code: number | null; out: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const out: string[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout?.on("data", (b: Buffer) => out.push(b.toString("utf8")));
    child.stderr?.on("data", (b: Buffer) => out.push(b.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, out: out.join(""), error: String(err) });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, out: out.join("") });
    });
  });
}

/**
 * Ask the converter what it is before trusting it with a model. No script
 * configured is a plain, actionable refusal — the path is not guessable, because
 * llama.cpp is usually a source checkout the user cloned somewhere.
 */
export async function probeConverter(options?: { script?: string; python?: string }): Promise<ConvertCapabilities> {
  const python = resolvePython(options?.python);
  const script = resolveScript(options?.script);
  if (!script) {
    return {
      available: false,
      python,
      error:
        `no HF→GGUF converter configured: set ${CONVERT_SCRIPT_ENV} to llama.cpp's convert_hf_to_gguf.py ` +
        "so an abliterated model can be converted and quantised",
      flags: { outfile: false, outtype: false },
    };
  }
  const info = await stat(script).catch(() => null);
  if (!info || !info.isFile()) {
    return { available: false, python, script, error: `no such converter script: ${script}`, flags: { outfile: false, outtype: false } };
  }
  const help = await run([python, script, "--help"]);
  if (help.error) {
    return { available: false, python, script, error: `cannot run ${python}: ${help.error}`, flags: { outfile: false, outtype: false } };
  }
  const text = help.out;
  const flags = { outfile: /--outfile\b/.test(text), outtype: /--outtype\b/.test(text) };
  if (help.code !== 0 || !flags.outfile) {
    const first = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
    return {
      available: false,
      python,
      script,
      error:
        `${path.basename(script)} did not offer --outfile in its --help, so the output path cannot be ` +
        `specified without guessing${first ? ` (it said: ${first.slice(0, 160)})` : ""}`,
      flags,
    };
  }
  return { available: true, python, script, flags };
}

/** First four bytes, or null when the file is too short to be a GGUF. */
export async function readGgufMagic(file: string): Promise<string | null> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    if (bytesRead < 4) return null;
    return buf.toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Convert a Hugging Face-format directory into one `.gguf`.
 *
 * Refusals, each because the alternative is a silently wrong artifact:
 *  - output must be a `.gguf` and must not sit inside the source directory
 *    (converting into the tree it reads from can clobber the base weights);
 *  - the source must actually look like HF weights — at least one `.safetensors`
 *    or a `config.json` — else the converter would emit a stub;
 *  - the result must carry the GGUF magic, so "exit 0" is not accepted as proof.
 */
export async function convertToGguf(request: {
  sourceDir: string;
  outPath: string;
  outtype?: string;
  script?: string;
  python?: string;
  timeoutMs?: number;
}): Promise<ConvertResult> {
  const sourceDir = path.resolve(request.sourceDir);
  const outPath = path.resolve(request.outPath);
  const outtype = request.outtype?.trim() || "f16";
  const fail = (error: string, log?: string): ConvertResult => ({ ok: false, outPath, bytes: 0, outtype, error, log });

  if (!/\.gguf$/i.test(outPath)) return fail("the converted file must be named *.gguf");
  const rel = path.relative(sourceDir, outPath);
  if (!rel || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return fail("the converted file must not be written inside the source directory");
  }

  const caps = await probeConverter({ script: request.script, python: request.python });
  if (!caps.available || !caps.script) return fail(caps.error ?? "the converter is unavailable");

  const entries = await readdir(sourceDir).catch(() => [] as string[]);
  const hasWeights = entries.some((n) => n.endsWith(".safetensors")) || entries.includes("config.json");
  if (!hasWeights) return fail(`no Hugging Face weights in ${sourceDir} (no .safetensors and no config.json)`);

  const argv = [caps.python, caps.script, sourceDir, "--outfile", outPath];
  if (caps.flags.outtype) argv.push("--outtype", outtype);
  const result = await run(argv, request.timeoutMs ?? 30 * 60_000);
  const log = result.out.slice(-8000);
  if (result.error) return fail(`cannot run ${caps.python}: ${result.error}`, log);

  const info = await stat(outPath).catch(() => null);
  if (!info || !info.isFile() || info.size === 0) {
    return fail(`the converter exited ${result.code ?? 0} but wrote no file to ${outPath}`, log);
  }
  const magic = await readGgufMagic(outPath);
  if (magic !== "GGUF") {
    return fail(
      `what landed at ${outPath} does not start with the GGUF magic (got ${JSON.stringify(magic)}), so it is not a GGUF`,
      log,
    );
  }
  return { ok: true, outPath, bytes: info.size, outtype, log, argv };
}
