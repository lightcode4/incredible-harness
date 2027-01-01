import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  checkModels,
  listModelFiles,
  loadManifest,
  manifestPathFor,
  recordModelFile,
  repairModels,
} from "../../src/agent/model-health.ts";

/**
 * FR-D18 · Health check and repair.
 *
 * The spec's test is one sentence with three clauses, and this suite is that
 * sentence: "Corrupt one shard: Check files names that shard; Repair downloads
 * only it and the model loads again."
 *
 * All three clauses are easy to fake. A check that hashes nothing reports
 * nothing wrong. A repair that re-downloads the whole model "works" and is
 * wrong. And "the model loads again" only means something if the bytes are
 * verified afterwards — so repair re-hashes what it fetched and this suite
 * re-checks the whole set at the end.
 *
 * The transport is a real local HTTP server (not a stubbed fetch), so a download
 * that returns the wrong bytes is exercised for real, and a repair that fetches
 * a file nobody asked for is observable in the request log.
 */

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

const SHARDS = [
  { name: "model-00001-of-00003.gguf", body: "SHARD-ONE-byte-pattern-0123456789" },
  { name: "model-00002-of-00003.gguf", body: "SHARD-TWO-byte-pattern-abcdefghij" },
  { name: "model-00003-of-00003.gguf", body: "SHARD-THREE-byte-pattern-KLMNOPQRST" },
];

