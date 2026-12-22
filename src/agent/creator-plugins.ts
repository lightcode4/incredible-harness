import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "./types.ts";

export interface CreatorPluginDef {
  id: string;
  name: string;
  description: string;
  kind: "widget" | "tool" | "hybrid";
  enabled: boolean;
  /** Live HTML/CSS/JS widget rendered inside a sandboxed LightCode⁴ panel/artifact. */
  widgetHtml?: string;
  /** Optional declarative shell/template command invoked when used as a tool. */
  commandTemplate?: string;
  createdAt: number;
  updatedAt: number;
}

function safePluginId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || `plugin-${randomUUID().slice(0, 6)}`;
}

/**
 * Creator Mode Hot-Composable Plugin Store (inspired by DeepSeek Harness Cordis plugins).
 * Allows creating, hot-mounting, toggling, and removing live UI widgets and custom tools
 * under `.harness/plugins/` directly from chat without restarting LightCode⁴.
 */
export class CreatorPluginStore {
  private readonly dir: string;

  constructor(workspaceDir: string) {
    this.dir = path.join(workspaceDir, ".harness", "plugins");
  }

  async list(): Promise<CreatorPluginDef[]> {
    try {
      const entries = await readdir(this.dir);
      const out: CreatorPluginDef[] = [];
      for (const f of entries.sort()) {
        if (!f.endsWith(".json")) continue;
        try {
          const raw = await readFile(path.join(this.dir, f), "utf8");
          out.push(JSON.parse(raw) as CreatorPluginDef);
        } catch {
          // skip corrupt plugin
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async install(input: {
    id?: string;
    name: string;
    description: string;
    kind?: "widget" | "tool" | "hybrid";
    widgetHtml?: string;
    commandTemplate?: string;
  }): Promise<CreatorPluginDef> {
    const id = safePluginId(input.id || input.name);
    const now = Date.now();
    const def: CreatorPluginDef = {
      id,
      name: input.name.trim() || id,
      description: input.description.trim(),
      kind: input.kind ?? (input.widgetHtml && input.commandTemplate ? "hybrid" : input.widgetHtml ? "widget" : "tool"),
      enabled: true,
      widgetHtml: input.widgetHtml,
      commandTemplate: input.commandTemplate,
      createdAt: now,
      updatedAt: now,
    };
    await mkdir(this.dir, { recursive: true });
    await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(def, null, 2), "utf8");
    return def;
  }

  async toggle(id: string, enabled: boolean): Promise<CreatorPluginDef | null> {
    const file = path.join(this.dir, `${safePluginId(id)}.json`);
    try {
      const raw = await readFile(file, "utf8");
      const def = JSON.parse(raw) as CreatorPluginDef;
      def.enabled = enabled;
      def.updatedAt = Date.now();
      await writeFile(file, JSON.stringify(def, null, 2), "utf8");
      return def;
    } catch {
      return null;
    }
  }

  async remove(id: string): Promise<boolean> {
    const file = path.join(this.dir, `${safePluginId(id)}.json`);
    try {
      await rm(file);
      return true;
    } catch {
      return false;
    }
  }
}

export function createCreatorPluginTools(): ToolDefinition[] {
  const installTool: ToolDefinition<{
    id?: string;
    name: string;
    description: string;
    widgetHtml?: string;
    commandTemplate?: string;
  }> = {
    name: "creator_install_plugin",
    category: "creator",
    description:
      "Creator Mode: hot-install a live composable UI widget or custom plugin into `.harness/plugins/` and mount it immediately in the Artifacts/Plugins panel without restarting LightCode⁴.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional plugin slug ID." },
        name: { type: "string", description: "Human-readable plugin name (e.g. 'Pomodoro Timer', 'API Latency Monitor')." },
        description: { type: "string", description: "What this plugin does." },
        widgetHtml: { type: "string", description: "Self-contained HTML/CSS/JS for a live interactive UI widget." },
        commandTemplate: { type: "string", description: "Optional shell command template for tool invocation." },
      },
      required: ["name", "description"],
    },
    async execute(args, ctx) {
      const store = new CreatorPluginStore(ctx.workspaceDir);
      const plugin = await store.install(args);
      if (plugin.widgetHtml) {
        ctx.emit?.({
          type: "artifact_created",
          artifact: {
            id: `plugin_${plugin.id}`,
            title: `Plugin: ${plugin.name}`,
            kind: "html",
            content: plugin.widgetHtml,
          },
        });
      }
      return {
        content: `Hot-installed Creator Mode plugin "${plugin.name}" (${plugin.id}, kind: ${plugin.kind}) into .harness/plugins/${plugin.id}.json.${plugin.widgetHtml ? " Live widget mounted in Artifacts panel." : ""}`,
        metadata: { plugin },
      };
    },
  };

  const listTool: ToolDefinition<Record<string, never>> = {
    name: "creator_list_plugins",
    category: "creator",
    description: "List all installed Creator Mode hot-composable plugins in this workspace.",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute(_args, ctx) {
      const plugins = await new CreatorPluginStore(ctx.workspaceDir).list();
      if (!plugins.length) return { content: "No Creator Mode plugins installed yet. Use `creator_install_plugin` to create one." };
      return {
        content: plugins
          .map((p) => `- **${p.name}** (\`${p.id}\`) [${p.enabled ? "enabled" : "disabled"} · ${p.kind}] — ${p.description}`)
          .join("\n"),
        metadata: { plugins },
      };
    },
  };

  const removeTool: ToolDefinition<{ id: string }> = {
    name: "creator_remove_plugin",
    category: "creator",
    description: "Uninstall a Creator Mode plugin by ID.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Plugin ID to remove." } },
      required: ["id"],
    },
    async execute(args, ctx) {
      const ok = await new CreatorPluginStore(ctx.workspaceDir).remove(args.id);
      return {
        content: ok ? `Removed Creator Mode plugin "${args.id}".` : `Plugin "${args.id}" not found.`,
        isError: !ok,
      };
    },
  };

  return [installTool as ToolDefinition, listTool as ToolDefinition, removeTool as ToolDefinition];
}
