# Chat egress policy

LightCode⁴ has an explicit URL egress policy and session-scoped network grants for agent tools that fetch remote URLs. The policy is fail-closed when an allowlist or deny rule is active.

## Modes

- `unrestricted`: default when no static policy or active grant exists.
- `allowlist`: only matching domains, endpoints, and explicitly permitted local addresses are allowed.
- `denylist`: all HTTP(S) destinations are allowed except explicitly denied domains/endpoints and private/local addresses that are not allowed.
- `deny-all`: every URL fetch is denied; explicit grants cannot override a configured global deny-all policy.

Domain matching accepts an exact host or a parent-domain suffix:

```ts
{
  mode: "allowlist",
  allowedDomains: ["example.com", ".internal.test"],
  allowedEndpoints: ["api.example.com:8443"],
  allowedPorts: [443, 8443],
  deniedDomains: ["blocked.example.com"],
  deniedEndpoints: ["10.0.0.20:22"],
  allowLocal: false,
  allowNonHttpSchemes: false
}
```

`example.com` matches `example.com` and `api.example.com`, but not `evil-example.com`. `allowedEndpoints` can require a specific host and TCP port. Loopback, RFC 1918, and link-local addresses are blocked unless `allowLocal` is true or an exact domain/endpoint grant matches them. `file:`, `data:`, and other non-HTTP schemes are blocked unless `allowNonHttpSchemes` is true.

## Per-chat grants

`EgressGrantStore` persists session grants to:

```text
<workspace>/.harness/chat-egress-grants.json
```

Each grant contains:

- session ID,
- `allow` or `deny` kind,
- domains and `host:port` endpoints,
- optional ports,
- local-address and non-HTTP-scheme flags,
- reason/approver metadata,
- creation, expiry, and revocation timestamps.

The store uses atomic writes with `0600` permissions, reloads when another process changes the file, and shares one in-process instance per resolved file. Active allow grants merge with the static `AgentHarnessOptions.egressPolicy`; deny grants take precedence.

HTTP API:

```text
GET  /api/egress-grants?sessionId=...&active=true
POST /api/egress-grants/issue
POST /api/egress-grants/revoke
```

The dashboard exposes this under **Cyber Security → Governance → Permissions → Network Egress Grants**.

## Approval binding

Command approvals can be bound to one or more active egress grants via `egressGrantIds`. At approval consumption, the harness extracts HTTP(S) URLs from tool arguments and supplies matching active allow-grant IDs. An approval is rejected if a required grant is missing, expired, revoked, session-scoped to another chat, or does not match the call.

Denial grants are enforcement rules rather than approval requirements, so they are not included as required approval IDs.

### One-click provisioning

Approval cards detect HTTP(S) URLs in the exact tool arguments and offer a checked **Allow detected network destinations** option. When approved, the server creates 10-minute, session-scoped grants for each distinct URL host/port, reuses matching active grants, and resolves the interactive approval. The harness rereads the merged policy immediately before tool execution, so a grant created during the approval wait is effective without restarting the turn.

The bound approval HTTP API also accepts `autoEgressGrants: true` or `{ enabled: true, expiresInMs, reason, approvedBy }` during `/api/command-approvals/issue`. New grants are rolled back if approval persistence fails. Auto-provisioned reasons store only the destination host, not the full URL or query string, because URLs may contain tokens or signed parameters.

This creates destination grants, not broad network access. Obfuscated or dynamically constructed URLs still require exact-argument approval and the process proxy/sandbox boundary.

## Shell and spawned process egress

