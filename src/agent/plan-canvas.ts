import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export type PlanBlockKind =
  | "heading"
  | "checklist"
  | "list"
  | "code"
  | "blockquote"
  | "table"
  | "paragraph";

export interface PlanBlock {
  id: string;
  index: number;
  kind: PlanBlockKind;
  level?: number;
  language?: string;
  checked?: boolean;
  startLine: number;
  endLine: number;
  text: string;
  snippet: string;
}

export type PlanAnnotationKind = "change" | "question" | "remove" | "approve";

export interface PlanCanvasAnnotation {
  id: string;
  blockId: string;
  startLine: number;
  endLine: number;
  quote: string;
  kind: PlanAnnotationKind;
  comment: string;
  createdAt: string;
}

export type PlanVerdictStatus = "pending" | "approve" | "request_changes" | "reject";

export interface PlanCanvasVerdict {
  verdict: PlanVerdictStatus;
  summary?: string;
  annotations: PlanCanvasAnnotation[];
  submittedAt: string;
  formattedPrompt: string;
}

export interface PlanCanvasRecord {
  id: string;
  title: string;
  markdown: string;
  planPath: string;
  blocks: PlanBlock[];
  annotations: PlanCanvasAnnotation[];
  status: PlanVerdictStatus;
  lastVerdict?: PlanCanvasVerdict;
  createdAt: string;
  updatedAt: string;
}

export interface PlanCanvasSummary {
  id: string;
  title: string;
  status: PlanVerdictStatus;
  blockCount: number;
  annotationCount: number;
  planPath: string;
  updatedAt: string;
}

function makeSnippet(text: string, maxLen = 88): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

/**
 * Deterministically parses a Markdown implementation plan into individually
 * addressable, clickable blocks with exact 1-based line ranges.
 */
