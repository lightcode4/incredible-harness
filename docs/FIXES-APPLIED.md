# Fixes applied — token budgeting, tool governance, request hardening

This change set implements the P0 items from `docs/FEATURE-GAP-REVIEW.md` that can live in code. Each item lists the file(s) touched and how to verify it.

## 1. Secure defaults

- `harness.config.json`: `securityGuard` → `true`, `remotePermission` → `"default"`, added `"labEnabled": false`.
- `src/agent/config.ts`: `createDefaultConfig()` now emits `securityGuard: true` and `labEnabled: false`; `HarnessConfig` gained `labEnabled?: boolean`.

**Why:** the previous defaults shipped the guard off while allowing turbo remote permission — the exact combination that turns a prompt-injected page into a shell.

## 2. CJK/code-aware token budgeting

New `src/agent/tokenizer.ts`:

- `estimateTextTokens` charges CJK ≈ 1 token/char (not 1 token per 4 chars) and Latin ≈ 1/3.8.
- `estimateJsonTokens` adds structural overhead for tool schemas/args.
- `trimTextToTokens` cuts at paragraph → line → sentence boundaries and appends a marker, instead of `slice(0, N)` slicing mid-instruction.

New `src/agent/prompt-budget.ts`:

- `fitPromptSections` composes the system prompt from prioritized sections; optional/low-priority sections are evicted first, core/safety sections are never dropped.

Wired:

- `src/agent/context.ts` — `estimateTokens` delegates to the new estimator; image attachments are charged a capped vision cost instead of their base64 length.
- `src/agent/harness.ts` — system prompt is composed through `fitPromptSections` (core / plan-mode / approval / skill-directive), overhead math uses the tokenizer, and the retry path trims by tokens, not chars.

## 3. Deferred tool schemas + `tool_search`

- `src/agent/tools/registry.ts` — `markDeferred`, `activate`, `isDeferred`, `listDeferred`, `searchTools`; `toProviderSpecs()` omits deferred tools until activated; `clone()` preserves deferred/activated state.
- `src/agent/tools/tool-search.ts` — `tool_search` builtin + `DEFAULT_DEFERRED_TOOLS` (swarm, automation, plugin, deep_research, map_places, create_chart, upload_cloud_file, read_archive, analyze_media, notebook_*).
- `src/agent/harness.ts` — `installToolSearch(this.tools)` runs in every harness constructor (main, subagent, mission control, CLI, server), so prompt overhead no longer grows with catalog size.

**Behavior:** rare tools remain executable; they are just hidden from the model until it calls `tool_search` ("draw a chart" → schema for `create_chart` appears next turn).

## 4. Tool output governance + error contract

- `ToolRegistry` now takes `{ maxOutputTokens?, spillDir? }` (default 5,000 tokens).
- Results above the budget keep a 70% head / 22% tail preview, are written verbatim to `<workspace>/.harness/tool-output/<ts>-<tool>.txt`, and return `metadata.spillPath`. The agent can re-read selectively with `read_file`.
- Errors now carry `metadata.code` (`INVALID_ARGS` / `TIMEOUT` / `TOOL_ERROR`) and `retryable` / `hint`.

## 5. HTTP request hardening

New `src/ui/request-guard.ts`, invoked at the top of the server handler in `src/ui/server.ts`:

1. **Host allowlist** when bound to loopback — blocks DNS rebinding (`Host: evil.com`).
2. **Origin allowlist** on mutating requests — blocks cross-site form/fetch CSRF; requires a loopback origin on the same port.
3. **Optional API token** — set `LIGHTCODE_API_TOKEN` to require `X-LightCode-Token` on every mutating call.
4. **Offensive-lab gate** — `/api/cyber/*` offense routes (c2, bruter, dirfuzz, payload, wifi/wireless, lab, osint, cloud-enum, port/smb/snmp-scan, env exec/hashcrack) return 403 unless:
   - `labEnabled: true` in `harness.config.json`, **and**
   - `.harness/security-scope.json` has non-expired entries **and** `"attested": true`.

   Defense-only scanners (`/api/cyber/sast`, `deps-check`, `secrets`, …) are unaffected.

## 6. Test fixes

- `tests/run.ts` now quotes `process.execPath` in shell commands (workspace paths with spaces broke `bg_monitor` and the edit/run_shell loop).
- Added group **“Token Budget, Deferred Tools & Request Guard”** (6 tests) covering the estimator, trimming, section eviction, deferred activation, output spill, and guard decisions.

## 7. Python bridge bug (was the last failing test)

`src/modules/cyber-python.ts`:

- `resolvePython()` used `require("node:child_process")` inside an ESM module — undefined under Node ESM and under the test runner. Replaced with a static `spawnSync` import.
- Helper scripts are now resolved from the package root (`scripts/cyber/*.py`) with the workspace as fallback, instead of `cwd` only. Previously every Python-backed tool failed whenever the process ran outside the repo root.

This is what made the JWT analyzer test (and every `*_assist.py` route) unreliable.

## 8. Durable agent tree + dependency-aware task graph (P1)

**`src/agent/agent-registry.ts` (new)**

- Every delegated agent gets an id (`sa_xxxxxxxx`) and a record under `.harness/agents/<id>.json`, indexed by `.harness/agents/index.json` (atomic writes).
- Records persist: parent, root, role, type, task, status (`queued/running/completed/error/cancelled`), turns, tool counts, files touched, usage, output, error, and queued messages.
- **Crash reconciliation:** on load, any `running`/`queued` record is marked `error` with `interrupted by process restart` — no zombie agents.
- **Cancel cascade:** `cancel(id)` aborts the agent's `AbortController` and every descendant's, marking them `cancelled`.
- **Mid-run instructions:** `postMessage` queues text; the child drains it in `beforeTurn` and injects it via `session.injectMessage`.
- One registry per workspace (shared by the tool and HTTP routes).

**`src/agent/subagent.ts`**

- `spawn_subagent` now registers the agent before it runs, passes its id into the child (`agentId`), reports progress per turn/tool, maps stop reasons to status, and returns a **structured `SubagentReport`** (`JSON`) instead of a prose blob.
- Cancelling the child through the registry aborts the run; worktree cleanup still happens in `finally`.

**`src/agent/tools/agent-control.ts` (new, always registered)**

- `agent_control` actions: `list` (filter by parent/status), `get`, `message`, `wait`, `cancel` (cascade default). This is what makes a running helper addressable instead of spawn-only.

**`src/agent/tasks.ts`**

- `TaskItem` now supports `parentId`, `blockedBy`, `owner`; helpers `isTaskBlocked`, `readyTasks`, `blockedTasks`, `topologicalTaskOrder`, `taskDescendants`.
- `task_write` accepts the graph fields and reports blocked tasks and what is ready now.

**`src/agent/harness.ts`**

- `agentId` option (propagated into tool contexts), `injectMessage()` for out-of-band instructions, and `agent_control` registered alongside `tool_search`.

**HTTP routes (`src/ui/server.ts`)**

- `GET /api/agents/managed?parentId=&status=` — list the tree
- `GET /api/agents/managed/:id` — record + report
- `POST /api/agents/managed/:id/message` — 409 unless the agent is running/queued
- `POST /api/agents/managed/:id/cancel` — cascade cancel

Naming note: these live under `/api/agents/managed` to avoid clashing with the existing `/api/agents` (custom `.claude/agents/*.md` definitions).

## Verification

```bash
node --experimental-strip-types tests/run.ts "Token Budget"    # 6/6
node --experimental-strip-types tests/run.ts "Durable Agent"   # 5/5
node --experimental-strip-types tests/run.ts                   # 190 passed, 0 failed
node_modules/.bin/tsc --noEmit -p tsconfig.json                # changed files: 0 errors
```

Live boot check (server on :4399): `/` → 200, `/api/status` → 200, `Host: evil.com` → 403 `BAD_HOST`, `POST /api/cyber/c2` → 403 `LAB_DISABLED`.
Managed-agent routes checked live on :4401: list → record, message → queued, get → record+report, cancel → `{cancelled:[id]}`.

## Intentionally not done here

- **Code signing / notarization** — needs an Apple Developer ID and Windows cert; add `afterSign` + `notarize` in `desktop/package.json` with real credentials.
- **Finishing the `server.ts` split** — started (see P2 below), not finished.
- **Removing scratch files** (`_cyber_patch2.ts`, `_test_recon_tmp.ts`, `_to_delete/`) — left untouched since they may be the user's active work.

## 9. Swarm on the same registry, fan-out caps, route extraction (P2)

**`src/agent/swarm.ts`**

- A swarm run is now a durable agent too: one `swarm` coordinator record plus one `swarm-worker` child per spec, all created before the run so queued work is visible.
- Workers inherit `rootId = coordinator`, so `agent_control list --rootId …` or `GET /api/agents/managed?parentId=…` shows the whole wave tree.
- Orchestration is cancellable: `run(goal, workers, { signal })`. Cancelling the coordinator through the registry aborts every worker (cascade), and workers that never started are finalized as `cancelled before start` instead of being dropped.
- Board + per-worker outcomes persist to `.harness/swarm/<coordinatorId>.json`, so a run stays inspectable after the process exits.
- Workers now honour mid-run steering: `beforeTurn` drains `registry.drainMessages()` into the worker context, same as delegated subagents.
- `swarm_start` / `swarm_done` events carry `coordinatorId` and each worker's `agentId`.

Call sites: `lc4 swarm` installs a `SIGINT` handler that aborts the run (Ctrl-C cancels cleanly instead of orphaning workers); `POST /api/swarm` aborts when the SSE client disconnects.

**`src/agent/subagent.ts`**

- Fan-out guard: `maxChildren` (default 8) live children per parent. Exceeding it returns an error with `metadata.code = MAX_CHILDREN` and a pointer to `agent_control` cancel, instead of silently spawning an unbounded tree.

**`src/ui/routes/managed-agents.ts` (new) — first extracted domain module**

- All `/api/agents/managed*` handling moved out of `server.ts` into a handler that returns `true` when it owns the request; `server.ts` dispatches with one `await`. This is the template for trimming the remaining monolith rather than a rewrite.

**Housekeeping**

- `.gitignore` now covers `.harness/agents/` and `.harness/swarm/` (runtime records, not source).

### Verification (P2)

```bash
node --experimental-strip-types tests/run.ts "Swarm on the registry"  # 3/3
node --experimental-strip-types tests/run.ts "SwarmCoordinator"       # 1/1 (pre-existing test still green)
node --experimental-strip-types tests/run.ts "subagent"               # 8/8
node --experimental-strip-types tests/run.ts                          # 193 passed, 0 failed
node_modules/.bin/tsc --noEmit -p tsconfig.json                       # swarm/subagent/registry/tasks/routes: 0 errors
```

Note on type checking: the repo is not type-clean today — `tsc` reports pre-existing errors in `browser.ts`, `gallery.ts`, `tests/run.ts` and others, and TypeScript 7 (the version npm now resolves by default) cannot see `@types/node` at all. Use `typescript@5.9` locally (`npm i --no-save typescript@5.9.2 @types/node@22`) and compare only the files you touched.

## 10. Attack-surface routes extracted, token estimates self-calibrating (P3)

**`src/ui/routes/attack-surface.ts` (new) — 95 handlers, ~940 lines**

- Every `/api/cyber/*` route (86), plus the `/api/bughunter/*` and `/api/plan-canvas/*` routes that sat inside the same span of `server.ts`, moved into one module; `server.ts` dispatches with a single `await handleAttackSurfaceRoutes(...)`.
- `server.ts`: **10,932 → 10,036 lines**; its type errors dropped **57 → 33** (the rest are unrelated).
- Keeping the attack surface in one file also puts every `SecurityScopeStore.assertOffensiveAllowed(...)` call in a single reviewable place.
- Caught during verification: the first cut silently swallowed `bughunter`/`plan-canvas` because they live inside the cyber span, and those routes started 404ing. The handler now declares exactly the three path prefixes it owns, and both suites were re-run against the real dashboard server.

**A real bug the extraction exposed**

- The `/api/cyber/lab/python/*` routes (webscan, exploitdb, msf, hashcracker, nmap, bug-bounty) referenced 24 helpers that were **never imported** — `webScanXss`, `nmapQuickScan`, `exploitDbSearch`, `hashcrackerAnalyze`, `labRun`, … Every one of those requests threw `ReferenceError: webScanXss is not defined` at runtime. This was hidden for months precisely because it lived in a 10k-line file that nobody type-checked end to end.
- Fixed by importing them: `webScan*`/`exploitDb*`/`bugBounty*`/`msf*`/`hashcracker*`/`nmap*` from `modules/cyber-python.ts`, `run as labRun` / `which as labWhich` from `agent/cyber-ops.ts`, `SecurityScopeStore` from `agent/security-suite.ts`.

**`src/agent/token-calibration.ts` (new) + `tokenizer.ts`**

- The estimator is now self-correcting: after each turn the harness compares `predictedInput` (system prompt + tool schemas + context estimate) with the provider's billed `usage.inputTokens` (cache reads subtracted) and nudges one multiplier with an EMA.
- The multiplier lives in `tokenizer.ts` (`setTokenCalibrationFactor` / `getTokenCalibrationFactor`, clamped to `[0.25, 4]`) so context compaction, prompt fitting and retry trimming all see the same corrected number.
- Persisted per workspace at `.harness/token-calibration.json` (`{ factor, samples, updatedAt, lastErrorRatio }`), loaded before the first budget decision.
- **Guards against poisoning itself:** observations under 200 predicted tokens are ignored (tiny prompts are dominated by framing), a single observation is clamped to `[0.4, 2.5]`, mock/stub/test providers are never learned from, and the factor is only applied globally after 3 samples.
- The write is awaited, not fire-and-forget: a late write raced workspace teardown and left half-created `.harness` directories (two eval tests failed on `ENOTEMPTY` until this was fixed).
- `lastErrorRatio` is kept so `cat .harness/token-calibration.json` shows how far off the static heuristic is for your model.

### Verification (P3)

```bash
node --experimental-strip-types tests/run.ts "Cyber routes module"      # 2/2
node --experimental-strip-types tests/run.ts "Token calibration"        # 2/2
node --experimental-strip-types tests/run.ts                           # 197 passed, 0 failed
node_modules/.bin/tsc --noEmit -p tsconfig.json                        # routes/*, token-calibration: 0 errors
```

Live check on a real dashboard (:4403): `/api/cyber/modules` → 200 (10 core + 27 extended), `/api/bughunter/state` → 200 `{ok:true}`, `/api/plan-canvas/list` → 200 `{ok:true}`, `/api/status` → 200; `POST /api/cyber/lab/python/webscan/bogus` → 403 (the lab gate now answers before the handler, so the previously-broken `ReferenceError` path is unreachable), `POST /api/cyber/c2` → 403 `LAB_DISABLED`.

## 11. Paying down `server.ts` type debt — and the bugs underneath it (P4)

`tsc` on `server.ts` started this round at **33 errors**. Ten are left; every one of the 23 fixed was a real defect, not a cosmetic annotation:

| Symptom in types | What it actually meant |
| --- | --- |
| `Cannot find name 'loadLocalModelPaths' / 'saveLocalModelPaths'` | Helpers were declared *inside one handler*, so the model-download path called them from another scope inside a `catch {}` — downloaded model folders were **never registered**. Moved to `src/agent/local-model-paths.ts`. |
| `Cannot find name 'OpenAICompatibleProvider'` | The `basalt` provider branch threw `ReferenceError` on every call. It now uses `OpenAIProvider`, which gained an optional `name` so the identity stays `"basalt"`. |
| `Cannot find name 'VectorCheckKind'`, `ApiProviderProtocol` not exported | Broken re-exports; now imported from `attack-vectors.ts` / `providers/registry.ts`. |
| `Property 'content' does not exist on 'SkillEntry'` | Custom workspace skills listed with `instructions: undefined` — the field is `body`. |
| `Property 'rebuild' does not exist on 'CodebaseIndex'` | Workspace import never reindexed the new repo. The method is `indexWorkspace()`. |
| `Property 'getState' does not exist on 'TeamStore'`, `authorId`/`body` | "Forward session to team" threw on every use; now `load()` + `postMessage({ memberId, kind: "handoff", text })`. |
| `Property 'history' does not exist on 'StoredArtifact'` | Artifact version diff read a non-existent array; the data is `versions`. |
| `Property 'enabled' / 'url' does not exist on 'McpServerConfig'` | The UI already wrote `enabled` and `url`, but the loader type ignored them — disabled servers were still launched and HTTP servers were mis-typed. `McpServerConfig` now models both, and disabled servers are skipped when the tool pool connects. |
| `Type '"automation"' is not assignable to activity kind` | Automations could not post activity entries; `"automation"` added to the union. |
| `preset.models` | Renamed field drift; now `suggestedModels`. |

Net: `server.ts` type errors **33 → 10**, plus `McpServerConfig`, `LocalServerStatus` and `SkillEntry` realities now reflected in their types.

The last 10 were closed in P5 (below), so `server.ts` is now clean.

### Verification (P4)

```bash
node_modules/.bin/tsc --noEmit -p tsconfig.json | grep -c "src/ui/server.ts"   # 10 (was 33)
node --experimental-strip-types tests/run.ts                                  # 197 passed, 0 failed
```

## 12. `server.ts` reaches zero type errors (P5)

The remaining 10 were the ones that looked cosmetic and were not:

| Symptom in types | What it actually meant |
| --- | --- |
| `pingTool` tool schema rejected by `ProviderRequest` | `parameters.type` / nested `token.type` were widened to `string`, so the connectivity probe's schema was not a valid JSON Schema. Literal types restored. |
| `discoverLocalModelFiles` → `(string \| undefined)[]` | Scanned candidates could carry an empty `path`; those entries were returned and later used as file paths. Now filtered before returning, and the gguf loop skips empty paths. |
| `saveProvider` missing `kind` / `defaultModel` | The UI posts a protocol alias and a default-model label; the registry dropped both, so a saved provider lost its default model on reload. Both accepted and persisted. |
| `resolveChatProvider` used synchronously | It returns a promise; the two chat routes were reading fields off a `Promise`. Now awaited. |
| `localProvider` / `localModel` / diagnostic ids read `provider` on a union | Local servers expose either `provider` or `name`, and models may be objects or gguf paths. Reads normalised (`provider ?? name`, `models[0]` or `path.basename(...)`). |
| `createTools` return union could not be narrowed | Browser/code-review/code-search tools had incompatible arg shapes; the array is now typed once at the boundary instead of per element. |

## 13. The rest of the tree: 101 more type errors, almost all real bugs (P6)

With `server.ts` clean the project still failed `tsc` on 200 errors elsewhere. Working through the 101 in `src/` turned up defects that a type-clean build would have prevented:

| Module | Real defect behind the type error |
| --- | --- |
| `modules/android.ts`, `modules/wireless.ts` | Both called `Bun.spawn` / `Bun.sleep` in a Node-only project: **every adb, emulator, aireplay, hostapd call threw `ReferenceError`** and the farm/wireless suites could never run. Ported to `node:child_process` + `timers/promises`, with real timeouts and `SIGKILL` on expiry. |
| `agent/crash-memory.ts`, `agent/folder-import.ts` | Static `import("bun:sqlite")` broke the Node build; now resolved through a runtime module constant, so the guarded Bun branch still works where Bun exists. |
| `agent/repomix.ts` | JSON output read a variable named `compressed` that no longer existed (`compress`) — the `format: "json"` path threw. |
| `cli.ts` | `HarnessOptions` literal had duplicate `parallelTools` / `maxTurns` keys, so the resolved runtime profile was silently overwritten by config defaults. Also `--url` default was ignored when the flag was absent. |
| `agent/model-relay.ts` | `provider.stream()` was called unguarded although `LLMProvider.stream` is optional (crash for non-streaming providers), and `complete()` was called without `tools`, violating `ProviderRequest`. Now falls back to non-streaming and always passes a tool list. |
| `agent/power-wave2.ts` | Token estimates for A/B runs passed **strings** into `estimateTokens(messages: Message[])` — every cost estimate was `NaN`. Switched to `estimateTextTokens`. |
| `agent/integrations.ts`, `agent/tools/web.ts` | Deep-research called the web search tool with `limit` instead of `maxResults`, so the argument was dropped; and treated a `string \| ToolOutput` result as an object (crash on the string branch). |
| `agent/gallery.ts` | Curated skills used category slugs (`work`, `travel`, `ecom`) that are not in `SkillMarketplaceCategory`, plus a `featured` flag missing from the type — those skills **never appeared under any marketplace tab**. Slugs canonicalised, `featured` modelled. |
| `agent/harness.ts` | `preparedCalls` was an implicit `any[]`; `resume()` indexed `readAllMeta()` with an untyped key. Both typed. |
| `agent/mission-control.ts` | `PermissionRule` imported from a module that never exported it; and a `status === "paused"` branch was provably unreachable, meaning a paused-then-aborted mission was recorded as `completed`. |
| `agent/security-suite.ts` | The self-test built `PermissionRequest` objects without `dangerous` / `workspaceDir`, and an IPv6 parser could return `undefined`. |
| `modules/c2.ts`, `modules/recon.ts`, `modules/qa-farm.ts` | Index/`split()` results used without checking (`address.split(":")[0]`, `buckets[i % n]`, session table columns), which produced `undefined` ids and `NaN` fields at runtime. |
| `agent/cyber-labs.ts` | XOR encoder used `Buffer.map()` typed as `string`; IP/CIDR and email parsing could yield `undefined` hosts. |
| `agent/cyber-ops.ts` | `execFile` with `detached`/`stdio: "ignore"` has no matching overload (the emulator launch threw); now uses `spawn`, with a guard for a missing AVD. |
| `agent/showyourwork.ts`, `agent/openui.ts`, `agent/skill-router.ts`, `ui/security-api.ts` | Tool metadata returned non-record objects; a private `ParamMap` type was imported from `@openuidev/lang-core`; `JsonSchema` was cast straight to `Record`; and the security dashboard read `message` off `SecurityFinding` (the field is `title`). |

Two API-level consequences worth calling out:

- **`ToolDefinition` gained `category?`** and its args generic is now `object` instead of `Record<string, unknown>` — five tools (`cyber_ops`, `plan_canvas`, `sentry_*`) were passing a `category` that the type silently dropped, which is why they showed up uncategorised in the tool picker.
- **`ToolContext.emit` is optional** (tokens that never stream, e.g. CLI helpers and tests, may omit it); all in-tree call sites use `ctx.emit?.(…)`.
- **`TestHarness.test()` accepts a per-test timeout** — two slow scan tests were passing a third argument that was silently ignored, so they ran under the global 120 s limit instead of their intended 30 s.

