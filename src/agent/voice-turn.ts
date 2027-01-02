import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * FR-E03 · FR-E04 · FR-E05 — the voice turn state machine.
 *
 * Audio capture and playback live in the voice surface, not here; what lives here
 * is the part that decides things, and every clause of the three specs is a
 * decision:
 *
 *  - **E03 push-to-talk** — only the audio between key-down and key-up is part of
 *    the turn. Frames before the press and after the release are discarded, even
 *    if the room stays noisy, because "the turn ended" cannot mean "and then it
 *    kept listening". A mic level test compares the measured level against the
 *    threshold, and a press held for three seconds with nothing above threshold
 *    produces the "No sound from mic" hint instead of a silent empty turn.
 *  - **E04 interruption** — while an answer is being spoken, a held voice frame
 *    above threshold counts toward barge-in. Barge-in does not cut mid-clause:
 *    playback stops at the next clause boundary, so the user hears a whole clause
 *    rather than half a word. When the model cannot answer yet the turn goes to
 *    `hold` and asks exactly once.
 *  - **E05 spoken commands** — "stop"/"stop it"/"never mind" interrupt at once.
 *    "wait" is ambiguous, so it is held for a grace period and only becomes an
 *    interrupt if nothing follows; if the user keeps talking, the word is
 *    released and the turn continues. "yes"/"no" only answer a card that is
 *    actually open. Anything that sends, buys, deletes or grants permissions
 *    always needs a click — voice alone never performs it.
 *
 * Threshold, grace and silence windows are options with the spec's numbers as
 * defaults, and the clock is injected, so the tests are about behaviour rather
 * than about timing luck.
 */

export type VoiceState = "idle" | "capturing" | "listening" | "thinking" | "speaking" | "hold";

/** Spec: "a 'No sound from mic' hint after three silent seconds". */
export const NO_SOUND_HINT_MS = 3000;
/** Below this the frame is silence; the mic test reports the same comparison. */
export const DEFAULT_THRESHOLD_DB = -45;
/** How long an ambiguous word waits before it is taken as a command. */
export const DEFAULT_COMMAND_GRACE_MS = 800;
/** Held voice this long while speaking is a barge-in, not a cough. */
export const DEFAULT_BARGE_IN_MS = 220;
export const FRAME_MS = 20;

export interface VoiceTurnOptions {
  thresholdDb?: number;
  noSoundMs?: number;
  graceMs?: number;
  bargeInMs?: number;
  /** Inject a clock in tests; defaults to Date.now. */
  now?: () => number;
}

export interface UtteranceResult {
  /** Frames between press and release that were above threshold. */
  voicedMs: number;
  silentMs: number;
  /** `true` only when there was something to transcribe. */
  audible: boolean;
  /** Nothing leaves the microphone unless the user held the key for it. */
  sentToAsr: boolean;
  /** The spec's hint, when the press was long enough and heard nothing. */
  hint: "No sound from mic" | null;
  micTest: { level: number; threshold: number; passes: boolean };
  state: VoiceState;
}

export type CommandKind =
  | "interrupt"
  | "held"
  | "resume"
  | "card-answer"
  | "needs-click"
  | "utterance"
  | "none";

export interface CommandOutcome {
  kind: CommandKind;
  /** The word that decided it, for the transcript. */
  heard: string;
  /** Why a command did not fire, in words that can be shown. */
  reason?: string;
  /** For `needs-click`: what a click would carry. */
  action?: string;
  /** For `held`: the deadline after which it becomes an interrupt. */
  graceUntil?: number;
  /** For `card-answer`. */
  answer?: boolean;
  state: VoiceState;
  cancelledTurn: boolean;
}