export function parsePlanBlocks(markdown: string): PlanBlock[] {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const blocks: PlanBlock[] = [];
  let i = 0;

  const pushBlock = (
    kind: PlanBlockKind,
    startLine: number,
    endLine: number,
    text: string,
    extra: Partial<PlanBlock> = {},
  ) => {
    const clean = text.trimEnd();
    if (!clean.trim()) return;
    const index = blocks.length;
    blocks.push({
      id: `b${index + 1}`,
      index,
      kind,
      startLine,
      endLine,
      text: clean,
      snippet: makeSnippet(clean),
      ...extra,
    });
  };

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([a-zA-Z0-9_+-]*)/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const language = fenceMatch[2] || undefined;
      const start = i + 1;
      const buf = [line];
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        buf.push(cur);
        if (cur.trim().startsWith(fence) && cur.trim().length >= fence.length) {
          i++;
          break;
        }
        i++;
      }
      pushBlock("code", start, i, buf.join("\n"), { language });
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      pushBlock("heading", i + 1, i + 1, headingMatch[2]!.trim(), { level: headingMatch[1]!.length });
      i++;
      continue;
    }

    // Checklist item (- [ ] / - [x]) — individually addressable for pointing!
    const chkMatch = trimmed.match(/^[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (chkMatch) {
      pushBlock("checklist", i + 1, i + 1, chkMatch[2]!.trim(), { checked: chkMatch[1]!.toLowerCase() === "x" });
      i++;
      continue;
    }

    // Individual bullet or numbered step — each step is its own clickable block
    const listMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
    if (listMatch) {
      const start = i + 1;
      const buf = [trimmed];
      i++;
      // Include indented continuation lines belonging to this step
      while (i < lines.length && /^\s{2,}\S/.test(lines[i] ?? "") && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i] ?? "")) {
        buf.push(lines[i]!.trim());
        i++;
      }
      pushBlock("list", start, i, buf.join("\n"));
      continue;
    }

    // Markdown table
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const start = i + 1;
      const buf = [line];
      i++;
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
        buf.push(lines[i]!);
        i++;
      }
      pushBlock("table", start, i, buf.join("\n"));
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const start = i + 1;
      const buf = [trimmed.replace(/^>\s?/, "")];
      i++;
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        buf.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i++;
      }
      pushBlock("blockquote", start, i, buf.join("\n"));
      continue;
    }

    // Paragraph
    const start = i + 1;
    const buf = [line];
    i++;
    while (i < lines.length) {
      const nxt = (lines[i] ?? "").trim();
      if (
        !nxt ||
        /^(`{3,}|~{3,})/.test(nxt) ||
        /^#{1,6}\s+/.test(nxt) ||
        /^(?:[-*+]|\d+\.)\s+/.test(nxt) ||
        nxt.startsWith(">") ||
        (nxt.startsWith("|") && nxt.endsWith("|"))
      ) {
        break;
      }
      buf.push(lines[i]!);
      i++;
    }
    pushBlock("paragraph", start, i, buf.join("\n"));
  }

  return blocks;
}

export function formatPlanReviewPrompt(input: {
  title: string;
  verdict: PlanVerdictStatus;
  summary?: string;
  annotations: PlanCanvasAnnotation[];
}): string {
  const header =
    input.verdict === "approve"
      ? `Plan Canvas Verdict: APPROVE & EXECUTE ("${input.title}")`
      : input.verdict === "reject"
        ? `Plan Canvas Verdict: REJECT PLAN ("${input.title}")`
        : `Plan Canvas Verdict: REQUEST CHANGES ("${input.title}")`;

  const lines: string[] = [header];
  if (input.summary?.trim()) {
    lines.push("", `Overall note: ${input.summary.trim()}`);
  }
  if (input.annotations.length > 0) {
    lines.push("", `Pinpointed block annotations (${input.annotations.length}):`);
    input.annotations.forEach((a, idx) => {
      const lineTag = a.startLine === a.endLine ? `L${a.startLine}` : `L${a.startLine}-L${a.endLine}`;
      lines.push(
        `${idx + 1}. [${a.kind.toUpperCase()} · ${a.blockId} · ${lineTag} · "${a.quote}"] -> ${a.comment}`,
      );
    });
  }
  if (input.verdict === "approve") {
    lines.push("", "Proceed to execute this plan step by step and verify each change.");
  } else if (input.verdict === "request_changes") {
    lines.push("", "Revise ONLY the annotated sections cleanly, preserve unannotated steps, and present the updated plan for review.");
  }
  return lines.join("\n");
}

function slugifyPlanId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  const stamp = Date.now().toString(36).slice(-5);
  return `${base || "plan"}-${stamp}`;
}

function inferPlanTitle(markdown: string, fallback = "Implementation Plan"): string {
  const m = String(markdown || "").match(/^#\s+(.+)$/m);
  if (m && m[1]?.trim()) return m[1].trim().slice(0, 90);
  const firstLine = String(markdown || "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return firstLine ? firstLine.replace(/^#+\s*/, "").slice(0, 72) : fallback;
}

export class PlanCanvasStore {
  private readonly plansDir: string;

  constructor(workspaceDir: string) {
    this.plansDir = path.join(path.resolve(workspaceDir), ".harness", "plans");
  }

  private safeId(id: string): string {
    return id.replace(/[^a-zA-Z0-9._-]/g, "");
  }

  private mdPath(id: string): string {
    return path.join(this.plansDir, `${this.safeId(id)}.plan.md`);
  }

  private metaPath(id: string): string {
    return path.join(this.plansDir, `${this.safeId(id)}.review.json`);
  }

  async create(input: { title?: string; markdown: string; id?: string }): Promise<PlanCanvasRecord> {
    const markdown = String(input.markdown || "").trim();
    if (!markdown) throw new Error("Plan markdown cannot be empty.");
    const title = (input.title || "").trim() || inferPlanTitle(markdown);
    const id = input.id ? this.safeId(input.id) : slugifyPlanId(title);
    const now = new Date().toISOString();
    const blocks = parsePlanBlocks(markdown);
    const planPath = this.mdPath(id);

    const record: PlanCanvasRecord = {
      id,
      title,
      markdown,
      planPath,
      blocks,
      annotations: [],
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    await mkdir(this.plansDir, { recursive: true });
    await writeFile(planPath, `${markdown}\n`, "utf8");
    await writeFile(this.metaPath(id), JSON.stringify(record, null, 2), "utf8");
    return record;
  }

  async get(id: string): Promise<PlanCanvasRecord | null> {
    const clean = this.safeId(id);
    if (!clean) return null;
    try {
      const raw = await readFile(this.metaPath(clean), "utf8");
      const rec = JSON.parse(raw) as PlanCanvasRecord;
      // Refresh markdown from .plan.md if edited on disk
      try {
        const diskMd = await readFile(this.mdPath(clean), "utf8");
        if (diskMd.trim() && diskMd.trim() !== rec.markdown.trim()) {
          rec.markdown = diskMd.trim();
          rec.blocks = parsePlanBlocks(rec.markdown);
        }
      } catch {}
      return rec;
    } catch {
      try {
        const diskMd = await readFile(this.mdPath(clean), "utf8");
        const blocks = parsePlanBlocks(diskMd);
        const now = new Date().toISOString();
        return {
          id: clean,
          title: inferPlanTitle(diskMd, clean),
          markdown: diskMd.trim(),
          planPath: this.mdPath(clean),
          blocks,
          annotations: [],
          status: "pending",
          createdAt: now,
          updatedAt: now,
        };
      } catch {
        return null;
      }
    }
  }

  async list(): Promise<PlanCanvasSummary[]> {
    let files: string[];
    try {
      files = await readdir(this.plansDir);
    } catch {
      return [];
    }
    const ids = new Set<string>();
    for (const f of files) {
      if (f.endsWith(".review.json")) ids.add(f.slice(0, -".review.json".length));
      else if (f.endsWith(".plan.md")) ids.add(f.slice(0, -".plan.md".length));
    }
    const out: PlanCanvasSummary[] = [];
    for (const id of ids) {
      const rec = await this.get(id);
      if (!rec) continue;
      out.push({
        id: rec.id,
        title: rec.title,
        status: rec.status,
        blockCount: rec.blocks.length,
        annotationCount: rec.annotations.length,
        planPath: rec.planPath,
        updatedAt: rec.updatedAt,
      });
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  async addAnnotation(
    id: string,
    input: { blockId: string; kind: PlanAnnotationKind; comment: string },
  ): Promise<PlanCanvasRecord> {
    const rec = await this.get(id);
    if (!rec) throw new Error(`Plan "${id}" not found.`);
    const blk = rec.blocks.find((b) => b.id === input.blockId);
    if (!blk) throw new Error(`Block "${input.blockId}" not found in plan "${id}".`);
    const comment = String(input.comment || "").trim();
    if (!comment) throw new Error("Annotation comment cannot be empty.");

    const ann: PlanCanvasAnnotation = {
      id: `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      blockId: blk.id,
      startLine: blk.startLine,
      endLine: blk.endLine,
      quote: blk.snippet,
      kind: input.kind || "change",
      comment,
      createdAt: new Date().toISOString(),
    };
    rec.annotations.push(ann);
    rec.updatedAt = new Date().toISOString();
    await mkdir(this.plansDir, { recursive: true });
    await writeFile(this.metaPath(rec.id), JSON.stringify(rec, null, 2), "utf8");
    return rec;
  }

  async removeAnnotation(id: string, annotationId: string): Promise<PlanCanvasRecord> {
    const rec = await this.get(id);
    if (!rec) throw new Error(`Plan "${id}" not found.`);
    rec.annotations = rec.annotations.filter((a) => a.id !== annotationId);
    rec.updatedAt = new Date().toISOString();
    await writeFile(this.metaPath(rec.id), JSON.stringify(rec, null, 2), "utf8");
    return rec;
  }

  async submitVerdict(
    id: string,
    input: { verdict: PlanVerdictStatus; summary?: string },
  ): Promise<{ record: PlanCanvasRecord; verdict: PlanCanvasVerdict }> {
    const rec = await this.get(id);
    if (!rec) throw new Error(`Plan "${id}" not found.`);
    const verdictStatus: PlanVerdictStatus =
      input.verdict === "approve" || input.verdict === "request_changes" || input.verdict === "reject"
        ? input.verdict
        : "request_changes";

    const formattedPrompt = formatPlanReviewPrompt({
      title: rec.title,
      verdict: verdictStatus,
      summary: input.summary,
      annotations: rec.annotations,
    });
    const verdictObj: PlanCanvasVerdict = {
      verdict: verdictStatus,
      summary: input.summary?.trim() || undefined,
      annotations: [...rec.annotations],
      submittedAt: new Date().toISOString(),
      formattedPrompt,
    };

    rec.status = verdictStatus;
    rec.lastVerdict = verdictObj;
    rec.updatedAt = verdictObj.submittedAt;
    await mkdir(this.plansDir, { recursive: true });
    await writeFile(this.metaPath(rec.id), JSON.stringify(rec, null, 2), "utf8");
    return { record: rec, verdict: verdictObj };
  }
}

