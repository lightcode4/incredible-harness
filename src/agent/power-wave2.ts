import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeUnifiedDiff } from "./checkpoint.ts";
import { estimateUsageCostUsd } from "./harness.ts";
import { decideHybridRoute } from "./intelligence-stores.ts";
import { estimateTextTokens } from "./tokenizer.ts";
import type { UsageTracker } from "./usage.ts";
import type { LLMProvider } from "./types.ts";

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/* ============================================================================
 * 1. Side-by-Side Model / Skill A/B Comparison
 * ============================================================================ */

export interface AbVariantSpec {
  label: string;
  provider: LLMProvider;
  providerName: string;
  model: string;
  systemPrompt: string;
  skillId?: string;
}

export interface AbVariantResult {
  label: string;
  providerName: string;
  model: string;
  skillId?: string;
  output: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  costUsd: number;
  error?: string;
}

export interface AbRunRecord {
  id: string;
  ts: number;
  prompt: string;
  variantA: AbVariantResult;
  variantB: AbVariantResult;
  winner?: "A" | "B";
}

export async function runSideBySideAb(
  prompt: string,
  variantA: AbVariantSpec,
  variantB: AbVariantSpec,
): Promise<AbRunRecord> {
  const execOne = async (spec: AbVariantSpec): Promise<AbVariantResult> => {
    const started = Date.now();
    try {
      const resp = await spec.provider.complete({
        model: spec.model,
        systemPrompt: spec.systemPrompt,
        messages: [{ role: "user", content: prompt }],
        tools: [],
      });
      const latencyMs = Date.now() - started;
      const inTok = resp.usage?.inputTokens ?? estimateTextTokens((spec.systemPrompt ?? "") + prompt);
      const outTok = resp.usage?.outputTokens ?? estimateTextTokens(resp.content || "");
      const costUsd = estimateUsageCostUsd(
        { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok },
        spec.providerName,
        spec.model,
      );
      return {
        label: spec.label,
        providerName: spec.providerName,
        model: spec.model,
        skillId: spec.skillId,
        output: resp.content || "",
        inputTokens: inTok,
        outputTokens: outTok,
        latencyMs,
        costUsd,
      };
    } catch (err) {
      return {
        label: spec.label,
        providerName: spec.providerName,
        model: spec.model,
        skillId: spec.skillId,
        output: "",
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: Date.now() - started,
        costUsd: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const [aRes, bRes] = await Promise.all([execOne(variantA), execOne(variantB)]);
  return {
    id: makeId("ab"),
    ts: Date.now(),
    prompt,
    variantA: aRes,
    variantB: bRes,
  };
}

/* ============================================================================
 * 2. Session Branch Graph (Visual Tree of Forks & Rewinds)
 * ============================================================================ */

export interface BranchNode {
  sessionId: string;
  parentId?: string;
  forkAtMsgIdx?: number;
  kind: "root" | "fork" | "rewind";
  title: string;
  createdAt: number;
}

export class SessionBranchGraphStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "branch-graph.json");
  }

  async list(): Promise<BranchNode[]> {
    return readJson<BranchNode[]>(this.filePath, []);
  }

  async recordBranch(node: Omit<BranchNode, "createdAt"> & { createdAt?: number }): Promise<BranchNode> {
    const nodes = await this.list();
    const existing = nodes.find((n) => n.sessionId === node.sessionId);
    const entry: BranchNode = {
      sessionId: node.sessionId,
      parentId: node.parentId,
      forkAtMsgIdx: node.forkAtMsgIdx,
      kind: node.kind,
      title: node.title || node.sessionId,
      createdAt: node.createdAt ?? Date.now(),
    };
    if (existing) {
      Object.assign(existing, entry);
    } else {
      nodes.push(entry);
    }
    await writeJson(this.filePath, nodes.slice(-400));
    return entry;
  }

  async buildTree(
    sessions: Array<{ sessionId: string; title?: string; updatedAt: number; messageCount?: number }>,
  ): Promise<{
    nodes: Array<BranchNode & { messageCount: number; updatedAt: number; children: string[] }>;
    roots: string[];
  }> {
    const saved = await this.list();
    const byId = new Map<string, BranchNode & { messageCount: number; updatedAt: number; children: string[] }>();

    for (const s of sessions) {
      const meta = saved.find((n) => n.sessionId === s.sessionId);
      byId.set(s.sessionId, {
        sessionId: s.sessionId,
        parentId: meta?.parentId,
        forkAtMsgIdx: meta?.forkAtMsgIdx,
        kind: meta?.kind ?? "root",
        title: s.title || meta?.title || s.sessionId,
        createdAt: meta?.createdAt ?? s.updatedAt,
        messageCount: s.messageCount ?? 0,
        updatedAt: s.updatedAt,
        children: [],
      });
    }
    for (const n of saved) {
      if (!byId.has(n.sessionId)) {
        byId.set(n.sessionId, { ...n, messageCount: 0, updatedAt: n.createdAt, children: [] });
      }
    }

    const roots: string[] = [];
    for (const node of byId.values()) {
      if (node.parentId && byId.has(node.parentId) && node.parentId !== node.sessionId) {
        byId.get(node.parentId)!.children.push(node.sessionId);
      } else {
        roots.push(node.sessionId);
      }
    }

    return { nodes: Array.from(byId.values()), roots };
  }
}

