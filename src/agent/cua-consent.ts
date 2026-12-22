import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type CuaAppDecision = "allow" | "deny" | "ask";

export interface CuaAppRule {
  app: string;
  decision: CuaAppDecision;
  updatedAt: number;
}

export interface CuaConsentEvaluation {
  app: string;
  decision: CuaAppDecision;
  reason: string;
  matchedDefaultDeny?: boolean;
}

const DEFAULT_CONSENT_FILE = path.join(os.homedir(), ".lightcode4-cua-consent.json");

/**
 * Sensitive OS applications denied by default for autonomous Computer Use
 * (inspired by DeepSeek Harness per-app CUA consent guardrails).
 */
export const DEFAULT_DENIED_CUA_APPS = [
  "Keychain Access",
  "Passwords",
  "1Password",
  "Bitwarden",
  "System Settings",
  "System Preferences",
  "Mail",
  "Messages",
  "Banking",
];

function normApp(name: string): string {
  return name.trim().toLowerCase().replace(/\.app$/i, "");
}

/** Detect the currently focused macOS application name (returns null on non-macOS or failure). */
export function getFrontmostAppName(): Promise<string | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "osascript",
      ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { timeout: 2500 },
      (err, stdout) => {
        resolve(!err && stdout.trim() ? stdout.trim() : null);
      },
    );
  });
}

/**
 * Per-App Granular Computer-Use Consent Policy:
 * Gates GUI automation actions per target application instead of an all-or-nothing toggle.
 */
export class CuaConsentPolicy {
  private readonly storeFile: string;

  constructor(storeFile: string = DEFAULT_CONSENT_FILE) {
    this.storeFile = storeFile;
  }

  async listRules(): Promise<CuaAppRule[]> {
    try {
      const raw = await readFile(this.storeFile, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as CuaAppRule[]) : [];
    } catch {
      return [];
    }
  }

  async setRule(app: string, decision: CuaAppDecision): Promise<CuaAppRule> {
    const clean = app.trim();
    if (!clean) throw new Error("App name is required");
    const list = await this.listRules();
    const key = normApp(clean);
    const entry: CuaAppRule = { app: clean, decision, updatedAt: Date.now() };
    const next = [entry, ...list.filter((r) => normApp(r.app) !== key)];
    await mkdir(path.dirname(this.storeFile), { recursive: true });
    await writeFile(this.storeFile, JSON.stringify(next, null, 2), "utf8");
    return entry;
  }

  async removeRule(app: string): Promise<boolean> {
    const key = normApp(app);
    const list = await this.listRules();
    const next = list.filter((r) => normApp(r.app) !== key);
    if (next.length === list.length) return false;
    await writeFile(this.storeFile, JSON.stringify(next, null, 2), "utf8");
    return true;
  }

  async evaluate(appName: string): Promise<CuaConsentEvaluation> {
    const clean = appName.trim() || "Unknown";
    const key = normApp(clean);
    const rules = await this.listRules();
    const explicit = rules.find((r) => normApp(r.app) === key);
    if (explicit) {
      return {
        app: clean,
        decision: explicit.decision,
        reason: `Explicit per-app CUA rule for "${explicit.app}": ${explicit.decision}`,
      };
    }
    const deniedDefault = DEFAULT_DENIED_CUA_APPS.find((d) => normApp(d) === key || key.includes(normApp(d)));
    if (deniedDefault) {
      return {
        app: clean,
        decision: "deny",
        matchedDefaultDeny: true,
        reason: `Blocked by default CUA safety list ("${deniedDefault}"). Explicitly allow via /api/cua/consent to override.`,
      };
    }
    return {
      app: clean,
      decision: "ask",
      reason: `No explicit CUA consent rule for "${clean}" — prompting user before GUI control.`,
    };
  }
}
