# Locally Uncensored parity map for LightCode⁴

Scope: a local-first, agentic coding/chat/runtime product. The reference is
`PurpleDoubleD/locally-uncensored` v3.1.9 at commit `d852e4bf0560fbdc1e006c9f3f76f0a98d06c750`.
This is an independent architectural reimplementation; AGPL-3.0 source must not
be copied into LightCode⁴ without a compatible license/legal review.

“Uncensored” in the reference primarily means community/abliterated model
weights and user-controlled local models. It does **not** mean removing command
approvals, filesystem containment, secret protection, audit, or authorized
engagement scope. LightCode⁴ can support user-owned local models and explicit
break-glass policies, but high-risk actions remain fail-closed unless the user
has authorized them for the exact target, arguments, workspace, session, and
expiry.

## Current source map

| LU subsystem | LightCode⁴ equivalents | Gap / next implementation |
|---|---|---|
| Local model discovery, download, quantization, VRAM planning | `src/agent/local-inventory.ts`, `lmstudio.ts`, `lmstudio-cli.ts`, `local-model-paths.ts`, model settings/store, GPU runtime and GGUF metadata tests | Add one canonical provider capability/health facade and deterministic model-fit report across Ollama, LM Studio, llama.cpp, vLLM, and bundled engine. |
| OpenAI-compatible router, qualified model IDs, streaming rewrite, loopback token auth | `src/agent/model-relay.ts`, `src/agent/gateway.ts`, local OpenAI shim tests | Verify route/auth/SSE chunk behavior and add explicit upstream credential stripping and per-model rate/quota policy. |
| Chat, attachments, vision, RAG, memory, compaction, citations, branches/forks | `context.ts`, `rag.ts`, `system-memory.ts`, `prompt-budget.ts`, `session.ts`, `vision-bridge.ts`, `checkpoint.ts`, session graph/branch stores | Consolidate durable message/context migrations, citations, and branch restore tests; add compaction budget replay. |
| Agent tool loop, parallel read-only calls, dependency serialization, cancellation | `harness.ts`, `tools/registry.ts`, `bg-process.ts`, `tasks.ts`, `subagent.ts`, `swarm.ts` | Expose run cancellation and mutable-call serialization as stable tool-run metadata; add execution-order and cancellation tests. |
| Tool approval and argument binding | `permissions.ts`, `autonomy.ts`, `command-approvals.ts`, `security-runtime.ts`, `security-suite.ts`, `unattended-guardrail.ts`, `src/ui/routes/security-runtime.ts` | Generic hash-bound expiring approval tokens, chat filesystem/egress grants, and bounded autonomy profiles are implemented. Remaining work is dashboard profile editing and live approval consumption through every long-lived execution path. See [AUTONOMY-PROFILES.md](./AUTONOMY-PROFILES.md). |
| Per-chat filesystem root, path traversal protection, connected folders | `projects.ts`, `folder-import.ts`, `project-trust.ts`, `command-context.ts`, built-in file tools and `allowedDirs` | Add chat-scoped workspace grants, canonical path resolution, symlink escape tests, and a hard deny list for credentials/shell startup/Git auth/app data. |
| Native OS sandboxing | Docker/Kali runtime, `security-preflight.mjs`, `security-image.mjs` | Add optional host sandbox profiles for macOS Seatbelt, Linux Bubblewrap, and Windows Job/Low Integrity. Keep network and secret access explicit and fail closed when unavailable. |
| Coding tools, Git, diff review, tests, scaffolding, rules, watchers | `git.ts`, `terminal.ts`, `lsp.ts`, `tools/`, `automation.ts`, `tasks.ts`, `checkpoint.ts`, `src/ui/dashboard.html` | Add hunk-level approval, staged-diff review, test/fix loop receipts, `.lightcode4/rules` validation, and background task logs. |
| Web/terminal/desktop browser control | `browser.ts`, `cua-consent.ts`, `cursor-overlay.ts`, `src/modules/cyber-python.ts` | Add screenshot/accessibility capability negotiation, per-chat/per-app grants, global stop, physical-mouse pause, step/time budgets, and hard application blocklist. |
| Voice STT/TTS, wake/PTT, interruption, voice tool scope | `voice.ts`, dashboard voice UI, `createVoiceTools` | Add local STT/TTS model provisioning, VAD/interruption, transcript correction, and voice-specific approval/scope checks. |
| ComfyUI/media jobs, galleries, LoRAs, video/audio/3D | `tools/media.ts`, `gallery.ts`, `ffmpeg-runtime.ts`, `creator-plugins.ts`, media routes/UI | Add reproducible ComfyUI/Python/PyTorch provisioning, workflow validation, job persistence, result gallery, and explicit GPU/network consent. |
| Remote/mobile pairing, JWT, device permissions, sync, tunnel | `model-relay.ts`, `remote-control.ts`, `cloudflared-runtime.ts`, `src/ui/dashboard.html`, `/rc` command | Add mobile-first chat/file/agent/voice/media sync, per-device capability grants, token rotation/revocation, and explicit tunnel warning. |
| Cloud account, hosted models, credits, cloud memory/files | `integrations.ts`, `provider-errors.ts`, API playground, `.env` vault and export/import | Add optional account/credential/key management and conflict-aware sync. Never make cloud services the default for local chat or memory. |
| Backups, migrations, signed updates, crash recovery | `session.ts`, `crash-memory.ts`, `updater.ts`, `artifact-sharing.ts`, portable bundle export/import | Add automatic encrypted/versioned chat backup, migration tests for old tool-call shapes, and update signature verification. |
| MCP, skills, subagents, workflows, plugins | `mcp.ts`, `skills-loader.ts`, `skill-router.ts`, `subagent.ts`, `automation.ts`, `creator-plugins.ts` | Add capability manifests, isolated MCP auth, tool schema versioning, workflow replay, and plugin integrity checks. |

## Recommended implementation waves

1. **Agent safety and reproducibility**
   - Generic bound approvals, scoped autonomy profiles, budgets, and expiry.
   - Chat workspace/path and secret deny rules.
   - Approval audit and cancellation semantics.
   - Deterministic tool manifests and result schemas.

2. **Local model and coding parity**
   - Unified local provider inventory and OpenAI-compatible router.
   - RAG/memory/compaction and durable branches.
   - Diff/hunk approval, test-fix receipts, checkpoints, and background tasks.

3. **Execution environments**
   - OS sandboxes and egress policy alongside Docker/Kali.
   - Toolchain/package provisioning with pinned hashes.
   - Remote device permissions and mobile sync.

4. **Media, voice, and computer control**
   - Local voice pipeline and voice-scoped approvals.
   - ComfyUI/media job runner and gallery.
   - CUA budgets, blocklists, consent, and kill switch.

