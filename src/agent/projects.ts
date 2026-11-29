import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionStore } from "./session.ts";
import { resolveSafePath } from "./tools/builtins.ts";

export interface HarnessProject {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  referenceFiles: string[];
  sessionIds: string[];
  /** When true, synced to git-tracked `.harness/team-projects/<slug>.json` for team sharing. */
  shared?: boolean;
  /** Optional Team ID owning/collaborating on this project. */
  teamId?: string;
  /** Explicit member IDs collaborating on this project. */
  memberIds?: string[];
  createdAt: number;
  updatedAt: number;
}

/**
 * Claude-style Projects store: groups multiple chats under a named project
 * with shared instructions and shared reference files.
 */
export class ProjectStore {
  private readonly filePath: string;
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath = path.join(this.workspaceDir, ".harness", "projects.json");
  }

  private async readAll(): Promise<HarnessProject[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as HarnessProject[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private async writeAll(items: HarnessProject[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(items, null, 2) + "\n", "utf8");
  }

  private teamFilePath(project: HarnessProject): string {
    const slug = project.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || project.id;
    return path.join(this.workspaceDir, ".harness", "team-projects", `${slug}.json`);
  }

  private async syncTeamFile(project: HarnessProject): Promise<void> {
    const teamPath = this.teamFilePath(project);
    if (project.shared) {
      await mkdir(path.dirname(teamPath), { recursive: true });
      const teamPayload = {
        id: project.id,
        name: project.name,
        description: project.description,
        instructions: project.instructions,
        referenceFiles: project.referenceFiles,
        shared: true,
        teamId: project.teamId,
        memberIds: project.memberIds ?? [],
        updatedAt: project.updatedAt,
      };
      await writeFile(teamPath, JSON.stringify(teamPayload, null, 2) + "\n", "utf8");
    } else {
      await rm(teamPath, { force: true }).catch(() => {});
    }
  }

  async list(): Promise<HarnessProject[]> {
    const local = await this.readAll();
    const byId = new Map(local.map((p) => [p.id, p]));
    // Merge any git-tracked team projects from `.harness/team-projects/*.json`
    const teamDir = path.join(this.workspaceDir, ".harness", "team-projects");
    try {
      const files = await readdir(teamDir);
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(await readFile(path.join(teamDir, f), "utf8")) as Partial<HarnessProject>;
          if (parsed.id && parsed.name && !byId.has(parsed.id)) {
            byId.set(parsed.id, {
              id: parsed.id,
              name: parsed.name,
              description: parsed.description ?? "",
              instructions: parsed.instructions ?? "",
              referenceFiles: parsed.referenceFiles ?? [],
              sessionIds: [],
              shared: true,
              teamId: parsed.teamId,
              memberIds: parsed.memberIds ?? [],
              createdAt: parsed.createdAt ?? Date.now(),
              updatedAt: parsed.updatedAt ?? Date.now(),
            });
          }
        } catch {
          // Skip invalid team file
        }
      }
    } catch {
      // Optional team-projects directory
    }
    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(id: string): Promise<HarnessProject | undefined> {
    const all = await this.list();
    return all.find((p) => p.id === id);
  }

  async create(input: {
    name: string;
    description?: string;
    instructions?: string;
    referenceFiles?: string[];
    shared?: boolean;
    teamId?: string;
    memberIds?: string[];
  }): Promise<HarnessProject> {
    const all = await this.readAll();
    const now = Date.now();
    const project: HarnessProject = {
      id: `proj_${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || "Untitled Project",
      description: input.description?.trim() || "",
      instructions: input.instructions ?? "",
      referenceFiles: Array.from(new Set(input.referenceFiles ?? [])),
      sessionIds: [],
      shared: Boolean(input.shared || input.teamId || (input.memberIds && input.memberIds.length > 0)),
      teamId: input.teamId || undefined,
      memberIds: Array.from(new Set(input.memberIds ?? [])),
      createdAt: now,
      updatedAt: now,
    };
    all.unshift(project);
    await this.writeAll(all);
    if (project.shared) await this.syncTeamFile(project);
    return project;
  }

  async update(
    id: string,
    patch: Partial<
      Pick<HarnessProject, "name" | "description" | "instructions" | "referenceFiles" | "shared" | "teamId" | "memberIds">
    >,
  ): Promise<HarnessProject | undefined> {
    const all = await this.readAll();
    let target = all.find((p) => p.id === id);
    if (!target) {
      const fromTeam = await this.get(id);
      if (!fromTeam) return undefined;
      target = { ...fromTeam };
      all.unshift(target);
    }
    if (patch.name !== undefined) target.name = patch.name.trim() || target.name;
    if (patch.description !== undefined) target.description = patch.description;
    if (patch.instructions !== undefined) target.instructions = patch.instructions;
    if (patch.referenceFiles !== undefined) {
      target.referenceFiles = Array.from(new Set(patch.referenceFiles));
    }
    if (patch.shared !== undefined) target.shared = Boolean(patch.shared);
    if (patch.teamId !== undefined) target.teamId = patch.teamId || undefined;
    if (patch.memberIds !== undefined) target.memberIds = Array.from(new Set(patch.memberIds));
    if (target.teamId || (target.memberIds && target.memberIds.length > 0)) target.shared = true;
    target.updatedAt = Date.now();
    await this.writeAll(all);
    await this.syncTeamFile(target);
    return target;
  }

  async delete(id: string): Promise<boolean> {
    const all = await this.readAll();
    const next = all.filter((p) => p.id !== id);
    if (next.length === all.length) return false;
    await this.writeAll(next);
    return true;
  }

  async attachSession(projectId: string, sessionId: string): Promise<HarnessProject | undefined> {
    const all = await this.readAll();
    const target = all.find((p) => p.id === projectId);
    if (!target) return undefined;
    if (!target.sessionIds.includes(sessionId)) {
      target.sessionIds.unshift(sessionId);
      target.updatedAt = Date.now();
      await this.writeAll(all);
    }
    return target;
  }

  /** Builds system-prompt addendum containing the project's instructions & reference file contents. */
  async buildPromptContext(projectId: string): Promise<string> {
    const proj = await this.get(projectId);
    if (!proj) return "";
    const sections: string[] = [`## ACTIVE PROJECT: ${proj.name}`];
    if (proj.description) sections.push(proj.description);
    if (proj.instructions.trim()) {
      sections.push(`### Project Instructions\n${proj.instructions.trim()}`);
    }
    if (proj.referenceFiles.length > 0) {
      const fileBlocks: string[] = [];
      for (const rel of proj.referenceFiles.slice(0, 12)) {
        try {
          const abs = resolveSafePath(this.workspaceDir, rel);
          const content = await readFile(abs, "utf8");
          fileBlocks.push(`#### Reference File: ${rel}\n\`\`\`\n${content.slice(0, 6000)}\n\`\`\``);
        } catch {
          fileBlocks.push(`#### Reference File: ${rel}\n(file not found)`);
        }
      }
      sections.push(`### Shared Project Reference Files\n${fileBlocks.join("\n\n")}`);
    }
    return "\n\n" + sections.join("\n\n");
  }

  /** Exports an entire project (instructions, reference files, and all grouped chats) as Markdown. */
  async exportMarkdown(projectId: string, sessions: SessionStore): Promise<{
    filename: string;
    markdown: string;
    chatCount: number;
  }> {
    const proj = await this.get(projectId);
    if (!proj) throw new Error(`Project not found: ${projectId}`);

    const parts: string[] = [
      `# Project: ${proj.name}`,
      proj.description ? `\n${proj.description}\n` : "",
      `Exported: ${new Date().toISOString()}`,
      "",
      "## Project Instructions",
      proj.instructions.trim() || "(none)",
      "",
      "## Reference Files",
      proj.referenceFiles.length
        ? proj.referenceFiles.map((f) => `- \`${f}\``).join("\n")
        : "- (none)",
      "",
      "---",
      "",
      `## Chats (${proj.sessionIds.length})`,
    ];

    for (const sid of proj.sessionIds) {
      const msgs = await sessions.loadMessages(sid);
      parts.push(`\n### Session: \`${sid}\` (${msgs.length} messages)\n`);
      for (const m of msgs) {
        if (m.role === "user") parts.push(`**User:**\n${m.content}\n`);
        else if (m.role === "assistant") parts.push(`**Assistant:**\n${m.content}\n`);
        else if (m.role === "tool") {
          parts.push(`<details><summary>Tool: ${m.toolName ?? "tool"}</summary>\n\n\`\`\`\n${m.content.slice(0, 1200)}\n\`\`\`\n</details>\n`);
        }
      }
      parts.push("\n---\n");
    }

    const safeName = proj.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "project";
    return {
      filename: `${safeName}-export.md`,
      markdown: parts.join("\n"),
      chatCount: proj.sessionIds.length,
    };
  }
}
