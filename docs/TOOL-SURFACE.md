# Tool surface: one floor, every door

Capability used to depend on which entry point built the harness. `task_write`
was in the dashboard's own registry and nowhere else, so `harness run` and the
TUI had no todo list; `run_tests` was in nobody's. Both were found by hand,
months apart, and each fix was "add one more `register` to one more list" — which
is exactly how the next one gets missed.

`src/agent/tool-floor.ts` replaces that with a check at construction.

## The tiers

| Floor | Required tools | Who uses it |
|---|---|---|
| `core` (default) | `read_file`, `write_file`, `edit_file`, `list_files`, `grep`, `run_shell`, `task_write`, `run_tests`, `tool_search` | CLI `run`/`chat`, dashboard code mode, gateway, swarm, mission control (bounded+), subagents, evals, automation |
| `chat` | `web_search`, `fetch_url`, `create_artifact`, `read_pdf`, `task_write`, `tool_search` | the dashboard's global chat session |
| `readonly` | `read_file`, `list_files`, `grep`, `tool_search` | read-only subagents, `ask`-autonomy mission control |
| `none` | — | fixtures that isolate one mechanism (parallel dispatch, artifact events, vision forwarding, skill disclosure, provider transport) |

A tool is in `core` only if an agent without it cannot do the job it is given:
read, edit, look around, run, track, verify. Optional surface — web, media,
notebooks, MCP, browser — never belongs there. `tool_search` is included because
everything else is deferred behind it: a harness holding sixty tools that cannot
search them effectively holds the handful in the first turn's schema.

`chat` is enforced by name because the chat system prompt names those tools.
A prompt that promises `web_search` with no `web_search` behind it is how a model
ends up narrating a search it never performed.

## How it fails

```text
ToolFloorError: dashboard chat session is missing required tools for the "chat"
floor: web_search. Register them, or pass capabilityFloor: "readonly" | "none"
with a comment saying why this surface is narrower.
```

It fails at construction, before a turn runs, and it names the surface through
the `surface` option so the message says which door you came in by.

## Where it is declared

Every `new AgentHarness({...})` under `src/` that hands in its own `tools`
registry must declare `capabilityFloor` or be the shared builtin set. Two sites
were narrowed on purpose and now say so:

- `src/agent/mission-control.ts` — `ask` autonomy gets a read-only slice of the
  builtins, so it declares `readonly` (or `core` for wider autonomy).
- `src/agent/subagent.ts` — the child clones the parent's registry, so it
  inherits the floor the parent cleared; declared `readonly` for read-only
  children, `core` otherwise.
- `src/ui/server.ts` — dashboard sessions declare `chat` or `core` by
  `workspaceMode`.

## Assertions

`tests/unit/tool-floor.ts`:

1. The pure check agrees with the constructor and names the missing tools.
2. A default harness clears `core` with nothing registered by hand.
3. A narrow registry fails at construction, naming the surface and the tools.
4. Narrowing is accepted only when declared.
5. The `chat` tier fails when the prompt's tools are missing.
6. A **source-level audit** walks every `new AgentHarness(` in `src/`, and fails if
   a site passes its own `tools` without declaring a floor. The runtime gate only
   catches paths a test actually builds; the audit catches the ones it does not.

`tests/unit/entry-parity.ts` covers the same class from the other end: `run_tests`
and `task_write` must exist on whichever registry the CLI builds, and the test
tool's verdict is checked against a real child process's exit status.

## Presence is not liveness

The floor proves a tool is on the registry. It cannot prove the tool does
anything: the approval store was present on every surface and still dead, because
nothing read it. `tests/unit/tool-liveness.ts` closes that gap with one assertion
per core tool, driven through a real `AgentHarness` turn (dispatch, permission
check, tool record, result formatting) and checked against an effect that outlives
the turn:

| Tool | Observed effect |
|---|---|
| `write_file` / `edit_file` | bytes on disk, read back independently of the tool result |
| `read_file` / `list_files` / `grep` | the marker from the file appears in the tool record |
| `run_shell` | `STDOUT` from a process that actually ran |
| `run_tests` | the declared command resolved, real exit status, and a failing suite arrives as `isError` with `exitCode: 1` |
| `task_write` | `.harness/tasks/<session>.json` on disk, through a turn |
| `tool_search` | a deferred tool is absent from the provider specs before, present after |

The chat surface is checked the same way against the tools its prompt promises: a
loopback HTTP server for `fetch_url` (bytes, not a schema), and `create_artifact`
must emit `artifact_created` on the stream. A read-only engine must read and be
*refused* on write; an `ask` engine must refuse and say why, so the model reads a
denial instead of quietly skipping.
