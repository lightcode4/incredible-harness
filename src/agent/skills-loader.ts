import { execFile } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ALL_HARNESS_SKILLS, BUILTIN_SKILLS, getBuiltinSkill } from "./builtin-skills.ts";
import {
  recordSkillIntegrity,
  resolveSkillIntegrityPolicy,
  verifySkillIntegrityReport,
  type SkillIntegrityPolicy,
  type SkillIntegrityStatus,
} from "./skill-integrity.ts";
import type { ToolDefinition } from "./types.ts";

export interface SkillIndexEntry {
  name: string;
  slug: string;
  description: string;
  skillDir: string;
  skillPath: string;
  scope: "workspace" | "global" | "builtin";
  sourceRoot: string;
  hasReferences: boolean;
  hasScripts: boolean;
  referenceFiles: string[];
  scriptFiles: string[];
  estimatedBodyChars: number;
  lineCount?: number;
  warnings: string[];
  /**
   * Supply-chain state against `.harness/skills/skill.lock.json`. Absent when the
   * policy is "off" or for builtins (they ship with the binary).
   */
  integrity?: SkillIntegrityStatus;
}

export interface ExpandedSkillResult {
  found: boolean;
  skill?: SkillIndexEntry;
  body?: string;
  lineCount?: number;
  references: Array<{ name: string; bytes: number }>;
  scripts: Array<{ name: string; bytes: number }>;
  error?: string;
}

export interface SkillIndexSummary {
  skills: SkillIndexEntry[];
  rootsScanned: string[];
  indexPromptChars: number;
  fullBodiesChars: number;
  estimatedIndexTokens: number;
  estimatedFullTokens: number;
  tokenSavingsPercent: number;
}

const MAX_HEADER_BYTES = 2400;
const LEAN_SKILL_MAX_LINES = 500;
const MAX_PROMPT_SKILLS = 50;
const SKILL_INDEX_CACHE_TTL_MS = 10 * 60_000;
/**
 * Integrity verdicts are a security signal, so they may not be served stale for ten
 * minutes after a skill directory changes on disk.
 */
const SKILL_INDEX_INTEGRITY_TTL_MS = 60_000;

const skillIndexCache = new Map<string, { expiresAt: number; summary: SkillIndexSummary }>();
const skillIndexInFlight = new Map<string, Promise<SkillIndexSummary>>();

export function invalidateSkillIndexCache(): void {
  skillIndexCache.clear();
  skillIndexInFlight.clear();
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Parse ONLY the YAML frontmatter header from the first chunk of a SKILL.md file.
 * Level 1 discovery avoids loading full SKILL.md bodies into memory or prompts.
 */
export function parseYamlHeaderOnly(chunk: string): { name?: string; description?: string; hasFrontmatter: boolean } {
  const m = chunk.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m?.[1]) return { hasFrontmatter: false };
  const meta: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  let currentKey = "";
  for (const line of lines) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv?.[1]) {
      currentKey = kv[1].toLowerCase();
      const rawVal = (kv[2] ?? "").trim().replace(/^["']|["']$/g, "");
      meta[currentKey] = rawVal === "|" || rawVal === ">" ? "" : rawVal;
    } else if (currentKey && /^\s+/.test(line)) {
      meta[currentKey] = `${meta[currentKey] ?? ""} ${line.trim()}`.trim();
    }
  }
  return {
    name: meta.name || undefined,
    description: meta.description || undefined,
    hasFrontmatter: true,
  };
}

/** Lint a skill's description & size against Progressive Disclosure best practices. */
export function lintSkillMetadata(opts: {
  name: string;
  description: string;
  estimatedBytes: number;
  lineCount?: number;
}): string[] {
  const warnings: string[] = [];
  const desc = opts.description.trim();
  if (desc.length < 24) {
    warnings.push("Description is very short — add trigger scenarios so the agent routes reliably.");
  } else if (
    !/\b(use\s+(when|whenever|for|to|if)|when\s+the\s+user|whenever|trigger|asks?\s+(to|for)|mentions?)\b/i.test(desc)
  ) {
    warnings.push(
      'Tip: make description trigger-first (e.g. "... Use whenever the user mentions <topic>.").',
    );
  }
  if (typeof opts.lineCount === "number" && opts.lineCount > LEAN_SKILL_MAX_LINES) {
    warnings.push(
      `SKILL.md is ${opts.lineCount} lines (> ${LEAN_SKILL_MAX_LINES}). Move bulky docs into references/.`,
    );
  } else if (opts.estimatedBytes > 24_000) {
    warnings.push("SKILL.md is large (>24 KB) — consider moving reference schemas into references/.");
  }
  return warnings;
}

