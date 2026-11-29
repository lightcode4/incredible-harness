import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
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
    await appendFile(this.filePath(sessionId), JSON.stringify(entry) + "\n", "utf8");
  }

  async appendMessage(sessionId: string, message: Message): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const entry: SessionEntry = {
      type: "message",
      timestamp: Date.now(),
      sessionId,
      message,
    };
    await appendFile(this.filePath(sessionId), JSON.stringify(entry) + "\n", "utf8");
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
    await writeFile(this.filePath(sessionId), lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
  }

  async loadMessages(sessionId: string): Promise<Message[]> {
    try {
      const raw = await readFile(this.filePath(sessionId), "utf8");
      const messages: Message[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as SessionEntry;
        if (parsed.type === "message" && parsed.message) {
          messages.push(parsed.message);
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
    return messages;
  }

  async list(): Promise<SessionSummary[]> {
    try {
      const files = await readdir(this.dir);
      const summaries: SessionSummary[] = [];
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const sessionId = f.slice(0, -6);
        const raw = await readFile(path.join(this.dir, f), "utf8");
        const lines = raw.split("\n").filter((l) => l.trim());
        let messageCount = 0;
        let updatedAt = 0;
        for (const line of lines) {
          const parsed = JSON.parse(line) as SessionEntry;
          if (parsed.type === "message") messageCount++;
          if (parsed.timestamp > updatedAt) updatedAt = parsed.timestamp;
        }
        summaries.push({ sessionId, messageCount, updatedAt });
      }
      return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }
}
