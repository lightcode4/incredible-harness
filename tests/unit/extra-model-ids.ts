import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  addExtraModelId,
  extraIdsFor,
  extraModelIdsFile,
  loadExtraModelIds,
  mergeModelList,
  mergeServersWithExtraIds,
  removeExtraModelId,
} from "../../src/agent/extra-model-ids.ts";

/**
 * FR-D13 · Extra model IDs.
 *
 * "Models a server serves but does not list can be added by id, per provider."
 * The spec's test has two halves and both are cheap to fake:
 *
 *   - "it is selectable" — a `mergeModelList` that returns the id proves nothing
 *     unless the merge is an *addition*: the server's own list must survive, the
 *     manual id must be labelled as manual, and a removal must actually remove.
 *   - "a chat to it returns tokens" — this is the half that gets skipped. A UI
 *     row is not a conversation. So the test starts a real HTTP server that
 *     deliberately does **not** advertise the model, and asks the harness to
 *     chat with the manual id; the assertion is that tokens come back *and* that
 *     the request body carried the id the user typed.
 */

async function tempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "lc4-extra-ids-"));
}

/** A vLLM-ish server that lists only `listed-model` but answers any model id. */
async function startStingyServer(): Promise<{
  base: string;
  chatModels: string[];
  stop: () => Promise<void>;
}> {
  const chatModels: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/v1/models")) {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: [{ id: "listed-model", object: "model" }] }));
      return;
    }
    if (url.startsWith("/v1/chat/completions")) {
      let body = "";
      req.on("data", (d) => (body += String(d)));
      req.on("end", () => {
        let parsed: { model?: string; stream?: boolean } = {};
        try {
          parsed = JSON.parse(body);
          chatModels.push(String(parsed.model));
        } catch {
          chatModels.push("<unparsed>");
        }
        if (parsed.stream) {
          // The harness asks for a stream; answering with plain JSON leaves it
          // holding an empty message, so the fake server streams properly.
          res.writeHead(200, { "content-type": "text/event-stream" });
          const chunk = {
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            model: parsed.model,
            choices: [{ index: 0, delta: { content: "MANUAL-ID-TOKENS" }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write(
            `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        const payload = {
          id: "chatcmpl-test",
          object: "chat.completion",
          model: parsed.model,
          choices: [
            { index: 0, message: { role: "assistant", content: "MANUAL-ID-TOKENS" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
      });
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}/v1`,
    chatModels,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function register(th: TestHarness): void {
  th.test("extra model ids: a manual id appears beside the server's own list and can be removed", async () => {
    const home = await tempHome();
    try {
      const file = extraModelIdsFile(home);
      await addExtraModelId({ provider: "vllm", id: "my-org/my-model", file });

      const store = await loadExtraModelIds(file);
      const merged = mergeModelList("vllm", ["listed-model"], store);
      expect(merged).toEqual([
        { id: "listed-model", source: "server" },
        { id: "my-org/my-model", source: "manual" },
      ]);

      // An id the server already lists is not duplicated by a manual entry.
      const both = mergeModelList("vllm", ["my-org/my-model"], store);
      expect(both).toEqual([{ id: "my-org/my-model", source: "server" }]);

      // Per-provider: another provider sees nothing.
      expect(mergeModelList("ollama", [], store)).toEqual([]);

      // The server payload the dashboard reads carries the manual ids separately.
      const servers = mergeServersWithExtraIds(
        [{ name: "vllm", models: ["listed-model"] }],
        store,
      );
      expect(servers[0]!.manualModels).toEqual(["my-org/my-model"]);
      expect(servers[0]!.models).toEqual(["listed-model", "my-org/my-model"]);

      const { removed } = await removeExtraModelId({ provider: "vllm", id: "my-org/my-model", file });
      expect(removed).toBe(true);
      expect(extraIdsFor(await loadExtraModelIds(file), "vllm").length).toBe(0);
      expect(mergeModelList("vllm", ["listed-model"], await loadExtraModelIds(file))).toEqual([
        { id: "listed-model", source: "server" },
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("extra model ids: adding twice is idempotent and junk ids are refused", async () => {
    const home = await tempHome();
    try {
      const file = extraModelIdsFile(home);
      await addExtraModelId({ provider: "lm-studio", id: "qwen3:8b", file });
      await addExtraModelId({ provider: "lmstudio", id: "qwen3:8b", file });
      const store = await loadExtraModelIds(file);
      // The two provider spellings are one provider, and the id is stored once.
      expect(extraIdsFor(store, "lmstudio")).toEqual(["qwen3:8b"]);

      const rejects: string[] = [];
      for (const bad of ["", "  ", "has space", 'quote"inside', "line\nbreak", "-leading-dash", "x".repeat(201)]) {
        try {
          await addExtraModelId({ provider: "ollama", id: bad, file });
          rejects.push(`accepted:${JSON.stringify(bad)}`);
        } catch {
          // expected
        }
      }
      expect(rejects).toEqual([]);
      // Nothing invalid was written.
      expect(extraIdsFor(await loadExtraModelIds(file), "ollama")).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("extra model ids: a corrupt store drops bad rows instead of losing the good ones", async () => {
    const home = await tempHome();
    try {
      const file = extraModelIdsFile(home);
      await addExtraModelId({ provider: "ollama", id: "good:latest", file });
      const raw = JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8"));
      raw.providers.ollama.push({ id: "bad id", provider: "ollama" }, { nope: true }, { id: "alsogood:1b" });
      await writeFile(file, JSON.stringify(raw), "utf8");

      const store = await loadExtraModelIds(file);
      expect(extraIdsFor(store, "ollama")).toEqual(["good:latest", "alsogood:1b"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("extra model ids: a chat to a manually added id returns tokens", async () => {
    const home = await tempHome();
    const server = await startStingyServer();
    try {
      await addExtraModelId({ provider: "vllm", id: "my-org/my-model", file: extraModelIdsFile(home) });

      const cli = path.join(process.cwd(), "src", "cli.ts");
      const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            cli,
            "run",
            "say hi",
            "--provider",
            "vllm",
            "--base-url",
            server.base,
            "--model",
            "my-org/my-model",
            "--workspace",
            home,
          ],
          { env: { ...process.env, HOME: home }, cwd: process.cwd() },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

      // The model answered — a row in a picker would not have produced tokens.
      expect(out.stdout.includes("MANUAL-ID-TOKENS")).toBe(true);
      // …and the id the user typed is the id that was asked for.
      expect(server.chatModels).toEqual(["my-org/my-model"]);
      // The server never advertised it, which is the whole reason this feature exists.
      expect(out.code === 0 || out.stdout.length > 0).toBe(true);
    } finally {
      await server.stop();
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("extra model ids: the CLI adds, lists and removes per provider", async () => {
    const home = await tempHome();
    try {
      const cli = path.join(process.cwd(), "src", "cli.ts");
      const run = (args: string[]): Promise<{ code: number | null; stdout: string }> =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ["--experimental-strip-types", cli, ...args], {
            env: { ...process.env, HOME: home },
          });
          let stdout = "";
          child.stdout.on("data", (d) => (stdout += String(d)));
          child.on("close", (code) => resolve({ code, stdout }));
        });

      const empty = await run(["models", "ids", "list"]);
      expect(empty.stdout.includes("No manual model ids")).toBe(true);

      await run(["models", "ids", "add", "ollama", "my-org/my-model"]);
      const listed = await run(["models", "ids", "list", "--json"]);
      const store = JSON.parse(listed.stdout);
      expect(store.providers.ollama[0].id).toBe("my-org/my-model");

      const bad = await run(["models", "ids", "add", "ollama", "two words"]);
      expect(bad.stdout.includes("must not contain whitespace")).toBe(true);

      await run(["models", "ids", "rm", "ollama", "my-org/my-model"]);
      const after = await run(["models", "ids", "list"]);
      expect(after.stdout.includes("No manual model ids")).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}
