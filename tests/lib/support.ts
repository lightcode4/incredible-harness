import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { startDashboardServer } from "../../src/ui/server.ts";

export interface TestServer {
  url: string;
  port: number;
  dir: string;
  /** Raw response from a JSON API call, decoded for convenience. */
  call: (
    method: string,
    pathname: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<TestResponse>;
  /** Fetch without the JSON/envelope conveniences (for HTML pages, redirects, bytes). */
  raw: (pathname: string, init?: RequestInit) => Promise<Response>;
  close: () => Promise<void>;
}

export interface TestResponse {
  status: number;
  headers: Headers;
  /** Parsed JSON body when the content type says JSON, otherwise undefined. */
  json: Record<string, any> | undefined;
  text: string;
}

export interface StartServerOptions {
  /** Files written into a fresh temp workspace before the server boots. */
  files?: Record<string, string>;
  /** Reuse an existing workspace directory instead of creating one. */
  dir?: string;
  /** Extra server options (config overrides live in the workspace's .harness/config.json). */
  serverOptions?: Record<string, unknown>;
}

/**
 * Boot the real dashboard server in-process against a throwaway workspace.
 *
 * In-process (rather than spawning the CLI) keeps the HTTP contract tests fast and
 * lets `NODE_V8_COVERAGE` see the route handlers, so the coverage gate measures what
 * these tests actually exercise.
 */
export async function startTestServer(options: StartServerOptions = {}): Promise<TestServer> {
  const dir = options.dir ?? (await mkdtemp(path.join(os.tmpdir(), "lc4-http-")));
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  const started = await startDashboardServer({
    workspaceDir: dir,
    port: 0,
    host: "127.0.0.1",
    restoreWorkspace: false,
    lastWorkspaceFile: path.join(dir, ".harness", "test-last-workspace.json"),
    recentWorkspacesFile: path.join(dir, ".harness", "test-recent-workspaces.json"),
    serviceModelsFile: path.join(dir, ".harness", "test-service-models.json"),
    globalChatSessionsDir: path.join(dir, ".harness", "test-global-chats"),
    modulesStateDir: path.join(dir, ".harness", "test-modules"),
    ...(options.serverOptions ?? {}),
  } as Parameters<typeof startDashboardServer>[0]);

  const address = started.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  const raw = async (pathname: string, init: RequestInit = {}): Promise<Response> => {
    // The request guard rejects foreign Origins, so every call carries the server's own.
    const headers = new Headers(init.headers ?? {});
    headers.set("Origin", url);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return fetch(`${url}${pathname}`, { ...init, headers, redirect: init.redirect ?? "manual" });
  };

  const call = async (
    method: string,
    pathname: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<TestResponse> => {
    const res = await raw(pathname, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: headers as Record<string, string> | undefined,
    });
    const text = await res.text();
    let json: Record<string, any> | undefined;
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      try {
        json = JSON.parse(text) as Record<string, any>;
      } catch {
        json = undefined;
      }
    }
    return { status: res.status, headers: res.headers, json, text };
  };

  return {
    url,
    port,
    dir,
    call,
    raw,
    close: async () => {
      await started.close().catch(() => {});
      const server = started.server as http.Server;
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** Wait until `fn` throws no more (bounded), for background-file assertions. */
export async function eventually(fn: () => Promise<boolean>, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
