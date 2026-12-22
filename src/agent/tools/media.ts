import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { loadHarnessConfig } from "../config.ts";
import { ProviderKeyStore } from "../providers/registry.ts";
import { resolveSafePath } from "./builtins.ts";
import type { ImageAttachment, MediaOutputItem, ToolDefinition } from "../types.ts";

export const MEDIA_MIME_BY_EXT: Record<string, { kind: MediaOutputItem["kind"]; mimeType: string }> = {
  ".png": { kind: "image", mimeType: "image/png" },
  ".jpg": { kind: "image", mimeType: "image/jpeg" },
  ".jpeg": { kind: "image", mimeType: "image/jpeg" },
  ".webp": { kind: "image", mimeType: "image/webp" },
  ".gif": { kind: "image", mimeType: "image/gif" },
  ".avif": { kind: "image", mimeType: "image/avif" },
  ".heic": { kind: "image", mimeType: "image/heic" },
  ".heif": { kind: "image", mimeType: "image/heif" },
  ".bmp": { kind: "image", mimeType: "image/bmp" },
  ".tif": { kind: "image", mimeType: "image/tiff" },
  ".tiff": { kind: "image", mimeType: "image/tiff" },
  ".svg": { kind: "image", mimeType: "image/svg+xml" },
  ".mp4": { kind: "video", mimeType: "video/mp4" },
  ".m4v": { kind: "video", mimeType: "video/mp4" },
  ".webm": { kind: "video", mimeType: "video/webm" },
  ".mov": { kind: "video", mimeType: "video/quicktime" },
  ".mkv": { kind: "video", mimeType: "video/x-matroska" },
  ".avi": { kind: "video", mimeType: "video/x-msvideo" },
  ".mp3": { kind: "audio", mimeType: "audio/mpeg" },
  ".wav": { kind: "audio", mimeType: "audio/wav" },
  ".m4a": { kind: "audio", mimeType: "audio/mp4" },
  ".ogg": { kind: "audio", mimeType: "audio/ogg" },
  ".opus": { kind: "audio", mimeType: "audio/opus" },
  ".weba": { kind: "audio", mimeType: "audio/webm" },
  ".flac": { kind: "audio", mimeType: "audio/flac" },
  ".aac": { kind: "audio", mimeType: "audio/aac" },
};

const NEEDS_PNG_TRANSCODE_EXTS = new Set([".heic", ".heif", ".avif", ".bmp", ".tif", ".tiff"]);
const NEEDS_PNG_TRANSCODE_MIMES = new Set([
  "image/heic",
  "image/heif",
  "image/avif",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
]);

/** Returns true when a raster image format should be auto-transcoded to PNG for universal vision-model compatibility. */
export function needsPngTranscode(fileName?: string, mimeType?: string): boolean {
  const ext = fileName ? path.extname(fileName).toLowerCase() : "";
  const mime = (mimeType || "").toLowerCase().split(";")[0]!.trim();
  return NEEDS_PNG_TRANSCODE_EXTS.has(ext) || NEEDS_PNG_TRANSCODE_MIMES.has(mime);
}

/**
 * Auto-transcode non-standard raster images (.heic, .heif, .avif, .bmp, .tiff) to PNG.
 * Uses macOS native `sips` first (fast, supports HEIC/AVIF out of the box), then falls back to bundled `ffmpeg`.
 */
export async function transcodeImageToPng(
  inputPath: string,
  outputPath: string,
  cwd: string = path.dirname(inputPath),
): Promise<Buffer | null> {
  if (process.platform === "darwin") {
    const sipsRes = await runBin("sips", ["-s", "format", "png", inputPath, "--out", outputPath], cwd);
    if (sipsRes.ok) {
      try {
        const buf = await readFile(outputPath);
        if (buf.length > 0) return buf;
      } catch {
        // fall through to ffmpeg
      }
    }
  }
  try {
    const { resolveFfmpegBinaries } = await import("../ffmpeg-runtime.ts");
    const ffBin = (await resolveFfmpegBinaries()).ffmpegPath ?? "ffmpeg";
    const ffRes = await runBin(ffBin, ["-y", "-i", inputPath, "-frames:v", "1", outputPath], cwd);
    if (ffRes.ok) {
      const buf = await readFile(outputPath);
      if (buf.length > 0) return buf;
    }
  } catch {
    // non-fatal
  }
  // Pure-Node fallback for uncompressed 24/32-bit BMP when neither sips nor ffmpeg is installed
  try {
    const raw = await readFile(inputPath);
    const png = transcodeBmpBufferToPng(raw);
    if (png) {
      await writeFile(outputPath, png);
      return png;
    }
  } catch {
    // non-fatal
  }
  return null;
}

function pngCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function transcodeBmpBufferToPng(bmp: Buffer): Buffer | null {
  if (bmp.length < 54 || bmp[0] !== 0x42 || bmp[1] !== 0x4d) return null;
  const dataOffset = bmp.readUInt32LE(10);
  const width = bmp.readInt32LE(18);
  const rawHeight = bmp.readInt32LE(22);
  const height = Math.abs(rawHeight);
  const bpp = bmp.readUInt16LE(28);
  const compression = bmp.readUInt32LE(30);
  if (compression !== 0 || (bpp !== 24 && bpp !== 32)) return null;
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  if (dataOffset + rowStride * height > bmp.length) return null;

  const rawScanlines = Buffer.alloc(height * (1 + width * 4));
  const topDown = rawHeight < 0;
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const srcBase = dataOffset + srcRow * rowStride;
    const dstBase = y * (1 + width * 4);
    rawScanlines[dstBase] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const s = srcBase + x * bytesPerPixel;
      const d = dstBase + 1 + x * 4;
      rawScanlines[d] = bmp[s + 2]!; // R
      rawScanlines[d + 1] = bmp[s + 1]!; // G
      rawScanlines[d + 2] = bmp[s]!; // B
      rawScanlines[d + 3] = bytesPerPixel === 4 ? bmp[s + 3]! : 255; // A
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat = deflateSync(rawScanlines);
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function classifyMediaFile(
  filePath: string,
  includeHtml = false,
): { kind: MediaOutputItem["kind"]; mimeType: string } | null {
  const ext = path.extname(filePath).toLowerCase();
  if (MEDIA_MIME_BY_EXT[ext]) return MEDIA_MIME_BY_EXT[ext];
  if (includeHtml && (ext === ".html" || ext === ".htm")) {
    return { kind: "html", mimeType: "text/html; charset=utf-8" };
  }
  return null;
}

export async function detectMediaItemFromPath(
  workspaceDir: string,
  relOrAbsPath: string,
  options?: { allowedDirs?: string[]; title?: string; includeHtml?: boolean },
): Promise<MediaOutputItem | null> {
  const raw = String(relOrAbsPath || "").trim();
  if (!raw) return null;
  let abs: string;
  try {
    abs = resolveSafePath(workspaceDir, raw, options?.allowedDirs);
  } catch {
    return null;
  }
  const cls = classifyMediaFile(abs, Boolean(options?.includeHtml));
  if (!cls) return null;
  try {
    const st = await stat(abs);
    if (!st.isFile() || st.size === 0) return null;
    const wsRoot = path.resolve(workspaceDir);
    const rel = abs.startsWith(wsRoot + path.sep) ? path.relative(wsRoot, abs).replaceAll("\\", "/") : abs;
    return {
      id: `media_${createHash("sha1").update(`${rel}:${Math.round(st.mtimeMs)}`).digest("hex").slice(0, 10)}`,
      kind: cls.kind,
      path: rel,
      title: options?.title?.trim() || path.basename(abs),
      mimeType: cls.mimeType,
      sizeBytes: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
  } catch {
    return null;
  }
}

const SKIP_MEDIA_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "release",
  "_to_delete",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "build",
  "coverage",
]);

const SKIP_HARNESS_SUBDIRS = new Set([
  "checkpoints",
  "sessions",
  "tasks",
  "skills",
  "extensions",
  "browser-recordings",
]);

