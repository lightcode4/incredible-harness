# Linux / Bubblewrap E2E — what to assert, in what order

Everything sandbox-related in LightCode⁴ has so far been exercised on macOS
(Seatbelt) and through Docker on macOS. The `bwrap` path — the one that runs on a
real Linux host — has only ever been checked by reading its argv. This is the
plan for turning that into a scripted run.

Run it with one command on any Linux host, VM or container:

```bash
scripts/linux-sandbox-e2e.sh
```

The script installs bubblewrap if needed, prints the engine and kernel, warns
about the two sysctls that silently break `bwrap`, and then runs
`tests/unit/linux-sandbox.ts`.

## Why the test is split in two halves

`tests/unit/linux-sandbox.ts` has an **argv half** and an **execution half**.

- The argv half runs on every machine, macOS included. The argv is the contract:
  it is precisely what the kernel will be handed. If `--bind / /` ever appears in
  that list, no amount of Linux testing is needed to know the sandbox is gone.
- The execution half needs a real kernel and is registered as a **skip** off
  Linux, with the reason in the skip line. That way `591 passed, 0 failed` on a
  Mac can never be read as "the Linux sandbox works" — it reads as "one Linux
  assertion never ran".

## Ordered assertions

Each one is a separate layer. They are ordered so that the earliest failure is the
most fundamental: a write-confinement failure makes every later result meaningless.

| # | Layer | Assertion | Failure means |
|---|---|---|---|
| 1 | argv shape | argv starts with `/usr/bin/bwrap`, carries `--die-with-parent`, `--unshare-net`, `--unshare-pid` | the builder stopped asking for isolation; check `buildKernelSandboxArgv` |
| 2 | argv shape | `--ro-bind / /` present, and no `--bind … /` (writable root) | the root is writable — total sandbox loss |
| 3 | argv shape | `--tmpfs $HOME` (hideHome) or per-dir `--tmpfs ~/.ssh|.aws|.gnupg|.kube` | credentials become readable inside the sandbox |
| 4 | argv shape | command is the tail: `/bin/sh -c <cmd>` are the last three words | something could be appended after the command |
| 5 | argv shape | network allow drops *only* `--unshare-net` | an allow-network plan accidentally drops pid isolation too |
| 6 | refusal | a machine without `bwrap` throws `SandboxUnavailableError` | a command the user asked to confine would run unconfined |
| 7 | **exec** | write inside the workspace → exit 0, file present, content round-trips | the workspace bind is broken; nothing else can be trusted |
| 8 | **exec** | write to `$HOME/x` → non-zero exit, file absent on the host | write confinement is gone |
| 9 | **exec** | `touch /etc/…` → non-zero, absent on the host | the read-only root bind is not read-only |
| 10 | **exec** | `ls -a $HOME` is empty; `cat ~/.ssh/id_rsa` fails | home masking is not applied, or applied after the bind |
| 11 | **exec** | `/sys/class/net` has `lo` and no uplink | `--unshare-net` is not taking effect (host netns leaked in) |
| 12 | **exec** | a file written to `/tmp` inside does not appear in the host `/tmp` | `/tmp` is the host's, not the sandbox tmpfs — a staging path between runs |
| 13 | **exec** | `exit 7` propagates as 7; a workspace file is readable in and out | the wrapper mangles exit codes or cwd |
| 14 | **exec** | through `__egress-exec`: the target sees `http://lc:<token>@127.0.0.1:<port>` and a non-allowlisted host comes back `EGRESS_DENIED`; without the proxy the same host has no route at all | the namespace proxy is decorative, or the netns is not isolated |

## Failure signatures worth recognising

- **`bwrap: Creating new namespace failed: Operation not permitted`** — the host
  disallows unprivileged user namespaces. Check
  `/proc/sys/kernel/unprivileged_userns_clone` (Debian/Ubuntu) or
  `/proc/sys/user/max_user_namespaces`. Common inside containers: the container
  needs `--privileged` or `--security-opt seccomp=unconfined` plus
  `--cap-add SYS_ADMIN`, otherwise assertion 7 fails and it looks like a bug in
  the builder.
- **`bwrap: Can't bind mount / on /: Read-only file system`** in a container —
  the container's own root lacks the mounts bwrap needs; use a VM or a
  privileged container.
- **Assertion 10 passes but 8 fails** (or the reverse) — masking and write
  confinement are independent in bwrap (`--tmpfs` versus `--ro-bind`), so a
  partial pass points at argv *order*, not at the kernel.
- **`bwrap` installed somewhere other than `/usr/bin/bwrap`** — the builder
  hardcodes that path. The script fails early rather than reporting "sandbox
  unavailable" at runtime.
- **A workspace under a symlinked path** (e.g. `/var` → `/private/var` on macOS,
  `/tmp` → `/private/tmp`): the kernel compares real paths, so a lexical path
  silently denies every write. `buildKernelSandboxArgv` canonicalizes the
  workspace before handing it to either engine, and `tests/unit/macos-sandbox.ts`
  reproduces the case by running inside `os.tmpdir()`.

## What is still not covered by this plan

- **Reachable allowlisted host under the namespace proxy.** Layer 14 asserts that
  the proxy is the only egress path and that it refuses what the policy refuses,
  but *not* that an allowed host can be fetched: the proxy runs inside the netns,
  so it has the same missing route as its client. nsenter into the namespace plus
  an upstream on the host side is the missing piece; until then, treat an
  allowlisted fetch as unproven on Linux and use Seatbelt (which proxies from the
  host side) where egress actually has to work.
- ~~Seatbelt parity on macOS~~ — closed: `tests/unit/macos-sandbox.ts` runs the
  same layers (argv, write confinement, unreadable home, denied loopback, exit
  codes) on `sandbox-exec`, so both engines now have a scripted run.
- **Docker Desktop / WSL2 bring-up** (GPU passthrough on the 4090 box, the
  `host.docker.internal` difference): separate from bwrap, see `STATE.md`.
