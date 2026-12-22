import { randomBytes, randomUUID } from "node:crypto";
import { getTeamCrypto, isSealedEnvelope, type SealedEnvelope } from "./team-crypto.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type TeamRole = "owner" | "admin" | "member" | "viewer";

export interface TeamMember {
  id: string;
  name: string;
  handle: string;
  email?: string;
  role: TeamRole;
  color: string;
  avatarUrl?: string;
  githubLogin?: string;
  githubUrl?: string;
  joinedAt: number;
}

export interface TeamGroup {
  id: string;
  name: string;
  description: string;
  memberIds: string[];
  projectIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface TeamInvite {
  token: string;
  role: TeamRole;
  teamId?: string;
  projectId?: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedCount: number;
}

export interface TeamMessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface TeamMessage {
  id: string;
  projectId: string; // "general" or project id
  memberId: string;
  authorName: string;
  authorColor: string;
  /** Empty when the message is sealed at rest (see `sealed`). Decrypted on read. */
  text: string;
  kind: "chat" | "handoff" | "system";
  /** Optional linked AI chat session id/title for one-click Thread Handoffs. */
  sessionId?: string;
  sessionTitle?: string;
  /** Optional shared file/image attachments posted with the message. */
  attachments?: TeamMessageAttachment[];
  createdAt: number;
  /** AES-256-GCM envelope stored in team.json when encryption is on. */
  sealed?: SealedEnvelope;
}

export interface TeamNote {
  id: string;
  projectId: string;
  title: string;
  /** Empty on disk when sealed at rest; decrypted on load. */
  content: string;
  authorId: string;
  authorName: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  sealed?: SealedEnvelope;
}

export interface TeamSharedFile {
  id: string;
  projectId: string;
  name: string;
  /** Relative path inside workspace (either `.harness/team-files/...` or a workspace file). */
  storedPath: string;
  mimeType: string;
  sizeBytes: number;
  sharedById: string;
  sharedByName: string;
  note?: string;
  createdAt: number;
}

export interface TeamTask {
  id: string;
  projectId: string; // "general" or project id
  title: string;
  assigneeId?: string;
  status: "todo" | "in_progress" | "done";
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeamStateData {
  members: TeamMember[];
  teams: TeamGroup[];
  invites: TeamInvite[];
  messages: TeamMessage[];
  tasks: TeamTask[];
  notes: TeamNote[];
  sharedFiles: TeamSharedFile[];
}

const AVATAR_PALETTE = [
  "#8b6c35",
  "#d97757",
  "#10a37f",
  "#6366f1",
  "#0ea5e9",
  "#a855f7",
  "#e11d48",
  "#ca8a04",
];

function pickColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length]!;
}

function toHandle(name: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 18);
  return clean || "member";
}

/**
 * Multi-user Team, People, Invite Links, Shared Project Feed & Collaborative Tasks store.
 * Persists cleanly in `<workspace>/.harness/team.json` for git & LAN collaboration.
 */
export class TeamStore {
  private readonly filePath: string;
  private readonly workspaceDir: string;
  /** Seal message bodies at rest (default true; team.json is meant to be shared/committed). */
  private readonly encrypt: boolean;

