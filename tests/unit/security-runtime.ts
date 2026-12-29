import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { SecurityScopeStore } from "../../src/agent/security-suite.ts";
import {
  SECURITY_CONTENT_BUNDLES,
  SECURITY_TOOL_MANIFEST,
  SecurityApprovalStore,
  SecurityPolicyError,
  SecurityRuntimeAudit,
  SecurityToolRuntime,
  argsDigest,
  buildDockerRunArgs,
  buildGitCloneArgs,
  buildKaliDockerfile,
  normalizeTargetHost,
  toolDefinition,
  type ContainerSpec,
  type SecurityPolicyCode,
} from "../../src/agent/security-runtime.ts";
import { handleSecurityRuntimeRoutes } from "../../src/ui/routes/security-runtime.ts";

const PINNED_KALI = "kalilinux/kali-rolling@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

async function tempWorkspace(): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), "lc4-sec-runtime-"));
}

async function expectRejectCode(promise: Promise<unknown>, code: SecurityPolicyCode): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof SecurityPolicyError)) throw error;
    expect(error.code).toBe(code);
    return;
  }
  throw new Error(`Expected rejection with code ${code}`);
}

function fakeDocker(result: Partial<{ exitCode: number; stderr: string }> = {}) {
  const calls: ContainerSpec[] = [];
  return {
    calls,
    run: async (spec: ContainerSpec) => {
      calls.push(spec);
      return {
        exitCode: result.exitCode ?? 0,
        signal: null,
        stdout: "ok",
        stderr: result.stderr ?? "",
        timedOut: false,
        durationMs: 1,
      };
    },
  };
}

