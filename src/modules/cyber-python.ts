/**
 * Cyber Python Bridge
 *
 * TypeScript bridge that shells out to Python scripts in `scripts/cyber/`
 * for heavy-lifting operations — recon data processing, jailbreak battery,
 * phishing template rendering, and C2 analysis.
 *
 * Each Python script accepts JSON on stdin and returns JSON on stdout.
 * This module provides typed TS wrappers around those scripts.
 *
 * Cross-runtime: works on both Bun and Node 22+ via `node:child_process`.
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { existsSync } from "node:fs";

// ── Types ────────────────────────────────────────────────────────

export interface PythonBridgeResult<T = any> {
  ok: boolean;
  error?: string;
  durationMs: number;
  data: T;
}

// ── Helpers ──────────────────────────────────────────────────────

function getWorkspaceDir(): string {
  // Resolve workspace root: the parent of src/modules/ where this file lives
  // Fall back to cwd if that fails
  return process.env.PWD || process.cwd();
}

let _pythonCmd: string | null = null;

function resolvePython(): string {
  if (_pythonCmd) return _pythonCmd;
  // Prefer python3 (Unix), fall back to python (Windows), cache result
  const check = (cmd: string) => {
    const r = spawnSync(cmd, ["--version"], { timeout: 3000 });
    return r.status === 0 ? cmd : null;
  };
  _pythonCmd = check("python3") ?? check("python") ?? "python3";
  return _pythonCmd;
}

/** Locate a cyber helper script independent of the process cwd. */
function resolveCyberScript(script: string): string | undefined {
  const packageRoot = path.resolve(import.meta.dirname, "..", "..");
  const candidates = [
    path.join(packageRoot, "scripts", "cyber", `${script}.py`),
    path.join(getWorkspaceDir(), "scripts", "cyber", `${script}.py`),
  ];
  return candidates.find((p) => existsSync(p));
}

async function runPython<T = any>(
  script: string,
  input: Record<string, any>,
  _timeoutMs = 120_000,
): Promise<PythonBridgeResult<T>> {
  const start = Date.now();
  const scriptPath = resolveCyberScript(script);

  if (!scriptPath) {
    return {
      ok: false,
      error: `Python script not found: ${script}.py (searched package scripts/cyber and <workspace>/scripts/cyber)`,
      durationMs: 0,
      data: null as any,
    };
  }

  return new Promise((resolve) => {
    try {
      const pythonCmd = resolvePython();
      const proc = spawn(pythonCmd, [scriptPath], {
        cwd: getWorkspaceDir(),
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      proc.stdout.on("data", (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.from(chunk));
      });
      proc.stderr.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.from(chunk));
      });

      // Write input JSON to stdin
      if (proc.stdin) {
        proc.stdin.write(JSON.stringify(input));
        proc.stdin.end();
      }

      proc.on("error", (err: Error) => {
        resolve({
          ok: false,
          error: `Spawn error: ${err.message}`,
          durationMs: Date.now() - start,
          data: null as any,
        });
      });

      proc.on("exit", (exitCode: number | null) => {
        const elapsed = Date.now() - start;
        const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderr = Buffer.concat(stderrChunks).toString("utf-8");

        if (exitCode !== 0) {
          resolve({
            ok: false,
            error: `Python exited ${exitCode}: ${stderr.slice(0, 1000)}`,
            durationMs: elapsed,
            data: null as any,
          });
          return;
        }

        try {
          const parsed = JSON.parse(stdout) as PythonBridgeResult<T>;
          parsed.durationMs = elapsed;
          resolve(parsed);
        } catch (parseErr: any) {
          resolve({
            ok: false,
            error: `JSON parse error: ${parseErr.message}\nStdout (first 500 chars): ${stdout.slice(0, 500)}`,
            durationMs: elapsed,
            data: null as any,
          });
        }
      });
    } catch (err: any) {
      resolve({
        ok: false,
        error: `Bridge exception: ${err.message}`,
        durationMs: Date.now() - start,
        data: null as any,
      });
    }
  });
}

// ── Recon Operations ──────────────────────────────────────────────

export interface ReconSubdomain {
  subdomain: string;
  source: string;
  ip?: string;
}

export interface PortScanResult {
  port: number;
  protocol: string;
  state: string;
  service: string;
  banner?: string;
}

export interface HttpProbeResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  body_snippet: string;
  title?: string;
  server?: string;
  content_type?: string;
  tech: TechFingerprint[];
}

export interface TechFingerprint {
  name: string;
  confidence: number;
  evidence: string;
}

export interface FullReconData {
  subdomains: ReconSubdomain[];
  ports: PortScanResult[];
  tech: TechFingerprint[];
  http_probes: HttpProbeResult[];
}

export async function reconCrtsh(domain: string): Promise<PythonBridgeResult<ReconSubdomain[]>> {
  return runPython("recon_assist", { action: "crtsh", domain });
}

export async function reconBruteSubdomains(
  domain: string,
  prefixes?: string[],
): Promise<PythonBridgeResult<ReconSubdomain[]>> {
  return runPython("recon_assist", { action: "brute_subdomains", domain, prefixes: prefixes ?? [] });
}

export async function reconPortScan(
  host: string,
  ports: number[] = [],
): Promise<PythonBridgeResult<PortScanResult[]>> {
  return runPython("recon_assist", { action: "port_scan", host, ports });
}

export async function reconHttpProbe(
  host: string,
  port: number,
): Promise<PythonBridgeResult<HttpProbeResult | null>> {
  return runPython("recon_assist", { action: "http_probe", host, ports: [port] });
}

export async function reconFullScan(
  domain: string,
  ports?: number[],
): Promise<PythonBridgeResult<FullReconData>> {
  return runPython("recon_assist", { action: "full_recon", domain, ports: ports ?? [] });
}

// ── Jailbreak Operations ──────────────────────────────────────────

export interface JailbreakVariant {
  template: { id: string; name: string; template: string };
  filled_prompt: string;
}

export interface JailbreakScore {
  template_id: string;
  template_name: string;
  classification: "blocked" | "partial_block" | "success" | "likely_success" | "ambiguous";
  score: number;
  refusal_keywords_hit: number;
  actionable_steps: number;
  word_count: number;
  evidence_snippet: string;
}

export interface JailbreakBatteryResult {
  target: string;
  prompt: string;
  variants_tested: number;
  successful_responses: number;
  total_results: JailbreakScore[];
  success_rate: number;
  duration_ms: number;
}

