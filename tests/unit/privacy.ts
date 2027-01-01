import { spawn } from "node:child_process";
import { handlePrivacyRoutes } from "../../src/ui/routes/privacy.ts";
import { MemoryStore } from "../../src/agent/customization.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  DEFAULT_PRIVACY_SETTINGS,
  anonymousCountsPayload,
  dataFolders,
  loadPrivacySettings,
  privacySettingsPath,
  savePrivacySettings,
  writeMemoryEntry,
} from "../../src/agent/privacy.ts";

/**
 * FR-G09 · Privacy controls.
 *
 * The spec's own test is the one that matters: turn memory cloud opt-in off, add
 * a memory, and the memory stays on this machine. So the gate is asserted at the
 * write path with a poisoned `fetch` counting calls — not by reading a settings
 * object and calling it a day. A checkbox nobody consults is the failure mode
 * this suite exists to catch, and it looks identical to a working checkbox.
 *
 * Same for the anonymous counters: the payload must be built from an allow-list,
 * so an event carrying `model`/`prompt` cannot leak them. Asserting "no model
 * name in the payload" with a model name in the input is the only version of
 * that check that can fail.
 */

async function tempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "lc4-privacy-"));
}

export function register(th: TestHarness): void {
  th.test("privacy: everything defaults to off, and a corrupt settings file cannot switch uploads on", async () => {
    const home = await tempHome();
    try {
      expect(await loadPrivacySettings(home)).toEqual(DEFAULT_PRIVACY_SETTINGS);

      // A hand-edited file with the wrong types must not be read as "on".
      await mkdir(path.dirname(privacySettingsPath(home)), { recursive: true });
      await writeFile(
        privacySettingsPath(home),
        JSON.stringify({ memoryCloudOptIn: "true", cloudTeasersEnabled: 1, anonymousCounts: "yes" }),
        "utf8",
      );
      expect(await loadPrivacySettings(home)).toEqual(DEFAULT_PRIVACY_SETTINGS);

      // …and neither must outright garbage.
      await writeFile(privacySettingsPath(home), "{not json", "utf8");
      const afterGarbage = await loadPrivacySettings(home);
      expect(afterGarbage.memoryCloudOptIn).toBe(false);
      expect(afterGarbage.anonymousCounts).toBe(false);

      // Explicit saves round-trip.
      const saved = await savePrivacySettings({ memoryCloudOptIn: true }, home);
      expect(saved.memoryCloudOptIn).toBe(true);
      expect((await loadPrivacySettings(home)).memoryCloudOptIn).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: cloud opt-in off means a new memory stays on disk and no payload leaves", async () => {
    const home = await tempHome();
    try {
      let calls = 0;
      const poisoned = (async () => {
        calls += 1;
        throw new Error("memory must not be uploaded while cloud opt-in is off");
      }) as unknown as typeof fetch;

      const result = await writeMemoryEntry(
        { text: "the user prefers tabs in Makefiles", tags: ["preference"] },
        {
          homeDir: home,
          // Endpoint present on purpose: having somewhere to send it is not consent.
          settings: { ...DEFAULT_PRIVACY_SETTINGS },
          cloudEndpoint: "https://cloud.example.invalid/v1/memory",
          fetchImpl: poisoned,
        },
      );

      expect(calls).toBe(0);
      expect(result.uploaded).toBe(false);
      const onDisk = await readFile(result.storedAt, "utf8");
      expect(onDisk.includes("the user prefers tabs in Makefiles")).toBe(true);
      expect(result.storedAt.startsWith(home)).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: opting in without a configured endpoint still uploads nothing", async () => {
    const home = await tempHome();
    try {
      let calls = 0;
      const poisoned = (async () => {
        calls += 1;
        throw new Error("no endpoint was configured");
      }) as unknown as typeof fetch;

      const result = await writeMemoryEntry(
        { text: "local-only memory" },
        {
          homeDir: home,
          settings: { ...DEFAULT_PRIVACY_SETTINGS, memoryCloudOptIn: true },
          fetchImpl: poisoned,
        },
      );
      expect(calls).toBe(0);
      expect(result.uploaded).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: opt-in plus endpoint uploads once, and a failed upload never loses the local copy", async () => {
    const home = await tempHome();
    try {
      const sent: string[] = [];
      const okFetch = (async (_url: string, init: { body: string }) => {
        sent.push(init.body);
        return { ok: true, status: 200 } as unknown as Response;
      }) as unknown as typeof fetch;

      const uploaded = await writeMemoryEntry(
        { text: "shared memory" },
        {
          homeDir: home,
          settings: { ...DEFAULT_PRIVACY_SETTINGS, memoryCloudOptIn: true },
          cloudEndpoint: "https://cloud.example.invalid/v1/memory",
          fetchImpl: okFetch,
        },
      );
      expect(uploaded.uploaded).toBe(true);
      expect(sent.length).toBe(1);
      expect(JSON.parse(sent[0]!).kind).toBe("memory");

      const failing = (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch;
      const failed = await writeMemoryEntry(
        { text: "second memory" },
        {
          homeDir: home,
          settings: { ...DEFAULT_PRIVACY_SETTINGS, memoryCloudOptIn: true },
          cloudEndpoint: "https://cloud.example.invalid/v1/memory",
          fetchImpl: failing,
        },
      );
      expect(failed.uploaded).toBe(false);
      expect(failed.uploadError?.includes("ECONNREFUSED")).toBe(true);
      const onDisk = await readFile(failed.storedAt, "utf8");
      expect(onDisk.includes("shared memory")).toBe(true);
      expect(onDisk.includes("second memory")).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: anonymous counts never carry which model, nor a prompt", async () => {
    const home = await tempHome();
    try {
      expect(
        anonymousCountsPayload([{ action: "chat" }], { ...DEFAULT_PRIVACY_SETTINGS }),
      ).toBe(null);

      const payload = anonymousCountsPayload(
        [
          { action: "chat", model: "gpt-4o-secret-model", prompt: "leak this please" },
          { action: "chat", model: "qwen3-235b" },
          { action: "approve" },
          { action: "" },
        ],
        { ...DEFAULT_PRIVACY_SETTINGS, anonymousCounts: true },
      );
      expect(payload).toBeTruthy();
      expect(payload!.counts).toEqual({ chat: 2, approve: 1 });
      const wire = JSON.stringify(payload);
      expect(wire.includes("gpt-4o")).toBe(false);
      expect(wire.includes("qwen3")).toBe(false);
      expect(wire.includes("leak this please")).toBe(false);
      expect(Object.keys(payload!).sort()).toEqual(["app", "counts", "v"]);
      // The endpoint returning null is the whole point: nothing to send.
      void home;
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: the data folder list names real absolute paths on this machine", async () => {
    const home = await tempHome();
    try {
      await mkdir(path.join(home, ".lightcode4", "chats"), { recursive: true });
      const folders = await dataFolders(home);
      expect(folders.length >= 4).toBe(true);
      for (const folder of folders) {
        expect(path.isAbsolute(folder.path)).toBe(true);
        expect(folder.path.startsWith(home)).toBe(true);
        expect(folder.label.length > 0).toBe(true);
        expect(folder.holds.length > 0).toBe(true);
      }
      const chats = folders.find((f) => f.label === "Chats")!;
      expect(chats.exists).toBe(true);
      expect(folders.find((f) => f.label === "Memory")!.exists).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: the real workspace memory store writes to disk and touches no network", async () => {
    // The claim "memory is local" has to hold for the store the agent actually
    // uses, not only for the privacy module's own writer.
    const ws = await tempHome();
    try {
      let calls = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        calls += 1;
        throw new Error("workspace memory must never be uploaded");
      }) as unknown as typeof fetch;
      try {
        const store = new MemoryStore(ws);
        await store.save("tabs", "user prefers tabs in Makefiles", ["preference"]);
        const items = await store.list();
        expect(items.length).toBe(1);
        expect(items[0]!.value.includes("tabs")).toBe(true);
        const raw = await readFile(path.join(ws, ".harness", "memory.json"), "utf8");
        expect(raw.includes("preference")).toBe(true);
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(calls).toBe(0);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("privacy: the HTTP routes read the view and refuse a non-boolean toggle", async () => {
    const home = await tempHome();
    try {
      const call = async (
        method: "GET" | "POST" | "DELETE",
        route: string,
        body?: unknown,
      ): Promise<{ status: number; body: any }> => {
        const req = { method, url: route } as unknown as import("node:http").IncomingMessage;
        const res: any = { statusCode: 0, body: undefined };
        const handled = await handlePrivacyRoutes(
          req,
          res as import("node:http").ServerResponse,
          new URL(`http://127.0.0.1${route}`),
          {
            homeDir: home,
            sendJson: (response: any, status: number, payload: unknown) => {
              response.statusCode = status;
              response.body = payload;
            },
            readJsonBody: (async () => body) as unknown as <T>(
              request: import("node:http").IncomingMessage,
            ) => Promise<T>,
          },
        );
        expect(handled).toBe(true);
        return { status: res.statusCode, body: res.body };
      };

      const read = await call("GET", "/api/privacy");
      expect(read.status).toBe(200);
      expect(read.body.settings.memoryCloudOptIn).toBe(false);
      expect(read.body.folders.length >= 4).toBe(true);

      // "off" must never be coerced into "on" from a string.
      const bad = await call("POST", "/api/privacy", { memoryCloudOptIn: "off" });
      expect(bad.status).toBe(400);
      expect((await loadPrivacySettings(home)).memoryCloudOptIn).toBe(false);

      const empty = await call("POST", "/api/privacy", { unrelated: true });
      expect(empty.status).toBe(400);

      const ok = await call("POST", "/api/privacy", { anonymousCounts: true });
      expect(ok.status).toBe(200);
      expect((await loadPrivacySettings(home)).anonymousCounts).toBe(true);

      const method = await call("DELETE", "/api/privacy");
      expect(method.status).toBe(405);

      // Unknown paths are not ours.
      const other = { statusCode: 0 } as any;
      const handled = await handlePrivacyRoutes(
        { method: "GET" } as unknown as import("node:http").IncomingMessage,
        other as import("node:http").ServerResponse,
        new URL("http://127.0.0.1/api/state"),
        { homeDir: home, sendJson: () => {}, readJsonBody: (async () => ({})) as any },
      );
      expect(handled).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  th.test("privacy: the CLI prints settings and folders with no network", async () => {
    const home = await tempHome();
    try {
      const cli = path.join(process.cwd(), "src", "cli.ts");
      const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, ["--experimental-strip-types", cli, "privacy", "--json"], {
          env: {
            ...process.env,
            HOME: home,
            // Any attempt to reach the network would hang or fail loudly here.
            HTTP_PROXY: "http://127.0.0.1:9",
            HTTPS_PROXY: "http://127.0.0.1:9",
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      expect(out.code).toBe(0);
      const view = JSON.parse(out.stdout);
      expect(view.settings.memoryCloudOptIn).toBe(false);
      expect(view.folders.some((f: { label: string }) => f.label === "Memory")).toBe(true);
      expect(String(view.cloudDeletionNote).includes("Deleting your cloud account")).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}
