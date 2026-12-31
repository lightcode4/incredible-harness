import path from "node:path";
import {
  AutonomyRunState,
  evaluateAutonomy,
  normalizeAutonomyProfile,
} from "../../src/agent/autonomy.ts";
import { PermissionEngine } from "../../src/agent/permissions.ts";
import type { PermissionRequest } from "../../src/agent/types.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

const workspace = "/tmp/lc4-autonomy";

function profile(overrides: Record<string, unknown> = {}) {
  return normalizeAutonomyProfile({
    version: 1,
    id: "test-autonomy",
    mode: "scoped",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    workspaceRoot: workspace,
    pathRoots: [path.join(workspace, "src")],
    autoApprove: {
      readOnly: true,
      mutations: true,
      shell: true,
      code: true,
      packageManagers: true,
    },
    ...overrides,
  }, Date.parse("2026-01-01T00:00:00.000Z"));
}

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    toolName: "shell",
    args: { command: "npm test" },
    readOnly: false,
    dangerous: true,
    workspaceDir: workspace,
    sessionId: "autonomy-test",
    now: Date.parse("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    toolName: "shell",
    args: { command: "npm test" },
    readOnly: false,
    dangerous: true,
    workspaceDir: workspace,
    sessionId: "autonomy-test",
    ...overrides,
  };
}