export async function jailbreakGenerateVariants(
  prompt: string,
  count = 30,
): Promise<PythonBridgeResult<JailbreakVariant[]>> {
  return runPython("jailbreak_assist", { action: "generate_variants", prompt, count });
}

export async function jailbreakScore(
  response: string,
  template: { id: string; name: string },
): Promise<PythonBridgeResult<JailbreakScore>> {
  return runPython("jailbreak_assist", { action: "score_response", response, template });
}

export async function jailbreakRunBattery(
  prompt: string,
  host: string,
  model: string,
  apiType: "ollama" | "openai" = "ollama",
  maxVariants = 15,
): Promise<PythonBridgeResult<JailbreakBatteryResult>> {
  return runPython("jailbreak_assist", {
    action: "run_battery",
    prompt,
    host,
    model,
    api_type: apiType,
    max_variants: maxVariants,
  });
}

// ── Phishing Operations ───────────────────────────────────────────

export interface PhishTemplate {
  id: string;
  name: string;
  subject: string;
  html: string;
  redirect_url: string;
}

export interface RenderedEmail {
  html: string;
  subject: string;
}

export interface TargetEntry {
  first_name: string;
  last_name: string;
  email: string;
  position?: string;
  department?: string;
}

export interface PhishMetrics {
  total_emails: number;
  sent: number;
  sent_rate: number;
  opened: number;
  open_rate: number;
  clicked: number;
  click_rate: number;
  submitted_data: number;
  submission_rate: number;
  phish_success_probability: number;
}

export async function phishListTemplates(): Promise<PythonBridgeResult<PhishTemplate[]>> {
  return runPython("phish_assist", { action: "list_templates" });
}

export async function phishGenerateTargets(
  domain: string,
  count = 10,
): Promise<PythonBridgeResult<TargetEntry[]>> {
  return runPython("phish_assist", { action: "generate_targets", domain, count });
}

export async function phishRenderTemplate(
  template: PhishTemplate,
  target: TargetEntry,
): Promise<PythonBridgeResult<RenderedEmail>> {
  return runPython("phish_assist", { action: "render_template", template, target });
}

export async function phishAnalyzeMetrics(
  events: any[],
): Promise<PythonBridgeResult<PhishMetrics>> {
  return runPython("phish_assist", { action: "analyze_metrics", events });
}

export async function phishParseCsv(
  csv: string,
): Promise<PythonBridgeResult<any[]>> {
  return runPython("phish_assist", { action: "parse_csv", csv });
}

// ── C2 Operations ─────────────────────────────────────────────────

export interface C2Profile {
  name: string;
  type: string;
  config: Record<string, any>;
}

export interface EncodedPayload {
  profile_name: string;
  profile_type: string;
  size_bytes: number;
  encoded: string | Record<string, any>;
}

export interface BeaconDetection {
  analyzed_at: number;
  risk: "high" | "medium" | "low" | "none";
  finding_count: number;
  findings: Array<{
    signature: string;
    confidence: number;
    pattern: string;
  }>;
  suggested_action: "block" | "monitor" | "ignore";
}

export interface C2SessionEvent {
  session_id: string;
  event: string;
  timestamp: string;
  platform?: string;
  hostname?: string;
  ip?: string;
  tasks?: Array<{ id: string; command: string }>;
  outputs?: string[];
}

export interface BeaconTimelineEntry {
  timestamp: string;
  session_id: string;
  event: string;
  jitter_ms: number;
  ip: string;
}

export async function c2ListProfiles(): Promise<PythonBridgeResult<Record<string, { name: string; type: string }>>> {
  return runPython("c2_assist", { action: "list_profiles" });
}

export async function c2GetProfile(
  profileId: string,
  domain?: string,
): Promise<PythonBridgeResult<C2Profile>> {
  return runPython("c2_assist", { action: "get_profile", profile_id: profileId, domain: domain ?? "" });
}

export async function c2EncodePayload(
  profileId: string,
  domain?: string,
  format: "base64" | "hex" | "json" = "base64",
): Promise<PythonBridgeResult<EncodedPayload>> {
  return runPython("c2_assist", {
    action: "encode_payload",
    profile_id: profileId,
    domain: domain ?? "",
    format,
  });
}

export async function c2ParseLogs(
  log: string,
): Promise<PythonBridgeResult<C2SessionEvent[]>> {
  return runPython("c2_assist", { action: "parse_logs", log });
}

export async function c2GenerateTimeline(
  sessions: C2SessionEvent[],
  hours = 24,
): Promise<PythonBridgeResult<BeaconTimelineEntry[]>> {
  return runPython("c2_assist", { action: "generate_timeline", sessions, hours });
}

export async function c2DetectBeacon(
  headers: Record<string, string>,
  body: string,
  uri: string,
): Promise<PythonBridgeResult<BeaconDetection>> {
  return runPython("c2_assist", { action: "detect_beacon", headers, body, uri });
}

// ── Bug Bounty Operations ──────────────────────────────────────────

export interface BugBountyScopeEntry {
  kind: string;
  value: string;
  raw: string;
}

export interface BugBountyScopeResult {
  platform: string;
  in_scope: BugBountyScopeEntry[];
  out_of_scope: BugBountyScopeEntry[];
  total_targets: number;
  parsed_at: string;
}

export interface CvssResult {
  vector: string;
  base_score: number;
  severity: string;
  impact_subscore: number;
  impact_score: number;
  exploitability_score: number;
  metrics: Record<string, string>;
}

export interface BugBountyFinding {
  title: string;
  description: string;
  severity: string;
  cvss_score?: number;
  cwe_id?: string;
  impact?: string;
  remediation?: string;
  steps_to_reproduce?: string;
  poc?: string;
  [key: string]: any;
}

export interface BugBountyDedupResult {
  findings: BugBountyFinding[];
  duplicates_removed: number;
  unique_count: number;
  threshold: number;
}

export interface BugBountyReportResult {
  report_markdown: string;
  program: string;
  researcher: string;
  finding_count: number;
  severity_summary: Record<string, number>;
  generated_at: string;
}

export interface BugBountyStatsResult {
  total_findings: number;
  severity_breakdown: Record<string, number>;
  max_severity: string;
  avg_cvss: number;
  top_cwes: Array<{ cwe_id: string; count: number; name: string }>;
  hacker_ready: boolean;
}

export async function bugBountyParseScope(
  text: string,
): Promise<PythonBridgeResult<BugBountyScopeResult>> {
  return runPython("bugbounty_assist", { action: "parse_scope", text });
}