export async function snapshotWorkspaceMediaMtimes(
  workspaceDir: string,
  maxDepth = 4,
): Promise<Map<string, number>> {
  const root = path.resolve(workspaceDir);
  const out = new Map<string, number>();
  const walk = async (dir: string, depth: number, inHarness: boolean): Promise<void> => {
    if (depth > maxDepth || out.size >= 400) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_MEDIA_DIRS.has(e.name)) continue;
        if (inHarness && SKIP_HARNESS_SUBDIRS.has(e.name)) continue;
        if (!inHarness && e.name.startsWith(".") && e.name !== ".harness") continue;
        await walk(path.join(dir, e.name), depth + 1, inHarness || e.name === ".harness");
      } else if (e.isFile()) {
        const cls = classifyMediaFile(e.name, false);
        if (!cls) continue;
        const abs = path.join(dir, e.name);
        try {
          const st = await stat(abs);
          if (st.size > 0) {
            const rel = path.relative(root, abs).replaceAll("\\", "/");
            out.set(rel, Math.round(st.mtimeMs));
          }
        } catch {
          // skip unreadable file
        }
      }
    }
  };
  await walk(root, 0, false);
  return out;
}

export async function diffNewOrUpdatedMedia(
  workspaceDir: string,
  before: Map<string, number>,
  options?: { allowedDirs?: string[]; maxItems?: number },
): Promise<MediaOutputItem[]> {
  const after = await snapshotWorkspaceMediaMtimes(workspaceDir);
  const changed: Array<{ rel: string; mtimeMs: number }> = [];
  for (const [rel, mtimeMs] of after.entries()) {
    const prev = before.get(rel);
    if (prev === undefined || mtimeMs > prev) {
      changed.push({ rel, mtimeMs });
    }
  }
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = options?.maxItems ?? 10;
  const items: MediaOutputItem[] = [];
  for (const c of changed.slice(0, limit)) {
    const item = await detectMediaItemFromPath(workspaceDir, c.rel, {
      allowedDirs: options?.allowedDirs,
    });
    if (item) items.push(item);
  }
  return items;
}

const MENTIONED_MEDIA_RE =
  /(?:file:\/\/)?((?:\/[A-Za-z0-9._@+\-/ ]+?|[A-Za-z0-9._@+\-]+(?:\/[A-Za-z0-9._@+\-]+)*)\.(?:mp4|m4v|webm|mov|png|jpe?g|webp|gif|avif|svg|mp3|wav|m4a|ogg|flac|aac|html?))(?=$|[\s`'"(),;:!?\]}>])/gi;

/**
 * Extract candidate local/workspace media file paths mentioned in an assistant reply or tool output
 * (supports both relative paths like `brag-output/brag.mp4` and absolute workspace paths).
 */
export function extractMentionedMediaPaths(text: string): string[] {
  if (!text) return [];
  // Strip fenced URLs so https://example.com/foo.png isn't mistaken for a local path
  const scrubbed = text.replace(/https?:\/\/[^\s`'")\]>]+/gi, " ");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of scrubbed.matchAll(MENTIONED_MEDIA_RE)) {
    const raw = (m[1] || "").trim().replace(/^['"`(]+|['"`),.;:!?]+$/g, "");
    if (!raw || raw.startsWith("//") || raw.includes("..")) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

/**
 * Resolve any media files mentioned in text that actually exist inside `workspaceDir` (or `allowedDirs`),
 * deduplicated by canonical path and automatically linking matching video poster frames (e.g. `foo.mp4` + `foo.jpg`).
 */
export async function resolveMentionedMediaItems(
  workspaceDir: string,
  text: string,
  options?: { allowedDirs?: string[]; includeHtml?: boolean; maxItems?: number },
): Promise<MediaOutputItem[]> {
  const candidates = extractMentionedMediaPaths(text);
  if (!candidates.length) return [];
  const byPath = new Map<string, MediaOutputItem>();
  const limit = options?.maxItems ?? 10;
  for (const cand of candidates) {
    if (byPath.size >= limit) break;
    const item = await detectMediaItemFromPath(workspaceDir, cand, {
      allowedDirs: options?.allowedDirs,
      includeHtml: options?.includeHtml ?? false,
    });
    if (item && !byPath.has(item.path)) {
      byPath.set(item.path, item);
    }
  }
  const items = Array.from(byPath.values());
  // Auto-attach sibling poster image (same directory + basename stem) onto any video item
  const imageByStem = new Map<string, MediaOutputItem>();
  for (const it of items) {
    if (it.kind === "image") {
      const stem = it.path.replace(/\.[^.]+$/, "").toLowerCase();
      imageByStem.set(stem, it);
    }
  }
  for (const it of items) {
    if (it.kind === "video" && !it.posterPath) {
      const stem = it.path.replace(/\.[^.]+$/, "").toLowerCase();
      const matchedPoster = imageByStem.get(stem);
      if (matchedPoster) {
        it.posterPath = matchedPoster.path;
      } else {
        // Also check on disk for sibling .jpg / .png / .webp poster
        const baseNoExt = it.path.replace(/\.[^.]+$/, "");
        for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
          const sibling = await detectMediaItemFromPath(workspaceDir, baseNoExt + ext, {
            allowedDirs: options?.allowedDirs,
          });
          if (sibling) {
            it.posterPath = sibling.path;
            break;
          }
        }
      }
    }
  }
  return items;
}

/**
 * Interactive offline ECharts chart tool: emits an artifact AND an inline `echarts` block
 * rendered completely offline via the bundled `/vendor/echarts.min.js`.
 */
export const createChartTool: ToolDefinition<{
  title: string;
  option: Record<string, unknown>;
  height?: number;
}> = {
  name: "create_chart",
  description:
    "Create an interactive offline ECharts visualization (line, bar, scatter, pie, heatmap, candlestick, etc.) displayed inline and in the Artifacts panel.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Chart title." },
      option: {
        type: "object",
        description: "Standard Apache ECharts `option` configuration object (xAxis, yAxis, series, tooltip, etc.).",
      },
      height: { type: "integer", description: "Chart height in pixels (default 360)." },
    },
    required: ["title", "option"],
  },
  execute(args, ctx) {
    const height = Math.max(200, Math.min(args.height ?? 360, 720));
    const optionJson = JSON.stringify(args.option, null, 2);
    const html = `<!doctype html><html><head><meta charset="utf-8"><script src="/vendor/echarts.min.js"></script><style>html,body{margin:0;height:100%;background:#121212;color:#ececec;font-family:system-ui}#c{width:100%;height:100vh;min-height:${height}px}</style></head><body><div id="c"></div><script>const chart=echarts.init(document.getElementById('c'),'dark');const opt=${optionJson};opt.backgroundColor=opt.backgroundColor||'transparent';chart.setOption(opt);window.addEventListener('resize',()=>chart.resize());</script></body></html>`;
    ctx.emit?.({
      type: "artifact_created",
      artifact: {
        id: `chart_${Date.now()}`,
        title: args.title,
        kind: "html",
        content: html,
      },
    });
    return {
      content: `Created interactive offline ECharts chart "${args.title}". You can also embed it inline with:\n\n\`\`\`echarts\n${optionJson}\n\`\`\``,
      metadata: { chartTitle: args.title, option: args.option },
    };
  },
};

/**
 * Free OpenStreetMap geocoding (Nominatim) + points-of-interest search (Overpass API) — ZERO API key!
 * Automatically publishes a live interactive map artifact.
 */
