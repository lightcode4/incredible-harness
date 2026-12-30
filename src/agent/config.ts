import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ConfiguredHook } from "./diagnostics.ts";
import type { McpServerConfig } from "./mcp.ts";
import type { PermissionAction, PermissionRule } from "./types.ts";
import type { VisionBridgeConfigInput } from "./vision-bridge.ts";
import type { EnvironmentSpec } from "./environments.ts";

export interface HarnessConfigRule {
  tool: string;
  action: PermissionAction;
  pattern?: string;
  reason?: string;
}

export type RuntimeTier = "low" | "medium" | "high" | "extra" | "max";
export type SkillPreloadScope = "workspace" | "core" | "all";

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
  /** Master MAX Runtime switch (when true, sets Skills, Model Effort, and Harness all to Max). Defaults to true. */
  maxRuntime?: boolean;
  /** Independent Skills preload tier: low (workspace L1), medium (all L1), high (core L2), extra (core L3), max (all 95+ L3). */
  skillsLevel?: RuntimeTier;
  /** Independent Model Effort tier: low | medium | high | extra | max. */
  modelLevel?: RuntimeTier;
  /** Independent Harness Execution tier: controls maxTurns, parallelTools, Local RAG, local ctx & subagent/swarm budgets. */
  harnessLevel?: RuntimeTier;
  /** Legacy explicit skill preload depth override (1 | 2 | 3). */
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
  /**
   * Explicit opt-in for the offensive/lab security surface (`/api/cyber/*`).
   * Fail-closed: when false or absent, offensive routes return 403 even if a
   * scope attestation exists. Defense-only scanners are unaffected.
   */
  labEnabled?: boolean;
  /**
   * Skill supply-chain policy for the lockfile in `.harness/skills/skill.lock.json`.
   * "off" skips hashing, "warn" annotates the index, "enforce" withholds skills
   * whose content no longer matches what was recorded at install time.
   */
  skillIntegrity?: "off" | "warn" | "enforce";
  /**
   * Persisted per-(provider,model) circuit breakers in `.harness/provider-health.json`.
   * When true (default), a provider that keeps failing is skipped for a cooldown
   * instead of costing a full timeout on every turn.
   */
  providerHealth?: boolean;
  /**
   * Local span tracing in `.harness/traces/<traceId>.jsonl` (default true).
   * One small file per run; set false to opt out entirely.
   */
  tracing?: boolean;
  /**
   * Require a team identity (`X-LightCode-Member`) on every API request and enforce
   * role rules. When false (default) unidentified loopback requests act as owner, while
   * any request that *does* carry an identity is still held to its role.
   */
  teamRbac?: boolean;
  /** OTLP/HTTP collector base URL (e.g. http://127.0.0.1:4318). When set, spans are also exported there. */
  otelEndpoint?: string;
  /**
   * Record every provider response to `.harness/replay/<sessionId>.jsonl` so the run can
   * be re-executed offline with `lightcode replay <sessionId>`.
   */
  replayRecord?: boolean;
  /** Per-model price overrides (USD per 1M tokens), keyed by model, `provider/model`, or manifest id. */
  modelPricing?: Record<string, { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>;
  thinkingEffort?: "low" | "medium" | "high" | "extra" | "max";
  marketplaceUrls?: string[];
  /** Web search service: duckduckgo (free default), tavily, brave, exa, or searxng (free self-hosted). */
  searchProvider?: "duckduckgo" | "tavily" | "brave" | "exa" | "searxng";
  searchApiKey?: string;
  searxngUrl?: string;
  /** Image generation service: openai, replicate, or fal. */
  imageProvider?: "auto" | "pollinations" | "gemini" | "huggingface" | "openai" | "replicate" | "fal";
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
  /**
   * Visible agent cursor drawn over other apps while computer_control drives the
   * machine. `theme` is one of the ids from `listCursorThemes()` (default
   * "glow-arrow"); set `enabled: false` to keep the pointer invisible.
   */
  cursorOverlay?: { enabled?: boolean; theme?: string };
  checkpoints?: boolean;
  /** Optional bounded autonomy profile path; CLI --autonomy-profile overrides it. */
  autonomyProfile?: string;
  permissions?: {
    defaultAction?: PermissionAction;
    allowReadOnly?: boolean;
    rules?: HarnessConfigRule[];
  };
  hooks?: ConfiguredHook[];
  mcpServers?: McpServerConfig[];
  modelsDirs?: string[];
  appSettings?: AppSettings;
  /**
   * Native vision bridge: transcribe images to text for text-only models so they
   * can still reason about images. Enabled automatically once a vision key is
   * resolvable; set `{ "enabled": false }` to turn it off, or override `baseURL`
   * / `model` / `apiKey` to point at your own OpenAI-compatible VLM or local Ollama.
   */
  visionBridge?: VisionBridgeConfigInput;
  /**
   * Environments the cyber workbench can target. Each entry is a machine — local
   * or a remote host reachable over SSH (e.g. your gaming PC with an RTX 4090 for
   * GPU hashcracking, or a Linux box for the monitor-mode wireless suite). When
   * omitted, the registry defaults to a single local machine.
   */
  environments?: EnvironmentSpec[];
}

