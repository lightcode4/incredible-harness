import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

// ── Types ────────────────────────────────────────────────────────

export type EnvKind = "local" | "remote";

/**
 * Capability levels:
 *   - "yes"      → fully functional natively (built-in Python/TS engine or binary present)
 *   - "boosted"  → native engine works, AND external booster binary is installed (e.g. hashcat + python)
 *   - "partial"  → native engine works, but needs root or OS restriction applies
 *   - "no"       → physically impossible or unsupported on this OS (e.g. monitor mode on macOS)
 */
export type CapabilityLevel = "yes" | "boosted" | "partial" | "no";

export interface Capability {
  id: string;
  label: string;
  level: CapabilityLevel;
  detail: string;
  engine: "native-python" | "native-ts" | "binary" | "mixed";
  requires?: string[];
  found?: string[];
  metric?: string;
}

export interface EnvironmentSpec {
  id: string;
  label: string;
  kind: EnvKind;
  host?: string;
  port?: number;
  identity?: string;
  workDir?: string;
  notes?: string;
}

export interface EnvironmentProbeResult {
  id: string;
  label: string;
  kind: EnvKind;
  online: boolean;
  os: string;
  arch: string;
  isRoot: boolean;
  capabilities: Capability[];
  score: number;
  error?: string;
  probedAt: number;
}

// ── Capability catalog (Native engines + optional external boosters) ──

interface CapDef {
  id: string;
  label: string;
  engine: "native-python" | "native-ts" | "binary";
  /** Optional external booster binaries that supercharge this native capability */
  boosters: string[];
  needsRoot?: boolean;
  linuxOnly?: boolean;
  missingNote: string;
}

