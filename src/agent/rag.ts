import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition, ToolOutput, ToolContext } from "./types.ts";
import { LmStudioClient } from "./lmstudio.ts";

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

// ===========================================================================
// Embeddings-backed RAG index
//
// Separate from the lexical CodebaseIndex above: documents are chunked,
// embedded (by default through LM Studio's /v1/embeddings via lmstudio.ts),
// and stored on disk with their vectors. Queries are embedded the same way
// and ranked by cosine similarity.
//
// Vectors from different embedding models are not comparable, so each record
// carries its embedderId and a search only ranks records that share the
// query's embedder. The whole thing is injectable (embedder + store) so tests
// run without a live model or the real home directory.
// ===========================================================================

// ----- embedding backends -----

export interface Embedder {
  /** Stable id of the backend+model, stored on each record for compatibility. */
  readonly id: string;
  embed(texts: string[]): Promise<number[][]>;
}

export class LmStudioEmbedder implements Embedder {
  private readonly client: LmStudioClient;
  readonly model: string;

  constructor(client: LmStudioClient, model: string) {
    this.client = client;
    this.model = model;
  }

  get id(): string {
    return `lmstudio:${this.model}`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await this.client.embed(this.model, texts);
    return res.vectors;
  }
}

// ----- math + chunking -----

export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Split text into overlapping chunks, preferring to break on whitespace. */
export function chunkText(text: string, chunkSize = 1000, overlap = 200): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const size = Math.max(50, Math.floor(chunkSize));
  if (clean.length <= size) return [clean];
  const ov = Math.min(Math.max(0, Math.floor(overlap)), size - 1);
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      const windowStart = start + Math.floor(size * 0.8);
      const brk = Math.max(clean.lastIndexOf(" ", end), clean.lastIndexOf("\n", end));
      if (brk > windowStart) end = brk;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    const next = end - ov;
    start = next > start ? next : end; // always make progress
  }
  return chunks;
}

// ----- storage -----

export interface RagRecord {
  id: string;
  docId: string;
  source?: string;
  text: string;
  vector: number[];
  embedderId: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export class RagStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), ".harness", "rag-index.json");
  }

  async all(): Promise<RagRecord[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { records?: RagRecord[] };
      return Array.isArray(parsed?.records) ? parsed.records : [];
    } catch {
      return [];
    }
  }

  private async save(records: RagRecord[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify({ version: 1, records }, null, 2), "utf8");
  }

  async add(records: RagRecord[]): Promise<void> {
    const all = await this.all();
    all.push(...records);
    await this.save(all);
  }

  async removeDoc(docId: string): Promise<number> {
    const all = await this.all();
    const kept = all.filter((r) => r.docId !== docId);
    await this.save(kept);
    return all.length - kept.length;
  }

  async clear(): Promise<number> {
    const n = (await this.all()).length;
    await this.save([]);
    return n;
  }
}

// ----- index -----

export interface RagHit {
  score: number;
  id: string;
  docId: string;
  source?: string;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface RagSearchResult {
  hits: RagHit[];
  searched: number; // records comparable to the query (same embedder)
  total: number; // all records in the store
}

export interface RagAddOptions {
  docId?: string;
  source?: string;
  metadata?: Record<string, unknown>;
  chunkSize?: number;
  overlap?: number;
}

export interface RagDocSummary {
  docId: string;
  source?: string;
  chunks: number;
  embedderId: string;
}

export class RagIndex {
  private readonly embedder: Embedder;
  private readonly store: RagStore;

  constructor(embedder: Embedder, store: RagStore) {
    this.embedder = embedder;
    this.store = store;
  }

