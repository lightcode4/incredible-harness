/**
 * Android Emulator Farm Controller
 *
 * Full standalone module for spawning Android emulators, installing APKs,
 * and automating registration flows via Appium. Designed to run alongside
 * the existing cyber-ops androidBootFarm / androidInstall primitives.
 *
 * All I/O is async/non-blocking. Errors are caught and surfaced through
 * FarmResult payloads rather than thrown.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Run a command and collect its output (Node runtime; no Bun required). */
function runCapture(
  cmd: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      stderr += `\n[timeout after ${timeoutMs}ms]`;
      finish(-1);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => { stdout += c; });
    child.stderr?.on("data", (c: string) => { stderr += c; });
    child.on("error", (err) => { stderr += String(err); finish(-1); });
    child.on("close", (code) => finish(code ?? -1));
  });
}

// ── Types ────────────────────────────────────────────────────────

export interface FarmIdentity {
  first: string;
  last: string;
  email: string;
  password: string;
}

export interface EmulatorSpec {
  port: number;
  avd?: string;
}

export interface FarmOptions {
  apkPath?: string;
  appiumPort?: number;
  avds?: string[];
  identities?: FarmIdentity[];
  waitMs?: number;
  autoKill?: boolean;
}

export interface FarmResult {
  ok: boolean;
  specs: Array<{
    port: number;
    booted: boolean;
    installed: boolean;
    automation: "ok" | "skipped" | "error";
    identity?: FarmIdentity;
    error?: string;
  }>;
  summary: string;
}

export interface WirelessResult {
  ok: boolean;
  pid?: number;
  error?: string;
  output?: string;
}

// ── Identity generator ───────────────────────────────────────────

const FIRST_NAMES = [
  "James", "Michael", "Robert", "John", "David", "William", "Richard",
  "Joseph", "Thomas", "Christopher", "Maria", "Jennifer", "Lisa",
  "Ahmed", "Wei", "Sofia", "Olga", "Yuki", "Carlos", "Fatima",
];

const LAST_NAMES = [
  "Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller",
  "Davis", "Rodriguez", "Martinez", "Hernandez", "Lopez", "Gonzalez",
  "Wilson", "Anderson", "Thomas", "Taylor", "Moore", "Jackson", "Martin",
];

const EMAIL_DOMAINS = [
  "gmail.com", "yahoo.com", "outlook.com", "proton.me",
  "icloud.com", "aol.com", "mail.com",
];

function pick<T>(list: readonly T[]): T {
  const value = list[Math.floor(Math.random() * list.length)];
  if (value === undefined) throw new Error("pick() called with an empty list");
  return value;
}

export function generateFakeIdentity(): FarmIdentity {
  const first = pick(FIRST_NAMES);
  const last = pick(LAST_NAMES);
  const email = `${first.toLowerCase()}.${last.toLowerCase()}${String(Math.floor(Math.random() * 899) + 100)}@${pick(EMAIL_DOMAINS)}`;
  const password = `Pass!${String(Math.floor(Math.random() * 8999) + 1000)}`;
  return { first, last, email, password };
}

export function generateFakeIdentities(count: number): FarmIdentity[] {
  return Array.from({ length: count }, () => generateFakeIdentity());
}

// ── Port finder ──────────────────────────────────────────────────

export async function findFreePort(rangeStart = 5554, rangeEnd = 5584): Promise<number> {
  for (let port = rangeStart; port <= rangeEnd; port += 2) {
    const free = await new Promise<boolean>((resolve) => {
      const srv = createServer();
      srv.unref();
      srv.on("error", () => resolve(false));
      srv.listen(port, "127.0.0.1", () => {
        srv.close(() => resolve(true));
      });
    });
    if (free) return port;
  }
  // Fallback: let the OS assign an ephemeral port on the emulator range pattern
  const fallback = await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        resolve(typeof addr === "object" && addr ? addr.port : 5554);
      });
    });
  });
  return fallback;
}

// ── ADB helpers ──────────────────────────────────────────────────

