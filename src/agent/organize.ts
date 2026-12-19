import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionStore, type SessionMetaRecord } from "./session.ts";
import { ShareStore, type ShareRecord } from "./artifact-sharing.ts";
import type { ToolDefinition, ToolOutput } from "./types.ts";

/**
 * Organization layer (parity with the Claude app's chat tags, profiles, and the
 * Explore page of shared artifacts):
 *  - Chat tags & cost codes, stored in each session's meta record.
 *  - Switchable assistant profiles (persona / system-prompt presets).
 *  - An Explore index over shared artifacts (built on ShareStore).
 */

// ---------------------------------------------------------------- chat tags

export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9._-]/g, "");
}

/** Pure: apply tag add/remove + optional cost code to a session meta record. */
export function applyChatTags(
  meta: SessionMetaRecord,
  change: { add?: string[]; remove?: string[]; costCode?: string | null },
): SessionMetaRecord {
  const current = new Set((meta.tags ?? []).map(normalizeTag).filter(Boolean));
  for (const t of change.add ?? []) {
    const n = normalizeTag(t);
    if (n) current.add(n);
  }
  for (const t of change.remove ?? []) current.delete(normalizeTag(t));
  const next: SessionMetaRecord = { ...meta, tags: [...current].sort() };
  if (change.costCode === null) delete next.costCode;
  else if (change.costCode !== undefined) next.costCode = change.costCode.trim() || undefined;
  return next;
}

/** Pure: session ids whose meta carries `tag` (and/or `costCode`). */
export function filterSessionsByTag(
  metaMap: Record<string, SessionMetaRecord>,
  opts: { tag?: string; costCode?: string },
): string[] {
  const tag = opts.tag ? normalizeTag(opts.tag) : undefined;
  return Object.entries(metaMap)
    .filter(([, m]) => {
      if (tag && !(m.tags ?? []).map(normalizeTag).includes(tag)) return false;
      if (opts.costCode && m.costCode !== opts.costCode) return false;
      return true;
    })
    .map(([id]) => id);
}

// ------------------------------------------------------------------ profiles

export interface AssistantProfile {
  id: string;
  name: string;
  systemPrompt?: string;
  model?: string;
  temperature?: number;
  builtIn?: boolean;
  createdAt: number;
}

interface ProfileState {
  version: 1;
  profiles: AssistantProfile[];
  activeId: string;
}

export const DEFAULT_PROFILES: AssistantProfile[] = [
  { id: "default", name: "Default", builtIn: true, createdAt: 0 },
  {
    id: "concise",
    name: "Concise",
    systemPrompt: "Answer as briefly as correctness allows. Prefer bullet points and code over prose.",
    builtIn: true,
    createdAt: 0,
  },
  {
    id: "architect",
    name: "Architect",
    systemPrompt:
      "Think at the system level first: surface trade-offs, failure modes, and interfaces before code. Recommend, don't enumerate.",
    builtIn: true,
    createdAt: 0,
  },
];

