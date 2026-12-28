import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  buildRetrievalIndex,
  searchRetrieval,
  scoreExternal,
  internals,
  type RetrievalEntry,
} from "../../src/agent/skill-retrieval.ts";
import { admitHybridCandidates, HYBRID_ADMISSION } from "../../src/agent/skill-router.ts";

/**
 * Parity + behavior tests for the ECC-derived hybrid skill-routing engine.
 *
 * The small-index cases are ported verbatim from ECC's
 * tests/lib/context-retrieval.test.js so the TypeScript port is proven to match
 * the original engine numerically. The routing eval runs the engine over an
 * authentic fixture (real ECC skill descriptions + a slice of ECC's labeled
 * routing corpus) and holds it to ECC's own quality thresholds.
 */

const entry = (
  id: string,
  name: string,
  description: string,
  ownerModuleId = "workflow-quality",
): RetrievalEntry => ({ id, name, description, ownerModuleId, packId: ownerModuleId });

export function register(th: TestHarness): void {
  // ── Parity: self-contained ranking behavior ──────────────────────────────
  th.test("skill-retrieval — exact canonical name anchors the cited skill first", () => {
    const index = buildRetrievalIndex([
      entry("skill:feature", "feature", "Feature workflow for the win."),
      entry("skill:other", "other", " Mentions feature workflows in prose only."),
    ]);
    const ranked = searchRetrieval(index, "Use the feature workflow for this change.");
    expect(ranked[0]!.id).toBe("skill:feature");
    expect(ranked[0]!.exact).toBe(true);
  });

  th.test("skill-retrieval — bm25 ranks multi-token matches over single incidental", () => {
    const index = buildRetrievalIndex([
      entry("skill:a", "a", "Keyboard navigation and focus management for forms."),
      entry("skill:b", "b", "General project governance and documentation maps."),
      entry("skill:c", "c", "Benchmarking latency and page load speed."),
    ]);
    expect(searchRetrieval(index, "keyboard navigation in my settings form")[0]!.id).toBe("skill:a");
  });

  th.test("skill-retrieval — a single incidental query token produces no candidates", () => {
    const index = buildRetrievalIndex([
      entry("skill:finance", "finance", "Invoicing, billing cycles, and capital reporting."),
    ]);
    expect(searchRetrieval(index, "capital of Japan")).toEqual([]);
  });

  th.test("skill-retrieval — longer queries carry signal in one strong domain term", () => {
    const index = buildRetrievalIndex([
      entry("skill:rust-patterns", "rust-patterns", "Idiomatic Rust patterns for ownership and error handling."),
      entry("skill:rails-patterns", "rails-patterns", "Rails service objects and background job conventions."),
    ]);
    const ranked = searchRetrieval(index, "diagnose a memory leak in a rust background worker service");
    expect(ranked.some((c) => c.id === "skill:rust-patterns")).toBe(true);
  });

  th.test("skill-retrieval — hashed morphology leg connects query and description word forms", () => {
    const docVector = internals.denseVector([["keyboard", "navigation", "guidance"]]);
    const queryVector = internals.denseVector([["keyboard", "navigate"]]);
    expect(internals.dot(docVector, queryVector) >= internals.DENSE_ADMIT_COSINE).toBe(true);
    const index = buildRetrievalIndex([entry("skill:nav", "nav", "Keyboard navigation guidance only.")]);
    expect(searchRetrieval(index, "keyboard navigate")[0]!.id).toBe("skill:nav");
  });

  th.test("skill-retrieval — repeated words retain field-local log weighting for shared n-grams", () => {
    // abcd and abce share the abc trigram; the other four grams are unique.
    const dense = internals.denseVector([["abcd", "abce", "abcd", "abce"], ["abcd"]]);
    const word = 1 + Math.log(2);
    const gram = 1 + Math.log(0.5);
    const weights = [word + 1, word, word + gram, 1 + gram, 1 + gram, 1, 1];
    const norm = Math.hypot(...weights);
    const actual = Array.from(dense).filter(Boolean).sort((a, b) => a - b);
    expect(actual.length).toBe(weights.length);
    weights
      .sort((a, b) => a - b)
      .forEach((w, i) => expect(Math.abs(actual[i]! - w / norm) < 1e-12).toBe(true));
  });

  th.test("skill-retrieval — BM25 scores each distinct term and reports matched terms", () => {
    const index = buildRetrievalIndex([
      entry("skill:one", "one", "keyboard navigation"),
      entry("skill:two", "two", "keyboard focus navigation"),
      entry("skill:three", "three", "migration"),
    ]);
    const results = searchRetrieval(index, "navigation keyboard navigation");
    expect(results.map((r) => r.id)).toEqual(["skill:one", "skill:two"]);
    for (const r of results) expect(r.matchedTerms).toEqual(["navigation", "keyboard"]);
  });

  th.test("skill-retrieval — exact matching keeps the longest alias and ignores substrings", () => {
    const index = buildRetrievalIndex([
      entry("skill:go", "The Go Guide", "Install tooling"),
      entry("skill:other", "Other", "Setup"),
    ]);
    expect(searchRetrieval(index, "use theGoGuide to go")[0]!.exactAlias).toBe("the go guide");
    expect(searchRetrieval(index, "go guide")[0]!.exactAlias).toBe("go");
    expect(searchRetrieval(index, "gopher").some((r) => r.exact)).toBe(false);
  });

  th.test("skill-retrieval — stored dense vectors serialize only occupied dimensions ascending", () => {
    const reference = entry("skill:go", "Go", "Go go gopher testing");
    const [doc] = buildRetrievalIndex([reference]).documents;
    const expected = Array.from(doc!.dense.entries()).filter(([, w]) => w !== 0);
    expect(internals.sparseDense(reference)).toEqual(expected);
    expect(internals.sparseDense(entry("skill:a", "a", "in the"))).toEqual([]);
  });

  th.test("skill-retrieval — precomputed dense vectors rank identically to computed ones", () => {
    const entries = [
      entry("skill:db", "database-migrations", "Zero-downtime Postgres migrations with indexed columns."),
      entry("skill:nav2", "nav", "Keyboard navigation and focus."),
      entry("skill:svc", "services", "Two services own one record coordination."),
    ];
    const computed = buildRetrievalIndex(entries);
    const stored = buildRetrievalIndex(
      JSON.parse(JSON.stringify(entries.map((e) => ({ ...e, dense: internals.sparseDense(e) })))),
    );
    for (const q of ["postgres migration indexed column", "navigate faster", "two services own one record"]) {
      expect(searchRetrieval(stored, q, { limit: 15 })).toEqual(searchRetrieval(computed, q, { limit: 15 }));
    }
    expect(() => buildRetrievalIndex([{ ...entries[0]!, dense: [[internals.DENSE_DIM, 1]] }])).toThrow(
      "dense vector",
    );
  });

  th.test("skill-retrieval — external scoring shares query stats and penalizes doc length", () => {
    const index = buildRetrievalIndex([entry("skill:one", "one", "navigation")]);
    const external = [
      entry("skill:long", "long", "keyboard navigation extra words"),
      entry("skill:brief", "brief", "keyboard navigation"),
    ];
    const results = scoreExternal(index, "keyboard navigation keyboard", external);
    expect(results.map((r) => r.id)).toEqual(["skill:brief", "skill:long"]);
    expect(results[0]!.bm25 > results[1]!.bm25).toBe(true);
  });

  // ── Admission tiers ───────────────────────────────────────────────────────
  const cand = (
    id: string,
    bm25: number,
    matched: number,
    anchors: number,
    exact = false,
  ) => ({
    id,
    score: bm25,
    exact,
    dense: 0,
    bm25,
    matchedTerms: Array.from({ length: matched }, (_, i) => `t${i}`),
    anchorTerms: Array.from({ length: anchors }, (_, i) => `a${i}`),
    description: "",
    descriptionTruncated: false,
  });

  th.test("skill-router — admission auto-admits a single exact citation", () => {
    const a = admitHybridCandidates([cand("skill:x", 5, 1, 1, true), cand("skill:y", 30, 5, 2)]);
    expect(a.decision).toBe("auto");
    expect(a.selected!.id).toBe("skill:x");
  });

  th.test("skill-router — admission auto-admits a dominant scored match", () => {
    const a = admitHybridCandidates([cand("skill:x", 25, 3, 1), cand("skill:y", 10, 2, 1)]);
    expect(a.decision).toBe("auto");
    expect(a.selected!.id).toBe("skill:x");
  });

  th.test("skill-router — admission defers when the margin over #2 is thin", () => {
    const a = admitHybridCandidates([cand("skill:x", 22, 3, 1), cand("skill:y", 20, 3, 1)]);
    expect(a.decision).toBe("pending");
    expect(a.selected).toBe(undefined);
  });

  th.test("skill-router — admission offers a tier-2 fallback on strong-but-not-dominant evidence", () => {
    const a = admitHybridCandidates([cand("skill:x", 14, 2, 1), cand("skill:y", 5, 1, 0)]);
    expect(a.decision).toBe("pending");
    expect(a.fallback!.id).toBe("skill:x");
  });

  th.test("skill-router — admission selects nothing without candidates", () => {
    expect(admitHybridCandidates([]).decision).toBe("none");
  });

  // ── Routing eval over an authentic ECC corpus slice ───────────────────────
  th.test("skill-router — routing eval meets ECC quality thresholds (top-1 >= 0.80, top-3 >= 0.88)", async () => {
    const dir = fileURLToPath(new URL("../fixtures/skill-routing/", import.meta.url));
    const skills = JSON.parse(await readFile(dir + "skills.json", "utf8")) as RetrievalEntry[];
    const corpus = JSON.parse(await readFile(dir + "corpus.json", "utf8")) as {
      direct: Array<{ query: string; expected: string[] }>;
    };
    const index = buildRetrievalIndex(skills);

    let top1 = 0;
    let top3 = 0;
    let autoAdmits = 0;
    let wrongAutoAdmits = 0;
    for (const row of corpus.direct) {
      const ranked = searchRetrieval(index, row.query, { limit: 5 });
      const ids = ranked.map((r) => r.id);
      if (ids[0] && row.expected.includes(ids[0])) top1 += 1;
      if (ids.slice(0, 3).some((id) => row.expected.includes(id))) top3 += 1;
      const admission = admitHybridCandidates(ranked);
      if (admission.decision === "auto" && admission.selected) {
        autoAdmits += 1;
        if (!row.expected.includes(admission.selected.id)) wrongAutoAdmits += 1;
      }
    }
    const n = corpus.direct.length;
    const top1Rate = top1 / n;
    const top3Rate = top3 / n;
    const admissionPrecision = autoAdmits ? (autoAdmits - wrongAutoAdmits) / autoAdmits : 1;
    // Surface the numbers so a regression is legible in the run output.
    console.log(
      `[routing-eval] n=${n} top1=${top1Rate.toFixed(3)} top3=${top3Rate.toFixed(3)} ` +
        `autoAdmits=${autoAdmits} admissionPrecision=${admissionPrecision.toFixed(3)} ` +
        `(bars: auto bm25>=${HYBRID_ADMISSION.autoMinBm25})`,
    );
    expect(top1Rate >= 0.8).toBe(true);
    expect(top3Rate >= 0.88).toBe(true);
    expect(admissionPrecision >= 0.9).toBe(true);
  });
}
