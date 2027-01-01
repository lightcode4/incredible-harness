import path from "node:path";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { withTempWorkspace } from "../../src/index.ts";
import { TeamStore, getTeamCrypto } from "../../src/agent/index.ts";
import type { TeamRole } from "../../src/agent/team.ts";
import { checkRouteAccess, requiredRoleFor } from "../../src/ui/rbac.ts";
import { evaluateRequestGuard } from "../../src/ui/request-guard.ts";
import { etagFor, normalizeEtag, tryThreeWayMerge } from "../../src/ui/conflicts.ts";
import { managedCloudflaredPath, resolveCloudflaredAsset } from "../../src/agent/cloudflared-runtime.ts";

/** Sealed team state, route-level RBAC and concurrent edit conflicts. */
export function register(th: TestHarness): void {
  const { describe, test } = th;

  describe("Team hardening — sealed team state, RBAC, edit conflicts", () => {
    test("sealing round-trips and a tampered envelope fails authentication", async () => {
      await withTempWorkspace({}, async (dir) => {
        const crypto = getTeamCrypto(dir);
        const env = await crypto.seal("board update: ship friday");
        expect(env.v).toBe(1);
        expect(await crypto.open(env)).toBe("board update: ship friday");

        const tampered = { ...env, ct: Buffer.from("forged").toString("base64") };
        let threw = false;
        try {
          await crypto.open(tampered);
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);

        const keyFile = path.join(dir, ".harness", "team.key");
        // POSIX file modes aren't expressible on Windows (stat reports 0o666),
        // so only assert the 0o600 restriction where the OS honours it.
        if (process.platform !== "win32") {
          const mode = (await stat(keyFile)).mode & 0o777;
          expect(mode).toBe(0o600);
        }
        expect((await readFile(keyFile, "utf8")).trim().length).toBeGreaterThan(40);
      });
    });

    test("team messages are ciphertext on disk and plaintext through the store", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new TeamStore(dir);
        const posted = await store.postMessage({ text: "secret roadmap detail" });
        expect(posted.text).toBe("secret roadmap detail");

        const raw = await readFile(path.join(dir, ".harness", "team.json"), "utf8");
        expect(raw).not.toContain("secret roadmap detail");
        expect(raw).toContain('"sealed"');

        const loaded = await store.load();
        expect(loaded.messages[loaded.messages.length - 1]!.text).toBe("secret roadmap detail");
        expect(await store.sealedCount()).toBe(1);
        const info = await store.encryptionInfo();
        expect(info.enabled).toBe(true);
        expect(typeof info.keyId).toBe("string");
      });
    });

    test("legacy plaintext messages still load, and a missing key degrades visibly", async () => {
      await withTempWorkspace({}, async (dir) => {
        await mkdir(path.join(dir, ".harness"), { recursive: true });
        const legacy = {
          members: [{ id: "mem_owner", name: "Owner", handle: "owner", role: "owner", color: "#000", joinedAt: 1 }],
          teams: [],
          invites: [],
          tasks: [],
          messages: [
            { id: "msg_a", projectId: "general", memberId: "mem_owner", authorName: "Owner", authorColor: "#000", text: "plain text", kind: "chat", createdAt: 1 },
            {
              id: "msg_b",
              projectId: "general",
              memberId: "mem_owner",
              authorName: "Owner",
              authorColor: "#000",
              text: "",
              kind: "chat",
              createdAt: 2,
              sealed: { v: 1, alg: "aes-256-gcm", iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA==", ct: "AAAA", kid: "deadbeefdeadbeef" },
            },
          ],
        };
        await writeFile(path.join(dir, ".harness", "team.json"), JSON.stringify(legacy), "utf8");
        const loaded = await new TeamStore(dir).load();
        expect(loaded.messages[0]!.text).toBe("plain text");
        expect(loaded.messages[1]!.text).toContain("key unavailable");
      });
    });

    test("legacy plaintext history can be sealed in place, idempotently", async () => {
      await withTempWorkspace({}, async (dir) => {
        await mkdir(path.join(dir, ".harness"), { recursive: true });
        const legacy = {
          members: [{ id: "mem_owner", name: "Owner", handle: "owner", role: "owner", color: "#000", joinedAt: 1 }],
          teams: [],
          invites: [],
          tasks: [],
          messages: [
            { id: "msg_1", projectId: "general", memberId: "mem_owner", authorName: "Owner", authorColor: "#000", text: "old secret one", kind: "chat", createdAt: 1 },
            { id: "msg_2", projectId: "general", memberId: "mem_owner", authorName: "Owner", authorColor: "#000", text: "old secret two", kind: "chat", createdAt: 2 },
          ],
        };
        const file = path.join(dir, ".harness", "team.json");
        await writeFile(file, JSON.stringify(legacy), "utf8");

        const store = new TeamStore(dir);
        const first = await store.migrateToEncrypted();
        expect(first.migrated).toBe(2);
        expect(first.alreadySealed).toBe(0);

        const raw = await readFile(file, "utf8");
        expect(raw).not.toContain("old secret one");
        expect(raw).not.toContain("old secret two");
        // History is preserved: ids and authorship survive the rewrite.
        expect(raw).toContain("msg_1");
        expect(raw).toContain("mem_owner");

        const loaded = await store.load();
        expect(loaded.messages.map((m) => m.text)).toEqual(["old secret one", "old secret two"]);

        const second = await store.migrateToEncrypted();
        expect(second.migrated).toBe(0);
        expect(second.alreadySealed).toBe(2);
      });
    });

    test("saving after a load never writes a sealed message's plaintext back", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new TeamStore(dir);
        await store.postMessage({ text: "never on disk" });
        // addMember loads the whole state (decrypting) and saves it again.
        await store.addMember({ name: "Second Person", role: "member" });
        const raw = await readFile(path.join(dir, ".harness", "team.json"), "utf8");
        expect(raw).not.toContain("never on disk");
        const loaded = await store.load();
        expect(loaded.messages[0]!.text).toBe("never on disk");
      });
    });

    test("role rules: reads are viewer-level, writes and credentials are higher", () => {
      expect(requiredRoleFor("GET", "/api/status").role).toBe("viewer");
      expect(requiredRoleFor("POST", "/api/file").role).toBe("member");
      expect(requiredRoleFor("POST", "/api/providers").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/team/members").role).toBe("admin");
      expect(requiredRoleFor("GET", "/api/team").role).toBe("viewer");
      expect(requiredRoleFor("POST", "/api/cyber/run").role).toBe("admin");
      // Offensive endpoints under /api/security and the whole security runtime need admin,
      // like /api/cyber; defensive reads under /api/security stay open.
      expect(requiredRoleFor("POST", "/api/security/tools/run").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/security/tools/install").role).toBe("admin");
      expect(requiredRoleFor("DELETE", "/api/security/tools/register/x").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/security/offensive-mode").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/security/attack-vectors").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/security/llm-suite").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/security-runtime/run").role).toBe("admin");
      expect(requiredRoleFor("POST", "/api/security-runtime/provision/image").role).toBe("admin");
      expect(requiredRoleFor("GET", "/api/security/tools").role).toBe("viewer");
      expect(requiredRoleFor("GET", "/api/security/audit").role).toBe("viewer");
      expect(requiredRoleFor("GET", "/api/security/offensive-mode").role).toBe("viewer");

      // Remote-access control is admin: enabling exposes the device to phones,
      // and the GETs reveal secrets (pairing code, local API token).
      expect(requiredRoleFor("POST", "/api/remote/pairing").role).toBe("admin");
      expect(requiredRoleFor("GET", "/api/remote/pairing").role).toBe("admin");
      expect(requiredRoleFor("GET", "/api/local-router/status").role).toBe("admin");
      // ...but the phone's code-authenticated pairing endpoint must NOT be
      // swept up by the /api/remote/pairing rule (it is a different path).
      expect(requiredRoleFor("POST", "/api/remote/pair").role).toBe("member");
    });

    test("access checks allow the local owner but stop a viewer and an unknown member", () => {
      const memberRoles = new Map<string, TeamRole>([
        ["mem_owner", "owner"],
        ["mem_viewer", "viewer"],
        ["mem_member", "member"],
      ]);
      const base = { method: "POST", pathname: "/api/file", headers: {} as Record<string, string>, memberRoles, requireIdentity: false, fromLoopback: true };

      // No identity + loopback + rbac off => owner.
      expect(checkRouteAccess(base).ok).toBe(true);

      const asViewer = checkRouteAccess({ ...base, headers: { "x-lightcode-member": "mem_viewer" } });
      expect(asViewer.ok).toBe(false);
      if (!asViewer.ok) {
        expect(asViewer.status).toBe(403);
        expect(asViewer.body.code).toBe("RBAC_FORBIDDEN");
      }

      // A viewer can still read.
      expect(
        checkRouteAccess({ ...base, method: "GET", pathname: "/api/status", headers: { "x-lightcode-member": "mem_viewer" } }).ok,
      ).toBe(true);

      // A member cannot mint invites.
      const invite = checkRouteAccess({ ...base, pathname: "/api/team/invites", headers: { "x-lightcode-member": "mem_member" } });
      expect(invite.ok).toBe(false);

      const unknown = checkRouteAccess({ ...base, headers: { "x-lightcode-member": "mem_ghost" } });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.body.code).toBe("UNKNOWN_MEMBER");

      const anonymousRequired = checkRouteAccess({ ...base, requireIdentity: true });
      expect(anonymousRequired.ok).toBe(false);
      if (!anonymousRequired.ok) expect(anonymousRequired.status).toBe(401);

      // Viewers can send presence heartbeats, and invited guests can preview/join without a pre-existing member id.
      expect(
        checkRouteAccess({ ...base, method: "POST", pathname: "/api/team/presence", headers: { "x-lightcode-member": "mem_viewer" } }).ok,
      ).toBe(true);
      expect(
        checkRouteAccess({ ...base, method: "POST", pathname: "/api/team/join", requireIdentity: true, fromLoopback: false }).ok,
      ).toBe(true);
      expect(
        checkRouteAccess({ ...base, method: "GET", pathname: "/api/team/invite-info", requireIdentity: true, fromLoopback: false }).ok,
      ).toBe(true);
    });

    test("LAN Live Share allows same-origin teammates while still blocking foreign origins", async () => {
      await withTempWorkspace({}, async (dir) => {
        const lanSameOrigin = await evaluateRequestGuard({
          method: "POST",
          pathname: "/api/team/messages",
          headers: { host: "192.168.1.42:4334", origin: "http://192.168.1.42:4334" },
          boundHost: "0.0.0.0",
          port: 4334,
          workspaceDir: dir,
        });
        expect(lanSameOrigin).toBe(null);

        const lanForeignOrigin = await evaluateRequestGuard({
          method: "POST",
          pathname: "/api/team/messages",
          headers: { host: "192.168.1.42:4334", origin: "https://evil.example" },
          boundHost: "0.0.0.0",
          port: 4334,
          workspaceDir: dir,
        });
        expect(lanForeignOrigin?.status).toBe(403);
        expect(lanForeignOrigin?.body.code).toBe("BAD_ORIGIN");
      });
    });

    test("invite preview, handoff session links, and message deletion round-trip cleanly", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new TeamStore(dir);
        const grp = await store.createTeam({ name: "Core UI" });
        const inv = await store.createInvite({ role: "member", teamId: grp.id });
        const preview = await store.peekInvite(inv.token);
        expect(preview.ok).toBe(true);
        expect(preview.teamName).toBe("Core UI");
        expect(preview.invite?.role).toBe("member");

        const msg = await store.postMessage({
          text: "Handoff ready",
          kind: "handoff",
          sessionId: "sess_abc123",
          sessionTitle: "Fix checkout",
        });
        expect(msg.sessionId).toBe("sess_abc123");
        const loaded = await store.load();
        expect(loaded.messages.find((m) => m.id === msg.id)?.sessionId).toBe("sess_abc123");

        expect(await store.deleteMessage(msg.id)).toBe(true);
        expect((await store.load()).messages.length).toBe(0);
      });
    });

    test("shared team notes are sealed at rest, editable, pinnable, and shared files round-trip", async () => {
      await withTempWorkspace({}, async (dir) => {
        const store = new TeamStore(dir);
        const note = await store.addNote({ title: "Launch Spec", content: "confidential release plan" });
        expect(note.content).toBe("confidential release plan");

        const raw = await readFile(path.join(dir, ".harness", "team.json"), "utf8");
        expect(raw).not.toContain("confidential release plan");

        const updated = await store.updateNote(note.id, { content: "updated plan v2", pinned: true });
        expect(updated?.content).toBe("updated plan v2");
        expect(updated?.pinned).toBe(true);

        const loaded = await store.load();
        expect(loaded.notes[0]?.content).toBe("updated plan v2");
        expect(await store.deleteNote(note.id)).toBe(true);

        const fileRec = await store.addSharedFile({
          name: "architecture.md",
          storedPath: ".harness/team-files/architecture.md",
          mimeType: "text/markdown",
          sizeBytes: 128,
        });
        expect((await store.load()).sharedFiles[0]?.id).toBe(fileRec.id);
        expect((await store.deleteSharedFile(fileRec.id))?.id).toBe(fileRec.id);
      });
    });

    test("cloudflared auto-installer resolves official release assets for macOS, Windows, and Linux", () => {
      expect(resolveCloudflaredAsset("darwin", "arm64")?.url).toContain("cloudflared-darwin-arm64.tgz");
      expect(resolveCloudflaredAsset("darwin", "x64")?.url).toContain("cloudflared-darwin-amd64.tgz");
      expect(resolveCloudflaredAsset("win32", "x64")?.url).toContain("cloudflared-windows-amd64.exe");
      expect(resolveCloudflaredAsset("linux", "x64")?.url).toContain("cloudflared-linux-amd64");
      expect(resolveCloudflaredAsset("linux", "arm64")?.url).toContain("cloudflared-linux-arm64");
      expect(managedCloudflaredPath("win32", "C:\\Users\\demo").endsWith("cloudflared.exe")).toBe(true);
      expect(managedCloudflaredPath("darwin", "/Users/demo")).toBe("/Users/demo/.lightcode4/bin/cloudflared");
    });

    test("etags normalise and a concurrent append can be merged, a real overlap cannot", () => {
      const tag = etagFor("a\nb\n");
      expect(tag.startsWith('"sha256-')).toBe(true);
      expect(normalizeEtag(tag)).toBe(tag);
      expect(normalizeEtag(tag.slice(1, -1))).toBe(tag);
      expect(normalizeEtag(`W/${tag}`)).toBe(tag);

      const append = tryThreeWayMerge("a\n", "a\nb\n", "a\nc\n");
      expect(append !== null).toBe(true);
      expect(append!.merged).toContain("b");
      expect(append!.merged).toContain("c");

      expect(tryThreeWayMerge("a\nb\n", "a\nX\n", "a\nY\n")).toBe(null);
      // Identical edits are not a conflict.
      expect(tryThreeWayMerge("a\n", "a\nz\n", "a\nz\n")!.merged).toBe("a\nz\n");
    });
  });
}
