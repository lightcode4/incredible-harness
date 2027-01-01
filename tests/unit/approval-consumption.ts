import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CommandApprovalStore,
  type CommandApprovalAuditEvent,
} from "../../src/agent/command-approvals.ts";
import { PermissionEngine } from "../../src/agent/permissions.ts";
import { AgentHarness } from "../../src/agent/harness.ts";
import { MockProvider } from "../../src/agent/providers/mock.ts";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * Approval consumption in a live turn.
 *
 * Everything else in the security suites proves that a profile *denies*. This
 * proves the opposite direction: an approval the user granted is actually
 * spendable — once, on the exact call it was bound to, by the process that
 * needs it — and cannot be replayed, retargeted, or spent by a sibling process's
 * stale view of the store.
 */

const CALL = { path: "written.txt", content: "approved\n" };

function binding(workspaceDir: string, sessionId: string, args: Record<string, unknown> = CALL) {
  return {
    toolName: "write_file",
    args,
    workspaceDir,
    sessionId,
    risk: "mutation" as const,
  };
}

/** A harness that asks, has no interactive prompter, and can only allow via token. */
function harnessFor(
  workspaceDir: string,
  store: CommandApprovalStore,
  turns: Array<{ content: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }> }>,
  sessionId = "live-approval",
): AgentHarness {
  return new AgentHarness({
    provider: new MockProvider(turns),
    workspaceDir,
    sessionId,
    trigger: "user",
    approvalStore: store,
    permissions: new PermissionEngine({ defaultAction: "ask", allowReadOnly: true }),
  });
}