/* ============================================================================
 * 3. Diff-First Artifact Board Helper (Version Diffs + Bundle Export)
 * ============================================================================ */

export function diffArtifactVersions(
  title: string,
  oldContent: string,
  newContent: string,
  fromVersion: number,
  toVersion: number,
): { diff: string; fromVersion: number; toVersion: number; title: string } {
  const safeName = (title || "artifact").replace(/[^a-zA-Z0-9._-]+/g, "-");
  return {
    title,
    fromVersion,
    toVersion,
    diff: computeUnifiedDiff(`${safeName}@v${fromVersion}`, oldContent || "", newContent || ""),
  };
}

/* ============================================================================
 * 4. Change / Decision Log (ADR — Architectural Decision Records)
 * ============================================================================ */

export interface AdrRecord {
  id: string;
  number: number;
  title: string;
  decision: string;
  alternatives?: string;
  rationale?: string;
  status: "accepted" | "proposed" | "superseded";
  sessionId?: string;
  sessionTitle?: string;
  turnIndex?: number;
  projectId?: string;
  createdAt: number;
}

export function extractAdrCandidates(
  userPrompt: string,
  assistantReply: string,
): Array<{ title: string; decision: string; alternatives?: string }> {
  const out: Array<{ title: string; decision: string; alternatives?: string }> = [];
  const seen = new Set<string>();
  const combined = `${userPrompt}\n${assistantReply}`;
  const lines = combined.split(/\r?\n|(?<=[.!?])\s+/);

  for (const raw of lines) {
    const s = raw.replace(/^[-*•#>\s]+/, "").trim();
    if (s.length < 18 || s.length > 260) continue;
    const choseOver = s.match(/\b(?:chose|chosen|picked|selected|use|using|switched to|adopt(?:ed|ing)?|prefer(?:red)?)\s+([^,.;]{3,60})\s+(?:over|instead of|rather than)\s+([^,.;]{3,60})/i);
    if (choseOver) {
      const chosen = choseOver[1]!.trim();
      const alt = choseOver[2]!.trim();
      const title = `Use ${chosen} over ${alt}`.slice(0, 80);
      const key = title.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ title, decision: s, alternatives: alt });
      }
      continue;
    }
    const adrPrefix = s.match(/^(?:ADR|Architecture Decision|Decision):\s*(.+)$/i);
    if (adrPrefix?.[1]) {
      const dec = adrPrefix[1].trim();
      const title = dec.slice(0, 72);
      const key = title.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ title, decision: dec });
      }
    }
  }
  return out.slice(0, 3);
}

export class AdrStore {
  private readonly jsonPath: string;
  private readonly mdPath: string;

  constructor(workspaceDir: string) {
    const base = path.resolve(workspaceDir);
    this.jsonPath = path.join(base, ".harness", "adrs.json");
    this.mdPath = path.join(base, ".harness", "ADR.md");
  }

  async list(projectId?: string): Promise<AdrRecord[]> {
    const all = await readJson<AdrRecord[]>(this.jsonPath, []);
    const filtered = projectId ? all.filter((a) => a.projectId === projectId) : all;
    return filtered.sort((a, b) => b.number - a.number);
  }

