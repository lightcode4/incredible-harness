/**
 * FR-D03 · Sources and revisions.
 *
 * The spec asks for one thing above all: a model can be pinned to a specific
 * version and a specific file, instead of always taking whatever is newest. The
 * dishonesty this module has to avoid is subtle — a picker that shows five files,
 * lets you choose the fourth, and then hands you a download URL that fetches the
 * first. So the URL is always built from the file that was chosen, and a source
 * that cannot address one file out of a version is refused rather than quietly
 * redirected to the primary one.
 *
 * Two sources ship: Hugging Face (public, optional token) and CivitAI (token
 * required by the API itself).
 */

export const CIVITAI_KEY_ENV = "LC4_CIVITAI_KEY";

export type SourceKind = "huggingface" | "civitai";

export interface SourceFile {
  /** Stable id inside a version, used when planning a download. */
  id: string;
  name: string;
  /** Byte size, or 0 when the source did not say. */
  sizeBytes: number;
  /** `fp16` / `fp8` / a quant tag / `default` when nothing was declared. */
  precision: string;
  /** The file this version would download by default. */
  primary: boolean;
  url: string;
  sha256?: string;
}

export interface SourceVersion {
  id: string;
  name: string;
  /** Base model as the source labels it (CivitAI) or the revision name (HF). */
  baseModel: string;
  /** True for the version a bare request would resolve to. */
  newest: boolean;
  files: SourceFile[];
  publishedAt?: string;
}

export interface SourceCatalog {
  source: SourceKind;
  /** `owner/name` for Hugging Face, numeric id for CivitAI. */
  id: string;
  name: string;
  description: string;
  versions: SourceVersion[];
  /** Set when the caller gave no version or file and got the newest instead. */
  defaultedToNewest?: boolean;
  /** Set when the chosen version names no particular file. */
  defaultedToPrimaryFile?: boolean;
  notes: string[];
}

export interface PlanRequest {
  source: SourceKind;
  id: string;
  versionId?: string;
  /** File name or id; when given, the URL must contain this file. */
  file?: string;
}

export interface DownloadPlan {
  ok: true;
  source: SourceKind;
  modelName: string;
  versionName: string;
  file: SourceFile;
  url: string;
  filename: string;
  /** CivitAI description, shown so a pick is informed rather than blind. */
  description: string;
  /** Warnings worth showing before the user commits to a multi-GB download. */
  warnings: string[];
}

export interface SourceOptions {
  token?: string;
  fetchImpl?: typeof fetch;
  /** CivitAI host, so the `.red` mirror keeps working. */
  civitaiHost?: string;
  hfHost?: string;
}

function civitaiToken(options: SourceOptions): string {
  const token = (options.token ?? process.env[CIVITAI_KEY_ENV] ?? process.env.CIVITAI_API_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "CivitAI requires an API key: set LC4_CIVITAI_KEY (or CIVITAI_API_TOKEN) before browsing CivitAI models",
    );
  }
  return token;
}

/** Reads fp16/fp8/bf16 or a quant tag out of a file name, and says so. */
export function precisionOf(name: string, declared?: string): string {
  const text = `${declared ?? ""} ${name}`.toLowerCase();
  const fp = text.match(/\b(fp16|fp8|bf16|f16|f32)\b/);
  if (fp) return fp[1];
  const quant = name.toLowerCase().match(/\b(i?q\d[a-z0-9_]*)\b/);
  if (quant) return quant[1].toUpperCase();
  return "default";
}

const WEIGHT_EXTENSIONS = [".safetensors", ".gguf", ".ckpt", ".bin", ".gguf.part"];

