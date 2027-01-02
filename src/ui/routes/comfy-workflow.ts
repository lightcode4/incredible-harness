import type { IncomingMessage, ServerResponse } from "node:http";
import {
  bindToModel,
  importWorkflow,
  importWorkflowFile,
  readInventory,
  runWorkflow,
  validateWorkflow,
  type ImportedWorkflow,
} from "../../agent/comfy-workflow.ts";

/**
 * FR-F13 · HTTP surface for ComfyUI workflows.
 *
 * Four things the Create tab needs, in the order a person does them:
 *
 *   GET  /api/comfy/inventory?base=…      what this engine actually has
 *   POST /api/comfy/workflows/import      a workflow file, mapped into the params
 *   POST /api/comfy/workflows/validate    the traffic light, with packs and models named
 *   POST /api/comfy/workflows/run         post it, then wait for history to name files
 *
 * The engine is ComfyUI's own HTTP API, so `base` is a real URL to a real server.
 * Nothing here invents a result: `run` only returns `ok` when `/history/<prompt_id>`
 * names output files.
 */

export interface ComfyWorkflowDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  /** Default ComfyUI base URL, e.g. http://127.0.0.1:8188. */
  comfyBaseUrl?: () => string;
  fetchImpl?: typeof fetch;
}

type WorkflowBody = {
  path?: string;
  workflow?: unknown;
  base?: string;
  model?: string;
};

function resolveBase(
  deps: ComfyWorkflowDeps,
  body: { base?: string },
): string | { error: string } {
  const base = (String(body.base ?? "").trim() || deps.comfyBaseUrl?.() || "").replace(/\/+$/, "");
  if (!base) {
    return {
      error:
        "no ComfyUI endpoint configured: set COMFYUI_URL (or pass base) to the engine URL, e.g. http://127.0.0.1:8188",
    };
  }
  return base;
}

async function loadWorkflow(
  body: WorkflowBody,
): Promise<{ workflow: ImportedWorkflow } | { error: string }> {
  if (body.workflow !== undefined) {
    try {
      return { workflow: importWorkflow(body.workflow) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  const file = String(body.path ?? "").trim();
  if (!file) return { error: "pass either `path` (a workflow .json on this machine) or `workflow` (its JSON)" };
  try {
    return { workflow: await importWorkflowFile(file) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function handleComfyWorkflowRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ComfyWorkflowDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/comfy/")) return false;
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "ComfyUI workflows talk to an engine on this machine only" });
    return true;
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  if (url.pathname === "/api/comfy/inventory" && req.method === "GET") {
    const base = resolveBase(deps, { base: url.searchParams.get("base") ?? "" });
    if (typeof base !== "string") {
      deps.sendJson(res, 400, { ok: false, ...base });
      return true;
    }
    try {
      const raw = await fetchImpl(`${base}/object_info`);
      if (!raw.ok) {
        deps.sendJson(res, 502, { ok: false, error: `${base}/object_info answered ${raw.status}` });
        return true;
      }
      const inventory = readInventory(await raw.json());
      deps.sendJson(res, 200, {
        ok: true,
        base,
        classes: [...inventory.classes].sort(),
        checkpoints: [...inventory.checkpoints],
        loras: [...inventory.loras],
      });
    } catch (err) {
      deps.sendJson(res, 502, {
        ok: false,
        error: `cannot reach the engine at ${base}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return true;
  }

  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  if (url.pathname === "/api/comfy/workflows/import") {
    const body = await deps.readJsonBody<WorkflowBody>(req).catch(() => ({}) as WorkflowBody);
    const loaded = await loadWorkflow(body);
    if ("error" in loaded) {
      deps.sendJson(res, 400, { ok: false, error: loaded.error });
      return true;
    }
    const { workflow } = loaded;
    // The mapping is returned in full so Create can render it without a second call.
    deps.sendJson(res, 200, {
      ok: true,
      format: workflow.format,
      nodes: workflow.nodeTypes.length,
      nodeTypes: workflow.nodeTypes,
      params: workflow.params,
      model: body.model ? bindToModel(workflow, String(body.model)).model : null,
    });
    return true;
  }

  if (url.pathname === "/api/comfy/workflows/validate") {
    const body = await deps.readJsonBody<WorkflowBody>(req).catch(() => ({}) as WorkflowBody);
    const loaded = await loadWorkflow(body);
    if ("error" in loaded) {
      deps.sendJson(res, 400, { ok: false, error: loaded.error });
      return true;
    }
    const base = resolveBase(deps, body);
    if (typeof base !== "string") {
      deps.sendJson(res, 400, { ok: false, ...base });
      return true;
    }
    try {
      const raw = await fetchImpl(`${base}/object_info`);
      if (!raw.ok) {
        // Unreachable engine is not "green": it is reported as its own failure.
        deps.sendJson(res, 502, { ok: false, error: `${base}/object_info answered ${raw.status}` });
        return true;
      }
      const validation = validateWorkflow(loaded.workflow, readInventory(await raw.json()));
      deps.sendJson(res, 200, { ok: true, base, ...validation, params: loaded.workflow.params });
    } catch (err) {
      deps.sendJson(res, 502, {
        ok: false,
        error: `cannot reach the engine at ${base}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return true;
  }

  if (url.pathname === "/api/comfy/workflows/run") {
    const body = await deps.readJsonBody<WorkflowBody & { timeoutMs?: number; clientId?: string }>(req).catch(
      () => ({}) as WorkflowBody & { timeoutMs?: number; clientId?: string },
    );
    const loaded = await loadWorkflow(body);
    if ("error" in loaded) {
      deps.sendJson(res, 400, { ok: false, error: loaded.error });
      return true;
    }
    const base = resolveBase(deps, body);
    if (typeof base !== "string") {
      deps.sendJson(res, 400, { ok: false, ...base });
      return true;
    }
    const outcome = await runWorkflow({
      base,
      workflow: loaded.workflow,
      clientId: String(body.clientId ?? "").trim() || "lightcode4/create",
      timeoutMs: Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : 120_000,
      fetchImpl,
    });
    // 502 when the engine could not be driven; 200 with ok:false when it ran and
    // produced nothing, so the caller can tell "no engine" from "no picture".
    const status = outcome.ok ? 200 : String(outcome.error ?? "").startsWith("cannot reach") ? 502 : 200;
    deps.sendJson(res, status, { ok: outcome.ok, base, ...outcome });
    return true;
  }

  return false;
}