  async add(input: {
    title: string;
    decision: string;
    alternatives?: string;
    rationale?: string;
    status?: AdrRecord["status"];
    sessionId?: string;
    sessionTitle?: string;
    turnIndex?: number;
    projectId?: string;
  }): Promise<AdrRecord> {
    const all = await readJson<AdrRecord[]>(this.jsonPath, []);
    const norm = input.title.trim().toLowerCase();
    const dup = all.find((a) => a.title.trim().toLowerCase() === norm);
    if (dup) return dup;
    const nextNum = all.reduce((m, a) => Math.max(m, a.number || 0), 0) + 1;
    const rec: AdrRecord = {
      id: makeId("adr"),
      number: nextNum,
      title: input.title.trim().slice(0, 100),
      decision: input.decision.trim().slice(0, 500),
      alternatives: input.alternatives?.trim().slice(0, 200),
      rationale: input.rationale?.trim().slice(0, 400),
      status: input.status ?? "accepted",
      sessionId: input.sessionId,
      sessionTitle: input.sessionTitle,
      turnIndex: input.turnIndex,
      projectId: input.projectId,
      createdAt: Date.now(),
    };
    all.unshift(rec);
    await writeJson(this.jsonPath, all);
    await this.writeMarkdown(all);
    return rec;
  }

  async extractFromTurn(input: {
    userPrompt: string;
    assistantReply: string;
    sessionId?: string;
    sessionTitle?: string;
    turnIndex?: number;
    projectId?: string;
  }): Promise<AdrRecord[]> {
    const cands = extractAdrCandidates(input.userPrompt, input.assistantReply);
    const saved: AdrRecord[] = [];
    for (const c of cands) {
      const rec = await this.add({
        title: c.title,
        decision: c.decision,
        alternatives: c.alternatives,
        sessionId: input.sessionId,
        sessionTitle: input.sessionTitle,
        turnIndex: input.turnIndex,
        projectId: input.projectId,
      });
      saved.push(rec);
    }
    return saved;
  }

  async updateStatus(id: string, status: AdrRecord["status"]): Promise<AdrRecord | null> {
    const all = await readJson<AdrRecord[]>(this.jsonPath, []);
    const item = all.find((a) => a.id === id);
    if (!item) return null;
    item.status = status;
    await writeJson(this.jsonPath, all);
    await this.writeMarkdown(all);
    return item;
  }

  async remove(id: string): Promise<boolean> {
    const all = await readJson<AdrRecord[]>(this.jsonPath, []);
    const next = all.filter((a) => a.id !== id);
    if (next.length === all.length) return false;
    await writeJson(this.jsonPath, next);
    await this.writeMarkdown(next);
    return true;
  }

  private async writeMarkdown(all: AdrRecord[]): Promise<void> {
    const lines = [
      "# Architecture Decision Records (ADR)",
      "",
      ...all
        .slice()
        .sort((a, b) => a.number - b.number)
        .flatMap((a) => [
          `## ADR-${String(a.number).padStart(3, "0")}: ${a.title}`,
          `- **Status:** ${a.status}`,
          `- **Date:** ${new Date(a.createdAt).toISOString().slice(0, 10)}`,
          ...(a.sessionId ? [`- **Source Session:** \`${a.sessionId}\`${a.turnIndex ? ` (turn ${a.turnIndex})` : ""}`] : []),
          ...(a.alternatives ? [`- **Alternatives Considered:** ${a.alternatives}`] : []),
          "",
          a.decision,
          "",
        ]),
    ];
    await mkdir(path.dirname(this.mdPath), { recursive: true });
    await writeFile(this.mdPath, lines.join("\n"), "utf8");
  }
}

/* ============================================================================
 * 5. Crash-Proof Autosave (Draft + Active Session Working State)
 * ============================================================================ */

export interface AutosaveSnapshot {
  sessionId: string;
  draftPrompt: string;
  attachedSkills: string[];
  approvalMode?: string;
  provider?: string;
  model?: string;
  projectId?: string;
  lastTurnIndex: number;
  inFlight: boolean;
  updatedAt: number;
}

