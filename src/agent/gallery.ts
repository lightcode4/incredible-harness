import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadHarnessConfig } from "./config.ts";
import type { McpServerConfig } from "./mcp.ts";

export type SkillMarketplaceCategory =
  | "work-teams"
  | "new-media"
  | "internet"
  | "ecom-marketing"
  | "travel-lifestyle"
  | "coding"
  | "academia"
  | "finance"
  | "healthcare";

export interface SkillCategoryMeta {
  id: SkillMarketplaceCategory | "recommended";
  label: string;
  group: "primary" | "more";
}

export const SKILL_MARKETPLACE_CATEGORIES: SkillCategoryMeta[] = [
  { id: "recommended", label: "Recommended", group: "primary" },
  { id: "work-teams", label: "Work & Teams", group: "primary" },
  { id: "new-media", label: "New Media", group: "primary" },
  { id: "internet", label: "Internet", group: "primary" },
  { id: "ecom-marketing", label: "Ecom & Marketing", group: "primary" },
  { id: "travel-lifestyle", label: "Travel & Lifestyle", group: "primary" },
  { id: "coding", label: "Coding", group: "primary" },
  { id: "academia", label: "Academia", group: "more" },
  { id: "finance", label: "Finance", group: "more" },
  { id: "healthcare", label: "Healthcare", group: "more" },
];

export interface GallerySkillItem {
  id: string;
  name: string;
  category: SkillMarketplaceCategory;
  recommended?: boolean;
  featured?: boolean;
  tags?: string[];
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
  /* ── Coding ──────────────────────────────────────────────────────── */
  {
    id: "code-reviewer",
    name: "Code Reviewer",
    category: "coding",
    recommended: true,
    tags: ["PR", "Diff", "Quality"],
    description: "Line-by-line PR & diff review catching bugs, race conditions, and security issues.",
    instructions:
      "Review every changed file carefully. Prioritize correctness, security, edge cases, and concurrency bugs. Cite exact file paths and line numbers with actionable fixes.",
  },
  {
    id: "test-writer",
    name: "Test Writer",
    category: "coding",
    recommended: true,
    tags: ["Unit", "E2E"],
    description: "Writes focused unit and integration tests covering happy paths and regressions.",
    instructions:
      "Inspect existing test conventions first. Write deterministic, fast unit tests that cover edge cases and error branches, then run the suite to verify all tests pass.",
  },
  {
    id: "security-auditor",
    name: "Security Auditor",
    category: "coding",
    recommended: true,
    tags: ["OWASP", "Secrets"],
    description: "Audits auth, SQL/command injection, XSS, path traversal, and secret hygiene.",
    instructions:
      "Scan inputs, auth checks, file paths, shell invocations, and dependency configs for vulnerabilities. Report severity, exploit path, and concrete remediation.",
  },
  {
    id: "trailofbits-code-audit",
    name: "Defensive Code Audit (Trail of Bits Style)",
    category: "coding",
    tags: ["SAST", "Audit", "Crypto"],
    description: "Structured defensive source-code audit methodology inspired by trailofbits/skills: invariants, trust boundaries & patches.",
    instructions:
      "Map trust boundaries and entry points first, verify authorization invariants, check cryptography/serialization/input-validation pitfalls, and deliver severity-ranked findings with concrete defensive patches.",
  },
  {
    id: "llm-guardrails-defense",
    name: "LLM Guardrails & AI Safety Defense",
    category: "coding",
    tags: ["LLM Guard", "PurpleLlama", "Promptfoo"],
    description: "Hardens LLM apps with input/output sanitization, PII/secret redaction, and regression evals (LLM Guard / PurpleLlama / Promptfoo).",
    instructions:
      "Review LLM system prompts, tool permissions, and output sinks; enforce least-privilege tool schemas, PII/secret redaction, strict structured output validation, and automated defensive regression evals.",
  },
  {
    id: "frontend",
    name: "Frontend Design",
    category: "coding",
    recommended: true,
    tags: ["UI", "CSS", "A11y"],
    description: "Builds polished, responsive, accessible web UIs and interactive artifacts.",
    instructions:
      "Prioritize crisp typography, clear visual hierarchy, keyboard accessibility, dark/light contrast, and zero layout shift. Verify visually in the Browser/Artifacts panel.",
  },
  {
    id: "refactor-planner",
    name: "Refactor Planner",
    category: "coding",
    tags: ["Architecture", "Plan"],
    description: "Breaks large refactors into safe, incremental steps with checkpoints.",
    instructions:
      "Always propose a phased checklist via `task_write` before modifying code. Keep each step small, compilable, and verifiable with tests.",
  },
  {
    id: "perf-profiler",
    name: "Performance Profiler",
    category: "coding",
    tags: ["Speed", "Memory"],
    description: "Finds hot loops, N+1 queries, memory leaks, and unnecessary re-renders.",
    instructions:
      "Measure before optimizing. Identify algorithmic bottlenecks, I/O waterfalls, and excessive allocations, then verify speedups with benchmarks.",
  },
  {
    id: "api-docs",
    name: "API Docs Generator",
    category: "coding",
    tags: ["OpenAPI", "Docs"],
    description: "Generates crisp Markdown/OpenAPI reference docs from real route & type definitions.",
    instructions:
      "Read the actual route handlers and TypeScript/Python types. Document endpoints, parameters, response schemas, and runnable curl examples.",
  },
  {
    id: "sql-database",
    name: "SQL & Data Modeling",
    category: "coding",
    tags: ["SQL", "Migrations"],
    description: "Designs migrations, optimizes slow queries, and writes safe read-only analytics SQL.",
    instructions:
      "Inspect schema and indexes before proposing queries. Prefer parameterized queries, explicit column lists, and safe transactional migrations.",
  },
  {
    id: "skill-creator",
    name: "Skill Creator",
    category: "coding",
    recommended: true,
    tags: ["Meta", "SKILL.md"],
    description: "Builds, validates, and tests new workspace skills under .harness/skills/<name>/SKILL.md.",
    instructions:
      "When creating a skill, inspect existing `.harness/skills/*/SKILL.md` files, write a focused YAML frontmatter (`name`, `description`) and clear actionable steps, then verify the skill loads cleanly.",
  },
  {
    id: "plugin-authoring",
    name: "Plugin Authoring",
    category: "coding",
    tags: ["Plugins", "MCP"],
    description: "Creates reusable plugins bundling skills, custom sub-agents, hooks, and MCP connectors.",
    instructions:
      "Structure plugins cleanly with manifest metadata, documented hooks/skills/connectors, least-privilege permissions, and unit self-checks.",
  },
  {
    id: "rea-reverse-engineer",
    name: "REA — Reverse Engineer Anything",
    category: "coding",
    recommended: true,
    tags: ["REA", "Electron", "HAR", "Binary"],
    description: "Evidence-backed analysis of Electron/JS apps, .asar bundles, .har captures & binaries (morluto/rea).",
    instructions:
      "Use `rea_analyze` (backed by `rea-agents` CLI/MCP) on authorized targets to inspect JavaScript/Electron bundles, `.har` network captures, or local binaries. Always ground claims in concrete extracted evidence (symbols, module boundaries, request logs) rather than guessing.",
  },
  {
    id: "graphify-knowledge-graph",
    name: "Graphify Knowledge Graph",
    category: "coding",
    recommended: true,
    tags: ["Graphify", "AST", "Architecture", "MCP"],
    description: "Build & query codebase AST knowledge graphs — god nodes, shortest paths & architecture explanations (Graphify-Labs/graphify).",
    instructions:
      "For architectural navigation on medium-to-large repos, call `graphify_graph` (`action: 'build'` if `graphify-out/graph.json` is absent, then `stats`, `god_nodes`, `query`, `explain`, or `path`) to orient quickly before reading raw files.",
  },
  {
    id: "superpowers-brainstorming",
    name: "Superpowers: Brainstorming",
    category: "coding",
    recommended: true,
    tags: ["Superpowers", "Spec"],
    description: "Explore requirements, clarify edge cases, and align on a concise spec before writing code (obra/superpowers).",
    instructions:
      "Before editing code on a non-trivial task, inspect relevant files, surface 2-3 design approaches with trade-offs, ask only essential clarifying questions, and write down a crisp spec.",
  },
  {
    id: "superpowers-writing-plans",
    name: "Superpowers: Writing Plans",
    category: "coding",
    tags: ["Superpowers", "YAGNI", "DRY"],
    description: "Break specs into atomic, verifiable implementation tasks following YAGNI & DRY (obra/superpowers).",
    instructions:
      "Convert approved specs into small, self-contained tasks via `task_write`. Each task must name exact files to modify, exact verification commands, and avoid speculative abstractions.",
  },
  {
    id: "superpowers-tdd",
    name: "Superpowers: Red/Green TDD",
    category: "coding",
    recommended: true,
    tags: ["Superpowers", "TDD"],
    description: "Strict Red -> Green -> Refactor test-driven development before writing production code (obra/superpowers).",
    instructions:
      "Always write a failing test first and run it via `run_shell` to confirm it fails for the expected reason. Write the minimal code to make it pass, then refactor while keeping tests green.",
  },
  {
    id: "superpowers-systematic-debugging",
    name: "Superpowers: Systematic Debugging",
    category: "coding",
    tags: ["Superpowers", "Root Cause"],
    description: "4-phase root-cause debugging: reproduce, isolate hypothesis, verify fix, add regression test (obra/superpowers).",
    instructions:
      "Never apply blind guesses. Reproduce the failure deterministically, inspect logs/state to prove the root cause, write a minimal regression test, fix the root cause, and re-run the test suite.",
  },
  {
    id: "superpowers-subagent-dev",
    name: "Superpowers: Subagent-Driven Dev",
    category: "coding",
    tags: ["Superpowers", "Subagents"],
    description: "Dispatch focused Explore/Plan/Worktree subagents on independent tasks with review gates (obra/superpowers).",
    instructions:
      "Split independent subtasks across `spawn_subagent` (using `explore` for read-only discovery and `worktree: true` for parallel edits). Review every subagent diff with `code_review` before integrating.",
  },
  {
    id: "superpowers-verification",
    name: "Superpowers: Verification Before Done",
    category: "coding",
    tags: ["Superpowers", "Verify"],
    description: "Require fresh test/build command evidence before claiming any fix or feature is complete (obra/superpowers).",
    instructions:
      "Never claim tests pass or a bug is fixed without running the exact verification command in the current state and inspecting its exit code and output.",
  },

