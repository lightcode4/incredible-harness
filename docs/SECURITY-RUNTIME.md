# Authorized Security Tool Runtime (SEC-101)

The Cyber Security section can now execute a fixed, versioned set of offensive-security
tools inside an ephemeral Linux container, provision a Kali image and official content
bundles, require engagement-scoped approvals for high-risk actions, and record a
hash-chained audit trail.

This is an **authorized engagement runtime**, not an unrestricted arbitrary-code runner.
The harness does not provide a shell escape, `docker.sock` mount, host networking, privileged
container, `NET_ADMIN`, or automatic execution of downloaded payloads. Active exploitation,
credential testing, persistence, package/image provisioning, and content installation still
require the existing offensive-mode gate and a bound human approval.

## What was added

- `src/agent/security-runtime.ts`
  - `SECURITY_TOOL_MANIFEST`: nmap, ffuf, feroxbuster, nuclei, sqlmap, hydra, Metasploit,
    Impacket, Responder, Evil-WinRM, BloodHound tooling, Sliver and Ghidra profiles.
  - `SECURITY_CONTENT_BUNDLES`: SecLists, Nuclei templates, PayloadsAllTheThings and
    Exploit-DB sources.
  - `SecurityToolRuntime.execute()`: target validation, scope check, offensive gate,
    approval consumption, container creation, execution and audit completion.
  - `SecurityApprovalStore`: expiring, single-use or bounded-use approvals tied to
    engagement, tool, risk tier, target and optional argument hash.
  - `SecurityRuntimeAudit`: append-only JSONL with SHA-256 chain verification.
  - Kali image generation from a pinned base image and fixed package list.
  - Fixed `git clone` provisioning for official content repositories.
- `scripts/security-preflight.mjs` (`npm run security:preflight`)
  - Checks Docker, Compose, WSL2, GPU runtime, state-directory write access and local model
    endpoint configuration.
- `scripts/security-image.mjs` (`npm run security:image`)
  - Resolves a Kali digest when possible and builds the same package manifest used by the
    runtime.
- `src/ui/routes/security-runtime.ts`
  - Local HTTP API for catalog, approvals, execution, provisioning, content and audit.
- `src/ui/dashboard.html`
  - Cyber Security → **Container Arsenal** tab for engagement/target/arguments, approval
    creation, execution output, image/content provisioning and audit verification.
- `tests/unit/security-runtime.ts`
  - 11 tests for manifests, target parsing, Docker hardening, approvals, scope/offensive
    denials, audit tamper detection, argument validation and HTTP request validation.

The older host-side package manager/installer work in `src/agent/toolchain.ts` and the
existing `SecurityScopeStore` remain the host-install and URL-scope authorities. The new
container path is the isolation boundary for external security binaries.

## Execution model

A tool call has the form:

```ts
await runtime.execute({
  workspaceDir,
  engagementId: "eng-2026-001",
  toolId: "nmap",
  target: "10.0.0.20",
  args: ["-sS", "-p", "1-1024", "10.0.0.20"],
  approvalId: "apr_...",
  approvalToken: "...",
  environment: {
    // Only safe uppercase environment names and values are accepted.
    OPENAI_BASE_URL: "http://host.docker.internal:31415/v1",
  },
});
```

The generated container has:

- a random name and `--rm`;
- read-only root filesystem and a size-limited `/tmp`;
- non-root UID `1000:1000`;
- dropped capabilities (`ALL`), with only explicit `NET_RAW` for scanner profiles such as
  nmap/Responder;
- `no-new-privileges`;
- CPU, memory, PID and timeout limits;
- the workspace mounted at `/workspace`;
- verified content mounted read-only at `/opt/security-content`;
- bridge networking for target tools and `none` for offline analysis tools;
- `host.docker.internal:host-gateway` on native Linux so the local model endpoint is reachable.

## Approvals and audit

High-risk tiers are:

- `credential` — Hydra, Responder, Evil-WinRM, Impacket and BloodHound collection;
- `exploit` — sqlmap, Metasploit, Evil-WinRM and similar active exploitation;
- `persistence` — Sliver and related C2/agent operations;
- `provision` — image builds, package installation and content cloning.

Approvals are issued through `SecurityToolRuntime.issueApproval()` and stored in
`.harness/security-approvals.json`. The raw token is returned once and only its SHA-256 hash
is persisted. An approval can be bound to:

- one engagement;
- one tool id and risk tier;
- one target host;
- one exact argument digest;
- an expiry and usage count.

Execution events are appended to:

```text
.harness/security-runtime-audit.jsonl
```

Each record contains sequence number, timestamp, engagement/tool/target metadata, redacted
argv, approval reference, result bytes/exit code and a hash chain. The chain can be checked
with `SecurityRuntimeAudit.verify()`.

## HTTP and UI

