import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSubagentTool } from "../../src/agent/subagent.ts";
import { PermissionEngine, PermissionPresets } from "../../src/agent/permissions.ts";
import { MockProvider } from "../../src/agent/providers/mock.ts";
import { ToolRegistry } from "../../src/agent/tools/registry.ts";
import { createBuiltinTools } from "../../src/agent/tools/builtins.ts";
import { issueBreakGlass, revokeBreakGlass, activeProfileOr } from "../../src/agent/break-glass.ts";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * The real delegation path (`spawn_subagent`), not the vestigial SubagentManager.
 *
 * A writable child used to run on `PermissionPresets.allowAll()`, which meant the
 * parent's ask mode, its grants and its break-glass window all stopped mattering
 * one level down: the child could write and shell with no approval at all. These
 * assertions pin the child to the parent's engine.
 */

function tools(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(createBuiltinTools());
  return registry;
}

/** Child provider: one write, then a summary. */
function childProvider(target: string) {
  return new MockProvider([
    { content: "writing", toolCalls: [{ id: "c1", name: "write_file", arguments: { path: target, content: "child\n" } }] },
    { content: "done" },
  ]);
}

function spawnWith(ws: string, target: string, parentEngine?: PermissionEngine) {
  const registry = tools();
  const tool = createSubagentTool({
    parentTools: registry,
    createProvider: () => childProvider(target),
    getParentPermissions: () => parentEngine,
  });
  return tool.execute(
    { role: "coder", task: `write ${target}`, agentType: "general-purpose" },
    { workspaceDir: ws, sessionId: "parent-session", depth: 0, trigger: "user" },
  );
}

export function register(th: TestHarness): void {
  th.test("subagents: a writable child inherits the parent's ask mode and is denied without a prompt", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-sub-ask-"));
    try {
      // Control first: with an allow-all parent the same child does write, so a
      // denial below is caused by inheritance and not by a broken spawn.
      await spawnWith(ws, "allowed.txt", PermissionPresets.allowAll());
      expect(existsSync(path.join(ws, "allowed.txt"))).toBe(true);

      await spawnWith(ws, "denied.txt", new PermissionEngine({ defaultAction: "ask" }));
      expect(existsSync(path.join(ws, "denied.txt"))).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  th.test("subagents: a window without allowUnattended keeps the child denied at depth > 0", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-sub-window-"));
    try {
      await issueBreakGlass({ workspaceDir: ws, reason: "child scope test", approvalBypass: true });
      const narrow = await activeProfileOr(ws);
      const narrowEngine = new PermissionEngine({ autonomyProfile: narrow, defaultAction: "ask" });
      await spawnWith(ws, "narrow.txt", narrowEngine);
      expect(existsSync(path.join(ws, "narrow.txt"))).toBe(false);

      // The same window, issued for unattended work, does reach the child.
      await revokeBreakGlass(ws, { reason: "re-issue wider" });
      await issueBreakGlass({
        workspaceDir: ws,
        reason: "child scope test, unattended allowed",
        approvalBypass: true,
        allowUnattended: true,
      });
      const wide = await activeProfileOr(ws);
      const wideEngine = new PermissionEngine({ autonomyProfile: wide, defaultAction: "ask" });
      await spawnWith(ws, "wide.txt", wideEngine);
      expect(existsSync(path.join(ws, "wide.txt"))).toBe(true);
    } finally {
      await revokeBreakGlass(ws, { reason: "test cleanup" }).catch(() => undefined);
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  th.test("subagents: a read-only child stays read-only even under an allow-all parent", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-sub-ro-"));
    try {
      const registry = tools();
      const tool = createSubagentTool({
        parentTools: registry,
        createProvider: () =>
          new MockProvider([
            { content: "writing", toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "ro.txt", content: "x\n" } }] },
            { content: "done" },
          ]),
        getParentPermissions: () => PermissionPresets.allowAll(),
      });
      await tool.execute(
        { role: "explore", task: "inspect", readOnly: true },
        { workspaceDir: ws, sessionId: "parent-ro", depth: 0, trigger: "user" },
      );
      expect(existsSync(path.join(ws, "ro.txt"))).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
}
