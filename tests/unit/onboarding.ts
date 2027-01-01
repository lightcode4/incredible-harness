import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  OnboardingError,
  applyOnboardingToConfig,
  chooseMode,
  completeOnboarding,
  defaultOnboardingState,
  finishOnboarding,
  loadOnboarding,
  needsOnboarding,
  onboardingFile,
  resetOnboarding,
  setEngine,
} from "../../src/agent/onboarding.ts";
import { loadHarnessConfig } from "../../src/agent/config.ts";

/**
 * FR-A08 · Onboarding.
 *
 * T-A08: "Fresh profile → onboarding appears; finish it; relaunch → straight to
 * Chat and `onboardingDone: true`."
 *
 * Three things are worth testing here, and only the third is the spec's headline:
 *
 *  1. A missing or mangled file reads as **not done**, never as done. An
 *     onboarding that a stray `{}` can silence is not an onboarding.
 *  2. The refusals are real: a cleartext remote endpoint, a model file that does
 *     not exist, an engine before a mode.
 *  3. Finishing writes the pick into the workspace's `harness.config.json`, so
 *     "straight to Chat" means the next turn uses that provider and model — not
 *     that a modal stopped appearing.
 *
 * The last test boots the real dashboard twice on the same profile: the second
 * boot is the "relaunch", and it must not ask again.
 */

const REPO = process.cwd();

async function tempProfile(): Promise<{ home: string; ws: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), "lc4-onboarding-"));
  const ws = path.join(home, "ws");
  await mkdir(ws, { recursive: true });
  return { home, ws };
}

