import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * The receiving side of sync: a small store that devices push to and pull from.
 * It only ever holds sealed items (see sync.ts), so whoever runs it cannot read
 * the chats; it does see item ids, sizes and times.
 */

export interface SealedItem {
  id: string;
  /** Position in the space's history; grows with every accepted change. */
  rev: number;
  device: string;
  sealed: { iv: string; tag: string; ct: string };
}

export interface PushChange {
  id: string;
  /** The revision this change was made on top of; 0 for a new item. */
  baseRev: number;
  sealed: SealedItem["sealed"];
}

export interface PushResult {
  id: string;
  accepted: boolean;
  /** The new revision when accepted, otherwise the one already stored. */
  rev: number;
}

export interface SyncHub {
  url: string;
  port: number;
  token: string;
  /** Addresses other devices on the network can use; empty when loopback only. */
  lanUrls: string[];
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 48 * 1024 * 1024;
const PAGE_BYTES = 12 * 1024 * 1024;
const MAX_WAIT_SECONDS = 25;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

class Space {
  private readonly dir: string;
  private readonly index = new Map<string, number>();
  private rev = 0;
  /** Changes when the stored data is lost, which tells devices to send everything again. */
  private epoch = "";
  private ready?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly waiters = new Set<() => void>();

  constructor(dir: string) {
    this.dir = dir;
  }

  private load(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const epochFile = path.join(this.dir, "epoch");
      this.epoch = await readFile(epochFile, "utf8").catch(() => "");
      if (!this.epoch) {
        this.epoch = randomBytes(12).toString("hex");
        await writeFile(epochFile, this.epoch, { mode: 0o600 });
      }
      for (const name of await readdir(this.dir)) {
        if (!name.endsWith(".json")) continue;
        const item = JSON.parse(await readFile(path.join(this.dir, name), "utf8")) as SealedItem;
        this.index.set(item.id, item.rev);
        this.rev = Math.max(this.rev, item.rev);
      }
    })();
    return this.ready;
  }

  private file(id: string): string {
    return path.join(this.dir, `${createHash("sha256").update(id).digest("hex")}.json`);
  }

  async changes(since: number): Promise<{ items: SealedItem[]; cursor: number; more: boolean; epoch: string }> {
    await this.load();
    const pending = [...this.index].filter(([, rev]) => rev > since).sort((a, b) => a[1] - b[1]);
    const items: SealedItem[] = [];
    let bytes = 0;
    let cursor = since;
    for (const [id] of pending) {
      const raw = await readFile(this.file(id), "utf8");
      if (items.length > 0 && bytes + raw.length > PAGE_BYTES) return { items, cursor, more: true, epoch: this.epoch };
      const item = JSON.parse(raw) as SealedItem;
      items.push(item);
      bytes += raw.length;
      cursor = Math.max(cursor, item.rev);
    }
    return { items, cursor, more: false, epoch: this.epoch };
  }

  /** Resolves once something newer than `since` exists, or after `seconds`. */
  async wait(since: number, seconds: number, signal: AbortSignal): Promise<void> {
    await this.load();
    if (this.rev > since || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, seconds * 1000);
      this.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  push(device: string, changes: PushChange[]): Promise<PushResult[]> {
    const run = this.queue.then(async () => {
      await this.load();
      const results: PushResult[] = [];
      for (const change of changes) {
        const stored = this.index.get(change.id) ?? 0;
        // Someone else changed it first: refuse, so the sender merges instead of overwriting.
        if (change.baseRev !== stored) {
          results.push({ id: change.id, accepted: false, rev: stored });
          continue;
        }
        const rev = this.rev + 1;
        const item: SealedItem = { id: change.id, rev, device, sealed: change.sealed };
        const file = this.file(change.id);
        const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await writeFile(temp, JSON.stringify(item), { mode: 0o600 });
          await rename(temp, file);
        } catch (error) {
          await rm(temp, { force: true }).catch(() => undefined);
          throw error;
        }
        this.rev = rev;
        this.index.set(change.id, rev);
        results.push({ id: change.id, accepted: true, rev });
      }
      for (const wake of [...this.waiters]) wake();
      return results;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Too much data in one request.");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The request was not valid JSON.");
  }
}

function parseChanges(value: unknown): PushChange[] {
  if (!Array.isArray(value) || value.length > 500) throw new HttpError(400, "changes must be a list of at most 500.");
  return value.map((raw) => {
    const c = raw as Partial<PushChange> | null;
    const s = c?.sealed;
    if (
      typeof c?.id !== "string" || !c.id || c.id.length > 300 ||
      !Number.isSafeInteger(c.baseRev) ||
      typeof s?.iv !== "string" || typeof s.tag !== "string" || typeof s.ct !== "string"
    ) {
      throw new HttpError(400, "A change is malformed.");
    }
    return { id: c.id, baseRev: c.baseRev!, sealed: { iv: s.iv, tag: s.tag, ct: s.ct } };
  });
}

export async function startSyncHub(options: {
  dir: string;
  token: string;
  port?: number;
  /** Listen on the whole network instead of this computer only. */
  lan?: boolean;
}): Promise<SyncHub> {
  if (options.token.length < 16) throw new Error("The hub key must have at least 16 characters.");
  const expected = createHash("sha256").update(`Bearer ${options.token}`).digest();
  const spaces = new Map<string, Space>();
  const spaceFor = (name: string | null): Space => {
    if (!name || name.length > 100) throw new HttpError(400, "A space name is required.");
    let space = spaces.get(name);
    if (!space) {
      space = new Space(path.join(options.dir, createHash("sha256").update(name).digest("hex").slice(0, 32)));
      spaces.set(name, space);
    }
    return space;
  };
  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const given = createHash("sha256").update(req.headers.authorization ?? "").digest();
      if (!timingSafeEqual(given, expected)) throw new HttpError(401, "Wrong or missing hub key.");
      const url = new URL(req.url ?? "/", "http://hub");
      if (url.pathname !== "/v1/changes") throw new HttpError(404, "Not found.");
      const space = spaceFor(url.searchParams.get("space"));
      if (req.method === "GET") {
        const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
        const wait = Math.min(MAX_WAIT_SECONDS, Math.max(0, Number(url.searchParams.get("wait")) || 0));
        if (wait) {
          const gone = new AbortController();
          res.once("close", () => gone.abort());
          await space.wait(since, wait, gone.signal);
        }
        send(res, 200, await space.changes(since));
      } else if (req.method === "POST") {
        const body = (await readBody(req)) as { device?: unknown; changes?: unknown };
        if (typeof body.device !== "string" || !body.device || body.device.length > 100) {
          throw new HttpError(400, "A device id is required.");
        }
        send(res, 200, { results: await space.push(body.device, parseChanges(body.changes)) });
      } else {
        throw new HttpError(405, "Method not allowed.");
      }
    })().catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      const known = error instanceof HttpError;
      send(res, known ? error.status : 500, { error: known ? error.message : "The hub could not store or read its data." });
    });
  });

  const host = options.lan ? "0.0.0.0" : "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4330, host, resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    token: options.token,
    lanUrls: options.lan
      ? Object.values(os.networkInterfaces())
          .flatMap((list) => list ?? [])
          .filter((i) => i.family === "IPv4" && !i.internal)
          .map((i) => `http://${i.address}:${port}`)
      : [],
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