export function register(th: TestHarness): void {
  th.test("Security manifest covers the requested offensive toolset and content sources", () => {
    const ids = new Set(SECURITY_TOOL_MANIFEST.map((t) => t.id));
    for (const id of [
      "nmap",
      "ffuf",
      "feroxbuster",
      "nuclei",
      "sqlmap",
      "hydra",
      "metasploit",
      "impacket",
      "responder",
      "evil-winrm",
      "bloodhound",
      "sliver",
      "ghidra",
    ]) {
      expect(ids.has(id)).toBe(true);
    }
    const content = new Set(SECURITY_CONTENT_BUNDLES.map((b) => b.id));
    for (const id of ["seclists", "nuclei-templates", "payloads-all-the-things", "exploit-db"]) {
      expect(content.has(id)).toBe(true);
    }
    for (const tool of SECURITY_TOOL_MANIFEST) {
      expect(tool.versionArgs.length > 0).toBe(true);
      expect(tool.network).toBeTruthy();
    }
  });

  th.test("Target normalization accepts hosts and URLs without trusting scheme", () => {
    const bare = normalizeTargetHost("127.0.0.1:8080/path");
    expect(bare?.host).toBe("127.0.0.1");
    expect(bare?.url).toBe("http://127.0.0.1:8080/path");
    const https = normalizeTargetHost("https://example.com/a?x=1");
    expect(https?.host).toBe("example.com");
  });

  th.test("Docker profile is read-only, non-privileged, capability-dropped and network-isolated", () => {
    const spec: ContainerSpec = {
      name: "lc4-test",
      image: PINNED_KALI,
      command: ["nmap", "-sV", "127.0.0.1"],
      workdir: "/workspace",
      volumes: [{ source: "/tmp/work", target: "/workspace", readOnly: false }],
      network: "bridge",
      extraHosts: [],
      environment: { NUCLEI_TEMPLATE_DIR: "/opt/security-content" },
      resources: { memoryBytes: 2 * 1024 ** 3, cpus: 2, pidsLimit: 256, tmpfsBytes: 512 * 1024 ** 2 },
      timeoutMs: 60_000,
      user: "1000:1000",
      readOnlyRootfs: true,
      capDrop: ["ALL"],
      capAdd: ["NET_RAW"],
      securityOptions: ["no-new-privileges:true"],
    };
    const argv = buildDockerRunArgs(spec);
    const joined = argv.join(" ");
    expect(joined).toContain("--read-only");
    expect(joined).toContain("--cap-drop ALL");
    expect(joined).toContain("--cap-add NET_RAW");
    expect(joined).toContain("--security-opt no-new-privileges:true");
    expect(joined).toContain("--network bridge");
    expect(joined).toContain("--volume /tmp/work:/workspace");
    expect(argv[argv.length - 4]).toBe(PINNED_KALI);
    expect(argv[argv.length - 3]).toBe("nmap");
  });

  th.test("Docker profile rejects host networking, Docker socket mounts and shells", () => {
    const base: ContainerSpec = {
      name: "x",
      image: PINNED_KALI,
      command: ["nmap"],
      workdir: "/workspace",
      volumes: [],
      network: "bridge",
      extraHosts: [],
      environment: {},
      resources: { memoryBytes: 2 * 1024 ** 3, cpus: 1, pidsLimit: 64, tmpfsBytes: 64 * 1024 ** 2 },
      timeoutMs: 1000,
      user: "1000:1000",
      readOnlyRootfs: true,
      capDrop: ["ALL"],
      capAdd: [],
      securityOptions: ["no-new-privileges:true"],
    };

    expect(() => buildDockerRunArgs({ ...base, network: "host" })).toThrow(/Host networking/);
    expect(() =>
      buildDockerRunArgs({
        ...base,
        volumes: [{ source: "/var/run/docker.sock", target: "/var/run/docker.sock", readOnly: true }],
      }),
    ).toThrow(/Docker socket/);
    expect(() => buildDockerRunArgs({ ...base, command: ["bash", "-c", "nmap"] })).toThrow(/Shell commands/);
    expect(() => buildDockerRunArgs({ ...base, capAdd: ["NET_ADMIN"] })).toThrow(/capability/);
  });

  th.test("Kali image generation uses fixed packages and refuses mutable base tags", () => {
    expect(() => buildKaliDockerfile({ baseImage: "kalilinux/kali-rolling:latest", packages: ["nmap"] })).toThrow(/digest/);
    const dockerfile = buildKaliDockerfile({
      baseImage: PINNED_KALI,
      packages: ["nmap", "hydra", "sqlmap"],
    });
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends hydra nmap sqlmap");
    expect(dockerfile).toContain("USER security");
  });

  th.test("Content provisioning only uses fixed official git URLs and argv", () => {
    const bundle = SECURITY_CONTENT_BUNDLES[0]!;
    const args = buildGitCloneArgs(bundle, "/tmp/seclists");
    expect(args).toEqual(["clone", bundle.url, "/tmp/seclists"]);
    expect(() => buildGitCloneArgs({ ...bundle, url: "https://evil.example/repo.git" }, "/tmp/x")).toThrow(/official HTTPS/);
  });

  th.test("High-risk execution requires engagement, offensive mode, scope and a bound approval", async () => {
    const workspace = await tempWorkspace();
    try {
      const docker = fakeDocker();
      const runtime = new SecurityToolRuntime(workspace, {
        runContainer: docker.run,
        egressEnforcement: "proxy",
        defaultImage: PINNED_KALI,
      });
      const scope = new SecurityScopeStore(workspace);

      const deniedNoMode = runtime.execute({
        workspaceDir: workspace,
        engagementId: "eng-1",
        toolId: "hydra",
        target: "127.0.0.1",
        args: ["-l", "admin", "ssh://127.0.0.1"],
      });
      await expectRejectCode(deniedNoMode, "offensive_mode_disabled");

      await scope.setOffensiveMode(true, { by: "test", reason: "authorized lab" });
      const approval = await runtime.issueApproval({
        engagementId: "eng-1",
        toolId: "hydra",
        risk: "credential",
        targetHost: "127.0.0.1",
        approvedBy: "operator",
        reason: "local authorized credential test",
        expiresAt: Date.now() + 3600_000,
        maxUses: 1,
        argsHash: argsDigest(["-l", "admin", "ssh://127.0.0.1"]),
      });

      const result = await runtime.execute({
        workspaceDir: workspace,
        engagementId: "eng-1",
        toolId: "hydra",
        target: "127.0.0.1",
        args: ["-l", "admin", "ssh://127.0.0.1"],
        approvalId: approval.approvalId,
        approvalToken: approval.token,
      });

      expect(result.ok).toBe(true);
      expect(result.approvalUsed).toBe(true);
      expect(docker.calls).toHaveLength(1);
      expect(docker.calls[0]!.command).toEqual(["hydra", "-l", "admin", "ssh://127.0.0.1"]);
      expect(docker.calls[0]!.network).toBe("bridge");

      await expectRejectCode(
        runtime.execute({
          workspaceDir: workspace,
          engagementId: "eng-1",
          toolId: "hydra",
          target: "127.0.0.1",
          args: ["-l", "admin", "ssh://127.0.0.1"],
          approvalId: approval.approvalId,
          approvalToken: approval.token,
        }),
        "approval_invalid");

      const audit = await runtime.auditLog.verify();
      expect(audit.ok).toBe(true);
      expect(audit.count).toBeGreaterThan(4);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  th.test("Approval cannot be moved to another target or tool", async () => {
    const workspace = await tempWorkspace();
    try {
      const approvals = new SecurityApprovalStore(workspace);
      const issued = await approvals.issue({
        engagementId: "eng-2",
        toolId: "nmap",
        risk: "active",
        targetHost: "10.0.0.2",
        approvedBy: "operator",
        reason: "scope test",
        expiresAt: Date.now() + 3600_000,
      });
      await expectRejectCode(
        approvals.consume({
          approvalId: issued.approvalId,
          token: issued.token,
          engagementId: "eng-2",
          toolId: "nmap",
          risk: "active",
          targetHost: "10.0.0.9",
        }),
        "approval_invalid");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  th.test("Hash-chained audit detects a tampered command", async () => {
    const workspace = await tempWorkspace();
    try {
      const audit = new SecurityRuntimeAudit(workspace);
      const first = await audit.append({ type: "execution_requested", toolId: "nmap", command: ["nmap", "127.0.0.1"] });
      await audit.append({ type: "execution_completed", toolId: "nmap", exitCode: 0 });
      const file = audit.path;
      const { readFile, writeFile } = await import("node:fs/promises");
      const lines = (await readFile(file, "utf8")).trim().split("\n");
      const event = JSON.parse(lines[0]!) as { command: string[]; hash: string };
      event.command = ["nmap", "example.invalid"];
      lines[0] = JSON.stringify(event);
      await writeFile(file, lines.join("\n") + "\n");
      const verified = await audit.verify();
      expect(verified.ok).toBe(false);
      expect(verified.firstBadSeq).toBe(first.seq);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  th.test("Unknown tools and missing engagement are denied before execution", async () => {
    const workspace = await tempWorkspace();
    try {
      const runtime = new SecurityToolRuntime(workspace, { runContainer: fakeDocker().run });
      await expectRejectCode(
        runtime.execute({ workspaceDir: workspace, engagementId: "eng", toolId: "not-a-tool" }),
        "unknown_tool");
      await expectRejectCode(
        runtime.execute({ workspaceDir: workspace, engagementId: "", toolId: "nmap" }),
        "engagement_required");
      expect(toolDefinition("sqlmap")?.risk).toBe("exploit");
      let invalidTargetCode = "";
      try {
        normalizeTargetHost("not a host");
      } catch (error) {
        invalidTargetCode = error instanceof SecurityPolicyError ? error.code : "";
      }
      expect(invalidTargetCode).toBe("invalid_target");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  th.test("Security runtime HTTP API validates catalog and request bodies", async () => {
    const workspace = await tempWorkspace();
    try {
      const runtime = new SecurityToolRuntime(workspace);
      const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
        const req = { method, url: path } as unknown as import("node:http").IncomingMessage;
        const res = {
          statusCode: 0,
          body: undefined as unknown,
        } as unknown as import("node:http").ServerResponse;
        const handled = await handleSecurityRuntimeRoutes(req, res, new URL(`http://127.0.0.1${path}`), {
          workspaceDir: workspace,
          runtime,
          sendJson: (response, status, payload) => {
            response.statusCode = status;
            response.body = payload;
          },
          readJsonBody: async () => body,
        });
        return { handled, status: res.statusCode, body: res.body as { code?: string; tools?: unknown[] } };
      };

      const catalog = await call("GET", "/api/security-runtime/catalog");
      expect(catalog.handled).toBe(true);
      expect(catalog.status).toBe(200);
      expect(catalog.body.tools?.length).toBe(13);

      const missingEngagement = await call("POST", "/api/security-runtime/run", { toolId: "nmap" });
      expect(missingEngagement.status).toBe(400);
      expect(missingEngagement.body.code).toBe("invalid_arguments");

      const missingReason = await call("POST", "/api/security-runtime/approvals", {
        engagementId: "eng",
        toolId: "nmap",
        risk: "active",
        approvedBy: "operator",
      });
      expect(missingReason.status).toBe(400);
      expect(missingReason.body.code).toBe("invalid_arguments");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
}