  /* ── Work & Teams ────────────────────────────────────────────────── */
  {
    id: "internal-comms",
    name: "Internal Comms & RFCs",
    category: "work-teams",
    recommended: true,
    tags: ["RFC", "Postmortem"],
    description: "Drafts crisp status updates, RFCs, incident postmortems, and executive briefs.",
    instructions:
      "Lead with the TL;DR, highlight risks/blockers and owners clearly, and keep updates concise and action-oriented.",
  },
  {
    id: "pr-release-notes",
    name: "PR & Release Notes",
    category: "work-teams",
    tags: ["Changelog", "Git"],
    description: "Turns git history and diffs into clean changelogs and stakeholder release notes.",
    instructions:
      "Inspect `git log` and `git diff`. Group changes into Features, Fixes, Breaking Changes, and Verification steps.",
  },
  {
    id: "office-docs",
    name: "Office & PDF Docs",
    category: "work-teams",
    recommended: true,
    tags: ["DOCX", "XLSX", "PDF"],
    description: "Reads and transforms Word (.docx), Excel (.xlsx), PowerPoint (.pptx), and PDF files.",
    instructions:
      "Use `read_file`, `read_document`, and `read_pdf` to extract structured text, tables, and slides, and export clean reports or CSV/Markdown artifacts.",
  },
  {
    id: "file-organizer",
    name: "File Organizer",
    category: "work-teams",
    tags: ["Cleanup", "Folders"],
    description: "Audits messy folders, proposes clean naming/structure plans, and tidies safely.",
    instructions:
      "Inspect folder contents first, propose a move/rename plan before changing files, preserve backups/checkpoints, and avoid touching hidden/system files.",
  },
  {
    id: "meeting-action-tracker",
    name: "Meeting Notes & Actions",
    category: "work-teams",
    tags: ["Meetings", "Tasks"],
    description: "Extracts decisions, owners, deadlines, and follow-up checklists from raw transcripts.",
    instructions:
      "Summarize decisions first, list every action item with owner and target date, flag unresolved open questions, and populate `task_write` if requested.",
  },