export function createPlanCanvasTools(): ToolDefinition[] {
  const planCanvasTool: ToolDefinition<{
    action: "create" | "list" | "get" | "annotate" | "submit";
    id?: string;
    title?: string;
    markdown?: string;
    blockId?: string;
    kind?: PlanAnnotationKind;
    comment?: string;
    verdict?: PlanVerdictStatus;
    summary?: string;
  }> = {
    name: "plan_canvas",
    description:
      "Interactive Plan Canvas ('Review plans by pointing, not retyping'): save .harness/plans/<slug>.plan.md plans with addressable clickable blocks, attach pinpointed block/line annotations, and record structured JSON review verdicts (approve | request_changes).",
    category: "write",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "list", "get", "annotate", "submit"] },
        id: { type: "string", description: "Plan ID (for get/annotate/submit, or optional slug for create)." },
        title: { type: "string", description: "Plan title (for create)." },
        markdown: { type: "string", description: "Full Markdown plan content (for create)." },
        blockId: { type: "string", description: "Target block ID like 'b3' (for annotate)." },
        kind: { type: "string", enum: ["change", "question", "remove", "approve"], description: "Annotation type." },
        comment: { type: "string", description: "Pinpointed review note for blockId." },
        verdict: { type: "string", enum: ["approve", "request_changes", "reject"], description: "Review verdict (for submit)." },
        summary: { type: "string", description: "Optional overall review summary (for submit)." },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const store = new PlanCanvasStore(ctx.workspaceDir);
      if (args.action === "list") {
        const plans = await store.list();
        return { content: JSON.stringify({ count: plans.length, plans }, null, 2) };
      }
      if (args.action === "create") {
        if (!args.markdown?.trim()) return { content: "markdown is required for action='create'.", isError: true };
        const rec = await store.create({ title: args.title, markdown: args.markdown, id: args.id });
        return {
          content: JSON.stringify(
            {
              ok: true,
              id: rec.id,
              title: rec.title,
              planPath: path.relative(ctx.workspaceDir, rec.planPath),
              blockCount: rec.blocks.length,
              hint: "User can open this plan in Plan Canvas via the 'Open Plan Canvas' button or /canvas to point-and-annotate blocks.",
            },
            null,
            2,
          ),
        };
      }
      if (!args.id?.trim()) return { content: `id is required for action='${args.action}'.`, isError: true };
      if (args.action === "get") {
        const rec = await store.get(args.id);
        if (!rec) return { content: `Plan "${args.id}" not found.`, isError: true };
        return { content: JSON.stringify(rec, null, 2) };
      }
      if (args.action === "annotate") {
        if (!args.blockId || !args.comment) {
          return { content: "blockId and comment are required for action='annotate'.", isError: true };
        }
        const rec = await store.addAnnotation(args.id, {
          blockId: args.blockId,
          kind: args.kind ?? "change",
          comment: args.comment,
        });
        return { content: JSON.stringify({ ok: true, id: rec.id, annotationCount: rec.annotations.length, annotations: rec.annotations }, null, 2) };
      }
      const out = await store.submitVerdict(args.id, {
        verdict: args.verdict ?? "request_changes",
        summary: args.summary,
      });
      return { content: JSON.stringify({ ok: true, verdict: out.verdict }, null, 2) };
    },
  };

  return [planCanvasTool as ToolDefinition];
}
