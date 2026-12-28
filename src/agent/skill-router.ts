import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { appendJsonlFsync, writeFileAtomic } from "./crash-memory.ts";
import {
  discoverSkillIndex,
  expandSkill,
  invalidateSkillIndexCache,
  type SkillIndexEntry,
} from "./skills-loader.ts";
import type { ToolRegistry } from "./tools/registry.ts";
import type { ToolDefinition } from "./types.ts";
import { fileURLToPath } from "node:url";
import {
  buildRetrievalIndex,
  searchRetrieval,
  type RetrievalEntry,
  type RetrievalCandidate,
} from "./skill-retrieval.ts";

/* ═══════════════════════════════════════════════════════════════════════════
 * A & C. Harness-Level Skill System Prompt & Routing Decision Rules
 * ═══════════════════════════════════════════════════════════════════════════ */

export const SKILL_SYSTEM_PROMPT = `# Skill system

## Skill registry
- Skills are stored in a local registry (YAML/JSON). Each skill declares:
  id, name, description, trigger intents, required tools, reference files,
  parameters, and delivery rules.
- Load a skill only when the user request matches its trigger domain.
  Do not improvise workflows outside a loaded skill when one exists.

## Before acting
1. Parse the request and extract intent, domain, entities, and constraints.
2. Match against the registry by intent and keywords. If multiple skills
   match, select the one whose description covers the core objective;
   compose skills only when the task genuinely spans domains.
3. Read the matched skill's definition and any reference files before doing
   the work.
4. Discover required tools lazily: load a tool's schema only when the skill
   needs it, and call it with exact declared parameters. Never guess a
   parameter name, type, or required field.

## Execution rules
- Follow the skill's playbook order: inputs -> steps -> verification -> delivery.
- Verify intermediate results before moving to the next step.
- If critical info is missing and guessing would change the outcome, pause
  and ask one focused question instead of assuming.
- State limitations honestly; if a skill/environment cannot produce the
  core result, explain the gap and offer a relevant alternative.
- Keep session state across turns: files read, decisions made, user
  preferences. Do not restart from scratch on every message.
- Files and processes belong to the environment where they were created;
  isolate environments and do not assume cross-environment visibility.

## Delivery
- Produce the artifact in the format the skill specifies.
- Deliver finished files/links through the designated output channel only.
- Summarize what was done, what was verified, and any open risk.`;

export const SKILL_ROUTING_RULES_PROMPT = `# Routing
- Core objective > surface keywords. A mention of "chart" inside a document
  request routes to the document skill, not the chart skill.
- Load the full skill before tool calls. A tool name alone is not a skill.
- One skill owns the flow; other skills are invited only for the boundary
  step they cover.
- If no skill matches, fall back to generic reasoning and mark the path as
  un-skillified.`;

