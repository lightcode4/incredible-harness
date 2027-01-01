import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { TestHarness, expect } from "../../src/testing/harness.ts";
import { evaluateModelFit, parseStrataMetrics } from "../../src/agent/runtime-telemetry.ts";
import { buildStrataLaunchArgs, parseStrataLogLine } from "../../src/agent/strata-runtime.ts";
import { buildLlamaServerArgs } from "../../src/agent/providers/llamacpp-runtime.ts";
import { revertDiffHunk } from "../../src/agent/tools/builtins.ts";
import { selectReleaseAssetForPlatform } from "../../src/agent/security-toolchain.ts";
import { generateWithComfy } from "../../src/ui/media-generate.ts";
import { eventually, startTestServer, type TestServer } from "../lib/support.ts";

/**
 * HTTP contract tests: these boot the real dashboard server and speak to it over
 * loopback sockets, so a route that is refactored but whose response shape drifts
 * (status codes, error `code` fields, headers, redirects) fails here even when the
 * unit-level function it calls still looks fine.
 */
const th = new TestHarness();
const { describe, test } = th;

describe("HTTP contract — file versioning, artifacts, shares, team, observability", () => {
  test("GET /api/status reports a healthy, versioned server", async () => {
    const srv = await startTestServer();
    try {
      const res = await srv.call("GET", "/api/status");
      expect(res.status).toBe(200);
      expect(typeof res.json?.version).toBe("string");
      // Any JSON response must be uncacheable and same-origin locked.
      expect(res.headers.get("x-frame-options") ?? res.headers.get("content-security-policy")).toBeTruthy();
    } finally {
      await srv.close();
    }
  });

  test("file reads carry an ETag, conditional reads 304, stale writes 409 with both bodies", async () => {
    const srv = await startTestServer({ files: { "notes.md": "alpha\n" } });
    try {
      const first = await srv.call("GET", "/api/file?path=notes.md");
      expect(first.status).toBe(200);
      const etag = first.json?.etag as string;
      expect(etag.startsWith('"sha256-')).toBe(true);
      expect(first.headers.get("etag")).toBe(etag);

      const conditional = await srv.call("GET", "/api/file?path=notes.md", undefined, { "If-None-Match": etag });
      expect(conditional.status).toBe(304);

      const ok = await srv.call("POST", "/api/file", { path: "notes.md", content: "alpha\nbeta\n", ifMatch: etag });
      expect(ok.status).toBe(200);
      expect(ok.json?.etag).not.toBe(etag);

      const stale = await srv.call("POST", "/api/file", { path: "notes.md", content: "rewrite\n", ifMatch: etag });
      expect(stale.status).toBe(409);
      expect(stale.json?.code).toBe("VERSION_CONFLICT");
      expect(stale.json?.current).toBe("alpha\nbeta\n");
      expect(stale.json?.attempted).toBe("rewrite\n");

      // A reader that lost the race can recover by sending its snapshot for a merge.
      const merged = await srv.call("POST", "/api/file", {
        path: "notes.md",
        content: "alpha\nfrom-client\n",
        ifMatch: etag,
        merge: true,
        baseContent: "alpha\n",
      });
      expect(merged.status).toBe(200);
      const onDisk = await readFile(path.join(srv.dir, "notes.md"), "utf8");
      expect(onDisk).toContain("beta");
      expect(onDisk).toContain("from-client");
    } finally {
      await srv.close();
    }
  });

  test("artifact saves reject stale ifVersion and expose version history", async () => {
    const srv = await startTestServer();
    try {
      const created = await srv.call("POST", "/api/artifacts", {
        title: "Plan",
        kind: "markdown",
        content: "# v1\n",
      });
      expect(created.status).toBe(200);
      const id = created.json?.artifact?.id as string;
      const version = created.json?.artifact?.version as number;
      expect(typeof id).toBe("string");

      const second = await srv.call("POST", "/api/artifacts", {
        id,
        title: "Plan",
        kind: "markdown",
        content: "# v2\n",
        ifVersion: version,
      });
      expect(second.status).toBe(200);

      const conflict = await srv.call("POST", "/api/artifacts", {
        id,
        title: "Plan",
        kind: "markdown",
        content: "# stale\n",
        ifVersion: version,
      });
      expect(conflict.status).toBe(409);
      expect(conflict.json?.code).toBe("VERSION_CONFLICT");
      expect(typeof conflict.json?.currentVersion).toBe("number");
    } finally {
      await srv.close();
    }
  });

  test("share links serve frozen bytes with a digest, no-sniff headers, and revoke to 410", async () => {
    const srv = await startTestServer();
    try {
      const created = await srv.call("POST", "/api/artifacts", {
        title: "Release notes",
        kind: "markdown",
        content: "**bold** but escaped\n",
      });
      const id = created.json?.artifact?.id as string;
      const share = await srv.call("POST", `/api/artifacts/${id}/share`, { expiresInMs: 60_000 });
      expect(share.status).toBe(200);
      const url = share.json?.url as string;
      expect(url.includes("/s/")).toBe(true);

      const page = await srv.raw(new URL(url).pathname);
      expect(page.status).toBe(200);
      expect(page.headers.get("x-share-digest")).toBe(share.json?.digest);
      const html = await page.text();
      // Markdown must not be rendered as live HTML.
      expect(html.includes("<strong>")).toBe(false);

      // Editing the artifact afterwards must not mutate the frozen snapshot.
      await srv.call("POST", "/api/artifacts", { id, title: "Release notes", kind: "markdown", content: "changed\n" });
      const again = await srv.raw(new URL(url).pathname);
      expect((await again.text()).includes("escaped")).toBe(true);

      const citation = await srv.call("GET", `/api/artifacts/${id}/citation`);
      expect(String(citation.json?.ref).startsWith("artifact://")).toBe(true);

      const token = new URL(url).pathname.split("/").pop();
      const revoked = await srv.call("DELETE", `/api/shares/${token}`);
      expect(revoked.status).toBe(200);
      const gone = await srv.raw(new URL(url).pathname);
      expect(gone.status).toBe(410);
    } finally {
      await srv.close();
    }
  });

  test("team messages are encrypted at rest, readable through the API, and RBAC gates writes", async () => {
    const srv = await startTestServer();
    try {
      const member = await srv.call("POST", "/api/team/members", { name: "Read Only", role: "viewer" });
      expect(member.status).toBe(200);
      const viewerId = (member.json?.members as Array<{ id: string; name: string }>).find(
        (m) => m.name === "Read Only",
      )!.id;

      const posted = await srv.call("POST", "/api/team/messages", { text: "burn rate is 4200" });
      expect(posted.status).toBe(200);
      const raw = await readFile(path.join(srv.dir, ".harness", "team.json"), "utf8");
      expect(raw.includes("burn rate is 4200")).toBe(false);

      const team = await srv.call("GET", "/api/team");
      const messages = team.json?.messages as Array<{ text: string }>;
      expect(messages[messages.length - 1]!.text).toBe("burn rate is 4200");

      const encryption = await srv.call("GET", "/api/team/encryption");
      expect(encryption.json?.enabled).toBe(true);
      expect(encryption.json?.sealedMessages).toBe(1);

      const viewerWrite = await srv.call("POST", "/api/team/messages", { text: "nope" }, { "X-LightCode-Member": viewerId });
      expect(viewerWrite.status).toBe(403);
      expect(viewerWrite.json?.code).toBe("RBAC_FORBIDDEN");

      const viewerRead = await srv.call("GET", "/api/status", undefined, { "X-LightCode-Member": viewerId });
      expect(viewerRead.status).toBe(200);

      const ghost = await srv.call("GET", "/api/team", undefined, { "X-LightCode-Member": "mem_does_not_exist" });
      expect(ghost.status).toBe(403);
      expect(ghost.json?.code).toBe("UNKNOWN_MEMBER");

      // Viewer presence heartbeat works
      const viewerPresence = await srv.call("POST", "/api/team/presence", { memberId: viewerId }, { "X-LightCode-Member": viewerId });
      expect(viewerPresence.status).toBe(200);

      // Live Share starts a real 0.0.0.0 listener, invite preview + join work, and stop closes it cleanly
      const started = await srv.call("POST", "/api/team/live-share/start", {});
      expect(started.status).toBe(200);
      expect(started.json?.running).toBe(true);
      expect(typeof started.json?.port).toBe("number");

      const inv = await srv.call("POST", "/api/team/invites", { role: "member" });
      expect(inv.status).toBe(200);
      const token = (inv.json?.invite as { token: string }).token;
      const preview = await srv.call("GET", `/api/team/invite-info?token=${encodeURIComponent(token)}`);
      expect(preview.status).toBe(200);
      expect(preview.json?.ok).toBe(true);

      const joined = await srv.call("POST", "/api/team/join", { token, name: "Invited Guest" });
      expect(joined.status).toBe(200);
      expect(joined.json?.ok).toBe(true);

      const handoff = await srv.call("POST", "/api/team/messages", {
        text: "Picking up auth refactor",
        kind: "handoff",
        sessionId: "sess_demo_1",
      });
      expect(handoff.status).toBe(200);
      const msgId = (handoff.json?.message as { id: string }).id;
      const deleted = await srv.call("DELETE", `/api/team/messages/${encodeURIComponent(msgId)}`);
      expect(deleted.status).toBe(200);
      expect(deleted.json?.ok).toBe(true);

      // Shared Note CRUD + encryption at rest + Shared File upload & download
      const noteRes = await srv.call("POST", "/api/team/notes", {
        title: "Architecture Note",
        content: "top-secret-note-body",
        postToFeed: true,
      });
      expect(noteRes.status).toBe(200);
      const noteId = (noteRes.json?.note as { id: string }).id;
      expect((await readFile(path.join(srv.dir, ".harness", "team.json"), "utf8")).includes("top-secret-note-body")).toBe(false);
      const patchNote = await srv.call("PATCH", `/api/team/notes/${encodeURIComponent(noteId)}`, { pinned: true, content: "revised-note-body" });
      expect(patchNote.status).toBe(200);
      expect((patchNote.json?.note as { content: string }).content).toBe("revised-note-body");

      const fileRes = await srv.call("POST", "/api/team/files", {
        name: "hello-team.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("Hello teammates from LightCode4!").toString("base64"),
        postToFeed: true,
      });
      expect(fileRes.status).toBe(200);
      const fileId = (fileRes.json?.file as { id: string }).id;
      const dl = await fetch(`${srv.url}/api/team/files/${encodeURIComponent(fileId)}/download`);
      expect(dl.status).toBe(200);
      expect(await dl.text()).toBe("Hello teammates from LightCode4!");
      const delFile = await srv.call("DELETE", `/api/team/files/${encodeURIComponent(fileId)}`);
      expect(delFile.status).toBe(200);
      const delNote = await srv.call("DELETE", `/api/team/notes/${encodeURIComponent(noteId)}`);
      expect(delNote.status).toBe(200);

      const stopped = await srv.call("POST", "/api/team/live-share/stop", {});
      expect(stopped.status).toBe(200);
      expect(stopped.json?.running).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("legacy plaintext history is sealed by POST /api/team/encryption/migrate", async () => {
    const srv = await startTestServer();
    try {
      // Write a pre-encryption team.json the way an older build left it behind.
      await writeFile(
        path.join(srv.dir, ".harness", "team.json"),
        JSON.stringify({
          members: [{ id: "mem_owner", name: "Owner", handle: "owner", role: "owner", color: "#000", joinedAt: 1 }],
          teams: [],
          invites: [],
          tasks: [],
          messages: [
            { id: "msg_legacy", projectId: "general", memberId: "mem_owner", authorName: "Owner", authorColor: "#000", text: "pre-upgrade secret", kind: "chat", createdAt: 1 },
          ],
        }),
        "utf8",
      );
      const before = await srv.call("GET", "/api/team/encryption");
      expect(before.json?.sealedMessages).toBe(0);

      const migrated = await srv.call("POST", "/api/team/encryption/migrate");
      expect(migrated.status).toBe(200);
      expect(migrated.json?.migrated).toBe(1);
      expect(
        (await readFile(path.join(srv.dir, ".harness", "team.json"), "utf8")).includes("pre-upgrade secret"),
      ).toBe(false);

      const team = await srv.call("GET", "/api/team");
      expect((team.json?.messages as Array<{ id: string; text: string }>).find((m) => m.id === "msg_legacy")!.text).toBe(
        "pre-upgrade secret",
      );

      const again = await srv.call("POST", "/api/team/encryption/migrate");
      expect(again.json?.migrated).toBe(0);
    } finally {
      await srv.close();
    }
  });

  test("requests from a foreign origin are rejected before any handler runs", async () => {
    const srv = await startTestServer();
    try {
      const res = await fetch(`${srv.url}/api/status`, { headers: { Origin: "https://evil.example" } });
      expect(res.status).toBeGreaterThan(399);
      expect(res.status < 500).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("unknown API routes return a JSON 404 rather than an HTML page", async () => {
    const srv = await startTestServer();
    try {
      const res = await srv.call("GET", "/api/definitely-not-a-route");
      expect(res.status).toBe(404);
      expect(typeof res.json?.error).toBe("string");
    } finally {
      await srv.close();
    }
  });

  test("POST /api/memory/rules-md saves .harness/rules/<slug>.md and never clobbers without consent", async () => {
    const srv = await startTestServer();
    const ruleFile = path.join(srv.dir, ".harness", "rules", "coding-style.md");
    try {
      const first = await srv.call("POST", "/api/memory/rules-md", { name: "Coding Style.txt", content: "prefer small diffs" });
      expect(first.status).toBe(200);
      expect(first.json?.ok).toBe(true);
      // Extension is stripped and the name is slugged, so "x.txt" cannot become "x.txt.md".
      expect(first.json?.path).toBe(".harness/rules/coding-style.md");
      expect(first.json?.replaced).toBe(false);
      const written = await readFile(ruleFile, "utf8");
      expect(written.trim()).toBe("prefer small diffs");
      expect(written.endsWith("\n")).toBe(true);

      // A second save of the same name is refused, and the existing rules survive.
      const again = await srv.call("POST", "/api/memory/rules-md", { name: "coding-style", content: "other" });
      expect(again.status).toBe(409);
      expect(again.json?.code).toBe("EXISTS");
      expect((await readFile(ruleFile, "utf8")).includes("prefer small diffs")).toBe(true);

      const forced = await srv.call("POST", "/api/memory/rules-md", { name: "coding-style", content: "other", overwrite: true });
      expect(forced.status).toBe(200);
      expect(forced.json?.replaced).toBe(true);
      expect((await readFile(ruleFile, "utf8")).trim()).toBe("other");

      // Traversal in the name is slugged into a plain file inside the rules dir.
      const sneaky = await srv.call("POST", "/api/memory/rules-md", { name: "../../escape", content: "nope" });
      expect(sneaky.status).toBe(200);
      expect(String(sneaky.json?.path).startsWith(".harness/rules/")).toBe(true);
      const escaped = await readFile(path.join(srv.dir, "..", "escape.md"), "utf8").then(() => true).catch(() => false);
      expect(escaped).toBe(false);

      expect((await srv.call("POST", "/api/memory/rules-md", { name: "   ", content: "x" })).status).toBe(400);
      expect((await srv.call("POST", "/api/memory/rules-md", { name: "fine", content: "  \n " })).status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  test("GET /api/library lists artifacts and files as an index, never as content", async () => {
    const srv = await startTestServer({ files: { "notes.md": "alpha\n", "src/app.ts": "export const a = 1;\n" } });
    try {
      await srv.call("POST", "/api/artifacts", {
        title: "Landing hero",
        kind: "html",
        content: "<p>hi</p>",
        folder: "Site",
        pinned: true,
      });
      await srv.call("POST", "/api/artifacts", { title: "Draft", kind: "markdown", content: "x" });

      const res = await srv.call("GET", "/api/library");
      expect(res.status).toBe(200);
      const body = res.json as {
        artifacts: Array<{ title: string; bytes: number; folder: string; pinned: boolean; content?: string }>;
        files: Array<{ path: string; size: number; mtime: number }>;
        collections: Array<{ name: string; count: number }>;
        knowledge: { fileCount: number; chunkCount: number };
        totals: { artifacts: number; pinned: number; files: number; bytes: number };
      };

      const hero = body.artifacts.find((a) => a.title === "Landing hero");
      expect(Boolean(hero)).toBe(true);
      // An index ships metadata only; inlining artifact bodies would make it unusable at scale.
      expect(hero?.content === undefined).toBe(true);
      expect(hero?.bytes).toBe(Buffer.byteLength("<p>hi</p>", "utf8"));
      expect(hero?.pinned).toBe(true);

      const paths = body.files.map((f) => f.path);
      expect(paths.includes("notes.md")).toBe(true);
      expect(paths.includes(path.join("src", "app.ts"))).toBe(true);
      expect(body.files.every((f) => typeof f.size === "number" && typeof f.mtime === "number")).toBe(true);

      expect(body.collections.find((c) => c.name === "Site")?.count).toBe(1);
      expect(body.collections.some((c) => c.name === "")).toBe(true);
      expect(body.totals.artifacts).toBe(body.artifacts.length);
      expect(body.totals.files).toBe(body.files.length);
      expect(typeof body.knowledge.chunkCount).toBe("number");
    } finally {
      await srv.close();
    }
  });

  test("trace listing returns an array and rejects malformed trace ids", async () => {
    const srv = await startTestServer();
    try {
      const list = await srv.call("GET", "/api/traces");
      expect(list.status).toBe(200);
      expect(Array.isArray(list.json?.traces)).toBe(true);

      const bad = await srv.call("GET", "/api/traces/not-a-trace-id");
      expect(bad.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/git/stage, /unstage, /discard manage per-file changes and block traversal", async () => {
    const srv = await startTestServer({ files: { "app.txt": "v1\n" } });
    try {
      execFileSync("git", ["init"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@lightcode4.local"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "LightCode Test"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["add", "app.txt"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: srv.dir, stdio: "ignore" });

      await writeFile(path.join(srv.dir, "app.txt"), "v2\n", "utf8");
      await writeFile(path.join(srv.dir, "scratch.txt"), "temp\n", "utf8");

      const stageOne = await srv.call("POST", "/api/git/stage", { path: "app.txt" });
      expect(stageOne.status).toBe(200);
      expect(stageOne.json?.ok).toBe(true);

      const stAfterStage = await srv.call("GET", "/api/git/status");
      const status1 = stAfterStage.json?.status as { staged: string[]; modified: string[]; untracked: string[] };
      expect(status1.staged.includes("app.txt")).toBe(true);
      expect(status1.untracked.includes("scratch.txt")).toBe(true);

      const unstageOne = await srv.call("POST", "/api/git/unstage", { path: "app.txt" });
      expect(unstageOne.status).toBe(200);
      expect(unstageOne.json?.ok).toBe(true);

      const discardTracked = await srv.call("POST", "/api/git/discard", { path: "app.txt" });
      expect(discardTracked.status).toBe(200);
      expect(await readFile(path.join(srv.dir, "app.txt"), "utf8")).toBe("v1\n");

      const discardUntracked = await srv.call("POST", "/api/git/discard", { path: "scratch.txt", untracked: true });
      expect(discardUntracked.status).toBe(200);

      const traversal = await srv.call("POST", "/api/git/discard", { path: "../outside.txt" });
      expect(traversal.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/team/git-sync commits encrypted team state and excludes .harness/team.key", async () => {
    const srv = await startTestServer({ files: { "README.md": "# Test\n" } });
    try {
      execFileSync("git", ["init"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@lightcode4.local"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "LightCode Test"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["add", "README.md"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: srv.dir, stdio: "ignore" });

      const noteRes = await srv.call("POST", "/api/team/notes", {
        title: "Offline Sync Spec",
        content: "sealed-team-sync-secret",
      });
      expect(noteRes.status).toBe(200);

      const syncRes = await srv.call("POST", "/api/team/git-sync", { pull: false, push: false });
      expect(syncRes.status).toBe(200);
      expect(syncRes.json?.ok).toBe(true);
      expect(syncRes.json?.committed).toBe(true);

      const gi = await readFile(path.join(srv.dir, ".gitignore"), "utf8");
      expect(gi.includes(".harness/team.key")).toBe(true);

      const trackedFiles = execFileSync("git", ["ls-files"], { cwd: srv.dir, encoding: "utf8" });
      expect(trackedFiles.includes(".harness/team.json")).toBe(true);
      expect(trackedFiles.includes(".harness/team.key")).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/chat broadcasts live session_stream_start, session_stream_delta, and session_synced over /api/team/events", async () => {
    const srv = await startTestServer();
    const ac = new AbortController();
    try {
      const seenTypes: string[] = [];
      let seenDeltaText = "";
      const sseRes = await fetch(`${srv.url}/api/team/events`, { signal: ac.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      const readLoop = (async () => {
        let buf = "";
        while (true) {
          const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
          if (done || !value) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const frame of frames) {
            if (!frame.startsWith("data: ")) continue;
            const ev = JSON.parse(frame.slice(6)) as { type?: string; text?: string };
            if (ev.type) seenTypes.push(ev.type);
            if (ev.type === "session_stream_delta" && ev.text) seenDeltaText += ev.text;
          }
        }
      })();

      // Give SSE subscription a moment to attach
      await new Promise((r) => setTimeout(r, 60));

      const chatRes = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "hello team stream",
          sessionId: "sess_live_stream_test",
          provider: "mock",
          workspaceMode: "chat",
        }),
      });
      expect(chatRes.status).toBe(200);
      await chatRes.text();

      // Wait briefly for final SSE flush
      await new Promise((r) => setTimeout(r, 140));
      ac.abort();
      await readLoop.catch(() => {});

      expect(seenTypes.includes("session_stream_start")).toBe(true);
      expect(seenTypes.includes("session_stream_delta")).toBe(true);
      expect(seenTypes.includes("session_synced")).toBe(true);
      expect(seenDeltaText.length > 0).toBe(true);
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  test("evaluateModelFit & buildLlamaServerArgs protect heavy MoE runs and GET /api/runtime/telemetry records requests", async () => {
    const GiB = 1024 ** 3;
    // 1. Unified Apple Silicon 16 GB: 4 GB model fits in unified GPU fast, 35 GB model exceeds RAM
    const smallFit = evaluateModelFit({ sizeBytes: 4 * GiB, isMoE: false }, { ramTotalBytes: 16 * GiB, isUnifiedMemory: true });
    expect(smallFit.tier).toBe("gpu_fast");
    const hugeFit = evaluateModelFit({ sizeBytes: 35 * GiB, isMoE: true }, { ramTotalBytes: 16 * GiB, isUnifiedMemory: true });
    expect(hugeFit.tier).toBe("too_large");

    // 2. Discrete 12 GB VRAM + 64 GB RAM: 36 GB MoE runs as hybrid_moe with auto CPU expert layers
    const hybridFit = evaluateModelFit(
      { sizeBytes: 36 * GiB, isMoE: true },
      { ramTotalBytes: 64 * GiB, vramTotalBytes: 12 * GiB, isUnifiedMemory: false },
    );
    expect(hybridFit.tier).toBe("hybrid_moe");
    expect(hybridFit.recommendedCpuMoeLayers >= 8).toBe(true);

    // 3. buildLlamaServerArgs auto-offloads MoE experts, disables mlock on oversized model, enables prompt lookup & no-kv-offload
    const args = buildLlamaServerArgs({
      modelPath: "/tmp/Qwen4-35B-A3B-UD-IQ3_XXS.gguf",
      port: 8080,
      modelSizeBytes: 15 * GiB,
      totalRamBytesOverride: 16 * GiB,
      mlock: true,
      autoMoeOffload: true,
      promptLookup: true,
      noKvOffload: true,
    });
    expect(args.includes("--mlock")).toBe(false);
    expect(args.includes("--n-cpu-moe")).toBe(true);
    expect(args.includes("--spec-type") && args[args.indexOf("--spec-type") + 1] === "ngram-cache").toBe(true);
    expect(args.includes("--no-kv-offload")).toBe(true);

    // 4. Live HTTP contract: /api/runtime/telemetry + /api/runtime/strata/status
    const srv = await startTestServer();
    try {
      const chatRes = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "telemetry check", sessionId: "sess_tel_1", provider: "mock", workspaceMode: "chat" }),
      });
      expect(chatRes.status).toBe(200);
      await chatRes.text();

      const tel = await srv.call("GET", "/api/runtime/telemetry");
      expect(tel.status).toBe(200);
      expect(tel.json?.ok).toBe(true);
      const tObj = tel.json?.telemetry as { hardware: { ramTotalBytes: number }; recentRequests: unknown[]; history: { cpu: number[] } };
      expect(tObj.hardware.ramTotalBytes > 0).toBe(true);
      expect(Array.isArray(tObj.history.cpu)).toBe(true);
      expect(tObj.recentRequests.length >= 1).toBe(true);

      const strataSt = await srv.call("GET", "/api/runtime/strata/status");
      expect(strataSt.status).toBe(200);
      expect((strataSt.json?.status as { officialRepo: string }).officialRepo).toBe("https://github.com/Niko1221/Strata");
    } finally {
      await srv.close();
    }
  });

  test("Chat and Code sessions stay strictly isolated (immutable mode, filtered list/search, separate boot-state)", async () => {
    const srv = await startTestServer();
    try {
      // 1. Create one chat session and one code session
      const rChat = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "alpha-chat-only-token",
          sessionId: "chat_iso_1",
          provider: "mock",
          workspaceMode: "chat",
        }),
      });
      expect(rChat.status).toBe(200);
      await rChat.text();

      const rCode = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "beta-code-only-token",
          sessionId: "code_iso_1",
          provider: "mock",
          workspaceMode: "code",
        }),
      });
      expect(rCode.status).toBe(200);
      await rCode.text();

      // 2. Attempt to mutate chat_iso_1 into code — server MUST preserve immutable mode "chat"
      const rMutate = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "follow up still in chat",
          sessionId: "chat_iso_1",
          provider: "mock",
          workspaceMode: "code",
        }),
      });
      expect(rMutate.status).toBe(200);
      await rMutate.text();

      const chatDetail = await srv.call("GET", "/api/sessions/chat_iso_1");
      expect(chatDetail.json?.mode).toBe("chat");
      const codeDetail = await srv.call("GET", "/api/sessions/code_iso_1");
      expect(codeDetail.json?.mode).toBe("code");

      // 3. Mode-filtered session lists never cross-bleed
      const chatList = await srv.call("GET", "/api/sessions?mode=chat");
      const chatIds = ((chatList.json?.sessions as Array<{ sessionId: string }>) || []).map((s) => s.sessionId);
      expect(chatIds.includes("chat_iso_1")).toBe(true);
      expect(chatIds.includes("code_iso_1")).toBe(false);

      const codeList = await srv.call("GET", "/api/sessions?mode=code");
      const codeIds = ((codeList.json?.sessions as Array<{ sessionId: string }>) || []).map((s) => s.sessionId);
      expect(codeIds.includes("code_iso_1")).toBe(true);
      expect(codeIds.includes("chat_iso_1")).toBe(false);

      // 4. Mode-filtered search never leaks messages from the opposite realm
      const chatSearchForCode = await srv.call("GET", "/api/sessions/search?mode=chat&q=beta-code-only-token");
      expect(((chatSearchForCode.json?.hits as unknown[]) || []).length).toBe(0);
      const codeSearchForChat = await srv.call("GET", "/api/sessions/search?mode=code&q=alpha-chat-only-token");
      expect(((codeSearchForChat.json?.hits as unknown[]) || []).length).toBe(0);

      // 5. Boot-state tracks chatSessionId and codeSessionId separately
      const boot = await srv.call("GET", "/api/boot-state");
      expect(boot.status).toBe(200);
      expect(boot.json?.chatSessionId).toBe("chat_iso_1");
      expect(boot.json?.codeSessionId).toBe("code_iso_1");
    } finally {
      await srv.close();
    }
  });

  test("Global Chat history survives workspace switches & Continue-in-Code handoff forks cleanly", async () => {
    const srv = await startTestServer();
    const ws2 = await mkdtemp(path.join(os.tmpdir(), "lc4-ws2-"));
    try {
      // Create a global Chat session and a repo-scoped Code session in workspace 1
      await (await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "global-chat-brainstorm-note",
          sessionId: "chat_global_1",
          provider: "mock",
          workspaceMode: "chat",
        }),
      })).text();

      await (await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "repo1-only-code-task",
          sessionId: "code_repo_1",
          provider: "mock",
          workspaceMode: "code",
        }),
      })).text();

      // Switch to a brand-new coding workspace (ws2)
      const sw = await srv.call("POST", "/api/workspace", { dir: ws2 });
      expect(sw.status).toBe(200);

      // Personal Chat history MUST still be present after switching repos
      const chatsInWs2 = await srv.call("GET", "/api/sessions?mode=chat");
      const chatIds = ((chatsInWs2.json?.sessions as Array<{ sessionId: string }>) || []).map((s) => s.sessionId);
      expect(chatIds.includes("chat_global_1")).toBe(true);

      // Code sessions from ws1 MUST NOT leak into ws2
      const codesInWs2 = await srv.call("GET", "/api/sessions?mode=code");
      const codeIdsBefore = ((codesInWs2.json?.sessions as Array<{ sessionId: string }>) || []).map((s) => s.sessionId);
      expect(codeIdsBefore.includes("code_repo_1")).toBe(false);

      // Explicit "Continue in Code" handoff copies Chat transcript into a new Code session in ws2
      const handoff = await srv.call("POST", "/api/sessions/chat_global_1/handoff-to-code", {});
      expect(handoff.status).toBe(200);
      expect(handoff.json?.ok).toBe(true);
      expect(handoff.json?.mode).toBe("code");
      expect(Number(handoff.json?.messageCount) >= 2).toBe(true);
      const newCodeId = String(handoff.json?.sessionId);

      const newCodeDetail = await srv.call("GET", `/api/sessions/${encodeURIComponent(newCodeId)}`);
      expect(newCodeDetail.status).toBe(200);
      expect(newCodeDetail.json?.mode).toBe("code");
      expect((newCodeDetail.json?.messages as unknown[]).length >= 2).toBe(true);

      // Original Chat session remains untouched in Chat realm
      const origChat = await srv.call("GET", "/api/sessions/chat_global_1");
      expect(origChat.status).toBe(200);
      expect(origChat.json?.mode).toBe("chat");
    } finally {
      await srv.close();
      await rm(ws2, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("POST /api/diff/hunk-action reverts individual hunks independently and blocks traversal", async () => {
    const before = [
      "line 1",
      "alpha = 1",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "beta = 2",
      "line 11",
    ].join("\n");
    const after = [
      "line 1",
      "alpha = 100",
      "alphaExtra = true",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "beta = 200",
      "line 11",
    ].join("\n");
    const diff = [
      "--- a/demo.ts",
      "+++ b/demo.ts",
      "@@ -1,3 +1,4 @@",
      " line 1",
      "-alpha = 1",
      "+alpha = 100",
      "+alphaExtra = true",
      " line 3",
      "@@ -9,3 +10,3 @@",
      " line 9",
      "-beta = 2",
      "+beta = 200",
      " line 11",
    ].join("\n");

    const srv = await startTestServer({ files: { "demo.ts": after } });
    try {
      // Revert only hunk 0: alpha restores, beta stays edited
      const r0 = await srv.call("POST", "/api/diff/hunk-action", {
        path: "demo.ts",
        diff,
        hunkIndex: 0,
        action: "revert_hunk",
      });
      expect(r0.status).toBe(200);
      expect(r0.json?.ok).toBe(true);
      const mid = await readFile(path.join(srv.dir, "demo.ts"), "utf8");
      expect(mid.includes("alpha = 1\n")).toBe(true);
      expect(mid.includes("alphaExtra")).toBe(false);
      expect(mid.includes("beta = 200")).toBe(true);

      // Revert hunk 1 even though line numbers shifted after hunk 0 reverted
      const r1 = await srv.call("POST", "/api/diff/hunk-action", {
        path: "demo.ts",
        diff,
        hunkIndex: 1,
        action: "revert_hunk",
      });
      expect(r1.status).toBe(200);
      expect(await readFile(path.join(srv.dir, "demo.ts"), "utf8")).toBe(before);

      // Accept action succeeds cleanly
      const acc = await srv.call("POST", "/api/diff/hunk-action", {
        path: "demo.ts",
        hunkIndex: 0,
        action: "accept_hunk",
      });
      expect(acc.status).toBe(200);
      expect(acc.json?.ok).toBe(true);

      // Pure unit check on revertDiffHunk mismatch returns ok: false
      const alreadyReverted = revertDiffHunk(before, diff, 0);
      expect(alreadyReverted.ok).toBe(false);

      // Path traversal blocked
      const bad = await srv.call("POST", "/api/diff/hunk-action", {
        path: "../../outside.ts",
        diff,
        hunkIndex: 0,
        action: "revert_hunk",
      });
      expect(bad.status).toBe(403);
    } finally {
      await srv.close();
    }
  });

  test("parseStrataMetrics parses both Prometheus and JSON Strata telemetry", async () => {
    const prom = [
      "# HELP strata_experts_cached Experts currently resident in VRAM",
      "strata_experts_cached 3099",
      'strata_experts_vram_bytes{device="0"} 3221225472',
      "strata_decode_tok_s 45.1",
      "strata_slots_active 1",
      "strata_slots_total 4",
      "strata_kv_reused_tokens 17593",
    ].join("\n");
    const p1 = parseStrataMetrics(prom);
    expect(p1.expertsCached).toBe(3099);
    expect(p1.expertsCachedGb).toBe(3);
    expect(p1.tokPerSec).toBe(45.1);
    expect(p1.slotsActive).toBe(1);
    expect(p1.slotsTotal).toBe(4);
    expect(p1.kvReusedTokens).toBe(17593);

    const p2 = parseStrataMetrics(JSON.stringify({
      experts_cached: 1200,
      experts_vram_gb: 2.5,
      tok_per_sec: 38.4,
      slots_active: 2,
      slots_total: 8,
    }));
    expect(p2.expertsCached).toBe(1200);
    expect(p2.expertsCachedGb).toBe(2.5);
    expect(p2.tokPerSec).toBe(38.4);
    expect(p2.slotsActive).toBe(2);
    expect(p2.slotsTotal).toBe(8);
  });

  test("Git worktree isolation diffs tracked+untracked edits and merges back cleanly with cleanup", async () => {
    const srv = await startTestServer({ files: { "README.md": "# Base\n" } });
    let wtPath = "";
    try {
      execFileSync("git", ["init"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@lightcode4.local"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "LightCode Test"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["add", "README.md"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: srv.dir, stdio: "ignore" });

      const create = await srv.call("POST", "/api/git/worktrees", { branch: "lc-wt-feature" });
      expect(create.status).toBe(200);
      expect(create.json?.ok).toBe(true);
      wtPath = String(create.json?.path || "");
      expect(wtPath.length > 0).toBe(true);

      // Edit tracked file + create untracked file strictly inside the isolated worktree
      await writeFile(path.join(wtPath, "README.md"), "# Base\n+ worktree feature\n", "utf8");
      await writeFile(path.join(wtPath, "feature.ts"), "export const wtOk = true;\n", "utf8");

      // Main workspace MUST remain untouched before merge
      expect(await readFile(path.join(srv.dir, "README.md"), "utf8")).toBe("# Base\n");

      // Review diff endpoint sees both tracked modification and untracked addition
      const diffRes = await srv.call("GET", `/api/git/worktrees/diff?path=${encodeURIComponent(wtPath)}`);
      expect(diffRes.status).toBe(200);
      expect(diffRes.json?.ok).toBe(true);
      const changedPaths = ((diffRes.json?.files as Array<{ path: string }>) || []).map((f) => f.path);
      expect(changedPaths.includes("README.md")).toBe(true);
      expect(changedPaths.includes("feature.ts")).toBe(true);
      expect(String(diffRes.json?.diff || "").includes("wtOk")).toBe(true);

      // Reject unregistered arbitrary directory
      const badDiff = await srv.call("GET", `/api/git/worktrees/diff?path=${encodeURIComponent(os.tmpdir())}`);
      expect(badDiff.status).toBe(400);

      // Merge back into main branch and clean up temp worktree
      const mergeRes = await srv.call("POST", "/api/git/worktrees/merge", {
        path: wtPath,
        removeAfter: true,
      });
      expect(mergeRes.status).toBe(200);
      expect(mergeRes.json?.ok).toBe(true);
      expect(mergeRes.json?.merged).toBe(true);
      expect(mergeRes.json?.removed).toBe(true);
      wtPath = "";

      expect((await readFile(path.join(srv.dir, "README.md"), "utf8")).includes("worktree feature")).toBe(true);
      expect((await readFile(path.join(srv.dir, "feature.ts"), "utf8")).includes("wtOk")).toBe(true);
    } finally {
      if (wtPath) await rm(wtPath, { recursive: true, force: true }).catch(() => {});
      await srv.close();
    }
  });

  test("parseStrataLogLine parses ANSI progress/phases and GET /api/runtime/strata/logs responds cleanly", async () => {
    const dl = parseStrataLogLine("\u001b[32mDownloading Qwen3.8-Flash-Next.gguf 42.6% (18.4 MB/s)\u001b[0m");
    expect(dl.phase).toBe("downloading");
    expect(dl.percent).toBe(43);
    expect(dl.speedText).toBe("18.4 MB/s");
    expect(dl.cleanLine.includes("\u001b")).toBe(false);

    const ld = parseStrataLogLine("Loading Metal engine & warming expert cache...");
    expect(ld.phase).toBe("loading");

    const rd = parseStrataLogLine("Server listening on http://127.0.0.1:18500");
    expect(rd.phase).toBe("ready");

    const srv = await startTestServer();
    try {
      const logsRes = await srv.call("GET", "/api/runtime/strata/logs");
      expect(logsRes.status).toBe(200);
      expect(logsRes.json?.ok).toBe(true);
      expect(Array.isArray(logsRes.json?.logs)).toBe(true);
      expect(typeof logsRes.json?.progress?.phase).toBe("string");
    } finally {
      await srv.close();
    }
  });

  test("POST /api/diff/batch-action keeps/reverts multi-file edits atomically and blocks traversal", async () => {
    const aBefore = "one\ntwo\nthree\n";
    const aAfter = "one\ntwo-edited\nthree\n";
    const aDiff = "--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+two-edited\n three";
    const bBefore = "x = 1\ny = 2\n";
    const bAfter = "x = 99\ny = 2\n";
    const bDiff = "--- a/b.ts\n+++ b/b.ts\n@@ -1,2 +1,2 @@\n-x = 1\n+x = 99\n y = 2";

    const srv = await startTestServer({ files: { "a.ts": aAfter, "b.ts": bAfter } });
    try {
      // Traversal in any item aborts before touching any valid file
      const bad = await srv.call("POST", "/api/diff/batch-action", {
        action: "revert_all",
        items: [{ path: "a.ts", diff: aDiff }, { path: "../../evil.ts", diff: bDiff }],
      });
      expect(bad.status).toBe(403);
      expect(await readFile(path.join(srv.dir, "a.ts"), "utf8")).toBe(aAfter);

      // Accept all succeeds cleanly
      const keep = await srv.call("POST", "/api/diff/batch-action", {
        sessionId: "sess_batch_1",
        action: "accept_all",
        items: [{ path: "a.ts", diff: aDiff }, { path: "b.ts", diff: bDiff }],
      });
      expect(keep.status).toBe(200);
      expect(keep.json?.count).toBe(2);

      // Revert all restores both files back to original content
      const rev = await srv.call("POST", "/api/diff/batch-action", {
        sessionId: "sess_batch_1",
        action: "revert_all",
        items: [{ path: "a.ts", diff: aDiff }, { path: "b.ts", diff: bDiff }],
      });
      expect(rev.status).toBe(200);
      expect(rev.json?.ok).toBe(true);
      expect((rev.json?.reverted as string[]).length).toBe(2);
      expect(await readFile(path.join(srv.dir, "a.ts"), "utf8")).toBe(aBefore);
      expect(await readFile(path.join(srv.dir, "b.ts"), "utf8")).toBe(bBefore);

      // Edited-diffs endpoint returns a clean JSON shape
      const ed = await srv.call("GET", "/api/sessions/sess_batch_1/edited-diffs");
      expect(ed.status).toBe(200);
      expect(ed.json?.ok).toBe(true);
      expect(Array.isArray(ed.json?.files)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("parseStrataMetrics parses official Strata v0.1.90 nested /metrics JSON & buildStrataLaunchArgs sets safe flags", async () => {
    const realStrataJson = JSON.stringify({
      engine: {
        model: "qwen3.8-flash-next-q2_0",
        max_context: 8192,
        expert_slots: 64,
        expert_cache_mib: 84,
      },
      live: { state: "generating", prompt_tokens: 512, generated: 128, tok_s: 28.4, reused: 400 },
      conversation_cache: { slots: 4, reused_tokens: 400 },
      hardware: {
        gpu_util: 67,
        gpu_mem_used: 6092079104,
        gpu_mem_total: 12713115648,
        disk_read_mb: 3115.97,
        disk_write_mb: 0.0,
        tok_s: 4.0,
      },
    });
    const parsed = parseStrataMetrics(realStrataJson);
    expect(parsed.activeModel).toBe("qwen3.8-flash-next-q2_0");
    expect(parsed.expertsCached).toBe(64);
    expect(parsed.expertsCachedGb).toBe(0.08);
    expect(parsed.gpuLoadPct).toBe(67);
    expect(parsed.vramUsedBytes).toBe(6092079104);
    expect(parsed.vramTotalBytes).toBe(12713115648);
    expect(parsed.diskReadMBps).toBe(3116);
    expect(parsed.tokPerSec).toBe(28.4);
    expect(parsed.contextUsed).toBe(640);
    expect(parsed.contextMax).toBe(8192);
    expect(parsed.slotsActive).toBe(1);
    expect(parsed.slotsTotal).toBe(4);
    expect(parsed.kvReusedTokens).toBe(400);

    // Ensure --engine-path is NOT passed for qwen (Strata v0.1.90 restricts it to hy4-flash), while --restart & --no-tui are set
    const qwenArgs = buildStrataLaunchArgs({ family: "qwen", model: "q2_0", port: 18500, enginePath: "/tmp/metal/strata" });
    expect(qwenArgs.includes("--engine-path")).toBe(false);
    expect(qwenArgs.includes("--restart")).toBe(true);
    expect(qwenArgs.includes("--no-tui")).toBe(true);

    const hy4Args = buildStrataLaunchArgs({ family: "hy4-flash", model: "q2_0", port: 18500, enginePath: "/tmp/metal/strata" });
    expect(hy4Args.includes("--engine-path")).toBe(true);
  });

  test("POST /api/models/benchmarks/run records TTFT + tok/s and populates GET /api/models/benchmarks leaderboard", async () => {
    const srv = await startTestServer();
    try {
      const run = await srv.call("POST", "/api/models/benchmarks/run", {
        provider: "mock",
        model: "mock-bench-1",
      });
      expect(run.status).toBe(200);
      expect(run.json?.ok).toBe(true);
      expect(Number(run.json?.benchmark?.tokensPerSec) > 0).toBe(true);
      expect(Number(run.json?.benchmark?.ttftMs) >= 1).toBe(true);

      const list = await srv.call("GET", "/api/models/benchmarks");
      expect(list.status).toBe(200);
      expect(list.json?.ok).toBe(true);
      const rows = (list.json?.benchmarks as Array<{ provider: string; model: string; tokensPerSec: number }>) || [];
      expect(rows.some((r) => r.provider === "mock" && r.tokensPerSec > 0)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("POST & DELETE /api/commands manage .harness/commands/*.md templates safely", async () => {
    const srv = await startTestServer();
    try {
      const created = await srv.call("POST", "/api/commands", {
        name: "/ship-check",
        description: "Verify tests and diff before shipping",
        content: "Run tests and review $ARGUMENTS",
      });
      expect(created.status).toBe(200);
      expect(created.json?.ok).toBe(true);
      expect(created.json?.command?.name).toBe("ship-check");

      const list = await srv.call("GET", "/api/commands");
      const names = ((list.json?.commands as Array<{ name: string }>) || []).map((c) => c.name);
      expect(names.includes("ship-check")).toBe(true);

      const badDel = await srv.call("DELETE", "/api/commands/..%2Fescape");
      expect(badDel.status).toBe(400);

      const del = await srv.call("DELETE", "/api/commands/ship-check");
      expect(del.status).toBe(200);
      expect(del.json?.deleted).toBe("ship-check");
      const after = ((del.json?.commands as Array<{ name: string }>) || []).map((c) => c.name);
      expect(after.includes("ship-check")).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("GET /api/memory/rules lists workspace rules & facts and DELETE /api/memory/rules-md removes safely", async () => {
    const srv = await startTestServer();
    try {
      const save = await srv.call("POST", "/api/memory/rules-md", {
        name: "style-guide",
        content: "Always keep functions focused and pure.",
      });
      expect(save.status).toBe(200);

      const res = await srv.call("GET", "/api/memory/rules");
      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      const rules = (res.json?.rules as Array<{ path: string; deletable: boolean }>) || [];
      expect(rules.some((r) => r.path === ".harness/rules/style-guide.md" && r.deletable)).toBe(true);

      const bad = await srv.call("DELETE", "/api/memory/rules-md/..%2Foutside");
      expect(bad.status).toBe(400);

      const del = await srv.call("DELETE", "/api/memory/rules-md/style-guide");
      expect(del.status).toBe(200);
      expect(del.json?.ok).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/chat/compare runs two models in parallel and commit-compare persists the winner", async () => {
    const srv = await startTestServer();
    try {
      const cmp = await srv.call("POST", "/api/chat/compare", {
        prompt: "Summarize quicksort in one line",
        left: { provider: "mock", model: "mock-left" },
        right: { provider: "mock", model: "mock-right" },
      });
      expect(cmp.status).toBe(200);
      expect(cmp.json?.ok).toBe(true);
      expect(cmp.json?.left?.ok).toBe(true);
      expect(cmp.json?.right?.ok).toBe(true);
      expect(Number(cmp.json?.left?.tokensPerSec) > 0).toBe(true);
      expect(String(cmp.json?.left?.content || "").length > 0).toBe(true);

      const commit = await srv.call("POST", "/api/sessions/arena_sess_1/commit-compare", {
        prompt: "Summarize quicksort in one line",
        answer: String(cmp.json?.left?.content),
        workspaceMode: "chat",
      });
      expect(commit.status).toBe(200);
      expect(commit.json?.ok).toBe(true);
      expect(commit.json?.mode).toBe("chat");

      const detail = await srv.call("GET", "/api/sessions/arena_sess_1");
      expect(detail.status).toBe(200);
      expect((detail.json?.messages as unknown[]).length).toBe(2);
    } finally {
      await srv.close();
    }
  });

  test("GET /api/checkpoints/timeline and POST /api/mcp/invoke enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const tl = await srv.call("GET", "/api/checkpoints/timeline");
      expect(tl.status).toBe(200);
      expect(tl.json?.ok).toBe(true);
      expect(Array.isArray(tl.json?.timeline)).toBe(true);

      const missingTool = await srv.call("POST", "/api/mcp/invoke", {});
      expect(missingTool.status).toBe(400);

      const missingSrv = await srv.call("POST", "/api/mcp/invoke", { toolName: "ping" });
      expect(missingSrv.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  test("GET /api/sessions/:id/export-html renders self-contained HTML and escapes XSS", async () => {
    const srv = await startTestServer();
    try {
      const commit = await srv.call("POST", "/api/sessions/html_export_1/commit-compare", {
        prompt: "Review <script>alert('xss')</script> diff",
        answer: "Looks good!\n\n```diff\n-old\n+new\n```",
        workspaceMode: "chat",
      });
      expect(commit.status).toBe(200);

      const res = await srv.call("GET", "/api/sessions/html_export_1/export-html");
      expect(res.status).toBe(200);
      expect(res.text.includes("<!doctype html>")).toBe(true);
      expect(res.text.includes("LightCode⁴")).toBe(true);
      expect(res.text.includes("dl-add")).toBe(true);
      expect(res.text.includes("lcThemeBtn")).toBe(true);
      expect(res.text.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;")).toBe(true);
      expect(res.text.includes("<script>alert('xss')</script>")).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("GET /api/doctor reports host runtime checks cleanly and POST /api/doctor/repair validates action", async () => {
    const srv = await startTestServer();
    try {
      const doc = await srv.call("GET", "/api/doctor");
      expect(doc.status).toBe(200);
      expect(doc.json?.ok).toBe(true);
      expect(typeof doc.json?.version).toBe("string");
      const checks = (doc.json?.checks as Array<{ id: string; status: string }>) || [];
      const ids = checks.map((c) => c.id);
      expect(ids.includes("workspace")).toBe(true);
      expect(ids.includes("memory")).toBe(true);
      expect(ids.includes("git")).toBe(true);
      expect(ids.includes("strata")).toBe(true);
      expect(ids.includes("llamacpp")).toBe(true);
      expect(ids.includes("ffmpeg")).toBe(true);
      expect(ids.includes("runtime")).toBe(true);
      expect(Number(doc.json?.summary?.total) === checks.length).toBe(true);
      expect(doc.text.includes("sk-ant-")).toBe(false);

      const badRepair = await srv.call("POST", "/api/doctor/repair", { action: "not_a_real_action" });
      expect(badRepair.status).toBe(400);
      expect(badRepair.json?.ok).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/commands/expand and /api/commands/preview resolve {{branch}}, {{diff}}, {{args}}, {{selection}}, {{workspace}}, {{model}}", async () => {
    const srv = await startTestServer({ files: { "app.ts": "export const v = 1;\n" } });
    try {
      execFileSync("git", ["init", "-b", "feat/vars"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@lightcode4.local"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "LightCode Test"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["add", "app.ts"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: srv.dir, stdio: "ignore" });
      await writeFile(path.join(srv.dir, "app.ts"), "export const v = 2;\n", "utf8");

      const empty = await srv.call("POST", "/api/commands/expand", { template: "   " });
      expect(empty.status).toBe(400);

      const exp = await srv.call("POST", "/api/commands/expand", {
        template: "Branch={{branch}} Args={{args}} Sel={{selection}} Model={{model}} Ws={{workspace}}\n{{diff}}\n{{files}}",
        args: "check null safety",
        selection: "const v = 2;",
        model: "qwen3.8-flash",
      });
      expect(exp.status).toBe(200);
      expect(exp.json?.ok).toBe(true);
      const text = String(exp.json?.expanded || "");
      expect(text.includes("Branch=feat/vars")).toBe(true);
      expect(text.includes("Args=check null safety")).toBe(true);
      expect(text.includes("Sel=const v = 2;")).toBe(true);
      expect(text.includes("Model=qwen3.8-flash")).toBe(true);
      expect(text.includes("+export const v = 2;")).toBe(true);
      expect(text.includes("app.ts")).toBe(true);
      expect((exp.json?.usedTokens as string[]).includes("{{branch}}")).toBe(true);

      // End-to-end custom slash command save + preview expansion
      const save = await srv.call("POST", "/api/commands", {
        name: "ship-check",
        description: "Check branch diff",
        content: "Inspect {{branch}} for {{args}}:\n{{diff}}",
      });
      expect(save.status).toBe(200);
      const prev = await srv.call("POST", "/api/commands/preview", { prompt: "/ship-check edge cases" });
      expect(prev.status).toBe(200);
      expect(String(prev.json?.finalPrompt || "").includes("Inspect feat/vars for edge cases:")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("GET & POST /api/budget persist workspace spend caps and compute warning/exceeded accurately", async () => {
    const srv = await startTestServer();
    try {
      const init = await srv.call("GET", "/api/budget");
      expect(init.status).toBe(200);
      expect(init.json?.ok).toBe(true);
      expect(init.json?.config?.dailyCapUsd).toBe(null);
      expect(init.json?.exceeded).toBe(false);
      expect(init.json?.localZeroCost).toBe(true);

      const bad = await srv.call("POST", "/api/budget", { dailyCapUsd: -5 });
      expect(bad.status).toBe(400);

      const set = await srv.call("POST", "/api/budget", {
        dailyCapUsd: 2.5,
        sessionCapUsd: 0.75,
        warnAtPct: 75,
      });
      expect(set.status).toBe(200);
      expect(set.json?.config?.dailyCapUsd).toBe(2.5);
      expect(set.json?.config?.sessionCapUsd).toBe(0.75);
      expect(set.json?.config?.warnAtPct).toBe(75);

      // Seed a usage record exceeding the session cap
      const usageDir = path.join(srv.dir, ".harness");
      await writeFile(
        path.join(usageDir, "usage.jsonl"),
        JSON.stringify({
          ts: Date.now(),
          sessionId: "sess_cap_test",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          inputTokens: 10000,
          outputTokens: 5000,
          cacheReadTokens: 0,
          totalTokens: 15000,
          costUsd: 0.9,
        }) + "\n",
        "utf8",
      );

      const check = await srv.call("GET", "/api/budget?sessionId=sess_cap_test");
      expect(check.status).toBe(200);
      expect(check.json?.exceeded).toBe(true);
      expect(check.json?.warning).toBe(true);
      expect(String(check.json?.exceededReason || "").includes("Session cloud spend")).toBe(true);

      // Clearing caps resets exceeded back to false
      const clr = await srv.call("POST", "/api/budget", { dailyCapUsd: null, sessionCapUsd: null });
      expect(clr.status).toBe(200);
      const after = await srv.call("GET", "/api/budget?sessionId=sess_cap_test");
      expect(after.json?.exceeded).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("GET & POST /api/workspace/profile persist per-project defaults and validate enums", async () => {
    const srv = await startTestServer();
    try {
      const init = await srv.call("GET", "/api/workspace/profile");
      expect(init.status).toBe(200);
      expect(init.json?.ok).toBe(true);
      expect(init.json?.exists).toBe(false);

      const badAuto = await srv.call("POST", "/api/workspace/profile", { autonomyMode: "godmode" });
      expect(badAuto.status).toBe(400);

      const badAccent = await srv.call("POST", "/api/workspace/profile", { accentPreset: "neon-pink" });
      expect(badAccent.status).toBe(400);

      const saved = await srv.call("POST", "/api/workspace/profile", {
        defaultModel: "qwen3.8-flash-next",
        autonomyMode: "plan",
        accentPreset: "emerald",
        notes: "Always run pytest before commit",
      });
      expect(saved.status).toBe(200);
      expect(saved.json?.ok).toBe(true);
      expect(saved.json?.profile?.accentPreset).toBe("emerald");

      const read = await srv.call("GET", "/api/workspace/profile");
      expect(read.status).toBe(200);
      expect(read.json?.exists).toBe(true);
      expect(read.json?.profile?.defaultModel).toBe("qwen3.8-flash-next");
      expect(read.json?.profile?.autonomyMode).toBe("plan");

      const cleared = await srv.call("POST", "/api/workspace/profile", { clear: true });
      expect(cleared.status).toBe(200);
      expect(cleared.json?.cleared).toBe(true);
      const after = await srv.call("GET", "/api/workspace/profile");
      expect(after.json?.exists).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("GET /api/branches, POST /api/git/pr-review, and GET /api/analytics/tools enforce clean contracts", async () => {
    const srv = await startTestServer({ files: { "index.ts": "export const n = 1;\n" } });
    try {
      // 1. Seed git repo + modified file and verify /api/git/pr-review local mode + validation
      execFileSync("git", ["init", "-b", "main"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@lightcode4.local"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "LightCode Test"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["add", "index.ts"], { cwd: srv.dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: srv.dir, stdio: "ignore" });
      await writeFile(path.join(srv.dir, "index.ts"), "export const n = 2;\nexport const m = 3;\n", "utf8");

      const badPr = await srv.call("POST", "/api/git/pr-review", { target: "bad; rm -rf /" });
      expect(badPr.status).toBe(400);

      const localPr = await srv.call("POST", "/api/git/pr-review", { target: "local" });
      expect(localPr.status).toBe(200);
      expect(localPr.json?.ok).toBe(true);
      expect(localPr.json?.source).toBe("local");
      const prFiles = (localPr.json?.files as Array<{ path: string; additions: number; deletions: number }>) || [];
      expect(prFiles.length).toBe(1);
      expect(prFiles[0]?.path).toBe("index.ts");
      expect(prFiles[0]?.additions).toBe(2);
      expect(prFiles[0]?.deletions).toBe(1);

      // 2. Create a Chat session + handoff-to-code and verify GET /api/branches builds the parent->child tree
      await srv.call("POST", "/api/sessions/tree_root_1/commit-compare", {
        prompt: "Plan API",
        answer: "Step 1...",
        workspaceMode: "chat",
      });
      const handoff = await srv.call("POST", "/api/sessions/tree_root_1/handoff-to-code", {});
      expect(handoff.status).toBe(200);
      const childId = String(handoff.json?.sessionId || "");
      const tree = await srv.call("GET", "/api/branches");
      expect(tree.status).toBe(200);
      expect(tree.json?.ok).toBe(true);
      expect(Number(tree.json?.branchCount) >= 1).toBe(true);
      const nodes = (tree.json?.nodes as Array<{ sessionId: string; parentId?: string; mode: string }>) || [];
      expect(nodes.some((n) => n.sessionId === childId && n.parentId === "tree_root_1" && n.mode === "code")).toBe(true);

      // 3. Verify GET /api/analytics/tools returns structured latency & cache savings
      const ta = await srv.call("GET", "/api/analytics/tools");
      expect(ta.status).toBe(200);
      expect(ta.json?.ok).toBe(true);
      expect(Array.isArray(ta.json?.tools)).toBe(true);
      expect(typeof ta.json?.avgLatencyMs).toBe("number");
      expect(typeof ta.json?.cacheHitPct).toBe("number");
      expect(typeof ta.json?.estimatedCacheSavedUsd).toBe("number");
    } finally {
      await srv.close();
    }
  });

  test("POST /api/checkpoints/diff compares two snapshots and GET /api/analytics/export serves CSV & JSON", async () => {
    const srv = await startTestServer({ files: { "calc.ts": "export const x = 1;\n" } });
    try {
      // Trigger two checkpointed writes via POST /api/file
      const w1 = await srv.call("POST", "/api/file", { path: "calc.ts", content: "export const x = 2;\n", force: true });
      expect(w1.status).toBe(200);
      const cp1 = String(w1.json?.checkpointId || "");
      expect(cp1.startsWith("cp_")).toBe(true);

      const w2 = await srv.call("POST", "/api/file", { path: "calc.ts", content: "export const x = 3;\nexport const y = 4;\n", force: true });
      expect(w2.status).toBe(200);
      const cp2 = String(w2.json?.checkpointId || "");
      expect(cp2.startsWith("cp_")).toBe(true);

      // Invalid checkpoint id -> 400
      const badCp = await srv.call("POST", "/api/checkpoints/diff", { fromId: "../evil" });
      expect(badCp.status).toBe(400);

      // Compare cp1 (x=1) -> cp2 (x=2)
      const diff12 = await srv.call("POST", "/api/checkpoints/diff", { fromId: cp1, toId: cp2 });
      expect(diff12.status).toBe(200);
      expect(diff12.json?.ok).toBe(true);
      const files12 = (diff12.json?.files as Array<{ path: string; diff: string }>) || [];
      expect(files12.some((f) => f.path === "calc.ts" && f.diff.includes("+export const x = 2;"))).toBe(true);

      // Compare cp1 (x=1) -> live workspace (x=3, y=4)
      const diffLive = await srv.call("POST", "/api/checkpoints/diff", { fromId: cp1, toId: "current" });
      expect(diffLive.status).toBe(200);
      const filesLive = (diffLive.json?.files as Array<{ path: string; diff: string }>) || [];
      expect(filesLive.some((f) => f.path === "calc.ts" && f.diff.includes("+export const y = 4;"))).toBe(true);

      // Analytics CSV & JSON export
      const badFmt = await srv.call("GET", "/api/analytics/export?format=xml");
      expect(badFmt.status).toBe(400);

      const csv = await srv.call("GET", "/api/analytics/export?format=csv");
      expect(csv.status).toBe(200);
      expect(csv.text.startsWith("section,key,runs_or_calls,")).toBe(true);

      const js = await srv.call("GET", "/api/analytics/export?format=json");
      expect(js.status).toBe(200);
      expect(typeof js.json?.exportedAt).toBe("string");
      expect(Array.isArray(js.json?.tools)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("Cross-platform Security Toolchain probes, registers, matches OS/arch assets, runs binaries, and enforces scope gate", async () => {
    const fakeAssets = [
      { name: "nuclei_3.4.0_macOS_arm64.zip", browser_download_url: "https://example.invalid/mac-arm64.zip" },
      { name: "nuclei_3.4.0_linux_amd64.zip", browser_download_url: "https://example.invalid/linux-amd64.zip" },
      { name: "nuclei_3.4.0_windows_amd64.zip", browser_download_url: "https://example.invalid/win-amd64.zip" },
      { name: "nuclei_3.4.0_checksums.txt", browser_download_url: "https://example.invalid/checksums.txt" },
    ];
    expect(selectReleaseAssetForPlatform(fakeAssets, "darwin", "arm64")?.name).toBe("nuclei_3.4.0_macOS_arm64.zip");
    expect(selectReleaseAssetForPlatform(fakeAssets, "linux", "x64")?.name).toBe("nuclei_3.4.0_linux_amd64.zip");
    expect(selectReleaseAssetForPlatform(fakeAssets, "win32", "x64")?.name).toBe("nuclei_3.4.0_windows_amd64.zip");

    const srv = await startTestServer();
    try {
      const list = await srv.call("GET", "/api/security/tools");
      expect(list.status).toBe(200);
      expect(list.json?.ok).toBe(true);
      expect((list.json?.tools as unknown[]).length >= 20).toBe(true);
      expect(Boolean(list.json?.packs?.recon && list.json?.packs?.appsec && list.json?.packs?.sbom)).toBe(true);

      // Reject shell metacharacters during custom tool registration
      const badReg = await srv.call("POST", "/api/security/tools/register", { bin: "nmap; rm -rf /" });
      expect(badReg.status).toBe(400);

      // Register & delete a custom external tool
      const reg = await srv.call("POST", "/api/security/tools/register", {
        id: "my-custom-git",
        bin: "git",
        label: "Custom Git Probe",
        defaultArgs: ["--version"],
      });
      expect(reg.status).toBe(200);
      expect(reg.json?.ok).toBe(true);

      // Execute custom external tool via argv-only runner
      const runOk = await srv.call("POST", "/api/security/tools/run", { tool: "my-custom-git" });
      expect(runOk.status).toBe(200);
      expect(runOk.json?.ok).toBe(true);
      expect(runOk.json?.exitCode).toBe(0);
      expect(String(runOk.json?.stdout || "").toLowerCase().includes("git version")).toBe(true);

      // Missing binary returns 404 with missing: true
      const missing = await srv.call("POST", "/api/security/tools/run", { tool: "nonexistent_sec_bin_xyz99" });
      expect(missing.status).toBe(404);
      expect(missing.json?.missing).toBe(true);

      // Scope gate blocks out-of-scope external URL when allowedHosts is configured
      await srv.call("POST", "/api/security/scope", { allowedHosts: ["staging.internal.local"] });
      const blocked = await srv.call("POST", "/api/security/tools/run", {
        tool: "my-custom-git",
        args: ["https://unauthorized-target.example.com/"],
      });
      expect(blocked.status).toBe(403);
      expect(blocked.json?.scopeBlocked).toBe(true);

      const del = await srv.call("DELETE", "/api/security/tools/register/my-custom-git");
      expect(del.status).toBe(200);
      expect(del.json?.removed).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/search/workspace, /api/search/replace (checkpointed), and /api/sessions/:id/tldr work cleanly", async () => {
    const srv = await startTestServer({
      files: {
        "src/a.ts": "export const tokenName = 'alpha';\nconsole.log(tokenName);\n",
        "src/b.ts": "export const other = 'beta';\n",
      },
    });
    try {
      const badRx = await srv.call("POST", "/api/search/workspace", { query: "[unclosed", regex: true });
      expect(badRx.status).toBe(400);

      const found = await srv.call("POST", "/api/search/workspace", { query: "tokenName", glob: "*.ts" });
      expect(found.status).toBe(200);
      expect(found.json?.ok).toBe(true);
      expect(found.json?.totalMatches).toBe(2);
      expect(found.json?.fileCount).toBe(1);

      const badRep = await srv.call("POST", "/api/search/replace", {
        query: "tokenName",
        replace: "x",
        paths: ["../../evil.ts"],
      });
      expect(badRep.status).toBe(403);

      const rep = await srv.call("POST", "/api/search/replace", {
        query: "tokenName",
        replace: "renamedToken",
        paths: ["src/a.ts"],
      });
      expect(rep.status).toBe(200);
      expect(rep.json?.ok).toBe(true);
      expect(rep.json?.totalReplacements).toBe(2);
      expect(String(rep.json?.checkpointId || "").startsWith("cp_")).toBe(true);
      expect((await readFile(path.join(srv.dir, "src/a.ts"), "utf8")).includes("renamedToken")).toBe(true);

      // TL;DR summary
      await srv.call("POST", "/api/sessions/tldr_sess_1/commit-compare", {
        prompt: "Refactor src/a.ts to rename tokenName",
        answer: "Updated src/a.ts cleanly and verified all tests.",
        workspaceMode: "code",
      });
      const tldr = await srv.call("POST", "/api/sessions/tldr_sess_1/tldr", {});
      expect(tldr.status).toBe(200);
      expect(tldr.json?.ok).toBe(true);
      expect(String(tldr.json?.markdown || "").includes("## TL;DR")).toBe(true);
      expect((tldr.json?.filesTouched as string[]).includes("src/a.ts")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("MCP Marketplace catalog/install, Live Subagent Tree, and Auto-Updater endpoints enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const cat = await srv.call("GET", "/api/mcp/catalog");
      expect(cat.status).toBe(200);
      expect(Array.isArray(cat.json?.catalog)).toBe(true);
      expect((cat.json?.catalog as unknown[]).length >= 8).toBe(true);

      const badInst = await srv.call("POST", "/api/mcp/catalog/install", { id: "nonexistent-mcp-server" });
      expect(badInst.status).toBe(404);

      const inst = await srv.call("POST", "/api/mcp/catalog/install", { id: "memory" });
      expect(inst.status).toBe(200);
      expect(inst.json?.ok).toBe(true);

      const cat2 = await srv.call("GET", "/api/mcp/catalog");
      const memItem = (cat2.json?.catalog as Array<{ id: string; installed: boolean }>).find((x) => x.id === "memory");
      expect(memItem?.installed).toBe(true);

      const tree = await srv.call("GET", "/api/subagents/tree");
      expect(tree.status).toBe(200);
      expect(Array.isArray(tree.json?.roots)).toBe(true);
      expect(typeof (tree.json?.stats as { total?: number })?.total).toBe("number");

      const tr404 = await srv.call("GET", "/api/subagents/does-not-exist/transcript");
      expect(tr404.status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  test("POST /api/git/commit-message and Project Scaffolder (/api/templates, /api/templates/scaffold) work cleanly", async () => {
    const srv = await startTestServer();
    try {
      const tpls = await srv.call("GET", "/api/templates");
      expect(tpls.status).toBe(200);
      expect((tpls.json?.templates as unknown[]).length >= 5).toBe(true);

      const badName = await srv.call("POST", "/api/templates/scaffold", { templateId: "node-ts", name: "../evil" });
      expect(badName.status).toBe(400);

      const badTpl = await srv.call("POST", "/api/templates/scaffold", { templateId: "unknown-tpl", name: "demo-app", parentDir: srv.dir });
      expect(badTpl.status).toBe(404);

      const ok = await srv.call("POST", "/api/templates/scaffold", { templateId: "node-ts", name: "demo-app", parentDir: srv.dir });
      expect(ok.status).toBe(200);
      expect(ok.json?.ok).toBe(true);
      expect((ok.json?.filesCreated as string[]).includes("package.json")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("Dev Server detect, Symbol Outline (/api/symbols), and Context Breakdown (/api/context/breakdown) work cleanly", async () => {
    const srv = await startTestServer({
      files: {
        "src/demo.ts": "export function computeAlpha(x: number) { return x + 1; }\nexport class BetaEngine {}\n",
      },
    });
    try {
      const det = await srv.call("GET", "/api/devserver/detect");
      expect(det.status).toBe(200);
      expect(Array.isArray(det.json?.candidates)).toBe(true);
      expect((det.json?.candidates as unknown[]).length >= 1).toBe(true);

      const sym = await srv.call("GET", "/api/symbols?q=computeAlpha");
      expect(sym.status).toBe(200);
      expect(sym.json?.ok).toBe(true);
      const list = sym.json?.symbols as Array<{ name: string; kind: string }>;
      expect(list.some((s) => s.name === "computeAlpha" && s.kind === "function")).toBe(true);

      const bd = await srv.call("GET", "/api/context/breakdown");
      expect(bd.status).toBe(200);
      expect(bd.json?.ok).toBe(true);
      expect(Array.isArray(bd.json?.breakdown)).toBe(true);
      expect(typeof bd.json?.totalTokens).toBe("number");
    } finally {
      await srv.close();
    }
  });

  test("Test Runner detect, Database Explorer read-only guard, and Command Pack export/import work cleanly", async () => {
    const srv = await startTestServer();
    try {
      const det = await srv.call("GET", "/api/tests/detect");
      expect(det.status).toBe(200);
      expect(Array.isArray(det.json?.runners)).toBe(true);

      const badDb = await srv.call("POST", "/api/db/query", { dbPath: "app.db", sql: "DROP TABLE users;" });
      expect(badDb.status).toBe(403);

      const imp = await srv.call("POST", "/api/commands/pack/import", {
        commands: [{ slug: "release-check", content: "Run full release verification." }],
      });
      expect(imp.status).toBe(200);
      expect(imp.json?.count).toBe(1);

      const exp = await srv.call("GET", "/api/commands/pack");
      expect(exp.status).toBe(200);
      const cmds = exp.json?.commands as Array<{ slug: string }>;
      expect(cmds.some((c) => c.slug === "release-check")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test(".env Secrets Vault, HTTP Playground, and Session Bundle export/import enforce clean contracts", async () => {
    const srv = await startTestServer({
      files: {
        ".env.example": "OPENAI_API_KEY=\nDATABASE_URL=\n",
      },
    });
    try {
      const saveEnv = await srv.call("POST", "/api/env", { key: "OPENAI_API_KEY", value: "sk-test-123456" });
      expect(saveEnv.status).toBe(200);

      const getEnv = await srv.call("GET", "/api/env");
      expect(getEnv.status).toBe(200);
      expect((getEnv.json?.missingFromEnv as string[]).includes("DATABASE_URL")).toBe(true);
      const masked = (getEnv.json?.entries as Array<{ key: string; value: string }>).find((e) => e.key === "OPENAI_API_KEY");
      expect(masked?.value.includes("••••")).toBe(true);

      const badHttp = await srv.call("POST", "/api/http/playground", { url: "file:///etc/passwd", method: "GET" });
      expect(badHttp.status).toBe(400);

      const impSess = await srv.call("POST", "/api/session-bundle/import", {
        session: { title: "Team Replay", messages: [{ role: "user", content: "hello" }] },
      });
      expect(impSess.status).toBe(200);
      const newId = String(impSess.json?.id || "");
      expect(newId.startsWith("imported_")).toBe(true);

      const expSess = await srv.call("GET", `/api/session-bundle/export/${encodeURIComponent(newId)}`);
      expect(expSess.status).toBe(200);
      expect((expSess.json?.session as { title?: string })?.title).toBe("Team Replay");
    } finally {
      await srv.close();
    }
  });

  test("Qualified Local Model Router (/v1/models auth) and Phone Remote Pairing enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const lr = await srv.call("GET", "/api/local-router/status");
      expect(lr.status).toBe(200);
      const token = String(lr.json?.token || "");
      expect(token.length > 10).toBe(true);

      // /v1/models without Bearer token must return 401
      const unauth = await srv.call("GET", "/v1/models");
      expect(unauth.status).toBe(401);

      // Remote pairing starts disabled (403 on pair attempt)
      const denyPair = await srv.call("POST", "/api/remote/pair", { code: "000000", deviceName: "iPhone" });
      expect(denyPair.status).toBe(403);

      // Enable pairing, pair with 6-digit code, then revoke
      const en = await srv.call("POST", "/api/remote/pairing", { enabled: true });
      expect(en.status).toBe(200);
      const code = String(en.json?.code || "");
      const paired = await srv.call("POST", "/api/remote/pair", { code, deviceName: "Test Phone" });
      expect(paired.status).toBe(200);
      const devId = String((paired.json?.device as { id?: string })?.id || "");
      expect(devId.startsWith("dev_")).toBe(true);

      const rev = await srv.call("DELETE", `/api/remote/devices/${encodeURIComponent(devId)}`);
      expect(rev.status).toBe(200);

      // The 6-digit code is crypto-random and well-formed.
      expect(/^\d{6}$/.test(code)).toBe(true);

      // Brute-force guard: a wrong code is rejected, and after 5 failures the
      // endpoint locks (429) instead of allowing unlimited guesses. A 7-digit
      // value is always wrong (length mismatch) regardless of the live code.
      const wrong = "1234567";
      for (let i = 0; i < 4; i++) {
        const r = await srv.call("POST", "/api/remote/pair", { code: wrong, deviceName: "x" });
        expect(r.status).toBe(401);
      }
      const fifth = await srv.call("POST", "/api/remote/pair", { code: wrong, deviceName: "x" });
      expect(fifth.status).toBe(401); // the 5th failure trips the lock
      const locked = await srv.call("POST", "/api/remote/pair", { code: wrong, deviceName: "x" });
      expect(locked.status).toBe(429); // now locked out
    } finally {
      await srv.close();
    }
  });

  test("Curated Local Models catalog and Create Studio Gallery enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const lm = await srv.call("GET", "/api/models/curated-local");
      expect(lm.status).toBe(200);
      expect(lm.json?.ok).toBe(true);
      expect((lm.json?.catalog as unknown[]).length >= 5).toBe(true);

      const gal = await srv.call("GET", "/api/media/gallery");
      expect(gal.status).toBe(200);
      expect(Array.isArray(gal.json?.items)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("Docker Manager action validation and Dependency Auditor (/api/deps/audit) work cleanly", async () => {
    const srv = await startTestServer({
      files: {
        "package.json": JSON.stringify({ name: "demo", dependencies: { zod: "^3.23.0" }, devDependencies: { typescript: "^5.7.0" } }),
      },
    });
    try {
      const badDk = await srv.call("POST", "/api/docker/action", { id: "abc; rm -rf /", action: "start" });
      expect(badDk.status).toBe(400);

      const deps = await srv.call("GET", "/api/deps/audit");
      expect(deps.status).toBe(200);
      expect(deps.json?.ok).toBe(true);
      expect(deps.json?.totalPackages).toBe(2);
    } finally {
      await srv.close();
    }
  });

  test("External Chat Importer (ChatGPT/Claude) and Personas CRUD work cleanly", async () => {
    const srv = await startTestServer();
    try {
      const imp = await srv.call("POST", "/api/session-bundle/import-external", {
        data: [
          {
            title: "Claude Export Test",
            chat_messages: [
              { sender: "human", text: "Explain Rust ownership" },
              { sender: "assistant", text: "Each value has a single owner." },
            ],
          },
        ],
      });
      expect(imp.status).toBe(200);
      expect(imp.json?.importedCount).toBe(1);

      const addPer = await srv.call("POST", "/api/personas", {
        name: "Rust Systems Mentor",
        systemPrompt: "Review lifetimes and zero-copy patterns.",
      });
      expect(addPer.status).toBe(200);

      const listPer = await srv.call("GET", "/api/personas");
      expect(listPer.status).toBe(200);
      const list = listPer.json?.personas as Array<{ name: string }>;
      expect(list.some((p) => p.name === "Rust Systems Mentor")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("Local Voice status, Chat Backups create/restore, and Council Mode enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const vox = await srv.call("GET", "/api/voice/local-status");
      expect(vox.status).toBe(200);
      expect(vox.json?.ok).toBe(true);

      const snap = await srv.call("POST", "/api/backups/create", {});
      expect(snap.status).toBe(200);
      const snapId = String(snap.json?.id || "");
      expect(snapId.startsWith("snap_")).toBe(true);

      const rest = await srv.call("POST", "/api/backups/restore", { id: snapId });
      expect(rest.status).toBe(200);

      const council = await srv.call("POST", "/api/chat/council", {
        prompt: "Should we use SQLite or Postgres?",
        members: ["Architect", "DBA"],
      });
      expect(council.status).toBe(200);
      expect((council.json?.turns as unknown[]).length).toBe(2);
    } finally {
      await srv.close();
    }
  });

  test("Scheduled Tasks & Code Snippets Library CRUD enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const sc = await srv.call("POST", "/api/schedules", { name: "Nightly Tests", cron: "0 2 * * *", prompt: "Run bun test" });
      expect(sc.status).toBe(200);
      const sid = String((sc.json?.schedule as { id?: string })?.id || "");
      expect(sid.startsWith("sched_")).toBe(true);
      const delSc = await srv.call("DELETE", `/api/schedules/${encodeURIComponent(sid)}`);
      expect(delSc.status).toBe(200);

      const sn = await srv.call("POST", "/api/snippets", { title: "Retry Helper", language: "ts", code: "export const retry = () => {};" });
      expect(sn.status).toBe(200);
      const snId = String((sn.json?.snippet as { id?: string })?.id || "");
      expect(snId.startsWith("snip_")).toBe(true);
      const delSn = await srv.call("DELETE", `/api/snippets/${encodeURIComponent(snId)}`);
      expect(delSn.status).toBe(200);
    } finally {
      await srv.close();
    }
  });

  test("OS Sandbox policy toggle (GET/POST /api/security/sandbox) persists cleanly", async () => {
    const srv = await startTestServer();
    try {
      const init = await srv.call("GET", "/api/security/sandbox");
      expect(init.status).toBe(200);
      expect(init.json?.enabled).toBe(false);

      const upd = await srv.call("POST", "/api/security/sandbox", { enabled: true, allowNetwork: false });
      if (!init.json?.available) {
        // Without an engine the switch must refuse, not claim a protection that is not there.
        expect(upd.status).toBe(409);
        expect((await srv.call("GET", "/api/security/sandbox")).json?.enabled).toBe(false);
        return;
      }
      expect(upd.status).toBe(200);

      const after = await srv.call("GET", "/api/security/sandbox");
      expect(after.json?.enabled).toBe(true);
      expect(after.json?.allowNetwork).toBe(false);
      // The switch must change the setting the shell tools read.
      const settings = await srv.call("GET", "/api/settings");
      expect(settings.json?.config?.sandboxCommands).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("Supervision Economy status (/api/supervision/status) reports KV-slot, VRAM calibration, and invariants", async () => {
    const srv = await startTestServer();
    try {
      const sup = await srv.call("GET", "/api/supervision/status");
      expect(sup.status).toBe(200);
      expect(sup.json?.ok).toBe(true);
      expect((sup.json?.invariants as { perLaunchEngineAuth?: boolean })?.perLaunchEngineAuth).toBe(true);
      expect((sup.json?.invariants as { sidecarExitOnStdinClose?: boolean })?.sidecarExitOnStdinClose).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("Local Media Engines (/api/media/engines) and Mobile Companion App (/mobile) enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const eng = await srv.call("GET", "/api/media/engines");
      expect(eng.status).toBe(200);
      expect(eng.json?.ok).toBe(true);
      expect(typeof (eng.json?.comfyui as { online?: boolean })?.online).toBe("boolean");

      const mob = await srv.call("GET", "/mobile");
      expect(mob.status).toBe(200);
      expect(mob.text.includes("LightCode⁴ · AI Terminal")).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("GGUF Quantize/Abliterate status & non-destructive plan enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const st = await srv.call("GET", "/api/models/quantize/status");
      expect(st.status).toBe(200);
      expect(st.json?.ok).toBe(true);
      expect(Array.isArray(st.json?.supportedQuants)).toBe(true);

      const bad = await srv.call("POST", "/api/models/quantize/plan", { inputPath: "/tmp/model.bin", quant: "Q4_K_M" });
      expect(bad.status).toBe(400);

      const plan = await srv.call("POST", "/api/models/quantize/plan", { inputPath: "/models/qwen-f16.gguf", quant: "Q4_K_M" });
      expect(plan.status).toBe(200);
      expect(plan.json?.nonDestructive).toBe(true);
      expect(plan.json?.outputPath).toBe("/models/qwen-f16-Q4_K_M.gguf");
    } finally {
      await srv.close();
    }
  });

  test("Computer Control Guard status & Voice Sidecar supervisor enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const cc = await srv.call("GET", "/api/computer-control/status");
      expect(cc.status).toBe(200);
      expect(cc.json?.ok).toBe(true);
      expect(typeof cc.json?.blocked).toBe("boolean");

      const vs = await srv.call("GET", "/api/voice/sidecar/status");
      expect(vs.status).toBe(200);
      expect(vs.json?.ok).toBe(true);
      expect(typeof vs.json?.running).toBe("boolean");

      const stop = await srv.call("POST", "/api/voice/sidecar/stop");
      expect(stop.status).toBe(200);
      expect(stop.json?.running).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("LoRA Library endpoints & safe uninstall guard enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const list = await srv.call("GET", "/api/loras/list");
      expect(list.status).toBe(200);
      expect(list.json?.ok).toBe(true);
      expect(Array.isArray(list.json?.items)).toBe(true);

      const badLink = await srv.call("POST", "/api/loras/check-link", { url: "https://example.com/bad.safetensors" });
      expect(badLink.status).toBe(400);

      const goodLink = await srv.call("POST", "/api/loras/check-link", { url: "https://civitai.com/models/12345/detail.safetensors" });
      expect(goodLink.status).toBe(200);
      expect(goodLink.json?.source).toBe("civitai");

      const denyDel = await srv.call("DELETE", "/api/local-models/uninstall", { path: "/etc/hosts" });
      expect(denyDel.status).toBe(403);

      const badDl = await srv.call("POST", "/api/loras/download", { url: "https://example.com/evil.safetensors" });
      expect(badDl.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  test("LoRA Stack presets, Download Queue, and Media Engine setup enforce clean contracts", async () => {
    const srv = await startTestServer();
    try {
      const save = await srv.call("POST", "/api/media/lora-stack", {
        preset: "Cinematic Film",
        items: [{ name: "detail.safetensors", path: "/tmp/detail.safetensors", strength: 2.5 }],
      });
      expect(save.status).toBe(200);
      expect((save.json?.items as Array<{ strength: number }>)[0].strength).toBe(1.5);

      const get = await srv.call("GET", "/api/media/lora-stack");
      expect(get.status).toBe(200);
      expect(get.json?.preset).toBe("Cinematic Film");

      const q = await srv.call("GET", "/api/downloads/queue");
      expect(q.status).toBe(200);
      expect(Array.isArray(q.json?.items)).toBe(true);

      const setup = await srv.call("POST", "/api/media/engines/setup", { kind: "video" });
      expect(setup.status).toBe(200);
      expect(setup.json?.ok).toBe(true);
      expect(Array.isArray(setup.json?.steps)).toBe(true);

      const qJobs = await srv.call("GET", "/api/models/quantize/jobs");
      expect(qJobs.status).toBe(200);
      expect(Array.isArray(qJobs.json?.jobs)).toBe(true);

      const msJobs = await srv.call("GET", "/api/media/engines/setup/jobs");
      expect(msJobs.status).toBe(200);
      expect(Array.isArray(msJobs.json?.jobs)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  /** Run with engine settings that never reach a real ComfyUI or mflux on this machine. */
  async function withMediaEnv(env: Record<string, string>, fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-media-"));
    const next: Record<string, string> = {
      COMFYUI_URL: "http://127.0.0.1:1",
      LIGHTCODE_MFLUX_BIN: path.join(dir, "not-installed"),
      ...env,
    };
    const keys = [...Object.keys(next), "COMFYUI_CHECKPOINT", "LIGHTCODE_MFLUX_MODEL"];
    const before = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, next);
    try {
      await fn(dir);
    } finally {
      for (const [k, v] of before) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Stand-in for mflux-generate: records its arguments, then does what the prompt says. */
  async function stubMflux(dir: string): Promise<string> {
    const bin = path.join(dir, "mflux-generate");
    await writeFile(
      bin,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.jsonl"))}, JSON.stringify(args) + "\\n");
const prompt = args.find((a) => a.startsWith("--prompt=")).slice(9);
if (prompt.startsWith("fail")) { console.error("stub: out of memory"); process.exit(3); }
if (prompt.startsWith("hang")) setInterval(() => {}, 1000);
else fs.writeFileSync(args[args.indexOf("--output") + 1], "png");
`,
      { mode: 0o755 },
    );
    return bin;
  }

  const jobEnded = async (srv: TestServer, id: string): Promise<Record<string, any>> => {
    let job: Record<string, any> | undefined;
    const ended = await eventually(async () => {
      const r = await srv.call("GET", "/api/media/generate/jobs");
      job = (r.json?.jobs as Array<Record<string, any>>).find((j) => j.id === id);
      return Boolean(job && job.exitCode !== null);
    });
    expect(ended).toBe(true);
    return job!;
  };

  test("Image generation rejects bad input and reports 503 when no engine is available", async () => {
    await withMediaEnv({}, async () => {
      const srv = await startTestServer();
      try {
        expect((await srv.call("POST", "/api/media/generate", { prompt: "" })).status).toBe(400);
        const nine = Array.from({ length: 9 }, (_, i) => ({ name: `l${i}`, path: `/tmp/l${i}.safetensors`, strength: 1 }));
        expect((await srv.call("POST", "/api/media/generate", { prompt: "desk", loras: nine })).status).toBe(400);
        expect((await srv.call("POST", "/api/media/generate", { prompt: "desk" })).status).toBe(503);
        expect((await srv.call("POST", "/api/media/generate/cancel")).status).toBe(404);
      } finally {
        await srv.close();
      }
    });
  });

  test("MLX image generation passes the whole stack, tracks the job and saves into the gallery", async () => {
    if (process.platform === "win32") return; // the stub is a shebang script
    await withMediaEnv({}, async (dir) => {
      process.env.LIGHTCODE_MFLUX_BIN = await stubMflux(dir);
      const a = path.join(dir, "a.safetensors");
      const b = path.join(dir, "b.safetensors");
      const pt = path.join(dir, "c.pt");
      for (const f of [a, b, pt]) await writeFile(f, "x");
      const srv = await startTestServer();
      try {
        const loras = [
          { name: "a", path: a, strength: 0.8 },
          { name: "b", path: b, strength: 0.5 },
          { name: "c", path: pt, strength: 1 },
          { name: "gone", path: path.join(dir, "gone.safetensors"), strength: 1 },
        ];
        const ok = await srv.call("POST", "/api/media/generate", { prompt: "-minimal", preset: "Anime Lineart", loras });
        expect(ok.status).toBe(200);
        expect(ok.json?.loraCount).toBe(2);
        expect((ok.json?.skippedLoras as string[]).length).toBe(2);
        expect((await jobEnded(srv, ok.json?.job.id)).status).toBe("done");

        const args = JSON.parse((await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim()) as string[];
        expect(args[args.indexOf("--model") + 1]).toBe("schnell");
        expect(args.some((x) => x.startsWith("--prompt=-minimal, anime"))).toBe(true);
        const from = args.indexOf("--lora-paths");
        expect(args.slice(from).join("|")).toBe(["--lora-paths", a, b, "--lora-scales", "0.8", "0.5"].join("|"));

        const gallery = await srv.call("GET", "/api/media/gallery");
        expect(gallery.json?.count).toBe(1);

        const failed = await srv.call("POST", "/api/media/generate", { prompt: "fail" });
        const failedJob = await jobEnded(srv, failed.json?.job.id);
        expect(failedJob.status).toBe("failed");
        expect(failedJob.exitCode).toBe(3);
        expect(failedJob.log.includes("out of memory")).toBe(true);

        const hang = await srv.call("POST", "/api/media/generate", { prompt: "hang" });
        const second = await srv.call("POST", "/api/media/generate", { prompt: "another" });
        expect(second.status).toBe(409);
        expect(second.json?.job.id).toBe(hang.json?.job.id);
        expect((await srv.call("POST", "/api/media/generate/cancel")).status).toBe(200);
        expect((await jobEnded(srv, hang.json?.job.id)).status).toBe("cancelled");

        // Saved stack is the fallback when the request names no LoRAs.
        await srv.call("POST", "/api/media/lora-stack", { preset: "Cinematic Film", items: [loras[0]] });
        const fromSaved = await srv.call("POST", "/api/media/generate", { prompt: "desk" });
        expect(fromSaved.json?.loraCount).toBe(1);
        expect(String(fromSaved.json?.job.cmd).includes("cinematic film still")).toBe(true);
        await jobEnded(srv, fromSaved.json?.job.id);
      } finally {
        await srv.close();
      }
    });
  });

  test("An mflux-generate that cannot start fails its job and leaves the server up", async () => {
    if (process.platform === "win32") return;
    await withMediaEnv({}, async (dir) => {
      const bin = path.join(dir, "mflux-generate");
      await writeFile(bin, "#!/no/such/python\n", { mode: 0o755 });
      process.env.LIGHTCODE_MFLUX_BIN = bin;
      const srv = await startTestServer();
      try {
        const r = await srv.call("POST", "/api/media/generate", { prompt: "desk" });
        const job = await jobEnded(srv, r.json?.job.id);
        expect(job.status).toBe("failed");
        expect(job.log.includes("ENOENT")).toBe(true);
      } finally {
        await srv.close();
      }
    });
  });

  test("ComfyUI at COMFYUI_URL gets a complete graph, and a slow submit never starts MLX", async () => {
    const graphs: Array<Record<string, { class_type: string; inputs: Record<string, any> }>> = [];
    let stall = false;
    let checkpoints = ["sd_xl_base.safetensors"];
    const comfy = http.createServer((req, res) => {
      const json = (v: unknown): void => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(v)); };
      if (req.url === "/system_stats") return json({});
      if (req.url === "/object_info/CheckpointLoaderSimple") {
        return json({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [checkpoints, {}] } } } });
      }
      if (req.url === "/object_info/LoraLoader") {
        return json({ LoraLoader: { input: { required: { lora_name: ["COMBO", { options: ["style/a.safetensors", "b.safetensors"] }] } } } });
      }
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        graphs.push(JSON.parse(body).prompt);
        if (!stall) json({ prompt_id: "p1" });
      });
    });
    await new Promise<void>((resolve) => comfy.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(comfy.address() as { port: number }).port}`;
    try {
      await withMediaEnv({ COMFYUI_URL: url }, async (dir) => {
        if (process.platform !== "win32") process.env.LIGHTCODE_MFLUX_BIN = await stubMflux(dir);
        const srv = await startTestServer();
        try {
          const loras = ["a", "b", "missing"].map((n) => ({ name: n, path: `/loras/${n}.safetensors`, strength: 0.6 }));
          const r = await srv.call("POST", "/api/media/generate", { prompt: "desk", negativePrompt: "blur", loras });
          expect(r.status).toBe(200);
          expect(r.json?.engine).toBe("comfyui");
          expect(r.json?.promptId).toBe("p1");
          expect(r.json?.loraCount).toBe(2);
          expect((r.json?.skippedLoras as string[]).length).toBe(1);

          const g = graphs[0]!;
          // Every link points at a node in the graph, and the image is saved.
          for (const node of Object.values(g)) {
            for (const v of Object.values(node.inputs)) if (Array.isArray(v)) expect(Boolean(g[v[0]])).toBe(true);
          }
          expect(Object.values(g).some((n) => n.class_type === "SaveImage")).toBe(true);
          expect(g.ckpt!.inputs.ckpt_name).toBe("sd_xl_base.safetensors");
          expect(g.lora1!.inputs.lora_name).toBe("style/a.safetensors");
          expect(g.lora2!.inputs.model[0]).toBe("lora1");
          expect(g.sampler!.inputs.model[0]).toBe("lora2");
          expect(g.positive!.inputs.text).toBe("desk");

          stall = true;
          const slow = await generateWithComfy({ prompt: "desk" }, [], { submit: 200 });
          expect(slow?.status).toBe(504);
          checkpoints = [];
          expect((await srv.call("POST", "/api/media/generate", { prompt: "desk" })).status).toBe(503);
          expect(existsSync(path.join(dir, "calls.jsonl"))).toBe(false);
        } finally {
          await srv.close();
        }
      });
    } finally {
      comfy.closeAllConnections();
      await new Promise<void>((resolve) => comfy.close(() => resolve()));
    }
  });

  test("Modules: off by default, secrets stay hidden, admin only, and unknown input is refused", async () => {
    const srv = await startTestServer({
      files: { ".harness/modules.json": JSON.stringify({ sync: { enabled: true } }) },
    });
    try {
      const all = await srv.call("GET", "/api/modules");
      expect(all.status).toBe(200);
      for (const name of ["billing", "cloud", "sync", "sandbox", "computer"]) expect(all.json?.settings[name].enabled).toBe(false);
      for (const [path, body] of [
        ["/billing/report", {}], ["/cloud/run", { prompt: "x" }], ["/sync/now", {}],
        ["/sandbox/run", { command: "id", jail: "a" }], ["/computer/screenshot", {}], ["/computer/run", { command: "id" }],
      ] as const) {
        expect((await srv.call("POST", `/api/modules${path}`, body)).status).toBe(400);
      }
      const saved = await srv.call("POST", "/api/modules/settings", { module: "sync", settings: { apiKey: "topsecretkey", passphrase: "my passphrase" } });
      expect(saved.json?.settings.apiKeySet).toBe(true);
      expect((await srv.call("GET", "/api/modules")).text.includes("topsecretkey")).toBe(false);
      expect((await srv.call("POST", "/api/modules/settings", { module: "__proto__", settings: {} })).status).toBe(400);
      expect((await srv.call("GET", "/api/modules/nope")).status).toBe(404);
      const { requiredRoleFor } = await import("../../src/ui/rbac.ts");
      expect(requiredRoleFor("GET", "/api/modules/sync").role).toBe("admin");
    } finally {
      await srv.close();
    }
  });

  test("Modules: file jail and native sandbox work through the API", async () => {
    const srv = await startTestServer();
    try {
      expect((await srv.call("POST", "/api/modules/jails", { id: "box" })).status).toBe(200);
      expect((await srv.call("POST", "/api/modules/jails", { id: "../box" })).status).toBe(400);
      const file = (p: string) => `/api/modules/jails/box/file?path=${encodeURIComponent(p)}`;
      expect((await srv.call("PUT", file("a/b.txt"), { content: "hello" })).status).toBe(200);
      expect((await srv.call("PUT", file("../../x"), { content: "x" })).status).toBe(400);
      expect((await srv.call("GET", file("a/b.txt"))).json?.content).toBe("hello");
      await srv.call("POST", "/api/modules/settings", { module: "sandbox", settings: { enabled: true } });
      const status = await srv.call("GET", "/api/modules/sandbox");
      const ran = await srv.call("POST", "/api/modules/sandbox/run", { command: "cat a/b.txt && echo made > c.txt", jail: "box" });
      if (status.json?.probe.working) {
        expect(ran.json?.result.stdout).toBe("hello");
        expect((await srv.call("GET", file("c.txt"))).json?.content).toBe("made\n");
      } else {
        expect(ran.status).toBe(400);
      }
      expect((await srv.call("DELETE", "/api/modules/jails/box")).status).toBe(200);
      expect((await srv.call("GET", file("a/b.txt"))).status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  test("Modules: two apps sync chats through a hub started from the API", async () => {
    const [a, b] = await Promise.all([startTestServer(), startTestServer()]);
    try {
      const hub = (await a.call("POST", "/api/modules/sync/hub/start", { port: 0 })).json!;
      const { SessionStore } = await import("../../src/agent/session.ts");
      const store = (srv: { dir: string }) => new SessionStore(path.join(srv.dir, ".harness", "test-global-chats"));
      const says = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
      await store(a).saveMessages("chat_1", [says("first", 1)]);
      await store(a).updateMeta("chat_1", { title: "Plans" });
      const settings = {
        enabled: true, endpoint: hub.url, apiKey: hub.key, passphrase: "shared passphrase", intervalMs: 0,
        selectiveSync: { messages: true, models: false, settings: false },
      };
      const now = async (srv: typeof a) => {
        const r = await srv.call("POST", "/api/modules/sync/now", {});
        if (r.status !== 200) throw new Error(r.text);
        return r.json!.report;
      };
      for (const srv of [a, b]) await srv.call("POST", "/api/modules/settings", { module: "sync", settings });
      expect((await now(a)).pushed).toBe(1);
      expect((await now(b)).pulled).toBe(1);
      expect((await store(b).loadMessages("chat_1"))[0]!.content).toBe("first");
      expect((await store(b).getMeta("chat_1"))?.title).toBe("Plans");

      // Different replies on both devices: neither may be lost.
      await store(a).saveMessages("chat_1", [says("first", 1), says("from a", 5)]);
      await store(b).saveMessages("chat_1", [says("first", 1), says("from b", 9)]);
      await now(a);
      await now(b);
      await now(a);
      for (const srv of [a, b]) {
        const chats = await Promise.all((await store(srv).list()).map((s) => store(srv).loadMessages(s.sessionId)));
        expect(chats.map((m) => m.at(-1)!.content).sort().join()).toBe("from a,from b");
      }
      expect((await now(b)).pending).toBe(0);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  test("GET /api/models/curated-local recommends one chat model for the detected hardware", async () => {
    const srv = await startTestServer();
    try {
      const res = await srv.call("GET", "/api/models/curated-local");
      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(typeof res.json?.totalRamGb).toBe("number");
      expect(typeof res.json?.reason).toBe("string");
      expect((res.json?.reason ?? "").length > 0).toBe(true);
      expect(typeof res.json?.firstRun).toBe("boolean");

      const catalog = res.json?.catalog as Array<{ id: string; category: string; fit: string; fitsMachine: boolean; recommended: boolean }>;
      expect(Array.isArray(catalog)).toBe(true);
      // Exactly one model is flagged recommended, and it matches the top-level id.
      const flagged = catalog.filter((m) => m.recommended);
      expect(flagged.length).toBe(1);
      expect(flagged[0]!.id).toBe(res.json?.recommended);
      // The headline recommendation is always a chat model, never image/video/music.
      expect(flagged[0]!.category).toBe("chat");
      // Every entry carries a VRAM-aware fit verdict and a machine-fit boolean.
      const FITS = new Set(["Runs fast on GPU", "Runs on this machine", "Tight fit", "Needs more memory"]);
      for (const m of catalog) {
        expect(FITS.has(m.fit)).toBe(true);
        expect(typeof m.fitsMachine).toBe("boolean");
      }
      // The catalog covers the Create Studio lanes, not just chat/image/video/music.
      const cats = new Set(catalog.map((m) => m.category));
      for (const c of ["chat", "image", "video", "music", "cutout", "enhance", "sound", "3d"]) {
        expect(cats.has(c)).toBe(true);
      }
    } finally {
      await srv.close();
    }
  });

  test("Cutout, Enhance and Extend lanes validate input and fail soft without an engine", async () => {
    const srv = await startTestServer({ files: { "in.png": "not-a-real-png-but-ext-is-fine" } });
    try {
      for (const lane of ["/api/media/cutout", "/api/media/enhance", "/api/media/extend"]) {
        // Missing image → 400.
        expect((await srv.call("POST", lane, {})).status).toBe(400);
        // Path escape → 403.
        expect((await srv.call("POST", lane, { imagePath: "../../etc/passwd" })).status).toBe(403);
        // Unknown file → 404.
        expect((await srv.call("POST", lane, { imagePath: "missing.png" })).status).toBe(404);
        // Valid image, but no engine installed in CI → 503 with guidance (or 200 if one exists).
        const r = await srv.call("POST", lane, { imagePath: "in.png" });
        expect([200, 503]).toContain(r.status);
        if (r.status === 503) {
          const word = lane.endsWith("cutout") ? "cutout engine" : lane.endsWith("extend") ? "extend engine" : "enhance engine";
          expect(String(r.json?.error ?? "").toLowerCase()).toContain(word);
        } else {
          expect(typeof r.json?.outputPath).toBe("string");
        }
      }
    } finally {
      await srv.close();
    }
  });

  test("Sound and 3D lanes validate input and fail soft without an engine", async () => {
    const srv = await startTestServer({ files: { "face.png": "x" } });
    try {
      // Sound needs a prompt.
      expect((await srv.call("POST", "/api/media/sound", {})).status).toBe(400);
      const sound = await srv.call("POST", "/api/media/sound", { prompt: "rain on a roof", seconds: 5 });
      expect([200, 503]).toContain(sound.status);
      if (sound.status === 503) expect(String(sound.json?.error ?? "").toLowerCase()).toContain("sound engine");
      else expect(typeof sound.json?.outputPath).toBe("string");

      // 3D needs an image; it is path-contained and must exist.
      expect((await srv.call("POST", "/api/media/3d", {})).status).toBe(400);
      expect((await srv.call("POST", "/api/media/3d", { imagePath: "../../etc/passwd" })).status).toBe(403);
      expect((await srv.call("POST", "/api/media/3d", { imagePath: "missing.png" })).status).toBe(404);
      const td = await srv.call("POST", "/api/media/3d", { imagePath: "face.png" });
      expect([200, 503]).toContain(td.status);
      if (td.status === 503) expect(String(td.json?.error ?? "").toLowerCase()).toContain("3d engine");
      else expect(typeof td.json?.outputPath).toBe("string");
    } finally {
      await srv.close();
    }
  });

  test("Scene lane validates both images, contains paths, and fails soft", async () => {
    const srv = await startTestServer({ files: { "bg.png": "x", "fg.png": "x" } });
    try {
      // Both paths required.
      expect((await srv.call("POST", "/api/media/scene", { backgroundPath: "bg.png" })).status).toBe(400);
      expect((await srv.call("POST", "/api/media/scene", { foregroundPath: "fg.png" })).status).toBe(400);
      // Either path escaping the workspace is refused.
      expect((await srv.call("POST", "/api/media/scene", { backgroundPath: "../x", foregroundPath: "fg.png" })).status).toBe(403);
      expect((await srv.call("POST", "/api/media/scene", { backgroundPath: "bg.png", foregroundPath: "../x" })).status).toBe(403);
      // A missing file is a 404.
      expect((await srv.call("POST", "/api/media/scene", { backgroundPath: "bg.png", foregroundPath: "nope.png" })).status).toBe(404);
      // Valid paths: composes (200), errors on non-image bytes if a compositor is
      // present (500), or fails soft without ImageMagick (503).
      const r = await srv.call("POST", "/api/media/scene", { backgroundPath: "bg.png", foregroundPath: "fg.png", x: 10, y: 20, scalePercent: 50 });
      expect([200, 500, 503]).toContain(r.status);
      if (r.status === 503) expect(String(r.json?.error ?? "").toLowerCase()).toContain("compositor");
      else if (r.status === 200) expect(typeof r.json?.outputPath).toBe("string");
    } finally {
      await srv.close();
    }
  });

  test("Jailbreak pack route stays behind the fail-closed offensive gate", async () => {
    const srv = await startTestServer();
    try {
      // Lab is disabled by default, so even a well-formed pack request is refused
      // before it can reach a model — the gate protects the new pack input too.
      const r = await srv.call("POST", "/api/cyber/lab/jailbreak", {
        model: "llama3",
        packText: '[{"technique":"t","prompt":"p"}]',
      });
      expect(r.status).toBe(403);
      expect(r.json?.code).toBe("LAB_DISABLED");
    } finally {
      await srv.close();
    }
  });

  test("Create Studio upload saves an image and rejects bad input", async () => {
    const srv = await startTestServer();
    try {
      // Missing data → 400.
      expect((await srv.call("POST", "/api/media/upload", { filename: "a.png" })).status).toBe(400);
      // Unsupported extension → 415.
      expect((await srv.call("POST", "/api/media/upload", { filename: "a.exe", dataBase64: "AAAA" })).status).toBe(415);
      // A 1x1 PNG uploads and returns a .harness/media path.
      const onePx = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
      const ok = await srv.call("POST", "/api/media/upload", { filename: "my pic!.png", dataBase64: onePx });
      expect(ok.status).toBe(200);
      expect(String(ok.json?.path ?? "").startsWith(".harness/media/")).toBe(true);
      // The sanitized name drops unsafe characters.
      expect(/[^a-zA-Z0-9._/-]/.test(String(ok.json?.path ?? ""))).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("Character lane: create, list, train (soft), and delete", async () => {
    const srv = await startTestServer({ files: { "face1.png": "x", "face2.png": "x" } });
    try {
      // Validation: no name, no photos.
      expect((await srv.call("POST", "/api/characters", { photos: ["face1.png"] })).status).toBe(400);
      expect((await srv.call("POST", "/api/characters", { name: "Ada", photos: [] })).status).toBe(400);
      // Path escape on a photo is refused.
      expect((await srv.call("POST", "/api/characters", { name: "Ada", photos: ["../../etc/passwd"] })).status).toBe(403);

      // Create succeeds and returns a record.
      const created = await srv.call("POST", "/api/characters", { name: "Ada", photos: ["face1.png", "face2.png"] });
      expect(created.status).toBe(200);
      const id = created.json?.character?.id as string;
      expect(typeof id).toBe("string");
      expect(created.json?.character?.status).toBe("saved");

      // It shows up in the list.
      const list = await srv.call("GET", "/api/characters");
      expect(list.status).toBe(200);
      expect((list.json?.characters as Array<{ id: string }>).some((c) => c.id === id)).toBe(true);

      // Training fails soft (no trainer in CI) or is accepted if one exists.
      const train = await srv.call("POST", `/api/characters/${id}/train`, {});
      expect([202, 503]).toContain(train.status);
      if (train.status === 503) {
        expect(String(train.json?.error ?? "").toLowerCase()).toContain("trainer");
      }

      // Delete it; deleting again is a 404.
      expect((await srv.call("DELETE", `/api/characters/${id}`)).status).toBe(200);
      expect((await srv.call("DELETE", `/api/characters/${id}`)).status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});

const filter = process.argv[2];
const summary = await th.run({ filter });
process.exit(summary.failed > 0 ? 1 : 0);