export class AutosaveStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "autosave.json");
  }

  async load(): Promise<Record<string, AutosaveSnapshot>> {
    return readJson<Record<string, AutosaveSnapshot>>(this.filePath, {});
  }

  async save(snap: Omit<AutosaveSnapshot, "updatedAt">): Promise<AutosaveSnapshot> {
    const all = await this.load();
    const record: AutosaveSnapshot = { ...snap, updatedAt: Date.now() };
    all[snap.sessionId] = record;
    await writeJson(this.filePath, all);
    return record;
  }

  async getLatest(): Promise<AutosaveSnapshot | null> {
    const all = await this.load();
    const list = Object.values(all).sort((a, b) => b.updatedAt - a.updatedAt);
    return list[0] ?? null;
  }

  async clear(sessionId: string): Promise<void> {
    const all = await this.load();
    if (!(sessionId in all)) return;
    delete all[sessionId];
    await writeJson(this.filePath, all);
  }
}

/* ============================================================================
 * 6. Secret & PII Scanning Before Send
 * ============================================================================ */

export interface SecretFinding {
  ruleId: string;
  label: string;
  severity: "high" | "medium";
  matchPreview: string;
  location: string;
  count: number;
}

interface SecretRule {
  id: string;
  label: string;
  severity: "high" | "medium";
  regex: RegExp;
  replacement: string;
}

