import { spawn } from "node:child_process";
import { existsSync, mkdirSync, appendFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadHarnessConfig, wireFfmpegIntoProcessEnv } from "./agent/index.ts";
import { startDashboardServer } from "./ui/server.ts";

function getAppDataRoot(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const root = path.join(localAppData, "LightCode4");
  try {
    mkdirSync(root, { recursive: true });
  } catch {
    // ignore
  }
  return root;
}

function logLine(msg: string): void {
  try {
    const logPath = path.join(getAppDataRoot(), "desktop.log");
    appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {
    // ignore
  }
}

function parseDesktopArgs(argv: string[]): { workspaceDir: string; workspaceExplicit: boolean; port: number } {
  let workspaceArg = "";
  let port = 0;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if ((a === "--workspace" || a === "-w") && argv[i + 1]) {
      workspaceArg = argv[++i]!;
    } else if (a.startsWith("--workspace=")) {
      workspaceArg = a.slice("--workspace=".length);
    } else if ((a === "--port" || a === "-p") && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i]!, 10);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535) port = parsed;
    } else if (!a.startsWith("-") && !workspaceArg) {
      workspaceArg = a;
    }
  }

  let workspaceDir = os.homedir();
  let workspaceExplicit = false;
  if (workspaceArg) {
    const resolved = path.resolve(workspaceArg);
    try {
      if (existsSync(resolved) && statSync(resolved).isDirectory()) {
        workspaceDir = resolved;
        workspaceExplicit = true;
      }
    } catch {
      // fall back to home
    }
  } else {
    const cwd = process.cwd();
    const execDir = path.dirname(process.execPath);
    const lowerCwd = cwd.toLowerCase();
    const isSystemOrInstallDir =
      lowerCwd === execDir.toLowerCase() ||
      lowerCwd.includes("\\windows\\system32") ||
      lowerCwd.includes("\\program files") ||
      lowerCwd.includes("\\appdata\\local\\lightcode4");
    if (!isSystemOrInstallDir && existsSync(cwd)) {
      workspaceDir = cwd;
    }
  }

  return { workspaceDir, workspaceExplicit, port };
}

function findDesktopBrowserBinary(): string | null {
  const pf = process.env["ProgramFiles"] || "C:\\Program Files";
  const pfx86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");

  const candidates = [
    path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    path.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ];

  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

async function main(): Promise<void> {
  const execDir = path.dirname(process.execPath);
  const bundledResources = path.join(execDir, "resources");
  if (!process.env.LIGHTCODE_RESOURCES_DIR && existsSync(bundledResources)) {
    process.env.LIGHTCODE_RESOURCES_DIR = bundledResources;
  }
  await wireFfmpegIntoProcessEnv().catch(() => {});

  const { workspaceDir, workspaceExplicit, port } = parseDesktopArgs(process.argv.slice(2));
  logLine(`Starting LightCode4 Desktop (workspace=${workspaceDir}, restore=${!workspaceExplicit}, resources=${process.env.LIGHTCODE_RESOURCES_DIR || "auto"})`);

  const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: { modelsDirs: undefined } }));
  const srv = await startDashboardServer({
    workspaceDir,
    restoreWorkspace: !workspaceExplicit,
    port,
    host: "127.0.0.1",
    modelsDirs: config.modelsDirs,
  });

  logLine(`Dashboard server ready at ${srv.url}`);

  const shutdown = async () => {
    try {
      await srv.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  if (process.platform === "win32") {
    const browserBin = findDesktopBrowserBinary();
    if (browserBin) {
      const profileDir = path.join(getAppDataRoot(), "WebProfile");
      try {
        mkdirSync(profileDir, { recursive: true });
      } catch {
        // ignore
      }
      logLine(`Launching native app window via ${browserBin}`);
      const child = spawn(
        browserBin,
        [
          `--app=${srv.url}`,
          `--user-data-dir=${profileDir}`,
          "--window-size=1440,920",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-features=Translate",
        ],
        { stdio: "ignore", windowsHide: false },
      );

      const startedAt = Date.now();
      child.on("exit", (code) => {
        logLine(`Desktop window exited (code=${code ?? 0}, uptime=${Date.now() - startedAt}ms)`);
        // If browser delegated to an existing Edge/Chrome profile instance quickly, keep server alive
        if (Date.now() - startedAt > 2500) {
          void shutdown();
        }
      });
      child.on("error", (err) => {
        logLine(`Browser launch error: ${err.message}`);
      });
    } else {
      logLine("No Chromium/Edge binary found; opening default browser.");
      const child = spawn("cmd.exe", ["/c", "start", "", srv.url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    }
  } else {
    console.log(`LightCode4 Desktop running at ${srv.url}`);
  }
}

main().catch((err) => {
  logLine(`Fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
});
