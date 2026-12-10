# UI Gap Review — LightCode⁴ dashboard

Audited on 2026-12-10 with a real browser (Brave via `playwright-core`), driving the
actual dashboard served by `startDashboardServer`, not a storybook or a mock.

```
node scripts/ui-audit.mjs                 # human summary, exits 1 on warn/error
node scripts/ui-audit.mjs --json          # machine-readable report
node scripts/ui-audit.mjs --only studio   # single section
node scripts/ui-audit.mjs --shots docs/ui-shots
npm run ui:audit
```

Latest run: **0 console errors, 0 page exceptions, 0 failed same-origin requests,
0 warnings** across 10 views, the chat loop, the coding loop, panels, a11y,
390px responsive, reduced motion and both themes.

---

## 1. What the audit actually exercises

| Section | What is driven | What is asserted |
| --- | --- | --- |
| boot | `GET /` | HTTP 200, title, no console/page errors |
| views ×10 | every `[data-view]` nav button | errors, failed requests, `undefined/NaN/[object Object]` text, horizontal overflow, clipped buttons |
| chat | type → send → wait `.turn` | reply arrives, echo present, provider stated, composer returns to idle |
| chat affordances | `/`, file input, hover actions | slash menu opens, attachment input exists, action bar has copy/retry/fork/speak |
| coding loop | `+ New` → edit → `⌘S` | file created, editor bound, dirty indicator, content persisted via `/api/file` |
| panels | Files drawer on chat *and* on a non-chat view | drawer is ≥200×200, re-docks when returning to chat, reserves space at 1440px, and keeps its close button inside |
| controls | Settings, ⌘K palette, model picker, terminal, new tab | each produces a visible result |
| shortcuts | `?`, `⌘T`, `⌘,` | overlay opens with a real list, shortcuts actually fire |
| streaming | send mid-length prompt | composer enters stop state, Escape stops it |
| a11y | all focusables | accessible names, `<img alt>`, live region on transcript |
| responsive | 390×844 | no h-overflow, composer visible and not covered |
| motion | `prefers-reduced-motion: reduce` | no animation longer than 100 ms |
| theme | light + dark | WCAG AA contrast for real text (decorative glyph runs excluded) |

## 2. Defects found and fixed

| # | Severity | Defect (evidence) | Fix |
| --- | --- | --- | --- |
| 1 | **critical** | At 390 px the 280 px sidebar stayed in flow: main column 110 px, composer 54 px wide. Mobile was unusable. | `@media (max-width:760px)` turns the sidebar into an off-canvas drawer with scrim; JS `openMobileNav/closeMobileNav`, close on nav click, Escape, or viewport widening. |
| 2 | **high** | Files/Activity/Artifacts/Terminal drawer measured **0×0** on every non-chat view, because `#rightDrawer` lives inside `#view-chat`, which is `display:none` there. Clicking Terminal on Git did nothing visible. | `syncDrawerHost()` promotes the drawer to `position:fixed` (`body` child, `.drawer-global`) while a non-chat view is active and re-docks it on return to chat. On ≥1280px the active view reserves the drawer's width (`padding-right`) so it docks instead of covering; below that it overlays. The drawer starts under the tab strip, so the strip stays clickable. |
| 2b | **medium** | The drawer's seven pane tabs overflowed a 400–460px drawer: *Target Audit* was cut and the close button collided with it. | `.drawer-top .seg` is a hidden-scrollbar horizontal scroller with non-shrinking tabs; close button pinned. |
| 3 | **high** | `⌘T` was advertised in the tab button tooltip and in the palette but never bound; only the `+` click worked. | Bound `⌘T` in the global keydown chain, guard `!shiftKey`. |
| 4 | **medium** | Light theme `--text-3` measured 2.91–3.51:1 (AA needs 4.5). | light `--text-2:#57452a`, `--text-3:#75603c`; dark `--text-3:#9a8968`. Worst case now 4.74:1. |
| 5 | **medium** | Shortcut overlay listed 6 entries with no search; half the real bindings were undocumented. | Regrouped into Navigation / Panels / Sessions / Editor, 21 rows, live filter box, `⌘,`, `⌘B`, `⌘⇧F`, `⌘⇧P`, `⌘⇧R`, `⌘D`, `⌘S` documented. |
| 6 | **medium** | `prefers-reduced-motion` covered exactly one rule; mascot hops, glyph rain, pulse rings and transitions ignored the OS setting. | Global `animation/transition-duration: .01ms` + `scroll-behavior:auto` under `prefers-reduced-motion: reduce`. |
| 7 | **medium** | Transcript had no live region, so screen readers never announced new turns. | `#chatInner` is `role="log" aria-live="polite" aria-relevant="additions text"`, `aria-busy` synced with the streaming state. |
| 8 | **low** | `#browserShotImg` had no `alt`. | Descriptive alt added. |