When `HARNESS_COMMAND_EGRESS_ENFORCEMENT=1` and the active shell policy is restrictive (`allowlist`, `denylist`, or `deny-all`), the shell tool starts a loopback HTTP/CONNECT proxy and sets `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and lowercase equivalents for proxy-aware commands. `NO_PROXY` is cleared so local destinations are also evaluated through the same policy.

On macOS, when `HARNESS_SANDBOX_COMMANDS=1` is also enabled, Seatbelt denies all network traffic except the loopback proxy port. The proxy itself applies the session egress policy and requires a generated proxy credential. This gives proxy-aware shell tools a policy-enforced path without putting a broad network allowlist in the sandbox profile.

On Linux with Bubblewrap, the command remains in an isolated network namespace and cannot reach a host-side proxy. By default, the shell therefore fails closed for permitted network destinations by keeping network isolation active and reports that a namespace-local proxy/firewall is required for allowlisted process egress.

Set `HARNESS_LINUX_NAMESPACE_EGRESS=1` to use the experimental in-namespace launcher. Bubblewrap still denies direct network access; LightCode starts a loopback policy proxy inside the sandboxed runtime via its hidden `__egress-exec` entrypoint, injects the generated proxy credentials, and then executes the requested command. The policy and port/token are passed through Bubblewrap environment variables. This path is unit-tested for argv generation, environment propagation, and proxy execution, but it still needs end-to-end verification on a supported Linux kernel/Bubblewrap release, including loopback bring-up, runtime entrypoint visibility, process signals, and long-lived background jobs. Without the OS sandbox, proxy injection is advisory only: tools that ignore proxy variables or connect directly are not blocked.

The `code_interpreter` and `run_background` subprocess tools use the same planner. Code execution retains its stricter scratch-only file-write profile and adds the macOS loopback proxy exception; on Linux with the optional namespace launcher it uses the in-namespace entrypoint. Background jobs receive the proxy environment and their temporary proxy is closed when the managed process exits or errors. The result metadata reports `processEgress` as `kernel-proxy`, `namespace-proxy`, `advisory-proxy`, `blocked`, or `disabled`, plus an `egressWarning` when the enforcement boundary is incomplete.

## Enforcement points

- `fetch_url`
- remote PDF sources in `read_pdf`
- shell commands, code-interpreter subprocesses, and background commands when command egress enforcement is explicitly enabled
- `AgentHarness` tool contexts after session policy merging
- shared tool-registry error conversion with codes such as `EGRESS_DENIED`, `EGRESS_INVALID_URL`, and `EGRESS_SCHEME_DENIED`
- command approval verification for URL-bearing tool calls

The policy is also available programmatically through `AgentHarnessOptions.egressPolicy`, `EgressGrantStore`, and `src/agent/egress-policy.ts`.

## Boundaries

The built-in URL tools and macOS proxy-aware shell path now have explicit policy enforcement, but this is not a universal network firewall. Proxy variables are ignored by some tools, raw sockets and non-HTTP protocols may bypass the proxy, and shell code can attempt direct connections unless the OS sandbox denies them. Git, media upload/download, notebook subprocesses, and container workloads still need tool-specific proxy configuration, network-namespace firewalling, or dedicated egress containers.

Shell/code/background planning adds best-effort aliases when a command is recognized as npm/Yarn/pnpm (`npm_config_proxy`, `npm_config_https_proxy`, and an empty `npm_config_noproxy`), Pip (`PIP_PROXY`; also recognizes `python -m pip` and `py -m pip`), or Cargo (`CARGO_HTTP_PROXY`). Absolute executable paths, `npx`, and `corepack` wrappers are recognized. Go and Git continue to use the standard proxy variables. The generated `NO_PROXY`/`no_proxy` values are cleared so loopback or private destinations are also sent through the local policy proxy when the proxy policy permits them.

These aliases do not rewrite package registry URLs or registry credentials: a private registry remains configured as before, and registry authentication such as `_authToken`, Netrc, keyring, or credential helpers is still handled by the package manager. Explicit command-line proxy flags, `--no-proxy-env`, persistent package-manager proxy configuration, or a package manager's own network stack can override or ignore these environment variables; for example, Pip documents `--proxy` and `--no-proxy-env`, while Cargo's effective proxy can also come from `http.proxy` or Git configuration. Verify such invocations on the target image or use the OS network namespace/firewall boundary for a hard fail-closed result. Background jobs that outlive the tool call keep their namespace proxy alive until process exit; this does not make a long-lived process policy-aware after the original approval TTL expires. The default Linux Bubblewrap policy remains deny-all unless `HARNESS_LINUX_NAMESPACE_EGRESS=1` is explicitly enabled and the in-namespace launcher is verified on the target host.

Run `npm run verify:linux-egress` (or `scripts/verify-linux-namespace-egress.sh`) on a Linux host to validate the hidden `__egress-exec` launcher, proxy credentials, loopback allow policy, and proxy denial. When `bwrap` and unprivileged user namespaces are available, the same cases run inside `--unshare-net`; otherwise the Bubblewrap portion is explicitly skipped. The script uses separate proxy and probe ports and requires `curl` and `python3`. A direct-launcher pass on macOS does not replace the Linux/Bubblewrap result.

## MCP servers

MCP servers are long-lived and may be globally configured, so chat-scoped grants are not retroactively mutated into a running MCP process. Saving, deleting, disabling, or replacing an MCP server closes its pooled connection; the next tool discovery or chat request starts a replacement with the saved configuration. An in-flight tool call can still finish on the previous connection. Configure egress per MCP server or through the process environment:

```json
{
  "name": "example-mcp",
  "command": "node",
  "args": ["./server.mjs"],
  "egress": {
    "mode": "proxy",
    "proxyUrl": "http://lc:token@127.0.0.1:8765",
    "policy": {
      "mode": "allowlist",
      "allowedDomains": ["api.example.com"]
    }
  }
}
```

For a stdio MCP server, `policy` without `proxyUrl` starts a local loopback proxy for that server's lifetime and injects the standard `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` variables. Explicit `config.env` proxy values are overridden by the generated enforcement proxy. A supplied `proxyUrl` is used as-is; the upstream proxy is responsible for policy enforcement in that case.

Remote HTTP/SSE MCP requests are checked against `egress.policy` before the harness opens a socket. The policy controls harness-to-MCP traffic; it does not inspect network connections made by a remote MCP server after the harness has connected. The environment fallbacks are `HARNESS_MCP_EGRESS_PROXY_URL`, `HARNESS_MCP_EGRESS_POLICY` (JSON), and `HARNESS_MCP_EGRESS_POLICY_B64` (base64url JSON). Set `egress.mode` to `"none"` to disable environment fallback for a server. A running server does not hot-reload environment variables or its initial policy; use the MCP editor's save action to restart its pooled connection.

The **Skills & Connectors → Services & LSP → MCP Connectors** editor supports remote MCP URLs, proxy URLs, strict policy JSON, explicit egress disabling, and editing existing servers. The HTTP API validates transport fields, proxy URL schemes, policy modes, string/port arrays, booleans, and unknown fields before saving or testing a server.

Tests cover suffix matching, endpoint ports, local-address scoping, scheme denial, invalid URLs, deny-all, grant persistence/HTTP lifecycle, policy merging, argument URL extraction, egress-bound approval replay/revocation, automatic grant provisioning and reuse, HTTP/CONNECT proxy forwarding, proxy authentication, shell/code/background environment injection and cleanup, package-manager wrappers/custom registries/unsupported alias cleanup, macOS sandbox decisions, Linux fail-closed behavior, opt-in Linux namespace launcher argv/runtime tests, stdio/remote MCP egress configuration, MCP API configuration normalization/validation, and pooled MCP restart on egress, transport, enablement, and deletion changes.
