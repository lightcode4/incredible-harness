#!/usr/bin/env bash
# Run the Linux / Bubblewrap leg of the sandbox suite on a real Linux kernel.
#
#   scripts/linux-sandbox-e2e.sh
#
# Why a script: the argv half of `tests/unit/linux-sandbox.ts` runs anywhere, but
# the execution half needs bwrap AND a kernel that lets it unshare, which macOS
# does not have. Without this, a green macOS suite looks like a verified Linux
# sandbox when nothing was ever confined by Linux.
#
# Exit codes: 0 = every assertion passed. 1 = a sandbox assertion failed (read the
# [FAIL] line: it names the layer). 2 = prerequisites missing.
set -euo pipefail

cd "$(dirname "$0")/.."

fail() { echo "linux-sandbox-e2e: $*" >&2; exit 2; }

[[ "$(uname -s)" == "Linux" ]] || fail "this script must run on Linux (it is $(uname -s) here). Use a Linux host, VM or container."

if [[ $EUID -eq 0 ]]; then SUDO=""; elif command -v sudo >/dev/null; then SUDO="sudo"; else SUDO=""; fi

if ! command -v bwrap >/dev/null; then
  echo "bubblewrap not found; installing it."
  if command -v apt-get >/dev/null; then
    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq bubblewrap
  elif command -v dnf >/dev/null; then
    $SUDO dnf install -y bubblewrap
  elif command -v pacman >/dev/null; then
    $SUDO pacman -Sy --noconfirm bubblewrap
  else
    fail "no supported package manager. Install bubblewrap manually, then rerun."
  fi
fi

# Where apt cannot help (mirrors returning 503, or libcap headers missing), bwrap
# still builds from source in about a minute:
#
#   curl -LO https://mirrors.edge.kernel.org/pub/linux/libs/security/linux-privs/libcap2/libcap-2.69.tar.gz
#   tar xzf libcap-2.69.tar.gz && make -C libcap-2.69/libcap && make -C libcap-2.69/libcap install prefix=/tmp/caproot lib=lib
#   printf 'prefix=/tmp/caproot\nlibdir=${prefix}/lib\nincludedir=${prefix}/include\n\nName: libcap\nDescription: libcap\nVersion: 2.69\nLibs: -L${libdir} -lcap\nCflags: -I${includedir}\n' > /tmp/caproot/lib/pkgconfig/libcap.pc
#   git clone --depth 1 https://github.com/containers/bubblewrap && cd bubblewrap
#   PKG_CONFIG_PATH=/tmp/caproot/lib/pkgconfig meson setup build -Dman=disabled && ninja -C build
#   sudo cp build/bwrap /usr/bin/bwrap
#
# The builder hardcodes /usr/bin/bwrap, so a bwrap that lives elsewhere is not a
# working engine as far as LightCode⁴ is concerned — say so instead of silently
# reporting "sandbox unavailable" later.
[[ -x /usr/bin/bwrap ]] || fail "bwrap is installed but not at /usr/bin/bwrap; the argv builder expects that path."

if ! command -v node >/dev/null; then fail "node is not on PATH."; fi

if [[ "$(id -u)" -eq 0 ]]; then
  echo "note: running as root — the home-masking assertion will mask /root instead of a user home." >&2
fi

# bwrap needs unprivileged user namespaces. Report the knob that usually blocks it
# so a failure is diagnosable rather than mysterious.
if [[ -r /proc/sys/kernel/unprivileged_userns_clone ]]; then
  [[ "$(cat /proc/sys/kernel/unprivileged_userns_clone)" == "1" ]] \
    || echo "warning: /proc/sys/kernel/unprivileged_userns_clone is 0; bwrap will fail with 'Operation not permitted'." >&2
fi
if [[ -r /proc/sys/user/max_user_namespaces ]]; then
  [[ "$(cat /proc/sys/user/max_user_namespaces)" -gt 0 ]] \
    || echo "warning: /proc/sys/user/max_user_namespaces is 0; bwrap cannot create a namespace." >&2
fi

# bwrap must actually be able to run here. Two distinct host limits show up as
# assertions failing for unrelated-looking reasons, so name them up front:
#   - no mounts at all  -> every layer fails, nothing can be sandboxed
#   - no fresh /proc    -> only the pid-namespace layer is impossible (nested
#                          containers such as Kata run with CapEff 0); the rest
#                          still run and the pid layer is reported as a skip
if ! /usr/bin/bwrap --ro-bind / / --tmpfs /tmp /bin/true 2>/dev/null; then
  fail "bwrap cannot create a mount namespace here (nested container without mount privileges).
     Run this on a VM or a privileged container; the argv half still runs anywhere."
fi
if /usr/bin/bwrap --unshare-pid --proc /proc --ro-bind / / /bin/true 2>/dev/null; then
  echo "pid namespace: available"
else
  echo "pid namespace: unavailable here (no fresh /proc for a new pid namespace) — the process-isolation layer will be skipped, not faked." >&2
fi

echo "engine: $(bwrap --version 2>/dev/null || echo bwrap-unknown) at /usr/bin/bwrap"
echo "kernel: $(uname -r)"
echo

node --experimental-strip-types tests/run.ts "linux sandbox"
