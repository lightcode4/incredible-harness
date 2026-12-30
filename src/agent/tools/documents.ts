import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { resolveContextPath } from "./policy.ts";
import type { ImageAttachment, ToolDefinition } from "../types.ts";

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
    const abs = (await resolveContextPath(ctx, args.path)).absPath;
    const buf = await readFile(abs);
    const text = extractOfficeDocument(args.path, buf);
    const limit = Math.min(args.maxChars ?? 20_000, 64_000);
    return {
      content: `Document "${args.path}":\n\n${text.slice(0, limit)}${text.length > limit ? "\n... [truncated]" : ""}`,
      metadata: { chars: text.length },
    };
  },
};

/* ── Archives (.zip, .tar, .tar.gz, .tgz, .gz) ──────────────────────── */

export function isArchivePath(filePath: string): boolean {
  return /\.(zip|tar|tgz|tar\.gz|gz)$/i.test(filePath);
}

/** Zero-dependency POSIX/USTAR `.tar` reader. */
export function readTarEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let pos = 0;
  while (pos + 512 <= buf.length) {
    const header = buf.subarray(pos, pos + 512);
    // Two consecutive zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOctal || "0", 8) || 0;
    const typeFlag = String.fromCharCode(header[156] ?? 0);

    pos += 512;
    const dataEnd = Math.min(pos + size, buf.length);
    if (fullName && (typeFlag === "0" || typeFlag === "\0" || typeFlag === "")) {
      entries.set(fullName, Buffer.from(buf.subarray(pos, dataEnd)));
    }
    const blocks = Math.ceil(size / 512);
    pos += blocks * 512;
  }
  return entries;
}

export function extractArchiveEntries(filePath: string, buf: Buffer): Map<string, Buffer> {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".zip")) return readZipEntries(buf);
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    return readTarEntries(gunzipSync(buf));
  }
  if (lower.endsWith(".tar")) return readTarEntries(buf);
  if (lower.endsWith(".gz")) {
    const innerName = path.basename(filePath).replace(/\.gz$/i, "") || "content";
    const entries = new Map<string, Buffer>();
    entries.set(innerName, gunzipSync(buf));
    return entries;
  }
  return new Map();
}