5. **Collaboration and operations**
   - Team/remote sync, encrypted backups, updates, telemetry controls, and mobile clients.

Each wave should be independently testable and shippable. UI work should consume stable backend contracts; large dashboard edits should remain isolated from unrelated WIP.

## Hard product boundary

The following are not defaults and must not be implemented as a global silent
auto-admit path: credential harvesting, persistence, lateral movement,
download-and-execute of unsigned payloads, autonomous exploitation beyond an
authorized engagement, or shell-string bypass of fixed-argument validation.
They may only appear inside an explicitly authorized, audited, scoped runtime
with one-time approvals, target/argument/engagement binding, egress controls, and
revocation/expiry.

## Machine-checked coverage

The spec's "one acceptance test per feature" claim is only worth something if a
stranger can falsify it, so it lives in a map with resolving evidence:

    node --experimental-strip-types scripts/lu-parity.ts          # validate + report
    node --experimental-strip-types scripts/lu-parity.ts --list   # per-feature status
    node --experimental-strip-types scripts/lu-parity.ts --freshen  # pick up new spec IDs

`docs/SPECS/lu-parity.json` holds one entry per `FR-x` in
`docs/SPECS/LU-BEHAVIOURAL-SPEC.md` (155 today). `implemented` and `partial`
entries must cite evidence that resolves — `test:<substring of a registered test
title>` or `path:<repo-relative path>` — so renaming a test or deleting a module
breaks the suite instead of the claim. `unassessed` is an honest "not judged
yet"; it is not a synonym for `missing`. Three suite assertions keep the map
honest: evidence must resolve, the ID set must match the spec exactly, and no
feature may sit in `unassessed`, in an unknown status, in `implemented` without
evidence, or in `partial`/`missing`/`out-of-scope` without a note saying what is
absent. That last gate means `--freshen` on a spec that grew new features turns
the suite red until each new feature is judged.

Current baseline (2027-01-02): 63 implemented, 68 partial, 13 missing,
11 out-of-scope, 0 unassessed — all 155 features are judged. Per group:

| Group | Implemented | Partial | Missing | Out-of-scope |
|---|---|---|---|---|
| C agent/safety (27) | 14 | 11 | 0 | 2 |
| B chat (18) | 7 | 11 | 0 | 0 |
| D models (18) | 8 | 10 | 0 | 0 |
| E voice (12) | 6 | 5 | 0 | 1 |
| F create (18) | 4 | 7 | 6 | 1 |
| G remote/cloud (9) | 3 | 4 | 0 | 2 |
| A desktop shell (12) | 2 | 6 | 0 | 4 |
| H operations (10) | 4 | 5 | 0 | 1 |
| U interface (19) | 3 | 9 | 7 | 0 |
| L settings/pickers (12) | 12 | 0 | 0 | 0 |

The spec itself grew from 121 to 155 features this round: the attached revision
adds the UI specification (§7: `FR-U01–U19`) and the settings/picker pass
(§8: `FR-L01–L12`), plus `FR-A11`, `FR-A12` and `FR-F18`. Nothing was dropped and
only two existing entries moved by bookkeeping, so the earlier judgements carried
over unchanged. The 34 new ones are judged here for the first time — 14 `partial`
(the surface exists but the behaviour is unproven, e.g. a rail that collapses but
does not remember), 20 `missing` (no such surface at all). No new feature is
claimed `implemented`, because claiming one would need a test that fails when the
behaviour is removed, and none of these has one yet.

What moved this round, and why each movement is backed by something runnable:

- **FR-L02 per-persona sampling** (`missing` → `implemented`) — `src/agent/persona-sampling.ts`
  with `src/ui/routes/persona-sampling.ts` and a per-card Sampling panel. Precedence is
  persona > chat > provider default, a blank field inherits and the card prints the real
  sentence ("temperature 1.35 (chat 0.70)"), and an out-of-range value is refused rather
  than clamped. The consumer is the live turn: a recording OpenAI-compatible model sees
  1.35 for the persona's turn and 0.70 for the next raw-chat turn. Only temperature is
  threaded into the request today; top-p and max tokens persist and are reported but are
  not yet forwarded — stated in the parity note.

- **FR-L03 memory budget** (`missing` → `implemented`) — `src/agent/memory-budget.ts`
  wired into `buildEnrichedSystemPrompt` and a Memory Ledger card. Auto is arithmetic on
  the real window (half the window in tokens, `ctx/2048` memories clamped to 5–15), a pin
  above the ceiling is capped and says so, and the 3,000-character cut lands on a sentence
  boundary and is declared in the prompt with the memory's original length. The card and
  the prompt call the same two functions, so the figures cannot disagree.

- **FR-L04 extraction cadence** (`missing` → `implemented`) — `src/agent/extraction-cadence.ts`
  gates the second, hidden completion (off / every third / every N, Agent Mode only unless
  allowed). Proven on the wire: turns 1–2 issue one completion, turn 3 issues exactly two,
  the extra one is the extractor (no tools, temperature 0, 400 tokens), its fact lands in
  `/api/memory-ledger`, and with the cadence off the next turn issues one and adds none.

- **FR-L09 explorer rail** (`missing` → `implemented`) — `src/agent/explorer-rail.ts` with
  `src/ui/routes/explorer.ts`. The rail needed its own walker because the library walk
  skips `node_modules`/`.git`/`target`/`dist` for indexing: `listExplorerFiles` descends
  normally outside a hidden folder and one level inside one, so the hidden group carries a
  real count. The lock is the server's own `activeRuns`/`pendingApprovals`, and a locked
  rail serves the tree it already walked.

- **FR-L11 prompt assistant + references** (`missing` → `implemented`) — `src/agent/prompt-assist.ts`
  with `src/ui/routes/create-assist.ts`, a panel between the lane help and the lane pane.
  The rewrite is a deterministic editor that keeps the user's sentence and appends only
  this lane's empty slots; `Reference images?` is a named button with a real picker that
  reports what will be attached and names refused files. Not wired yet: attaching the
  picked images to a generation request (lane engines are separate work).

- **FR-L01 persona library + card import** (`partial` → `implemented`) —
  `src/agent/persona-library.ts` with `src/ui/routes/persona-library.ts` and a card
  picker in the composer. 25 named cards plus Custom, each with a real instruction:
  selecting one puts that text into the turn as a `## PERSONA (<id>)` block, and the
  live test reads the recording model's system prompt to see it arrive. Precedence
  is legacy presets → library → imported, so an imported card is not just visible,
  it is what the model hears. Import reads a PNG's chunk list by hand (`tEXt`/`iTXt`,
  keyword `chara` or `ccv3`), decodes the base64 payload, and keeps the image as the
  avatar; JSON v2/v3 (`chara_card` spec marker) and flat v1 both parse. Refusals name
  the reason — JPEG has nowhere to store a card, a bare PNG is missing its chunk, a
  card with no name or no prompt text says which. Two mutation checks (ignore stored
  personas; drop the read of the chunk list) turn the tests red.
  Caveat in the note: the avatar is a data URL inside `.harness/personas.json`, and
  cards are not re-exported.

