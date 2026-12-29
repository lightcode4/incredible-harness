/**
 * Authorized security-tool runtime.
 *
 * This module is the containerized execution and provisioning boundary for the
 * Cyber Security section. It deliberately does not implement a shell: a run is
 * a fixed tool id plus validated arguments, and the generated Docker argv is
 * an array. The host's existing `SecurityScopeStore` remains the authorization
 * system for target URLs and the offensive-mode switch; this layer adds:
 *
 *   • a versioned tool/content manifest,
 *   • risk tiers and per-engagement human approvals,
 *   • hash-chained execution/provisioning audit records,
 *   • an ephemeral, resource-capped, non-privileged container profile,
 *   • audited image/content provisioning from fixed official sources.
 *
 * Container isolation is not a substitute for target authorization or network
 * egress control. A tool inside the container can still open sockets to hosts
 * not represented by its parsed target argument. Production deployments should
 * pair this runner with an egress proxy/firewall and a dedicated target network.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { maskSecretValue, SecurityScopeStore } from "./security-suite.ts";

// ── Types ─────────────────────────────────────────────────────────────

export type SecurityRiskTier =
  | "passive"
  | "analysis"
  | "active"
  | "credential"
  | "exploit"
  | "persistence"
  | "provision";

export type SecurityNetworkMode = "none" | "target" | "egress";

export type SecurityProvisionKind = "apt" | "git" | "github-release" | "docker-image";

export interface SecurityProvisionSpec {
  kind: SecurityProvisionKind;
  /** apt package names, git URL, release repo, or image reference. */
  source: string;
  packages?: string[];
  revision?: string;
  assetPattern?: string;
  /** Verification command run after install/clone. */
  verifyArgs?: string[];
}

export interface SecurityToolDefinition {
  id: string;
  bin: string;
  label: string;
  category: string;
  purpose: string;
  risk: SecurityRiskTier;
  versionArgs: string[];
  network: SecurityNetworkMode;
  /** Linux capabilities requested by this fixed tool profile. Only NET_RAW is allowed. */
  capabilities?: readonly string[];
  /** Override the phase-one Kali image. Must be pinned by digest in production. */
  image?: string;
  /** Package(s) installed by the generated Kali image. */
  packages?: string[];
  provision?: SecurityProvisionSpec;
  /** Heavy specialist tools get their own container profile. */
  specialist?: boolean;
  /** Some tools have no safe fixed CLI contract and must be run through a UI/API. */
  interactiveOnly?: boolean;
}

export interface SecurityContentBundle {
  id: string;
  label: string;
  purpose: string;
  kind: "git";
  url: string;
  /** Optional pinned commit/tag. A tag is still resolved to a commit at fetch time. */
  revision?: string;
  relativePath: string;
}