const INTERRUPT_WORDS = new Set(["stop", "stop it", "stop that", "quiet", "hush", "never mind", "nevermind", "cancel", "cancel that"]);
const AMBIGUOUS_WORDS = new Set(["wait", "wait a second", "hold on", "hang on", "one sec", "one second"]);
const AFFIRMATIVE = new Set(["yes", "yeah", "yep", "yes please", "sure", "ok", "okay", "do it", "go ahead"]);
const NEGATIVE = new Set(["no", "nope", "no thanks", "don't", "dont", "stop no"]);
/** Voice never performs these: a click is required, every time. */
const CLICK_REQUIRED =
  /\b(send|submit|buy|purchase|pay|checkout|delete|remove|erase|uninstall|install|grant|permission|permissions|authorise|authorize|share|publish|post)\b/i;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export class VoiceTurn {
  state: VoiceState = "idle";
  private readonly thresholdDb: number;
  private readonly noSoundMs: number;
  private readonly graceMs: number;
  private readonly bargeInMs: number;
  private readonly clock: () => number;

  private pressAt: number | null = null;
  private voicedMs = 0;
  private silentMs = 0;
  private lastLevel = 0;
  private captureFrames = 0;
  /** Frames heard while the answer was being spoken, for barge-in. */
  private bargeMs = 0;
  private stopAtBoundary = false;
  private turnCancelled = false;
  private holdAsks = 0;
  private pendingWait: { heard: string; deadline: number } | null = null;
  private cardOpen = false;
  /** Every decision, in order — the transcript of why the state moved. */
  readonly events: string[] = [];

  constructor(options: VoiceTurnOptions = {}) {
    this.thresholdDb = options.thresholdDb ?? DEFAULT_THRESHOLD_DB;
    this.noSoundMs = options.noSoundMs ?? NO_SOUND_HINT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_COMMAND_GRACE_MS;
    this.bargeInMs = options.bargeInMs ?? DEFAULT_BARGE_IN_MS;
    this.clock = options.now ?? Date.now;
  }

  private log(entry: string): void {
    this.events.push(entry);
    if (this.events.length > 200) this.events.shift();
  }

  get isCapturing(): boolean {
    return this.state === "capturing";
  }

  /** Key down. Capture opens here and nowhere else. */
  press(now = this.clock()): void {
    this.state = "capturing";
    this.pressAt = now;
    this.voicedMs = 0;
    this.silentMs = 0;
    this.captureFrames = 0;
    this.turnCancelled = false;
    this.log(`press@${now}`);
  }

  /**
   * One microphone frame. Returns whether it caused a barge-in, so the caller can
   * stop asking the model and let the new utterance through.
   */
  frame(db: number, now = this.clock()): { bargeIn: boolean; counted: boolean } {
    this.lastLevel = db;
    const voiced = db >= this.thresholdDb;
    if (this.state === "capturing") {
      this.captureFrames += 1;
      if (voiced) this.voicedMs += FRAME_MS;
      else this.silentMs += FRAME_MS;
      return { bargeIn: false, counted: true };
    }
    if (this.state === "speaking") {
      // Echo protection: while our own audio is playing, frames are not input —
      // they only count toward barge-in, and only a held voice gets there.
      this.bargeMs = voiced ? this.bargeMs + FRAME_MS : 0;
      if (this.bargeMs >= this.bargeInMs) {
        this.stopAtBoundary = true;
        this.bargeMs = 0;
        this.log(`barge-in@${now}`);
        return { bargeIn: true, counted: false };
      }
      return { bargeIn: false, counted: false };
    }
    return { bargeIn: false, counted: false };
  }

  /** Key up. Only what happened between press and release is the turn. */
  release(now = this.clock()): UtteranceResult {
    const heldMs = this.pressAt === null ? 0 : now - this.pressAt;
    const audible = this.voicedMs > 0;
    const hint = !audible && heldMs >= this.noSoundMs ? "No sound from mic" : null;
    if (!audible && heldMs >= this.noSoundMs) this.log(`no-sound-hint@${now} held=${heldMs}ms`);
    const result: UtteranceResult = {
      voicedMs: this.voicedMs,
      silentMs: this.silentMs,
      audible,
      sentToAsr: audible,
      hint,
      micTest: this.micTest(this.lastLevel),
      state: audible ? "listening" : "idle",
    };
    this.state = result.state;
    this.pressAt = null;
    this.log(`release@${now} audible=${audible} voicedMs=${this.voicedMs}`);
    return result;
  }

  /** The mic level test: the same comparison the capture path uses. */
  micTest(level = this.lastLevel): { level: number; threshold: number; passes: boolean } {
    return { level, threshold: this.thresholdDb, passes: level >= this.thresholdDb };
  }

  beginTurn(): void {
    this.state = "thinking";
    this.turnCancelled = false;
    this.holdAsks = 0;
    this.log("thinking");
  }

  /** An answer is being read aloud. Playback is interruptible from here on. */
  beginSpeaking(): void {
    this.state = "speaking";
    this.bargeMs = 0;
    this.stopAtBoundary = false;
    this.log("speaking");
  }

  /**
   * A clause boundary was reached. Returns `true` when playback must stop here —
   * that is the whole point of E04: the cut lands on a boundary, never inside a
   * clause.
   */
  clauseBoundary(): boolean {
    if (this.state === "speaking" && this.stopAtBoundary) {
      this.stopAtBoundary = false;
      this.state = "idle";
      this.turnCancelled = true;
      this.log("stopped-at-clause-boundary");
      return true;
    }
    return false;
  }

  /** The model cannot answer yet: ask once, and only once, per turn. */
  holdAsk(): { asked: boolean; reason?: string } {
    if (this.holdAsks >= 1) return { asked: false, reason: "the hold line was already said once this turn" };
    this.holdAsks += 1;
    this.state = "hold";
    this.log("hold-ask");
    return { asked: true };
  }

  setCardOpen(open: boolean): void {
    this.cardOpen = open;
  }

  /** Grace expiry. The ambiguous word becomes a command only here. */
  tick(now = this.clock()): { expired: boolean; heard?: string } {
    if (!this.pendingWait) return { expired: false };
    if (now < this.pendingWait.deadline) return { expired: false };
    const heard = this.pendingWait.heard;
    this.pendingWait = null;
    this.turnCancelled = true;
    this.state = "idle";
    this.log(`grace-expired@${now} word="${heard}" -> interrupt`);
    return { expired: true, heard };
  }

  /**
   * Something was said. This is where E05 lives: the grammar is small and the
   * precedence is deliberate — a click-required verb outranks "yes", and "yes"
   * outranks nothing unless a card is open.
   */
  heard(text: string, now = this.clock()): CommandOutcome {
    const said = normalize(text);
    const wait = this.pendingWait;
    if (wait) {
      // The word was held and the user kept talking: it was not a command.
      this.pendingWait = null;
      this.log(`grace-released word="${wait.heard}" -> "${said}"`);
      if (said && !AMBIGUOUS_WORDS.has(said)) {
        return {
          kind: "resume",
          heard: wait.heard,
          reason: "the ambiguous word was released because the turn continued",
          state: this.state === "idle" ? "thinking" : this.state,
          cancelledTurn: false,
        };
      }
      // Nothing after it: the wait stands, and `tick` will interrupt.
      this.pendingWait = wait;
    }

    const clickVerb = said.match(CLICK_REQUIRED);
    if (clickVerb) {
      const action = clickVerb[1].toLowerCase();
      this.log(`needs-click verb="${action}"`);
      return {
        kind: "needs-click",
        heard: action,
        action,
        reason: "that action needs a click: voice alone never sends, buys, deletes or changes permissions",
        state: this.state,
        cancelledTurn: false,
      };
    }

    if (INTERRUPT_WORDS.has(said)) {
      this.turnCancelled = true;
      this.state = "idle";
      this.log(`interrupt word="${said}"`);
      return { kind: "interrupt", heard: said, state: "idle", cancelledTurn: true };
    }

    if (AMBIGUOUS_WORDS.has(said)) {
      const deadline = now + this.graceMs;
      this.pendingWait = { heard: said, deadline };
      this.log(`held word="${said}" until ${deadline}`);
      return {
        kind: "held",
        heard: said,
        reason: "held for a moment in case you were still talking",
        graceUntil: deadline,
        state: this.state,
        cancelledTurn: false,
      };
    }

    if (AFFIRMATIVE.has(said) || NEGATIVE.has(said)) {
      if (!this.cardOpen) {
        return {
          kind: "none",
          heard: said,
          reason: "there is no open card for that answer to apply to",
          state: this.state,
          cancelledTurn: false,
        };
      }
      const answer = AFFIRMATIVE.has(said);
      this.log(`card-answer=${answer}`);
      return { kind: "card-answer", heard: said, answer, state: this.state, cancelledTurn: false };
    }

    if (!said) {
      return { kind: "none", heard: "", reason: "nothing was said", state: this.state, cancelledTurn: false };
    }
    return { kind: "utterance", heard: said, state: this.state, cancelledTurn: false };
  }

  get cancelled(): boolean {
    return this.turnCancelled;
  }

  snapshot(): Record<string, unknown> {
    return {
      state: this.state,
      thresholdDb: this.thresholdDb,
      noSoundMs: this.noSoundMs,
      graceMs: this.graceMs,
      bargeInMs: this.bargeInMs,
      cardOpen: this.cardOpen,
      pendingWait: this.pendingWait,
      cancelled: this.turnCancelled,
      events: [...this.events],
    };
  }
}

