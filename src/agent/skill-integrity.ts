import { createHash } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Skill supply-chain integrity.
 *
 * Skills are executable content: `SKILL.md` steers the model, `scripts/*` runs on
 * this machine, and `references/*` is fed straight into the prompt. Installing one
 * from a marketplace or another workspace therefore needs the same treatment as a
 * dependency install — a content digest recorded in a lockfile, and a verifiable
 * statement about whether what is on disk today is what was installed.
 *
 * The lock lives in `<workspace>/.harness/skills/skill.lock.json` so it travels
 * with the workspace (and can be code-reviewed) rather than living in a global DB.
 *
 * Policy (`config.skillIntegrity`):
 *   - "off"     — no hashing, no annotations (fastest; for very large skill trees)
 *   - "warn"    — annotate the index, never block (default)
 *   - "enforce" — a skill whose content no longer matches its lock entry is
 *                 withheld from the index entirely, so it cannot be expanded or run
 *
 * Unrecorded skills (hand-written by the user, or global ones from before this
 * feature) are *not* modified by "enforce" — refusing to load a user's own skill
 * because no lock entry exists would be hostile. Only a broken promise blocks.
 */

export type SkillIntegrityPolicy = "off" | "warn" | "enforce";

export type SkillIntegrityStatus = "verified" | "modified" | "missing" | "unrecorded";

export interface SkillLockEntry {
  /** Skill directory relative to the workspace root (or absolute for global skills). */
  dir: string;
  /** sha256 over the sorted file manifest. */
  digest: string;
  /** Per-file digests, so a change can be attributed to a file. */
  files: Record<string, string>;
  installedAt: number;
  /** Where it came from, e.g. "marketplace:skill:code-reviewer" or "local". */
  source: string;
}

export interface SkillLockFile {
  lockfileVersion: 1;
  skills: Record<string, SkillLockEntry>;
}

export interface SkillIntegrityVerdict {
  id: string;
  dir: string;
  status: SkillIntegrityStatus;
  expectedDigest?: string;
  actualDigest?: string;
  changedFiles: string[];
  /** Present when a lock entry exists but the directory is gone. */
  recordedDir?: string;
}

const LOCK_VERSION = 1 as const;
const MAX_WALK_DEPTH = 5;
const MAX_HASHED_FILES = 400;
const MAX_HASHED_BYTES = 4 * 1024 * 1024;

export function skillLockPath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), ".harness", "skills", "skill.lock.json");
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isIgnored(rel: string): boolean {
  const base = path.basename(rel);
  if (base.startsWith(".")) return true;
  return base === "skill.lock.json";
}