async function readHeadChunk(filePath: string, maxBytes = MAX_HEADER_BYTES): Promise<string> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function listSubdirFiles(dirPath: string): Promise<Array<{ name: string; bytes: number }>> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    const out: Array<{ name: string; bytes: number }> = [];
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isFile() || e.name.startsWith(".")) continue;
      const st = await stat(path.join(dirPath, e.name)).catch(() => null);
      out.push({ name: e.name, bytes: st?.size ?? 0 });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Level 1 — Lightweight Startup Discovery Index.
 * Scans `.harness/skills`, `.agents/skills`, and `.claude/skills` (workspace + optional global)
 * reading ONLY YAML `name` and `description` headers so unrelated skills never consume prompt tokens.
 */
export async function discoverSkillIndex(
  workspaceDir: string,
  options?: {
    includeGlobal?: boolean;
    includeBuiltins?: boolean;
    homeDir?: string;
    bypassCache?: boolean;
    integrityPolicy?: SkillIntegrityPolicy;
  },
): Promise<SkillIndexSummary> {
  const ws = path.resolve(workspaceDir);
  const home = path.resolve(options?.homeDir ?? os.homedir());
  const includeGlobal = options?.includeGlobal ?? true;
  const includeBuiltins = options?.includeBuiltins ?? includeGlobal;
  const policy = resolveSkillIntegrityPolicy(options?.integrityPolicy);
  const cacheKey = `${ws}|${home}|${includeGlobal ? "1" : "0"}|${includeBuiltins ? "1" : "0"}|${policy}`;
  if (!options?.bypassCache) {
    const cached = skillIndexCache.get(cacheKey);
    if (cached) {
      // Stale-while-revalidate: return immediately so chat turns never stall scanning thousands of global skills
      if (cached.expiresAt <= Date.now() && !skillIndexInFlight.has(cacheKey)) {
        const bg = discoverSkillIndex(workspaceDir, { ...options, bypassCache: true })
          .catch(() => cached.summary)
          .finally(() => {
            skillIndexInFlight.delete(cacheKey);
          });
        skillIndexInFlight.set(cacheKey, bg);
      }
      return cached.summary;
    }
    const pending = skillIndexInFlight.get(cacheKey);
    if (pending) return pending;
  }

  const candidateRoots: Array<{ dir: string; scope: "workspace" | "global"; label: string }> = [
    { dir: path.join(ws, ".harness", "skills"), scope: "workspace", label: ".harness/skills" },
    { dir: path.join(ws, ".agents", "skills"), scope: "workspace", label: ".agents/skills" },
    { dir: path.join(ws, ".claude", "skills"), scope: "workspace", label: ".claude/skills" },
  ];
  if (includeGlobal) {
    candidateRoots.push(
      { dir: path.join(home, ".harness", "skills"), scope: "global", label: "~/.harness/skills" },
      { dir: path.join(home, ".agents", "skills"), scope: "global", label: "~/.agents/skills" },
      { dir: path.join(home, ".claude", "skills"), scope: "global", label: "~/.claude/skills" },
    );
  }

  const byKey = new Map<string, SkillIndexEntry>();
  const rootsScanned: string[] = [];

  for (const root of candidateRoots) {
    let entries;
    try {
      entries = await readdir(root.dir, { withFileTypes: true });
      rootsScanned.push(root.label);
    } catch {
      continue;
    }

    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const skillDir = path.join(root.dir, e.name);
      const skillPath = path.join(skillDir, "SKILL.md");
      let st;
      try {
        st = await stat(skillPath);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }

      let headChunk = "";
      try {
        headChunk = await readHeadChunk(skillPath, MAX_HEADER_BYTES);
      } catch {
        continue;
      }

      const header = parseYamlHeaderOnly(headChunk);
      const name = (header.name || e.name).trim();
      const slug = e.name.toLowerCase();
      const key = name.toLowerCase();
      if (byKey.has(key)) continue;

      const description =
        header.description ||
        headChunk
          .replace(/^---[\s\S]*?---/, "")
          .trim()
          .split(/\r?\n/)[0]
          ?.replace(/^#+\s*/, "")
          .slice(0, 140) ||
        `Skill "${name}"`;

      const [refFiles, scriptFiles] = await Promise.all([
        listSubdirFiles(path.join(skillDir, "references")),
        listSubdirFiles(path.join(skillDir, "scripts")),
      ]);

      const warnings = lintSkillMetadata({
        name,
        description,
        estimatedBytes: st.size,
      });

      byKey.set(key, {
        name,
        slug,
        description,
        skillDir,
        skillPath,
        scope: root.scope,
        sourceRoot: root.label,
        hasReferences: refFiles.length > 0,
        hasScripts: scriptFiles.length > 0,
        referenceFiles: refFiles.map((f) => f.name),
        scriptFiles: scriptFiles.map((f) => f.name),
        estimatedBodyChars: st.size,
        warnings,
      });
    }
  }

  // Supply-chain check: hash only skills that have a lock entry, then annotate —
  // or, under "enforce", withhold a skill whose content changed after install.
  let quarantined: SkillIndexEntry[] = [];
  if (policy !== "off" && byKey.size > 0) {
    const live = [...byKey.values()]
      .filter((e) => e.scope !== "builtin")
      .map((e) => ({ id: e.slug, dir: e.skillDir }));
    const report = await verifySkillIntegrityReport(workspaceDir, live, policy).catch(() => null);
    if (report) {
      const statusById = new Map(report.skills.map((v) => [v.id, v]));
      for (const entry of byKey.values()) {
        const verdict = statusById.get(entry.slug);
        if (!verdict) continue;
        entry.integrity = verdict.status;
        if (policy === "enforce" && verdict.status === "modified") {
          quarantined.push(entry);
        }
      }
      for (const entry of quarantined) byKey.delete(entry.name.toLowerCase());
    }
  }

  if (includeBuiltins) {
    rootsScanned.push("builtin:lightcode4");
    for (const b of ALL_HARNESS_SKILLS) {
      const key = b.name.toLowerCase();
      if (byKey.has(key)) continue;
      const refNames = Object.keys(b.references ?? {});
      const refChars = refNames.reduce((sum, name) => sum + Buffer.byteLength(b.references[name] ?? "", "utf8"), 0);
      const estimatedBodyChars = Buffer.byteLength(b.body, "utf8") + refChars;
      const warnings = lintSkillMetadata({
        name: b.name,
        description: b.description,
        estimatedBytes: Buffer.byteLength(b.body, "utf8"),
        lineCount: b.body.split(/\r?\n/).length,
      });
      byKey.set(key, {
        name: b.name,
        slug: b.slug,
        description: b.description,
        skillDir: `builtin://${b.slug}`,
        skillPath: `builtin://${b.slug}/SKILL.md`,
        scope: "builtin",
        sourceRoot: "built-in",
        hasReferences: refNames.length > 0,
        hasScripts: false,
        referenceFiles: refNames,
        scriptFiles: [],
        estimatedBodyChars,
        warnings,
      });
    }
  }

  const skills = Array.from(byKey.values());
  const indexSection = buildProgressiveSkillPromptSection(skills);
  const indexPromptChars = indexSection.length;
  const fullBodiesChars = skills.reduce((sum, s) => sum + s.estimatedBodyChars, 0);
  const estimatedIndexTokens = Math.ceil(indexPromptChars / 4);
  const estimatedFullTokens = Math.ceil(fullBodiesChars / 4);
  const tokenSavingsPercent =
    estimatedFullTokens > 0
      ? Math.max(0, Math.round(((estimatedFullTokens - estimatedIndexTokens) / estimatedFullTokens) * 100))
      : 0;

  const summary: SkillIndexSummary = {
    skills,
    rootsScanned,
    indexPromptChars,
    fullBodiesChars,
    estimatedIndexTokens,
    estimatedFullTokens,
    tokenSavingsPercent,
  };
  const ttl = policy === "off" ? SKILL_INDEX_CACHE_TTL_MS : SKILL_INDEX_INTEGRITY_TTL_MS;
  skillIndexCache.set(cacheKey, { expiresAt: Date.now() + ttl, summary });
  return summary;
}

