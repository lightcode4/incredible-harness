import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ConfiguredHook } from "./diagnostics.ts";
import type { McpServerConfig } from "./mcp.ts";
import type { PermissionAction, PermissionRule } from "./types.ts";

export interface HarnessConfigRule {
  tool: string;
  action: PermissionAction;
  pattern?: string;
  reason?: string;
}

export interface HarnessConfig {
  provider?: string;
  model?: string;
  subagentModel?: string;
  modelPath?: string;
  baseUrl?: string;
  promptToolCalling?: boolean;
  systemPrompt?: string;
  replyLanguage?: string;
  sandboxCommands?: boolean;
  maxTurns?: number;
  maxTokenBudget?: number;
  parallelTools?: boolean;
  checkpoints?: boolean;
  permissions?: {
    defaultAction?: PermissionAction;
    allowReadOnly?: boolean;
    rules?: HarnessConfigRule[];
  };
  hooks?: ConfiguredHook[];
  mcpServers?: McpServerConfig[];
  modelsDirs?: string[];
}

export const CONFIG_FILENAME = "harness.config.json";

export function createDefaultConfig(): HarnessConfig {
  return {
    provider: "auto",
    model: undefined,
    promptToolCalling: false,
    maxTurns: 20,
    parallelTools: true,
    checkpoints: true,
    permissions: {
      defaultAction: "ask",
      allowReadOnly: true,
      rules: [
        { tool: "read_file", action: "allow" },
        { tool: "list_files", action: "allow" },
        { tool: "grep", action: "allow" },
      ],
    },
    mcpServers: [],
    modelsDirs: ["~/models"],
  };
}

/**
 * Load `harness.config.json` from `workspaceDir` (or an explicit path).
 * Returns `{ config, path }` if found, or `{ config: {}, path: undefined }` if absent.
 */
export async function loadHarnessConfig(
  workspaceDir: string,
  explicitPath?: string,
): Promise<{ config: HarnessConfig; path?: string }> {
  const target = explicitPath
    ? path.resolve(explicitPath)
    : path.join(path.resolve(workspaceDir), CONFIG_FILENAME);

  try {
    const raw = await readFile(target, "utf8");
    const parsed = JSON.parse(raw) as HarnessConfig;
    return { config: parsed, path: target };
  } catch (err) {
    if (explicitPath) {
      throw new Error(
        `Failed to load config "${target}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { config: {} };
  }
}

export async function writeDefaultConfig(workspaceDir: string): Promise<string> {
  const target = path.join(path.resolve(workspaceDir), CONFIG_FILENAME);
  const content = JSON.stringify(createDefaultConfig(), null, 2) + "\n";
  await writeFile(target, content, "utf8");
  return target;
}

export function configRulesToPermissionRules(rules?: HarnessConfigRule[]): PermissionRule[] {
  return (rules ?? []).map((r) => ({
    tool: r.tool,
    action: r.action,
    pattern: r.pattern,
    reason: r.reason,
  }));
}