- **FR-L06 permission matrix** (`partial` → `implemented`) — `src/agent/permission-matrix.ts`
  with `src/ui/routes/permission-matrix.ts` and a Settings → Permissions page. Eight
  rows set to Blocked / Ask First / Auto, stored at `.harness/permission-matrix.json`
  and compiled into the rules the turn's real `PermissionEngine` receives — the matrix
  is not a page nothing reads. The working-folder exemption is one allow rule per
  read-only tool rather than a wildcard with a path predicate, so a read inside the
  chat's folder never asks even while Filesystem is Blocked, while a write there is
  still denied; a read outside the folder is not exempt. Bypass approvals lifts Ask
  First to Auto and never lifts Blocked. The POST is a patch, because the page saves
  one row at a time. Proven in a live turn: with Filesystem Blocked and Terminal Auto,
  the model asked for `read_file`, `run_shell` and `write_file`, no approval prompt was
  raised, the read returned the file's line, `ls` listed the workspace, and the outside
  write came back `isError` naming Blocked with no file on disk. Two mutation checks
  (drop the matrix from the turn; drop the exemption) turn the tests red.

- **FR-L12 in-lane platform help** (`missing` → `implemented`) — `src/agent/lane-help.ts`
  with `src/ui/routes/lane-help.ts` and a "How <lane> works on a Mac" disclosure above
  every Create lane's controls. The state line comes from the same detectors the lanes
  run (`findEditEngine`, `findLaneEngine`), so help cannot say "Ready" while Run would
  503; the body answers local / install / cloud in that order, with the platform's real
  command on each OS and the operator-CLI contract where no standard binary exists.
  An env override that is set but does not resolve is named as such. Every lane in this
  build is local-only and the help says so — a test enforces that sentence, so a silent
  cloud fallback cannot creep in.

- **FR-L07 Small-Model Mode** (`missing` → `implemented`) — `src/agent/small-model.ts`
  with `src/ui/routes/small-model.ts` and a Lean chip next to the context chip. It is
  two real changes, not a label: for a 3B–8B model every tool outside a core set is
  deferred through the real `ToolRegistry.markDeferred`, so those schemas leave
  `toProviderSpecs()` until `tool_search` (never deferred) activates one; and the
  prompt gains a one-call-per-turn rule block plus a "Steps so far" recap built from
  the session's own stored tool calls. Outside 3B–8B, or when the id names no size,
  the plan is empty and says why ("llama-3.1-70b-instruct is 70B, so nothing
  changed"), and the chip shows "Lean n/a". Switch persists in
  `<ws>/.harness/small-model.json` via tmp+rename and survives a restart (asserted).
  Two mutation checks (never defer anything; accept any model size) turn the tests red.

- **FR-L08 picker as backend switcher** (`partial` → `implemented`) — `src/agent/model-backends.ts`
  with `src/ui/routes/model-backends.ts` and a backend strip in the composer popover.
  `GET /api/models/backends` builds one row per backend from the live local inventory
  plus the provider registry: the built-in engine carries an ON badge and a real
  "2 models · 1 loaded"; a runtime that is down reads "server off · N models on disk"
  (same N the Models tab shows — the inventory builder was hoisted so the two cannot
  drift) next to a Start; a cloud entry with no key reads "no key connected · plans"
  and routes to Models. Models stay nested under the backend that serves them.
  Clicking a down-but-launchable runtime starts it through the existing
  `/api/local-models/start-runtime` and then selects it, so one click makes it the
  local backend; "Unload all models" is the existing `/api/runtime/unload-all` and is
  disabled with "nothing resident" when nothing is loaded. Two mutation checks (force
  every state line to the reachable form; collapse all models under one backend) turn
  the tests red.

- **FR-L10 unused-model cleanup** (`partial` → `implemented`) — `src/agent/unused-models.ts`
  with `src/ui/routes/unused-models.ts` and a Settings → Services card. It collects
  every reference this build can see (config, each chat's last-used model from the
  session index, global chat, personas, group-chat participants) and lists the
  installed weights nothing matched. Sizes are the files on disk; the freed figure
  is FR-D04's own plan, so shared encoders are excluded exactly as Uninstall
  excludes them. Removal has no route of its own — the button calls D04's preview
  then apply with the fingerprint, and a stale fingerprint is refused (asserted).
  Matching is deliberately generous (base vs quant, `ollama/qwen3:8b` vs
  `qwen3-8b.gguf`) because a false keep costs disk and a false unused costs weights.
  Caveat in the note: a model referenced only from a surface not in that list is not
  protected, and the list is written down in the module as the honesty boundary.

- **FR-H06 plugin switches** (`partial` → `implemented`) — `src/agent/plugin-switches.ts`
  with `src/ui/routes/plugin-switches.ts` and a Settings → Plugins panel. Six rows,
  a switch and a folded settings block each, stored in the workspace and read back
  after two real UI restarts. The switches gate for real — group chat, personas,
  Create's render and the REA/Caveman prompt addenda all close, asserted as 409s —
  and the composer switchboard writes the same store instead of a second copy in
  `localStorage`. Honest caveat kept in the note: **Neurons has no engine in this
  build**, so its switch persists and validates but nothing consumes it.

- **FR-U10 context control** (`partial` → `implemented`) — `src/agent/context-budget.ts`
  with `src/ui/routes/context-budget.ts` and a composer chip. The chip's numbers are
  the open chat's own messages (720 chars → 200 tokens, asserted), the window is the
  model's (llama 3.1 → 131072, not a flat 32K) or one the user pinned. Changing it
  reloads the engine for real: a recording fake Ollama proves unload (`keep_alive 0`)
  then load (`options.num_ctx`), and when nothing answers the reply says the window
  applies on the next load rather than claiming a reload that did not happen.

- **FR-U02 collapsible rail** (`partial` → `implemented`) — `src/agent/ui-prefs.ts`
  with `src/ui/routes/ui-prefs.ts`. The rail collapsed before, but the state lived
  in one renderer's `localStorage`, which a fresh window, a pop-out or a reinstall
  never sees, and nothing asserted that it came back. It is now written to
  `.harness/ui-prefs.json` in the workspace (write-then-rename, so a crash cannot
  leave an unreadable file that silently expands the rail), read at boot, and there
  is a collapse button at each end of the rail instead of only in the tab bar. The
  preference vocabulary is closed — `railCollapsedd` and `railCollapsed: "yes"` are
  400s — because a store that accepts typos is a store that quietly forgets. The
  test restarts the real UI process twice: collapsed survives, and so does expanded.

- **FR-U03 chat rows** (`missing` → `implemented`) — `src/ui/routes/chat-rows.ts`
  plus the rail row itself. The row already opened and deleted; what it could not
  do was show *when* it was last touched without date arithmetic, and it could not
  be copied. `POST /api/sessions/:id/duplicate` writes a real second session (every
  message in order, same title, a new `${id}_copy_<6>` id, a `duplicatedFrom`
  pointer) and `/api/sessions` now carries `relativeTime` on every row. The test
  writes a real JSONL session and drives the route the menu actually calls: it
  duplicates, reads both bundles to prove the messages moved, deletes the copy, and
  re-reads the original to prove it is intact. The claim that matters — a copy must
  not damage its source — is asserted at both the store and HTTP level.

- **FR-H05 diagnostics** (`partial` → `implemented`) — `src/agent/run-log.ts` with
  `src/ui/routes/run-log.ts`, wired into the real shell tool. There was no log file
  at all before this: tracing recorded spans in memory, and nothing on disk said
  which build produced a line. Now a failing step writes
  `<ts> v<version> WARN tool.shell tool=shell exitCode=3 durationMs=6 …` and the
  test reads that file back rather than trusting a formatter — `sh -c 'exit 3'`
  through `shellTool.execute` is the same path the agent runs. The version is on
  every line because the question a pasted log has to answer is "which build",
  and the route reports the *set* of versions in the tail instead of one, so a log
  written by two builds says so. Redaction runs at write and again at read (the
  HTTP test plants a line from an older build carrying a `Bearer` token and the
  response must not contain it) — a log that faithfully records a token is a leak
  with a timestamp. Append-only across restarts, capped by dropping whole lines
  behind a `log.capped` marker. The transcript half was already there (the shell
  result now also carries `durationMs`, which is what the UI prints). Three
  mutations (dropping the version from the line, making the redactor a no-op, and
  truncating on write instead of appending) each turned the suite red.

- **FR-H09 local API** (`partial` → `implemented`) — `src/agent/local-api-front.ts`
  with `src/ui/routes/local-api.ts`. The old `/v1/models` answered with three
  hardcoded ids (`strata/local`, `llamacpp/local`, `ollama/local`) whether or not
  any engine existed — a list you could curl and a lie you could read. It now asks
  each engine: Ollama's `/api/tags` for installs joined with `/api/ps` for what is
  actually in memory, LM Studio's `loaded_instances`, the LU engine's own
  `/v1/models`; an engine that is down is returned as `unreachable` with its error
  instead of being dropped. The load-on-demand half is real because the fixture
  refuses chat with 503 while the model is not resident: the test's request only
  succeeds because the front loaded it first, with Ollama's own load call (empty
  prompt, `keep_alive: 15m`, not streamed) and a wait on `/api/ps` rather than an
  assumption from the 200. LM Studio loads through its REST `models/load`. A
  resident model is never reloaded — the second turn carries no
  `x-lightcode4-loaded-on-demand` header and the fixture sees one generate call,
  not two. The qualifier is stripped before forwarding, because no engine knows
  what `ollama/` means, and an unknown model comes back 404 naming what *is*
  installed. The token now lives in the workspace, is required on both `/v1`
  routes (401 otherwise), and rotating it invalidates the previous one. Three
  mutations (skipping the residency check, forwarding the qualified name, accepting
  any Authorization header) each turned the suite red. The panel is asserted at
  served-page level only.

