export * from "./types.ts";
export {
  AgentHarness,
  buildLightCodeIdentityPrompt,
  estimateUsageCostUsd,
  formatHostOs,
  type AgentHarnessOptions,
} from "./harness.ts";
export { ContextManager, estimateTokens, type ContextManagerOptions } from "./context.ts";
export {
  PermissionEngine,
  PermissionPresets,
  type ApprovalPrompter,
  type PermissionEngineOptions,
} from "./permissions.ts";
export {
  SessionStore,
  type SessionEntry,
  type SessionSummary,
  type SessionMetaRecord,
  type SessionSearchHit,
} from "./session.ts";
export {
  CrashResilientMemory,
  WorkspaceStateDb,
  CRASH_RESILIENT_SYSTEM_PROTOCOL,
  appendJsonlFsync,
  writeFileAtomic,
  readLastValidJsonlLines,
  renderStateMarkdown,
  parseStateMarkdown,
  renderTaskMarkdown,
  parseTaskMarkdown,
  type SessionLogEvent,
  type StateRunStatus,
  type DynamicStateData,
  type WorkspaceDbSessionRow,
  type WorkspaceDbMappingRow,
  type CrashRecoveryReport,
} from "./crash-memory.ts";
export {
  discoverAgentWorkspaces,
  hydrateWorkspaceContext,
  loadHydratedContextSummary,
  decodeClaudeProjectDir,
  isNoisyWorkspacePath,
  dismissImportPath,
  loadDismissedImportPaths,
  recordRecentWorkspace,
  type DiscoverySource,
  type DiscoveredWorkspace,
  type DiscoveryResult,
  type HydratedInstructionFile,
  type HydratedManifest,
  type RepoSymbolSummary,
  type ContextHydrationReport,
} from "./folder-import.ts";
export {
  BUILT_IN_MENTION_PROVIDERS,
  discoverSlashCommands,
  expandSlashCommand,
  resolveAtMentions,
  preprocessPromptWithCommandsAndMentions,
  type SlashCommandDef,
  type MentionProviderInfo,
  type ResolvedContextBlock,
  type PromptPreprocessResult,
  type MentionResolverHooks,
} from "./command-context.ts";
export {
  discoverSkillIndex,
  expandSkill,
  readSkillReferenceFile,
  runSkillScriptFile,
  createSkillTools,
  buildProgressiveSkillPromptSection,
  parseYamlHeaderOnly,
  lintSkillMetadata,
  type SkillIndexEntry,
  type ExpandedSkillResult,
  type SkillIndexSummary,
} from "./skills-loader.ts";
export {
  SKILL_SYSTEM_PROMPT,
  SKILL_ROUTING_RULES_PROMPT,
  buildSkillSystemPromptBlock,
  parseSkillRegistryYaml,
  loadSkillRegistry,
  saveSkillManifest,
  extractCoreObjectiveClause,
  buildSearchableSkillIndex,
  scoreSkillEntry,
  resolveDeclaredToolSchemas,
  recordCandidateSkill,
  listCandidateSkills,
  clearCandidateSkills,
  promoteCandidateToSkill,
  routeUserPrompt,
  createSkillRouterTools,
  type SkillToolDecl,
  type SkillManifest,
  type LoadedToolSchema,
  type SkillScoreBreakdown,
  type SkillRouteResult,
  type CandidateSkillEntry,
  type SearchableSkillEntry,
} from "./skill-router.ts";
export { ProjectStore, type HarnessProject } from "./projects.ts";
export {
  UsageTracker,
  type UsageRecord,
  type UsageBucket,
  type UsageSummary,
} from "./usage.ts";
export {
  LspClient,
  LspManager,
  getLspStatus,
  installLanguageServer,
  type LspDiagnostic,
  type LspLocation,
  type LspServerStatus,
} from "./lsp.ts";
export {
  GALLERY_SKILLS,
  GALLERY_CONNECTORS,
  SKILL_MARKETPLACE_CATEGORIES,
  installGallerySkill,
  createCustomSkill,
  uninstallGallerySkill,
  installGalleryConnector,
  uninstallGalleryConnector,
  type SkillMarketplaceCategory,
  type SkillCategoryMeta,
  type GallerySkillItem,
  type GalleryConnectorItem,
} from "./gallery.ts";
export {
  readZipEntries,
  readTarEntries,
  extractArchiveEntries,
  inspectArchiveBuffer,
  isArchivePath,
  isImagePath,
  detectImageMetadata,
  buildImageReadResult,
  isAudioVideoPath,
  inspectAudioVideoFile,
  extractDocxText,
  extractPptxText,
  extractXlsxText,
  extractOfficeDocument,
  isOfficeDocumentPath,
  readDocumentTool,
  readArchiveTool,
  readMediaTool,
} from "./tools/documents.ts";
export {
  createChartTool,
  mapPlacesTool,
  generateImageTool,
  uploadCloudFileTool,
  analyzeMediaTool,
  createRichMediaTools,
} from "./tools/media.ts";
export {
  CheckpointManager,
  computeUnifiedDiff,
  type CheckpointMetadata,
  type FileDiffEntry,
} from "./checkpoint.ts";
export {
  CONFIG_FILENAME,
  createDefaultConfig,
  loadHarnessConfig,
  writeDefaultConfig,
  configRulesToPermissionRules,
  type HarnessConfig,
  type HarnessConfigRule,
} from "./config.ts";
export { createSubagentTool, type SubagentToolOptions } from "./subagent.ts";
export {
  SwarmCoordinator,
  type SwarmWorkerSpec,
  type SwarmBoardMessage,
  type SwarmWorkerResult,
  type SwarmEvent,
  type SwarmCoordinatorOptions,
} from "./swarm.ts";
export {
  DEFAULT_ROLE_ASSIGNMENTS,
  MissionControlManager,
  buildAutonomyPermissions,
  type AutonomyPolicy,
  type LaunchMissionInput,
  type MissionControlDeps,
  type MissionControlEvent,
  type MissionLogEntry,
  type MissionRecord,
  type MissionRole,
  type MissionStatus,
  type RoleModelAssignment,
} from "./mission-control.ts";
export {
  MemoryStore,
  RESPONSE_STYLES,
  loadWorkspaceRules,
  loadWorkspaceSkills,
  loadCustomSubagents,
  createMemoryTools,
  buildEnrichedSystemPrompt,
  type SkillEntry,
  type RuleEntry,
  type MemoryItem,
  type CustomSubagentEntry,
} from "./customization.ts";
export {
  fetchMarketplaceCatalog,
  installMarketplacePlugin,
  type MarketplacePlugin,
} from "./marketplace.ts";
export {
  getGitStatus,
  getGitDiff,
  generateAiCommitMessage,
  gitCommit,
  gitListBranches,
  gitCreateBranch,
  gitSwitchBranch,
  gitListWorktrees,
  gitCreateWorktree,
  gitRemoveWorktree,
  gitCreatePr,
  reviewGitChanges,
  codeReviewTool,
  runWorkspaceCommand,
  type CodeReviewFinding,
  type CodeReviewReport,
  type ReviewSeverity,
  type GitCommitSummary,
  type GitStatusReport,
  type GitWorktreeEntry,
  type ShellRunResult,
} from "./git.ts";
export {
  TeamStore,
  getLocalLanAddresses,
  type TeamRole,
  type TeamMember,
  type TeamGroup,
  type TeamInvite,
  type TeamMessage,
  type TeamTask,
  type TeamStateData,
} from "./team.ts";
export {
  runDefensiveSecurityAudit,
  formatSecurityAuditMarkdown,
  detectDefensiveScanners,
  DEFENSIVE_SECURITY_GUARD_INSTRUCTION,
  type FindingSeverity,
  type SecurityFinding,
  type SecurityAuditReport,
  type DefensiveScannerInfo,
} from "./security-audit.ts";
export {
  SUPERPOWERS_SKILL_IDS,
  resolveExecutable,
  detectEcosystemIntegrations,
  installEcosystemIntegration,
  reaAnalyzeTool,
  remotionStudioTool,
  watchVideoTool,
  agentReachTool,
  graphifyGraphTool,
  createEcosystemTools,
  type EcosystemIntegrationId,
  type EcosystemIntegrationStatus,
} from "./integrations.ts";
export {
  ReminderStore,
  createReminderTools,
  type ScheduledReminder,
} from "./reminders.ts";
export {
  ArtifactStore,
  type ArtifactKind,
  type ArtifactVersion,
  type ArtifactComment,
  type StoredArtifact,
} from "./artifacts.ts";
export {
  GitHubAuthStore,
  GhWebLoginManager,
  PrWatcher,
  detectLocalGitHubAuth,
  findGhCliBinary,
  readGhCliToken,
  readGitCredentialHelper,
  type GitHubUserProfile,
  type GitHubRepoSummary,
  type GitHubAuthStatus,
  type LocalGitHubAuthCapabilities,
  type BrowserLoginSessionState,
  type WatchedPr,
  type PrNotification,
} from "./github.ts";
export {
  AutomationEngine,
  type AutomationTrigger,
  type AutomationAction,
  type AutomationJob,
  type AutomationRunRecord,
  type AutomationEngineOptions,
} from "./automation.ts";
export {
  CodebaseIndex,
  createCodeSearchTool,
  tokenizeCode,
  type CodeChunk,
  type CodeSearchHit,
} from "./rag.ts";
export { startAgentGateway, type AgentGatewayOptions } from "./gateway.ts";
export {
  fetchUrlTool,
  webSearchTool,
  deepResearchTool,
  runDeepResearch,
  createArtifactTool,
  createClaudeAppTools,
  type DeepResearchHit,
  type DeepResearchReport,
} from "./tools/web.ts";
export { McpStdioClient, type McpServerConfig } from "./mcp.ts";
export { ToolRegistry, validateArgs } from "./tools/registry.ts";
export {
  createBuiltinTools,
  readFileTool,
  writeFileTool,
  editFileTool,
  deleteFileTool,
  multiEditFileTool,
  listFilesTool,
  grepTool,
  shellTool,
  resolveSafePath,
  previewToolEditDiff,
  parseDiffHunks,
  applySelectedDiffHunks,
  type DiffHunkInfo,
} from "./tools/builtins.ts";
export {
  readPdfTool,
  extractPdfPages,
  parsePageRange,
  type ExtractedPdf,
} from "./tools/pdf.ts";
export {
  notebookReadTool,
  notebookEditTool,
  notebookRunTool,
  createNotebookTools,
} from "./tools/notebook.ts";
export {
  runPostEditDiagnostics,
  findSymbolLocations,
  codeIntelTool,
  runConfiguredHooks,
  type DiagnosticReport,
  type HookEventName,
  type ConfiguredHook,
} from "./diagnostics.ts";
export {
  TaskTracker,
  createTaskTool,
  type TaskItem,
  type TaskStatus,
} from "./tasks.ts";
export {
  BackgroundProcessManager,
  createBackgroundTools,
  type BackgroundProcessInfo,
} from "./bg-process.ts";
export { InteractiveTerminal, type TerminalListener } from "./terminal.ts";
export {
  BrowserController,
  createBrowserTools,
  type BrowserConsoleEntry,
  type BrowserDiagnostics,
  type BrowserNetworkError,
  type BrowserRecordingResult,
  type BrowserRecordingState,
  type BrowserStateSnapshot,
  type BrowserVerificationReport,
  type BrowserVerifyStep,
  type BrowserVerifyStepResult,
} from "./browser.ts";
export { MockProvider, type MockTurn, type MockHandler } from "./providers/mock.ts";
export { OpenAIProvider, type OpenAIProviderOptions } from "./providers/openai.ts";
export { AnthropicProvider, type AnthropicProviderOptions } from "./providers/anthropic.ts";
export { GeminiProvider, type GeminiProviderOptions } from "./providers/gemini.ts";
export {
  API_PROVIDER_PRESETS,
  ProviderKeyStore,
  type ApiProviderId,
  type ApiProviderPreset,
  type SavedProviderConfig,
  type ProviderPublicState,
} from "./providers/registry.ts";
export {
  OllamaProvider,
  LocalGgufProvider,
  LocalProviders,
  PromptToolCallingAdapter,
  buildPromptToolsInstruction,
  parsePromptToolCalls,
  discoverLocalModelFiles,
  probeLocalServers,
  type OllamaProviderOptions,
  type LocalGgufProviderOptions,
  type LocalModelEntry,
  type LocalServerStatus,
} from "./providers/local.ts";
export {
  CURATED_GGUF_MODELS,
  resolveCuratedOrUrl,
  downloadGgufModel,
  extractQuantization,
  resolveDefaultModelsDir,
  searchHuggingFaceGguf,
  listHuggingFaceRepoFiles,
  type CuratedGgufModel,
  type DownloadProgress,
  type DownloadGgufOptions,
  type HfModelSummary,
  type HfGgufFile,
} from "./providers/downloader.ts";
export {
  MemoryLedgerStore,
  ChangeJournalStore,
  PermissionAuditStore,
  PlaybookStore,
  RoutingStatsStore,
  decideHybridRoute,
  classifyToolAuditType,
  extractFactCandidates,
  extractPlaybookVariables,
  renderPlaybookTemplate,
  searchCrossChatGrouped,
  countDiffLines,
  type MemoryFact,
  type JournalFileChange,
  type JournalEntry,
  type AuditEntry,
  type AuditEntryType,
  type AuditOutcome,
  type SavedPlaybook,
  type HybridRouteDecision,
  type RoutingStats,
  type CrossChatHit,
  type CrossChatProjectGroup,
  type KnowledgeRollupResult,
} from "./intelligence-stores.ts";
