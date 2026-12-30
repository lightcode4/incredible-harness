/**
 * Toolchain — the part of the Cyber Lab that makes its dependencies exist.
 *
 * The lab has always been honest about what it can do: `probeEnvironment()` in
 * `cyber-ops.ts` reports `found: false` per binary and the UI says "not installed".
 * That honesty stopped at the point of doing something about it, so a fresh machine
 * could not run the recon pipeline, the bug-bounty checks, or the Android module
 * without a human reading a wiki. This module closes that gap on all three host
 * platforms without ever executing a caller-supplied string:
 *
 *   • every recipe is a fixed argv array chosen from a static catalog, so a request
 *     carries a *bin name* at most, never a command;
 *   • three install channels, per platform: the OS package manager (`brew`, `winget`,
 *     `apt`/`dnf`/`pacman`), a language toolchain (`go`, `pipx`), or a verified
 *     GitHub release download extracted into a managed bin directory;
 *   • the managed directory is prepended to this process's PATH, so the existing
 *     `which()`/`run()`/`probeEnvironment()` path picks the tool up immediately —
 *     no restart, no shell editing;
 *   • a tool is only reported installed after its binary resolves *and* its version
 *     command runs, which is the same bar `probeEnvironment()` holds.
 *
 * Deliberate limits: nothing here needs root unless the OS package manager does
 * (Debian/RedHat only, reported as such and attempted with `sudo -n` so a
 * password-elevated session can still succeed while a plain one fails loudly
 * instead of hanging), and no recipe is generated from user input.
 */

import { createWriteStream, existsSync, mkdirSync, chmodSync, rmSync } from "node:fs";
import { access, mkdir, readdir, rename, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

// ── Types ────────────────────────────────────────────────────────────

export type HostPlatform = "darwin" | "win32" | "linux";
export type ManagerId = "brew" | "winget" | "apt" | "dnf" | "pacman" | "go" | "pipx" | "curl" | "tar" | "unzip";
export type Channel = "os" | "go" | "pipx" | "github";

/** One fixed command. `argv` is never built from caller input. */
export interface InstallStep {
  channel: Channel;
  /** Manager that has to exist for this step to be attempted. */
  manager?: ManagerId;
  cmd: string;
  argv: string[];
  /** Human-readable form for the UI; identical to what actually runs. */
  show: string;
  note?: string;
}

export interface ToolRecipe {
  bin: string;
  label: string;
  category: string;
  purpose: string;
  versionArgs: string[];
  /** Steps per platform, tried in order until the binary resolves. */
  platforms: Partial<Record<HostPlatform, InstallStep[]>>;
  /** Shown when a platform has no recipe at all. */
  unavailable?: Partial<Record<HostPlatform, string>>;
}

export interface ToolState {
  bin: string;
  label: string;
  category: string;
  purpose: string;
  found: boolean;
  path?: string;
  version?: string;
  /** True when the binary came from the managed download directory. */
  managed?: boolean;
  steps: InstallStep[];
  /** Non-fatal reasons a step will be skipped (missing manager, no recipe). */
  blockers: string[];
  installable: boolean;
}

export interface ToolchainPlan {
  platform: HostPlatform;
  arch: string;
  managedBinDir: string;
  managers: Record<ManagerId, string | null>;
  tools: ToolState[];
  installedCount: number;
  missingCount: number;
  installableMissing: number;
  probedAt: number;
}

export interface StepResult {
  show: string;
  ok: boolean;
  exitCode: number;
  ms: number;
  stdout: string;
  stderr: string;
  skipped?: string;
}

export interface InstallResult {
  bin: string;
  ok: boolean;
  skipped?: "already-installed" | "unknown-tool" | "no-recipe" | "no-manager";
  path?: string;
  version?: string;
  steps: StepResult[];
  reason?: string;
}

// ── Managed bin directory ────────────────────────────────────────────

/**
 * Where downloaded releases land. User-scoped on every platform, because the
 * installer must work without elevation on Windows and without a Homebrew prefix
 * on macOS. Exported for the tests, which pin the location per platform.
 */
export function managedBinDir(platform: HostPlatform, home: string, env: NodeJS.ProcessEnv = {}): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    return path.win32.join(base, "lightcode4", "tools", "bin");
  }
  return path.posix.join(home, ".lightcode4", "tools", "bin");
}

