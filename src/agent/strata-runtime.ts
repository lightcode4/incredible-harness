import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const STRATA_OFFICIAL_REPO = "https://github.com/Niko1221/Strata";
export const STRATA_INSTALL_SH = "https://github.com/Niko1221/Strata/releases/latest/download/install.sh";
export const STRATA_INSTALL_PS1 = "https://github.com/Niko1221/Strata/releases/latest/download/install.ps1";

export interface StrataRuntimeStatus {
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  running: boolean;
  baseUrl: string;
  models: string[];
  officialRepo: string;
}

let managedStrataProc: ChildProcess | null = null;
let managedStrataBaseUrl: string | null = null;

export async function findStrataBinary(): Promise<string | null> {
  const home = os.homedir();
  const exe = process.platform === "win32" ? "strata.exe" : "strata";
  const candidates = [
    path.join(home, ".strata", "bin", exe),
    path.join(home, ".local", "bin", exe),
    path.join(home, ".lightcode4", "bin", exe),
    ...(process.platform === "win32"
      ? [path.join(process.env.LOCALAPPDATA || "", "Strata", exe)]
      : ["/opt/homebrew/bin/strata", "/usr/local/bin/strata", "/usr/bin/strata"]),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  try {
    const locator = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileAsync(locator, [exe], { timeout: 2500 });
    const found = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (found && existsSync(found)) return found;
  } catch {}
  return null;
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
  const [binaryPath, probe] = await Promise.all([findStrataBinary(), probeStrataServer()]);
  let version: string | null = null;
  if (binaryPath) {
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], { timeout: 3000 });
      version = (stdout || stderr).trim().split(/\r?\n/)[0]?.slice(0, 64) || null;
    } catch {}
  }
  return {
    installed: Boolean(binaryPath),
    binaryPath,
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

export async function startStrataServer(opts?: {
  family?: string;
  model?: string;
  port?: number;
  context?: string;
}): Promise<{ ok: boolean; baseUrl: string; message: string }> {
  const bin = await findStrataBinary();
  if (!bin) {
    return {
      ok: false,
      baseUrl: "http://127.0.0.1:18500",
      message: "Strata CLI is not installed yet. Click Install Strata (Official GitHub) first.",
    };
  }
  const port = opts?.port ?? 18500;
  const family = opts?.family?.trim() || "qwen";
  const model = opts?.model?.trim() || "q2_0";
  const context = opts?.context?.trim() || "32k";
  const baseUrl = `http://127.0.0.1:${port}`;

  if (managedStrataProc && !managedStrataProc.killed) {
    try {
      managedStrataProc.kill("SIGTERM");
    } catch {}
    managedStrataProc = null;
  }

  const args = [
    "launch",
    "--family",
    family,
    "--model",
    model,
    "--context",
    context,
    "--port",
    String(port),
    "--yes",
    "--no-tui",
  ];
  managedStrataProc = spawn(bin, args, {
    stdio: "ignore",
    detached: true,
  });
  managedStrataProc.unref();
  managedStrataBaseUrl = baseUrl;

  // Brief readiness poll (Strata may still be downloading weights on first run)
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const probe = await probeStrataServer([baseUrl]);
    if (probe.running) {
      return { ok: true, baseUrl, message: `Strata serving on ${baseUrl} (${probe.models.join(", ") || family}).` };
    }
  }
  return {
    ok: true,
    baseUrl,
    message: `Strata launched (${family}/${model} on ${baseUrl}). First run may download model weights in the background.`,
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
  return { ok: true, message: "Strata server stopped." };
}
