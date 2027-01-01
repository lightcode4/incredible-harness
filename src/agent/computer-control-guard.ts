/**
 * Computer-control safety guard:
 * - Hard-blocks terminals, password managers, credential dialogs, security settings,
 *   elevated windows, and LightCode4's own window.
 * - Suppresses screenshots/typing when a password field has focus.
 * - Enforces bounded step/time budgets (default 25 steps / 8 minutes).
 */

export interface WindowDescriptor {
  appName: string;
  bundleId?: string;
  title?: string;
  isElevated?: boolean;
  isPasswordFieldFocused?: boolean;
}

export interface ComputerControlBudget {
  maxSteps: number;
  maxDurationMs: number;
  stepsUsed: number;
  startedAt: number;
}

const BLOCKED_APPS = [
  "terminal",
  "iterm",
  "iterm2",
  "warp",
  "alacritty",
  "kitty",
  "powershell",
  "cmd.exe",
  "windowsterminal",
  "1password",
  "bitwarden",
  "keepass",
  "keychain access",
  "passwords",
  "lastpass",
  "dashlane",
  "system settings",
  "system preferences",
  "lightcode4",
];

const SENSITIVE_ACTIONS = new Set(["send", "buy", "purchase", "delete", "grant_permission", "submit_payment"]);

export function isBlockedWindow(win: WindowDescriptor): { blocked: boolean; reason?: string } {
  if (win.isElevated) return { blocked: true, reason: "Elevated/administrator windows are always blocked" };
  if (win.isPasswordFieldFocused) return { blocked: true, reason: "Password fields are suppressed from capture and input" };
  // Fail closed: if the OS could not identify the frontmost app — no usable app
  // name (empty or the driver's "unknown" sentinel) and no bundle id — we cannot
  // know the surface is safe, so block rather than act blind.
  const appName = (win.appName || "").trim().toLowerCase();
  const bundleId = (win.bundleId || "").trim();
  if ((!appName || appName === "unknown") && !bundleId) {
    return { blocked: true, reason: "Cannot identify the frontmost window" };
  }
  const hay = `${win.appName || ""} ${win.bundleId || ""} ${win.title || ""}`.toLowerCase();
  for (const term of BLOCKED_APPS) {
    if (hay.includes(term)) {
      return { blocked: true, reason: `Blocked sensitive surface: ${term}` };
    }
  }
  return { blocked: false };
}

export function requiresExplicitClickApproval(action: string, mode: "supervised" | "autonomous"): boolean {
  if (mode === "supervised") return true;
  return SENSITIVE_ACTIONS.has(action.toLowerCase());
}

export function createComputerControlBudget(maxSteps = 25, maxDurationMs = 8 * 60 * 1000): ComputerControlBudget {
  return { maxSteps, maxDurationMs, stepsUsed: 0, startedAt: Date.now() };
}

export function checkComputerControlBudget(budget: ComputerControlBudget, now = Date.now()): { ok: true } | { ok: false; reason: string } {
  if (budget.stepsUsed >= budget.maxSteps) {
    return { ok: false, reason: `Step limit reached (${budget.maxSteps})` };
  }
  if (now - budget.startedAt > budget.maxDurationMs) {
    return { ok: false, reason: `Time limit exceeded (${Math.round(budget.maxDurationMs / 1000)}s)` };
  }
  return { ok: true };
}
