import { strict as assert } from "node:assert";
import { sanitizeChatSlug, resolveContainedPath } from "../../src/agent/workspace-jail.ts";
import { ApprovalTokenStore, classifyToolRisk } from "../../src/agent/approval-tokens.ts";
import { scheduleToolBatch, truncateToolOutput } from "../../src/agent/tool-scheduler.ts";
import { isBlockedWindow, requiresExplicitClickApproval, createComputerControlBudget, checkComputerControlBudget } from "../../src/agent/computer-control-guard.ts";
import { buildSandboxedCommand } from "../../src/agent/os-sandbox.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

export function register(th: TestHarness): void {
  th.test("security runtime primitives", async () => {
// 1. Chat slug sanitization & workspace containment
assert.equal(sanitizeChatSlug("../../etc/passwd"), "etc_passwd");
assert.equal(sanitizeChatSlug("..."), "default_chat");

const okPath = resolveContainedPath("/tmp/ws-test", "src/app.ts");
assert.equal(okPath.ok, true);
const badTrav = resolveContainedPath("/tmp/ws-test", "../../etc/passwd");
assert.equal(badTrav.ok, false);
const badWin = resolveContainedPath("/tmp/ws-test", "C:C:\\Windows\\System32");
assert.equal(badWin.ok, false);
const badSsh = resolveContainedPath("/tmp/ws-test", ".ssh/id_rsa");
assert.equal(badSsh.ok, false);

// 2. Cryptographic one-time approval tokens
assert.equal(classifyToolRisk("read_file"), "read");
assert.equal(classifyToolRisk("run_shell"), "shell");
assert.equal(classifyToolRisk("delete_file"), "sensitive");

const store = new ApprovalTokenStore();
const tok = store.mint({ tool: "run_shell", args: { cmd: "ls" }, cwd: "/tmp/ws", chatId: "c1" });
assert.equal(store.consume({ token: tok.token, tool: "run_shell", args: { cmd: "rm -rf /" }, cwd: "/tmp/ws", chatId: "c1" }).ok, false);
assert.equal(store.consume({ token: tok.token, tool: "run_shell", args: { cmd: "ls" }, cwd: "/tmp/ws", chatId: "c1" }).ok, true);
// Single-use: second consume must fail
assert.equal(store.consume({ token: tok.token, tool: "run_shell", args: { cmd: "ls" }, cwd: "/tmp/ws", chatId: "c1" }).ok, false);

// 3. Parallel tool scheduler + head/tail output truncation
const order: string[] = [];
const res = await scheduleToolBatch(
  [
    { id: "1", name: "read_file", arguments: { path: "a.ts" } },
    { id: "2", name: "read_file", arguments: { path: "b.ts" } },
  ],
  async (c) => {
    order.push(c.id);
    if (c.id === "2") throw new Error("boom");
    return "ok";
  },
);
assert.equal(res[0]!.ok, true);
assert.equal(res[1]!.ok, false);

const big = "\x1b[31mHEAD_MARKER\x1b[0m" + "x".repeat(20_000) + "TAIL_STACKTRACE_END";
const trunc = truncateToolOutput(big, 1000);
assert.ok(trunc.includes("HEAD_MARKER"));
assert.ok(trunc.includes("TAIL_STACKTRACE_END"));
assert.ok(!trunc.includes("\x1b[31m"));

// 4. Computer-control safety guard
assert.equal(isBlockedWindow({ appName: "Terminal" }).blocked, true);
assert.equal(isBlockedWindow({ appName: "1Password" }).blocked, true);
assert.equal(isBlockedWindow({ appName: "LightCode4" }).blocked, true);
assert.equal(isBlockedWindow({ appName: "Safari", isPasswordFieldFocused: true }).blocked, true);
assert.equal(isBlockedWindow({ appName: "Safari", isElevated: true }).blocked, true);
assert.equal(isBlockedWindow({ appName: "Safari" }).blocked, false);
assert.equal(requiresExplicitClickApproval("click", "supervised"), true);
assert.equal(requiresExplicitClickApproval("click", "autonomous"), false);
assert.equal(requiresExplicitClickApproval("delete", "autonomous"), true);
const budget = createComputerControlBudget(2, 1000);
budget.stepsUsed = 2;
assert.equal(checkComputerControlBudget(budget).ok, false);

  });
}