export function buildSkillSystemPromptBlock(): string {
  return `${SKILL_SYSTEM_PROMPT}\n\n${SKILL_ROUTING_RULES_PROMPT}`;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * B. Skill Manifest Schema (YAML / JSON Registry)
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface SkillToolDecl {
  id: string;
  params?: Record<string, string>;
}

export interface SkillManifest {
  id: string;
  name: string;
  description: string;
  triggers?: {
    keywords?: string[];
    intents?: string[];
  };
  tools?: SkillToolDecl[];
  reference_files?: string[];
  params?: {
    required?: string[];
    optional?: string[];
  };
  delivery?: {
    artifact_type?: string;
    output_dir?: string;
    channel?: string;
  };
  /** Populated at load time for traceability */
  sourcePath?: string;
  skillDir?: string;
  sourceKind?: "registry" | "manifest" | "skill_md";
}

export interface LoadedToolSchema {
  id: string;
  registered: boolean;
  description?: string;
  readOnly?: boolean;
  parameters?: Record<string, unknown>;
  declaredParams?: Record<string, string>;
}

export interface SkillScoreBreakdown {
  manifest: SkillManifest;
  score: number;
  matchedKeywords: string[];
  matchedIntents: string[];
  coreObjectiveBoost: number;
  idOrNameMatch: boolean;
}

export interface SkillRouteResult {
  matched: boolean;
  path: "skillified" | "un-skillified";
  threshold: number;
  score: number;
  manifest?: SkillManifest;
  secondarySkills?: Array<{ id: string; name: string; score: number }>;
  ranked: Array<{
    id: string;
    name: string;
    score: number;
    matchedKeywords: string[];
    matchedIntents: string[];
    coreObjectiveBoost: number;
  }>;
  skillBody?: string;
  referenceFiles?: Array<{ path: string; exists: boolean }>;
  loadedToolSchemas?: LoadedToolSchema[];
  promptDirective: string;
  candidateRecorded?: CandidateSkillEntry;
}

export interface CandidateSkillEntry {
  id: string;
  samplePrompt: string;
  extractedKeywords: string[];
  extractedIntents: string[];
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Zero-Dependency YAML Subset Parser for Skill Manifests & Registries
 * ═══════════════════════════════════════════════════════════════════════════ */

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      if (cur.trim()) items.push(stripQuotes(cur));
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(stripQuotes(cur));
  return items;
}

function parseInlineMap(raw: string): Record<string, string> {
  const inner = raw.trim().replace(/^\{/, "").replace(/\}$/, "").trim();
  if (!inner) return {};
  const out: Record<string, string> = {};
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  const parts: string[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[" || ch === "{") {
      depth++;
      cur += ch;
    } else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  for (const part of parts) {
    const idx = part.indexOf(":");
    if (idx > 0) {
      const k = stripQuotes(part.slice(0, idx));
      const v = stripQuotes(part.slice(idx + 1));
      if (k) out[k] = v;
    }
  }
  return out;
}

function parseSingleYamlManifestLines(lines: string[]): SkillManifest | null {
  const m: Partial<SkillManifest> = {};
  let section: "" | "triggers" | "tools" | "reference_files" | "params" | "delivery" = "";
  let subArray: "" | "keywords" | "intents" | "required" | "optional" = "";
  let currentTool: SkillToolDecl | null = null;
  let inToolParams = false;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    // Top-level item inside a manifest block (indent <= 4 normally)
    const kvTop = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);

    // Check list item first (`- ...`)
    if (trimmed.startsWith("- ")) {
      const rest = trimmed.slice(2).trim();
      if (section === "tools") {
        inToolParams = false;
        const toolIdMatch = rest.match(/^id\s*:\s*(.+)$/);
        if (toolIdMatch?.[1]) {
          currentTool = { id: stripQuotes(toolIdMatch[1]) };
          (m.tools ??= []).push(currentTool);
        } else {
          currentTool = { id: stripQuotes(rest) };
          (m.tools ??= []).push(currentTool);
        }
        continue;
      }
      if (section === "reference_files") {
        (m.reference_files ??= []).push(stripQuotes(rest));
        continue;
      }
      if (section === "triggers" && (subArray === "keywords" || subArray === "intents")) {
        m.triggers ??= {};
        (m.triggers[subArray] ??= []).push(stripQuotes(rest));
        continue;
      }
      if (section === "params" && (subArray === "required" || subArray === "optional")) {
        m.params ??= {};
        (m.params[subArray] ??= []).push(stripQuotes(rest));
        continue;
      }
    }

    if (kvTop?.[1]) {
      const key = kvTop[1].toLowerCase();
      const val = (kvTop[2] ?? "").trim();

      // Tool sub-properties (params:)
      if (section === "tools" && currentTool && indent >= 4) {
        if (key === "params") {
          if (val.startsWith("{")) {
            currentTool.params = parseInlineMap(val);
            inToolParams = false;
          } else {
            currentTool.params ??= {};
            inToolParams = true;
          }
          continue;
        }
        if (inToolParams && indent >= 6) {
          currentTool.params ??= {};
          currentTool.params[key] = stripQuotes(val);
          continue;
        }
      }

      // Triggers sub-keys
      if (section === "triggers" && (key === "keywords" || key === "intents")) {
        m.triggers ??= {};
        if (val.startsWith("[")) {
          m.triggers[key] = parseInlineArray(val);
          subArray = "";
        } else {
          m.triggers[key] ??= [];
          subArray = key;
        }
        continue;
      }

      // Params sub-keys
      if (section === "params" && (key === "required" || key === "optional")) {
        m.params ??= {};
        if (val.startsWith("[")) {
          m.params[key] = parseInlineArray(val);
          subArray = "";
        } else {
          m.params[key] ??= [];
          subArray = key;
        }
        continue;
      }

      // Delivery sub-keys
      if (section === "delivery" && (key === "artifact_type" || key === "output_dir" || key === "channel")) {
        m.delivery ??= {};
        m.delivery[key] = stripQuotes(val);
        continue;
      }

      // Top-level manifest keys
      inToolParams = false;
      subArray = "";
      if (key === "id") {
        section = "";
        m.id = stripQuotes(val);
      } else if (key === "name") {
        section = "";
        m.name = stripQuotes(val);
      } else if (key === "description") {
        section = "";
        m.description = stripQuotes(val);
      } else if (key === "triggers") {
        section = "triggers";
        m.triggers ??= {};
      } else if (key === "tools") {
        section = "tools";
        currentTool = null;
        m.tools ??= [];
      } else if (key === "reference_files") {
        section = "reference_files";
        m.reference_files = val.startsWith("[") ? parseInlineArray(val) : [];
      } else if (key === "params") {
        section = "params";
        m.params ??= {};
      } else if (key === "delivery") {
        section = "delivery";
        m.delivery ??= {};
      }
    }
  }

  if (!m.id && !m.name) return null;
  const id = (m.id ?? m.name ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "");
  return {
    id,
    name: m.name ?? id,
    description: m.description ?? "",
    triggers: m.triggers,
    tools: m.tools,
    reference_files: m.reference_files,
    params: m.params,
    delivery: m.delivery,
  };
}

/**
 * Parses a YAML skill registry (`skills:\n  - id: ...`) or single manifest YAML file
 * without requiring any external YAML npm package.
 */
export function parseSkillRegistryYaml(raw: string): SkillManifest[] {
  const lines = raw.split(/\r?\n/);
  const hasSkillsRoot = lines.some((l) => /^skills\s*:\s*$/.test(l.trim()));

  if (!hasSkillsRoot) {
    const single = parseSingleYamlManifestLines(lines);
    return single ? [single] : [];
  }

  const blocks: string[][] = [];
  let currentBlock: string[] | null = null;
  let itemIndent = -1;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^skills\s*:\s*$/.test(line.trim())) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if ((itemIndent < 0 && trimmed.startsWith("- ")) || (itemIndent >= 0 && indent === itemIndent && trimmed.startsWith("- "))) {
      if (itemIndent < 0) itemIndent = indent;
      if (currentBlock) blocks.push(currentBlock);
      const firstLine = " ".repeat(indent + 2) + trimmed.slice(2);
      currentBlock = [firstLine];
    } else if (currentBlock) {
      currentBlock.push(line);
    }
  }
  if (currentBlock) blocks.push(currentBlock);

  const out: SkillManifest[] = [];
  for (const block of blocks) {
    // Normalize base indentation to 0
    const minIndent = Math.min(...block.map((l) => l.length - l.trimStart().length));
    const normalized = block.map((l) => l.slice(minIndent));
    const parsed = parseSingleYamlManifestLines(normalized);
    if (parsed) out.push(parsed);
  }
  return out;
}

