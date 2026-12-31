import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  isBlockedWindow,
  requiresExplicitClickApproval,
  checkComputerControlBudget,
  type WindowDescriptor,
  type ComputerControlBudget,
} from "./computer-control-guard.ts";

const execFileAsync = promisify(execFile);

export interface GuardedActionRequest {
  action: "screenshot" | "click" | "type" | "send" | "delete" | "grant_permission";
  window: WindowDescriptor;
  budget: ComputerControlBudget;
  mode: "supervised" | "autonomous";
  userApprovedClick?: boolean;
  outputPath?: string;
}

export async function getActiveWindowMac(): Promise<WindowDescriptor> {
  if (process.platform !== "darwin") {
    return { appName: "unknown" };
  }
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { timeout: 3000 },
    );
    return { appName: stdout.trim() || "unknown" };
  } catch {
    return { appName: "unknown" };
  }
}

export async function executeGuardedComputerAction(
  req: GuardedActionRequest,
): Promise<{ ok: true; detail: string } | { ok: false; reason: string; needsClickApproval?: boolean }> {
  const blocked = isBlockedWindow(req.window);
  if (blocked.blocked) {
    return { ok: false, reason: blocked.reason || "Window is blocked" };
  }
  const budgetCheck = checkComputerControlBudget(req.budget);
  if (!budgetCheck.ok) {
    return { ok: false, reason: budgetCheck.reason };
  }
  if (requiresExplicitClickApproval(req.action, req.mode) && !req.userApprovedClick) {
    return {
      ok: false,
      reason: `Action "${req.action}" requires explicit click approval in ${req.mode} mode`,
      needsClickApproval: true,
    };
  }
  req.budget.stepsUsed += 1;
  if (req.action === "screenshot" && process.platform === "darwin" && req.outputPath) {
    await execFileAsync("screencapture", ["-x", req.outputPath], { timeout: 5000 });
    return { ok: true, detail: `Captured screen to ${req.outputPath}` };
  }
  return { ok: true, detail: `Executed guarded action: ${req.action}` };
}
