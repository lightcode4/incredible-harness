# Scoped autonomy profiles

LightCode⁴ does **not** provide a silent global “approve everything” switch. An autonomy profile is an explicit, time-bounded execution contract: it can pre-approve a narrow set of tools, commands, filesystem roots, network destinations, budgets, and package-manager operations, while still requiring fresh approval for sensitive commands and out-of-scope actions.

For an operator who wants LU-like autonomous execution, the supported path is a **scoped profile with budgets and an audit trail**. A short-lived `break-glass` profile is available for incident response; it requires a reason, an approver, and an expiry of at most 24 hours.

## Run a profile

```bash
harness chat \
  --workspace /srv/lightcode-task \
  --autonomy-profile ./autonomy.json
```

The same file can be selected persistently with `autonomyProfile` in `harness.config.json`:

```json
{
  "autonomyProfile": "./.harness/autonomy.json"
}
```

The CLI flag overrides the configuration value. Profiles are validated at startup and are not reloaded mid-run in this first implementation.

## Example: bounded coding agent

```json
{
  "version": 1,
  "id": "coding-agent-2026-01-01",
  "mode": "scoped",
  "reason": "Run the approved repository test-and-fix task",
  "approver": "operator@example.com",
  "expiresAt": "2026-01-02T00:00:00.000Z",
  "workspaceRoot": "/srv/lightcode-task",
  "pathRoots": ["/srv/lightcode-task"],
  "outOfScopePaths": "ask",
  "allowedTools": [
    "read_file",
    "write_file",
    "edit_file",
    "list_directory",
    "search_files",
    "shell",
    "run_tests"
  ],
  "allowedCommands": [
    "npm test*",
    "npm run test*",
    "npm run build*",
    "git status*",
    "git diff*",
    "git log*"
  ],
  "deniedCommands": [
    "git push*",
    "npm publish*"
  ],
  "network": {
    "mode": "allowlist",
    "allowedDomains": ["registry.npmjs.org", "github.com"],
    "allowedEndpoints": ["github.com:443"],
    "allowedPorts": [443]
  },
  "autoApprove": {
    "readOnly": true,
    "mutations": true,
    "shell": true,
    "code": true,
    "packageManagers": true,
    "background": false,
    "mcp": false
  },
  "sensitive": {
    "requireApprovalCommands": [
      "rm\\s+-rf?\\s+.*(?:\\/|\\$HOME)",
      "curl[^|]*\\|\\s*(?:sudo\\s+)?(?:ba)?sh"
    ]
  },
  "budget": {
    "maxToolCalls": 250,
    "maxDurationMs": 3600000,
    "maxTokens": 500000,
    "maxSpendUsd": 20
  },
  "approval": {
    "ttlMs": 600000,
    "maxUses": 1
  }
}
```

`pathRoots` are normalized and include the workspace automatically. Relative paths in tool arguments resolve against the workspace. `outOfScopePaths: "ask"` creates an approval request; `"deny"` fails closed.

## Decision order

The permission engine applies checks in this order:

1. Explicit CLI/configuration permission rules.
2. Autonomy expiry and runtime budgets.
3. Explicit denied tools, commands, URLs, and filesystem roots.
4. Tool/command allowlists.
5. Sensitive-command patterns.
6. Filesystem scope.
7. Network policy extracted from tool arguments.
8. Category auto-approvals (`readOnly`, `mutations`, `shell`, `code`, background, MCP, package managers).
9. Existing approval tokens, interactive prompts, session approvals, and default deny/ask behavior.

An explicit `deny` cannot be bypassed by an allow rule, a session approval, or a stale approval token. An autonomy `ask` can still be consumed by a valid argument-, workspace-, session-, grant-, and expiry-bound approval token.

## Important boundaries

Autonomy does **not** replace the separate enforcement layers:

- Filesystem grants and symlink-aware path resolution still apply.
- Egress grants, proxy environment variables, package-manager aliases, and Linux Bubblewrap namespace isolation still apply.
- MCP server egress configuration is enforced for harness-to-MCP HTTP traffic and stdio proxying.
- Command approval fingerprints exclude transport metadata and bind to the exact tool arguments, workspace, session, grants, and sensitive capabilities.
- OS sandboxes, network namespaces, credential isolation, and package-manager registry authentication remain necessary for high-risk runs.
- Token and cost budgets are updated from provider responses and are checked before the next tool call. A model response that makes no tool call can still finish naturally; the run-level token/spend caps also stop the agent loop.
- `expiresAt` defaults to 24 hours when omitted. A profile is rejected if it is already expired.
- `break-glass` requires `reason` and `approver`, has a maximum 24-hour lifetime, and only permits explicitly listed sensitive command patterns when those patterns are supplied.

This is bounded operator authorization, not a prompt-injection-resistant authorization system. A compromised model or tool output should still be contained by filesystem, network, process, package-manager, MCP, audit, and OS sandbox controls.
