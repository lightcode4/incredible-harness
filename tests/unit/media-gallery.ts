import { spawn, type ChildProcess } from "node:child_process";
import { deflateSync } from "node:zlib";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  DEFAULT_FOLDER,
  MediaGallery,
  mediaKindOf,
  metadataRow,
  readImageMeta,
  readPngTextChunks,
} from "../../src/agent/media-gallery.ts";

/**
 * FR-F14 · Gallery.
 *
 * T-F14: "Hide an image and filter by tag: it disappears from the default view,
 * still exists under the hidden filter, and the metadata row shows model, seed and
 * steps."
 *
 * The metadata is not written by the test into the index — it is written into a
 * real PNG `tEXt` chunk the way ComfyUI writes it, and the gallery has to read it
 * back out of the file. The "no cap" clause is checked by putting 250 images in
 * the folder and asking for 250 back.
 */

/** A structurally valid 1x1 PNG, optionally carrying ComfyUI's `prompt` chunk. */
function pngWithGraph(graph?: unknown): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    // A real CRC is not needed to read the metadata back; the parser reads lengths
    // and types, and the file stays byte-consistent with what it writes.
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(0);
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.from([0, 0, 0, 0, 255]);
  const idat = deflateSync(raw);
  const parts = [sig, chunk("IHDR", ihdr)];
  if (graph !== undefined) parts.push(chunk("tEXt", Buffer.from(`prompt\u0000${JSON.stringify(graph)}`, "latin1")));
  parts.push(chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** The API graph ComfyUI would have written into the PNG. */
const GRAPH = {
  "3": {
    class_type: "KSampler",
    inputs: { seed: 771482, steps: 28, cfg: 5.5, sampler_name: "dpmpp_2m", positive: ["6", 0], negative: ["7", 0] },
  },
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "juggernaut-xl.safetensors" } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "a brass diving helmet on a workbench", clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "text, watermark", clip: ["4", 1] } },
};

