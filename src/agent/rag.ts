import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export interface CodeChunk {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  symbols: string[];
  content: string;
  tokenCount: number;
}

export interface CodeSearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  symbols: string[];
  snippet: string;
}

interface PersistedIndex {
  version: number;
  indexedAt: number;
  fileCount: number;
  chunks: CodeChunk[];
}

const SKIP_DIRS = new Set([".git", "node_modules", ".harness", "dist", ".next", "build", "coverage"]);
const MAX_FILE_BYTES = 256_000;
const CHUNK_LINES = 45;
const CHUNK_OVERLAP = 8;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "return", "const", "let", "var",
  "import", "export", "true", "false", "null", "undefined", "void", "async", "await",
]);

/** Splits camelCase, snake_case, and code identifiers into searchable lowercase tokens. */
export function tokenizeCode(text: string): string[] {
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9_]+/g, " ")
    .replace(/_/g, " ")
    .toLowerCase();

  return expanded
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function extractSymbols(text: string): string[] {
  const symbols = new Set<string>();
  const patterns = [
    /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /\b(?:export\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /\b(?:export\s+)?(?:interface|type)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /\bexport\s+const\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    /\bdef\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) symbols.add(m[1]);
    }
  }
  return Array.from(symbols);
}

/**
 * Zero-dependency local hybrid code search index (BM25 + symbol/path boosting).
 * Persists chunks to `<workspaceDir>/.harness/index.json` so local 3B/7B models
 * can retrieve exact code spans across large repositories.
 */
export class CodebaseIndex {
  private readonly workspaceDir: string;
  private readonly indexPath: string;
  private chunks: CodeChunk[] = [];
  private fileCount = 0;
  private indexedAt = 0;

  // In-memory inverted index: term -> Map<chunkIdx, tf>
  private postings = new Map<string, Map<number, number>>();
  private avgDocLen = 1;

  constructor(workspaceDir: string, indexPath?: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.indexPath =
      indexPath ?? path.join(this.workspaceDir, ".harness", "index.json");
  }

  private rebuildInvertedIndex(): void {
    this.postings.clear();
    let totalLen = 0;

    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      const tokens = [
        ...tokenizeCode(chunk.path),
        ...tokenizeCode(chunk.symbols.join(" ")),
        ...tokenizeCode(chunk.content),
      ];
      chunk.tokenCount = tokens.length;
      totalLen += tokens.length;

      for (const tok of tokens) {
        let map = this.postings.get(tok);
        if (!map) {
          map = new Map<number, number>();
          this.postings.set(tok, map);
        }
        map.set(i, (map.get(i) ?? 0) + 1);
      }
    }