  /** Chunk, embed and store a document. Re-indexes in place when docId repeats. */
  async add(text: string, opts: RagAddOptions = {}): Promise<{ docId: string; chunks: number }> {
    const chunks = chunkText(text, opts.chunkSize, opts.overlap);
    const docId = opts.docId ?? opts.source ?? `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (chunks.length === 0) return { docId, chunks: 0 };
    const vectors = await this.embedder.embed(chunks);
    const now = Date.now();
    await this.store.removeDoc(docId); // replace prior version of the same doc
    const records: RagRecord[] = chunks.map((chunk, i) => ({
      id: `${docId}#${i}`,
      docId,
      source: opts.source,
      text: chunk,
      vector: vectors[i] ?? [],
      embedderId: this.embedder.id,
      metadata: opts.metadata,
      createdAt: now,
    }));
    await this.store.add(records);
    return { docId, chunks: records.length };
  }

  async search(query: string, topK = 5): Promise<RagSearchResult> {
    const [qv] = await this.embedder.embed([query]);
    const all = await this.store.all();
    const comparable = all.filter((r) => r.embedderId === this.embedder.id);
    const hits = comparable
      .map((r) => ({
        score: cosineSimilarity(qv ?? [], r.vector),
        id: r.id,
        docId: r.docId,
        source: r.source,
        text: r.text,
        metadata: r.metadata,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.floor(topK)));
    return { hits, searched: comparable.length, total: all.length };
  }

  async remove(docId: string): Promise<number> {
    return this.store.removeDoc(docId);
  }

  async clear(): Promise<number> {
    return this.store.clear();
  }

  /** Number of chunks in the store (cheap check before embedding a query). */
  async count(): Promise<number> {
    return (await this.store.all()).length;
  }

  async list(): Promise<{ totalChunks: number; docs: RagDocSummary[] }> {
    const all = await this.store.all();
    const byDoc = new Map<string, RagDocSummary>();
    for (const r of all) {
      const e = byDoc.get(r.docId) ?? { docId: r.docId, source: r.source, chunks: 0, embedderId: r.embedderId };
      e.chunks += 1;
      byDoc.set(r.docId, e);
    }
    return { totalChunks: all.length, docs: [...byDoc.values()] };
  }
}

// ----- doc auto-indexing -----

export const DEFAULT_DOC_EXTENSIONS = [".md", ".mdx", ".markdown", ".txt", ".rst"];

export interface IndexDocsOptions {
  /** Root directory to scan (default: process.cwd()). */
  dir?: string;
  /** File extensions to include (default: DEFAULT_DOC_EXTENSIONS). */
  extensions?: string[];
  /** Skip files larger than this many bytes (default: 256 KB). */
  maxFileBytes?: number;
  chunkSize?: number;
  overlap?: number;
}

export interface IndexDocsResult {
  files: number;
  chunks: number;
  indexed: Array<{ path: string; chunks: number }>;
  skipped: number;
}

/** Recursively collect indexable doc files under a root, honoring SKIP_DIRS and a size cap. */
async function walkDocFiles(
  root: string,
  exts: string[],
  maxBytes: number,
): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        if (!exts.includes(path.extname(entry.name).toLowerCase())) continue;
        try {
          if ((await stat(full)).size > maxBytes) continue;
        } catch {
          continue;
        }
        out.push(full);
      }
    }
  };
  await walk(root);
  return out;
}

/**
 * Scan a directory for documentation files and add each to the RAG index,
 * keyed by its path relative to the root (so re-indexing replaces in place).
 */
export async function indexDocs(index: RagIndex, opts: IndexDocsOptions = {}): Promise<IndexDocsResult> {
  const dir = opts.dir ?? process.cwd();
  const exts = (opts.extensions ?? DEFAULT_DOC_EXTENSIONS).map((e) => e.toLowerCase());
  const maxBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const files = await walkDocFiles(dir, exts, maxBytes);
  const indexed: Array<{ path: string; chunks: number }> = [];
  let chunks = 0;
  for (const abs of files.sort()) {
    const text = await readFile(abs, "utf8").catch(() => "");
    if (!text.trim()) continue;
    const rel = path.relative(dir, abs) || path.basename(abs);
    const res = await index.add(text, {
      docId: rel,
      source: rel,
      chunkSize: opts.chunkSize,
      overlap: opts.overlap,
    });
    if (res.chunks > 0) {
      chunks += res.chunks;
      indexed.push({ path: rel, chunks: res.chunks });
    }
  }
  return { files: indexed.length, chunks, indexed, skipped: files.length - indexed.length };
}

// ----- tools -----

export const DEFAULT_EMBED_MODEL = "text-embedding-nomic-embed-text-v1.5";

export interface CreateRagToolsOptions {
  store?: RagStore;
  /** Inject a backend for tests or non-LM-Studio embedders. */
  embedder?: Embedder;
  /** Used to build the default LM Studio embedder when `embedder` is absent. */
  client?: LmStudioClient;
  defaultModel?: string;
}

/**
 * Configuration for automatic RAG retrieval in the agent loop: before each
 * user prompt the harness embeds the prompt, searches the index, and injects
 * the best chunks into the system prompt. Retrieval is skipped silently when
 * the index is empty or the embedder is unreachable.
 */
