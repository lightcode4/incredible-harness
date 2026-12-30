import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { fetchWithEgress } from "../egress-policy.ts";
import { resolveContextPath } from "./policy.ts";
import type { ImageAttachment, ToolDefinition } from "../types.ts";

export interface ExtractedPdf {
  pageCount: number;
  selectedPages: number[];
  text: string;
  base64: string;
}

/** Parses page selection strings like "1-5", "2,4-6", or undefined (all). */
export function parsePageRange(spec: string | undefined, totalPages: number): number[] {
  if (!spec || !spec.trim()) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = new Set<number>();
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    const range = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const a = Math.max(1, Number(range[1]));
      const b = Math.min(totalPages, Number(range[2]));
      for (let p = a; p <= b; p++) pages.add(p);
    } else if (/^\d+$/.test(trimmed)) {
      const p = Number(trimmed);
      if (p >= 1 && p <= totalPages) pages.add(p);
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

function unescapePdfString(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function extractTextFromContentStream(streamText: string): string {
  const chunks: string[] = [];
  // Match Tj strings: (Hello) Tj
  const tjRe = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = tjRe.exec(streamText)) !== null) {
    if (m[1]) chunks.push(unescapePdfString(m[1]));
  }
  // Match TJ arrays: [(Hel) -10 (lo)] TJ
  const tjArrRe = /\[([\s\S]*?)\]\s*TJ/g;
  while ((m = tjArrRe.exec(streamText)) !== null) {
    const inner = m[1] ?? "";
    const parts: string[] = [];
    const strRe = /\(((?:\\.|[^\\()])*)\)/g;
    let s: RegExpExecArray | null;
    while ((s = strRe.exec(inner)) !== null) {
      if (s[1]) parts.push(unescapePdfString(s[1]));
    }
    if (parts.length) chunks.push(parts.join(""));
  }
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Pure-JS zero-dependency PDF text extractor (supports uncompressed & FlateDecode streams),
 * with optional `pdftotext` upgrade when installed on the host machine.
 */
export async function extractPdfPages(
  pdfBuffer: Buffer,
  pageRange?: string,
): Promise<ExtractedPdf> {
  // 1. Try `pdftotext` CLI first if installed (handles complex fonts/layouts best)
  const pdftotextOut = await new Promise<string | null>((resolve) => {
    const args = ["-enc", "UTF-8", "-", "-"];
    const proc = execFile("pdftotext", args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout ?? "");
    });
    proc.stdin?.end(pdfBuffer);
  });

  let pageTexts: string[] = [];
  if (pdftotextOut !== null && pdftotextOut.trim().length > 0) {
    pageTexts = pdftotextOut.split("\f").map((p) => p.trim());
    if (pageTexts.length > 1 && pageTexts[pageTexts.length - 1] === "") pageTexts.pop();
  } else {
    // 2. Pure-TS fallback: decode PDF streams (both raw and FlateDecode)
    const latin = pdfBuffer.toString("latin1");
    const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let m: RegExpExecArray | null;
    const extractedStreams: string[] = [];

    while ((m = streamRe.exec(latin)) !== null) {
      const bodyStr = m[1] ?? "";
      const before = latin.slice(Math.max(0, m.index - 220), m.index);
      let decoded = bodyStr;
      if (/\/FlateDecode\b/.test(before)) {
        try {
          decoded = inflateSync(Buffer.from(bodyStr, "latin1")).toString("latin1");
        } catch {
          continue;
        }
      }
      const text = extractTextFromContentStream(decoded);
      if (text) extractedStreams.push(text);
    }

    const pageMarkers = (latin.match(/\/Type\s*\/Page\b/g) ?? []).length;
    if (extractedStreams.length > 0) {
      pageTexts = extractedStreams;
    } else {
      pageTexts = [
        `(Scanned or image-only PDF with ~${Math.max(1, pageMarkers)} page(s); visual pages are attached for Claude/vision models.)`,
      ];
    }
  }

  const totalPages = Math.max(1, pageTexts.length);
  const selectedPages = parsePageRange(pageRange, totalPages);
  const formatted = selectedPages
    .map((p) => `--- Page ${p} of ${totalPages} ---\n${pageTexts[p - 1] ?? ""}`)
    .join("\n\n");

  return {
    pageCount: totalPages,
    selectedPages,
    text: formatted,
    base64: pdfBuffer.toString("base64"),
  };
}

/**
 * `read_pdf` tool: reads local workspace PDFs OR remote `http(s)://` PDF links,
 * supports page selection (`pages: "1-10"`), extracts readable text for OpenAI & local
 * models, and attaches the native PDF document block so Claude sees actual pages/charts/scans.
 */
export const readPdfTool: ToolDefinition<{
  source: string;
  pages?: string;
  maxChars?: number;
}> = {
  name: "read_pdf",
  description:
    "Read a PDF from a workspace relative path OR an http(s):// URL. Optionally select a page range like '1-10' or '2,4-6'.",
  readOnly: true,
  timeoutMs: 25_000,
  parameters: {
    type: "object",
    properties: {
      source: { type: "string", description: "Workspace path (e.g. 'docs/spec.pdf') or http(s):// URL." },
      pages: { type: "string", description: "Optional page range (e.g. '1-10', '3,5-8')." },
      maxChars: { type: "integer", description: "Max extracted text characters (default 16000)." },
    },
    required: ["source"],
  },
  async execute(args, ctx) {
    let buffer: Buffer;
    let name = args.source;

    if (/^https?:\/\//i.test(args.source)) {
      const res = await fetchWithEgress(args.source, ctx, {
        headers: { "User-Agent": "my-harness/0.5" },
        signal: ctx.signal,
      });
      if (!res.ok) {
        return { content: `Failed to fetch PDF (${res.status}): ${args.source}`, isError: true };
      }
      buffer = Buffer.from(await res.arrayBuffer());
      name = new URL(args.source).pathname.split("/").pop() || "remote.pdf";
    } else {
      const abs = (await resolveContextPath(ctx, args.source)).absPath;
      buffer = await readFile(abs);
      name = args.source;
    }

    const parsed = await extractPdfPages(buffer, args.pages);
    const limit = Math.min(args.maxChars ?? 16_000, 64_000);
    const truncated = parsed.text.length > limit;
    const textOut =
      parsed.text.slice(0, limit) + (truncated ? "\n... [truncated — pass a narrower `pages` range]" : "");

    const attachment: ImageAttachment | undefined =
      buffer.byteLength <= 10 * 1024 * 1024
        ? {
            kind: "pdf",
            mimeType: "application/pdf",
            dataBase64: parsed.base64,
            textContent: textOut,
            name,
          }
        : undefined;

    return {
      content: `PDF "${name}" (${parsed.pageCount} page(s), showing [${parsed.selectedPages.join(", ")}]):\n\n${textOut}`,
      metadata: {
        pageCount: parsed.pageCount,
        selectedPages: parsed.selectedPages,
        attachment,
      },
    };
  },
};
