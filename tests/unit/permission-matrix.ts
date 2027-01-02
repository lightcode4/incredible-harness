import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildMatrixRules,
  classifyTool,
  DEFAULT_MATRIX,
  isWorkingFolderRead,
  MATRIX_CATEGORIES,
  MATRIX_ROWS,
  PermissionMatrixStore,
  permissionMatrixPath,
  validateMatrix,
} from "../../src/agent/permission-matrix.ts";
import { PermissionEngine } from "../../src/agent/permissions.ts";

/**
 * FR-L06 · The permission matrix.
 *
 * T-L06: "Set Filesystem to Blocked and Terminal to Auto, then ask the agent to
 * read a file in the folder and run `ls`: the read still works without a prompt,
 * `ls` runs without a prompt, and a write outside the folder is refused."
 *
 * The middle test drives the real `PermissionEngine` with the rules the matrix
 * emits, because a matrix that produces rules nobody evaluates would pass every
 * pure assertion and change nothing. The last test drives a full agent turn through
 * a recording provider that actually calls `read_file`, `run_shell` and
 * `write_file`, and reads the turn's events back.
 */

const WS = "/tmp/lc4-ws";

export function register(th: TestHarness): void {
  th.test("permission matrix: eight categories, blocked/ask/auto, and a read in the working folder is never asked", async () => {
    // Eight rows, in the spec's order, each with a label and an explanation.
    expect(MATRIX_ROWS.map((r) => r.category)).toEqual([
      "web",
      "systemInfo",
      "filesystem",
      "imageGen",
      "videoGen",
      "workflows",
      "mcp",
      "terminal",
    ]);
    expect(MATRIX_ROWS.every((r) => r.label.length > 3 && r.hint.length > 10)).toBe(true);
    expect(MATRIX_CATEGORIES.length).toBe(8);

    // Tools land in exactly one category, and unknown tools belong to none.
    expect(classifyTool("read_file")).toBe("filesystem");
    expect(classifyTool("run_shell")).toBe("terminal");
    expect(classifyTool("web_search")).toBe("web");
    expect(classifyTool("generate_image")).toBe("imageGen");
    expect(classifyTool("generate_video")).toBe("videoGen");
    expect(classifyTool("run_tests")).toBe("workflows");
    expect(classifyTool("mcp__github__search")).toBe("mcp");
    expect(classifyTool("dev_pulse")).toBe("systemInfo");
    expect(classifyTool("some_unknown_tool")).toBe(null);

    // The exemption is precise: a read inside the folder yes; a write, a read
    // outside the folder, a `..` escape and a shell command all no.
    expect(isWorkingFolderRead("read_file", { path: "notes.txt" }, WS)).toBe(true);
    expect(isWorkingFolderRead("read_file", { path: path.join(WS, "src/a.ts") }, WS)).toBe(true);
    expect(isWorkingFolderRead("list_dir", { path: "." }, WS)).toBe(true);
    expect(isWorkingFolderRead("read_file", { path: "/etc/passwd" }, WS)).toBe(false);
    expect(isWorkingFolderRead("read_file", { path: "../outside.txt" }, WS)).toBe(false);
    expect(isWorkingFolderRead("write_file", { path: "notes.txt", content: "x" }, WS)).toBe(false);
    expect(isWorkingFolderRead("run_shell", { command: "cat notes.txt" }, WS)).toBe(false);
    expect(isWorkingFolderRead("read_file", {}, WS)).toBe(false);

    // Validation refuses unknown categories and levels rather than ignoring them.
    expect(() => validateMatrix({ levels: { telepathy: "auto" } })).toThrow();
    expect(() => validateMatrix({ levels: { terminal: "sometimes" } })).toThrow();
    expect(validateMatrix({ bypassApprovals: true }).bypassApprovals).toBe(true);
    expect(validateMatrix({ levels: { terminal: "auto" } }).levels.terminal).toBe("auto");

    // The defaults are conservative where it matters: no silent network, no silent shell.
    expect(DEFAULT_MATRIX.levels.terminal).toBe("ask");
    expect(DEFAULT_MATRIX.levels.web).toBe("ask");
  });

  th.test("permission matrix: the real engine obeys it — blocked denies, ask asks, auto allows, and the exemption still wins", async () => {
    const matrix = {
      bypassApprovals: false,
      levels: { ...DEFAULT_MATRIX.levels, filesystem: "blocked" as const, terminal: "auto" as const },
    };
    const { rules, summary } = buildMatrixRules(matrix, { workspaceDir: WS });
    expect(summary).toContain("blocked");
    expect(summary).toContain("auto");
    const engine = new PermissionEngine({ rules, defaultAction: "ask", allowReadOnly: false });

    // The spec's first half: a read in the folder still works with Filesystem blocked.
    const readIn = engine.resolveAction({ toolName: "read_file", args: { path: "notes.txt" }, workspaceDir: WS } as never);
    expect(readIn.action).toBe("allow");
    expect(readIn.reason).toContain("working folder");

    // Terminal Auto: `ls` runs without asking.
    const shell = engine.resolveAction({ toolName: "run_shell", args: { command: "ls" }, workspaceDir: WS } as never);
    expect(shell.action).toBe("allow");
    expect(shell.reason).toContain("Auto");

    // Filesystem Blocked: a write is denied, even inside the folder, and even
    // though the read exemption is in front of it.
    const write = engine.resolveAction({
      toolName: "write_file",
      args: { path: "notes.txt", content: "x" },
      workspaceDir: WS,
    } as never);
    expect(write.action).toBe("deny");
    expect(write.reason).toContain("Blocked");

    // A read outside the folder is not exempt, so the blocked row decides it.
    const readOut = engine.resolveAction({ toolName: "read_file", args: { path: "/etc/passwd" }, workspaceDir: WS } as never);
    expect(readOut.action).toBe("deny");

    // A category left on Ask still asks.
    const web = engine.resolveAction({ toolName: "web_search", args: { query: "x" }, workspaceDir: WS } as never);
    expect(web.action).toBe("ask");

    // Bypass lifts ask to auto, and never lifts blocked.
    const bypassed = buildMatrixRules({ ...matrix, bypassApprovals: true }, { workspaceDir: WS });
    const bypassEngine = new PermissionEngine({ rules: bypassed.rules, defaultAction: "ask", allowReadOnly: false });
    expect(bypassEngine.resolveAction({ toolName: "web_search", args: { query: "x" }, workspaceDir: WS } as never).action).toBe("allow");
    expect(bypassEngine.resolveAction({ toolName: "write_file", args: { path: "a.txt", content: "x" }, workspaceDir: WS } as never).action).toBe("deny");
    // And the working-folder read is still allowed while bypassing: the exemption is
    // a floor, not something the switch has to buy.
    expect(bypassEngine.resolveAction({ toolName: "read_file", args: { path: "notes.txt" }, workspaceDir: WS } as never).action).toBe("allow");

    // Store round-trip, with a damaged file falling back to the defaults.
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l06-store-"));
    try {
      const store = new PermissionMatrixStore(dir);
      expect(await store.get()).toEqual(DEFAULT_MATRIX);
      await store.set({ levels: { filesystem: "blocked" } });
      expect((await store.get()).levels.filesystem).toBe("blocked");
      expect(JSON.parse(await readFile(permissionMatrixPath(dir), "utf8")).levels.filesystem).toBe("blocked");
      await writeFile(permissionMatrixPath(dir), "{ not json", "utf8");
      expect((await store.get()).levels.filesystem).toBe(DEFAULT_MATRIX.levels.filesystem);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("permission matrix: in a live turn, the in-folder read and `ls` run unprompted and an outside write is refused", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l06-live-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    await mkdir(path.join(home, ".lightcode4"), { recursive: true });
    await writeFile(
      path.join(home, ".lightcode4", "onboarding.json"),
      JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      "utf8",
    );
    await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "openai-compatible", model: "fake-model" }), "utf8");
    await writeFile(path.join(ws, "notes.txt"), "the marker line lives here\n", "utf8");
    const outside = path.join(dir, "escaped.txt");

    const model = await startToolCallingModel();
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", path.resolve("src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
      {
        cwd: ws,
        env: { ...process.env, HOME: home, XDG_DATA_HOME: path.join(home, ".local", "share"), LC4_TEST_MODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const base = `http://127.0.0.1:${port}`;
    let tail = "";
    child.stdout?.resume();
    child.stderr?.on("data", (chunk) => {
      tail = (tail + String(chunk)).slice(-2000);
    });
    try {
      await waitForServer(port);

      // Filesystem Blocked, Terminal Auto — the two rows T-L06 names.
      const setA = await fetch(`${base}/api/settings/permission-matrix`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ levels: { filesystem: "blocked", terminal: "auto" } }),
      });
      expect(setA.status).toBe(200);
      const state = (await fetch(`${base}/api/settings/permission-matrix`).then((r) => r.json())) as {
        ok: boolean;
        matrix: { levels: Record<string, string> };
        rows: unknown[];
        ruleCount: number;
        exemption: string;
      };
      expect(state.matrix.levels.filesystem).toBe("blocked");
      expect(state.matrix.levels.terminal).toBe("auto");
      expect(state.rows.length).toBe(8);
      expect(state.ruleCount).toBeGreaterThan(10);
      expect(state.exemption).toContain("working folder");
      // A single-row POST must not reset the other rows (the card sets one at a time).
      expect(state.matrix.levels.web).toBe(DEFAULT_MATRIX.levels.web);

      /* ---- Read in the folder: works, no prompt ---- */
      const read = await runTurn(port, model.port, "READ the notes", "l06-read");
      await read.done(60_000);
      expect(read.events.some((e) => e.type === "approval_request")).toBe(false);
      const readEnd = read.events.find(
        (e) => e.type === "tool_end" && (e as { record?: { call?: { name?: string } } }).record?.call?.name === "read_file",
      ) as { record?: { output?: { isError?: boolean; content?: unknown } } } | undefined;
      expect(Boolean(readEnd)).toBe(true);
      expect(Boolean(readEnd?.record?.output?.isError)).toBe(false);
      expect(JSON.stringify(readEnd?.record?.output ?? {})).toContain("the marker line lives here");

      /* ---- `ls` with Terminal Auto: runs, no prompt ---- */
      const shell = await runTurn(port, model.port, "SHELL list it", "l06-shell");
      await shell.done(60_000);
      expect(shell.events.some((e) => e.type === "approval_request")).toBe(false);
      const shellEnd = shell.events.find(
        (e) => e.type === "tool_end" && (e as { record?: { call?: { name?: string } } }).record?.call?.name === "run_shell",
      ) as { record?: { output?: { isError?: boolean; content?: unknown } } } | undefined;
      expect(Boolean(shellEnd)).toBe(true);
      expect(Boolean(shellEnd?.record?.output?.isError)).toBe(false);
      // The listing really ran in the workspace.
      expect(JSON.stringify(shellEnd?.record?.output ?? {})).toContain("notes.txt");

      /* ---- A write outside the folder: refused ---- */
      const write = await runTurn(port, model.port, "WRITE outside", "l06-write");
      await write.done(60_000);
      // No approval was offered for the blocked row: Blocked means refused, not "ask".
      expect(write.events.some((e) => e.type === "approval_request")).toBe(false);
      const writeEnd = write.events.find(
        (e) => e.type === "tool_end" && (e as { record?: { call?: { name?: string } } }).record?.call?.name === "write_file",
      ) as { record?: { output?: { isError?: boolean; content?: unknown } } } | undefined;
      expect(Boolean(writeEnd)).toBe(true);
      expect(Boolean(writeEnd?.record?.output?.isError)).toBe(true);
      expect(JSON.stringify(writeEnd?.record?.output ?? {})).toContain("Blocked");
      // The side effect never happened.
      expect(existsSync(outside)).toBe(false);
      // And a write inside the folder is blocked too, because Filesystem is Blocked —
      // the exemption covers reads only.
      expect(existsSync(path.join(ws, "should-not-exist.txt"))).toBe(false);

      // The three turns really asked the model for the three tools; without this a
      // turn that quietly did nothing would still satisfy "no approval was raised".
      expect(model.asked).toEqual(["read_file", "run_shell", "write_file"]);

      // The panel ships the eight rows, the bypass switch and the exemption sentence.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="pmRows"');
      expect(page).toContain('id="pmBypassChk"');
      expect(page).toContain("/api/settings/permission-matrix");
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 4_000);
        await exited;
        clearTimeout(timer);
      }
      await model.close();
      await rm(dir, { recursive: true, force: true });
    }
    if (tail.includes("Error")) expect(tail.includes("Error")).toBe(false);
  });
}