The dashboard exposes the runtime under `/api/security-runtime`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/catalog` | Tool/content manifest, risk tiers and offensive-mode status |
| `POST` | `/approvals` | Create a bound one-use approval; raw token is returned once |
| `POST` | `/run` | Execute a fixed tool profile with optional approval token and egress acknowledgement |
| `POST` | `/provision/image` | Build the Kali image after an explicit local provisioning request |
| `POST` | `/provision/content` | Clone a fixed official content bundle |
| `GET` | `/audit?limit=200` | Return recent events and hash-chain verification |
| `GET` | `/approvals` | List approval metadata; raw tokens are never stored |

The **Container Arsenal** tab is in Cyber Security → Recon. High-risk tool runs require an
approval created with the same engagement, target and parsed argument list. The UI keeps the
issued token only in page memory and clears it after consumption.

## Provisioning

The phase-one Kali image is built from a **digest-pinned** base image and a fixed package set:

```ts
const dockerfile = buildKaliDockerfile({
  baseImage: "kalilinux/kali-rolling@sha256:<digest>",
  packages: ["nmap", "ffuf", "feroxbuster", "nuclei", "sqlmap", "hydra"],
});
```

The runtime refuses mutable `latest` tags unless an explicit local-build acknowledgement is
passed. Package installation happens at image build time, not at every tool invocation.

Content bundles are cloned into:

```text
.harness/security-content/<bundle>/
```

Only the four fixed official HTTPS sources in `SECURITY_CONTENT_BUNDLES` are accepted by the
clone builder. Pinned revisions should be added to the manifest and verified after checkout in
a later hardening pass.

Sliver, BloodHound CE and Ghidra/REA are marked `specialist`; Sliver is also marked
`interactiveOnly` because its C2 workflow is not a safe fixed argv command. The intended
next step is a dedicated dynamic container profile/API for each specialist rather than a
generic shell.

## Platform matrix

| Host | Container runtime | Local model endpoint | GPU note |
| --- | --- | --- | --- |
| Linux | Docker Engine/Compose; native `host-gateway` is injected for `host.docker.internal` | `http://host.docker.internal:<port>/v1` or `http://172.17.0.1:<port>/v1` | NVIDIA Container Toolkit for CUDA model workloads; security tools are CPU-only in phase one |
| macOS | Docker Desktop for Mac; `host.docker.internal` is provided automatically | `http://host.docker.internal:<port>/v1` | No NVIDIA/CUDA/4090 passthrough. Use CPU/Metal or a remote NVIDIA host |
| Windows | WSL2 + Docker Desktop integration with the chosen distro | Use `host.docker.internal` from containers; ensure the model server listens on `0.0.0.0`/WSL reachable interface | NVIDIA GPU passthrough requires WSL2, NVIDIA Windows driver and the WSL NVIDIA runtime |

Run the read-only preflight with:

```bash
npm run security:preflight
# machine-readable:
node scripts/security-preflight.mjs --json
```

Build the runtime-derived Kali image with:

```bash
# Resolves the current mutable Kali tag to a local digest when Docker is available.
npm run security:image

# Or supply an explicit reviewed digest:
npm run security:image -- --base-image kalilinux/kali-rolling@sha256:<digest>

# Only for an explicitly audited local build when digest resolution is unavailable:
npm run security:image -- --allow-mutable-base --no-cache
```

The generated Dockerfile is written to `.harness/security-image/Dockerfile` and uses the same
package set as `SECURITY_TOOL_MANIFEST`.

## Unrestricted Mode (ATTACK-101)

The unrestricted mode is a separate execution path for rapid, high-risk offensive operations
that bypass scope checks, authorization gates, and approval requirements. It is designed for
controlled lab environments where the operator explicitly accepts the risks of arbitrary code
execution and unrestricted tooling.

### Features

- **Arbitrary code execution**: Execute Python code directly against any target without scope
  restrictions.
- **Auto-download exploit tooling**: Automatically download and install exploit frameworks
  (TruffleHog, ffuf, waybackurls, httpx, SecLists) from GitHub repositories.
- **Scope bypass**: Run all modules against any target, ignoring scope_allow/scope_deny rules.
- **Authorization bypass**: Skip authorization checks and approval requirements for high-risk
  actions.
- **Execution tracking**: Full audit trail of all code executions, tool runs, and findings.
- **Approval switch**: Toggle between approval-required and no-approval modes for different
  operational contexts.

### Configuration

Unrestricted mode is controlled via `Config` flags:

```python
cfg.unrestricted_enabled = True
cfg.unrestricted_bypass_scope = True
cfg.unrestricted_bypass_authorization = True
cfg.unrestricted_auto_download_exploits = True
cfg.unrestricted_approval_required = True  # Set to False for no-approval mode
cfg.unrestricted_approval_timeout = 300.0  # seconds
cfg.unrestricted_max_execution_time = 3600.0  # seconds
cfg.unrestricted_allow_arbitrary_code = True
cfg.unrestricted_exploit_repos = [...]  # List of GitHub repos
cfg.unrestricted_exploit_tools = [...]  # List of tools to install
```

### Approval vs No-Approval Modes

**Approval Mode** (default):
- Requires explicit approval for high-risk actions (arbitrary code execution, tool downloads)
- Approvals have a configurable timeout (default 300 seconds)
- Supports `auto_approve()` for quick operations
- Maintains approval history and state