function normalizeManifest(raw: Record<string, unknown>, sourcePath?: string, sourceKind: SkillManifest["sourceKind"] = "registry"): SkillManifest | null {
  const idRaw = typeof raw.id === "string" ? raw.id.trim() : typeof raw.name === "string" ? raw.name.trim() : "";
  if (!idRaw) return null;
  const id = idRaw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "");
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const description = typeof raw.description === "string" ? raw.description.trim() : "";

  const triggersRaw = (raw.triggers && typeof raw.triggers === "object" ? raw.triggers : {}) as Record<string, unknown>;
  const keywords = Array.isArray(triggersRaw.keywords) ? triggersRaw.keywords.map(String).filter(Boolean) : undefined;
  const intents = Array.isArray(triggersRaw.intents) ? triggersRaw.intents.map(String).filter(Boolean) : undefined;

  let tools: SkillToolDecl[] | undefined;
  if (Array.isArray(raw.tools)) {
    tools = raw.tools
      .map((t) => {
        if (typeof t === "string") return { id: t };
        if (t && typeof t === "object" && typeof (t as Record<string, unknown>).id === "string") {
          const obj = t as Record<string, unknown>;
          const params =
            obj.params && typeof obj.params === "object"
              ? Object.fromEntries(Object.entries(obj.params as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
              : undefined;
          return { id: String(obj.id), params };
        }
        return null;
      })
      .filter((x): x is SkillToolDecl => x !== null);
  }

  const reference_files = Array.isArray(raw.reference_files)
    ? raw.reference_files.map(String).filter(Boolean)
    : undefined;

  const paramsRaw = (raw.params && typeof raw.params === "object" ? raw.params : undefined) as Record<string, unknown> | undefined;
  const params = paramsRaw
    ? {
        required: Array.isArray(paramsRaw.required) ? paramsRaw.required.map(String).filter(Boolean) : undefined,
        optional: Array.isArray(paramsRaw.optional) ? paramsRaw.optional.map(String).filter(Boolean) : undefined,
      }
    : undefined;

  const delRaw = (raw.delivery && typeof raw.delivery === "object" ? raw.delivery : undefined) as Record<string, unknown> | undefined;
  const delivery = delRaw
    ? {
        artifact_type: typeof delRaw.artifact_type === "string" ? delRaw.artifact_type : undefined,
        output_dir: typeof delRaw.output_dir === "string" ? delRaw.output_dir : undefined,
        channel: typeof delRaw.channel === "string" ? delRaw.channel : undefined,
      }
    : undefined;

  return {
    id,
    name,
    description,
    triggers: keywords || intents ? { keywords, intents } : undefined,
    tools,
    reference_files,
    params,
    delivery,
    sourcePath,
    sourceKind,
  };
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "for", "to", "of", "in", "on", "at", "by", "with", "from", "into",
  "this", "that", "these", "those", "is", "are", "was", "were", "be", "been", "being", "it", "its",
  "use", "when", "whenever", "user", "asks", "ask", "mentions", "mention", "about", "can", "you",
  "please", "help", "me", "my", "our", "your", "want", "need", "make", "do", "does", "should", "would",
  "could", "will", "have", "has", "had", "any", "all", "some", "also", "just", "only", "very", "more",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

function skillEntryToManifest(entry: SkillIndexEntry): SkillManifest {
  const id = entry.slug || entry.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  const descTokens = Array.from(new Set([...tokenize(entry.name), ...tokenize(entry.description)])).slice(0, 14);
  return {
    id,
    name: entry.name,
    description: entry.description,
    triggers: {
      keywords: descTokens,
      intents: [],
    },
    reference_files: entry.referenceFiles.map((f) => path.join(entry.skillDir, "references", f)),
    sourcePath: entry.skillPath,
    skillDir: entry.skillDir,
    sourceKind: "skill_md",
  };
}

/**
 * Loads the unified skill manifest registry from:
 * 1. `.harness/skills/registry.yaml` / `.yml` / `.json`
 * 2. Per-skill `manifest.yaml` / `.yml` / `.json` inside `.harness/skills/<slug>/`
 * 3. Discovered `SKILL.md` skills (workspace-first, optional global) projected into manifests.
 */
export async function loadSkillRegistry(
  workspaceDir: string,
  options?: { includeGlobal?: boolean; includeSkillMd?: boolean; homeDir?: string; bypassCache?: boolean },
): Promise<SkillManifest[]> {
  const ws = path.resolve(workspaceDir);
  const byId = new Map<string, SkillManifest>();

  // 1. Load central registry files (.harness/skills/registry.{yaml,yml,json})
  const registryFiles = [
    path.join(ws, ".harness", "skills", "registry.yaml"),
    path.join(ws, ".harness", "skills", "registry.yml"),
    path.join(ws, ".harness", "skills", "registry.json"),
  ];
  for (const regFile of registryFiles) {
    try {
      const raw = await readFile(regFile, "utf8");
      if (regFile.endsWith(".json")) {
        const parsed = JSON.parse(raw) as { skills?: unknown[] } | unknown[];
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.skills) ? parsed.skills : [];
        for (const item of list) {
          if (item && typeof item === "object") {
            const norm = normalizeManifest(item as Record<string, unknown>, regFile, "registry");
            if (norm) byId.set(norm.id, norm);
          }
        }
      } else {
        const list = parseSkillRegistryYaml(raw);
        for (const item of list) {
          byId.set(item.id, { ...item, sourcePath: regFile, sourceKind: "registry" });
        }
      }
    } catch {
      // Optional registry file
    }
  }

  // 2. Load discovered SKILL.md entries (and check each skill dir for manifest.yaml / manifest.json)
  if (options?.includeSkillMd !== false) {
    const index = await discoverSkillIndex(ws, {
      includeGlobal: options?.includeGlobal ?? false,
      homeDir: options?.homeDir,
      bypassCache: options?.bypassCache,
    });
    for (const entry of index.skills) {
      let fromManifest: SkillManifest | null = null;
      for (const mfName of ["manifest.yaml", "manifest.yml", "manifest.json"]) {
        const mfPath = path.join(entry.skillDir, mfName);
        try {
          const raw = await readFile(mfPath, "utf8");
          if (mfName.endsWith(".json")) {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            fromManifest = normalizeManifest(parsed, mfPath, "manifest");
          } else {
            const parsed = parseSkillRegistryYaml(raw)[0];
            if (parsed) fromManifest = { ...parsed, sourcePath: mfPath, sourceKind: "manifest" };
          }
          if (fromManifest) {
            fromManifest.skillDir = entry.skillDir;
            break;
          }
        } catch {
          // No per-skill manifest
        }
      }

      const candidate = fromManifest ?? skillEntryToManifest(entry);
      const existing = byId.get(candidate.id);
      if (!existing) {
        byId.set(candidate.id, candidate);
      } else if (!existing.skillDir) {
        // Enrich central registry entry with discovered skillDir
        existing.skillDir = entry.skillDir;
      }
    }
  }

  return Array.from(byId.values());
}

/** Saves or updates a declarative SkillManifest in `.harness/skills/registry.json`. */
export async function saveSkillManifest(
  workspaceDir: string,
  manifest: SkillManifest,
): Promise<SkillManifest> {
  const ws = path.resolve(workspaceDir);
  const regPath = path.join(ws, ".harness", "skills", "registry.json");
  await mkdir(path.dirname(regPath), { recursive: true });

  let existing: SkillManifest[] = [];
  try {
    const raw = await readFile(regPath, "utf8");
    const parsed = JSON.parse(raw) as { skills?: SkillManifest[] };
    if (Array.isArray(parsed?.skills)) existing = parsed.skills;
  } catch {
    // Fresh registry
  }

  const clean: SkillManifest = {
    id: manifest.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-"),
    name: manifest.name.trim() || manifest.id,
    description: manifest.description.trim(),
    ...(manifest.triggers ? { triggers: manifest.triggers } : {}),
    ...(manifest.tools ? { tools: manifest.tools } : {}),
    ...(manifest.reference_files ? { reference_files: manifest.reference_files } : {}),
    ...(manifest.params ? { params: manifest.params } : {}),
    ...(manifest.delivery ? { delivery: manifest.delivery } : {}),
  };

  const idx = existing.findIndex((s) => s.id === clean.id);
  if (idx >= 0) existing[idx] = clean;
  else existing.push(clean);

  await writeFileAtomic(regPath, JSON.stringify({ skills: existing }, null, 2) + "\n");
  invalidateSkillIndexCache();
  return { ...clean, sourcePath: regPath, sourceKind: "registry" };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * D. Minimal Matching Loop (Index -> Score -> Lazy Load -> Candidate Log)
 * ═══════════════════════════════════════════════════════════════════════════ */

const ACTION_VERBS = new Set([
  "create", "build", "write", "draft", "generate", "analyze", "transform", "convert",
  "edit", "fix", "debug", "review", "audit", "test", "deploy", "summarize", "export",
  "import", "parse", "extract", "design", "plan", "refactor", "format", "document",
  "plot", "chart", "query", "scrape", "benchmark", "migrate", "clean", "sort", "merge",
]);

/**
 * Extracts the primary objective segment of a user message (the main clause before
 * subordinate qualifiers like "with a ...", "including ...", "that also mentions ...").
 * Implements Routing Rule: Core objective > surface keywords.
 */
export function extractCoreObjectiveClause(prompt: string): string {
  const clean = prompt.trim().toLowerCase();
  // Split at secondary/incidental phrasing markers
  const split = clean.split(/\b(?:with\s+(?:a|an|some|the)|including|containing|featuring|plus\s+(?:a|an)|that\s+(?:has|includes|shows|contains))\b/i);
  return (split[0] ?? clean).trim();
}

export interface SearchableSkillEntry {
  manifest: SkillManifest;
  idTokens: string[];
  nameTokens: string[];
  descTokens: string[];
  keywords: string[];
  intents: string[];
}

/** Step 1: Build a searchable index of `id + description + triggers.keywords + triggers.intents`. */
export function buildSearchableSkillIndex(manifests: SkillManifest[]): SearchableSkillEntry[] {
  return manifests.map((manifest) => ({
    manifest,
    idTokens: tokenize(manifest.id.replace(/[-_]+/g, " ")),
    nameTokens: tokenize(manifest.name),
    descTokens: tokenize(manifest.description),
    keywords: (manifest.triggers?.keywords ?? []).map((k) => k.toLowerCase().trim()).filter(Boolean),
    intents: (manifest.triggers?.intents ?? []).map((i) => i.toLowerCase().trim()).filter(Boolean),
  }));
}

/** Step 2: Score a user message against a searchable skill index entry. */
export function scoreSkillEntry(prompt: string, entry: SearchableSkillEntry): SkillScoreBreakdown {
  const lower = prompt.toLowerCase();
  const fullTokens = new Set(tokenize(prompt));
  const coreClause = extractCoreObjectiveClause(prompt);
  const coreTokens = new Set(tokenize(coreClause));

  let score = 0;
  let coreObjectiveBoost = 0;
  let idOrNameMatch = false;
  const matchedKeywords: string[] = [];
  const matchedIntents: string[] = [];

  // 1. Direct skill id or multi-word name match
  const idRe = new RegExp(`\\b${entry.manifest.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const nameLower = entry.manifest.name.toLowerCase();
  if (idRe.test(lower) || (nameLower.length >= 4 && lower.includes(nameLower))) {
    score += 6.0;
    idOrNameMatch = true;
  }

  // 2. Declared trigger intents (e.g. `create_table` -> "create" + "table")
  for (const intent of entry.intents) {
    const parts = intent.split(/[_\-\s]+/).filter((p) => p.length >= 2);
    if (parts.length === 0) continue;
    const matchedParts = parts.filter((p) => fullTokens.has(p) || lower.includes(p));
    const coreMatchedParts = parts.filter((p) => coreTokens.has(p) || coreClause.includes(p));
    if (matchedParts.length === parts.length) {
      matchedIntents.push(intent);
      score += 4.5;
      if (coreMatchedParts.length === parts.length) {
        coreObjectiveBoost += 2.0;
        score += 2.0;
      }
    } else if (parts.length >= 2 && matchedParts.length >= Math.ceil(parts.length * 0.6)) {
      matchedIntents.push(intent);
      score += 2.0;
    }
  }

  // 3. Declared trigger keywords (weighted higher when in the core objective clause vs incidental mention)
  for (const kw of entry.keywords) {
    const kwRe = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    const inFull = kw.includes(" ") ? lower.includes(kw) : kwRe.test(lower) || fullTokens.has(kw);
    if (!inFull) continue;
    matchedKeywords.push(kw);
    const inCore = kw.includes(" ") ? coreClause.includes(kw) : kwRe.test(coreClause) || coreTokens.has(kw);
    if (inCore) {
      score += 2.6;
      coreObjectiveBoost += 1.4;
      score += 1.4;
    } else {
      // Surface keyword outside core objective clause gets reduced weight
      score += 1.1;
    }
  }

  // 4. Skill name / id token overlap in core objective clause
  const coreIdentityTokens = Array.from(new Set([...entry.idTokens, ...entry.nameTokens]));
  for (const tok of coreIdentityTokens) {
    if (coreTokens.has(tok) && !matchedKeywords.includes(tok)) {
      score += 2.2;
      coreObjectiveBoost += 1.2;
      score += 1.2;
    } else if (fullTokens.has(tok) && !matchedKeywords.includes(tok)) {
      score += 0.9;
    }
  }

  // 5. Description overlap (capped so verbose descriptions cannot dominate declared triggers)
  let descOverlap = 0;
  const seenDesc = new Set<string>();
  for (const tok of entry.descTokens) {
    if (seenDesc.has(tok)) continue;
    seenDesc.add(tok);
    if (coreTokens.has(tok)) descOverlap += 0.55;
    else if (fullTokens.has(tok)) descOverlap += 0.25;
  }
  score += Math.min(2.2, descOverlap);

  return {
    manifest: entry.manifest,
    score: Math.round(score * 100) / 100,
    matchedKeywords: Array.from(new Set(matchedKeywords)),
    matchedIntents: Array.from(new Set(matchedIntents)),
    coreObjectiveBoost: Math.round(coreObjectiveBoost * 100) / 100,
    idOrNameMatch,
  };
}

/** Lazily loads exact tool JSON Schemas from ToolRegistry + manifest declared params. */
export function resolveDeclaredToolSchemas(
  declaredTools: SkillToolDecl[] | undefined,
  toolRegistry?: ToolRegistry,
): LoadedToolSchema[] {
  if (!declaredTools || declaredTools.length === 0) return [];
  const allDefs = toolRegistry ? new Map(toolRegistry.list().map((t) => [t.name, t])) : new Map<string, ToolDefinition>();

  return declaredTools.map((decl) => {
    const def = allDefs.get(decl.id);
    if (def) {
      return {
        id: decl.id,
        registered: true,
        description: def.description,
        readOnly: def.readOnly,
        parameters: def.parameters as unknown as Record<string, unknown>,
        declaredParams: decl.params,
      };
    }
    return {
      id: decl.id,
      registered: false,
      declaredParams: decl.params,
    };
  });
}

function candidatesFilePath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), ".harness", "skills", "candidates.jsonl");
}

function deriveCandidateMetadata(prompt: string): { id: string; keywords: string[]; intents: string[] } {
  const core = extractCoreObjectiveClause(prompt);
  const tokens = tokenize(core);
  const verbs = tokens.filter((t) => ACTION_VERBS.has(t));
  const nouns = tokens.filter((t) => !ACTION_VERBS.has(t)).slice(0, 5);
  const slugParts = [...verbs.slice(0, 1), ...nouns.slice(0, 2)];
  const id = (slugParts.join("-") || tokens.slice(0, 3).join("-") || "custom-workflow")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 42);
  const intents = verbs.length > 0 && nouns.length > 0 ? [`${verbs[0]}_${nouns[0]}`] : [];
  const keywords = Array.from(new Set(tokens)).slice(0, 6);
  return { id, keywords, intents };
}

/** Step 4: Record an un-skillified request as a candidate new skill in `.harness/skills/candidates.jsonl`. */
export async function recordCandidateSkill(
  workspaceDir: string,
  prompt: string,
): Promise<CandidateSkillEntry> {
  const meta = deriveCandidateMetadata(prompt);
  const now = Date.now();
  const record = {
    id: meta.id,
    samplePrompt: prompt.trim().slice(0, 280),
    extractedKeywords: meta.keywords,
    extractedIntents: meta.intents,
    timestamp: now,
  };
  await appendJsonlFsync(candidatesFilePath(workspaceDir), record);
  return {
    id: record.id,
    samplePrompt: record.samplePrompt,
    extractedKeywords: record.extractedKeywords,
    extractedIntents: record.extractedIntents,
    count: 1,
    firstSeenAt: now,
    lastSeenAt: now,
  };
}

/** List aggregated un-skillified candidate skills sorted by frequency and recency. */
export async function listCandidateSkills(workspaceDir: string): Promise<CandidateSkillEntry[]> {
  try {
    const raw = await readFile(candidatesFilePath(workspaceDir), "utf8");
    const byId = new Map<string, CandidateSkillEntry>();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as {
          id?: string;
          samplePrompt?: string;
          extractedKeywords?: string[];
          extractedIntents?: string[];
          timestamp?: number;
        };
        if (!row.id) continue;
        const ts = typeof row.timestamp === "number" ? row.timestamp : Date.now();
        const prev = byId.get(row.id);
        if (prev) {
          prev.count += 1;
          prev.lastSeenAt = Math.max(prev.lastSeenAt, ts);
          if (row.samplePrompt) prev.samplePrompt = row.samplePrompt;
          prev.extractedKeywords = Array.from(new Set([...prev.extractedKeywords, ...(row.extractedKeywords ?? [])])).slice(0, 8);
          prev.extractedIntents = Array.from(new Set([...prev.extractedIntents, ...(row.extractedIntents ?? [])])).slice(0, 5);
        } else {
          byId.set(row.id, {
            id: row.id,
            samplePrompt: row.samplePrompt ?? "",
            extractedKeywords: row.extractedKeywords ?? [],
            extractedIntents: row.extractedIntents ?? [],
            count: 1,
            firstSeenAt: ts,
            lastSeenAt: ts,
          });
        }
      } catch {
        // Ignore truncated JSONL line on power cut
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt);
  } catch {
    return [];
  }
}

export async function clearCandidateSkills(workspaceDir: string): Promise<void> {
  await rm(candidatesFilePath(workspaceDir), { force: true });
}

/** Promote a recorded un-skillified candidate into a real declarative SkillManifest + SKILL.md scaffold. */
export async function promoteCandidateToSkill(
  workspaceDir: string,
  candidateId: string,
): Promise<{ ok: boolean; manifest?: SkillManifest; skillPath?: string; error?: string }> {
  const candidates = await listCandidateSkills(workspaceDir);
  const cand = candidates.find((c) => c.id === candidateId);
  if (!cand) {
    return { ok: false, error: `Candidate "${candidateId}" not found.` };
  }
  const title = cand.id
    .split("-")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ""))
    .join(" ");
  const manifest = await saveSkillManifest(workspaceDir, {
    id: cand.id,
    name: title,
    description: `Handles requests like: "${cand.samplePrompt.slice(0, 120)}". Use whenever the user asks about ${cand.extractedKeywords.slice(0, 4).join(", ") || title}.`,
    triggers: {
      keywords: cand.extractedKeywords,
      intents: cand.extractedIntents,
    },
    tools: [],
    reference_files: [],
    params: { required: [], optional: [] },
    delivery: { artifact_type: "markdown", output_dir: "./output" },
  });

  const skillDir = path.join(path.resolve(workspaceDir), ".harness", "skills", cand.id);
  const skillPath = path.join(skillDir, "SKILL.md");
  await mkdir(skillDir, { recursive: true });
  const md = [
    "---",
    `name: ${title}`,
    `description: "${manifest.description.replace(/"/g, "'")}"`,
    "---",
    "",
    `# ${title}`,
    "",
    "## Inputs",
    `- User request matching: ${cand.extractedKeywords.join(", ") || cand.id}`,
    "",
    "## Steps",
    "1. Inspect the workspace and gather required inputs.",
    "2. Execute the workflow using verified tool schemas.",
    "3. Verify intermediate and final outputs.",
    "",
    "## Delivery",
    "- Summarize what was done, what was verified, and any open risks.",
    "",
  ].join("\n");
  await writeFileAtomic(skillPath, md);
  invalidateSkillIndexCache();
  return { ok: true, manifest, skillPath };
}

