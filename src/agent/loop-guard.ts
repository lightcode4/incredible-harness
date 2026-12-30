import { createHash } from "node:crypto";

/**
 * Loop Guard (FR-C19):
 * - Detects repeated near-identical tool calls without progress.
 * - Caps consecutive announcement-only turns (no tool call, no final answer).
 */
export class AgentLoopGuard {
  private readonly maxRepeats: number;
  private readonly maxAnnouncementTurns: number;
  private readonly recentFingerprints: string[] = [];
  private announcementStreak = 0;

  constructor(opts?: { maxRepeats?: number; maxAnnouncementTurns?: number }) {
    this.maxRepeats = Math.max(2, opts?.maxRepeats ?? 3);
    this.maxAnnouncementTurns = Math.max(1, opts?.maxAnnouncementTurns ?? 2);
  }

  recordToolCall(toolName: string, args: unknown): { ok: true } | { ok: false; reason: string } {
    this.announcementStreak = 0;
    const fp = createHash("sha256")
      .update(`${toolName}:${JSON.stringify(args ?? {})}`)
      .digest("hex")
      .slice(0, 16);
    this.recentFingerprints.push(fp);
    if (this.recentFingerprints.length > 20) this.recentFingerprints.shift();
    const count = this.recentFingerprints.filter((x) => x === fp).length;
    if (count >= this.maxRepeats) {
      return {
        ok: false,
        reason: `Loop guard stopped run: "${toolName}" was called ${count} times with identical arguments without progress.`,
      };
    }
    return { ok: true };
  }

  recordAnnouncementOnlyTurn(): { ok: true } | { ok: false; reason: string } {
    this.announcementStreak += 1;
    if (this.announcementStreak > this.maxAnnouncementTurns) {
      return {
        ok: false,
        reason: `Loop guard stopped run: ${this.announcementStreak} consecutive announcement-only turns without action.`,
      };
    }
    return { ok: true };
  }
}