/**
 * Format the compact Level-1 Discovery Index injected into the system prompt.
 * Prioritizes all workspace skills first and caps total prompt entries to stay ultra-lean
 * even when thousands of global skills exist on disk (pointing the agent to `search_skills`).
 */
export function buildProgressiveSkillPromptSection(
  skills: SkillIndexEntry[],
  maxInPrompt = MAX_PROMPT_SKILLS,
): string {
  if (skills.length === 0) return "";
  const workspaceSkills = skills.filter((s) => s.scope === "workspace");
  const builtinSkills = skills.filter((s) => s.scope === "builtin");
  const globalSkills = skills.filter((s) => s.scope === "global");
  // `maxInPrompt` is a TRUE cap on the upfront index. Order by priority
  // (the user's own workspace skills first, then built-ins, then globals) and
  // keep the user's workspace skills even if they alone exceed the budget, but
  // never let built-in/global catalogs blow past it. Previously only globals
  // were capped while all workspace+builtin skills rendered uncapped, so a large
  // catalog (e.g. thousands of installed skills -> ~90 built-ins shown) dumped
  // 5-9k tokens into every prompt — ruinous for local-model context and prefill.
  // Everything hidden stays discoverable via `search_skills`/`expand_skill`.
  const ordered = [...workspaceSkills, ...builtinSkills, ...globalSkills];
  const budget = Math.max(maxInPrompt, workspaceSkills.length);
  const shown = ordered.slice(0, budget);
  const hiddenCount = Math.max(0, skills.length - shown.length);

  const lines = shown.map((s) => {
    const badges: string[] = [];
    if (s.hasReferences) badges.push(`refs:${s.referenceFiles.length}`);
    if (s.hasScripts) badges.push(`scripts:${s.scriptFiles.length}`);
    const tag = badges.length ? ` [${badges.join(", ")}]` : "";
    const shortDesc = s.description.length > 110 ? s.description.slice(0, 107) + "..." : s.description;
    return `- **${s.name}**${tag}: ${shortDesc}`;
  });
  if (hiddenCount > 0) {
    lines.push(
      `- *(+${hiddenCount} additional global skills indexed on disk — call \`search_skills(query)\` to discover matching skills by keyword, then \`expand_skill(skill_name)\` to load one on demand.)*`,
    );
  }
  return [
    "## Available Skills (Progressive Disclosure — Level 1 Index)",
    "Only skill names and one-line trigger descriptions are loaded upfront to keep context lean.",
    "- **Level 2 (Semantic Routing):** When the user's request matches any skill below (or found via `search_skills`), call `expand_skill` (or `activate_skill`) with the skill name to load its full `SKILL.md` workflow before executing.",
    "- **Level 3 (On-Demand Resources & Composability):** Once expanded, only call `read_skill_reference` for files in `references/` or `run_skill_script` for deterministic scripts in `scripts/` if the current subtask requires them. For multi-domain tasks, activate and chain multiple skills sequentially or via `spawn_subagent`.",
    "",
    ...lines,
  ].join("\n");
}

