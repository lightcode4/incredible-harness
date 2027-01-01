import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  SCOPE_DENY_ALL_PATTERN,
  hostToScopePattern,
  listSecurityModules,
  loadScopeRules,
  runSecurityScan,
} from "../../src/agent/security-bridge.ts";
import { handleSecurityScan } from "../../src/ui/security-api.ts";
import { issueBreakGlass } from "../../src/agent/break-glass.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

interface Entry {
  host: string;
  expiresAt?: number | null;
}

/**
 * A throwaway workspace that carries the real Python package by symlink and its
 * own scope manifest, so scope decisions can be exercised without touching the
 * repo's `.harness/security-scope.json`.
 */
async function makeWorkspace(entries: Entry[], openWindow: boolean): Promise<string> {
  const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-secbridge-"));
  await symlink(path.join(REPO_ROOT, "lightcode4"), path.join(ws, "lightcode4"), "dir");
  await mkdir(path.join(ws, ".harness"), { recursive: true });
  await writeFile(
    path.join(ws, ".harness", "security-scope.json"),
    JSON.stringify({
      version: 2,
      entries: entries.map((e) => ({ ...e, authorizedAt: Date.now() })),
      offensiveMode: false,
    }),
    "utf8",
  );
  // The manifest's old `offensiveMode` flag is no longer an authority; a window is.
  if (openWindow) {
    await issueBreakGlass({ workspaceDir: ws, reason: "unit test window", durationMs: 60 * 60 * 1000 });
  }
  return ws;
}

/** A target that answers on loopback with no security headers at all. */
async function startTarget(): Promise<{ url: string; port: number; server: Server }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><form><input name='q'></form></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, port, server };
}

function fakePost(body: unknown, urlPath = "/api/security/scan"): any {
  const stream = Readable.from([Buffer.from(JSON.stringify(body))]) as any;
  stream.method = "POST";
  stream.url = urlPath;
  return stream;
}

function fakeRes(): { res: any; result: () => { status: number; body: any } } {
  let status = 0;
  let raw = "";
  const res: any = {
    writeHead(s: number) {
      status = s;
    },
    setHeader() {},
    end(d?: string) {
      raw = d ?? "";
    },
  };
  return {
    res,
    result: () => ({ status, body: raw ? JSON.parse(raw) : null }),
  };
}

