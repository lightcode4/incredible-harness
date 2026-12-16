import { execFile } from "node:child_process";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionStore } from "./session.ts";
import type { ProjectStore } from "./projects.ts";
import type { ChangeJournalStore, MemoryLedgerStore } from "./intelligence-stores.ts";
import { searchCrossChatGrouped } from "./intelligence-stores.ts";
import type { AdrStore } from "./power-wave2.ts";

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/* ============================================================================
 * 13. Event Triggers (File Change, Git Commit, Incoming Webhook/Message)
 * ============================================================================ */

export type EventTriggerKind = "file_change" | "git_commit" | "message";

export interface EventTriggerRule {
  id: string;
  name: string;
  kind: EventTriggerKind;
  pattern: string; // glob/substring for file_change, branch/keyword for git_commit or message
  prompt: string;
  enabled: boolean;
  fireCount: number;
  lastFiredAt?: number;
  lastEvent?: string;
  createdAt: number;
}

export class EventTriggerEngine {
  private readonly filePath: string;
  private readonly workspaceDir: string;
  private readonly onFire?: (trigger: EventTriggerRule, detail: string) => void;
  private watcher: FSWatcher | null = null;
  private gitTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeadHash = "";
  private debounce = new Map<string, number>();

  constructor(
    workspaceDir: string,
    onFire?: (trigger: EventTriggerRule, detail: string) => void,
  ) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath = path.join(this.workspaceDir, ".harness", "event-triggers.json");
    this.onFire = onFire;
  }

  async list(): Promise<EventTriggerRule[]> {
    return readJson<EventTriggerRule[]>(this.filePath, []);
  }

  async save(input: {
    id?: string;
    name: string;
    kind: EventTriggerKind;
    pattern: string;
    prompt: string;
    enabled?: boolean;
  }): Promise<EventTriggerRule> {
    const all = await this.list();
    const existing = input.id ? all.find((t) => t.id === input.id) : undefined;
    if (existing) {
      existing.name = input.name.trim();
      existing.kind = input.kind;
      existing.pattern = input.pattern.trim();
      existing.prompt = input.prompt.trim();
      if (typeof input.enabled === "boolean") existing.enabled = input.enabled;
      await writeJson(this.filePath, all);
      return existing;
    }
    const rule: EventTriggerRule = {
      id: makeId("trg"),
      name: input.name.trim() || "Event Trigger",
      kind: input.kind,
      pattern: input.pattern.trim() || "*",
      prompt: input.prompt.trim(),
      enabled: input.enabled !== false,
      fireCount: 0,
      createdAt: Date.now(),
    };
    all.unshift(rule);
    await writeJson(this.filePath, all);
    return rule;
  }

  async remove(id: string): Promise<boolean> {
    const all = await this.list();
    const next = all.filter((t) => t.id !== id);
    if (next.length === all.length) return false;
    await writeJson(this.filePath, next);
    return true;
  }

  async fireMatching(kind: EventTriggerKind, detail: string): Promise<EventTriggerRule[]> {
    const all = await this.list();
    const fired: EventTriggerRule[] = [];
    const lowDetail = detail.toLowerCase();
    const now = Date.now();
    for (const rule of all) {
      if (!rule.enabled || rule.kind !== kind) continue;
      const pat = rule.pattern.trim().toLowerCase();
      const matches = !pat || pat === "*" || lowDetail.includes(pat);
      if (!matches) continue;
      const prevAt = this.debounce.get(rule.id) || 0;
      if (now - prevAt < 1200) continue;
      this.debounce.set(rule.id, now);
      rule.fireCount += 1;
      rule.lastFiredAt = now;
      rule.lastEvent = detail.slice(0, 180);
      fired.push(rule);
      this.onFire?.(rule, detail);
    }
    if (fired.length > 0) await writeJson(this.filePath, all);
    return fired;
  }

  startWatchers(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.workspaceDir, { recursive: false }, (_ev, filename) => {
        if (!filename || filename.startsWith(".")) return;
        void this.fireMatching("file_change", String(filename)).catch(() => {});
      });
    } catch {
      // Optional OS watcher
    }
    this.gitTimer = setInterval(async () => {
      try {
        const head = await readFile(path.join(this.workspaceDir, ".git", "HEAD"), "utf8");
        const trimmed = head.trim();
        let hash = trimmed;
        if (trimmed.startsWith("ref: ")) {
          const refPath = path.join(this.workspaceDir, ".git", trimmed.slice(5).trim());
          hash = (await readFile(refPath, "utf8")).trim();
        }
        if (this.lastHeadHash && hash && hash !== this.lastHeadHash) {
          await this.fireMatching("git_commit", `New commit ${hash.slice(0, 8)}`);
        }
        if (hash) this.lastHeadHash = hash;
      } catch {
        // Not a git repo
      }
    }, 8000);
    if (typeof this.gitTimer.unref === "function") this.gitTimer.unref();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.gitTimer) clearInterval(this.gitTimer);
    this.gitTimer = null;
  }
}