/**
 * Full-Preload Skill Prompt Builder (Level 2 = full SKILL.md workflows, Level 3 = full workflows + all Level-3 references/).
 * Preloads workspace and built-in skills directly into the prompt so the agent has immediate access
 * to complete workflows and reference sheets without extra round-trips.
 */
export async function buildFullLevelSkillsPromptSection(
  workspaceDir: string,
  skills: SkillIndexEntry[],
  depth: 2 | 3 = 3,
  options?: {
    includeGlobal?: boolean;
    includeBuiltins?: boolean;
    homeDir?: string;
    maxSkills?: number;
    preloadScope?: "workspace" | "core" | "all";
  },
): Promise<string> {
  if (skills.length === 0) return "";
  const workspaceSkills = skills.filter((s) => s.scope === "workspace");
  const builtinSkills = skills.filter((s) => s.scope === "builtin");
  const globalSkills = skills.filter((s) => s.scope === "global");
  const maxSkills = options?.maxSkills ?? 250;
  const scope = options?.preloadScope ?? "all";
  const coreSlugs = new Set(BUILTIN_SKILLS.map((b) => b.slug));

  let primaryOrdered: SkillIndexEntry[];
  let indexedOnly: SkillIndexEntry[] = [];
  if (scope === "workspace") {
    primaryOrdered = workspaceSkills;
    indexedOnly = [...builtinSkills, ...globalSkills];
  } else if (scope === "core") {
    const coreBuiltins = builtinSkills.filter((s) => coreSlugs.has(s.slug));
    const galleryBuiltins = builtinSkills.filter((s) => !coreSlugs.has(s.slug));
    primaryOrdered = [...workspaceSkills, ...coreBuiltins];
    indexedOnly = [...galleryBuiltins, ...globalSkills];
  } else {
    primaryOrdered = [...workspaceSkills, ...builtinSkills];
    indexedOnly = globalSkills;
  }

  const toPreload = primaryOrdered.slice(0, maxSkills);
  const overflow = [...primaryOrdered.slice(maxSkills), ...indexedOnly];

  const blocks: string[] = [
    depth === 3 && scope === "all"
      ? `## Preloaded Active Skills (MAX LEVEL — Full Level 1 + Level 2 + Level 3 · ${toPreload.length} skills)`
      : depth === 3
        ? `## Preloaded Active Skills (Level 3 Core — ${toPreload.length} skills preloaded · ${overflow.length} indexed)`
        : `## Preloaded Active Skills (Level 2 Workflows — ${toPreload.length} skills preloaded · ${overflow.length} indexed)`,
    depth === 3
      ? "Active skills are preloaded below with complete Level-2 workflows and Level-3 reference sheets. Use `run_skill_script` whenever a skill ships executable scripts/, or `expand_skill` for any indexed skills."
      : "Active skills are preloaded below with complete Level-2 workflows. Call `read_skill_reference`, `run_skill_script`, or `expand_skill` on demand if needed.",
    "",
  ];

  for (const s of toPreload) {
    const expanded = await expandSkill(workspaceDir, s.name, {
      includeGlobal: options?.includeGlobal ?? true,
      includeBuiltins: options?.includeBuiltins ?? true,
      homeDir: options?.homeDir,
    });
    if (!expanded.found) continue;
    const tag = s.scope === "builtin" ? "built-in" : s.sourceRoot;
    blocks.push(`### Skill: ${s.name} [${tag}]`);
    if (expanded.body) {
      blocks.push(expanded.body.slice(0, 6000));
    }
    if (depth === 3 && expanded.references.length > 0) {
      for (const ref of expanded.references) {
        const refRes = await readSkillReferenceFile(workspaceDir, s.name, ref.name, {
          includeGlobal: options?.includeGlobal ?? true,
          includeBuiltins: options?.includeBuiltins ?? true,
          homeDir: options?.homeDir,
        });
        if (refRes.ok && refRes.content) {
          blocks.push(`#### Reference (${s.name}/references/${ref.name})\n${refRes.content.slice(0, 4000)}`);
        }
      }
    }
    if (expanded.scripts.length > 0) {
      blocks.push(`*Scripts available via \`run_skill_script\`: ${expanded.scripts.map((sc) => sc.name).join(", ")}*`);
    }
    blocks.push("");
  }

  if (overflow.length > 0) {
    blocks.push(`### Additional Skills Indexed (call \`expand_skill\` or \`search_skills\` on demand — ${overflow.length} total)`);
    for (const o of overflow.slice(0, 40)) {
      blocks.push(`- **${o.name}**: ${o.description.slice(0, 140)}`);
    }
    if (overflow.length > 40) {
      blocks.push(`- *(+${overflow.length - 40} more searchable via \`search_skills\`)*`);
    }
  }

  return blocks.join("\n");
}