export class ProfileStore {
  private filePath: string;
  private state: ProfileState | null = null;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "profiles.json");
  }

  private async load(): Promise<ProfileState> {
    if (this.state) return this.state;
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as ProfileState;
      if (parsed && Array.isArray(parsed.profiles)) {
        // Ensure built-ins always exist.
        const ids = new Set(parsed.profiles.map((p) => p.id));
        for (const b of DEFAULT_PROFILES) if (!ids.has(b.id)) parsed.profiles.push(b);
        this.state = { version: 1, profiles: parsed.profiles, activeId: parsed.activeId || "default" };
        return this.state;
      }
    } catch {
      /* fall through to defaults */
    }
    this.state = { version: 1, profiles: [...DEFAULT_PROFILES], activeId: "default" };
    return this.state;
  }

  private async save(): Promise<void> {
    if (!this.state) return;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  async list(): Promise<AssistantProfile[]> {
    return (await this.load()).profiles;
  }

  async getActive(): Promise<AssistantProfile> {
    const s = await this.load();
    return s.profiles.find((p) => p.id === s.activeId) ?? s.profiles[0]!;
  }

  async setActive(id: string): Promise<AssistantProfile> {
    const s = await this.load();
    const found = s.profiles.find((p) => p.id === id);
    if (!found) throw new Error(`No profile "${id}"`);
    s.activeId = id;
    await this.save();
    return found;
  }

  async upsert(p: Omit<AssistantProfile, "createdAt" | "builtIn"> & { createdAt?: number }): Promise<AssistantProfile> {
    const s = await this.load();
    const existing = s.profiles.find((x) => x.id === p.id);
    if (existing?.builtIn) throw new Error(`Cannot modify built-in profile "${p.id}"`);
    const profile: AssistantProfile = {
      id: p.id,
      name: p.name,
      systemPrompt: p.systemPrompt,
      model: p.model,
      temperature: p.temperature,
      createdAt: existing?.createdAt ?? p.createdAt ?? Date.now(),
    };
    s.profiles = [...s.profiles.filter((x) => x.id !== p.id), profile];
    await this.save();
    return profile;
  }

  async remove(id: string): Promise<void> {
    const s = await this.load();
    const found = s.profiles.find((x) => x.id === id);
    if (found?.builtIn) throw new Error(`Cannot delete built-in profile "${id}"`);
    s.profiles = s.profiles.filter((x) => x.id !== id);
    if (s.activeId === id) s.activeId = "default";
    await this.save();
  }
}

// ------------------------------------------------------------------- explore

export interface ExploreEntry {
  token: string;
  title: string;
  kind: ShareRecord["kind"];
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  createdBy?: string;
  views: number;
}

/** Pure: build the Explore listing from raw share records (active, searchable). */
export function buildExploreIndex(
  records: ShareRecord[],
  opts: { query?: string; kind?: ShareRecord["kind"]; now?: number } = {},
): ExploreEntry[] {
  const now = opts.now ?? Date.now();
  const q = opts.query?.trim().toLowerCase();
  return records
    .filter((r) => !r.revokedAt)
    .filter((r) => !r.expiresAt || r.expiresAt > now)
    .filter((r) => !r.maxViews || r.views < r.maxViews)
    .filter((r) => !opts.kind || r.kind === opts.kind)
    .filter((r) => !q || `${r.title} ${r.filename}`.toLowerCase().includes(q))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => ({
      token: r.token,
      title: r.title,
      kind: r.kind,
      filename: r.filename,
      mimeType: r.mimeType,
      sizeBytes: r.sizeBytes,
      createdAt: r.createdAt,
      createdBy: r.createdBy,
      views: r.views,
    }));
}

// --------------------------------------------------------------------- tools

export interface OrganizeToolDeps {
  sessionDir?: string;
  profilesPath?: string;
  shareWorkspaceDir?: string;
}