  /* ── New Media ───────────────────────────────────────────────────── */
  {
    id: "brand",
    name: "Brand Guidelines",
    category: "new-media",
    tags: ["Voice", "Design"],
    description: "Keeps tone, messaging, design tokens, and product copy consistent across assets.",
    instructions:
      "Match the project's brand voice, color palette, and terminology. Write clear, scannable copy free of filler or jargon.",
  },
  {
    id: "video-storyboard",
    name: "Video Script & Storyboard",
    category: "new-media",
    recommended: true,
    tags: ["Video", "Script"],
    description: "Writes tight short-form & YouTube scripts with visual beats, hooks, and pacing cues.",
    instructions:
      "Open with a 3-second visual hook, break scenes into timecoded Audio/Visual columns, keep spoken sentences punchy, and include B-roll and caption cues.",
  },
  {
    id: "remotion-video",
    name: "Remotion Programmatic Video",
    category: "new-media",
    recommended: true,
    tags: ["Remotion", "React", "MP4"],
    description: "Build & render frame-accurate React/TypeScript videos (remotion-dev/remotion).",
    instructions:
      "Use `remotion_studio` (`action: 'scaffold'`) to create a clean Remotion composition using `useCurrentFrame`, `useVideoConfig`, `spring`, and `interpolate`. Avoid CSS transitions (drive every animation deterministically from `frame`), then render via `remotion_studio` (`action: 'render'`).",
  },
  {
    id: "claude-video-watch",
    name: "Claude Video (/watch Analyzer)",
    category: "new-media",
    recommended: true,
    tags: ["Video", "FFmpeg", "Vision"],
    description: "Watch local videos or YouTube/Loom URLs via timestamped keyframes & transcripts (bradautomates/claude-video).",
    instructions:
      "Call `watch_video` on a local `.mp4`/`.mov`/`.webm` file or video URL to extract timestamped keyframes via `ffmpeg` and any companion `.vtt`/`.srt` transcript. Inspect additional extracted frames with `read_file` when debugging UI walkthroughs or recordings.",
  },
  {
    id: "podcast-producer",
    name: "Podcast Show Notes",
    category: "new-media",
    tags: ["Audio", "Chapters"],
    description: "Turns audio transcripts into chapter timestamps, pull-quotes, and social clips.",
    instructions:
      "Extract logical chapter markers with timestamps, 3-5 quotable moments, concise episode takeaways, and platform-specific promo posts.",
  },
  {
    id: "dataviz",
    name: "Data Visualization",
    category: "new-media",
    recommended: true,
    tags: ["Charts", "ECharts"],
    description: "Builds publication-grade interactive charts and dashboards using ECharts and SVG.",
    instructions:
      "Choose chart types that match the data semantics, label units/axes clearly, avoid clutter, and publish interactive charts via `create_chart` or HTML artifacts.",
  },

  /* ── Internet ────────────────────────────────────────────────────── */
  {
    id: "deep-research",
    name: "Deep Research",
    category: "internet",
    recommended: true,
    tags: ["Citations", "Multi-Source"],
    description: "Runs multi-angle parallel searches via `deep_research` and synthesizes cited reports.",
    instructions:
      "Decompose complex research questions into 3-5 orthogonal sub-queries, call `deep_research`, verify primary sources, and present structured findings with numbered citations.",
  },
  {
    id: "agent-reach",
    name: "Agent Reach (Multi-Platform)",
    category: "internet",
    recommended: true,
    tags: ["X", "Reddit", "YouTube", "RSS"],
    description: "Zero-API-fee web & social reading/search via agent-reach CLI with automatic fallback (Panniantong/agent-reach).",
    instructions:
      "Use `agent_reach` (`action: 'doctor' | 'read' | 'search'`) to inspect channel health, read YouTube/Reddit/X/GitHub/web URLs, or run open searches across platforms without API fees.",
  },
  {
    id: "research",
    name: "Web Research & Fact-Check",
    category: "internet",
    tags: ["Search", "Verify"],
    description: "Multi-source web & document research with citations, tables, and structured synthesis.",
    instructions:
      "Run targeted `web_search` and `fetch_url`/`read_pdf` calls, cross-check claims across primary sources, and present findings with clear citations and executive takeaways.",
  },
  {
    id: "competitive-intel",
    name: "Competitive Landscape",
    category: "internet",
    tags: ["Market", "Matrix"],
    description: "Compares products, pricing tiers, features, and positioning in structured matrices.",
    instructions:
      "Gather current public pricing and feature pages via `web_search`/`fetch_url`, cite dates and sources, and present a clear comparison table highlighting gaps and differentiators.",
  },
  {
    id: "web-digest",
    name: "Web Page & Feed Digest",
    category: "internet",
    tags: ["Summary", "Links"],
    description: "Distills long articles, docs, and release threads into structured executive briefs.",
    instructions:
      "Fetch the target URLs, strip boilerplate, extract key claims, metrics, and code examples, and link back to every source section.",
  },

  /* ── Ecom & Marketing ────────────────────────────────────────────── */
  {
    id: "landing-page-copy",
    name: "Conversion Landing Copy",
    category: "ecom-marketing",
    recommended: true,
    tags: ["Copy", "CRO"],
    description: "Crafts clear hero headlines, benefit stacks, objection-busting FAQs, and CTAs.",
    instructions:
      "Lead with specific outcomes instead of vague slogans, pair each claim with proof, write crisp scannable subheads, and provide 2-3 A/B headline variants.",
  },
  {
    id: "seo-content-brief",
    name: "SEO Audit & Content Brief",
    category: "ecom-marketing",
    tags: ["SEO", "Keywords"],
    description: "Builds search-intent outlines, schema markup, meta tags, and internal link plans.",
    instructions:
      "Analyze target search intent, structure H1/H2/H3 outlines around real user questions, draft tight title/meta descriptions, and include valid JSON-LD schema where helpful.",
  },
  {
    id: "product-listing-optimizer",
    name: "E-Commerce Listing Optimizer",
    category: "ecom-marketing",
    tags: ["Shopify", "Catalog"],
    description: "Turns raw product specs into high-converting storefront titles, bullets, and comparison tables.",
    instructions:
      "Highlight buyer benefits before technical specs, keep bullets scannable, surface sizing/compatibility clearly, and flag missing trust details.",
  },
  {
    id: "campaign-launch-kit",
    name: "Launch Campaign Kit",
    category: "ecom-marketing",
    tags: ["Email", "Launch"],
    description: "Creates coordinated launch email sequences, social threads, and announcement copy.",
    instructions:
      "Align messaging around one core launch narrative across email, changelog, and social channels with clear CTAs and rollout timing.",
  },

  /* ── Travel & Lifestyle ──────────────────────────────────────────── */
  {
    id: "trip-itinerary-planner",
    name: "Trip Itinerary & Map Planner",
    category: "travel-lifestyle",
    tags: ["Travel", "Maps"],
    description: "Builds day-by-day travel itineraries grouped by neighborhood with OpenStreetMap pins.",
    instructions:
      "Group sights geographically to minimize transit time, balance pace with meal/rest windows, verify opening hours, and use `map_places` to generate an interactive map artifact.",
  },
  {
    id: "meal-nutrition-planner",
    name: "Weekly Meal & Grocery Planner",
    category: "travel-lifestyle",
    tags: ["Cooking", "Grocery"],
    description: "Plans balanced weekly menus with consolidated aisle-by-aisle grocery lists.",
    instructions:
      "Respect dietary preferences and prep-time limits, reuse ingredients across meals to cut waste, and output a clean categorized shopping list.",
  },
  {
    id: "habit-routine-coach",
    name: "Focus & Routine Architect",
    category: "travel-lifestyle",
    tags: ["Habits", "Schedule"],
    description: "Designs realistic daily time-blocks, study sprints, and reminder check-ins.",
    instructions:
      "Keep schedules realistic with buffer blocks, pair each habit with a concrete cue, and offer to set check-in reminders via `set_reminder` when helpful.",
  },