/**
 * Level 2 — Expand a specific skill on demand, returning its full `SKILL.md` body
 * plus an inventory of available Level-3 `references/` and `scripts/` files.
 */
export async function expandSkill(
  workspaceDir: string,
  skillName: string,
  options?: { includeGlobal?: boolean; includeBuiltins?: boolean; homeDir?: string },
): Promise<ExpandedSkillResult> {
  const query = skillName.trim().toLowerCase();
  if (!query) {
    return { found: false, references: [], scripts: [], error: "skill_name is required." };
  }
  const index = await discoverSkillIndex(workspaceDir, options);
  const match =
    index.skills.find((s) => s.name.toLowerCase() === query || s.slug === query) ??
    index.skills.find((s) => s.name.toLowerCase().includes(query) || s.slug.includes(query));

  if (!match) {
    const available = index.skills.map((s) => s.name).join(", ") || "(none installed)";
    return {
      found: false,
      references: [],
      scripts: [],
      error: `Skill "${skillName}" not found. Available skills: ${available}`,
    };
  }

  if (match.scope === "builtin") {
    const builtin = getBuiltinSkill(match.slug) ?? getBuiltinSkill(match.name);
    if (!builtin) {
      return { found: false, references: [], scripts: [], error: `Built-in skill "${skillName}" not found.` };
    }
    const body = builtin.body.trim();
    const lineCount = body.split(/\r?\n/).length;
    const references = Object.entries(builtin.references ?? {}).map(([name, content]) => ({
      name,
      bytes: Buffer.byteLength(content, "utf8"),
    }));
    const enrichedSkill: SkillIndexEntry = {
      ...match,
      lineCount,
      hasReferences: references.length > 0,
      referenceFiles: references.map((r) => r.name),
      warnings: lintSkillMetadata({
        name: match.name,
        description: match.description,
        estimatedBytes: Buffer.byteLength(body, "utf8"),
        lineCount,
      }),
    };
    return {
      found: true,
      skill: enrichedSkill,
      body,
      lineCount,
      references,
      scripts: [],
    };
  }

  const raw = await readFile(match.skillPath, "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  const lineCount = raw.split(/\r?\n/).length;
  const [references, scripts] = await Promise.all([
    listSubdirFiles(path.join(match.skillDir, "references")),
    listSubdirFiles(path.join(match.skillDir, "scripts")),
  ]);

  const enrichedSkill: SkillIndexEntry = {
    ...match,
    lineCount,
    warnings: lintSkillMetadata({
      name: match.name,
      description: match.description,
      estimatedBytes: Buffer.byteLength(raw, "utf8"),
      lineCount,
    }),
  };

  return {
    found: true,
    skill: enrichedSkill,
    body,
    lineCount,
    references,
    scripts,
  };
}

/**
 * Level 3 — Read a single reference document inside `<skill>/references/` on demand.
 */
export async function readSkillReferenceFile(
  workspaceDir: string,
  skillName: string,
  referenceFile: string,
  options?: { includeGlobal?: boolean; includeBuiltins?: boolean; homeDir?: string },
): Promise<{ ok: boolean; path?: string; content?: string; error?: string }> {
  const expanded = await expandSkill(workspaceDir, skillName, options);
  if (!expanded.found || !expanded.skill) {
    return { ok: false, error: expanded.error || `Skill "${skillName}" not found.` };
  }
  if (expanded.skill.scope === "builtin") {
    const builtin = getBuiltinSkill(expanded.skill.slug) ?? getBuiltinSkill(expanded.skill.name);
    const reqName = referenceFile.trim().replace(/^references[/\\]/i, "");
    const content = builtin?.references?.[reqName];
    if (typeof content === "string") {
      return {
        ok: true,
        path: `builtin://${expanded.skill.slug}/references/${reqName}`,
        content,
      };
    }
    const avail = Object.keys(builtin?.references ?? {}).join(", ") || "(none)";
    return {
      ok: false,
      error: `Reference "${referenceFile}" not found in built-in skill "${expanded.skill.name}". Available: ${avail}`,
    };
  }
  const refsRoot = path.join(expanded.skill.skillDir, "references");
  const target = path.resolve(refsRoot, referenceFile.trim());
  if (!isInsideDir(refsRoot, target)) {
    return { ok: false, error: "Reference file must be inside the skill's references/ directory." };
  }
  try {
    const content = (await readFile(target, "utf8")).slice(0, 40_000);
    return { ok: true, path: target, content };
  } catch (err) {
    const avail = expanded.references.map((r) => r.name).join(", ") || "(none)";
    return {
      ok: false,
      error: `Could not read reference "${referenceFile}" (${err instanceof Error ? err.message : String(err)}). Available: ${avail}`,
    };
  }
}

/**
 * Level 3 — Execute a deterministic bundled script inside `<skill>/scripts/`
 * (Python, Bash, Node/Bun, or executable) instead of making the LLM guess math/validation.
 */
export async function runSkillScriptFile(
  workspaceDir: string,
  skillName: string,
  scriptName: string,
  scriptArgs: string[] = [],
  options?: { includeGlobal?: boolean; homeDir?: string; timeoutMs?: number },
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string; error?: string }> {
  const expanded = await expandSkill(workspaceDir, skillName, options);
  if (!expanded.found || !expanded.skill) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "", error: expanded.error || `Skill "${skillName}" not found.` };
  }
  if (expanded.skill.scope === "builtin") {
    return { ok: false, exitCode: 1, stdout: "", stderr: "", error: `Built-in skill "${expanded.skill.name}" has no bundled scripts/.` };
  }
  const scriptsRoot = path.join(expanded.skill.skillDir, "scripts");
  const target = path.resolve(scriptsRoot, scriptName.trim());
  if (!isInsideDir(scriptsRoot, target)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "", error: "Script must be inside the skill's scripts/ directory." };
  }
  try {
    const st = await stat(target);
    if (!st.isFile()) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "", error: `"${scriptName}" is not a file.` };
    }
  } catch {
    const avail = expanded.scripts.map((s) => s.name).join(", ") || "(none)";
    return { ok: false, exitCode: 1, stdout: "", stderr: "", error: `Script "${scriptName}" not found. Available: ${avail}` };
  }

  const ext = path.extname(target).toLowerCase();
  let cmd = target;
  let argv = scriptArgs;
  if (ext === ".py") {
    cmd = "python3";
    argv = [target, ...scriptArgs];
  } else if (ext === ".sh" || ext === ".bash") {
    cmd = "/bin/bash";
    argv = [target, ...scriptArgs];
  } else if (ext === ".ts" || ext === ".js" || ext === ".mjs") {
    cmd = process.execPath;
    argv = [target, ...scriptArgs];
  }

  return new Promise((resolve) => {
    execFile(
      cmd,
      argv,
      {
        cwd: path.resolve(workspaceDir),
        timeout: options?.timeoutMs ?? 20_000,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const exitCode = err && typeof (err as { code?: unknown }).code === "number"
          ? ((err as { code: number }).code)
          : err
            ? 1
            : 0;
        resolve({
          ok: !err,
          exitCode,
          stdout: (stdout || "").slice(0, 24_000),
          stderr: (stderr || "").slice(0, 8_000),
          error: err ? err.message : undefined,
        });
      },
    );
  });
}