/**
 * HTTP surface. The voice surface drives the machine event by event; keeping it
 * behind an endpoint means the same decisions run whether the caller is the
 * built-in voice panel or a sidecar, and loopback-only because it is microphone
 * state.
 */
export interface VoiceTurnRouteDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
  isLoopback: (req: IncomingMessage) => boolean;
}

const PATH = "/api/voice/turn";

export function createVoiceTurnSession(): VoiceTurn {
  return new VoiceTurn();
}

export async function handleVoiceTurnRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: VoiceTurnRouteDeps,
  session: VoiceTurn,
): Promise<boolean> {
  if (url.pathname !== PATH) return false;
  if (req.method === "GET") {
    deps.sendJson(res, 200, { ok: true, session: session.snapshot() });
    return true;
  }
  if (req.method !== "POST") {
    deps.sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }
  if (!deps.isLoopback(req)) {
    deps.sendJson(res, 403, { ok: false, error: "The voice turn lives on this machine only" });
    return true;
  }
  type Body = { event?: string; db?: number; text?: string; open?: boolean };
  const body = await deps.readJsonBody<Body>(req).catch(() => ({}) as Body);
  const event = String(body.event ?? "");

  switch (event) {
    case "press":
      session.press();
      break;
    case "frame":
      if (typeof body.db !== "number" || Number.isNaN(body.db)) {
        deps.sendJson(res, 400, { ok: false, error: "frame needs a numeric db level" });
        return true;
      }
      {
        const armed = session.frame(body.db);
        deps.sendJson(res, 200, { ok: true, bargeIn: armed.bargeIn, counted: armed.counted, session: session.snapshot() });
        return true;
      }
    case "release":
      deps.sendJson(res, 200, { ok: true, utterance: session.release(), session: session.snapshot() });
      return true;
    case "heard":
      deps.sendJson(res, 200, { ok: true, outcome: session.heard(String(body.text ?? "")), session: session.snapshot() });
      return true;
    case "thinking":
      session.beginTurn();
      break;
    case "speaking":
      session.beginSpeaking();
      break;
    case "clause":
      deps.sendJson(res, 200, { ok: true, stop: session.clauseBoundary(), session: session.snapshot() });
      return true;
    case "hold-ask":
      deps.sendJson(res, 200, { ok: true, ...session.holdAsk(), session: session.snapshot() });
      return true;
    case "card":
      session.setCardOpen(body.open === true);
      break;
    case "tick":
      deps.sendJson(res, 200, { ok: true, ...session.tick(), session: session.snapshot() });
      return true;
    default:
      deps.sendJson(res, 400, {
        ok: false,
        error: `unknown event "${event}" — one of press, frame, release, heard, thinking, speaking, clause, hold-ask, card, tick`,
      });
      return true;
  }
  deps.sendJson(res, 200, { ok: true, session: session.snapshot() });
  return true;
}