### Test-file type debt

`tests/run.ts` carried the last 99 errors. They were annotation-level (mocks missing `stopReason`, `string | ToolOutput` results asserted on directly, `[0]` access under `noUncheckedIndexedAccess`), so the fixes are mechanical: a single `asOut()` normaliser, explicit index assertions, `cacheReadTokens`/`attachedSkills`/`inFlight` fields on fixtures, and real `ToolContext` arguments for tool calls that previously relied on the second parameter being absent.

### Verification (P5 + P6)

```bash
node_modules/.bin/tsc --noEmit -p tsconfig.json          # 0 errors (was 200; src/ alone was 101, server.ts 10)
node --experimental-strip-types tests/run.ts             # 197 passed, 0 failed
node --experimental-strip-types src/cli.ts ui --port 4405 # /api/status 200, /api/skills/registry 200, /api/team 200, /api/agents/managed 200
```

One regression was caught and fixed during this pass: the persisted token-calibration factor is process-global, so context-overflow recovery trimmed the retry system prompt by *tokens only* and could still send a 30.8 k-char prompt. Recovery now also enforces a hard character ceiling, which makes the behaviour independent of the learned factor.

## 14. Skill supply chain: digest lockfile, quarantine, and a trust flow (P7)

Skills are the least-guarded executable surface in the harness: `SKILL.md` steers the model, `scripts/*` runs on the machine, `references/*` is injected into the prompt. Installing one wrote bytes to disk and never looked at them again. Gap-review item P1.11, now implemented in `src/agent/skill-integrity.ts`:

- **Digest** — `computeSkillDigest()` hashes the whole skill directory (depth 5, dotfiles and the lock itself excluded, 400 files / 4 MB caps) into a per-file manifest, then hashes the sorted `relPath\0hash` lines. Renaming a file changes the digest even with identical bytes, and because per-file hashes are kept, a change can be attributed to the exact file.
- **Lockfile** — `.harness/skills/skill.lock.json` records `{dir, digest, files, installedAt, source}` per skill. It lives in the workspace so it can be reviewed and committed, not in a global DB. `pruneSkillLock()` drops entries whose directory disappeared.
- **Install-time recording** — `installMarketplacePlugin()` records the digest as part of the install and reports the short hash in its message.
- **Policy** — `config.skillIntegrity`: `off` (no hashing), `warn` (default: annotate the index, never block), `enforce` (a skill whose content no longer matches its lock entry is withheld from the index entirely, so it cannot be expanded or run).
- **Unrecorded is not the enemy** — a hand-written or pre-existing global skill has no lock entry and is never blocked; only a broken promise blocks. On this machine that distinction matters: 5,987 global skills are unrecorded, so the report counts them (`unrecordedTotal`) instead of listing them.
- **Surfaces** — `skill_integrity` tool (`status` / `trust`), `GET /api/skills/integrity`, `POST /api/skills/integrity/trust`, and an `integrity` field on every index entry. The index cache TTL drops from 10 min to 60 s whenever integrity is on, so a tamper does not sit behind a stale cache.

Live check on a scratch workspace (`:4407`):

```
POST tamper SKILL.md        -> {"ok":false,"counts":{"modified":1}}  changedFiles: ["SKILL.md"]
POST /api/skills/integrity/trust -> {"ok":true,"digest":"4db18b81cddd…","files":1}
GET  /api/skills/integrity  -> {"ok":true,"counts":{"verified":1}}
```

### One more runtime hardening found by this work

The token-calibration factor is process-global, and context-overflow recovery was gated on `estimate(...) > maxSysTokens`, i.e. on a number the learned factor could push below the threshold. With a factor of 0.25, a 60 k-char system prompt looked like 3.9 k tokens, the trim was skipped, `compact()` had nothing to evict, and **the harness gave up instead of retrying** — `calls === 1` where the test expects 2. Recovery now:

1. measures with `estimateTextTokensUncalibrated()`, so the decision cannot move with the learned factor;
2. if neither compaction nor trimming would change anything, still forces a hard trim before retrying, because the provider's "too large" verdict outranks our estimate.

Verified across `factor ∈ {0.25, 1, 2.5, 4}` with the same passing result.

### Verification (P7)

```bash
node --experimental-strip-types tests/run.ts "Skill supply chain"   # 6/6
node --experimental-strip-types tests/run.ts                        # 203 passed, 0 failed
node_modules/.bin/tsc --noEmit -p tsconfig.json                     # 0 errors
```

## 15. Provider capability manifests, real cost table, persisted circuit breakers (P8)

Gap-review P2.15. Three separate problems shared one root cause: the harness knew almost nothing about the provider it was talking to.

**Cost was a substring guess.** `estimateUsageCostUsd()` had three hard-coded tiers picked by matching `haiku|mini|flash` and `opus` in the model name. Everything else — gpt-5, o-series, gemini, deepseek, grok — was billed at Claude Sonnet rates, and cache reads were assumed to be 10% of input everywhere. `src/agent/providers/capabilities.ts` replaces it with a manifest ordered most-specific-first:

| | context | output | input $/1M | output $/1M | cache read |
| --- | --- | --- | --- | --- | --- |
| `gpt-5` | 400k | 128k | 1.25 | 10 | 0.125 |
| `gpt-5-mini` | 400k | 64k | 0.25 | 2 | 0.025 |
| `claude-opus-4` | 200k | 32k | 15 | 75 | 1.5 |
| `claude-haiku` | 200k | 16k | 1 | 5 | 0.1 |
| `gemini-2.5-flash` | 1M | 65k | 0.3 | 2.5 | 0.075 |
| `deepseek` | 128k | 8k | 0.28 | 0.42 | 0.028 |

Each entry also carries `tools / streaming / vision / jsonMode / promptCaching`, so a caller can stop guessing whether a model can take an image or a tool schema. Local runtimes (`ollama`, `llamacpp`, `*.gguf`, …) resolve to zero cost with `local: true`. Unknown models fall back to a conservative default instead of being treated as free, and `harness.config.json → modelPricing` overrides any key (model, `provider/model`, or manifest id).

**A dead provider cost a timeout on every turn.** `src/agent/providers/circuit-breaker.ts` keeps per-`(provider, model)` state in `.harness/provider-health.json`: three consecutive *dependency-level* failures open the breaker for 60 s, doubling per reopen up to 15 min; after the cooldown one probe is allowed (half-open) and a success closes it. Deliberately scoped: `401/403/400`, invalid-key and context-length errors are **not** breaker-worthy — a malformed request is not evidence the dependency is down, and a context overflow must still reach the compaction path. The harness checks the breaker *before* spending a call and reports `metadata.code = PROVIDER_COOLDOWN` with `retryAfterMs`.

Two bugs surfaced while testing it:

1. `persist()` swallowed `ENOENT` when `.harness/` did not exist yet, so in a brand-new workspace **no breaker state was ever written** — the "persisted" guarantee was silently false. Now it creates the directory first.
2. A long-lived process kept its in-memory copy forever, so state written by another process (or a crashed predecessor) was invisible. Each access now stats the file and reloads on mtime change, de-duplicated across concurrent callers.

**Surfaces:** `GET /api/providers/health` (breakers + policy, with `coolingDown` / `retryAfterMs`), `POST /api/providers/health/reset`, `GET /api/providers/capabilities?provider=&model=` (manifest entry + full manifest list), `config.providerHealth` (default true).

`config.providerHealth` is threaded through every `new AgentHarness({...})` site in `server.ts` (chat, custom-eval runner, defensive review), so setting it to `false` actually disables the breaker instead of only changing a constructor default.

### Verification (P8)

```bash
node --experimental-strip-types tests/run.ts "Provider capability manifests"   # 6/6
node --experimental-strip-types tests/run.ts                                   # 209 passed, 0 failed
node_modules/.bin/tsc --noEmit -p tsconfig.json                                # 0 errors
```

Live on a scratch workspace (`:4409`): capabilities for `anthropic/claude-opus-4` return `id: claude-opus-4, promptCaching: true, cacheWrite: 18.75`; an externally written breaker record appears on the next `GET /api/providers/health` as `coolingDown: true` with `retryAfterMs`, and `POST /api/providers/health/reset` clears it.

### 16. P9 — portable delivery links (frozen snapshots, digests, expiry, revocation)

**The old `/shared/<id>` URL was not a delivery artifact.** It re-read the artifact on every request: an edit silently changed what a recipient already had, revocation was impossible, and there was no version, size or digest to prove two people saw the same bytes. `POST /api/artifacts/publish` made it worse by returning a *mutable* `http://host:port/shared/id`.

`src/agent/artifact-sharing.ts` replaces the concept:

- `ShareStore` owns `.harness/shares.json` (index) and `.harness/shares/<token>/<filename>` (frozen bytes). A share is created from a chosen version — or the current one — and never changes afterwards.
- `createArtifactShare({ artifactId, version?, expiresInMs?, maxViews?, followLatest? })` freezes a snapshot with a 32-hex random token and a `sha256` digest. `createFileShare()` copies bytes for any workspace-relative file (rejecting `..` traversal, 64 MB cap).
- `resolve()` distinguishes the failure modes instead of collapsing them into one 404: missing token (`404 NO_SUCH_SHARE`), revoked (`410 SHARE_REVOKED`), expired (`410 SHARE_EXPIRED`), view budget exhausted (`410 SHARE_VIEW_LIMIT`), blob deleted (`410 SHARE_BLOB_MISSING`).
- `revoke(token)` / `revokeAllForArtifact(id)` / `prune()`; the store is rebuilt and pruned on workspace switch, so links do not leak across projects.
- `artifactCitation(id, version)` → `artifact://<id>@v<n>`, with `parseArtifactCitation` for the reverse direction. The citation's digest is computed over the same bytes a share of that version would serve, so a citation and a permalink can be cross-checked by hand.

**Serving fix:** the old handler served *everything* as `text/html`. Now only `kind === "html"` is served as HTML (under a restrictive CSP); markdown/docs go out as `text/markdown`, everything else as `text/plain`, all escaped into a `<pre>`. A shared markdown document that contained `<strong>` renders as literal text — verified on `:4411`.

**Surfaces:** `GET /s/<token>` (with `X-Share-Digest`, `Cache-Control: no-store`, `?download=1`, sandbox CSP), `GET /a/<id>?v=N` (302 to a frozen snapshot), `POST /api/artifacts/:id/share`, `GET /api/shares`, `DELETE /api/shares/:token`, `POST /api/files/share`, `GET /api/artifacts/:id/citation`. The agent gets a `share_artifact` tool (`create | list | revoke`) accepting an artifact id, an `artifact://` reference, or a workspace path.

### 17. P10 — tracing, deterministic replay, CI eval gate

**Tracing.** `src/agent/tracing.ts` — `Tracer` mints a 32-hex `traceId` and 16-hex span ids, writes one JSONL file per trace to `.harness/traces/<traceId>.jsonl`, and optionally exports OTLP/HTTP JSON to `${otelEndpoint}/v1/traces` (3 s timeout, `fetch` injectable for tests). `toOtlpResourceSpans()` emits the proto3-JSON shape (`kind` 1/2/3, `status` 0/1/2) rather than a private format. The harness wraps the run in a root span, each provider attempt in `llm.request` (with `gen_ai.usage.*` and `cost_usd`), and each tool call in `tool.<name>` (`tool.is_error`, `tool.error`). `AgentRunResult.traceId` makes the trace reachable from any result.

**Replay.** `src/agent/replay.ts` — `ReplayRecorder` writes `.harness/replay/<sessionId>.jsonl` (header + one line per step); `hashRequest` digests model + sorted tool names + messages. The system prompt is deliberately *excluded* from the hash: retries legitimately re-trim it, and hashing it would flag every compaction as divergence. `ReplayProvider` returns recorded responses in order and throws `ReplayDivergenceError` the moment the hash stops matching. The harness **rethrows** that error instead of retrying — it signals a harness bug, and retrying would mask exactly what replay exists to detect.

**CLI:** `trace` (list / tree / `--json`) and `replay <session>` (re-list, replay, compare the final answer to the recording, exit 1 on divergence). `tests/golden.ts` holds three offline golden cases (answer a question from a file, write a file, fail a bad tool call); each records, resets the workspace, replays, compares the answer *and* the resulting files, then asserts that a different prompt is rejected. `resetWorkspace()` keeps `.harness` but clears other files and checkpoints — without that, the second `write_file` legitimately reports "overwrote" and the hash diverges.

**Gate.** `scripts/eval-gate.mjs` + `eval-gate.json` fail the build on: unit suite unparsable, any unit failure, test count below floor, golden unparsable, golden pass rate below 1.0, golden case count below 3. Verified both ways — passes at 227 tests, fails when `--min-tests 100000`.

### 18. P11 — team hardening: sealed state, route-level RBAC, edit conflicts

**Team state was plaintext on disk.** Anyone with read access to `.harness/team.json` — a backup, a synced folder, another local account — read the whole team conversation. `src/agent/team-crypto.ts` adds `TeamCrypto`: a 32-byte key at `.harness/team.key` (written `0600`, `chmod`ed after write because umask is not a guarantee) and AES-256-GCM envelopes `{v:1, alg, iv, tag, ct, kid}`. `TeamStore` now seals message bodies on write — the plaintext never touches the file (`text: ""` plus a `sealed` envelope) — and unseals on load. A message that cannot be unsealed degrades to `"[sealed — key unavailable]"` rather than pretending to be empty, and legacy plaintext messages keep working, so an existing workspace does not become unreadable. `sealedCount()` / `encryptionInfo()` back `GET /api/team/encryption`.

**Any local process could do anything.** `src/ui/rbac.ts` maps routes to roles with longest-prefix matching: reads are `viewer`, ordinary writes `member`, and credential/config/offensive/invite routes `admin` (`/api/providers`, `/api/config`, `/api/skills/integrity/trust`, `/api/cyber/*`, `/api/team/members|invites`). `checkRouteAccess()` returns `401 RBAC_IDENTITY_REQUIRED`, `403 UNKNOWN_MEMBER` (an `X-LightCode-Member` that is not in the team is not a downgrade to anonymous — it is a rejected identity), or `403 RBAC_FORBIDDEN` with `requiredRole`. With no identity, loopback and RBAC off, the local user stays owner: the default is unchanged, `config.teamRbac` opts into strictness.

**Last write won, silently.** `src/ui/conflicts.ts` adds `etagFor()` (`"sha256-<16hex>"`) and `normalizeEtag()` (`W/` and unquoted forms). `GET /api/file` now sends `ETag` and honours `If-None-Match` with `304`. `POST /api/file` accepts `ifMatch`, `force`, or `merge` + `baseContent`; a mismatch returns `409 VERSION_CONFLICT` carrying `current` *and* `attempted`, so the client can show both sides. `tryThreeWayMerge` is a real line-level three-way merge (LCS hunks per side): disjoint edits merge, pure insertions at the same point concatenate in a deterministic order, and genuinely overlapping rewrites return `null` → 409. `POST /api/artifacts` honours `ifVersion` the same way (`currentVersion` in the payload), and `PATCH /api/team/tasks/:id` accepts `ifUpdatedAt`.

**Also fixed here:** the merge path originally called `tryThreeWayMerge(current, current, incoming)`, i.e. it reported success while silently overwriting the concurrent edit — a worse bug than no merge at all. It now requires the client's `baseContent`, and the 409 `hint` distinguishes "you didn't send a base" from "your changes really do overlap".