const SECRET_RULES: SecretRule[] = [
  { id: "SEC-ANTHROPIC", label: "Anthropic API Key", severity: "high", regex: /\bsk-ant-[a-zA-Z0-9_-]{16,}\b/g, replacement: "[REDACTED_ANTHROPIC_KEY]" },
  { id: "SEC-OPENAI", label: "OpenAI API Key", severity: "high", regex: /\bsk-(?:proj-|live-|test-)?[a-zA-Z0-9_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { id: "SEC-GITHUB", label: "GitHub Token", severity: "high", regex: /\b(?:ghp|gho|ghu|ghs|github_pat)_[a-zA-Z0-9_]{16,}\b/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
  { id: "SEC-AWS", label: "AWS Access Key ID", severity: "high", regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { id: "SEC-STRIPE", label: "Stripe Secret Key", severity: "high", regex: /\b(?:sk|rk)_live_[a-zA-Z0-9]{16,}\b/g, replacement: "[REDACTED_STRIPE_KEY]" },
  { id: "SEC-SLACK", label: "Slack Token", severity: "high", regex: /\bxox[baprs]-[0-9a-zA-Z-]{12,}\b/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  { id: "SEC-GOOGLE", label: "Google API Key", severity: "high", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: "[REDACTED_GOOGLE_KEY]" },
  { id: "SEC-PEM", label: "Private Key Block", severity: "high", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{10,2000}?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "[REDACTED_PRIVATE_KEY]" },
  { id: "SEC-JWT", label: "JWT Bearer Token", severity: "medium", regex: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g, replacement: "[REDACTED_JWT]" },
  { id: "PII-SSN", label: "US SSN Pattern", severity: "high", regex: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: "[REDACTED_SSN]" },
  { id: "PII-EMAIL", label: "Personal Email Address", severity: "medium", regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "[REDACTED_EMAIL]" },
];

function maskPreview(raw: string): string {
  if (raw.length <= 10) return "***";
  return `${raw.slice(0, 6)}…${raw.slice(-3)}`;
}

export function scanTextForSecrets(
  text: string,
  location = "prompt",
): { clean: boolean; findings: SecretFinding[]; redactedText: string } {
  let redacted = text;
  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    const matches = text.match(rule.regex);
    if (matches && matches.length > 0) {
      findings.push({
        ruleId: rule.id,
        label: rule.label,
        severity: rule.severity,
        matchPreview: maskPreview(matches[0]!),
        location,
        count: matches.length,
      });
      redacted = redacted.replace(rule.regex, rule.replacement);
    }
  }
  return { clean: findings.length === 0, findings, redactedText: redacted };
}

export function scanPayloadForSecrets(input: {
  prompt: string;
  attachments?: Array<{ name?: string; textContent?: string }>;
}): {
  clean: boolean;
  hasHighSeverity: boolean;
  findings: SecretFinding[];
  redactedPrompt: string;
  redactedAttachments: Array<{ name?: string; textContent?: string }>;
} {
  const pRes = scanTextForSecrets(input.prompt || "", "prompt");
  const allFindings: SecretFinding[] = [...pRes.findings];
  const redactedAttachments = (input.attachments || []).map((att, idx) => {
    if (!att.textContent) return att;
    const aRes = scanTextForSecrets(att.textContent, att.name || `attachment-${idx + 1}`);
    allFindings.push(...aRes.findings);
    return { ...att, textContent: aRes.redactedText };
  });
  return {
    clean: allFindings.length === 0,
    hasHighSeverity: allFindings.some((f) => f.severity === "high"),
    findings: allFindings,
    redactedPrompt: pRes.redactedText,
    redactedAttachments,
  };
}

/* ============================================================================
 * 7. Local RAG Over Workspace Docs (100% Offline Local Vector TF-IDF Cosine)
 * ============================================================================ */

export interface LocalRagChunk {
  id: string;
  filePath: string;
  heading?: string;
  text: string;
  tf: Record<string, number>;
  norm: number;
}

export interface LocalRagHit {
  filePath: string;
  heading?: string;
  text: string;
  score: number;
}

const RAG_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "release",
  ".harness",
  ".next",
  "_to_delete",
]);
const RAG_EXTS = new Set([".md", ".txt", ".ts", ".tsx", ".js", ".py", ".json", ".yaml", ".yml"]);

function tokenizeRag(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_/-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && t.length <= 42);
}

export class LocalDocRag {
  private readonly workspaceDir: string;
  private chunks: LocalRagChunk[] = [];
  private idf = new Map<string, number>();
  private indexedFiles = 0;
  private lastIndexedAt = 0;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
  }

  getStats(): { indexedFiles: number; chunks: number; lastIndexedAt: number } {
    return {
      indexedFiles: this.indexedFiles,
      chunks: this.chunks.length,
      lastIndexedAt: this.lastIndexedAt,
    };
  }

  async indexWorkspace(maxFiles = 180): Promise<{ indexedFiles: number; chunks: number }> {
    const files: string[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 4 || files.length >= maxFiles) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (files.length >= maxFiles) break;
        if (e.name.startsWith(".") && e.name !== ".env.example") continue;
        if (e.isDirectory()) {
          if (!RAG_SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), depth + 1);
        } else if (e.isFile()) {
          const ext = path.extname(e.name).toLowerCase();
          if (RAG_EXTS.has(ext)) files.push(path.join(dir, e.name));
        }
      }
    };
    await walk(this.workspaceDir, 0);

    const newChunks: LocalRagChunk[] = [];
    const df = new Map<string, number>();

    for (const abs of files) {
      const st = await stat(abs).catch(() => null);
      if (!st || st.size > 160_000) continue;
      const content = await readFile(abs, "utf8").catch(() => "");
      if (!content.trim()) continue;
      const rel = path.relative(this.workspaceDir, abs).replaceAll("\\", "/");
      // Chunk by markdown headings or ~900-char blocks
      const sections = content.split(/\n(?=#{1,3}\s)/);
      let idx = 0;
      for (const sec of sections) {
        const headingMatch = sec.match(/^#{1,3}\s+(.+)/);
        const heading = headingMatch?.[1]?.trim();
        for (let off = 0; off < sec.length; off += 850) {
          const slice = sec.slice(off, off + 950).trim();
          if (slice.length < 30) continue;
          const toks = tokenizeRag(slice + (heading ? ` ${heading}` : "") + ` ${rel}`);
          const tf: Record<string, number> = {};
          for (const t of toks) tf[t] = (tf[t] || 0) + 1;
          for (const t of Object.keys(tf)) df.set(t, (df.get(t) || 0) + 1);
          newChunks.push({
            id: `${rel}#${idx++}`,
            filePath: rel,
            heading,
            text: slice,
            tf,
            norm: 0,
          });
        }
      }
    }

    const N = Math.max(1, newChunks.length);
    this.idf = new Map();
    for (const [term, count] of df.entries()) {
      this.idf.set(term, Math.log((N + 1) / (count + 1)) + 1);
    }
    for (const ch of newChunks) {
      let sq = 0;
      for (const [term, freq] of Object.entries(ch.tf)) {
        const w = (1 + Math.log(freq)) * (this.idf.get(term) || 1);
        sq += w * w;
      }
      ch.norm = Math.sqrt(sq) || 1;
    }

    this.chunks = newChunks;
    this.indexedFiles = files.length;
    this.lastIndexedAt = Date.now();
    return { indexedFiles: this.indexedFiles, chunks: this.chunks.length };
  }

  async retrieve(query: string, topK = 4): Promise<LocalRagHit[]> {
    if (this.chunks.length === 0) await this.indexWorkspace();
    const qToks = tokenizeRag(query);
    if (qToks.length === 0) return [];
    const qTf: Record<string, number> = {};
    for (const t of qToks) qTf[t] = (qTf[t] || 0) + 1;
    let qSq = 0;
    const qWeights = new Map<string, number>();
    for (const [t, freq] of Object.entries(qTf)) {
      const w = (1 + Math.log(freq)) * (this.idf.get(t) || 1);
      qWeights.set(t, w);
      qSq += w * w;
    }
    const qNorm = Math.sqrt(qSq) || 1;

    const scored: LocalRagHit[] = [];
    for (const ch of this.chunks) {
      let dot = 0;
      for (const [t, qw] of qWeights.entries()) {
        const freq = ch.tf[t];
        if (!freq) continue;
        const cw = (1 + Math.log(freq)) * (this.idf.get(t) || 1);
        dot += qw * cw;
      }
      if (dot <= 0) continue;
      const score = dot / (qNorm * ch.norm);
      scored.push({
        filePath: ch.filePath,
        heading: ch.heading,
        text: ch.text,
        score: Math.round(score * 1000) / 1000,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

/* ============================================================================
 * 8. Per-Project Sandbox Policy (Isolated cwd, venv, env, allowlist)
 * ============================================================================ */

export interface ProjectSandboxConfig {
  projectId: string;
  cwd?: string;
  venvPath?: string;
  env: Record<string, string>;
  allowedCommands: string[]; // prefixes like "bun test", "npm run", "git status"
  restrictToCwd: boolean;
  updatedAt: number;
}

export class ProjectSandboxStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "project-sandboxes.json");
  }

  async list(): Promise<ProjectSandboxConfig[]> {
    return Object.values(await readJson<Record<string, ProjectSandboxConfig>>(this.filePath, {}));
  }

  async get(projectId: string): Promise<ProjectSandboxConfig | null> {
    if (!projectId) return null;
    const all = await readJson<Record<string, ProjectSandboxConfig>>(this.filePath, {});
    return all[projectId] ?? null;
  }

  async save(cfg: Omit<ProjectSandboxConfig, "updatedAt">): Promise<ProjectSandboxConfig> {
    const all = await readJson<Record<string, ProjectSandboxConfig>>(this.filePath, {});
    const rec: ProjectSandboxConfig = {
      projectId: cfg.projectId,
      cwd: cfg.cwd?.trim() || undefined,
      venvPath: cfg.venvPath?.trim() || undefined,
      env: cfg.env || {},
      allowedCommands: (cfg.allowedCommands || []).map((s) => s.trim()).filter(Boolean),
      restrictToCwd: cfg.restrictToCwd !== false,
      updatedAt: Date.now(),
    };
    all[cfg.projectId] = rec;
    await writeJson(this.filePath, all);
    return rec;
  }

  evaluateCommand(
    sandbox: ProjectSandboxConfig | null,
    command: string,
  ): { allowed: boolean; reason?: string } {
    if (!sandbox || sandbox.allowedCommands.length === 0) return { allowed: true };
    const clean = command.trim();
    const matched = sandbox.allowedCommands.some(
      (prefix) => clean === prefix || clean.startsWith(prefix + " "),
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `Blocked by project sandbox allowlist (${sandbox.allowedCommands.join(", ")})`,
      };
    }
    return { allowed: true };
  }
}

/* ============================================================================
 * 10. Per-Project / Team Budget Caps (80% alert, 100% hard stop)
 * ============================================================================ */

export interface ProjectBudgetRule {
  projectId: string;
  maxSpendUsd: number;
  maxTokens: number;
  hardStop: boolean;
  updatedAt: number;
}

export interface ProjectBudgetStatus {
  projectId: string;
  rule: ProjectBudgetRule | null;
  spentUsd: number;
  usedTokens: number;
  spendPct: number;
  tokenPct: number;
  level: "ok" | "warn80" | "exceeded";
  blocked: boolean;
  message?: string;
}

export class ProjectBudgetStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "project-budgets.json");
  }

  async list(): Promise<ProjectBudgetRule[]> {
    return Object.values(await readJson<Record<string, ProjectBudgetRule>>(this.filePath, {}));
  }

  async get(projectId: string): Promise<ProjectBudgetRule | null> {
    if (!projectId) return null;
    const all = await readJson<Record<string, ProjectBudgetRule>>(this.filePath, {});
    return all[projectId] ?? null;
  }

  async set(input: {
    projectId: string;
    maxSpendUsd?: number;
    maxTokens?: number;
    hardStop?: boolean;
  }): Promise<ProjectBudgetRule> {
    const all = await readJson<Record<string, ProjectBudgetRule>>(this.filePath, {});
    const rule: ProjectBudgetRule = {
      projectId: input.projectId,
      maxSpendUsd: Math.max(0, Number(input.maxSpendUsd) || 0),
      maxTokens: Math.max(0, Number(input.maxTokens) || 0),
      hardStop: input.hardStop !== false,
      updatedAt: Date.now(),
    };
    all[input.projectId] = rule;
    await writeJson(this.filePath, all);
    return rule;
  }

  async evaluate(projectId: string, usageTracker: UsageTracker): Promise<ProjectBudgetStatus> {
    const rule = await this.get(projectId);
    const records = await usageTracker.readAll();
    const scoped = records.filter((r) => (r.projectId || "__global__") === (projectId || "__global__"));
    const spentUsd = scoped.reduce((sum, r) => sum + (r.costUsd || 0), 0);
    const usedTokens = scoped.reduce((sum, r) => sum + (r.totalTokens || 0), 0);
    if (!rule || (rule.maxSpendUsd <= 0 && rule.maxTokens <= 0)) {
      return {
        projectId,
        rule,
        spentUsd,
        usedTokens,
        spendPct: 0,
        tokenPct: 0,
        level: "ok",
        blocked: false,
      };
    }
    const spendPct = rule.maxSpendUsd > 0 ? Math.round((spentUsd / rule.maxSpendUsd) * 100) : 0;
    const tokenPct = rule.maxTokens > 0 ? Math.round((usedTokens / rule.maxTokens) * 100) : 0;
    const peak = Math.max(spendPct, tokenPct);
    const level: ProjectBudgetStatus["level"] =
      peak >= 100 ? "exceeded" : peak >= 80 ? "warn80" : "ok";
    const blocked = level === "exceeded" && rule.hardStop;
    const message =
      level === "exceeded"
        ? `Project budget cap reached ($${spentUsd.toFixed(3)} / $${rule.maxSpendUsd.toFixed(2)} · ${peak}%).`
        : level === "warn80"
          ? `Project budget at ${peak}% ($${spentUsd.toFixed(3)} / $${rule.maxSpendUsd.toFixed(2)}).`
          : undefined;
    return { projectId, rule, spentUsd, usedTokens, spendPct, tokenPct, level, blocked, message };
  }
}