- **FR-F14 gallery** (`partial` → `implemented`) —
  `src/agent/media-gallery.ts` with `src/ui/routes/media-gallery.ts` and a Gallery
  panel. The catalogue is a file beside the media, not a list in memory that a
  restart empties, and `scan()` adopts every media file present — which is how "no
  200-entry cap" is a property of the store rather than a promise: the test writes
  250 images and gets 250 rows, and the 250th is present. How-it-was-made metadata
  is not a form the user fills in: ComfyUI writes its API graph into a PNG `tEXt`
  chunk named `prompt`, so the gallery reads that chunk and maps it with the same
  `mapParams` the workflow importer uses, and the test's metadata row shows
  `juggernaut-xl.safetensors · seed 771482 · 28 steps` for a file it wrote, not for
  a row it inserted. Hidden, trashed and deleted are three distinct states — hiding
  keeps the file (the test checks the bytes are still on disk), the default view is
  `!hidden && !trashed`, and the hidden and trash tabs are the only way to see
  those, which is exactly T-F14. Folders keep the user's order and tags carry
  counts; deleting a row deletes the file; "restore what ComfyUI saved in its
  output folder" walks subfolders, copies what is missing and skips what is already
  catalogued. Three mutations (default filter ignoring `hidden`, metadata row
  dropping the seed, scan capped at 200) each turned the suite red. The panel is
  asserted at served-page level only; this round did not drive it in a browser.

- **FR-F17 local media engines** (`missing` → `implemented`) —
  `src/agent/media-engine.ts` with `src/ui/routes/media-engine.ts` and a Media
  engine panel in the toolbar. Detection reads the disk and claims only checkouts
  whose `main.py` is there; it starts nothing, which is what makes installing a
  separate engine beside a detected one safe. A separate install is its own record
  with its own port pair, and the test checks the second install does not collide
  with the first. **The path field is a draft**: `editDraft` touches the draft,
  `commit` is what Connect does, and the test asserts a typed path leaves the
  committed path where it was — reverting that one line turns both the unit test
  and the HTTP test red. GPU choice is a plan, not a flag: `auto` pins one card,
  `--cuda-device` and `CUDA_VISIBLE_DEVICES` are in the argv, a two-card split is
  **one process per card** on its own port (that is what actually divides work),
  and a split with one card says it is on that card alone instead of pretending.
  No card at all is `cpu` **with the sentence saying why**, and an explicit `cpu`
  says it was chosen. "Answers only to LC4" is a listener, not a doc line: the
  engine binds a private loopback port, the advertised URL is a gate that returns
  403 without LC4's token — the tests assert 403 untokened, 403 with a wrong token,
  200 tokened with the engine's real response coming back, and 502 when nothing is
  behind the gate. A start that exits is reported `failed` with its exit code and
  output rather than as a running engine holding a dead URL. The engine used in
  these tests is a stand-in interpreter set through the configurable `python`
  field (that is how a venv is pointed at), **not ComfyUI itself** — so this proves
  the install/attach/gate behaviour, not that ComfyUI's model graph runs. The panel
  is asserted at served-page level only; this round did not drive it in a browser.