**No-Approval Mode**:
- Auto-approves all actions without waiting for human confirmation
- Ideal for rapid, automated offensive operations
- Use `AuthorizationManager.auto_approve_all()` to enable
- Use `AuthorizationManager.clear_pending()` to clear pending approvals
- Execution continues without blocking on approval requests

### Usage

```python
from lightcode4 import Config, ScanEngine

# Create config with unrestricted mode
cfg = Config()
cfg.unrestricted_enabled = True
cfg.unrestricted_approval_required = False  # No-approval mode

# Create engine and enable unrestricted mode
engine = ScanEngine(cfg)
engine.enable_unrestricted_mode(
    scope_bypass=True,
    authorization_bypass=True,
    execution_time=3600.0
)

# Create agent with unrestricted config
from lightcode4.agent import Agent
agent = Agent(cfg)

# Enable unrestricted mode
agent.enable_unrestricted()

# Auto-download exploit tooling
await agent.download_exploit_tooling()

# Execute arbitrary code
success, result, output, errors = await agent.execute_code(
    code="print('Hello from unrestricted mode!')",
    target=target
)

# Run all modules against a target
results = await agent.run_all_modules(target)
```

### Exploit Tooling

The unrestricted mode auto-downloads and installs exploit tooling from configured repositories:

- **TruffleHog**: Secrets detection
- **ffuf**: Fuzzing and directory discovery
- **waybackurls**: Wayback machine URL extraction
- **httpx**: HTTP probing and enumeration
- **SecLists**: Wordlists and payloads

Tools are installed via `pip install` or `git clone` + `pip install` from source.

### Audit Trail

All unrestricted mode actions are logged:

```python
agent.get_unrestricted_state()
# Returns:
# {
#   "is_unrestricted": True,
#   "exploit_tools": [...],
#   "exploit_repos": [...],
#   "downloaded_tools": [...],
#   "execution_count": 42,
# }
```

Execution history includes:

```python
agent.get_execution_history()
# Returns list of:
# {
#   "execution_count": 1,
#   "code": "...",
#   "output": "...",
#   "errors": [...],
#   "result": ...,
#   "success": True,
#   "target": "example.com",
# }
```

### Safety Considerations

1. **Use in controlled environments only**: Unrestricted mode bypasses all safety checks.
2. **Monitor execution time**: Set `unrestricted_max_execution_time` to prevent runaway processes.
3. **Audit all actions**: Review execution history and tool downloads regularly.
4. **Clear pending approvals**: Use `clear_pending()` before stopping to avoid zombie approvals.
5. **Limit scope**: Even in unrestricted mode, document which targets are in scope.

### Implementation Files

- `lightcode4/agent/agent.py`: Core agent for unrestricted mode execution
- `lightcode4/agent/loop.py`: Async execution loop for arbitrary code
- `lightcode4/agent/executor.py`: Executor for running arbitrary code
- `lightcode4/agent/authorization.py`: Approval/no-approval switch logic
- `lightcode4/engine.py`: Unrestricted mode state and bypass logic
- `lightcode4/config.py`: Unrestricted mode configuration flags
- `lightcode4/exploit_tooling.py`: Exploit tooling manager

## Important remaining limits

1. **Network egress is not yet firewall-enforced.** Container isolation and target parsing
   do not prevent a tool from connecting to an address embedded in its arguments or output.
   For high-risk engagements, deploy an egress proxy/firewall, dedicated target network,
   DNS allowlist and rate limits. The runtime currently requires an explicit
   `allowUnfilteredEgress` acknowledgement for high-risk work until that enforcement is
   wired.
2. **Approval tokens are local operator controls, not a remote authorization system.**
   Production multi-user deployments should authenticate approvers, persist approvals in the
   team database, add signatures and enforce separation of duties.
3. **The manifest is not a vulnerability database.** Versions and package names must be
   refreshed from official sources and image digests; the first phase intentionally does not
   fabricate current version numbers or hashes.
4. **Content repositories are references, not executable payloads.** They should be
   checksummed, scanned and mounted read-only; template updates should be reviewed before
   activation.
5. **No arbitrary shell path is exposed.** The runner uses fixed argv arrays, rejects common
   shell entrypoints and does not execute caller-supplied command strings.

## Suggested next implementation slices

- `SEC-103`: egress proxy/DNS policy and per-engagement firewall rules; host-network tools use
  explicit capability/network exceptions. The current UI acknowledgement is an interim
  control, not enforcement.
- `SEC-104`: specialist profiles for Sliver, BloodHound CE and Ghidra with health checks,
  ports, volumes, teardown and resource limits.
- `SEC-105`: signed image/content manifests, SBOM generation, vulnerability scanning and
  reproducible builds.
- `SEC-106`: WSL2/macOS/Linux compose profiles plus one-command model-endpoint and security
  image bring-up.
- `SEC-107`: HTTP route tests, WebSocket/streaming output for long-running scans, approval
  delegation/remote multi-user authorization and richer engagement reports.
- `ATTACK-102`: enhanced execution history viewer with code syntax highlighting and error
  correlation.
- `ATTACK-103`: exploit tooling catalog with version detection and update management.
- `ATTACK-104`: multi-target parallel execution with resource pooling and failover.
