import { createWriteStream, existsSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface HfModelSummary {
  id: string;
  author: string;
  name: string;
  downloads: number;
  likes: number;
  gated: boolean;
  isPrivate: boolean;
  pipelineTag: string;
  lastModified: string;
  tags: string[];
  url: string;
}

export interface HfGgufFile {
  path: string;
  filename: string;
  sizeBytes: number;
  quantization: string;
  recommended: boolean;
  isMmproj: boolean;
  url: string;
}

export interface CuratedGgufModel {
  id: string;
  name: string;
  repo: string;
  filename: string;
  url: string;
  sizeLabel: string;
  params: string;
  tags: string[];
  description: string;
}

export interface DownloadProgress {
  filename: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
}

export interface DownloadGgufOptions {
  url: string;
  filename?: string;
  destDir?: string;
  hfToken?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  fetchImpl?: typeof fetch;
  /** Number of parallel HTTP Range connections for large files (default: 8). */
  connections?: number;
}

const NON_LLM_PIPELINES = new Set([
  "text-to-speech",
  "automatic-speech-recognition",
  "text-to-audio",
  "audio-to-audio",
  "text-to-image",
  "image-to-image",
  "image-to-video",
  "text-to-video",
  "feature-extraction",
  "sentence-similarity",
]);

const QUANT_PRIORITY: Record<string, number> = {
  Q4_K_M: 1,
  Q4_K_S: 2,
  IQ4_XS: 3,
  Q5_K_M: 4,
  Q5_K_S: 5,
  Q6_K: 6,
  Q8_0: 7,
  Q4_0: 8,
  Q3_K_M: 9,
  Q3_K_L: 10,
  Q2_K: 11,
  F16: 20,
  BF16: 21,
  F32: 22,
};

/** Extract GGUF quantization label (e.g. Q4_K_M, IQ4_XS, Q8_0) from a filename. */
export function extractQuantization(filename: string): string {
  const base = path.basename(filename);
  if (/mmproj/i.test(base)) return "MMPROJ";
  const m = base.match(/(?:^|[-_.])((?:UD-)?I?Q[1-8](?:_[01K])?(?:_(?:XXS|XS|XL|NL|[SML]))?|B?F(?:16|32)|FP16|MXFP4)(?:[-_.]|\.gguf$)/i);
  return m?.[1] ? m[1].toUpperCase() : "GGUF";
}

export function resolveDefaultModelsDir(): string {
  const home = os.homedir();
  const cap = path.join(home, "Models");
  if (existsSync(cap)) return cap;
  return path.join(home, "models");
}

/**
 * Search Hugging Face Hub for downloadable GGUF models (no API key needed for public repos;
 * pass `hfToken` or `process.env.HF_TOKEN` for gated/private repos).
 */
export async function searchHuggingFaceGguf(options: {
  query?: string;
  sort?: "downloads" | "likes" | "trendingScore" | "lastModified";
  limit?: number;
  onlyLlm?: boolean;
  hfToken?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<HfModelSummary[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const limit = Math.max(1, Math.min(options.limit ?? 24, 60));
  const sort = options.sort ?? "downloads";
  const onlyLlm = options.onlyLlm ?? true;

  const params = new URLSearchParams({
    filter: "gguf",
    sort,
    direction: "-1",
    limit: String(onlyLlm ? Math.min(80, limit + 16) : limit),
  });
  if (options.query?.trim()) {
    params.set("search", options.query.trim());
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const token = options.hfToken || process.env.HF_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetchImpl(`https://huggingface.co/api/models?${params.toString()}`, {
    headers,
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Hugging Face search failed (${res.status} ${res.statusText})`);
  }
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  const out: HfModelSummary[] = [];

  for (const item of Array.isArray(raw) ? raw : []) {
    const id = String(item.id ?? item.modelId ?? "");
    if (!id || !id.includes("/")) continue;
    const pipelineTag = String(item.pipeline_tag ?? "");
    const tags = Array.isArray(item.tags) ? item.tags.map(String) : [];
    if (onlyLlm && pipelineTag && NON_LLM_PIPELINES.has(pipelineTag)) continue;
    if (onlyLlm && tags.some((t) => t === "text-to-speech" || t === "text-to-image" || t === "audio.cpp")) continue;

    const [author = "", ...rest] = id.split("/");
    out.push({
      id,
      author,
      name: rest.join("/") || id,
      downloads: Number(item.downloads ?? 0),
      likes: Number(item.likes ?? 0),
      gated: Boolean(item.gated && item.gated !== false),
      isPrivate: Boolean(item.private),
      pipelineTag,
      lastModified: String(item.lastModified ?? item.createdAt ?? ""),
      tags: tags.filter((t) => !t.startsWith("base_model:") && !t.startsWith("region:") && !t.startsWith("arxiv:")).slice(0, 8),
      url: `https://huggingface.co/${id}`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * List downloadable `.gguf` files (with exact byte sizes & quantizations) inside a Hugging Face repo.
 */
export async function listHuggingFaceRepoFiles(options: {
  repo: string;
  revision?: string;
  hfToken?: string;
  fetchImpl?: typeof fetch;
}): Promise<HfGgufFile[]> {
  const repo = options.repo.trim();
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid Hugging Face repository ID: "${repo}"`);
  }
  const revision = (options.revision ?? "main").trim() || "main";
  if (!/^[a-zA-Z0-9._/-]+$/.test(revision)) {
    throw new Error(`Invalid revision: "${revision}"`);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = options.hfToken || process.env.HF_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetchImpl(
    `https://huggingface.co/api/models/${repo}/tree/${encodeURIComponent(revision)}?recursive=true`,
    { headers, signal: AbortSignal.timeout(12_000) },
  );
  if (!res.ok) {
    throw new Error(`Failed to list files for ${repo} (${res.status} ${res.statusText})`);
  }
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  const files: HfGgufFile[] = [];

  for (const entry of Array.isArray(raw) ? raw : []) {
    if (entry.type !== "file") continue;
    const relPath = String(entry.path ?? "");
    if (!relPath.toLowerCase().endsWith(".gguf")) continue;
    const lfs = entry.lfs as Record<string, unknown> | undefined;
    const sizeBytes = Number(lfs?.size ?? entry.size ?? 0);
    const filename = path.basename(relPath);
    const isMmproj = /mmproj/i.test(filename);
    const quantization = extractQuantization(filename);
    const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
    files.push({
      path: relPath,
      filename,
      sizeBytes,
      quantization,
      recommended: !isMmproj && quantization === "Q4_K_M",
      isMmproj,
      url: `https://huggingface.co/${repo}/resolve/${encodeURIComponent(revision)}/${encodedPath}`,
    });
  }

  // If no Q4_K_M exists, mark the highest-priority non-mmproj quantization as recommended
  if (files.length > 0 && !files.some((f) => f.recommended)) {
    const best = files
      .filter((f) => !f.isMmproj)
      .sort((a, b) => (QUANT_PRIORITY[a.quantization] ?? 99) - (QUANT_PRIORITY[b.quantization] ?? 99))[0];
    if (best) best.recommended = true;
  }

  files.sort((a, b) => {
    if (a.isMmproj !== b.isMmproj) return a.isMmproj ? 1 : -1;
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    const pa = QUANT_PRIORITY[a.quantization] ?? 50;
    const pb = QUANT_PRIORITY[b.quantization] ?? 50;
    if (pa !== pb) return pa - pb;
    return a.sizeBytes - b.sizeBytes;
  });

  return files;
}

export const CURATED_GGUF_MODELS: CuratedGgufModel[] = [
  {
    id: "qwen2.5-coder-3b",
    name: "Qwen2.5-Coder 3B Instruct (Q4_K_M)",
    repo: "Qwen/Qwen2.5-Coder-3B-Instruct-GGUF",
    filename: "qwen2.5-coder-3b-instruct-q4_k_m.gguf",
    url: "https://huggingface.co/Qwen/Qwen2.5-Coder-3B-Instruct-GGUF/resolve/main/qwen2.5-coder-3b-instruct-q4_k_m.gguf",
    sizeLabel: "~1.9 GB",
    params: "3B",
    tags: ["coding", "recommended", "fast"],
    description: "Fast local coding & tool-calling model ideal for Apple Silicon laptops.",
  },
  {
    id: "qwen2.5-coder-7b",
    name: "Qwen2.5-Coder 7B Instruct (Q4_K_M)",
    repo: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
    filename: "qwen2.5-coder-7b-instruct-q4_k_m.gguf",
    url: "https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/main/qwen2.5-coder-7b-instruct-q4_k_m.gguf",
    sizeLabel: "~4.7 GB",
    params: "7B",
    tags: ["coding", "strong"],
    description: "High-accuracy local coding agent model with strong multi-file editing.",
  },
  {
    id: "qwen2.5-coder-1.5b",
    name: "Qwen2.5-Coder 1.5B Instruct (Q4_K_M)",
    repo: "Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF",
    filename: "qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
    url: "https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
    sizeLabel: "~1.0 GB",
    params: "1.5B",
    tags: ["coding", "lightweight"],
    description: "Ultra-fast lightweight coder that fits comfortably in 2 GB RAM.",
  },
  {
    id: "llama-3.2-3b",
    name: "Llama 3.2 3B Instruct (Q4_K_M)",
    repo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    filename: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    sizeLabel: "~2.0 GB",
    params: "3B",
    tags: ["general", "fast"],
    description: "Snappy general-purpose instruction model for chat & summarization.",
  },
  {
    id: "deepseek-r1-1.5b",
    name: "DeepSeek-R1 Distill Qwen 1.5B (Q4_K_M)",
    repo: "bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF",
    filename: "DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf",
    url: "https://huggingface.co/bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF/resolve/main/DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf",
    sizeLabel: "~1.1 GB",
    params: "1.5B",
    tags: ["reasoning", "lightweight"],
    description: "Compact chain-of-thought reasoning model for local experimentation.",
  },
  {
    id: "smollm2-360m",
    name: "SmolLM2 360M Instruct (Q8_0)",
    repo: "bartowski/SmolLM2-360M-Instruct-GGUF",
    filename: "SmolLM2-360M-Instruct-Q8_0.gguf",
    url: "https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/main/SmolLM2-360M-Instruct-Q8_0.gguf",
    sizeLabel: "~386 MB",
    params: "360M",
    tags: ["tiny", "instant"],
    description: "Tiny sub-400 MB model for instant offline testing and rapid eval loops.",
  },
];

export function resolveCuratedOrUrl(input: string): { url: string; filename: string } {
  const preset = CURATED_GGUF_MODELS.find(
    (m) => m.id.toLowerCase() === input.trim().toLowerCase(),
  );
  if (preset) return { url: preset.url, filename: preset.filename };

  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error(
      `Unknown model preset "${input}" and not a valid URL. Available presets: ${CURATED_GGUF_MODELS.map((m) => m.id).join(", ")}`,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Download URL must use http:// or https://");
  }
  const base = path.basename(parsed.pathname) || "model.gguf";
  const safeName = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return {
    url: parsed.toString(),
    filename: safeName.toLowerCase().endsWith(".gguf") ? safeName : `${safeName}.gguf`,
  };
}

const MULTI_CONN_MIN_BYTES = 8 * 1024 * 1024; // 8 MB threshold for parallel Range download
const FALLBACK_SINGLE_STREAM = Symbol("FALLBACK_SINGLE_STREAM");

/**
 * Streams a `.gguf` model download into `destDir` (default: `~/models`) using a
 * `.part` staging file and atomic rename on completion.
 * Automatically accelerates large files (>= 8 MB) with parallel HTTP Range connections
 * (default 8x) when the CDN supports `Accept-Ranges: bytes`, with seamless single-stream fallback.
 */
export async function downloadGgufModel(
  options: DownloadGgufOptions,
): Promise<{ path: string; filename: string; bytes: number }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const destDir = path.resolve(options.destDir ?? resolveDefaultModelsDir());
  const rawFilename =
    options.filename ?? path.basename(new URL(options.url).pathname) ?? "model.gguf";
  const safeName = rawFilename.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safeName || safeName.startsWith(".")) {
    throw new Error(`Invalid target filename: "${rawFilename}"`);
  }

  await mkdir(destDir, { recursive: true });
  const finalPath = path.join(destDir, safeName);
  const partPath = `${finalPath}.part`;

  const headers: Record<string, string> = {};
  const hfToken = options.hfToken || process.env.HF_TOKEN;
  if (hfToken) {
    headers.Authorization = `Bearer ${hfToken}`;
  }

  const maxConns = Math.max(1, Math.min(16, Math.floor(options.connections ?? 8)));
  const startedAt = Date.now();
  let lastEmit = 0;

  // Attempt parallel HTTP Range download when maxConns > 1 and server supports Accept-Ranges: bytes
  if (maxConns > 1) {
    try {
      const headRes = await fetchImpl(options.url, {
        method: "HEAD",
        headers,
        redirect: "follow",
        signal: options.signal,
      });
      const acceptRanges = (headRes.headers.get("accept-ranges") ?? "").toLowerCase();
      const totalBytes = Number(headRes.headers.get("content-length") ?? 0);
      const resolvedUrl = headRes.url || options.url;

      if (headRes.ok && acceptRanges.includes("bytes") && totalBytes >= MULTI_CONN_MIN_BYTES) {
        const numChunks = Math.min(maxConns, Math.max(2, Math.ceil(totalBytes / (4 * 1024 * 1024))));
        const chunkSize = Math.ceil(totalBytes / numChunks);
        const fh = await open(partPath, "w+");
        let downloadedBytes = 0;
        const chunkHeaders: Record<string, string> = {};
        // Forward auth header only if resolved URL stays on same origin (CDN signed URLs reject extra Authorization)
        try {
          if (hfToken && new URL(resolvedUrl).origin === new URL(options.url).origin) {
            chunkHeaders.Authorization = `Bearer ${hfToken}`;
          }
        } catch {}

        const emitProgress = (force = false) => {
          if (!options.onProgress) return;
          const now = Date.now();
          if (!force && now - lastEmit < 120 && downloadedBytes < totalBytes) return;
          lastEmit = now;
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          options.onProgress({
            filename: safeName,
            downloadedBytes,
            totalBytes,
            percent: Math.min(100, (downloadedBytes / totalBytes) * 100),
            bytesPerSec: Math.round(downloadedBytes / elapsedSec),
          });
        };

        try {
          await fh.truncate(totalBytes);
          const ranges: Array<{ start: number; end: number }> = [];
          for (let i = 0; i < numChunks; i++) {
            const start = i * chunkSize;
            const end = Math.min(totalBytes - 1, start + chunkSize - 1);
            if (start <= end) ranges.push({ start, end });
          }

          await Promise.all(
            ranges.map(async ({ start, end }) => {
              let cursor = start;
              const maxRetries = 3;
              for (let attempt = 0; attempt <= maxRetries; attempt++) {
                if (options.signal?.aborted) {
                  throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
                }
                try {
                  const rRes = await fetchImpl(resolvedUrl, {
                    headers: { ...chunkHeaders, Range: `bytes=${cursor}-${end}` },
                    redirect: "follow",
                    signal: options.signal,
                  });
                  if (rRes.status === 200) {
                    rRes.body?.cancel().catch(() => {});
                    throw FALLBACK_SINGLE_STREAM;
                  }
                  if (rRes.status !== 206 || !rRes.body) {
                    throw new Error(`Range chunk failed (${rRes.status}) for bytes=${cursor}-${end}`);
                  }
                  const reader = rRes.body.getReader();
                  while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (!value || value.byteLength === 0) continue;
                    const writeLen = Math.min(value.byteLength, end - cursor + 1);
                    if (writeLen <= 0) break;
                    await fh.write(value, 0, writeLen, cursor);
                    cursor += writeLen;
                    downloadedBytes += writeLen;
                    emitProgress();
                  }
                  if (cursor > end) return;
                  throw new Error(`Truncated chunk at ${cursor}/${end}`);
                } catch (err) {
                  if (err === FALLBACK_SINGLE_STREAM) throw err;
                  if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
                  if (attempt === maxRetries) throw err;
                  await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
                }
              }
            }),
          );

          await fh.close();
          await rename(partPath, finalPath);
          emitProgress(true);
          return { path: finalPath, filename: safeName, bytes: downloadedBytes };
        } catch (err) {
          await fh.close().catch(() => {});
          await rm(partPath, { force: true }).catch(() => {});
          if (err !== FALLBACK_SINGLE_STREAM) throw err;
        }
      }
    } catch (err) {
      if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      // If HEAD isn't supported or failed transiently, fall back cleanly to single-stream GET
    }
  }

  const res = await fetchImpl(options.url, {
    headers,
    redirect: "follow",
    signal: options.signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status} ${res.statusText}) for ${options.url}`);
  }

  const totalBytes = Number(res.headers.get("content-length") ?? 0);
  const reader = res.body.getReader();
  const writer = createWriteStream(partPath);
  let downloadedBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      downloadedBytes += value.byteLength;
      if (!writer.write(value)) {
        await new Promise<void>((resolve) => writer.once("drain", resolve));
      }
      const now = Date.now();
      if (options.onProgress && (now - lastEmit >= 120 || downloadedBytes === totalBytes)) {
        lastEmit = now;
        const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
        options.onProgress({
          filename: safeName,
          downloadedBytes,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(100, (downloadedBytes / totalBytes) * 100) : 0,
          bytesPerSec: Math.round(downloadedBytes / elapsedSec),
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });

    await rename(partPath, finalPath);
    options.onProgress?.({
      filename: safeName,
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      percent: 100,
      bytesPerSec: Math.round(
        downloadedBytes / Math.max(0.05, (Date.now() - startedAt) / 1000),
      ),
    });

    return { path: finalPath, filename: safeName, bytes: downloadedBytes };
  } catch (err) {
    writer.destroy();
    await rm(partPath, { force: true }).catch(() => {});
    throw err;
  }
}
