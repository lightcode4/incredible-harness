import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import {
  describeSampling,
  loadPersonaSampling,
  mergeSampling,
  SAMPLING_HELP,
  SAMPLING_LIMITS,
  samplingDiffers,
  validateSampling,
  type PersonaSampling,
} from "../../agent/persona-sampling.ts";

/**
 * FR-L02 · Per-persona sampling over HTTP.
 *
 *   GET  /api/personas/sampling?persona=<id>&chat=<temperature> → effective + sentence
 *   POST /api/personas/sampling { persona, sampling }           → persist one persona's
 *
 * Overrides live in their own file (`persona-sampling.json`) so a builtin persona can
 * carry sampling without the UI having to copy the persona or lose its `builtin` flag.
 */

export interface PersonaSamplingDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  workspaceDir: () => string;
}

function filePath(ws: string): string {
  return path.join(ws, ".harness", "persona-sampling.json");
}

const readOverrides = (ws: string) => loadPersonaSampling(ws);

export async function handlePersonaSamplingRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PersonaSamplingDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/personas/sampling") return false;
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "persona sampling is local to this machine" });
    return true;
  }
  const ws = deps.workspaceDir();
  const overrides = await readOverrides(ws);

  if (req.method === "GET") {
    const persona = (url.searchParams.get("persona") || "").trim();
    const chatTemp = Number(url.searchParams.get("chat"));
    const chat: PersonaSampling = Number.isFinite(chatTemp) ? { temperature: chatTemp } : {};
    const personaSampling = persona ? overrides[persona] ?? {} : {};
    const effective = mergeSampling(chat, personaSampling);
    deps.sendJson(res, 200, {
      ok: true,
      persona,
      sampling: personaSampling,
      chat,
      effective,
      differs: samplingDiffers(chat, personaSampling),
      describe: describeSampling(chat, personaSampling),
      help: SAMPLING_HELP,
      limits: SAMPLING_LIMITS,
      overrides,
    });
    return true;
  }

  const body = await deps.readJsonBody<{ persona?: unknown; sampling?: unknown }>(req);
  const persona = typeof body?.persona === "string" ? body.persona.trim() : "";
  if (!persona) {
    deps.sendJson(res, 400, { ok: false, error: "persona is required" });
    return true;
  }
  let sampling: PersonaSampling;
  try {
    sampling = validateSampling(body.sampling);
  } catch (err) {
    deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
    return true;
  }
  const next = { ...overrides };
  if (Object.keys(sampling).length === 0) delete next[persona];
  else next[persona] = sampling;
  const file = filePath(ws);
  await mkdir(path.dirname(file), { recursive: true });
  if (!existsSync(file) && Object.keys(next).length === 0) {
    deps.sendJson(res, 200, { ok: true, persona, sampling: {}, describe: describeSampling({}, {}), help: SAMPLING_HELP });
    return true;
  }
  const tmp = file + ".tmp";
  await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  await rename(tmp, file);
  deps.sendJson(res, 200, {
    ok: true,
    persona,
    sampling,
    describe: describeSampling({}, sampling),
    effective: mergeSampling({}, sampling),
    help: SAMPLING_HELP,
  });
  return true;
}
