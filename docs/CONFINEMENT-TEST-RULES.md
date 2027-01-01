# Rules for tests that claim confinement

A sandbox test is unusually easy to write in a way that passes while proving
nothing. Every item below is a real bug found in this repo, not a hypothetical.

## 1. A refusal needs a positive control

"The write was refused" says nothing unless the same write succeeds with nothing
in the way. The control runs first, as the same user, without the sandbox.

- Found: `touch /etc/lc4-should-not-exist` in both sandbox suites. An
  unprivileged run fails to write `/etc` *with or without* a sandbox, so the
  assertion would have survived deleting the sandbox entirely — and if the suite
  ever ran as root, it would have written to the host for real.
- Fix: `hostWritablePath()` picks a directory the user can write unconfined
  (`/var/tmp`, then `dirname($HOME)`; `/private/var/tmp`, `/var/tmp`,
  `/Users/Shared` on macOS), proves it with a control write, removes it, then
  runs the same write inside the sandbox and asserts no bytes appeared.

## 2. Never use a privileged path as the blocked target

Root-only paths (`/etc`, `/opt`, `/usr/local/bin`) are already unwritable, so
they cannot distinguish sandboxed from unsandboxed. Pick something the user owns
but the policy does not allow.

## 3. An empty result needs proof the producer ran

```
ls -a "$HOME"        # empty because it is masked — or because ls never ran
```

Both produce empty stdout. Assert the exit status first, otherwise a sandbox that
refuses to start "proves" the home directory is empty.

## 4. Assert effects, not exit codes

Exit codes lie in both directions: bwrap can exit non-zero for a mount failure,
and a write into a masked `$HOME` can exit 0 with the bytes going nowhere. Assert
the file, the socket, the bytes at the destination — and for network claims, that
the upstream's unique marker string is absent from the response.

## 5. Ask the mechanism, not a proxy for it

`/sys/class/net` is a host bind mount, so it lists `eth0` even inside a fresh
network namespace. The layer was "proving" isolation by reading a view that
cannot see the change. `ip -o link show` asks the kernel that actually holds the
namespace.

## 6. Delete the feature; the test must fail

Before trusting a new assertion, mentally remove the mechanism it claims to test.
If the test still passes, the assertion is decoration. Two current examples that
survive this check: the agent-loop approval suite carries an explicit
`approvalMode: "allow"` control turn that must produce no request, and both
sandbox suites carry the unconfined write control from rule 1.

## Audited and found sound

Checked against the rules above and left alone:

- `tests/unit/modules.ts` — native sandbox: exit code 3 survives, `$LC4_TEST_SECRET`
  is absent from the child's output, a marker written into `$HOME` does not
  appear on the host, a local server that answers unconfined reports "blocked"
  inside, a detached child cannot keep the call open.
- `tests/unit/tool-liveness.ts` — every claim is a real effect (file bytes,
  command output, exit status) and every deny asserts absence.
- `tests/unit/linux-namespace-egress.ts`, `process-egress.ts` — allowed traffic
  must carry the upstream marker, denied traffic must carry `403 EGRESS_DENIED`,
  forged tokens `407 EGRESS_PROXY_UNAUTHORIZED`, all with the marker absent.
- `tests/unit/toolchain.ts` — contract only (literal argv, no shell), no exec.

`tests/unit/linux-sandbox.ts` and `macos-sandbox.ts` now carry controls at every
refusal site; the Linux leg is re-run by `scripts/linux-sandbox-e2e.sh` and was
verified on the Linux host (10 passed / 1 skipped for pid isolation).
