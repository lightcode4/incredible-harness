import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  AgentHarness,
  AnthropicProvider,
  AutomationEngine,
  CURATED_GGUF_MODELS,
  CheckpointManager,
  ContextManager,
  GeminiProvider,
  LocalGgufProvider,
  LocalProviders,
  McpStdioClient,
  MemoryStore,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  PermissionPresets,
  PromptToolCallingAdapter,
  SessionStore,
  SwarmCoordinator,
  ToolRegistry,
  buildEnrichedSystemPrompt,
  createBuiltinTools,
  createMemoryTools,
  createSubagentTool,
  discoverLocalModelFiles,
  downloadGgufModel,
  estimateTokens,
  generateAiCommitMessage,
  getGitDiff,
  getGitStatus,
  gitCommit,
  loadHarnessConfig,
  loadWorkspaceRules,
  loadWorkspaceSkills,
  probeLocalServers,
  resolveCuratedOrUrl,
  resolveSafePath,
  runWorkspaceCommand,
  type AutomationJob,
  type LLMProvider,
  type McpServerConfig,
} from "../agent/index.ts";
import {
  BenchmarkRunner,
  EvalRunner,
  Graders,
  type EvalCase,
  type EvalSuite,
  type Grader,
} from "../eval/index.ts";

export interface DashboardServerOptions {
  workspaceDir: string;
  port?: number;
  host?: string;
  modelsDirs?: string[];
}

interface PendingApproval {
  resolve: (decision: "allow" | "always" | "deny") => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CustomEvalSpec {
  id: string;
  description?: string;
  prompt: string;
  expectedContains?: string;
  expectedTool?: string;
  expectedFile?: string;
  setupFiles?: Record<string, string>;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".harness", "dist", ".next"]);

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function listWorkspaceFiles(workspaceDir: string, maxDepth = 4): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || results.length >= 400) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(workspaceDir, full);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else results.push(rel);
    }
  }
  await walk(workspaceDir, 0);
  return results;
}

