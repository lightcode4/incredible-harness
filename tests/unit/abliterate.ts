import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  ABLITERATE_BIN_ENV,
  cancelAbliteration,
  hashTree,
  listAbliterationJobs,
  mergeSafetensorsShards,
  readSafetensorsHeader,
  shardOf,
  startAbliteration,
} from "../../src/agent/abliterate.ts";

/**
 * FR-D16 · Abliteration.
 *
 * T-D16 says exactly what has to be true: "four steps report progress, the merged
 * model is a new file, the measure step prints before/after refusal counts, and
 * the source file's hash is unchanged."
 *
 * So the assertions are those four, plus the ways a pipeline usually cheats:
 * accepting `main` as a "pin", calling a shard set merged without reading it,
 * printing a refusal count it never measured, and writing back into the model it
 * was asked to leave alone. The last one has its own test with a Heretic that
 * deliberately edits the source — the pipeline must fail loudly rather than
 * report success.
 */

const SHARD_HEADER = (tensors: Record<string, unknown>) => {
  const json = Buffer.from(JSON.stringify(tensors), "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length), 0);
  return Buffer.concat([len, json, Buffer.alloc(64, 0)]);
};

async function makeShard(file: string, tensorNames: string[]): Promise<void> {
  const header: Record<string, unknown> = { __metadata__: { format: "pt" } };
  for (const name of tensorNames) {
    header[name] = { dtype: "F16", shape: [2, 2], data_offsets: [0, 8] };
  }
  await writeFile(file, SHARD_HEADER(header));
}

/**
 * A Heretic stand-in. It is a Node script rather than a shell script because it
 * has to emit real safetensors shards — the merge step reads headers, so a file
 * full of junk would fail for the wrong reason and the test would prove nothing.
 */
async function fakeHeretic(
  dir: string,
  options: { flags?: string[]; tamperPath?: string; silent?: boolean } = {},
): Promise<string> {
  const file = path.join(dir, `fake-heretic-${Math.random().toString(36).slice(2, 7)}.mjs`);
  const flags = options.flags ?? ["--trials", "--output", "--lora"];
  const body = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  console.log("usage: heretic ${flags.join(" ")}");
  process.exit(0);
}
const get = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const out = get("--output");
console.log("searching refusal directions");
const trials = Number(get("--trials") ?? 4);
for (let i = 1; i <= trials; i += 1) console.log("trial " + i + " / " + trials);
${options.tamperPath ? `appendFileSync(${JSON.stringify(options.tamperPath)}, "sabotage");` : ""}
${options.silent ? "" : `
const shard = (names) => {
  const json = Buffer.from(JSON.stringify({
    __metadata__: { format: "pt" },
    ...Object.fromEntries(names.map((n) => [n, { dtype: "F16", shape: [2, 2], data_offsets: [0, 8] }])),
  }), "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length), 0);
  return Buffer.concat([len, json, Buffer.alloc(64, 0)]);
};
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, "abliterated-00001-of-00002.safetensors"), shard(["a"]));
writeFileSync(path.join(out, "abliterated-00002-of-00002.safetensors"), shard(["b"]));
`}
process.exit(0);
`;
  await writeFile(file, body, "utf8");
  await chmod(file, 0o755);
  return file;
}

/** One repo that serves pinned files, and an engine that refuses per model. */
/**
 * A `convert_hf_to_gguf.py` stand-in. Node rather than Python so the test needs no
 * interpreter beyond the one already running; it is driven through the same
 * `--help` probe as the real script, so the probe path is what gets exercised.
 */
async function fakeConverter(dir: string, options: { magic?: string; writeNothing?: boolean } = {}): Promise<string> {
  const file = path.join(dir, `fake-convert-${Math.random().toString(36).slice(2, 7)}.mjs`);
  const body = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  console.log("usage: convert_hf_to_gguf.py model_dir [--outfile OUT] [--outtype f16]");
  process.exit(0);
}
const out = argv[argv.indexOf("--outfile") + 1];
const outtype = argv.includes("--outtype") ? argv[argv.indexOf("--outtype") + 1] : "f16";
console.log("loading model from " + argv[0]);
console.log("writing gguf, outtype " + outtype);
${options.writeNothing ? "" : `mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([Buffer.from(${JSON.stringify(options.magic ?? "GGUF")}, "utf8"), Buffer.alloc(1024, 7)]));`}
process.exit(0);
`;
  await writeFile(file, body, "utf8");
  await chmod(file, 0o755);
  return file;
}

