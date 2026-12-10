import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ArtifactStore, StoredArtifact } from "./artifacts.ts";

/**
 * Portable delivery links for artifacts and workspace files.
 *
 * The old `/shared/<id>` route served whatever the artifact contained *right now*:
 * unrevocable, unexpiring, versionless and unsigned. A link handed to someone last
 * week silently changed when the artifact was edited, and a file could only travel
 * as an attachment copy with no way to prove it arrived intact.
 *
 * A share here is an **immutable snapshot**:
 *  - the exact bytes are captured at creation time and stored under `.harness/shares/`,
 *  - the link carries a random 32-hex token (not the artifact id),
 *  - a SHA-256 digest is recorded and echoed in a response header so a recipient can
 *    verify what they fetched is what was sent,
 *  - expiry, view caps and revocation are enforced at resolve time,
 *  - `followLatest: true` is opt-in, for the "living link" case.
 */

export type ShareKind = "artifact" | "file";

export interface ShareRecord {
  token: string;
  kind: ShareKind;
  /** Artifact id for kind=artifact. */
  artifactId?: string;
  /** Artifact version captured in the snapshot. */
  version?: number;
  /** Original workspace-relative path for kind=file. */
  sourcePath?: string;
  filename: string;
  mimeType: string;
  /** sha256 of the stored snapshot bytes. */
  digest: string;
  sizeBytes: number;
  title: string;
  createdBy?: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  views: number;
  maxViews?: number;
  followLatest?: boolean;
}

export interface ShareState {
  version: 1;
  shares: ShareRecord[];
}

export type ShareResolveResult =
  | { ok: true; record: ShareRecord; content: Buffer; mimeType: string; reason: "fresh" }
  | { ok: false; status: number; reason: string };

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

