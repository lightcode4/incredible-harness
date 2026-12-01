import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadHarnessConfig } from "../config.ts";
import { ProviderKeyStore } from "../providers/registry.ts";
import { resolveSafePath } from "./builtins.ts";
import type { ImageAttachment, ToolDefinition } from "../types.ts";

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
    ctx.emit({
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

    ctx.emit({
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
    "Generate or edit an image using OpenAI Images, Replicate, or fal.ai (configured in Settings -> Services) and save it to the workspace. Pass `sourceImage` to edit an existing workspace image.",
  readOnly: false,
  timeoutMs: 60_000,
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Detailed visual prompt describing the image to generate or the edit to apply." },
      sourceImage: { type: "string", description: "Optional workspace path to an existing image (PNG/JPEG/WebP) to edit." },
      outputPath: { type: "string", description: "Optional workspace path to save the PNG (default .harness/generated-<id>.png)." },
      size: { type: "string", description: "Optional image size (e.g. '1024x1024')." },
    },
    required: ["prompt"],
  },
  async execute(args, ctx) {
    const { config } = await loadHarnessConfig(ctx.workspaceDir);
    const provider = (config.imageProvider ?? "openai").toLowerCase();
    const savedKeys = await new ProviderKeyStore().readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
    const apiKey =
      config.imageApiKey ||
      (provider === "openai"
        ? process.env.OPENAI_API_KEY || savedKeys.openai?.apiKey
        : provider === "replicate"
          ? process.env.REPLICATE_API_TOKEN
          : process.env.FAL_KEY) ||
      "";

    if (!apiKey) {
      return {
        content: `No API key configured for image provider "${provider}". Add your key in Settings -> Services (Image Generation).`,
        isError: true,
      };
    }

    let sourceBuf: Buffer | null = null;
    let sourceMime = "image/png";
    let sourceName = "source.png";
    if (args.sourceImage) {
      const srcAbs = resolveSafePath(ctx.workspaceDir, args.sourceImage);
      sourceBuf = await readFile(srcAbs);
      sourceName = path.basename(srcAbs);
      const ext = path.extname(srcAbs).toLowerCase();
      sourceMime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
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

    const relPath = args.outputPath || `.harness/${sourceBuf ? "edited" : "generated"}-${randomUUID().slice(0, 6)}.png`;
    const abs = resolveSafePath(ctx.workspaceDir, relPath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, imgBuffer);
    const b64 = imgBuffer.toString("base64");
    const attachment: ImageAttachment = {
      kind: "image",
      mimeType: "image/png",
      dataBase64: b64,
      name: path.basename(relPath),
    };
    ctx.emit({
      type: "artifact_created",
      artifact: {
        id: `img_${Date.now()}`,
        title: `${sourceBuf ? "Edited" : "Generated"}: ${args.prompt.slice(0, 32)}`,
        kind: "html",
        content: `<!doctype html><html><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#121212"><img src="data:image/png;base64,${b64}" style="max-width:100%;max-height:100vh;border-radius:10px"/></body></html>`,
      },
    });
    return {
      content: `${sourceBuf ? "Edited" : "Generated"} image saved to ${relPath} (${Math.round(imgBuffer.byteLength / 1024)} KB).`,
      metadata: { path: relPath, attachment },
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

async function transcribeAudioFile(
  audioPath: string,
  keys: { openaiKey?: string; groqKey?: string },
): Promise<string> {
  if (keys.openaiKey) {
    const audioBuf = await readFile(audioPath);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audioBuf)]), path.basename(audioPath));
    form.append("model", "whisper-1");
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.openaiKey}` },
      body: form,
    });
    if (res.ok) {
      const data = (await res.json()) as { text?: string };
      return data.text ?? "";
    }
  }
  if (keys.groqKey) {
    const audioBuf = await readFile(audioPath);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audioBuf)]), path.basename(audioPath));
    form.append("model", "whisper-large-v3-turbo");
    const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.groqKey}` },
      body: form,
    });
    if (res.ok) {
      const data = (await res.json()) as { text?: string };
      return data.text ?? "";
    }
  }
  // Optional local whisper / whisper-cli fallback
  for (const bin of ["whisper", "whisper-cli"]) {
    const local = await runBin(bin, [audioPath, "--output_format", "txt", "--output_dir", os.tmpdir()], path.dirname(audioPath));
    if (local.ok && local.stdout.trim()) return local.stdout.trim();
  }
  return "(Audio transcription requires an OpenAI or Groq key in Models, or local `whisper` CLI.)";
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

    if ([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"].includes(ext)) {
      const transcript = await transcribeAudioFile(abs, keys);
      return { content: `Audio transcript for "${args.path}":\n\n${transcript}` };
    }

    if ([".mp4", ".mov", ".mkv", ".webm", ".avi"].includes(ext)) {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "harness-vid-"));
      try {
        const maxFrames = Math.max(1, Math.min(args.maxFrames ?? 4, 8));
        const ffRes = await runBin(
          "ffmpeg",
          ["-y", "-i", abs, "-vf", "fps=1/3,scale=960:-1", "-vframes", String(maxFrames), path.join(tmpDir, "frame_%02d.png")],
          ctx.workspaceDir,
        );
        const audioOut = path.join(tmpDir, "track.mp3");
        const audRes = await runBin(
          "ffmpeg",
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
          ctx.emit({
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

export function createRichMediaTools(): ToolDefinition[] {
  return [
    createChartTool as ToolDefinition,
    mapPlacesTool as ToolDefinition,
    generateImageTool as ToolDefinition,
    uploadCloudFileTool as ToolDefinition,
    analyzeMediaTool as ToolDefinition,
  ];
}
