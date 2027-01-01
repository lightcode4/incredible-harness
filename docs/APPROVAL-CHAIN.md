# The approval chain, and the test that proves each link

The dashboard has two ways a tool call can be gated by a human. They are separate
subsystems with different guarantees, and the difference matters when reading the
code: one hands out a spendable token, the other asks and waits.

| Leg | Mechanism | State |
| --- | --- | --- |
| Interactive | `PermissionEngine` prompter → `approval_request` SSE → `POST /api/approve` | asked per call, one-shot by default |
| Cross-process | `CommandApprovalStore` file + `lcap_…` token in the tool arguments | single use, bound to tool + args + session |

## What the tests assert

| Claim | Test |
| --- | --- |
| A token is spent once, on the exact call it was bound to, and cannot be retargeted | `tests/unit/approval-consumption.ts` |
| A token issued by the running dashboard is spendable by another OS process, and replay is refused | `tests/unit/approval-live.ts` (`live approvals: …`) |
| The *agent's own* tool call blocks on a human, runs after `allow`, and the next identical intent asks again | `tests/unit/approval-agent-loop.ts` (`live agent turn: …`) |
| The gate is the difference: the same turn with approvals off writes immediately and never asks | `tests/unit/approval-agent-loop.ts` (`control: …`) |

The last two are the ones that keep the story honest. They spawn the real
`harness ui` process, point a real provider adapter at a local fake model that
emits a `write_file` call, and assert on effects rather than on messages:

- while the human is being asked, the target file does not exist — the gate is
  before the side effect;
- after `allow`, the file exists with the exact bytes, and the harness's own
  record says `approved: true, isError: false`;
- a second intent in the same session gets a *new* approval id and is asked
  again — a one-shot allow is not a standing rule;
- after `deny`, the record says `approved: false`, the error text is the user's
  denial, and no bytes appeared;
- the control turn with `approvalMode: "allow"` produces no `approval_request`
  at all and still writes, which is what makes the first assertions evidence of
  a gate rather than of a tool that runs regardless.

`approvalMode` maps to `PermissionEngine` as: `allow` → `defaultAction: allow`,
`readonly`/`plan` → `deny`, anything else → `ask` with `allowReadOnly` (except
`review`). Chat-mode sessions are forced to `allow` and are deliberately
tool-light (`CORE_TOOL_FLOOR` vs `CHAT_TOOL_FLOOR`).

## Why a fake model instead of a stubbed provider

Stubbing the provider would stub the loop the claim is about. Here the agent's
turn, the tool loop, the permission engine, the dashboard prompter, the approve
route and the file write are all the product's own code; only the model's
*decision* is scripted. The fake also proves it was driven as a loop: it records
one call per intent and a follow-up call carrying the tool result.

## Isolation

Both suites run the dashboard with `HOME` pointed at a temp directory, so
`defaultCommandApprovalFilePath()` (`~/.lightcode4/command-approvals.json`) and
the chat stores resolve inside the sandbox. No test touches the real profile.
