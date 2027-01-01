import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_PRIVACY_SETTINGS,
  loadPrivacySettings,
  privacySettingsPath,
  privacyView,
  savePrivacySettings,
  type PrivacySettings,
} from "../../agent/privacy.ts";

/**
 * FR-G09 · HTTP surface for the privacy settings.
 *
 * These routes exist so the controls are reachable from the UI, not merely
 * described in a document: `GET /api/privacy` returns the settings, the named
 * data folders and the cloud-deletion note; `POST /api/privacy` changes one or
 * more of the three booleans. Anything else in the body is ignored, and a
 * non-boolean value is a 400 rather than a quiet coercion — "off" that silently
 * became "on" is the failure this whole feature exists to prevent.
 */

export interface PrivacyRouteDeps {
  homeDir?: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

const KEYS: Array<keyof PrivacySettings> = [
  "memoryCloudOptIn",
  "cloudTeasersEnabled",
  "anonymousCounts",
];

export async function handlePrivacyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PrivacyRouteDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/privacy" && !url.pathname.startsWith("/api/privacy/")) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  try {
    if (req.method === "GET") {
      const view = await privacyView(deps.homeDir);
      deps.sendJson(res, 200, { ok: true, ...view, settingsPath: privacySettingsPath(deps.homeDir) });
      return true;
    }

    const body = await deps.readJsonBody<Record<string, unknown>>(req);
    const patch: Partial<PrivacySettings> = {};
    for (const key of KEYS) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") {
        deps.sendJson(res, 400, { ok: false, error: `${key} must be a boolean` });
        return true;
      }
      patch[key] = body[key] as boolean;
    }
    if (Object.keys(patch).length === 0) {
      deps.sendJson(res, 400, {
        ok: false,
        error: `Provide at least one of: ${KEYS.join(", ")}`,
      });
      return true;
    }
    const settings = await savePrivacySettings(patch, deps.homeDir);
    deps.sendJson(res, 200, { ok: true, settings, defaults: DEFAULT_PRIVACY_SETTINGS });
    return true;
  } catch (error) {
    deps.sendJson(res, 500, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}