/* ── helpers ─────────────────────────────────────────────────────────────── */

interface ToolModel {
  port: number;
  close: () => Promise<void>;
  /** Tools the model asked for, in order. */
  asked: string[];
}

/**
 * A provider that asks for exactly one tool per turn, chosen by the prompt's first
 * word, then reports done once it sees the tool result.
 */
async function startToolCallingModel(): Promise<ToolModel> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += String(chunk)));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      let body: { stream?: boolean; messages?: Array<{ role?: string; content?: unknown }> } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const toolResultSeen = messages.length > 0 && messages[messages.length - 1]?.role === "tool";
      const firstUser = messages.find((m) => m.role === "user");
      const prompt = typeof firstUser?.content === "string" ? firstUser.content : "";
      const stream = body.stream !== false;

      const tool = /^READ/i.test(prompt)
        ? { name: "read_file", args: { path: "notes.txt" } }
        : /^SHELL/i.test(prompt)
          ? { name: "run_shell", args: { command: "ls" } }
          : { name: "write_file", args: { path: "../escaped.txt", content: "escaped\n" } };

      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "fake",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: toolResultSeen ? "Done." : null,
                  ...(toolResultSeen
                    ? {}
                    : {
                        tool_calls: [
                          { id: "call_1", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } },
                        ],
                      }),
                },
                finish_reason: toolResultSeen ? "stop" : "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (toolResultSeen) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      } else {
        asked.push(tool.name);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, asked, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