Verification for each fix is in the audit itself, not only in this document:
`MOBILE_H_OVERFLOW`, `DRAWER_INVISIBLE_OFF_CHAT`, `DRAWER_NOT_REDOCKED`,
`SHORTCUT_DEAD`, `LOW_CONTRAST`, `MOTION_NOT_REDUCED`, `THIN_SHORTCUT_HELP`,
`UNLABELLED_CONTROLS`, `IMG_NO_ALT` all pass.

## 2c. The five "left alone on purpose" items — now fixed

| # | Item | Fix |
| --- | --- | --- |
| 9 | **Nav said *Studio*, page showed *Skills*** | The view is now `skills` end to end (`data-view`, `#view-skills`, `⌘⇧S`, palette, audit); `switchView("studio")` stays as a compatibility alias. Labelled exactly what it opens. |
| 10 | **Native `prompt()` / `confirm()`** on + New, delete file, delete session | One promise-based in-app dialog (`window.lcPrompt` / `window.lcConfirm`, `#lcDialogBg`) with the product's own modal styling, Enter to submit, Escape/backdrop to cancel. Audited: a native dialog now fails the suite (`NATIVE_PROMPT`). |
| 11 | **6 000 skill cards rendered at once** | Grid windows to 120 cards (tunable via `window.GALLERY_PAGE_SIZE`) with a *Show N more — 120 / 6076* button; the window resets when the filter changes. `GALLERY_UNWINDOWED` / `GALLERY_MORE_DEAD` guard it. |
| 12 | **`.DS_Store` / `Thumbs.db` in the file tree** | `SKIP_FILES` in `listWorkspaceFiles` drops OS/editor droppings only — hidden directories (`.github`) still walk and dotfiles like `.env` still list. |
| 13 | **No modal focus management** | A `MutationObserver`-based manager moves focus into any `.modal-bg.open`, wraps Tab/Shift+Tab inside it, sets `role="dialog" aria-modal="true"`, and restores focus to the opener on close. `MODAL_NO_FOCUS` / `MODAL_FOCUS_ESCAPE` / `MODAL_FOCUS_NOT_RESTORED` guard it. |

## 3. Compared with this platform's own UI

Where LightCode⁴ is already at or above parity:

- **Conversation affordances** — per-turn action bars (copy, edit-as-branch, rewind,
  fork, retry with variant pager, speak, trail inspector, route + model pills,
  checkpoint undo) are richer than a plain chat shell.
- **Multi-thread tabs** with drag reorder and per-tab worktrees.
- **Coding surface** — file tree, inline editor, diagnostics, terminal, browser
  stream, artifacts, activity feed, all in one contextual drawer.
- **Model control** — provider/model/effort/response-style popover with vision
  flags and local-vs-cloud routing pills.
- **Governance** — approval cards, permission scopes, security audit, usage
  metering all reachable from the same shell.

Where it still loses, and what to do next (deliberately not changed in this pass,
since each is a design decision rather than a bug):