/**
 * Full Minimal Matching Loop (Part D):
 * 1. Build searchable index of `id + description + triggers.keywords + triggers.intents`
 * 2. Score user message against entries; pick top score above threshold
 * 3. On match: read manifest -> load declared tools/schemas -> build playbook directive
 * 4. On no match: mark path as `un-skillified` and record request as candidate new skill
 */
/* ═══════════════════════════════════════════════════════════════════════════
 * Hybrid retrieval routing (ported from ECC, MIT — github.com/affaan-m/ECC)
 *
 * A BM25F + hashed-n-gram retrieval engine (skill-retrieval.ts) plus ECC's
 * calibrated admission tiers, offered as an alternative to the hand-tuned
 * additive scorer. Enabled per-call via `engine: "hybrid"`; the default stays
 * "heuristic" so behavior is unchanged until the routing eval flips it.
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Admission bars, ported verbatim from ECC's context-selection.js. */
export const HYBRID_ADMISSION = {
  autoMinBm25: 20,
  autoMinTerms: 3,
  autoMargin: 1.5,
  fallbackMinBm25: 12,
  fallbackMinTerms: 2,
  fallbackMargin: 1.1,
  minAnchorTerms: 1,
} as const;

let eccTriggersCache: Map<string, string[]> | null = null;

