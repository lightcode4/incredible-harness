import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  checkComputerControlBudget,
  createComputerControlBudget,
  isBlockedWindow,
  requiresExplicitClickApproval,
} from "../../src/agent/computer-control-guard.ts";

/**
 * The computer-control guard decides whether the agent may click/type into the
 * frontmost window. It must fail closed: block sensitive surfaces AND block when
 * the window cannot be identified, since acting blind is the dangerous default.
 */
export function register(th: TestHarness): void {
  th.test("guard: blocks sensitive surfaces, elevated and password fields", () => {
    expect(isBlockedWindow({ appName: "Terminal" }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "1Password 8" }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "System Settings" }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "LightCode4" }).blocked).toBe(true);
    // matched anywhere in app/bundle/title
    expect(isBlockedWindow({ appName: "Safari", title: "Keychain Access" }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "Safari", isElevated: true }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "Safari", isPasswordFieldFocused: true }).blocked).toBe(true);
  });

  th.test("guard: allows an ordinary, identified window", () => {
    expect(isBlockedWindow({ appName: "Safari" }).blocked).toBe(false);
    expect(isBlockedWindow({ appName: "TextEdit", bundleId: "com.apple.TextEdit" }).blocked).toBe(false);
  });

  th.test("guard: fails closed when the frontmost window cannot be identified", () => {
    // empty / whitespace / null / the driver's "unknown" sentinel all block
    expect(isBlockedWindow({ appName: "" }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "   " }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: undefined as unknown as string }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "unknown" }).blocked).toBe(true);
    expect(isBlockedWindow({ appName: "UNKNOWN" }).blocked).toBe(true);
    // ...unless a bundle id still identifies it
    expect(isBlockedWindow({ appName: "unknown", bundleId: "com.apple.Safari" }).blocked).toBe(false);
  });

  th.test("guard: supervised mode always needs click approval; autonomous only for sensitive actions", () => {
    expect(requiresExplicitClickApproval("click", "supervised")).toBe(true);
    expect(requiresExplicitClickApproval("click", "autonomous")).toBe(false);
    expect(requiresExplicitClickApproval("buy", "autonomous")).toBe(true);
    expect(requiresExplicitClickApproval("Submit_Payment", "autonomous")).toBe(true);
  });

  th.test("guard: budget enforces step and time limits", () => {
    const b = createComputerControlBudget(2, 1000);
    expect(checkComputerControlBudget(b).ok).toBe(true);
    b.stepsUsed = 2;
    expect(checkComputerControlBudget(b).ok).toBe(false);
    const b2 = createComputerControlBudget(25, 1000);
    expect(checkComputerControlBudget(b2, b2.startedAt + 1001).ok).toBe(false);
  });
}
