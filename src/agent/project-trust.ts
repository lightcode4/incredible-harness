import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface TrustedProjectEntry {
  dir: string;
  trustedAt: number;
  configHash: string;
}

export interface ProjectTrustReport {
  dir: string;
  trusted: boolean;
  reason: "trusted_store" | "env_override" | "untrusted" | "config_changed";
  riskyFiles: string[];
  configHash: string;
}

const DEFAULT_TRUST_FILE = path.join(os.homedir(), ".lightcode4-trusted-projects.json");
const RISKY_WORKSPACE_FILES = [
  ".harness/config.json",
  ".harness/hooks",
  ".mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
];

export function detectUntrustedRiskyFiles(workspaceDir: string): string[] {
  const root = path.resolve(workspaceDir);
  const found: string[] = [];
  for (const rel of RISKY_WORKSPACE_FILES) {
    if (existsSync(path.join(root, rel))) {
      found.push(rel);
    }
  }
  return found;
}

export async function fingerprintWorkspaceConfig(workspaceDir: string): Promise<string> {
  const root = path.resolve(workspaceDir);
  const h = createHash("sha256");
  for (const rel of [".harness/config.json", ".mcp.json", ".claude/settings.json"]) {
    try {
      const data = await readFile(path.join(root, rel), "utf8");
      h.update(rel).update("\0").update(data).update("\0");
    } catch {
      // absent
    }
  }
  return h.digest("hex").slice(0, 16);
}

/**
 * Trusted Projects Gate (`--trust`):
 * Prevents untrusted cloned repositories from auto-loading `.harness/config.json`,
 * hooks, or `.mcp.json` servers until explicitly approved by the user.
 * Automatically re-prompts if `.harness/config.json` or `.mcp.json` changes hash.
 */
export class ProjectTrustStore {
  private readonly storeFile: string;

  constructor(storeFile: string = DEFAULT_TRUST_FILE) {
    this.storeFile = storeFile;
  }

  async list(): Promise<TrustedProjectEntry[]> {
    try {
      const raw = await readFile(this.storeFile, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as TrustedProjectEntry[]) : [];
    } catch {
      return [];
    }
  }

  async evaluate(workspaceDir: string): Promise<ProjectTrustReport> {
    const dir = path.resolve(workspaceDir);
    const riskyFiles = detectUntrustedRiskyFiles(dir);
    const configHash = await fingerprintWorkspaceConfig(dir);

    if (process.env.LIGHTCODE_TRUST_ALL === "1" || process.argv.includes("--trust")) {
      return { dir, trusted: true, reason: "env_override", riskyFiles, configHash };
    }

    const entries = await this.list();
    const hit = entries.find((e) => path.resolve(e.dir) === dir);
    if (!hit) {
      return { dir, trusted: false, reason: "untrusted", riskyFiles, configHash };
    }
    if (hit.configHash !== configHash && riskyFiles.length > 0) {
      return { dir, trusted: false, reason: "config_changed", riskyFiles, configHash };
    }
    return { dir, trusted: true, reason: "trusted_store", riskyFiles, configHash };
  }

  async trust(workspaceDir: string): Promise<TrustedProjectEntry> {
    const dir = path.resolve(workspaceDir);
    const configHash = await fingerprintWorkspaceConfig(dir);
    const list = await this.list();
    const entry: TrustedProjectEntry = { dir, trustedAt: Date.now(), configHash };
    const next = [entry, ...list.filter((e) => path.resolve(e.dir) !== dir)];
    await mkdir(path.dirname(this.storeFile), { recursive: true });
    await writeFile(this.storeFile, JSON.stringify(next, null, 2), "utf8");
    return entry;
  }

  async revoke(workspaceDir: string): Promise<boolean> {
    const dir = path.resolve(workspaceDir);
    const list = await this.list();
    const next = list.filter((e) => path.resolve(e.dir) !== dir);
    if (next.length === list.length) return false;
    await writeFile(this.storeFile, JSON.stringify(next, null, 2), "utf8");
    return true;
  }
}