const CAPABILITIES: CapDef[] = [
  // ── Hash / Crypto ──────────────────────────────────────────────
  { id: "hashcrack", label: "GPU/CPU hashcrack (md5/sha1/sha256/...)", engine: "native-python", boosters: ["hashcat", "john"], missingNote: "Python hashlib ready (hashcat optional booster)" },
  { id: "hashcrack-ntlm", label: "NTLM hashcrack", engine: "native-python", boosters: ["hashcat"], missingNote: "Python md4 via hashlib.new ready" },

  // ── Network Recon ──────────────────────────────────────────────
  { id: "portscan-fast", label: "Port scan (connect/syn)", engine: "native-ts", boosters: ["nmap", "masscan"], missingNote: "TypeScript net socket scanner ready (nmap optional booster)" },
  { id: "portscan-full", label: "Full port scan + service detection", engine: "native-ts", boosters: ["nmap"], missingNote: "TypeScript reconPortScan + nmap NSE ready" },
  { id: "dns-enum", label: "DNS enumeration (A/AAAA/MX/TXT/NS/SOA)", engine: "native-python", boosters: ["dig", "dnsx"], missingNote: "Python dns_scanner + crt.sh subdomain ready" },
  { id: "dns-zone-xfer", label: "DNS zone transfer test", engine: "native-python", boosters: ["dig"], missingNote: "Python dns_zone_transfer ready" },
  { id: "subdomain", label: "Subdomain enum (crt.sh + brute)", engine: "native-python", boosters: ["subfinder", "httpx", "dnsx"], missingNote: "Python reconCrtsh + reconBruteSubdomains ready" },
  { id: "http-probe", label: "HTTP probe & tech fingerprint", engine: "native-python", boosters: ["httpx", "nuclei"], missingNote: "Python reconHttpProbe + fullRecon ready" },
  { id: "ssl-scan", label: "SSL/TLS cert info + cipher scan + vuln check", engine: "native-ts", boosters: ["openssl", "testssl.sh"], missingNote: "TypeScript sslCertInfo/sslScanCiphers/sslCheckVulns/sslGrade ready" },
  { id: "waf-detect", label: "WAF detection & fingerprinting", engine: "native-ts", boosters: ["wafw00f"], missingNote: "TypeScript wafDetect + wafListSignatures ready" },

  // ── Web App Testing ────────────────────────────────────────────
  { id: "web-fuzz", label: "Web fuzz & dir scan (ffuf-style)", engine: "native-python", boosters: ["ffuf", "gobuster", "feroxbuster"], missingNote: "Python dirfuzz/dirFuzzRecursive/checkGitExposure/checkEnvExposure ready" },
  { id: "web-vuln-scan", label: "Web vuln scan (SQLi/XSS/LFI/RCE/SSRF/...)", engine: "native-python", boosters: ["nuclei", "sqlmap"], missingNote: "Python webScan* family + vuln_scanner ready" },
  { id: "api-fuzz", label: "API fuzzing (OpenAPI/GraphQL/REST)", engine: "native-python", boosters: ["schemathesis"], missingNote: "Python api_fuzzer_assist ready" },
  { id: "cms-detect", label: "CMS detection + plugin enum (WP/Joomla/Drupal/...)", engine: "native-python", boosters: ["wpscan", "cmseek"], missingNote: "Python cmsDetect + cmsListPlugins ready" },
  { id: "cloud-enum", label: "Cloud bucket/asset enum (AWS/Azure/GCP)", engine: "native-python", boosters: ["cloud_enum"], missingNote: "Python cloudEnumAws/Azure/Gcp/Discover + cloudStorageCheck ready" },
  { id: "subdomain-takeover", label: "Subdomain takeover check", engine: "native-ts", boosters: ["subzy"], missingNote: "TypeScript subtakeCheck/scan/resolve ready" },

  // ── Exploit & Post-Exploit ────────────────────────────────────
  { id: "exploit-db", label: "ExploitDB search + PoC fetch", engine: "native-python", boosters: ["searchsploit"], missingNote: "Python exploitDbSearch/Lookup/CVE/SearchCve ready" },
  { id: "metasploit", label: "Metasploit module orchestration", engine: "native-python", boosters: ["msfconsole"], missingNote: "Python metasploit_assist ready" },
  { id: "post-exploit", label: "Post-exploit enumeration (enum4linux/smb/snmp/...)", engine: "native-python", boosters: ["enum4linux", "ldapdomaindump"], missingNote: "Python post_exploit_assist + smbScan/snmpScan ready" },

  // ── C2 & Implant ──────────────────────────────────────────────
  { id: "c2", label: "C2 simulator (Sliver/Mythic/Cobalt profile)", engine: "native-python", boosters: ["sliver", "sliver-server"], missingNote: "Python c2_assist (generate/detect/encode/timeline) ready" },
  { id: "c2-implant", label: "Generate implant artifacts", engine: "native-python", boosters: ["sliver"], missingNote: "Python generateImplant ready" },

  // ── Wireless (Linux-only, root) ───────────────────────────────
  { id: "wireless-mon", label: "Wireless monitor mode", engine: "binary", boosters: ["airmon-ng", "iw"], needsRoot: true, linuxOnly: true, missingNote: "Requires Linux + root + aircrack-ng" },
  { id: "wireless-deauth", label: "Wireless deauth / disassoc", engine: "binary", boosters: ["aireplay-ng"], needsRoot: true, linuxOnly: true, missingNote: "Requires Linux + root + aireplay-ng" },
  { id: "wireless-evil", label: "Evil twin AP (hostapd + dnsmasq)", engine: "binary", boosters: ["hostapd", "dnsmasq"], needsRoot: true, linuxOnly: true, missingNote: "Requires Linux + root + hostapd" },

  // ── Mobile / Android ──────────────────────────────────────────
  { id: "mobile-analyze", label: "Mobile APK static/dynamic analysis", engine: "binary", boosters: ["adb", "apktool", "frida"], missingNote: "adb/apktool binary needed (frida optional)" },
  { id: "android-farm", label: "Android emulator farm orchestration", engine: "native-python", boosters: ["adb", "emulator"], missingNote: "Python android-emulator-farm ready (adb required)" },
  { id: "qa-farm", label: "QA Farm — Appium/Selenium test bundle", engine: "native-python", boosters: ["appium", "adb"], missingNote: "Python qa_emulator_farm ready" },

  // ── PCAP / Network Forensics ──────────────────────────────────
  { id: "pcap", label: "PCAP analysis (Zeek/tshark style)", engine: "native-python", boosters: ["tcpdump", "tshark", "zeek"], missingNote: "Python pcap_analyser ready (tcpdump optional)" },
  { id: "net-analyser", label: "Network traffic analysis & anomaly detection", engine: "native-python", boosters: ["zeek", "suricata"], missingNote: "Python net_analyser ready" },

  // ── Docker / Container Security ───────────────────────────────
  { id: "docker-audit", label: "Dockerfile + Compose security audit", engine: "native-python", boosters: ["docker", "hadolint", "trivy"], missingNote: "Python dockersec ready (docker/hadolint optional)" },

  // ── Dependency / Supply Chain ─────────────────────────────────
  { id: "deps-check", label: "Dependency vulnerability scan (npm/pip/gem/...)", engine: "native-python", boosters: ["snyk", "trivy", "grype"], missingNote: "Python depscheck_assist ready (snyk optional)" },

  // ── Log / SIEM Analysis ───────────────────────────────────────
  { id: "log-analysis", label: "Log parsing (Apache/auth/custom regex)", engine: "native-python", boosters: ["jq"], missingNote: "Python logparser_assist ready" },

  // ── MITM / Proxy ──────────────────────────────────────────────
  { id: "mitm", label: "MITM proxy + traffic interception", engine: "native-python", boosters: ["mitmproxy", "bettercap"], missingNote: "Python mitm_assist ready" },

  // ── Phishing / Social Eng ─────────────────────────────────────
  { id: "phishing", label: "Phishing template render + campaign mgmt", engine: "native-python", boosters: ["go-phish"], missingNote: "Python phish_assist (render/targets/metrics/templates) ready" },
  { id: "social-eng", label: "Social engineering template engine", engine: "native-ts", boosters: [], missingNote: "TypeScript socialEngListTemplates/Render ready" },

  // ── LLM Red-Team / Jailbreak ──────────────────────────────────
  { id: "llm-redteam", label: "LLM jailbreak/injection/prompt attack battery", engine: "native-python", boosters: [], missingNote: "Python llm_redteam_assist + jailbreak_assist ready" },
  { id: "jailbreak", label: "Jailbreak variant generation + scoring", engine: "native-python", boosters: [], missingNote: "Python jailbreakGenerateVariants/Score/Battery ready" },

  // ── Bug Bounty Workflow ───────────────────────────────────────
  { id: "bugbounty", label: "Bug bounty workflow (scope/parse/report/CVSS)", engine: "native-python", boosters: [], missingNote: "Python bugbounty_assist ready" },

  // ── Breach / OSINT ────────────────────────────────────────────
  { id: "breach-check", label: "HIBP breach check + password strength", engine: "native-python", boosters: [], missingNote: "Python breachcheck_assist ready" },
  { id: "osint", label: "OSINT (email/username/domain enumeration)", engine: "native-python", boosters: ["sherlock", "social-analyzer"], missingNote: "Python osintEmail/Username/Domain ready" },

  // ── Core Runtime ──────────────────────────────────────────────
  { id: "python-bridge", label: "Python 3 core engine", engine: "native-python", boosters: ["python3", "python"], missingNote: "Python 3 runtime" },
];

