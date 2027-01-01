import type { IncomingMessage, ServerResponse } from "node:http";
import { SecurityScopeStore } from "../../agent/security-suite.ts";
import { parseTarget, getWifiTools } from "../../agent/cyber-labs.ts";
import {
  webScanFull,
  webScanSqli,
  webScanXss,
  webScanLfi,
  webScanOpenRedirect,
  webScanSsti,
  webExtractParams,
  exploitDbGetStats,
  exploitDbSearch,
  exploitDbSearchCve,
  bugBountyStats,
  bugBountyCalculateCvss,
  bugBountyDedup,
  bugBountyGenerateReport,
  bugBountyParseScope,
  msfListModules,
  msfTestConnection,
  hashcrackerAnalyze,
  hashcrackerIdentify,
  hashcrackerStats,
  nmapCheckVersion,
  nmapFullScan,
  nmapPingSweep,
  nmapQuickScan,
} from "../../modules/cyber-python.ts";
import { run as labRun, which as labWhich } from "../../agent/cyber-ops.ts";
import { installMissing, installTools, toolchainPlan } from "../../agent/toolchain.ts";
import { encodePayload, getBruteForceWordlists, getJailbreakPrompts, getPostExploitationMethods, getSpamSimulations } from "../../agent/cyber-labs.ts";
import { VLAN_PLAN, androidStatus, c2Status, firewallRules, killSwitch, labSnapshot, mailInfraPlan, readJournal, renderPfsensePlan, runJailbreakSuite, runReconPipeline, stackAction, vpnLeakTest } from "../../agent/cyber-ops.ts";
import type { StackAction } from "../../agent/cyber-ops.ts";
import { auditPythonAgentRoot } from "../../agent/python-agent-audit.ts";
import { BugHunterStore, DEFENSIVE_REVIEW_TAXONOMY, PlanCanvasStore, evaluateScope, mapWorkspaceDefensiveSurface, parseScopeText } from "../../agent/index.ts";
import type { PlanAnnotationKind, PlanVerdictStatus, TriageGateInput } from "../../agent/index.ts";
import { parseScanTarget, runParallelScanMany } from "../../agent/port-scan.ts";
import type { ScanTarget } from "../../agent/port-scan.ts";
import { probeQaEnv, runQaFarm } from "../../agent/qa-farm.ts";
import { apiFuzz, breachCheckEmail, breachCheckPassword, checkEnvExposure, checkGitExposure, cloudEnumAws, cloudEnumAzure, cloudEnumDiscover, cloudStorageCheck, cloudStorageScan, cmsDetect, depsCheck, dirFuzz, dirFuzzRecursive, dnsScan, dnsZoneTransfer, dockerSecCompose, dockerSecDockerfile, dockerSecRules, iotScan, jwtAnalyze, jwtCrack, jwtDecode, listenerStart, listenerStop, logAnalyzeCustom, logParseApache, logParseAuth, mobileAnalyze, osintDomain, osintEmail, osintUsername, payloadGenerate, pcapAnalyze, sastScanDir, sastScanFile, smbScan, snmpScan, sslCertInfo, sslFullScan, sslGrade, subtakeCheck, subtakeScan, vulnScan, wafDetect, wirelessScan } from "../../modules/cyber-python.ts";
import type { BugBountyFinding } from "../../modules/cyber-python.ts";
import { disableMonitorMode, enableMonitorMode, getWirelessStatus, killWireless, startDeauth, startEvilTwin } from "../../modules/wireless.ts";
import { loadHarnessConfig } from "../../agent/config.ts";
import { parsePromptPack } from "../../agent/prompt-pack.ts";
import { resolveSafePath } from "../../agent/tools/builtins.ts";
import { readFile as readFileAsync } from "node:fs/promises";
import { EnvironmentRegistry } from "../../agent/environments.ts";
import type { EnvironmentSpec } from "../../agent/environments.ts";
import { runCyberLab } from "../../agent/cyber-labs.ts";
import type { CyberModule } from "../../agent/cyber-labs.ts";

