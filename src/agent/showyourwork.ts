import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveSafePath } from "./tools/builtins.ts";
import { detectMediaItemFromPath } from "./tools/media.ts";
import { compileTypst, resolveTypstBinary } from "./typst-runtime.ts";
import type { ToolDefinition } from "./types.ts";

export interface ShowYourWorkRule {
  id: string;
  name?: string;
  script?: string;
  command?: string;
  inputs: string[];
  outputs: string[];
  cache?: boolean;
}

export interface ShowYourWorkConfig {
  version?: string;
  title: string;
  author?: string;
  manuscript?: string;
  outputPdf?: string;
  engine?: "typst" | "markdown" | "latex" | "auto";
  datasets?: Array<{ name: string; doi?: string; url?: string; destination: string }>;
  rules: ShowYourWorkRule[];
}

export interface ProvenanceStepRecord {
  id: string;
  name: string;
  command: string;
  script?: string;
  scriptHash?: string;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
  combinedHash: string;
  gitCommit: string | null;
  gitBranch: string | null;
  gitDirty: boolean;
  ranAt: number;
  durationMs: number;
  cached: boolean;
  model?: string;
}

export interface ProvenanceManifest {
  schema: "lightcode4-showyourwork-v1";
  title: string;
  updatedAt: number;
  gitCommit: string | null;
  gitBranch: string | null;
  gitDirty: boolean;
  steps: Record<string, ProvenanceStepRecord>;
  outputsIndex: Record<string, { stepId: string; sha256: string; updatedAt: number }>;
}

export interface ShowYourWorkStepOutcome {
  id: string;
  name: string;
  status: "cached" | "executed" | "failed";
  durationMs: number;
  outputs: string[];
  combinedHash: string;
  error?: string;
}

export interface ShowYourWorkBuildResult {
  ok: boolean;
  title: string;
  gitCommit: string | null;
  gitBranch: string | null;
  steps: ShowYourWorkStepOutcome[];
  executedCount: number;
  cachedCount: number;
  failedCount: number;
  mermaidDag: string;
  manuscriptOutput?: string;
  provenancePath: string;
  error?: string;
}

export interface ProvenanceCheckItem {
  output: string;
  stepId: string;
  status: "verified" | "stale" | "missing";
  reason: string;
  recordedHash: string;
  currentHash?: string;
  gitCommit: string | null;
  script?: string;
}

export interface ProvenanceVerificationReport {
  ok: boolean;
  verifiedCount: number;
  staleCount: number;
  missingCount: number;
  gitCommit: string | null;
  items: ProvenanceCheckItem[];
}

function execShellQuick(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 180_000,
  windowsVerbatimArguments = false,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: process.env, windowsVerbatimArguments }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : err ? 1 : 0;
      resolve({
        ok: !err,
        stdout: String(stdout || ""),
        stderr: String(stderr || (err ? err.message : "")),
        code,
      });
    });
  });
}

