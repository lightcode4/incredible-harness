import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export type ArtifactKind =
  | "html"
  | "svg"
  | "react"
  | "mermaid"
  | "markdown"
  | "code"
  | "doc"
  | "slides"
  | "sheet"
  | "design"
  | "whiteboard"
  | "tasks"
  | "dashboard"
  | "motion"
  | "design-system"
  | "openui";

export interface ArtifactVersion {
  version: number;
  content: string;
  title: string;
  note?: string;
  createdAt: number;
}

export interface ArtifactComment {
  id: string;
  author: string;
  text: string;
  /** Optional inline quote, section heading, or line reference (Google-Docs-style anchor). */
  anchor?: string;
  resolved?: boolean;
  replyTo?: string;
  createdAt: number;
}

export interface StoredArtifact {
  id: string;
  title: string;
  kind: ArtifactKind | string;
  content: string;
  folder?: string;
  pinned?: boolean;
  version: number;
  versions: ArtifactVersion[];
  kv: Record<string, unknown>;
  comments: ArtifactComment[];
  createdAt: number;
  updatedAt: number;
}

/**
 * Persistent Artifact Store (`.harness/artifacts.json`):
 * - Supports web pages & ready-made types (docs, slides, sheets, design, whiteboard, tasks, dashboard, motion, etc.)
 * - Full version history with 1-click rollback (`restoreVersion`)
 * - Per-artifact built-in key-value database (`setData` / `getData` / `deleteData`)
 * - Comments & threaded replies (`addComment`)
 * - Folders & Pins (`updateMeta`)
 * - Multi-format export (`exportArtifact` -> HTML, Markdown, CSV, SVG, JSON)
 */
export class ArtifactStore {
  private readonly filePath: string;
  private items: StoredArtifact[] = [];

