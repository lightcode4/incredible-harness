import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const STRATA_OFFICIAL_REPO = "https://github.com/Niko1221/Strata";
export const STRATA_INSTALL_SH = "https://github.com/Niko1221/Strata/releases/latest/download/install.sh";
export const STRATA_INSTALL_PS1 = "https://github.com/Niko1221/Strata/releases/latest/download/install.ps1";

export interface BundledStrataManifest {
  version?: string;
  platform?: string;
  controlBinary?: string;
  enginesBundled?: string[];
  repo?: string;
  license?: string;
}

export interface StrataRuntimeStatus {
  installed: boolean;
  source: "bundled" | "user" | "none";
  binaryPath: string | null;
  bundledDir: string | null;
  bundledEngines: string[];
  version: string | null;
  running: boolean;
  baseUrl: string;
  models: string[];
  officialRepo: string;
}

export interface StrataLogEntry {
  ts: number;
  stream: "stdout" | "stderr" | "system";
  line: string;
}

export interface StrataProgressState {
  phase: "idle" | "starting" | "downloading" | "loading" | "ready" | "error";
  percent: number | null;
  speedText: string | null;
  detail: string;
  updatedAt: number;
}

type StrataLogEvent = {
  type: "log" | "progress";
  entry?: StrataLogEntry;
  progress: StrataProgressState;
};

let managedStrataProc: ChildProcess | null = null;
let managedStrataBaseUrl: string | null = null;
const MAX_STRATA_LOGS = 250;
const strataLogRing: StrataLogEntry[] = [];
let strataProgress: StrataProgressState = {
  phase: "idle",
  percent: null,
  speedText: null,
  detail: "Idle",
  updatedAt: Date.now(),
};
const strataLogSubs = new Set<(ev: StrataLogEvent) => void>();

/**
 * Pure line parser for Strata CLI stdout/stderr: strips ANSI escapes, extracts
 * download percentage / transfer speed, and infers startup lifecycle phase.
 */
export function parseStrataLogLine(rawLine: string): {
  cleanLine: string;
  phase?: StrataProgressState["phase"];
  percent?: number;
  speedText?: string;
} {
  const cleanLine = String(rawLine || "")
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\r/g, "")
    .trim();
  if (!cleanLine) return { cleanLine: "" };

  const pctMatch = cleanLine.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  const percent = pctMatch ? Math.max(0, Math.min(100, Math.round(Number(pctMatch[1])))) : undefined;

  const spdMatch = cleanLine.match(/(\d+(?:\.\d+)?\s*(?:[KMG]i?B\/s|MB\/s|GB\/s|KB\/s|tok\/s))/i);
  const speedText = spdMatch ? spdMatch[1]!.replace(/\s+/g, " ").trim() : undefined;

  const low = cleanLine.toLowerCase();
  let phase: StrataProgressState["phase"] | undefined;
  if (/\b(error|fatal|panic|failed|enoent|econnrefused)\b/.test(low) && !low.includes("0 errors")) {
    phase = "error";
  } else if (/\b(listening|serving|ready on|server started|http:\/\/127\.0\.0\.1:)\b/.test(low)) {
    phase = "ready";
  } else if (/\b(download|downloading|fetching|pulling|sha256|verifying)\b/.test(low) || (percent !== undefined && speedText && /b\/s/i.test(speedText))) {
    phase = "downloading";
  } else if (/\b(loading|warming|metal|cuda|vulkan|engine|expert|offload|mmap|kv cache)\b/.test(low)) {
    phase = "loading";
  }
  return { cleanLine, phase, percent, speedText };
}

function pushStrataLog(stream: StrataLogEntry["stream"], rawLine: string): void {
  const parsed = parseStrataLogLine(rawLine);
  if (!parsed.cleanLine) return;
  const entry: StrataLogEntry = { ts: Date.now(), stream, line: parsed.cleanLine };
  strataLogRing.push(entry);
  if (strataLogRing.length > MAX_STRATA_LOGS) {
    strataLogRing.splice(0, strataLogRing.length - MAX_STRATA_LOGS);
  }
  strataProgress = {
    phase: parsed.phase ?? strataProgress.phase,
    percent: parsed.percent !== undefined ? parsed.percent : (parsed.phase === "ready" ? 100 : strataProgress.percent),
    speedText: parsed.speedText ?? strataProgress.speedText,
    detail: parsed.cleanLine.slice(0, 160),
    updatedAt: entry.ts,
  };
  const ev: StrataLogEvent = { type: "log", entry, progress: { ...strataProgress } };
  for (const sub of strataLogSubs) {
    try { sub(ev); } catch {}
  }
}

export function getStrataLogs(): { logs: StrataLogEntry[]; progress: StrataProgressState } {
  return { logs: [...strataLogRing], progress: { ...strataProgress } };
}