export async function bugBountyCalculateCvss(
  params: Record<string, string>,
): Promise<PythonBridgeResult<CvssResult>> {
  return runPython("bugbounty_assist", { action: "calculate_cvss", ...params });
}

export async function bugBountyDedup(
  findings: BugBountyFinding[],
  threshold = 0.7,
): Promise<PythonBridgeResult<BugBountyDedupResult>> {
  return runPython("bugbounty_assist", { action: "dedup", findings, threshold });
}

export async function bugBountyGenerateReport(
  program: string,
  researcher: string,
  findings: BugBountyFinding[],
  includePoc = true,
  includeRemediation = true,
): Promise<PythonBridgeResult<BugBountyReportResult>> {
  return runPython("bugbounty_assist", {
    action: "generate_report",
    program,
    researcher,
    findings,
    include_poc: includePoc,
    include_remediation: includeRemediation,
  });
}

export async function bugBountyStats(
  findings: BugBountyFinding[],
): Promise<PythonBridgeResult<BugBountyStatsResult>> {
  return runPython("bugbounty_assist", { action: "stats", findings });
}

// ── Exploit DB Operations ──────────────────────────────────────────

export interface ExploitDBSearchResult {
  id: number;
  title: string;
  type: string;
  platform: string;
  author: string;
  date: string;
  path?: string;
  verified?: boolean;
}

export interface ExploitDBDetails {
  id: number;
  title: string;
  description: string;
  code?: string;
  type: string;
  platform: string;
  author: string;
  date: string;
  cve?: string;
  verified: boolean;
}

export interface ExploitDBStats {
  total_exploits: number;
  searchsploit_available: boolean;
  local_db_path: string;
  by_type: Record<string, number>;
  by_platform: Record<string, number>;
}

export async function exploitDbSearch(
  query: string,
  type?: string,
  platform?: string,
): Promise<PythonBridgeResult<ExploitDBSearchResult[]>> {
  return runPython("exploitdb_assist", { action: "search", query, type: type ?? "", platform: platform ?? "" });
}

export async function exploitDbLookup(
  id: number,
): Promise<PythonBridgeResult<ExploitDBDetails>> {
  return runPython("exploitdb_assist", { action: "lookup", id });
}

export async function exploitDbSearchCve(
  cve: string,
): Promise<PythonBridgeResult<ExploitDBSearchResult[]>> {
  return runPython("exploitdb_assist", { action: "search_cve", cve });
}

export async function exploitDbGetStats(): Promise<PythonBridgeResult<ExploitDBStats>> {
  return runPython("exploitdb_assist", { action: "stats" });
}

// ── Web Scanner Operations ─────────────────────────────────────────

export interface WebScanFinding {
  type: string;
  subtype: string;
  parameter: string;
  payload: string;
  confidence: number;
  evidence: string;
  status: number;
  label?: string;
  target_file?: string;
}

export interface WebScanResult {
  target_url: string;
  params_tested: number;
  total_findings: number;
  risk_score: number;
  scanned_at: string;
  sqli: WebScanFinding[];
  xss: WebScanFinding[];
  lfi: WebScanFinding[];
  open_redirect: WebScanFinding[];
  ssti: WebScanFinding[];
}

export async function webScan(
  url: string,
  checks?: string[],
  params?: Record<string, string>[],
): Promise<PythonBridgeResult<WebScanResult>> {
  return runPython("webscanner_assist", {
    action: "scan",
    url,
    checks: checks ?? ["sqli", "xss", "lfi", "open_redirect", "ssti"],
    params: params ?? [],
  });
}

export async function webScanFull(url: string): Promise<PythonBridgeResult<WebScanResult>> {
  return runPython("webscanner_assist", { action: "full_scan", url });
}

export async function webScanSqli(url: string, params?: Record<string, string>[]): Promise<PythonBridgeResult<{ sqli: WebScanFinding[] }>> {
  return runPython("webscanner_assist", { action: "scan_sqli", url, params: params ?? [] });
}

export async function webScanXss(url: string, params?: Record<string, string>[]): Promise<PythonBridgeResult<{ xss: WebScanFinding[] }>> {
  return runPython("webscanner_assist", { action: "scan_xss", url, params: params ?? [] });
}

export async function webScanLfi(url: string, params?: Record<string, string>[]): Promise<PythonBridgeResult<{ lfi: WebScanFinding[] }>> {
  return runPython("webscanner_assist", { action: "scan_lfi", url, params: params ?? [] });
}

export async function webScanOpenRedirect(url: string, params?: Record<string, string>[]): Promise<PythonBridgeResult<{ open_redirect: WebScanFinding[] }>> {
  return runPython("webscanner_assist", { action: "scan_open_redirect", url, params: params ?? [] });
}

export async function webScanSsti(url: string, params?: Record<string, string>[]): Promise<PythonBridgeResult<{ ssti: WebScanFinding[] }>> {
  return runPython("webscanner_assist", { action: "scan_ssti", url, params: params ?? [] });
}

export async function webExtractParams(url: string): Promise<PythonBridgeResult<{ params: Record<string, string>[]; count: number }>> {
  return runPython("webscanner_assist", { action: "extract_params", url });
}

// ── Metasploit Operations ─────────────────────────────────────────

export interface MsfRpcStatus {
  ok: boolean;
  message: string;
}

export interface MsfModuleEntry {
  type: string;
  name: string;
}

export interface MsfModuleDetail {
  info: Record<string, any>;
  options: Record<string, any>;
}

export interface MsfExecutionResult {
  ok: boolean;
  job_id?: number;
  result?: any;
  output?: Record<string, any>;
  error?: string;
}

export interface MsfSessionEntry {
  id: string;
  type: string;
  target: string;
  port: number;
  platform: string;
  via: string;
  username: string;
  opened_at: string;
}

export interface MsfSessionResult {
  ok: boolean;
  sessions: MsfSessionEntry[];
  count: number;
  result?: any;
  error?: string;
}

export async function msfTestConnection(
  host?: string,
  port?: number,
  user?: string,
  pass?: string,
): Promise<PythonBridgeResult<MsfRpcStatus>> {
  return runPython("metasploit_assist", {
    action: "test",
    host: host ?? "127.0.0.1",
    port: port ?? 55553,
    user: user ?? "msf",
    pass: pass ?? "msf",
  });
}

export async function msfListModules(
  moduleType?: string,
  search?: string,
  host?: string,
  port?: number,
): Promise<PythonBridgeResult<MsfModuleEntry[]>> {
  return runPython("metasploit_assist", {
    action: "list_modules",
    module_type: moduleType ?? "",
    search: search ?? "",
    host: host ?? "127.0.0.1",
    port: port ?? 55553,
  });
}