export interface EffectiveRuntimeProfile {
  maxRuntime: boolean;
  skillsLevel: RuntimeTier;
  modelLevel: RuntimeTier;
  harnessLevel: RuntimeTier;
  skillLoadDepth: 1 | 2 | 3;
  skillPreloadScope: SkillPreloadScope;
  effort: RuntimeTier;
  parallelTools: boolean;
  maxTurns: number;
  autoLocalRag: boolean;
  localContextSize: number;
  /**
   * How many concurrent sequences local sessions may fan out to one resident
   * llama-server (subagents, swarm waves, Mission Control squads). Becomes the
   * server's `--parallel` slot count so continuous batching serves them together
   * instead of queueing; also unlocks the fan-out `-c` headroom (bounded by RAM
   * and trained context). 1 = serialize.
   */
  localFanoutSlots: number;
  subagentMaxTurns: number;
  swarmMaxTurns: number;
  securityReadWriteTurns: number;
  securityReadOnlyTurns: number;
  automationMaxTurns: number;
  evalMaxTurns: number;
}

const VALID_TIERS = new Set<RuntimeTier>(["low", "medium", "high", "extra", "max"]);
function normTier(v: unknown, fallback: RuntimeTier): RuntimeTier {
  return typeof v === "string" && VALID_TIERS.has(v as RuntimeTier) ? (v as RuntimeTier) : fallback;
}

/**
 * Resolves the software-wide runtime posture from `harness.config.json`.
 * Supports independent Skills, Model Effort, and Harness Execution tiers (low -> max)
 * plus the master `maxRuntime` switch.
 */