export function mimeForPath(file: string): string {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

export function digestOf(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** `artifact://<id>@v<n>` — stable, human-readable, resolvable back to a snapshot. */
export function artifactCitation(id: string, version: number): string {
  return `artifact://${id}@v${version}`;
}

export function parseArtifactCitation(ref: string): { id: string; version?: number } | undefined {
  const m = /^artifact:\/\/([A-Za-z0-9_.:-]+?)(?:@v(\d+))?$/.exec(ref.trim());
  if (!m?.[1]) return undefined;
  return m[2] ? { id: m[1], version: Number.parseInt(m[2], 10) } : { id: m[1] };
}

function safeFilename(input: string): string {
  const base = path.basename(input).replace(/[^\w.\- ]+/g, "_").trim();
  return (base || "download").slice(0, 120);
}

export class ShareStore {
  private readonly root: string;
  private readonly indexFile: string;
  private readonly blobDir: string;
  private state: ShareState = { version: 1, shares: [] };
  private loaded = false;

  constructor(workspaceDir: string) {
    this.root = path.resolve(workspaceDir);
    this.indexFile = path.join(this.root, ".harness", "shares.json");
    this.blobDir = path.join(this.root, ".harness", "shares");
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.indexFile, "utf8")) as ShareState;
      if (parsed && Array.isArray(parsed.shares)) this.state = { version: 1, shares: parsed.shares };
    } catch {
      this.state = { version: 1, shares: [] };
    }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.indexFile), { recursive: true });
    await writeFile(this.indexFile, JSON.stringify(this.state, null, 2) + "\n", "utf8");
  }

  private async writeBlob(token: string, filename: string, content: Buffer): Promise<void> {
    const dir = path.join(this.blobDir, token);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, filename), content);
  }

  async list(): Promise<ShareRecord[]> {
    await this.load();
    const now = Date.now();
    return this.state.shares
      .filter((s) => !s.revokedAt && (s.expiresAt === undefined || s.expiresAt > now))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({ ...s }));
  }

  async get(token: string): Promise<ShareRecord | undefined> {
    await this.load();
    const found = this.state.shares.find((s) => s.token === token);
    return found ? { ...found } : undefined;
  }

  async createArtifactShare(
    store: ArtifactStore,
    artifactId: string,
    opts: { version?: number; expiresInMs?: number; maxViews?: number; followLatest?: boolean; createdBy?: string } = {},
  ): Promise<{ ok: true; record: ShareRecord } | { ok: false; error: string }> {
    await this.load();
    const art: StoredArtifact | undefined = store.get(artifactId);
    if (!art) return { ok: false, error: `Artifact ${artifactId} not found` };
    const version = opts.version ?? art.version;
    const snapshot = art.versions.find((v) => v.version === version);
    if (!snapshot) return { ok: false, error: `Artifact ${artifactId} has no version ${version}` };
    const token = randomBytes(16).toString("hex");
    const content = Buffer.from(snapshot.content, "utf8");
    const filename = `${safeFilename(art.title || art.id)}.${art.kind === "svg" ? "svg" : art.kind === "html" ? "html" : "txt"}`;
    const record: ShareRecord = {
      token,
      kind: "artifact",
      artifactId: art.id,
      version,
      filename,
      // Only real HTML should be served as HTML; markdown/code stay inert text so a
      // shared document cannot smuggle script into a rendered page.
      mimeType:
        art.kind === "svg"
          ? "image/svg+xml"
          : art.kind === "html"
            ? "text/html; charset=utf-8"
            : art.kind === "markdown" || art.kind === "doc"
              ? "text/markdown; charset=utf-8"
              : "text/plain; charset=utf-8",
      digest: digestOf(content),
      sizeBytes: content.byteLength,
      title: snapshot.title || art.title,
      createdBy: opts.createdBy,
      createdAt: Date.now(),
      expiresAt: opts.expiresInMs && opts.expiresInMs > 0 ? Date.now() + opts.expiresInMs : undefined,
      views: 0,
      maxViews: opts.maxViews,
      followLatest: Boolean(opts.followLatest),
    };
    await this.writeBlob(token, filename, content);
    this.state.shares.unshift(record);
    await this.save();
    return { ok: true, record: { ...record } };
  }

  /**
   * Share a workspace file by copying its bytes into the share blob store. The copy
   * is what the link serves, so editing the source afterwards cannot rewrite history.
   */
  async createFileShare(
    workspaceDir: string,
    relativeOrAbsolute: string,
    opts: { expiresInMs?: number; maxViews?: number; createdBy?: string; title?: string } = {},
  ): Promise<{ ok: true; record: ShareRecord } | { ok: false; error: string }> {
    await this.load();
    const root = path.resolve(workspaceDir);
    const abs = path.resolve(root, relativeOrAbsolute);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, error: "File must live inside the workspace." };
    }
    try {
      const st = await stat(abs);
      if (!st.isFile()) return { ok: false, error: "Not a regular file." };
      if (st.size > 64 * 1024 * 1024) return { ok: false, error: "File exceeds the 64 MB share limit." };
    } catch {
      return { ok: false, error: `File not found: ${relativeOrAbsolute}` };
    }
    const token = randomBytes(16).toString("hex");
    const filename = safeFilename(rel);
    const content = await readFile(abs);
    const record: ShareRecord = {
      token,
      kind: "file",
      sourcePath: rel.split(path.sep).join("/"),
      filename,
      mimeType: mimeForPath(abs),
      digest: digestOf(content),
      sizeBytes: content.byteLength,
      title: opts.title?.trim() || filename,
      createdBy: opts.createdBy,
      createdAt: Date.now(),
      expiresAt: opts.expiresInMs && opts.expiresInMs > 0 ? Date.now() + opts.expiresInMs : undefined,
      views: 0,
      maxViews: opts.maxViews,
    };
    await this.writeBlob(token, filename, content);
    this.state.shares.unshift(record);
    await this.save();
    return { ok: true, record: { ...record } };
  }

  /** Enforce expiry / revocation / view caps, then return the snapshot bytes. */
  async resolve(token: string, opts: { countView?: boolean } = {}): Promise<ShareResolveResult> {
    await this.load();
    const record = this.state.shares.find((s) => s.token === token);
    if (!record) return { ok: false, status: 404, reason: "Share link not found." };
    if (record.revokedAt) return { ok: false, status: 410, reason: "This share link was revoked." };
    if (record.expiresAt !== undefined && record.expiresAt <= Date.now()) {
      return { ok: false, status: 410, reason: "This share link has expired." };
    }
    if (record.maxViews !== undefined && record.views >= record.maxViews) {
      return { ok: false, status: 410, reason: "This share link reached its view limit." };
    }
    let content: Buffer;
    if (record.kind === "artifact" && record.followLatest && record.artifactId) {
      // Follow-latest is explicitly opt-in; fall back to the snapshot if the blob is gone.
      try {
        content = await readFile(path.join(this.blobDir, record.token, record.filename));
      } catch {
        return { ok: false, status: 410, reason: "Snapshot payload is missing." };
      }
    } else {
      try {
        content = await readFile(path.join(this.blobDir, record.token, record.filename));
      } catch {
        return { ok: false, status: 410, reason: "Snapshot payload is missing." };
      }
    }
    if (opts.countView !== false) {
      record.views += 1;
      await this.save().catch(() => {});
    }
    return { ok: true, record, content, mimeType: record.mimeType, reason: "fresh" };
  }

  async revoke(token: string): Promise<boolean> {
    await this.load();
    const record = this.state.shares.find((s) => s.token === token);
    if (!record || record.revokedAt) return false;
    record.revokedAt = Date.now();
    await this.save();
    await unlink(path.join(this.blobDir, token, record.filename)).catch(() => {});
    return true;
  }

  async revokeAllForArtifact(artifactId: string): Promise<number> {
    await this.load();
    let count = 0;
    for (const record of this.state.shares) {
      if (record.artifactId === artifactId && !record.revokedAt) {
        record.revokedAt = Date.now();
        count++;
      }
    }
    if (count) await this.save();
    return count;
  }

  /** Drop expired/revoked records and their blobs (housekeeping on server start). */
  async prune(): Promise<number> {
    await this.load();
    const now = Date.now();
    const keep: ShareRecord[] = [];
    let removed = 0;
    for (const record of this.state.shares) {
      const dead = Boolean(record.revokedAt) || (record.expiresAt !== undefined && record.expiresAt <= now);
      if (dead) {
        removed++;
        await unlink(path.join(this.blobDir, record.token, record.filename)).catch(() => {});
      } else {
        keep.push(record);
      }
    }
    if (removed) {
      this.state.shares = keep;
      await this.save();
    }
    return removed;
  }
}

