import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  BREAK_GLASS_FILE,
  activeProfileOr,
  BREAK_GLASS_AUDIT,
  breakGlassPath,
  buildReceipt,
  childAllowed,
  egressMode,
  issueBreakGlass,
  readBreakGlass,
  revokeBreakGlass,
  securityView,
  unattendedAllowed,
} from "../../src/agent/break-glass.ts";
import { normalizeAutonomyProfile } from "../../src/agent/autonomy.ts";
import { SecurityScopeStore } from "../../src/agent/security-suite.ts";

async function tempWorkspace(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "lc4-breakglass-"));
}

export function register(th: TestHarness): void {
  th.test("break-glass: issuance opens scope but leaves approval closed", async () => {
    const ws = await tempWorkspace();
    try {
      const { profile, receipt } = await issueBreakGlass({ workspaceDir: ws, reason: "authorized lab" });
      expect(profile.mode).toBe("break-glass");
      expect(profile.reason).toBe("authorized lab");
      const view = securityView(profile);
      // Widening scope must not silently waive the per-action yes.
      expect(view.unrestricted).toBe(true);
      expect(view.approvalBypass).toBe(false);
      expect(view.includeToolchain).toBe(false);
      expect(view.allowArbitraryCode).toBe(true);
      expect(receipt.fullyOpen).toBe(false);
      const closed = receipt.lines.filter((l) => l.state === "closed").map((l) => l.layer);
      expect(closed).toEqual(["approval", "toolchain", "unattended"]);

      const state = await readBreakGlass(ws);
      expect(state.active).toBe(true);
      expect(state.profile?.id).toBe(profile.id);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: a fully open window reports every layer open", async () => {
    const ws = await tempWorkspace();
    try {
      const { profile, receipt } = await issueBreakGlass({
        workspaceDir: ws,
        reason: "full lab",
        approvalBypass: true,
        includeToolchain: true,
        allowUnattended: true,
      });
      expect(receipt.fullyOpen).toBe(true);
      expect(receipt.lines.filter((l) => l.state === "closed")).toEqual([]);
      expect(securityView(profile).approvalRequired).toBe(false);
      expect(unattendedAllowed(profile)).toBe(true);
      expect(egressMode(profile)).toBe("unrestricted");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: the authority file is a valid profile, written and audited", async () => {
    const ws = await tempWorkspace();
    try {
      const { profile } = await issueBreakGlass({ workspaceDir: ws, reason: "audit me", approver: "alice" });
      const raw = JSON.parse(await readFile(breakGlassPath(ws), "utf8"));
      expect(raw.mode).toBe("break-glass");
      expect(raw.approver).toBe("alice");
      expect(raw.id).toBe(profile.id);
      const audit = (await readFile(path.join(ws, BREAK_GLASS_AUDIT), "utf8")).trim().split("\n");
      const record = JSON.parse(audit[audit.length - 1]);
      expect(record.action).toBe("issue");
      expect(record.id).toBe(profile.id);
      expect(record.reason).toBe("audit me");
      expect(breakGlassPath(ws).endsWith(BREAK_GLASS_FILE)).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: expiry is enforced at read time, not by the gate", async () => {
    const ws = await tempWorkspace();
    try {
      const { profile } = await issueBreakGlass({ workspaceDir: ws, reason: "short" });
      // Rewrite the file as an expired profile; a stale file must not stay open.
      const past = { ...profile, expiresAt: new Date(Date.now() - 1000).toISOString() };
      await writeFile(breakGlassPath(ws), JSON.stringify(past), "utf8");
      const state = await readBreakGlass(ws);
      expect(state.active).toBe(false);
      expect(state.expired).toBe(true);
      expect(securityView(state.profile).unrestricted).toBe(false);

      const store = new SecurityScopeStore(ws);
      expect(await store.getOffensiveMode()).toBe(false);
      const check = await store.assertOffensiveAllowed("python-scan:127.0.0.1");
      expect(check.allowed).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: a corrupt file fails closed", async () => {
    const ws = await tempWorkspace();
    try {
      await mkdir(path.dirname(breakGlassPath(ws)), { recursive: true });
      await writeFile(breakGlassPath(ws), "{ not json", "utf8");
      const state = await readBreakGlass(ws);
      expect(state.active).toBe(false);
      expect(state.profile).toBe(undefined);
      const store = new SecurityScopeStore(ws);
      expect(await store.getOffensiveMode()).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: revoking closes every derived gate and is audited", async () => {
    const ws = await tempWorkspace();
    try {
      await issueBreakGlass({ workspaceDir: ws, reason: "to be revoked" });
      const store = new SecurityScopeStore(ws);
      expect(await store.getOffensiveMode()).toBe(true);
      expect((await store.assertOffensiveAllowed("x")).allowed).toBe(true);

      expect(await revokeBreakGlass(ws, { by: "tester", reason: "done" })).toBe(true);
      const state = await readBreakGlass(ws);
      expect(state.active).toBe(false);
      expect(await store.getOffensiveMode()).toBe(false);
      expect((await store.assertOffensiveAllowed("x")).allowed).toBe(false);
      const audit = (await readFile(path.join(ws, BREAK_GLASS_AUDIT), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
      expect(audit.some((r) => r.action === "revoke" && r.by === "tester")).toBe(true);
      // Revoking twice is a no-op, not an error.
      expect(await revokeBreakGlass(ws)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: duration is clamped into the safe band", async () => {
    const ws = await tempWorkspace();
    try {
      const short = await issueBreakGlass({ workspaceDir: ws, reason: "too short", durationMs: 1000 });
      const shortMs = Date.parse(short.profile.expiresAt!) - Date.parse(short.profile.createdAt!);
      expect(shortMs).toBe(60_000);

      const long = await issueBreakGlass({ workspaceDir: ws, reason: "too long", durationMs: 90 * 24 * 60 * 60 * 1000 });
      const longMs = Date.parse(long.profile.expiresAt!) - Date.parse(long.profile.createdAt!);
      expect(longMs).toBe(24 * 60 * 60 * 1000);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: unattended and subagent turns do not inherit the window", async () => {
    const ws = await tempWorkspace();
    try {
      const { profile } = await issueBreakGlass({ workspaceDir: ws, reason: "human at keyboard" });
      expect(childAllowed(profile, { unattended: true }).ok).toBe(false);
      expect(String(childAllowed(profile, { unattended: true }).reason)).toContain("attended");
      expect(childAllowed(profile, { depth: 1 }).ok).toBe(false);
      expect(childAllowed(profile, { depth: 0 }).ok).toBe(true);

      const open = await issueBreakGlass({ workspaceDir: ws, reason: "cron ok", allowUnattended: true });
      expect(childAllowed(open.profile, { unattended: true, depth: 1 }).ok).toBe(true);
      expect(childAllowed(undefined).ok).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: the security domain is rejected outside break-glass", async () => {
    let code = "";
    try {
      normalizeAutonomyProfile({ version: 1, mode: "scoped", security: { scopeBypass: true } }, Date.now());
    } catch (e) {
      code = String((e as { code?: string }).code ?? e);
    }
    expect(code).toBe("AUTONOMY_SECURITY_REQUIRES_BREAK_GLASS");

    let unattended = "";
    try {
      normalizeAutonomyProfile({ version: 1, mode: "scoped", allowUnattended: true }, Date.now());
    } catch (e) {
      unattended = String((e as { code?: string }).code ?? e);
    }
    expect(unattended).toBe("AUTONOMY_SECURITY_REQUIRES_BREAK_GLASS");

    // A break-glass profile still needs a reason, an approver and an expiry.
    let noReason = "";
    try {
      normalizeAutonomyProfile({ version: 1, mode: "break-glass", approver: "x", expiresAt: new Date(Date.now() + 60_000).toISOString() }, Date.now());
    } catch (e) {
      noReason = String((e as { code?: string }).code ?? e);
    }
    expect(noReason.length).toBeGreaterThan(0);
  });

  th.test("break-glass: unknown security keys are refused, not ignored", async () => {
    let code = "";
    try {
      normalizeAutonomyProfile(
        { version: 1, mode: "break-glass", reason: "r", approver: "a", expiresAt: new Date(Date.now() + 60_000).toISOString(), security: { scopeBypass: true, everything: true } },
        Date.now(),
      );
    } catch (e) {
      code = String((e as { code?: string }).code ?? e);
    }
    expect(code.length).toBeGreaterThan(0);
  });

  th.test("break-glass: the window is what the permission engine enforces", async () => {
    const ws = await tempWorkspace();
    try {
      const { PermissionEngine } = await import("../../src/agent/permissions.ts");
      const askShell = (engine: InstanceType<typeof PermissionEngine>) =>
        engine.resolveAction({
          toolName: "shell",
          args: { command: "ls -la" },
          readOnly: false,
          dangerous: true,
          workspaceDir: ws,
          sessionId: "s1",
        });

      // No window: the engine has no autonomy profile at all.
      expect(await activeProfileOr(ws)).toBe(undefined);

      // A window that does not waive approval still prompts.
      await issueBreakGlass({ workspaceDir: ws, reason: "attended only" });
      const closedProfile = await activeProfileOr(ws);
      expect(closedProfile?.mode).toBe("break-glass");
      expect(closedProfile?.network?.mode).toBe("unrestricted");
      const prompting = new PermissionEngine({ autonomyProfile: closedProfile, defaultAction: "ask" });
      expect(askShell(prompting).action).toBe("ask");

      // A window that waives approval reaches the loop, not just the scanner.
      await issueBreakGlass({ workspaceDir: ws, reason: "loop open", approvalBypass: true });
      const openProfile = await activeProfileOr(ws);
      const open = new PermissionEngine({ autonomyProfile: openProfile, defaultAction: "ask" });
      expect(askShell(open).action).toBe("allow");

      // Filesystem roots are the window's roots: outside them still asks.
      const outside = open.resolveAction({
        toolName: "write_file",
        args: { path: "/etc/hosts", content: "x" },
        readOnly: false,
        dangerous: false,
        workspaceDir: ws,
        sessionId: "s1",
        targetPaths: ["/etc/hosts"],
      });
      expect(outside.action).toBe("ask");

      // Revoking the window puts the prompt back.
      await revokeBreakGlass(ws);
      expect(await activeProfileOr(ws)).toBe(undefined);
      const after = new PermissionEngine({ autonomyProfile: await activeProfileOr(ws), defaultAction: "ask" });
      expect(askShell(after).action).toBe("ask");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: an unattended turn or a subagent cannot ride an attended window", async () => {
    const ws = await tempWorkspace();
    try {
      const { PermissionEngine } = await import("../../src/agent/permissions.ts");
      await issueBreakGlass({ workspaceDir: ws, reason: "hands off", approvalBypass: true });
      const profile = await activeProfileOr(ws);
      const engine = new PermissionEngine({ autonomyProfile: profile, defaultAction: "ask" });
      const shell = (extra: Record<string, unknown>) =>
        engine.resolveAction({
          toolName: "shell",
          args: { command: "ls -la" },
          readOnly: false,
          dangerous: true,
          workspaceDir: ws,
          sessionId: "s1",
          ...extra,
        });

      // No trigger / user turn: the window applies.
      expect(shell({ trigger: "user" }).action).toBe("allow");
      expect(shell({ trigger: undefined }).action).toBe("allow");

      // Every unattended provenance is refused, with the reason naming why.
      for (const trigger of ["cron", "webhook", "automation"] as const) {
        const refused = shell({ trigger });
        expect(refused.action).toBe("deny");
        expect(String(refused.reason)).toContain("attended");
      }

      // A subagent does not inherit it either.
      const child = shell({ depth: 1 });
      expect(child.action).toBe("deny");
      expect(String(child.reason)).toContain("subagent");

      // Re-issuing with allowUnattended makes the same turn work — and only then.
      await issueBreakGlass({ workspaceDir: ws, reason: "cron ok", approvalBypass: true, allowUnattended: true });
      const opened = new PermissionEngine({ autonomyProfile: await activeProfileOr(ws), defaultAction: "ask" });
      const allowed = opened.resolveAction({
        toolName: "shell",
        args: { command: "ls -la" },
        readOnly: false,
        dangerous: true,
        workspaceDir: ws,
        sessionId: "s1",
        trigger: "cron",
        depth: 1,
      });
      expect(allowed.action).toBe("allow");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: a live agent turn runs under the window, and expiry stops the next call", async () => {
    const ws = await tempWorkspace();
    try {
      const { AgentHarness } = await import("../../src/agent/harness.ts");
      const { MockProvider } = await import("../../src/agent/providers/mock.ts");
      const { PermissionEngine } = await import("../../src/agent/permissions.ts");
      const { existsSync } = await import("node:fs");

      await issueBreakGlass({ workspaceDir: ws, reason: "live run", approvalBypass: true });
      const profile = await activeProfileOr(ws);
      const shell = (cmd: string, id: string) => ({
        id,
        name: "shell" as const,
        arguments: { command: cmd },
      });

      const provider = new MockProvider((_req, idx) => {
        if (idx === 0) return { content: "step 1", toolCalls: [shell("printf a > a.txt", "c1")] };
        if (idx === 1) {
          // The window dies between two tool calls; nothing re-reads the file.
          profile!.expiresAt = new Date(Date.now() - 1000).toISOString();
          return { content: "step 2", toolCalls: [shell("printf b > b.txt", "c2")] };
        }
        return { content: "done" };
      });

      const harness = new AgentHarness({
        provider,
        workspaceDir: ws,
        sessionId: "live-1",
        trigger: "user",
        permissions: new PermissionEngine({ autonomyProfile: profile, defaultAction: "ask" }),
      });
      await harness.run("run both steps");

      // First call: no prompter anywhere, and it still executed.
      expect(existsSync(path.join(ws, "a.txt"))).toBe(true);
      // Second call: the same engine, same object, now expired.
      expect(existsSync(path.join(ws, "b.txt"))).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: an automation turn is denied the same window at the loop", async () => {
    const ws = await tempWorkspace();
    try {
      const { AgentHarness } = await import("../../src/agent/harness.ts");
      const { MockProvider } = await import("../../src/agent/providers/mock.ts");
      const { PermissionEngine } = await import("../../src/agent/permissions.ts");
      const { existsSync } = await import("node:fs");
      const runOnce = async (trigger: "automation" | "user") => {
        const profile = await activeProfileOr(ws);
        const harness = new AgentHarness({
          provider: new MockProvider([
            { content: "go", toolCalls: [{ id: "c1", name: "shell", arguments: { command: `printf ${trigger} > ${trigger}.txt` } }] },
            { content: "done" },
          ]),
          workspaceDir: ws,
          sessionId: `s-${trigger}`,
          trigger,
          permissions: new PermissionEngine({ autonomyProfile: profile, defaultAction: "ask" }),
        });
        await harness.run("run it");
      };

      await issueBreakGlass({ workspaceDir: ws, reason: "attended only", approvalBypass: true });
      await runOnce("automation");
      expect(existsSync(path.join(ws, "automation.txt"))).toBe(false);

      // Positive control: the attended turn is fine.
      await runOnce("user");
      expect(existsSync(path.join(ws, "user.txt"))).toBe(true);

      // Re-issue with allowUnattended: the automation turn now runs.
      await issueBreakGlass({ workspaceDir: ws, reason: "cron allowed", approvalBypass: true, allowUnattended: true });
      await runOnce("automation");
      expect(existsSync(path.join(ws, "automation.txt"))).toBe(true);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: a writable automation job cannot use an attended-only window", async () => {
    const ws = await tempWorkspace();
    try {
      const { AutomationEngine } = await import("../../src/agent/automation.ts");
      const { MockProvider } = await import("../../src/agent/providers/mock.ts");
      const { existsSync } = await import("node:fs");

      await issueBreakGlass({ workspaceDir: ws, reason: "attended only", approvalBypass: true });
      const engine = new AutomationEngine({
        workspaceDir: ws,
        createProvider: () =>
          new MockProvider([
            { content: "go", toolCalls: [{ id: "c1", name: "shell", arguments: { command: "printf x > job.txt" } }] },
            { content: "done" },
          ]),
      });
      const job = await engine.addJob({
        name: "job",
        enabled: false,
        trigger: { type: "interval", intervalSeconds: 60 },
        action: { type: "agent", prompt: "write the file", readOnly: false },
      });

      const refused = await engine.runJob(job.id, "test");
      expect(refused.status).toBe("error");
      expect(String(refused.output)).toContain("attended");
      expect(existsSync(path.join(ws, "job.txt"))).toBe(false);

      // Re-issued for unattended use, the same job runs.
      await issueBreakGlass({ workspaceDir: ws, reason: "cron allowed", approvalBypass: true, allowUnattended: true });
      const ran = await engine.runJob(job.id, "test");
      expect(ran.status).toBe("ok");
      expect(existsSync(path.join(ws, "job.txt"))).toBe(true);
      engine.stopAll();
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("break-glass: the receipt says what is actually open", () => {
    const profile = normalizeAutonomyProfile(
      {
        version: 1,
        mode: "break-glass",
        reason: "receipt",
        approver: "a",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        createdAt: new Date().toISOString(),
        workspaceRoot: "/tmp/ws",
        pathRoots: ["/tmp/ws"],
        security: { scopeBypass: true, approvalBypass: false, includeToolchain: false, allowArbitraryCode: false },
        network: { mode: "deny-all" },
      },
      Date.now(),
    );
    const receipt = buildReceipt(profile);
    const byLayer = Object.fromEntries(receipt.lines.map((l) => [l.layer, l.state]));
    expect(byLayer.scope).toBe("open");
    expect(byLayer.approval).toBe("closed");
    expect(byLayer["arbitrary code"]).toBe("closed");
    expect(byLayer.egress).toBe("closed");
    expect(byLayer.filesystem).toBe("derived");
    expect(receipt.fullyOpen).toBe(false);
  });
}