// ── Low-level runners ───────────────────────────────────────────

async function whichLocal(bin: string): Promise<string | null> {
  if (bin.includes("/") || bin.includes("\\")) return existsSync(bin) ? bin : null;
  const isWin = process.platform === "win32";
  const envDirs = (process.env.PATH ?? "").split(isWin ? ";" : ":").filter(Boolean);
  const extraDirs = isWin
    ? []
    : ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local", "bin"), "/usr/bin", "/bin"];
  const dirs = Array.from(new Set([...envDirs, ...extraDirs]));
  const exts = isWin ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

async function runLocal(cmd: string, args: string[], timeoutMs = 8000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    });
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") || String(e.message ?? "") };
  }
}

async function runRemote(spec: EnvironmentSpec, cmd: string, args: string[] = [], timeoutMs = 15000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  if (!spec.host || spec.host.trim().startsWith("-")) return { ok: false, stdout: "", stderr: "invalid or missing remote host" };
  const target = spec.host.trim();
  const sshBase = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=8"];
  if (spec.port) sshBase.push("-p", String(spec.port));
  if (spec.identity) sshBase.push("-i", spec.identity);
  const remoteCmd = [cmd, ...args].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
  return runLocal("ssh", [...sshBase, "--", target, remoteCmd], timeoutMs);
}

// ── Probes ──────────────────────────────────────────────────────

