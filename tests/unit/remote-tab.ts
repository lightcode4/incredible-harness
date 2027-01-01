import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  DEFAULT_REMOTE_TAB_NAME,
  loadRemoteTabName,
  remoteTabResponse,
  remoteTabSettings,
  remoteTabSettingsFile,
  sanitizeTabName,
  saveRemoteTabName,
} from "../../src/agent/remote-tab.ts";
import { RemoteControlManager, renderRemoteControlHtml } from "../../src/agent/remote-control-manager.ts";

/**
 * FR-G02 · The phone tab has a name.
 *
 * T-G02: "Set a custom tab name, reload the phone page: the tab title shows the
 * custom name, and an unauthenticated request is refused."
 *
 * The second clause is the one that gets lost. A page that renders the name and
 * *then* checks the token is a public page that happens to also have a name. So
 * the guard is asserted directly: on an invalid token the response is a 401
 * whose body contains no page at all — not a title, not a script tag, not the
 * workspace path.
 *
 * The name is also text, not markup: a name of `<script>alert(1)</script>` must
 * show up as characters in the phone's tab, never execute in it.
 */

async function tempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "lc4-remote-tab-"));
}

export function register(th: TestHarness): void {
  th.test("remote tab: the default name is AI Terminal and it is what the page shows", async () => {
    const home = await tempHome();
    try {
      expect(await loadRemoteTabName(home)).toBe(DEFAULT_REMOTE_TAB_NAME);
      const settings = await remoteTabSettings(home);
      expect(settings.isDefault).toBe(true);

      const page = renderRemoteControlHtml("tok_" + "x".repeat(20), "my-repo");
      expect(page.includes(`<title>${DEFAULT_REMOTE_TAB_NAME} · LightCode⁴</title>`)).toBe(true);
      // The brand stays the same on every phone; the name is a badge beside it.
      expect(page.includes("LightCode⁴ /rc")).toBe(true);
      expect(page.includes(`<span class="tabname" title="Phone tab name">${DEFAULT_REMOTE_TAB_NAME}</span>`)).toBe(true);
      // The pairing token still reaches the page's script.
      expect(page.includes("const RC_TOKEN = ")).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("remote tab: a custom name appears in the title after a reload, and the default is gone", async () => {
    const home = await tempHome();
    try {
      const saved = await saveRemoteTabName("  Ops   Board  ", home);
      // Whitespace is tidied; the user's wording survives.
      expect(saved.tabName).toBe("Ops Board");
      expect(saved.isDefault).toBe(false);

      // "Reload the phone page": the server reads the name fresh on each request.
      const name = await loadRemoteTabName(home);
      expect(name).toBe("Ops Board");
      const page = renderRemoteControlHtml("tok", "my-repo", name);
      expect(page.includes("<title>Ops Board · LightCode⁴</title>")).toBe(true);
      expect(page.includes(DEFAULT_REMOTE_TAB_NAME)).toBe(false);

      // Resetting to an empty name lands back on the default rather than a blank tab.
      const reset = await saveRemoteTabName("", home);
      expect(reset.tabName).toBe(DEFAULT_REMOTE_TAB_NAME);
      expect(reset.isDefault).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("remote tab: an unauthenticated request is refused and gets no page", async () => {
    const home = await tempHome();
    try {
      await saveRemoteTabName("Secret Ops Board", home);
      const manager = new RemoteControlManager();
      const refused = remoteTabResponse({
        tokenValid: manager.isTokenValid("guess"),
        tabName: await loadRemoteTabName(home),
        workspaceName: "my-repo",
        render: (tabName, workspaceName) => renderRemoteControlHtml("guess", workspaceName, tabName),
      });
      expect(refused.status).toBe(401);
      expect(refused.contentType.includes("text/plain")).toBe(true);
      expect(refused.body.includes("<title>")).toBe(false);
      expect(refused.body.includes("Secret Ops Board")).toBe(false);
      expect(refused.body.includes("RC_TOKEN")).toBe(false);

      // With a real pairing token, the same input produces the page.
      const status = manager.start(0);
      expect(manager.isTokenValid(status.token)).toBe(true);
      expect(manager.isTokenValid("")).toBe(false);
      expect(manager.isTokenValid(status.token! + "x")).toBe(false);
      const allowed = remoteTabResponse({
        tokenValid: manager.isTokenValid(status.token),
        tabName: await loadRemoteTabName(home),
        workspaceName: "my-repo",
        render: (tabName, workspaceName) => renderRemoteControlHtml(status.token!, workspaceName, tabName),
      });
      expect(allowed.status).toBe(200);
      expect(allowed.contentType.includes("text/html")).toBe(true);
      expect(allowed.body.includes("<title>Secret Ops Board · LightCode⁴</title>")).toBe(true);
      // Access tokens are single-use-ish: stopping the session invalidates them.
      manager.stop();
      expect(manager.isTokenValid(status.token)).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("remote tab: the name is text, not markup, and cannot grow unbounded", async () => {
    const home = await tempHome();
    try {
      const hostile = await saveRemoteTabName("<script>alert(1)</script>", home);
      // Stored as the literal text the user typed.
      expect(hostile.tabName).toBe("<script>alert(1)</script>");
      const page = renderRemoteControlHtml("tok", "ws", hostile.tabName);
      expect(page.includes("<script>alert(1)</script>")).toBe(false);
      expect(page.includes("&lt;script&gt;alert(1)&lt;/script&gt;")).toBe(true);
      // Exactly one <script> element: the page's own.
      expect(page.split("<script>").length - 1).toBe(1);

      const long = await saveRemoteTabName("A".repeat(200), home);
      expect(long.tabName.length).toBe(60);

      // Control characters are stripped rather than reaching a page/title.
      expect(sanitizeTabName("tab\u0007name\u0000here")).toBe("tab name here");

      // A corrupt settings file falls back to the default instead of throwing.
      await writeFile(remoteTabSettingsFile(home), "{not json", "utf8");
      expect(await loadRemoteTabName(home)).toBe(DEFAULT_REMOTE_TAB_NAME);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("remote tab: the page the guard returns is served over real HTTP as a phone would read it", async () => {
    const home = await tempHome();
    const manager = new RemoteControlManager();
    try {
      await saveRemoteTabName("Kitchen Terminal", home);
      const status = manager.start(0);
      // Mirror the server's own composition of these two pieces.
      const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const tok = url.searchParams.get("token") ?? "";
        const answer = remoteTabResponse({
          tokenValid: manager.isTokenValid(tok),
          tabName: await loadRemoteTabName(home),
          workspaceName: "my-repo",
          render: (tabName, workspaceName) => renderRemoteControlHtml(tok, workspaceName, tabName),
        });
        res.writeHead(answer.status, { "content-type": answer.contentType }).end(answer.body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;

      const ok = await fetch(`http://127.0.0.1:${port}/rc?token=${encodeURIComponent(status.token!)}`);
      expect(ok.status).toBe(200);
      const html = await ok.text();
      expect(html.includes("<title>Kitchen Terminal · LightCode⁴</title>")).toBe(true);

      const denied = await fetch(`http://127.0.0.1:${port}/rc`);
      expect(denied.status).toBe(401);
      const body = await denied.text();
      expect(body.includes("Kitchen Terminal")).toBe(false);
      expect(body.includes("<html")).toBe(false);

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      manager.stop();
      await rm(home, { recursive: true, force: true });
    }
  });
}
