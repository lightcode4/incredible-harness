export interface BuiltinSkillDefinition {
  name: string;
  slug: string;
  title: string;
  category: string;
  description: string;
  body: string;
}

/**
 * Built-in LightCode⁴ Core Skills — compiled directly into the harness so every
 * macOS, Windows, and CLI session has them available at Level 1 and expandable at Level 2
 * with zero external disk dependencies. Workspace or global skills with the same name
 * automatically take precedence over built-ins.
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
LightCode⁴ loads customizations in highest-to-lowest priority order:
1. **Workspace scope** (highest): \`.harness/skills/\`, \`.agents/skills/\`, \`.claude/skills/\`, \`.harness/rules/\`, \`HARNESS.md\`, \`CLAUDE.md\`, \`.harness/commands/\`, \`harness.config.json\`.
2. **Built-in core skills**: Compiled directly into LightCode⁴ (can be overridden by workspace/global skills of the same name).
3. **Global user scope**: \`~/.harness/skills/\`, \`~/.agents/skills/\`, \`~/.claude/skills/\`, \`~/.harness/\`.

## 2. Authoring Each Customization Type
- **Skills (\`SKILL.md\` — 3-Level Progressive Disclosure)**:
  - Directory: \`.harness/skills/<slug>/SKILL.md\` (plus optional \`references/\` and \`scripts/\`).
  - Frontmatter must include \`name\` and a **trigger-first \`description\`** (e.g. \`... Use whenever the user asks to ...\`).
  - Keep \`SKILL.md\` lean (< 500 lines); place large schemas/checklists in \`references/\` and deterministic helpers in \`scripts/\`.
- **Rules**: Place persistent workspace instructions in \`HARNESS.md\` or markdown files under \`.harness/rules/*.md\`.
- **Slash Commands**: Create \`.harness/commands/<cmd>.md\` templates expanded by the Slash Command Router (\`/\`).
- **Lifecycle Hooks**: Configure \`hooks\` (\`preToolUse\`, \`postToolUse\`, \`onStop\`) in \`harness.config.json\`.
- **MCP Servers**: Add stdio MCP server definitions under \`mcpServers\` in \`harness.config.json\` (or install from the Marketplace Connectors tab).
- **Custom Subagents**: Place markdown specs under \`.claude/agents/\` or invoke specialized subagents (\`explore\`, \`plan\`, \`fork\`, \`worktree\`).

## 3. Verification Checklist
1. Confirm valid YAML frontmatter and trigger-first description (\`GET /api/skills/index\` shows \`Lean ✓\`).
2. Test expansion via \`expand_skill(skill_name)\` before finalizing.
3. Never commit secrets into \`harness.config.json\`—reference environment variables instead.`,
  },
  {
    name: "lightcode-guide",
    slug: "lightcode-guide",
    title: "LightCode⁴ Complete Reference Guide",
    category: "platform",
    description:
      "Quick reference and sitemap for LightCode⁴ CLI, Desktop/Web Dashboard, Python SDK, Mission Control, local models, slash commands, and security suite. Use whenever the user asks how to use or configure LightCode⁴.",
    body: `# LightCode⁴ Quick Reference & Sitemap

## 1. Interfaces & Entry Points
- **Desktop App**: macOS (\`/Applications/LightCode4.app\`) and Windows (\`LightCode4.exe\`).
- **CLI (\`lightcode\` / \`harness\`)**:
  - \`lightcode ui [--port 4310]\` — Launch Web Dashboard
  - \`lightcode chat\` — Interactive terminal agent session
  - \`lightcode run "<prompt>"\` — One-shot autonomous run
  - \`lightcode models\` / \`lightcode pull <preset|url>\` — Discover & download local GGUF/Ollama/LM Studio models
  - \`lightcode swarm "<goal>"\` — Multi-agent parallel swarm run
  - \`lightcode serve\` — OpenAI-compatible \`/v1\` local gateway
  - \`lightcode eval\` / \`lightcode benchmark\` — Multi-trial evals and model comparison matrices
  - \`lightcode watch "<cmd>"\` — File-watch automation runner
- **Python SDK**: \`sdk/python/lightcode4\` (\`LightCodeClient\`, interactive REPL, and command wrappers).

## 2. Core Workspace Panels & Views
- **Chat / Code Modes**: Switchable in the composer; \`chat only\` local models are automatically guarded from Code tool-execution mode.
- **Floating Overview Orb**: Live model/provider, token breakdown, auto-compact trigger, changed outputs, git branch, and collapsible **Session Tasks** tracker.
- **Right Drawer**: Split **Terminal** (interactive PTY), **Browser** (actuation-guarded preview), and **Target Audit** (scope-gated defensive web audit workbench).
- **Views**: Models (14/14 local lifecycle + cloud providers + fallback chain), Skills & Marketplace, Mission Control (parallel workspaces), Automations & Reminders, Artifacts, and Cyber Security (finding lifecycle, SARIF, deep secret scan, SCA, STRIDE & raw config inventory, LLM guardrails, local REA).

## 3. Slash Commands & Mentions
- Built-in \`/\` commands in \`.harness/commands/\`: \`/fix\`, \`/plan\`, \`/review\`, \`/test\`, \`/refactor\`, \`/explain\`, \`/doc\`, \`/security\`, \`/changelog\`, \`/brag\`.
- \`@\` context mentions resolve files, git diffs, symbols, and attached skills (with hard per-turn context scoping when skills are attached in the composer).`,
  },
  {
    name: "automation",
    slug: "automation",
    title: "Background Automation & Scheduling Designer",
    category: "productivity",
    description:
      "Designs and creates recurring scheduled tasks, file-watch jobs, reminders, and event triggers in LightCode⁴. Use whenever the user asks to automate, schedule, watch files, or run a recurring background task.",
    body: `# LightCode⁴ Automation & Scheduling Workflow

Follow this workflow when the user wants to run a task on a schedule, on file changes, or on workspace events.

## 1. Clarify the Automation Spec
Identify four essentials (ask only if genuinely ambiguous):
1. **Trigger type**:
   - **Cron / Interval** (e.g. every morning at 09:00, every 15 minutes)
   - **File Watch** (debounce changes under a target directory)
   - **One-shot Reminder** (fire back into the active chat session at a specific time)
   - **Event Trigger** (on git commit, test failure, PR update, or custom workspace event)
2. **Action**: Shell command, agent prompt run, or notification/reminder.
3. **Scope & Safety**: Workspace directory, read-only vs mutating permissions, and failure notification behavior.
4. **Output**: Where results should land (chat session, artifact, log file, or desktop notification).

## 2. Choose the Right LightCode⁴ Primitive
- **File-watch / Command jobs**: Use \`AutomationEngine\` (\`lightcode watch "<cmd>"\` or Automations view \`/api/automations\`).
- **Chat reminders**: Use \`ReminderStore\` / reminder tools (\`schedule_reminder\`, \`list_reminders\`, \`cancel_reminder\`).
- **Event-driven workflows**: Use \`EventTriggerStore\` and \`MacroStore\` (\`/api/triggers\`, \`/api/macros\`).

## 3. Validate Before Enabling
- Test the underlying command or prompt once manually before registering a recurring loop.
- Always set sensible debounce intervals (>= 800ms) for file watchers and avoid recursive write loops (never watch the folder the job writes logs into).
- Summarize the exact schedule, target command/prompt, and how to pause or delete it.`,
  },
  {
    name: "generative-ui",
    slug: "generative-ui",
    title: "Generative UI & Interactive Artifacts",
    category: "creative",
    description:
      "Renders rich interactive HTML widgets, Mermaid architecture diagrams, ECharts data visualizations, and KaTeX math inline or as standalone Live Artifacts. Use whenever visual diagrams, charts, or interactive controls communicate better than plain text.",
    body: `# Generative UI & Live Artifacts Workflow

Use this workflow when visual output, interactive tools, or charts will make the answer dramatically clearer than raw text.

## 1. Pick the Best Visual Medium
- **Interactive HTML/CSS/JS Widget**: Use the \`create_artifact\` tool (\`type: "html"\`) for calculators, interactive explainers, simulators, mockups, and dashboards. Artifacts are persisted in \`ArtifactStore\` with version history, KV storage, and shareable \`/shared/:id\` previews.
- **Data Visualizations**: Use LightCode⁴'s offline **ECharts** library (\`/vendor/echarts.min.js\`) or the \`render_chart\` tool for bar, line, scatter, heatmap, treemap, and gauge charts.
- **Architecture & Flow Diagrams**: Use fenced \`\`\`mermaid\`\`\` blocks (flowcharts, sequence diagrams, state diagrams, ER diagrams, class diagrams). Always quote node labels containing parentheses or brackets.
- **Equations**: Use KaTeX math (\`$...$\` inline, \`$$...$$\` display) for multi-term formulas; escape literal dollar signs as \`\\$\`.

## 2. Design Standards for HTML Artifacts
- **100% Self-Contained & Offline-Ready**: Prefer local \`/vendor/*\` assets or inline SVG/CSS/JS; never rely on fragile external CDNs.
- **Responsive & Theme-Clean**: Respect viewport sizing, high contrast, clean spacing, readable typography, and zero horizontal overflow.
- **Interactive First**: Add meaningful controls (sliders, filters, toggles, live readout) rather than static tables whenever the user is exploring parameters or tradeoffs.
- **Verify**: After creating an HTML artifact, confirm there are no syntax/runtime errors and point the user to the Live Artifact preview bar.`,
  },
  {
    name: "migrate-agent-settings",
    slug: "migrate-agent-settings",
    title: "Migrate Agent Settings into LightCode⁴",
    category: "platform",
    description:
      "Imports and migrates MCP servers, skills, slash commands, custom subagents, and instruction files from Claude Code, Cursor, Codex, or Gemini CLI into LightCode⁴. Use whenever the user wants to bring over or import configs from another coding agent.",
    body: `# Migrate Agent Settings into LightCode⁴

Use this workflow when importing an existing setup from Claude Code, Cursor, Codex, or Gemini CLI into LightCode⁴.

## 1. Inventory Source Configurations (Read-Only First)
Check common locations (workspace + \`~\`):
- **Claude Code**: \`CLAUDE.md\`, \`.claude/settings.json\`, \`.claude/commands/*.md\`, \`.claude/skills/*/SKILL.md\`, \`.claude/agents/*.md\`, \`~/.claude.json\` (MCP servers).
- **Cursor**: \`.cursorrules\`, \`.cursor/rules/*.mdc\`, \`.cursor/mcp.json\`.
- **Codex / Agents Standard**: \`AGENTS.md\`, \`.agents/skills/*/SKILL.md\`.
- **Gemini CLI**: \`GEMINI.md\`, \`.gemini/settings.json\`, \`.gemini/skills/*/SKILL.md\`.

## 2. Map Cleanly to LightCode⁴ Equivalents
- **Instruction files** (\`CLAUDE.md\`, \`AGENTS.md\`, \`.cursorrules\`, \`GEMINI.md\`) → consolidate into \`HARNESS.md\` or modular \`.harness/rules/*.md\` (LightCode⁴ also reads \`CLAUDE.md\` directly).
- **Skills** → copy/convert into \`.harness/skills/<slug>/SKILL.md\` with valid YAML frontmatter (\`name\` + trigger-first \`description\`).
- **Slash Commands** → convert into \`.harness/commands/<name>.md\`.
- **MCP Servers** → merge into \`mcpServers\` inside \`harness.config.json\`, replacing hardcoded API keys with \`\${ENV_VAR}\` references.
- **Custom Subagents** → preserve under \`.claude/agents/\` (natively discovered by LightCode⁴).

## 3. Safety & Verification
- **Never copy raw secrets** into tracked project files; warn the user which env vars to export or store in Provider Keys.
- Never delete the user's original tool configs; copy/import non-destructively.
- Finish with a concise migration summary table and verify via \`GET /api/skills/index\` and \`harness.config.json\` parse check.`,
  },
  {
    name: "migrate-workflows",
    slug: "migrate-workflows",
    title: "Migrate Legacy Workflows to SKILL.md",
    category: "platform",
    description:
      "Scans legacy workflow markdown files across workspace and global directories, converts them into modern 3-level progressive-disclosure SKILL.md bundles, and safely archives old files. Use whenever the user asks to migrate legacy workflows to skills.",
    body: `# Migrate Legacy Workflows to Modern SKILL.md Skills

Use this workflow when upgrading legacy \`.workflows/\`, \`.agent/workflows/\`, or standalone prompt markdown files into LightCode⁴ skills.

## 1. Discover Legacy Workflow Files
Scan (read-only) for legacy workflow directories such as:
- \`.agent/workflows/*.md\`, \`.harness/workflows/*.md\`, \`workflows/*.md\`, or user-specified folders.
List each candidate file with its slug, line count, and inferred trigger purpose.

## 2. Convert to Progressive-Disclosure Skill Bundles
For each workflow file:
1. Create \`.harness/skills/<slug>/SKILL.md\`.
2. Add clean YAML frontmatter:
   \`\`\`yaml
   ---
   name: <slug>
   description: <Concise summary>. Use whenever the user asks to <trigger condition>.
   ---
   \`\`\`
3. Keep \`SKILL.md\` focused on the core step-by-step workflow (< 500 lines). If the legacy workflow contains large templates, schemas, or static tables, split them into \`.harness/skills/<slug>/references/\`.
4. Extract reusable shell/Python snippets into \`.harness/skills/<slug>/scripts/\` if appropriate.

## 3. Safe Archival & Verification
- Archive (never permanently delete) superseded workflow files into \`.harness/_archived_workflows/\` or move via safe \`delete_file\` (\`_to_delete/\`) only after confirming the new \`SKILL.md\` parses cleanly.
- Call \`invalidateSkillIndexCache\` / check \`GET /api/skills/index\` to verify every migrated skill reports \`Lean ✓\`.`,
  },
  {
    name: "plugin",
    slug: "plugin",
    title: "LightCode⁴ Plugins, Extensions & Portable Bundles",
    category: "platform",
    description:
      "Installs, enables, disables, and authors LightCode⁴ plugins, UI panel extensions, and portable customization bundles. Use whenever the user wants to manage plugins or package customizations into a reusable plugin.",
    body: `# LightCode⁴ Plugins & Portable Bundles Workflow

Use this workflow when installing, managing, or authoring LightCode⁴ plugins and extensions.

## 1. Managing Existing Plugins & Marketplace Packs
- **Marketplace Skills & Connectors**: Browse or install via the Skills / Marketplace UI (\`GALLERY_SKILLS\`, \`GALLERY_CONNECTORS\`, ecosystem packs like REA, Remotion, superpowers).
- **Portable Bundles**: Export/import complete workspace customization sets (skills, rules, playbooks, macros, triggers, panel extensions) via \`PortableBundle\` (\`/api/bundles/export\`, \`/api/bundles/import\`).
- **UI Panel Extensions**: Register custom sidebar/drawer panels using the **Panel Extension SDK** (\`PanelExtensionStore\`, \`/api/extensions\`).

## 2. Authoring a New LightCode⁴ Plugin Package
Structure a clean, self-contained bundle with:
- \`manifest.json\` — \`id\`, \`name\`, \`version\`, \`description\`, declared \`skills\`, \`commands\`, \`mcpServers\`, \`panels\`, and \`hooks\`.
- \`skills/<slug>/SKILL.md\` — Progressive-disclosure skill definitions with trigger-first descriptions.
- \`commands/<name>.md\` — Slash command templates.
- \`panels/<panel>.html\` — Optional self-contained UI extension panel.

## 3. Verification
- Validate JSON/YAML manifests, confirm zero hardcoded secrets, test installing into a clean workspace, and verify clean uninstall leaves no orphan files.`,
  },
  {
    name: "swarm",
    slug: "swarm",
    title: "Multi-Agent Swarm Coordination",
    category: "orchestration",
    description:
      "Runs parallel multi-agent swarms collaborating through a shared board and isolated git worktrees via SwarmCoordinator and MissionControlManager. Use whenever a task splits cleanly into parallel independent tracks or needs independent peer verification.",
    body: `# Multi-Agent Swarm Coordination Workflow

Use this workflow when a large task benefits from parallel workers or an independent reviewer/verifier.

## 1. Decide Whether a Swarm Fits
- **Good fit**: Independent modules/files to edit in parallel, parallel research + implementation + verification, or multi-repo tasks in **Mission Control**.
- **Skip swarm**: Small single-file edits or tightly sequential steps where one agent is faster and cleaner.

## 2. Partition Ownership & Workspaces
- Assign **disjoint file ownership** to every worker so two authors never conflict on the same file.
- Use isolated **git worktrees** (\`worktree\` subagent / Mission Control workspace isolation) for concurrent authors; use read-only \`explore\` / \`plan\` subagents for researchers and verifiers.
- Write concrete briefs for each worker specifying:
  1. Exact scope & owned files/directories.
  2. Explicit "done" criteria (tests/checks to run).
  3. Expected board handoff format for downstream waves.

## 3. Wave Execution & Landing
- **Wave 1**: Parallel research / implementation workers execute via \`SwarmCoordinator\` (\`lightcode swarm "<goal>"\`) or \`spawn_subagent\`.
- **Wave 2**: Synthesizer / verifier reads Wave 1 board outputs, integrates changes, resolves any edge conflicts, and runs the full test suite before reporting done.
- Clean up temporary worktrees once changes are merged and verified.`,
  },
  {
    name: "swarm-monitor",
    slug: "swarm-monitor",
    title: "Swarm Stall Detector & Recovery Monitor",
    category: "orchestration",
    description:
      "Dedicated monitor workflow for checking whether an active multi-agent swarm or background job set has stalled and unsticking the responsible worker. Use when acting strictly as a swarm monitor or diagnosing stalled parallel agents.",
    body: `# Swarm Monitor Protocol

Follow this concise protocol only when monitoring an active swarm or diagnosing stalled Mission Control workers.

## 1. Check Live Swarm State
Inspect:
- Active workers and their states (\`working\`, \`waiting\`, \`paused\`, \`failed\`, \`done\`).
- Background processes (\`bg_monitor\`) and pending tool approval queues (\`/api/companion/state\`).
- Recent board messages and file modification timestamps.

## 2. Diagnose Before Nudging
Classify any apparent stall accurately:
- **Healthy wait**: Worker is actively running a long compile/test/upload with advancing output — do **not** interrupt.
- **Approval gate**: Worker is blocked waiting for a user permission approval — surface the exact pending approval cleanly to the coordinator/user.
- **Dependency deadlock**: Worker A is waiting on Worker B's artifact/output while Worker B is idle — nudge only the single blocking worker with the exact missing deliverable.
- **Crash / silent exit**: Inspect the worker's last log lines and report the concrete error + recommended recovery action.

## 3. Minimal Intervention Rule
Call on only the one member (or coordinator) who can unstick progress, include the exact blocker and next step, and avoid noisy repeated pings.`,
  },
  {
    name: "ui-panel-navigation",
    slug: "ui-panel-navigation",
    title: "LightCode⁴ UI Panel Navigation",
    category: "ui",
    description:
      "Discovers relevant LightCode⁴ built-in views, right-drawer panels, and UI extension panels for the current task and surfaces clear one-click navigation cues in chat. Use whenever opening a LightCode⁴ panel will directly help the user.",
    body: `# LightCode⁴ UI Panel Navigation

Use this workflow to guide the user directly to the right LightCode⁴ view or side-drawer panel when it helps with their current task.

## 1. Built-in Right-Drawer Panels (Side Pane)
- **Terminal** (\`openDrawer("terminal")\`): Interactive PTY shell for running workspace commands, git operations, and builds.
- **Browser** (\`openDrawer("browser")\`): Live preview of local dev servers (\`localhost:PORT\`) and web inspection with actuation rules.
- **Target Audit** (\`openDrawer("target")\` / Command Palette \`T\` / topbar shield button): Scope-gated defensive web target audit workbench (endpoint inventory, redacted request replay, header/cookie/stack audit, AuthZ matrix, input-sink map).

## 2. Main Navigation Views & Floating Surfaces
- **Floating Overview Orb**: Live token/context breakdown, active model, git branch, changed files, and collapsible **Session Tasks** board.
- **Models**: Local Models inventory (Ollama, LM Studio, GGUF), live server health, benchmarks, per-model settings, and cloud fallback routing.
- **Skills & Marketplace**: Level-1 Progressive Disclosure skill index, built-in & custom skills, MCP connectors, and candidate promoter.
- **Mission Control**: Parallel multi-workspace agent orchestration with pause/resume/guidance.
- **Cyber Security**: Static audit, finding lifecycle + SARIF export, secret deep-scan, SCA/licenses, Surface & STRIDE + raw config inventory, LLM guardrails, and local REA inspector.
- **Artifacts / Pop-Out / Companion**: Persistent versioned artifacts, \`/popout?session=<id>\`, and \`/companion\`.

## 3. Custom Panel Extensions
Check \`PanelExtensionStore\` (\`/api/extensions\`) for any user-installed UI panels relevant to the task and mention them by exact panel title when helpful.`,
  },
];

export function getBuiltinSkill(nameOrSlug: string): BuiltinSkillDefinition | undefined {
  const q = nameOrSlug.trim().toLowerCase();
  return BUILTIN_SKILLS.find((s) => s.name.toLowerCase() === q || s.slug === q);
}
