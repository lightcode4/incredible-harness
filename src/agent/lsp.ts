import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findSymbolLocations, runPostEditDiagnostics } from "./diagnostics.ts";

export interface LspDiagnostic {
  file: string;
  line: number;
  character: number;
  severity: "error" | "warning" | "info";
  message: string;
  source?: string;
}

export interface LspLocation {
  path: string;
  line: number;
  character: number;
  text?: string;
}

export interface LspServerStatus {
  id: "typescript" | "python" | "go" | "rust";
  label: string;
  installed: boolean;
  command?: string;
  canOneClickInstall: boolean;
}

const LSP_INSTALL_DIR = path.join(os.homedir(), ".harness", "lsp");

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveBinary(names: string[], workspaceDir: string): Promise<string | undefined> {
  const dirs = [
    path.join(LSP_INSTALL_DIR, "node_modules", ".bin"),
    path.join(path.resolve(workspaceDir), "node_modules", ".bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(os.homedir(), ".bun", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  for (const name of names) {
    for (const d of dirs) {
      if (!d) continue;
      const full = path.join(d, name);
      if (await fileExists(full)) return full;
    }
  }
  return undefined;
}

export async function getLspStatus(workspaceDir: string): Promise<LspServerStatus[]> {
  const [tsBin, pyBin, goBin, rsBin] = await Promise.all([
    resolveBinary(["typescript-language-server"], workspaceDir),
    resolveBinary(["pyright-langserver"], workspaceDir),
    resolveBinary(["gopls"], workspaceDir),
    resolveBinary(["rust-analyzer"], workspaceDir),
  ]);
  return [
    {
      id: "typescript",
      label: "TypeScript & JavaScript (typescript-language-server)",
      installed: Boolean(tsBin),
      command: tsBin,
      canOneClickInstall: true,
    },
    {
      id: "python",
      label: "Python (Pyright)",
      installed: Boolean(pyBin),
      command: pyBin,
      canOneClickInstall: true,
    },
    {
      id: "go",
      label: "Go (gopls)",
      installed: Boolean(goBin),
      command: goBin,
      canOneClickInstall: false,
    },
    {
      id: "rust",
      label: "Rust (rust-analyzer)",
      installed: Boolean(rsBin),
      command: rsBin,
      canOneClickInstall: false,
    },
  ];
}

/**
 * One-click installs `typescript-language-server` or `pyright` into `~/.harness/lsp`
 * without requiring the user to open a terminal.
 */
export async function installLanguageServer(
  id: "typescript" | "python",
): Promise<{ ok: boolean; output: string }> {
  await mkdir(LSP_INSTALL_DIR, { recursive: true });
  const pkgs =
    id === "typescript" ? ["typescript-language-server", "typescript"] : ["pyright"];

  const bunPath = (await fileExists(path.join(os.homedir(), ".bun", "bin", "bun")))
    ? path.join(os.homedir(), ".bun", "bin", "bun")
    : "bun";

  return new Promise((resolve) => {
    execFile(
      bunPath,
      ["add", ...pkgs],
      { cwd: LSP_INSTALL_DIR, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, output: (stdout || stderr || `Installed ${pkgs.join(", ")}`).trim() });
          return;
        }
        // Fallback to npm if bun isn't found
        execFile(
          "npm",
          ["install", "--no-audit", "--no-fund", ...pkgs],
          { cwd: LSP_INSTALL_DIR, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
          (err2, out2, serr2) => {
            resolve({
              ok: !err2,
              output: ((out2 || serr2 || stderr || err.message) ?? "").trim(),
            });
          },
        );
      },
    );
  });
}

/**
 * Real JSON-RPC 2.0 over stdio Language Server Protocol client (`Content-Length` framed).
 */