async function loadCustomEvals(workspaceDir: string): Promise<CustomEvalSpec[]> {
  const file = path.join(workspaceDir, ".harness", "evals.json");
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as CustomEvalSpec[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveCustomEvals(workspaceDir: string, specs: CustomEvalSpec[]): Promise<void> {
  const file = path.join(workspaceDir, ".harness", "evals.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(specs, null, 2) + "\n", "utf8");
}

function customSpecToEvalCase(spec: CustomEvalSpec): EvalCase {
  const graders: Grader[] = [];
  if (spec.expectedContains) graders.push(Graders.contains(spec.expectedContains, { ignoreCase: true }));
  if (spec.expectedTool) graders.push(Graders.usedTool(spec.expectedTool));
  if (spec.expectedFile) graders.push(Graders.fileExists(spec.expectedFile));
  if (graders.length === 0) graders.push(Graders.matchesRegex(/\S+/));
  return {
    id: spec.id,
    description: spec.description,
    prompt: spec.prompt,
    setupFiles: spec.setupFiles,
    graders,
  };
}

/**
 * Starts the built-in zero-dependency Mission Control Web Dashboard server:
 * - Warm local GGUF pool + HuggingFace GGUF downloader
 * - Interactive tool approvals + workspace file explorer
 * - Multi-Agent Swarm Board (live SSE)
 * - Visual MCP Server Manager & Custom Eval Builder
 * - Skills, Rules & Persistent Memory explorer
 */
export async function startDashboardServer(options: DashboardServerOptions): Promise<{
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}> {
  const workspaceDir = path.resolve(options.workspaceDir);
  const sessionStore = new SessionStore(path.join(workspaceDir, ".harness", "sessions"));
  const checkpoints = new CheckpointManager(workspaceDir);
  const memoryStore = new MemoryStore(workspaceDir);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;

  let warmGguf: {
    modelPath: string;
    promptTools: boolean;
    provider: LocalGgufProvider;
    loadedAt: number;
  } | null = null;

  const unloadWarmGguf = (): boolean => {
    if (!warmGguf) return false;
    warmGguf.provider.close();
    warmGguf = null;
    return true;
  };

  const pendingApprovals = new Map<string, PendingApproval>();
  const sessionAlwaysAllow = new Map<string, Set<string>>();

  const automations = new AutomationEngine({
    workspaceDir,
    createProvider: () =>
      warmGguf?.provider ??
      new MockProvider([
        { content: "Automation agent check completed cleanly (load a local GGUF or configure a provider for live LLM reviews)." },
      ]),
  });
  await automations.load();

  function resolveChatProvider(body: {
    provider?: string;
    model?: string;
    modelPath?: string;
    baseUrl?: string;
    promptTools?: boolean;
  }): LLMProvider {
    const promptTools = Boolean(body.promptTools);
    const wrap = (p: LLMProvider): LLMProvider =>
      promptTools ? new PromptToolCallingAdapter(p) : p;

    if (body.modelPath) {
      const resolvedPath = path.resolve(body.modelPath);
      if (
        !warmGguf ||
        warmGguf.modelPath !== resolvedPath ||
        warmGguf.promptTools !== promptTools
      ) {
        unloadWarmGguf();
        warmGguf = {
          modelPath: resolvedPath,
          promptTools,
          provider: new LocalGgufProvider({
            modelPath: resolvedPath,
            promptToolCalling: promptTools,
          }),
          loadedAt: Date.now(),
        };
      }
      return warmGguf.provider;
    }

    switch ((body.provider ?? "mock").toLowerCase()) {
      case "ollama":
        return LocalProviders.ollama({
          baseUrl: body.baseUrl,
          defaultModel: body.model,
          promptToolCalling: promptTools,
        });
      case "lmstudio":
        return LocalProviders.lmStudio({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "llamacpp":
        return LocalProviders.llamaCppServer({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "mlx":
        return LocalProviders.mlx({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "vllm":
        return LocalProviders.vllm({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "openai":
        return wrap(new OpenAIProvider({ baseUrl: body.baseUrl, defaultModel: body.model }));
      case "anthropic":
        return wrap(new AnthropicProvider({ baseUrl: body.baseUrl, defaultModel: body.model }));
      case "gemini":
        return wrap(new GeminiProvider({ baseUrl: body.baseUrl, defaultModel: body.model }));
      default:
        return wrap(
          new MockProvider((req, idx) => {
            if (idx === 0) {
              return {
                content: "Inspecting workspace files first...",
                toolCalls: [{ id: "ui_tc_1", name: "list_files", arguments: { maxDepth: 2 } }],
              };
            }
            const userPrompt = req.messages.find((m) => m.role === "user")?.content ?? "";
            return {
              content:
                `### Workspace Summary\n\nInspected your workspace for: \`${userPrompt}\`.\n\n` +
                "- Switch **Provider** to `ollama`, `lmstudio`, `mlx`, or load a downloaded `.gguf` from **Local Model Foundry**.\n" +
                "- Loaded `.gguf` models stay **warm in GPU/RAM** between turns!",
            };
          }),
        );
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);

    try {
      if (req.method === "GET" && url.pathname === "/") {
        const html = await readFile(path.join(import.meta.dirname, "dashboard.html"), "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        sendJson(res, 200, {
          workspaceDir,
          version: "0.3.0",
          warmModel: warmGguf
            ? {
                modelPath: warmGguf.modelPath,
                name: path.basename(warmGguf.modelPath),
                loadedAt: warmGguf.loadedAt,
              }
            : null,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/files") {
        sendJson(res, 200, { files: await listWorkspaceFiles(workspaceDir) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/file") {
        const relPath = url.searchParams.get("path") ?? "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing ?path= query param" });
          return;
        }
        const abs = resolveSafePath(workspaceDir, relPath);
        const info = await stat(abs);
        if (info.size > 512_000) {
          sendJson(res, 413, { error: "File too large to preview (>512 KB)" });
          return;
        }
        sendJson(res, 200, { path: relPath, content: await readFile(abs, "utf8"), size: info.size });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/models") {
        const [servers, files] = await Promise.all([
          probeLocalServers(800),
          discoverLocalModelFiles(options.modelsDirs ?? []),
        ]);
        sendJson(res, 200, {
          servers,
          files,
          catalog: CURATED_GGUF_MODELS,
          warmModel: warmGguf
            ? {
                modelPath: warmGguf.modelPath,
                name: path.basename(warmGguf.modelPath),
                loadedAt: warmGguf.loadedAt,
              }
            : null,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/unload") {
        sendJson(res, 200, { unloaded: unloadWarmGguf() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download") {
        const body = await readJsonBody<{ presetOrUrl: string; filename?: string }>(req);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
        const controller = new AbortController();
        req.on("close", () => controller.abort());

        try {
          const target = resolveCuratedOrUrl(body.presetOrUrl ?? "");
          send({ type: "start", filename: body.filename || target.filename, url: target.url });
          const done = await downloadGgufModel({
            url: target.url,
            filename: body.filename || target.filename,
            signal: controller.signal,
            onProgress: (p) => send({ type: "progress", ...p }),
          });
          send({ type: "done", ...done });
        } catch (err) {
          send({ type: "error", error: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      /* Multi-Agent Swarm Board SSE endpoint */
      if (req.method === "POST" && url.pathname === "/api/swarm") {
        const body = await readJsonBody<{
          goal: string;
          provider?: string;
          model?: string;
          modelPath?: string;
          promptTools?: boolean;
        }>(req);

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);

        try {
          const isMock = !body.modelPath && (!body.provider || body.provider === "mock");
          const sharedProvider = isMock ? null : resolveChatProvider(body);

          const coordinator = new SwarmCoordinator({
            workspaceDir,
            model: body.model || undefined,
            onEvent: (ev) => send(ev),
            createProvider: (worker) => {
              if (sharedProvider) return sharedProvider;
              return new MockProvider((_r, idx) => {
                if (worker.id === "architect") {
                  if (idx === 0) {
                    return {
                      content: "Scanning workspace layout...",
                      toolCalls: [{ id: "a1", name: "list_files", arguments: { maxDepth: 2 } }],
                    };
                  }
                  return {
                    content: `Architecture Plan for "${body.goal}":\n1. Scope interfaces in src/agent/types.ts\n2. Implement isolated module with zero dependencies\n3. Add regression tests in tests/run.ts`,
                  };
                }
                if (worker.id === "scout") {
                  if (idx === 0) {
                    return {
                      content: "Checking key files...",
                      toolCalls: [{ id: "s1", name: "grep", arguments: { pattern: "export class" } }],
                    };
                  }
                  return {
                    content: `Scout Report: Found modular classes across src/agent, src/eval, src/testing, and src/ui. No circular dependencies detected; verify Bun + Node v26 compatibility.`,
                  };
                }
                return {
                  content: `Lead Synthesizer Verdict for "${body.goal}":\n- Combined Architect's 3-step plan with Code Scout's module map.\n- Ready for implementation with auto-checkpoints enabled and dual-runtime test verification.`,
                };
              });
            },
          });

          await coordinator.run(body.goal || "Review architecture and suggest next improvements");
        } catch (err) {
          send({ type: "error", error: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      /* Visual MCP Server Manager */
      if (req.method === "GET" && url.pathname === "/api/mcp") {
        const { config } = await loadHarnessConfig(workspaceDir);
        sendJson(res, 200, { servers: config.mcpServers ?? [] });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp") {
        const serverCfg = await readJsonBody<McpServerConfig>(req);
        if (!serverCfg.name || !serverCfg.command) {
          sendJson(res, 400, { error: "Both name and command are required" });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir);
        const existing = (config.mcpServers ?? []).filter((s) => s.name !== serverCfg.name);
        existing.push(serverCfg);
        const updated = { ...config, mcpServers: existing };
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify(updated, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { servers: existing });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/mcp/")) {
        const name = decodeURIComponent(url.pathname.slice("/api/mcp/".length));
        const { config } = await loadHarnessConfig(workspaceDir);
        const remaining = (config.mcpServers ?? []).filter((s) => s.name !== name);
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify({ ...config, mcpServers: remaining }, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { servers: remaining });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp/test") {
        const serverCfg = await readJsonBody<McpServerConfig>(req);
        const client = new McpStdioClient(serverCfg);
        try {
          await client.connect();
          const tools = await client.loadTools();
          sendJson(res, 200, {
            ok: true,
            tools: tools.map((t) => ({ name: t.name, description: t.description })),
          });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          client.close();
        }
        return;
      }

      /* Skills, Rules & Persistent Memory */
      if (req.method === "GET" && url.pathname === "/api/customizations") {
        const [rules, skills, memories] = await Promise.all([
          loadWorkspaceRules(workspaceDir),
          loadWorkspaceSkills(workspaceDir),
          memoryStore.list(),
        ]);
        sendJson(res, 200, { rules, skills, memories });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/memory") {
        const body = await readJsonBody<{ key: string; value: string; tags?: string[] }>(req);
        if (!body.key || !body.value) {
          sendJson(res, 400, { error: "key and value are required" });
          return;
        }
        const saved = await memoryStore.save(body.key, body.value, body.tags ?? []);
        sendJson(res, 200, { item: saved, memories: await memoryStore.list() });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/memory/")) {
        const key = decodeURIComponent(url.pathname.slice("/api/memory/".length));
        await memoryStore.delete(key);
        sendJson(res, 200, { memories: await memoryStore.list() });
        return;
      }

      /* Custom Eval Builder */
      if (req.method === "GET" && url.pathname === "/api/custom-evals") {
        sendJson(res, 200, { evals: await loadCustomEvals(workspaceDir) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/custom-evals") {
        const spec = await readJsonBody<CustomEvalSpec>(req);
        if (!spec.id || !spec.prompt) {
          sendJson(res, 400, { error: "id and prompt are required" });
          return;
        }
        const list = (await loadCustomEvals(workspaceDir)).filter((e) => e.id !== spec.id);
        list.push(spec);
        await saveCustomEvals(workspaceDir, list);
        sendJson(res, 200, { evals: list });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/custom-evals/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/custom-evals/".length));
        const list = (await loadCustomEvals(workspaceDir)).filter((e) => e.id !== id);
        await saveCustomEvals(workspaceDir, list);
        sendJson(res, 200, { evals: list });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/custom-evals/run") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          modelPath?: string;
          promptTools?: boolean;
        }>(req);
        const specs = await loadCustomEvals(workspaceDir);
        if (specs.length === 0) {
          sendJson(res, 400, { error: "No custom eval cases saved yet." });
          return;
        }
        const cases = specs.map(customSpecToEvalCase);
        const isMock = !body.modelPath && (!body.provider || body.provider === "mock");
        const sharedProvider = isMock ? null : resolveChatProvider(body);

        const runner = new EvalRunner();
        const report = await runner.run({
          name: "custom-workspace-evals",
          cases,
          createAgent: ({ workspaceDir: trialDir, evalCase }) =>
            new AgentHarness({
              provider:
                sharedProvider ??
                new MockProvider([
                  { content: `Mock response for ${evalCase.id}: ${evalCase.prompt}` },
                ]),
              model: body.model || undefined,
              workspaceDir: trialDir,
              permissions: PermissionPresets.allowAll(),
              maxTurns: 6,
            }),
        });
        sendJson(res, 200, report);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/approve") {
        const body = await readJsonBody<{
          approvalId: string;
          decision: "allow" | "always" | "deny";
        }>(req);
        const pending = pendingApprovals.get(body.approvalId);
        if (!pending) {
          sendJson(res, 404, { error: "Approval request expired or not found" });
          return;
        }
        clearTimeout(pending.timer);
        pendingApprovals.delete(body.approvalId);
        pending.resolve(body.decision ?? "deny");
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/sessions") {
        sendJson(res, 200, { sessions: await sessionStore.list() });
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/sessions/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/sessions/".length));
        const messages = await sessionStore.loadMessages(id);
        sendJson(res, 200, {
          sessionId: id,
          messages,
          estimatedTokens: estimateTokens(messages),
        });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/compact")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/compact".length),
        );
        const ctx = new ContextManager({ preserveRecent: 4 });
        ctx.setMessages(await sessionStore.loadMessages(id));
        const info = await ctx.compact(true);
        await sessionStore.saveMessages(id, ctx.getMessages());
        sendJson(res, 200, info);
        return;
      }

      /* Live Git & Terminal Workbench */
      if (req.method === "GET" && url.pathname === "/api/git/status") {
        const [status, unstaged, staged] = await Promise.all([
          getGitStatus(workspaceDir),
          getGitDiff(workspaceDir, false),
          getGitDiff(workspaceDir, true),
        ]);
        sendJson(res, 200, { status, diff: [staged, unstaged].filter(Boolean).join("\n") });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/ai-commit") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          modelPath?: string;
          promptTools?: boolean;
        }>(req);
        const provider =
          !body.modelPath && (!body.provider || body.provider === "mock")
            ? new MockProvider(() => ({ content: "feat: update my-harness workspace modules" }))
            : resolveChatProvider(body);
        const generated = await generateAiCommitMessage(provider, workspaceDir, body.model);
        sendJson(res, 200, generated);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/commit") {
        const body = await readJsonBody<{ message: string; stageAll?: boolean }>(req);
        sendJson(res, 200, await gitCommit(workspaceDir, body.message ?? "", body.stageAll ?? true));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/terminal") {
        const body = await readJsonBody<{ command: string; timeoutMs?: number }>(req);
        if (!body.command?.trim()) {
          sendJson(res, 400, { error: "Command cannot be empty" });
          return;
        }
        sendJson(res, 200, await runWorkspaceCommand(workspaceDir, body.command, body.timeoutMs));
        return;
      }

      /* Automations & File Watcher */
      if (req.method === "GET" && url.pathname === "/api/automations") {
        sendJson(res, 200, {
          jobs: automations.listJobs(),
          history: automations.listHistory(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/automations") {
        const body = await readJsonBody<Omit<AutomationJob, "id" | "createdAt">>(req);
        if (!body.name || !body.trigger || !body.action) {
          sendJson(res, 400, { error: "name, trigger, and action are required" });
          return;
        }
        const job = await automations.addJob({ ...body, enabled: body.enabled ?? true });
        sendJson(res, 200, { job, jobs: automations.listJobs() });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/automations/") &&
        url.pathname.endsWith("/toggle")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/automations/".length, -"/toggle".length),
        );
        const job = await automations.toggleJob(id);
        sendJson(res, 200, { job, jobs: automations.listJobs() });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/automations/") &&
        url.pathname.endsWith("/run")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/automations/".length, -"/run".length),
        );
        const record = await automations.runJob(id, "manual");
        sendJson(res, 200, { record, history: automations.listHistory() });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/automations/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/automations/".length));
        await automations.deleteJob(id);
        sendJson(res, 200, { jobs: automations.listJobs() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/checkpoints") {
        const list = await checkpoints.list();
        const diffs = list[0] ? await checkpoints.diff(list[0].id) : [];
        sendJson(res, 200, { checkpoints: list, latestDiff: diffs });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/undo") {
        const body = await readJsonBody<{ checkpointId?: string }>(req);
        sendJson(res, 200, await checkpoints.restore(body.checkpointId));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/eval") {
        const mod = (await import("../../examples/eval-suite.ts")) as { default: EvalSuite };
        sendJson(res, 200, await new EvalRunner().run(mod.default, { trials: 1, concurrency: 2 }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/benchmark") {
        const mod = (await import("../../examples/benchmark-matrix.ts")) as {
          benchmarkCases: Parameters<BenchmarkRunner["run"]>[1];
          benchmarkTargets: Parameters<BenchmarkRunner["run"]>[2];
        };
        sendJson(
          res,
          200,
          await new BenchmarkRunner().run("local-vs-frontier", mod.benchmarkCases, mod.benchmarkTargets),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = await readJsonBody<{
          prompt: string;
          sessionId?: string;
          provider?: string;
          model?: string;
          modelPath?: string;
          baseUrl?: string;
          promptTools?: boolean;
          approvalMode?: "readonly" | "ask" | "allow";
          readOnly?: boolean;
        }>(req);

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        const sendEvent = (event: unknown): void => {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        };

        const sessionId = body.sessionId || `deck_${randomUUID().slice(0, 6)}`;
        const mode = body.approvalMode ?? (body.readOnly ? "readonly" : "ask");

        let permissions: PermissionEngine;
        if (mode === "allow") {
          permissions = PermissionPresets.allowAll();
        } else if (mode === "readonly") {
          permissions = PermissionPresets.readOnly();
        } else {
          const alwaysSet = sessionAlwaysAllow.get(sessionId) ?? new Set<string>();
          sessionAlwaysAllow.set(sessionId, alwaysSet);
          permissions = new PermissionEngine({
            defaultAction: "ask",
            allowReadOnly: true,
            prompter: async (permReq) => {
              if (alwaysSet.has(permReq.toolName)) return true;
              const approvalId = `apr_${randomUUID().slice(0, 8)}`;
              sendEvent({ type: "approval_request", approvalId, request: permReq });

              const decision = await new Promise<"allow" | "always" | "deny">((resolve) => {
                const timer = setTimeout(() => {
                  pendingApprovals.delete(approvalId);
                  resolve("deny");
                }, 120_000);
                pendingApprovals.set(approvalId, { resolve, timer });
              });

              if (decision === "always") {
                alwaysSet.add(permReq.toolName);
                return true;
              }
              return decision === "allow";
            },
          });
        }

        try {
          const provider = resolveChatProvider(body);
          if (warmGguf) {
            sendEvent({
              type: "warm_model",
              modelPath: warmGguf.modelPath,
              name: path.basename(warmGguf.modelPath),
            });
          }

          const tools = new ToolRegistry()
            .registerAll(createBuiltinTools())
            .registerAll(createMemoryTools(memoryStore));
          tools.register(
            createSubagentTool({ parentTools: tools, createProvider: () => provider }),
          );

          const enriched = await buildEnrichedSystemPrompt(
            "You are a precise, capable AI assistant running inside my-harness Mission Control.",
            workspaceDir,
          );

          const harness = new AgentHarness({
            provider,
            model: body.model || undefined,
            systemPrompt: enriched.systemPrompt,
            workspaceDir,
            tools,
            sessionStore,
            sessionId,
            checkpoints,
            permissions,
          });
          if (body.sessionId) await harness.resume();

          for await (const ev of harness.stream(body.prompt)) {
            sendEvent(ev);
          }
        } catch (err) {
          sendEvent({
            type: "error",
            turn: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          res.end();
        }
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const actualUrl = `http://${host}:${actualPort}`;

  const closeAll = (): Promise<void> => {
    automations.stopAll();
    unloadWarmGguf();
    for (const [, p] of pendingApprovals) {
      clearTimeout(p.timer);
      p.resolve("deny");
    }
    pendingApprovals.clear();
    return new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  };

  process.once("SIGINT", () => {
    unloadWarmGguf();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    unloadWarmGguf();
    process.exit(0);
  });

  return { url: actualUrl, server, close: closeAll };
}