export const mapPlacesTool: ToolDefinition<{
  query: string;
  poiCategory?: string;
  radiusMeters?: number;
}> = {
  name: "map_places",
  description:
    "Geocode any address or place and optionally find nearby points of interest (cafes, restaurants, parks, hospitals, etc.) using free OpenStreetMap (no API key). Publishes a live interactive map artifact.",
  readOnly: true,
  timeoutMs: 20_000,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Place name, city, or address to locate." },
      poiCategory: {
        type: "string",
        description: "Optional OSM amenity/leisure tag (e.g. 'cafe', 'restaurant', 'pharmacy', 'park').",
      },
      radiusMeters: { type: "integer", description: "Search radius for POIs in meters (default 1000)." },
    },
    required: ["query"],
  },
  async execute(args, ctx) {
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(args.query)}`;
    const nomRes = await fetch(nomUrl, {
      headers: { "User-Agent": "my-harness/0.6 (local-agent)" },
      signal: ctx.signal,
    });
    if (!nomRes.ok) {
      return { content: `OpenStreetMap geocoding failed (${nomRes.status})`, isError: true };
    }
    const places = (await nomRes.json()) as Array<{
      display_name: string;
      lat: string;
      lon: string;
      type?: string;
    }>;
    if (places.length === 0) {
      return { content: `No OpenStreetMap locations found for "${args.query}".` };
    }

    const top = places[0]!;
    const lat = Number(top.lat);
    const lon = Number(top.lon);
    const markers: Array<{ name: string; lat: number; lon: number; desc?: string }> = [
      { name: args.query, lat, lon, desc: top.display_name },
    ];

    if (args.poiCategory?.trim()) {
      const radius = Math.min(args.radiusMeters ?? 1000, 5000);
      const tag = args.poiCategory.trim().replace(/[^a-z0-9_]/gi, "");
      const ql = `[out:json][timeout:10];(node["amenity"="${tag}"](around:${radius},${lat},${lon});node["leisure"="${tag}"](around:${radius},${lat},${lon}););out 15;`;
      try {
        const ovRes = await fetch("https://overpass-api.de/api/interpreter", {
          method: "POST",
          body: `data=${encodeURIComponent(ql)}`,
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          signal: ctx.signal,
        });
        if (ovRes.ok) {
          const ovData = (await ovRes.json()) as {
            elements?: Array<{ lat?: number; lon?: number; tags?: Record<string, string> }>;
          };
          for (const el of ovData.elements ?? []) {
            if (typeof el.lat === "number" && typeof el.lon === "number") {
              markers.push({
                name: el.tags?.name || tag,
                lat: el.lat,
                lon: el.lon,
                desc: el.tags?.["addr:street"] || el.tags?.cuisine || tag,
              });
            }
          }
        }
      } catch {
        // Return geocoded location even if Overpass is busy
      }
    }

    const delta = 0.015;
    const bbox = `${lon - delta},${lat - delta},${lon + delta},${lat + delta}`;
    const mapHtml = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#121212;color:#ececec;font-family:system-ui;display:flex;flex-direction:column;height:100vh}iframe{flex:1;border:none;width:100%}.bar{padding:10px 14px;background:#1c1c1c;border-top:1px solid #2c2c2c;max-height:36%;overflow:auto;font-size:12.5px}.pt{padding:4px 0;border-bottom:1px solid #262626}</style></head><body><iframe src="https://www.openstreetmap.org/export/embed.html?bbox=${encodeURIComponent(bbox)}&layer=mapnik&marker=${lat},${lon}"></iframe><div class="bar"><strong>${top.display_name.replace(/</g, "&lt;")}</strong> (${lat.toFixed(5)}, ${lon.toFixed(5)})${markers.slice(1).map((m) => `<div class="pt">• <strong>${m.name.replace(/</g, "&lt;")}</strong> — ${m.desc ?? ""} (${m.lat.toFixed(4)}, ${m.lon.toFixed(4)})</div>`).join("")}</div></body></html>`;

    ctx.emit?.({
      type: "artifact_created",
      artifact: {
        id: `map_${Date.now()}`,
        title: `Map: ${args.query}`,
        kind: "html",
        content: mapHtml,
      },
    });

    const lines = [
      `Location: **${top.display_name}** (${lat.toFixed(5)}, ${lon.toFixed(5)})`,
      `OpenStreetMap: https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}`,
    ];
    if (markers.length > 1) {
      lines.push(`\nNearby ${args.poiCategory} (${markers.length - 1} found):`);
      for (const m of markers.slice(1, 15)) {
        lines.push(`- ${m.name}${m.desc ? ` (${m.desc})` : ""} — ${m.lat.toFixed(4)}, ${m.lon.toFixed(4)}`);
      }
    }
    return { content: lines.join("\n"), metadata: { lat, lon, markers } };
  },
};

/**
 * Image generation via OpenAI Images, Replicate, or fal.ai using the key saved in Services settings.
 */
