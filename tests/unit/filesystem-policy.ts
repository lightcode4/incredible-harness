import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ChatFilesystemPolicyStore,
  clearChatFilesystemPolicyStoreCache,
  FilesystemPolicyError,
  getChatFilesystemPolicyStore,
  classifySensitivePath,
  evaluateShellCommand,
  resolveToolPath,
} from "../../src/agent/filesystem-policy.ts";
import { readFileTool, writeFileTool } from "../../src/agent/tools/builtins.ts";
import { codeInterpreterTool } from "../../src/agent/tools/code-interpreter.ts";
import { readDocumentTool } from "../../src/agent/tools/documents.ts";
import { notebookEditTool, notebookRunTool } from "../../src/agent/tools/notebook.ts";
import { handleFilesystemGrantRoutes } from "../../src/ui/routes/filesystem-grants.ts";
import type { ToolContext } from "../../src/agent/types.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "lc4-fs-policy-"));
}

async function expectPolicyCode(
  fn: () => Promise<unknown> | unknown,
  code: string,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (!(error instanceof FilesystemPolicyError)) throw error;
    if (error.code !== code) {
      throw new Error(`Expected ${code}, got ${error.code}: ${error.message}`);
    }
    return;
  }
  throw new Error(`Expected policy rejection ${code}, but action succeeded`);
}

function context(workspace: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceDir: workspace,
    sessionId: "chat-test",
    depth: 0,
    ...overrides,
  };
}

async function runTool(
  tool: { execute: (args: any, ctx: ToolContext) => unknown },
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: string; isError?: boolean; metadata?: Record<string, unknown> }> {
  try {
    const result = await Promise.resolve(tool.execute(args, ctx));
    return result as { content: string; isError?: boolean; metadata?: Record<string, unknown> };
  } catch (error) {
    return {
      content: error instanceof Error ? error.message : String(error),
      isError: true,
      metadata: {
        code: error instanceof FilesystemPolicyError ? error.code : "TOOL_ERROR",
      },
    };
  }
}