- **FR-F13 workflows** (`missing` → `implemented`) —
  `src/agent/comfy-workflow.ts` with `src/ui/routes/comfy-workflow.ts`, and a
  Workflows panel in the Create/Library toolbar. Import reads both the API node
  map and the UI export; in the UI export each named input's `link` id is resolved
  through the `links` array into `[nodeId, slot]`, so one mapping path serves both
  formats. Parameters come from the workflow's own nodes and positive/negative are
  decided by the KSampler's `positive`/`negative` links — the fixture carries an
  unattached style encoder specifically so "the other encoder" cannot pass; when
  the link is ignored the test fails with the style prompt in the negative box.
  The traffic light is about the engine that is running now: `/object_info` is
  parsed into classes plus the checkpoint and LoRA enumerations the engine
  reports, a missing node is red with its pack named and an install hint (a node
  with no known pack says so rather than inventing a repo), a missing model names
  the file and the folder it belongs in, and a graph with no sampler is amber
  rather than red. T-F13 is walked end to end over HTTP: the same file validates
  red naming `ComfyUI_IPAdapter_plus`, the engine then reports the class, and the
  same request comes back green and runs. Running is the documented protocol —
  `POST /prompt` with the API graph and a `client_id`, then polling
  `/history/<prompt_id>`; a 200 from `/prompt` is not a result, a history entry
  with no files is a failure with that reason, `status_str: "error"` is an error,
  an unreachable engine says which base it could not reach, and only named output
  files count as `ok`. The panel is asserted at served-page level only; this round
  did not drive it in a browser, so that claim is not made.

- **FR-E07 tools by voice** (`missing` → `implemented`) —
  `src/agent/voice-tools.ts` with `src/ui/routes/voice-tools.ts`. The schema is
  derived from the real registry, so voice can ask for what the agent can do, and
  "long-running" is the registry's own time budget (`timeoutMs >= 60 s`) instead
  of a hand-kept list — the test pins the derived set to the budgeted set. Each
  long tool gets a `cancel_<tool>` companion, so "cancel that" is a tool call, not
  a grammar special case. A long job answers at once with a filler line in the
  spoken ledger, leaves `answerHeld` false, and stays in `pending` while the
  conversation continues; cancelling aborts the underlying signal and a late
  resolve cannot resurrect it. Short tools hold the answer, and interruption
  cancels exactly those and clears the hold while long jobs are reported as
  continued. The HTTP route lists the real registry and runs a real tool, and
  distinguishes unknown tool / missing name / nothing-to-cancel by status.

- **FR-E11 voice session from a chat** (`missing` → `implemented`) —
  `src/agent/voice-session.ts` with `src/ui/routes/voice-session.ts`. A voice
  session is the chat's own thread: opening voice from a chat binds to that chat
  id, spoken turns are appended to the same JSONL the chat reads, and "Open in
  Chat" returns that id and those messages — which is what the test checks, so a
  copy-correctly bug fails instead of passing. The chat now records persona,
  provider and model in its meta when it runs, and voice inherits from that; when
  a chat has nothing on record the session falls back to the workspace config and
  reports a per-field lineage (`chat` / `workspace config` / `none`) with a
  warning, rather than presenting a default as the chat's choice. Greetings are
  persona-shaped: a preset gets its own line, an unseen persona is greeted in its
  own name, no persona gets the neutral line. The plus button makes a genuinely
  new chat with its own `voice_` id and no inherited persona.

- **FR-E03/E04/E05 voice turn** (`missing` → `implemented`) —
  `src/agent/voice-turn.ts`, mounted at `/api/voice/turn`. Audio capture and
  playback belong to the voice surface; what lives here are the decisions, and
  each spec clause is one. Capture is a window, not a flag: frames before the
  press and after the release are not counted at all, so a noisy room cannot
  extend a turn that has ended, and a press held three seconds in silence returns
  "No sound from mic" with nothing sent. Barge-in sets a stop request that fires
  at the *next clause boundary*, never mid-clause, and cannot fire twice; a model
  that cannot answer yet asks once per turn. The command grammar holds "wait" for
  a grace window and releases it if the user keeps talking, matches commands only
  on the whole utterance, needs an open card for yes/no, and always returns
  needs-click for anything that sends, buys, deletes or grants — that verdict
  outranks both an affirmative prefix and an open card.

- **FR-D16 gains a convert leg** — `src/agent/gguf-convert.ts`. Abliteration ends
  with safetensors and `llama-quantize` only accepts `.gguf`, so the lane used to
  produce weights nothing in the harness could load. The new fifth step drives
  llama.cpp's `convert_hf_to_gguf.py` (probed for `--outfile` before it is
  trusted), refuses to guess an output path, and treats "exit 0" as nothing until
  the file exists, is non-zero, and starts with the GGUF magic. With no converter
  configured the step is `partial` and names `LC4_CONVERT_GGUF`; the produced
  `.gguf` is then accepted by the quantiser's planning step, so abliterate →
  convert → quantise is a chain that closes rather than three steps that each
  look finished.

- **FR-B06 group chat** (`missing` → `implemented`) — `src/agent/group-chat.ts`
  with `src/ui/routes/group-chat.ts`. Two to four local models answer one question
  in declared order, against any OpenAI-compatible engine on the machine
  (`LC4_GROUP_ENDPOINT`, default `127.0.0.1:11434/v1`). Three spec clauses, each
  enforced rather than illustrated: every turn carries speaker id, label and model
  so an answer is attributable (a duplicate id is refused — two speakers sharing an
  id would be indistinguishable); each speaker's window is its **own**
  `contextBudget − answerReserve` with the remainder, the tokens used, the count of
  trimmed older messages and the count of messages it joined too late to receive
  all returned, and the grey divider renders those same numbers; and a speaker that
  joined at index N genuinely does not receive messages before N. A message that
  cannot fit is an overflow and that speaker fails with the arithmetic — it is not
  sent a truncated prompt. A failing speaker fails alone: the others' answers are
  untouched and no text is substituted. Token counts are a stated four-chars-per-
  token estimate, not a tokenizer claim.

- **FR-B15 branch and edit** (`missing` → `implemented`) —
  `src/agent/message-branch.ts` plus two session routes. Editing is in place:
  `/api/sessions/{id}/edit-message` rewrites exactly one message, the transcript
  length is unchanged, the messages after it are byte-identical, and
  `reSentToModel` is `false` — an edit corrects the record, it is not a new turn.
  The original wording is kept as a revision on the message, so a correction is
  reversible without a second store; editing twice stacks revisions instead of
  losing the first. Tool and system messages are refused, because editing one
  would make the log lie about what ran; a whitespace-only edit is refused as
  deletion; a bad index names the thread's length rather than failing deeper.
  Branching is one call: `/api/sessions/{id}/branch-from` copies `0..index` into a
  new session, records lineage in both the JSONL header and the session index (so
  the branch appears in the thread list *and* the branch graph), and refuses to
  reuse the source id or to write into a thread that already holds messages. The
  source is hashed before and after and the result reports `sourceUnchanged`, so
  "the original path stays intact" is checked rather than claimed. In the UI the
  per-answer pencil calls `edit-message` and re-paints; the user-turn editor now
  offers **Save in place** beside **Branch & send**, and the old
  fork-then-truncate path is gone. `/rewind` still exists for deliberate
  truncation — editing simply no longer uses it.

