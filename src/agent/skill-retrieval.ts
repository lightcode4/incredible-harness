/**
 * Hybrid skill retrieval — deterministic, dependency-free BM25F + hashed
 * char-n-gram dense leg, fused by reciprocal rank fusion.
 *
 * Ported to TypeScript from ECC's `scripts/lib/context-retrieval.js`
 * (https://github.com/affaan-m/ECC, MIT License) with the algorithm and
 * calibration constants preserved byte-for-byte so ranking matches the
 * original. Local adaptation: fed from LightCode⁴'s own skill inventory
 * instead of ECC's manifest registry.
 *
 * MIT License — Copyright (c) affaan-m and ECC contributors.
 *
 * Two legs fused by RRF:
 *   1. BM25F-style weighted fields (name, triggers, description, module) over
 *      skill metadata. Captures exact and token-overlap recall.
 *   2. A hashed character n-gram vector leg over name + description. Adds
 *      morphological tolerance (navigate/navigation). True synonyms are out of
 *      scope and need an embedder.
 *
 * Everything runs in-process with no model weights and no network. Indexing a
 * few hundred entries costs well under a millisecond.
 */

const STOP_WORDS = new Set(
  "a an and are for from help i in is it me my of on please the to with".split(" "),
);

const K1 = 1.2;
const B = 0.75;
const RRF_K = 60;
const DENSE_DIM = 2048;
const FIELD_WEIGHTS: Record<string, number> = {
  name: 3.0,
  triggers: 2.5,
  description: 2.0,
  module: 1.0,
};
// A dense-leg hit this strong means morphology matched even without BM25
// tokens; below it, sparse hash collisions are more likely than intent.
const DENSE_ADMIT_COSINE = 0.35;

/** A skill, shaped for retrieval. `dense` may carry a precomputed vector. */
export interface RetrievalEntry {
  id: string;
  name?: string;
  description?: string;
  triggers?: string[];
  ownerModuleId?: string;
  packId?: string;
  dense?: Array<[number, number]>;
}

/** A ranked candidate returned by {@link searchRetrieval}. */
export interface RetrievalCandidate {
  id: string;
  score: number;
  exact: boolean;
  exactAlias?: string;
  dense: number;
  bm25: number;
  matchedTerms: string[];
  anchorTerms: string[];
  description: string;
  descriptionTruncated: boolean;
}

interface RetrievalDocument {
  entry: RetrievalEntry;
  fields: Record<string, string[]>;
  weighted: Map<string, number>;
  docLength: number;
  dense: Float64Array;
  aliases: string[];
}

export interface RetrievalIndex {
  documents: RetrievalDocument[];
  aliasStarts: Map<string, RetrievalDocument[]>;
  postings: Map<string, RetrievalDocument[]>;
  documentFrequency: Map<string, number>;
  averageLength: number;
  idf: (term: string) => number;
  entryCount: number;
}

/** External (not-indexed) score result from {@link scoreExternal}. */
export interface ExternalScore {
  entry: RetrievalEntry;
  id: string;
  bm25: number;
  matchedTerms: string[];
}

function tokenize(text: string): string[] {
  // Split camelCase and snake_case identifiers so code-heavy task prose
  // (buildFindUserQuery, node-postgres) matches skill vocabulary token by token.
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

function normalizedName(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// FNV-1a 32-bit: stable, platform-independent feature hashing.
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function addFeature(vector: Float64Array, feature: string, weight = 1): void {
  const bucket = hash32(feature) % DENSE_DIM;
  vector[bucket] = (vector[bucket] ?? 0) + weight;
}

function denseVector(tokensForFields: string[][]): Float64Array {
  const vector = new Float64Array(DENSE_DIM);
  for (const tokens of tokensForFields) {
    // Expand each word only once per field. Map order preserves first
    // feature occurrence when unrelated features hash to the same bucket.
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
    const seen = new Map<string, number>();
    for (const [token, count] of counts) {
      seen.set(token, count);
      if (token.length < 4) continue;
      for (let n = 3; n <= 4; n += 1) {
        for (let index = 0; index <= token.length - n; index += 1) {
          const gram = `#${n}:${token.slice(index, index + n)}`;
          seen.set(gram, (seen.get(gram) || 0) + count * 0.5);
        }
      }
    }
    for (const [feature, count] of seen) addFeature(vector, feature, 1 + Math.log(count));
  }
  let norm = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]!;
    norm += v * v;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vector.length; i += 1) vector[i] = vector[i]! / norm;
  return vector;
}

