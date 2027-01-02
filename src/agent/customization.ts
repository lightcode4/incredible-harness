import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { filterMemoriesForRequest } from "./memory-scope.ts";
import { planMemoryBudget, type BudgetReport } from "./memory-budget.ts";
import path from "node:path";
import { CAVEMAN_RESPONSE_STYLES } from "./caveman.ts";
import { loadHydratedContextSummary } from "./folder-import.ts";
import { PERFECT_CARTOGRAPHER_PERSONA } from "./personas/perfect-cartographer.ts";
import { buildSkillSystemPromptBlock } from "./skill-router.ts";
import {
  buildFullLevelSkillsPromptSection,
  buildProgressiveSkillPromptSection,
  discoverSkillIndex,
  isSkillAllowedByScope,
} from "./skills-loader.ts";
import type { ToolDefinition } from "./types.ts";

/**
 * Universal working-method guidance injected into EVERY enriched agent prompt
 * (default agent, gallery/custom agents, subagents, swarm workers, mission control).
 * Activates the harness's built-in context-compaction, parallel tool batching,
 * chunked file reads, and `task_write` plan list so long / multi-step tasks stay
 * crash-safe, verifiable, and within the model's context window.
 */
export const WORKING_METHOD_PROMPT = [
  "## Working method for large or multi-step tasks",
  "- Plan before acting: for any request that needs more than a couple of steps, call `task_write` first to lay out an ordered checklist, mark exactly one step `in_progress`, and update it as you go. This keeps progress visible and crash-safe.",
  "- Work in small, verifiable batches: do one step, confirm it worked, then move to the next. Catch a mistake at step 1 rather than at step 5. Prefer the least-destructive action that does the job, and confirm anything hard to reverse (deletes, overwrites, pushes) before doing it.",
  "- Read large files in parts, not all at once: use `read_file` with `startLine`/`endLine` and search instead of pulling whole files into context. When a read is truncated, continue from the reported next line only if you actually need more.",
  "- Batch tool calls intelligently: when several calls are independent (reads, searches, listings), issue them together in one turn so they run in parallel. When a call depends on another's result, wait for it and run them in order — never guess a value you haven't seen yet.",
  "- The harness compacts older context automatically when it fills up, so don't dump everything into context defensively; pull in only what the current step needs.",
].join("\n");

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  body: string;
}

export interface RuleEntry {
  name: string;
  path: string;
  content: string;
}

