/**
 * The minimum tool surface a full agent is supposed to have.
 *
 * This exists because capability kept depending on which door you came in
 * through. `task_write` was in the dashboard's own registry and nowhere else, so
 * `harness run` had no todo list; `run_tests` was in nobody's. Both were found by
 * hand, months apart, and each time the fix was to add one more `register` to one
 * more list — which is how the next one gets missed.
 *
 * A floor is cheap to check and impossible to forget: `AgentHarness` verifies the
 * registry it ends up holding against a tier, and a surface that legitimately
 * runs narrower (a read-only subagent, an eval harness with a fixed tool set)
 * has to say so out loud with `capabilityFloor`.
 *
 * The rule for the list: a tool belongs here only if an agent that cannot call it
 * is unable to do the job it was given — read, edit, look around, run, track,
 * verify. Optional surface (web, media, notebooks, MCP) never belongs here.
 */

export type CapabilityFloor = "core" | "chat" | "readonly" | "none";

/**
 * Every full agent: read, edit, search, run, plan, verify.
 * `tool_search` is here because the rest of the catalog is deferred behind it —
 * without it a harness holding 60 tools can still only see a handful.
 */
export const CORE_TOOL_FLOOR = [
  "read_file",
  "write_file",
  "edit_file",
  "list_files",
  "grep",
  "run_shell",
  "task_write",
  "run_tests",
  "tool_search",
] as const;

/**
 * The dashboard's global chat session: no folder edits and no shell by design
 * (its system prompt says so), but web search, artifacts, document reading and a
 * task list. Enforced because the prompt promises those by name — a promise with
 * no tool behind it is how a model ends up claiming it searched the web.
 */
export const CHAT_TOOL_FLOOR = [
  "web_search",
  "fetch_url",
  "create_artifact",
  // The chat prompt promises PDFs/DOCX/PPTX/XLSX and archives by naming them, so
  // the readers are part of the surface, not optional extras: chat has no shell
  // and no read_file, and a reader that quietly disappears leaves a user with a
  // model that says it read their deck.
  "read_pdf",
  "read_document",
  "read_archive",
  "read_media",
  "task_write",
  "tool_search",
] as const;

/** A deliberately narrowed agent that may still inspect the workspace. */
export const READONLY_TOOL_FLOOR = ["read_file", "list_files", "grep", "tool_search"] as const;

export interface FloorReport {
  ok: boolean;
  floor: CapabilityFloor;
  missing: string[];
  /** Tools present but not required — reported for the audit, never enforced. */
  extra: number;
}

export class ToolFloorError extends Error {
  readonly missing: string[];
  readonly floor: CapabilityFloor;

  constructor(floor: CapabilityFloor, missing: string[], surface: string) {
    super(
      `${surface} is missing required tools for the "${floor}" floor: ${missing.join(", ")}. ` +
        `Register them, or pass capabilityFloor: "readonly" | "none" with a comment saying why this surface is narrower.`,
    );
    this.name = "ToolFloorError";
    this.missing = missing;
    this.floor = floor;
  }
}

/** Pure check, so the audit script and the constructor agree by construction. */
export function checkToolFloor(floor: CapabilityFloor, names: Iterable<string>): FloorReport {
  const present = new Set(names);
  if (floor === "none") return { ok: true, floor, missing: [], extra: present.size };
  const required =
    floor === "core" ? CORE_TOOL_FLOOR : floor === "chat" ? CHAT_TOOL_FLOOR : READONLY_TOOL_FLOOR;
  const missing = required.filter((name) => !present.has(name));
  return { ok: missing.length === 0, floor, missing, extra: present.size };
}
