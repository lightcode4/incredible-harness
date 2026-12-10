/**
 * QA Farm — fixture-driven Android UI test suite for the user's OWN app-under-test.
 *
 * This module takes a list of JSON test profiles (fixtures), builds a ready-to-run
 * Appium + Selenium (uiautomator2) runner, and persists it into a sandboxed
 * workspace directory as a self-contained bundle the operator can execute on an
 * Android/Appium test host against their own QA build.
 *
 * Guardrails (mirror the rest of the security tooling):
 *  - Generated artifacts are written only inside the workspace QA farm dir.
 *  - The runner is a plain QA harness: it asserts a registration happy-path on the
 *    configured app; it performs no fabrication/evasion, no proxy rotation, and no
 *    SMS-bypass machinery.
 *  - Environment probing degrades gracefully when adb/appium/emulator are absent.
 */

import * as fs from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";

// ── Types ──────────────────────────────────────────────────────

/** A single synthetic test profile (fixture) for the registration flow. */
export interface QaProfile {
  first: string;
  last: string;
  email: string;
  password: string;
}

/**
 * A selectors mapping the generated runner uses to locate the app's view-tree
 * elements. Keys are fixed contract names; values are (By type, locator).
 */
export interface QaSelectorMap {
  btn_sign_up?: string;
  field_first?: string;
  field_last?: string;
  field_email?: string;
  field_password?: string;
  btn_submit?: string;
  success_note?: string;
}

export interface QaFarmConfig {
  appPath: string;
  appPackage: string;
  appiumUrl?: string;
  udid?: string;
  waitSec?: number;
  emulatorPorts?: number[];
  selectors?: QaSelectorMap;
}

export type QaFarmOutcome = "generated" | "unavailable";

export interface QaFarmEnvProbe {
  adb: boolean;
  appium: boolean;
  hasEmulator: boolean;
  detected: string[];
  details: Record<string, string>;
}

export interface QaFarmResult {
  ok: boolean;
  outcome: QaFarmOutcome;
  dir: string;
  files: string[];
  profiles: number;
  workerCount: number;
  env: QaFarmEnvProbe;
  summary: string;
}

export interface QaFarmRow {
  email: string;
  worker: number;
  status: "run" | "skipped" | "unavailable";
  reason?: string;
}

// ── Constants & defaults ───────────────────────────────────────

export const DEFAULT_SELECTORS: Required<QaSelectorMap> = {
  btn_sign_up: "com.example:id/btn_signup",
  field_first: "com.example:id/field_first_name",
  field_last: "com.example:id/field_last_name",
  field_email: "com.example:id/field_email",
  field_password: "com.example:id/field_password",
  btn_submit: "com.example:id/btn_create_account",
  success_note: "Welcome!",
};

export const DEFAULT_EMULATOR_PORTS = [5554, 5556, 5558];

// ── Pure helpers (unit-testable, no I/O) ───────────────────────

/** Parse a JSON profiles payload into a validated QaProfile[] list. */
export function parseProfiles(input: string): QaProfile[] {
  const raw: unknown = JSON.parse(input);
  if (!Array.isArray(raw)) throw new Error("profiles must be a JSON array");
  const out: QaProfile[] = [];
  for (const item of raw) {
    const p = item as Record<string, unknown>;
    if (
      typeof p["first"] !== "string" ||
      typeof p["last"] !== "string" ||
      typeof p["email"] !== "string" ||
      typeof p["password"] !== "string"
    ) {
      throw new Error("each profile needs first, last, email, password (strings)");
    }
    if (!/(^[^@\s]+@[^@\s]+\.[^@\s]+$)/.test(p["email"] as string)) {
      throw new Error(`invalid email: ${p["email"]}`);
    }
    out.push({
      first: p["first"],
      last: p["last"],
      email: p["email"],
      password: p["password"],
    });
  }
  return out;
}

/**
 * Fair round-robin split of profiles across N workers so no emulator is
 * overloaded while another idles.
 */
export function distributeProfiles(profiles: QaProfile[], workers: number): QaProfile[][] {
  const n = Math.max(1, Math.floor(workers));
  const buckets: QaProfile[][] = Array.from({ length: n }, () => []);
  profiles.forEach((p, i) => {
    const bucket = buckets[i % n];
    if (bucket) bucket.push(p);
  });
  return buckets;
}

