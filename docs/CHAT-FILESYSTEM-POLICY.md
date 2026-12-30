# Per-Chat Filesystem Policy

LightCode⁴ isolates agent file access by chat/session instead of treating every workspace path as writable or readable. The policy combines lexical path containment, symlink-aware canonicalization, secret-path classification, expiring connected-folder grants, and a best-effort shell secret scanner.

This is an application-layer guard. It does not replace the hardened container, OS user, egress firewall, command approval, or audit controls.

## Access model

Every file-tool call receives:

- `workspaceDir`: the chat workspace root.
- `allowedDirs`: workspace roots plus active grants matching the operation mode.
- `accessMode`: `read` for read-only tools and `write` for mutation tools.
- `sensitiveFiles`: whether this chat has an explicit `files` grant for secret-bearing files.
- `sensitiveShell`: whether this chat has an explicit `shell` grant for secret-access commands.
- `sessionId`: the chat/session used to select grants.

The harness builds these values immediately before executing a tool. A read-only grant does not authorize writes, and a write grant does not automatically authorize reading `.env`, key material, cloud credentials, or shell startup files.

## Path classification

### Hard-denied

These paths are denied even if a connected-folder or sensitive-access grant exists:

- SSH, AWS, GCP, Azure, Kubernetes, Docker, and similar credential/config directories.
- Browser profiles, macOS keychains, and related session stores.
- `.git-credentials`, `.netrc`, and equivalent machine credential files.
- Shell startup files such as `.bashrc`, `.bash_profile`, `.zshrc`, and Fish configuration.

Hard-denied checks run on both the lexical target and the resolved real path, so a symlink pointing into `~/.ssh` is still blocked.

### Restricted

Restricted paths include:

- `.env*` files.
- `.npmrc`, `.pypirc`, `.gitconfig`, and similar package or Git credential configurations.
- Private keys, certificates, keystores, VPN profiles, and common secret extensions.

Ordinary file access is denied unless the chat has an active `files` sensitive grant. The grant is separate from ordinary folder access because opening a project folder does not imply permission to read its secrets.

### Ordinary paths

An ordinary path is allowed only when its canonical location is inside:

1. The current chat workspace; or
2. An active connected folder/root grant for the requested mode.

Path traversal, absolute-path escapes, and symlink escapes are rejected. Grant roots are canonicalized as well, which is important on systems where `/tmp` is a symlink to `/private/tmp`.

## Session grants

Grants are persisted as JSON under:

```text
<workspace>/.harness/chat-filesystem-grants.json
```

The file is written atomically with `0600` permissions. Each grant contains:

```ts
{
  id: "fsr_...",
  sessionId: "chat_...",
  roots: ["/absolute/connected/folder"],
  mode: "read" | "write" | "read-write",
  sensitiveAccess: ["files", "shell"],
  reason: "User-approved export folder",
  approvedBy: "human",
  createdAt: 1767000000000,
  expiresAt: 1767086400000,
  revokedAt?: 1767000001000
}
```

Default lifetime is 24 hours. The valid range is one second to 30 days. Revocation is immediate for subsequent tool calls because the harness reads active grants at execution time. Expired and revoked grants are excluded from root and sensitive-capability lookups.

Grants are scoped by `sessionId`; a grant for chat A is not visible to chat B.

## Shell scanning

Before shell execution, the command is scanned for obvious literal access to:

- SSH keys and credential directories.
- `.env`, `.npmrc`, `.pypirc`, `.netrc`, and Git credential files.
- Shell startup files.
- Private-key, certificate, and keystore paths.

A match returns `FS_SHELL_SENSITIVE_DENIED` unless the session has an active `shell` sensitive grant. Even with that grant, the normal command-approval and scope/engagement controls still apply.

This scanner is deliberately best-effort. Variable expansion, command substitution, base64, aliases, history expansion, alternate path spellings, and other shell obfuscation can evade literal matching. The durable defense is OS/container isolation, egress enforcement, command argument approval, audit, and least-privilege execution.

## HTTP API

The local server mounts:

```text
GET  /api/filesystem-grants
POST /api/filesystem-grants/issue
POST /api/filesystem-grants/revoke
```

`GET /api/filesystem-grants?sessionId=...&active=true` returns active, non-revoked grants for a chat.

Issue request example:

```json
{
  "sessionId": "chat_123",
  "roots": ["/Users/operator/exports"],
  "mode": "read-write",
  "sensitiveAccess": ["files"],
  "reason": "Read generated exports and write the requested report",
  "approvedBy": "human",
  "expiresInMs": 86400000
}
```