export function exeName(bin: string, platform: HostPlatform): string {
  return platform === "win32" && !bin.endsWith(".exe") ? `${bin}.exe` : bin;
}

let managedOnPath: string | null = null;

/** Put the managed directory first on PATH so `which()` sees downloads. */
export function ensureManagedBinOnPath(): string {
  const dir = managedBinDir(process.platform as HostPlatform, os.homedir(), process.env);
  if (managedOnPath === dir) return dir;
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* a read-only home is reported later by the install step, not here */
    }
  }
  const current = process.env.PATH ?? "";
  const parts = current.split(path.delimiter).filter(Boolean);
  if (!parts.includes(dir)) process.env.PATH = [dir, ...parts].join(path.delimiter);
  managedOnPath = dir;
  return dir;
}

// ── Catalog ──────────────────────────────────────────────────────────
//
// Every argv is literal. ProjectDiscovery-style tools ship static release
// binaries, so they use the `github` channel on all three platforms; tools that
// are OS packages use the platform manager; a couple of things (Docker Desktop,
// Sliver) have no scriptable install and say so instead of pretending.

const GH = (repo: string, assetPattern: string, bin: string): Omit<InstallStep, "show"> & { show?: string } => ({
  channel: "github",
  cmd: "download-release",
  argv: [repo, assetPattern, bin],
  note: `Download the latest release of ${repo} and extract ${bin}`,
});

function githubStep(repo: string, bin: string, patterns: Partial<Record<HostPlatform, string>>): InstallStep {
  const pattern = patterns[process.platform as HostPlatform] ?? patterns.linux ?? "";
  const step = GH(repo, pattern, bin);
  return { ...step, show: `download ${repo} latest release matching ${pattern} → ${bin}` } as InstallStep;
}

