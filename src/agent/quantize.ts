import { spawn } from "node:child_process";
import { stat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkModels, listModelFiles } from "./model-health.ts";

/**
 * FR-D15 · Quantise.
 *
 * The spec asks for four things, and three of them are the ones a naive wrapper
 * skips:
 *
 *   1. **Output type and target choices.** The list of types is not a hard-coded
 *      menu: it is parsed out of `llama-quantize --help` when the binary is here,
 *      and the built-in list is only used — and *labelled* as such — when it is
 *      not. `--target-bpw` is a second, mutually exclusive way to choose the size.
 *   2. **Requantise allowed.** A file that is already quantised needs
 *      `--allow-requantize`; if the local binary does not advertise that flag we
 *      refuse instead of running a command that will error out halfway.
 *   3. **A dry run.** `--dry-run` plans the job without writing bytes. If the
 *      binary does not support it, the dry run says so rather than quietly
 *      running the real thing.
 *   4. **The result is registered as a new installed model.** Only if something
 *      was actually written: the output has to exist on disk with a plausible
 *      size, it has to sit under a models directory to be picked up by inventory,
 *      and the manifest gets its entry so "Check files" has a baseline.
 *
 * The source file is never a legal output path. Quantising in place destroys the
 * original weights, and that is the one mistake this flow cannot recover from.
 */

export const DEFAULT_QUANT = "Q4_K_M";
export const QUANTIZE_BIN_ENV = "LC4_LLAMA_QUANTIZE";
export const QUANTIZE_LEDGER = path.join(".lc4", "quantize.json");
const LEDGER_MAX = 50;
/** Above this, hashing at registration time stops being "a quick step". */
const HASH_AT_REGISTRATION_LIMIT = 512 * 1024 * 1024;

/**
 * Used only when `--help` could not be read. It is the type list llama.cpp has
 * carried for years; every consumer is told it is a fallback, never presented as
 * the engine's own answer.
 */
export const FALLBACK_QUANT_TYPES = [
  "Q4_0", "Q4_1", "Q5_0", "Q5_1", "Q8_0",
  "Q2_K", "Q3_K_S", "Q3_K_M", "Q3_K_L",
  "Q4_K_S", "Q4_K_M", "Q5_K_S", "Q5_K_M", "Q6_K",
  "IQ2_XXS", "IQ2_M", "IQ3_XS", "IQ3_M", "IQ4_XS", "IQ4_NL",
];

export interface QuantizeFlags {
  allowRequantize: boolean;
  dryRun: boolean;
  targetBpw: boolean;
}

export interface QuantizeCapabilities {
  bin: string;
  available: boolean;
  types: string[];
  /** `true` only when the list came out of the binary's own help text. */
  typesFromHelp: boolean;
  flags: QuantizeFlags;
  help: string;
  error?: string;
}

/** Pull the supported types and the optional flags out of `llama-quantize --help`. */
export function parseQuantizeHelp(text: string): {
  types: string[];
  flags: QuantizeFlags;
} {
  const types: string[] = [];
  // llama-quantize lists them as `   2  or  Q4_0   :  3.5 bpw`.
  const typeRe = /^\s*\d+\s+or\s+([A-Za-z][A-Za-z0-9_]*)\s*(?::|$)/gm;
  for (const m of text.matchAll(typeRe)) {
    const name = m[1].toUpperCase();
    if (!types.includes(name)) types.push(name);
  }
  return {
    types,
    flags: {
      allowRequantize: text.includes("--allow-requantize"),
      dryRun: text.includes("--dry-run"),
      targetBpw: text.includes("--target-bpw"),
    },
  };
}

export function quantizeBin(explicit?: string): string {
  return explicit ?? process.env[QUANTIZE_BIN_ENV]?.trim() ?? "llama-quantize";
}

/** Ask the binary what it can do. A missing binary is a normal, reported state. */
export async function probeQuantize(options?: {
  bin?: string;
  timeoutMs?: number;
}): Promise<QuantizeCapabilities> {
  const bin = quantizeBin(options?.bin);
  const timeoutMs = options?.timeoutMs ?? 8000;
  const help = await new Promise<string>((resolve) => {
    let out = "";
    let settled = false;
    const finish = (text: string) => {
      if (settled) return;
      settled = true;
      resolve(text);
    };
    let child;
    try {
      child = spawn(bin, ["--help"], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      finish("");
      return;
    }
    const timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish(out);
    }, timeoutMs);
    child.stdout?.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.stderr?.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish("");
    });
    child.on("exit", () => {
      clearTimeout(timer);
      finish(out);
    });
  });

  if (!help.trim()) {
    return {
      bin,
      available: false,
      types: [...FALLBACK_QUANT_TYPES],
      typesFromHelp: false,
      flags: { allowRequantize: true, dryRun: false, targetBpw: false },
      help: "",
      error: `${bin} did not answer --help. Install llama.cpp (\`brew install llama.cpp\`) or point ${QUANTIZE_BIN_ENV} at the binary.`,
    };
  }
  const parsed = parseQuantizeHelp(help);
  const fromHelp = parsed.types.length > 0;
  return {
    bin,
    available: true,
    types: fromHelp ? parsed.types : [...FALLBACK_QUANT_TYPES],
    typesFromHelp: fromHelp,
    flags: parsed.flags,
    help: help.slice(0, 4000),
  };
}