export function inspectArchiveBuffer(
  filePath: string,
  buf: Buffer,
  entryName?: string,
  maxChars = 16_000,
): { summary: string; entryCount: number; entries: Array<{ name: string; bytes: number }> } {
  const map = extractArchiveEntries(filePath, buf);
  const list = Array.from(map.entries()).map(([name, data]) => ({ name, bytes: data.byteLength }));
  if (entryName) {
    const exact = map.get(entryName) ?? map.get(entryName.replace(/^\.?\//, ""));
    if (!exact) {
      return {
        summary: `Entry "${entryName}" not found in "${filePath}". Available (${list.length}):\n${list.slice(0, 60).map((e) => `  ${e.name} (${e.bytes} B)`).join("\n")}`,
        entryCount: list.length,
        entries: list,
      };
    }
    const text = exact.toString("utf8");
    return {
      summary: `Archive "${filePath}" -> ${entryName} (${exact.byteLength} bytes):\n\n${text.slice(0, maxChars)}${text.length > maxChars ? "\n... [truncated]" : ""}`,
      entryCount: list.length,
      entries: list,
    };
  }
  const listing = list
    .slice(0, 200)
    .map((e) => `  ${e.name} (${e.bytes} B)`)
    .join("\n");
  return {
    summary: `Archive "${filePath}" (${list.length} file(s), ${buf.byteLength} bytes):\n${listing || "  (empty archive)"}${list.length > 200 ? `\n  ... (+${list.length - 200} more)` : ""}\n\nTip: call read_archive with entry="<path>" to read a specific file inside.`,
    entryCount: list.length,
    entries: list,
  };
}

export const readArchiveTool: ToolDefinition<{
  path: string;
  entry?: string;
  maxChars?: number;
}> = {
  name: "read_archive",
  description:
    "List entries inside a .zip, .tar, .tar.gz, .tgz, or .gz archive, or read a specific file entry from it (zero external dependencies).",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace path to the archive." },
      entry: { type: "string", description: "Optional entry path inside the archive to read." },
      maxChars: { type: "integer", description: "Max characters when reading an entry (default 16000)." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = (await resolveContextPath(ctx, args.path)).absPath;
    const buf = await readFile(abs);
    const out = inspectArchiveBuffer(args.path, buf, args.entry, Math.min(args.maxChars ?? 16_000, 64_000));
    return { content: out.summary, metadata: { entryCount: out.entryCount, entries: out.entries.slice(0, 100) } };
  },
};

/* ── Images (.png, .jpg, .jpeg, .webp, .gif, .bmp) ──────────────────── */

export function isImagePath(filePath: string): boolean {
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(filePath);
}

export function detectImageMetadata(
  filePath: string,
  buf: Buffer,
): { mimeType: string; width?: number; height?: number; bytes: number } {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
  };
  let mimeType = mimeMap[ext] ?? "application/octet-stream";
  let width: number | undefined;
  let height: number | undefined;

  // PNG: 8-byte signature + IHDR width/height at offsets 16..24
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    mimeType = "image/png";
    width = buf.readUInt32BE(16);
    height = buf.readUInt32BE(20);
  } else if (buf.length >= 10 && buf.subarray(0, 3).toString("ascii") === "GIF") {
    mimeType = "image/gif";
    width = buf.readUInt16LE(6);
    height = buf.readUInt16LE(8);
  } else if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    mimeType = "image/jpeg";
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      const len = buf.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xc3 && offset + 9 < buf.length) {
        height = buf.readUInt16BE(offset + 5);
        width = buf.readUInt16BE(offset + 7);
        break;
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  } else if (buf.length >= 26 && buf.subarray(0, 2).toString("ascii") === "BM") {
    mimeType = "image/bmp";
    width = buf.readInt32LE(18);
    height = Math.abs(buf.readInt32LE(22));
  }
  return { mimeType, width, height, bytes: buf.byteLength };
}

export function buildImageReadResult(
  filePath: string,
  buf: Buffer,
): { content: string; metadata: Record<string, unknown> } {
  const info = detectImageMetadata(filePath, buf);
  const dims = info.width && info.height ? `${info.width}x${info.height}` : "unknown dimensions";
  const attachment: ImageAttachment | undefined =
    buf.byteLength <= 10 * 1024 * 1024
      ? {
          kind: "image",
          mimeType: info.mimeType,
          dataBase64: buf.toString("base64"),
          name: filePath,
        }
      : undefined;
  return {
    content: `Image "${filePath}" (${info.mimeType}, ${dims}, ${info.bytes} bytes)${attachment ? " — attached for visual inspection." : " — too large (>10MB) to attach inline."}`,
    metadata: { ...info, attachment },
  };
}

/* ── Audio & Video (.wav, .mp3, .m4a, .ogg, .flac, .aac, .mp4, .mov, .webm, .mkv) ── */

export function isAudioVideoPath(filePath: string): boolean {
  return /\.(wav|mp3|m4a|ogg|flac|aac|mp4|mov|webm|mkv)$/i.test(filePath);
}

function runProbeCmd(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5_000, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err || !stdout.trim()) resolve(null);
      else resolve(stdout.trim());
    });
  });
}