/* ============================================================================
 * 14. Replayable Macros (Record & 1-Click Replay Command Sequences)
 * ============================================================================ */

export interface MacroStep {
  kind: "shell" | "prompt";
  command?: string;
  prompt?: string;
  label?: string;
}

export interface SavedMacro {
  id: string;
  name: string;
  description: string;
  playbookId?: string;
  steps: MacroStep[];
  runCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface MacroRunStepResult {
  index: number;
  label: string;
  kind: MacroStep["kind"];
  ok: boolean;
  output: string;
  durationMs: number;
}

export class MacroStore {
  private readonly filePath: string;
  private readonly workspaceDir: string;

  constructor(workspaceDir: string, filePath?: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath = path.join(this.workspaceDir, ".harness", "macros.json");
    if (filePath) this.filePath = filePath;
  }

  async list(): Promise<SavedMacro[]> {
    const all = await readJson<SavedMacro[]>(this.filePath, []);
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async save(input: {
    id?: string;
    name: string;
    description?: string;
    playbookId?: string;
    steps: MacroStep[];
  }): Promise<SavedMacro> {
    const name = input.name.trim();
    if (!name) throw new Error("Macro name is required.");
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      throw new Error("Macro needs at least one step.");
    }
    const all = await this.list();
    const now = Date.now();
    const existing = input.id ? all.find((m) => m.id === input.id) : undefined;
    if (existing) {
      existing.name = name;
      existing.description = (input.description ?? existing.description).trim();
      existing.playbookId = input.playbookId;
      existing.steps = input.steps;
      existing.updatedAt = now;
      await writeJson(this.filePath, all);
      return existing;
    }
    const macro: SavedMacro = {
      id: makeId("mac"),
      name,
      description: (input.description || "").trim(),
      playbookId: input.playbookId,
      steps: input.steps,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    all.unshift(macro);
    await writeJson(this.filePath, all);
    return macro;
  }

  async remove(id: string): Promise<boolean> {
    const all = await this.list();
    const next = all.filter((m) => m.id !== id);
    if (next.length === all.length) return false;
    await writeJson(this.filePath, next);
    return true;
  }

  async replay(
    id: string,
    overrideCwd?: string,
  ): Promise<{ ok: boolean; macro?: SavedMacro; results: MacroRunStepResult[]; error?: string }> {
    const all = await this.list();
    const macro = all.find((m) => m.id === id);
    if (!macro) return { ok: false, results: [], error: "Macro not found." };
    const cwd = overrideCwd ? path.resolve(overrideCwd) : this.workspaceDir;
    const results: MacroRunStepResult[] = [];
    let allOk = true;

    for (let i = 0; i < macro.steps.length; i++) {
      const step = macro.steps[i]!;
      const started = Date.now();
      if (step.kind === "shell" && step.command) {
        const isWin = process.platform === "win32";
        // /bin/zsh isn't present on many Linux hosts (CI runners included);
        // prefer the user's shell or bash, falling back to POSIX sh so macros
        // run anywhere. Only login-capable shells (bash/zsh) get `-l`.
        const nixShell =
          process.env.SHELL && existsSync(process.env.SHELL)
            ? process.env.SHELL
            : existsSync("/bin/bash")
              ? "/bin/bash"
              : "/bin/sh";
        const shellCmd = isWin ? process.env.ComSpec || "cmd.exe" : nixShell;
        const shellArgs = isWin
          ? ["/d", "/s", "/c", step.command!]
          : /\/(ba|z)sh$/.test(nixShell)
            ? ["-lc", step.command!]
            : ["-c", step.command!];
        const res = await new Promise<{ ok: boolean; out: string }>((resolve) => {
          execFile(
            shellCmd,
            shellArgs,
            { cwd, timeout: 25_000, maxBuffer: 512 * 1024 },
            (err, stdout, stderr) => {
              resolve({
                ok: !err,
                out: `${String(stdout || "")}${stderr ? `\n${stderr}` : ""}`.trim().slice(0, 4000),
              });
            },
          );
        });
        if (!res.ok) allOk = false;
        results.push({
          index: i,
          label: step.label || step.command,
          kind: "shell",
          ok: res.ok,
          output: res.out || (res.ok ? "(exit 0)" : "(failed)"),
          durationMs: Date.now() - started,
        });
      } else {
        results.push({
          index: i,
          label: step.label || step.prompt || "Prompt step",
          kind: "prompt",
          ok: true,
          output: step.prompt || "",
          durationMs: Date.now() - started,
        });
      }
    }

    macro.runCount += 1;
    macro.updatedAt = Date.now();
    await writeJson(this.filePath, all);
    return { ok: allOk, macro, results };
  }
}

/* ============================================================================
 * 15. Cross-Session Decision Recall (Automatic Pre-Turn Reference Surfacing)
 * ============================================================================ */

export interface RecalledDecisionRef {
  source: "adr" | "memory" | "session";
  text: string;
  sessionId?: string;
  sessionTitle?: string;
  projectName?: string;
}

export async function recallPriorDecisions(
  query: string,
  deps: {
    sessionStore: SessionStore;
    projectStore: ProjectStore;
    memoryLedger: MemoryLedgerStore;
    adrStore: AdrStore;
    excludeSessionId?: string;
    projectId?: string;
  },
): Promise<RecalledDecisionRef[]> {
  const clean = query.trim();
  if (clean.length < 8) return [];
  const keywords = clean
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
    .slice(0, 5);
  if (keywords.length === 0) return [];

  const refs: RecalledDecisionRef[] = [];
  const seen = new Set<string>();
  const pushRef = (r: RecalledDecisionRef) => {
    const k = r.text.toLowerCase().slice(0, 80);
    if (seen.has(k)) return;
    seen.add(k);
    refs.push(r);
  };

  // 1. Check ADRs
  const adrs = await deps.adrStore.list(deps.projectId);
  for (const a of adrs) {
    const hay = `${a.title} ${a.decision}`.toLowerCase();
    if (keywords.some((kw) => hay.includes(kw))) {
      pushRef({
        source: "adr",
        text: `ADR-${String(a.number).padStart(3, "0")}: ${a.title}`,
        sessionId: a.sessionId,
        sessionTitle: a.sessionTitle,
      });
    }
  }

  // 2. Check Memory Ledger
  const facts = await deps.memoryLedger.list({ projectId: deps.projectId });
  for (const f of facts) {
    const hay = f.fact.toLowerCase();
    if (keywords.some((kw) => hay.includes(kw))) {
      pushRef({
        source: "memory",
        text: f.fact,
        sessionId: f.sourceSessionId,
        sessionTitle: f.sourceSessionTitle,
      });
    }
  }

  // 3. Check prior chat sessions
  const cross = await searchCrossChatGrouped(
    deps.sessionStore,
    deps.projectStore,
    keywords.join(" "),
    { projectId: deps.projectId, maxHits: 12 },
  );
  for (const d of cross.decisions) {
    if (deps.excludeSessionId && d.sessionId === deps.excludeSessionId) continue;
    pushRef({
      source: "session",
      text: d.text,
      sessionId: d.sessionId,
      sessionTitle: d.sessionTitle,
      projectName: d.projectName,
    });
  }

  return refs.slice(0, 5);
}

const STOP_WORDS = new Set([
  "this", "that", "with", "from", "have", "what", "when", "where", "which",
  "about", "would", "could", "should", "there", "their", "please", "make",
  "into", "your", "just", "some", "more", "then", "than", "also", "need",
]);

/* ============================================================================
 * 16. Third-Party Panel & Tool Extension SDK (.harness/extensions/)
 * ============================================================================ */

export interface ExtensionPanelDef {
  id: string;
  title: string;
  html: string;
}

export interface ExtensionCommandDef {
  name: string; // e.g. "/deploy-check"
  description: string;
  prompt: string;
}

export interface LoadedExtension {
  id: string;
  name: string;
  version: string;
  description: string;
  sourcePath: string;
  panels: ExtensionPanelDef[];
  commands: ExtensionCommandDef[];
  tools: Array<{ name: string; description: string; command: string }>;
}

export async function loadWorkspaceExtensions(workspaceDir: string): Promise<LoadedExtension[]> {
  const extDir = path.join(path.resolve(workspaceDir), ".harness", "extensions");
  let entries;
  try {
    entries = await readdir(extDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const loaded: LoadedExtension[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isFile() || !e.name.endsWith(".json")) continue;
    const abs = path.join(extDir, e.name);
    try {
      const raw = JSON.parse(await readFile(abs, "utf8")) as Partial<LoadedExtension>;
      if (!raw.name) continue;
      loaded.push({
        id: raw.id || path.basename(e.name, ".json"),
        name: String(raw.name),
        version: String(raw.version || "1.0.0"),
        description: String(raw.description || ""),
        sourcePath: path.relative(path.resolve(workspaceDir), abs),
        panels: Array.isArray(raw.panels) ? raw.panels.slice(0, 4) : [],
        commands: Array.isArray(raw.commands) ? raw.commands.slice(0, 10) : [],
        tools: Array.isArray(raw.tools) ? raw.tools.slice(0, 10) : [],
      });
    } catch {
      // Ignore malformed extension manifests
    }
  }
  return loaded;
}

export async function scaffoldSampleExtension(
  workspaceDir: string,
  name: string,
): Promise<LoadedExtension> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "custom-panel";
  const extDir = path.join(path.resolve(workspaceDir), ".harness", "extensions");
  await mkdir(extDir, { recursive: true });
  const filePath = path.join(extDir, `${slug}.json`);
  const manifest = {
    id: slug,
    name: name.trim() || "Custom Panel",
    version: "1.0.0",
    description: "Custom LightCode4 extension panel & slash command dropped into .harness/extensions/",
    panels: [
      {
        id: `${slug}-panel`,
        title: name.trim() || "Custom Panel",
        html: `<div style="font-size:12.5px;line-height:1.5"><strong>${name.trim() || "Custom Panel"}</strong><p style="opacity:.75;margin:6px 0 0">Loaded from <code>.harness/extensions/${slug}.json</code>. Edit this file to customize your panel HTML, slash commands, and tools.</p></div>`,
      },
    ],
    commands: [
      {
        name: `/${slug}`,
        description: `Run ${name.trim() || slug} extension workflow`,
        prompt: `Run the ${name.trim() || slug} checklist on the current workspace and summarize results.`,
      },
    ],
    tools: [],
  };
  await writeFile(filePath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { ...manifest, sourcePath: path.relative(path.resolve(workspaceDir), filePath) };
}

/* ============================================================================
 * 17. Portable Session Bundle (Export & Offline Replay Import)
 * ============================================================================ */

export interface PortableSessionBundle {
  format: "lightcode4-session-bundle-v1";
  exportedAt: string;
  sessionId: string;
  title: string;
  projectId?: string;
  messages: unknown[];
  journalEntries: unknown[];
  adrs: unknown[];
  referencedFiles: Array<{ path: string; content: string }>;
}

export async function exportPortableSessionBundle(input: {
  workspaceDir: string;
  sessionId: string;
  sessionStore: SessionStore;
  changeJournal: ChangeJournalStore;
  adrStore: AdrStore;
}): Promise<PortableSessionBundle> {
  const ws = path.resolve(input.workspaceDir);
  const [messages, allSessions, journalEntries, allAdrs] = await Promise.all([
    input.sessionStore.loadMessages(input.sessionId),
    input.sessionStore.list(),
    input.changeJournal.list(input.sessionId),
    input.adrStore.list(),
  ]);
  const meta = allSessions.find((s) => s.sessionId === input.sessionId);
  const adrs = allAdrs.filter((a) => a.sessionId === input.sessionId);

  // Collect referenced workspace files from journal entries & @mentions
  const filePaths = new Set<string>();
  for (const j of journalEntries) {
    for (const f of j.files || []) filePaths.add(f.path);
  }
  const referencedFiles: Array<{ path: string; content: string }> = [];
  for (const rel of Array.from(filePaths).slice(0, 20)) {
    const abs = path.resolve(ws, rel);
    if (abs !== ws && !abs.startsWith(ws + path.sep)) continue;
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile() || st.size > 120_000) continue;
    const content = await readFile(abs, "utf8").catch(() => "");
    referencedFiles.push({ path: rel, content });
  }

  return {
    format: "lightcode4-session-bundle-v1",
    exportedAt: new Date().toISOString(),
    sessionId: input.sessionId,
    title: meta?.title || input.sessionId,
    projectId: meta?.projectId,
    messages,
    journalEntries,
    adrs,
    referencedFiles,
  };
}

/**
 * CLI/file wrapper around {@link exportPortableSessionBundle}: builds the JSON
 * bundle and writes it to disk. Defaults to `lightcode4-session-<id>.json` in
 * the workspace; pass `outPath` to choose the destination.
 */
export async function writePortableSessionBundle(input: {
  workspaceDir: string;
  sessionId: string;
  sessionStore: SessionStore;
  changeJournal: ChangeJournalStore;
  adrStore: AdrStore;
  outPath?: string;
}): Promise<{ path: string; messageCount: number; bundle: PortableSessionBundle }> {
  const bundle = await exportPortableSessionBundle(input);
  const safeId = input.sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  const outPath = input.outPath
    ? path.resolve(input.outPath)
    : path.resolve(input.workspaceDir, `lightcode4-session-${safeId}.json`);
  await writeFile(outPath, JSON.stringify(bundle, null, 2), "utf8");
  return { path: outPath, messageCount: bundle.messages.length, bundle };
}

export async function importPortableSessionBundle(
  bundle: PortableSessionBundle,
  sessionStore: SessionStore,
): Promise<{ ok: boolean; sessionId: string; messageCount: number }> {
  if (bundle?.format !== "lightcode4-session-bundle-v1" || !Array.isArray(bundle.messages)) {
    throw new Error("Invalid LightCode4 session bundle format.");
  }
  const newId = `imported_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await sessionStore.saveMessages(newId, bundle.messages as never[]);
  await sessionStore.updateMeta(newId, {
    title: `${bundle.title || "Imported Session"} (Bundle)`,
    projectId: bundle.projectId,
  });
  return { ok: true, sessionId: newId, messageCount: bundle.messages.length };
}

/* ============================================================================
 * 18. Companion Surface HTML (Phone / Tablet / TV Remote Status & Approvals)
 * ============================================================================ */

export function renderCompanionHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>LightCode⁴ Companion</title>
<style>
  :root { color-scheme: dark; --bg:#141416; --card:#1d1d21; --border:rgba(255,255,255,.1); --text:#f3f3f2; --muted:#9a9aa2; --accent:#dfbd69; --green:#34d399; --red:#f87171; }
  * { box-sizing: border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif; background:var(--bg); color:var(--text); padding:16px; max-width:760px; margin-inline:auto; }
  header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding-bottom:14px; border-bottom:1px solid var(--border); margin-bottom:16px; }
  h1 { margin:0; font-size:18px; letter-spacing:-0.02em; }
  .pill { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:99px; background:var(--card); border:1px solid var(--border); font-size:12px; color:var(--muted); }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--green); }
  .sec { font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:18px 0 8px; font-weight:600; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:12px 14px; margin-bottom:10px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
  .btn { border:1px solid var(--border); background:rgba(255,255,255,.06); color:var(--text); border-radius:9px; padding:7px 12px; font-size:13px; font-weight:500; cursor:pointer; }
  .btn.ok { background:rgba(52,211,153,.16); border-color:rgba(52,211,153,.4); color:var(--green); }
  .btn.bad { background:rgba(248,113,113,.16); border-color:rgba(248,113,113,.4); color:var(--red); }
  pre { margin:8px 0 0; padding:8px 10px; border-radius:8px; background:#0f0f12; overflow-x:auto; font-size:12px; color:#d4d4d8; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>LightCode<sup>4</sup> Companion</h1>
      <div style="font-size:12px;color:var(--muted)" id="wsName">Connecting…</div>
    </div>
    <span class="pill"><span class="dot" id="liveDot"></span><span id="liveTxt">Live</span></span>
  </header>

  <div class="sec">Pending Approvals (<span id="apCount">0</span>)</div>
  <div id="approvalsList"></div>

  <div class="sec">Active Runs (<span id="runCount">0</span>)</div>
  <div id="runsList"></div>

  <div class="sec">Recent Sessions</div>
  <div id="sessionsList"></div>

<script>
const esc = s => String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
async function decide(id, decision) {
  await fetch("/api/approve", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ approvalId:id, decision }) });
  refresh();
}
async function stopRun(sid) {
  await fetch("/api/chat/stop", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ sessionId:sid }) });
  refresh();
}
async function refresh() {
  try {
    const d = await fetch("/api/companion/state").then(r => r.json());
    document.getElementById("wsName").textContent = (d.workspaceName || "Workspace") + " · " + (d.branch || "main");
    document.getElementById("apCount").textContent = String((d.pendingApprovals || []).length);
    document.getElementById("runCount").textContent = String((d.activeRuns || []).length);
    document.getElementById("approvalsList").innerHTML = (d.pendingApprovals || []).map(a =>
      '<div class="card"><div class="row"><strong>' + esc(a.title) + '</strong><div style="display:flex;gap:8px">' +
      '<button class="btn ok" onclick="decide(' + JSON.stringify(a.approvalId) + ',\\'allow\\')">Allow</button>' +
      '<button class="btn bad" onclick="decide(' + JSON.stringify(a.approvalId) + ',\\'deny\\')">Deny</button></div></div>' +
      (a.detail ? '<pre>' + esc(a.detail) + '</pre>' : '') + '</div>'
    ).join("") || '<div class="card" style="color:var(--muted);font-size:13px">No pending approvals.</div>';
    document.getElementById("runsList").innerHTML = (d.activeRuns || []).map(sid =>
      '<div class="card"><div class="row"><span>Running: <strong>' + esc(sid) + '</strong></span>' +
      '<button class="btn bad" onclick="stopRun(' + JSON.stringify(sid) + ')">Stop</button></div></div>'
    ).join("") || '<div class="card" style="color:var(--muted);font-size:13px">Idle — no active agent runs.</div>';
    document.getElementById("sessionsList").innerHTML = (d.sessions || []).slice(0, 12).map(s =>
      '<div class="card"><div class="row"><strong>' + esc(s.title || s.sessionId) + '</strong><span style="font-size:11.5px;color:var(--muted)">' + new Date(s.updatedAt).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"}) + '</span></div></div>'
    ).join("") || '<div class="card" style="color:var(--muted);font-size:13px">No sessions yet.</div>';
    document.getElementById("liveTxt").textContent = "Synced " + new Date().toLocaleTimeString([], {hour:"numeric",minute:"2-digit",second:"2-digit"});
  } catch {
    document.getElementById("liveTxt").textContent = "Reconnecting…";
  }
}
refresh();
setInterval(refresh, 2200);
</script>
</body>
</html>`;
}
