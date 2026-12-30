#!/usr/bin/env bash
# Verify LightCode4's experimental Linux namespace egress launcher.
#
# The direct-launcher checks run on any platform with a usable runtime. The
# Bubblewrap checks require Linux plus an unprivileged user namespace and bwrap.
# This script does not prove enforcement against every bypass: raw sockets,
# tools that ignore HTTP(S)_PROXY, and non-HTTP protocols remain outside the
# proxy boundary unless Bubblewrap/network namespaces and firewall rules are
# also enforced.
set -eo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKSPACE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lc4-linux-egress.XXXXXX")"
PROXY_PORT=""
TARGET_PORT=""
POLICY_ALLOW_B64=""
POLICY_DENY_B64=""
FAILURES=0

cleanup() {
  if [[ "$FAILURES" -eq 0 ]]; then
    rm -rf "$WORKSPACE_DIR"
  else
    echo "Preserved verification workspace: $WORKSPACE_DIR"
  fi
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

pass() {
  echo "PASS: $*"
}

skip() {
  echo "SKIP: $*"
}

encode_policy() {
  local file="$1"
  python3 -c 'import base64,json,sys; data=json.load(open(sys.argv[1],"r")); print(base64.urlsafe_b64encode(json.dumps(data,separators=(",",":")).encode()).decode().rstrip("="))' "$file"
}

reserve_port() {
  python3 - <<'PY'
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
}

if [[ -n "${HARNESS_BIN:-}" ]]; then
  RUNTIME=("$HARNESS_BIN")
  ENTRY=()
elif [[ -x "$REPO_DIR/dist/harness" ]]; then
  RUNTIME=("$REPO_DIR/dist/harness")
  ENTRY=()
elif command -v bun >/dev/null 2>&1; then
  RUNTIME=("$(command -v bun)")
  ENTRY=("$REPO_DIR/src/cli.ts")
else
  echo "FAIL: set HARNESS_BIN to a built harness binary, or install Bun to run src/cli.ts." >&2
  exit 2
fi

if [[ -n "${HARNESS_ENTRY:-}" ]]; then
  ENTRY=("$HARNESS_ENTRY")
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "FAIL: python3 is required for policy encoding." >&2
  exit 2
fi
if ! CURL_BIN="$(command -v curl 2>/dev/null)"; then
  echo "FAIL: curl is required for deterministic proxy authentication and status-code checks." >&2
  exit 2
fi

PROXY_PORT="$(reserve_port)"
TARGET_PORT="$(reserve_port)"
printf 'ok\n' > "$WORKSPACE_DIR/index.html"

cat > "$WORKSPACE_DIR/allow-policy.json" <<'JSON'
{
  "mode": "allowlist",
  "allowedDomains": [],
  "allowLocal": true,
  "allowNonHttpSchemes": false
}
JSON
cat > "$WORKSPACE_DIR/deny-policy.json" <<'JSON'
{
  "mode": "allowlist",
  "allowedDomains": ["allowed.example.invalid"],
  "allowLocal": false,
  "allowNonHttpSchemes": false
}
JSON
POLICY_ALLOW_B64="$(encode_policy "$WORKSPACE_DIR/allow-policy.json")"
POLICY_DENY_B64="$(encode_policy "$WORKSPACE_DIR/deny-policy.json")"

read -r -d '' ALLOW_COMMAND <<'EOF' || true
cd __WORKSPACE__ && python3 -m http.server __PORT__ --bind 127.0.0.1 >/dev/null 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT
sleep 0.4
status=$(__CURL__ -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:__PORT__/index.html" 2>&1 || true)
if [ "$status" = "200" ]; then
  echo ALLOWED_LOCAL_HTTP_VIA_NAMESPACE_PROXY
else
  echo "UNEXPECTED_ALLOW_STATUS=$status"
  exit 1
fi
EOF
ALLOW_COMMAND="${ALLOW_COMMAND//__PORT__/$TARGET_PORT}"
ALLOW_COMMAND="${ALLOW_COMMAND//__CURL__/$CURL_BIN}"
ALLOW_COMMAND="${ALLOW_COMMAND//__WORKSPACE__/$WORKSPACE_DIR}"

read -r -d '' DENY_COMMAND <<'EOF' || true
status=$(__CURL__ -sS --max-time 5 -o /tmp/deny-response.txt -w '%{http_code}' "http://127.0.0.1:__PORT__/index.html" 2>&1 || true)
echo "HTTP_$status"
if [ "$status" = "403" ]; then
  exit 1
fi
sed -n '1,40p' /tmp/deny-response.txt 2>/dev/null || true
exit 1
EOF
DENY_COMMAND="${DENY_COMMAND//__PORT__/$TARGET_PORT}"
DENY_COMMAND="${DENY_COMMAND//__CURL__/$CURL_BIN}"

execute_launcher() {
  local mode="$1"
  local policy_b64="$2"
  local command="$3"
  local output_file="$4"
  local -a args=()

  if [[ "$mode" == "bwrap" ]]; then
    if [[ -z "${BWRAP_BIN:-}" ]]; then
      return 2
    fi
    args+=(
      "$BWRAP_BIN"
      --die-with-parent
      --unshare-net
      --ro-bind / /
      --dev /dev
      --proc /proc
      --tmpfs /tmp
      --bind "$WORKSPACE_DIR" "$WORKSPACE_DIR"
      --setenv LC4_EGRESS_PORT "$PROXY_PORT"
      --setenv LC4_EGRESS_TOKEN "verification-token"
      --setenv LC4_EGRESS_POLICY_B64 "$policy_b64"
      --chdir "$WORKSPACE_DIR"
    )
  fi

  args+=(
    "${RUNTIME[@]}"
    "${ENTRY[@]}"
    __egress-exec
    --
    /bin/sh
    -c "$command"
  )

  set +e
  LC4_EGRESS_PORT="$PROXY_PORT" \
  LC4_EGRESS_TOKEN="verification-token" \
  LC4_EGRESS_POLICY_B64="$policy_b64" \
  "${args[@]}" >"$output_file" 2>&1
  local code=$?
  set -e
  return "$code"
}

run_policy_case() {
  local mode="$1"
  local name="$2"
  local policy_b64="$3"
  local command="$4"
  local expected="$5"
  local output_file="$WORKSPACE_DIR/${mode}-${name}.log"
  local code=0

  execute_launcher "$mode" "$policy_b64" "$command" "$output_file" || code=$?

  if [[ "$expected" == "allow" ]]; then
    if [[ "$code" -eq 0 ]] && grep -q "ALLOWED_LOCAL_HTTP_VIA_NAMESPACE_PROXY" "$output_file"; then
      pass "$mode $name"
    else
      fail "$mode $name (exit=$code); see $output_file"
      sed -n '1,80p' "$output_file" >&2 || true
    fi
  else
    if [[ "$code" -ne 0 ]] && grep -Eqi "403|not in the active allowlist|EGRESS_DENIED|ProxyError|HTTP Error 403" "$output_file"; then
      pass "$mode $name"
    else
      fail "$mode $name (exit=$code); expected a policy denial; see $output_file"
      sed -n '1,80p' "$output_file" >&2 || true
    fi
  fi
}

echo "Workspace: $WORKSPACE_DIR"
echo "Runtime: ${RUNTIME[*]} ${ENTRY[*]:-}"

run_policy_case direct allow "$POLICY_ALLOW_B64" "$ALLOW_COMMAND" allow
run_policy_case direct deny "$POLICY_DENY_B64" "$DENY_COMMAND" deny

if [[ "$(uname -s)" != "Linux" ]]; then
  skip "Bubblewrap namespace test requires Linux; direct launcher checks passed on $(uname -s)."
elif ! command -v bwrap >/dev/null 2>&1; then
  if [[ "${REQUIRE_BWRAP:-0}" == "1" ]]; then
    fail "bwrap is required for REQUIRE_BWRAP=1 but was not found."
  else
    skip "Bubblewrap is not installed. Install bwrap and enable unprivileged user namespaces to run the full namespace test."
  fi
else
  BWRAP_BIN="$(command -v bwrap)"
  run_policy_case bwrap allow "$POLICY_ALLOW_B64" "$ALLOW_COMMAND" allow
  run_policy_case bwrap deny "$POLICY_DENY_B64" "$DENY_COMMAND" deny
fi

if [[ "$FAILURES" -ne 0 ]]; then
  echo "Linux namespace egress verification failed with $FAILURES failure(s)." >&2
  exit 1
fi

echo "Linux namespace egress verification completed."