export function subscribeStrataLogs(cb: (ev: StrataLogEvent) => void): () => void {
  strataLogSubs.add(cb);
  return () => { strataLogSubs.delete(cb); };
}

/**
 * Resolves the pre-bundled Strata directory inside LightCode4's packaged app resources
 * (`engine-resources/strata`), if present.
 */
export function getBundledStrataDir(): string | null {
  const candidates: string[] = [];
  if (process.env.LIGHTCODE_RESOURCES_DIR) {
    candidates.push(path.join(path.resolve(process.env.LIGHTCODE_RESOURCES_DIR), "strata"));
  }
  const execDir = path.dirname(process.execPath);
  candidates.push(
    path.resolve(execDir, "..", "engine-resources", "strata"),
    path.resolve(execDir, "..", "Resources", "engine-resources", "strata"),
    path.resolve(execDir, "resources", "strata"),
    path.resolve(process.cwd(), "desktop", "engine-resources", "strata"),
  );
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "manifest.json")) || existsSync(path.join(dir, "control"))) {
      return dir;
    }
  }
  return null;
}

export function readBundledStrataManifest(bundledDir: string): BundledStrataManifest | null {
  const mPath = path.join(bundledDir, "manifest.json");
  if (!existsSync(mPath)) return null;
  try {
    return JSON.parse(readFileSync(mPath, "utf8")) as BundledStrataManifest;
  } catch {
    return null;
  }
}

export async function resolveStrataBinary(): Promise<{
  binaryPath: string | null;
  source: "bundled" | "user" | "none";
  bundledDir: string | null;
  manifest: BundledStrataManifest | null;
}> {
  const exe = process.platform === "win32" ? "strata.exe" : "strata";

  // 1. Prefer pre-bundled Strata shipped directly inside LightCode4's app resources
  const bundledDir = getBundledStrataDir();
  if (bundledDir) {
    const manifest = readBundledStrataManifest(bundledDir);
    const bundledCandidates = [
      manifest?.controlBinary ? path.join(bundledDir, manifest.controlBinary) : "",
      path.join(bundledDir, "control", "bin", exe),
      path.join(bundledDir, "control", exe),
      ...(process.platform === "win32"
        ? [path.join(bundledDir, "control", "bin", "strata.cmd"), path.join(bundledDir, "control", "strata.cmd")]
        : []),
    ].filter(Boolean);
    for (const c of bundledCandidates) {
      if (existsSync(c)) {
        return { binaryPath: c, source: "bundled", bundledDir, manifest };
      }
    }
  }

  // 2. Fall back to user-installed Strata CLI
  const home = os.homedir();
  const userCandidates = [
    path.join(home, ".strata", "bin", exe),
    path.join(home, ".local", "bin", exe),
    path.join(home, ".lightcode4", "bin", exe),
    ...(process.platform === "win32"
      ? [path.join(process.env.LOCALAPPDATA || "", "Strata", exe)]
      : ["/opt/homebrew/bin/strata", "/usr/local/bin/strata", "/usr/bin/strata"]),
  ];
  for (const c of userCandidates) {
    if (c && existsSync(c)) {
      return { binaryPath: c, source: "user", bundledDir: null, manifest: null };
    }
  }
  try {
    const locator = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileAsync(locator, [exe], { timeout: 2500 });
    const found = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (found && existsSync(found)) {
      return { binaryPath: found, source: "user", bundledDir: null, manifest: null };
    }
  } catch {}

  return { binaryPath: null, source: "none", bundledDir: null, manifest: null };
}

export async function findStrataBinary(): Promise<string | null> {
  return (await resolveStrataBinary()).binaryPath;
}

export async function probeStrataServer(candidateUrls?: string[]): Promise<{
  running: boolean;
  baseUrl: string;
  models: string[];
}> {
  const envUrl = process.env.STRATA_BASE_URL?.replace(/\/+$/, "").replace(/\/v1$/, "");
  const urls = Array.from(
    new Set(
      [
        ...(candidateUrls ?? []),
        managedStrataBaseUrl,
        envUrl,
        "http://127.0.0.1:18500",
        "http://127.0.0.1:1337",
      ].filter((u): u is string => Boolean(u)),
    ),
  );
  for (const base of urls) {
    try {
      const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(900) });
      if (!res.ok) continue;
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = (body.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
      return { running: true, baseUrl: base, models };
    } catch {}
  }
  return {
    running: false,
    baseUrl: envUrl || "http://127.0.0.1:18500",
    models: [],
  };
}

