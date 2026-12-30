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

On Linux with Bubblewrap, the command remains in an isolated network namespace and cannot reach a host-side proxy. The shell therefore fails closed for permitted network destinations by keeping network isolation active and reports that a namespace-local proxy/firewall is required for allowlisted process egress. Without the OS sandbox, proxy injection is advisory only: tools that ignore proxy variables or connect directly are not blocked.

The `code_interpreter` and `run_background` subprocess tools use the same planner. Code execution retains its stricter scratch-only file-write profile and adds the loopback proxy exception when its macOS sandbox is enabled; background jobs receive the proxy environment and their temporary proxy is closed when the managed process exits or errors. The result metadata reports `processEgress` as `kernel-proxy`, `advisory-proxy`, `blocked`, or `disabled`, plus an `egressWarning` when the enforcement boundary is incomplete.

## Enforcement points

- `fetch_url`
- remote PDF sources in `read_pdf`
- shell commands, code-interpreter subprocesses, and background commands when command egress enforcement is explicitly enabled
- `AgentHarness` tool contexts after session policy merging
- shared tool-registry error conversion with codes such as `EGRESS_DENIED`, `EGRESS_INVALID_URL`, and `EGRESS_SCHEME_DENIED`
- command approval verification for URL-bearing tool calls

The policy is also available programmatically through `AgentHarnessOptions.egressPolicy`, `EgressGrantStore`, and `src/agent/egress-policy.ts`.

## Boundaries

The built-in URL tools and macOS proxy-aware shell path now have explicit policy enforcement, but this is not a universal network firewall. Proxy variables are ignored by some tools, raw sockets and non-HTTP protocols may bypass the proxy, and shell code can attempt direct connections unless the OS sandbox denies them. Git, package managers, MCP, media upload/download, notebook subprocesses, and container workloads still need tool-specific proxy configuration, network-namespace firewalling, or dedicated egress containers. Background jobs that outlive the tool call keep the proxy alive until process exit; this does not make a long-lived process policy-aware after the original approval TTL expires. Linux allowlisted shell/code/background egress also requires a namespace-local proxy or equivalent firewall.

Tests cover suffix matching, endpoint ports, local-address scoping, scheme denial, invalid URLs, deny-all, grant persistence/HTTP lifecycle, policy merging, argument URL extraction, egress-bound approval replay/revocation, automatic grant provisioning and reuse, HTTP/CONNECT proxy forwarding, proxy authentication, shell/code/background environment injection and cleanup, and macOS/Linux sandbox decisions.
