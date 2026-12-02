import { GALLERY_SKILLS, type GallerySkillItem } from "./gallery.ts";

export interface BuiltinSkillDefinition {
  name: string;
  slug: string;
  title: string;
  category: string;
  description: string;
  body: string;
  /** Level-3 reference files compiled directly into the harness (accessible via read_skill_reference or Level-3 preload). */
  references: Record<string, string>;
}

/**
 * Built-in LightCode⁴ Core Skills (23 always-on skills, Level 1 + Level 2 + Level 3) —
 * compiled directly into the harness so every macOS, Windows, and CLI session has them
 * available with zero external disk dependencies. Workspace or global skills with the same
 * name automatically take precedence over built-ins.
 */
export const BUILTIN_SKILLS: BuiltinSkillDefinition[] = [
  {
    name: "lightcode-customizations",
    slug: "lightcode-customizations",
    title: "LightCode⁴ Customization System",
    category: "platform",
    description:
      "Comprehensive guide to creating and managing LightCode⁴ skills, rules, plugins, hooks, slash commands, and MCP servers. Use whenever the user asks how customizations work or wants to author one.",
    body: `# LightCode⁴ Customization System

Use this workflow when explaining or creating LightCode⁴ customizations.

## 1. Discovery Roots & Precedence
1. **Workspace scope** (highest): \`.harness/skills/\`, \`.agents/skills/\`, \`.claude/skills/\`, \`.harness/rules/\`, \`HARNESS.md\`, \`CLAUDE.md\`, \`.harness/commands/\`, \`harness.config.json\`.
2. **Built-in core skills**: Compiled directly into LightCode⁴ (overridable by workspace/global skills of the same name).
3. **Global user scope**: \`~/.harness/skills/\`, \`~/.agents/skills/\`, \`~/.claude/skills/\`, \`~/.harness/\`.

## 2. Authoring Each Customization Type
- **Skills (\`SKILL.md\` — 3-Level Progressive Disclosure)**: Create \`.harness/skills/<slug>/SKILL.md\` (plus optional \`references/\` and \`scripts/\`) with \`name\` + trigger-first \`description\`.
- **Rules**: Place persistent workspace instructions in \`HARNESS.md\` or \`.harness/rules/*.md\`.
- **Slash Commands**: Create \`.harness/commands/<cmd>.md\` templates expanded by \`/\`.
- **Lifecycle Hooks & MCP Servers**: Configure \`hooks\` and \`mcpServers\` inside \`harness.config.json\`.`,
    references: {
      "customization-paths.md": `# Customization Paths & Schemas
- Skills: \`.harness/skills/<slug>/SKILL.md\`, \`references/*.md\`, \`scripts/*\`
- Rules: \`HARNESS.md\`, \`CLAUDE.md\`, \`.harness/rules/*.md\`
- Slash Commands: \`.harness/commands/<name>.md\`
- Custom Subagents: \`.claude/agents/<name>.md\`
- Config/Hooks/MCP: \`harness.config.json\` (\`{ hooks, mcpServers, allowedDirs, appSettings }\`)`,
    },
  },
  {
    name: "lightcode-guide",
    slug: "lightcode-guide",
    title: "LightCode⁴ Complete Reference Guide",
    category: "platform",
    description:
      "Quick reference and sitemap for LightCode⁴ CLI, Desktop/Web Dashboard, Python SDK, Mission Control, local models, slash commands, and security suite. Use whenever the user asks how to use or configure LightCode⁴.",
    body: `# LightCode⁴ Quick Reference & Sitemap

- **Desktop Apps**: macOS (\`/Applications/LightCode4.app\`) and Windows (\`LightCode4.exe\`).
- **CLI**: \`lightcode ui\`, \`chat\`, \`run\`, \`models\`, \`pull\`, \`swarm\`, \`serve\`, \`eval\`, \`benchmark\`, \`watch\`.
- **Python SDK**: \`sdk/python/lightcode4\` (\`LightCodeClient\`, REPL, commands).
- **UI Surfaces**: Floating Overview Orb (tokens, context bar, Session Tasks), Right Drawer (Terminal, Browser, Target Audit), Models (14/14 local lifecycle + cloud fallback), Skills & Marketplace, Mission Control, Cyber Security, Artifacts.`,
    references: {
      "cli-and-shortcuts.md": `# CLI Commands & Shortcuts
- \`lightcode ui [--port 4310]\` | \`lightcode chat\` | \`lightcode run "<prompt>"\`
- \`lightcode models\` | \`lightcode pull <preset|url>\` | \`lightcode serve\` (OpenAI \`/v1\`)
- \`lightcode swarm "<goal>"\` | \`lightcode eval\` | \`lightcode benchmark\` | \`lightcode watch "<cmd>"\`
- Slash commands: \`/fix\`, \`/plan\`, \`/review\`, \`/test\`, \`/refactor\`, \`/explain\`, \`/doc\`, \`/security\`, \`/changelog\`, \`/brag\``,
    },
  },
  {
    name: "automation",
    slug: "automation",
    title: "Background Automation & Scheduling Designer",
    category: "productivity",
    description:
      "Designs and creates recurring scheduled tasks, file-watch jobs, reminders, and event triggers in LightCode⁴. Use whenever the user asks to automate, schedule, watch files, or run a recurring background task.",
    body: `# LightCode⁴ Automation & Scheduling Workflow

1. Identify **Trigger** (cron/interval, file watch, one-shot reminder, or event trigger), **Action** (command, agent prompt, notification), **Scope**, and **Output**.
2. Use \`AutomationEngine\` (\`lightcode watch\`), \`ReminderStore\` (\`schedule_reminder\` / \`list_reminders\` / \`cancel_reminder\`), or \`EventTriggerStore\` / \`MacroStore\`.
3. Test the command once manually before enabling, set debounce >= 800ms on watchers, and avoid self-triggering write loops.`,
    references: {
      "trigger-recipes.md": `# Automation Endpoints & Trigger Types
- File Watch / Jobs: \`/api/automations\` (\`trigger: { type: "watch", dir, debounceMs }\`)
- Reminders: \`schedule_reminder\`, \`list_reminders\`, \`cancel_reminder\`
- Event Triggers & Macros: \`/api/triggers\`, \`/api/macros\``,
    },
  },
  {
    name: "generative-ui",
    slug: "generative-ui",
    title: "Generative UI, OpenUI Lang & Interactive Artifacts",
    category: "creative",
    description:
      "Renders rich streaming OpenUI Lang dashboards/tables/charts/forms, interactive HTML widgets, Mermaid architecture diagrams, ECharts data visualizations, and KaTeX math inline or as standalone Live Artifacts. Use whenever visual dashboards, charts, tables, forms, or interactive controls communicate better than plain text.",
    body: `# Generative UI, OpenUI Lang & Live Artifacts Workflow

1. **Streaming Structured UI (OpenUI Lang 1.1)**: For KPI dashboards, data tables, multi-series charts, tabbed comparisons, step guides, and interactive forms with clickable \`@ToAssistant\` actions, emit a fenced \`\`\`openui block inline OR call \`render_openui\` (uses \`root = Card([...])\` with positional arguments; see \`references/openui-lang.md\`).
2. **Custom HTML/SVG Artifacts**: Use \`create_artifact\` (\`kind: "html"\` or \`"svg"\`) for bespoke canvas animations, custom visual layouts, or interactive explainers (persisted in \`ArtifactStore\` with version history & \`/shared/:id\` preview).
3. **Charts, Diagrams & Math**: Use offline **ECharts** (\`/vendor/echarts.min.js\`), fenced \`mermaid\` blocks (quoting labels with parentheses/brackets), and KaTeX for multi-term math.`,
    references: {
      "openui-lang.md": `# OpenUI Lang 1.1 Quick Reference (openuiChatLibrary)
- Entry point: \`root = Card([children...])\`
- Strict positional arguments (never \`key: value\`). Every defined identifier must be referenced by a parent.
- Core components: \`CardHeader(title, subtitle)\`, \`TextContent(text, size?)\`, \`Callout(variant, title, desc)\`, \`OverviewCardBlock([OverviewCardItem(id, Text(lbl), MetricIndicatorInline(val, sub?, trend?))], "grid", true)\`, \`Table([Col(lbl, arr, type?)])\`, \`BarChart(labels, [Series(cat, vals)], variant?)\`, \`LineChart\`, \`AreaChart\`, \`HorizontalBarChart\`, \`PieChart(labels, vals, variant?)\`, \`Tabs([TabItem(id, label, content[])])\`, \`Accordion([AccordionItem(id, label, content[])])\`, \`Steps([StepsItem(title, details)])\`, \`ListBlock([ListItem(title, sub?, null, actLbl?, action?)])\`, \`TagBlock(tags[])\`, \`ImageGallery([{src, alt, details}])\`, \`Buttons([Button(label, @ToAssistant("..."), "primary")])\`, \`FollowUpBlock([FollowUpItem("...")])\`, \`Form(name, buttons, [FormControl(lbl, Input|TextArea|Select, hint?)])\`.
- Actions: \`@ToAssistant("msg")\`, \`@OpenUrl("url")\`, \`@Set($var, value)\`.`,
      "offline-vendors.md": `# Offline Vendor Assets for Artifacts
- OpenUI Runtime: \`/vendor/openui-bundle.min.js\` + \`/vendor/openui-styles.css\` (hosted in \`/openui-frame.html\`)
- Charts: \`/vendor/echarts.min.js\`
- Diagrams: \`/vendor/mermaid.min.js\` (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, xychart-beta)
- Math: \`/vendor/katex.min.js\` + \`/vendor/katex.min.css\`
- Terminal: \`/vendor/xterm.js\` + \`/vendor/xterm.css\` + \`/vendor/xterm-addon-fit.js\``,
    },
  },
  {
    name: "migrate-agent-settings",
    slug: "migrate-agent-settings",
    title: "Migrate Agent Settings into LightCode⁴",
    category: "platform",
    description:
      "Imports and migrates MCP servers, skills, slash commands, custom subagents, and instruction files from Claude Code, Cursor, Codex, or Gemini CLI into LightCode⁴. Use whenever the user wants to bring over or import configs from another coding agent.",
    body: `# Migrate Agent Settings into LightCode⁴

1. Inventory existing configs read-only (Claude Code \`.claude/\`, Cursor \`.cursor/\`, Codex \`.agents/\`, Gemini CLI \`.gemini/\`).
2. Map instructions -> \`HARNESS.md\` / \`.harness/rules/\`, skills -> \`.harness/skills/<slug>/SKILL.md\`, commands -> \`.harness/commands/\`, MCP servers -> \`harness.config.json\`, subagents -> \`.claude/agents/\`.
3. Never copy hardcoded API keys into tracked files—use \`\${ENV_VAR}\` placeholders, keep original files untouched, and verify with \`GET /api/skills/index\`.`,
    references: {
      "migration-map.md": `# Cross-Agent Migration Map
- Claude Code: \`CLAUDE.md\` (read natively), \`.claude/skills/\` (scanned natively), \`.claude/agents/\` (read natively), \`~/.claude.json\` -> \`harness.config.json#mcpServers\`
- Cursor: \`.cursorrules\` / \`.cursor/rules/*.mdc\` -> \`.harness/rules/*.md\`, \`.cursor/mcp.json\` -> \`harness.config.json#mcpServers\`
- Codex: \`AGENTS.md\` -> \`HARNESS.md\`, \`.agents/skills/\` (scanned natively)
- Gemini CLI: \`GEMINI.md\` -> \`HARNESS.md\`, \`.gemini/skills/\` -> \`.harness/skills/\``,
    },
  },
  {
    name: "migrate-workflows",
    slug: "migrate-workflows",
    title: "Migrate Legacy Workflows to SKILL.md",
    category: "platform",
    description:
      "Scans legacy workflow markdown files across workspace and global directories, converts them into modern 3-level progressive-disclosure SKILL.md bundles, and safely archives old files. Use whenever the user asks to migrate legacy workflows to skills.",
    body: `# Migrate Legacy Workflows to Modern SKILL.md Skills

1. Discover legacy workflow files (\`.agent/workflows/*.md\`, \`.harness/workflows/*.md\`, \`workflows/*.md\`).
2. Convert each into \`.harness/skills/<slug>/SKILL.md\` with \`name\` + trigger-first \`description\`, keeping body lean (< 500 lines) and splitting large docs/helpers into \`references/\` and \`scripts/\`.
3. Safely archive old files into \`.harness/_archived_workflows/\` and verify \`Lean ✓\` via \`GET /api/skills/index\`.`,
    references: {
      "skill-template.md": `# Standard SKILL.md Template
\`\`\`markdown
---
name: my-skill-slug
description: Concise summary of capability. Use whenever the user asks to <trigger>.
---
# Skill Title
1. Concrete step one...
2. Concrete step two...
\`\`\``,
    },
  },
  {
    name: "plugin",
    slug: "plugin",
    title: "LightCode⁴ Plugins, Extensions & Portable Bundles",
    category: "platform",
    description:
      "Installs, enables, disables, and authors LightCode⁴ plugins, UI panel extensions, and portable customization bundles. Use whenever the user wants to manage plugins or package customizations into a reusable plugin.",
    body: `# LightCode⁴ Plugins & Portable Bundles Workflow

1. Manage Marketplace skills/connectors (\`GALLERY_SKILLS\`, \`GALLERY_CONNECTORS\`), Portable Bundles (\`/api/bundles/export\`, \`/api/bundles/import\`), and UI extensions (\`PanelExtensionStore\`, \`/api/extensions\`).
2. Author new plugin bundles with \`manifest.json\`, \`skills/<slug>/SKILL.md\`, \`commands/\`, and optional \`panels/*.html\`.
3. Validate JSON/YAML manifests, keep secrets out of manifests, and verify clean install + uninstall.`,
    references: {
      "plugin-manifest.json": `{
  "id": "example-plugin",
  "name": "Example LightCode4 Plugin",
  "version": "1.0.0",
  "skills": ["skills/example/SKILL.md"],
  "commands": ["commands/example.md"],
  "panels": [{ "id": "example-panel", "title": "Example Panel", "html": "panels/example.html" }],
  "mcpServers": []
}`,
    },
  },
  {
    name: "swarm",
    slug: "swarm",
    title: "Multi-Agent Swarm Coordination",
    category: "orchestration",
    description:
      "Runs parallel multi-agent swarms collaborating through a shared board and isolated git worktrees via SwarmCoordinator and MissionControlManager. Use whenever a task splits cleanly into parallel independent tracks or needs independent peer verification.",
    body: `# Multi-Agent Swarm Coordination Workflow

1. Split independent tracks with **disjoint file ownership**; use isolated git worktrees for concurrent authors and read-only \`explore\`/\`plan\` subagents for researchers/verifiers.
2. Give every worker explicit scope, owned files, done criteria, and board handoff format.
3. Run Wave 1 via \`SwarmCoordinator\` / \`spawn_subagent\`, integrate in Wave 2, run the full test suite, and clean up temporary worktrees.`,
    references: {
      "swarm-checklist.md": `# Swarm Partition Checklist
- Disjoint ownership: No two authoring workers edit the same file.
- Workspace mode: \`worktree: true\` for concurrent editors; \`explore\`/\`plan\` for read-only workers.
- Verification gate: Run full test suite on merged result before marking done.`,
    },
  },
  {
    name: "swarm-monitor",
    slug: "swarm-monitor",
    title: "Swarm Stall Detector & Recovery Monitor",
    category: "orchestration",
    description:
      "Dedicated monitor workflow for checking whether an active multi-agent swarm or background job set has stalled and unsticking the responsible worker. Use when acting strictly as a swarm monitor or diagnosing stalled parallel agents.",
    body: `# Swarm Monitor Protocol

1. Inspect live worker states, background jobs (\`bg_monitor\`), pending approval queues (\`/api/companion/state\`), and recent log timestamps.
2. Distinguish healthy long builds from approval gates, dependency deadlocks, or silent crashes.
3. Nudge only the single blocking worker/coordinator with the exact missing deliverable and avoid noisy loops.`,
    references: {
      "stall-triage.md": `# Stall Triage Matrix
- Advancing log output / active compile -> Healthy wait (do not interrupt)
- Pending approval in \`/api/companion/state\` -> Escalate exact approval prompt to user
- Worker A waiting on idle Worker B -> Nudge Worker B with exact artifact needed
- Non-zero exit / crash -> Report tail of log + concrete recovery command`,
    },
  },
  {
    name: "ui-panel-navigation",
    slug: "ui-panel-navigation",
    title: "LightCode⁴ UI Panel Navigation",
    category: "ui",
    description:
      "Discovers relevant LightCode⁴ built-in views, right-drawer panels, and UI extension panels for the current task and surfaces clear one-click navigation cues in chat. Use whenever opening a LightCode⁴ panel will directly help the user.",
    body: `# LightCode⁴ UI Panel Navigation

Guide users directly to the right LightCode⁴ view or side-drawer panel when helpful:
- **Right Drawer**: Terminal (\`openDrawer("terminal")\`), Browser (\`openDrawer("browser")\`), Target Audit (\`openDrawer("target")\` / Command Palette \`T\`).
- **Floating & Main Views**: Floating Overview Orb (Session Tasks + tokens), Models, Skills & Marketplace, Mission Control, Cyber Security, Artifacts, \`/popout\`, \`/companion\`, plus installed \`PanelExtensionStore\` panels.`,
    references: {
      "panel-ids.md": `# LightCode4 Panel & Route IDs
- Right drawer tabs: \`terminal\`, \`browser\`, \`target\`
- Main views: \`chat\`, \`models\`, \`skills\`, \`missions\`, \`security\`, \`artifacts\`, \`automations\`, \`settings\`
- Standalone URLs: \`/\`, \`/popout?session=<id>\`, \`/companion\`, \`/quick\`, \`/shared/<artifactId>\``,
    },
  },
  {
    name: "rea-reverse-engineer",
    slug: "rea-reverse-engineer",
    title: "REA — Reverse Engineer Anything",
    category: "security",
    description:
      "Evidence-backed analysis of Electron/JS apps, .asar bundles, .har network captures, archives, and native binaries via rea_analyze and Local REA Inspector. Use whenever the user asks to reverse engineer, inspect a binary/.asar/.har, or reconstruct app behavior.",
    body: `# REA — Reverse Engineer Anything Workflow

1. Extract concrete evidence via \`rea_analyze\` (\`rea-agents\` CLI/MCP) or LightCode⁴'s **Local REA Inspector** (\`/api/security/rea-inspect\`): SHA-256, magic type, Shannon entropy, printable strings, Electron \`.asar\` header tree.
2. Map entry points, IPC channels, preload scripts, API schemas, and serialized state formats without guessing.
3. Cite exact extracted files, symbols, offsets, or HAR entries in every claim.`,
    references: {
      "rea-checklist.md": `# REA Static Inspection Checklist
- Identify format: PE32+/Mach-O/ELF, Electron \`.asar\`, ZIP/JAR/APK, \`.har\` capture, minified JS bundle.
- Extract: SHA-256, entropy (flag > 7.2 packed/encrypted), embedded URLs/endpoints, IPC channel names, manifest/version diff.
- API endpoint: \`POST /api/security/rea-inspect\` (\`{ filePath }\`).`,
    },
  },
  {
    name: "graphify-knowledge-graph",
    slug: "graphify-knowledge-graph",
    title: "Graphify Codebase Knowledge Graph",
    category: "coding",
    description:
      "Builds and queries codebase AST knowledge graphs for god nodes, shortest paths, community clusters, and architectural explanations. Use whenever orienting on a medium-to-large codebase or tracing cross-module dependencies.",
    body: `# Graphify Knowledge Graph Workflow

1. Call \`graphify_graph\` (\`action: "build"\` if \`graphify-out/graph.json\` is absent), then inspect \`stats\` and \`god_nodes\` to locate architectural hubs.
2. Use \`query\`, \`explain\`, or \`path\` to trace exact call/import chains and check blast radius before editing high-centrality modules.`,
    references: {
      "graphify-queries.md": `# Graphify Query Sequence
1. \`stats\` -> verify node/edge counts and communities
2. \`god_nodes\` -> find highest-degree architectural hubs
3. \`query\` / \`path\` -> trace exact dependency hops between source and target symbols
4. \`neighbors\` -> estimate refactor blast radius before editing`,
    },
  },
  {
    name: "security-auditor",
    slug: "security-auditor",
    title: "Defensive Security Auditor",
    category: "security",
    description:
      "Audits authentication, authorization, SQL/command injection, XSS, path traversal, dependency risks, and secret hygiene. Use whenever the user asks for a security review, vulnerability audit, or hardening pass.",
    body: `# Defensive Security Audit Workflow

1. Inspect routes, input parsers, auth/session middleware, file/shell sinks, dependencies, and raw infra configs (\`Dockerfile\`, Terraform, K8s, CI workflows, \`.env*\` keys).
2. Leverage LightCode⁴'s **Cyber Security** suite (Finding Lifecycle, SARIF, Deep Secret Scan, SCA, Surface & STRIDE, Target Audit Workbench).
3. Deliver severity-ranked CWE/OWASP findings with minimal hardening diffs and defensive regression tests.`,
    references: {
      "owasp-cwe-map.md": `# Common OWASP / CWE Defensive Mapping
- Broken Access Control (A01): CWE-284, CWE-639 (IDOR/BOLA), CWE-862 (Missing AuthZ)
- Injection (A03): CWE-89 (SQLi), CWE-78 (OS Cmd), CWE-79 (XSS), CWE-22 (Path Traversal)
- Misconfiguration & Secrets (A02/A05): CWE-798 (Hardcoded Creds), CWE-693 (Missing Security Headers), CWE-614 (Insecure Cookie)`,
    },
  },
  {
    name: "trailofbits-code-audit",
    slug: "trailofbits-code-audit",
    title: "Defensive Code Audit (Invariants & Trust Boundaries)",
    category: "security",
    description:
      "Structured defensive source-code audit methodology focusing on system invariants, authorization boundaries, cryptography, and concrete patches. Use whenever conducting a deep line-by-line security code audit.",
    body: `# Structured Defensive Code Audit Workflow

1. Enumerate privileged actors, trust boundaries, and invariants that must never be violated.
2. Trace untrusted input to every sink (SQL, shell, filesystem, HTML/template, redirect, SSRF, deserialization) and check authZ, crypto, and TOCTOU/race conditions.
3. Report severity, violated invariant, exact code path, and concrete patch + unit test.`,
    references: {
      "audit-invariants.md": `# High-Signal Security Invariants Checklist
- Every mutating/private route enforces both AuthN and resource-owner AuthZ.
- File operations normalize and verify \`path.relative\` stays inside workspace/allowlist.
- Shell calls use \`execFile\` with arg arrays (never unescaped shell interpolation).
- Cryptographic tokens use CSPRNG, constant-time compare, and explicit algorithm allowlists.`,
    },
  },
  {
    name: "llm-guardrails-defense",
    slug: "llm-guardrails-defense",
    title: "LLM Guardrails & AI Safety Defense",
    category: "security",
    description:
      "Hardens LLM applications with prompt-injection defenses, least-privilege tool schemas, PII/secret redaction, and regression evals. Use whenever securing an AI agent, prompt pipeline, or LLM-powered app.",
    body: `# LLM Guardrails & AI Safety Defense Workflow

1. Separate trusted system instructions from untrusted user/retrieved/tool content and enforce least-privilege \`PermissionEngine\` rules + allowlists.
2. Redact secrets, tokens, cookies, and PII from logs, saved reports, and outbound requests; validate all tool arguments against strict JSON schemas.
3. Verify via LightCode⁴'s **LLM-App Security Guardrail Suite** (\`/api/security/llm-suite\`) and automated evals.`,
    references: {
      "llm-guardrail-checks.md": `# 6 Core LLM-App Guardrail Checks
1. Prompt-injection delimiter & instruction-hierarchy isolation
2. Destructive shell/filesystem tool approval gating
3. Path traversal boundary enforcement
4. Outbound secret/API-key redaction filter
5. Strict JSON Schema tool-argument validation
6. Domain/URL scope allowlist enforcement`,
    },
  },
  {
    name: "superpowers-brainstorming",
    slug: "superpowers-brainstorming",
    title: "Superpowers: Brainstorming & Design Spec",
    category: "coding",
    description:
      "Explores requirements, clarifies edge cases, compares 2-3 design approaches with trade-offs, and aligns on a concise spec before coding. Use whenever starting a non-trivial feature or architecture change.",
    body: `# Brainstorming & Design Spec Workflow

1. Inspect existing code and constraints first.
2. Present 2–3 concrete approaches with trade-offs and a clear recommendation.
3. Ask only essential clarifying questions, then write a concise spec (goals, non-goals, exact files/interfaces, edge cases).`,
    references: {
      "spec-outline.md": `# Concise Design Spec Outline
- Goal & User Value (1–2 sentences)
- Non-Goals / Explicit Scope Boundaries
- Files & Interfaces to Create/Modify
- Edge Cases, Failure Modes & Verification Commands`,
    },
  },
  {
    name: "superpowers-writing-plans",
    slug: "superpowers-writing-plans",
    title: "Superpowers: Writing Plans (YAGNI & DRY)",
    category: "coding",
    description:
      "Breaks approved designs into small, atomic, verifiable implementation tasks following YAGNI and DRY principles. Use whenever turning a spec or complex request into a step-by-step execution plan.",
    body: `# Atomic Implementation Planning Workflow

1. Convert approved specs into ordered atomic tasks via \`task_write\`.
2. Name exact files to edit, avoid speculative abstractions (YAGNI/DRY), and pair each step with its verification command.
3. Keep the codebase green and compilable after every step.`,
    references: {
      "plan-rules.md": `# Plan Quality Gate
- Every task touches <= 3 files and has one crisp deliverable.
- Zero speculative abstractions or unused config flags.
- Each phase ends with a concrete build/test verification step.`,
    },
  },
  {
    name: "superpowers-tdd",
    slug: "superpowers-tdd",
    title: "Superpowers: Red / Green / Refactor TDD",
    category: "coding",
    description:
      "Applies strict Red -> Green -> Refactor test-driven development by writing a failing test before production code. Use whenever implementing critical business logic, parsers, or bug fixes.",
    body: `# Red -> Green / Refactor TDD Workflow

1. **Red**: Write the smallest focused failing test and run it to confirm the expected failure.
2. **Green**: Write the minimal production code to make it pass.
3. **Refactor**: Clean up duplication while keeping all tests green.`,
    references: {
      "tdd-protocol.md": `# LightCode4 Dual-Runtime Test Commands
- Bun: \`bun run tests/run.ts\`
- Node (native TS): \`PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" node tests/run.ts\``,
    },
  },
  {
    name: "superpowers-systematic-debugging",
    slug: "superpowers-systematic-debugging",
    title: "Superpowers: Systematic 4-Phase Debugging",
    category: "coding",
    description:
      "Applies 4-phase root-cause debugging: reproduce deterministically, isolate hypothesis, fix root cause, and add a regression test. Use whenever diagnosing a bug, crash, flaky test, or visual defect.",
    body: `# Systematic 4-Phase Debugging Workflow

1. **Reproduce**: Trigger the failure deterministically (command, test, or live screenshot).
2. **Isolate**: Inspect real state, logs, and code paths to prove the root cause.
3. **Fix**: Patch the root cause cleanly (not a symptom workaround).
4. **Guard**: Re-run verification and add a regression test.`,
    references: {
      "debug-checklist.md": `# Root-Cause Evidence Checklist
- Exact reproduction command or UI state captured?
- Root-cause line/state verified before editing?
- Fix verified on both happy path and edge cases?
- Regression test added or visual Before/After checked?`,
    },
  },
  {
    name: "superpowers-subagent-dev",
    slug: "superpowers-subagent-dev",
    title: "Superpowers: Subagent-Driven Development",
    category: "orchestration",
    description:
      "Dispatches focused Explore, Plan, and Worktree subagents on independent tasks with review gates before merging. Use whenever splitting implementation or codebase exploration across specialized subagents.",
    body: `# Subagent-Driven Development Workflow

1. Use read-only \`explore\`/\`plan\` subagents for broad codebase discovery without cluttering main context.
2. Use isolated \`worktree\` subagents for parallel file edits with strictly disjoint ownership.
3. Review every subagent diff (\`code_review\` / \`git diff\`) and run full verification before merging.`,
    references: {
      "subagent-modes.md": `# Specialized Subagent Modes
- \`explore\`: Read-only codebase search & synthesis
- \`plan\`: Read-only architectural design & task decomposition
- \`fork\`: Cloned parent conversation context for parallel analysis
- \`worktree\`: Isolated git worktree for safe concurrent file edits`,
    },
  },
  {
    name: "superpowers-verification",
    slug: "superpowers-verification",
    title: "Superpowers: Verification Before Done",
    category: "coding",
    description:
      "Requires fresh test, typecheck, build, or visual verification evidence before claiming any task is complete. Use whenever finishing any code edit, bug fix, or release build.",
    body: `# Verification Before Done Protocol

1. Never claim a fix works based on memory or stale runs.
2. Run the full test suite (Bun + Node), inline JS syntax check, and build verification **after the final edit**.
3. Capture and inspect a real screenshot for UI changes before reporting success.`,
    references: {
      "verification-commands.md": `# Standard LightCode4 Verification Gate
1. \`bun run tests/run.ts\`
2. \`PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" node tests/run.ts\`
3. Inline JS syntax check on \`src/ui/dashboard.html\`
4. Binary build check (\`bun build --compile ...\`) + visual screenshot check for UI edits`,
    },
  },
  {
    name: "remotion-video",
    slug: "remotion-video",
    title: "Remotion Programmatic Video Studio",
    category: "creative",
    description:
      "Creates programmatic React/TypeScript video compositions, animated explainers, and MP4/WebM renders with Remotion. Use whenever the user asks to generate, animate, or render a video programmatically.",
    body: `# Remotion Programmatic Video Workflow

1. Scaffold or edit compositions using \`Composition\`, \`useCurrentFrame\`, \`useVideoConfig\`, \`interpolate\`, and \`spring\`.
2. Keep every frame 100% deterministic from \`frame\` (never rely on CSS transitions or \`Date.now()\`).
3. Verify keyframes and render with explicit codec, FPS, and dimensions via \`npx remotion render\`.`,
    references: {
      "remotion-recipes.md": `# Remotion CLI & Determinism Reference
- Preview: \`npx remotion studio\`
- Render MP4: \`npx remotion render src/index.ts <CompId> out/video.mp4 --codec=h264\`
- Still frame check: \`npx remotion still src/index.ts <CompId> out/frame.png --frame=60\``,
    },
  },
  {
    name: "claude-video-watch",
    slug: "claude-video-watch",
    title: "Video Inspection, Keyframes & Audio Analysis",
    category: "creative",
    description:
      "Extracts video keyframes, transcribes audio tracks, and analyzes screencasts or video recordings using LightCode⁴'s media tools. Use whenever the user shares a video file or asks to analyze a recording.",
    body: `# Video & Audio Inspection Workflow

1. Use LightCode⁴'s media tools (\`src/agent/tools/media.ts\`) to inspect video metadata, extract keyframes, and transcribe audio.
2. Correlate visual frame observations with audio transcript timestamps.
3. Cite exact \`MM:SS\` timestamps for every UI event, bug, or spoken step.`,
    references: {
      "media-pipeline.md": `# Media Analysis Pipeline
- Metadata: duration, resolution, fps, audio stream check
- Keyframes: scene-change or interval PNG extraction for vision inspection
- Audio: Whisper/transcription pass aligned to \`MM:SS\` timestamps`,
    },
  },
];

