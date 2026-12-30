import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CommandApprovalError,
  CommandApprovalStore,
  argsDigest,
  type CommandApprovalErrorCode,
} from "../../src/agent/command-approvals.ts";
import { ChatFilesystemPolicyStore } from "../../src/agent/filesystem-policy.ts";
import { EgressGrantStore } from "../../src/agent/egress-policy.ts";
import { PermissionEngine } from "../../src/agent/permissions.ts";
import { handleCommandApprovalRoutes } from "../../src/ui/routes/command-approvals.ts";
import type { PermissionRequest } from "../../src/agent/types.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

async function makeStore(): Promise<{
  dir: string;
  file: string;
  store: CommandApprovalStore;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-command-approvals-"));
  const file = path.join(dir, "approvals.json");
  return {
    dir,
    file,
    store: new CommandApprovalStore({ filePath: file }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

async function expectApprovalCode(
  fn: () => unknown | Promise<unknown>,
  code: CommandApprovalErrorCode,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (!(error instanceof CommandApprovalError)) throw error;
    if (error.code !== code) {
      throw new Error(`Expected ${code}, got ${error.code}: ${error.message}`);
    }
    return;
  }
  throw new Error(`Expected approval rejection ${code}, but the action succeeded.`);
}

function shellRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    toolName: "shell",
    args: { command: "npm test", cwd: "/tmp/lc4-ws" },
    readOnly: false,
    dangerous: true,
    workspaceDir: "/tmp/lc4-ws",
    sessionId: "chat-1",
    ...overrides,
  };
}