export interface RagRetrievalConfig {
  /** Explicit index; otherwise a default LM Studio-backed index over the on-disk store. */
  index?: RagIndex;
  /** Embedding model for the default index (default: LMSTUDIO_EMBED_MODEL or nomic-embed). */
  embedModel?: string;
  /** Store path override for the default index. */
  storePath?: string;
  /** Max chunks to inject (default 4). */
  topK?: number;
  /** Only inject chunks scoring at least this (default 0.25). */
  minScore?: number;
}

/** Build the default LM Studio-backed index, or return the one provided. */
export function resolveRagIndex(config: RagRetrievalConfig): RagIndex {
  if (config.index) return config.index;
  const embedder = new LmStudioEmbedder(
    new LmStudioClient(),
    config.embedModel ?? process.env.LMSTUDIO_EMBED_MODEL ?? DEFAULT_EMBED_MODEL,
  );
  return new RagIndex(embedder, new RagStore(config.storePath));
}

function embedFailure(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    `Embedding failed: ${msg}\n` +
    `Make sure LM Studio is running with an embedding model loaded (lmstudio_load), ` +
    `or pass a model that is available. Set LMSTUDIO_EMBED_MODEL to change the default.`
  );
}

function previewOf(text: string, max = 200): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

export function createRagTools(opts: CreateRagToolsOptions = {}): ToolDefinition[] {
  const getStore = () => opts.store ?? new RagStore();
  const getIndex = (model?: string): RagIndex => {
    const embedder =
      opts.embedder ??
      new LmStudioEmbedder(
        opts.client ?? new LmStudioClient(),
        model ?? opts.defaultModel ?? process.env.LMSTUDIO_EMBED_MODEL ?? DEFAULT_EMBED_MODEL,
      );
    return new RagIndex(embedder, getStore());
  };

  const addTool: ToolDefinition<{
    text: string;
    docId?: string;
    source?: string;
    model?: string;
    chunkSize?: number;
    overlap?: number;
    metadata?: Record<string, unknown>;
  }> = {
    name: "rag_add",
    description:
      "Add text to the local embeddings RAG index: it is chunked, embedded (LM Studio /v1/embeddings by default) and stored on disk with its vectors. Re-adding the same docId replaces that document. For keyword search over the current repo, use code_search instead.",
    category: "rag",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The document text to index" },
        docId: { type: "string", description: "Stable id; re-indexing the same id replaces it (default: source or generated)" },
        source: { type: "string", description: "Where the text came from, e.g. a path or URL" },
        model: { type: "string", description: "Embedding model key (default: LMSTUDIO_EMBED_MODEL or nomic-embed)" },
        chunkSize: { type: "integer", description: "Max characters per chunk (default 1000)" },
        overlap: { type: "integer", description: "Characters of overlap between chunks (default 200)" },
        metadata: { type: "object", description: "Arbitrary metadata stored with every chunk" },
      },
      required: ["text"],
    },
    async execute(args): Promise<ToolOutput> {
      try {
        const res = await getIndex(args.model).add(args.text, {
          docId: args.docId,
          source: args.source,
          metadata: args.metadata,
          chunkSize: args.chunkSize,
          overlap: args.overlap,
        });
        if (res.chunks === 0) return { content: "Nothing to index (text was empty).", isError: true };
        return {
          content: `Indexed "${res.docId}" as ${res.chunks} chunk(s).`,
          metadata: { docId: res.docId, chunks: res.chunks },
        };
      } catch (err) {
        return { content: embedFailure(err), isError: true };
      }
    },
  };

  const searchTool: ToolDefinition<{ query: string; topK?: number; model?: string }> = {
    name: "rag_search",
    description:
      "Search the local embeddings RAG index for the chunks most similar to a query (cosine similarity over embeddings). Returns ranked snippets; full hits are in metadata.hits. Use the same embedding model you indexed with.",
    category: "rag",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query" },
        topK: { type: "integer", description: "How many results to return (default 5)" },
        model: { type: "string", description: "Embedding model key (must match what was indexed)" },
      },
      required: ["query"],
    },
    async execute(args): Promise<ToolOutput> {
      try {
        const res = await getIndex(args.model).search(args.query, args.topK ?? 5);
        if (res.hits.length === 0) {
          const hint =
            res.total > 0 && res.searched === 0
              ? " The index has chunks, but none were embedded with this model — search with the model you indexed with."
              : "";
          return { content: `No results.${hint}`, metadata: { hits: [], searched: res.searched, total: res.total } };
        }
        const lines = res.hits.map(
          (h, i) => `${i + 1}. [${h.score.toFixed(3)}] ${h.source ? `(${h.source}) ` : ""}${previewOf(h.text)}`,
        );
        return {
          content: `Top ${res.hits.length} of ${res.searched} chunk(s):\n${lines.join("\n")}`,
          metadata: { hits: res.hits, searched: res.searched, total: res.total },
        };
      } catch (err) {
        return { content: embedFailure(err), isError: true };
      }
    },
  };

  const removeTool: ToolDefinition<{ docId: string }> = {
    name: "rag_remove",
    description: "Remove every chunk of a document from the embeddings RAG index by its docId.",
    category: "rag",
    parameters: {
      type: "object",
      properties: { docId: { type: "string", description: "The document id to remove" } },
      required: ["docId"],
    },
    async execute(args): Promise<ToolOutput> {
      const removed = await getStore().removeDoc(args.docId);
      return {
        content: removed > 0 ? `Removed ${removed} chunk(s) for "${args.docId}".` : `No document "${args.docId}" in the index.`,
        metadata: { removed },
      };
    },
  };

  const listTool: ToolDefinition<Record<string, never>> = {
    name: "rag_list",
    description: "List the documents in the local embeddings RAG index with their chunk counts and embedding model.",
    category: "rag",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute(): Promise<ToolOutput> {
      const all = await getStore().all();
      const byDoc = new Map<string, RagDocSummary>();
      for (const r of all) {
        const e = byDoc.get(r.docId) ?? { docId: r.docId, source: r.source, chunks: 0, embedderId: r.embedderId };
        e.chunks += 1;
        byDoc.set(r.docId, e);
      }
      const docs = [...byDoc.values()];
      if (docs.length === 0) return { content: "The RAG index is empty.", metadata: { totalChunks: 0, docs: [] } };
      const lines = docs.map((d) => `- ${d.docId}${d.source ? ` (${d.source})` : ""}: ${d.chunks} chunk(s) [${d.embedderId}]`);
      return {
        content: `${docs.length} document(s), ${all.length} chunk(s):\n${lines.join("\n")}`,
        metadata: { totalChunks: all.length, docs },
      };
    },
  };

  const clearTool: ToolDefinition<Record<string, never>> = {
    name: "rag_clear",
    description: "Delete the entire local embeddings RAG index. This cannot be undone.",
    category: "rag",
    dangerous: true,
    parameters: { type: "object", properties: {} },
    async execute(): Promise<ToolOutput> {
      const n = await getStore().clear();
      return { content: `Cleared the RAG index (${n} chunk(s) removed).`, metadata: { removed: n } };
    },
  };

  const indexDocsTool: ToolDefinition<{
    dir?: string;
    extensions?: string[];
    model?: string;
    chunkSize?: number;
    overlap?: number;
  }> = {
    name: "rag_index_docs",
    description:
      "Scan a directory (default the workspace) for documentation files (.md, .mdx, .markdown, .txt, .rst by default) and add each to the embeddings RAG index, keyed by relative path. Skips .git/node_modules/build output and files over 256 KB. Re-running re-indexes changed files in place.",
    category: "rag",
    parameters: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Root directory to scan (default: workspace)" },
        extensions: {
          type: "array",
          items: { type: "string" },
          description: "File extensions to include (default: .md/.mdx/.markdown/.txt/.rst)",
        },
        model: { type: "string", description: "Embedding model key (default: LMSTUDIO_EMBED_MODEL or nomic-embed)" },
        chunkSize: { type: "integer", description: "Max characters per chunk (default 1000)" },
        overlap: { type: "integer", description: "Characters of overlap between chunks (default 200)" },
      },
    },
    async execute(args, ctx): Promise<ToolOutput> {
      try {
        const dir = args.dir ?? ctx?.workspaceDir ?? process.cwd();
        const res = await indexDocs(getIndex(args.model), {
          dir,
          extensions: args.extensions,
          chunkSize: args.chunkSize,
          overlap: args.overlap,
        });
        if (res.files === 0) {
          return { content: `No documentation files found under ${dir}.`, metadata: { ...res } };
        }
        return {
          content: `Indexed ${res.files} file(s), ${res.chunks} chunk(s) from ${dir}.`,
          metadata: { ...res },
        };
      } catch (err) {
        return { content: embedFailure(err), isError: true };
      }
    },
  };

  return [addTool, searchTool, removeTool, listTool, clearTool, indexDocsTool] as ToolDefinition[];
}