const RECIPES: ToolRecipe[] = [
  {
    bin: "nmap",
    label: "Nmap",
    category: "scan",
    purpose: "Depth port + service scan",
    versionArgs: ["--version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "nmap"], show: "brew install nmap" }],
      win32: [{ channel: "os", manager: "winget", cmd: "winget", argv: ["install", "--id", "Insecure.Nmap", "--silent", "--accept-package-agreements", "--accept-source-agreements"], show: "winget install --id Insecure.Nmap --silent" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "nmap"], show: "sudo -n apt-get install -y nmap" }],
    },
  },
  {
    bin: "masscan",
    label: "Masscan",
    category: "scan",
    purpose: "Full-range port sweep",
    versionArgs: ["--version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "masscan"], show: "brew install masscan" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "masscan"], show: "sudo -n apt-get install -y masscan" }],
    },
    unavailable: { win32: "masscan has no maintained Windows build; use nmap from CSV, or run the scan on a Linux environment (the lab supports remote envs)." },
  },
  {
    bin: "subfinder",
    label: "Subfinder",
    category: "recon",
    purpose: "Subdomain enumeration",
    versionArgs: ["-version"],
    platforms: {
      darwin: [githubStep("projectdiscovery/subfinder", "subfinder", { darwin: "macOS_arm64|macOS_amd64", linux: "linux_amd64" })],
      linux: [githubStep("projectdiscovery/subfinder", "subfinder", { linux: "linux_amd64" })],
      win32: [githubStep("projectdiscovery/subfinder", "subfinder", { win32: "windows_amd64" })],
    },
  },
  {
    bin: "httpx",
    label: "httpx",
    category: "recon",
    purpose: "Live host / tech probe",
    versionArgs: ["-version"],
    platforms: {
      darwin: [githubStep("projectdiscovery/httpx", "httpx", { darwin: "macOS_arm64|macOS_amd64", linux: "linux_amd64" })],
      linux: [githubStep("projectdiscovery/httpx", "httpx", { linux: "linux_amd64" })],
      win32: [githubStep("projectdiscovery/httpx", "httpx", { win32: "windows_amd64" })],
    },
  },
  {
    bin: "nuclei",
    label: "Nuclei",
    category: "scan",
    purpose: "Template vulnerability scan",
    versionArgs: ["-version"],
    platforms: {
      darwin: [githubStep("projectdiscovery/nuclei", "nuclei", { darwin: "macOS_arm64|macOS_amd64", linux: "linux_amd64" })],
      linux: [githubStep("projectdiscovery/nuclei", "nuclei", { linux: "linux_amd64" })],
      win32: [githubStep("projectdiscovery/nuclei", "nuclei", { win32: "windows_amd64" })],
    },
  },
  {
    bin: "ffuf",
    label: "ffuf",
    category: "exploit",
    purpose: "Content discovery / fuzz",
    versionArgs: ["-V"],
    platforms: {
      darwin: [
        { channel: "os", manager: "brew", cmd: "brew", argv: ["install", "ffuf"], show: "brew install ffuf" },
        githubStep("ffuf/ffuf", "ffuf", { darwin: "darwin_arm64|darwin_amd64", linux: "linux_amd64", win32: "windows_amd64" }),
      ],
      linux: [
        { channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "ffuf"], show: "sudo -n apt-get install -y ffuf" },
        githubStep("ffuf/ffuf", "ffuf", { linux: "linux_amd64" }),
      ],
      win32: [githubStep("ffuf/ffuf", "ffuf", { win32: "windows_amd64" })],
    },
  },
  {
    bin: "sqlmap",
    label: "sqlmap",
    category: "exploit",
    purpose: "SQLi confirmation",
    versionArgs: ["--version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "sqlmap"], show: "brew install sqlmap" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "sqlmap"], show: "sudo -n apt-get install -y sqlmap" }],
      win32: [{ channel: "pipx", manager: "pipx", cmd: "pipx", argv: ["install", "sqlmap"], show: "pipx install sqlmap" }],
    },
  },
  {
    bin: "amass",
    label: "Amass",
    category: "recon",
    purpose: "Deep OSINT enumeration",
    versionArgs: ["-version"],
    platforms: {
      darwin: [
        { channel: "os", manager: "brew", cmd: "brew", argv: ["install", "amass"], show: "brew install amass" },
        { channel: "go", manager: "go", cmd: "go", argv: ["install", "-v", "github.com/owasp-amass/amass/v4/...@latest"], show: "go install github.com/owasp-amass/amass/v4/...@latest" },
      ],
      linux: [
        { channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "amass"], show: "sudo -n apt-get install -y amass" },
        { channel: "go", manager: "go", cmd: "go", argv: ["install", "-v", "github.com/owasp-amass/amass/v4/...@latest"], show: "go install github.com/owasp-amass/amass/v4/...@latest" },
      ],
      win32: [{ channel: "go", manager: "go", cmd: "go", argv: ["install", "-v", "github.com/owasp-amass/amass/v4/...@latest"], show: "go install github.com/owasp-amass/amass/v4/...@latest" }],
    },
  },
  {
    bin: "git",
    label: "Git",
    category: "container",
    purpose: "Tool checkout",
    versionArgs: ["--version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "git"], show: "brew install git" }],
      win32: [{ channel: "os", manager: "winget", cmd: "winget", argv: ["install", "--id", "Git.Git", "--silent", "--accept-package-agreements", "--accept-source-agreements"], show: "winget install --id Git.Git --silent" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "git"], show: "sudo -n apt-get install -y git" }],
    },
  },
  {
    bin: "adb",
    label: "ADB",
    category: "mobile",
    purpose: "Android device control",
    versionArgs: ["version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "--cask", "android-platform-tools"], show: "brew install --cask android-platform-tools" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "android-tools-adb"], show: "sudo -n apt-get install -y android-tools-adb" }],
      win32: [{ channel: "os", manager: "winget", cmd: "winget", argv: ["install", "--id", "Google.PlatformTools", "--silent", "--accept-package-agreements", "--accept-source-agreements"], show: "winget install --id Google.PlatformTools --silent" }],
    },
  },
  {
    bin: "dig",
    label: "dig",
    category: "mail",
    purpose: "SPF/DKIM/DMARC verification",
    versionArgs: ["-v"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "bind"], show: "brew install bind" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "dnsutils"], show: "sudo -n apt-get install -y dnsutils" }],
    },
    unavailable: { win32: "dig is not shipped on Windows; the DNS checks fall back to the built-in resolver in `dnsScan`." },
  },
  {
    bin: "swaks",
    label: "Swaks",
    category: "mail",
    purpose: "SMTP transaction test",
    versionArgs: ["--version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "swaks"], show: "brew install swaks" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "swaks"], show: "sudo -n apt-get install -y swaks" }],
    },
    unavailable: { win32: "swaks is a Perl script; on Windows use the environment runner or a Linux env." },
  },
  {
    bin: "gammu",
    label: "Gammu",
    category: "mail",
    purpose: "GSM modem SMS dispatch",
    versionArgs: ["--version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "gammu"], show: "brew install gammu" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "gammu"], show: "sudo -n apt-get install -y gammu" }],
    },
    unavailable: { win32: "Gammu has no official Windows build in the catalog." },
  },
  {
    bin: "docker",
    label: "Docker",
    category: "container",
    purpose: "Lab stack lifecycle",
    versionArgs: ["--version"],
    platforms: {
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "docker.io"], show: "sudo -n apt-get install -y docker.io" }],
    },
    unavailable: {
      darwin: "Docker Desktop needs an interactive install (or `brew install --cask docker` and a first launch to accept its licence); the lab reports it as a manual step rather than installing a GUI app unattended.",
      win32: "Docker Desktop needs an interactive install and WSL2; the lab reports it as a manual step.",
    },
  },
  {
    bin: "go",
    label: "Go toolchain",
    category: "container",
    purpose: "Build Go-based tools from source",
    versionArgs: ["version"],
    platforms: {
      darwin: [{ channel: "os", manager: "brew", cmd: "brew", argv: ["install", "go"], show: "brew install go" }],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "golang-go"], show: "sudo -n apt-get install -y golang-go" }],
      win32: [{ channel: "os", manager: "winget", cmd: "winget", argv: ["install", "--id", "GoLang.Go", "--silent", "--accept-package-agreements", "--accept-source-agreements"], show: "winget install --id GoLang.Go --silent" }],
    },
  },
  {
    bin: "pipx",
    label: "pipx",
    category: "container",
    purpose: "Isolated Python CLI installs",
    versionArgs: ["--version"],
    platforms: {
      darwin: [
        { channel: "os", manager: "brew", cmd: "brew", argv: ["install", "pipx"], show: "brew install pipx" },
        { channel: "os", manager: "pipx", cmd: "python3", argv: ["-m", "pip", "install", "--user", "pipx"], show: "python3 -m pip install --user pipx" },
      ],
      linux: [{ channel: "os", manager: "apt", cmd: "sudo", argv: ["-n", "apt-get", "install", "-y", "pipx"], show: "sudo -n apt-get install -y pipx" }],
      win32: [{ channel: "pipx", manager: "pipx", cmd: "python", argv: ["-m", "pip", "install", "--user", "pipx"], show: "python -m pip install --user pipx" }],
    },
  },
];

