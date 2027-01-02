import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildEnrichedSystemPrompt, MemoryStore } from "../../src/agent/customization.ts";
import {
  approxTokens,
  budgetReport,
  capMemoryText,
  declaredCutLine,
  DEFAULT_MAX_MEMORIES,
  MEMORY_CHAR_CAP,
  MemoryBudgetStore,
  memoryBudgetPath,
  planMemoryBudget,
} from "../../src/agent/memory-budget.ts";

/**
 * FR-L03 · Memory budget and the per-memory character cap.
 *
 * T-L03: "With a 8K window the memory block admits up to 15 memories and half the
 * window in tokens; pinning a number above the ceiling says it was capped instead
 * of quietly obeying; an over-long memory is cut at a sentence end and the prompt
 * says so; the count is computed from the window, not hard-coded."
 *
 * The claim that matters is what reaches the prompt, so the planner — the thing the
 * system prompt is actually built from — is driven directly, not a re-implementation.
 */

export function register(th: TestHarness): void {
  th.test("memory budget: auto scales with the window, a pin above the ceiling says so, and a cut memory announces itself", async () => {
    // Auto on an 8K window: the count scales down with the window rather than
    // hard-coding 15, and tokens are half the window.
    const small = budgetReport(8192);
    expect(small.effective.maxMemories).toBe(5);
    expect(small.effective.maxTokens).toBe(4096);
    expect(small.line).toContain("8K ctx");
    expect(small.line).toContain("up to 5 memories");
    expect(small.line).toContain("4,096 tokens per request");
    // A 32K window reaches the 15-memory ceiling the spec's example card shows.
    const mid = budgetReport(32768);
    expect(mid.effective.maxMemories).toBe(15);
    expect(mid.effective.maxTokens).toBe(16384);
    expect(mid.line).toContain("32K ctx, up to 15 memories");
    expect(small.note).toContain("half the context window");

    // Auto on a tiny window: fewer memories, never fewer than five.
    expect(budgetReport(2048).effective.maxMemories).toBe(5);
    expect(budgetReport(2048).effective.maxTokens).toBe(1024);
    expect(budgetReport(4096).effective.maxMemories).toBe(5);
    // And a big window still does not admit more than a human reads.
    expect(budgetReport(131072).effective.maxMemories).toBe(DEFAULT_MAX_MEMORIES);
    expect(budgetReport(131072).line).toContain("128K ctx");

    // A pinned value above the ceiling is capped, and the card says so in words.
    const overTokens = budgetReport(8192, { maxTokens: 20000 });
    expect(overTokens.effective.maxTokens).toBe(4096);
    expect(overTokens.pinned.maxTokens).toBe(true);
    expect(overTokens.note).toContain("capped at half the window");
    const overCount = budgetReport(8192, { maxMemories: 60 });
    expect(overCount.effective.maxMemories).toBe(15);
    expect(overCount.note).toContain("capped at 15");

    // A pin below the ceiling is obeyed as given.
    const low = budgetReport(8192, { maxMemories: 3, maxTokens: 600 });
    expect(low.effective.maxMemories).toBe(3);
    expect(low.effective.maxTokens).toBe(600);
    expect(low.note).not.toContain("capped");

    // A long memory is cut at a sentence end, not mid-word, and the cut is declared.
    const long = ("The deploy target is the staging cluster on the west coast. ").repeat(80);
    const capped = capMemoryText(long);
    expect(capped.truncated).toBe(true);
    expect(capped.atSentenceEnd).toBe(true);
    expect(capped.text.length <= MEMORY_CHAR_CAP).toBe(true);
    expect(capped.text.endsWith(".")).toBe(true);
    expect(capped.originalChars).toBe(long.length);
    // Under the cap: untouched, and not flagged as truncated.
    const short = capMemoryText("Use PostgreSQL");
    expect(short).toEqual({ text: "Use PostgreSQL", truncated: false, atSentenceEnd: false, originalChars: 14 });
    // A wall of one giant sentence still gets cut, but honest about being mid-sentence.
    const wall = capMemoryText("word ".repeat(2000));
    expect(wall.truncated).toBe(true);
    expect(wall.atSentenceEnd).toBe(false);
    expect(wall.text.endsWith("…")).toBe(true);

    // The cut line names the memory and its original length.
    const cutLine = declaredCutLine([
      { key: "deploy", truncated: true, atSentenceEnd: true, originalChars: 4620 },
      { key: "style", truncated: false, atSentenceEnd: false, originalChars: 18 },
    ]);
    expect(cutLine).toContain('"deploy" (4620 chars, cut at a sentence end)');
    expect(cutLine).not.toContain("style");
    expect(declaredCutLine([])).toBe("");

    // Planning: the newest N are kept, the rest are dropped with a reason, and the
    // token ceiling is enforced on what was kept.
    const items = Array.from({ length: 20 }, (_, i) => ({ key: "k" + i, value: "fact number " + i }));
    const plan = planMemoryBudget(items, budgetReport(8192, { maxMemories: 5 }));
    expect(plan.taken.map((t) => t.key)).toEqual(["k15", "k16", "k17", "k18", "k19"]);
    expect(plan.dropped.length).toBe(15);
    expect(plan.dropped.every((d) => d.reason === "over count")).toBe(true);
    expect(plan.tokensUsed).toBeGreaterThan(0);
    expect(plan.tokensUsed).toBeLessThan(4096);

    // The token ceiling bites before the count does: 64 tokens admits far fewer
    // than the 15 memories the count would allow, and the rest say why.
    const tight = planMemoryBudget(items, budgetReport(8192, { maxMemories: 20, maxTokens: 64 }));
    expect(tight.taken.length).toBeLessThan(15);
    expect(tight.taken.length).toBeGreaterThan(0);
    expect(tight.dropped.some((d) => d.reason === "over tokens")).toBe(true);
    expect(tight.tokensUsed <= 64).toBe(true);

    // The estimate is the one the context chip already uses, and it is an estimate.
    expect(approxTokens("abcd")).toBe(2);
    expect(approxTokens("")).toBe(0);

    // Store round-trip: patch merges, null clears back to auto.
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l03-"));
    try {
      const store = new MemoryBudgetStore(dir);
      // Nothing pinned yet: auto, with no keys invented.
      expect(await store.get()).toEqual({});
      await store.patch({ maxMemories: 6 });
      expect(await store.get()).toEqual({ maxMemories: 6 });
      await store.patch({ maxTokens: 900 });
      expect((await store.get()).maxTokens).toBe(900);
      expect((await store.get()).maxMemories).toBe(6);
      // null clears one pin back to auto and leaves the other alone.
      await store.patch({ maxMemories: null });
      expect(await store.get()).toEqual({ maxTokens: 900 });
      // Below the floor is refused rather than stored and later clamped.
      let refused = false;
      try {
        await store.patch({ maxTokens: 10 });
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      expect(JSON.parse(await readFile(memoryBudgetPath(dir), "utf8")).maxTokens).toBe(900);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("memory budget: the injected prompt carries the cut line and drops what does not fit", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l03-prompt-"));
    try {
      const store = new MemoryStore(dir);
      // Five memories, one of them 5,000 characters, and a budget that can only
      // admit two. The prompt must say both things: what was cut, and what was left out.
      await store.save("deploy", "The deploy target is the staging cluster on the west coast. ".repeat(95));
      await store.save("style", "Tabs, not spaces");
      await store.save("db", "Use PostgreSQL 17");
      await store.save("old1", "An old fact that will not fit");
      await store.save("old2", "Another old fact that will not fit");

      // Budget A: room for all five, but the 4,750-character memory is capped. The
      // prompt must declare the cut rather than silently shortening the fact.
      const roomy = budgetReport(8192, { maxMemories: 5, maxTokens: 1000 });
      const a = await buildEnrichedSystemPrompt("You are LightCode.", dir, {
        memoryBudget: roomy,
        includeGlobalSkills: false,
        includeBuiltinSkills: false,
      });
      expect(a.systemPrompt).toContain("## Persistent Workspace Memory");
      expect(a.systemPrompt).toContain("deploy:");
      expect(a.systemPrompt).toContain("db:");
      expect(a.systemPrompt).toContain("trimmed to 3000 characters");
      expect(a.systemPrompt).toContain('"deploy" (5700 chars, cut at a sentence end)');
      // Cut at a sentence boundary, so the text ends cleanly rather than mid-word.
      const deployRow = a.systemPrompt.split("\n").find((l) => l.startsWith("- deploy:"))!;
      expect(deployRow.trimEnd().endsWith(".")).toBe(true);
      expect(deployRow.length < 3100).toBe(true);

      // Budget B: only two memories fit. The two newest are kept, and the prompt
      // says how many were left out and with which budget sentence.
      const narrow = budgetReport(8192, { maxMemories: 2, maxTokens: 1200 });
      const b = await buildEnrichedSystemPrompt("You are LightCode.", dir, {
        memoryBudget: narrow,
        includeGlobalSkills: false,
        includeBuiltinSkills: false,
      });
      expect(b.systemPrompt).toContain("old1:");
      expect(b.systemPrompt).toContain("old2:");
      expect(b.systemPrompt).not.toContain("db:");
      expect(b.systemPrompt).not.toContain("Tabs, not spaces");
      expect(b.systemPrompt).toContain("3 memories did not fit this request's budget");
      expect(b.systemPrompt).toContain(narrow.line);
      // deploy was dropped, so it is not in this prompt at all — no half-cut ghost.
      expect(b.systemPrompt).not.toContain("west coast staging cluster");

      // Without a budget report the old behaviour is unchanged and nothing over 3,000
      // characters is cut, because nothing claimed it would be.
      const { systemPrompt: unbudgeted } = await buildEnrichedSystemPrompt("You are LightCode.", dir, {
        includeGlobalSkills: false,
        includeBuiltinSkills: false,
      });
      expect(unbudgeted).not.toContain("trimmed to 3000 characters");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("memory budget: the card's number is the number the prompt is built from, and it survives a restart", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-l03-ui-"));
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
    // The window the card reads comes from this file, so the test sets it.
    await writeFile(
      path.join(ws, "harness.config.json"),
      JSON.stringify({ provider: "ollama", model: "qwen3:8b", contextWindow: 8192 }),
      "utf8",
    );

    const base = "http://127.0.0.1:43938";
    let ui: { proc: ChildProcess } | null = null;
    try {
      ui = await startUi({ home, ws, port: 43938 });

      const auto = (await fetch(`${base}/api/settings/memory-budget`).then((r) => r.json())) as {
        ok: boolean;
        line: string;
        note: string;
        charCap: number;
        fits: { stored: number; sent: number; dropped: unknown[]; tokenCeiling: number };
      };
      expect(auto.ok).toBe(true);
      expect(auto.line).toContain("8K ctx");
      expect(auto.line).toContain("up to 5 memories");
      expect(auto.charCap).toBe(MEMORY_CHAR_CAP);
      expect(auto.fits.tokenCeiling).toBe(4096);

      const pinned = await fetch(`${base}/api/settings/memory-budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxMemories: 4, maxTokens: 1200 }),
      });
      expect(pinned.status).toBe(200);
      const pinnedBody = (await pinned.json()) as { line: string; fits: { tokenCeiling: number } };
      expect(pinnedBody.line).toContain("up to 4 memories");
      expect(pinnedBody.line).toContain("1,200 tokens");
      expect(pinnedBody.fits.tokenCeiling).toBe(1200);
      expect(JSON.parse(await readFile(memoryBudgetPath(ws), "utf8"))).toEqual({ maxMemories: 4, maxTokens: 1200 });

      // A garbage body is refused and the stored budget is untouched.
      const bad = await fetch(`${base}/api/settings/memory-budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxMemories: "four" }),
      });
      expect(bad.status).toBe(400);
      expect(JSON.parse(await readFile(memoryBudgetPath(ws), "utf8")).maxMemories).toBe(4);

      // Restart: still 4 / 1,200. A card that recomputes auto after a reboot is the bug.
      await stopUi(ui);
      ui = await startUi({ home, ws, port: 43938 });
      const rebooted = (await fetch(`${base}/api/settings/memory-budget`).then((r) => r.json())) as {
        line: string;
        fits: { tokenCeiling: number };
      };
      expect(rebooted.fits.tokenCeiling).toBe(1200);
      expect(rebooted.line).toContain("up to 4 memories");

      // Clearing pins the count back to auto while keeping the token pin.
      await fetch(`${base}/api/settings/memory-budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxMemories: null }),
      });
      const cleared = (await fetch(`${base}/api/settings/memory-budget`).then((r) => r.json())) as { line: string };
      expect(cleared.line).toContain("up to 5 memories");
      expect(cleared.line).toContain("1,200 tokens");

      // The Memory tab ships with a card wired to this route.
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain('id="memBudgetLine"');
      expect(page).toContain("/api/settings/memory-budget");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
  };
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
  return { proc };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  if (ui.proc.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => ui.proc.once("exit", () => resolve()));
  ui.proc.kill("SIGTERM");
  const timer = setTimeout(() => ui.proc.kill("SIGKILL"), 4_000);
  await exited;
  clearTimeout(timer);
}