  /* ── Academia (under More ▾) ─────────────────────────────────────── */
  {
    id: "literature-review",
    name: "Literature Review Assistant",
    category: "academia",
    recommended: true,
    tags: ["Papers", "Citations"],
    description: "Synthesizes academic papers, compares methodologies, and maps open research gaps.",
    instructions:
      "Read attached PDFs or search scholarly sources carefully, separate empirical findings from author speculation, compare baselines/datasets in a table, and never fabricate citations.",
  },
  {
    id: "latex-paper-editor",
    name: "LaTeX & Manuscript Editor",
    category: "academia",
    tags: ["LaTeX", "Proofread"],
    description: "Polishes academic prose, checks equations/notation consistency, and formats BibTeX.",
    instructions:
      "Verify symbol definitions stay consistent across sections, tighten passive/wordy phrasing without altering technical claims, and validate LaTeX environments and BibTeX keys.",
  },
  {
    id: "study-guide-builder",
    name: "Study Guide & Flashcards",
    category: "academia",
    tags: ["Learning", "Quiz"],
    description: "Transforms dense lectures and PDFs into concept maps, worked examples, and quizzes.",
    instructions:
      "Break topics into prerequisite concepts, include worked step-by-step derivations, and end with active-recall practice questions and answer explanations.",
  },

  /* ── Finance (under More ▾) ──────────────────────────────────────── */
  {
    id: "analysis",
    name: "Data & Financial Analysis",
    category: "finance",
    recommended: true,
    tags: ["CSV", "Models", "Charts"],
    description: "Analyzes CSV, Excel, JSON, and financial tables with summary stats and ECharts visuals.",
    instructions:
      "Parse datasets carefully, verify units and denominators, compute descriptive statistics and variance tables, and visualize key trends using `create_chart` (ECharts) or spreadsheets.",
  },
  {
    id: "unit-economics-modeler",
    name: "SaaS & Unit Economics Modeler",
    category: "finance",
    tags: ["CAC", "LTV", "Burn"],
    description: "Builds transparent CAC/LTV, runway, cohort retention, and sensitivity models.",
    instructions:
      "State every assumption explicitly, show formulas transparently, run bear/base/bull sensitivity scenarios, and note that models are analytical tools rather than licensed financial advice.",
  },
  {
    id: "earnings-filing-reader",
    name: "Earnings & Filing Analyst",
    category: "finance",
    tags: ["10-K", "KPIs"],
    description: "Extracts revenue drivers, margin bridges, guidance changes, and risk factors from filings.",
    instructions:
      "Read attached PDFs or filings directly, quote exact figures with fiscal periods, separate GAAP vs non-GAAP metrics, and highlight material changes quarter-over-quarter.",
  },