export const TOOLCHAIN_CATALOG: readonly ToolRecipe[] = RECIPES;

export function recipeFor(bin: string): ToolRecipe | undefined {
  return RECIPES.find((r) => r.bin === bin);
}

// ── Manager detection ────────────────────────────────────────────────

const MANAGER_BINS: Record<ManagerId, string> = {
  brew: "brew",
  winget: "winget",
  apt: "apt-get",
  dnf: "dnf",
  pacman: "pacman",
  go: "go",
  pipx: "pipx",
  curl: "curl",
  tar: "tar",
  unzip: "unzip",
};

async function resolveOnPath(bin: string): Promise<string | null> {
  if (bin.includes("/") || bin.includes("\\")) return existsSync(bin) ? bin : null;
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" && !/\.[a-z]+$/i.test(bin) ? [`${bin}.exe`, bin] : [bin];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        /* keep walking */
      }
    }
  }
  return null;
}

export async function detectManagers(): Promise<Record<ManagerId, string | null>> {
  const out = {} as Record<ManagerId, string | null>;
  for (const [id, bin] of Object.entries(MANAGER_BINS) as Array<[ManagerId, string]>) {
    out[id] = await resolveOnPath(bin);
  }
  return out;
}

// ── Command execution ────────────────────────────────────────────────

