import { createHash } from "node:crypto";

/**
 * Optimistic concurrency for the HTTP surface.
 *
 * Two writers (the UI, an agent tool call, a teammate on the LAN) editing the same file
 * used to be last-write-wins with no trace of the lost edit. An `ETag` plus an optional
 * `If-Match` turns that into a detectable conflict, and the 409 body ships both versions
 * so the caller can merge instead of guessing.
 */

export function etagFor(content: string | Buffer): string {
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
  return `"sha256-${hash}"`;
}

/** Accept both quoted and bare tags, and the `W/` weak prefix. */
export function normalizeEtag(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/^W\//, "");
  if (!trimmed) return undefined;
  if (trimmed === "*") return "*";
  return trimmed.startsWith('"') ? trimmed : `"${trimmed}"`;
}

export interface ConflictDetail {
  path: string;
  expectedEtag: string;
  currentEtag: string;
  current: string;
  /** What the caller tried to write, so the client can offer a merge. */
  attempted?: string;
  /** Machine-readable pointer for how to proceed when a merge was attempted. */
  hint?: string;
}

export function conflictPayload(detail: ConflictDetail): Record<string, unknown> {
  return {
    error:
      "File changed since you read it. Re-read and retry, or resend with `force: true` to overwrite.",
    code: "VERSION_CONFLICT",
    conflict: true,
    path: detail.path,
    expectedEtag: detail.expectedEtag,
    currentEtag: detail.currentEtag,
    current: detail.current,
    ...(detail.attempted !== undefined ? { attempted: detail.attempted } : {}),
    ...(detail.hint !== undefined ? { hint: detail.hint } : {}),
  };
}

interface Hunk {
  /** Start index in the base array (inclusive). */
  start: number;
  /** End index in the base array (exclusive). */
  end: number;
  replacement: string[];
}

/** LCS-based line diff of `base` → `next`, expressed as replacement hunks. */
function diffHunks(base: string[], next: string[]): Hunk[] | null {
  if (base.length > 4000 || next.length > 4000) return null;
  const n = base.length;
  const m = next.length;
  // DP table of LCS lengths; n*m grows fast, hence the cap above.
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = base[i] === next[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let pendingStart = -1;
  let pending: string[] = [];
  const flush = (endBase: number) => {
    if (pendingStart >= 0) {
      hunks.push({ start: pendingStart, end: endBase, replacement: pending });
      pendingStart = -1;
      pending = [];
    }
  };
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === next[j]) {
      flush(i);
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      if (pendingStart < 0) pendingStart = i;
      pending.push(next[j]!);
      j++;
    } else if (i < n) {
      if (pendingStart < 0) pendingStart = i;
      i++;
    }
  }
  flush(n);
  return hunks;
}

/**
 * Three-way merge for line-based text. Returns null when both sides changed the same
 * region — the caller then surfaces a real conflict instead of guessing.
 */
export function tryThreeWayMerge(base: string, ours: string, theirs: string): { merged: string; conflicts: number } | null {
  if (ours === theirs) return { merged: ours, conflicts: 0 };
  if (base === ours) return { merged: theirs, conflicts: 0 };
  if (base === theirs) return { merged: ours, conflicts: 0 };

  const baseLines = base.split("\n");
  const ourHunks = diffHunks(baseLines, ours.split("\n"));
  const theirHunks = diffHunks(baseLines, theirs.split("\n"));
  if (!ourHunks || !theirHunks) return null;

  const all = [
    ...ourHunks.map((h) => ({ ...h, side: "ours" as const })),
    ...theirHunks.map((h) => ({ ...h, side: "theirs" as const })),
  ].sort((a, b) => a.start - b.start || a.end - b.end);

  // Overlapping base ranges from opposite sides cannot be merged mechanically.
  for (let k = 0; k < all.length; k++) {
    const a = all[k]!;
    for (let l = k + 1; l < all.length; l++) {
      const b = all[l]!;
      if (a.side === b.side) continue;
      // Pure insertions at the same point (e.g. both sides appended a line) are kept
      // in a deterministic order instead of being reported as a conflict; a change that
      // rewrites an overlapping region is a real conflict.
      const overlap = Math.max(a.start, b.start) < Math.min(a.end, b.end);
      if (overlap) return null;
    }
  }

  const out: string[] = [];
  let cursor = 0;
  for (const hunk of all) {
    while (cursor < hunk.start) out.push(baseLines[cursor++]!);
    out.push(...hunk.replacement);
    cursor = Math.max(cursor, hunk.end);
  }
  while (cursor < baseLines.length) out.push(baseLines[cursor++]!);
  return { merged: out.join("\n"), conflicts: 0 };
}
