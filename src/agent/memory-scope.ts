/**
 * FR-L05 · Memory scoping and sensitivity.
 *
 * Three separate promises, kept separate here because they fail differently:
 *
 *   project   — a project id tags new memories and scopes what a conversation
 *               receives. Setting it applies to *future* requests: nothing already
 *               stored is moved or rewritten.
 *   switch    — one per-conversation checkbox decides whether memories are sent to
 *               the model at all. Off means off, not "some".
 *   sensitive — excluded from every request and from anything that would be
 *               embedded, and omitted from the Markdown export while the JSON
 *               export keeps the flag. The export divergence is deliberate: the
 *               Markdown file is the thing people paste into a chat, the JSON file
 *               is the backup.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MemoryItem } from "./customization.ts";

export interface ConversationScope {
  /** False means this conversation receives no memories at all. */
  sendMemories: boolean;
  /** Project id that scopes this conversation (and tags what it saves). */
  projectId?: string;
}

export interface MemoryScopeState {
  /** Per-conversation overrides; a missing entry uses the defaults. */
  conversations: Record<string, ConversationScope>;
  defaults: ConversationScope;
}

export type MemoryExclusionReason = "switched off" | "sensitive" | "other project";

export interface MemoryFilterResult {
  included: MemoryItem[];
  excluded: Array<{ key: string; reason: MemoryExclusionReason }>;
  sendMemories: boolean;
  projectId?: string;
}

/**
 * What one request may see.
 *
 * Order matters: the switch is absolute (it also suppresses global memories), then
 * sensitivity, then project scope. A memory with no project id belongs to every
 * conversation, which is what makes an existing store useful after someone sets a
 * project id for the first time.
 */
export function filterMemoriesForRequest(items: MemoryItem[], scope: ConversationScope): MemoryFilterResult {
  const projectId = (scope.projectId || "").trim();
  if (!scope.sendMemories) {
    return {
      included: [],
      excluded: items.map((i) => ({ key: i.key, reason: "switched off" as const })),
      sendMemories: false,
      projectId: projectId || undefined,
    };
  }
  const included: MemoryItem[] = [];
  const excluded: Array<{ key: string; reason: MemoryExclusionReason }> = [];
  for (const item of items) {
    if (item.sensitive) {
      excluded.push({ key: item.key, reason: "sensitive" });
      continue;
    }
    const itemProject = (item.projectId || "").trim();
    if (projectId && itemProject && itemProject !== projectId) {
      excluded.push({ key: item.key, reason: "other project" });
      continue;
    }
    included.push(item);
  }
  return { included, excluded, sendMemories: true, projectId: projectId || undefined };
}

/** The subset allowed into any embedding/vector index. Sensitivity outranks scope. */
export function embeddableMemories(items: MemoryItem[]): MemoryItem[] {
  return items.filter((i) => !i.sensitive);
}

/** Markdown export: drops sensitive entries and project-scoped entries entirely. */
export function memoryMarkdownExport(items: MemoryItem[]): string {
  const kept = items.filter((i) => !i.sensitive && !(i.projectId || "").trim());
  const omitted = items.length - kept.length;
  const lines = ["# Workspace memory", ""];
  if (omitted > 0) {
    lines.push(`> ${omitted} entr${omitted === 1 ? "y is" : "ies are"} omitted from this export: sensitive memories and project-scoped memories are never written to Markdown.`, "");
  }
  if (!kept.length) {
    lines.push("_No shareable memories._");
    return lines.join("\n") + "\n";
  }
  for (const item of kept) {
    lines.push(`- **${item.key}**: ${item.value}` + (item.tags.length ? ` _(${item.tags.join(", ")})_` : ""));
  }
  return lines.join("\n") + "\n";
}

/** JSON export: everything, flags intact — this is the backup, not the paste. */
export function memoryJsonExport(items: MemoryItem[]): string {
  return (
    JSON.stringify(
      {
        version: 1,
        exportedAt: Date.now(),
        count: items.length,
        sensitiveCount: items.filter((i) => i.sensitive).length,
        projectCount: items.filter((i) => (i.projectId || "").trim()).length,
        memories: items.map((i) => ({
          key: i.key,
          value: i.value,
          tags: i.tags,
          updatedAt: i.updatedAt,
          sensitive: Boolean(i.sensitive),
          projectId: (i.projectId || "").trim() || null,
        })),
      },
      null,
      2,
    ) + "\n"
  );
}

export function memoryScopePath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "memory-scope.json");
}

const DEFAULT_SCOPE: ConversationScope = { sendMemories: true };

/**
 * The scope store. Strict on read: a corrupt entry falls back to "send, no project"
 * rather than silently muting a conversation — a half-written file must not turn
 * the model's memory off.
 */
export class MemoryScopeStore {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  path(): string {
    return memoryScopePath(this.workspaceDir);
  }

  async state(): Promise<MemoryScopeState> {
    const empty: MemoryScopeState = { conversations: {}, defaults: { ...DEFAULT_SCOPE } };
    try {
      const raw = JSON.parse(await readFile(this.path(), "utf8")) as Partial<MemoryScopeState>;
      const defaults: ConversationScope = {
        sendMemories: raw?.defaults?.sendMemories !== false,
        projectId: typeof raw?.defaults?.projectId === "string" ? raw.defaults.projectId : undefined,
      };
      const conversations: Record<string, ConversationScope> = {};
      for (const [id, v] of Object.entries(raw?.conversations ?? {})) {
        if (!v || typeof v !== "object") continue;
        conversations[id] = {
          sendMemories: v.sendMemories !== false,
          projectId: typeof v.projectId === "string" ? v.projectId : undefined,
        };
      }
      return { conversations, defaults };
    } catch {
      return empty;
    }
  }

  /** What one conversation gets. Falls back to the defaults it never overrode. */
  async forConversation(conversationId: string): Promise<ConversationScope> {
    const state = await this.state();
    const own = state.conversations[conversationId];
    return {
      sendMemories: own?.sendMemories ?? state.defaults.sendMemories,
      projectId: (own?.projectId ?? state.defaults.projectId) || undefined,
    };
  }

  /**
   * Patch one conversation. `projectId: ""` clears it, and an explicit `undefined`
   * leaves it alone — the two are different requests.
   */
  async patchConversation(
    conversationId: string,
    patch: { sendMemories?: boolean; projectId?: string | null },
  ): Promise<ConversationScope> {
    const id = String(conversationId || "").trim();
    if (!id) throw new Error("conversationId is required");
    if (patch.sendMemories !== undefined && typeof patch.sendMemories !== "boolean") {
      throw new Error("sendMemories must be a boolean");
    }
    if (patch.projectId !== undefined && patch.projectId !== null && typeof patch.projectId !== "string") {
      throw new Error("projectId must be a string");
    }
    const state = await this.state();
    const current = state.conversations[id] ?? await this.forConversation(id);
    const next: ConversationScope = { ...current };
    if (patch.sendMemories !== undefined) next.sendMemories = patch.sendMemories;
    if (patch.projectId !== undefined) {
      const cleaned = (patch.projectId ?? "").trim();
      if (cleaned) next.projectId = cleaned;
      else delete next.projectId;
    }
    state.conversations[id] = next;
    const file = this.path();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    // Same tmp+rename as every other switch: a killed write must not mute memory.
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await rename(tmp, file);
    return next;
  }
}
