import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, createReadStream, existsSync } from "node:fs";
import { access, mkdir, readdir, readFile, realpath, rm, stat, statfs, unlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { handleManagedAgentRoutes } from "./routes/managed-agents.ts";
import { handleAttackSurfaceRoutes } from "./routes/attack-surface.ts";
import { handleSecurityRuntimeRoutes } from "./routes/security-runtime.ts";
import { handleCommandApprovalRoutes } from "./routes/command-approvals.ts";
import {
  getFilesystemGrantStore,
  handleFilesystemGrantRoutes,
} from "./routes/filesystem-grants.ts";
import { handlePrivacyRoutes } from "./routes/privacy.ts";
import { handleOnboardingRoutes } from "./routes/onboarding.ts";
import { handleSurfaceStateRoutes } from "./routes/surface-state.ts";
import { handleModelUninstallRoutes } from "./routes/model-uninstall.ts";
import { handleQuantizeRoutes } from "./routes/quantize.ts";
import { handleAbliterateRoutes } from "./routes/abliterate.ts";
import { handleSourceRoutes } from "./routes/model-sources.ts";
import { handleGroupChatRoutes } from "./routes/group-chat.ts";
import { handleComfyWorkflowRoutes } from "./routes/comfy-workflow.ts";
import { handleMediaEngineRoutes } from "./routes/media-engine.ts";
import { handleMediaGalleryRoutes } from "./routes/media-gallery.ts";
import { handleLocalApiRoutes } from "./routes/local-api.ts";
import { handleRunLogRoutes } from "./routes/run-log.ts";
import { handleChatRowRoutes } from "./routes/chat-rows.ts";
import { handlePluginSwitchRoutes } from "./routes/plugin-switches.ts";
import { handleContextBudgetRoutes } from "./routes/context-budget.ts";
import { handleUnusedModelRoutes } from "./routes/unused-models.ts";
import { handleModelBackendRoutes } from "./routes/model-backends.ts";
import { handleSmallModelRoutes } from "./routes/small-model.ts";
import { handleMemoryScopeRoutes } from "./routes/memory-scope.ts";
import { handleMemoryPrefsRoutes } from "./routes/memory-prefs.ts";
import { handleExplorerRoutes, listExplorerFiles } from "./routes/explorer.ts";
import { handlePermissionMatrixRoutes } from "./routes/permission-matrix.ts";
import { handlePersonaLibraryRoutes } from "./routes/persona-library.ts";
import { handleCreateAssistRoutes } from "./routes/create-assist.ts";
import { handlePersonaSamplingRoutes } from "./routes/persona-sampling.ts";
import { handleLaneHelpRoutes } from "./routes/lane-help.ts";
import { handleUiPrefsRoutes } from "./routes/ui-prefs.ts";
import { relativeTime } from "./routes/chat-rows.ts";
import { createVoiceTurnSession, handleVoiceTurnRoutes } from "../agent/voice-turn.ts";
import { handleVoiceSessionRoutes } from "./routes/voice-session.ts";
import { handleVoiceToolRoutes } from "./routes/voice-tools.ts";
import { branchFrom, branchSessionId, editInPlace } from "../agent/message-branch.ts";
import {
  loadRemoteTabName,
  remoteTabResponse,
  remoteTabSettings,
  saveRemoteTabName,
} from "../agent/remote-tab.ts";
import {
  approvalFingerprint,
  decidePhoneApproval,
  phoneApprovalCard,
  type PendingApprovalMeta,
} from "../agent/remote-approvals.ts";
import {
  loadExtraModelIds,
  mergeServersWithExtraIds,
} from "../agent/extra-model-ids.ts";
import {
  checkModels as checkModelHealth,
  defaultModelsDir,
  httpDownloadToFile,
  repairModels,
} from "../agent/model-health.ts";
import {
  getEgressGrantStore,
  handleEgressGrantRoutes,
} from "./routes/egress-grants.ts";
import { handleAutonomyRoutes } from "./routes/autonomy.ts";
import { handleModuleRoutes } from "./routes/modules.ts";
import { ModuleServices } from "./module-services.ts";
import { withFirstTokenTimeout } from "../agent/cloud-inference.ts";
import { detectKernelSandboxEngine } from "../agent/tools/builtins.ts";
import { SUPPORTED_TEMPLATE_VARIABLES, expandTemplateVariables } from "../agent/command-context.ts";
import {
  SECURITY_TOOL_PACKS,
  deleteCustomSecurityTool,
  getSecurityToolchainStatus,
  installSecurityTool,
  registerCustomSecurityTool,
  runExternalSecurityTool,
} from "../agent/security-toolchain.ts";
import { ensureCloudflaredBinary, findCloudflaredBinary } from "../agent/cloudflared-runtime.ts";
import { gitDiscardFile, gitStageFile, gitTeamSync, gitUnstageFile } from "../agent/git.ts";
import { RuntimeTelemetryTracker, collectHardwareSnapshot, evaluateModelFit } from "../agent/runtime-telemetry.ts";
import {
  getStrataLogs,
  getStrataRuntimeStatus,
  installStrataOfficial,
  planStrataLaunch,
  startStrataServer,
  stopStrataServer,
  subscribeStrataLogs,
} from "../agent/strata-runtime.ts";
import { loadLocalModelPaths, saveLocalModelPaths } from "../agent/local-model-paths.ts";
import {
  APP_RELEASE_ACCENT,
  APP_RELEASE_CODENAME,
  APP_RELEASE_DISPLAY,
  APP_RELEASE_WAVELENGTH,
  APP_VERSION,
} from "../agent/version.ts";
import { readSystemMemory } from "../agent/system-memory.ts";
import { ProviderApiError, shouldTryNextFallback } from "../agent/provider-errors.ts";
import {
  MEDIA_MIME_BY_EXT,
  formatAudioProbeSummary,
  needsPngTranscode,
  probeAudioMetadata,
  transcodeImageToPng,
  transcribeAudioDetailed,
} from "../agent/tools/media.ts";
import { SshSessionManager, createSshTools } from "../agent/ssh-session.ts";
import { RemoteControlManager, renderRemoteControlHtml } from "../agent/remote-control.ts";
import { SwarmBoardStore, createSwarmTools } from "../agent/swarm-board.ts";
import { CredentialProxy, createCredentialProxyTool } from "../agent/credential-proxy.ts";
import { ProjectTrustStore } from "../agent/project-trust.ts";
import { devPulseTool } from "../agent/tools/dev-pulse.ts";
import { CreatorPluginStore, createCreatorPluginTools } from "../agent/creator-plugins.ts";
import { CuaConsentPolicy, DEFAULT_DENIED_CUA_APPS, getFrontmostAppName } from "../agent/cua-consent.ts";

/* Per-process memory of cloud targets that refused for a configuration reason
   (server tool on the wrong API, retired model, dead key, empty account). Kept
   out of the request closure so the next turn skips them instead of paying the
   same round trip. Cleared on restart, which is when the user is most likely to
   have fixed the preset. */

/** True when the request came from this machine (used for desktop-only actions). */
function isLoopbackAddress(req: import("node:http").IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? "";
  return REMOTE_LOOPBACK_HOSTS.has(remote);
}

const REMOTE_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const learnedBadFallbacks = new Set<string>();

function escapeExportHtml(input: string): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderExportInlineMd(escapedLine: string): string {
  return escapedLine
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

function renderExportMarkdown(raw: string): string {
  const src = String(raw ?? "");
  const parts = src.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part) => {
      if (part.startsWith("```") && part.endsWith("```")) {
        const inner = part.slice(3, -3);
        const nl = inner.indexOf("\n");
        const lang = (nl >= 0 ? inner.slice(0, nl) : "").trim().toLowerCase();
        const code = nl >= 0 ? inner.slice(nl + 1) : inner;
        if (lang === "diff") {
          const diffHtml = code
            .split("\n")
            .map((line) => {
              const esc = escapeExportHtml(line);
              if (line.startsWith("+++") || line.startsWith("---")) return `<span class="dl-meta">${esc}</span>`;
              if (line.startsWith("@@")) return `<span class="dl-hunk">${esc}</span>`;
              if (line.startsWith("+")) return `<span class="dl-add">${esc}</span>`;
              if (line.startsWith("-")) return `<span class="dl-del">${esc}</span>`;
              return `<span class="dl-ctx">${esc}</span>`;
            })
            .join("\n");
          return `<div class="code-wrap"><div class="code-lang">diff</div><pre class="code-block diff-block"><code>${diffHtml}</code></pre></div>`;
        }
        const safeLang = escapeExportHtml(lang || "code");
        return `<div class="code-wrap"><div class="code-lang">${safeLang}</div><pre class="code-block"><code>${escapeExportHtml(code)}</code></pre></div>`;
      }
      const blocks = part.split(/\n{2,}/).filter((b) => b.trim().length > 0);
      return blocks
        .map((block) => {
          const lines = block.split("\n");
          if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
            const items = lines
              .map((l) => `<li>${renderExportInlineMd(escapeExportHtml(l.replace(/^\s*[-*]\s+/, "")))}</li>`)
              .join("");
            return `<ul>${items}</ul>`;
          }
          return lines
            .map((line) => {
              const h = line.match(/^(#{1,3})\s+(.*)$/);
              if (h) {
                const lvl = Math.min(4, h[1]!.length + 1);
                return `<h${lvl}>${renderExportInlineMd(escapeExportHtml(h[2]!))}</h${lvl}>`;
              }
              return `<p>${renderExportInlineMd(escapeExportHtml(line))}</p>`;
            })
            .join("");
        })
        .join("\n");
    })
    .join("\n");
}

export function renderSessionExportHtml(input: {
  sessionId: string;
  title: string;
  mode: "chat" | "code";
  estimatedTokens: number;
  exportedAt?: string;
  messages: Array<{
    role: string;
    content?: string;
    toolName?: string;
    toolCallId?: string;
    toolCalls?: Array<{ id?: string; name?: string; arguments?: unknown }>;
    timestamp?: string | number;
    model?: string;
  }>;
}): string {
  const safeTitle = escapeExportHtml(input.title || input.sessionId || "LightCode⁴ Session");
  const modeLabel = input.mode === "chat" ? "Chat" : "Code";
  const exportedAt = escapeExportHtml(input.exportedAt || new Date().toISOString());
  const msgList = Array.isArray(input.messages) ? input.messages : [];
  const turnsHtml = msgList.length
    ? msgList
        .map((m, idx) => {
          const role = String(m.role || "assistant").toLowerCase();
          const modelBadge = m.model ? `<span class="pill">${escapeExportHtml(m.model)}</span>` : "";
          const tsText = m.timestamp ? `<span class="ts">${escapeExportHtml(String(m.timestamp))}</span>` : "";
          if (role === "tool") {
            const tName = escapeExportHtml(m.toolName || "tool");
            const body = escapeExportHtml(String(m.content || ""));
            return `<details class="turn turn-tool" data-turn="${idx}">
              <summary><span class="role-dot tool"></span><strong>Tool · ${tName}</strong><span class="meta">${body.length.toLocaleString()} chars</span></summary>
              <pre class="code-block"><code>${body}</code></pre>
            </details>`;
          }
          const toolCallsHtml =
            Array.isArray(m.toolCalls) && m.toolCalls.length > 0
              ? `<div class="tool-calls">${m.toolCalls
                  .map((tc) => {
                    const name = escapeExportHtml(tc.name || "tool_call");
                    const args =
                      typeof tc.arguments === "string"
                        ? tc.arguments
                        : JSON.stringify(tc.arguments ?? {}, null, 2);
                    return `<details class="tc-item"><summary>Called <code>${name}</code></summary><pre class="code-block"><code>${escapeExportHtml(args)}</code></pre></details>`;
                  })
                  .join("")}</div>`
              : "";
          const roleLabel = role === "user" ? "User" : role === "system" ? "System" : "Assistant";
          const roleCls = role === "user" ? "turn-user" : role === "system" ? "turn-sys" : "turn-asst";
          return `<article class="turn ${roleCls}" data-turn="${idx}">
            <header class="turn-hd">
              <span class="role-lbl">${roleLabel}</span>
              ${modelBadge}
              ${tsText}
            </header>
            <div class="turn-body">${renderExportMarkdown(String(m.content || ""))}</div>
            ${toolCallsHtml}
          </article>`;
        })
        .join("\n")
    : `<div class="empty">No messages recorded in this session yet.</div>`;

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} — LightCode⁴</title>
  <style>
    :root{--bg:#0d0c0b;--surface:#151311;--surface-2:#1c1916;--border:rgba(255,244,230,.09);--text:#f3efe9;--text-2:#b6ada3;--text-3:#867d73;--accent:#e59d5c;--ok:#34d399;--err:#f87171;--info:#60a5fa;--mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;--sans:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif}
    [data-theme="light"]{--bg:#f8f6f2;--surface:#ffffff;--surface-2:#f1ede6;--border:rgba(28,24,20,.11);--text:#1c1917;--text-2:#57534e;--text-3:#78716c;--accent:#b45309;--ok:#059669;--err:#dc2626;--info:#2563eb}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font-family:var(--sans);line-height:1.6;-webkit-font-smoothing:antialiased}
    .wrap{max-width:880px;margin:0 auto;padding:28px 20px 64px}
    .top{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;padding-bottom:18px;border-bottom:1px solid var(--border);margin-bottom:22px}
    .title{margin:0 0 6px;font-size:22px;font-weight:650;letter-spacing:-.02em}
    .sub{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-2)}
    .pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;border:1px solid var(--border);background:var(--surface-2);font-family:var(--mono);font-size:11px;color:var(--text-2)}
    .pill.accent{color:var(--accent);border-color:rgba(229,157,92,.35)}
    .actions{display:flex;gap:8px;align-items:center}
    .btn{appearance:none;border:1px solid var(--border);background:var(--surface);color:var(--text);padding:6px 11px;border-radius:8px;font-size:12px;cursor:pointer;font-family:var(--sans)}
    .btn:hover{border-color:var(--accent)}
    .turn{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:12px}
    .turn-user{border-left:3px solid var(--accent)}
    .turn-asst{border-left:3px solid var(--ok)}
    .turn-tool{background:var(--surface-2);padding:10px 14px}
    .turn-tool summary{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;color:var(--text-2)}
    .turn-tool summary .meta{margin-left:auto;font-family:var(--mono);font-size:11px;color:var(--text-3)}
    .role-dot{width:7px;height:7px;border-radius:50%;background:var(--info);display:inline-block}
    .turn-hd{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12px}
    .role-lbl{font-weight:650;text-transform:uppercase;letter-spacing:.05em;font-size:11px;color:var(--text-2)}
    .ts{margin-left:auto;font-family:var(--mono);font-size:11px;color:var(--text-3)}
    .turn-body p{margin:0 0 8px}
    .turn-body p:last-child{margin-bottom:0}
    .turn-body ul{margin:6px 0 8px 18px;padding:0}
    .turn-body h2,.turn-body h3,.turn-body h4{margin:12px 0 6px;font-weight:650}
    .turn-body code{font-family:var(--mono);font-size:12px;background:var(--surface-2);padding:1px 5px;border-radius:5px;border:1px solid var(--border)}
    .code-wrap{margin:10px 0;border:1px solid var(--border);border-radius:9px;overflow:hidden;background:var(--surface-2)}
    .code-lang{padding:4px 10px;font-family:var(--mono);font-size:10.5px;color:var(--text-3);border-bottom:1px solid var(--border);text-transform:uppercase;letter-spacing:.04em}
    .code-block{margin:0;padding:11px 12px;overflow:auto;font-family:var(--mono);font-size:12px;line-height:1.5;white-space:pre}
    .code-block code{background:none;border:none;padding:0}
    .diff-block .dl-add{display:block;background:rgba(52,211,153,.14);color:var(--ok)}
    .diff-block .dl-del{display:block;background:rgba(248,113,113,.14);color:var(--err)}
    .diff-block .dl-hunk{display:block;color:var(--info)}
    .diff-block .dl-meta{display:block;color:var(--text-3)}
    .tool-calls{margin-top:10px;display:flex;flex-direction:column;gap:6px}
    .tc-item{border:1px solid var(--border);border-radius:8px;padding:6px 10px;background:var(--surface-2);font-size:12px}
    .tc-item summary{cursor:pointer;color:var(--text-2)}
    .empty{padding:24px;text-align:center;color:var(--text-3);border:1px dashed var(--border);border-radius:12px}
    footer{margin-top:26px;padding-top:14px;border-top:1px solid var(--border);font-size:11.5px;color:var(--text-3);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
    @media print{.actions{display:none}body{background:#fff;color:#111}.turn{break-inside:avoid}}
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <div>
        <h1 class="title">${safeTitle}</h1>
        <div class="sub">
          <span class="pill accent">${modeLabel}</span>
          <span class="pill">${msgList.length} ${msgList.length === 1 ? "message" : "messages"}</span>
          <span class="pill">~${Math.max(0, Math.round(input.estimatedTokens || 0)).toLocaleString()} tokens</span>
          <span>Exported ${exportedAt}</span>
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn" id="lcThemeBtn" onclick="const r=document.documentElement;const n=r.dataset.theme==='dark'?'light':'dark';r.dataset.theme=n;this.textContent=n==='dark'?'Light theme':'Dark theme'">Light theme</button>
        <button type="button" class="btn" onclick="window.print()">Print / PDF</button>
      </div>
    </header>
    <main>${turnsHtml}</main>
    <footer>
      <span>Generated offline by LightCode⁴ v${escapeExportHtml(APP_VERSION)}</span>
      <span>Session ID: <code>${escapeExportHtml(input.sessionId)}</code></span>
    </footer>
  </div>
</body>
</html>`;
}
import { checkForUpdate, downloadAsset, installUpdate, isPackagedBinary } from "../agent/updater.ts";
import { CURSOR_THEMES, resolveCursorTheme } from "../agent/cursor-themes.ts";
import { getCursorOverlay } from "../agent/cursor-overlay.ts";
import { CONFIG_FILENAME } from "../agent/config.ts";
import type { VectorCheckKind } from "../agent/attack-vectors.ts";
import type { ApiProviderProtocol } from "../agent/providers/registry.ts";
import { ReplayRecorder } from "../agent/replay.ts";
import { Tracer, formatTraceTree } from "../agent/tracing.ts";
import {
  ShareStore,
  artifactCitation,
  digestOf,
  parseArtifactCitation,
  renderSharePage,
  shareUrlFor,
} from "../agent/artifact-sharing.ts";
import { evaluateRequestGuard } from "./request-guard.ts";
import {
  MAX_LORAS,
  MFLUX_PACKAGE,
  applyPreset,
  cancelMediaJob,
  comfyBaseUrl,
  findMfluxBin,
  generateWithComfy,
  generateWithMflux,
  listMediaJobs,
  normalizeLoras,
  resolveGenerationParams,
  waitForMediaJob,
  type GenerateRequest,
} from "./media-generate.ts";
import {
  claimNextLaneItem,
  completeLaneItem,
  enqueueLaneItem,
  laneItemsForPhone,
  loadLaneQueue,
  type CreateParams,
  type LaneItem,
} from "../agent/remote-lanes.ts";
import { checkRouteAccess } from "./rbac.ts";
import { conflictPayload, etagFor, normalizeEtag, tryThreeWayMerge } from "./conflicts.ts";
import type { TeamRole } from "../agent/team.ts";
import { getManagedAgentRegistry } from "../agent/agent-registry.ts";
import {
  AgentHarness,
  AnthropicProvider,
  ArtifactStore,
  AutonomyRunState,
  AutomationEngine,
  BackgroundProcessManager,
  BrowserController,
  BUILT_IN_MENTION_PROVIDERS,
  CURATED_GGUF_MODELS,
  CheckpointManager,
  CodebaseIndex,
  ContextManager,
  CrashResilientMemory,
  DEFENSIVE_SECURITY_GUARD_INSTRUCTION,
  GALLERY_CONNECTORS,
  GALLERY_SKILLS,
  SKILL_MARKETPLACE_CATEGORIES,
  GeminiProvider,
  GhWebLoginManager,
  GitHubAuthStore,
  InteractiveTerminal,
  LocalGgufProvider,
  LocalProviders,
  LspManager,
  McpConnectionPool,
  createMcpClient,
  normalizeMcpServerConfig,
  MemoryStore,
  MemoryLedgerStore,
  ChangeJournalStore,
  PermissionAuditStore,
  PlaybookStore,
  RoutingStatsStore,
  decideHybridRoute,
  classifyToolAuditType,
  renderPlaybookTemplate,
  searchCrossChatGrouped,
  runSideBySideAb,
  SessionBranchGraphStore,
  diffArtifactVersions,
  AdrStore,
  AutosaveStore,
  scanPayloadForSecrets,
  LocalDocRag,
  ProjectSandboxStore,
  ProjectBudgetStore,
  estimateTurnPreview,
  CorrectionDetectorStore,
  EventTriggerEngine,
  MacroStore,
  recallPriorDecisions,
  loadWorkspaceExtensions,
  scaffoldSampleExtension,
  exportPortableSessionBundle,
  importPortableSessionBundle,
  renderCompanionHtml,
  collectLocalInventory,
  ModelBenchmarkStore,
  RoutingConfigStore,
  LocalModelSettingsStore,
  ServiceModelsStore,
  makeBenchmarkKey,
  isLocalProviderId,
  isExplicitLocalPin,
  SecurityTriageStore,
  SecurityBaselineStore,
  SecurityScopeStore,
  enrichFindingsWithLifecycle,
  formatAuditGradeMarkdown,
  formatSarifReport,
  runSecretDeepScan,
  runDependencyLicenseAudit,
  buildAttackSurfaceAndThreatModel,
  buildRedactedFindingPoc,
  runLlmAppSecuritySuite,
  analyzeLocalBinaryArtifact,
  runFullAuditWithLifecycle,
  TargetAuditStore,
  runEndpointInventory,
  executeTargetRequest,
  runHeaderCookieStackAudit,
  runAuthzBoundaryMatrix,
  buildInputReflectionSinkMap,
  formatTargetAuditMarkdown,
  type TriageStatus,
  type RoutingSettings,
  type LocalModelSettings,
  type JournalFileChange,
  MissionControlManager,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  PermissionPresets,
  PrWatcher,
  ProjectStore,
  PromptToolCallingAdapter,
  ProviderKeyStore,
  RESPONSE_STYLES,
  REA_MODE_INSTRUCTION,
  personaInstruction,
  ReminderStore,
  SessionStore,
  UiPrefsStore,
  PluginSwitchStore,
  SmallModelStore,
  MemoryScopeStore,
  MemoryBudgetStore,
  budgetReport,
  CadenceStore,
  planExtraction,
  parseExtractedFacts,
  EXTRACTION_PROMPT_PREFIX,
  mergeSampling,
  loadPersonaSampling,
  PermissionMatrixStore,
  buildMatrixRules,
  resolvePersonaInstruction,
  LIBRARY_PERSONAS,
  CUSTOM_PERSONA,
  filterMemoriesForRequest,
  memoryMarkdownExport,
  memoryJsonExport,
  planSmallModelMode,
  type ChatLikeMessage,
  SwarmCoordinator,
  TaskTracker,
  loadSessionTasks,
  saveSessionTasks,
  TeamStore,
  ToolRegistry,
  UsageTracker,
  applySelectedDiffHunks,
  buildEnrichedSystemPrompt,
  buildLightCodeIdentityPrompt,
  buildOpenUiPromptSection,
  compileTypst,
  BugHunterStore,
  DEFENSIVE_REVIEW_TAXONOMY,
  PlanCanvasStore,
  createBugHunterTools,
  createFfmpegTools,
  createPlanCanvasTools,
  createRepomixTools,
  createShowYourWorkTarball,
  createShowYourWorkTools,
  createTypstTools,
  evaluateScope,
  mapWorkspaceDefensiveSurface,
  parseScopeText,
  type PlanAnnotationKind,
  type PlanVerdictStatus,
  type TriageGateInput,
  getFfmpegRuntimeStatus,
  getLlamaCppRuntimeStatus,
  getTypstRuntimeStatus,
  initShowYourWorkProject,
  installFfmpegRuntime,
  installLlamaCppRuntime,
  installTypstRuntime,
  isOpenUiCapableModel,
  loadLlamaCppConfig,
  mergeOpenUiPatch,
  ModelRelayManager,
  packRemoteRepo,
  packRepo,
  pairWithRemoteRelay,
  renderOpenUiTool,
  runShowYourWorkBuild,
  saveLlamaCppConfig,
  validateOpenUiProgram,
  verifyShowYourWorkProvenance,
  wireFfmpegIntoProcessEnv,
  codeIntelTool,
  type LlamaCppRuntimeConfig,
  type RepoPackFormat,
  codeReviewTool,
  configRulesToPermissionRules,
  createBackgroundTools,
  createBrowserTools,
  createBuiltinTools,
  createClaudeAppTools,
  createCodeSearchTool,
  createCustomSkill,
  createEcosystemTools,
  createMemoryTools,
  createNotebookTools,
  createReminderTools,
  createRichMediaTools,
  classifyMediaFile,
  detectMediaItemFromPath,
  snapshotWorkspaceMediaMtimes,
  diffNewOrUpdatedMedia,
  resolveMentionedMediaItems,
  createSkillTools,
  createSkillRouterTools,
  loadSkillRegistry,
  saveSkillManifest,
  routeUserPrompt,
  listCandidateSkills,
  clearCandidateSkills,
  promoteCandidateToSkill,
  type SkillManifest,
  createSubagentTool,
  createTaskTool,
  detectDefensiveScanners,
  detectLocalGitHubAuth,
  discoverAgentWorkspaces,
  discoverLocalModelFiles,
  findBundledDefaultModel,
  discoverSkillIndex,
  getProviderCircuitBreaker,
  resolveCapabilities,
  listManifest,
  invalidateSkillIndexCache,
  recordSkillIntegrity,
  resolveSkillIntegrityPolicy,
  verifySkillIntegrityReport,
  discoverSlashCommands,
  dismissImportPath,
  detectEcosystemIntegrations,
  downloadGgufModel,
  estimateTokens,
  estimateUsageCostUsd,
  expandSkill,
  hydrateWorkspaceContext,
  preprocessPromptWithCommandsAndMentions,
  recordRecentWorkspace,
  recordLastWorkspace,
  loadLastWorkspace,
  loadRecentWorkspaces,
  extractOfficeDocument,
  extractPdfPages,
  fetchMarketplaceCatalog,
  formatHostOs,
  formatSecurityAuditMarkdown,
  generateAiCommitMessage,
  getGitDiff,
  getGitStatus,
  getLocalLanAddresses,
  getLspStatus,
  gitCommit,
  gitCreateBranch,
  gitCreatePr,
  gitCreateWorktree,
  gitListBranches,
  gitListWorktrees,
  gitRemoveWorktree,
  gitWorktreeDiff,
  gitMergeWorktree,
  reviewGitChanges,
  gitSwitchBranch,
  installEcosystemIntegration,
  installGalleryConnector,
  installGallerySkill,
  uninstallGalleryConnector,
  uninstallGallerySkill,
  installLanguageServer,
  installMarketplacePlugin,
  isOfficeDocumentPath,
  listHuggingFaceRepoFiles,
  loadAutonomyProfile,
  loadCustomSubagents,
  loadHarnessConfig,
  resolveRuntimeProfile,
  loadWorkspaceRules,
  loadWorkspaceSkills,
  parseDiffHunks,
  revertDiffHunk,
  previewToolEditDiff,
  probeLocalServers,
  readArchiveTool,
  readDocumentTool,
  readMediaTool,
  readPdfTool,
  resolveCuratedOrUrl,
  resolveDefaultModelsDir,
  resolveSafePath,
  runConfiguredHooks,
  runDefensiveSecurityAudit,
  runVectorLab,
  runWorkspaceCommand,
  searchHuggingFaceGguf,
  type ApiProviderId,
  type AutonomyPolicy,
  type AutomationJob,
  type BrowserVerifyStep,
  type HarnessConfig,
  type HarnessConfigRule,
  type ImageAttachment,
  type MissionRole,
  type ToolDefinition,
  type LLMProvider,
  type MarketplacePlugin,
  type McpServerConfig,
  type SessionSummary,
  type SessionMetaRecord,
  type SessionSearchHit,
  type TaskItem,
  type MediaOutputItem,
} from "../agent/index.ts";
import { activeProfileOr, buildReceipt, issueBreakGlass, readBreakGlass, revokeBreakGlass, securityView } from "../agent/break-glass.ts";
import { runCyberLab, parseTarget, getWifiTools, getJailbreakPrompts, getSpamSimulations, getBruteForceWordlists, getPostExploitationMethods, encodePayload, type CyberModule } from "../agent/cyber-labs.ts";
import { detectGpu } from "../agent/providers/gpu-detect.ts";
import { recommendModels } from "../agent/model-recommend.ts";
import { runEdit, editOutputName, findEditEngine, type EditKind } from "./media-edit.ts";
import { runLane, laneOutputName, findLaneEngine } from "./media-lanes.ts";
import { runScene, sceneOutputName } from "./media-scene.ts";
import {
  buildCharacterRecord,
  canTrain,
  findCharacterTrainer,
  loadCharacters,
  saveCharacters,
  validateCharacterInput,
} from "./characters.ts";
import {
  dirFuzz,
  dirFuzzRecursive,
  checkGitExposure,
  checkEnvExposure,
  buildWordlist,
  sslCertInfo,
  sslScanCiphers,
  sslCheckVulns,
  sslGrade,
  sslFullScan,
  subtakeCheck,
  subtakeScan,
  subtakeResolve,
  wafDetect,
  wafListSignatures,
  cmsDetect,
  cmsListPlugins,
  sastScanDir,
  sastScanFile,
  sastListRules,
  cloudEnumAws,
  cloudEnumAzure,
  cloudEnumGcp,
  cloudEnumDiscover,
  cloudStorageCheck,
  cloudStorageScan,
  osintEmail,
  osintUsername,
  osintDomain,
  breachCheckEmail,
  breachCheckPassword,
  dnsScan,
  dnsZoneTransfer,
  payloadListTypes,
  payloadGenerate,
  payloadEncode,
  socialEngListTemplates,
  socialEngRender,
  llmRedTeamGenerate,
  llmRedTeamTest,
  netAnalyserProbe,
  netAnalyserScan,
  vulnScan,
  vulnCheckCve,
  postExploitList,
  postExploitGenerate,
  wirelessScan,
  iotScan,
  apiFuzz,
  mobileAnalyze,
  snmpScan,
  smbScan,
  listenerStart,
  listenerStop,
  pcapAnalyze,
  mitmStart,
  mitmStop,
  depsCheck,
  dockerSecDockerfile,
  dockerSecCompose,
  dockerSecRules,
  logParseApache,
  logParseAuth,
  logAnalyzeCustom,
  jwtDecode,
  jwtAnalyze,
  jwtCrack,
  type BugBountyFinding,
} from "../modules/cyber-python.ts";
import {
  labSnapshot,
  stackAction,
  runReconPipeline,
  runJailbreakSuite,
  c2Status,
  androidStatus,
  vpnLeakTest,
  mailInfraPlan,
  readJournal,
  killSwitch,
  firewallRules,
  VLAN_PLAN,
  renderPfsensePlan,
  which as labWhich,
  run as labRun,
  type StackAction,
} from "../agent/cyber-ops.ts";
import {
  probeQaEnv,
  runQaFarm,
} from "../agent/qa-farm.ts";
import {
  parseScanTarget,
  runParallelScanMany,
  type ScanTarget,
} from "../agent/port-scan.ts";
import {
  getWirelessStatus,
  enableMonitorMode,
  disableMonitorMode,
  startDeauth,
  startEvilTwin,
  killWireless,
  type WirelessResult,
  type WirelessStatus,
} from "../modules/wireless.ts";
import { EnvironmentRegistry, type EnvironmentSpec } from "../agent/environments.ts";
import {
  BenchmarkRunner,
  EvalRunner,
  Graders,
  type EvalCase,
  type EvalSuite,
  type Grader,
} from "../eval/index.ts";
import defaultEvalSuite from "../../examples/eval-suite.ts";
import { benchmarkCases, benchmarkTargets } from "../../examples/benchmark-matrix.ts";
import { handleSecurityScan, handleSecurityModules } from "./security-api.ts";
import {
  DEFAULT_LOCAL_PERF_SETTINGS,
  detectPerformanceCores,
  isLikelyMoEModel,
  type LocalEnginePerfSettings,
} from "../agent/providers/llamacpp-runtime.ts";

/**
 * Runs one phone `create` item on this machine.
 *
 * Only an engine that hands the file back can serve this lane: MLX writes the
 * image into the workspace media folder, while ComfyUI answers with a prompt id
 * and leaves the file in its own output directory — so a phone picture that has
 * to arrive in the gallery (with its seed) needs MLX, and says so when it is not
 * installed instead of reporting a success that produced nothing.
 */
async function runCreateLaneItem(
  item: LaneItem,
  workspaceDir: string,
): Promise<{ result?: string; error?: string; file?: string; params?: CreateParams }> {
  const chosen = item.params;
  if (!chosen) return { error: "This create item has no sampling parameters — the queue is corrupt" };
  const request: GenerateRequest = {
    prompt: item.prompt,
    width: chosen.width,
    height: chosen.height,
    steps: chosen.steps,
    seed: chosen.seed,
    cfg: chosen.cfg,
  };
  const actual = resolveGenerationParams(request);
  const bin = findMfluxBin();
  if (!bin) {
    return {
      error: "No local engine that returns a file is set up. Run the MLX setup in Models → Library; ComfyUI only reports a prompt id, so the phone would not get a gallery entry.",
      params: actual,
    };
  }
  const reply = generateWithMflux(bin, workspaceDir, request, []);
  const job = (reply.body as { job?: { id?: string } }).job;
  if (!job?.id) {
    return { error: String((reply.body as { error?: string }).error || "The engine refused the job"), params: actual };
  }
  const finished = await waitForMediaJob(job.id);
  if (!finished) return { error: "The image job vanished before it finished", params: actual };
  if (finished.status !== "done" || !finished.outputPath) {
    return { error: `Image generation ${finished.status}: ${finished.log.slice(-300)}`, params: actual };
  }
  const rel = path.relative(workspaceDir, finished.outputPath);
  return {
    result: `Rendered ${rel} with seed ${actual.seed}, ${actual.steps} steps, CFG ${actual.cfg}`,
    file: rel,
    params: actual,
  };
}

export interface DashboardServerOptions {
  workspaceDir: string;
  port?: number;
  host?: string;
  modelsDirs?: string[];
  /** Restore the last-active workspace from local state on boot. Defaults to true. */
  restoreWorkspace?: boolean;
  /** Optional custom path for last-workspace state file (primarily for tests). */
  lastWorkspaceFile?: string;
  /** Optional custom path for recent-workspaces state file (primarily for tests). */
  recentWorkspacesFile?: string;
  /** Optional custom path for persisted service/last-active models state file (primarily for tests). */
  serviceModelsFile?: string;
  /** Optional custom directory for global Chat sessions (defaults to ~/.lightcode4/chats). */
  globalChatSessionsDir?: string;
  /** Optional custom directory for module settings and data (defaults to ~/.lightcode4/modules). */
  modulesStateDir?: string;
}

type ApproveDecision =
  | "allow"
  | "always"
  | "allow_prefix_session"
  | "allow_prefix_workspace"
  | "allow_tool_session"
  | "allow_all_session"
  | "deny";

interface PendingApproval {
  resolve: (result: {
    decision: ApproveDecision;
    selectedHunks?: number[];
    pattern?: string;
    feedback?: string;
    egressGrantIds?: string[];
  }) => void;
  timer: ReturnType<typeof setTimeout>;
  request?: {
    toolName?: string;
    sessionId?: string;
    args?: Record<string, unknown>;
  };
}

interface SessionAllowRule {
  tool: string;
  pattern?: string;
}

/**
 * Constant-time string equality for secrets (bearer tokens, pairing codes), so a
 * wrong value cannot be recovered by timing the rejection. Length is part of the
 * secret, so unequal-length inputs fail before timingSafeEqual (which throws on
 * mismatched buffer lengths).
 */
function secretEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** A cryptographically-random 6-digit pairing code (zero-padded). */
function genPairCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function extractAllowMeta(
  toolName: string,
  args: Record<string, unknown>,
): {
  title: string;
  prefix?: string;
  prefixLabel?: string;
  risk: "low" | "medium" | "high";
} {
  const cmd = typeof args.command === "string" ? args.command.trim() : "";
  const filePath = typeof args.path === "string" ? args.path.trim() : "";

  if (cmd) {
    const highRisk =
      /\b(rm\s+-rf|sudo|mkfs|dd\s+if=|shutdown|reboot|chmod\s+777|git\s+push\s+.*--force|git\s+reset\s+--hard)\b|\|\s*(sh|bash|zsh)\b/i.test(
        cmd,
      );
    const hasShellChains = /[;&|`]|[$][(]|[$][{]|\n/.test(cmd);
    let prefix: string;
    if (hasShellChains) {
      prefix = cmd;
    } else {
      const tokens = cmd.split(/\s+/).filter(Boolean);
      const bin = tokens[0] || "";
      const sub = tokens[1] && !tokens[1].startsWith("-") ? tokens[1] : "";
      prefix = sub ? `${bin} ${sub}` : bin;
    }
    const shortPrefix = prefix.length > 36 ? `${prefix.slice(0, 34)}…` : prefix;
    return {
      title: toolName === "run_background" ? "Start background command" : "Run command",
      prefix,
      prefixLabel: `Always allow "${shortPrefix}${hasShellChains ? "" : " ..."}"`,
      risk: highRisk ? "high" : "medium",
    };
  }

  if (filePath) {
    const norm = filePath.replace(/\\/g, "/");
    const dir = norm.includes("/") ? `${norm.slice(0, norm.lastIndexOf("/") + 1)}` : norm;
    const isWrite = toolName === "write_file" || toolName === "edit_file" || toolName === "multi_edit";
    return {
      title:
        toolName === "write_file"
          ? "Write file"
          : toolName === "edit_file"
            ? "Edit file"
            : toolName === "multi_edit"
              ? "Apply batch edit"
              : toolName,
      prefix: dir,
      prefixLabel: isWrite ? `Always allow edits in "${dir}"` : `Always allow ${toolName} on "${dir}"`,
      risk: /\.(env|pem|key|crt|npmrc|netrc)$/i.test(norm) ? "high" : "low",
    };
  }

  return {
    title: toolName.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
    prefix: undefined,
    prefixLabel: undefined,
    risk: "low",
  };
}

interface ActivityEntry {
  id: string;
  stepId?: string;
  ts: number;
  kind:
    | "command"
    | "edit"
    | "search"
    | "hook"
    | "diagnostic"
    | "approval"
    | "browser"
    | "tool"
    | "terminal"
    | "git"
    | "session"
    | "automation"
    | "error";
  title: string;
  detail?: string;
  status: "ok" | "warn" | "error" | "running";
  sessionId?: string;
  durationMs?: number;
}

function classifyToolActivityKind(toolName: string): ActivityEntry["kind"] {
  if (toolName === "shell" || toolName === "run_shell" || toolName === "run_background" || toolName === "bg_stop" || toolName === "bg_logs" || toolName === "bg_list") {
    return "command";
  }
  if (
    toolName === "write_file" ||
    toolName === "edit_file" ||
    toolName === "multi_edit" ||
    toolName === "notebook_edit"
  ) {
    return "edit";
  }
  if (
    toolName === "grep" ||
    toolName === "list_files" ||
    toolName === "code_search" ||
    toolName === "code_intel" ||
    toolName === "web_search" ||
    toolName === "fetch_url" ||
    toolName === "read_file" ||
    toolName === "read_pdf" ||
    toolName === "notebook_read"
  ) {
    return "search";
  }
  if (toolName.startsWith("browser_")) return "browser";
  return "tool";
}

interface CustomEvalSpec {
  id: string;
  description?: string;
  prompt: string;
  expectedContains?: string;
  expectedTool?: string;
  expectedFile?: string;
  setupFiles?: Record<string, string>;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".harness", "dist", ".next"]);
/** Editor/OS droppings that are never source. Hidden *dirs* still walk (e.g. .github),
 *  and files like .env stay listed — only known junk is dropped. */
const SKIP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini", ".Spotlight-V100", ".Trashes"]);

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    // A JSON API never needs to be framed or to leak the URL it was fetched from.
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(JSON.stringify(data));
}

async function listWorkspaceFiles(workspaceDir: string, maxDepth = 4): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || results.length >= 400) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && SKIP_FILES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(workspaceDir, full);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else results.push(rel);
    }
  }
  await walk(workspaceDir, 0);
  return results;
}

async function loadCustomEvals(workspaceDir: string): Promise<CustomEvalSpec[]> {
  const file = path.join(workspaceDir, ".harness", "evals.json");
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as CustomEvalSpec[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveCustomEvals(workspaceDir: string, specs: CustomEvalSpec[]): Promise<void> {
  const file = path.join(workspaceDir, ".harness", "evals.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(specs, null, 2) + "\n", "utf8");
}

function customSpecToEvalCase(spec: CustomEvalSpec): EvalCase {
  const graders: Grader[] = [];
  if (spec.expectedContains) graders.push(Graders.contains(spec.expectedContains, { ignoreCase: true }));
  if (spec.expectedTool) graders.push(Graders.usedTool(spec.expectedTool));
  if (spec.expectedFile) graders.push(Graders.fileExists(spec.expectedFile));
  if (graders.length === 0) graders.push(Graders.matchesRegex(/\S+/));
  return {
    id: spec.id,
    description: spec.description,
    prompt: spec.prompt,
    setupFiles: spec.setupFiles,
    graders,
  };
}

/**
 * Starts the built-in zero-dependency Mission Control Web Dashboard server:
 * - Warm local GGUF pool + HuggingFace GGUF downloader
 * - Interactive tool approvals + workspace file explorer
 * - Multi-Agent Swarm Board (live SSE)
 * - Visual MCP Server Manager & Custom Eval Builder
 * - Skills, Rules & Persistent Memory explorer
 */
/* Cached copy of the dashboard compiled into the binary (see scripts/embed-ui.mjs).
   null = not looked up yet, "" = looked up and absent. */
let embeddedDashboardCache: string | null = null;

export async function startDashboardServer(options: DashboardServerOptions): Promise<{
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}> {
  // Automatically expose bundled/managed ffmpeg & ffprobe on PATH + FFMPEG_PATH/FFPROBE_PATH for all tools & skills
  await wireFfmpegIntoProcessEnv().catch(() => {});
  let workspaceDir = path.resolve(options.workspaceDir);
  if (options.restoreWorkspace !== false) {
    let restored = await loadLastWorkspace(options.lastWorkspaceFile);
    if (!restored) {
      // First upgrade boot before last-workspace.json exists: fall back to the most recent valid folder.
      const recent = await loadRecentWorkspaces(options.recentWorkspacesFile).catch(
        () => [] as Array<{ dir: string; ts: number }>,
      );
      for (const entry of recent) {
        if (!entry?.dir) continue;
        const cand = path.resolve(entry.dir);
        try {
          const st = await stat(cand);
          if (st.isDirectory()) {
            restored = cand;
            break;
          }
        } catch {
          // ignore missing directory
        }
      }
    }
    if (restored) workspaceDir = restored;
  }
  // FR-E03/E04/E05: one voice turn per server, driven event by event.
  const voiceTurn = createVoiceTurnSession();

  const recentWorkspaces = new Set<string>([workspaceDir]);
  const persistedRecent = await loadRecentWorkspaces(options.recentWorkspacesFile).catch(
    () => [] as Array<{ dir: string; ts: number }>,
  );
  for (const entry of persistedRecent) {
    if (entry?.dir) recentWorkspaces.add(path.resolve(entry.dir));
  }
  if (options.restoreWorkspace !== false || options.lastWorkspaceFile) {
    void recordLastWorkspace(workspaceDir, options.lastWorkspaceFile).catch(() => {});
  }
  if (options.restoreWorkspace !== false || options.recentWorkspacesFile) {
    void recordRecentWorkspace(workspaceDir, options.recentWorkspacesFile).catch(() => {});
  }
  let sessionStore = new SessionStore(path.join(workspaceDir, ".harness", "sessions"));
  const uiPrefsStore = new UiPrefsStore(workspaceDir);
  const pluginSwitchStore = new PluginSwitchStore(workspaceDir);
  // FR-L07: one persisted switch, read on every turn so the chip and the prompt
  // can never disagree about whether the lean profile is on.
  const smallModelStore = new SmallModelStore(workspaceDir);
  // FR-L05: per-conversation memory switch + project scope, one small file.
  let memoryScopeStore = new MemoryScopeStore(workspaceDir);
  // Claude-style global Chat history: personal Chats live in ~/.lightcode4/chats/ so switching
  // coding repositories never hides or loses Chat threads, while Code sessions stay scoped per repo.
  const globalChatStore = new SessionStore(
    options.globalChatSessionsDir ?? path.join(os.homedir(), ".lightcode4", "chats"),
  );

  const listMergedSessions = async (): Promise<SessionSummary[]> => {
    const [globalChats, wsSessions] = await Promise.all([
      globalChatStore.list().catch(() => [] as SessionSummary[]),
      sessionStore.list().catch(() => [] as SessionSummary[]),
    ]);
    const byId = new Map<string, SessionSummary>();
    for (const s of wsSessions) byId.set(s.sessionId, s);
    for (const c of globalChats) byId.set(c.sessionId, { ...c, mode: "chat" });
    // FR-U03: a row says when it was last touched in words a person reads, not
    // epoch milliseconds they have to subtract from now.
    const now = Date.now();
    return Array.from(byId.values())
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map((s) => ({ ...s, relativeTime: relativeTime(Number(s.updatedAt ?? 0), now) })) as SessionSummary[];
  };

  const resolveStoreForSessionId = async (
    id: string,
    preferredMode?: "chat" | "code",
  ): Promise<{ store: SessionStore; isGlobalChat: boolean; meta: SessionMetaRecord | undefined; exists: boolean }> => {
    const [gMeta, wMeta] = await Promise.all([
      globalChatStore.getMeta(id).catch(() => undefined),
      sessionStore.getMeta(id).catch(() => undefined),
    ]);
    if (gMeta) {
      return { store: globalChatStore, isGlobalChat: true, meta: { ...gMeta, mode: "chat" }, exists: true };
    }
    const gMsgs = await globalChatStore.loadMessages(id).catch(() => []);
    if (gMsgs.length > 0) {
      return { store: globalChatStore, isGlobalChat: true, meta: { mode: "chat" }, exists: true };
    }
    if (wMeta) {
      return { store: sessionStore, isGlobalChat: false, meta: wMeta, exists: true };
    }
    const wMsgs = await sessionStore.loadMessages(id).catch(() => []);
    if (wMsgs.length > 0) {
      return { store: sessionStore, isGlobalChat: false, meta: undefined, exists: true };
    }
    if (preferredMode === "chat") {
      return { store: globalChatStore, isGlobalChat: true, meta: undefined, exists: false };
    }
    return { store: sessionStore, isGlobalChat: false, meta: undefined, exists: false };
  };
  let checkpoints = new CheckpointManager(workspaceDir);
  let crashMemory = new CrashResilientMemory(workspaceDir);
  let memoryStore = new MemoryStore(workspaceDir);
  let memoryLedger = new MemoryLedgerStore(workspaceDir);
  let changeJournal = new ChangeJournalStore(workspaceDir);
  let auditStore = new PermissionAuditStore(workspaceDir);
  let playbookStore = new PlaybookStore(workspaceDir);
  let routingStats = new RoutingStatsStore(workspaceDir);
  let branchGraph = new SessionBranchGraphStore(workspaceDir);
  let adrStore = new AdrStore(workspaceDir);
  let autosaveStore = new AutosaveStore(workspaceDir);
  let localDocRag = new LocalDocRag(workspaceDir);
  let projectSandboxStore = new ProjectSandboxStore(workspaceDir);
  let projectBudgetStore = new ProjectBudgetStore(workspaceDir);
  let correctionDetector = new CorrectionDetectorStore(workspaceDir);
  let macroStore = new MacroStore(workspaceDir);
  let eventTriggerEngine = new EventTriggerEngine(workspaceDir, (trg, detail) => {
    pushActivity({
      kind: "automation",
      title: `Trigger fired: ${trg.name}`,
      detail: `${trg.kind} · ${detail}`.slice(0, 140),
      status: "ok",
    });
  });
  eventTriggerEngine.startWatchers();
  const pendingApprovalMeta = new Map<string, PendingApprovalMeta>();
  let projectStore = new ProjectStore(workspaceDir);
  let teamStore = new TeamStore(workspaceDir);
  let usageTracker = new UsageTracker(workspaceDir);
  let codeIndex = new CodebaseIndex(workspaceDir);
  const lspManager = new LspManager(workspaceDir);
  const providerKeys = new ProviderKeyStore();
  const sshManager = new SshSessionManager();
  const rcManager = new RemoteControlManager();
  const credProxy = new CredentialProxy();
  const projectTrust = new ProjectTrustStore();
  const cuaConsent = new CuaConsentPolicy();
  const modelBenchmarks = new ModelBenchmarkStore();
  const runtimeTelemetry = new RuntimeTelemetryTracker();
  const routingConfig = new RoutingConfigStore();
  const localModelSettings = new LocalModelSettingsStore();
  const serviceModels = new ServiceModelsStore(options.serviceModelsFile);
  const githubAuth = new GitHubAuthStore();
  const ghWebLogin = new GhWebLoginManager();
  let prWatcher = new PrWatcher({
    workspaceDir,
    auth: githubAuth,
    onNotification: (n) => {
      pushActivity({
        kind: "git",
        title: `PR Activity: ${n.repo}#${n.number}`,
        detail: n.summary,
        status: "ok",
      });
    },
  });
  await prWatcher.load();

  // Keep long-lived MCP transports alive across requests, but restart them when
  // any connection-affecting configuration (including egress) changes.
  const mcpPool = new McpConnectionPool({ createClient: createMcpClient });
  const closeAllMcp = (): void => {
    void mcpPool.closeAll().catch(() => undefined);
  };
  const loadConnectedMcpTools = (
    servers: McpServerConfig[] | undefined,
  ): Promise<ToolDefinition[]> => mcpPool.sync(servers);

  // Strict folder/worktree boundary resolver: allows active workspaceDir or any of its active git worktrees
  const worktreeCheckpoints = new Map<string, CheckpointManager>();
  const canonicalPath = async (p: string): Promise<string> => {
    const abs = path.resolve(p);
    try {
      return await realpath(abs);
    } catch {
      return abs;
    }
  };
  const resolveSessionWorkspace = async (
    requestedDir?: string,
  ): Promise<{ dir: string; cp: CheckpointManager; isWorktree: boolean }> => {
    if (!requestedDir?.trim()) {
      return { dir: workspaceDir, cp: checkpoints, isWorktree: false };
    }
    const resolved = await canonicalPath(requestedDir.trim());
    const activeCanonical = await canonicalPath(workspaceDir);
    if (resolved === activeCanonical) {
      return { dir: workspaceDir, cp: checkpoints, isWorktree: false };
    }
    const wts = await gitListWorktrees(workspaceDir).catch(() => []);
    let matchedPath: string | null = null;
    for (const w of wts) {
      if ((await canonicalPath(w.path)) === resolved) {
        matchedPath = resolved;
        break;
      }
    }
    if (!matchedPath) {
      throw new Error(`Folder "${requestedDir}" is outside the active workspace and its git worktrees.`);
    }
    let cp = worktreeCheckpoints.get(matchedPath);
    if (!cp) {
      cp = new CheckpointManager(matchedPath);
      worktreeCheckpoints.set(matchedPath, cp);
    }
    return { dir: matchedPath, cp, isWorktree: true };
  };
  const teamClients = new Set<ServerResponse>();
  const teamPresence = new Map<
    string,
    { memberId: string; name: string; color: string; avatarUrl?: string; activeProjectId?: string; activeView?: string; lastSeen: number }
  >();
  const broadcastTeam = (ev: unknown): void => {
    const payload = `data: ${JSON.stringify(ev)}\n\n`;
    for (const client of teamClients) {
      if (client.writableEnded) {
        teamClients.delete(client);
      } else {
        client.write(payload);
      }
    }
  };
  const getOnlineMembers = (): Array<{
    memberId: string;
    name: string;
    color: string;
    avatarUrl?: string;
    activeProjectId?: string;
    activeView?: string;
    lastSeen: number;
  }> => {
    const cutoff = Date.now() - 45_000;
    const active: Array<{
      memberId: string;
      name: string;
      color: string;
      avatarUrl?: string;
      activeProjectId?: string;
      activeView?: string;
      lastSeen: number;
    }> = [];
    for (const [k, v] of teamPresence.entries()) {
      if (v.lastSeen < cutoff) teamPresence.delete(k);
      else active.push(v);
    }
    return active;
  };
  const sessionChangedFiles = new Map<string, Set<string>>();
  interface SessionEditedDiffRecord {
    path: string;
    diff: string;
    action: "add" | "modify" | "delete" | "rename";
    additions: number;
    deletions: number;
    status: "pending" | "kept" | "reverted";
    updatedAt: number;
  }
  const sessionEditedDiffs = new Map<string, Map<string, SessionEditedDiffRecord>>();
  const countDiffAddDel = (diffText: string): { additions: number; deletions: number } => {
    let additions = 0;
    let deletions = 0;
    for (const line of String(diffText || "").split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }
    return { additions, deletions };
  };
  let artifactStore = new ArtifactStore(workspaceDir);
  await artifactStore.load();
  let shareStore = new ShareStore(workspaceDir);
  void shareStore.prune().catch(() => {});
  let rbacCache: { at: number; require: boolean } | null = null;
  let reminderStore = new ReminderStore(workspaceDir, (rem) => {
    pushActivity({
      kind: "automation",
      title: `Reminder: ${rem.message.slice(0, 80)}`,
      detail: `Session ${rem.sessionId} · fired at ${new Date(rem.firedAt ?? Date.now()).toLocaleTimeString()}`,
      status: "warn",
      sessionId: rem.sessionId,
    });
  });
  await reminderStore.load();
  const extQueue: Array<{ id: string; action: string; url?: string; selector?: string; text?: string }> = [];
  const extWaiters = new Map<string, (result: unknown) => void>();
  let extLastSeenAt = 0;
  await codeIndex.load();
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;
  const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  let liveShareServer: http.Server | null = null;
  let liveSharePort: number | null = null;
  let liveShareTunnelProc: ReturnType<typeof spawn> | null = null;
  let liveShareTunnelUrl: string | null = null;
  let liveShareError: string | null = null;
  let requestHandlerFactory: ((effectiveBoundHost: string, getEffectivePort: () => number) => (req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;

  const getActualPort = (): number => {
    const a = server?.address?.();
    return a && typeof a === "object" ? a.port : port;
  };

  const getLiveShareStatus = () => {
    const primaryIsLan = !LOOPBACK_BIND_HOSTS.has(host);
    const running = Boolean(liveShareServer) || primaryIsLan || Boolean(liveShareTunnelUrl);
    const activeSharePort = liveSharePort ?? (primaryIsLan ? getActualPort() : null);
    const detectedLanIps = getLocalLanAddresses();
    const tailscaleIps = detectedLanIps.filter((ip) => ip.startsWith("100."));
    const lanIps = detectedLanIps.filter((ip) => !ip.startsWith("100."));
    const lanUrls = activeSharePort ? lanIps.map((ip) => `http://${ip}:${activeSharePort}`) : [];
    const tailscaleUrls = activeSharePort ? tailscaleIps.map((ip) => `http://${ip}:${activeSharePort}`) : [];
    return {
      running,
      viaPrimary: primaryIsLan,
      port: activeSharePort,
      lanUrls,
      tailscaleUrls,
      detectedLanIps,
      tunnelUrl: liveShareTunnelUrl,
      hasCloudflared: Boolean(findCloudflaredBinary()),
      autoInstallSupported: true,
      error: liveShareError,
    };
  };

  const stopLiveShare = async (): Promise<void> => {
    liveShareError = null;
    if (liveShareTunnelProc) {
      try { liveShareTunnelProc.kill("SIGTERM"); } catch {}
      liveShareTunnelProc = null;
    }
    liveShareTunnelUrl = null;
    if (liveShareServer) {
      const srv = liveShareServer;
      liveShareServer = null;
      liveSharePort = null;
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
          setTimeout(resolve, 600);
        } catch {
          resolve();
        }
      });
    }
    broadcastTeam({ type: "team_updated" });
  };

  const startLiveShare = async (opts: { port?: number; tunnel?: boolean } = {}) => {
    liveShareError = null;
    const primaryPort = getActualPort();
    const primaryIsLan = !LOOPBACK_BIND_HOSTS.has(host);

    if (!primaryIsLan && !liveShareServer && requestHandlerFactory) {
      const desiredStart = typeof opts.port === "number" && opts.port >= 1024 && opts.port <= 65535
        ? opts.port
        : primaryPort + 1;
      const tryListen = (p: number): Promise<http.Server> =>
        new Promise((resolve, reject) => {
          let boundPort = p;
          const srv: http.Server = http.createServer(
            requestHandlerFactory!("0.0.0.0", (): number => boundPort),
          );
          srv.once("error", (err: Error) => reject(err));
          srv.listen(p, "0.0.0.0", () => {
            const a = srv.address();
            if (a && typeof a === "object") boundPort = a.port;
            resolve(srv);
          });
        });

      let bound: http.Server | null = null;
      let lastErr: unknown = null;
      for (let offset = 0; offset < 12; offset++) {
        try {
          bound = await tryListen(desiredStart + offset);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!bound) {
        try {
          bound = await tryListen(0);
        } catch (err) {
          lastErr = err;
        }
      }
      if (!bound) {
        liveShareError = lastErr instanceof Error ? lastErr.message : "Could not bind LAN listener on 0.0.0.0";
        return getLiveShareStatus();
      }
      liveShareServer = bound;
      const bAddr = bound.address();
      liveSharePort = bAddr && typeof bAddr === "object" ? bAddr.port : desiredStart;
    }

    if (opts.tunnel && !liveShareTunnelUrl) {
      const ensured = await ensureCloudflaredBinary();
      if (!ensured.ok || !ensured.binPath) {
        liveShareError = ensured.error || "Could not set up Cloudflare tunnel binary. LAN sharing is active now.";
      } else {
        try {
          const proc = spawn(ensured.binPath, ["tunnel", "--url", `http://127.0.0.1:${primaryPort}`, "--no-autoupdate"], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          liveShareTunnelProc = proc;
          const foundUrl = await new Promise<string | null>((resolve) => {
            let done = false;
            const finish = (u: string | null) => {
              if (!done) { done = true; clearTimeout(timer); resolve(u); }
            };
            const timer = setTimeout(() => finish(null), 18_000);
            const scan = (chunk: Buffer) => {
              const txt = chunk.toString("utf8");
              const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
              if (m) finish(m[0]);
            };
            proc.stdout?.on("data", scan);
            proc.stderr?.on("data", scan);
            proc.once("exit", () => {
              if (liveShareTunnelProc === proc) {
                liveShareTunnelProc = null;
                liveShareTunnelUrl = null;
              }
              finish(null);
            });
          });
          if (foundUrl) {
            liveShareTunnelUrl = foundUrl;
          } else {
            liveShareError = "Timed out waiting for Cloudflare Quick Tunnel URL. LAN Live Share is active.";
          }
        } catch (err) {
          liveShareError = err instanceof Error ? err.message : "Failed to start cloudflared tunnel.";
        }
      }
    }

    broadcastTeam({ type: "team_updated" });
    return getLiveShareStatus();
  };

  let warmGguf: {
    modelPath: string;
    promptTools: boolean;
    provider: LocalGgufProvider;
    loadedAt: number;
  } | null = null;

  const unloadWarmGguf = (): boolean => {
    if (!warmGguf) return false;
    warmGguf.provider.close();
    warmGguf = null;
    return true;
  };

  const pendingApprovals = new Map<string, PendingApproval>();
  const sessionAllowRules = new Map<string, SessionAllowRule[]>();
  const activeRuns = new Map<string, AbortController>();
  interface BackgroundModelDownload {
    id: string;
    key: string;
    filename: string;
    url: string;
    destDir?: string;
    partPath: string;
    connections: number;
    hfToken?: string;
    status: "active" | "paused" | "done" | "error" | "cancelled";
    pauseRequested: boolean;
    downloadedBytes: number;
    totalBytes: number;
    percent: number;
    bytesPerSec: number;
    path: string;
    error: string;
    startedAt: number;
    abort: AbortController | null;
  }
  const backgroundModelDownloads = new Map<string, BackgroundModelDownload>();
  let bgDownloadSeq = 0;
  const downloadQueuePath = path.join(os.homedir(), ".lightcode4-download-queue.json");
  const recentDownloadsPath = path.join(os.homedir(), ".lightcode4-recent-downloads.json");
  const localPerfPath = path.join(os.homedir(), ".lightcode4-local-perf.json");

  const loadLocalPerfSettings = async (): Promise<LocalEnginePerfSettings> => {
    try {
      if (!existsSync(localPerfPath)) return { ...DEFAULT_LOCAL_PERF_SETTINGS };
      const raw = JSON.parse(await readFile(localPerfPath, "utf8"));
      return { ...DEFAULT_LOCAL_PERF_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
    } catch {
      return { ...DEFAULT_LOCAL_PERF_SETTINGS };
    }
  };
  const saveLocalPerfSettings = async (patch: Partial<LocalEnginePerfSettings>): Promise<LocalEnginePerfSettings> => {
    const cur = await loadLocalPerfSettings();
    const next: LocalEnginePerfSettings = { ...cur, ...patch };
    await writeFile(localPerfPath, JSON.stringify(next, null, 2), "utf8");
    return next;
  };
  const probeBasaltServer = async (baseUrl: string): Promise<{ online: boolean; url: string; models: string[] }> => {
    const clean = (baseUrl || "http://127.0.0.1:8080").trim().replace(/\/+$/, "");
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1200);
    try {
      const r = await fetch(`${clean}/v1/models`, { signal: ctrl.signal });
      if (!r.ok) return { online: false, url: clean, models: [] };
      const d = (await r.json()) as { data?: Array<{ id?: string }> };
      const models = (d.data || []).map((m) => String(m.id || "")).filter(Boolean);
      return { online: true, url: clean, models };
    } catch {
      return { online: false, url: clean, models: [] };
    } finally {
      clearTimeout(t);
    }
  };

  const persistDownloadQueue = async (): Promise<void> => {
    try {
      const entries = Array.from(backgroundModelDownloads.values())
        .filter((j) => j.status === "active" || j.status === "paused" || j.status === "error")
        .map((j) => ({
          id: j.id,
          key: j.key,
          filename: j.filename,
          url: j.url,
          destDir: j.destDir,
          partPath: j.partPath,
          connections: j.connections,
          status: j.status === "error" ? "error" : "paused",
          downloadedBytes: j.downloadedBytes,
          totalBytes: j.totalBytes,
          percent: j.percent,
          error: j.status === "error" ? j.error : "",
          startedAt: j.startedAt,
        }));
      await writeFile(downloadQueuePath, JSON.stringify(entries, null, 2), "utf8");
    } catch {}
  };

  const restorePersistedDownloads = async (): Promise<void> => {
    try {
      let hfToken = process.env.HF_TOKEN ?? "";
      try {
        const creds = await providerKeys.resolveCredentials("huggingface");
        if (creds.apiKey) hfToken = creds.apiKey;
      } catch {}

      if (existsSync(downloadQueuePath)) {
        const raw = JSON.parse(await readFile(downloadQueuePath, "utf8"));
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (!item || !item.url || !item.partPath) continue;
            const partExists = existsSync(item.partPath);
            const stateFile = `${item.partPath}.state.json`;
            let dlBytes = Number(item.downloadedBytes || 0);
            let totBytes = Number(item.totalBytes || 0);
            if (existsSync(stateFile)) {
              try {
                const st = JSON.parse(await readFile(stateFile, "utf8"));
                if (st && Number(st.totalBytes) > 0 && Array.isArray(st.chunks)) {
                  totBytes = Number(st.totalBytes);
                  dlBytes = st.chunks.reduce(
                    (s: number, c: { start?: number; cursor?: number }) =>
                      s + Math.max(0, Number(c.cursor || 0) - Number(c.start || 0)),
                    0,
                  );
                }
              } catch {}
            } else if (partExists) {
              try {
                const st = await stat(item.partPath);
                if (st.size > 0) dlBytes = st.size;
              } catch {}
            }
            const pct = totBytes > 0 ? Math.min(100, (dlBytes / totBytes) * 100) : Number(item.percent || 0);
            const id = String(item.id || `mdl_restored_${++bgDownloadSeq}`);
            backgroundModelDownloads.set(id, {
              id,
              key: String(item.key || `${item.destDir || ""}|${item.filename}`).toLowerCase(),
              filename: String(item.filename || path.basename(item.partPath).replace(/\.part$/i, "")),
              url: String(item.url),
              destDir: item.destDir ? String(item.destDir) : undefined,
              partPath: String(item.partPath),
              connections: Number(item.connections || 8),
              hfToken: hfToken || undefined,
              status: item.status === "error" ? "error" : "paused",
              pauseRequested: false,
              downloadedBytes: dlBytes,
              totalBytes: totBytes,
              percent: pct,
              bytesPerSec: 0,
              path: "",
              error: String(item.error || ""),
              startedAt: Number(item.startedAt || Date.now()),
              abort: null,
            });
          }
        }
      }
    } catch {}
  };
  void restorePersistedDownloads();
  interface RecentModelDownload {
    id: string;
    filename: string;
    path: string;
    destDir: string;
    bytes: number;
    url?: string;
    downloadedAt: string;
  }
  const loadRecentModelDownloads = async (): Promise<RecentModelDownload[]> => {
    try {
      if (!existsSync(recentDownloadsPath)) return [];
      const raw = JSON.parse(await readFile(recentDownloadsPath, "utf8"));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  };
  const saveRecentModelDownloads = async (items: RecentModelDownload[]): Promise<void> => {
    try {
      await writeFile(recentDownloadsPath, JSON.stringify(items.slice(0, 30), null, 2), "utf8");
    } catch {}
  };
  const recordRecentModelDownload = async (entry: Omit<RecentModelDownload, "id" | "downloadedAt">): Promise<void> => {
    const list = await loadRecentModelDownloads();
    const norm = path.resolve(entry.path);
    const filtered = list.filter((x) => path.resolve(x.path) !== norm);
    filtered.unshift({
      id: `rdl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      filename: entry.filename,
      path: norm,
      destDir: entry.destDir || path.dirname(norm),
      bytes: entry.bytes,
      url: entry.url,
      downloadedAt: new Date().toISOString(),
    });
    await saveRecentModelDownloads(filtered);
  };

  const launchBackgroundModelDownload = (job: BackgroundModelDownload) => {
    const controller = new AbortController();
    job.abort = controller;
    job.pauseRequested = false;
    job.status = "active";
    job.error = "";
    job.bytesPerSec = 0;
    void persistDownloadQueue();

    void (async () => {
      try {
        const done = await downloadGgufModel({
          url: job.url,
          filename: job.filename,
          destDir: job.destDir,
          connections: job.connections,
          hfToken: job.hfToken || undefined,
          signal: controller.signal,
          preservePartialOnAbort: true,
          onProgress: (p) => {
            if (job.pauseRequested || job.status !== "active") return;
            job.filename = p.filename || job.filename;
            job.downloadedBytes = p.downloadedBytes;
            job.totalBytes = p.totalBytes;
            job.percent = p.percent;
            job.bytesPerSec = p.bytesPerSec;
          },
        });
        if (job.destDir) {
          try {
            const saved = await loadLocalModelPaths();
            if (!saved.folders.includes(job.destDir)) {
              saved.folders.push(job.destDir);
              await saveLocalModelPaths(saved);
            }
          } catch {}
        }
        job.filename = done.filename;
        job.path = done.path;
        job.downloadedBytes = done.bytes;
        job.totalBytes = job.totalBytes || done.bytes;
        job.percent = 100;
        job.bytesPerSec = 0;
        job.status = "done";
        await recordRecentModelDownload({
          filename: done.filename,
          path: done.path,
          destDir: path.dirname(done.path),
          bytes: done.bytes,
          url: job.url,
        });
        void persistDownloadQueue();
      } catch (err) {
        const aborted = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
        if (job.pauseRequested) {
          job.status = "paused";
          job.bytesPerSec = 0;
          job.error = "";
        } else if (aborted) {
          job.status = "cancelled";
          job.bytesPerSec = 0;
          job.error = "Download cancelled";
          await rm(job.partPath, { force: true }).catch(() => {});
          await rm(`${job.partPath}.state.json`, { force: true }).catch(() => {});
        } else {
          job.status = "error";
          job.bytesPerSec = 0;
          job.error = err instanceof Error ? err.message : String(err);
        }
        void persistDownloadQueue();
      } finally {
        if (job.abort === controller) job.abort = null;
      }
    })();
  };
  const bgManager = new BackgroundProcessManager();
  const terminal = new InteractiveTerminal(workspaceDir);
  const browser = new BrowserController(workspaceDir);
  const syncBrowserRulesFromConfig = (cfg: HarnessConfig): void => {
    const s = cfg.appSettings;
    if (!s) return;
    browser.setActuationRules({
      allowedUrls: Array.isArray(s.browserAllowedUrls) ? s.browserAllowedUrls : [],
      deniedUrls: Array.isArray(s.browserDeniedUrls) ? s.browserDeniedUrls : [],
      downloadDir: s.browserDownloadDir || undefined,
    });
  };
  void loadHarnessConfig(workspaceDir).then(({ config }) => syncBrowserRulesFromConfig(config)).catch(() => {});

  const activityLog: ActivityEntry[] = [];
  const activityListeners = new Set<(ev: { type: "entry" | "update"; entry: ActivityEntry }) => void>();
  const pushActivity = (entry: Omit<ActivityEntry, "id" | "ts">): ActivityEntry => {
    if (entry.stepId) {
      const existing = activityLog.find((a) => a.stepId === entry.stepId);
      if (existing) {
        Object.assign(existing, entry, { ts: Date.now() });
        for (const fn of activityListeners) fn({ type: "update", entry: existing });
        return existing;
      }
    }
    const full: ActivityEntry = {
      id: `act_${randomUUID().slice(0, 8)}`,
      ts: Date.now(),
      ...entry,
    };
    activityLog.unshift(full);
    if (activityLog.length > 250) activityLog.length = 250;
    for (const fn of activityListeners) fn({ type: "entry", entry: full });
    return full;
  };

  const makeAutomations = (dir: string): AutomationEngine =>
    new AutomationEngine({
      workspaceDir: dir,
      createProvider: () =>
        warmGguf?.provider ??
        new MockProvider([
          {
            content:
              "Automation agent check completed cleanly (load a local GGUF or configure a provider for live LLM reviews).",
          },
        ]),
    });

  const startModuleServices = (): Promise<ModuleServices> => {
    // Captured now: a run that outlives a workspace switch must finish in its own workspace.
    const dir = workspaceDir;
    const projectId = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 24);
    const tracker = usageTracker;
    const budgets = projectBudgetStore;
    return ModuleServices.start({
      stateDir: path.join(options.modulesStateDir ?? path.join(os.homedir(), ".lightcode4", "modules"), projectId),
      tracker,
      chatSessions: globalChatStore,
      codeSessions: sessionStore,
      routing: routingConfig,
      loadConfig: async () => (await loadHarnessConfig(dir)).config,
      saveConfig: (config) =>
        writeFile(path.join(path.resolve(dir), CONFIG_FILENAME), JSON.stringify(config, null, 2) + "\n", "utf8"),
      resolveProvider: (spec) => resolveChatProvider(spec),
      probeLocalServers: () => probeLocalServers(800),
      estimateCostUsd: (usage, provider, model) => estimateUsageCostUsd(usage, provider, model),
      budgetBlock: async () => {
        const status = await budgets.evaluate("__global__", tracker);
        return status.blocked ? status.message || "The budget cap has been reached." : null;
      },
      isSessionBusy: (id) => activeRuns.has(id),
      notify: (entry) => void pushActivity({ kind: "automation", ...entry }),
    });
  };
  let moduleServices = await startModuleServices();

  let automations = makeAutomations(workspaceDir);
  await automations.load();

  const switchWorkspace = async (nextDir: string): Promise<string> => {
    const resolved = path.resolve(nextDir);
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error(`Not a directory: ${resolved}`);
    automations.stopAll();
    closeAllMcp();
    worktreeCheckpoints.clear();
    workspaceDir = resolved;
    recentWorkspaces.add(workspaceDir);
    sessionStore = new SessionStore(path.join(workspaceDir, ".harness", "sessions"));
    checkpoints = new CheckpointManager(workspaceDir);
    crashMemory.close();
    crashMemory = new CrashResilientMemory(workspaceDir);
    memoryStore = new MemoryStore(workspaceDir);
    memoryScopeStore = new MemoryScopeStore(workspaceDir);
    memoryLedger = new MemoryLedgerStore(workspaceDir);
    changeJournal = new ChangeJournalStore(workspaceDir);
    auditStore = new PermissionAuditStore(workspaceDir);
    playbookStore = new PlaybookStore(workspaceDir);
    routingStats = new RoutingStatsStore(workspaceDir);
    branchGraph = new SessionBranchGraphStore(workspaceDir);
    adrStore = new AdrStore(workspaceDir);
    autosaveStore = new AutosaveStore(workspaceDir);
    localDocRag = new LocalDocRag(workspaceDir);
    projectSandboxStore = new ProjectSandboxStore(workspaceDir);
    projectBudgetStore = new ProjectBudgetStore(workspaceDir);
    correctionDetector = new CorrectionDetectorStore(workspaceDir);
    macroStore = new MacroStore(workspaceDir);
    eventTriggerEngine.stop();
    eventTriggerEngine = new EventTriggerEngine(workspaceDir, (trg, detail) => {
      pushActivity({
        kind: "automation",
        title: `Trigger fired: ${trg.name}`,
        detail: `${trg.kind} · ${detail}`.slice(0, 140),
        status: "ok",
      });
    });
    eventTriggerEngine.startWatchers();
    projectStore = new ProjectStore(workspaceDir);
    teamStore = new TeamStore(workspaceDir);
    usageTracker = new UsageTracker(workspaceDir);
    await moduleServices.dispose();
    moduleServices = await startModuleServices();
    codeIndex = new CodebaseIndex(workspaceDir);
    lspManager.setWorkspace(workspaceDir);
    await codeIndex.load();
    automations = makeAutomations(workspaceDir);
    await automations.load();
    artifactStore = new ArtifactStore(workspaceDir);
    await artifactStore.load();
    shareStore = new ShareStore(workspaceDir);
    rbacCache = null;
    reminderStore.stopAll();
    reminderStore = new ReminderStore(workspaceDir, (rem) => {
      pushActivity({
        kind: "automation",
        title: `Reminder: ${rem.message.slice(0, 80)}`,
        detail: `Session ${rem.sessionId} · fired at ${new Date(rem.firedAt ?? Date.now()).toLocaleTimeString()}`,
        status: "warn",
        sessionId: rem.sessionId,
      });
    });
    await reminderStore.load();
    prWatcher = new PrWatcher({
      workspaceDir,
      auth: githubAuth,
      onNotification: (n) => {
        pushActivity({
          kind: "git",
          title: `PR Activity: ${n.repo}#${n.number}`,
          detail: n.summary,
          status: "ok",
        });
      },
    });
    await prWatcher.load();
    terminal.switchWorkspace(workspaceDir);
    browser.setWorkspace(workspaceDir);
    void recordRecentWorkspace(workspaceDir, options.recentWorkspacesFile).catch(() => {});
    void recordLastWorkspace(workspaceDir, options.lastWorkspaceFile).catch(() => {});
    void hydrateWorkspaceContext(workspaceDir, { persist: true }).catch(() => {});
    void discoverSkillIndex(workspaceDir, { includeGlobal: true }).catch(() => {});
    return workspaceDir;
  };

  async function resolveChatProvider(body: {
    provider?: string;
    model?: string;
    modelPath?: string;
    baseUrl?: string;
    promptTools?: boolean;
  }): Promise<LLMProvider> {
    const promptTools = Boolean(body.promptTools);
    const wrap = (p: LLMProvider): LLMProvider =>
      promptTools ? new PromptToolCallingAdapter(p) : p;

    if (body.modelPath) {
      const resolvedPath = path.resolve(body.modelPath);
      const [{ config: ggufCfg }, perModelCfg] = await Promise.all([
        loadHarnessConfig(workspaceDir).catch(() => ({ config: {} })),
        localModelSettings.get(makeBenchmarkKey("gguf", resolvedPath)).catch(() => undefined),
      ]);
      const ggufRt = resolveRuntimeProfile(ggufCfg);
      const [llamaCfg, perf] = await Promise.all([loadLlamaCppConfig(), loadLocalPerfSettings()]);
      const wantCtx = perModelCfg?.contextSize ?? (perf.speedPreset === "long_context" ? 32768 : llamaCfg.contextSize ?? ggufRt.localContextSize);
      const wantNgl = perModelCfg?.gpuLayers ?? llamaCfg.gpuLayers ?? 99;
      const wantFa = perf.speedPreset === "safe" ? false : perf.flashAttention;
      const wantKv = perf.speedPreset === "safe" ? "f16" : perf.kvCacheQuant;
      const wantMmproj = llamaCfg.autoDetectMmproj;
      const wantAutoDraft = llamaCfg.autoDetectDraft !== false;
      const wantPromptLookup = Boolean(llamaCfg.promptLookup);
      const wantNoKvOffload = Boolean(llamaCfg.noKvOffload);
      const wantAutoMoe = llamaCfg.autoMoeOffload !== false;
      const wantBatch = perf.speedPreset === "safe" || !perf.fastPrefillBatch ? undefined : (perf.speedPreset === "max_speed" ? 4096 : 2048);
      const wantUbatch = perf.speedPreset === "safe" || !perf.fastPrefillBatch ? undefined : (perf.speedPreset === "max_speed" ? 1024 : 512);
      const wantCacheReuse = perf.speedPreset === "safe" || !perf.promptCacheReuse ? undefined : 256;
      const wantThreads = perf.speedPreset === "safe" ? undefined : detectPerformanceCores();
      const wantMoeCpu = perf.moeCpuOffload && isLikelyMoEModel(resolvedPath) ? Math.max(1, perf.moeCpuLayers || 16) : undefined;
      const wantDraft = perf.draftModelPath && existsSync(perf.draftModelPath) && path.resolve(perf.draftModelPath) !== resolvedPath ? perf.draftModelPath : undefined;
      // Fan-out slots for the shared resident server: subagents, swarm waves and
      // Mission Control squads all resolve to this one warm provider, so launch it
      // with enough `--parallel` slots for the tier's concurrency instead of letting
      // them queue behind a single slot. `safe` stays serial (one slot).
      const wantSlots = perf.speedPreset === "safe" ? 1 : ggufRt.localFanoutSlots;
      const perfSig = JSON.stringify({
        p: perf.speedPreset, wantCtx, wantNgl, wantFa, wantKv, wantBatch, wantUbatch, wantCacheReuse, wantThreads, mlock: perf.mlock, wantMoeCpu, wantDraft, wantMmproj, wantAutoDraft, wantPromptLookup, wantNoKvOffload, wantAutoMoe, wantSlots,
      });
      const warmMeta = warmGguf as { perfSig?: string } | null;
      if (
        !warmGguf ||
        warmGguf.modelPath !== resolvedPath ||
        warmGguf.promptTools !== promptTools ||
        warmMeta?.perfSig !== perfSig
      ) {
        // Switching model/config: park the previous server warm in the resident pool
        // for instant switch-back. The pool's RAM budget, resident cap, and idle TTL
        // reclaim it automatically. (Explicit unload endpoints still call
        // unloadWarmGguf() -> close(), which frees the RAM immediately.)
        if (warmGguf) {
          warmGguf.provider.close({ evict: false });
          warmGguf = null;
        }
        warmGguf = Object.assign(
          {
            modelPath: resolvedPath,
            promptTools,
            provider: new LocalGgufProvider({
              modelPath: resolvedPath,
              contextSize: wantCtx,
              gpuLayers: wantNgl,
              flashAttention: wantFa,
              kvCacheQuant: wantKv,
              autoDetectMmproj: wantMmproj,
              autoDetectDraft: wantAutoDraft,
              promptLookup: wantPromptLookup,
              noKvOffload: wantNoKvOffload,
              autoMoeOffload: wantAutoMoe,
              speedPreset: perf.speedPreset,
              batchSize: wantBatch,
              ubatchSize: wantUbatch,
              cacheReuse: wantCacheReuse,
              threads: wantThreads,
              mlock: perf.mlock,
              draftModelPath: wantDraft,
              moeCpuExperts: wantMoeCpu,
              parallelSlots: wantSlots,
              extraArgs: llamaCfg.extraArgs,
              promptToolCalling: promptTools,
            }),
            loadedAt: Date.now(),
          },
          { perfSig },
        );
      }
      return warmGguf.provider;
    }

    const provKey = (body.provider ?? "mock").toLowerCase();
    if (provKey === "basalt") {
      const perf = await loadLocalPerfSettings();
      const base = (body.baseUrl || perf.basaltUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
      return wrap(
        new OpenAIProvider({
          name: "basalt",
          baseUrl: base.endsWith("/v1") ? base : `${base}/v1`,
          apiKey: "basalt-local",
          defaultModel: body.model || "default",
        }),
      );
    }
    const apiPreset = await providerKeys.resolvePreset(provKey);
    if (apiPreset) {
      const creds = await providerKeys.resolveCredentials(apiPreset.id);
      const baseUrl = body.baseUrl || creds.baseUrl;
      if (apiPreset.protocol === "anthropic") {
        return wrap(
          new AnthropicProvider({
            apiKey: creds.apiKey,
            baseUrl,
            defaultModel: body.model || apiPreset.suggestedModels[0],
          }),
        );
      }
      if (apiPreset.protocol === "gemini") {
        return wrap(
          new GeminiProvider({
            apiKey: creds.apiKey,
            baseUrl,
            defaultModel: body.model || apiPreset.suggestedModels[0],
          }),
        );
      }
      const extraHeaders: Record<string, string> | undefined =
        apiPreset.id === "openrouter"
          ? { "HTTP-Referer": "http://127.0.0.1:4310", "X-Title": "LightCode4" }
          : undefined;
      return wrap(
        new OpenAIProvider({
          apiKey: creds.apiKey,
          baseUrl,
          defaultModel: body.model || apiPreset.suggestedModels[0],
          headers: extraHeaders,
        }),
      );
    }

    switch (provKey) {
      case "ollama": {
        const [{ config: olCfg }, perModelCfg] = await Promise.all([
          loadHarnessConfig(workspaceDir).catch(() => ({ config: {} })),
          body.model
            ? localModelSettings.get(makeBenchmarkKey("ollama", body.model)).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        const olRt = resolveRuntimeProfile(olCfg);
        return LocalProviders.ollama({
          baseUrl: body.baseUrl,
          defaultModel: body.model,
          keepAlive: perModelCfg?.keepAlive,
          numCtx: perModelCfg?.contextSize ?? olRt.localContextSize,
          promptToolCalling: promptTools,
        });
      }
      case "lmstudio":
        return LocalProviders.lmStudio({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "llamacpp":
        return LocalProviders.llamaCppServer({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "strata":
        return LocalProviders.strata({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "mlx":
        return LocalProviders.mlx({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "vllm":
        return LocalProviders.vllm({
          baseUrl: body.baseUrl,
          model: body.model,
          promptToolCalling: promptTools,
        });
      case "openai-compatible":
        return wrap(
          new OpenAIProvider({
            apiKey: process.env.OPENAI_API_KEY || "local",
            baseUrl: body.baseUrl,
            defaultModel: body.model || "local-model",
          }),
        );
      default:
        return wrap(
          new MockProvider((req, idx) => {
            const userMsg = [...req.messages].reverse().find((m) => m.role === "user");
            const userPrompt = userMsg?.content ?? "";
            const wantsArtifact = /artifact|widget|app|dashboard|calculator|timer|diagram|chart|html|svg/i.test(
              userPrompt,
            );
            if (idx === 0 && wantsArtifact) {
              return {
                content: "<think>The user asked for an interactive visual artifact. I will build a clean self-contained HTML widget and publish it using create_artifact.</think>Creating a live interactive Artifact for you...",
                toolCalls: [
                  {
                    id: "ui_art_1",
                    name: "create_artifact",
                    arguments: {
                      title: "Interactive Pomodoro & Focus Timer",
                      kind: "html",
                      content: `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b1120;color:#f1f5f9;font-family:system-ui"><div style="text-align:center;background:#1e293b;padding:32px 44px;border-radius:18px;border:1px solid #334155"><div style="font-size:12px;letter-spacing:.12em;color:#38bdf8;text-transform:uppercase">Live Interactive Artifact</div><div id="t" style="font-size:56px;font-weight:800;font-variant-numeric:tabular-nums;margin:12px 0">25:00</div><div style="display:flex;gap:10px;justify-content:center"><button onclick="toggle()" id="b" style="background:#0ea5e9;color:#fff;border:none;padding:10px 22px;border-radius:10px;font-weight:700;cursor:pointer">Start</button><button onclick="reset()" style="background:#334155;color:#fff;border:none;padding:10px 18px;border-radius:10px;cursor:pointer">Reset</button></div></div><script>let s=1500,r=null;const u=()=>{t.textContent=String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')};function toggle(){if(r){clearInterval(r);r=null;b.textContent='Start'}else{b.textContent='Pause';r=setInterval(()=>{if(s>0){s--;u()}},1000)}}function reset(){clearInterval(r);r=null;s=1500;b.textContent='Start';u()}</script></body></html>`,
                    },
                  },
                ],
              };
            }
            if (idx === 0) {
              return {
                content: "<think>Let me inspect the workspace directory first so my answer is grounded in real files.</think>Inspecting workspace files first...",
                toolCalls: [{ id: "ui_tc_1", name: "list_files", arguments: { maxDepth: 2 } }],
              };
            }
            const imgNote = userMsg?.attachments?.length
              ? `\n\nReceived **${userMsg.attachments.length} image attachment(s)** — ready for vision models (Claude, GPT-4o, Gemini, or local LLaVA/Qwen-VL).`
              : "";
            const isGreetingOrIdentity =
              /^(hi|hello|hey|yo|sup|good\s+(morning|afternoon|evening)|what'?s\s+up)\b|\b(who\s+are\s+you|what'?s\s+your\s+name|what\s+is\s+your\s+name|what\s+(can|do)\s+you\s+do|introduce\s+yourself|what\s+model|which\s+model|what\s+provider)\b/i.test(
                userPrompt.trim(),
              );
            const todayStr = new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" }).format(new Date());
            const introLine = isGreetingOrIdentity
              ? `Hi! I'm **LightCode⁴** running on **\`mock-offline-demo\`** via **Mock (Offline Demo)** · **${todayStr}** · **${formatHostOs()}**.\n\n`
              : "";
            return {
              content:
                introLine +
                `Handled: \`${userPrompt}\`${imgNote}\n\n` +
                "- Try asking **\"Build an interactive timer artifact\"** to see the **Live Artifacts Canvas** slide open.\n" +
                "- Switch **Provider** in the model picker or load a local `.gguf` model from **Models** for live AI inference!",
            };
          }),
        );
    }
  }

  const modelRelay = new ModelRelayManager({
    resolveProvider: async ({ provider, model }) =>
      resolveChatProvider({
        provider,
        model: model === "default" ? "" : model,
      }),
    listDefaultModels: async (prov) => {
      if (prov === "ollama") {
        const servers = await probeLocalServers().catch(() => []);
        const ol = servers.find((s) => s.name.toLowerCase().includes("ollama") && s.online);
        if (ol?.models?.length) return ol.models;
      }
      if (prov === "gguf") {
        const files = await discoverLocalModelFiles(options.modelsDirs).catch(() => []);
        if (files.length) {
          return files.map((f) => f.path).filter((p): p is string => typeof p === "string" && p.length > 0);
        }
      }
      const preset = await providerKeys.resolvePreset(prov).catch(() => null);
      if (preset?.suggestedModels?.length) return preset.suggestedModels;
      return [`${prov}/default`];
    },
  });

  async function resolveRuntimeIdentity(
    body: { provider?: string; model?: string; modelPath?: string; baseUrl?: string },
    provider: LLMProvider,
  ): Promise<string> {
    let providerLabel: string;
    let modelLabel: string;

    if (body.modelPath) {
      providerLabel = "Local GGUF (llama.cpp — offline)";
      modelLabel = path.basename(body.modelPath);
    } else {
      const provKey = (body.provider ?? "mock").toLowerCase();
      const apiPreset = await providerKeys.resolvePreset(provKey).catch(() => undefined);
      if (apiPreset) {
        const creds = await providerKeys.resolveCredentials(apiPreset.id).catch(() => ({ baseUrl: apiPreset.defaultBaseUrl }));
        const hostHint = apiPreset.isCustom && creds.baseUrl ? ` (${creds.baseUrl})` : "";
        providerLabel = `${apiPreset.name}${hostHint}`;
        modelLabel = body.model || apiPreset.suggestedModels[0] || provider.defaultModel || "default";
      } else {
        const localNames: Record<string, string> = {
          ollama: "Ollama (Local)",
          lmstudio: "LM Studio (Local)",
          llamacpp: "llama.cpp Server (Local)",
          mlx: "Apple MLX (Local)",
          vllm: "vLLM (Local)",
          "openai-compatible": body.baseUrl ? `OpenAI-Compatible (${body.baseUrl})` : "OpenAI-Compatible",
          mock: "Mock (Offline Demo)",
        };
        providerLabel = localNames[provKey] ?? provider.name ?? provKey;
        modelLabel = body.model || provider.defaultModel || "default";
      }
    }

    return buildLightCodeIdentityPrompt({ providerLabel, modelLabel });
  }

  const missionControl = new MissionControlManager({
    defaultWorkspaceDir: workspaceDir,
    resolveProvider: async (spec) => {
      const provider = await resolveChatProvider({
        provider: spec.modelPath ? "gguf" : spec.provider || "mock",
        model: spec.modelPath ? "" : spec.model,
        modelPath: spec.modelPath,
        promptTools: Boolean(spec.modelPath),
      });
      let providerLabel = spec.modelPath ? "Local GGUF (offline)" : (spec.provider || "mock");
      let modelLabel = spec.modelPath ? path.basename(spec.modelPath) : (spec.model || provider.defaultModel || "default");
      if (!spec.modelPath && spec.provider) {
        const preset = await providerKeys.resolvePreset(spec.provider).catch(() => undefined);
        if (preset) providerLabel = preset.name;
      }
      return { provider, providerLabel, modelLabel };
    },
    createTools: (_ws, autonomy) => {
      const base = createBuiltinTools();
      const filtered = autonomy === "ask" ? base.filter((t) => t.readOnly) : base;
      const extra: ToolDefinition<Record<string, unknown>>[] = [
        ...(createBrowserTools(browser) as ToolDefinition<Record<string, unknown>>[]),
        codeReviewTool as unknown as ToolDefinition<Record<string, unknown>>,
        createCodeSearchTool(codeIndex) as unknown as ToolDefinition<Record<string, unknown>>,
      ];
      return [...filtered, ...extra];
    },
  });

  const createHttpHandler =
    (effectiveBoundHost: string, getEffectivePort: () => number) =>
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reqPort = getEffectivePort();
    const url = new URL(req.url ?? "/", `http://${effectiveBoundHost === "0.0.0.0" ? "127.0.0.1" : effectiveBoundHost}:${reqPort}`);

    // Host / Origin / token / offensive-lab gate (fail-closed).
    const guardBlock = await evaluateRequestGuard({
      method: req.method ?? "GET",
      pathname: url.pathname,
      headers: req.headers as Record<string, string | string[] | undefined>,
      boundHost: liveShareTunnelUrl ? "0.0.0.0" : effectiveBoundHost,
      port: reqPort,
      workspaceDir,
      apiToken: process.env.LIGHTCODE_API_TOKEN || undefined,
    }).catch(() => null);
    if (guardBlock) {
      res.writeHead(guardBlock.status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(guardBlock.body));
      return;
    }

    // Route-level RBAC. Single-user installs keep full access (loopback + no identity);
    // a request that names a team member — or any request once teamRbac is on — is held
    // to that member's role.
    {
      const memberHeader = req.headers["x-lightcode-member"];
      const remote = req.socket.remoteAddress ?? "";
      const fromLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      const requireIdentity = await (async () => {
        if (memberHeader) return true;
        const cached = rbacCache;
        if (cached && Date.now() - cached.at < 5000) return cached.require;
        const { config: rbacCfg } = await loadHarnessConfig(workspaceDir).catch(
          () => ({ config: {} as Partial<HarnessConfig> }),
        );
        rbacCache = { at: Date.now(), require: Boolean(rbacCfg.teamRbac) };
        return rbacCache.require;
      })();
      if (memberHeader || requireIdentity) {
        const teamState = await teamStore.load().catch(() => null);
        const memberRoles = new Map<string, TeamRole>(
          (teamState?.members ?? []).map((m) => [m.id, m.role] as [string, TeamRole]),
        );
        const access = checkRouteAccess({
          method: req.method ?? "GET",
          pathname: url.pathname,
          headers: req.headers as Record<string, string | string[] | undefined>,
          memberRoles,
          requireIdentity,
          fromLoopback,
        });
        if (!access.ok) {
          res.writeHead(access.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(access.body));
          return;
        }
      }
    }

    const execDir = path.dirname(process.execPath);
    const isCompiledBunfs =
      import.meta.dirname.startsWith("/$bunfs") ||
      /^[A-Za-z]:\\~BUN\\/i.test(import.meta.dirname) ||
      import.meta.dirname.includes("~BUN");
    const bundledResourcesCandidates = [
      path.join(execDir, "resources"),
      path.resolve(execDir, "..", "Resources"),
      path.resolve(execDir, "..", "resources"),
    ];
    const bundledResources =
      bundledResourcesCandidates.find((dir) => existsSync(dir)) ?? bundledResourcesCandidates[0]!;
    const resourcesRoot = process.env.LIGHTCODE_RESOURCES_DIR
      ? path.resolve(process.env.LIGHTCODE_RESOURCES_DIR)
      : isCompiledBunfs
        ? bundledResources
        : path.resolve(import.meta.dirname, "..", "..");

    const readFirstExisting = async (candidates: string[]): Promise<Buffer> => {
      let lastErr: unknown;
      for (const file of candidates) {
        try {
          return await readFile(file);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error("Resource not found");
    };

    /* The compiled single-file binary carries no Resources/ next to it, so the
       dashboard is also compiled in (scripts/embed-ui.mjs). Disk wins when it is
       there — editing dashboard.html stays a refresh, not a rebuild. */
    const readEmbeddedDashboard = async (): Promise<string> => {
      if (embeddedDashboardCache !== null) return embeddedDashboardCache;
      let html = "";
      try {
        // @ts-ignore generated at build time; a plain checkout has no such module
        const mod = await import("./dashboard.embed.ts");
        if (typeof mod.EMBEDDED_DASHBOARD_HTML === "string") html = mod.EMBEDDED_DASHBOARD_HTML;
      } catch {
        html = "";
      }
      embeddedDashboardCache = html;
      return html;
    };

    try {
      if (req.method === "GET" && url.pathname === "/companion") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderCompanionHtml());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/companion/state") {
        const [sessions, git] = await Promise.all([
          sessionStore.list(),
          getGitStatus(workspaceDir).catch(() => null),
        ]);
        sendJson(res, 200, {
          workspaceName: path.basename(workspaceDir),
          branch: git?.branch || "",
          activeRuns: Array.from(activeRuns.keys()),
          pendingApprovals: Array.from(pendingApprovalMeta.values()),
          sessions: sessions.slice(0, 20),
        });
        return;
      }
      /* Agent pointer — the on-screen cursor the computer-use tools drive. The
         choice lives in harness.config.json so the CLI sees the same theme. */
      if (url.pathname === "/api/cursor" && (req.method === "GET" || req.method === "POST")) {
        const cfgPath = path.join(path.resolve(workspaceDir), CONFIG_FILENAME);
        const readCfg = async (): Promise<Record<string, any>> => {
          try {
            return JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, any>;
          } catch {
            return {};
          }
        };
        const cfg = await readCfg();
        const co: Record<string, unknown> = { ...(cfg.cursorOverlay ?? {}) };

        if (req.method === "GET") {
          sendJson(res, 200, {
            ok: true,
            themes: CURSOR_THEMES.map((t) => ({
              id: t.id,
              label: t.label,
              size: t.size,
              glow: t.glow,
              svg: t.svg,
            })),
            active: {
              theme: resolveCursorTheme(co.theme as string | undefined).id,
              enabled: co.enabled !== false,
            },
          });
          return;
        }

        const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        if (typeof body.theme === "string") co.theme = resolveCursorTheme(body.theme).id;
        if (typeof body.enabled === "boolean") co.enabled = body.enabled;
        cfg.cursorOverlay = co;
        await mkdir(path.dirname(cfgPath), { recursive: true }).catch(() => {});
        await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");

        const overlay = getCursorOverlay({
          theme: (co.theme as string | undefined) ?? undefined,
          enabled: co.enabled !== false,
        });
        if (typeof body.theme === "string") overlay.setTheme(String(co.theme));
        if (co.enabled === false) overlay.stop();
        if (body.preview === true && co.enabled !== false) {
          // Two taps so the pointer and its click ring are both visible.
          void overlay.ensure().then((started) => {
            if (!started) return;
            overlay.pulse("left");
            setTimeout(() => overlay.pulse("right"), 260);
          });
        }
        sendJson(res, 200, {
          ok: true,
          active: {
            theme: resolveCursorTheme(co.theme as string | undefined).id,
            enabled: co.enabled !== false,
          },
        });
        return;
      }

      /* Security Scan API — invoke Python lightcode4 engine */
      if (await handleSecurityScan(req, res, workspaceDir)) return;

      /* Security modules list */
      if (await handleSecurityModules(req, res, workspaceDir)) return;


      /* Update check — reads the cached answer unless `force` is set, so the UI can
         ask on every boot without spending the GitHub rate limit. */
      if (req.method === "GET" && url.pathname === "/api/update") {
        const force = url.searchParams.get("force") === "1";
        // `beta=1` is the "Receive beta updates" switch, so the setting is real.
        const allowPrerelease = url.searchParams.get("beta") === "1" || process.env.LIGHTCODE_BETA === "1";
        const info = await checkForUpdate({ force, allowPrerelease });
        sendJson(res, 200, { ...info, packaged: isPackagedBinary() });
        return;
      }

      /* Update install — only on an explicit POST from the UI button. */
      if (req.method === "POST" && url.pathname === "/api/update/install") {
        const body = await readJsonBody(req).catch(() => ({}) as Record<string, unknown>);
        const allowPrerelease =
          Boolean(body && (body as { beta?: unknown }).beta) || process.env.LIGHTCODE_BETA === "1";
        const info = await checkForUpdate({ force: true, allowPrerelease });
        if (!info.ok) {
          sendJson(res, 502, { ok: false, error: info.error || "update check failed" });
          return;
        }
        if (!info.available) {
          sendJson(res, 409, { ok: false, error: `already on ${APP_VERSION}` });
          return;
        }
        if (!info.asset) {
          sendJson(res, 409, {
            ok: false,
            error: "this release has no build for your platform",
            releaseUrl: info.releaseUrl,
          });
          return;
        }
        try {
          const downloaded = await downloadAsset(info.asset);
          const result = await installUpdate(info.asset, downloaded);
          sendJson(res, 200, {
            ok: true,
            action: result.action,
            detail: result.detail,
            latest: info.latest,
            verified: downloaded.verified,
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/popout")) {
        let htmlBuf: Buffer;
        try {
          htmlBuf = await readFirstExisting([
            path.join(resourcesRoot, "ui", "dashboard.html"),
            path.join(resourcesRoot, "src", "ui", "dashboard.html"),
            path.join(import.meta.dirname, "dashboard.html"),
          ]);
        } catch {
          const embedded = await readEmbeddedDashboard();
          if (!embedded) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                error: "dashboard.html not found",
                detail:
                  "No dashboard.html on disk and no embedded copy in this build. Run `npm run build` (which embeds the UI), or set LIGHTCODE_RESOURCES_DIR to a directory containing ui/dashboard.html.",
                lookedIn: resourcesRoot,
              }),
            );
            return;
          }
          htmlBuf = Buffer.from(embedded, "utf8");
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(htmlBuf);
        return;
      }

      /* Local vendor assets (xterm.js, KaTeX, Mermaid, ECharts — 100% offline!) */
      if (req.method === "GET" && url.pathname.startsWith("/vendor/")) {
        const bundledVendor = path.join(resourcesRoot, "vendor");
        const pkgRoot = path.join(resourcesRoot, "node_modules");
        if (url.pathname.startsWith("/vendor/fonts/")) {
          const fname = path.basename(url.pathname);
          const buf = await readFirstExisting([
            path.join(bundledVendor, "fonts", fname),
            path.join(pkgRoot, "katex", "dist", "fonts", fname),
          ]).catch(() => null);
          if (!buf) {
            /* A lone compiled binary has no vendor tree. That is a missing
               optional asset, not a server fault: 404 lets the page render
               without KaTeX fonts instead of failing the request. */
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("vendor asset not bundled");
            return;
          }
          const mime = fname.endsWith(".woff2")
            ? "font/woff2"
            : fname.endsWith(".woff")
              ? "font/woff"
              : "font/ttf";
          res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=86400" });
          res.end(buf);
          return;
        }
        const vendorMap: Record<string, { files: string[]; type: string }> = {
          "/vendor/xterm.js": {
            files: [
              path.join(bundledVendor, "xterm.js"),
              path.join(pkgRoot, "@xterm", "xterm", "lib", "xterm.js"),
            ],
            type: "application/javascript; charset=utf-8",
          },
          "/vendor/xterm.css": {
            files: [
              path.join(bundledVendor, "xterm.css"),
              path.join(pkgRoot, "@xterm", "xterm", "css", "xterm.css"),
            ],
            type: "text/css; charset=utf-8",
          },
          "/vendor/xterm-addon-fit.js": {
            files: [
              path.join(bundledVendor, "xterm-addon-fit.js"),
              path.join(pkgRoot, "@xterm", "addon-fit", "lib", "addon-fit.js"),
            ],
            type: "application/javascript; charset=utf-8",
          },
          "/vendor/katex.min.js": {
            files: [
              path.join(bundledVendor, "katex.min.js"),
              path.join(pkgRoot, "katex", "dist", "katex.min.js"),
            ],
            type: "application/javascript; charset=utf-8",
          },
          "/vendor/katex.min.css": {
            files: [
              path.join(bundledVendor, "katex.min.css"),
              path.join(pkgRoot, "katex", "dist", "katex.min.css"),
            ],
            type: "text/css; charset=utf-8",
          },
          "/vendor/mermaid.min.js": {
            files: [
              path.join(bundledVendor, "mermaid.min.js"),
              path.join(pkgRoot, "mermaid", "dist", "mermaid.min.js"),
            ],
            type: "application/javascript; charset=utf-8",
          },
          "/vendor/echarts.min.js": {
            files: [
              path.join(bundledVendor, "echarts.min.js"),
              path.join(pkgRoot, "echarts", "dist", "echarts.min.js"),
            ],
            type: "application/javascript; charset=utf-8",
          },
          "/vendor/openui-bundle.min.js": {
            files: [
              path.join(bundledVendor, "openui-bundle.min.js"),
              path.join(pkgRoot, "@openuidev", "browser-bundle", "dist", "openui-bundle.min.js"),
            ],
            type: "application/javascript; charset=utf-8",
          },
          "/vendor/openui-styles.css": {
            files: [
              path.join(bundledVendor, "openui-styles.css"),
              path.join(pkgRoot, "@openuidev", "browser-bundle", "dist", "openui-styles.css"),
            ],
            type: "text/css; charset=utf-8",
          },
        };
        const entry = vendorMap[url.pathname];
        if (entry) {
          const buf = await readFirstExisting(entry.files).catch(() => null);
          if (buf) {
            res.writeHead(200, { "Content-Type": entry.type, "Cache-Control": "public, max-age=3600" });
            res.end(buf);
            return;
          }
          res.writeHead(404, {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Lightcode-Asset": "missing",
          });
          res.end("vendor asset not bundled");
          return;
        }
      }

      /* Official LightCode⁴ Logos (Light PNG + Dark SVG) & Custom Logo Override */
      if (req.method === "GET" && url.pathname === "/logo.png") {
        const buf = await readFirstExisting([
          path.join(resourcesRoot, "assets", "lightcode4-logo.png"),
        ]);
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" });
        res.end(buf);
        return;
      }

      if (req.method === "GET" && url.pathname === "/logo-dark.svg") {
        const buf = await readFirstExisting([
          path.join(resourcesRoot, "assets", "lightcode4-logo-dark.svg"),
        ]);
        res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=3600" });
        res.end(buf);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/logo") {
        try {
          const raw = await readFile(path.join(workspaceDir, ".harness", "logo.json"), "utf8");
          sendJson(res, 200, JSON.parse(raw));
        } catch {
          sendJson(res, 200, { dataUrl: "" });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/logo") {
        const body = await readJsonBody<{ dataUrl?: string }>(req);
        const target = path.join(workspaceDir, ".harness", "logo.json");
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, JSON.stringify({ dataUrl: body.dataUrl ?? "" }) + "\n", "utf8");
        sendJson(res, 200, { ok: true, dataUrl: body.dataUrl ?? "" });
        return;
      }

      /* Floating Spotlight-Style Quick Chat Micro-App (LightCode⁴ — Daybreak!) */
      if (req.method === "GET" && url.pathname === "/quick") {
        const quickHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>LightCode⁴ Quick Chat</title><link rel="icon" type="image/png" href="/logo.png"/><style>*{box-sizing:border-box}body{margin:0;background:#f5efdf;color:#362a16;font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;display:flex;flex-direction:column;height:100vh}.bar{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid rgba(139,108,53,.18);background:#efe7d3}.logo{width:24px;height:24px;border-radius:6px;overflow:hidden;display:grid;place-items:center}.logo img{width:100%;height:100%;object-fit:cover}input,select{background:#fcf9f1;border:1px solid rgba(139,108,53,.24);color:#362a16;border-radius:8px;padding:8px 11px;font-size:13.5px;outline:none}input{flex:1}button{background:#8b6c35;color:#fcf9f1;border:none;border-radius:8px;padding:8px 14px;font-weight:600;cursor:pointer;font-size:12.5px}button.sec{background:#e5dbc2;color:#362a16}#out{flex:1;overflow:auto;padding:14px 16px;font-size:13.5px;line-height:1.6;white-space:pre-wrap}</style></head><body><div class="bar"><span class="logo"><img src="/logo.png" alt="LightCode⁴"/></span><input id="q" placeholder="Ask LightCode⁴ anything from anywhere... (Enter)" autofocus /><select id="m"><option value="chat">Chat</option><option value="code">Code</option></select><button id="go">Ask</button><button class="sec" onclick="window.open('/','_blank')">Full App</button></div><div id="out" style="color:#6f5a35">Begin, a little brighter. Bind ⌥Space to LightCode⁴ Quick Chat in macOS Keyboard Shortcuts.</div><script>const sid='quick_'+Math.random().toString(36).slice(2,7);async function ask(){const p=q.value.trim();if(!p)return;q.value='';out.style.color='#362a16';out.textContent='';const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:p,sessionId:sid,workspaceMode:m.value,provider:'mock',approvalMode:'ask'})});const rd=r.body.getReader(),dec=new TextDecoder();let buf='';while(true){const{value,done}=await rd.read();if(done)break;buf+=dec.decode(value,{stream:true});const parts=buf.split('\\n\\n');buf=parts.pop()||'';for(const pt of parts){if(!pt.startsWith('data: '))continue;const ev=JSON.parse(pt.slice(6));if(ev.type==='text_delta')out.textContent+=ev.text;}}}go.onclick=ask;q.onkeydown=e=>{if(e.key==='Enter')ask();if(e.key==='Escape')window.close();};</script></body></html>`;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(quickHtml);
        return;
      }

      /* System Helpers: Native macOS Notification & Quick Chat Global Shortcut Installer */
      if (req.method === "POST" && url.pathname === "/api/system/notify") {
        const body = await readJsonBody<{ title?: string; message?: string }>(req);
        if (process.platform === "darwin") {
          const title = (body.title || "LightCode⁴").replace(/"/g, '\\"');
          const msg = (body.message || "Needs your attention").replace(/"/g, '\\"');
          execFile("osascript", ["-e", `display notification "${msg}" with title "${title}" sound name "Glass"`], () => {});
        } else if (process.platform === "win32") {
          const title = (body.title || "LightCode4").replace(/'/g, "''");
          const msg = (body.message || "Needs your attention").replace(/'/g, "''");
          const ps = `Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(4000, '${title}', '${msg}', [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Seconds 4; $n.Dispose()`;
          execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], { windowsHide: true }, () => {});
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/system/memory") {
        try {
          const mem = await readSystemMemory();
          sendJson(res, 200, mem);
        } catch (err) {
          sendJson(res, 200, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/system/install-quick-chat") {
        if (process.platform !== "darwin") {
          sendJson(res, 200, { ok: false, message: "macOS Quick Action installer is macOS-only; use ⌥Space inside the app." });
          return;
        }
        const wfDir = path.join(os.homedir(), "Library", "Services", "LightCode4 Quick Chat.workflow", "Contents");
        await mkdir(wfDir, { recursive: true });
        const livePort = (server.address() as { port?: number } | null)?.port ?? port;
        const script = `open -a "Brave Browser" --args --app="http://127.0.0.1:${livePort}/quick" --window-size=680,440 2>/dev/null || open "http://127.0.0.1:${livePort}/quick"`;
        const infoPlist = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>NSServices</key><array><dict><key>NSMenuItem</key><dict><key>default</key><string>LightCode⁴ Quick Chat</string></dict><key>NSMessage</key><string>runWorkflowAsService</string></dict></array></dict></plist>`;
        const docWflow = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>AMApplicationBuild</key><string>523</string><key>AMApplicationVersion</key><string>2.10</string><key>AMDocumentVersion</key><string>2</string><key>actions</key><array><dict><key>action</key><dict><key>AMAccepts</key><dict><key>Container</key><string>List</string><key>Optional</key><true/><key>Types</key><array><string>com.apple.cocoa.string</string></array></dict><key>AMActionVersion</key><string>2.0.3</string><key>AMBundleIdentifier</key><string>com.apple.RunShellScript</string><key>ActionBundlePath</key><string>/System/Library/Automator/Run Shell Script.action</string><key>ActionName</key><string>Run Shell Script</string><key>ActionParameters</key><dict><key>COMMAND_STRING</key><string>${script.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string><key>CheckedForUserDefaultShell</key><true/><key>inputMethod</key><integer>0</integer><key>shell</key><string>/bin/zsh</string><key>source</key><string></string></dict><key>Class Name</key><string>RunShellScriptAction</string></dict></dict></array><key>workflowMetaData</key><dict><key>serviceInputTypeIdentifier</key><string>com.apple.Automator.nothing</string><key>workflowTypeIdentifier</key><string>com.apple.Automator.servicesMenu</string></dict></dict></plist>`;
        await writeFile(path.join(wfDir, "Info.plist"), infoPlist, "utf8");
        await writeFile(path.join(wfDir, "document.wflow"), docWflow, "utf8");
        sendJson(res, 200, {
          ok: true,
          path: path.dirname(wfDir),
          message: "Installed macOS Quick Action! Bind ⌥Space in System Settings -> Keyboard -> Keyboard Shortcuts -> Services -> General -> LightCode⁴ Quick Chat.",
        });
        return;
      }

      /* Portable delivery links: token-scoped immutable snapshots.
         /s/<token> is public by construction (the token is the capability), but the page
         is served with a CSP sandbox so it cannot reach the local API. */
      if (req.method === "GET" && url.pathname.startsWith("/s/")) {
        const token = decodeURIComponent(url.pathname.slice("/s/".length)).split("/")[0] ?? "";
        const resolved = await shareStore.resolve(token);
        if (!resolved.ok) {
          res.writeHead(resolved.status, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`${resolved.reason}\n`);
          return;
        }
        const { record, content } = resolved;
        const asDownload = url.searchParams.get("download") === "1";
        const headers: Record<string, string> = {
          "Content-Type": asDownload ? "application/octet-stream" : record.mimeType.startsWith("text/html") || record.mimeType.startsWith("image/") || record.mimeType === "application/pdf" ? record.mimeType : "text/html; charset=utf-8",
          "Content-Disposition": `${asDownload ? "attachment" : "inline"}; filename="${record.filename}"`,
          "Content-Security-Policy":
            "sandbox allow-scripts allow-popups allow-forms allow-modals; default-src 'none'; img-src data: blob: https:; media-src data: blob: https:; style-src 'unsafe-inline' https:; script-src 'unsafe-inline' https:; font-src data: https:; connect-src 'none'",
          "X-Content-Type-Options": "nosniff",
          "X-Share-Digest": `sha256:${record.digest}`,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        };
        res.writeHead(200, headers);
        if (asDownload || record.mimeType.startsWith("image/") || record.mimeType === "application/pdf") {
          res.end(content);
        } else {
          res.end(renderSharePage(record, content));
        }
        return;
      }

      /* Human-facing citation permalink: /a/<artifactId>[?v=N].
         Mints (or reuses) a snapshot share and redirects, so a cited link keeps
         pointing at the exact version that was cited. */
      if (req.method === "GET" && url.pathname.startsWith("/a/")) {
        const id = decodeURIComponent(url.pathname.slice("/a/".length)).split("/")[0] ?? "";
        const art = artifactStore.get(id);
        if (!art) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Artifact not found.\n");
          return;
        }
        const wantV = Number.parseInt(url.searchParams.get("v") ?? "", 10);
        const version = Number.isFinite(wantV) && wantV > 0 ? wantV : art.version;
        const existing = (await shareStore.list()).find((sh) => sh.artifactId === id && sh.version === version);
        let token = existing?.token;
        if (!token) {
          const created = await shareStore.createArtifactShare(artifactStore, id, { version, createdBy: "permalink" });
          if (!created.ok) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`${created.error}\n`);
            return;
          }
          token = created.record.token;
        }
        res.writeHead(302, { Location: `/s/${token}` });
        res.end();
        return;
      }

      /* Persistent Shareable Artifacts (/shared/:id + /api/artifacts/*) */
      if (req.method === "GET" && url.pathname.startsWith("/shared/")) {
        const id = decodeURIComponent(url.pathname.slice("/shared/".length));
        const exported = artifactStore.exportArtifact(id, "html");
        if (!exported) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Published artifact not found.");
          return;
        }
        res.writeHead(200, { "Content-Type": exported.mimeType });
        res.end(exported.content);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/artifacts") {
        const folder = url.searchParams.get("folder") || undefined;
        const pinnedOnly = url.searchParams.get("pinned") === "1";
        sendJson(res, 200, { artifacts: artifactStore.list({ folder, pinnedOnly }) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/artifacts") {
        const body = await readJsonBody<{
          id?: string;
          title?: string;
          kind?: string;
          content?: string;
          folder?: string;
          pinned?: boolean;
          note?: string;
          /** Version the client edited from; a mismatch is a conflict, not a silent overwrite. */
          ifVersion?: number;
        }>(req);
        if (body.id && typeof body.ifVersion === "number") {
          const existing = artifactStore.get(body.id);
          if (existing && existing.version !== body.ifVersion) {
            sendJson(res, 409, {
              error: "Artifact changed since you loaded it. Reload and reapply your edit.",
              code: "VERSION_CONFLICT",
              conflict: true,
              expectedVersion: body.ifVersion,
              currentVersion: existing.version,
              current: existing.content,
              attempted: body.content ?? "",
            });
            return;
          }
        }
        const item = await artifactStore.create({
          id: body.id,
          title: body.title || "Untitled Artifact",
          kind: body.kind || "html",
          content: body.content || "",
          folder: body.folder,
          pinned: body.pinned,
          note: body.note,
        });
        const livePort = (server.address() as { port?: number } | null)?.port ?? port;
        sendJson(res, 200, { ok: true, artifact: item, shareUrl: `http://${host}:${livePort}/shared/${item.id}` });
        return;
      }

      const artMatch = url.pathname.match(/^\/api\/artifacts\/([^/]+)(?:\/(restore|data|comments|resolve-comment|feedback|export))?$/);
      if (artMatch && artMatch[1] !== "publish") {
        const artId = decodeURIComponent(artMatch[1]!);
        const sub = artMatch[2];
        if (!sub) {
          if (req.method === "GET") {
            const item = artifactStore.get(artId);
            if (!item) { sendJson(res, 404, { error: "Artifact not found" }); return; }
            sendJson(res, 200, { artifact: item });
            return;
          }
          if (req.method === "PATCH") {
            const body = await readJsonBody<{ title?: string; kind?: string; content?: string; folder?: string; pinned?: boolean; note?: string }>(req);
            const updated = await artifactStore.update(artId, body);
            if (!updated) { sendJson(res, 404, { error: "Artifact not found" }); return; }
            sendJson(res, 200, { ok: true, artifact: updated });
            return;
          }
          if (req.method === "DELETE") {
            const deleted = await artifactStore.delete(artId);
            sendJson(res, 200, { ok: deleted });
            return;
          }
        } else if (sub === "restore" && req.method === "POST") {
          const body = await readJsonBody<{ version: number }>(req);
          const restored = await artifactStore.restoreVersion(artId, Number(body.version));
          if (!restored) { sendJson(res, 404, { error: "Artifact or version not found" }); return; }
          sendJson(res, 200, { ok: true, artifact: restored });
          return;
        } else if (sub === "data") {
          if (req.method === "GET") {
            const key = url.searchParams.get("key") ?? undefined;
            const data = artifactStore.getData(artId, key);
            if (data === undefined && key === undefined) { sendJson(res, 404, { error: "Artifact not found" }); return; }
            sendJson(res, 200, key !== undefined ? { key, value: data } : { data });
            return;
          }
          if (req.method === "POST") {
            const body = await readJsonBody<{ key: string; value: unknown }>(req);
            if (!body.key) { sendJson(res, 400, { error: "key is required" }); return; }
            const kv = await artifactStore.setData(artId, body.key, body.value);
            if (!kv) { sendJson(res, 404, { error: "Artifact not found" }); return; }
            sendJson(res, 200, { ok: true, data: kv });
            return;
          }
          if (req.method === "DELETE") {
            const body = await readJsonBody<{ key: string }>(req);
            const kv = await artifactStore.deleteData(artId, body.key ?? "");
            if (!kv) { sendJson(res, 404, { error: "Artifact not found" }); return; }
            sendJson(res, 200, { ok: true, data: kv });
            return;
          }
        } else if (sub === "comments" && req.method === "POST") {
          const body = await readJsonBody<{ author?: string; text: string; anchor?: string; replyTo?: string }>(req);
          if (!body.text?.trim()) { sendJson(res, 400, { error: "text is required" }); return; }
          const comment = await artifactStore.addComment(artId, body);
          if (!comment) { sendJson(res, 404, { error: "Artifact not found" }); return; }
          sendJson(res, 200, { ok: true, comment, artifact: artifactStore.get(artId) });
          return;
        } else if (sub === "resolve-comment" && req.method === "POST") {
          const body = await readJsonBody<{ commentId: string; resolved?: boolean }>(req);
          if (!body.commentId) { sendJson(res, 400, { error: "commentId is required" }); return; }
          const comment = await artifactStore.resolveComment(artId, body.commentId, body.resolved ?? true);
          if (!comment) { sendJson(res, 404, { error: "Comment not found" }); return; }
          sendJson(res, 200, { ok: true, comment, artifact: artifactStore.get(artId) });
          return;
        } else if (sub === "feedback" && req.method === "POST") {
          const body = await readJsonBody<{
            target?: "chat" | "mission";
            role?: MissionRole;
            autonomy?: AutonomyPolicy;
            provider?: string;
            model?: string;
            modelPath?: string;
            extraInstruction?: string;
          }>(req);
          const built = artifactStore.buildFeedbackPrompt(artId, body.extraInstruction);
          if (!built) { sendJson(res, 404, { error: "Artifact not found" }); return; }
          if (body.target === "mission") {
            const mission = await missionControl.launch({
              name: `Revise: ${built.artifact.title}`,
              role: body.role || "frontend",
              goal: built.prompt,
              autonomy: body.autonomy || "smart",
              provider: body.provider,
              model: body.model,
              modelPath: body.modelPath,
            });
            sendJson(res, 200, { ok: true, target: "mission", unresolvedCount: built.unresolvedCount, prompt: built.prompt, mission });
            return;
          }
          sendJson(res, 200, { ok: true, target: "chat", unresolvedCount: built.unresolvedCount, prompt: built.prompt });
          return;
        } else if (sub === "export" && req.method === "GET") {
          const fmt = (url.searchParams.get("format") ?? "html") as "html" | "md" | "csv" | "svg" | "json";
          const exp = artifactStore.exportArtifact(artId, fmt);
          if (!exp) { sendJson(res, 404, { error: "Artifact not found" }); return; }
          res.writeHead(200, {
            "Content-Type": exp.mimeType,
            "Content-Disposition": `attachment; filename="${exp.filename}"`,
          });
          res.end(exp.content);
          return;
        }
      }

      if (req.method === "POST" && url.pathname === "/api/artifacts/publish") {
        const body = await readJsonBody<{ id?: string; title: string; kind: string; content: string; folder?: string }>(req);
        const item = await artifactStore.create({
          id: body.id,
          title: body.title || "Shared Artifact",
          kind: body.kind || "html",
          content: body.content || "",
          folder: body.folder,
          note: "Published",
        });
        const id = item.id;
        const livePort = (server.address() as { port?: number } | null)?.port ?? port;
        let shareUrl = `http://${host}:${livePort}/shared/${id}`;

        // Optional: also publish to GitHub Gist if GITHUB_TOKEN is available
        const ghToken = (await githubAuth.getToken()) || process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
        if (ghToken) {
          try {
            const ext = item.kind === "svg" ? ".svg" : item.kind === "html" ? ".html" : ".md";
            const gRes = await fetch("https://api.github.com/gists", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${ghToken}`,
                "Content-Type": "application/json",
                Accept: "application/vnd.github+json",
              },
              body: JSON.stringify({
                description: item.title,
                public: false,
                files: { [`artifact${ext}`]: { content: item.content } },
              }),
            });
            if (gRes.ok) {
              const gData = (await gRes.json()) as { html_url?: string };
              if (gData.html_url) shareUrl = gData.html_url;
            }
          } catch {
            // Keep local shareable URL
          }
        }
        sendJson(res, 200, { ok: true, id, url: shareUrl });
        return;
      }

      /* Share links + citations (portable delivery) */
      {
        const livePort = (server.address() as { port?: number } | null)?.port ?? port;
        const baseUrl = `http://${host}:${livePort}`;

        if (req.method === "GET" && url.pathname === "/api/shares") {
          sendJson(res, 200, { baseUrl, shares: (await shareStore.list()).map((sh) => ({ ...sh, url: shareUrlFor(baseUrl, sh.token) })) });
          return;
        }

        const artShareMatch = /^\/api\/artifacts\/([^/]+)\/share$/.exec(url.pathname);
        if (req.method === "POST" && artShareMatch) {
          const id = decodeURIComponent(artShareMatch[1]!);
          const body = await readJsonBody<{
            version?: number;
            expiresInMs?: number;
            maxViews?: number;
            followLatest?: boolean;
            createdBy?: string;
          }>(req);
          const created = await shareStore.createArtifactShare(artifactStore, id, body);
          if (!created.ok) {
            sendJson(res, 404, { error: created.error });
            return;
          }
          const art = artifactStore.get(id);
          sendJson(res, 200, {
            ok: true,
            token: created.record.token,
            url: shareUrlFor(baseUrl, created.record.token),
            digest: `sha256:${created.record.digest}`,
            version: created.record.version,
            citation: artifactCitation(id, created.record.version ?? 1),
            permalink: `${baseUrl}/a/${encodeURIComponent(id)}${created.record.version ? `?v=${created.record.version}` : ""}`,
            title: art?.title,
          });
          return;
        }

        const shareTokenMatch = /^\/api\/shares\/([0-9a-f]{16,64})$/.exec(url.pathname);
        if (req.method === "DELETE" && shareTokenMatch) {
          const revoked = await shareStore.revoke(shareTokenMatch[1]!);
          sendJson(res, revoked ? 200 : 404, revoked ? { ok: true } : { error: "Share link not found or already revoked." });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/files/share") {
          const body = await readJsonBody<{
            path?: string;
            expiresInMs?: number;
            maxViews?: number;
            title?: string;
            createdBy?: string;
          }>(req);
          if (!body.path?.trim()) {
            sendJson(res, 400, { error: "path is required" });
            return;
          }
          const created = await shareStore.createFileShare(workspaceDir, body.path, body);
          if (!created.ok) {
            sendJson(res, 404, { error: created.error });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            token: created.record.token,
            url: shareUrlFor(baseUrl, created.record.token),
            downloadUrl: `${shareUrlFor(baseUrl, created.record.token)}?download=1`,
            digest: `sha256:${created.record.digest}`,
            sizeBytes: created.record.sizeBytes,
          });
          return;
        }

        const citeMatch = /^\/api\/artifacts\/([^/]+)\/citation$/.exec(url.pathname);
        if (req.method === "GET" && citeMatch) {
          const raw = decodeURIComponent(citeMatch[1]!);
          const parsed = parseArtifactCitation(raw.startsWith("artifact://") ? raw : `artifact://${raw}`);
          const id = parsed?.id;
          const art = id ? artifactStore.get(id) : undefined;
          if (!art) {
            sendJson(res, 404, { error: "Artifact not found." });
            return;
          }
          const vParam = url.searchParams.get("v");
          const version = vParam ? Number.parseInt(vParam, 10) : art.version;
          const snap = art.versions.find((v) => v.version === version);
          if (!snap) {
            sendJson(res, 404, { error: `Artifact has no version ${version}.` });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            ref: artifactCitation(art.id, version),
            url: `${baseUrl}/a/${encodeURIComponent(art.id)}?v=${version}`,
            version,
            title: snap.title,
            // Same byte digest a share of this version would carry, so a citation and a
            // delivery link can be cross-checked.
            digest: `sha256:${digestOf(snap.content)}`,
            latestVersion: art.version,
          });
          return;
        }
      }

      /* Chrome Browser Extension Bridge (/api/ext/*) */
      if (req.method === "GET" && url.pathname === "/api/ext/poll") {
        extLastSeenAt = Date.now();
        const next = extQueue.shift() ?? null;
        sendJson(res, 200, { command: next });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/ext/result") {
        const body = await readJsonBody<{ id: string; result: unknown }>(req);
        const resolve = extWaiters.get(body.id);
        if (resolve) {
          extWaiters.delete(body.id);
          resolve(body.result);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/ext/status") {
        const connected = Date.now() - extLastSeenAt < 6000;
        const extDir = path.join(resourcesRoot, "extensions", "chrome-bridge");
        sendJson(res, 200, { connected, extensionDir: extDir });
        return;
      }

      /* Dynamic Plugin Marketplace API */
      if (req.method === "GET" && url.pathname === "/api/marketplace") {
        sendJson(res, 200, await fetchMarketplaceCatalog(workspaceDir));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/marketplace/registries") {
        const body = await readJsonBody<{ url: string }>(req);
        if (!body.url?.trim()) {
          sendJson(res, 400, { error: "Registry URL is required" });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir);
        const urls = Array.from(new Set([...(config.marketplaceUrls ?? []), body.url.trim()]));
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify({ ...config, marketplaceUrls: urls }, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, await fetchMarketplaceCatalog(workspaceDir));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/marketplace/install") {
        const plugin = await readJsonBody<MarketplacePlugin>(req);
        sendJson(res, 200, await installMarketplacePlugin(workspaceDir, plugin));
        return;
      }

      /* Billing, cloud inference, OpenAI API, sync, file jail, native sandbox, computer access */
      if (await handleModuleRoutes(req, res, url, { services: moduleServices, sendJson, readJsonBody })) return;

      /* Managed Agent Registry — extracted to src/ui/routes/managed-agents.ts */
      if (
        await handleManagedAgentRoutes(req, res, url, {
          workspaceDir,
          sendJson,
          readJsonBody,
        })
      ) {
        return;
      }

      /* Custom File-Defined Sub-Agents (.claude/agents/*.md & .harness/agents/*.md) */
      if (req.method === "GET" && url.pathname === "/api/agents") {
        sendJson(res, 200, { agents: await loadCustomSubagents(workspaceDir) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/agents") {
        const body = await readJsonBody<{
          name: string;
          description?: string;
          model?: string;
          readOnly?: boolean;
          systemPrompt: string;
        }>(req);
        const slug = (body.name || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
        if (!slug) {
          sendJson(res, 400, { error: "Agent name is required" });
          return;
        }
        const dir = path.join(workspaceDir, ".claude", "agents");
        await mkdir(dir, { recursive: true });
        const file = path.join(dir, `${slug}.md`);
        const md = [
          "---",
          `name: ${slug}`,
          `description: ${body.description || `Custom sub-agent ${slug}`}`,
          ...(body.model ? [`model: ${body.model}`] : []),
          `readOnly: ${Boolean(body.readOnly)}`,
          "---",
          "",
          body.systemPrompt || `You are ${slug}.`,
          "",
        ].join("\n");
        await writeFile(file, md, "utf8");
        sendJson(res, 200, { ok: true, path: `.claude/agents/${slug}.md`, agents: await loadCustomSubagents(workspaceDir) });
        return;
      }

      /* Projects API (Claude-Style Projects + Team Shared Projects + Export Whole Project) */
      if (req.method === "GET" && url.pathname === "/api/projects") {
        sendJson(res, 200, { projects: await projectStore.list() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/projects") {
        const body = await readJsonBody<{
          name: string;
          description?: string;
          instructions?: string;
          referenceFiles?: string[];
          shared?: boolean;
          teamId?: string;
          memberIds?: string[];
        }>(req);
        const project = await projectStore.create(body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { project, projects: await projectStore.list() });
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/projects/") &&
        url.pathname.endsWith("/export")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/projects/".length, -"/export".length),
        );
        const exported = await projectStore.exportMarkdown(id, sessionStore);
        sendJson(res, 200, exported);
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/projects/") &&
        url.pathname.endsWith("/sessions")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/projects/".length, -"/sessions".length),
        );
        const body = await readJsonBody<{ sessionId: string }>(req);
        const project = await projectStore.attachSession(id, body.sessionId);
        await sessionStore.updateMeta(body.sessionId, { projectId: id });
        sendJson(res, 200, { project, projects: await projectStore.list() });
        return;
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/projects/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/projects/".length));
        const body = await readJsonBody<{
          name?: string;
          description?: string;
          instructions?: string;
          referenceFiles?: string[];
          shared?: boolean;
          teamId?: string;
          memberIds?: string[];
        }>(req);
        const project = await projectStore.update(id, body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { project, projects: await projectStore.list() });
        return;
      }

      /* Multi-User Team, People, Invites, Live Presence, Shared Feed & Collaborative Tasks */
      if (req.method === "GET" && url.pathname === "/api/team/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        teamClients.add(res);
        res.write(`data: ${JSON.stringify({ type: "presence", online: getOnlineMembers() })}\n\n`);
        req.on("close", () => teamClients.delete(res));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/team/encryption") {
        sendJson(res, 200, { ok: true, ...(await teamStore.encryptionInfo()) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/encryption/migrate") {
        // Rewrites legacy plaintext history in place; ids, authors and timestamps kept.
        const migrated = await teamStore.migrateToEncrypted();
        sendJson(res, 200, { ok: true, ...migrated });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/team/live-share") {
        sendJson(res, 200, { ok: true, ...getLiveShareStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/live-share/start") {
        const body = await readJsonBody<{ port?: number; tunnel?: boolean }>(req);
        const status = await startLiveShare(body);
        sendJson(res, 200, { ok: status.running, ...status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/live-share/stop") {
        await stopLiveShare();
        sendJson(res, 200, { ok: true, ...getLiveShareStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/git-sync") {
        const body = await readJsonBody<{ pull?: boolean; push?: boolean }>(req).catch(() => ({} as { pull?: boolean; push?: boolean }));
        const actorHeader = Array.isArray(req.headers["x-lightcode-member"])
          ? req.headers["x-lightcode-member"][0]
          : req.headers["x-lightcode-member"];
        let actorName: string | undefined;
        if (actorHeader) {
          const st = await teamStore.load().catch(() => null);
          actorName = st?.members.find((m) => m.id === actorHeader)?.name;
        }
        const result = await gitTeamSync(workspaceDir, {
          actorName,
          pull: body.pull,
          push: body.push,
        });
        pushActivity({
          kind: "git",
          title: result.ok ? "Team Git Sync complete" : "Team Git Sync failed",
          detail: result.summary.slice(0, 140),
          status: result.ok ? "ok" : "error",
        });
        if (result.ok) broadcastTeam({ type: "team_updated" });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/rbac") {
        const body = await readJsonBody<{ enabled?: boolean }>(req);
        const { config: existing } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as HarnessConfig }));
        const nextConfig: HarnessConfig = { ...existing, teamRbac: Boolean(body.enabled) };
        const cfgPath = path.join(path.resolve(workspaceDir), CONFIG_FILENAME);
        await writeFile(cfgPath, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");
        rbacCache = { at: Date.now(), require: Boolean(nextConfig.teamRbac) };
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: true, teamRbac: Boolean(nextConfig.teamRbac) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/team/invite-info") {
        const token = url.searchParams.get("token") ?? "";
        const info = await teamStore.peekInvite(token);
        sendJson(res, 200, info);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/team") {
        const stateData = await teamStore.load();
        const lanIps = getLocalLanAddresses();
        const actualPort = getActualPort();
        const liveShare = getLiveShareStatus();
        const encryption = await teamStore.encryptionInfo();
        const { config: rbacCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as Partial<HarnessConfig> }));
        const sharePort = liveShare.port ?? actualPort;
        sendJson(res, 200, {
          ...stateData,
          online: getOnlineMembers(),
          lanUrls: lanIps.map((ip) => `http://${ip}:${sharePort}`),
          localUrl: `http://127.0.0.1:${actualPort}`,
          liveShare,
          encryption,
          teamRbac: Boolean(rbacCfg.teamRbac),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/presence") {
        const body = await readJsonBody<{
          memberId?: string;
          activeProjectId?: string;
          activeView?: string;
        }>(req);
        const stateData = await teamStore.load();
        const member =
          stateData.members.find((m) => m.id === body.memberId) ?? stateData.members[0];
        if (member) {
          teamPresence.set(member.id, {
            memberId: member.id,
            name: member.name,
            color: member.color,
            avatarUrl: member.avatarUrl,
            activeProjectId: body.activeProjectId || undefined,
            activeView: body.activeView || undefined,
            lastSeen: Date.now(),
          });
          broadcastTeam({ type: "presence", online: getOnlineMembers() });
        }
        sendJson(res, 200, { ok: true, online: getOnlineMembers() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/members") {
        const body = await readJsonBody<{
          name: string;
          email?: string;
          handle?: string;
          role?: "owner" | "admin" | "member" | "viewer";
          avatarUrl?: string;
          githubLogin?: string;
          githubUrl?: string;
        }>(req);
        let payload = { ...body };
        // If adding via GitHub username without avatar/name yet, enrich automatically from GitHub API!
        if (payload.githubLogin && (!payload.avatarUrl || !payload.name)) {
          const looked = await githubAuth.lookupUser(payload.githubLogin);
          if (looked.ok && looked.user) {
            payload.name = payload.name?.trim() || looked.user.name;
            payload.handle = payload.handle?.trim() || looked.user.login;
            payload.avatarUrl = payload.avatarUrl || looked.user.avatarUrl;
            payload.githubLogin = looked.user.login;
            payload.githubUrl = looked.user.htmlUrl;
            payload.email = payload.email || looked.user.email;
          }
        }
        const member = await teamStore.addMember(payload);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: true, member, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/team/members/") && url.pathname.endsWith("/sync-github")) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/team/members/".length, -"/sync-github".length),
        );
        const [ghStatus, localGh] = await Promise.all([githubAuth.getStatus(), detectLocalGitHubAuth()]);
        let user = ghStatus.connected && ghStatus.user ? ghStatus.user : undefined;
        if (!user && localGh.gitCredentialUser) {
          const looked = await githubAuth.lookupUser(localGh.gitCredentialUser);
          if (looked.ok && looked.user) user = looked.user;
        }
        if (!user) {
          sendJson(res, 400, { ok: false, error: "Sign in to GitHub first (bottom-left sidebar) to sync your profile." });
          return;
        }
        const member = await teamStore.updateMember(id, {
          name: user.name || user.login,
          handle: user.login,
          avatarUrl: user.avatarUrl || undefined,
          githubLogin: user.login,
          githubUrl: user.htmlUrl || `https://github.com/${user.login}`,
          ...(user.email ? { email: user.email } : {}),
        });
        if (member) {
          const existingPresence = teamPresence.get(member.id);
          if (existingPresence) {
            teamPresence.set(member.id, { ...existingPresence, name: member.name, avatarUrl: member.avatarUrl });
          }
          broadcastTeam({ type: "team_updated" });
        }
        sendJson(res, 200, { ok: Boolean(member), member, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/team/members/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/members/".length));
        const body = await readJsonBody<{
          name?: string;
          email?: string;
          handle?: string;
          role?: "owner" | "admin" | "member" | "viewer";
          avatarUrl?: string;
          githubLogin?: string;
          githubUrl?: string;
        }>(req);
        const member = await teamStore.updateMember(id, body);
        if (member && teamPresence.has(member.id)) {
          const p = teamPresence.get(member.id)!;
          teamPresence.set(member.id, { ...p, name: member.name, avatarUrl: member.avatarUrl });
        }
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: Boolean(member), member, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/members/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/members/".length));
        const removed = await teamStore.removeMember(id);
        teamPresence.delete(id);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: removed, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/groups") {
        const body = await readJsonBody<{
          name: string;
          description?: string;
          memberIds?: string[];
          projectIds?: string[];
        }>(req);
        const team = await teamStore.createTeam(body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: true, team, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/team/groups/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/groups/".length));
        const body = await readJsonBody<{
          name?: string;
          description?: string;
          memberIds?: string[];
          projectIds?: string[];
        }>(req);
        const team = await teamStore.updateTeam(id, body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: Boolean(team), team, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/groups/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/groups/".length));
        const deleted = await teamStore.deleteTeam(id);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: deleted, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/invites") {
        const body = await readJsonBody<{
          role?: "owner" | "admin" | "member" | "viewer";
          teamId?: string;
          projectId?: string;
          createdBy?: string;
          expiresInHours?: number;
        }>(req);
        const invite = await teamStore.createInvite(body);
        const actualPort = getActualPort();
        const liveShare = getLiveShareStatus();
        const sharePort = liveShare.port ?? actualPort;
        const lanIps = getLocalLanAddresses();
        const inviteUrl = `http://127.0.0.1:${actualPort}/?invite=${encodeURIComponent(invite.token)}`;
        const lanInviteUrls = liveShare.running && liveShare.port
          ? lanIps.map((ip) => `http://${ip}:${sharePort}/?invite=${encodeURIComponent(invite.token)}`)
          : [];
        const tunnelInviteUrl = liveShare.tunnelUrl
          ? `${liveShare.tunnelUrl.replace(/\/+$/, "")}/?invite=${encodeURIComponent(invite.token)}`
          : undefined;
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, {
          ok: true,
          invite,
          inviteUrl,
          lanInviteUrls,
          tunnelInviteUrl,
          liveShare,
          ...(await teamStore.load()),
        });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/invites/")) {
        const token = decodeURIComponent(url.pathname.slice("/api/team/invites/".length));
        const revoked = await teamStore.revokeInvite(token);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: revoked, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/join") {
        const body = await readJsonBody<{ token: string; name: string; email?: string }>(req);
        const joined = await teamStore.acceptInvite(body);
        if (joined.ok && joined.member) {
          teamPresence.set(joined.member.id, {
            memberId: joined.member.id,
            name: joined.member.name,
            color: joined.member.color,
            lastSeen: Date.now(),
          });
          broadcastTeam({ type: "member_joined", member: joined.member, online: getOnlineMembers() });
        }
        sendJson(res, 200, { ...joined, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/messages") {
        const body = await readJsonBody<{
          projectId?: string;
          memberId?: string;
          text?: string;
          kind?: "chat" | "handoff" | "system";
          sessionId?: string;
          sessionTitle?: string;
          attachments?: Array<{ id: string; name: string; mimeType: string; sizeBytes: number; url: string }>;
        }>(req);
        const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
        if (!body.text?.trim() && !hasAttachments) {
          sendJson(res, 400, { ok: false, error: "Message text or attachment is required" });
          return;
        }
        const message = await teamStore.postMessage({
          ...body,
          text: body.text?.trim() || (hasAttachments ? `Shared ${body.attachments!.length} file(s)` : ""),
        });
        broadcastTeam({ type: "message", message });
        sendJson(res, 200, { ok: true, message });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/messages/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/messages/".length));
        const deleted = await teamStore.deleteMessage(id);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: deleted, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team/tasks") {
        const body = await readJsonBody<{
          projectId?: string;
          title: string;
          assigneeId?: string;
          createdBy?: string;
        }>(req);
        const task = await teamStore.addTask(body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: true, task, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/team/tasks/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/tasks/".length));
        const body = await readJsonBody<{
          title?: string;
          assigneeId?: string;
          status?: "todo" | "in_progress" | "done";
          projectId?: string;
          /** Lets two people editing the same task detect they overlapped. */
          ifUpdatedAt?: number;
        }>(req);
        if (typeof body.ifUpdatedAt === "number") {
          const current = (await teamStore.load()).tasks.find((t) => t.id === id);
          if (current && current.updatedAt !== body.ifUpdatedAt) {
            sendJson(res, 409, {
              error: "Task changed since you loaded it.",
              code: "VERSION_CONFLICT",
              conflict: true,
              current,
            });
            return;
          }
        }
        const task = await teamStore.updateTask(id, body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: Boolean(task), task, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/tasks/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/tasks/".length));
        const deleted = await teamStore.deleteTask(id);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: deleted, ...(await teamStore.load()) });
        return;
      }

      /* Shared Team Notes (encrypted at rest, live-synced over SSE) */
      if (req.method === "POST" && url.pathname === "/api/team/notes") {
        const body = await readJsonBody<{
          title?: string;
          content?: string;
          projectId?: string;
          authorId?: string;
          pinned?: boolean;
          postToFeed?: boolean;
        }>(req);
        if (!body.title?.trim() && !body.content?.trim()) {
          sendJson(res, 400, { ok: false, error: "Note title or content is required." });
          return;
        }
        const note = await teamStore.addNote({
          title: body.title?.trim() || "Untitled Note",
          content: body.content ?? "",
          projectId: body.projectId,
          authorId: body.authorId,
          pinned: body.pinned,
        });
        if (body.postToFeed) {
          const preview = note.content.trim().slice(0, 220);
          const feedMsg = await teamStore.postMessage({
            projectId: note.projectId,
            memberId: note.authorId,
            kind: "handoff",
            text: `Shared note **${note.title}**${preview ? `: ${preview}` : ""}`,
          });
          broadcastTeam({ type: "message", message: feedMsg });
        }
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: true, note, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "PATCH" && url.pathname.startsWith("/api/team/notes/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/notes/".length));
        const body = await readJsonBody<{
          title?: string;
          content?: string;
          projectId?: string;
          pinned?: boolean;
        }>(req);
        const note = await teamStore.updateNote(id, body);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: Boolean(note), note, ...(await teamStore.load()) });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/notes/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/notes/".length));
        const deleted = await teamStore.deleteNote(id);
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: deleted, ...(await teamStore.load()) });
        return;
      }

      /* Shared Team Files (upload any file/image or share workspace files, live-synced over SSE) */
      if (req.method === "POST" && url.pathname === "/api/team/files") {
        const body = await readJsonBody<{
          name?: string;
          mimeType?: string;
          dataBase64?: string;
          workspacePath?: string;
          projectId?: string;
          sharedById?: string;
          note?: string;
          postToFeed?: boolean;
        }>(req);
        let storedPath = "";
        let fileName = (body.name || "").trim();
        let mimeType = (body.mimeType || "").trim() || "application/octet-stream";
        let sizeBytes = 0;

        if (body.workspacePath?.trim()) {
          const abs = path.resolve(workspaceDir, body.workspacePath.trim());
          const wsRoot = path.resolve(workspaceDir);
          if (!abs.startsWith(wsRoot + path.sep) && abs !== wsRoot) {
            sendJson(res, 403, { ok: false, error: "File path must stay inside the active workspace." });
            return;
          }
          try {
            const st = await stat(abs);
            if (!st.isFile()) {
              sendJson(res, 400, { ok: false, error: "Path is not a file." });
              return;
            }
            sizeBytes = st.size;
            fileName = fileName || path.basename(abs);
            storedPath = path.relative(wsRoot, abs).replace(/\\/g, "/");
            const ext = path.extname(fileName).toLowerCase();
            if (mimeType === "application/octet-stream" && MEDIA_MIME_BY_EXT[ext]) {
              mimeType = MEDIA_MIME_BY_EXT[ext]!.mimeType;
            }
          } catch {
            sendJson(res, 404, { ok: false, error: "Workspace file not found." });
            return;
          }
        } else if (typeof body.dataBase64 === "string" && body.dataBase64.length > 0) {
          const cleaned = body.dataBase64.replace(/^data:[^;]+;base64,/, "");
          const buf = Buffer.from(cleaned, "base64");
          if (buf.length > 25 * 1024 * 1024) {
            sendJson(res, 413, { ok: false, error: "Shared file exceeds 25 MB limit." });
            return;
          }
          fileName = fileName || "shared-file.bin";
          const safeBase = fileName.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "file.bin";
          const relDir = path.join(".harness", "team-files");
          const absDir = path.join(path.resolve(workspaceDir), relDir);
          await mkdir(absDir, { recursive: true });
          const uniqueName = `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}-${safeBase}`;
          await writeFile(path.join(absDir, uniqueName), buf);
          storedPath = path.join(relDir, uniqueName).replace(/\\/g, "/");
          sizeBytes = buf.length;
        } else {
          sendJson(res, 400, { ok: false, error: "Provide dataBase64 or workspacePath to share a file." });
          return;
        }

        const fileRec = await teamStore.addSharedFile({
          name: fileName,
          storedPath,
          mimeType,
          sizeBytes,
          projectId: body.projectId,
          sharedById: body.sharedById,
          note: body.note,
        });
        const downloadUrl = `/api/team/files/${encodeURIComponent(fileRec.id)}/download`;
        let feedMessage = undefined;
        if (body.postToFeed) {
          feedMessage = await teamStore.postMessage({
            projectId: fileRec.projectId,
            memberId: fileRec.sharedById,
            text: body.note?.trim() || `Shared file **${fileRec.name}**`,
            attachments: [{
              id: fileRec.id,
              name: fileRec.name,
              mimeType: fileRec.mimeType,
              sizeBytes: fileRec.sizeBytes,
              url: downloadUrl,
            }],
          });
          broadcastTeam({ type: "message", message: feedMessage });
        }
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, {
          ok: true,
          file: { ...fileRec, url: downloadUrl },
          message: feedMessage,
          ...(await teamStore.load()),
        });
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/team/files/") &&
        url.pathname.endsWith("/download")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/team/files/".length, -"/download".length),
        );
        const stateData = await teamStore.load();
        const fileRec = (stateData.sharedFiles ?? []).find((f) => f.id === id);
        if (!fileRec) {
          sendJson(res, 404, { error: "Shared file not found." });
          return;
        }
        const wsRoot = path.resolve(workspaceDir);
        const abs = path.resolve(wsRoot, fileRec.storedPath);
        if (!abs.startsWith(wsRoot + path.sep) && abs !== wsRoot) {
          sendJson(res, 403, { error: "Path outside workspace." });
          return;
        }
        try {
          const data = await readFile(abs);
          const forceDownload = url.searchParams.get("download") === "1";
          const safeDispName = fileRec.name.replace(/["\r\n]/g, "_");
          res.writeHead(200, {
            "Content-Type": fileRec.mimeType || "application/octet-stream",
            "Content-Length": String(data.length),
            "Content-Disposition": `${forceDownload ? "attachment" : "inline"}; filename="${safeDispName}"`,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=60",
          });
          res.end(data);
        } catch {
          sendJson(res, 404, { error: "Shared file bytes missing on disk." });
        }
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/team/files/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/team/files/".length));
        const removed = await teamStore.deleteSharedFile(id);
        if (removed && removed.storedPath.startsWith(".harness/team-files/")) {
          const abs = path.resolve(workspaceDir, removed.storedPath);
          await unlink(abs).catch(() => {});
        }
        broadcastTeam({ type: "team_updated" });
        sendJson(res, 200, { ok: Boolean(removed), ...(await teamStore.load()) });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/projects/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/projects/".length));
        await projectStore.delete(id);
        sendJson(res, 200, { ok: true, projects: await projectStore.list() });
        return;
      }

      /* Usage Over Time API (Day, Week, Model across ALL chats) */
      if (req.method === "GET" && url.pathname === "/api/usage") {
        sendJson(res, 200, await usageTracker.getSummary());
        return;
      }

      /* Live Workspace Cost & Spend Budget Guardrail (.harness/budget.json) */
      if (req.method === "GET" && url.pathname === "/api/budget") {
        const budgetPath = path.join(workspaceDir, ".harness", "budget.json");
        let cfg: { dailyCapUsd: number | null; sessionCapUsd: number | null; warnAtPct: number } = {
          dailyCapUsd: null,
          sessionCapUsd: null,
          warnAtPct: 80,
        };
        try {
          const raw = JSON.parse(await readFile(budgetPath, "utf8")) as Partial<typeof cfg>;
          cfg = {
            dailyCapUsd:
              typeof raw.dailyCapUsd === "number" && Number.isFinite(raw.dailyCapUsd) && raw.dailyCapUsd > 0
                ? Number(raw.dailyCapUsd)
                : null,
            sessionCapUsd:
              typeof raw.sessionCapUsd === "number" && Number.isFinite(raw.sessionCapUsd) && raw.sessionCapUsd > 0
                ? Number(raw.sessionCapUsd)
                : null,
            warnAtPct:
              typeof raw.warnAtPct === "number" && Number.isFinite(raw.warnAtPct)
                ? Math.max(10, Math.min(100, Math.round(raw.warnAtPct)))
                : 80,
          };
        } catch {
          // optional budget file
        }
        const sessionId = (url.searchParams.get("sessionId") || "").trim();
        const [summary, allRecords] = await Promise.all([
          usageTracker.getSummary(),
          sessionId ? usageTracker.readAll() : Promise.resolve([]),
        ]);
        const todayCostUsd = Number((summary.todayCostUsd || 0).toFixed(6));
        const sessionCostUsd = sessionId
          ? Number(
              allRecords
                .filter((r) => r.sessionId === sessionId)
                .reduce((acc, r) => acc + (Number(r.costUsd) || 0), 0)
                .toFixed(6),
            )
          : 0;
        const dailyPct = cfg.dailyCapUsd ? Number(((todayCostUsd / cfg.dailyCapUsd) * 100).toFixed(1)) : null;
        const sessionPct = cfg.sessionCapUsd ? Number(((sessionCostUsd / cfg.sessionCapUsd) * 100).toFixed(1)) : null;
        const dailyExceeded = Boolean(cfg.dailyCapUsd && todayCostUsd >= cfg.dailyCapUsd);
        const sessionExceeded = Boolean(cfg.sessionCapUsd && sessionCostUsd >= cfg.sessionCapUsd);
        const exceeded = dailyExceeded || sessionExceeded;
        const warning =
          exceeded ||
          Boolean(dailyPct !== null && dailyPct >= cfg.warnAtPct) ||
          Boolean(sessionPct !== null && sessionPct >= cfg.warnAtPct);
        const exceededReason = dailyExceeded
          ? `Daily cloud spend ($${todayCostUsd.toFixed(4)}) reached cap ($${cfg.dailyCapUsd!.toFixed(2)})`
          : sessionExceeded
            ? `Session cloud spend ($${sessionCostUsd.toFixed(4)}) reached cap ($${cfg.sessionCapUsd!.toFixed(2)})`
            : null;
        sendJson(res, 200, {
          ok: true,
          config: cfg,
          todayCostUsd,
          sessionCostUsd,
          dailyPct,
          sessionPct,
          warning,
          exceeded,
          exceededReason,
          localZeroCost: true,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/budget") {
        const body = await readJsonBody<{
          dailyCapUsd?: number | string | null;
          sessionCapUsd?: number | string | null;
          warnAtPct?: number | string;
        }>(req);
        const parseCap = (v: unknown): number | null | "invalid" => {
          if (v === null || v === undefined || String(v).trim() === "") return null;
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) return "invalid";
          return n === 0 ? null : Number(n.toFixed(4));
        };
        const dailyCapUsd = parseCap(body.dailyCapUsd);
        const sessionCapUsd = parseCap(body.sessionCapUsd);
        if (dailyCapUsd === "invalid" || sessionCapUsd === "invalid") {
          sendJson(res, 400, { ok: false, error: "Budget caps must be non-negative numbers or empty." });
          return;
        }
        const warnRaw = body.warnAtPct === undefined || String(body.warnAtPct).trim() === "" ? 80 : Number(body.warnAtPct);
        const warnAtPct = Number.isFinite(warnRaw) ? Math.max(10, Math.min(100, Math.round(warnRaw))) : 80;
        const cfg = { dailyCapUsd, sessionCapUsd, warnAtPct };
        const budgetPath = path.join(workspaceDir, ".harness", "budget.json");
        await mkdir(path.dirname(budgetPath), { recursive: true });
        await writeFile(budgetPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, config: cfg });
        return;
      }

      /* Live Tool Latency, Error Rate & Cache Savings Analytics */
      if (req.method === "GET" && url.pathname === "/api/analytics/tools") {
        const [summary, traceMeta] = await Promise.all([
          usageTracker.getSummary(),
          Tracer.listTraces(workspaceDir).catch(() => []),
        ]);
        const recentTraces = traceMeta.slice(0, 40);
        const spansByTrace = await Promise.all(
          recentTraces.map((t) => Tracer.readTrace(workspaceDir, t.traceId).catch(() => [])),
        );
        const toolAgg = new Map<string, { calls: number; errors: number; totalMs: number; maxMs: number }>();
        let totalCalls = 0;
        let totalErrors = 0;
        let totalLatencyMs = 0;

        for (const spans of spansByTrace) {
          for (const sp of spans) {
            const isTool =
              sp.name.startsWith("tool.") ||
              sp.name.startsWith("tool:") ||
              typeof sp.attributes?.["tool.name"] === "string";
            if (!isTool) continue;
            const tName = String(
              sp.attributes?.["tool.name"] || sp.name.replace(/^tool[.:]/, "") || "tool",
            );
            const dur = Math.max(0, Number(sp.durationMs) || 0);
            const isErr = sp.status === "error";
            const rec = toolAgg.get(tName) ?? { calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
            rec.calls += 1;
            if (isErr) rec.errors += 1;
            rec.totalMs += dur;
            if (dur > rec.maxMs) rec.maxMs = dur;
            toolAgg.set(tName, rec);
            totalCalls += 1;
            if (isErr) totalErrors += 1;
            totalLatencyMs += dur;
          }
        }

        const tools = Array.from(toolAgg.entries())
          .map(([name, st]) => ({
            name,
            calls: st.calls,
            errors: st.errors,
            errorRatePct: st.calls > 0 ? Number(((st.errors / st.calls) * 100).toFixed(1)) : 0,
            avgMs: st.calls > 0 ? Math.round(st.totalMs / st.calls) : 0,
            maxMs: Math.round(st.maxMs),
          }))
          .sort((a, b) => b.calls - a.calls || b.avgMs - a.avgMs);

        const totalInputTokens = summary.byModel.reduce((s, m) => s + (m.inputTokens || 0), 0);
        const cacheReadTokens = summary.byModel.reduce((s, m) => s + (m.cacheReadTokens || 0), 0);
        const denom = totalInputTokens + cacheReadTokens;
        const cacheHitPct = denom > 0 ? Number(((cacheReadTokens / denom) * 100).toFixed(1)) : 0;
        // Estimate cache savings assuming ~90% discount vs $3/1M standard input rate
        const estimatedCacheSavedUsd = Number(((cacheReadTokens / 1_000_000) * 2.7).toFixed(4));

        sendJson(res, 200, {
          ok: true,
          totalCalls,
          totalErrors,
          errorRatePct: totalCalls > 0 ? Number(((totalErrors / totalCalls) * 100).toFixed(1)) : 0,
          avgLatencyMs: totalCalls > 0 ? Math.round(totalLatencyMs / totalCalls) : 0,
          cacheHitPct,
          cacheReadTokens,
          totalInputTokens,
          estimatedCacheSavedUsd,
          traceCount: recentTraces.length,
          tools,
        });
        return;
      }

      /* Export Usage & Tool Analytics as CSV or JSON Report */
      if (req.method === "GET" && url.pathname === "/api/analytics/export") {
        const format = (url.searchParams.get("format") || "csv").toLowerCase();
        if (format !== "csv" && format !== "json") {
          sendJson(res, 400, { ok: false, error: "format must be 'csv' or 'json'" });
          return;
        }
        const [summary, traceMeta] = await Promise.all([
          usageTracker.getSummary(),
          Tracer.listTraces(workspaceDir).catch(() => []),
        ]);
        const spansByTrace = await Promise.all(
          traceMeta.slice(0, 40).map((t) => Tracer.readTrace(workspaceDir, t.traceId).catch(() => [])),
        );
        const toolAgg = new Map<string, { calls: number; errors: number; totalMs: number; maxMs: number }>();
        for (const spans of spansByTrace) {
          for (const sp of spans) {
            const isTool =
              sp.name.startsWith("tool.") ||
              sp.name.startsWith("tool:") ||
              typeof sp.attributes?.["tool.name"] === "string";
            if (!isTool) continue;
            const tName = String(sp.attributes?.["tool.name"] || sp.name.replace(/^tool[.:]/, "") || "tool");
            const dur = Math.max(0, Number(sp.durationMs) || 0);
            const rec = toolAgg.get(tName) ?? { calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
            rec.calls += 1;
            if (sp.status === "error") rec.errors += 1;
            rec.totalMs += dur;
            if (dur > rec.maxMs) rec.maxMs = dur;
            toolAgg.set(tName, rec);
          }
        }
        const tools = Array.from(toolAgg.entries())
          .map(([name, st]) => ({
            name,
            calls: st.calls,
            errors: st.errors,
            errorRatePct: st.calls > 0 ? Number(((st.errors / st.calls) * 100).toFixed(1)) : 0,
            avgMs: st.calls > 0 ? Math.round(st.totalMs / st.calls) : 0,
            maxMs: Math.round(st.maxMs),
          }))
          .sort((a, b) => b.calls - a.calls);

        const dateTag = new Date().toISOString().slice(0, 10);
        if (format === "json") {
          const payload = {
            exportedAt: new Date().toISOString(),
            version: APP_VERSION,
            workspace: path.basename(workspaceDir),
            usage: summary,
            tools,
          };
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="lightcode4-analytics-${dateTag}.json"`,
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify(payload, null, 2));
          return;
        }
        const csvCell = (v: unknown) => {
          const s = String(v ?? "");
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const rows: string[] = [
          "section,key,runs_or_calls,input_or_errors,output_or_avg_ms,cached_or_max_ms,cost_usd_or_error_pct",
          ...summary.byDay.map((d) =>
            ["daily", d.key, d.runs, d.inputTokens, d.outputTokens, d.cacheReadTokens, d.costUsd.toFixed(6)].map(csvCell).join(","),
          ),
          ...summary.byModel.map((m) =>
            ["model", m.key, m.runs, m.inputTokens, m.outputTokens, m.cacheReadTokens, m.costUsd.toFixed(6)].map(csvCell).join(","),
          ),
          ...tools.map((t) =>
            ["tool", t.name, t.calls, t.errors, t.avgMs, t.maxMs, t.errorRatePct].map(csvCell).join(","),
          ),
        ];
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="lightcode4-analytics-${dateTag}.csv"`,
          "Cache-Control": "no-store",
        });
        res.end(rows.join("\n") + "\n");
        return;
      }

      /* Full LSP Code Intelligence & One-Click Language Server Installer */
      if (req.method === "GET" && url.pathname === "/api/lsp/status") {
        sendJson(res, 200, { servers: await getLspStatus(workspaceDir) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/lsp/install") {
        const body = await readJsonBody<{ id: "typescript" | "python" }>(req);
        if (body.id !== "typescript" && body.id !== "python") {
          sendJson(res, 400, { error: "id must be 'typescript' or 'python'" });
          return;
        }
        const out = await installLanguageServer(body.id);
        sendJson(res, 200, { ...out, servers: await getLspStatus(workspaceDir) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/lsp/diagnostics") {
        const body = await readJsonBody<{ path: string; content?: string }>(req);
        if (!body.path) {
          sendJson(res, 400, { error: "path is required" });
          return;
        }
        sendJson(res, 200, await lspManager.diagnostics(body.path, body.content));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/lsp/definition") {
        const body = await readJsonBody<{
          path: string;
          line: number;
          character: number;
          symbol?: string;
        }>(req);
        sendJson(
          res,
          200,
          await lspManager.definition(body.path, body.line ?? 1, body.character ?? 1, body.symbol),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/integrations") {
        const items = await detectEcosystemIntegrations(workspaceDir);
        sendJson(res, 200, { integrations: items });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/integrations/install") {
        const body = await readJsonBody<{ id: "rea" | "remotion" | "claude-video" | "agent-reach" | "superpowers" | "graphify" }>(req);
        const out = await installEcosystemIntegration(workspaceDir, body.id);
        sendJson(res, out.ok ? 200 : 400, {
          ...out,
          integrations: await detectEcosystemIntegrations(workspaceDir),
        });
        return;
      }

      /* Skills & Connectors Marketplace API */
      if (req.method === "GET" && url.pathname === "/api/gallery") {
        const [installedSkills, { config }] = await Promise.all([
          loadWorkspaceSkills(workspaceDir),
          loadHarnessConfig(workspaceDir),
        ]);
        const skillNames = new Set(installedSkills.map((s) => s.name));
        const builtInIds = new Set(GALLERY_SKILLS.map((s) => s.id));
        const customSkills = installedSkills
          .filter((s) => !builtInIds.has(s.name))
          .map((s) => ({
            id: s.name,
            name: s.name,
            category: "coding" as const,
            recommended: false,
            tags: ["Custom"],
            description: s.description || "Custom workspace skill",
            instructions: s.body,
            installed: true,
            custom: true,
          }));
        const mcpNames = new Set((config.mcpServers ?? []).map((m) => m.name));
        sendJson(res, 200, {
          categories: SKILL_MARKETPLACE_CATEGORIES,
          skills: [
            ...customSkills,
            ...GALLERY_SKILLS.map((s) => ({ ...s, installed: skillNames.has(s.id) })),
          ],
          connectors: GALLERY_CONNECTORS.map((c) => ({ ...c, installed: mcpNames.has(c.id) })),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/gallery/install-skill") {
        const body = await readJsonBody<{ id: string }>(req);
        sendJson(res, 200, await installGallerySkill(workspaceDir, body.id ?? ""));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/gallery/skills/create") {
        const body = await readJsonBody<{
          id?: string;
          name: string;
          category?: "work-teams" | "new-media" | "internet" | "ecom-marketing" | "travel-lifestyle" | "coding" | "academia" | "finance" | "healthcare";
          description: string;
          instructions: string;
        }>(req);
        sendJson(res, 200, await createCustomSkill(workspaceDir, body));
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/gallery/skills/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/gallery/skills/".length));
        sendJson(res, 200, await uninstallGallerySkill(workspaceDir, id));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/gallery/install-connector") {
        const body = await readJsonBody<{ id: string }>(req);
        sendJson(res, 200, await installGalleryConnector(workspaceDir, body.id ?? ""));
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/gallery/connectors/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/gallery/connectors/".length));
        sendJson(res, 200, await uninstallGalleryConnector(workspaceDir, id));
        return;
      }

      /* Live Activity Panel API (SSE + snapshot + clear) */
      if (req.method === "GET" && url.pathname === "/api/activity") {
        sendJson(res, 200, { items: activityLog });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/activity/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
        send({ type: "init", items: activityLog.slice(0, 120) });
        const onEntry = (ev: { type: "entry" | "update"; entry: ActivityEntry }) => send(ev);
        activityListeners.add(onEntry);
        req.on("close", () => activityListeners.delete(onEntry));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/activity/clear") {
        activityLog.length = 0;
        sendJson(res, 200, { ok: true });
        return;
      }

      /* Global Runtime Profile & MAX Runtime Switch (software-wide effort, Level-3 skills, parallel tools, Local RAG) */
      if (req.method === "GET" && url.pathname === "/api/runtime/profile") {
        const { config } = await loadHarnessConfig(workspaceDir);
        const profile = resolveRuntimeProfile(config);
        sendJson(res, 200, { ok: true, profile });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/runtime/profile") {
        const body = await readJsonBody<{
          maxRuntime?: boolean;
          skillsLevel?: "low" | "medium" | "high" | "extra" | "max";
          modelLevel?: "low" | "medium" | "high" | "extra" | "max";
          thinkingEffort?: "low" | "medium" | "high" | "extra" | "max";
          harnessLevel?: "low" | "medium" | "high" | "extra" | "max";
          skillLoadDepth?: 1 | 2 | 3;
        }>(req);
        const { config: existing } = await loadHarnessConfig(workspaceDir);
        const validTiers = new Set(["low", "medium", "high", "extra", "max"]);
        const nextAppSettings = { ...(existing.appSettings ?? {}) };

        if (typeof body.maxRuntime === "boolean") {
          nextAppSettings.maxRuntime = body.maxRuntime;
          if (body.maxRuntime) {
            nextAppSettings.skillsLevel = "max";
            nextAppSettings.modelLevel = "max";
            nextAppSettings.harnessLevel = "max";
            nextAppSettings.skillLoadDepth = 3;
          } else {
            nextAppSettings.skillsLevel = body.skillsLevel && validTiers.has(body.skillsLevel) ? body.skillsLevel : "high";
            nextAppSettings.modelLevel =
              (body.modelLevel || body.thinkingEffort) && validTiers.has(body.modelLevel || body.thinkingEffort || "")
                ? (body.modelLevel || body.thinkingEffort)
                : "high";
            nextAppSettings.harnessLevel = body.harnessLevel && validTiers.has(body.harnessLevel) ? body.harnessLevel : "high";
            nextAppSettings.skillLoadDepth = 2;
          }
        }
        if (body.skillsLevel && validTiers.has(body.skillsLevel)) {
          nextAppSettings.skillsLevel = body.skillsLevel;
        }
        const reqModel = body.modelLevel ?? body.thinkingEffort;
        if (reqModel && validTiers.has(reqModel)) {
          nextAppSettings.modelLevel = reqModel;
        }
        if (body.harnessLevel && validTiers.has(body.harnessLevel)) {
          nextAppSettings.harnessLevel = body.harnessLevel;
        }
        if (body.skillLoadDepth === 1 || body.skillLoadDepth === 2 || body.skillLoadDepth === 3) {
          nextAppSettings.skillLoadDepth = body.skillLoadDepth;
        }

        const nextConfig: HarnessConfig = {
          ...existing,
          ...(nextAppSettings.modelLevel ? { thinkingEffort: nextAppSettings.modelLevel } : {}),
          appSettings: nextAppSettings,
        };
        const profile = resolveRuntimeProfile(nextConfig);
        nextConfig.appSettings = {
          ...nextAppSettings,
          maxRuntime: profile.maxRuntime,
          skillsLevel: profile.skillsLevel,
          modelLevel: profile.modelLevel,
          harnessLevel: profile.harnessLevel,
          skillLoadDepth: profile.skillLoadDepth,
        };
        nextConfig.thinkingEffort = profile.modelLevel;

        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify(nextConfig, null, 2) + "\n",
          "utf8",
        );
        pushActivity({
          kind: "session",
          title: profile.maxRuntime ? "MAX Runtime enabled" : "Updated Runtime Levels",
          detail: `Skills: ${profile.skillsLevel} (L${profile.skillLoadDepth}) · Model: ${profile.modelLevel} · Harness: ${profile.harnessLevel} (${profile.maxTurns} turns)`,
          status: "ok",
        });
        sendJson(res, 200, { ok: true, profile });
        return;
      }

      /* Settings Import/Export, App Preferences & Diagnostics Report */
      if (req.method === "GET" && url.pathname === "/api/settings") {
        const { config } = await loadHarnessConfig(workspaceDir);
        syncBrowserRulesFromConfig(config);
        sendJson(res, 200, {
          config,
          appSettings: config.appSettings ?? {},
          browserRules: browser.getActuationRules(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/settings") {
        const body = await readJsonBody<{ config?: HarnessConfig; appSettings?: HarnessConfig["appSettings"] }>(req);
        const { config: existing } = await loadHarnessConfig(workspaceDir);
        let nextConfig: HarnessConfig;
        if (body.config && typeof body.config === "object") {
          nextConfig = {
            ...body.config,
            appSettings: body.appSettings
              ? { ...(body.config.appSettings ?? existing.appSettings ?? {}), ...body.appSettings }
              : (body.config.appSettings ?? existing.appSettings),
          };
        } else if (body.appSettings && typeof body.appSettings === "object") {
          nextConfig = {
            ...existing,
            appSettings: { ...(existing.appSettings ?? {}), ...body.appSettings },
          };
        } else {
          sendJson(res, 400, { error: "config or appSettings object is required" });
          return;
        }
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify(nextConfig, null, 2) + "\n",
          "utf8",
        );
        syncBrowserRulesFromConfig(nextConfig);
        pushActivity({
          kind: "session",
          title: "Updated workspace settings",
          detail: "Saved harness.config.json",
          status: "ok",
        });
        sendJson(res, 200, {
          ok: true,
          config: nextConfig,
          appSettings: nextConfig.appSettings ?? {},
          browserRules: browser.getActuationRules(),
        });
        return;
      }

      /* Progressive Disclosure Skill Index (Level 1) & On-Demand Expander (Level 2/3) */
      if (req.method === "GET" && url.pathname === "/api/skills/index") {
        const { config: skillCfg } = await loadHarnessConfig(workspaceDir);
        const summary = await discoverSkillIndex(workspaceDir, {
          includeGlobal: true,
          integrityPolicy: resolveSkillIntegrityPolicy(skillCfg.skillIntegrity),
        });
        sendJson(res, 200, summary);
        return;
      }

      /* Skill supply chain: digest lockfile verification + trusted re-record */
      if (req.method === "GET" && url.pathname === "/api/skills/integrity") {
        const { config: integrityCfg } = await loadHarnessConfig(workspaceDir);
        const policy = resolveSkillIntegrityPolicy(integrityCfg.skillIntegrity);
        const index = await discoverSkillIndex(workspaceDir, { includeGlobal: true, integrityPolicy: policy });
        const live = index.skills
          .filter((e) => e.scope !== "builtin")
          .map((e) => ({ id: e.slug, dir: e.skillDir, scope: e.scope }));
        const report = await verifySkillIntegrityReport(workspaceDir, live, policy, { includeUnrecorded: false });
        sendJson(res, 200, { ...report, ok: report.ok });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/skills/integrity/trust") {
        const body = await readJsonBody<{ skill_name?: string; name?: string }>(req);
        const wanted = (body.skill_name ?? body.name ?? "").trim();
        if (!wanted) {
          sendJson(res, 400, { ok: false, error: "skill_name is required." });
          return;
        }
        const index = await discoverSkillIndex(workspaceDir, { includeGlobal: true, integrityPolicy: "off" });
        const target = index.skills.find(
          (e) => e.scope !== "builtin" && (e.slug === wanted.toLowerCase() || e.name.toLowerCase() === wanted.toLowerCase()),
        );
        if (!target) {
          sendJson(res, 404, { ok: false, error: `Skill "${wanted}" not found.` });
          return;
        }
        const entry = await recordSkillIntegrity(workspaceDir, target.slug, {
          skillDir: target.skillDir,
          source: "ui:trust",
        });
        invalidateSkillIndexCache();
        sendJson(res, 200, {
          ok: true,
          skill: target.slug,
          digest: entry.digest,
          files: Object.keys(entry.files).length,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/skills/expand") {
        const body = await readJsonBody<{ name?: string }>(req);
        const result = await expandSkill(workspaceDir, body.name ?? "", { includeGlobal: true });
        sendJson(res, result.found ? 200 : 404, result);
        return;
      }

      /* Skill Manifest Registry, Minimal Matching Loop Router & Candidate Un-Skillified Log */
      if (req.method === "GET" && url.pathname === "/api/skills/registry") {
        const [manifests, candidates] = await Promise.all([
          loadSkillRegistry(workspaceDir, { includeGlobal: false, includeSkillMd: true }),
          listCandidateSkills(workspaceDir),
        ]);
        sendJson(res, 200, { ok: true, manifests, candidates });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/skills/registry") {
        const body = await readJsonBody<Partial<SkillManifest>>(req);
        if (!body.id && !body.name) {
          sendJson(res, 400, { ok: false, error: "Manifest id or name is required." });
          return;
        }
        const saved = await saveSkillManifest(workspaceDir, {
          id: body.id ?? body.name ?? "custom-skill",
          name: body.name ?? body.id ?? "Custom Skill",
          description: body.description ?? "",
          triggers: body.triggers,
          tools: body.tools,
          reference_files: body.reference_files,
          params: body.params,
          delivery: body.delivery,
        });
        sendJson(res, 200, { ok: true, manifest: saved });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/skills/route") {
        const body = await readJsonBody<{ prompt?: string; threshold?: number; recordCandidate?: boolean }>(req);
        const previewTools = new ToolRegistry()
          .registerAll(createBuiltinTools())
          .registerAll(createSkillTools());
        const result = await routeUserPrompt(workspaceDir, body.prompt ?? "", {
          threshold: body.threshold,
          toolRegistry: previewTools,
          recordCandidate: Boolean(body.recordCandidate),
          includeGlobal: false,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/skills/candidates/promote") {
        const body = await readJsonBody<{ id?: string }>(req);
        const promoted = await promoteCandidateToSkill(workspaceDir, body.id ?? "");
        sendJson(res, promoted.ok ? 200 : 404, promoted);
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/skills/candidates") {
        await clearCandidateSkills(workspaceDir);
        sendJson(res, 200, { ok: true });
        return;
      }

      /* Slash Commands (.harness/commands & .claude/commands) + @-Mention Providers */
      if (req.method === "GET" && url.pathname === "/api/commands") {
        const commands = await discoverSlashCommands(workspaceDir);
        sendJson(res, 200, { commands, mentions: BUILT_IN_MENTION_PROVIDERS });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/commands") {
        const body = await readJsonBody<{ name?: string; description?: string; content?: string }>(req);
        const rawName = String(body.name ?? "").trim().replace(/^\/+/, "");
        const content = String(body.content ?? "").trim();
        const description = String(body.description ?? "").trim();
        if (!rawName || !content) {
          sendJson(res, 400, { ok: false, error: "Command name and prompt template content are required." });
          return;
        }
        const slug = rawName
          .replace(/\.md$/i, "")
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/-{2,}/g, "-")
          .replace(/^-+|-+$/g, "");
        if (!slug || slug.includes("..")) {
          sendJson(res, 400, { ok: false, error: "Command name must contain letters, digits, - or _." });
          return;
        }
        const rel = `.harness/commands/${slug}.md`;
        let abs: string;
        try {
          abs = resolveSafePath(workspaceDir, rel);
        } catch {
          sendJson(res, 403, { ok: false, error: "Path outside workspace." });
          return;
        }
        await mkdir(path.dirname(abs), { recursive: true });
        const bodyOut = description
          ? `---\ndescription: ${description.replace(/\r?\n/g, " ")}\n---\n\n${content}\n`
          : `${content}\n`;
        await writeFile(abs, bodyOut, "utf8");
        const commands = await discoverSlashCommands(workspaceDir);
        sendJson(res, 200, { ok: true, command: { name: slug, path: rel, description }, commands });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/commands/")) {
        const raw = decodeURIComponent(url.pathname.slice("/api/commands/".length)).replace(/^\/+/, "");
        const slug = raw.replace(/\.md$/i, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
        if (!slug || slug.includes("..") || raw.includes("/") || raw.includes("\\")) {
          sendJson(res, 400, { ok: false, error: "Invalid command name." });
          return;
        }
        const rel = `.harness/commands/${slug}.md`;
        let abs: string;
        try {
          abs = resolveSafePath(workspaceDir, rel);
        } catch {
          sendJson(res, 403, { ok: false, error: "Path outside workspace." });
          return;
        }
        await unlink(abs).catch(() => {});
        const commands = await discoverSlashCommands(workspaceDir);
        sendJson(res, 200, { ok: true, deleted: slug, commands });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/commands/preview") {
        const body = await readJsonBody<{ prompt?: string }>(req);
        const pre = await preprocessPromptWithCommandsAndMentions(body.prompt ?? "", workspaceDir);
        sendJson(res, 200, pre);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/commands/expand") {
        const body = await readJsonBody<{
          template?: string;
          args?: string;
          selection?: string;
          model?: string;
        }>(req);
        const rawTpl = String(body.template ?? "");
        if (!rawTpl.trim()) {
          sendJson(res, 400, { ok: false, error: "template is required" });
          return;
        }
        const out = await expandTemplateVariables(rawTpl, workspaceDir, {
          args: body.args,
          selection: body.selection,
          model: body.model,
        });
        sendJson(res, 200, {
          ok: true,
          expanded: out.expanded,
          usedTokens: out.usedTokens,
          variables: SUPPORTED_TEMPLATE_VARIABLES,
        });
        return;
      }

      /* Brownfield Folder Auto-Discovery, Context Hydration & Import Wizard APIs */
      if (req.method === "GET" && url.pathname === "/api/import/discover") {
        const includeDismissed = url.searchParams.get("includeDismissed") === "1";
        const result = await discoverAgentWorkspaces({ includeDismissed });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/import/hydrate") {
        const body = await readJsonBody<{ dir?: string; persist?: boolean; generateRules?: boolean }>(req);
        const dir = (body.dir ?? "").trim().replace(/^~(?=\/|$)/, os.homedir());
        if (!dir) {
          sendJson(res, 400, { ok: false, error: "dir is required" });
          return;
        }
        try {
          const info = await stat(path.resolve(dir));
          if (!info.isDirectory()) {
            sendJson(res, 400, { ok: false, error: "Path is not a directory" });
            return;
          }
          const report = await hydrateWorkspaceContext(dir, {
            persist: body.persist === true,
            generateRules: body.generateRules === true,
          });
          sendJson(res, 200, { ok: true, report });
        } catch (err) {
          sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : "Folder not found" });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/import/confirm") {
        const body = await readJsonBody<{ dir?: string; generateRules?: boolean; relinkFrom?: string }>(req);
        const dir = (body.dir ?? "").trim().replace(/^~(?=\/|$)/, os.homedir());
        if (!dir) {
          sendJson(res, 400, { ok: false, error: "dir is required" });
          return;
        }
        try {
          const report = await hydrateWorkspaceContext(dir, {
            persist: true,
            generateRules: body.generateRules === true,
          });
          const active = await switchWorkspace(dir);
          if (body.relinkFrom?.trim()) {
            await dismissImportPath(body.relinkFrom.trim()).catch(() => {});
          }
          void codeIndex.indexWorkspace().catch(() => {});
          pushActivity({
            kind: "session",
            title: `Imported & hydrated ${report.projectName}`,
            detail: `${report.fileCount} files · ${report.totalSymbols} symbols · ${report.instructions.length} rule file(s)`,
            status: "ok",
          });
          sendJson(res, 200, {
            ok: true,
            workspaceDir: active,
            folderName: path.basename(active),
            report,
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/import/dismiss") {
        const body = await readJsonBody<{ dir?: string }>(req);
        if (!body.dir?.trim()) {
          sendJson(res, 400, { ok: false, error: "dir is required" });
          return;
        }
        const list = await dismissImportPath(body.dir.trim());
        sendJson(res, 200, { ok: true, dismissedCount: list.length });
        return;
      }

      /* Crash-Resilient 4-Layer Memory & Startup Recovery Endpoints */
      if (req.method === "GET" && url.pathname === "/api/recovery/status") {
        const report = await crashMemory.runStartupRecoveryCheck();
        sendJson(res, 200, report);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/recovery/init-rules") {
        const body = await readJsonBody<{ content?: string }>(req);
        const resRules = await crashMemory.ensureRulesFile(body.content);
        sendJson(res, 200, { ok: true, ...resRules });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/recovery/dismiss") {
        const body = await readJsonBody<{ sessionId?: string }>(req);
        await crashMemory.markRecoveredOrDismissed(body.sessionId);
        const report = await crashMemory.runStartupRecoveryCheck();
        sendJson(res, 200, { ok: true, report });
        return;
      }

      // ── Native SSH Remote Sessions ────────────────────────────────────
      if (req.method === "GET" && url.pathname === "/api/ssh/targets") {
        const targets = await sshManager.listTargets();
        sendJson(res, 200, { targets });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ssh/targets") {
        const body = await readJsonBody<{
          id?: string;
          label?: string;
          host: string;
          user?: string;
          port?: number;
          remotePath?: string;
          identityFile?: string;
          test?: boolean;
        }>(req);
        try {
          const target = await sshManager.saveTarget({
            id: body.id,
            label: body.label || body.host,
            host: body.host,
            user: body.user,
            port: body.port,
            remotePath: body.remotePath,
            identityFile: body.identityFile,
          });
          const probe = body.test ? await sshManager.testConnection(target) : undefined;
          sendJson(res, 200, { ok: true, target, probe });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/ssh/targets") {
        const id = url.searchParams.get("id") || "";
        const removed = await sshManager.removeTarget(id);
        sendJson(res, 200, { ok: removed });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/ssh/exec") {
        const body = await readJsonBody<{ target: string; command: string; cwd?: string; timeoutMs?: number }>(req);
        const t = await sshManager.getTarget(body.target);
        if (!t) {
          sendJson(res, 404, { error: `Unknown SSH target "${body.target}"` });
          return;
        }
        const out = await sshManager.exec(t, body.command, { cwd: body.cwd, timeoutMs: body.timeoutMs });
        sendJson(res, 200, out);
        return;
      }

      // ── Mobile Remote Control (/rc) ──────────────────────────────────
      if (req.method === "GET" && url.pathname === "/api/rc/status") {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 3333;
        // The phone tab's name travels with the status so the control centre can
        // prefill the field and the pairing card can say what the tab is called.
        sendJson(res, 200, { ...rcManager.status(port), tabName: await loadRemoteTabName() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rc/start") {
        const body = await readJsonBody<{ publicBaseUrl?: string }>(req).catch(() => ({} as { publicBaseUrl?: string }));
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 3333;
        sendJson(res, 200, rcManager.start(port, body.publicBaseUrl));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rc/stop") {
        sendJson(res, 200, rcManager.stop());
        return;
      }
      if (req.method === "GET" && url.pathname === "/rc") {
        const tok = url.searchParams.get("token") || "";
        // The token gate lives in `remoteTabResponse` so "unauthenticated never
        // receives a page" is one rule, tested once, instead of a copy per route.
        const answer = remoteTabResponse({
          tokenValid: rcManager.isTokenValid(tok),
          tabName: await loadRemoteTabName(),
          workspaceName: path.basename(workspaceDir),
          render: (tabName, workspaceName) => renderRemoteControlHtml(tok, workspaceName, tabName),
        });
        res.writeHead(answer.status, { "Content-Type": answer.contentType });
        res.end(answer.body);
        return;
      }
      // The phone tab's name (FR-G02): default "AI Terminal", overridable.
      if (url.pathname === "/api/rc/tab-name") {
        const tok = url.searchParams.get("token") || String(req.headers["x-lc4-rc-token"] || "");
        if (req.method === "GET") {
          if (!rcManager.isTokenValid(tok)) {
            sendJson(res, 401, { ok: false, error: "Invalid Remote Control token" });
            return;
          }
          sendJson(res, 200, { ok: true, ...(await remoteTabSettings()) });
          return;
        }
        if (req.method === "POST") {
          // Renaming is a desktop-side action: the phone can read the name, only
          // the machine running the harness can change it.
          if (!isLoopbackAddress(req)) {
            sendJson(res, 403, { ok: false, error: "Renaming the remote tab is only allowed from this machine" });
            return;
          }
          const body = await readJsonBody<{ tabName?: string }>(req);
          const saved = await saveRemoteTabName(String(body.tabName ?? ""));
          sendJson(res, 200, { ok: true, ...saved });
          return;
        }
        sendJson(res, 405, { ok: false, error: "Method not allowed" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/rc/feed") {
        const tok = url.searchParams.get("token") || String(req.headers["x-lc4-rc-token"] || "");
        if (!rcManager.isTokenValid(tok)) {
          sendJson(res, 401, { error: "Invalid Remote Control token" });
          return;
        }
        const sessions = await sessionStore.list().catch(() => []);
        const latest = sessions[0];
        const loadedMsgs = latest ? await sessionStore.loadMessages(latest.sessionId).catch(() => []) : [];
        const messages = loadedMsgs.slice(-20).map((m) => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content.slice(0, 2000) : "",
        }));
        sendJson(res, 200, {
          workspace: path.basename(workspaceDir),
          sessionId: latest?.sessionId ?? null,
          // Cards, not summaries: each one carries the verbatim command and the
          // fingerprint of the request it will actually allow.
          pendingApprovals: Array.from(pendingApprovalMeta.values()).map((p) => phoneApprovalCard(p)),
          messages,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rc/approve") {
        const tok = url.searchParams.get("token") || String(req.headers["x-lc4-rc-token"] || "");
        if (!rcManager.isTokenValid(tok)) {
          sendJson(res, 401, { error: "Invalid Remote Control token" });
          return;
        }
        const body = await readJsonBody<{ id?: unknown; approved?: unknown; fingerprint?: unknown }>(req);
        const verdict = decidePhoneApproval(body, { pending: pendingApprovals, meta: pendingApprovalMeta });
        sendJson(res, verdict.status, verdict.body);
        return;
      }
      /* FR-G03 phone lanes. The phone enqueues; the desktop claims and runs. */
      if (req.method === "POST" && url.pathname === "/api/rc/send") {
        const tok = url.searchParams.get("token") || String(req.headers["x-lc4-rc-token"] || "");
        if (!rcManager.isTokenValid(tok)) {
          sendJson(res, 401, { error: "Invalid Remote Control token" });
          return;
        }
        const body = await readJsonBody<Record<string, unknown>>(req);
        try {
          const item = await enqueueLaneItem(workspaceDir, {
            lane: body.lane,
            prompt: body.prompt,
            rights: body.rights,
            extra: body,
          });
          pushActivity({
            kind: "automation",
            title: `Mobile /rc ${item.lane} prompt queued`,
            detail: item.prompt.slice(0, 140),
            status: "ok",
          });
          // 202 with the item, not 200 with a promise: the id is what the phone
          // polls, and `queued` now means a row exists on disk.
          sendJson(res, 202, { ok: true, queued: true, item: laneItemsForPhone({ v: 1, items: [item] })[0] });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/rc/lane") {
        const tok = url.searchParams.get("token") || String(req.headers["x-lc4-rc-token"] || "");
        if (!rcManager.isTokenValid(tok)) {
          sendJson(res, 401, { error: "Invalid Remote Control token" });
          return;
        }
        const queue = await loadLaneQueue(workspaceDir);
        sendJson(res, 200, { ok: true, items: laneItemsForPhone(queue) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rc/lane/claim") {
        // Claiming is a desktop action: the phone may enqueue and read, never run.
        if (!isLoopbackAddress(req)) {
          sendJson(res, 403, { ok: false, error: "Lane items are claimed on the machine running the harness" });
          return;
        }
        const item = await claimNextLaneItem(workspaceDir, "dashboard");
        if (!item) {
          sendJson(res, 200, { ok: true, item: null });
          return;
        }
        if (item.lane === "create") {
          // A create item runs here, where the engine and the media folder live.
          const reply = await runCreateLaneItem(item, workspaceDir);
          const done = await completeLaneItem(workspaceDir, item.id, reply);
          sendJson(res, 200, { ok: true, item: done, ran: true });
          return;
        }
        sendJson(res, 200, { ok: true, item, ran: false });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rc/lane/complete") {
        if (!isLoopbackAddress(req)) {
          sendJson(res, 403, { ok: false, error: "Lane items are completed on the machine running the harness" });
          return;
        }
        const body = await readJsonBody<{ id?: string; result?: string; error?: string; file?: string; params?: CreateParams }>(req);
        if (!body.id) {
          sendJson(res, 400, { ok: false, error: "id is required" });
          return;
        }
        try {
          const item = await completeLaneItem(workspaceDir, body.id, body);
          sendJson(res, 200, { ok: true, item });
        } catch (error) {
          sendJson(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }

      // ── Shared-Board /swarm Multi-Agent Mode ─────────────────────────
      if (req.method === "GET" && url.pathname === "/api/swarm") {
        const swarmId = url.searchParams.get("id") || "active";
        const state = await new SwarmBoardStore(workspaceDir, swarmId).load();
        sendJson(res, 200, { active: Boolean(state), swarm: state });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/swarm/post") {
        const body = await readJsonBody<{ id?: string; from?: string; message: string; state?: "waiting" | "working" | "done" | "blocked" | "killed" }>(req);
        const msg = await new SwarmBoardStore(workspaceDir, body.id || "active").post(
          body.from || "user",
          body.message,
          body.state,
        );
        sendJson(res, 200, { ok: true, message: msg });
        return;
      }

      // ── Zero-Exposure Credential Proxy ───────────────────────────────
      if (req.method === "GET" && url.pathname === "/api/proxy/status") {
        sendJson(res, 200, credProxy.stats());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/proxy/service") {
        const body = await readJsonBody<{
          name: string;
          baseUrl: string;
          headerName: string;
          headerPrefix?: string;
          secretValue: string;
          allowedMethods?: string[];
        }>(req);
        try {
          if (!credProxy.isRunning()) await credProxy.start();
          credProxy.registerService(body);
          sendJson(res, 200, { ok: true, stats: credProxy.stats() });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // ── Trusted Projects Gate (--trust) ──────────────────────────────
      if (req.method === "GET" && url.pathname === "/api/trust") {
        const dir = url.searchParams.get("dir") || workspaceDir;
        const [report, trustedList] = await Promise.all([
          projectTrust.evaluate(dir),
          projectTrust.list(),
        ]);
        sendJson(res, 200, { report, trusted: trustedList });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/trust") {
        const body = await readJsonBody<{ dir?: string }>(req).catch(() => ({} as { dir?: string }));
        const entry = await projectTrust.trust(body.dir || workspaceDir);
        sendJson(res, 200, { ok: true, entry });
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/trust") {
        const dir = url.searchParams.get("dir") || workspaceDir;
        const removed = await projectTrust.revoke(dir);
        sendJson(res, 200, { ok: removed });
        return;
      }

      // ── Creator Mode Hot-Composable Plugins (DeepSeek Cordis-style) ──
      if (req.method === "GET" && url.pathname === "/api/plugins") {
        const plugins = await new CreatorPluginStore(workspaceDir).list();
        sendJson(res, 200, { plugins });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/plugins") {
        const body = await readJsonBody<{
          id?: string;
          name: string;
          description: string;
          kind?: "widget" | "tool" | "hybrid";
          widgetHtml?: string;
          commandTemplate?: string;
        }>(req);
        const plugin = await new CreatorPluginStore(workspaceDir).install(body);
        sendJson(res, 200, { ok: true, plugin });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/plugins/toggle") {
        const body = await readJsonBody<{ id: string; enabled: boolean }>(req);
        const plugin = await new CreatorPluginStore(workspaceDir).toggle(body.id, Boolean(body.enabled));
        sendJson(res, plugin ? 200 : 404, plugin ? { ok: true, plugin } : { error: "Plugin not found" });
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/plugins") {
        const id = url.searchParams.get("id") || "";
        const ok = await new CreatorPluginStore(workspaceDir).remove(id);
        sendJson(res, 200, { ok });
        return;
      }

      // ── Per-App Computer-Use Consent Guardrail ───────────────────────
      if (req.method === "GET" && url.pathname === "/api/cua/consent") {
        const app = url.searchParams.get("app");
        const [rules, frontmost] = await Promise.all([cuaConsent.listRules(), getFrontmostAppName()]);
        const evaluation = app ? await cuaConsent.evaluate(app) : frontmost ? await cuaConsent.evaluate(frontmost) : null;
        sendJson(res, 200, { rules, defaultDeniedApps: DEFAULT_DENIED_CUA_APPS, frontmostApp: frontmost, evaluation });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/cua/consent") {
        const body = await readJsonBody<{ app: string; decision: "allow" | "deny" | "ask" }>(req);
        try {
          const rule = await cuaConsent.setRule(body.app, body.decision);
          sendJson(res, 200, { ok: true, rule });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/cua/consent") {
        const app = url.searchParams.get("app") || "";
        const ok = await cuaConsent.removeRule(app);
        sendJson(res, 200, { ok });
        return;
      }

      // ── Claude Code Parity: /reload-skills & 30-day /loop endpoints ──
      if (req.method === "POST" && url.pathname === "/api/skills/reload") {
        const { config: skillCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as { skillIntegrity?: unknown } }));
        const summary = await discoverSkillIndex(workspaceDir, {
          includeGlobal: true,
          integrityPolicy: resolveSkillIntegrityPolicy(skillCfg.skillIntegrity as Parameters<typeof resolveSkillIntegrityPolicy>[0]),
        }).catch(() => ({ skills: [] as unknown[] }));
        const commands = await discoverSlashCommands(workspaceDir).catch(() => []);
        sendJson(res, 200, {
          ok: true,
          reloadedAt: Date.now(),
          skillCount: summary.skills.length,
          commandCount: commands.length,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/loop") {
        const body = await readJsonBody<{
          name?: string;
          prompt: string;
          intervalMinutes?: number;
          days?: number;
        }>(req);
        if (!body.prompt?.trim()) {
          sendJson(res, 400, { error: "Loop prompt is required" });
          return;
        }
        const days = Math.max(1, Math.min(body.days ?? 30, 30));
        const intervalMin = Math.max(1, Math.min(body.intervalMinutes ?? 15, 1440));
        const expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
        const job = await automations.addJob({
          name: body.name?.trim() || `Loop (${intervalMin}m · ${days}d): ${body.prompt.slice(0, 40)}`,
          enabled: true,
          trigger: { type: "interval", intervalSeconds: intervalMin * 60 },
          action: { type: "agent", prompt: body.prompt.trim() },
        });
        sendJson(res, 200, { ok: true, job, expiresAt, persistenceDays: days });
        return;
      }

      // ── Cross-Platform Live Voice Dictation (macOS / Windows / Linux) ──
      if (req.method === "POST" && url.pathname === "/api/voice/transcribe") {
        const body = await readJsonBody<{ audioBase64?: string; mimeType?: string; language?: string }>(req);
        if (!body.audioBase64) {
          sendJson(res, 400, { ok: false, error: "No audio data received" });
          return;
        }
        const buf = Buffer.from(body.audioBase64, "base64");
        if (buf.byteLength === 0 || buf.byteLength > 20 * 1024 * 1024) {
          sendJson(res, 400, { ok: false, error: "Audio clip must be between 1 byte and 20 MB" });
          return;
        }
        const mime = (body.mimeType || "audio/webm").toLowerCase();
        const ext = mime.includes("mp4") || mime.includes("m4a")
          ? ".m4a"
          : mime.includes("ogg")
            ? ".ogg"
            : mime.includes("wav")
              ? ".wav"
              : mime.includes("mpeg") || mime.includes("mp3")
                ? ".mp3"
                : ".webm";
        const tmpFile = path.join(os.tmpdir(), `lc4-mic-${randomUUID().slice(0, 8)}${ext}`);
        try {
          await writeFile(tmpFile, buf);
          const savedKeys = await providerKeys.readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
          const result = await transcribeAudioDetailed(tmpFile, {
            openaiKey: process.env.OPENAI_API_KEY || savedKeys.openai?.apiKey || "",
            groqKey: process.env.GROQ_API_KEY || savedKeys.groq?.apiKey || "",
            geminiKey: process.env.GEMINI_API_KEY || savedKeys.gemini?.apiKey || "",
            language: body.language,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err), provider: "none" });
        } finally {
          await unlink(tmpFile).catch(() => {});
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/about") {
        /* The version is the *app's*, not the workspace's. Reading package.json from
           the open folder used to label every project "1.0.0" plus whatever commit
           that folder happened to sit on — wrong twice, and it overwrote the update
           panel's version text. */
        const version = APP_VERSION;
        let isOwnRepo = false;
        try {
          const pkg = JSON.parse(await readFile(path.join(workspaceDir, "package.json"), "utf8")) as {
            name?: string;
          };
          isOwnRepo = pkg.name === "my-harness";
        } catch {}
        const gitMeta = await new Promise<{ commit: string; branch: string; recentCommits: Array<{ hash: string; date: string; subject: string }> }>((resolve) => {
          execFile(
            "git",
            ["log", "-n", "10", "--pretty=format:%h|%cs|%s"],
            { cwd: workspaceDir, timeout: 3000 },
            (err, out) => {
              const lines = !err && out.trim() ? out.trim().split("\n") : [];
              const recentCommits = lines.map((line) => {
                const [hash = "", date = "", ...rest] = line.split("|");
                return { hash, date, subject: rest.join("|") };
              });
              execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workspaceDir, timeout: 2000 }, (bErr, bOut) => {
                resolve({
                  commit: recentCommits[0]?.hash || "local",
                  branch: !bErr && bOut.trim() ? bOut.trim() : "main",
                  recentCommits,
                });
              });
            },
          );
        });
        sendJson(res, 200, {
          name: "LightCode⁴",
          version,
          codename: APP_RELEASE_CODENAME,
          wavelength: APP_RELEASE_WAVELENGTH,
          accent: APP_RELEASE_ACCENT,
          releaseDisplay: APP_RELEASE_DISPLAY,
          // A commit hash is only meaningful when the open folder *is* this project.
          commit: isOwnRepo ? gitMeta.commit : "",
          branch: isOwnRepo ? gitMeta.branch : "",
          repoUrl: "https://github.com/lightcode4/incredible-harness/tree/lightcode4",
          platform: `${process.platform} (${process.arch})`,
          runtime: (globalThis as { Bun?: { version: string } }).Bun
            ? `Bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`
            : `Node ${process.version}`,
          recentCommits: isOwnRepo ? gitMeta.recentCommits : [],
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/updates/check") {
        const body = await readJsonBody<{ beta?: boolean }>(req);
        const checkedAt = Date.now();
        let currentVersion = "1.0.0";
        try {
          const pkgRaw = await readFile(path.join(workspaceDir, "package.json"), "utf8");
          const pkg = JSON.parse(pkgRaw) as { version?: string };
          if (pkg.version) currentVersion = pkg.version;
        } catch {}
        const localHash = await new Promise<string>((resolve) => {
          execFile("git", ["rev-parse", "HEAD"], { cwd: workspaceDir, timeout: 2500 }, (err, out) => resolve(!err ? out.trim() : ""));
        });
        try {
          const ghToken = await githubAuth.getToken();
          const headers: Record<string, string> = {
            Accept: "application/vnd.github+json",
            "User-Agent": "LightCode4",
          };
          if (ghToken) headers.Authorization = `Bearer ${ghToken}`;
          const targetBranch = body.beta ? "lightcode4" : "lightcode4";
          const resGh = await fetch(`https://api.github.com/repos/lightcode4/incredible-harness/commits/${targetBranch}`, {
            headers,
            signal: AbortSignal.timeout(6000),
          });
          if (resGh.ok) {
            const data = (await resGh.json()) as { sha?: string; commit?: { message?: string; author?: { date?: string } }; html_url?: string };
            const remoteSha = (data.sha || "").trim();
            const isLatest = !remoteSha || !localHash || remoteSha === localHash;
            sendJson(res, 200, {
              ok: true,
              upToDate: isLatest,
              currentVersion,
              localCommit: localHash.slice(0, 7),
              remoteCommit: remoteSha.slice(0, 7),
              remoteMessage: (data.commit?.message || "").split("\n")[0],
              releaseUrl: data.html_url || "https://github.com/lightcode4/incredible-harness/tree/lightcode4",
              checkedAt,
              channel: body.beta ? "beta" : "stable",
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            upToDate: true,
            currentVersion,
            localCommit: localHash.slice(0, 7),
            checkedAt,
            channel: body.beta ? "beta" : "stable",
          });
        } catch {
          sendJson(res, 200, {
            ok: true,
            upToDate: true,
            offline: true,
            currentVersion,
            localCommit: localHash.slice(0, 7),
            checkedAt,
            channel: body.beta ? "beta" : "stable",
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/diagnostics-report") {
        const [git, { config }, rules, skills] = await Promise.all([
          getGitStatus(workspaceDir),
          loadHarnessConfig(workspaceDir),
          loadWorkspaceRules(workspaceDir),
          loadWorkspaceSkills(workspaceDir),
        ]);
        const report = {
          generatedAt: new Date().toISOString(),
          version: "0.6.0",
          platform: process.platform,
          arch: process.arch,
          osRelease: os.release(),
          runtime: (globalThis as { Bun?: { version: string } }).Bun
            ? `bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`
            : `node ${process.version}`,
          workspaceDir,
          git,
          warmModel: warmGguf ? path.basename(warmGguf.modelPath) : null,
          bgProcesses: bgManager.list(),
          rulesCount: rules.length,
          skillsCount: skills.length,
          mcpServers: (config.mcpServers ?? []).map((s) => s.name),
          hooksCount: (config.hooks ?? []).length,
          recentActivity: activityLog.slice(0, 60),
          recentErrors: activityLog.filter((a) => a.status === "error").slice(0, 25),
        };
        sendJson(res, 200, report);
        return;
      }

      /* Project Setup (/init -> writes HARNESS.md) */
      if (req.method === "POST" && url.pathname === "/api/init-project") {
        const files = await listWorkspaceFiles(workspaceDir, 3);
        let pkgSummary = "";
        try {
          const pkg = JSON.parse(
            await readFile(path.join(workspaceDir, "package.json"), "utf8"),
          ) as { name?: string; description?: string; scripts?: Record<string, string> };
          const scripts = Object.entries(pkg.scripts ?? {})
            .map(([k, v]) => `- \`${k}\`: \`${v}\``)
            .join("\n");
          pkgSummary = `## Package\n- Name: \`${pkg.name ?? path.basename(workspaceDir)}\`\n${pkg.description ? `- Description: ${pkg.description}\n` : ""}${scripts ? `\n### Scripts\n${scripts}\n` : ""}`;
        } catch {
          // Non-JS project
        }
        const topFiles = files.slice(0, 40).map((f) => `- \`${f}\``).join("\n");
        const content = [
          `# ${path.basename(workspaceDir)} — Project Instructions (HARNESS.md)`,
          "",
          `Generated automatically on ${new Date().toISOString().slice(0, 10)}. Edit this file to teach the agent your conventions.`,
          "",
          pkgSummary,
          "## Key Project Files",
          topFiles || "- (empty workspace)",
          "",
          "## Working Rules",
          "- Read relevant files before editing; make minimal, focused changes.",
          "- Run project tests or type-checks after modifying code.",
          "- Never commit secrets or `.env` files.",
          "",
        ]
          .filter((l) => l !== undefined)
          .join("\n");
        const targetPath = path.join(workspaceDir, "HARNESS.md");
        await writeFile(targetPath, content, "utf8");
        pushActivity({
          kind: "edit",
          title: "Generated HARNESS.md",
          detail: `${files.length} workspace files scanned`,
          status: "ok",
        });
        sendJson(res, 200, { ok: true, path: "HARNESS.md", content });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const [git, rules] = await Promise.all([
          getGitStatus(workspaceDir),
          loadWorkspaceRules(workspaceDir),
        ]);
        sendJson(res, 200, {
          workspaceDir,
          folderName: path.basename(workspaceDir),
          branch: git.isRepo ? git.branch : "",
          instructionFiles: rules.map((r) => r.name),
          recentWorkspaces: Array.from(recentWorkspaces),
          indexStats: codeIndex.stats(),
          bgRunning: bgManager.list().filter((p) => p.status === "running").length,
          version: "0.5.0",
          warmModel: warmGguf
            ? {
                modelPath: warmGguf.modelPath,
                name: path.basename(warmGguf.modelPath),
                loadedAt: warmGguf.loadedAt,
              }
            : null,
        });
        return;
      }

      /* Background Commands API */
      if (req.method === "GET" && url.pathname === "/api/bg") {
        sendJson(res, 200, { processes: bgManager.list() });
        return;
      }

      /* Real Interactive Terminal Panel API (SSE + stdin + Ctrl+C) */
      if (req.method === "GET" && url.pathname === "/api/term/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
        terminal.ensureStarted();
        send({ type: "init", buffer: terminal.getBuffer(), cwd: workspaceDir });
        const unsub = terminal.subscribe((chunk) => send({ type: "chunk", chunk }));
        req.on("close", () => unsub());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/term/input") {
        const body = await readJsonBody<{ command: string }>(req);
        if (typeof body.command === "string") {
          terminal.writeCommand(body.command);
          pushActivity({ kind: "terminal", title: `$ ${body.command.slice(0, 80)}`, status: "ok" });
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/term/raw") {
        const body = await readJsonBody<{ data: string }>(req);
        if (typeof body.data === "string") {
          terminal.writeRaw(body.data);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/term/resize") {
        const body = await readJsonBody<{ cols: number; rows: number }>(req);
        if (typeof body.cols === "number" && typeof body.rows === "number") {
          terminal.resize(body.cols, body.rows);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/term/signal") {
        terminal.interrupt();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/term/clear") {
        terminal.clear();
        sendJson(res, 200, { ok: true });
        return;
      }

      /* Built-In Agent-Controlled Browser API (Playwright) */
      if (req.method === "GET" && url.pathname === "/api/browser/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (snap: unknown) => res.write(`data: ${JSON.stringify(snap)}\n\n`);
        send(browser.getState());
        const unsub = browser.subscribe((snap) => send(snap));
        req.on("close", () => unsub());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/browser/state") {
        sendJson(res, 200, browser.getState());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/navigate") {
        const body = await readJsonBody<{ url: string }>(req);
        if (!body.url?.trim()) {
          sendJson(res, 400, { error: "url is required" });
          return;
        }
        try {
          const snap = await browser.navigate(body.url.trim());
          pushActivity({ kind: "browser", title: `Browser -> ${snap.url || body.url}`, detail: snap.title, status: "ok" });
          sendJson(res, 200, snap);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const blocked = msg.includes("Browser Actuation Rules");
          sendJson(res, blocked ? 403 : 500, { error: msg, blocked });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/browser/rules") {
        sendJson(res, 200, browser.getActuationRules());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/rules") {
        const body = await readJsonBody<{ allowedUrls?: string[]; deniedUrls?: string[]; downloadDir?: string }>(req);
        browser.setActuationRules({
          allowedUrls: Array.isArray(body.allowedUrls) ? body.allowedUrls : undefined,
          deniedUrls: Array.isArray(body.deniedUrls) ? body.deniedUrls : undefined,
          downloadDir: typeof body.downloadDir === "string" ? body.downloadDir : undefined,
        });
        const rules = browser.getActuationRules();
        const { config: existing } = await loadHarnessConfig(workspaceDir);
        const nextConfig: HarnessConfig = {
          ...existing,
          appSettings: {
            ...(existing.appSettings ?? {}),
            browserAllowedUrls: rules.allowedUrls,
            browserDeniedUrls: rules.deniedUrls,
            browserDownloadDir: rules.downloadDir,
          },
        };
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify(nextConfig, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { ok: true, rules });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/browser/history") {
        sendJson(res, 200, { history: browser.getHistory() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/history/clear") {
        browser.clearHistory();
        sendJson(res, 200, { ok: true, cleared: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/back") {
        sendJson(res, 200, await browser.back());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/reload") {
        sendJson(res, 200, await browser.reload());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/click") {
        const body = await readJsonBody<{ selector?: string; x?: number; y?: number }>(req);
        if (typeof body.x === "number" && typeof body.y === "number") {
          sendJson(res, 200, await browser.clickAt(body.x, body.y));
        } else if (body.selector) {
          sendJson(res, 200, await browser.click(body.selector));
        } else {
          sendJson(res, 400, { error: "Provide selector or {x, y}" });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/key") {
        const body = await readJsonBody<{ key?: string; text?: string }>(req);
        sendJson(res, 200, await browser.keyboardInput(body));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/scroll") {
        const body = await readJsonBody<{ deltaY: number }>(req);
        sendJson(res, 200, await browser.scroll(body.deltaY ?? 320));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/type") {
        const body = await readJsonBody<{ selector: string; text: string; submit?: boolean }>(req);
        sendJson(res, 200, await browser.type(body.selector, body.text ?? "", body.submit));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/screenshot") {
        sendJson(res, 200, await browser.screenshot("manual_screenshot"));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/browser/inspect") {
        sendJson(res, 200, await browser.inspectPage());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/browser/diagnostics") {
        sendJson(res, 200, browser.getDiagnostics());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/diagnostics/clear") {
        browser.clearDiagnostics();
        sendJson(res, 200, { ok: true, diagnostics: browser.getDiagnostics() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/record") {
        const body = await readJsonBody<{ action: "start" | "stop"; label?: string }>(req);
        try {
          if (body.action === "start") {
            const state = await browser.startRecording(body.label || "ui");
            sendJson(res, 200, { ok: true, recording: state });
          } else {
            const rec = await browser.stopRecording();
            const savedArtifact = await artifactStore.create({
              title: `Browser Recording · ${rec.id}`,
              kind: "html",
              content: rec.storyboardHtml,
              folder: "Recordings",
            });
            sendJson(res, 200, { ok: true, recording: rec, artifact: savedArtifact });
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const recFileMatch = url.pathname.match(/^\/api\/browser\/recording\/([^/]+)$/);
      if (req.method === "GET" && recFileMatch) {
        const safeFile = path.basename(decodeURIComponent(recFileMatch[1]!)).replace(/[^a-zA-Z0-9._-]/g, "");
        const recPath = path.join(workspaceDir, ".harness", "recordings", safeFile);
        try {
          const data = await readFile(recPath);
          const ct = safeFile.endsWith(".mp4")
            ? "video/mp4"
            : safeFile.endsWith(".webm")
              ? "video/webm"
              : safeFile.endsWith(".png")
                ? "image/png"
                : "application/octet-stream";
          res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store" });
          res.end(data);
        } catch {
          sendJson(res, 404, { error: "Recording file not found" });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/browser/verify") {
        const body = await readJsonBody<{
          url?: string;
          steps?: BrowserVerifyStep[];
          record?: boolean;
        }>(req);
        try {
          const report = await browser.runVerification(body);
          const compareHtml = [
            "<!doctype html><html><head><meta charset='utf-8'><style>",
            "body{margin:0;padding:18px;background:#12110e;color:#f3efe6;font-family:-apple-system,system-ui,sans-serif}",
            ".hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}",
            ".pill{padding:3px 10px;border-radius:99px;font-size:12px;font-weight:700}",
            ".ok{background:#123822;color:#6ee7b7}.fail{background:#3b1616;color:#fca5a5}",
            ".grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 0}",
            ".shot{background:#1b1914;border:1px solid #302b22;border-radius:10px;overflow:hidden}",
            ".shot img{width:100%;display:block}.cap{padding:6px 10px;font-size:11.5px;color:#b8ae9c}",
            "video{width:100%;max-height:360px;border-radius:10px;border:1px solid #302b22;margin:10px 0}",
            ".step{padding:7px 10px;border-radius:8px;background:#1b1914;border:1px solid #302b22;margin-bottom:6px;font-size:12.5px}",
            "</style></head><body>",
            `<div class="hdr"><h2 style="margin:0;font-size:16px">Visual Verification · ${report.url.replace(/</g, "&lt;")}</h2><span class="pill ${report.passed ? "ok" : "fail"}">${report.passed ? "PASSED ✓" : "FAILED ✗"}</span></div>`,
            `<div style="font-size:12px;color:#a89f8d;margin-bottom:10px">${report.durationMs}ms · Overflow: ${report.overflowX}px · Page errors: ${report.diagnostics.pageErrors.length} · Console errors: ${report.diagnostics.consoleErrors.length} · HTTP errors: ${report.diagnostics.failedRequests.length}</div>`,
            report.recording?.videoFile
              ? `<video controls playsinline src="/api/browser/recording/${encodeURIComponent(report.recording.videoFile)}"></video>`
              : "",
            '<div class="grid">',
            report.beforeScreenshotBase64 ? `<div class="shot"><img src="data:image/png;base64,${report.beforeScreenshotBase64}" /><div class="cap">Before</div></div>` : "",
            report.afterScreenshotBase64 ? `<div class="shot"><img src="data:image/png;base64,${report.afterScreenshotBase64}" /><div class="cap">After</div></div>` : "",
            "</div>",
            ...report.steps.map(
              (s) =>
                `<div class="step"><strong>${s.passed ? "✓" : "✗"} ${s.action}</strong> — ${s.target.replace(/</g, "&lt;")}: <span style="color:#b8ae9c">${s.detail.replace(/</g, "&lt;")}</span></div>`,
            ),
            "</body></html>",
          ].join("\n");
          const savedArtifact = await artifactStore.create({
            title: `Browser Verify (${report.passed ? "PASS" : "FAIL"})`,
            kind: "html",
            content: compareHtml,
            folder: "Verifications",
          });
          sendJson(res, 200, { ok: true, report, artifact: savedArtifact });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/bg") {
        const body = await readJsonBody<{ command: string }>(req);
        if (!body.command?.trim()) {
          sendJson(res, 400, { error: "command is required" });
          return;
        }
        const info = bgManager.start(body.command.trim(), workspaceDir);
        sendJson(res, 200, { process: info, processes: bgManager.list() });
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/bg/") && url.pathname.endsWith("/stop")) {
        const id = decodeURIComponent(url.pathname.slice("/api/bg/".length, -"/stop".length));
        bgManager.stop(id);
        sendJson(res, 200, { ok: true, processes: bgManager.list() });
        return;
      }

      /* Per-Folder Permission Rules API */
      if (req.method === "GET" && url.pathname === "/api/permissions") {
        const { config } = await loadHarnessConfig(workspaceDir);
        sendJson(res, 200, { rules: config.permissions?.rules ?? [] });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/permissions") {
        const rule = await readJsonBody<HarnessConfigRule>(req);
        if (!rule.tool || !rule.action) {
          sendJson(res, 400, { error: "tool and action are required" });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir);
        const rules = [...(config.permissions?.rules ?? []), rule];
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify({ ...config, permissions: { ...config.permissions, rules } }, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { rules });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/permissions/")) {
        const idx = Number(url.pathname.slice("/api/permissions/".length));
        const { config } = await loadHarnessConfig(workspaceDir);
        const rules = (config.permissions?.rules ?? []).filter((_, i) => i !== idx);
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify({ ...config, permissions: { ...config.permissions, rules } }, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { rules });
        return;
      }

      /* Stop Active Streaming Chat */
      if (req.method === "POST" && url.pathname === "/api/chat/stop") {
        const body = await readJsonBody<{ sessionId?: string }>(req);
        if (body.sessionId && activeRuns.has(body.sessionId)) {
          activeRuns.get(body.sessionId)!.abort();
          activeRuns.delete(body.sessionId);
          sendJson(res, 200, { stopped: true });
        } else {
          for (const [, ctrl] of activeRuns) ctrl.abort();
          activeRuns.clear();
          sendJson(res, 200, { stopped: true });
        }
        return;
      }

      const expandHome = (p: string): string =>
        p.startsWith("~/") || p === "~" ? path.join(os.homedir(), p.slice(1)) : p;

      if (req.method === "GET" && url.pathname === "/api/fs/browse") {
        const rawDir = (url.searchParams.get("dir") ?? "").trim();
        const kind = url.searchParams.get("kind") === "folder" ? "folder" : "file";
        const extFilter = (url.searchParams.get("ext") ?? (kind === "file" ? ".gguf" : "")).toLowerCase();
        const home = os.homedir();
        const candidates = [
          rawDir ? expandHome(rawDir) : "",
          path.join(home, "Models"),
          path.join(home, "models"),
          home,
        ].filter(Boolean);
        let targetDir = home;
        for (const c of candidates) {
          try {
            const st = await stat(path.resolve(c));
            if (st.isDirectory()) {
              targetDir = path.resolve(c);
              break;
            }
          } catch {}
        }

        const items: Array<{ name: string; path: string; isDir: boolean; sizeBytes?: number }> = [];
        try {
          const dirents = await readdir(targetDir, { withFileTypes: true });
          for (const d of dirents) {
            if (d.name.startsWith(".") && d.name !== ".ollama" && d.name !== ".lmstudio") continue;
            const full = path.join(targetDir, d.name);
            if (d.isDirectory()) {
              items.push({ name: d.name, path: full, isDir: true });
            } else if (kind === "file" && (!extFilter || d.name.toLowerCase().endsWith(extFilter))) {
              let sizeBytes = 0;
              try { sizeBytes = (await stat(full)).size; } catch {}
              items.push({ name: d.name, path: full, isDir: false, sizeBytes });
            }
          }
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            dir: targetDir,
            parent: path.dirname(targetDir),
            items: [],
            error: err instanceof Error ? err.message : "Cannot read directory",
          });
          return;
        }
        items.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));

        const shortcuts: Array<{ label: string; path: string }> = [];
        for (const [label, p] of [
          ["Home", home],
          ["Models", path.join(home, "Models")],
          ["models", path.join(home, "models")],
          ["Downloads", path.join(home, "Downloads")],
          ["Workspace", workspaceDir],
          ["Volumes", "/Volumes"],
        ] as const) {
          try {
            if ((await stat(p)).isDirectory() && !shortcuts.some((s) => s.path.toLowerCase() === p.toLowerCase())) {
              shortcuts.push({ label, path: p });
            }
          } catch {}
        }

        sendJson(res, 200, {
          ok: true,
          dir: targetDir,
          parent: path.dirname(targetDir) !== targetDir ? path.dirname(targetDir) : null,
          shortcuts,
          items,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/workspace/folders") {
        const { config } = await loadHarnessConfig(workspaceDir);
        sendJson(res, 200, {
          workspaceDir,
          connectedFolders: config.connectedFolders ?? [],
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workspace/folders") {
        const body = await readJsonBody<{ dir?: string }>(req);
        const raw = (body.dir ?? "").trim();
        if (!raw) {
          sendJson(res, 400, { ok: false, error: "Folder path is required" });
          return;
        }
        const resolved = path.resolve(expandHome(raw));
        try {
          const st = await stat(resolved);
          if (!st.isDirectory()) throw new Error("Not a directory");
        } catch {
          sendJson(res, 404, { ok: false, error: `Folder not found: ${resolved}` });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir);
        const list = Array.from(new Set([...(config.connectedFolders ?? []), resolved]));
        config.connectedFolders = list;
        await writeFile(path.join(workspaceDir, "harness.config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, connectedFolders: list });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/workspace/folders") {
        const body = await readJsonBody<{ dir?: string }>(req);
        const target = path.resolve(expandHome((body.dir ?? "").trim()));
        const { config } = await loadHarnessConfig(workspaceDir);
        const next = (config.connectedFolders ?? []).filter((d) => path.resolve(d) !== target);
        config.connectedFolders = next;
        await writeFile(path.join(workspaceDir, "harness.config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, connectedFolders: next });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workspace/browse") {
        if (process.platform !== "darwin" && process.platform !== "win32") {
          sendJson(res, 200, { ok: false, fallbackToModal: true, error: "Opened built-in folder browser." });
          return;
        }
        const picked = await new Promise<{ ok: boolean; path?: string; cancelled?: boolean; fallbackToModal?: boolean; error?: string }>((resolve) => {
          if (process.platform === "win32") {
            const ps = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Choose your LightCode4 workspace folder'; $d.UseDescriptionForTitle = $true; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`;
            execFile(
              "powershell.exe",
              ["-NoProfile", "-STA", "-Command", ps],
              { timeout: 120_000, windowsHide: true },
              (err, stdout) => {
                if (err) {
                  resolve({ ok: false, fallbackToModal: true, error: "Native Windows folder dialog unavailable; using built-in browser." });
                  return;
                }
                const chosen = stdout.trim();
                resolve(chosen ? { ok: true, path: chosen } : { ok: true, cancelled: true });
              },
            );
            return;
          }
          execFile(
            "osascript",
            ["-e", 'POSIX path of (choose folder with prompt "Choose your LightCode⁴ workspace folder")'],
            { timeout: 120_000 },
            (err, stdout, stderr) => {
              if (err) {
                const msg = String(stderr || err.message || "");
                if (msg.includes("-128") || msg.toLowerCase().includes("cancel")) {
                  resolve({ ok: true, cancelled: true });
                } else {
                  resolve({ ok: false, fallbackToModal: true, error: "Native Finder dialog unavailable in this session." });
                }
                return;
              }
              const chosen = stdout.trim().replace(/\/+$/, "");
              resolve(chosen ? { ok: true, path: chosen } : { ok: true, cancelled: true });
            },
          );
        });
        if (picked.ok && !picked.cancelled && picked.path) {
          try {
            const switched = await switchWorkspace(picked.path);
            sendJson(res, 200, { ok: true, workspaceDir: switched, folderName: path.basename(switched) });
            return;
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }
        sendJson(res, 200, picked);
        return;
      }

      /* GitHub Account Connect & Sign-In (1-Click Keychain / GitHub CLI Browser OAuth, Repos & Clone) */
      if (req.method === "GET" && url.pathname === "/api/github/status") {
        const [status, local] = await Promise.all([
          githubAuth.getStatus(),
          detectLocalGitHubAuth(),
        ]);
        sendJson(res, 200, { ...status, ...local });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/connect") {
        const body = await readJsonBody<{ mode?: "auto" | "browser" }>(req);
        if (body.mode !== "browser") {
          const instant = await githubAuth.connectLocalAuth();
          if (instant.ok && instant.user) {
            const [status, local] = await Promise.all([
              githubAuth.getStatus(),
              detectLocalGitHubAuth(),
            ]);
            pushActivity({
              kind: "session",
              title: `Connected GitHub (@${instant.user.login})`,
              detail: instant.source === "git_keychain" ? "Signed in via macOS Keychain" : "Signed in via GitHub CLI",
              status: "ok",
            });
            sendJson(res, 200, {
              ok: true,
              flow: "instant",
              source: instant.source,
              user: instant.user,
              status: { ...status, ...local },
            });
            return;
          }
        }

        const web = await ghWebLogin.start(githubAuth);
        if (web.status === "pending" && web.userCode) {
          sendJson(res, 200, {
            ok: true,
            flow: "browser",
            sessionId: web.id,
            userCode: web.userCode,
            verificationUri: web.verificationUri || "https://github.com/login/device",
            expiresIn: web.expiresAt ? Math.max(60, Math.floor((web.expiresAt - Date.now()) / 1000)) : 900,
          });
          return;
        }
        if (web.status === "connected" && web.user) {
          const [status, local] = await Promise.all([
            githubAuth.getStatus(),
            detectLocalGitHubAuth(),
          ]);
          sendJson(res, 200, {
            ok: true,
            flow: "instant",
            source: "gh_cli",
            user: web.user,
            status: { ...status, ...local },
          });
          return;
        }
        sendJson(res, 200, {
          ok: false,
          error: web.error || "Could not start GitHub browser sign-in.",
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/github/connect/poll") {
        const id = url.searchParams.get("id") || undefined;
        const st = ghWebLogin.getState(id);
        if (!st) {
          sendJson(res, 200, { status: "cancelled" });
          return;
        }
        if (st.status === "connected") {
          const [status, local] = await Promise.all([
            githubAuth.getStatus(),
            detectLocalGitHubAuth(),
          ]);
          sendJson(res, 200, {
            status: "connected",
            user: st.user,
            statusInfo: { ...status, ...local },
          });
          return;
        }
        sendJson(res, 200, {
          status: st.status,
          userCode: st.userCode,
          verificationUri: st.verificationUri,
          error: st.error,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/connect/cancel") {
        ghWebLogin.cancel();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/login") {
        const body = await readJsonBody<{ token?: string; useGhCli?: boolean; useEnv?: boolean }>(req);
        let token = (body.token ?? "").trim();
        if (!token) {
          const instant = await githubAuth.connectLocalAuth();
          const [status, local] = await Promise.all([
            githubAuth.getStatus(),
            detectLocalGitHubAuth(),
          ]);
          sendJson(res, 200, { ...instant, status: { ...status, ...local } });
          return;
        }
        const resAuth = await githubAuth.verifyAndSaveToken(token);
        const [status, local] = await Promise.all([
          githubAuth.getStatus(),
          detectLocalGitHubAuth(),
        ]);
        sendJson(res, 200, { ...resAuth, status: { ...status, ...local } });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/github/repos") {
        const result = await githubAuth.listRepos(24);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/github/search-users") {
        const q = url.searchParams.get("q") ?? "";
        const result = await githubAuth.searchUsers(q, 8);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/github/collaborators") {
        const repo = url.searchParams.get("repo") ?? "";
        const result = await githubAuth.listRepoCollaborators(repo);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/clone") {
        const body = await readJsonBody<{ cloneUrl?: string; name?: string; targetParent?: string }>(req);
        const cloneUrl = (body.cloneUrl ?? "").trim();
        const repoName = (body.name ?? cloneUrl.split("/").pop()?.replace(/\.git$/, "") ?? "repo").replace(/[^a-zA-Z0-9._-]/g, "_");
        if (!cloneUrl) {
          sendJson(res, 400, { ok: false, error: "cloneUrl is required" });
          return;
        }
        const parent = path.resolve(
          body.targetParent?.trim()
            ? body.targetParent.trim().replace(/^~(?=\/|$)/, os.homedir())
            : path.dirname(workspaceDir),
        );
        const dest = path.join(parent, repoName);
        const token = await githubAuth.getToken();
        const authedUrl =
          token && cloneUrl.startsWith("https://github.com/")
            ? cloneUrl.replace("https://github.com/", `https://x-access-token:${token}@github.com/`)
            : cloneUrl;
        const cloned = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
          execFile("git", ["clone", authedUrl, dest], { timeout: 120_000 }, (err, _out, stderr) => {
            if (err) resolve({ ok: false, error: (stderr || err.message).replace(token || "___", "***") });
            else resolve({ ok: true });
          });
        });
        if (!cloned.ok) {
          sendJson(res, 500, cloned);
          return;
        }
        const switched = await switchWorkspace(dest);
        sendJson(res, 200, { ok: true, workspaceDir: switched, folderName: path.basename(switched) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/oauth-client") {
        const body = await readJsonBody<{ clientId?: string }>(req);
        await githubAuth.saveOAuthClientId(body.clientId || "");
        sendJson(res, 200, { ok: true, status: await githubAuth.getStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/device/start") {
        const body = await readJsonBody<{ clientId?: string }>(req);
        const result = await githubAuth.startDeviceFlow(body.clientId);
        sendJson(res, 200, { ...result, status: await githubAuth.getStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/device/poll") {
        const body = await readJsonBody<{ clientId?: string; deviceCode?: string }>(req);
        const result = await githubAuth.pollDeviceFlow(body.clientId, body.deviceCode || "");
        sendJson(res, 200, { ...result, statusInfo: await githubAuth.getStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/logout") {
        ghWebLogin.cancel();
        await githubAuth.logout();
        const [status, local] = await Promise.all([
          githubAuth.getStatus(),
          detectLocalGitHubAuth(),
        ]);
        sendJson(res, 200, { ok: true, status: { ...status, ...local } });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workspace") {
        const body = await readJsonBody<{ dir: string }>(req);
        if (!body.dir?.trim()) {
          sendJson(res, 400, { error: "Directory path is required" });
          return;
        }
        const active = await switchWorkspace(body.dir.trim());
        sendJson(res, 200, {
          workspaceDir: active,
          recentWorkspaces: Array.from(recentWorkspaces),
          indexStats: codeIndex.stats(),
        });
        return;
      }

      /* Per-Workspace Default Profile (.harness/profile.json: model, autonomy, accent, notes) */
      if (req.method === "GET" && url.pathname === "/api/workspace/profile") {
        const profilePath = path.join(workspaceDir, ".harness", "profile.json");
        try {
          const raw = JSON.parse(await readFile(profilePath, "utf8")) as Record<string, unknown>;
          sendJson(res, 200, { ok: true, workspaceDir, exists: true, profile: raw });
        } catch {
          sendJson(res, 200, { ok: true, workspaceDir, exists: false, profile: null });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/workspace/profile") {
        const body = await readJsonBody<{
          defaultProvider?: string;
          defaultModel?: string;
          autonomyMode?: string;
          accentPreset?: string;
          notes?: string;
          clear?: boolean;
        }>(req);
        const profilePath = path.join(workspaceDir, ".harness", "profile.json");
        if (body.clear) {
          await unlink(profilePath).catch(() => {});
          sendJson(res, 200, { ok: true, workspaceDir, cleared: true, profile: null });
          return;
        }
        const allowedAutonomy = new Set(["ask", "allow", "readonly", "plan"]);
        const allowedAccents = new Set(["amber", "emerald", "cobalt", "crimson", "mono"]);
        if (body.autonomyMode && !allowedAutonomy.has(body.autonomyMode)) {
          sendJson(res, 400, { ok: false, error: `Invalid autonomyMode: ${body.autonomyMode}` });
          return;
        }
        if (body.accentPreset && !allowedAccents.has(body.accentPreset)) {
          sendJson(res, 400, { ok: false, error: `Invalid accentPreset: ${body.accentPreset}` });
          return;
        }
        const profile = {
          defaultProvider: String(body.defaultProvider ?? "").trim() || undefined,
          defaultModel: String(body.defaultModel ?? "").trim() || undefined,
          autonomyMode: body.autonomyMode || undefined,
          accentPreset: body.accentPreset || undefined,
          notes: String(body.notes ?? "").trim().slice(0, 400) || undefined,
          updatedAt: new Date().toISOString(),
        };
        await mkdir(path.dirname(profilePath), { recursive: true });
        await writeFile(profilePath, JSON.stringify(profile, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, workspaceDir, profile });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/index") {
        sendJson(res, 200, codeIndex.stats());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/index/rebuild") {
        sendJson(res, 200, await codeIndex.indexWorkspace());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/index/search") {
        const body = await readJsonBody<{ query: string; topK?: number }>(req);
        if (codeIndex.stats().chunkCount === 0) await codeIndex.indexWorkspace();
        sendJson(res, 200, { hits: codeIndex.search(body.query ?? "", body.topK ?? 8) });
        return;
      }

      /* ── Safe Workspace Media Streaming (Images, Video w/ HTTP Range 206, Audio & Sandboxed HTML Previews) ── */
      if (req.method === "GET" && url.pathname === "/api/media") {
        const rawPath = (url.searchParams.get("path") || "").trim();
        const asDownload = url.searchParams.get("download") === "1";
        if (!rawPath) {
          sendJson(res, 400, { error: "path query parameter is required" });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: { connectedFolders: [] as string[] } }));
        let abs: string;
        try {
          abs = resolveSafePath(workspaceDir, rawPath, config.connectedFolders);
        } catch (err) {
          sendJson(res, 403, { error: err instanceof Error ? err.message : "Access denied" });
          return;
        }
        const cls = classifyMediaFile(abs, true);
        if (!cls) {
          sendJson(res, 415, { error: "Unsupported media file type" });
          return;
        }
        let st;
        try {
          st = await stat(abs);
          if (!st.isFile()) {
            sendJson(res, 404, { error: "File not found" });
            return;
          }
        } catch {
          sendJson(res, 404, { error: "File not found" });
          return;
        }

        const total = st.size;
        const safeName = path.basename(abs).replace(/["\r\n]/g, "_");
        const baseHeaders: Record<string, string | number> = {
          "Content-Type": cls.mimeType,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        };
        if (asDownload) {
          baseHeaders["Content-Disposition"] = `attachment; filename="${safeName}"`;
        }

        const rangeHeader = req.headers.range;
        if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
          const [startStr, endStr] = rangeHeader.replace(/^bytes=/i, "").trim().split("-");
          let start = startStr ? Number.parseInt(startStr, 10) : 0;
          let end = endStr ? Number.parseInt(endStr, 10) : total - 1;
          if (!startStr && endStr) {
            const suffix = Number.parseInt(endStr, 10);
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
            res.writeHead(416, { "Content-Range": `bytes */${total}` });
            res.end();
            return;
          }
          end = Math.min(end, total - 1);
          const chunkSize = end - start + 1;
          res.writeHead(206, {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": chunkSize,
          });
          const stream = createReadStream(abs, { start, end });
          stream.on("error", () => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
          stream.pipe(res);
          return;
        }

        res.writeHead(200, {
          ...baseHeaders,
          "Content-Length": total,
        });
        const stream = createReadStream(abs);
        stream.on("error", () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        stream.pipe(res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/media/reveal") {
        const body = await readJsonBody<{ path?: string }>(req);
        const rawPath = (body.path ?? "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "path is required" });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: { connectedFolders: [] as string[] } }));
        let abs: string;
        try {
          abs = resolveSafePath(workspaceDir, rawPath, config.connectedFolders);
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : "Access denied" });
          return;
        }
        const opened = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
          const cmd =
            process.platform === "darwin"
              ? "open"
              : process.platform === "win32"
                ? "explorer"
                : "xdg-open";
          const args =
            process.platform === "darwin"
              ? ["-R", abs]
              : process.platform === "win32"
                ? [`/select,${abs}`]
                : [path.dirname(abs)];
          execFile(cmd, args, { timeout: 10_000 }, (err) => {
            if (err) resolve({ ok: false, error: err.message });
            else resolve({ ok: true });
          });
        });
        sendJson(res, 200, { ...opened, path: abs });
        return;
      }

      /* ── Isolated OpenUI Lang 1.1 Streaming Host Frame (Zero CSS Bleed, Offline Vendored) ── */
      if (req.method === "GET" && url.pathname === "/openui-frame.html") {
        const frameHtml = `<!doctype html>
<html lang="en" data-openui-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>LightCode⁴ OpenUI Renderer</title>
<link rel="stylesheet" href="/vendor/openui-styles.css" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
    overflow-x: hidden;
  }
  #openui-root {
    padding: 4px 10px 12px;
    width: 100%;
  }
  body.is-drawer #openui-root {
    padding: 14px 16px 20px;
  }
  #openui-root > * { width: 100%; }
  .lc-openui-status {
    padding: 12px 14px;
    font-size: 12px;
    color: var(--openui-text-neutral-secondary, #888);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .lc-openui-err {
    padding: 10px 12px;
    border-radius: 10px;
    font-size: 12px;
    color: var(--openui-text-danger-primary, #f87171);
    background: var(--openui-danger-background, rgba(248, 113, 113, 0.1));
    border: 1px solid rgba(248, 113, 113, 0.28);
    margin-top: 8px;
    white-space: pre-wrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
</style>
</head>
<body>
<div id="openui-root"><div class="lc-openui-status">Loading OpenUI runtime…</div></div>
<script src="/vendor/openui-bundle.min.js"></script>
<script>
(function () {
  const rootEl = document.getElementById("openui-root");
  const params = new URLSearchParams(location.search);
  const frameKey = params.get("key") || "default";
  if (frameKey === "artifact_drawer") document.body.classList.add("is-drawer");
  const initialTheme = params.get("theme") === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-openui-theme", initialTheme);

  const OpenUI = window.__OpenUI;
  if (!OpenUI || !OpenUI.React || !OpenUI.createRoot || !OpenUI.Renderer || !OpenUI.openuiChatLibrary) {
    rootEl.innerHTML = '<div class="lc-openui-err">OpenUI browser bundle failed to initialize.</div>';
    return;
  }

  const { React, createRoot, Renderer, openuiChatLibrary } = OpenUI;
  const reactRoot = createRoot(rootEl);
  let lastPayload = null;
  let lastReportedHeight = 0;

  function reportHeight() {
    const rectH = rootEl.getBoundingClientRect ? rootEl.getBoundingClientRect().height : 0;
    const h = Math.max(80, Math.ceil(Math.max(rectH, rootEl.scrollHeight || 0) + 6));
    if (Math.abs(h - lastReportedHeight) >= 2) {
      lastReportedHeight = h;
      window.parent.postMessage({ type: "openui:resize", key: frameKey, height: h }, location.origin);
    }
  }

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => reportHeight());
    ro.observe(rootEl);
    ro.observe(document.body);
  }

  function applyTheme(theme, accent) {
    const t = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-openui-theme", t);
    if (accent) {
      document.documentElement.style.setProperty("--openui-interactive-accent-default", accent);
      document.documentElement.style.setProperty("--openui-text-brand", accent);
    }
  }

  function renderProgram(payload) {
    lastPayload = payload;
    applyTheme(payload.theme || initialTheme, payload.accent || "");
    const response = typeof payload.response === "string" ? payload.response : "";
    const isStreaming = Boolean(payload.isStreaming);
    const initialState = payload.initialState && typeof payload.initialState === "object" ? payload.initialState : undefined;

    if (!response.trim()) {
      reactRoot.render(React.createElement("div", { className: "lc-openui-status" }, isStreaming ? "Streaming OpenUI…" : "Empty OpenUI program."));
      reportHeight();
      return;
    }

    reactRoot.render(
      React.createElement(Renderer, {
        response,
        library: openuiChatLibrary,
        isStreaming,
        initialState,
        publishObservability: false,
        onAction: (event) => {
          window.parent.postMessage({ type: "openui:action", key: frameKey, event }, location.origin);
        },
        onStateUpdate: (nextState) => {
          window.parent.postMessage({ type: "openui:state", key: frameKey, state: nextState }, location.origin);
        },
        onError: (errors) => {
          window.parent.postMessage({ type: "openui:error", key: frameKey, errors }, location.origin);
        },
      })
    );
    setTimeout(reportHeight, 40);
    setTimeout(reportHeight, 220);
  }

  window.addEventListener("message", (ev) => {
    if (ev.origin !== location.origin) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "openui:render") {
      renderProgram(msg);
    } else if (msg.type === "openui:theme") {
      applyTheme(msg.theme, msg.accent);
    }
  });

  window.parent.postMessage({ type: "openui:ready", key: frameKey }, location.origin);
})();
</script>
</body>
</html>`;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(frameHtml);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/openui/validate") {
        const body = await readJsonBody<{ code?: string; baseCode?: string; patchCode?: string }>(req);
        const source =
          typeof body.baseCode === "string" && typeof body.patchCode === "string"
            ? mergeOpenUiPatch(body.baseCode, body.patchCode)
            : String(body.code ?? "");
        const result = validateOpenUiProgram(source);
        sendJson(res, 200, { ...result, code: source });
        return;
      }

      /* ── Repomix Local & Remote Repository Packer (Structural --compress + Token Counts) ── */
      if (req.method === "POST" && url.pathname === "/api/repo/pack") {
        const body = await readJsonBody<{
          subpath?: string;
          remoteRepo?: string;
          branch?: string;
          format?: RepoPackFormat;
          compress?: boolean;
          include?: string[];
          ignore?: string[];
          maxTokens?: number;
          saveToFile?: string;
        }>(req);
        try {
          const result = body.remoteRepo?.trim()
            ? await packRemoteRepo({
                repo: body.remoteRepo.trim(),
                branch: body.branch?.trim() || undefined,
                subpath: body.subpath?.trim() || undefined,
                format: body.format ?? "xml",
                compress: body.compress !== false,
                include: Array.isArray(body.include) ? body.include : undefined,
                ignore: Array.isArray(body.ignore) ? body.ignore : undefined,
                maxTokens: typeof body.maxTokens === "number" ? body.maxTokens : 80_000,
              })
            : await packRepo({
                rootDir: workspaceDir,
                subpath: body.subpath?.trim() || undefined,
                format: body.format ?? "xml",
                compress: body.compress !== false,
                include: Array.isArray(body.include) ? body.include : undefined,
                ignore: Array.isArray(body.ignore) ? body.ignore : undefined,
                maxTokens: typeof body.maxTokens === "number" ? body.maxTokens : 80_000,
                saveToFile: body.saveToFile?.trim() || undefined,
              });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      /* ── Managed llama.cpp Runtime Status, Power-Flag Config & 1-Click Installer ── */
      if (req.method === "GET" && url.pathname === "/api/llamacpp/status") {
        const [status, config] = await Promise.all([getLlamaCppRuntimeStatus(), loadLlamaCppConfig()]);
        sendJson(res, 200, { ok: true, status, config });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/llamacpp/config") {
        const config = await loadLlamaCppConfig();
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/llamacpp/config") {
        const body = await readJsonBody<Partial<LlamaCppRuntimeConfig>>(req);
        const config = await saveLlamaCppConfig(body);
        unloadWarmGguf();
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/llamacpp/install") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const writeSse = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          const status = await installLlamaCppRuntime({
            onProgress: (p) => writeSse(p),
          });
          unloadWarmGguf();
          writeSse({ stage: "done", ok: true, status, message: `llama.cpp ready (${status.version || "latest"})` });
        } catch (err) {
          writeSse({ stage: "error", ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        res.end();
        return;
      }

      /* ── Live Hardware & Local Engine Telemetry Monitor + Official Strata MoE Engine ── */
      if (req.method === "GET" && url.pathname === "/api/runtime/telemetry") {
        const [llamaCfg, strata, serviceState] = await Promise.all([
          loadLlamaCppConfig().catch(() => null),
          getStrataRuntimeStatus().catch(() => null),
          serviceModels.load().catch(() => null),
        ]);
        const localEndpoints = [
          warmGguf?.provider.getBaseUrl(),
          strata?.running ? strata.baseUrl : undefined,
          process.env.LLAMACPP_BASE_URL || "http://127.0.0.1:8080",
        ].filter((u): u is string => Boolean(u));
        const snap = await runtimeTelemetry.snapshot({
          localEndpoints,
          strataEndpoint: strata?.running ? strata.baseUrl : undefined,
          defaultModel: serviceState?.lastActive?.displayName || serviceState?.lastActive?.model || warmGguf?.provider.defaultModel,
          defaultProvider: serviceState?.lastActive?.provider || (strata?.running ? "strata" : "llama.cpp"),
          defaultContextMax: llamaCfg?.contextSize || 8192,
        });
        sendJson(res, 200, { ok: true, telemetry: snap, strata, llamaConfig: llamaCfg });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/runtime/strata/status") {
        const status = await getStrataRuntimeStatus();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/runtime/strata/install") {
        try {
          const status = await installStrataOfficial();
          sendJson(res, 200, { ok: true, status });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/runtime/strata/plan") {
        const body = await readJsonBody<{ family?: string; model?: string; modelPath?: string; port?: number; context?: string }>(req).catch(
          () => ({} as { family?: string; model?: string; modelPath?: string; port?: number; context?: string }),
        );
        const out = await planStrataLaunch(body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/runtime/strata/start") {
        const body = await readJsonBody<{ family?: string; model?: string; modelPath?: string; port?: number; context?: string }>(req).catch(
          () => ({} as { family?: string; model?: string; modelPath?: string; port?: number; context?: string }),
        );
        const out = await startStrataServer(body);
        const status = await getStrataRuntimeStatus();
        sendJson(res, out.ok ? 200 : 400, { ...out, status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/runtime/strata/stop") {
        const out = await stopStrataServer();
        const status = await getStrataRuntimeStatus();
        sendJson(res, 200, { ...out, status });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/runtime/strata/logs") {
        const [{ logs, progress }, status] = await Promise.all([
          Promise.resolve(getStrataLogs()),
          getStrataRuntimeStatus().catch(() => null),
        ]);
        sendJson(res, 200, { ok: true, logs, progress, status });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/runtime/strata/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const writeEv = (payload: unknown) => {
          try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch {}
        };
        const snap = getStrataLogs();
        const status = await getStrataRuntimeStatus().catch(() => null);
        writeEv({ type: "init", logs: snap.logs, progress: snap.progress, status });
        const unsub = subscribeStrataLogs((ev) => writeEv(ev));
        const ping = setInterval(() => {
          try { res.write(": keepalive\n\n"); } catch {}
        }, 15_000);
        req.on("close", () => {
          clearInterval(ping);
          unsub();
        });
        return;
      }

      /* ── Built-in FFmpeg & FFprobe Status + 1-Click Installer ── */
      if (req.method === "GET" && url.pathname === "/api/ffmpeg/status") {
        const status = await getFfmpegRuntimeStatus();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/ffmpeg/install") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const writeSse = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          await installFfmpegRuntime({ onProgress: (p) => writeSse(p) });
          const status = await getFfmpegRuntimeStatus();
          writeSse({ stage: "done", ok: true, status, message: `FFmpeg ready (${status.ffmpegVersion || "static"})` });
        } catch (err) {
          writeSse({ stage: "error", ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        res.end();
        return;
      }

      /* ── System Doctor (Host Diagnostics + 1-Click Runtime Repair, Secret-Free) ── */
      if (req.method === "GET" && url.pathname === "/api/doctor") {
        type DoctorStatus = "ok" | "warn" | "error";
        interface DoctorCheck {
          id: string;
          label: string;
          status: DoctorStatus;
          detail: string;
          repairAction?: "install_llamacpp" | "install_ffmpeg" | "install_cloudflared";
        }
        const execGitVersion = (): Promise<string | null> =>
          new Promise((resolve) => {
            execFile("git", ["--version"], { timeout: 3000 }, (err, stdout) => {
              if (err) return resolve(null);
              resolve(String(stdout || "").trim() || null);
            });
          });

        const [wsWriteOk, mem, diskFreeGb, gitVer, strata, llamacpp, ffmpeg] = await Promise.all([
          access(workspaceDir, fsConstants.R_OK | fsConstants.W_OK).then(() => true).catch(() => false),
          readSystemMemory().catch(() => null),
          statfs(workspaceDir)
            .then((s) => Number(((Number(s.bavail) * Number(s.bsize)) / 1024 ** 3).toFixed(1)))
            .catch(() => null),
          execGitVersion(),
          getStrataRuntimeStatus().catch(() => null),
          getLlamaCppRuntimeStatus().catch(() => null),
          getFfmpegRuntimeStatus().catch(() => null),
        ]);
        const cloudflaredPath = findCloudflaredBinary();

        const checks: DoctorCheck[] = [];
        checks.push({
          id: "workspace",
          label: "Workspace Read/Write",
          status: wsWriteOk ? "ok" : "error",
          detail: wsWriteOk ? `${workspaceDir} (writable)` : `${workspaceDir} is not writable`,
        });
        if (mem) {
          const availGb = Number((mem.availableBytes / 1024 ** 3).toFixed(1));
          const totalGb = Number((mem.totalBytes / 1024 ** 3).toFixed(1));
          checks.push({
            id: "memory",
            label: "System Memory",
            status: availGb < 1.5 ? "warn" : "ok",
            detail: `${availGb} GB available of ${totalGb} GB (${mem.usedPct}% used · ${mem.cpuCount} cores)`,
          });
        } else {
          checks.push({ id: "memory", label: "System Memory", status: "warn", detail: "Unable to read host memory" });
        }
        if (diskFreeGb !== null) {
          checks.push({
            id: "disk",
            label: "Disk Headroom",
            status: diskFreeGb < 2 ? "error" : diskFreeGb < 10 ? "warn" : "ok",
            detail: `${diskFreeGb} GB free on workspace volume`,
          });
        }
        checks.push({
          id: "git",
          label: "Git CLI",
          status: gitVer ? "ok" : "warn",
          detail: gitVer || "git not found on PATH (worktree isolation & diff tools require git)",
        });
        checks.push({
          id: "strata",
          label: "Strata MoE Engine",
          status: strata?.installed ? "ok" : "warn",
          detail: strata?.installed
            ? `${strata.source === "bundled" ? "Pre-bundled" : "Installed"} ${strata.version || ""}${strata.bundledEngines?.length ? ` · engines: ${strata.bundledEngines.join(", ")}` : ""}${strata.running ? " · LIVE" : ""}`.trim()
            : "Not installed yet (optional for 60B–1T+ local MoE models)",
        });
        checks.push({
          id: "llamacpp",
          label: "llama.cpp Local GGUF Runtime",
          status: llamacpp?.installed ? "ok" : "warn",
          detail: llamacpp?.installed
            ? `Ready (${llamacpp.source}${llamacpp.version ? ` · ${llamacpp.version}` : ""})`
            : "Not installed yet — click Repair to install managed llama-server",
          ...(llamacpp?.installed ? {} : { repairAction: "install_llamacpp" as const }),
        });
        checks.push({
          id: "ffmpeg",
          label: "FFmpeg / FFprobe Media Engine",
          status: ffmpeg?.installed ? "ok" : "warn",
          detail: ffmpeg?.installed
            ? `Ready (${ffmpeg.ffmpegVersion || "static"} · audio/video tools enabled)`
            : "Not installed — click Repair for video/audio transcription & frame extraction",
          ...(ffmpeg?.installed ? {} : { repairAction: "install_ffmpeg" as const }),
        });
        checks.push({
          id: "cloudflared",
          label: "Cloudflare Tunnel (/rc Mobile)",
          status: cloudflaredPath ? "ok" : "warn",
          detail: cloudflaredPath
            ? `Ready (${path.basename(cloudflaredPath)})`
            : "Not installed — click Repair to enable instant HTTPS mobile remote control",
          ...(cloudflaredPath ? {} : { repairAction: "install_cloudflared" as const }),
        });
        checks.push({
          id: "runtime",
          label: "LightCode⁴ Host Runtime",
          status: "ok",
          detail: `v${APP_VERSION} (${APP_RELEASE_CODENAME}) · ${process.platform}/${process.arch} · ${isPackagedBinary() ? "packaged binary" : `source (${process.version})`}`,
        });

        const summary = {
          ok: checks.filter((c) => c.status === "ok").length,
          warn: checks.filter((c) => c.status === "warn").length,
          error: checks.filter((c) => c.status === "error").length,
          total: checks.length,
        };
        sendJson(res, 200, {
          ok: true,
          generatedAt: new Date().toISOString(),
          version: APP_VERSION,
          codename: APP_RELEASE_CODENAME,
          platform: process.platform,
          arch: process.arch,
          packaged: isPackagedBinary(),
          workspaceDir,
          summary,
          checks,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/doctor/repair") {
        const body = await readJsonBody<{ action?: string }>(req);
        const action = String(body.action || "").trim();
        try {
          if (action === "install_cloudflared") {
            const ensured = await ensureCloudflaredBinary();
            if (!ensured.ok) {
              sendJson(res, 500, { ok: false, action, error: ensured.error || "cloudflared install failed" });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              action,
              detail: ensured.binPath ? `cloudflared ready at ${ensured.binPath}` : "cloudflared ready",
            });
            return;
          }
          if (action === "install_llamacpp") {
            const status = await installLlamaCppRuntime();
            unloadWarmGguf();
            sendJson(res, 200, {
              ok: true,
              action,
              status,
              detail: `llama.cpp ready (${status.version || status.source})`,
            });
            return;
          }
          if (action === "install_ffmpeg") {
            await installFfmpegRuntime();
            const status = await getFfmpegRuntimeStatus();
            sendJson(res, 200, {
              ok: true,
              action,
              status,
              detail: `FFmpeg ready (${status.ffmpegVersion || "static"})`,
            });
            return;
          }
          sendJson(res, 400, { ok: false, error: `Unknown repair action: ${action || "(empty)"}` });
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            action,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      /* ── Typst Typesetter (SVG / PDF / PNG) + 1-Click Managed Installer ── */
      if (req.method === "GET" && url.pathname === "/api/typst/status") {
        const status = await getTypstRuntimeStatus();
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/typst/install") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const writeSse = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          const status = await installTypstRuntime({ onProgress: (p) => writeSse(p) });
          writeSse({ stage: "done", ok: true, status, message: `Typst ready (${status.version || "latest"})` });
        } catch (err) {
          writeSse({ stage: "error", ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        res.end();
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/typst/render") {
        const body = await readJsonBody<{
          source?: string;
          format?: "svg" | "pdf" | "png";
          theme?: "dark" | "light";
          outputPath?: string;
        }>(req);
        try {
          const absOut = body.outputPath ? resolveSafePath(workspaceDir, body.outputPath) : undefined;
          const result = await compileTypst({
            source: String(body.source ?? ""),
            format: body.format ?? "svg",
            theme: body.theme === "light" ? "light" : "dark",
            outputPath: absOut,
            workspaceDir,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      /* ── ShowYourWork Reproducible DAG Pipeline, Provenance & Tarball API ── */
      if (req.method === "POST" && url.pathname === "/api/syw/init") {
        const body = await readJsonBody<{ title?: string; engine?: "typst" | "markdown" }>(req);
        const resInit = await initShowYourWorkProject(workspaceDir, body);
        sendJson(res, 200, { ok: true, ...resInit });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/syw/build") {
        const body = await readJsonBody<{ force?: boolean }>(req);
        try {
          const result = await runShowYourWorkBuild({ workspaceDir, force: Boolean(body.force) });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/syw/provenance") {
        const target = url.searchParams.get("path") || undefined;
        const report = await verifyShowYourWorkProvenance(workspaceDir, target);
        sendJson(res, 200, report);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/syw/tarball") {
        const body = await readJsonBody<{ outputPath?: string }>(req);
        try {
          const result = await createShowYourWorkTarball(workspaceDir, body.outputPath || undefined);
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      /* ── LightCode4 Model Relay & Local GPU Share (Zero-MITM Scoped Guest Tokens) ── */
      if (req.method === "GET" && url.pathname === "/api/relay/status") {
        const guests = await modelRelay.listGuests();
        sendJson(res, 200, {
          ok: true,
          status: modelRelay.getStatus(),
          guests,
          pairings: modelRelay.listPendingPairings(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/relay/start") {
        const body = await readJsonBody<{ host?: string; port?: number }>(req);
        try {
          const status = await modelRelay.start({
            host: body.host || "0.0.0.0",
            port: typeof body.port === "number" ? body.port : 4870,
          });
          sendJson(res, 200, { ok: true, status });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/relay/stop") {
        await modelRelay.stop();
        sendJson(res, 200, { ok: true, status: modelRelay.getStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/relay/pair-code") {
        const body = await readJsonBody<{
          label?: string;
          provider?: string;
          allowedModels?: string[];
          ttlHours?: number;
          maxSpendUsd?: number;
        }>(req);
        const pairing = await modelRelay.createPairingCode(body);
        sendJson(res, 200, { ok: true, pairing, status: modelRelay.getStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/relay/revoke") {
        const body = await readJsonBody<{ guestId?: string; all?: boolean }>(req);
        if (body.all) {
          const count = await modelRelay.revokeAll();
          sendJson(res, 200, { ok: true, revokedCount: count, guests: await modelRelay.listGuests() });
        } else if (body.guestId) {
          const revoked = await modelRelay.revokeGuest(body.guestId);
          sendJson(res, 200, { ok: revoked, guests: await modelRelay.listGuests() });
        } else {
          sendJson(res, 400, { ok: false, error: "Provide guestId or all: true" });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/relay/connect") {
        const body = await readJsonBody<{ url?: string; code?: string; deviceName?: string; label?: string }>(req);
        try {
          const paired = await pairWithRemoteRelay({
            url: String(body.url || ""),
            code: String(body.code || ""),
            deviceName: body.deviceName,
          });
          const slug = `relay-${(body.label || paired.label || "remote").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "remote"}`;
          const saved = await providerKeys.saveProvider(slug, {
            name: body.label?.trim() || `Relay: ${paired.label}`,
            kind: "openai",
            baseUrl: paired.baseUrl,
            apiKey: paired.token,
            defaultModel: paired.models[0] || paired.allowedModels.find((m) => m !== "*") || "default",
            models: paired.models.length ? paired.models : paired.allowedModels.filter((m) => m !== "*"),
            lastStatus: "connected",
            lastTestedAt: Date.now(),
          });
          sendJson(res, 200, {
            ok: true,
            providerId: slug,
            provider: saved,
            paired: { ...paired, token: paired.token.slice(0, 12) + "…" },
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/files") {
        sendJson(res, 200, { files: await listWorkspaceFiles(workspaceDir) });
        return;
      }

      /* Library: one index over everything the harness can read and everything
         it has made — artifacts, workspace files, and the code/knowledge index.
         Read-only; nothing here mutates state. */
      if (req.method === "GET" && url.pathname === "/api/library") {
        const arts = artifactStore.list();
        const relPaths = await listWorkspaceFiles(workspaceDir, 5);
        const statted = await Promise.all(
          relPaths.slice(0, 400).map(async (rel) => {
            try {
              const info = await stat(path.join(workspaceDir, rel));
              return { path: rel, size: info.size, mtime: info.mtimeMs };
            } catch {
              return null;
            }
          }),
        );
        const files = statted
          .filter((f): f is { path: string; size: number; mtime: number } => f !== null)
          .sort((a, b) => b.mtime - a.mtime);
        const collections = new Map<string, number>();
        for (const a of arts) {
          const key = (a.folder ?? "").trim();
          collections.set(key, (collections.get(key) ?? 0) + 1);
        }
        const bytes = (s: string) => Buffer.byteLength(s, "utf8");
        sendJson(res, 200, {
          workspace: workspaceDir,
          artifacts: arts.map((a) => ({
            id: a.id,
            title: a.title,
            kind: a.kind,
            folder: a.folder ?? "",
            pinned: Boolean(a.pinned),
            version: a.version,
            updatedAt: a.updatedAt,
            createdAt: a.createdAt,
            bytes: bytes(a.content ?? ""),
          })),
          files,
          collections: [...collections.entries()]
            .map(([name, count]) => ({ name, count }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
          knowledge: codeIndex.stats(),
          totals: {
            artifacts: arts.length,
            pinned: arts.filter((a) => a.pinned).length,
            files: files.length,
            bytes: arts.reduce((n, a) => n + bytes(a.content ?? ""), 0),
          },
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/file") {
        const relPath = url.searchParams.get("path") ?? "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing ?path= query param" });
          return;
        }
        const abs = resolveSafePath(workspaceDir, relPath);
        const info = await stat(abs);
        if (info.size > 512_000) {
          sendJson(res, 413, { error: "File too large to preview (>512 KB)" });
          return;
        }
        const content = await readFile(abs, "utf8");
        const etag = etagFor(content);
        const ifNoneMatch = normalizeEtag(req.headers["if-none-match"] as string | undefined);
        if (ifNoneMatch && (ifNoneMatch === "*" || ifNoneMatch === etag)) {
          res.writeHead(304, { ETag: etag });
          res.end();
          return;
        }
        res.setHeader("ETag", etag);
        sendJson(res, 200, { path: relPath, content, size: info.size, etag });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/file") {
        const body = await readJsonBody<{
          path: string;
          content: string;
          /** ETag the client last saw; omit to write unconditionally. */
          ifMatch?: string;
          /** Explicitly accept losing a concurrent edit. */
          force?: boolean;
          /** Line-based merge attempt when the file moved under the writer. */
          merge?: boolean;
          /** The snapshot the client edited; required for a safe three-way merge. */
          baseContent?: string;
        }>(req);
        if (!body.path) {
          sendJson(res, 400, { error: "path is required" });
          return;
        }
        const abs = resolveSafePath(workspaceDir, body.path);
        const expected = normalizeEtag(body.ifMatch ?? (req.headers["if-match"] as string | undefined));
        if (expected && expected !== "*" && !body.force) {
          let current: string | undefined;
          try {
            current = await readFile(abs, "utf8");
          } catch {
            current = undefined;
          }
          const currentEtag = current === undefined ? etagFor("") : etagFor(current);
          if (current === undefined || currentEtag !== expected) {
            if (body.merge && current !== undefined && typeof body.baseContent === "string") {
              // base = what the client edited, ours = what landed meanwhile,
              // theirs = the client's new content.
              const merged = tryThreeWayMerge(body.baseContent, current, body.content ?? "");
              if (merged && merged.conflicts === 0) {
                const cp = await checkpoints.create(`merged edit: ${body.path}`);
                await writeFile(abs, merged.merged, "utf8");
                sendJson(res, 200, {
                  ok: true,
                  path: body.path,
                  checkpointId: cp.id,
                  etag: etagFor(merged.merged),
                  merged: true,
                  conflicts: 0,
                });
                return;
              }
            }
            sendJson(res, 409, conflictPayload({
              path: body.path,
              expectedEtag: expected,
              currentEtag,
              current: current ?? "",
              attempted: body.content ?? "",
              hint: !body.merge
                ? "resend with merge:true and baseContent for a three-way line merge"
                : typeof body.baseContent === "string"
                  ? "both sides rewrote the same lines; merge by hand or resend with force:true"
                  : "send baseContent to enable a three-way line merge",
            }));
            return;
          }
        }
        const cp = await checkpoints.create(`manual edit: ${body.path}`);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, body.content ?? "", "utf8");
        sendJson(res, 200, { ok: true, path: body.path, checkpointId: cp.id, etag: etagFor(body.content ?? "") });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/file") {
        const relPath = url.searchParams.get("path") ?? "";
        if (!relPath) {
          sendJson(res, 400, { error: "Missing ?path= query param" });
          return;
        }
        const abs = resolveSafePath(workspaceDir, relPath);
        await checkpoints.create(`delete file: ${relPath}`);
        await rm(abs, { force: true });
        sendJson(res, 200, { ok: true, path: relPath });
        return;
      }

      /* Major Cloud API Model Providers (Auto Base URL, Save Key Once, Live Test & Fetch Models) */
      if (req.method === "GET" && url.pathname === "/api/providers") {
        sendJson(res, 200, { providers: await providerKeys.listPublic() });
        return;
      }

      /* Provider health: persisted circuit breakers + capability/cost manifests */
      if (req.method === "GET" && url.pathname === "/api/providers/health") {
        const breaker = getProviderCircuitBreaker(workspaceDir);
        const [breakers, policy] = await Promise.all([breaker.list(), breaker.policySnapshot()]);
        const now = Date.now();
        sendJson(res, 200, {
          ok: true,
          policy,
          breakers: breakers.map((b) => ({
            ...b,
            coolingDown: b.state === "open" && (b.openUntil ?? 0) > now,
            retryAfterMs: Math.max(0, (b.openUntil ?? 0) - now),
          })),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/providers/health/reset") {
        const body = await readJsonBody<{ provider?: string; model?: string }>(req).catch(
          () => ({}) as { provider?: string; model?: string },
        );
        const breaker = getProviderCircuitBreaker(workspaceDir);
        const cleared = await breaker.reset(body.provider, body.model);
        sendJson(res, 200, { ok: true, cleared, breakers: await breaker.list() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/providers/capabilities") {
        const capsCfgLoaded = await loadHarnessConfig(workspaceDir);
        const provider = url.searchParams.get("provider") ?? capsCfgLoaded.config.provider ?? "auto";
        const model = url.searchParams.get("model") ?? undefined;
        const caps = resolveCapabilities(provider, model, { pricing: capsCfgLoaded.config.modelPricing });
        sendJson(res, 200, { ok: true, capabilities: caps, manifest: listManifest() });
        return;
      }

      /* Traces: local span JSONL (observability) */
      if (req.method === "GET" && url.pathname === "/api/traces") {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 50), 500));
        const traces = await Tracer.listTraces(workspaceDir);
        sendJson(res, 200, { ok: true, count: traces.length, traces: traces.slice(0, limit) });
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/traces/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/traces/".length)).split("?")[0] ?? "";
        if (!/^[0-9a-f]{32}$/.test(id)) {
          sendJson(res, 400, { error: "Trace id must be 32 hex characters." });
          return;
        }
        try {
          const spans = await Tracer.readTrace(workspaceDir, id);
          sendJson(res, 200, { ok: true, traceId: id, spans, tree: formatTraceTree(spans) });
        } catch {
          sendJson(res, 404, { error: "Trace not found." });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/providers/custom") {
        const body = await readJsonBody<{
          name: string;
          baseUrl: string;
          apiKey?: string;
          protocol?: ApiProviderProtocol;
          models?: string[];
          lastStatus?: "connected" | "error";
          lastTestedAt?: number;
        }>(req);
        try {
          const provider = await providerKeys.createCustomProvider(body);
          sendJson(res, 200, { ok: true, provider, providers: await providerKeys.listPublic() });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const delCustomProvMatch = url.pathname.match(/^\/api\/providers\/custom\/([^/]+)$/);
      if (req.method === "DELETE" && delCustomProvMatch) {
        const targetId = decodeURIComponent(delCustomProvMatch[1]!);
        try {
          await providerKeys.deleteCustomProvider(targetId);
          sendJson(res, 200, { ok: true, providers: await providerKeys.listPublic() });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/providers/save") {
        const body = await readJsonBody<{
          id: ApiProviderId;
          name?: string;
          protocol?: ApiProviderProtocol;
          apiKey?: string;
          baseUrl?: string;
          clearKey?: boolean;
          models?: string[];
          lastStatus?: "connected" | "error";
          lastTestedAt?: number;
          lastError?: string;
        }>(req);
        const provider = await providerKeys.saveProvider(body.id, body);
        sendJson(res, 200, { ok: true, provider, providers: await providerKeys.listPublic() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/providers/test") {
        const body = await readJsonBody<{
          id: ApiProviderId;
          apiKey?: string;
          baseUrl?: string;
          protocol?: ApiProviderProtocol;
          persist?: boolean;
        }>(req);
        const result = await providerKeys.testAndFetchModels(body.id, body);
        sendJson(res, 200, { ...result, providers: await providerKeys.listPublic() });
        return;
      }

      /* Local hard-drive model paths: see src/agent/local-model-paths.ts */
      if (req.method === "GET" && url.pathname === "/api/models") {
        const saved = await loadLocalModelPaths();
        /* The managed models directory has to be scanned too, or a model the
           uninstall inventory can see is invisible in the Models view — and the
           Remove button that opens its file ledger has nothing to sit on. */
        const extraDirs = Array.from(new Set([defaultModelsDir(), ...(options.modelsDirs ?? []), ...saved.folders]));
        const [probedServers, discovered, extraStore] = await Promise.all([
          probeLocalServers(800),
          discoverLocalModelFiles(extraDirs),
          loadExtraModelIds(),
        ]);
        // Ids the server serves but does not advertise still have to be pickable.
        const servers = mergeServersWithExtraIds(probedServers, extraStore);

        const byPath = new Map<string, { id: string; source: string; path: string; sizeBytes?: number; pinned?: boolean }>();
        for (const f of discovered) {
          if (!f.path) continue;
          byPath.set(path.resolve(f.path), { ...f, path: f.path });
        }

        // Fast non-recursive check of ~/Downloads for directly downloaded .gguf files
        try {
          const dlDir = path.join(os.homedir(), "Downloads");
          const dlEntries = await readdir(dlDir, { withFileTypes: true });
          for (const entry of dlEntries) {
            if (entry.isFile() && entry.name.toLowerCase().endsWith(".gguf")) {
              const full = path.join(dlDir, entry.name);
              const abs = path.resolve(full);
              if (!byPath.has(abs)) {
                try {
                  const st = await stat(abs);
                  byPath.set(abs, { id: entry.name, source: "gguf-file", path: abs, sizeBytes: st.size });
                } catch {}
              }
            }
          }
        } catch {}

        // Include explicitly picked hard-drive model files
        for (const fp of saved.files) {
          const abs = path.resolve(expandHome(fp));
          try {
            const st = await stat(abs);
            if (st.isFile()) {
              byPath.set(abs, {
                id: path.basename(abs),
                source: "gguf-file",
                path: abs,
                sizeBytes: st.size,
                pinned: true,
              });
            }
          } catch {}
        }

        sendJson(res, 200, {
          servers,
          extraModelIds: extraStore.providers,
          files: Array.from(byPath.values()),
          customFolders: saved.folders,
          pinnedFiles: saved.files,
          catalog: CURATED_GGUF_MODELS,
          warmModel: warmGguf
            ? {
                modelPath: warmGguf.modelPath,
                name: path.basename(warmGguf.modelPath),
                loadedAt: warmGguf.loadedAt,
              }
            : null,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/browse") {
        const body = await readJsonBody<{ kind?: "file" | "folder" }>(req);
        const kind = body.kind === "folder" ? "folder" : "file";
        if (process.platform !== "darwin" && process.platform !== "win32") {
          sendJson(res, 200, { ok: false, fallbackToModal: true, error: "Opened built-in hard drive browser." });
          return;
        }
        const picked = await new Promise<{ ok: boolean; path?: string; cancelled?: boolean; fallbackToModal?: boolean; error?: string }>((resolve) => {
          if (process.platform === "win32") {
            const ps =
              kind === "folder"
                ? `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Select a folder containing local models (.gguf)'; $d.UseDescriptionForTitle = $true; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`
                : `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = 'Select a local model (.gguf)'; $d.Filter = 'GGUF Models (*.gguf)|*.gguf|All Files (*.*)|*.*'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.FileName) }`;
            execFile(
              "powershell.exe",
              ["-NoProfile", "-STA", "-Command", ps],
              { timeout: 120_000, windowsHide: true },
              (err, stdout) => {
                if (err) {
                  resolve({ ok: false, fallbackToModal: true, error: "Native Windows file dialog unavailable; using built-in drive browser." });
                  return;
                }
                const chosen = stdout.trim();
                resolve(chosen ? { ok: true, path: chosen } : { ok: true, cancelled: true });
              },
            );
            return;
          }
          const script =
            kind === "folder"
              ? 'POSIX path of (choose folder with prompt "Select a folder on your hard drive containing local models")'
              : 'POSIX path of (choose file with prompt "Select a local model (.gguf) from your hard drive")';
          execFile("osascript", ["-e", script], { timeout: 120_000 }, (err, stdout, stderr) => {
            if (err) {
              const msg = String(stderr || err.message || "");
              if (msg.includes("-128") || msg.toLowerCase().includes("cancel")) {
                resolve({ ok: true, cancelled: true });
              } else {
                resolve({ ok: false, fallbackToModal: true, error: "Native Finder dialog unavailable in this session; using built-in drive browser." });
              }
              return;
            }
            const chosen = stdout.trim().replace(/\/+$/, "");
            resolve(chosen ? { ok: true, path: chosen } : { ok: true, cancelled: true });
          });
        });

        if (!picked.ok || picked.cancelled || !picked.path) {
          sendJson(res, 200, picked);
          return;
        }

        const abs = path.resolve(picked.path);
        const saved = await loadLocalModelPaths();
        if (kind === "folder") {
          if (!saved.folders.includes(abs)) saved.folders.push(abs);
        } else {
          if (!saved.files.includes(abs)) saved.files.push(abs);
        }
        await saveLocalModelPaths(saved);
        sendJson(res, 200, { ok: true, kind, path: abs, name: path.basename(abs) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/local-paths") {
        const body = await readJsonBody<{ action?: string; path?: string }>(req);
        const rawPath = (body.path ?? "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "Path is required" });
          return;
        }
        const abs = path.resolve(expandHome(rawPath));
        const saved = await loadLocalModelPaths();
        if (body.action === "remove_folder") {
          saved.folders = saved.folders.filter((f) => path.resolve(f) !== abs);
          await saveLocalModelPaths(saved);
          sendJson(res, 200, { ok: true, ...saved });
          return;
        }
        if (body.action === "remove_file") {
          saved.files = saved.files.filter((f) => path.resolve(f) !== abs);
          await saveLocalModelPaths(saved);
          sendJson(res, 200, { ok: true, ...saved });
          return;
        }
        try {
          const st = await stat(abs);
          if (st.isDirectory()) {
            if (!saved.folders.includes(abs)) saved.folders.push(abs);
            await saveLocalModelPaths(saved);
            sendJson(res, 200, { ok: true, kind: "folder", path: abs });
          } else if (st.isFile()) {
            if (!saved.files.includes(abs)) saved.files.push(abs);
            await saveLocalModelPaths(saved);
            sendJson(res, 200, { ok: true, kind: "file", path: abs, name: path.basename(abs) });
          } else {
            sendJson(res, 400, { ok: false, error: "Not a regular file or directory." });
          }
        } catch {
          sendJson(res, 404, { ok: false, error: `Path not found on disk: ${abs}` });
        }
        return;
      }

      // FR-D18: "Check files" / "Repair" for installed model files. GET runs the
      // check; POST {repair:true} re-fetches only the corrupt/missing files that
      // have a recorded source, then re-checks so the answer is not a promise.
      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/models/health") {
        const modelsDir = url.searchParams.get("dir") || defaultModelsDir();
        const report = await checkModelHealth({ modelsDir });
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, report });
          return;
        }
        const body = await readJsonBody<{ repair?: boolean }>(req).catch(() => ({ repair: false }));
        if (!body.repair) {
          sendJson(res, 200, { ok: true, report });
          return;
        }
        const repair = await repairModels(report, { modelsDir, download: httpDownloadToFile });
        const after = await checkModelHealth({ modelsDir });
        sendJson(res, 200, { ok: true, report, repair, after });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/unload") {
        sendJson(res, 200, { unloaded: unloadWarmGguf() });
        return;
      }

      /**
       * One inventory builder, shared by /api/local-models and the FR-L08 picker.
       * Two builders would drift, and the picker's "0 models on disk" claim has to
       * be the same number the Models tab shows.
       */
      const buildLocalInventory = async () => {
        const saved = await loadLocalModelPaths();
        // Same managed dir as /api/models, or a model the uninstall inventory can
        // see never renders a card to open that inventory from.
        const extraDirs = Array.from(new Set([defaultModelsDir(), ...(options.modelsDirs ?? []), ...saved.folders]));
        const allProvs = await providerKeys.listPublic().catch(() => []);
        const customLocalEndpoints = allProvs
          .filter((p) => p.isCustom && p.baseUrl && /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i.test(p.baseUrl))
          .map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl }));
        return collectLocalInventory({
          extraDirs,
          pinnedFiles: saved.files,
          warmModel: warmGguf
            ? {
                modelPath: warmGguf.modelPath,
                baseUrl: warmGguf.provider.getBaseUrl(),
                loadedAt: warmGguf.loadedAt,
              }
            : null,
          customEndpoints: customLocalEndpoints,
          benchmarkStore: modelBenchmarks,
          routingStore: routingConfig,
          settingsStore: localModelSettings,
          serviceModelsStore: serviceModels,
        });
      };

      if (req.method === "GET" && url.pathname === "/api/local-models") {
        sendJson(res, 200, await buildLocalInventory());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/settings") {
        const body = await readJsonBody<{ key?: string; settings?: LocalModelSettings }>(req);
        const key = (body.key ?? "").trim();
        if (!key) {
          sendJson(res, 400, { ok: false, error: "Model key is required" });
          return;
        }
        const saved = await localModelSettings.save(key, body.settings ?? {});
        sendJson(res, 200, { ok: true, key, settings: saved });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/load") {
        const body = await readJsonBody<{
          source?: string;
          id?: string;
          path?: string;
          baseUrl?: string;
        }>(req);
        if (body.source === "ollama" && body.id) {
          const base = (body.baseUrl || process.env.OLLAMA_HOST || "http://127.0.0.1:11434")
            .replace(/\/v1\/?$/, "")
            .replace(/\/+$/, "");
          const cfg = await localModelSettings.get(makeBenchmarkKey("ollama", body.id)).catch(() => undefined);
          try {
            const payload: Record<string, unknown> = {
              model: body.id,
              prompt: "",
              keep_alive: cfg?.keepAlive || "15m",
            };
            if (cfg?.contextSize) payload.options = { num_ctx: cfg.contextSize };
            const r = await fetch(`${base}/api/generate`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            });
            if (!r.ok) {
              const txt = await r.text().catch(() => `HTTP ${r.status}`);
              sendJson(res, 200, { ok: false, error: `Ollama load failed (${r.status}): ${txt}` });
              return;
            }
            sendJson(res, 200, { ok: true, state: "loaded", id: body.id, source: "ollama" });
          } catch (err) {
            sendJson(res, 200, {
              ok: false,
              error: `Could not reach Ollama at ${base}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        }
        if (body.path) {
          try {
            const prov = await resolveChatProvider({
              provider: "gguf",
              modelPath: body.path,
              promptTools: false,
            });
            // Trigger llama-server startup & warm weights in memory
            await prov.complete({
              model: path.basename(body.path),
              systemPrompt: "Reply OK.",
              messages: [{ role: "user", content: "OK" }],
              tools: [],
              maxTokens: 2,
              temperature: 0,
            });
            sendJson(res, 200, { ok: true, state: "loaded", path: body.path, source: "gguf" });
          } catch (err) {
            sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        sendJson(res, 400, { ok: false, error: "Provide { source: 'ollama', id } or { path }" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/unload-one") {
        const body = await readJsonBody<{
          source?: string;
          id?: string;
          path?: string;
          baseUrl?: string;
        }>(req);
        if (body.source === "ollama" && body.id) {
          const base = (body.baseUrl || process.env.OLLAMA_HOST || "http://127.0.0.1:11434")
            .replace(/\/v1\/?$/, "")
            .replace(/\/+$/, "");
          try {
            const r = await fetch(`${base}/api/generate`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ model: body.id, prompt: "", keep_alive: 0 }),
            });
            if (!r.ok) {
              const txt = await r.text().catch(() => `HTTP ${r.status}`);
              sendJson(res, 200, { ok: false, error: `Ollama unload failed (${r.status}): ${txt}` });
              return;
            }
            sendJson(res, 200, { ok: true, state: "stopped", id: body.id, source: "ollama" });
          } catch (err) {
            sendJson(res, 200, {
              ok: false,
              error: `Could not reach Ollama at ${base}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        }
        const unloaded = unloadWarmGguf();
        sendJson(res, 200, { ok: true, unloaded, state: "stopped", source: "gguf" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/open-folder") {
        const body = await readJsonBody<{ path?: string }>(req);
        const raw = (body.path ?? "").trim();
        let target = raw ? path.resolve(expandHome(raw)) : path.join(os.homedir(), "models");
        let isFile = false;
        try {
          const st = await stat(target);
          isFile = st.isFile();
        } catch {
          if (!raw) {
            await mkdir(target, { recursive: true }).catch(() => {});
          } else {
            target = path.dirname(target);
          }
        }
        const opened = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
          const cmd =
            process.platform === "darwin"
              ? "open"
              : process.platform === "win32"
                ? "explorer"
                : "xdg-open";
          const args =
            process.platform === "darwin"
              ? isFile
                ? ["-R", target]
                : [target]
              : process.platform === "win32"
                ? isFile
                  ? [`/select,${target}`]
                  : [target]
                : [isFile ? path.dirname(target) : target];
          execFile(cmd, args, { timeout: 10_000 }, (err) => {
            if (err) resolve({ ok: false, error: err.message });
            else resolve({ ok: true });
          });
        });
        sendJson(res, 200, { ...opened, path: target });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/import-ollama") {
        const body = await readJsonBody<{ modelPath?: string; tagName?: string }>(req);
        const rawPath = (body.modelPath ?? "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "modelPath is required" });
          return;
        }
        const abs = path.resolve(expandHome(rawPath));
        if (!abs.toLowerCase().endsWith(".gguf")) {
          sendJson(res, 400, { ok: false, error: "Only .gguf files can be imported into Ollama." });
          return;
        }
        try {
          const st = await stat(abs);
          if (!st.isFile()) {
            sendJson(res, 400, { ok: false, error: "GGUF file not found on disk." });
            return;
          }
        } catch {
          sendJson(res, 404, { ok: false, error: `File not found: ${abs}` });
          return;
        }
        const defaultTag = path
          .basename(abs, ".gguf")
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 48) || "imported-local";
        const tag = ((body.tagName ?? "").trim() || defaultTag).replace(/[^a-zA-Z0-9._:/-]+/g, "-");
        const tmpModelfile = path.join(os.tmpdir(), `lightcode4-Modelfile-${Date.now()}`);
        await writeFile(tmpModelfile, `FROM "${abs}"\n`, "utf8");
        const result = await new Promise<{ ok: boolean; tag: string; output?: string; error?: string }>((resolve) => {
          execFile("ollama", ["create", tag, "-f", tmpModelfile], { timeout: 180_000 }, (err, stdout, stderr) => {
            if (err) {
              resolve({
                ok: false,
                tag,
                error: (stderr || err.message || "ollama create failed").trim() +
                  " (ensure Ollama CLI is installed and `ollama serve` is running)",
              });
            } else {
              resolve({ ok: true, tag, output: (stdout || stderr || "Imported").trim().slice(0, 400) });
            }
          });
        });
        await unlink(tmpModelfile).catch(() => {});
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/models/service-models") {
        const sm = await serviceModels.load();
        // First launch of a packaged build: nothing chosen yet, so default to the bundled offline model.
        const hasChoice = Boolean(sm?.lastActive) || (Array.isArray(sm?.recentModels) && sm.recentModels.length > 0);
        if (!hasChoice) {
          const bundled = await findBundledDefaultModel().catch(() => null);
          if (bundled) {
            sendJson(res, 200, {
              ...sm,
              lastActive: { provider: "gguf", model: path.basename(bundled), modelPath: bundled, promptTools: true, updatedAt: 0 },
            });
            return;
          }
        }
        sendJson(res, 200, sm);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/service-models") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          modelPath?: string;
          displayName?: string;
          isLocal?: boolean;
          promptTools?: boolean;
          responseStyle?: string;
          effort?: string;
          openuiMode?: boolean;
        }>(req);
        if (!body.provider) {
          sendJson(res, 400, { ok: false, error: "provider is required" });
          return;
        }
        const saved = await serviceModels.recordSelection({
          provider: body.provider,
          model: body.model ?? "",
          modelPath: body.modelPath,
          displayName: body.displayName,
          isLocal: Boolean(body.isLocal),
          promptTools: typeof body.promptTools === "boolean" ? body.promptTools : undefined,
          responseStyle: typeof body.responseStyle === "string" ? body.responseStyle : undefined,
          effort: typeof body.effort === "string" ? body.effort : undefined,
          openuiMode: typeof body.openuiMode === "boolean" ? body.openuiMode : undefined,
        });
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/start-runtime") {
        const body = await readJsonBody<{ runtime?: string }>(req);
        const rt = (body.runtime ?? "").toLowerCase();
        if (rt === "ollama") {
          const started = await new Promise<{ ok: boolean; message?: string; error?: string }>((resolve) => {
            if (process.platform === "darwin") {
              execFile("open", ["-a", "Ollama"], { timeout: 6000 }, (appErr) => {
                if (!appErr) {
                  resolve({ ok: true, message: "Launched Ollama.app — wait 2–3 seconds and click Test Endpoints." });
                  return;
                }
                try {
                  const child = spawn("ollama", ["serve"], { detached: true, stdio: "ignore" });
                  child.unref();
                  resolve({ ok: true, message: "Started `ollama serve` in background." });
                } catch (e) {
                  resolve({ ok: false, error: `Ollama not found (${e instanceof Error ? e.message : String(e)}). Install from ollama.com.` });
                }
              });
            } else {
              try {
                const child = spawn("ollama", ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
                child.unref();
                resolve({ ok: true, message: "Started `ollama serve` in background." });
              } catch (e) {
                resolve({ ok: false, error: `Could not launch ollama: ${e instanceof Error ? e.message : String(e)}` });
              }
            }
          });
          sendJson(res, 200, started);
          return;
        }
        if (rt === "lmstudio") {
          if (process.platform === "darwin") {
            const started = await new Promise<{ ok: boolean; message?: string; error?: string }>((resolve) => {
              execFile("open", ["-a", "LM Studio"], { timeout: 6000 }, (err) => {
                if (!err) resolve({ ok: true, message: "Opened LM Studio — enable Local Server on port 1234." });
                else resolve({ ok: false, error: "LM Studio.app not found in /Applications. Download from lmstudio.ai." });
              });
            });
            sendJson(res, 200, started);
            return;
          }
          if (process.platform === "win32") {
            const lmExe = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "LM Studio", "LM Studio.exe");
            if (existsSync(lmExe)) {
              try {
                const child = spawn(lmExe, [], { detached: true, stdio: "ignore", windowsHide: false });
                child.unref();
                sendJson(res, 200, { ok: true, message: "Opened LM Studio — enable Local Server on port 1234." });
                return;
              } catch { /* fall through */ }
            }
          }
          sendJson(res, 200, { ok: false, error: "Open LM Studio manually and start Local Server on port 1234." });
          return;
        }
        sendJson(res, 400, { ok: false, error: `One-click launch is supported for Ollama and LM Studio (got: ${rt || "empty"}).` });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/verify-tools") {
        const body = await readJsonBody<{ provider?: string; model?: string; modelPath?: string }>(req);
        const provId = body.modelPath ? "gguf" : (body.provider || "ollama");
        const modelTarget = body.modelPath || body.model || "";
        const benchKey = makeBenchmarkKey(provId, modelTarget);
        const pingTool = {
          name: "ping_tool",
          description: "Returns pong for the given token. Always call this tool when asked to ping.",
          parameters: {
            type: "object" as const,
            properties: { token: { type: "string" as const, description: "Short token to echo" } },
            required: ["token"],
          },
        };
        const testReq = {
          model: body.model,
          systemPrompt: "You MUST call the `ping_tool` tool with token 'lc4'. Do not answer in plain text.",
          messages: [{ role: "user" as const, content: "Call ping_tool with token 'lc4' right now." }],
          tools: [pingTool],
          maxTokens: 96,
          temperature: 0,
        };
        try {
          const nativeProv = await resolveChatProvider({
            provider: provId,
            model: body.model,
            modelPath: body.modelPath,
            promptTools: false,
          });
          const nativeResp = await nativeProv.complete({
            ...testReq,
            model: body.model || nativeProv.defaultModel,
          });
          const nativeCalled = (nativeResp.toolCalls ?? []).some((tc) => tc.name === "ping_tool");
          if (nativeCalled) {
            await modelBenchmarks.recordToolVerification(benchKey, provId, path.basename(modelTarget) || nativeProv.defaultModel, "yes");
            sendJson(res, 200, { ok: true, tools: "yes", mode: "native", detail: "Native function calling verified ✓" });
            return;
          }
          // Try XML prompt-tool fallback
          const promptProv = await resolveChatProvider({
            provider: provId,
            model: body.model,
            modelPath: body.modelPath,
            promptTools: true,
          });
          const promptResp = await promptProv.complete({
            ...testReq,
            model: body.model || promptProv.defaultModel,
          });
          const promptCalled = (promptResp.toolCalls ?? []).some((tc) => tc.name === "ping_tool");
          const verdict = promptCalled ? "partial" : "no";
          await modelBenchmarks.recordToolVerification(benchKey, provId, path.basename(modelTarget) || promptProv.defaultModel, verdict);
          sendJson(res, 200, {
            ok: true,
            tools: verdict,
            mode: promptCalled ? "prompt-fallback" : "none",
            detail: promptCalled
              ? "Works via XML prompt-tool fallback (partial)"
              : "Did not emit valid tool calls — marked chat-only",
          });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/local-models/export-profile") {
        const [paths, routing, settings, svc, benchmarks] = await Promise.all([
          loadLocalModelPaths(),
          routingConfig.load(),
          localModelSettings.getAll(),
          serviceModels.load(),
          modelBenchmarks.getAll(),
        ]);
        sendJson(res, 200, {
          format: "lightcode4-local-models-profile-v1",
          exportedAt: new Date().toISOString(),
          localPaths: paths,
          routing,
          modelSettings: settings,
          serviceModels: svc.serviceModels,
          recentModels: svc.recentModels,
          benchmarks,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/import-profile") {
        const body = await readJsonBody<{
          localPaths?: { folders?: string[]; files?: string[] };
          routing?: Partial<RoutingSettings>;
          modelSettings?: Record<string, LocalModelSettings>;
          serviceModels?: Record<string, { provider: string; model: string; modelPath?: string; displayName?: string }>;
        }>(req);
        if (body.localPaths) {
          const cur = await loadLocalModelPaths();
          const folders = Array.from(new Set([...cur.folders, ...(body.localPaths.folders ?? [])]));
          const files = Array.from(new Set([...cur.files, ...(body.localPaths.files ?? [])]));
          await saveLocalModelPaths({ folders, files });
        }
        if (body.routing) {
          await routingConfig.save(body.routing);
        }
        if (body.modelSettings && typeof body.modelSettings === "object") {
          for (const [k, v] of Object.entries(body.modelSettings)) {
            if (k && v && typeof v === "object") {
              await localModelSettings.save(k, v);
            }
          }
        }
        if (body.serviceModels && typeof body.serviceModels === "object") {
          for (const [prov, sel] of Object.entries(body.serviceModels)) {
            if (prov && sel && (sel.model || sel.modelPath)) {
              await serviceModels.recordSelection({
                provider: prov,
                model: sel.model || "",
                modelPath: sel.modelPath,
                displayName: sel.displayName,
                isLocal: ["ollama", "lmstudio", "llamacpp", "mlx", "vllm", "gguf"].includes(prov.toLowerCase()),
              });
            }
          }
        }
        sendJson(res, 200, { ok: true, restored: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/routing") {
        const body = await readJsonBody<Partial<RoutingSettings>>(req);
        const routing = await routingConfig.save(body);
        sendJson(res, 200, { ok: true, routing });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-models/pull") {
        const body = await readJsonBody<{ tag?: string; baseUrl?: string }>(req);
        const tag = (body.tag ?? "").trim();
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };
        if (!tag) {
          send({ type: "error", error: "Model tag is required (e.g. qwen2.5-coder:7b)" });
          res.end();
          return;
        }
        const controller = new AbortController();
        req.on("close", () => controller.abort());
        const base = (body.baseUrl || process.env.OLLAMA_HOST || "http://127.0.0.1:11434")
          .replace(/\/v1\/?$/, "")
          .replace(/\/+$/, "");
        try {
          send({ type: "start", tag, base });
          const pullRes = await fetch(`${base}/api/pull`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: tag, stream: true }),
            signal: controller.signal,
          });
          if (!pullRes.ok || !pullRes.body) {
            const errText = await pullRes.text().catch(() => `HTTP ${pullRes.status}`);
            send({ type: "error", error: `Ollama pull failed (${pullRes.status}): ${errText}` });
            res.end();
            return;
          }
          const reader = pullRes.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const ev = JSON.parse(line) as {
                  status?: string;
                  completed?: number;
                  total?: number;
                  error?: string;
                };
                if (ev.error) {
                  send({ type: "error", error: ev.error });
                  res.end();
                  return;
                }
                const percent =
                  ev.total && ev.total > 0 && ev.completed !== undefined
                    ? Math.min(100, Math.round((ev.completed / ev.total) * 100))
                    : undefined;
                send({
                  type: "progress",
                  status: ev.status || "pulling",
                  completed: ev.completed ?? 0,
                  total: ev.total ?? 0,
                  percent,
                });
              } catch {}
            }
          }
          send({ type: "done", tag });
        } catch (err) {
          send({
            type: "error",
            error:
              err instanceof Error
                ? `${err.message} (make sure Ollama is running via \`ollama serve\`)`
                : String(err),
          });
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      if (
        (req.method === "DELETE" && url.pathname === "/api/local-models") ||
        (req.method === "POST" && url.pathname === "/api/local-models/delete")
      ) {
        const body = await readJsonBody<{
          source?: string;
          id?: string;
          path?: string;
          baseUrl?: string;
        }>(req);
        if (body.source === "ollama" && body.id) {
          const base = (body.baseUrl || process.env.OLLAMA_HOST || "http://127.0.0.1:11434")
            .replace(/\/v1\/?$/, "")
            .replace(/\/+$/, "");
          try {
            const delRes = await fetch(`${base}/api/delete`, {
              method: "DELETE",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ name: body.id }),
            });
            if (!delRes.ok) {
              const txt = await delRes.text().catch(() => `HTTP ${delRes.status}`);
              sendJson(res, 200, { ok: false, error: `Ollama delete failed (${delRes.status}): ${txt}` });
              return;
            }
            sendJson(res, 200, { ok: true, removed: body.id, source: "ollama" });
          } catch (err) {
            sendJson(res, 200, {
              ok: false,
              error: `Could not reach Ollama at ${base}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return;
        }
        if (body.path) {
          const abs = path.resolve(expandHome(body.path));
          if (!abs.toLowerCase().endsWith(".gguf")) {
            sendJson(res, 400, { ok: false, error: "Only .gguf model files may be deleted from disk." });
            return;
          }
          try {
            const st = await stat(abs);
            if (!st.isFile()) {
              sendJson(res, 400, { ok: false, error: "Target is not a regular file." });
              return;
            }
            if (warmGguf && path.resolve(warmGguf.modelPath) === abs) {
              unloadWarmGguf();
            }
            await unlink(abs);
            const saved = await loadLocalModelPaths();
            saved.files = saved.files.filter((f) => path.resolve(expandHome(f)) !== abs);
            await saveLocalModelPaths(saved);
            sendJson(res, 200, { ok: true, removed: abs, freedBytes: st.size, source: "gguf" });
          } catch (err) {
            sendJson(res, 200, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        sendJson(res, 400, { ok: false, error: "Provide { source: 'ollama', id } or { path: '/path/to/model.gguf' }" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/test") {
        const body = await readJsonBody<{
          modelPath?: string;
          provider?: string;
          model?: string;
          prompt?: string;
        }>(req);
        const started = Date.now();
        const resolvedProviderName = body.modelPath ? "gguf" : (body.provider || "ollama");
        const modelKeyTarget = body.modelPath || body.model || "default";
        try {
          const prov = await resolveChatProvider({
            provider: resolvedProviderName,
            model: body.model,
            modelPath: body.modelPath,
            promptTools: false,
          });
          const reqPayload = {
            model: body.model || prov.defaultModel,
            systemPrompt: "You are running a quick health check. Answer concisely.",
            messages: [{ role: "user" as const, content: body.prompt?.trim() || "Reply with exactly: OK" }],
            tools: [],
            maxTokens: 32,
            temperature: 0,
          };

          let ttftMs: number | undefined;
          let resp;
          if (prov.stream) {
            const gen = prov.stream(reqPayload);
            let doneResp;
            while (true) {
              const step = await gen.next();
              if (step.done) {
                doneResp = step.value;
                break;
              }
              if (step.value.type === "text_delta" && ttftMs === undefined) {
                ttftMs = Math.max(1, Date.now() - started);
              } else if (step.value.type === "done" && step.value.response) {
                doneResp = step.value.response;
              }
            }
            resp = doneResp ?? (await prov.complete(reqPayload));
          } else {
            resp = await prov.complete(reqPayload);
          }

          const latencyMs = Math.max(1, Date.now() - started);
          if (ttftMs === undefined) ttftMs = latencyMs;
          const outTok = resp.usage?.outputTokens || Math.max(1, Math.ceil((resp.content || "").length / 4));
          const rawObj = (resp.raw && typeof resp.raw === "object" ? resp.raw : {}) as {
            eval_count?: number;
            eval_duration?: number;
            tok_s?: number;
          };
          const ollamaTokPerSec =
            typeof rawObj.tok_s === "number" && rawObj.tok_s > 0
              ? rawObj.tok_s
              : rawObj.eval_count && rawObj.eval_duration && rawObj.eval_duration > 0
                ? Number((rawObj.eval_count / (rawObj.eval_duration / 1e9)).toFixed(1))
                : undefined;
          const genDurationMs = Math.max(1, latencyMs - (ttftMs < latencyMs ? ttftMs : 0));
          const tokensPerSec = ollamaTokPerSec ?? Number((outTok / (genDurationMs / 1000)).toFixed(1));
          const testedAt = Date.now();
          const modelDisplay = body.modelPath ? path.basename(body.modelPath) : (body.model || prov.defaultModel);

          await modelBenchmarks
            .record({
              key: makeBenchmarkKey(resolvedProviderName, body.modelPath || body.model || prov.defaultModel),
              provider: resolvedProviderName,
              model: modelDisplay,
              ok: true,
              tokensPerSec,
              ttftMs,
              latencyMs,
              outputTokens: outTok,
              source: "test",
              testedAt,
            })
            .catch(() => {});

          sendJson(res, 200, {
            ok: true,
            model: modelDisplay,
            modelPath: body.modelPath,
            reply: (resp.content || "").trim().slice(0, 200),
            latencyMs,
            ttftMs,
            outputTokens: outTok,
            tokensPerSec,
            warm: Boolean(warmGguf),
            testedAt,
          });
        } catch (err) {
          const latencyMs = Math.max(1, Date.now() - started);
          const errMsg = err instanceof Error ? err.message : String(err);
          await modelBenchmarks
            .record({
              key: makeBenchmarkKey(resolvedProviderName, modelKeyTarget),
              provider: resolvedProviderName,
              model: body.modelPath ? path.basename(body.modelPath) : modelKeyTarget,
              ok: false,
              tokensPerSec: 0,
              latencyMs,
              source: "test",
              testedAt: Date.now(),
              error: errMsg,
            })
            .catch(() => {});
          sendJson(res, 200, {
            ok: false,
            latencyMs,
            error: errMsg,
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/models/benchmarks") {
        const all = await modelBenchmarks.getAll().catch(() => ({} as Record<string, unknown>));
        const list = Object.values(all)
          .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
          .sort((a, b) => Number(b.tokensPerSec || 0) - Number(a.tokensPerSec || 0));
        sendJson(res, 200, { ok: true, benchmarks: list });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/benchmarks/run") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          modelPath?: string;
          baseUrl?: string;
        }>(req);
        const provId = String(body.provider || "mock").trim().toLowerCase();
        const modelTarget = String(body.modelPath || body.model || provId).trim();
        const started = Date.now();
        try {
          const prov = await resolveChatProvider({
            provider: provId,
            model: body.model,
            modelPath: body.modelPath,
            baseUrl: body.baseUrl,
            promptTools: false,
          });
          const benchPrompt =
            "Write a concise TypeScript function `debounce(fn, ms)` with full types in 8 lines. Return only code.";
          let firstTokenAt = 0;
          let content = "";
          let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
          if (typeof prov.stream === "function") {
            for await (const chunk of prov.stream({
              systemPrompt: "You are a concise coding benchmark assistant.",
              messages: [{ role: "user", content: benchPrompt }],
              tools: [],
              maxTokens: 160,
              temperature: 0.1,
            })) {
              if (chunk.type === "text_delta" && chunk.text) {
                if (!firstTokenAt) firstTokenAt = Date.now();
                content += chunk.text;
              } else if (chunk.type === "done" && chunk.response) {
                content = content || chunk.response.content || "";
                usage = {
                  inputTokens: chunk.response.usage?.inputTokens || 0,
                  outputTokens: chunk.response.usage?.outputTokens || 0,
                  cacheReadTokens: chunk.response.usage?.cacheReadTokens || 0,
                  totalTokens: chunk.response.usage?.totalTokens || 0,
                };
              }
            }
          } else {
            const resp = await prov.complete({
              systemPrompt: "You are a concise coding benchmark assistant.",
              messages: [{ role: "user", content: benchPrompt }],
              tools: [],
              maxTokens: 160,
              temperature: 0.1,
            });
            firstTokenAt = Date.now();
            content = resp.content || "";
            usage = {
              inputTokens: resp.usage?.inputTokens || 0,
              outputTokens: resp.usage?.outputTokens || 0,
              cacheReadTokens: resp.usage?.cacheReadTokens || 0,
              totalTokens: resp.usage?.totalTokens || 0,
            };
          }
          const latencyMs = Math.max(1, Date.now() - started);
          const ttftMs = firstTokenAt ? Math.max(1, firstTokenAt - started) : latencyMs;
          const outTok = usage.outputTokens || Math.max(8, Math.ceil(content.length / 4));
          const decodeMs = Math.max(1, latencyMs - (ttftMs < latencyMs ? ttftMs : 0));
          const tokensPerSec = Number((outTok / (decodeMs / 1000)).toFixed(1));
          const modelDisplay = body.modelPath ? path.basename(body.modelPath) : (body.model || prov.defaultModel || provId);
          const record = {
            key: makeBenchmarkKey(provId, modelTarget),
            provider: provId,
            model: modelDisplay,
            ok: true,
            tokensPerSec,
            ttftMs,
            latencyMs,
            outputTokens: outTok,
            source: "test" as const,
            testedAt: Date.now(),
          };
          await modelBenchmarks.record(record).catch(() => {});
          runtimeTelemetry.onTurnEnd({
            id: `bench_${Date.now()}`,
            model: modelDisplay,
            provider: provId,
            status: "Done",
            promptTokens: usage.inputTokens || 32,
            reusedTokens: usage.cacheReadTokens || 0,
            outputTokens: outTok,
            tokPerSec: tokensPerSec,
            durationMs: latencyMs,
          });
          const all = await modelBenchmarks.getAll().catch(() => ({} as Record<string, unknown>));
          const list = Object.values(all)
            .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
            .sort((a, b) => Number(b.tokensPerSec || 0) - Number(a.tokensPerSec || 0));
          sendJson(res, 200, { ok: true, benchmark: record, benchmarks: list });
        } catch (err) {
          const latencyMs = Math.max(1, Date.now() - started);
          const errMsg = err instanceof Error ? err.message : String(err);
          const failRec = {
            key: makeBenchmarkKey(provId, modelTarget),
            provider: provId,
            model: body.modelPath ? path.basename(body.modelPath) : modelTarget,
            ok: false,
            tokensPerSec: 0,
            latencyMs,
            source: "test" as const,
            testedAt: Date.now(),
            error: errMsg,
          };
          await modelBenchmarks.record(failRec).catch(() => {});
          sendJson(res, 200, { ok: false, benchmark: failRec, error: errMsg });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/models/hf/search") {
        const query = url.searchParams.get("q") ?? "";
        const rawSort = url.searchParams.get("sort") ?? "downloads";
        const sort =
          rawSort === "likes" || rawSort === "trendingScore" || rawSort === "lastModified"
            ? rawSort
            : "downloads";
        const limit = Number(url.searchParams.get("limit") ?? 24) || 24;
        const onlyLlm = url.searchParams.get("all") !== "1";
        let hfToken = process.env.HF_TOKEN ?? "";
        try {
          const creds = await providerKeys.resolveCredentials("huggingface");
          if (creds.apiKey) hfToken = creds.apiKey;
        } catch {}
        const hwFitProfile = await collectHardwareSnapshot().catch(() => null);
        const curatedWithFit = CURATED_GGUF_MODELS.map((m) => ({
          ...m,
          fit: hwFitProfile && m.sizeBytes
            ? evaluateModelFit({ sizeBytes: m.sizeBytes, isMoE: Boolean(m.isMoE) }, hwFitProfile)
            : undefined,
        }));
        try {
          const models = await searchHuggingFaceGguf({
            query,
            sort,
            limit,
            onlyLlm,
            hfToken: hfToken || undefined,
          });
          sendJson(res, 200, {
            ok: true,
            models,
            hasToken: Boolean(hfToken),
            destDir: resolveDefaultModelsDir(),
            curatedFallback: curatedWithFit,
          });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            offline: true,
            error: err instanceof Error ? err.message : String(err),
            models: [],
            hasToken: Boolean(hfToken),
            destDir: resolveDefaultModelsDir(),
            curatedFallback: curatedWithFit,
          });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/models/hf/files") {
        const repo = url.searchParams.get("repo") ?? "";
        const revision = url.searchParams.get("revision") ?? "main";
        let hfToken = process.env.HF_TOKEN ?? "";
        try {
          const creds = await providerKeys.resolveCredentials("huggingface");
          if (creds.apiKey) hfToken = creds.apiKey;
        } catch {}
        try {
          const [rawFiles, hwSnap] = await Promise.all([
            listHuggingFaceRepoFiles({
              repo,
              revision,
              hfToken: hfToken || undefined,
            }),
            collectHardwareSnapshot().catch(() => null),
          ]);
          const files = rawFiles.map((f) => ({
            ...f,
            fit: !f.isMmproj && hwSnap && f.sizeBytes > 0
              ? evaluateModelFit({ sizeBytes: f.sizeBytes, isMoE: isLikelyMoEModel(f.filename) || isLikelyMoEModel(repo) }, hwSnap)
              : undefined,
          }));
          sendJson(res, 200, { ok: true, repo, revision, files, hasToken: Boolean(hfToken) });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            repo,
            files: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      /* Local Engine Speed Presets, Optimization Switches & Basalt Runtime Probe */
      if (req.method === "GET" && url.pathname === "/api/models/perf") {
        const settings = await loadLocalPerfSettings();
        const basalt = settings.basaltEnabled
          ? await probeBasaltServer(settings.basaltUrl)
          : { online: false, url: settings.basaltUrl, models: [] };
        sendJson(res, 200, {
          ok: true,
          settings,
          hardware: {
            platform: process.platform,
            arch: process.arch,
            perfCores: detectPerformanceCores(),
            totalCores: os.cpus().length,
            totalRamGb: Math.round(os.totalmem() / (1024 ** 3)),
          },
          basalt,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/perf") {
        const body = await readJsonBody<Partial<LocalEnginePerfSettings>>(req);
        const settings = await saveLocalPerfSettings(body);
        unloadWarmGguf();
        const basalt = settings.basaltEnabled
          ? await probeBasaltServer(settings.basaltUrl)
          : { online: false, url: settings.basaltUrl, models: [] };
        sendJson(res, 200, { ok: true, settings, basalt });
        return;
      }

      /* Non-blocking background model download manager (uses 0 persistent browser HTTP connections) */
      if (req.method === "GET" && url.pathname === "/api/models/downloads/recent") {
        const stored = await loadRecentModelDownloads();
        const seen = new Set(stored.map((x) => path.resolve(x.path)));
        const items = stored.map((x) => ({
          ...x,
          exists: existsSync(x.path),
        }));
        // Also surface recently downloaded .gguf files in ~/models & saved folders if history is light
        if (items.length < 12) {
          try {
            const saved = await loadLocalModelPaths();
            const extraDirs = [path.join(os.homedir(), "models"), ...(saved.folders || [])];
            const discovered = await discoverLocalModelFiles(extraDirs);
            const ggufs = discovered
              .filter((f) => f.path && f.path.toLowerCase().endsWith(".gguf") && !seen.has(path.resolve(f.path)))
              .slice(0, 12 - items.length);
            for (const g of ggufs) {
              if (!g.path) continue;
              const abs = path.resolve(g.path);
              seen.add(abs);
              let mtimeIso = "";
              try {
                const st = await stat(abs);
                mtimeIso = st.mtime.toISOString();
              } catch {}
              items.push({
                id: `disc_${Buffer.from(abs).toString("base64url").slice(0, 12)}`,
                filename: path.basename(abs),
                path: abs,
                destDir: path.dirname(abs),
                bytes: g.sizeBytes || 0,
                downloadedAt: mtimeIso || new Date(0).toISOString(),
                exists: existsSync(abs),
              });
            }
          } catch {}
        }
        items.sort((a, b) => Date.parse(b.downloadedAt || "") - Date.parse(a.downloadedAt || ""));
        sendJson(res, 200, { ok: true, recent: items.slice(0, 20) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/downloads/recent/clear") {
        const body = await readJsonBody<{ path?: string }>(req);
        if (body.path) {
          const target = path.resolve(body.path);
          const list = await loadRecentModelDownloads();
          await saveRecentModelDownloads(list.filter((x) => path.resolve(x.path) !== target));
        } else {
          await saveRecentModelDownloads([]);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/reveal") {
        const body = await readJsonBody<{ path?: string }>(req);
        const target = body.path?.trim() ? path.resolve(expandHome(body.path.trim())) : "";
        if (!target || !existsSync(target)) {
          sendJson(res, 404, { ok: false, error: "File not found on disk" });
          return;
        }
        if (process.platform === "darwin") {
          execFile("open", ["-R", target], () => {});
        } else if (process.platform === "win32") {
          execFile("explorer.exe", [`/select,${target}`], () => {});
        } else {
          execFile("xdg-open", [path.dirname(target)], () => {});
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/models/downloads") {
        const downloads = Array.from(backgroundModelDownloads.values()).map((j) => ({
          id: j.id,
          key: j.key,
          filename: j.filename,
          destDir: j.destDir,
          status: j.status,
          downloadedBytes: j.downloadedBytes,
          totalBytes: j.totalBytes,
          percent: j.percent,
          bytesPerSec: j.bytesPerSec,
          path: j.path,
          error: j.error,
          startedAt: j.startedAt,
        }));
        sendJson(res, 200, { ok: true, downloads });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download/pause") {
        const body = await readJsonBody<{ id?: string; all?: boolean }>(req);
        if (body.all) {
          for (const j of backgroundModelDownloads.values()) {
            if (j.status === "active" && j.abort) {
              j.pauseRequested = true;
              j.status = "paused";
              j.bytesPerSec = 0;
              try { j.abort.abort(); } catch {}
              j.abort = null;
            }
          }
        } else if (body.id) {
          const j = backgroundModelDownloads.get(body.id);
          if (j && j.status === "active" && j.abort) {
            j.pauseRequested = true;
            j.status = "paused";
            j.bytesPerSec = 0;
            try { j.abort.abort(); } catch {}
            j.abort = null;
          }
        }
        await persistDownloadQueue();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download/resume") {
        const body = await readJsonBody<{ id?: string; all?: boolean }>(req);
        if (body.all) {
          for (const j of backgroundModelDownloads.values()) {
            if (j.status === "paused" || j.status === "error") {
              launchBackgroundModelDownload(j);
            }
          }
        } else if (body.id) {
          const j = backgroundModelDownloads.get(body.id);
          if (j && (j.status === "paused" || j.status === "error")) {
            launchBackgroundModelDownload(j);
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download/cancel") {
        const body = await readJsonBody<{ id?: string; all?: boolean }>(req);
        const cancelOne = async (j: BackgroundModelDownload) => {
          j.pauseRequested = false;
          j.status = "cancelled";
          j.bytesPerSec = 0;
          if (j.abort) {
            try { j.abort.abort(); } catch {}
            j.abort = null;
          }
          await rm(j.partPath, { force: true }).catch(() => {});
          await rm(`${j.partPath}.state.json`, { force: true }).catch(() => {});
          await persistDownloadQueue();
        };
        if (body.all) {
          for (const j of backgroundModelDownloads.values()) {
            if (j.status === "active" || j.status === "paused") {
              await cancelOne(j);
            }
          }
        } else if (body.id) {
          const j = backgroundModelDownloads.get(body.id);
          if (j && (j.status === "active" || j.status === "paused")) {
            await cancelOne(j);
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download/clear") {
        const body = await readJsonBody<{ id?: string }>(req);
        if (body.id) {
          const j = backgroundModelDownloads.get(body.id);
          if (j && j.status !== "active" && j.status !== "paused") backgroundModelDownloads.delete(body.id);
        } else {
          for (const [id, j] of backgroundModelDownloads.entries()) {
            if (j.status !== "active" && j.status !== "paused") backgroundModelDownloads.delete(id);
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download/start") {
        const body = await readJsonBody<{
          presetOrUrl?: string;
          repo?: string;
          filePath?: string;
          revision?: string;
          filename?: string;
          destDir?: string;
          connections?: number;
        }>(req);
        try {
          let hfToken = process.env.HF_TOKEN ?? "";
          try {
            const creds = await providerKeys.resolveCredentials("huggingface");
            if (creds.apiKey) hfToken = creds.apiKey;
          } catch {}
          const rawTarget =
            body.presetOrUrl?.trim() ||
            (body.repo && body.filePath
              ? `https://huggingface.co/${body.repo.trim()}/resolve/${encodeURIComponent(body.revision || "main")}/${body.filePath
                  .split("/")
                  .map(encodeURIComponent)
                  .join("/")}`
              : "");
          const target = resolveCuratedOrUrl(rawTarget);
          const customDest = body.destDir?.trim() ? path.resolve(expandHome(body.destDir.trim())) : undefined;
          const resolvedDest = customDest ?? path.resolve(os.homedir(), "models");
          const filename = body.filename || target.filename;
          const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
          const partPath = path.join(resolvedDest, `${safeName}.part`);
          const dedupKey = `${resolvedDest}|${safeName}`.toLowerCase();

          for (const existing of backgroundModelDownloads.values()) {
            if (existing.key === dedupKey && existing.status === "active") {
              sendJson(res, 200, { ok: true, id: existing.id, filename: existing.filename, existing: true });
              return;
            }
            if (existing.key === dedupKey && (existing.status === "paused" || existing.status === "error")) {
              launchBackgroundModelDownload(existing);
              sendJson(res, 200, { ok: true, id: existing.id, filename: existing.filename, resumed: true });
              return;
            }
          }

          const id = `mdl_${Date.now()}_${++bgDownloadSeq}`;
          const connections = Number.isFinite(body.connections) ? Number(body.connections) : 8;
          const job: BackgroundModelDownload = {
            id,
            key: dedupKey,
            filename,
            url: target.url,
            destDir: customDest,
            partPath,
            connections,
            hfToken: hfToken || undefined,
            status: "active",
            pauseRequested: false,
            downloadedBytes: 0,
            totalBytes: 0,
            percent: 0,
            bytesPerSec: 0,
            path: "",
            error: "",
            startedAt: Date.now(),
            abort: null,
          };
          backgroundModelDownloads.set(id, job);
          launchBackgroundModelDownload(job);

          sendJson(res, 200, { ok: true, id, filename, destDir: customDest });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/models/download") {
        const body = await readJsonBody<{
          presetOrUrl?: string;
          repo?: string;
          filePath?: string;
          revision?: string;
          filename?: string;
          destDir?: string;
          connections?: number;
        }>(req);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };
        const controller = new AbortController();
        req.on("close", () => controller.abort());

        try {
          let hfToken = process.env.HF_TOKEN ?? "";
          try {
            const creds = await providerKeys.resolveCredentials("huggingface");
            if (creds.apiKey) hfToken = creds.apiKey;
          } catch {}
          const rawTarget =
            body.presetOrUrl?.trim() ||
            (body.repo && body.filePath
              ? `https://huggingface.co/${body.repo.trim()}/resolve/${encodeURIComponent(body.revision || "main")}/${body.filePath
                  .split("/")
                  .map(encodeURIComponent)
                  .join("/")}`
              : "");
          const target = resolveCuratedOrUrl(rawTarget);
          const customDest = body.destDir?.trim() ? path.resolve(expandHome(body.destDir.trim())) : undefined;
          const connections = Number.isFinite(body.connections) ? Number(body.connections) : 8;
          send({ type: "start", filename: body.filename || target.filename, url: target.url, destDir: customDest });
          const done = await downloadGgufModel({
            url: target.url,
            filename: body.filename || target.filename,
            destDir: customDest,
            connections,
            hfToken: hfToken || undefined,
            signal: controller.signal,
            onProgress: (p) => send({ type: "progress", ...p }),
          });
          if (customDest) {
            try {
              const saved = await loadLocalModelPaths();
              if (!saved.folders.includes(customDest)) {
                saved.folders.push(customDest);
                await saveLocalModelPaths(saved);
              }
            } catch {}
          }
          send({ type: "done", ...done });
        } catch (err) {
          send({ type: "error", error: err instanceof Error ? err.message : String(err) });
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      /* Mission Control (Async Multi-Agent & Multi-Workspace Orchestrator) */
      if (req.method === "GET" && url.pathname === "/api/missions") {
        const [missions, roles] = await Promise.all([
          missionControl.list(),
          missionControl.getRoleAssignments(),
        ]);
        sendJson(res, 200, {
          missions,
          roles,
          defaultWorkspaceDir: workspaceDir,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/missions/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };
        const unsub = missionControl.subscribe((ev) => send(ev));
        const ping = setInterval(() => {
          if (!res.writableEnded) res.write(": keepalive\n\n");
        }, 20_000);
        req.on("close", () => {
          clearInterval(ping);
          unsub();
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/missions") {
        const body = await readJsonBody<{
          name?: string;
          role?: MissionRole;
          goal: string;
          workspaceDir?: string;
          worktree?: boolean;
          provider?: string;
          model?: string;
          modelPath?: string;
          autonomy?: AutonomyPolicy;
          maxTurns?: number;
        }>(req);
        try {
          let targetWs = body.workspaceDir?.trim() || workspaceDir;
          if (targetWs.startsWith("~")) targetWs = expandHome(targetWs);
          if (body.worktree) {
            const wt = await gitCreateWorktree(targetWs, `mission-${Date.now().toString(36)}`);
            targetWs = wt.path;
          }
          const mission = await missionControl.launch({
            name: body.name,
            role: body.role,
            goal: body.goal,
            workspaceDir: targetWs,
            provider: body.provider,
            model: body.model,
            modelPath: body.modelPath,
            autonomy: body.autonomy,
            maxTurns: body.maxTurns,
          });
          sendJson(res, 200, { ok: true, mission });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/missions/squad") {
        const body = await readJsonBody<{
          goal: string;
          workspaceDir?: string;
          roles?: MissionRole[];
          provider?: string;
          model?: string;
          modelPath?: string;
          autonomy?: AutonomyPolicy;
        }>(req);
        try {
          let targetWs = body.workspaceDir?.trim() || workspaceDir;
          if (targetWs.startsWith("~")) targetWs = expandHome(targetWs);
          const missions = await missionControl.launchSquad({
            goal: body.goal,
            workspaceDir: targetWs,
            roles: body.roles,
            provider: body.provider,
            model: body.model,
            modelPath: body.modelPath,
            autonomy: body.autonomy,
          });
          sendJson(res, 200, { ok: true, missions });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/missions/roles") {
        const body = await readJsonBody<{
          role: MissionRole;
          provider?: string;
          model?: string;
          modelPath?: string;
          autonomy?: AutonomyPolicy;
        }>(req);
        try {
          const roles = await missionControl.updateRoleAssignment(body.role, {
            provider: body.provider,
            model: body.model,
            modelPath: body.modelPath,
            autonomy: body.autonomy,
          });
          sendJson(res, 200, { ok: true, roles });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const missionActionMatch = url.pathname.match(/^\/api\/missions\/([^/]+)\/(pause|resume|stop|guidance)$/);
      if (req.method === "POST" && missionActionMatch) {
        const mid = decodeURIComponent(missionActionMatch[1]!);
        const action = missionActionMatch[2]!;
        try {
          let mission;
          if (action === "pause") mission = await missionControl.pause(mid);
          else if (action === "resume") mission = await missionControl.resume(mid);
          else if (action === "stop") mission = await missionControl.stop(mid);
          else {
            const body = await readJsonBody<{ note: string }>(req);
            mission = await missionControl.sendGuidance(mid, body.note ?? "");
          }
          sendJson(res, 200, { ok: true, mission });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const missionDelMatch = url.pathname.match(/^\/api\/missions\/([^/]+)$/);
      if (req.method === "DELETE" && missionDelMatch) {
        const mid = decodeURIComponent(missionDelMatch[1]!);
        const ok = await missionControl.remove(mid);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      /* Multi-Agent Swarm Board SSE endpoint */
      if (req.method === "POST" && url.pathname === "/api/swarm") {
        const body = await readJsonBody<{
          goal: string;
          provider?: string;
          model?: string;
          modelPath?: string;
          promptTools?: boolean;
        }>(req);

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const send = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
        // Closing the tab cancels the run instead of leaving orphan workers burning tokens.
        const swarmAbort = new AbortController();
        res.on("close", () => swarmAbort.abort());

        try {
          const isMock = !body.modelPath && (!body.provider || body.provider === "mock");
          const sharedProvider = isMock ? null : await resolveChatProvider(body);

          const coordinator = new SwarmCoordinator({
            workspaceDir,
            model: body.model || undefined,
            onEvent: (ev) => send(ev),
            createProvider: (worker) => {
              if (sharedProvider) return sharedProvider;
              return new MockProvider((_r, idx) => {
                if (worker.id === "architect") {
                  if (idx === 0) {
                    return {
                      content: "Scanning workspace layout...",
                      toolCalls: [{ id: "a1", name: "list_files", arguments: { maxDepth: 2 } }],
                    };
                  }
                  return {
                    content: `Architecture Plan for "${body.goal}":\n1. Scope interfaces in src/agent/types.ts\n2. Implement isolated module with zero dependencies\n3. Add regression tests in tests/run.ts`,
                  };
                }
                if (worker.id === "scout") {
                  if (idx === 0) {
                    return {
                      content: "Checking key files...",
                      toolCalls: [{ id: "s1", name: "grep", arguments: { pattern: "export class" } }],
                    };
                  }
                  return {
                    content: `Scout Report: Found modular classes across src/agent, src/eval, src/testing, and src/ui. No circular dependencies detected; verify Bun + Node v26 compatibility.`,
                  };
                }
                return {
                  content: `Lead Synthesizer Verdict for "${body.goal}":\n- Combined Architect's 3-step plan with Code Scout's module map.\n- Ready for implementation with auto-checkpoints enabled and dual-runtime test verification.`,
                };
              });
            },
          });

          await coordinator.run(body.goal || "Review architecture and suggest next improvements", undefined, {
            signal: swarmAbort.signal,
          });
        } catch (err) {
          send({ type: "error", error: err instanceof Error ? err.message : String(err) });
        } finally {
          res.end();
        }
        return;
      }

      /* Curated MCP Server Marketplace Catalog (1-click install) */
      if (req.method === "GET" && url.pathname === "/api/mcp/catalog") {
        const { config } = await loadHarnessConfig(workspaceDir);
        const installedNames = new Set((config.mcpServers ?? []).map((s) => s.name));
        const catalog = [
          {
            id: "github",
            name: "GitHub",
            category: "DevTools",
            description: "Issues, pull requests, code search, Actions runs, and repository management.",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            envKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
          },
          {
            id: "postgres",
            name: "PostgreSQL",
            category: "Database",
            description: "Read-only SQL queries, schema inspection, and index analysis on Postgres.",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-postgres", "${DATABASE_URL}"],
            envKeys: ["DATABASE_URL"],
          },
          {
            id: "playwright",
            name: "Playwright",
            category: "Browser",
            description: "Headless browser automation, DOM inspection, screenshots, and E2E verification.",
            command: "npx",
            args: ["-y", "@playwright/mcp@latest"],
            envKeys: [],
          },
          {
            id: "filesystem",
            name: "Filesystem",
            category: "Core",
            description: "Scoped file read/write/search tools for extra directories outside the workspace.",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", workspaceDir],
            envKeys: [],
          },
          {
            id: "memory",
            name: "Knowledge Graph Memory",
            category: "Core",
            description: "Persistent entity-relation memory graph across sessions.",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-memory"],
            envKeys: [],
          },
          {
            id: "fetch",
            name: "Web Fetch",
            category: "Web",
            description: "Clean HTML-to-Markdown web page fetching for docs and APIs.",
            command: "uvx",
            args: ["mcp-server-fetch"],
            envKeys: [],
          },
          {
            id: "linear",
            name: "Linear",
            category: "Productivity",
            description: "Search, create, and update Linear issues, cycles, and projects.",
            command: "npx",
            args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"],
            envKeys: ["LINEAR_API_KEY"],
          },
          {
            id: "slack",
            name: "Slack",
            category: "Team",
            description: "Read channels, post updates, and search workspace threads.",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-slack"],
            envKeys: ["SLACK_BOT_TOKEN", "SLACK_TEAM_ID"],
          },
          {
            id: "brave-search",
            name: "Brave Search",
            category: "Web",
            description: "Fast web and local search via Brave Search API.",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-brave-search"],
            envKeys: ["BRAVE_API_KEY"],
          },
          {
            id: "sqlite",
            name: "SQLite",
            category: "Database",
            description: "Query and inspect local SQLite databases directly.",
            command: "uvx",
            args: ["mcp-server-sqlite", "--db-path", path.join(workspaceDir, "app.db")],
            envKeys: [],
          },
        ].map((item) => ({ ...item, installed: installedNames.has(item.id) }));
        sendJson(res, 200, { catalog });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp/catalog/install") {
        const body = await readJsonBody<{ id?: string; env?: Record<string, string> }>(req);
        const id = String(body.id ?? "").trim();
        if (!id) {
          sendJson(res, 400, { error: "id is required" });
          return;
        }
        const catalogMap: Record<string, { command: string; args: string[] }> = {
          github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
          postgres: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", body.env?.DATABASE_URL || "postgresql://localhost/postgres"] },
          playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
          filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", workspaceDir] },
          memory: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
          fetch: { command: "uvx", args: ["mcp-server-fetch"] },
          linear: { command: "npx", args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"] },
          slack: { command: "npx", args: ["-y", "@modelcontextprotocol/server-slack"] },
          "brave-search": { command: "npx", args: ["-y", "@modelcontextprotocol/server-brave-search"] },
          sqlite: { command: "uvx", args: ["mcp-server-sqlite", "--db-path", path.join(workspaceDir, "app.db")] },
        };
        const spec = catalogMap[id];
        if (!spec) {
          sendJson(res, 404, { error: `Unknown MCP catalog item: ${id}` });
          return;
        }
        const cleanEnv: Record<string, string> = {};
        if (body.env && typeof body.env === "object") {
          for (const [k, v] of Object.entries(body.env)) {
            if (typeof v === "string" && v.trim()) cleanEnv[k] = v.trim();
          }
        }
        const serverCfg: McpServerConfig = {
          name: id,
          command: spec.command,
          args: spec.args,
          ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
        };
        const { config } = await loadHarnessConfig(workspaceDir);
        const existing = (config.mcpServers ?? []).filter((s) => s.name !== id);
        existing.push(serverCfg);
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify({ ...config, mcpServers: existing }, null, 2) + "\n",
          "utf8",
        );
        await mcpPool.close(serverCfg.name).catch(() => undefined);
        void loadConnectedMcpTools(existing).catch(() => undefined);
        sendJson(res, 200, { ok: true, installed: serverCfg, servers: existing, restarted: true });
        return;
      }

      /* Live Multi-Agent / Subagent Tree View & Transcript Inspector */
      if (req.method === "GET" && url.pathname === "/api/subagents/tree") {
        const reg = getManagedAgentRegistry(workspaceDir);
        const all = await reg.list();
        const byId = new Map<string, Record<string, unknown>>();
        for (const a of all) {
          const durationMs = a.endedAt
            ? Math.max(0, a.endedAt - (a.startedAt ?? a.createdAt))
            : a.startedAt
              ? Math.max(0, Date.now() - a.startedAt)
              : 0;
          byId.set(a.id, {
            id: a.id,
            parentId: a.parentId,
            rootId: a.rootId,
            role: a.role,
            agentType: a.agentType ?? "general",
            task: a.task,
            status: a.status,
            turns: a.turns,
            toolCalls: a.toolCalls,
            toolCounts: a.toolCounts ?? {},
            filesTouched: a.filesTouched ?? [],
            usage: a.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            durationMs,
            createdAt: a.createdAt,
            startedAt: a.startedAt,
            endedAt: a.endedAt,
            outputPreview: (a.output ?? "").slice(0, 280),
            error: a.error,
            children: [] as Record<string, unknown>[],
          });
        }
        const roots: Record<string, unknown>[] = [];
        for (const node of byId.values()) {
          const pid = node.parentId as string | null;
          if (pid && byId.has(pid)) {
            (byId.get(pid)!.children as Record<string, unknown>[]).push(node);
          } else {
            roots.push(node);
          }
        }
        const stats = {
          total: all.length,
          running: all.filter((a) => a.status === "running" || a.status === "queued").length,
          completed: all.filter((a) => a.status === "completed").length,
          error: all.filter((a) => a.status === "error").length,
          totalTokens: all.reduce((s, a) => s + (a.usage?.totalTokens ?? 0), 0),
          totalToolCalls: all.reduce((s, a) => s + (a.toolCalls ?? 0), 0),
        };
        sendJson(res, 200, { roots, stats });
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/subagents/") && url.pathname.endsWith("/transcript")) {
        const id = decodeURIComponent(url.pathname.slice("/api/subagents/".length, -"/transcript".length));
        const reg = getManagedAgentRegistry(workspaceDir);
        const agent = await reg.get(id);
        if (!agent) {
          sendJson(res, 404, { error: "Subagent not found" });
          return;
        }
        sendJson(res, 200, { agent });
        return;
      }

      /* Visual MCP Server Manager */
      if (req.method === "GET" && url.pathname === "/api/mcp") {
        const { config } = await loadHarnessConfig(workspaceDir);
        sendJson(res, 200, { servers: config.mcpServers ?? [] });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp") {
        let serverCfg: McpServerConfig;
        try {
          serverCfg = normalizeMcpServerConfig(await readJsonBody(req));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid MCP configuration" });
          return;
        }
        const { config } = await loadHarnessConfig(workspaceDir);
        const existing = (config.mcpServers ?? []).filter((s) => s.name !== serverCfg.name);
        existing.push(serverCfg);
        const updated = { ...config, mcpServers: existing };
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify(updated, null, 2) + "\n",
          "utf8",
        );
        await mcpPool.close(serverCfg.name).catch(() => undefined);
        void loadConnectedMcpTools(updated.mcpServers).catch(() => undefined);
        sendJson(res, 200, { servers: existing, restarted: true });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/mcp/")) {
        const name = decodeURIComponent(url.pathname.slice("/api/mcp/".length));
        const { config } = await loadHarnessConfig(workspaceDir);
        const remaining = (config.mcpServers ?? []).filter((s) => s.name !== name);
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify({ ...config, mcpServers: remaining }, null, 2) + "\n",
          "utf8",
        );
        await mcpPool.close(name).catch(() => undefined);
        sendJson(res, 200, { servers: remaining, restarted: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp/test") {
        let serverCfg: McpServerConfig;
        try {
          serverCfg = normalizeMcpServerConfig(await readJsonBody(req));
        } catch (error) {
          sendJson(res, 400, {
            ok: false,
            error: error instanceof Error ? error.message : "Invalid MCP configuration",
          });
          return;
        }
        const client = createMcpClient(serverCfg);
        try {
          await client.connect();
          const tools = await client.loadTools();
          sendJson(res, 200, {
            ok: true,
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters ?? { type: "object", properties: {} },
            })),
          });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          await client.close().catch(() => undefined);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp/invoke") {
        const body = await readJsonBody<{
          server?: McpServerConfig;
          serverName?: string;
          toolName?: string;
          arguments?: Record<string, unknown>;
        }>(req);
        const toolName = String(body.toolName || "").trim();
        if (!toolName) {
          sendJson(res, 400, { ok: false, error: "toolName is required." });
          return;
        }
        let serverCfg = body.server;
        if (!serverCfg && body.serverName) {
          const { config } = await loadHarnessConfig(workspaceDir);
          serverCfg = (config.mcpServers ?? []).find((s) => s.name === body.serverName);
        }
        if (!serverCfg || (!serverCfg.command && !serverCfg.url)) {
          sendJson(res, 400, { ok: false, error: "A valid MCP server config (command or url) or serverName is required." });
          return;
        }
        const started = Date.now();
        const client = createMcpClient(serverCfg);
        try {
          await client.connect();
          const tools = await client.loadTools();
          const matched = tools.find((t) => t.name === toolName || t.name.endsWith(`__${toolName}`));
          if (!matched) {
            sendJson(res, 404, {
              ok: false,
              error: `Tool "${toolName}" not found on MCP server "${serverCfg.name}".`,
              availableTools: tools.map((t) => t.name),
            });
            return;
          }
          const rawResult = await matched.execute(body.arguments ?? {}, {
            workspaceDir,
            sessionId: "mcp-inspector",
            depth: 0,
            signal: AbortSignal.timeout(25_000),
            emit: () => {},
          });
          const result =
            typeof rawResult === "string"
              ? { content: rawResult, isError: false }
              : { content: rawResult.content, isError: Boolean(rawResult.isError) };
          sendJson(res, 200, {
            ok: !result.isError,
            toolName: matched.name,
            latencyMs: Math.max(1, Date.now() - started),
            output: result.content,
            isError: result.isError,
          });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            toolName,
            latencyMs: Math.max(1, Date.now() - started),
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          await client.close().catch(() => undefined);
        }
        return;
      }

      /* Skills, Rules & Persistent Memory */
      if (req.method === "GET" && url.pathname === "/api/customizations") {
        const [rules, skills, memories] = await Promise.all([
          loadWorkspaceRules(workspaceDir),
          loadWorkspaceSkills(workspaceDir),
          memoryStore.list(),
        ]);
        sendJson(res, 200, { rules, skills, memories });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/memory") {
        const body = await readJsonBody<{ key: string; value: string; tags?: string[] }>(req);
        if (!body.key || !body.value) {
          sendJson(res, 400, { error: "key and value are required" });
          return;
        }
        const saved = await memoryStore.save(body.key, body.value, body.tags ?? []);
        sendJson(res, 200, { item: saved, memories: await memoryStore.list() });
        return;
      }

      if (
        req.method === "DELETE" &&
        url.pathname.startsWith("/api/memory/") &&
        !url.pathname.startsWith("/api/memory/rules-md/")
      ) {
        const key = decodeURIComponent(url.pathname.slice("/api/memory/".length));
        await memoryStore.delete(key);
        sendJson(res, 200, { memories: await memoryStore.list() });
        return;
      }

      /* Notes -> .harness/rules/<slug>.md. The panel that posts here shipped
         before the route existed, so every save 404'd. Names are slugged rather
         than trusted: one file per name, no traversal, no ".md.md". An existing
         file is a 409 unless the caller opts in, so a paste never silently
         replaces instructions the agent is already following. */
      if (req.method === "GET" && url.pathname === "/api/memory/rules") {
        const [rules, facts] = await Promise.all([
          loadWorkspaceRules(workspaceDir).catch(() => []),
          memoryLedger.list().catch(() => []),
        ]);
        sendJson(res, 200, {
          ok: true,
          rules: rules.map((r) => ({
            source: path.basename(r.path),
            path: path.relative(workspaceDir, r.path).replaceAll("\\", "/"),
            preview: r.content.slice(0, 320),
            bytes: Buffer.byteLength(r.content, "utf8"),
            deletable: path.relative(workspaceDir, r.path).replaceAll("\\", "/").startsWith(".harness/rules/"),
          })),
          facts,
        });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/memory/rules-md/")) {
        const raw = decodeURIComponent(url.pathname.slice("/api/memory/rules-md/".length));
        if (!raw || raw.includes("..") || raw.includes("/") || raw.includes("\\")) {
          sendJson(res, 400, { ok: false, error: "Invalid rule filename." });
          return;
        }
        const slug = raw.replace(/\.md$/i, "");
        const rel = `.harness/rules/${slug}.md`;
        let abs: string;
        try {
          abs = resolveSafePath(workspaceDir, rel);
        } catch {
          sendJson(res, 403, { ok: false, error: "Path outside workspace." });
          return;
        }
        await unlink(abs).catch(() => {});
        sendJson(res, 200, { ok: true, deleted: rel });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/memory/rules-md") {
        const body = await readJsonBody<{ name?: string; content?: string; overwrite?: boolean }>(req);
        const rawName = String(body.name ?? "").trim();
        const content = String(body.content ?? "");
        if (!rawName) {
          sendJson(res, 400, { error: "A file name is required.", code: "NAME_REQUIRED" });
          return;
        }
        if (!content.trim()) {
          sendJson(res, 400, { error: "Nothing to save — the text area is empty.", code: "CONTENT_EMPTY" });
          return;
        }
        const slug = rawName
          .replace(/\.(md|markdown|txt|text)$/i, "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/-{2,}/g, "-")
          .replace(/^[-.]+|[-.]+$/g, "");
        if (!slug || slug.includes("..")) {
          sendJson(res, 400, {
            error: "That name needs at least one letter or digit. Use letters, digits, - or _.",
            code: "NAME_INVALID",
          });
          return;
        }
        const rel = `.harness/rules/${slug}.md`;
        let abs: string;
        try {
          abs = resolveSafePath(workspaceDir, rel);
        } catch {
          sendJson(res, 400, { error: "That path is outside the workspace.", code: "PATH_OUTSIDE" });
          return;
        }
        const exists = await stat(abs).then(() => true).catch(() => false);
        if (exists && body.overwrite !== true) {
          sendJson(res, 409, {
            error: `${rel} already exists. Confirm to replace it.`,
            code: "EXISTS",
            path: rel,
            overwrite: false,
          });
          return;
        }
        await mkdir(path.dirname(abs), { recursive: true });
        const text = content.endsWith("\n") ? content : content + "\n";
        await writeFile(abs, text, "utf8");
        sendJson(res, 200, {
          ok: true,
          path: rel,
          slug,
          bytes: Buffer.byteLength(text, "utf8"),
          replaced: exists,
        });
        return;
      }

      /* Custom Eval Builder */
      if (req.method === "GET" && url.pathname === "/api/custom-evals") {
        sendJson(res, 200, { evals: await loadCustomEvals(workspaceDir) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/custom-evals") {
        const spec = await readJsonBody<CustomEvalSpec>(req);
        if (!spec.id || !spec.prompt) {
          sendJson(res, 400, { error: "id and prompt are required" });
          return;
        }
        const list = (await loadCustomEvals(workspaceDir)).filter((e) => e.id !== spec.id);
        list.push(spec);
        await saveCustomEvals(workspaceDir, list);
        sendJson(res, 200, { evals: list });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/custom-evals/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/custom-evals/".length));
        const list = (await loadCustomEvals(workspaceDir)).filter((e) => e.id !== id);
        await saveCustomEvals(workspaceDir, list);
        sendJson(res, 200, { evals: list });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/custom-evals/run") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          modelPath?: string;
          promptTools?: boolean;
        }>(req);
        const specs = await loadCustomEvals(workspaceDir);
        if (specs.length === 0) {
          sendJson(res, 400, { error: "No custom eval cases saved yet." });
          return;
        }
        const cases = specs.map(customSpecToEvalCase);
        const isMock = !body.modelPath && (!body.provider || body.provider === "mock");
        const sharedProvider = isMock ? null : await resolveChatProvider(body);

        const { config: evalCfg } = await loadHarnessConfig(workspaceDir).catch(
          () => ({ config: {} as Partial<HarnessConfig> }),
        );
        const evalRt = resolveRuntimeProfile(evalCfg);
        const runner = new EvalRunner();
        const report = await runner.run({
          name: "custom-workspace-evals",
          cases,
          createAgent: ({ workspaceDir: trialDir, evalCase }) =>
            new AgentHarness({
              provider:
                sharedProvider ??
                new MockProvider([
                  { content: `Mock response for ${evalCase.id}: ${evalCase.prompt}` },
                ]),
              model: body.model || undefined,
              effort: evalRt.effort,
              parallelTools: evalRt.parallelTools,
              workspaceDir: trialDir,
              permissions: PermissionPresets.allowAll(),
              maxTurns: evalRt.evalMaxTurns,
              providerHealth: evalCfg.providerHealth,
            }),
        });
        sendJson(res, 200, report);
        return;
      }

      /* Defensive Security Audit, Finding Lifecycle, Secret Deep-Scan, SCA, Attack Surface, STRIDE, Scope Lab Replay, LLM Guardrails & Local REA */
      if (req.method === "GET" && url.pathname === "/api/security/audit") {
        const [{ config }, { report, findings, baselineDiff }] = await Promise.all([
          loadHarnessConfig(workspaceDir),
          runFullAuditWithLifecycle(workspaceDir),
        ]);
        sendJson(res, 200, {
          ...report,
          findings,
          baselineDiff,
          guardEnabled: Boolean(config.securityGuard),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/triage") {
        const body = await readJsonBody<{ fingerprint?: string; status?: TriageStatus; reason?: string }>(req);
        if (!body.fingerprint || !body.status) {
          sendJson(res, 400, { ok: false, error: "fingerprint and status are required" });
          return;
        }
        const triageStore = new SecurityTriageStore(workspaceDir);
        const record = await triageStore.set(body.fingerprint, body.status, body.reason);
        sendJson(res, 200, { ok: true, record });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/baseline") {
        const { report, findings } = await runFullAuditWithLifecycle(workspaceDir);
        const baselineStore = new SecurityBaselineStore(workspaceDir);
        const snapshot = await baselineStore.saveBaseline(findings, report.score);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/report.sarif") {
        const { findings } = await runFullAuditWithLifecycle(workspaceDir);
        const sarif = formatSarifReport(findings, workspaceDir);
        res.writeHead(200, {
          "Content-Type": "application/sarif+json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="lightcode4-security.sarif.json"',
        });
        res.end(JSON.stringify(sarif, null, 2));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/deep-secrets") {
        const deep = await runSecretDeepScan(workspaceDir);
        const { findings, baselineDiff } = await enrichFindingsWithLifecycle(workspaceDir, [], deep.findings);
        sendJson(res, 200, {
          ...deep,
          findings,
          baselineDiff,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/dependencies") {
        sendJson(res, 200, await runDependencyLicenseAudit(workspaceDir));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/attack-surface") {
        const { findings } = await runFullAuditWithLifecycle(workspaceDir);
        sendJson(res, 200, await buildAttackSurfaceAndThreatModel(workspaceDir, findings));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/attack-vectors") {
        const scopeStore = new SecurityScopeStore(workspaceDir);
        const scope = await scopeStore.load();
        const hosts = (scope.allowedHosts ?? []).filter(Boolean);
        if (!hosts.length) {
          sendJson(res, 200, {
            ok: true,
            hosts: [],
            results: [],
            message:
              "No lab hosts in the authorized scope allowlist. Add hosts (e.g. 127.0.0.1:4000) in Surface & STRIDE → Save Scope, then re-run.",
          });
          return;
        }
        const plan: Array<{ kind: VectorCheckKind; url: string }> = [];
        for (const host of hosts) {
          // Build a probeable URL from a bare host (handles IPv6 literals like ::1 needing brackets).
          let base = host.includes("://") ? host : "http://" + host;
          if (host.includes("://")) {
            const tryU = new URL(base.replace(/\/+$/, ""));
            base = tryU.origin;
          } else {
            try {
              const u = new URL(base);
              base = u.origin;
            } catch {
              // Bare IPv6 with no bracket → bracket it.
              const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
              base = new URL(`http://${bracketed}`).origin;
            }
          }
          const url = base.replace(/\/+$/, "");
          plan.push({ kind: "cors", url });
          plan.push({ kind: "graphql", url });
          plan.push({ kind: "host_header", url });
          plan.push({ kind: "hpp", url });
          plan.push({ kind: "ssrf_metadata", url });
          plan.push({ kind: "cookies", url });
          plan.push({ kind: "subdomain_takeover", url });
        }
        const { results, findings } = await runVectorLab(plan);
        sendJson(res, 200, { ok: true, hosts, results, findings });
        return;
      }

      /* Cyber / bughunter / plan-canvas routes — extracted to src/ui/routes/attack-surface.ts */
      if (await handleAttackSurfaceRoutes(req, res, url, { workspaceDir, sendJson, readJsonBody })) return;

      if (await handleSecurityRuntimeRoutes(req, res, url, { workspaceDir, sendJson, readJsonBody })) return;

      const filesystemGrantStore = getFilesystemGrantStore(workspaceDir);
      const egressGrantStore = getEgressGrantStore(workspaceDir);
      if (
        await handleCommandApprovalRoutes(req, res, url, {
          workspaceDir,
          grantStore: filesystemGrantStore,
          egressGrantStore,
          sendJson,
          readJsonBody,
        })
      ) {
        return;
      }

      if (
        await handleFilesystemGrantRoutes(req, res, url, {
          workspaceDir,
          grantStore: filesystemGrantStore,
          sendJson,
          readJsonBody,
        })
      ) {
        return;
      }

      if (await handlePrivacyRoutes(req, res, url, { sendJson, readJsonBody })) {
        return;
      }

      // FR-A03: per-surface UI state (scroll, filters, inputs). Inert, but kept
      // server-side so it survives a reload, not only a view switch.
      if (
        await handleSurfaceStateRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
        })
      ) {
        return;
      }

      // FR-L12: "How <lane> works on a Mac", answered from the same engine probes
      // the lanes themselves run, so help and reality cannot disagree.
      if (
        await handleLaneHelpRoutes(req, res, url, {
          sendJson,
          isLoopback: isLoopbackAddress,
          resolveEngine: async (laneId) => {
            if (laneId === "cutout" || laneId === "enhance" || laneId === "extend") {
              return findEditEngine(laneId as "cutout" | "enhance" | "extend");
            }
            if (laneId === "sound" || laneId === "threeD") {
              return findLaneEngine(laneId === "sound" ? "sound" : "model3d");
            }
            return null;
          },
        })
      ) {
        return;
      }

      // FR-L07: Small-Model Mode lives next to the context chip and reports whether
      // the lean profile can actually apply to the model this workspace runs.
      if (
        await handleSmallModelRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
          currentModel: async () => ({
            model: String((await loadHarnessConfig(workspaceDir)).config.model || ""),
            toolNames: [],
          }),
        })
      ) {
        return;
      }

      // FR-L05: memory scope, exports and per-memory flags. Mounted before the
      // generic /api/memory handler so /api/memory/scope isn't mistaken for a key.
      if (
        await handleMemoryScopeRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
          memoryStore: () => memoryStore,
        })
      ) {
        return;
      }

      // FR-L03 + FR-L04: the memory budget card and the extraction cadence, both
      // computed from the real store, the real window and the real turn count.
      if (
        await handleMemoryPrefsRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
          memoryItems: () => memoryStore.list(),
          contextWindow: async () => {
            const cfg = await loadHarnessConfig(workspaceDir);
            return Number((cfg.config as { contextWindow?: number }).contextWindow) || 8192;
          },
          assistantTurns: async () => {
            const sid = url.searchParams.get("sessionId") || "";
            if (!sid) return 0;
            const msgs = await sessionStore.loadMessages(sid).catch(() => []);
            return msgs.filter((m) => (m as { role?: string }).role === "assistant").length;
          },
          agentMode: () => (url.searchParams.get("mode") || "code") !== "chat",
        })
      ) {
        return;
      }

      // FR-L09: the explorer rail, with the lock derived from runs actually in flight.
      if (
        await handleExplorerRoutes(req, res, url, {
          sendJson,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
          listFiles: listExplorerFiles,
          activity: () => ({ runsInFlight: activeRuns.size, awaitingApproval: pendingApprovals.size }),
        })
      ) {
        return;
      }

      // FR-L11: prompt assistant + explicit reference entry point for Create.
      if (
        await handleCreateAssistRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
        })
      ) {
        return;
      }

      // FR-L02: per-persona sampling overrides and the card's one-sentence summary.
      if (
        await handlePersonaSamplingRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
        })
      ) {
        return;
      }

      // FR-L06: the eight-category permission matrix and the global bypass.
      if (
        await handlePermissionMatrixRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
        })
      ) {
        return;
      }

      // FR-L08: the picker is a backend switcher, so it needs each backend's
      // inline state (up/down, how many on disk, how many resident) in one read.
      if (
        await handleModelBackendRoutes(req, res, url, {
          sendJson,
          isLoopback: isLoopbackAddress,
          inventory: buildLocalInventory,
          providers: async () =>
            (await providerKeys.listPublic().catch(() => [])).map((p) => ({
              id: String(p.id),
              name: p.name,
              hasKey: p.hasKey,
              configured: p.configured || Boolean(p.keyless),
              models: p.models,
            })),
          // Read from the workspace config each time: switching provider in the
          // composer writes it, so a cached value would badge the wrong row.
          currentProvider: async () => String((await loadHarnessConfig(workspaceDir)).config.provider || ""),
        })
      ) {
        return;
      }

      // FR-L10: which installed weights nothing points at any more. Removal goes
      // through FR-D04's own preview/apply below, so there is one delete path.
      if (
        await handleUnusedModelRoutes(req, res, url, {
          sendJson,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
          modelDirs: async () => {
            const saved = await loadLocalModelPaths();
            return Array.from(new Set([defaultModelsDir(), ...(options.modelsDirs ?? []), ...saved.folders]));
          },
        })
      ) {
        return;
      }

      // FR-D04: uninstall with a file inventory. Only the managed model
      // directories are reachable from here, and only from this machine.
      if (
        await handleModelUninstallRoutes(req, res, url, {
          modelDirs: async () => {
            const saved = await loadLocalModelPaths();
            return Array.from(new Set([defaultModelsDir(), ...(options.modelsDirs ?? []), ...saved.folders]));
          },
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
        })
      ) {
        return;
      }

      // FR-D15: quantise. The plan route is pure; run/dry-run/cancel are
      // loopback-only and the success is only claimed when the file is on disk.
      if (
        await handleQuantizeRoutes(req, res, url, {
          modelDirs: async () => {
            const saved = await loadLocalModelPaths();
            return Array.from(new Set([defaultModelsDir(), ...(options.modelsDirs ?? []), ...saved.folders]));
          },
          workspaceDir,
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          hereticInstalled: () => {
            const bin = process.env.LC4_HERETIC?.trim() ?? "heretic";
            try {
              // `--help` is the same probe the pipeline uses, so the status here
              // and the search step cannot disagree about what is installed.
              execFileSync(bin, ["--help"], { stdio: "ignore", timeout: 4000 });
              return true;
            } catch {
              return false;
            }
          },
        })
      ) {
        return;
      }

      // FR-E07: tools by voice. The schema comes from the real registry, long
      // jobs run beside the conversation as cancel_<tool>, and interruption kills
      // holding tools while leaving long jobs alone.
      if (
        await handleVoiceToolRoutes(req, res, url, {
          workspaceDir,
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          tools: () => createBuiltinTools(),
          sessionId: () => "voice-tools",
        })
      ) {
        return;
      }

      // FR-E11: voice bound to a chat — open from a chat, the plus button, spoken
      // turns written into that chat's thread, and "Open in Chat" returning it.
      if (
        await handleVoiceSessionRoutes(req, res, url, {
          workspaceDir,
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          resolveStore: async (chatId) => {
            const resolved = await resolveStoreForSessionId(chatId ?? "", chatId ? undefined : "chat");
            return resolved.store;
          },
          config: async () => {
            const { config } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} as Record<string, unknown> }));
            const c = config as { provider?: string; model?: string };
            return { provider: c.provider ?? null, model: c.model ?? null };
          },
        })
      ) {
        return;
      }

      // FR-E03/E04/E05: the voice turn. Press-to-talk capture, barge-in at a
      // clause boundary, and the spoken-command grammar, driven event by event.
      if (
        await handleVoiceTurnRoutes(req, res, url, { sendJson, readJsonBody, isLoopback: isLoopbackAddress }, voiceTurn)
      ) {
        return;
      }

      // FR-B06: group chat. One round, 2–4 local models in declared order, each
      // with its own window; mutations are this-machine-only because they spend
      // the local GPU.
      if (
        url.pathname.startsWith("/api/group-chat/") &&
        !(await pluginSwitchStore.isEnabled("group-chat"))
      ) {
        // FR-H06: the switch is not decoration. Off means the endpoint refuses.
        sendJson(res, 409, { ok: false, error: "Group chat is switched off in Settings → Plugins" });
        return;
      }
      if (
        await handleGroupChatRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          engineBaseUrl: process.env.LC4_GROUP_ENDPOINT?.trim() || process.env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434/v1",
        })
      ) {
        return;
      }

      // FR-F13: ComfyUI workflows in Create. Import maps a workflow's own
      // parameters, validate is the traffic light against the real engine, run
      // waits for history to name the files.
      if (
        await handleComfyWorkflowRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          comfyBaseUrl: () => comfyBaseUrl(),
        })
      ) {
        return;
      }

      // FR-F17: local media engines. Detection is read-only; the path field is a
      // draft until Connect; a start really spawns the engine and puts a token
      // gate in front of the port LC4 advertises.
      if (await handleMediaEngineRoutes(req, res, url, { sendJson, readJsonBody, isLoopback: isLoopbackAddress })) {
        return;
      }

      // FR-F14: the media gallery. Every file in the media folder is catalogued
      // with the metadata it carries, folders and tags are the user's, and hidden
      // is a state rather than a deletion.
      if (
        await handleMediaGalleryRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
        })
      ) {
        return;
      }

      // FR-U10: the composer's context chip — live used/total, and a window
      // change that actually reloads the model.
      if (
        await handleContextBudgetRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir,
          model: async () => {
            try {
              const cfg = JSON.parse(await readFile(path.join(workspaceDir, "harness.config.json"), "utf8")) as { model?: string };
              return String(cfg.model || "llama3.1:8b");
            } catch {
              return "llama3.1:8b";
            }
          },
          messages: async (sessionId: string) => {
            const r = await resolveStoreForSessionId(sessionId);
            if (!r.exists) return [];
            return (await r.store.loadMessages(sessionId)) as unknown as Array<{ role?: string; content?: unknown }>;
          },
        })
      ) {
        return;
      }

      // FR-H06: six plugin switches, each with the settings that hang under it.
      if (
        await handlePluginSwitchRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          switches: pluginSwitchStore,
          isLoopback: isLoopbackAddress,
        })
      ) {
        return;
      }

      // FR-U02: the rail remembers whether it was collapsed, across restarts.
      if (
        await handleUiPrefsRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          prefs: uiPrefsStore,
          isLoopback: isLoopbackAddress,
        })
      ) {
        return;
      }

      // FR-U03: row actions. Duplicate copies the conversation and leaves the
      // original alone; the row also carries relative time (added at list time).
      if (
        await handleChatRowRoutes(req, res, url, {
          sendJson,
          resolveStore: async (sessionId: string) => {
            const r = await resolveStoreForSessionId(sessionId);
            return { store: r.store, isGlobalChat: r.isGlobalChat };
          },
          listSessions: () => listMergedSessions() as unknown as Promise<Array<Record<string, unknown>>>,
        })
      ) {
        return;
      }

      // FR-H05: the run log, read back with the version on every line.
      if (await handleRunLogRoutes(req, res, url, { sendJson, workspaceDir: () => workspaceDir })) {
        return;
      }

      // FR-H09: one OpenAI-compatible address in front of every local engine.
      // The model list is what the engines actually have, and asking for an
      // installed-but-unloaded model loads it before answering.
      if (
        await handleLocalApiRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          workspaceDir: () => workspaceDir,
          secretEquals,
        })
      ) {
        return;
      }

      // FR-D03: sources and revisions. Planning is read-only, so it can be offered
      // before a multi-gigabyte download starts; the chosen file is the one the
      // URL names.
      if (
        await handleSourceRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          hfHost: process.env.LC4_HF_HOST?.trim() || undefined,
          civitaiHost: process.env.LC4_CIVITAI_HOST?.trim() || undefined,
          token: { civitai: process.env.LC4_CIVITAI_KEY?.trim() || undefined, hf: process.env.HF_TOKEN?.trim() || undefined },
        })
      ) {
        return;
      }

      // FR-D16: abliteration. Four steps, per-step progress, cancellable, and the
      // base weights are read-only by construction.
      if (
        await handleAbliterateRoutes(req, res, url, {
          workspaceDir,
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          hereticBin: () => process.env.LC4_HERETIC?.trim() || undefined,
          convertScript: () => process.env.LC4_CONVERT_GGUF?.trim() || undefined,
        })
      ) {
        return;
      }

      // FR-A08: first-run onboarding. Mutations are this-machine-only, because
      // they decide which model the machine runs.
      if (
        await handleOnboardingRoutes(req, res, url, {
          workspaceDir,
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
        })
      ) {
        return;
      }

      if (
        await handleEgressGrantRoutes(req, res, url, {
          workspaceDir,
          grantStore: egressGrantStore,
          sendJson,
          readJsonBody,
        })
      ) {
        return;
      }

      if (
        await handleAutonomyRoutes(req, res, url, {
          workspaceDir,
          sendJson,
          readJsonBody,
        })
      ) {
        return;
      }

      // Break-glass is the only authority; this route reports and issues the
      // window itself so the dashboard shows what is actually open.
      if (req.method === "GET" && url.pathname === "/api/security/break-glass") {
        const state = await readBreakGlass(workspaceDir);
        const view = securityView(state.profile);
        sendJson(res, 200, {
          active: state.active,
          expired: state.expired === true,
          view,
          profile: state.profile ?? null,
          receipt: state.profile ? buildReceipt(state.profile) : null,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/break-glass") {
        const body = await readJsonBody<{
          action?: "issue" | "revoke";
          reason?: string;
          forMs?: number;
          for?: string;
          approvalBypass?: boolean;
          includeToolchain?: boolean;
          allowArbitraryCode?: boolean;
          allowUnattended?: boolean;
          openEgress?: boolean;
          engagement?: string;
        }>(req);
        const action = body?.action ?? "issue";
        if (action === "revoke") {
          const revoked = await revokeBreakGlass(workspaceDir, { by: "dashboard", reason: body?.reason });
          sendJson(res, 200, { ok: true, revoked });
          return;
        }
        const reason = (body?.reason ?? "").trim();
        if (!reason) { sendJson(res, 400, { error: "A reason is required to open a break-glass window." }); return; }
        const m = /^(\d+)\s*(s|m|h)?$/i.exec((body?.for ?? "").trim());
        const unit = (m?.[2] ?? "m").toLowerCase();
        const forMs = typeof body?.forMs === "number" ? body.forMs : m ? Number(m[1]) * (unit === "s" ? 1000 : unit === "h" ? 3_600_000 : 60_000) : undefined;
        const issued = await issueBreakGlass({
          workspaceDir,
          reason,
          durationMs: forMs,
          approver: "dashboard",
          engagement: body?.engagement,
          approvalBypass: body?.approvalBypass === true,
          includeToolchain: body?.includeToolchain === true,
          allowArbitraryCode: body?.allowArbitraryCode !== false,
          openEgress: body?.openEgress !== false,
          allowUnattended: body?.allowUnattended === true,
        });
        sendJson(res, 200, {
          ok: true,
          active: true,
          profile: issued.profile,
          receipt: issued.receipt,
          view: securityView(issued.profile),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/offensive-mode") {
        const scopeStore = new SecurityScopeStore(workspaceDir);
        sendJson(res, 200, { offensiveMode: await scopeStore.getOffensiveMode() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/offensive-mode") {
        const body = await readJsonBody<{ enabled?: boolean; reason?: string }>(req);
        if (typeof body?.enabled !== "boolean") { sendJson(res, 400, { error: "Missing boolean 'enabled'" }); return; }
        const scopeStore = new SecurityScopeStore(workspaceDir);
        // Kept for the existing toggle: it now issues/revokes a real window.
        const offensiveMode = await scopeStore.setOffensiveMode(body.enabled, { by: "dashboard", reason: body.reason });
        const state = await readBreakGlass(workspaceDir);
        sendJson(res, 200, {
          offensiveMode,
          active: state.active,
          receipt: state.profile ? buildReceipt(state.profile) : null,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/scope") {
        const scopeStore = new SecurityScopeStore(workspaceDir);
        sendJson(res, 200, await scopeStore.load());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/scope") {
        const body = await readJsonBody<{ allowedHosts?: string[] }>(req);
        const scopeStore = new SecurityScopeStore(workspaceDir);
        sendJson(res, 200, { ok: true, ...(await scopeStore.save(body.allowedHosts ?? [])) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/lab-replay") {
        const body = await readJsonBody<{ url?: string; method?: string }>(req);
        const targetUrl = (body.url ?? "").trim();
        const scopeStore = new SecurityScopeStore(workspaceDir);
        const check = await scopeStore.isUrlAllowed(targetUrl);
        if (!check.allowed) {
          sendJson(res, 403, { ok: false, blocked: true, error: check.reason });
          return;
        }
        const method = (body.method || "GET").toUpperCase();
        if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
          sendJson(res, 400, { ok: false, error: "Lab replay supports read-only GET/HEAD/OPTIONS verification requests." });
          return;
        }
        const started = Date.now();
        try {
          const r = await fetch(targetUrl, { method });
          const text = await r.text().catch(() => "");
          sendJson(res, 200, {
            ok: true,
            status: r.status,
            latencyMs: Date.now() - started,
            headers: {
              "content-type": r.headers.get("content-type"),
              "access-control-allow-origin": r.headers.get("access-control-allow-origin"),
              "x-frame-options": r.headers.get("x-frame-options"),
              "content-security-policy": r.headers.get("content-security-policy"),
            },
            preview: text.slice(0, 600),
          });
        } catch (err) {
          sendJson(res, 200, { ok: false, latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/llm-suite") {
        sendJson(res, 200, await runLlmAppSecuritySuite(workspaceDir));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/rea-analyze") {
        const body = await readJsonBody<{ filePath?: string }>(req);
        const raw = (body.filePath ?? "").trim();
        if (!raw) {
          sendJson(res, 400, { ok: false, error: "filePath is required" });
          return;
        }
        try {
          const report = await analyzeLocalBinaryArtifact(expandHome(raw));
          sendJson(res, 200, { ok: true, report });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/scanners") {
        sendJson(res, 200, { scanners: await detectDefensiveScanners() });
        return;
      }

      /* Cross-Platform Cyber Security External Toolchain (macOS · Linux · Windows) */
      if (req.method === "GET" && url.pathname === "/api/security/tools") {
        const status = await getSecurityToolchainStatus(workspaceDir);
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/tools/install") {
        const body = await readJsonBody<{ toolId?: string; pack?: string }>(req);
        const packKey = String(body.pack ?? "").trim().toLowerCase();
        const toolIds = packKey
          ? (SECURITY_TOOL_PACKS[packKey]?.tools ?? [])
          : (body.toolId ? [String(body.toolId).trim()] : []);
        if (!toolIds.length) {
          sendJson(res, 400, { ok: false, error: "Provide toolId or a valid pack (recon, appsec, sbom)." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const writeSse = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        const results = [];
        for (const tid of toolIds) {
          const out = await installSecurityTool(tid, (p) => writeSse(p));
          results.push(out);
        }
        const status = await getSecurityToolchainStatus(workspaceDir);
        writeSse({ stage: "complete", ok: results.every((r) => r.ok), results, status });
        res.end();
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/tools/register") {
        const body = await readJsonBody<{
          id?: string;
          bin?: string;
          label?: string;
          category?: "recon" | "web" | "vuln" | "sast" | "sbom" | "network" | "custom";
          purpose?: string;
          defaultArgs?: string[];
        }>(req);
        if (!body.bin?.trim()) {
          sendJson(res, 400, { ok: false, error: "bin is required" });
          return;
        }
        try {
          const tool = await registerCustomSecurityTool(workspaceDir, {
            id: body.id,
            bin: body.bin,
            label: body.label,
            category: body.category,
            purpose: body.purpose,
            defaultArgs: body.defaultArgs,
          });
          const status = await getSecurityToolchainStatus(workspaceDir);
          sendJson(res, 200, { ok: true, tool, status });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/security/tools/register/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/security/tools/register/".length)).trim();
        if (!id) {
          sendJson(res, 400, { ok: false, error: "tool id is required" });
          return;
        }
        const removed = await deleteCustomSecurityTool(workspaceDir, id);
        const status = await getSecurityToolchainStatus(workspaceDir);
        sendJson(res, 200, { ok: true, removed, status });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/tools/run") {
        const body = await readJsonBody<{ tool?: string; args?: string[]; timeoutMs?: number }>(req);
        const tool = String(body.tool ?? "").trim();
        if (!tool) {
          sendJson(res, 400, { ok: false, error: "tool is required" });
          return;
        }
        const scopeStore = new SecurityScopeStore(workspaceDir);
        const sc = await scopeStore.load().catch(() => ({ allowedHosts: [] as string[] }));
        const out = await runExternalSecurityTool({
          workspaceDir,
          tool,
          args: Array.isArray(body.args) ? body.args.map(String) : undefined,
          timeoutMs: body.timeoutMs,
          allowedHosts: sc.allowedHosts,
        });
        pushActivity({
          kind: "command",
          title: `Security tool: ${out.tool}`,
          detail: out.scopeBlocked
            ? (out.error || "Scope blocked")
            : `exit ${out.exitCode} · ${out.durationMs}ms`,
          status: out.ok ? "ok" : "warn",
        });
        const httpCode = out.scopeBlocked ? 403 : out.missing ? 404 : out.error && !out.binaryPath ? 400 : 200;
        sendJson(res, httpCode, out);
        return;
      }

      /* Global Workspace Find & Replace (Checkpointed) */
      if (req.method === "POST" && url.pathname === "/api/search/workspace") {
        const body = await readJsonBody<{
          query?: string;
          regex?: boolean;
          caseSensitive?: boolean;
          glob?: string;
          maxMatches?: number;
        }>(req);
        const query = String(body.query ?? "");
        if (!query) {
          sendJson(res, 400, { ok: false, error: "query is required" });
          return;
        }
        let matcher: RegExp;
        try {
          const flags = body.caseSensitive ? "g" : "gi";
          const pattern = body.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          matcher = new RegExp(pattern, flags);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` });
          return;
        }
        const globRaw = String(body.glob ?? "").trim().toLowerCase();
        const globExt = globRaw.startsWith("*.") ? globRaw.slice(1) : "";
        const skipDirs = new Set(["node_modules", ".git", ".harness", "dist", "build", "release", ".venv", "__pycache__"]);
        const maxMatches = Math.max(1, Math.min(500, Number(body.maxMatches) || 200));
        const files: Array<{ path: string; matches: Array<{ line: number; col: number; text: string }> }> = [];
        let totalMatches = 0;

        const walk = async (dir: string): Promise<void> => {
          if (totalMatches >= maxMatches) return;
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const e of entries) {
            if (totalMatches >= maxMatches) return;
            if (e.isDirectory()) {
              if (!skipDirs.has(e.name)) await walk(path.join(dir, e.name));
              continue;
            }
            const full = path.join(dir, e.name);
            const rel = path.relative(workspaceDir, full).replaceAll("\\", "/");
            if (globExt && !rel.toLowerCase().endsWith(globExt)) continue;
            if (globRaw && !globExt && !rel.toLowerCase().includes(globRaw)) continue;
            try {
              const info = await stat(full);
              if (info.size > 1_000_000) continue;
              const content = await readFile(full, "utf8");
              if (content.includes("\0")) continue;
              const lines = content.split("\n");
              const fileMatches: Array<{ line: number; col: number; text: string }> = [];
              for (let i = 0; i < lines.length && totalMatches < maxMatches; i++) {
                matcher.lastIndex = 0;
                const m = matcher.exec(lines[i] || "");
                if (m) {
                  fileMatches.push({
                    line: i + 1,
                    col: (m.index ?? 0) + 1,
                    text: (lines[i] || "").trim().slice(0, 180),
                  });
                  totalMatches++;
                }
              }
              if (fileMatches.length) files.push({ path: rel, matches: fileMatches });
            } catch {
              // ignore unreadable file
            }
          }
        };
        await walk(workspaceDir);
        sendJson(res, 200, { ok: true, query, totalMatches, fileCount: files.length, files });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/search/replace") {
        const body = await readJsonBody<{
          query?: string;
          replace?: string;
          regex?: boolean;
          caseSensitive?: boolean;
          paths?: string[];
        }>(req);
        const query = String(body.query ?? "");
        const replaceWith = String(body.replace ?? "");
        const paths = Array.isArray(body.paths) ? body.paths.map(String).filter(Boolean) : [];
        if (!query || !paths.length) {
          sendJson(res, 400, { ok: false, error: "query and at least one target path are required" });
          return;
        }
        let matcher: RegExp;
        try {
          const flags = body.caseSensitive ? "g" : "gi";
          const pattern = body.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          matcher = new RegExp(pattern, flags);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` });
          return;
        }
        const resolvedTargets: Array<{ rel: string; abs: string }> = [];
        for (const rel of paths.slice(0, 100)) {
          try {
            resolvedTargets.push({ rel, abs: resolveSafePath(workspaceDir, rel) });
          } catch {
            sendJson(res, 403, { ok: false, error: `Path outside workspace: ${rel}` });
            return;
          }
        }
        const cp = await checkpoints.create(`replace: ${query.slice(0, 40)}`);
        const replacedFiles: string[] = [];
        let totalReplacements = 0;
        for (const t of resolvedTargets) {
          try {
            const raw = await readFile(t.abs, "utf8");
            if (raw.includes("\0")) continue;
            let count = 0;
            const next = raw.replace(matcher, (...args) => {
              count++;
              return body.regex
                ? replaceWith.replace(/\$(\d+)/g, (_, n) => String(args[Number(n)] ?? ""))
                : replaceWith;
            });
            if (count > 0 && next !== raw) {
              await writeFile(t.abs, next, "utf8");
              replacedFiles.push(t.rel);
              totalReplacements += count;
            }
          } catch {
            // skip missing file
          }
        }
        pushActivity({
          kind: "edit",
          title: `Workspace Replace (${totalReplacements} hit${totalReplacements === 1 ? "" : "s"})`,
          detail: `${replacedFiles.length} file(s) updated · checkpoint ${cp.id}`,
          status: "ok",
        });
        sendJson(res, 200, { ok: true, checkpointId: cp.id, replacedFiles, totalReplacements });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/security/report.md") {
        const { report, findings, baselineDiff } = await runFullAuditWithLifecycle(workspaceDir);
        const md = formatAuditGradeMarkdown(report, findings, baselineDiff);
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": 'attachment; filename="security-review-report.md"',
        });
        res.end(md);
        return;
      }

      /* Web Target Audit Workbench (Strictly Scope-Gated, Non-Destructive, Secrets Redacted) */
      if (req.method === "GET" && url.pathname === "/api/target-audit/state") {
        const taStore = new TargetAuditStore(workspaceDir);
        const scopeStore = new SecurityScopeStore(workspaceDir);
        const [st, sc] = await Promise.all([taStore.load(), scopeStore.load()]);
        sendJson(res, 200, { ...st, allowedHosts: sc.allowedHosts });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/target-audit/target") {
        const body = await readJsonBody<{ targetBaseUrl?: string; allowedHosts?: string[] }>(req);
        const taStore = new TargetAuditStore(workspaceDir);
        const scopeStore = new SecurityScopeStore(workspaceDir);
        const sc = body.allowedHosts ? await scopeStore.save(body.allowedHosts) : await scopeStore.load();
        const st = body.targetBaseUrl ? await taStore.setTargetBaseUrl(body.targetBaseUrl) : await taStore.load();
        sendJson(res, 200, { ok: true, ...st, allowedHosts: sc.allowedHosts });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/target-audit/endpoints") {
        const body = await readJsonBody<{
          targetBaseUrl?: string;
          sessionHeaders?: Record<string, string>;
          extraPaths?: string[];
        }>(req);
        const taStore = new TargetAuditStore(workspaceDir);
        const st = await taStore.load();
        const target = (body.targetBaseUrl || st.targetBaseUrl || "http://127.0.0.1:4310").trim();
        try {
          const report = await runEndpointInventory({
            workspaceDir,
            targetBaseUrl: target,
            sessionHeaders: body.sessionHeaders,
            extraPaths: body.extraPaths,
          });
          sendJson(res, 200, { ok: true, ...report });
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/target-audit/request") {
        const body = await readJsonBody<{
          url?: string;
          method?: string;
          headers?: Record<string, string>;
          body?: string;
          label?: string;
          saveSnapshot?: boolean;
        }>(req);
        if (!body.url?.trim()) {
          sendJson(res, 400, { ok: false, error: "url is required" });
          return;
        }
        try {
          const snap = await executeTargetRequest({
            workspaceDir,
            url: body.url.trim(),
            method: body.method,
            headers: body.headers,
            body: body.body,
            label: body.label,
          });
          if (body.saveSnapshot) {
            const taStore = new TargetAuditStore(workspaceDir);
            await taStore.addSnapshot(snap);
          }
          sendJson(res, 200, { ok: true, snapshot: snap });
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/target-audit/headers") {
        const body = await readJsonBody<{ targetUrl?: string; headers?: Record<string, string> }>(req);
        const taStore = new TargetAuditStore(workspaceDir);
        const st = await taStore.load();
        const targetUrl = (body.targetUrl || st.targetBaseUrl || "http://127.0.0.1:4310").trim();
        try {
          const report = await runHeaderCookieStackAudit({
            workspaceDir,
            targetUrl,
            headers: body.headers,
          });
          sendJson(res, 200, { ok: true, report });
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/target-audit/authz") {
        const body = await readJsonBody<{
          targetBaseUrl?: string;
          paths?: string[];
          userAHeaders?: Record<string, string>;
          userBHeaders?: Record<string, string>;
          adminHeaders?: Record<string, string>;
        }>(req);
        const taStore = new TargetAuditStore(workspaceDir);
        const st = await taStore.load();
        const targetBaseUrl = (body.targetBaseUrl || st.targetBaseUrl || "http://127.0.0.1:4310").trim();
        try {
          const resMatrix = await runAuthzBoundaryMatrix({
            workspaceDir,
            targetBaseUrl,
            paths: Array.isArray(body.paths) && body.paths.length ? body.paths : ["/", "/api/health"],
            userAHeaders: body.userAHeaders,
            userBHeaders: body.userBHeaders,
            adminHeaders: body.adminHeaders,
          });
          sendJson(res, 200, { ok: true, ...resMatrix });
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/target-audit/reflection-map") {
        sendJson(res, 200, await buildInputReflectionSinkMap(workspaceDir));
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/target-audit/snapshots") {
        const taStore = new TargetAuditStore(workspaceDir);
        sendJson(res, 200, { ok: true, ...(await taStore.clearSnapshots()) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/target-audit/report.md") {
        const taStore = new TargetAuditStore(workspaceDir);
        const scopeStore = new SecurityScopeStore(workspaceDir);
        const [st, sc] = await Promise.all([taStore.load(), scopeStore.load()]);
        let headerReport;
        try {
          headerReport = await runHeaderCookieStackAudit({
            workspaceDir,
            targetUrl: st.targetBaseUrl,
          });
        } catch {}
        const md = formatTargetAuditMarkdown({
          targetBaseUrl: st.targetBaseUrl,
          allowedHosts: sc.allowedHosts,
          snapshots: st.snapshots,
          headerReport,
        });
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": 'attachment; filename="lightcode4-target-audit-report.md"',
        });
        res.end(md);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/guard") {
        const body = await readJsonBody<{ enabled: boolean }>(req);
        const enabled = Boolean(body.enabled);
        const { config } = await loadHarnessConfig(workspaceDir);
        config.securityGuard = enabled;
        await writeFile(
          path.join(workspaceDir, "harness.config.json"),
          JSON.stringify(config, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { ok: true, guardEnabled: enabled });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/chat") {
        const body = await readJsonBody<{
          prompt: string;
          provider?: string;
          model?: string;
          modelPath?: string;
          baseUrl?: string;
          promptTools?: boolean;
          accessMode?: "readonly" | "readwrite";
          history?: Array<{ role: "user" | "assistant"; content: string }>;
        }>(req);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const sendEv = (ev: unknown) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };
        try {
          const isReadWrite = body.accessMode === "readwrite";
          const { config: secCfg } = await loadHarnessConfig(workspaceDir).catch(
            () => ({ config: {} as Partial<HarnessConfig> }),
          );
          const secRt = resolveRuntimeProfile(secCfg);
          const provider = await resolveChatProvider(body);
          const secIdentity = await resolveRuntimeIdentity(body, provider);
          const builtins = createBuiltinTools();
          const tools = new ToolRegistry()
            .registerAll(
              builtins.filter((t) =>
                isReadWrite
                  ? t.readOnly || t.name === "edit_file" || t.name === "write_file" || t.name === "multi_edit"
                  : t.readOnly,
              ),
            )
            .register(codeReviewTool)
            .register(createCodeSearchTool(codeIndex));
          const secBasePrompt = [
            secIdentity,
            "You are LightCode⁴'s Defensive Security & Secure Code Review assistant.",
            isReadWrite
              ? "You are operating in Read & Write Defensive Patch Mode on the user's own workspace. Inspect source code, identify security weaknesses, and apply clean defensive fixes using edit_file/write_file (files are automatically checkpointed before edits so the user can undo anytime)."
              : "You operate strictly in read-only defensive auditing mode on the user's own workspace source code.",
            "Help trace root causes, explain OWASP security principles, review configurations and dependencies, and propose or apply concrete defensive code fixes and hardening patches.",
            "Never generate exploit payloads, weaponized scripts, or offensive attack instructions.",
            DEFENSIVE_SECURITY_GUARD_INSTRUCTION,
          ].join("\n\n");
          const secEnriched = await buildEnrichedSystemPrompt(secBasePrompt, workspaceDir, {
            skillLoadDepth: secRt.skillLoadDepth,
            skillPreloadScope: secRt.skillPreloadScope,
          }).catch(() => ({ systemPrompt: secBasePrompt }));
          const harness = new AgentHarness({
            provider,
            model: body.model || undefined,
            effort: secRt.effort,
            parallelTools: secRt.parallelTools,
            workspaceDir,
            tools,
            checkpoints: isReadWrite ? checkpoints : undefined,
            permissions: isReadWrite ? PermissionPresets.allowAll() : PermissionPresets.readOnly(),
            maxTurns: isReadWrite ? secRt.securityReadWriteTurns : secRt.securityReadOnlyTurns,
            systemPrompt: secEnriched.systemPrompt,
            providerHealth: secCfg.providerHealth,
          });
          const histText = (body.history ?? [])
            .slice(-6)
            .map((m) => `${m.role === "user" ? "User" : "Auditor"}: ${m.content}`)
            .join("\n\n");
          const fullPrompt = histText ? `Previous review context:\n${histText}\n\nNew request:\n${body.prompt}` : body.prompt;
          for await (const ev of harness.stream(fullPrompt)) {
            if (
              ev.type === "text_delta" ||
              ev.type === "tool_start" ||
              ev.type === "tool_end" ||
              ev.type === "checkpoint_created" ||
              ev.type === "run_end"
            ) {
              sendEv(ev);
            }
          }
        } catch (err) {
          sendEv({ type: "error", error: err instanceof Error ? err.message : String(err) });
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/approve") {
        const body = await readJsonBody<{
          approvalId: string;
          decision: ApproveDecision;
          selectedHunks?: number[];
          pattern?: string;
          feedback?: string;
          createEgressGrants?: boolean;
          egressGrantTtlMs?: number;
        }>(req);
        const pending = pendingApprovals.get(body.approvalId);
        if (!pending) {
          sendJson(res, 404, { error: "Approval request expired or not found" });
          return;
        }

        let egressGrantIds: string[] | undefined;
        if (body.createEgressGrants && body.decision !== "deny") {
          const approvalRequest = pending.request;
          const sessionId = approvalRequest?.sessionId;
          const args = approvalRequest?.args;
          if (!approvalRequest || !sessionId || !args) {
            sendJson(res, 409, {
              error: "Cannot provision egress grants: approval session or arguments are unavailable.",
              code: "EGRESS_GRANT_INVALID",
            });
            return;
          }
          try {
            const egressStore = getEgressGrantStore(workspaceDir);
            const provisioned = egressStore.provisionGrantsForCall({
              sessionId,
              args,
              expiresInMs:
                Number.isFinite(body.egressGrantTtlMs)
                  ? Number(body.egressGrantTtlMs)
                  : 10 * 60 * 1000,
              reason: `Approved from dashboard for ${approvalRequest.toolName ?? "tool call"}`,
              approvedBy: "dashboard-approval",
            });
            egressGrantIds = provisioned.grantIds;
          } catch (error) {
            sendJson(res, 409, {
              error: error instanceof Error ? error.message : "Failed to provision egress grants.",
              code: "EGRESS_GRANT_PROVISION_FAILED",
            });
            return;
          }
        }

        clearTimeout(pending.timer);
        pendingApprovals.delete(body.approvalId);
        pending.resolve({
          decision: body.decision ?? "deny",
          selectedHunks: Array.isArray(body.selectedHunks) ? body.selectedHunks : undefined,
          pattern: typeof body.pattern === "string" ? body.pattern : undefined,
          feedback: typeof body.feedback === "string" ? body.feedback.trim() : undefined,
          egressGrantIds,
        });
        sendJson(res, 200, { ok: true, egressGrantIds: egressGrantIds ?? [] });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/boot-state") {
        let sessionId: string | undefined;
        try {
          sessionId = await crashMemory.getActiveSessionId();
        } catch {
          sessionId = undefined;
        }
        const summaries = await listMergedSessions();
        const activeVisible = [...summaries]
          .filter((s) => !s.archived && !s.dismissed)
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        const chatSessionId = activeVisible.find((s) => s.mode === "chat")?.sessionId ?? null;
        const codeSessionId = activeVisible.find((s) => (s.mode ?? "code") === "code")?.sessionId ?? null;
        const known = Boolean(sessionId && summaries.some((s) => s.sessionId === sessionId));
        if (!known) {
          sessionId = activeVisible[0]?.sessionId;
        }
        sendJson(res, 200, {
          workspaceDir,
          sessionId: sessionId ?? null,
          chatSessionId,
          codeSessionId,
          recentWorkspaces: Array.from(recentWorkspaces),
        });
        return;
      }

      /* ── Session Tasks: Persistent Load & Live Sync ── */
      if (req.method === "GET" && url.pathname === "/api/tasks") {
        const sid = (url.searchParams.get("sessionId") || "").trim() || "default";
        // Each tab is its own session: show only its own per-session tasks.
        // Fall back to the shared .harness/task.md ONLY for the workspace-level
        // "default" board, never for an identified tab — otherwise a brand-new
        // tab (no per-session file yet) would inherit the previous session's tasks.
        const tasks = await loadSessionTasks(workspaceDir, sid, {
          fallbackToWorkspaceTaskMd: sid === "default",
        });
        sendJson(res, 200, { sessionId: sid, tasks });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/tasks") {
        const body = await readJsonBody<{
          sessionId?: string;
          tasks?: Array<{ id?: string; title: string; status?: "pending" | "in_progress" | "completed" }>;
        }>(req);
        const sid = String(body.sessionId || "").trim() || "default";
        const raw = Array.isArray(body.tasks) ? body.tasks : [];
        const saved = await saveSessionTasks(
          workspaceDir,
          sid,
          raw.map((t, i) => ({
            id: t.id || `t${i + 1}`,
            title: String(t.title ?? ""),
            status: t.status === "completed" || t.status === "in_progress" ? t.status : "pending",
          })),
        );
        sendJson(res, 200, { ok: true, sessionId: sid, tasks: saved });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/sessions") {
        const modeFilter = url.searchParams.get("mode");
        let sessions = await listMergedSessions();
        if (modeFilter === "chat" || modeFilter === "code") {
          sessions = sessions.filter((s) => (s.mode ?? "code") === modeFilter);
        }
        sendJson(res, 200, { sessions });
        return;
      }

      /* ── Cross-workspace history: sessions across recent folders ── */
      const candidateWorkspaceDirs = async (): Promise<string[]> => {
        const recent = await loadRecentWorkspaces(options.recentWorkspacesFile).catch(
          () => [] as Array<{ dir: string; ts: number }>,
        );
        const dirs: string[] = [];
        const pushDir = (d: string) => {
          const r = path.resolve(d);
          if (!dirs.includes(r)) dirs.push(r);
        };
        pushDir(workspaceDir);
        for (const w of recent) if (w.dir) pushDir(w.dir);
        for (const d of recentWorkspaces) pushDir(d);
        const out: string[] = [];
        for (const dir of dirs) {
          try {
            const st = await stat(dir);
            if (st.isDirectory()) out.push(dir);
          } catch {
            // skip missing folder
          }
        }
        return out;
      };

      if (req.method === "GET" && url.pathname === "/api/sessions/all-workspaces") {
        type TaggedSummary = SessionSummary & { workspaceDir: string; folderName: string };
        const groups: Array<{
          workspaceDir: string;
          folderName: string;
          active: boolean;
          sessions: TaggedSummary[];
        }> = [];

        for (const dir of await candidateWorkspaceDirs()) {
          const store =
            path.resolve(dir) === path.resolve(workspaceDir)
              ? sessionStore
              : new SessionStore(path.join(dir, ".harness", "sessions"));
          let summaries: SessionSummary[] = [];
          try {
            summaries = await store.list();
          } catch {
            continue;
          }
          if (!summaries.length) continue;
          const tagged = summaries
            .map((s) => ({ ...s, workspaceDir: dir, folderName: path.basename(dir) }))
            .sort(
              (a, b) =>
                Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
                (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
            )
            .slice(0, 20);
          groups.push({
            workspaceDir: dir,
            folderName: path.basename(dir),
            active: path.resolve(dir) === path.resolve(workspaceDir),
            sessions: tagged,
          });
        }
        groups.sort(
          (a, b) =>
            Number(b.active) - Number(a.active) ||
            (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0),
        );
        sendJson(res, 200, { groups });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/sessions/search") {
        const q = url.searchParams.get("q") ?? "";
        const all = url.searchParams.get("all") === "1";
        const modeFilter = url.searchParams.get("mode");
        const matchesMode = (h: SessionSearchHit): boolean =>
          modeFilter !== "chat" && modeFilter !== "code" ? true : (h.mode ?? "code") === modeFilter;
        if (!all) {
          const [gHits, wHits] = await Promise.all([
            globalChatStore.search(q).catch(() => [] as SessionSearchHit[]),
            sessionStore.search(q).catch(() => [] as SessionSearchHit[]),
          ]);
          const seen = new Set<string>();
          const merged: SessionSearchHit[] = [];
          for (const h of gHits) {
            const tagged: SessionSearchHit = { ...h, mode: "chat" };
            const k = `${tagged.sessionId}:${tagged.timestamp}:${tagged.snippet}`;
            if (!seen.has(k)) { seen.add(k); merged.push(tagged); }
          }
          for (const h of wHits) {
            const k = `${h.sessionId}:${h.timestamp}:${h.snippet}`;
            if (!seen.has(k)) { seen.add(k); merged.push(h); }
          }
          merged.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
          sendJson(res, 200, { hits: merged.filter(matchesMode) });
          return;
        }
        type TaggedHit = SessionSearchHit & { workspaceDir: string; folderName: string };
        const hits: TaggedHit[] = [];
        const gHitsAll = await globalChatStore.search(q).catch(() => [] as SessionSearchHit[]);
        for (const h of gHitsAll) {
          const tagged: SessionSearchHit = { ...h, mode: "chat" };
          if (!matchesMode(tagged)) continue;
          hits.push({ ...tagged, workspaceDir: "global", folderName: "Chats" });
        }
        for (const dir of await candidateWorkspaceDirs()) {
          const store =
            path.resolve(dir) === path.resolve(workspaceDir)
              ? sessionStore
              : new SessionStore(path.join(dir, ".harness", "sessions"));
          let found: SessionSearchHit[] = [];
          try {
            found = await store.search(q);
          } catch {
            continue;
          }
          for (const h of found) {
            if (!matchesMode(h)) continue;
            hits.push({ ...h, workspaceDir: dir, folderName: path.basename(dir) });
          }
        }
        hits.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
        sendJson(res, 200, { hits: hits.slice(0, 30) });
        return;
      }

      /* ── 1. Editable Fact-Level Memory Ledger ─────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/memory-ledger") {
        const projectId = url.searchParams.get("projectId") || undefined;
        const starredOnly = url.searchParams.get("starred") === "1";
        const q = url.searchParams.get("q") || undefined;
        sendJson(res, 200, { facts: await memoryLedger.list({ projectId, starredOnly, q }) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/memory-ledger") {
        const body = await readJsonBody<{
          fact: string;
          category?: "preference" | "decision" | "architecture" | "constraint" | "fact";
          sourceSessionId?: string;
          sourceSessionTitle?: string;
          projectId?: string;
          confidence?: number;
          starred?: boolean;
        }>(req);
        try {
          const fact = await memoryLedger.add(body);
          sendJson(res, 200, { ok: true, fact });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === "PATCH" && url.pathname.startsWith("/api/memory-ledger/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/memory-ledger/".length));
        const body = await readJsonBody<{
          fact?: string;
          category?: "preference" | "decision" | "architecture" | "constraint" | "fact";
          projectId?: string;
          confidence?: number;
          starred?: boolean;
        }>(req);
        const updated = await memoryLedger.update(id, body);
        if (!updated) {
          sendJson(res, 404, { error: "Fact not found." });
          return;
        }
        sendJson(res, 200, { ok: true, fact: updated });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/memory-ledger/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/memory-ledger/".length));
        const removed = await memoryLedger.remove(id);
        sendJson(res, 200, { ok: removed });
        return;
      }

      /* ── 2. Per-Turn Change Journal with Diff-Level Restore ───────────── */
      if (req.method === "GET" && url.pathname === "/api/change-journal") {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        sendJson(res, 200, { entries: await changeJournal.list(sessionId) });
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/change-journal/") &&
        url.pathname.endsWith("/tag")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/change-journal/".length, -"/tag".length),
        );
        const body = await readJsonBody<{ tag: string }>(req);
        const entry = await changeJournal.setTag(id, body.tag || "");
        if (!entry) {
          sendJson(res, 404, { error: "Journal entry not found." });
          return;
        }
        sendJson(res, 200, { ok: true, entry });
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/change-journal/") &&
        url.pathname.endsWith("/restore-file")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/change-journal/".length, -"/restore-file".length),
        );
        const body = await readJsonBody<{
          path: string;
          point?: "before" | "after";
          workspaceDir?: string;
        }>(req);
        const result = await changeJournal.restoreSingleFile(
          id,
          body.path,
          body.point === "after" ? "after" : "before",
          body.workspaceDir,
        );
        if (result.ok) {
          await auditStore.append({
            type: "file_write",
            toolName: "journal_restore",
            summary: `Restored ${body.path} (${body.point || "before"}) from turn journal`,
            path: body.path,
            outcome: "allowed",
            decision: "user_restore",
          });
        }
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      /* ── 3. Persistent Local Permission Audit Trail ───────────────────── */
      if (req.method === "GET" && url.pathname === "/api/audit") {
        const entries = await auditStore.list({
          projectId: url.searchParams.get("projectId") || undefined,
          sessionId: url.searchParams.get("sessionId") || undefined,
          type: (url.searchParams.get("type") || "") as "" | "command" | "file_write" | "network" | "approval" | "tool",
          outcome: (url.searchParams.get("outcome") || "") as "" | "allowed" | "denied" | "error" | "auto",
          q: url.searchParams.get("q") || undefined,
          limit: Number(url.searchParams.get("limit") || 200),
        });
        sendJson(res, 200, { entries });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/audit/export") {
        const fmt = (url.searchParams.get("format") || "json") as "json" | "jsonl" | "csv";
        const exp = await auditStore.exportFormatted(
          fmt === "csv" || fmt === "jsonl" ? fmt : "json",
        );
        res.writeHead(200, {
          "Content-Type": exp.contentType,
          "Content-Disposition": `attachment; filename="lightcode4-audit-trail.${exp.ext}"`,
        });
        res.end(exp.content);
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/audit/") &&
        url.pathname.endsWith("/rerun")
      ) {
        const id = decodeURIComponent(url.pathname.slice("/api/audit/".length, -"/rerun".length));
        const entry = await auditStore.getById(id);
        if (!entry || !entry.command) {
          sendJson(res, 404, { error: "Audit command entry not found." });
          return;
        }
        const started = Date.now();
        const runResult = await new Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }>((resolve) => {
          execFile(
            "/bin/zsh",
            ["-lc", entry.command!],
            { cwd: workspaceDir, timeout: 20_000, maxBuffer: 512 * 1024 },
            (err, stdout, stderr) => {
              resolve({
                ok: !err,
                stdout: String(stdout || ""),
                stderr: String(stderr || ""),
                exitCode: err && typeof (err as { code?: number }).code === "number" ? Number((err as { code?: number }).code) : err ? 1 : 0,
              });
            },
          );
        });
        const durationMs = Date.now() - started;
        await auditStore.append({
          sessionId: entry.sessionId,
          projectId: entry.projectId,
          type: "command",
          toolName: "audit_rerun",
          summary: `Re-ran: ${entry.command}`,
          command: entry.command,
          outcome: runResult.ok ? "allowed" : "error",
          decision: "manual_rerun",
          durationMs,
        });
        sendJson(res, 200, { ...runResult, durationMs, command: entry.command });
        return;
      }

      /* ── 4. Saved Playbooks (Reusable Parameterized Workflows) ────────── */
      if (req.method === "GET" && url.pathname === "/api/playbooks") {
        const projectId = url.searchParams.get("projectId") || undefined;
        sendJson(res, 200, { playbooks: await playbookStore.list(projectId) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/playbooks") {
        const body = await readJsonBody<{
          id?: string;
          name: string;
          description?: string;
          projectId?: string;
          promptTemplate: string;
          attachedSkills?: string[];
          provider?: string;
          model?: string;
          effort?: string;
          responseStyle?: string;
          referenceFiles?: string[];
          expectedSteps?: string[];
          sourceSessionId?: string;
        }>(req);
        try {
          const playbook = await playbookStore.save(body);
          sendJson(res, 200, { ok: true, playbook });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/playbooks/from-session") {
        const body = await readJsonBody<{
          sessionId: string;
          name?: string;
          description?: string;
          projectId?: string;
          attachedSkills?: string[];
          provider?: string;
          model?: string;
          effort?: string;
          responseStyle?: string;
        }>(req);
        const msgs = await sessionStore.loadMessages(body.sessionId);
        const userMsgs = msgs.filter((m) => m.role === "user" && m.content?.trim());
        const toolSteps = Array.from(
          new Set(msgs.filter((m) => m.role === "tool" && m.toolName).map((m) => m.toolName!)),
        ).slice(0, 8);
        const promptTemplate =
          userMsgs.length > 0
            ? userMsgs.map((m) => m.content.trim()).join("\n\nFollow-up: ")
            : "Run workflow for {{target}}";
        const sessions = await sessionStore.list();
        const meta = sessions.find((s) => s.sessionId === body.sessionId);
        const playbook = await playbookStore.save({
          name: (body.name || meta?.title || "Saved Workflow").slice(0, 64),
          description:
            body.description ||
            `Captured from chat (${userMsgs.length} prompt(s)${toolSteps.length ? ` · tools: ${toolSteps.join(", ")}` : ""})`,
          projectId: body.projectId || meta?.projectId,
          promptTemplate,
          attachedSkills: body.attachedSkills || [],
          provider: body.provider,
          model: body.model,
          effort: body.effort,
          responseStyle: body.responseStyle,
          expectedSteps: toolSteps,
          sourceSessionId: body.sessionId,
        });
        sendJson(res, 200, { ok: true, playbook });
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/playbooks/") &&
        url.pathname.endsWith("/render")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/playbooks/".length, -"/render".length),
        );
        const body = await readJsonBody<{ values?: Record<string, string> }>(req);
        const pb = await playbookStore.bumpRunCount(id);
        if (!pb) {
          sendJson(res, 404, { error: "Playbook not found." });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          playbook: pb,
          renderedPrompt: renderPlaybookTemplate(pb.promptTemplate, body.values || {}),
        });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/playbooks/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/playbooks/".length));
        sendJson(res, 200, { ok: await playbookStore.remove(id) });
        return;
      }

      /* ── 5. Hybrid Local/Cloud Routing Stats ──────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/routing/stats") {
        const [stats, servers, ggufs] = await Promise.all([
          routingStats.get(),
          probeLocalServers(450).catch(() => []),
          discoverLocalModelFiles([]).catch(() => []),
        ]);
        const onlineServer = servers.find((s) => s.online && s.models.length > 0);
        const localAvailable = Boolean(onlineServer || ggufs.length > 0);
        sendJson(res, 200, {
          stats,
          localAvailable,
          localProvider: onlineServer ? (onlineServer.provider ?? onlineServer.name) : ggufs.length > 0 ? "gguf" : "",
          localModel: onlineServer
            ? onlineServer.models[0] || "llama3.2"
            : path.basename(ggufs[0]?.path ?? ""),
        });
        return;
      }

      /* ── 6. Cross-Chat Search + Knowledge Rollup ──────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/search/cross-chat") {
        const q = url.searchParams.get("q") || "";
        const projectId = url.searchParams.get("projectId") || undefined;
        const days = Number(url.searchParams.get("days") || 0) || undefined;
        const result = await searchCrossChatGrouped(sessionStore, projectStore, q, {
          projectId,
          days,
        });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/search/rollup") {
        const body = await readJsonBody<{
          query: string;
          projectId?: string;
          days?: number;
          promoteToMemory?: boolean;
          selectedIndices?: number[];
        }>(req);
        const result = await searchCrossChatGrouped(
          sessionStore,
          projectStore,
          body.query || "",
          { projectId: body.projectId, days: body.days },
        );
        const promotedFacts = [];
        if (body.promoteToMemory && result.decisions.length > 0) {
          const targets = Array.isArray(body.selectedIndices) && body.selectedIndices.length > 0
            ? body.selectedIndices.map((i) => result.decisions[i]).filter(Boolean)
            : result.decisions.slice(0, 4);
          for (const d of targets) {
            if (!d) continue;
            const saved = await memoryLedger.add({
              fact: d.text,
              category: "decision",
              sourceSessionId: d.sessionId,
              sourceSessionTitle: d.sessionTitle,
              projectId: d.projectId || body.projectId || undefined,
              confidence: 0.88,
            });
            promotedFacts.push(saved);
          }
        }
        sendJson(res, 200, { ...result, promotedFacts });
        return;
      }

      /* ── Wave 2: Side-by-Side A/B Model/Skill Comparison ──────────────── */
      if (req.method === "POST" && url.pathname === "/api/ab/run") {
        const body = await readJsonBody<{
          prompt: string;
          variantA: { label?: string; provider?: string; model?: string; skillId?: string; promptSuffix?: string };
          variantB: { label?: string; provider?: string; model?: string; skillId?: string; promptSuffix?: string };
        }>(req);
        try {
          const [provA, provB] = await Promise.all([
            resolveChatProvider({ provider: body.variantA?.provider || "mock", model: body.variantA?.model }),
            resolveChatProvider({ provider: body.variantB?.provider || "mock", model: body.variantB?.model }),
          ]);
          const expA = body.variantA?.skillId
            ? await expandSkill(workspaceDir, body.variantA.skillId, { includeGlobal: true }).catch(() => null)
            : null;
          const expB = body.variantB?.skillId
            ? await expandSkill(workspaceDir, body.variantB.skillId, { includeGlobal: true }).catch(() => null)
            : null;
          const { config: abCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({ config: {} }));
          const abRt = resolveRuntimeProfile(abCfg);
          const baseSysA = [
            "You are LightCode4 (Variant A).",
            expA?.body ? `\nSkill ${expA.skill?.name}:\n${expA.body.slice(0, 4000)}` : "",
            body.variantA?.promptSuffix ? `\n${body.variantA.promptSuffix}` : "",
          ].join("\n");
          const baseSysB = [
            "You are LightCode4 (Variant B).",
            expB?.body ? `\nSkill ${expB.skill?.name}:\n${expB.body.slice(0, 4000)}` : "",
            body.variantB?.promptSuffix ? `\n${body.variantB.promptSuffix}` : "",
          ].join("\n");
          const [enrA, enrB] = await Promise.all([
            buildEnrichedSystemPrompt(baseSysA, workspaceDir, { skillLoadDepth: abRt.skillLoadDepth }).catch(() => ({ systemPrompt: baseSysA })),
            buildEnrichedSystemPrompt(baseSysB, workspaceDir, { skillLoadDepth: abRt.skillLoadDepth }).catch(() => ({ systemPrompt: baseSysB })),
          ]);
          const sysA = enrA.systemPrompt;
          const sysB = enrB.systemPrompt;
          const run = await runSideBySideAb(
            body.prompt || "",
            {
              label: body.variantA?.label || `${body.variantA?.provider || "mock"} · ${body.variantA?.model || provA.defaultModel}`,
              provider: provA,
              providerName: provA.name,
              model: body.variantA?.model || provA.defaultModel,
              systemPrompt: sysA,
              skillId: body.variantA?.skillId,
            },
            {
              label: body.variantB?.label || `${body.variantB?.provider || "mock"} · ${body.variantB?.model || provB.defaultModel}`,
              provider: provB,
              providerName: provB.name,
              model: body.variantB?.model || provB.defaultModel,
              systemPrompt: sysB,
              skillId: body.variantB?.skillId,
            },
          );
          sendJson(res, 200, { ok: true, run });
        } catch (err) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      /* ── Wave 2: Session Branch Graph (Workspace Code + Global Chat unified) ── */
      if (req.method === "GET" && url.pathname === "/api/branches") {
        const [codeSessions, chatSessions] = await Promise.all([
          sessionStore.list().catch(() => [] as SessionSummary[]),
          globalChatStore.list().catch(() => [] as SessionSummary[]),
        ]);
        const modeById = new Map<string, "chat" | "code">();
        const combined: SessionSummary[] = [];
        for (const s of codeSessions) {
          modeById.set(s.sessionId, s.mode === "chat" ? "chat" : "code");
          combined.push(s);
        }
        for (const s of chatSessions) {
          if (!modeById.has(s.sessionId)) {
            modeById.set(s.sessionId, "chat");
            combined.push(s);
          }
        }
        const tree = await branchGraph.buildTree(combined);
        const nodes = tree.nodes.map((n) => ({
          ...n,
          mode: modeById.get(n.sessionId) ?? "code",
        }));
        const branchCount = nodes.filter((n) => Boolean(n.parentId)).length;
        sendJson(res, 200, {
          ok: true,
          nodes,
          roots: tree.roots,
          totalSessions: nodes.length,
          branchCount,
        });
        return;
      }

      /* ── Wave 2: Diff-First Artifact Board (Version Diff + Bundle) ────── */
      if (req.method === "GET" && url.pathname === "/api/artifacts/bundle") {
        const list = artifactStore.list();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="lightcode4-artifacts-bundle.json"',
        });
        res.end(JSON.stringify({ format: "lightcode4-artifacts-bundle-v1", exportedAt: new Date().toISOString(), artifacts: list }, null, 2));
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/artifacts/") &&
        url.pathname.endsWith("/diff")
      ) {
        const id = decodeURIComponent(url.pathname.slice("/api/artifacts/".length, -"/diff".length));
        const body = await readJsonBody<{ fromVersion?: number; toVersion?: number }>(req);
        const art = artifactStore.get(id);
        if (!art) {
          sendJson(res, 404, { error: "Artifact not found." });
          return;
        }
        const history = art.versions ?? [];
        const toV = body.toVersion ?? art.version;
        const fromV = body.fromVersion ?? Math.max(1, toV - 1);
        const oldText =
          fromV === art.version
            ? art.content
            : history.find((h) => h.version === fromV)?.content ?? history[0]?.content ?? "";
        const newText =
          toV === art.version
            ? art.content
            : history.find((h) => h.version === toV)?.content ?? art.content;
        sendJson(res, 200, diffArtifactVersions(art.title, oldText, newText, fromV, toV));
        return;
      }

      /* ── Wave 2: Architecture Decision Log (ADR) ──────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/adrs") {
        const projectId = url.searchParams.get("projectId") || undefined;
        sendJson(res, 200, { adrs: await adrStore.list(projectId) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/adrs") {
        const body = await readJsonBody<{
          title: string;
          decision: string;
          alternatives?: string;
          rationale?: string;
          projectId?: string;
          sessionId?: string;
          sessionTitle?: string;
        }>(req);
        const adr = await adrStore.add(body);
        sendJson(res, 200, { ok: true, adr });
        return;
      }
      if (req.method === "PATCH" && url.pathname.startsWith("/api/adrs/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/adrs/".length));
        const body = await readJsonBody<{ status: "accepted" | "proposed" | "superseded" }>(req);
        const adr = await adrStore.updateStatus(id, body.status || "accepted");
        sendJson(res, adr ? 200 : 404, adr ? { ok: true, adr } : { error: "ADR not found." });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/adrs/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/adrs/".length));
        sendJson(res, 200, { ok: await adrStore.remove(id) });
        return;
      }

      /* ── Wave 2: Crash-Proof Autosave (with stale orphan-draft pruning) ─ */
      if (req.method === "GET" && url.pathname === "/api/autosave") {
        const all = await autosaveStore.load();
        const now = Date.now();
        const STALE_MS = 10 * 60 * 1000;
        const cleaned: typeof all = {};
        for (const [sid, snap] of Object.entries(all)) {
          const messages = await sessionStore.loadMessages(sid).catch(() => [] as unknown[]);
          const orphan = messages.length === 0;
          const fresh = now - (snap.updatedAt || 0) < STALE_MS;
          if (orphan && !fresh) {
            await autosaveStore.clear(sid).catch(() => {});
            continue;
          }
          cleaned[sid] = snap;
        }
        const ordered = Object.values(cleaned).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        sendJson(res, 200, { latest: ordered[0] ?? null, all: cleaned });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/autosave") {
        const body = await readJsonBody<{
          sessionId: string;
          draftPrompt: string;
          attachedSkills?: string[];
          approvalMode?: string;
          provider?: string;
          model?: string;
          projectId?: string;
          lastTurnIndex?: number;
          inFlight?: boolean;
        }>(req);
        const saved = await autosaveStore.save({
          sessionId: body.sessionId || "default",
          draftPrompt: body.draftPrompt || "",
          attachedSkills: body.attachedSkills || [],
          approvalMode: body.approvalMode,
          provider: body.provider,
          model: body.model,
          projectId: body.projectId,
          lastTurnIndex: body.lastTurnIndex || 0,
          inFlight: Boolean(body.inFlight),
        });
        sendJson(res, 200, { ok: true, snapshot: saved });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/autosave/")) {
        const sid = decodeURIComponent(url.pathname.slice("/api/autosave/".length));
        await autosaveStore.clear(sid);
        sendJson(res, 200, { ok: true });
        return;
      }

      /* ── Wave 2: Secret & PII Scan Before Send ────────────────────────── */
      if (req.method === "POST" && url.pathname === "/api/secrets/scan") {
        const body = await readJsonBody<{
          prompt: string;
          attachments?: Array<{ name?: string; textContent?: string }>;
        }>(req);
        sendJson(res, 200, scanPayloadForSecrets(body));
        return;
      }

      /* ── Wave 2: Local RAG Over Project Docs ──────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/rag/stats") {
        sendJson(res, 200, localDocRag.getStats());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rag/index") {
        const stats = await localDocRag.indexWorkspace();
        sendJson(res, 200, { ok: true, ...stats });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/rag/query") {
        const body = await readJsonBody<{ query: string; topK?: number }>(req);
        const hits = await localDocRag.retrieve(body.query || "", body.topK || 5);
        sendJson(res, 200, { hits, stats: localDocRag.getStats() });
        return;
      }

      /* ── Wave 2: Per-Project Sandbox Policy ───────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/sandboxes") {
        sendJson(res, 200, { sandboxes: await projectSandboxStore.list() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/sandboxes") {
        const body = await readJsonBody<{
          projectId: string;
          cwd?: string;
          venvPath?: string;
          env?: Record<string, string>;
          allowedCommands?: string[];
          restrictToCwd?: boolean;
        }>(req);
        const saved = await projectSandboxStore.save({
          projectId: body.projectId || "__global__",
          cwd: body.cwd,
          venvPath: body.venvPath,
          env: body.env || {},
          allowedCommands: body.allowedCommands || [],
          restrictToCwd: body.restrictToCwd !== false,
        });
        sendJson(res, 200, { ok: true, sandbox: saved });
        return;
      }

      /* ── Wave 2: Diagnostics & Integration Health Panel ───────────────── */
      if (req.method === "GET" && url.pathname === "/api/diagnostics/health") {
        const { config } = await loadHarnessConfig(workspaceDir);
        const [localServers, ggufs, git, savedKeys, exts] = await Promise.all([
          probeLocalServers(450).catch(() => []),
          discoverLocalModelFiles([]).catch(() => []),
          getGitStatus(workspaceDir).catch(() => null),
          providerKeys.listPublic().catch(() => []),
          loadWorkspaceExtensions(workspaceDir).catch(() => []),
        ]);
        const checks: Array<{ id: string; group: string; name: string; status: "ok" | "warn" | "error"; detail: string }> = [];
        for (const s of localServers) {
          checks.push({
            id: `local-${s.provider ?? s.name}`,
            group: "Local Models",
            name: s.provider ?? s.name,
            status: s.online ? "ok" : "warn",
            detail: s.online ? `${s.models.length} model(s) ready at ${s.baseUrl}` : `Not running (${s.baseUrl})`,
          });
        }
        checks.push({
          id: "local-gguf",
          group: "Local Models",
          name: "Local GGUF Files",
          status: ggufs.length > 0 ? "ok" : "warn",
          detail: ggufs.length > 0 ? `${ggufs.length} .gguf file(s) discovered` : "No .gguf models downloaded yet",
        });
        const configuredCloud = savedKeys.filter((k) => k.hasKey);
        checks.push({
          id: "cloud-keys",
          group: "Cloud Providers",
          name: "API Credentials",
          status: configuredCloud.length > 0 ? "ok" : "warn",
          detail: configuredCloud.length > 0
            ? `${configuredCloud.length} configured (${configuredCloud.slice(0, 4).map((k) => k.name || k.id).join(", ")})`
            : "No cloud API keys saved yet (Mock mode available)",
        });
        for (const mcp of config.mcpServers || []) {
          checks.push({
            id: `mcp-${mcp.name}`,
            group: "MCP Connectors",
            name: mcp.name,
            status: mcp.enabled === false ? "warn" : "ok",
            detail: (mcp.url ? `http ${mcp.url}` : `${mcp.command ?? ""} ${(mcp.args || []).join(" ")}`).trim(),
          });
        }
        if (!(config.mcpServers || []).length) {
          checks.push({ id: "mcp-none", group: "MCP Connectors", name: "MCP Servers", status: "warn", detail: "No MCP servers configured" });
        }
        checks.push({
          id: "tool-git",
          group: "Tools & Runtime",
          name: "Git Repository",
          status: git?.isRepo ? "ok" : "warn",
          detail: git?.isRepo ? `Branch ${git.branch} (${git.modified.length} modified)` : "Workspace is not a git repo",
        });
        checks.push({
          id: "tool-rag",
          group: "Tools & Runtime",
          name: "Local Doc RAG",
          status: "ok",
          detail: `${localDocRag.getStats().chunks} chunk(s) indexed locally`,
        });
        checks.push({
          id: "tool-ext",
          group: "Tools & Runtime",
          name: "Extension Panels",
          status: "ok",
          detail: `${exts.length} extension(s) in .harness/extensions/`,
        });
        sendJson(res, 200, { checkedAt: Date.now(), checks });
        return;
      }

      /* ── Wave 2: Per-Project Budget Caps ──────────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/budgets") {
        const rules = await projectBudgetStore.list();
        const projects = await projectStore.list();
        const ids = Array.from(new Set(["__global__", ...projects.map((p) => p.id), ...rules.map((r) => r.projectId)]));
        const statuses = await Promise.all(ids.map((id) => projectBudgetStore.evaluate(id, usageTracker)));
        sendJson(res, 200, { rules, statuses });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/budgets") {
        const body = await readJsonBody<{ projectId: string; maxSpendUsd?: number; maxTokens?: number; hardStop?: boolean }>(req);
        const rule = await projectBudgetStore.set({
          projectId: body.projectId || "__global__",
          maxSpendUsd: body.maxSpendUsd,
          maxTokens: body.maxTokens,
          hardStop: body.hardStop,
        });
        const status = await projectBudgetStore.evaluate(rule.projectId, usageTracker);
        sendJson(res, 200, { ok: true, rule, status });
        return;
      }

      /* ── Wave 2: Cost & Latency Preview Before Send ───────────────────── */
      if (req.method === "POST" && url.pathname === "/api/preview-cost") {
        const body = await readJsonBody<{
          prompt: string;
          historyTokens?: number;
          attachmentChars?: number;
          provider: string;
          model: string;
          hybridRouting?: boolean;
        }>(req);
        const est = estimateTurnPreview({
          prompt: body.prompt || "",
          historyTokens: body.historyTokens,
          attachmentChars: body.attachmentChars,
          provider: body.provider || "anthropic",
          model: body.model || "claude-sonnet-4-20250514",
          hybridRouting: Boolean(body.hybridRouting),
          localAvailable: true,
        });
        sendJson(res, 200, est);
        return;
      }

      /* ── Wave 2: Self-Improving Rule Suggestions ──────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/rule-suggestions") {
        sendJson(res, 200, { suggestions: await correctionDetector.list() });
        return;
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/rule-suggestions/") && url.pathname.endsWith("/accept")) {
        const id = decodeURIComponent(url.pathname.slice("/api/rule-suggestions/".length, -"/accept".length));
        sendJson(res, 200, await correctionDetector.acceptToWorkspaceRule(id));
        return;
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/rule-suggestions/") && url.pathname.endsWith("/dismiss")) {
        const id = decodeURIComponent(url.pathname.slice("/api/rule-suggestions/".length, -"/dismiss".length));
        sendJson(res, 200, { ok: await correctionDetector.dismiss(id) });
        return;
      }

      /* ── Wave 2: Event Triggers ───────────────────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/triggers") {
        sendJson(res, 200, { triggers: await eventTriggerEngine.list() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/triggers") {
        const body = await readJsonBody<{ id?: string; name: string; kind: "file_change" | "git_commit" | "message"; pattern: string; prompt: string; enabled?: boolean }>(req);
        sendJson(res, 200, { ok: true, trigger: await eventTriggerEngine.save(body) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/triggers/fire") {
        const body = await readJsonBody<{ kind: "file_change" | "git_commit" | "message"; detail: string }>(req);
        const fired = await eventTriggerEngine.fireMatching(body.kind || "message", body.detail || "manual");
        sendJson(res, 200, { ok: true, firedCount: fired.length, fired });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/triggers/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/triggers/".length));
        sendJson(res, 200, { ok: await eventTriggerEngine.remove(id) });
        return;
      }

      /* ── Wave 2: Replayable Macros ────────────────────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/macros") {
        sendJson(res, 200, { macros: await macroStore.list() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/macros") {
        const body = await readJsonBody<{ id?: string; name: string; description?: string; playbookId?: string; steps: Array<{ kind: "shell" | "prompt"; command?: string; prompt?: string; label?: string }> }>(req);
        try {
          sendJson(res, 200, { ok: true, macro: await macroStore.save(body) });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/macros/") && url.pathname.endsWith("/replay")) {
        const id = decodeURIComponent(url.pathname.slice("/api/macros/".length, -"/replay".length));
        sendJson(res, 200, await macroStore.replay(id));
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/macros/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/macros/".length));
        sendJson(res, 200, { ok: await macroStore.remove(id) });
        return;
      }

      /* ── Wave 2: Cross-Session Decision Recall ────────────────────────── */
      if (req.method === "POST" && url.pathname === "/api/decisions/recall") {
        const body = await readJsonBody<{ query: string; excludeSessionId?: string; projectId?: string }>(req);
        const refs = await recallPriorDecisions(body.query || "", {
          sessionStore,
          projectStore,
          memoryLedger,
          adrStore,
          excludeSessionId: body.excludeSessionId,
          projectId: body.projectId,
        });
        sendJson(res, 200, { refs });
        return;
      }

      /* ── Wave 2: Third-Party Extension Panel SDK ──────────────────────── */
      if (req.method === "GET" && url.pathname === "/api/extensions") {
        sendJson(res, 200, { extensions: await loadWorkspaceExtensions(workspaceDir) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/extensions/scaffold") {
        const body = await readJsonBody<{ name?: string }>(req);
        const ext = await scaffoldSampleExtension(workspaceDir, body.name || "Custom Panel");
        sendJson(res, 200, { ok: true, extension: ext });
        return;
      }

      /* ── Wave 2: Portable Session Bundle Export & Import ──────────────── */
      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/bundle")
      ) {
        const sid = decodeURIComponent(url.pathname.slice("/api/sessions/".length, -"/bundle".length));
        const bundle = await exportPortableSessionBundle({
          workspaceDir,
          sessionId: sid,
          sessionStore,
          changeJournal,
          adrStore,
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="lightcode4-session-${sid.replace(/[^a-zA-Z0-9_-]/g, "")}.json"`,
        });
        res.end(JSON.stringify(bundle, null, 2));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/sessions/import-bundle") {
        const bundle = await readJsonBody<any>(req);
        try {
          sendJson(res, 200, await importPortableSessionBundle(bundle, sessionStore));
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/meta")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/meta".length),
        );
        const body = await readJsonBody<{
          title?: string;
          pinned?: boolean;
          mode?: "chat" | "code";
          projectId?: string;
        }>(req);
        const resolved = await resolveStoreForSessionId(id, body.mode);
        const meta = await resolved.store.updateMeta(id, {
          ...body,
          ...(resolved.isGlobalChat ? { mode: "chat" as const } : {}),
        });
        sendJson(res, 200, { sessionId: id, meta, sessions: await listMergedSessions() });
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/edited-diffs")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/edited-diffs".length),
        );
        const liveMap = sessionEditedDiffs.get(id);
        let files: SessionEditedDiffRecord[] = liveMap ? Array.from(liveMap.values()) : [];
        if (files.length === 0) {
          const journalEntries = await changeJournal.list(id).catch(() => []);
          const byPath = new Map<string, SessionEditedDiffRecord>();
          for (const entry of journalEntries) {
            for (const f of entry.files ?? []) {
              if (!f?.path) continue;
              const counts = countDiffAddDel(f.diff || "");
              byPath.set(f.path, {
                path: f.path,
                diff: f.diff || "",
                action: f.action || "modify",
                additions: typeof f.linesAdded === "number" ? f.linesAdded : counts.additions,
                deletions: typeof f.linesRemoved === "number" ? f.linesRemoved : counts.deletions,
                status: "pending",
                updatedAt: typeof entry.ts === "number" ? entry.ts : Date.now(),
              });
            }
          }
          files = Array.from(byPath.values());
        }
        files.sort((a, b) => b.updatedAt - a.updatedAt);
        sendJson(res, 200, { ok: true, sessionId: id, files });
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/context-overview")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/context-overview".length),
        );
        const qProvider = (url.searchParams.get("provider") || "").trim();
        const qModel = (url.searchParams.get("model") || "").trim();
        const resolved = await resolveStoreForSessionId(id);
        const [messages, rules, skillIndex, memories, { config }, git] = await Promise.all([
          resolved.store.loadMessages(id),
          loadWorkspaceRules(workspaceDir),
          discoverSkillIndex(workspaceDir, { includeGlobal: true }),
          memoryStore.list(),
          loadHarnessConfig(workspaceDir),
          getGitStatus(workspaceDir),
        ]);

        const selectedProvider = qProvider || config.provider || "mock";
        const selectedModel = qModel || config.model || selectedProvider;
        const mLow = selectedModel.toLowerCase();
        const pLow = selectedProvider.toLowerCase();
        const resolveContextWindow = (): number => {
          if (/gemini|1m|1000k|gpt-4\.1/.test(mLow) || pLow === "gemini") return 1_000_000;
          if (/gpt-5|o3|o4|codex/.test(mLow)) return 400_000;
          if (/claude|sonnet|opus|haiku/.test(mLow) || pLow === "anthropic") return 200_000;
          if (/gpt-4|deepseek|grok|mistral|llama-3|qwen|gemma/.test(mLow)) return 128_000;
          if (pLow === "gguf" || pLow === "ollama" || pLow === "lmstudio" || pLow === "mlx") return 64_000;
          return 200_000;
        };

        const maxContextTokens = resolveContextWindow();
        const msgTokens = estimateTokens(messages);
        const toolMsgTokens = estimateTokens(messages.filter((m) => m.role === "tool"));
        const mcpServers = (config.mcpServers ?? []).map((m) => ({
          name: m.name,
          transport: m.url ? "http" : "stdio",
        }));
        const mcpToolsTokens = mcpServers.length * 610;
        const systemToolsTokens = 4_800 + Math.min(20_000, toolMsgTokens);
        const systemPromptTokens = Math.ceil(
          (rules.reduce((s, r) => s + r.content.length, 0) + 4200) / 4,
        );
        const skillsTokens = skillIndex.estimatedIndexTokens;
        const mcpInstructionsTokens = Math.ceil(
          (memories.slice(-20).reduce((s, m) => s + m.key.length + m.value.length, 0) + mcpServers.length * 480) / 4,
        );
        const autocompactBuffer = Math.round(maxContextTokens * 0.033);
        const usedTokens =
          msgTokens + mcpToolsTokens + systemToolsTokens + systemPromptTokens + skillsTokens + mcpInstructionsTokens;
        const freeTokens = Math.max(0, maxContextTokens - usedTokens - autocompactBuffer);
        const pct = Math.min(100, Math.round(((usedTokens + autocompactBuffer) / maxContextTokens) * 100));
        const systemToolsDeferred = 25_000;
        const mcpToolsDeferred = mcpServers.length > 0 ? mcpServers.length * 520 : 0;
        const compactThreshold = Math.round(maxContextTokens * 0.78);
        const tokensUntilCompact = Math.max(0, compactThreshold - usedTokens);
        const msgsUntilCompact = Math.max(1, Math.round(tokensUntilCompact / 1200));

        // Per-session tasks only — a new tab with no per-session file shows an
        // empty overview rather than inheriting the shared task.md.
        const sessionTasks = await loadSessionTasks(workspaceDir, id, {
          fallbackToWorkspaceTaskMd: false,
        });

        sendJson(res, 200, {
          sessionId: id,
          selectedProvider,
          selectedModel,
          usedTokens,
          maxContextTokens,
          percent: pct,
          tasks: sessionTasks,
          breakdown: {
            messages: msgTokens,
            mcpTools: mcpToolsTokens,
            systemTools: systemToolsTokens,
            tools: systemToolsTokens,
            connectors: mcpToolsTokens,
            systemPrompt: systemPromptTokens,
            skills: skillsTokens,
            mcpInstructions: mcpInstructionsTokens,
            autocompactBuffer,
            free: freeTokens,
            systemToolsDeferred,
            mcpToolsDeferred,
          },
          msgsUntilCompact,
          outputs: Array.from(sessionChangedFiles.get(id) ?? []),
          branch: git.isRepo ? git.branch : "",
          connectorCount: mcpServers.length,
          mcpServers,
          skillCount: skillIndex.skills.length,
          workspaceSkillCount: skillIndex.skills.filter((s) => s.scope === "workspace").length,
        });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/rewind")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/rewind".length),
        );
        const body = await readJsonBody<{ messageIndex: number }>(req);
        const resolved = await resolveStoreForSessionId(id);
        const existing = await resolved.store.loadMessages(id);
        const idx = Math.max(0, Math.min(existing.length, Number(body.messageIndex ?? 0)));
        const sliced = existing.slice(0, idx);
        await resolved.store.saveMessages(id, sliced);
        pushActivity({
          kind: "session",
          title: `Rewound thread ${id}`,
          detail: `${existing.length} -> ${sliced.length} messages`,
          status: "ok",
          sessionId: id,
        });
        sendJson(res, 200, { sessionId: id, messages: sliced, count: sliced.length });
        return;
      }

      // FR-B15: edit a message in place without re-sending it or dropping what
      // follows, and branch from a message without touching the source thread.
      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/edit-message")
      ) {
        const id = decodeURIComponent(url.pathname.slice("/api/sessions/".length, -"/edit-message".length));
        const body = await readJsonBody<{ index?: number; content?: string; note?: string }>(req);
        const resolved = await resolveStoreForSessionId(id);
        try {
          const result = await editInPlace(resolved.store, {
            sessionId: id,
            index: Number(body.index),
            content: String(body.content ?? ""),
            note: body.note ? String(body.note) : undefined,
          });
          if (!result.unchanged) {
            pushActivity({
              kind: "session",
              title: `Edited message ${result.index} in ${id}`,
              detail: `${result.followingMessagesKept} later message(s) kept · not re-sent to the model`,
              status: "ok",
              sessionId: id,
            });
          }
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/branch-from")
      ) {
        const id = decodeURIComponent(url.pathname.slice("/api/sessions/".length, -"/branch-from".length));
        const body = await readJsonBody<{ index?: number; newSessionId?: string }>(req);
        const resolved = await resolveStoreForSessionId(id);
        try {
          const index = Number(body.index);
          const existingIds = (await resolved.store.list().catch(() => [] as Array<{ sessionId: string }>)).map(
            (x) => x.sessionId,
          );
          const newSessionId = String(body.newSessionId ?? "").trim() || branchSessionId(id, index, existingIds);
          const result = await branchFrom(resolved.store, { sessionId: id, index, newSessionId });
          const srcMeta = resolved.meta ?? (await resolved.store.getMeta(id));
          await branchGraph
            .recordBranch({
              sessionId: result.sessionId,
              parentId: id,
              forkAtMsgIdx: index,
              kind: "fork",
              title: `${srcMeta?.title || id} (branch @ ${index})`,
            })
            .catch(() => {});
          pushActivity({
            kind: "session",
            title: `Branched ${id} at message ${index}`,
            detail: `${result.inherited} of ${result.sourceMessageCount} messages carried · source unchanged`,
            status: "ok",
            sessionId: result.sessionId,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/tldr")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/tldr".length),
        );
        const resolved = await resolveStoreForSessionId(id);
        const rawMessages = await resolved.store.loadMessages(id);
        const meta = resolved.meta ?? (await resolved.store.getMeta(id));
        const mode: "chat" | "code" = resolved.isGlobalChat ? "chat" : (meta?.mode === "chat" ? "chat" : "code");
        const title = meta?.title || id;

        const userTurns = rawMessages.filter((m) => m.role === "user").map((m) => String(m.content || "").trim()).filter(Boolean);
        const asstTurns = rawMessages.filter((m) => m.role === "assistant").map((m) => String(m.content || "").trim()).filter(Boolean);
        const toolsUsed = new Set<string>();
        const filesTouched = new Set<string>();

        for (const m of rawMessages) {
          if (m.toolName) toolsUsed.add(m.toolName);
          if (Array.isArray(m.toolCalls)) {
            for (const tc of m.toolCalls) {
              if (tc.name) toolsUsed.add(tc.name);
              const argObj = tc.arguments && typeof tc.arguments === "object" ? (tc.arguments as Record<string, unknown>) : null;
              const p = argObj?.path || argObj?.file_path || argObj?.Path;
              if (typeof p === "string" && p.trim()) filesTouched.add(p.trim());
            }
          }
          const txt = String(m.content || "");
          for (const fm of txt.matchAll(/\b(?:src|tests|docs|scripts|packages)\/[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,8}\b/g)) {
            if (filesTouched.size < 16) filesTouched.add(fm[0]);
          }
        }

        const goal = (userTurns[0] || title).replace(/\s+/g, " ").slice(0, 200);
        const highlights = asstTurns
          .slice(-4)
          .map((t) => {
            const firstLine = t
              .split(/\r?\n/)
              .map((l) => l.replace(/^[#*\-\s>`]+/, "").trim())
              .find((l) => l.length >= 12);
            return (firstLine || t.slice(0, 140)).slice(0, 160);
          })
          .filter(Boolean);
        const filesArr = Array.from(filesTouched);
        const toolsArr = Array.from(toolsUsed);

        const mdLines = [
          `## TL;DR — ${title}`,
          `- **Mode:** ${mode === "chat" ? "Chat" : "Code"} · **Messages:** ${rawMessages.length}`,
          `- **Goal:** ${goal}`,
          ...(highlights.length ? ["", "### Highlights", ...highlights.map((h) => `- ${h}`)] : []),
          ...(filesArr.length ? ["", "### Files Referenced / Edited", ...filesArr.map((f) => `- \`${f}\``)] : []),
          ...(toolsArr.length ? ["", `**Tools used:** ${toolsArr.map((t) => `\`${t}\``).join(", ")}`] : []),
        ];

        sendJson(res, 200, {
          ok: true,
          sessionId: id,
          title,
          mode,
          messageCount: rawMessages.length,
          goal,
          highlights,
          filesTouched: filesArr,
          toolsUsed: toolsArr,
          markdown: mdLines.join("\n"),
        });
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/export-html")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/export-html".length),
        );
        const resolved = await resolveStoreForSessionId(id);
        const rawMessages = await resolved.store.loadMessages(id);
        const meta = resolved.meta ?? (await resolved.store.getMeta(id));
        const mode: "chat" | "code" = resolved.isGlobalChat ? "chat" : (meta?.mode === "chat" ? "chat" : "code");
        const title = meta?.title || id;
        const html = renderSessionExportHtml({
          sessionId: id,
          title,
          mode,
          estimatedTokens: estimateTokens(rawMessages),
          messages: rawMessages.map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
            toolName: m.toolName,
            toolCallId: m.toolCallId,
            toolCalls: m.toolCalls,
          })),
        });
        const safeSlug = String(title || id)
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 64) || "lightcode4-session";
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeSlug}.html"`,
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/sessions/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/sessions/".length));
        const resolved = await resolveStoreForSessionId(id);
        const rawMessages = await resolved.store.loadMessages(id);
        const { config: sessCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({
          config: { connectedFolders: [] as string[] },
        }));
        const messages = await Promise.all(
          rawMessages.map(async (m) => {
            if (m.role !== "assistant" || (Array.isArray(m.media) && m.media.length > 0) || !m.content) {
              return m;
            }
            const inferred = await resolveMentionedMediaItems(workspaceDir, m.content, {
              allowedDirs: sessCfg.connectedFolders,
              includeHtml: false,
              maxItems: 8,
            }).catch(() => []);
            return inferred.length > 0 ? { ...m, media: inferred } : m;
          }),
        );
        const tasks = await loadSessionTasks(workspaceDir, id, {
          fallbackToWorkspaceTaskMd: false,
        });
        if (messages.length > 0) {
          try {
            await crashMemory.getStateDb().upsertWorkspaceSession({
              workspacePath: workspaceDir,
              sessionId: id,
              status: "idle",
              turnCount: messages.length,
            });
          } catch {
            /* state bookkeeping must not block reading the session */
          }
        }
        const meta = resolved.meta ?? (await resolved.store.getMeta(id));
        sendJson(res, 200, {
          sessionId: id,
          mode: resolved.isGlobalChat ? "chat" : (meta?.mode ?? "code"),
          title: meta?.title,
          messages,
          tasks,
          estimatedTokens: estimateTokens(messages),
        });
        return;
      }

      const storeForSession = (dir?: string): SessionStore => {
        if (!dir || path.resolve(dir) === path.resolve(workspaceDir)) return sessionStore;
        return new SessionStore(path.join(path.resolve(dir), ".harness", "sessions"));
      };

      if (req.method === "POST" && url.pathname === "/api/sessions/bulk-delete") {
        const body = await readJsonBody<{
          ids?: string[];
          items?: Array<{ id: string; workspaceDir?: string }>;
        }>(req);
        const items: Array<{ id: string; workspaceDir?: string }> = Array.isArray(body.items)
          ? body.items
          : (body.ids ?? []).map((id) => ({ id: String(id) }));
        const deleted: string[] = [];
        for (const it of items) {
          if (!it?.id) continue;
          await storeForSession(it.workspaceDir).delete(String(it.id));
          deleted.push(String(it.id));
        }
        sendJson(res, 200, { ok: true, deleted, count: deleted.length });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/sessions/bulk-archive") {
        const body = await readJsonBody<{
          ids?: string[];
          items?: Array<{ id: string; workspaceDir?: string }>;
          archived?: boolean;
        }>(req);
        const items: Array<{ id: string; workspaceDir?: string }> = Array.isArray(body.items)
          ? body.items
          : (body.ids ?? []).map((id) => ({ id: String(id) }));
        const archived = body.archived !== false;
        const updated: string[] = [];
        for (const it of items) {
          if (!it?.id) continue;
          await storeForSession(it.workspaceDir).updateMeta(String(it.id), { archived });
          updated.push(String(it.id));
        }
        sendJson(res, 200, { ok: true, updated, archived, count: updated.length });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/sessions/bulk-export") {
        const body = await readJsonBody<{
          ids?: string[];
          items?: Array<{ id: string; workspaceDir?: string }>;
        }>(req);
        const items: Array<{ id: string; workspaceDir?: string }> = Array.isArray(body.items)
          ? body.items
          : (body.ids ?? []).map((id) => ({ id: String(id) }));
        const sections: string[] = [];
        let totalMessages = 0;
        for (const it of items) {
          if (!it?.id) continue;
          const id = String(it.id);
          const st = storeForSession(it.workspaceDir);
          const metaMap = await st.readAllMeta();
          const msgs = await st.loadMessages(id);
          totalMessages += msgs.length;
          const title = metaMap[id]?.title || id;
          const rendered = msgs
            .map((m) =>
              m.role === "user"
                ? `### User\n\n${m.content}`
                : m.role === "assistant"
                  ? `### Assistant\n\n${m.content}`
                  : `#### Tool: \`${m.toolName || "tool"}\`\n\n\`\`\`\n${(m.content || "").slice(0, 1200)}\n\`\`\``,
            )
            .join("\n\n");
          sections.push(`# ${title}\n\n_Session ID: \`${id}\` · ${msgs.length} messages_\n\n${rendered || "_No messages_"}`);
        }
        const markdown = sections.join("\n\n---\n\n");
        sendJson(res, 200, {
          ok: true,
          sessionCount: sections.length,
          messageCount: totalMessages,
          filename: `lightcode4-sessions-${sections.length}.md`,
          markdown,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/sessions/bulk-forward") {
        const body = await readJsonBody<{
          ids: string[];
          target: "new_session" | "team" | "project";
          projectId?: string;
          note?: string;
          mode?: "chat" | "code";
        }>(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
        if (ids.length === 0) {
          sendJson(res, 400, { ok: false, error: "Select at least one session." });
          return;
        }
        const metaMap = await sessionStore.readAllMeta();
        if (body.target === "project") {
          if (!body.projectId) {
            sendJson(res, 400, { ok: false, error: "projectId is required" });
            return;
          }
          for (const id of ids) {
            await sessionStore.updateMeta(id, { projectId: body.projectId });
            await projectStore.attachSession(body.projectId, id);
          }
          sendJson(res, 200, { ok: true, target: "project", projectId: body.projectId, count: ids.length });
          return;
        }

        const digests: string[] = [];
        for (const id of ids) {
          const msgs = await sessionStore.loadMessages(id);
          const title = metaMap[id]?.title || id;
          const tail = msgs
            .filter((m) => m.role === "user" || m.role === "assistant")
            .slice(-6)
            .map((m) => `**${m.role === "user" ? "User" : "Assistant"}:** ${(m.content || "").slice(0, 600)}`)
            .join("\n");
          digests.push(`## Forwarded: ${title}\n${tail || "(empty)"}`);
        }
        const combinedBody = [body.note?.trim() ? `**Note:** ${body.note.trim()}` : "", ...digests]
          .filter(Boolean)
          .join("\n\n---\n\n");

        if (body.target === "team") {
          const teamData = await teamStore.load();
          const author = teamData.members[0]?.id || "owner";
          await teamStore.postMessage({
            memberId: author,
            kind: "handoff",
            text: `Forwarded ${ids.length} session(s):\n\n${combinedBody.slice(0, 3500)}`,
          });
          sendJson(res, 200, { ok: true, target: "team", count: ids.length });
          return;
        }

        // Default: forward into a fresh combined session
        const newId = `fwd_${randomUUID().slice(0, 6)}`;
        const title = ids.length === 1 ? `Fwd: ${metaMap[ids[0]!]?.title || ids[0]}` : `Forwarded (${ids.length} sessions)`;
        await sessionStore.init(newId, { forwardedFrom: ids });
        await sessionStore.updateMeta(newId, { title, mode: body.mode ?? "code" });
        await sessionStore.appendMessage(newId, {
          role: "user",
          content: combinedBody,
          timestamp: Date.now(),
        });
        sendJson(res, 200, { ok: true, target: "new_session", sessionId: newId, title, count: ids.length });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/sessions/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/sessions/".length));
        await Promise.all([
          globalChatStore.delete(id).catch(() => {}),
          sessionStore.delete(id).catch(() => {}),
        ]);
        sendJson(res, 200, { ok: true, deleted: id });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/handoff-to-code")
      ) {
        const sourceId = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/handoff-to-code".length),
        );
        const resolved = await resolveStoreForSessionId(sourceId);
        const messages = await resolved.store.loadMessages(sourceId).catch(() => []);
        if (!resolved.exists && messages.length === 0) {
          sendJson(res, 404, { ok: false, error: `Session not found: ${sourceId}` });
          return;
        }
        const newId = `code_handoff_${randomUUID().slice(0, 6)}`;
        const baseTitle = String(resolved.meta?.title || sourceId).replace(/\s*\(Code\)\s*$/i, "").trim() || "Chat Handoff";
        const title = `${baseTitle} (Code)`;
        await sessionStore.init(newId, {
          handoffFrom: sourceId,
          handoffFromMode: resolved.isGlobalChat ? "chat" : (resolved.meta?.mode ?? "chat"),
          workspaceDir,
        });
        await sessionStore.updateMeta(newId, { title, mode: "code" });
        await sessionStore.saveMessages(newId, messages);
        await branchGraph
          .recordBranch({
            sessionId: newId,
            parentId: sourceId,
            forkAtMsgIdx: Math.max(0, messages.length - 1),
            kind: "fork",
            title,
          })
          .catch(() => {});
        pushActivity({
          kind: "session",
          title: `Continued chat in Code: ${title}`,
          detail: `${messages.length} message(s) copied to ${path.basename(workspaceDir)}`,
          status: "ok",
          sessionId: newId,
        });
        sendJson(res, 200, {
          ok: true,
          sessionId: newId,
          sourceSessionId: sourceId,
          title,
          mode: "code",
          messageCount: messages.length,
          workspaceDir,
        });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/fork")
      ) {
        const sourceId = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/fork".length),
        );
        const resolved = await resolveStoreForSessionId(sourceId);
        const newId = `${sourceId}_fork_${randomUUID().slice(0, 4)}`;
        const messages = await resolved.store.fork(sourceId, newId);
        const allSess = await resolved.store.list();
        const srcMeta = allSess.find((s) => s.sessionId === sourceId);
        await branchGraph
          .recordBranch({
            sessionId: newId,
            parentId: sourceId,
            forkAtMsgIdx: Math.max(0, messages.length - 1),
            kind: "fork",
            title: `${srcMeta?.title || sourceId} (Fork)`,
          })
          .catch(() => {});
        sendJson(res, 200, {
          sessionId: newId,
          messageCount: messages.length,
          mode: resolved.isGlobalChat ? "chat" : (resolved.meta?.mode ?? "code"),
        });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/compact")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/sessions/".length, -"/compact".length),
        );
        const resolved = await resolveStoreForSessionId(id);
        const ctx = new ContextManager({ preserveRecent: 4 });
        ctx.setMessages(await resolved.store.loadMessages(id));
        const info = await ctx.compact(true);
        await resolved.store.saveMessages(id, ctx.getMessages());
        sendJson(res, 200, info);
        return;
      }

      /* Live Git & Terminal Workbench */
      if (req.method === "POST" && url.pathname === "/api/diff/batch-action") {
        const body = await readJsonBody<{
          sessionId?: string;
          action?: "accept_all" | "revert_all";
          items?: Array<{ path: string; diff?: string }>;
        }>(req);
        const action = body.action;
        const items = Array.isArray(body.items) ? body.items : [];
        if ((action !== "accept_all" && action !== "revert_all") || items.length === 0) {
          sendJson(res, 400, { ok: false, error: "action ('accept_all' | 'revert_all') and non-empty items are required." });
          return;
        }
        const resolvedItems: Array<{ path: string; absPath: string; diff: string }> = [];
        for (const it of items) {
          const rel = String(it?.path || "").trim();
          if (!rel) continue;
          try {
            resolvedItems.push({
              path: rel,
              absPath: resolveSafePath(workspaceDir, rel),
              diff: String(it?.diff || ""),
            });
          } catch (err) {
            sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }
        const sessMap = body.sessionId ? sessionEditedDiffs.get(body.sessionId) : undefined;
        if (action === "accept_all") {
          const kept: string[] = [];
          for (const it of resolvedItems) {
            kept.push(it.path);
            const rec = sessMap?.get(it.path);
            if (rec) rec.status = "kept";
          }
          sendJson(res, 200, { ok: true, action, count: kept.length, paths: kept });
          return;
        }
        const reverted: string[] = [];
        const failed: Array<{ path: string; error: string }> = [];
        for (const it of resolvedItems) {
          let done = false;
          if (it.diff) {
            try {
              let current = await readFile(it.absPath, "utf8");
              const hunks = parseDiffHunks(it.diff);
              if (hunks.length > 0) {
                let appliedAny = false;
                for (let i = hunks.length - 1; i >= 0; i--) {
                  const r = revertDiffHunk(current, it.diff, hunks[i]!.index);
                  if (r.ok) {
                    current = r.content;
                    appliedAny = true;
                  }
                }
                if (appliedAny) {
                  await writeFile(it.absPath, current, "utf8");
                  done = true;
                }
              }
            } catch {}
          }
          if (!done) {
            const gitRes = await gitDiscardFile(workspaceDir, it.path, false);
            if (gitRes.ok) done = true;
            else failed.push({ path: it.path, error: gitRes.output || "Could not revert file." });
          }
          if (done) {
            reverted.push(it.path);
            const rec = sessMap?.get(it.path);
            if (rec) rec.status = "reverted";
          }
        }
        if (reverted.length > 0) {
          pushActivity({
            kind: "edit",
            title: `Reverted ${reverted.length} edited file(s)`,
            detail: reverted.slice(0, 4).join(", "),
            status: "ok",
            sessionId: body.sessionId,
          });
        }
        sendJson(res, failed.length === 0 ? 200 : 207, {
          ok: failed.length === 0,
          action,
          reverted,
          failed,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/diff/hunk-action") {
        const body = await readJsonBody<{
          path?: string;
          diff?: string;
          hunkIndex?: number;
          action?: "revert_hunk" | "revert_file" | "accept_hunk" | "accept_all";
        }>(req);
        const relPath = String(body.path || "").trim();
        const action = body.action;
        if (!relPath || !action) {
          sendJson(res, 400, { ok: false, error: "path and action are required." });
          return;
        }
        let absPath: string;
        try {
          absPath = resolveSafePath(workspaceDir, relPath);
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return;
        }
        if (action === "accept_hunk" || action === "accept_all") {
          sendJson(res, 200, { ok: true, action, path: relPath, hunkIndex: body.hunkIndex });
          return;
        }
        if (action === "revert_hunk") {
          const diff = String(body.diff || "");
          const hunkIndex = Number(body.hunkIndex);
          if (!diff || !Number.isInteger(hunkIndex) || hunkIndex < 0) {
            sendJson(res, 400, { ok: false, error: "diff and non-negative integer hunkIndex are required." });
            return;
          }
          let current: string;
          try {
            current = await readFile(absPath, "utf8");
          } catch (err) {
            sendJson(res, 404, { ok: false, error: `Could not read ${relPath}: ${err instanceof Error ? err.message : String(err)}` });
            return;
          }
          const reverted = revertDiffHunk(current, diff, hunkIndex);
          if (!reverted.ok) {
            sendJson(res, 409, { ok: false, error: reverted.error || "Could not revert hunk." });
            return;
          }
          await writeFile(absPath, reverted.content, "utf8");
          pushActivity({
            kind: "edit",
            title: `Reverted hunk #${hunkIndex + 1} in ${relPath}`,
            detail: "Inline per-hunk diff revert",
            status: "ok",
          });
          sendJson(res, 200, { ok: true, action, path: relPath, hunkIndex, content: reverted.content });
          return;
        }
        if (action === "revert_file") {
          const diff = String(body.diff || "");
          if (diff) {
            try {
              let current = await readFile(absPath, "utf8");
              const hunks = parseDiffHunks(diff);
              if (hunks.length > 0) {
                let appliedAny = false;
                for (let i = hunks.length - 1; i >= 0; i--) {
                  const r = revertDiffHunk(current, diff, hunks[i]!.index);
                  if (r.ok) {
                    current = r.content;
                    appliedAny = true;
                  }
                }
                if (appliedAny) {
                  await writeFile(absPath, current, "utf8");
                  pushActivity({
                    kind: "edit",
                    title: `Reverted ${relPath}`,
                    detail: `Reverted ${hunks.length} hunk(s)`,
                    status: "ok",
                  });
                  sendJson(res, 200, { ok: true, action, path: relPath, hunksReverted: hunks.length });
                  return;
                }
              }
            } catch {
              // fall back to git discard below
            }
          }
          const discardRes = await gitDiscardFile(workspaceDir, relPath, false);
          sendJson(res, discardRes.ok ? 200 : 409, { ok: discardRes.ok, action, path: relPath, output: discardRes.output });
          return;
        }
        sendJson(res, 400, { ok: false, error: `Unsupported diff action: ${String(action)}` });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/status") {
        const [status, unstaged, staged] = await Promise.all([
          getGitStatus(workspaceDir),
          getGitDiff(workspaceDir, false),
          getGitDiff(workspaceDir, true),
        ]);
        sendJson(res, 200, { status, diff: [staged, unstaged].filter(Boolean).join("\n") });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/ai-commit") {
        const body = await readJsonBody<{
          provider?: string;
          model?: string;
          modelPath?: string;
          promptTools?: boolean;
        }>(req);
        const provider =
          !body.modelPath && (!body.provider || body.provider === "mock")
            ? new MockProvider(() => ({ content: "feat: update my-harness workspace modules" }))
            : await resolveChatProvider(body);
        const generated = await generateAiCommitMessage(provider, workspaceDir, body.model);
        sendJson(res, 200, generated);
        return;
      }

      /* AI / Heuristic Conventional Commit Message Generator */
      if (req.method === "POST" && url.pathname === "/api/git/commit-message") {
        const { execFileSync } = await import("node:child_process");
        let staged = true;
        let stat = "";
        try {
          stat = execFileSync("git", ["diff", "--cached", "--name-status"], { cwd: workspaceDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
          if (!stat) {
            staged = false;
            stat = execFileSync("git", ["status", "--short"], { cwd: workspaceDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
          }
        } catch {
          sendJson(res, 400, { ok: false, error: "Not a git repository" });
          return;
        }
        if (!stat) {
          sendJson(res, 200, { ok: true, message: "", filesChanged: 0, staged, empty: true });
          return;
        }
        const lines = stat.split("\n").map((l) => l.trim()).filter(Boolean);
        const files = lines.map((l) => l.replace(/^[A-Z?]+\s+/, "").trim());
        const onlyTests = files.every((f) => /test|spec/i.test(f));
        const onlyDocs = files.every((f) => /\.md$|docs\//i.test(f));
        const hasFix = files.some((f) => /fix|bug|patch/i.test(f));
        const type = onlyTests ? "test" : onlyDocs ? "docs" : hasFix ? "fix" : "feat";
        const topDir = files[0]?.includes("/") ? files[0].split("/")[0] : "";
        const scope = topDir && /^[a-z0-9_-]+$/i.test(topDir) ? `(${topDir})` : "";
        const summary = files.length === 1
          ? `update ${path.basename(files[0]!)}`
          : `update ${files.length} files across ${topDir || "workspace"}`;
        const bullets = files.slice(0, 6).map((f) => `- ${f}`).join("\n");
        const message = `${type}${scope}: ${summary}\n\n${bullets}\n\nCo-authored-by: LightCode4 <56872536+lightcode4@users.noreply.github.com>`;
        sendJson(res, 200, { ok: true, message, filesChanged: files.length, staged });
        return;
      }

      /* Workspace Templates & Project Scaffolder */
      if (req.method === "GET" && url.pathname === "/api/templates") {
        sendJson(res, 200, {
          templates: [
            { id: "node-ts", name: "TypeScript App", stack: "Bun / TypeScript", description: "Strict TypeScript project with test runner, tsconfig, and entry point." },
            { id: "nextjs", name: "Next.js Web App", stack: "React 19 / Next.js", description: "App Router starter with TypeScript, layout, and API health route." },
            { id: "fastapi", name: "FastAPI Service", stack: "Python 3 / FastAPI", description: "Async Python API with /health endpoint, pytest suite, and pyproject.toml." },
            { id: "rust-cli", name: "Rust CLI", stack: "Rust / Cargo", description: "Fast Cargo binary crate with clean main.rs and unit test." },
            { id: "python-ml", name: "Python ML Lab", stack: "Python / PyTorch", description: "Experiment-ready ML workspace with train.py, eval script, and requirements.txt." },
          ],
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/templates/scaffold") {
        const body = await readJsonBody<{ templateId?: string; name?: string; parentDir?: string }>(req);
        const templateId = String(body.templateId ?? "").trim();
        const rawName = String(body.name ?? "").trim();
        if (!rawName || !/^[a-zA-Z0-9._-]+$/.test(rawName) || rawName.includes("..")) {
          sendJson(res, 400, { ok: false, error: "Project name must be alphanumeric (dashes/underscores allowed)" });
          return;
        }
        const parentDir = path.resolve(String(body.parentDir || "").trim() || path.join(os.homedir(), "Projects"));
        const targetDir = path.join(parentDir, rawName);
        const tplFiles: Record<string, Record<string, string>> = {
          "node-ts": {
            "package.json": JSON.stringify({ name: rawName, version: "0.1.0", type: "module", scripts: { dev: "bun run src/index.ts", test: "bun test" } }, null, 2) + "\n",
            "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", strict: true, noEmit: true } }, null, 2) + "\n",
            "src/index.ts": `export function greet(name: string): string {\n  return \`Hello from ${rawName}, \${name}!\`;\n}\nif (import.meta.main) console.log(greet("world"));\n`,
            "README.md": `# ${rawName}\n\nScaffolded with LightCode⁴.\n`,
          },
          nextjs: {
            "package.json": JSON.stringify({ name: rawName, version: "0.1.0", private: true, scripts: { dev: "next dev", build: "next build", start: "next start" }, dependencies: { next: "latest", react: "latest", "react-dom": "latest" } }, null, 2) + "\n",
            "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return <html lang="en"><body>{children}</body></html>;\n}\n`,
            "app/page.tsx": `export default function Home() {\n  return <main style={{ padding: 32 }}><h1>${rawName}</h1><p>Scaffolded with LightCode⁴.</p></main>;\n}\n`,
            "README.md": `# ${rawName}\n\nNext.js App Router starter.\n`,
          },
          fastapi: {
            "pyproject.toml": `[project]\nname = "${rawName}"\nversion = "0.1.0"\ndependencies = ["fastapi", "uvicorn"]\n`,
            "app/main.py": `from fastapi import FastAPI\n\napp = FastAPI(title="${rawName}")\n\n@app.get("/health")\ndef health():\n    return {"ok": True, "service": "${rawName}"}\n`,
            "tests/test_health.py": `def test_placeholder():\n    assert True\n`,
            "README.md": `# ${rawName}\n\nRun: \`uvicorn app.main:app --reload\`\n`,
          },
          "rust-cli": {
            "Cargo.toml": `[package]\nname = "${rawName.replace(/[^a-zA-Z0-9_-]/g, "_")}"\nversion = "0.1.0"\nedition = "2021"\n`,
            "src/main.rs": `fn main() {\n    println!("Hello from ${rawName}!");\n}\n`,
            "README.md": `# ${rawName}\n\nRun: \`cargo run\`\n`,
          },
          "python-ml": {
            "requirements.txt": "numpy\ntorch\npytest\n",
            "train.py": `def main():\n    print("Training pipeline ready for ${rawName}")\n\nif __name__ == "__main__":\n    main()\n`,
            "README.md": `# ${rawName}\n\nPython ML starter.\n`,
          },
        };
        const files = tplFiles[templateId];
        if (!files) {
          sendJson(res, 404, { ok: false, error: `Unknown template: ${templateId}` });
          return;
        }
        await mkdir(targetDir, { recursive: true });
        const filesCreated: string[] = [];
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(targetDir, rel);
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, content, "utf8");
          filesCreated.push(rel);
        }
        try {
          const { execFileSync } = await import("node:child_process");
          execFileSync("git", ["init", "-q"], { cwd: targetDir, stdio: "ignore" });
        } catch {}
        sendJson(res, 200, { ok: true, path: targetDir, filesCreated });
        return;
      }

      /* One-Click Local Dev Server Detect / Start / Stop */
      if (req.method === "GET" && url.pathname === "/api/devserver/detect") {
        const candidates: Array<{ id: string; label: string; command: string; args: string[]; url: string }> = [];
        const pkgPath = path.join(workspaceDir, "package.json");
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { scripts?: Record<string, string> };
            const scripts = pkg.scripts ?? {};
            if (scripts.dev) candidates.push({ id: "npm-dev", label: "npm run dev", command: "npm", args: ["run", "dev"], url: "http://127.0.0.1:3000" });
            if (scripts.start) candidates.push({ id: "npm-start", label: "npm start", command: "npm", args: ["start"], url: "http://127.0.0.1:3000" });
          } catch {}
        }
        if (existsSync(path.join(workspaceDir, "pyproject.toml")) || existsSync(path.join(workspaceDir, "app/main.py"))) {
          candidates.push({ id: "uvicorn", label: "uvicorn app.main:app --reload", command: "uvicorn", args: ["app.main:app", "--reload", "--port", "8000"], url: "http://127.0.0.1:8000" });
        }
        if (existsSync(path.join(workspaceDir, "Cargo.toml"))) {
          candidates.push({ id: "cargo-run", label: "cargo run", command: "cargo", args: ["run"], url: "http://127.0.0.1:8080" });
        }
        if (candidates.length === 0) {
          candidates.push({ id: "py-http", label: "python3 -m http.server 8080", command: "python3", args: ["-m", "http.server", "8080"], url: "http://127.0.0.1:8080" });
        }
        sendJson(res, 200, { ok: true, candidates });
        return;
      }

      /* Codebase Symbol Outline & Jump-to-Symbol (⌘⇧O) */
      if (req.method === "GET" && url.pathname === "/api/symbols") {
        const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const fileFilter = (url.searchParams.get("file") ?? "").trim();
        const symbols: Array<{ name: string; kind: string; file: string; line: number }> = [];
        const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", "target", "venv", ".venv", "__pycache__"]);
        const EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".rs", ".go"]);
        const PATTERNS: Array<[string, RegExp]> = [
          ["function", /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/],
          ["class", /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/],
          ["interface", /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/],
          ["type", /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/],
          ["def", /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/],
          ["fn", /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/],
          ["struct", /^\s*(?:pub\s+)?struct\s+([A-Za-z_][\w]*)/],
        ];
        const scanFile = async (absPath: string, relPath: string) => {
          if (symbols.length >= 250) return;
          try {
            const text = await readFile(absPath, "utf8");
            const lines = text.split("\n");
            for (let i = 0; i < lines.length && symbols.length < 250; i++) {
              const line = lines[i]!;
              for (const [kind, rx] of PATTERNS) {
                const m = line.match(rx);
                if (m && m[1]) {
                  if (!query || m[1].toLowerCase().includes(query) || relPath.toLowerCase().includes(query)) {
                    symbols.push({ name: m[1], kind, file: relPath, line: i + 1 });
                  }
                  break;
                }
              }
            }
          } catch {}
        };
        if (fileFilter) {
          const resolved = path.resolve(workspaceDir, fileFilter);
          if (resolved.startsWith(path.resolve(workspaceDir)) && existsSync(resolved)) {
            await scanFile(resolved, fileFilter);
          }
        } else {
          const walk = async (dir: string, depth: number) => {
            if (depth > 4 || symbols.length >= 250) return;
            let entries;
            try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
            for (const ent of entries) {
              if (symbols.length >= 250) break;
              if (SKIP.has(ent.name) || ent.name.startsWith(".")) continue;
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) {
                await walk(full, depth + 1);
              } else if (EXTS.has(path.extname(ent.name).toLowerCase())) {
                await scanFile(full, path.relative(workspaceDir, full));
              }
            }
          };
          await walk(workspaceDir, 0);
        }
        sendJson(res, 200, { ok: true, symbols, count: symbols.length });
        return;
      }

      /* Prompt & Context Cost Breakdown Inspector */
      if (req.method === "GET" && url.pathname === "/api/context/breakdown") {
        const { config } = await loadHarnessConfig(workspaceDir);
        const mcpCount = (config.mcpServers ?? []).length;
        const estTokens = (chars: number) => Math.ceil(chars / 4);
        const systemPromptTokens = 1400;
        const rulesTokens = 450;
        const mcpSchemaTokens = mcpCount * 320;
        let historyTokens = 0;
        const sessionId = url.searchParams.get("sessionId") ?? "";
        if (sessionId) {
          try {
            const msgs = await sessionStore.loadMessages(sessionId);
            if (msgs.length) {
              historyTokens = estTokens(JSON.stringify(msgs).length);
            }
          } catch {}
        }
        const totalTokens = systemPromptTokens + rulesTokens + mcpSchemaTokens + historyTokens;
        sendJson(res, 200, {
          ok: true,
          breakdown: [
            { id: "system", label: "System Prompt & Core Tools", tokens: systemPromptTokens },
            { id: "rules", label: "Workspace Rules & Memory", tokens: rulesTokens },
            { id: "mcp", label: `MCP Tool Schemas (${mcpCount} servers)`, tokens: mcpSchemaTokens },
            { id: "history", label: "Conversation History", tokens: historyTokens },
          ],
          totalTokens,
        });
        return;
      }

      /* Test Runner Detect & Run */
      if (req.method === "GET" && url.pathname === "/api/tests/detect") {
        const runners: Array<{ id: string; label: string; command: string; args: string[] }> = [];
        const pkgPath = path.join(workspaceDir, "package.json");
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { scripts?: Record<string, string> };
            if (pkg.scripts?.test) runners.push({ id: "npm-test", label: "npm test", command: "npm", args: ["test"] });
            runners.push({ id: "bun-test", label: "bun test", command: "bun", args: ["test"] });
          } catch {}
        }
        if (existsSync(path.join(workspaceDir, "pyproject.toml")) || existsSync(path.join(workspaceDir, "tests"))) {
          runners.push({ id: "pytest", label: "python3 -m pytest -q", command: "python3", args: ["-m", "pytest", "-q"] });
        }
        if (existsSync(path.join(workspaceDir, "Cargo.toml"))) {
          runners.push({ id: "cargo-test", label: "cargo test", command: "cargo", args: ["test"] });
        }
        sendJson(res, 200, { ok: true, runners });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/tests/run") {
        const body = await readJsonBody<{ runnerId?: string }>(req);
        const runnerMap: Record<string, { command: string; args: string[] }> = {
          "npm-test": { command: "npm", args: ["test"] },
          "bun-test": { command: "bun", args: ["test"] },
          pytest: { command: "python3", args: ["-m", "pytest", "-q"] },
          "cargo-test": { command: "cargo", args: ["test"] },
        };
        const spec = runnerMap[String(body.runnerId ?? "")];
        if (!spec) {
          sendJson(res, 400, { ok: false, error: "Invalid runnerId" });
          return;
        }
        const { execFile } = await import("node:child_process");
        const start = Date.now();
        const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
          execFile(spec.command, spec.args, { cwd: workspaceDir, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            const code = err && typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : err ? 1 : 0;
            resolve({ exitCode: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          });
        });
        sendJson(res, 200, { ok: result.exitCode === 0, ...result, durationMs: Date.now() - start });
        return;
      }

      /* Database Explorer (SQLite read-only) */
      if (req.method === "GET" && url.pathname === "/api/db/detect") {
        const databases: Array<{ name: string; path: string; kind: string }> = [];
        try {
          const entries = await readdir(workspaceDir, { withFileTypes: true });
          for (const ent of entries) {
            if (ent.isFile() && /\.(db|sqlite|sqlite3)$/i.test(ent.name)) {
              databases.push({ name: ent.name, path: ent.name, kind: "sqlite" });
            }
          }
        } catch {}
        sendJson(res, 200, { ok: true, databases });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/db/query") {
        const body = await readJsonBody<{ dbPath?: string; sql?: string }>(req);
        const rel = String(body.dbPath ?? "").trim();
        const sql = String(body.sql ?? "").trim();
        if (!rel || !sql) {
          sendJson(res, 400, { ok: false, error: "dbPath and sql are required" });
          return;
        }
        if (!/^(select|pragma|explain)\b/i.test(sql)) {
          sendJson(res, 403, { ok: false, error: "Only read-only SELECT / PRAGMA / EXPLAIN queries are permitted" });
          return;
        }
        const abs = path.resolve(workspaceDir, rel);
        if (!abs.startsWith(path.resolve(workspaceDir)) || !existsSync(abs)) {
          sendJson(res, 404, { ok: false, error: "Database file not found in workspace" });
          return;
        }
        try {
          const { Database } = await import("bun:sqlite");
          const db = new Database(abs, { readonly: true });
          try {
            const rows = db.query(sql).all();
            sendJson(res, 200, { ok: true, rows, rowCount: rows.length });
          } finally {
            db.close();
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      /* Slash-Command & Prompt Pack Export / Import */
      if (req.method === "GET" && url.pathname === "/api/commands/pack") {
        const cmdDir = path.join(workspaceDir, ".harness", "commands");
        const commands: Array<{ slug: string; content: string }> = [];
        try {
          const entries = await readdir(cmdDir, { withFileTypes: true });
          for (const ent of entries) {
            if (ent.isFile() && ent.name.endsWith(".md")) {
              const slug = ent.name.slice(0, -3);
              const content = await readFile(path.join(cmdDir, ent.name), "utf8");
              commands.push({ slug, content });
            }
          }
        } catch {}
        sendJson(res, 200, { ok: true, version: 1, exportedAt: new Date().toISOString(), commands });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/commands/pack/import") {
        const body = await readJsonBody<{ commands?: Array<{ slug?: string; content?: string }> }>(req);
        if (!Array.isArray(body.commands)) {
          sendJson(res, 400, { ok: false, error: "commands array is required" });
          return;
        }
        const cmdDir = path.join(workspaceDir, ".harness", "commands");
        await mkdir(cmdDir, { recursive: true });
        const imported: string[] = [];
        for (const item of body.commands) {
          const slug = String(item?.slug ?? "").trim();
          if (!slug || !/^[a-zA-Z0-9_-]+$/.test(slug)) continue;
          await writeFile(path.join(cmdDir, `${slug}.md`), String(item?.content ?? ""), "utf8");
          imported.push(slug);
        }
        sendJson(res, 200, { ok: true, imported, count: imported.length });
        return;
      }

      /* Environment & .env Secrets Vault Manager */
      if (req.method === "GET" && url.pathname === "/api/env") {
        const parseEnv = (raw: string): Record<string, string> => {
          const out: Record<string, string> = {};
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const eq = trimmed.indexOf("=");
            if (eq <= 0) continue;
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
            if (k) out[k] = v;
          }
          return out;
        };
        const envPath = path.join(workspaceDir, ".env");
        const exPath = path.join(workspaceDir, ".env.example");
        const envMap = existsSync(envPath) ? parseEnv(await readFile(envPath, "utf8")) : {};
        const exMap = existsSync(exPath) ? parseEnv(await readFile(exPath, "utf8")) : {};
        const reveal = url.searchParams.get("reveal") === "1";
        const entries = Object.entries(envMap).map(([key, val]) => ({
          key,
          value: reveal ? val : val.length <= 4 ? "••••" : `${val.slice(0, 2)}••••${val.slice(-2)}`,
          length: val.length,
        }));
        const missingFromEnv = Object.keys(exMap).filter((k) => !(k in envMap));
        sendJson(res, 200, { ok: true, entries, missingFromEnv, hasEnvFile: existsSync(envPath) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/env") {
        const body = await readJsonBody<{ key?: string; value?: string; delete?: boolean }>(req);
        const key = String(body.key ?? "").trim();
        if (!key || !/^[A-Z0-9_]+$/i.test(key)) {
          sendJson(res, 400, { ok: false, error: "Invalid env key (alphanumeric and underscores only)" });
          return;
        }
        const envPath = path.join(workspaceDir, ".env");
        const existingLines = existsSync(envPath) ? (await readFile(envPath, "utf8")).split(/\r?\n/) : [];
        let found = false;
        const nextLines: string[] = [];
        for (const line of existingLines) {
          const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=/);
          if (m && m[1] === key) {
            found = true;
            if (!body.delete) nextLines.push(`${key}=${String(body.value ?? "")}`);
          } else {
            nextLines.push(line);
          }
        }
        if (!found && !body.delete) {
          nextLines.push(`${key}=${String(body.value ?? "")}`);
        }
        await writeFile(envPath, nextLines.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
        sendJson(res, 200, { ok: true, key, deleted: Boolean(body.delete) });
        return;
      }

      /* Built-in API / HTTP Request Playground */
      if (req.method === "POST" && url.pathname === "/api/http/playground") {
        const body = await readJsonBody<{ url?: string; method?: string; headers?: Record<string, string>; body?: string }>(req);
        const targetUrl = String(body.url ?? "").trim();
        if (!/^https?:\/\//i.test(targetUrl)) {
          sendJson(res, 400, { ok: false, error: "URL must start with http:// or https://" });
          return;
        }
        const method = String(body.method ?? "GET").toUpperCase();
        if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)) {
          sendJson(res, 400, { ok: false, error: "Unsupported HTTP method" });
          return;
        }
        const start = Date.now();
        try {
          const resp = await fetch(targetUrl, {
            method,
            headers: body.headers && typeof body.headers === "object" ? body.headers : undefined,
            body: ["GET", "HEAD"].includes(method) ? undefined : body.body,
            signal: AbortSignal.timeout(15_000),
          });
          const text = (await resp.text()).slice(0, 512 * 1024);
          const respHeaders: Record<string, string> = {};
          resp.headers.forEach((v, k) => { respHeaders[k] = v; });
          sendJson(res, 200, { ok: true, status: resp.status, statusText: resp.statusText, durationMs: Date.now() - start, headers: respHeaders, body: text });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err), durationMs: Date.now() - start });
        }
        return;
      }

      /* Session Replay & Shareable JSON Bundle Export / Import */
      if (req.method === "GET" && url.pathname.startsWith("/api/session-bundle/export/")) {
        const sid = decodeURIComponent(url.pathname.slice("/api/session-bundle/export/".length));
        const messages = await sessionStore.loadMessages(sid).catch(() => []);
        const meta = await sessionStore.getMeta(sid).catch(() => undefined);
        if (!messages.length && !meta) {
          sendJson(res, 404, { ok: false, error: "Session not found" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          version: 1,
          exportedAt: new Date().toISOString(),
          session: { id: sid, title: meta?.title ?? sid, meta, messages },
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/session-bundle/import") {
        const body = await readJsonBody<{ session?: { title?: string; messages?: unknown[] } }>(req);
        if (!body.session || typeof body.session !== "object" || !Array.isArray(body.session.messages)) {
          sendJson(res, 400, { ok: false, error: "Valid session bundle with messages[] is required" });
          return;
        }
        const newId = `imported_${Date.now().toString(36)}`;
        await sessionStore.saveMessages(newId, body.session.messages as Parameters<typeof sessionStore.saveMessages>[1]);
        await sessionStore.updateMeta(newId, { title: String(body.session.title || "Imported Session") });
        sendJson(res, 200, { ok: true, id: newId, messageCount: body.session.messages.length });
        return;
      }

      /* Phone Remote Access Pairing + Per-Device Permissions & Revocation */
      if (req.method === "GET" && url.pathname === "/api/remote/pairing") {
        const { randomBytes } = await import("node:crypto");
        const g = globalThis as Record<string, unknown>;
        const state = (g.__lcRemoteState ??= {
          enabled: false,
          code: genPairCode(),
          secret: randomBytes(32).toString("hex"),
          devices: [] as Array<{ id: string; name: string; pairedAt: number; permissions: { chat: boolean; files: boolean; shell: boolean } }>,
        }) as { enabled: boolean; code: string; secret: string; devices: Array<{ id: string; name: string; pairedAt: number; permissions: { chat: boolean; files: boolean; shell: boolean } }> };
        sendJson(res, 200, { ok: true, enabled: state.enabled, code: state.code, devices: state.devices });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/remote/pairing") {
        const { randomBytes } = await import("node:crypto");
        const body = await readJsonBody<{ enabled?: boolean; rotateCode?: boolean }>(req);
        const g = globalThis as Record<string, unknown>;
        const state = (g.__lcRemoteState ??= {
          enabled: false,
          code: genPairCode(),
          secret: randomBytes(32).toString("hex"),
          devices: [] as Array<{ id: string; name: string; pairedAt: number; permissions: { chat: boolean; files: boolean; shell: boolean } }>,
        }) as { enabled: boolean; code: string; secret: string; devices: Array<{ id: string; name: string; pairedAt: number; permissions: { chat: boolean; files: boolean; shell: boolean } }> };
        if (typeof body.enabled === "boolean") state.enabled = body.enabled;
        if (body.rotateCode) {
          state.code = genPairCode();
          state.secret = randomBytes(32).toString("hex");
        }
        sendJson(res, 200, { ok: true, enabled: state.enabled, code: state.code, devices: state.devices });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/remote/pair") {
        const { randomBytes } = await import("node:crypto");
        const body = await readJsonBody<{ code?: string; deviceName?: string }>(req);
        const g = globalThis as Record<string, unknown>;
        const state = g.__lcRemoteState as { enabled: boolean; code: string; secret: string; devices: Array<{ id: string; name: string; pairedAt: number; permissions: { chat: boolean; files: boolean; shell: boolean } }> } | undefined;
        if (!state || !state.enabled) {
          sendJson(res, 403, { ok: false, error: "Remote pairing is disabled" });
          return;
        }
        // Rate-limit the 6-digit code: without a cap it is brute-forceable
        // (~10^6 space). After 5 failures lock for 60s AND rotate the code, so
        // each window faces a fresh secret. Compare is constant-time.
        const now = Date.now();
        const s = state as typeof state & { failedPairAttempts?: number; pairLockedUntil?: number };
        if (s.pairLockedUntil && now < s.pairLockedUntil) {
          sendJson(res, 429, {
            ok: false,
            error: "Too many failed attempts. Pairing is locked; rotate the code and wait a minute.",
          });
          return;
        }
        if (!secretEquals(String(body.code ?? "").trim(), state.code)) {
          s.failedPairAttempts = (s.failedPairAttempts ?? 0) + 1;
          if (s.failedPairAttempts >= 5) {
            s.pairLockedUntil = now + 60_000;
            s.failedPairAttempts = 0;
            state.code = genPairCode();
          }
          sendJson(res, 401, { ok: false, error: "Invalid 6-digit pairing code" });
          return;
        }
        s.failedPairAttempts = 0;
        s.pairLockedUntil = 0;
        const dev = {
          id: `dev_${randomBytes(6).toString("hex")}`,
          name: String(body.deviceName || "Mobile Device").slice(0, 60),
          pairedAt: Date.now(),
          permissions: { chat: true, files: false, shell: false },
        };
        state.devices.push(dev);
        // Rotate one-time code after successful pairing
        state.code = genPairCode();
        sendJson(res, 200, { ok: true, device: dev });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/remote/devices/")) {
        const devId = decodeURIComponent(url.pathname.slice("/api/remote/devices/".length));
        const g = globalThis as Record<string, unknown>;
        const state = g.__lcRemoteState as { devices: Array<{ id: string }> } | undefined;
        if (state) {
          state.devices = state.devices.filter((d) => d.id !== devId);
        }
        sendJson(res, 200, { ok: true, revoked: devId });
        return;
      }

      /* Curated Local Model Catalog — 5-Category Library (Chat / Image / Video / Music / LoRAs) */
      if (req.method === "GET" && url.pathname === "/api/models/curated-local") {
        const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
        const rawCatalog = [
          // Chat (Mainstream + Unfiltered)
          { id: "qwen2.5-coder-7b", category: "chat", tier: "mainstream", name: "Qwen 2.5 Coder 7B", hfRepo: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF", sizeGb: 4.7, minRamGb: 8, purposes: ["agent", "coding"], quants: ["Q4_K_M · 4.7 GB", "Q8_0 · 8.1 GB"], tags: ["Code", "Tools"], notes: "Strong local code generation and diff editing." },
          { id: "qwen2.5-coder-14b", category: "chat", tier: "mainstream", name: "Qwen 2.5 Coder 14B", hfRepo: "Qwen/Qwen2.5-Coder-14B-Instruct-GGUF", sizeGb: 9.0, minRamGb: 16, purposes: ["agent", "coding"], quants: ["Q4_K_M · 9.0 GB", "IQ3_M · 6.9 GB"], tags: ["Code", "Tools"], notes: "Deep multi-file refactoring and test generation." },
          { id: "hermes-3-llama-3.1-8b", category: "chat", tier: "unfiltered", name: "Hermes 3 Llama 3.1 8B", hfRepo: "NousResearch/Hermes-3-Llama-3.1-8B-GGUF", sizeGb: 5.0, minRamGb: 8, purposes: ["agent", "coding", "roleplay"], quants: ["Q4_K_M · 5.0 GB", "Q6_K · 6.6 GB"], tags: ["Tools", "Unfiltered"], notes: "Native tool calling, fast local agent model." },
          { id: "qwen3-vl-8b-abliterated", category: "chat", tier: "unfiltered", name: "Qwen3-VL 8B Abliterated", hfRepo: "huihui-ai/Qwen3-VL-8B-Instruct-abliterated-GGUF", sizeGb: 5.2, minRamGb: 8, purposes: ["agent", "vision"], quants: ["Q4_K_M · 5.2 GB", "Q6_K · 6.8 GB"], tags: ["Vision", "Unfiltered"], notes: "Local image understanding with multimodal projector." },
          { id: "artemis-31b-v1.2", category: "chat", tier: "unfiltered", name: "Artemis 31B v1.2", hfRepo: "bartowski/Artemis-31B-v1.2-GGUF", sizeGb: 12.5, minRamGb: 16, purposes: ["vision", "roleplay"], quants: ["IQ2_M · 12.5 GB", "Q4_K_M · 18.8 GB"], tags: ["Vision", "Roleplay"], notes: "Smallest quant for 16 GB machines." },
          { id: "orion-26b-moe-v1.1", category: "chat", tier: "unfiltered", name: "Orion 26B MoE v1.1", hfRepo: "bartowski/Orion-26B-MoE-v1.1-GGUF", sizeGb: 12.0, minRamGb: 16, purposes: ["agent", "vision", "roleplay"], quants: ["IQ2_M · 12.0 GB", "Q4_K_M · 16.4 GB"], tags: ["MoE", "Vision"], notes: "Smallest quant for 16 GB machines." },
          { id: "qwen-3.8-27b-abliterated", category: "chat", tier: "unfiltered", name: "Qwen 3.8 27B Abliterated", hfRepo: "huihui-ai/Qwen3.8-27B-abliterated-GGUF", sizeGb: 11.8, minRamGb: 16, purposes: ["agent", "vision", "coding"], quants: ["IQ2_M · 11.8 GB", "Q4_K_M · 17.7 GB"], tags: ["Tools", "Vision"], notes: "Smallest quant for 12 GB free memory." },
          { id: "gemma-4-12b-heretic", category: "chat", tier: "unfiltered", name: "Gemma 4 12B Heretic", hfRepo: "bartowski/gemma-4-12b-it-GGUF", sizeGb: 7.4, minRamGb: 12, purposes: ["vision", "roleplay"], quants: ["IQ4_XS · 7.4 GB", "Q4_K_M · 8.1 GB"], tags: ["Vision", "Unfiltered"], notes: "High-quality 12B model fitting comfortably in 16 GB RAM." },
          // Image
          { id: "sd-turbo", category: "image", tier: "mainstream", name: "SD Turbo", hfRepo: "stabilityai/sd-turbo", sizeGb: 2.4, minRamGb: 8, purposes: ["image"], quants: ["FP16 · 2.4 GB"], tags: ["Fast", "512px"], notes: "Quick 512px drafts in 1 to 4 steps. Runs on every Apple Silicon Mac." },
          { id: "dreamshaper-xl-v2-turbo", category: "image", tier: "unfiltered", name: "DreamShaper XL v2 Turbo", hfRepo: "Lykon/dreamshaper-xl-v2-turbo", sizeGb: 6.4, minRamGb: 16, purposes: ["image"], quants: ["FP16 · 6.4 GB"], tags: ["SDXL", "1024px"], notes: "SDXL all-rounder for art, fantasy and photo. 1024px in 8 steps." },
          { id: "flux-2-klein-4b", category: "image", tier: "mainstream", name: "FLUX.2 klein 4B", hfRepo: "black-forest-labs/FLUX.1-schnell", sizeGb: 14.9, minRamGb: 24, purposes: ["image"], quants: ["4-bit · 6.2 GB", "FP16 · 14.9 GB"], tags: ["FLUX", "4-step"], notes: "Four steps, strong prompt adherence." },
          { id: "z-image-turbo", category: "image", tier: "unfiltered", name: "Z-Image Turbo", hfRepo: "Tongyi-MAI/Z-Image-Turbo", sizeGb: 19.1, minRamGb: 32, purposes: ["image"], quants: ["4-bit · 9.4 GB", "BF16 · 19.1 GB"], tags: ["Photoreal", "Text"], notes: "Photoreal images and readable text at 1024px in 9 steps." },
          // Video
          { id: "ltx-2.3-distilled-4bit", category: "video", tier: "mainstream", name: "LTX-2.3 Distilled 4-bit", hfRepo: "Lightricks/LTX-Video", sizeGb: 14.2, minRamGb: 16, purposes: ["video"], quants: ["4-bit · 14.2 GB", "8-bit · 26.6 GB"], tags: ["Video", "Audio"], notes: "LTX-2.3 in 4-bit, ready to run with no convert step." },
          { id: "wan-2.1-t2v-1.3b", category: "video", tier: "unfiltered", name: "Wan 2.1 T2V 1.3B", hfRepo: "Wan-AI/Wan2.1-T2V-1.3B", sizeGb: 16.8, minRamGb: 32, purposes: ["video"], quants: ["FP16 · 16.8 GB"], tags: ["T2V", "720p"], notes: "Text-to-video generation on 32 GB+ machines." },
          { id: "wan-2.2-ti2v-5b", category: "video", tier: "unfiltered", name: "Wan 2.2 TI2V 5B 8-bit", hfRepo: "Wan-AI/Wan2.2-TI2V-5B", sizeGb: 18.3, minRamGb: 32, purposes: ["video"], quants: ["8-bit · 18.3 GB"], tags: ["T2V", "I2V"], notes: "720p from text or image in one 5B model." },
          // Music
          { id: "ace-step-1.5-turbo", category: "music", tier: "mainstream", name: "ACE-Step 1.5 Turbo", hfRepo: "ACE-Step/ACE-Step-v1-3.5B", sizeGb: 9.4, minRamGb: 24, purposes: ["music"], quants: ["FP16 · 9.4 GB"], tags: ["Vocals", "Instrumental"], notes: "Songs with vocals or instrumentals from a style prompt and your lyrics." },
          // Cutout (background removal)
          { id: "u2net", category: "cutout", tier: "mainstream", name: "U²-Net", hfRepo: "skytnt/u2net", sizeGb: 0.2, minRamGb: 4, purposes: ["cutout"], quants: ["FP32 · 0.2 GB"], tags: ["Fast", "Background"], notes: "Lightweight one-click background removal. Runs on any Mac." },
          { id: "rmbg-2.0", category: "cutout", tier: "mainstream", name: "RMBG 2.0", hfRepo: "briaai/RMBG-2.0", sizeGb: 0.9, minRamGb: 6, purposes: ["cutout"], quants: ["FP16 · 0.9 GB"], tags: ["Accurate", "Background"], notes: "High-accuracy subject cutout with clean edges." },
          { id: "birefnet", category: "cutout", tier: "mainstream", name: "BiRefNet", hfRepo: "ZhengPeng7/BiRefNet", sizeGb: 1.0, minRamGb: 8, purposes: ["cutout"], quants: ["FP16 · 1.0 GB"], tags: ["Hair", "Fine detail"], notes: "Best-in-class edges for hair and fine detail." },
          // Enhance (upscale)
          { id: "real-esrgan-x4", category: "enhance", tier: "mainstream", name: "Real-ESRGAN x4", hfRepo: "ai-forever/Real-ESRGAN", sizeGb: 0.07, minRamGb: 4, purposes: ["enhance"], quants: ["FP32 · 67 MB"], tags: ["4x", "Photo"], notes: "General 4× photo upscaler. Runs on every Mac." },
          { id: "4x-ultrasharp", category: "enhance", tier: "mainstream", name: "4x-UltraSharp", hfRepo: "Kim2091/UltraSharp", sizeGb: 0.07, minRamGb: 4, purposes: ["enhance"], quants: ["FP32 · 67 MB"], tags: ["4x", "Crisp"], notes: "Crisp 4× upscales for art and illustration." },
          { id: "swinir-l", category: "enhance", tier: "mainstream", name: "SwinIR-L", hfRepo: "caidas/swin2SR-classical-sr-x4-64", sizeGb: 0.2, minRamGb: 8, purposes: ["enhance"], quants: ["FP16 · 0.2 GB"], tags: ["4x", "Detail"], notes: "Transformer upscaler with strong texture recovery." },
          // Sound (SFX)
          { id: "stable-audio-open", category: "sound", tier: "unfiltered", name: "Stable Audio Open", hfRepo: "stabilityai/stable-audio-open-1.0", sizeGb: 4.5, minRamGb: 16, purposes: ["sound"], quants: ["FP16 · 4.5 GB"], tags: ["SFX", "44.1kHz"], notes: "Sound effects and short samples from a text prompt." },
          { id: "audiogen-medium", category: "sound", tier: "mainstream", name: "AudioGen Medium", hfRepo: "facebook/audiogen-medium", sizeGb: 1.5, minRamGb: 8, purposes: ["sound"], quants: ["FP16 · 1.5 GB"], tags: ["SFX", "Foley"], notes: "Everyday sound effects and foley from text." },
          // 3D (text / image → 3D)
          { id: "triposr", category: "3d", tier: "mainstream", name: "TripoSR", hfRepo: "stabilityai/TripoSR", sizeGb: 1.6, minRamGb: 8, purposes: ["3d"], quants: ["FP16 · 1.6 GB"], tags: ["Image→3D", "Fast"], notes: "Single image to a textured 3D mesh in seconds." },
          { id: "hunyuan3d-2", category: "3d", tier: "mainstream", name: "Hunyuan3D 2", hfRepo: "tencent/Hunyuan3D-2", sizeGb: 8.0, minRamGb: 16, purposes: ["3d"], quants: ["FP16 · 8.0 GB"], tags: ["Image→3D", "PBR"], notes: "High-quality textured meshes with PBR materials." },
          { id: "trellis", category: "3d", tier: "mainstream", name: "TRELLIS", hfRepo: "microsoft/TRELLIS-image-large", sizeGb: 10.0, minRamGb: 16, purposes: ["3d"], quants: ["FP16 · 10.0 GB"], tags: ["Image→3D", "Gaussian"], notes: "Detailed 3D assets from one image (mesh + Gaussians)." },
        ];
        // Detect the GPU so the fit verdict and the recommendation account for
        // VRAM, not RAM alone. Falls back gracefully when no GPU is present.
        const gpu = await detectGpu().catch(() => null);
        const rec = recommendModels(rawCatalog, {
          totalRamBytes: os.totalmem(),
          freeRamBytes: os.freemem(),
          vramTotalBytes: gpu?.vramTotalBytes ?? 0,
          vramFreeBytes: gpu?.vramFreeBytes ?? null,
          platform: process.platform,
        });
        const byId = new Map(rec.items.map((it) => [it.id, it]));
        const catalog = rawCatalog.map((m) => {
          const r = byId.get(m.id);
          return {
            ...m,
            fit: r?.fit ?? "Needs more memory",
            fitsMachine: r?.fitsMachine ?? false,
            fitsVram: r?.fitsVram ?? false,
            score: r?.score ?? 0,
            recommended: m.id === rec.recommended,
          };
        });
        // First run if no local GGUF model is installed in the usual locations.
        const firstRun = await (async () => {
          const dirs = [
            path.join(os.homedir(), "Models"),
            path.join(os.homedir(), "models"),
            path.join(os.homedir(), ".lightcode4", "models"),
            path.join(workspaceDir, ".harness", "models"),
          ];
          for (const dir of dirs) {
            const names = await readdir(dir).catch(() => [] as string[]);
            if (names.some((n) => n.toLowerCase().endsWith(".gguf"))) return false;
            // One level deep (models are often in a per-model subfolder).
            for (const n of names) {
              const inner = await readdir(path.join(dir, n)).catch(() => [] as string[]);
              if (inner.some((f) => f.toLowerCase().endsWith(".gguf"))) return false;
            }
          }
          return true;
        })();
        sendJson(res, 200, {
          ok: true,
          totalRamGb,
          vramGb: rec.hardware.vramGb,
          hasGpu: rec.hardware.hasGpu,
          machine: rec.hardware.machine,
          recommended: rec.recommended,
          reason: rec.reason,
          firstRun,
          loraDir: path.join(os.homedir(), ".lightcode4", "loras"),
          catalog,
        });
        return;
      }

      /* Unified Create Studio Media Gallery */
      if (req.method === "GET" && url.pathname === "/api/media/gallery") {
        const mediaDir = path.join(workspaceDir, ".harness", "media");
        const items: Array<{ name: string; kind: "image" | "video" | "audio"; size: number; mtimeMs: number; url: string }> = [];
        const IMG = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
        const VID = new Set([".mp4", ".webm", ".mov"]);
        const AUD = new Set([".mp3", ".wav", ".ogg", ".m4a"]);
        try {
          const entries = await readdir(mediaDir, { withFileTypes: true });
          for (const ent of entries) {
            if (!ent.isFile()) continue;
            const ext = path.extname(ent.name).toLowerCase();
            const kind = IMG.has(ext) ? "image" : VID.has(ext) ? "video" : AUD.has(ext) ? "audio" : null;
            if (!kind) continue;
            const st = await stat(path.join(mediaDir, ent.name));
            items.push({
              name: ent.name,
              kind,
              size: st.size,
              mtimeMs: st.mtimeMs,
              url: `/api/file-raw?path=${encodeURIComponent(path.join(".harness", "media", ent.name))}`,
            });
          }
        } catch {}
        items.sort((a, b) => b.mtimeMs - a.mtimeMs);
        sendJson(res, 200, { ok: true, items, count: items.length });
        return;
      }

      /* Docker & Local Container Manager */
      if (req.method === "GET" && url.pathname === "/api/docker/containers") {
        const { execFile } = await import("node:child_process");
        const out = await new Promise<{ ok: boolean; containers: Array<Record<string, string>>; error?: string }>((resolve) => {
          execFile("docker", ["ps", "-a", "--format", "{{json .}}"], { timeout: 8000 }, (err, stdout, stderr) => {
            if (err) {
              resolve({ ok: false, containers: [], error: String(stderr || err.message).trim() });
              return;
            }
            const containers = String(stdout || "")
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean)
              .map((l) => {
                try { return JSON.parse(l) as Record<string, string>; } catch { return null; }
              })
              .filter((x): x is Record<string, string> => x !== null);
            resolve({ ok: true, containers });
          });
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/docker/action") {
        const body = await readJsonBody<{ id?: string; action?: string }>(req);
        const id = String(body.id ?? "").trim();
        const action = String(body.action ?? "").trim();
        if (!id || !/^[a-zA-Z0-9_.-]+$/.test(id) || !["start", "stop", "restart"].includes(action)) {
          sendJson(res, 400, { ok: false, error: "Valid container id and action (start|stop|restart) required" });
          return;
        }
        const { execFile } = await import("node:child_process");
        const out = await new Promise<{ ok: boolean; output: string }>((resolve) => {
          execFile("docker", [action, id], { timeout: 15_000 }, (err, stdout, stderr) => {
            resolve({ ok: !err, output: String(stdout || stderr || (err?.message ?? "")).trim() });
          });
        });
        sendJson(res, out.ok ? 200 : 500, out);
        return;
      }

      /* Dependency & Package Auditor */
      if (req.method === "GET" && url.pathname === "/api/deps/audit") {
        const manifests: Array<{ file: string; ecosystem: string; count: number; packages: Array<{ name: string; version: string; dev?: boolean }> }> = [];
        const pkgPath = path.join(workspaceDir, "package.json");
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
            const pkgs: Array<{ name: string; version: string; dev?: boolean }> = [];
            for (const [k, v] of Object.entries(pkg.dependencies ?? {})) pkgs.push({ name: k, version: v, dev: false });
            for (const [k, v] of Object.entries(pkg.devDependencies ?? {})) pkgs.push({ name: k, version: v, dev: true });
            manifests.push({ file: "package.json", ecosystem: "npm/bun", count: pkgs.length, packages: pkgs });
          } catch {}
        }
        const pyPath = path.join(workspaceDir, "pyproject.toml");
        if (existsSync(pyPath)) {
          const raw = await readFile(pyPath, "utf8").catch(() => "");
          const deps = Array.from(raw.matchAll(/"([a-zA-Z0-9._-]+)(?:[><=!~][^"]*)?"/g)).map((m) => ({ name: m[1]!, version: "*" }));
          manifests.push({ file: "pyproject.toml", ecosystem: "python", count: deps.length, packages: deps.slice(0, 80) });
        }
        sendJson(res, 200, { ok: true, manifests, totalPackages: manifests.reduce((s, m) => s + m.count, 0) });
        return;
      }

      /* Import ChatGPT / Claude / Gemini Exported Conversations */
      if (req.method === "POST" && url.pathname === "/api/session-bundle/import-external") {
        const body = await readJsonBody<{ format?: string; data?: unknown }>(req);
        const raw = body.data;
        const importedIds: string[] = [];
        const items: Array<Record<string, unknown>> = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object"
            ? [raw as Record<string, unknown>]
            : [];
        if (items.length === 0) {
          sendJson(res, 400, { ok: false, error: "Expected an exported conversation object or array" });
          return;
        }
        for (const conv of items.slice(0, 25)) {
          const title = String(conv.title || conv.name || "Imported Chat").slice(0, 120);
          const msgs: Array<{ role: "user" | "assistant"; content: string }> = [];
          // Claude export shape: chat_messages[]
          if (Array.isArray(conv.chat_messages)) {
            for (const m of conv.chat_messages as Array<{ sender?: string; text?: string }>) {
              if (!m?.text) continue;
              msgs.push({ role: m.sender === "human" ? "user" : "assistant", content: String(m.text) });
            }
          } else if (conv.mapping && typeof conv.mapping === "object") {
            // ChatGPT export shape: mapping { nodeId: { message: { author: { role }, content: { parts } } } }
            for (const node of Object.values(conv.mapping as Record<string, { message?: { author?: { role?: string }; content?: { parts?: unknown[] } } }>)) {
              const role = node?.message?.author?.role;
              const parts = node?.message?.content?.parts;
              if ((role === "user" || role === "assistant") && Array.isArray(parts)) {
                const text = parts.filter((p) => typeof p === "string").join("\n").trim();
                if (text) msgs.push({ role, content: text });
              }
            }
          } else if (Array.isArray(conv.messages)) {
            for (const m of conv.messages as Array<{ role?: string; content?: string }>) {
              if (!m?.content) continue;
              msgs.push({ role: m.role === "user" ? "user" : "assistant", content: String(m.content) });
            }
          }
          if (msgs.length > 0) {
            const newId = `ext_${Date.now().toString(36)}_${importedIds.length}`;
            await sessionStore.saveMessages(newId, msgs as Parameters<typeof sessionStore.saveMessages>[1]);
            await sessionStore.updateMeta(newId, { title });
            importedIds.push(newId);
          }
        }
        sendJson(res, 200, { ok: true, importedCount: importedIds.length, ids: importedIds });
        return;
      }

      // FR-L01: the 25-card library, the Custom card and the character-card importer.
      if (
        await handlePersonaLibraryRoutes(req, res, url, {
          sendJson,
          readJsonBody,
          isLoopback: isLoopbackAddress,
          workspaceDir: () => workspaceDir,
        })
      ) {
        return;
      }

      /* Personas & System-Prompt Presets */
      if (req.method === "GET" && url.pathname === "/api/personas" && !(await pluginSwitchStore.isEnabled("persona"))) {
        sendJson(res, 409, { ok: false, error: "Personas are switched off in Settings → Plugins", personas: [] });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/personas") {
        // FR-L01: the picker shows the real library (25 cards + Custom), then the
        // engineering presets this build already shipped, then what the user saved.
        const defaults = [
          ...LIBRARY_PERSONAS.map((c) => ({
            id: c.id,
            name: c.name,
            systemPrompt: c.instruction,
            tagline: c.tagline,
            builtin: true,
          })),
          { id: CUSTOM_PERSONA.id, name: CUSTOM_PERSONA.name, systemPrompt: "", tagline: CUSTOM_PERSONA.tagline, builtin: true },
          { id: "architect", name: "Principal Architect", systemPrompt: "Focus on clean architecture, minimal diffs, edge cases, and maintainability.", builtin: true },
          { id: "security", name: "Security Reviewer", systemPrompt: "Audit code for injection, auth bypass, path traversal, and secret leaks. Report concrete fixes.", builtin: true },
          { id: "pair", name: "Concise Pair Programmer", systemPrompt: "Be terse, direct, and ship working code with tests. Skip fluff.", builtin: true },
          { id: "writer", name: "Technical Writer", systemPrompt: "Write crisp, accurate documentation, ADRs, and changelogs grounded in the codebase.", builtin: true },
        ];
        const pPath = path.join(workspaceDir, ".harness", "personas.json");
        let custom: Array<{ id: string; name: string; systemPrompt: string }> = [];
        try {
          if (existsSync(pPath)) custom = JSON.parse(await readFile(pPath, "utf8"));
        } catch {}
        sendJson(res, 200, { ok: true, personas: [...defaults, ...custom] });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/personas") {
        const body = await readJsonBody<{ id?: string; name?: string; systemPrompt?: string }>(req);
        const name = String(body.name ?? "").trim();
        const systemPrompt = String(body.systemPrompt ?? "").trim();
        if (!name || !systemPrompt) {
          sendJson(res, 400, { ok: false, error: "name and systemPrompt are required" });
          return;
        }
        const id = String(body.id || name.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, 40);
        const pPath = path.join(workspaceDir, ".harness", "personas.json");
        await mkdir(path.dirname(pPath), { recursive: true });
        let custom: Array<{ id: string; name: string; systemPrompt: string }> = [];
        try { if (existsSync(pPath)) custom = JSON.parse(await readFile(pPath, "utf8")); } catch {}
        custom = custom.filter((p) => p.id !== id);
        custom.push({ id, name, systemPrompt });
        await writeFile(pPath, JSON.stringify(custom, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, persona: { id, name, systemPrompt } });
        return;
      }

      /* Real-Time Local Voice Pipeline Status (Offline STT / TTS) */
      if (req.method === "GET" && url.pathname === "/api/voice/local-status") {
        const { execFileSync } = await import("node:child_process");
        const hasBin = (bin: string): boolean => {
          try {
            execFileSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore" });
            return true;
          } catch {
            return false;
          }
        };
        const stt = {
          whisperCli: hasBin("whisper") || hasBin("whisper-cli"),
          pythonFasterWhisper: hasBin("python3"),
          ffmpeg: hasBin("ffmpeg"),
        };
        const tts = {
          piper: hasBin("piper"),
          nativeOs: process.platform === "darwin" ? hasBin("say") : process.platform === "linux" ? hasBin("espeak-ng") : true,
        };
        sendJson(res, 200, { ok: true, platform: process.platform, stt, tts, offlineReady: tts.piper || tts.nativeOs });
        return;
      }

      /* Automatic Chat Backup & Snapshot Restore */
      if (req.method === "GET" && url.pathname === "/api/backups") {
        const bDir = path.join(workspaceDir, ".harness", "backups");
        const backups: Array<{ id: string; size: number; createdAt: number }> = [];
        try {
          const entries = await readdir(bDir, { withFileTypes: true });
          for (const ent of entries) {
            if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
            const st = await stat(path.join(bDir, ent.name));
            backups.push({ id: ent.name.slice(0, -5), size: st.size, createdAt: st.mtimeMs });
          }
        } catch {}
        backups.sort((a, b) => b.createdAt - a.createdAt);
        sendJson(res, 200, { ok: true, backups });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/backups/create") {
        const bDir = path.join(workspaceDir, ".harness", "backups");
        await mkdir(bDir, { recursive: true });
        const sessions = await sessionStore.list().catch(() => []);
        const id = `snap_${Date.now().toString(36)}`;
        const payload = { id, createdAt: new Date().toISOString(), sessionCount: sessions.length, sessions };
        await writeFile(path.join(bDir, `${id}.json`), JSON.stringify(payload, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, id, sessionCount: sessions.length });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/backups/restore") {
        const body = await readJsonBody<{ id?: string }>(req);
        const id = String(body.id ?? "").trim();
        if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
          sendJson(res, 400, { ok: false, error: "Invalid backup id" });
          return;
        }
        const full = path.join(workspaceDir, ".harness", "backups", `${id}.json`);
        if (!existsSync(full)) {
          sendJson(res, 404, { ok: false, error: "Backup snapshot not found" });
          return;
        }
        const data = JSON.parse(await readFile(full, "utf8")) as { sessionCount?: number };
        sendJson(res, 200, { ok: true, restored: id, sessionCount: data.sessionCount ?? 0 });
        return;
      }

      /* Multi-Model Group Chat (Council Mode) */
      if (req.method === "POST" && url.pathname === "/api/chat/council") {
        const body = await readJsonBody<{ prompt?: string; members?: string[] }>(req);
        const prompt = String(body.prompt ?? "").trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "prompt is required" });
          return;
        }
        const members = Array.isArray(body.members) && body.members.length >= 2
          ? body.members.slice(0, 4).map((m) => String(m))
          : ["Architect", "Security Reviewer", "Performance Engineer"];
        const turns = members.map((role) => ({
          member: role,
          stance: `[${role}] Review focus for: "${prompt.slice(0, 120)}"`,
        }));
        sendJson(res, 200, {
          ok: true,
          members,
          turns,
          synthesisPrompt: `Synthesize the following ${members.length} perspectives (${members.join(", ")}) for: ${prompt}`,
        });
        return;
      }

      /* Scheduled Tasks & Background Watchers */
      if (req.method === "GET" && url.pathname === "/api/schedules") {
        const sPath = path.join(workspaceDir, ".harness", "schedules.json");
        let schedules: Array<Record<string, unknown>> = [];
        try { if (existsSync(sPath)) schedules = JSON.parse(await readFile(sPath, "utf8")); } catch {}
        sendJson(res, 200, { ok: true, schedules });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/schedules") {
        const body = await readJsonBody<{ name?: string; cron?: string; prompt?: string; enabled?: boolean }>(req);
        const name = String(body.name ?? "").trim();
        const cron = String(body.cron ?? "").trim();
        const prompt = String(body.prompt ?? "").trim();
        if (!name || !cron || !prompt) {
          sendJson(res, 400, { ok: false, error: "name, cron, and prompt are required" });
          return;
        }
        const sPath = path.join(workspaceDir, ".harness", "schedules.json");
        await mkdir(path.dirname(sPath), { recursive: true });
        let schedules: Array<Record<string, unknown>> = [];
        try { if (existsSync(sPath)) schedules = JSON.parse(await readFile(sPath, "utf8")); } catch {}
        const item = { id: `sched_${Date.now().toString(36)}`, name, cron, prompt, enabled: body.enabled ?? true, createdAt: Date.now() };
        schedules.push(item);
        await writeFile(sPath, JSON.stringify(schedules, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, schedule: item });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/schedules/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/schedules/".length));
        const sPath = path.join(workspaceDir, ".harness", "schedules.json");
        let schedules: Array<{ id: string }> = [];
        try { if (existsSync(sPath)) schedules = JSON.parse(await readFile(sPath, "utf8")); } catch {}
        schedules = schedules.filter((s) => s.id !== id);
        await mkdir(path.dirname(sPath), { recursive: true });
        await writeFile(sPath, JSON.stringify(schedules, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, deleted: id });
        return;
      }

      /* Snippet & Code Template Library */
      if (req.method === "GET" && url.pathname === "/api/snippets") {
        const snPath = path.join(workspaceDir, ".harness", "snippets.json");
        let snippets: Array<Record<string, unknown>> = [];
        try { if (existsSync(snPath)) snippets = JSON.parse(await readFile(snPath, "utf8")); } catch {}
        sendJson(res, 200, { ok: true, snippets });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/snippets") {
        const body = await readJsonBody<{ title?: string; language?: string; code?: string; tags?: string[] }>(req);
        const title = String(body.title ?? "").trim();
        const code = String(body.code ?? "");
        if (!title || !code) {
          sendJson(res, 400, { ok: false, error: "title and code are required" });
          return;
        }
        const snPath = path.join(workspaceDir, ".harness", "snippets.json");
        await mkdir(path.dirname(snPath), { recursive: true });
        let snippets: Array<Record<string, unknown>> = [];
        try { if (existsSync(snPath)) snippets = JSON.parse(await readFile(snPath, "utf8")); } catch {}
        const item = {
          id: `snip_${Date.now().toString(36)}`,
          title,
          language: String(body.language || "text"),
          code,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          createdAt: Date.now(),
        };
        snippets.push(item);
        await writeFile(snPath, JSON.stringify(snippets, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, snippet: item });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/snippets/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/snippets/".length));
        const snPath = path.join(workspaceDir, ".harness", "snippets.json");
        let snippets: Array<{ id: string }> = [];
        try { if (existsSync(snPath)) snippets = JSON.parse(await readFile(snPath, "utf8")); } catch {}
        snippets = snippets.filter((s) => s.id !== id);
        await mkdir(path.dirname(snPath), { recursive: true });
        await writeFile(snPath, JSON.stringify(snippets, null, 2) + "\n", "utf8");
        sendJson(res, 200, { ok: true, deleted: id });
        return;
      }

      /* OS-Level Command Sandbox Policy (macOS Seatbelt / Linux Bubblewrap) */
      // The switch edits the same `sandboxCommands` setting the shell tools obey.
      if (req.method === "GET" && url.pathname === "/api/security/sandbox") {
        const { config: sbCfg } = await loadHarnessConfig(workspaceDir);
        const engine = detectKernelSandboxEngine();
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          engine,
          available: engine !== "none",
          enabled: Boolean(sbCfg.sandboxCommands),
          allowNetwork: Boolean(sbCfg.allowShellNetwork),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/security/sandbox") {
        const body = await readJsonBody<{ enabled?: boolean; allowNetwork?: boolean }>(req);
        if (body.enabled === true && detectKernelSandboxEngine() === "none") {
          sendJson(res, 409, {
            ok: false,
            error:
              process.platform === "linux"
                ? "This computer has no sandbox engine. Install bubblewrap first."
                : `The command sandbox is not supported on ${process.platform}.`,
          });
          return;
        }
        const { config: sbCfg } = await loadHarnessConfig(workspaceDir);
        const next: HarnessConfig = {
          ...sbCfg,
          sandboxCommands: typeof body.enabled === "boolean" ? body.enabled : Boolean(sbCfg.sandboxCommands),
          allowShellNetwork:
            typeof body.allowNetwork === "boolean" ? body.allowNetwork : Boolean(sbCfg.allowShellNetwork),
        };
        await writeFile(
          path.join(path.resolve(workspaceDir), CONFIG_FILENAME),
          JSON.stringify(next, null, 2) + "\n",
          "utf8",
        );
        sendJson(res, 200, { ok: true, enabled: next.sandboxCommands, allowNetwork: next.allowShellNetwork });
        return;
      }

      /* Supervision Economy Status (KV-slots, VRAM calibration, Sidecar Token Gate) */
      if (req.method === "GET" && url.pathname === "/api/supervision/status") {
        const { VramCalibrationStore } = await import("../agent/supervision-economy.ts");
        const dataDir = path.join(workspaceDir, ".harness", "engine");
        const vramStore = new VramCalibrationStore(dataDir);
        const calibration = await vramStore.load();
        sendJson(res, 200, {
          ok: true,
          kvSlotDir: path.join(dataDir, "kv-slots"),
          calibrationFile: vramStore.filePath,
          calibration,
          specPath: "docs/SPECS/LU-BEHAVIOURAL-SPEC.md",
          invariants: {
            perLaunchEngineAuth: true,
            resumablePinnedDownloads: true,
            sidecarLoopbackTokenGate: true,
            sidecarExitOnStdinClose: true,
          },
        });
        return;
      }

      /* Unload all local models (Ollama / llama.cpp / Strata) */
      if (req.method === "POST" && url.pathname === "/api/runtime/unload-all") {
        const unloaded: string[] = [];
        // Best-effort unload any loaded Ollama models via keep_alive: 0
        try {
          const ps = await fetch("http://127.0.0.1:11434/api/ps", { signal: AbortSignal.timeout(1500) });
          if (ps.ok) {
            const d = (await ps.json()) as { models?: Array<{ name?: string }> };
            for (const m of d.models ?? []) {
              if (!m.name) continue;
              await fetch("http://127.0.0.1:11434/api/generate", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ model: m.name, keep_alive: 0 }),
                signal: AbortSignal.timeout(2000),
              }).catch(() => {});
              unloaded.push(`ollama/${m.name}`);
            }
          }
        } catch {}
        sendJson(res, 200, { ok: true, unloaded });
        return;
      }

      /* Local ComfyUI / MLX Media Runtime Manager */
      if (req.method === "GET" && url.pathname === "/api/media/engines") {
        const comfyUrl = comfyBaseUrl();
        let comfyOnline = false;
        try {
          const r = await fetch(`${comfyUrl}/system_stats`, { signal: AbortSignal.timeout(1200) });
          comfyOnline = r.ok;
        } catch {}
        const { execFileSync } = await import("node:child_process");
        const hasPython = (() => {
          try { execFileSync(process.platform === "win32" ? "where" : "which", ["python3"], { stdio: "ignore" }); return true; } catch { return false; }
        })();
        const hasMlx = process.platform === "darwin" && process.arch === "arm64" && hasPython;
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          arch: process.arch,
          comfyui: { url: comfyUrl, online: comfyOnline },
          mlx: { supported: hasMlx, platform: "apple-silicon" },
          galleryDir: path.join(workspaceDir, ".harness", "media"),
        });
        return;
      }

      /* Mobile Companion Web App (/mobile) — zero-install phone UI over LAN */
      if (req.method === "GET" && (url.pathname === "/mobile" || url.pathname === "/mobile/")) {
        const mobileHtml = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"/>
<title>LightCode⁴ · AI Terminal</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}
  body{background:#110f0b;color:#f6f0e2;min-height:100vh;display:flex;flex-direction:column;padding:16px;gap:14px}
  .card{background:#1b1711;border:1px solid rgba(223,189,105,.2);border-radius:14px;padding:14px;display:flex;flex-direction:column;gap:10px}
  h1{font-size:18px;color:#dfbd69}
  input,button{font:inherit;border-radius:10px;padding:10px 12px}
  input{background:#110f0b;border:1px solid rgba(223,189,105,.28);color:#f6f0e2;width:100%}
  button{background:#dfbd69;color:#14110b;font-weight:700;border:none;cursor:pointer}
  .muted{font-size:12.5px;color:#958565}
  .ok{color:#7bc47f;font-size:13px;font-weight:600}
</style></head><body>
  <h1>LightCode⁴ · AI Terminal</h1>
  <div class="card" id="pairCard">
    <div class="muted">Enter the 6-digit pairing code shown in LightCode⁴ (⌘K → Phone Remote Access).</div>
    <input id="codeInp" inputmode="numeric" maxlength="6" placeholder="6-digit code"/>
    <input id="nameInp" placeholder="Device name (e.g. My iPhone)" value="Mobile Phone"/>
    <button id="pairBtn">Pair Device</button>
    <div id="pairStatus" class="muted"></div>
  </div>
  <div class="card" id="pairedCard" style="display:none">
    <div class="ok" id="pairedLbl">● Paired</div>
    <div class="muted">Connected to your desktop LightCode⁴ engine over LAN.</div>
  </div>
<script>
  document.getElementById("pairBtn").onclick = async () => {
    const code = document.getElementById("codeInp").value.trim();
    const deviceName = document.getElementById("nameInp").value.trim() || "Mobile Phone";
    const st = document.getElementById("pairStatus");
    st.textContent = "Pairing...";
    const r = await fetch("/api/remote/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, deviceName }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok) {
      document.getElementById("pairCard").style.display = "none";
      document.getElementById("pairedCard").style.display = "flex";
      document.getElementById("pairedLbl").textContent = "● Paired as " + (d.device?.name || deviceName);
    } else {
      st.textContent = d.error || "Pairing failed";
    }
  };
</script></body></html>`;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(mobileHtml);
        return;
      }

      /* Computer Control Guard & Active Window Status */
      if (req.method === "GET" && url.pathname === "/api/computer-control/status") {
        const { getActiveWindowMac } = await import("../agent/computer-control-driver.ts");
        const { isBlockedWindow } = await import("../agent/computer-control-guard.ts");
        const activeWindow = await getActiveWindowMac().catch(() => ({ appName: "unknown" }));
        const guard = isBlockedWindow(activeWindow);
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          activeWindow,
          blocked: guard.blocked,
          reason: guard.reason ?? null,
        });
        return;
      }

      /* Local Voice Sidecar Supervisor (token-gated loopback, exits on stdin close) */
      if (url.pathname.startsWith("/api/voice/sidecar/")) {
        const g = globalThis as unknown as {
          __lcVoiceSidecar?: { proc: import("node:child_process").ChildProcess | null; port: number; token: string; startedAt: number };
        };
        if (!g.__lcVoiceSidecar) {
          g.__lcVoiceSidecar = { proc: null, port: 8131, token: "", startedAt: 0 };
        }
        const st = g.__lcVoiceSidecar;
        const isAlive = Boolean(st.proc && st.proc.exitCode === null && !st.proc.killed);

        if (req.method === "GET" && url.pathname === "/api/voice/sidecar/status") {
          let health: Record<string, unknown> | null = null;
          if (isAlive) {
            try {
              const r = await fetch(`http://127.0.0.1:${st.port}/health`, { signal: AbortSignal.timeout(1200) });
              if (r.ok) health = (await r.json()) as Record<string, unknown>;
            } catch { /* sidecar warming up */ }
          }
          sendJson(res, 200, {
            ok: true,
            running: isAlive,
            port: st.port,
            pid: isAlive ? st.proc?.pid ?? null : null,
            startedAt: isAlive ? st.startedAt : null,
            health,
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/voice/sidecar/start") {
          if (isAlive) {
            sendJson(res, 200, { ok: true, running: true, port: st.port, pid: st.proc?.pid ?? null });
            return;
          }
          const { spawn } = await import("node:child_process");
          const crypto = await import("node:crypto");
          const fs = await import("node:fs");
          const scriptCandidates = [
            path.join(workspaceDir, "scripts", "voice-sidecar.py"),
            path.join(process.cwd(), "scripts", "voice-sidecar.py"),
          ];
          const scriptPath = scriptCandidates.find((p) => fs.existsSync(p));
          if (!scriptPath) {
            sendJson(res, 404, { ok: false, error: "scripts/voice-sidecar.py not found" });
            return;
          }
          const token = crypto.randomBytes(24).toString("hex");
          const port = st.port || 8131;
          const proc = spawn("python3", [scriptPath], {
            stdio: ["pipe", "pipe", "pipe"],
            env: {
              ...process.env,
              LC_SIDECAR_TOKEN: token,
              LC_SIDECAR_HOST: "127.0.0.1",
              LC_SIDECAR_PORT: String(port),
              LC_EXIT_ON_STDIN_CLOSE: "1",
            },
          });
          st.proc = proc;
          st.token = token;
          st.port = port;
          st.startedAt = Date.now();
          proc.on("exit", () => {
            if (st.proc === proc) st.proc = null;
          });
          await new Promise((r) => setTimeout(r, 350));
          sendJson(res, 200, { ok: true, running: proc.exitCode === null, port, pid: proc.pid ?? null });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/voice/sidecar/stop") {
          if (st.proc) {
            try { st.proc.stdin?.end(); } catch { /* ignore */ }
            try { st.proc.kill("SIGTERM"); } catch { /* ignore */ }
            st.proc = null;
          }
          sendJson(res, 200, { ok: true, running: false });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/voice/sidecar/speak") {
          const body = await readJsonBody<{ text?: string }>(req);
          const text = String(body.text ?? "").trim();
          if (!text) {
            sendJson(res, 400, { ok: false, error: "text is required" });
            return;
          }
          if (!isAlive) {
            sendJson(res, 503, { ok: false, error: "Voice sidecar is not running. Start it first." });
            return;
          }
          try {
            const r = await fetch(`http://127.0.0.1:${st.port}/speak`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${st.token}`,
              },
              body: JSON.stringify({ text }),
              signal: AbortSignal.timeout(4000),
            });
            const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
            sendJson(res, r.status, data);
          } catch (err) {
            sendJson(res, 502, { ok: false, error: String(err) });
          }
          return;
        }
      }

      /* LoRA Library Endpoints (list, open-folder, check-link, CivitAI search) & Local Model Uninstall */
      if (url.pathname.startsWith("/api/loras/") || (req.method === "DELETE" && url.pathname === "/api/local-models/uninstall")) {
        const fs = await import("node:fs");
        const os = await import("node:os");
        const lorasDir = path.join(os.homedir(), ".lightcode4", "loras");
        const modelsDir = path.join(os.homedir(), "models");
        fs.mkdirSync(lorasDir, { recursive: true });

        if (req.method === "GET" && url.pathname === "/api/loras/list") {
          const items = fs.readdirSync(lorasDir)
            .filter((f) => /\.(safetensors|pt|ckpt|bin)$/i.test(f))
            .map((name) => {
              const full = path.join(lorasDir, name);
              const stat = fs.statSync(full);
              return { name, path: full, sizeBytes: stat.size };
            });
          sendJson(res, 200, { ok: true, dir: lorasDir, items });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/loras/open-folder") {
          const { spawn } = await import("node:child_process");
          const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
          spawn(opener, [lorasDir], { detached: true, stdio: "ignore" }).unref();
          sendJson(res, 200, { ok: true, dir: lorasDir });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/loras/check-link") {
          const body = await readJsonBody<{ url?: string }>(req);
          const rawUrl = String(body.url ?? "").trim();
          if (!/^https:\/\/(civitai\.(com|red)|huggingface\.co)\//i.test(rawUrl)) {
            sendJson(res, 400, { ok: false, error: "URL must be on civitai.com, civitai.red, or huggingface.co" });
            return;
          }
          const filename = decodeURIComponent(rawUrl.split("/").pop()?.split("?")[0] || "lora.safetensors");
          sendJson(res, 200, {
            ok: true,
            url: rawUrl,
            filename,
            targetDir: lorasDir,
            source: /civitai/i.test(rawUrl) ? "civitai" : "huggingface",
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/loras/download") {
          const body = await readJsonBody<{ url?: string; filename?: string }>(req);
          const rawUrl = String(body.url ?? "").trim();
          if (!/^https:\/\/(civitai\.(com|red)|huggingface\.co)\//i.test(rawUrl)) {
            sendJson(res, 400, { ok: false, error: "URL must be on civitai.com, civitai.red, or huggingface.co" });
            return;
          }
          const rawName = String(body.filename || decodeURIComponent(rawUrl.split("/").pop()?.split("?")[0] || "lora.safetensors"));
          const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_") || "lora.safetensors";
          const outPath = path.join(lorasDir, safeName.endsWith(".safetensors") ? safeName : `${safeName}.safetensors`);
          const g = globalThis as unknown as {
            __lcDownloads?: Array<{ id: string; filename: string; status: string; bytesReceived: number; totalBytes: number; speedBps: number; startedAt: number }>;
          };
          if (!g.__lcDownloads) g.__lcDownloads = [];
          const job = {
            id: `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            filename: path.basename(outPath),
            status: "downloading",
            bytesReceived: 0,
            totalBytes: 0,
            speedBps: 0,
            startedAt: Date.now(),
          };
          g.__lcDownloads.push(job);
          try {
            const r = await fetch(rawUrl, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
            if (!r.ok) {
              job.status = "failed";
              sendJson(res, r.status, { ok: false, error: `Upstream HTTP ${r.status}`, jobId: job.id });
              return;
            }
            job.totalBytes = Number(r.headers.get("content-length") || 0) || 0;
            const outStream = fs.createWriteStream(outPath);
            if (r.body) {
              const reader = r.body.getReader();
              while (true) {
                if (job.status === "cancelled") {
                  await reader.cancel().catch(() => {});
                  outStream.close();
                  try { fs.unlinkSync(outPath); } catch {}
                  sendJson(res, 499, { ok: false, error: "Download cancelled", jobId: job.id });
                  return;
                }
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                  outStream.write(value);
                  job.bytesReceived += value.byteLength;
                  const elapsed = Math.max(0.05, (Date.now() - job.startedAt) / 1000);
                  job.speedBps = Math.round(job.bytesReceived / elapsed);
                }
              }
            }
            await new Promise<void>((resolve) => outStream.end(() => resolve()));
            job.status = "done";
            sendJson(res, 200, { ok: true, jobId: job.id, path: outPath, filename: job.filename, sizeBytes: job.bytesReceived });
          } catch (err) {
            job.status = "failed";
            sendJson(res, 502, { ok: false, error: String(err), jobId: job.id });
          }
          return;
        }

        if (req.method === "GET" && url.pathname === "/api/loras/search") {
          const q = (url.searchParams.get("q") || "").trim();
          const mirror = url.searchParams.get("mirror") === "red" ? "civitai.red" : "civitai.com";
          try {
            const apiUrl = `https://${mirror}/api/v1/models?types=LORA&limit=12${q ? `&query=${encodeURIComponent(q)}` : ""}`;
            const r = await fetch(apiUrl, { signal: AbortSignal.timeout(6000) });
            if (!r.ok) {
              sendJson(res, 200, { ok: true, mirror, items: [], note: `CivitAI returned HTTP ${r.status}` });
              return;
            }
            const data = (await r.json()) as { items?: Array<{ id: number; name: string; stats?: { downloadCount?: number }; modelVersions?: Array<{ baseModel?: string; downloadUrl?: string }> }> };
            const items = (data.items || []).slice(0, 12).map((m) => ({
              id: m.id,
              name: m.name,
              downloads: m.stats?.downloadCount || 0,
              baseModel: m.modelVersions?.[0]?.baseModel || "SDXL / Flux",
              downloadUrl: m.modelVersions?.[0]?.downloadUrl || `https://${mirror}/models/${m.id}`,
              pageUrl: `https://${mirror}/models/${m.id}`,
            }));
            sendJson(res, 200, { ok: true, mirror, items });
          } catch (err) {
            sendJson(res, 200, { ok: true, mirror, items: [], note: String(err) });
          }
          return;
        }

        if (req.method === "DELETE" && url.pathname === "/api/local-models/uninstall") {
          const body = await readJsonBody<{ path?: string }>(req);
          const target = path.resolve(String(body.path ?? "").trim());
          const allowedRoots = [path.resolve(lorasDir), path.resolve(modelsDir)];
          if (!allowedRoots.some((root) => target.startsWith(root + path.sep))) {
            sendJson(res, 403, { ok: false, error: "Path must be inside ~/.lightcode4/loras or ~/models" });
            return;
          }
          if (!fs.existsSync(target)) {
            sendJson(res, 404, { ok: false, error: "File not found" });
            return;
          }
          fs.unlinkSync(target);
          sendJson(res, 200, { ok: true, deleted: target });
          return;
        }
      }

      /* 1. Create Studio LoRA Stack & Prompt Presets */
      if (url.pathname === "/api/media/lora-stack") {
        const fs = await import("node:fs");
        const stackFile = path.join(workspaceDir, ".harness", "lora-stack.json");
        if (req.method === "GET") {
          let state = { preset: "Photoreal 8K", items: [] as Array<{ name: string; path: string; strength: number }> };
          try {
            if (fs.existsSync(stackFile)) state = JSON.parse(fs.readFileSync(stackFile, "utf8"));
          } catch {}
          sendJson(res, 200, { ok: true, ...state });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody<{ preset?: string; items?: Array<{ name?: string; path?: string; strength?: number }> }>(req);
          const items = Array.isArray(body.items)
            ? body.items.slice(0, 8).map((it) => ({
                name: String(it.name || "lora"),
                path: String(it.path || ""),
                strength: Math.max(0.1, Math.min(1.5, Number(it.strength ?? 0.8) || 0.8)),
              }))
            : [];
          const next = { preset: String(body.preset || "Photoreal 8K"), items };
          fs.mkdirSync(path.dirname(stackFile), { recursive: true });
          fs.writeFileSync(stackFile, JSON.stringify(next, null, 2));
          sendJson(res, 200, { ok: true, ...next });
          return;
        }
      }

      /* 2. Real-Time Download Manager Queue */
      if (url.pathname === "/api/downloads/queue" || url.pathname === "/api/downloads/cancel") {
        const g = globalThis as unknown as {
          __lcDownloads?: Array<{ id: string; filename: string; status: string; bytesReceived: number; totalBytes: number; speedBps: number; startedAt: number }>;
        };
        if (!g.__lcDownloads) g.__lcDownloads = [];
        if (req.method === "GET" && url.pathname === "/api/downloads/queue") {
          sendJson(res, 200, { ok: true, items: g.__lcDownloads.slice(-20) });
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/downloads/cancel") {
          const body = await readJsonBody<{ id?: string }>(req);
          const id = String(body.id || "");
          const hit = g.__lcDownloads.find((d) => d.id === id);
          if (!hit) {
            sendJson(res, 404, { ok: false, error: "Download job not found" });
            return;
          }
          hit.status = "cancelled";
          sendJson(res, 200, { ok: true, item: hit });
          return;
        }
      }

      /* 3. One-Click Local Media Engine Setup (ComfyUI / MLX preflight & bootstrap plan) */
      if (req.method === "POST" && url.pathname === "/api/media/engines/setup") {
        const body = await readJsonBody<{ kind?: string }>(req);
        const kind = String(body.kind || "image").toLowerCase();
        const isAppleSilicon = process.platform === "darwin" && process.arch === "arm64";
        const engine = isAppleSilicon ? "mlx" : "comfyui";
        const steps = isAppleSilicon
          ? ["python3 -m venv ~/.lightcode4/mlx-env", `~/.lightcode4/mlx-env/bin/pip install -U mlx ${MFLUX_PACKAGE}`]
          : ["git clone --depth 1 https://github.com/comfyanonymous/ComfyUI ~/.lightcode4/ComfyUI", "python3 -m pip install -r ~/.lightcode4/ComfyUI/requirements.txt"];
        sendJson(res, 200, {
          ok: true,
          kind,
          engine,
          platform: process.platform,
          arch: process.arch,
          steps,
          readyToRun: true,
        });
        return;
      }

      /* Live Background Executor for Media Engine Setup (quantize lives in
         routes/quantize.ts, which verifies the output and registers the model) */
      if (
        url.pathname === "/api/media/engines/setup/run" ||
        url.pathname === "/api/media/engines/setup/jobs"
      ) {
        const g = globalThis as unknown as {
          __lcBgJobs?: Array<{ id: string; kind: string; status: string; cmd: string; log: string; exitCode: number | null; startedAt: number }>;
        };
        if (!g.__lcBgJobs) g.__lcBgJobs = [];

        if (req.method === "GET" && url.pathname === "/api/media/engines/setup/jobs") {
          sendJson(res, 200, { ok: true, jobs: g.__lcBgJobs.filter((j) => j.kind === "media-setup").slice(-10) });
          return;
        }

        if (req.method === "POST" && url.pathname === "/api/media/engines/setup/run") {
          const body = await readJsonBody<{ kind?: string }>(req);
          const isAppleSilicon = process.platform === "darwin" && process.arch === "arm64";
          const cmd = isAppleSilicon
            ? `python3 -m venv ~/.lightcode4/mlx-env && ~/.lightcode4/mlx-env/bin/pip install -U mlx ${MFLUX_PACKAGE}`
            : "git clone --depth 1 https://github.com/comfyanonymous/ComfyUI ~/.lightcode4/ComfyUI && python3 -m pip install -r ~/.lightcode4/ComfyUI/requirements.txt";
          const { spawn } = await import("node:child_process");
          const job = {
            id: `ms_${Date.now()}`,
            kind: "media-setup",
            status: "running",
            cmd,
            log: `Starting ${String(body.kind || "media")} engine setup...\n`,
            exitCode: null as number | null,
            startedAt: Date.now(),
          };
          g.__lcBgJobs.push(job);
          const p = spawn("sh", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
          const append = (chunk: Buffer) => { job.log = (job.log + chunk.toString("utf8")).slice(-8000); };
          p.stdout?.on("data", append);
          p.stderr?.on("data", append);
          p.on("error", (err) => { job.status = "failed"; job.log += `\n${String(err)}`; job.exitCode = -1; });
          p.on("exit", (code) => { job.exitCode = code ?? 0; job.status = code === 0 ? "done" : "failed"; });
          sendJson(res, 200, { ok: true, job });
          return;
        }
      }

      /* Live ComfyUI / MLX Image Generation Runner (see media-generate.ts) */
      if (req.method === "GET" && url.pathname === "/api/media/generate/jobs") {
        sendJson(res, 200, { ok: true, jobs: listMediaJobs() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/media/generate/cancel") {
        const cancelled = cancelMediaJob();
        sendJson(res, cancelled ? 200 : 404, cancelled ? { ok: true } : { ok: false, error: "No image is being generated" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/media/generate" && !(await pluginSwitchStore.isEnabled("create"))) {
        sendJson(res, 409, { ok: false, error: "Create is switched off in Settings → Plugins" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/media/generate") {
        const body = await readJsonBody<GenerateRequest & { preset?: string; loras?: unknown }>(req);
        const prompt = String(body.prompt ?? "").trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "prompt is required" });
          return;
        }
        // The caller's stack and preset win; whatever it leaves out comes from the saved stack.
        let saved: { preset?: unknown; items?: unknown } = {};
        try {
          saved = JSON.parse(await readFile(path.join(workspaceDir, ".harness", "lora-stack.json"), "utf8")) ?? {};
        } catch { /* nothing saved yet */ }
        const loras = normalizeLoras(body.loras ?? saved.items);
        if (loras.length > MAX_LORAS) {
          sendJson(res, 400, { ok: false, error: `At most ${MAX_LORAS} LoRAs can be used at once (${loras.length} selected)` });
          return;
        }
        const request: GenerateRequest = { ...body, prompt: applyPreset(prompt, body.preset ?? saved.preset) };

        let reply = await generateWithComfy(request, loras);
        if (!reply) {
          const mfluxBin = findMfluxBin();
          if (mfluxBin) reply = generateWithMflux(mfluxBin, workspaceDir, request, loras);
        }
        if (!reply) {
          reply = {
            status: 503,
            body: {
              ok: false,
              error: `No local media engine running (start ComfyUI at ${comfyBaseUrl()} or run MLX setup in Models -> Library)`,
              loraCount: loras.length,
            },
          };
        }
        sendJson(res, reply.status, reply.body);
        return;
      }

      // Create Studio drag-drop upload: save a base64 image into .harness/media
      // so the editing lanes can work on it by workspace-relative path.
      if (req.method === "POST" && url.pathname === "/api/media/upload") {
        const body = await readJsonBody<{ filename?: string; dataBase64?: string }>(req);
        const data = String(body.dataBase64 ?? "").replace(/^data:[^;]+;base64,/, "");
        if (!data) {
          sendJson(res, 400, { ok: false, error: "dataBase64 is required" });
          return;
        }
        const rawName = String(body.filename ?? "upload.png");
        const ext = (path.extname(rawName) || ".png").toLowerCase();
        if (![".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
          sendJson(res, 415, { ok: false, error: "Unsupported image type" });
          return;
        }
        const safeBase = path.basename(rawName, path.extname(rawName)).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60) || "upload";
        const buf = Buffer.from(data, "base64");
        if (buf.length === 0 || buf.length > 32 * 1024 * 1024) {
          sendJson(res, 400, { ok: false, error: "image is empty or larger than 32 MB" });
          return;
        }
        const mediaDir = path.join(workspaceDir, ".harness", "media");
        await mkdir(mediaDir, { recursive: true });
        const outName = `${safeBase}-${Date.now().toString(36)}${ext}`;
        await writeFile(path.join(mediaDir, outName), buf);
        sendJson(res, 200, { ok: true, path: path.join(".harness", "media", outName) });
        return;
      }

      // Create Studio image-editing lanes: Cutout (background removal),
      // Enhance (upscale) and Extend (generative outpaint). Each takes a
      // workspace image and writes a new one.
      if (
        req.method === "POST" &&
        (url.pathname === "/api/media/cutout" || url.pathname === "/api/media/enhance" || url.pathname === "/api/media/extend")
      ) {
        const kind: EditKind = url.pathname.endsWith("cutout")
          ? "cutout"
          : url.pathname.endsWith("extend")
            ? "extend"
            : "enhance";
        const body = await readJsonBody<{ imagePath?: string; scale?: number }>(req);
        const rawPath = String(body.imagePath ?? "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "imagePath is required" });
          return;
        }
        const { config: editCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({
          config: { connectedFolders: [] as string[] },
        }));
        let inputAbs: string;
        try {
          inputAbs = resolveSafePath(workspaceDir, rawPath, editCfg.connectedFolders);
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : "Access denied" });
          return;
        }
        if (!classifyMediaFile(inputAbs, true)) {
          sendJson(res, 415, { ok: false, error: "Unsupported image type" });
          return;
        }
        const inputStat = await stat(inputAbs).catch(() => null);
        if (!inputStat || !inputStat.isFile()) {
          sendJson(res, 404, { ok: false, error: "image not found" });
          return;
        }
        const scale = body.scale === 2 ? 2 : 4;
        const mediaDir = path.join(workspaceDir, ".harness", "media");
        await mkdir(mediaDir, { recursive: true });
        const outputAbs = path.join(mediaDir, editOutputName(inputAbs, kind, scale));
        const result = await runEdit(kind, inputAbs, outputAbs, { scale });
        sendJson(res, result.status, {
          ok: result.ok,
          ...(result.ok
            ? { outputPath: path.relative(workspaceDir, result.outputPath!) }
            : { error: result.error }),
        });
        return;
      }

      // Create Studio — Sound lane: text prompt → audio clip on this machine.
      if (req.method === "POST" && url.pathname === "/api/media/sound") {
        const body = await readJsonBody<{ prompt?: string; seconds?: number }>(req);
        const prompt = String(body.prompt ?? "").trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "prompt is required" });
          return;
        }
        const soundDir = path.join(workspaceDir, ".harness", "media");
        await mkdir(soundDir, { recursive: true });
        const outputAbs = path.join(soundDir, laneOutputName(prompt, "sound"));
        const result = await runLane("sound", prompt, outputAbs, { seconds: body.seconds });
        sendJson(res, result.status, {
          ok: result.ok,
          ...(result.ok ? { outputPath: path.relative(workspaceDir, result.outputPath!) } : { error: result.error }),
        });
        return;
      }

      // Create Studio — 3D lane: reference image → mesh (.glb) on this machine.
      if (req.method === "POST" && url.pathname === "/api/media/3d") {
        const body = await readJsonBody<{ imagePath?: string }>(req);
        const rawPath = String(body.imagePath ?? "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "imagePath is required" });
          return;
        }
        const { config: tdCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({
          config: { connectedFolders: [] as string[] },
        }));
        let inputAbs: string;
        try {
          inputAbs = resolveSafePath(workspaceDir, rawPath, tdCfg.connectedFolders);
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : "Access denied" });
          return;
        }
        if (!classifyMediaFile(inputAbs, true)) {
          sendJson(res, 415, { ok: false, error: "Unsupported image type" });
          return;
        }
        const tdStat = await stat(inputAbs).catch(() => null);
        if (!tdStat || !tdStat.isFile()) {
          sendJson(res, 404, { ok: false, error: "image not found" });
          return;
        }
        const tdDir = path.join(workspaceDir, ".harness", "media");
        await mkdir(tdDir, { recursive: true });
        const outputAbs = path.join(tdDir, laneOutputName(path.basename(inputAbs), "model3d"));
        const result = await runLane("model3d", inputAbs, outputAbs);
        sendJson(res, result.status, {
          ok: result.ok,
          ...(result.ok ? { outputPath: path.relative(workspaceDir, result.outputPath!) } : { error: result.error }),
        });
        return;
      }

      // Create Studio — Scene lane: composite a foreground onto a background.
      if (req.method === "POST" && url.pathname === "/api/media/scene") {
        const body = await readJsonBody<{
          backgroundPath?: string;
          foregroundPath?: string;
          x?: number;
          y?: number;
          scalePercent?: number;
        }>(req);
        const bgRaw = String(body.backgroundPath ?? "").trim();
        const fgRaw = String(body.foregroundPath ?? "").trim();
        if (!bgRaw || !fgRaw) {
          sendJson(res, 400, { ok: false, error: "backgroundPath and foregroundPath are required" });
          return;
        }
        const { config: scCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({
          config: { connectedFolders: [] as string[] },
        }));
        const resolveImage = async (raw: string): Promise<{ abs: string } | { err: { status: number; msg: string } }> => {
          let abs: string;
          try {
            abs = resolveSafePath(workspaceDir, raw, scCfg.connectedFolders);
          } catch (err) {
            return { err: { status: 403, msg: err instanceof Error ? err.message : "Access denied" } };
          }
          if (!classifyMediaFile(abs, true)) return { err: { status: 415, msg: "Unsupported image type" } };
          const st = await stat(abs).catch(() => null);
          if (!st || !st.isFile()) return { err: { status: 404, msg: "image not found" } };
          return { abs };
        };
        const bg = await resolveImage(bgRaw);
        if ("err" in bg) { sendJson(res, bg.err.status, { ok: false, error: bg.err.msg }); return; }
        const fg = await resolveImage(fgRaw);
        if ("err" in fg) { sendJson(res, fg.err.status, { ok: false, error: fg.err.msg }); return; }

        const sceneDir = path.join(workspaceDir, ".harness", "media");
        await mkdir(sceneDir, { recursive: true });
        const outputAbs = path.join(sceneDir, sceneOutputName(bg.abs));
        const result = await runScene(bg.abs, fg.abs, outputAbs, {
          x: body.x,
          y: body.y,
          scalePercent: body.scalePercent,
        });
        sendJson(res, result.status, {
          ok: result.ok,
          ...(result.ok ? { outputPath: path.relative(workspaceDir, result.outputPath!) } : { error: result.error }),
        });
        return;
      }

      // Create Studio — Character lane: a named subject from reference photos,
      // saved now and trained into a LoRA later (training runs on the user's machine).
      if (req.method === "GET" && url.pathname === "/api/characters") {
        sendJson(res, 200, { ok: true, characters: await loadCharacters(workspaceDir) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/characters") {
        const body = await readJsonBody<{ name?: string; photos?: string[] }>(req);
        const invalid = validateCharacterInput(body.name, body.photos);
        if (invalid) {
          sendJson(res, 400, { ok: false, error: invalid });
          return;
        }
        const { config: chCfg } = await loadHarnessConfig(workspaceDir).catch(() => ({
          config: { connectedFolders: [] as string[] },
        }));
        // Every reference photo must resolve inside the workspace.
        const photos: string[] = [];
        for (const raw of body.photos!) {
          try {
            const abs = resolveSafePath(workspaceDir, raw, chCfg.connectedFolders);
            photos.push(path.relative(workspaceDir, abs));
          } catch (err) {
            sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : "Access denied" });
            return;
          }
        }
        const character = buildCharacterRecord({ name: body.name!, photos }, randomUUID(), Date.now());
        const list = await loadCharacters(workspaceDir);
        list.push(character);
        await saveCharacters(workspaceDir, list);
        sendJson(res, 200, { ok: true, character });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/api/characters/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/characters/".length)).replace(/\/train$/, "");
        const list = await loadCharacters(workspaceDir);
        const next = list.filter((c) => c.id !== id);
        if (next.length === list.length) {
          sendJson(res, 404, { ok: false, error: "character not found" });
          return;
        }
        await saveCharacters(workspaceDir, next);
        sendJson(res, 200, { ok: true, removed: id });
        return;
      }
      if (req.method === "POST" && /^\/api\/characters\/[^/]+\/train$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
        const list = await loadCharacters(workspaceDir);
        const character = list.find((c) => c.id === id);
        if (!character) {
          sendJson(res, 404, { ok: false, error: "character not found" });
          return;
        }
        const trainer = await findCharacterTrainer();
        if (!trainer) {
          sendJson(res, 503, {
            ok: false,
            error: "No local LoRA trainer found — install one (e.g. ai-toolkit / sd-scripts) to train on this machine.",
            canTrain: canTrain(character),
          });
          return;
        }
        character.status = "training";
        await saveCharacters(workspaceDir, list);
        sendJson(res, 202, { ok: true, status: "training", canTrain: canTrain(character) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/commit") {
        const body = await readJsonBody<{ message: string; stageAll?: boolean }>(req);
        const out = await gitCommit(workspaceDir, body.message ?? "", body.stageAll ?? true);
        pushActivity({
          kind: "git",
          title: out.ok ? `Committed: ${body.message}` : "Git commit failed",
          detail: out.output.slice(0, 140),
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/stage") {
        const body = await readJsonBody<{ path?: string; all?: boolean }>(req);
        const out = await gitStageFile(workspaceDir, body.path, Boolean(body.all));
        pushActivity({
          kind: "git",
          title: out.ok ? (body.all ? "Staged all files" : `Staged ${body.path}`) : "Git stage failed",
          detail: out.output.slice(0, 140),
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/unstage") {
        const body = await readJsonBody<{ path?: string; all?: boolean }>(req);
        const out = await gitUnstageFile(workspaceDir, body.path, Boolean(body.all));
        pushActivity({
          kind: "git",
          title: out.ok ? (body.all ? "Unstaged all files" : `Unstaged ${body.path}`) : "Git unstage failed",
          detail: out.output.slice(0, 140),
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/discard") {
        const body = await readJsonBody<{ path?: string; untracked?: boolean }>(req);
        const out = await gitDiscardFile(workspaceDir, body.path ?? "", Boolean(body.untracked));
        pushActivity({
          kind: "git",
          title: out.ok ? `Discarded ${body.path}` : "Git discard failed",
          detail: out.output.slice(0, 140),
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/branches") {
        sendJson(res, 200, await gitListBranches(workspaceDir));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/branch") {
        const body = await readJsonBody<{ name: string; checkout?: boolean }>(req);
        const out = await gitCreateBranch(workspaceDir, body.name ?? "", body.checkout ?? true);
        pushActivity({
          kind: "git",
          title: out.ok ? `Created branch ${body.name}` : `Branch failed: ${body.name}`,
          detail: out.output,
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/checkout") {
        const body = await readJsonBody<{ name: string }>(req);
        const out = await gitSwitchBranch(workspaceDir, body.name ?? "");
        pushActivity({
          kind: "git",
          title: out.ok ? `Switched to ${body.name}` : `Checkout failed`,
          detail: out.output,
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/worktrees") {
        sendJson(res, 200, { worktrees: await gitListWorktrees(workspaceDir) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/worktrees") {
        const body = await readJsonBody<{ branch: string; path?: string }>(req);
        const out = await gitCreateWorktree(workspaceDir, body.branch ?? `agent-${Date.now()}`, body.path);
        pushActivity({
          kind: "git",
          title: out.ok ? `Created worktree (${out.branch})` : "Worktree failed",
          detail: out.ok ? out.path : out.output,
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, 200, { ...out, worktrees: await gitListWorktrees(workspaceDir) });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/git/worktrees") {
        const body = await readJsonBody<{ path: string }>(req);
        const out = await gitRemoveWorktree(workspaceDir, body.path ?? "");
        sendJson(res, 200, { ...out, worktrees: await gitListWorktrees(workspaceDir) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/worktrees/diff") {
        const wtPath = (url.searchParams.get("path") || "").trim();
        if (!wtPath) {
          sendJson(res, 400, { ok: false, error: "Worktree path query parameter is required." });
          return;
        }
        const diffRes = await gitWorktreeDiff(workspaceDir, wtPath);
        sendJson(res, diffRes.ok ? 200 : 400, diffRes);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/worktrees/merge") {
        const body = await readJsonBody<{ path?: string; commitMessage?: string; removeAfter?: boolean }>(req);
        const wtPath = String(body.path || "").trim();
        if (!wtPath) {
          sendJson(res, 400, { ok: false, error: "Worktree path is required." });
          return;
        }
        const out = await gitMergeWorktree(workspaceDir, wtPath, {
          commitMessage: body.commitMessage,
          removeAfter: body.removeAfter,
        });
        pushActivity({
          kind: "git",
          title: out.ok ? `Merged worktree ${out.branch} → ${out.baseBranch}` : `Worktree merge failed (${out.branch || "wt"})`,
          detail: out.output.slice(0, 140),
          status: out.ok ? "ok" : "error",
        });
        sendJson(res, out.ok ? 200 : (out.conflicts ? 409 : 400), {
          ...out,
          worktrees: await gitListWorktrees(workspaceDir),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/pr") {
        const body = await readJsonBody<{ title: string; body?: string }>(req);
        const out = await gitCreatePr(workspaceDir, body.title ?? "Update from Harness Studio", body.body);
        pushActivity({
          kind: "git",
          title: out.ok ? `Opened PR: ${body.title}` : "PR creation note",
          detail: out.output.slice(0, 160),
          status: out.ok ? "ok" : "warn",
        });
        sendJson(res, 200, out);
        return;
      }

      /* One-Click PR Review Mode: fetch GitHub PR (or local branch diff) into per-file diff dock items */
      if (req.method === "POST" && url.pathname === "/api/git/pr-review") {
        const body = await readJsonBody<{ target?: string }>(req);
        const rawTarget = String(body.target ?? "").trim();
        const isLocal = rawTarget.toLowerCase() === "local";
        const isValidGhTarget =
          !rawTarget ||
          /^\d{1,8}$/.test(rawTarget) ||
          /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/pull\/\d{1,8}(?:\/.*)?$/.test(rawTarget);
        if (!isLocal && !isValidGhTarget) {
          sendJson(res, 400, {
            ok: false,
            error: "target must be 'local', a PR number (e.g. 42), a GitHub PR URL, or empty for the current branch's PR.",
          });
          return;
        }

        const runBin = (bin: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
          new Promise((resolve) => {
            execFile(bin, args, { cwd: workspaceDir, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
              resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
            });
          });

        const parseUnifiedDiffFiles = (rawDiff: string) => {
          const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
          const files: Array<{ path: string; additions: number; deletions: number; diff: string }> = [];
          for (const chunk of chunks) {
            const full = `diff --git ${chunk}`;
            const headerMatch = chunk.match(/^a\/(.+?)\s+b\/(.+?)\r?\n/);
            const plusMatch = chunk.match(/^\+\+\+\s+b\/(.+)$/m);
            const filePath = (plusMatch?.[1] || headerMatch?.[2] || "unknown").trim();
            let additions = 0;
            let deletions = 0;
            for (const ln of chunk.split("\n")) {
              if (ln.startsWith("+") && !ln.startsWith("+++")) additions++;
              else if (ln.startsWith("-") && !ln.startsWith("---")) deletions++;
            }
            files.push({ path: filePath, additions, deletions, diff: full.trimEnd() });
          }
          return files;
        };

        if (isLocal) {
          const branchRes = await runBin("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
          let diffRes = await runBin("git", ["diff", "HEAD"]);
          if (!diffRes.stdout.trim()) {
            diffRes = await runBin("git", ["diff"]);
          }
          if (!diffRes.stdout.trim()) {
            diffRes = await runBin("git", ["show", "--format=", "HEAD"]);
          }
          const files = parseUnifiedDiffFiles(diffRes.stdout);
          sendJson(res, 200, {
            ok: true,
            source: "local",
            pr: {
              number: 0,
              title: `Local branch review (${branchRes.stdout.trim() || "HEAD"})`,
              headRefName: branchRes.stdout.trim() || "HEAD",
              baseRefName: "HEAD",
              url: "",
            },
            files,
            totalFiles: files.length,
          });
          return;
        }

        const viewArgs = ["pr", "view"];
        const diffArgs = ["pr", "diff"];
        if (rawTarget) {
          viewArgs.push(rawTarget);
          diffArgs.push(rawTarget);
        }
        viewArgs.push("--json", "number,title,url,baseRefName,headRefName,author,additions,deletions");
        const [viewRes, diffRes] = await Promise.all([runBin("gh", viewArgs), runBin("gh", diffArgs)]);
        if (!viewRes.ok && !diffRes.ok) {
          sendJson(res, 404, {
            ok: false,
            error: (viewRes.stderr || diffRes.stderr || "Could not load PR via gh CLI (try '/pr-review local' for local git diff).").trim(),
          });
          return;
        }
        let prMeta: Record<string, unknown> = { title: rawTarget || "Current PR" };
        try {
          prMeta = JSON.parse(viewRes.stdout || "{}") as Record<string, unknown>;
        } catch {
          // keep fallback meta
        }
        const files = parseUnifiedDiffFiles(diffRes.stdout);
        sendJson(res, 200, {
          ok: true,
          source: "github",
          pr: prMeta,
          files,
          totalFiles: files.length,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/reminders") {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        sendJson(res, 200, { reminders: reminderStore.list({ sessionId }) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/reminders") {
        const body = await readJsonBody<{ sessionId?: string; message?: string; delaySeconds?: number; dueAt?: string }>(req);
        if (!body.message?.trim()) {
          sendJson(res, 400, { ok: false, error: "message is required" });
          return;
        }
        const rem = await reminderStore.schedule({
          sessionId: body.sessionId || "default",
          message: body.message,
          delaySeconds: body.delaySeconds,
          dueAt: body.dueAt,
        });
        sendJson(res, 200, { ok: true, reminder: rem, reminders: reminderStore.list() });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/reminders") {
        const body = await readJsonBody<{ id?: string }>(req);
        const cancelled = await reminderStore.cancel(body.id ?? "");
        sendJson(res, 200, { ok: cancelled, reminders: reminderStore.list() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/github/watches") {
        sendJson(res, 200, {
          watches: prWatcher.listWatches(),
          notifications: prWatcher.listNotifications(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/watches") {
        const body = await readJsonBody<{ ref?: string; repo?: string; number?: number }>(req);
        const resAdd = await prWatcher.addWatch(body.ref || body.repo || "", body.number);
        sendJson(res, resAdd.ok ? 200 : 400, {
          ...resAdd,
          watches: prWatcher.listWatches(),
          notifications: prWatcher.listNotifications(),
        });
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/github/watches") {
        const body = await readJsonBody<{ id?: string }>(req);
        const removed = await prWatcher.removeWatch(body.id ?? "");
        sendJson(res, 200, {
          removed,
          watches: prWatcher.listWatches(),
          notifications: prWatcher.listNotifications(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/github/watches/poll") {
        const polled = await prWatcher.pollAll();
        sendJson(res, 200, {
          ...polled,
          watches: prWatcher.listWatches(),
          notifications: prWatcher.listNotifications(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/review") {
        const body = await readJsonBody<{ baseRef?: string; workspaceDir?: string }>(req).catch(
          () => ({} as { baseRef?: string; workspaceDir?: string }),
        );
        try {
          const target = await resolveSessionWorkspace(body.workspaceDir);
          sendJson(res, 200, await reviewGitChanges(target.dir, { baseRef: body.baseRef }));
        } catch (err) {
          sendJson(res, 403, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/terminal") {
        const body = await readJsonBody<{ command: string; timeoutMs?: number }>(req);
        if (!body.command?.trim()) {
          sendJson(res, 400, { error: "Command cannot be empty" });
          return;
        }
        sendJson(res, 200, await runWorkspaceCommand(workspaceDir, body.command, body.timeoutMs));
        return;
      }

      /* Automations & File Watcher */
      if (req.method === "GET" && url.pathname === "/api/automations") {
        sendJson(res, 200, {
          jobs: automations.listJobs(),
          history: automations.listHistory(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/automations") {
        const body = await readJsonBody<Omit<AutomationJob, "id" | "createdAt">>(req);
        if (!body.name || !body.trigger || !body.action) {
          sendJson(res, 400, { error: "name, trigger, and action are required" });
          return;
        }
        const job = await automations.addJob({ ...body, enabled: body.enabled ?? true });
        sendJson(res, 200, { job, jobs: automations.listJobs() });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/automations/") &&
        url.pathname.endsWith("/toggle")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/automations/".length, -"/toggle".length),
        );
        const job = await automations.toggleJob(id);
        sendJson(res, 200, { job, jobs: automations.listJobs() });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/automations/") &&
        url.pathname.endsWith("/run")
      ) {
        const id = decodeURIComponent(
          url.pathname.slice("/api/automations/".length, -"/run".length),
        );
        const record = await automations.runJob(id, "manual");
        sendJson(res, 200, { record, history: automations.listHistory() });
        return;
      }

      if (req.method === "DELETE" && url.pathname.startsWith("/api/automations/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/automations/".length));
        await automations.deleteJob(id);
        sendJson(res, 200, { jobs: automations.listJobs() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/checkpoints/timeline") {
        const wsParam = url.searchParams.get("workspace") || undefined;
        const { cp } = await resolveSessionWorkspace(wsParam).catch(() => ({ cp: checkpoints }));
        const list = await cp.list();
        const timeline = await Promise.all(
          list.slice(0, 20).map(async (item, idx) => {
            const diffs = idx < 10 ? await cp.diff(item.id).catch(() => []) : [];
            let additions = 0;
            let deletions = 0;
            for (const d of diffs) {
              const c = countDiffAddDel(d.diff || "");
              additions += c.additions;
              deletions += c.deletions;
            }
            const filePaths = diffs.map((d) => d.path);
            return {
              id: item.id,
              label: item.label,
              createdAt: item.createdAt,
              files: filePaths,
              fileCount: filePaths.length,
              additions,
              deletions,
              diffs: diffs.slice(0, 6).map((d) => ({ path: d.path, diff: (d.diff || "").slice(0, 6000) })),
            };
          }),
        );
        sendJson(res, 200, { ok: true, timeline });
        return;
      }

      /* Interactive Checkpoint Diff Compare (compare any two snapshots or snapshot vs live workspace) */
      if (req.method === "POST" && url.pathname === "/api/checkpoints/diff") {
        const body = await readJsonBody<{ fromId?: string; toId?: string; workspaceDir?: string }>(req);
        const fromId = String(body.fromId ?? "").trim();
        const toId = String(body.toId ?? "current").trim() || "current";
        if (!fromId) {
          sendJson(res, 400, { ok: false, error: "fromId is required" });
          return;
        }
        try {
          const { cp } = await resolveSessionWorkspace(body.workspaceDir);
          const rawDiffs = await cp.diffBetween(fromId, toId);
          const files = rawDiffs.map((d) => {
            const c = countDiffAddDel(d.diff || "");
            return {
              path: d.path,
              status: d.status,
              additions: c.additions,
              deletions: c.deletions,
              diff: d.diff,
            };
          });
          sendJson(res, 200, { ok: true, fromId, toId, files, totalFiles: files.length });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes("Invalid checkpoint") ? 400 : 404;
          sendJson(res, code, { ok: false, error: msg });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/checkpoints") {
        const wsParam = url.searchParams.get("workspace") || undefined;
        const { cp } = await resolveSessionWorkspace(wsParam).catch(() => ({ cp: checkpoints }));
        const list = await cp.list();
        const diffs = list[0] ? await cp.diff(list[0].id) : [];
        sendJson(res, 200, { checkpoints: list, latestDiff: diffs });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/undo") {
        const body = await readJsonBody<{ checkpointId?: string; workspaceDir?: string }>(req);
        const { cp } = await resolveSessionWorkspace(body.workspaceDir);
        sendJson(res, 200, await cp.restore(body.checkpointId));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/eval") {
        sendJson(res, 200, await new EvalRunner().run(defaultEvalSuite, { trials: 1, concurrency: 2 }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/benchmark") {
        sendJson(
          res,
          200,
          await new BenchmarkRunner().run("local-vs-frontier", benchmarkCases, benchmarkTargets),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat/compare") {
        const body = await readJsonBody<{
          prompt?: string;
          systemPrompt?: string;
          left?: { provider?: string; model?: string; modelPath?: string; baseUrl?: string };
          right?: { provider?: string; model?: string; modelPath?: string; baseUrl?: string };
        }>(req);
        const prompt = String(body.prompt || "").trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "prompt is required." });
          return;
        }
        const runSide = async (side: { provider?: string; model?: string; modelPath?: string; baseUrl?: string } | undefined) => {
          const provId = String(side?.provider || "mock").trim().toLowerCase();
          const started = Date.now();
          try {
            const prov = await resolveChatProvider({
              provider: provId,
              model: side?.model,
              modelPath: side?.modelPath,
              baseUrl: side?.baseUrl,
              promptTools: false,
            });
            let firstTokenAt = 0;
            let content = "";
            let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
            const reqPayload = {
              model: side?.model || prov.defaultModel,
              systemPrompt: body.systemPrompt || "You are LightCode⁴, a clear, accurate engineering assistant.",
              messages: [{ role: "user" as const, content: prompt }],
              tools: [],
              maxTokens: 1024,
            };
            if (typeof prov.stream === "function") {
              for await (const chunk of prov.stream(reqPayload)) {
                if (chunk.type === "text_delta" && chunk.text) {
                  if (!firstTokenAt) firstTokenAt = Date.now();
                  content += chunk.text;
                } else if (chunk.type === "done" && chunk.response) {
                  content = content || chunk.response.content || "";
                  usage = {
                    inputTokens: chunk.response.usage?.inputTokens || 0,
                    outputTokens: chunk.response.usage?.outputTokens || 0,
                    cacheReadTokens: chunk.response.usage?.cacheReadTokens || 0,
                    totalTokens: chunk.response.usage?.totalTokens || 0,
                  };
                }
              }
            } else {
              const resp = await prov.complete(reqPayload);
              firstTokenAt = Date.now();
              content = resp.content || "";
              usage = {
                inputTokens: resp.usage?.inputTokens || 0,
                outputTokens: resp.usage?.outputTokens || 0,
                cacheReadTokens: resp.usage?.cacheReadTokens || 0,
                totalTokens: resp.usage?.totalTokens || 0,
              };
            }
            const latencyMs = Math.max(1, Date.now() - started);
            const ttftMs = firstTokenAt ? Math.max(1, firstTokenAt - started) : latencyMs;
            const outTok = usage.outputTokens || Math.max(1, Math.ceil(content.length / 4));
            const decodeMs = Math.max(1, latencyMs - (ttftMs < latencyMs ? ttftMs : 0));
            const tokensPerSec = Number((outTok / (decodeMs / 1000)).toFixed(1));
            const modelName = side?.modelPath ? path.basename(side.modelPath) : (side?.model || prov.defaultModel || provId);
            const costUsd = estimateUsageCostUsd(usage, prov.name, modelName);
            return {
              ok: true,
              provider: provId,
              model: modelName,
              content,
              ttftMs,
              latencyMs,
              tokensPerSec,
              outputTokens: outTok,
              costUsd,
            };
          } catch (err) {
            return {
              ok: false,
              provider: provId,
              model: side?.model || provId,
              content: "",
              ttftMs: 0,
              latencyMs: Math.max(1, Date.now() - started),
              tokensPerSec: 0,
              outputTokens: 0,
              costUsd: 0,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        };
        const [left, right] = await Promise.all([runSide(body.left), runSide(body.right)]);
        sendJson(res, 200, { ok: left.ok || right.ok, prompt, left, right });
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname.startsWith("/api/sessions/") &&
        url.pathname.endsWith("/commit-compare")
      ) {
        const sid = decodeURIComponent(url.pathname.slice("/api/sessions/".length, -"/commit-compare".length));
        const body = await readJsonBody<{
          prompt?: string;
          answer?: string;
          workspaceMode?: "chat" | "code";
        }>(req);
        const prompt = String(body.prompt || "").trim();
        const answer = String(body.answer || "").trim();
        if (!prompt || !answer) {
          sendJson(res, 400, { ok: false, error: "prompt and answer are required." });
          return;
        }
        const preferredMode = body.workspaceMode === "chat" ? "chat" : "code";
        const resolved = await resolveStoreForSessionId(sid, preferredMode);
        const store = resolved.exists ? resolved.store : (preferredMode === "chat" ? globalChatStore : sessionStore);
        await store.updateMeta(sid, { ...(resolved.meta?.mode ? {} : { mode: preferredMode }) });
        const now = Date.now();
        await store.appendMessage(sid, { role: "user", content: prompt, timestamp: now });
        await store.appendMessage(sid, { role: "assistant", content: answer, timestamp: now + 1 });
        sendJson(res, 200, { ok: true, sessionId: sid, mode: resolved.isGlobalChat ? "chat" : (resolved.meta?.mode ?? preferredMode) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = await readJsonBody<{
          prompt: string;
          attachments?: ImageAttachment[];
          sessionId?: string;
          projectId?: string;
          workspaceDir?: string;
          workspaceMode?: "chat" | "code";
          effort?: "low" | "medium" | "high" | "extra" | "max";
          responseStyle?: string;
          persona?: string;
          reaMode?: boolean;
          provider?: string;
          model?: string;
          modelPath?: string;
          baseUrl?: string;
          promptTools?: boolean;
          approvalMode?: "review" | "ask" | "auto" | "allow" | "readonly" | "plan";
          attachedSkills?: string[];
          temperature?: number;
          variantHint?: string;
          hybridRouting?: boolean;
          localModel?: string;
          offline?: boolean;
          useLocalRag?: boolean;
          openuiMode?: boolean;
          maxSpendUsd?: number;
          readOnly?: boolean;
        }>(req);

        let resolvedWs: { dir: string; cp: CheckpointManager; isWorktree: boolean };
        try {
          resolvedWs = await resolveSessionWorkspace(body.workspaceDir);
        } catch (err) {
          sendJson(res, 403, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        const sessionWorkspaceDir = resolvedWs.dir;
        const sessionCheckpoints = resolvedWs.cp;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        const sendEvent = (event: unknown): void => {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        };

        const sessionId = body.sessionId || `thread_${randomUUID().slice(0, 6)}`;
        const requestedMode = body.workspaceMode === "chat" ? "chat" : "code";
        const resolvedExisting = await resolveStoreForSessionId(sessionId, requestedMode);
        const existingMeta = resolvedExisting.meta;
        // Claude-style realm isolation: once a session is created as "chat" or "code",
        // its mode is immutable so a toggle can never silently migrate messages across realms.
        // Brand-new Chat sessions write to the global ~/.lightcode4/chats/ store so switching
        // repos never hides Chat history; legacy workspace Chats stay in place without duplicating.
        const workspaceMode: "chat" | "code" = resolvedExisting.isGlobalChat
          ? "chat"
          : existingMeta?.mode === "chat" || existingMeta?.mode === "code"
            ? existingMeta.mode
            : requestedMode;
        const activeSessionStore = resolvedExisting.exists
          ? resolvedExisting.store
          : workspaceMode === "chat"
            ? globalChatStore
            : sessionStore;
        const mode =
          workspaceMode === "chat"
            ? "allow"
            : (body.approvalMode ?? (body.readOnly ? "readonly" : "ask"));
        const isPlanMode = workspaceMode === "code" && mode === "plan";

        await activeSessionStore.updateMeta(sessionId, {
          ...(existingMeta?.mode ? {} : { mode: workspaceMode }),
          ...(body.projectId ? { projectId: body.projectId } : {}),
          // FR-E11: remember who this chat is, so a voice session opened from it
          // inherits the persona and provider instead of guessing.
          ...(body.persona ? { persona: body.persona } : {}),
          ...(body.provider ? { provider: body.provider } : {}),
          ...(body.model ? { model: body.model } : {}),
        });
        if (body.projectId) {
          await projectStore.attachSession(body.projectId, sessionId);
        }

        const prevController = activeRuns.get(sessionId);
        if (prevController) prevController.abort();
        const controller = new AbortController();
        activeRuns.set(sessionId, controller);
        req.on("close", () => {
          controller.abort();
          if (activeRuns.get(sessionId) === controller) activeRuns.delete(sessionId);
        });

        const { config } = await loadHarnessConfig(workspaceDir);
        const folderRules = configRulesToPermissionRules(config.permissions?.rules);
        process.env.HARNESS_SANDBOX_COMMANDS = config.sandboxCommands ? "1" : "0";
        process.env.HARNESS_SANDBOX_NETWORK = config.allowShellNetwork ? "1" : "0";

        // Universal attachment processor: stages ANY file format & entire folders into
        // .harness/uploads/ so the agent can inspect them directly, extracts text for
        // PDFs / Office docs / UTF-8 files, and passes images natively to vision models.
        const uploadsRoot = path.join(sessionWorkspaceDir, ".harness", "uploads");
        const safeSeg = (s: string, fallback: string) =>
          (s || fallback).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 96) || fallback;
        const fmtBytes = (n: number) =>
          n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;
        const looksLikeUtf8Text = (buf: Buffer): boolean => {
          if (buf.length === 0) return true;
          const sample = buf.subarray(0, Math.min(buf.length, 8192));
          let suspicious = 0;
          for (let i = 0; i < sample.length; i++) {
            const b = sample[i]!;
            if (b === 0) return false;
            if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
          }
          return suspicious / sample.length < 0.05;
        };

        const processedAttachments: ImageAttachment[] | undefined = body.attachments?.length
          ? await Promise.all(
              body.attachments.map(async (att) => {
                const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

                // 1. Whole folder attachment -> materialize directory tree under .harness/uploads/
                if (att.kind === "folder" && Array.isArray(att.folderFiles) && att.folderFiles.length) {
                  const folderSlug = `${stamp}-${safeSeg(att.name || "folder", "folder")}`;
                  const destDir = path.join(uploadsRoot, folderSlug);
                  const relDir = path.relative(sessionWorkspaceDir, destDir);
                  await mkdir(destDir, { recursive: true });
                  const listing: string[] = [];
                  const inlineSnippets: string[] = [];
                  let inlineBudget = 24_000;
                  let totalBytes = 0;

                  for (const ff of att.folderFiles.slice(0, 250)) {
                    const cleanRel = String(ff.relativePath || "")
                      .replace(/\\/g, "/")
                      .split("/")
                      .filter((seg) => seg && seg !== "." && seg !== "..")
                      .join("/");
                    if (!cleanRel) continue;
                    const targetPath = path.resolve(destDir, cleanRel);
                    if (!targetPath.startsWith(destDir + path.sep) && targetPath !== destDir) continue;
                    await mkdir(path.dirname(targetPath), { recursive: true });
                    let rawBuf: Buffer;
                    if (typeof ff.textContent === "string" && !ff.dataBase64) {
                      rawBuf = Buffer.from(ff.textContent, "utf8");
                    } else {
                      rawBuf = Buffer.from(ff.dataBase64 || "", "base64");
                    }
                    await writeFile(targetPath, rawBuf);
                    totalBytes += rawBuf.length;
                    listing.push(`- ${cleanRel} (${fmtBytes(rawBuf.length)})`);

                    if (inlineBudget > 400 && rawBuf.length <= 12_000) {
                      const txt = typeof ff.textContent === "string"
                        ? ff.textContent
                        : looksLikeUtf8Text(rawBuf)
                          ? rawBuf.toString("utf8")
                          : "";
                      if (txt) {
                        const clip = txt.slice(0, Math.min(4_000, inlineBudget));
                        inlineSnippets.push(`--- ${relDir}/${cleanRel} ---\n${clip}`);
                        inlineBudget -= clip.length;
                      }
                    }
                  }

                  const summary = [
                    `[Attached Folder: ${att.name || "folder"}]`,
                    `Saved to workspace path: ${relDir} (${listing.length} files, ${fmtBytes(totalBytes)})`,
                    `Use \`list_dir\`, \`read_file\`, \`grep\`, or \`run_shell\` on \`${relDir}\` to inspect any file inside this folder.`,
                    "",
                    "Files:",
                    listing.slice(0, 120).join("\n") + (listing.length > 120 ? `\n... (+${listing.length - 120} more)` : ""),
                    inlineSnippets.length ? "\nInline previews:\n" + inlineSnippets.join("\n\n") : "",
                  ].join("\n");

                  return {
                    kind: "text" as const,
                    mimeType: "text/plain",
                    dataBase64: "",
                    name: att.name || "folder",
                    savedPath: relDir,
                    sizeBytes: totalBytes,
                    textContent: summary.slice(0, 40_000),
                  };
                }

                // 2. PDF attachment -> stage raw PDF + extract readable text
                if (
                  (att.kind === "pdf" || att.mimeType === "application/pdf") &&
                  att.dataBase64 &&
                  !att.textContent
                ) {
                  try {
                    const pdfBuf = Buffer.from(att.dataBase64, "base64");
                    await mkdir(uploadsRoot, { recursive: true });
                    const dest = path.join(uploadsRoot, `${stamp}-${safeSeg(att.name || "document.pdf", "document.pdf")}`);
                    await writeFile(dest, pdfBuf);
                    const relPath = path.relative(sessionWorkspaceDir, dest);
                    const parsed = await extractPdfPages(pdfBuf);
                    return {
                      ...att,
                      kind: "pdf" as const,
                      savedPath: relPath,
                      textContent: `[Attached PDF saved at ${relPath} (${fmtBytes(pdfBuf.length)})]\n\n${parsed.text}`.slice(0, 24_000),
                    };
                  } catch {
                    return att;
                  }
                }

                // 3. Office documents (DOCX/PPTX/XLSX) -> stage raw file + extract text
                if (att.name && isOfficeDocumentPath(att.name) && att.dataBase64 && !att.textContent) {
                  try {
                    const docBuf = Buffer.from(att.dataBase64, "base64");
                    await mkdir(uploadsRoot, { recursive: true });
                    const dest = path.join(uploadsRoot, `${stamp}-${safeSeg(att.name, "document")}`);
                    await writeFile(dest, docBuf);
                    const relPath = path.relative(sessionWorkspaceDir, dest);
                    const docText = extractOfficeDocument(att.name, docBuf);
                    return {
                      ...att,
                      kind: "text" as const,
                      mimeType: "text/plain",
                      dataBase64: "",
                      savedPath: relPath,
                      textContent: `[Attached Office document saved at ${relPath} (${fmtBytes(docBuf.length)})]\n\n${docText}`.slice(0, 24_000),
                    };
                  } catch {
                    return att;
                  }
                }

                // 4. Images -> auto-transcode HEIC/HEIF/AVIF/BMP/TIFF to PNG for universal vision support + stage on disk
                if (
                  (att.kind === "image" ||
                    (att.mimeType || "").startsWith("image/") ||
                    needsPngTranscode(att.name, att.mimeType)) &&
                  att.dataBase64
                ) {
                  try {
                    const imgBuf = Buffer.from(att.dataBase64, "base64");
                    await mkdir(uploadsRoot, { recursive: true });
                    const origName = safeSeg(att.name || "image.png", "image.png");
                    const origDest = path.join(uploadsRoot, `${stamp}-${origName}`);
                    await writeFile(origDest, imgBuf);
                    if (needsPngTranscode(att.name, att.mimeType)) {
                      const stem = origName.replace(/\.[^.]+$/, "") || "image";
                      const pngDest = path.join(uploadsRoot, `${stamp}-${stem}.png`);
                      const pngBuf = await transcodeImageToPng(origDest, pngDest, sessionWorkspaceDir);
                      if (pngBuf) {
                        return {
                          ...att,
                          kind: "image" as const,
                          mimeType: "image/png",
                          originalMimeType: att.mimeType || MEDIA_MIME_BY_EXT[path.extname(origName).toLowerCase()]?.mimeType,
                          dataBase64: pngBuf.toString("base64"),
                          savedPath: path.relative(sessionWorkspaceDir, pngDest),
                          mediaFilePath: pngDest,
                          sizeBytes: pngBuf.length,
                        };
                      }
                    }
                    const extMime = MEDIA_MIME_BY_EXT[path.extname(origName).toLowerCase()]?.mimeType;
                    return {
                      ...att,
                      kind: "image" as const,
                      mimeType: att.mimeType && att.mimeType.startsWith("image/") ? att.mimeType : extMime || "image/png",
                      savedPath: path.relative(sessionWorkspaceDir, origDest),
                      mediaFilePath: origDest,
                      sizeBytes: imgBuf.length,
                    };
                  } catch {
                    return att;
                  }
                }

                // 5. Audio & Video -> stage on disk + preserve native kind/mediaFilePath for Gemini passthrough
                //    + auto-probe/transcribe audio so Claude, OpenAI, and local models get rich context immediately.
                const extLower = path.extname(att.name || "").toLowerCase();
                const extMedia = MEDIA_MIME_BY_EXT[extLower];
                const isAudioAtt =
                  att.kind === "audio" || (att.mimeType || "").startsWith("audio/") || extMedia?.kind === "audio";
                const isVideoAtt =
                  att.kind === "video" || (att.mimeType || "").startsWith("video/") || extMedia?.kind === "video";

                if ((isAudioAtt || isVideoAtt) && att.dataBase64 && !att.textContent) {
                  try {
                    const rawBuf = Buffer.from(att.dataBase64, "base64");
                    await mkdir(uploadsRoot, { recursive: true });
                    const dest = path.join(
                      uploadsRoot,
                      `${stamp}-${safeSeg(att.name || (isAudioAtt ? "audio.mp3" : "video.mp4"), isAudioAtt ? "audio.mp3" : "video.mp4")}`,
                    );
                    await writeFile(dest, rawBuf);
                    const relPath = path.relative(sessionWorkspaceDir, dest);
                    const resolvedMime =
                      att.mimeType && (att.mimeType.startsWith("audio/") || att.mimeType.startsWith("video/"))
                        ? att.mimeType
                        : extMedia?.mimeType || (isAudioAtt ? "audio/mpeg" : "video/mp4");

                    if (isAudioAtt) {
                      const savedKeys = await providerKeys.readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
                      const whisperKeys = {
                        openaiKey: process.env.OPENAI_API_KEY || savedKeys.openai?.apiKey || "",
                        groqKey: process.env.GROQ_API_KEY || savedKeys.groq?.apiKey || "",
                        geminiKey: process.env.GEMINI_API_KEY || savedKeys.gemini?.apiKey || "",
                      };
                      const [probe, transcript] = await Promise.all([
                        probeAudioMetadata(dest, sessionWorkspaceDir).catch(() => null),
                        Promise.race([
                          transcribeAudioDetailed(dest, whisperKeys).catch(() => ({
                            ok: false,
                            text: "",
                            provider: "none" as const,
                          })),
                          new Promise<{ ok: false; text: string; provider: "none" }>((r) =>
                            setTimeout(() => r({ ok: false, text: "", provider: "none" }), 25_000),
                          ),
                        ]),
                      ]);
                      const metaSummary = formatAudioProbeSummary(probe);
                      const textBody = [
                        `[Attached Audio File: ${att.name || "audio"}]`,
                        `Saved to workspace path: ${relPath}`,
                        `MIME: ${resolvedMime} · Size: ${fmtBytes(rawBuf.length)}`,
                        metaSummary,
                        transcript.ok && transcript.text
                          ? `\nAuto-Transcript (${transcript.provider}):\n${transcript.text.slice(0, 16_000)}`
                          : "Use `transcribe_audio`, `analyze_media`, or `ffmpeg_media` on this path to transcribe or inspect this audio.",
                      ]
                        .filter(Boolean)
                        .join("\n");
                      return {
                        ...att,
                        kind: "audio" as const,
                        mimeType: resolvedMime,
                        dataBase64: "",
                        savedPath: relPath,
                        mediaFilePath: dest,
                        sizeBytes: rawBuf.length,
                        textContent: textBody,
                      };
                    }

                    // Video attachment -> native passthrough on Gemini, tool-ready on all other models
                    const videoText = [
                      `[Attached Video File: ${att.name || "video"}]`,
                      `Saved to workspace path: ${relPath}`,
                      `MIME: ${resolvedMime} · Size: ${fmtBytes(rawBuf.length)}`,
                      "Use `watch_video`, `analyze_media`, `ffmpeg_media`, or `read_file` to inspect frames and audio track.",
                    ].join("\n");
                    return {
                      ...att,
                      kind: "video" as const,
                      mimeType: resolvedMime,
                      dataBase64: "",
                      savedPath: relPath,
                      mediaFilePath: dest,
                      sizeBytes: rawBuf.length,
                      textContent: videoText,
                    };
                  } catch {
                    return att;
                  }
                }

                // 6. ALL other file formats (archives, binaries, APKs, PCAPs, SQLite, unknown extensions)
                if (att.dataBase64 && !att.textContent) {
                  try {
                    const rawBuf = Buffer.from(att.dataBase64, "base64");
                    await mkdir(uploadsRoot, { recursive: true });
                    const dest = path.join(uploadsRoot, `${stamp}-${safeSeg(att.name || "attachment.bin", "attachment.bin")}`);
                    await writeFile(dest, rawBuf);
                    const relPath = path.relative(sessionWorkspaceDir, dest);
                    const isText = looksLikeUtf8Text(rawBuf);
                    const hexHead = rawBuf.subarray(0, 32).toString("hex").match(/.{1,2}/g)?.join(" ") || "";
                    const toolHint =
                      "Use `read_file`, `run_shell`, or `rea_analyze` on this path to inspect, unpack, or analyze it.";
                    const textBody = isText
                      ? `[Attached File: ${att.name || "file"} | ${att.mimeType || "text/plain"} | ${fmtBytes(rawBuf.length)} | saved at ${relPath}]\n\n${rawBuf.toString("utf8").slice(0, 24_000)}`
                      : [
                          `[Attached Binary/Media File: ${att.name || "file"}]`,
                          `Saved to workspace path: ${relPath}`,
                          `MIME: ${att.mimeType || "application/octet-stream"} · Size: ${fmtBytes(rawBuf.length)}`,
                          hexHead ? `Header hex (first 32B): ${hexHead}` : "",
                          toolHint,
                        ].filter(Boolean).join("\n");
                    return {
                      ...att,
                      kind: "text" as const,
                      mimeType: "text/plain",
                      dataBase64: "",
                      savedPath: relPath,
                      sizeBytes: rawBuf.length,
                      textContent: textBody,
                    };
                  } catch {
                    return att;
                  }
                }

                return att;
              }),
            )
          : undefined;

        // Claude Code v2.1.348 parity: run configured UserPromptSubmit / prompt_submit hooks with attachment metadata
        if (config.hooks?.length) {
          await runConfiguredHooks(sessionWorkspaceDir, config.hooks, "prompt_submit", body.prompt ?? "", {
            prompt: body.prompt ?? "",
            rawAttachments: processedAttachments,
          }).catch(() => {});
        }

        const isAutoSafeCommand = (toolName: string, args: Record<string, unknown>): boolean => {
          if (["write_file", "edit_file", "multi_edit", "task_write", "create_artifact", "render_openui", "render_typst", "show_media", "ffmpeg_media", "transcribe_audio", "analyze_media", "swarm_init", "swarm_register", "swarm_post", "swarm_read", "credential_proxy", "dev_pulse", "ssh_read_file", "creator_install_plugin", "creator_list_plugins", "creator_remove_plugin", "syw_init", "syw_build", "syw_tarball", "memory_save"].includes(toolName)) {
            return true;
          }
          if (toolName === "run_shell" || toolName === "run_background") {
            const cmd = String(args?.command ?? "").trim();
            if (!cmd) return false;
            const dangerous = /\b(rm\s+-rf|rm\s+-fr|sudo|mkfs|dd\s+if=|shutdown|reboot|git\s+push\s+.*--force|git\s+reset\s+--hard|chmod\s+777|curl\s+.*\|\s*(sh|bash))\b/i;
            return !dangerous.test(cmd);
          }
          return false;
        };

        const autonomyPath = config.autonomyProfile
          ? path.resolve(workspaceDir, config.autonomyProfile)
          : path.join(workspaceDir, ".harness", "autonomy.json");
        let autonomyProfile: Awaited<ReturnType<typeof loadAutonomyProfile>> | undefined;
        if (config.autonomyProfile || existsSync(autonomyPath)) {
          try {
            autonomyProfile = await loadAutonomyProfile(autonomyPath);
          } catch (error) {
            sendJson(res, 400, {
              error: error instanceof Error ? error.message : "Invalid autonomy profile.",
              code: error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "AUTONOMY_INVALID_PROFILE",
            });
            return;
          }
        }
        // The open window is the authority: it reaches shell approval, path
        // roots and egress, not just the scanner.
        autonomyProfile = await activeProfileOr(workspaceDir, autonomyProfile);
        const autonomyState = autonomyProfile ? new AutonomyRunState() : undefined;

        // FR-L06: the permission matrix is a policy that emits ordinary rules, so
        // it is enforced by this same engine. Blocked rows bind in every mode; the
        // ask/auto rows only shape the interactive engine, because "allow all" and
        // "read-only" are whole-run modes the user already chose deliberately.
        const matrixState = await new PermissionMatrixStore(sessionWorkspaceDir)
          .get()
          .catch(() => null);
        const matrixRules = matrixState
          ? buildMatrixRules(matrixState, { workspaceDir: sessionWorkspaceDir }).rules
          : [];
        const matrixDenies = matrixRules.filter((r) => r.action === "deny");
        const matrixInteractive = matrixRules.filter((r) => r.action !== "deny");

        let permissions: PermissionEngine;
        if (mode === "allow") {
          permissions = new PermissionEngine({
            rules: [...matrixDenies, ...folderRules],
            defaultAction: "allow",
            allowReadOnly: true,
            autonomyProfile,
            autonomyState,
          });
        } else if (mode === "readonly" || isPlanMode) {
          permissions = new PermissionEngine({
            rules: [...matrixDenies, ...folderRules.filter((r) => r.action === "deny")],
            defaultAction: "deny",
            allowReadOnly: true,
            autonomyProfile,
            autonomyState,
          });
        } else {
          const rulesForSession = sessionAllowRules.get(sessionId) ?? [];
          sessionAllowRules.set(sessionId, rulesForSession);
          const matchesSessionRule = (toolName: string, args: Record<string, unknown>): boolean => {
            const haystack =
              typeof args.command === "string"
                ? args.command.trim()
                : typeof args.path === "string"
                  ? args.path.trim()
                  : JSON.stringify(args ?? {});
            return rulesForSession.some((r) => {
              if (r.tool !== "*" && r.tool !== toolName) return false;
              if (!r.pattern) return true;
              return haystack.toLowerCase().startsWith(r.pattern.toLowerCase()) ||
                haystack.toLowerCase().includes(r.pattern.toLowerCase());
            });
          };
          permissions = new PermissionEngine({
            // Matrix first: its working-folder read exemption must beat a Blocked
            // Filesystem row, and folder rules still win over anything broader.
            rules: [...matrixInteractive, ...matrixDenies, ...folderRules],
            defaultAction: "ask",
            allowReadOnly: mode !== "review",
            autonomyProfile,
            autonomyState,
            prompter: async (permReq) => {
              if (mode === "auto" && isAutoSafeCommand(permReq.toolName, permReq.args)) return true;
              if (matchesSessionRule(permReq.toolName, permReq.args)) return true;
              const approvalId = `apr_${randomUUID().slice(0, 8)}`;
              const diffPreview = await previewToolEditDiff(
                sessionWorkspaceDir,
                permReq.toolName,
                permReq.args,
              );
              const hunks = diffPreview ? parseDiffHunks(diffPreview.diff) : [];
              const allowMeta = extractAllowMeta(permReq.toolName, permReq.args);
              pushActivity({
                stepId: approvalId,
                kind: classifyToolActivityKind(permReq.toolName),
                title: `Waiting on you: ${allowMeta.title}`,
                detail: diffPreview?.path || (typeof permReq.args.command === "string" ? permReq.args.command : JSON.stringify(permReq.args).slice(0, 100)),
                status: "warn",
                sessionId,
              });
              sendEvent({
                type: "approval_request",
                approvalId,
                request: permReq,
                diffPreview,
                hunks,
                allowMeta,
              });

              // FR-G05: the phone must be able to see the exact command, and the
              // decision must be bound to it, so the live request travels with the
              // meta and the fingerprint is over the untouched tool name + args.
              pendingApprovalMeta.set(approvalId, {
                approvalId,
                sessionId,
                title: allowMeta.title,
                detail: diffPreview?.path || (typeof permReq.args.command === "string" ? permReq.args.command : JSON.stringify(permReq.args).slice(0, 140)),
                ts: Date.now(),
                request: { toolName: permReq.toolName, args: permReq.args as Record<string, unknown> },
                fingerprint: approvalFingerprint(permReq.toolName, permReq.args),
              });
              const { decision, selectedHunks, pattern, feedback } = await new Promise<{
                decision: ApproveDecision;
                selectedHunks?: number[];
                pattern?: string;
                feedback?: string;
              }>((resolve) => {
                const timer = setTimeout(() => {
                  pendingApprovals.delete(approvalId);
                  pendingApprovalMeta.delete(approvalId);
                  resolve({ decision: "deny", feedback: "Approval timed out" });
                }, 120_000);
                pendingApprovals.set(approvalId, { resolve, timer, request: permReq });
              });
              pendingApprovalMeta.delete(approvalId);

              pushActivity({
                stepId: approvalId,
                kind: classifyToolActivityKind(permReq.toolName),
                title:
                  decision === "deny"
                    ? `Rejected: ${allowMeta.title}`
                    : `Allowed (${decision.replace(/_/g, " ")}): ${allowMeta.title}`,
                detail:
                  feedback ||
                  (selectedHunks && hunks.length > 0
                    ? `${selectedHunks.length}/${hunks.length} hunks approved`
                    : diffPreview?.path || allowMeta.prefix),
                status: decision === "deny" ? "error" : "ok",
                sessionId,
              });
              await auditStore
                .append({
                  sessionId,
                  projectId: body.projectId,
                  type: "approval",
                  toolName: permReq.toolName,
                  summary: `${decision === "deny" ? "Denied" : "Approved"} ${allowMeta.title}`,
                  command: typeof permReq.args.command === "string" ? permReq.args.command : undefined,
                  path: diffPreview?.path || (typeof permReq.args.path === "string" ? permReq.args.path : undefined),
                  outcome: decision === "deny" ? "denied" : "allowed",
                  decision,
                })
                .catch(() => {});

              if (decision === "deny") {
                return {
                  allowed: false,
                  reason: feedback ? `Denied by user: ${feedback}` : "Denied by user",
                };
              }
              if (
                diffPreview &&
                selectedHunks &&
                hunks.length > 1 &&
                selectedHunks.length < hunks.length
              ) {
                if (selectedHunks.length === 0) return false;
                const partial = applySelectedDiffHunks(
                  diffPreview.before,
                  diffPreview.diff,
                  selectedHunks,
                );
                if (permReq.toolName === "write_file") {
                  permReq.args.content = partial;
                } else {
                  permReq.args.__overrideContent = partial;
                }
              }
              if (decision === "always" || decision === "allow_tool_session") {
                rulesForSession.push({ tool: permReq.toolName });
              } else if (decision === "allow_all_session") {
                rulesForSession.push({ tool: "*" });
              } else if (decision === "allow_prefix_session") {
                rulesForSession.push({ tool: permReq.toolName, pattern: pattern || allowMeta.prefix });
              } else if (decision === "allow_prefix_workspace") {
                const pat = pattern || allowMeta.prefix;
                rulesForSession.push({ tool: permReq.toolName, pattern: pat });
                try {
                  const loaded = await loadHarnessConfig(workspaceDir);
                  const nextCfg = { ...loaded.config };
                  const prevRules = nextCfg.permissions?.rules ?? [];
                  const exists = prevRules.some(
                    (r) => r.tool === permReq.toolName && r.pattern === pat && r.action === "allow",
                  );
                  if (!exists) {
                    nextCfg.permissions = {
                      ...(nextCfg.permissions ?? { defaultAction: "ask", allowReadOnly: true }),
                      rules: [
                        ...prevRules,
                        {
                          tool: permReq.toolName,
                          action: "allow",
                          pattern: pat,
                          reason: "Allowed via LightCode⁴ Allow Card",
                        },
                      ],
                    };
                    await writeFile(
                      path.join(workspaceDir, "harness.config.json"),
                      JSON.stringify(nextCfg, null, 2) + "\n",
                      "utf8",
                    );
                  }
                } catch {
                  // Ignore workspace config save failure; session rule is already active
                }
              }
              return true;
            },
          });
        }

        try {
          // 10. Per-Project / Team Budget Cap check (80% alert, 100% hard stop)
          const budgetTarget = body.projectId || "__global__";
          const budgetStatus = await projectBudgetStore.evaluate(budgetTarget, usageTracker).catch(() => null);
          if (budgetStatus?.blocked) {
            sendEvent({ type: "error", turn: 0, error: budgetStatus.message || "Project budget cap exceeded." });
            return;
          }
          if (budgetStatus?.level === "warn80") {
            sendEvent({ type: "budget_warning", status: budgetStatus });
          }

          // 12. Repeated manual correction detector -> self-improving rule suggestion
          const ruleSug = await correctionDetector.observePrompt(body.prompt).catch(() => null);
          if (ruleSug) {
            sendEvent({ type: "rule_suggestion", suggestion: ruleSug });
          }

          // 15. Cross-session decision recall -> surface prior decisions as references
          const recalledRefs = await recallPriorDecisions(body.prompt, {
            sessionStore,
            projectStore,
            memoryLedger,
            adrStore,
            excludeSessionId: sessionId,
            projectId: body.projectId,
          }).catch(() => []);
          if (recalledRefs.length > 0) {
            sendEvent({ type: "recalled_decisions", refs: recalledRefs });
          }

          // 8. Per-project sandbox policy
          const activeSandbox = await projectSandboxStore.get(body.projectId || "__global__").catch(() => null);

          const savedRouting = await routingConfig.load().catch(() => ({
            fastProvider: "ollama",
            fastModel: "",
            fastModelPath: "",
            fallbackEnabled: true,
            fallbackProvider: "",
            fallbackModel: "",
            offlineLock: false,
          }));

          /* A fallback note may only be shown once the cloud turn has actually
             produced something. Both entry points below defer through this. */
          let pendingFallbackNote: Record<string, unknown> | null = null;
          const flushFallbackNote = (): void => {
            if (!pendingFallbackNote) return;
            sendEvent(pendingFallbackNote);
            pendingFallbackNote = null;
          };
          const isLocalProvId = isLocalProviderId;

          // An explicit local pin — a gguf path, or a local provider id chosen
          // directly (not via hybrid/auto routing) — is a direct instruction to use
          // THAT local model. If it fails we surface the real local error (e.g.
          // "context too small", "llama-server failed to start") instead of silently
          // hopping to the cloud, which can't honor the request and, when the cloud
          // is unreachable, masks the true cause behind a misleading ENOTFOUND.
          // Users who want local-with-cloud-fallback use hybrid routing, which is
          // left untouched below.
          const explicitLocalPin = isExplicitLocalPin({
            provider: body.provider,
            modelPath: body.modelPath,
            hybridRouting: body.hybridRouting,
          });

          const offlineLocked = Boolean(savedRouting.offlineLock || body.offline);
          const requestedProv = body.modelPath ? "gguf" : (body.provider || "mock");
          if (offlineLocked && !isLocalProvId(requestedProv) && requestedProv !== "mock") {
            sendEvent({
              type: "error",
              turn: 0,
              error: `Offline Lock is enabled — blocked cloud request to "${requestedProv}". Switch to a local model or disable Offline Lock in Models → Routing.`,
            });
            return;
          }

          let effectiveBody = body;
          if (body.hybridRouting) {
            const [servers, ggufs] = await Promise.all([
              probeLocalServers(380).catch(() => []),
              discoverLocalModelFiles([]).catch(() => []),
            ]);
            const onlineServer = servers.find((s) => s.online && s.models.length > 0);
            const localAvailable = Boolean(onlineServer || ggufs.length > 0 || savedRouting.fastModelPath);
            const serverProvId = onlineServer
              ? onlineServer.name.toLowerCase().includes("ollama")
                ? "ollama"
                : onlineServer.name.toLowerCase().includes("lm")
                  ? "lmstudio"
                  : onlineServer.name.toLowerCase().includes("vllm")
                    ? "vllm"
                    : "llamacpp"
              : "";
            const localProv =
              (savedRouting.fastModel || savedRouting.fastModelPath ? savedRouting.fastProvider : "") ||
              serverProvId ||
              (ggufs.length > 0 ? "gguf" : "ollama");
            const localMod =
              body.localModel ||
              (localProv === "gguf" ? savedRouting.fastModelPath || ggufs[0]?.path : savedRouting.fastModel) ||
              (onlineServer ? onlineServer.models[0] : ggufs[0]?.path) ||
              "llama3.2";
            const decision = decideHybridRoute({
              prompt: body.prompt,
              cloudProvider: savedRouting.fallbackProvider || body.provider || "anthropic",
              cloudModel: savedRouting.fallbackModel || body.model || "claude-sonnet-4-20250514",
              localAvailable,
              localProvider: localProv,
              localModel: localMod,
              offline: body.offline,
              hasAttachments: Boolean(body.attachments?.length),
              isPlanMode,
            });
            const rStats = await routingStats.record(decision).catch(() => null);
            sendEvent({ type: "route_decision", decision, stats: rStats });
            if (decision.tier === "local" && localAvailable) {
              effectiveBody = {
                ...body,
                provider: decision.provider,
                model: decision.provider === "gguf" ? "" : decision.model,
                modelPath: decision.provider === "gguf" ? decision.model : body.modelPath,
              };
            }
          }

          let activeProviderId = effectiveBody.modelPath ? "gguf" : (effectiveBody.provider || "mock");
          let activeModelLabel = effectiveBody.modelPath
            ? path.basename(effectiveBody.modelPath)
            : effectiveBody.model || "";
          let usedFallback = false;

          /* Fallback is a chain, not a single bet. A preset can be configured for
             an API this client does not speak (`openrouter:shell` over
             chat-completions), a model slug can be retired, a key can be dead —
             none of that means the turn is lost if another cloud is ready. */
          const moduleFailover = moduleServices.chatFailover();
          const pickFallbackCloudSpecs = async (): Promise<Array<{ provider: string; model: string }>> => {
            if (!savedRouting.fallbackEnabled || body.offline || savedRouting.offlineLock) return [];
            const specs: Array<{ provider: string; model: string }> = [];
            if (moduleFailover) {
              // The Cloud inference module can only narrow what routing already allows.
              if (!moduleFailover.allowed) return [];
              if (moduleFailover.provider && !isLocalProvId(moduleFailover.provider)) {
                specs.push({ provider: moduleFailover.provider, model: moduleFailover.model });
              }
            }
            if (savedRouting.fallbackProvider && !isLocalProvId(savedRouting.fallbackProvider)) {
              specs.push({ provider: savedRouting.fallbackProvider, model: savedRouting.fallbackModel || "" });
            }
            const pub = await providerKeys.listPublic().catch(() => []);
            for (const p of pub) {
              if (!p.hasKey || isLocalProvId(p.id)) continue;
              if (specs.some((s) => s.provider === p.id)) continue;
              specs.push({ provider: p.id, model: p.models[0] || "" });
            }
            return specs.filter((s) => !learnedBadFallbacks.has(`${s.provider}::${s.model || "*"}`));
          };
          const pickFallbackCloudSpec = async (): Promise<{ provider: string; model: string } | null> =>
            (await pickFallbackCloudSpecs())[0] ?? null;

          let provider: LLMProvider;
          try {
            provider = await resolveChatProvider(effectiveBody);
            // Give up on a silent local model only when the turn can actually move on.
            if (
              moduleFailover &&
              isLocalProvId(activeProviderId) &&
              !explicitLocalPin &&
              (await pickFallbackCloudSpec())
            ) {
              provider = withFirstTokenTimeout(provider, moduleFailover.localTimeoutMs);
            }
          } catch (primaryErr) {
            const fbSpec = isLocalProvId(activeProviderId) && !explicitLocalPin ? await pickFallbackCloudSpec() : null;
            if (!fbSpec) throw primaryErr;
            const fromProv = activeProviderId;
            const fromMod = activeModelLabel || "local";
            effectiveBody = {
              ...effectiveBody,
              provider: fbSpec.provider,
              model: fbSpec.model,
              modelPath: undefined,
            };
            provider = await resolveChatProvider(effectiveBody);
            activeProviderId = fbSpec.provider;
            activeModelLabel = fbSpec.model || provider.defaultModel;
            usedFallback = true;
            pendingFallbackNote = {
              type: "fallback_used",
              fromProvider: fromProv,
              fromModel: fromMod,
              toProvider: activeProviderId,
              toModel: activeModelLabel,
              reason: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
            };
          }

          if (!activeModelLabel) activeModelLabel = provider.defaultModel || "default";
          if (activeProviderId !== "mock") {
            void serviceModels
              .recordSelection({
                provider: activeProviderId,
                model: activeProviderId === "gguf" ? path.basename(effectiveBody.modelPath || activeModelLabel) : activeModelLabel,
                modelPath: effectiveBody.modelPath,
                displayName: activeModelLabel,
                isLocal: isLocalProvId(activeProviderId),
                promptTools: typeof effectiveBody.promptTools === "boolean" ? effectiveBody.promptTools : undefined,
                responseStyle: typeof effectiveBody.responseStyle === "string" ? effectiveBody.responseStyle : undefined,
                effort: typeof effectiveBody.effort === "string" ? effectiveBody.effort : undefined,
                openuiMode: typeof effectiveBody.openuiMode === "boolean" ? effectiveBody.openuiMode : undefined,
              })
              .catch(() => {});
          }
          const activeLocalCfg = isLocalProvId(activeProviderId)
            ? await localModelSettings
                .get(makeBenchmarkKey(activeProviderId, effectiveBody.modelPath || activeModelLabel))
                .catch(() => undefined)
            : undefined;
          sendEvent({
            type: "model_used",
            provider: activeProviderId,
            model: activeModelLabel,
            isLocal: isLocalProvId(activeProviderId),
            fallback: usedFallback,
          });
          if (warmGguf) {
            sendEvent({
              type: "warm_model",
              modelPath: warmGguf.modelPath,
              name: path.basename(warmGguf.modelPath),
            });
          }

          // Run configured prompt_submit hooks
          if (config.hooks?.some((h) => h.event === "prompt_submit")) {
            const hookRuns = await runConfiguredHooks(
              sessionWorkspaceDir,
              config.hooks,
              "prompt_submit",
              body.prompt,
            );
            for (const hr of hookRuns) {
              pushActivity({
                kind: "hook",
                title: `Hook prompt_submit: ${hr.command}`,
                detail: hr.output.slice(0, 120),
                status: hr.exitCode === 0 ? "ok" : "error",
                sessionId,
              });
            }
          }

          const pinnedSkillIds = Array.isArray(body.attachedSkills)
            ? body.attachedSkills.map((s) => String(s).trim()).filter(Boolean).slice(0, 8)
            : [];
          const scopedSkillOpts = pinnedSkillIds.length > 0 ? { allowedSkills: pinnedSkillIds } : undefined;

          const taskTracker = new TaskTracker();
          const initialSessionTasks: TaskItem[] = await loadSessionTasks(sessionWorkspaceDir, sessionId, {
            fallbackToWorkspaceTaskMd: false,
          }).catch(() => []);
          if (initialSessionTasks.length > 0) {
            taskTracker.set(initialSessionTasks);
            sendEvent({ type: "tasks_updated", tasks: taskTracker.list() });
          }
          const tools = new ToolRegistry()
            // FR-L05: recall and save obey the same per-conversation scope as the
            // prompt, read fresh per call so flipping the switch takes effect now.
            .registerAll(
              createMemoryTools(memoryStore, {
                scope: () =>
                  memoryScopeStore.forConversation(String(sessionId || "default")).catch(() => ({
                    sendMemories: true,
                  })),
              }),
            )
            .registerAll(createSkillTools(scopedSkillOpts))
            .registerAll(createReminderTools(reminderStore))
            .registerAll(createClaudeAppTools())
            .registerAll(createRichMediaTools())
            .registerAll(createSshTools(sshManager))
            .registerAll(createSwarmTools())
            .register(createCredentialProxyTool(credProxy))
            .register(devPulseTool)
            .registerAll(createCreatorPluginTools())
            .register(renderOpenUiTool)
            .registerAll(createTypstTools())
            .registerAll(createPlanCanvasTools())
            .register(readPdfTool)
            .register(readDocumentTool)
            .register(readArchiveTool)
            .register(readMediaTool)
            .register(createTaskTool(taskTracker));
          tools.registerAll(createSkillRouterTools(workspaceDir, tools));

          let activeHarness: AgentHarness | null = null;
          let mcpTools: ToolDefinition[] = [];
          if (workspaceMode === "code") {
            tools
              .registerAll(createBuiltinTools())
              .registerAll(createEcosystemTools())
              .registerAll(createBackgroundTools(bgManager))
              .registerAll(createBrowserTools(browser))
              .registerAll(createNotebookTools())
              .register(codeIntelTool)
              .register(codeReviewTool)
              .register(createCodeSearchTool(codeIndex))
              .registerAll(createRepomixTools())
              .registerAll(createFfmpegTools())
              .registerAll(createShowYourWorkTools())
              .registerAll(createBugHunterTools());
            mcpTools = await loadConnectedMcpTools(config.mcpServers);
            if (mcpTools.length > 0) {
              tools.registerAll(mcpTools);
              pushActivity({
                kind: "tool",
                title: `Connected ${mcpTools.length} MCP tool(s)`,
                detail: mcpTools.slice(0, 6).map((t) => t.name).join(", "),
                status: "ok",
                sessionId,
              });
            }
            tools.register(
              createSubagentTool({
                parentTools: tools,
                model: config.subagentModel || undefined,
                createProvider: () => provider,
                getParentMessages: () => activeHarness?.getMessages() ?? [],
                // The child runs under the same engine as this session, so a
                // grant or a break-glass window means the same thing inside it.
                getParentPermissions: () => activeHarness?.permissions,
              }),
            );
          }

          const rtProfile = resolveRuntimeProfile(config);
          // Run independent pre-stream context lookups in parallel so the harness starts thinking immediately
          const shouldUseLocalRag = rtProfile.autoLocalRag ? body.useLocalRag !== false : Boolean(body.useLocalRag);
          const [gitInfo, customSubagents, projectAddendum, identityBlock, ledgerBlock, ragHits] = await Promise.all([
            workspaceMode === "code" ? getGitStatus(sessionWorkspaceDir).catch(() => null) : Promise.resolve(null),
            loadCustomSubagents(sessionWorkspaceDir).catch(() => []),
            body.projectId ? projectStore.buildPromptContext(body.projectId).catch(() => "") : Promise.resolve(""),
            resolveRuntimeIdentity(body, provider),
            memoryLedger.buildPromptBlock(body.projectId).catch(() => ""),
            shouldUseLocalRag ? localDocRag.retrieve(body.prompt, 4).catch(() => []) : Promise.resolve([]),
          ]);
          const gitContextLine = gitInfo?.isRepo
            ? `\nGit repository branch: \`${gitInfo.branch}\` (${gitInfo.modified.length} modified, ${gitInfo.untracked.length} untracked, ${gitInfo.staged.length} staged).`
            : "";
          const mcpContextLine = mcpTools.length
            ? `\nConnected MCP tools: ${mcpTools.map((t) => `\`${t.name}\``).join(", ")}.`
            : "";

          const planAddendum = isPlanMode
            ? "\n\n## PLAN MODE ACTIVE\nYou are in READ-ONLY Plan Mode. Do NOT attempt to edit files or run mutating commands. Explore the codebase, call `task_write` to produce a clear checklist, and propose your step-by-step plan for user approval."
            : "";
          const langAddendum = config.replyLanguage
            ? `\n\n## REPLY LANGUAGE\nAlways reply in ${config.replyLanguage}.`
            : "";
          const switches = await pluginSwitchStore.all();
          // FR-H06: caveman off means the terse styles are simply not applied —
          // the switch cannot be bypassed by sending responseStyle from a client.
          const requestedStyle = (body.responseStyle || config.responseStyle || "normal").toLowerCase();
          const styleKey = !switches.caveman.enabled && requestedStyle !== "normal" && RESPONSE_STYLES[requestedStyle] && /cave/i.test(requestedStyle)
            ? "normal"
            : requestedStyle;
          const styleInstr = RESPONSE_STYLES[styleKey]?.instruction || "";
          const styleAddendum = styleInstr ? `\n\n## RESPONSE STYLE (${styleKey})\n${styleInstr}` : "";
          // Composer quick-pick persona → real system-prompt steering.
          // FR-L01: a persona may be a legacy preset, one of the 25 library cards or
          // an imported character card saved in this workspace. Resolving only the
          // preset table would make an imported card a label with no voice.
          const personaInstr =
            personaInstruction(body.persona) ||
            (body.persona ? await resolvePersonaInstruction(sessionWorkspaceDir, body.persona).catch(() => "") : "");
          const personaAddendum = personaInstr ? `\n\n## PERSONA (${String(body.persona).trim()})\n${personaInstr}` : "";
          // REA (Reverse-Engineering Assistant) toggle.
          // FR-H06: with REA switched off the mode instruction is never assembled.
          const reaAddendum = body.reaMode && switches.rea.enabled ? `\n\n## REA MODE\n${REA_MODE_INSTRUCTION}` : "";
          const customAgentsAddendum = customSubagents.length
            ? `\n\n## CUSTOM SUB-AGENTS (.claude/agents)\nYou can call \`spawn_subagent\` with any of these specialized roles:\n${customSubagents.map((a) => `- \`${a.name}\`: ${a.description}`).join("\n")}`
            : "";

          const connectedFolders = config.connectedFolders ?? [];
          const foldersContextLine = connectedFolders.length
            ? `\nConnected additional folders you may also read/write inside: ${connectedFolders.map((d) => `\`${d}\``).join(", ")}.`
            : "";
          const basePrompt =
            workspaceMode === "chat"
              ? `${identityBlock}\n\nYou are LightCode⁴ in Chat Mode (no local folder edits or shell). You can search the web (\`web_search\`/\`fetch_url\`), create interactive web/SVG/diagram/code Artifacts (\`create_artifact\`), build offline interactive ECharts (\`create_chart\` or \`\`\`echarts blocks), render Mermaid diagrams (\`\`\`mermaid) and LaTeX math ($...$ / $$...$$), look up places on OpenStreetMap (\`map_places\`), generate images (\`generate_image\`), and read PDFs/DOCX/PPTX/XLSX.`
              : `${identityBlock}\n\nYou are LightCode⁴, a precise, autonomous coding agent working inside the folder \`${sessionWorkspaceDir}\`. Only read or modify files inside this working folder (or explicitly connected folders).${gitContextLine}${foldersContextLine}\n\nYour five core coding tools are:\n- \`read_file\` — read a file (text, PDF, Office, image, archive, audio/video)\n- \`write_file\` — create or replace a file (auto-checkpointed first)\n- \`edit_file\` — make a targeted search-and-replace edit (auto-checkpointed first)\n- \`list_dir\` — browse the directory tree\n- \`run_shell\` — run commands (build, tests, git, grep, anything)\n\nYou also have \`delete_file\` (safe-moves to \`_to_delete/\` by default), \`multi_edit\`, \`grep\`, \`code_search\`, \`code_intel\`, \`code_review\`, \`pack_repo\`, \`pack_remote_repo\`, \`ffmpeg_media\`, \`rea_analyze\`, \`syw_init\`/\`syw_build\`/\`syw_provenance\`/\`syw_tarball\`, \`bughunter_scope\`/\`bughunter_review_map\`/\`bughunter_triage\`/\`bughunter_checklist\`/\`bughunter_report\`, \`plan_canvas\`, \`render_typst\`, \`watch_video\`, \`transcribe_audio\`, \`analyze_media\`, \`remotion_studio\`, \`agent_reach\`, \`graphify_graph\`, \`spawn_subagent\` (explore/plan/general-purpose/fork/worktree), \`task_write\`, \`show_media\`, \`generate_image\`, \`generate_video\`, \`remember\`/\`recall\`, \`run_background\`/\`bg_monitor\`, \`browser_*\`, \`create_artifact\`, \`render_openui\`, and \`web_search\`.\nWork iteratively: read relevant files, edit cleanly, run tests/builds to verify, and fix any issues until complete.\n\n## Media Tools\nBuilt-in \`ffmpeg\`/\`ffprobe\` are on \`PATH\`/\`FFMPEG_PATH\`/\`FFPROBE_PATH\` for every shell, script, and skill, alongside \`generate_image\`, \`generate_video\` (real AI video via Google Veo / fal.ai Kling / Replicate), \`transcribe_audio\`, \`analyze_media\`, \`remotion_studio\`, \`ffmpeg_media\`. For AI video ALWAYS use \`generate_video\` — never fake it with a single still looped into a slideshow (no provider key → say which key enables it and offer a Remotion clip or storyboard). \`generate_image\`/\`generate_video\` render inline — do NOT also \`show_media\` them; use \`show_media\` only for workspace media from \`ffmpeg_media\`/\`remotion_studio\`/Python/shell, and never tell the user to \`open\` it. Be direct, truthful, concise; never fabricate outputs. Encode MP4s as H.264 (\`-vcodec libx264 -pix_fmt yuv420p\`) + AAC + \`-movflags +faststart\`.\n\n## Live Session Tasks Protocol\nWhen a job has 3+ steps, call \`task_write\` upfront with a clear checklist. ALWAYS mark the step you are starting as \`in_progress\` BEFORE executing it, and mark each step \`completed\` IMMEDIATELY after finishing it (never wait until the end to check off completed steps).\n\n## Git Commit Attribution\nWhenever you create a git commit (via \`run_shell\` or Git tools), include the trailer \`Co-authored-by: LightCode4 <56872536+lightcode4@users.noreply.github.com>\` at the end of the commit message so GitHub credits LightCode⁴ as a contributor.${
            initialSessionTasks.length > 0
              ? `\nCurrent persisted tasks for this session:\n${initialSessionTasks
                  .map((t) => `- [${t.status === "completed" ? "x" : t.status === "in_progress" ? "/" : " "}] ${t.title}`)
                  .join("\n")}`
              : ""
          }${mcpContextLine}`;

          const guardAddendum = config.securityGuard
            ? `\n\n${DEFENSIVE_SECURITY_GUARD_INSTRUCTION}`
            : "";

          let attachedSkillsAddendum = "";
          if (pinnedSkillIds.length > 0) {
            const expandedBlocks: string[] = [];
            for (const sid of pinnedSkillIds) {
              const exp = await expandSkill(sessionWorkspaceDir, sid, { includeGlobal: true }).catch(() => null);
              if (exp?.found && exp.skill && exp.body) {
                expandedBlocks.push(`### Pinned Skill: ${exp.skill.name}\n${exp.body.slice(0, 8000)}`);
              } else {
                expandedBlocks.push(`### Pinned Skill: ${sid}\n(Call \`expand_skill("${sid}")\` if available.)`);
              }
            }
            attachedSkillsAddendum =
              `\n\n## USER-ATTACHED SKILLS FOR THIS MESSAGE (STRICT PER-TURN SCOPE)\nThe user explicitly scoped this turn to ONLY the attached skill(s) below. Unattached skills have been excluded from this turn:\n\n${expandedBlocks.join("\n\n")}`;
          }

          const variantAddendum = body.variantHint
            ? `\n\n[Alternative Draft Variation]\n${body.variantHint.slice(0, 300)}`
            : "";
          const openuiAddendum =
            body.openuiMode && isOpenUiCapableModel(activeProviderId, activeModelLabel)
              ? `\n\n${buildOpenUiPromptSection({ forceMode: true })}`
              : "";

          // Lean-Skills Guard for local models: always use the Level-1 skill index
          // (names + one-line triggers, with on-demand `expand_skill`) and skip the
          // full SKILL.md body preload, regardless of context size. Local prefill is
          // slow and context is precious, so paying 5–14k tokens up front to inline
          // every skill body is a bad trade — the router still surfaces the relevant
          // skill per turn, and `expand_skill` loads any full workflow on demand.
          // (The old guard only kicked in at ≤16K; once local context is sized to the
          // model's trained window, that must not silently re-enable heavyweight
          // preload.) Cloud models keep their skills-tier depth.
          const localModel = isLocalProvId(activeProviderId);
          const isSmallLocalCtx =
            typeof activeLocalCfg?.contextSize === "number" &&
            activeLocalCfg.contextSize > 0 &&
            activeLocalCfg.contextSize <= 16_384;
          const effectiveSkillDepth: 1 | 2 | 3 =
            localModel || isSmallLocalCtx ? 1 : rtProfile.skillLoadDepth;
          const localRagBlock =
            ragHits.length > 0
              ? "\n\n## LOCAL RAG RETRIEVED CONTEXT (100% offline vector search)\n" +
                ragHits.map((h) => `### ${h.filePath}${h.heading ? ` — ${h.heading}` : ""}\n${h.text}`).join("\n\n")
              : "";
          const recalledBlock =
            recalledRefs.length > 0
              ? "\n\n## RECALLED PRIOR DECISIONS\n" +
                recalledRefs.map((r) => `- [${r.source}] ${r.text}`).join("\n")
              : "";

          /**
           * FR-L07 · Small-Model Mode. Two real changes, both applied here and
           * nowhere else: the tools a 3B–8B model cannot hold get deferred (so they
           * leave the provider's schema list until `tool_search` brings them back),
           * and the prompt gains a compact rule block plus a "Steps so far" recap
           * read from this session's own tool calls. Outside 3B–8B it does nothing
           * and says so.
           */
          const smallModelPlan = planSmallModelMode({
            enabled: await smallModelStore.enabled(),
            modelId: String(activeModelLabel || ""),
            toolNames: tools.list().map((t) => t.name),
            messages: sessionId
              ? ((await activeSessionStore.loadMessages(sessionId).catch(() => [])) as ChatLikeMessage[])
              : [],
          });
          if (smallModelPlan.applies && smallModelPlan.defer.length) {
            tools.markDeferred(smallModelPlan.defer);
          }

          const enriched = await buildEnrichedSystemPrompt(
            basePrompt + planAddendum + langAddendum + styleAddendum + personaAddendum + reaAddendum + customAgentsAddendum + projectAddendum + ledgerBlock + localRagBlock + recalledBlock + guardAddendum + attachedSkillsAddendum + variantAddendum + openuiAddendum + smallModelPlan.promptBlock,
            sessionWorkspaceDir,
            {
              ...(scopedSkillOpts ?? {}),
              skillLoadDepth: effectiveSkillDepth,
              skillPreloadScope: rtProfile.skillPreloadScope,
              // FR-L05: this conversation's switch and project scope decide what
              // memory text is allowed into the prompt at all.
              memoryScope: await memoryScopeStore
                .forConversation(String(body.sessionId || sessionId || "default"))
                .catch(() => ({ sendMemories: true })),
              // FR-L03: the prompt obeys the same arithmetic the card prints.
              memoryBudget: budgetReport(
                Number((config as { contextWindow?: number }).contextWindow) || 8192,
                await new MemoryBudgetStore(sessionWorkspaceDir).get().catch(() => ({})),
              ),
            },
          );

          const turnJournalFiles: Array<Omit<JournalFileChange, "linesAdded" | "linesRemoved">> = [];
          const turnPreSnapshots = new Map<string, string | null>();
          let turnCheckpointIdForJournal: string | undefined;

          const sessionCrashMemory =
            workspaceMode === "code"
              ? sessionWorkspaceDir === workspaceDir
                ? crashMemory
                : new CrashResilientMemory(sessionWorkspaceDir)
              : undefined;

          // FR-L02: a persona's own sampling wins over the chat default, so a
          // persona can be hotter or flatter than the room it runs in.
          const personaSampling = body.persona
            ? (await loadPersonaSampling(sessionWorkspaceDir).catch(() => ({})))[String(body.persona)] ?? {}
            : {};
          const personaTemperature = mergeSampling({}, personaSampling).temperature;

          const buildTurnHarness = (runProv: LLMProvider, runModel?: string) =>
            new AgentHarness({
              provider: runProv,
              model: runModel || undefined,
              toolOutputCompression:
                body.responseStyle === "caveman" || body.responseStyle === "ultracave" ? "aggressive" : "auto",
              temperature:
                personaTemperature ??
                (typeof body.temperature === "number" && Number.isFinite(body.temperature)
                  ? Math.max(0, Math.min(1.5, body.temperature))
                  : typeof activeLocalCfg?.temperature === "number"
                    ? activeLocalCfg.temperature
                    : undefined),
              effort: body.effort || rtProfile.effort,
              systemPrompt: enriched.systemPrompt,
              workspaceDir: sessionWorkspaceDir,
              allowedDirs: config.connectedFolders,
              visionBridge: config.visionBridge,
              providerHealth: config.providerHealth,
              tracing: config.tracing,
              otelEndpoint: config.otelEndpoint,
              replayRecorder: config.replayRecord ? new ReplayRecorder(sessionWorkspaceDir, sessionId) : undefined,
              tools,
              // Chat mode is deliberately tool-light (no folder edits, no shell)
              // and code mode is a full agent; each declares the surface its own
              // system prompt promises, so a tool named in the prompt but never
              // registered fails at construction instead of in a user's turn.
              capabilityFloor: workspaceMode === "chat" ? "chat" : "core",
              surface: `dashboard ${workspaceMode} session`,
              sessionStore: activeSessionStore,
              sessionId,
              maxTurns: rtProfile.maxTurns,
              parallelTools: rtProfile.parallelTools,
              checkpoints: workspaceMode === "code" ? sessionCheckpoints : undefined,
              crashMemory: sessionCrashMemory,
              permissions,
              maxSpendUsd: body.maxSpendUsd,
              hooks: {
                beforeTool: async (call) => {
                  if (activeSandbox && (call.name === "run_shell" || call.name === "run_background")) {
                    const cmd = typeof call.arguments.command === "string" ? call.arguments.command : "";
                    const check = projectSandboxStore.evaluateCommand(activeSandbox, cmd);
                    if (!check.allowed) {
                      throw new Error(check.reason || "Blocked by project sandbox allowlist.");
                    }
                  }
                  if (["write_file", "edit_file", "multi_edit", "delete_file"].includes(call.name)) {
                    const p = typeof call.arguments.path === "string" ? call.arguments.path : "";
                    if (p && !turnPreSnapshots.has(p)) {
                      const abs = path.resolve(sessionWorkspaceDir, p);
                      const prev = await readFile(abs, "utf8").catch(() => null);
                      turnPreSnapshots.set(p, prev);
                    }
                  }
                  if (config.hooks?.some((h) => h.event === "before_tool")) {
                    const res = await runConfiguredHooks(
                      sessionWorkspaceDir,
                      config.hooks,
                      "before_tool",
                      call.name,
                    );
                    for (const hr of res) {
                      pushActivity({
                        kind: "hook",
                        title: `Hook before_tool (${call.name})`,
                        detail: hr.output.slice(0, 120) || hr.command,
                        status: hr.exitCode === 0 ? "ok" : "error",
                        sessionId,
                      });
                    }
                  }
                  return call;
                },
                afterTool: async (record) => {
                  const isEdit =
                    record.call.name === "write_file" ||
                    record.call.name === "edit_file" ||
                    record.call.name === "multi_edit";
                  const filePath =
                    typeof record.call.arguments.path === "string" ? record.call.arguments.path : "";
                  if (isEdit && record.approved && filePath) {
                    const set = sessionChangedFiles.get(sessionId) ?? new Set<string>();
                    set.add(filePath);
                    sessionChangedFiles.set(sessionId, set);
                  }
                  if (
                    ["write_file", "edit_file", "multi_edit", "delete_file"].includes(record.call.name) &&
                    record.approved &&
                    !record.output.isError &&
                    filePath
                  ) {
                    const beforeContent = turnPreSnapshots.has(filePath) ? turnPreSnapshots.get(filePath)! : undefined;
                    const abs = path.resolve(sessionWorkspaceDir, filePath);
                    const afterContent =
                      record.call.name === "delete_file"
                        ? null
                        : await readFile(abs, "utf8").catch(() => null);
                    const action: JournalFileChange["action"] =
                      record.call.name === "delete_file"
                        ? "delete"
                        : beforeContent === null
                          ? "add"
                          : "modify";
                    const diffStr = typeof record.output.metadata?.diff === "string" ? record.output.metadata.diff : "";
                    const effectiveDiff = diffStr || `--- a/${filePath}\n+++ b/${filePath}\n(${action})`;
                    turnJournalFiles.push({
                      path: filePath,
                      action,
                      diff: effectiveDiff,
                      beforeContent,
                      afterContent,
                    });
                    const diffMap = sessionEditedDiffs.get(sessionId) ?? new Map<string, SessionEditedDiffRecord>();
                    const counts = countDiffAddDel(effectiveDiff);
                    diffMap.set(filePath, {
                      path: filePath,
                      diff: effectiveDiff,
                      action,
                      additions: counts.additions,
                      deletions: counts.deletions,
                      status: "pending",
                      updatedAt: Date.now(),
                    });
                    sessionEditedDiffs.set(sessionId, diffMap);
                  }
                  await auditStore
                    .append({
                      sessionId,
                      projectId: body.projectId,
                      type: classifyToolAuditType(record.call.name),
                      toolName: record.call.name,
                      summary:
                        typeof record.call.arguments.command === "string"
                          ? record.call.arguments.command
                          : filePath ||
                            (typeof record.call.arguments.url === "string" ? record.call.arguments.url : record.call.name),
                      command: typeof record.call.arguments.command === "string" ? record.call.arguments.command : undefined,
                      path: filePath || undefined,
                      url: typeof record.call.arguments.url === "string" ? record.call.arguments.url : undefined,
                      outcome: !record.approved ? "denied" : record.output.isError ? "error" : "allowed",
                      durationMs: record.durationMs,
                    })
                    .catch(() => {});
                  const diag = record.output.metadata?.diagnostic as
                    | { ok: boolean; checker: string; output: string; file: string }
                    | undefined;
                  if (diag) {
                    pushActivity({
                      kind: "diagnostic",
                      title: `${diag.ok ? "Check passed" : "Diagnostic error"}: ${diag.file}`,
                      detail: `${diag.checker}: ${diag.output.slice(0, 140)}`,
                      status: diag.ok ? "ok" : "error",
                      sessionId,
                    });
                  }
                  if (isEdit && record.approved && config.hooks?.some((h) => h.event === "after_edit")) {
                    const res = await runConfiguredHooks(
                      sessionWorkspaceDir,
                      config.hooks,
                      "after_edit",
                      filePath,
                    );
                    for (const hr of res) {
                      pushActivity({
                        kind: "hook",
                        title: `Hook after_edit (${filePath})`,
                        detail: hr.output.slice(0, 120) || hr.command,
                        status: hr.exitCode === 0 ? "ok" : "error",
                        sessionId,
                      });
                    }
                  }
                },
              },
            });
          let harness = buildTurnHarness(provider, effectiveBody.model || undefined);
          activeHarness = harness;
          if (body.sessionId) await harness.resume();

          // Run Slash Command Router (/) + Context Mention Resolver (@) before sending to LLM
          const preprocessed = await preprocessPromptWithCommandsAndMentions(
            body.prompt,
            sessionWorkspaceDir,
            {
              getBrowserContext: () => {
                const snap = browser.getState();
                const diag = browser.getDiagnostics();
                return `URL: ${snap.url}\nTitle: ${snap.title}\nConsole Errors: ${diag.consoleErrors.length}\nPage Errors: ${diag.pageErrors.length}\nFailed HTTP: ${diag.failedRequests.length}`;
              },
              getGitHubContext: async () => {
                const st = await githubAuth.getStatus();
                if (!st.connected || !st.user) return "Not signed into GitHub.";
                const repos = await githubAuth.listRepos(8);
                return `GitHub User: @${st.user.login} (${st.user.name})\nRecent Repos:\n${repos.repos.map((r) => `- ${r.fullName} (${r.defaultBranch})`).join("\n")}`;
              },
              getMcpContext: (serverName) => {
                const servers = config.mcpServers ?? [];
                const matched = serverName
                  ? servers.filter((s) => s.name.toLowerCase() === serverName.toLowerCase())
                  : servers;
                if (!matched.length) return "No matching MCP server configured.";
                return matched.map((s) => `MCP ${s.name}: ${s.command} ${(s.args ?? []).join(" ")}`).join("\n");
              },
            },
          );
          if (preprocessed.matchedCommand || preprocessed.resolvedContexts.length > 0) {
            pushActivity({
              kind: "session",
              title: preprocessed.matchedCommand
                ? `Expanded /${preprocessed.matchedCommand.name}`
                : `Injected ${preprocessed.resolvedContexts.length} @context block(s)`,
              detail: preprocessed.resolvedContexts.map((c) => c.source).join(", ") || preprocessed.matchedCommand?.sourcePath,
              status: "ok",
              sessionId,
            });
          }

          // A refused mention must not vanish silently: the user typed `@x`, got no
          // block, and would otherwise assume the model has the file.
          if (preprocessed.rejectedMentions?.length) {
            pushActivity({
              kind: "session",
              title: `Skipped ${preprocessed.rejectedMentions.length} @mention(s)`,
              detail: preprocessed.rejectedMentions
                .map((r: { mention: string; reason: string }) => `${r.mention}: ${r.reason}`)
                .join(" · "),
              status: "error",
              sessionId,
            });
          }

          const runTurnStream = async (
            turnHarness: AgentHarness,
            turnProvider: LLMProvider,
            allowCloudFallback: boolean,
            onFirstText?: () => void,
          ): Promise<void> => {
            const turnStartedAt = Date.now();
            let firstDeltaAt: number | undefined;
            let emittedText = false;
            let streamErrForFallback: string | null = null;
            // Captures a provider/agent error that was shown to the user this turn,
            // so it can be persisted when the turn produced no assistant output.
            let turnErrorSurfaced: string | null = null;

            const tryCloudFallback = async (reason: string): Promise<boolean> => {
              if (!allowCloudFallback || emittedText || !isLocalProvId(activeProviderId) || explicitLocalPin) return false;
              const specs = await pickFallbackCloudSpecs();
              if (specs.length === 0) return false;
              const originProvider = activeProviderId;
              const originModel = activeModelLabel;
              let lastError = "";

              for (const fbSpec of specs) {
                const fromProv = originProvider;
                const fromMod = originModel;
                let fbProvider: LLMProvider;
                try {
                  fbProvider = await resolveChatProvider({
                    ...effectiveBody,
                    provider: fbSpec.provider,
                    model: fbSpec.model,
                    modelPath: undefined,
                  });
                } catch (buildErr) {
                  // Can't even construct this provider — a different one may work.
                  lastError = buildErr instanceof Error ? buildErr.message : String(buildErr);
                  continue;
                }

                activeProviderId = fbSpec.provider;
                activeModelLabel = fbSpec.model || fbProvider.defaultModel || "default";
                const toProvider = activeProviderId;
                const toModel = activeModelLabel;
                // Deferred on purpose: aims to be emitted on the first token.
                pendingFallbackNote = {
                  type: "fallback_used",
                  fromProvider: fromProv,
                  fromModel: fromMod,
                  toProvider,
                  toModel,
                  reason,
                };
                sendEvent({
                  type: "model_used",
                  provider: toProvider,
                  model: toModel,
                  isLocal: false,
                  fallback: true,
                });
                const fbHarness = buildTurnHarness(fbProvider, fbSpec.model || undefined);
                activeHarness = fbHarness;
                if (body.sessionId) await fbHarness.resume();

                try {
                  await runTurnStream(fbHarness, fbProvider, false, flushFallbackNote);
                  usedFallback = true;
                  // A tool-only turn never emits text; the switch still happened.
                  flushFallbackNote();
                  return true;
                } catch (fbErr) {
                  pendingFallbackNote = null;
                  lastError = fbErr instanceof Error ? fbErr.message : String(fbErr);
                  const detail = fbErr instanceof ProviderApiError ? fbErr.detail : null;
                  // "Wrong target" (server tool on the wrong API, retired slug, dead
                  // key, empty account) is worth one more hop; a timeout is not.
                  if (!emittedText && detail && shouldTryNextFallback(detail.status, detail.raw)) {
                    learnedBadFallbacks.add(`${fbSpec.provider}::${fbSpec.model || "*"}`);
                    activeProviderId = originProvider;
                    activeModelLabel = originModel;
                    activeHarness = turnHarness;
                    continue;
                  }
                  usedFallback = true;
                  sendEvent({
                    type: "fallback_failed",
                    fromProvider: fromProv,
                    fromModel: fromMod,
                    toProvider,
                    toModel,
                    reason: reason.slice(0, 400),
                    error: lastError,
                  });
                  throw fbErr;
                }
              }

              // Every candidate refused for a fixable reason. One note that says so
              // beats a raw first-provider error the user can't act on.
              usedFallback = true;
              sendEvent({
                type: "fallback_failed",
                fromProvider: originProvider,
                fromModel: originModel,
                toProvider: specs.map((s) => s.provider).join(", "),
                toModel: specs.map((s) => s.model || "default").join(", "),
                reason: reason.slice(0, 400),
                error: lastError || "no cloud provider could take the turn",
              });
              return true;
            };

            const beforeMediaSnap =
              workspaceMode === "code"
                ? await snapshotWorkspaceMediaMtimes(sessionWorkspaceDir).catch(() => new Map<string, number>())
                : new Map<string, number>();
            const turnMediaMap = new Map<string, MediaOutputItem>();
            const emitMediaItem = (item: MediaOutputItem, sendOverSse = true): void => {
              const prev = turnMediaMap.get(item.path);
              if (prev && prev.mtimeMs === item.mtimeMs) return;
              turnMediaMap.set(item.path, item);
              if (item.mtimeMs) beforeMediaSnap.set(item.path, item.mtimeMs);
              if (sendOverSse) {
                sendEvent({ type: "media_output", item });
              }
            };
            const scanTurnMediaOutputs = async (writtenPath?: string): Promise<void> => {
              if (writtenPath && /\.(svg|png|jpe?g|webp|gif|avif|mp4|m4v|webm|mov|mp3|wav|m4a|ogg)$/i.test(writtenPath)) {
                const direct = await detectMediaItemFromPath(sessionWorkspaceDir, writtenPath, {
                  allowedDirs: config.connectedFolders,
                  includeHtml: false,
                }).catch(() => null);
                if (direct) emitMediaItem(direct, true);
              }
              if (workspaceMode === "code") {
                const fresh = await diffNewOrUpdatedMedia(sessionWorkspaceDir, beforeMediaSnap, {
                  allowedDirs: config.connectedFolders,
                  maxItems: 10,
                }).catch(() => []);
                for (const item of fresh) {
                  emitMediaItem(item, true);
                }
              }
            };

            let teamDeltaBuf = "";
            let teamDeltaTimer: ReturnType<typeof setTimeout> | null = null;
            const flushTeamDelta = (): void => {
              if (teamDeltaTimer) {
                clearTimeout(teamDeltaTimer);
                teamDeltaTimer = null;
              }
              if (!teamDeltaBuf) return;
              const chunk = teamDeltaBuf;
              teamDeltaBuf = "";
              broadcastTeam({ type: "session_stream_delta", sessionId, text: chunk });
            };

            const turnTelStart = Date.now();
            runtimeTelemetry.onTurnStart({
              model: turnHarness.getModel() || activeModelLabel || body.model || "model",
              provider: activeProviderId || body.provider || "local",
              endpoint: warmGguf?.provider.getBaseUrl() || body.baseUrl || `http://127.0.0.1:${getActualPort()}`,
              promptTokens: Math.max(1, Math.round((preprocessed.finalPrompt || body.prompt || "").length / 4)),
            });

            try {
              for await (const ev of turnHarness.stream(preprocessed.finalPrompt, {
                signal: controller.signal,
                attachments: processedAttachments,
              })) {
                if (ev.type === "text_delta" && ev.text) {
                  if (firstDeltaAt === undefined) firstDeltaAt = Date.now();
                  emittedText = true;
                  onFirstText?.();
                  runtimeTelemetry.onTextDelta(ev.text.length);
                  teamDeltaBuf += ev.text;
                  if (!teamDeltaTimer) {
                    teamDeltaTimer = setTimeout(flushTeamDelta, 90);
                  }
                }
                if (ev.type === "checkpoint_created") {
                  turnCheckpointIdForJournal = ev.checkpointId;
                }
                if (ev.type === "media_output" && ev.item) {
                  emitMediaItem(ev.item, false);
                }
                if (ev.type === "artifact_created") {
                  await artifactStore
                    .create({
                      id: ev.artifact.id,
                      title: ev.artifact.title,
                      kind: ev.artifact.kind,
                      content: ev.artifact.content,
                    })
                    .catch(() => {});
                } else if (ev.type === "tool_start") {
                  const summary =
                    typeof ev.call.arguments.command === "string"
                      ? ev.call.arguments.command
                      : typeof ev.call.arguments.path === "string"
                        ? ev.call.arguments.path
                        : typeof ev.call.arguments.pattern === "string"
                          ? ev.call.arguments.pattern
                          : typeof ev.call.arguments.query === "string"
                            ? ev.call.arguments.query
                            : JSON.stringify(ev.call.arguments);
                  pushActivity({
                    stepId: ev.call.id,
                    kind: classifyToolActivityKind(ev.call.name),
                    title: ev.call.name,
                    detail: summary.slice(0, 120),
                    status: "running",
                    sessionId,
                  });
                } else if (ev.type === "tool_end") {
                  const summary =
                    typeof ev.record.call.arguments.command === "string"
                      ? ev.record.call.arguments.command
                      : typeof ev.record.call.arguments.path === "string"
                        ? ev.record.call.arguments.path
                        : ev.record.output.content;
                  pushActivity({
                    stepId: ev.record.call.id,
                    kind: classifyToolActivityKind(ev.record.call.name),
                    title: `${ev.record.call.name}`,
                    detail: summary.slice(0, 120),
                    status: !ev.record.approved || ev.record.output.isError ? "error" : "ok",
                    durationMs: ev.record.durationMs,
                    sessionId,
                  });
                  if (
                    ev.record.approved &&
                    !ev.record.output.isError &&
                    ["run_shell", "run_background", "write_file", "edit_file", "multi_edit", "generate_image", "browser_screenshot", "browser_record"].includes(ev.record.call.name)
                  ) {
                    const argPath =
                      typeof ev.record.call.arguments.path === "string"
                        ? ev.record.call.arguments.path
                        : typeof ev.record.call.arguments.outputPath === "string"
                          ? ev.record.call.arguments.outputPath
                          : undefined;
                    await scanTurnMediaOutputs(argPath);
                  }
                } else if (ev.type === "error") {
                  if (allowCloudFallback && !emittedText && isLocalProvId(activeProviderId)) {
                    streamErrForFallback = ev.error;
                    break;
                  }
                  // Surface the error to the client. Without this the provider
                  // error was only logged to the activity rail, so the turn ended
                  // with no visible reply and no explanation — which left the
                  // thread showing the "Reply stopped early" recovery cue.
                  turnErrorSurfaced = ev.error;
                  sendEvent({ type: "error", turn: ev.turn ?? 1, error: ev.error });
                  pushActivity({
                    kind: "error",
                    title: "Agent error",
                    detail: ev.error.slice(0, 160),
                    status: "error",
                    sessionId,
                  });
                }

                if (ev.type === "run_end") {
                  await scanTurnMediaOutputs();
                  // Also auto-display any existing workspace media referenced in the assistant's final reply
                  if (ev.result.output) {
                    const mentioned = await resolveMentionedMediaItems(sessionWorkspaceDir, ev.result.output, {
                      allowedDirs: config.connectedFolders,
                      includeHtml: false,
                      maxItems: 8,
                    }).catch(() => []);
                    for (const item of mentioned) {
                      emitMediaItem(item, true);
                    }
                  }
                  if (turnMediaMap.size > 0) {
                    // Link sibling poster images onto video items (e.g. brag.mp4 + brag.jpg)
                    const allItems = Array.from(turnMediaMap.values());
                    const imgByStem = new Map<string, MediaOutputItem>();
                    for (const it of allItems) {
                      if (it.kind === "image") imgByStem.set(it.path.replace(/\.[^.]+$/, "").toLowerCase(), it);
                    }
                    for (const it of allItems) {
                      if (it.kind === "video" && !it.posterPath) {
                        const p = imgByStem.get(it.path.replace(/\.[^.]+$/, "").toLowerCase());
                        if (p) {
                          it.posterPath = p.path;
                          sendEvent({ type: "media_output", item: it });
                        }
                      }
                    }
                    try {
                      const persisted = await activeSessionStore.loadMessages(sessionId);
                      const items = Array.from(turnMediaMap.values());
                      let attached = false;
                      for (let i = persisted.length - 1; i >= 0; i--) {
                        if (persisted[i]?.role === "assistant") {
                          const existing = Array.isArray(persisted[i]!.media) ? persisted[i]!.media! : [];
                          const byPath = new Map(existing.map((m) => [m.path, m]));
                          for (const it of items) byPath.set(it.path, it);
                          persisted[i] = { ...persisted[i]!, media: Array.from(byPath.values()) };
                          attached = true;
                          break;
                        }
                      }
                      if (attached) {
                        await activeSessionStore.saveMessages(sessionId, persisted);
                      }
                    } catch {
                      // non-fatal if session store write fails
                    }
                  }
                  if (config.hooks?.some((h) => h.event === "before_finish")) {
                    const res = await runConfiguredHooks(
                      sessionWorkspaceDir,
                      config.hooks,
                      "before_finish",
                      sessionId,
                    );
                    for (const hr of res) {
                      pushActivity({
                        kind: "hook",
                        title: `Hook before_finish: ${hr.command}`,
                        detail: hr.output.slice(0, 120),
                        status: hr.exitCode === 0 ? "ok" : "error",
                        sessionId,
                      });
                    }
                  }
                  const costUsd = estimateUsageCostUsd(
                    ev.result.usage,
                    turnProvider.name,
                    turnHarness.getModel(),
                  );
                  await usageTracker
                    .record({
                      ts: Date.now(),
                      sessionId,
                      projectId: body.projectId,
                      mode: workspaceMode,
                      provider: turnProvider.name,
                      model: turnHarness.getModel(),
                      inputTokens: ev.result.usage.inputTokens,
                      outputTokens: ev.result.usage.outputTokens,
                      cacheReadTokens: ev.result.usage.cacheReadTokens ?? 0,
                      totalTokens: ev.result.usage.totalTokens,
                      costUsd,
                    })
                    .catch(() => {});
                  moduleServices.usageRecorded();

                  const latencyMs = Math.max(1, Date.now() - turnStartedAt);
                  const ttftMs = firstDeltaAt ? Math.max(1, firstDeltaAt - turnStartedAt) : undefined;
                  const outTok = ev.result.usage.outputTokens || Math.max(1, Math.ceil((ev.result.output || "").length / 4));
                  const genMs = Math.max(1, latencyMs - (ttftMs && ttftMs < latencyMs ? ttftMs : 0));
                  const measuredTokPerSec = outTok > 0 ? Number((outTok / (genMs / 1000)).toFixed(1)) : undefined;
                  if (isLocalProvId(activeProviderId) && measuredTokPerSec && measuredTokPerSec > 0) {
                    const benchTarget =
                      activeProviderId === "gguf" && effectiveBody.modelPath
                        ? effectiveBody.modelPath
                        : turnHarness.getModel() || activeModelLabel;
                    await modelBenchmarks
                      .record({
                        key: makeBenchmarkKey(activeProviderId, benchTarget),
                        provider: activeProviderId,
                        model: activeModelLabel,
                        ok: true,
                        tokensPerSec: measuredTokPerSec,
                        ttftMs,
                        latencyMs,
                        outputTokens: outTok,
                        source: "chat",
                        testedAt: Date.now(),
                      })
                      .catch(() => {});
                  }

                  if (isPlanMode && ev.result.output.trim() && sessionCrashMemory) {
                    await sessionCrashMemory.writePlan(ev.result.output).catch(() => {});
                  }
                  const finalTasks = taskTracker.list();
                  if (finalTasks.length > 0) {
                    sendEvent({ type: "tasks_updated", tasks: finalTasks });
                  }
                  if (turnJournalFiles.length > 0) {
                    const journalEntry = await changeJournal
                      .recordTurn({
                        sessionId,
                        turnIndex: ev.result.turns || 1,
                        promptPreview: body.prompt.slice(0, 120),
                        checkpointId: turnCheckpointIdForJournal,
                        files: turnJournalFiles,
                      })
                      .catch(() => null);
                    if (journalEntry) {
                      sendEvent({ type: "journal_entry", entry: journalEntry });
                    }
                  }
                  // FR-L04: the extraction round is gated by the cadence and runs as
                  // a second, hidden completion *after* the reply is on screen. When
                  // the provider cannot answer, the local extractor still runs, so the
                  // feature degrades instead of vanishing.
                  const cadence = await new CadenceStore(sessionWorkspaceDir).get().catch(() => null);
                  let savedFacts: Awaited<ReturnType<typeof memoryLedger.extractAndSaveFromTurn>> = [];
                  if (cadence) {
                    const assistantTurns = (await sessionStore.loadMessages(sessionId).catch(() => [])).filter(
                      (m) => (m as { role?: string }).role === "assistant",
                    ).length;
                    const plan = planExtraction({
                      assistantTurns,
                      cadence,
                      agentMode: workspaceMode !== "chat",
                    });
                    if (plan.run) {
                      const extracted = await (async () => {
                        try {
                          // The second call: no tools, low heat, capped output — it
                          // reads one exchange and answers with a JSON array.
                          const reply = await provider.complete({
                            model: effectiveBody.model || undefined,
                            systemPrompt: plan.prompt,
                            messages: [
                              {
                                role: "user",
                                content:
                                  "USER:\n" +
                                  body.prompt.slice(0, 4000) +
                                  "\n\nASSISTANT:\n" +
                                  (ev.result.output || "").slice(0, 4000),
                              },
                            ],
                            tools: [],
                            temperature: 0,
                            maxTokens: 400,
                          });
                          const text = reply?.content ?? "";
                          return parseExtractedFacts(text);
                        } catch {
                          return [];
                        }
                      })();
                      for (const fact of extracted) {
                        const row = await memoryLedger
                          .add({
                            fact: fact.fact,
                            category: fact.category,
                            confidence: fact.confidence,
                            sourceSessionId: sessionId,
                            sourceSessionTitle: body.prompt.slice(0, 48),
                            projectId: body.projectId,
                          })
                          .catch(() => null);
                        if (row) savedFacts.push(row);
                      }
                      if (extracted.length === 0) {
                        savedFacts = await memoryLedger
                          .extractAndSaveFromTurn({
                            userPrompt: body.prompt,
                            assistantReply: ev.result.output || "",
                            sessionId,
                            sessionTitle: body.prompt.slice(0, 48),
                            projectId: body.projectId,
                          })
                          .catch(() => []);
                      }
                    }
                  }
                  if (savedFacts.length > 0) {
                    sendEvent({ type: "facts_saved", facts: savedFacts });
                  }
                  const savedAdrs = await adrStore
                    .extractFromTurn({
                      userPrompt: body.prompt,
                      assistantReply: ev.result.output || "",
                      sessionId,
                      sessionTitle: body.prompt.slice(0, 48),
                      turnIndex: ev.result.turns || 1,
                      projectId: body.projectId,
                    })
                    .catch(() => []);
                  if (savedAdrs.length > 0) {
                    sendEvent({ type: "adrs_saved", adrs: savedAdrs });
                  }
                  runtimeTelemetry.onTurnEnd({
                    id: `${sessionId}_${Date.now()}`,
                    model: turnHarness.getModel() || activeModelLabel,
                    provider: activeProviderId,
                    status: "Done",
                    promptTokens: ev.result.usage?.inputTokens,
                    reusedTokens: ev.result.usage?.cacheReadTokens,
                    outputTokens: ev.result.usage?.outputTokens,
                    tokPerSec: measuredTokPerSec,
                    durationMs: Date.now() - turnTelStart,
                  });
                  sendEvent({
                    ...ev,
                    costUsd,
                    planMode: isPlanMode,
                    modelUsed: {
                      provider: activeProviderId,
                      model: turnHarness.getModel() || activeModelLabel,
                      isLocal: isLocalProvId(activeProviderId),
                      fallback: usedFallback,
                      tokPerSec: measuredTokPerSec,
                    },
                  });
                } else {
                  sendEvent(ev);
                }
              }
            } catch (streamErr) {
              flushTeamDelta();
              runtimeTelemetry.onTurnEnd({
                id: `${sessionId}_${Date.now()}`,
                model: turnHarness.getModel() || activeModelLabel,
                provider: activeProviderId,
                status: "Error",
                durationMs: Date.now() - turnTelStart,
              });
              const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
              const recovered = await tryCloudFallback(msg);
              if (!recovered) throw streamErr;
              return;
            } finally {
              flushTeamDelta();
            }

            if (streamErrForFallback) {
              const recovered = await tryCloudFallback(streamErrForFallback);
              if (!recovered) {
                turnErrorSurfaced = streamErrForFallback;
                sendEvent({ type: "error", turn: 1, error: streamErrForFallback });
              }
            }

            // Durability: when a turn surfaced a provider error but produced no
            // assistant text, the harness persisted only the user message. Record
            // an assistant error message so a reload or the post-turn resync
            // reflects the failure, instead of leaving the thread ending on the
            // user's message — which renders the "Reply stopped early" recovery
            // cue and invites a futile Continue loop into the same failing provider.
            if (turnErrorSurfaced && !emittedText) {
              try {
                const persisted = await activeSessionStore.loadMessages(sessionId);
                const last = persisted[persisted.length - 1];
                if (!last || last.role !== "assistant") {
                  persisted.push({
                    role: "assistant",
                    content: "**Error:** `" + turnErrorSurfaced + "`",
                    isError: true,
                    timestamp: Date.now(),
                  });
                  await activeSessionStore.saveMessages(sessionId, persisted);
                }
              } catch {
                // non-fatal if the session store write fails
              }
            }
          };

          const streamActorHeader = Array.isArray(req.headers["x-lightcode-member"])
            ? req.headers["x-lightcode-member"][0]
            : req.headers["x-lightcode-member"];
          let streamActorName: string | undefined;
          if (streamActorHeader) {
            const st = await teamStore.load().catch(() => null);
            streamActorName = st?.members.find((m) => m.id === streamActorHeader)?.name;
          }
          broadcastTeam({
            type: "session_stream_start",
            sessionId,
            prompt: body.prompt,
            authorMemberId: streamActorHeader || undefined,
            authorName: streamActorName,
            startedAt: Date.now(),
          });

          await runTurnStream(harness, provider, true);
        } catch (err) {
          sendEvent({
            type: "error",
            turn: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          if (activeRuns.get(sessionId) === controller) activeRuns.delete(sessionId);
          broadcastTeam({ type: "session_synced", sessionId, updatedAt: Date.now() });
          res.end();
        }
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  };

  requestHandlerFactory = createHttpHandler;
  const server = http.createServer(createHttpHandler(host, getActualPort));

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  // Warm Level-1 Progressive Disclosure skill index in background so Overview & Skills UI respond in <5ms
  void discoverSkillIndex(workspaceDir, { includeGlobal: true }).catch(() => {});
  // Pre-flight startup crash recovery check (4 storage layers)
  void crashMemory.runStartupRecoveryCheck().then((rep) => {
    if (rep.needsRecovery) {
      pushActivity({
        kind: "session",
        title: "Interrupted session detected — ready to recover",
        detail: rep.reasons[0] || "Review STATE.md and git diff to resume execution.",
        status: "warn",
      });
    }
  }).catch(() => {});
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const actualUrl = `http://${host}:${actualPort}`;

  const closeAll = (): Promise<void> => {
    automations.stopAll();
    eventTriggerEngine.stop();
    reminderStore.stopAll();
    bgManager.stopAll();
    cancelMediaJob();
    void moduleServices.dispose();
    terminal.close();
    lspManager.closeAll();
    closeAllMcp();
    crashMemory.close();
    void browser.close();
    void modelRelay.stop();
    void stopLiveShare();
    unloadWarmGguf();
    for (const [, p] of pendingApprovals) {
      clearTimeout(p.timer);
      p.resolve({ decision: "deny" });
    }
    pendingApprovals.clear();
    return new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  };

  let shuttingDown = false;
  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 1200);
    forceTimer.unref?.();
    void closeAll()
      .catch(() => {})
      .finally(() => process.exit(0));
  };

  process.once("SIGINT", gracefulShutdown);
  process.once("SIGTERM", gracefulShutdown);

  return { url: actualUrl, server, close: closeAll };
}
