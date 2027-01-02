import { createServer, type Server } from "node:http";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * FR-F17 · Local media engines.
 *
 * The spec asks for: install, attach to an engine that is already running, repair
 * a broken one, install a separate engine next to a detected one, GPU selection
 * per engine, a split across two NVIDIA cards, CPU fallback with a stated reason,
 * and "ComfyUI started by LC4 answers only to LC4".
 *
 * Three of those are decisions, and are modelled as decisions here:
 *
 *   - **separate install next to a detected one.** Detection reads the disk and
 *     claims nothing it cannot see. A separate install is its own record with its
 *     own path, ports and gate, so the detected engine is never reconfigured.
 *   - **the path field applies only on Connect.** Draft and committed config are
 *     two objects. Typing a path edits the draft; `commit()` is what Connect does,
 *     and only a committed config is ever launched.
 *   - **CPU fallback with a stated reason.** `planGpu` returns `cpu` *and* the
 *     sentence saying why, because a silent CPU fallback is the failure the spec
 *     is named against.
 *
 * The rest is real: `planLaunch` produces the argv ComfyUI actually accepts, a
 * start really spawns a process and waits for `/system_stats`, and the token gate
 * is a real listener in front of the engine's private port — so a curl to the port
 * LC4 advertises, without LC4's token, is refused rather than answered.
 */

export type GpuMode = "auto" | "cuda" | "cuda-split" | "cpu";

export interface GpuCard {
  index: number;
  name: string;
  memoryMiB: number;
}

export interface GpuPlan {
  mode: "cuda" | "cuda-split" | "cpu";
  devices: GpuCard[];
  /** Present whenever the plan is not simply what was asked for, and says why. */
  reason?: string;
}

export interface EngineRecord {
  id: string;
  kind: "comfyui";
  /** Directory holding `main.py`. */
  path: string;
  python: string;
  /** Port the engine process itself listens on — loopback, never advertised. */
  port: number;
  /** Port LC4 advertises; the only one that is token-gated. */
  gatePort: number;
  modelsDir?: string;
  source: "detected" | "installed";
  status: "stopped" | "running" | "failed";
  pid?: number;
  url?: string;
  token?: string;
  reason?: string;
}

export interface EngineDraft {
  kind: "comfyui";
  path: string;
  python: string;
  port: number;
  gatePort: number;
  modelsDir?: string;
  gpuMode: GpuMode;
}

const isWindows = process.platform === "win32";

/** Parse `nvidia-smi --query-gpu=index,name,memory.total --format=csv,noheader`. */
export function parseNvidiaSmi(output: string): GpuCard[] {
  const cards: GpuCard[] = [];
  for (const line of output.split(/\r?\n/)) {
    const row = line.trim();
    if (!row) continue;
    const parts = row.split(",").map((p) => p.trim());
    if (parts.length < 3) continue;
    const index = Number(parts[0]);
    if (!Number.isInteger(index)) continue;
    const memory = Number(parts[2].replace(/[^\d]/g, ""));
    cards.push({ index, name: parts[1], memoryMiB: Number.isFinite(memory) ? memory : 0 });
  }
  return cards;
}

/**
 * Choose a device plan. `auto` takes one card. `cuda-split` needs two and says so
 * when there is one. Nothing found is `cpu` with the reason spelled out, and an
 * explicit `cpu` says that it was chosen rather than fallen back to.
 */
export function planGpu(mode: GpuMode, cards: GpuCard[]): GpuPlan {
  const usable = cards.filter((c) => c.memoryMiB > 0 || c.name.length > 0);
  if (mode === "cpu") {
    return { mode: "cpu", devices: [], reason: "CPU mode was chosen explicitly" };
  }
  if (!usable.length) {
    return {
      mode: "cpu",
      devices: [],
      reason: "no CUDA device reported by nvidia-smi, so the engine runs on CPU (slower, still works)",
    };
  }
  if (mode === "cuda-split") {
    if (usable.length < 2) {
      return {
        mode: "cuda",
        devices: [usable[0]],
        reason: `split needs two cards and nvidia-smi reports ${usable.length}, so this engine runs on card ${usable[0].index} alone`,
      };
    }
    return { mode: "cuda-split", devices: [usable[0], usable[1]] };
  }
  return { mode: "cuda", devices: [usable[0]] };
}

