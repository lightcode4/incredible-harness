import path from "node:path";
import { ArtifactStore } from "../artifacts.ts";
import {
  ShareStore,
  artifactCitation,
  digestOf,
  parseArtifactCitation,
} from "../artifact-sharing.ts";
import type { ToolDefinition, ToolOutput } from "../types.ts";

type ShareArgs = {
  action?: "create" | "list" | "revoke";
  target?: string;
  version?: number;
  expiresInDays?: number;
  maxViews?: number;
  followLatest?: boolean;
  token?: string;
};

/**
 * Portability surface for the agent: turn a finished deliverable into a link the
 * user can actually send, and cite work in a way that still resolves later.
 */
export const shareArtifactTool: ToolDefinition<ShareArgs> = {
  name: "share_artifact",
  category: "delivery",
  description:
    "Create a portable delivery link for an artifact or workspace file (immutable snapshot + sha256 digest), list existing links, or revoke one. Use this instead of pasting a workspace path when the user needs to send something to someone else. Returns a URL, a digest, and an `artifact://<id>@v<n>` citation.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "list", "revoke"],
        description: "create (default), list, or revoke.",
      },
      target: {
        type: "string",
        description:
          "For create: an artifact id, an `artifact://<id>@v<n>` citation, or a workspace-relative file path (e.g. `dist/report.pdf`).",
      },
      version: { type: "integer", description: "Artifact version to snapshot (defaults to current)." },
      expiresInDays: { type: "number", description: "Optional expiry in days. Omit for no expiry." },
      maxViews: { type: "integer", description: "Optional cap on how many times the link can be opened." },
      followLatest: {
        type: "boolean",
        description: "Artifacts only: serve the newest version instead of the frozen snapshot. Defaults to false, which is what you want for a citation.",
      },
      token: { type: "string", description: "For revoke: the share token." },
    },
    required: [],
  },
  async execute(args, ctx): Promise<ToolOutput> {
    const action = args.action ?? "create";
    const shares = new ShareStore(ctx.workspaceDir);
    const baseUrl = `http://127.0.0.1:${process.env.LIGHTCODE_PORT ?? "4310"}`;

    if (action === "list") {
      const list = await shares.list();
      if (list.length === 0) return { content: "No share links exist yet in this workspace." };
      return {
        content: [
          `${list.length} share link(s):`,
          ...list.map(
            (s) =>
              `- ${baseUrl}/s/${s.token} · ${s.title}${s.version ? ` v${s.version}` : ""} · ${(s.sizeBytes / 1024).toFixed(1)} KB · ${s.views} view(s)${s.expiresAt ? ` · expires ${new Date(s.expiresAt).toISOString()}` : ""}`,
          ),
        ].join("\n"),
        metadata: { count: list.length, shares: list },
      };
    }

    if (action === "revoke") {
      if (!args.token) return { content: "revoke requires `token`.", isError: true, metadata: { code: "MISSING_TOKEN" } };
      const ok = await shares.revoke(args.token);
      return ok
        ? { content: `Revoked share link ${args.token}.`, metadata: { revoked: args.token } }
        : { content: `No active share link with token ${args.token}.`, isError: true, metadata: { code: "NOT_FOUND" } };
    }

    const target = args.target?.trim();
    if (!target) {
      return {
        content: "create requires `target` (artifact id, artifact:// citation, or workspace file path).",
        isError: true,
        metadata: { code: "MISSING_TARGET" },
      };
    }

    const expiresInMs = args.expiresInDays && args.expiresInDays > 0 ? args.expiresInDays * 86_400_000 : undefined;

    // Artifact citation or bare id.
    const cit = parseArtifactCitation(target.startsWith("artifact://") ? target : `artifact://${target}`);
    if (cit && !path.extname(target)) {
      const store = new ArtifactStore(ctx.workspaceDir);
      await store.load();
      const art = store.get(cit.id);
      if (!art) {
        return {
          content: `Artifact "${cit.id}" not found. Call create_artifact first, or pass a workspace file path instead.`,
          isError: true,
          metadata: { code: "ARTIFACT_NOT_FOUND" },
        };
      }
      const version = args.version ?? cit.version ?? art.version;
      const created = await shares.createArtifactShare(store, cit.id, {
        version,
        expiresInMs,
        maxViews: args.maxViews,
        followLatest: args.followLatest,
        createdBy: ctx.agentId ?? "agent",
      });
      if (!created.ok) return { content: created.error, isError: true, metadata: { code: "SHARE_FAILED" } };
      const citation = artifactCitation(cit.id, version);
      return {
        content: [
          `Shared artifact "${created.record.title}" v${version} as an immutable snapshot.`,
          `URL: ${baseUrl}/s/${created.record.token}`,
          `Permalink: ${baseUrl}/a/${encodeURIComponent(cit.id)}?v=${version}`,
          `Citation: ${citation}`,
          `Digest: sha256:${created.record.digest}`,
          args.followLatest ? "This link follows the latest version (not frozen)." : "The link serves the frozen snapshot, not later edits.",
        ].join("\n"),
        metadata: {
          token: created.record.token,
          url: `${baseUrl}/s/${created.record.token}`,
          permalink: `${baseUrl}/a/${encodeURIComponent(cit.id)}?v=${version}`,
          digest: `sha256:${created.record.digest}`,
          version,
          citations: [{ kind: "artifact", ref: citation, url: `${baseUrl}/a/${encodeURIComponent(cit.id)}?v=${version}` }],
        },
      };
    }

    // Workspace file.
    const created = await shares.createFileShare(ctx.workspaceDir, target, {
      expiresInMs,
      maxViews: args.maxViews,
      createdBy: ctx.agentId ?? "agent",
    });
    if (!created.ok) return { content: created.error, isError: true, metadata: { code: "SHARE_FAILED" } };
    return {
      content: [
        `Shared file "${created.record.title}" (${(created.record.sizeBytes / 1024).toFixed(1)} KB).`,
        `URL: ${baseUrl}/s/${created.record.token}`,
        `Download: ${baseUrl}/s/${created.record.token}?download=1`,
        `Digest: sha256:${created.record.digest} (also sent as X-Share-Digest, so the recipient can verify the transfer)`,
      ].join("\n"),
      metadata: {
        token: created.record.token,
        url: `${baseUrl}/s/${created.record.token}`,
        downloadUrl: `${baseUrl}/s/${created.record.token}?download=1`,
        digest: `sha256:${created.record.digest}`,
        sizeBytes: created.record.sizeBytes,
        citations: [
          {
            kind: "file",
            ref: `sha256:${created.record.digest}`,
            url: `${baseUrl}/s/${created.record.token}`,
          },
        ],
      },
    };
  },
};

export { digestOf };