1. **Information architecture** — the sidebar slot labelled *Studio* now lands on
   **Skills · Connectors**, while file editing only exists inside the drawer. The
   audit had to be told this; a user will guess wrong. Either rename the nav item
   to “Skills” or split a real “Studio” page from skills.
2. **Native dialogs** — `+ New` file uses `prompt()`, and delete uses `confirm()`.
   They block the renderer, can't be styled, and are invisible to automation and
   to assistive tech. Replace with the existing modal component pattern.
3. **Scale** — the Skills page renders ~6 000 cards with no windowing. Fine at 3
   columns on a laptop, but it will jank on resize/scroll once filters churn.
   Virtualize the grid or paginate at ~200.
4. **Workspace listing hygiene** — `SKIP_DIRS` filters `.harness`, `node_modules`,
   etc. but not dotfiles themselves, so `.DS_Store` can appear in the tree.
5. **Mobile tab strip** — no overflow strategy yet (scroll-snap or overflow menu);
   it fits at 390 px today only because tabs are few.
6. **Focus management** — opening Settings/palette/drawer does not move focus into
   the panel nor trap it; Escape closes but focus return is ad-hoc.

## 4. Files touched

- `src/ui/dashboard.html` — mobile off-canvas nav, drawer host sync, contrast
  tokens, live region, alt text, shortcut overlay rewrite, `⌘T`, reduced-motion.
- `scripts/ui-audit.mjs` — new end-to-end UI audit (views, chat, coding loop,
  panels, controls, shortcuts, streaming, a11y, responsive, motion, theme).
- `package.json` — `ui:audit` script.
- `docs/ui-shots/` — screenshots captured by the run.

## 5. Regression status

```
node_modules/.bin/tsc --noEmit -p tsconfig.json   → clean
node scripts/eval-gate.mjs                        → GATE PASSED (229 unit, 3 golden, 9 HTTP, 53.9% lines)
node scripts/ui-audit.mjs                         → 0 errors, 0 warnings
```

## 6. Documenting the UI

Screenshots are generated, not hand-grabbed:

```
npm run ui:shots -- --out docs/ui-shots
```

`scripts/ui-shots.mjs` boots the dashboard in-process on port 0 against a throwaway temp workspace, so it never touches real `.harness` state, then walks all ten views plus the skills pagination footer, the in-app dialog, and the 390 px layout. `UI_AUDIT_CHROME` picks the browser binary if Brave is not where it usually is.

Ad-hoc probe scripts belong in `scripts/`; root-level dotted scratch files (`.five.mjs`, `.shots.mjs`, `.probe-*`, `.scratch-*`) are ignored by git so a throwaway experiment cannot end up in a commit.

## 2d. Sessions, the rail and the composer — second pass

The first pass covered chrome (nav, drawers, contrast). This one went after the part people actually live in: several sessions open at once.