function dot(left: Float64Array, right: Float64Array): number {
  let total = 0;
  for (let index = 0, length = left.length; index < length; index += 1) {
    total += left[index]! * right[index]!;
  }
  return total;
}

function fieldTokens(entry: RetrievalEntry, field: string): string[] {
  if (field === "name") return tokenize(`${entry.id.slice("skill:".length)} ${entry.name || ""}`);
  if (field === "triggers") return tokenize((entry.triggers || []).join(" "));
  if (field === "description") return tokenize(entry.description || "");
  return tokenize(`${entry.ownerModuleId || ""} ${entry.packId || ""}`);
}

/** A precomputed dense leg as sorted [dimension, weight] pairs. */
function sparseDense(entry: RetrievalEntry): Array<[number, number]> {
  const vector = denseVector([fieldTokens(entry, "name"), fieldTokens(entry, "description")]);
  const pairs: Array<[number, number]> = [];
  for (let dimension = 0; dimension < vector.length; dimension += 1) {
    const weight = vector[dimension]!;
    if (weight !== 0) pairs.push([dimension, weight]);
  }
  return pairs;
}

function expandDense(pairs: Array<[number, number]>): Float64Array {
  const vector = new Float64Array(DENSE_DIM);
  for (const pair of pairs) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isInteger(pair[0]) ||
      pair[0] < 0 ||
      pair[0] >= DENSE_DIM ||
      !Number.isFinite(pair[1])
    ) {
      throw new Error("Invalid precomputed dense vector");
    }
    vector[pair[0]] = pair[1];
  }
  return vector;
}

function weightedDocument(
  entry: RetrievalEntry,
  wantedTerms?: Set<string>,
): { fields: Record<string, string[]>; weighted: Map<string, number>; docLength: number } {
  const fields: Record<string, string[]> = {};
  let docLength = 0;
  const weighted = new Map<string, number>();
  for (const field of Object.keys(FIELD_WEIGHTS)) {
    const tokens = fieldTokens(entry, field);
    fields[field] = tokens;
    for (const token of tokens) {
      const contribution = FIELD_WEIGHTS[field]!;
      docLength += contribution;
      if (!wantedTerms || wantedTerms.has(token)) {
        weighted.set(token, (weighted.get(token) || 0) + contribution);
      }
    }
  }
  return { fields, weighted, docLength };
}

/** Build a reusable retrieval index over registry-shaped entries. */
export function buildRetrievalIndex(entries: RetrievalEntry[]): RetrievalIndex {
  const documents: RetrievalDocument[] = entries.map((entry) => {
    const { fields, weighted, docLength } = weightedDocument(entry);
    return {
      entry,
      fields,
      weighted,
      docLength,
      dense: entry.dense ? expandDense(entry.dense) : denseVector([fields.name!, fields.description!]),
      aliases: [
        ...new Set(
          [entry.id.slice("skill:".length), entry.name].filter(Boolean).map((v) => normalizedName(v as string)),
        ),
      ],
    };
  });
  const aliasStarts = new Map<string, RetrievalDocument[]>();
  const postings = new Map<string, RetrievalDocument[]>();
  const documentFrequency = new Map<string, number>();
  for (const document of documents) {
    for (const alias of document.aliases) {
      if (!alias) continue;
      const first = alias.split(" ", 1)[0] ?? "";
      if (!aliasStarts.has(first)) aliasStarts.set(first, []);
      aliasStarts.get(first)!.push(document);
    }
    for (const term of document.weighted.keys()) {
      if (!postings.has(term)) postings.set(term, []);
      const hits = postings.get(term)!;
      hits.push(document);
      documentFrequency.set(term, hits.length);
    }
  }
  const averageLength =
    documents.reduce((total, document) => total + document.docLength, 0) / (documents.length || 1);
  const idf = (term: string): number =>
    Math.log(
      1 +
        (documents.length - (documentFrequency.get(term) || 0) + 0.5) /
          ((documentFrequency.get(term) || 0) + 0.5),
    );
  return {
    documents,
    aliasStarts,
    postings,
    documentFrequency,
    averageLength: averageLength || 1,
    idf,
    entryCount: documents.length,
  };
}