export function register(th: TestHarness): void {
  th.test("command approvals consume the exact tool, arguments, workspace and session", async () => {
    const ctx = await makeStore();
    try {
      const issued = ctx.store.issue({
        toolName: "shell",
        args: { command: "npm test", cwd: "/tmp/lc4-ws", approvalId: "transport-id" },
        workspaceDir: "/tmp/lc4-ws",
        sessionId: "chat-1",
        risk: "dangerous",
      });

      const consumed = ctx.store.consume({
        token: issued.token,
        toolName: "shell",
        args: { command: "npm test", cwd: "/tmp/lc4-ws", approvalId: "transport-id" },
        workspaceDir: "/tmp/lc4-ws",
        sessionId: "chat-1",
        risk: "dangerous",
      });

      if (consumed.approvalId !== issued.approval.id) throw new Error("approval id mismatch");
      if (consumed.uses !== 1) throw new Error("expected first use");

      await expectApprovalCode(
        () =>
          ctx.store.consume({
            token: issued.token,
            toolName: "shell",
            args: { command: "npm test", cwd: "/tmp/lc4-ws" },
            workspaceDir: "/tmp/lc4-ws",
            sessionId: "chat-1",
            risk: "dangerous",
          }),
        "COMMAND_APPROVAL_EXHAUSTED",
      );
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("command approvals reject changed arguments and binding context", async () => {
    const ctx = await makeStore();
    try {
      const issued = ctx.store.issue({
        toolName: "shell",
        args: { command: "npm test" },
        workspaceDir: "/tmp/lc4-ws",
        sessionId: "chat-1",
        risk: "dangerous",
        maxUses: 3,
      });
      const base = {
        token: issued.token,
        toolName: "shell",
        args: { command: "npm test" },
        workspaceDir: "/tmp/lc4-ws",
        sessionId: "chat-1",
        risk: "dangerous" as const,
      };

      await expectApprovalCode(
        () => ctx.store.consume({ ...base, args: { command: "npm run build" } }),
        "COMMAND_APPROVAL_ARGS_MISMATCH",
      );
      await expectApprovalCode(
        () => ctx.store.consume({ ...base, toolName: "write_file" }),
        "COMMAND_APPROVAL_TOOL_MISMATCH",
      );
      await expectApprovalCode(
        () => ctx.store.consume({ ...base, workspaceDir: "/tmp/other-ws" }),
        "COMMAND_APPROVAL_WORKSPACE_MISMATCH",
      );
      await expectApprovalCode(
        () => ctx.store.consume({ ...base, sessionId: "chat-2" }),
        "COMMAND_APPROVAL_SESSION_MISMATCH",
      );
      await expectApprovalCode(
        () => ctx.store.consume({ ...base, risk: "read" }),
        "COMMAND_APPROVAL_RISK_MISMATCH",
      );
      if (issued.approval.uses !== 0) throw new Error("failed checks must not consume a token");
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("command approvals expire and honor use limits", async () => {
    const ctx = await makeStore();
    try {
      const expired = ctx.store.issue({
        toolName: "shell",
        args: { command: "echo expired" },
        expiresInMs: 1000,
        now: 1_000,
      });
      await expectApprovalCode(
        () =>
          ctx.store.consume({
            token: expired.token,
            toolName: "shell",
            args: { command: "echo expired" },
            now: 2_001,
          }),
        "COMMAND_APPROVAL_EXPIRED",
      );

      const limited = ctx.store.issue({
        toolName: "shell",
        args: { command: "echo limited" },
        maxUses: 2,
      });
      const first = ctx.store.consume({
        token: limited.token,
        toolName: "shell",
        args: { command: "echo limited" },
      });
      const second = ctx.store.consume({
        token: limited.token,
        toolName: "shell",
        args: { command: "echo limited" },
      });
      if (first.uses !== 1 || second.uses !== 2) throw new Error("unexpected use count");
      await expectApprovalCode(
        () =>
          ctx.store.consume({
            token: limited.token,
            toolName: "shell",
            args: { command: "echo limited" },
          }),
        "COMMAND_APPROVAL_EXHAUSTED",
      );
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("approval metadata is excluded from argument fingerprints and persisted hashes only", async () => {
    const ctx = await makeStore();
    try {
      const digestA = argsDigest({
        command: "npm test",
        approvalToken: "raw-token",
        approvalId: "id-1",
      });
      const digestB = argsDigest({ command: "npm test" });
      if (digestA !== digestB) throw new Error("approval transport metadata changed args digest");

      const issued = ctx.store.issue({
        toolName: "shell",
        args: { command: "npm test" },
        summary: "Run tests",
      });
      const file = await readFile(ctx.file, "utf8");
      if (file.includes(issued.token)) throw new Error("raw approval token was persisted");
      if (!file.includes(issued.approval.tokenHash)) throw new Error("token hash was not persisted");
      if (file.includes("Run tests") === false) throw new Error("summary was not persisted");

      const reloaded = new CommandApprovalStore({ filePath: ctx.file });
      const consumed = reloaded.consume({
        token: issued.token,
        toolName: "shell",
        args: { command: "npm test" },
      });
      if (consumed.approvalId !== issued.approval.id) {
        throw new Error("approval did not survive reload");
      }
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("PermissionEngine accepts a valid bound token and rejects invalid tokens without a prompter", async () => {
    const ctx = await makeStore();
    try {
      const issued = ctx.store.issue({
        toolName: "shell",
        args: shellRequest().args,
        workspaceDir: "/tmp/lc4-ws",
        sessionId: "chat-1",
        risk: "dangerous",
      });
      const engine = new PermissionEngine({
        defaultAction: "ask",
        approvalStore: ctx.store,
      });

      const allowed = await engine.check(
        shellRequest({ approvalToken: issued.token, approvalId: issued.approval.id }),
      );
      if (!allowed.allowed || allowed.approvalId !== issued.approval.id) {
        throw new Error(`valid token was not accepted: ${JSON.stringify(allowed)}`);
      }

      const invalid = await engine.check(shellRequest({ approvalToken: "lcap_wrong" }));
      if (invalid.allowed) throw new Error("invalid token was allowed without a prompter");
      if (!/unknown|expired|mismatch|failed/i.test(invalid.reason ?? "")) {
        throw new Error(`unexpected rejection reason: ${invalid.reason}`);
      }
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("PermissionEngine does not let an approval token override an explicit deny or unknown store", async () => {
    const ctx = await makeStore();
    try {
      const issued = ctx.store.issue({
        toolName: "shell",
        args: shellRequest().args,
        workspaceDir: "/tmp/lc4-ws",
        sessionId: "chat-1",
        risk: "dangerous",
      });
      const denying = new PermissionEngine({
        defaultAction: "ask",
        approvalStore: ctx.store,
        rules: [{ tool: "shell", action: "deny", reason: "blocked by policy" }],
      });
      const denied = await denying.check(shellRequest({ approvalToken: issued.token }));
      if (denied.allowed || denied.reason !== "blocked by policy") {
        throw new Error(`explicit deny was overridden: ${JSON.stringify(denied)}`);
      }

      const noStore = new PermissionEngine({ defaultAction: "ask" });
      const unverifiable = await noStore.check(
        shellRequest({ approvalToken: issued.token }),
      );
      if (unverifiable.allowed) throw new Error("token accepted without a verification store");
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("an invalid token can be replaced by an interactive approval when a prompter exists", async () => {
    const ctx = await makeStore();
    try {
      const engine = new PermissionEngine({
        defaultAction: "ask",
        approvalStore: ctx.store,
        prompter: async () => ({ allowed: true, reason: "interactive fresh approval" }),
      });
      const result = await engine.check(shellRequest({ approvalToken: "lcap_expired" }));
      if (!result.allowed || result.approvalId) {
        throw new Error(`fresh interactive approval did not run: ${JSON.stringify(result)}`);
      }
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("command approval HTTP API issues, lists, revokes and validates requests", async () => {
    const ctx = await makeStore();
    try {
      const call = async (
        method: "GET" | "POST",
        route: string,
        body?: unknown,
      ): Promise<{ status: number; body: any }> => {
        const req = {
          method,
          url: route,
        } as unknown as import("node:http").IncomingMessage;
        const res: any = { statusCode: 0, body: undefined };
        const handled = await handleCommandApprovalRoutes(
          req,
          res as import("node:http").ServerResponse,
          new URL(`http://127.0.0.1${route}`),
          {
            workspaceDir: ctx.dir,
            approvalStore: ctx.store,
            sendJson: (response: any, status: number, payload: unknown) => {
              response.statusCode = status;
              response.body = payload;
            },
            readJsonBody: (async () => body) as unknown as <T>(
              req: import("node:http").IncomingMessage,
            ) => Promise<T>,
          },
        );
        if (!handled) throw new Error(`route was not handled: ${route}`);
        return { status: res.statusCode, body: res.body };
      };

      const issued = await call("POST", "/api/command-approvals/issue", {
        toolName: "shell",
        args: { command: "npm test" },
        sessionId: "chat-http",
        risk: "dangerous",
        summary: "Run tests",
      });
      if (issued.status !== 201 || typeof issued.body.token !== "string") {
        throw new Error(`issue failed: ${JSON.stringify(issued)}`);
      }
      if (issued.body.approval?.argsHash === undefined) {
        throw new Error("expected argument digest in approval record");
      }

      const list = await call("GET", "/api/command-approvals?limit=10");
      if (list.status !== 200 || list.body.count !== 1) {
        throw new Error(`list failed: ${JSON.stringify(list)}`);
      }
      if (JSON.stringify(list.body).includes(issued.body.token)) {
        throw new Error("raw token was returned by list endpoint");
      }

      const revoked = await call("POST", "/api/command-approvals/revoke", {
        approvalId: issued.body.approval.id,
      });
      if (revoked.status !== 200 || revoked.body.approval.status !== "revoked") {
        throw new Error(`revoke failed: ${JSON.stringify(revoked)}`);
      }

      const invalid = await call("POST", "/api/command-approvals/issue", {
        toolName: "shell",
        args: "not-an-object",
      });
      if (invalid.status !== 400 || invalid.body.code !== "COMMAND_APPROVAL_INVALID_REQUEST") {
        throw new Error(`validation failed: ${JSON.stringify(invalid)}`);
      }

      const autoIssued = await call("POST", "/api/command-approvals/issue", {
        toolName: "shell",
        args: { command: "curl https://api.example.com:8443/v1" },
        sessionId: "chat-auto-egress",
        risk: "network",
        autoEgressGrants: true,
      });
      if (
        autoIssued.status !== 201 ||
        autoIssued.body.egressGrantsCreated?.length !== 1 ||
        autoIssued.body.approval?.egressGrantIds?.length !== 1
      ) {
        throw new Error(`automatic egress approval failed: ${JSON.stringify(autoIssued)}`);
      }

      const consumed = ctx.store.consume({
        token: autoIssued.body.token,
        toolName: "shell",
        args: { command: "curl https://api.example.com:8443/v1" },
        workspaceDir: ctx.dir,
        sessionId: "chat-auto-egress",
        activeEgressGrantIds: autoIssued.body.approval.egressGrantIds,
        risk: "network",
      });
      if (!consumed.approvalId) throw new Error("egress-bound approval was not consumed");

      const reused = await call("POST", "/api/command-approvals/issue", {
        toolName: "shell",
        args: { command: "curl https://api.example.com:8443/v2" },
        sessionId: "chat-auto-egress",
        risk: "network",
        autoEgressGrants: true,
      });
      if (
        reused.status !== 201 ||
        reused.body.egressGrantsCreated?.length !== 0 ||
        reused.body.approval?.egressGrantIds?.[0] !==
          autoIssued.body.approval.egressGrantIds[0]
      ) {
        throw new Error(`existing egress grant was not reused: ${JSON.stringify(reused)}`);
      }
    } finally {
      await ctx.cleanup();
    }
  });

  th.test("approvals remain bound to active filesystem grants and sensitive capabilities", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-grants-"));
    const approvalFile = path.join(dir, "approvals.json");
    const approvalStore = new CommandApprovalStore({ filePath: approvalFile });
    const grants = new ChatFilesystemPolicyStore(dir);
    try {
      const writeGrant = grants.issue({
        sessionId: "chat-grants",
        roots: [dir],
        mode: "write",
        sensitiveAccess: ["files"],
      });
      const issue = approvalStore.issue({
        toolName: "write_file",
        args: { path: "report.md", content: "ok" },
        workspaceDir: dir,
        sessionId: "chat-grants",
        filesystemGrantIds: [writeGrant.id],
        sensitiveAccess: ["files"],
      });

      const consumed = approvalStore.consume({
        token: issue.token,
        toolName: "write_file",
        args: { path: "report.md", content: "ok" },
        workspaceDir: dir,
        sessionId: "chat-grants",
        activeFilesystemGrantIds: grants.grantIdsFor("chat-grants", "write"),
        activeSensitiveAccess: grants.sensitiveKindsFor("chat-grants"),
      });
      if (consumed.approvalId !== issue.approval.id) {
        throw new Error("active grant-bound approval was rejected");
      }

      const revokedIssue = approvalStore.issue({
        toolName: "write_file",
        args: { path: "second.md", content: "ok" },
        workspaceDir: dir,
        sessionId: "chat-grants",
        filesystemGrantIds: [writeGrant.id],
      });
      grants.revoke(writeGrant.id);
      await expectApprovalCode(
        () =>
          approvalStore.consume({
            token: revokedIssue.token,
            toolName: "write_file",
            args: { path: "second.md", content: "ok" },
            workspaceDir: dir,
            sessionId: "chat-grants",
            activeFilesystemGrantIds: grants.grantIdsFor("chat-grants", "write"),
            activeSensitiveAccess: grants.sensitiveKindsFor("chat-grants"),
          }),
        "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH",
      );

      const shellOnlyGrant = grants.issue({
        sessionId: "chat-sensitive",
        roots: [dir],
        mode: "write",
        sensitiveAccess: ["shell"],
      });
      const sensitiveIssue = approvalStore.issue({
        toolName: "run_shell",
        args: { command: "cat .env" },
        workspaceDir: dir,
        sessionId: "chat-sensitive",
        filesystemGrantIds: [shellOnlyGrant.id],
        sensitiveAccess: ["files"],
      });
      await expectApprovalCode(
        () =>
          approvalStore.consume({
            token: sensitiveIssue.token,
            toolName: "run_shell",
            args: { command: "cat .env" },
            workspaceDir: dir,
            sessionId: "chat-sensitive",
            activeFilesystemGrantIds: grants.grantIdsFor("chat-sensitive", "write"),
            activeSensitiveAccess: grants.sensitiveKindsFor("chat-sensitive"),
          }),
        "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("approvals remain bound to active egress grants", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-egress-"));
    try {
      const approvals = new CommandApprovalStore({ filePath: path.join(dir, "approvals.json") });
      const egress = new EgressGrantStore(dir);
      const grant = egress.issue({
        sessionId: "chat-egress",
        domains: ["api.example.com"],
      });
      const issued = approvals.issue({
        toolName: "fetch_url",
        args: { url: "https://api.example.com/v1" },
        workspaceDir: dir,
        sessionId: "chat-egress",
        risk: "network",
        egressGrantIds: [grant.id],
      });

      const consumed = approvals.consume({
        token: issued.token,
        toolName: "fetch_url",
        args: { url: "https://api.example.com/v1" },
        workspaceDir: dir,
        sessionId: "chat-egress",
        risk: "network",
        activeEgressGrantIds: egress.grantIdsForCall("chat-egress", {
          url: "https://api.example.com/v1",
        }),
      });
      if (consumed.approvalId !== issued.approval.id) throw new Error("egress approval was not consumed");

      const revokedIssue = approvals.issue({
        toolName: "fetch_url",
        args: { url: "https://api.example.com/v2" },
        workspaceDir: dir,
        sessionId: "chat-egress",
        risk: "network",
        egressGrantIds: [grant.id],
      });
      egress.revoke(grant.id);
      await expectApprovalCode(
        () =>
          approvals.consume({
            token: revokedIssue.token,
            toolName: "fetch_url",
            args: { url: "https://api.example.com/v2" },
            workspaceDir: dir,
            sessionId: "chat-egress",
            risk: "network",
            activeEgressGrantIds: egress.grantIdsForCall("chat-egress", {
              url: "https://api.example.com/v2",
            }),
          }),
        "COMMAND_APPROVAL_EGRESS_GRANT_REVOKED",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("approval HTTP issue validates grant ownership and sensitive capabilities", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-http-grants-"));
    const approvalStore = new CommandApprovalStore({
      filePath: path.join(dir, "approvals.json"),
    });
    const grants = new ChatFilesystemPolicyStore(dir);
    const grant = grants.issue({
      sessionId: "chat-http-grants",
      roots: [dir],
      mode: "write",
      sensitiveAccess: ["files"],
    });

    try {
      const call = async (body: unknown) => {
        const req = { method: "POST", url: "/api/command-approvals/issue" } as unknown as import("node:http").IncomingMessage;
        const res: any = { statusCode: 0, body: undefined };
        const handled = await handleCommandApprovalRoutes(
          req,
          res as import("node:http").ServerResponse,
          new URL("http://127.0.0.1/api/command-approvals/issue"),
          {
            workspaceDir: dir,
            approvalStore,
            grantStore: grants,
            sendJson: (response: any, status: number, payload: unknown) => {
              response.statusCode = status;
              response.body = payload;
            },
            readJsonBody: (async () => body) as unknown as <T>(
              request: import("node:http").IncomingMessage,
            ) => Promise<T>,
          },
        );
        if (!handled) throw new Error("route was not handled");
        return { status: res.statusCode, body: res.body };
      };

      const missing = await call({
        toolName: "run_shell",
        args: { command: "npm test" },
        sessionId: "chat-http-grants",
        filesystemGrantIds: ["fsr_missing"],
      });
      if (missing.status !== 409 || missing.body.code !== "COMMAND_APPROVAL_GRANT_SCOPE_MISMATCH") {
        throw new Error(`missing grant status wrong: ${JSON.stringify(missing)}`);
      }

      const wrongKind = await call({
        toolName: "run_shell",
        args: { command: "cat .env" },
        sessionId: "chat-http-grants",
        filesystemGrantIds: [grant.id],
        sensitiveAccess: ["shell"],
      });
      if (
        wrongKind.status !== 409 ||
        wrongKind.body.code !== "COMMAND_APPROVAL_SENSITIVE_SCOPE_MISMATCH"
      ) {
        throw new Error(`sensitive validation wrong: ${JSON.stringify(wrongKind)}`);
      }

      const valid = await call({
        toolName: "write_file",
        args: { path: "ok.txt", content: "ok" },
        sessionId: "chat-http-grants",
        filesystemGrantIds: [grant.id],
        sensitiveAccess: ["files"],
      });
      if (valid.status !== 201 || typeof valid.body.token !== "string") {
        throw new Error(`valid bound approval failed: ${JSON.stringify(valid)}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
