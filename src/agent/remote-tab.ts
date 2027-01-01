import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * FR-G02 · The phone tab has a name.
 *
 * The phone opens a tab on the harness's own HTTP server. Its name is not
 * cosmetic: it is how a person finds the tab among everything else on their
 * phone, and how they tell two machines apart. Default is "AI Terminal"; the
 * user can rename it and the name is what the page's `<title>` and header show.
 *
 * Two things this module insists on:
 *
 *   1. The name is *text*, not markup. It is escaped at render time and control
 *      characters are stripped, so a name like `<script>alert(1)</script>` shows
 *      up as those characters rather than executing in the phone's tab.
 *   2. Naming never opens the door. The page still requires a valid pairing
 *      token; `remoteTabResponse` returns the 401 before it ever renders a name.
 */

export const DEFAULT_REMOTE_TAB_NAME = "AI Terminal";
const MAX_TAB_NAME = 60;

export function remoteTabSettingsFile(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".lightcode4", "remote-tab.json");
}

/** Strip control characters and collapse whitespace; keep the user's wording. */
export function sanitizeTabName(raw: string): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TAB_NAME);
}

export function escapeHtml(text: string): string {
  return String(text ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

export async function loadRemoteTabName(homeDir: string = os.homedir()): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(remoteTabSettingsFile(homeDir), "utf8")) as {
      tabName?: unknown;
    };
    const name = sanitizeTabName(typeof parsed.tabName === "string" ? parsed.tabName : "");
    return name || DEFAULT_REMOTE_TAB_NAME;
  } catch {
    return DEFAULT_REMOTE_TAB_NAME;
  }
}

export interface RemoteTabSettings {
  tabName: string;
  isDefault: boolean;
}

export async function saveRemoteTabName(
  raw: string,
  homeDir: string = os.homedir(),
): Promise<RemoteTabSettings> {
  const name = sanitizeTabName(raw);
  // An empty name is a reset, not an error: the default is the safe landing spot.
  const stored = name || DEFAULT_REMOTE_TAB_NAME;
  await mkdir(path.dirname(remoteTabSettingsFile(homeDir)), { recursive: true });
  await writeFile(
    remoteTabSettingsFile(homeDir),
    `${JSON.stringify({ tabName: stored }, null, 2)}\n`,
    "utf8",
  );
  return { tabName: stored, isDefault: stored === DEFAULT_REMOTE_TAB_NAME };
}

export async function remoteTabSettings(homeDir: string = os.homedir()): Promise<RemoteTabSettings> {
  const tabName = await loadRemoteTabName(homeDir);
  return { tabName, isDefault: tabName === DEFAULT_REMOTE_TAB_NAME };
}

export interface RemoteTabResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * Decide what `/rc` answers. Separate from the server so the 401-before-render
 * rule is testable: an unauthenticated request never receives a page, let alone
 * a page carrying the tab's name.
 */
export function remoteTabResponse(input: {
  tokenValid: boolean;
  tabName: string;
  workspaceName: string;
  render: (tabName: string, workspaceName: string) => string;
}): RemoteTabResponse {
  if (!input.tokenValid) {
    return {
      status: 401,
      contentType: "text/plain; charset=utf-8",
      body:
        "Invalid or expired Remote Control token. Start /rc in LightCode4 to get a fresh pairing link.",
    };
  }
  const tabName = sanitizeTabName(input.tabName) || DEFAULT_REMOTE_TAB_NAME;
  return {
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: input.render(tabName, input.workspaceName),
  };
}
