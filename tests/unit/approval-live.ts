import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * The last claim in the approval story that rested on a unit test: a token issued
 * by the *running dashboard* being spent by a *different process*, over real HTTP
 * and through the store file both of them resolve by default.
 *
 * Everything here is real: a `harness ui` child process serving the actual routes,
 * a real POST that issues an approval, a second OS process that runs an
 * AgentHarness turn and writes a file, a third process that replays the same token
 * and must be refused, and a revoke over HTTP that has to land before the next
 * attempt.
 *
 * Isolation: both children get HOME pointed at a temp directory, so
 * `defaultCommandApprovalFilePath()` resolves inside the sandbox and the user's own
 * `~/.lightcode4/command-approvals.json` is never touched.
 */

const REPO = process.cwd();

function freePort(): number {
  return 4300 + Math.floor(Math.random() * 400);
}

async function waitForServer(port: number, deadlineMs = 30_000): Promise<void> {
  const started = Date.now();
  let lastError = "no attempt";
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/command-approvals`);
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`dashboard did not answer on :${port} (${lastError})`);
}

async function post(port: number, route: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${route} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * A consumer process: the same pieces the CLI assembles (shared store file, an ask
 * engine with the store attached, builtin tools), one turn, one tool call carrying
 * the token. It prints the outcome so the assertion is about what really happened.
 */
function consumerScript(): string {
  return `
import { AgentHarness } from ${JSON.stringify(`${REPO}/src/agent/harness.ts`)};
import { MockProvider } from ${JSON.stringify(`${REPO}/src/agent/providers/mock.ts`)};
import { PermissionEngine } from ${JSON.stringify(`${REPO}/src/agent/permissions.ts`)};
import { CommandApprovalStore, defaultCommandApprovalFilePath } from ${JSON.stringify(`${REPO}/src/agent/command-approvals.ts`)};

const [ws, token, sessionId] = process.argv.slice(2);
const store = new CommandApprovalStore({ filePath: defaultCommandApprovalFilePath() });
const harness = new AgentHarness({
  provider: new MockProvider([
    { toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "proof.txt", content: "consumed by another process\\n", approvalToken: token } }] },
    { content: "done" },
  ]),
  workspaceDir: ws,
  sessionId,
  trigger: "user",
  // The default path an unattended-ish CLI run uses: ask, with the shared store.
  permissions: new PermissionEngine({ defaultAction: "ask", allowReadOnly: true }).useApprovalStore(store),
  approvalStore: store,
});
const result = await harness.run("write the proof file");
const record = result.toolRecords[0];
console.log(record && record.output.isError ? "DENIED " + record.output.content : "ALLOWED");
process.exit(0);
`;
}

async function runConsumer(scriptPath: string, ws: string, token: string, sessionId: string, home: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", scriptPath, ws, token, sessionId], {
    cwd: ws,
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function stop(child: ChildProcess | undefined) {
  if (child && child.exitCode === null) child.kill("SIGTERM");
}

export function register(th: TestHarness): void {
  th.test("live approvals: the dashboard issues, a separate process spends, a replay is refused", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lc4-live-approval-"));
    const ws = path.join(home, "ws");
    await mkdir(ws, { recursive: true });
    const scriptPath = path.join(home, "consumer.ts");
    await writeFile(scriptPath, consumerScript(), "utf8");

    const port = freePort();
    let server: ChildProcess | undefined;
    try {
      server = spawn(
        process.execPath,
        ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
        {
          cwd: ws,
          env: { ...process.env, HOME: home },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      // Keep the pipes drained or the child can block on a full buffer.
      server.stdout?.resume();
      server.stderr?.resume();
      await waitForServer(port);

      // The store the dashboard writes is the one both sides resolve by default.
      const first = await post(port, "/api/command-approvals/issue", {
        toolName: "write_file",
        args: { path: "proof.txt", content: "consumed by another process\n" },
        sessionId: "live-e2e",
        risk: "mutation",
      });
      const token = String(first.token);
      expect(token.startsWith("lcap_")).toBe(true);

      // A different OS process, sharing only the store file.
      const spent = await runConsumer(scriptPath, ws, token, "live-e2e", home);
      expect(spent.stderr.trim()).toBe("");
      expect(spent.stdout).toContain("ALLOWED");
      expect(existsSync(path.join(ws, "proof.txt"))).toBe(true);
      expect(await readFile(path.join(ws, "proof.txt"), "utf8")).toBe("consumed by another process\n");

      // Same token again: single use, so the second process is refused and the
      // file is untouched afterwards.
      const replay = await runConsumer(scriptPath, ws, token, "live-e2e", home);
      expect(replay.stdout).toContain("DENIED");
      // Refused means refused: the file the second process tried to write is the
      // one from the first, unchanged.
      expect(await readFile(path.join(ws, "proof.txt"), "utf8")).toBe("consumed by another process\n");

      // A fresh approval, revoked over HTTP before it is ever spent.
      const second = await post(port, "/api/command-approvals/issue", {
        toolName: "write_file",
        args: { path: "revoked.txt", content: "never\n" },
        sessionId: "live-e2e",
        risk: "mutation",
      });
      const revokeToken = String(second.token);
      const approvalId = String((second.approval as { id: string }).id);
      await post(port, "/api/command-approvals/revoke", { approvalId });

      const revoked = await runConsumer(scriptPath, ws, revokeToken, "live-e2e", home);
      expect(revoked.stdout).toContain("DENIED");
    } finally {
      stop(server);
      await new Promise((r) => setTimeout(r, 300));
      await rm(home, { recursive: true, force: true });
    }
  });
}