  constructor(workspaceDir: string, options: { encrypt?: boolean } = {}) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath = path.join(this.workspaceDir, ".harness", "team.json");
    this.encrypt = options.encrypt ?? true;
  }

  private defaultOwner(): TeamMember {
    let username = "Owner";
    try {
      username = os.userInfo().username || "Owner";
    } catch {}
    const display = username.charAt(0).toUpperCase() + username.slice(1);
    return {
      id: "mem_owner",
      name: display,
      handle: toHandle(username),
      role: "owner",
      color: "#8b6c35",
      joinedAt: Date.now(),
    };
  }

  async load(): Promise<TeamStateData> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TeamStateData>;
      const data: TeamStateData = {
        members: Array.isArray(parsed.members) && parsed.members.length > 0 ? parsed.members : [this.defaultOwner()],
        teams: Array.isArray(parsed.teams) ? parsed.teams : [],
        invites: Array.isArray(parsed.invites) ? parsed.invites : [],
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        sharedFiles: Array.isArray(parsed.sharedFiles) ? parsed.sharedFiles : [],
      };
      // Decrypt on the way out so every caller (UI, SSE broadcast, CLI) sees plaintext,
      // while the file on disk keeps ciphertext.
      if (data.messages.some((m) => isSealedEnvelope(m.sealed))) {
        data.messages = await Promise.all(data.messages.map((m) => this.unseal(m)));
      }
      if (data.notes.some((n) => isSealedEnvelope(n.sealed))) {
        data.notes = await Promise.all(data.notes.map((n) => this.unsealNote(n)));
      }
      return data;
    } catch {
      return {
        members: [this.defaultOwner()],
        teams: [],
        invites: [],
        messages: [],
        tasks: [],
        notes: [],
        sharedFiles: [],
      };
    }
  }

  /** Decrypt one note if it carries an envelope; leave legacy plaintext untouched. */
  private async unsealNote(note: TeamNote): Promise<TeamNote> {
    if (!isSealedEnvelope(note.sealed)) return note;
    try {
      const content = await getTeamCrypto(this.workspaceDir).open(note.sealed);
      return { ...note, content };
    } catch {
      return { ...note, content: "[sealed — key unavailable]" };
    }
  }

  /** Decrypt one message if it carries an envelope; leave legacy plaintext untouched. */
  private async unseal(msg: TeamMessage): Promise<TeamMessage> {
    if (!isSealedEnvelope(msg.sealed)) return msg;
    try {
      const text = await getTeamCrypto(this.workspaceDir).open(msg.sealed);
      return { ...msg, text };
    } catch {
      // A key rotation or a clone without the key: keep the record, mark it unreadable
      // rather than pretending the message was empty.
      return { ...msg, text: "[sealed — key unavailable]" };
    }
  }

  /** Number of messages stored as ciphertext (observability for the settings panel). */
  async sealedCount(): Promise<number> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<TeamStateData>;
      return (raw.messages ?? []).filter((m) => isSealedEnvelope(m.sealed)).length;
    } catch {
      return 0;
    }
  }

  async encryptionInfo(): Promise<{ enabled: boolean; keyId?: string; sealedMessages: number }> {
    const sealedMessages = await this.sealedCount();
    if (!this.encrypt) return { enabled: false, sealedMessages };
    const keyId = await getTeamCrypto(this.workspaceDir).keyId().catch(() => undefined);
    return { enabled: true, keyId, sealedMessages };
  }

  private async save(data: TeamStateData): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    // load() hands out plaintext for sealed messages, so writing that object straight
    // back would leak the very text the envelope protects. Any message that has an
    // envelope is written with an empty `text` field no matter what the caller holds.
    const onDisk: TeamStateData = {
      ...data,
      messages: data.messages.map((m) => (isSealedEnvelope(m.sealed) ? { ...m, text: "" } : m)),
      notes: (data.notes ?? []).map((n) => (isSealedEnvelope(n.sealed) ? { ...n, content: "" } : n)),
    };
    await writeFile(this.filePath, JSON.stringify(onDisk, null, 2) + "\n", "utf8");
  }

  /**
   * One-shot migration: seal every legacy plaintext message in place.
   *
   * Encryption-on-by-default only protects messages written *after* the upgrade; an
   * existing team.json keeps its history in the clear. Running this rewrites that
   * history as ciphertext, keeping ids, authorship and timestamps. Idempotent.
   */
  async migrateToEncrypted(): Promise<{
    migrated: number;
    alreadySealed: number;
    skippedEmpty: number;
    keyId?: string;
  }> {
    const data = await this.load();
    const result = { migrated: 0, alreadySealed: 0, skippedEmpty: 0, keyId: undefined as string | undefined };
    if (!this.encrypt) return result;
    const crypto = getTeamCrypto(this.workspaceDir);
    result.keyId = await crypto.keyId().catch(() => undefined);

    for (const msg of data.messages) {
      if (isSealedEnvelope(msg.sealed)) {
        result.alreadySealed += 1;
        continue;
      }
      if (!msg.text) {
        result.skippedEmpty += 1;
        continue;
      }
      msg.sealed = await crypto.seal(msg.text);
      msg.text = "";
      result.migrated += 1;
    }

    if (result.migrated > 0) await this.save(data);
    return result;
  }

  async addMember(input: {
    name: string;
    email?: string;
    handle?: string;
    role?: TeamRole;
    avatarUrl?: string;
    githubLogin?: string;
    githubUrl?: string;
  }): Promise<TeamMember> {
    const data = await this.load();
    const ghLogin = input.githubLogin?.trim().replace(/^@/, "") || undefined;
    if (ghLogin) {
      const existing = data.members.find((m) => m.githubLogin?.toLowerCase() === ghLogin.toLowerCase());
      if (existing) {
        if (input.avatarUrl) existing.avatarUrl = input.avatarUrl;
        if (input.githubUrl) existing.githubUrl = input.githubUrl;
        if (input.name?.trim()) existing.name = input.name.trim();
        await this.save(data);
        return existing;
      }
    }
    const name = input.name.trim() || ghLogin || "Teammate";
    const member: TeamMember = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      name,
      handle: (input.handle?.trim() || ghLogin || toHandle(name)).replace(/^@/, ""),
      email: input.email?.trim() || undefined,
      role: input.role ?? "member",
      color: pickColor(name + Date.now()),
      avatarUrl: input.avatarUrl || undefined,
      githubLogin: ghLogin,
      githubUrl: input.githubUrl || (ghLogin ? `https://github.com/${ghLogin}` : undefined),
      joinedAt: Date.now(),
    };
    data.members.push(member);
    await this.save(data);
    return member;
  }

  async updateMember(
    id: string,
    patch: Partial<Pick<TeamMember, "name" | "email" | "role" | "handle" | "avatarUrl" | "githubLogin" | "githubUrl">>,
  ): Promise<TeamMember | undefined> {
    const data = await this.load();
    const target = data.members.find((m) => m.id === id);
    if (!target) return undefined;
    if (patch.name !== undefined && patch.name.trim()) target.name = patch.name.trim();
    if (patch.email !== undefined) target.email = patch.email.trim() || undefined;
    if (patch.handle !== undefined && patch.handle.trim()) target.handle = patch.handle.trim().replace(/^@/, "");
    if (patch.role !== undefined) target.role = patch.role;
    if (patch.avatarUrl !== undefined) target.avatarUrl = patch.avatarUrl || undefined;
    if (patch.githubLogin !== undefined) {
      const gh = patch.githubLogin.trim().replace(/^@/, "");
      target.githubLogin = gh || undefined;
      if (gh && !patch.githubUrl) target.githubUrl = `https://github.com/${gh}`;
    }
    if (patch.githubUrl !== undefined) target.githubUrl = patch.githubUrl.trim() || undefined;
    await this.save(data);
    return target;
  }

  async removeMember(id: string): Promise<boolean> {
    const data = await this.load();
    if (data.members.length <= 1) return false;
    const before = data.members.length;
    data.members = data.members.filter((m) => m.id !== id);
    if (data.members.length === before) return false;
    for (const t of data.teams) {
      t.memberIds = t.memberIds.filter((mid) => mid !== id);
    }
    await this.save(data);
    return true;
  }

  async createTeam(input: {
    name: string;
    description?: string;
    memberIds?: string[];
    projectIds?: string[];
  }): Promise<TeamGroup> {
    const data = await this.load();
    const now = Date.now();
    const team: TeamGroup = {
      id: `team_${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || "New Team",
      description: input.description?.trim() || "",
      memberIds: Array.from(new Set(input.memberIds ?? [data.members[0]?.id].filter(Boolean) as string[])),
      projectIds: Array.from(new Set(input.projectIds ?? [])),
      createdAt: now,
      updatedAt: now,
    };
    data.teams.unshift(team);
    await this.save(data);
    return team;
  }

  async updateTeam(
    id: string,
    patch: Partial<Pick<TeamGroup, "name" | "description" | "memberIds" | "projectIds">>,
  ): Promise<TeamGroup | undefined> {
    const data = await this.load();
    const target = data.teams.find((t) => t.id === id);
    if (!target) return undefined;
    if (patch.name !== undefined && patch.name.trim()) target.name = patch.name.trim();
    if (patch.description !== undefined) target.description = patch.description.trim();
    if (patch.memberIds !== undefined) target.memberIds = Array.from(new Set(patch.memberIds));
    if (patch.projectIds !== undefined) target.projectIds = Array.from(new Set(patch.projectIds));
    target.updatedAt = Date.now();
    await this.save(data);
    return target;
  }

  async deleteTeam(id: string): Promise<boolean> {
    const data = await this.load();
    const next = data.teams.filter((t) => t.id !== id);
    if (next.length === data.teams.length) return false;
    data.teams = next;
    await this.save(data);
    return true;
  }

  async createInvite(input: {
    role?: TeamRole;
    teamId?: string;
    projectId?: string;
    createdBy?: string;
    expiresInHours?: number;
  }): Promise<TeamInvite> {
    const data = await this.load();
    const now = Date.now();
    const hours = Math.min(720, Math.max(1, input.expiresInHours ?? 168));
    const invite: TeamInvite = {
      token: randomBytes(12).toString("base64url"),
      role: input.role ?? "member",
      teamId: input.teamId || undefined,
      projectId: input.projectId || undefined,
      createdBy: input.createdBy || data.members[0]?.id || "mem_owner",
      createdAt: now,
      expiresAt: now + hours * 3600_000,
      usedCount: 0,
    };
    data.invites.unshift(invite);
    data.invites = data.invites.slice(0, 30);
    await this.save(data);
    return invite;
  }

  async acceptInvite(input: {
    token: string;
    name: string;
    email?: string;
  }): Promise<{ ok: boolean; member?: TeamMember; invite?: TeamInvite; error?: string }> {
    const data = await this.load();
    const inv = data.invites.find((i) => i.token === input.token.trim());
    if (!inv) return { ok: false, error: "Invite link not found or revoked." };
    if (inv.expiresAt < Date.now()) return { ok: false, error: "Invite link has expired." };

    const name = input.name.trim() || "Teammate";
    const member: TeamMember = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      name,
      handle: toHandle(name),
      email: input.email?.trim() || undefined,
      role: inv.role,
      color: pickColor(name + Date.now()),
      joinedAt: Date.now(),
    };
    data.members.push(member);
    inv.usedCount++;

    if (inv.teamId) {
      const team = data.teams.find((t) => t.id === inv.teamId);
      if (team && !team.memberIds.includes(member.id)) {
        team.memberIds.push(member.id);
        team.updatedAt = Date.now();
      }
    }

    data.messages.push({
      id: `msg_${randomUUID().slice(0, 8)}`,
      projectId: inv.projectId || "general",
      memberId: member.id,
      authorName: member.name,
      authorColor: member.color,
      text: `${member.name} joined the team as ${member.role}.`,
      kind: "system",
      createdAt: Date.now(),
    });
    if (data.messages.length > 300) data.messages = data.messages.slice(-300);

    await this.save(data);
    return { ok: true, member, invite: inv };
  }

  async peekInvite(token: string): Promise<{
    ok: boolean;
    invite?: TeamInvite;
    teamName?: string;
    inviterName?: string;
    error?: string;
  }> {
    const data = await this.load();
    const inv = data.invites.find((i) => i.token === token.trim());
    if (!inv) return { ok: false, error: "Invite link not found or revoked." };
    if (inv.expiresAt < Date.now()) return { ok: false, error: "Invite link has expired." };
    const team = inv.teamId ? data.teams.find((t) => t.id === inv.teamId) : undefined;
    const inviter = data.members.find((m) => m.id === inv.createdBy);
    return {
      ok: true,
      invite: inv,
      teamName: team?.name,
      inviterName: inviter?.name,
    };
  }

  async revokeInvite(token: string): Promise<boolean> {
    const data = await this.load();
    const next = data.invites.filter((i) => i.token !== token);
    if (next.length === data.invites.length) return false;
    data.invites = next;
    await this.save(data);
    return true;
  }

  async postMessage(input: {
    projectId?: string;
    memberId?: string;
    text: string;
    kind?: TeamMessage["kind"];
    sessionId?: string;
    sessionTitle?: string;
    attachments?: TeamMessageAttachment[];
  }): Promise<TeamMessage> {
    const data = await this.load();
    const author =
      data.members.find((m) => m.id === input.memberId) ?? data.members[0] ?? this.defaultOwner();
    const plainText = input.text.trim();
    const sealed = this.encrypt ? await getTeamCrypto(this.workspaceDir).seal(plainText).catch(() => undefined) : undefined;
    const msg: TeamMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      projectId: input.projectId?.trim() || "general",
      memberId: author.id,
      authorName: author.name,
      authorColor: author.color,
      // With sealing on, the plaintext never reaches disk.
      text: sealed ? "" : plainText,
      kind: input.kind ?? "chat",
      ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
      ...(input.sessionTitle?.trim() ? { sessionTitle: input.sessionTitle.trim() } : {}),
      ...(Array.isArray(input.attachments) && input.attachments.length ? { attachments: input.attachments } : {}),
      createdAt: Date.now(),
      ...(sealed ? { sealed } : {}),
    };
    data.messages.push(msg);
    if (data.messages.length > 300) data.messages = data.messages.slice(-300);
    await this.save(data);
    // Callers (SSE broadcast, HTTP response) must see the plaintext even though the
    // file now holds only ciphertext.
    return { ...msg, text: plainText };
  }

  async deleteMessage(id: string): Promise<boolean> {
    const data = await this.load();
    const next = data.messages.filter((m) => m.id !== id);
    if (next.length === data.messages.length) return false;
    data.messages = next;
    await this.save(data);
    return true;
  }

  async addTask(input: {
    projectId?: string;
    title: string;
    assigneeId?: string;
    createdBy?: string;
  }): Promise<TeamTask> {
    const data = await this.load();
    const now = Date.now();
    const task: TeamTask = {
      id: `tt_${randomUUID().slice(0, 8)}`,
      projectId: input.projectId?.trim() || "general",
      title: input.title.trim() || "Untitled task",
      assigneeId: input.assigneeId || undefined,
      status: "todo",
      createdBy: input.createdBy || data.members[0]?.id || "mem_owner",
      createdAt: now,
      updatedAt: now,
    };
    data.tasks.unshift(task);
    await this.save(data);
    return task;
  }

  async updateTask(
    id: string,
    patch: Partial<Pick<TeamTask, "title" | "assigneeId" | "status" | "projectId">>,
  ): Promise<TeamTask | undefined> {
    const data = await this.load();
    const target = data.tasks.find((t) => t.id === id);
    if (!target) return undefined;
    if (patch.title !== undefined && patch.title.trim()) target.title = patch.title.trim();
    if (patch.assigneeId !== undefined) target.assigneeId = patch.assigneeId || undefined;
    if (patch.status !== undefined) target.status = patch.status;
    if (patch.projectId !== undefined) target.projectId = patch.projectId || "general";
    target.updatedAt = Date.now();
    await this.save(data);
    return target;
  }

  async deleteTask(id: string): Promise<boolean> {
    const data = await this.load();
    const next = data.tasks.filter((t) => t.id !== id);
    if (next.length === data.tasks.length) return false;
    data.tasks = next;
    await this.save(data);
    return true;
  }

  async addNote(input: {
    title: string;
    content: string;
    projectId?: string;
    authorId?: string;
    pinned?: boolean;
  }): Promise<TeamNote> {
    const data = await this.load();
    const author = data.members.find((m) => m.id === input.authorId) ?? data.members[0] ?? this.defaultOwner();
    const now = Date.now();
    const plainContent = input.content ?? "";
    const sealed = this.encrypt && plainContent
      ? await getTeamCrypto(this.workspaceDir).seal(plainContent).catch(() => undefined)
      : undefined;
    const note: TeamNote = {
      id: `note_${randomUUID().slice(0, 8)}`,
      projectId: input.projectId?.trim() || "general",
      title: input.title.trim() || "Untitled Note",
      content: sealed ? "" : plainContent,
      authorId: author.id,
      authorName: author.name,
      pinned: Boolean(input.pinned),
      createdAt: now,
      updatedAt: now,
      ...(sealed ? { sealed } : {}),
    };
    data.notes.unshift(note);
    if (data.notes.length > 200) data.notes = data.notes.slice(0, 200);
    await this.save(data);
    return { ...note, content: plainContent };
  }

  async updateNote(
    id: string,
    patch: Partial<Pick<TeamNote, "title" | "content" | "projectId" | "pinned">>,
  ): Promise<TeamNote | undefined> {
    const data = await this.load();
    const target = data.notes.find((n) => n.id === id);
    if (!target) return undefined;
    if (patch.title !== undefined && patch.title.trim()) target.title = patch.title.trim();
    if (patch.projectId !== undefined) target.projectId = patch.projectId.trim() || "general";
    if (patch.pinned !== undefined) target.pinned = Boolean(patch.pinned);
    let plainContent = target.content;
    if (patch.content !== undefined) {
      plainContent = patch.content;
      const sealed = this.encrypt && plainContent
        ? await getTeamCrypto(this.workspaceDir).seal(plainContent).catch(() => undefined)
        : undefined;
      target.content = sealed ? "" : plainContent;
      if (sealed) target.sealed = sealed;
      else delete target.sealed;
    }
    target.updatedAt = Date.now();
    await this.save(data);
    return { ...target, content: plainContent };
  }

  async deleteNote(id: string): Promise<boolean> {
    const data = await this.load();
    const next = data.notes.filter((n) => n.id !== id);
    if (next.length === data.notes.length) return false;
    data.notes = next;
    await this.save(data);
    return true;
  }

  async addSharedFile(input: {
    name: string;
    storedPath: string;
    mimeType: string;
    sizeBytes: number;
    projectId?: string;
    sharedById?: string;
    note?: string;
  }): Promise<TeamSharedFile> {
    const data = await this.load();
    const sharer = data.members.find((m) => m.id === input.sharedById) ?? data.members[0] ?? this.defaultOwner();
    const rec: TeamSharedFile = {
      id: `tfile_${randomUUID().slice(0, 8)}`,
      projectId: input.projectId?.trim() || "general",
      name: input.name.trim() || path.basename(input.storedPath),
      storedPath: input.storedPath,
      mimeType: input.mimeType || "application/octet-stream",
      sizeBytes: Math.max(0, Math.round(input.sizeBytes || 0)),
      sharedById: sharer.id,
      sharedByName: sharer.name,
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      createdAt: Date.now(),
    };
    data.sharedFiles.unshift(rec);
    if (data.sharedFiles.length > 200) data.sharedFiles = data.sharedFiles.slice(0, 200);
    await this.save(data);
    return rec;
  }

  async deleteSharedFile(id: string): Promise<TeamSharedFile | undefined> {
    const data = await this.load();
    const found = data.sharedFiles.find((f) => f.id === id);
    if (!found) return undefined;
    data.sharedFiles = data.sharedFiles.filter((f) => f.id !== id);
    await this.save(data);
    return found;
  }
}

/** Return non-internal IPv4 LAN addresses so teammates on the same Wi-Fi/VPN can open invite links. */
export function getLocalLanAddresses(): string[] {
  const out: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family === "IPv4" && !addr.internal) {
        out.push(addr.address);
      }
    }
  }
  return out;
}