- **FR-D03 sources and revisions** (`missing` → `implemented`) —
  `src/agent/model-sources.ts` plus `src/ui/routes/model-sources.ts`. Both sources
  list versions with their files, and either can be pinned: Hugging Face revisions
  come from `/api/models/{repo}/refs`, with `main` resolved to its commit sha so
  two downloads of "main" cannot silently differ; CivitAI versions come from
  `/api/v1/models/{id}`, with the model description rendered before a pick so the
  choice is informed. CivitAI cannot be browsed without a key, and the route
  answers `428 { needsKey: true }` rather than a bare network failure. The T-D03
  property — pick a non-default quant, get *that* file — is enforced, not assumed:
  when a file is chosen the download URL must name it, and a source that only
  exposes a version-level URL is **refused**, because that URL would deliver the
  primary file instead. Downstream, nothing is re-decided: the planned URL goes to
  the existing `/api/models/download` untouched, and a test pins that it survives
  `resolveCuratedOrUrl` with the same filename. Precision labels are read
  (fp16/fp8/bf16, quant tags) or reported as `default` — never guessed. Planning
  is read-only, so the panel shows exactly which file would be fetched before any
  bytes move.

- **FR-D16 abliteration** (`missing` → `implemented`) — `src/agent/abliterate.ts`
  with `src/ui/routes/abliterate.ts`, four steps that each carry their own status
  and progress. The download only accepts a pinned revision: `main`, `master`,
  `latest`, `head`, `dev` and the empty string are rejected *before* a request is
  made, and optional sha256 digests are compared with nothing written on a
  mismatch — a rejected file leaves an empty directory, not a half-download. The
  refusal-direction search probes the binary's `--help` first, because the flags
  differ by build: no `--trials` means the search cannot run and the job says so
  instead of passing a flag the binary ignores; no `--output` is refused for the
  same reason. The merge step reads every safetensors header rather than trusting
  the file names — a missing shard is named in the error, a tensor that appears in
  two shards is a contradiction, and the result is a real new index file with a
  `weight_map` and `total_size`. The measure step samples a caller-supplied prompt
  file against the engine before and after and prints the counts it got
  (`refusals before: 3/3`, `refusals after: 0/3`); with no engine endpoint or no
  prompt file it reports `partial` and says the measurement did not happen, which
  is the honest answer and the reason no harmful corpus ships with the harness.
  And the promise the spec makes — the base model is untouched — is checked rather
  than assumed: the source tree is hashed before and after, and a Heretic that
  writes into it turns the whole job into a failure. Runs are cancellable, the
  output directory may not sit inside the source directory, and each job is
  appended to `.lc4/abliterate.json`. Six tests drive it with a stand-in Heretic
  that emits real safetensors shards and a local HTTP fixture that plays both the
  pinned repository and an engine whose base model refuses every prompt.

- **FR-D15 quantise** (`missing` → `implemented`) — `src/agent/quantize.ts` plus
  `src/ui/routes/quantize.ts` replace the old inline handler, which had three
  bluffing habits: a hard-coded type menu, an unconditional
  `--allow-requantize`, and a run that called itself done on exit code 0. Now the
  type list is parsed out of `llama-quantize --help` (numeric aliases dropped), and
  the built-in list is used **and labelled** only when the binary does not answer;
  `--target-bpw` is the second, mutually exclusive way to choose a size, refused
  outright on a build that lacks it; an already-quantised input (a `Q`/`IQ` tag in
  the name — `-f16` is not one) gets `--allow-requantize` and the matching warning,
  and an engine without the flag is refused instead of dying halfway; a dry run
  executes `--dry-run` or returns 409 saying the flag is absent, never a real run
  under the word "dry"; and the output path may never be the input, because
  quantising in place destroys the source. Success is the file: `stat` has to find
  it, it has to sit under a models directory, `checkModels` records it in the
  manifest when it is small enough to hash, and the job carries
  `registered.modelsDir` — an output written elsewhere says so instead of
  pretending to be installed. Every job is appended to `.lc4/quantize.json`.
  Found while wiring the panel: `msec-library` was never switched on by
  `setModelsSubTab`, so the Library tab highlighted and showed nothing — the
  section holding the GGUF and quantise buttons was unreachable. Driven through a
  live server with a stand-in binary: status → plan → dry run → run → jobs →
  `done`, `registered.manifestEntry: true`, the new file listed by `/api/models`,
  and the manifest carrying `qwen2.5-coder-7b-Q4_K_M.gguf`. The dialog's own
  rendering was only asserted on the served page, not watched — the in-app browser
  kept timing out on the click that opens it.

- **FR-G03 phone lanes** (`missing` → `partial`) — `src/agent/remote-lanes.ts`
  queues what the phone sends: `{lane, prompt, rights}` into
  `<workspace>/.lc4/rc-lane.json`, capped at 50 items, with a 2-minute claim that
  expires back to `queued` if the desktop dies mid-run. `/api/rc/send` now returns
  **202 queued** instead of pretending the prompt ran, and three loopback-only
  endpoints drain the queue (`/api/rc/lane` to read, `…/claim`, `…/complete`).
  Shell and code are off unless the request says the literal `true` — `"true"` and
  `1` are recorded in `ignored` rather than granted, and the desktop executes with
  `approvalMode: "readonly"` unless a right was really granted, so "off by
  default" is enforced where the run happens, not just printed on the phone.
  **Create** is the interesting lane: the server picks seed/steps/CFG/size itself,
  refuses a runner that reports different values than the ones it queued, and
  writes a `.png.json` sidecar beside the file — that is what keeps a phone picture
  reproducible when the phone never chose a seed. It needs MLX; ComfyUI returns
  only a prompt id, so with no MLX the item records the real error instead of
  inventing a file. Driven for real in Chromium: prompt typed on `/rc` with the
  lane picker → `QUEUED` on the phone, the open dashboard claims it, answers, and
  the phone shows `DONE` with the text. It stays `partial` because **voice**
  (hold-to-talk / hands-free) is not implemented.

