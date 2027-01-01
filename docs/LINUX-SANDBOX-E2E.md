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
| 11 | **exec** | `ip -o link show` lists `lo` and no uplink | `--unshare-net` is not taking effect (host netns leaked in). `/sys/class/net` cannot answer this: sysfs is a host bind mount, so it lists the host's interfaces even inside a new netns |
| 12 | **exec** | a file written to `/tmp` inside does not appear in the host `/tmp` | `/tmp` is the host's, not the sandbox tmpfs — a staging path between runs |
| 13 | **exec** | `exit 7` propagates as 7; a workspace file is readable in and out | the wrapper mangles exit codes or cwd |
| 14 | **exec** | through `__egress-exec` with a routed relay: the socket is visible inside, an allowlisted host returns real bytes, a non-allowlisted host comes back `403 EGRESS_DENIED`, and without the relay the same host has no route at all | egress is either not enforced or not usable on Linux |
| 15 | **exec** | the named process-isolation layer: a host that refuses a fresh `/proc` for a new pid namespace reports a **skip**, never a pass | the suite would otherwise report process isolation it never had |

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

## Why the confinement tests write to `/var/tmp`, not `/etc`

A write-refusal assertion only means something if the same write succeeds when
nothing is in the way. `touch /etc/...` fails for an unprivileged run with or
without bwrap, so it used to pass even on a machine where the sandbox could be
removed entirely — and if the suite ever ran as root, that line would have
written to the host for real.

The suites now pick a location the user can write unconfined (`/var/tmp`, then
`dirname($HOME)` on Linux; `/private/var/tmp`, `/var/tmp`, `/Users/Shared` on
macOS), prove it with a control write from the test process, delete it, and then
assert that the same write inside the sandbox leaves no bytes. Verified on the
Linux box:

```
$ echo x > /var/tmp/probe            # unconfined: succeeds
$ bwrap --ro-bind / / … /bin/sh -c 'echo x > /var/tmp/probe'
/bin/sh: 1: cannot create /var/tmp/probe: Read-only file system
```

Two smaller versions of the same mistake were removed at the same time: an empty
`ls $HOME` listing now requires `ls` to have exited 0 (otherwise a sandbox that
refuses to start also "proves" the home directory is empty), and the seatbelt
credential read carries a positive control — the same file is read unbounded by
the test process first, so "unreadable" cannot be explained by a wrong path.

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
- The **LightCode package itself** is re-bound too, for the same reason: `--tmpfs
  $HOME` (hideHome) and `--tmpfs /tmp` both mask paths where the runtime is
  commonly installed, and a masked runtime cannot start `__egress-exec`. The argv
  binds the package root (nearest ancestor with a `package.json`, so `node_modules`
  comes back) and refuses to bind when that root *is* the home directory.

Run it with:

```bash
scripts/linux-egress-e2e.sh
```

It needs Linux with `unshare -Urn` (loopback inside the namespace is brought up by
a user namespace, so no host network capability is required) and **does not need
bwrap** — which matters, because this leg was written on a host where bwrap could
not be installed at all. `tests/unit/linux-namespace-egress.ts` has two argv/plan
assertions that run everywhere and the execution layer that skips elsewhere.

## Building bwrap where apt cannot help

Both blockers on this machine were package-manager problems, not code problems:
`archive.ubuntu.com` and `security.ubuntu.com` returned 503, and bwrap's
`meson.build` hard-requires `libcap` headers the image did not have. From source it
took about a minute:

```bash
curl -LO https://mirrors.edge.kernel.org/pub/linux/libs/security/linux-privs/libcap2/libcap-2.69.tar.gz
tar xzf libcap-2.69.tar.gz
make -C libcap-2.69/libcap && make -C libcap-2.69/libcap install prefix=/tmp/caproot lib=lib
# libcap's own install writes absolute paths into its .pc; point it at the prefix
printf 'prefix=/tmp/caproot\nlibdir=${prefix}/lib\nincludedir=${prefix}/include\n\nName: libcap\nDescription: libcap\nVersion: 2.69\nLibs: -L${libdir} -lcap\nCflags: -I${includedir}\n' \
  > /tmp/caproot/lib/pkgconfig/libcap.pc
git clone --depth 1 https://github.com/containers/bubblewrap && cd bubblewrap
PKG_CONFIG_PATH=/tmp/caproot/lib/pkgconfig meson setup build -Dman=disabled && ninja -C build
sudo cp build/bwrap /usr/bin/bwrap   # the builder hardcodes this path
```

## When the host itself cannot isolate

Two limits are worth naming, because each one makes assertions fail for a reason
that has nothing to do with this code:

- **No mount namespace at all** (`bwrap: Can't mount proc on /proc: Operation not
  permitted` on *every* layer, `CapEff: 0`): the script exits 2 and tells you to
  use a VM or a privileged container.
- **No fresh `/proc` for a new pid namespace** (often a nested sandbox such as Kata,
  or a kernel with `unprivileged_userns_clone` restrictions): everything else still
  runs, and the process-isolation layer is reported as a **skip with that reason**.
  Never a pass.

Also note `--tmpfs /tmp` and `--tmpfs $HOME` mask the checkout: run the egress
layer from a working copy outside both, or the in-sandbox runtime entry is
unreachable and the failure looks like `Cannot find module`.

## Recorded runs

| Date | Where | Command | Result |
|---|---|---|---|
| 2027-01-01 | Ubuntu 22.04 / kernel 6.6.95, container, **no bwrap** (apt 503, and bwrap's meson hard-depends on libcap headers this image lacks) | `scripts/linux-egress-e2e.sh` | 4 passed, 0 failed, 0 skipped — allowed host fetched real bytes, non-allowlisted → `403 EGRESS_DENIED`, forged token → `407 EGRESS_PROXY_UNAUTHORIZED`, no relay → unreachable |
| 2027-01-01 | same box | `tests/run.ts` (full suite) | 639 passed, 0 failed, 3 skipped |
| 2027-01-01 | macOS arm64 (Darwin 27.3.0) | `tests/run.ts` (full suite) | 642 passed, 0 failed, 2 skipped |
| 2027-01-02 | same box, bwrap **0.13.2 built from source**, checkout at `/home/user/lc4` (outside `/tmp` and `$HOME`) | `scripts/linux-sandbox-e2e.sh` | **10 passed, 0 failed, 1 skipped** — write confinement, home masking, credential denial, `ip link` netns check, `/tmp` isolation, exit codes, and routed egress under bwrap (socket visible, allowlisted bytes, `403 EGRESS_DENIED`, no-route control). Skipped: process isolation, because this host refuses a fresh `/proc` for a new pid namespace |

The skipped layer on the last run is a property of the host, not of the sandbox: it
is a Kata-style container with `CapEff: 0`. The two skips on macOS are the bwrap
halves; the third on Linux is the Seatbelt egress leg. Nothing else is
platform-gated.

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