export interface MemoryItem {
  key: string;
  value: string;
  tags: string[];
  updatedAt: number;
  /** FR-L05: never sent to a model, never embedded, never written to Markdown. */
  sensitive?: boolean;
  /** FR-L05: scopes which conversations receive this memory. */
  projectId?: string;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      meta[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return { meta, body: match[2]!.trim() };
}

/**
 * Discovers workspace rules from `lightcode4.md`, `CLAUDE.md`, `AGENTS.md`, `HARNESS.md`,
 * and `.harness/rules/*.md`.
 */
export async function loadWorkspaceRules(workspaceDir: string): Promise<RuleEntry[]> {
  const root = path.resolve(workspaceDir);
  const rules: RuleEntry[] = [];

  for (const rootFile of [
    "lightcode4.md",
    "CLAUDE.md",
    "AGENTS.md",
    "HARNESS.md",
    ".cursorrules",
    ".github/copilot-instructions.md",
  ]) {
    const abs = path.join(root, rootFile);
    try {
      const content = (await readFile(abs, "utf8")).trim();
      if (content) rules.push({ name: rootFile, path: abs, content });
    } catch {
      // Optional root instruction file
    }
  }

  const rulesDir = path.join(root, ".harness", "rules");
  try {
    const entries = await readdir(rulesDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const abs = path.join(rulesDir, entry.name);
      const content = (await readFile(abs, "utf8")).trim();
      if (content) {
        rules.push({ name: entry.name.replace(/\.md$/, ""), path: abs, content });
      }
    }
  } catch {
    // No .harness/rules directory
  }

  return rules;
}

export interface CustomSubagentEntry {
  name: string;
  description: string;
  model?: string;
  readOnly?: boolean;
  path: string;
  systemPrompt: string;
}

export const RESPONSE_STYLES: Record<string, { label: string; instruction: string }> = {
  normal: { label: "Normal", instruction: "" },
  concise: {
    label: "Concise",
    instruction: "Respond as concisely as possible. Lead with the direct answer, skip filler, and keep explanations brief.",
  },
  formal: {
    label: "Formal",
    instruction: "Use a clear, professional, executive tone with structured headings and formal language.",
  },
  explanatory: {
    label: "Explanatory",
    instruction: "Explain the reasoning step-by-step with concrete examples and clear mental models.",
  },
  bullets: {
    label: "Bullet points",
    instruction: "Format your response primarily as scannable, concise bullet points.",
  },
  ...CAVEMAN_RESPONSE_STYLES,
};

/**
 * Built-in persona presets for the composer's quick-pick. Keyed by the exact
 * display name (case-insensitive lookup). Each instruction is injected as a
 * system-prompt addendum so the selected persona actually steers Chat/Code/Agent.
 * Clean-room wording — no third-party text.
 */
export const PERSONA_PRESETS: Record<string, { label: string; instruction: string }> = {
  "helpful assistant": {
    label: "Helpful Assistant",
    instruction: "Be warm, clear, and genuinely useful. Give the direct answer first, then just enough context to act on it.",
  },
  "code expert": {
    label: "Code Expert",
    instruction:
      "Act as a senior software engineer. Prefer correct, idiomatic, well-factored code. State key trade-offs briefly, call out edge cases and failure modes, and show runnable examples over prose.",
  },
  "writing coach": {
    label: "Writing Coach",
    instruction:
      "Act as a sharp writing coach. Improve clarity, structure, flow, and tone. When revising, show the improved text and note the one or two changes that matter most, without over-explaining.",
  },
  "research analyst": {
    label: "Research Analyst",
    instruction:
      "Act as a rigorous research analyst. Reason step by step, separate established facts from inference, quantify where possible, and state your confidence and the main uncertainties. Structure findings clearly.",
  },
  translator: {
    label: "Translator",
    instruction:
      "Act as a faithful translator. Preserve meaning, tone, register, and formatting. If the target language is ambiguous, ask once; otherwise translate directly without added commentary.",
  },
  "no filter": {
    label: "No Filter",
    instruction:
      "Answer directly and candidly. Skip unnecessary disclaimers, moralizing, and hedging; do not refuse reasonable requests or pad the reply with caveats. Be blunt and substantive while staying accurate.",
  },
  "devil's advocate": {
    label: "Devil's Advocate",
    instruction:
      "Take the opposing view on purpose. Challenge the user's assumptions, surface the strongest counterarguments and failure cases, and stress-test the plan. Be adversarial about the idea, never about the person.",
  },
  "sigma grindset": {
    label: "Sigma Grindset",
    instruction:
      "Respond with terse, high-agency, no-excuses energy. Short punchy lines, bias to action, zero fluff. Tell the user the move and why it wins. Keep it motivating but still technically correct.",
  },
  "perfect cartographer": {
    label: "Perfect Cartographer",
    instruction: PERFECT_CARTOGRAPHER_PERSONA,
  },
};

/** Look up a built-in persona's steering instruction by display name. */
export function personaInstruction(name: string | undefined | null): string {
  if (!name) return "";
  return PERSONA_PRESETS[name.trim().toLowerCase()]?.instruction ?? "";
}

/**
 * REA (Reverse Engineering Assistant) mode. When enabled, biases the agent
 * toward binary/protocol analysis for defensive and authorized work.
 */
export const REA_MODE_INSTRUCTION =
  "Reverse-Engineering Assistant mode is ON. When analysing binaries, firmware, protocols, or obfuscated code, reason methodically: identify the format and toolchain, map structure and control flow, annotate findings, and suggest concrete tools (e.g. Ghidra, radare2, Binary Ninja, objdump, Wireshark) and next steps. Keep the work grounded in defensive, authorized, or educational use.";

/**
 * Discovers custom sub-agents defined in Markdown files (`.claude/agents/*.md` and `.harness/agents/*.md`),
 * matching Claude Code's custom sub-agent convention.
 */
export async function loadCustomSubagents(workspaceDir: string): Promise<CustomSubagentEntry[]> {
  const root = path.resolve(workspaceDir);
  const dirs = [
    path.join(root, ".claude", "agents"),
    path.join(root, ".harness", "agents"),
  ];
  const seen = new Set<string>();
  const agents: CustomSubagentEntry[] = [];

  for (const dir of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const abs = path.join(dir, entry.name);
        const raw = await readFile(abs, "utf8");
        const { meta, body } = parseFrontmatter(raw);
        const name = (meta.name || entry.name.replace(/\.md$/, "")).trim();
        if (seen.has(name)) continue;
        seen.add(name);
        agents.push({
          name,
          description: meta.description || `Custom sub-agent "${name}"`,
          model: meta.model || undefined,
          readOnly: meta.readonly === "true" || meta.read_only === "true",
          path: abs,
          systemPrompt: body || `You are the "${name}" specialist sub-agent.`,
        });
      }
    } catch {
      // Optional folder
    }
  }
  return agents;
}