async function probeEnvironment(spec: EnvironmentSpec): Promise<EnvironmentProbeResult> {
  const base: EnvironmentProbeResult = {
    id: spec.id,
    label: spec.label,
    kind: spec.kind,
    online: spec.kind === "local",
    os: process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux",
    arch: process.arch,
    isRoot: typeof process.getuid === "function" ? process.getuid() === 0 : false,
    capabilities: [],
    score: 0,
    probedAt: Date.now(),
  };

  const runner = spec.kind === "local"
    ? (cmd: string, args: string[] = []) => runLocal(cmd, args)
    : (cmd: string, args: string[] = []) => runRemote(spec, cmd, args);

  if (spec.kind === "remote") {
    const ping = await runner("uname", ["-sm"]);
    if (!ping.ok) {
      base.online = false;
      base.error = `unreachable: ${ping.stderr.slice(0, 160)}`;
      return base;
    }
    base.online = true;
    const parts = ping.stdout.trim().split(/\s+/);
    base.os = parts[0] ?? "unknown";
    if (parts[1]) base.arch = parts[1];
    const uidRes = await runner("id", ["-u"]);
    base.isRoot = uidRes.ok && uidRes.stdout.trim() === "0";
  }

  const isLinux = base.os.toLowerCase().includes("linux");

  // Batch remote booster checks into a single SSH round-trip instead of ~50 sequential connections
  const remoteBinMap = new Map<string, string>();
  if (spec.kind === "remote") {
    const uniqueBins = Array.from(new Set(CAPABILITIES.flatMap((c) => c.boosters))).filter((b) => /^[a-zA-Z0-9._+-]+$/.test(b));
    if (uniqueBins.length > 0) {
      const script = `for b in ${uniqueBins.join(" ")}; do p=$(command -v "$b" 2>/dev/null); [ -n "$p" ] && printf '%s=%s\\n' "$b" "$p"; done`;
      const batch = await runner("sh", ["-c", script]);
      for (const line of batch.stdout.split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) remoteBinMap.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
      }
    }
  }

  const results: Capability[] = [];
  for (const cap of CAPABILITIES) {
    const found: string[] = [];
    if (spec.kind === "local") {
      // Pure in-process PATH check — works on macOS, Linux, AND Windows with no shell.
      for (const b of cap.boosters) {
        const p = await whichLocal(b);
        if (p) found.push(p);
      }
    } else {
      for (const b of cap.boosters) {
        const p = remoteBinMap.get(b);
        if (p) found.push(p);
      }
    }

    let level: CapabilityLevel;
    let detail: string;

    if (cap.linuxOnly && !isLinux) {
      level = "no";
      detail = `Requires Linux kernel + root (not supported on ${base.os})`;
    } else if (cap.needsRoot && !base.isRoot && cap.linuxOnly) {
      level = "no";
      detail = `Requires Linux root + wireless hardware`;
    } else if (found.length > 0) {
      level = "boosted";
      detail = `Native engine + booster installed: ${found.join(", ")}`;
    } else if (cap.engine === "native-python" || cap.engine === "native-ts") {
      level = "yes";
      detail = `Ready offline (Zero-dependency built-in engine)`;
    } else {
      level = "partial";
      detail = cap.missingNote;
    }

    let metric: string | undefined;
    if (cap.id === "hashcrack") {
      const smi = await runner("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader"]);
      if (smi.ok && smi.stdout.trim()) metric = smi.stdout.trim().split("\n")[0];
    }

    results.push({
      id: cap.id,
      label: cap.label,
      level,
      detail,
      engine: cap.engine,
      requires: cap.boosters,
      found,
      metric,
    });
  }

  base.capabilities = results;
  const scorePoints = results.reduce((acc, r) => {
    if (r.level === "boosted" || r.level === "yes") return acc + 1;
    if (r.level === "partial") return acc + 0.5;
    return acc;
  }, 0);
  base.score = results.length ? scorePoints / results.length : 0;
  return base;
}

// ── Registry ────────────────────────────────────────────────────

export class EnvironmentRegistry {
  private specs: EnvironmentSpec[];

  constructor(specs: EnvironmentSpec[]) {
    this.specs = specs.length ? specs : [{ id: "local", label: "Local (this machine)", kind: "local" }];
  }

  list(): EnvironmentSpec[] { return this.specs; }

  get(id: string): EnvironmentSpec | undefined { return this.specs.find((s) => s.id === id); }

  async probeAll(): Promise<EnvironmentProbeResult[]> {
    return Promise.all(this.specs.map((s) => probeEnvironment(s)));
  }

  async probe(id: string): Promise<EnvironmentProbeResult> {
    const spec = this.get(id);
    if (!spec) throw new Error(`unknown environment: ${id}`);
    return probeEnvironment(spec);
  }

  async exec(id: string, cmd: string, args: string[] = [], timeoutMs = 30_000): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
    const spec = this.get(id);
    if (!spec) return { ok: false, stdout: "", stderr: `unknown environment: ${id}`, code: -1 };
    if (spec.kind === "local") {
      const r = await runLocal(cmd, args, timeoutMs);
      return { ...r, code: r.ok ? 0 : 1 };
    }
    const r = await runRemote(spec, cmd, args, timeoutMs + 10_000);
    return { ...r, code: r.ok ? 0 : 1 };
  }

  async gpuHashcat(hashFile: string, wordlist: string, extraArgs: string[] = [], envId?: string): Promise<{ ok: boolean; stdout: string; stderr: string; env: string }> {
    const target = envId ?? this.specs.find((s) => s.id !== "local" && s.host)?.id ?? "local";
    const r = await this.exec(target, "hashcat", [hashFile, wordlist, ...extraArgs], 300_000);
    return { ok: r.ok, stdout: r.stdout, stderr: r.stderr, env: target };
  }
}