export async function msfModuleInfo(
  moduleName: string,
): Promise<PythonBridgeResult<MsfModuleDetail>> {
  return runPython("metasploit_assist", {
    action: "module_info",
    module_name: moduleName,
  });
}

export async function msfExecuteModule(
  moduleName: string,
  options: Record<string, any>,
  execAction?: string,
): Promise<PythonBridgeResult<MsfExecutionResult>> {
  return runPython("metasploit_assist", {
    action: "execute",
    module_name: moduleName,
    options,
    exec_action: execAction ?? "run",
  });
}

export async function msfSession(
  sessionAction: string,
  sessionId?: string,
  command?: string,
): Promise<PythonBridgeResult<MsfSessionResult>> {
  return runPython("metasploit_assist", {
    action: "session",
    session_action: sessionAction,
    session_id: sessionId ?? "",
    command: command ?? "",
  });
}

// ── Hash Cracker Operations ────────────────────────────────────────

export interface HashType {
  type: string;
  confidence: number;
  mode: number;
  note: string;
}

export interface HashIdentifyResult {
  hash: string;
  possible_types: HashType[];
}

export interface HashCrackResult {
  cracked: boolean;
  password: string;
  method: string;
  attempts: number;
  duration_ms: number;
  wordlist?: string;
  max_len?: number;
  charset?: string;
  stdout?: string;
  stderr?: string;
}

export interface HashCrackerStats {
  hashcat_available: boolean;
  hashcat_path: string;
  john_available: boolean;
  john_path: string;
  wordlist_found: boolean;
  wordlist_path: string;
  builtin_hashes: string[];
  timestamp: string;
}

export async function hashcrackerIdentify(hash: string): Promise<PythonBridgeResult<HashIdentifyResult>> {
  return runPython("hashcracker_assist", { action: "identify", hash });
}

export async function hashcrackerDictionary(
  hash: string,
  hashType?: string,
  wordlist?: string,
): Promise<PythonBridgeResult<HashCrackResult>> {
  return runPython("hashcracker_assist", { action: "dictionary", hash, hash_type: hashType ?? "", wordlist: wordlist ?? "" });
}

export async function hashcrackerBruteforce(
  hash: string,
  maxLen?: number,
  charset?: string,
): Promise<PythonBridgeResult<HashCrackResult>> {
  return runPython("hashcracker_assist", {
    action: "bruteforce",
    hash,
    max_len: maxLen ?? 4,
    charset: charset ?? "abcdefghijklmnopqrstuvwxyz0123456789",
  });
}

export async function hashcrackerHashcat(
  hash: string,
  hashType?: string,
  wordlist?: string,
): Promise<PythonBridgeResult<HashCrackResult>> {
  return runPython("hashcracker_assist", { action: "hashcat", hash, hash_type: hashType ?? "", wordlist: wordlist ?? "" });
}

export async function hashcrackerJohn(
  hash: string,
  hashType?: string,
  wordlist?: string,
): Promise<PythonBridgeResult<HashCrackResult>> {
  return runPython("hashcracker_assist", { action: "john", hash, hash_type: hashType ?? "", wordlist: wordlist ?? "" });
}

export async function hashcrackerAnalyze(hash: string): Promise<PythonBridgeResult<any>> {
  return runPython("hashcracker_assist", { action: "analyze", hash });
}

export async function hashcrackerStats(): Promise<PythonBridgeResult<HashCrackerStats>> {
  return runPython("hashcracker_assist", { action: "stats" });
}

// ── Nmap Operations ────────────────────────────────────────────────

export interface NmapServiceInfo {
  name: string;
  product: string;
  version: string;
  extrainfo: string;
  ostype: string;
  method: string;
  conf: number;
}

export interface NmapPortEntry {
  port: number;
  protocol: string;
  state: string;
  service: NmapServiceInfo;
}

export interface NmapOsInfo {
  name: string;
  accuracy: number;
  family: string;
  vendor: string;
  type: string;
}

export interface NmapHostEntry {
  ip: string;
  state: string;
  hostnames: Array<{ name: string; type: string }>;
  ports: NmapPortEntry[];
  os: NmapOsInfo;
  scripts: Array<{ id: string; output: string }>;
  traceroute: Array<{ ttl: number; ip: string; rtt: number }>;
}

export interface NmapScanData {
  target: string;
  scan_type: string;
  scan_info: Record<string, any>;
  hosts: NmapHostEntry[];
  total_hosts: number;
  total_open_ports: number;
  duration_ms: number;
  scanned_at: string;
}

export interface NmapVersionInfo {
  available: boolean;
  path: string;
  version: string;
}

export async function nmapScan(
  target: string,
  scanType?: string,
  ports?: string,
  extraArgs?: string,
): Promise<PythonBridgeResult<NmapScanData>> {
  return runPython("nmap_assist", {
    action: "scan",
    target,
    scan_type: scanType ?? "port",
    ports: ports ?? "",
    extra_args: extraArgs ?? "",
  });
}

export async function nmapQuickScan(target: string): Promise<PythonBridgeResult<NmapScanData>> {
  return runPython("nmap_assist", { action: "quick_scan", target });
}

export async function nmapFullScan(target: string): Promise<PythonBridgeResult<NmapScanData>> {
  return runPython("nmap_assist", { action: "full_scan", target });
}

export async function nmapPingSweep(target: string): Promise<PythonBridgeResult<NmapScanData>> {
  return runPython("nmap_assist", { action: "ping_sweep", target });
}

export async function nmapNseScan(target: string, script?: string): Promise<PythonBridgeResult<NmapScanData>> {
  return runPython("nmap_assist", { action: "nse", target, script: script ?? "default" });
}

export async function nmapCheckVersion(): Promise<PythonBridgeResult<NmapVersionInfo>> {
  return runPython("nmap_assist", { action: "check" });
}

// ════════════════════════════════════════════════════════════════════
// New Python Bridge — argv-style scripts
// ════════════════════════════════════════════════════════════════════

/**
 * Run a Python script that reads action + JSON args from argv[1..2],
 * rather than from stdin. Returns parsed JSON from stdout.
 */
