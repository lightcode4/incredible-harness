import path from "node:path";
import os from "node:os";

/**
 * Hard-denied sensitive paths even when a workspace or broad access is granted.
 */
const SENSITIVE_SEGMENTS = [
  "/.ssh/",
  "/.aws/",
  "/.gnupg/",
  "/.kube/",
  "/.config/gcloud/",
  "/.git/config",
  "/library/keychains/",
  "/appdata/local/google/chrome/user data/",
  "/appdata/roaming/mozilla/firefox/profiles/",
];

/**
 * Sanitize a chat/session ID into a safe single directory slug.
 * Prevents `.` / `..` / path separators from escaping the workspace root.
 */
export function sanitizeChatSlug(rawId: string): string {
  const cleaned = String(rawId ?? "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\]+/g, "_")
    .replace(/\.+/g, "_")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || "default_chat";
}

/**
 * Check if a resolved path points to a hard-denied credential/system location.
 */
export function isSensitivePath(absPath: string): boolean {
  const norm = absPath.replace(/\\/g, "/").toLowerCase() + "/";
  for (const seg of SENSITIVE_SEGMENTS) {
    if (norm.includes(seg)) return true;
  }
  const home = os.homedir().replace(/\\/g, "/").toLowerCase();
  if (
    norm.startsWith(`${home}/.ssh/`) ||
    norm.startsWith(`${home}/.aws/`) ||
    norm.startsWith(`${home}/.gnupg/`)
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve `relPath` strictly inside `workspaceRoot`.
 * Rejects path traversal, duplicate Windows drive prefixes, absolute escapes,
 * and hard-denied credential paths.
 */
export function resolveContainedPath(
  workspaceRoot: string,
  relPath: string,
): { ok: true; absPath: string } | { ok: false; reason: string } {
  const raw = String(relPath ?? "").trim();
  if (!raw) return { ok: false, reason: "Empty path" };
  if (/^[a-zA-Z]:[a-zA-Z]:/.test(raw)) {
    return { ok: false, reason: "Malformed duplicate Windows drive prefix" };
  }
  const rootAbs = path.resolve(workspaceRoot);
  const targetAbs = path.resolve(rootAbs, raw);
  const rootWithSep = rootAbs.endsWith(path.sep) ? rootAbs : rootAbs + path.sep;
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootWithSep)) {
    return { ok: false, reason: `Path escapes workspace root: ${raw}` };
  }
  if (isSensitivePath(targetAbs)) {
    return { ok: false, reason: `Access to sensitive credential path denied: ${raw}` };
  }
  return { ok: true, absPath: targetAbs };
}
