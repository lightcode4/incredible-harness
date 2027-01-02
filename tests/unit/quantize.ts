import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  FALLBACK_QUANT_TYPES,
  QUANTIZE_BIN_ENV,
  planQuantize,
  probeQuantize,
  startQuantizeJob,
  stripQuantTag,
} from "../../src/agent/quantize.ts";

/**
 * FR-D15 · Quantise.
 *
 * The spec's own checklist is the test plan, because each item is a place a
 * wrapper usually bluffs:
 *
 *   - "output type and target choices" → the type list must come from the
 *     binary's help when it can be read, and say so when it cannot;
 *   - "requantise allowed" → an already-quantised input needs
 *     `--allow-requantize`, and an engine that lacks the flag must refuse rather
 *     than fail halfway through;
 *   - "a dry run" → must not be a real run wearing the word "dry";
 *   - "the result is registered as a new installed model" → exit 0 is not
 *     evidence; the file has to exist, sit in a models dir, and land in the
 *     manifest.
 *
 * The engine is faked by a shell script, because the assertions are about what we
 * *do with* the engine: which argv we build, what we believe when it lies, and
 * what we record afterwards. A fake that exits 0 without writing anything is the
 * important one — that is the case a naive wrapper calls success.
 */

const REPO = process.cwd();

const HELP_WITH_FLAGS = `usage: llama-quantize [--help] [--allow-requantize] [--dry-run] [--target-bpw] model-f32.gguf [model-quant.gguf] type [nthreads]

allowed quantization types:
   2  or  Q4_0    :  3.50G bpw
   3  or  Q4_1    :  4.00G bpw
   7  or  Q8_0    :  8.50G bpw
  12  or  Q4_K_M  :  4.85G bpw
  14  or  Q6_K    :  8.05G bpw
  18  or  IQ4_XS  :  4.25G bpw
`;

const HELP_WITHOUT_OPTIONAL_FLAGS = `usage: llama-quantize model-f32.gguf [model-quant.gguf] type [nthreads]

allowed quantization types:
   2  or  Q4_0    :  3.50G bpw
  12  or  Q4_K_M  :  4.85G bpw
`;

/** Writes a fake engine that answers --help, then copies input → output. */
async function fakeEngine(
  dir: string,
  options: { help?: string; writeOutput?: boolean } = {},
): Promise<string> {
  const file = path.join(dir, `fake-quantize-${Math.random().toString(36).slice(2, 7)}.sh`);
  const write = options.writeOutput !== false;
  const script = `#!/bin/sh
case "$1" in
  --help) cat <<'HELP'
${options.help ?? HELP_WITH_FLAGS}HELP
exit 0 ;;
esac
for a in "$@"; do
  case "$a" in
    --dry-run) echo "dry run: would quantise, nothing written"; exit 0 ;;
  esac
done
# argv: [--allow-requantize] input output [type] | --target-bpw N input output
set -- "$@"
prev=""
found=""
for a in "$@"; do prev="$found"; found="$a"; done
in=""; out=""
case "$prev" in
  --target-bpw) in="$2"; out="$3" ;;
esac
if [ -z "$out" ]; then
  # last three args are input output type
  n=$#
  i=0
  for a in "$@"; do i=$((i+1)); if [ $i -eq $((n-2)) ]; then in="$a"; fi; if [ $i -eq $((n-1)) ]; then out="$a"; fi; done
fi
echo "[  1/  4] loading"
echo "[  4/  4] quantising"
if [ "${write ? "1" : "0"}" = "1" ] && [ -n "$out" ]; then cp "$in" "$out"; fi
exit 0
`;
  await writeFile(file, script, "utf8");
  await chmod(file, 0o755);
  return file;
}

async function makeGguf(file: string, payload = "GGUF-fake-weights"): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, payload, "utf8");
}

interface Ui {
  proc: ChildProcess;
  port: number;
  token: string;
}