/** Storage tags in a filename: `-f16` is a pre-quantise file, not a quantised one. */
const STORAGE_TAG_RE = /-(?:F16|BF16|F32|Q\d[A-Z0-9_]*|IQ\d[A-Z0-9_]*)$/i;
/** Only names carrying a Q or IQ tag are already quantised — that is when
 *  requantise is needed. */
const QUANTIZED_RE = /-(?:Q\d[A-Z0-9_]*|IQ\d[A-Z0-9_]*)$/i;

/** `qwen2.5-coder-7b-f16.gguf` → `qwen2.5-coder-7b`. */
export function stripQuantTag(file: string): string {
  const dir = path.dirname(file);
  const base = path.basename(file).replace(/\.gguf$/i, "");
  const stripped = base.replace(STORAGE_TAG_RE, "");
  return path.join(dir, `${stripped || base}.gguf`);
}

export function looksQuantized(file: string): boolean {
  const base = path.basename(file).replace(/\.gguf$/i, "");
  return QUANTIZED_RE.test(base);
}

export interface QuantizePlanRequest {
  inputPath: string;
  quant?: string;
  targetBpw?: number;
  outPath?: string;
  modelsDir?: string;
  overwrite?: boolean;
}

export interface QuantizePlan {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  bin: string;
  input: { path: string; size: number; alreadyQuantized: boolean };
  quant: string | null;
  targetBpw: number | null;
  outputPath: string;
  outputExists: boolean;
  argv: string[];
  /** `null` when the binary cannot do a dry run — not an empty array. */
  dryRunArgv: string[] | null;
  nonDestructive: boolean;
  capabilities: { available: boolean; typesFromHelp: boolean; flags: QuantizeFlags };
}

function bpwLabel(bpw: number): string {
  return `bpw${String(bpw).replace(".", "_")}`;
}

/**
 * Everything the run needs, decided up front and shown to the user: the command
 * that will be executed, where the bytes will land, and why it was refused if it
 * was. `ok: false` means do not run this.
 */