export function register(th: TestHarness): void {
  th.test("security bridge: scope rules are derived from the dashboard manifest", async () => {
    const ws = await makeWorkspace(
      [
        { host: "127.0.0.1", expiresAt: null },
        { host: "10.0.0.9", expiresAt: Date.now() - 1000 },
        { host: ":" },
        { host: "*.lab.test" },
      ],
      false,
    );
    try {
      const scope = await loadScopeRules(ws);
      expect(scope.failClosed).toBe(false);
      expect(scope.hosts).toEqual(["127.0.0.1", "*.lab.test"]);
      expect(scope.allow).toEqual([hostToScopePattern("127.0.0.1"), hostToScopePattern("*.lab.test")]);
      expect(scope.allow[0]).toBe("^127\\.0\\.0\\.1$");
      expect(scope.expired).toEqual(["10.0.0.9"]);
      expect(scope.invalid).toEqual([":"]);
      expect(scope.offensiveMode).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: a manifest with nothing usable is fail-closed", async () => {
    const ws = await makeWorkspace([{ host: "10.0.0.9", expiresAt: Date.now() - 1000 }], false);
    try {
      const scope = await loadScopeRules(ws);
      expect(scope.failClosed).toBe(true);
      expect(scope.allow).toEqual([SCOPE_DENY_ALL_PATTERN]);
      // The sentinel has to match nothing, or fail-closed would authorize everything.
      expect(new RegExp(SCOPE_DENY_ALL_PATTERN).test("127.0.0.1")).toBe(false);
      expect(new RegExp(SCOPE_DENY_ALL_PATTERN).test("example.com")).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: the module list comes from the Python engine", async () => {
    const ws = await makeWorkspace([{ host: "127.0.0.1" }], false);
    try {
      const listed = await listSecurityModules(ws);
      expect(listed.ok).toBe(true);
      const names = listed.modules.map((m) => m.name);
      expect(names.includes("header_audit")).toBe(true);
      expect(listed.modules.every((m) => typeof m.category === "string" && m.intensity.length > 0)).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: a scoped scan refuses a target that is not authorized", async () => {
    const target = await startTarget();
    const ws = await makeWorkspace([{ host: "127.0.0.2" }], false);
    try {
      const outcome = await runSecurityScan({ workspaceDir: ws, targets: [target.url], only: ["header_audit"] });
      expect(outcome.ok).toBe(true);
      expect(outcome.unrestricted).toBe(false);
      expect(outcome.results.flatMap((r) => r.findings).length).toBe(0);
      expect(outcome.errors.some((e) => e.includes("not in scope"))).toBe(true);
    } finally {
      target.server.close();
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: unrestricted is refused until a break-glass window is open", async () => {
    const ws = await makeWorkspace([{ host: "127.0.0.1" }], false);
    try {
      const outcome = await runSecurityScan({
        workspaceDir: ws,
        targets: ["http://127.0.0.1:9"],
        unrestricted: true,
        only: ["header_audit"],
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.refused).toBe("no-break-glass");
      expect(String(outcome.error)).toContain("No break-glass window is open");
      expect(outcome.results.length).toBe(0);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: unrestricted bypasses scope, and does not bypass approval", async () => {
    const target = await startTarget();
    const ws = await makeWorkspace([{ host: "127.0.0.2" }], true);
    try {
      // Scope says no; unrestricted says yes.
      const scoped = await runSecurityScan({ workspaceDir: ws, targets: [target.url], only: ["header_audit"] });
      expect(scoped.results.flatMap((r) => r.findings).length).toBe(0);

      const held = await runSecurityScan({
        workspaceDir: ws,
        targets: [target.url],
        unrestricted: true,
        only: ["unrestricted_executor"],
        code: "print('exec ok')",
      });
      expect(held.ok).toBe(true);
      expect(held.unrestricted).toBe(true);
      expect(held.scopeBypassed).toBe(true);
      expect(held.approvalRequired).toBe(true);
      expect(held.approvedActions).toEqual([]);
      expect(held.results.flatMap((r) => r.findings).length).toBe(0);
      expect(held.errors.some((e) => e.includes("held for approval"))).toBe(true);
    } finally {
      target.server.close();
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: an explicit approval lets the gated action run", async () => {
    const target = await startTarget();
    const ws = await makeWorkspace([{ host: "127.0.0.2" }], true);
    try {
      const approved = await runSecurityScan({
        workspaceDir: ws,
        targets: [target.url],
        unrestricted: true,
        approve: true,
        only: ["unrestricted_executor"],
        code: "print('approved exec')",
      });
      expect(approved.ok).toBe(true);
      expect(approved.approvedActions).toContain("unrestricted_executor");
      const findings = approved.results.flatMap((r) => r.findings);
      expect(findings.some((f) => f.title === "Operator code executed")).toBe(true);
      expect(findings.every((f) => f.module === "unrestricted_executor")).toBe(true);
    } finally {
      target.server.close();
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: an attended window is not transferable to an unattended turn", async () => {
    const target = await startTarget();
    const ws = await makeWorkspace([{ host: "127.0.0.2" }], true);
    try {
      const refused = await runSecurityScan({
        workspaceDir: ws,
        targets: [target.url],
        unrestricted: true,
        only: ["header_audit"],
        unattended: true,
      });
      expect(refused.ok).toBe(false);
      expect(refused.refused).toBe("window-not-transferable");
      expect(String(refused.error)).toContain("attended");
      expect(refused.breakGlass?.active).toBe(true);

      // A subagent turn fares the same way.
      const deep = await runSecurityScan({
        workspaceDir: ws,
        targets: [target.url],
        unrestricted: true,
        only: ["header_audit"],
        depth: 1,
      });
      expect(deep.refused).toBe("window-not-transferable");

      // The attended turn still works.
      const attended = await runSecurityScan({ workspaceDir: ws, targets: [target.url], unrestricted: true, only: ["header_audit"] });
      expect(attended.ok).toBe(true);
      expect(attended.unrestricted).toBe(true);
    } finally {
      target.server.close();
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: a window that carries approval bypass runs the gated module", async () => {
    const target = await startTarget();
    const ws = await makeWorkspace([{ host: "127.0.0.2" }], false);
    try {
      // No --approve anywhere: the profile is what allows it.
      await issueBreakGlass({
        workspaceDir: ws,
        reason: "approval waived in the window",
        approvalBypass: true,
        durationMs: 60 * 60 * 1000,
      });
      const outcome = await runSecurityScan({
        workspaceDir: ws,
        targets: [target.url],
        unrestricted: true,
        only: ["unrestricted_executor"],
        code: "print('window approved')",
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.approvalBypass).toBe(true);
      expect(outcome.approvedActions).toContain("unrestricted_executor");
      expect(outcome.results.flatMap((r) => r.findings).some((f) => f.title === "Operator code executed")).toBe(true);
    } finally {
      target.server.close();
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("security bridge: the dashboard POST path runs through the same bridge", async () => {
    const target = await startTarget();
    const offensiveOff = await makeWorkspace([{ host: "127.0.0.1" }], false);
    const offensiveOn = await makeWorkspace([{ host: "127.0.0.2" }], true);
    try {
      const refused = fakeRes();
      await handleSecurityScan(
        fakePost({ targets: [target.url], unrestricted: true }),
        refused.res,
        offensiveOff,
      );
      expect(refused.result().status).toBe(403);
      expect(refused.result().body.refused).toBe("no-break-glass");

      const accepted = fakeRes();
      await handleSecurityScan(
        fakePost({
          targets: [target.url],
          unrestricted: true,
          approve: true,
          only: ["unrestricted_executor"],
          code: "print('via http')",
        }),
        accepted.res,
        offensiveOn,
      );
      const { status, body } = accepted.result();
      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.unrestricted).toBe(true);
      expect(body.scopeBypassed).toBe(true);
      expect(body.approvedActions).toContain("unrestricted_executor");
      expect(body.results[0].findings.some((f: { title: string }) => f.title === "Operator code executed")).toBe(true);
      // The scope the API reports is the one it enforced, so the UI can show it.
      expect(body.scope.hosts).toEqual(["127.0.0.2"]);
    } finally {
      target.server.close();
      await rm(offensiveOff, { recursive: true, force: true });
      await rm(offensiveOn, { recursive: true, force: true });
    }
  });

  th.test("security tools are registered for the agent", async () => {
    const { createBuiltinTools } = await import("../../src/agent/tools/builtins.ts");
    const names = createBuiltinTools().map((t) => t.name);
    expect(names.includes("security_scan")).toBe(true);
    expect(names.includes("security_scope")).toBe(true);
    const scan = createBuiltinTools().find((t) => t.name === "security_scan")!;
    expect(scan.dangerous).toBe(true);
    const props = Object.keys((scan.parameters as { properties: Record<string, unknown> }).properties);
    expect(props.includes("unrestricted")).toBe(true);
    expect(props.includes("approve")).toBe(true);
  });
}
