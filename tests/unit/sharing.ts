import path from "node:path";
import { writeFile } from "node:fs/promises";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { withTempWorkspace } from "../../src/index.ts";
import { ArtifactStore } from "../../src/agent/artifacts.ts";
import {
  ShareStore,
  artifactCitation,
  digestOf,
  parseArtifactCitation,
  renderSharePage,
} from "../../src/agent/artifact-sharing.ts";

/** Portable delivery links: frozen snapshots, digests, expiry and revocation. */
export function register(th: TestHarness): void {
  const { describe, test } = th;

  describe("Portable delivery links — snapshots, digests, expiry, revocation", () => {
    test("a share freezes the artifact version at creation time", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new ArtifactStore(dir);
        await store.load();
        const art = await store.create({ title: "Report", kind: "markdown", content: "v1 body" });
        await store.update(art.id, { content: "v2 body", note: "edit after sharing" });

        const shares = new ShareStore(dir);
        // Pin an older version explicitly.
        const pinned = await shares.createArtifactShare(store, art.id, { version: 1 });
        expect(pinned.ok).toBe(true);
        if (!pinned.ok) return;
        expect(pinned.record.token).not.toBe(art.id);
        expect(pinned.record.token.length >= 32).toBe(true);
        const v1 = await shares.resolve(pinned.record.token);
        expect(v1.ok).toBe(true);
        if (v1.ok) {
          expect(v1.content.toString("utf8")).toBe("v1 body");
          expect(v1.record.digest).toBe(digestOf("v1 body"));
        }

        // Default share captures the *current* version and stays frozen through later edits.
        const created = await shares.createArtifactShare(store, art.id, {});
        if (!created.ok) throw new Error(created.error);
        expect(created.record.version).toBe(2);
        await store.update(art.id, { content: "v3 body", note: "later still" });
        const resolved = await shares.resolve(created.record.token);
        expect(resolved.ok).toBe(true);
        if (!resolved.ok) return;
        expect(resolved.content.toString("utf8")).toBe("v2 body");
      });
    });

    test("revocation and expiry are enforced on resolve", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new ArtifactStore(dir);
        await store.load();
        const art = await store.create({ title: "Doc", kind: "markdown", content: "hello" });
        const shares = new ShareStore(dir);

        const a = await shares.createArtifactShare(store, art.id, {});
        if (!a.ok) throw new Error(a.error);
        expect(await shares.revoke(a.record.token)).toBe(true);
        const afterRevoke = await shares.resolve(a.record.token);
        expect(afterRevoke.ok).toBe(false);
        if (!afterRevoke.ok) expect(afterRevoke.status).toBe(410);

        const b = await shares.createArtifactShare(store, art.id, { expiresInMs: 5 });
        if (!b.ok) throw new Error(b.error);
        await new Promise((r) => setTimeout(r, 25));
        const expired = await shares.resolve(b.record.token);
        expect(expired.ok).toBe(false);
        if (!expired.ok) expect(expired.reason).toContain("expired");
      });
    });

    test("maxViews stops a link after the configured number of opens", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new ArtifactStore(dir);
        await store.load();
        const art = await store.create({ title: "Once", kind: "markdown", content: "x" });
        const shares = new ShareStore(dir);
        const created = await shares.createArtifactShare(store, art.id, { maxViews: 2 });
        if (!created.ok) throw new Error(created.error);
        expect((await shares.resolve(created.record.token)).ok).toBe(true);
        expect((await shares.resolve(created.record.token)).ok).toBe(true);
        const third = await shares.resolve(created.record.token);
        expect(third.ok).toBe(false);
        if (!third.ok) expect(third.reason).toContain("view limit");
      });
    });

    test("file shares copy the bytes, so later edits cannot rewrite history", async () => {
      await withTempWorkspace({ "out/report.txt": "original bytes\n" }, async (dir) => {
        const shares = new ShareStore(dir);
        const created = await shares.createFileShare(dir, "out/report.txt", {});
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        expect(created.record.digest).toBe(digestOf("original bytes\n"));

        await writeFile(path.join(dir, "out", "report.txt"), "rewritten later\n", "utf8");

        const resolved = await shares.resolve(created.record.token);
        expect(resolved.ok).toBe(true);
        if (!resolved.ok) return;
        expect(resolved.content.toString("utf8")).toBe("original bytes\n");
      });
    });

    test("file shares refuse paths outside the workspace", async () => {
      await withTempWorkspace({}, async (dir) => {
        const shares = new ShareStore(dir);
        const escaped = await shares.createFileShare(dir, "../../etc/passwd", {});
        expect(escaped.ok).toBe(false);
        if (!escaped.ok) expect(escaped.error).toContain("inside the workspace");
      });
    });

    test("artifact citations round-trip and reject loose input", () => {
      expect(artifactCitation("art_abc123", 4)).toBe("artifact://art_abc123@v4");
      expect(parseArtifactCitation("artifact://art_abc123@v4")).toEqual({ id: "art_abc123", version: 4 });
      expect(parseArtifactCitation("artifact://art_abc123")).toEqual({ id: "art_abc123" });
      expect(parseArtifactCitation("artifact://art_abc@vnotanumber")).toBe(undefined);
      expect(parseArtifactCitation("not a citation")).toBe(undefined);
    });
  });
}