/* ============================================================================
 * 11. Cost & Latency Preview Before Send
 * ============================================================================ */

export interface TurnPreviewEstimate {
  inputTokens: number;
  expectedOutputTokens: number;
  estimatedCostUsd: number;
  estimatedLatencyMs: number;
  provider: string;
  model: string;
  tier: "local" | "cloud";
  routeReason: string;
}

export function estimateTurnPreview(input: {
  prompt: string;
  historyTokens?: number;
  attachmentChars?: number;
  provider: string;
  model: string;
  hybridRouting?: boolean;
  localAvailable?: boolean;
  localProvider?: string;
  localModel?: string;
}): TurnPreviewEstimate {
  const promptTok = estimateTextTokens(input.prompt || "");
  const attTok = Math.ceil((input.attachmentChars || 0) / 4);
  const inputTokens = promptTok + attTok + (input.historyTokens || 0) + 450;
  const expectedOutputTokens = Math.min(2400, Math.max(180, Math.round(promptTok * 2.4 + 240)));

  let provider = input.provider || "anthropic";
  let model = input.model || "claude-sonnet-4-20250514";
  let tier: "local" | "cloud" = ["ollama", "gguf", "lmstudio", "mlx", "mock"].includes(provider)
    ? "local"
    : "cloud";
  let routeReason = tier === "local" ? "Selected local provider" : "Selected cloud provider";

  if (input.hybridRouting) {
    const decision = decideHybridRoute({
      prompt: input.prompt,
      cloudProvider: provider,
      cloudModel: model,
      localAvailable: Boolean(input.localAvailable),
      localProvider: input.localProvider,
      localModel: input.localModel,
      hasAttachments: (input.attachmentChars || 0) > 0,
    });
    tier = decision.tier;
    provider = decision.provider;
    model = decision.model;
    routeReason = decision.reason;
  }

  const estimatedCostUsd =
    tier === "local"
      ? 0
      : Number(
          estimateUsageCostUsd(
            {
              inputTokens,
              outputTokens: expectedOutputTokens,
              totalTokens: inputTokens + expectedOutputTokens,
            },
            provider,
            model,
          ).toFixed(5),
        );

  const tps = tier === "local" ? 42 : /haiku|mini|flash|groq/i.test(model) ? 110 : 58;
  const ttftMs = tier === "local" ? 320 : /opus|o1|o3|reasoner/i.test(model) ? 1900 : 850;
  const estimatedLatencyMs = Math.round(ttftMs + (expectedOutputTokens / tps) * 1000);

  return {
    inputTokens,
    expectedOutputTokens,
    estimatedCostUsd,
    estimatedLatencyMs,
    provider,
    model,
    tier,
    routeReason,
  };
}