export interface LaunchPlan {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * The argv ComfyUI itself accepts. Split returns one launch per card, each pinned
 * with `--cuda-device` on its own port — that is what actually divides the work.
 */
export function planLaunch(options: {
  path: string;
  python: string;
  port: number;
  plan: GpuPlan;
  devices?: GpuCard[];
  modelsDir?: string;
  host?: string;
}): LaunchPlan[] {
  const devices = options.devices ?? options.plan.devices;
  const host = options.host ?? "127.0.0.1";
  const extra = options.modelsDir ? ["--extra-model-paths-config", options.modelsDir] : [];
  const env = { PYTHONUNBUFFERED: "1" };

  if (options.plan.mode === "cpu") {
    return [{ argv: [options.python, "main.py", "--port", String(options.port), "--listen", host, "--cpu", ...extra], cwd: options.path, env }];
  }
  if (options.plan.mode === "cuda-split" && devices.length > 1) {
    return devices.map((device, i) => ({
      argv: [
        options.python,
        "main.py",
        "--port",
        String(options.port + i),
        "--listen",
        host,
        "--cuda-device",
        String(device.index),
        ...extra,
      ],
      cwd: options.path,
      env: { ...env, CUDA_VISIBLE_DEVICES: String(device.index) },
    }));
  }
  const device = devices[0];
  return [
    {
      argv: [
        options.python,
        "main.py",
        "--port",
        String(options.port),
        "--listen",
        host,
        ...(device ? ["--cuda-device", String(device.index)] : []),
        ...extra,
      ],
      cwd: options.path,
      env: { ...env, ...(device ? { CUDA_VISIBLE_DEVICES: String(device.index) } : {}) },
    },
  ];
}

/** Roots to look under for a ComfyUI checkout. */
export function defaultSearchRoots(): string[] {
  const home = homedir();
  return [
    path.join(home, ".lightcode4", "ComfyUI"),
    path.join(home, "ComfyUI"),
    path.join(home, "comfy", "ComfyUI"),
    path.join(home, "Documents", "ComfyUI"),
    "/opt/ComfyUI",
    "/usr/local/ComfyUI",
  ];
}

/**
 * A detected engine is one whose `main.py` is on disk. Detection is read-only:
 * nothing here starts or configures anything, which is what makes it safe to
 * install a separate engine next to a detected one.
 */
export function detectEngines(roots: string[], basePort = 8188): EngineRecord[] {
  const found: EngineRecord[] = [];
  roots.forEach((root, i) => {
    if (!existsSync(path.join(root, "main.py"))) return;
    found.push({
      id: `detected-${i}`,
      kind: "comfyui",
      path: root,
      python: isWindows ? "python" : "python3",
      port: basePort + i * 2,
      gatePort: basePort + 1 + i * 2,
      source: "detected",
      status: "stopped",
    });
  });
  return found;
}

export function defaultDraft(gpuMode: GpuMode = "auto"): EngineDraft {
  return {
    kind: "comfyui",
    path: path.join(homedir(), ".lightcode4", "ComfyUI"),
    python: isWindows ? "python" : "python3",
    port: 8190,
    gatePort: 8191,
    gpuMode,
  };
}

/** Draft vs committed. Only Connect (`commit`) makes an edit launchable. */
export class MediaEngineRegistry {
  #draft: EngineDraft;
  #committed: EngineDraft;
  readonly engines = new Map<string, EngineRecord>();
  #nextPort: number;

  constructor(draft: EngineDraft = defaultDraft(), nextPort = 8200) {
    this.#draft = { ...draft };
    this.#committed = { ...draft };
    this.#nextPort = nextPort;
  }

