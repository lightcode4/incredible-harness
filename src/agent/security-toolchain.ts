import { execFile } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { access, chmod, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SecurityToolCategory = "recon" | "web" | "vuln" | "sast" | "sbom" | "network" | "custom";

export interface SecurityToolSpec {
  id: string;
  bin: string;
  label: string;
  category: SecurityToolCategory;
  purpose: string;
  versionArgs: string[];
  githubRepo?: string;
  brewPkg?: string;
  aptPkg?: string;
  dnfPkg?: string;
  pacmanPkg?: string;
  wingetId?: string;
  scoopPkg?: string;
  pipPkg?: string;
  goPkg?: string;
  exampleArgs?: string[];
}

export interface CustomSecurityTool {
  id: string;
  bin: string;
  label: string;
  category: SecurityToolCategory;
  purpose: string;
  defaultArgs?: string[];
  addedAt: string;
}

export interface SecurityToolStatus {
  id: string;
  bin: string;
  label: string;
  category: SecurityToolCategory;
  purpose: string;
  installed: boolean;
  source: "managed" | "system" | "custom" | "none";
  binaryPath: string | null;
  version: string | null;
  installMethod: "github-release" | "package-manager" | "custom";
  custom?: boolean;
  exampleArgs?: string[];
}

export interface SecurityToolInstallProgress {
  toolId: string;
  stage: "checking" | "downloading" | "extracting" | "installing" | "verifying" | "done" | "error";
  message: string;
  percent?: number;
}

export const SECURITY_TOOL_PACKS: Record<string, { label: string; description: string; tools: string[] }> = {
  recon: {
    label: "Recon Pack",
    description: "Subdomain, DNS, HTTP probing & crawling (subfinder, httpx, dnsx, katana)",
    tools: ["subfinder", "httpx", "dnsx", "katana"],
  },
  appsec: {
    label: "AppSec & Web Pack",
    description: "Template scanning, fuzzing & SAST (nuclei, ffuf, gobuster, semgrep)",
    tools: ["nuclei", "ffuf", "gobuster", "semgrep"],
  },
  sbom: {
    label: "Secrets & SBOM Pack",
    description: "Secret scanning, container/SCA CVEs & SBOMs (trivy, gitleaks, syft, grype)",
    tools: ["trivy", "gitleaks", "syft", "grype"],
  },
};

export const SECURITY_TOOL_CATALOG: SecurityToolSpec[] = [
  // Recon & Discovery (Direct GitHub Release Binaries — macOS / Linux / Windows)
  {
    id: "subfinder",
    bin: "subfinder",
    label: "Subfinder",
    category: "recon",
    purpose: "Fast passive subdomain discovery",
    versionArgs: ["-version"],
    githubRepo: "projectdiscovery/subfinder",
    brewPkg: "subfinder",
    goPkg: "github.com/projectdiscovery/subfinder/v2/cmd/subfinder@latest",
    exampleArgs: ["-d", "example.com", "-silent"],
  },
  {
    id: "httpx",
    bin: "httpx",
    label: "httpx",
    category: "recon",
    purpose: "Multi-purpose HTTP probing, status & tech fingerprinting",
    versionArgs: ["-version"],
    githubRepo: "projectdiscovery/httpx",
    brewPkg: "httpx",
    goPkg: "github.com/projectdiscovery/httpx/cmd/httpx@latest",
    exampleArgs: ["-u", "http://127.0.0.1:4474", "-status-code", "-title", "-tech-detect"],
  },
  {
    id: "dnsx",
    bin: "dnsx",
    label: "dnsx",
    category: "recon",
    purpose: "Fast multi-purpose DNS toolkit & resolver",
    versionArgs: ["-version"],
    githubRepo: "projectdiscovery/dnsx",
    brewPkg: "dnsx",
    goPkg: "github.com/projectdiscovery/dnsx/cmd/dnsx@latest",
    exampleArgs: ["-d", "example.com", "-a", "-resp"],
  },
  {
    id: "katana",
    bin: "katana",
    label: "Katana",
    category: "recon",
    purpose: "Next-generation web crawler & endpoint discovery",
    versionArgs: ["-version"],
    githubRepo: "projectdiscovery/katana",
    brewPkg: "katana",
    goPkg: "github.com/projectdiscovery/katana/cmd/katana@latest",
    exampleArgs: ["-u", "http://127.0.0.1:4474", "-d", "2", "-silent"],
  },
  {
    id: "amass",
    bin: "amass",
    label: "OWASP Amass",
    category: "recon",
    purpose: "In-depth attack surface mapping & asset discovery",
    versionArgs: ["-version"],
    githubRepo: "owasp-amass/amass",
    brewPkg: "amass",
    exampleArgs: ["enum", "-passive", "-d", "example.com"],
  },
  // Web & Fuzzing
  {
    id: "ffuf",
    bin: "ffuf",
    label: "ffuf",
    category: "web",
    purpose: "Fast web fuzzer for routes, parameters & vhosts",
    versionArgs: ["-V"],
    githubRepo: "ffuf/ffuf",
    brewPkg: "ffuf",
    aptPkg: "ffuf",
    goPkg: "github.com/ffuf/ffuf/v2@latest",
    exampleArgs: ["-V"],
  },
  {
    id: "gobuster",
    bin: "gobuster",
    label: "Gobuster",
    category: "web",
    purpose: "Directory, DNS & vhost brute-forcer",
    versionArgs: ["version"],
    githubRepo: "OJ/gobuster",
    brewPkg: "gobuster",
    aptPkg: "gobuster",
    goPkg: "github.com/OJ/gobuster/v3@latest",
    exampleArgs: ["version"],
  },
  {
    id: "feroxbuster",
    bin: "feroxbuster",
    label: "Feroxbuster",
    category: "web",
    purpose: "Recursive Rust content discovery scanner",
    versionArgs: ["--version"],
    githubRepo: "epi052/feroxbuster",
    brewPkg: "feroxbuster",
    exampleArgs: ["--version"],
  },
  // Vulnerability, Secrets & SBOM
  {
    id: "nuclei",
    bin: "nuclei",
    label: "Nuclei",
    category: "vuln",
    purpose: "YAML template vulnerability & misconfiguration scanner",
    versionArgs: ["-version"],
    githubRepo: "projectdiscovery/nuclei",
    brewPkg: "nuclei",
    goPkg: "github.com/projectdiscovery/nuclei/v3/cmd/nuclei@latest",
    exampleArgs: ["-u", "http://127.0.0.1:4474", "-severity", "medium,high,critical"],
  },
  {
    id: "trivy",
    bin: "trivy",
    label: "Trivy",
    category: "sbom",
    purpose: "Filesystem, IaC, dependency CVE & container scanner",
    versionArgs: ["--version"],
    githubRepo: "aquasecurity/trivy",
    brewPkg: "trivy",
    wingetId: "AquaSecurity.Trivy",
    exampleArgs: ["fs", ".", "--severity", "HIGH,CRITICAL"],
  },
  {
    id: "gitleaks",
    bin: "gitleaks",
    label: "Gitleaks",
    category: "sbom",
    purpose: "Detect hardcoded secrets in git history & workspaces",
    versionArgs: ["version"],
    githubRepo: "gitleaks/gitleaks",
    brewPkg: "gitleaks",
    scoopPkg: "gitleaks",
    exampleArgs: ["detect", "--no-git", "--source", "."],
  },
  {
    id: "syft",
    bin: "syft",
    label: "Syft",
    category: "sbom",
    purpose: "Generate CycloneDX / SPDX SBOMs from code & containers",
    versionArgs: ["version"],
    githubRepo: "anchore/syft",
    brewPkg: "syft",
    exampleArgs: ["dir:."],
  },
  {
    id: "grype",
    bin: "grype",
    label: "Grype",
    category: "sbom",
    purpose: "Fast vulnerability scanner for SBOMs, filesystems & images",
    versionArgs: ["version"],
    githubRepo: "anchore/grype",
    brewPkg: "grype",
    exampleArgs: ["dir:."],
  },
  // SAST, Network & OS-Packaged Tools
  {
    id: "semgrep",
    bin: "semgrep",
    label: "Semgrep",
    category: "sast",
    purpose: "Multi-language static analysis (SAST) & custom rules",
    versionArgs: ["--version"],
    brewPkg: "semgrep",
    pipPkg: "semgrep",
    exampleArgs: ["scan", "--config", "auto", "."],
  },
  {
    id: "nmap",
    bin: "nmap",
    label: "Nmap",
    category: "network",
    purpose: "Port scanning, service/version & TLS detection",
    versionArgs: ["--version"],
    brewPkg: "nmap",
    aptPkg: "nmap",
    dnfPkg: "nmap",
    pacmanPkg: "nmap",
    wingetId: "Insecure.Nmap",
    exampleArgs: ["-sV", "-p", "4474", "127.0.0.1"],
  },
  {
    id: "sqlmap",
    bin: "sqlmap",
    label: "sqlmap",
    category: "vuln",
    purpose: "Authorized SQL injection detection & verification",
    versionArgs: ["--version"],
    brewPkg: "sqlmap",
    aptPkg: "sqlmap",
    pipPkg: "sqlmap",
    exampleArgs: ["--version"],
  },
  {
    id: "nikto",
    bin: "nikto",
    label: "Nikto",
    category: "web",
    purpose: "Web server misconfiguration & header scanner",
    versionArgs: ["-Version"],
    brewPkg: "nikto",
    aptPkg: "nikto",
    exampleArgs: ["-Version"],
  },
  {
    id: "masscan",
    bin: "masscan",
    label: "Masscan",
    category: "network",
    purpose: "High-speed TCP port scanner",
    versionArgs: ["--version"],
    brewPkg: "masscan",
    aptPkg: "masscan",
    exampleArgs: ["--version"],
  },
  {
    id: "openssl",
    bin: "openssl",
    label: "OpenSSL",
    category: "network",
    purpose: "TLS cipher, certificate chain & handshake inspection",
    versionArgs: ["version"],
    brewPkg: "openssl",
    aptPkg: "openssl",
    exampleArgs: ["version"],
  },
  {
    id: "dig",
    bin: "dig",
    label: "dig",
    category: "recon",
    purpose: "DNS record, SPF/DKIM/DMARC & zone diagnostics",
    versionArgs: ["-v"],
    brewPkg: "bind",
    aptPkg: "dnsutils",
    dnfPkg: "bind-utils",
    exampleArgs: ["+short", "TXT", "example.com"],
  },
  {
    id: "swaks",
    bin: "swaks",
    label: "Swaks",
    category: "network",
    purpose: "SMTP / STARTTLS mail server diagnostic tool",
    versionArgs: ["--version"],
    brewPkg: "swaks",
    aptPkg: "swaks",
    exampleArgs: ["--version"],
  },
  {
    id: "adb",
    bin: "adb",
    label: "Android ADB",
    category: "network",
    purpose: "Android device / emulator bridge for mobile audits",
    versionArgs: ["version"],
    brewPkg: "android-platform-tools",
    aptPkg: "adb",
    wingetId: "Google.PlatformTools",
    exampleArgs: ["devices"],
  },
  {
    id: "docker",
    bin: "docker",
    label: "Docker",
    category: "network",
    purpose: "Isolated lab containers & sandboxed security tool images",
    versionArgs: ["--version"],
    brewPkg: "docker",
    wingetId: "Docker.DockerDesktop",
    exampleArgs: ["ps"],
  },
];

export function getManagedSecurityBinDir(): string {
  return path.join(os.homedir(), ".lightcode4", "bin", "sec");
}

export function getSecuritySearchDirs(): string[] {
  const home = os.homedir();
  const managed = getManagedSecurityBinDir();
  const extraUnix = [
    managed,
    path.join(home, ".lightcode4", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const extraWin = [
    managed,
    path.join(home, ".lightcode4", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "scoop", "shims"),
    path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links"),
  ];
  const envDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const all = [...(process.platform === "win32" ? extraWin : extraUnix), ...envDirs];
  return Array.from(new Set(all));
}

export function buildAugmentedSecurityEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const pathStr = getSecuritySearchDirs().join(path.delimiter);
  return {
    ...process.env,
    PATH: pathStr,
    ...(extra ?? {}),
  };
}

/**
 * Cross-platform binary resolver (macOS, Linux, Windows).
 * Searches `~/.lightcode4/bin/sec`, user Go/Cargo/pipx/Homebrew dirs, and PATH,
 * handling `.exe`/`.cmd`/`.bat` suffixes cleanly on Windows.
 */
export async function resolveSecurityToolBinary(bin: string): Promise<{ path: string; source: "managed" | "system" } | null> {
  const clean = String(bin || "").trim();
  if (!clean) return null;
  const managedDir = path.resolve(getManagedSecurityBinDir());
  const isWin = process.platform === "win32";
  const accessMode = isWin ? fsConstants.F_OK : fsConstants.X_OK;
  const exts = isWin && !/\.[a-z0-9]+$/i.test(clean) ? ["", ".exe", ".cmd", ".bat"] : [""];

  if (clean.includes("/") || clean.includes("\\")) {
    for (const ext of exts) {
      const cand = `${clean}${ext}`;
      try {
        await access(cand, accessMode);
        const st = await stat(cand);
        if (st.isFile()) {
          return {
            path: cand,
            source: path.resolve(cand).startsWith(managedDir) ? "managed" : "system",
          };
        }
      } catch {
        // continue
      }
    }
    return null;
  }

  for (const dir of getSecuritySearchDirs()) {
    for (const ext of exts) {
      const cand = path.join(dir, `${clean}${ext}`);
      try {
        await access(cand, accessMode);
        const st = await stat(cand);
        if (st.isFile()) {
          return {
            path: cand,
            source: path.resolve(cand).startsWith(managedDir) ? "managed" : "system",
          };
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

export async function listCustomSecurityTools(workspaceDir: string): Promise<CustomSecurityTool[]> {
  const filePath = path.join(path.resolve(workspaceDir), ".harness", "security-tools.json");
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as { tools?: CustomSecurityTool[] };
    return Array.isArray(raw.tools) ? raw.tools : [];
  } catch {
    return [];
  }
}

export async function registerCustomSecurityTool(
  workspaceDir: string,
  input: {
    id?: string;
    bin: string;
    label?: string;
    category?: SecurityToolCategory;
    purpose?: string;
    defaultArgs?: string[];
  },
): Promise<CustomSecurityTool> {
  const bin = String(input.bin || "").trim();
  if (!bin || /[;&|`$<>]/.test(bin)) {
    throw new Error("Invalid binary name or path (shell metacharacters are not allowed).");
  }
  const slug = String(input.id || path.basename(bin).replace(/\.[a-z0-9]+$/i, ""))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("Tool id must contain alphanumeric characters.");

  const list = await listCustomSecurityTools(workspaceDir);
  const entry: CustomSecurityTool = {
    id: slug,
    bin,
    label: String(input.label || slug).trim(),
    category: input.category || "custom",
    purpose: String(input.purpose || `External CLI tool (${bin})`).trim(),
    defaultArgs: Array.isArray(input.defaultArgs) ? input.defaultArgs.map(String) : undefined,
    addedAt: new Date().toISOString(),
  };
  const next = list.filter((t) => t.id !== slug);
  next.push(entry);
  const filePath = path.join(path.resolve(workspaceDir), ".harness", "security-tools.json");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify({ tools: next }, null, 2) + "\n", "utf8");
  return entry;
}

export async function deleteCustomSecurityTool(workspaceDir: string, id: string): Promise<boolean> {
  const clean = String(id || "").trim().toLowerCase();
  const list = await listCustomSecurityTools(workspaceDir);
  const next = list.filter((t) => t.id !== clean);
  if (next.length === list.length) return false;
  const filePath = path.join(path.resolve(workspaceDir), ".harness", "security-tools.json");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify({ tools: next }, null, 2) + "\n", "utf8");
  return true;
}

async function readToolVersion(binPath: string, versionArgs: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, versionArgs, {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      encoding: "utf8",
      env: buildAugmentedSecurityEnv(),
    });
    const combined = `${stdout || ""}\n${stderr || ""}`.trim();
    const first = combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
    return first.slice(0, 96) || null;
  } catch {
    return null;
  }
}

export async function getSecurityToolchainStatus(workspaceDir: string): Promise<{
  platform: NodeJS.Platform;
  arch: string;
  managedDir: string;
  installedCount: number;
  totalCount: number;
  packs: typeof SECURITY_TOOL_PACKS;
  tools: SecurityToolStatus[];
}> {
  const customTools = await listCustomSecurityTools(workspaceDir);
  const catalogStatuses = await Promise.all(
    SECURITY_TOOL_CATALOG.map(async (spec): Promise<SecurityToolStatus> => {
      const resolved = await resolveSecurityToolBinary(spec.bin);
      const version = resolved ? await readToolVersion(resolved.path, spec.versionArgs) : null;
      return {
        id: spec.id,
        bin: spec.bin,
        label: spec.label,
        category: spec.category,
        purpose: spec.purpose,
        installed: Boolean(resolved),
        source: resolved ? resolved.source : "none",
        binaryPath: resolved?.path ?? null,
        version,
        installMethod: spec.githubRepo ? "github-release" : "package-manager",
        exampleArgs: spec.exampleArgs,
      };
    }),
  );

  const customStatuses = await Promise.all(
    customTools.map(async (ct): Promise<SecurityToolStatus> => {
      const resolved = await resolveSecurityToolBinary(ct.bin);
      return {
        id: ct.id,
        bin: ct.bin,
        label: ct.label,
        category: ct.category,
        purpose: ct.purpose,
        installed: Boolean(resolved),
        source: resolved ? "custom" : "none",
        binaryPath: resolved?.path ?? null,
        version: null,
        installMethod: "custom",
        custom: true,
        exampleArgs: ct.defaultArgs,
      };
    }),
  );

  const tools = [...catalogStatuses, ...customStatuses];
  return {
    platform: process.platform,
    arch: process.arch,
    managedDir: getManagedSecurityBinDir(),
    installedCount: tools.filter((t) => t.installed).length,
    totalCount: tools.length,
    packs: SECURITY_TOOL_PACKS,
    tools,
  };
}

/** Pick the right GitHub Release asset for the current OS & CPU architecture. */
export function selectReleaseAssetForPlatform(
  assets: Array<{ name: string; browser_download_url: string }>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { name: string; browser_download_url: string } | null {
  const osTokens =
    platform === "darwin"
      ? ["darwin", "macos", "mac", "osx", "apple"]
      : platform === "win32"
        ? ["windows", "win64", "win32", "pc-windows"]
        : ["linux", "unknown-linux"];
  const archTokens =
    arch === "arm64"
      ? ["arm64", "aarch64"]
      : arch === "x64"
        ? ["amd64", "x86_64", "x64", "64bit"]
        : [arch];
  const badExts = /\.(sha256|sha512|sig|asc|deb|rpm|apk|msi|pkg|dmg|sbom|json|txt|md)$/i;

  let best: { asset: { name: string; browser_download_url: string }; score: number } | null = null;
  for (const a of assets) {
    const low = a.name.toLowerCase();
    if (badExts.test(low)) continue;
    if (!osTokens.some((tok) => low.includes(tok))) continue;
    if (!archTokens.some((tok) => low.includes(tok))) continue;
    let score = 10;
    if (low.endsWith(".tar.gz") || low.endsWith(".tgz") || low.endsWith(".zip")) score += 5;
    if (platform === "win32" && (low.endsWith(".zip") || low.endsWith(".exe"))) score += 4;
    if (low.includes("musl")) score -= 1;
    if (!best || score > best.score) best = { asset: a, score };
  }
  return best?.asset ?? null;
}

async function findExecutableRecursive(dir: string, targetBin: string): Promise<string | null> {
  const isWin = process.platform === "win32";
  const want = isWin ? `${targetBin.toLowerCase()}.exe` : targetBin.toLowerCase();
  const wantAlt = targetBin.toLowerCase();
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = await findExecutableRecursive(full, targetBin);
      if (hit) return hit;
    } else {
      const low = e.name.toLowerCase();
      if (low === want || low === wantAlt) return full;
    }
  }
  return null;
}

async function installViaGitHubRelease(
  spec: SecurityToolSpec,
  onProgress?: (p: SecurityToolInstallProgress) => void,
): Promise<{ ok: boolean; binaryPath?: string; error?: string }> {
  if (!spec.githubRepo) return { ok: false, error: "No GitHub release repo configured" };
  onProgress?.({ toolId: spec.id, stage: "checking", message: `Checking latest release for ${spec.githubRepo}…` });
  const resp = await fetch(`https://api.github.com/repos/${spec.githubRepo}/releases/latest`, {
    headers: { "User-Agent": "LightCode4-SecurityToolchain", Accept: "application/vnd.github+json" },
  });
  if (!resp.ok) {
    return { ok: false, error: `GitHub API returned HTTP ${resp.status} for ${spec.githubRepo}` };
  }
  const rel = (await resp.json()) as {
    tag_name?: string;
    assets?: Array<{ name: string; browser_download_url: string }>;
  };
  const asset = selectReleaseAssetForPlatform(rel.assets || []);
  if (!asset) {
    return { ok: false, error: `No prebuilt ${process.platform}/${process.arch} asset found in ${spec.githubRepo} ${rel.tag_name || ""}` };
  }

  const managedDir = getManagedSecurityBinDir();
  await mkdir(managedDir, { recursive: true });
  const tmpDir = path.join(os.tmpdir(), `lc4-sec-${spec.id}-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });

  try {
    onProgress?.({ toolId: spec.id, stage: "downloading", message: `Downloading ${asset.name}…`, percent: 35 });
    const dl = await fetch(asset.browser_download_url, {
      headers: { "User-Agent": "LightCode4-SecurityToolchain" },
    });
    if (!dl.ok) return { ok: false, error: `Download failed (HTTP ${dl.status})` };
    const buf = Buffer.from(await dl.arrayBuffer());
    const archivePath = path.join(tmpDir, asset.name);
    await writeFile(archivePath, buf);

    const low = asset.name.toLowerCase();
    const extractDir = path.join(tmpDir, "out");
    await mkdir(extractDir, { recursive: true });
    onProgress?.({ toolId: spec.id, stage: "extracting", message: `Extracting ${asset.name}…`, percent: 70 });

    if (low.endsWith(".tar.gz") || low.endsWith(".tgz")) {
      await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir], { timeout: 60_000 });
    } else if (low.endsWith(".zip")) {
      if (process.platform === "win32") {
        await execFileAsync(
          "powershell",
          ["-NoProfile", "-Command", `Expand-Archive -Path '${archivePath}' -DestinationPath '${extractDir}' -Force`],
          { timeout: 60_000 },
        );
      } else {
        await execFileAsync("unzip", ["-oq", archivePath, "-d", extractDir], { timeout: 60_000 });
      }
    } else {
      const destName = process.platform === "win32" && !low.endsWith(".exe") ? `${spec.bin}.exe` : spec.bin;
      await copyFile(archivePath, path.join(extractDir, destName));
    }

    const foundBin = await findExecutableRecursive(extractDir, spec.bin);
    if (!foundBin) {
      return { ok: false, error: `Extracted archive did not contain '${spec.bin}' executable.` };
    }
    const destName = process.platform === "win32" ? `${spec.bin}.exe` : spec.bin;
    const destPath = path.join(managedDir, destName);
    await copyFile(foundBin, destPath);
    if (process.platform !== "win32") await chmod(destPath, 0o755);

    onProgress?.({ toolId: spec.id, stage: "verifying", message: `Verifying ${spec.label}…`, percent: 90 });
    const ver = await readToolVersion(destPath, spec.versionArgs);
    onProgress?.({
      toolId: spec.id,
      stage: "done",
      message: `${spec.label} installed${ver ? ` (${ver})` : ""}`,
      percent: 100,
    });
    return { ok: true, binaryPath: destPath };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function installViaPackageManager(
  spec: SecurityToolSpec,
  onProgress?: (p: SecurityToolInstallProgress) => void,
): Promise<{ ok: boolean; binaryPath?: string; error?: string }> {
  const candidates: Array<{ bin: string; args: string[]; label: string }> = [];
  if (process.platform === "darwin") {
    if (spec.brewPkg) candidates.push({ bin: "brew", args: ["install", spec.brewPkg], label: `brew install ${spec.brewPkg}` });
    if (spec.pipPkg) {
      candidates.push({ bin: "pipx", args: ["install", spec.pipPkg], label: `pipx install ${spec.pipPkg}` });
      candidates.push({ bin: "pip3", args: ["install", "--user", spec.pipPkg], label: `pip3 install --user ${spec.pipPkg}` });
    }
    if (spec.goPkg) candidates.push({ bin: "go", args: ["install", spec.goPkg], label: `go install ${spec.goPkg}` });
  } else if (process.platform === "win32") {
    if (spec.wingetId) {
      candidates.push({
        bin: "winget",
        args: ["install", "--id", spec.wingetId, "-e", "--accept-source-agreements", "--accept-package-agreements"],
        label: `winget install ${spec.wingetId}`,
      });
    }
    if (spec.scoopPkg) candidates.push({ bin: "scoop", args: ["install", spec.scoopPkg], label: `scoop install ${spec.scoopPkg}` });
    if (spec.pipPkg) candidates.push({ bin: "pip", args: ["install", "--user", spec.pipPkg], label: `pip install --user ${spec.pipPkg}` });
    if (spec.goPkg) candidates.push({ bin: "go", args: ["install", spec.goPkg], label: `go install ${spec.goPkg}` });
  } else {
    if (spec.pipPkg) {
      candidates.push({ bin: "pipx", args: ["install", spec.pipPkg], label: `pipx install ${spec.pipPkg}` });
      candidates.push({ bin: "pip3", args: ["install", "--user", spec.pipPkg], label: `pip3 install --user ${spec.pipPkg}` });
    }
    if (spec.goPkg) candidates.push({ bin: "go", args: ["install", spec.goPkg], label: `go install ${spec.goPkg}` });
    if (spec.brewPkg) candidates.push({ bin: "brew", args: ["install", spec.brewPkg], label: `brew install ${spec.brewPkg}` });
    if (spec.aptPkg) candidates.push({ bin: "apt-get", args: ["install", "-y", spec.aptPkg], label: `apt-get install -y ${spec.aptPkg}` });
    if (spec.dnfPkg) candidates.push({ bin: "dnf", args: ["install", "-y", spec.dnfPkg], label: `dnf install -y ${spec.dnfPkg}` });
    if (spec.pacmanPkg) candidates.push({ bin: "pacman", args: ["-S", "--noconfirm", spec.pacmanPkg], label: `pacman -S ${spec.pacmanPkg}` });
  }

  for (const c of candidates) {
    const mgr = await resolveSecurityToolBinary(c.bin);
    if (!mgr) continue;
    onProgress?.({ toolId: spec.id, stage: "installing", message: `Running ${c.label}…`, percent: 50 });
    try {
      await execFileAsync(mgr.path, c.args, {
        timeout: 240_000,
        maxBuffer: 8 * 1024 * 1024,
        env: buildAugmentedSecurityEnv(),
      });
      const resolved = await resolveSecurityToolBinary(spec.bin);
      if (resolved) {
        onProgress?.({ toolId: spec.id, stage: "done", message: `${spec.label} ready (${resolved.path})`, percent: 100 });
        return { ok: true, binaryPath: resolved.path };
      }
    } catch {
      // try next package manager
    }
  }
  return {
    ok: false,
    error: `Could not auto-install ${spec.label} on ${process.platform}/${process.arch}. Install manually or register its binary path.`,
  };
}

export async function installSecurityTool(
  toolId: string,
  onProgress?: (p: SecurityToolInstallProgress) => void,
): Promise<{ ok: boolean; toolId: string; binaryPath?: string; error?: string }> {
  const spec = SECURITY_TOOL_CATALOG.find((t) => t.id === toolId || t.bin === toolId);
  if (!spec) {
    const err = `Unknown security tool: ${toolId}`;
    onProgress?.({ toolId, stage: "error", message: err });
    return { ok: false, toolId, error: err };
  }

  if (spec.githubRepo) {
    const gh = await installViaGitHubRelease(spec, onProgress);
    if (gh.ok) return { ok: true, toolId: spec.id, binaryPath: gh.binaryPath };
    // Fall back to OS package manager if GitHub rate-limits or lacks an arch binary
    const pm = await installViaPackageManager(spec, onProgress);
    if (pm.ok) return { ok: true, toolId: spec.id, binaryPath: pm.binaryPath };
    const msg = gh.error || pm.error || `Failed to install ${spec.label}`;
    onProgress?.({ toolId: spec.id, stage: "error", message: msg });
    return { ok: false, toolId: spec.id, error: msg };
  }

  const pm = await installViaPackageManager(spec, onProgress);
  if (pm.ok) return { ok: true, toolId: spec.id, binaryPath: pm.binaryPath };
  onProgress?.({ toolId: spec.id, stage: "error", message: pm.error || `Install failed for ${spec.label}` });
  return { ok: false, toolId: spec.id, error: pm.error };
}

function extractTargetHostsFromArgs(args: string[]): string[] {
  const hosts = new Set<string>();
  for (const raw of args) {
    const token = String(raw || "").trim();
    if (!token || token.startsWith("-")) continue;
    if (/^https?:\/\//i.test(token)) {
      try {
        const u = new URL(token);
        if (u.hostname) hosts.add(u.hostname.toLowerCase());
      } catch {
        // ignore invalid URL
      }
    }
  }
  return Array.from(hosts);
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".localhost");
}

function hostMatchesScope(host: string, allowedHosts: string[]): boolean {
  const h = host.toLowerCase();
  for (const raw of allowedHosts) {
    const rule = String(raw || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0]?.split(":")[0] || "";
    if (!rule) continue;
    if (rule === "*" || h === rule) return true;
    if (rule.startsWith("*.") && (h === rule.slice(2) || h.endsWith(rule.slice(1)))) return true;
  }
  return false;
}

export async function runExternalSecurityTool(opts: {
  workspaceDir: string;
  tool: string;
  args?: string[];
  timeoutMs?: number;
  allowedHosts?: string[];
}): Promise<{
  ok: boolean;
  tool: string;
  binaryPath: string | null;
  args: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  missing?: boolean;
  scopeBlocked?: boolean;
  error?: string;
}> {
  const rawTool = String(opts.tool || "").trim();
  if (!rawTool || /[;&|`$<>\r\n]/.test(rawTool)) {
    return {
      ok: false,
      tool: rawTool,
      binaryPath: null,
      args: [],
      exitCode: -1,
      stdout: "",
      stderr: "",
      durationMs: 0,
      error: "Invalid tool name (shell metacharacters are not allowed).",
    };
  }

  const catalog = SECURITY_TOOL_CATALOG.find((t) => t.id === rawTool || t.bin === rawTool);
  const customList = await listCustomSecurityTools(opts.workspaceDir);
  const custom = customList.find((t) => t.id === rawTool || t.bin === rawTool);
  const binName = catalog?.bin || custom?.bin || rawTool;
  const argv = Array.isArray(opts.args)
    ? opts.args.map(String)
    : (custom?.defaultArgs ?? []);

  // Authorized Scope Gate check when URL targets are passed and allowedHosts is configured
  const allowed = Array.isArray(opts.allowedHosts) ? opts.allowedHosts.filter(Boolean) : [];
  if (allowed.length > 0) {
    const targetHosts = extractTargetHostsFromArgs(argv);
    for (const h of targetHosts) {
      if (!isLoopbackHost(h) && !hostMatchesScope(h, allowed)) {
        return {
          ok: false,
          tool: binName,
          binaryPath: null,
          args: argv,
          exitCode: -1,
          stdout: "",
          stderr: "",
          durationMs: 0,
          scopeBlocked: true,
          error: `Scope gate blocked target host '${h}'. Add '${h}' to Authorized Scope before running external scans.`,
        };
      }
    }
  }

  const resolved = await resolveSecurityToolBinary(binName);
  if (!resolved) {
    return {
      ok: false,
      tool: binName,
      binaryPath: null,
      args: argv,
      exitCode: -1,
      stdout: "",
      stderr: "",
      durationMs: 0,
      missing: true,
      error: `'${binName}' is not installed. Click Install in the External Toolchain panel or register its binary path.`,
    };
  }

  const started = Date.now();
  const timeoutMs = Math.max(2_000, Math.min(300_000, Number(opts.timeoutMs) || 60_000));
  try {
    const { stdout, stderr } = await execFileAsync(resolved.path, argv, {
      cwd: path.resolve(opts.workspaceDir),
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
      env: buildAugmentedSecurityEnv(),
    });
    return {
      ok: true,
      tool: binName,
      binaryPath: resolved.path,
      args: argv,
      exitCode: 0,
      stdout: String(stdout ?? "").slice(0, 64_000),
      stderr: String(stderr ?? "").slice(0, 16_000),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      tool: binName,
      binaryPath: resolved.path,
      args: argv,
      exitCode: typeof e.code === "number" ? e.code : -1,
      stdout: String(e.stdout ?? "").slice(0, 64_000),
      stderr: (String(e.stderr ?? "") || String(e.message ?? "")).slice(0, 16_000),
      durationMs: Date.now() - started,
      error: e.message ? String(e.message).slice(0, 300) : "Command exited with non-zero status",
    };
  }
}

export function isBinaryPresentSync(filePath: string): boolean {
  return existsSync(filePath);
}