function scoreIndexed(
  index: RetrievalIndex,
  uniqueTerms: Set<string>,
): { bm25: Map<RetrievalDocument, number>; matchedTerms: Map<RetrievalDocument, string[]> } {
  const bm25 = new Map<RetrievalDocument, number>();
  const matchedTerms = new Map<RetrievalDocument, string[]>();
  for (const term of uniqueTerms) {
    const hits = index.postings.get(term);
    if (!hits) continue;
    const idf = index.idf(term);
    for (const document of hits) {
      const tf = document.weighted.get(term)!;
      const denominator = tf + K1 * (1 - B + (B * document.docLength) / index.averageLength);
      bm25.set(document, (bm25.get(document) || 0) + (idf * (tf * (K1 + 1))) / denominator);
      if (!matchedTerms.has(document)) matchedTerms.set(document, []);
      matchedTerms.get(document)!.push(term);
    }
  }
  return { bm25, matchedTerms };
}

function exactAnchors(
  index: RetrievalIndex,
  normalizedQuery: string,
): Map<RetrievalDocument, string> {
  // Unlike retrieval tokens, names can start with stop words or single letters.
  const candidates = new Set<RetrievalDocument>();
  for (const word of normalizedQuery.split(" ")) {
    const documents = index.aliasStarts.get(word);
    if (documents) for (const document of documents) candidates.add(document);
  }
  const anchored = new Map<RetrievalDocument, string>();
  for (const document of candidates) {
    let best = "";
    for (const alias of document.aliases) {
      if (alias.length > best.length && normalizedQuery.includes(` ${alias} `)) best = alias;
    }
    if (!best) continue;
    anchored.set(document, best);
  }
  return anchored;
}