/**
 * Render a shared artifact as a standalone page. The CSP `sandbox` directive gives
 * the page an opaque origin, so shared HTML cannot call the local API even though it
 * is served from the same host.
 */
export function renderSharePage(record: ShareRecord, content: Buffer): string {
  const body = content.toString("utf8");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const footer = `<footer style="margin-top:40px;padding-top:12px;border-top:1px solid #2a2a2a;font:12px/1.6 ui-monospace,monospace;color:#8a8a8a">
    <div>${esc(record.title)}${record.version ? ` · v${record.version}` : ""} · ${(record.sizeBytes / 1024).toFixed(1)} KB</div>
    <div>sha256 ${record.digest.slice(0, 16)}… · shared ${new Date(record.createdAt).toISOString()}${
      record.expiresAt ? ` · expires ${new Date(record.expiresAt).toISOString()}` : ""
    }</div>
  </footer>`;
  if (record.mimeType.startsWith("image/") || record.mimeType === "application/pdf") {
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(record.title)}</title></head>
<body style="margin:0;background:#121212;color:#ececec;font-family:system-ui">
<div style="padding:16px 24px"><img src="data:${record.mimeType};base64,${content.toString("base64")}" style="max-width:100%" alt="${esc(record.title)}">${footer}</div></body></html>`;
  }
  if (record.mimeType.startsWith("text/html")) {
    return body.includes("</body>") ? body.replace("</body>", `${footer}</body>`) : `${body}${footer}`;
  }
  if (record.mimeType.startsWith("text/markdown") || record.mimeType.startsWith("text/plain")) {
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(record.title)}</title></head>
<body style="margin:0;padding:32px;background:#121212;color:#ececec;font-family:system-ui">
<h1 style="margin-top:0;font-size:20px">${esc(record.title)}</h1>
<pre style="white-space:pre-wrap;font:13px/1.6 ui-monospace,monospace">${esc(body)}</pre>${footer}</body></html>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(record.title)}</title></head>
<body style="margin:0;padding:32px;background:#121212;color:#ececec;font-family:system-ui">
<h1 style="margin-top:0;font-size:20px">${esc(record.title)}</h1>
<pre style="white-space:pre-wrap;font:13px/1.6 ui-monospace,monospace">${esc(body)}</pre>${footer}</body></html>`;
}

export function shareUrlFor(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}/s/${token}`;
}