function ensureTriggerDescription(item: GallerySkillItem): string {
  const base = item.description.trim().replace(/\.$/, "");
  if (/\b(use\s+(when|whenever|for|to|if)|when\s+the\s+user|whenever|trigger|asks?\s+(to|for)|mentions?)\b/i.test(base)) {
    return `${base}.`;
  }
  const tagHint = item.tags?.length ? ` (${item.tags.slice(0, 3).join(", ")})` : "";
  return `${base}. Use whenever the user asks for ${item.name.toLowerCase()}${tagHint}.`;
}

function galleryItemToBuiltinSkill(item: GallerySkillItem): BuiltinSkillDefinition {
  const tagsLine = item.tags?.length ? item.tags.join(", ") : item.category;
  return {
    name: item.id,
    slug: item.id.toLowerCase(),
    title: item.name,
    category: item.category,
    description: ensureTriggerDescription(item),
    body: `# ${item.name}\n\n${item.instructions.trim()}`,
    references: {
      "playbook.md": [
        `# ${item.name} — Level-3 Execution Reference`,
        `- Category: ${item.category}`,
        `- Focus Tags: ${tagsLine}`,
        `- Trigger Summary: ${item.description.trim()}`,
        "- Execution Gate: Apply concrete workspace evidence, cite exact file paths/outputs, and verify changes before reporting completion.",
      ].join("\n"),
    },
  };
}

const curatedSlugs = new Set(BUILTIN_SKILLS.map((s) => s.slug));

/**
 * Full Max-Level Compiled Skill Registry:
 * Every core built-in skill (23) + every bundled Marketplace/Gallery skill (72+) = all harness skills
 * automatically active at Level 1 + Level 2 + Level 3 whether manually installed or not.
 */
export const ALL_HARNESS_SKILLS: BuiltinSkillDefinition[] = [
  ...BUILTIN_SKILLS,
  ...GALLERY_SKILLS.filter((g) => !curatedSlugs.has(g.id.toLowerCase())).map(galleryItemToBuiltinSkill),
];

export function getBuiltinSkill(nameOrSlug: string): BuiltinSkillDefinition | undefined {
  const q = nameOrSlug.trim().toLowerCase();
  return ALL_HARNESS_SKILLS.find((s) => s.name.toLowerCase() === q || s.slug === q);
}