export class LspClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private openVersions = new Map<string, number>();
  private initialized = false;
  private readonly workspaceDir: string;
  private readonly command: string;
  private readonly args: string[];

  constructor(workspaceDir: string, command: string, args: string[]) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.command = command;
    this.args = args;
  }

  async ensureStarted(): Promise<void> {
    if (this.initialized && this.proc && !this.proc.killed) return;
    this.proc = spawn(this.command, this.args, {
      cwd: this.workspaceDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    this.proc.on("exit", () => {
      this.initialized = false;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("LSP server exited"));
      }
      this.pending.clear();
    });

    await this.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(this.workspaceDir).toString(),
      capabilities: {
        textDocument: {
          definition: { dynamicRegistration: false },
          references: { dynamicRegistration: false },
          hover: { contentFormat: ["markdown", "plaintext"] },
          publishDiagnostics: { relatedInformation: true },
        },
      },
    });
    this.notify("initialized", {});
    this.initialized = true;
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc?.stdin.writable) return;
    const json = JSON.stringify(payload);
    const bytes = Buffer.byteLength(json, "utf8");
    this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  }

  private notify(method: string, params: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: unknown, timeoutMs = 8000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const sep = this.buffer.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const header = this.buffer.subarray(0, sep).toString("ascii");
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        this.buffer = this.buffer.subarray(sep + 4);
        continue;
      }
      const len = Number(m[1]);
      if (this.buffer.length < sep + 4 + len) return;
      const body = this.buffer.subarray(sep + 4, sep + 4 + len).toString("utf8");
      this.buffer = this.buffer.subarray(sep + 4 + len);
      try {
        this.handleMessage(JSON.parse(body) as Record<string, unknown>);
      } catch {
        // Ignore malformed frame
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "textDocument/publishDiagnostics") {
      const params = msg.params as {
        uri?: string;
        diagnostics?: Array<{
          range?: { start?: { line?: number; character?: number } };
          severity?: number;
          message?: string;
          source?: string;
        }>;
      };
      if (params?.uri) {
        const filePath = params.uri.startsWith("file://")
          ? path.relative(this.workspaceDir, decodeURIComponent(new URL(params.uri).pathname))
          : params.uri;
        this.diagnosticsByUri.set(
          params.uri,
          (params.diagnostics ?? []).map((d) => ({
            file: filePath,
            line: (d.range?.start?.line ?? 0) + 1,
            character: (d.range?.start?.character ?? 0) + 1,
            severity: d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "info",
            message: d.message ?? "",
            source: d.source,
          })),
        );
      }
    }
  }

  async syncDocument(relPath: string, text?: string): Promise<string> {
    await this.ensureStarted();
    const abs = path.resolve(this.workspaceDir, relPath);
    const uri = pathToFileURL(abs).toString();
    const content = text ?? (await readFile(abs, "utf8"));
    const ext = path.extname(relPath).toLowerCase();
    const languageId =
      ext === ".ts"
        ? "typescript"
        : ext === ".tsx"
          ? "typescriptreact"
          : ext === ".py"
            ? "python"
            : ext === ".go"
              ? "go"
              : ext === ".rs"
                ? "rust"
                : "javascript";

    const prev = this.openVersions.get(uri);
    if (prev === undefined) {
      this.openVersions.set(uri, 1);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text: content },
      });
    } else {
      const next = prev + 1;
      this.openVersions.set(uri, next);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: next },
        contentChanges: [{ text: content }],
      });
    }
    return uri;
  }

  async getDiagnostics(relPath: string, text?: string): Promise<LspDiagnostic[]> {
    const uri = await this.syncDocument(relPath, text);
    // Give the language server a short window to publish diagnostics
    await new Promise((r) => setTimeout(r, 320));
    return this.diagnosticsByUri.get(uri) ?? [];
  }

  async definition(relPath: string, line1: number, char1: number): Promise<LspLocation[]> {
    const uri = await this.syncDocument(relPath);
    const res = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char1 - 1) },
    });
    const arr = Array.isArray(res) ? res : res ? [res] : [];
    return arr
      .map((loc: { uri?: string; targetUri?: string; range?: { start?: { line?: number; character?: number } }; targetRange?: { start?: { line?: number; character?: number } } }) => {
        const u = loc.uri ?? loc.targetUri;
        const start = loc.range?.start ?? loc.targetRange?.start;
        if (!u) return null;
        return {
          path: path.relative(this.workspaceDir, decodeURIComponent(new URL(u).pathname)),
          line: (start?.line ?? 0) + 1,
          character: (start?.character ?? 0) + 1,
        };
      })
      .filter((x): x is LspLocation => x !== null);
  }

  async hover(relPath: string, line1: number, char1: number): Promise<string> {
    const uri = await this.syncDocument(relPath);
    const res = (await this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char1 - 1) },
    })) as { contents?: string | { value?: string } | Array<string | { value?: string }> } | null;
    if (!res?.contents) return "";
    if (typeof res.contents === "string") return res.contents;
    if (Array.isArray(res.contents)) {
      return res.contents.map((c) => (typeof c === "string" ? c : (c.value ?? ""))).join("\n");
    }
    return res.contents.value ?? "";
  }

  close(): void {
    try {
      this.proc?.kill();
    } catch {
      // Ignore
    }
    this.proc = null;
    this.initialized = false;
  }
}

