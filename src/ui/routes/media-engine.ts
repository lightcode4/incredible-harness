import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MediaEngineRegistry,
  defaultDraft,
  defaultSearchRoots,
  detectEngines,
  diagnoseEngine,
  planGpu,
  planLaunch,
  probeNvidia,
  startEngineRecords,
  type EngineRecord,
  type GpuCard,
  type GpuMode,
  type StartedEngine,
} from "../../agent/media-engine.ts";

/**
 * FR-F17 · HTTP surface for local media engines.
 *
 *   GET  /api/media/engine/status      detected + installed + running, with the gate URL
 *   POST /api/media/engine/draft       edit the path / mode field (no effect until Connect)
 *   POST /api/media/engine/connect     commit the draft, then start what was committed
 *   POST /api/media/engine/stop        stop an engine by id
 *   POST /api/media/engine/diagnose    repair advice for a path
 *
 * The `url` in `status` is the port LC4 advertises, and the only port that
 * answers — 403 without LC4's token. The engine's own port is reported too, so a
 * reader can see the gate is not the same listener as the engine.
 */

export interface MediaEngineRouteDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
  /** Injected so a caller (or a test) can say what cards exist. */
  probeGpus?: () => Promise<GpuCard[]>;
  spawnImpl?: typeof import("node:child_process").spawn;
  fetchImpl?: typeof fetch;
  searchRoots?: string[];
  startTimeoutMs?: number;
}

class EngineHost {
  deps: MediaEngineRouteDeps;
  registry = new MediaEngineRegistry(defaultDraft());
  started = new Map<string, StartedEngine>();

  constructor(deps: MediaEngineRouteDeps) {
    this.deps = deps;
  }

  async gpus(): Promise<GpuCard[]> {
    return (this.deps.probeGpus ?? probeNvidia)().catch(() => [] as GpuCard[]);
  }

  async status() {
    const detected = detectEngines(this.deps.searchRoots ?? defaultSearchRoots());
    const gpus = await this.gpus();
    const draft = this.registry.draftConfig();
    const committed = this.registry.committedConfig();
    const plan = planGpu(draft.gpuMode, gpus);
    return {
      ok: true,
      draft,
      committed,
      // Reported next to the committed config precisely so the difference is
      // visible before Connect is pressed.
      pendingChanges: JSON.stringify(draft) !== JSON.stringify(committed),
      gpus,
      plan,
      detected,
      installed: this.registry.records(),
      running: [...this.started.values()]
        .filter((s) => s.record.status === "running")
        .map((s) => ({
          id: s.record.id,
          url: s.record.url,
          port: s.record.port,
          gatePort: s.record.gatePort,
          pid: s.record.pid,
          token: s.record.token,
          source: s.record.source,
        })),
      fallbackReason: plan.reason ?? null,
    };
  }

  async connect(body: {
    path?: string;
    python?: string;
    gpuMode?: GpuMode;
    modelsDir?: string;
    port?: number;
    separate?: boolean;
  }) {
    // Everything the body carries goes to the draft, then the draft is committed:
    // this is the Connect button, and it is the only path to a launch.
    this.registry.editDraft({
      path: body.path,
      python: body.python,
      gpuMode: body.gpuMode,
      modelsDir: body.modelsDir,
      port: body.port,
    });
    const committed = this.registry.commit();
    const gpus = await this.gpus();
    const plan = planGpu(committed.gpuMode, gpus);

    // A separate install gets its own record and ports, so a detected engine is
    // never reconfigured by installing another one next to it.
    const base: EngineRecord =
      body.separate === false
        ? {
            id: "default",
            kind: "comfyui",
            path: committed.path,
            python: committed.python,
            port: committed.port,
            gatePort: committed.gatePort,
            modelsDir: committed.modelsDir,
            source: "detected",
            status: "stopped",
          }
        : this.registry.addInstall(committed);

    const launches = planLaunch({
      path: base.path,
      python: base.python,
      port: base.port,
      plan,
      modelsDir: base.modelsDir,
    });
    const records: EngineRecord[] = launches.map((launch, i) => {
      const port = Number(launch.argv[launch.argv.indexOf("--port") + 1]);
      return {
        ...base,
        id: launches.length > 1 ? `${base.id}-card${i}` : base.id,
        port,
        gatePort: port + 1,
        status: "stopped",
      };
    });

    const started = await startEngineRecords(launches, records, {
      spawnImpl: this.deps.spawnImpl,
      fetchImpl: this.deps.fetchImpl,
      timeoutMs: this.deps.startTimeoutMs,
    });
    for (const s of started) this.started.set(s.record.id, s);

    return {
      ok: started.every((s) => s.record.status === "running"),
      committed,
      plan,
      engines: started.map((s) => ({
        id: s.record.id,
        status: s.record.status,
        url: s.record.url ?? null,
        port: s.record.port,
        gatePort: s.record.gatePort,
        pid: s.record.pid ?? null,
        token: s.record.token ?? null,
        reason: s.record.reason ?? null,
      })),
    };
  }

