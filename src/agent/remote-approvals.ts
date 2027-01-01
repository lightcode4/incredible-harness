import { createHash } from "node:crypto";

/**
 * FR-G05 · Approvals on the phone.
 *
 * The spec asks for one thing beyond "a card appears": the card must be **bound
 * to that exact command**. A phone card that says "Shell: npm test" is a
 * summary; the thing that runs is `args.command`. If the two can drift, the
 * approval is theatre — the human approves a label, the machine executes
 * something else.
 *
 * So each pending approval carries a fingerprint over the *exact* tool name and
 * args, the card ships both a verbatim command and that fingerprint, and the
 * decision is refused (409, and the request stays pending) when the fingerprint
 * the card was showing does not match the live request.
 *
 * The other half is the vote itself. `approved` must be a real boolean: the
 * earlier code did `body.approved ? "allow" : "deny"`, so a phone sending the
 * string `"false"` — which is truthy — allowed the command. A refusal of the
 * wrong shape is not a refusal.
 */

/** Stable JSON for args: key order must not change the fingerprint. */
function canonical(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[deep]";
  if (Array.isArray(value)) return value.map((v) => canonical(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  }
  return value;
}

export function approvalFingerprint(toolName: string, args: unknown): string {
  const payload = JSON.stringify({ toolName, args: canonical(args ?? {}) });
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

/** What the person being asked actually needs: the exact thing, not a summary. */
export interface PhoneApprovalCard {
  id: string;
  /** The real tool id (`write_file`), not the human label. */
  toolName: string;
  /** The exact string that will run / path that will be written, untruncated. */
  command: string;
  /** The exact args, so nothing is lost to prose. */
  args: Record<string, unknown>;
  fingerprint: string;
  summary: string;
  sessionId: string;
  ts: number;
}

export interface PendingApprovalMeta {
  approvalId: string;
  sessionId: string;
  title: string;
  detail: string;
  ts: number;
  request?: { toolName: string; args: Record<string, unknown> };
  fingerprint?: string;
}

/** The exact target of a tool call, in the form a human can check at a glance. */
export function exactTarget(toolName: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  if (typeof a.command === "string" && a.command.trim()) return a.command;
  if (typeof a.path === "string" && a.path.trim()) {
    const content = typeof a.content === "string" ? a.content : null;
    return content === null ? a.path : `${a.path} (${content.length} bytes of content)`;
  }
  return JSON.stringify(a);
}

export function phoneApprovalCard(meta: PendingApprovalMeta): PhoneApprovalCard {
  const request = meta.request ?? { toolName: meta.title, args: {} };
  return {
    id: meta.approvalId,
    toolName: request.toolName,
    command: exactTarget(request.toolName, request.args),
    args: request.args ?? {},
    fingerprint: meta.fingerprint ?? approvalFingerprint(request.toolName, request.args),
    summary: meta.detail || meta.title,
    sessionId: meta.sessionId,
    ts: meta.ts,
  };
}

export interface ApprovalDecisionBody {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Decide a pending approval on behalf of the phone.
 *
 * `pending` and `meta` are the server's own live stores, passed in rather than
 * duplicated here, so the route can never act on a copy that has drifted from
 * what the agent is waiting on.
 */
export function decidePhoneApproval(
  input: { id?: unknown; approved?: unknown; fingerprint?: unknown },
  live: {
    pending: Map<string, { resolve: (v: { decision: "allow" | "deny"; feedback?: string }) => void; timer?: unknown }>;
    meta: Map<string, PendingApprovalMeta>;
  },
): ApprovalDecisionBody {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) return { status: 400, body: { error: "id is required" } };

  // A refusal must be a real refusal, not a truthy string.
  if (typeof input.approved !== "boolean") {
    return { status: 400, body: { error: "approved must be true or false" } };
  }

  const pending = live.pending.get(id);
  const meta = live.meta.get(id);
  if (!pending || !meta) {
    return { status: 404, body: { error: "Approval expired or not found" } };
  }

  // The card the human looked at must still describe the command that will run.
  if (input.fingerprint !== undefined && input.fingerprint !== null && input.fingerprint !== "") {
    if (typeof input.fingerprint !== "string") {
      return { status: 400, body: { error: "fingerprint must be a string" } };
    }
    const current = meta.fingerprint ?? phoneApprovalCard(meta).fingerprint;
    if (input.fingerprint !== current) {
      // Deliberately does not consume the request: the human still has to decide
      // on the real one, and a stale card cannot spend the live approval.
      return { status: 409, body: { error: "This card no longer matches the pending command" } };
    }
  }

  if (pending.timer) clearTimeout(pending.timer as ReturnType<typeof setTimeout>);
  live.pending.delete(id);
  live.meta.delete(id);
  pending.resolve({ decision: input.approved ? "allow" : "deny", feedback: "Decided from the phone" });
  return { status: 200, body: { ok: true, decision: input.approved ? "allow" : "deny" } };
}
