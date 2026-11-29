import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  fetchImpl?: typeof fetch;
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

/**
 * Streams a `.gguf` model download into `destDir` (default: `~/models`) using a
 * `.part` staging file and atomic rename on completion.
 */
export async function downloadGgufModel(
  options: DownloadGgufOptions,
): Promise<{ path: string; filename: string; bytes: number }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const destDir = path.resolve(options.destDir ?? path.join(os.homedir(), "models"));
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
  if (process.env.HF_TOKEN) {
    headers.Authorization = `Bearer ${process.env.HF_TOKEN}`;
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
  const startedAt = Date.now();
  let downloadedBytes = 0;
  let lastEmit = 0;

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