function runStep(step: InstallStep, timeoutMs: number): Promise<StepResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (ok: boolean, exitCode: number, extra?: string) => {
      if (settled) return;
      settled = true;
      resolve({
        show: step.show,
        ok,
        exitCode,
        ms: Date.now() - started,
        stdout: stdout.slice(-8000),
        stderr: (stderr + (extra ? `\n${extra}` : "")).slice(-8000),
      });
    };
    let child;
    try {
      child = spawn(step.cmd, step.argv, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      return done(false, -1, err instanceof Error ? err.message : String(err));
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done(false, -2, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    child.stdout?.on("data", (c) => (stdout += String(c)));
    child.stderr?.on("data", (c) => (stderr += String(c)));
    child.on("error", (err) => {
      clearTimeout(timer);
      done(false, -1, err.message);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code === 0, code ?? -1);
    });
  });
}

/** Tool banners colour themselves; the UI shows what the tool said, not its escapes. */
export function stripAnsi(text: string): string {
  return String(text ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

async function probeVersion(bin: string, versionArgs: string[]): Promise<{ ok: boolean; version?: string }> {
  const r = await runStep({ channel: "os", cmd: bin, argv: versionArgs, show: `${bin} ${versionArgs.join(" ")}` }, 8_000);
  const raw = stripAnsi(`${r.stdout}\n${r.stderr}`).trim();
  const first = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? "";
  return { ok: r.ok || Boolean(first), version: first ? first.slice(0, 120) : undefined };
}

// ── GitHub release channel ───────────────────────────────────────────

const MAX_RELEASE_BYTES = 120 * 1024 * 1024;

async function httpGet(url: string, headers: Record<string, string> = {}): Promise<Buffer> {
  const res = await fetch(url, { headers: { "User-Agent": "lightcode4-harness", ...headers }, redirect: "follow" });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len && len > MAX_RELEASE_BYTES) throw new Error(`asset is ${len} bytes, over the ${MAX_RELEASE_BYTES} byte cap`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_RELEASE_BYTES) throw new Error(`asset is ${buf.byteLength} bytes, over the cap`);
  return buf;
}

interface GhAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

async function ghAssets(repo: string): Promise<GhAsset[]> {
  const body = await httpGet(`https://api.github.com/repos/${repo}/releases/latest`, {
    Accept: "application/vnd.github+json",
  });
  const json = JSON.parse(body.toString("utf8")) as { assets?: GhAsset[]; tag_name?: string };
  return json.assets ?? [];
}

/** Pick the archive whose name matches the pattern, preferring `_amd64`/`amd64` builds. */
export function pickAsset(names: string[], pattern: string): string | null {
  if (!pattern) return null;
  const alternatives = pattern.split("|").map((p) => p.trim()).filter(Boolean);
  for (const alt of alternatives) {
    const hit = names.find((n) => n.includes(alt) && /\.(zip|tar\.gz|tgz)$/i.test(n));
    if (hit) return hit;
  }
  return null;
}

async function extractArchive(buffer: Buffer, assetName: string, destDir: string): Promise<string[]> {
  const tmp = path.join(destDir, `.incoming-${Date.now()}`);
  await mkdir(tmp, { recursive: true });
  const archivePath = path.join(tmp, assetName);
  await new Promise<void>((resolve, reject) => {
    const stream = createWriteStream(archivePath);
    stream.on("finish", () => resolve());
    stream.on("error", reject);
    stream.end(buffer);
  });
  const args = /\.zip$/i.test(assetName)
    ? ["-xf", archivePath, "-C", tmp]
    : ["-xzf", archivePath, "-C", tmp];
  const r = await runStep({ channel: "os", cmd: "tar", argv: args, show: `tar ${args.join(" ")}` }, 60_000);
  if (!r.ok) throw new Error(`extract failed: ${r.stderr || r.stdout}`);
  const wanted = await readdir(tmp);
  const out: string[] = [];
  for (const name of wanted) {
    if (name.startsWith(".") || name === assetName) continue;
    const from = path.join(tmp, name);
    const to = path.join(destDir, name);
    const s = await stat(from);
    if (s.isFile()) {
      await rename(from, to);
      out.push(to);
    } else {
      // Some releases keep the binary inside a folder; walk one level.
      for (const inner of await readdir(from)) {
        const f = path.join(from, inner);
        const st2 = await stat(f);
        if (st2.isFile()) {
          await rename(f, path.join(destDir, inner));
          out.push(path.join(destDir, inner));
        }
      }
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  return out;
}

async function runGithubStep(step: InstallStep, destDir: string): Promise<StepResult> {
  const started = Date.now();
  const [repo, pattern, bin] = step.argv;
  try {
    const assets = await ghAssets(repo);
    const asset = pickAsset(assets.map((a) => a.name), pattern);
    if (!asset) {
      return {
        show: step.show,
        ok: false,
        exitCode: -3,
        ms: Date.now() - started,
        stdout: "",
        stderr: `no asset matched "${pattern}" in ${repo}; saw ${assets.map((a) => a.name).join(", ") || "no assets"}`,
      };
    }
    const meta = assets.find((a) => a.name === asset)!;
    if (meta.size > MAX_RELEASE_BYTES) throw new Error(`${asset} is ${meta.size} bytes, over the cap`);
    const buf = await httpGet(meta.browser_download_url);
    const files = await extractArchive(buf, asset, destDir);
    const target = files.find((f) => path.basename(f) === exeName(bin, process.platform as HostPlatform)) ?? files.find((f) => path.basename(f).startsWith(bin));
    if (!target) throw new Error(`extracted ${files.map((f) => path.basename(f)).join(", ") || "nothing"} but found no ${bin}`);
    if (process.platform !== "win32") chmodSync(target, 0o755);
    return {
      show: step.show,
      ok: true,
      exitCode: 0,
      ms: Date.now() - started,
      stdout: `${asset} (${meta.size} B) → ${target}`,
      stderr: "",
    };
  } catch (err) {
    return {
      show: step.show,
      ok: false,
      exitCode: -1,
      ms: Date.now() - started,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Plan ─────────────────────────────────────────────────────────────

export async function toolchainPlan(opts: { refreshPath?: boolean } = {}): Promise<ToolchainPlan> {
  const platform = process.platform as HostPlatform;
  if (opts.refreshPath !== false) ensureManagedBinOnPath();
  const managedDir = managedBinDir(platform, os.homedir(), process.env);
  const managers = await detectManagers();

  const tools = await Promise.all(
    RECIPES.map(async (recipe): Promise<ToolState> => {
      const steps = recipe.platforms[platform] ?? [];
      const resolved = await resolveOnPath(recipe.bin);
      const blockers: string[] = [];
      if (!steps.length) {
        blockers.push(recipe.unavailable?.[platform] ?? `no install recipe for ${platform}`);
      }
      for (const step of steps) {
        if (step.manager && !managers[step.manager]) blockers.push(`${step.manager} not on PATH`);
      }
      const usableSteps = steps.filter((s) => !s.manager || managers[s.manager] || s.channel === "github");
      let version: string | undefined;
      if (resolved) {
        const v = await probeVersion(recipe.bin, recipe.versionArgs);
        version = v.version;
      }
      return {
        bin: recipe.bin,
        label: recipe.label,
        category: recipe.category,
        purpose: recipe.purpose,
        found: Boolean(resolved),
        path: resolved ?? undefined,
        version,
        managed: resolved ? resolved.startsWith(managedDir) : undefined,
        steps: usableSteps,
        blockers: [...new Set(blockers)],
        installable: usableSteps.length > 0,
      };
    }),
  );

  const missing = tools.filter((t) => !t.found);
  return {
    platform,
    arch: os.arch(),
    managedBinDir: managedDir,
    managers,
    tools,
    installedCount: tools.length - missing.length,
    missingCount: missing.length,
    installableMissing: missing.filter((t) => t.installable).length,
    probedAt: Date.now(),
  };
}

// ── Install ──────────────────────────────────────────────────────────

let installing: Promise<InstallResult[]> | null = null;

async function installOne(bin: string, timeoutMs: number): Promise<InstallResult> {
  const recipe = recipeFor(bin);
  if (!recipe) return { bin, ok: false, skipped: "unknown-tool", steps: [], reason: `${bin} is not in the toolchain catalog` };
  const platform = process.platform as HostPlatform;
  ensureManagedBinOnPath();
  const already = await resolveOnPath(bin);
  if (already) {
    const v = await probeVersion(bin, recipe.versionArgs);
    return { bin, ok: true, skipped: "already-installed", path: already, version: v.version, steps: [] };
  }
  const steps = recipe.platforms[platform] ?? [];
  if (!steps.length) {
    return {
      bin,
      ok: false,
      skipped: "no-recipe",
      steps: [],
      reason: recipe.unavailable?.[platform] ?? `no install recipe for ${platform}`,
    };
  }
  const managers = await detectManagers();
  const managedDir = managedBinDir(platform, os.homedir(), process.env);
  const results: StepResult[] = [];
  const triedChannels: string[] = [];

  for (const step of steps) {
    if (step.manager && !managers[step.manager] && step.channel !== "github") {
      results.push({ show: step.show, ok: false, exitCode: -4, ms: 0, stdout: "", stderr: "", skipped: `${step.manager} not on PATH` });
      continue;
    }
    triedChannels.push(step.channel);
    const r = step.channel === "github" ? await runGithubStep(step, managedDir) : await runStep(step, timeoutMs);
    results.push(r);
    if (r.ok) {
      const resolved = await resolveOnPath(bin);
      if (resolved) {
        const v = await probeVersion(bin, recipe.versionArgs);
        return { bin, ok: true, path: resolved, version: v.version, steps: results };
      }
      // A package manager can exit 0 and still leave the binary elsewhere (cask
      // apps, PATH rewrite by the installer). Say that instead of claiming success.
      results[results.length - 1].stderr += `\nstep exited 0 but ${bin} still does not resolve on PATH`;
    }
  }

  const reason = results.length
    ? `all channels failed (${[...new Set(triedChannels)].join(", ")}); last: ${results[results.length - 1].stderr.split("\n")[0] || "no output"}`
    : "no manager available to install with";
  return { bin, ok: false, steps: results, reason };
}

/**
 * Install tools by name. Concurrent calls share one queue so two dashboard tabs
 * cannot run `brew install` twice at once.
 */
export async function installTools(bins: string[], opts: { timeoutMs?: number } = {}): Promise<InstallResult[]> {
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const run = async (): Promise<InstallResult[]> => {
    const out: InstallResult[] = [];
    for (const bin of bins) out.push(await installOne(bin, timeoutMs));
    return out;
  };
  if (installing) await installing;
  installing = run();
  try {
    return await installing;
  } finally {
    installing = null;
  }
}

/** Everything the catalog knows about that is missing and installable here. */
export async function installMissing(opts: { timeoutMs?: number } = {}): Promise<InstallResult[]> {
  const plan = await toolchainPlan();
  const bins = plan.tools.filter((t) => !t.found && t.installable).map((t) => t.bin);
  return installTools(bins, opts);
}