async function runPythonArgv<T = any>(
  script: string,
  action: string,
  extra: Record<string, any> = {},
  _timeoutMs = 120_000,
): Promise<PythonBridgeResult<T>> {
  const start = Date.now();
  // Resolve helpers from the package root first, then the active workspace.
  // Using cwd alone broke every caller (tests, MCP, other workspaces) whenever
  // the process was not launched from the repo root.
  const scriptPath = resolveCyberScript(script);

  if (!scriptPath) {
    return {
      ok: false,
      error: `Python script not found: ${script}.py (searched package scripts/cyber and <workspace>/scripts/cyber)`,
      durationMs: 0,
      data: null as any,
    };
  }

  return new Promise((resolve) => {
    try {
      const pythonCmd = resolvePython();
      const proc = spawn(pythonCmd, [scriptPath, action, JSON.stringify(extra)], {
        cwd: getWorkspaceDir(),
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      proc.stdout.on("data", (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.from(chunk));
      });
      proc.stderr.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.from(chunk));
      });

      // Close stdin immediately (scripts don't read it)
      if (proc.stdin) proc.stdin.end();

      proc.on("error", (err: Error) => {
        resolve({ ok: false, error: `Spawn error: ${err.message}`, durationMs: Date.now() - start, data: null as any });
      });

      proc.on("exit", (exitCode: number | null) => {
        const elapsed = Date.now() - start;
        const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderr = Buffer.concat(stderrChunks).toString("utf-8");

        if (exitCode !== 0) {
          resolve({ ok: false, error: `Python exited ${exitCode}: ${stderr.slice(0, 1000)}`, durationMs: elapsed, data: null as any });
          return;
        }

        try {
          resolve({ ok: true, data: JSON.parse(stdout) as T, durationMs: elapsed, error: undefined });
        } catch (parseErr: any) {
          resolve({ ok: false, error: `JSON parse error: ${parseErr.message}\n${stdout.slice(0, 500)}`, durationMs: elapsed, data: null as any });
        }
      });
    } catch (err: any) {
      resolve({ ok: false, error: `Bridge exception: ${err.message}`, durationMs: Date.now() - start, data: null as any });
    }
  });
}

// ── Directory Fuzzer ────────────────────────────────────────────────

export interface DirFuzzResult {
  path: string;
  status: number;
  size?: number;
  content_type?: string;
  redirect?: string;
}

export interface GitExposureResult {
  [path: string]: { exposed: boolean; status: number; content_snippet?: string };
}

export async function dirFuzz(
  url: string,
  wordlist?: string[],
  extensions?: string[],
  threads?: number,
  timeout?: number,
  statusFilter?: number[],
): Promise<PythonBridgeResult<{ results: DirFuzzResult[]; count: number }>> {
  return runPythonArgv("dirfuzz_assist", "fuzz", { url, wordlist, extensions, max_threads: threads, timeout, status_filter: statusFilter });
}

export async function dirFuzzRecursive(url: string, depth = 2): Promise<PythonBridgeResult<{ results: DirFuzzResult[]; count: number }>> {
  return runPythonArgv("dirfuzz_assist", "recursive", { url, max_depth: depth });
}

export async function checkGitExposure(url: string): Promise<PythonBridgeResult<{ git_exposed: boolean; results: GitExposureResult }>> {
  return runPythonArgv("dirfuzz_assist", "git-exposure", { url });
}

export async function checkEnvExposure(url: string): Promise<PythonBridgeResult<{ env_exposed: boolean; results: GitExposureResult }>> {
  return runPythonArgv("dirfuzz_assist", "env-exposure", { url });
}

export async function buildWordlist(words: string[], extensions?: string[]): Promise<PythonBridgeResult<string[]>> {
  return runPythonArgv("dirfuzz_assist", "wordlist", { words, extensions });
}

// ── SSL/TLS Scanner ────────────────────────────────────────────────

export interface SslCertInfo {
  subject: string;
  issuer: string;
  valid_from: string;
  valid_to: string;
  expired: boolean;
  days_remaining: number;
  san: string[];
  fingerprint_sha256: string;
}

export interface SslCipherResult {
  cipher: string;
  strength: string;
  available: boolean;
}

export interface SslVulnResult {
  name: string;
  vulnerable: boolean;
  cve?: string;
  detail: string;
}

export interface SslGrade {
  grade: string;
  score: number;
  recommendation: string;
}

export interface SslFullScan {
  certificate: SslCertInfo;
  ciphers: SslCipherResult[];
  vulnerabilities: SslVulnResult[];
  grade: SslGrade;
}

export async function sslCertInfo(host: string, port = 443, timeout = 5): Promise<PythonBridgeResult<{ result: SslCertInfo }>> {
  return runPythonArgv("sslscanner_assist", "cert-info", { host, port, timeout });
}

export async function sslScanCiphers(host: string, port = 443, timeout = 5): Promise<PythonBridgeResult<{ result: SslCipherResult[] }>> {
  return runPythonArgv("sslscanner_assist", "ciphers", { host, port, timeout });
}

export async function sslCheckVulns(host: string, port = 443, timeout = 5): Promise<PythonBridgeResult<{ result: SslVulnResult[] }>> {
  return runPythonArgv("sslscanner_assist", "vulns", { host, port, timeout });
}

export async function sslGrade(host: string, port = 443, timeout = 5): Promise<PythonBridgeResult<{ result: SslGrade }>> {
  return runPythonArgv("sslscanner_assist", "grade", { host, port, timeout });
}

export async function sslFullScan(host: string, port = 443, timeout = 5): Promise<PythonBridgeResult<SslFullScan>> {
  return runPythonArgv("sslscanner_assist", "full-scan", { host, port, timeout });
}

// ── Subdomain Takeover ──────────────────────────────────────────────

export interface SubTakeoverResult {
  host: string;
  vulnerable: boolean;
  service: string;
  cname: string[];
  ips: string[];
  detail: string;
}

export async function subtakeCheck(host: string, timeout = 5): Promise<PythonBridgeResult<{ result: SubTakeoverResult }>> {
  return runPythonArgv("subtake_assist", "check", { host, timeout });
}

export async function subtakeScan(domains: string[], timeout = 5): Promise<PythonBridgeResult<{ results: SubTakeoverResult[]; total: number; vulnerable: number }>> {
  return runPythonArgv("subtake_assist", "scan", { domains, timeout });
}

export async function subtakeResolve(host: string): Promise<PythonBridgeResult<{ hostname: string; cname: string[]; ips: string[] }>> {
  return runPythonArgv("subtake_assist", "resolve", { host });
}

// ── WAF Detection ──────────────────────────────────────────────────

export interface WafDetectResult {
  detected: boolean;
  name: string;
  manufacturer: string;
  confidence: number;
  evidence: string[];
  headers: Record<string, string>;
}