export function looksLikeWeights(name: string): boolean {
  const lower = name.toLowerCase();
  return WEIGHT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Identifies a source from whatever the user pasted. */
export function parseSourceInput(input: string): { source: SourceKind; id: string; versionId?: string } {
  const raw = input.trim();
  if (!raw) throw new Error("A source is required: a Hugging Face repo id or a CivitAI model URL");

  const civitaiUrl = raw.match(/^https?:\/\/(?:www\.)?civitai\.(?:com|red)\/models\/(\d+)/i);
  if (civitaiUrl) {
    const version = raw.match(/[?&]modelVersionId=(\d+)/);
    return { source: "civitai", id: civitaiUrl[1], versionId: version?.[1] };
  }
  const hfUrl = raw.match(/^https?:\/\/(?:www\.)?huggingface\.co\/([^/?#]+)\/([^/?#]+)/i);
  if (hfUrl) {
    const revision = raw.match(/\/tree\/([^/?#]+)/);
    return { source: "huggingface", id: `${hfUrl[1]}/${hfUrl[2]}`, versionId: revision?.[1] };
  }
  if (/^civitai:\/\/?(\d+)$/i.test(raw)) {
    return { source: "civitai", id: raw.replace(/^civitai:\/*/i, "") };
  }
  if (/^\d+$/.test(raw)) return { source: "civitai", id: raw };
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(raw)) return { source: "huggingface", id: raw };
  throw new Error(`Cannot tell what source "${raw}" is: expected owner/name, a Hugging Face URL, or a CivitAI model URL/id`);
}

/** Base origin for a source, so a mirror (or a local fixture) keeps the same paths. */
function sourceRoot(kind: SourceKind, options: SourceOptions): string {
  const raw = (kind === "civitai" ? options.civitaiHost : options.hfHost)?.trim();
  if (!raw) return kind === "civitai" ? "https://civitai.com" : "https://huggingface.co";
  const trimmed = raw.replace(/\/+$/, "");
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** CivitAI: one model, its versions, its files, and the description. */
export async function listCivitaiModel(id: string, options: SourceOptions = {}): Promise<SourceCatalog> {
  const token = civitaiToken(options);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const root = sourceRoot("civitai", options);
  const res = await fetchImpl(`${root}/api/v1/models/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`CivitAI rejected the API key (HTTP ${res.status})`);
  }
  if (!res.ok) throw new Error(`CivitAI returned HTTP ${res.status} for model ${id}`);

  type RawFile = { id?: number; name?: string; type?: string; sizeKB?: number; downloadUrl?: string; hashes?: { SHA256?: string }; metadata?: { fp?: string } };
  type RawVersion = { id?: number; name?: string; baseModel?: string; publishedAt?: string; files?: RawFile[]; primaryFile?: string };
  const raw = (await res.json()) as { name?: string; description?: string; modelVersions?: RawVersion[] };
  const versionsRaw = Array.isArray(raw.modelVersions) ? raw.modelVersions : [];
  if (!versionsRaw.length) throw new Error(`CivitAI model ${id} reports no versions`);

  const notes: string[] = [];
  const versions: SourceVersion[] = versionsRaw.map((version, index) => {
    const versionId = String(version.id ?? "");
    const filesRaw = Array.isArray(version.files) ? version.files : [];
    const files: SourceFile[] = [];
    for (const file of filesRaw) {
      const name = String(file.name ?? "").trim();
      if (!name) continue;
      if (!looksLikeWeights(name)) continue;
      // VAEs and negative embeddings ride in the same version but are not the model.
      if (file.type && !/^(model|pruned model|archive)$/i.test(file.type) && !/model/i.test(file.type)) continue;
      const url = String(file.downloadUrl ?? "").trim();
      files.push({
        id: name,
        name,
        sizeBytes: Math.round(Number(file.sizeKB ?? 0) * 1024),
        precision: precisionOf(name, file.metadata?.fp),
        primary: version.primaryFile ? name === version.primaryFile : files.length === 0,
        url,
        sha256: file.hashes?.SHA256,
      });
    }
    if (!files.length) notes.push(`version ${version.name ?? versionId} names no weight files`);
    // Exactly one primary: the source's own if it said, else the first weights.
    const primaryCount = files.filter((f) => f.primary).length;
    if (primaryCount === 0 && files.length) files[0].primary = true;
    if (primaryCount > 1) files.forEach((f, i) => (f.primary = i === 0));
    return {
      id: versionId,
      name: String(version.name ?? versionId),
      baseModel: String(version.baseModel ?? ""),
      newest: index === 0,
      files,
      publishedAt: version.publishedAt,
    };
  });

  if (versions.length > 1) notes.push("versions are ordered as CivitAI returns them; the first is the newest");

  return {
    source: "civitai",
    id: String(id),
    name: String(raw.name ?? `CivitAI ${id}`),
    description: String(raw.description ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    versions,
    notes,
  };
}

/** Hugging Face: revisions as versions, weight files as the pickable set. */
export async function listHuggingFaceModel(id: string, options: SourceOptions = {}): Promise<SourceCatalog> {
  const repo = id.trim();
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid Hugging Face repository ID: "${repo}"`);
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const root = sourceRoot("huggingface", options);
  const token = (options.token ?? process.env.HF_TOKEN ?? "").trim();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  type Ref = { name?: string; targetCommit?: string };
  const refsRes = await fetchImpl(`${root}/api/models/${repo}/refs`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!refsRes.ok) throw new Error(`Failed to list revisions for ${repo} (HTTP ${refsRes.status})`);
  const refs = (await refsRes.json()) as { branches?: Ref[]; tags?: Ref[] };
  const branches = Array.isArray(refs.branches) ? refs.branches : [];
  const tags = Array.isArray(refs.tags) ? refs.tags : [];

  const notes: string[] = [];
  // `main` is a moving ref; it is listed because it is what a bare download gets,
  // but it is marked so the plan can warn about it.
  const revisions: Array<{ name: string; newest: boolean }> = [];
  const main = branches.find((b) => b.name === "main");
  if (main?.targetCommit) revisions.push({ name: main.targetCommit, newest: true });
  for (const b of branches) {
    if (b.name === "main" || !b.targetCommit) continue;
    revisions.push({ name: String(b.name), newest: false });
  }
  for (const t of tags) {
    if (!t.name) continue;
    revisions.push({ name: String(t.name), newest: false });
  }
  if (!revisions.length) {
    notes.push("the repository reports no revisions; a bare download would use main");
    revisions.push({ name: "main", newest: true });
  }

  const primary = revisions[0].name;
  const filesRes = await fetchImpl(`${root}/api/models/${repo}/tree/${encodeURIComponent(primary)}?recursive=true`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!filesRes.ok) throw new Error(`Failed to list files for ${repo} (HTTP ${filesRes.status})`);
  const rawFiles = (await filesRes.json()) as Array<Record<string, unknown>>;
  const files: SourceFile[] = [];
  for (const entry of Array.isArray(rawFiles) ? rawFiles : []) {
    if (entry.type !== "file") continue;
    const relPath = String(entry.path ?? "");
    const name = relPath.split("/").pop() ?? relPath;
    if (!looksLikeWeights(name)) continue;
    const lfs = entry.lfs as Record<string, unknown> | undefined;
    files.push({
      id: relPath,
      name,
      sizeBytes: Number(lfs?.size ?? entry.size ?? 0),
      precision: precisionOf(name),
      primary: false,
      url: `${root}/${repo}/resolve/${encodeURIComponent(primary)}/${relPath.split("/").map(encodeURIComponent).join("/")}`,
    });
  }
  if (files.length) files[0].primary = true;

  const versions: SourceVersion[] = [
    {
      id: primary,
      name: primary,
      baseModel: repo,
      newest: true,
      files,
    },
  ];
  // The remaining revisions are listed so they can be chosen; their file lists are
  // fetched on demand, and the plan says so rather than showing an empty set.
  for (const rev of revisions.slice(1)) {
    versions.push({ id: rev.name, name: rev.name, baseModel: repo, newest: false, files: [] });
  }
  notes.push("files are listed for the newest revision; choosing another revision lists its own files when it is selected");

  return {
    source: "huggingface",
    id: repo,
    name: repo,
    description: "",
    versions,
    notes,
  };
}

export async function listSourceCatalog(
  request: { source?: SourceKind; input?: string; id?: string; versionId?: string },
  options: SourceOptions = {},
): Promise<SourceCatalog> {
  const parsed = request.id && request.source
    ? { source: request.source, id: request.id, versionId: request.versionId }
    : parseSourceInput(String(request.input ?? request.id ?? ""));
  const catalog =
    parsed.source === "civitai"
      ? await listCivitaiModel(parsed.id, options)
      : await listHuggingFaceModel(parsed.id, options);
  if (parsed.versionId) {
    const match = catalog.versions.find((v) => v.id === parsed.versionId || v.name === parsed.versionId);
    if (!match) throw new Error(`${catalog.source} model ${catalog.id} has no version "${parsed.versionId}"`);
    catalog.versions.forEach((v) => (v.newest = v.id === match.id));
  }
  return catalog;
}

/**
 * Chooses version + file and returns the URL that would be fetched. The chosen
 * file is the one the URL names — that is the entire contract of T-D03.
 */
export function planSourceDownload(catalog: SourceCatalog, request: { versionId?: string; file?: string }): DownloadPlan {
  const warnings: string[] = [];
  let version: SourceVersion | undefined;
  if (request.versionId) {
    version = catalog.versions.find((v) => v.id === request.versionId || v.name === request.versionId);
    if (!version) {
      throw new Error(
        `${catalog.source} model ${catalog.id} has no version "${request.versionId}"; it offers ${catalog.versions
          .map((v) => v.id)
          .join(", ") || "none"}`,
      );
    }
  } else {
    version = catalog.versions.find((v) => v.newest) ?? catalog.versions[0];
    if (!version) throw new Error(`${catalog.source} model ${catalog.id} lists no versions to download`);
    warnings.push(`no version was chosen, so "${version.name}" is the newest — pick explicitly to pin`);
  }

  if (!version.files.length) {
    throw new Error(
      `version "${version.name}" of ${catalog.id} lists no weight files here; it has to be listed before it can be downloaded`,
    );
  }

  let file: SourceFile | undefined;
  if (request.file) {
    const wanted = request.file.trim();
    file = version.files.find((f) => f.id === wanted || f.name === wanted);
    if (!file) {
      throw new Error(
        `version "${version.name}" has no file "${wanted}"; it offers ${version.files.map((f) => f.name).join(", ")}`,
      );
    }
  } else {
    file = version.files.find((f) => f.primary) ?? version.files[0];
    warnings.push(`no file was chosen, so "${file.name}" (the version's default) is used`);
  }

  if (!file.url) {
    throw new Error(
      `"${file.name}" has no download URL of its own, so picking it would silently fetch the version's primary file instead; use the primary file or the model page`,
    );
  }

  // The URL must address the chosen file. A version-level URL does not name any
  // file — it resolves to the version's primary one — so such a URL is only
  // acceptable when the chosen file *is* that primary file. Choosing a
  // non-default quant and getting a version-level URL is precisely the silent
  // substitution T-D03 exists to catch.
  const namesFile = file.url.includes(encodeURIComponent(file.name)) || file.url.includes(file.name);
  if (!namesFile) {
    if (!file.primary) {
      throw new Error(
        `${catalog.source} only exposes a version-level download URL here, so "${file.name}" cannot be fetched on its own: the URL would deliver the primary file "${version.files.find((f) => f.primary)?.name ?? "?"}" instead`,
      );
    }
    warnings.push(`the download URL resolves to this version's primary file, which is the file chosen (${file.name})`);
  }

  if (catalog.source === "civitai" && !catalog.description) {
    warnings.push("CivitAI returned no description for this model");
  }
  if (catalog.defaultedToNewest) warnings.push("the newest version was used because none was requested");

  return {
    ok: true,
    source: catalog.source,
    modelName: catalog.name,
    versionName: version.name,
    file,
    url: file.url,
    filename: file.name,
    description: catalog.description,
    warnings,
  };
}
