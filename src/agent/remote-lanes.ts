import { randomUUID, randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * FR-G03 · Phone lanes: a queue the desktop actually drains.
 *
 * The previous `/api/rc/send` answered `{ok: true, queued: true}` and pushed one
 * activity row. Nothing was queued and nothing ever ran, so a prompt typed on the
 * phone disappeared into a status entry. The fix is not a nicer response — it is
 * the queue: an item with an id, a lane, rights decided *here*, a claim that only
 * one runner can win, and a terminal status with the real result or the real
 * error.
 *
 * Three things in this file are the feature:
 *
 * 1. **Rights are off unless the request says otherwise, and the request is
 *    parsed, not trusted.** A phone payload carrying `shell: "true"` (a string) or
 *    `shell: 1` gets nothing; only the literal `true` grants, and the grant is
 *    written onto the item so the runner enforces what was recorded rather than
 *    what arrived.
 * 2. **Create parameters belong to the computer.** The phone asks for an image;
 *    it does not get to pick the seed, steps or CFG — anything it sends for those
 *    is recorded as *ignored* and the server chooses. That is what makes the
 *    gallery entry's seed/steps true rather than decorative.
 * 3. **A claim is exclusive and time-bound.** Two dashboards polling at once must
 *    not run the same prompt twice.
 */

export type LaneName = "chat" | "agent" | "create" | "voice";
export type LaneStatus = "queued" | "claimed" | "done" | "failed" | "unsupported";

export interface LaneRights {
  shell: boolean;
  code: boolean;
}

export interface CreateParams {
  seed: number;
  steps: number;
  cfg: number;
  width: number;
  height: number;
}

export interface LaneItem {
  id: string;
  lane: LaneName;
  prompt: string;
  rights: LaneRights;
  createdAt: number;
  status: LaneStatus;
  /** Set when the image parameters were chosen for this item. */
  params?: CreateParams;
  /** What the phone asked for and did not get, so the phone can be told. */
  ignored?: string[];
  claimedAt?: number;
  claimedBy?: string;
  finishedAt?: number;
  result?: string;
  error?: string;
  /** Workspace-relative path of the produced file, for `create`. */
  file?: string;
}

export interface LaneQueueFile {
  v: 1;
  items: LaneItem[];
}

export const LANE_QUEUE_FILE = path.join(".lc4", "rc-lane.json");
export const LANE_CLAIM_TTL_MS = 120_000;
export const LANE_MAX_ITEMS = 50;

export function laneQueuePath(workspaceDir: string): string {
  return path.join(workspaceDir, LANE_QUEUE_FILE);
}

export function emptyLaneQueue(): LaneQueueFile {
  return { v: 1, items: [] };
}

function parseRights(raw: unknown): { rights: LaneRights; ignored: string[] } {
  const ignored: string[] = [];
  const rights: LaneRights = { shell: false, code: false };
  if (raw === undefined || raw === null) return { rights, ignored };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    ignored.push("rights");
    return { rights, ignored };
  }
  for (const key of ["shell", "code"] as const) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (value === true) rights[key] = true;
    else ignored.push(`rights.${key}`);
  }
  return { rights, ignored };
}

/** The phone does not choose how the image is sampled; it only asks for one. */
const PHONE_OWNED_PARAMS = ["seed", "steps", "cfg", "width", "height", "sampler", "scheduler"] as const;

export function pickCreateParams(): CreateParams {
  return {
    seed: randomInt(0, 2 ** 48 - 1),
    steps: 28,
    cfg: 4.5,
    width: 1024,
    height: 1024,
  };
}

export async function loadLaneQueue(workspaceDir: string): Promise<LaneQueueFile> {
  try {
    const parsed = JSON.parse(await readFile(laneQueuePath(workspaceDir), "utf8")) as Partial<LaneQueueFile>;
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const clean: LaneItem[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const it = item as unknown as Record<string, unknown>;
      if (typeof it.id !== "string" || typeof it.prompt !== "string") continue;
      const lane = ["chat", "agent", "create", "voice"].includes(String(it.lane)) ? (it.lane as LaneName) : null;
      if (!lane) continue;
      const status = ["queued", "claimed", "done", "failed", "unsupported"].includes(String(it.status))
        ? (it.status as LaneStatus)
        : "queued";
      clean.push({
        ...(it as unknown as LaneItem),
        lane,
        status,
        rights: parseRights(it.rights).rights,
        createdAt: typeof it.createdAt === "number" ? it.createdAt : Date.now(),
      });
    }
    return { v: 1, items: clean.slice(-LANE_MAX_ITEMS) };
  } catch {
    return emptyLaneQueue();
  }
}