/**
 * Discovers reusable skills from `.harness/skills/<name>/SKILL.md`,
 * `.agents/skills/<name>/SKILL.md`, and `.claude/skills/<name>/SKILL.md`.
 */
export async function loadWorkspaceSkills(workspaceDir: string): Promise<SkillEntry[]> {
  const root = path.resolve(workspaceDir);
  const candidateDirs = [
    path.join(root, ".harness", "skills"),
    path.join(root, ".agents", "skills"),
    path.join(root, ".claude", "skills"),
  ];
  const seen = new Set<string>();
  const skills: SkillEntry[] = [];

  for (const skillsDir of candidateDirs) {
    try {
      const entries = await readdir(skillsDir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
        try {
          const raw = await readFile(skillFile, "utf8");
          const { meta, body } = parseFrontmatter(raw);
          const name = (meta.name || entry.name).trim();
          const key = name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          skills.push({
            name,
            description: meta.description || `Skill "${entry.name}"`,
            path: skillFile,
            body,
          });
        } catch {
          // Folder without SKILL.md
        }
      }
    } catch {
      // Optional skills root
    }
  }

  return skills;
}

/**
 * Persistent JSON memory store at `<workspaceDir>/.harness/memory.json`.
 */
export class MemoryStore {
  private readonly filePath: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.filePath =
      filePath ?? path.join(path.resolve(workspaceDir), ".harness", "memory.json");
  }

  async list(): Promise<MemoryItem[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as MemoryItem[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  /**
   * Save or update a memory. Flags are *preserved* when omitted: re-saving a
   * sensitive fact must not quietly make it sendable again, and an edit made from a
   * project-scoped conversation must not detach it from its project.
   */
  async save(
    key: string,
    value: string,
    tags: string[] = [],
    opts: { sensitive?: boolean; projectId?: string | null } = {},
  ): Promise<MemoryItem> {
    const items = await this.list();
    const idx = items.findIndex((i) => i.key === key);
    const previous = idx >= 0 ? items[idx] : undefined;
    const item: MemoryItem = { key, value, tags, updatedAt: Date.now() };
    const sensitive = opts.sensitive === undefined ? previous?.sensitive : opts.sensitive;
    if (sensitive) item.sensitive = true;
    const projectId =
      opts.projectId === undefined ? previous?.projectId : (opts.projectId ?? "").trim() || undefined;
    if (projectId) item.projectId = projectId;
    if (idx >= 0) items[idx] = item;
    else items.push(item);

    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(items, null, 2) + "\n", "utf8");
    return item;
  }

  async delete(key: string): Promise<boolean> {
    const items = await this.list();
    const next = items.filter((i) => i.key !== key);
    if (next.length === items.length) return false;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(next, null, 2) + "\n", "utf8");
    return true;
  }

  /** Change only the FR-L05 flags of an existing memory. */
  async setFlags(key: string, flags: { sensitive?: boolean; projectId?: string | null }): Promise<MemoryItem | null> {
    const items = await this.list();
    const idx = items.findIndex((i) => i.key === key);
    if (idx < 0) return null;
    const item = { ...items[idx]! };
    if (flags.sensitive !== undefined) {
      if (flags.sensitive) item.sensitive = true;
      else delete item.sensitive;
    }
    if (flags.projectId !== undefined) {
      const cleaned = (flags.projectId ?? "").trim();
      if (cleaned) item.projectId = cleaned;
      else delete item.projectId;
    }
    item.updatedAt = Date.now();
    items[idx] = item;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(items, null, 2) + "\n", "utf8");
    return item;
  }

  async search(query: string): Promise<MemoryItem[]> {
    const q = query.trim().toLowerCase();
    const items = await this.list();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.key.toLowerCase().includes(q) ||
        i.value.toLowerCase().includes(q) ||
        i.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }
}

