import type { SensitiveGrantKind } from "./filesystem-policy.ts";

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface FolderAttachmentFile {
  relativePath: string;
  mimeType: string;
  dataBase64?: string;
  textContent?: string;
  sizeBytes?: number;
}

export interface ImageAttachment {
  /** "image" | "pdf" | "text" | "audio" | "video" | "file" | "folder" (defaults to "image" when omitted for backwards compatibility). */
  kind?: "image" | "pdf" | "text" | "audio" | "video" | "file" | "folder";
  mimeType: string;
  dataBase64: string;
  /** Plain UTF-8 text when attaching text/code/extracted files directly. */
  textContent?: string;
  name?: string;
  /** Workspace-relative path where a staged binary/media/folder attachment was saved. */
  savedPath?: string;
  /** Absolute local path of a staged media file (used for Gemini native audio/video passthrough & Files API). */
  mediaFilePath?: string;
  /** Original MIME type before auto-transcoding (e.g. image/heic -> image/png). */
  originalMimeType?: string;
  /** Original byte length of the attached file or folder. */
  sizeBytes?: number;
  /** Files included when attaching a whole folder. */
  folderFiles?: FolderAttachmentFile[];
}

export interface MediaOutputItem {
  id: string;
  kind: "image" | "video" | "audio" | "html";
  /** Workspace-relative path (or path inside an approved connected folder). */
  path: string;
  title: string;
  mimeType: string;
  sizeBytes?: number;
  mtimeMs?: number;
  /** Optional sibling poster/thumbnail workspace path for video previews. */
  posterPath?: string;
}

export interface Message {
  role: Role;
  content: string;
  attachments?: ImageAttachment[];
  media?: MediaOutputItem[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
}

export interface JsonSchema {
  type: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: readonly (string | number | boolean)[];
  default?: unknown;
}

export interface ToolOutput {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * How the current turn was started. Turns begun by a human are "attended";
 * cron/webhook/automation turns run with nobody watching and are gated by the
 * unattended-turn guardrail. Absent means attended (treated as "user").
 */
export type TurnTrigger = "user" | "cron" | "webhook" | "automation" | "subagent";

export interface EgressPolicy {
  mode: "unrestricted" | "allowlist" | "denylist" | "deny-all";
  allowedDomains?: string[];
  allowedEndpoints?: string[];
  allowedPorts?: number[];
  deniedDomains?: string[];
  deniedEndpoints?: string[];
  allowLocal?: boolean;
  allowNonHttpSchemes?: boolean;
}

export interface ToolContext {
  workspaceDir: string;
  /** Additional user-approved connected folders the agent may read/write inside. */
  allowedDirs?: string[];
  /** Operation mode used when applying session-scoped filesystem grants. */
  accessMode?: "read" | "write";
  /** Explicit per-chat authorization for secret-bearing project files. */
  sensitiveFiles?: boolean;
  /** Explicit per-chat authorization for shell commands touching sensitive paths. */
  sensitiveShell?: boolean;
  /** Explicit network egress policy for URL-based tools. */
  egressPolicy?: EgressPolicy;
  sessionId: string;
  /** Provenance of this turn; drives the unattended-turn guardrail. Absent = attended. */
  trigger?: TurnTrigger;
  /** Managed registry id of the calling agent (absent at the root session). */
  agentId?: string;
  depth: number;
  signal?: AbortSignal;
  /** Optional: callers that do not stream events (CLI helpers, tests) may omit it. */
  emit?: (event: AgentEvent) => void;
}

export interface ToolDefinition<TArgs extends object = Record<string, unknown>> {
  name: string;
  description: string;
  /** Coarse grouping shown in the tool picker / used by tool_search ranking. */
  category?: string;
  parameters: JsonSchema;
  /** Hint for permission engine: read-only tools can be auto-allowed more safely. */
  readOnly?: boolean;
  /** Hint for permission engine: tools like shell execution require explicit approval by default. */
  dangerous?: boolean;
  /** Cache-preserving deferred tool loading (DeepSeek V4.1 & Anthropic `defer_loading`). */
  deferLoading?: boolean;
  timeoutMs?: number;
  execute: (args: TArgs, ctx: ToolContext) => Promise<ToolOutput | string> | ToolOutput | string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface ProviderToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** When true, emit `defer_loading: true` on supporting providers (Anthropic / DeepSeek) to keep prompt prefixes cache-stable. */
  deferLoading?: boolean;
}

export interface ProviderRequest {
  model?: string;
  systemPrompt?: string;
  messages: Message[];
  tools: ProviderToolSpec[];
  temperature?: number;
  maxTokens?: number;
  /** Reasoning/thinking effort hint: low, medium, high, extra, or max. */
  effort?: "low" | "medium" | "high" | "extra" | "max";
  signal?: AbortSignal;
  /**
   * Stable per-conversation key (typically the session id). Local engines use it to
   * pin a llama.cpp slot so the conversation's KV-cache prefix is reused across turns.
   * Ignored by cloud providers.
   */
  slotKey?: string;
  /**
   * Extra provider-specific request-body fields merged verbatim into the outgoing
   * payload (e.g. llama.cpp `id_slot` / `cache_prompt`). Set only by local engines;
   * cloud providers never populate it.
   */
  providerParams?: Record<string, unknown>;
}

export interface ProviderResponse {
  content: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "stop";
  raw?: unknown;
}

export type StreamChunk =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; toolCall: ToolCall }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; response: ProviderResponse };