**Response hardening:** every JSON response now carries `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, and the origin allowlist applies to reads as well as writes (a foreign page issuing a simple GET at localhost is refused outright; clients that send no `Origin`, and `<img>`/link loads, are unaffected).

**Verification (P11):** live on `:4412` / `:4413` — read returns `etag "sha256-…"`, stale write → `409 VERSION_CONFLICT` with the current body preserved, merge with `baseContent` → 200 with both edits on disk; `team.json` contains no message text while `GET /api/team` returns it and `GET /api/team/encryption` reports `sealedMessages: 1`; a `viewer` member gets `403 RBAC_FORBIDDEN` on a write and 200 on a read; an unknown member gets `403 UNKNOWN_MEMBER`.

### 19. P12 — test architecture, HTTP contract suite, coverage gate

**One 7.8k-line `tests/run.ts` meant every change conflicted and nobody could find anything.** Test suites now live in `tests/unit/*.ts`, each exporting `register(th)` and owning its own imports; `tests/unit/registry.ts` lists them and `tests/run.ts` calls `registerUnitSuites(th)` before its legacy body. The three newest suites (sharing, observability, team hardening — 18 tests) moved out as the first slice; the rest migrates opportunistically, without a big-bang rewrite that would have to be re-verified in one go.

**Nothing tested the HTTP layer.** `tests/http/contract.ts` boots the *real* server in-process (`tests/lib/support.ts` → `startDashboardServer` on port 0 against a temp workspace) and asserts 8 contracts over real sockets: `/api/status` shape and security headers, ETag/304/409-then-merge, artifact `ifVersion` conflicts, share snapshot immutability + digest header + 410 after revoke, team encryption at rest with RBAC gating, foreign-origin rejection, JSON 404s, and trace-id validation. In-process rather than spawning the CLI so `NODE_V8_COVERAGE` actually sees the route handlers.

Writing those tests surfaced two real defects: JSON responses had **no** `X-Frame-Options`/`nosniff` (clickjacking on a local control panel), and the origin allowlist skipped GETs entirely.

**Coverage with no new dependency.** `scripts/coverage.mjs` runs both suites under `NODE_V8_COVERAGE`, then converts V8's byte ranges into line/function coverage itself. The subtle part: the module wrapper's range spans the whole file with `count > 0`, so any "is this line inside a covered range" test scores 100% — the script scores each line by its **innermost** range instead. Real numbers: **53.9% lines, 65.5% functions across 105 files**, with the floor at 50% / 60% (`coverage.json`), and the gate exits 1 when the floor is raised past reality (verified with `--min-lines 95`).

`scripts/eval-gate.mjs` now runs four gates — unit suite, golden evals, HTTP contract, coverage — parsed from each suite's own summary line, so `npm run gate` is the single command CI needs.

```bash
node scripts/eval-gate.mjs
# GATE PASSED in 254.6s (227 unit tests, 3 golden evals, 8 HTTP assertions, 53.9% lines)
```

### 20. P11 follow-up — sealing pre-existing team history

Encryption-on-by-default only protects messages written *after* the upgrade; an existing `team.json` keeps its history in the clear, so "messages are encrypted at rest" was true for new workspaces and false for every upgraded one.

`TeamStore.migrateToEncrypted()` rewrites that history in place: every message without an envelope is sealed, `text` is emptied, and ids/authorship/timestamps/ordering are untouched. It reports `{ migrated, alreadySealed, skippedEmpty, keyId }` and is idempotent — a second run migrates 0.

**A leak found while writing it, which matters more than the migration itself:** `load()` returns decrypted text, and `save()` wrote whatever object it was given. So *any* write path that loads the state first — `addMember`, `updateMember`, `removeMember`, task updates — wrote the plaintext of already-sealed messages back into `team.json`, leaving the envelope in place. Encryption looked intact and leaked everything. `save()` now normalizes: a message carrying an envelope is always written with `text: ""`, whatever the caller holds.

**Surfaces:** `POST /api/team/encryption/migrate` (admin-only per `rbac.ts` — it rewrites stored history), plus `cli team-migrate` / `npm run team-migrate`.

**Verification:** unit — 2 legacy messages migrate (`migrated: 2`), file contains neither plaintext nor loses ids, `load()` still returns both texts, second run reports `migrated: 0, alreadySealed: 2`; a post-load save leaves ciphertext intact. HTTP — legacy `team.json` planted in a temp workspace → `GET /api/team/encryption` says `sealedMessages: 0` → migrate → `migrated: 1`, no plaintext on disk, `GET /api/team` still returns the message, re-run returns 0. Manual on `/tmp/lc4-legacy-ws`: `text=''`, `sealed=True`, id preserved, `grep` count 0.

### 21. UI pass — the dashboard, driven in a real browser

Everything above this point was verified by unit tests, HTTP contracts and evals; none of them rendered a pixel. `scripts/ui-audit.mjs` closes that hole: it boots the real dashboard in-process on port 0 against a throwaway workspace, drives it with Brave through `playwright-core`, and reports on ten nav views plus the chat loop, the coding loop (`+ New` → edit → `⌘S` → read back through `/api/file`), the contextual panels, five control probes, keyboard entry points (`?`, `⌘K`, `⌘T`, `⌘,`), the streaming stop state, 390 px responsive, `prefers-reduced-motion`, both themes and WCAG contrast.

Eight defects were real; the four structural ones are worth naming:

- **The drawer was 0×0 on every non-chat view.** `#rightDrawer` is a flex child of `#view-chat`, so opening Files/Terminal/Activity from Git, Models or Security animated a panel inside a `display:none` subtree. `syncDrawerHost()` now measures the active view and promotes the drawer to a fixed overlay (`body` child, `.drawer-global`) off-chat, re-docking it on return. Above 1280px the active view reserves the drawer's width so it docks rather than covers (below that it overlays, and it always starts under the tab strip so the strip stays clickable). Its seven pane tabs became a hidden-scrollbar strip after the last two collided with the close button at 400px. Verified by `DRAWER_INVISIBLE_OFF_CHAT`, `DRAWER_NOT_REDOCKED`, `DRAWER_COVERS_CONTENT`, `DRAWER_CLOSE_CLIPPED`.
- **Mobile was unusable.** At 390 px the 280 px sidebar kept its space and left the composer 54 px wide. The sidebar is now an off-canvas drawer under 760 px with a scrim, closing on navigation, Escape and viewport widening.
- **`⌘T` was advertised and unwired** — in the tab tooltip and the palette, but no listener. Bound, and the audit now asserts the tab count grows.
- **The shortcut overlay documented 6 of 21 bindings**; it is now grouped (Navigation / Panels / Sessions / Editor) and filterable.

The rest: light-theme `--text-3` sat at 2.91–3.51:1 (now 4.74), `prefers-reduced-motion` covered a single rule (now global), the transcript had no live region (now `role="log"` with `aria-busy` synced to streaming), and one `<img>` had no alt.

The audit itself needed three rounds of de-flattering: its first `NO_*` findings were probe bugs, not product bugs — wrong selectors (`.turn`, `#composerActionBtn`, `.file-row`), then the reverse (it read `#utilSettings` without expanding `#utilMenu`). A check that fails for the wrong reason is worse than no check.

```bash
npm run ui:audit                             # 0 errors, 0 warnings
node scripts/eval-gate.mjs                    # GATE PASSED (229 unit, 3 golden, 9 HTTP, 53.9% lines)
```

Full write-up, including what was deliberately left alone (native `prompt()`/`confirm()`, the Skills-in-Studio nav slot, unvirtualised 6k-card grid, dotfile listing), is in `docs/UI-GAP-REVIEW.md`.

### 22. UI follow-up — the five deferred items

The review left five things alone as "design decisions"; they are all closed now.

`studio` became `skills` end to end (markup, `switchView`, `⌘⇧S`, palette, audit) with `switchView("studio")` kept as an alias, because the slot always opened **Skills · Connectors** and the mismatch is what made people guess wrong.

Native `prompt()`/`confirm()` are gone from the file drawer and session delete. A single promise-based dialog (`window.lcPrompt` / `window.lcConfirm`) renders in the product's own modal shell, submits on Enter, cancels on Escape or backdrop, and the audit fails the build if a native dialog ever reappears (`NATIVE_PROMPT`).

The skills grid renders 120 cards at a time instead of all ~6 000, with a *Show N more* footer that reports progress (`120 / 6076`) and resets on filter changes. Page size is tunable through `window.GALLERY_PAGE_SIZE`, which is also what the audit uses to prove the windowing works at 8 cards (`GALLERY_UNWINDOWED`, `GALLERY_MORE_DEAD`).

`listWorkspaceFiles` gained a `SKIP_FILES` denylist for OS droppings (`.DS_Store`, `Thumbs.db`, `desktop.ini`, …) — deliberately narrow: hidden directories still walk and `.env`-style files still list, since those are real workspace content.

Modals now manage focus: opening any `.modal-bg` moves focus to its first control, Tab/Shift+Tab wrap inside, `role="dialog"`/`aria-modal` are set, and closing restores focus to whatever opened it (`MODAL_NO_FOCUS`, `MODAL_FOCUS_ESCAPE`, `MODAL_FOCUS_NOT_RESTORED`).

Verification: `npm run ui:audit` 0 errors / 0 warnings (41 s), `tsc` clean, `node scripts/eval-gate.mjs` still green.

### 23. Session isolation and composer ownership

The composer, its attachments and the follow-up queue were process-wide singletons; sessions are now the owners of all three.

`makeNewTab` carries `draft`, `attachments` and `queue`. `captureComposer(tab)` / `restoreComposer(tab)` run on every tab transition (click, close, new tab, worktree tab, history row), so a half-written message stays with the session it was written in and attachments stop crossing sessions. `sendPrompt` takes `sendOpts.tab`, keys every read/write off that tab, and only touches the shared `<textarea>` when that tab is the visible one — which is what lets a queued prompt drain into the session that queued it after the user has moved on to another tab.

The queue itself moved from `state.messageQueue` to `tab.queue` (`tabQueue()`), and the stream-end drain sends with an explicit `tab`. Before this, a follow-up queued in session A could be submitted into session B purely because B was on screen when A finished.

Two streaming-display bugs went with it. A re-render during a live run used to leave the run writing into a detached node (reply froze) or, after the adoption path, painting the same text twice. Turns now carry `data-live`, and `ensureTurnEl` adopts the rendered element when it is still in the container, recreating it when it is not. Closing a tab mid-run aborts the stream and notifies the server instead of leaving an invisible run burning tokens.

Smaller rail fixes: collapse persists (`lightcode4-sidebar-collapsed`), the session list pages at 40 with a *Show N more* footer instead of silently truncating, and the composer autosizes up to 180px.

`scripts/ui-audit.mjs` gained a `sessions` section covering all of the above, including a two-delta stub SSE that switches tabs mid-stream.

### 24. Calm pass — stop control and the working mascot

Two leftovers were cosmetic rather than broken, but they were the last things pulling against the warm palette: the stop button was near-black (`#303030` / `#18181b`) wearing a cool blue halo, and the mascot's "working" state hopped 9–11px every 0.68 s, which reads as anxious rather than busy.

Stop is now the product's own ink — `#2a2018` in dark, `#6d4f28` in light, warm `rgba(139,108,53,…)` halo breathing on a 2.4 s cycle — still the loudest control in the composer, just not a different design language. The mascot breathes: `mascotWorkBreathe` over 3.4 s (`translateY(-1.5px) scaleY(1.018)`), and `mascotWorkHop` is gone. Both respect `prefers-reduced-motion`, where the halo holds at reduced opacity and the mascot holds still.

The colours are literal hex on purpose. A `color-mix(in srgb, var(--accent) …)` version computed to `oklab(…)`, which made the audit's colour check meaningless; literals keep the computed style a plain `rgb()` that anything downstream can read.

Two audit lessons are now baked into `scripts/ui-audit.mjs`: the calm probe waits ~360 ms before reading, because `backgroundColor` during the state cross-fade is still the outgoing colour, and it ignores non-`rgb()` values instead of scraping digits out of `oklab(...)` (which had produced a phantom `STOP_COLD_HUE`). New codes: `STOP_NOT_THEMED`, `STOP_COLD_HUE`, `MASCOT_TOO_BUSY`, `MASCOT_NO_MOTION`.

Verification: `npm run ui:audit` 0 errors / 0 warnings / 2 info (62.6 s, 14 shots), `tsc` clean, `node scripts/eval-gate.mjs` green (229 unit / 3 golden / 9 HTTP / 53.9% lines).

Two more things fell out of looking at the shots rather than the DOM. The empty state drew **two** mascots — the ambient scene's own copy floating above the hero and the interactive one perched on the folder name — so the scene copy is hidden inside `.chat-col.is-empty`, leaving one mascot and one place to click. And the mic/send disc in light theme was the cool `#e5e7eb` grey; it is warm stone now (`#ece2cf`, hover `#e0d2b9`, ink `#3a2c18`), which was the last grey left on the cream sheet.

### 25. The compiled binary now carries the dashboard

`harness ui` from a directory other than the repo answered **500 `{"error":"Not found"}`** on `/` — the server resolves the dashboard from disk (`Resources/ui`, `src/ui`, beside the module), and a lone compiled binary has none of those. The `.app` bundle worked only because the installer copies the HTML into `Resources/`.

`scripts/embed-ui.mjs` now compiles `src/ui/dashboard.html` into `src/ui/dashboard.embed.ts` (gitignored, ~1.5 MB), and `server.ts` falls back to that copy when disk lookup fails. Disk still wins, so editing the dashboard stays a refresh rather than a rebuild. All three build paths run the embed first — `npm run build`, `scripts/build-installer.ts`, `scripts/build-windows.ts` — and the embed step refuses to run if the HTML does not contain "LightCode", so a wrong path cannot silently produce an empty dashboard.

`/vendor/*` had the same failure mode with a worse symptom: a missing optional asset threw and became a 500 per request. Missing vendor files now answer 404 with `X-Lightcode-Asset: missing`, so the page renders without KaTeX/Mermaid/ECharts instead of failing. The installer builds still ship the full vendor tree.

Verified end to end: `dist/harness ui` from an empty `/tmp` directory with `LIGHTCODE_RESOURCES_DIR` unset → **200, 1 538 482 bytes**, containing `ece2cf` (proving it is today's UI, not a stale copy); `/vendor/katex.min.css` → 404 rather than 500. Installers rebuilt from the same source; the `.app` engine answers 200 both with its bundled `Resources` and without the env var.

### 26. Updates that come from GitHub Releases

The app had an "Updates" section that only *looked* finished: it compared local commits against `origin/main`, so a packed installer — no `.git` — could never report anything, and the sidebar pill it fed was fed by nothing. Settings had `Check for updates automatically` / `Receive beta updates` toggles that wrote to `localStorage` and did nothing else.

There is now one update path, backed by GitHub Releases:

- `src/agent/version.ts` holds the version (`APP_VERSION`, asserted equal to `package.json` by a unit test), semver parsing/ordering per spec §11, and release-asset classification — `darwin` prefers `.dmg` then `.pkg`, `win32` prefers `setup.exe` then `.msi`/`.exe`/`.zip`, `linux` prefers `.AppImage`/`.deb`/`.rpm`/`.tar.gz`; exact arch first, then `universal`/unlabelled.
- `src/agent/updater.ts` checks, caches (`~/.lightcode4/update-check.json`, 6 h TTL, `force` bypasses), downloads with a content-length check **and** sha256 verification against the asset `digest`, then either hands `.dmg`/`.pkg`/`.msi`/`.exe` to the system installer or atomically swaps a compiled binary (`<exe>.new` → old `.old` → new in place, rollback on failure, `chmod 755`). A runtime named `node`/`bun` is never replaced — it would eat the user's interpreter.
- Surfaces: `harness version`, `harness update [--check] [-y]`, `GET /api/update`, `POST /api/update/install`, the existing sidebar `#sbUpdatePill`, and the About tab (version, status, last-checked, release link, install button).
- `betaUpdates` is now real: `/api/update?beta=1` and `LIGHTCODE_BETA=1` include prereleases, and toggling the setting re-checks immediately.

The interesting bug was the endpoint. `/releases/latest` deliberately **excludes prereleases and answers 404 when every release is one** — exactly this project, which has shipped `v1.0.0-alpha.9` and nothing else. So "new release on GitHub" would have been invisible to the app forever. The check now lists `/releases?per_page=30`, drops drafts, sorts by semver rather than by API order, and includes prereleases when the running build is itself a prerelease (or the beta channel is on). `node src/cli.ts update --check` against the real repo now answers `Up to date: 1.0.0-alpha.9 (latest v1.0.0-alpha.9)`; before, it said `No releases published yet`.

`/api/about` was also lying: it read `package.json` from the *opened workspace*, so the About panel showed `1.0.0 (local)` and overwrote the version the update panel had just written. It reports `APP_VERSION` now, and only attaches commit/branch data when the open workspace *is* this repo.

The landing page (`docs/index.html`) already fetched releases to build its download list; it now also says, in one line, that installed apps pick new releases up by themselves. It renders correctly with releases present (`v1.0.0-alpha.9 · Latest Release`, three macOS assets) and falls back to an "Open GitHub Releases" row when the API returns nothing.

Verification: `tests/unit/updates.ts` (13 cases: version identity, semver ordering, asset picking per platform, cache/force, 404 and 403 handling, prerelease channel, digest mismatch, binary swap, `downloaded-only` for archives) — 13/13 pass. A Playwright probe stubs `/api/update*` and proves the three UI states: real (`You're on the latest version (1.0.0-alpha.9).`), available (`Version v1.1.0 is available … · LightCode4-1.1.0-arm64.dmg`, pill visible, install button shown), and failure (`Update failed — checksum mismatch`). `scripts/ui-audit.mjs` gained an `updates` section (`UPDATE_API_DEAD`, `UPDATE_VERSION_DRIFT`, `UPDATE_NO_STATUS`, `UPDATE_TIMESTAMP_STALE`, `UPDATE_PILL_MISMATCH`, `UPDATE_INSTALL_OFFERED`); the full run is clean across all 14 views.

### 27. Calm pass on the tab bar

The chrome above the canvas was the busiest surface in the product: a 200 px black slab for an active tab, inactive tabs rendered as bare floating text, seven 34 px icons with uneven rhythm, a duplicate gear (the "More" menu wore the same icon as Settings, so the bar showed two), a `⎇` branch glyph that most fonts draw as a stray slash, and a downloads orb drawn as a gold ring with a gold badge — the loudest thing on screen even when nothing was downloading.

Now:

- Tabs are 32 px, 104–190 px wide, idle ones a hairline chip (`--tab-idle` + 1 px inner line) instead of floating text, the active one joining the canvas with a single 1 px top line and 10 px fillets instead of a black slab with 12 px scallops. The strip no longer stretches: tabs keep their width and `+` sits right beside the last one.
- One icon size (30 px box, 16 px glyph) at `--text-3`, lifting to `--text` on hover. "More" is three dots now; Settings is the only gear.
- The branch chip is an inline branch SVG plus the branch name in mono, replacing U+2387.
- The downloads orb is a plain arrow at rest. The progress ring only appears while a transfer is actually running (or just finished), and its badge is an 11 px count chip rather than a gold disc. Paused = dashed hairline, not an amber halo.
- Presence avatars are 22 px, desaturated (`.72`) and no longer lift on hover.

`scripts/ui-audit.mjs` gained a `tabbar` section so this cannot silently regress: `TABBAR_TAB_TOO_TALL` (>34 px), `TABBAR_TOO_TALL` (>48 px bar), `TABBAR_ICON_MIXED` (icon buttons of different sizes), `BRANCH_GLYPH_TEXT` (branch rendered as text instead of icon + label), `TAB_TOKEN_MISSING` (idle tabs with no surface token), plus an info-level `TABBAR_DENSITY` count.

Verified: full audit clean across 14 views (0 errors, 0 warnings), `tsc` clean, both themes screenshotted with four tabs (`docs/ui-shots/topbar-dark.png`, `topbar-light.png`).

### 28. Fallback that fails now says so, in one sentence

A local GGUF runtime that never came up used to produce two contradictory lines: `⚡ Local runtime unreachable (…) — seamlessly fell back to cloud: @preset/free-models`, immediately followed by a raw provider dump — `OpenAI API error (400): {"error":{"message":"Tool 'openrouter:shell' is not available…` — and no answer at all.

Both halves were wrong.

**The note was optimistic.** `fallback_used` was emitted the moment the fallback was *chosen*, before the cloud model had produced a token. It is now deferred: held until the first `text_delta` arrives (or until the turn ends, for tool-only turns), so the note only appears for a fallback that actually worked. If the fallback itself throws, it is replaced by a `fallback_failed` event, which the dashboard renders in red with the one sentence that matters: local unavailable *and* the cloud fallback also failed, plus the reason. Both fallback entry points — provider construction and mid-stream failure (`resolveChatProvider` and `tryCloudFallback`) — share one `flushFallbackNote()`.

**The error was a JSON dump.** `src/agent/provider-errors.ts` parses provider bodies into `{ status, summary, tool?, hint?, raw }`. The case that started this — a server-side tool called over `chat-completions` — now reads:

> `OpenAI API error (400): “openrouter:shell” is a server-side tool, so it only works over responses or anthropic-messages — not chat-completions. — Remove “openrouter:shell” from the preset on the provider's site, or point this fallback at a preset that only uses function tools.`

Context-length, image-input, auth, quota, rate-limit, unknown-model and 5xx bodies get the same treatment; anything unrecognised falls back to the provider's first sentence, capped at 240 characters, with the raw body kept on `err.detail.raw` for logs. `ProviderApiError` is thrown from all four request sites in `providers/openai.ts` (stream and non-stream), so the CLI and the transcript show the same sentence. The note in the transcript also carries the raw reason in its `title`, on hover.

Two pre-existing type errors surfaced while checking this (`tools/design.ts` narrowing, the MCP `fakeClient` stubs in `tests/run.ts`), and one order-dependent test: `Token calibration` measured its baseline with whatever global factor an earlier suite had left behind, so it failed only when run after the manifest tests. All three are fixed (`setTokenCalibrationFactor(1)` before measuring).

Verification: `tests/unit/provider-errors.ts` (3 cases — server-tool rejection, the common status families, plain-text/empty/oversized bodies), full suite **265 passed / 0 failed**, `tsc` clean, UI audit clean across 14 views. A probe posting the verbatim OpenRouter body to a stub server confirms both the stream and non-stream messages above.

### 29. Fallback is a chain, not a single bet

§28 made the second half of a double failure legible. It left the shape of the failure alone: the harness picked one cloud target, and if *that* target was misconfigured, the turn died there even when another provider with a key was ready.

The concrete case: preset `free-models` carries a server-side tool that `chat-completions` cannot express. That is a property of *that target*, not of the run. `tryCloudFallback` now walks a candidate list instead of one spec.

- `pickFallbackCloudSpecs()` returns the configured fallback first, then every other provider with a saved key, de-duplicated, minus anything in `learnedBadFallbacks`. `pickFallbackCloudSpec()` remains as a single-target wrapper for the provider-construction path.
- A candidate that fails **before answering** with a configuration-class error is recorded (`provider::model`) and skipped. A candidate that fails for a transport reason (5xx, timeout) stops the walk — retrying five providers against a broken network only fails five times more slowly. The distinction is `shouldTryNextFallback(status, body)`, already in `provider-errors.ts` since §28 and until now unused.
- After a skip, `activeProviderId` / `activeModelLabel` / `activeHarness` are restored to their pre-fallback values, so the next candidate starts from a clean slate and `fromProvider` in later notes still names the machine that was asked first.
- Exhausting the chain emits one `fallback_failed` note naming the targets tried and the last reason, and returns as a handled turn. The user gets the actionable line — fix the preset — instead of the first provider's raw body.
- `learnedBadFallbacks` is module scope, not request scope, so the next turn skips a target already known to be wrong instead of paying the same round trip. It dies on restart, which is exactly when someone has probably fixed the preset.

Verification: `tsc` clean; full suite **266 passed / 0 failed**, including a new `Fallback chain` case asserting the retry/stop split (server tool, retired model, auth, quota, rate limit → retry; 5xx and malformed-body 400 → stop).

Note this does not repair the remote preset. Removing `openrouter:shell` from `free-models` on openrouter.ai is still the user-side fix; the code now routes around it instead of stopping.

### 30. The projects rail says which folder a chat belongs to

The sidebar listed projects as flat rows with a session count, and listed sessions in a separate section filtered by whichever project was selected. Two lists, one relationship: nothing on screen said that `Code Fix` resolves its paths against `incredible-harness-lightcode4` and `Camera pipeline notes` against `gidicam-main`.

Each project row now carries its own sessions on a hairline indent:

- Up to two recent sessions sit under the folder, with `+N more` expanding the rest. They are the same rows the rail uses — opening one opens the tab.
- The active project is marked `root` in mono type behind a 1.5px accent bar. That word is the contract: paths typed into the composer resolve against that folder.
- The row's tooltip lists the sessions it contains, so a name truncated to `incredible-harness-lightco…` is still recoverable on hover. Nested rows carry the full title as a tooltip for the same reason.
- `#projectsList` grew from a fixed 110px to `min(38vh, 240px)`; it now holds a tree, so its height has to follow the window.

**Remove from recents.** The `×` on a nested row (and a matching context-menu item) sets `meta.dismissed`, a new flag on `SessionSummary` / `SessionMetaRecord`. Nothing is deleted: the transcript stays on disk, stays in full-text search, and the open tab keeps its title bar. Hidden sessions are counted in one muted line at the foot of the rail — `2 hidden from recents · Restore` — so the action is reversible without a settings panel. Opening a dismissed chat does not resurrect its row; the flag is explicit.

Two defects surfaced while building it, both worth recording:

- `.sb-thread span { flex: 1 }` outranks a bare `.proj-count` selector, so the session count and the `root` tag grew to fill the row and the project name collapsed to `incredibl…` with a kilometre of empty space after it. Qualified as `.proj-row .proj-count` / `.proj-row .proj-root-tag`.
- `SessionStore.init(sessionId, meta)` writes its meta into the jsonl header, but `list()` reads `_meta.json`. A title passed to `init` is therefore invisible to the rail. No production caller passes one (only `forwardedFrom`), so the header parameter is documented as non-authoritative rather than changed; the new test pins the behaviour instead of pretending otherwise.

Verification: `tests/unit/session-meta.ts` — dismissal keeps the transcript and clears on restore, and dismissing one chat leaves its neighbours (`270 passed / 0 failed`). `scripts/ui-audit.mjs` gained a `rail` section (`PROJ_ROW_NO_TOOLTIP`, `PROJ_KID_NO_TOOLTIP`, `PROJ_KID_TALLER`, `PROJ_KID_TOO_SMALL`, `PROJ_INDENT_DEEP`, `PROJ_ROOT_UNMARKED`) and `seedWorkspace()` now writes two projects and four sessions, so the check runs against a tree that actually has the nesting. Full sweep: 10 views, 0 errors, 0 warnings, rail reports `2 project(s), 3 nested session row(s)`. Browser probe confirms nesting, tooltip line counts, expand/collapse, dismissal and restore; `tsc` clean.

### 31. The landing page and the updater now pick the same file

Two classifiers decided which download you get: `classifyAsset`/`pickAsset` in `src/agent/version.ts`, used by the in-app updater, and a private copy inside `docs/index.html`, used by the download cards and the hero button. A copy in a static page has no way to notice when the original changes, and it had already drifted:

- Any `.dmg` was labelled "macOS (Apple Silicon)" regardless of the arch in its filename.
- The hero button took `allAssets.find(x => x.meta.os === userOS)` — the *first* asset for your OS in GitHub's return order. For Linux that is usually the `.deb`, while the updater prefers the AppImage. Two different files, one "download" button.
- `.pacman` and `-x64.tar.gz` were offered by the page but classified `unknown` by the updater, so they were downloadable but never installable through the app.

`docs/release-pick.js` now holds the classification and the preference walk once, as a plain browser script (`window.LCReleasePick`) because the page has no build step. `docs/index.html` delegates to it, and the hero button calls `LCReleasePick.pick(...)` with the same order the updater uses: darwin `.dmg` > `.pkg`, win32 setup `.exe` > `.msi` > `.exe` > `.zip`, linux `.AppImage` > `.deb` > `.rpm` > `.pacman` > `.tar.gz` > `.zip`.

The app side moved to meet it: `.pacman` is a Linux installer, and a `.tar.gz` whose only platform token is the arch (`…-x64.tar.gz`) is Linux, while `…-win-x64.zip` still classifies as Windows from its name token. Card copy is label-only now — extension and architecture are read off the filename by the same functions the updater uses, so a card cannot claim arm64 for an x64 build.

Keeping them equal is a test, not a habit. `tests/unit/landing.ts` evaluates `docs/release-pick.js` for real (via `new Function("window", src)`), then requires platform, arch and kind to match `classifyAsset` for all thirteen names the release workflow can produce, requires `pick()` to return the same file as `pickAsset()` for five platform/arch combinations, and pins the specific regression — a Linux visitor must be offered the AppImage even when the `.deb` is listed first.

Verification: `275 passed / 0 failed`, `tsc` clean. A browser probe stubs the GitHub API with a release whose assets are deliberately in the wrong order and loads the page as macOS, Linux and Windows user agents: each hero button points at the right file, the cards render, no console errors.

### 32. One icon family in the rail

The sidebar drew ten nav glyphs that had been picked one at a time: a bubble, a line chart, a chip with eight pins, three connected nodes, a bar chart, a git branch, a filled bolt, a shield, stacked layers. Every one was on the 24 box at 1.65 stroke, which is why they passed review — but two of them did not survive being 15 pixels wide. The Models chip packed eight tick marks into eleven pixels and rendered as a smudge, and Mission Control's node spacing was uneven enough to read as a scribble.

- Models is now a rounded square holding a smaller rounded square: the same "core inside a shell" idea, at a weight the eye can resolve.
- Mission Control keeps its three nodes, redrawn on even radii and evenly distributed.
- Nested session rows gained a glyph — a rounded window with a title bar — at 11px on the same 1.65 stroke as the folder above them. A project row and the chats inside it now read as a matched pair, folder then window, instead of one icon followed by bare text.

Keeping it that way is `ICON_FAMILY`: `scripts/ui-audit.mjs` reads computed styles, not markup, and records `ICON_STROKE_MIXED`, `ICON_SIZE_MIXED`, `ICON_CAP_MIXED`, `ICON_FILLED`, `RAIL_ICON_STROKE_MIXED` and `RAIL_ICON_TOO_BIG`. A single stray `stroke-width: 1.2` or a filled path now fails the sweep.

Verification: full audit, 10 views, 0 errors, 0 warnings — `10 nav icon(s), 5 rail glyph(s), stroke 1.65`. Screenshots in `docs/ui-shots/rail-light.png` / `rail-dark.png`.

Note on this pass: `src/agent/index.ts`, `rag.ts` and `cli.ts` were mid-edit in the working tree (`index.ts` imports a `createRagTools` that `rag.ts` does not yet export, so the app cannot boot from it). All verification for this change ran against a copy of the tree with those three files restored to `HEAD`; I did not touch them, and the commit contains only the dashboard, the audit script and this note.

## 33. Nav iconography adopted from the reference set

The first pass (`84b112c`) only normalised weight and redrew two glyphs that went
mushy at 15px; it did not actually use the shapes from the reference rail. This
pass replaces all ten nav glyphs with that family:

| view | glyph |
| --- | --- |
| chat | speech bubble |
| usage | clock |
| models | rounded square + four-point star |
| team | two people (the set has no team mark) |
| swarm | three stacked layers |
| evals | two overlapping squares |
| git | branch |
| auto | bolt, now outline instead of filled |
| security | shield with a check |
| skills | four dots + sparkle |

Rule: one outline on the 24 box, 1.65 stroke, round caps and joins, no fills.
`ICON_FAMILY` in `scripts/ui-audit.mjs` enforces it on computed styles, so a
stray stroke width or a filled path fails the sweep rather than passing review.

## 34. Library — one index over artifacts, files and the search index

Doubao gives "资料库" its own section because the material a workspace holds is
not a property of any one chat. We had the same content split three ways: the
drawer's Files pane, the drawer's Artifacts pane, and Rollup. None of them could
answer "what does this workspace have?"

`GET /api/library` now answers it. One read-only response:

- `artifacts` — id, title, kind, folder, pinned, version, timestamps, `bytes`.
  Metadata only; artifact bodies are never inlined, so the payload stays small
  however much content exists.
- `files` — newest-first, each with `size` and `mtime`, capped at 400 stat calls.
- `collections` — artifact folders with counts.
- `knowledge` — the code/knowledge index's file and chunk counts.
- `totals` — artifacts, pinned, files, bytes.

The nav gains **Library** directly under Sessions — material before tooling — and
**Evals & Matrix** gives up the overlapping-squares glyph, which means "library"
in the reference set, for a bars glyph.

The view is deliberately quiet: four counts, a filter, a segmented kind switch,
then one list grouped by artifact folder with files beneath. Rows are single-line,
right-aligned metadata, one hairline between them, 37px tall, and every truncated
title carries a `title`. Clicking a row opens the surface that already owns it —
artifact panel or files pane — rather than a second copy of it. Nothing in the
Library writes; Reindex is the only mutating button and it says so.

Guarded by:
- `tests/http/contract.ts` — asserts the index lists artifacts and files, that no
  artifact body is inlined, that folders are counted, and that totals match.
- `scripts/ui-audit.mjs` — `LIBRARY_EMPTY`, `LIBRARY_ARTIFACT_MISSING`,
  `LIBRARY_FOLDER_UNGROUPED`, `LIBRARY_STAT_BLANK`, `LIBRARY_ROWS_TALL`,
  `LIBRARY_OVERFLOW_X`, `LIBRARY_FILTER_DEAD`, `LIBRARY_TAB_LEAK`,
  `LIBRARY_TRUNC_NO_TOOLTIP`. The audit seeds an artifact through the API first,
  so the write -> index path is exercised rather than whatever the tree contained.

## 35. "Save as .md" in Settings → Memory never worked

The panel at Settings → Memory ("Notes → AGENTS.md") has shipped for a while:
name field, Load .txt input, a textarea, and a Save as .md button. The button
posts to `/api/memory/rules-md` — **a route that did not exist**. Every save
returned `404 {"error":"Not found"}`, and the status line printed
`Error: HTTP 404`. Loading a .txt worked, which is why the feature looked alive
right up to the moment you pressed save.

`POST /api/memory/rules-md` now exists:

- writes `.harness/rules/<slug>.md` — the directory `loadWorkspaceRules()` already
  scans on every turn, so a saved note is actually read by the agent
- slugs the name: `Coding Style.txt` → `coding-style.md`, so a `.txt` selection
  cannot produce `notes.txt.md` and `../escape` cannot leave the rules folder
- appends a trailing newline; reports `bytes` and `replaced`
- refuses to clobber: an existing file is `409 {code:"EXISTS", path}`, and only
  `overwrite:true` replaces it, so a paste cannot silently overwrite rules the
  agent is already following
- `400 NAME_REQUIRED` / `CONTENT_EMPTY` / `NAME_INVALID`, `PATH_OUTSIDE` if the
  resolved path escapes the workspace

The client now finishes the flow: disables the button while saving, shows
`Saved → <path> · <size>`, offers a Replace/Cancel dialog on 409 and says
`left untouched` when cancelled. The section heading changed from
"Notes → AGENTS.md" to "Notes → rules file", because it was naming a file it
never wrote.

Verified end to end with a browser against a real server: load .txt → name and
text populate → save → file on disk with the exact text → save again → 409 →
Replace → `· replaced`; Cancel → `left untouched` and the file is unchanged;
empty textarea → refused before any request. `tests/http/contract.ts` locks the
slugging, the 409, the overwrite path, and that `../../escape` lands inside
`.harness/rules/` and never outside it.

## 36. Rollup folded into Library as the Chats tab

§34 left one piece of "material" outside the Library: the sidebar's `Rollup`
text link opened a separate modal ("Cross-Chat Search & Knowledge Rollup") that
did the same job with its own chrome. Two surfaces for one dataset is the split
the Library was built to end, so the modal is gone and the tab owns it:

- **Chats** is the fourth tab; ⌘⇧F and the sidebar link (now labelled `Chats`)
  both open that tab instead of a modal
- the toolbar stays one row: in Chats the filter field becomes a search field,
  the file/artifact stat cards give way to a *Last 7 / 30 days* window, and the
  hit count replaces the row count
- hits are grouped by project, one row per chat, opening the chat on click
- the modal's one unique action survives as **Save to Ledger** on the
  candidate-takeaways strip

**A real defect surfaced while wiring it.** `searchCrossChatGrouped` pushed one
hit per matching *message*, so a chat where both the question and the answer
mentioned the topic appeared twice in the list, and a single chatty session
could consume the whole `maxHits` cap before any other chat got a row. Hits now
collapse per session: the best-scoring message represents the chat and
`matches` carries how many messages matched (rendered as `· 2 matches`). This
also changes what the agent's rollup tool sees, which is the point — the tool had
the same duplication.

Guarded by:
- `tests/unit/cross-chat.ts` — both sides of one conversation collapse to a
  single hit with `matches: 2`; and a 12-message session cannot crowd a
  one-message session out of a `maxHits: 2` cap
- `scripts/ui-audit.mjs` — `LIBRARY_ROLLUP_MODAL_DUP`, `LIBRARY_CHATS_EMPTY`,
  `LIBRARY_CHATS_DUPES`, `LIBRARY_CHATS_NO_COUNT`, `LIBRARY_CHATS_NO_WINDOW`,
  `LIBRARY_CHATS_STATS`, `LIBRARY_CHATS_PLACEHOLDER`, `LIBRARY_TAB_RESTORE`,
  `LIBRARY_CHROME_STUCK`

### §37 Chats polish — honest counts, honest footer, snippets that start on words

Three things only visible once the dark screenshot was in front of me:

1. **Mixed count units.** The strip said `2 hits` while each row said `· 1 chat`,
   and an empty search said `0 hits`. Everything now speaks chat: `2 chats`,
   `0 chats`, rows still `· N chat(s)` when N > 1.
2. **A footer that belonged to another view.** The Chats tab kept the index
   footer ("The index is empty — Reindex…") because both views share one element.
   `loadLibrary` now remembers the index footer on `dataset.indexFoot`, and Chats
   swaps in "Transcript search runs on this machine only." instead of lying about
   an index it does not use.
3. **Snippets cut through words** (`…ecision: rotate auth tokens`). The server now
   moves `start` forward to the next space and pulls `end` back to the previous
   one (only when it still leaves ≥ 80 chars), so excerpts begin and end on word
   boundaries with a leading ellipsis.

Guarded by:
- `scripts/ui-audit.mjs` — `LIBRARY_CHATS_NO_COUNT` now matches `\d+ chats?`
  (it had been pinned to the old wording, which is why the mismatch slipped past
  a "0 warning" run in the first place)
- `docs/ui-shots/library-chats-{light,dark}.png` regenerated from the fixed build

### §38 Walking every view in both themes — rail, empty states, tab strips

Screenshotted all eleven views in light and dark instead of trusting a text audit,
then fixed what the pictures showed.

1. **The rail cut a chat in half.** `#projectsList` is a fixed-height scroller, so
   the last nested session was chopped mid-glyph by the section below it. The
   container now fades its final 20px only while there is more to scroll
   (`syncRailFade`, re-checked on scroll and after every render), the cap went up
   to `min(46vh, 340px)`, and the scrollbar is thin. Same treatment on the
   session list.
2. **"Other projects" was a second, worse component.** Rows from other folders
   were bare text with no indent, no icon and no hover affordance — they read as
   stray lines, not chats. They now reuse the project block's shape (folder row →
   hairline → nested `proj-kid` rows with the session glyph), the section is
   labelled **Other folders** because it is keyed by directory, counts say
   `N chats`, and the group whose directory is open gets a `current` tag.
   A `.sb-thread span { flex: 1 }` rule was also silently stretching the new
   caret to 100px and shoving the folder name onto a second line; the caret is
   scoped as `.proj-row .op-caret` now.
3. **Empty charts drew bare axes and a stray line at y = 0.** Usage now shows
   "No usage in this range yet" in each panel when there is nothing to plot, and
   the series use the theme accent instead of the old terracotta/green.
4. **The custom-eval list was just blank** when no cases existed. It now says
   where cases land (`.harness/evals.json`) and how to add one.
5. **The Cyber Security tab strip wrapped onto two ragged lines.** It is a single
   scrolling line now, with a right-edge fade that appears only while tabs are
   still off-screen (`syncSegFade`, driven by scroll and a ResizeObserver).

Guarded by:
- `scripts/ui-audit.mjs` — `RAIL_CLIP`, `RAIL_FADE_STUCK`, `RAIL_MISSING`,
  `RAIL_OTHER_SHAPE` / `RAIL_OTHER_FOLDERS`, `USAGE_EMPTY_CHART`,
  `EVAL_EMPTY_HINT`, `SEC_TABS_MISSING`, `TAB_STRIP_WRAP`,
  `TAB_STRIP_MULTILINE`, `TAB_STRIP_NO_FADE`
- screenshots in `docs/ui-shots/` — `rail-other-folders-dark`, `usage-empty-dark`,
  `evals-empty-dark`, `security-tabs-dark`
- full sweep: 281 unit passed, `ui-audit` 0 error / 0 warning across 11 views

### §39 Automations reads as a form, Mission Control stops shouting zeros

1. **Automations was four unlabelled inputs and a dead panel.** Every field now
   carries an `aria-label` and a tooltip saying what it wants, and one quiet line
   below explains the two triggers (watch a folder on save vs. run on a clock).
   The empty state says what to do and where the output will appear instead of
   the two-word "No jobs yet."; Recent runs explains itself too.
2. **The reminder button hid its unit in the label** ("Set Reminder (s)"). The
   unit moved next to the field as "seconds" and the button reads "Set reminder".
3. **A KPI reading zero was painted in a status colour.** Running-green 0,
   Paused-amber 0 and Completed-gold 0 all competed for attention on an empty
   dashboard. `paintKpi` now mutes zeros to `--text-3` and reserves the hue for
   non-zero counts.

Guarded by:
- `scripts/ui-audit.mjs` — `AUTO_EMPTY_HINT`, `AUTO_RUNS_HINT`,
  `AUTO_UNIT_IN_LABEL`, `KPI_ZERO_LOUD` (+ `AUTO_EMPTY` / `KPI_ZEROS` notes)
- screenshots `docs/ui-shots/automations-empty-dark.png`,
  `docs/ui-shots/mission-zero-dark.png`
- full sweep: 281 unit passed, `ui-audit` 0 error / 0 warning

### §40 One search bar, one scroll rail, and what "Other folders" actually is

**Why the section exists.** A workspace has one open folder, but chats are saved
per directory — open `~/Desktop/project-a` and the chats you had in
`~/Desktop/project-b` still exist and are still yours. "Other folders" was the
only way to reach them. It was also a second full list that repeated the name of
the open folder and its chats, so it read as duplication rather than reach.

Now:

- It is a **single collapsed disclosure row** (`Other folders · N chats`) that
  expands on click, remembers its state in view, and scrolls inside a 140px cap.
- Groups whose directory *is* the open one are dropped, and any chat already
  listed above is dropped too — the section can no longer repeat the rail.
- The rail itself (projects + sessions + other folders) is now **one scroll
  region**, so opening a section scrolls it instead of squeezing the lists next
  to it to nothing. That squeeze was the real bug behind "the sessions list
  disappeared when I expanded it".

**The search bar now matches the reference client**: one full-width field
(97% of the rail), magnifier drawn inside its right edge, focus tinting the icon.
The `Chats` text button that used to sit beside it moved up into the Sessions
header, so the row is a search box again, not a search box plus a button.

Guarded by:
- `scripts/ui-audit.mjs` — `RAIL_SEARCH_MISSING`, `RAIL_SEARCH_NARROW` (<90%),
  `RAIL_SEARCH_NO_ICON`, `RAIL_OTHER_MISSING`, `RAIL_OTHER_OPEN`,
  `RAIL_OTHER_DUPES`, `RAIL_CLIP` (now measured on `#railScroll`)
- screenshot `docs/ui-shots/rail-search-dark.png`
- 281 unit passed, full `ui-audit` 0 error / 0 warning

## §41 — Sidebar search as a header magnifier, and Other folders removed for good

Two asks in one pass: the rail's search should look like the reference client
(one magnifier at the top right of the sidebar, not a permanent field), and the
"Other folders" section should not exist at all.

**Search**

- `.sb-head` now carries `#sbSearchBtn` — a 26px icon button sitting after the
  mode switch, right-aligned, `aria-expanded` + `title="Search chats"`. It is the
  only search affordance at rest.
- `#railSearchRow` is `display:none` until asked for. `setRailSearch(open)` flips
  it, mirrors `aria-expanded`, marks the button `.active`, focuses the field and
  selects any existing text. Opened, the field spans 97% of the rail with the
  magnifier inside its right edge (same glyph weight as the rest of the rail).
- Closing clears the query and dispatches `input`, so the list is never left
  filtered by an invisible string. `Escape` inside the field closes it.
- No new shortcut: `⌘F` is the in-chat find bar and `⌘⇧F` is Library Chats, so the
  header button stays the single entry point, matching the reference.

**Other folders**

Deleted outright: `#allProjectsWrap` / `#allProjectsToggle` / `#allProjectsList` /
`#allProjectsCount`, `loadAllProjectsHistory()`, `window.toggleGroupCollapse`,
`state.otherFoldersOpen`, the `/api/sessions/all-workspaces` call from the load
path, the `.sb-sec-btn` block and the old `#allProjectsList` max-height rule. The
rail is now exactly: header → nav → PROJECTS → SESSIONS → footer.

**One leaked rule, found by screenshotting the result**

`.chart-empty`'s empty-state styling was shared with `#projectsList` and
`#savedChatsList` (`height:100%; align-items:center; justify-content:center`),
which floated every project row into the middle of the rail and left a dead gap
under the PROJECTS header. Split: the two lists are `flex:0 0 auto` column
stacks; `.chart-empty` keeps the centering with a `min-height` of its own.
Before/after: `docs/ui-shots/rail-header-dark.png`.

**Verification**

- `node scripts/ui-audit.mjs` — 11 views, **0 error / 0 warning / 12 notes**
- `--only rail` — `RAIL_SEARCH — 97% wide, header=true, escape clears=true`
- `tests/run.ts` 281 passed / 0 failed, `tests/http/contract.ts` 11 passed
- audit checks rewritten: `RAIL_SEARCH_POSITION`, `_ALWAYS_OPEN`, `_NOT_OPENING`,
  `_NOT_FOCUSED`, `_NARROW`, `_NO_ICON`, `_NO_ESCAPE`, `_STALE_QUERY`,
  `_STALE_FILTER`, `RAIL_OTHER_FOLDERS_BACK` (fails if the section returns)
- screenshots `docs/ui-shots/rail-header-{dark,light}.png` (at rest) and
  `docs/ui-shots/rail-search-{dark,light}.png` (field open)

## §42 — DeepSeek moved to V4: 1M context, 384k output, real effort levels

The provider row was still describing the 2025 shape of DeepSeek (128k context,
8k output, `deepseek-chat` / `deepseek-reasoner`). Both names were retired in
July 2026 and now alias V4-Flash, so a fresh install was advertising models that
only exist as forwarding aliases.

**Capability manifests** (`src/agent/providers/capabilities.ts`)

| id | matches | context | output | vision | input (peak / off-peak) |
|---|---|---|---|---|---|
| `deepseek-v4-pro` | `deepseek-v4-pro(-0813)` | 1M | 384k | no | 1.32 / 0.66 |
| `deepseek-flash` | `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4.1`, `deepseek-v4-flash-vision-exp` | 1M | 384k | **yes** | 0.30 / 0.15 |
| `deepseek-legacy` | `deepseek-chat`, `deepseek-reasoner`, `deepseek-r1`, `deepseek-v3`, `deepseek-coder` | 1M | 384k | no | 0.30 / 0.15 |
| `deepseek` | anything else carrying the name | 1M | 384k | no | 0.30 / 0.15 |

Output rates: 3.96 / 1.98 (Pro), 1.20 / 0.60 (Flash). Cache-hit rates 0.044/0.022
and 0.006/0.003. Rates come from the vendor's own sheet; peak is what the ledger
charges by default because guessing high is safe.

**Time-of-day pricing actually applies.** `offPeakPricing` is a new optional
field on manifests, and `costFromCapabilities(caps, usage, { now })` bills the
off-peak table outside DeepSeek's peak windows (01:00–04:00 and 06:00–10:00 UTC,
Mon–Fri). `deepSeekPeakActive(now)` is exported and pure. Chinese public holidays
are off-peak for DeepSeek and we do not carry that calendar, so a holiday is
charged at peak — deliberately conservative.

**Thinking effort.** `reasoning_effort` used to be sent only for `o1/o3/o4/gpt-5`.
DeepSeek V4 accepts `low | high | max`; `medium` has no equivalent and now rounds
**up** to `high` rather than being dropped or rejected server-side.

**Vision.** `isKnownTextOnlyModel` stripped images from every model matching
`deepseek`, including the multimodal ones. V4.1-Flash now keeps its images
(native), while V4-Pro and the legacy chat/reasoner/R1 aliases stay text-only and
still go through the transcription bridge. The bridge's default model moved from
the retired `deepseek-v4-flash-vision-exp` name to `deepseek-flash`.

**Provider list.** `deepseek-v4-pro` → `deepseek-flash` → `deepseek-chat`, with
`v4` and `flash` added as aliases.

**Verification**

- new suite `tests/unit/deepseek-v4.ts` (7 tests): manifest resolution, legacy
  alias routing, peak-window boundaries, effort mapping including the `medium`
  round-up, off-peak ledger pricing, and the image-stripping regression
- `tests/run.ts` — 288 passed / 0 failed (2 stale assertions updated: the
  text-only path now uses V4-Pro, and the bridge default is `deepseek-flash`)
- `tests/http/contract.ts` 11 passed, full `ui-audit` 0 error / 0 warning

## §43 — Computer use, and parallel tool calls that stay bounded

Two capabilities the model side already assumed but the harness could not do.
Web search, file input and URL reading were already shipped (`tools/web.ts`), so
this pass closed the remaining gaps.

**`computer_screenshot` (read-only)**

Captures the display and returns it as an image attachment, so a vision model
looks at pixels rather than a description. macOS uses `screencapture -x`, Linux
falls back through `gnome-screenshot` → `scrot` → ImageMagick `import`. Hard caps:
6 MB per shot, empty-file detection (locked screen), and an explicit permission
hint — Screen Recording on macOS, "install one of these" on Linux. It is a
separate tool from the control surface on purpose: capturing must never inherit
the write permission a click needs.

**`computer_control` (mutating)**

`click` / `double_click` / `right_click` / `move` / `drag` / `scroll` / `type` /
`key`. macOS drives CoreGraphics through JXA, Linux through `xdotool`. Chords
(`cmd+shift+s`, `enter`, `cmd++`) map to virtual key codes with the right
CGEventFlags; anything without a code — symbols, non-Latin text — goes through
`CGEventKeyboardSetUnicodeString` instead of being silently dropped. Coordinates
are clamped and NaN/Infinity sanitised before they reach the OS, and each action
expands to a full event sequence (move → down → up), because a bare click event is
ignored by plenty of apps.

**Parallel tool calls now have a ceiling.** The loop already ran read-only calls
concurrently, but with `Promise.all` over every prepared call — a model asking for
twenty reads opened twenty shells. `mapWithLimit(items, 6, fn)` runs at most six
in flight while preserving call order, so results still pair with the calls that
produced them. It is exported and unit-tested for the cap, the ordering, the empty
list and a zero limit.

**What was verified, and what could not be.** All seven new assertions are pure —
chord parsing, flag math, event planning, clamping, platform detection, tool
registration and the concurrency cap — so they pass on a headless runner. Live
capture could not be verified in this session: `screencapture` returns "could not
create image from display", which is macOS Screen Recording permission for the
calling process, not a code path failure. The tool reports exactly that instead of
appearing to work.

**Verification**

- `tests/unit/computer-use.ts` — 6 tests, `tests/unit/deepseek-v4.ts` — 7 tests
- `tests/run.ts` — 295 passed / 0 failed; HTTP contract 11 passed
- full `ui-audit` 0 error / 0 warning

---

## §44 — A pointer you can see: mascot cursors at true size, chosen from Settings

**The problem.** Computer use drove the machine invisibly. A click landed, the
screen changed, and nothing on screen said where the agent was or when it pressed
a button — unusable for supervising an agent, and impossible to demo.

**A cursor of our own, at real pointer size.** `src/agent/cursor-themes.ts` defines
nine cursor themes. Eight are mascot pointers built from the same palettes as the
dashboard mascot catalog — Lux `#dfbd69`, Sunny `#e8c46a`, Lumen `#f4d06f`, Nova
`#f5cd5b`, Byte `#34d399`, Luna `#c4d6ff`, Comet `#fde68a` — alongside a neutral
Glow arrow and a Minimal dot, so the pointer and the mascot read as one character.
Every theme is 24–32 CSS px (the macOS arrow is 28), keeps its arrow tip on the
hotspot so clicks land where they look, and carries its emblem — sun, bulb, star,
CRT LED, crescent, speed lines — so the choice is visible at a glance. Glow is a
real SVG `feGaussianBlur`+`feFlood` filter rather than a box-shadow, so it survives
Retina scaling, and the click ring scales with the cursor (300 ms left, 420 ms and
a wider ring for right).

**Two transports, one controller.** `src/agent/cursor-overlay.ts` owns the window
decision: inside the packaged app it talks to a socket owned by `desktop/main.js`
(that bridge is new: `startCursorBridge`/`cursorShow` on `app.whenReady`, closed on
`before-quit`), and from the CLI it spawns `desktop/cursor-overlay.js` under
Electron. Both consume the same NDJSON protocol — `show` carries the page and box,
then `press`/`pulse`/`quit`. `desktop/cursor-window.js` is the shared window: borderless,
transparent, click-through with `setIgnoreMouseEvents(true, { forward: true })`,
pinned above full-screen apps, and following the pointer with a 16 ms
`screen.getCursorScreenPoint()` poll. A missing Electron or a wrong explicit path
returns a readable `reason` instead of throwing.

**Where it plugs in.** `computer_control` now awaits `ensure()` before any
type/key/pointer action, presses on, pulses the button it used, and releases after.
Choosing a pointer works three ways: `lightcode4 cursor list|set|preview`, the
`cursorOverlay` block in `harness.config.json`, and Settings → Appearance → **Agent
Pointer**, which lists the live themes with their real art, saves the choice through
`GET|POST /api/cursor`, and previews it with two taps.

**Verification**

- `tests/unit/cursor-overlay.ts` — 8 tests: sizes 24–32 with a real glow filter,
  mascot palette parity, hotspot bounds, ring scaling, unknown-id fallback, the
  generated overlay page, soft failure with a bogus Electron, theme switch + data
  URL round trip, and the full socket protocol against a real `net` server
- `tests/run.ts` — 307 passed / 0 failed
- `ui-audit` — 11 views, 0 error / 0 warning
- live probe: `/api/cursor` returned 9 themes, clicking Luna in Settings wrote
  `{"theme":"mascot-luna"}` to `harness.config.json`, zero page errors
- not verified here: the Electron window itself cannot launch in this sandbox
  (dyld cannot resolve `Electron Framework.framework` after path rewriting), so the
  visual layer is covered by the pure tests and by `node --check` on the three
  desktop files

---

## §45 — Real brand marks everywhere, and one motion language for the whole shell

**The problem.** Every provider was a hand-drawn approximation — OpenAI was a
hexagon, Gemini was a generic sparkle — and skill/connector cards had no mark at
all. A card was a paragraph with a title, which is slow to scan, and the shell had
no shared motion: some hover states jumped, most had none.

**Real marks, inlined.** 85 official glyphs now ship inside the dashboard from
simple-icons: OpenAI, Anthropic, Gemini, DeepSeek, Mistral, NVIDIA, HuggingFace,
Perplexity, Ollama, LM Studio, vLLM, OpenRouter, xAI, Moonshot, Qwen, plus the
workflow brands the cards actually name — GitHub, Slack, Figma, Notion, Postgres,
Redis, Mongo, Docker, AWS, Azure, Cloudflare, Jira, Stripe, and the Microsoft
Office / language marks. They are monochromed and tinted with each brand's own
hex on a 13% wash of the same colour, so one tile system fits the calm Daybreak
palette while every mark stays recognisable. Nothing is fetched at runtime: the
app renders identically offline, which matters for a local-first harness.

**Honest fallbacks rather than invented logos.** Ten providers have no official
public mark (Groq, Cerebras, Cohere, Together, Fireworks, SambaNova, SiliconFlow,
Zhipu, Requesty, Pollinations, LLM7). Those get a monogram tile in their own brand
colour, blended toward the theme ink so it still reads at night, instead of a
made-up glyph. Skills and connectors with no brand get the *shape of their work*
instead — a code bracket, a database cylinder, a globe, a chat bubble, a sparkle,
a document — because a two-letter monogram on a generic skill identifies nothing.

**One motion language.** `--ease-spring` and `--ease-soft` are now the only two
curves: views fade up 6px in 220ms, cards lift 2px with a soft shadow, brand
tiles lift 1px, buttons press 1px, and every hover has a resting equivalent. All
of it is switched off under `prefers-reduced-motion`. Scrollbars went quiet (thin,
theme-tinted, invisible until hovered).

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes (unchanged baseline)
- `tests/run.ts` — 307 passed / 0 failed
- live probe: 49 provider tiles rendered with 0 empty, 21/21 skill cards and
  36/36 connector cards carry a tile, 0 page errors
- dark pass checked separately: near-black marks (OpenAI, Notion, GitHub) fall
  back to the theme ink instead of disappearing

## §46 — The rail and the rows finally move like the rest of the shell

§45 gave the shell one motion language, but the parts you touch most were still
static: the sidebar, the session list, provider rows, buttons. Hovering them
changed a background and nothing else, so the chrome felt flat next to cards that
already lifted.

**A visible tick for "you are here".** The active sidebar item now carries a 3px
accent bar on its left edge, seeded with a 220ms `scaleY` settle so switching
views reads as a state change rather than a repaint. It replaces the old
lighter-background-only signal, which at a glance was easy to miss against
`--hover`.

**Session rows that answer the cursor.** Threads get an inset 2px accent edge on
hover at 45% strength and full strength when active, with the active row tinted
9% accent over `--hover`. The edge grows *inward*, so the text never shifts under
the pointer — the row is calm, it just lights up.

**Provider headers breathe.** `pv-head` transitions its background instead of
snapping, and the provider title warms to accent on hover, which makes a long
list of collapsed providers scannable without adding any icon chrome.

**Buttons press.** Secondary buttons get a 10px soft shadow on hover; the primary
button gets a 26% accent glow; both still translate 1px down on `:active` from
§45. Dark mode overrides the shadow with a deeper value so the glow does not
turn into a halo.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes (unchanged baseline)
- `tests/run.ts` — 307 passed / 0 failed
- live probe at 1440×960 and 430×900: `tickWidth=3px`, `tickBg=rgb(139,108,53)`,
  active session "hi" carries the edge, 0 page errors in light, dark, and mobile
- shots: `docs/ui-shots/rail-motion.png`, `chat-shell-light.png`,
  `chat-shell-dark.png`

## §47 — A sent message settles, and the chrome presses

The composer was the last place where the shell still snapped: you hit send and
the new bubble existed, instantly, mid-list, with nothing marking its arrival.
Animating every turn on every paint is worse — the chat re-renders on each
streaming flush, so a blanket `animation` would make the whole thread twitch
once per token.

**Animate the arrival, not the paint.** `renderActiveThread` now remembers how
many messages it last painted (`tab._paintedCount`). A turn only gets the
`msg-in` class when exactly one new message appeared since that paint — i.e. when
you actually sent something. It lifts 6px and fades in over 240ms on
`--ease-spring`, then the class is stripped after 320ms so nothing can replay it.
Opening a session, switching tabs, or streaming a reply leaves every turn
perfectly still.

**Press feedback on the chrome.** Thread tabs and top-bar icon buttons now take a
0.5px downward press on `:active`, and tab close / new-tab buttons transition
colour instead of snapping between idle and hover. At that size the eye cannot
measure half a pixel, but the click stops feeling like it landed on a picture.

Everything added here is inside `prefers-reduced-motion`: no entrance, no press.

**Verification**

- probe (1440×960, real sessions): send → exactly **1** element with
  `animationName: msgIn`; forced repaint of the same thread → **0**
- 0 page errors
- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed

## §48 — The hero assembles, the grid answers a real filter, the sunrise stops smudging

**Hero, once per landing.** The empty workspace used to appear as a still frame
the instant you opened a tab. Its four blocks now rise 8px and fade in over 340ms
with a 50ms cascade. The catch is that the empty view repaints on *every*
composer keystroke, so a plain CSS animation would make the greeting pulse while
you type. It is gated on a per-tab `_heroShown` flag that is cleared the moment
the thread has messages, so you get the entrance on arrival and on returning to
an empty thread, and nothing in between.

**The grid answers a filter, not a keystroke.** Picking a Skills category now
staggers the resulting cards in (28ms lift each, 18ms apart, capped at 190ms) via
`animateGridIn`. Typing in search deliberately does not trigger it: the grid
re-renders per keystroke, and a stagger there would flash on every letter. The
class and the inline delays are removed after 520ms so a later repaint starts
clean.

**The sunrise was a stain.** The light-theme ambient glow was a 24%-opacity gold
ellipse at 68% × 42%, which read as a smudge behind the headline rather than
light in the room. It is now 86% × 54% at 13% starting above the canvas edge, so
it falls off before it reaches the text.

**Verification**

- probe: hero `animationName: heroIn` on arrival, `""` after a forced repaint;
  category pick → `grid-in` + `cardIn`; typing → `grid-in` absent, `animation:
  none`, 12 cards
- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shot: `docs/ui-shots/hero-empty.png`

## §49 — Views compose instead of pasting, and the KPI tiles get a glyph

**View lifts.** `switchView` now calls `animateViewIn`, which adds `view-in` to the
incoming view for 460ms: its direct children rise 7px and fade over 280ms with a
26ms cascade (capped at 104ms). Before this, the only motion was the canvas's
220ms fade, so Team, Swarm, Evals, Git, Usage and Security all appeared as a flat
image — the canvas dissolved, the content was simply there. The class and the
inline delays are cleared after 460ms so a later repaint starts from rest, and
`prefers-reduced-motion` removes it entirely.

**KPI tiles now say what they count.** Mission Control's four numbers were plain
text on a card. Each label now carries a 13px stroked glyph in the same family as
the nav icons — a pulse for Running, pause bars for Paused, a check for Completed,
a folder for Workspaces — dimmed to 80% so the number stays the only loud element.
The tiles also take a 1px lift with a soft shadow on hover, matching cards
elsewhere; zeroes still grey out via `paintKpi`, so a quiet board looks quiet
rather than empty-but-loud.

**Verification**

- probe: `switchView` across swarm / evals / git / usage / team / security /
  models / library — every view reports `animationName: viewLift`, and after
  settling each is back to `view active` with no inline delays left behind
- 0 page errors
- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shot: `docs/ui-shots/kpi-tiles.png`

## §50 — Usage and Security join the KPI language, and zero stops shouting

**Usage.** The three cost tiles were label / number / mono sub-line dropped into
inline styles. They are now `card kpi` with the glyph family from §49 — a sun for
today, a calendar for seven days, a dial for all-time — the number at 22px in
tabular figures, and the token count as a mono sub-line. Same ids, so the polling
code is untouched.

**Security.** Hygiene Score and the three severity tiles get shield-with-check,
octagon-alert, triangle-alert and info glyphs. More importantly the colour rule
changed: a zero finding is good news, so `paintSec` adds `is-zero` when the count
is zero and the number drops to `--text-3`. Before, a clean scan still rendered
three red and amber zeroes, which made a healthy workspace look alarming — the
opposite of what an audit view should say. Note Hygiene Score greys only when all
three severities are zero, not when the score is 0 (0/100 is the worst case, not
a quiet one).

**Verified against both cases** — on the repository itself the strip reads
`secScore=0/100` accent, `secHigh=18` red, `secMed=12` amber, `secLow=15` ink; in
a clean temp workspace all four render at `--text-3` (`rgb(139,108,53)` in light).

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/usage-kpi.png`, `security-kpi.png`

## §51 — Empty charts stop reserving chart height, and the model table tells the truth

**An empty chart is 88px, not 230px.** On a first-run workspace both Usage panels
held 230px of nothing above a 12px note — 460px of reserved space to say "no
usage". `sizeChart` now sets 88px and disposes the ECharts instance when a range
is empty, and restores 230px (then resizes) when data arrives, so the panels grow
back instead of being permanently small. Card height drops from 285px to 143px in
the empty case, measured in the probe.

**Charts are independent.** Both charts used to render behind a single
`!dayEmpty && !wkEmpty` guard, so a week with cost but no token rows left the bar
chart blank and the panel mis-sized. Each chart now paints on its own data.

**The by-model table shows the model's real vendor.** Rows read
`openai/deepseek/deepseek-v4-flash-0731` because the key's first segment is the
route, not the vendor — prefixing a mark from segment 0 stamped ten DeepSeek and
Anthropic models with the OpenAI logo. `modelProv` walks segments right-to-left
and takes the first that matches a known provider id exactly, or as a leading
word (`deepseek-v4.1-flash-1017` → deepseek), falling back to the first segment.
Rows now carry OpenAI, Anthropic and DeepSeek marks where they belong.

**Verification**

- probe on an empty temp workspace: `day 88px / week 88px`, note present, card
  143px; on this repo: `230px / 230px`, charts drawn, 0 page errors
- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/usage-empty.png`, `usage-by-model.png`

## §52 — Section sweep, part 1: Library joins the KPI language, forms stop sprawling

Walking the views one at a time after §51, three sections were visibly behind the
rest.

**Library.** Its four counters were the last plain `card` stat row in the app —
Artifacts, Files, Indexed and Bytes kept now carry the same 13px glyph family as
Usage and Security (box, document, magnifier, disk stack) with tabular numbers, so
switching between Library, Usage and Security no longer changes the shape of a
stat block.

**Automations and Evals had form rows that spanned the window.** A five-column
grid stretched across ~1000px turns every input into a 200px slot and reads like a
spreadsheet; the create-job row is now capped at 900px and the eval builder's two
rows at 880px, so they sit left-aligned at a readable measure like the rest of the
app.

**Five runtimes, one row.** Local Runtime Health was `minmax(210px,1fr)`, which
fits four at this width and dropped FreeLLMAPI onto a line of its own. At 176px
all five fit, so the strip reads as one status bar rather than a 4 + 1 wrap.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/library-kpi.png`, `runtime-row.png`

## §53 — Section sweep, part 2: the code panes stop being black holes

Git & Shell was the loudest remaining break with the palette: three near-black
rectangles stacked down a cream page. Two separate problems were hiding in them.

**The code surface was cold, not dark.** `.diff-box` used `#d4d4d4` on `--code-bg`
(`#1e1912`) — a neutral grey on warm brown, which reads as plain black at 11.5px.
The ink is now `#efe3c9` with a 10% gold inner highlight along the top edge and a
10px radius, so the pane belongs to the same room as the rest of the shell while
staying obviously a terminal surface.

**An empty pane is a sentence, not a panel.** With a clean tree the AI Commit
output still reserved 110px and the Diff reserved 240px to print one word each.
Both now take `.is-empty`: `surface-2` background, dashed border, no inner
shadow, and a 52–64px cap — "Clean" and "No diff." read as a quiet status line
instead of a black ribbon. Real output restores the dark pane, the ink and the
full height automatically, and the Terminal shows `Ready — output appears here.`
until a command runs rather than an empty void.

**Verification**

- probe: `.diff-box` computed `rgb(30,25,18)` with ink `rgb(239,227,201)`,
  radius 10px; populated diff restores `maxHeight: 240px`
- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shot: `docs/ui-shots/git-panes.png`

## §54 — Section sweep, part 3: one empty state, and thin views that still look composed

Evals and Automations are the two thinnest views in the app — nothing has been
created in either yet, so all you ever see is their empty state. They said it in a
grey sentence inside a full-width card, which is the visual equivalent of
shrugging.

**One empty shape, reused.** `emptyPanel(title, hint, glyph)` renders a dashed
620px panel with a 22px glyph, a sentence and a muted hint. It is now used by the
eval builder ("No custom cases yet", flask), the automation list ("No
automations yet", bolt) and Recent runs ("No runs yet", list). Same shape
everywhere, so a view with zero data still reads as designed rather than unfinished.

**Cards now cap themselves, not their inner rows.** §52 capped the form rows at
880–900px, which left the surrounding card still 1000px wide with a dead margin
to the right of Save / Add. The cap moved up to the card itself (900px for the
eval builder, 920px for the automation row) and the inner grids go back to
filling their parent — the fields and the buttons now end at the same line.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/evals-empty.png`, `automations-empty.png`

## §55 — Section sweep, part 4: the right drawer

The drawer is the surface you actually live in while the agent works, and it showed
its seams: seven pane tabs sliced the last one in half, the close button rode on top
of it, the Files pane dumped 174 full paths into a single ellipsized column, and
Activity's empty state was one grey sentence.

**Tab rail.** It scrolls, so it now fades its trailing edge instead of cutting a tab
down the middle, and the close button moved onto its own 26px plate with a hairline
border and a hover wash — it can no longer be overlapped, and it reads as a control
rather than a floating glyph.

**Files pane.** Each row is now a type glyph, the file name, then the folder in
`--text-3` at 60%. The name gets the width and the path gives way with a clean
ellipsis, so `libggml-cpu.1.dylib` reads first and `.cache/llama-cpp/darwin-arm64`
reads second instead of both being cropped in the middle of a hash. Glyph by
extension: code, structured data, document, image, shell, binary. An empty filter
result uses the shared `emptyPanel` instead of a stray grey line.

**Activity pane.** Both empty states ("No steps yet" and "No steps matching this
filter") use `emptyPanel`, so an idle feed looks composed rather than blank.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/drawer-files.png`, `drawer-activity.png`

## §56 — Section sweep, part 5: Settings

Settings is the densest screen in the app, and it was carrying three cool-blue
things that had no business in a warm palette: the browser's default focus ring
(which parked itself on "General" the moment the modal opened, even while you were
reading About), the hardcoded `#3b82f6` on every selected effort chip, and the
context-breakdown palette — the one place in the UI where a Tailwind blue still
showed up.

**Focus is warm, and it is where you are.** `:focus-visible` now covers the settings
controls and the drawer rows, all with the accent ring at 55%. The cool default ring
is off inside Settings, and opening the modal focuses the dialog shell instead of the
first nav button, so the ring never sits on a tab you are not on. Focus still lives
inside the dialog for the keyboard and for screen readers — `ui-audit`'s
`MODAL_NO_FOCUS` check stays green.

**Every "selected" state is gold.** `.rt-mini-btn.active` (Low → Max), the runtime
effect check, the L3 pill and the checked toggle track all read `--accent` now, and
the active effort chip gets a 34% accent hairline so selection reads without the
drop-shadow doing all the work.

**The context bar stays legible, but warm.** Messages · Connectors · Tools · System
prompt · Skills · MCP instructions move from blue/emerald/orange/grey to gold, ochre,
moss, tan and three browns. Six categories still separate cleanly; nothing in the
chrome is cool any more.

**The modal fits.** It was `84vh` under `13vh` of top padding, so the bottom of the
page ran off-screen. It is now centred with `min(86vh, 780px)` and capped at
`100vh - 64px`.

**One control column.** Every `.st-select` / `.inp` in a settings row is 240px, so
Services & Media stops showing a ragged right edge where a 190px dropdown sat next to
a 260px key field.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/settings-general.png`, `settings-services.png`

## §57 — Section sweep, part 6: Cyber Security's sub-tabs

The security workbench has thirteen sub-tabs and most of them were fine, but three
of them shared one bug and one of them had a phantom rule.

**Prose was wearing a control's clothes.** Deep Secrets, SCA & Licenses and LLM
Guardrails each said what to click in a `.lm-row` — a flex row built for
`label … control` pairs with `justify-content: space-between`. So the sentence
"Click Scan Dependencies to audit manifests and lockfiles" was stretched into three
columns: `Click` … `Scan Dependencies` … `to audit manifests and lockfiles`. They now
use `.sec-hint`, a left-aligned dashed line in muted ink that reads as an
instruction, not a layout.

**An empty list is not a box.** `#view-security .pv-list:empty` collapses, and the
`.sec-lbl` immediately above it (via `:has()`) disappears with it — so SCA's "License
Risk Review" heading no longer sits over a one-pixel rule with nothing under it. The
rule is scoped to the security view on purpose: elsewhere an empty list is often a
placeholder the JS fills in, and vanishing boxes there would be a regression.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/security-audit.png`, `security-sca-empty.png`

## §58 — Premium pass, part 1: type, hairlines, and warm chart axes (direction A + B)

Direction A's whole argument is that premium is what you remove, and direction B's is
that a tool earns its keep in how it sets numbers. Both are in this pass; neither
touches layout.

**A serif for display, grotesque for everything else.** `--serif` (Iowan Old Style →
Palatino → New York → Georgia) is used on exactly two things: `.page-head h1` and the
Settings `.st-h1`. Set at 27px/500 with -0.012em tracking, page titles finally have a
voice; body text, labels and chrome stay grotesque so it never reads as a costume.

**Tabular figures everywhere.** `body { font-variant-numeric: tabular-nums }`. Token
counts, costs, diffs and metric columns stop shifting sideways when a value changes,
which is most of what made the data views feel unsettled.

**Cards are a surface step, not a box.** Border mixed to 78% of `--border`, padding
loosened to 16/18px so the hairline reads as a line rather than a container edge.

**Charts stopped being the coldest thing in the app.** Both Usage charts were using
the stock ECharts light theme: cool grey-blue splits and a #333 axis on a cream page.
They now build their axes from the app's own tokens — dashed hairline splits in
`--border`, labels in `--text-3` at 10.5px mono, no axis ticks, canvas padding widened
to 52px so the y-labels breathe. Inline charts in chat inherit the same `textStyle`.

**Local Runtime Health stops wrapping.** The runtime name was a bare text node, so the
`nowrap`/ellipsis selectors in §52 never matched it and `LM Studio` and
`llama.cpp / MLX` broke onto two lines. The label is now `.lm-health-name`, the status
tag reads `12 ms` instead of `Reachable · 12ms`, and the start hint is clamped to one
line with its full text in a tooltip — five cards, one row, equal heights.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/premium-usage.png`, `premium-models.png`

## §59 — Premium pass, part 2: a reading measure for the transcript (direction A + B)

The rail was already calm; the transcript was not. At 1440px a reply ran from x≈404 to
x≈1340 — roughly 150 characters per line, well past the 65–80 a line should hold before
the eye loses the return.

**What changed**

- Text blocks inside `.turn.agent .prose` (`p`, `ul`, `ol`, `blockquote`, `h1`–`h4`) are
  capped at `76ch`. Headings, lists, and paragraphs now break where a printed page would.
- Code fences, tables, and diffs are deliberately exempt: they inherit the full column,
  so a wide diff still fits and never scrolls sideways because of a typographic rule.
- User bubbles cap at `min(82%, 62ch)` — short messages keep their snug bubble, long
  pastes stop stretching into a banner.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shot: `docs/ui-shots/premium-chat.png`

## §60 — Prose is not a control row; runtime names read in full

**`.lm-row` was doing two jobs.** It is a `space-between` flex row built for
`label — control` pairs. Six one-line notes in Models were rendered with it, so any
sentence containing `<strong>` or `<code>` split into separate flex items and spread
across the card ("No local models found yet." with its two buttons flung to opposite
edges). Those notes now use `.lm-note`: a block, 12.5px, 78ch measure, with an
`.is-error` variant for the Hugging Face failure line.

**Runtime Health: the name was losing to the buttons.** Sharing one line with
`Start` and `Down` left about 40px for the label, so the row read `LM S…`,
`llama.cpp / …`, `FreeLLAMPI`. The name now owns the first line and the actions moved
down beside the address, which also had its `http://` stripped so the port stays
visible (`127.0.0.1:8000` instead of `http://127…`). Five cards, one row, still equal
height, names now unprefixed by truncation. Full address stays in the tooltip.

**Dark theme check.** `premium-usage-dark.png` confirms §58 holds on the dark tokens:
serif heading, gold hairline cards, tabular figures down the by-model table.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed / 0 failed
- shots: `docs/ui-shots/premium-runtime-row.png`, `premium-usage-dark.png`

## §61 — Drawer panes get a form language instead of ad-hoc inline styles

Target Audit was the worst screen in the app: five rows of inputs whose only labels
were placeholder strings, so "Optional session header (e.g. Authorization: Bearer …)"
arrived truncated to `Optional session header (e.g. Autho`, the scope field was clipped
behind its own button, and the sub-tab strip wrapped onto two lines.

**Three classes now carry the drawer**

- `.dpane-head` / `.dpane-title` / `.dpane-head-act` — one header rhythm for every
  pane (title left, actions right, hairline under).
- `.dpane-form` — the settings strip under a header: `8px` gaps, `--surface`, hairline
  bottom, never scrolls away with the body.
- `.field` — a real label (`9px` mono, uppercase, `.09em`) above a full-width input.
  The placeholder goes back to being an example instead of a caption.

**Applied**

- Target Audit: title, a `Non-Destructive` tag and `Export .md` in the header; `Target
  URL` and `Authorized hosts` as labelled fields with `Set Target` aligned to the field
  baseline; the six sub-tabs in a `.seg.nowrap` that fits on one line at 440px.
- Endpoints: session header and extra paths are labelled fields with `Scan Endpoints`
  on the same baseline.
- Change Journal: header and a real empty state (glyph + 34ch body) instead of a
  centred paragraph.

**Tab rail** — seven tabs in 440px were clipping `Browser` to `Brows…` under the fade
mask; the drawer rail now uses 10.5px type and tighter padding, so all seven fit and
the mask no longer implies a cut.

**Data tidy** — a previously saved scope could keep a `: ` fragment as a host, so the
field read `127.0.0.1, localhost, :`. Host entries without an alphanumeric character
are now dropped on save and on hydrate.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shots: `docs/ui-shots/premium-target-audit.png`, `premium-journal.png`

## §62 — The composer stops being the last cool-grey object; the phone layout holds up

**Composer chrome.** The input card carried a slate `#434E62` border with a blue
halo — a leftover from the pre-§56 palette that showed on every screen, since the
composer is the one element always on screen. The edge now comes from
`--border-strong` mixed with `--text-3`, depth from a warm neutral shadow
(`rgba(54,42,22,…)` on paper, neutral black on ink), and focus keeps a single
`--accent` ring instead of a blue one.

**Narrow (≤760px) fixes, found by actually rendering at 430×900**

- Two half-width charts squeezed to 165px each, y-axis gutters eating most of the
  card. They stack below 860px now (`.usage-chart-grid`), so the 14-day histogram and
  the weekly curve each get the full column.
- The tucked-under tray (checkout · rules · spend) was the last thing above the window
  edge, and the floating mascot button sat on top of it. The dock reserves 78px of
  bottom padding on phones and the rules line clamps to two lines with an ellipsis
  instead of pushing the tray three lines tall.
- Runtime Health names hug the logo again (`margin-right: auto`), so the two-column
  phone grid reads `◻ Ollama` rather than a floating label.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shots: `docs/ui-shots/narrow-chat.png`, `narrow-usage.png`, `narrow-models.png`

## §63 — Skills get a glyph that says what they do; the registry line says what it costs

**A wall of identical `</>` tiles.** Every card's lead tile came from its category, and
the whole recommended set is `Coding`, so nine different skills — review, tests,
security, frontend, graph, brainstorming, reverse-engineering, docs, creator — all
rendered the same bracket glyph. `SKILL_NAME_GLYPHS` now matches the skill name
(specific to general: audit, test, review, graph, design, brainstorm, reverse, data,
docs, creator, connector) and falls back to the category glyph, then to a monogram.
Real brands still win: Skill Creator keeps its own mark.

**"Skill Registry & Router 6076 skills · Level 1 Lean    MAX Runtime OFF — Level 1 lean
index (~4461 tok) · on-demand expand_skill"** said the level twice, in two voices,
across a very long line of mixed type. Now: `Skill Registry` plus a mono `6,076 skills`
(a count is a stat, so it is no longer green), the two link actions on the right, and
one muted mono line underneath carrying the only new fact — `Max runtime off · lean
index ~4,461 tok · skills load on demand`. Thousands separators throughout.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shot: `docs/ui-shots/premium-skills.png`

## §64 — Mission Control: a launcher with labels, a board that says it is empty, one primary per screen

### The launch form had no labels and five different heights

The Agent Manager form was a pile of inline flex rows: goal text field (full width,
no label, placeholder only), then a role `<select>` with seven options capped at
`min-width:175px`, then workspace path + `Browse…` + a bare `Git Worktree` checkbox,
then model + autonomy selects + `Launch Agent` + `Launch Squad` — three rows whose
controls each had a different height, font size and padding, and none of which said
what it was once the placeholder was typed over.

Now `.card.mc-form` with real labels: `GOAL` owns its own row; `AGENT ROLE / MODEL /
AUTONOMY` sit as three `.field`s on one row (9px mono uppercase labels, full-width
controls, 12px type); `WORKSPACE` sits next to `Browse…` with the git-worktree
checkbox turned into a bordered `.mc-check` chip; `.mc-actions` right-aligns the two
verbs. Fields collapse to one column below 720px.

### Two primary buttons were six too many

Every one of the seven Role Model Routing rows (architect, frontend, backend, tester,
browser QA, security, custom) carried a filled amber `Save`. Seven primaries on one
screen means no primary. They are now default-weight buttons that only look filled
while a row is dirty; the page keeps a single primary.

### The Empty state is a sentence, not nothing

The manager's empty list was centred text floating in a bare div. It is now
`.card.mc-empty` with `.body` at 52ch — a real object on the page, same treatment the
journal and target-audit panes got in §61.

### The wave board was three black holes

Each agent card used `<pre class="diff-box">` — the diff viewer's ink surface — to hold
a role caption ("Wave 1 · Plan"). In the light theme that renders as a solid near-black
rectangle 60px tall, three of them side by side, the heaviest thing on an otherwise
paper-coloured page. The captions are placeholders, not diffs, so they now carry
`.diff-box.is-empty` (dashed, `--surface-2`, quiet text) and the runner promotes a
block back to the console surface on the first `worker_delta` — real output still looks
like output.

`SHARED BOARD` had a heading and then literally nothing. It now opens with an
`.mc-empty` card explaining what the board is for, which removes itself on the first
`board_post`. The launch row became `.mc-launch` (input flexes, button never shrinks,
both 32px), and each agent card head became `.swarm-head`.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shots: `docs/ui-shots/mc-manager.png`, `mc-roles.png`, `mc-wave-board.png`
- staged with the reverse-excision script; index verified free of the user's in-flight
  RAM-meter work (`grep -c ram-meter` on the staged blob = 0)

## §65 — Thirty-seven declarations were pointing at tokens that did not exist

Chasing why the Team page's selected mode chip looked like a second filled button, the
computed style came back `background: rgba(0, 0, 0, 0)`. The rule was right there —
`background: var(--surface-2)` — but nothing in the stylesheet ever defined
`--surface-2`, or `--bg-elev` either. A `var()` with no fallback and no definition is
just "unset", so **37 declarations across the whole app were silently rendering
transparent**: inset panels, the selected segment chip, invite result box, empty panels,
the empty diff variant added in §64, the medallion inside the welcome step list. This is
the mechanical reason several screens still read as slightly "hollow" no matter how
carefully the type was tuned.

Both tokens now exist in both themes:

| token | light | dark | job |
| --- | --- | --- | --- |
| `--surface-2` | `#f7f2e5` | `#2a2318` | inset / recessed surface, one step under `--surface` |
| `--bg-elev` | `#fcf9f1` | `#262017` | raised chip or pill on top of a card |

Effect: the Add Teammates mode switcher now reads as a segmented control (soft beige
fill + hairline, no more competing filled button next to `Find on GitHub`), invite
result boxes and inset panels get their floor back, and the wave board's dashed
placeholders from §64 sit on real paper instead of showing the card straight through.

### Runtime health: five cards that never fit their own names

With the tokens fixed, Local Runtime Health was the next thing to break the promise
§60 made. Five runtimes share one row at 1440, ~200px each, and each pill ran
`logo · dot · name` on line one and `address · Start · tag` on line two. The tag said
`Down` — the exact same fact as the dot three pixels to its left — and the button said
`Start`. Between them they took the width the name needed, so the pills rendered
`LM S…`, `llama.cpp / …`, `127.0.0.1:…`: the name truncated and the port invisible,
i.e. the two things the row exists to tell you.

- Names no longer truncate; they get the full first line and may wrap to two.
- The redundant `Down` tag is gone. Reachable runtimes show `12 ms`; unreachable ones
  show a mono `offline` only when there is no `Start` button to explain it.
- The address keeps the full `127.0.0.1:11434` — port last, never ellipsised away.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shots: `docs/ui-shots/team-add.png`, `docs/ui-shots/runtime-names.png`
- staged blob still free of the user's RAM-meter work (`grep -c ram-meter` = 0)

## §66 — Git: a change list and a commit log instead of two walls of monospace

The AI Commit card printed working-tree changes into a `diff-box`: an ink-black rectangle
holding `M src/agent/index.ts` lines where the status letter and the path had the same
weight and the same colour. Below it, `git log` was a bare stack of `hash subject`
strings with 4px between them — no rules, no hierarchy, nothing telling you where one
commit ended and the next began. Two different things (state and history) sharing one
undifferentiated grey.

- **Changes** are now a recessed `--surface-2` panel with a hairline frame; each row is
  `status · path`, the letter small, mono and coloured by meaning — `M` amber, `S` green,
  `?` quiet — the path in 11px mono with a tooltip on overflow, hairline between rows.
- **Commits** are records: hash in accent mono, subject in `--text-2` at 11.5px on its own
  wrapping line, hairline between entries, capped with a fade so a clipped row reads as
  "scroll for more" rather than as a severed line.
- The `Ready` label that sat above the terminal *and* the `Ready — output appears here.`
  placeholder inside it is now only the placeholder.

Also demoted `Create Branch` to a default button. The Branches & PR card had three
equivocal actions stacked — `Switch`, a filled `Create Branch`, a filled accent `Open PR`
— so the outcome action is the only one that stays loud.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shot: `docs/ui-shots/git-shell.png`

## §67 — Empty states stop floating, Automations joins the form language

### The empty state was a 620px island centred in a 1100px page

`emptyPanel()` — used by Automations, Evals, Skills and the run history — emitted a
dashed box with `max-width: 620px; margin: 0 auto`, a 22px centred glyph and centred text.
On a page whose cards run the full width, that reads as an unrelated object hovering in
the middle of the content, not as "this surface has nothing in it". It also wasted the
width: a 46ch hint centred in 620px leaves the eye to find a new axis every time.

Now the panel is a card like its neighbours — full width, `--surface-2` ground, dashed
hairline, glyph leading in its own 26px tile, title and hint left-aligned in a column
(`ep-hint` capped at 64ch so it still reads as prose). One change in the helper fixes
every caller at once.

### The add-a-job bar had four placeholders and no labels

`Job name · Watch folder · src · bun run tests/run.ts · Add` — four controls in a
1050px row, each identified only by the text inside it, which then disappears the moment
you type. Same failure as the Mission Control launcher in §64, fixed the same way: a
`.field` grid with `JOB NAME / TRIGGER / FOLDER · SECS / COMMAND` as 9px mono labels,
the action bottom-aligned with the controls, the explanatory sentence moved out of the
card into a `.form-note` under it. Collapses to two columns under 900px.

### "60 seconds" was a number plus a floating word

The reminder bar read `[ 60 ] seconds [Set reminder]` with the unit sitting loose between
input and button. It is now a labelled `IN` field with the unit inside `.inp-suffix`,
message field flexing, action fixed at 116px. Same for the section's empty line —
`No reminders scheduled yet.` is quiet body text where the list would be, not a bare
span at the card's edge.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shot: `docs/ui-shots/automations-form.png`

## §68 — Cyber Security: one loud action, aligned evidence, a strip that admits it scrolls

Twelve-plus primaries on one screen: every finding row ended in a filled amber
`Fix (R/W)`, stacked down the whole page next to two default siblings. When everything is
primary, the triage list has no emphasis at all and the eye reads a column of identical
buttons instead of a column of findings. All three row actions — `Detail & Triage`,
`Review`, `Fix (R/W)` — are now default weight; the page's only filled button is
`Run Audit`, which is the one action that applies to the whole surface.

**The evidence line was two things fighting for one line.** `file:line · OWASP category`
rendered as one long mono string, so a deep path (`_to_delete/17962799636/src/agent/cyber-labs.ts:1414`)
pushed `A03:2021 Injection` onto a second line, and a short path left the category
floating at an arbitrary x. It is now `.sec-where`: a flex pair where the path truncates
(labelled with the full path in a tooltip) and the OWASP/CWE label is pinned, quiet, at
10px. Rows now share a baseline regardless of path depth.

**The tab strip.** Thirteen tabs cannot fit one row at 1440. My first attempt let the
strip wrap to two rows — and `ui-audit` rejected it with `TAB_STRIP_WRAP` and
`TAB_STRIP_MULTILINE`, which is the correct answer: a wrapped tab bar changes the height
of the page header every time a label changes. The strip stays `.seg-scroll`, and now
`markScrollingSegs()` measures every horizontal strip on load and resize, adding
`.seg-more` — a 34px right-edge mask — only when `scrollWidth` actually exceeds
`clientWidth`. A half-cut label now reads as "there is more", and strips that fit show no
fade at all.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes (the wrap attempt is why the
  gate exists; it caught a regression I would otherwise have shipped)
- shot: `docs/ui-shots/security-findings.png`

## §69 — Drawer: files you can tell apart, seven tabs that fit, two black holes that say something

### Twelve `.dylib` rows that were all the same row

`fr-name` was `flex: 0 1 auto; max-width: 58%`, so the filename shrank first and the folder
took the remainder — the inverse of what the two mean. In the Files pane that produced
`libggml-base.1.1.1.dylib` vs `libggml-metal.1.1.1.dylib` both cut at the same character, so a
list of thirty model runtime libraries read as thirty identical lines, each with a long
folder path that told you nothing you didn't already know.

The name now takes the flexible width (`flex: 1 1 auto`) and the folder is the part that
ellipsises (`flex: 0 1 42%`, quieter at 0.55 opacity). Every filename in the list is legible
in full; the qualifier gives way first.

### Seven tabs, ~361px of rail

`Files · Journal · Activity (0) · Artifacts · Terminal · Browser · Target Audit` needed about
404px inside a 409px drawer whose rail loses 34px to the close button. The result was
`T…` — the last pane was unreachable *and* unnameable. Rather than shrinking type further,
one label was costing the row what three others needed: `Target Audit` → `Target`
(`title` carries the full name), the activity count dropped to 11px muted instead of
parenthesised, button padding 7px → 6px. All seven labels now render in full with no fade.

### Two ink stages with invisible instructions

The live browser viewport was `background: #0a0a0a` with an empty-state hint coloured
`var(--text-3)` — `#75603c`, a dark brown, on near-black. Literally invisible: the pane was
a void that looked broken until you happened to type a URL. The artifact preview had the
same shape at `#121212`, with the added insult that its title (`flex: 1` inside a row of
nine controls) collapsed to `No …`.

- `.ink-empty` gives both stages text that belongs on ink (`#c9b795`, `code` chips in
  `#efe3c9`), and both stage backgrounds now come from `--code-bg` so dark and light themes
  agree about what an ink surface is.
- The artifact pane gains `.stage-wrap` + an absolutely-positioned `.stage-hint` explaining
  what lands there and what happens to it (versions, code view, per-line review).
- The artifact title wraps to two lines (`flex: 1 1 120px; min-width: 90px`) instead of
  dissolving.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shots: `docs/ui-shots/drawer-files.png`, `drawer-artifact-empty.png`, `drawer-browser.png`

---

## §70 Chat: one side had a clock, the banner had no room

Three things in the main thread were wrong in ways you notice before you can name them.

**Only the agent's turns were stamped.** `buildReplyActionsBar` prints the time under every
agent reply; the user's turn ended in four icon buttons and nothing else, so a thread read as
if one side of the conversation happened at a known moment and the other happened in a void.
The user turn now ends with the same quiet `10px` mono time, set *outside* the actions row —
that row fades in on hover, and a timestamp you can only see by hovering is not a timestamp.
It sits at the bubble's right edge, `opacity: .75`, `--text-3`.

**"Reply stopped early · Continue →" arrived cut in half.** The banner is appended *after*
the transcript has already been scrolled to the bottom, so it rendered ~28px past the fold and
the composer's top edge sliced through the line. It now scrolls into view on the frame after
it is inserted (`scrollChatToLatest(false)`, no forced jump if you had scrolled up). The
recovery affordance is now fully readable at the moment it appears — which is the only moment
it matters.

**The last turn sat on the composer.** `.chat-scroll` bottom padding went `12px → 22px`, so the
final bubble has air under it instead of touching the dock.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shots: `docs/ui-shots/chat-time-light.png`, `chat-time-dark.png`

---

## §71 Usage: an axis that hides half its days, and a Claude wearing OpenAI's mark

**Seven labels for fourteen bars.** `xAxis.data` was `12-05`-style strings and ECharts, judging
them tight at 40px per slot, silently dropped every other one. Bars stood over empty axis:
the tall 12-05 bar labelled, the 12-06 bar next to it unlabelled, and no way to tell which day
was which. `interval: 0` fixes the hiding but turns the axis into a wall of fourteen
`12-05` strings — so the axis now prints the day alone (`05`…`18`) and the card title states
the range it is showing: **Daily Tokens · Dec 5 – Dec 18**. Same information, one place each.

**Eight digits in a four-digit gutter.** `70,000,000` at 10.5px mono overflows the 52px left
grid and pressed against the card edge. Both y-axes now state their scale — `70M`, `$700` — and
the tooltip still carries the exact number.

**A zero day was drawn as a fact.** `barMinHeight: 3` (added while chasing a "dead" chart) makes
every empty day a 3px amber tick, so four quiet days looked like four small spends. Removed;
a day with no usage draws nothing. Bars also widened slightly (`barCategoryGap: 28%`) so the
strip reads as fourteen days rather than fourteen hairlines.

**The top spender wore the wrong company's mark.** `openai/claude-opus-4-5` — $613, 87 runs — is
a Claude model routed through the OpenAI-compatible proxy, so every key in that table begins
`openai/`. The row walker took the rightmost *known provider* segment and found only the route,
so Claude got OpenAI's flower while the rows below it got Anthropic's mark. The model family is
the honest answer and now wins over the route segment: `claude→anthropic`, `gpt/o1/o3/o4→openai`,
`gemini/gemma→gemini`, `llama→meta`, `qwen`, `mistral/mixtral`, `grok→xai`, `kimi→moonshot`,
`deepseek`, `glm→zhipu`.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shot: `docs/ui-shots/usage-axes.png`

---

## §72 Models: the active model read like a form field, and five idle cards looked like alarms

**The most important string on the page was inside a chip.** `Current` label, then the model
name boxed in `--surface-2` with a hairline and 3px of padding — a shape the same page uses for
filter tokens and disabled inputs. It now reads as a title: mono, 13px, semibold, no box. The
`Current` label keeps its small caps role and the meta string stays quiet beside it.

**One fact, three times.** The mock provider printed `Mock (offline demo)` in the name slot,
`offline demo · no API calls` in the meta slot, and `💻 Offline demo · no network requests` in
the privacy pill. The name is now `Mock`, the meta keeps "no API calls", the pill says only
`No network requests`.

**The 💻 / ☁️ emoji were flat black rectangles.** At 11px in this font stack they render as
monochrome glyph boxes, which read as a broken icon rather than a laptop. Removed from all five
cue strings (mock / local model / local provider / cloud provider / initial markup). The pill's
colour already carries the distinction — green border for on-device, accent for cloud.

**Five amber warnings for five things that are merely not running.** `.lm-health-hint` — the
"here is how to start this" line — was painted `--amber`, the app's warning ink (§68 uses it for
modified files). Five idle runtime cards therefore looked like five alarms, and on an idle card
the only thing that should be emphasised is the `Start` button. The hint is now `--text-3`.

**And the hints were clipped before they said anything.** Each one arrived as a full sentence —
"Run `ollama serve` or open the Ollama app" — inside a 200px pill with `text-overflow: ellipsis`,
so every card lost its actionable half: "Yun `ollama serve` or open the …". The renderer now
extracts the backticked command and leads with it (`Run` + `ollama serve` in a code chip);
for hints that describe a GUI path (LM Studio) it keeps the last two steps and drops the
parenthetical: **`Developer → Start Local Server`**. The full sentence stays in the tooltip.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shot: `docs/ui-shots/models-health.png`

---

## §73 Models → On This Machine: one empty state, one list of servers

**Five rows saying "Offline" under five cards that already say "offline".** The runtime strip
and the `Detected Inference Servers` table render the same five runtimes from the same payload;
the strip has Start buttons, hints and brand marks, the table has a bare `ollama · http://… ·
Offline` line. On a machine where nothing is running, the table was five reiterations of the
strip directly above it. Rows are now kept only for servers that answer or hold models — which
is what the table is actually good at (clickable model chips) — and when none qualify the whole
section, label included, stays out of the page.

**The seventh empty state was the only one not using the shared panel.** Every other list on
this dashboard (§67) says "nothing here yet" with the same dashed `--surface-2` card, glyph in
a 26px square, title and hint. Local models still had `.lm-note`: a plain bordered box of 12.5px
`--text-3` prose. It now calls `emptyPanel()` like the rest, with the icon and the `.gguf` code
chip the page's own vocabulary uses.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shot: `docs/ui-shots/models-local-empty.png`

---

## §74 Team & People: four cards counting what the four tabs already count

The page opened with a four-up KPI strip — `2 Members / 1 Teams / 2 Project Feed / 0 Shared Tasks` —
and immediately below it, a tab strip reading `People 2 · Teams & Projects 1 · Project Feed 2 ·
Shared Tasks 0`. The same four numbers, twice, 24px apart, one copy wearing drop shadows and a
hover lift. The strip also carried three invented sub-labels ("Shared projects", "Live handoffs",
"0 open") that described the category rather than reporting anything, and the one real fact in
it — "1 active now" — was already in the header pill as "1 online".

The strip and its stylesheet are gone. Counts live in the tab pills, which are the control you
actually press; "0 open" moved to the Shared Tasks tab's tooltip (`0 open tasks · 0 total`),
where it belongs to the number it qualifies. The page now starts with its own title and ends
525px earlier, which on a page this empty was the difference between a dashboard and a form.

**The title was set in the wrong typeface.** Every other view headlines with `.page-head h1`:
serif, 27px, weight 500. Team & People used bold sans at 26px/650 with -0.03em tracking, so the
one page about people looked like a different product than Usage or Models. It now inherits the
editorial serif the rest of the shell uses.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shot: `docs/ui-shots/team-clean.png`

---

## §75 Team feed: backticks on screen, default-blue links, and a handoff that shouted

The Project Feed escaped every message whole (`esc(m.text)` with `pre-wrap`), so the app's own
handoff note — which quotes `` `claude-opus-4-5` `` and `` `FreeLLMAPI (http://…)` `` — reached
the reader with its markdown visible. Every other surface in LightCode⁴ renders inline code;
the feed was the one place where a code span looked like a typo.

Feed notes are short, not documents, so they do not need the full chat renderer: `feedText()`
escapes first, then applies exactly three inline rules — code, bold, and bare `http(s)` URLs —
and keeps the writer's newlines. The text also gets a `68ch` measure instead of running the full
width of a 1000px card.

**Handoff messages carried three amber signals.** Amber chip in the header, amber border, and a
full `--accent-soft` wash across the body — for one fact, in a feed where the point is that
messages are comparable. The wash is gone: a single 2px `--amber` rule on the left edge marks
the message, the chip still names it, and the text sits on the same ink as everything else.

**And the links were Chrome's.** `#551a8b`-adjacent default blue-purple with a thick underline,
in a shell with no blue in it. `.team-msg a` now uses `--accent` with a 2px underline offset.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shot: `docs/ui-shots/team-feed.png`

---

## §76 Team: three empty states that were a fourth design

Team & People had three empty states — Teams, Feed, Shared Tasks — and all three were `.tm-empty`:
a solid `--surface` card with a dashed border, a 40px amber tile, and every line centred. That is
a fourth empty-state design in an app that had already settled on one (§67): the dashed
`--surface-2` panel with a 26px glyph, left-aligned title, and a `64ch` hint. Same product, same
moment ("this list has nothing in it"), four different-looking answers.

`emptyPanel()` gained an optional fourth argument so the shared panel can carry the row of verbs
these three need — the Teams presets ("+ Frontend", "+ Backend", "+ Core AI", "+ Security"), and
the Feed's "Say hello" / "Share active thread". Those rows sit under the hint, left-aligned with
the text they belong to, instead of floating centred under a centred sentence. All three call
sites now use it, `.tm-empty` and `.tm-empty-ic` are deleted (541 chars of dead stylesheet), and
the page has no bespoke empty state left.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shot: `docs/ui-shots/team-empty-tasks.png`

---

## §77 Evals: a builder with no labels

Six inputs in two flex rows, every one of them identified only by its placeholder:
`case-id`, `Task prompt...`, `Expected contains...`, `Expected tool`, `Expected file`. The moment
you typed into a box the instruction vanished, and the two verbs sat *inside* the second row's
grid as a fourth column, arriving on a third line whenever the row got tight.

It is now the same labelled row the rest of the app uses (§64 launcher, §67 automations): a
9px mono caps label above each control, `CASE ID` and `TASK PROMPT` sharing the first row,
`OUTPUT CONTAINS / TOOL USED / FILE TOUCHED` sharing the second with `Save · Run` aligned to
those inputs' baseline at the right edge. Placeholders became examples rather than names —
`auth-timeout`, `read_file`, `src/app.ts` — so an empty field still teaches.

Two smaller things in the same card: it was `max-width: 900px` and stopped 124px short of the
empty panel directly beneath it, so the page had two right edges; and the empty panel's hint now
sets `.harness/evals.json` as a code chip like every other path in the shell.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shot: `docs/ui-shots/evals-builder.png`

---

## §78 Evals: results that arrive as a bare table under the page title

Pressing `Run Benchmark Matrix` dropped a `<table class="table">` straight into `#evalOut`:
no heading saying what it was, no count of what was measured, no time, and a Time column
reading `182394ms` next to a Score column reading `96.0%` in the body font on the left axis.
Pressing `Run Core Eval` produced the same shape, so after one of each the two tables stacked
with nothing to tell them apart.

Both now render through one `evalResultCard()`: a titled card (`Benchmark matrix`, `Core eval`)
with a mono meta line — `5 models × 5 cases · 3:52 AM`, `3 of 4 cases passed · 3:51 AM` — and a
table whose numeric columns are right-aligned on a tabular mono axis, headers on the same edge
as their figures. Durations are spoken, not counted: `3m 2s`, `1m 35s`, `51s`, `<1s`. Scores get
a 54px bar beside the percentage so a 96/74/23 spread reads as a spread instead of three strings
starting with different digits. Errors no longer throw on `r.cases.map` — a response without
`cases`/`targets` renders its message in a card.

Screenshots use representative payloads (five models, four cases) rendered through the same
functions the buttons call, since a real run needs live providers.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shots: `docs/ui-shots/bench-matrix.png`, `docs/ui-shots/core-eval.png`

## §79 Cyber Security — panes that were empty said nothing, twice

Surface & STRIDE on an unstarted workspace was seven uppercase section labels
(`PERIMETER`, `TRUST-BOUNDARY MATRIX`, `WORKFLOW`, `SURFACE FLOWS`, `STRIDE`, `RAW CONFIG`,
`SURFACE ITEMS`) with nothing under three of them, and the instruction "Click Generate Map &
STRIDE" printed twice in two different shapes — once as inline text inside the matrix card,
once as a black `<pre>` placeholder that read like a broken diff.

The labels now follow their body: `syncSurfaceSections()` runs after every surface render and on
the tab switch, hiding each label together with a body that has no children. The dead `<pre>` is
gone, and the matrix placeholder is one shared empty panel — `Nothing mapped yet` — with the
empty card border dropped so it doesn't read as a box drawn around nothing.

Deep Secrets, SCA & Licenses and LLM Guardrails each explained themselves in a dashed box of
their own (`.sec-hint`: three different sentence shapes, none of them the panel every other empty
list uses). All three now go through `emptyPanel()` with a title, a real instruction, and a
glyph — `No secrets scanned yet`, `No dependency report yet`, `Guardrails not run yet`. `.sec-hint`
is deleted; `grep -c sec-hint` is 0.

One trap worth recording: the `#secTabs` handler assigns `btn.onclick`, which *replaces* any
inline `onclick` on those buttons, so hanging the sync off the tab markup never fired. It is
called from inside the switcher instead.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shots: `docs/ui-shots/sec-surface-empty.png`, `docs/ui-shots/sec-pane-empty.png`

## §80 Cyber Security — Security Scan reads as a report, not a raw dump

The pane opened on five uppercase headings over five empty lists and an empty black `<pre>`,
then filled all of them at once. Three defects sat behind that:

**It scanned on sight.** Opening the tab called `loadSecScan()`, so merely peeking at the pane
walked the workspace and spent 300ms of IO every time. The tab now opens on one empty panel
("No scan on this workspace yet") and the button is the only thing that runs it.

**Fifty findings were two hundred boxes.** Every finding carried four equal outlined chips —
severity, CWE, OWASP id, rule id — over a two-line body, so `HIGH` and `SEC-003` shouted at the
same volume and file paths started forty pixels apart depending on the severity word. Findings
now render through one `secFindingRow()`: a single fixed-width 64px chip for the severity, the
`file:line` in mono on the left, the taxonomy (`CWE-95 · A03:2021 Injection · SEC-003`) as one
quiet mono line on the right. Lists sort high→medium→low, and a long list shows the eight worst
with `Show all 44 findings` instead of an endless column. Each section label carries its own
count (`SAST findings · 44`). The raw JSON is a closed `<details>` at the bottom.

**The guardrail suite was reporting passes as problems.** `runLlmAppSecuritySuite` marks a
check with `held`, not `passed`, and the API only skipped `passed === true` — so all six
guardrails that worked ("Detected & redacted 2 synthetic secrets before send", "Blocked
`../../../etc/passwd`") were listed as medium-severity findings. That is what "6 problems"
looked like. The API now skips `held`, defaults a real failure to `high`, and returns
`guardrails: { passed, total, score }` so the label can say `6 of 6 held`.

Two smaller corrections in the same pass: findings from `_to_delete/`, `node_modules/`, `.git/`,
`dist/`, `build/` and `vendor/` are filtered out of the report (a soft-deleted copy of a file was
doubling every finding and pointed at a path that no longer exists), and the OWASP checklist no
longer labels a covered category `MEDIUM` — it says `21 HITS`, or `REVIEW` when no automated
check covers it at all.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shots: `docs/ui-shots/sec-scan-empty.png`, `sec-scan-report.png`, `sec-scan-coverage.png`

## §81 Cyber Security — Cyber Labs loses the emoji and the loose grid

Cyber Labs is the densest pane in the app: six cards, each with its own title markup
(`<strong style="font-size:12px">`, `<div style="font-size:13px;font-weight:600">`), its own
description style, and an emoji in front — 🧬 🧪 📶 🖥 👥 — plus nine emoji on the Python tool
buttons. At 11px in this font stack several of those render as boxes, and the grid of module
names was five bare `label`s with a checkbox each, so the pane read as a form dump rather than a
control surface.

- Decorative emoji removed from every heading and button in the pane. The two `⚠` glyphs on
  Kill Switch / Kill All stay: those are warnings, not decoration.
- One title/description voice for all six cards (`sec-intro-t` / `sec-intro-d`), and
  "Python-Assisted Tools:" became the same mono small-caps sub-label used elsewhere.
- Modules and Python tools sit on a real grid of chips (`.cy-mod`: hairline, 8px radius, hover)
  that reflows at `minmax(132px, 1fr)` instead of forcing five equal columns.
- Two output `<pre>` blocks were painted with `var(--bg-2, #111)` — a token that exists in
  neither theme, so the Python output fell back to near-black in the light theme. Both are
  `--surface-2` with a hairline now.
- The wireless client / deauth-count inputs were too narrow to show their own placeholders; they
  got the width and a `title` explaining what leaving them empty does.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- shot: `docs/ui-shots/sec-cyber-labs.png`

## §82 Cyber Security — the other six panes get the same voice, and `--bg-2` gets defined

Local REA, Workbench Chat, Scanners, OWASP, Permission Log and Bug Bounty each opened with a
title that had its own markup and, in Bug Bounty, its own emoji (🐛 📋 📊 🔍 📄). They now use the
same `sec-intro-t` / `sec-intro-d` pair as the rest of the section, and the decorative emoji are
gone. Scanners' mode switch and OWASP's progress label picked up the mono small-caps treatment.

Three functional fixes rode along:

**`--bg-2` never existed.** The project canvas and the Bug Bounty output blocks painted
themselves with `var(--bg-2)` and `var(--bg-2, #111)` — one token that is defined in neither
theme, so the fallback won and the panels came out near-black on a cream surface. Both themes now
define `--bg-2` as `--surface-2`; that repairs the project canvas too.

**Findings was a card with nothing in it.** The Bug Bounty findings list only rendered its empty
message after the first add/remove, so the card opened as a bare bar with three buttons. Opening
the tab now renders it, through the shared `emptyPanel()`.

**The audit trail read every row twice.** `task_write`, `grep` and `create_artifact` rows printed
the tool name and then the tool name again on the detail line, and every row carried a `· 3ms`.
The detail line is dropped when it equals the tool name, and durations only appear from 250ms up
where they actually distinguish slow work. The empty state is the shared panel.

Also honest about scope: stripping the emoji entities across the security section also caught a
handful outside it — the Models runtime sentence (`💻 Local requests…`, now plain words) and the
artifact pin marker, which was restored as the word `pinned ·` instead of an emoji. Pinning stays
visible; nothing else in Models changed shape (checked by screenshot).

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shots: `sec-rea.png`, `sec-scanners.png`, `sec-owasp-pane.png`, `sec-audit-trail.png`,
  `sec-bugbounty.png`

## §83 Git & Shell — the terminal stops being a black hole, and two lists get names

Two problems, both about a reader having to guess:

**An empty terminal was a 400px black rectangle.** `#termOut` was a `.diff-box` stretched with
`flex: 1` and its text coloured `--text-3` — a cream-theme ink — so "Ready — output appears here."
was near-invisible on near-black, and the block dominated a cream page with nothing in it. It now
carries `is-empty` until the first command runs: dashed hairline, `--surface-2`, normal ink,
same footprint so the card doesn't jump when output arrives. `runCmd` drops the class when it
writes a result.

**AI Commit stacked two lists with no labels.** Uncommitted changes and the commit log sat one
after another inside one card, so the second list read as more changed files. Each now has a mono
small-caps label (`UNCOMMITTED`, `RECENT COMMITS`). The changes list max-height moved from 154 to
132px so a row isn't bisected by the scroll edge before the fade starts.

## §84 Automations — the one empty state that was a bare sentence

Jobs and Recent runs already used the shared empty panel; the in-chat reminders list said
"No reminders scheduled yet." in plain muted text with no hint about what to do next. It now
reads as a sentence that tells you where the control is, in the same muted tier and size as its
neighbours.

**Verification (both)**

- `ui-audit` — 11 views, 0 error / 0 warning, 12 notes
- `tests/run.ts` — 307 passed, 0 failed
- shots: `docs/ui-shots/git-terminal-empty.png`, `docs/ui-shots/automations-empty.png`

## §85 The UI was being edited in a file the app doesn't read

Every UI change since §42 was committed to `src/ui/dashboard.html`, and that is the file the dev
server reads. But a packaged app does not read it: `scripts/build-installer.ts` copies the HTML
once into `Contents/Resources/ui/dashboard.html`, and the engine prefers whatever sits on disk
next to it. The snapshot in `release/LightCode4.app`, `/Applications/LightCode4.app` and
`desktop/engine-resources/` was dated Dec 8–16, so the running app kept drawing October-era
markup while the repo moved on for eight days of sections. That is why the changes were hard to
see.

`npm run ui:sync` (`scripts/sync-ui.mjs`) copies `src/ui/dashboard.html` into every built copy
that exists on this machine — `desktop/engine-resources`, `release/`, the three
`desktop/dist/*` bundles, `~/Applications` and `/Applications` — and skips the ones that aren't
built, so it is safe to run from a plain checkout. The served HTML already goes out with
`Cache-Control: no-store`, so a window reload is enough; no rebuild needed.

**Verification**

- `node scripts/sync-ui.mjs` — 6 copies updated, 2 skipped (not built), 1692 KB each
- the installed app's copy now contains `secRenderList` and `--bg-2: #f7f2e5;`

## §86 Frosted glass shell (direction C)

Direction C was rejected two weeks ago as "glow for glow's sake". Re-reading it against what the
UI actually lacks, the objection was to the *glow*, not the glass: what reads as cheap is saturated
aurora fighting the content, and what reads as expensive is a light field that the panes sit in
front of. So this takes C's material and keeps A/B's discipline — same type scale, same tokens,
same hairlines, no new accent.

**What changed**

- `--glass`, `--glass-strong`, `--glass-edge`, `--glass-hi`, `--glass-shadow` and four aurora
  tokens, defined for both themes. Nothing else in the palette moved.
- `body::before` paints the light: four wide radial orbs (warm gold, clay, sage) at ≤0.46 alpha,
  blurred 10px, fixed behind everything.
- The canvas had to stop being opaque — it was `.canvas-shell`, not `.main-col`, that covered the
  viewport with `var(--bg)`. That element is now transparent, and so is the tab strip.
- Floating objects only: sidebar, active tab chip, `.card`, `.modal`, `.model-popover`,
  `.task-bar`, `.slash-menu`, `.lib-decisions` and the composer get `backdrop-filter`, one soft
  drop shadow and a top-edge highlight. Scroll containers stay clear so long lists don't smear.
- Cards go 12px → 18px radius, and nested cards fall back to `--surface-2` with blur off, so small
  type never sits on two layers of translucency.
- The active tab's concave fillets are retired: they were drawn against an opaque canvas and seam
  when the tab is translucent. It is a chip on glass now.
- `@supports not (backdrop-filter)` falls back to `--surface` everywhere, and
  `data-contrast="strong"` is untouched — it only redefines text and border tokens.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes (unchanged)
- light + dark screenshots re-taken at 1440×900: `docs/ui-shots/glass-models.png`,
  `glass-chat.png`, `glass-models-dark.png`

## §87 The rest of the shell joins the glass

§86 changed the material but only the surfaces that were already `.modal` or `.card`. Sweeping
every view afterwards turned up five things that were still drawing their own opaque box and
therefore looked cut out of the new field.

**Fixes**

- **Settings sheet** (`#appSettingsBg .st-modal`) sets `background: var(--bg)` and its own 16px
  radius, so it never picked up the modal rule. It is glass now, 18px, with the rail at 72%
  `--surface-2` and a glass hairline between rail and pane.
- **The scrim behind every modal** was `rgba(0,0,0,.62)` with a 6px blur — a black sheet that
  dragged the palette cold and greyed the translucent settings rail. It is a warm `--scrim`
  (rgba(54,42,22,.26) light / rgba(0,0,0,.52) dark) with `blur(14px) saturate(120%)`, so the page
  behind reads as defocused rather than dimmed.
- **The drawer** (`Files / Activity / Artifacts / Terminal`, docked or fixed overlay) painted
  `--sidebar`. It is glass, and its left border uses `--glass-edge`.
- **Empty panels** used a solid `--surface-2` fill, which made the quietest state on the page the
  whitest object on it. Now 55% `--surface-2`, dashed edge kept, 14px radius. This one rule covers
  evals, automations, missions, security, bug bounty and library at once.
- **The aurora lost its fourth orb.** The clay blob at 20%/84% landed behind the composer in chat
  and made the lower canvas muddy; three orbs (gold top-left, clay top-right, sage bottom) carry
  the light without a dead corner.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `tests/run.ts` — 307 passed / 0 failed (128s)
- Screenshots: `docs/ui-shots/glass-settings.png`, `glass-settings-dark.png`, `glass-evals.png`,
  `glass-security.png`, `glass-skills.png`

## §88 The transcript and the drawer

Two surfaces the glass pass had not touched, both caught in one screenshot: the chat column and
the drawer open beside it.

- **Your own message** was still a solid `--composer` slab. On the light field it read as a hole
  punched in the page, and it was the brightest object on screen when the conversation was empty.
  It is 74% composer over a 14px blur with the glass hairline now; the tail radius is unchanged.
- **Every drawer pane opened with a white band.** `.dpane-head` and `.dpane-form` each painted
  `background: var(--surface)` inside a drawer that is already a surface — seven panes, seven
  white strips. Both are transparent, hairline kept.
- **A scrolled line was cut dead** against the tab strip, mid-glyph, with no transition. The
  transcript now fades over its first 10px, so the thread reads as continuing under the chrome
  instead of being guillotined by it.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/glass-chat-drawer.png`

## §89 Security panes, one at a time

§82 gave the security panes a shared voice; this walks four of them and fixes what the shared voice
had hidden.

- **Local REA had no empty state at all.** The pane was a single input card — before you pointed it
  at a binary, the page was one box and a lot of paper. There is a `Nothing inspected yet` panel
  now, which hides itself the moment a report renders.
- **Workbench Chat marooned its own intro.** The sentence explaining Read-Only vs Read & Write sat
  at the top of a 240px log with nothing under it, reading as a stray banner. It is centred in the
  log and capped at 62ch, so it reads as a paragraph in a space that is obviously waiting.
- **Nested cards went opaque.** `.card .card` used solid `--surface-2`, which turned the Bug Bounty
  Scope Parser / CVSS / 7-Question blocks into lighter slabs stacked inside a glass card. 45%
  now — nesting reads as a rule, not as a second surface.
- **The last grotesque heading is gone.** Git & Shell's `GitHub` h2 was 19px/650 sans, the only
  section heading in the app not in the serif title family; it is 19px/500 serif now.
- **`.git-changes` and `.git-log` masks** were unprefixed only, so older Chromium builds got a hard
  edge instead of the fade. Both carry `-webkit-mask-image`.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/sec-rea-empty.png`, `docs/ui-shots/git-github-serif.png`

## §90 Library index & the settings sheet

The Library was the last view still built like a table on paper: four KPI cards, a filter bar, then
one opaque `--surface` panel running from `UNFILED` to the fold with 400 rows inside it.

- **`.pv-list` is 55% now**, with a `--glass-edge` hairline and the 16px card radius. Rows already
  had `pv-row + pv-row` hairlines, so the list reads as an index rather than a sheet. No blur — a
  list this long should not pay 30px of backdrop-filter per frame.
- **The settings sheet was a solid `--bg` plate.** It sat on the blurred scrim and looked like a
  screenshot of paper pasted over the window: `--glass-strong` + 30px blur + `--glass-edge` +
  `--glass-shadow`, radius 18 → 20, with a `@supports not (backdrop-filter)` fallback to `--bg`.
- **`.st-group` was solid `--surface`** inside that sheet, so every settings pane was a bright card
  in a bright card; 52% now, same rule as nested cards in Bug Bounty (§89).

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/glass-library.png`, `docs/ui-shots/glass-settings-appearance.png`

## §91 Dark parity

Everything from §86 on was checked in light first and assumed to hold in dark. It mostly did; two
things did not.

- **The aurora was below the noise floor.** At `.20 / .22 / .16` the three pools sat under the grain
  of a `#14110c` field, so every page below the fold read as black paper and dark looked like a
  different, flatter product than light. `.26 / .26 / .20` — still a glow, not a gradient. Library,
  Models and Security were the three places it was most obvious.
- **Placeholders had no colour at all.** No rule set `::placeholder`, so every field used Chromium's
  built-in grey. On the old white cards that was fine; on the dark field the eval builder's
  `Ask the agent to do one thing, in one sentence` and Models' search hinted at nothing, and a
  filled-looking empty box is worse than no hint. One rule, both themes, `--text-3`, `opacity: 1`.

Also re-shot the security panes in dark — Bug Bounty, Deep Secrets and Scanners all carry the glass
tokens without needing per-pane overrides, and the dashed empty panels stay readable on `--glass`.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/glass-dark-evals.png`, `glass-dark-library.png`, `glass-dark-scanners.png`

## §92 The security tab strip, measured rather than guessed

Thirteen tabs, one row, and at 1440 the row was 1132px wide in a 1018px box — so `Bug Bounty` was
half-cut at the edge and the fade was supposed to explain why. It didn't; a label sliced mid-word
reads as a layout bug every time.

Instead of wrapping the strip (the audit contract is one-row scroll) or shrinking the font, four
labels were saying more than the pane needed:

| was | now | pane |
| --- | --- | --- |
| Audit & Findings (98px) | Findings (60px) | `.sec-pane[data-stab=audit]` |
| SCA & Licenses (97px) | SCA (41px) | dependency / licence report |
| Surface & STRIDE (110px) | STRIDE (58px) | attack surface |
| Permission Log (94px) | Permissions (78px) | the permission audit |

970px into 970px at 1440 — the whole strip fits, the fade switches itself off, nothing is clipped.
Each button keeps its full name in `title`, and `data-stab` never moved, so every `#secTabs
button[data-stab=…]` caller (the cross-view jump buttons, the audit report links, the probe scripts)
still resolves. Below ~1400 it overflows again and `.seg-more` brings the fade back on its own.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/glass-security-tabs-dark.png`

## §93 Mission Control

The densest view was already the calmest — the launcher, KPI row and role matrix all sit on glass.
Three things were still speaking their own dialect.

- **Mission Control and the swarm feed each had a private empty state.** A centred sentence in a
  `card`, while every other view uses `emptyPanel()` with a glyph, a title and a hint. Both are the
  shared panel now — `No missions yet` and `Nothing posted yet` — and `.mc-empty` has no callers left,
  so the rule is gone rather than orphaned.
- **The three swarm stages read as three empty inputs.** Each stage's placeholder is a
  `.diff-box.is-empty`, which was filled with solid `--surface-2` and a `--border-strong` dash: inside
  a glass card that is a solid pale block with a heavy outline, i.e. a field waiting to be typed in.
  Outline only, `--border`, no fill — the stage label is now the only thing in the box, which is what
  a stage that hasn't run yet should say.
- **Role Model Routing** needed nothing: its seven rows are one `.pv-list` and inherit §90's 55%
  panel, and the model/autonomy selects already read as the same control language as the launcher.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/glass-mission-empty.png`, `docs/ui-shots/glass-swarm-board.png`

## §94 The eval results table, judged on real rows

Every previous pass over Evals & Matrix looked at the empty state, because the results table only
exists after a run. This pass ran it — `Run Core Eval` (3 mock cases) and `Run Benchmark Matrix`
(3 models × 3 cases) against the live server — so the table could be judged with content in it.

- **`.table` was the last opaque paper surface in the app.** Solid `--surface`, so inside a glass card
  the result table was a white grid dropped onto cream. 55% now, same number as `.pv-list` (§90).
  Usage Over Time's `BY MODEL` table gets the same fix, in both themes.
- **`.table th` was a filled `--hover` band.** On paper that separated head from body; on glass it was
  the brightest stripe in the view — 31px of beige above three rows of data. Transparent, and the
  hairline that was already under it does the separating.
- **`.eval-res-head`** had the same problem via `--bg-elev`; transparent, hairline kept.
- **Score bars** were 54×4px. At 100% and 33.3% the fill is the only thing distinguishing the rows and
  4px is too little to carry it: 72×5px, track at 65% so an empty bar recedes.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/eval-results-table.png`, `eval-benchmark-table.png`, `usage-table.png`

## §95 Git & Shell, judged on a real diff

The diff viewer had only ever been photographed empty — a repo with no changes cannot show whether
the reader works. This pass built a scratch repository (`/tmp/lc4-gitws`: one commit, then two
modified files and one untracked), started the server against it, and pressed **Review Changes**.

- **The diff ink was the light-theme palette on a dark surface.** `.diff-add`/`.diff-del` used
  `--green: #346b3b` and `--red: #b24034`, which are mixed for cream paper. `.diff-box` is `--code-bg`
  in *both* themes, so added lines were about 2.2:1 — the entire right half of a diff read as dim grey.
  The box now has its own ink (`#7bc47f` / `#e57368`, the values the dark palette already used for a
  dark field), so a diff is legible in light and dark without touching either palette.
- **`.diff-box` capped at 240px**, which cut a three-file diff off one line into the second file. 360px
  now — the page scrolls anyway, so the box may as well show a screenful before it starts its own.

Everything else in the view held up with content: the uncommitted list is one 60% panel with
hairlines, the terminal's empty state is the shared dashed panel, and the severity summary line
reports `Reviewed 2 file(s) (+9/-2)` correctly against a real tree.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/git-review-populated.png`, `git-diff-legible.png`

## §96 Team & People, the three tabs that were always empty

People had been checked; Teams & Projects, Project Feed and Shared Tasks had only ever been seen with
no data. All three carry real state on this workspace (one team with two members, two feed messages),
so this pass looked at them filled.

- **The feed shell was another app's screenshot.** `.tm-feed-shell` painted solid `--surface` with its
  own `0 4px 18px` drop shadow, and its top bar, body and composer each painted `--bg-elev` on top —
  four opaque bands stacked on a glass page. Glass shell (55% + 26px blur, `--glass-edge`,
  `--glass-shadow`) with transparent bands and hairline rules; `@supports` fallback to `--surface`.
- **Feed messages were solid `--bg-elev` cards** — sheets inside the panel. 58% + a `--glass-edge`
  hairline; the handoff's amber left rule stays the only strong signal in the feed.
- **A single team rendered at exactly half width.** `.tm-card-grid` used `repeat(auto-fill,
  minmax(320px, 1fr))`, so the empty second track stayed reserved and the one real card stopped
  mid-page. Stretching it to `1fr` was worse (a 1100px card holding five short lines), so the tracks
  are capped: `minmax(320px, 480px)`. One team is 480px wide and looks deliberate; three still tile
  two-up.
- **`.tm-team-card` had a gradient into solid `--surface`**; it now lands on 58% glass at the same
  angle, so the header glow still reads.
- Shared Tasks needed nothing — it already uses the shared `emptyPanel()`, which is what a task list
  with no tasks should look like.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/team-groups.png`, `team-feed.png`, `team-tasks.png`

## §97 The overlays: palette, slash menu, drawer

The last unlit surface was the floating one — the command palette, the slash menu and the right
drawer all live above the page, so none of the earlier passes had looked at them.

**Command palette (⌘K)**

- **It was the one place where glass read as dirt.** `.modal` at 34% over the blurred scrim turned
  the list dingy grey while the input band above it stayed bright cream, so the panel looked like two
  materials. The palette's sheet is 86% `--surface` — legible first, glassy second, which is the right
  trade for a keyboard surface.
- **Arrow keys and Enter were never wired.** `renderPal` built the rows, gave each an `onclick`, and
  stopped: ⌘K → type → Enter did nothing, and there was no visible selection to aim at. `↑`/`↓` move a
  `.sel` row, `Enter` runs it, hovering moves the selection, and the first row is selected on open.
- **The 300px list sliced its last row mid-text** with no sign it scrolled; `pal-more` fades the
  bottom 18px only while the list actually overflows.

**Slash menu (/ in the composer)**

- **It had no plate at all.** `.slash-menu` is anchored inside `.composer-card`, which is itself a
  backdrop-filter surface; the glass rule for `.slash-menu` also sat later in the sheet than its own
  `background`, so the menu composited to 34% and twelve commands floated over the transcript with the
  retry banner and the mascot reading straight through them. It now carries its own opaque
  `--surface` plate and is explicitly excluded from the floating-surface glass group.
- **`justify-content: space-between` pushed every description to the far right of a 900px menu** —
  `/brag` at the left edge, its meaning 700px away. Command column is fixed at 92px and the
  description flows beside it, one line, ellipsised.

**Right drawer**

- Checked against a live PTY: the tab rail scrolls under its fade, the close button sits on its own
  plate, and the terminal body carries `--code-bg` in both themes. Nothing to change.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/palette.png`, `slash-menu.png`, `drawer-terminal.png`

## §98 Approval cards and the queue dock

The last two components that only exist in a runtime state: an approval card appears when a tool call
waits on you, and the queue dock appears when you keep typing during a stream. Both were mounted
directly with synthetic requests — one low-risk file write with a two-hunk diff, one high-risk
`rm -rf build && npm run build` — so they could be judged with content.

- **The approval card sized itself to its longest line.** `align-self: flex-start` in a flex column
  means "as wide as my content", so a 640px-max card rendered at **348px** in a 960px column and every
  line of the diff wrapped. `align-self: stretch` (still capped at 640) — the diff now reads at its
  natural width and the three footer buttons sit at the card's edges instead of bunched in the middle.
- **It was solid `--surface` inside a glass transcript.** 62%, same rule as nested cards (§89) and feed
  messages (§96), with the shadow eased from `.08` to `.06` so it stops reading as a cut-out.
- **The queue dock** needed nothing: rows, per-row lift/remove/more, `Send all ↑` and `Clear all` all
  render correctly, and the composer lift (`.composer-card` gets `--queue-lift`, so the perched mascot
  sits flush on the dock's top border) works with the dock at two rows.

**Verification**

- `ui-audit` — 11 views, 0 error / 0 warning / 12 notes
- `docs/ui-shots/approval-card.png`

## §99 — Landing page

The first artefact outside the app itself: a one-page site for LightCode⁴, in the tone of an Apple
product page but in the product's own palette — nothing borrowed, nothing invented.

### What it is

- `site/index.html` — one self-contained file. No framework, no build step, no webfont request
  (display type is the system serif, UI is the system sans, code is the system mono).
- Copy is written from the surfaces themselves, not from a template: 11 sections, one per view,
  each with a claim, two lines of prose, three micro-facts, and a real capture.
- Sections: hero → the surface index (all 11 named, dark band) → Sessions / Library / Models /
  Usage / Mission Control / Evals & Matrix / Git & Shell / Cyber Security / Team & People /
  Skills & Connectors / Automations → night mode (two dark captures) → overlays (⌘K palette,
  slash commands, approvals, settings sheet, diff) → craft numbers → specifications table →
  closing statement.
- Imagery is the real app. Every capture is a `docs/ui-shots` PNG, re-encoded to JPEG (max 2200px,
  q82) and hosted through the platform's image store, so the page ships at ~40 KB of HTML.

### Design decisions

- **One accent, borrowed from the app.** `#8b6c35` gold, warm paper `#f5efdf`, night `#14110c`.
  The aurora behind the hero is the same three radial pools the dashboard paints behind its glass
  (`body::before`), so the site and the product read as the same material.
- **Editorial structure, not a feature grid.** Each chapter is a two-column head (claim left,
  prose + facts right) over a full-width capture. Full width matters: at 1200px a 1440×1000
  capture still reads.
- **The nav follows its background.** A scroll handler measures which band sits under the nav's
  centre line and swaps paper glass for dark glass, so the bar never turns muddy over the night
  sections.
- **Overlay captures were re-cropped by hand.** The palette, slash menu and approval cards are
  2× crops around the panel itself (580×400 / 640×420), not the whole window shrunk to illegibility.
- **Motion is one observer.** `.reveal` fades 18px up on entry, disabled under
  `prefers-reduced-motion`; there is no parallax, no counter animation, no scroll hijack.
- **Mobile is a real layout.** Below 560px the display type drops to 8.2vw, gutters to 22px, the CTA
  returns to the right edge; pages measure 390px with no horizontal overflow.

### Verification

- No console errors, no page errors; every image decodes (`naturalWidth > 0` on all 19).
- Desktop 1440×1000 and mobile 390×844 both captured, no horizontal scroll (`scrollWidth == 390`).
- Screenshots: `docs/ui-shots/landing-hero.png`, `landing-index.png`, `landing-sessions.png`,
  `landing-night.png`, `landing-overlays.png`, `landing-craft.png`, `landing-specs.png`,
  `landing-close.png`, `landing-mobile.png`.
- Published as a doubao-html page (app `app_17m7yw02kd7`), release finished.

### Note for the repo

`site/assets/` holds the working set of captures (PNG + the JPEGs that were uploaded); it is
ignored. The deliverable is `site/index.html` alone.

---

## §100 — Landing page, second pass: interactive, responsive, polished

The first landing page was a beautiful static document. This pass makes the same page *do*
things without adding weight: no framework, no dependency, no second file — still one
`site/index.html` with inline CSS and inline vanilla JS (~57 KB of HTML, images referenced by
hosted URL).

### What became interactive

- **Two complete themes.** `data-theme="paper" | "night"` on `<html>` swaps the whole token set
  (paper, card, ink, gold, hairlines, band, shot edge/shadow, aurora). The choice persists in
  `localStorage`, starts from `prefers-color-scheme`, and keeps `<meta name="theme-color">` in
  sync so the browser chrome follows. The button is a sun in paper, a moon at night.
- **Thin scroll progress bar** pinned above the nav, driven from one `requestAnimationFrame`
  scroll handler (progress, nav state, active link, back-to-top and aurora drift all read the
  same frame — one listener, no per-feature handlers).
- **Nav that matches its backdrop.** Rather than probing a single pixel, the bar samples the
  120 px strip directly under it: if a dark band covers more than half of that strip, the glass
  turns dark and the wordmark/links/CTA invert. This is the fix for the earlier "muddy bar over
  the night chapter" — the boundary case that a centre-line probe gets wrong.
- **Active section** marked in the nav by whether a nav-target section actually spans the
  viewport line 96 px down; nothing is highlighted when you are between chapters.
- **Mobile drawer.** Below 900 px the links collapse into a glass sheet under the nav, numbered
  01–06 in mono, closing on link tap and reporting `aria-expanded`.
- **Hero tilt.** On fine pointers only, the hero capture rotates ±2.2° / ±1.6° on a
  `perspective(1500px)` transform, throttled by `requestAnimationFrame`, reset on leave.
  Disabled for touch and for `prefers-reduced-motion`.
- **Lightbox over all 19 captures.** Click or Enter opens the shot at full size over a blurred
  band; ← → walk the set, Esc closes, clicking the backdrop closes, the counter reads
  `n / 19`, and the caption comes from `data-caption`. Focus moves to the close button and
  returns to the shot it was opened from.
- **Counters** animate 11 / 307 / 1 once on entry (0 stays static — it is the point).
  900 ms, cubic ease-out, plain text swap; no library.
- **Back to top** fades in past one viewport and is a real button.
- **Anchors** smooth-scroll with the sticky nav height subtracted, so no chapter title hides
  under the bar. `prefers-reduced-motion` turns all of it off — including the reveal observer,
  which then just marks everything visible.

### What became responsive

- Breakpoints at 1180 / 1024 / 900 / 860 / 620 / 400 px, each with a job: surfaces 4→3→2→1
  columns, overlays 3→2→1, night pair 2→1, chapter head two-column→stacked, spec rows
  label-above-value, and a genuine mobile hero (h1 at 9.4vw, the platform list dropped from the
  eyebrow so it stops wrapping to three lines, CTAs stacked full width).
- The lightbox shrinks its own gutters below 620 px and hides the footer hint.
- `scrollbar-gutter: stable` so the layout does not jump when a lightbox locks the body.

### Polish that is not visible as a feature

- Every capture is wrapped in `[data-zoom]` with a `⤢` corner tag that only appears on hover, so
  the page reads as content rather than as a gallery of clickable tiles.
- Durations are 200–380 ms on `cubic-bezier(.16,.84,.28,1)` — fast enough to feel immediate,
  slow enough to read as material.
- The dark nav is `rgba(16,13,9,.9)` rather than a `color-mix` of the band, which was rendering
  a brown-grey wash over the night chapters.
- Focus rings are real (`:focus-visible`, gold, 3 px offset) because the whole page is now
  keyboard-drivable: shots are `role="button"` with labels.

### Verification

- Desktop 1440×1000: `scrollWidth == 1440`, 20/20 images decode, 0 console errors, 0 page errors.
- Mobile 390×844 @2×: `scrollWidth == 390`, drawer opens/closes, no horizontal overflow.
- Interactions checked programmatically and by capture: theme toggle flips
  `data-theme` to `night`; lightbox opens (`lb open true`), ← advances to `3 / 19`, Esc closes;
  counters reach 307; progress bar reads 100% at page end; back-to-top appears.
- Nav band switching verified section by section (`surfaces=true night=true overlays=false
  sessions=false`), i.e. dark glass exactly on the dark bands.
- Screenshots: `landing-hero`, `landing-index`, `landing-sessions`, `landing-night`,
  `landing-overlays`, `landing-craft`, `landing-specs`, `landing-close`, `landing-theme-night`,
  `landing-theme-night-library`, `landing-lightbox`, `landing-mobile`, `landing-mobile-menu`,
  `landing-mobile-overlays`, `landing-mobile-craft`.
- Republished to the same app (`app_17m7yw02kd7`), release `7720778342589123512` finished.

### Files

- `site/landing.v2.html` — the authoring copy, `{{hero}}`-style placeholders for the 20 hosted
  URLs; kept in the repo so the page can be regenerated without editing baked URLs.
- `site/index.html` — the same file with placeholders resolved (the deliverable).
- `site/landing.template.html` — kept identical to `index.html` for continuity with §99.

## §101 — Authorized Cyber Security container runtime (SEC-101)

The Cyber Security backend gained a fixed-profile container execution path for
authorized engagements rather than an unrestricted shell or arbitrary-code runner.

- Added `src/agent/security-runtime.ts` with the tool/content manifest, target and
  engagement validation, offensive-mode gating, bounded approval tokens, hash-chained
  audit events, hardened Docker argv generation, Kali image generation and official
  content provisioning.
- High-risk credential, exploit, persistence and provisioning actions consume an
  approval bound to engagement, tool, risk tier, target and optional argument hash.
- Containers use a read-only root filesystem, non-root UID, dropped capabilities, no-new
  privileges, resource limits and no Docker socket/host network by default. `NET_RAW` is
  available only for explicit scanner profiles that require it.
- Added cross-platform preflight and one-command image build scripts:
  `npm run security:preflight` and `npm run security:image`.
- Added `docs/SECURITY-RUNTIME.md` covering the execution model, approval/audit storage,
  Linux/macOS/Windows-WSL2 matrix, local model endpoint networking and remaining egress,
  specialist-container, SBOM and UI wiring work.
- Added `tests/unit/security-runtime.ts`; the targeted suite is 11/11 passing, and the HTTP
  contract suite passes 37/37.
- Added the local HTTP API in `src/ui/routes/security-runtime.ts` and a **Container Arsenal**
  tab in Cyber Security for catalog browsing, bound approval creation, execution, image/content
  provisioning and audit verification. The dashboard JavaScript passes `node --check`.
- Image/content provisioning also fails closed unless offensive mode is enabled.

The runtime deliberately does not expose a shell command, host Docker socket, host
network, `NET_ADMIN`, or arbitrary downloaded payload execution path. Container isolation
is not a substitute for an egress firewall/proxy; high-risk runs currently require an
explicit unfiltered-egress acknowledgement until network policy enforcement is wired.

Full suite at this point was 420 passed, 2 failed. The two failures are unrelated WIP:
`docs/index.html` is stale relative to `site/index.html`, and `tests/unit/toolchain.ts`
has an incomplete recipe assertion against the uncommitted `toolchain.ts`.