  stop(id: string): boolean {
    const hit = this.started.get(id);
    if (!hit) return false;
    for (const p of hit.processes) {
      try {
        p.kill("SIGTERM");
      } catch {}
    }
    for (const g of hit.gates) g.close();
    this.started.delete(id);
    return true;
  }
}

/**
 * One host per process. The route deps object is rebuilt per request, so keying
 * state off it would give every request a fresh registry — and a connect would be
 * forgotten by the very next status call.
 */
let sharedHost: EngineHost | null = null;

function hostFor(deps: MediaEngineRouteDeps): EngineHost {
  if (!sharedHost) sharedHost = new EngineHost(deps);
  return sharedHost;
}

export async function handleMediaEngineRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: MediaEngineRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/media/engine/")) return false;
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "media engines are managed from this machine only" });
    return true;
  }
  const host = hostFor(deps);

  if (url.pathname === "/api/media/engine/status" && req.method === "GET") {
    deps.sendJson(res, 200, await host.status());
    return true;
  }

  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  if (url.pathname === "/api/media/engine/draft") {
    const body = await deps
      .readJsonBody<{ path?: string; python?: string; gpuMode?: GpuMode; modelsDir?: string; port?: number }>(req)
      .catch(() => ({}));
    const draft = host.registry.editDraft(body);
    // Only the draft changed; the committed config — and anything running — did not.
    deps.sendJson(res, 200, {
      ok: true,
      draft,
      committed: host.registry.committedConfig(),
      pendingChanges: JSON.stringify(draft) !== JSON.stringify(host.registry.committedConfig()),
    });
    return true;
  }

  if (url.pathname === "/api/media/engine/connect") {
    const body = await deps
      .readJsonBody<{
        path?: string;
        python?: string;
        gpuMode?: GpuMode;
        modelsDir?: string;
        port?: number;
        separate?: boolean;
      }>(req)
      .catch(() => ({}));
    const result = await host.connect(body);
    deps.sendJson(res, result.ok ? 200 : 500, result);
    return true;
  }

  if (url.pathname === "/api/media/engine/stop") {
    const body = await deps.readJsonBody<{ id?: string }>(req).catch(() => ({}));
    const stopped = host.stop(String(body.id ?? ""));
    deps.sendJson(res, stopped ? 200 : 404, stopped ? { ok: true } : { ok: false, error: "no running engine with that id" });
    return true;
  }

  if (url.pathname === "/api/media/engine/diagnose") {
    const body = await deps.readJsonBody<{ id?: string; path?: string; python?: string }>(req).catch(() => ({}));
    const committed = host.registry.committedConfig();
    const record: EngineRecord = {
      id: String(body.id ?? "default"),
      kind: "comfyui",
      path: String(body.path ?? committed.path),
      python: String(body.python ?? committed.python),
      port: committed.port,
      gatePort: committed.gatePort,
      source: "detected",
      status: "stopped",
    };
    const gpus = await host.gpus();
    let pythonOnPath = false;
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync(process.platform === "win32" ? "where" : "which", [record.python], { stdio: "ignore" });
      pythonOnPath = true;
    } catch {}
    const problems = diagnoseEngine(record, pythonOnPath);
    deps.sendJson(res, 200, {
      ok: true,
      engine: record.path,
      problems,
      healthy: problems.length === 0,
      plan: planGpu(committed.gpuMode, gpus),
    });
    return true;
  }

  return false;
}
