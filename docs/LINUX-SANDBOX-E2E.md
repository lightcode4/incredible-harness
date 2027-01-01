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
| 15 | **exec** | through the routed relay: an **allowlisted** host returns real upstream bytes, a non-allowlisted host returns `403`, a forged proxy token returns `407`, and with no relay at all the same host is unreachable | egress is either not enforced or not usable on Linux |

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

## Layer 15: how a route-less namespace still gets egress

The old Linux plan had no honest answer. A proxy *inside* the namespace has no
upstream (same missing route as its client), and a proxy *on the host* is
unreachable (no route into the namespace). Bridging with a veth pair needs
`CAP_NET_ADMIN` in the host namespace, which ordinary containers refuse
(`ip link add … type veth` → `Operation not permitted`).

The routed design uses the one channel a namespace always shares: the filesystem.

```
  host                                    network namespace
  ────                                    ─────────────────
  proxy  ←── unix socket ←── relay 127.0.0.1:P ←── curl / npm / anything
  (policy,          (dumb byte pipe,        (proxy env vars point at the relay)
   token,            no policy, no
   upstream)         upstream route)
```

- The **policy and the upstream connection stay outside the sandbox**. The
  sandboxed process is handed a socket path and a port, never the policy
  (`LC4_EGRESS_POLICY_B64` is no longer shipped in) and never a route.
- The **relay holds no authority**. It pipes bytes; every request still has to
  carry the proxy token, and a forged token gets `407` from the far side. There
  is nothing inside the sandbox worth subverting because the decision is not made
  there.
- `--unshare-net` stays on, so direct traffic is impossible regardless of the
  proxy: no route, no DNS.
- Under Bubblewrap the socket directory is re-bound **after** `--tmpfs /tmp`,
  otherwise the tmpfs hides the very socket the sandbox needs.

Run it with:

```bash
scripts/linux-egress-e2e.sh
```

It needs Linux with `unshare -Urn` (loopback inside the namespace is brought up by
a user namespace, so no host network capability is required) and **does not need
bwrap** — which matters, because this leg was written on a host where bwrap could
not be installed at all. `tests/unit/linux-namespace-egress.ts` has two argv/plan
assertions that run everywhere and the execution layer that skips elsewhere.

## Recorded runs

| Date | Where | Command | Result |
|---|---|---|---|
| 2027-01-01 | Ubuntu 22.04 / kernel 6.6.95, container, **no bwrap** (apt 503, and bwrap's meson hard-depends on libcap headers this image lacks) | `scripts/linux-egress-e2e.sh` | 4 passed, 0 failed, 0 skipped — allowed host fetched real bytes, non-allowlisted → `403 EGRESS_DENIED`, forged token → `407 EGRESS_PROXY_UNAUTHORIZED`, no relay → unreachable |
| 2027-01-01 | same box | `tests/run.ts` (full suite) | 639 passed, 0 failed, 3 skipped |
| 2027-01-01 | macOS arm64 (Darwin 27.3.0) | `tests/run.ts` (full suite) | 642 passed, 0 failed, 2 skipped |

The skipped three on Linux are the two bwrap execution halves plus the Seatbelt
egress leg; the skipped two on macOS are the bwrap execution halves. Nothing else
is platform-gated.

## What is still not covered by this plan

- **The routed relay under Bubblewrap itself.** The argv says `--ro-bind <socket
  dir> <socket dir>` after `--tmpfs /tmp` and `tests/unit/linux-namespace-egress.ts`
  asserts that order, but no run has yet exercised bwrap with it end to end —
  layer 15 runs the same relay through `unshare -n`. Treat "routed egress inside
  bwrap" as argv-verified, not execution-verified, until that run exists.
- ~~Seatbelt parity on macOS~~ — closed: `tests/unit/macos-sandbox.ts` runs the
  same layers (argv, write confinement, unreadable home, denied loopback, exit
  codes) on `sandbox-exec`, so both engines now have a scripted run.
- **Docker Desktop / WSL2 bring-up** (GPU passthrough on the 4090 box, the
  `host.docker.internal` difference): separate from bwrap, see `STATE.md`.