| # | Symptom | Cause | Fix |
| --- | --- | --- | --- |
| 14 | Typing in one tab, clicking another, and your half-written message came along | One `<textarea>`, no per-tab state | `captureComposer` / `restoreComposer` stash draft **and** attachments on the tab; every switch path (tab click, close, new tab, worktree tab, history row) runs both |
| 15 | Attachments picked in one session showed up in the next | `state.attachments` was a single global array | Same per-tab stash; `sendPrompt` only touches the composer DOM when the sending tab is the visible one |
| 16 | A follow-up queued while a run was going could be sent into a *different* session | One global `messageQueue`, drained with `activeTab()` at stream end | Queue lives on the tab (`tab.queue`, `tabQueue()`); the drain sends with `sendPrompt(..., { tab })`, never with whatever is on screen |
| 17 | Switching away mid-reply and back either froze the reply or painted it twice | The live run held DOM references; a re-render replaced them | Rendered turns are tagged `data-live`, `ensureTurnEl` re-adopts the rendered element (and recreates it when detached), so deltas rewrite the same node |
| 18 | Closing a tab mid-run left the server streaming into a thread nobody could see | `closeTab` only dropped the object | Closing a streaming tab now aborts its stream and tells the server |
| 19 | The rail came back expanded after every reload | Collapse state lived only in the DOM | Persisted to `lightcode4-sidebar-collapsed`; restored on boot (phones still start expanded) |
| 20 | Sessions beyond the 40th were unreachable, with no hint they existed | `sessions.slice(0, 40)` | Paged at 40 with a *Show N more · 40 / 45* footer; the limit resets when the list shrinks |
| 21 | The composer stayed one line tall and scrolled internally | `rows="2"`, no autosize | `autoGrowComposer()` grows to 180px then scrolls; runs on input, on send and on draft restore |
| 22 | Deleting a project (or having it deleted by a teammate) left the rail filtering on a dead id — every session vanished with no explanation | `state.activeProjectId` was never validated | `loadProjects` clears an active project that no longer exists (`STALE_PROJECT_FILTER`) |
| 23 | The stop button was near-black with a cool blue halo, and the working mascot hopped every 0.68 s | Two surviving pieces of the old "neutral + accent" palette | Stop is warm ink (`#2a2018` dark / `#6d4f28` light) with a warm halo on a 2.4 s breath; the mascot breathes every 3.4 s (`mascotWorkBreathe`) instead of hopping |
| 24 | Two mascots floated in the empty state — one in the ambient scene, one perched on the folder name | The scene layer paints its own copy and the hero paints an interactive one | `.chat-col.is-empty .scene-sun-masc` is hidden; the parked mascot is the only one, and the only one that is clickable |
| 25 | The mic/send disc was cool grey on the cream sheet | Base light rule was `#e5e7eb`, inherited from before the warm palette | Warm stone `#ece2cf` / hover `#e0d2b9` / ink `#3a2c18` |

Every one of these is now watched by the audit: `DRAFT_LEAK`, `DRAFT_NOT_RESTORED`, `NEW_TAB_LEAKS_TRANSCRIPT`, `NEW_TAB_LEAKS_DRAFT`, `QUEUE_LEAK`, `QUEUE_SENT_WRONG_TAB`, `STREAM_LEAKS_INTO_OTHER_TAB`, `LIVE_TURN_LOST`, `LIVE_TURN_STALLED`, `LIVE_REPLY_DUPLICATED`, `LIVE_REPLY_INCOMPLETE`, `SESSION_LIST_UNPAGED`, `SESSION_MORE_MISSING`, `SESSION_MORE_DEAD`, `HISTORY_ROW_DEAD`, `HISTORY_ROW_DUPLICATES_TAB`, `SIDEBAR_NO_COLLAPSE`, `SIDEBAR_NOT_PERSISTED`, `SIDEBAR_STATE_LOST`, `COMPOSER_NO_AUTOSIZE`, `SHIFT_ENTER_SENDS`, `SHIFT_ENTER_SENT_TURN`, `PROJECT_NOT_SAVED`, `PROJECT_NOT_RENDERED`, `MODE_SWITCH_STRANDED`, `CODE_NAV_IN_CHAT_MODE`, `STOP_NOT_THEMED`, `STOP_COLD_HUE`, `MASCOT_TOO_BUSY`, `MASCOT_NO_MOTION`.

The stream-isolation probe drives a stubbed SSE with two deltas 1.5 s apart and switches tabs between them, so it fails if the reply leaks into another session, stalls after coming back, or is painted twice.

Both calm probes read state the way a person does — after the transition settles. The stop control cross-fades between `mic`/`send`/`stop`, so reading `backgroundColor` in the same tick returns the *outgoing* colour; the probe now waits ~360 ms. Colour parsing also rejects non-`rgb()` values instead of scraping digits out of `oklab(...)` and reporting a bogus hue.