  /* ── Healthcare (under More ▾) ───────────────────────────────────── */
  {
    id: "clinical-lit-summarizer",
    name: "Biomedical Literature Brief",
    category: "healthcare",
    tags: ["PubMed", "Trials"],
    description: "Summarizes clinical trials with PICO breakdown, sample sizes, endpoints, and limitations.",
    instructions:
      "Structure summaries by Population, Intervention, Comparator, Outcomes (PICO), report sample size, confidence intervals, study limitations, and note that output is informational, not medical advice.",
  },
  {
    id: "patient-friendly-explainer",
    name: "Plain-Language Health Explainer",
    category: "healthcare",
    tags: ["Clarity", "Education"],
    description: "Translates complex lab reports and clinical terminology into clear, calm plain English.",
    instructions:
      "Explain medical terms clearly at an accessible reading level, list thoughtful questions to ask a licensed clinician, and avoid diagnosing or prescribing treatments.",
  },
  {
    id: "hipaa-privacy-reviewer",
    name: "Health Tech Privacy Checklist",
    category: "healthcare",
    tags: ["HIPAA", "PHI", "Compliance"],
    description: "Reviews health-app code and architecture for PHI logging, encryption, and access controls.",
    instructions:
      "Check for PHI leaks in logs, URLs, analytics, and error traces; verify encryption in transit/at rest, audit logging, and least-privilege RBAC.",
  },
  // ── Community & Official Skills, Workflows & Agent Packs ──
  {
    id: "gsd-get-shit-done",
    name: "GSD (Get Shit Done)",
    category: "coding",
    tags: ["Workflow", "Planning", "Execution"],
    featured: true,
    description: "Structured spec-driven engineering workflow from gsd-build/get-shit-done for shipping complete milestones.",
    instructions:
      "Follow the GSD (https://github.com/gsd-build/get-shit-done) spec-driven workflow: capture requirements, break into atomic executable milestones, verify each step before advancing, and track progress in clean markdown specs.",
  },
  {
    id: "bmad-method",
    name: "BMAD Method",
    category: "coding",
    tags: ["Agile", "Agents", "Architecture"],
    featured: true,
    description: "Breakthrough Method of Agile AI-Driven Development (bmad-code-org/BMAD-METHOD) with Analyst, PM, Architect & Dev roles.",
    instructions:
      "Apply the BMAD-METHOD (https://github.com/bmad-code-org/BMAD-METHOD): produce a concise PRD and Architecture spec first, slice stories with clear acceptance criteria, then implement and QA each story sequentially.",
  },
  {
    id: "anthropics-official-skills",
    name: "Anthropic Official Skills Pack",
    category: "coding",
    tags: ["Official", "Skills", "Best Practices"],
    featured: true,
    description: "Official skill patterns & document/code workflows from anthropics/skills and claude-code-setup.",
    instructions:
      "Apply official Anthropic Skills patterns (https://github.com/anthropics/skills & https://github.com/anthropics/claude-plugins-official/tree/main/plugins/claude-code-setup): concise SKILL.md triggers, verified tool pipelines, clean project hooks, and CLAUDE.md conventions.",
  },
  {
    id: "vercel-labs-skills",
    name: "Vercel Labs Agent Skills",
    category: "coding",
    tags: ["Next.js", "React", "Web Perf"],
    featured: true,
    description: "Frontend, React/Next.js performance, and web engineering skills from vercel-labs/skills.",
    instructions:
      "Follow vercel-labs/skills (https://github.com/vercel-labs/skills): optimize Core Web Vitals, eliminate client waterfalls, prefer Server Components where appropriate, and keep bundles lean and accessible.",
  },
  {
    id: "addyosmani-agent-skills",
    name: "Addy Osmani Web & Perf Skills",
    category: "coding",
    tags: ["Performance", "Architecture", "Web"],
    description: "Production web performance, architecture, and engineering discipline skills from addyosmani/agent-skills.",
    instructions:
      "Apply addyosmani/agent-skills (https://github.com/addyosmani/agent-skills): plan before coding, audit LCP/INP/CLS, enforce clean modular boundaries, and verify every change with real metrics and tests.",
  },
  {
    id: "wshobson-agents",
    name: "Wshobson Specialist Agents Pack",
    category: "coding",
    tags: ["Sub-agents", "Multi-Agent"],
    description: "Curated multi-role specialist agent prompts and playbooks from wshobson/agents.",
    instructions:
      "Use role-specialized sub-agent workflows inspired by wshobson/agents (https://github.com/wshobson/agents): separate research, architecture, implementation, security review, and verification into focused passes.",
  },
  {
    id: "planning-with-files",
    name: "Planning With Files",
    category: "work-teams",
    tags: ["Planning", "Markdown", "Memory"],
    description: "Persistent file-based task planning (task_plan.md, notes.md, deliverable.md) from OthmanAdi/planning-with-files.",
    instructions:
      "Use file-backed planning (https://github.com/OthmanAdi/planning-with-files): keep an explicit checklist plan, record key discoveries/decisions in notes, and update status as each step completes.",
  },
  {
    id: "alibaba-open-code-review",
    name: "Open Code Review (Alibaba)",
    category: "coding",
    tags: ["Code Review", "PR", "Quality"],
    description: "Structured severity-ranked pull request & code review methodology from alibaba/open-code-review.",
    instructions:
      "Perform thorough diff-focused code reviews (https://github.com/alibaba/open-code-review): check correctness, concurrency, edge cases, security boundaries, and maintainability; provide exact file:line fixes.",
  },
  {
    id: "microsoft-skills-pack",
    name: "Microsoft Skills & SkillOpt",
    category: "coding",
    tags: ["Microsoft", "Azure", "Optimization"],
    description: "Official engineering skills and skill optimization practices from microsoft/skills and microsoft/SkillOpt.",
    instructions:
      "Apply microsoft/skills & SkillOpt (https://github.com/microsoft/skills, https://github.com/microsoft/SkillOpt): keep skill instructions crisp, measurable, and validated against concrete test cases.",
  },
  {
    id: "dotnet-skills",
    name: ".NET & C# Official Skills",
    category: "coding",
    tags: [".NET", "C#", "ASP.NET"],
    description: "Official .NET, C#, and ASP.NET Core coding & migration skills from dotnet/skills.",
    instructions:
      "Follow dotnet/skills (https://github.com/dotnet/skills): idiomatic modern C#, async/await best practices, minimal APIs, dependency injection, and xUnit/NUnit verification.",
  },
  {
    id: "nvidia-skills",
    name: "NVIDIA AI & GPU Skills",
    category: "coding",
    tags: ["GPU", "CUDA", "Inference"],
    description: "GPU acceleration, inference optimization, and AI engineering skills from NVIDIA/skills.",
    instructions:
      "Apply NVIDIA/skills (https://github.com/NVIDIA/skills) guidance for GPU workloads, quantization, batching, profiling, and reproducible ML/inference pipelines.",
  },
  {
    id: "antfu-skills",
    name: "Anthony Fu (antfu) TS/Vue/Vite Skills",
    category: "coding",
    tags: ["TypeScript", "Vite", "Vue"],
    description: "Clean TypeScript, Vite, Vitest, UnoCSS, and open-source DX conventions from antfu/skills.",
    instructions:
      "Follow antfu/skills (https://github.com/antfu/skills): minimal dependencies, crisp ESM TypeScript, fast Vite/Vitest tooling, and ergonomic API design.",
  },
  {
    id: "golang-cc-skills",
    name: "Go (Golang) Engineering Skills",
    category: "coding",
    tags: ["Go", "Backend", "Concurrency"],
    description: "Idiomatic Go architecture, error wrapping, concurrency, and testing skills from samber/cc-skills-golang.",
    instructions:
      "Follow samber/cc-skills-golang (https://github.com/samber/cc-skills-golang): explicit error handling with %w, context propagation, table-driven tests, and race-detector verification (`go test -race`).",
  },
  {
    id: "playwright-skill",
    name: "Playwright E2E Testing Skill",
    category: "coding",
    tags: ["Playwright", "E2E", "QA"],
    description: "Reliable Playwright browser testing, locator strategies, and visual regression from lackeyjb/playwright-skill.",
    instructions:
      "Apply lackeyjb/playwright-skill (https://github.com/lackeyjb/playwright-skill): prefer accessible role/label locators, deterministic waits, console/pageerror assertions, and `browser_verify` recordings.",
  },
  {
    id: "stillhunter-qa",
    name: "Stillhunter (Bug Verification QA)",
    category: "coding",
    tags: ["QA", "Playwright", "Regression"],
    featured: true,
    description: "Double-verified real-browser bug hunting & permanent regression replay from stillhunter/stillhunter.",
    instructions:
      "Follow stillhunter/stillhunter (https://github.com/stillhunter/stillhunter): verify every suspected UI/functional bug twice in a real browser (`browser_verify`), capture reproduction evidence, fix root cause, and preserve a regression test.",
  },
  {
    id: "pr-lens-review",
    name: "PR Lens Reviewer",
    category: "coding",
    tags: ["PR", "Diff", "Review"],
    description: "Focused pull-request risk, impact, and regression review skill from coldteadotai/pr-lens.",
    instructions:
      "Inspect PR diffs using coldteadotai/pr-lens (https://github.com/coldteadotai/pr-lens): summarize behavioral impact, highlight breaking changes and edge cases, and suggest minimal high-signal fixes.",
  },
  {
    id: "pstack-workflow",
    name: "PStack Stacked PR Workflow",
    category: "coding",
    tags: ["Git", "Stacked PRs"],
    description: "Stacked branch & incremental PR workflow from backnotprop/pstack and michael-denyer/pstack-claude.",
    instructions:
      "Organize large changes into small, reviewable stacked commits/branches (https://github.com/backnotprop/pstack): keep each slice buildable, tested, and easy to rebase.",
  },
  {
    id: "autoharness-skill",
    name: "AutoHarness Agent Eval Skill",
    category: "coding",
    tags: ["Harness", "Evals", "Testing"],
    description: "Automated harness engineering and self-checking eval loops from tigerless-labs/autoharness.",
    instructions:
      "Apply tigerless-labs/autoharness (https://github.com/tigerless-labs/autoharness): pair every agent task with deterministic verification checks, clear rubrics, and iterative self-correction.",
  },
  {
    id: "gentle-ai-toolkit",
    name: "Gentle AI & Softaworks Toolkit",
    category: "coding",
    tags: ["DX", "Architecture", "Toolkit"],
    description: "Clean code, architecture, and developer workflow skills from Gentleman-Programming/gentle-ai & softaworks/agent-toolkit.",
    instructions:
      "Follow clean architecture and pragmatic engineering patterns from https://github.com/Gentleman-Programming/gentle-ai and https://github.com/softaworks/agent-toolkit.",
  },
  {
    id: "community-skills-hub",
    name: "Community Agent Skills Bundle",
    category: "coding",
    tags: ["Community", "Skills", "Rules"],
    description: "Curated workflows from alirezarezvani/claude-skills, wondelai/skills, Vibe-Skills, superpowers-zh, Waza, agentskills & agent-rules-books.",
    instructions:
      "Apply structured community skill workflows (alirezarezvani/claude-skills, wondelai/skills, Vibe-Skills, jnMetaCode/superpowers-zh, tw93/Waza, agentskills/agentskills, rebelytics/one-skill-to-rule-them-all, cc-wf-studio, anbeime/skill, AlephAITech/WorkBuddyGuide, ciembor/agent-rules-books): clarify scope, inspect before editing, verify with tests, and keep outputs concise.",
  },
  {
    id: "taste-impeccable-design",
    name: "Taste & Impeccable UI Design",
    category: "new-media",
    tags: ["UI Design", "Typography", "Craft"],
    featured: true,
    description: "High-craft visual hierarchy, typography, spacing & anti-generic UI skills from Leonxlnx/taste-skill, pbakaus/impeccable & nexu-io/open-design.",
    instructions:
      "Apply Leonxlnx/taste-skill, pbakaus/impeccable, nexu-io/open-design, alchaincyf/huashu-design, and Jakeschincariol/replica-skill: use intentional typography, cohesive color systems, generous whitespace, crisp micro-interactions, and avoid generic boilerplate layouts.",
  },
  {
    id: "html-scroll-effective",
    name: "HTML Anything & Scroll Craft",
    category: "new-media",
    tags: ["HTML", "Interactive", "Motion"],
    description: "Self-contained interactive HTML pages, scrollytelling & visual artifacts from nexu-io/html-anything, nateherkai/scroll-craft & plannotator/effective-html.",
    instructions:
      "Create responsive, zero-dependency interactive HTML artifacts (nexu-io/html-anything, nateherkai/scroll-craft, plannotator/effective-html, larashero3-dotcom/lieflat-charts): smooth scroll choreography, clean semantic markup, and accessible contrast.",
  },
  {
    id: "diagrams-archify-drawio",
    name: "Archify, Diagram Design & Draw.io",
    category: "new-media",
    tags: ["Diagrams", "Architecture", "Draw.io"],
    description: "Clean system architecture diagrams, Mermaid, SVG & Draw.io XML from tt-a1i/archify, cathrynlavery/diagram-design & Agents365-ai/drawio-skill.",
    instructions:
      "Produce legible, publication-grade architecture diagrams (https://github.com/tt-a1i/archify, cathrynlavery/diagram-design, Agents365-ai/drawio-skill): clear visual grouping, directional data flows, consistent labels, and valid Mermaid/SVG/Draw.io XML.",
  },
  {
    id: "openmontage-hyperframes-ffmpeg",
    name: "OpenMontage, Hyperframes & FFmpeg Video",
    category: "new-media",
    tags: ["Video", "FFmpeg", "Motion"],
    description: "Programmatic video assembly, motion graphics & FFmpeg pipelines from calesthio/OpenMontage, heygen-com/hyperframes, kajisho5/ffmpeg-skill & NarratorAI.",
    instructions:
      "Build reproducible video & media pipelines (calesthio/OpenMontage, heygen-com/hyperframes, kajisho5/ffmpeg-skill, NarratorAI-Studio/narrator-ai-cli-skill): verify codecs/resolutions with ffprobe, script clean cuts/overlays, and preview outputs.",
  },
  {
    id: "brand-logo-image-design",
    name: "Logo, Baoyu & GPT-Image2 Design",
    category: "new-media",
    tags: ["Logo", "Brand", "Images"],
    description: "Logo craft, visual essays & AI image prompting from kaankiziltug/logo-design-skill, JimLiu/baoyu-design, wuyoscar/GPT-Image2-Skill & Nanako0129/sepia.",
    instructions:
      "Design crisp brand marks, SVG logos, and structured image prompts (kaankiziltug/logo-design-skill, JimLiu/baoyu-design, JimLiu/baoyu-skills, wuyoscar/GPT-Image2-Skill, Nanako0129/sepia) with balanced geometry and clear visual hierarchy.",
  },
  {
    id: "story-drama-writing",
    name: "Drama & Story Studio Skills",
    category: "new-media",
    tags: ["Storytelling", "Scripts", "Narrative"],
    description: "Structured narrative, scene pacing, and script writing from zenstory-ai/drama-skills & oh-story-claudecode.",
    instructions:
      "Craft compelling scenes and character arcs (zenstory-ai/drama-skills, zenstory-ai/oh-story-claudecode): establish clear stakes, tight dialogue, sensory detail, and consistent continuity.",
  },
  {
    id: "humanizer-anti-slop",
    name: "Humanizer & Anti-Slop Writing",
    category: "work-teams",
    tags: ["Writing", "Clarity", "Editing"],
    featured: true,
    description: "Removes robotic AI phrasing and clichés using blader/humanizer, KKKKhazix/human-writing, miqdadbadjuber/anti-slop & epoko77-ai/im-not-ai.",
    instructions:
      "Rewrite drafts into natural, direct human prose (https://github.com/blader/humanizer, miqdadbadjuber/anti-slop, epoko77-ai/im-not-ai, KKKKhazix/human-writing): cut filler intros, vague buzzwords, and repetitive triad patterns; use concrete verbs and varied sentence rhythm.",
  },
  {
    id: "adhd-focus-serenity",
    name: "ADHD Focus & Serenity Coach",
    category: "travel-lifestyle",
    tags: ["Focus", "ADHD", "Productivity"],
    description: "Low-friction task breakdown, momentum nudges & calm focus workflows from ayghri/i-have-adhd & muxuuu/serenity-skill.",
    instructions:
      "Apply ayghri/i-have-adhd & muxuuu/serenity-skill: break overwhelming tasks into tiny 5-minute first steps, keep responses short and scannable, highlight one next action at a time, and reduce cognitive clutter.",
  },
  {
    id: "firecrawl-anydoc",
    name: "Firecrawl AnyDoc Extractor",
    category: "internet",
    tags: ["Docs", "Extraction", "Markdown"],
    description: "Converts websites, PDFs, and documentation portals into clean structured LLM-ready Markdown (firecrawl/anydoc).",
    instructions:
      "Extract clean, structured documentation (https://github.com/firecrawl/anydoc): preserve code blocks, tables, and headings while stripping navigation boilerplate.",
  },
  {
    id: "pm-career-brag-skills",
    name: "PM, Career Ops & Brag Doc Skills",
    category: "work-teams",
    tags: ["PM", "Career", "Docs"],
    description: "Product specs, career ops, brag docs & knowledge distillation from phuryn/pm-skills, career-ops-hq/career-ops, latent-spaces/brag, titanwings/distilly, book-to-skill & obsidian-wiki.",
    instructions:
      "Apply phuryn/pm-skills, career-ops-hq/career-ops, latent-spaces/brag, titanwings/distilly, virgiliojr94/book-to-skill, Ar9av/obsidian-wiki, and KKKKhazix/khazix-skills to produce measurable impact logs, crisp PRDs, distilled notes, and linked Obsidian markdown.",
  },
  {
    id: "marketing-ads-social-skills",
    name: "Marketing, Ads & LinkedIn Skills",
    category: "ecom-marketing",
    tags: ["Marketing", "Ads", "LinkedIn"],
    featured: true,
    description: "Growth marketing, ad copy, LinkedIn content & social research from coreyhaines31/marketingskills, AgriciDaniel/claude-ads, sergebulaev/linkedin-skills & ScrapeCreators.",
    instructions:
      "Apply coreyhaines31/marketingskills, AgriciDaniel/claude-ads, sergebulaev/linkedin-skills, and ScrapeCreators/social-media-research-skills: sharpen positioning, lead with customer outcomes, test clear hooks/CTAs, and ground messaging in audience research.",
  },
  {
    id: "scientific-empirical-research",
    name: "Scientific & Empirical Research Skills",
    category: "academia",
    tags: ["Science", "Research", "Data"],
    featured: true,
    description: "Scientific analysis, open science & empirical research workflows from K-Dense-AI/scientific-agent-skills, aipoch/open-science & Auto-Empirical-Research-Skills.",
    instructions:
      "Follow rigorous research workflows (K-Dense-AI/scientific-agent-skills, aipoch/open-science, brycewang-stanford/Auto-Empirical-Research-Skills): state hypotheses clearly, check statistical assumptions, document methodology reproducibly, and cite primary sources.",
  },
  {
    id: "himself65-finance-skills",
    name: "Finance & Quant Analysis Skills",
    category: "finance",
    tags: ["Finance", "Valuation", "Modeling"],
    description: "Financial statement analysis, valuation frameworks & risk review from himself65/finance-skills.",
    instructions:
      "Apply himself65/finance-skills (https://github.com/himself65/finance-skills): break down unit economics, cash flow drivers, ratios, and key assumptions transparently with clear disclaimers that output is analytical, not investment advice.",
  },
];