export function register(th: TestHarness): void {
  th.test("approvals: a token is consumed once, by the exact call it was bound to", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-live-"));
    const file = path.join(ws, ".approvals.json");
    const events: CommandApprovalAuditEvent[] = [];
    try {
      const store = new CommandApprovalStore({ filePath: file, audit: (e) => events.push(e) });
      const issued = store.issue(binding(ws, "live-approval"));

      const harness = harnessFor(ws, store, [
        {
          content: "writing",
          toolCalls: [{ id: "c1", name: "write_file", arguments: { ...CALL, approvalToken: issued.token } }],
        },
        { content: "done" },
      ]);
      await harness.run("write the file");

      expect(existsSync(path.join(ws, CALL.path))).toBe(true);
      const records = store.list();
      const record = records.find((r) => r.id === issued.approval.id)!;
      expect(record.uses).toBe(1);
      expect(record.status).toBe("consumed");
      expect(events.some((e) => e.type === "consumed" && e.approvalId === issued.approval.id)).toBe(true);

      // Replay the same token against the same call in a second turn.
      const replay = harnessFor(ws, store, [
        {
          content: "again",
          toolCalls: [{ id: "c2", name: "write_file", arguments: { ...CALL, content: "replay\n", approvalToken: issued.token } }],
        },
        { content: "done" },
      ]);
      const reasons: string[] = [];
      for await (const event of replay.stream("replay the token")) {
        if (event.type === "permission_check" && !event.result.allowed) reasons.push(event.result.reason ?? "");
      }
      // Same arguments would also be refused; changing them proves it is the
      // token, and the binding check, that answers.
      expect(reasons.join(" ")).toContain("use limit");
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  th.test("approvals: a token issued by another process is consumable by this one", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-xproc-"));
    const file = path.join(ws, ".approvals.json");
    try {
      // The consumer's store is built first, exactly like an agent process that
      // was already running when the user clicked approve in the dashboard.
      const consumer = new CommandApprovalStore({ filePath: file });
      const dashboard = new CommandApprovalStore({ filePath: file });
      const issued = dashboard.issue(binding(ws, "xproc"));

      const harness = harnessFor(
        ws,
        consumer,
        [
          {
            content: "writing",
            toolCalls: [{ id: "c1", name: "write_file", arguments: { ...CALL, approvalToken: issued.token } }],
          },
          { content: "done" },
        ],
        "xproc",
      );
      await harness.run("write the file");

      expect(existsSync(path.join(ws, CALL.path))).toBe(true);
      // The consumer persisted the use, so the issuing side sees it too.
      const seen = dashboard.list().find((r) => r.id === issued.approval.id)!;
      expect(seen.uses).toBe(1);
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  th.test("approvals: a token minted for other arguments does not authorize this call", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-args-"));
    const file = path.join(ws, ".approvals.json");
    try {
      const store = new CommandApprovalStore({ filePath: file });
      const issued = store.issue(binding(ws, "args", { path: "other.txt", content: "other\n" }));

      const harness = harnessFor(
        ws,
        store,
        [
          {
            content: "writing",
            toolCalls: [{ id: "c1", name: "write_file", arguments: { ...CALL, approvalToken: issued.token } }],
          },
          { content: "done" },
        ],
        "args",
      );
      const reasons: string[] = [];
      for await (const event of harness.stream("write something else")) {
        if (event.type === "permission_check" && !event.result.allowed) reasons.push(event.result.reason ?? "");
      }

      expect(existsSync(path.join(ws, CALL.path))).toBe(false);
      expect(reasons.join(" ")).toContain("do not match approval");
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  th.test("approvals: an engine built without the store cannot honour a supplied token", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-nostore-"));
    const file = path.join(ws, ".approvals.json");
    try {
      const store = new CommandApprovalStore({ filePath: file });
      const issued = store.issue(binding(ws, "nostore"));

      const bare = new PermissionEngine({ defaultAction: "ask" });
      const refused = await bare.check({
        toolName: "write_file",
        args: CALL,
        readOnly: false,
        dangerous: false,
        workspaceDir: ws,
        sessionId: "nostore",
        approvalToken: issued.token,
      });
      expect(refused.allowed).toBe(false);
      expect(refused.reason ?? "").toContain("no verifiable approval store");

      // useApprovalStore is how a pre-built engine (the dashboard's ask engine)
      // becomes able to verify one; the same token then works, and only once.
      bare.useApprovalStore(store);
      const allowed = await bare.check({
        toolName: "write_file",
        args: CALL,
        readOnly: false,
        dangerous: false,
        workspaceDir: ws,
        sessionId: "nostore",
        approvalToken: issued.token,
      });
      expect(allowed.allowed).toBe(true);
      expect(allowed.approvalId).toBe(issued.approval.id);
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  th.test("approvals: the harness exposes one store and honours a legacy engine option", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-approval-wiring-"));
    try {
      // `permissionEngine` used to be silently ignored, which left subagents on
      // allow-all while their caller believed they were asking.
      const denyEngine = new PermissionEngine({ defaultAction: "deny", allowReadOnly: true });
      const viaAlias = new AgentHarness({
        provider: new MockProvider([
          {
            content: "write",
            toolCalls: [{ id: "c1", name: "write_file", arguments: CALL }],
          },
          { content: "done" },
        ]),
        workspaceDir: ws,
        sessionId: "alias",
        permissionEngine: denyEngine,
      });
      expect(viaAlias.permissions).toBe(denyEngine);
      expect(viaAlias.approvalStore instanceof CommandApprovalStore).toBe(true);

      const reasons: string[] = [];
      for await (const event of viaAlias.stream("write it")) {
        if (event.type === "permission_check" && !event.result.allowed) reasons.push(event.result.reason ?? "");
      }
      expect(existsSync(path.join(ws, CALL.path))).toBe(false);
      expect(reasons.length > 0).toBe(true);

      // A supplied store is the one the harness reports, so a caller can issue
      // against the same instance the turn will consult.
      const shared = new CommandApprovalStore();
      const withStore = new AgentHarness({
        provider: new MockProvider([{ content: "done" }]),
        workspaceDir: ws,
        sessionId: "shared",
        approvalStore: shared,
      });
      expect(withStore.approvalStore).toBe(shared);
      const persisted = await readFile(path.join(ws, "nothing-here.txt"), "utf8").catch(() => "");
      expect(persisted).toBe("");
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
}