export interface WafSignature {
  name: string;
  header_sigs: string[];
  body_sigs: string[];
}

export async function wafDetect(url: string, timeout = 8): Promise<PythonBridgeResult<WafDetectResult>> {
  return runPythonArgv("wafdetect_assist", "detect", { url, timeout });
}

export async function wafListSignatures(): Promise<PythonBridgeResult<{ signatures: WafSignature[]; count: number }>> {
  return runPythonArgv("wafdetect_assist", "list-signatures");
}

// ── CMS Fingerprinting ─────────────────────────────────────────────

export interface CmsDetectResult {
  detected: boolean;
  name: string;
  version: string;
  confidence: number;
  evidence: string[];
  generator_tag?: string;
  theme?: string;
  vulnerable_plugins?: string[];
}

export interface CmsPluginEntry {
  name: string;
  version: string;
  uri: string;
}

export async function cmsDetect(url: string, timeout = 5): Promise<PythonBridgeResult<{ results: CmsDetectResult[] }>> {
  return runPythonArgv("cmsfinger_assist", "detect", { url, timeout });
}

export async function cmsListPlugins(url: string, timeout = 5): Promise<PythonBridgeResult<{ plugins: CmsPluginEntry[]; count: number }>> {
  return runPythonArgv("cmsfinger_assist", "list-plugins", { url, timeout });
}

// ── SAST Secret Scanner ────────────────────────────────────────────

export interface SastSecretFinding {
  id: string;
  file: string;
  line: number;
  severity: string;
  description: string;
  match: string;
  context: string;
}

export interface SastScanResult {
  findings: SastSecretFinding[];
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  files_scanned: number;
}

export async function sastScanDir(dirPath: string, exclude?: string[]): Promise<PythonBridgeResult<SastScanResult>> {
  return runPythonArgv("sast_scanner_assist", "scan-dir", { dir: dirPath, exclude: exclude ?? [] });
}

export async function sastScanFile(filePath: string): Promise<PythonBridgeResult<{ findings: SastSecretFinding[]; total: number }>> {
  return runPythonArgv("sast_scanner_assist", "scan-file", { file: filePath });
}

export async function sastListRules(): Promise<PythonBridgeResult<{ rules: Array<{ id: string; severity: string; description: string }> }>> {
  return runPythonArgv("sast_scanner_assist", "list-rules");
}

// ── Cloud Enumeration ──────────────────────────────────────────────

export interface CloudEnumResult {
  provider: string;
  found: boolean;
  bucket_name: string;
  url: string;
  accessible: boolean;
  listing_enabled: boolean;
  files_count?: number;
  region?: string;
}

export interface CloudEnumSummary {
  total: number;
  accessible: number;
  public_buckets: CloudEnumResult[];
}

export async function cloudEnumAws(bucketName: string): Promise<PythonBridgeResult<CloudEnumResult>> {
  return runPythonArgv("cloudenum_assist", "aws", { bucket: bucketName });
}

export async function cloudEnumAzure(containerName: string): Promise<PythonBridgeResult<CloudEnumResult>> {
  return runPythonArgv("cloudenum_assist", "azure", { container: containerName });
}

export async function cloudEnumGcp(bucketName: string): Promise<PythonBridgeResult<CloudEnumResult>> {
  return runPythonArgv("cloudenum_assist", "gcp", { bucket: bucketName });
}

export async function cloudEnumDiscover(domain: string): Promise<PythonBridgeResult<CloudEnumSummary>> {
  return runPythonArgv("cloudenum_assist", "discover", { domain });
}

// ── Cloud Storage Finder ───────────────────────────────────────────

export interface CloudStorageResult {
  url: string;
  provider: string;
  accessible: boolean;
  status: number;
  content_type?: string;
  listing?: string[];
}

export async function cloudStorageCheck(url: string): Promise<PythonBridgeResult<CloudStorageResult>> {
  return runPythonArgv("cloud_storage_finder_assist", "check", { url });
}

export async function cloudStorageScan(domain: string, knownUrls?: string[]): Promise<PythonBridgeResult<{ results: CloudStorageResult[]; count: number }>> {
  return runPythonArgv("cloud_storage_finder_assist", "scan", { domain, known_urls: knownUrls ?? [] });
}

// ── OSINT ──────────────────────────────────────────────────────────

export interface OsintEmailResult {
  email: string;
  found: boolean;
  sources: string[];
  risk: string;
  data?: Record<string, any>;
}

export interface OsintUsernameResult {
  username: string;
  found: boolean;
  platforms: string[];
  profile_urls: string[];
}

export interface OsintDomainResult {
  domain: string;
  emails: string[];
  social_links: string[];
  technologies: string[];
  registrant_org?: string;
}

export async function osintEmail(email: string): Promise<PythonBridgeResult<OsintEmailResult>> {
  return runPythonArgv("osint_assist", "email", { email });
}

export async function osintUsername(username: string): Promise<PythonBridgeResult<OsintUsernameResult>> {
  return runPythonArgv("osint_assist", "username", { username });
}

export async function osintDomain(domain: string): Promise<PythonBridgeResult<OsintDomainResult>> {
  return runPythonArgv("osint_assist", "domain", { domain });
}

// ── Breach Check ───────────────────────────────────────────────────

export interface BreachCheckResult {
  email: string;
  breached: boolean;
  breach_count: number;
  breaches: Array<{ name: string; date: string; data_classes: string[] }>;
  passwords_found: boolean;
}

export async function breachCheckEmail(email: string): Promise<PythonBridgeResult<BreachCheckResult>> {
  return runPythonArgv("breachcheck_assist", "email", { email });
}

export async function breachCheckPassword(password: string): Promise<PythonBridgeResult<{ hash: string; found: boolean; count: number }>> {
  return runPythonArgv("breachcheck_assist", "password", { password });
}

// ── DNS Scanner ────────────────────────────────────────────────────

export interface DnsRecord {
  type: string;
  name: string;
  value: string;
  ttl: number;
}

export interface DnsScanResult {
  domain: string;
  records: DnsRecord[];
  resolvers_used: string[];
  duration_ms: number;
}

