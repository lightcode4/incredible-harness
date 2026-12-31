import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { handleAutonomyRoutes } from "../../src/ui/routes/autonomy.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

function createDeps(workspace: string, body: unknown) {
  const responses: Array<{ status: number; body: unknown }> = [];
  return {
    responses,
    deps: {
      workspaceDir: workspace,
      sendJson: (res: ServerResponse, status: number, payload: unknown) => {
        responses.push({ status, body: payload });
        void res;
      },
      readJsonBody: async <T>() => body as T,
    },
  };
}

async function call(
  workspace: string,
  method: "GET" | "POST",
  pathname: string,
  body: unknown,
  search = "",
) {
  const { deps, responses } = createDeps(workspace, body);
  const handled = await handleAutonomyRoutes(
    { method, url: new URL(`http://localhost${pathname}${search}`) } as never,
    {} as never,
    new URL(`http://localhost${pathname}${search}`),
    deps,
  );
  return { handled, response: responses[0] };
}

const validProfile = {
  version: 1,
  id: "route-test",
  mode: "scoped",
  workspaceRoot: "/tmp",
  autoApprove: { readOnly: true },
};

export function register(th: TestHarness): void {
  th.test("autonomy routes return a conservative template for a missing workspace file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-autonomy-route-"));
    try {
      const { handled, response } = await call(dir, "GET", "/api/autonomy/profile", undefined);
      if (!handled || response?.status !== 200) throw new Error(`unexpected response: ${JSON.stringify(response)}`);
      const data = response.body as { exists: boolean; template: string; path: string };
      if (data.exists) throw new Error("missing profile should be marked absent");
      if (!data.template.includes('"version": 1')) throw new Error("template should contain a profile version");
      if (!data.path.endsWith(path.join(".harness", "autonomy.json"))) throw new Error("default path is wrong");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("autonomy routes validate, save, and activate a workspace profile", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-autonomy-save-"));
    const profilePath = path.join(dir, ".harness", "autonomy.json");
    try {
      const invalid = await call(dir, "POST", "/api/autonomy/validate", {
        path: ".harness/autonomy.json",
        raw: JSON.stringify({ version: 2 }),
      });
      if (invalid.response?.status !== 400) throw new Error("invalid profile should return 400");

      const saved = await call(dir, "POST", "/api/autonomy/save", {
        path: ".harness/autonomy.json",
        raw: JSON.stringify(validProfile),
      });
      if (saved.response?.status !== 200 || !(saved.response.body as { saved: boolean }).saved) {
        throw new Error(`save failed: ${JSON.stringify(saved.response)}`);
      }
      const onDisk = JSON.parse(await readFile(profilePath, "utf8"));
      if (onDisk.id !== "route-test" || onDisk.mode !== "scoped") throw new Error("saved JSON was not normalized");

      const activated = await call(dir, "POST", "/api/autonomy/activate", {
        path: ".harness/autonomy.json",
      });
      if (activated.response?.status !== 200) throw new Error(`activate failed: ${JSON.stringify(activated.response)}`);
      const config = JSON.parse(await readFile(path.join(dir, "harness.config.json"), "utf8"));
      if (config.autonomyProfile !== ".harness/autonomy.json") throw new Error("config activation was not written");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("autonomy routes reject paths outside the workspace", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-autonomy-escape-"));
    try {
      const response = await call(dir, "GET", "/api/autonomy/profile", undefined, "?path=../../outside.json");
      if (response.response?.status !== 403) throw new Error(`expected 403, got ${response.response?.status}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("autonomy routes reject a symlinked parent that escapes the workspace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "lc4-autonomy-symlink-root-"));
    const outside = path.join(os.tmpdir(), `lc4-autonomy-outside-${process.pid}-${Date.now()}`);
    try {
      await mkdir(outside, { recursive: true });
      await symlink(outside, path.join(root, "linked"));
      const response = await call(root, "GET", "/api/autonomy/profile", undefined, "?path=linked/autonomy.json");
      if (response.response?.status !== 403) {
        throw new Error(`expected 403 for escaping symlink, got ${response.response?.status}: ${JSON.stringify(response.response?.body)}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
}
