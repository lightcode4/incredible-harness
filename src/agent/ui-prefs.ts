import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * FR-U02 · The rail you left is the rail you get back.
 *
 * A collapsed rail is a preference, not a view state: it has to be true for the
 * next window, the next boot and the pop-out, which means it has to live next to
 * the workspace and not in one renderer's memory. This store is deliberately
 * small and closed — a facade, not a junk drawer — so a typo in the dashboard
 * fails loudly instead of writing a key nothing will ever read.
 */

export const UI_PREF_KEYS = ["railCollapsed"] as const;
export type UiPrefKey = (typeof UI_PREF_KEYS)[number];
export type UiPrefs = Partial<Record<UiPrefKey, boolean>>;

function isKey(key: string): key is UiPrefKey {
  return (UI_PREF_KEYS as readonly string[]).includes(key);
}

export function uiPrefsPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "ui-prefs.json");
}

export class UiPrefsStore {
  private readonly file: string;

  constructor(workspaceDir: string) {
    this.file = uiPrefsPath(workspaceDir);
  }

  async all(): Promise<UiPrefs> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Record<string, unknown>;
      const out: UiPrefs = {};
      for (const [k, v] of Object.entries(raw)) {
        if (isKey(k) && typeof v === "boolean") out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  /**
   * Merge a patch. Keys outside the whitelist are an error, not a silent drop:
   * a dashboard that writes `railCollapsedd` should find out now.
   */
  async patch(patch: Record<string, unknown>): Promise<UiPrefs> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("ui-prefs patch must be an object");
    const entries = Object.entries(patch);
    if (entries.length === 0) throw new Error("ui-prefs patch is empty");
    for (const [k, v] of entries) {
      if (!isKey(k)) throw new Error(`unknown ui preference "${k}" (known: ${UI_PREF_KEYS.join(", ")})`);
      if (typeof v !== "boolean") throw new Error(`ui preference "${k}" must be a boolean`);
    }
    const next = { ...(await this.all()), ...(patch as UiPrefs) };
    await mkdir(path.dirname(this.file), { recursive: true });
    // Write-then-rename: a crash mid-write must not leave an unreadable prefs file
    // that silently expands the rail on next boot.
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await rename(tmp, this.file);
    return next;
  }
}
