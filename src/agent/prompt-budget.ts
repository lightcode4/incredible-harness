/**
 * Priority-aware system-prompt budgeting.
 *
 * A single-blob `slice()` cannot tell a hard safety rule from a decorative
 * preamble, so it silently drops whichever comes first. Instead, prompts are
 * composed as addressable sections with explicit priorities: when the budget is
 * tight, low-priority sections are removed first, and any section that survives
 * is trimmed at a natural boundary rather than mid-sentence.
 */
import { estimateTextTokens, trimTextToTokens } from "./tokenizer.ts";

export interface PromptSection {
  /** Stable identifier for debugging / telemetry. */
  id: string;
  /**
   * Higher = more important. Sections at or above HARD_FLOOR are never dropped
   * (core identity, safety policy); lower ones are evicted to fit.
   */
  priority: number;
  text: string;
  /** Optional sections may be dropped entirely when space is tight. */
  optional?: boolean;
}

export interface FittedPrompt {
  text: string;
  kept: string[];
  dropped: string[];
  tokens: number;
}

export const HARD_FLOOR = 100;

export function fitPromptSections(
  sections: PromptSection[],
  maxTokens: number,
  separator = "\n\n",
): FittedPrompt {
  const live = sections.filter((s) => s.text && s.text.trim().length > 0);
  if (live.length === 0) return { text: "", kept: [], dropped: [], tokens: 0 };

  const fixed = live.filter((s) => !s.optional && s.priority >= HARD_FLOOR);
  const droppable = live
    .filter((s) => !fixed.includes(s))
    .sort((a, b) => b.priority - a.priority);

  const fixedText = fixed.map((s) => s.text).join(separator);
  const fixedTokens = estimateTextTokens(fixedText);
  let remaining = maxTokens - fixedTokens;

  const kept: PromptSection[] = [...fixed];
  const dropped: string[] = [];

  for (const section of droppable) {
    const cost = estimateTextTokens(section.text) + estimateTextTokens(separator);
    if (cost <= remaining) {
      kept.push(section);
      remaining -= cost;
    } else if (remaining > 600) {
      const trimmed = trimTextToTokens(section.text, Math.floor(remaining - 40));
      if (trimmed.trim()) {
        kept.push({ ...section, text: trimmed });
        remaining = 0;
      } else {
        dropped.push(section.id);
      }
    } else {
      dropped.push(section.id);
    }
  }

  // Guard against a pathological core section exceeding the whole budget.
  let text = kept.map((s) => s.text).join(separator);
  if (estimateTextTokens(text) > maxTokens) {
    text = trimTextToTokens(text, maxTokens);
  }

  return {
    text,
    kept: kept.map((s) => s.id),
    dropped,
    tokens: estimateTextTokens(text),
  };
}