export const generateImageTool: ToolDefinition<{
  prompt: string;
  sourceImage?: string;
  outputPath?: string;
  size?: string;
}> = {
  name: "generate_image",
  description:
    "Generate or edit an image and save it to the workspace (automatically displays inline in chat and Artifacts). Works out of the box in Auto mode using OpenAI Images, Google Gemini, Hugging Face FLUX, Replicate, fal.ai, or free zero-key Pollinations FLUX. Pass `sourceImage` to edit an existing workspace image.",
  readOnly: false,
  timeoutMs: 90_000,
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Detailed visual prompt describing the image to generate or the edit to apply." },
      sourceImage: { type: "string", description: "Optional workspace path OR http(s) URL to an existing image (PNG/JPEG/WebP/HEIC/AVIF) to edit." },
      outputPath: { type: "string", description: "Optional workspace path to save the PNG (default .harness/media/generated-<id>.png)." },
      size: { type: "string", description: "Optional image size (e.g. '1024x1024', '1280x720', '1536x1024')." },
    },
    required: ["prompt"],
  },
  async execute(args, ctx) {
    const { config } = await loadHarnessConfig(ctx.workspaceDir);
    const configured = (config.imageProvider ?? "auto").toLowerCase();
    const savedKeys = await new ProviderKeyStore().readAll().catch(() => ({} as Record<string, { apiKey?: string }>));

    const openaiKey = (configured === "openai" ? config.imageApiKey : "") || process.env.OPENAI_API_KEY || savedKeys.openai?.apiKey || "";
    const geminiKey = (configured === "gemini" ? config.imageApiKey : "") || process.env.GEMINI_API_KEY || savedKeys.gemini?.apiKey || "";
    const hfKey = (configured === "huggingface" ? config.imageApiKey : "") || process.env.HF_TOKEN || savedKeys.huggingface?.apiKey || "";
    const repKey = (configured === "replicate" ? config.imageApiKey : "") || process.env.REPLICATE_API_TOKEN || "";
    const falKey = (configured === "fal" ? config.imageApiKey : "") || process.env.FAL_KEY || "";

    // Resolve active provider: if "auto" (or legacy default "openai" with no key), pick best available with free Pollinations fallback
    let provider = configured;
    let apiKey = config.imageApiKey || "";
    if (provider === "auto" || (provider === "openai" && !openaiKey && !config.imageApiKey)) {
      if (openaiKey) { provider = "openai"; apiKey = openaiKey; }
      else if (geminiKey) { provider = "gemini"; apiKey = geminiKey; }
      else if (hfKey) { provider = "huggingface"; apiKey = hfKey; }
      else if (repKey) { provider = "replicate"; apiKey = repKey; }
      else if (falKey) { provider = "fal"; apiKey = falKey; }
      else { provider = "pollinations"; apiKey = ""; }
    } else if (provider === "openai") apiKey = openaiKey;
    else if (provider === "gemini") apiKey = geminiKey;
    else if (provider === "huggingface") apiKey = hfKey;
    else if (provider === "replicate") apiKey = repKey;
    else if (provider === "fal") apiKey = falKey;

    if (provider !== "pollinations" && !apiKey) {
      return {
        content: `No API key configured for image provider "${provider}". Add your key in Settings -> Services (Image Generation), or switch Image Provider to "Auto" / "Pollinations (Free)".`,
        isError: true,
      };
    }

    const sizeMatch = String(args.size || "1024x1024").match(/^(\d+)x(\d+)$/i);
    const reqW = Math.max(256, Math.min(2048, Number(sizeMatch?.[1] || 1024)));
    const reqH = Math.max(256, Math.min(2048, Number(sizeMatch?.[2] || 1024)));

    let sourceBuf: Buffer | null = null;
    let sourceMime = "image/png";
    let sourceName = "source.png";
    if (args.sourceImage) {
      const rawSrc = args.sourceImage.trim();
      if (/^https?:\/\//i.test(rawSrc)) {
        let remoteRes: Response;
        try {
          remoteRes = await fetch(rawSrc, { redirect: "follow", signal: ctx.signal });
        } catch (err) {
          return {
            content: `Failed to download sourceImage URL "${rawSrc}": ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
        if (!remoteRes.ok) {
          return {
            content: `Failed to download sourceImage URL "${rawSrc}" (HTTP ${remoteRes.status}).`,
            isError: true,
          };
        }
        const ct = (remoteRes.headers.get("content-type") || "").toLowerCase().split(";")[0]!.trim();
        const rawBuf = Buffer.from(await remoteRes.arrayBuffer());
        if (rawBuf.byteLength === 0) {
          return { content: `Downloaded sourceImage URL "${rawSrc}" was empty.`, isError: true };
        }
        if (rawBuf.byteLength > 25 * 1024 * 1024) {
          return { content: `sourceImage URL "${rawSrc}" exceeds 25 MB limit.`, isError: true };
        }
        let urlName = "remote-source.png";
        try {
          const base = path.basename(new URL(rawSrc).pathname);
          if (base && base !== "/") urlName = base;
        } catch {}
        sourceMime = ct.startsWith("image/") ? ct : "image/jpeg";
        sourceName = urlName;
        if (needsPngTranscode(urlName, sourceMime)) {
          const tmpIn = path.join(os.tmpdir(), `lc4-url-src-${randomUUID().slice(0, 8)}`);
          const tmpOut = `${tmpIn}.png`;
          try {
            await writeFile(tmpIn, rawBuf);
            const converted = await transcodeImageToPng(tmpIn, tmpOut, ctx.workspaceDir);
            if (converted) {
              sourceBuf = converted;
              sourceMime = "image/png";
              sourceName = `${urlName.replace(/\.[^.]+$/, "")}.png`;
            } else {
              sourceBuf = rawBuf;
            }
          } finally {
            await rm(tmpIn, { force: true }).catch(() => {});
            await rm(tmpOut, { force: true }).catch(() => {});
          }
        } else {
          sourceBuf = rawBuf;
        }
      } else {
        const srcAbs = resolveSafePath(ctx.workspaceDir, rawSrc, ctx.allowedDirs);
        sourceName = path.basename(srcAbs);
        const ext = path.extname(srcAbs).toLowerCase();
        try {
          if (needsPngTranscode(sourceName)) {
            const tmpPng = path.join(os.tmpdir(), `lc4-src-${randomUUID().slice(0, 8)}.png`);
            const converted = await transcodeImageToPng(srcAbs, tmpPng, ctx.workspaceDir);
            await rm(tmpPng, { force: true }).catch(() => {});
            if (converted) {
              sourceBuf = converted;
              sourceMime = "image/png";
              sourceName = `${path.basename(sourceName, ext)}.png`;
            } else {
              sourceBuf = await readFile(srcAbs);
              sourceMime = "image/png";
            }
          } else {
            sourceBuf = await readFile(srcAbs);
            sourceMime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
          }
        } catch (err) {
          return {
            content: `Could not read sourceImage "${rawSrc}": ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }
    }

    if (sourceBuf && (provider === "pollinations" || provider === "huggingface")) {
      return {
        content: `Image editing with \`sourceImage\` requires an edit-capable provider (**OpenAI**, **Google Gemini**, **fal.ai**, or **Replicate**). The active fallback provider "${provider}" only supports text-to-image generation from scratch. Add one of those keys in Settings → Models/Services, or call \`generate_image\` without \`sourceImage\` to generate a brand-new image.`,
        isError: true,
      };
    }

    let imgBuffer: Buffer;
    if (provider === "openai") {
      let res: Response;
      if (sourceBuf) {
        const form = new FormData();
        form.append("model", "gpt-image-1");
        form.append("prompt", args.prompt);
        form.append("size", args.size || "1024x1024");
        form.append("image", new Blob([new Uint8Array(sourceBuf)], { type: sourceMime }), sourceName);
        res = await fetch("https://api.openai.com/v1/images/edits", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
          signal: ctx.signal,
        });
      } else {
        res = await fetch("https://api.openai.com/v1/images/generations", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: "gpt-image-1",
            prompt: args.prompt,
            size: args.size || "1024x1024",
          }),
          signal: ctx.signal,
        });
      }
      if (!res.ok) {
        return { content: `OpenAI Images error (${res.status}): ${await res.text()}`, isError: true };
      }
      const data = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
      const item = data.data?.[0];
      if (item?.b64_json) {
        imgBuffer = Buffer.from(item.b64_json, "base64");
      } else if (item?.url) {
        imgBuffer = Buffer.from(await (await fetch(item.url)).arrayBuffer());
      } else {
        return { content: "OpenAI Images returned no image data.", isError: true };
      }
    } else if (provider === "gemini") {
      const parts: Array<Record<string, unknown>> = [{ text: args.prompt }];
      if (sourceBuf) {
        parts.push({ inlineData: { mimeType: sourceMime, data: sourceBuf.toString("base64") } });
      }
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-exp-image-generation:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
          }),
          signal: ctx.signal,
        },
      );
      if (!res.ok) {
        return { content: `Gemini Image error (${res.status}): ${await res.text()}`, isError: true };
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
      };
      const b64 = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
      if (!b64) return { content: "Gemini returned no image data.", isError: true };
      imgBuffer = Buffer.from(b64, "base64");
    } else if (provider === "huggingface") {
      const res = await fetch(
        "https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ inputs: args.prompt, parameters: { width: reqW, height: reqH } }),
          signal: ctx.signal,
        },
      );
      if (!res.ok) {
        return { content: `Hugging Face FLUX error (${res.status}): ${await res.text()}`, isError: true };
      }
      imgBuffer = Buffer.from(await res.arrayBuffer());
    } else if (provider === "pollinations") {
      const seed = Math.floor(Math.random() * 1_000_000);
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(args.prompt)}?width=${reqW}&height=${reqH}&model=flux&nologo=true&seed=${seed}`;
      const res = await fetch(url, { redirect: "follow", signal: ctx.signal });
      if (!res.ok) {
        return { content: `Pollinations FLUX error (${res.status}): ${await res.text()}`, isError: true };
      }
      imgBuffer = Buffer.from(await res.arrayBuffer());
    } else if (provider === "fal") {
      const endpoint = sourceBuf
        ? "https://fal.run/fal-ai/flux/dev/image-to-image"
        : "https://fal.run/fal-ai/flux/schnell";
      const payload = sourceBuf
        ? { prompt: args.prompt, image_url: `data:${sourceMime};base64,${sourceBuf.toString("base64")}`, strength: 0.72 }
        : { prompt: args.prompt };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Key ${apiKey}` },
        body: JSON.stringify(payload),
        signal: ctx.signal,
      });
      if (!res.ok) {
        return { content: `fal.ai error (${res.status}): ${await res.text()}`, isError: true };
      }
      const data = (await res.json()) as { images?: Array<{ url?: string }> };
      const imgUrl = data.images?.[0]?.url;
      if (!imgUrl) return { content: "fal.ai returned no image URL.", isError: true };
      imgBuffer = Buffer.from(await (await fetch(imgUrl)).arrayBuffer());
    } else if (provider === "replicate") {
      const endpoint = sourceBuf
        ? "https://api.replicate.com/v1/models/black-forest-labs/flux-kontext-pro/predictions"
        : "https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions";
      const input = sourceBuf
        ? { prompt: args.prompt, input_image: `data:${sourceMime};base64,${sourceBuf.toString("base64")}` }
        : { prompt: args.prompt };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          Prefer: "wait",
        },
        body: JSON.stringify({ input }),
        signal: ctx.signal,
      });
      if (!res.ok) {
        return { content: `Replicate error (${res.status}): ${await res.text()}`, isError: true };
      }
      const data = (await res.json()) as { output?: string[] | string };
      const imgUrl = Array.isArray(data.output) ? data.output[0] : data.output;
      if (!imgUrl) return { content: "Replicate returned no image output.", isError: true };
      imgBuffer = Buffer.from(await (await fetch(imgUrl)).arrayBuffer());
    } else {
      return { content: `Unsupported image provider: ${provider}`, isError: true };
    }

    const relPath = args.outputPath || `.harness/media/${sourceBuf ? "edited" : "generated"}-${randomUUID().slice(0, 6)}.png`;
    const abs = resolveSafePath(ctx.workspaceDir, relPath, ctx.allowedDirs);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, imgBuffer);
    const st = await stat(abs).catch(() => null);
    const mtimeMs = Math.round(st?.mtimeMs ?? Date.now());
    const b64 = imgBuffer.toString("base64");
    const attachment: ImageAttachment = {
      kind: "image",
      mimeType: "image/png",
      dataBase64: b64,
      name: path.basename(relPath),
    };
    const title = `${sourceBuf ? "Edited" : "Generated"}: ${args.prompt.slice(0, 36)}`;
    const mediaItem: MediaOutputItem = {
      id: `img_${Date.now()}_${randomUUID().slice(0, 4)}`,
      kind: "image",
      path: relPath,
      title,
      mimeType: "image/png",
      sizeBytes: imgBuffer.byteLength,
      mtimeMs,
    };
    ctx.emit?.({ type: "media_output", item: mediaItem });
    ctx.emit?.({
      type: "artifact_created",
      artifact: {
        id: mediaItem.id,
        title,
        kind: "image",
        content: relPath,
        mediaPath: relPath,
        mtimeMs,
      },
    });
    return {
      content: `${sourceBuf ? "Edited" : "Generated"} image saved to ${relPath} (${Math.round(imgBuffer.byteLength / 1024)} KB) and displayed inline.`,
      metadata: { path: relPath, media: mediaItem, attachment },
    };
  },
};

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * Pure-Node AWS Signature Version 4 uploader for Amazon S3 & Cloudflare R2 (zero extra SDKs!).
 */
