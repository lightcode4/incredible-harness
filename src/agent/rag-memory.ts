import { execFile } from "node:child_process";
import { readFile, writeFile, readdir, appendFile } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export type RAGEngine = "chroma" | "pgvector" | "qdrant" | "faiss" | "local";

export interface Document {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  source?: string;
}

export interface Chunk {
  id: string;
  content: string;
  documentId: string;
  metadata: Record<string, unknown>;
}

export interface RagMemory {
  index: RAGEngine;
  embeddingModel: string;
  chunkSize: number;
  chunkOverlap: number;
  persistPath: string;
  addDocuments(documents: Document[]): Promise<void>;
  search(query: string, topK: number): Promise<Chunk[]>;
  count(): Promise<number>;
  compact(): Promise<void>;
  clear(): Promise<void>;
}

export class RagMemory {
  private index: RAGEngine;
  private embeddingModel: string;
  private chunkSize: number;
  private chunkOverlap: number;
  private persistPath: string;
  private chunks: Map<string, Chunk> = new Map();
  private documents: Map<string, Document> = new Map();

  constructor(config: {
    index: RAGEngine;
    embeddingModel: string;
    chunkSize: number;
    chunkOverlap: number;
    persistPath: string;
  }) {
    this.index = config.index;
    this.embeddingModel = config.embeddingModel;
    this.chunkSize = config.chunkSize;
    this.chunkOverlap = config.chunkOverlap;
    this.persistPath = config.persistPath;
  }

  async addDocuments(documents: Document[]): Promise<void> {
    for (const doc of documents) {
      const id = doc.id || `doc-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.documents.set(id, doc);

      // Chunk the document
      const chunks = this.chunkDocument(doc.content, id);
      for (const chunk of chunks) {
        this.chunks.set(chunk.id, chunk);
      }
    }

    // Persist to disk
    await this.persist();
  }

  private chunkDocument(content: string, docId: string): Chunk[] {
    const chunks: Chunk[] = [];
    const words = content.split(/[\s\n]+/);
    let currentChunk: string[] = [];
    let currentLength = 0;

    for (const word of words) {
      const wordLength = word.length + 1; // +1 for space
      if (currentLength + wordLength > this.chunkSize) {
        if (currentChunk.length > 0) {
          const chunkText = currentChunk.join(" ");
          const chunkId = `chunk-${docId}-${chunks.length}`;
          chunks.push({
            id: chunkId,
            content: chunkText,
            documentId: docId,
            metadata: { docId, position: chunks.length },
          });
          currentChunk = [];
          currentLength = 0;
        }
      }
      currentChunk.push(word);
      currentLength += wordLength;
    }

    // Add remaining chunk
    if (currentChunk.length > 0) {
      const chunkText = currentChunk.join(" ");
      const chunkId = `chunk-${docId}-${chunks.length}`;
      chunks.push({
        id: chunkId,
        content: chunkText,
        documentId: docId,
        metadata: { docId, position: chunks.length },
      });
    }

    return chunks;
  }

  async search(query: string, topK: number): Promise<Chunk[]> {
    // Placeholder: actual implementation would use embeddings
    // For now, return top chunks by recency
    const sorted = Array.from(this.chunks.values()).sort(
      (a, b) => (b.metadata.position as number) - (a.metadata.position as number)
    );
    return sorted.slice(0, topK);
  }

  async count(): Promise<number> {
    return this.chunks.size;
  }

  async compact(): Promise<void> {
    // Remove old chunks (keep most recent 1000)
    const sorted = Array.from(this.chunks.values()).sort(
      (a, b) => (b.metadata.position as number) - (a.metadata.position as number)
    );
    const keepCount = 1000;
    const toRemove = sorted.slice(keepCount);

    for (const chunk of toRemove) {
      this.chunks.delete(chunk.id);
    }

    await this.persist();
  }

  async clear(): Promise<void> {
    this.chunks.clear();
    this.documents.clear();
    await this.persist();
  }

  private async persist(): Promise<void> {
    const chunksDir = path.join(this.persistPath, "chunks");
    const docsDir = path.join(this.persistPath, "documents");

    await writeFile(
      path.join(chunksDir, "chunks.json"),
      JSON.stringify(Array.from(this.chunks.values()), null, 2)
    );

    await writeFile(
      path.join(docsDir, "documents.json"),
      JSON.stringify(Array.from(this.documents.values()), null, 2)
    );
  }
}

export function createRagMemory(config: {
  index: RAGEngine;
  embeddingModel: string;
  chunkSize: number;
  chunkOverlap: number;
  persistPath: string;
}): RagMemory {
  return new RagMemory(config);
}