export const GALLERY_CONNECTORS: GalleryConnectorItem[] = [
  {
    id: "claude-mem",
    name: "Claude-Mem (Persistent Memory MCP)",
    category: "productivity",
    description: "thedotmack/claude-mem MCP server for cross-session observation memory, timeline recall & smart search.",
    config: { name: "claude-mem", command: "npx", args: ["-y", "claude-mem"] },
  },
  {
    id: "firecrawl-mcp",
    name: "Firecrawl MCP",
    category: "web",
    description: "Official firecrawl/firecrawl-mcp-server for crawling, scraping & extracting structured web data.",
    requiresEnv: ["FIRECRAWL_API_KEY"],
    config: { name: "firecrawl", command: "npx", args: ["-y", "firecrawl-mcp"] },
  },
  {
    id: "cognee",
    name: "Cognee Knowledge Graph MCP",
    category: "productivity",
    description: "topoteretes/cognee MCP server turning workspace docs into a queryable AI memory graph.",
    config: { name: "cognee", command: "uvx", args: ["cognee-mcp"] },
  },
  {
    id: "headroom",
    name: "Headroom Context MCP",
    category: "productivity",
    description: "headroomlabs-ai/headroom context compression & token-efficiency layer for long agent sessions.",
    config: { name: "headroom", command: "npx", args: ["-y", "@headroomlabs/headroom"] },
  },
  {
    id: "graphify",
    name: "Graphify Knowledge Graph",
    category: "code",
    description: "Graphify-Labs/graphify MCP server serving graphify-out/graph.json (query_graph, god_nodes, shortest_path).",
    config: { name: "graphify", command: "python3", args: ["-m", "graphify.serve", "graphify-out/graph.json"] },
  },
  {
    id: "rea",
    name: "REA (Reverse Engineer Anything)",
    category: "code",
    description: "Official morluto/rea MCP server for analyzing binaries, Electron/JS apps & HAR captures.",
    config: { name: "rea", command: "npx", args: ["-y", "rea-agents", "mcp"] },
  },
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
  {
    id: "sequential-thinking",
    name: "Sequential Thinking",
    category: "productivity",
    description: "Official @modelcontextprotocol/server-sequential-thinking for structured, revisable step-by-step reasoning.",
    config: { name: "sequential-thinking", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] },
  },
  {
    id: "puppeteer",
    name: "Puppeteer",
    category: "web",
    description: "Official @modelcontextprotocol/server-puppeteer headless Chrome automation (navigate, click, screenshot, eval).",
    config: { name: "puppeteer", command: "npx", args: ["-y", "@modelcontextprotocol/server-puppeteer"] },
  },
  {
    id: "google-maps",
    name: "Google Maps",
    category: "web",
    description: "Official @modelcontextprotocol/server-google-maps for geocoding, directions, places & distance matrix.",
    requiresEnv: ["GOOGLE_MAPS_API_KEY"],
    config: { name: "google-maps", command: "npx", args: ["-y", "@modelcontextprotocol/server-google-maps"] },
  },
  {
    id: "gitlab",
    name: "GitLab",
    category: "code",
    description: "Official @modelcontextprotocol/server-gitlab for projects, issues, MRs & file operations.",
    requiresEnv: ["GITLAB_PERSONAL_ACCESS_TOKEN"],
    config: { name: "gitlab", command: "npx", args: ["-y", "@modelcontextprotocol/server-gitlab"] },
  },
  {
    id: "everart",
    name: "EverArt (Image Generation)",
    category: "web",
    description: "Official @modelcontextprotocol/server-everart text-to-image generation across multiple models.",
    requiresEnv: ["EVERART_API_KEY"],
    config: { name: "everart", command: "npx", args: ["-y", "@modelcontextprotocol/server-everart"] },
  },
  {
    id: "aws-kb",
    name: "AWS Knowledge Base Retrieval",
    category: "data",
    description: "Official @modelcontextprotocol/server-aws-kb-retrieval for RAG over Amazon Bedrock knowledge bases.",
    requiresEnv: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
    config: { name: "aws-kb", command: "npx", args: ["-y", "@modelcontextprotocol/server-aws-kb-retrieval"] },
  },
  {
    id: "time",
    name: "Time & Timezones",
    category: "productivity",
    description: "Official mcp-server-time for current time lookups and IANA timezone conversions.",
    config: { name: "time", command: "uvx", args: ["mcp-server-time"] },
  },
  {
    id: "context7",
    name: "Context7 (Live Docs)",
    category: "code",
    description: "Upstash Context7 — pulls version-accurate library docs & code examples straight into context.",
    config: { name: "context7", command: "npx", args: ["-y", "@upstash/context7-mcp"] },
  },
  {
    id: "figma",
    name: "Figma (Framelink)",
    category: "code",
    description: "figma-developer-mcp — turn Figma frames into layout/style data for pixel-accurate implementation.",
    requiresEnv: ["FIGMA_API_KEY"],
    config: { name: "figma", command: "npx", args: ["-y", "figma-developer-mcp", "--stdio"] },
  },
  {
    id: "supabase",
    name: "Supabase",
    category: "data",
    description: "Official @supabase/mcp-server-supabase — manage projects, run SQL, inspect schema & logs.",
    requiresEnv: ["SUPABASE_ACCESS_TOKEN"],
    config: { name: "supabase", command: "npx", args: ["-y", "@supabase/mcp-server-supabase@latest"] },
  },
  {
    id: "exa",
    name: "Exa Search",
    category: "web",
    description: "exa-mcp-server — neural web search, direct answers & page-content retrieval for research.",
    requiresEnv: ["EXA_API_KEY"],
    config: { name: "exa", command: "npx", args: ["-y", "exa-mcp-server"] },
  },
  {
    id: "tavily",
    name: "Tavily Search",
    category: "web",
    description: "tavily-mcp — real-time web search and extraction tuned for agents.",
    requiresEnv: ["TAVILY_API_KEY"],
    config: { name: "tavily", command: "npx", args: ["-y", "tavily-mcp"] },
  },
  {
    id: "perplexity",
    name: "Perplexity (Ask)",
    category: "web",
    description: "server-perplexity-ask — grounded, citation-backed answers via the Perplexity Sonar API.",
    requiresEnv: ["PERPLEXITY_API_KEY"],
    config: { name: "perplexity", command: "npx", args: ["-y", "server-perplexity-ask"] },
  },
  {
    id: "obsidian",
    name: "Obsidian Vault",
    category: "productivity",
    description: "mcp-obsidian — read and search an Obsidian markdown vault as agent context.",
    requiresEnv: ["OBSIDIAN_VAULT_PATH"],
    config: { name: "obsidian", command: "npx", args: ["-y", "mcp-obsidian"] },
  },
  {
    id: "sentry",
    name: "Sentry (Hosted)",
    category: "code",
    description: "Sentry's official remote MCP — triage issues, inspect events & stack traces. Sign in via OAuth on first use.",
    config: { name: "sentry", url: "https://mcp.sentry.dev/mcp" },
  },
  {
    id: "atlassian",
    name: "Atlassian — Jira & Confluence (Hosted)",
    category: "productivity",
    description: "Atlassian's official remote MCP for Jira issues and Confluence pages. OAuth on first connect.",
    config: { name: "atlassian", url: "https://mcp.atlassian.com/v1/sse" },
  },
  {
    id: "stripe",
    name: "Stripe (Hosted)",
    category: "productivity",
    description: "Stripe's official remote MCP — customers, payments, invoices & products. Add an 'Authorization: Bearer sk_…' header.",
    requiresEnv: ["STRIPE_SECRET_KEY"],
    config: { name: "stripe", url: "https://mcp.stripe.com" },
  },
  {
    id: "huggingface",
    name: "Hugging Face (Hosted)",
    category: "data",
    description: "Hugging Face's remote MCP — search models, datasets & Spaces and run inference. Add an HF token header for private content.",
    config: { name: "huggingface", url: "https://huggingface.co/mcp" },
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
    `category: ${item.category}`,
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

export async function createCustomSkill(
  workspaceDir: string,
  input: { id?: string; name: string; category?: SkillMarketplaceCategory; description: string; instructions: string },
): Promise<{ ok: boolean; id?: string; path?: string; error?: string }> {
  const name = input.name.trim();
  if (!name) return { ok: false, error: "Skill name is required." };
  const slug = (input.id?.trim() || name)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug) return { ok: false, error: "Invalid skill name." };
  const dir = path.join(path.resolve(workspaceDir), ".harness", "skills", slug);
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  const md = [
    "---",
    `name: ${slug}`,
    `description: ${(input.description || name).trim().replace(/\n/g, " ")}`,
    ...(input.category ? [`category: ${input.category}`] : []),
    "---",
    "",
    `# ${name}`,
    "",
    input.instructions.trim() || `Follow best practices for ${name}.`,
    "",
  ].join("\n");
  await writeFile(filePath, md, "utf8");
  return { ok: true, id: slug, path: path.relative(workspaceDir, filePath) };
}

export async function uninstallGallerySkill(
  workspaceDir: string,
  skillId: string,
): Promise<{ ok: boolean; error?: string }> {
  const clean = skillId.trim().replace(/[^a-zA-Z0-9._-]+/g, "");
  if (!clean) return { ok: false, error: "Invalid skill ID" };
  const dir = path.join(path.resolve(workspaceDir), ".harness", "skills", clean);
  try {
    await rm(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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

export async function uninstallGalleryConnector(
  workspaceDir: string,
  connectorId: string,
): Promise<{ ok: boolean; servers?: McpServerConfig[] }> {
  const { config } = await loadHarnessConfig(workspaceDir);
  const next = (config.mcpServers ?? []).filter((s) => s.name !== connectorId);
  await writeFile(
    path.join(path.resolve(workspaceDir), "harness.config.json"),
    JSON.stringify({ ...config, mcpServers: next }, null, 2) + "\n",
    "utf8",
  );
  return { ok: true, servers: next };
}