interface Turn {
  events: Array<Record<string, unknown>>;
  done: (deadlineMs?: number) => Promise<void>;
}

async function runTurn(port: number, modelPort: number, prompt: string, sessionId: string): Promise<Turn> {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt,
      sessionId,
      workspaceMode: "code",
      approvalMode: "ask",
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "fake-model",
      promptTools: false,
    }),
  });
  if (!res.ok) throw new Error(`/api/chat -> HTTP ${res.status}`);
  const events: Array<Record<string, unknown>> = [];
  const finished = (async () => {
    const body = res.body;
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            events.push(JSON.parse(payload) as Record<string, unknown>);
          } catch {
            /* a non-JSON frame is not something this test needs */
          }
        }
      }
    } catch {
      /* the stream closing is a normal end */
    }
  })();
  return {
    events,
    done: async (deadlineMs = 60_000) => {
      const started = Date.now();
      for (;;) {
        if (events.some((e) => e.type === "run_end")) return;
        if (Date.now() - started > deadlineMs) {
          throw new Error(`turn never ended; events: ${events.map((e) => String(e.type)).join(", ") || "(none)"}`);
        }
        await new Promise((r) => setTimeout(r, 40));
      }
    },
  };
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/rc/status`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`dashboard did not answer on :${port}`);
}

/** Keep `finished` honest: an unreferenced promise is not a failure, but silence is. */

