import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  CIVITAI_KEY_ENV,
  listCivitaiModel,
  listHuggingFaceModel,
  parseSourceInput,
  planSourceDownload,
  precisionOf,
} from "../../src/agent/model-sources.ts";

/**
 * FR-D03 · Sources and revisions.
 *
 * T-D03 is one sentence: "Open a CivitAI model with several files: pick a
 * non-default quant and confirm the download URL contains that file, not the
 * newest." So the central assertion is exactly that — the URL names the chosen
 * file — and its inverse is asserted too: when a source can only offer a
 * version-level URL, picking a non-default file is *refused*, because that URL
 * would quietly deliver a different file.
 *
 * CivitAI requires a key, so the missing-key path is a first-class case, not an
 * afterthought.
 */

type FetchCall = { url: string; headers: Record<string, string> };

function fakeFetch(routes: Record<string, unknown>, calls: FetchCall[] = []): typeof fetch {
  return (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (key === undefined) {
      return new Response(JSON.stringify({ error: `no fixture for ${url}` }), { status: 404 });
    }
    const value = routes[key];
    if (value instanceof Response) return value;
    return new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const CIVITAI_MODEL = {
  name: "Flux Dev Uncensored",
  description: "<p>A flux checkpoint with <b>no safety filter</b>.</p>",
  modelVersions: [
    {
      id: 9002,
      name: "v2 (newest)",
      baseModel: "Flux.1 D",
      publishedAt: "2026-11-02T00:00:00Z",
      primaryFile: "flux-v2-fp16.safetensors",
      files: [
        {
          id: 1,
          name: "flux-v2-fp16.safetensors",
          type: "Model",
          sizeKB: 24_000_000,
          // A version-level URL: it addresses the version, not the file.
          downloadUrl: "https://civitai.com/api/download/models/9002?type=Model&format=SafeTensor",
          metadata: { fp: "fp16" },
          hashes: { SHA256: "aa11" },
        },
        {
          id: 2,
          name: "flux-v2-fp8.safetensors",
          type: "Model",
          sizeKB: 12_000_000,
          downloadUrl: "https://civitai.com/api/download/models/9002/files/flux-v2-fp8.safetensors",
          metadata: { fp: "fp8" },
        },
        {
          id: 3,
          name: "vae.safetensors",
          type: "VAE",
          sizeKB: 300,
          downloadUrl: "https://civitai.com/api/download/models/9002/files/vae.safetensors",
        },
      ],
    },
    {
      id: 9001,
      name: "v1",
      baseModel: "Flux.1 D",
      primaryFile: "flux-v1-fp16.safetensors",
      files: [
        {
          id: 4,
          name: "flux-v1-fp16.safetensors",
          type: "Model",
          sizeKB: 24_000_000,
          downloadUrl: "https://civitai.com/api/download/models/9001?type=Model",
        },
      ],
    },
  ],
};

export function register(th: TestHarness): void {
  th.test("model sources: CivitAI needs a key, and its listing keeps files, precision and the description", async () => {
    // No key: refused before any request is attempted, and the message says how.
    const calls: FetchCall[] = [];
    const fetchImpl = fakeFetch({ "/api/v1/models/": CIVITAI_MODEL }, calls);
    await expect(listCivitaiModel("9002", { fetchImpl, token: "" })).toReject("API key");
    expect(calls.length).toBe(0);

    const withKey = await listCivitaiModel("9002", { fetchImpl, token: "k-123" });
    expect(calls[0].url).toContain("/api/v1/models/9002");
    expect(calls[0].headers.Authorization).toBe("Bearer k-123");
    expect(withKey.description).toContain("no safety filter");
    expect(withKey.description).not.toContain("<b>");

    // Two versions, newest first, and the VAEs are not offered as the model.
    expect(withKey.versions).toHaveLength(2);
    expect(withKey.versions[0].newest).toBe(true);
    const files = withKey.versions[0].files.map((f) => f.name);
    expect(files).toEqual(["flux-v2-fp16.safetensors", "flux-v2-fp8.safetensors"]);
    expect(withKey.versions[0].files[1].precision).toBe("fp8");
    expect(withKey.versions[0].files[0].primary).toBe(true);
    expect(withKey.versions[0].files[1].primary).toBe(false);

    // A rejected key is reported as such rather than as a generic failure.
    const denied = fakeFetch({ "/api/v1/models/": new Response("{}", { status: 401 }) });
    await expect(listCivitaiModel("9002", { fetchImpl: denied, token: "bad" })).toReject("rejected the API key");
  });

  th.test("model sources: picking a non-default quant yields a URL naming that file, not the newest", async () => {
    const fetchImpl = fakeFetch({ "/api/v1/models/": CIVITAI_MODEL });
    const catalog = await listCivitaiModel("9002", { fetchImpl, token: "k" });

    // The newest + primary file when nothing is chosen — and it says so.
    const implicit = planSourceDownload(catalog, {});
    expect(implicit.filename).toBe("flux-v2-fp16.safetensors");
    expect(implicit.warnings.join(" ")).toContain("no file was chosen");
    expect(implicit.description).toContain("no safety filter");

    // The T-D03 case: a non-default quant, chosen, and the URL carries its name.
    const chosen = planSourceDownload(catalog, { file: "flux-v2-fp8.safetensors" });
    expect(chosen.filename).toBe("flux-v2-fp8.safetensors");
    expect(chosen.url).toContain("flux-v2-fp8.safetensors");
    expect(chosen.url).not.toBe(implicit.url);
    expect(chosen.file.precision).toBe("fp8");
    expect(chosen.versionName).toBe("v2 (newest)");

    // An older version can be pinned, and its file comes with it.
    const pinned = planSourceDownload(catalog, { versionId: "9001", file: "flux-v1-fp16.safetensors" });
    expect(pinned.url).toContain("/9001");
    expect(pinned.url).not.toContain("9002");
    expect(pinned.versionName).toBe("v1");

    // A version-level URL cannot address a non-default file. Refusing is the
    // honest answer; handing it back would download the wrong weights.
    const versionLevel = {
      ...catalog,
      versions: catalog.versions.map((v) => ({
        ...v,
        files: v.files.map((f) => ({ ...f, url: "https://civitai.com/api/download/models/9002" })),
      })),
    };
    expect(() => planSourceDownload(versionLevel, { file: "flux-v2-fp8.safetensors" })).toThrow("would deliver the primary file");

    // Unknown file / unknown version are named, with the options, not "not found".
    expect(() => planSourceDownload(catalog, { file: "nope.safetensors" })).toThrow("no file");
    expect(() => planSourceDownload(catalog, { versionId: "1" })).toThrow("no version");
  });

  th.test("model sources: Hugging Face revisions are listed, and a revision pins the URL", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = fakeFetch(
      {
        "/refs": {
          branches: [{ name: "main", targetCommit: "abc123" }, { name: "dev", targetCommit: "def456" }],
          tags: [{ name: "v1.0" }],
        },
        "/tree/": [
          { type: "file", path: "model-00001-of-00002.safetensors", size: 100 },
          { type: "file", path: "model-Q4_K_M.gguf", size: 50 },
          { type: "file", path: "README.md", size: 1 },
          { type: "directory", path: "sub" },
        ],
      },
      calls,
    );
    const catalog = await listHuggingFaceModel("acme/weights", { fetchImpl, token: "hf" });
    expect(catalog.versions[0].id).toBe("abc123");
    expect(catalog.versions[0].newest).toBe(true);
    const revNames = catalog.versions.map((v) => v.id);
    expect(revNames).toContain("dev");
    expect(revNames).toContain("v1.0");
    // README and directories are not weights.
    expect(catalog.versions[0].files.map((f) => f.name)).toEqual([
      "model-00001-of-00002.safetensors",
      "model-Q4_K_M.gguf",
    ]);

    const plan = planSourceDownload(catalog, { file: "model-Q4_K_M.gguf" });
    expect(plan.url).toContain("/resolve/abc123/model-Q4_K_M.gguf");
    expect(plan.file.precision).toBe("Q4_K_M");
    // A revision whose files were not listed cannot pretend to have files.
    expect(() => planSourceDownload(catalog, { versionId: "dev" })).toThrow("lists no weight files here");
    expect(calls.some((c) => c.headers.Authorization === "Bearer hf")).toBe(true);
  });

  th.test("model sources: the HTTP surface plans without downloading, and a non-default pick survives the round trip", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-src-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    let fixture: { server: Server; base: string } | null = null;
    try {
      // A local stand-in for huggingface.co, so nothing here depends on the network.
      const routes: Record<string, unknown> = {
        "/refs": { branches: [{ name: "main", targetCommit: "abc123" }, { name: "dev", targetCommit: "def456" }], tags: [] },
        "/tree/": [
          { type: "file", path: "weights-fp16.safetensors", size: 100 },
          { type: "file", path: "weights-Q4_K_M.gguf", size: 50 },
        ],
      };
      fixture = await startFixture(routes);

      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await mkdir(ws, { recursive: true });
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));

      const port = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port, civitaiKey: "", hfHost: `http://${fixture.base}` });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (route: string, body: unknown) =>
        fetch(`${base}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

      // CivitAI with no key configured: 428 + needsKey, so the panel can ask for a
      // key instead of showing a network error.
      const noKey = await post("/api/models/sources/catalog", { input: "https://civitai.com/models/9002" });
      expect(noKey.status).toBe(428);
      expect(noKey.body.needsKey).toBe(true);

      const junk = await post("/api/models/sources/catalog", { input: "   " });
      expect(junk.status).toBe(400);
      // A blank source says what a source looks like, rather than "not found".
      expect(String(junk.body.error)).toContain("A source is required");

      // Catalog through the route, against the fixture.
      const catalog = await post("/api/models/sources/catalog", { source: "huggingface", id: "acme/weights" });
      expect(catalog.status).toBe(200);
      expect(catalog.body.catalog.versions[0].id).toBe("abc123");
      expect(catalog.body.catalog.versions.map((v: { id: string }) => v.id)).toContain("dev");

      // Planning a non-default file: the URL that comes back names that file.
      const plan = await post("/api/models/sources/plan", {
        source: "huggingface",
        id: "acme/weights",
        file: "weights-Q4_K_M.gguf",
      });
      expect(plan.status).toBe(200);
      expect(plan.body.plan.filename).toBe("weights-Q4_K_M.gguf");
      expect(plan.body.plan.url).toContain("weights-Q4_K_M.gguf");
      expect(plan.body.plan.url).toContain("/resolve/abc123/");
      // The URL survives the download entry point unchanged: resolveCuratedOrUrl
      // (which /api/models/download runs) must hand back the same URL.
      const { resolveCuratedOrUrl } = await import("../../src/agent/providers/downloader.ts");
      const handed = resolveCuratedOrUrl(plan.body.plan.url);
      expect(handed.url).toBe(plan.body.plan.url);
      expect(handed.filename).toBe("weights-Q4_K_M.gguf");

      // A file that is not in the version is a 400 naming the ones that are.
      const badPlan = await post("/api/models/sources/plan", {
        source: "huggingface",
        id: "acme/weights",
        file: "not-a-file.gguf",
      });
      expect(badPlan.status).toBe(400);
      expect(String(badPlan.body.error)).toContain("weights-fp16.safetensors");

      // GET is not a plan.
      const wrongMethod = await fetch(`${base}/api/models/sources/plan`).then((r) => r.status);
      expect(wrongMethod).toBe(405);

      // The panel exists in what the server serves.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openModelSourceModal");
      expect(page).toContain("/api/models/sources/catalog");
      expect(page).toContain("/api/models/sources/plan");
      // The planned URL is handed to the existing downloader unchanged.
      expect(page).toContain("/api/models/download");
      expect(page).toContain("presetOrUrl: lastPlan.url");
    } finally {
      if (ui) await stopUi(ui);
      if (fixture) await new Promise<void>((r) => fixture!.server.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("model sources: pasted identifiers resolve to a source, and precision labels are read not guessed", () => {
    expect(parseSourceInput("https://civitai.com/models/12345?modelVersionId=999")).toEqual({
      source: "civitai",
      id: "12345",
      versionId: "999",
    });
    expect(parseSourceInput("https://huggingface.co/acme/weights/tree/v1.0")).toEqual({
      source: "huggingface",
      id: "acme/weights",
      versionId: "v1.0",
    });
    expect(parseSourceInput("acme/weights")).toEqual({ source: "huggingface", id: "acme/weights" });
    expect(parseSourceInput("98765")).toEqual({ source: "civitai", id: "98765" });
    expect(() => parseSourceInput("what is this")).toThrow("Cannot tell what source");

    expect(precisionOf("flux-v2-fp8.safetensors")).toBe("fp8");
    expect(precisionOf("weights.Q5_K_M.gguf")).toBe("Q5_K_M");
    expect(precisionOf("model.safetensors", "fp16")).toBe("fp16");
    // Nothing declared is not "fp16 by assumption".
    expect(precisionOf("model.safetensors")).toBe("default");
  });
}

async function startFixture(routes: Record<string, unknown>): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const key = Object.keys(routes).find((k) => url.pathname.includes(k));
    if (key === undefined) {
      res.writeHead(404).end("{}");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(routes[key]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, base: `127.0.0.1:${port}` };
}

async function startUi(options: { home: string; ws: string; port: number; civitaiKey: string; hfHost: string }): Promise<{
  proc: ChildProcess;
  port: number;
}> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
    [CIVITAI_KEY_ENV]: options.civitaiKey,
    LC4_HF_HOST: options.hfHost,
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