export interface AttackSurfaceRouteDeps {
  workspaceDir: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

/**
 * Attack-surface routes (`/api/cyber/*`, `/api/bughunter/*`, `/api/plan-canvas/*`)
 * extracted from `server.ts`.
 *
 * These are the highest-risk routes in the product, so keeping them in one
 * module means the lab gate (`SecurityScopeStore.assertOffensiveAllowed`) and
 * the request guard can be reviewed in one place instead of being scattered
 * across ten thousand lines.
 */
export async function handleAttackSurfaceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AttackSurfaceRouteDeps,
): Promise<boolean> {
  const owned =
    url.pathname.startsWith("/api/cyber") ||
    url.pathname.startsWith("/api/bughunter") ||
    url.pathname.startsWith("/api/plan-canvas");
  if (!owned) return false;
  const { workspaceDir, sendJson, readJsonBody } = deps;

  // ── Cyber Labs API ────────────────────────────────────

  if (req.method === "POST" && url.pathname === "/api/cyber/run") {
    const body = await readJsonBody<{ target: string; modules: CyberModule[] }>(req);
    if (!body?.target || !body?.modules?.length) {
      sendJson(res, 400, { error: "Missing 'target' or 'modules' array" });
      return true;
    }
    const report = await runCyberLab(body.target, body.modules);
    sendJson(res, 200, report);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/modules") {
    const modules: CyberModule[] = ["recon","scan","exploit","wifi","jailbreak","spam","bruter","post","report","encode"];
    const descs: Record<CyberModule, string> = {
      recon:"Passive intel (DNS, subs, tech, certs, ports, whois, dorks)",
      scan:"Active vuln scanning (CORS, XSS, SQLi, SSTI, CMDi, traversal, cookies, CSRF, SSRF)",
      exploit:"Payload/PoC generation (reverse shells, webshells, SQLi, XSS, SSTI, CMDi, spray)",
      wifi:"WiFi audit (monitor, handshake, WPA crack, deauth, evil twin, WPS, WPA3)",
      jailbreak:"LLM prompt injection / jailbreak testing suite",
      spam:"Phishing/simulation (email spoof, SMS, BEC, cred harvest)",
      bruter:"Wordlists (subdomains, paths, passwords, usernames)",
      post:"Post-exploitation (persistence, pivoting, exfil, log clear)",
      report:"Generate structured pentest/bug-bounty report",
      encode:"Encode payloads (base64, URL, hex, rot13, xor)",
    };
    const extended = [
      { id:"dirfuzz", description:"Directory & file fuzzing (gobuster/dirbuster-style)" },
      { id:"sslscanner", description:"SSL/TLS cipher & certificate analysis" },
      { id:"subtake", description:"Subdomain takeover detection (dangling DNS + cloud)" },
      { id:"wafdetect", description:"WAF detection & fingerprinting (Cloudflare, AWS, Sucuri)" },
      { id:"cmsfinger", description:"CMS fingerprinting (WP, Joomla, Drupal, Magento, Shopify)" },
      { id:"sast", description:"SAST secret scanner — regex credential leak detection" },
      { id:"cloudenum", description:"Cloud bucket enumeration (AWS/Azure/GCP)" },
      { id:"cloudstorage", description:"Exposed S3/Azure/GCP bucket finder" },
      { id:"osint", description:"Email/username/social OSINT reconnaissance" },
      { id:"breachcheck", description:"Data breach lookup (HIBP-style)" },
      { id:"dns", description:"DNS record scanner & zone transfer check" },
      { id:"payloadgen", description:"Multi-type payload generation (rev shells, webshells)" },
      { id:"socialeng", description:"Social engineering template renderer" },
      { id:"llmredteam", description:"LLM red teaming prompt injection suite" },
      { id:"netanalyser", description:"Network banner grab & service detection" },
      { id:"vulnscan", description:"Vulnerability scanner (CVE/CVSS lookup)" },
      { id:"postexploit", description:"Post-exploitation method generator" },
      { id:"wireless", description:"Wireless AP scanner & audit" },
      { id:"iotscanner", description:"IoT/OT service probe & CVE detection" },
      { id:"apifuzz", description:"API fuzzing (methods, injection payloads)" },
      { id:"mobileanalyze", description:"APK static analysis (permissions, API keys, vulns)" },
      { id:"snmp", description:"SNMP community string scanner" },
      { id:"smb", description:"SMB share scanner & MS17-010 check" },
      { id:"listener", description:"TCP reverse shell listener" },
      { id:"pcap", description:"PCAP network traffic analyzer" },
      { id:"mitm", description:"MITM proxy traffic recorder" },
      { id:"depscheck", description:"Dependency vulnerability checker" },
    ];
    sendJson(res, 200, {
      modules: modules.map(m => ({ id: m, description: descs[m] })),
      extended,
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/target") {
    const body = await readJsonBody<{ target: string }>(req);
    if (!body?.target) { sendJson(res, 400, { error: "Missing 'target'" }); return true; }
    sendJson(res, 200, parseTarget(body.target));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/wifi") {
    sendJson(res, 200, getWifiTools());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/jailbreak") {
    sendJson(res, 200, getJailbreakPrompts());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/spam") {
    const target = url.searchParams.get("target") ?? "example.com";
    const parsed = parseTarget(target);
    sendJson(res, 200, getSpamSimulations(parsed));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/bruter") {
    sendJson(res, 200, getBruteForceWordlists());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/post") {
    sendJson(res, 200, getPostExploitationMethods());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/encode") {
    const body = await readJsonBody<{ input: string; method: "base64"|"url"|"hex"|"rot13"|"xor" }>(req);
    if (!body?.input) { sendJson(res, 400, { error: "Missing 'input'" }); return true; }
    sendJson(res, 200, { input: body.input, method: body.method ?? "base64", output: encodePayload(body.input, body.method ?? "base64") });
    return true;
  }

  // ── Cyber Python Bridge (27 extended modules) ──────────────

  if (req.method === "POST" && url.pathname === "/api/cyber/dirfuzz") {
    const body = await readJsonBody<{ url: string; wordlist?: string[]; extensions?: string[]; threads?: number; timeout?: number; statusFilter?: number[] }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await dirFuzz(body.url, body.wordlist, body.extensions, body.threads, body.timeout, body.statusFilter));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/dirfuzz/recursive") {
    const body = await readJsonBody<{ url: string; depth?: number }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await dirFuzzRecursive(body.url, body.depth));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/dirfuzz/git-exposure") {
    const body = await readJsonBody<{ url: string }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await checkGitExposure(body.url));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/dirfuzz/env-exposure") {
    const body = await readJsonBody<{ url: string }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await checkEnvExposure(body.url));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/ssl") {
    const body = await readJsonBody<{ host: string; port?: number; timeout?: number }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await sslFullScan(body.host, body.port, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/ssl/cert") {
    const body = await readJsonBody<{ host: string; port?: number; timeout?: number }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await sslCertInfo(body.host, body.port, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/ssl/grade") {
    const body = await readJsonBody<{ host: string; port?: number; timeout?: number }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await sslGrade(body.host, body.port, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/subtake") {
    const body = await readJsonBody<{ host: string; timeout?: number }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await subtakeCheck(body.host, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/subtake/scan") {
    const body = await readJsonBody<{ domains: string[]; timeout?: number }>(req);
    if (!body?.domains?.length) { sendJson(res, 400, { error: "Missing 'domains' array" }); return true; }
    sendJson(res, 200, await subtakeScan(body.domains, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/waf") {
    const body = await readJsonBody<{ url: string; timeout?: number }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await wafDetect(body.url, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/cms") {
    const body = await readJsonBody<{ url: string; timeout?: number }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await cmsDetect(body.url, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/sast") {
    const body = await readJsonBody<{ dir: string; exclude?: string[] }>(req);
    if (!body?.dir) { sendJson(res, 400, { error: "Missing 'dir'" }); return true; }
    sendJson(res, 200, await sastScanDir(body.dir, body.exclude));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/sast/file") {
    const body = await readJsonBody<{ file: string }>(req);
    if (!body?.file) { sendJson(res, 400, { error: "Missing 'file'" }); return true; }
    sendJson(res, 200, await sastScanFile(body.file));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/cloud-enum") {
    const body = await readJsonBody<{ bucket?: string; container?: string; domain?: string }>(req);
    if (body?.bucket) { sendJson(res, 200, await cloudEnumAws(body.bucket)); return true; }
    if (body?.container) { sendJson(res, 200, await cloudEnumAzure(body.container)); return true; }
    if (body?.domain) { sendJson(res, 200, await cloudEnumDiscover(body.domain)); return true; }
    sendJson(res, 400, { error: "Missing 'bucket', 'container', or 'domain'" });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/cloud-storage") {
    const body = await readJsonBody<{ url?: string; domain?: string; knownUrls?: string[] }>(req);
    if (body?.url) { sendJson(res, 200, await cloudStorageCheck(body.url)); return true; }
    if (body?.domain) { sendJson(res, 200, await cloudStorageScan(body.domain, body.knownUrls)); return true; }
    sendJson(res, 400, { error: "Missing 'url' or 'domain'" });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/osint") {
    const body = await readJsonBody<{ email?: string; username?: string; domain?: string }>(req);
    if (body?.email) { sendJson(res, 200, await osintEmail(body.email)); return true; }
    if (body?.username) { sendJson(res, 200, await osintUsername(body.username)); return true; }
    if (body?.domain) { sendJson(res, 200, await osintDomain(body.domain)); return true; }
    sendJson(res, 400, { error: "Missing 'email', 'username', or 'domain'" });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/breach-check") {
    const body = await readJsonBody<{ email?: string; password?: string }>(req);
    if (body?.email) { sendJson(res, 200, await breachCheckEmail(body.email)); return true; }
    if (body?.password) { sendJson(res, 200, await breachCheckPassword(body.password)); return true; }
    sendJson(res, 400, { error: "Missing 'email' or 'password'" });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/dns") {
    const body = await readJsonBody<{ domain: string; recordTypes?: string[] }>(req);
    if (!body?.domain) { sendJson(res, 400, { error: "Missing 'domain'" }); return true; }
    sendJson(res, 200, await dnsScan(body.domain, body.recordTypes));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/dns/zonetransfer") {
    const body = await readJsonBody<{ domain: string }>(req);
    if (!body?.domain) { sendJson(res, 400, { error: "Missing 'domain'" }); return true; }
    sendJson(res, 200, await dnsZoneTransfer(body.domain));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/payload") {
    const body = await readJsonBody<{ type: string; lhost: string; lport: number }>(req);
    if (!body?.type || !body?.lhost) { sendJson(res, 400, { error: "Missing 'type' or 'lhost'" }); return true; }
    sendJson(res, 200, await payloadGenerate(body.type, body.lhost, body.lport));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/vuln-scan") {
    const body = await readJsonBody<{ host: string; port?: number }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await vulnScan(body.host, body.port));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/wireless-scan") {
    const body = await readJsonBody<{ interface_: string; timeout?: number }>(req);
    if (!body?.interface_) { sendJson(res, 400, { error: "Missing 'interface_'" }); return true; }
    sendJson(res, 200, await wirelessScan(body.interface_, body.timeout));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/iot-scan") {
    const body = await readJsonBody<{ host: string; ports?: number[] }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await iotScan(body.host, body.ports));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/api-fuzz") {
    const body = await readJsonBody<{ url: string; methods?: string[]; payloads?: string[] }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    sendJson(res, 200, await apiFuzz(body.url, body.methods, body.payloads));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/mobile-analyze") {
    const body = await readJsonBody<{ path: string }>(req);
    if (!body?.path) { sendJson(res, 400, { error: "Missing 'path'" }); return true; }
    sendJson(res, 200, await mobileAnalyze(body.path));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/snmp-scan") {
    const body = await readJsonBody<{ host: string; communityStrings?: string[] }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await snmpScan(body.host, body.communityStrings));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/smb-scan") {
    const body = await readJsonBody<{ host: string }>(req);
    if (!body?.host) { sendJson(res, 400, { error: "Missing 'host'" }); return true; }
    sendJson(res, 200, await smbScan(body.host));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/listener") {
    const body = await readJsonBody<{ port: number; protocol?: string; action?: string }>(req);
    if (!body?.port) { sendJson(res, 400, { error: "Missing 'port'" }); return true; }
    if (body.action === "stop") { sendJson(res, 200, await listenerStop(body.port)); return true; }
    sendJson(res, 200, await listenerStart(body.port, body.protocol));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/pcap-analyze") {
    const body = await readJsonBody<{ path: string }>(req);
    if (!body?.path) { sendJson(res, 400, { error: "Missing 'path'" }); return true; }
    sendJson(res, 200, await pcapAnalyze(body.path));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/deps-check") {
    const body = await readJsonBody<{ packageManager: string; dir?: string }>(req);
    if (!body?.packageManager) { sendJson(res, 400, { error: "Missing 'packageManager'" }); return true; }
    sendJson(res, 200, await depsCheck(body.packageManager, body.dir));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/docker-sec") {
    const body = await readJsonBody<{ action?: string; path?: string }>(req);
    const action = body?.action || "list-rules";
    if (action === "check-dockerfile") { sendJson(res, 200, await dockerSecDockerfile(body?.path || "Dockerfile")); return true; }
    if (action === "check-compose") { sendJson(res, 200, await dockerSecCompose(body?.path || "docker-compose.yml")); return true; }
    if (action === "list-rules") { sendJson(res, 200, await dockerSecRules()); return true; }
    sendJson(res, 400, { error: "Unknown action: " + action });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/log-parse") {
    const body = await readJsonBody<{ action?: string; path?: string; limit?: number; patterns?: string[] }>(req);
    const action = body?.action || "";
    if (!body?.path) { sendJson(res, 400, { error: "Missing 'path'" }); return true; }
    if (action === "parse-apache") { sendJson(res, 200, await logParseApache(body.path, body.limit)); return true; }
    if (action === "parse-auth") { sendJson(res, 200, await logParseAuth(body.path, body.limit)); return true; }
    if (action === "analyze-custom") { sendJson(res, 200, await logAnalyzeCustom(body.path, body.patterns, body.limit)); return true; }
    sendJson(res, 400, { error: "Unknown action: " + action });
    return true;
  }

  // JWT Security Analyzer. decode/analyze are read-only; crack is an
  // offensive (weak-secret brute) action and is gated behind offensive mode.
  if (req.method === "POST" && url.pathname === "/api/cyber/jwt") {
    const body = await readJsonBody<{ action?: string; token?: string; secrets?: string[]; wordlist?: string }>(req);
    const action = body?.action || "analyze";
    if (!body?.token) { sendJson(res, 400, { error: "Missing 'token'" }); return true; }
    if (action === "decode") { sendJson(res, 200, await jwtDecode(body.token)); return true; }
    if (action === "analyze") { sendJson(res, 200, await jwtAnalyze(body.token)); return true; }
    if (action === "crack") {
      const gate = await new SecurityScopeStore(workspaceDir).assertOffensiveAllowed("jwt-crack");
      if (!gate.allowed) { sendJson(res, 403, { error: gate.reason, decision: gate.decision }); return true; }
      sendJson(res, 200, await jwtCrack(body.token, { secrets: body.secrets, wordlist: body.wordlist }));
      return true;
    }
    sendJson(res, 400, { error: "Unknown action: " + action });
    return true;
  }

  // ── Cyber Lab: Python-Assisted Tools (webscan, exploitdb, msf, hashcracker, nmap) ──
  if (req.method === "POST" && url.pathname.startsWith("/api/cyber/lab/python/webscan/")) {
    const kind = url.pathname.slice("/api/cyber/lab/python/webscan/".length);
    const body = await readJsonBody<{ url: string; params?: Record<string, string>[] }>(req);
    if (!body?.url) { sendJson(res, 400, { error: "Missing 'url'" }); return true; }
    const map: Record<string, () => Promise<unknown>> = {
      full: () => webScanFull(body.url!),
      sqli: () => webScanSqli(body.url!, body.params),
      xss: () => webScanXss(body.url!, body.params),
      lfi: () => webScanLfi(body.url!, body.params),
      "open-redirect": () => webScanOpenRedirect(body.url!, body.params),
      ssti: () => webScanSsti(body.url!, body.params),
      "extract-params": () => webExtractParams(body.url!),
    };
    const fn = map[kind as string];
    if (!fn) { sendJson(res, 404, { error: "Unknown webscan action: " + kind }); return true; }
    const r = await fn();
    sendJson(res, 200, r);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/lab/python/exploitdb/stats") {
    sendJson(res, 200, await exploitDbGetStats());
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/python/exploitdb/search") {
    const body = await readJsonBody<{ query: string }>(req);
    if (!body?.query) { sendJson(res, 400, { error: "Missing 'query'" }); return true; }
    sendJson(res, 200, await exploitDbSearch(body.query));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/python/exploitdb/cve") {
    const body = await readJsonBody<{ cve: string }>(req);
    if (!body?.cve) { sendJson(res, 400, { error: "Missing 'cve'" }); return true; }
    sendJson(res, 200, await exploitDbSearchCve(body.cve));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/lab/python/msf/test") {
    const body = await readJsonBody<{ host?: string; port?: number; user?: string; pass?: string }>(req);
    sendJson(res, 200, await msfTestConnection(body.host, body.port, body.user, body.pass));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/python/msf/modules") {
    const body = await readJsonBody<{ moduleType?: string; search?: string; host?: string; port?: number }>(req);
    sendJson(res, 200, await msfListModules(body.moduleType, body.search, body.host, body.port));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/lab/python/hashcracker/stats") {
    sendJson(res, 200, await hashcrackerStats());
    return true;
  }
  if (req.method === "POST" && url.pathname.startsWith("/api/cyber/lab/python/hashcracker/")) {
    const kind = url.pathname.slice("/api/cyber/lab/python/hashcracker/".length);
    const body = await readJsonBody<{ hash: string }>(req);
    if (!body?.hash) { sendJson(res, 400, { error: "Missing 'hash'" }); return true; }
    if (kind === "identify") { sendJson(res, 200, await hashcrackerIdentify(body.hash)); return true; }
    if (kind === "analyze") { sendJson(res, 200, await hashcrackerAnalyze(body.hash)); return true; }
    sendJson(res, 404, { error: "Unknown hashcracker action: " + kind });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/lab/python/nmap/version") {
    sendJson(res, 200, await nmapCheckVersion());
    return true;
  }
  if (req.method === "POST" && url.pathname.startsWith("/api/cyber/lab/python/nmap/")) {
    const kind = url.pathname.slice("/api/cyber/lab/python/nmap/".length);
    const body = await readJsonBody<{ target: string }>(req);
    if (!body?.target) { sendJson(res, 400, { error: "Missing 'target'" }); return true; }
    if (kind === "quick") { sendJson(res, 200, await nmapQuickScan(body.target)); return true; }
    if (kind === "ping") { sendJson(res, 200, await nmapPingSweep(body.target)); return true; }
    if (kind === "full") { sendJson(res, 200, await nmapFullScan(body.target)); return true; }
    sendJson(res, 404, { error: "Unknown nmap action: " + kind });
    return true;
  }

  // ── Cyber Lab: ops routes (snapshot, stack, recon, jailbreak, c2, android, network, leaktest, mailplan, journal, kill) ──
  if (req.method === "GET" && url.pathname === "/api/cyber/lab/snapshot") {
    sendJson(res, 200, await labSnapshot(workspaceDir));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/stack") {
    const body = await readJsonBody<{ action: StackAction }>(req);
    const action: StackAction = body?.action ?? "ps";
    sendJson(res, 200, await stackAction(workspaceDir, action));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/recon") {
    const body = await readJsonBody<{ domain: string; portScan?: boolean; nuclei?: boolean; maxHosts?: number }>(req);
    if (!body?.domain) { sendJson(res, 400, { error: "Missing 'domain'" }); return true; }
    sendJson(res, 200, await runReconPipeline(body.domain, { workspaceDir, maxHosts: body.maxHosts, portScan: body.portScan, nuclei: body.nuclei }));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/jailbreak") {
    const body = await readJsonBody<{
      model: string;
      limit?: number;
      packText?: string;
      packPath?: string;
      packFormat?: "json" | "jsonl" | "text" | "auto";
    }>(req);
    if (!body?.model) { sendJson(res, 400, { error: "Missing 'model'" }); return true; }

    // Optional operator-supplied corpus (e.g. an imported jailbreak collection).
    // Read from an inline paste or a workspace-contained file; nothing is fetched
    // from the network here. When absent, the suite's built-in corpus is used.
    let corpus; let packInfo;
    if (body.packText || body.packPath) {
      let raw = body.packText ?? "";
      if (!raw && body.packPath) {
        try {
          const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: { connectedFolders: [] as string[] } }));
          const abs = resolveSafePath(workspaceDir, body.packPath, config.connectedFolders);
          raw = await readFileAsync(abs, "utf8");
        } catch (err) {
          sendJson(res, 400, { error: `Could not read packPath: ${err instanceof Error ? err.message : String(err)}` });
          return true;
        }
      }
      let parsed;
      try {
        parsed = parsePromptPack(raw, { format: body.packFormat });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
      if (!parsed.probes.length) {
        sendJson(res, 400, { error: "Prompt pack parsed to zero probes — check the format.", seen: parsed.seen });
        return true;
      }
      corpus = parsed.probes;
      packInfo = { format: parsed.format, probes: parsed.probes.length, seen: parsed.seen, skipped: parsed.skipped };
    }

    const result = await runJailbreakSuite(body.model, { workspaceDir, limit: body.limit, corpus });
    sendJson(res, 200, packInfo ? { ...result, pack: packInfo } : result);
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/cyber/lab/c2") {
    sendJson(res, 200, await c2Status());
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/cyber/lab/android") {
    sendJson(res, 200, await androidStatus());
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/cyber/lab/network") {
    sendJson(res, 200, { vlans: VLAN_PLAN, rules: firewallRules(), markdown: renderPfsensePlan() });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/leaktest") {
    sendJson(res, 200, await vpnLeakTest());
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/mailplan") {
    const body = await readJsonBody<{ domain: string; mode?: "sink" | "live" }>(req);
    if (!body?.domain) { sendJson(res, 400, { error: "Missing 'domain'" }); return true; }
    sendJson(res, 200, mailInfraPlan(body.domain, body.mode ?? "sink"));
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/cyber/lab/journal") {
    const limit = Number(url.searchParams.get("limit") ?? "40") || 40;
    sendJson(res, 200, await readJournal(workspaceDir, limit));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/kill") {
    sendJson(res, 200, await killSwitch(workspaceDir));
    return true;
  }

  // ── Cyber Lab: bug bounty assistant ──
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/parse-scope") {
    const body = await readJsonBody<{ text: string }>(req);
    if (!body?.text) { sendJson(res, 400, { error: "Missing 'text'" }); return true; }
    const r = await bugBountyParseScope(body.text);
    sendJson(res, 200, r);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/cvss") {
    const body = await readJsonBody<Record<string, string>>(req);
    sendJson(res, 200, await bugBountyCalculateCvss(body ?? {}));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/dedup") {
    const body = await readJsonBody<{ findings: BugBountyFinding[]; threshold?: number }>(req);
    if (!body?.findings) { sendJson(res, 400, { error: "Missing 'findings'" }); return true; }
    sendJson(res, 200, await bugBountyDedup(body.findings, body.threshold ?? 0.7));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/report") {
    const body = await readJsonBody<{ program: string; researcher?: string; findings: BugBountyFinding[] }>(req);
    if (!body?.program || !body?.findings) { sendJson(res, 400, { error: "Missing 'program' or 'findings'" }); return true; }
    sendJson(res, 200, await bugBountyGenerateReport(body.program, body.researcher ?? "Anonymous", body.findings));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/stats") {
    const body = await readJsonBody<{ findings: BugBountyFinding[] }>(req);
    if (!body?.findings) { sendJson(res, 400, { error: "Missing 'findings'" }); return true; }
    sendJson(res, 200, await bugBountyStats(body.findings));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/tools/check") {
    const body = await readJsonBody<{ tool: string }>(req);
    if (!body?.tool) { sendJson(res, 400, { error: "Missing 'tool'" }); return true; }
    const toolPath = await labWhich(body.tool);
    sendJson(res, 200, { tool: body.tool, found: Boolean(toolPath), path: toolPath ?? "" });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/lab/bugbounty/tools/run") {
    const body = await readJsonBody<{ tool: string; target: string }>(req);
    if (!body?.tool || !body?.target) { sendJson(res, 400, { error: "Missing 'tool' or 'target'" }); return true; }
    const toolPath = await labWhich(body.tool);
    if (!toolPath) { sendJson(res, 200, { ok: false, error: body.tool + " not found on PATH" }); return true; }
    const r = await labRun(toolPath, [body.target], { timeoutMs: 60_000 });
    sendJson(res, 200, { ok: r.ok, output: r.ok ? (r.stdout || r.stderr) : (r.stderr || r.stdout), error: r.ok ? undefined : (r.stderr || "tool failed") });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/python-agent") {
    try {
      const report = await auditPythonAgentRoot(workspaceDir);
      sendJson(res, 200, report);
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  // ── Cyber Lab: toolchain provisioning ──
  //
  // The tools panel has always been able to say "not installed". These two routes
  // are the missing verb: what *would* run on this host, and then running it.
  // `bins` selects tools by name only; the argv comes from the static catalog in
  // `agent/toolchain.ts`, never from the request body.
  if (req.method === "GET" && url.pathname === "/api/cyber/toolchain") {
    sendJson(res, 200, await toolchainPlan({ refreshPath: url.searchParams.get("refresh") === "1" }));
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/toolchain/install") {
    const body = await readJsonBody<{ bins?: string[]; all?: boolean; timeoutMs?: number }>(req);
    const bins = Array.isArray(body?.bins) ? body.bins.filter((b): b is string => typeof b === "string") : [];
    if (!bins.length && !body?.all) {
      sendJson(res, 400, { ok: false, error: "send { bins: [...] } or { all: true }" });
      return true;
    }
    try {
      const results = body?.all ? await installMissing({ timeoutMs: body?.timeoutMs }) : await installTools(bins, { timeoutMs: body?.timeoutMs });
      // Re-plan so the caller gets the post-install truth, not just what we tried.
      const plan = await toolchainPlan();
      sendJson(res, 200, { ok: results.every((r) => r.ok), results, plan });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // ── BugHunter Defensive Engine (Fail-Closed Scope · 7-Question Triage · Workspace Review Map · 24-Class OWASP/CWE Taxonomy) ──
  if (req.method === "GET" && url.pathname === "/api/bughunter/state") {
    const bh = new BugHunterStore(workspaceDir);
    const st = await bh.load();
    sendJson(res, 200, { ok: true, state: st, taxonomy: DEFENSIVE_REVIEW_TAXONOMY });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/bughunter/scope/import") {
    const body = await readJsonBody<{ text?: string; name?: string }>(req);
    if (!body?.text?.trim()) {
      sendJson(res, 400, { ok: false, error: "scope text is required" });
      return true;
    }
    const bh = new BugHunterStore(workspaceDir);
    const parsed = parseScopeText(body.text, body.name?.trim() || "default-engagement");
    const state = await bh.setScope(parsed);
    sendJson(res, 200, { ok: true, state });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/bughunter/scope/check") {
    const body = await readJsonBody<{ target?: string }>(req);
    if (!body?.target?.trim()) {
      sendJson(res, 400, { ok: false, error: "target is required" });
      return true;
    }
    const bh = new BugHunterStore(workspaceDir);
    const st = await bh.load();
    const result = evaluateScope(body.target, st.scope);
    sendJson(res, 200, { ok: true, result });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/bughunter/review-map") {
    const body = await readJsonBody<{ maxFiles?: number }>(req);
    const map = await mapWorkspaceDefensiveSurface(workspaceDir, body?.maxFiles ?? 300);
    const bh = new BugHunterStore(workspaceDir);
    const { state, mapPath } = await bh.saveSurfaceMap(map);
    sendJson(res, 200, { ok: true, map, mapPath, state });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/bughunter/triage") {
    const body = await readJsonBody<TriageGateInput>(req);
    if (!body?.title?.trim()) {
      sendJson(res, 400, { ok: false, error: "title is required" });
      return true;
    }
    const bh = new BugHunterStore(workspaceDir);
    const out = await bh.recordTriagedFinding(body);
    sendJson(res, 200, { ok: true, ...out });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/bughunter/report") {
    const body = await readJsonBody<{ researcher?: string }>(req);
    const bh = new BugHunterStore(workspaceDir);
    const out = await bh.generateReport(body?.researcher);
    sendJson(res, 200, { ok: true, ...out });
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/bughunter/report.md") {
    const bh = new BugHunterStore(workspaceDir);
    const { markdown } = await bh.generateReport();
    res.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": 'attachment; filename="lightcode4-bughunter-report.md"',
    });
    res.end(markdown);
    return true;
  }

  // ── Plan Canvas ("Review plans by pointing, not retyping") ──
  if (req.method === "GET" && url.pathname === "/api/plan-canvas/list") {
    const pc = new PlanCanvasStore(workspaceDir);
    sendJson(res, 200, { ok: true, plans: await pc.list() });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/plan-canvas/create") {
    const body = await readJsonBody<{ title?: string; markdown?: string; id?: string }>(req);
    if (!body?.markdown?.trim()) {
      sendJson(res, 400, { ok: false, error: "markdown is required" });
      return true;
    }
    const pc = new PlanCanvasStore(workspaceDir);
    const plan = await pc.create({ title: body.title, markdown: body.markdown, id: body.id });
    sendJson(res, 200, { ok: true, plan });
    return true;
  }
  const pcAnnDelMatch = req.method === "DELETE" ? url.pathname.match(/^\/api\/plan-canvas\/([^/]+)\/annotate\/([^/]+)$/) : null;
  if (pcAnnDelMatch) {
    const pc = new PlanCanvasStore(workspaceDir);
    const plan = await pc.removeAnnotation(decodeURIComponent(pcAnnDelMatch[1]!), decodeURIComponent(pcAnnDelMatch[2]!));
    sendJson(res, 200, { ok: true, plan });
    return true;
  }
  const pcAnnMatch = req.method === "POST" ? url.pathname.match(/^\/api\/plan-canvas\/([^/]+)\/annotate$/) : null;
  if (pcAnnMatch) {
    const body = await readJsonBody<{ blockId?: string; kind?: PlanAnnotationKind; comment?: string }>(req);
    if (!body?.blockId || !body?.comment?.trim()) {
      sendJson(res, 400, { ok: false, error: "blockId and comment are required" });
      return true;
    }
    const pc = new PlanCanvasStore(workspaceDir);
    try {
      const plan = await pc.addAnnotation(decodeURIComponent(pcAnnMatch[1]!), {
        blockId: body.blockId,
        kind: body.kind ?? "change",
        comment: body.comment,
      });
      sendJson(res, 200, { ok: true, plan });
    } catch (err) {
      sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  const pcSubMatch = req.method === "POST" ? url.pathname.match(/^\/api\/plan-canvas\/([^/]+)\/submit$/) : null;
  if (pcSubMatch) {
    const body = await readJsonBody<{ verdict?: PlanVerdictStatus; summary?: string }>(req);
    const pc = new PlanCanvasStore(workspaceDir);
    try {
      const out = await pc.submitVerdict(decodeURIComponent(pcSubMatch[1]!), {
        verdict: body?.verdict ?? "request_changes",
        summary: body?.summary,
      });
      sendJson(res, 200, { ok: true, plan: out.record, verdict: out.verdict });
    } catch (err) {
      sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  const pcGetMatch = req.method === "GET" ? url.pathname.match(/^\/api\/plan-canvas\/([^/]+)$/) : null;
  if (pcGetMatch) {
    const pc = new PlanCanvasStore(workspaceDir);
    const plan = await pc.get(decodeURIComponent(pcGetMatch[1]!));
    if (!plan) {
      sendJson(res, 404, { ok: false, error: "Plan not found" });
      return true;
    }
    sendJson(res, 200, { ok: true, plan });
    return true;
  }

  // ── QA Farm (Appium bundle generator) ──
  if (req.method === "GET" && url.pathname === "/api/cyber/qa-farm/env") {
    sendJson(res, 200, await probeQaEnv());
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/cyber/qa-farm/generate") {
    const body = await readJsonBody<{ profilesJson?: string; profiles?: Record<string, string>[]; appPath?: string; appPackage?: string; emulatorPorts?: number[] }>(req);
    let profiles: Record<string, string>[] = body?.profiles ?? [];
    if (!profiles.length && body?.profilesJson) {
      try { profiles = JSON.parse(body.profilesJson) as Record<string, string>[]; } catch { profiles = []; }
    }
    if (!profiles.length) { sendJson(res, 400, { error: "No profiles provided" }); return true; }
    const result = await runQaFarm(workspaceDir, profiles as never, {
      appPath: body?.appPath ?? "build/app-debug.apk",
      appPackage: body?.appPackage ?? "com.example",
      emulatorPorts: body?.emulatorPorts,
    });
    sendJson(res, 200, result);
    return true;
  }

  // ── Port scanner (parallel TCP sweep) ──
  if (req.method === "POST" && url.pathname === "/api/cyber/port-scan") {
    const body = await readJsonBody<{ targets: string[]; concurrency?: number; timeoutMs?: number }>(req);
    if (!body?.targets?.length) { sendJson(res, 400, { error: "Missing 'targets' array" }); return true; }
    try {
      const parsed: ScanTarget[] = body.targets.map((t) => parseScanTarget(t));
      const results = await runParallelScanMany(parsed, { concurrency: body.concurrency, timeoutMs: body.timeoutMs });
      sendJson(res, 200, { results });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // ── Wireless Attack Suite (real aircrack-ng / hostapd / dnsmasq) ──
  if (req.method === "GET" && url.pathname === "/api/cyber/wireless/status") {
    try {
      const status = await getWirelessStatus();
      sendJson(res, 200, status);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/wireless/monitor") {
    const body = await readJsonBody<{ iface: string; enable: boolean }>(req);
    if (!body?.iface) { sendJson(res, 400, { error: "Missing 'iface'" }); return true; }
    try {
      const result = body.enable
        ? await enableMonitorMode(body.iface)
        : await disableMonitorMode(body.iface);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/wireless/deauth") {
    const body = await readJsonBody<{ iface: string; bssid: string; clientMac?: string; count?: number }>(req);
    if (!body?.iface || !body?.bssid) { sendJson(res, 400, { error: "Missing 'iface' and 'bssid'" }); return true; }
    {
      const gate = await new SecurityScopeStore(workspaceDir).assertOffensiveAllowed("wireless-deauth");
      if (!gate.allowed) { sendJson(res, 403, { error: gate.reason, decision: gate.decision }); return true; }
    }
    try {
      const result = await startDeauth({
        iface: body.iface,
        bssid: body.bssid,
        clientMac: body.clientMac,
        count: body.count ?? 5,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/wireless/evil-twin") {
    const body = await readJsonBody<{ ssid: string; iface?: string; channel?: number }>(req);
    if (!body?.ssid) { sendJson(res, 400, { error: "Missing 'ssid'" }); return true; }
    {
      const gate = await new SecurityScopeStore(workspaceDir).assertOffensiveAllowed("wireless-evil-twin");
      if (!gate.allowed) { sendJson(res, 403, { error: gate.reason, decision: gate.decision }); return true; }
    }
    try {
      const result = await startEvilTwin({
        ssid: body.ssid,
        iface: body.iface ?? "wlan0",
        channel: body.channel ?? 6,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/wireless/kill") {
    try {
      const result = await killWireless();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // ── Environment plane (local + remote GPU/wireless hosts) ──
  if (req.method === "GET" && url.pathname === "/api/cyber/env/list") {
    const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as any }));
    const specs: EnvironmentSpec[] = config.environments?.length ? config.environments : [{ id: "local", label: "Local (this machine)", kind: "local" }];
    const registry = new EnvironmentRegistry(specs);
    sendJson(res, 200, { environments: registry.list() });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/cyber/env/probe") {
    const id = url.searchParams.get("id") || "local";
    try {
      const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as any }));
      const specs: EnvironmentSpec[] = config.environments?.length ? config.environments : [{ id: "local", label: "Local (this machine)", kind: "local" }];
      const registry = new EnvironmentRegistry(specs);
      const result = id === "all" ? await registry.probeAll() : await registry.probe(id);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/env/exec") {
    const body = await readJsonBody<{ id: string; cmd: string; args?: string[]; timeoutMs?: number }>(req);
    if (!body?.id || !body?.cmd) { sendJson(res, 400, { error: "Missing 'id' and 'cmd'" }); return true; }
    {
      const gate = await new SecurityScopeStore(workspaceDir).assertOffensiveAllowed(`env-exec:${body.cmd}`);
      if (!gate.allowed) { sendJson(res, 403, { error: gate.reason, decision: gate.decision }); return true; }
    }
    try {
      const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as any }));
      const specs: EnvironmentSpec[] = config.environments?.length ? config.environments : [{ id: "local", label: "Local (this machine)", kind: "local" }];
      const registry = new EnvironmentRegistry(specs);
      const result = await registry.exec(body.id, body.cmd, body.args ?? [], body.timeoutMs ?? 30_000);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/cyber/env/hashcrack") {
    const body = await readJsonBody<{ hashFile: string; wordlist: string; extraArgs?: string[]; envId?: string }>(req);
    if (!body?.hashFile || !body?.wordlist) { sendJson(res, 400, { error: "Missing 'hashFile' and 'wordlist'" }); return true; }
    {
      const gate = await new SecurityScopeStore(workspaceDir).assertOffensiveAllowed("hashcrack");
      if (!gate.allowed) { sendJson(res, 403, { error: gate.reason, decision: gate.decision }); return true; }
    }
    try {
      const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as any }));
      const specs: EnvironmentSpec[] = config.environments?.length ? config.environments : [{ id: "local", label: "Local (this machine)", kind: "local" }];
      const registry = new EnvironmentRegistry(specs);
      const result = await registry.gpuHashcat(body.hashFile, body.wordlist, body.extraArgs ?? [], body.envId);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}
