/**
 * Token estimation for mixed CJK / Latin / code payloads.
 *
 * The previous harness used `chars / 4`, which underestimates CJK by ~2–3×
 * (a 4-char Chinese sentence is 4 tokens, not 1) and overestimates loose code.
 * Wrong numbers cause both silent truncation and provider context overflows, so
 * every budget decision in the harness reads from here instead of `len / 4`.
 *
 * Deliberately dependency-free: this is an estimate with a known bias, not a
 * substitute for a provider tokenizer. Constants below are calibrated against
 * cl100k / o200k on prose, code and Chinese text.
 */

const CJK = /[\u1100-\u11ff\u2e80-\u2fdf\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/g;

/**
 * Global calibration multiplier, corrected from provider-reported usage.
 *
 * The static constants below are calibrated on public corpora, but every model
 * tokenizer differs (and tool schemas tokenize worse than prose). Instead of
 * pretending the estimate is exact, the harness measures `usage.inputTokens`
 * against what it predicted and nudges this factor with an EMA. Kept out of the
 * per-call API so budgets everywhere share one corrected view.
 */
let calibrationFactor = 1;

export function setTokenCalibrationFactor(factor: number): void {
  calibrationFactor = Number.isFinite(factor) ? Math.min(4, Math.max(0.25, factor)) : 1;
}

export function getTokenCalibrationFactor(): number {
  return calibrationFactor;
}

/** Cheap structural counts that matter for prompting overhead. */
export interface TextStats {
  chars: number;
  cjkChars: number;
  newlines: number;
  tokens: number;
}

export function analyzeText(text: string): TextStats {
  if (!text) return { chars: 0, cjkChars: 0, newlines: 0, tokens: 0 };
  const cjkChars = (text.match(CJK) ?? []).length;
  const newlines = (text.match(/\n/g) ?? []).length;
  const rest = Math.max(0, text.length - cjkChars);
  // CJK ≈ 1 token/char in modern BPE; Latin prose ≈ 3.8 chars/token;
  // newlines/excess whitespace add framing tokens.
  const tokens = (cjkChars * 1.0 + rest / 3.8 + newlines * 0.15) * calibrationFactor;
  return { chars: text.length, cjkChars, newlines, tokens: Math.ceil(tokens) };
}

/** Estimate tokens for one string. */
export function estimateTextTokens(text: string): number {
  return analyzeText(text).tokens;
}

/**
 * Factor-free estimate for decisions that must not move when the calibration
 * factor moves. Context-overflow recovery uses this: the provider has told us the
 * prompt is too large, so shrinking it must not depend on a learned multiplier
 * that could currently be optimistic.
 */
export function estimateTextTokensUncalibrated(text: string): number {
  return Math.ceil(analyzeText(text).tokens / (calibrationFactor || 1));
}

/** Estimate tokens for a JSON payload sent to a provider (tool schemas, args). */
export function estimateJsonTokens(value: unknown): number {
  if (value === undefined) return 0;
  let json: string;
  try {
    json = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return 256;
  }
  // Structural punctuation (braces, quotes, colons) tokenizes denser than prose.
  return Math.ceil(estimateTextTokens(json) * 1.08);
}

/**
 * Clip text to a token budget at a natural boundary (paragraph → line → char),
 * appending a marker so the model knows the content was truncated.
 * Replaces blind `slice(0, N)` which can cut mid-instruction.
 */
export function trimTextToTokens(text: string, maxTokens: number, marker?: string): string {
  if (maxTokens <= 0) return "";
  const total = estimateTextTokens(text);
  if (total <= maxTokens) return text;

  const note = marker ?? `\n\n... [trimmed ${total - maxTokens} tokens to fit the model context window]`;
  const budgetChars = Math.max(200, Math.floor(text.length * (maxTokens / total)));

  const candidates = [
    text.lastIndexOf("\n\n", budgetChars),
    text.lastIndexOf("\n", budgetChars),
    text.lastIndexOf(". ", budgetChars),
    budgetChars,
  ].filter((i) => i > budgetChars * 0.5);

  let cut = candidates[0] ?? budgetChars;
  // Shrink until the estimate actually fits (CJK-dense text may need more).
  let guard = 0;
  while (estimateTextTokens(text.slice(0, cut)) + estimateTextTokens(note) > maxTokens && guard++ < 32) {
    cut = Math.floor(cut * 0.92);
    if (cut < 200) break;
  }
  return text.slice(0, cut).trimEnd() + note;
}