/**
 * Create the 4 Progressive Disclosure Skill Tools for AgentHarness:
 *   - `expand_skill` (Level 2: load full SKILL.md on demand)
 *   - `activate_skill` (Level 2 alias for semantic routing compatibility)
 *   - `read_skill_reference` (Level 3: load specific file from references/ on demand)
 *   - `run_skill_script` (Level 3: execute deterministic script in scripts/)
 */
function normalizeSkillKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function isSkillAllowedByScope(
  skill: { name: string; slug?: string },
  allowedSkills?: string[],
): boolean {
  if (!allowedSkills || allowedSkills.length === 0) return true;
  const allowSet = new Set(allowedSkills.map(normalizeSkillKey).filter(Boolean));
  if (allowSet.size === 0) return true;
  const nameKey = normalizeSkillKey(skill.name);
  const slugKey = skill.slug ? normalizeSkillKey(skill.slug) : "";
  return allowSet.has(nameKey) || (Boolean(slugKey) && allowSet.has(slugKey));
}

export function createSkillTools(
  options?: { includeGlobal?: boolean; homeDir?: string; allowedSkills?: string[] },
): ToolDefinition[] {
  const allowedList =
    Array.isArray(options?.allowedSkills) && options.allowedSkills.length > 0
      ? options.allowedSkills.map((s) => s.trim()).filter(Boolean)
      : undefined;

  const checkScope = (requested: string): string | null => {
    if (!allowedList || allowedList.length === 0) return null;
    if (isSkillAllowedByScope({ name: requested, slug: requested }, allowedList)) return null;
    return `Skill "${requested}" is outside this turn's scoped skills (${allowedList.join(", ")}).`;
  };

  const executeExpand = async (args: { skill_name: string }, ctx: { workspaceDir: string }) => {
    const scopeErr = checkScope(args.skill_name);
    if (scopeErr) return { content: scopeErr, isError: true };
    const res = await expandSkill(ctx.workspaceDir, args.skill_name, options);
    if (!res.found || !res.skill) {
      return { content: res.error || `Skill "${args.skill_name}" not found.`, isError: true };
    }
    if (allowedList && !isSkillAllowedByScope(res.skill, allowedList)) {
      return {
        content: `Skill "${res.skill.name}" is outside this turn's scoped skills (${allowedList.join(", ")}).`,
        isError: true,
      };
    }
    const refSection = res.references.length
      ? `\n\n### Level-3 References Available (load via \`read_skill_reference\` only if needed)\n${res.references.map((r) => `- \`${r.name}\` (${r.bytes} bytes)`).join("\n")}`
      : "";
    const scriptSection = res.scripts.length
      ? `\n\n### Level-3 Scripts Available (run via \`run_skill_script\` — pass \`["--help"]\` to inspect usage)\n${res.scripts.map((s) => `- \`${s.name}\` (${s.bytes} bytes)`).join("\n")}`
      : "";
    return {
      content: [
        `# Activated Skill: ${res.skill.name}`,
        `Source: \`${res.skill.skillPath}\` (${res.lineCount} lines)`,
        "",
        res.body || "",
        refSection,
        scriptSection,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  };

  const expandTool: ToolDefinition<{ skill_name: string }> = {
    name: "expand_skill",
    description:
      "Level 2 Progressive Disclosure loader: pulls the full SKILL.md workflow and lists available references/ and scripts/ for a skill matching the user's task.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        skill_name: {
          type: "string",
          description: "Exact name or slug of the skill from the Level 1 index.",
        },
      },
      required: ["skill_name"],
    },
    execute: executeExpand,
  };

  const activateTool: ToolDefinition<{ skill_name: string }> = {
    name: "activate_skill",
    description:
      "Alias for expand_skill: activates a skill by name and loads its full SKILL.md instructions into active context.",
    readOnly: true,
    parameters: expandTool.parameters,
    execute: executeExpand,
  };

  const readRefTool: ToolDefinition<{ skill_name: string; reference_file: string }> = {
    name: "read_skill_reference",
    description:
      "Level 3 loader: reads a specific documentation, schema, or template file from an activated skill's references/ subfolder on demand.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        skill_name: { type: "string", description: "Skill name or slug." },
        reference_file: { type: "string", description: "Filename inside the skill's references/ folder." },
      },
      required: ["skill_name", "reference_file"],
    },
    async execute(args, ctx) {
      const scopeErr = checkScope(args.skill_name);
      if (scopeErr) return { content: scopeErr, isError: true };
      const r = await readSkillReferenceFile(ctx.workspaceDir, args.skill_name, args.reference_file, options);
      if (!r.ok) return { content: r.error || "Failed to read reference file.", isError: true };
      return { content: `# Reference: ${args.skill_name}/references/${args.reference_file}\n\n${r.content}` };
    },
  };

  const runScriptTool: ToolDefinition<{ skill_name: string; script_name: string; args?: string[] }> = {
    name: "run_skill_script",
    description:
      "Level 3 deterministic executor: runs a Python, Bash, or JS/TS script inside an activated skill's scripts/ folder (pass ['--help'] to inspect options).",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        skill_name: { type: "string", description: "Skill name or slug." },
        script_name: { type: "string", description: "Script filename inside the skill's scripts/ folder." },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Optional CLI arguments passed to the script (e.g. ['--help']).",
        },
      },
      required: ["skill_name", "script_name"],
    },
    async execute(args, ctx) {
      const scopeErr = checkScope(args.skill_name);
      if (scopeErr) return { content: scopeErr, isError: true };
      const r = await runSkillScriptFile(
        ctx.workspaceDir,
        args.skill_name,
        args.script_name,
        args.args ?? [],
        options,
      );
      const out = [
        r.stdout ? `STDOUT:\n${r.stdout}` : "",
        r.stderr ? `STDERR:\n${r.stderr}` : "",
        r.error ? `ERROR: ${r.error}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        content: out || `Script exited with code ${r.exitCode}`,
        isError: !r.ok,
      };
    },
  };

  const searchTool: ToolDefinition<{ query: string; limit?: number }> = {
    name: "search_skills",
    description:
      "Level 1.5 Discovery: searches all installed workspace & global skills by keyword against their YAML name and trigger description so you can pick the best skill to activate with expand_skill.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords describing the domain or task (e.g. 'pdf invoice', 'postgres security', 'stripe')." },
        limit: { type: "number", description: "Max matching skills to return (default: 12)." },
      },
      required: ["query"],
    },
    async execute(args, ctx) {
      const idx = await discoverSkillIndex(ctx.workspaceDir, options);
      const pool = allowedList
        ? idx.skills.filter((s) => isSkillAllowedByScope(s, allowedList))
        : idx.skills;
      const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
      const maxRes = Math.min(30, Math.max(1, Number(args.limit) || 12));
      const scored = pool
        .map((s) => {
          const hay = `${s.name} ${s.description}`.toLowerCase();
          let score = 0;
          for (const t of terms) {
            if (s.name.toLowerCase().includes(t)) score += 3;
            else if (hay.includes(t)) score += 1;
          }
          if (s.scope === "workspace" && score > 0) score += 2;
          return { s, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, maxRes);

      if (scored.length === 0) {
        return { content: `No skills matched "${args.query}" across ${pool.length} indexed skills.` };
      }
      return {
        content: [
          `Found ${scored.length} matching skill(s) out of ${pool.length} indexed (call \`expand_skill\` to activate):`,
          ...scored.map(({ s }) => `- **${s.name}** (${s.sourceRoot}): ${s.description.slice(0, 180)}`),
        ].join("\n"),
      };
    },
  };


  const integrityTool: ToolDefinition<{ action: "status" | "trust"; skill_name?: string }> = {
    name: "skill_integrity",
    description:
      "Skill supply chain check: `status` reports which installed skills still match the digest recorded in .harness/skills/skill.lock.json (and which files changed), `trust` re-records the current content of one skill after you have reviewed the change.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "trust"],
          description: "status: verify all locked skills. trust: accept the current content of skill_name.",
        },
        skill_name: { type: "string", description: "Skill name or slug (required for action=trust)." },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const idx = await discoverSkillIndex(ctx.workspaceDir, options);
      if (args.action === "status") {
        const live = idx.skills
          .filter((e) => e.scope !== "builtin")
          .map((e) => ({ id: e.slug, dir: e.skillDir }));
        const report = await verifySkillIntegrityReport(ctx.workspaceDir, live, "warn", { includeUnrecorded: false });
        const lines = [
          `Skill integrity: ${report.ok ? "OK" : "ATTENTION"} (policy ${report.policy}, lock ${report.lockPath})`,
          `verified=${report.counts.verified} modified=${report.counts.modified} missing=${report.counts.missing} unrecorded=${report.unrecordedTotal}`,
        ];
        for (const v of report.skills) {
          if (v.status === "verified") continue;
          const detail =
            v.status === "modified"
              ? ` — changed: ${v.changedFiles.slice(0, 5).join(", ")}${v.changedFiles.length > 5 ? " …" : ""}`
              : v.status === "missing"
                ? ` — recorded at ${v.recordedDir} but the directory is gone`
                : " — no lock entry (never installed through the marketplace)";
          lines.push(`- ${v.id}: ${v.status}${detail}`);
        }
        return { content: lines.join("\n") };
      }

      const target = idx.skills.find(
        (e) => e.scope !== "builtin" && (e.slug === args.skill_name || e.name.toLowerCase() === (args.skill_name ?? "").toLowerCase()),
      );
      if (!target) {
        return { content: `Skill "${args.skill_name ?? ""}" not found in the index.`, isError: true };
      }
      const entry = await recordSkillIntegrity(ctx.workspaceDir, target.slug, {
        skillDir: target.skillDir,
        source: "agent:trust",
      });
      invalidateSkillIndexCache();
      return {
        content: `Re-recorded "${target.name}" at ${entry.digest.slice(0, 12)} (${Object.keys(entry.files).length} files). Future edits will be reported as modified.`,
      };
    },
  };

  return [
    searchTool as ToolDefinition,
    expandTool as ToolDefinition,
    activateTool as ToolDefinition,
    readRefTool as ToolDefinition,
    runScriptTool as ToolDefinition,
    integrityTool as ToolDefinition,
  ];
}