  constructor(workspaceDir: string) {
    this.filePath = path.join(path.resolve(workspaceDir), ".harness", "artifacts.json");
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as StoredArtifact[];
      this.items = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.items = [];
    }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.items, null, 2) + "\n", "utf8");
  }

  list(opts?: { folder?: string; pinnedOnly?: boolean }): StoredArtifact[] {
    let out = this.items.slice();
    if (opts?.folder) out = out.filter((a) => (a.folder ?? "") === opts.folder);
    if (opts?.pinnedOnly) out = out.filter((a) => Boolean(a.pinned));
    return out
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)
      .map((a) => ({ ...a }));
  }

  get(id: string): StoredArtifact | undefined {
    const found = this.items.find((a) => a.id === id);
    return found ? { ...found } : undefined;
  }

  async create(input: {
    id?: string;
    title: string;
    kind: string;
    content: string;
    folder?: string;
    pinned?: boolean;
    note?: string;
  }): Promise<StoredArtifact> {
    const now = Date.now();
    const id = input.id?.trim() || `art_${randomUUID().slice(0, 10)}`;
    const existing = this.items.find((a) => a.id === id);
    if (existing) {
      return (await this.update(id, {
        title: input.title,
        kind: input.kind,
        content: input.content,
        folder: input.folder,
        pinned: input.pinned,
        note: input.note ?? "Updated artifact",
      }))!;
    }
    const item: StoredArtifact = {
      id,
      title: input.title || "Untitled Artifact",
      kind: input.kind || "html",
      content: input.content || "",
      folder: input.folder?.trim() || undefined,
      pinned: Boolean(input.pinned),
      version: 1,
      versions: [{ version: 1, title: input.title || "Untitled Artifact", content: input.content || "", note: input.note ?? "Initial version", createdAt: now }],
      kv: {},
      comments: [],
      createdAt: now,
      updatedAt: now,
    };
    this.items.unshift(item);
    await this.save();
    return { ...item };
  }

  async update(
    id: string,
    patch: { title?: string; kind?: string; content?: string; folder?: string; pinned?: boolean; note?: string },
  ): Promise<StoredArtifact | undefined> {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    const now = Date.now();
    const contentChanged = patch.content !== undefined && patch.content !== item.content;
    if (patch.title !== undefined) item.title = patch.title;
    if (patch.kind !== undefined) item.kind = patch.kind;
    if (patch.folder !== undefined) item.folder = patch.folder.trim() || undefined;
    if (patch.pinned !== undefined) item.pinned = Boolean(patch.pinned);
    if (contentChanged && patch.content !== undefined) {
      item.content = patch.content;
      item.version += 1;
      item.versions.push({
        version: item.version,
        title: item.title,
        content: item.content,
        note: patch.note ?? `Version ${item.version}`,
        createdAt: now,
      });
    }
    item.updatedAt = now;
    await this.save();
    return { ...item };
  }

  async restoreVersion(id: string, targetVersion: number): Promise<StoredArtifact | undefined> {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    const ver = item.versions.find((v) => v.version === targetVersion);
    if (!ver) return undefined;
    return this.update(id, {
      title: ver.title,
      content: ver.content,
      note: `Restored from v${targetVersion}`,
    });
  }

  async delete(id: string): Promise<boolean> {
    const before = this.items.length;
    this.items = this.items.filter((a) => a.id !== id);
    if (this.items.length !== before) {
      await this.save();
      return true;
    }
    return false;
  }

  /* Built-in per-artifact KV database */
  getData(id: string, key?: string): Record<string, unknown> | unknown {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    if (key !== undefined) return item.kv[key];
    return { ...item.kv };
  }

  async setData(id: string, key: string, value: unknown): Promise<Record<string, unknown> | undefined> {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    item.kv[key] = value;
    item.updatedAt = Date.now();
    await this.save();
    return { ...item.kv };
  }

  async deleteData(id: string, key: string): Promise<Record<string, unknown> | undefined> {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    delete item.kv[key];
    item.updatedAt = Date.now();
    await this.save();
    return { ...item.kv };
  }

  /* Comments, Inline Anchors, Resolution & Agent Feedback Dispatch */
  async addComment(
    id: string,
    input: { author?: string; text: string; anchor?: string; replyTo?: string },
  ): Promise<ArtifactComment | undefined> {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    const comment: ArtifactComment = {
      id: `cmt_${randomUUID().slice(0, 8)}`,
      author: input.author?.trim() || "User",
      text: input.text.trim(),
      anchor: input.anchor?.trim() || undefined,
      resolved: false,
      replyTo: input.replyTo?.trim() || undefined,
      createdAt: Date.now(),
    };
    item.comments.push(comment);
    item.updatedAt = Date.now();
    await this.save();
    return comment;
  }

  async resolveComment(
    id: string,
    commentId: string,
    resolved: boolean,
  ): Promise<ArtifactComment | undefined> {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    const cmt = item.comments.find((c) => c.id === commentId);
    if (!cmt) return undefined;
    cmt.resolved = Boolean(resolved);
    item.updatedAt = Date.now();
    await this.save();
    return { ...cmt };
  }

  /**
   * Build a structured revision prompt combining the Artifact's content and all unresolved
   * inline comments so an agent (in Chat or Mission Control) can revise the deliverable cleanly.
   */
  buildFeedbackPrompt(
    id: string,
    extraInstruction?: string,
  ): { prompt: string; unresolvedCount: number; artifact: StoredArtifact } | undefined {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    const unresolved = item.comments.filter((c) => !c.resolved);
    const commentLines = unresolved.length
      ? unresolved.map(
          (c, i) =>
            `${i + 1}. ${c.anchor ? `[On "${c.anchor}"] ` : ""}${c.author}: ${c.text}`,
        )
      : ["(No open inline comments — review and refine the artifact as requested below.)"];
    const excerpt = item.content.length > 6000 ? `${item.content.slice(0, 6000)}\n... [truncated]` : item.content;
    const prompt = [
      `Please review and address the inline feedback on Artifact **"${item.title}"** (\`${item.id}\`, kind: \`${item.kind}\`, v${item.version}).`,
      "",
      "### Unresolved Inline Review Comments",
      ...commentLines,
      ...(extraInstruction?.trim() ? ["", "### Additional Instructions", extraInstruction.trim()] : []),
      "",
      "### Current Artifact Content",
      "```" + (item.kind === "markdown" ? "markdown" : item.kind === "svg" ? "svg" : "html"),
      excerpt,
      "```",
      "",
      "Apply every comment cleanly, update the implementation or produce an updated version via `create_artifact`, and summarize what you changed for each comment.",
    ].join("\n");
    return { prompt, unresolvedCount: unresolved.length, artifact: { ...item } };
  }

  /* Multi-format export (HTML, Markdown, CSV, SVG, JSON) */
  exportArtifact(
    id: string,
    format: "html" | "md" | "csv" | "svg" | "json" = "html",
  ): { filename: string; mimeType: string; content: string } | undefined {
    const item = this.items.find((a) => a.id === id);
    if (!item) return undefined;
    const safeName = (item.title || item.id).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60);
    if (format === "json") {
      return {
        filename: `${safeName}.json`,
        mimeType: "application/json; charset=utf-8",
        content: JSON.stringify(item, null, 2),
      };
    }
    if (format === "svg") {
      return {
        filename: `${safeName}.svg`,
        mimeType: "image/svg+xml; charset=utf-8",
        content: item.content,
      };
    }
    if (format === "csv") {
      // Convert tab/pipe markdown tables or JSON arrays into RFC-4180 CSV
      let csv = item.content;
      try {
        const parsed = JSON.parse(item.content);
        if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "object") {
          const cols = Object.keys(parsed[0] as Record<string, unknown>);
          const escCsv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
          csv = [
            cols.map(escCsv).join(","),
            ...parsed.map((row) => cols.map((c) => escCsv((row as Record<string, unknown>)[c])).join(",")),
          ].join("\n");
        }
      } catch {
        const lines = item.content.split("\n").filter((l) => l.includes("|") && !/^\s*\|?[\s:-]+\|/.test(l));
        if (lines.length > 0) {
          csv = lines
            .map((l) =>
              l
                .trim()
                .replace(/^\||\|$/g, "")
                .split("|")
                .map((c) => `"${c.trim().replace(/"/g, '""')}"`)
                .join(","),
            )
            .join("\n");
        }
      }
      return { filename: `${safeName}.csv`, mimeType: "text/csv; charset=utf-8", content: csv };
    }
    if (format === "md") {
      return {
        filename: `${safeName}.md`,
        mimeType: "text/markdown; charset=utf-8",
        content: `# ${item.title}\n\n${item.content}\n`,
      };
    }
    // Default HTML export (injects lightweight window.lightcodeDb client when rendering HTML)
    const dbHelper = `<script>window.lightcodeDb={get:(k)=>fetch('/api/artifacts/${encodeURIComponent(item.id)}/data'+(k?'?key='+encodeURIComponent(k):'')).then(r=>r.json()),set:(k,v)=>fetch('/api/artifacts/${encodeURIComponent(item.id)}/data',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:k,value:v})}).then(r=>r.json()),del:(k)=>fetch('/api/artifacts/${encodeURIComponent(item.id)}/data',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:k})}).then(r=>r.json())};</script>`;
    const html =
      item.kind === "html"
        ? item.content.includes("</head>")
          ? item.content.replace("</head>", `${dbHelper}</head>`)
          : `${dbHelper}${item.content}`
        : item.kind === "svg"
          ? `<!doctype html><html><head><meta charset="utf-8"><title>${item.title}</title></head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#121212">${item.content}</body></html>`
          : `<!doctype html><html><head><meta charset="utf-8"><title>${item.title}</title>${dbHelper}</head><body style="margin:0;padding:32px;font-family:system-ui;background:#121212;color:#ececec"><h1 style="margin-top:0">${item.title}</h1><pre style="white-space:pre-wrap">${item.content.replace(/</g, "&lt;")}</pre></body></html>`;
    return { filename: `${safeName}.html`, mimeType: "text/html; charset=utf-8", content: html };
  }
}