export function createOrganizeTools(deps: OrganizeToolDeps = {}): ToolDefinition[] {
  const sessionDir = deps.sessionDir ?? path.join(os.homedir(), ".harness", "sessions");
  const profiles = new ProfileStore(deps.profilesPath);

  const tagChatTool: ToolDefinition<{ sessionId: string; add?: string[]; remove?: string[]; costCode?: string }> = {
    name: "tag_chat",
    description: "Add or remove tags (and an optional cost code) on a chat session for organizing/billing.",
    category: "organize",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        add: { type: "array", items: { type: "string" } },
        remove: { type: "array", items: { type: "string" } },
        costCode: { type: "string", description: "Cost/billing code; empty string clears it." },
      },
      required: ["sessionId"],
    },
    async execute(args): Promise<ToolOutput> {
      const store = new SessionStore(sessionDir);
      const all = await store.readAllMeta();
      const current = all[args.sessionId] ?? {};
      const next = applyChatTags(current, {
        add: args.add,
        remove: args.remove,
        costCode: args.costCode === undefined ? undefined : args.costCode === "" ? null : args.costCode,
      });
      await store.updateMeta(args.sessionId, next);
      return {
        content: `Chat "${args.sessionId}" tags: [${(next.tags ?? []).join(", ")}]${next.costCode ? ` · cost=${next.costCode}` : ""}.`,
        metadata: { tags: next.tags ?? [], costCode: next.costCode },
      };
    },
  };

  const listTaggedChatsTool: ToolDefinition<{ tag?: string; costCode?: string }> = {
    name: "list_tagged_chats",
    description: "List chat session ids filtered by tag and/or cost code.",
    category: "organize",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { tag: { type: "string" }, costCode: { type: "string" } },
    },
    async execute(args): Promise<ToolOutput> {
      const store = new SessionStore(sessionDir);
      const ids = filterSessionsByTag(await store.readAllMeta(), { tag: args.tag, costCode: args.costCode });
      return { content: ids.length ? ids.join("\n") : "(no matching chats)", metadata: { count: ids.length, ids } };
    },
  };

  const listProfilesTool: ToolDefinition<Record<string, never>> = {
    name: "list_profiles",
    description: "List assistant profiles and show which is active.",
    category: "organize",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute(): Promise<ToolOutput> {
      const [all, active] = await Promise.all([profiles.list(), profiles.getActive()]);
      return {
        content: all.map((p) => `${p.id === active.id ? "* " : "  "}${p.id} — ${p.name}`).join("\n"),
        metadata: { activeId: active.id, profiles: all.map((p) => p.id) },
      };
    },
  };

  const setProfileTool: ToolDefinition<{ id: string }> = {
    name: "set_profile",
    description: "Switch the active assistant profile by id.",
    category: "organize",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async execute(args): Promise<ToolOutput> {
      try {
        const p = await profiles.setActive(args.id);
        return { content: `Active profile is now "${p.id}" (${p.name}).`, metadata: { activeId: p.id } };
      } catch (e) {
        return { content: e instanceof Error ? e.message : String(e), isError: true };
      }
    },
  };

  const saveProfileTool: ToolDefinition<{ id: string; name: string; systemPrompt?: string; model?: string; temperature?: number }> = {
    name: "save_profile",
    description: "Create or update a custom assistant profile (persona / system prompt preset).",
    category: "organize",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        systemPrompt: { type: "string" },
        model: { type: "string" },
        temperature: { type: "number" },
      },
      required: ["id", "name"],
    },
    async execute(args): Promise<ToolOutput> {
      try {
        const p = await profiles.upsert(args);
        return { content: `Saved profile "${p.id}".`, metadata: { id: p.id } };
      } catch (e) {
        return { content: e instanceof Error ? e.message : String(e), isError: true };
      }
    },
  };

  const exploreTool: ToolDefinition<{ query?: string; kind?: "artifact" | "file" }> = {
    name: "explore_shared",
    description: "Browse shared artifacts & files (the Explore page): active shares, newest first, optional search/kind.",
    category: "organize",
    readOnly: true,
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, kind: { type: "string", enum: ["artifact", "file"] } },
    },
    async execute(args, ctx): Promise<ToolOutput> {
      const store = new ShareStore(deps.shareWorkspaceDir ?? ctx.workspaceDir);
      const entries = buildExploreIndex(await store.list(), { query: args.query, kind: args.kind });
      return {
        content: entries.length
          ? entries.map((e) => `${e.title} — ${e.kind}/${e.filename} (${e.sizeBytes}B, ${e.views} views)`).join("\n")
          : "(no shared artifacts)",
        metadata: { count: entries.length, entries },
      };
    },
  };

  return [tagChatTool, listTaggedChatsTool, listProfilesTool, setProfileTool, saveProfileTool, exploreTool] as ToolDefinition[];
}