/* ============================================================================
 * 12. Self-Improving Rule Suggestions (Repeated Correction Detector)
 * ============================================================================ */

export interface RuleSuggestion {
  id: string;
  ruleText: string;
  patternKey: string;
  occurrences: number;
  examples: string[];
  status: "pending" | "accepted" | "dismissed";
  updatedAt: number;
}

export class CorrectionDetectorStore {
  private readonly filePath: string;
  private readonly workspaceDir: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath =
      filePath ?? path.join(this.workspaceDir, ".harness", "rule-suggestions.json");
  }

  async list(): Promise<RuleSuggestion[]> {
    const all = await readJson<RuleSuggestion[]>(this.filePath, []);
    return all.sort((a, b) => b.occurrences - a.occurrences || b.updatedAt - a.updatedAt);
  }

  async observePrompt(userPrompt: string): Promise<RuleSuggestion | null> {
    const m = userPrompt.match(
      /\b(?:no,?\s+|nope,?\s+|don't\s+|do not\s+|stop\s+|instead,?\s+|please\s+always\s+)(.{8,140})/i,
    );
    if (!m) return null;
    const rawDirective = m[0].replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
    const key = rawDirective
      .toLowerCase()
      .replace(/\b(no|nope|please|just|actually)\b/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .slice(0, 6)
      .join(" ");
    if (key.length < 6) return null;

    const all = await readJson<RuleSuggestion[]>(this.filePath, []);
    let item = all.find((x) => x.patternKey === key);
    if (item) {
      item.occurrences += 1;
      if (!item.examples.includes(rawDirective)) {
        item.examples = [rawDirective, ...item.examples].slice(0, 5);
      }
      item.updatedAt = Date.now();
    } else {
      item = {
        id: makeId("rsug"),
        ruleText: rawDirective.charAt(0).toUpperCase() + rawDirective.slice(1),
        patternKey: key,
        occurrences: 1,
        examples: [rawDirective],
        status: "pending",
        updatedAt: Date.now(),
      };
      all.unshift(item);
    }
    await writeJson(this.filePath, all.slice(0, 100));
    return item.occurrences >= 2 && item.status === "pending" ? item : null;
  }

  async acceptToWorkspaceRule(id: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    const all = await readJson<RuleSuggestion[]>(this.filePath, []);
    const item = all.find((x) => x.id === id);
    if (!item) return { ok: false, error: "Suggestion not found." };
    const slug = item.patternKey.replace(/[^a-z0-9]+/g, "-").slice(0, 36) || "rule";
    const rulePath = path.join(this.workspaceDir, ".harness", "rules", `${slug}.md`);
    await mkdir(path.dirname(rulePath), { recursive: true });
    await writeFile(
      rulePath,
      `# Learned Rule: ${item.ruleText}\n\nDetected ${item.occurrences} repeated correction(s):\n${item.examples.map((e) => `- ${e}`).join("\n")}\n\nAlways follow this preference in this workspace.\n`,
      "utf8",
    );
    item.status = "accepted";
    item.updatedAt = Date.now();
    await writeJson(this.filePath, all);
    return { ok: true, path: path.relative(this.workspaceDir, rulePath).replaceAll("\\", "/") };
  }

  async dismiss(id: string): Promise<boolean> {
    const all = await readJson<RuleSuggestion[]>(this.filePath, []);
    const item = all.find((x) => x.id === id);
    if (!item) return false;
    item.status = "dismissed";
    item.updatedAt = Date.now();
    await writeJson(this.filePath, all);
    return true;
  }
}