- **FR-B17 import** (`implemented`) — `src/agent/import-chatgpt.ts` reads
  `conversations.json`, walks `mapping`/`current_node` back to the root, keeps
  per-message timestamps, and replaces every image with a placeholder note rather
  than fetching it. `harness import <file>`. Tests: five conversations in, titles,
  dates and placeholders out; re-import is idempotent; a poisoned `fetch` is never
  called.
- **FR-H04 what's new** (`implemented`) — `src/agent/whats-new.ts` ships the notes
  as data, `harness whatsnew [n] [--json]`. Tests poison `fetch`, require a real
  title and a >60-char detail on every entry, and spawn the CLI to prove the
  command works with no network.
- **FR-C21 `@` mentions** (`missing` → `implemented`, and it was not merely an
  ID-card correction) — the resolver already existed, the claim did not hold in
  three places, and each was fixed rather than relabelled. (1) The block carried
  the file's *text* but not its *path*, so the agent could read a copy and still
  could not open, edit or diff the file — the spec's acceptance ("the model reads
  that exact file") was unmet. `<context>` blocks now carry `path="<absolute
  real path>"`, and the test takes that path and drives `read_file` with it.
  (2) Containment was lexical, so a symlink inside the workspace pointing at
  `~/.ssh` passed and got inlined; containment is now judged on `realpath`, and a
  refused mention is reported with a reason (surfaced as a dashboard activity
  line) instead of disappearing. (3) A >24 000-char file was sliced with no
  marker, so the model believed it had the whole file; blocks now say
  `truncated="true"` and end with the real length. A binary read as UTF-8 is
  refused instead of inlined as mojibake. Seven tests in
  `tests/unit/mentions.ts`.
- While wiring (1) a real macOS bug fell out: `resolveToolPath` rejected any path
  that only differed from the granted root by `/var` ↔ `/private/var`
  canonicalization — i.e. the canonical path a mention block (or any resolved
  symlink) carries was "outside the workspace" even though it was inside. The
  lexical check now falls back to the canonical comparison before refusing, and
  traversal is still refused (the filesystem-policy suite is unchanged and green).
- **FR-D04 uninstall with a file inventory** (`missing` → `implemented`) — new
  `src/agent/model-uninstall.ts` and three routes. The spec's sentence "keeps
  files another model still needs" is the whole feature: a `.gguf` usually leans
  on a text encoder or vision projector sitting beside it, and two models in a
  folder routinely share that one file, so the naive "delete the model's folder"
  uninstall breaks the model the user did *not* ask about. So uninstall is a
  **plan** first: every file with its size and a delete/keep verdict, encoders
  kept while any sibling model still uses them and excluded from the freed
  number, shards grouped by their `-0000N-of-0000M` suffix so a model leaves
  whole. Applying it needs `confirm: true` **and** the plan's fingerprint (sha256
  over the sorted path+size set it intends to delete); the server recomputes and
  refuses if anything moved, so the bytes removed are the bytes that were shown.
  Deletion is confined to the managed model directories — a file in `~/Downloads`
  is the user's, not this app's to delete — and naming a shared encoder directly
  is refused with the models that depend on it. Manifest entries for deleted files
  are dropped, so the next health check reports them gone rather than missing.
  Four tests, one of which drives the three routes over real HTTP against a live
  dashboard. Also fixed two wiring gaps found while verifying: the managed models
  directory was not being scanned by `/api/models` or `/api/local-models` (so a
  model the inventory could see had no card to open the inventory from), and the
  confirm button never reached the server because the route compared the
  inventory root against the model's own folder. Verified in a real Chromium
  session: Remove opened the ledger, Cancel changed nothing, the confirm deleted
  only the weights, and the shared encoder plus the other model survived.
- **FR-A03 surface state** (`missing` → `implemented`, and checked in a real
  browser this time) — new `src/agent/surface-state.ts`, `GET/POST
  /api/surface-state`, and capture/restore inside the dashboard's own
  `switchView`. Leaving a view saves the scroll of its `.page` container, every
  input/select value by id and the active model chip; entering restores them
  **twice** — immediately and after the view's async content lands — because
  Models is shorter on first paint and a single restore clamps the scroll to
  nothing. The store merges per field, so the scroll-only report a debounced save
  sends cannot wipe the filter reported a moment earlier; it is bounded (40
  surfaces, 32 fields each, 64-char keys, 400-char values, clamped scroll) and
  repaired on read. Three tests cover the merge rules, the bounds and a real HTTP
  round trip including a server restart — and the feature was then driven for
  real in Chromium: `qwen2.5-coder` in the Models search, family `DeepSeek`,
  scrolled to 700, switched to Chat and back, and the filter and scroll were
  unchanged; the same held after a full page reload.
- **FR-A08 onboarding** (`missing` → `implemented`) — new `src/agent/onboarding.ts`
  plus a three-step overlay in the dashboard and `harness onboarding` for a
  headless machine. The state lives in `~/.lightcode4/onboarding.json`, and its
  reading rules are the feature: a missing file asks, a truncated file asks, a file
  claiming `"onboardingDone": "yes"` asks, and `done` requires a real mode **and**
  a real engine — an onboarding a stray `{}` could silence is not an onboarding.
  Finishing writes provider/model/baseUrl into `harness.config.json`, so the
  spec's "straight to Chat" means the next turn runs the picked model rather than
  that a modal stopped appearing. Two refusals are deliberate: a cloud endpoint
  must be https unless it is loopback (a bearer token over cleartext is worse than
  an unfinished setup), and the key is stored as the **name** of an environment
  variable, never as a secret. In the other direction, a workspace that already
  names a provider and model is adopted once and recorded, instead of asking
  someone to re-pick the engine their machine is already running. Five tests in
  `tests/unit/onboarding.ts`, two of which boot the real dashboard: first boot
  asks and serves a page containing the gate, the second boot on the same profile
  does not, and an already-configured workspace answers `adoptedFromConfig`.

  Building this turned up a second, older first-run sheet: the dashboard's
  "Quick 3-step setup" welcome modal, which opened itself off a `localStorage` flag
  plus "no provider has a key yet". Two independent gates for one condition is
  wrong in both directions — a fresh profile got both prompts stacked, and a
  profile that already had a key got neither even though onboarding had never run.
  The newer gate is now the only one that opens itself, because it is the one whose
  answer is recorded; the old sheet survives as a manual entry from Settings →
  Review intro and no longer writes a `localStorage` flag that claims completion.
  The dashboard test asserts the retired flag is absent from the served page, so
  it cannot quietly come back. Driven for real in Chromium on a fresh profile:
  one dialog, mode → engine → Finish, both prompts gone, and gone again after a
  reload, with `harness.config.json` naming `ollama`/`llama3.1:8b`.
