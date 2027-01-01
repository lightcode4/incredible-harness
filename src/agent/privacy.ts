import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * FR-G09 · Privacy controls.
 *
 * Three promises, each of which is easy to break while looking implemented:
 *
 *   1. Memory stays on the machine unless the user opts in (default: off).
 *      "Opt-in" must be a gate in the write path, not a checkbox in a panel: a
 *      checkbox that nobody consults is a decoration.
 *   2. Anonymous action counts never carry *which model* was used, nor prompts.
 *      So the payload is built from a whitelist of fields, never from the event
 *      object — a blacklist of known-bad keys rots the moment a field is added.
 *   3. The data folders are named as the real absolute paths on this machine,
 *      so "where is my data" has an answer that can be opened in Finder.
 *
 * The suite's job is the sentence in the spec: turn the opt-in off, write a
 * memory, and watch the network stay silent.
 */

export interface PrivacySettings {
  /** Send new memories to a configured cloud endpoint. Default: off. */
  memoryCloudOptIn: boolean;
  /** Show "add more to the cloud" teasers. Default: off — off means no nagging. */
  cloudTeasersEnabled: boolean;
  /** Send anonymous counts of action names. Default: off. */
  anonymousCounts: boolean;
}

export const DEFAULT_PRIVACY_SETTINGS: PrivacySettings = {
  memoryCloudOptIn: false,
  cloudTeasersEnabled: false,
  anonymousCounts: false,
};

/** Where the deletion path lives, quoted verbatim wherever a cloud offer appears. */
export const CLOUD_DELETION_NOTE =
  "Deleting your cloud account deletes the memories and account record held there. " +
  "Memories written while cloud sync was off were never uploaded, so they are not in that account — " +
  "they live only in the local data folders listed here, and deleting them is a local file operation.";

export function privacyDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".lightcode4");
}

export function privacySettingsPath(homeDir: string = os.homedir()): string {
  return path.join(privacyDir(homeDir), "privacy.json");
}

function coerceSettings(raw: unknown): PrivacySettings {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = (key: keyof PrivacySettings): boolean =>
    typeof obj[key] === "boolean" ? (obj[key] as boolean) : DEFAULT_PRIVACY_SETTINGS[key];
  return {
    memoryCloudOptIn: pick("memoryCloudOptIn"),
    cloudTeasersEnabled: pick("cloudTeasersEnabled"),
    anonymousCounts: pick("anonymousCounts"),
  };
}

/**
 * Read the settings. A missing or corrupt file yields the defaults instead of
 * throwing: a broken preferences file must not be able to switch uploads *on*,
 * and it must not take the app down either.
 */
export async function loadPrivacySettings(homeDir: string = os.homedir()): Promise<PrivacySettings> {
  try {
    const raw = await readFile(privacySettingsPath(homeDir), "utf8");
    return coerceSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PRIVACY_SETTINGS };
  }
}