export interface ContainerVolume {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface ContainerResourceLimits {
  memoryBytes: number;
  cpus: number;
  pidsLimit: number;
  tmpfsBytes: number;
}

export interface ContainerSpec {
  name: string;
  image: string;
  command: string[];
  workdir: string;
  volumes: ContainerVolume[];
  network: string;
  extraHosts: string[];
  environment: Record<string, string>;
  resources: ContainerResourceLimits;
  timeoutMs: number;
  user: string;
  readOnlyRootfs: boolean;
  capDrop: string[];
  capAdd: string[];
  securityOptions: string[];
}

export interface SecurityToolRunInput {
  workspaceDir: string;
  engagementId: string;
  toolId: string;
  args?: string[];
  /** URL, host:port, or bare host. Parsed and scope-checked for network tools. */
  target?: string;
  approvalId?: string;
  approvalToken?: string;
  environment?: Record<string, string>;
  timeoutMs?: number;
  network?: SecurityNetworkMode;
  /** Acknowledgement that container egress is not additionally firewall-enforced. */
  allowUnfilteredEgress?: boolean;
  /** Optional container image override; `latest` is rejected unless explicitly allowed. */
  image?: string;
}

export interface SecurityExecutionResult {
  ok: boolean;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  containerName?: string;
  auditEventId: string;
  approvalUsed?: boolean;
}

export interface SecurityApprovalRequest {
  engagementId: string;
  toolId: string;
  risk: SecurityRiskTier;
  targetHost?: string;
  approvedBy: string;
  reason: string;
  expiresAt: number;
  maxUses?: number;
  /** Optional command/argument digest; exact argv matching is enforced when supplied. */
  argsHash?: string;
}

export interface SecurityApprovalRecord extends SecurityApprovalRequest {
  id: string;
  tokenHash: string;
  createdAt: number;
  used: number;
  status: "active" | "revoked" | "expired" | "exhausted";
}

export interface IssuedSecurityApproval {
  approvalId: string;
  token: string;
  expiresAt: number;
}

export type SecurityAuditEventType =
  | "execution_requested"
  | "execution_allowed"
  | "execution_denied"
  | "execution_completed"
  | "provision_requested"
  | "provision_completed"
  | "approval_issued"
  | "approval_consumed";

export interface SecurityAuditEvent {
  seq: number;
  id: string;
  ts: number;
  type: SecurityAuditEventType;
  engagementId?: string;
  toolId?: string;
  risk?: SecurityRiskTier;
  targetHost?: string;
  targetHash?: string;
  approvalId?: string;
  approvalTokenHash?: string;
  decision?: "allow" | "deny";
  reason?: string;
  command?: string[];
  exitCode?: number | null;
  durationMs?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
  provisionKind?: SecurityProvisionKind;
  sourceHash?: string;
  capabilities?: string[];
  prevHash: string;
  hash: string;
}

export type SecurityPolicyCode =
  | "unknown_tool"
  | "invalid_arguments"
  | "invalid_target"
  | "target_out_of_scope"
  | "engagement_required"
  | "offensive_mode_disabled"
  | "approval_required"
  | "approval_invalid"
  | "egress_not_enforced"
  | "provisioning_disabled"
  | "invalid_container_spec"
  | "docker_unavailable";

export class SecurityPolicyError extends Error {
  readonly code: SecurityPolicyCode;
  constructor(code: SecurityPolicyCode, message: string) {
    super(message);
    this.name = "SecurityPolicyError";
    this.code = code;
  }
}

export interface DockerProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface SecurityRuntimeOptions {
  contentDir?: string;
  defaultImage?: string;
  allowMutableImages?: boolean;
  egressEnforcement?: "none" | "proxy" | "firewall";
  runContainer?: (spec: ContainerSpec) => Promise<DockerProcessResult>;
  now?: () => number;
}

// ── Constants and catalog ─────────────────────────────────────────────

const DEFAULT_IMAGE = "lightcode4/security-kali:1.0.0";
const DEFAULT_WORKDIR = "/workspace";
const DEFAULT_CONTENT_DIR = "/opt/security-content";
const MAX_ARG_LENGTH = 8192;
const MAX_ARGS = 256;
const MAX_ENV_VALUE = 4096;
const OUTPUT_CAP = 512 * 1024;
const AUDIT_FILE = "security-runtime-audit.jsonl";
const APPROVAL_FILE = "security-approvals.json";
const CONTENT_DIRNAME = "security-content";

export const HIGH_RISK_TIERS: ReadonlySet<SecurityRiskTier> = new Set([
  "credential",
  "exploit",
  "persistence",
  "provision",
]);

export const NETWORK_ACTIVE_TIERS: ReadonlySet<SecurityRiskTier> = new Set([
  "active",
  "credential",
  "exploit",
  "persistence",
]);

/**
 * The phase-one catalog. Package names are Kali package names; provisioning
 * never runs `apt` at container runtime. The generated image is built once and
 * pinned by digest in production. Interactive-only specialist UIs remain
 * available through their existing workflows and are not arbitrary shells.
 */
export const SECURITY_TOOL_MANIFEST: readonly SecurityToolDefinition[] = [
  {
    id: "nmap", bin: "nmap", label: "Nmap", category: "recon", purpose: "Port, service and script scanning",
    risk: "active", versionArgs: ["--version"], network: "target", packages: ["nmap"],
    capabilities: ["NET_RAW"],
  },
  {
    id: "ffuf", bin: "ffuf", label: "ffuf", category: "content-discovery", purpose: "Fast web fuzzing and content discovery",
    risk: "active", versionArgs: ["-V"], network: "target", packages: ["ffuf"],
  },
  {
    id: "feroxbuster", bin: "feroxbuster", label: "feroxbuster", category: "content-discovery", purpose: "Recursive content discovery",
    risk: "active", versionArgs: ["--version"], network: "target", packages: ["feroxbuster"],
  },
  {
    id: "nuclei", bin: "nuclei", label: "Nuclei", category: "vulnerability-scan", purpose: "Template-based vulnerability scanning",
    risk: "active", versionArgs: ["-version"], network: "target", packages: ["nuclei"],
    provision: { kind: "apt", source: "nuclei", packages: ["nuclei"], verifyArgs: ["-version"] },
  },
  {
    id: "sqlmap", bin: "sqlmap", label: "sqlmap", category: "injection-testing", purpose: "SQL injection assessment",
    risk: "exploit", versionArgs: ["--version"], network: "target", packages: ["sqlmap"],
  },
  {
    id: "hydra", bin: "hydra", label: "Hydra", category: "credential-testing", purpose: "Credential testing against authorized services",
    risk: "credential", versionArgs: ["-h"], network: "target", packages: ["hydra"],
  },
  {
    id: "metasploit", bin: "msfconsole", label: "Metasploit Framework", category: "exploitation", purpose: "Exploit framework for approved engagements",
    risk: "exploit", versionArgs: ["--version"], network: "target", packages: ["metasploit-framework"], specialist: true,
  },
  {
    id: "impacket", bin: "impacket-getnpusers", label: "Impacket", category: "identity-testing", purpose: "Windows/AD protocol assessment tools",
    risk: "credential", versionArgs: ["-h"], network: "target", packages: ["impacket-scripts", "python3-impacket"], specialist: true,
  },
  {
    id: "responder", bin: "responder", label: "Responder", category: "identity-testing", purpose: "Authorized LLMNR/NBT-NS assessment",
    risk: "credential", versionArgs: ["--version"], network: "target", packages: ["responder"], specialist: true,
    capabilities: ["NET_RAW"],
  },
  {
    id: "evil-winrm", bin: "evil-winrm", label: "Evil-WinRM", category: "remote-management", purpose: "Authorized WinRM testing shell",
    risk: "exploit", versionArgs: ["-v"], network: "target", packages: ["evil-winrm"], specialist: true,
  },
  {
    id: "bloodhound", bin: "bloodhound-python", label: "BloodHound tooling", category: "identity-graph", purpose: "Active Directory collection and graph analysis",
    risk: "credential", versionArgs: ["--version"], network: "target", packages: ["bloodhound", "python3-bloodhound"], specialist: true,
  },
  {
    id: "sliver", bin: "sliver-server", label: "Sliver C2", category: "command-control", purpose: "Specialist C2 profile for approved red-team operations",
    risk: "persistence", versionArgs: ["version"], network: "egress", specialist: true, interactiveOnly: true,
    provision: {
      kind: "github-release",
      source: "BishopFox/sliver",
      assetPattern: "sliver_.*_linux_amd64\\.zip",
      verifyArgs: ["version"],
    },
  },
  {
    id: "ghidra", bin: "ghidra", label: "Ghidra/REA", category: "reverse-engineering", purpose: "Offline binary analysis and reverse engineering",
    risk: "analysis", versionArgs: ["--version"], network: "none", packages: ["ghidra"], specialist: true,
  },
];

export const SECURITY_CONTENT_BUNDLES: readonly SecurityContentBundle[] = [
  {
    id: "seclists",
    label: "SecLists",
    purpose: "Discovery, fuzzing and wordlist collections",
    kind: "git",
    url: "https://github.com/danielmiessler/SecLists.git",
    relativePath: "SecLists",
  },
  {
    id: "nuclei-templates",
    label: "Nuclei Templates",
    purpose: "Community vulnerability templates",
    kind: "git",
    url: "https://github.com/projectdiscovery/nuclei-templates.git",
    relativePath: "nuclei-templates",
  },
  {
    id: "payloads-all-the-things",
    label: "PayloadsAllTheThings",
    purpose: "Authorized payload and technique reference material",
    kind: "git",
    url: "https://github.com/swisskyrepo/PayloadsAllTheThings.git",
    relativePath: "PayloadsAllTheThings",
  },
  {
    id: "exploit-db",
    label: "Exploit Database",
    purpose: "Exploit and vulnerable-application reference index",
    kind: "git",
    url: "https://gitlab.com/exploit-database/exploitdb.git",
    relativePath: "exploitdb",
  },
];

export function toolDefinition(id: string): SecurityToolDefinition | undefined {
  return SECURITY_TOOL_MANIFEST.find((t) => t.id === id);
}

export function contentBundle(id: string): SecurityContentBundle | undefined {
  return SECURITY_CONTENT_BUNDLES.find((b) => b.id === id);
}

// ── Hashing and audit ─────────────────────────────────────────────────

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`)
    .join(",")}}`;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function eventHash(event: Omit<SecurityAuditEvent, "hash"> & { hash?: string }): string {
  const rest: Record<string, unknown> = { ...event };
  delete rest.hash;
  return sha256Hex(stableStringify(rest));
}

export class SecurityRuntimeAudit {
  private readonly filePath: string;

