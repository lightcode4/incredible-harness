# LightCode⁴ — Feature Gap Review vs. the Doubao Agent Platform

Date: 2026-12-10
Scope reviewed: `src/agent/**` (harness, tools, providers, skills, memory, permissions, subagent/swarm/team, security suite), `src/ui/server.ts` (381 routes), `desktop/`, `lightcode4/` (Python), `tests/run.ts`, `harness.config.json`, docs.
Method: read the actual implementation, not the marketing README. "Mine" = the agent platform this assistant runs on (single user-facing MainAgent → OrganizerAgent → sub-agents, deferred tool loading, skills-as-SKILL.md, connectors, multi-environment execution, layered permission/policy, artifacts & rich-media cards, long-term + daily memory with citations, cron/event jobs).

---

## 0. Verdict in one paragraph

LightCode⁴ is **unusually strong** on three axes most harnesses botch: crash-resilient state (4-layer memory, fsync'd JSONL journal, SQLite workspace DB, `STATE.md` resumability), local-model plumbing (GGUF downloader with 8× resumable ranges, llama.cpp runtime, vision bridge for text-only models), and provider breadth with automatic fallback. It is **weakest exactly where a product becomes trustworthy**: orchestration is three competing half-systems (subagent / swarm / team) with no durable task graph, the context engine trades correctness for tuning constants (char/4 token math, blunt `slice()` truncation), and security posture is inverted — the default config disables the guard (`securityGuard: false`) while shipping 200+ offensive-cyber routes and LAN-exposed team invites without an auth gate. The 10,851-line `server.ts` monolith is the structural bottleneck behind most UI/route-level issues.

---

## 1. Orchestration & delegation

**What you have**
- `subagent.ts`: `spawn_subagent` with `explore` / `plan` / `general-purpose` / `fork` presets, optional git-worktree isolation, `maxDepth` 2.
- `swarm.ts`: separate `SwarmCoordinator` with DAG (`dependsOn`) + shared message board.
- `team.ts`: roles/invites/presence/tasks — human collaboration, orthogonal to agents.
- `missions.json` is empty → the "mission/squad" concept is scaffolding, not shipped.

**How it's handled:** Delegation returns a flat text report to the parent. The child is a fresh `AgentHarness` with budget defaults; there is no ID handed back to the UI, no way to watch a running child, no way to cancel one child without killing the run.

**What's genuinely missing vs. mine**
1. **Durable task graph.** No task record (id, parent, status, artifacts, blockedBy) that survives restart — mine has explicit task creation/status/blocking and progress snapshots.
2. **Addressable, persistent sub-agents.** No agent identity/workspace, so you can't message a running sub-agent mid-flight with a correction, and can't resume one.
3. **Cascade semantics.** No "cancel this subtree and keep siblings" — abort is per-run `AbortSignal`.
4. **Structured handoff.** Child returns prose; no schema (files touched, decisions, open questions, confidence), so parent re-derives context.
5. **Budget accounting per subtree.** Parent's token/spend cap doesn't aggregate children reliably; swarm workers each carry their own default caps.
6. **Three overlapping abstractions** (`spawn_subagent` vs `swarm` vs `missions`) with no stated precedence — a maintenance and UX tax.

**Improvements**
- Collapse swarm into `spawn_subagent` as `mode: "swarm"`; make `team` strictly human-only.
- Give every delegated agent an id + workspace dir + `.harness/agents/<id>/` status file; expose list/get/cancel/message endpoints.
- Add `TaskItem` graph (you already parse `tasks.md` in crash-memory — wire it to orchestration).
- Define a `SubagentReport` JSON contract and require it instead of free text.

---

## 2. Context engineering

**What you have:** `harness.ts` retry ladder (`maxRetries=4`), overflow-driven emergency compaction with scaling factors, `context.compact(budget)`, cache-token accounting.

**How it's handled:** Token math is `length / 4`; system prompt truncated by `slice(0, 96_000)` with a marker; all tool specs are re-serialized and sent every turn; skill routing injects directives into the system prompt string.

**Missing vs. mine**
- **Deferred tool loading.** Mine loads tool schemas on demand (`tool_search`). You send `this.tools.toProviderSpecs()` every turn — as gallery/skill tools accumulate, prompt overhead grows unbounded. This is the single biggest token leak.
- **Real tokenization.** `len/4` is wrong for CJK (2–3× under), code, and emoji; it causes both over-compaction and context overflows.
- **Block-level budget with priority.** `slice()` can cut mid-instruction and silently drop hard constraints. Mine keeps addressable sections and evicts low-priority ones.
- **Compaction as retrievable memory.** You discard old turns; mine summarizes into a searchable memory so it can be recalled later.
- **No working-set/pinning** (which files/symbols are "hot" this turn).

**Improvements:** per-provider tokenizer (`tiktoken`/`@anthropic-ai/tokenizer`); section registry with weights + eviction; `tool_search`-style lazy schema fetch; write compaction summaries to `.harness/memory` with embeddings.

---

## 3. Tool layer

**What you have:** ~32 built-ins incl. file ops, `shell`, `web_search`/`fetch_url`, `read_pdf`/`read_document`, notebook, media (`ffmpeg`), `generate_image`, `create_chart`, `create_artifact`, `deep_research`, `map_places`, `spawn_subagent`, `swarm`, `automation`, `plugin`.

**Missing / weak**
- **Duplicates:** `shell` vs `run_shell`, `list_files` vs `list_dir` — two names, one capability; the model must guess.
- **No result-size governance.** No truncation + disk-spill policy (mine spills large outputs to files). A single `grep` on a big repo can blow the window.
- **Error contract is ad-hoc** (`{ ok, error }` in places, thrown elsewhere). Missing machine-readable codes/retryability.
- **No dry-run / idempotency keys** for mutating tools (write/edit/delete).
- **Annotation gaps:** `readOnly`/`dangerous` flags are inconsistent across the catalog, which undermines the permission engine below.

**Improvements:** unify names; add a central `ToolExecutionPolicy` wrapping every call (size cap → spill, timeout, kill-tree on shell); standardize `ToolError { code, retryable, hint }`; require `readOnly`/`dangerous` on every definition (lint at startup).

---

## 4. Skills

**What you have:** `skill-router.ts` (score → candidate log → promotion), progressive prompt sections (`buildProgressiveSkillPromptSection`), `expandSkill`, reference-file reader, **script execution** (`runSkillScriptFile`), metadata lint, scope filter, gallery/marketplace install, `skills/<id>/SKILL.md` layout.

This is genuinely close to mine and in one respect ahead: you have explicit candidate/promotion telemetry.

**Missing vs. mine**
- **Trust/supply chain:** gallery install runs third-party `SKILL.md` + scripts. No signature, no pinning, no review diff.
- **Runtime confinement:** `runSkillScriptFile` — confirm it has timeout + FS jail + no-network mode. Skill scripts are untrusted code by definition.
- **Versioning + rollback** of installed skills; dependency between skills.
- **Skill-level eval** to prove a skill actually improves outcomes.

**Improvements:** sign marketplace bundles; execute skill scripts in a subprocess with `timeout`, cwd jail, env allowlist; add `skill.lock` with hashes; add `/api/skills/eval`.

---

## 5. Memory & state (your strongest area)

**What you have:** 4-layer `crash-memory.ts`, `appendJsonlFsync`, `writeFileAtomic`, `WorkspaceStateDb` (sqlite, WAL), `STATE.md`/`tasks.md` round-trip parse/render, memory ledger, change journal, autosave, decisions recall, cross-chat search, RAG index.

**What's still missing vs. mine**
1. **Semantic recall with provenance.** You have RAG plumbing but the agent loop doesn't *cite* memory. Mine returns memory with addresses so claims are auditable.
2. **Consolidation & forgetting.** No decay/merge; the ledger grows monotonically.
3. **Precedence rules.** No explicit "current instruction beats remembered preference" resolution.
4. **Scoping split.** Everything is workspace-scoped; user-level preferences that should follow the person across repos have no home.

**Improvements:** add `memory_type` (preference | task | daily | workspace) with scope; embed + rank on recall; write a "what changed" diff into the journal on consolidation; attach citation ids to recalled facts.

---

## 6. Permissions & safety (the biggest risk)

**What you have:** `PermissionEngine` with `allowAll` / `readOnly` / `interactive` presets, `dangerous`/`readOnly` per-tool, plan-mode gate that blocks mutators, `approvalPrompter` hook, `/api/approve`.

**Problems found**
- **`harness.config.json` ships `securityGuard: false`**, `remotePermission: "turbo"`, `localPermission: "default"`, `planReviewPolicy: "always_ask"`. Guard off + turbo remote = the risky combination.
- **LAN exposure with weak auth:** team invites mint URLs on the machine's LAN IP with only an invite token (`server.ts:~2365`). No session auth, no rate limit, no Origin/CSRF check on mutating routes (the server does bind `127.0.0.1` by default — good — but team/relay paths punch out).
- **Offensive tooling reachable over HTTP:** `/api/cyber/c2`, `/wireless/deauth`, `/wireless/evil-twin`, `/bruter`, `/payload`, `/jailbreak`, `/lab/*` — a local-process or LAN attacker with a browser can drive them. `securityGuard:false` means nothing stands between a prompt-injected page and these.
- **No approval audit trail** (who approved what, signed, timestamped, tamper-evident).
- **Prompt-injection surface:** web fetch + browser automation + agent loop + these tools = a classic exfil/abuse chain if the guard is off.

**Missing vs. mine:** layered policy (device vs. computer, sandbox scope vs. escalated), mandatory approval flow with no-bypass rule, content-safety classifier on inputs, capability tokens per route, egress allowlist enforcement, separation of "authorized security work" behind an explicit signed scope attestation (you have a Scope Gate — enforce it *in front of* offensive endpoints, not adjacent to them).

**Improvements (do these first)**
1. Default `securityGuard: true`; make `turbo` opt-in per session with a typed confirmation.
2. Token auth on every `/api/*` mutation + strict `Origin` check; bind strictly `127.0.0.1` unless `--lan` is passed with explicit consent.
3. Gate all `/api/cyber/*` offensive routes behind a signed, per-target scope file + a legal acknowledgment; refuse otherwise (fail-closed).
4. Signed, append-only approval ledger.

---

## 7. Providers & local models

**Strong:** `registry.ts` (862 lines) fallback, `openai`/`anthropic`/`gemini`/`local`/`llamacpp` runtimes, `downloader.ts` 8× resumable, vision bridge, cost estimate, routing stats, perf probe, Ollama import.

**Missing:** static capability manifests (context window, tool-call support, vision, JSON mode) — currently regex/heuristic; circuit-breaker state not persisted (a dead provider is retried eagerly after restart); cost tables approximate; no Anthropic prompt-caching strategy beyond tracking cache tokens.

**Improvements:** per-model `capabilities.json`; persisted breaker with exponential backoff; real price tables with date-stamped versions; cache-control placement for Anthropic.

---

## 8. Security workbench

You have a genuinely deep defensive suite (SAST, secret scanning, dependency hygiene, JWT, 24-class taxonomy, triage gate, scope gate, BugHunter review map) — this beats most competitors. But it is **entangled with offense** (`cyber-ops.ts` 2,360 lines includes C2/evil-twin/deauth/bruter), which contradicts `lightcode4.md`'s "strictly defensive" constraint and expands liability and attack surface.

**Improvement:** split into `security/defense` (default-on) and `security/lab` (explicit, scoped, gated, audit-logged) packages; enforce the Scope Gate at the HTTP layer; make `lightcode4.md`'s defensive-only rule a runtime check, not a doc.

---

## 9. UI / UX & delivery

**What you have:** single-file `dashboard.html`, SSE streaming (`/api/*/stream`), integrated browser + terminal (xterm), Plan Canvas, gallery, artifacts, OpenUI, Mermaid/KaTeX/ECharts.

**Structural issue:** `server.ts` is **10,851 lines** with 381 routes — routing, business logic, and HTML string generation in one file. This is why feature work is slow and regressions are likely.

**Missing vs. mine**
- **Structured artifact delivery** (mine: `present_files` + typed cards; you embed in dashboard only) — no portable links, no artifact versioning/diff.
- **Citations/provenance in-answer** for web claims.
- **Accessibility, i18n, responsive layout, keyboard nav, error boundaries.**
- **Componentization** (no build step for the dashboard; one giant HTML string).

**Improvements:** split server into routers (`routes/{chat,models,security,team,...}.ts`) with a typed `Route` interface; extract dashboard into real components (Vite) or at least modular `<script type="module">` files; add artifact versioning + a `/api/artifacts/:id/versions` diff endpoint; add citation objects to chat messages.

---

## 10. Team / remote / relay

**What you have:** roles, invites, presence, tasks, relay pairing codes, GitHub collaboration, LAN invite URLs.
**Missing:** E2E encryption for relay, per-action authorization propagation, CRDT/locks for concurrent edits, audit of remote actions, rate limiting.
**Improvement:** pair-code → short-lived mutual TLS or signed session tokens; add per-route capability scopes tied to `TeamRole`; add conflict handling before multi-user editing ships.

---

## 11. Observability & evaluation

**Strong:** `verification-oracle.ts`, `showyourwork.ts` (provenance/tarball), custom evals + benchmark matrix, `usage.ts`, routing stats, diagnostics report, change journal.
**Missing:** distributed tracing (spans across agent → tool → provider → subagent), per-subtree cost dashboards, deterministic session replay, CI regression gate on the eval matrix, flaky-test detection.
**Improvements:** OpenTelemetry spans with `session_id`/`agent_id`; store per-turn span tree; wire `benchmark` into CI with a pass threshold; add `harness replay <session>`.

---

## 12. Packaging & supply chain

**Strong:** installers for dmg/exe/AppImage/deb/rpm/pacman/tar.gz; compiled binary; Electron shell.
**Missing:** **code signing / notarization** (no `afterSign`/`notarize` in build config → Gatekeeper/SmartScreen friction and update-integrity gaps); **update signature verification**; **SBOM**; **reproducible builds**; **`npx -y <server>` MCP bootstrapping = remote code execution** on every start (see `harness.config.json` mcpServers).
**Improvements:** configure `electron-builder` notarization + Windows signing; verify signed update manifests; pin MCP servers to exact versions with integrity hashes (no `-y` floating); emit CycloneDX SBOM in CI.

---

## 13. Testing

`tests/run.ts` is 6,718 lines in one file; Python tests exist. Coverage across 57k TS lines + 381 routes is structurally thin — no per-module unit tests, no HTTP contract tests, no e2e beyond ad-hoc checks, and security tooling is largely untested. Claimed "177+ tests" is real but concentrated in one file.
**Improvements:** split into per-module `*.test.ts`; add route contract tests (supertest-style against the real server); add golden-file tests for security scanners; add coverage gate.

---

## 14. Hygiene / correctness smells

- Root has `_cyber_patch2.ts`, `_test_recon_tmp.ts`, `_to_delete/` — leftover scratch in a release repo.
- `missions.json: []` but `/api/missions/*` routes and UI exist → dead surface.
- Three planning systems: `planMode` + `pendingPlan` + `plan-canvas.ts`.
- Config defaults insecure (see §6).
- `STATE.md` shows a failed `generate_image` (no key) followed by a "success" — error surfaces are unclear to the user.

---

## Prioritized improvement list

### P0 — do before the next public release
1. Flip defaults safe: `securityGuard: true`, `remotePermission: "default"`, `turbo` explicit.
2. Auth + Origin/CSRF on all mutating `/api/*`; keep `127.0.0.1` unless `--lan`.
3. Fail-closed Scope Gate in front of every `/api/cyber/*` offensive route; split defense vs. lab packages.
4. Code-sign/notarize all installers; sign updates.
5. Replace `len/4` + `slice()` with a real tokenizer and priority-based section eviction.
6. Lazy-load tool schemas (kill the every-turn `toProviderSpecs` overhead).

### P1 — next quarter
7. Durable task graph + addressable sub-agents (list/get/cancel/message) + structured `SubagentReport`.
8. Split `server.ts` into routers; extract the dashboard into real components.
9. Tool result size governance (truncate → spill) + unified tool names + `ToolError` contract.
10. Memory: types/scopes, embedding recall with citations, consolidation/decay.
11. Skill supply chain: signing, `skill.lock`, sandboxed script exec, skill eval.
12. Artifact versioning + portable delivery links + in-answer citations.

### P2 — maturity
13. OTel tracing, deterministic replay, CI eval gate.
14. Team: E2E relay encryption, RBAC per route, conflict handling.
15. Provider capability manifests, persisted circuit breakers, real cost tables.
16. Split `tests/run.ts` into module tests + HTTP contract tests + coverage gate.
17. Clean scratch files and dead routes (`missions`, `_to_delete`).

---

## Where you're already ahead of me
- Crash-resilient resumable sessions (fsync journal + SQLite + `STATE.md`) — production-grade.
- Local GGUF downloader with byte-exact 8× resume.
- Vision bridge letting text-only models "see" images.
- Depth of the defensive security suite and the eval/benchmark matrix.
- Multi-distro packaging breadth.

Keep those; the gaps above are about turning a powerful lab into a product you can sign, audit, and hand to someone else.