export async function getStrataRuntimeStatus(): Promise<StrataRuntimeStatus> {
  const [resolved, probe] = await Promise.all([resolveStrataBinary(), probeStrataServer()]);
  let version: string | null = resolved.manifest?.version ? `v${resolved.manifest.version}` : null;
  if (resolved.binaryPath && !version) {
    try {
      const { stdout, stderr } = await execFileAsync(resolved.binaryPath, ["--version"], { timeout: 3000 });
      version = (stdout || stderr).trim().split(/\r?\n/)[0]?.slice(0, 64) || null;
    } catch {}
  }
  return {
    installed: Boolean(resolved.binaryPath),
    source: resolved.source,
    binaryPath: resolved.binaryPath,
    bundledDir: resolved.bundledDir,
    bundledEngines: Array.isArray(resolved.manifest?.enginesBundled) ? resolved.manifest.enginesBundled : [],
    version,
    running: probe.running,
    baseUrl: probe.baseUrl,
    models: probe.models,
    officialRepo: STRATA_OFFICIAL_REPO,
  };
}

/**
 * Installs the official Strata CLI directly from `github.com/Niko1221/Strata` latest release.
 * Never downloads from unofficial mirror domains.
 */
export async function installStrataOfficial(
  onProgress?: (msg: string) => void,
): Promise<StrataRuntimeStatus> {
  const emit = onProgress ?? (() => {});
  emit("Downloading official Strata installer from github.com/Niko1221/Strata...");
  if (process.platform === "win32") {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm -TimeoutSec 120 '${STRATA_INSTALL_PS1}' | iex`],
      { timeout: 180_000 },
    );
  } else {
    await execFileAsync(
      "sh",
      ["-c", `curl -fsSL --connect-timeout 15 --max-time 120 '${STRATA_INSTALL_SH}' | sh`],
      { timeout: 180_000 },
    );
  }
  emit("Verifying installed Strata CLI...");
  return getStrataRuntimeStatus();
}

export function resolveBundledEngineBinary(bundledDir: string | null): string | null {
  if (!bundledDir) return null;
  const enginesDir = path.join(bundledDir, "engines");
  if (!existsSync(enginesDir)) return null;
  const exe = process.platform === "win32" ? "strata.exe" : "strata";
  const preferredOrder =
    process.platform === "darwin"
      ? ["metal", "glimmer-metal", "cpu"]
      : ["cuda", "vulkan", "rocm", "cpu"];
  for (const name of preferredOrder) {
    const candidate = path.join(enginesDir, name, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface StrataLaunchOptions {
  family?: string;
  model?: string;
  modelPath?: string;
  port?: number;
  context?: string;
  enginePath?: string | null;
  planOnly?: boolean;
  restart?: boolean;
}

/**
 * Pure CLI argument builder verified against official Strata 0.2.38 (build 0.1.90).
 * Supports both curated family/model launches and direct local `--model-path` GGUF runs,
 * wires `--engine-path` to pre-bundled Metal/CUDA/Vulkan engines, and passes `--restart`
 * so switching models under `--no-tui` never refuses on a busy port.
 */
export function buildStrataLaunchArgs(opts: StrataLaunchOptions): string[] {
  const port = opts.port ?? 18500;
  const context = opts.context?.trim() || "32k";
  const args = ["launch"];
  if (opts.planOnly) {
    args.push("--plan", "--output", "json");
  }
  if (opts.modelPath?.trim()) {
    args.push("--model-path", opts.modelPath.trim());
  } else {
    const family = opts.family?.trim() || "qwen";
    const model = opts.model?.trim() || "q2_0";
    args.push("--family", family, "--model", model);
    // In Strata v0.1.90, --engine-path is restricted to hy4-flash; other families auto-discover bundled Metal/CUDA engines.
    if (family === "hy4-flash" && opts.enginePath?.trim()) {
      args.push("--engine-path", opts.enginePath.trim());
    }
  }
  args.push("--context", context, "--access", "local", "--port", String(port));
  if (!opts.planOnly) {
    if (opts.restart !== false) args.push("--restart");
    args.push("--yes", "--no-tui");
  }
  return args;
}

export async function planStrataLaunch(opts?: Omit<StrataLaunchOptions, "planOnly">): Promise<{
  ok: boolean;
  plan?: Record<string, unknown>;
  error?: string;
}> {
  const resolved = await resolveStrataBinary();
  if (!resolved.binaryPath) {
    return { ok: false, error: "Strata binary is not bundled or installed." };
  }
  const enginePath = opts?.enginePath ?? resolveBundledEngineBinary(resolved.bundledDir);
  const args = buildStrataLaunchArgs({ ...opts, enginePath, planOnly: true });
  try {
    const { stdout, stderr } = await execFileAsync(resolved.binaryPath, args, { timeout: 10_000 });
    const text = (stdout || stderr || "").trim();
    const parsed = JSON.parse(text) as { ok?: boolean; plan?: Record<string, unknown>; error?: string };
    return { ok: Boolean(parsed.ok), plan: parsed.plan, error: parsed.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function startStrataServer(opts?: {
  family?: string;
  model?: string;
  modelPath?: string;
  port?: number;
  context?: string;
}): Promise<{ ok: boolean; baseUrl: string; message: string }> {
  const resolved = await resolveStrataBinary();
  let bin = resolved.binaryPath;
  if (!bin) {
    return {
      ok: false,
      baseUrl: "http://127.0.0.1:18500",
      message: "Strata binary is not bundled or installed on this architecture. Click Install Official Strata first.",
    };
  }
  const port = opts?.port ?? 18500;
  const family = opts?.family?.trim() || "qwen";
  const model = opts?.model?.trim() || "q2_0";
  const context = opts?.context?.trim() || "32k";
  const baseUrl = `http://127.0.0.1:${port}`;
  const enginePath = resolveBundledEngineBinary(resolved.bundledDir);

  if (managedStrataProc && !managedStrataProc.killed) {
    try {
      managedStrataProc.kill("SIGTERM");
    } catch {}
    managedStrataProc = null;
  }

  const args = buildStrataLaunchArgs({
    family,
    model,
    modelPath: opts?.modelPath,
    port,
    context,
    enginePath,
    restart: true,
  });
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (resolved.bundledDir && existsSync(path.join(resolved.bundledDir, "engines"))) {
    env.STRATA_BUNDLED_ENGINES_DIR = path.join(resolved.bundledDir, "engines");
  }
  strataProgress = {
    phase: "starting",
    percent: null,
    speedText: null,
    detail: `Launching ${resolved.source === "bundled" ? "pre-bundled " : ""}Strata (${family}/${model} on port ${port})…`,
    updatedAt: Date.now(),
  };
  pushStrataLog("system", `Launching Strata: ${path.basename(bin)} ${args.join(" ")}`);

  const proc = spawn(bin, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  managedStrataProc = proc;
  managedStrataBaseUrl = baseUrl;

  const wirePipe = (streamName: "stdout" | "stderr", readable: NodeJS.ReadableStream | null) => {
    if (!readable) return;
    let carry = "";
    readable.on("data", (chunk: Buffer | string) => {
      const text = carry + String(chunk);
      const parts = text.split(/\r\n|\n|\r/);
      carry = parts.pop() ?? "";
      for (const p of parts) {
        if (p.trim()) pushStrataLog(streamName, p);
      }
    });
    readable.on("end", () => {
      if (carry.trim()) pushStrataLog(streamName, carry);
    });
  };
  wirePipe("stdout", proc.stdout);
  wirePipe("stderr", proc.stderr);
  proc.on("error", (err) => {
    pushStrataLog("stderr", `Error spawning Strata: ${err.message}`);
  });
  proc.on("close", (code, sig) => {
    if (managedStrataProc === proc) managedStrataProc = null;
    pushStrataLog("system", `Strata process exited (${code !== null ? `code ${code}` : `signal ${sig || "unknown"}`}).`);
    if (code && code !== 0 && strataProgress.phase !== "ready") {
      strataProgress = { ...strataProgress, phase: "error", updatedAt: Date.now() };
    } else if (strataProgress.phase !== "error") {
      strataProgress = { ...strataProgress, phase: "idle", updatedAt: Date.now() };
    }
  });
  proc.unref();

  // Brief readiness poll (first run may still fetch model weights in the background)
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const probe = await probeStrataServer([baseUrl]);
    if (probe.running) {
      strataProgress = {
        phase: "ready",
        percent: 100,
        speedText: strataProgress.speedText,
        detail: `Serving on ${baseUrl} (${probe.models.join(", ") || family})`,
        updatedAt: Date.now(),
      };
      pushStrataLog("system", `Strata ready on ${baseUrl} (${probe.models.join(", ") || family}).`);
      return { ok: true, baseUrl, message: `Strata serving on ${baseUrl} (${probe.models.join(", ") || family}).` };
    }
  }
  return {
    ok: true,
    baseUrl,
    message: `Pre-bundled Strata launched (${family}/${model} on ${baseUrl}). Live startup/download logs streaming below.`,
  };
}

export async function stopStrataServer(): Promise<{ ok: boolean; message: string }> {
  if (managedStrataProc && !managedStrataProc.killed) {
    try {
      managedStrataProc.kill("SIGTERM");
    } catch {}
    managedStrataProc = null;
  }
  const bin = await findStrataBinary();
  if (bin) {
    await execFileAsync(bin, ["launch", "--stop"], { timeout: 5000 }).catch(() => {});
  }
  managedStrataBaseUrl = null;
  strataProgress = { phase: "idle", percent: null, speedText: null, detail: "Stopped", updatedAt: Date.now() };
  pushStrataLog("system", "Strata server stopped.");
  return { ok: true, message: "Strata server stopped." };
}