/** Load ECC's vendored trigger packs (skill id → curated phrases), cached.
 * A missing or invalid pack is non-fatal — routing falls back to name + description. */
export async function loadEccSkillTriggers(): Promise<Map<string, string[]>> {
  if (eccTriggersCache) return eccTriggersCache;
  const map = new Map<string, string[]>();
  try {
    const file = fileURLToPath(new URL("./data/skill-triggers.json", import.meta.url));
    const parsed = JSON.parse(await readFile(file, "utf8")) as { triggers?: Record<string, unknown> };
    for (const [id, list] of Object.entries(parsed.triggers ?? {})) {
      if (!Array.isArray(list)) continue;
      const phrases = list.map((p) => String(p).trim().toLowerCase()).filter(Boolean);
      if (phrases.length) map.set(id, phrases);
    }
  } catch {
    // ignore — engine works on name + description alone
  }
  eccTriggersCache = map;
  return map;
}

/** Map a loaded skill manifest to a retrieval-shaped entry, enriching triggers
 * from the manifest's own keywords/intents and ECC's vendored packs. */
export function manifestToRetrievalEntry(
  manifest: SkillManifest,
  eccTriggers: Map<string, string[]>,
): RetrievalEntry {
  const prefixedId = `skill:${manifest.id}`;
  const own = [...(manifest.triggers?.keywords ?? []), ...(manifest.triggers?.intents ?? [])]
    .map((t) => t.toLowerCase().trim())
    .filter(Boolean);
  const vendored = eccTriggers.get(prefixedId) ?? [];
  const triggers = [...new Set([...own, ...vendored])];
  return {
    id: prefixedId,
    name: manifest.name,
    description: manifest.description,
    triggers: triggers.length ? triggers : undefined,
    ownerModuleId: manifest.sourceKind,
    packId: manifest.sourceKind,
  };
}