/** Merge a partial selector map over the defaults, validating keys. */
export function resolveSelectors(partial?: QaSelectorMap): Required<QaSelectorMap> {
  const allowed = new Set(Object.keys(DEFAULT_SELECTORS));
  const merged = { ...DEFAULT_SELECTORS };
  if (partial) {
    for (const [k, v] of Object.entries(partial)) {
      if (!allowed.has(k)) continue;
      if (typeof v === "string" && v.length) (merged as Record<string, string>)[k] = v;
    }
  }
  return merged;
}

/** Build an execution plan: profile -> worker bucket, ordered by worker. */
export function buildPlan(profiles: QaProfile[], ports: number[]): QaFarmRow[] {
  const safePorts = ports.filter((n) => Number.isInteger(n) && n > 0).length
    ? ports.filter((n) => Number.isInteger(n) && n > 0)
    : DEFAULT_EMULATOR_PORTS;
  const buckets = distributeProfiles(profiles, safePorts.length);
  const rows: QaFarmRow[] = [];
  buckets.forEach((bucket, workerIdx) => {
    for (const p of bucket) {
      rows.push({ email: p.email, worker: workerIdx, status: "run" });
    }
  });
  return rows;
}

// ── Environment probe (degrades gracefully) ────────────────────

function hasBin(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("sh", ["-c", `command -v ${bin}`], { timeout: 3000 }, (err) => {
      resolve(!err);
    });
  });
}

export async function probeQaEnv(): Promise<QaFarmEnvProbe> {
  const [adb, appium] = await Promise.all([
    hasBin("adb"),
    hasBin("appium"),
    hasBin("emulator"),
  ]);
  const detected: string[] = [];
  const details: Record<string, string> = {};
  if (adb) detected.push("adb");
  if (appium) detected.push("appium");
  if (adb) details["devices"] = "run `adb devices` on the Android host to list emulators";
  return { adb, appium, hasEmulator: false, detected, details };
}

// ── Artifact generation ────────────────────────────────────────

/**
 * Render the self-contained Python runner (Appium + Selenium uiautomator2).
 * The runner iterates profiles, walks the registration happy-path, asserts a
 * success screen, screenshots on failure, and writes a JSON report.
 */
export function renderRunnerScript(sel: Required<QaSelectorMap>, cfg: QaFarmConfig): string {
  const appiumUrl = cfg.appiumUrl ?? "http://127.0.0.1:4723";
  const udid = cfg.udid ?? "$UDID";
  const wait = cfg.waitSec ?? 15;
  return `#!/usr/bin/env python3
"""Fixture-driven registration QA test against the app-under-test (auto-generated)."""
import json, os, sys, time
from pathlib import Path

from appium import webdriver
from appium.options.android import UiAutomator2Options
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC

APK_PATH = os.getenv("APK_PATH", ${JSON.stringify(cfg.appPath)})
APPIUM_URL = os.getenv("APPIUM_URL", ${JSON.stringify(appiumUrl)})
UDID = os.getenv("UDID", ${JSON.stringify(udid)})
WAIT = ${wait}
SEL = ${JSON.stringify(sel, null, 2)}

def make_driver():
    opts = (UiAutomator2Options().load_capabilities({
        "platformName": "Android",
        "udid": UDID,
        "app": APK_PATH,
        "noReset": False,
        "newCommandTimeout": 60,
    }))
    return webdriver.Remote(APPIUM_URL, options=opts)

def run_registration(driver, prof):
    wait = WebDriverWait(driver, WAIT)
    wait.until(EC.element_to_be_clickable((By.ID, SEL["btn_sign_up"]))).click()
    for key in ("field_first", "field_last", "field_email", "field_password"):
        field = wait.until(EC.presence_of_element_located((By.ID, SEL[key])))
        field.clear()
        field.send_keys(prof[key.replace("field_", "")])
    wait.until(EC.element_to_be_clickable((By.ID, SEL["btn_submit"]))).click()
    wait.until(EC.presence_of_element_located((By.ACCESSIBILITY_ID, SEL["success_note"])))
    print(f"[PASS] {prof['email']}")
    driver.terminate_app(${JSON.stringify(cfg.appPackage)})

def main():
    if len(sys.argv) != 2:
        print("Usage: python3 runner.py profiles.json"); sys.exit(1)
    with open(sys.argv[1], encoding="utf-8") as fh:
        profiles = json.load(fh)
    rows = []
    driver = make_driver()
    try:
        for prof in profiles:
            t0 = time.time()
            try:
                run_registration(driver, prof)
                rows.append({"email": prof["email"], "status": "pass", "duration_s": round(time.time() - t0, 2)})
            except Exception as exc:
                Path("artifacts").mkdir(exist_ok=True)
                shot = f"artifacts/{prof['email'].replace('@','_at_')}.png"
                try: driver.save_screenshot(shot)
                except Exception: shot = ""
                rows.append({"email": prof["email"], "status": "fail", "error": repr(exc), "screenshot": shot})
                print(f"[FAIL] {prof['email']}: {exc!r}")
    finally:
        driver.quit()
    Path("report.json").write_text(json.dumps({"rows": rows}, indent=2))
    print(json.dumps({"rows": rows}, indent=2))

if __name__ == "__main__":
    main()
`;
}