/** A local HTTP server that serves the given bodies and logs every request path. */
async function startServer(bodies: Record<string, string>): Promise<{
  base: string;
  requests: string[];
  stop: () => Promise<void>;
}> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").replace(/^\//, ""));
    requests.push(name);
    const body = bodies[name];
    if (body === undefined) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export function register(th: TestHarness): void {
  th.test("model health: a first check establishes the baseline and says the hashes are unverified", async () => {
    const modelsDir = await tempDir("lc4-mh-baseline-");
    try {
      for (const shard of SHARDS) await writeFile(path.join(modelsDir, shard.name), shard.body, "utf8");

      const report = await checkModels({ modelsDir });
      expect(report.healthy.length).toBe(0);
      expect(report.corrupt.length).toBe(0);
      // Trust-on-first-use is reported as its own bucket, not as "healthy".
      expect(report.recorded.length).toBe(3);
      expect(report.ok).toBe(true);

      const manifest = await loadManifest(manifestPathFor(modelsDir));
      for (const shard of SHARDS) {
        expect(manifest.files[shard.name]!.trustOnFirstUse).toBe(true);
        expect(manifest.files[shard.name]!.sha256.length).toBe(64);
      }

      // Second run verifies instead of recording.
      const again = await checkModels({ modelsDir });
      expect(again.healthy.length).toBe(3);
      expect(again.recorded.length).toBe(0);
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
  });

  th.test("model health: corrupting one shard names exactly that shard, and repair fetches only it", async () => {
    const modelsDir = await tempDir("lc4-mh-repair-");
    const server = await startServer(Object.fromEntries(SHARDS.map((s) => [s.name, s.body])));
    try {
      // Establish the baseline through the download path's recorder, so each
      // entry knows where its bytes came from (that is what makes repair honest).
      for (const shard of SHARDS) {
        const file = path.join(modelsDir, shard.name);
        await writeFile(file, shard.body, "utf8");
        await recordModelFile({ modelsDir, file, sourceUrl: `${server.base}/${shard.name}` });
      }
      expect((await checkModels({ modelsDir })).ok).toBe(true);

      // Corrupt the middle shard, exactly as a bad write or a truncated download would.
      const victim = path.join(modelsDir, SHARDS[1]!.name);
      await writeFile(victim, "TRUNCATED", "utf8");

      const report = await checkModels({ modelsDir });
      expect(report.ok).toBe(false);
      expect(report.corrupt.length).toBe(1);
      expect(report.corrupt[0]!.name).toBe(SHARDS[1]!.name);
      // The other shards are untouched and still verify.
      expect(report.healthy.length).toBe(2);
      expect(report.healthy.some((h) => h.name === SHARDS[1]!.name)).toBe(false);

      const repair = await repairModels(report, {
        modelsDir,
        download: async (target) => {
          const res = await fetch(target.sourceUrl!);
          await writeFile(target.file, await res.text(), "utf8");
        },
      });
      expect(repair.failed.length).toBe(0);
      expect(repair.stillBad.length).toBe(0);
      expect(repair.downloaded.length).toBe(1);
      expect(repair.downloaded[0]!.name).toBe(SHARDS[1]!.name);
      // Only the victim was requested from the network. Nothing else was re-fetched.
      expect(server.requests).toEqual([SHARDS[1]!.name]);
      expect((await readFile(victim, "utf8")) === SHARDS[1]!.body).toBe(true);

      // "…and the model loads again": the whole set verifies, so a loader that
      // concatenates the shards in order gets the original bytes.
      const after = await checkModels({ modelsDir });
      expect(after.ok).toBe(true);
      expect(after.healthy.length).toBe(3);
    } finally {
      await server.stop();
      await rm(modelsDir, { recursive: true, force: true });
    }
  });

  th.test("model health: a missing shard is re-fetched, and repair never guesses a source", async () => {
    const modelsDir = await tempDir("lc4-mh-missing-");
    const server = await startServer(Object.fromEntries(SHARDS.map((s) => [s.name, s.body])));
    try {
      // Shard 1 has a recorded source; shard 2 was recorded by a plain check, so
      // the manifest knows its hash but not where it came from.
      await writeFile(path.join(modelsDir, SHARDS[0]!.name), SHARDS[0]!.body, "utf8");
      await recordModelFile({
        modelsDir,
        file: path.join(modelsDir, SHARDS[0]!.name),
        sourceUrl: `${server.base}/${SHARDS[0]!.name}`,
      });
      await writeFile(path.join(modelsDir, SHARDS[1]!.name), SHARDS[1]!.body, "utf8");
      await checkModels({ modelsDir });

      await rm(path.join(modelsDir, SHARDS[0]!.name));
      await rm(path.join(modelsDir, SHARDS[1]!.name));

      const report = await checkModels({ modelsDir });
      expect(report.missing.length).toBe(2);
      expect(report.ok).toBe(false);

      const repair = await repairModels(report, {
        modelsDir,
        download: async (target) => {
          const res = await fetch(target.sourceUrl!);
          await writeFile(target.file, await res.text(), "utf8");
        },
      });
      expect(repair.downloaded.length).toBe(1);
      expect(repair.downloaded[0]!.name).toBe(SHARDS[0]!.name);
      expect(repair.failed.length).toBe(1);
      expect(repair.failed[0]!.name).toBe(SHARDS[1]!.name);
      expect(/no source recorded/.test(repair.failed[0]!.reason)).toBe(true);
      // The shard with no known source was never requested.
      expect(server.requests).toEqual([SHARDS[0]!.name]);
    } finally {
      await server.stop();
      await rm(modelsDir, { recursive: true, force: true });
    }
  });

  th.test("model health: a repair that fetches the wrong bytes is a failure and leaves nothing on disk", async () => {
    const modelsDir = await tempDir("lc4-mh-bad-");
    // The server serves corrupted bytes: the download succeeds, the file is wrong.
    const server = await startServer({ [SHARDS[0]!.name]: "SERVER-SENT-GARBAGE" });
    try {
      const file = path.join(modelsDir, SHARDS[0]!.name);
      await writeFile(file, SHARDS[0]!.body, "utf8");
      await recordModelFile({ modelsDir, file, sourceUrl: `${server.base}/${SHARDS[0]!.name}` });
      await writeFile(file, "CORRUPT", "utf8");

      const report = await checkModels({ modelsDir });
      expect(report.corrupt.length).toBe(1);
      const repair = await repairModels(report, {
        modelsDir,
        download: async (target) => {
          const res = await fetch(target.sourceUrl!);
          await writeFile(target.file, await res.text(), "utf8");
        },
      });
      expect(repair.stillBad.length).toBe(1);
      expect(repair.stillBad[0]!.name).toBe(SHARDS[0]!.name);
      expect(/but the manifest expects/.test(repair.stillBad[0]!.reason)).toBe(true);
      // The half-good file is gone rather than left to look loadable.
      let exists = true;
      try {
        await stat(file);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
      // The recorded hash was not overwritten with the bad bytes.
      const manifest = await loadManifest(manifestPathFor(modelsDir));
      const originalSha = createHash("sha256").update(SHARDS[0]!.body).digest("hex");
      expect(manifest.files[SHARDS[0]!.name]!.sha256).toBe(originalSha);
    } finally {
      await server.stop();
      await rm(modelsDir, { recursive: true, force: true });
    }
  });

  th.test("model health: only model files are inspected, and partial downloads are ignored", async () => {
    const modelsDir = await tempDir("lc4-mh-filter-");
    try {
      await writeFile(path.join(modelsDir, "notes.txt"), "not a model", "utf8");
      await writeFile(path.join(modelsDir, "weights.gguf.partial"), "half a download", "utf8");
      await writeFile(path.join(modelsDir, "real.safetensors"), "tensor bytes", "utf8");
      const files = await listModelFiles(modelsDir);
      expect(files.length).toBe(1);
      expect(path.basename(files[0]!)).toBe("real.safetensors");
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
  });

  th.test("model health: the CLI reports the corrupt shard by name", async () => {
    const modelsDir = await tempDir("lc4-mh-cli-");
    try {
      for (const shard of SHARDS) await writeFile(path.join(modelsDir, shard.name), shard.body, "utf8");
      const cli = path.join(process.cwd(), "src", "cli.ts");
      const run = (args: string[]): Promise<{ code: number | null; stdout: string }> =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ["--experimental-strip-types", cli, ...args], {
            env: { ...process.env, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9" },
          });
          let stdout = "";
          child.stdout.on("data", (d) => (stdout += String(d)));
          child.on("close", (code) => resolve({ code, stdout }));
        });

      const first = await run(["models", "health", "--models-dir", modelsDir, "--json"]);
      expect(first.code).toBe(0);
      expect(JSON.parse(first.stdout).recorded.length).toBe(3);

      await writeFile(path.join(modelsDir, SHARDS[2]!.name), "WRECKED", "utf8");
      const second = await run(["models", "health", "--models-dir", modelsDir, "--json"]);
      const report = JSON.parse(second.stdout);
      expect(report.ok).toBe(false);
      expect(report.corrupt.length).toBe(1);
      expect(report.corrupt[0].name).toBe(SHARDS[2]!.name);
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
  });
}