    this.avgDocLen = this.chunks.length > 0 ? Math.max(1, totalLen / this.chunks.length) : 1;
  }

  async indexWorkspace(): Promise<{ fileCount: number; chunkCount: number; durationMs: number }> {
    const startedAt = Date.now();
    const newChunks: CodeChunk[] = [];
    let files = 0;

    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          const info = await stat(full);
          if (info.size === 0 || info.size > MAX_FILE_BYTES) continue;
          const content = await readFile(full, "utf8");
          if (content.includes("\0")) continue;
          files++;
          const rel = path.relative(this.workspaceDir, full).replaceAll("\\", "/");
          const lines = content.split("\n");

          for (let start = 0; start < lines.length; start += CHUNK_LINES - CHUNK_OVERLAP) {
            const end = Math.min(lines.length, start + CHUNK_LINES);
            const slice = lines.slice(start, end).join("\n");
            if (slice.trim().length < 10) continue;
            newChunks.push({
              id: `${rel}:${start + 1}-${end}`,
              path: rel,
              startLine: start + 1,
              endLine: end,
              symbols: extractSymbols(slice),
              content: slice,
              tokenCount: 0,
            });
            if (end === lines.length) break;
          }
        }
      }
    };

    await walk(this.workspaceDir);
    this.chunks = newChunks;
    this.fileCount = files;
    this.indexedAt = Date.now();
    this.rebuildInvertedIndex();

    await mkdir(path.dirname(this.indexPath), { recursive: true });
    const persisted: PersistedIndex = {
      version: 1,
      indexedAt: this.indexedAt,
      fileCount: this.fileCount,
      chunks: this.chunks,
    };
    await writeFile(this.indexPath, JSON.stringify(persisted), "utf8");

    return {
      fileCount: this.fileCount,
      chunkCount: this.chunks.length,
      durationMs: Date.now() - startedAt,
    };
  }

  async load(): Promise<boolean> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as PersistedIndex;
      if (!Array.isArray(parsed.chunks)) return false;
      this.chunks = parsed.chunks;
      this.fileCount = parsed.fileCount ?? 0;
      this.indexedAt = parsed.indexedAt ?? 0;
      this.rebuildInvertedIndex();
      return true;
    } catch {
      return false;
    }
  }

  stats(): { fileCount: number; chunkCount: number; indexedAt: number } {
    return {
      fileCount: this.fileCount,
      chunkCount: this.chunks.length,
      indexedAt: this.indexedAt,
    };
  }

  /** BM25 + exact symbol/path boost search across indexed code chunks. */
  search(query: string, topK = 5): CodeSearchHit[] {
    const qTokens = tokenizeCode(query);
    if (qTokens.length === 0 || this.chunks.length === 0) return [];

    const N = this.chunks.length;
    const k1 = 1.5;
    const b = 0.75;
    const scores = new Map<number, number>();
    const lowerQuery = query.toLowerCase();

    for (const term of qTokens) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      const df = posting.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const [docIdx, tf] of posting.entries()) {
        const docLen = this.chunks[docIdx]!.tokenCount || 1;
        const bm25 = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * docLen) / this.avgDocLen)));
        scores.set(docIdx, (scores.get(docIdx) ?? 0) + bm25);
      }
    }

    // Boost exact symbol & filename matches
    for (const [docIdx, baseScore] of scores.entries()) {
      const chunk = this.chunks[docIdx]!;
      let boost = 1;
      if (chunk.symbols.some((s) => lowerQuery.includes(s.toLowerCase()))) boost += 0.6;
      if (chunk.path.toLowerCase().includes(lowerQuery)) boost += 0.4;
      scores.set(docIdx, baseScore * boost);
    }

    return Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK)
      .map(([idx, score]) => {
        const c = this.chunks[idx]!;
        return {
          path: c.path,
          startLine: c.startLine,
          endLine: c.endLine,
          score: Number(score.toFixed(3)),
          symbols: c.symbols,
          snippet: c.content,
        };
      });
  }
}

/**
 * Built-in `code_search` RAG tool: auto-loads or indexes the workspace on first use
 * and returns top-K ranked code chunks with line ranges and symbol headers.
 */
export function createCodeSearchTool(
  index: CodebaseIndex,
): ToolDefinition<{ query: string; topK?: number }> {
  return {
    name: "code_search",
    description:
      "Hybrid BM25 + symbol search over the indexed workspace codebase. Returns the most relevant file spans and code snippets.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language or symbol query (e.g. 'context compaction')." },
        topK: { type: "integer", description: "Max code chunks to return (default 5)." },
      },
      required: ["query"],
    },
    async execute(args) {
      if (index.stats().chunkCount === 0) {
        const loaded = await index.load();
        if (!loaded) await index.indexWorkspace();
      }
      const hits = index.search(args.query, Math.min(args.topK ?? 5, 10));
      if (hits.length === 0) {
        return { content: `No indexed code chunks matched "${args.query}".` };
      }
      const formatted = hits
        .map(
          (h, i) =>
            `### [${i + 1}] ${h.path}:${h.startLine}-${h.endLine} (score=${h.score}${h.symbols.length ? `, symbols=${h.symbols.join(", ")}` : ""})\n${h.snippet}`,
        )
        .join("\n\n");
      return { content: formatted, metadata: { hitCount: hits.length } };
    },
  };
}