export function register(th: TestHarness): void {
  th.test("quantize: the type list comes from the engine's help, and the fallback says it is a fallback", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-q-help-"));
    try {
      const withFlags = await fakeEngine(dir, { help: HELP_WITH_FLAGS });
      const caps = await probeQuantize({ bin: withFlags });
      expect(caps.available).toBe(true);
      expect(caps.typesFromHelp).toBe(true);
      expect(caps.types).toContain("Q4_K_M");
      expect(caps.types).toContain("IQ4_XS");
      // Numeric aliases are not types; missing them keeps the menu honest.
      expect(caps.types).not.toContain("2");
      expect(caps.flags.allowRequantize).toBe(true);
      expect(caps.flags.dryRun).toBe(true);
      expect(caps.flags.targetBpw).toBe(true);

      const bare = await fakeEngine(dir, { help: HELP_WITHOUT_OPTIONAL_FLAGS });
      const old = await probeQuantize({ bin: bare });
      expect(old.typesFromHelp).toBe(true);
      expect(old.flags.dryRun).toBe(false);
      expect(old.flags.targetBpw).toBe(false);

      // No binary at all: still usable, but labelled.
      const missing = await probeQuantize({ bin: path.join(dir, "nope-not-here") });
      expect(missing.available).toBe(false);
      expect(missing.typesFromHelp).toBe(false);
      expect(missing.types.length).toBe(FALLBACK_QUANT_TYPES.length);
      expect(String(missing.error)).toContain("did not answer --help");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("quantize: the plan refuses in-place quantising, unknown types and a taken output", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-q-plan-"));
    try {
      const bin = await fakeEngine(dir);
      const models = path.join(dir, "models");
      const src = path.join(models, "coder-7b-f16.gguf");
      await makeGguf(src);

      const good = await planQuantize({ inputPath: src, quant: "q4_k_m", modelsDir: models }, { bin });
      expect(good.ok).toBe(true);
      expect(good.quant).toBe("Q4_K_M");
      expect(good.outputPath).toBe(path.join(models, "coder-7b-Q4_K_M.gguf"));
      expect(good.nonDestructive).toBe(true);
      expect(good.argv).toEqual([bin, src, good.outputPath, "Q4_K_M"]);
      expect(good.argv).not.toContain("--dry-run");
      expect(good.dryRunArgv?.[1]).toBe("--dry-run");

      // A file that is already quantised needs --allow-requantize, and the plan
      // says so instead of letting the engine fail halfway.
      const requantSrc = path.join(models, "coder-7b-Q4_K_M.gguf");
      await makeGguf(requantSrc);
      const requant = await planQuantize({ inputPath: requantSrc, quant: "Q8_0", modelsDir: models }, { bin });
      expect(requant.ok).toBe(true);
      expect(requant.input.alreadyQuantized).toBe(true);
      expect(requant.argv).toEqual([bin, "--allow-requantize", requantSrc, requant.outputPath, "Q8_0"]);
      expect(requant.warnings.join(" ")).toContain("--allow-requantize");

      // Writing over the source is the one unrecoverable mistake.
      const inPlace = await planQuantize({ inputPath: src, quant: "Q8_0", outPath: src }, { bin });
      expect(inPlace.ok).toBe(false);
      expect(inPlace.blockers.join(" ")).toContain("overwrite the source");

      const badType = await planQuantize({ inputPath: src, quant: "Q3_K_XXL" }, { bin });
      expect(badType.ok).toBe(false);
      expect(badType.blockers.join(" ")).toContain("not a type this engine reports");

      // The output already existing is a blocker until overwrite is asked for.
      await makeGguf(good.outputPath);
      const taken = await planQuantize({ inputPath: src, quant: "Q4_K_M", modelsDir: models }, { bin });
      expect(taken.ok).toBe(false);
      expect(taken.outputExists).toBe(true);
      expect(taken.blockers.join(" ")).toContain("already exists");
      const overwrite = await planQuantize({ inputPath: src, quant: "Q4_K_M", modelsDir: models, overwrite: true }, { bin });
      expect(overwrite.ok).toBe(true);

      // Type and target bpw are two answers to one question.
      const both = await planQuantize({ inputPath: src, quant: "Q4_K_M", targetBpw: 4 }, { bin });
      expect(both.ok).toBe(false);
      expect(both.blockers.join(" ")).toContain("not both");
      const bpw = await planQuantize({ inputPath: src, targetBpw: 3.5, modelsDir: models }, { bin });
      expect(bpw.ok).toBe(true);
      expect(bpw.quant).toBe(null);
      expect(bpw.argv).toEqual([bin, "--target-bpw", "3.5", src, bpw.outputPath]);
      const outOfRange = await planQuantize({ inputPath: src, targetBpw: 12 }, { bin });
      expect(outOfRange.ok).toBe(false);

      // An engine without --target-bpw must not be handed the flag anyway.
      const bareBin = await fakeEngine(dir, { help: HELP_WITHOUT_OPTIONAL_FLAGS });
      const noBpw = await planQuantize({ inputPath: src, targetBpw: 4, modelsDir: models }, { bin: bareBin });
      expect(noBpw.ok).toBe(false);
      expect(noBpw.blockers.join(" ")).toContain("does not support --target-bpw");
      expect(noBpw.dryRunArgv).toBe(null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("quantize: a run that reports success without a file is a failure, and a real one is registered", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-q-run-"));
    try {
      const workspaceDir = path.join(dir, "ws");
      const models = path.join(dir, "models");
      const src = path.join(models, "coder-7b-f16.gguf");
      await makeGguf(src, "GGUF-fake-weights-".repeat(40));

      // 1. The liar: exit 0, writes nothing.
      const liar = await fakeEngine(dir, { writeOutput: false });
      const liePlan = await planQuantize({ inputPath: src, quant: "Q4_K_M", modelsDir: models }, { bin: liar });
      const lieJob = await startQuantizeJob(liePlan, { workspaceDir, modelsDirs: [models] });
      expect(lieJob.status).toBe("failed");
      expect(String(lieJob.error)).toContain("wrote no file");
      expect(lieJob.exitCode).toBe(0);

      // 2. The working engine: file on disk, in the manifest, listed as a model.
      const honest = await fakeEngine(dir);
      const plan = await planQuantize({ inputPath: src, quant: "Q4_K_M", modelsDir: models }, { bin: honest });
      const job = await startQuantizeJob(plan, { workspaceDir, modelsDirs: [models] });
      expect(job.status).toBe("done");
      expect(job.error).toBe(undefined);
      expect(job.result?.outputPath).toBe(plan.outputPath);
      expect((await stat(plan.outputPath)).size).toBeGreaterThan(0);
      expect(job.registered?.modelsDir).toBe(models);
      expect(job.registered?.manifestEntry).toBe(true);
      expect(job.result?.hashRecorded).toBe(true);
      // Progress is parsed from the engine's own lines, not invented.
      expect(job.percent).toBe(100);
      const manifest = JSON.parse(await readFile(path.join(models, ".lc4-model-manifest.json"), "utf8"));
      expect(Object.keys(manifest.files)).toContain("coder-7b-Q4_K_M.gguf");
      // The source survived untouched.
      expect((await stat(src)).size).toBeGreaterThan(0);

      // 3. The ledger keeps what happened, so a later "where did this file come
      //    from" has an answer even after the dashboard forgets.
      const ledger = JSON.parse(await readFile(path.join(workspaceDir, ".lc4", "quantize.json"), "utf8"));
      const entries = ledger.jobs as Array<Record<string, unknown>>;
      expect(entries.length).toBe(2);
      expect(entries[1].status).toBe("done");
      expect(entries[1].output).toBe(plan.outputPath);
      expect(entries[0].status).toBe("failed");

      // 4. An output outside a models dir is still written, but the job says it
      //    will not be listed rather than pretending it is installed.
      const loose = path.join(dir, "elsewhere");
      await mkdir(loose, { recursive: true });
      const looseSrc = path.join(loose, "tiny-f16.gguf");
      await makeGguf(looseSrc);
      const loosePlan = await planQuantize({ inputPath: looseSrc, quant: "Q8_0" }, { bin: honest });
      const looseJob = await startQuantizeJob(loosePlan, { workspaceDir, modelsDirs: [models] });
      expect(looseJob.status).toBe("done");
      expect(looseJob.registered?.modelsDir).toBe("");
      expect(looseJob.registered?.manifestEntry).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("quantize: the dashboard routes refuse off-machine, dry-run honestly and register the output", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-q-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    const models = path.join(home, ".lightcode4", "models");
    const bin = await fakeEngine(dir, { writeOutput: true });
    const bareBinPath = await fakeEngine(dir, { help: HELP_WITHOUT_OPTIONAL_FLAGS, writeOutput: false });
    await mkdir(ws, { recursive: true });
    await mkdir(models, { recursive: true });
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      `${JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 })}\n`,
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), `${JSON.stringify({ provider: "ollama", model: "llama3.1:8b" })}\n`, "utf8");
    const src = path.join(models, "qwen2.5-coder-7b-f16.gguf");
    await makeGguf(src, "GGUF-http-fake-".repeat(200));
    // No quant tag in the name: the flagless engine should be judged on the flag
    // it is missing, not on a requantise it was never asked to do.
    const plain = path.join(models, "plain-model.gguf");
    await makeGguf(plain, "GGUF-plain-".repeat(50));

    let ui: Ui | null = null;
    try {
      ui = await startUi({ home, ws, quantizeBin: bin });
      const api = ui;

      // The panel has to be reachable: `msec-library` existed but setModelsSubTab
      // never switched it on, so the tab highlighted and showed nothing — which
      // is where the GGUF and Quantize buttons live. Asserted on the served page.
      const page = await (await fetch(`http://127.0.0.1:${api.port}/`)).text();
      expect(page).toContain('sec === "library"');
      expect(page).toContain("msec-library");
      expect(page).toContain("openGgufQuantizeModal");
      expect(page).toContain("/api/models/quantize/jobs");

      const status = await getJson(api, "/api/models/quantize/status");
      expect(status.ok).toBe(true);
      expect(status.available).toBe(true);
      expect(status.typesFromHelp).toBe(true);
      expect(status.types).toContain("Q4_K_M");
      expect(status.flags.dryRun).toBe(true);

      const planRes = await postJson(api, "/api/models/quantize/plan", { inputPath: src, quant: "Q6_K" });
      expect(planRes.status).toBe(200);
      expect(planRes.body.plan.argv.join(" ")).toContain("Q6_K");
      // Planning writes nothing.
      await expect(stat(planRes.body.plan.outputPath)).toReject();

      const dry = await postJson(api, "/api/models/quantize/dry-run", { inputPath: src, quant: "Q6_K" });
      expect(dry.status).toBe(200);
      expect(String(dry.body.executed?.[1])).toBe("--dry-run");
      expect(String(dry.body.output)).toContain("nothing written");
      await expect(stat(planRes.body.plan.outputPath)).toReject();

      // The loopback guard is real. It cannot be faked over HTTP from this
      // process (we are loopback), so it is asserted where the decision is made.
      const { handleQuantizeRoutes } = await import("../../src/ui/routes/quantize.ts");
      let captured: { status: number; body: any } | null = null;
      const handled = await handleQuantizeRoutes(
        { method: "POST", socket: { remoteAddress: "203.0.113.9" } } as any,
        {} as any,
        new URL("http://x/api/models/quantize/run"),
        {
          modelDirs: async () => [models],
          workspaceDir: ws,
          sendJson: (_res: any, status: number, body: unknown) => {
            captured = { status, body };
          },
          readJsonBody: async () => ({ inputPath: src, quant: "Q8_0" }),
          isLoopback: (req: any) => req.socket?.remoteAddress === "127.0.0.1",
        },
      );
      expect(handled).toBe(true);
      expect((captured as any).status).toBe(403);
      expect(String((captured as any).body.error)).toContain("this machine only");

      const run = await postJson(api, "/api/models/quantize/run", { inputPath: src, quant: "Q6_K" });
      expect(run.status).toBe(200);
      expect(run.body.ok).toBe(true);
      expect(run.body.job.status).toBe("done");
      expect(run.body.job.registered.manifestEntry).toBe(true);
      const jobs = await getJson(api, "/api/models/quantize/jobs");
      expect(jobs.jobs.length).toBeGreaterThan(0);
      expect(jobs.jobs[jobs.jobs.length - 1].status).toBe("done");
      expect((await stat(run.body.job.outputPath)).size).toBeGreaterThan(0);

      // A second identical run is refused because the output is taken.
      const again = await postJson(api, "/api/models/quantize/run", { inputPath: src, quant: "Q6_K" });
      expect(again.status).toBe(400);
      expect(String(again.body.error)).toContain("already exists");

      // And with an engine that has no --dry-run, "dry run" refuses instead of
      // running the real thing: restart against the flagless fake.
      await stopUi(api);
      ui = await startUi({ home, ws, quantizeBin: bareBinPath });
      const noDry = await postJson(ui, "/api/models/quantize/dry-run", { inputPath: plain, quant: "Q4_0" });
      expect(noDry.status).toBe(409);
      expect(String(noDry.body.error)).toContain("does not support --dry-run");
      const noBpw = await postJson(ui, "/api/models/quantize/plan", { inputPath: plain, targetBpw: 4 });
      expect(noBpw.status).toBe(400);
      expect(String((noBpw.body.plan.blockers || []).join(" "))).toContain("--target-bpw");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; quantizeBin: string }): Promise<Ui> {
  const xdg = path.join(options.home, ".local", "share");
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: xdg,
    [QUANTIZE_BIN_ENV]: options.quantizeBin,
    // Keep the harness from picking up the developer's own model folders.
    LC4_TEST_MODE: "1",
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    const port = 41500 + Math.floor(Math.random() * 3000);
    const proc = spawn(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(port), "--workspace", options.ws],
      { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let log = "";
    proc.stdout?.on("data", (b: Buffer) => (log += b.toString("utf8")));
    proc.stderr?.on("data", (b: Buffer) => (log += b.toString("utf8")));
    const ready = await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/rc/status`);
        return r.ok;
      } catch {
        return false;
      }
    }, 20000);
    if (ready) return { proc, port, token: "" };
    proc.kill("SIGKILL");
    if (attempt === 5) throw new Error(`UI never became ready: ${log.slice(-600)}`);
  }
  throw new Error("unreachable");
}

async function stopUi(ui: Ui): Promise<void> {
  await new Promise<void>((resolve) => {
    ui.proc.on("exit", () => resolve());
    ui.proc.kill("SIGTERM");
    setTimeout(() => {
      ui.proc.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function getJson(ui: Ui, route: string): Promise<any> {
  const r = await fetch(`http://127.0.0.1:${ui.port}${route}`);
  return r.json();
}

async function postJson(ui: Ui, route: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`http://127.0.0.1:${ui.port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
