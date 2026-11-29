import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadHarnessConfig } from "./config.ts";
import type { McpServerConfig } from "./mcp.ts";

export interface GallerySkillItem {
  id: string;
  name: string;
  category: "engineering" | "analysis" | "design" | "productivity";
  description: string;
  instructions: string;
}

export interface GalleryConnectorItem {
  id: string;
  name: string;
  category: "code" | "data" | "comms" | "web" | "productivity";
  description: string;
  requiresEnv?: string[];
  config: McpServerConfig;
}

export const GALLERY_SKILLS: GallerySkillItem[] = [
  {
    id: "code-reviewer",
    name: "Code Reviewer",
    category: "engineering",
    description: "Line-by-line PR & diff review catching bugs, race conditions, and security issues.",
    instructions:
      "Review every changed file carefully. Prioritize correctness, security, edge cases, and concurrency bugs. Cite exact file paths and line numbers with actionable fixes.",
  },
  {
    id: "test-writer",
    name: "Test Writer",
    category: "engineering",
    description: "Writes focused unit and integration tests covering happy paths and regressions.",
    instructions:
      "Inspect existing test conventions first. Write deterministic, fast unit tests that cover edge cases and error branches, then run the suite to verify all tests pass.",
  },
  {
    id: "security-auditor",
    name: "Security Auditor",
    category: "engineering",
    description: "Audits auth, SQL/command injection, XSS, path traversal, and secret hygiene.",
    instructions:
      "Scan inputs, auth checks, file paths, shell invocations, and dependency configs for vulnerabilities. Report severity, exploit path, and concrete remediation.",
  },
  {
    id: "refactor-planner",
    name: "Refactor Planner",
    category: "engineering",
    description: "Breaks large refactors into safe, incremental steps with checkpoints.",
    instructions:
      "Always propose a phased checklist via `task_write` before modifying code. Keep each step small, compilable, and verifiable with tests.",
  },
  {
    id: "perf-profiler",
    name: "Performance Profiler",
    category: "engineering",
    description: "Finds hot loops, N+1 queries, memory leaks, and unnecessary re-renders.",
    instructions:
      "Measure before optimizing. Identify algorithmic bottlenecks, I/O waterfalls, and excessive allocations, then verify speedups with benchmarks.",
  },
  {
    id: "api-docs",
    name: "API Docs Generator",
    category: "engineering",
    description: "Generates crisp Markdown/OpenAPI reference docs from real route & type definitions.",
    instructions:
      "Read the actual route handlers and TypeScript/Python types. Document endpoints, parameters, response schemas, and runnable curl examples.",
  },
  {
    id: "pr-release-notes",
    name: "PR & Release Notes",
    category: "productivity",
    description: "Turns git history and diffs into clean changelogs and PR summaries.",
    instructions:
      "Inspect `git log` and `git diff`. Group changes into Features, Fixes, Breaking Changes, and Verification steps.",
  },
  {
    id: "sql-database",
    name: "SQL & Data Modeling",
    category: "analysis",
    description: "Designs migrations, optimizes slow queries, and writes safe read-only analytics SQL.",
    instructions:
      "Inspect schema and indexes before proposing queries. Prefer parameterized queries, explicit column lists, and safe transactional migrations.",
  },
  {
    id: "analysis",
    name: "Data analysis",
    category: "analysis",
    description: "Analyzes CSV, Excel, JSON, and logs with summary stats and interactive ECharts visuals.",
    instructions:
      "Parse datasets carefully, compute descriptive statistics and anomalies, and visualize key trends using `create_chart` (ECharts) or Jupyter notebooks.",
  },
  {
    id: "research",
    name: "Research",
    category: "analysis",
    description: "Multi-source web & document research with citations, tables, and structured synthesis.",
    instructions:
      "Run targeted `web_search` and `fetch_url`/`read_pdf` calls, cross-check claims across primary sources, and present findings with clear citations and executive takeaways.",
  },
  {
    id: "frontend",
    name: "Frontend design",
    category: "design",
    description: "Builds polished, responsive, accessible web UIs and interactive artifacts.",
    instructions:
      "Prioritize crisp typography, clear visual hierarchy, keyboard accessibility, dark/light contrast, and zero layout shift. Verify visually in the Browser/Artifacts panel.",
  },
  {
    id: "brand",
    name: "Brand guidelines",
    category: "design",
    description: "Keeps tone, messaging, design tokens, and product copy consistent across assets.",
    instructions:
      "Match the project's brand voice, color palette, and terminology. Write clear, scannable copy free of filler or jargon.",
  },
  {
    id: "file-organizer",
    name: "File organizer",
    category: "productivity",
    description: "Audits messy folders, proposes clean naming/structure plans, and tidies safely.",
    instructions:
      "Inspect folder contents first, propose a move/rename plan before changing files, preserve backups/checkpoints, and avoid touching hidden/system files.",
  },
  {
    id: "internal-comms",
    name: "Internal comms",
    category: "productivity",
    description: "Drafts crisp status updates, RFCs, incident postmortems, and executive briefs.",
    instructions:
      "Lead with the TL;DR, highlight risks/blockers and owners clearly, and keep updates concise and action-oriented.",
  },
  {
    id: "skill-creator",
    name: "Skill Creator",
    category: "engineering",
    description: "Builds, validates, and tests new workspace skills under .harness/skills/<name>/SKILL.md.",
    instructions:
      "When creating a skill, inspect existing `.harness/skills/*/SKILL.md` files, write a focused YAML frontmatter (`name`, `description`) and clear actionable steps, then verify the skill loads cleanly.",
  },
  {
    id: "plugin-authoring",
    name: "Plugin Authoring",
    category: "engineering",
    description: "Creates reusable plugins bundling skills, custom sub-agents, hooks, and MCP connectors.",
    instructions:
      "Structure plugins cleanly with manifest metadata, documented hooks/skills/connectors, least-privilege permissions, and unit self-checks.",
  },
  {
    id: "dataviz",
    name: "Data Visualization",
    category: "analysis",
    description: "Builds publication-grade interactive charts and dashboards using ECharts and SVG.",
    instructions:
      "Choose chart types that match the data semantics, label units/axes clearly, avoid clutter, and publish interactive charts via `create_chart` or HTML artifacts.",
  },
  {
    id: "deep-research",
    name: "Deep Research",
    category: "analysis",
    description: "Runs multi-angle parallel searches via `deep_research` and synthesizes cited reports.",
    instructions:
      "Decompose complex research questions into 3-5 orthogonal sub-queries, call `deep_research`, verify primary sources, and present structured findings with numbered citations.",
  },
  {
    id: "office-docs",
    name: "Office & PDF Docs",
    category: "productivity",
    description: "Reads and transforms Word (.docx), Excel (.xlsx), PowerPoint (.pptx), and PDF files.",
    instructions:
      "Use `read_file`, `read_document`, and `read_pdf` to extract structured text, tables, and slides, and export clean reports or CSV/Markdown artifacts.",
  },
];