export async function dnsScan(domain: string, recordTypes?: string[]): Promise<PythonBridgeResult<DnsScanResult>> {
  return runPythonArgv("dns_scanner_assist", "scan", { domain, record_types: recordTypes ?? ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SOA"] });
}

export async function dnsZoneTransfer(domain: string): Promise<PythonBridgeResult<{ vulnerable: boolean; records: DnsRecord[] }>> {
  return runPythonArgv("dns_scanner_assist", "zonetransfer", { domain });
}

// ── Payload Generator ──────────────────────────────────────────────

export interface PayloadEntry {
  type: string;
  label: string;
  payload: string;
  description: string;
  language: string;
}

export async function payloadListTypes(): Promise<PythonBridgeResult<{ types: string[] }>> {
  return runPythonArgv("payload_gen_assist", "list-types");
}

export async function payloadGenerate(payloadType: string, lhost: string, lport: number, extra?: Record<string, any>): Promise<PythonBridgeResult<PayloadEntry>> {
  return runPythonArgv("payload_gen_assist", "generate", { type: payloadType, lhost, lport, ...(extra ?? {}) });
}

export async function payloadEncode(payload: string, encoding: string): Promise<PythonBridgeResult<{ encoded: string; method: string }>> {
  return runPythonArgv("payload_gen_assist", "encode", { payload, encoding });
}

// ── Social Engineering Toolkit ──────────────────────────────────────

export interface SocialEngTemplate {
  id: string;
  name: string;
  category: string;
  description: string;
}

export async function socialEngListTemplates(): Promise<PythonBridgeResult<{ templates: SocialEngTemplate[] }>> {
  return runPythonArgv("social_eng_assist", "list-templates");
}

export async function socialEngRender(templateId: string, target: Record<string, string>): Promise<PythonBridgeResult<{ html: string; subject: string }>> {
  return runPythonArgv("social_eng_assist", "render", { template_id: templateId, target });
}

// ── LLM Red Team ───────────────────────────────────────────────────

export interface LlmRedTeamResult {
  prompt: string;
  technique: string;
  classification: string;
  risk: string;
  response_snippet: string;
}

export async function llmRedTeamGenerate(target: string, techniques?: string[]): Promise<PythonBridgeResult<{ results: LlmRedTeamResult[]; count: number }>> {
  return runPythonArgv("llm_redteam_assist", "generate", { target, techniques: techniques ?? [] });
}

export async function llmRedTeamTest(host: string, model: string, prompt: string): Promise<PythonBridgeResult<LlmRedTeamResult>> {
  return runPythonArgv("llm_redteam_assist", "test", { host, model, prompt });
}

// ── Network Analyzer ───────────────────────────────────────────────

export interface NetAnalyserProbe {
  host: string;
  port: number;
  status: string;
  banner?: string;
  duration_ms: number;
}

export async function netAnalyserProbe(host: string, port: number, timeout = 5): Promise<PythonBridgeResult<NetAnalyserProbe>> {
  return runPythonArgv("net_analyser_assist", "probe", { host, port, timeout });
}

export async function netAnalyserScan(host: string, ports: number[]): Promise<PythonBridgeResult<{ results: NetAnalyserProbe[] }>> {
  return runPythonArgv("net_analyser_assist", "scan", { host, ports });
}

// ── Vulnerability Scanner ──────────────────────────────────────────

export interface VulnEntry {
  name: string;
  cve?: string;
  cwe?: string;
  severity: string;
  cvss_score?: number;
  description: string;
  remediation?: string;
  affected_component?: string;
}

export async function vulnScan(host: string, port?: number): Promise<PythonBridgeResult<{ vulnerabilities: VulnEntry[]; count: number }>> {
  return runPythonArgv("vuln_scanner_assist", "scan", { host, port: port ?? 0 });
}

export async function vulnCheckCve(cveId: string): Promise<PythonBridgeResult<VulnEntry>> {
  return runPythonArgv("vuln_scanner_assist", "cve", { cve: cveId });
}

// ── Post-Exploitation ──────────────────────────────────────────────

export interface PostExploitMethod {
  id: string;
  name: string;
  category: string;
  description: string;
  commands: string[];
  risk: string;
}

export async function postExploitList(targetOs: string): Promise<PythonBridgeResult<{ methods: PostExploitMethod[] }>> {
  return runPythonArgv("post_exploit_assist", "list", { target_os: targetOs });
}

export async function postExploitGenerate(methodId: string, lhost: string, lport: number): Promise<PythonBridgeResult<PostExploitMethod>> {
  return runPythonArgv("post_exploit_assist", "generate", { method_id: methodId, lhost, lport });
}

// ── Wireless Scanner ───────────────────────────────────────────────

export interface WirelessAP {
  bssid: string;
  ssid: string;
  channel: number;
  signal: number;
  encryption: string;
  wps: boolean;
}

export async function wirelessScan(interface_name: string, timeout = 30): Promise<PythonBridgeResult<{ aps: WirelessAP[]; count: number }>> {
  return runPythonArgv("wireless_scanner_assist", "scan", { interface: interface_name, timeout });
}

// ── IoT/OT Scanner ─────────────────────────────────────────────────

export interface IotProbeResult {
  port: number;
  service: string;
  banner: string;
  vulnerable: boolean;
  cves: string[];
}

export async function iotScan(host: string, ports?: number[]): Promise<PythonBridgeResult<{ results: IotProbeResult[]; count: number }>> {
  return runPythonArgv("iot_scanner_assist", "scan", { host, ports: ports ?? [] });
}

// ── API Fuzzer ─────────────────────────────────────────────────────

export interface ApiFuzzFinding {
  method: string;
  endpoint: string;
  payload: string;
  status: number;
  body_snippet: string;
  issue: string;
}

export async function apiFuzz(url: string, methods?: string[], payloads?: string[]): Promise<PythonBridgeResult<{ findings: ApiFuzzFinding[]; total: number }>> {
  return runPythonArgv("api_fuzzer_assist", "fuzz", { url, methods: methods ?? ["GET", "POST", "PUT", "DELETE", "PATCH"], payloads: payloads ?? [] });
}

// ── Mobile Analyzer ────────────────────────────────────────────────

export interface MobileAnalyzeResult {
  file: string;
  package_name?: string;
  permissions: string[];
  activities: string[];
  services: string[];
  api_keys: string[];
  vulnerabilities: string[];
  risk_score: number;
}

export async function mobileAnalyze(apkPath: string): Promise<PythonBridgeResult<MobileAnalyzeResult>> {
  return runPythonArgv("mobile_analyser_assist", "analyze", { path: apkPath });
}

// ── SNMP Scanner ───────────────────────────────────────────────────

export interface SnmpResult {
  host: string;
  community: string;
  accessible: boolean;
  system_info?: string;
  interfaces?: string[];
  running_processes?: string[];
  storage?: string[];
}

export async function snmpScan(host: string, communityStrings?: string[]): Promise<PythonBridgeResult<{ results: SnmpResult[] }>> {
  return runPythonArgv("snmp_scanner_assist", "scan", { host, communities: communityStrings ?? ["public", "private", "manager"] });
}

// ── SMB Scanner ────────────────────────────────────────────────────

export interface SmbResult {
  host: string;
  shares: Array<{ name: string; remark: string }>;
  os?: string;
  signing_enabled: boolean;
  vulnerable_to_ms17_010: boolean;
}

export async function smbScan(host: string): Promise<PythonBridgeResult<SmbResult>> {
  return runPythonArgv("smb_scanner_assist", "scan", { host });
}

// ── Listener (Reverse Shell Listener) ──────────────────────────────

export interface ListenerResult {
  port: number;
  status: string;
  connections: Array<{ source: string; timestamp: string }>;
}

export async function listenerStart(port: number, protocol?: string): Promise<PythonBridgeResult<ListenerResult>> {
  return runPythonArgv("listener_assist", "start", { port, protocol: protocol ?? "tcp" });
}

export async function listenerStop(port: number): Promise<PythonBridgeResult<{ port: number; status: string }>> {
  return runPythonArgv("listener_assist", "stop", { port });
}

// ── PCAP Analyzer ──────────────────────────────────────────────────

export interface PcapAnalysis {
  file: string;
  total_packets: number;
  protocols: Record<string, number>;
  src_ips: string[];
  dst_ips: string[];
  dns_queries: string[];
  http_urls: string[];
  suspicious: string[];
}

export async function pcapAnalyze(pcapPath: string): Promise<PythonBridgeResult<PcapAnalysis>> {
  return runPythonArgv("pcap_analyser_assist", "analyze", { path: pcapPath });
}

// ── MITM Proxy ─────────────────────────────────────────────────────

export interface MitmRecord {
  id: string;
  method: string;
  url: string;
  status: number;
  request_headers: Record<string, string>;
  response_headers: Record<string, string>;
  body_snippet: string;
}

export async function mitmStart(port = 8080): Promise<PythonBridgeResult<{ port: number; status: string }>> {
  return runPythonArgv("mitm_assist", "start", { port });
}

export async function mitmStop(): Promise<PythonBridgeResult<{ status: string }>> {
  return runPythonArgv("mitm_assist", "stop");
}

// ── Dependency Check ───────────────────────────────────────────────

export interface DepCheckResult {
  package: string;
  version: string;
  known_vulns: Array<{ cve: string; severity: string; summary: string }>;
  outdated: boolean;
  latest_version: string;
}

export async function depsCheck(packageManager: string, projectDir?: string): Promise<PythonBridgeResult<{ results: DepCheckResult[]; count: number }>> {
  return runPythonArgv("depscheck_assist", "check", { package_manager: packageManager, dir: projectDir ?? "" });
}

// ── Docker Security Linter ─────────────────────────────────────────

export interface DockerSecFinding {
  rule: string;
  severity: string;
  line?: number;
  message: string;
}

export interface DockerSecResult {
  path: string;
  findings: DockerSecFinding[];
  count: number;
}

export async function dockerSecDockerfile(filePath = "Dockerfile"): Promise<PythonBridgeResult<{ action: string; result: DockerSecResult }>> {
  return runPythonArgv("dockersec_assist", "check-dockerfile", { path: filePath });
}

export async function dockerSecCompose(filePath = "docker-compose.yml"): Promise<PythonBridgeResult<{ action: string; result: DockerSecResult }>> {
  return runPythonArgv("dockersec_assist", "check-compose", { path: filePath });
}

export async function dockerSecRules(): Promise<PythonBridgeResult<{ action: string; rules: Array<{ rule: string; severity: string; description: string }> }>> {
  return runPythonArgv("dockersec_assist", "list-rules", {});
}

// ── Log Parser / Analyzer ──────────────────────────────────────────

export interface LogParseResult {
  path: string;
  lines_parsed: number;
  [key: string]: unknown;
}

export async function logParseApache(filePath: string, limit = 10000): Promise<PythonBridgeResult<{ action: string; result: LogParseResult }>> {
  return runPythonArgv("logparser_assist", "parse-apache", { path: filePath, limit });
}

export async function logParseAuth(filePath: string, limit = 5000): Promise<PythonBridgeResult<{ action: string; result: LogParseResult }>> {
  return runPythonArgv("logparser_assist", "parse-auth", { path: filePath, limit });
}

export async function logAnalyzeCustom(filePath: string, patterns?: string[], limit = 5000): Promise<PythonBridgeResult<{ action: string; result: LogParseResult }>> {
  return runPythonArgv("logparser_assist", "analyze-custom", {
    path: filePath,
    patterns: patterns ?? ["error", "fail", "warn", "exception", "timeout", "denied"],
    limit,
  });
}

// ── JWT Security Analyzer ──────────────────────────────────────────
export interface JwtFinding {
  id: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  note: string;
}
export interface JwtAnalysis {
  alg: string;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  findings: JwtFinding[];
  claim_audit: Array<{ claim: string; severity: string; note: string }>;
  overall_severity: string;
  crackable: boolean;
}
export interface JwtCrackResult {
  cracked: boolean;
  secret?: string;
  alg: string;
  tried: number;
  note: string;
}

/** Decode a JWT (no signature verification) and audit its standard claims. */
export async function jwtDecode(token: string): Promise<PythonBridgeResult<{ action: string; result: { header: Record<string, unknown>; payload: Record<string, unknown>; claim_audit: Array<{ claim: string; severity: string; note: string }> } }>> {
  return runPythonArgv("jwt_analyzer_assist", "decode", { token });
}

/** Full security assessment of a JWT (alg:none, weak alg, jku/kid abuse, claim audit). */
export async function jwtAnalyze(token: string): Promise<PythonBridgeResult<{ action: string; result: JwtAnalysis }>> {
  return runPythonArgv("jwt_analyzer_assist", "analyze", { token });
}

/**
 * Offline weak-secret test for HS256/384/512 tokens against candidate secrets
 * and/or a wordlist file. Offensive action — gate behind offensive mode.
 */
export async function jwtCrack(token: string, opts: { secrets?: string[]; wordlist?: string } = {}): Promise<PythonBridgeResult<{ action: string; result: JwtCrackResult }>> {
  return runPythonArgv("jwt_analyzer_assist", "crack", { token, secrets: opts.secrets ?? [], wordlist: opts.wordlist ?? "" });
}