/** Rank entries for a free-text query. Returns candidates sorted by fused score. */
export function searchRetrieval(
  index: RetrievalIndex,
  query: string,
  { limit = 5 }: { limit?: number } = {},
): RetrievalCandidate[] {
  const queryTokens = tokenize(query || "");
  const normalizedQuery = ` ${normalizedName(query || "")} `;
  if (!queryTokens.length) return [];
  const queryDense = denseVector([queryTokens]);
  const uniqueTerms = new Set(queryTokens);
  const { bm25, matchedTerms } = scoreIndexed(index, uniqueTerms);
  const dense = new Map<RetrievalDocument, number>();
  for (const document of index.documents) {
    const cosine = dot(queryDense, document.dense);
    if (cosine >= DENSE_ADMIT_COSINE) dense.set(document, cosine);
  }
  const bm25Ranked = [...bm25.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0].entry.id < b[0].entry.id ? -1 : 1),
  );
  const denseRanked = [...dense.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0].entry.id < b[0].entry.id ? -1 : 1),
  );
  // Query-coverage floor: a single incidental token (e.g. "capital" of
  // "capital of Japan") is not evidence of relevance. Short queries need two
  // matched terms; longer technical queries carry signal in one strong domain
  // term. Exact names and strong morphology matches anchor regardless.
  const minimumCoverage = Math.min(2, uniqueTerms.size);
  const eligible = new Set<RetrievalDocument>();
  for (const [document] of bm25Ranked) {
    const matchedCount = matchedTerms.get(document)!.length;
    if (matchedCount >= minimumCoverage || (matchedCount >= 1 && uniqueTerms.size >= 4)) {
      eligible.add(document);
    }
  }
  for (const [document, cosine] of denseRanked) if (cosine >= DENSE_ADMIT_COSINE) eligible.add(document);
  const fused = new Map<RetrievalDocument, number>();
  const addRank = (ranked: Array<[RetrievalDocument, number]>, weight: number): void =>
    ranked.forEach(([document], rank) => {
      if (!eligible.has(document)) return;
      fused.set(document, (fused.get(document) || 0) + weight / (RRF_K + rank + 1));
    });
  addRank(bm25Ranked, 1);
  addRank(denseRanked, 0.8);
  // A complete canonical/native name in the query anchors that skill first,
  // matching how agents cite skills.
  const anchored = exactAnchors(index, normalizedQuery);
  for (const document of anchored.keys()) {
    fused.set(document, (fused.get(document) || 0) + 1);
  }
  if (!fused.size) return [];
  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0].entry.id < b[0].entry.id ? -1 : 1))
    .slice(0, limit)
    .map(([document, score]) => {
      const matched = matchedTerms.get(document) || [];
      const anchorTerms = matched.filter(
        (term) => (document.fields.name ?? []).includes(term) || (document.fields.triggers ?? []).includes(term),
      );
      const exact = anchored.has(document);
      return {
        id: document.entry.id,
        score: Math.round(score * 10000) / 10000,
        exact,
        exactAlias: exact ? anchored.get(document) : undefined,
        dense: Math.round((dense.get(document) || 0) * 10000) / 10000,
        bm25: Math.round((bm25.get(document) || 0) * 10000) / 10000,
        matchedTerms: matched,
        anchorTerms,
        description: (document.entry.description || "").slice(0, 2048),
        descriptionTruncated: (document.entry.description || "").length > 2048,
      };
    });
}

/** Score registry-shaped entries that are NOT in the index, using the index's
 * own corpus statistics (IDF, average length), field weights and query-coverage
 * floor. Returns eligible entries, strongest first. */
export function scoreExternal(
  index: RetrievalIndex,
  query: string,
  entries: RetrievalEntry[],
): ExternalScore[] {
  const uniqueTerms = new Set(tokenize(query || ""));
  if (!uniqueTerms.size) return [];
  const minimumCoverage = Math.min(2, uniqueTerms.size);
  const idfs = new Map<string, number>();
  for (const term of uniqueTerms) {
    const frequency = index.documentFrequency.get(term) || 0;
    idfs.set(term, Math.log(1 + (index.entryCount - frequency + 0.5) / (frequency + 0.5)));
  }
  const scored: ExternalScore[] = [];
  for (const entry of entries) {
    const { weighted, docLength } = weightedDocument(entry, uniqueTerms);
    const matched: string[] = [];
    for (const term of uniqueTerms) if (weighted.has(term)) matched.push(term);
    if (!(matched.length >= minimumCoverage || (matched.length >= 1 && uniqueTerms.size >= 4))) continue;
    let score = 0;
    for (const term of matched) {
      const tf = weighted.get(term)!;
      const idf = idfs.get(term)!;
      const denominator = tf + K1 * (1 - B + (B * docLength) / index.averageLength);
      score += (idf * (tf * (K1 + 1))) / denominator;
    }
    scored.push({ entry, id: entry.id, bm25: Math.round(score * 10000) / 10000, matchedTerms: matched });
  }
  return scored.sort((a, b) => b.bm25 - a.bm25 || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Internals exposed for parity testing against the original engine. */
export const internals = { denseVector, dot, tokenize, normalizedName, sparseDense, DENSE_ADMIT_COSINE, DENSE_DIM };