export const uploadCloudFileTool: ToolDefinition<{
  path: string;
  key?: string;
  contentType?: string;
}> = {
  name: "upload_cloud_file",
  description:
    "Upload a workspace file to your configured S3 or Cloudflare R2 bucket (Settings -> Services) and return a shareable URL.",
  readOnly: false,
  timeoutMs: 30_000,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace file path to upload." },
      key: { type: "string", description: "Optional object key inside bucket (defaults to filename)." },
      contentType: { type: "string", description: "Optional MIME content-type." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const { config } = await loadHarnessConfig(ctx.workspaceDir);
    const endpoint = (config.s3Endpoint || process.env.S3_ENDPOINT || "").replace(/\/+$/, "");
    const bucket = config.s3Bucket || process.env.S3_BUCKET || "";
    const region = config.s3Region || process.env.S3_REGION || "auto";
    const accessKey = config.s3AccessKeyId || process.env.S3_ACCESS_KEY_ID || "";
    const secretKey = config.s3SecretAccessKey || process.env.S3_SECRET_ACCESS_KEY || "";
    const publicBase = (config.s3PublicBaseUrl || process.env.S3_PUBLIC_BASE_URL || "").replace(/\/+$/, "");

    if (!endpoint || !bucket || !accessKey || !secretKey) {
      return {
        content:
          "S3/R2 cloud hosting is not configured yet. Add Endpoint, Bucket, Access Key ID, and Secret Access Key in Settings -> Services.",
        isError: true,
      };
    }

    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    const body = await readFile(abs);
    const objectKey = (args.key || path.basename(args.path)).replace(/^\/+/, "");
    const targetUrl = new URL(`${endpoint}/${bucket}/${objectKey.split("/").map(encodeURIComponent).join("/")}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);
    const contentType = args.contentType || "application/octet-stream";

    const canonicalHeaders = `host:${targetUrl.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = [
      "PUT",
      targetUrl.pathname,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(targetUrl.toString(), {
      method: "PUT",
      headers: {
        "Content-Type": contentType,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        Authorization: authorization,
      },
      body,
      signal: ctx.signal,
    });

    if (!res.ok) {
      return { content: `S3/R2 upload failed (${res.status}): ${await res.text()}`, isError: true };
    }
    const shareUrl = publicBase ? `${publicBase}/${objectKey}` : targetUrl.toString();
    return {
      content: `Uploaded "${args.path}" (${Math.round(body.byteLength / 1024)} KB) -> ${shareUrl}`,
      metadata: { url: shareUrl, key: objectKey },
    };
  },
};

function runBin(bin: string, args: string[], cwd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: 45_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

export interface AudioProbeInfo {
  durationSec?: number;
  bitrateKbps?: number;
  codec?: string;
  sampleRateHz?: number;
  channels?: number;
  formatName?: string;
  tags?: Record<string, string>;
}

/** Extract duration, codec, sample rate, channels, bitrate, and ID3/container tags via bundled/system ffprobe. */
export async function probeAudioMetadata(audioPath: string, cwd: string = path.dirname(audioPath)): Promise<AudioProbeInfo | null> {
  try {
    const { resolveFfmpegBinaries } = await import("../ffmpeg-runtime.ts");
    const fpBin = (await resolveFfmpegBinaries()).ffprobePath ?? "ffprobe";
    const res = await runBin(
      fpBin,
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", audioPath],
      cwd,
    );
    if (!res.ok || !res.stdout.trim()) return null;
    const parsed = JSON.parse(res.stdout) as {
      format?: { duration?: string; bit_rate?: string; format_name?: string; tags?: Record<string, string> };
      streams?: Array<{ codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number }>;
    };
    const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
    const dur = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
    const br = parsed.format?.bit_rate ? Math.round(Number(parsed.format.bit_rate) / 1000) : undefined;
    const sr = audioStream?.sample_rate ? Number(audioStream.sample_rate) : undefined;
    const rawTags = parsed.format?.tags ?? {};
    const tags: Record<string, string> = {};
    for (const key of ["title", "artist", "album", "genre", "date", "comment"]) {
      const hit = Object.entries(rawTags).find(([k]) => k.toLowerCase() === key);
      if (hit && hit[1]?.trim()) tags[key] = hit[1].trim();
    }
    return {
      durationSec: Number.isFinite(dur) ? Math.round((dur as number) * 10) / 10 : undefined,
      bitrateKbps: Number.isFinite(br) ? br : undefined,
      codec: audioStream?.codec_name,
      sampleRateHz: Number.isFinite(sr) ? sr : undefined,
      channels: audioStream?.channels,
      formatName: parsed.format?.format_name,
      tags: Object.keys(tags).length ? tags : undefined,
    };
  } catch {
    return null;
  }
}

export function formatAudioProbeSummary(info: AudioProbeInfo | null): string {
  if (!info) return "";
  const parts: string[] = [];
  if (info.durationSec !== undefined) {
    const mins = Math.floor(info.durationSec / 60);
    const secs = (info.durationSec % 60).toFixed(1).padStart(4, "0");
    parts.push(`Duration: ${mins}:${secs}`);
  }
  if (info.codec) parts.push(`Codec: ${info.codec}`);
  if (info.sampleRateHz) parts.push(`${Math.round(info.sampleRateHz / 100) / 10} kHz`);
  if (info.channels) parts.push(info.channels === 1 ? "Mono" : info.channels === 2 ? "Stereo" : `${info.channels}ch`);
  if (info.bitrateKbps) parts.push(`${info.bitrateKbps} kbps`);
  const tagLine = info.tags
    ? Object.entries(info.tags)
        .map(([k, v]) => `${k}=${v}`)
        .join(" · ")
    : "";
  return [parts.join(" · "), tagLine ? `Tags: ${tagLine}` : ""].filter(Boolean).join("\n");
}

async function findLocalWhisperModel(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.env.WHISPER_MODEL_PATH) candidates.push(process.env.WHISPER_MODEL_PATH);
  const dirs = [
    path.join(os.homedir(), ".lightcode4", "models"),
    path.join(os.homedir(), ".cache", "whisper"),
    path.join(os.homedir(), ".local", "share", "whisper"),
    "/opt/homebrew/share/whisper-cpp",
    "/usr/local/share/whisper-cpp",
  ];
  for (const c of candidates) {
    try {
      const st = await stat(c);
      if (st.isFile() && st.size > 0) return c;
    } catch {
      // ignore
    }
  }
  for (const dir of dirs) {
    try {
      const entries = await readdir(dir);
      const hit = entries.find((f) => /^(?:ggml-)?whisper.*\.bin$/i.test(f) || /^ggml-.*\.bin$/i.test(f));
      if (hit) return path.join(dir, hit);
    } catch {
      // ignore
    }
  }
  return null;
}

export interface TranscriptionResult {
  ok: boolean;
  text: string;
  provider: "openai-whisper" | "groq-whisper" | "gemini-audio" | "whisper-cpp" | "whisper-cli" | "none";
}

export async function transcribeAudioDetailed(
  audioPath: string,
  keys: { openaiKey?: string; groqKey?: string; geminiKey?: string; language?: string },
): Promise<TranscriptionResult> {
  if (keys.openaiKey) {
    try {
      const audioBuf = await readFile(audioPath);
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(audioBuf)]), path.basename(audioPath));
      form.append("model", "whisper-1");
      if (keys.language) form.append("language", keys.language);
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${keys.openaiKey}` },
        body: form,
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        return { ok: true, text: (data.text ?? "").trim(), provider: "openai-whisper" };
      }
    } catch {
      // try next provider
    }
  }
  if (keys.groqKey) {
    try {
      const audioBuf = await readFile(audioPath);
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(audioBuf)]), path.basename(audioPath));
      form.append("model", "whisper-large-v3-turbo");
      if (keys.language) form.append("language", keys.language);
      const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${keys.groqKey}` },
        body: form,
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        return { ok: true, text: (data.text ?? "").trim(), provider: "groq-whisper" };
      }
    } catch {
      // try next provider
    }
  }
  if (keys.geminiKey) {
    try {
      const audioBuf = await readFile(audioPath);
      if (audioBuf.byteLength > 0 && audioBuf.byteLength <= 15 * 1024 * 1024) {
        const ext = path.extname(audioPath).toLowerCase();
        const mime =
          MEDIA_MIME_BY_EXT[ext]?.mimeType ||
          (ext === ".webm" ? "audio/webm" : ext === ".mp4" ? "audio/mp4" : "audio/wav");
        const langHint = keys.language ? ` Language hint: ${keys.language}.` : "";
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(keys.geminiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: `Transcribe this speech accurately and verbatim. Return ONLY the spoken transcript text with no preamble or quotes.${langHint}` },
                    { inlineData: { mimeType: mime, data: audioBuf.toString("base64") } },
                  ],
                },
              ],
            }),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const txt = (data.candidates?.[0]?.content?.parts ?? [])
            .map((p) => p.text ?? "")
            .join("")
            .trim();
          if (txt) return { ok: true, text: txt, provider: "gemini-audio" };
        }
      }
    } catch {
      // try local whisper
    }
  }

  // Local whisper.cpp (`whisper-cli` / `whisper-cpp`) — auto-convert to 16kHz mono WAV if needed
  const whisperModel = await findLocalWhisperModel();
  if (whisperModel) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "lc4-whisper-"));
    try {
      let wavPath = audioPath;
      if (path.extname(audioPath).toLowerCase() !== ".wav") {
        const { resolveFfmpegBinaries } = await import("../ffmpeg-runtime.ts");
        const ffBin = (await resolveFfmpegBinaries()).ffmpegPath ?? "ffmpeg";
        const converted = path.join(tmpDir, "input.wav");
        const ffRes = await runBin(ffBin, ["-y", "-i", audioPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", converted], tmpDir);
        if (ffRes.ok) wavPath = converted;
      }
      for (const bin of ["whisper-cli", "whisper-cpp"]) {
        const args = ["-m", whisperModel, "-f", wavPath, "-nt"];
        if (keys.language) args.push("-l", keys.language);
        const local = await runBin(bin, args, tmpDir);
        if (local.ok && local.stdout.trim()) {
          return { ok: true, text: local.stdout.trim(), provider: "whisper-cpp" };
        }
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Local Python `whisper` CLI (reads generated .txt output file)
  const pyTmp = await mkdtemp(path.join(os.tmpdir(), "lc4-pywhisper-"));
  try {
    const args = [audioPath, "--output_format", "txt", "--output_dir", pyTmp];
    if (keys.language) args.push("--language", keys.language);
    const local = await runBin("whisper", args, path.dirname(audioPath));
    if (local.ok) {
      const txtFile = path.join(pyTmp, `${path.basename(audioPath, path.extname(audioPath))}.txt`);
      const txt = await readFile(txtFile, "utf8").catch(() => local.stdout);
      if (txt.trim()) return { ok: true, text: txt.trim(), provider: "whisper-cli" };
    }
  } finally {
    await rm(pyTmp, { recursive: true, force: true }).catch(() => {});
  }

  return {
    ok: false,
    text: "(Voice transcription requires an OpenAI, Groq, or Google Gemini API key in Models, or local `whisper-cli` / `whisper` installed.)",
    provider: "none",
  };
}

export async function transcribeAudioFile(
  audioPath: string,
  keys: { openaiKey?: string; groqKey?: string; geminiKey?: string; language?: string },
): Promise<string> {
  const res = await transcribeAudioDetailed(audioPath, keys);
  return res.text;
}

/**
 * Audio & Video analysis tool:
 * - Audio (.mp3/.wav/.m4a/.ogg): transcribes speech via OpenAI/Groq Whisper API or local whisper CLI
 * - Video (.mp4/.mov/.mkv/.webm): uses `ffmpeg` to extract key frames (sent as visual attachments
 *   + rendered as a contact-sheet artifact) plus extracts & transcribes the soundtrack.
 */
export const analyzeMediaTool: ToolDefinition<{
  path: string;
  maxFrames?: number;
}> = {
  name: "analyze_media",
  description:
    "Inspect an audio or video file in the workspace: transcribes audio (OpenAI/Groq Whisper or local whisper), and for videos extracts key frames (with ffmpeg) for visual inspection plus soundtrack transcription.",
  readOnly: true,
  timeoutMs: 60_000,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to an audio or video file." },
      maxFrames: { type: "integer", description: "Max video key frames to extract (default 4, max 8)." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path);
    const ext = path.extname(args.path).toLowerCase();
    const savedKeys = await new ProviderKeyStore().readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
    const keys = {
      openaiKey: process.env.OPENAI_API_KEY || savedKeys.openai?.apiKey || "",
      groqKey: process.env.GROQ_API_KEY || savedKeys.groq?.apiKey || "",
    };

    if ([".mp3", ".wav", ".m4a", ".ogg", ".opus", ".weba", ".flac", ".aac"].includes(ext)) {
      const [probe, transcript] = await Promise.all([
        probeAudioMetadata(abs, ctx.workspaceDir),
        transcribeAudioDetailed(abs, keys),
      ]);
      const metaSummary = formatAudioProbeSummary(probe);
      return {
        content: [
          `Audio analysis for "${args.path}":`,
          metaSummary ? `\n${metaSummary}` : "",
          `\nTranscript (${transcript.provider}):\n${transcript.text}`,
        ]
          .filter(Boolean)
          .join("\n"),
        metadata: { probe, provider: transcript.provider },
      };
    }

    if ([".mp4", ".mov", ".mkv", ".webm", ".avi"].includes(ext)) {
      const { resolveFfmpegBinaries } = await import("../ffmpeg-runtime.ts");
      const ffBin = (await resolveFfmpegBinaries()).ffmpegPath ?? "ffmpeg";
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "harness-vid-"));
      try {
        const maxFrames = Math.max(1, Math.min(args.maxFrames ?? 4, 8));
        const ffRes = await runBin(
          ffBin,
          ["-y", "-i", abs, "-vf", "fps=1/3,scale=960:-1", "-vframes", String(maxFrames), path.join(tmpDir, "frame_%02d.png")],
          ctx.workspaceDir,
        );
        const audioOut = path.join(tmpDir, "track.mp3");
        const audRes = await runBin(
          ffBin,
          ["-y", "-i", abs, "-vn", "-acodec", "libmp3lame", "-q:a", "4", audioOut],
          ctx.workspaceDir,
        );

        const files = (await readdir(tmpDir)).filter((f) => f.endsWith(".png")).sort();
        const frameDataUris: string[] = [];
        let firstFrameAttachment: ImageAttachment | undefined;
        for (const f of files) {
          const frameBuf = await readFile(path.join(tmpDir, f));
          const b64 = frameBuf.toString("base64");
          frameDataUris.push(`data:image/png;base64,${b64}`);
          if (!firstFrameAttachment) {
            firstFrameAttachment = {
              kind: "image",
              mimeType: "image/png",
              dataBase64: b64,
              name: `${path.basename(args.path)}-${f}`,
            };
          }
        }

        const transcript = audRes.ok ? await transcribeAudioFile(audioOut, keys) : "(No audio track found)";
        if (frameDataUris.length > 0) {
          const cards = frameDataUris
            .map((uri, idx) => `<figure style="margin:0"><img src="${uri}" style="width:100%;border-radius:8px;display:block"/><figcaption style="font-size:11px;color:#9ca3af;margin-top:4px">Frame ${idx + 1}</figcaption></figure>`)
            .join("");
          ctx.emit?.({
            type: "artifact_created",
            artifact: {
              id: `vid_${Date.now()}`,
              title: `Video Keyframes: ${path.basename(args.path)}`,
              kind: "html",
              content: `<!doctype html><html><body style="margin:0;padding:16px;background:#121212;color:#ececec;font-family:system-ui"><h3 style="margin:0 0 12px;font-size:14px">${path.basename(args.path)} · ${frameDataUris.length} key frames</h3><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px">${cards}</div><pre style="margin-top:14px;padding:12px;border-radius:8px;background:#1c1c1e;white-space:pre-wrap;font-size:12px">${transcript.replace(/</g, "&lt;")}</pre></body></html>`,
            },
          });
        }
        return {
          content:
            `Video "${args.path}" analyzed (${files.length} key frame(s) extracted${ffRes.ok ? "" : "; ffmpeg failed"}):\n\n` +
            `Soundtrack transcript:\n${transcript}`,
          metadata: { frameCount: files.length, attachment: firstFrameAttachment },
        };
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    return { content: `Unsupported media extension "${ext}".`, isError: true };
  },
};

/**
 * Explicitly present any generated workspace image, video, audio clip, or interactive HTML
 * preview directly inline in the chat thread and in the Artifacts panel.
 */
export const showMediaTool: ToolDefinition<{
  path: string;
  title?: string;
  openInPanel?: boolean;
}> = {
  name: "show_media",
  description:
    "Display a generated workspace image (.png/.jpg/.webp/.gif/.svg), video (.mp4/.webm/.mov), audio (.mp3/.wav/.m4a), or interactive HTML file (.html) inline in chat and in the Artifacts panel.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace-relative (or connected folder) path to the generated media or HTML file." },
      title: { type: "string", description: "Optional display title or caption." },
      openInPanel: { type: "boolean", description: "Also open in the right-side Artifacts panel (default: true for html/video, false for images)." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const item = await detectMediaItemFromPath(ctx.workspaceDir, args.path, {
      allowedDirs: ctx.allowedDirs,
      title: args.title,
      includeHtml: true,
    });
    if (!item) {
      return {
        content: `Could not display "${args.path}": file does not exist inside the workspace or is not a supported image/video/audio/html file.`,
        isError: true,
      };
    }
    ctx.emit?.({ type: "media_output", item });
    const shouldOpenPanel = args.openInPanel ?? (item.kind === "html" || item.kind === "video");
    if (shouldOpenPanel) {
      if (item.kind === "html") {
        const abs = resolveSafePath(ctx.workspaceDir, item.path, ctx.allowedDirs);
        const htmlContent = await readFile(abs, "utf8").catch(() => "");
        ctx.emit?.({
          type: "artifact_created",
          artifact: {
            id: item.id,
            title: item.title,
            kind: "html",
            content: htmlContent,
            mediaPath: item.path,
            mtimeMs: item.mtimeMs,
          },
        });
      } else {
        ctx.emit?.({
          type: "artifact_created",
          artifact: {
            id: item.id,
            title: item.title,
            kind: item.kind,
            content: item.path,
            mediaPath: item.path,
            mtimeMs: item.mtimeMs,
          },
        });
      }
    }
    const kb = item.sizeBytes ? ` (${Math.max(1, Math.round(item.sizeBytes / 1024))} KB)` : "";
    return {
      content: `Displayed ${item.kind} "${item.title}" from ${item.path}${kb} inline in chat.`,
      metadata: { media: item },
    };
  },
};

export const transcribeAudioTool: ToolDefinition<{
  path: string;
  language?: string;
}> = {
  name: "transcribe_audio",
  description:
    "Transcribe and inspect an audio file (.mp3, .wav, .m4a, .flac, .ogg, .aac, .opus) using OpenAI Whisper, Groq Whisper, or local whisper.cpp / whisper CLI, plus ffprobe audio metadata (duration, codec, sample rate, bitrate, tags).",
  readOnly: true,
  timeoutMs: 90_000,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Workspace-relative (or connected folder) path to the audio file." },
      language: { type: "string", description: "Optional ISO-639-1 language code (e.g. 'en', 'es', 'fr')." },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const abs = resolveSafePath(ctx.workspaceDir, args.path, ctx.allowedDirs);
    const savedKeys = await new ProviderKeyStore().readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
    const keys = {
      openaiKey: process.env.OPENAI_API_KEY || savedKeys.openai?.apiKey || "",
      groqKey: process.env.GROQ_API_KEY || savedKeys.groq?.apiKey || "",
      language: args.language,
    };
    const [probe, res] = await Promise.all([
      probeAudioMetadata(abs, ctx.workspaceDir),
      transcribeAudioDetailed(abs, keys),
    ]);
    const metaSummary = formatAudioProbeSummary(probe);
    return {
      content: [
        `Audio: "${args.path}"`,
        metaSummary ? `\n${metaSummary}` : "",
        `\nTranscript (${res.provider}):\n${res.text}`,
      ]
        .filter(Boolean)
        .join("\n"),
      metadata: { probe, provider: res.provider, ok: res.ok },
    };
  },
};