Successful issue responses contain `201` and the serialized grant. Revocation accepts:

```json
{ "grantId": "fsr_..." }
```

The route is registered in the same local HTTP server as the other authenticated API routes. Its file store is cached per resolved path within the server process.

## Programmatic use

```ts
import {
  AgentHarness,
  ChatFilesystemPolicyStore,
} from "./src/agent/index.ts";

const policy = new ChatFilesystemPolicyStore(workspaceDir);
const harness = new AgentHarness({
  workspaceDir,
  sessionId: "chat_123",
  filesystemPolicy: policy,
  // other provider/tool options
});

policy.issue({
  sessionId: "chat_123",
  roots: ["/Users/operator/exports"],
  mode: "read-write",
  sensitiveAccess: ["files"],
  reason: "Export workflow",
  expiresInMs: 60 * 60 * 1000,
});
```

The harness merges active roots into each tool context, filters by read/write mode, and supplies `sensitiveFiles` and `sensitiveShell`.

The HTTP server and agent runtime share one in-process store per resolved grant file. The store also reloads when another process or writer changes the JSON file, so grants issued through the local API are visible to long-lived harness instances and external edits are not silently overwritten.

The dashboard includes a chat-level **Folder & secrets** manager. Approval cards also expose **Folder & secrets…**, prefilled with the target path, inferred read/write mode, and likely sensitive-file or shell-access flags. The modal issues, lists, and revokes session grants.

The code interpreter performs a conservative literal secret-path scan before launching Python, JavaScript, TypeScript, or bash. This is not a complete code-level data-flow analysis: obfuscation and indirect path construction remain limitations, and OS sandbox/egress isolation is still required.

## Approval-token grant binding

A command or file approval can additionally be bound to the filesystem grants required for the call. Issue requests may include:

```json
{
  "sessionId": "chat_123",
  "toolName": "write_file",
  "args": { "path": "exports/report.md", "content": "..." },
  "filesystemGrantIds": ["fsr_..."],
  "sensitiveAccess": ["files"]
}
```

At consumption, the harness supplies:

- grant IDs matching the tool's read/write mode;
- the session's currently active sensitive capabilities.

Every bound grant must still be active, non-revoked, unexpired, and session-scoped. Every required `files` or `shell` capability must still be present. If a grant is revoked or expires before token consumption, approval verification fails with `COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH` or `COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH`.

Approvals without grant bindings remain valid for backward compatibility, but filesystem tools still enforce their own path, mode, sensitive-file, and shell-scan rules.

## Current boundaries and future work

Implemented:

- Workspace traversal and symlink-escape checks.
- Connected-folder grants with mode and TTL.
- Session isolation and revocation.
- Hard-denied credentials/startup paths and grantable secret files.
- File-tool enforcement for read, write, edit, multi-edit, list, grep, and delete paths.
- Best-effort shell literal scanning.
- Persistent local HTTP API.
- Approval-token binding to active grant IDs and sensitive capabilities.
- Unit coverage for policy, tool behavior, shell/code secret scanning, grant lifecycle, shared-store reload, HTTP validation, and grant-bound approvals.
- Dashboard grant manager and approval-card entry point.

Not yet complete:

- Grant UI and approval-card controls.
- Grant-ID binding inside one-time command approval tokens.
- A global `~/.lightcode4` grant store for cross-workspace sessions.
- Shell parsing/expansion-resistant analysis.
- Policy propagation into every non-file tool that can read or write data, including code interpreters, media extraction, Git, MCP, sharing, and external toolchain execution.
- Cross-platform OS sandbox verification and egress enforcement.

## Verification

The filesystem, document/notebook/code-execution scan, shared-store, and approval-binding suites contain 20 tests total and pass:

```text
Filesystem policy and grants: 10 passed
Command approvals: 10 passed
Combined: 20 passed, 0 failed, 0 skipped
```

The modular suite previously reported 427 passed and three unrelated pre-existing failures. The dashboard's inline script parses successfully and `git diff --check` is clean. A full `npm run ui:audit` invocation hung without output in this environment and was stopped; browser-level UI verification remains open.

1. `docs/index.html` is stale relative to `site/index.html`.
2. The incomplete toolchain recipe test in `tests/unit/toolchain.ts`.
3. The unrelated multimodal-pipeline assertion in `tests/unit/multimodal-pipeline.ts`.
