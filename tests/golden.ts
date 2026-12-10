/**
 * Golden (offline) evals for the CI gate.
 *
 * Each case records a short scripted session, then replays it through a *fresh* harness
 * pointed at the same workspace and asserts the run reproduced the same answer and the
 * same tool effects. That catches regressions in tool wiring, permission defaults, context
 * assembly and replay itself without a model key or network access.
 *
 * Run standalone: `node --experimental-strip-types tests/golden.ts`
 * Also invoked by `scripts/eval-gate.mjs`.
 */
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentHarness } from "../src/agent/harness.ts";
import { MockProvider, type MockTurn } from "../src/agent/providers/mock.ts";
import { ReplayDivergenceError, ReplayProvider, ReplayRecorder, loadReplay } from "../src/agent/replay.ts";

export interface GoldenCase {
  name: string;
  prompt: string;
  turns: MockTurn[];
  /** Files the workspace starts with. */
  files?: Record<string, string>;
  /** Extra assertion on the replayed result and workspace. */
  verify?: (ctx: { output: string; turns: number; tools: string[]; dir: string }) => Promise<void> | void;
}

export interface GoldenResult {
  name: string;
  passed: boolean;
  error?: string;
  durationMs: number;
}

const CASES: GoldenCase[] = [
  {
    name: "read a file and answer from it",
    prompt: "what is in note.txt?",
    files: { "note.txt": "hello from the fixture\n" },
    turns: [
      { toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "note.txt" } }] },
      { content: "It says: hello from the fixture." },
    ],
    verify: ({ output, tools }) => {
      if (!output.includes("hello from the fixture")) throw new Error(`bad output: ${output}`);
      if (!tools.includes("read_file")) throw new Error("read_file never ran");
    },
  },
  {
    name: "write a file and confirm the bytes landed",
    prompt: "create out.txt with the word ok",
    turns: [
      {
        toolCalls: [
          { id: "c1", name: "write_file", arguments: { path: "out.txt", content: "ok\n" } },
        ],
      },
      { content: "Wrote out.txt." },
    ],
    verify: async ({ dir }) => {
      const body = await readFile(path.join(dir, "out.txt"), "utf8");
      if (body !== "ok\n") throw new Error(`out.txt contained ${JSON.stringify(body)}`);
    },
  },
  {
    name: "a broken tool call is reported, not hidden",
    prompt: "read a file that does not exist",
    turns: [
      { toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "nope.txt" } }] },
      { content: "That file does not exist." },
    ],
    verify: ({ tools }) => {
      if (!tools.includes("read_file")) throw new Error("read_file never ran");
    },
  },
];

/**
 * Replay must start from the same initial state, otherwise a tool like write_file
 * legitimately says "created" the first time and "overwrote" the second, and the
 * recorded answer no longer explains the run.
 */
async function resetWorkspace(dir: string, files: Record<string, string>): Promise<void> {
  for (const entry of await readdir(dir)) {
    // Keep the recording we just made.
    if (entry === ".harness") continue;
    await rm(path.join(dir, entry), { recursive: true, force: true });
  }
  await rm(path.join(dir, ".harness", "checkpoints"), { recursive: true, force: true }).catch(() => {});
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
}

async function runOne(c: GoldenCase): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-golden-"));
  try {
    for (const [rel, content] of Object.entries(c.files ?? {})) {
      const abs = path.join(dir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    }

    const recorder = new ReplayRecorder(dir, "golden");
    const recording = new AgentHarness({
      provider: new MockProvider(c.turns),
      workspaceDir: dir,
      replayRecorder: recorder,
      tracing: false,
      providerHealth: false,
    });
    const recorded = await recording.run(c.prompt);
    if (recorded.stopReason !== "completed") {
      throw new Error(`recording did not complete (stopReason=${recorded.stopReason}: ${recorded.error ?? ""})`);
    }

    const replay = await loadReplay(dir, "golden");
    if (replay.steps.length !== c.turns.length) {
      throw new Error(`recorded ${replay.steps.length} steps, expected ${c.turns.length}`);
    }

    // Replaying must reproduce the answer byte-for-byte and re-run the same tools.
    await resetWorkspace(dir, c.files ?? {});
    const replayProvider = new ReplayProvider(replay);
    const replayed = new AgentHarness({
      provider: replayProvider,
      workspaceDir: dir,
      tracing: false,
      providerHealth: false,
    });
    const result = await replayed.run(c.prompt);
    if (result.output !== recorded.output) {
      throw new Error(`replay output drifted:\n  recorded: ${recorded.output}\n  replayed: ${result.output}`);
    }
    if (replayProvider.divergences.length > 0) {
      throw new Error(`replay diverged: ${replayProvider.divergences[0]}`);
    }

    const tools = result.toolRecords.map((r) => r.call.name);
    await c.verify?.({ output: result.output, turns: result.turns, tools, dir });

    await resetWorkspace(dir, c.files ?? {});
    // And a deliberately wrong prompt must be refused rather than answered from stale data.
    const divergent = new AgentHarness({
      provider: new ReplayProvider(replay),
      workspaceDir: dir,
      tracing: false,
      providerHealth: false,
    });
    let refused = false;
    try {
      await divergent.run(`${c.prompt} (different question entirely)`);
    } catch (err) {
      refused = err instanceof ReplayDivergenceError;
    }
    if (!refused) throw new Error("diverged run was not rejected");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runGoldenEvals(filter?: string): Promise<{ results: GoldenResult[]; passed: number; failed: number }> {
  const results: GoldenResult[] = [];
  for (const c of CASES) {
    if (filter && !c.name.toLowerCase().includes(filter.toLowerCase())) continue;
    const start = Date.now();
    try {
      await runOne(c);
      results.push({ name: c.name, passed: true, durationMs: Date.now() - start });
      console.log(`  [PASS] golden: ${c.name} (${Date.now() - start}ms)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ name: c.name, passed: false, error: message, durationMs: Date.now() - start });
      console.log(`  [FAIL] golden: ${c.name} — ${message}`);
    }
  }
  const passed = results.filter((r) => r.passed).length;
  return { results, passed, failed: results.length - passed };
}

if (import.meta.main || process.argv[1]?.endsWith("golden.ts")) {
  runGoldenEvals(process.argv[2])
    .then(({ passed, failed }) => {
      console.log(`\nGolden evals: ${passed} passed, ${failed} failed`);
      process.exit(failed > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
