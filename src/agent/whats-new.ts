import { APP_VERSION } from "./version.ts";

/**
 * Release notes that ship inside the binary.
 *
 * They live as data in TypeScript rather than as a fetched page or a markdown
 * file read at runtime: "What's new" has to work on a plane, in a sandbox with
 * no network, and on the first run after an install, when nothing else does. A
 * network call in this path would be a bug that only shows up offline, so the
 * module deliberately imports nothing that can reach the network.
 */

export interface ReleaseNoteEntry {
  /** Product version this entry belongs to, matching `version.ts`. */
  version: string;
  /** ISO date the version went out. */
  date: string;
  /** One line, concrete, no marketing. */
  title: string;
  /** What changed, in plain language — what the user can now do or trust. */
  detail: string;
}

/**
 * Newest first. `releaseNotes()` sorts by date anyway, so a misplaced entry
 * cannot show up in the wrong order in the UI.
 */
export const RELEASE_NOTES: ReleaseNoteEntry[] = [
  {
    version: "2026.12.22",
    date: "2027-01-01",
    title: "Approvals are proven on the agent's own turn",
    detail:
      "The dashboard now has a test that drives a real model turn: the agent asks, the file does not exist while you are being asked, and it appears only after you allow it. A second intent in the same chat asks again, because one approval is not a standing rule.",
  },
  {
    version: "2026.12.22",
    date: "2026-12-31",
    title: "Sandbox tests stopped proving themselves",
    detail:
      "Confinement checks now write to a location you can really write outside the sandbox, prove it with a control, and then require the sandboxed attempt to leave no bytes. The old checks wrote to /etc, which fails for everyone and proved nothing.",
  },
  {
    version: "2026.12.20",
    date: "2026-12-30",
    title: "Linux egress works behind a socket, not a policy file",
    detail:
      "In a namespace with no route, a proxy cannot reach anything. Egress now leaves through a unix socket to a relay on the host, so policy, tokens and the upstream all live outside the sandbox — a forged token gets a 407.",
  },
  {
    version: "2026.12.18",
    date: "2026-12-29",
    title: "Tools can no longer be promised and missing",
    detail:
      "Each mode declares the tools its own prompt talks about, and construction fails if one is not registered. Chat mode no longer claims it can read PDFs without a reader installed.",
  },
  {
    version: "2026.12.14",
    date: "2026-12-27",
    title: "Approvals are single-use and bound to the exact call",
    detail:
      "An approval covers one tool call with those arguments in that workspace. Replaying it, or spending it on a different path, is refused — including from a separate process.",
  },
  {
    version: "2026.12.10",
    date: "2026-12-23",
    title: "One break-glass window, read by every layer",
    detail:
      "Filesystem, network, shell and subagent checks all consult the same window, and it expires on a clock. There is no second, quieter way to widen permissions.",
  },
  {
    version: "2026.12.06",
    date: "2026-12-21",
    title: "Updates tell you before they touch anything",
    detail:
      "`harness update` reports the version and stops. Installing takes an explicit flag, the download is checked against the release digest, and a mismatch refuses rather than writing a binary.",
  },
  {
    version: "2026.12.02",
    date: "2026-12-20",
    title: "Parity claims are checked, not remembered",
    detail:
      "Every claimed feature has to resolve to a real test or a real file. `harness parity` fails when a claim rots, so 'done' means something a month later.",
  },
];

export interface ReleaseNotesView {
  current: string;
  count: number;
  entries: ReleaseNoteEntry[];
}

function byDateDesc(a: ReleaseNoteEntry, b: ReleaseNoteEntry): number {
  if (a.date === b.date) return a.version < b.version ? 1 : -1;
  return a.date < b.date ? 1 : -1;
}

/** Newest first; `limit` truncates after sorting so callers cannot reorder by accident. */
export function listReleaseNotes(limit?: number): ReleaseNoteEntry[] {
  const sorted = [...RELEASE_NOTES].sort(byDateDesc);
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 0) {
    return sorted.slice(0, Math.floor(limit));
  }
  return sorted;
}

export function releaseNotesView(limit?: number): ReleaseNotesView {
  const entries = listReleaseNotes(limit);
  return { current: APP_VERSION, count: entries.length, entries };
}

/**
 * Plain text, one block per entry. Deliberately dumb: the terminal renderer and
 * the dashboard both start from this, so there is one definition of what an
 * entry shows.
 */
export function renderReleaseNotes(entries: ReleaseNoteEntry[]): string {
  if (entries.length === 0) return "No release notes bundled.";
  return entries
    .map((e) => [`${e.version} · ${e.date}`, `  ${e.title}`, `  ${e.detail}`].join("\n"))
    .join("\n\n");
}