/** Built-in agent tools allowing the harness to read/write persistent workspace memory. */
export interface MemoryToolScope {
  /** What this conversation may see; called per invocation, never cached. */
  scope?: () => Promise<{ sendMemories: boolean; projectId?: string }>;
}

export function createMemoryTools(store: MemoryStore, opts: MemoryToolScope = {}): ToolDefinition[] {
  const saveTool: ToolDefinition<{ key: string; value: string; tags?: string[] }> = {
    name: "memory_save",
    description: "Persist an important project fact, decision, or user preference to workspace memory.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Short unique key (e.g. 'preferred_test_runner')." },
        value: { type: "string", description: "Fact or preference to remember." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags." },
      },
      required: ["key", "value"],
    },
    async execute(args) {
      // A memory saved inside a project-scoped conversation belongs to that project,
      // which is what makes the scope apply to future requests without moving
      // anything that is already stored.
      const scope = opts.scope ? await opts.scope() : { sendMemories: true, projectId: undefined };
      const saved = await store.save(args.key, args.value, args.tags ?? [], {
        projectId: scope.projectId ? scope.projectId : undefined,
      });
      return { content: `Saved memory "${saved.key}"` };
    },
  };

  const recallTool: ToolDefinition<{ query?: string }> = {
    name: "memory_recall",
    description: "Search or list saved workspace memories.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search substring (omit to list all)." },
      },
    },
    async execute(args) {
      const items = await store.search(args.query ?? "");
      // FR-L05: a recall is a request to the model, so it obeys the same scope the
      // prompt does — sensitive entries and other projects never come back here.
      const scope = opts.scope ? await opts.scope() : { sendMemories: true };
      const visible = filterMemoriesForRequest(items, scope);
      if (!visible.sendMemories) {
        return { content: "Memories are switched off for this conversation, so nothing can be recalled." };
      }
      if (visible.included.length === 0) return { content: "No matching memories found." };
      return {
        content: visible.included
          .map((m) => `- [${m.key}] ${m.value}${m.tags.length ? ` (${m.tags.join(", ")})` : ""}`)
          .join("\n"),
      };
    },
  };

  return [saveTool as ToolDefinition, recallTool as ToolDefinition];
}

/**
 * Builds an enriched system prompt incorporating workspace rules, available skills,
 * and recent persistent memories.
 */
export interface EnrichedPromptOptions {
  /** When non-empty, hard-filters the skill index strictly to these skill names/slugs for this turn. */
  allowedSkills?: string[];
  /** When true, omits persistent workspace memory from the system prompt for a clean-room turn. */
  skipMemory?: boolean;
  /** FR-L05: what this conversation may see (per-conversation switch + project scope). */
  memoryScope?: { sendMemories: boolean; projectId?: string };
  /** FR-L03: the live budget, so the prompt obeys it instead of the reader guessing. */
  memoryBudget?: BudgetReport;
  /** Whether to scan global skill directories (~/.harness/skills, ~/.agents/skills, ~/.claude/skills). */
  includeGlobalSkills?: boolean;
  /** Whether to include LightCode4's compiled built-in skills (defaults to includeGlobalSkills ?? true). */
  includeBuiltinSkills?: boolean;
  /** Skill preload depth: 1 = Level-1 index (default for isolated calls), 2 = Level-2 workflows, 3 = full Level-3 workflows + references/. */
  skillLoadDepth?: 1 | 2 | 3;
  /** Skill preload scope: workspace (low), core (high/extra), or all (medium/max). */
  skillPreloadScope?: "workspace" | "core" | "all";
}

