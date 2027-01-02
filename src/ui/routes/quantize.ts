import type { IncomingMessage, ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import {
  cancelQuantizeJob,
  listQuantizeJobs,
  planQuantize,
  probeQuantize,
  startQuantizeJob,
} from "../../agent/quantize.ts";

/**
 * FR-D15 · HTTP surface for quantising.
 *
 * The split matters:
 *
 *   - `plan` is pure: it returns the exact argv, the destination, and every
 *     reason the run would be refused. Nothing is written.
 *   - `dry-run` executes the plan with `--dry-run` **only if the local binary
 *     supports it**; when it does not, the answer is a 409 that says so, because
 *     the alternative is to silently run a real quantise under the word "dry".
 *   - `run` re-plans (so a stale plan cannot slip a different argv through) and
 *     then starts the job. It is loopback-only: this spawns a process and writes
 *     to the model directory.
 */

export interface QuantizeRouteDeps {
  modelDirs: () => Promise<string[]>;
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  hereticInstalled?: () => boolean;
}

const PATHS = new Set([
  "/api/models/quantize/status",
  "/api/models/quantize/plan",
  "/api/models/quantize/dry-run",
  "/api/models/quantize/run",
  "/api/models/quantize/jobs",
  "/api/models/quantize/cancel",
]);

export async function handleQuantizeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: QuantizeRouteDeps,
): Promise<boolean> {
  if (!PATHS.has(url.pathname)) return false;

  const mutate = req.method === "POST";
  if (mutate && !deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "Quantising runs on this machine only" });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/models/quantize/jobs") {
    deps.sendJson(res, 200, { ok: true, jobs: listQuantizeJobs() });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/models/quantize/status") {
    const caps = await probeQuantize();
    deps.sendJson(res, 200, {
      ok: true,
      // Kept for the older panel that reads these two booleans.
      llamaQuantize: caps.available,
      hereticAbliterate: deps.hereticInstalled?.() ?? false,
      bin: caps.bin,
      available: caps.available,
      types: caps.types,
      typesFromHelp: caps.typesFromHelp,
      flags: caps.flags,
      error: caps.error ?? null,
    });
    return true;
  }

  if (!mutate) {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  type Body = {
    inputPath?: string;
    quant?: string;
    targetBpw?: number;
    outPath?: string;
    modelsDir?: string;
    overwrite?: boolean;
  };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);
  const dirs = await deps.modelDirs();
  // An unspecified destination means "next to the source", which is what the
  // spec's requantise flow does; a models directory is only used when asked for.
  const plan = await planQuantize({
    inputPath: String(body.inputPath ?? ""),
    quant: body.quant,
    targetBpw: body.targetBpw,
    outPath: body.outPath,
    modelsDir: body.modelsDir,
    overwrite: body.overwrite === true,
  });

  if (url.pathname === "/api/models/quantize/plan") {
    deps.sendJson(res, plan.ok ? 200 : 400, { ok: plan.ok, plan });
    return true;
  }

  if (url.pathname === "/api/models/quantize/dry-run") {
    if (!plan.ok) {
      deps.sendJson(res, 400, { ok: false, plan, error: plan.blockers.join("; ") });
      return true;
    }
    if (!plan.dryRunArgv) {
      deps.sendJson(res, 409, {
        ok: false,
        plan,
        error: `${plan.bin} does not support --dry-run; nothing was executed`,
      });
      return true;
    }
    const out = await new Promise<string>((resolve) => {
      let text = `$ ${plan.dryRunArgv!.join(" ")}\n`;
      const child = spawn(plan.dryRunArgv![0], plan.dryRunArgv!.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const append = (b: Buffer) => {
        text = (text + b.toString("utf8")).slice(-8000);
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", (err) => resolve(`${text}\nerror: ${String(err)}`));
      child.on("exit", (code) => resolve(`${text}\nexit ${code}`));
    });
    deps.sendJson(res, 200, { ok: true, plan, executed: plan.dryRunArgv, output: out });
    return true;
  }

  if (url.pathname === "/api/models/quantize/cancel") {
    const id = String((body as { id?: string }).id ?? "");
    const cancelled = cancelQuantizeJob(id);
    deps.sendJson(res, cancelled ? 200 : 404, cancelled ? { ok: true } : { ok: false, error: "No matching job is running" });
    return true;
  }

  // run
  if (!plan.ok) {
    deps.sendJson(res, 400, { ok: false, plan, error: plan.blockers.join("; ") });
    return true;
  }
  const job = await startQuantizeJob(plan, {
    workspaceDir: deps.workspaceDir,
    modelsDirs: dirs,
  });
  deps.sendJson(res, 200, { ok: job.status !== "failed", plan, job, error: job.error ?? null });
  return true;
}