export function register(th: TestHarness): void {
  th.test("onboarding: a fresh or damaged profile asks, and never claims to be done", async () => {
    const { home } = await tempProfile();
    try {
      // Nothing on disk yet.
      expect(await needsOnboarding(home)).toBe(true);
      const fresh = await loadOnboarding(home);
      expect(fresh.onboardingDone).toBe(false);
      expect(fresh.step).toBe("mode");
      expect(fresh.appMode).toBe(null);

      // A truncated file is not a finished onboarding.
      await mkdir(path.dirname(onboardingFile(home)), { recursive: true });
      await writeFile(onboardingFile(home), "{not json", "utf8");
      expect(await needsOnboarding(home)).toBe(true);

      // Nor is a file that claims completion with a truthy non-boolean, or with
      // no mode/engine behind it: done means done, with the two answers present.
      await writeFile(onboardingFile(home), JSON.stringify({ onboardingDone: "yes" }), "utf8");
      expect((await loadOnboarding(home)).onboardingDone).toBe(false);
      await writeFile(onboardingFile(home), JSON.stringify({ onboardingDone: true }), "utf8");
      expect((await loadOnboarding(home)).onboardingDone).toBe(false);

      // An empty object is the default, not a shortcut.
      await writeFile(onboardingFile(home), "{}", "utf8");
      const empty = await loadOnboarding(home);
      expect(empty.onboardingDone).toBe(false);
      expect(empty.appMode).toBe(null);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("onboarding: the steps refuse junk, cleartext remotes, and missing files", async () => {
    const { home } = await tempProfile();
    try {
      // An engine before a mode is a 400 with a reason, not a half-state.
      let engineError: unknown = null;
      await setEngine({ provider: "ollama", model: "llama3.1" }, home).catch((e) => (engineError = e));
      expect(engineError instanceof OnboardingError).toBe(true);
      expect((engineError as OnboardingError).status).toBe(400);

      let modeError: unknown = null;
      await chooseMode("sidebar", home).catch((e) => (modeError = e));
      expect((modeError as OnboardingError).status).toBe(400);
      expect(await loadOnboarding(home)).toEqual(defaultOnboardingState());

      // Local: a weights path that does not exist is refused rather than saved.
      await chooseMode("local", home);
      let pathError: unknown = null;
      await setEngine({ provider: "llamacpp", model: "x", modelPath: "/nope/weights.gguf" }, home).catch((e) => (pathError = e));
      expect((pathError as OnboardingError).message.includes("No model file")).toBe(true);
      // A relative path is refused too — it would mean something different later.
      let relError: unknown = null;
      await setEngine({ provider: "llamacpp", model: "x", modelPath: "weights.gguf" }, home).catch((e) => (relError = e));
      expect((relError as OnboardingError).status).toBe(400);

      // An empty model id is refused.
      let emptyError: unknown = null;
      await setEngine({ provider: "ollama", model: "  " }, home).catch((e) => (emptyError = e));
      expect((emptyError as OnboardingError).status).toBe(400);

      // Cloud: cleartext to a remote host is refused, https is fine, and the key
      // is recorded as an env-var name — never as a secret.
      await chooseMode("cloud", home);
      let insecure: unknown = null;
      await setEngine({ provider: "openai", model: "gpt-4o-mini", baseUrl: "http://api.example.com/v1" }, home).catch((e) => (insecure = e));
      expect((insecure as OnboardingError).message.includes("https")).toBe(true);

      const cloud = await setEngine({ provider: "openai", model: "gpt-4o-mini", baseUrl: "https://api.example.com/v1/" }, home);
      expect(cloud.engine?.baseUrl).toBe("https://api.example.com/v1");
      expect(cloud.engine?.apiKeyEnv).toBe("OPENAI_API_KEY");
      expect(JSON.stringify(cloud).includes("sk-")).toBe(false);

      let badEnv: unknown = null;
      await setEngine({ provider: "openai", model: "m", baseUrl: "https://x.test/v1", apiKeyEnv: "not-an-env" }, home).catch((e) => (badEnv = e));
      expect((badEnv as OnboardingError).status).toBe(400);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("onboarding: finishing writes the engine into harness.config.json and survives a reload", async () => {
    const { home, ws } = await tempProfile();
    try {
      // Not finishable while a step is missing.
      let early: unknown = null;
      await completeOnboarding(home).catch((e) => (early = e));
      expect((early as OnboardingError).status).toBe(409);

      await chooseMode("local", home);
      await setEngine({ provider: "ollama", model: "llama3.1:8b", baseUrl: "http://127.0.0.1:11434/v1", source: "local-server" }, home);
      const result = await finishOnboarding(ws, home);

      // State: done, with a timestamp, and no longer asking.
      expect(result.state.onboardingDone).toBe(true);
      expect(result.state.step).toBe("done");
      expect(typeof result.state.completedAt).toBe("number");
      expect(await needsOnboarding(home)).toBe(false);

      // The claim that matters: the harness now runs that engine. Read it back
      // through the same loader a real turn uses.
      const { config } = await loadHarnessConfig(ws);
      expect(config.provider).toBe("ollama");
      expect(config.model).toBe("llama3.1:8b");
      expect(config.baseUrl).toBe("http://127.0.0.1:11434/v1");
      expect(result.changed.includes("provider")).toBe(true);

      // "Relaunch": a fresh read of the same profile stays done.
      expect((await loadOnboarding(home)).onboardingDone).toBe(true);

      // A cloud endpoint carries the endpoint and the env-var name into config.
      const second = await tempProfile();
      try {
        await chooseMode("cloud", second.home);
        await setEngine({ provider: "openai", model: "gpt-4o-mini", baseUrl: "https://api.example.com/v1" }, second.home);
        await finishOnboarding(second.ws, second.home);
        const cfg = (await loadHarnessConfig(second.ws)).config;
        expect(cfg.baseUrl).toBe("https://api.example.com/v1");
        // No secret was written anywhere in the profile.
        const onboardingRaw = await readFile(onboardingFile(second.home), "utf8");
        expect(onboardingRaw.includes("apiKeyEnv")).toBe(true);
        expect(onboardingRaw.toLowerCase().includes("bearer")).toBe(false);
      } finally {
        await rm(second.home, { recursive: true, force: true });
      }

      // Reset puts it back to "will ask again".
      await resetOnboarding(home);
      expect(await needsOnboarding(home)).toBe(true);

      // applyOnboardingToConfig is idempotent: re-applying changes nothing.
      const again = await applyOnboardingToConfig(ws, { provider: "ollama", model: "llama3.1:8b", baseUrl: "http://127.0.0.1:11434/v1" });
      expect(again.changed.length).toBe(0);
      expect(existsSync(again.path)).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("onboarding: a real dashboard asks on first boot, and not on the relaunch", async () => {
    const { home, ws } = await tempProfile();
    let child: ChildProcess | undefined;
    try {
      /* ---- First boot: fresh profile ---- */
      const port = await freePort();
      const first = spawnDashboard(port, ws, home);
      child = first.child;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${first.tail()}`);
      });

      const asked = await fetch(`http://127.0.0.1:${port}/api/onboarding`).then((r) => r.json());
      expect(asked.needOnboarding).toBe(true);
      expect(asked.state.step).toBe("mode");

      // The page the user lands on actually contains the gate — not just the API.
      const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      expect(html.includes("lc4OnboardBg")).toBe(true);
      expect(html.includes("/api/onboarding/complete")).toBe(true);

      /* Exactly one thing decides first run. The retired welcome sheet used to
         open itself off localStorage plus "no provider has a key yet", so a fresh
         profile showed two competing prompts, and a profile whose key was already
         configured showed none even though onboarding had never run. Its flag must
         not be back. */
      expect(html.includes("lightcode4-welcomed-v1")).toBe(false);

      // Walk the flow the UI walks.
      await post(port, "/api/onboarding/mode", { mode: "local" });
      await post(port, "/api/onboarding/engine", {
        provider: "ollama",
        model: "llama3.1:8b",
        baseUrl: "http://127.0.0.1:11434/v1",
      });
      const finished = await post(port, "/api/onboarding/complete", {});
      expect(finished.needOnboarding).toBe(false);
      expect((finished.configChanged as string[]).includes("provider")).toBe(true);

      // Half-finished states are refused over HTTP too.
      const afterFinished = await fetch(`http://127.0.0.1:${port}/api/onboarding`).then((r) => r.json());
      expect(afterFinished.needOnboarding).toBe(false);
      expect(afterFinished.state.onboardingDone).toBe(true);

      // The settings route the dashboard reads agrees the engine is now in effect.
      const settings = await fetch(`http://127.0.0.1:${port}/api/settings`).then((r) => r.json());
      expect(settings.config.provider).toBe("ollama");
      expect(settings.config.model).toBe("llama3.1:8b");

      await stopChild(child);
      child = undefined;

      /* ---- Relaunch: same profile, must go straight to Chat ---- */
      const port2 = await freePort();
      const second = spawnDashboard(port2, ws, home);
      child = second.child;
      await waitForServer(port2).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${second.tail()}`);
      });
      const relaunched = await fetch(`http://127.0.0.1:${port2}/api/onboarding`).then((r) => r.json());
      expect(relaunched.needOnboarding).toBe(false);
      expect(relaunched.state.onboardingDone).toBe(true);
      expect(relaunched.state.appMode).toBe("local");
    } finally {
      await stopChild(child);
      await new Promise((r) => setTimeout(r, 200));
      await rm(home, { recursive: true, force: true });
    }
  });
  th.test("onboarding: an already-configured workspace is recorded as onboarded instead of asked again", async () => {
    const { home, ws } = await tempProfile();
    let child: ChildProcess | undefined;
    try {
      // A machine that has been running a remote endpoint for months must not be
      // sent back through setup by an upgrade — the config already answers both
      // questions, so it is adopted once and recorded.
      await writeFile(
        path.join(ws, "harness.config.json"),
        JSON.stringify({ provider: "openai", model: "gpt-4o-mini", baseUrl: "https://api.example.com/v1" }, null, 2) + "\n",
        "utf8",
      );
      const port = await freePort();
      const { child: c, tail } = spawnDashboard(port, ws, home);
      child = c;
      await waitForServer(port).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\nstderr:\n${tail()}`);
      });
      const res = await fetch(`http://127.0.0.1:${port}/api/onboarding`).then((r) => r.json());
      expect(res.needOnboarding).toBe(false);
      expect(res.adoptedFromConfig).toBe(true);
      expect(res.state.appMode).toBe("cloud");
      expect(res.state.engine.provider).toBe("openai");

      // The adoption is on disk, so a later start reads it rather than re-deriving it.
      const raw = JSON.parse(await readFile(onboardingFile(home), "utf8"));
      expect(raw.onboardingDone).toBe(true);
      expect(raw.engine.baseUrl).toBe("https://api.example.com/v1");
    } finally {
      await stopChild(child);
      await new Promise((r) => setTimeout(r, 200));
      await rm(home, { recursive: true, force: true });
    }
  });
}

/* ───────────────────────── real dashboard plumbing ───────────────────────── */

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function spawnDashboard(port: number, ws: string, home: string): { child: ChildProcess; tail: () => string } {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", path.join(REPO, "src/cli.ts"), "ui", "--port", String(port), "--workspace", ws],
    { cwd: ws, env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderrTail = "";
  child.stdout?.resume();
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2_000);
  });
  return { child, tail: () => stderrTail };
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    setTimeout(() => resolve(), 5_000);
  });
  child.kill("SIGTERM");
  await closed;
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function waitForServer(port: number, deadlineMs = 45_000): Promise<void> {
  const started = Date.now();
  let last = "no attempt";
  while (Date.now() - started < deadlineMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/onboarding`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`dashboard did not answer on :${port} (${last})`);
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