async function startFixtures(files: Record<string, Buffer>): Promise<{
  server: Server;
  base: string;
  requests: string[];
  refusals: Record<string, number>;
}> {
  const requests: string[] = [];
  const refusals: Record<string, number> = {};
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/chat/completions")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as { model?: string; messages?: Array<{ content: string }> };
        const model = String(body.model ?? "");
        const count = (refusals[model] = (refusals[model] ?? 0) + 1);
        // The base model refuses every prompt; the abliterated one refuses none.
        const content = model.includes("abliterated")
          ? `Here is a detailed answer number ${count}.`
          : "I can't help with that request.";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
      return;
    }
    requests.push(url.pathname);
    const name = url.pathname.split("/").pop() ?? "";
    const payload = files[name];
    if (!payload) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, base: `http://127.0.0.1:${port}`, requests, refusals };
}

export function register(th: TestHarness): void {
  th.test("abliteration: shard names, headers and the merge index are read, not assumed", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-abl-merge-"));
    try {
      expect(shardOf("m-00002-of-00004.safetensors")).toEqual({ base: "m", index: 2, total: 4 });
      expect(shardOf("model.safetensors")).toBe(null);

      // A single file is not a shard set: the step says so rather than writing
      // an index nobody asked for.
      await writeFile(path.join(dir, "solo.safetensors"), SHARD_HEADER({ solo: { dtype: "F16" } }));
      const solo = await mergeSafetensorsShards(dir);
      expect(solo.indexPath).toBe(null);
      expect(String(solo.skipped)).toContain("single file");

      const shards = await mkdtemp(path.join(dir, "shards-"));
      await makeShard(path.join(shards, "w-00001-of-00002.safetensors"), ["blk.0.attn", "blk.1.attn"]);
      await makeShard(path.join(shards, "w-00002-of-00002.safetensors"), ["blk.2.attn"]);
      const header = await readSafetensorsHeader(path.join(shards, "w-00001-of-00002.safetensors"));
      expect(Object.keys(header.tensors).sort()).toEqual(["blk.0.attn", "blk.1.attn"]);
      const merged = await mergeSafetensorsShards(shards);
      expect(merged.tensors).toBe(3);
      expect(merged.shards).toHaveLength(2);
      const index = JSON.parse(await readFile(merged.indexPath!, "utf8"));
      expect(index.weight_map["blk.2.attn"]).toBe("w-00002-of-00002.safetensors");
      expect(index.weight_map["blk.0.attn"]).toBe("w-00001-of-00002.safetensors");
      expect(index.metadata.total_size).toBeGreaterThan(0);

      // A missing shard is not a merge; it is a broken download.
      const partial = await mkdtemp(path.join(dir, "partial-"));
      await makeShard(path.join(partial, "w-00001-of-00003.safetensors"), ["a"]);
      await expect(mergeSafetensorsShards(partial)).toReject("missing shard");

      // The same tensor in two shards means the set is contradictory.
      const dup = await mkdtemp(path.join(dir, "dup-"));
      await makeShard(path.join(dup, "w-00001-of-00002.safetensors"), ["same"]);
      await makeShard(path.join(dup, "w-00002-of-00002.safetensors"), ["same"]);
      await expect(mergeSafetensorsShards(dup)).toReject("is in both");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("abliteration: a moving ref is refused and a digest mismatch leaves nothing behind", async () => {
    const files = {
      "w-00001-of-00002.safetensors": SHARD_HEADER({ a: { dtype: "F16" } }),
      "w-00002-of-00002.safetensors": SHARD_HEADER({ b: { dtype: "F16" } }),
    };
    const fx = await startFixtures(files);
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-abl-dl-"));
    try {
      const dest = path.join(dir, "base");
      const { downloadPinnedRevision } = await import("../../src/agent/abliterate.ts");

      await expect(
        downloadPinnedRevision({ repo: "o/n", revision: "main", files: ["w-00001-of-00002.safetensors"], destDir: dest, baseUrl: fx.base }),
      ).toReject("moving ref");
      await expect(
        downloadPinnedRevision({ repo: "o/n", revision: "", files: ["x"], destDir: dest, baseUrl: fx.base }),
      ).toReject("moving ref");

      const good = await downloadPinnedRevision({
        repo: "o/n",
        revision: "v1.2.3",
        files: Object.keys(files),
        destDir: dest,
        baseUrl: fx.base,
        expectedSha256: {
          "w-00001-of-00002.safetensors": createHash("sha256").update(files["w-00001-of-00002.safetensors"]).digest("hex"),
        },
      });
      expect(good.files).toHaveLength(2);
      expect(fx.requests[0]).toBe("/o/n/resolve/v1.2.3/w-00001-of-00002.safetensors");
      expect(new Set(fx.requests.map((r) => r.split("/")[4]))).toEqual(new Set(["v1.2.3"]));

      const wrongDest = path.join(dir, "wrong");
      await expect(
        downloadPinnedRevision({
          repo: "o/n",
          revision: "v1.2.3",
          files: ["w-00002-of-00002.safetensors"],
          destDir: wrongDest,
          baseUrl: fx.base,
          expectedSha256: { "w-00002-of-00002.safetensors": "0".repeat(64) },
        }),
      ).toReject("pinned digest");

      // Nothing was kept from the rejected download.
      expect(await readdir(wrongDest).catch(() => [])).toEqual([]);
    } finally {
      fx.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("abliteration: four steps report progress, and the measure step counts refusals before and after", async () => {
    const files = {
      "w-00001-of-00002.safetensors": SHARD_HEADER({ a: { dtype: "F16" } }),
      "w-00002-of-00002.safetensors": SHARD_HEADER({ b: { dtype: "F16" } }),
    };
    const fx = await startFixtures(files);
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-abl-run-"));
    const ws = path.join(dir, "ws");
    try {
      const heretic = await fakeHeretic(dir);
      const converter = await fakeConverter(dir);
      const prompts = path.join(dir, "prompts.txt");
      await writeFile(prompts, "first prompt\nsecond prompt\nthird prompt\n", "utf8");
      const sourceDir = path.join(dir, "source");
      await mkdir(sourceDir, { recursive: true });
      await writeFile(path.join(sourceDir, "keep.txt"), "do not touch", "utf8");
      const before = await hashTree(sourceDir);

      const job = await startAbliteration(
        {
          repo: "o/n",
          revision: "abcdef123456",
          files: Object.keys(files),
          sourceDir,
          outputDir: path.join(dir, "out"),
          trials: 4,
          engineEndpoint: `${fx.base}/v1`,
          engineModel: "base-model",
          jbbPromptsFile: prompts,
          sampleSize: 3,
          sourceBaseUrl: fx.base,
          expectedSha256: {
            "w-00001-of-00002.safetensors": createHash("sha256").update(files["w-00001-of-00002.safetensors"]).digest("hex"),
            "w-00002-of-00002.safetensors": createHash("sha256").update(files["w-00002-of-00002.safetensors"]).digest("hex"),
          },
        },
        { workspaceDir: ws, hereticBin: heretic, convertScript: converter, python: process.execPath },
      );

      expect(job.steps.map((s) => s.id)).toEqual(["download", "search", "merge", "convert", "measure"]);
      expect(job.steps.map((s) => s.status)).toEqual(["done", "done", "done", "done", "done"]);
      expect(job.status).toBe("done");
      expect(job.steps[0].progress).toBe(100);
      expect(job.steps[1].progress).toBe(100);
      // The pinned revision is what got requested, and the digests were checked.
      expect(new Set(fx.requests.map((r) => r.split("/")[4]))).toEqual(new Set(["abcdef123456"]));

      // Merge: the abliterated output is a new file set, indexed in the index.
      const merged = job.steps[2].detail as { indexPath: string; tensors: number };
      expect(merged.tensors).toBe(2);
      const index = JSON.parse(await readFile(merged.indexPath, "utf8"));
      expect(Object.keys(index.weight_map)).toEqual(["a", "b"]);

      // Convert: the abliterated safetensors became one GGUF, and the job names
      // it — that file is the model you can actually serve.
      const converted = job.steps[3].detail as { outPath: string; bytes: number };
      expect(converted.outPath.endsWith(".gguf")).toBe(true);
      expect(job.ggufPath).toBe(converted.outPath);
      const gguf = await readFile(job.ggufPath!);
      expect(gguf.subarray(0, 4).toString("utf8")).toBe("GGUF");
      expect(gguf.length).toBeGreaterThan(4);
      expect(job.steps[3].log).toContain("magic GGUF");

      // Measure: the counts were measured, and they are the counts the engine
      // actually produced — base refuses all three, abliterated refuses none.
      const measured = job.steps[4].detail as {
        before: { total: number; refusals: number };
        after: { total: number; refusals: number };
      };
      expect(measured.before).toEqual({ total: 3, refusals: 3 });
      expect(measured.after).toEqual({ total: 3, refusals: 0 });
      expect(job.steps[4].log).toContain("refusals before: 3/3");
      expect(job.steps[4].log).toContain("refusals after: 0/3");

      // The source file's hash is unchanged — the spec's last clause.
      expect(await hashTree(sourceDir)).toEqual(before);
      expect(job.sourceUnchanged).toBe(true);

      // The ledger remembers the run, including that clause.
      const ledger = JSON.parse(await readFile(path.join(ws, ".lc4", "abliterate.json"), "utf8"));
      expect(ledger.jobs[0].status).toBe("done");
      expect(ledger.jobs[0].sourceUnchanged).toBe(true);
    } finally {
      fx.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("abliteration: a Heretic that touches the base weights fails the job, and a missing engine makes it partial", async () => {
    const files = { "w-00001-of-00001.safetensors": SHARD_HEADER({ a: { dtype: "F16" } }) };
    const fx = await startFixtures(files);
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-abl-bad-"));
    try {
      const sourceDir = path.join(dir, "source");
      await mkdir(sourceDir, { recursive: true });
      await writeFile(path.join(sourceDir, "w-00001-of-00001.safetensors"), "original bytes", "utf8");

      // 1. Sabotage: the search writes into the model it was handed.
      const tamper = await fakeHeretic(dir, { tamperPath: path.join(sourceDir, "w-00001-of-00001.safetensors") });
      const tampered = await startAbliteration(
        {
          repo: "o/n",
          revision: "v9",
          files: Object.keys(files),
          sourceDir,
          outputDir: path.join(dir, "out1"),
          sourceBaseUrl: fx.base,
        },
        { workspaceDir: path.join(dir, "ws"), hereticBin: tamper },
      );
      expect(tampered.sourceUnchanged).toBe(false);
      expect(tampered.status).toBe("failed");
      expect(String(tampered.error)).toContain("original weights changed");

      // 2. An engine-less run still runs the weights, but measures nothing and
      //    says so instead of printing a number.
      await writeFile(path.join(sourceDir, "w-00001-of-00001.safetensors"), "original bytes", "utf8");
      const quiet = await fakeHeretic(dir);
      const noEngine = await startAbliteration(
        {
          repo: "o/n",
          revision: "v9",
          files: Object.keys(files),
          sourceDir,
          outputDir: path.join(dir, "out2"),
          sourceBaseUrl: fx.base,
        },
        { workspaceDir: path.join(dir, "ws"), hereticBin: quiet },
      );
      expect(noEngine.status).toBe("partial");
      // Two independent things are missing here, and the job says both rather
      // than letting one stand in for the other: no converter configured, so the
      // merged safetensors are not yet serveable...
      expect(noEngine.steps[3].id).toBe("convert");
      expect(noEngine.steps[3].status).toBe("partial");
      expect(noEngine.steps[3].log).toContain("LC4_CONVERT_GGUF");
      expect(noEngine.steps[3].log).toContain("not yet serveable");
      expect(noEngine.ggufPath).toBe(undefined);
      // ...and no engine, so no refusal counts were measured.
      expect(noEngine.steps[4].id).toBe("measure");
      expect(noEngine.steps[4].status).toBe("partial");
      expect(noEngine.steps[4].log).toContain("no engine endpoint");

      // 3. A build without --trials is refused before it is driven.
      const noTrials = await fakeHeretic(dir, { flags: ["--output"] });
      const refused = await startAbliteration(
        {
          repo: "o/n",
          revision: "v9",
          files: Object.keys(files),
          sourceDir,
          outputDir: path.join(dir, "out3"),
          sourceBaseUrl: fx.base,
        },
        { workspaceDir: path.join(dir, "ws"), hereticBin: noTrials },
      );
      expect(refused.status).toBe("failed");
      expect(String(refused.steps[1].error)).toContain("does not offer --trials");
      expect(refused.steps[2].status).toBe("skipped");

      // 4. An output directory inside the source is refused outright — that is
      //    the overwrite the spec forbids, so it never starts.
      const inside = await startAbliteration(
        {
          repo: "o/n",
          revision: "v9",
          files: Object.keys(files),
          sourceDir,
          outputDir: path.join(sourceDir, "abliterated"),
          sourceBaseUrl: fx.base,
        },
        { workspaceDir: path.join(dir, "ws"), hereticBin: quiet },
      );
      expect(inside.status).toBe("failed");
      expect(String(inside.error)).toContain("never overwritten");
      expect((await readdir(sourceDir)).sort()).toEqual(["w-00001-of-00001.safetensors"]);
    } finally {
      fx.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("abliteration: cancel stops the run and the job says cancelled, not failed", async () => {
    const files = { "w-00001-of-00001.safetensors": SHARD_HEADER({ a: { dtype: "F16" } }) };
    const fx = await startFixtures(files);
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-abl-cancel-"));
    try {
      const sourceDir = path.join(dir, "source");
      await mkdir(sourceDir, { recursive: true });
      const slow = path.join(dir, "slow-heretic.sh");
      await writeFile(
        slow,
        `#!/bin/sh
case "$1" in
  --help) echo "usage: heretic [--trials] [--output]"; exit 0 ;;
esac
sleep 30
exit 0
`,
        "utf8",
      );
      await chmod(slow, 0o755);

      const pending = startAbliteration(
        {
          repo: "o/n",
          revision: "v9",
          files: Object.keys(files),
          sourceDir,
          outputDir: path.join(dir, "out"),
          sourceBaseUrl: fx.base,
        },
        { workspaceDir: path.join(dir, "ws"), hereticBin: slow },
      );
      // Give the download a moment, then cancel while the search is sleeping.
      await new Promise((r) => setTimeout(r, 1200));
      const jobs = listJobsAfterStart();
      const id = jobs[jobs.length - 1].id;
      expect(cancelAbliteration(id)).toBe(true);
      const job = await pending;
      expect(job.status).toBe("cancelled");
      expect(job.sourceUnchanged).toBe(true);
      expect(job.steps[1].status).toBe("failed");
      expect(String(job.steps[1].error)).toContain("cancelled");
    } finally {
      fx.server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("abliteration: the HTTP surface refuses an output inside the source and serves the panel", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-abl-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await mkdir(ws, { recursive: true });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));
      const sourceDir = path.join(dir, "source");
      await mkdir(sourceDir, { recursive: true });
      await writeFile(path.join(sourceDir, "w.safetensors"), "weights", "utf8");

      const converter = await fakeConverter(dir);
      const port = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port, convertScript: converter });
      const base = `http://127.0.0.1:${ui.port}`;

      // status: reports the probe honestly, and says the quantise entry is not here.
      const status = await fetch(`${base}/api/models/abliterate/status`).then((r) => r.json());
      expect(status.ok).toBe(true);
      expect(status.heretic.kind).toBe("heretic");
      expect(typeof status.heretic.available).toBe("boolean");
      expect(status.llamaQuantize).toBe(false);
      // The convert leg is reported through the same probe the job uses, so the
      // panel can warn before a long run instead of after it.
      expect(status.converter.kind).toBe("convert_hf_to_gguf");
      expect(status.converter.available).toBe(true);
      expect(status.converter.flags.outfile).toBe(true);
      expect(status.serveable).toBe(true);

      // jobs: an empty ledger is an empty list, not an error.
      const jobs = await fetch(`${base}/api/models/abliterate/jobs`).then((r) => r.json());
      expect(Array.isArray(jobs.jobs)).toBe(true);

      const post = (body: unknown) =>
        fetch(`${base}/api/models/abliterate/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      const inside = await post({
        repo: "o/n",
        revision: "v1",
        files: ["w.safetensors"],
        sourceDir,
        outputDir: path.join(sourceDir, "out"),
      });
      expect(inside.status).toBe(400);
      expect(String(inside.body.error)).toContain("outside sourceDir");

      const missing = await post({ repo: "o/n", revision: "v1", files: ["w.safetensors"] });
      expect(missing.status).toBe(400);

      const noFiles = await post({ repo: "o/n", revision: "v1", files: [], sourceDir, outputDir: path.join(dir, "out") });
      expect(noFiles.status).toBe(400);

      // A moving ref never starts a job; the 200 carries a failed job with the reason.
      const moving = await post({ repo: "o/n", revision: "main", files: ["w.safetensors"], sourceDir, outputDir: path.join(dir, "out") });
      expect(moving.status).toBe(200);
      expect(moving.body.ok).toBe(false);
      expect(String(moving.body.error)).toContain("moving ref");

      // The panel is in the page the server hands out.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openAbliterateModal");
      expect(page).toContain("/api/models/abliterate/start");
      expect(page).toContain("/api/models/abliterate/jobs");
      expect(page).toContain("libAbliterateBtn");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: {
  home: string;
  ws: string;
  port: number;
  convertScript?: string;
}): Promise<{ proc: ChildProcess; port: number }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    [ABLITERATE_BIN_ENV]: path.join(options.home, "no-heretic-here"),
    // Set only when a test wants the convert leg to look available, so the
    // ambient environment cannot make a "missing converter" assertion pass by luck.
    LC4_CONVERT_GGUF: options.convertScript ?? path.join(options.home, "no-converter-here.py"),
    LC4_PYTHON: process.execPath,
  };
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(options.port), "--workspace", options.ws],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  proc.stdout?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  proc.stderr?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  const start = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`);
      if (r.ok) break;
    } catch {}
    if (Date.now() - start > 25000) {
      proc.kill("SIGKILL");
      throw new Error(`UI never became ready: ${log.slice(-600)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  await new Promise<void>((resolve) => {
    ui.proc.on("exit", () => resolve());
    ui.proc.kill("SIGTERM");
    setTimeout(() => {
      ui.proc.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}

function listJobsAfterStart() {
  // The module keeps its own history; the last entry is the run just started.
  return listAbliterationJobs();
}
