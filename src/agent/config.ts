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

export interface AppSettings {
  interfaceLayout?: "knowledge" | "engineering";
  localPermission?: "default" | "ask" | "smart" | "turbo" | "readonly";
  remotePermission?: "default" | "ask" | "smart" | "turbo";
  planReviewPolicy?: "always_ask" | "major_plans" | "auto_approve";
  queuedMessages?: "queue" | "immediate";
  voiceName?: string;
  micDeviceId?: string;
  voiceVolume?: number;
  openLinksIn?: "external" | "builtin";
  browserDownloadDir?: string;
  browserAllowedUrls?: string[];
  browserDeniedUrls?: string[];
  conversationSteps?: "default" | "verbose";
  themeMode?: "system" | "light" | "dark";
  contrast?: "default" | "strong";
  fontFamily?: string;
  fontSize?: number;
  darkPreset?: string;
  darkBg?: string;
  darkFg?: string;
  darkAccent?: string;
  autoCheckUpdates?: boolean;
  betaUpdates?: boolean;
  showWhatsNewBeforeUpdate?: boolean;
  showWhatsNewAfterUpdate?: boolean;
  lastUpdateCheckedAt?: number;
  /** Global MAX Runtime switch (true = all 95 skills at Level 3, max effort, parallel tools, 40 turns & Local Doc RAG). Defaults to true. */
  maxRuntime?: boolean;
  /** Skill preload depth (1 = Level-1 index, 2 = Level-2 workflows, 3 = full Level-3 workflows + references). */
  skillLoadDepth?: 1 | 2 | 3;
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
  responseStyle?: string;
  sandboxCommands?: boolean;
  /** Whether shell commands may access the network when sandboxing is configured. */
  allowShellNetwork?: boolean;
  /** Extra user-approved folders on disk the agent may read/write alongside the active workspace. */
  connectedFolders?: string[];
  /** When true, enforces defensive secure-coding posture across all harness sessions. */
  securityGuard?: boolean;
  thinkingEffort?: "low" | "medium" | "high" | "extra" | "max";
  marketplaceUrls?: string[];
  /** Web search service: duckduckgo (free default), tavily, brave, exa, or searxng (free self-hosted). */
  searchProvider?: "duckduckgo" | "tavily" | "brave" | "exa" | "searxng";
  searchApiKey?: string;
  searxngUrl?: string;
  /** Image generation service: openai, replicate, or fal. */
  imageProvider?: "openai" | "replicate" | "fal";
  imageApiKey?: string;
  /** Cloud file hosting (S3 / Cloudflare R2). */
  s3Endpoint?: string;
  s3Bucket?: string;
  s3Region?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3PublicBaseUrl?: string;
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
  appSettings?: AppSettings;
}

export interface EffectiveRuntimeProfile {
  maxRuntime: boolean;
  skillLoadDepth: 1 | 2 | 3;
  effort: "low" | "medium" | "high" | "extra" | "max";
  parallelTools: boolean;
  maxTurns: number;
  autoLocalRag: boolean;
}

/**
 * Resolves the software-wide runtime posture from `harness.config.json`.
 * When `maxRuntime` is ON (default), every skill loads at Level 3 and execution features run at max capacity.
 */
export function resolveRuntimeProfile(config?: HarnessConfig): EffectiveRuntimeProfile {
  const maxRuntime = config?.appSettings?.maxRuntime !== false;
  if (maxRuntime) {
    return {
      maxRuntime: true,
      skillLoadDepth: 3,
      effort: config?.thinkingEffort || "max",
      parallelTools: true,
      maxTurns: Math.max(config?.maxTurns ?? 40, 40),
      autoLocalRag: true,
    };
  }
  const explicitDepth = config?.appSettings?.skillLoadDepth;
  return {
    maxRuntime: false,
    skillLoadDepth: explicitDepth === 3 ? 3 : explicitDepth === 2 ? 2 : 1,
    effort: config?.thinkingEffort || "high",
    parallelTools: config?.parallelTools ?? true,
    maxTurns: config?.maxTurns ?? 24,
    autoLocalRag: false,
  };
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