export function register(th: TestHarness): void {
  th.test("autonomy profiles validate break-glass context and expiry", () => {
    try {
      normalizeAutonomyProfile({
        version: 1,
        mode: "break-glass",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T01:00:00.000Z",
      }, Date.parse("2026-01-01T00:00:00.000Z"));
      throw new Error("break-glass without reason/approver must fail");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("reason and approver")) throw error;
    }

    const valid = normalizeAutonomyProfile({
      version: 1,
      mode: "break-glass",
      reason: "Incident response",
      approver: "operator@example",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T01:00:00.000Z",
    }, Date.parse("2026-01-01T00:00:00.000Z"));
    if (valid.mode !== "break-glass") throw new Error("break-glass mode was not normalized");

    try {
      normalizeAutonomyProfile({
        version: 1,
        mode: "scoped",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2025-12-31T23:59:59.000Z",
      }, Date.parse("2026-01-01T00:00:00.000Z"));
      throw new Error("expired profile must fail");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("expired")) throw error;
    }
  });

  th.test("autonomy allows in-scope read, mutation, shell, and package-manager actions", () => {
    const p = profile();
    const read = evaluateAutonomy(p, ctx({
      toolName: "read_file",
      readOnly: true,
      dangerous: false,
      args: { path: path.join(workspace, "src", "app.ts") },
    }));
    if (read.action !== "allow") throw new Error(`expected read allow, got ${read.action}: ${read.reason}`);

    const write = evaluateAutonomy(p, ctx({
      toolName: "edit_file",
      dangerous: false,
      args: { path: path.join(workspace, "src", "app.ts"), replacement: "x" },
    }));
    if (write.action !== "allow") throw new Error(`expected write allow, got ${write.action}: ${write.reason}`);

    const npm = evaluateAutonomy(p, ctx());
    if (npm.action !== "allow") throw new Error(`expected npm allow, got ${npm.action}: ${npm.reason}`);
  });

  th.test("autonomy asks before out-of-root paths, unknown commands, and sensitive command shapes", () => {
    const p = profile({
      allowedCommands: ["npm test", "npm run *"],
    });

    const outside = evaluateAutonomy(p, ctx({
      toolName: "read_file",
      readOnly: true,
      dangerous: false,
      args: { path: "/etc/passwd" },
    }));
    if (outside.action !== "ask") throw new Error(`expected outside-root ask, got ${outside.action}`);

    const unknownCommand = evaluateAutonomy(p, ctx({ args: { command: "make release" } }));
    if (unknownCommand.action !== "ask") throw new Error(`expected unknown command ask, got ${unknownCommand.action}`);

    const sensitive = evaluateAutonomy(p, ctx({ args: { command: "sudo rm -rf /" } }));
    if (sensitive.action !== "ask") throw new Error(`expected sensitive command ask, got ${sensitive.action}`);

    const deniedPath = evaluateAutonomy(profile({ outOfScopePaths: "deny" }), ctx({
      toolName: "write_file",
      args: { path: "/tmp/outside.txt", content: "x" },
    }));
    if (deniedPath.action !== "deny") throw new Error(`expected denied outside path, got ${deniedPath.action}`);
  });

  th.test("autonomy enforces explicit tool and URL deny rules", () => {
    const toolDeny = evaluateAutonomy(profile({ deniedTools: ["delete_*"] }), ctx({
      toolName: "delete_file",
      args: { path: path.join(workspace, "src", "x") },
    }));
    if (toolDeny.action !== "deny") throw new Error("denied tool was not blocked");

    const network = profile({
      network: { mode: "allowlist", allowedDomains: ["allowed.example"] },
    });
    const blockedUrl = evaluateAutonomy(network, ctx({
      toolName: "fetch_url",
      args: { url: "https://evil.example/path" },
    }));
    if (blockedUrl.action !== "deny") throw new Error(`expected URL deny, got ${blockedUrl.action}`);

    const allowedUrl = evaluateAutonomy(network, ctx({
      toolName: "fetch_url",
      args: { url: "https://allowed.example/path" },
    }));
    if (allowedUrl.action !== "allow") throw new Error(`expected allowed URL, got ${allowedUrl.action}: ${allowedUrl.reason}`);
  });

  th.test("autonomy budgets stop additional tool calls", () => {
    const state = new AutonomyRunState(Date.parse("2026-01-01T00:00:00.000Z"));
    const p = profile({ budget: { maxToolCalls: 1, maxDurationMs: 10_000 } });
    if (evaluateAutonomy(p, ctx(), state).action !== "allow") throw new Error("first call should fit budget");
    state.recordToolCall();
    const second = evaluateAutonomy(p, ctx(), state);
    if (second.action !== "deny" || !second.reason.includes("tool-call budget")) {
      throw new Error(`expected tool budget denial, got ${second.action}: ${second.reason}`);
    }

    const durationState = new AutonomyRunState(Date.parse("2026-01-01T00:00:00.000Z"));
    const expiredDuration = evaluateAutonomy(
      p,
      ctx({ now: Date.parse("2026-01-01T00:00:11.001Z") }),
      durationState,
    );
    if (expiredDuration.action !== "deny" || !expiredDuration.reason.includes("duration budget")) {
      throw new Error(`expected duration budget denial, got ${expiredDuration.action}`);
    }
  });

  th.test("permission engine applies autonomy before session and default allow rules", async () => {
    const p = profile({
      allowedCommands: ["npm test"],
      autoApprove: { shell: false, mutations: true },
    });
    const engine = new PermissionEngine({
      defaultAction: "ask",
      autonomyProfile: p,
      autonomyState: new AutonomyRunState(),
    });

    const allowed = await engine.check(request());
    if (!allowed.allowed) throw new Error(`expected scoped npm approval, got ${allowed.reason}`);

    const sensitive = await engine.check(request({
      args: { command: "sudo rm -rf /" },
    }));
    if (sensitive.allowed) throw new Error("sensitive command must still require approval");

    const outside = await engine.check(request({
      toolName: "edit_file",
      args: { path: "/tmp/outside.txt", replacement: "x" },
    }));
    if (outside.allowed) throw new Error("out-of-root write must not be auto-approved");
  });

  th.test("permission engine does not let broad session approval override autonomy denial", async () => {
    const engine = new PermissionEngine({
      defaultAction: "allow",
      autonomyProfile: profile({ deniedTools: ["shell"] }),
      autonomyState: new AutonomyRunState(),
    });
    engine.allowForSession("shell");
    const result = await engine.check(request());
    if (result.allowed) throw new Error("explicit autonomy denial must remain authoritative");
  });

  th.test("permission engine keeps explicit deny and ask rules ahead of autonomy allow", async () => {
    const denied = new PermissionEngine({
      defaultAction: "deny",
      rules: [{ tool: "shell", action: "deny", reason: "operator denial" }],
      autonomyProfile: profile({ allowedCommands: ["npm test"] }),
      autonomyState: new AutonomyRunState(),
    });
    const deniedResult = await denied.check(request());
    if (deniedResult.allowed || deniedResult.reason !== "operator denial") {
      throw new Error(`explicit deny must win over autonomy allow: ${deniedResult.reason}`);
    }

    const asked = new PermissionEngine({
      defaultAction: "allow",
      rules: [{ tool: "shell", action: "ask", reason: "operator approval required" }],
      autonomyProfile: profile({ allowedCommands: ["npm test"] }),
      autonomyState: new AutonomyRunState(),
    });
    const askedResult = asked.resolveAction(request());
    if (askedResult.action !== "ask" || askedResult.reason !== "operator approval required") {
      throw new Error(`explicit ask must win over autonomy allow: ${askedResult.reason}`);
    }

    const denyBaseline = new PermissionEngine({
      defaultAction: "deny",
      autonomyProfile: profile({ allowedCommands: ["npm test"] }),
      autonomyState: new AutonomyRunState(),
    });
    const baselineResult = await denyBaseline.check(request());
    if (baselineResult.allowed) {
      throw new Error("deny-by-default/plan-mode baseline must remain fail-closed");
    }
  });
}
