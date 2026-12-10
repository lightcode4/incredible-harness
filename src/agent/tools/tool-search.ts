import type { ToolDefinition } from "../types.ts";
import type { ToolRegistry } from "./registry.ts";

/**
 * Tools that are useful but rarely the first move. They stay registered (and
 * executable) yet are hidden from the provider tool list until the model asks
 * for them, keeping per-turn schema overhead flat as the catalog grows.
 */
export const DEFAULT_DEFERRED_TOOLS = [
  "swarm",
  "automation",
  "plugin",
  "deep_research",
  "map_places",
  "create_chart",
  "upload_cloud_file",
  "read_archive",
  "analyze_media",
  "notebook_read",
  "notebook_edit",
  "notebook_run",
];

/**
 * Registers `tool_search` and marks the default deferred set on a registry.
 * Idempotent — safe to call from every assembly site (CLI, server, mission control).
 */
export function installToolSearch(registry: ToolRegistry, deferred: string[] = DEFAULT_DEFERRED_TOOLS): ToolRegistry {
  registry.markDeferred(deferred);
  if (!registry.get("tool_search")) {
    registry.register(createToolSearchTool(registry));
  }
  return registry;
}

export function createToolSearchTool(
  registry: ToolRegistry,
): ToolDefinition<{ query: string; activate?: boolean }> {
  return {
    name: "tool_search",
    description:
      "Search your full capability catalog and load the schema for tools that are not currently listed. " +
      "Use this when the task needs a capability you don't see (e.g. swarm, notebook, chart, archive, research, map, upload). " +
      "Returns matching tool names with descriptions and activates them so you can call them on the next turn.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you need to do, in a few keywords (e.g. 'parallel agents', 'read excel archive')." },
        activate: { type: "boolean", description: "Activate matched tools so they appear in your tool list (default true)." },
      },
      required: ["query"],
    },
    execute: async ({ query, activate }) => {
      const matches = registry.searchTools(query);
      if (matches.length === 0) {
        const hidden = registry.listDeferred();
        return {
          content: JSON.stringify({
            matches: [],
            note: "No hidden tool matched. If you need a capability that does not exist, say so instead of guessing.",
            hiddenCount: hidden.length,
            hidden: hidden.slice(0, 20),
          }),
        };
      }
      const activated = activate === false ? [] : registry.activate(matches.map((m) => m.name));
      return {
        content: JSON.stringify({
          matches,
          activated,
          note: activated.length
            ? "These tools are now available; call them directly on your next turn."
            : "Matched but not activated (activate=false).",
        }),
      };
    },
  };
}