export async function planQuantize(
  request: QuantizePlanRequest,
  options?: { bin?: string; capabilities?: QuantizeCapabilities },
): Promise<QuantizePlan> {
  const caps = options?.capabilities ?? (await probeQuantize({ bin: options?.bin }));
  const blockers: string[] = [];
  const warnings: string[] = [];

  const inputPath = path.resolve(String(request.inputPath ?? "").trim());
  if (!inputPath || !request.inputPath) {
    blockers.push("inputPath is required");
  } else if (!/\.gguf$/i.test(inputPath)) {
    blockers.push("inputPath must be a .gguf file");
  }

  let size = 0;
  let exists = false;
  try {
    const info = await stat(inputPath);
    exists = info.isFile();
    size = info.size;
  } catch {
    exists = false;
  }
  if (request.inputPath && !exists) blockers.push(`no such file: ${inputPath}`);

  const quantRaw = request.quant == null ? "" : String(request.quant).trim().toUpperCase();
  const bpwRaw = request.targetBpw == null ? null : Number(request.targetBpw);
  let quant: string | null = quantRaw || null;
  let targetBpw: number | null = null;

  if (quant && bpwRaw != null) {
    blockers.push("choose either a quant type or --target-bpw, not both");
  } else if (bpwRaw != null) {
    if (!Number.isFinite(bpwRaw) || bpwRaw < 1.5 || bpwRaw > 8) {
      blockers.push("targetBpw must be between 1.5 and 8 bpw");
    } else if (!caps.flags.targetBpw) {
      blockers.push(
        `this ${caps.bin} does not support --target-bpw; pick a quant type instead`,
      );
    } else {
      quant = null;
      targetBpw = bpwRaw;
    }
  } else if (!quant) {
    quant = DEFAULT_QUANT;
  }

  if (quant && !caps.types.some((t) => t.toUpperCase() === quant)) {
    const sample = caps.types.slice(0, 8).join(", ");
    blockers.push(
      `${quant} is not a type this engine reports (${sample}${caps.types.length > 8 ? ", …" : ""})`,
    );
  }

  const alreadyQuantized = inputPath ? looksQuantized(inputPath) : false;
  if (alreadyQuantized && quant) {
    if (caps.flags.allowRequantize) {
      warnings.push(
        "the input already carries a quant tag, so --allow-requantize is required and is being passed",
      );
    } else {
      blockers.push(
        "the input is already quantised and this engine does not offer --allow-requantize",
      );
    }
  }

  const outDir = request.modelsDir
    ? path.resolve(request.modelsDir)
    : request.outPath
      ? path.dirname(path.resolve(request.outPath))
      : path.dirname(inputPath);
  const suffix = quant ?? (targetBpw != null ? bpwLabel(targetBpw) : DEFAULT_QUANT);
  const outputPath = request.outPath
    ? path.resolve(request.outPath)
    : path.join(outDir, `${path.basename(stripQuantTag(inputPath)).replace(/\.gguf$/i, "")}-${suffix}.gguf`);

  if (request.outPath && !/\.gguf$/i.test(request.outPath)) {
    blockers.push("outPath must be a .gguf file");
  }
  const nonDestructive =
    exists && path.resolve(outputPath) !== path.resolve(inputPath);
  if (exists && !nonDestructive) {
    blockers.push("the output path is the input file — quantising in place would overwrite the source");
  }

  let outputExists = false;
  try {
    outputExists = (await stat(outputPath)).isFile();
  } catch {
    outputExists = false;
  }
  if (outputExists && !request.overwrite) {
    blockers.push(
      `${path.basename(outputPath)} already exists; pass overwrite to replace it`,
    );
  }

  const baseArgs: string[] = [];
  // Only a genuinely quantised input needs this; an existing output is replaced.
  if (caps.flags.allowRequantize && alreadyQuantized) baseArgs.push("--allow-requantize");
  if (targetBpw != null) {
    baseArgs.push("--target-bpw", String(targetBpw), inputPath, outputPath);
  } else {
    baseArgs.push(inputPath, outputPath, quant ?? DEFAULT_QUANT);
  }

  const argv = [caps.bin, ...baseArgs];
  const dryRunArgv = caps.flags.dryRun ? [caps.bin, "--dry-run", ...baseArgs] : null;

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    bin: caps.bin,
    input: { path: inputPath, size, alreadyQuantized },
    quant,
    targetBpw,
    outputPath,
    outputExists,
    argv,
    dryRunArgv,
    nonDestructive,
    capabilities: {
      available: caps.available,
      typesFromHelp: caps.typesFromHelp,
      flags: caps.flags,
    },
  };
}

export interface QuantizeJob {
  id: string;
  status: "running" | "done" | "failed" | "cancelled";
  inputPath: string;
  outputPath: string;
  quant: string | null;
  targetBpw: number | null;
  argv: string[];
  log: string;
  percent: number;
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  result?: { outputPath: string; size: number; hashRecorded: boolean };
  registered?: { modelsDir: string; manifestEntry: boolean };
  error?: string;
}

const jobs: QuantizeJob[] = [];
const children = new Map<string, { kill: (signal?: string) => boolean }>();
const JOB_HISTORY = 20;

export function listQuantizeJobs(): QuantizeJob[] {
  return jobs.slice(-JOB_HISTORY);
}

export function getQuantizeJob(id: string): QuantizeJob | undefined {
  return jobs.find((j) => j.id === id);
}

export function cancelQuantizeJob(id: string): boolean {
  const job = getQuantizeJob(id);
  const child = children.get(id);
  if (!job || job.status !== "running" || !child) return false;
  job.log = `${job.log}\n[cancelled from the dashboard]\n`;
  child.kill("SIGTERM");
  return true;
}

/** `[  7/ 32]` → 21. Absent progress stays at 0 rather than being invented. */
export function percentFromLog(log: string): number {
  const re = /\[\s*(\d+)\s*\/\s*(\d+)\s*\]/g;
  let last = 0;
  for (const m of log.matchAll(re)) {
    const done = Number(m[1]);
    const total = Number(m[2]);
    if (total > 0) last = Math.max(last, Math.min(100, Math.round((done / total) * 100)));
  }
  return last;
}

/**
 * Register the finished file as an installed model: it has to be inside a models
 * directory (that is what inventory scans), and the manifest gets an entry when
 * the file is small enough to hash without stalling the UI. A big file is left to
 * "Check files" and the job says so — recording a hash we did not compute would
 * make the next health pass call a good file corrupt.
 */
