import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadHarnessConfig } from "./config.ts";
import { GALLERY_CONNECTORS, GALLERY_SKILLS } from "./gallery.ts";
import type { McpServerConfig } from "./mcp.ts";

export interface MarketplacePlugin {
  id: string;
  name: string;
  kind: "skill" | "connector" | "agent" | "bundle";
  category: string;
  description: string;
  source: string;
  skillInstructions?: string;
  agentSystemPrompt?: string;
  agentReadOnly?: boolean;
  mcpConfig?: McpServerConfig;
}

/**
 * Dynamic Plugin Marketplace: merges the built-in curated catalog with any remote JSON
 * marketplace registries (`config.marketplaceUrls`), and installs skills, MCP connectors,
 * or `.claude/agents` sub-agents in one click!
 */
export async function fetchMarketplaceCatalog(
  workspaceDir: string,
  extraUrls: string[] = [],
): Promise<{ plugins: MarketplacePlugin[]; registries: string[]; errors: string[] }> {
  const { config } = await loadHarnessConfig(workspaceDir);
  const registries = Array.from(new Set([...(config.marketplaceUrls ?? []), ...extraUrls])).filter(
    Boolean,
  );
  const plugins: MarketplacePlugin[] = [
    ...GALLERY_SKILLS.map((s) => ({
      id: `skill:${s.id}`,
      name: s.name,
      kind: "skill" as const,
      category: s.category,
      description: s.description,
      source: "built-in",
      skillInstructions: s.instructions,
    })),
    ...GALLERY_CONNECTORS.map((c) => ({
      id: `mcp:${c.id}`,
      name: c.name,
      kind: "connector" as const,
      category: c.category,
      description: c.description,
      source: "built-in",
      mcpConfig: c.config,
    })),
    {
      id: "agent:architect",
      name: "System Architect Agent",
      kind: "agent",
      category: "agents",
      description: "Read-only architecture specialist stored in .claude/agents/architect.md.",
      source: "built-in",
      agentReadOnly: true,
      agentSystemPrompt:
        "You are a Staff System Architect. Analyze module boundaries, data flows, failure modes, and propose minimal, clean designs.",
    },
    {
      id: "agent:debugger",
      name: "Root-Cause Debugger Agent",
      kind: "agent",
      category: "agents",
      description: "Focused debugging sub-agent stored in .claude/agents/debugger.md.",
      source: "built-in",
      agentReadOnly: false,
      agentSystemPrompt:
        "You are a Root-Cause Debugger. Reproduce bugs first, isolate the smallest failing test case, fix the root cause, and verify with tests.",
    },
  ];

  const errors: string[] = [];
  for (const regUrl of registries) {
    try {
      const res = await fetch(regUrl, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        errors.push(`${regUrl}: HTTP ${res.status}`);
        continue;
      }
      const data = (await res.json()) as { plugins?: MarketplacePlugin[] } | MarketplacePlugin[];
      const arr = Array.isArray(data) ? data : (data.plugins ?? []);
      for (const p of arr) {
        if (p?.id && p?.name && p?.kind) {
          plugins.push({ ...p, source: regUrl });
        }
      }
    } catch (err) {
      errors.push(`${regUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { plugins, registries, errors };
}

export async function installMarketplacePlugin(
  workspaceDir: string,
  plugin: MarketplacePlugin,
): Promise<{ ok: boolean; installedPath?: string; message: string }> {
  const root = path.resolve(workspaceDir);
  const slug = plugin.id.replace(/^[a-z]+:/i, "").replace(/[^a-z0-9_-]+/gi, "-");

  if (plugin.kind === "skill" || plugin.skillInstructions) {
    const dir = path.join(root, ".harness", "skills", slug);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "SKILL.md");
    await writeFile(
      file,
      `---\nname: ${slug}\ndescription: ${plugin.description}\n---\n\n# ${plugin.name}\n\n${plugin.skillInstructions || plugin.description}\n`,
      "utf8",
    );
    return {
      ok: true,
      installedPath: path.relative(root, file),
      message: `Installed skill "${plugin.name}"`,
    };
  }

  if (plugin.kind === "agent" || plugin.agentSystemPrompt) {
    const dir = path.join(root, ".claude", "agents");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${slug}.md`);
    await writeFile(
      file,
      `---\nname: ${slug}\ndescription: ${plugin.description}\nreadOnly: ${Boolean(plugin.agentReadOnly)}\n---\n\n${plugin.agentSystemPrompt || plugin.description}\n`,
      "utf8",
    );
    return {
      ok: true,
      installedPath: path.relative(root, file),
      message: `Installed custom sub-agent "${plugin.name}" into .claude/agents/${slug}.md`,
    };
  }

  if (plugin.kind === "connector" && plugin.mcpConfig) {
    const { config } = await loadHarnessConfig(root);
    const existing = (config.mcpServers ?? []).filter((s) => s.name !== plugin.mcpConfig!.name);
    existing.push(plugin.mcpConfig);
    await writeFile(
      path.join(root, "harness.config.json"),
      JSON.stringify({ ...config, mcpServers: existing }, null, 2) + "\n",
      "utf8",
    );
    return {
      ok: true,
      installedPath: "harness.config.json",
      message: `Installed MCP connector "${plugin.name}"`,
    };
  }

  return { ok: false, message: "Unsupported plugin payload." };
}