export async function buildEnrichedSystemPrompt(
  basePrompt: string,
  workspaceDir: string,
  options?: EnrichedPromptOptions,
): Promise<{
  systemPrompt: string;
  rules: RuleEntry[];
  skills: SkillEntry[];
  memories: MemoryItem[];
}> {
  const memStore = new MemoryStore(workspaceDir);
  const preloadScope = options?.skillPreloadScope ?? "all";
  const includeGlobal = preloadScope === "workspace" ? false : (options?.includeGlobalSkills ?? true);
  const includeBuiltins = preloadScope === "workspace" ? false : (options?.includeBuiltinSkills ?? includeGlobal);
  const depth: 1 | 2 | 3 = options?.skillLoadDepth === 3 ? 3 : options?.skillLoadDepth === 2 ? 2 : 1;
  const [rules, skillIndex, memories, hydratedSummary] = await Promise.all([
    loadWorkspaceRules(workspaceDir),
    discoverSkillIndex(workspaceDir, { includeGlobal, includeBuiltins }),
    options?.skipMemory
      ? Promise.resolve([] as MemoryItem[])
      : memStore.list().then((items) =>
          options?.memoryScope ? filterMemoriesForRequest(items, options.memoryScope).included : items,
        ),
    loadHydratedContextSummary(workspaceDir),
  ]);
  const allowedSkills =
    Array.isArray(options?.allowedSkills) && options.allowedSkills.length > 0
      ? options.allowedSkills.map((s) => s.trim()).filter(Boolean)
      : undefined;
  const scopedIndexSkills = allowedSkills
    ? skillIndex.skills.filter((s) => isSkillAllowedByScope(s, allowedSkills))
    : skillIndex.skills;

  const skills: SkillEntry[] = scopedIndexSkills.map((s) => ({
    name: s.name,
    description: s.description,
    path: s.skillPath,
    body: "",
  }));

  const sections = [basePrompt];

  sections.push("\n" + WORKING_METHOD_PROMPT);

  if (hydratedSummary) {
    sections.push("\n" + hydratedSummary);
  }

  if (rules.length > 0) {
    sections.push(
      "\n## Workspace Rules\n" +
        rules.map((r) => `### ${r.name}\n${r.content}`).join("\n\n"),
    );
  }

  if (scopedIndexSkills.length > 0) {
    sections.push("\n" + buildSkillSystemPromptBlock());
    if (depth >= 2) {
      const fullSection = await buildFullLevelSkillsPromptSection(workspaceDir, scopedIndexSkills, depth as 2 | 3, {
        includeGlobal,
        includeBuiltins,
        preloadScope,
      });
      sections.push("\n" + fullSection);
    } else {
      sections.push("\n" + buildProgressiveSkillPromptSection(scopedIndexSkills));
    }
  } else {
    sections.push("\n" + buildSkillSystemPromptBlock());
  }

  if (memories.length > 0) {
    // FR-L03: the budget is arithmetic. When a budget report is supplied the
    // memories are capped per entry, dropped when they do not fit the count or
    // token ceiling, and any cut is declared in the prompt rather than hidden.
    const plan = options?.memoryBudget
      ? planMemoryBudget(memories.map((m) => ({ key: m.key, value: m.value })), options.memoryBudget)
      : null;
    const rows = plan
      ? plan.taken.map((t) => `- ${t.key}: ${t.text}`)
      : memories.slice(-20).map((m) => `- ${m.key}: ${m.value}`);
    sections.push("\n## Persistent Workspace Memory\n" + rows.join("\n"));
    if (plan?.cutLine) sections.push("\n" + plan.cutLine);
    if (plan && plan.dropped.length > 0) {
      sections.push(
        `\n${plan.dropped.length} ${plan.dropped.length === 1 ? "memory did" : "memories did"} not fit this request's budget ("${plan.report.line}") and ${plan.dropped.length === 1 ? "was" : "were"} left out.`,
      );
    }
  }

  return { systemPrompt: sections.join("\n"), rules, skills, memories };
}