export interface LLMProvider {
  readonly name: string;
  readonly defaultModel: string;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
  stream?(request: ProviderRequest): AsyncGenerator<StreamChunk, ProviderResponse, void>;
}

export type PermissionAction = "allow" | "deny" | "ask";

export interface PermissionRequest {
  toolName: string;
  args: Record<string, unknown>;
  readOnly: boolean;
  dangerous: boolean;
  workspaceDir: string;
  /** Chat/run/session identifier used to bind a one-time approval token. */
  sessionId?: string;
  /** Raw single-use approval token issued by the human approval surface. */
  approvalToken?: string;
  /** Approval record id, useful for UI and audit events. */
  approvalId?: string;
  /** Active filesystem grants matching this tool's read/write mode. */
  filesystemGrantIds?: string[];
  /** Active egress grants matching URLs or network destinations in this call. */
  egressGrantIds?: string[];
  /** Active sensitive file/shell capabilities for the current session. */
  sensitiveAccess?: SensitiveGrantKind[];
  /** Provenance of this turn: drives the unattended rule for autonomy profiles. */
  trigger?: TurnTrigger;
  /** 0 = root session; >0 = subagent depth. */
  depth?: number;
  /** Filesystem targets extracted or supplied by the tool adapter. */
  targetPaths?: string[];
  /** HTTP(S) URLs extracted or supplied by the tool adapter. */
  urls?: string[];
}

export interface PermissionRule {
  /** Exact tool name or glob-like pattern (e.g. "*", "read_*", "shell"). */
  tool: string;
  action: PermissionAction;
  /** Optional substring/wildcard match against serialized args or command (e.g. "npm test", "rm -rf"). */
  pattern?: string;
  /** Optional custom predicate on args. */
  when?: (args: Record<string, unknown>) => boolean;
  reason?: string;
}

export interface PermissionResult {
  allowed: boolean;
  reason?: string;
  approvalId?: string;
  approvalUses?: number;
}

export interface ToolExecutionRecord {
  turn: number;
  call: ToolCall;
  output: ToolOutput;
  durationMs: number;
  approved: boolean;
}

export type AgentEvent =
  | { type: "run_start"; sessionId: string; prompt: string }
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; turn: number; text: string }
  | { type: "assistant_message"; turn: number; message: Message; usage: TokenUsage }
  | { type: "permission_check"; turn: number; request: PermissionRequest; result: PermissionResult }
  | { type: "checkpoint_created"; turn: number; checkpointId: string; label: string }
  | {
      type: "artifact_created";
      artifact: {
        id: string;
        title: string;
        kind: "html" | "svg" | "markdown" | "code" | "image" | "video" | "audio" | "openui";
        language?: string;
        content: string;
        mediaPath?: string;
        mtimeMs?: number;
      };
    }
  | { type: "media_output"; item: MediaOutputItem }
  | {
      type: "tasks_updated";
      tasks: Array<{ id: string; title: string; status: "pending" | "in_progress" | "completed" }>;
    }
  | { type: "tool_start"; turn: number; call: ToolCall }
  | { type: "tool_end"; turn: number; record: ToolExecutionRecord }
  | { type: "context_compacted"; beforeCount: number; afterCount: number; estimatedTokens: number }
  | { type: "plan_mode"; active: boolean; reason?: string }
  | {
      type: "skill_routed";
      matched: boolean;
      path: "skillified" | "un-skillified";
      skillId?: string;
      skillName?: string;
      score: number;
      declaredTools?: string[];
      candidateId?: string;
    }
  | { type: "retry_scheduled"; turn: number; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: "turn_end"; turn: number }
  | { type: "error"; turn: number; error: string }
  | { type: "run_end"; result: AgentRunResult };

export interface AgentHooks {
  beforeTurn?: (state: { turn: number; messages: Message[] }) => Promise<void> | void;
  afterTurn?: (state: { turn: number; response: ProviderResponse }) => Promise<void> | void;
  beforeTool?: (call: ToolCall) => Promise<ToolCall | void> | ToolCall | void;
  afterTool?: (record: ToolExecutionRecord) => Promise<void> | void;
  onEvent?: (event: AgentEvent) => void;
}

export type StopReason = "completed" | "max_turns" | "max_tokens_budget" | "aborted" | "error";

export interface AgentRunResult {
  sessionId: string;
  output: string;
  messages: Message[];
  turns: number;
  toolRecords: ToolExecutionRecord[];
  usage: TokenUsage;
  durationMs: number;
  stopReason: StopReason;
  error?: string;
  /** Trace id for this run when tracing is enabled (see `harness trace <id>`). */
  traceId?: string;
}
