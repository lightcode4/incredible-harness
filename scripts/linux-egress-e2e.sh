#!/usr/bin/env bash
# The Linux egress leg: prove that a sandboxed process can fetch an allowlisted
# host and only that host, with the policy living outside the sandbox.
#
#   scripts/linux-egress-e2e.sh
#
# Why a separate script: `tests/unit/linux-namespace-egress.ts` is registered as a
# skip off Linux, because the execution half needs a real kernel that can create a
# network namespace. This runs it where that is true, and refuses to pretend it
# passed anywhere else.
#
# Why it needs no bwrap: the enforcement point is a unix socket, not a route. A
# namespace has no path to the host, so the proxy is reached through the shared
# filesystem instead — which means this leg runs even on a box where bubblewrap is
# missing or cannot be installed (that is exactly the box this was written on).
#
# Exit codes: 0 = every assertion passed. 1 = an assertion failed. 2 = prerequisites missing.
set -euo pipefail

cd "$(dirname "$0")/.."

fail() { echo "linux-egress-e2e: $*" >&2; exit 2; }

[[ "$(uname -s)" == "Linux" ]] || fail "this script must run on Linux (it is $(uname -s) here)."
command -v node >/dev/null || fail "node is not on PATH."
command -v unshare >/dev/null || fail "unshare is not on PATH (install util-linux)."
command -v ip >/dev/null || fail "ip is not on PATH (install iproute2)."

# The relay needs CAP_NET_ADMIN *inside* its own namespace to bring loopback up.
# A user namespace grants exactly that, without touching the host's network.
if ! unshare -Urn true 2>/dev/null; then
  fail "unshare -Urn is not permitted here; unprivileged user namespaces are disabled (check /proc/sys/user/max_user_namespaces)."
fi

echo "kernel: $(uname -r)"
echo "node: $(node --version)"
echo "bwrap: $(command -v bwrap || echo 'absent (not needed for this leg)')"
echo

exec node --experimental-strip-types tests/run.ts "linux namespace egress"
