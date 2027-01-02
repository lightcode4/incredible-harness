import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { APP_VERSION } from "../../src/agent/version.ts";
import { RunLog, formatLogLine, parseLogLine, redactSecrets } from "../../src/agent/run-log.ts";
import { shellTool } from "../../src/agent/tools/builtins.ts";
import type { ToolContext } from "../../src/agent/types.ts";

/**
 * FR-H05 · Diagnostics.
 *
 * T-H05: "Force a failing tool step: the transcript shows its exit code and
 * duration, and the log line for it contains the app version."
 *
 * The failing step here is a real `sh -c 'exit 3'` through the real shell tool,
 * which is the same code path the agent uses. Two things are then checked against
 * what actually landed: the result carries exit code and duration (what the
 * transcript prints), and the line on disk carries the version. A secret in the
 * command must not reach the file — a log that records `Authorization: Bearer …`
 * is a leak with a timestamp.
 */

function context(workspace: string): ToolContext {
  return { workspaceDir: workspace, sessionId: "chat-diag", depth: 0 };
}

export function register(th: TestHarness): void {
  th.test("diagnostics: every log line carries the build that wrote it, and credentials never do", async () => {
    const line = formatLogLine({
      ts: "2027-01-02T00:00:00.000Z",
      level: "WARN",
      event: "tool.shell",
      fields: { exitCode: 3, durationMs: 12, command: 'curl -H "Authorization: Bearer abcdef1234567890" https://x/y?token=s3cr3t' },
    });
    // Version sits in a fixed position, so a reader can group lines by build.
    expect(line.startsWith(`2027-01-02T00:00:00.000Z v${APP_VERSION} WARN tool.shell`)).toBe(true);
    expect(line).toContain("Bearer [redacted]");
    expect(line.includes("abcdef1234567890")).toBe(false);
    expect(line).toContain("token=[redacted]");
    expect(line).toContain("exitCode=3");

    // Every secret shape the app actually handles.
    expect(redactSecrets("sk-live-0123456789abcdefgh")).toBe("sk-[redacted]");
    expect(redactSecrets("ghp_0123456789abcdefghijklmnopqrstuvwx")).toBe("gh[redacted]");
    expect(redactSecrets("x-api-key: lc4_0123456789abcdef0123")).toContain("[redacted]");
    // Ordinary text is not mangled by the redactor.
    expect(redactSecrets("ran 3 tests in 12ms at exit 0")).toBe("ran 3 tests in 12ms at exit 0");

    // A parsed line round-trips its version and event.
    const parsed = parseLogLine(line);
    expect(parsed.version).toBe(APP_VERSION);
    expect(parsed.event).toBe("tool.shell");
    expect(String(parsed.fields.exitCode)).toBe("3");
  });

  th.test("diagnostics: a failing step is logged with its exit code and duration, and the secret in it is not", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-runlog-"));
    try {
      const result = await shellTool.execute(
        // The token is real-looking on purpose: it must not survive into the file.
        { command: 'printf "handing over\\n"; exit 3 # token=abcdef0123456789' },
        context(dir),
      );
      const metadata = (result.metadata ?? {}) as { exitCode?: number; durationMs?: number };
      // What the transcript prints.
      expect(metadata.exitCode).toBe(3);
      expect(typeof metadata.durationMs).toBe("number");
      expect(Number(metadata.durationMs) >= 0).toBe(true);

      const raw = await readFile(path.join(dir, ".harness", "logs", "harness.log"), "utf8");
      const lines = raw.split("\n").filter(Boolean);
      expect(lines.length).toBe(1);
      expect(/^\d{4}-\d{2}-\d{2}T/.test(lines[0])).toBe(true);
      // The version, on the line itself.
      expect(lines[0]).toContain(`v${APP_VERSION}`);
      expect(lines[0]).toContain("tool.shell");
      expect(lines[0]).toContain("exitCode=3");
      expect(lines[0]).toMatch(/durationMs=\d+/);
      expect(lines[0].includes("abcdef0123456789")).toBe(false);
      expect(lines[0]).toContain("token=[redacted]");
      expect(lines[0]).toContain("WARN");

      // A successful step is INFO, not WARN, and appends rather than replaces.
      const ok = await shellTool.execute({ command: "printf ok" }, context(dir));
      expect((ok.metadata as { exitCode?: number }).exitCode).toBe(0);
      const after = (await readFile(path.join(dir, ".harness", "logs", "harness.log"), "utf8")).split("\n").filter(Boolean);
      expect(after.length).toBe(2);
      expect(after[1]).toContain("INFO");
      expect(after[0].includes("exitCode=3")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("diagnostics: the log is append-only across restarts, tailable, and capped by whole lines", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-runlog-cap-"));
    try {
      const first = new RunLog({ dir });
      first.append("INFO", "app.start", { build: APP_VERSION });
      first.append("WARN", "tool.shell", { exitCode: 2, command: "false" });

      // A second instance is what a restart looks like: it must not truncate.
      const second = new RunLog({ dir });
      second.append("INFO", "app.start", { build: APP_VERSION });
      const tail = second.tail(3).map((l) => l.text);
      expect(tail.length).toBe(3);
      expect(tail[2]).toContain("app.start");
      // Every line, including the ones from the earlier instance.
      expect(tail.every((l) => l.includes(`v${APP_VERSION}`))).toBe(true);

      // Cap: only whole lines are dropped, and the marker says how many.
      const small = new RunLog({ dir: path.join(dir, "small"), maxBytes: 400 });
      for (let i = 0; i < 40; i++) small.append("INFO", "step.tick", { i, note: "x".repeat(20) });
      const raw = (await readFile(small.file, "utf8")).split("\n").filter(Boolean);
      expect(raw.length < 40).toBe(true);
      expect(raw[0]).toContain("log.capped");
      expect(raw[0]).toContain(`v${APP_VERSION}`);
      // No half line survived the rewrite.
      expect(raw.every((l) => /v\S+\s+(DEBUG|INFO|WARN|ERROR)\s+/.test(l))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("diagnostics: over HTTP the T-H05 arc holds — the tail carries the version and the panel reads it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-runlog-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await mkdir(path.join(ws, ".harness", "logs"), { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }), "utf8");
    // A log written by an older build, with a credential in it: reading it back
    // must still redact, because the reader is what people paste from.
    await writeFile(
      path.join(ws, ".harness", "logs", "harness.log"),
      [
        `2026-12-01T00:00:00.000Z v2026.11.3 WARN tool.shell exitCode=1 command="curl -H \\"Authorization: Bearer leakedtoken123456\\""`,
        `2026-12-01T00:00:01.000Z v${APP_VERSION} INFO app.start build=${APP_VERSION}`,
      ].join("\n") + "\n",
      "utf8",
    );
    const port = 41950 + Math.floor(Math.random() * 200);
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      ui = await startUi({ home, ws, port });
      const base = `http://127.0.0.1:${ui.port}`;
      const res = await fetch(`${base}/api/diagnostics/log?limit=10`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        version: string;
        count: number;
        versions: string[];
        lines: Array<{ version: string; event: string; text: string }>;
      };
      expect(body.version).toBe(APP_VERSION);
      expect(body.count).toBe(2);
      // Two builds wrote this file, and the response says so rather than hiding it.
      expect(body.versions.length).toBe(2);
      expect(body.lines[1].version).toBe(APP_VERSION);
      expect(body.lines[1].event).toBe("app.start");
      expect(body.lines[0].text).toContain("Bearer [redacted]");
      expect(body.lines[0].text.includes("leakedtoken123456")).toBe(false);

      // limit is clamped rather than trusted.
      const clamped = await fetch(`${base}/api/diagnostics/log?limit=99999`);
      const clampedBody = (await clamped.json()) as { count: number };
      expect(clampedBody.count).toBe(2);

      // The panel that shows it is in the page that ships.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("stLogTailBtn");
      expect(page).toContain("/api/diagnostics/log?limit=60");
      expect(page).toContain("Run log");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess; port: number }> {
  const env = { ...process.env, HOME: options.home, XDG_DATA_HOME: path.join(options.home, ".local", "share"), LC4_TEST_MODE: "1" };
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(options.port), "--workspace", options.ws],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  proc.stdout?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  proc.stderr?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  const start = Date.now();
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`ui exited early (${proc.exitCode}): ${log.slice(-800)}`);
    try {
      const res = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`, { signal: AbortSignal.timeout(900) });
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - start > 40_000) throw new Error(`ui did not become ready: ${log.slice(-800)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  const exited = new Promise<void>((resolve) => ui.proc.once("exit", () => resolve()));
  ui.proc.kill("SIGTERM");
  const timer = setTimeout(() => ui.proc.kill("SIGKILL"), 4_000);
  await exited;
  clearTimeout(timer);
}