/**
 * Manages per-language LSP clients for a workspace with graceful fallback to
 * built-in syntax/symbol diagnostics when a language server binary isn't installed yet.
 */
export class LspManager {
  private workspaceDir: string;
  private clients = new Map<string, LspClient>();

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
  }

  setWorkspace(dir: string): void {
    this.closeAll();
    this.workspaceDir = path.resolve(dir);
  }

  private async getClientForFile(relPath: string): Promise<LspClient | null> {
    const ext = path.extname(relPath).toLowerCase();
    let langKey = "";
    let bins: string[] = [];
    let args: string[] = ["--stdio"];

    if ([".ts", ".tsx", ".js", ".jsx", ".mjs"].includes(ext)) {
      langKey = "typescript";
      bins = ["typescript-language-server"];
      args = ["--stdio"];
    } else if (ext === ".py") {
      langKey = "python";
      bins = ["pyright-langserver"];
      args = ["--stdio"];
    } else if (ext === ".go") {
      langKey = "go";
      bins = ["gopls"];
      args = [];
    } else if (ext === ".rs") {
      langKey = "rust";
      bins = ["rust-analyzer"];
      args = [];
    } else {
      return null;
    }

    if (this.clients.has(langKey)) return this.clients.get(langKey)!;
    const bin = await resolveBinary(bins, this.workspaceDir);
    if (!bin) return null;
    const client = new LspClient(this.workspaceDir, bin, args);
    this.clients.set(langKey, client);
    return client;
  }

  async diagnostics(relPath: string, unsavedContent?: string): Promise<{
    engine: "lsp" | "builtin";
    diagnostics: LspDiagnostic[];
  }> {
    try {
      const client = await this.getClientForFile(relPath);
      if (client) {
        const diags = await client.getDiagnostics(relPath, unsavedContent);
        return { engine: "lsp", diagnostics: diags };
      }
    } catch {
      // Fall through to fast built-in diagnostics
    }

    // Fallback: fast built-in syntax checker (handles unsaved JSON/TS/JS too)
    if (unsavedContent !== undefined) {
      const ext = path.extname(relPath).toLowerCase();
      if (ext === ".json") {
        try {
          JSON.parse(unsavedContent);
          return { engine: "builtin", diagnostics: [] };
        } catch (err) {
          return {
            engine: "builtin",
            diagnostics: [
              {
                file: relPath,
                line: 1,
                character: 1,
                severity: "error",
                message: err instanceof Error ? err.message : String(err),
                source: "json-parse",
              },
            ],
          };
        }
      }
      if ([".ts", ".tsx", ".js", ".mjs"].includes(ext) && (globalThis as { Bun?: unknown }).Bun) {
        try {
          const loader = ext === ".tsx" ? "tsx" : ext === ".ts" ? "ts" : "js";
          const transpiler = new (globalThis as unknown as {
            Bun: { Transpiler: new (o: { loader: string }) => { transformSync(c: string): string } };
          }).Bun.Transpiler({ loader });
          transpiler.transformSync(unsavedContent);
          return { engine: "builtin", diagnostics: [] };
        } catch (err) {
          return {
            engine: "builtin",
            diagnostics: [
              {
                file: relPath,
                line: 1,
                character: 1,
                severity: "error",
                message: err instanceof Error ? err.message : String(err),
                source: "bun-transpiler",
              },
            ],
          };
        }
      }
    }

    const report = await runPostEditDiagnostics(this.workspaceDir, relPath);
    if (!report || report.ok) return { engine: "builtin", diagnostics: [] };
    return {
      engine: "builtin",
      diagnostics: [
        {
          file: relPath,
          line: 1,
          character: 1,
          severity: "error",
          message: report.output,
          source: report.checker,
        },
      ],
    };
  }

  async definition(
    relPath: string,
    line1: number,
    char1: number,
    fallbackSymbol?: string,
  ): Promise<{ engine: "lsp" | "builtin"; locations: LspLocation[] }> {
    try {
      const client = await this.getClientForFile(relPath);
      if (client) {
        const locs = await client.definition(relPath, line1, char1);
        if (locs.length > 0) return { engine: "lsp", locations: locs };
      }
    } catch {
      // Fallback
    }
    if (fallbackSymbol) {
      const hits = await findSymbolLocations(this.workspaceDir, fallbackSymbol, "definition");
      return {
        engine: "builtin",
        locations: hits.map((h) => ({ path: h.path, line: h.line, character: 1, text: h.text })),
      };
    }
    return { engine: "builtin", locations: [] };
  }

  closeAll(): void {
    for (const [, c] of this.clients) c.close();
    this.clients.clear();
  }
}
