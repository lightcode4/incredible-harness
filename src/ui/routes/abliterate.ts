import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  cancelAbliteration,
  listAbliterationJobs,
  probeHeretic,
  startAbliteration,
} from "../../agent/abliterate.ts";
import { probeConverter } from "../../agent/gguf-convert.ts";

/**
 * FR-D16 · HTTP surface for abliteration.
 *
 * `start` returns the job as soon as the five steps exist, and the caller polls
 * `jobs` for per-step progress. The run is refused when the output directory is
 * inside the source directory, because the whole point is that the base weights
 * are read-only; and it is loopback-only, because this spawns a process and
 * writes weights to disk.
 */

export interface AbliterateRouteDeps {
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  hereticBin?: () => string | undefined;
  convertScript?: () => string | undefined;
}

const PATHS = new Set([
  "/api/models/abliterate/status",
  "/api/models/abliterate/jobs",
  "/api/models/abliterate/start",
  "/api/models/abliterate/cancel",
]);

export async function handleAbliterateRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AbliterateRouteDeps,
): Promise<boolean> {
  if (!PATHS.has(url.pathname)) return false;

  if (req.method === "GET" && url.pathname === "/api/models/abliterate/jobs") {
    deps.sendJson(res, 200, { ok: true, jobs: listAbliterationJobs() });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/models/abliterate/status") {
    const caps = await probeHeretic({ bin: deps.hereticBin?.() });
    const converter = await probeConverter({ script: deps.convertScript?.() });
    deps.sendJson(res, 200, {
      ok: true,
      heretic: { ...caps, kind: "heretic" },
      converter: { ...converter, kind: "convert_hf_to_gguf" },
      // Without a converter the merged safetensors cannot become a servable
      // model, so the panel says so up front instead of after a long run.
      serveable: converter.available,
      llamaQuantize: false,
    });
    return true;
  }

  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "Abliteration runs on this machine only" });
    return true;
  }

  type Body = {
    repo?: string;
    revision?: string;
    files?: unknown;
    sourceDir?: string;
    outputDir?: string;
    trials?: number;
    lora?: boolean;
    engineEndpoint?: string;
    engineModel?: string;
    jbbPromptsFile?: string;
    mmluFile?: string;
    expectedSha256?: Record<string, string>;
    sampleSize?: number;
    sourceBaseUrl?: string;
    convertScript?: string;
    id?: string;
  };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);

  if (url.pathname === "/api/models/abliterate/cancel") {
    const cancelled = cancelAbliteration(String(body.id ?? ""));
    deps.sendJson(res, cancelled ? 200 : 404, cancelled ? { ok: true } : { ok: false, error: "No matching job is running" });
    return true;
  }

  const sourceDir = String(body.sourceDir ?? "").trim();
  const outputDir = String(body.outputDir ?? "").trim();
  if (!sourceDir || !outputDir) {
    deps.sendJson(res, 400, { ok: false, error: "sourceDir and outputDir are both required" });
    return true;
  }
  const rel = path.relative(path.resolve(sourceDir), path.resolve(outputDir));
  if (!rel || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    deps.sendJson(res, 400, {
      ok: false,
      error: "outputDir must be outside sourceDir: the original weights are never overwritten",
    });
    return true;
  }
  const files = Array.isArray(body.files) ? body.files.map((f) => String(f)) : [];
  if (!files.length) {
    deps.sendJson(res, 400, { ok: false, error: "files must list the weights to fetch" });
    return true;
  }

  const job = await startAbliteration(
    {
      repo: String(body.repo ?? ""),
      revision: String(body.revision ?? ""),
      files,
      sourceDir,
      outputDir,
      trials: body.trials,
      lora: body.lora === true,
      engineEndpoint: body.engineEndpoint,
      engineModel: body.engineModel,
      jbbPromptsFile: body.jbbPromptsFile,
      mmluFile: body.mmluFile,
      expectedSha256: body.expectedSha256,
      sampleSize: body.sampleSize,
      sourceBaseUrl: body.sourceBaseUrl,
      convertScript: body.convertScript,
    },
    { workspaceDir: deps.workspaceDir, hereticBin: deps.hereticBin?.() },
  );
  deps.sendJson(res, 200, { ok: job.status !== "failed", job, error: job.error ?? null });
  return true;
}