export async function inspectAudioVideoFile(
  filePath: string,
  absPath: string,
  buf: Buffer,
): Promise<{ summary: string; metadata: Record<string, unknown> }> {
  const ext = path.extname(filePath).toLowerCase();
  const isVideo = /\.(mp4|mov|webm|mkv)$/i.test(ext);
  const kind = isVideo ? "Video" : "Audio";
  const meta: Record<string, unknown> = { kind: kind.toLowerCase(), ext, bytes: buf.byteLength };
  const details: string[] = [`${kind} "${filePath}" (${ext.slice(1).toUpperCase()}, ${buf.byteLength} bytes)`];

  // Zero-dependency WAV (RIFF/WAVE) header parser
  if (
    buf.length >= 44 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    let pos = 12;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataSize = 0;
    while (pos + 8 <= buf.length) {
      const chunkId = buf.subarray(pos, pos + 4).toString("ascii");
      const chunkSize = buf.readUInt32LE(pos + 4);
      if (chunkId === "fmt " && pos + 24 <= buf.length) {
        channels = buf.readUInt16LE(pos + 10);
        sampleRate = buf.readUInt32LE(pos + 12);
        bitsPerSample = buf.readUInt16LE(pos + 22);
      } else if (chunkId === "data") {
        dataSize = chunkSize;
      }
      pos += 8 + chunkSize + (chunkSize % 2);
    }
    if (sampleRate > 0 && channels > 0 && bitsPerSample > 0) {
      const bytesPerSec = sampleRate * channels * (bitsPerSample / 8);
      const durationSec = bytesPerSec > 0 ? Number((dataSize / bytesPerSec).toFixed(3)) : 0;
      meta.channels = channels;
      meta.sampleRate = sampleRate;
      meta.bitsPerSample = bitsPerSample;
      meta.durationSec = durationSec;
      details.push(`WAV PCM: ${sampleRate} Hz, ${channels} ch, ${bitsPerSample}-bit, duration ${durationSec}s`);
    }
  } else if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").trim();
    meta.containerBrand = brand;
    details.push(`ISO BMFF container (brand: ${brand})`);
  } else if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "fLaC") {
    meta.codec = "flac";
    details.push("FLAC lossless audio stream");
  } else if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    meta.codec = "ogg";
    details.push("Ogg container stream");
  } else if (buf.length >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") {
    meta.codec = "mp3";
    details.push("MP3 audio with ID3 tag");
  }

  // Optional native OS / built-in ffprobe enrichment (non-fatal if absent)
  const { resolveFfmpegBinaries } = await import("../ffmpeg-runtime.ts");
  const fpBin = (await resolveFfmpegBinaries()).ffprobePath ?? "ffprobe";
  const ffprobeOut = await runProbeCmd(fpBin, [
    "-v",
    "error",
    "-show_entries",
    "format=duration,bit_rate,format_name:stream=codec_type,codec_name,width,height,sample_rate,channels",
    "-of",
    "json",
    absPath,
  ]);
  if (ffprobeOut) {
    try {
      const parsed = JSON.parse(ffprobeOut) as { format?: Record<string, unknown>; streams?: Array<Record<string, unknown>> };
      meta.ffprobe = parsed;
      if (parsed.format?.duration) details.push(`Duration: ${Number(parsed.format.duration).toFixed(2)}s`);
      for (const s of parsed.streams ?? []) {
        if (s.codec_type === "video") details.push(`Video stream: ${s.codec_name} ${s.width}x${s.height}`);
        if (s.codec_type === "audio") details.push(`Audio stream: ${s.codec_name} ${s.sample_rate}Hz ${s.channels}ch`);
      }
    } catch {}
  } else if (!isVideo && process.platform === "darwin" && !meta.durationSec) {
    const af = await runProbeCmd("afinfo", [absPath]);
    if (af) {
      const lines = af.split("\n").filter((l) => /duration|bit rate|data format/i.test(l)).slice(0, 4);
      if (lines.length) details.push(lines.join("\n"));
    }
  }

  return { summary: details.join("\n"), metadata: meta };
}

export const readMediaTool: ToolDefinition<{ path: string }> = {
  name: "read_media",
  description:
    "Inspect an image (.png, .jpg, .webp, .gif, .bmp) with visual attachment for vision models, or inspect audio/video (.wav, .mp3, .m4a, .flac, .ogg, .mp4, .mov, .webm, .mkv) metadata.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace path to the image, audio, or video file." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = (await resolveContextPath(ctx, args.path)).absPath;
    const buf = await readFile(abs);
    if (isImagePath(args.path)) {
      return buildImageReadResult(args.path, buf);
    }
    if (isAudioVideoPath(args.path)) {
      const out = await inspectAudioVideoFile(args.path, abs, buf);
      return { content: out.summary, metadata: out.metadata };
    }
    return { content: `Unsupported media file type: ${args.path}`, isError: true };
  },
};