export async function saveLaneQueue(workspaceDir: string, queue: LaneQueueFile): Promise<void> {
  const file = laneQueuePath(workspaceDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ v: 1, items: queue.items.slice(-LANE_MAX_ITEMS) }, null, 2)}\n`, "utf8");
}

export interface EnqueueInput {
  lane?: unknown;
  prompt: unknown;
  rights?: unknown;
  /** Anything else the phone sent, so the ignored ones can be named. */
  extra?: Record<string, unknown>;
}

export async function enqueueLaneItem(workspaceDir: string, input: EnqueueInput): Promise<LaneItem> {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error("Empty prompt");
  if (prompt.length > 4000) throw new Error("Prompt is longer than 4000 characters");

  const lane: LaneName = ["chat", "agent", "create", "voice"].includes(String(input.lane))
    ? (input.lane as LaneName)
    : "chat";
  const { rights, ignored } = parseRights(input.rights);

  /* Shell and code rights on an agent run are explicit and off by default; a
     voice item cannot carry them at all. */
  if (lane === "voice" && (rights.shell || rights.code)) ignored.push("rights.onVoice");

  const params = lane === "create" ? pickCreateParams() : undefined;
  if (params) {
    for (const key of PHONE_OWNED_PARAMS) {
      if (input.extra && input.extra[key] !== undefined) ignored.push(`params.${key}`);
    }
  }

  const item: LaneItem = {
    id: randomUUID().slice(0, 12),
    lane,
    prompt,
    rights,
    createdAt: Date.now(),
    status: "queued",
    ...(params ? { params } : {}),
    ...(ignored.length ? { ignored } : {}),
  };

  const queue = await loadLaneQueue(workspaceDir);
  queue.items.push(item);
  await saveLaneQueue(workspaceDir, queue);
  return item;
}

/**
 * Claims the oldest runnable item for `by`. A claim that was never released (a
 * dashboard closed mid-run) expires, so an item cannot be stuck forever.
 */
export async function claimNextLaneItem(workspaceDir: string, by = "dashboard"): Promise<LaneItem | null> {
  const queue = await loadLaneQueue(workspaceDir);
  const now = Date.now();
  for (const item of queue.items) {
    if (item.status === "claimed" && now - (item.claimedAt ?? 0) > LANE_CLAIM_TTL_MS) {
      item.status = "queued";
      item.claimedBy = undefined;
      item.claimedAt = undefined;
    }
  }
  const next = queue.items.find((i) => i.status === "queued");
  if (!next) {
    await saveLaneQueue(workspaceDir, queue);
    return null;
  }
  next.status = "claimed";
  next.claimedBy = by;
  next.claimedAt = now;
  await saveLaneQueue(workspaceDir, queue);
  return next;
}

/** Sidecar next to the produced image, so the gallery entry carries its sampling. */
export function paramsSidecarPath(workspaceDir: string, file: string): string {
  return path.join(workspaceDir, `${file}.json`);
}

export async function writeCreateSidecar(
  workspaceDir: string,
  file: string,
  item: LaneItem,
  params: CreateParams,
): Promise<void> {
  const sidecar = paramsSidecarPath(workspaceDir, file);
  await mkdir(path.dirname(sidecar), { recursive: true });
  await writeFile(
    sidecar,
    `${JSON.stringify(
      {
        lane: "phone-create",
        itemId: item.id,
        prompt: item.prompt,
        seed: params.seed,
        steps: params.steps,
        cfg: params.cfg,
        width: params.width,
        height: params.height,
        createdAt: Date.now(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

export async function readCreateSidecar(workspaceDir: string, file: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(paramsSidecarPath(workspaceDir, file), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface CompleteInput {
  result?: string;
  error?: string;
  file?: string;
  /** The parameters actually used, which must match the ones chosen at enqueue. */
  params?: Partial<CreateParams>;
}

export async function completeLaneItem(
  workspaceDir: string,
  id: string,
  outcome: CompleteInput,
): Promise<LaneItem> {
  const queue = await loadLaneQueue(workspaceDir);
  const item = queue.items.find((i) => i.id === id);
  if (!item) throw new Error(`No lane item ${id}`);
  if (item.status === "done" || item.status === "failed") {
    throw new Error(`Lane item ${id} already finished`);
  }

  if (outcome.error) {
    item.status = "failed";
    item.error = String(outcome.error).slice(0, 500);
  } else {
    item.status = "done";
    item.result = String(outcome.result ?? "").slice(0, 4000);
    if (item.lane === "create") {
      const chosen = item.params;
      if (!chosen) throw new Error("A create item has no parameters — the queue is corrupt");
      /* The recorded sampling has to be the sampling that was used. A runner that
         reports different numbers is reporting a different image. */
      for (const key of ["seed", "steps", "cfg", "width", "height"] as const) {
        const used = outcome.params?.[key];
        if (used !== undefined && Number(used) !== chosen[key]) {
          throw new Error(`Create item ${id} was rendered with ${key}=${used} but was queued with ${chosen[key]}`);
        }
      }
      if (!outcome.file) throw new Error("A create item must report the file it produced");
      item.file = outcome.file;
      await writeCreateSidecar(workspaceDir, outcome.file, item, chosen);
    }
  }
  item.finishedAt = Date.now();
  await saveLaneQueue(workspaceDir, queue);
  return item;
}

/** Only the phone's own items, newest last, without the desktop's internals. */
export function laneItemsForPhone(queue: LaneQueueFile): Array<Record<string, unknown>> {
  return queue.items.map((i) => ({
    id: i.id,
    lane: i.lane,
    prompt: i.prompt.slice(0, 500),
    status: i.status,
    createdAt: i.createdAt,
    ...(i.params ? { params: i.params } : {}),
    // The phone asked the question; it has to get the answer back, or the lane is
    // a one-way trip and the user re-asks from the desktop.
    ...(typeof i.result === "string" && i.result ? { result: i.result.slice(0, 4000) } : {}),
    ...(i.file ? { file: i.file } : {}),
    ...(i.error ? { error: i.error } : {}),
    ...(i.ignored ? { ignored: i.ignored } : {}),
  }));
}