export const GALLERY_CONNECTORS: GalleryConnectorItem[] = [
  {
    id: "github",
    name: "GitHub",
    category: "code",
    description: "Issues, PRs, code search, and repository actions via MCP.",
    requiresEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
    config: { name: "github", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
  },
  {
    id: "filesystem",
    name: "Filesystem",
    category: "code",
    description: "Structured local filesystem access for additional directories.",
    config: { name: "filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
  },
  {
    id: "playwright",
    name: "Playwright MCP",
    category: "web",
    description: "Extended browser automation & accessibility tree tools.",
    config: { name: "playwright", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    category: "data",
    description: "Read-only schema inspection and SQL queries against Postgres.",
    requiresEnv: ["POSTGRES_URL"],
    config: { name: "postgres", command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"] },
  },
  {
    id: "sqlite",
    name: "SQLite",
    category: "data",
    description: "Inspect and query local SQLite databases.",
    config: { name: "sqlite", command: "npx", args: ["-y", "@modelcontextprotocol/server-sqlite", "--db-path", "./app.db"] },
  },
  {
    id: "slack",
    name: "Slack",
    category: "comms",
    description: "Read channels, search messages, and post updates to Slack.",
    requiresEnv: ["SLACK_BOT_TOKEN", "SLACK_TEAM_ID"],
    config: { name: "slack", command: "npx", args: ["-y", "@modelcontextprotocol/server-slack"] },
  },
  {
    id: "brave-search",
    name: "Brave Search",
    category: "web",
    description: "Web & local search powered by the Brave Search API.",
    requiresEnv: ["BRAVE_API_KEY"],
    config: { name: "brave-search", command: "npx", args: ["-y", "@modelcontextprotocol/server-brave-search"] },
  },
  {
    id: "fetch",
    name: "Web Fetch MCP",
    category: "web",
    description: "Fetches web pages and converts HTML to clean Markdown.",
    config: { name: "fetch", command: "npx", args: ["-y", "@modelcontextprotocol/server-fetch"] },
  },
  {
    id: "memory",
    name: "Knowledge Graph Memory",
    category: "productivity",
    description: "Persistent entity & relation knowledge graph across sessions.",
    config: { name: "memory", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
  },
  {
    id: "linear",
    name: "Linear",
    category: "productivity",
    description: "Track issues, cycles, and project roadmaps in Linear.",
    requiresEnv: ["LINEAR_API_KEY"],
    config: { name: "linear", command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"] },
  },
  {
    id: "notion",
    name: "Notion",
    category: "productivity",
    description: "Search and edit Notion docs and databases.",
    requiresEnv: ["NOTION_API_KEY"],
    config: { name: "notion", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"] },
  },
  {
    id: "gdrive",
    name: "Google Drive",
    category: "productivity",
    description: "Search and read files in Google Drive.",
    requiresEnv: ["GDRIVE_CREDENTIALS_PATH"],
    config: { name: "gdrive", command: "npx", args: ["-y", "@modelcontextprotocol/server-gdrive"] },
  },
];

export async function installGallerySkill(
  workspaceDir: string,
  skillId: string,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const item = GALLERY_SKILLS.find((s) => s.id === skillId);
  if (!item) return { ok: false, error: `Unknown gallery skill: ${skillId}` };
  const dir = path.join(path.resolve(workspaceDir), ".harness", "skills", item.id);
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  const md = [
    "---",
    `name: ${item.id}`,
    `description: ${item.description}`,
    "---",
    "",
    `# ${item.name}`,
    "",
    item.instructions,
    "",
  ].join("\n");
  await writeFile(filePath, md, "utf8");
  return { ok: true, path: path.relative(workspaceDir, filePath) };
}

export async function installGalleryConnector(
  workspaceDir: string,
  connectorId: string,
): Promise<{ ok: boolean; servers?: McpServerConfig[]; error?: string }> {
  const item = GALLERY_CONNECTORS.find((c) => c.id === connectorId);
  if (!item) return { ok: false, error: `Unknown gallery connector: ${connectorId}` };
  const { config } = await loadHarnessConfig(workspaceDir);
  const existing = (config.mcpServers ?? []).filter((s) => s.name !== item.config.name);
  existing.push(item.config);
  await writeFile(
    path.join(path.resolve(workspaceDir), "harness.config.json"),
    JSON.stringify({ ...config, mcpServers: existing }, null, 2) + "\n",
    "utf8",
  );
  return { ok: true, servers: existing };
}