export async function registerQuantizedModel(
  outputPath: string,
  modelsDirs: string[],
  options?: { hashLimit?: number },
): Promise<{ modelsDir: string; manifestEntry: boolean; listedAsModel: boolean }> {
  const dir = modelsDirs.find((d) => {
    const rel = path.relative(path.resolve(d), path.resolve(outputPath));
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
  if (!dir) {
    return { modelsDir: "", manifestEntry: false, listedAsModel: false };
  }
  const info = await stat(outputPath);
  const limited = options?.hashLimit ?? HASH_AT_REGISTRATION_LIMIT;
  if (info.size > limited) {
    return { modelsDir: dir, manifestEntry: false, listedAsModel: true };
  }
  await checkModels({ modelsDir: dir });
  const listed = (await listModelFiles(dir)).some((f) => path.resolve(f) === path.resolve(outputPath));
  return { modelsDir: dir, manifestEntry: true, listedAsModel: listed };
}

async function appendLedger(entry: Record<string, unknown>, workspaceDir: string): Promise<void> {
  const file = path.join(workspaceDir, QUANTIZE_LEDGER);
  let ledger: { v: 1; jobs: unknown[] } = { v: 1, jobs: [] };
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { jobs?: unknown[] };
    if (Array.isArray(parsed.jobs)) ledger = { v: 1, jobs: parsed.jobs };
  } catch {
    /* first run */
  }
  ledger.jobs.push(entry);
  if (ledger.jobs.length > LEDGER_MAX) ledger.jobs = ledger.jobs.slice(-LEDGER_MAX);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

export interface StartQuantizeOptions {
  workspaceDir: string;
  modelsDirs?: string[];
}

/**
 * Run an already-validated plan. The output is only reported as a success if the
 * bytes are on disk: an exit code of 0 with no file is a failure, and saying
 * "done" there is how a user ends up with an empty model list and no idea why.
 */
export async function startQuantizeJob(
  plan: QuantizePlan,
  options: StartQuantizeOptions,
): Promise<QuantizeJob> {
  const job: QuantizeJob = {
    id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    status: "running",
    inputPath: plan.input.path,
    outputPath: plan.outputPath,
    quant: plan.quant,
    targetBpw: plan.targetBpw,
    argv: plan.argv,
    log: `$ ${plan.argv.join(" ")}\n`,
    percent: 0,
    exitCode: null,
    startedAt: Date.now(),
  };
  jobs.push(job);
  if (jobs.length > JOB_HISTORY * 2) jobs.splice(0, jobs.length - JOB_HISTORY);

  if (!plan.ok) {
    job.status = "failed";
    job.error = plan.blockers.join("; ");
    job.finishedAt = Date.now();
    return job;
  }

  await mkdir(path.dirname(plan.outputPath), { recursive: true }).catch(() => {});

  await new Promise<void>((resolve) => {
    let child;
    try {
      child = spawn(plan.argv[0], plan.argv.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      job.status = "failed";
      job.error = String(err);
      job.exitCode = -1;
      job.finishedAt = Date.now();
      resolve();
      return;
    }
    children.set(job.id, child);
    const append = (chunk: Buffer) => {
      job.log = (job.log + chunk.toString("utf8")).slice(-16000);
      job.percent = percentFromLog(job.log);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      job.status = "failed";
      job.error = String(err);
      job.exitCode = -1;
      job.finishedAt = Date.now();
      children.delete(job.id);
      resolve();
    });
    child.on("exit", (code) => {
      job.exitCode = code ?? 0;
      job.finishedAt = Date.now();
      children.delete(job.id);
      if (job.status === "running") job.status = code === 0 ? "done" : "failed";
      resolve();
    });
  });

  if (job.status === "done") {
    // Exit code alone is not evidence. Look for the file.
    try {
      const info = await stat(plan.outputPath);
      if (!info.isFile() || info.size === 0) {
        job.status = "failed";
        job.error = `${plan.bin} exited 0 but ${plan.outputPath} is ${info.isFile() ? "empty" : "not a file"}`;
      } else {
        job.percent = 100;
        job.result = { outputPath: plan.outputPath, size: info.size, hashRecorded: false };
        const reg = await registerQuantizedModel(plan.outputPath, options.modelsDirs ?? [path.dirname(plan.outputPath)]);
        job.registered = { modelsDir: reg.modelsDir, manifestEntry: reg.manifestEntry };
        job.result.hashRecorded = reg.manifestEntry;
        if (!reg.listedAsModel && reg.modelsDir) {
          job.error = `wrote ${plan.outputPath} but the models inventory does not list it`;
        }
      }
    } catch {
      job.status = "failed";
      job.error = `${plan.bin} exited 0 but wrote no file at ${plan.outputPath}`;
    }
  } else if (job.status === "running") {
    job.status = "cancelled";
  }

  await appendLedger(
    {
      id: job.id,
      status: job.status,
      input: plan.input.path,
      output: plan.outputPath,
      quant: plan.quant,
      targetBpw: plan.targetBpw,
      argv: plan.argv,
      exitCode: job.exitCode,
      bytes: job.result?.size ?? null,
      finishedAt: new Date(job.finishedAt ?? Date.now()).toISOString(),
      error: job.error ?? null,
    },
    options.workspaceDir,
  ).catch(() => {});

  return job;
}