/**
 * Real AI generative video tool (`generate_video`):
 * Auto-cascades across Google Gemini Veo, fal.ai (Kling / Wan), and Replicate (MiniMax / Wan)
 * so agents generate genuine motion video instead of faking a static still-image slideshow.
 */
export const generateVideoTool: ToolDefinition<{
  prompt: string;
  sourceImage?: string;
  durationSeconds?: number;
  aspectRatio?: string;
  outputPath?: string;
}> = {
  name: "generate_video",
  description:
    "Generate a real AI motion video (.mp4) from a text prompt (and optional sourceImage for image-to-video) using Google Veo (Gemini API), fal.ai (Kling/Wan), or Replicate, and display it cleanly inline in chat. NEVER fake a cinematic AI video by stretching a single still image with ffmpeg when this tool is needed.",
  readOnly: false,
  timeoutMs: 240_000,
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Detailed cinematic prompt describing motion, camera movement, lighting, and subject." },
      sourceImage: { type: "string", description: "Optional workspace path or https:// URL of a starting frame for image-to-video." },
      durationSeconds: { type: "integer", description: "Target clip duration in seconds (default 5, typically 5 or 8)." },
      aspectRatio: { type: "string", description: "Aspect ratio: '16:9' (default), '9:16', or '1:1'." },
      outputPath: { type: "string", description: "Optional workspace path to save the MP4 (default .harness/media/video-<id>.mp4)." },
    },
    required: ["prompt"],
  },
  async execute(args, ctx) {
    const { config } = await loadHarnessConfig(ctx.workspaceDir);
    const savedKeys = await new ProviderKeyStore().readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
    const geminiKey = process.env.GEMINI_API_KEY || savedKeys.gemini?.apiKey || "";
    const falKey = process.env.FAL_KEY || (config.imageProvider === "fal" ? config.imageApiKey : "") || "";
    const repKey = process.env.REPLICATE_API_TOKEN || (config.imageProvider === "replicate" ? config.imageApiKey : "") || "";

    const duration = Math.max(4, Math.min(args.durationSeconds ?? 5, 10));
    const aspectRatio = args.aspectRatio || "16:9";

    let sourceDataUri: string | undefined;
    if (args.sourceImage?.trim()) {
      const rawSrc = args.sourceImage.trim();
      if (/^https?:\/\//i.test(rawSrc)) {
        sourceDataUri = rawSrc;
      } else {
        const srcAbs = resolveSafePath(ctx.workspaceDir, rawSrc, ctx.allowedDirs);
        const buf = await readFile(srcAbs);
        const ext = path.extname(srcAbs).toLowerCase();
        const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
        sourceDataUri = `data:${mime};base64,${buf.toString("base64")}`;
      }
    }

    let videoBuf: Buffer | null = null;
    let usedProvider = "";
    const errors: string[] = [];

    // 1. Google Gemini Veo 2 (long-running operation -> poll -> download MP4)
    if (!videoBuf && geminiKey) {
      try {
        const startRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/veo-2.0-generate-001:predictLongRunning?key=${encodeURIComponent(geminiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              instances: [{ prompt: args.prompt }],
              parameters: { aspectRatio, durationSeconds: duration },
            }),
            signal: ctx.signal,
          },
        );
        if (startRes.ok) {
          const op = (await startRes.json()) as { name?: string };
          if (op.name) {
            for (let i = 0; i < 40; i++) {
              await new Promise((r) => setTimeout(r, 4000));
              const pollRes = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/${op.name}?key=${encodeURIComponent(geminiKey)}`,
                { signal: ctx.signal },
              );
              if (!pollRes.ok) break;
              const poll = (await pollRes.json()) as {
                done?: boolean;
                error?: { message?: string };
                response?: {
                  generateVideoResponse?: {
                    generatedSamples?: Array<{ video?: { uri?: string } }>;
                  };
                };
              };
              if (poll.error) {
                errors.push(`Veo: ${poll.error.message || "generation failed"}`);
                break;
              }
              if (poll.done) {
                const vidUri = poll.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
                if (vidUri) {
                  const dlUrl = vidUri.includes("?") ? `${vidUri}&key=${encodeURIComponent(geminiKey)}` : `${vidUri}?key=${encodeURIComponent(geminiKey)}`;
                  const dlRes = await fetch(dlUrl, { redirect: "follow", signal: ctx.signal });
                  if (dlRes.ok) {
                    videoBuf = Buffer.from(await dlRes.arrayBuffer());
                    usedProvider = "Google Veo 2";
                  }
                }
                break;
              }
            }
          }
        } else {
          errors.push(`Google Veo (${startRes.status}): ${(await startRes.text()).slice(0, 180)}`);
        }
      } catch (err) {
        errors.push(`Google Veo: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. fal.ai Kling Video (text-to-video or image-to-video)
    if (!videoBuf && falKey) {
      try {
        const endpoint = sourceDataUri
          ? "https://fal.run/fal-ai/kling-video/v1.6/standard/image-to-video"
          : "https://fal.run/fal-ai/kling-video/v1.6/standard/text-to-video";
        const payload = sourceDataUri
          ? { prompt: args.prompt, image_url: sourceDataUri, duration: String(duration <= 5 ? 5 : 10), aspect_ratio: aspectRatio }
          : { prompt: args.prompt, duration: String(duration <= 5 ? 5 : 10), aspect_ratio: aspectRatio };
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Key ${falKey}` },
          body: JSON.stringify(payload),
          signal: ctx.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { video?: { url?: string } };
          if (data.video?.url) {
            const dlRes = await fetch(data.video.url, { signal: ctx.signal });
            if (dlRes.ok) {
              videoBuf = Buffer.from(await dlRes.arrayBuffer());
              usedProvider = "fal.ai Kling";
            }
          }
        } else {
          errors.push(`fal.ai (${res.status}): ${(await res.text()).slice(0, 180)}`);
        }
      } catch (err) {
        errors.push(`fal.ai: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 3. Replicate (MiniMax Video-01)
    if (!videoBuf && repKey) {
      try {
        const res = await fetch("https://api.replicate.com/v1/models/minimax/video-01/predictions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${repKey}`, Prefer: "wait" },
          body: JSON.stringify({
            input: {
              prompt: args.prompt,
              ...(sourceDataUri ? { first_frame_image: sourceDataUri } : {}),
            },
          }),
          signal: ctx.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { output?: string | string[] };
          const vidUrl = Array.isArray(data.output) ? data.output[0] : data.output;
          if (vidUrl) {
            const dlRes = await fetch(vidUrl, { signal: ctx.signal });
            if (dlRes.ok) {
              videoBuf = Buffer.from(await dlRes.arrayBuffer());
              usedProvider = "Replicate MiniMax";
            }
          }
        } else {
          errors.push(`Replicate (${res.status}): ${(await res.text()).slice(0, 180)}`);
        }
      } catch (err) {
        errors.push(`Replicate: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!videoBuf || videoBuf.byteLength === 0) {
      const hasAnyKey = Boolean(geminiKey || falKey || repKey);
      return {
        content: hasAnyKey
          ? `Real AI video generation failed across configured providers (${errors.join(" | ")}). Tell the user honestly why it failed — do NOT silently substitute a static still-image slideshow unless they explicitly ask for one.`
          : "No AI video generation provider is configured yet. Add a **Google Gemini API key** (Veo 2), **fal.ai key** (Kling/Wan), or **Replicate token** in Settings → Models/Services to generate real AI motion videos. Be transparent with the user — do NOT silently fake a cinematic AI video by turning a single still image into a static ffmpeg clip unless they explicitly ask for a slideshow or Remotion animation.",
        isError: true,
      };
    }

    const relPath = args.outputPath || `.harness/media/video-${randomUUID().slice(0, 6)}.mp4`;
    const abs = resolveSafePath(ctx.workspaceDir, relPath, ctx.allowedDirs);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, videoBuf);
    const st = await stat(abs).catch(() => null);
    const mtimeMs = Math.round(st?.mtimeMs ?? Date.now());
    const title = args.prompt.slice(0, 48);
    const mediaItem: MediaOutputItem = {
      id: `vid_${Date.now()}_${randomUUID().slice(0, 4)}`,
      kind: "video",
      path: relPath,
      title,
      mimeType: "video/mp4",
      sizeBytes: videoBuf.byteLength,
      mtimeMs,
    };
    ctx.emit?.({ type: "media_output", item: mediaItem });
    return {
      content: `Generated real AI video via ${usedProvider} saved to ${relPath} (${Math.max(1, Math.round(videoBuf.byteLength / 1024))} KB) and displayed inline.`,
      metadata: { path: relPath, provider: usedProvider, media: mediaItem },
    };
  },
};

export function createRichMediaTools(): ToolDefinition[] {
  return [
    createChartTool as ToolDefinition,
    mapPlacesTool as ToolDefinition,
    generateImageTool as ToolDefinition,
    generateVideoTool as ToolDefinition,
    showMediaTool as ToolDefinition,
    uploadCloudFileTool as ToolDefinition,
    analyzeMediaTool as ToolDefinition,
    transcribeAudioTool as ToolDefinition,
  ];
}
