#!/usr/bin/env node
/**
 * Cross-platform preflight for the authorized security-tool runtime.
 *
 * It is intentionally read-only: it does not start containers, install tools,
 * change WSL, or contact targets. Run `npm run security:preflight` and use the
 * `nextActions` list when Docker, WSL, GPU or model networking is missing.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error?.message,
  };
}

function check(name, available, detail, action) {
  const item = { name, available, detail, action };
  checks.push(item);
  return item;
}

const platform = process.platform;
const isWindows = platform === "win32";
const isMac = platform === "darwin";
const isLinux = platform === "linux";

const checks = [];
const nextActions = [];

const docker = run("docker", ["--version"]);
check(
  "docker-cli",
  docker.ok,
  docker.stdout || docker.error || docker.stderr || "not found",
  docker.ok ? undefined : "Install Docker Desktop (macOS/Windows) or Docker Engine (Linux).",
);
if (!docker.ok) nextActions.push("Install and start Docker before provisioning the Kali image.");

const compose = run("docker", ["compose", "version"]);
check(
  "docker-compose",
  compose.ok,
  compose.stdout || compose.stderr || "docker compose plugin unavailable",
  compose.ok ? undefined : "Install the Docker Compose v2 plugin.",
);

let dockerInfo = null;
if (docker.ok) {
  dockerInfo = run("docker", [
    "info",
    "--format",
    JSON.stringify({
      serverVersion: "{{.ServerVersion}}",
      operatingSystem: "{{.OperatingSystem}}",
      kernelVersion: "{{.KernelVersion}}",
      securityOptions: "{{range .SecurityOptions}}{{.}};{{end}}",
      cgroupDriver: "{{.CgroupDriver}}",
    }),
  ]);
  let parsed = null;
  try {
    parsed = JSON.parse(dockerInfo.stdout);
  } catch {
    parsed = null;
  }
  check(
    "docker-daemon",
    dockerInfo.ok && Boolean(parsed?.serverVersion),
    parsed ? JSON.stringify(parsed) : dockerInfo.stderr || dockerInfo.error || "daemon not reachable",
    dockerInfo.ok ? undefined : "Start Docker Desktop or the Docker daemon; on Linux ensure the current user can run Docker.",
  );
  if (!dockerInfo.ok) nextActions.push("Start Docker and verify `docker info`.");
}

if (isWindows) {
  const wsl = run("wsl", ["--status"]);
  check(
    "wsl2",
    wsl.ok,
    wsl.stdout || wsl.stderr || wsl.error || "WSL status unavailable",
    wsl.ok ? undefined : "Install WSL2 and the Docker Desktop WSL integration: `wsl --install`, then enable the distro in Docker Desktop.",
  );
  if (!wsl.ok) nextActions.push("Install WSL2 and enable Docker Desktop integration for the target distro.");
} else {
  check(
    "wsl2",
    true,
    `Not applicable on ${platform}; use native Docker Engine/Compose.`,
    undefined,
  );
}

const gpu = run("nvidia-smi", [
  "--query-gpu=name,driver_version,memory.total",
  "--format=csv,noheader",
]);
if (isMac) {
  check(
    "nvidia-gpu",
    false,
    "macOS does not expose NVIDIA/CUDA to Docker containers. Use CPU execution, a remote NVIDIA host, or Metal-native model serving.",
    "For 4090/CUDA workloads, use Linux or WSL2 with NVIDIA Container Toolkit.",
  );
  nextActions.push("Do not expect `--gpus all` or NVIDIA Container Toolkit on macOS.");
} else {
  check(
    "nvidia-gpu",
    gpu.ok,
    gpu.stdout || gpu.stderr || "nvidia-smi not found",
    gpu.ok
      ? undefined
      : "Install the NVIDIA driver and NVIDIA Container Toolkit. GPU access is mainly relevant to local model endpoints, not the CPU security tool image.",
  );
  if (!gpu.ok && isLinux) {
    nextActions.push("For CUDA model serving, install NVIDIA Container Toolkit and verify `docker run --gpus all nvidia/cuda:latest nvidia-smi`.");
  }
}

const harnessDir = path.join(repoRoot, ".harness");
let writable = false;
let writeError = "";
try {
  mkdirSync(harnessDir, { recursive: true });
  const probe = path.join(harnessDir, ".write-probe");
  writeFileSync(probe, "ok");
  const { rmSync } = await import("node:fs");
  rmSync(probe, { force: true });
  writable = true;
} catch (error) {
  writeError = error instanceof Error ? error.message : String(error);
}
check("harness-state-dir", writable, writable ? harnessDir : writeError, writable ? undefined : "Fix write permissions for `.harness/`.");

const modelUrl = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || "";
check(
  "local-model-endpoint",
  true,
  modelUrl || "No OPENAI_BASE_URL/OPENAI_API_BASE detected; the security runtime can still run, but model-assisted analysis needs an endpoint.",
  modelUrl ? undefined : "Set OPENAI_BASE_URL to the host endpoint. Linux containers use `host.docker.internal:host-gateway`; Docker Desktop resolves host.docker.internal automatically.",
);
if (!modelUrl) nextActions.push("Configure the local model endpoint when model-driven security workflows are enabled.");

if (isLinux && dockerInfo?.ok) {
  check(
    "linux-host-gateway",
    true,
    "The runtime adds `host.docker.internal:host-gateway` to tool containers on native Linux.",
    undefined,
  );
}

const report = {
  generatedAt: new Date().toISOString(),
  platform,
  arch: os.arch(),
  node: process.version,
  repoRoot,
  checks,
  nextActions: [...new Set(nextActions)],
  supportedModes: {
    linux: "Docker Engine/Compose, native host gateway, optional NVIDIA GPU via NVIDIA Container Toolkit.",
    macos: "Docker Desktop; CPU containers; no NVIDIA/CUDA passthrough; local model endpoint via host.docker.internal.",
    windows: "WSL2 + Docker Desktop; GPU passthrough through WSL2/NVIDIA Container Toolkit for the model stack; Windows host tools remain separate.",
  },
  securityBoundary: {
    scope: "Targets and active/offensive actions are fail-closed through SecurityScopeStore.",
    approval: "Credential, exploit, persistence and provisioning actions require a bound, expiring approval.",
    audit: "Security runtime events are hash-chained in .harness/security-runtime-audit.jsonl.",
    egress: "Container isolation does not replace target-scope enforcement or an egress proxy/firewall. High-risk runs require an explicit egress policy acknowledgement until proxy/firewall enforcement is wired.",
  },
};

if (process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  console.log("LightCode⁴ security runtime preflight");
  console.log(`Platform: ${platform}/${os.arch()} · Node ${process.version}`);
  for (const item of checks) {
    console.log(`${item.available ? "✓" : "!"} ${item.name}: ${item.detail}`);
    if (!item.available && item.action) console.log(`  → ${item.action}`);
  }
  if (report.nextActions.length) {
    console.log("\nNext actions:");
    for (const action of report.nextActions) console.log(`- ${action}`);
  }
  console.log(`\nAudit/state directory: ${harnessDir}`);
}

process.exit(docker.ok && dockerInfo?.ok !== false ? 0 : 2);
