import { readFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { resolveSafePath } from "./builtins.ts";
import type { ToolDefinition } from "../types.ts";

/**
 * Zero-dependency pure-TypeScript ZIP archive reader using built-in `node:zlib`.
 * Parses End-of-Central-Directory + Central Directory entries (Store & Deflate).
 */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;

  for (let n = 0; n < totalEntries && pos + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compSize);

    try {
      if (method === 0) {
        entries.set(name, Buffer.from(rawData));
      } else if (method === 8) {
        entries.set(name, inflateRawSync(rawData));
      }
    } catch {
      // Skip unreadable entry
    }
  }

  return entries;
}

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

/** Extracts readable paragraphs & table rows from a Word `.docx` buffer (zero dependencies). */
export function extractDocxText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const docXml = entries.get("word/document.xml")?.toString("utf8");
  if (!docXml) return "(Empty or unreadable DOCX archive)";

  const paragraphs: string[] = [];
  const pRe = /<w:p\b[\s\S]*?<\/w:p>/g;
  let m: RegExpExecArray | null;
  while ((m = pRe.exec(docXml)) !== null) {
    const runs = Array.from(m[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)).map((r) =>
      decodeXmlEntities(r[1] ?? ""),
    );
    const line = runs.join("").trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join("\n\n") || "(No text found in DOCX)";
}

/** Extracts slides in order from a PowerPoint `.pptx` buffer (zero dependencies). */
export function extractPptxText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const slideNames = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  if (slideNames.length === 0) return "(No slides found in PPTX)";
  const slides: string[] = [];
  for (let i = 0; i < slideNames.length; i++) {
    const xml = entries.get(slideNames[i]!)?.toString("utf8") ?? "";
    const paragraphs: string[] = [];
    for (const pm of xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)) {
      const texts = Array.from(pm[0].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)).map((t) =>
        decodeXmlEntities(t[1] ?? ""),
      );
      const line = texts.join("").trim();
      if (line) paragraphs.push(line);
    }
    slides.push(`--- Slide ${i + 1} ---\n${paragraphs.join("\n") || "(blank slide)"}`);
  }
  return slides.join("\n\n");
}

/** Extracts sheets and cell rows from an Excel `.xlsx` buffer (zero dependencies). */
export function extractXlsxText(buf: Buffer): string {
  const entries = readZipEntries(buf);
  const sharedStrings: string[] = [];
  const ssXml = entries.get("xl/sharedStrings.xml")?.toString("utf8");
  if (ssXml) {
    for (const si of ssXml.matchAll(/<si\b[\s\S]*?<\/si>/g)) {
      const parts = Array.from(si[0].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)).map((t) =>
        decodeXmlEntities(t[1] ?? ""),
      );
      sharedStrings.push(parts.join(""));
    }
  }

  // Optional sheet display names from workbook.xml
  const sheetTitleList: string[] = [];
  const wbXml = entries.get("xl/workbook.xml")?.toString("utf8");
  if (wbXml) {
    for (const sm of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)) {
      sheetTitleList.push(decodeXmlEntities(sm[1] ?? ""));
    }
  }

  const sheetFiles = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  if (sheetFiles.length === 0) return "(No worksheets found in XLSX)";

  const sections: string[] = [];
  for (let i = 0; i < sheetFiles.length; i++) {
    const xml = entries.get(sheetFiles[i]!)?.toString("utf8") ?? "";
    const sheetName = sheetTitleList[i] || `Sheet ${i + 1}`;
    const rows: string[] = [];
    for (const rowMatch of xml.matchAll(/<row\b[\s\S]*?<\/row>/g)) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1] ?? "";
        const inner = cellMatch[2] ?? "";
        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch?.[1] ?? "";
        if (cellType === "inlineStr") {
          const t = Array.from(inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g))
            .map((m) => decodeXmlEntities(m[1] ?? ""))
            .join("");
          cells.push(t);
        } else {
          const valMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
          const rawVal = valMatch?.[1] ?? "";
          if (cellType === "s") {
            cells.push(sharedStrings[Number(rawVal)] ?? rawVal);
          } else {
            cells.push(decodeXmlEntities(rawVal));
          }
        }
      }
      if (cells.some((c) => c.trim() !== "")) {
        rows.push(cells.join("\t"));
      }
    }
    sections.push(`--- Sheet: ${sheetName} (${rows.length} rows) ---\n${rows.join("\n")}`);
  }

  return sections.join("\n\n");
}

export function isOfficeDocumentPath(filePath: string): boolean {
  return /\.(docx|pptx|xlsx)$/i.test(filePath);
}

export function extractOfficeDocument(filePath: string, buf: Buffer): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".docx") return extractDocxText(buf);
  if (ext === ".pptx") return extractPptxText(buf);
  if (ext === ".xlsx") return extractXlsxText(buf);
  return buf.toString("utf8");
}

export const readDocumentTool: ToolDefinition<{ path: string; maxChars?: number }> = {
  name: "read_document",
  description:
    "Read a Microsoft Word (.docx), PowerPoint (.pptx), or Excel (.xlsx) file directly with zero external libraries.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace path to a .docx, .pptx, or .xlsx file." },
      maxChars: { type: "integer", description: "Max characters to return (default 20000)." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    const buf = await readFile(abs);
    const text = extractOfficeDocument(args.path, buf);
    const limit = Math.min(args.maxChars ?? 20_000, 64_000);
    return {
      content: `Document "${args.path}":\n\n${text.slice(0, limit)}${text.length > limit ? "\n... [truncated]" : ""}`,
      metadata: { chars: text.length },
    };
  },
};