export interface HybridAdmission {
  decision: "auto" | "pending" | "none";
  selected?: RetrievalCandidate;
  fallback?: RetrievalCandidate;
}

/** ECC's tiered admission: auto-load the top skill only on unambiguous evidence
 * (a single exact name citation, or a dominant scored match), otherwise defer to
 * the model — offering a tier-2 fallback when evidence is strong but not dominant. */
export function admitHybridCandidates(candidates: RetrievalCandidate[]): HybridAdmission {
  if (!candidates.length) return { decision: "none" };
  const A = HYBRID_ADMISSION;
  const exact = candidates.filter((c) => c.exact);
  const top = candidates[0]!;
  const second = candidates[1];
  // A single exact name citation anchors that skill ("use the X skill").
  if (exact.length === 1) return { decision: "auto", selected: exact[0]! };
  // Multiple exact citations are ambiguous and never auto-admit.
  if (exact.length === 0) {
    if (
      top.bm25 >= A.autoMinBm25 &&
      top.matchedTerms.length >= A.autoMinTerms &&
      top.anchorTerms.length >= A.minAnchorTerms &&
      (!second || top.bm25 >= A.autoMargin * (second.bm25 || 0))
    ) {
      return { decision: "auto", selected: top };
    }
    if (
      top.bm25 >= A.fallbackMinBm25 &&
      top.matchedTerms.length >= A.fallbackMinTerms &&
      top.anchorTerms.length >= A.minAnchorTerms &&
      (!second || top.bm25 >= A.fallbackMargin * (second.bm25 || 0))
    ) {
      return { decision: "pending", fallback: top };
    }
  }
  return { decision: "pending" };
}