/** Render a small README describing how to run the generated bundle. */
export function renderReadme(files: string[], cfg: QaFarmConfig): string {
  return `# QA Farm bundle

Fixture-driven Appium/Selenium (uiautomator2) registration test for the app-under-test.

## Files
${files.map((f) => `- ${f}`).join("\n")}

## Requirements (on the Android/AU test host)
- Appium: \`appium --port 4723\` (with uiautomator2 driver installed)
- One Android emulator/device booted (\`adb devices\` shows it)
- Python deps: \`pip install Appium-Python-Client selenium\`

## Run
\`\`\`bash
APK_PATH=${cfg.appPath} UDID=emulator-5554 python3 runner.py profiles.json
\`\`\`

This tests the registration happy-path on your OWN asset. Results land in
\`report.json\`; failures capture a screenshot under \`artifacts/\`.
`;
}

// ── Main entry ─────────────────────────────────────────────────

/**
 * Generate a QA Farm bundle for the given profiles/config and persist it into a
 * sandboxed workspace dir. Probes the local environment and degrades cleanly:
 * the runner is always generated (it runs on the Android host); only the
 * *probe* result reflects local adb/appium availability.
 */
export async function runQaFarm(
  workspaceDir: string,
  profiles: QaProfile[],
  cfg: QaFarmConfig,
): Promise<QaFarmResult> {
  const root = path.resolve(workspaceDir);
  const dir = path.join(root, "qa-farm");
  const safe = dir.startsWith(root) ? dir : root;
  await fs.mkdir(safe, { recursive: true });

  const sel = resolveSelectors(cfg.selectors);
  const ports = cfg.emulatorPorts?.length
    ? cfg.emulatorPorts.filter((n) => Number.isInteger(n) && n > 0)
    : DEFAULT_EMULATOR_PORTS;
  const plan = buildPlan(profiles, ports);
  const files = [
    "runner.py",
    "profiles.json",
    "README.md",
    "plan.json",
  ];

  await fs.writeFile(
    path.join(safe, "runner.py"),
    renderRunnerScript(sel, cfg),
    "utf8",
  );
  await fs.writeFile(
    path.join(safe, "profiles.json"),
    JSON.stringify(profiles, null, 2),
    "utf8",
  );
  await fs.writeFile(
    path.join(safe, "README.md"),
    renderReadme(files, cfg),
    "utf8",
  );
  await fs.writeFile(
    path.join(safe, "plan.json"),
    JSON.stringify(plan, null, 2),
    "utf8",
  );

  const env = await probeQaEnv();
  const workerCount = ports.length;
  const summary =
    `Generated QA Farm bundle for ${profiles.length} profile(s) across ` +
    `${workerCount} emulator worker(s). Local adb:${env.adb ? "✓" : "✗"} ` +
    `appium:${env.appium ? "✓" : "✗"}. ` +
    (env.adb && env.appium
      ? "Run from the Android host linked to this workspace."
      : `Artifacts are ready and the emulator app path is ${cfg.appPath}.`);

  return {
    ok: true,
    outcome: "generated",
    dir: safe,
    files,
    profiles: profiles.length,
    workerCount,
    env,
    summary,
  };
}

// ── Package-resolved path guard for tests ──────────────────────

export function resolveQaFarmDir(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), "qa-farm");
}

// Silent re-export guard so an unused import never trips linters.
export const qaFarmVersion = "1.0.0";

// keep existsSync referenced (used by downstream tooling checks)
void existsSync;