export async function savePrivacySettings(
  patch: Partial<PrivacySettings>,
  homeDir: string = os.homedir(),
): Promise<PrivacySettings> {
  const current = await loadPrivacySettings(homeDir);
  const next = coerceSettings({ ...current, ...patch });
  await mkdir(privacyDir(homeDir), { recursive: true });
  await writeFile(privacySettingsPath(homeDir), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

export interface DataFolder {
  label: string;
  path: string;
  exists: boolean;
  holds: string;
}

/**
 * The named list of real folders. Paths are absolute and resolved from the same
 * home directory the rest of the app uses, so this cannot drift into
 * "somewhere under the app bundle".
 */
export async function dataFolders(homeDir: string = os.homedir()): Promise<DataFolder[]> {
  const base = privacyDir(homeDir);
  const specs: Array<{ label: string; rel: string; holds: string }> = [
    { label: "Chats", rel: "chats", holds: "chat transcripts and imported conversations" },
    { label: "Memory", rel: "memory", holds: "memories written by the agent (local unless cloud opt-in is on)" },
    { label: "Models", rel: "models", holds: "downloaded model weights" },
    { label: "Modules", rel: "modules", holds: "module state and configuration" },
    { label: "Logs", rel: "logs", holds: "run logs and audit trails" },
  ];
  const out: DataFolder[] = [];
  for (const spec of specs) {
    const abs = path.join(base, spec.rel);
    let exists = false;
    try {
      exists = (await stat(abs)).isDirectory();
    } catch {
      exists = false;
    }
    out.push({ label: spec.label, path: abs, exists, holds: spec.holds });
  }
  return out;
}

export interface MemoryEntry {
  text: string;
  ts?: string;
  tags?: string[];
}

export interface MemoryWriteResult {
  /** Always local-first: the memory is on disk before any upload is considered. */
  storedAt: string;
  uploaded: boolean;
  /** Present when an upload was attempted and failed; the local copy still stands. */
  uploadError?: string;
}

export interface WriteMemoryOptions {
  homeDir?: string;
  settings: PrivacySettings;
  /** Cloud endpoint. Opt-in alone never invents a destination. */
  cloudEndpoint?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Write a memory. Local file first, then — only if the user opted in *and* a
 * destination exists — one upload attempt. A failed upload never loses the
 * local copy, and never retries behind the user's back.
 */
export async function writeMemoryEntry(
  entry: MemoryEntry,
  options: WriteMemoryOptions,
): Promise<MemoryWriteResult> {
  const home = options.homeDir ?? os.homedir();
  const dir = path.join(privacyDir(home), "memory");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "memory.jsonl");
  const record = {
    text: entry.text,
    ts: entry.ts ?? new Date().toISOString(),
    ...(entry.tags?.length ? { tags: entry.tags } : {}),
  };
  await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");

  if (!options.settings.memoryCloudOptIn || !options.cloudEndpoint) {
    return { storedAt: file, uploaded: false };
  }
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const res = await doFetch(options.cloudEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "memory", memory: record }),
    });
    if (!res.ok) return { storedAt: file, uploaded: false, uploadError: `HTTP ${res.status}` };
    return { storedAt: file, uploaded: true };
  } catch (error) {
    return {
      storedAt: file,
      uploaded: false,
      uploadError: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface AnonymousCountEvent {
  /** The only field that is ever transmitted. */
  action: string;
  /** Ignored on purpose — kept in the type so tests can prove it is dropped. */
  model?: string;
  prompt?: string;
}

export interface AnonymousCountsPayload {
  v: 1;
  app: "lightcode4";
  counts: Record<string, number>;
}

/**
 * Build the anonymous counter payload, or null when the user has not opted in.
 * Built from a whitelist of `action` names: a model name or prompt attached to
 * the event cannot reach the wire, including fields that do not exist yet.
 */
export function anonymousCountsPayload(
  events: AnonymousCountEvent[],
  settings: PrivacySettings,
): AnonymousCountsPayload | null {
  if (!settings.anonymousCounts) return null;
  const counts: Record<string, number> = {};
  for (const event of events) {
    const action = typeof event.action === "string" ? event.action.trim() : "";
    if (!action) continue;
    counts[action] = (counts[action] ?? 0) + 1;
  }
  return { v: 1, app: "lightcode4", counts };
}

export interface PrivacyView {
  settings: PrivacySettings;
  folders: DataFolder[];
  cloudDeletionNote: string;
  /** Plain statements of what does and does not leave the machine. */
  leavesMachine: string[];
  staysLocal: string[];
}

export async function privacyView(homeDir: string = os.homedir()): Promise<PrivacyView> {
  const settings = await loadPrivacySettings(homeDir);
  const folders = await dataFolders(homeDir);
  return {
    settings,
    folders,
    cloudDeletionNote: CLOUD_DELETION_NOTE,
    leavesMachine: [
      settings.memoryCloudOptIn
        ? "new memories, to the cloud endpoint you configured"
        : "nothing: memory cloud opt-in is off",
      settings.anonymousCounts
        ? "a count per action name — never which model, never a prompt"
        : "nothing: anonymous counts are off",
    ],
    staysLocal: [
      "chat transcripts",
      "memories written while cloud opt-in was off",
      "model weights and module state",
      "approval and audit records",
    ],
  };
}

export function renderPrivacy(view: PrivacyView): string {
  const onOff = (v: boolean) => (v ? "on" : "off");
  const lines = [
    "LightCode⁴ privacy",
    `  memory cloud opt-in : ${onOff(view.settings.memoryCloudOptIn)}`,
    `  cloud teasers       : ${onOff(view.settings.cloudTeasersEnabled)}`,
    `  anonymous counts    : ${onOff(view.settings.anonymousCounts)}`,
    "",
    "Data folders on this machine:",
    ...view.folders.map(
      (f) => `  ${f.label.padEnd(8)} ${f.path}${f.exists ? "" : " (not created yet)"} — ${f.holds}`,
    ),
    "",
    "Leaves the machine:",
    ...view.leavesMachine.map((l) => `  - ${l}`),
    "Stays local:",
    ...view.staysLocal.map((l) => `  - ${l}`),
    "",
    view.cloudDeletionNote,
  ];
  return lines.join("\n");
}