  constructor(workspaceDir: string) {
    this.filePath = path.join(path.resolve(workspaceDir), ".harness", AUDIT_FILE);
  }

  get path(): string {
    return this.filePath;
  }

  async append(input: Omit<SecurityAuditEvent, "seq" | "id" | "ts" | "prevHash" | "hash"> & {
    id?: string;
    ts?: number;
  }): Promise<SecurityAuditEvent> {
    const existing = await this.readAll();
    const prevHash = existing.at(-1)?.hash ?? "0".repeat(64);
    const event: SecurityAuditEvent = {
      ...input,
      seq: existing.length,
      id: input.id ?? `sec_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
      ts: input.ts ?? Date.now(),
      prevHash,
      hash: "",
    };
    event.hash = eventHash(event);
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, `${JSON.stringify(event)}\n`, { flag: "a" });
    return event;
  }

  async readAll(): Promise<SecurityAuditEvent[]> {
    let raw = "";
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch {
      return [];
    }
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SecurityAuditEvent);
  }

  /** Recompute every link. Throws on a missing field, tampered event or broken chain. */
  async verify(): Promise<{ ok: boolean; count: number; firstBadSeq?: number }> {
    const events = await this.readAll();
    let prev = "0".repeat(64);
    for (const event of events) {
      const { hash, ...rest } = event;
      if (event.prevHash !== prev || hash !== eventHash(rest)) {
        return { ok: false, count: events.length, firstBadSeq: event.seq };
      }
      prev = hash;
    }
    return { ok: true, count: events.length };
  }
}

// ── Approvals ────────────────────────────────────────────────────────

export class SecurityApprovalStore {
  private readonly filePath: string;

  constructor(workspaceDir: string) {
    this.filePath = path.join(path.resolve(workspaceDir), ".harness", APPROVAL_FILE);
  }

  get path(): string {
    return this.filePath;
  }

  async issue(input: SecurityApprovalRequest): Promise<IssuedSecurityApproval> {
    const now = Date.now();
    if (!input.engagementId?.trim()) throw new SecurityPolicyError("engagement_required", "An approval requires an engagement id.");
    if (!input.toolId?.trim()) throw new SecurityPolicyError("invalid_arguments", "An approval requires a tool id.");
    if (!input.approvedBy?.trim()) throw new SecurityPolicyError("invalid_arguments", "An approval requires an approver identity.");
    if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) {
      throw new SecurityPolicyError("invalid_arguments", "Approval expiry must be in the future.");
    }
    const token = randomBytes(24).toString("hex");
    const record: SecurityApprovalRecord = {
      ...input,
      id: `apr_${randomBytes(8).toString("hex")}`,
      tokenHash: sha256Hex(token),
      createdAt: now,
      used: 0,
      maxUses: input.maxUses ?? 1,
      status: "active",
    };
    const records = await this.readAll();
    records.push(record);
    await this.writeAll(records);
    return { approvalId: record.id, token, expiresAt: record.expiresAt };
  }

  async consume(input: {
    approvalId: string;
    token: string;
    engagementId: string;
    toolId: string;
    risk: SecurityRiskTier;
    targetHost?: string;
    argsHash?: string;
  }): Promise<SecurityApprovalRecord> {
    const records = await this.readAll();
    const idx = records.findIndex((r) => r.id === input.approvalId);
    if (idx < 0) throw new SecurityPolicyError("approval_invalid", "Approval not found.");
    const record = records[idx]!;
    const maxUses = record.maxUses ?? 1;
    const now = Date.now();
    if (record.status === "revoked") throw new SecurityPolicyError("approval_invalid", "Approval was revoked.");
    if (record.expiresAt <= now || record.used >= maxUses) {
      record.status = "expired";
      await this.writeAll(records);
      throw new SecurityPolicyError("approval_invalid", "Approval is expired or exhausted.");
    }
    if (record.tokenHash !== sha256Hex(input.token)) {
      throw new SecurityPolicyError("approval_invalid", "Approval token does not match.");
    }
    if (
      record.engagementId !== input.engagementId ||
      record.toolId !== input.toolId ||
      record.risk !== input.risk
    ) {
      throw new SecurityPolicyError("approval_invalid", "Approval is bound to a different engagement, tool, or risk tier.");
    }
    if (record.targetHost && input.targetHost && record.targetHost !== input.targetHost) {
      throw new SecurityPolicyError("approval_invalid", "Approval is bound to a different target host.");
    }
    if (record.argsHash && input.argsHash && record.argsHash !== input.argsHash) {
      throw new SecurityPolicyError("approval_invalid", "Approval arguments do not match the approved command.");
    }
    record.used += 1;
    if (record.used >= maxUses) record.status = "exhausted";
    records[idx] = record;
    await this.writeAll(records);
    return record;
  }

  async revoke(id: string): Promise<void> {
    const records = await this.readAll();
    const record = records.find((r) => r.id === id);
    if (record) {
      record.status = "revoked";
      await this.writeAll(records);
    }
  }

  async list(): Promise<SecurityApprovalRecord[]> {
    return await this.readAll();
  }

  private async readAll(): Promise<SecurityApprovalRecord[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { approvals?: SecurityApprovalRecord[] };
      return Array.isArray(parsed.approvals) ? parsed.approvals : [];
    } catch {
      return [];
    }
  }

  private async writeAll(approvals: SecurityApprovalRecord[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify({ version: 1, approvals }, null, 2), "utf8");
  }
}

// ── Target and argument validation ───────────────────────────────────

export function normalizeTargetHost(target?: string): { host: string; url: string } | undefined {
  const raw = target?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    throw new SecurityPolicyError("invalid_target", `Target is not a valid host or URL: ${maskSecretValue(raw)}`);
  }
  if (!url.hostname) throw new SecurityPolicyError("invalid_target", "Target URL has no hostname.");
  return { host: url.hostname.toLowerCase(), url: url.toString() };
}

export function validateToolArgs(args: string[] | undefined): string[] {
  const clean = args ?? [];
  if (clean.length > MAX_ARGS) throw new SecurityPolicyError("invalid_arguments", `Too many arguments (${clean.length} > ${MAX_ARGS}).`);
  return clean.map((arg) => {
    if (typeof arg !== "string") throw new SecurityPolicyError("invalid_arguments", "Every argument must be a string.");
    if (arg.includes("\0")) throw new SecurityPolicyError("invalid_arguments", "NUL bytes are not allowed in arguments.");
    if (arg.length > MAX_ARG_LENGTH) throw new SecurityPolicyError("invalid_arguments", "An argument exceeds the maximum length.");
    return arg;
  });
}

export function argsDigest(args: readonly string[]): string {
  return sha256Hex(JSON.stringify(args));
}

function redactArgs(args: readonly string[]): string[] {
  return args.map((arg) => maskSecretValue(arg));
}

// ── Container profile ────────────────────────────────────────────────

export function validateContainerSpec(spec: ContainerSpec): void {
  if (!spec.image?.trim()) throw new SecurityPolicyError("invalid_container_spec", "Container image is required.");
  if (!Array.isArray(spec.command) || spec.command.length === 0) {
    throw new SecurityPolicyError("invalid_container_spec", "Container command must be a non-empty argv array.");
  }
  if (/^(?:sh|bash|zsh|dash|fish|pwsh|powershell)(?:\.exe)?$/i.test(path.basename(spec.command[0]!))) {
    throw new SecurityPolicyError("invalid_container_spec", "Shell commands are disabled; invoke a fixed tool binary.");
  }
  if (spec.network === "host" || spec.network === "none:host") {
    throw new SecurityPolicyError("invalid_container_spec", "Host networking is disabled.");
  }
  if (spec.volumes.some((v) => /(?:^|\/)docker\.sock$/.test(v.source))) {
    throw new SecurityPolicyError("invalid_container_spec", "The Docker socket must not be mounted into a security tool.");
  }
  if (spec.environment && Object.keys(spec.environment).some((k) => /^DOCKER_/i.test(k) || /(?:PROXY)$/i.test(k))) {
    throw new SecurityPolicyError("invalid_container_spec", "Docker/proxy environment overrides are not allowed in the tool container.");
  }
  if (!Number.isFinite(spec.resources.memoryBytes) || spec.resources.memoryBytes < 128 * 1024 * 1024) {
    throw new SecurityPolicyError("invalid_container_spec", "Memory limit is below the minimum safe value.");
  }
  if (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs < 1000 || spec.timeoutMs > 60 * 60 * 1000) {
    throw new SecurityPolicyError("invalid_container_spec", "Timeout must be between 1 second and 1 hour.");
  }
  if (spec.capDrop.length !== 1 || spec.capDrop[0] !== "ALL") {
    throw new SecurityPolicyError("invalid_container_spec", "All Linux capabilities must be dropped.");
  }
  const allowedCaps = new Set(["NET_RAW"]);
  for (const cap of spec.capAdd) {
    if (!allowedCaps.has(cap)) {
      throw new SecurityPolicyError("invalid_container_spec", `Container capability is not allowed in phase one: ${cap}`);
    }
  }
  if (!spec.securityOptions.includes("no-new-privileges:true")) {
    throw new SecurityPolicyError("invalid_container_spec", "no-new-privileges is required.");
  }
}

export function buildDockerRunArgs(spec: ContainerSpec): string[] {
  validateContainerSpec(spec);
  const args = [
    "run", "--rm", "--name", spec.name,
    "--network", spec.network,
    "--memory", String(spec.resources.memoryBytes),
    "--memory-swap", String(spec.resources.memoryBytes),
    "--cpus", String(spec.resources.cpus),
    "--pids-limit", String(spec.resources.pidsLimit),
    "--read-only",
    "--tmpfs", `/tmp:rw,nosuid,nodev,size=${spec.resources.tmpfsBytes}`,
    "--cap-drop", "ALL",
    ...spec.capAdd.flatMap((cap) => ["--cap-add", cap]),
    "--security-opt", "no-new-privileges:true",
    "--user", spec.user,
    "--workdir", spec.workdir,
  ];
  for (const option of spec.securityOptions) {
    if (option !== "no-new-privileges:true") args.push("--security-opt", option);
  }
  for (const host of spec.extraHosts) args.push("--add-host", host);
  for (const volume of spec.volumes) {
    args.push("--volume", `${volume.source}:${volume.target}${volume.readOnly ? ":ro" : ""}`);
  }
  for (const [key, value] of Object.entries(spec.environment)) {
    args.push("--env", `${key}=${value}`);
  }
  args.push(spec.image, ...spec.command);
  return args;
}

async function spawnDocker(spec: ContainerSpec): Promise<DockerProcessResult> {
  const args = buildDockerRunArgs(spec);
  const started = Date.now();
  return await new Promise<DockerProcessResult>((resolve) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      settled = true;
      resolve({
        exitCode: null,
        signal: "SIGTERM",
        stdout,
        stderr: `${stderr}\nTimed out after ${spec.timeoutMs}ms.`,
        timedOut: true,
        durationMs: Date.now() - started,
      });
    }, spec.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8").slice(0, OUTPUT_CAP - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.toString("utf8").slice(0, OUTPUT_CAP - stderr.length);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: null,
        signal: null,
        stdout,
        stderr: `${stderr}\n${error.message}`,
        timedOut: false,
        durationMs: Date.now() - started,
      });
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        stdout,
        stderr,
        timedOut: false,
        durationMs: Date.now() - started,
      });
    });
  });
}

// ── Provisioning ──────────────────────────────────────────────────────

export function validatePinnedImage(image: string, allowMutable = false): void {
  if (!image.includes("@sha256:")) {
    if (!allowMutable || /(?:^|:)latest$/.test(image)) {
      throw new SecurityPolicyError(
        "invalid_container_spec",
        "Container images must be pinned by digest. Set allowMutableImages only for an explicitly audited local build.",
      );
    }
  }
}

export function kaliPackagesFromManifest(): string[] {
  return [...new Set(
    SECURITY_TOOL_MANIFEST.flatMap((tool) => tool.packages ?? []),
  )].sort();
}

export function buildKaliDockerfile(input: {
  baseImage: string;
  packages: readonly string[];
  allowMutableBase?: boolean;
}): string {
  validatePinnedImage(input.baseImage, input.allowMutableBase);
  const packages = [...new Set(input.packages)].sort();
  if (packages.length === 0) throw new SecurityPolicyError("invalid_arguments", "At least one package is required.");
  return [
    `FROM ${input.baseImage}`,
    "ENV DEBIAN_FRONTEND=noninteractive",
    "RUN apt-get update \\",
    "    && apt-get install -y --no-install-recommends " + packages.join(" ") + " \\",
    "    && apt-get clean \\",
    "    && rm -rf /var/lib/apt/lists/*",
    `RUN useradd --create-home --uid 1000 security`,
    "USER security",
    `WORKDIR ${DEFAULT_WORKDIR}`,
  ].join("\n");
}

export function buildGitCloneArgs(bundle: SecurityContentBundle, targetDir: string): string[] {
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$|^https:\/\/gitlab\.com\/[A-Za-z0-9_./-]+\.git$/.test(bundle.url)) {
    throw new SecurityPolicyError("invalid_arguments", "Only the fixed official HTTPS git sources in the content manifest are allowed.");
  }
  return ["clone", bundle.url, targetDir];
}

// ── Runtime orchestration ────────────────────────────────────────────

export class SecurityToolRuntime {
  private readonly scope: SecurityScopeStore;
  private readonly approvals: SecurityApprovalStore;
  private readonly audit: SecurityRuntimeAudit;
  private readonly workspaceDir: string;
  private readonly contentDir: string;
  private readonly defaultImage: string;
  private readonly allowMutableImages: boolean;
  private readonly egressEnforcement: "none" | "proxy" | "firewall";
  private readonly runContainerImpl: (spec: ContainerSpec) => Promise<DockerProcessResult>;
  private readonly now: () => number;

  constructor(workspaceDir: string, options: SecurityRuntimeOptions = {}) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.scope = new SecurityScopeStore(this.workspaceDir);
    this.approvals = new SecurityApprovalStore(this.workspaceDir);
    this.audit = new SecurityRuntimeAudit(this.workspaceDir);
    this.contentDir = path.resolve(options.contentDir ?? path.join(this.workspaceDir, ".harness", CONTENT_DIRNAME));
    this.defaultImage = options.defaultImage ?? DEFAULT_IMAGE;
    this.allowMutableImages = options.allowMutableImages ?? false;
    this.egressEnforcement = options.egressEnforcement ?? "none";
    this.runContainerImpl = options.runContainer ?? spawnDocker;
    this.now = options.now ?? Date.now;
  }

  get auditLog(): SecurityRuntimeAudit {
    return this.audit;
  }

  get approvalsStore(): SecurityApprovalStore {
    return this.approvals;
  }

  get contentRoot(): string {
    return this.contentDir;
  }

  async issueApproval(input: SecurityApprovalRequest): Promise<IssuedSecurityApproval> {
    const issued = await this.approvals.issue(input);
    await this.audit.append({
      type: "approval_issued",
      engagementId: input.engagementId,
      toolId: input.toolId,
      risk: input.risk,
      targetHost: input.targetHost,
      approvalId: issued.approvalId,
      approvalTokenHash: sha256Hex(issued.token),
      reason: input.reason,
    });
    return issued;
  }

  async execute(input: SecurityToolRunInput): Promise<SecurityExecutionResult> {
    const tool = toolDefinition(input.toolId);
    const args = validateToolArgs(input.args);
    const started = this.now();
    const target = normalizeTargetHost(input.target);
    const auditBase = {
      engagementId: input.engagementId || undefined,
      toolId: input.toolId,
      risk: tool?.risk,
      targetHost: target?.host,
      targetHash: target ? sha256Hex(target.url) : undefined,
      command: redactArgs([tool?.bin ?? input.toolId, ...args]),
      capabilities: tool?.capabilities ? [...tool.capabilities] : undefined,
    };

    await this.audit.append({ type: "execution_requested", ...auditBase });

    try {
      if (!tool) throw new SecurityPolicyError("unknown_tool", `Unknown security tool: ${input.toolId}`);
      if (!input.engagementId?.trim()) {
        throw new SecurityPolicyError("engagement_required", "An engagement id is required for security tool execution.");
      }
      if (tool.interactiveOnly) {
        throw new SecurityPolicyError("invalid_arguments", `${tool.label} is an interactive specialist tool. Use its dedicated UI/API profile rather than a fixed CLI execution.`);
      }

      const networkMode = input.network ?? tool.network;
      const needsNetwork = networkMode !== "none" || NETWORK_ACTIVE_TIERS.has(tool.risk);

      if (target && needsNetwork) {
        const scopeResult = await this.scope.isUrlAllowed(target.url, { action: `security-tool:${tool.id}` });
        if (!scopeResult.allowed) {
          throw new SecurityPolicyError("target_out_of_scope", scopeResult.reason ?? "Target is outside the authorized scope.");
        }
      } else if (NETWORK_ACTIVE_TIERS.has(tool.risk) && !target) {
        throw new SecurityPolicyError("invalid_target", `${tool.label} requires an in-scope target for this risk tier.`);
      }

      if (tool.risk !== "passive" && tool.risk !== "analysis") {
        const offensive = await this.scope.assertOffensiveAllowed(`security-tool:${tool.id}:${tool.risk}`);
        if (!offensive.allowed) {
          throw new SecurityPolicyError("offensive_mode_disabled", offensive.reason ?? "Offensive mode is disabled.");
        }
      }

      let approvalUsed = false;
      if (HIGH_RISK_TIERS.has(tool.risk)) {
        if (!input.approvalId || !input.approvalToken) {
          throw new SecurityPolicyError("approval_required", `${tool.label} requires a valid engagement approval.`);
        }
        const approval = await this.approvals.consume({
          approvalId: input.approvalId,
          token: input.approvalToken,
          engagementId: input.engagementId,
          toolId: tool.id,
          risk: tool.risk,
          targetHost: target?.host,
          argsHash: argsDigest(args),
        });
        approvalUsed = true;
        await this.audit.append({
          type: "approval_consumed",
          ...auditBase,
          approvalId: approval.id,
          approvalTokenHash: approval.tokenHash,
          decision: "allow",
        });
      }

      if (HIGH_RISK_TIERS.has(tool.risk) && this.egressEnforcement === "none" && input.allowUnfilteredEgress !== true) {
        throw new SecurityPolicyError(
          "egress_not_enforced",
          "High-risk execution requires an egress proxy/firewall policy or explicit unfiltered-egress acknowledgement.",
        );
      }

      const image = input.image ?? tool.image ?? this.defaultImage;
      validatePinnedImage(image, this.allowMutableImages);
      const volumes: ContainerVolume[] = [
        { source: this.workspaceDir, target: DEFAULT_WORKDIR, readOnly: false },
      ];
      const contentMount = path.join(this.contentDir, tool.id);
      if (this.existsMaybe(contentMount)) {
        volumes.push({ source: contentMount, target: DEFAULT_CONTENT_DIR, readOnly: true });
      }

      const spec: ContainerSpec = {
        name: `lc4-sec-${tool.id}-${randomBytes(5).toString("hex")}`,
        image,
        command: [tool.bin, ...args],
        workdir: DEFAULT_WORKDIR,
        volumes,
        network: networkMode === "none" ? "none" : "bridge",
        // Native Linux Docker has no automatic host.docker.internal DNS name.
        // Docker Desktop (macOS/Windows/WSL2) provides it; adding it on Linux
        // resolves to the host gateway for the local model endpoint.
        extraHosts: process.platform === "linux" ? ["host.docker.internal:host-gateway"] : [],
        environment: this.sanitizeEnvironment(input.environment),
        resources: {
          memoryBytes: 2 * 1024 ** 3,
          cpus: 2,
          pidsLimit: 256,
          tmpfsBytes: 512 * 1024 ** 2,
        },
        timeoutMs: input.timeoutMs ?? 10 * 60 * 1000,
        user: "1000:1000",
        readOnlyRootfs: true,
        capDrop: ["ALL"],
        capAdd: tool.capabilities ? [...tool.capabilities] : [],
        securityOptions: ["no-new-privileges:true"],
      };

      await this.audit.append({
        type: "execution_allowed",
        ...auditBase,
        approvalId: input.approvalId,
        decision: "allow",
        reason: approvalUsed ? "approved" : "policy-allowed",
      });

      const result = await this.runContainerImpl(spec);
      const durationMs = this.now() - started;
      const completion = await this.audit.append({
        type: "execution_completed",
        ...auditBase,
        approvalId: input.approvalId,
        exitCode: result.exitCode,
        durationMs,
        stdoutBytes: Buffer.byteLength(result.stdout),
        stderrBytes: Buffer.byteLength(result.stderr),
      });

      return {
        ok: result.exitCode === 0 && !result.timedOut,
        ...result,
        durationMs,
        containerName: spec.name,
        auditEventId: completion.id,
        approvalUsed,
      };
    } catch (error) {
      const policy = error instanceof SecurityPolicyError ? error : undefined;
      await this.audit.append({
        type: "execution_denied",
        ...auditBase,
        approvalId: input.approvalId,
        decision: "deny",
        reason: error instanceof Error ? maskSecretValue(error.message) : String(error),
      });
      if (policy) throw policy;
      throw error;
    }
  }

  async provisionKaliImage(input: {
    engagementId: string;
    approvedBy: string;
    reason: string;
    baseImage: string;
    packages?: readonly string[];
    timeoutMs?: number;
    allowMutableBase?: boolean;
  }): Promise<{ image: string; dockerfile: string; result: DockerProcessResult }> {
    const offensive = await this.scope.assertOffensiveAllowed("security-provision:image");
    if (!offensive.allowed) {
      throw new SecurityPolicyError("offensive_mode_disabled", offensive.reason ?? "Offensive mode is disabled.");
    }
    const packages = input.packages?.length ? input.packages : kaliPackagesFromManifest();
    const dockerfile = buildKaliDockerfile({
      baseImage: input.baseImage,
      packages,
      allowMutableBase: input.allowMutableBase ?? this.allowMutableImages,
    });
    const image = this.defaultImage;
    const approval = await this.approvals.issue({
      engagementId: input.engagementId,
      toolId: "kali-image-provisioning",
      risk: "provision",
      approvedBy: input.approvedBy,
      reason: input.reason,
      expiresAt: Date.now() + 60 * 60 * 1000,
      maxUses: 1,
      argsHash: sha256Hex(dockerfile),
    });
    await this.approvals.consume({
      approvalId: approval.approvalId,
      token: approval.token,
      engagementId: input.engagementId,
      toolId: "kali-image-provisioning",
      risk: "provision",
      argsHash: sha256Hex(dockerfile),
    });
    await this.audit.append({
      type: "approval_consumed",
      engagementId: input.engagementId,
      toolId: "kali-image-provisioning",
      risk: "provision",
      approvalId: approval.approvalId,
      approvalTokenHash: sha256Hex(approval.token),
      decision: "allow",
    });
    await this.audit.append({
      type: "provision_requested",
      engagementId: input.engagementId,
      toolId: "kali-image-provisioning",
      risk: "provision",
      approvalId: approval.approvalId,
      provisionKind: "apt",
      sourceHash: sha256Hex(input.baseImage),
      command: ["docker", "build", "-t", image, "-f", "-"],
    });

    const result = await this.runDockerBuild({ image, dockerfile, timeoutMs: input.timeoutMs });
    await this.audit.append({
      type: "provision_completed",
      engagementId: input.engagementId,
      toolId: "kali-image-provisioning",
      risk: "provision",
      approvalId: approval.approvalId,
      provisionKind: "apt",
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutBytes: Buffer.byteLength(result.stdout),
      stderrBytes: Buffer.byteLength(result.stderr),
    });
    if (result.exitCode !== 0) {
      throw new Error(`Kali image build failed: ${maskSecretValue(result.stderr || result.stdout).slice(-1200)}`);
    }
    return { image, dockerfile, result };
  }

  async provisionContent(input: {
    engagementId: string;
    bundleId: string;
    approvedBy: string;
    reason: string;
    timeoutMs?: number;
  }): Promise<{ bundle: SecurityContentBundle; targetDir: string; result: DockerProcessResult }> {
    const offensive = await this.scope.assertOffensiveAllowed("security-provision:content");
    if (!offensive.allowed) {
      throw new SecurityPolicyError("offensive_mode_disabled", offensive.reason ?? "Offensive mode is disabled.");
    }
    const bundle = contentBundle(input.bundleId);
    if (!bundle) throw new SecurityPolicyError("unknown_tool", `Unknown content bundle: ${input.bundleId}`);
    const targetDir = path.join(this.contentDir, bundle.relativePath);
    const argsHash = sha256Hex(bundle.url + (bundle.revision ?? ""));
    const approval = await this.approvals.issue({
      engagementId: input.engagementId,
      toolId: `content:${bundle.id}`,
      risk: "provision",
      approvedBy: input.approvedBy,
      reason: input.reason,
      expiresAt: Date.now() + 60 * 60 * 1000,
      maxUses: 1,
      argsHash,
    });
    await this.approvals.consume({
      approvalId: approval.approvalId,
      token: approval.token,
      engagementId: input.engagementId,
      toolId: `content:${bundle.id}`,
      risk: "provision",
      argsHash,
    });
    await this.audit.append({
      type: "approval_consumed",
      engagementId: input.engagementId,
      toolId: `content:${bundle.id}`,
      risk: "provision",
      approvalId: approval.approvalId,
      approvalTokenHash: sha256Hex(approval.token),
      decision: "allow",
    });
    await mkdir(path.dirname(targetDir), { recursive: true });
    const args = buildGitCloneArgs(bundle, targetDir);
    await this.audit.append({
      type: "provision_requested",
      engagementId: input.engagementId,
      toolId: `content:${bundle.id}`,
      risk: "provision",
      approvalId: approval.approvalId,
      provisionKind: "git",
      sourceHash: sha256Hex(bundle.url),
      command: ["git", ...args],
    });
    const result = await spawnLocalProcess("git", args, { timeoutMs: input.timeoutMs ?? 30 * 60 * 1000, cwd: this.contentDir });
    await this.audit.append({
      type: "provision_completed",
      engagementId: input.engagementId,
      toolId: `content:${bundle.id}`,
      risk: "provision",
      approvalId: approval.approvalId,
      provisionKind: "git",
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutBytes: Buffer.byteLength(result.stdout),
      stderrBytes: Buffer.byteLength(result.stderr),
    });
    if (result.exitCode !== 0) {
      throw new Error(`Content provisioning failed for ${bundle.id}: ${maskSecretValue(result.stderr || result.stdout).slice(-1200)}`);
    }
    return { bundle, targetDir, result };
  }

  private sanitizeEnvironment(env: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, raw] of Object.entries(env ?? {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new SecurityPolicyError("invalid_arguments", `Invalid environment variable name: ${key}`);
      if (/^(DOCKER_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)) {
        throw new SecurityPolicyError("invalid_arguments", `Environment override is blocked: ${key}`);
      }
      if (typeof raw !== "string" || raw.length > MAX_ENV_VALUE) throw new SecurityPolicyError("invalid_arguments", `Environment value for ${key} is invalid.`);
      out[key] = raw;
    }
    return out;
  }

  private existsMaybe(target: string): boolean {
    try {
      return existsSync(target);
    } catch {
      return false;
    }
  }

  private async runDockerBuild(input: { image: string; dockerfile: string; timeoutMs?: number }): Promise<DockerProcessResult> {
    const contextDir = path.join(this.workspaceDir, ".harness", "security-image-build");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, "Dockerfile"), input.dockerfile, "utf8");
    return await spawnLocalProcess(
      "docker",
      ["build", "--file", path.join(contextDir, "Dockerfile"), "--tag", input.image, contextDir],
      { timeoutMs: input.timeoutMs ?? 30 * 60 * 1000 },
    );
  }
}

async function spawnLocalProcess(
  command: string,
  args: string[],
  options: { timeoutMs: number; cwd?: string },
): Promise<DockerProcessResult> {
  const started = Date.now();
  return await new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      resolve({ exitCode: null, signal: "SIGTERM", stdout, stderr, timedOut: true, durationMs: Date.now() - started });
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8").slice(0, OUTPUT_CAP - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.toString("utf8").slice(0, OUTPUT_CAP - stderr.length);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: null, signal: null, stdout, stderr: error.message, timedOut: false, durationMs: Date.now() - started });
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, signal, stdout, stderr, timedOut: false, durationMs: Date.now() - started });
    });
  });
}
