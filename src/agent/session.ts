import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { appendJsonlFsync, writeFileAtomic } from "./crash-memory.ts";
import type { Message } from "./types.ts";

export interface SessionEntry {
  type: "meta" | "message";
  timestamp: number;
  sessionId: string;
  meta?: Record<string, unknown>;
  message?: Message;
}

export interface SessionSummary {
  sessionId: string;
  messageCount: number;
  updatedAt: number;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Hidden from the sidebar rail; the transcript is untouched and searchable. */
  dismissed?: boolean;
  mode?: "chat" | "code";
  projectId?: string;
}

export interface SessionMetaRecord {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Hidden from the sidebar rail; the transcript is untouched and searchable. */
  dismissed?: boolean;
  mode?: "chat" | "code";
  projectId?: string;
  /** Set when the last run proposed a plan in plan mode and is awaiting the user's approval. */
  planPending?: boolean;
  /** Free-form labels for organizing chats. */
  tags?: string[];
  /** Optional cost code / billing tag for this chat. */
  costCode?: string;
  /** Set for chats that came from another chatbot's export (e.g. "chatgpt"). */
  importedFrom?: string;
  /** When the import ran (ISO), distinct from when the conversation happened. */
  importedAt?: string;
  /** Original conversation time (ISO) preserved by the importer. */
  createdAt?: string;
  /** How many images were replaced by a placeholder during import. */
  imagePlaceholders?: number;
  /** The persona this chat was last run with, so a voice session can inherit it. */
  persona?: string;
  /** Provider and model last used here, likewise inherited rather than guessed. */
  provider?: string;
  model?: string;
}

export interface SessionSearchHit {
  sessionId: string;
  title?: string;
  mode?: "chat" | "code";
  role: string;
  snippet: string;
  timestamp: number;
}

/**
 * Append-only JSONL session store for persistence, inspection, resume, and branching.
 */