function runCommandString(command: string, cwd: string, timeoutMs = 180_000) {
  if (process.platform === "win32") {
    // windowsVerbatimArguments: pass the "/c <command>" line to cmd.exe verbatim.
    // Without it, Node re-quotes the command string and cmd.exe mis-parses the
    // inner quotes in e.g. `node "src/scripts/build.mjs"`, so the step fails.
    return execShellQuick("cmd.exe", ["/d", "/s", "/c", command], cwd, timeoutMs, true);
  }
  return execShellQuick("/bin/sh", ["-lc", command], cwd, timeoutMs);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(absPath: string): Promise<string | null> {
  try {
    const buf = await readFile(absPath);
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

function sha256String(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

async function readGitProvenance(workspaceDir: string): Promise<{
  gitCommit: string | null;
  gitBranch: string | null;
  gitDirty: boolean;
}> {
  const [sha, br, st] = await Promise.all([
    execShellQuick("git", ["rev-parse", "--short=10", "HEAD"], workspaceDir, 4000),
    execShellQuick("git", ["rev-parse", "--abbrev-ref", "HEAD"], workspaceDir, 4000),
    execShellQuick("git", ["status", "--porcelain"], workspaceDir, 4000),
  ]);
  return {
    gitCommit: sha.ok ? sha.stdout.trim() || null : null,
    gitBranch: br.ok ? br.stdout.trim() || null : null,
    gitDirty: st.ok ? st.stdout.trim().length > 0 : false,
  };
}

function parseYamlInlineList(val: string): string[] {
  const trimmed = val.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function unquote(v: string): string {
  return v.trim().replace(/^['"]|['"]$/g, "");
}

/**
 * Parses `showyourwork.yml` (clean zero-dependency parser supporting JSON or standard YAML
 * with top-level metadata + `rules:` list of `{ id, name, script, command, inputs, outputs, cache }`).
 */
export function parseShowYourWorkConfig(raw: string): ShowYourWorkConfig {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Partial<ShowYourWorkConfig>;
    return {
      version: parsed.version ?? "1",
      title: parsed.title || "Reproducible Report",
      author: parsed.author,
      manuscript: parsed.manuscript,
      outputPdf: parsed.outputPdf,
      engine: parsed.engine ?? "auto",
      datasets: Array.isArray(parsed.datasets) ? parsed.datasets : [],
      rules: Array.isArray(parsed.rules)
        ? parsed.rules.map((r, i) => ({
            id: r.id || `step_${i + 1}`,
            name: r.name,
            script: r.script,
            command: r.command,
            inputs: Array.isArray(r.inputs) ? r.inputs.map(String) : [],
            outputs: Array.isArray(r.outputs) ? r.outputs.map(String) : [],
            cache: r.cache !== false,
          }))
        : [],
    };
  }

  const cfg: ShowYourWorkConfig = {
    version: "1",
    title: "Reproducible Report",
    engine: "auto",
    datasets: [],
    rules: [],
  };

  let inRules = false;
  let curRule: ShowYourWorkRule | null = null;
  let curListKey: "inputs" | "outputs" | null = null;

  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();

    if (indent === 0) {
      inRules = false;
      curRule = null;
      curListKey = null;
      const m = content.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!m) continue;
      const [, key, val] = m;
      if (key === "rules") {
        inRules = true;
      } else if (key === "title") {
        cfg.title = unquote(val || cfg.title);
      } else if (key === "author") {
        cfg.author = unquote(val || "");
      } else if (key === "manuscript") {
        cfg.manuscript = unquote(val || "");
      } else if (key === "output_pdf" || key === "outputPdf") {
        cfg.outputPdf = unquote(val || "");
      } else if (key === "engine") {
        const eng = unquote(val || "auto");
        if (eng === "typst" || eng === "markdown" || eng === "latex" || eng === "auto") cfg.engine = eng;
      } else if (key === "version") {
        cfg.version = unquote(val || "1");
      }
      continue;
    }

    if (!inRules) continue;

    if (content.startsWith("- ") && indent <= 4) {
      curListKey = null;
      curRule = { id: `step_${cfg.rules.length + 1}`, inputs: [], outputs: [], cache: true };
      cfg.rules.push(curRule);
      const rest = content.slice(2).trim();
      const kv = rest.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (kv) {
        applyRuleField(curRule, kv[1]!, kv[2]!);
      }
      continue;
    }

    if (curRule && content.startsWith("- ") && curListKey) {
      curRule[curListKey].push(unquote(content.slice(2)));
      continue;
    }

    if (curRule) {
      const kv = content.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (kv) {
        const [, k, v] = kv;
        if ((k === "inputs" || k === "outputs") && !(v ?? "").trim()) {
          curListKey = k;
        } else {
          curListKey = null;
          applyRuleField(curRule, k!, v ?? "");
        }
      }
    }
  }

  return cfg;
}

function applyRuleField(rule: ShowYourWorkRule, key: string, val: string): void {
  if (key === "id") rule.id = unquote(val);
  else if (key === "name") rule.name = unquote(val);
  else if (key === "script") rule.script = unquote(val);
  else if (key === "command") rule.command = unquote(val);
  else if (key === "cache") rule.cache = unquote(val).toLowerCase() !== "false";
  else if (key === "inputs") rule.inputs = parseYamlInlineList(val);
  else if (key === "outputs") rule.outputs = parseYamlInlineList(val);
}

export async function loadShowYourWorkConfig(workspaceDir: string): Promise<{
  config: ShowYourWorkConfig;
  configPath: string;
} | null> {
  const root = path.resolve(workspaceDir);
  for (const name of ["showyourwork.yml", "showyourwork.yaml", "showyourwork.json"]) {
    const abs = path.join(root, name);
    if (await fileExists(abs)) {
      const raw = await readFile(abs, "utf8");
      return { config: parseShowYourWorkConfig(raw), configPath: abs };
    }
  }
  return null;
}

/**
 * Resolves topological DAG execution order across `rules` using `outputs -> inputs` edges.
 * Throws cleanly if a dependency cycle exists.
 */
export function resolveDagOrder(rules: ShowYourWorkRule[]): {
  ordered: ShowYourWorkRule[];
  edges: Array<{ from: string; to: string; artifact: string }>;
} {
  const producerByOutput = new Map<string, string>();
  const byId = new Map<string, ShowYourWorkRule>();
  for (const r of rules) {
    byId.set(r.id, r);
    for (const out of r.outputs) {
      producerByOutput.set(out.replaceAll("\\", "/"), r.id);
    }
  }

  const deps = new Map<string, Set<string>>();
  const edges: Array<{ from: string; to: string; artifact: string }> = [];
  for (const r of rules) {
    deps.set(r.id, new Set());
    for (const inp of r.inputs) {
      const norm = inp.replaceAll("\\", "/");
      const prod = producerByOutput.get(norm);
      if (prod && prod !== r.id) {
        deps.get(r.id)!.add(prod);
        edges.push({ from: prod, to: r.id, artifact: norm });
      }
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: ShowYourWorkRule[] = [];

  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Dependency cycle detected in showyourwork.yml involving rule "${id}"`);
    visiting.add(id);
    for (const depId of deps.get(id) ?? []) {
      visit(depId);
    }
    visiting.delete(id);
    visited.add(id);
    const rule = byId.get(id);
    if (rule) ordered.push(rule);
  };

  for (const r of rules) visit(r.id);
  return { ordered, edges };
}

export function buildMermaidDag(
  rules: ShowYourWorkRule[],
  edges: Array<{ from: string; to: string; artifact: string }>,
  statuses?: Map<string, ShowYourWorkStepOutcome["status"]>,
): string {
  const lines = ["flowchart LR"];
  for (const r of rules) {
    const st = statuses?.get(r.id);
    const badge = st === "cached" ? " [CACHED]" : st === "executed" ? " [BUILT]" : st === "failed" ? " [FAILED]" : "";
    const label = `${r.name || r.id}${badge}`.replace(/"/g, "'");
    lines.push(`  ${r.id.replace(/[^a-zA-Z0-9_]/g, "_")}["${label}"]`);
  }
  for (const e of edges) {
    const fromId = e.from.replace(/[^a-zA-Z0-9_]/g, "_");
    const toId = e.to.replace(/[^a-zA-Z0-9_]/g, "_");
    lines.push(`  ${fromId} -->|"${path.posix.basename(e.artifact)}"| ${toId}`);
  }
  return lines.join("\n");
}

function buildRuleCommand(rule: ShowYourWorkRule): string {
  if (rule.command?.trim()) return rule.command.trim();
  if (!rule.script) throw new Error(`Rule "${rule.id}" must specify either 'command' or 'script'.`);
  const ext = path.extname(rule.script).toLowerCase();
  if (ext === ".py") return `python3 "${rule.script}"`;
  if (ext === ".ts" || ext === ".mts") return `bun run "${rule.script}"`;
  if (ext === ".js" || ext === ".mjs") return `node "${rule.script}"`;
  if (ext === ".sh") return `sh "${rule.script}"`;
  return `"${rule.script}"`;
}

async function computeRuleFingerprint(
  workspaceDir: string,
  rule: ShowYourWorkRule,
  command: string,
): Promise<{
  scriptHash?: string;
  inputHashes: Record<string, string>;
  combinedHash: string;
}> {
  const inputHashes: Record<string, string> = {};
  for (const inp of rule.inputs.slice().sort()) {
    const abs = resolveSafePath(workspaceDir, inp);
    const h = await sha256File(abs);
    inputHashes[inp] = h ?? "MISSING";
  }
  let scriptHash: string | undefined;
  if (rule.script) {
    const absScript = resolveSafePath(workspaceDir, rule.script);
    scriptHash = (await sha256File(absScript)) ?? undefined;
  }
  const combinedHash = sha256String(
    JSON.stringify({
      id: rule.id,
      command,
      script: rule.script ?? null,
      scriptHash: scriptHash ?? null,
      inputs: inputHashes,
      outputs: rule.outputs.slice().sort(),
    }),
  );
  return { scriptHash, inputHashes, combinedHash };
}

export async function loadProvenanceManifest(workspaceDir: string): Promise<ProvenanceManifest | null> {
  const abs = path.join(path.resolve(workspaceDir), ".harness", "provenance.json");
  try {
    const raw = await readFile(abs, "utf8");
    return JSON.parse(raw) as ProvenanceManifest;
  } catch {
    return null;
  }
}

async function saveProvenanceManifest(workspaceDir: string, manifest: ProvenanceManifest): Promise<string> {
  const abs = path.join(path.resolve(workspaceDir), ".harness", "provenance.json");
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return ".harness/provenance.json";
}

/**
 * Executes a `showyourwork.yml` reproducible DAG pipeline with SHA-256 content-addressed
 * caching, cryptographic provenance tracking, and optional Typst/Markdown report compilation.
 */
export async function runShowYourWorkBuild(options: {
  workspaceDir: string;
  force?: boolean;
  modelLabel?: string;
}): Promise<ShowYourWorkBuildResult> {
  const root = path.resolve(options.workspaceDir);
  const loaded = await loadShowYourWorkConfig(root);
  if (!loaded) {
    throw new Error("No showyourwork.yml found in workspace. Run `syw_init` first to create a reproducible pipeline.");
  }
  const { config } = loaded;
  const { ordered, edges } = resolveDagOrder(config.rules);
  const git = await readGitProvenance(root);
  const prevManifest = await loadProvenanceManifest(root);

  const manifest: ProvenanceManifest = {
    schema: "lightcode4-showyourwork-v1",
    title: config.title,
    updatedAt: Date.now(),
    gitCommit: git.gitCommit,
    gitBranch: git.gitBranch,
    gitDirty: git.gitDirty,
    steps: { ...(prevManifest?.steps ?? {}) },
    outputsIndex: { ...(prevManifest?.outputsIndex ?? {}) },
  };

  const outcomes: ShowYourWorkStepOutcome[] = [];
  const statusMap = new Map<string, ShowYourWorkStepOutcome["status"]>();
  let executedCount = 0;
  let cachedCount = 0;
  let failedCount = 0;
  let firstErr: string | undefined;

  for (const rule of ordered) {
    const cmd = buildRuleCommand(rule);
    const { scriptHash, inputHashes, combinedHash } = await computeRuleFingerprint(root, rule, cmd);
    const prev = prevManifest?.steps?.[rule.id];

    // Check if cache is valid: hash matches AND every output file still matches its recorded SHA-256
    let canUseCache = !options.force && rule.cache !== false && prev?.combinedHash === combinedHash && rule.outputs.length > 0;
    if (canUseCache && prev) {
      for (const outRel of rule.outputs) {
        const absOut = resolveSafePath(root, outRel);
        const curOutHash = await sha256File(absOut);
        if (!curOutHash || curOutHash !== prev.outputs[outRel]) {
          canUseCache = false;
          break;
        }
      }
    }

    if (canUseCache && prev) {
      cachedCount++;
      statusMap.set(rule.id, "cached");
      outcomes.push({
        id: rule.id,
        name: rule.name || rule.id,
        status: "cached",
        durationMs: 0,
        outputs: rule.outputs,
        combinedHash,
      });
      manifest.steps[rule.id] = { ...prev, cached: true };
      continue;
    }

    const t0 = Date.now();
    // Ensure output parent directories exist before running script
    for (const outRel of rule.outputs) {
      const absOut = resolveSafePath(root, outRel);
      await mkdir(path.dirname(absOut), { recursive: true });
    }
    const res = await runCommandString(cmd, root);
    const durationMs = Date.now() - t0;

    if (!res.ok) {
      failedCount++;
      statusMap.set(rule.id, "failed");
      firstErr = `Rule "${rule.id}" failed (code ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 800)}`;
      outcomes.push({
        id: rule.id,
        name: rule.name || rule.id,
        status: "failed",
        durationMs,
        outputs: rule.outputs,
        combinedHash,
        error: firstErr,
      });
      break;
    }

    const outputHashes: Record<string, string> = {};
    for (const outRel of rule.outputs) {
      const absOut = resolveSafePath(root, outRel);
      const h = await sha256File(absOut);
      if (h) {
        outputHashes[outRel] = h;
        manifest.outputsIndex[outRel] = { stepId: rule.id, sha256: h, updatedAt: Date.now() };
      }
    }

    executedCount++;
    statusMap.set(rule.id, "executed");
    manifest.steps[rule.id] = {
      id: rule.id,
      name: rule.name || rule.id,
      command: cmd,
      script: rule.script,
      scriptHash,
      inputs: inputHashes,
      outputs: outputHashes,
      combinedHash,
      gitCommit: git.gitCommit,
      gitBranch: git.gitBranch,
      gitDirty: git.gitDirty,
      ranAt: Date.now(),
      durationMs,
      cached: false,
      model: options.modelLabel,
    };
    outcomes.push({
      id: rule.id,
      name: rule.name || rule.id,
      status: "executed",
      durationMs,
      outputs: rule.outputs,
      combinedHash,
    });
  }

  // Optional manuscript compilation with provenance badge stamping
  let manuscriptOutput: string | undefined;
  if (failedCount === 0 && config.manuscript) {
    const absMs = resolveSafePath(root, config.manuscript);
    if (await fileExists(absMs)) {
      if (config.manuscript.endsWith(".typ")) {
        const typst = await resolveTypstBinary();
        if (typst.binaryPath) {
          const outPdfRel = config.outputPdf || config.manuscript.replace(/\.typ$/, ".pdf");
          const outPdfAbs = resolveSafePath(root, outPdfRel);
          const compiled = await compileTypst({
            inputPath: absMs,
            outputPath: outPdfAbs,
            format: "pdf",
            workspaceDir: root,
          });
          if (compiled.ok) manuscriptOutput = outPdfRel;
        }
      } else if (config.manuscript.endsWith(".md")) {
        const mdRaw = await readFile(absMs, "utf8");
        const badgeBlock = [
          "",
          "---",
          `> **ShowYourWork Provenance** · commit \`${git.gitCommit || "uncommitted"}\` · branch \`${git.gitBranch || "local"}\` · ${ordered.length} pipeline step(s) (${cachedCount} cached, ${executedCount} rebuilt) · manifest \`.harness/provenance.json\``,
        ].join("\n");
        const outRel = config.outputPdf || config.manuscript.replace(/\.md$/, ".built.md");
        const outAbs = resolveSafePath(root, outRel);
        await mkdir(path.dirname(outAbs), { recursive: true });
        await writeFile(outAbs, mdRaw.trimEnd() + "\n" + badgeBlock + "\n", "utf8");
        manuscriptOutput = outRel;
      }
    }
  }

  const provenancePath = await saveProvenanceManifest(root, manifest);
  const mermaidDag = buildMermaidDag(ordered, edges, statusMap);

  return {
    ok: failedCount === 0,
    title: config.title,
    gitCommit: git.gitCommit,
    gitBranch: git.gitBranch,
    steps: outcomes,
    executedCount,
    cachedCount,
    failedCount,
    mermaidDag,
    manuscriptOutput,
    provenancePath,
    error: firstErr,
  };
}

/**
 * Verifies every recorded ShowYourWork output against current source script, input, and
 * output file SHA-256 hashes — flagging `"verified"`, `"stale"`, or `"missing"`.
 */
export async function verifyShowYourWorkProvenance(
  workspaceDir: string,
  targetPath?: string,
): Promise<ProvenanceVerificationReport> {
  const root = path.resolve(workspaceDir);
  const manifest = await loadProvenanceManifest(root);
  const loaded = await loadShowYourWorkConfig(root);
  if (!manifest) {
    return {
      ok: false,
      verifiedCount: 0,
      staleCount: 0,
      missingCount: 0,
      gitCommit: null,
      items: [],
    };
  }

  const ruleMap = new Map<string, ShowYourWorkRule>();
  for (const r of loaded?.config.rules ?? []) ruleMap.set(r.id, r);

  const items: ProvenanceCheckItem[] = [];
  let verifiedCount = 0;
  let staleCount = 0;
  let missingCount = 0;

  const entries = Object.entries(manifest.outputsIndex).filter(([outRel]) =>
    targetPath ? outRel === targetPath.replaceAll("\\", "/") : true,
  );

  for (const [outRel, rec] of entries) {
    const step = manifest.steps[rec.stepId];
    const absOut = resolveSafePath(root, outRel);
    const curHash = await sha256File(absOut);
    if (!curHash) {
      missingCount++;
      items.push({
        output: outRel,
        stepId: rec.stepId,
        status: "missing",
        reason: "Output file no longer exists on disk.",
        recordedHash: rec.sha256,
        gitCommit: step?.gitCommit ?? manifest.gitCommit,
        script: step?.script,
      });
      continue;
    }
    if (curHash !== rec.sha256) {
      staleCount++;
      items.push({
        output: outRel,
        stepId: rec.stepId,
        status: "stale",
        reason: "Output file was modified manually after the last pipeline build.",
        recordedHash: rec.sha256,
        currentHash: curHash,
        gitCommit: step?.gitCommit ?? manifest.gitCommit,
        script: step?.script,
      });
      continue;
    }
    const rule = ruleMap.get(rec.stepId);
    if (rule && step) {
      const cmd = buildRuleCommand(rule);
      const fp = await computeRuleFingerprint(root, rule, cmd);
      if (fp.combinedHash !== step.combinedHash) {
        staleCount++;
        items.push({
          output: outRel,
          stepId: rec.stepId,
          status: "stale",
          reason: "Upstream script or input file changed since this output was built.",
          recordedHash: rec.sha256,
          currentHash: curHash,
          gitCommit: step.gitCommit,
          script: step.script,
        });
        continue;
      }
    }
    verifiedCount++;
    items.push({
      output: outRel,
      stepId: rec.stepId,
      status: "verified",
      reason: "Output, script, and all upstream input SHA-256 hashes match.",
      recordedHash: rec.sha256,
      currentHash: curHash,
      gitCommit: step?.gitCommit ?? manifest.gitCommit,
      script: step?.script,
    });
  }

  return {
    ok: staleCount === 0 && missingCount === 0 && verifiedCount > 0,
    verifiedCount,
    staleCount,
    missingCount,
    gitCommit: manifest.gitCommit,
    items,
  };
}

/**
 * Scaffolds a ready-to-run ShowYourWork reproducible pipeline in the workspace.
 */
export async function initShowYourWorkProject(
  workspaceDir: string,
  options?: { title?: string; engine?: "typst" | "markdown" },
): Promise<{ files: string[]; configPath: string }> {
  const root = path.resolve(workspaceDir);
  const title = options?.title?.trim() || "Reproducible Analysis Report";
  const engine = options?.engine ?? "markdown";
  const created: string[] = [];

  await mkdir(path.join(root, "src", "scripts"), { recursive: true });
  await mkdir(path.join(root, "src", "data"), { recursive: true });
  await mkdir(path.join(root, "src", "figures"), { recursive: true });

  const dataPath = path.join(root, "src", "data", "metrics.json");
  if (!(await fileExists(dataPath))) {
    await writeFile(
      dataPath,
      JSON.stringify(
        {
          benchmark: "LightCode4 Reproducible Demo",
          points: [
            { label: "Baseline", latencyMs: 142 },
            { label: "Cached", latencyMs: 38 },
          ],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    created.push("src/data/metrics.json");
  }

  const scriptPath = path.join(root, "src", "scripts", "build_summary.mjs");
  if (!(await fileExists(scriptPath))) {
    await writeFile(
      scriptPath,
      `import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const raw = JSON.parse(readFileSync("src/data/metrics.json", "utf8"));
const speedup = (raw.points[0].latencyMs / Math.max(1, raw.points[1].latencyMs)).toFixed(2);
mkdirSync("src/figures", { recursive: true });
const svg = \`<svg xmlns="http://www.w3.org/2000/svg" width="520" height="180" viewBox="0 0 520 180">
  <rect width="520" height="180" rx="12" fill="#141418"/>
  <text x="24" y="34" fill="#ececec" font-family="system-ui" font-size="15" font-weight="600">\${raw.benchmark}</text>
  <text x="24" y="64" fill="#9ca3af" font-family="monospace" font-size="12">Baseline: \${raw.points[0].latencyMs}ms  ->  Cached: \${raw.points[1].latencyMs}ms (\${speedup}x faster)</text>
  <rect x="24" y="88" width="420" height="22" rx="6" fill="#374151"/>
  <rect x="24" y="122" width="\${Math.round(420 * (raw.points[1].latencyMs / raw.points[0].latencyMs))}" height="22" rx="6" fill="#60a5fa"/>
</svg>\`;
writeFileSync(path.join("src", "figures", "latency.svg"), svg, "utf8");
writeFileSync(path.join("src", "figures", "summary.json"), JSON.stringify({ speedup: Number(speedup), points: raw.points }, null, 2) + "\\n", "utf8");
console.log("Generated src/figures/latency.svg (" + speedup + "x speedup)");
`,
      "utf8",
    );
    created.push("src/scripts/build_summary.mjs");
  }

  const manuscriptRel = engine === "typst" ? "src/report.typ" : "src/report.md";
  const manuscriptAbs = path.join(root, manuscriptRel);
  if (!(await fileExists(manuscriptAbs))) {
    const body =
      engine === "typst"
        ? `= ${title}\n\nGenerated reproducibly via LightCode4 ShowYourWork + Typst.\n\n#figure(\n  image("figures/latency.svg", width: 90%),\n  caption: [Latency comparison generated by \`src/scripts/build_summary.mjs\`.],\n)\n`
        : `# ${title}\n\nGenerated reproducibly via LightCode⁴ ShowYourWork.\n\n![Latency comparison](src/figures/latency.svg)\n`;
    await writeFile(manuscriptAbs, body, "utf8");
    created.push(manuscriptRel);
  }

  const cfgPath = path.join(root, "showyourwork.yml");
  if (!(await fileExists(cfgPath))) {
    const yml = [
      `version: "1"`,
      `title: "${title.replace(/"/g, "'")}"`,
      `engine: "${engine}"`,
      `manuscript: "${manuscriptRel}"`,
      `rules:`,
      `  - id: build_figures`,
      `    name: Generate latency chart & summary`,
      `    script: src/scripts/build_summary.mjs`,
      `    inputs: [src/data/metrics.json]`,
      `    outputs: [src/figures/latency.svg, src/figures/summary.json]`,
      `    cache: true`,
      ``,
    ].join("\n");
    await writeFile(cfgPath, yml, "utf8");
    created.push("showyourwork.yml");
  }

  return { files: created, configPath: "showyourwork.yml" };
}

/**
 * Packages a self-contained reproducible `.tar.gz` bundle (showyourwork.yml, src/, and
 * `.harness/provenance.json`) so any colleague or CI runner can verify & reproduce results.
 */
export async function createShowYourWorkTarball(
  workspaceDir: string,
  outRelPath = ".harness/showyourwork-bundle.tar.gz",
): Promise<{ path: string; sizeBytes: number; included: string[] }> {
  const root = path.resolve(workspaceDir);
  const outAbs = resolveSafePath(root, outRelPath);
  await mkdir(path.dirname(outAbs), { recursive: true });

  const candidates = ["showyourwork.yml", "showyourwork.yaml", "showyourwork.json", "src", ".harness/provenance.json"];
  const included: string[] = [];
  for (const c of candidates) {
    if (await fileExists(path.join(root, c))) included.push(c);
  }
  if (!included.length) {
    throw new Error("Nothing to archive — run `syw_init` and `syw_build` first.");
  }

  const res = await execShellQuick("tar", ["-czf", outAbs, ...included], root, 120_000);
  if (!res.ok) {
    throw new Error(`tarball creation failed: ${res.stderr}`);
  }
  const st = await stat(outAbs);
  return {
    path: path.relative(root, outAbs).replaceAll("\\", "/"),
    sizeBytes: st.size,
    included,
  };
}

/**
 * Built-in ShowYourWork tools (`syw_init`, `syw_build`, `syw_provenance`, `syw_tarball`).
 */
export function createShowYourWorkTools(): ToolDefinition[] {
  const sywInitTool: ToolDefinition<{ title?: string; engine?: "typst" | "markdown" }> = {
    name: "syw_init",
    description:
      "Scaffold a ShowYourWork reproducible workflow (showyourwork.yml, src/data/, src/scripts/, and Typst/Markdown report) with SHA-256 DAG caching and provenance tracking.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Title of the reproducible report/paper." },
        engine: { type: "string", enum: ["markdown", "typst"], description: "Report engine (default: markdown; use typst for publication-grade PDFs)." },
      },
    },
    async execute(args, ctx) {
      const res = await initShowYourWorkProject(ctx.workspaceDir, args);
      return {
        content: `Initialized ShowYourWork pipeline (${res.configPath}). Created: ${res.files.join(", ") || "already initialized"}. Run \`syw_build\` to execute the DAG.`,
        metadata: res,
      };
    },
  };

  const sywBuildTool: ToolDefinition<{ force?: boolean }> = {
    name: "syw_build",
    description:
      "Execute the workspace showyourwork.yml DAG pipeline with SHA-256 content-addressed caching, cryptographic provenance manifest (.harness/provenance.json), Mermaid DAG visualization, and Typst/Markdown report compilation.",
    parameters: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "Force re-running all DAG steps ignoring SHA-256 cache." },
      },
    },
    async execute(args, ctx) {
      const res = await runShowYourWorkBuild({ workspaceDir: ctx.workspaceDir, force: Boolean(args.force) });
      // Auto-emit newly produced visual figures/media inline
      for (const s of res.steps) {
        if (s.status !== "failed") {
          for (const outRel of s.outputs) {
            const item = await detectMediaItemFromPath(ctx.workspaceDir, outRel, { allowedDirs: ctx.allowedDirs }).catch(() => null);
            if (item) ctx.emit?.({ type: "media_output", item });
          }
        }
      }
      const summary = [
        `**ShowYourWork Build ${res.ok ? "Succeeded" : "Failed"}** — ${res.title} (${res.executedCount} rebuilt, ${res.cachedCount} cached, ${res.failedCount} failed${res.gitCommit ? ` · commit \`${res.gitCommit}\`` : ""})`,
        res.manuscriptOutput ? `Report: \`${res.manuscriptOutput}\`` : "",
        `Provenance manifest: \`${res.provenancePath}\``,
        "",
        "```mermaid",
        res.mermaidDag,
        "```",
        res.error ? `\nError: ${res.error}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return { content: summary, isError: !res.ok, metadata: { build: res } };
    },
  };

  const sywProvenanceTool: ToolDefinition<{ path?: string }> = {
    name: "syw_provenance",
    description:
      "Verify cryptographic ShowYourWork provenance for all pipeline outputs (or a specific file), reporting verified, stale (upstream script/input changed), or missing status.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional specific output path to verify." },
      },
    },
    async execute(args, ctx) {
      const rep = await verifyShowYourWorkProvenance(ctx.workspaceDir, args.path);
      return {
        content: JSON.stringify(rep, null, 2),
        metadata: { provenance: rep },
      };
    },
  };

  const sywTarballTool: ToolDefinition<{ outputPath?: string }> = {
    name: "syw_tarball",
    description:
      "Package a self-contained ShowYourWork reproducible .tar.gz bundle containing showyourwork.yml, src/, and .harness/provenance.json.",
    parameters: {
      type: "object",
      properties: {
        outputPath: { type: "string", description: "Output archive path (default: .harness/showyourwork-bundle.tar.gz)." },
      },
    },
    async execute(args, ctx) {
      const res = await createShowYourWorkTarball(ctx.workspaceDir, args.outputPath);
      return {
        content: `Packaged reproducible ShowYourWork archive -> ${res.path} (${Math.round(res.sizeBytes / 1024)} KB, included: ${res.included.join(", ")}).`,
        metadata: res,
      };
    },
  };

  return [
    sywInitTool as ToolDefinition,
    sywBuildTool as ToolDefinition,
    sywProvenanceTool as ToolDefinition,
    sywTarballTool as ToolDefinition,
  ];
}
