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

The CLI flag overrides the configuration value. Profiles are validated at startup and are not reloaded mid-run; dashboard activation applies to newly started chat turns.

## Dashboard editing

In the dashboard, open **Cyber Security → Governance → Permissions → Autonomy Profile**. The editor can load a workspace-local JSON file, validate it without saving, save it with `0600` permissions, or save and activate it. Activation writes the relative `autonomyProfile` path into `harness.config.json`.

The dashboard API is workspace-scoped:

- `GET /api/autonomy/profile?path=.harness/autonomy.json`
- `POST /api/autonomy/validate`
- `POST /api/autonomy/save`
- `POST /api/autonomy/activate`

Profile paths must remain inside the selected workspace and end in `.json`; path traversal is rejected. The JSON editor is intentionally raw in this release, so review regexes, roots, network policies, and budgets before activation.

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

The permission engine first evaluates autonomy expiry, budgets, and its own deny/ask/allow decision. An autonomy `deny` or `ask` cannot be bypassed by a broad allow rule, session approval, or approval token that is invalid for the current request.

If autonomy allows the action, the engine then evaluates explicit CLI/configuration permission rules. An explicit `deny` or `ask` rule still wins; an explicit `allow` also allows the action. If no explicit rule matches and the run is not in a deny-by-default plan/read-only baseline, a valid autonomy allow authorizes the bounded action without falling through to the default ask behavior. Plan/read-only mode and an explicit `defaultAction: "deny"` remain fail-closed unless a matching explicit allow rule is configured.

When autonomy asks, the remaining approval path is:

1. Explicit permission rules.
2. Session approval.
3. Read-only auto-allow.
4. Bound approval-token verification and consumption.
5. Interactive prompt or the configured default action.

An autonomy `ask` can be consumed by a valid argument-, workspace-, session-, grant-, and expiry-bound approval token. A sensitive command remains blocked unless a short-lived `break-glass` profile explicitly authorizes its exact pattern and the normal approval requirements are satisfied.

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