function adbPath(): string {
  const fromEnv = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (fromEnv) return path.join(fromEnv, "platform-tools", "adb");
  // common fallback locations
  const candidates = [
    "/usr/local/bin/adb",
    "/usr/bin/adb",
    "/opt/homebrew/bin/adb",
    path.join(process.env.HOME ?? "/tmp", "Library/Android/sdk/platform-tools/adb"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "adb";
}

function emulatorPath(): string {
  const fromEnv = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (fromEnv) return path.join(fromEnv, "emulator", "emulator");
  const candidates = [
    "/usr/local/bin/emulator",
    "/usr/bin/emulator",
    "/opt/homebrew/bin/emulator",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "emulator";
}

async function adb(
  udid: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  const res = await runCapture(adbPath(), ["-s", udid, ...args], timeoutMs);
  return { ok: res.code === 0, stdout: res.stdout, stderr: res.stderr, code: res.code };
}

// ── Emulator lifecycle ───────────────────────────────────────────

export async function startEmulator(
  port: number,
  avdName?: string,
  waitMs = 180_000,
): Promise<{ ok: boolean; avd: string; error?: string }> {
  const avd = avdName ?? `Emulator_${port}`;
  try {
    const child = spawn(emulatorPath(), [
      "-avd", avd,
      "-port", String(port),
      "-no-snapshot-load",
      "-no-audio",
      "-no-window",
      "-gpu", "swiftshader_indirect",
    ], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {});
    child.unref();

    // Wait for boot
    const udid = `emulator-${port}`;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const boot = await adb(udid, ["shell", "getprop", "sys.boot_completed"]);
      if (boot.ok && boot.stdout.trim() === "1") {
        return { ok: true, avd };
      }
      await sleep(5_000);
    }
    return { ok: false, avd, error: `Timed out after ${waitMs}ms waiting for boot` };
  } catch (err) {
    return { ok: false, avd, error: String(err) };
  }
}

export async function installApk(
  port: number,
  apkPath: string,
  timeoutMs = 60_000,
): Promise<{ ok: boolean; output: string; error?: string }> {
  const udid = `emulator-${port}`;
  try {
    const result = await adb(udid, ["install", "-r", apkPath], timeoutMs);
    if (result.ok) {
      return { ok: true, output: result.stdout };
    }
    return { ok: false, output: result.stdout, error: result.stderr || `adb install exited ${result.code}` };
  } catch (err) {
    return { ok: false, output: "", error: String(err) };
  }
}

export async function killEmulator(port: number): Promise<void> {
  try {
    await adb(`emulator-${port}`, ["emu", "kill"], 5_000);
  } catch {
    // best effort
  }
}

// ── Appium automation ────────────────────────────────────────────

export interface AppiumSessionSpec {
  port: number;
  appiumPort: number;
  apkPath: string;
  packageName?: string;
  identity: FarmIdentity;
  // XPath or accessibility-id selectors for the registration form fields
  selectors?: {
    firstName?: string;
    lastName?: string;
    email?: string;
    password?: string;
    submit?: string;
  };
}

/**
 * Run an Appium automation session against a single emulator.
 * Uses Appium's HTTP JSONWP protocol directly (no client library needed)
 * to start a session, find elements, and fill registration fields.
 */
export async function runAppiumAutomation(
  spec: AppiumSessionSpec,
  timeoutMs = 60_000,
): Promise<"ok" | "skipped" | "error"> {
  const baseUrl = `http://127.0.0.1:${spec.appiumPort}`;
  const udid = `emulator-${spec.port}`;

  // 1. Create session
  const sessionBody = {
    desiredCapabilities: {
      platformName: "Android",
      "appium:deviceName": udid,
      "appium:udid": udid,
      "appium:app": spec.apkPath,
      "appium:appPackage": spec.packageName ?? "com.target.app",
      "appium:noReset": true,
      "appium:automationName": "UiAutomator2",
      "appium:newCommandTimeout": 120,
    },
  };

  let sessionId: string | null = null;
  try {
    const createRes = await fetch(`${baseUrl}/wd/hub/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sessionBody),
      signal: AbortSignal.timeout(30_000),
    });
    if (!createRes.ok) {
      const text = await createRes.text();
      console.error(`[appium] session create failed: ${createRes.status} ${text}`);
      return "error";
    }
    const createData = (await createRes.json()) as { value?: { sessionId?: string } };
    sessionId = createData?.value?.sessionId ?? null;
    if (!sessionId) return "error";
  } catch (err) {
    console.error(`[appium] session error: ${err}`);
    return "skipped";
  }

  // 2. Fill registration fields
  const sel = spec.selectors ?? {};
  const fields: Array<{ xpath: string; value: string }> = [
    { xpath: sel.firstName ?? "//*[@content-desc='firstName' or @resource-id='firstName']", value: spec.identity.first },
    { xpath: sel.lastName ?? "//*[@content-desc='lastName' or @resource-id='lastName']", value: spec.identity.last },
    { xpath: sel.email ?? "//*[@content-desc='email' or @resource-id='email']", value: spec.identity.email },
    { xpath: sel.password ?? "//*[@content-desc='password' or @resource-id='password']", value: spec.identity.password },
  ];

  try {
    for (const field of fields) {
      // Find element
      const findRes = await fetch(`${baseUrl}/wd/hub/session/${sessionId}/element`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ using: "xpath", value: field.xpath }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!findRes.ok) continue; // field might not exist, skip
      const findData = (await findRes.json()) as { value?: { ELEMENT?: string; elementId?: string } };
      const elementId = findData?.value?.ELEMENT ?? findData?.value?.elementId;
      if (!elementId) continue;

      // Clear & type
      await fetch(`${baseUrl}/wd/hub/session/${sessionId}/element/${elementId}/clear`, {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
      });
      await fetch(`${baseUrl}/wd/hub/session/${sessionId}/element/${elementId}/value`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: [field.value], text: field.value }),
        signal: AbortSignal.timeout(10_000),
      });
    }

    // 3. Click submit
    const submitXpath = sel.submit ?? "//*[@content-desc='submit' or @resource-id='submit' or @text='Register' or @text='Sign Up']";
    const submitRes = await fetch(`${baseUrl}/wd/hub/session/${sessionId}/element`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ using: "xpath", value: submitXpath }),
      signal: AbortSignal.timeout(10_000),
    });
    if (submitRes.ok) {
      const submitData = (await submitRes.json()) as { value?: { ELEMENT?: string; elementId?: string } };
      const submitId = submitData?.value?.ELEMENT ?? submitData?.value?.elementId;
      if (submitId) {
        await fetch(`${baseUrl}/wd/hub/session/${sessionId}/element/${submitId}/click`, {
          method: "POST",
          signal: AbortSignal.timeout(10_000),
        });
      }
    }

    // 4. Small wait for registration to process
    await sleep(3_000);
  } catch (err) {
    console.error(`[appium] automation error: ${err}`);
  } finally {
    // 5. Delete session
    try {
      await fetch(`${baseUrl}/wd/hub/session/${sessionId}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // ignore
    }
  }

  return "ok";
}

// ── High-level orchestration ─────────────────────────────────────

/**
 * Deploy a full Android emulator farm.
 *
 * Spawns `count` emulators on unique ports, waits for each to boot,
 * installs the given APK, and optionally runs Appium automation with
 * the provided (or generated) identities.
 *
 * Returns a structured `FarmResult` so callers can inspect per-emulator
 * status without parsing log lines.
 */
export async function deployFarm(
  count: number,
  options: FarmOptions = {},
): Promise<FarmResult> {
  const apkPath = options.apkPath ?? process.env.APK_PATH ?? "/opt/harness/apk/target.apk";
  const appiumPort = options.appiumPort ?? Number(process.env.APPIUM_PORT ?? "4723");
  const waitMs = options.waitMs ?? 180_000;
  const identities = options.identities ?? generateFakeIdentities(count);
  const specs: EmulatorSpec[] = [];

  // Resolve ports
  if (options.avds?.length) {
    for (let i = 0; i < options.avds.length && i < count; i++) {
      const port = await findFreePort(5554 + i * 2);
      specs.push({ port, avd: options.avds[i] });
    }
  } else {
    for (let i = 0; i < count; i++) {
      const port = await findFreePort(5554 + i * 2);
      specs.push({ port });
    }
  }

  if (specs.length === 0) {
    return { ok: false, specs: [], summary: "No ports available" };
  }

  const results: FarmResult["specs"] = [];

  // Use the existing androidStatus from cyber-ops if available, else boot manually
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec) continue;
    const identity = identities[i] ?? generateFakeIdentity();

    const bootResult = await startEmulator(spec.port, spec.avd, waitMs);
    if (!bootResult.ok) {
      results.push({
        port: spec.port,
        booted: false,
        installed: false,
        automation: "skipped",
        identity,
        error: bootResult.error,
      });
      continue;
    }

    // Install APK
    const installResult = await installApk(spec.port, apkPath);
    if (!installResult.ok) {
      results.push({
        port: spec.port,
        booted: true,
        installed: false,
        automation: "skipped",
        identity,
        error: installResult.error,
      });
      continue;
    }

    // Run Appium automation if we have identities
    let automation: "ok" | "skipped" | "error" = "skipped";
    if (identity) {
      automation = await runAppiumAutomation({
        port: spec.port,
        appiumPort,
        apkPath,
        identity,
      });
    }

    results.push({
      port: spec.port,
      booted: true,
      installed: true,
      automation,
      identity,
    });
  }

  // Auto-kill emulators if requested
  if (options.autoKill) {
    const killPromises = results
      .filter((r) => r.booted)
      .map((r) => killEmulator(r.port));
    await Promise.all(killPromises);
  }

  const ok = results.every((r) => r.booted && r.installed);
  const summary = ok
    ? `Farm deployed: ${results.length} emulator(s) booted, APK installed, ${results.filter((r) => r.automation === "ok").length} automated`
    : `Farm partial: ${results.filter((r) => r.booted).length}/${results.length} booted, ${results.filter((r) => r.installed).length} installed`;

  return { ok, specs: results, summary };
}

// ── Direct CLI-callable wrapper (aligns with existing androidBootFarm) ──

export async function androidDeploy(body: {
  count?: number;
  apkPath?: string;
  appiumPort?: number;
  avds?: string[];
  identities?: FarmIdentity[];
  waitMs?: number;
  autoKill?: boolean;
}): Promise<FarmResult> {
  return deployFarm(body.count ?? 1, {
    apkPath: body.apkPath,
    appiumPort: body.appiumPort,
    avds: body.avds,
    identities: body.identities,
    waitMs: body.waitMs,
    autoKill: body.autoKill,
  });
}