  draftConfig(): EngineDraft {
    return { ...this.#draft };
  }

  committedConfig(): EngineDraft {
    return { ...this.#committed };
  }

  /** Edit the draft only. Nothing running is affected, and nothing is committed. */
  editDraft(patch: Partial<EngineDraft>): EngineDraft {
    if (patch.path !== undefined) this.#draft.path = String(patch.path);
    if (patch.python !== undefined) this.#draft.python = String(patch.python);
    if (patch.modelsDir !== undefined) this.#draft.modelsDir = String(patch.modelsDir);
    if (patch.gpuMode !== undefined && ["auto", "cuda", "cuda-split", "cpu"].includes(patch.gpuMode)) {
      this.#draft.gpuMode = patch.gpuMode;
    }
    if (Number.isInteger(patch.port) && Number(patch.port) > 0) {
      this.#draft.port = Number(patch.port);
      this.#draft.gatePort = Number(patch.port) + 1;
    }
    return this.draftConfig();
  }

  /** Connect: the draft becomes the committed config. */
  commit(): EngineDraft {
    this.#committed = { ...this.#draft };
    return this.committedConfig();
  }

  /** A separate install, with ports that do not collide with anything already here. */
  addInstall(overrides: Partial<EngineDraft> = {}): EngineRecord {
    const config = { ...this.#committed, ...overrides };
    const taken = new Set([...this.engines.values()].flatMap((e) => [e.port, e.gatePort]));
    let port = Number(config.port);
    while (taken.has(port) || taken.has(port + 1)) {
      port = this.#nextPort;
      this.#nextPort += 2;
    }
    const record: EngineRecord = {
      id: `install-${this.engines.size + 1}`,
      kind: "comfyui",
      path: config.path,
      python: config.python,
      port,
      gatePort: port + 1,
      modelsDir: config.modelsDir,
      source: "installed",
      status: "stopped",
    };
    this.engines.set(record.id, record);
    return { ...record };
  }

  records(): EngineRecord[] {
    return [...this.engines.values()];
  }
}

/** Ask `nvidia-smi` what cards exist. Empty output is an answer, not an error. */
export function probeNvidia(runner?: (cmd: string, args: string[]) => Promise<string>): Promise<GpuCard[]> {
  const run =
    runner ??
    ((cmd: string, args: string[]) =>
      new Promise<string>((resolve) => {
        execFile(cmd, args, { timeout: 4000 }, (err, stdout) => resolve(err ? "" : String(stdout)));
      }));
  return run("nvidia-smi", ["--query-gpu=index,name,memory.total", "--format=csv,noheader"]).then(parseNvidiaSmi);
}

export function newToken(): string {
  return randomBytes(16).toString("hex");
}

/**
 * The gate. This is the port LC4 advertises, and the only port a caller can reach
 * without a token. A request without LC4's token is refused here rather than
 * forwarded, which is the whole of "started by LC4 answers only to LC4".
 */
export function createEngineGate(options: {
  token: string;
  upstreamPort: number;
  upstreamHost?: string;
}): Server {
  const upstreamHost = options.upstreamHost ?? "127.0.0.1";
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const header = String(req.headers["x-lightcode4-token"] ?? "");
    const query = url.searchParams.get("token") ?? "";
    if (header !== options.token && query !== options.token) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "this engine was started by LightCode4 and answers only to LightCode4",
          hint: "send x-lightcode4-token with the token from /api/media/engine/status",
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const headers: Record<string, string> = {
        "content-type": String(req.headers["content-type"] ?? "application/json"),
        "x-lightcode4-token": options.token,
      };
      const target = `http://${upstreamHost}:${options.upstreamPort}${url.pathname}${url.search}`;
      fetch(target, {
        method: req.method ?? "GET",
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      })
        .then(async (r) => {
          const text = await r.text();
          res.writeHead(r.status, { "Content-Type": r.headers.get("content-type") ?? "application/json" });
          res.end(text);
        })
        .catch((err) => {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `engine did not answer on ${upstreamHost}:${options.upstreamPort}: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
        });
    });
  });
}

export interface StartedEngine {
  record: EngineRecord;
  processes: ChildProcess[];
  gates: Server[];
}

async function waitFor(probe: () => Promise<boolean>, timeoutMs: number, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await probe().catch(() => false)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Start committed engines. Each launch is spawned for real, and the gate is only
 * opened once the engine answers on its private port — a gate in front of a dead
 * engine would be worse than no engine at all.
 */
export async function startEngineRecords(
  launches: LaunchPlan[],
  records: EngineRecord[],
  options: {
    timeoutMs?: number;
    spawnImpl?: typeof spawn;
    fetchImpl?: typeof fetch;
    env?: Record<string, string>;
  } = {},
): Promise<StartedEngine[]> {
  const spawnImpl = options.spawnImpl ?? spawn;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeout = options.timeoutMs ?? 20_000;
  const started: StartedEngine[] = [];

  for (let i = 0; i < launches.length; i += 1) {
    const launch = launches[i];
    const record: EngineRecord = { ...records[i] };
    const token = newToken();
    let proc: ChildProcess;
    try {
      proc = spawnImpl(launch.argv[0], launch.argv.slice(1), {
        cwd: launch.cwd,
        env: { ...process.env, ...(options.env ?? {}), ...launch.env, LC4_ENGINE_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      record.status = "failed";
      record.reason = `cannot start ${launch.argv[0]}: ${err instanceof Error ? err.message : String(err)}`;
      started.push({ record, processes: [], gates: [] });
      continue;
    }
    let log = "";
    const collect = (b: Buffer) => {
      log = (log + b.toString("utf8")).slice(-4000);
    };
    proc.stdout?.on("data", collect);
    proc.stderr?.on("data", collect);
    let exitCode: number | null = null;
    proc.on("exit", (code) => {
      exitCode = code ?? 0;
    });
    proc.on("error", (err) => {
      log = `${log}\ncannot start ${launch.argv[0]}: ${err.message}`.slice(-4000);
      exitCode = exitCode ?? -1;
    });
    record.pid = proc.pid;
    record.token = token;

    const ready = await waitFor(async () => {
      if (exitCode !== null) return false;
      const r = await fetchImpl(`http://127.0.0.1:${record.port}/system_stats`);
      return r.ok;
    }, Math.min(timeout, 8000));

    if (!ready) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      record.status = "failed";
      record.reason =
        exitCode !== null
          ? `the engine exited with code ${exitCode} before it answered: ${log.slice(-300).trim() || "no output"}`
          : `the engine did not answer on 127.0.0.1:${record.port} within ${Math.min(timeout, 8000) / 1000} s: ${log.slice(-300).trim() || "no output"}`;
      started.push({ record, processes: [proc], gates: [] });
      continue;
    }

    const gate = createEngineGate({ token, upstreamPort: record.port });
    await new Promise<void>((resolve) => gate.listen(record.gatePort, "127.0.0.1", resolve));
    record.status = "running";
    record.url = `http://127.0.0.1:${record.gatePort}`;
    started.push({ record, processes: [proc], gates: [gate] });
  }
  return started;
}

/** Repair advice: what is wrong with an engine, in the order to fix it. */
export function diagnoseEngine(
  record: EngineRecord,
  pythonOnPath: boolean,
): Array<{ code: string; detail: string; fix: string }> {
  const problems: Array<{ code: string; detail: string; fix: string }> = [];
  if (!existsSync(record.path)) {
    problems.push({
      code: "path-missing",
      detail: `${record.path} does not exist`,
      fix: "set the path to your ComfyUI checkout and press Connect",
    });
  } else if (!existsSync(path.join(record.path, "main.py"))) {
    problems.push({
      code: "not-comfyui",
      detail: `${record.path} has no main.py, so it is not a ComfyUI checkout`,
      fix: "pick the directory that contains main.py, or install a fresh checkout",
    });
  }
  if (!pythonOnPath) {
    problems.push({
      code: "python-missing",
      detail: `no \`${record.python}\` on PATH`,
      fix: "install Python 3.10+ or point the engine config at a venv interpreter",
    });
  }
  return problems;
}