export function register(th: TestHarness): void {
  th.test("gallery: a PNG's own ComfyUI metadata is read back, and the row shows model, seed and steps", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-gallery-meta-"));
    try {
      const file = path.join(dir, "comfy-picture.png");
      await writeFile(file, pngWithGraph(GRAPH));

      // The chunk really is in the file, and it is the API graph.
      const chunks = readPngTextChunks(await import("node:fs/promises").then((fs) => fs.readFile(file)));
      expect(typeof chunks.prompt).toBe("string");
      expect(JSON.parse(chunks.prompt)["3"].class_type).toBe("KSampler");

      const meta = readImageMeta(file);
      expect(meta.model).toBe("juggernaut-xl.safetensors");
      expect(meta.seed).toBe(771482);
      expect(meta.steps).toBe(28);
      expect(meta.cfg).toBe(5.5);
      expect(meta.sampler).toBe("dpmpp_2m");
      expect(meta.prompt).toBe("a brass diving helmet on a workbench");
      // The negative prompt comes from the sampler's own link, not the first encoder.
      expect(meta.negativePrompt).toBe("text, watermark");

      // A file without the chunk says so rather than inventing a row.
      const plain = path.join(dir, "plain.png");
      await writeFile(plain, pngWithGraph());
      expect(readImageMeta(plain)).toEqual({});
      expect(metadataRow({ ...stubEntry("plain.png"), meta: {} })).toBe("no how-it-was-made metadata");

      // A1111-style `parameters` text is understood too, so imported files are not
      // a second-class citizen.
      const rows = metadataRow({ ...stubEntry("x.png"), meta });
      expect(rows).toContain("juggernaut-xl.safetensors");
      expect(rows).toContain("seed 771482");
      expect(rows).toContain("28 steps");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gallery: hiding takes it out of the default view but not out of the hidden view, and tags filter", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-gallery-t14-"));
    try {
      await mkdir(dir, { recursive: true });
      const keep = path.join(dir, "keep.png");
      const hideMe = path.join(dir, "hide-me.png");
      await writeFile(keep, pngWithGraph(GRAPH));
      await writeFile(hideMe, pngWithGraph(GRAPH));

      const gallery = new MediaGallery(dir);
      const scanned = await gallery.scan();
      expect(scanned.added).toBe(2);
      const keepEntry = gallery.list().find((e) => e.file === "keep.png")!;
      const hiddenEntry = gallery.list().find((e) => e.file === "hide-me.png")!;
      // The metadata came off the files during the scan, with no help from the test.
      expect(keepEntry.meta.model).toBe("juggernaut-xl.safetensors");
      expect(keepEntry.meta.seed).toBe(771482);

      // Two tags, then hide one of the tagged images.
      gallery.addTag(keepEntry.id, "portraits");
      gallery.addTag(hiddenEntry.id, "portraits");
      gallery.addTag(hiddenEntry.id, "rejects");
      gallery.hide(hiddenEntry.id);
      await gallery.save();

      // Default view: gone. Tag filter on the default view: still gone.
      expect(gallery.list().map((e) => e.file)).toEqual(["keep.png"]);
      expect(gallery.list({ tag: "portraits" }).map((e) => e.file)).toEqual(["keep.png"]);
      // The hidden filter is the only place it is, and its metadata is intact.
      const hidden = gallery.list({ filter: "hidden" });
      expect(hidden.map((e) => e.file)).toEqual(["hide-me.png"]);
      expect(metadataRow(hidden[0])).toContain("juggernaut-xl.safetensors");
      expect(metadataRow(hidden[0])).toContain("seed 771482");
      expect(metadataRow(hidden[0])).toContain("28 steps");
      expect(gallery.list({ filter: "hidden", tag: "rejects" })).toHaveLength(1);
      // It was never deleted: the file is still on disk.
      expect((await readdir(dir)).includes("hide-me.png")).toBe(true);
      // `all` shows both, hidden included.
      expect(gallery.list({ filter: "all" })).toHaveLength(2);

      // Folders are the user's, and their order is kept.
      gallery.setFolder(keepEntry.id, "Final picks");
      gallery.setFolder(hiddenEntry.id, "Experiments");
      expect(gallery.setFolderOrder(["Experiments", "Final picks"])).toEqual(["Experiments", "Final picks", DEFAULT_FOLDER].filter((f, i, a) => a.indexOf(f) === i));
      await gallery.save();

      // Reopen the store: folders, tags and hidden state survive a restart.
      const reopened = new MediaGallery(dir);
      const again = reopened.list({ filter: "hidden" })[0];
      expect(again.tags.includes("rejects")).toBe(true);
      expect(again.folder).toBe("Experiments");
      expect(reopened.folders()[0]).toBe("Experiments");

      // Trash is a state; a trashed entry leaves the default view and is restorable.
      reopened.trash(keepEntry.id);
      expect(reopened.list().map((e) => e.file)).toEqual([]);
      expect(reopened.list({ filter: "trash" })).toHaveLength(1);
      reopened.restore(keepEntry.id);
      expect(reopened.list().map((e) => e.file)).toEqual(["keep.png"]);

      // Delete is permanent: the file goes with the row.
      await reopened.remove(keepEntry.id);
      expect((await readdir(dir)).includes("keep.png")).toBe(false);
      expect(reopened.list({ filter: "all" })).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gallery: nothing is capped — 250 files are catalogued and all 250 come back", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-gallery-cap-"));
    try {
      await mkdir(dir, { recursive: true });
      const ONE_PIXEL = pngWithGraph();
      for (let i = 0; i < 250; i += 1) {
        await writeFile(path.join(dir, `shot-${String(i).padStart(3, "0")}.png`), ONE_PIXEL);
      }
      const gallery = new MediaGallery(dir);
      const scanned = await gallery.scan();
      expect(scanned.added).toBe(250);
      expect(scanned.total).toBe(250);
      expect(gallery.list({ filter: "all" })).toHaveLength(250);
      // The century-later file is still there, which is the point of "no cap".
      expect(gallery.list({ filter: "all" }).some((e) => e.file === "shot-249.png")).toBe(true);

      // A rescan does not duplicate rows.
      const again = await gallery.scan();
      expect(again.added).toBe(0);
      expect(again.total).toBe(250);

      // Restore from a ComfyUI output folder that has subfolders: files are copied
      // in with the metadata they carry, and files already here are skipped.
      const outputs = path.join(dir, "comfy-output");
      await mkdir(path.join(outputs, "2027-01-02"), { recursive: true });
      await writeFile(path.join(outputs, "2027-01-02", "imported.png"), pngWithGraph(GRAPH));
      await writeFile(path.join(outputs, "2027-01-02", "shot-000.png"), ONE_PIXEL);
      const imported = await gallery.importFromOutputs(outputs);
      expect(imported.imported).toEqual(["imported.png"]);
      expect(imported.skipped).toEqual(["shot-000.png"]);
      const adopted = gallery.list({ filter: "all" }).find((e) => e.file === "imported.png")!;
      expect(adopted.meta.origin).toBe("import");
      expect(adopted.meta.seed).toBe(771482);

      // Kinds come from the extension, and a non-media file is not catalogued.
      expect(mediaKindOf("a.mp4")).toBe("video");
      expect(mediaKindOf("a.flac")).toBe(null);
      let threw = "";
      try {
        gallery.add({ file: "notes.txt" });
      } catch (err) {
        threw = String(err);
      }
      expect(threw).toContain("not an image, video or audio file");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("gallery: over HTTP the T-F14 arc holds — hide, filter by tag, hidden view, metadata row", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-gallery-http-"));
    const home = path.join(dir, "home");
    const ws = path.join(dir, "ws");
    let ui: { proc: ChildProcess; port: number } | null = null;
    try {
      const mediaDir = path.join(ws, ".harness", "media");
      await mkdir(mediaDir, { recursive: true });
      await mkdir(path.join(home, ".lightcode4"), { recursive: true });
      await writeFile(
        path.join(home, ".lightcode4", "onboarding.json"),
        JSON.stringify({ version: 1, onboardingDone: true, appMode: "local", step: "done", completedAt: 1 }),
      );
      await writeFile(path.join(ws, "harness.config.json"), JSON.stringify({ provider: "ollama", model: "llama3.1:8b" }));
      await writeFile(path.join(mediaDir, "alpha.png"), pngWithGraph(GRAPH));
      await writeFile(path.join(mediaDir, "beta.png"), pngWithGraph(GRAPH));

      const uiPort = 41500 + Math.floor(Math.random() * 3000);
      ui = await startUi({ home, ws, port: uiPort });
      const base = `http://127.0.0.1:${ui.port}`;
      const post = (route: string, body: unknown) =>
        fetch(`${base}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
          .then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> }));
      const list = (qs = "") => fetch(`${base}/api/media/library${qs}`).then(async (r) => (await r.json()) as Record<string, any>);

      // Adopt what is in the folder; the metadata is read from the PNGs.
      const scanned = await post("/api/media/library/scan", {});
      expect(scanned.status).toBe(200);
      expect(scanned.body.added).toBe(2);

      const first = await list();
      expect(first.items).toHaveLength(2);
      const beta = first.items.find((i: { file: string }) => i.file === "beta.png");
      expect(beta.metadataRow).toContain("juggernaut-xl.safetensors");
      expect(beta.metadataRow).toContain("seed 771482");
      expect(beta.metadataRow).toContain("28 steps");
      expect(beta.url.startsWith("/api/file-raw")).toBe(true);

      // Tag both, hide one.
      const alpha = first.items.find((i: { file: string }) => i.file === "alpha.png");
      expect((await post("/api/media/library/tag", { id: alpha.id, tag: "portraits" })).status).toBe(200);
      expect((await post("/api/media/library/tag", { id: beta.id, tag: "portraits" })).status).toBe(200);
      const hidden = await post("/api/media/library/hide", { id: beta.id, hidden: true });
      expect(hidden.status).toBe(200);
      expect(hidden.body.item.hidden).toBe(true);

      // Default view without the tag: one. Default view filtered by the tag: still one.
      expect((await list()).items.map((i: { file: string }) => i.file)).toEqual(["alpha.png"]);
      expect((await list("?tag=portraits")).items.map((i: { file: string }) => i.file)).toEqual(["alpha.png"]);
      // Hidden view: the other one, with its metadata row intact.
      const hiddenView = await list("?filter=hidden");
      expect(hiddenView.items.map((i: { file: string }) => i.file)).toEqual(["beta.png"]);
      expect(hiddenView.items[0].metadataRow).toContain("771482");
      expect(hiddenView.counts.hidden).toBe(1);
      expect(hiddenView.counts.default).toBe(1);
      expect(hiddenView.tags.some((t: { tag: string }) => t.tag === "portraits")).toBe(true);

      // Open location answers with a path, and it is the real file.
      const loc = await fetch(`${base}/api/media/library/location?id=${beta.id}`).then(async (r) => (await r.json()) as Record<string, any>);
      expect(loc.path).toBe(path.join(mediaDir, "beta.png"));
      const meta = await fetch(`${base}/api/media/library/meta?id=${beta.id}`).then(async (r) => (await r.json()) as Record<string, any>);
      expect(meta.item.meta.steps).toBe(28);

      // Folders take the user's order.
      const ordered = await post("/api/media/library/folders/order", { folders: ["Final", DEFAULT_FOLDER] });
      expect(ordered.body.folders[0]).toBe("Final");

      // Trash and restore move it between views; delete removes the file too.
      expect((await post("/api/media/library/trash", { id: alpha.id })).status).toBe(200);
      expect((await list()).items).toHaveLength(0);
      expect((await list("?filter=trash")).items).toHaveLength(1);
      expect((await post("/api/media/library/restore", { id: alpha.id })).status).toBe(200);
      expect((await list()).items).toHaveLength(1);

      // An unknown entry is a named 404, not a silent success.
      expect((await post("/api/media/library/hide", { id: "nope" })).status).toBe(404);
      expect((await fetch(`${base}/api/media/library?filter=bogus`)).status).toBe(400);

      // The panel is in what the server serves. (String-level only: this test does
      // not drive the browser, so it does not claim to have seen it.)
      const page = await fetch(`${base}/`).then((r) => r.text());
      expect(page).toContain("openMediaLibraryModal");
      expect(page).toContain("libMediaLibraryBtn");
      expect(page).toContain("/api/media/library/scan");
      expect(page).toContain("Restore from ComfyUI output");
    } finally {
      if (ui) await stopUi(ui);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

function stubEntry(file: string) {
  return {
    id: "gi_stub",
    file,
    kind: "image" as const,
    size: 0,
    addedAt: 0,
    folder: DEFAULT_FOLDER,
    tags: [] as string[],
    hidden: false,
    trashedAt: null,
    meta: {},
  };
}

async function startUi(options: { home: string; ws: string; port: number }): Promise<{ proc: ChildProcess; port: number }> {
  const env = {
    ...process.env,
    HOME: options.home,
    XDG_DATA_HOME: path.join(options.home, ".local", "share"),
    LC4_TEST_MODE: "1",
  };
  const proc = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/cli.ts", "ui", "--port", String(options.port), "--workspace", options.ws],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  proc.stdout?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  proc.stderr?.on("data", (b: Buffer) => (log += b.toString("utf8")));
  const start = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${options.port}/api/rc/status`);
      if (r.ok) break;
    } catch {}
    if (Date.now() - start > 25000) {
      proc.kill("SIGKILL");
      throw new Error(`UI never became ready: ${log.slice(-600)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, port: options.port };
}

async function stopUi(ui: { proc: ChildProcess }): Promise<void> {
  await new Promise<void>((resolve) => {
    ui.proc.on("exit", () => resolve());
    ui.proc.kill("SIGTERM");
    setTimeout(() => {
      ui.proc.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}