export function register(th: TestHarness): void {
  th.test("filesystem policy blocks traversal and enforces connected roots", async () => {
    const root = await tempDir();
    const outside = path.join(path.dirname(root), `${path.basename(root)}-outside`);
    await mkdir(outside, { recursive: true });
    try {
      await expectPolicyCode(
        () => resolveToolPath({ workspaceDir: root, targetPath: "../secret.txt" }),
        "FS_PATH_ESCAPE",
      );

      const allowed = path.join(path.dirname(root), `${path.basename(root)}-connected`);
      await mkdir(allowed, { recursive: true });
      await writeFile(path.join(allowed, "note.txt"), "ok");
      const resolved = await resolveToolPath({
        workspaceDir: root,
        targetPath: path.join(allowed, "note.txt"),
        allowedDirs: [allowed],
        mode: "read",
      });
      if (resolved.absPath !== path.join(allowed, "note.txt")) {
        throw new Error("connected folder file was not resolved");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  th.test("hard-denied credential and startup paths remain blocked even with grants", async () => {
    const root = await tempDir();
    try {
      await mkdir(path.join(root, ".ssh"), { recursive: true });
      await writeFile(path.join(root, ".ssh", "id_rsa"), "secret");
      await writeFile(path.join(root, ".zshrc"), "export TOKEN=x");

      for (const target of [".ssh/id_rsa", ".zshrc"]) {
        await expectPolicyCode(
          () =>
            resolveToolPath({
              workspaceDir: root,
              targetPath: target,
              mode: "read",
              sensitiveFiles: true,
            }),
          "FS_SENSITIVE_HARD_DENIED",
        );
      }

      if (classifySensitivePath(path.join(root, ".env")) !== "restricted") {
        throw new Error(".env should be restricted but grantable");
      }
      await writeFile(path.join(root, ".env"), "TOKEN=secret");
      await expectPolicyCode(
        () => resolveToolPath({ workspaceDir: root, targetPath: ".env", mode: "read" }),
        "FS_SENSITIVE_GRANT_REQUIRED",
      );
      const granted = await resolveToolPath({
        workspaceDir: root,
        targetPath: ".env",
        mode: "read",
        sensitiveFiles: true,
      });
      if (!granted.absPath.endsWith(".env")) throw new Error("sensitive grant did not apply");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  th.test("symlink ancestors cannot escape the granted workspace", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    try {
      await writeFile(path.join(outside, "secret.txt"), "outside");
      await symlink(outside, path.join(root, "outside-link"), "dir");

      await expectPolicyCode(
        () =>
          resolveToolPath({
            workspaceDir: root,
            targetPath: "outside-link/secret.txt",
            mode: "read",
          }),
        "FS_PATH_ESCAPE",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  th.test("file tools enforce read, write, and sensitive-file context", async () => {
    const root = await tempDir();
    try {
      await writeFile(path.join(root, "existing.txt"), "hello");
      const read = await runTool(
        readFileTool,
        { path: "existing.txt" },
        context(root),
      );
      if (read.isError || !String(read.content).includes("hello")) {
        throw new Error(`read tool failed: ${JSON.stringify(read)}`);
      }

      const write = await runTool(
        writeFileTool,
        { path: "new.txt", content: "world" },
        context(root, { accessMode: "write" }),
      );
      if (write.isError) throw new Error(`write tool failed: ${write.content}`);

      await writeFile(path.join(root, ".env"), "TOKEN=x");
      const deniedEnv = await runTool(
        readFileTool,
        { path: ".env" },
        context(root),
      );
      if (!deniedEnv.isError || !String(deniedEnv.content).includes("explicit per-chat")) {
        throw new Error(`restricted .env was not blocked: ${JSON.stringify(deniedEnv)}`);
      }

      const grantedEnv = await runTool(
        readFileTool,
        { path: ".env" },
        context(root, { sensitiveFiles: true }),
      );
      if (grantedEnv.isError) throw new Error(`sensitive grant did not allow read: ${grantedEnv.content}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  th.test("shell scanner blocks obvious secret access but allows normal builds", () => {
    const blocked = evaluateShellCommand("cat ~/.ssh/id_rsa");
    if (!blocked.blocked || !blocked.reason) throw new Error("SSH key read was not blocked");

    const npmToken = evaluateShellCommand("echo $NPM_TOKEN > ~/.npmrc");
    if (!npmToken.blocked) throw new Error("npm credential write was not blocked");

    const normal = evaluateShellCommand("npm test -- --run");
    if (normal.blocked) throw new Error(`normal command was blocked: ${normal.reason}`);

    const explicit = evaluateShellCommand("cat ~/.ssh/id_rsa", { sensitiveShell: true });
    if (explicit.blocked) throw new Error("explicit shell-sensitive grant was ignored");
  });

  th.test("code execution cannot read literal secret paths without sensitive execution access", async () => {
    const root = await tempDir();
    try {
      const result = await runTool(
        codeInterpreterTool,
        { language: "python", code: 'print(open(".env").read())' },
        context(root),
      );
      if (!result.isError || result.metadata?.code !== "FS_SHELL_SENSITIVE_DENIED") {
        throw new Error(`code interpreter secret scan failed: ${JSON.stringify(result)}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  th.test("document and notebook entry points inherit path and code-sensitive policy", async () => {
    const root = await tempDir();
    try {
      await writeFile(path.join(root, ".env"), "API_KEY=secret\n");
      const doc = await runTool(readDocumentTool, { path: ".env" }, context(root));
      if (!doc.isError || doc.metadata?.code !== "FS_SENSITIVE_GRANT_REQUIRED") {
        throw new Error(`document sensitive path was not denied: ${JSON.stringify(doc)}`);
      }

      const edit = await runTool(
        notebookEditTool,
        { path: ".env", action: "replace", cellIndex: 0, source: "x" },
        context(root),
      );
      if (!edit.isError || edit.metadata?.code !== "FS_SENSITIVE_GRANT_REQUIRED") {
        throw new Error(`notebook sensitive write was not denied: ${JSON.stringify(edit)}`);
      }

      const notebookPath = path.join(root, "cell.ipynb");
      await writeFile(
        notebookPath,
        JSON.stringify({
          cells: [
            {
              cell_type: "code",
              source: ['print(open(".env").read())'],
              metadata: {},
            },
          ],
          metadata: {},
          nbformat: 4,
          nbformat_minor: 5,
        }),
      );
      const run = await runTool(notebookRunTool, { path: "cell.ipynb" }, context(root));
      if (!run.isError || run.metadata?.code !== "FS_SHELL_SENSITIVE_DENIED") {
        throw new Error(`notebook secret execution was not denied: ${JSON.stringify(run)}`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  th.test("per-chat grants are session-scoped, mode-filtered, expiring, and revocable", async () => {
    const root = await tempDir();
    const connected = await tempDir();
    const store = new ChatFilesystemPolicyStore(root);
    try {
      const readOnly = store.issue({
        sessionId: "chat-a",
        roots: [connected],
        mode: "read",
        expiresInMs: 1_000,
        now: 1_000,
      });
      if (store.rootsFor("chat-a", "read", 1_500).length !== 1) {
        throw new Error("active read grant missing");
      }
      if (store.rootsFor("chat-a", "write", 1_500).length !== 0) {
        throw new Error("read-only grant allowed write");
      }
      if (store.rootsFor("chat-a", "read", 2_001).length !== 0) {
        throw new Error("expired grant remained active");
      }

      const write = store.issue({
        sessionId: "chat-a",
        roots: [connected],
        mode: "write",
        sensitiveAccess: ["files", "shell"],
        now: 3_000,
      });
      if (store.rootsFor("chat-a", "write", 3_100).length !== 1) {
        throw new Error("write grant missing");
      }
      if (!store.hasSensitiveAccess("chat-a", "files", 3_100)) {
        throw new Error("file sensitive grant missing");
      }
      if (store.hasSensitiveAccess("chat-b", "files", 3_100)) {
        throw new Error("grant leaked across sessions");
      }

      store.revoke(write.id, 4_000);
      if (store.rootsFor("chat-a", "write", 4_100).length !== 0) {
        throw new Error("revoked grant remained active");
      }
      if (readOnly.id === write.id) throw new Error("grant ids collided");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(connected, { recursive: true, force: true });
    }
  });

  th.test("shared grant stores reload changes written by another store", async () => {
    const root = await tempDir();
    clearChatFilesystemPolicyStoreCache();
    try {
      const first = getChatFilesystemPolicyStore(root);
      const second = getChatFilesystemPolicyStore(root);
      if (first !== second) throw new Error("same workspace did not share a store");

      const grant = first.issue({
        sessionId: "shared-chat",
        roots: [root],
        mode: "read",
      });
      if (second.list("shared-chat").length !== 1) {
        throw new Error("shared store did not observe its own grant");
      }

      const external = new ChatFilesystemPolicyStore(root);
      external.issue({
        sessionId: "shared-chat",
        roots: [root],
        mode: "write",
      });
      if (first.list("shared-chat").length !== 2) {
        throw new Error("external grant write was not hot-reloaded");
      }
      if (first.grantIdsFor("shared-chat", "write").length !== 1) {
        throw new Error("write-mode grant was not reloaded with mode filtering");
      }
      if (!first.isGrantActive(grant.id, "shared-chat")) {
        throw new Error("original grant lost during external reload");
      }
    } finally {
      clearChatFilesystemPolicyStoreCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  th.test("filesystem grant HTTP API validates, filters, and revokes grants", async () => {
    const workspace = await tempDir();
    const root = await tempDir();
    const store = new ChatFilesystemPolicyStore(workspace, path.join(workspace, "grants.json"));
    try {
      const call = async (
        method: "GET" | "POST",
        route: string,
        body?: unknown,
      ): Promise<{ status: number; body: any }> => {
        const req = { method, url: route } as unknown as import("node:http").IncomingMessage;
        const res: any = { statusCode: 0, body: undefined };
        const handled = await handleFilesystemGrantRoutes(
          req,
          res as import("node:http").ServerResponse,
          new URL(`http://127.0.0.1${route}`),
          {
            workspaceDir: workspace,
            grantStore: store,
            sendJson: (response: any, status: number, payload: unknown) => {
              response.statusCode = status;
              response.body = payload;
            },
            readJsonBody: (async () => body) as unknown as <T>(
              request: import("node:http").IncomingMessage,
            ) => Promise<T>,
          },
        );
        if (!handled) throw new Error(`unhandled route: ${route}`);
        return { status: res.statusCode, body: res.body };
      };

      const issued = await call("POST", "/api/filesystem-grants/issue", {
        sessionId: "chat-http",
        roots: [root],
        mode: "read-write",
        sensitiveAccess: ["files"],
        reason: "User requested export folder access",
        approvedBy: "human",
      });
      if (issued.status !== 201 || issued.body.grant.sessionId !== "chat-http") {
        throw new Error(`issue failed: ${JSON.stringify(issued)}`);
      }

      const listed = await call(
        "GET",
        "/api/filesystem-grants?sessionId=chat-http&active=true",
      );
      if (listed.status !== 200 || listed.body.count !== 1) {
        throw new Error(`list failed: ${JSON.stringify(listed)}`);
      }

      const other = await call(
        "GET",
        "/api/filesystem-grants?sessionId=chat-other&active=true",
      );
      if (other.body.count !== 0) throw new Error("session filter leaked a grant");

      const revoked = await call("POST", "/api/filesystem-grants/revoke", {
        grantId: issued.body.grant.id,
      });
      if (revoked.status !== 200 || revoked.body.grant.revokedAt === undefined) {
        throw new Error(`revoke failed: ${JSON.stringify(revoked)}`);
      }

      const invalid = await call("POST", "/api/filesystem-grants/issue", {
        sessionId: "chat-http",
        roots: [],
      });
      if (invalid.status !== 400 || invalid.body.code !== "FS_GRANT_INVALID_REQUEST") {
        throw new Error(`validation failed: ${JSON.stringify(invalid)}`);
      }

      const missing = await call("POST", "/api/filesystem-grants/revoke", {
        grantId: "fsr_missing",
      });
      if (missing.status !== 404 || missing.body.code !== "FS_GRANT_NOT_FOUND") {
        throw new Error(`missing grant status wrong: ${JSON.stringify(missing)}`);
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
}