- **FR-G05 remote approvals** (`missing` → `implemented`, and one of the fixes is
  a safety bug) — new `src/agent/remote-approvals.ts`. The card the phone shows is
  now the request itself: the live tool name, the **verbatim** command (or the
  path plus the exact byte count for a write), and a fingerprint over the
  untouched `tool + args`, with args canonicalised so key order cannot make the
  same request look like a different one. `decidePhoneApproval` then refuses a
  decision that does not match: a card whose fingerprint has drifted from the live
  request gets a 409 and **does not consume** the approval, a spent or unknown id
  gets a 404, and `approved` must be a real boolean — the old route did
  `body.approved ? "allow" : "deny"`, so a phone posting the string `"false"`
  (truthy) allowed the command. Denying clears the 120s expiry handle and resolves
  the agent's own prompter, so "deny" means the bytes never appear rather than a
  raced timeout. Four tests in `tests/unit/remote-approvals.ts`, two of which boot
  the real dashboard child process against a real OpenAI-compatible fake model:
  the card travels over `GET /api/rc/feed`, the denial travels back over
  `POST /api/rc/approve`, and the workspace is asserted byte-for-byte before and
  after. The phone page renders the command in a monospace block and carries the
  fingerprint on both buttons.
- **FR-G02 the phone tab has a name** (`missing` → `implemented`) — new
  `src/agent/remote-tab.ts`. The `/rc` page a phone opens now carries a name:
  `AI Terminal` by default, stored in `~/.lightcode4/remote-tab.json`, shown in
  the browser `<title>` and as a badge beside the header brand, and editable from the desktop only
  — `POST /api/rc/tab-name` refuses anything that did not arrive over loopback
  (403), while `GET` needs the pairing token, so a phone can read the name but
  not rename the tab out from under the person at the keyboard. The spec's two
  clauses are asserted where they can actually fail: the token check runs
  **before** any rendering (`remoteTabResponse` returns a 401 whose body holds no
  `<title>`, no page and not the workspace name), and a name of
  `<script>alert(1)</script>` is stored as the text the user typed but rendered as
  `&lt;script&gt;`, leaving exactly one `<script>` element on the page. Names are
  control-stripped and capped at 60 characters; a corrupt settings file falls
  back to the default rather than throwing. Five tests in
  `tests/unit/remote-tab.ts`, the last of which serves the same composition over
  a **real HTTP server** and reads it back as a phone would — 200 with the custom
  title, 401 with no page. The control centre gained a "Phone tab name" field so
  this is reachable without curl.
- **FR-G09 privacy controls** (`missing` → `implemented`) — new
  `src/agent/privacy.ts`: `memoryCloudOptIn`, `cloudTeasersEnabled` and
  `anonymousCounts`, all defaulting to **off**, persisted in
  `~/.lightcode4/privacy.json`, with a corrupt or hand-edited file falling back
  to the defaults rather than to "on". The opt-in is enforced in the write path,
  not in a panel: with it off (or with no endpoint configured) a memory is
  written to disk and `fetch` is never called — the spec's own test. Anonymous
  counts are built from an action-name **allow-list**, so an event carrying
  `model` or `prompt` cannot leak them. The data folders are returned as real
  absolute paths with an `exists` flag, the cloud-deletion note ships as a
  constant quoted wherever a cloud offer appears, and the whole thing is
  reachable from `GET/POST /api/privacy` and `harness privacy`. Nine tests in
  `tests/unit/privacy.ts`, one of which poisons `fetch` around the *real*
  workspace `MemoryStore` to prove the claim holds for the store the agent
  actually uses.
- **FR-D18 model health check / repair** (`missing` → `implemented`) — new
  `src/agent/model-health.ts`. `checkModels` re-hashes every `.gguf` /
  `.safetensors` file against a manifest of `sha256` + source URL and reports
  four separate buckets — **healthy**, **corrupt**, **missing**, **recorded** —
  because "hashed it for the first time" is not the same claim as "verified it".
  `repairModels` re-fetches only corrupt-or-missing entries that have a recorded
  source, re-hashes what it downloaded before calling it repaired, deletes bytes
  that came back wrong instead of leaving a file that looks loadable, and refuses
  to invent a URL when no source was recorded. `harness pull` now writes the
  source URL into the manifest (without that, repair can only ever say "no source
  recorded"); `harness models health [--repair]` and
  `GET/POST /api/models/health` expose it. Six tests, with a **real local HTTP
  server** as the transport so "fetched only that shard" is asserted against the
  request log and a wrong-bytes download is exercised for real. Honest limit
  recorded in the map: the hashes are trust-on-first-use — a file that was
  already corrupt the first time it was seen gets blessed, and there is no vendor
  signature to appeal to.
- **FR-D13 extra model ids** (`missing` → `implemented`) — new
  `src/agent/extra-model-ids.ts`: a per-provider list in
  `~/.lightcode4/extra-model-ids.json`, merged into `/api/models` **beside**
  what each engine advertised (manual entries marked `manual`, never duplicated)
  and returned separately so the picker can label them. `harness models ids
  list|add <provider> <id>|rm` manages them. Ids are validated as single tokens,
  so whitespace/quotes/control characters are refused rather than ending up in a
  request body. The half of the spec that usually gets skipped — "a chat to it
  returns tokens" — is asserted for real: a local HTTP server that deliberately
  advertises only `listed-model` answers a streaming chat to `my-org/my-model`,
  and the test checks both that tokens arrive and that the request body carried
  the id the user typed. Five tests.
- **FR-H03 updates** (`missing` → `partial`) — the machinery existed all along
  (`src/agent/updater.ts`, digest-verified downloads, explicit install, rename
  swap with rollback) but the map had never been updated. It stays `partial`, not
  `implemented`, because the digest comes from the same API that serves the
  payload: no signature independent of GitHub, so a compromised repo could serve
  a digest matching its own bytes.

Two of those are recent, and both closed an *entry-point* gap rather than a
product gap: `task_write` (the LU todo list) existed but was registered only by
the dashboard's own registry, so `harness run` and the TUI had no todo list at
all, and `run_tests` did not exist — the agent ran `shell` and re-read the log to
find the exit code. Both now hang off `AgentHarness` / `createBuiltinTools`, so
one registration reaches the CLI, TUI, gateway, dashboard and subagents.
`tests/unit/entry-parity.ts` asserts that, and asserts the test tool's verdict
against a real child process's true exit status.

The harness's real strength is the security spine (C) — approval, sandboxing,
egress, audit, scope — which is why it is the only group with double-digit
`implemented`. Everything else is honest `partial` (a callable primitive, not the
LU product surface) or `missing` (no implementation at all). `out-of-scope`
marks desktop-shell and cloud-commerce features that a CLI-plus-dashboard harness
is not trying to reproduce.