export class SessionStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private filePath(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.dir, `${safeId}.jsonl`);
  }

  async init(sessionId: string, meta?: Record<string, unknown>): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const entry: SessionEntry = {
      type: "meta",
      timestamp: Date.now(),
      sessionId,
      meta,
    };
    await appendJsonlFsync(this.filePath(sessionId), entry as unknown as Record<string, unknown>);
  }

  async appendMessage(sessionId: string, message: Message): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const entry: SessionEntry = {
      type: "message",
      timestamp: Date.now(),
      sessionId,
      message,
    };
    await appendJsonlFsync(this.filePath(sessionId), entry as unknown as Record<string, unknown>);
  }

  async saveMessages(sessionId: string, messages: Message[]): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const lines = messages.map((message) =>
      JSON.stringify({
        type: "message",
        timestamp: message.timestamp ?? Date.now(),
        sessionId,
        message,
      } satisfies SessionEntry),
    );
    await writeFileAtomic(this.filePath(sessionId), lines.join("\n") + (lines.length ? "\n" : ""));
  }

  async loadMessages(sessionId: string): Promise<Message[]> {
    try {
      const raw = await readFile(this.filePath(sessionId), "utf8");
      const messages: Message[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as SessionEntry;
          if (parsed.type === "message" && parsed.message) {
            const m = parsed.message;
            if (m.role === "tool" && typeof m.content === "string" && m.content.length > 60_000) {
              const omitted = m.content.length - 40_000;
              messages.push({
                ...m,
                content: `${m.content.slice(0, 40_000)}\n... [trimmed ${omitted} chars from saved tool output on load]`,
              });
            } else {
              messages.push(m);
            }
          }
        } catch {
          // Skip partial/corrupted JSON line caused by sudden power cut or crash
        }
      }
      return messages;
    } catch {
      return [];
    }
  }

  async fork(sourceSessionId: string, newSessionId: string): Promise<Message[]> {
    const messages = await this.loadMessages(sourceSessionId);
    await this.saveMessages(newSessionId, messages);
    const srcMeta = await this.getMeta(sourceSessionId);
    if (srcMeta?.mode || srcMeta?.projectId) {
      await this.updateMeta(newSessionId, {
        ...(srcMeta.mode ? { mode: srcMeta.mode } : {}),
        ...(srcMeta.projectId ? { projectId: srcMeta.projectId } : {}),
      });
    }
    return messages;
  }

  async delete(sessionId: string): Promise<void> {
    await rm(this.filePath(sessionId), { force: true });
    const all = await this.readAllMeta();
    if (Object.prototype.hasOwnProperty.call(all, sessionId)) {
      delete all[sessionId];
      await mkdir(this.dir, { recursive: true });
      await writeFileAtomic(this.metaPath(), JSON.stringify(all, null, 2));
    }
  }

  private metaPath(): string {
    return path.join(this.dir, "_meta.json");
  }

  async readAllMeta(): Promise<Record<string, SessionMetaRecord>> {
    try {
      const raw = await readFile(this.metaPath(), "utf8");
      return (JSON.parse(raw) as Record<string, SessionMetaRecord>) ?? {};
    } catch {
      return {};
    }
  }

  async getMeta(sessionId: string): Promise<SessionMetaRecord | undefined> {
    const all = await this.readAllMeta();
    return all[sessionId];
  }

  async updateMeta(
    sessionId: string,
    patch: Partial<SessionMetaRecord>,
  ): Promise<SessionMetaRecord> {
    await mkdir(this.dir, { recursive: true });
    const all = await this.readAllMeta();
    const next: SessionMetaRecord = { ...(all[sessionId] ?? {}), ...patch };
    all[sessionId] = next;
    await writeFileAtomic(this.metaPath(), JSON.stringify(all, null, 2) + "\n");
    return next;
  }

  /** Full-text search across every message spoken in all saved chats. */
  async search(query: string, limit = 30): Promise<SessionSearchHit[]> {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const metaMap = await this.readAllMeta();
    const hits: SessionSearchHit[] = [];
    try {
      const files = await readdir(this.dir);
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const sessionId = f.slice(0, -6);
        const meta = metaMap[sessionId];
        const msgs = await this.loadMessages(sessionId);
        // Check title match first
        if (meta?.title && meta.title.toLowerCase().includes(needle)) {
          hits.push({
            sessionId,
            title: meta.title,
            mode: meta.mode,
            role: "title",
            snippet: meta.title,
            timestamp: msgs[msgs.length - 1]?.timestamp ?? 0,
          });
          if (hits.length >= limit) break;
          continue;
        }
        for (const m of msgs) {
          const text = m.content || "";
          const idx = text.toLowerCase().indexOf(needle);
          if (idx >= 0) {
            const start = Math.max(0, idx - 36);
            const end = Math.min(text.length, idx + needle.length + 72);
            const snippet = (start > 0 ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "");
            hits.push({
              sessionId,
              title: meta?.title,
              mode: meta?.mode,
              role: m.role,
              snippet,
              timestamp: m.timestamp ?? 0,
            });
            break; // One best snippet per session
          }
        }
        if (hits.length >= limit) break;
      }
    } catch {
      return [];
    }
    return hits.sort((a, b) => b.timestamp - a.timestamp);
  }

  async list(): Promise<SessionSummary[]> {
    try {
      const [files, metaMap] = await Promise.all([readdir(this.dir), this.readAllMeta()]);
      const summaries: SessionSummary[] = [];
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const sessionId = f.slice(0, -6);
        const raw = await readFile(path.join(this.dir, f), "utf8");
        const lines = raw.split("\n").filter((l) => l.trim());
        let messageCount = 0;
        let updatedAt = 0;
        let firstUserSnippet = "";
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as SessionEntry;
            if (parsed.type === "message") {
              messageCount++;
              if (!firstUserSnippet && parsed.message?.role === "user" && parsed.message.content) {
                firstUserSnippet = parsed.message.content.trim().slice(0, 42);
              }
            }
            if (parsed.timestamp > updatedAt) updatedAt = parsed.timestamp;
          } catch {
            // Skip truncated trailing crash line
          }
        }
        const meta = metaMap[sessionId];
        summaries.push({
          sessionId,
          messageCount,
          updatedAt,
          title: meta?.title || firstUserSnippet || sessionId,
          pinned: Boolean(meta?.pinned),
          archived: Boolean(meta?.archived),
          dismissed: Boolean(meta?.dismissed),
          mode: meta?.mode ?? "code",
          projectId: meta?.projectId,
        });
      }
      return summaries.sort(
        (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt,
      );
    } catch {
      return [];
    }
  }
}