export function resolveRuntimeProfile(config?: HarnessConfig): EffectiveRuntimeProfile {
  const s = config?.appSettings;
  const hasExplicitIndividual = Boolean(s?.skillsLevel || s?.modelLevel || s?.harnessLevel);
  const defaultTier: RuntimeTier = s?.maxRuntime === false ? "high" : "max";

  const skillsLevel: RuntimeTier =
    s?.skillsLevel
      ? normTier(s.skillsLevel, defaultTier)
      : s?.maxRuntime === false
        ? (s.skillLoadDepth === 3 ? "max" : s.skillLoadDepth === 2 ? "high" : "medium")
        : defaultTier;

  const modelLevel: RuntimeTier = normTier(s?.modelLevel ?? config?.thinkingEffort, defaultTier);
  const harnessLevel: RuntimeTier = normTier(s?.harnessLevel, defaultTier);

  const skillSpec: Record<RuntimeTier, { depth: 1 | 2 | 3; scope: SkillPreloadScope }> = {
    low: { depth: 1, scope: "workspace" },
    medium: { depth: 1, scope: "all" },
    high: { depth: 2, scope: "core" },
    extra: { depth: 3, scope: "core" },
    max: { depth: 3, scope: "all" },
  };

  const harnessSpec: Record<
    RuntimeTier,
    {
      maxTurns: number;
      parallelTools: boolean;
      autoLocalRag: boolean;
      localContextSize: number;
      localFanoutSlots: number;
      subagentMaxTurns: number;
      swarmMaxTurns: number;
      securityReadWriteTurns: number;
      securityReadOnlyTurns: number;
      automationMaxTurns: number;
      evalMaxTurns: number;
    }
  > = {
    low: {
      maxTurns: 10,
      parallelTools: false,
      autoLocalRag: false,
      localContextSize: 8192,
      localFanoutSlots: 1,
      subagentMaxTurns: 8,
      swarmMaxTurns: 6,
      securityReadWriteTurns: 8,
      securityReadOnlyTurns: 5,
      automationMaxTurns: 5,
      evalMaxTurns: 5,
    },
    medium: {
      maxTurns: 18,
      parallelTools: true,
      autoLocalRag: false,
      localContextSize: 16384,
      localFanoutSlots: 2,
      subagentMaxTurns: 14,
      swarmMaxTurns: 10,
      securityReadWriteTurns: 12,
      securityReadOnlyTurns: 8,
      automationMaxTurns: 8,
      evalMaxTurns: 8,
    },
    high: {
      maxTurns: 24,
      parallelTools: true,
      autoLocalRag: true,
      localContextSize: 16384,
      localFanoutSlots: 3,
      subagentMaxTurns: 20,
      swarmMaxTurns: 14,
      securityReadWriteTurns: 16,
      securityReadOnlyTurns: 10,
      automationMaxTurns: 10,
      evalMaxTurns: 10,
    },
    extra: {
      maxTurns: 32,
      parallelTools: true,
      autoLocalRag: true,
      localContextSize: 32768,
      localFanoutSlots: 4,
      subagentMaxTurns: 24,
      swarmMaxTurns: 16,
      securityReadWriteTurns: 20,
      securityReadOnlyTurns: 12,
      automationMaxTurns: 12,
      evalMaxTurns: 12,
    },
    max: {
      maxTurns: 40,
      parallelTools: true,
      autoLocalRag: true,
      localContextSize: 32768,
      localFanoutSlots: 4,
      subagentMaxTurns: 28,
      swarmMaxTurns: 20,
      securityReadWriteTurns: 24,
      securityReadOnlyTurns: 14,
      automationMaxTurns: 16,
      evalMaxTurns: 14,
    },
  };

  const sk = skillSpec[skillsLevel];
  const hs = harnessSpec[harnessLevel];
  const maxRuntime =
    hasExplicitIndividual
      ? skillsLevel === "max" && modelLevel === "max" && harnessLevel === "max"
      : s?.maxRuntime !== false && skillsLevel === "max" && modelLevel === "max" && harnessLevel === "max";

  return {
    maxRuntime,
    skillsLevel,
    modelLevel,
    harnessLevel,
    skillLoadDepth: sk.depth,
    skillPreloadScope: sk.scope,
    effort: modelLevel,
    parallelTools: hs.parallelTools,
    maxTurns: hs.maxTurns,
    autoLocalRag: hs.autoLocalRag,
    localContextSize: hs.localContextSize,
    localFanoutSlots: hs.localFanoutSlots,
    subagentMaxTurns: hs.subagentMaxTurns,
    swarmMaxTurns: hs.swarmMaxTurns,
    securityReadWriteTurns: hs.securityReadWriteTurns,
    securityReadOnlyTurns: hs.securityReadOnlyTurns,
    automationMaxTurns: hs.automationMaxTurns,
    evalMaxTurns: hs.evalMaxTurns,
  };
}

export const CONFIG_FILENAME = "harness.config.json";

export function createDefaultConfig(): HarnessConfig {
  return {
    provider: "auto",
    model: undefined,
    promptToolCalling: false,
    securityGuard: true,
    labEnabled: false,
    skillIntegrity: "warn",
    providerHealth: true,
    tracing: true,
    replayRecord: false,
    teamRbac: false,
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