async function walkFiles(root: string, current = "", depth = 0): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return [];
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(path.join(root, current), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = current ? `${current}/${e.name}` : e.name;
    if (isIgnored(rel)) continue;
    if (e.isDirectory()) {
      out.push(...(await walkFiles(root, rel, depth + 1)));
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Deterministic digest of everything that can influence agent behaviour inside a
 * skill directory: `SKILL.md`, `references/*`, `scripts/*`, assets.
 *
 * The manifest is hashed as `relPath\0fileHash` lines in sorted order, so renaming
 * a file changes the digest even when the bytes are identical.
 */
export async function computeSkillDigest(
  skillDir: string,
): Promise<{ digest: string; files: Record<string, string>; fileCount: number; skipped: boolean }> {
  const root = path.resolve(skillDir);
  const rels = await walkFiles(root);
  const files: Record<string, string> = {};
  let hashedBytes = 0;
  let skipped = false;

  for (const rel of rels) {
    if (Object.keys(files).length >= MAX_HASHED_FILES || hashedBytes >= MAX_HASHED_BYTES) {
      // A pathologically large skill: hash the manifest we have, but say so, so the
      // caller can downgrade a "verified" claim to something honest.
      skipped = true;
      break;
    }
    const abs = path.join(root, rel);
    try {
      const st = await stat(abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_HASHED_BYTES) {
        // Oversized single file: hash its size + mtime so edits still show up.
        files[rel] = `big:${st.size}:${Math.floor(st.mtimeMs)}`;
        skipped = true;
        continue;
      }
      const buf = await readFile(abs);
      hashedBytes += buf.byteLength;
      files[rel] = sha256(buf);
    } catch {
      skipped = true;
    }
  }

  const manifest = Object.keys(files)
    .sort()
    .map((rel) => `${rel}\u0000${files[rel]}`)
    .join("\n");
  return { digest: sha256(manifest), files, fileCount: Object.keys(files).length, skipped };
}

export async function loadSkillLock(workspaceDir: string): Promise<SkillLockFile> {
  try {
    const raw = await readFile(skillLockPath(workspaceDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<SkillLockFile>;
    if (!parsed || typeof parsed !== "object" || !parsed.skills) {
      return { lockfileVersion: LOCK_VERSION, skills: {} };
    }
    const skills: Record<string, SkillLockEntry> = {};
    for (const [id, entry] of Object.entries(parsed.skills)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Partial<SkillLockEntry>;
      if (typeof e.digest !== "string" || typeof e.dir !== "string") continue;
      skills[id] = {
        dir: e.dir,
        digest: e.digest,
        files: e.files ?? {},
        installedAt: Number(e.installedAt ?? 0),
        source: String(e.source ?? "unknown"),
      };
    }
    return { lockfileVersion: LOCK_VERSION, skills };
  } catch {
    return { lockfileVersion: LOCK_VERSION, skills: {} };
  }
}

async function saveSkillLock(workspaceDir: string, lock: SkillLockFile): Promise<void> {
  const file = skillLockPath(workspaceDir);
  await writeFile(file, JSON.stringify(lock, null, 2) + "\n", "utf8");
}

function relativize(workspaceDir: string, skillDir: string): string {
  const ws = path.resolve(workspaceDir);
  const abs = path.resolve(skillDir);
  const rel = path.relative(ws, abs);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel.replaceAll("\\", "/");
  return abs.replaceAll("\\", "/");
}

/** Record (or refresh) the trusted digest for one skill directory. */
export async function recordSkillIntegrity(
  workspaceDir: string,
  skillId: string,
  opts: { skillDir: string; source?: string },
): Promise<SkillLockEntry> {
  const { digest, files } = await computeSkillDigest(opts.skillDir);
  const lock = await loadSkillLock(workspaceDir);
  const entry: SkillLockEntry = {
    dir: relativize(workspaceDir, opts.skillDir),
    digest,
    files,
    installedAt: Date.now(),
    source: opts.source ?? "local",
  };
  lock.skills[skillId] = entry;
  await saveSkillLock(workspaceDir, lock);
  return entry;
}

/** Drop lock entries whose recorded directory no longer exists. */
export async function pruneSkillLock(workspaceDir: string): Promise<string[]> {
  const lock = await loadSkillLock(workspaceDir);
  const removed: string[] = [];
  for (const [id, entry] of Object.entries(lock.skills)) {
    const abs = path.isAbsolute(entry.dir) ? entry.dir : path.join(path.resolve(workspaceDir), entry.dir);
    try {
      const st = await stat(abs);
      if (!st.isDirectory()) throw new Error("not a directory");
    } catch {
      delete lock.skills[id];
      removed.push(id);
    }
  }
  if (removed.length) await saveSkillLock(workspaceDir, lock);
  return removed;
}

/**
 * Verify one skill directory against the lock.
 *
 * Only skills with a lock entry are hashed: an unrecorded skill is reported as such
 * without paying for a full directory walk on every index build.
 */
export async function verifySkillIntegrity(
  workspaceDir: string,
  skillId: string,
  opts: { skillDir: string; lock?: SkillLockFile },
): Promise<SkillIntegrityVerdict> {
  const lock = opts.lock ?? (await loadSkillLock(workspaceDir));
  const entry = lock.skills[skillId];
  if (!entry) {
    return { id: skillId, dir: opts.skillDir, status: "unrecorded", changedFiles: [] };
  }
  const { digest, files } = await computeSkillDigest(opts.skillDir);
  if (digest === entry.digest) {
    return {
      id: skillId,
      dir: opts.skillDir,
      status: "verified",
      expectedDigest: entry.digest,
      actualDigest: digest,
      changedFiles: [],
    };
  }
  const changed = new Set<string>();
  for (const rel of Object.keys(files)) {
    if (entry.files[rel] !== files[rel]) changed.add(rel);
  }
  for (const rel of Object.keys(entry.files)) {
    if (!(rel in files)) changed.add(rel);
  }
  return {
    id: skillId,
    dir: opts.skillDir,
    status: "modified",
    expectedDigest: entry.digest,
    actualDigest: digest,
    changedFiles: [...changed].sort(),
  };
}

export interface SkillIntegrityReport {
  policy: SkillIntegrityPolicy;
  ok: boolean;
  lockPath: string;
  counts: Record<SkillIntegrityStatus, number>;
  /**
   * How many live skills have no lock entry at all. A machine can carry thousands
   * of hand-installed global skills, so this is a count rather than a list: the
   * report would otherwise be a multi-megabyte payload of "unrecorded".
   */
  unrecordedTotal: number;
  skills: SkillIntegrityVerdict[];
  /** Lock entries whose directory is gone. */
  missing: Array<{ id: string; dir: string }>;
}

/**
 * Verify every skill recorded in the lock, plus every supplied live skill dir.
 * `live` entries that are absent from the lock come back as "unrecorded" for free.
 */
export async function verifySkillIntegrityReport(
  workspaceDir: string,
  live: Array<{ id: string; dir: string; scope?: "workspace" | "global" | "builtin" }> = [],
  policy: SkillIntegrityPolicy = "warn",
  options: {
    /**
     * When false (the default for HTTP callers), unrecorded skills are counted but
     * not listed — only skills that carry a promise have a verdict worth showing.
     */
    includeUnrecorded?: boolean;
  } = {},
): Promise<SkillIntegrityReport> {
  const lock = await loadSkillLock(workspaceDir);
  const verdicts: SkillIntegrityVerdict[] = [];
  const seen = new Set<string>();
  let unrecordedTotal = 0;

  for (const item of live) {
    seen.add(item.id);
    const locked = Boolean(lock.skills[item.id]);
    if (!locked) unrecordedTotal++;
    if (!locked && !options.includeUnrecorded) continue;
    verdicts.push(await verifySkillIntegrity(workspaceDir, item.id, { skillDir: item.dir, lock }));
  }

  const missing: Array<{ id: string; dir: string }> = [];
  if (policy !== "off") {
    for (const [id, entry] of Object.entries(lock.skills)) {
      if (seen.has(id)) continue;
      const abs = path.isAbsolute(entry.dir) ? entry.dir : path.join(path.resolve(workspaceDir), entry.dir);
      try {
        const st = await stat(abs);
        if (!st.isDirectory()) throw new Error("missing");
      } catch {
        missing.push({ id, dir: entry.dir });
        verdicts.push({
          id,
          dir: abs,
          status: "missing",
          expectedDigest: entry.digest,
          changedFiles: [],
          recordedDir: entry.dir,
        });
        continue;
      }
      verdicts.push(await verifySkillIntegrity(workspaceDir, id, { skillDir: abs, lock }));
    }
  }

  const counts: Record<SkillIntegrityStatus, number> = {
    verified: 0,
    modified: 0,
    missing: 0,
    unrecorded: 0,
  };
  for (const v of verdicts) counts[v.status]++;

  return {
    policy,
    ok: counts.modified === 0 && counts.missing === 0,
    lockPath: relativize(workspaceDir, skillLockPath(workspaceDir)),
    counts,
    unrecordedTotal,
    skills: verdicts.sort((a, b) => a.id.localeCompare(b.id)),
    missing,
  };
}

/** Resolve the configured policy, defaulting to the non-blocking one. */
export function resolveSkillIntegrityPolicy(value: unknown): SkillIntegrityPolicy {
  return value === "off" || value === "enforce" ? value : "warn";
}