export async function routeUserPrompt(
  workspaceDir: string,
  prompt: string,
  options?: {
    threshold?: number;
    includeGlobal?: boolean;
    includeSkillMd?: boolean;
    homeDir?: string;
    toolRegistry?: ToolRegistry;
    recordCandidate?: boolean;
    /** Scoring engine. "heuristic" (default) = legacy additive scorer; "hybrid"
     * = ECC-derived BM25F + n-gram retrieval with calibrated admission tiers. */
    engine?: "heuristic" | "hybrid";
  },
): Promise<SkillRouteResult> {
  const ws = path.resolve(workspaceDir);
  const threshold = options?.threshold ?? 2.4;
  const engine = options?.engine ?? "heuristic";
  const manifests = await loadSkillRegistry(ws, {
    includeGlobal: options?.includeGlobal ?? false,
    includeSkillMd: options?.includeSkillMd ?? true,
    homeDir: options?.homeDir,
  });

  let ranked: SkillRouteResult["ranked"] = [];
  let topManifest: SkillManifest | undefined;
  let topScore = 0;
  let matched = false;
  let effectiveThreshold = threshold;
  let secondarySkills: Array<{ id: string; name: string; score: number }> = [];
  let hybridFallbackId: string | undefined;

  if (engine === "hybrid") {
    const eccTriggers = await loadEccSkillTriggers();
    const byPrefixed = new Map<string, SkillManifest>(manifests.map((m) => [`skill:${m.id}`, m]));
    const entries = manifests.map((m) => manifestToRetrievalEntry(m, eccTriggers));
    const candidates = searchRetrieval(buildRetrievalIndex(entries), prompt, { limit: 8 });
    ranked = candidates.map((c) => ({
      id: c.id.slice("skill:".length),
      name: byPrefixed.get(c.id)?.name ?? c.id,
      score: c.bm25,
      matchedKeywords: c.matchedTerms,
      matchedIntents: c.anchorTerms,
      coreObjectiveBoost: c.exact ? 1 : 0,
    }));
    effectiveThreshold = HYBRID_ADMISSION.autoMinBm25;
    topScore = candidates[0]?.bm25 ?? 0;
    const admission = admitHybridCandidates(candidates);
    if (admission.decision === "auto" && admission.selected) {
      const sel = admission.selected;
      topManifest = byPrefixed.get(sel.id);
      matched = Boolean(topManifest);
      topScore = sel.bm25;
      secondarySkills = candidates
        .filter((c) => c.id !== sel.id && c.bm25 >= HYBRID_ADMISSION.fallbackMinBm25)
        .slice(0, 2)
        .map((c) => ({ id: c.id.slice("skill:".length), name: byPrefixed.get(c.id)?.name ?? c.id, score: c.bm25 }));
    } else if (admission.fallback) {
      hybridFallbackId = admission.fallback.id.slice("skill:".length);
    }
  } else {
    const index = buildSearchableSkillIndex(manifests);
    const scored = index
      .map((entry) => scoreSkillEntry(prompt, entry))
      .sort((a, b) => b.score - a.score || b.coreObjectiveBoost - a.coreObjectiveBoost);
    ranked = scored.slice(0, 8).map((s) => ({
      id: s.manifest.id,
      name: s.manifest.name,
      score: s.score,
      matchedKeywords: s.matchedKeywords,
      matchedIntents: s.matchedIntents,
      coreObjectiveBoost: s.coreObjectiveBoost,
    }));
    const topScored = scored[0];
    topScore = topScored?.score ?? 0;
    matched = Boolean(topScored && topScored.score >= threshold);
    if (matched && topScored) {
      topManifest = topScored.manifest;
      secondarySkills = scored
        .slice(1, 3)
        .filter((s) => s.score >= threshold && s.score >= topScored.score * 0.75)
        .map((s) => ({ id: s.manifest.id, name: s.manifest.name, score: s.score }));
    }
  }

  if (!matched || !topManifest) {
    let candidateRecorded: CandidateSkillEntry | undefined;
    if (options?.recordCandidate && prompt.trim().length >= 8) {
      candidateRecorded = await recordCandidateSkill(ws, prompt).catch(() => undefined);
    }
    const statusLines = [
      "<skill_route_status path=\"un-skillified\">",
      "No registered skill matched this request above threshold.",
    ];
    if (engine === "hybrid" && ranked.length) {
      const ordered = hybridFallbackId
        ? [hybridFallbackId, ...ranked.map((r) => r.id).filter((id) => id !== hybridFallbackId)]
        : ranked.map((r) => r.id);
      statusLines.push(
        `Closest skills (load one explicitly via skill tools only if it fits): ${ordered.slice(0, 3).join(", ")}.`,
      );
    }
    statusLines.push(
      "Proceed with generic reasoning, verify intermediate results, and keep path marked as un-skillified.",
      "</skill_route_status>",
    );
    return {
      matched: false,
      path: "un-skillified",
      threshold: effectiveThreshold,
      score: topScore,
      ranked,
      promptDirective: statusLines.join("\n"),
      candidateRecorded,
    };
  }

  const top = { manifest: topManifest, score: topScore };

  // Step 3: Read skill body + verify reference files + lazily load declared tool schemas
  let skillBody: string | undefined;
  if (top.manifest.skillDir) {
    const expanded = await expandSkill(ws, top.manifest.name, {
      includeGlobal: options?.includeGlobal ?? false,
      homeDir: options?.homeDir,
    }).catch(() => null);
    if (expanded?.found && expanded.body) {
      skillBody = expanded.body;
    }
  }

  const referenceFiles: Array<{ path: string; exists: boolean }> = [];
  for (const rf of top.manifest.reference_files ?? []) {
    const abs = path.isAbsolute(rf) ? rf : path.resolve(ws, rf);
    const exists = await stat(abs).then(() => true).catch(() => false);
    referenceFiles.push({ path: rf, exists });
  }

  const loadedToolSchemas = resolveDeclaredToolSchemas(top.manifest.tools, options?.toolRegistry);

  const directiveLines: string[] = [
    `<active_skill_route path="skillified" id="${top.manifest.id}" name="${top.manifest.name}" score="${top.score}">`,
    `Owner skill: **${top.manifest.name}** (\`${top.manifest.id}\`) — ${top.manifest.description}`,
    "Follow playbook order: inputs -> steps -> verification -> delivery.",
  ];
  if (top.manifest.params?.required?.length) {
    directiveLines.push(`Required parameters: ${top.manifest.params.required.join(", ")}`);
  }
  if (top.manifest.params?.optional?.length) {
    directiveLines.push(`Optional parameters: ${top.manifest.params.optional.join(", ")}`);
  }
  if (referenceFiles.length > 0) {
    directiveLines.push(
      `Reference files (read before executing): ${referenceFiles.map((r) => `${r.path}${r.exists ? "" : " (missing)"}`).join(", ")}`,
    );
  }
  if (loadedToolSchemas.length > 0) {
    directiveLines.push("Declared tools & lazily loaded schemas (use exact parameter names/types):");
    for (const t of loadedToolSchemas) {
      const schemaStr = t.parameters
        ? JSON.stringify(t.parameters)
        : t.declaredParams
          ? JSON.stringify(t.declaredParams)
          : "{}";
      directiveLines.push(`- ${t.id}${t.registered ? "" : " (manifest-declared)"}: ${schemaStr}`);
    }
  }
  if (top.manifest.delivery) {
    const d = top.manifest.delivery;
    directiveLines.push(
      `Delivery rules: artifact_type=${d.artifact_type ?? "any"}${d.output_dir ? `, output_dir=${d.output_dir}` : ""}${d.channel ? `, channel=${d.channel}` : ""}`,
    );
  }
  if (secondarySkills.length > 0) {
    directiveLines.push(
      `Optional boundary skills (only for steps they cover): ${secondarySkills.map((s) => s.id).join(", ")}`,
    );
  }
  if (skillBody) {
    directiveLines.push("", "## Loaded Skill Playbook", skillBody.slice(0, 12_000));
  }
  directiveLines.push("</active_skill_route>");

  return {
    matched: true,
    path: "skillified",
    threshold: effectiveThreshold,
    score: top.score,
    manifest: top.manifest,
    secondarySkills,
    ranked,
    skillBody,
    referenceFiles,
    loadedToolSchemas,
    promptDirective: directiveLines.join("\n"),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Built-in Lazy Tool Schema Discovery & Skill Routing Tools
 * ═══════════════════════════════════════════════════════════════════════════ */

export function createSkillRouterTools(
  workspaceDir: string,
  toolRegistry: ToolRegistry,
  options?: { includeGlobal?: boolean; homeDir?: string },
): ToolDefinition[] {
  const discoverToolSchemaTool: ToolDefinition<{ tool_names: string[] }> = {
    name: "discover_tool_schema",
    description:
      "Lazily load the exact JSON Schema (parameter names, types, enums, and required fields) for one or more tools before calling them. Never guess parameter names or types.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        tool_names: {
          type: "array",
          items: { type: "string" },
          description: "Tool names/IDs whose exact parameter schemas you need to inspect.",
        },
      },
      required: ["tool_names"],
    },
    async execute(args) {
      const names = Array.isArray(args.tool_names) ? args.tool_names.map(String) : [];
      if (names.length === 0) {
        return { content: "Provide at least one tool name in tool_names.", isError: true };
      }
      const defs = new Map(toolRegistry.list().map((t) => [t.name, t]));
      const out = names.map((id) => {
        const def = defs.get(id);
        if (!def) {
          return { id, found: false, error: `Tool "${id}" is not registered in this environment.` };
        }
        return {
          id: def.name,
          found: true,
          description: def.description,
          readOnly: Boolean(def.readOnly),
          parameters: def.parameters,
        };
      });
      return { content: JSON.stringify(out, null, 2) };
    },
  };

  const routeSkillTool: ToolDefinition<{ request: string; record_candidate?: boolean }> = {
    name: "route_skill",
    description:
      "Match a user request against the local YAML/JSON skill registry using intent & core-objective scoring. Returns the matched manifest, reference files, and lazily loaded tool schemas — or marks the path un-skillified.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        request: { type: "string", description: "User request text to match against the skill registry." },
        record_candidate: {
          type: "boolean",
          description: "If true and no skill matches, log the request to .harness/skills/candidates.jsonl.",
        },
      },
      required: ["request"],
    },
    async execute(args) {
      const res = await routeUserPrompt(workspaceDir, args.request, {
        includeGlobal: options?.includeGlobal ?? false,
        homeDir: options?.homeDir,
        toolRegistry,
        recordCandidate: Boolean(args.record_candidate),
      });
      return {
        content: JSON.stringify(
          {
            matched: res.matched,
            path: res.path,
            score: res.score,
            threshold: res.threshold,
            skill: res.manifest
              ? {
                  id: res.manifest.id,
                  name: res.manifest.name,
                  description: res.manifest.description,
                  reference_files: res.referenceFiles,
                  params: res.manifest.params,
                  delivery: res.manifest.delivery,
                }
              : null,
            loadedToolSchemas: res.loadedToolSchemas ?? [],
            secondarySkills: res.secondarySkills ?? [],
            topCandidates: res.ranked.slice(0, 3),
            candidateRecorded: res.candidateRecorded ?? null,
          },
          null,
          2,
        ),
      };
    },
  };

  return [discoverToolSchemaTool as ToolDefinition, routeSkillTool as ToolDefinition];
}
