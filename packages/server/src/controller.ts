import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, posix as posixPath, relative, resolve } from 'node:path';
import {
  conditions,
  isSafeRegexPattern,
  verifyReceiptChain,
  type AuthorizedView,
  type DeclarativeCondition,
  type Grantbound,
  type DelegationGrant,
  type Policy,
  type ProgressChunk,
  type Receipt,
  type Subject,
  type ViewInvalidationEvent,
} from '@grantbound/core';
import {
  addAllowlistRule,
  addRecentWorkspace,
  applyApprovalMode,
  applySessionApprovalMode,
  APPROVAL_MODES,
  AskUserManager,
  assertSafeVarName,
  assertValidVarName,
  AtifTrajectoryWriter,
  AutomationScheduler,
  AutomationStore,
  BackgroundTaskManager,
  BrowserSessionManager,
  buildOAuthAuthorizationUrl,
  buildSystemPrompt,
  clearSessionApprovalMode,
  compactMessagesRange,
  createDefaultHooks,
  createHarnessCup,
  createModel,
  createSubagent,
  createWorktree,
  DEFAULT_SUBAGENT_ALLOW,
  defaultUserSkillsDir,
  deleteConditionalRule,
  deleteSubagent,
  deleteVoiceModel,
  detectVoicePrerequisites,
  ensureHarnessLayout,
  estimateUsageCost,
  getGitDiffStructured,
  getGitStatusDetailed,
  getVoiceConfigForModel,
  gitCheckoutBranch,
  gitCommit,
  gitCreatePr,
  gitDiscardFiles,
  gitListBranches,
  gitPush,
  gitStageFiles,
  gitStageHunk,
  gitUnstageFiles,
  installVoiceModel,
  isLoopbackBaseUrl,
  isMemoryPreviewTruncated,
  isNonForceablePreflightCode,
  isSensitiveHostPath,
  isUnsafeAllowlistCommandPrefix,
  listAllSkillsWithScope,
  listConditionalRules,
  listConfiguredModels,
  listSubagents,
  listVoiceModels,
  listWorktrees,
  loadHarnessState,
  loadHooksConfig,
  loadSubagent,
  loadUserConfig,
  MCP_CONNECTOR_CATALOG,
  mergeWorktree,
  modeContextFor,
  modelProfileSecretName,
  mountSingleMcpServer,
  normalizeModelProfileId,
  normalizeThinkingLevel,
  nowIso,
  openGrantboundStore,
  probeLocalPorts,
  PROMPT_INJECTION_PROVENANCE,
  readMcpConfigFile,
  readSkillResource,
  redactUserConfig,
  registerViewResource,
  registerWorkspaceResources,
  removeModelProfile,
  removeWorktree,
  resolveMcpTransport,
  resolveModelConfig,
  runAgentLoop,
  runDoctor,
  runNamedSubagent,
  safeCommandPrefixConditions,
  safePathPrefixConditions,
  saveConditionalRule,
  saveHooksConfig,
  saveUserConfig,
  SecretManager,
  SessionLog,
  setDefaultModelProfile,
  stripReasoning,
  SubagentJobManager,
  subagentSubjectId,
  SwarmBoard,
  TerminalSessionManager,
  THINKING_LEVELS,
  tokenizeCommandTemplate,
  transcribeAudio,
  upsertModelProfile,
  userConfigDir,
  validateCliBinaryPath,
  validateMcpServerUrl,
  validateOAuthRedirectUri,
  validateProviderBaseUrl,
  validateVoiceBinaryPath,
  validateVoiceEndpoint,
  VOICE_MODEL_CATALOG,
  WorkflowStateStore,
  Workspace,
  WorkspaceCodeIntelligence,
  writeMcpConfigFile,
  type AgentGeneratedView,
  type ApprovalMode,
  type ApprovalRequest,
  type ApprovalResponse,
  type AskUserAnswers,
  type AskUserChangedEvent,
  type AtifTrajectory,
  type AutomationRecord,
  type AutomationRunRecord,
  type BackgroundTaskOutput,
  type BackgroundTaskRecord,
  type BackgroundTaskStartOptions,
  type BrowserClickCoords,
  type BrowserClickResult,
  type BrowserNavigateResult,
  type BrowserScreenshotResult,
  type BrowserSessionState,
  type BrowserSessionUpdateEvent,
  type BrowserSessionUpdateKind,
  type BrowserTypeResult,
  type ChatMessage,
  type ChatMessageDocument,
  type ChatMessageImage,
  type CheckpointManagerOptions,
  type CheckpointPreflightResult,
  type CodeDiagnostic,
  type CodeSymbol,
  type ConditionalRule,
  type ConfiguredModelSummary,
  type ContextFillResult,
  type CreateAutomationInput,
  type CreateTerminalOptions,
  type CreateWorktreeOptions,
  type CreateWorktreeResult,
  type DeclarativeHooksConfig,
  type DoctorReport,
  type ForkSessionAtMessageResult,
  type GitBranchInfo,
  type GitCommitOptions,
  type GitCommitResult,
  type GitCreatePrOptions,
  type GitCreatePrResult,
  type GitDiffStructuredOptions,
  type GitPushOptions,
  type GitPushResult,
  type GitStatusDetailed,
  type GitWorktreeInfo,
  type GrantboundStore,
  type HarnessRuntime,
  type LanguageModel,
  type LocalPreviewTarget,
  type LoopResult,
  type LoopUsage,
  type McpConnectorTemplate,
  type McpOAuthConfig,
  type McpServerConfig,
  type McpTransportKind,
  type MergeWorktreeOptions,
  type MergeWorktreeResult,
  type MessageAttachment,
  type ModelConfigOverrides,
  type ModelProfile,
  type MountedMcpServer,
  type OAuthAuthorizationUrlResult,
  type ParsedFileDiff,
  type PendingAskUser,
  type PersistedSubagentRun,
  type PlanComment,
  type PlanStatus,
  type ProviderKind,
  type RemoveWorktreeOptions,
  type RemoveWorktreeResult,
  type RewindSessionResult,
  type SandboxRlimits,
  type ScopedSkillEntry,
  type SecretMetadata,
  type SecretScope,
  type SessionMeta,
  type SessionPlan,
  type SessionSearchResult,
  type SessionStepsState,
  type SessionSummary,
  type SessionUsageRecord,
  type SkillIndexEntry,
  type SubagentApprovalRequest,
  type SubagentHierarchyNode,
  type SubagentRunRecord,
  type SubagentRunStatus,
  type SubagentSpec,
  type SwarmMessage,
  type SwarmTask,
  type SwarmTaskStatus,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type TerminalSession,
  type ThinkingLevel,
  type TokenUsage,
  type TranscribeResult,
  type UpdateAutomationInput,
  type UserConfig,
  type VoiceConfig,
  type VoiceInstallerOptions,
  type VoiceInstallProgress,
  type VoiceModelStatus,
  type VoicePrerequisites,
  type WorkspaceUsageSummary,
} from '@grantbound/harness-engine';

export type StreamLoopResult = Omit<LoopResult, 'messages'> & { messages?: ChatMessage[] };

export type ApprovalRequestDto = ApprovalRequest & {
  subagentName?: string;
  subagentRunId?: string;
  subagentDisplayName?: string;
};

export interface QueuedMessageDto {
  id: string;
  sessionId: string;
  prompt: string;
  attachments?: MessageAttachment[];
  approvalMode?: ApprovalMode;
  modelId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  queuedAt: string;
}

export type WorkspaceFileKind = 'markdown' | 'csv' | 'code' | 'text' | 'image' | 'audio' | 'binary';

export interface WorkspaceFileReadResult {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  mimeType: string;
  kind: WorkspaceFileKind;
  isBinary: boolean;
}

export interface WorkspaceFileTreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
  children?: WorkspaceFileTreeNode[];
}

export interface InboxSummaryDto {
  pendingApprovals: Array<{ sessionId: string; approval: ApprovalRequestDto }>;
  pendingQuestions: PendingAskUser[];
  runningSessionIds: string[];
  activeSubagents: SubagentRunRecord[];
  activeBgTasks: BackgroundTaskRecord[];
  recentAutomations: AutomationRunRecord[];
  gitSummary: GitStatusDetailed | null;
}

export interface EngineKnobConfig {
  tokenBudget?: number;
  toolDeferralThreshold?: number;
  maxToolCallsPerTurn?: number;
  allowNetwork?: boolean;
  rlimits?: SandboxRlimits;
  blockedBashPatterns?: string[];
}

export type HarnessStreamEvent =
  | {
      type: 'session_started';
      sessionId: string;
      mode: ApprovalMode;
      modelId?: string;
      modelLabel?: string;
      thinkingLevel?: ThinkingLevel;
      prompt?: string;
      attachments?: MessageAttachment[];
      fromQueueId?: string;
    }
  | { type: 'text_delta'; sessionId: string; text: string }
  | { type: 'reasoning_delta'; sessionId: string; text: string }
  | { type: 'tool_start'; sessionId: string; callId: string; name: string; arguments: string }
  | { type: 'tool_progress'; sessionId: string; callId: string; chunk: ProgressChunk }
  | { type: 'tool_end'; sessionId: string; callId: string; name: string; receipt: Receipt; observation: string }
  | { type: 'approval_required'; sessionId: string; approval: ApprovalRequestDto }
  | { type: 'approval_resolved'; sessionId: string; requestId: string; approved: boolean }
  | { type: 'view_emitted'; view: AgentGeneratedView }
  | { type: 'view_dismissed'; viewId: string }
  | { type: 'view_invalidated'; event: ViewInvalidationEvent }
  | { type: 'queue_updated'; sessionId: string; queue: QueuedMessageDto[] }
  | { type: 'steer_queued'; sessionId: string; text: string; pendingCount: number }
  | { type: 'subagent_run_updated'; sessionId?: string; run: SubagentRunRecord }
  | {
      type: 'subagent_finished';
      sessionId?: string;
      runId: string;
      name: string;
      displayName?: string;
      status: SubagentRunStatus;
      text?: string;
      error?: string;
      run: SubagentRunRecord;
    }
  | {
      type: 'usage_updated';
      sessionId: string;
      usage: LoopUsage;
      turnUsage?: TokenUsage & { estimatedUsd: number; contextFill: ContextFillResult };
      estimatedUsd: number;
      contextFill: ContextFillResult;
    }
  | {
      type: 'browser_update';
      kind: BrowserSessionUpdateKind;
      sessionId: string;
      state: BrowserSessionState;
      timestamp: string;
    }
  | { type: 'ask_user_pending'; sessionId: string; questionId: string; question: PendingAskUser }
  | {
      type: 'ask_user_resolved';
      sessionId: string;
      questionId: string;
      status: 'answered' | 'skipped' | 'aborted';
      answers?: AskUserAnswers;
    }
  | {
      type: 'automation_run';
      status: 'running' | 'completed' | 'failed';
      automation: AutomationRecord;
      run: AutomationRunRecord;
      error?: string;
    }
  | {
      type: 'bg_task_update';
      task: BackgroundTaskRecord;
      stream?: 'stdout' | 'stderr';
      chunk?: string;
      newUrls?: string[];
      exited?: boolean;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
    }
  | { type: 'terminal_created'; terminal: TerminalSession }
  | { type: 'terminal_data'; id: string; data: string }
  | { type: 'terminal_exit'; id: string; exitCode: number | null; signal: NodeJS.Signals | null }
  | { type: 'terminal_closed'; id: string }
  | { type: 'plan_updated'; sessionId: string; plan: SessionPlan }
  | { type: 'steps_updated'; sessionId: string; steps: SessionStepsState }
  | { type: 'run_finished'; sessionId: string; result: StreamLoopResult; modelId?: string; modelLabel?: string; thinkingLevel?: ThinkingLevel }
  | { type: 'workspace_changed'; workspace: string; workspaceName: string; mode: ApprovalMode }
  | { type: 'error'; sessionId?: string; message: string };

export type PolicyCategory = 'capability' | 'guardrail' | 'resource' | 'mode' | 'allowlist' | 'custom';

export interface PolicyCatalogEntry {
  id: string;
  policy: Policy;
  active: boolean;
  builtIn: boolean;
  protected: boolean;
  category: PolicyCategory;
  label: string;
  description: string;
}

export interface AllowlistRuleDto {
  id: string;
  capabilityId: string;
  commandPrefix?: string;
  pathPrefix?: string;
  scope: 'workspace' | 'session';
  sessionId?: string;
  priority: number;
  persisted: boolean;
}

export interface ConnectorDto {
  name: string;
  transport: McpTransportKind;
  url?: string;
  headers: Record<string, string>;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  oauth?: McpOAuthConfig;
  allow: string[];
  defaultConfirmation: 'none' | 'explicit' | 'human_review';
  enabled: boolean;
  description?: string;
  status: 'connected' | 'error' | 'disabled' | 'configured';
  tools: string[];
  error?: string;
  checkedAt?: string;
}

export interface SessionDetailDto {
  sessionId: string;
  title?: string;
  approvalMode: ApprovalMode;
  hasCustomMode: boolean;
  events: unknown[];
  queuedMessages?: QueuedMessageDto[];
  worktreePath?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface MemorySnapshotDto {
  subject: string;
  memory: unknown;
  progress: string;
  subagentMemories: Array<{ subject: string; memory: unknown; progress: string }>;
}

export interface InstructionsSnapshotDto {
  agentsMd: string;
  systemPrompt: string;
  skills: SkillIndexEntry[];
}

export interface StudioSettingsDto {
  config: Record<string, unknown>;
  models: ConfiguredModelSummary[];
  defaultModelId?: string;
  thinkingLevels: readonly ThinkingLevel[];
  doctor: DoctorReport;
  recentWorkspaces: string[];
  activeModelConfigured: boolean;
  workspace: string;
  workspaceName: string;
  defaultMode: ApprovalMode;
  effectiveOsSandbox: 'auto' | 'strict' | 'off';
  engineKnobs?: EngineKnobConfig;
}

export interface ModelConnectionTestDto {
  ok: boolean;
  provider: ProviderKind | 'custom';
  model: string;
  baseUrl?: string;
  cliPath?: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
  errorCode?: string;
}

export interface VoiceModelsSnapshotDto {
  models: VoiceModelStatus[];
  activeJob: VoiceInstallProgress | null;
  prerequisites: VoicePrerequisites;
}

interface ConnectorRuntimeStatus {
  status: 'connected' | 'error' | 'disabled' | 'configured';
  tools: string[];
  error?: string;
  checkedAt?: string;
}

interface PendingApproval {
  sessionId: string;
  request: ApprovalRequestDto;
  resolve: (res: ApprovalResponse) => void;
  detached?: boolean;
}

export interface ControllerOptions {
  workspaceDir: string;
  approvalMode?: ApprovalMode;
  model?: LanguageModel;
  osSandbox?: 'auto' | 'strict' | 'off';
  postEditCommand?: string;
  verifyOnStopCommand?: string;
  checkpointOptions?: CheckpointManagerOptions;
  /** Auto-start the automation scheduler loop (defaults to true; pass false in short-lived tests). */
  startScheduler?: boolean;
  /** Allow outbound network inside OS-sandboxed bash/exec runs (defaults to false). */
  allowNetwork?: boolean;
  /** Optional POSIX resource limits applied to workspace.bash / workspace.exec runs. */
  rlimits?: SandboxRlimits;
  /** Optional user-global skills directory override. */
  userSkillsDir?: string;
  /** Optional blocked bash regex patterns. */
  blockedBashPatterns?: Array<RegExp | string>;
  /** Optional token budget cap per run. */
  tokenBudget?: number;
  /** Optional tool deferral threshold. */
  toolDeferralThreshold?: number;
  /** Optional max tool calls executed per assistant turn. */
  maxToolCallsPerTurn?: number;
}

const VALID_MODES: readonly ApprovalMode[] = APPROVAL_MODES;
const CONNECTOR_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const PROTECTED_UI_ACTION_CAPABILITIES = new Set([
  'workspace.bash',
  'workspace.exec',
  'workspace.terminal_open',
  'workspace.terminal_write',
  'harness.subagent.create',
  'harness.subagent.run',
]);
const FORBIDDEN_SUBAGENT_CAPABILITIES = new Set([
  'harness.subagent.create',
  'harness.subagent.run',
  'harness.subagent.status',
  'harness.subagent.cancel',
  'harness.subagent.message',
]);

function isSystemProtectedPolicyId(id: string): boolean {
  return (
    id.startsWith('external-input-guard-')
    || id.startsWith('prompt-injection-guard-')
    || id.startsWith('taint-guard-')
    || id.endsWith('-owner-all')
  );
}

function isDerivedModePolicyId(id: string): boolean {
  return (
    id.startsWith('mode-')
    || id.startsWith('session-mode-')
    || id.startsWith('workflow-mode-')
    || id.startsWith('sub-mode-')
    || id.startsWith('mcp-confirm-')
  );
}

const POLICY_CATEGORY_ORDER: Record<PolicyCategory, number> = {
  capability: 0,
  guardrail: 1,
  resource: 2,
  mode: 3,
  allowlist: 4,
  custom: 5,
};

const CAPABILITY_FRIENDLY_NAMES: Record<string, string> = {
  'workspace.read': 'Read File',
  'workspace.write': 'Write File',
  'workspace.edit': 'Edit File',
  'workspace.list': 'List Directory',
  'workspace.grep': 'Search Files',
  'workspace.glob': 'Find Files',
  'workspace.bash': 'Run Shell Command',
  'workspace.exec': 'Execute Script',
  'workspace.git_status': 'Git Status',
  'workspace.git_diff': 'Git Diff',
  'workspace.git_log': 'Git Log',
  'workspace.git_worktree_list': 'List Git Worktrees',
  'workspace.git_worktree_create': 'Create Git Worktree',
  'workspace.git_worktree_remove': 'Remove Git Worktree',
  'workspace.git_worktree_merge': 'Merge Git Worktree',
  'workspace.git_stage': 'Git Stage',
  'workspace.git_commit': 'Git Commit',
  'workspace.git_branch': 'Git Branch',
  'workspace.diagnostics': 'Code Diagnostics',
  'workspace.symbols': 'Search Symbols',
  'workspace.definition': 'Go to Definition',
  'workspace.references': 'Find References',
  'workspace.bg_start': 'Start Background Task',
  'workspace.bg_status': 'Background Task Status',
  'workspace.bg_output': 'Background Task Output',
  'workspace.bg_stop': 'Stop Background Task',
  'workspace.terminal_open': 'Open Persistent Terminal / REPL',
  'workspace.terminal_write': 'Write to Terminal / REPL',
  'workspace.terminal_read': 'Read Terminal Output',
  'workspace.terminal_list': 'List Persistent Terminals',
  'workspace.terminal_close': 'Close Persistent Terminal',
  'browser.navigate': 'Browser Navigate',
  'browser.click': 'Browser Click',
  'browser.type': 'Browser Type',
  'browser.screenshot': 'Browser Screenshot',
  'browser.eval_dom': 'Browser Eval DOM',
  'browser.console_logs': 'Browser Console Logs',
  'browser.network_logs': 'Browser Network Logs',
  'harness.plan.write': 'Write Session Plan',
  'harness.plan.read': 'Read Session Plan',
  'harness.steps.update': 'Update Session Steps',
  'harness.ask_user': 'Ask User Question',
  'harness.evaluator.run': 'Run Evaluator',
  'harness.schedule.create': 'Create Automation',
  'harness.schedule.list': 'List Automations',
  'harness.schedule.update': 'Update Automation',
  'harness.schedule.delete': 'Delete Automation',
  'harness.swarm.post': 'Post Swarm Message',
  'harness.swarm.read': 'Read Swarm Messages',
  'harness.swarm.task_upsert': 'Upsert Swarm Task',
  'harness.swarm.task_list': 'List Swarm Tasks',
  'harness.skill.resource': 'Read Skill Resource',
  'web.fetch': 'Fetch Web Page',
  'web.search': 'Search Web',
  'harness.subagent.create': 'Create Subagent',
  'harness.subagent.run': 'Delegate Subagent',
  'harness.subagent.status': 'Subagent Status',
  'harness.subagent.cancel': 'Cancel Subagent',
  'harness.subagent.message': 'Message Subagent',
};

function friendlyTarget(id: string): string {
  return CAPABILITY_FRIENDLY_NAMES[id] ?? id;
}

function describePolicy(policy: Policy): { category: PolicyCategory; label: string; description: string } {
  const ops = Array.isArray(policy.operation) ? policy.operation.join(', ') : policy.operation;
  const principal = policy.principal;
  const principalLabel =
    principal && 'id' in principal && typeof principal.id === 'string'
      ? principal.id
      : principal && 'type' in principal && typeof principal.type === 'string'
        ? `any ${principal.type}`
        : principal && 'role' in principal && typeof principal.role === 'string'
          ? `role:${principal.role}`
          : 'subject';

  if (policy.id.startsWith('prompt-injection-guard-')) {
    const capId = policy.resource.id;
    return {
      category: 'guardrail',
      label: `Prompt-Injection Guardrail: ${friendlyTarget(capId)}`,
      description: `Escalates ${capId} to explicit human review in every mode (including Turbo and Autonomous) whenever prompt injection is detected.`,
    };
  }
  if (policy.id.startsWith('external-input-guard-')) {
    const capId = policy.resource.id;
    return {
      category: 'guardrail',
      label: `External-Input Guardrail: ${friendlyTarget(capId)}`,
      description: `Escalates ${capId} to explicit human review when untrusted external input enters the chat (skipped in Turbo and Autonomous unless prompt injection is detected).`,
    };
  }
  if (policy.id.startsWith('mcp-confirm-')) {
    const capId = policy.resource.id;
    return {
      category: 'mode',
      label: `MCP Default Confirmation: ${friendlyTarget(capId)}`,
      description: `Requires confirmation before ${principalLabel} executes ${capId} in Ask/Allowlist modes (auto-allowed in Turbo and Autonomous unless prompt injection is detected).`,
    };
  }
  if (policy.id.includes('-cap-')) {
    const capId = policy.resource.id;
    return {
      category: 'capability',
      label: `Tool Access: ${friendlyTarget(capId)}`,
      description: `Allows ${principalLabel} to ${ops} ${capId}.`,
    };
  }
  if (policy.id.endsWith('-owner-all')) {
    return {
      category: 'resource',
      label: `Owner Full Access (${principalLabel})`,
      description: `Grants local owner ${principalLabel} full control across all workspace capabilities and resources.`,
    };
  }
  if (policy.id.includes('-res-')) {
    return {
      category: 'resource',
      label: `Resource Access: ${policy.resource.id}`,
      description: `Allows ${principalLabel} to ${ops} matching ${policy.resource.id}.`,
    };
  }
  if (policy.id.startsWith('session-mode-') || policy.id.startsWith('mode-') || policy.id.startsWith('workflow-mode-')) {
    const capId = policy.resource.id;
    const isSession = policy.id.startsWith('session-mode-') || policy.id.includes(`-${principalLabel}-`);
    const requiresConfirm = (policy.obligations ?? []).length > 0;
    return {
      category: 'mode',
      label: `${isSession ? 'Chat' : 'Workspace'} Mode: ${friendlyTarget(capId)}`,
      description:
        policy.effect === 'deny'
          ? `Denies ${principalLabel} from executing ${capId} in read-only workflow mode.`
          : requiresConfirm
            ? `Requires confirmation before ${principalLabel} executes ${capId}.`
            : `Auto-approves ${capId} without per-call confirmation (still subject to priority-50 guardrails).`,
    };
  }
  if (policy.id.startsWith('allowlist-')) {
    const capId = policy.resource.id;
    return {
      category: 'allowlist',
      label: `Allowlist: ${friendlyTarget(capId)}`,
      description: `Auto-allows ${capId} when matching its allowlist conditions.`,
    };
  }
  return {
    category: 'custom',
    label: policy.id,
    description: `${policy.effect === 'deny' ? 'Denies' : 'Allows'} ${principalLabel} to ${ops} on ${policy.resource.id}.`,
  };
}

function isValidMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && VALID_MODES.includes(value as ApprovalMode);
}

function isDeclarativeCondition(c: unknown): c is DeclarativeCondition {
  return Boolean(c && typeof c === 'object' && 'field' in c && 'op' in c);
}

function parseAllowlistPolicy(policy: Policy): AllowlistRuleDto | null {
  if (!policy.id.startsWith('allowlist-') || policy.effect !== 'allow') return null;
  const conds = (policy.conditions ?? []).filter(isDeclarativeCondition);
  const cmdCond = conds.find(c => c.field === 'input.command' && c.op === 'prefix' && typeof c.value === 'string');
  const pathCond = conds.find(c => c.field === 'input.path' && c.op === 'prefix' && typeof c.value === 'string');
  const sessCond = conds.find(c => c.field === 'context.sessionId' && c.op === 'eq' && typeof c.value === 'string');
  const scope: 'workspace' | 'session' = sessCond ? 'session' : 'workspace';
  return {
    id: policy.id,
    capabilityId: policy.resource.id,
    commandPrefix: cmdCond ? String(cmdCond.value) : undefined,
    pathPrefix: pathCond ? String(pathCond.value) : undefined,
    scope,
    sessionId: sessCond ? String(sessCond.value) : undefined,
    priority: policy.priority,
    persisted: scope === 'workspace',
  };
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB per attachment
const MAX_ATTACHMENTS_PER_MESSAGE = 8;
const MAX_ATTACHMENT_INLINE_TEXT_BYTES = 48 * 1024;
const MAX_MESSAGE_INLINE_TEXT_BYTES = 128 * 1024;
const MAX_RAW_WORKSPACE_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB cap for raw download/preview
const ATTACHMENT_ID_REGEX = /^att_[a-f0-9-]{8,64}$/;
const SAFE_RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const CSV_EXTS = new Set(['.csv', '.tsv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac']);
const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php', '.sh', '.bash', '.zsh', '.sql', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.xml', '.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte',
  '.astro', '.graphql', '.proto', '.prisma', '.tf', '.dockerfile', '.ini', '.conf', '.cfg', '.diff', '.patch',
]);
const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/tsx; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
};

function detectRasterImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function isPdfBuffer(buf: Buffer): boolean {
  return buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

function sanitizeAttachmentName(raw: string): string {
  const base = basename(String(raw ?? '').replace(/\\/g, '/').replace(/\0/g, '').trim());
  const cleaned = base
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || 'attachment.bin';
}

function inferMimeForPath(relPath: string, fallbackMime?: string): string {
  const ext = extname(relPath).toLowerCase();
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!;
  if (fallbackMime && /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(fallbackMime.split(';')[0]?.trim() ?? '')) {
    return fallbackMime.split(';')[0]!.trim().toLowerCase();
  }
  return 'application/octet-stream';
}

function classifyWorkspaceFileKind(relPath: string, isBinary: boolean, mimeType: string): WorkspaceFileKind {
  const ext = extname(relPath).toLowerCase();
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (SAFE_RASTER_IMAGE_MIMES.has(baseMime)) return 'image';
  if (AUDIO_EXTS.has(ext) || baseMime.startsWith('audio/')) return 'audio';
  if (isBinary) return 'binary';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (CSV_EXTS.has(ext)) return 'csv';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'text';
}

function normalizeApprovalRequestDto(req: ApprovalRequest): ApprovalRequestDto {
  const withSub = req as Partial<SubagentApprovalRequest>;
  const preview = (req.preview ?? {}) as Partial<SubagentApprovalRequest['preview']>;
  const subagentName = typeof withSub.subagentName === 'string' && withSub.subagentName
    ? withSub.subagentName
    : typeof preview.subagentName === 'string' && preview.subagentName
      ? preview.subagentName
      : undefined;
  const subagentRunId = typeof withSub.subagentRunId === 'string' && withSub.subagentRunId
    ? withSub.subagentRunId
    : typeof preview.subagentRunId === 'string' && preview.subagentRunId
      ? preview.subagentRunId
      : undefined;
  const subagentDisplayName = typeof withSub.subagentDisplayName === 'string' && withSub.subagentDisplayName
    ? withSub.subagentDisplayName
    : typeof preview.subagentDisplayName === 'string' && preview.subagentDisplayName
      ? preview.subagentDisplayName
      : undefined;
  const escalatedByPromptInjection = Boolean(
    req.escalatedByPromptInjection || req.provenance?.includes(PROMPT_INJECTION_PROVENANCE),
  );
  const escalatedByUntrustedInput = Boolean(
    escalatedByPromptInjection || req.escalatedByUntrustedInput || req.provenance?.includes('untrusted_external'),
  );
  const promptInjectionReasons = Array.isArray(req.promptInjectionReasons) && req.promptInjectionReasons.length > 0
    ? [...req.promptInjectionReasons]
    : undefined;

  return {
    ...req,
    ...(req.provenance && req.provenance.length > 0 ? { provenance: [...req.provenance] } : {}),
    ...(escalatedByUntrustedInput ? { escalatedByUntrustedInput: true } : {}),
    ...(escalatedByPromptInjection ? { escalatedByPromptInjection: true } : {}),
    ...(promptInjectionReasons ? { promptInjectionReasons } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(subagentRunId ? { subagentRunId } : {}),
    ...(subagentDisplayName ? { subagentDisplayName } : {}),
  };
}

function persistedRunToRecord(row: PersistedSubagentRun): SubagentRunRecord {
  const validStatuses = new Set<SubagentRunStatus>(['running', 'completed', 'failed', 'cancelled']);
  const payloadObj = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? (row.payload as Partial<SubagentRunRecord>)
    : undefined;
  const status: SubagentRunStatus = validStatuses.has(row.status as SubagentRunStatus)
    ? (row.status as SubagentRunStatus)
    : validStatuses.has(payloadObj?.status as SubagentRunStatus)
      ? (payloadObj!.status as SubagentRunStatus)
      : 'completed';
  return {
    runId: row.id,
    name: payloadObj?.name || row.subagentName,
    ...(payloadObj?.displayName ? { displayName: payloadObj.displayName } : {}),
    subjectId: payloadObj?.subjectId || subagentSubjectId(row.subagentName),
    ...(payloadObj?.parentSessionId ?? row.sessionId ? { parentSessionId: payloadObj?.parentSessionId ?? row.sessionId } : {}),
    ...(payloadObj?.parentCallId ? { parentCallId: payloadObj.parentCallId } : {}),
    ...(payloadObj?.parentRunId ?? row.parentRunId ? { parentRunId: payloadObj?.parentRunId ?? row.parentRunId } : {}),
    ...(payloadObj?.childSessionId ?? row.childSessionId ? { childSessionId: payloadObj?.childSessionId ?? row.childSessionId } : {}),
    ...(payloadObj?.worktreePath ?? row.worktreePath ? { worktreePath: payloadObj?.worktreePath ?? row.worktreePath } : {}),
    ...(payloadObj?.model ? { model: payloadObj.model } : {}),
    goal: payloadObj?.goal || row.goal,
    allow: Array.isArray(payloadObj?.allow) ? [...payloadObj.allow] : [],
    background: payloadObj?.background !== undefined ? Boolean(payloadObj.background) : true,
    status,
    startedAt: payloadObj?.startedAt || row.createdAt,
    updatedAt: payloadObj?.updatedAt || row.updatedAt,
    ...(payloadObj?.finishedAt ? { finishedAt: payloadObj.finishedAt } : {}),
    turns: typeof payloadObj?.turns === 'number' ? payloadObj.turns : 0,
    ...(payloadObj?.stopReason ? { stopReason: payloadObj.stopReason } : {}),
    ...(payloadObj?.activeTool ? { activeTool: payloadObj.activeTool } : {}),
    ...(payloadObj?.text !== undefined ? { text: payloadObj.text } : {}),
    ...(payloadObj?.error ? { error: payloadObj.error } : {}),
    provenance: Array.isArray(payloadObj?.provenance) ? [...payloadObj.provenance] : [],
    delegationIds: Array.isArray(payloadObj?.delegationIds) ? [...payloadObj.delegationIds] : [],
    ...(payloadObj?.usage ? { usage: { ...payloadObj.usage } } : {}),
    logs: Array.isArray(payloadObj?.logs) ? payloadObj.logs.map(l => ({ ...l })) : [],
  };
}

function buildHistoryFromSessionEvents(priorEvents: unknown[]): ChatMessage[] {
  const history: ChatMessage[] = [];
  let pendingAssistantParts: string[] = [];
  const flushAssistant = () => {
    if (pendingAssistantParts.length === 0) return;
    history.push({ role: 'assistant', content: pendingAssistantParts.join('\n') });
    pendingAssistantParts = [];
  };
  for (const raw of priorEvents) {
    if (!raw || typeof raw !== 'object') continue;
    const ev = raw as {
      kind?: string;
      text?: string;
      summary?: string;
      attachments?: MessageAttachment[];
      name?: string;
      observation?: string;
    };
    if (ev.kind === 'user' && (ev.text || (ev.attachments && ev.attachments.length > 0))) {
      flushAssistant();
      const attSummary = ev.attachments && ev.attachments.length > 0
        ? `\n[Attached files: ${ev.attachments.map(a => a.workspacePath ? `${a.name} (${a.workspacePath})` : a.name).join(', ')}]`
        : '';
      history.push({ role: 'user', content: `${ev.text ?? ''}${attSummary}`.trim() });
    } else if (ev.kind === 'compaction' && ev.summary) {
      flushAssistant();
      history.push({ role: 'user', content: `[Compacted history]\n${ev.summary}` });
    } else if (ev.kind === 'assistant' && ev.text) {
      pendingAssistantParts.push(ev.text);
    } else if (ev.kind === 'tool' && ev.name) {
      const snippet = String(ev.observation ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      pendingAssistantParts.push(`[prior tool ${ev.name}]: ${snippet}`);
    }
  }
  flushAssistant();
  return history;
}

function parseDotenvEntries(dotenvText: string): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];
  for (const rawLine of dotenvText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = withoutExport.slice(0, eqIdx).trim();
    let val = withoutExport.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
    }
    entries.push({ name, value: val });
  }
  return entries;
}

function workspaceTrustFilePath(): string {
  return join(userConfigDir(), 'trusted-workspaces.json');
}

async function readTrustedWorkspaces(): Promise<string[]> {
  try {
    const raw = await readFile(workspaceTrustFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as { trustedWorkspaces?: unknown };
    if (Array.isArray(parsed?.trustedWorkspaces)) {
      return [...new Set(parsed.trustedWorkspaces.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(p => resolve(p)))];
    }
  } catch {
    // Missing or unreadable trust file defaults to empty list
  }
  return [];
}

async function writeTrustedWorkspaces(workspaces: string[]): Promise<void> {
  const filePath = workspaceTrustFilePath();
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const normalized = [...new Set(workspaces.map(p => resolve(p)))];
  await writeFile(filePath, `${JSON.stringify({ trustedWorkspaces: normalized }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(filePath, 0o600).catch(() => {});
}

interface QueuedMessageRecord extends QueuedMessageDto {
  attachmentIds?: string[];
  maxTurns?: number;
}

interface ControllerSubsystems {
  browserManager: BrowserSessionManager;
  workflowStore: WorkflowStateStore;
  askUserManager: AskUserManager;
  automationStore: AutomationStore;
  automationScheduler: AutomationScheduler;
  codeIntel: WorkspaceCodeIntelligence;
  bgTasks: BackgroundTaskManager;
  swarmBoard: SwarmBoard;
  terminals: TerminalSessionManager;
}

/**
 * Transport-agnostic headless controller (shared seam for HTTP/SSE, MCP, TUI, and future ACP).
 */
export class HarnessSessionController {
  readonly workspace: Workspace;
  readonly store: GrantboundStore;
  readonly grantbound: Grantbound;
  readonly coder: Subject;
  readonly human: Subject;
  readonly runtime: HarnessRuntime;
  readonly browserManager: BrowserSessionManager;
  readonly workflowStore: WorkflowStateStore;
  readonly askUserManager: AskUserManager;
  readonly automationStore: AutomationStore;
  readonly automationScheduler: AutomationScheduler;
  readonly codeIntel: WorkspaceCodeIntelligence;
  readonly bgTasks: BackgroundTaskManager;
  readonly swarmBoard: SwarmBoard;
  readonly terminals: TerminalSessionManager;

  private approvalMode: ApprovalMode;
  private model?: LanguageModel;
  private readonly hasInjectedModel: boolean;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly queuedMessages = new Map<string, QueuedMessageRecord[]>();
  private readonly pendingImmediateDispatch = new Map<string, QueuedMessageRecord>();
  private readonly steerBuffers = new Map<string, string[]>();
  private readonly sessionModes = new Map<string, ApprovalMode>();
  private readonly untrustedDowngradedSessionModes = new Map<string, ApprovalMode>();
  private readonly previousModesBeforePlan = new Map<string, ApprovalMode>();
  private readonly sessionWorktrees = new Map<string, string>();
  private readonly knownWorktrees = new Set<string>();
  private readonly connectorStatuses = new Map<string, ConnectorRuntimeStatus>();
  private readonly mountedConnectors = new Map<string, MountedMcpServer>();
  private readonly builtInPolicies = new Map<string, Policy>();
  private readonly removedPolicies = new Map<string, Policy>();
  private readonly lastSubagentStatuses = new Map<string, SubagentRunStatus>();
  private readonly pendingOAuthStates = new Map<string, { serverName: string; codeVerifier: string; redirectUri: string; createdAt: number }>();
  private cachedCoderView: { key: string; expiresAt: number; view: AuthorizedView } | null = null;
  private voiceInstallJob: VoiceInstallProgress | null = null;
  private voiceInstallAbort: AbortController | null = null;
  private readonly listeners = new Set<(event: HarnessStreamEvent) => void>();
  private readonly views: AgentGeneratedView[] = [];
  private readonly unsubView: () => void;
  private readonly unsubSubagentJobs?: () => void;
  private readonly cleanupCallbacks: Array<() => void> = [];
  private postEditCommand?: string;
  private verifyOnStopCommand?: string;
  private defaultMaxTurns?: number;
  private contextWindow?: number;
  private readonly userSkillsDir?: string;
  private tokenBudget?: number;
  private toolDeferralThreshold?: number;
  private maxToolCallsPerTurn?: number;
  private allowNetwork: boolean;
  private rlimits?: SandboxRlimits;
  private blockedBashPatterns?: Array<RegExp | string>;
  private readonly startSchedulerEnabled: boolean;

  private constructor(
    workspace: Workspace,
    store: GrantboundStore,
    grantbound: Grantbound,
    coder: Subject,
    human: Subject,
    runtime: HarnessRuntime,
    subsystems: ControllerSubsystems,
    approvalMode: ApprovalMode,
    model: LanguageModel | undefined,
    hasInjectedModel: boolean,
    config: {
      postEditCommand?: string;
      verifyOnStopCommand?: string;
      defaultMaxTurns?: number;
      contextWindow?: number;
      userSkillsDir?: string;
      tokenBudget?: number;
      toolDeferralThreshold?: number;
      maxToolCallsPerTurn?: number;
      allowNetwork?: boolean;
      rlimits?: SandboxRlimits;
      blockedBashPatterns?: Array<RegExp | string>;
      startSchedulerEnabled?: boolean;
    },
  ) {
    this.workspace = workspace;
    this.store = store;
    this.grantbound = grantbound;
    this.coder = coder;
    this.human = human;
    this.runtime = runtime;
    this.browserManager = subsystems.browserManager;
    this.workflowStore = subsystems.workflowStore;
    this.askUserManager = subsystems.askUserManager;
    this.automationStore = subsystems.automationStore;
    this.automationScheduler = subsystems.automationScheduler;
    this.codeIntel = subsystems.codeIntel;
    this.bgTasks = subsystems.bgTasks;
    this.swarmBoard = subsystems.swarmBoard;
    this.terminals = subsystems.terminals;
    this.approvalMode = approvalMode;
    this.model = model;
    this.hasInjectedModel = hasInjectedModel;
    this.postEditCommand = config.postEditCommand;
    this.verifyOnStopCommand = config.verifyOnStopCommand;
    this.defaultMaxTurns = config.defaultMaxTurns;
    this.contextWindow = config.contextWindow;
    this.userSkillsDir = config.userSkillsDir;
    this.tokenBudget = config.tokenBudget;
    this.toolDeferralThreshold = config.toolDeferralThreshold;
    this.maxToolCallsPerTurn = config.maxToolCallsPerTurn;
    this.allowNetwork = Boolean(config.allowNetwork);
    this.rlimits = config.rlimits;
    this.blockedBashPatterns = config.blockedBashPatterns;
    this.startSchedulerEnabled = config.startSchedulerEnabled !== false;
    this.runtime.model = model;
    this.runtime.getApprovalMode = sid => this.getMode(sid);
    this.runtime.onViewEmitted = view => {
      const existingIdx = this.views.findIndex(v => v.id === view.id);
      if (existingIdx >= 0) {
        this.views[existingIdx] = view;
      } else {
        this.views.push(view);
      }
      void this.store.saveView?.(view).catch(() => {});
      this.emit({ type: 'view_emitted', view });
    };
    this.runtime.requestApproval = (sessionId, req, signal) =>
      this.enqueueApproval(sessionId, req, signal, true);
    this.unsubView = this.grantbound.subscribeView(event => {
      this.emit({ type: 'view_invalidated', event });
    });

    // Seed hydrated subagent statuses so restarts don't spuriously re-emit subagent_finished
    for (const existingRun of this.runtime.subagentJobs?.list() ?? []) {
      this.lastSubagentStatuses.set(existingRun.runId, existingRun.status);
    }
    this.unsubSubagentJobs = this.runtime.subagentJobs?.subscribe(run => {
      const prevStatus = this.lastSubagentStatuses.get(run.runId);
      this.lastSubagentStatuses.set(run.runId, run.status);
      this.emit({
        type: 'subagent_run_updated',
        ...(run.parentSessionId ? { sessionId: run.parentSessionId } : {}),
        run,
      });
      const isTerminal = run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled';
      if (isTerminal && prevStatus !== run.status) {
        this.emit({
          type: 'subagent_finished',
          ...(run.parentSessionId ? { sessionId: run.parentSessionId } : {}),
          runId: run.runId,
          name: run.name,
          ...(run.displayName ? { displayName: run.displayName } : {}),
          status: run.status,
          ...(run.text !== undefined ? { text: run.text } : {}),
          ...(run.error ? { error: run.error } : {}),
          run,
        });
      }
    });

    // Forward Wave 3 subsystem events onto SSE stream
    const onBrowserUpdate = (ev: BrowserSessionUpdateEvent) => {
      this.emit({
        type: 'browser_update',
        kind: ev.type,
        sessionId: ev.sessionId,
        state: ev.state,
        timestamp: ev.timestamp,
      });
    };
    this.browserManager.on('update', onBrowserUpdate);
    this.cleanupCallbacks.push(() => this.browserManager.off('update', onBrowserUpdate));

    const onAskUserChanged = (ev: AskUserChangedEvent) => {
      if (ev.type === 'asked' && ev.pending) {
        this.emit({
          type: 'ask_user_pending',
          sessionId: ev.sessionId,
          questionId: ev.questionId,
          question: ev.pending,
        });
      } else if (ev.type === 'answered' || ev.type === 'skipped' || ev.type === 'aborted') {
        this.emit({
          type: 'ask_user_resolved',
          sessionId: ev.sessionId,
          questionId: ev.questionId,
          status: ev.type,
          ...(ev.answers ? { answers: ev.answers } : {}),
        });
      }
    };
    this.askUserManager.on('changed', onAskUserChanged);
    this.cleanupCallbacks.push(() => this.askUserManager.off('changed', onAskUserChanged));

    const onPlanChanged = (plan: SessionPlan) => {
      this.emit({ type: 'plan_updated', sessionId: plan.sessionId, plan });
    };
    const onStepsChanged = (steps: SessionStepsState) => {
      this.emit({ type: 'steps_updated', sessionId: steps.sessionId, steps });
    };
    this.workflowStore.on('planChanged', onPlanChanged);
    this.workflowStore.on('stepsChanged', onStepsChanged);
    this.cleanupCallbacks.push(() => {
      this.workflowStore.off('planChanged', onPlanChanged);
      this.workflowStore.off('stepsChanged', onStepsChanged);
    });

    const onAutoTriggered = (ev: { automation: AutomationRecord; run: AutomationRunRecord }) => {
      this.emit({ type: 'automation_run', status: 'running', automation: ev.automation, run: ev.run });
    };
    const onAutoCompleted = (ev: { automation: AutomationRecord; run: AutomationRunRecord }) => {
      this.emit({ type: 'automation_run', status: 'completed', automation: ev.automation, run: ev.run });
    };
    const onAutoFailed = (ev: { automation: AutomationRecord; run: AutomationRunRecord; error?: string }) => {
      this.emit({
        type: 'automation_run',
        status: 'failed',
        automation: ev.automation,
        run: ev.run,
        ...(ev.error ? { error: ev.error } : {}),
      });
    };
    this.automationScheduler.on('triggered', onAutoTriggered);
    this.automationScheduler.on('completed', onAutoCompleted);
    this.automationScheduler.on('failed', onAutoFailed);
    this.cleanupCallbacks.push(() => {
      this.automationScheduler.off('triggered', onAutoTriggered);
      this.automationScheduler.off('completed', onAutoCompleted);
      this.automationScheduler.off('failed', onAutoFailed);
    });

    const onBgUpdate = (ev: {
      task: BackgroundTaskRecord;
      stream?: 'stdout' | 'stderr';
      chunk?: string;
      newUrls?: string[];
    }) => {
      this.emit({
        type: 'bg_task_update',
        task: ev.task,
        ...(ev.stream ? { stream: ev.stream } : {}),
        ...(ev.chunk !== undefined ? { chunk: ev.chunk } : {}),
        ...(ev.newUrls ? { newUrls: ev.newUrls } : {}),
      });
    };
    const onBgExit = (ev: { task: BackgroundTaskRecord; exitCode: number | null; signal: NodeJS.Signals | null }) => {
      this.emit({
        type: 'bg_task_update',
        task: ev.task,
        exited: true,
        exitCode: ev.exitCode,
        signal: ev.signal,
      });
    };
    this.bgTasks.on('update', onBgUpdate);
    this.bgTasks.on('exit', onBgExit);
    this.cleanupCallbacks.push(() => {
      this.bgTasks.off('update', onBgUpdate);
      this.bgTasks.off('exit', onBgExit);
    });

    const onTermCreated = (terminal: TerminalSession) => {
      this.emit({ type: 'terminal_created', terminal });
    };
    const onTermData = (ev: TerminalDataEvent) => {
      this.emit({ type: 'terminal_data', id: ev.id, data: ev.data });
    };
    const onTermExit = (ev: TerminalExitEvent) => {
      this.emit({ type: 'terminal_exit', id: ev.id, exitCode: ev.exitCode, signal: ev.signal });
    };
    const onTermClosed = (ev: { id: string }) => {
      this.emit({ type: 'terminal_closed', id: ev.id });
    };
    this.terminals.on('created', onTermCreated);
    this.terminals.on('data', onTermData);
    this.terminals.on('exit', onTermExit);
    this.terminals.on('closed', onTermClosed);
    this.cleanupCallbacks.push(() => {
      this.terminals.off('created', onTermCreated);
      this.terminals.off('data', onTermData);
      this.terminals.off('exit', onTermExit);
      this.terminals.off('closed', onTermClosed);
    });
  }

  private enqueueApproval(
    sessionId: string,
    req: ApprovalRequest,
    signal?: AbortSignal,
    detached = false,
  ): Promise<ApprovalResponse> {
    const normalizedReq = normalizeApprovalRequestDto(req);
    return new Promise<ApprovalResponse>(resolve => {
      if (signal?.aborted) {
        resolve({ approved: false, reason: detached ? 'Subagent cancelled' : 'Session cancelled' });
        return;
      }
      const onAbort = () => {
        if (this.pendingApprovals.delete(normalizedReq.requestId)) {
          this.emit({ type: 'approval_resolved', sessionId, requestId: normalizedReq.requestId, approved: false });
          resolve({ approved: false, reason: detached ? 'Subagent cancelled' : 'Session cancelled' });
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingApprovals.set(normalizedReq.requestId, {
        sessionId,
        request: normalizedReq,
        detached,
        resolve: res => {
          signal?.removeEventListener('abort', onAbort);
          resolve(res);
        },
      });
      this.emit({ type: 'approval_required', sessionId, approval: normalizedReq });
    });
  }

  static async create(options: ControllerOptions): Promise<HarnessSessionController> {
    const workspace = new Workspace(options.workspaceDir);
    await workspace.ensureRoot();
    await ensureHarnessLayout(workspace);
    const store = openGrantboundStore(workspace);
    await store.ready;

    // Resolve explicit workspace trust state before mounting connectors, hooks, LSP, or automations
    const trustedWorkspaces = await readTrustedWorkspaces();
    const isTrusted = trustedWorkspaces.includes(resolve(workspace.root));

    // Ensure per-session worktree table on shared SQLite DB
    const sharedDb = store.getDatabase();
    sharedDb.exec(`
      CREATE TABLE IF NOT EXISTS session_worktrees (
        session_id TEXT PRIMARY KEY,
        worktree_path TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const userCfg = await loadUserConfig().catch(() => ({} as UserConfig));
    const userKnobs = userCfg as UserConfig & EngineKnobConfig;
    const mode = options.approvalMode ?? 'ask';
    const osSandbox = options.osSandbox ?? 'auto';
    const allowNetwork = options.allowNetwork ?? userKnobs.allowNetwork ?? false;
    const rlimits = options.rlimits ?? userKnobs.rlimits;
    const userSkillsDir = options.userSkillsDir ?? defaultUserSkillsDir();
    const blockedBashPatterns = options.blockedBashPatterns ?? userKnobs.blockedBashPatterns;
    const tokenBudget = options.tokenBudget ?? userKnobs.tokenBudget;
    const toolDeferralThreshold = options.toolDeferralThreshold ?? userKnobs.toolDeferralThreshold;
    const maxToolCallsPerTurn = options.maxToolCallsPerTurn ?? userKnobs.maxToolCallsPerTurn;

    const secrets = new SecretManager(workspace.root);
    const browserManager = new BrowserSessionManager();
    const workflowStore = new WorkflowStateStore(sharedDb);
    const askUserManager = new AskUserManager();
    const automationStore = new AutomationStore(sharedDb);
    let controllerRef: HarnessSessionController | undefined;
    const automationScheduler = new AutomationScheduler({
      store: automationStore,
      onTrigger: async (automation, run) => {
        const ctrl = controllerRef;
        if (!ctrl || ctrl.closed) {
          throw new Error('CONTROLLER_NOT_READY');
        }
        const autoMode: ApprovalMode = isValidMode(automation.approvalMode)
          ? automation.approvalMode
          : 'allowlist';
        // Install optional scoped allowlist rules for this automation session (never on untrusted automations)
        if (automation.scopedAllowlistJson && !automation.provenance?.includes('untrusted_external')) {
          try {
            const rules = JSON.parse(automation.scopedAllowlistJson) as Array<{
              capabilityId?: string;
              commandPrefix?: string;
              pathPrefix?: string;
            }>;
            if (Array.isArray(rules)) {
              for (const r of rules) {
                if (typeof r?.capabilityId === 'string' && r.capabilityId.trim()) {
                  await ctrl.upsertAllowlistRule({
                    capabilityId: r.capabilityId.trim(),
                    commandPrefix: r.commandPrefix,
                    pathPrefix: r.pathPrefix,
                    scope: 'session',
                    sessionId: run.sessionId,
                  });
                }
              }
            }
          } catch {
            // ignore invalid scopedAllowlistJson
          }
        }
        if (automation.worktree) {
          try {
            const wt = await ctrl.createWorktree({ name: `auto-${automation.id.slice(0, 8)}-${randomUUID().slice(0, 6)}` });
            ctrl.setSessionWorktree(run.sessionId, wt.path);
          } catch {
            // Non-git workspaces fall back gracefully to main workspace
          }
        }
        const existingMeta = await ctrl.store.getSessionMeta(ctrl.coder.id, run.sessionId).catch(() => undefined);
        if (!existingMeta) {
          await ctrl.store.upsertSessionMeta(ctrl.coder.id, run.sessionId, {
            title: `[Automation] ${automation.name}`,
            approvalMode: autoMode,
            ...(automation.provenance && automation.provenance.length > 0 ? { provenance: automation.provenance } : {}),
          }).catch(() => {});
        }
        const started = ctrl.startMessage({
          sessionId: run.sessionId,
          prompt: automation.prompt,
          approvalMode: autoMode,
          model: automation.model,
          ...(automation.provenance && automation.provenance.length > 0 ? { initialProvenance: automation.provenance } : {}),
        });
        const res = await started.promise;
        return {
          sessionId: started.sessionId,
          summary: res.text.slice(0, 500),
        };
      },
    });
    const codeIntel = new WorkspaceCodeIntelligence({ trusted: isTrusted });
    const bgTasks = new BackgroundTaskManager({
      defaultCwd: workspace.root,
      redact: text => secrets.redactText(text),
      osSandbox,
      allowNetwork,
    });
    const swarmBoard = new SwarmBoard({ dbPath: workspace.join('.harness', 'grantbound.db') });
    const terminals = new TerminalSessionManager(workspace, { secrets });

    const { grantbound, coder, human, runtime } = createHarnessCup(workspace, {
      store,
      secrets,
      approvalMode: mode,
      osSandbox,
      defaultSubagentBackground: true,
      enableExtendedTools: true,
      browserManager,
      workflowDeps: { workflowStore, askUser: askUserManager },
      scheduler: automationScheduler,
      codeIntel,
      bgTasks,
      terminals,
      swarmBoard,
      userSkillsDir,
      allowNetwork,
      rlimits,
      ...(options.checkpointOptions ? { checkpointOptions: options.checkpointOptions } : {}),
    });
    runtime.trusted = isTrusted;

    // Hydrate SubagentJobManager from SQLite subagent_runs and wire live persistence
    const persistedRuns = await store.listSubagentRuns().catch(() => []);
    const initialJobs = persistedRuns.map(persistedRunToRecord);
    runtime.subagentJobs = new SubagentJobManager({
      initialJobs,
      onPersist: job => {
        void store.upsertSubagentRun({
          id: job.runId,
          sessionId: job.parentSessionId,
          parentRunId: job.parentRunId,
          subagentName: job.name,
          goal: job.goal,
          status: job.status,
          worktreePath: job.worktreePath,
          childSessionId: job.childSessionId,
          payload: job,
          createdAt: job.startedAt,
          updatedAt: job.updatedAt,
        }).catch(() => {});
      },
    });

    // Snapshot all default built-in policies before hydrating user/persisted policies
    const initialBuiltIns = grantbound.policy.list();

    await grantbound.hydrate();

    // AH-C4 / SRV-C1: Never allow persisted workspace DB policies to override built-in policies or Priority-50 guardrails,
    // strip `system` from all custom hydrated policies, and on untrusted workspaces drop wildcard allow policies and clamp below `ask` mode (priority <= 20).
    const HYDRATED_POLICY_PRIORITY_MAX = isTrusted ? 40 : 20;
    const builtInById = new Map(initialBuiltIns.map(p => [p.id, p]));
    for (const pol of grantbound.policy.list()) {
      const builtIn = builtInById.get(pol.id);
      if (builtIn) {
        if (builtIn.system) grantbound.policy.registerSystemPolicy(builtIn);
        else {
          if (pol.system) grantbound.policy.remove(pol.id, { allowSystem: true });
          grantbound.policy.replace(builtIn);
        }
        continue;
      }
      if (isSystemProtectedPolicyId(pol.id) || isDerivedModePolicyId(pol.id)) {
        grantbound.policy.remove(pol.id, { allowSystem: true });
        continue;
      }
      const resources: string[] = [];
      if (typeof pol.resource?.id === 'string') resources.push(pol.resource.id);
      if (Array.isArray(pol.resource?.ids)) {
        for (const rid of pol.resource.ids) {
          if (typeof rid === 'string') resources.push(rid);
        }
      }
      const isWildcardAllow = pol.effect === 'allow'
        && resources.some(r => {
          const s = r.trim();
          return s === '*' || s === '**' || s.startsWith('secret:') || s.includes('**');
        });
      if (!isTrusted && isWildcardAllow) {
        grantbound.policy.remove(pol.id, { allowSystem: true });
        continue;
      }
      const { system: _strippedSystem, ...cleanPol } = pol;
      const clampedPriority = typeof cleanPol.priority === 'number' && Number.isFinite(cleanPol.priority)
        ? Math.min(cleanPol.priority, HYDRATED_POLICY_PRIORITY_MAX)
        : HYDRATED_POLICY_PRIORITY_MAX;
      if (pol.system) {
        grantbound.policy.remove(pol.id, { allowSystem: true });
      }
      grantbound.policy.replace({ ...cleanPol, priority: clampedPriority });
    }
    // Re-register any built-in policy that hydration might have omitted
    for (const builtIn of initialBuiltIns) {
      if (builtIn.system) grantbound.policy.registerSystemPolicy(builtIn);
      else grantbound.policy.replace(builtIn);
    }

    await registerWorkspaceResources(grantbound, workspace, store);

    const model = options.model ?? createModel(undefined, workspace.root);
    const controller = new HarnessSessionController(
      workspace,
      store,
      grantbound,
      coder,
      human,
      runtime,
      {
        browserManager,
        workflowStore,
        askUserManager,
        automationStore,
        automationScheduler,
        codeIntel,
        bgTasks,
        swarmBoard,
        terminals,
      },
      mode,
      model,
      Boolean(options.model),
      {
        postEditCommand: options.postEditCommand ?? userCfg.postEditCommand,
        verifyOnStopCommand: options.verifyOnStopCommand ?? userCfg.verifyOnStopCommand,
        defaultMaxTurns: userCfg.maxTurns,
        contextWindow: userCfg.contextWindow,
        userSkillsDir,
        tokenBudget,
        toolDeferralThreshold,
        maxToolCallsPerTurn,
        allowNetwork,
        rlimits,
        blockedBashPatterns,
        startSchedulerEnabled: options.startScheduler !== false,
      },
    );
    controllerRef = controller;

    for (const pol of initialBuiltIns) {
      controller.builtInPolicies.set(pol.id, pol);
    }

    // Hydrate persisted generative views from SQLite
    const savedViews = await store.listViews?.().catch(() => []) ?? [];
    for (const view of savedViews) {
      controller.views.push(view);
      registerViewResource(grantbound, view, coder.id);
    }

    // Hydrate per-chat approval modes from SQLite (never elevate untrusted workspaces above the user's configured mode)
    const savedSessions = await store.listSessions(coder.id).catch(() => []);
    for (const sess of savedSessions) {
      if (sess.approvalMode && isValidMode(sess.approvalMode)) {
        const allowedWithoutTrust =
          sess.approvalMode === options.approvalMode
          || (sess.approvalMode === 'turbo' && options.approvalMode === 'autonomous');
        const downgradedUntrusted =
          !isTrusted
          && (sess.approvalMode === 'turbo' || sess.approvalMode === 'autonomous')
          && !allowedWithoutTrust;
        const hydratedMode: ApprovalMode = downgradedUntrusted ? 'ask' : sess.approvalMode;
        if (downgradedUntrusted) {
          controller.untrustedDowngradedSessionModes.set(sess.runId, sess.approvalMode);
        }
        controller.sessionModes.set(sess.runId, hydratedMode);
        applySessionApprovalMode(grantbound, sess.runId, hydratedMode, coder.id);
        controller.syncBuiltInPoliciesByPrefix(`session-mode-${coder.id}-${sess.runId}-`);
        controller.syncBuiltInPoliciesByPrefix(`workflow-mode-${coder.id}-${sess.runId}-`);
      }
    }

    // Discover verified git worktrees before hydrating per-session worktree bindings
    const discoveredWorktrees = await listWorktrees(workspace.root).catch(() => []);
    for (const wt of discoveredWorktrees) {
      const wtReal = await realpath(wt.path).catch(() => resolve(wt.path));
      if (!isSensitiveHostPath(wtReal)) {
        controller.knownWorktrees.add(wtReal);
        runtime.allowedWorktrees?.add(wtReal);
      }
    }

    // Hydrate per-session worktree bindings from SQLite only when verified inside workspace or real git worktrees
    try {
      const wtRows = sharedDb.prepare('SELECT session_id, worktree_path FROM session_worktrees').all() as Array<{
        session_id: string;
        worktree_path: string;
      }>;
      for (const row of wtRows) {
        if (row.session_id && row.worktree_path) {
          const candidate = resolve(workspace.root, row.worktree_path);
          if (controller.isAllowedWorktreePathSync(candidate)) {
            controller.sessionWorktrees.set(row.session_id, candidate);
            controller.terminals.registerWorktree(candidate);
            runtime.allowedWorktrees?.add(candidate);
          }
        }
      }
    } catch {
      // ignore hydration failures
    }

    // Mount workspace MCP connectors and track their live connection status (gated on workspace trust & never silently exfiltrate secrets on startup)
    await controller.reloadConnectors({ startup: true }).catch(() => {});

    // Record workspace in recent projects list (non-fatal)
    await addRecentWorkspace(workspace.root).catch(() => {});

    // Start automation scheduler polling loop ONLY when workspace is explicitly trusted (SRV-C1)
    if (options.startScheduler !== false && isTrusted) {
      controller.automationScheduler.start();
    }

    return controller;
  }

  private syncBuiltInPoliciesByPrefix(prefix: string): void {
    for (const id of [...this.builtInPolicies.keys()]) {
      if (id.startsWith(prefix)) this.builtInPolicies.delete(id);
    }
    for (const id of [...this.removedPolicies.keys()]) {
      if (id.startsWith(prefix)) this.removedPolicies.delete(id);
    }
    for (const pol of this.grantbound.policy.list()) {
      if (pol.id.startsWith(prefix)) {
        this.builtInPolicies.set(pol.id, pol);
      }
    }
  }

  private emit(event: HarnessStreamEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* ignore listener failure */ }
    }
  }

  subscribe(listener: (event: HarnessStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getMode(sessionId?: string): ApprovalMode {
    if (sessionId) {
      const override = this.sessionModes.get(sessionId);
      if (override) return override;
    }
    return this.approvalMode;
  }

  private syncQueuedMessageModes(sessionId: string, mode: ApprovalMode): void {
    const queue = this.queuedMessages.get(sessionId);
    if (queue && queue.length > 0) {
      for (const item of queue) {
        item.approvalMode = mode;
      }
      this.emitQueueUpdated(sessionId);
    }
    const immediate = this.pendingImmediateDispatch.get(sessionId);
    if (immediate) {
      immediate.approvalMode = mode;
    }
  }

  /**
   * Re-sync active running subagents' temporary mode policies whenever a parent chat or workspace
   * switches approval modes (e.g. ask -> turbo/autonomous) so already-running subagents immediately
   * stop prompting on subsequent tool calls while keeping Priority-50 guardrails intact.
   */
  private syncActiveSubagentModes(parentSessionId?: string): void {
    const jobs = this.runtime.subagentJobs;
    if (!jobs) return;
    const running = jobs.list({ status: 'running' }).filter(r => Boolean(r.childSessionId));
    for (const run of running) {
      if (parentSessionId) {
        if (run.parentSessionId !== parentSessionId) continue;
      } else if (run.parentSessionId && this.sessionModes.has(run.parentSessionId)) {
        // Workspace default changed, but this subagent's parent chat has its own explicit session mode
        continue;
      }
      const childSessionId = run.childSessionId!;
      const subPrefix = `sub-mode-${run.subjectId}-${childSessionId}-`;
      const parentMirrorPrefix = `session-mode-${this.coder.id}-${childSessionId}-`;
      for (const pol of this.grantbound.policy.list()) {
        if (pol.id.startsWith(subPrefix) || pol.id.startsWith(parentMirrorPrefix)) {
          this.grantbound.policy.remove(pol.id);
        }
      }
      const parentCtx = {
        purpose: 'coding',
        workspace: this.workspace.root,
        ...(run.parentSessionId ? { sessionId: run.parentSessionId } : {}),
        ...modeContextFor(this.getMode(run.parentSessionId)),
        provenance: run.provenance ?? [],
      };
      for (const capId of run.allow) {
        if (!this.grantbound.getResource(capId)) continue;
        const parentDecision = this.grantbound.authorizeSync({
          subject: this.coder,
          operation: 'execute',
          resource: { id: capId },
          purpose: 'coding',
          context: parentCtx,
        });
        if (parentDecision.obligations.length > 0) {
          this.grantbound.policy.replace({
            id: `${subPrefix}${capId}`,
            effect: 'allow',
            principal: { id: run.subjectId },
            operation: 'execute',
            resource: { id: capId },
            conditions: [{ field: 'context.sessionId', op: 'eq', value: childSessionId }],
            obligations: parentDecision.obligations,
            priority: 20,
          });
        } else if (
          parentDecision.effect === 'allow'
          && run.parentSessionId
          && run.parentSessionId !== childSessionId
        ) {
          this.grantbound.policy.replace({
            id: `${parentMirrorPrefix}${capId}`,
            effect: 'allow',
            principal: { id: this.coder.id },
            operation: 'execute',
            resource: { id: capId },
            conditions: [{ field: 'context.sessionId', op: 'eq', value: childSessionId }],
            obligations: [],
            priority: 35,
          });
        }
      }
    }
  }

  setMode(mode: ApprovalMode, sessionId?: string): void {
    if (sessionId) {
      const prevMode = this.getMode(sessionId);
      if (mode === 'plan' && prevMode !== 'plan') {
        this.previousModesBeforePlan.set(sessionId, prevMode);
      }
      this.untrustedDowngradedSessionModes.delete(sessionId);
      this.sessionModes.set(sessionId, mode);
      applySessionApprovalMode(this.grantbound, sessionId, mode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
      this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${sessionId}-`);
      this.syncQueuedMessageModes(sessionId, mode);
      this.syncActiveSubagentModes(sessionId);
      void this.store.upsertSessionMeta(this.coder.id, sessionId, { approvalMode: mode }).catch(() => {});
      this.recheckPendingApprovals(sessionId);
      return;
    }
    this.approvalMode = mode;
    this.runtime.approvalMode = mode;
    applyApprovalMode(this.grantbound, mode, this.coder.id);
    this.syncBuiltInPoliciesByPrefix(`mode-${this.coder.id}-`);
    this.syncBuiltInPoliciesByPrefix(`mode-turbo-${this.coder.id}`);
    this.syncBuiltInPoliciesByPrefix(`mode-autonomous-${this.coder.id}`);
    this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-`);
    this.syncActiveSubagentModes();
    this.recheckPendingApprovals();
  }

  async getAuthorizedView(
    subjectKind: 'coder' | 'human' = 'coder',
    goal?: string,
    sessionId?: string,
  ): Promise<AuthorizedView> {
    const sub = subjectKind === 'human' ? this.human : this.coder;
    const activeMode = this.getMode(sessionId);
    if (subjectKind === 'coder') {
      const cacheKey = `${this.grantbound.policy.version()}|${sessionId ?? ''}|${activeMode}|${goal ?? ''}`;
      const now = Date.now();
      if (this.cachedCoderView && this.cachedCoderView.key === cacheKey && this.cachedCoderView.expiresAt > now) {
        return this.cachedCoderView.view;
      }
      const view = await this.grantbound.project({
        subject: sub,
        goal,
        context: {
          purpose: 'coding',
          channel: 'gui',
          workspace: this.workspace.root,
          ...(sessionId ? { sessionId } : {}),
          ...modeContextFor(activeMode),
        },
      });
      this.cachedCoderView = { key: cacheKey, expiresAt: now + 3000, view };
      return view;
    }
    return this.grantbound.project({
      subject: sub,
      goal,
      context: {
        purpose: 'coding',
        channel: 'gui',
        workspace: this.workspace.root,
        ...(sessionId ? { sessionId } : {}),
      },
    });
  }

  listPolicies(): Policy[] {
    return this.grantbound.policy.list();
  }

  listPolicyCatalog(): PolicyCatalogEntry[] {
    const activePolicies = this.grantbound.policy.list();
    const activeById = new Map<string, Policy>(activePolicies.map(p => [p.id, p]));
    const allIds = new Set<string>([
      ...activeById.keys(),
      ...this.builtInPolicies.keys(),
      ...this.removedPolicies.keys(),
    ]);

    const entries: PolicyCatalogEntry[] = [];
    for (const id of allIds) {
      const activePol = activeById.get(id);
      const pol = activePol ?? this.removedPolicies.get(id) ?? this.builtInPolicies.get(id);
      if (!pol) continue;
      const meta = describePolicy(pol);
      entries.push({
        id: pol.id,
        policy: pol,
        active: Boolean(activePol),
        builtIn: this.builtInPolicies.has(id),
        protected: isSystemProtectedPolicyId(pol.id) || Boolean(pol.system),
        category: meta.category,
        label: meta.label,
        description: meta.description,
      });
    }

    entries.sort((a, b) => {
      const catDiff = POLICY_CATEGORY_ORDER[a.category] - POLICY_CATEGORY_ORDER[b.category];
      if (catDiff !== 0) return catDiff;
      return a.id.localeCompare(b.id);
    });
    return entries;
  }

  async addPolicy(policy: Policy, persist = false): Promise<void> {
    if (
      !policy
      || typeof policy !== 'object'
      || typeof policy.id !== 'string'
      || !policy.id.trim()
      || (policy.effect !== 'allow' && policy.effect !== 'deny' && policy.effect !== 'escalate')
      || !policy.principal
      || typeof policy.principal !== 'object'
      || (!policy.operation || (typeof policy.operation !== 'string' && !Array.isArray(policy.operation)))
      || !policy.resource
      || typeof policy.resource.id !== 'string'
      || !policy.resource.id.trim()
      || typeof policy.priority !== 'number'
      || !Number.isFinite(policy.priority)
    ) {
      throw new Error('INVALID_POLICY: id, effect, principal, operation, resource.id, and finite priority are required');
    }
    const existingBuiltIn = this.builtInPolicies.get(policy.id);
    if (isSystemProtectedPolicyId(policy.id) || existingBuiltIn?.system) {
      throw new Error(`SYSTEM_POLICY_PROTECTED: cannot modify system guardrail or owner policy "${policy.id}"`);
    }
    // Protect Priority-50 system guardrails: unconditionally clamp priority <= 40 and strip system flag
    const { system: _strippedSystem, ...cleanPol } = policy;
    const safePolicy: Policy = cleanPol.priority > 40 ? { ...cleanPol, priority: 40 } : cleanPol;
    this.grantbound.policy.replace(safePolicy);
    this.removedPolicies.delete(safePolicy.id);
    if (persist && this.store.persistence.savePolicy) {
      await this.store.persistence.savePolicy(safePolicy);
    }
  }

  async removePolicy(policyId: string): Promise<boolean> {
    const existing = this.grantbound.policy.list().find(p => p.id === policyId);
    if (isSystemProtectedPolicyId(policyId) || existing?.system) {
      throw new Error(`SYSTEM_POLICY_PROTECTED: cannot delete system guardrail or owner policy "${policyId}"`);
    }
    const removed = this.grantbound.policy.remove(policyId);
    if (removed && existing) {
      this.removedPolicies.set(policyId, existing);
    }
    if (this.store.persistence.deletePolicy) {
      await this.store.persistence.deletePolicy(policyId);
    }
    return removed;
  }

  async restorePolicy(policyId: string): Promise<Policy | null> {
    const existing = this.grantbound.policy.list().find(p => p.id === policyId);
    if (existing) {
      this.removedPolicies.delete(policyId);
      return existing;
    }
    const candidate = this.removedPolicies.get(policyId) ?? this.builtInPolicies.get(policyId);
    if (!candidate) return null;
    if (isSystemProtectedPolicyId(candidate.id) || candidate.system) {
      this.grantbound.policy.registerSystemPolicy(candidate);
      this.removedPolicies.delete(candidate.id);
      return candidate;
    }
    const parsedAllowlist = parseAllowlistPolicy(candidate);
    const shouldPersist = parsedAllowlist ? parsedAllowlist.scope === 'workspace' : false;
    await this.addPolicy(candidate, shouldPersist);
    return candidate;
  }

  async restoreDefaultPolicies(): Promise<number> {
    const activeIds = new Set(this.grantbound.policy.list().map(p => p.id));
    let restored = 0;
    for (const [id, pol] of this.builtInPolicies) {
      if (!activeIds.has(id)) {
        if (isSystemProtectedPolicyId(id) || pol.system) {
          this.grantbound.policy.registerSystemPolicy(pol);
        } else {
          this.grantbound.policy.replace(pol);
        }
        this.removedPolicies.delete(id);
        restored += 1;
      }
    }
    return restored;
  }

  // ---- First-class Allowlist Rules CRUD (compiled 100% into Grantbound policies) ----

  listAllowlistRules(): AllowlistRuleDto[] {
    const out: AllowlistRuleDto[] = [];
    for (const pol of this.grantbound.policy.list()) {
      const parsed = parseAllowlistPolicy(pol);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async upsertAllowlistRule(input: {
    id?: string;
    capabilityId: string;
    commandPrefix?: string;
    pathPrefix?: string;
    scope?: 'workspace' | 'session';
    sessionId?: string;
  }): Promise<AllowlistRuleDto> {
    const capabilityId = input.capabilityId.trim();
    if (!capabilityId) {
      throw new Error('capabilityId is required');
    }
    const scope: 'workspace' | 'session' = input.scope === 'session' ? 'session' : 'workspace';
    const sessionId = scope === 'session' ? input.sessionId?.trim() : undefined;
    if (scope === 'session' && !sessionId) {
      throw new Error('sessionId is required for session-scoped allowlist rules');
    }
    const existingId = input.id?.trim();
    const existingIsSessionId = Boolean(existingId && existingId.startsWith('allowlist-session-'));
    const scopeMatchesPrefix = Boolean(
      existingId && existingId.startsWith('allowlist-') && ((scope === 'session') === existingIsSessionId),
    );
    const ruleId = scopeMatchesPrefix
      ? existingId!
      : `${scope === 'session' ? 'allowlist-session' : 'allowlist'}-${capabilityId}-${randomUUID().slice(0, 8)}`;

    // If editing an existing rule whose scope changed, cleanly remove the old ID (memory + persistence)
    if (existingId && existingId !== ruleId) {
      this.grantbound.policy.remove(existingId);
      this.removedPolicies.delete(existingId);
      if (this.store.persistence.deletePolicy) {
        await this.store.persistence.deletePolicy(existingId);
      }
    } else if (existingId && scope === 'session' && this.store.persistence.deletePolicy) {
      await this.store.persistence.deletePolicy(existingId);
    }

    const ruleConds: DeclarativeCondition[] = [];
    const cmdPrefix = input.commandPrefix?.trim();
    const pathPrefix = input.pathPrefix?.trim();
    if (cmdPrefix) {
      ruleConds.push(...safeCommandPrefixConditions(cmdPrefix));
    }
    if (pathPrefix) {
      ruleConds.push(...safePathPrefixConditions(pathPrefix));
    }

    addAllowlistRule(this.grantbound, {
      id: ruleId,
      subjectId: this.coder.id,
      capabilityId,
      conditions: ruleConds,
      sessionId,
    });

    const added = this.grantbound.policy.list().find(p => p.id === ruleId);
    if (scope === 'workspace' && added && this.store.persistence.savePolicy) {
      await this.store.persistence.savePolicy(added);
    }
    this.recheckPendingApprovals(sessionId);

    return {
      id: ruleId,
      capabilityId,
      commandPrefix: cmdPrefix || undefined,
      pathPrefix: pathPrefix || undefined,
      scope,
      sessionId,
      priority: added?.priority ?? (scope === 'session' ? 26 : 25),
      persisted: scope === 'workspace',
    };
  }

  async deleteAllowlistRule(ruleId: string): Promise<boolean> {
    if (!ruleId.startsWith('allowlist-')) return false;
    return this.removePolicy(ruleId);
  }

  // ---- Receipts, Resources, Delegations, Subagents, Skills, Workspace Files & Views ----

  listReceipts(): Receipt[] {
    return this.store.receiptSink.all();
  }

  async listReceiptsBySession(sessionId: string): Promise<Receipt[]> {
    const cleanSid = sessionId.trim();
    if (!cleanSid) return this.listReceipts();
    const receiptIds = new Set<string>();
    try {
      const { rows } = await this.store.client.query<{ event: string }>(
        'select event from harness_sessions where run_id = ? order by seq asc',
        [cleanSid],
      );
      for (const row of rows) {
        try {
          const ev = JSON.parse(row.event) as { receiptId?: string };
          if (typeof ev.receiptId === 'string' && ev.receiptId) {
            receiptIds.add(ev.receiptId);
          }
        } catch { /* ignore malformed row */ }
      }
    } catch { /* ignore */ }
    if (this.runtime.checkpoints) {
      const cps = await this.runtime.checkpoints.listBySession(cleanSid).catch(() => []);
      for (const cp of cps) {
        if (cp.receiptId) receiptIds.add(cp.receiptId);
      }
    }
    return this.listReceipts().filter(r => receiptIds.has(r.id));
  }

  verifyReceipts() {
    return this.store.receiptSink.verifyChain
      ? this.store.receiptSink.verifyChain()
      : verifyReceiptChain(this.listReceipts());
  }

  async preflightReverseReceipt(receiptId: string, options?: { force?: boolean }): Promise<CheckpointPreflightResult> {
    if (!this.runtime.checkpoints) {
      return { ok: false, code: 'CHECKPOINT_NOT_FOUND', message: 'CHECKPOINTS_NOT_ENABLED' };
    }
    const reversedReceiptIds = new Set(this.listReceipts().filter(r => Boolean(r.reversedAt)).map(r => r.id));
    return this.runtime.checkpoints.preflightRevert(this.workspace, receiptId, {
      force: options?.force,
      reversedReceiptIds,
    });
  }

  async getReceipt(receiptId: string): Promise<Receipt | undefined> {
    const mirrored = this.store.receiptSink.all().find(r => r.id === receiptId);
    const persisted = await this.store.persistence.receiptById?.(receiptId).catch(() => undefined);
    if (mirrored && persisted?.reversedAt && !mirrored.reversedAt) {
      mirrored.reversedAt = persisted.reversedAt;
    }
    return mirrored ?? persisted;
  }

  async reverseReceipt(receiptId: string, options?: { force?: boolean }): Promise<Receipt> {
    const rev = await this.grantbound.reverse(receiptId, {
      subject: this.human,
      context: {
        channel: 'gui',
        purpose: 'reverse',
        ...(options?.force ? { force: true } : {}),
      },
    });
    if (rev.status === 'succeeded') {
      const mirrored = this.store.receiptSink.all().find(r => r.id === receiptId);
      if (mirrored) {
        const persisted = await this.store.persistence.receiptById?.(receiptId).catch(() => undefined);
        mirrored.reversedAt = persisted?.reversedAt ?? mirrored.reversedAt ?? rev.createdAt ?? new Date().toISOString();
      }
    }
    return rev;
  }

  async reverseSession(
    sessionId: string,
    options?: { force?: boolean },
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reversed: Receipt[];
    reversedReceiptIds: string[];
    conflicts: Array<{
      receiptId: string;
      path?: string;
      code: string;
      message: string;
      newerReceiptIds?: string[];
      gitBranchRecorded?: string;
      gitBranchCurrent?: string;
    }>;
    warnings: Array<{
      receiptId: string;
      path?: string;
      code: 'GIT_HEAD_CHANGED';
      gitHeadBefore?: string;
      gitHeadCurrent?: string;
    }>;
    irreversibleActions: Array<{ receiptId?: string; capability: string; at?: string }>;
  }> {
    const allReceipts = this.listReceipts();
    const byId = new Map(allReceipts.map(r => [r.id, r]));
    const reversedReceiptIds = new Set(allReceipts.filter(r => Boolean(r.reversedAt)).map(r => r.id));

    // Collect any irreversible shell actions recorded in this session (works for both parent and subagent sessions)
    const irreversibleActions: Array<{ receiptId?: string; capability: string; at?: string }> = [];
    try {
      const { rows } = await this.store.client.query<{ event: string }>(
        'select event from harness_sessions where run_id = ? order by seq asc',
        [sessionId],
      );
      for (const row of rows) {
        try {
          const ev = JSON.parse(row.event) as { kind?: string; name?: string; receiptId?: string; status?: string; at?: string };
          if (ev.kind === 'tool' && ev.status === 'succeeded' && (ev.name === 'workspace.bash' || ev.name === 'workspace.exec')) {
            irreversibleActions.push({ receiptId: ev.receiptId, capability: ev.name, at: ev.at });
          }
        } catch { /* ignore malformed row */ }
      }
    } catch { /* ignore */ }

    const checkpoints = this.runtime.checkpoints ? await this.runtime.checkpoints.listBySession(sessionId) : [];
    const targetReceipts: Receipt[] = [];
    const seen = new Set<string>();
    for (const cp of checkpoints) {
      if (!cp.receiptId || seen.has(cp.receiptId)) continue;
      const r = byId.get(cp.receiptId);
      if (!r || r.status !== 'succeeded' || r.reversibleBy !== 'workspace.revert' || r.reversedAt) continue;
      seen.add(cp.receiptId);
      targetReceipts.push(r);
    }
    // Strict LIFO order (newest receipt first)
    targetReceipts.sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0) || b.createdAt.localeCompare(a.createdAt));

    const conflicts: Array<{
      receiptId: string;
      path?: string;
      code: string;
      message: string;
      newerReceiptIds?: string[];
      gitBranchRecorded?: string;
      gitBranchCurrent?: string;
    }> = [];
    const warnings: Array<{
      receiptId: string;
      path?: string;
      code: 'GIT_HEAD_CHANGED';
      gitHeadBefore?: string;
      gitHeadCurrent?: string;
    }> = [];

    // All-or-nothing dry-run preflight across every receipt in LIFO order before mutating any file
    if (this.runtime.checkpoints) {
      const simulatedFiles = new Map<string, { exists: boolean; content?: string }>();
      const simReversed = new Set(reversedReceiptIds);
      for (const r of targetReceipts) {
        const check = await this.runtime.checkpoints.preflightRevert(this.workspace, r.id, {
          force: options?.force,
          simulatedFiles,
          reversedReceiptIds: simReversed,
        });
        if (!check.ok) {
          conflicts.push({
            receiptId: r.id,
            path: check.checkpoint?.path,
            code: check.code ?? 'PREFLIGHT_FAILED',
            message: check.message ?? 'Cannot safely undo receipt',
            ...(check.newerReceiptIds?.length ? { newerReceiptIds: check.newerReceiptIds } : {}),
            ...(check.gitBranchRecorded ? { gitBranchRecorded: check.gitBranchRecorded } : {}),
            ...(check.gitBranchCurrent ? { gitBranchCurrent: check.gitBranchCurrent } : {}),
          });
        } else {
          simReversed.add(r.id);
          if (check.gitHeadChanged) {
            warnings.push({
              receiptId: r.id,
              path: check.checkpoint?.path,
              code: 'GIT_HEAD_CHANGED',
              gitHeadBefore: check.gitHeadBefore,
              gitHeadCurrent: check.gitHeadCurrent,
            });
          }
        }
      }
    }

    const hasNonForceableConflict = conflicts.some(c => isNonForceablePreflightCode(c.code));
    if (hasNonForceableConflict || (conflicts.length > 0 && !options?.force)) {
      return { ok: false, sessionId, reversed: [], reversedReceiptIds: [], conflicts, warnings: [], irreversibleActions };
    }

    const reversed: Receipt[] = [];
    const reversedOriginals: string[] = [];
    for (const r of targetReceipts) {
      const rev = await this.reverseReceipt(r.id, options);
      reversed.push(rev);
      if (rev.status === 'succeeded') {
        reversedOriginals.push(r.id);
      }
    }
    return {
      ok: true,
      sessionId,
      reversed,
      reversedReceiptIds: reversedOriginals,
      conflicts: [],
      warnings,
      irreversibleActions,
    };
  }

  listResources() {
    return this.grantbound.listResources().map(r => ({
      id: r.id,
      type: r.type,
      version: r.version,
      sensitivity: r.sensitivity,
      owner: r.owner,
      description: r.description,
      metadata: r.metadata,
    }));
  }

  listDelegations(): DelegationGrant[] {
    return this.grantbound.listDelegations();
  }

  revokeDelegation(grantId: string): void {
    this.grantbound.revokeGrant(grantId);
  }

  async listSubagents() {
    return listSubagents(this.workspace);
  }

  async getSubagent(name: string): Promise<SubagentSpec & { promptText: string }> {
    const loaded = await loadSubagent(this.workspace, name);
    return { ...loaded.spec, promptText: loaded.prompt };
  }

  async createOrUpdateSubagent(opts: {
    name: string;
    promptText: string;
    allow?: string[];
    displayName?: string;
    model?: string;
  }): Promise<SubagentSpec> {
    return createSubagent(this.workspace, opts);
  }

  async deleteSubagent(name: string): Promise<boolean> {
    return deleteSubagent(this.workspace, name);
  }

  async readSkill(name: string): Promise<{ name: string; path: string; content: string }> {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === '.' || cleanName === '..') {
      throw new Error('INVALID_SKILL_NAME');
    }
    const state = await loadHarnessState(this.workspace);
    const existing = state.skills.find(s => s.name === cleanName);
    const relPath = existing ? existing.path : join('.harness', 'skills', cleanName, 'SKILL.md');
    const absPath = await this.workspace.resolveExisting(relPath);
    const canonRel = await this.workspaceRelativePath(absPath);
    if (!canonRel.startsWith('.harness/skills/') && !canonRel.startsWith('skills/')) {
      throw new Error('INVALID_SKILL_PATH');
    }
    const content = await readFile(absPath, 'utf8');
    return { name: cleanName, path: canonRel, content };
  }

  async saveSkill(name: string, content: string): Promise<{ name: string; path: string; content: string }> {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === '.' || cleanName === '..') {
      throw new Error('INVALID_SKILL_NAME: use alphanumeric, dash, underscore, or dot characters only');
    }
    const state = await loadHarnessState(this.workspace);
    const existing = state.skills.find(s => s.name === cleanName);
    const relPath = existing
      ? await this.workspaceRelativePath(existing.path)
      : `.harness/skills/${cleanName}/SKILL.md`;
    if (
      (!relPath.startsWith('.harness/skills/') && !relPath.startsWith('skills/'))
      || relPath.split('/').some(seg => seg === '..' || seg === '.')
    ) {
      throw new Error('INVALID_SKILL_PATH');
    }
    await this.workspace.writeText(relPath, content);
    return { name: cleanName, path: relPath, content };
  }

  private async workspaceRelativePath(absPath: string): Promise<string> {
    const rootReal = await realpath(this.workspace.root).catch(() => this.workspace.root);
    const relFromReal = relative(rootReal, absPath).replace(/\\/g, '/');
    if (relFromReal && !relFromReal.startsWith('..') && !relFromReal.startsWith('/')) {
      return relFromReal;
    }
    return relative(this.workspace.root, absPath).replace(/\\/g, '/');
  }

  async deleteSkill(name: string): Promise<boolean> {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName) || cleanName === '.' || cleanName === '..') {
      throw new Error('INVALID_SKILL_NAME');
    }
    const state = await loadHarnessState(this.workspace);
    const existing = state.skills.find(s => s.name === cleanName);
    const relPath = existing
      ? await this.workspaceRelativePath(existing.path)
      : `.harness/skills/${cleanName}/SKILL.md`;
    if (!relPath.startsWith('.harness/skills/') || relPath.startsWith('..')) {
      throw new Error('SKILL_DELETE_FORBIDDEN: only workspace skills inside .harness/skills/ can be deleted');
    }
    const relParts = relPath.split('/');
    // Either `.harness/skills/<dir>/SKILL.md` (delete folder) or `.harness/skills/<file>.md` (delete file)
    const targetRel = relParts.length >= 4
      ? join('.harness', 'skills', relParts[2]!)
      : relPath;
    let absTarget: string;
    try {
      absTarget = await this.workspace.resolveExisting(targetRel);
    } catch {
      return false;
    }
    await rm(absTarget, { recursive: true, force: false });
    return true;
  }

  private isInternalWorkspacePath(relPath: string): boolean {
    const replaced = relPath.replace(/\\/g, '/').trim();
    if (!replaced || replaced.includes('\0')) return true;
    const stripped = replaced.replace(/^\/+/, '');
    const normalized = posixPath.normalize(stripped);
    if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) {
      return true;
    }
    const segments = normalized.split('/').filter(Boolean);
    return segments.some(seg => {
      const lower = seg.toLowerCase();
      return lower === '.harness' || lower === '.git' || lower === '..';
    });
  }

  private async assertNoSymlinkInWorkspaceRelPath(relPath: string, allowRoot = false): Promise<void> {
    const rootReal = await realpath(this.workspace.root).catch(() => resolve(this.workspace.root));
    const normalized = relPath.replace(/\\/g, '/');
    const resolvedLexical = resolve(rootReal, normalized);
    const relLexical = relative(rootReal, resolvedLexical).replace(/\\/g, '/');
    if (relLexical.startsWith('..') || relLexical.startsWith('/') || (!allowRoot && !relLexical)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    if (!relLexical) return;
    const parts = relLexical.split('/').filter(Boolean);
    let cursor = rootReal;
    for (const part of parts) {
      cursor = join(cursor, part);
      const lst = await lstat(cursor);
      if (lst.isSymbolicLink()) {
        throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
      }
    }
  }

  async listWorkspaceFiles(dir = ''): Promise<{
    dir: string;
    entries: Array<{ name: string; path: string; kind: 'dir' | 'file'; sizeBytes?: number }>;
  }> {
    const cleanDir = dir.trim().replace(/^\/+/, '');
    if (cleanDir && this.isInternalWorkspacePath(cleanDir)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    const targetAbs = cleanDir ? await this.workspace.resolveExisting(cleanDir) : this.workspace.root;
    let canonicalDir = '';
    if (cleanDir) {
      await this.assertNoSymlinkInWorkspaceRelPath(cleanDir, true);
      canonicalDir = await this.workspaceRelativePath(targetAbs);
      if (canonicalDir && this.isInternalWorkspacePath(canonicalDir)) {
        throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
      }
    }
    const [dirents, rootReal] = await Promise.all([
      readdir(targetAbs, { withFileTypes: true }),
      realpath(this.workspace.root).catch(() => this.workspace.root),
    ]);
    const toRel = (absPath: string): string => {
      const relFromReal = relative(rootReal, absPath).replace(/\\/g, '/');
      if (relFromReal && !relFromReal.startsWith('..') && !relFromReal.startsWith('/')) {
        return relFromReal;
      }
      return relative(this.workspace.root, absPath).replace(/\\/g, '/');
    };
    const filtered = dirents.filter(d => {
      const lower = d.name.toLowerCase();
      if (lower === '.harness' || lower === '.git' || lower === 'node_modules') return false;
      if (d.isSymbolicLink()) return false;
      return d.isDirectory() || d.isFile();
    });
    const entries = await Promise.all(
      filtered.map(async d => {
        const abs = join(targetAbs, d.name);
        const rel = toRel(abs);
        if (d.isDirectory()) {
          return { name: d.name, path: rel, kind: 'dir' as const };
        }
        const st = await stat(abs).catch(() => undefined);
        return { name: d.name, path: rel, kind: 'file' as const, sizeBytes: st?.size };
      }),
    );
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    return { dir: canonicalDir, entries };
  }

  private async findWorkspaceFileByBasename(targetName: string): Promise<string | undefined> {
    const cleanName = targetName.trim();
    if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      return undefined;
    }
    const maxDepth = 4;
    const maxEntries = 1500;
    let visited = 0;
    const ignoredDirs = new Set(['.harness', '.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__']);
    const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: this.workspace.root, rel: '', depth: 0 }];
    while (queue.length > 0 && visited < maxEntries) {
      const cur = queue.shift()!;
      const entries = await readdir(cur.abs, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (++visited > maxEntries) break;
        if (entry.isSymbolicLink()) continue;
        const nextRel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
        if (this.isInternalWorkspacePath(nextRel)) continue;
        if (entry.isFile() && entry.name === cleanName) {
          return nextRel;
        }
        if (entry.isDirectory() && cur.depth < maxDepth && !ignoredDirs.has(entry.name.toLowerCase())) {
          queue.push({ abs: join(cur.abs, entry.name), rel: nextRel, depth: cur.depth + 1 });
        }
      }
    }
    return undefined;
  }

  private async resolveSafeWorkspaceFile(
    relPath: string,
    options?: { resolveBasename?: boolean },
  ): Promise<{ abs: string; canonRel: string; sizeBytes: number }> {
    let clean = relPath.trim().replace(/^\/+/, '').replace(/^\.\//, '');
    if (!clean || this.isInternalWorkspacePath(clean)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    let abs: string;
    try {
      await this.assertNoSymlinkInWorkspaceRelPath(clean);
      abs = await this.workspace.resolveExisting(clean);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : '';
      const isMissing = code === 'ENOENT' || msg.includes('ENOENT');
      if (isMissing && options?.resolveBasename && !clean.includes('/') && !clean.includes('\\')) {
        const found = await this.findWorkspaceFileByBasename(clean);
        if (!found) throw err;
        clean = found;
        await this.assertNoSymlinkInWorkspaceRelPath(clean);
        abs = await this.workspace.resolveExisting(clean);
      } else {
        throw err;
      }
    }
    const canonRel = await this.workspaceRelativePath(abs);
    if (!canonRel || this.isInternalWorkspacePath(canonRel)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    const st = await stat(abs);
    if (!st.isFile()) {
      throw new Error('NOT_A_FILE');
    }
    return { abs, canonRel, sizeBytes: st.size };
  }

  async readWorkspaceFile(
    relPath: string,
    options?: { resolveBasename?: boolean; allowBinary?: boolean },
  ): Promise<WorkspaceFileReadResult> {
    const { abs, canonRel, sizeBytes } = await this.resolveSafeWorkspaceFile(relPath, options);
    const maxBytes = 256 * 1024;
    const toRead = Math.min(sizeBytes, maxBytes + 1);
    let raw: Buffer;
    if (toRead === 0) {
      raw = Buffer.alloc(0);
    } else {
      const handle = await open(abs, 'r');
      try {
        const buf = Buffer.allocUnsafe(toRead);
        let offset = 0;
        while (offset < toRead) {
          const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        raw = buf.subarray(0, offset);
      } finally {
        await handle.close().catch(() => {});
      }
    }
    const truncated = raw.length > maxBytes || sizeBytes > maxBytes;
    const slice = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
    const detectedImgMime = detectRasterImageMime(slice);
    const isBinary = Boolean(detectedImgMime) || slice.includes(0);
    if (isBinary && !options?.allowBinary) {
      throw new Error('BINARY_FILE_NOT_SUPPORTED');
    }
    const mimeType = detectedImgMime ?? inferMimeForPath(canonRel);
    const kind = classifyWorkspaceFileKind(canonRel, isBinary, mimeType);
    return {
      path: canonRel,
      content: isBinary ? '' : slice.toString('utf8'),
      sizeBytes,
      truncated: isBinary ? false : truncated,
      mimeType,
      kind,
      isBinary,
    };
  }

  async readWorkspaceFileRaw(
    relPath: string,
    options?: { resolveBasename?: boolean },
  ): Promise<{ path: string; name: string; mimeType: string; data: Buffer; isSafeInlineImage: boolean }> {
    const { abs, canonRel, sizeBytes } = await this.resolveSafeWorkspaceFile(relPath, options);
    if (sizeBytes > MAX_RAW_WORKSPACE_FILE_BYTES) {
      throw new Error('FILE_TOO_LARGE');
    }
    const data = await readFile(abs);
    const detectedImgMime = detectRasterImageMime(data);
    const mimeType = detectedImgMime ?? inferMimeForPath(canonRel);
    return {
      path: canonRel,
      name: basename(canonRel),
      mimeType,
      data,
      isSafeInlineImage: Boolean(detectedImgMime && SAFE_RASTER_IMAGE_MIMES.has(detectedImgMime)),
    };
  }

  async getWorkspaceFileTree(maxDepth = 4, maxEntries = 500): Promise<WorkspaceFileTreeNode[]> {
    const cappedDepth = Math.max(0, Math.min(10, Math.floor(maxDepth)));
    const cappedEntries = Math.max(1, Math.min(5000, Math.floor(maxEntries)));
    const ignoredDirs = new Set(['.harness', '.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__']);
    const rootReal = await realpath(this.workspace.root).catch(() => this.workspace.root);
    let visited = 0;

    const toRel = (absPath: string): string => {
      const relFromReal = relative(rootReal, absPath).replace(/\\/g, '/');
      if (relFromReal && !relFromReal.startsWith('..') && !relFromReal.startsWith('/')) {
        return relFromReal;
      }
      return relative(this.workspace.root, absPath).replace(/\\/g, '/');
    };

    const walk = async (dirAbs: string, depth: number): Promise<WorkspaceFileTreeNode[]> => {
      if (visited >= cappedEntries) return [];
      const dirents = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      const filtered = dirents.filter(d => {
        if (d.isSymbolicLink()) return false;
        const lower = d.name.toLowerCase();
        if (lower === '.harness' || lower === '.git' || lower === 'node_modules') return false;
        if (d.isDirectory() && ignoredDirs.has(lower)) return false;
        return d.isDirectory() || d.isFile();
      });
      filtered.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });

      const nodes: WorkspaceFileTreeNode[] = [];
      for (const entry of filtered) {
        if (visited >= cappedEntries) break;
        const abs = join(dirAbs, entry.name);
        const rel = toRel(abs);
        if (!rel || this.isInternalWorkspacePath(rel)) continue;
        visited += 1;
        if (entry.isDirectory()) {
          const children = depth < cappedDepth ? await walk(abs, depth + 1) : [];
          nodes.push({ name: entry.name, path: rel, kind: 'dir', children });
        } else {
          const st = await stat(abs).catch(() => undefined);
          nodes.push({
            name: entry.name,
            path: rel,
            kind: 'file',
            ...(st ? { sizeBytes: st.size } : {}),
          });
        }
      }
      return nodes;
    };

    return walk(this.workspace.root, 0);
  }

  /** Write a workspace file strictly governed through Grantbound `workspace.write` (with receipt + undo checkpoint). */
  async writeWorkspaceFile(
    relPath: string,
    content: string,
  ): Promise<{ path: string; bytesWritten: number; receipt: Receipt }> {
    const normalized = posixPath.normalize(relPath.trim().replace(/\\/g, '/').replace(/^\/+/, ''));
    if (!normalized || normalized === '.' || this.isInternalWorkspacePath(normalized)) {
      throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
    }
    const rootReal = await realpath(this.workspace.root).catch(() => resolve(this.workspace.root));
    const segments = normalized.split('/').filter(Boolean);
    let cursor = rootReal;
    for (const seg of segments) {
      cursor = join(cursor, seg);
      const lst = await lstat(cursor).catch(() => undefined);
      if (lst) {
        if (lst.isSymbolicLink()) {
          throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
        }
        const realCur = await realpath(cursor).catch(() => undefined);
        if (!realCur) {
          throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
        }
        const relCheck = relative(rootReal, realCur).replace(/\\/g, '/');
        if (!relCheck || relCheck.startsWith('..') || relCheck.startsWith('/') || this.isInternalWorkspacePath(relCheck)) {
          throw new Error('WORKSPACE_INTERNAL_PATH_DENIED');
        }
      } else {
        break;
      }
    }
    const { receipt } = await this.grantbound.executeWithResult({
      subject: this.human,
      capability: 'workspace.write',
      input: { path: normalized, content },
      purpose: 'ui_file_edit',
      context: { channel: 'gui', workspace: this.workspace.root },
    });
    if (receipt.status !== 'succeeded') {
      throw new Error(`WORKSPACE_WRITE_DENIED:${receipt.decision.reasonCode}`);
    }
    return {
      path: normalized,
      bytesWritten: Buffer.byteLength(content, 'utf8'),
      receipt,
    };
  }

  // ---- Chat Message Attachments (.harness/attachments + .grantbound-uploads staging) ----

  private attachmentsRoot(): string {
    return join(this.workspace.root, '.harness', 'attachments');
  }

  private async stageAttachmentInWorkspace(safeName: string, data: Buffer): Promise<string | undefined> {
    const uploadsRelDir = '.grantbound-uploads';
    const uploadsAbsDir = join(this.workspace.root, uploadsRelDir);
    const existingDir = await lstat(uploadsAbsDir).catch(() => undefined);
    if (existingDir) {
      if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
        throw new Error('UNSAFE_UPLOADS_DIR');
      }
    } else {
      await mkdir(uploadsAbsDir, { recursive: true });
    }
    // Keep git working tree clean by ignoring staged uploads directory
    const gitignorePath = join(uploadsAbsDir, '.gitignore');
    const giStat = await lstat(gitignorePath).catch(() => undefined);
    if (!giStat) {
      await writeFile(gitignorePath, '*\n', 'utf8');
    }
    const ext = extname(safeName);
    const stem = ext ? safeName.slice(0, -ext.length) : safeName;
    let candidateName = safeName;
    for (let attempt = 0; attempt < 50; attempt++) {
      const candidatePath = join(uploadsAbsDir, candidateName);
      const exists = await lstat(candidatePath).catch(() => undefined);
      if (!exists) {
        await writeFile(candidatePath, data);
        return `${uploadsRelDir}/${candidateName}`;
      }
      candidateName = `${stem}-${attempt + 2}${ext}`;
    }
    const fallbackName = `${stem}-${randomUUID().slice(0, 8)}${ext}`;
    await writeFile(join(uploadsAbsDir, fallbackName), data);
    return `${uploadsRelDir}/${fallbackName}`;
  }

  async uploadAttachment(input: {
    name: string;
    mimeType?: string;
    dataBase64: string;
  }): Promise<MessageAttachment> {
    if (typeof input.dataBase64 !== 'string' || !input.dataBase64.trim()) {
      throw new Error('INVALID_ATTACHMENT: dataBase64 is required');
    }
    const cleanedB64 = input.dataBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    const data = Buffer.from(cleanedB64, 'base64');
    if (data.length === 0) {
      throw new Error('INVALID_ATTACHMENT: attachment is empty');
    }
    if (data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`ATTACHMENT_TOO_LARGE: max ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB per file`);
    }
    const safeName = sanitizeAttachmentName(input.name);
    const detectedImgMime = detectRasterImageMime(data);
    const isRasterImage = Boolean(detectedImgMime && SAFE_RASTER_IMAGE_MIMES.has(detectedImgMime));
    const detectedPdf = !isRasterImage && isPdfBuffer(data);
    const hasNulByte = data.subarray(0, Math.min(data.length, 65536)).includes(0);
    const inferredMime = detectedImgMime ?? (detectedPdf ? 'application/pdf' : inferMimeForPath(safeName, input.mimeType));
    const baseMime = inferredMime.split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream';
    const isPdf = detectedPdf || baseMime === 'application/pdf';
    const isTextLike =
      !isRasterImage &&
      !isPdf &&
      !hasNulByte &&
      (baseMime.startsWith('text/') ||
        baseMime === 'application/json' ||
        baseMime === 'application/x-ndjson' ||
        baseMime === 'application/xml' ||
        baseMime === 'image/svg+xml' ||
        CODE_EXTS.has(extname(safeName).toLowerCase()) ||
        MARKDOWN_EXTS.has(extname(safeName).toLowerCase()) ||
        CSV_EXTS.has(extname(safeName).toLowerCase()) ||
        extname(safeName).toLowerCase() === '.txt' ||
        extname(safeName).toLowerCase() === '.srt' ||
        extname(safeName).toLowerCase() === '.vtt' ||
        extname(safeName).toLowerCase() === '.log');

    const kind: MessageAttachment['kind'] = isRasterImage ? 'image' : isTextLike ? 'text' : 'binary';
    let textPreview: string | undefined;
    let truncated: boolean | undefined;
    if (kind === 'text') {
      const slice = data.length > MAX_ATTACHMENT_INLINE_TEXT_BYTES ? data.subarray(0, MAX_ATTACHMENT_INLINE_TEXT_BYTES) : data;
      textPreview = slice.toString('utf8');
      truncated = data.length > MAX_ATTACHMENT_INLINE_TEXT_BYTES;
    }

    const id = `att_${randomUUID()}`;
    const workspacePath = await this.stageAttachmentInWorkspace(safeName, data).catch(() => undefined);
    const meta: MessageAttachment = {
      id,
      name: safeName,
      mimeType: isRasterImage ? detectedImgMime! : (isPdf ? 'application/pdf' : inferredMime),
      sizeBytes: data.length,
      kind,
      ...(workspacePath ? { workspacePath } : {}),
      ...(textPreview !== undefined ? { textPreview } : {}),
      ...(truncated ? { truncated: true } : {}),
    };

    const dir = join(this.attachmentsRoot(), id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'data.bin'), data, { mode: 0o600 });
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    await chmod(dir, 0o700).catch(() => {});
    return meta;
  }

  async getAttachment(attachmentId: string): Promise<{ meta: MessageAttachment; data: Buffer; isSafeInlineImage: boolean } | undefined> {
    if (!ATTACHMENT_ID_REGEX.test(attachmentId)) return undefined;
    const dir = join(this.attachmentsRoot(), attachmentId);
    try {
      const [metaRaw, data] = await Promise.all([
        readFile(join(dir, 'meta.json'), 'utf8'),
        readFile(join(dir, 'data.bin')),
      ]);
      const meta = JSON.parse(metaRaw) as MessageAttachment;
      const detected = detectRasterImageMime(data);
      return {
        meta,
        data,
        isSafeInlineImage: Boolean(detected && SAFE_RASTER_IMAGE_MIMES.has(detected)),
      };
    } catch {
      return undefined;
    }
  }

  private async resolveAttachmentsForTurn(attachmentIds: string[]): Promise<{
    attachments: MessageAttachment[];
    images: ChatMessageImage[];
    documents: ChatMessageDocument[];
    promptContext: string;
  }> {
    const cleanIds = [...new Set(attachmentIds.filter(id => typeof id === 'string' && ATTACHMENT_ID_REGEX.test(id)))].slice(
      0,
      MAX_ATTACHMENTS_PER_MESSAGE,
    );
    const attachments: MessageAttachment[] = [];
    const images: ChatMessageImage[] = [];
    const documents: ChatMessageDocument[] = [];
    const contextParts: string[] = [];
    let inlineTextBudget = MAX_MESSAGE_INLINE_TEXT_BYTES;

    for (const id of cleanIds) {
      const loaded = await this.getAttachment(id);
      if (!loaded) continue;
      const { meta, data, isSafeInlineImage } = loaded;
      const baseMime = meta.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
      // Persist compact metadata on session event (omit full textPreview from session log to keep SQLite small)
      attachments.push({
        id: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        sizeBytes: meta.sizeBytes,
        kind: meta.kind,
        ...(meta.workspacePath ? { workspacePath: meta.workspacePath } : {}),
        ...(meta.truncated ? { truncated: true } : {}),
      });
      if (meta.kind === 'image' && isSafeInlineImage) {
        images.push({
          mimeType: meta.mimeType,
          base64: data.toString('base64'),
          name: meta.name,
        });
        contextParts.push(
          `<attached_file name="${meta.name}" kind="image" mime="${meta.mimeType}" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''} />`,
        );
      } else if (baseMime === 'application/pdf' && data.length <= MAX_ATTACHMENT_BYTES) {
        documents.push({
          name: meta.name,
          mediaType: 'application/pdf',
          data: data.toString('base64'),
        });
        contextParts.push(
          `<attached_file name="${meta.name}" kind="document" mime="application/pdf" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''} />`,
        );
      } else if (meta.kind === 'text') {
        const rawText = meta.textPreview ?? data.subarray(0, MAX_ATTACHMENT_INLINE_TEXT_BYTES).toString('utf8');
        const allowedChars = Math.max(0, inlineTextBudget);
        const excerpt = rawText.slice(0, allowedChars);
        inlineTextBudget -= excerpt.length;
        const wasCut = meta.truncated || excerpt.length < rawText.length;
        contextParts.push(
          `<attached_file name="${meta.name}" kind="text" mime="${meta.mimeType}" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''}${wasCut ? ' truncated="true"' : ''}>\n${excerpt}\n</attached_file>`,
        );
      } else {
        contextParts.push(
          `<attached_file name="${meta.name}" kind="binary" mime="${meta.mimeType}" bytes="${meta.sizeBytes}"${meta.workspacePath ? ` workspace_path="${meta.workspacePath}"` : ''}>Binary file staged in workspace${meta.workspacePath ? ` at ${meta.workspacePath}` : ''}. Use workspace tools/scripts to inspect or process it.</attached_file>`,
        );
      }
    }

    return {
      attachments,
      images,
      documents,
      promptContext: contextParts.length > 0 ? `\n\n${contextParts.join('\n\n')}` : '',
    };
  }

  listViews(sessionId?: string): AgentGeneratedView[] {
    if (!sessionId) return [...this.views];
    return this.views.filter(v => !v.sessionId || v.sessionId === sessionId);
  }

  dismissView(viewId: string): boolean {
    const idx = this.views.findIndex(v => v.id === viewId);
    if (idx < 0) return false;
    this.views.splice(idx, 1);
    void this.store.deleteView?.(viewId).catch(() => {});
    this.emit({ type: 'view_dismissed', viewId });
    return true;
  }

  // ---- Connectors (MCP Servers in .harness/mcp.json — HTTP & stdio + Catalog + OAuth) ----

  getConnectorCatalog(): readonly McpConnectorTemplate[] {
    return MCP_CONNECTOR_CATALOG;
  }

  async startMcpOAuth(serverName: string, redirectUri: string): Promise<OAuthAuthorizationUrlResult> {
    const cleanName = serverName.trim();
    const file = await readMcpConfigFile(this.workspace);
    const cfg = file.servers?.[cleanName];
    if (!cfg) {
      throw new Error(`CONNECTOR_NOT_FOUND:${cleanName}`);
    }
    if (!cfg.oauth) {
      throw new Error(`CONNECTOR_OAUTH_NOT_CONFIGURED:${cleanName}`);
    }
    const effectiveRedirect = redirectUri.trim() || cfg.oauth.redirectUri;
    validateOAuthRedirectUri(effectiveRedirect);
    const result = buildOAuthAuthorizationUrl({
      ...cfg.oauth,
      redirectUri: effectiveRedirect,
    });
    const now = Date.now();
    const OAUTH_STATE_TTL_MS = 10 * 60_000;
    const MAX_PENDING_OAUTH_STATES = 100;
    for (const [k, v] of this.pendingOAuthStates) {
      if (now - v.createdAt > OAUTH_STATE_TTL_MS) {
        this.pendingOAuthStates.delete(k);
      }
    }
    while (this.pendingOAuthStates.size >= MAX_PENDING_OAUTH_STATES) {
      const oldestKey = this.pendingOAuthStates.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingOAuthStates.delete(oldestKey);
    }
    this.pendingOAuthStates.set(result.state, {
      serverName: cleanName,
      codeVerifier: result.codeVerifier,
      redirectUri: effectiveRedirect,
      createdAt: now,
    });
    return result;
  }

  private unmountConnector(name: string): void {
    const prev = this.mountedConnectors.get(name);
    if (prev) {
      try {
        prev.unmount();
      } catch {
        // ignore unmount errors
      }
      if (typeof prev.close === 'function') {
        void prev.close().catch(() => {});
      }
      this.mountedConnectors.delete(name);
    }
  }

  private async probeAndMountConnector(
    name: string,
    cfg: McpServerConfig,
    options: { isStartup?: boolean } = {},
  ): Promise<ConnectorRuntimeStatus> {
    const transport = resolveMcpTransport(cfg);
    const capPrefix = transport === 'stdio' ? `${this.coder.id}-cap-mcp.${name}.` : `${this.coder.id}-cap-${name}.`;
    if (cfg.enabled === false) {
      this.unmountConnector(name);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      return { status: 'disabled', tools: [], checkedAt: new Date().toISOString() };
    }
    const secrets = this.getSecrets();
    const target = `mcp:${name}`;

    if (transport === 'stdio') {
      if (!this.runtime.trusted) {
        this.unmountConnector(name);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        return {
          status: 'configured',
          tools: [],
          error: 'Workspace must be trusted before starting stdio MCP servers',
          checkedAt: new Date().toISOString(),
        };
      }
      const command = cfg.command?.trim();
      if (!command) {
        this.unmountConnector(name);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        return {
          status: 'error',
          tools: [],
          error: 'MCP_STDIO_COMMAND_REQUIRED: command is required for stdio transport',
          checkedAt: new Date().toISOString(),
        };
      }
      try {
        this.unmountConnector(name);
        const mounted = await mountSingleMcpServer(name, cfg, this.grantbound, this.coder.id, secrets, this.workspace.root);
        this.mountedConnectors.set(name, mounted);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        this.syncBuiltInPoliciesByPrefix(`${this.coder.id}-cap-${name}.`);
        const tools = mounted.capabilities.map(c => c.id);
        return {
          status: 'connected',
          tools,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        this.unmountConnector(name);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        return {
          status: 'error',
          tools: [],
          error: err instanceof Error ? err.message : String(err),
          checkedAt: new Date().toISOString(),
        };
      }
    }

    const rawUrl = cfg.url?.trim() ?? '';
    if (!rawUrl) {
      this.unmountConnector(name);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      return {
        status: 'error',
        tools: [],
        error: 'MCP_INVALID_URL: server URL is required for HTTP transport',
        checkedAt: new Date().toISOString(),
      };
    }

    const hasSecretPlaceholder = /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(rawUrl)
      || Object.values(cfg.headers ?? {}).some(v => /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(v));
    try {
      const resolvedUrl = secrets.interpolate(rawUrl, target);
      const parsedUrl = validateMcpServerUrl(resolvedUrl, hasSecretPlaceholder);
      const hostClean = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const isLoopback = hostClean === '127.0.0.1' || hostClean === 'localhost' || hostClean === '::1';

      if (options.isStartup && !this.runtime.trusted && !isLoopback) {
        this.unmountConnector(name);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        return {
          status: 'configured',
          tools: [],
          error: 'Workspace must be trusted before auto-connecting remote MCP servers on startup',
          checkedAt: new Date().toISOString(),
        };
      }

      if (hasSecretPlaceholder && options.isStartup && !isLoopback) {
        this.unmountConnector(name);
        this.syncBuiltInPoliciesByPrefix(capPrefix);
        return {
          status: 'configured',
          tools: [],
          error: 'Remote secret-bearing connector requires manual connect/test in Studio before transmitting secrets',
          checkedAt: new Date().toISOString(),
        };
      }

      // Mount directly (mountSingleMcpServer performs a single bounded tools/list discovery call)
      this.unmountConnector(name);
      const mounted = await mountSingleMcpServer(name, cfg, this.grantbound, this.coder.id, secrets, this.workspace.root);
      this.mountedConnectors.set(name, mounted);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      const tools = mounted.capabilities.map(c => c.id);
      return {
        status: 'connected',
        tools,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      this.unmountConnector(name);
      this.syncBuiltInPoliciesByPrefix(capPrefix);
      return {
        status: 'error',
        tools: [],
        error: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async reloadConnectors(options: { startup?: boolean } = {}): Promise<ConnectorDto[]> {
    const file = await readMcpConfigFile(this.workspace);
    const entries = Object.entries(file.servers ?? {}).filter(([, cfg]) => Boolean(cfg && (cfg.url?.trim() || cfg.command?.trim())));
    const configuredNames = new Set(entries.map(([name]) => name));
    for (const mountedName of [...this.mountedConnectors.keys()]) {
      if (!configuredNames.has(mountedName)) {
        this.unmountConnector(mountedName);
      }
    }
    const results = await Promise.allSettled(
      entries.map(async ([name, cfg]) => ({
        name,
        status: await this.probeAndMountConnector(name, cfg, { isStartup: options.startup }),
      })),
    );
    for (const res of results) {
      if (res.status === 'fulfilled') {
        this.connectorStatuses.set(res.value.name, res.value.status);
      }
    }
    if (this.approvalMode === 'turbo' || this.approvalMode === 'autonomous') {
      applyApprovalMode(this.grantbound, this.approvalMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`mode-turbo-${this.coder.id}`);
      this.syncBuiltInPoliciesByPrefix(`mode-autonomous-${this.coder.id}`);
    }
    for (const [sid, sMode] of this.sessionModes.entries()) {
      if (sMode === 'turbo' || sMode === 'autonomous') {
        applySessionApprovalMode(this.grantbound, sid, sMode, this.coder.id);
        this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sid}-`);
      }
    }
    return this.listConnectors();
  }

  async listConnectors(): Promise<ConnectorDto[]> {
    const file = await readMcpConfigFile(this.workspace);
    const out: ConnectorDto[] = [];
    for (const [name, cfg] of Object.entries(file.servers ?? {})) {
      if (!cfg) continue;
      const runtimeStatus = this.connectorStatuses.get(name);
      const enabled = cfg.enabled !== false;
      const transport = resolveMcpTransport(cfg);
      out.push({
        name,
        transport,
        ...(cfg.url !== undefined ? { url: cfg.url } : {}),
        headers: cfg.headers ?? {},
        ...(cfg.command ? { command: cfg.command } : {}),
        ...(cfg.args ? { args: cfg.args } : {}),
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        ...(cfg.env ? { env: cfg.env } : {}),
        ...(cfg.oauth ? { oauth: cfg.oauth } : {}),
        allow: cfg.allow ?? [],
        defaultConfirmation: cfg.defaultConfirmation ?? 'explicit',
        enabled,
        description: cfg.description,
        status: !enabled ? 'disabled' : (runtimeStatus?.status ?? 'configured'),
        tools: runtimeStatus?.tools ?? [],
        error: runtimeStatus?.error,
        checkedAt: runtimeStatus?.checkedAt,
      });
    }
    return out;
  }

  async upsertConnector(name: string, config: McpServerConfig): Promise<ConnectorDto> {
    const cleanName = name.trim();
    if (!CONNECTOR_NAME_RE.test(cleanName)) {
      throw new Error('Connector name must be 1–64 alphanumeric, dash, or underscore characters');
    }
    const transport = resolveMcpTransport(config);
    const defaultConfirmation =
      config.defaultConfirmation === 'none' || config.defaultConfirmation === 'human_review'
        ? config.defaultConfirmation
        : 'explicit';

    let cleanCfg: McpServerConfig;
    if (transport === 'stdio') {
      const command = String(config.command ?? '').trim();
      if (!command) {
        throw new Error('Connector command is required for stdio transport');
      }
      cleanCfg = {
        transport: 'stdio',
        command,
        args: Array.isArray(config.args) ? config.args.map(String) : undefined,
        cwd: config.cwd?.trim() || undefined,
        env: config.env && Object.keys(config.env).length > 0 ? config.env : undefined,
        allow: Array.isArray(config.allow) ? config.allow.map(s => s.trim()).filter(Boolean) : [],
        defaultConfirmation,
        enabled: config.enabled !== false,
        description: config.description?.trim() || undefined,
      };
    } else {
      const url = String(config.url ?? '').trim();
      if (!/^https?:\/\//i.test(url) && !url.startsWith('${')) {
        throw new Error('Connector URL must start with http:// or https:// (or a ${var:...}/${secret:...} reference)');
      }
      cleanCfg = {
        transport: 'http',
        url,
        headers: config.headers && Object.keys(config.headers).length > 0 ? config.headers : undefined,
        oauth: config.oauth,
        allow: Array.isArray(config.allow) ? config.allow.map(s => s.trim()).filter(Boolean) : [],
        defaultConfirmation,
        enabled: config.enabled !== false,
        description: config.description?.trim() || undefined,
      };
    }

    const file = await readMcpConfigFile(this.workspace);
    const servers = { ...(file.servers ?? {}), [cleanName]: cleanCfg };
    await writeMcpConfigFile(this.workspace, { servers });

    // Remove previous allow policies and mounted capabilities for this connector namespace before remounting
    this.unmountConnector(cleanName);
    const capPrefix = `${this.coder.id}-cap-${cleanName}.`;
    for (const pol of this.grantbound.policy.list()) {
      if (pol.id.startsWith(capPrefix)) {
        this.grantbound.policy.remove(pol.id);
      }
    }

    const status = await this.probeAndMountConnector(cleanName, cleanCfg);
    this.connectorStatuses.set(cleanName, status);
    this.syncBuiltInPoliciesByPrefix(capPrefix);

    const list = await this.listConnectors();
    return list.find(c => c.name === cleanName)!;
  }

  async deleteConnector(name: string): Promise<boolean> {
    const cleanName = name.trim();
    const file = await readMcpConfigFile(this.workspace);
    if (!file.servers || !(cleanName in file.servers)) return false;
    const servers = { ...file.servers };
    delete servers[cleanName];
    await writeMcpConfigFile(this.workspace, { servers });
    this.unmountConnector(cleanName);
    this.connectorStatuses.delete(cleanName);
    const capPrefix = `${this.coder.id}-cap-${cleanName}.`;
    for (const pol of this.grantbound.policy.list()) {
      if (pol.id.startsWith(capPrefix)) {
        this.grantbound.policy.remove(pol.id);
      }
    }
    this.syncBuiltInPoliciesByPrefix(capPrefix);
    return true;
  }

  async testConnector(name: string): Promise<ConnectorDto> {
    const cleanName = name.trim();
    const file = await readMcpConfigFile(this.workspace);
    const cfg = file.servers?.[cleanName];
    if (!cfg) {
      throw new Error(`Connector "${cleanName}" not found`);
    }
    const status = await this.probeAndMountConnector(cleanName, cfg);
    this.connectorStatuses.set(cleanName, status);
    const list = await this.listConnectors();
    return list.find(c => c.name === cleanName)!;
  }

  // ---- Memories & Workspace Instructions ----

  async getMemorySnapshot(): Promise<MemorySnapshotDto> {
    const memory = (await this.store.readMemoryJsonRaw(this.coder.id)) ?? {};
    const progress = await this.store.readProgressRaw(this.coder.id);
    const subjects = await this.store.listMemorySubjects();
    const subagentMemories: Array<{ subject: string; memory: unknown; progress: string }> = [];
    for (const sub of subjects) {
      if (sub === this.coder.id) continue;
      subagentMemories.push({
        subject: sub,
        memory: (await this.store.readMemoryJsonRaw(sub)) ?? {},
        progress: await this.store.readProgressRaw(sub),
      });
    }
    return {
      subject: this.coder.id,
      memory,
      progress,
      subagentMemories,
    };
  }

  async updateMemory(patch: { memory?: unknown; progress?: string; subject?: string }): Promise<MemorySnapshotDto> {
    const targetSubject = patch.subject?.trim() || this.coder.id;
    if (patch.memory !== undefined) {
      await this.store.writeMemoryJson(targetSubject, patch.memory);
    }
    if (patch.progress !== undefined) {
      await this.store.writeProgress(targetSubject, patch.progress);
    }
    return this.getMemorySnapshot();
  }

  async getInstructions(): Promise<InstructionsSnapshotDto> {
    const state = await loadHarnessState(this.workspace);
    return {
      agentsMd: state.agentsMd,
      systemPrompt: state.prompt,
      skills: state.skills,
    };
  }

  async updateInstructions(patch: { agentsMd?: string; systemPrompt?: string }): Promise<InstructionsSnapshotDto> {
    if (patch.agentsMd !== undefined) {
      await this.workspace.writeText('AGENTS.md', patch.agentsMd);
    }
    if (patch.systemPrompt !== undefined) {
      await this.workspace.writeText('.harness/prompt.md', patch.systemPrompt);
    }
    return this.getInstructions();
  }

  // ---- User Settings & Model Reload ----

  async listConfiguredModels(): Promise<{
    models: ConfiguredModelSummary[];
    defaultModelId?: string;
    defaultThinking: ThinkingLevel;
    thinkingLevels: readonly ThinkingLevel[];
  }> {
    const cfg = await loadUserConfig();
    const models = await listConfiguredModels({ config: cfg, workspaceRoot: this.workspace.root });
    const defaultModel = models.find(m => m.isDefault) ?? models[0];
    const defaultThinking =
      defaultModel?.defaultThinking
      ?? normalizeThinkingLevel(cfg.reasoningEffort)
      ?? 'default';
    return {
      models,
      defaultModelId: defaultModel?.id,
      defaultThinking,
      thinkingLevels: THINKING_LEVELS,
    };
  }

  async upsertModelProfile(input: {
    id?: string;
    label?: string;
    provider: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    apiKeySecret?: string;
    defaultThinking?: string;
    maxOutputTokens?: number | null;
    contextWindow?: number | null;
    setDefault?: boolean;
  }): Promise<{ settings: StudioSettingsDto; profile: ModelProfile }> {
    const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
    if (!validProviders.includes(input.provider)) {
      throw new Error('Invalid provider (expected openai, anthropic, claude-cli, or codex-cli)');
    }
    const isCli = input.provider === 'claude-cli' || input.provider === 'codex-cli';
    const rawSecretName = !isCli && typeof input.apiKeySecret === 'string' && input.apiKeySecret.trim()
      ? input.apiKeySecret.trim()
      : undefined;
    if (rawSecretName) {
      assertValidVarName(rawSecretName);
    }

    let defaultThinking: ThinkingLevel | undefined;
    if (input.defaultThinking !== undefined && input.defaultThinking.trim() !== '') {
      const normalized = normalizeThinkingLevel(input.defaultThinking);
      if (!normalized) {
        throw new Error('Invalid defaultThinking (expected default, off, low, medium, high, or max)');
      }
      if (normalized !== 'default') {
        defaultThinking = normalized;
      }
    }

    let maxOutputTokens: number | undefined;
    if (input.maxOutputTokens !== undefined && input.maxOutputTokens !== null && input.maxOutputTokens !== 0) {
      if (typeof input.maxOutputTokens !== 'number' || !Number.isFinite(input.maxOutputTokens) || input.maxOutputTokens <= 0) {
        throw new Error('maxOutputTokens must be a positive integer');
      }
      maxOutputTokens = Math.min(262_144, Math.floor(input.maxOutputTokens));
    }

    let contextWindow: number | undefined;
    if (input.contextWindow !== undefined && input.contextWindow !== null && input.contextWindow !== 0) {
      if (typeof input.contextWindow !== 'number' || !Number.isFinite(input.contextWindow) || input.contextWindow < 4096) {
        throw new Error('contextWindow must be at least 4096 tokens');
      }
      contextWindow = Math.min(4_000_000, Math.floor(input.contextWindow));
    }

    const trimmedBaseUrl = !isCli && typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
    if (trimmedBaseUrl) {
      validateProviderBaseUrl(trimmedBaseUrl, Boolean(rawSecretName || (typeof input.apiKey === 'string' && input.apiKey.trim())));
    }

    // If an explicit raw API key is provided, encrypt it in the global vault rather than storing plaintext in config.json
    let effectiveSecretName = rawSecretName;
    const rawKey = !isCli && typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const existingCfg = await loadUserConfig();
    const existingProfiles = Array.isArray(existingCfg.models) ? existingCfg.models : [];
    const normalizedInputId = input.id?.trim() ? normalizeModelProfileId(input.id) : undefined;
    const existingProfile = normalizedInputId ? existingProfiles.find(m => m.id === normalizedInputId) : undefined;

    const { profile: initialProfile } = await upsertModelProfile(
      {
        id: normalizedInputId,
        label: input.label?.trim() || '',
        provider: input.provider,
        model: input.model?.trim() ?? '',
        baseUrl: isCli ? '' : trimmedBaseUrl,
        cliPath: isCli ? (input.cliPath?.trim() ?? '') : '',
        apiKeySecret: effectiveSecretName ?? (existingProfile?.provider === input.provider ? existingProfile.apiKeySecret : undefined),
        defaultThinking,
        maxOutputTokens,
        contextWindow,
      },
      { setDefault: input.setDefault },
    );

    let finalProfile = initialProfile;
    if (rawKey) {
      effectiveSecretName = effectiveSecretName ?? initialProfile.apiKeySecret ?? modelProfileSecretName(initialProfile.id);
      assertValidVarName(effectiveSecretName);
      await this.setSecret(effectiveSecretName, rawKey, { scope: 'global', allow: [], reloadModel: false });
      if (initialProfile.apiKeySecret !== effectiveSecretName) {
        const updated = await upsertModelProfile(
          {
            ...initialProfile,
            apiKeySecret: effectiveSecretName,
          },
          { setDefault: input.setDefault },
        );
        finalProfile = updated.profile;
      }
    }

    if (!this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return { settings: await this.getSettings(), profile: finalProfile };
  }

  async deleteModelProfile(id: string): Promise<{ removed: boolean; settings: StudioSettingsDto }> {
    const { removed } = await removeModelProfile(id);
    if (removed && !this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return { removed, settings: await this.getSettings() };
  }

  async setDefaultModelProfile(id: string): Promise<StudioSettingsDto> {
    await setDefaultModelProfile(id);
    if (!this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return this.getSettings();
  }

  async getSettings(): Promise<StudioSettingsDto> {
    const cfg = await loadUserConfig();
    const doctor = await runDoctor({ workspaceRoot: this.workspace.root });
    const models = await listConfiguredModels({
      config: cfg,
      workspaceRoot: this.workspace.root,
      detectedClis: doctor.detectedClis,
    });
    const defaultModel = models.find(m => m.isDefault) ?? models[0];
    const recentWorkspaces = Array.isArray(cfg.recentWorkspaces) ? cfg.recentWorkspaces : [];
    const engineKnobs: EngineKnobConfig = {
      ...(this.tokenBudget !== undefined ? { tokenBudget: this.tokenBudget } : {}),
      ...(this.toolDeferralThreshold !== undefined ? { toolDeferralThreshold: this.toolDeferralThreshold } : {}),
      ...(this.maxToolCallsPerTurn !== undefined ? { maxToolCallsPerTurn: this.maxToolCallsPerTurn } : {}),
      allowNetwork: this.allowNetwork,
      ...(this.rlimits ? { rlimits: this.rlimits } : {}),
      ...(this.blockedBashPatterns
        ? {
            blockedBashPatterns: this.blockedBashPatterns.map(p => (p instanceof RegExp ? p.source : String(p))),
          }
        : {}),
    };
    return {
      config: redactUserConfig(cfg),
      models,
      defaultModelId: defaultModel?.id,
      thinkingLevels: THINKING_LEVELS,
      doctor,
      recentWorkspaces,
      activeModelConfigured: Boolean(this.model || models.some(m => m.configured)),
      workspace: this.workspace.root,
      workspaceName: basename(this.workspace.root) || this.workspace.root,
      defaultMode: this.approvalMode,
      effectiveOsSandbox: this.runtime.osSandbox ?? cfg.osSandbox ?? 'auto',
      engineKnobs,
    };
  }

  async updateSettings(patch: {
    provider?: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    defaultModelId?: string;
    reasoningEffort?: string;
    maxOutputTokens?: number | null;
    contextWindow?: number | null;
    maxTurns?: number | null;
    postEditCommand?: string;
    verifyOnStopCommand?: string;
    approvalMode?: ApprovalMode;
    osSandbox?: 'auto' | 'strict' | 'off';
    theme?: 'dark' | 'light';
    voice?: VoiceConfig;
    tokenBudget?: number | null;
    toolDeferralThreshold?: number | null;
    maxToolCallsPerTurn?: number | null;
    allowNetwork?: boolean;
    rlimits?: SandboxRlimits | null;
    blockedBashPatterns?: string[] | null;
  }): Promise<StudioSettingsDto> {
    const configPatch: Partial<UserConfig> & Record<string, unknown> = {};
    if (patch.defaultModelId !== undefined && patch.defaultModelId.trim()) {
      await setDefaultModelProfile(patch.defaultModelId.trim());
    }
    if (
      patch.provider === 'openai'
      || patch.provider === 'anthropic'
      || patch.provider === 'claude-cli'
      || patch.provider === 'codex-cli'
    ) {
      configPatch.provider = patch.provider;
    }
    if (patch.model !== undefined) configPatch.model = patch.model.trim();
    if (patch.baseUrl !== undefined) {
      const trimmedBaseUrl = patch.baseUrl.trim();
      if (trimmedBaseUrl) {
        validateProviderBaseUrl(trimmedBaseUrl, Boolean(patch.apiKey && patch.apiKey.trim()));
      }
      configPatch.baseUrl = trimmedBaseUrl;
    }
    if (patch.cliPath !== undefined) {
      const trimmedCli = patch.cliPath.trim();
      configPatch.cliPath = trimmedCli ? validateCliBinaryPath(trimmedCli) : '';
    }
    if (patch.reasoningEffort !== undefined) {
      const eff = patch.reasoningEffort.trim().toLowerCase();
      if (eff && !['default', 'auto', 'none', 'off', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh'].includes(eff)) {
        throw new Error('Invalid reasoningEffort (expected default, off, low, medium, high, or max)');
      }
      configPatch.reasoningEffort = eff === 'default' || eff === 'auto' ? '' : eff;
    }
    if (patch.maxOutputTokens !== undefined) {
      if (patch.maxOutputTokens === null || patch.maxOutputTokens === 0) {
        configPatch.maxOutputTokens = undefined;
      } else if (typeof patch.maxOutputTokens === 'number' && Number.isFinite(patch.maxOutputTokens) && patch.maxOutputTokens > 0) {
        configPatch.maxOutputTokens = Math.min(262_144, Math.floor(patch.maxOutputTokens));
      } else {
        throw new Error('maxOutputTokens must be a positive integer');
      }
    }
    if (patch.contextWindow !== undefined) {
      if (patch.contextWindow === null || patch.contextWindow === 0) {
        configPatch.contextWindow = undefined;
        this.contextWindow = undefined;
      } else if (typeof patch.contextWindow === 'number' && Number.isFinite(patch.contextWindow) && patch.contextWindow >= 4096) {
        const cw = Math.min(4_000_000, Math.floor(patch.contextWindow));
        configPatch.contextWindow = cw;
        this.contextWindow = cw;
      } else {
        throw new Error('contextWindow must be at least 4096 tokens');
      }
    }
    if (patch.maxTurns !== undefined) {
      if (patch.maxTurns === null) {
        configPatch.maxTurns = undefined;
        this.defaultMaxTurns = undefined;
      } else if (typeof patch.maxTurns === 'number' && Number.isFinite(patch.maxTurns) && patch.maxTurns >= 0) {
        const mt = Math.min(500, Math.floor(patch.maxTurns));
        configPatch.maxTurns = mt;
        this.defaultMaxTurns = mt;
      } else {
        throw new Error('maxTurns must be 0 (unbounded) or a positive integer');
      }
    }
    if (patch.postEditCommand !== undefined) {
      const cmd = patch.postEditCommand.trim();
      configPatch.postEditCommand = cmd;
      this.postEditCommand = cmd || undefined;
    }
    if (patch.verifyOnStopCommand !== undefined) {
      const cmd = patch.verifyOnStopCommand.trim();
      configPatch.verifyOnStopCommand = cmd;
      this.verifyOnStopCommand = cmd || undefined;
    }
    if (patch.approvalMode && isValidMode(patch.approvalMode)) {
      configPatch.approvalMode = patch.approvalMode;
      this.setMode(patch.approvalMode);
    }
    if (patch.osSandbox === 'auto' || patch.osSandbox === 'strict' || patch.osSandbox === 'off') {
      configPatch.osSandbox = patch.osSandbox;
      this.runtime.osSandbox = patch.osSandbox;
    }
    if (patch.theme === 'dark' || patch.theme === 'light') {
      configPatch.theme = patch.theme;
    }
    if (patch.tokenBudget !== undefined) {
      if (patch.tokenBudget === null || patch.tokenBudget === 0) {
        configPatch.tokenBudget = undefined;
        this.tokenBudget = undefined;
      } else if (typeof patch.tokenBudget === 'number' && Number.isFinite(patch.tokenBudget) && patch.tokenBudget > 0) {
        const tb = Math.floor(patch.tokenBudget);
        configPatch.tokenBudget = tb;
        this.tokenBudget = tb;
      } else {
        throw new Error('tokenBudget must be a positive integer or null');
      }
    }
    if (patch.toolDeferralThreshold !== undefined) {
      if (patch.toolDeferralThreshold === null || patch.toolDeferralThreshold === 0) {
        configPatch.toolDeferralThreshold = undefined;
        this.toolDeferralThreshold = undefined;
      } else if (typeof patch.toolDeferralThreshold === 'number' && Number.isFinite(patch.toolDeferralThreshold) && patch.toolDeferralThreshold > 0) {
        const td = Math.floor(patch.toolDeferralThreshold);
        configPatch.toolDeferralThreshold = td;
        this.toolDeferralThreshold = td;
      } else {
        throw new Error('toolDeferralThreshold must be a positive integer or null');
      }
    }
    if (patch.maxToolCallsPerTurn !== undefined) {
      if (patch.maxToolCallsPerTurn === null || patch.maxToolCallsPerTurn === 0) {
        configPatch.maxToolCallsPerTurn = undefined;
        this.maxToolCallsPerTurn = undefined;
      } else if (typeof patch.maxToolCallsPerTurn === 'number' && Number.isFinite(patch.maxToolCallsPerTurn) && patch.maxToolCallsPerTurn > 0) {
        const mtc = Math.min(200, Math.floor(patch.maxToolCallsPerTurn));
        configPatch.maxToolCallsPerTurn = mtc;
        this.maxToolCallsPerTurn = mtc;
      } else {
        throw new Error('maxToolCallsPerTurn must be a positive integer or null');
      }
    }
    if (typeof patch.allowNetwork === 'boolean') {
      configPatch.allowNetwork = patch.allowNetwork;
      this.allowNetwork = patch.allowNetwork;
    }
    if (patch.rlimits !== undefined) {
      if (patch.rlimits === null) {
        configPatch.rlimits = undefined;
        this.rlimits = undefined;
      } else if (typeof patch.rlimits === 'object' && !Array.isArray(patch.rlimits)) {
        const cleanRlimits: SandboxRlimits = {};
        if (typeof patch.rlimits.cpuSeconds === 'number' && Number.isFinite(patch.rlimits.cpuSeconds) && patch.rlimits.cpuSeconds > 0) {
          cleanRlimits.cpuSeconds = Math.floor(patch.rlimits.cpuSeconds);
        }
        if (typeof patch.rlimits.maxFiles === 'number' && Number.isFinite(patch.rlimits.maxFiles) && patch.rlimits.maxFiles > 0) {
          cleanRlimits.maxFiles = Math.floor(patch.rlimits.maxFiles);
        }
        configPatch.rlimits = Object.keys(cleanRlimits).length > 0 ? cleanRlimits : undefined;
        this.rlimits = configPatch.rlimits as SandboxRlimits | undefined;
      }
    }
    if (patch.blockedBashPatterns !== undefined) {
      if (patch.blockedBashPatterns === null) {
        configPatch.blockedBashPatterns = undefined;
        this.blockedBashPatterns = undefined;
      } else if (Array.isArray(patch.blockedBashPatterns)) {
        const cleanPatterns: string[] = [];
        for (const p of patch.blockedBashPatterns) {
          if (typeof p !== 'string' || !p.trim()) continue;
          if (p.length > 256 || !isSafeRegexPattern(p)) {
            throw new Error(`Unsafe or overly long blockedBashPattern rejected: ${p.slice(0, 64)}`);
          }
          // Validate regex syntax cleanly
          new RegExp(p);
          cleanPatterns.push(p);
        }
        configPatch.blockedBashPatterns = cleanPatterns;
        this.blockedBashPatterns = cleanPatterns;
      }
    }
    if (patch.voice !== undefined) {
      const existing = await loadUserConfig();
      const mergedVoice: VoiceConfig = { ...(existing.voice ?? {}) };
      for (const [k, v] of Object.entries(patch.voice as Record<string, unknown>)) {
        if (v === '' || v === null) {
          delete (mergedVoice as Record<string, unknown>)[k];
        } else if (v !== undefined) {
          (mergedVoice as Record<string, unknown>)[k] = typeof v === 'string' ? v.trim() : v;
        }
      }
      if (mergedVoice.engine === 'local-http' && mergedVoice.endpoint?.trim()) {
        validateVoiceEndpoint(mergedVoice.endpoint.trim(), Boolean(mergedVoice.allowRemoteEndpoint));
      } else if (mergedVoice.engine === 'local-cli' && mergedVoice.binaryPath?.trim()) {
        validateVoiceBinaryPath(mergedVoice.binaryPath.trim(), 'local-cli');
      } else if (mergedVoice.engine === 'custom-cmd' && mergedVoice.commandTemplate?.trim()) {
        const toks = tokenizeCommandTemplate(mergedVoice.commandTemplate.trim());
        if (toks[0]) validateVoiceBinaryPath(toks[0], 'custom-cmd');
      }
      configPatch.voice = mergedVoice;
    }

    // Store API keys encrypted in the global vault rather than plaintext config.json
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      const effectiveProvider = patch.provider ?? (await loadUserConfig()).provider ?? 'openai';
      if (effectiveProvider === 'anthropic' || effectiveProvider === 'openai') {
        const secretName = effectiveProvider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
        await this.setSecret(secretName, patch.apiKey.trim(), { scope: 'global', allow: [], reloadModel: false });
      }
    }

    if (Object.keys(configPatch).length > 0) {
      await saveUserConfig(configPatch as Partial<UserConfig>);
    }

    if (!this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      this.model = nextModel;
      this.runtime.model = nextModel;
    }
    return this.getSettings();
  }

  async testModelConnection(overrides?: {
    modelId?: string;
    provider?: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    apiKeySecret?: string;
    thinkingLevel?: string;
  }): Promise<ModelConnectionTestDto> {
    const started = Date.now();
    const cleanOverrides: ModelConfigOverrides = {};
    if (overrides?.modelId?.trim() && overrides.modelId.trim() !== 'default') {
      cleanOverrides.profileId = overrides.modelId.trim();
    }
    if (overrides?.provider) cleanOverrides.provider = overrides.provider;
    if (overrides?.model?.trim()) cleanOverrides.model = overrides.model.trim();
    if (overrides && 'baseUrl' in overrides && typeof overrides.baseUrl === 'string') {
      cleanOverrides.baseUrl = overrides.baseUrl.trim();
    }
    if (overrides && 'cliPath' in overrides && typeof overrides.cliPath === 'string') {
      cleanOverrides.cliPath = overrides.cliPath.trim();
    }
    if (overrides?.apiKey?.trim()) cleanOverrides.apiKey = overrides.apiKey.trim();
    if (overrides?.apiKeySecret?.trim()) cleanOverrides.apiKeySecret = overrides.apiKeySecret.trim();
    if (overrides?.thinkingLevel?.trim()) cleanOverrides.thinkingLevel = overrides.thinkingLevel.trim();

    // SRV-C2: Validate custom baseUrl overrides against SSRF/metadata IPs and never forward
    // stored vault/env API keys to unconfigured third-party origins.
    if (cleanOverrides.baseUrl) {
      let parsedOverrideUrl: URL;
      try {
        parsedOverrideUrl = validateProviderBaseUrl(cleanOverrides.baseUrl, Boolean(cleanOverrides.apiKey));
      } catch (err) {
        return {
          ok: false,
          provider: cleanOverrides.provider ?? 'openai',
          model: cleanOverrides.model || 'default',
          baseUrl: cleanOverrides.baseUrl,
          cliPath: cleanOverrides.cliPath,
          latencyMs: Date.now() - started,
          error: err instanceof Error ? err.message : 'Invalid provider baseUrl',
          errorCode: 'INVALID_BASE_URL',
        };
      }
      if (!cleanOverrides.apiKey) {
        const targetOrigin = parsedOverrideUrl.origin.toLowerCase();
        const officialOrigins = new Set([
          'https://api.openai.com',
          'https://api.anthropic.com',
          'https://openrouter.ai',
          'https://generativelanguage.googleapis.com',
        ]);
        const savedCfg = await loadUserConfig().catch(() => ({} as UserConfig));
        const savedProfile = cleanOverrides.profileId
          ? savedCfg.models?.find(m => m.id === cleanOverrides.profileId)
          : undefined;
        const effectiveProvider = cleanOverrides.provider ?? savedProfile?.provider ?? savedCfg.provider ?? 'openai';
        const allowedSavedOrigins = new Set<string>();
        for (const rawSaved of [savedProfile?.baseUrl, !cleanOverrides.profileId ? savedCfg.baseUrl : undefined]) {
          if (typeof rawSaved === 'string' && rawSaved.trim()) {
            try {
              allowedSavedOrigins.add(new URL(rawSaved.trim()).origin.toLowerCase());
            } catch {
              // ignore invalid persisted URL
            }
          }
        }
        const secretNameCandidate =
          cleanOverrides.apiKeySecret
          || savedProfile?.apiKeySecret
          || (effectiveProvider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
        const explicitlyAllowedForOrigin = Boolean(
          this.getSecrets().getSecretForProviderOrigin(secretNameCandidate, targetOrigin),
        );
        const isAuthorizedOrigin =
          officialOrigins.has(targetOrigin)
          || allowedSavedOrigins.has(targetOrigin)
          || explicitlyAllowedForOrigin;
        if (!isAuthorizedOrigin) {
          if (isLoopbackBaseUrl(cleanOverrides.baseUrl) && effectiveProvider !== 'anthropic') {
            // Permit local loopback OpenAI-compatible probes without forwarding stored cloud API keys
            cleanOverrides.apiKey = 'local';
          } else {
            return {
              ok: false,
              provider: effectiveProvider,
              model: cleanOverrides.model || savedProfile?.model || 'default',
              baseUrl: cleanOverrides.baseUrl,
              cliPath: cleanOverrides.cliPath,
              latencyMs: Date.now() - started,
              error: 'Refusing to send stored API credentials to an unconfigured custom baseUrl. Provide an explicit apiKey or save the model profile first.',
              errorCode: 'UNTRUSTED_BASE_URL_SECRET_BLOCKED',
            };
          }
        }
      }
    }

    const hasOverrides = Object.keys(cleanOverrides).length > 0;

    let resolvedCfg = resolveModelConfig(hasOverrides ? cleanOverrides : undefined, this.workspace.root);
    let candidateModel: LanguageModel | undefined;

    if (this.hasInjectedModel && this.model && !hasOverrides) {
      candidateModel = this.model;
    } else if (resolvedCfg) {
      candidateModel = createModel(hasOverrides ? cleanOverrides : undefined, this.workspace.root);
    }

    const providerLabel: ProviderKind | 'custom' = resolvedCfg?.provider ?? cleanOverrides.provider ?? (this.hasInjectedModel && !hasOverrides ? 'custom' : 'openai');
    const modelLabel = resolvedCfg?.model || cleanOverrides.model || (providerLabel === 'claude-cli' || providerLabel === 'codex-cli' ? 'CLI default' : 'default');

    if (!candidateModel) {
      const needsKeyHint =
        providerLabel === 'anthropic'
          ? 'Enter an Anthropic API key (or save ANTHROPIC_API_KEY in Secrets Vault) before testing.'
          : 'Enter an OpenAI API key, save OPENAI_API_KEY in Secrets Vault, or set a local loopback Base URL (e.g. http://localhost:11434/v1).';
      return {
        ok: false,
        provider: providerLabel,
        model: modelLabel,
        baseUrl: resolvedCfg?.baseUrl ?? cleanOverrides.baseUrl,
        cliPath: resolvedCfg?.cliPath ?? cleanOverrides.cliPath,
        latencyMs: Date.now() - started,
        error: needsKeyHint,
        errorCode: 'MODEL_NOT_CONFIGURED',
      };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 25_000);
    timer.unref?.();

    const probeMessages: ChatMessage[] = [
      { role: 'user', content: 'Reply with OK' },
    ];

    try {
      const turn = candidateModel.stream
        ? await candidateModel.stream(probeMessages, [], { signal: ac.signal })
        : await candidateModel.complete(probeMessages, []);
      const cleaned = stripReasoning(turn.text || '').replace(/\s+/g, ' ').trim();
      return {
        ok: true,
        provider: providerLabel,
        model: modelLabel,
        baseUrl: resolvedCfg?.baseUrl || undefined,
        cliPath: resolvedCfg?.cliPath || undefined,
        latencyMs: Date.now() - started,
        replyPreview: cleaned ? cleaned.slice(0, 120) : 'Connected (empty reply)',
      };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = ac.signal.aborted
        ? 'Connection test timed out after 25s.'
        : rawMessage;
      return {
        ok: false,
        provider: providerLabel,
        model: modelLabel,
        baseUrl: resolvedCfg?.baseUrl || undefined,
        cliPath: resolvedCfg?.cliPath || undefined,
        latencyMs: Date.now() - started,
        error: message,
        errorCode: 'CONNECTION_FAILED',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async transcribeAudio(
    audio: Buffer,
    options?: { mimeType?: string },
  ): Promise<TranscribeResult> {
    const cfg = await loadUserConfig();
    return transcribeAudio(audio, cfg.voice ?? {}, {
      mimeType: options?.mimeType,
      secrets: this.getSecrets(),
    });
  }

  async getVoiceModels(): Promise<VoiceModelsSnapshotDto> {
    const cfg = await loadUserConfig();
    const prerequisites = detectVoicePrerequisites();
    return {
      models: listVoiceModels(cfg.voice, { prereqs: prerequisites }),
      activeJob: this.voiceInstallJob,
      prerequisites,
    };
  }

  startVoiceModelInstall(
    modelId: string,
    options: { autoConfigure?: boolean; installerOptions?: VoiceInstallerOptions } = {},
  ): VoiceInstallProgress {
    const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
    if (!def) {
      throw new Error(`Unknown voice model "${modelId}"`);
    }
    if (this.voiceInstallAbort && this.voiceInstallJob && !['done', 'error', 'idle'].includes(this.voiceInstallJob.phase)) {
      if (this.voiceInstallJob.modelId === modelId) {
        return this.voiceInstallJob;
      }
      throw new Error(`Another speech model install (${this.voiceInstallJob.modelId}) is already in progress.`);
    }

    const abort = new AbortController();
    this.voiceInstallAbort = abort;
    const now = new Date().toISOString();
    this.voiceInstallJob = {
      modelId,
      phase: 'preparing',
      percent: 1,
      message: `Starting setup for ${def.name}…`,
      startedAt: now,
      updatedAt: now,
    };

    const autoConfigure = options.autoConfigure !== false;
    void (async () => {
      try {
        const installedCfg = await installVoiceModel(modelId, {
          ...(options.installerOptions ?? {}),
          signal: abort.signal,
          onProgress: progress => {
            this.voiceInstallJob = progress;
          },
        });
        if (autoConfigure) {
          const existing = await loadUserConfig();
          const mergedVoice: VoiceConfig = {
            ...installedCfg,
            ...(existing.voice?.autoSend !== undefined ? { autoSend: existing.voice.autoSend } : {}),
          };
          await saveUserConfig({ voice: mergedVoice });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.voiceInstallJob = {
          modelId,
          phase: 'error',
          percent: 0,
          message: msg,
          error: msg,
          startedAt: this.voiceInstallJob?.startedAt ?? now,
          updatedAt: new Date().toISOString(),
        };
      } finally {
        if (this.voiceInstallAbort === abort) {
          this.voiceInstallAbort = null;
        }
      }
    })();

    return this.voiceInstallJob;
  }

  cancelVoiceModelInstall(): boolean {
    if (!this.voiceInstallAbort) return false;
    this.voiceInstallAbort.abort();
    this.voiceInstallAbort = null;
    if (this.voiceInstallJob) {
      this.voiceInstallJob = {
        ...this.voiceInstallJob,
        phase: 'error',
        message: 'Download cancelled.',
        error: 'Download cancelled.',
        updatedAt: new Date().toISOString(),
      };
    }
    return true;
  }

  async useVoiceModel(modelId: string): Promise<StudioSettingsDto> {
    const existing = await loadUserConfig();
    const models = listVoiceModels(existing.voice);
    const target = models.find(m => m.id === modelId);
    if (!target) {
      throw new Error(`Unknown voice model "${modelId}"`);
    }
    if (!target.installed) {
      throw new Error(`Voice model "${target.name}" is not downloaded yet. Click Download & Configure first.`);
    }
    const nextVoice: VoiceConfig = {
      ...getVoiceConfigForModel(modelId),
      ...(existing.voice?.autoSend !== undefined ? { autoSend: existing.voice.autoSend } : {}),
    };
    await saveUserConfig({ voice: nextVoice });
    return this.getSettings();
  }

  async removeVoiceModel(modelId: string): Promise<boolean> {
    const existing = await loadUserConfig().catch(() => ({} as UserConfig));
    const def = VOICE_MODEL_CATALOG.find(m => m.id === modelId);
    const wasActive = Boolean(
      existing.voice && (
        existing.voice.preset === modelId
        || (def?.hfModelId && existing.voice.model === def.hfModelId)
        || (def?.modelFilename && existing.voice.modelPath?.endsWith(def.modelFilename))
      ),
    );
    const removed = await deleteVoiceModel(modelId);
    if (removed && wasActive) {
      const nextVoice: VoiceConfig = {
        engine: 'browser',
        ...(existing.voice?.autoSend !== undefined ? { autoSend: existing.voice.autoSend } : {}),
      };
      await saveUserConfig({ voice: nextVoice });
    }
    return removed;
  }

  // ---- Encrypted Secrets & Plain Vars ----

  private getSecrets(): SecretManager {
    if (!this.runtime.secrets) {
      this.runtime.secrets = new SecretManager(this.workspace.root);
    }
    return this.runtime.secrets;
  }

  listSecrets(): SecretMetadata[] {
    return this.getSecrets().listSecrets();
  }

  async setSecret(
    name: string,
    value: string,
    options?: { scope?: SecretScope; allow?: string[]; reloadModel?: boolean },
  ): Promise<SecretMetadata> {
    const sm = this.getSecrets();
    const meta = await sm.setSecret(name, value, options);
    sm.registerSecretResources(this.grantbound);
    if (
      options?.reloadModel !== false
      && !this.hasInjectedModel
      && (meta.name === 'OPENAI_API_KEY' || meta.name === 'ANTHROPIC_API_KEY')
    ) {
      const nextModel = createModel(undefined, this.workspace.root);
      if (nextModel) {
        this.model = nextModel;
        this.runtime.model = nextModel;
      }
    }
    return meta;
  }

  async updateSecretTargets(
    name: string,
    allow: string[],
    scope?: SecretScope,
  ): Promise<SecretMetadata | null> {
    const sm = this.getSecrets();
    const meta = await sm.updateSecretTargets(name, allow, scope);
    if (meta) {
      sm.registerSecretResources(this.grantbound);
    }
    return meta;
  }

  async deleteSecret(name: string, scope?: SecretScope): Promise<boolean> {
    return this.getSecrets().deleteSecret(name, scope);
  }

  listVars(): Array<{ name: string; value: string; scope: SecretScope }> {
    return this.getSecrets().listVars();
  }

  async setVar(name: string, value: string, scope?: SecretScope): Promise<void> {
    await this.getSecrets().setVar(name, value, scope);
  }

  async deleteVar(name: string, scope?: SecretScope): Promise<boolean> {
    return this.getSecrets().deleteVar(name, scope);
  }

  async importSecretsDotenv(
    dotenvText: string,
    options?: { scope?: SecretScope; allow?: string[] },
  ): Promise<{ imported: SecretMetadata[]; skipped: Array<{ name: string; reason: string }> }> {
    const entries = parseDotenvEntries(String(dotenvText ?? ''));
    const scope: SecretScope = options?.scope === 'global' ? 'global' : 'workspace';
    const allow = Array.isArray(options?.allow) ? options.allow : [];
    const imported: SecretMetadata[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    let importedProviderKey = false;

    for (const entry of entries) {
      let validName: string;
      try {
        validName = assertSafeVarName(entry.name);
      } catch (err) {
        skipped.push({ name: entry.name, reason: err instanceof Error ? err.message : 'INVALID_NAME' });
        continue;
      }
      const meta = await this.setSecret(validName, entry.value, {
        scope,
        allow,
        reloadModel: false,
      });
      imported.push(meta);
      if (validName === 'OPENAI_API_KEY' || validName === 'ANTHROPIC_API_KEY') {
        importedProviderKey = true;
      }
    }

    if (importedProviderKey && !this.hasInjectedModel) {
      const nextModel = createModel(undefined, this.workspace.root);
      if (nextModel) {
        this.model = nextModel;
        this.runtime.model = nextModel;
      }
    }
    return { imported, skipped };
  }

  // ---- Pending Approvals & Sessions ----

  listPendingApprovals(): Array<{ sessionId: string; approval: ApprovalRequestDto }> {
    return [...this.pendingApprovals.values()].map(p => ({ sessionId: p.sessionId, approval: p.request }));
  }

  async listSessions(): Promise<SessionSummary[]> {
    const list = await this.store.listSessions(this.coder.id);
    return list.map(item => ({
      ...item,
      approvalMode: this.sessionModes.get(item.runId) ?? item.approvalMode ?? this.approvalMode,
    }));
  }

  async createSession(options: { title?: string; approvalMode?: ApprovalMode } = {}): Promise<SessionMeta> {
    const sessionId = randomUUID();
    const mode = options.approvalMode && isValidMode(options.approvalMode)
      ? options.approvalMode
      : this.approvalMode;
    this.sessionModes.set(sessionId, mode);
    applySessionApprovalMode(this.grantbound, sessionId, mode, this.coder.id);
    this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
    this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${sessionId}-`);
    return this.store.upsertSessionMeta(this.coder.id, sessionId, {
      title: options.title?.trim() || undefined,
      approvalMode: mode,
    });
  }

  async getSessionDetail(sessionId: string): Promise<SessionDetailDto> {
    const [meta, events] = await Promise.all([
      this.store.getSessionMeta(this.coder.id, sessionId),
      this.store.readSessionRaw(this.coder.id, sessionId),
    ]);
    const customMode = this.sessionModes.get(sessionId) ?? meta?.approvalMode;
    const worktreePath = this.sessionWorktrees.get(sessionId);
    return {
      sessionId,
      title: meta?.title,
      approvalMode: customMode ?? this.approvalMode,
      hasCustomMode: Boolean(customMode),
      events,
      queuedMessages: this.listQueuedMessages(sessionId),
      ...(worktreePath ? { worktreePath } : {}),
      createdAt: meta?.createdAt,
      updatedAt: meta?.updatedAt,
    };
  }

  async updateSession(
    sessionId: string,
    patch: { title?: string; approvalMode?: ApprovalMode },
  ): Promise<SessionMeta> {
    if (patch.approvalMode !== undefined) {
      if (!isValidMode(patch.approvalMode)) {
        throw new Error('invalid approvalMode');
      }
      const prevMode = this.getMode(sessionId);
      if (patch.approvalMode === 'plan' && prevMode !== 'plan') {
        this.previousModesBeforePlan.set(sessionId, prevMode);
      }
      this.untrustedDowngradedSessionModes.delete(sessionId);
      this.sessionModes.set(sessionId, patch.approvalMode);
      applySessionApprovalMode(this.grantbound, sessionId, patch.approvalMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
      this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${sessionId}-`);
      this.syncQueuedMessageModes(sessionId, patch.approvalMode);
      this.syncActiveSubagentModes(sessionId);
      this.recheckPendingApprovals(sessionId);
    }
    return this.store.upsertSessionMeta(this.coder.id, sessionId, {
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(patch.approvalMode !== undefined ? { approvalMode: patch.approvalMode } : {}),
    });
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this.queuedMessages.delete(sessionId);
    this.pendingImmediateDispatch.delete(sessionId);
    this.steerBuffers.delete(sessionId);
    this.previousModesBeforePlan.delete(sessionId);
    this.untrustedDowngradedSessionModes.delete(sessionId);
    this.sessionWorktrees.delete(sessionId);
    try {
      this.store.getDatabase().prepare('DELETE FROM session_worktrees WHERE session_id = ?').run(sessionId);
    } catch { /* ignore */ }
    this.cancelSession(sessionId);
    this.askUserManager.cancelSession(sessionId);
    this.sessionModes.delete(sessionId);
    clearSessionApprovalMode(this.grantbound, sessionId, this.coder.id);
    this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
    this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${sessionId}-`);
    // Remove session-scoped views from memory
    for (let i = this.views.length - 1; i >= 0; i--) {
      if (this.views[i]?.sessionId === sessionId) {
        const removed = this.views.splice(i, 1)[0];
        if (removed) this.emit({ type: 'view_dismissed', viewId: removed.id });
      }
    }
    // Remove session-scoped allowlist rules belonging to this chat
    for (const rule of this.listAllowlistRules()) {
      if (rule.sessionId === sessionId) {
        this.grantbound.policy.remove(rule.id);
        this.removedPolicies.delete(rule.id);
      }
    }
    return this.store.deleteSession(this.coder.id, sessionId);
  }

  async forkSession(sourceRunId: string): Promise<{ sessionId: string; copiedEvents: number }> {
    const newId = randomUUID();
    const copiedEvents = await this.store.forkSession(this.coder.id, sourceRunId, newId);
    const sourceMode = this.sessionModes.get(sourceRunId);
    if (sourceMode) {
      this.sessionModes.set(newId, sourceMode);
      applySessionApprovalMode(this.grantbound, newId, sourceMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${newId}-`);
      this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${newId}-`);
    }
    return { sessionId: newId, copiedEvents };
  }

  // ---- Turn Ergonomics, Soft Steering, Side Questions (/btw), Usage, ATIF & Search ----

  private drainSessionSteer(sessionId: string): string[] {
    const buf = this.steerBuffers.get(sessionId);
    if (!buf || buf.length === 0) return [];
    this.steerBuffers.delete(sessionId);
    return [...buf];
  }

  steerSession(sessionId: string, text: string): { sessionId: string; queued: boolean; pendingCount: number } {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) {
      throw new Error('STEER_TEXT_REQUIRED');
    }
    const existing = this.steerBuffers.get(sessionId) ?? [];
    existing.push(trimmed);
    this.steerBuffers.set(sessionId, existing);
    this.emit({ type: 'steer_queued', sessionId, text: trimmed, pendingCount: existing.length });
    return { sessionId, queued: true, pendingCount: existing.length };
  }

  private async resolveModelForQuery(opts?: {
    modelId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel | string;
  }): Promise<{
    turnModel: LanguageModel;
    modelId?: string;
    modelLabel?: string;
    thinkingLevel: ThinkingLevel;
    contextWindow?: number;
  }> {
    let normalizedThinking: ThinkingLevel | undefined;
    if (opts?.thinkingLevel !== undefined && String(opts.thinkingLevel).trim() !== '') {
      normalizedThinking = normalizeThinkingLevel(String(opts.thinkingLevel));
      if (!normalizedThinking) {
        throw new Error('INVALID_THINKING_LEVEL: expected default, off, low, medium, high, or max');
      }
    }
    const requestedModelId = opts?.modelId?.trim() || undefined;
    const requestedModel = opts?.model?.trim() || undefined;

    if (this.hasInjectedModel && this.model) {
      let turnModel: LanguageModel =
        normalizedThinking && typeof this.model.withReasoningEffort === 'function'
          ? this.model.withReasoningEffort(normalizedThinking)
          : this.model;
      const savedCfg = await loadUserConfig().catch(() => ({} as UserConfig));
      const matchedProfile = requestedModelId && requestedModelId !== 'default'
        ? savedCfg.models?.find(m => m.id === requestedModelId)
        : savedCfg.defaultModelId
          ? savedCfg.models?.find(m => m.id === savedCfg.defaultModelId)
          : undefined;
      let resolvedThinkingLevel: ThinkingLevel = normalizedThinking ?? 'default';
      if (!normalizedThinking && matchedProfile?.defaultThinking) {
        resolvedThinkingLevel = matchedProfile.defaultThinking;
        if (typeof this.model.withReasoningEffort === 'function') {
          turnModel = this.model.withReasoningEffort(resolvedThinkingLevel);
        }
      }
      return {
        turnModel,
        modelId: matchedProfile?.id ?? requestedModelId,
        modelLabel: matchedProfile?.label ?? requestedModel ?? requestedModelId ?? turnModel.modelName,
        thinkingLevel: resolvedThinkingLevel,
        contextWindow: this.contextWindow,
      };
    }

    const modelOverrides: ModelConfigOverrides = {};
    if (requestedModelId && requestedModelId !== 'default') {
      modelOverrides.profileId = requestedModelId;
    }
    if (requestedModel) {
      modelOverrides.model = requestedModel;
    }
    if (normalizedThinking) {
      modelOverrides.thinkingLevel = normalizedThinking;
    }
    const hasOverrides = Object.keys(modelOverrides).length > 0;
    const resolvedCfg = resolveModelConfig(hasOverrides ? modelOverrides : undefined, this.workspace.root);
    if (!resolvedCfg) {
      if (modelOverrides.profileId) {
        const savedCfg = await loadUserConfig().catch(() => ({} as UserConfig));
        const exists = savedCfg.models?.some(m => m.id === modelOverrides.profileId);
        if (!exists) {
          throw new Error(`MODEL_NOT_FOUND: Configured model "${modelOverrides.profileId}" was not found.`);
        }
        throw new Error(
          `MODEL_NOT_CONFIGURED: Model "${modelOverrides.profileId}" is missing credentials. Add an API key or verify CLI availability in Settings -> General & Models.`,
        );
      }
      throw new Error(
        'MODEL_NOT_CONFIGURED: Configure an OpenAI, Anthropic, local Ollama, or Claude/Codex CLI provider in Settings -> General & Models.',
      );
    }
    const turnModel = createModel(hasOverrides ? modelOverrides : undefined, this.workspace.root);
    if (!turnModel) {
      throw new Error(
        'MODEL_NOT_CONFIGURED: Configure an OpenAI, Anthropic, local Ollama, or Claude/Codex CLI provider in Settings -> General & Models.',
      );
    }
    if (!hasOverrides && !this.model) {
      this.model = turnModel;
      this.runtime.model = turnModel;
    }
    return {
      turnModel,
      modelId: resolvedCfg.profileId ?? requestedModelId ?? 'default',
      modelLabel: resolvedCfg.label ?? (resolvedCfg.model || resolvedCfg.provider || 'default'),
      thinkingLevel: normalizeThinkingLevel(resolvedCfg.reasoningEffort) ?? normalizedThinking ?? 'default',
      contextWindow: resolvedCfg.contextWindow ?? this.contextWindow,
    };
  }

  /** Ephemeral read-only side question (`/btw`) using current session context WITHOUT mutating session history. */
  async askSideQuestion(
    sessionId: string,
    question: string,
    opts?: { modelId?: string; model?: string; thinkingLevel?: ThinkingLevel | string },
  ): Promise<{ answer: string; usage?: TokenUsage; estimatedUsd?: number }> {
    const trimmed = String(question ?? '').trim();
    if (!trimmed) {
      throw new Error('SIDE_QUESTION_REQUIRED');
    }
    const { turnModel, modelLabel } = await this.resolveModelForQuery(opts);
    const priorEvents = await this.store.readSessionRaw(this.coder.id, sessionId).catch(() => []);
    const history = buildHistoryFromSessionEvents(priorEvents);
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You are answering a brief read-only side question (/btw) about the ongoing conversation. Do not assume any tool execution; answer concisely from the conversation context.',
      },
      ...history,
      { role: 'user', content: trimmed },
    ];
    const turn = await turnModel.complete(messages, []);
    const answer = stripReasoning(turn.text || '').trim() || turn.text || '';
    const modelName = turnModel.modelName ?? modelLabel ?? '';
    const estimatedUsd = turn.usage && modelName
      ? estimateUsageCost(modelName, {
          inputTokens: turn.usage.inputTokens,
          outputTokens: turn.usage.outputTokens,
          cacheReadTokens: turn.usage.cachedTokens,
          cacheCreationTokens: turn.usage.cacheCreationTokens,
        }).totalUsd
      : undefined;
    return {
      answer,
      ...(turn.usage ? { usage: turn.usage } : {}),
      ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
    };
  }

  async forkSessionAtMessage(
    sessionId: string,
    upToMessageIndex: number,
    title?: string,
  ): Promise<ForkSessionAtMessageResult> {
    const result = await this.store.forkSessionAtMessage(sessionId, upToMessageIndex, title, {
      owner: this.coder.id,
    });
    const sourceMode = this.sessionModes.get(sessionId);
    if (sourceMode) {
      this.sessionModes.set(result.sessionId, sourceMode);
      applySessionApprovalMode(this.grantbound, result.sessionId, sourceMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${result.sessionId}-`);
      this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${result.sessionId}-`);
    }
    return result;
  }

  async rewindSession(
    sessionId: string,
    upToMessageIndex: number,
    opts?: { revertFiles?: boolean },
  ): Promise<RewindSessionResult & { revertedReceiptIds?: string[]; revertConflicts?: Array<{ receiptId: string; error: string }> }> {
    const revertedReceiptIds: string[] = [];
    const revertConflicts: Array<{ receiptId: string; error: string }> = [];

    if (opts?.revertFiles) {
      const priorEvents = await this.store.readSessionRaw(this.coder.id, sessionId).catch(() => []);
      const cutEnd = Number.isFinite(upToMessageIndex) ? Math.floor(upToMessageIndex) : -1;
      const droppedEvents = cutEnd < 0 ? priorEvents : priorEvents.slice(cutEnd + 1);
      const receiptIds: string[] = [];
      for (const raw of droppedEvents) {
        if (!raw || typeof raw !== 'object') continue;
        const ev = raw as { kind?: string; receiptId?: string };
        if (ev.kind === 'tool' && typeof ev.receiptId === 'string' && ev.receiptId) {
          receiptIds.push(ev.receiptId);
        }
      }
      // LIFO reverse order so newest writes revert first
      const seen = new Set<string>();
      for (const rid of [...receiptIds].reverse()) {
        if (seen.has(rid)) continue;
        seen.add(rid);
        const rec = await this.getReceipt(rid);
        if (!rec || rec.status !== 'succeeded' || rec.reversibleBy !== 'workspace.revert' || rec.reversedAt) continue;
        try {
          const rev = await this.reverseReceipt(rid);
          if (rev.status === 'succeeded') {
            revertedReceiptIds.push(rid);
          } else {
            revertConflicts.push({ receiptId: rid, error: rev.decision.reasonCode });
          }
        } catch (err) {
          revertConflicts.push({ receiptId: rid, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    const rewound = await this.store.rewindSessionToMessage(sessionId, upToMessageIndex, this.coder.id);
    return {
      ...rewound,
      ...(opts?.revertFiles ? { revertedReceiptIds, revertConflicts } : {}),
    };
  }

  async editAndRegenerateMessage(
    sessionId: string,
    messageIndex: number,
    newContent: string,
  ): Promise<{ sessionId: string; promise: Promise<LoopResult> }> {
    const trimmed = String(newContent ?? '').trim();
    if (!trimmed) {
      throw new Error('MESSAGE_CONTENT_REQUIRED');
    }
    const events = await this.store.readSessionRaw(this.coder.id, sessionId);
    const idx = Math.floor(messageIndex);
    if (!Number.isFinite(idx) || idx < 0 || idx >= events.length) {
      throw new Error(`INVALID_MESSAGE_INDEX:${messageIndex}`);
    }
    await this.store.rewindSessionToMessage(sessionId, idx - 1, this.coder.id);
    return this.startMessage({ sessionId, prompt: trimmed });
  }

  async compactSession(
    sessionId: string,
    opts?: { fromIndex?: number; upToIndex?: number },
  ): Promise<{ sessionId: string; compactedCount: number; summary: string; remainingCount: number }> {
    const events = await this.store.readSessionRaw(this.coder.id, sessionId);
    if (events.length === 0) {
      return { sessionId, compactedCount: 0, summary: '', remainingCount: 0 };
    }
    const start = opts?.fromIndex !== undefined ? Math.max(0, Math.floor(opts.fromIndex)) : 0;
    const end = opts?.upToIndex !== undefined ? Math.min(events.length - 1, Math.floor(opts.upToIndex)) : events.length - 1;
    if (start >= events.length || end < start) {
      return { sessionId, compactedCount: 0, summary: '', remainingCount: events.length };
    }

    const chatMsgs: ChatMessage[] = events.map(raw => {
      const ev = (raw && typeof raw === 'object' ? raw : {}) as {
        kind?: string;
        text?: string;
        summary?: string;
        name?: string;
        observation?: string;
      };
      if (ev.kind === 'user') return { role: 'user', content: ev.text ?? '' };
      if (ev.kind === 'assistant') return { role: 'assistant', content: ev.text ?? '' };
      if (ev.kind === 'compaction') return { role: 'user', content: ev.summary ?? '' };
      if (ev.kind === 'tool') return { role: 'assistant', content: `[tool ${ev.name ?? 'unknown'}]: ${(ev.observation ?? '').slice(0, 200)}` };
      return { role: 'assistant', content: JSON.stringify(ev).slice(0, 200) };
    });

    const compacted = await compactMessagesRange(chatMsgs, { fromIndex: start, upToIndex: end });
    if (compacted.compactedCount === 0) {
      return { sessionId, compactedCount: 0, summary: '', remainingCount: events.length };
    }

    const compactionEvent = {
      kind: 'compaction',
      summary: compacted.summary,
      compactedCount: compacted.compactedCount,
      at: nowIso(),
    };
    const nextEvents = [
      ...events.slice(0, start),
      compactionEvent,
      ...events.slice(end + 1),
    ];
    await this.store.replaceSessionMessages(sessionId, nextEvents, this.coder.id);
    return {
      sessionId,
      compactedCount: compacted.compactedCount,
      summary: compacted.summary,
      remainingCount: nextEvents.length,
    };
  }

  async getSessionUsage(sessionId: string): Promise<SessionUsageRecord | undefined> {
    return this.store.getSessionUsage(sessionId);
  }

  async getWorkspaceUsageSummary(): Promise<WorkspaceUsageSummary> {
    return this.store.getWorkspaceUsageSummary();
  }

  async exportSessionAtif(sessionId: string): Promise<AtifTrajectory> {
    const [events, receipts] = await Promise.all([
      this.store.readSessionRaw(this.coder.id, sessionId),
      this.listReceiptsBySession(sessionId),
    ]);
    const receiptById = new Map<string, Receipt>(receipts.map(r => [r.id, r]));

    let detectedModelName: string | undefined;
    for (const raw of events) {
      if (!raw || typeof raw !== 'object') continue;
      const ev = raw as { modelLabel?: string; modelId?: string };
      if (typeof ev.modelLabel === 'string' && ev.modelLabel) {
        detectedModelName = ev.modelLabel;
        break;
      }
      if (typeof ev.modelId === 'string' && ev.modelId) {
        detectedModelName = ev.modelId;
      }
    }

    const writer = new AtifTrajectoryWriter('', {
      sessionId,
      version: '1.5.3',
      ...(detectedModelName ? { modelName: detectedModelName } : {}),
    });

    let hasActiveAgentStep = false;
    for (const raw of events) {
      if (!raw || typeof raw !== 'object') continue;
      const ev = raw as {
        kind?: string;
        text?: string;
        reasoning?: string;
        at?: string;
        callId?: string;
        receiptId?: string;
        name?: string;
        arguments?: string;
        observation?: string;
        toolCalls?: Array<{ id: string; name: string; arguments: string }>;
        usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
      };
      if (ev.kind === 'user') {
        writer.recordUser(ev.text ?? '', ev.at);
        hasActiveAgentStep = false;
      } else if (ev.kind === 'assistant') {
        writer.recordAgentTurn({
          text: ev.text ?? '',
          ...(ev.reasoning ? { reasoning: ev.reasoning } : {}),
          ...(Array.isArray(ev.toolCalls) && ev.toolCalls.length > 0 ? { toolCalls: ev.toolCalls } : {}),
          ...(ev.usage && typeof ev.usage.inputTokens === 'number' && typeof ev.usage.outputTokens === 'number'
            ? {
                usage: {
                  inputTokens: ev.usage.inputTokens,
                  outputTokens: ev.usage.outputTokens,
                  ...(typeof ev.usage.cachedTokens === 'number' ? { cachedTokens: ev.usage.cachedTokens } : {}),
                },
              }
            : {}),
          ...(ev.at ? { timestamp: ev.at } : {}),
        });
        hasActiveAgentStep = true;
      } else if (ev.kind === 'tool') {
        const receipt = ev.receiptId ? receiptById.get(ev.receiptId) : undefined;
        const callId = ev.callId ?? ev.receiptId ?? `call_${randomUUID().slice(0, 8)}`;
        if (!hasActiveAgentStep) {
          writer.recordAgentTurn({
            text: '',
            toolCalls: [{ id: callId, name: ev.name ?? receipt?.capability ?? 'tool', arguments: ev.arguments ?? '{}' }],
            ...(ev.at ? { timestamp: ev.at } : {}),
          });
          hasActiveAgentStep = true;
        }
        const obs = ev.observation ?? (receipt ? JSON.stringify(receipt.resultSummary ?? { status: receipt.status }) : '');
        writer.recordToolResult(callId, obs);
      }
    }

    return writer.toJSON();
  }

  async searchSessionsFullText(query: string, limit = 20): Promise<SessionSearchResult[]> {
    return this.store.searchSessionsFullText(query, limit);
  }

  private requiresUiActionConfirmation(capabilityId: string): boolean {
    if (PROTECTED_UI_ACTION_CAPABILITIES.has(capabilityId)) return true;
    if (capabilityId.startsWith('mcp.')) return true;
    const cap = this.grantbound.getResource(capabilityId) as { risk?: string; sideEffects?: string[] } | undefined;
    if (!cap) return true;
    if (cap.risk && cap.risk !== 'low') return true;
    if (Array.isArray(cap.sideEffects) && cap.sideEffects.some(se => se !== 'ui_render')) return true;
    return false;
  }

  /** Prepare a capability execution from a Grantbound UI view so protected capabilities get a real HMAC inputHash. */
  async prepareAction(options: { capability: string; input: unknown }) {
    const prepared = await this.grantbound.prepare({
      subject: this.human,
      capability: options.capability,
      input: options.input,
      purpose: 'ui_action',
      context: { channel: 'gui', workspace: this.workspace.root },
    });
    return {
      capability: options.capability,
      inputHash: prepared.inputHash,
      requiresConfirmation: prepared.requiresConfirmation || this.requiresUiActionConfirmation(options.capability),
      preview: prepared.preview,
      obligations: prepared.obligations,
    };
  }

  /** Execute a capability directly from a Grantbound UI view using its actionToken (as the human owner). */
  async executeAction(options: { capability: string; input: unknown; actionToken?: string; confirmation?: { inputHash: string } }) {
    if (this.requiresUiActionConfirmation(options.capability) && !options.confirmation) {
      throw new Error(`VIEW_ACTION_FORBIDDEN_CAPABILITY:${options.capability} requires explicit confirmation before UI execution`);
    }
    return this.grantbound.executeWithResult({
      subject: this.human,
      capability: options.capability,
      input: options.input,
      actionToken: options.actionToken,
      confirmation: options.confirmation
        ? { inputHash: options.confirmation.inputHash, confirmedBy: this.human.id, approverSubject: this.human }
        : undefined,
      purpose: 'ui_action',
      context: { channel: 'gui', workspace: this.workspace.root },
    });
  }

  async resolveApproval(
    requestId: string,
    decision: {
      approved: boolean;
      reason?: string;
      alwaysAllow?: 'session' | 'workspace';
      commandPrefix?: string;
      pathPrefix?: string;
    },
  ): Promise<boolean> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return false;
    this.pendingApprovals.delete(requestId);

    if (decision.approved && decision.alwaysAllow) {
      const capId = pending.request.capability.id;
      const escalatedUntrusted = Boolean(
        pending.request.escalatedByPromptInjection
        || pending.request.provenance?.includes(PROMPT_INJECTION_PROVENANCE)
        || pending.request.escalatedByUntrustedInput
        || pending.request.provenance?.includes('untrusted_external'),
      );
      const unsafeCmd = typeof decision.commandPrefix === 'string' && decision.commandPrefix.trim()
        ? isUnsafeAllowlistCommandPrefix(decision.commandPrefix.trim())
        : false;
      const isWildcardHighRisk =
        !decision.commandPrefix?.trim()
        && !decision.pathPrefix?.trim()
        && (
          capId === 'workspace.bash'
          || capId === 'workspace.exec'
          || capId === 'workspace.bg_start'
          || capId === 'harness.subagent.run'
          || capId.startsWith('mcp.')
        );
      if (!escalatedUntrusted && !unsafeCmd && !isWildcardHighRisk) {
        await this.upsertAllowlistRule({
          capabilityId: capId,
          commandPrefix: decision.commandPrefix,
          pathPrefix: decision.pathPrefix,
          scope: decision.alwaysAllow,
          sessionId: decision.alwaysAllow === 'session' ? pending.sessionId : undefined,
        });
        // If this chat is in strict `ask` mode (session or workspace default), switch the chat to `allowlist` (priority 22)
        // so the allowlist rule the user just approved takes effect for subsequent calls in this chat.
        if (this.getMode(pending.sessionId) === 'ask') {
          this.setMode('allowlist', pending.sessionId);
        } else {
          this.recheckPendingApprovals(pending.sessionId);
        }
      }
    }

    this.emit({ type: 'approval_resolved', sessionId: pending.sessionId, requestId, approved: decision.approved });

    if (decision.approved) {
      pending.resolve({
        approved: true,
        confirmation: {
          inputHash: pending.request.inputHash,
          confirmedBy: this.human.id,
          approverSubject: this.human,
        },
      });
    } else {
      pending.resolve({ approved: false, reason: decision.reason ?? 'User denied' });
    }
    return true;
  }

  /**
   * Re-evaluate currently waiting approval requests after a mode switch, allowlist rule update, or trust change.
   * Never auto-approves requests escalated by detected prompt injection or explicit capability confirmation.
   */
  private recheckPendingApprovals(sessionId?: string): void {
    for (const [reqId, pending] of [...this.pendingApprovals.entries()]) {
      if (sessionId && pending.sessionId !== sessionId) continue;
      if (
        pending.request.escalatedByPromptInjection
        || pending.request.provenance?.includes(PROMPT_INJECTION_PROVENANCE)
      ) {
        continue;
      }
      if (pending.request.capability.confirmation !== 'none') continue;
      const capId = pending.request.capability.id;
      const capRes = this.grantbound.getResource(capId);
      const decision = this.grantbound.authorizeSync({
        subject: this.coder,
        operation: pending.request.capability.operation,
        resource: capRes ?? { id: capId },
        proposedInput: pending.request.input,
        purpose: 'coding',
        context: {
          purpose: 'coding',
          channel: 'gui',
          workspace: this.workspace.root,
          sessionId: pending.sessionId,
          ...modeContextFor(this.getMode(pending.sessionId)),
          ...(pending.request.provenance && pending.request.provenance.length > 0 ? { provenance: pending.request.provenance } : {}),
        },
      });
      const stillNeedsConfirm = decision.obligations.some(
        o => o.type === 'human_review' || o.type === 'preview_changes' || (o.type === 'require_confirmation' && o.mode !== 'none'),
      );
      if (decision.effect === 'allow' && !stillNeedsConfirm) {
        this.pendingApprovals.delete(reqId);
        this.emit({ type: 'approval_resolved', sessionId: pending.sessionId, requestId: reqId, approved: true });
        pending.resolve({
          approved: true,
          confirmation: {
            inputHash: pending.request.inputHash,
            confirmedBy: this.human.id,
            approverSubject: this.human,
          },
        });
      }
    }
  }

  cancelSession(sessionId: string): boolean {
    const ac = this.activeControllers.get(sessionId);
    this.askUserManager.cancelSession(sessionId);
    if (!ac) return false;
    ac.abort();
    // Immediately unblock any non-detached pending approvals belonging to this parent chat turn.
    // Detached background subagents keep running and keep their own approval prompts alive.
    for (const [reqId, pending] of this.pendingApprovals) {
      if (pending.sessionId === sessionId && !pending.detached) {
        this.pendingApprovals.delete(reqId);
        this.emit({ type: 'approval_resolved', sessionId, requestId: reqId, approved: false });
        pending.resolve({ approved: false, reason: 'Session cancelled' });
      }
    }
    return true;
  }

  // ---- Subagent Runs, Hierarchy, Transcripts, Steering & Launch ----

  listSubagentRuns(sessionId?: string): SubagentRunRecord[] {
    return this.runtime.subagentJobs?.list(sessionId ? { parentSessionId: sessionId } : undefined) ?? [];
  }

  getSubagentRun(runId: string): SubagentRunRecord | undefined {
    return this.runtime.subagentJobs?.get(runId);
  }

  cancelSubagentRun(runId: string): boolean {
    return this.runtime.subagentJobs?.cancel(runId) ?? false;
  }

  getSubagentHierarchy(sessionId?: string): SubagentHierarchyNode[] {
    return this.runtime.subagentJobs?.getHierarchyTree(sessionId ? { parentSessionId: sessionId } : undefined) ?? [];
  }

  async getSubagentTranscript(runId: string): Promise<{
    run: SubagentRunRecord;
    childSessionId?: string;
    events: unknown[];
  }> {
    let run = this.runtime.subagentJobs?.get(runId);
    if (!run) {
      const persisted = await this.store.getSubagentRun(runId);
      if (persisted) run = persistedRunToRecord(persisted);
    }
    if (!run) {
      throw new Error(`SUBAGENT_RUN_NOT_FOUND:${runId}`);
    }
    let events: unknown[] = [];
    if (run.childSessionId) {
      events = await this.store.readSessionRaw(run.subjectId, run.childSessionId).catch(() => []);
      if (events.length === 0) {
        const loaded = await SessionLog.load(this.workspace, run.childSessionId).catch(() => undefined);
        if (loaded && loaded.events.length > 0) events = loaded.events;
      }
    }
    return {
      run,
      ...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
      events,
    };
  }

  async steerSubagent(
    runId: string,
    message: string,
  ): Promise<{ mode: 'steered' | 'resumed'; run: SubagentRunRecord }> {
    const trimmed = String(message ?? '').trim();
    if (!trimmed) {
      throw new Error('SUBAGENT_STEER_MESSAGE_REQUIRED');
    }
    const jobs = this.runtime.subagentJobs;
    if (!jobs) {
      throw new Error('SUBAGENT_JOBS_UNAVAILABLE');
    }
    const existing = jobs.get(runId);
    if (!existing) {
      throw new Error(`SUBAGENT_RUN_NOT_FOUND:${runId}`);
    }
    if (existing.status === 'running') {
      jobs.enqueueSteer(runId, trimmed);
      return { mode: 'steered', run: jobs.get(runId) ?? existing };
    }

    // Resume completed/failed/cancelled child session in background
    const resumed = await this.launchSubagent({
      name: existing.name,
      displayName: existing.displayName,
      goal: trimmed,
      capabilities: existing.allow.length > 0 ? existing.allow : undefined,
      model: existing.model,
      parentSessionId: existing.parentSessionId,
      parentRunId: existing.runId,
      resumeSessionId: existing.childSessionId,
      existingWorktreePath: existing.worktreePath,
    });
    return { mode: 'resumed', run: resumed };
  }

  async launchSubagent(opts: {
    name?: string;
    displayName?: string;
    goal: string;
    prompt?: string;
    capabilities?: string[];
    model?: string;
    worktree?: boolean;
    parentSessionId?: string;
    parentRunId?: string;
    maxTurns?: number;
    resumeSessionId?: string;
    existingWorktreePath?: string;
  }): Promise<SubagentRunRecord> {
    const goal = String(opts.goal ?? '').trim();
    if (!goal) {
      throw new Error('SUBAGENT_GOAL_REQUIRED');
    }
    const jobs = this.runtime.subagentJobs;
    if (!jobs) {
      throw new Error('SUBAGENT_JOBS_UNAVAILABLE');
    }
    const name = opts.name?.trim() || `worker-${randomUUID().slice(0, 6)}`;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      throw new Error('INVALID_SUBAGENT_NAME: use alphanumeric, dash, or underscore characters only');
    }
    const saved = await loadSubagent(this.workspace, name).catch(() => undefined);

    let allow: string[];
    if (Array.isArray(opts.capabilities) && opts.capabilities.length > 0) {
      allow = [...new Set(opts.capabilities.map(c => c.trim()).filter(Boolean))];
      for (const capId of allow) {
        if (FORBIDDEN_SUBAGENT_CAPABILITIES.has(capId)) {
          throw new Error(`SUBAGENT_RECURSIVE_DELEGATION_DENIED:${capId}`);
        }
        if (!this.grantbound.getResource(capId)) {
          throw new Error(`SUBAGENT_UNKNOWN_CAPABILITY:${capId}`);
        }
      }
    } else if (saved) {
      allow = [...saved.spec.allow];
    } else {
      allow = [...DEFAULT_SUBAGENT_ALLOW];
    }

    const { turnModel } = await this.resolveModelForQuery(opts.model ? { model: opts.model } : undefined);
    const displayName = opts.displayName?.trim() || saved?.spec.displayName;

    let worktreePath = opts.existingWorktreePath;
    if (!worktreePath && opts.worktree) {
      try {
        const wt = await createWorktree(this.workspace.root, { name: `sub-${name}-${randomUUID().slice(0, 6)}` });
        worktreePath = wt.path;
        this.terminals.registerWorktree(wt.path);
      } catch {
        // Non-git workspace: gracefully proceed in main workspace
      }
    }

    const subjectId = subagentSubjectId(name);
    const childSessionId = opts.resumeSessionId?.trim() || randomUUID();
    const created = jobs.createRun({
      name,
      displayName,
      subjectId,
      parentSessionId: opts.parentSessionId,
      parentRunId: opts.parentRunId,
      childSessionId,
      worktreePath,
      model: opts.model?.trim() || saved?.spec.model,
      goal,
      allow,
      background: true,
    });

    const specNow = nowIso();
    const inlineSpec = saved && !opts.prompt && !(opts.capabilities && opts.capabilities.length > 0)
      ? undefined
      : {
          spec: {
            id: subjectId,
            name,
            ...(displayName ? { displayName } : {}),
            allow,
            createdAt: saved?.spec.createdAt ?? specNow,
            updatedAt: specNow,
            ...(opts.model?.trim() ? { model: opts.model.trim() } : saved?.spec.model ? { model: saved.spec.model } : {}),
          } satisfies SubagentSpec,
          prompt: opts.prompt?.trim() || saved?.prompt || `You are specialist subagent "${name}". Complete the assigned goal thoroughly and concisely.`,
        };

    const approvalSessionId = opts.parentSessionId ?? created.runId;
    const secrets = this.getSecrets();

    void (async () => {
      try {
        const res = await runNamedSubagent({
          workspace: this.workspace,
          name,
          goal,
          grantbound: this.grantbound,
          model: turnModel,
          store: this.store,
          checkpoints: this.runtime.checkpoints,
          secrets,
          parentSubject: this.coder,
          maxTurns: opts.maxTurns,
          parentSessionId: opts.parentSessionId,
          inlineSpec,
          modelName: opts.model?.trim() || saved?.spec.model,
          worktreePath,
          resumeSessionId: opts.resumeSessionId,
          childSessionId,
          signal: created.controller.signal,
          pollSteerMessages: () => jobs.drainSteer(created.runId),
          callbacks: {
            onToolStart: call => {
              jobs.appendLog(
                created.runId,
                { kind: 'tool_start', toolName: call.name, summary: `Calling ${call.name}` },
                { activeTool: call.name },
              );
            },
            onToolEnd: (call, receipt) => {
              jobs.appendLog(
                created.runId,
                { kind: 'tool_end', toolName: call.name, status: receipt.status, summary: `${call.name} (${receipt.status})` },
                { activeTool: undefined },
              );
            },
            onTurnEnd: turn => {
              jobs.appendLog(created.runId, { kind: 'status', summary: `Completed turn ${turn}` }, { turns: turn });
            },
            onApprovalRequired: req => {
              const decorated: SubagentApprovalRequest = {
                ...req,
                subagentName: name,
                subagentRunId: created.runId,
                ...(displayName ? { subagentDisplayName: displayName } : {}),
                preview: {
                  ...req.preview,
                  subagentName: name,
                  subagentRunId: created.runId,
                  ...(displayName ? { subagentDisplayName: displayName } : {}),
                },
              };
              return this.enqueueApproval(approvalSessionId, decorated, created.controller.signal, true);
            },
          },
        });
        jobs.completeRun(created.runId, {
          childSessionId: res.sessionId,
          worktreePath: res.worktreePath ?? worktreePath,
          model: res.model ?? opts.model,
          turns: res.turns,
          stopReason: res.stopReason,
          text: res.text,
          provenance: res.provenance,
          delegationIds: res.delegationIds,
          usage: res.usage,
        });
      } catch (err) {
        jobs.failRun(created.runId, err);
      }
    })();

    return created.record;
  }

  // ---- Unified Mission Control Inbox ----

  async getInboxSummary(): Promise<InboxSummaryDto> {
    const gitSummary = await this.getGitStatus().catch(() => null);
    return {
      pendingApprovals: this.listPendingApprovals(),
      pendingQuestions: this.askUserManager.listPending(),
      runningSessionIds: this.listRunningSessions(),
      activeSubagents: this.listSubagentRuns().filter(r => r.status === 'running'),
      activeBgTasks: this.bgTasks.list().filter(t => t.status === 'running'),
      recentAutomations: this.automationStore.listRuns(undefined, 20),
      gitSummary,
    };
  }

  // ---- Git & Worktrees ----

  async getGitStatus(cwd?: string): Promise<GitStatusDetailed> {
    return getGitStatusDetailed(cwd ?? this.workspace.root);
  }

  async getGitDiff(opts?: GitDiffStructuredOptions & { cwd?: string }): Promise<ParsedFileDiff[]> {
    return getGitDiffStructured(opts?.cwd ?? this.workspace.root, opts);
  }

  async gitStage(paths: string[], cwd?: string): Promise<{ staged: string[] }> {
    return gitStageFiles(cwd ?? this.workspace.root, paths);
  }

  async gitUnstage(paths: string[], cwd?: string): Promise<{ unstaged: string[] }> {
    return gitUnstageFiles(cwd ?? this.workspace.root, paths);
  }

  async gitDiscard(paths: string[], cwd?: string): Promise<{ discarded: string[] }> {
    return gitDiscardFiles(cwd ?? this.workspace.root, paths);
  }

  async gitStageHunk(patch: string, cwd?: string): Promise<{ applied: boolean; paths: string[] }> {
    return gitStageHunk(cwd ?? this.workspace.root, patch);
  }

  async gitCommit(message: string, opts?: GitCommitOptions & { cwd?: string }): Promise<GitCommitResult> {
    return gitCommit(opts?.cwd ?? this.workspace.root, message, opts);
  }

  async gitListBranches(cwd?: string): Promise<GitBranchInfo[]> {
    return gitListBranches(cwd ?? this.workspace.root);
  }

  async gitCheckoutBranch(
    name: string,
    create = false,
    baseRef?: string,
    cwd?: string,
  ): Promise<{ branch: string; created: boolean; head: string }> {
    return gitCheckoutBranch(cwd ?? this.workspace.root, name, create, baseRef);
  }

  async gitPush(
    remote?: string,
    branch?: string,
    opts?: GitPushOptions & { cwd?: string },
  ): Promise<GitPushResult> {
    return gitPush(opts?.cwd ?? this.workspace.root, remote, branch, opts);
  }

  async gitCreatePr(opts: GitCreatePrOptions & { cwd?: string }): Promise<GitCreatePrResult> {
    return gitCreatePr(opts.cwd ?? this.workspace.root, opts);
  }

  async listWorktrees(): Promise<GitWorktreeInfo[]> {
    const list = await listWorktrees(this.workspace.root);
    this.knownWorktrees.clear();
    for (const wt of list) {
      const wtReal = await realpath(wt.path).catch(() => resolve(wt.path));
      if (!isSensitiveHostPath(wtReal)) {
        this.knownWorktrees.add(wtReal);
        this.runtime.allowedWorktrees?.add(wtReal);
      }
    }
    return list;
  }

  async createWorktree(opts?: CreateWorktreeOptions): Promise<CreateWorktreeResult> {
    const res = await createWorktree(this.workspace.root, opts);
    const wtReal = await realpath(res.path).catch(() => resolve(res.path));
    if (!isSensitiveHostPath(wtReal)) {
      this.knownWorktrees.add(wtReal);
      this.runtime.allowedWorktrees?.add(wtReal);
    }
    this.terminals.registerWorktree(res.path);
    return res;
  }

  async removeWorktree(worktreePath: string, opts?: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
    const res = await removeWorktree(this.workspace.root, worktreePath, opts);
    const wtReal = await realpath(worktreePath).catch(() => resolve(worktreePath));
    this.knownWorktrees.delete(wtReal);
    this.runtime.allowedWorktrees?.delete(wtReal);
    this.terminals.unregisterWorktree(worktreePath);
    return res;
  }

  async mergeWorktree(worktreePath: string, opts?: MergeWorktreeOptions): Promise<MergeWorktreeResult> {
    const res = await mergeWorktree(this.workspace.root, worktreePath, opts);
    if (opts?.removeAfterMerge) {
      const wtReal = await realpath(worktreePath).catch(() => resolve(worktreePath));
      this.knownWorktrees.delete(wtReal);
      this.runtime.allowedWorktrees?.delete(wtReal);
      this.terminals.unregisterWorktree(worktreePath);
    }
    return res;
  }

  private isAllowedWorktreePathSync(absPath: string): boolean {
    if (isSensitiveHostPath(absPath)) return false;
    let candidateReal: string;
    let rootReal: string;
    try {
      candidateReal = realpathSync(absPath);
      rootReal = realpathSync(this.workspace.root);
    } catch {
      return false;
    }
    if (isSensitiveHostPath(candidateReal)) return false;
    if (candidateReal === rootReal) return true;
    // Verified git worktrees (including ones stored under .harness/worktrees/*) are always allowed
    if (this.knownWorktrees.has(candidateReal)) {
      return true;
    }
    try {
      const dotGitPath = join(candidateReal, '.git');
      const st = lstatSync(dotGitPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        const content = readFileSync(dotGitPath, 'utf8');
        const m = content.match(/^gitdir:\s*(.+)$/m);
        if (m?.[1]) {
          const gitDirReal = realpathSync(resolve(candidateReal, m[1].trim()));
          const worktreesBase = realpathSync(join(rootReal, '.git', 'worktrees'));
          const gitRel = relative(worktreesBase, gitDirReal).replace(/\\/g, '/');
          if (gitRel && !gitRel.startsWith('..') && !gitRel.startsWith('/')) {
            this.knownWorktrees.add(candidateReal);
            return true;
          }
        }
      }
    } catch {
      // Not a valid worktree of this repository
    }
    const rel = relative(rootReal, candidateReal).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) {
      const segs = rel.split('/').filter(Boolean).map(s => s.toLowerCase());
      if (!segs.includes('.git') && !segs.includes('.harness')) {
        return true;
      }
    }
    return false;
  }

  getSessionWorktree(sessionId: string): string | undefined {
    return this.sessionWorktrees.get(sessionId);
  }

  setSessionWorktree(
    sessionId: string,
    worktreePath: string | null,
  ): { sessionId: string; worktreePath: string | null } {
    const cleanSid = sessionId.trim();
    if (!cleanSid) throw new Error('SESSION_ID_REQUIRED');
    const db = this.store.getDatabase();
    if (!worktreePath || !worktreePath.trim()) {
      this.sessionWorktrees.delete(cleanSid);
      db.prepare('DELETE FROM session_worktrees WHERE session_id = ?').run(cleanSid);
      return { sessionId: cleanSid, worktreePath: null };
    }
    const resolved = resolve(this.workspace.root, worktreePath.trim());
    if (!this.isAllowedWorktreePathSync(resolved)) {
      throw new Error('OUTSIDE_WORKSPACE: worktreePath must reside within the active workspace or be a verified git worktree');
    }
    this.sessionWorktrees.set(cleanSid, resolved);
    this.terminals.registerWorktree(resolved);
    this.runtime.allowedWorktrees?.add(resolved);
    db.prepare(
      `INSERT INTO session_worktrees (session_id, worktree_path, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET worktree_path = excluded.worktree_path, updated_at = excluded.updated_at`,
    ).run(cleanSid, resolved, nowIso());
    return { sessionId: cleanSid, worktreePath: resolved };
  }

  // ---- Plan & Steps ----

  getSessionPlan(sessionId: string): SessionPlan | undefined {
    return this.workflowStore.getPlan(sessionId);
  }

  saveSessionPlan(
    sessionId: string,
    patch: { title?: string; markdown?: string; status?: PlanStatus; comments?: PlanComment[] },
  ): SessionPlan {
    const existing = this.workflowStore.getPlan(sessionId);
    return this.workflowStore.savePlan(sessionId, {
      title: patch.title,
      markdown: patch.markdown ?? existing?.markdown ?? '',
      status: patch.status,
      comments: patch.comments,
    });
  }

  addPlanComment(
    sessionId: string,
    comment: { id?: string; lineStart: number; lineEnd?: number; quote?: string; body: string },
  ): PlanComment {
    return this.workflowStore.addPlanComment(sessionId, comment);
  }

  resolvePlanComment(sessionId: string, commentId: string, resolved = true): PlanComment | undefined {
    return this.workflowStore.resolvePlanComment(sessionId, commentId, resolved);
  }

  approveSessionPlan(sessionId: string): { plan: SessionPlan; approvalMode: ApprovalMode } {
    const plan = this.workflowStore.setPlanStatus(sessionId, 'approved');
    if (!plan) {
      throw new Error(`WORKFLOW_PLAN_NOT_FOUND:${sessionId}`);
    }
    const currentMode = this.getMode(sessionId);
    let nextMode = currentMode;
    if (currentMode === 'plan') {
      const prev = this.previousModesBeforePlan.get(sessionId);
      nextMode = prev && prev !== 'plan'
        ? prev
        : this.approvalMode !== 'plan'
          ? this.approvalMode
          : 'allowlist';
      this.previousModesBeforePlan.delete(sessionId);
      this.setMode(nextMode, sessionId);
    }
    return { plan, approvalMode: nextMode };
  }

  getSessionSteps(sessionId: string): SessionStepsState | undefined {
    return this.workflowStore.getSteps(sessionId);
  }

  // ---- Interactive AskUser ----

  listPendingQuestions(sessionId?: string): PendingAskUser[] {
    return this.askUserManager.listPending(sessionId);
  }

  answerQuestion(questionId: string, answers: AskUserAnswers): boolean {
    return this.askUserManager.answer(questionId, answers);
  }

  skipQuestion(questionId: string): boolean {
    return this.askUserManager.skip(questionId);
  }

  // ---- Browser & Live Preview ----

  getBrowserState(sessionId?: string): BrowserSessionState | undefined {
    return this.browserManager.getState(sessionId);
  }

  async browserNavigate(url: string, sessionId?: string): Promise<BrowserNavigateResult> {
    return this.browserManager.navigate(sessionId, url);
  }

  async browserClick(input: string | BrowserClickCoords, sessionId?: string): Promise<BrowserClickResult> {
    return this.browserManager.click(sessionId, input);
  }

  async browserType(selector: string, text: string, sessionId?: string): Promise<BrowserTypeResult> {
    return this.browserManager.type(sessionId, selector, text);
  }

  async browserScreenshot(sessionId?: string): Promise<BrowserScreenshotResult> {
    return this.browserManager.screenshot(sessionId);
  }

  browserSetHumanControl(active: boolean, sessionId?: string): BrowserSessionState {
    return this.browserManager.setHumanControl(sessionId, active);
  }

  async probePreviewPorts(ports?: readonly number[]): Promise<LocalPreviewTarget[]> {
    return probeLocalPorts(ports);
  }

  // ---- Interactive Terminals & Background Tasks ----

  listTerminals(): TerminalSession[] {
    return this.terminals.list();
  }

  createTerminal(opts?: CreateTerminalOptions): TerminalSession {
    return this.terminals.create(opts);
  }

  writeTerminal(id: string, data: string): void {
    this.terminals.write(id, data);
  }

  resizeTerminal(id: string, cols: number, rows: number): void {
    this.terminals.resize(id, cols, rows);
  }

  getTerminalBuffer(id: string): string {
    return this.terminals.getBuffer(id);
  }

  async killTerminal(id: string): Promise<boolean> {
    return this.terminals.kill(id);
  }

  listBgTasks(): BackgroundTaskRecord[] {
    return this.bgTasks.list();
  }

  startBgTask(opts: BackgroundTaskStartOptions): BackgroundTaskRecord {
    return this.bgTasks.start(opts);
  }

  getBgTaskOutput(id: string, tailLines?: number): BackgroundTaskOutput {
    return this.bgTasks.getOutput(id, tailLines);
  }

  async stopBgTask(id: string): Promise<BackgroundTaskRecord> {
    return this.bgTasks.stop(id);
  }

  // ---- Scheduled Automations ----

  listAutomations(): AutomationRecord[] {
    return this.automationStore.list();
  }

  createAutomation(input: CreateAutomationInput): AutomationRecord {
    return this.automationStore.create(input);
  }

  updateAutomation(id: string, patch: UpdateAutomationInput): AutomationRecord | undefined {
    return this.automationStore.update(id, patch);
  }

  deleteAutomation(id: string): boolean {
    return this.automationStore.delete(id);
  }

  async runAutomationNow(id: string): Promise<AutomationRunRecord> {
    return this.automationScheduler.runNow(id);
  }

  listAutomationRuns(automationId?: string, limit?: number): AutomationRunRecord[] {
    return this.automationStore.listRuns(automationId, limit);
  }

  // ---- Code Intelligence, Declarative Hooks, Rules, Scoped Skills, Swarm, Trust & MCP Snippet ----

  async getDiagnostics(filePath?: string): Promise<CodeDiagnostic[]> {
    return this.codeIntel.getDiagnostics(this.workspace.root, filePath);
  }

  async searchSymbols(query: string, limit?: number): Promise<CodeSymbol[]> {
    return this.codeIntel.findSymbols(this.workspace.root, query, limit);
  }

  async getHooksConfig(): Promise<DeclarativeHooksConfig> {
    return loadHooksConfig(this.workspace.root);
  }

  async saveHooksConfig(cfg: DeclarativeHooksConfig): Promise<DeclarativeHooksConfig> {
    await saveHooksConfig(this.workspace.root, cfg);
    return loadHooksConfig(this.workspace.root);
  }

  async listRules(): Promise<ConditionalRule[]> {
    return listConditionalRules(this.workspace.root);
  }

  async saveRule(name: string, content: string): Promise<ConditionalRule> {
    return saveConditionalRule(this.workspace.root, name, content);
  }

  async deleteRule(name: string): Promise<boolean> {
    return deleteConditionalRule(this.workspace.root, name);
  }

  async listScopedSkills(): Promise<ScopedSkillEntry[]> {
    return listAllSkillsWithScope(this.workspace.root, this.userSkillsDir);
  }

  async readSkillResource(
    skillName: string,
    relPath: string,
  ): Promise<{ skillName: string; path: string; content: string; bytes: number }> {
    const cleanName = skillName.trim();
    const skills = await this.listScopedSkills();
    const matched = skills.find(s => s.name === cleanName);
    if (!matched) {
      throw new Error(`SKILL_NOT_FOUND:${cleanName}`);
    }
    const res = await readSkillResource(matched.dir, relPath);
    return { skillName: matched.name, ...res };
  }

  getSwarmMessages(since?: number, channel?: string, limit?: number): SwarmMessage[] {
    return this.swarmBoard.readMessages({ since, channel, limit });
  }

  postSwarmMessage(sender: string, text: string, channel?: string): SwarmMessage {
    return this.swarmBoard.postMessage({ sender, text, channel });
  }

  listSwarmTasks(channel?: string, status?: SwarmTaskStatus): SwarmTask[] {
    return this.swarmBoard.listTasks(channel, status);
  }

  async getWorkspaceTrust(): Promise<{ workspace: string; trusted: boolean; trustedWorkspaces: string[] }> {
    const normalized = resolve(this.workspace.root);
    const trustedWorkspaces = await readTrustedWorkspaces();
    return {
      workspace: normalized,
      trusted: trustedWorkspaces.includes(normalized),
      trustedWorkspaces,
    };
  }

  async setWorkspaceTrust(trusted: boolean): Promise<{ workspace: string; trusted: boolean; trustedWorkspaces: string[] }> {
    const normalized = resolve(this.workspace.root);
    const nextTrusted = Boolean(trusted);
    const current = await readTrustedWorkspaces();
    const next = nextTrusted
      ? [...new Set([...current, normalized])]
      : current.filter(p => p !== normalized);
    await writeTrustedWorkspaces(next);
    this.runtime.trusted = nextTrusted;
    this.codeIntel.setTrusted(nextTrusted);
    if (nextTrusted) {
      // Restore persisted workspace allowlist rules that were clamped to priority <= 20 while untrusted
      if (this.store.persistence.policies) {
        const persisted = await this.store.persistence.policies().catch(() => []);
        for (const pol of persisted) {
          if (!pol.id.startsWith('allowlist-') || pol.id.startsWith('allowlist-session-')) continue;
          if (isSystemProtectedPolicyId(pol.id)) continue;
          const resId = typeof pol.resource?.id === 'string' ? pol.resource.id.trim() : '';
          if (pol.effect === 'allow' && (resId === '*' || resId === '**' || resId.startsWith('secret:'))) continue;
          const { system: _strippedSystem, ...cleanPol } = pol;
          const restoredPriority = typeof cleanPol.priority === 'number' && Number.isFinite(cleanPol.priority)
            ? Math.min(Math.max(cleanPol.priority, 25), 40)
            : 25;
          this.grantbound.policy.replace({ ...cleanPol, priority: restoredPriority });
        }
      }
      // Restore session modes that were downgraded from turbo/autonomous to ask while the workspace was untrusted
      for (const [sid, savedMode] of [...this.untrustedDowngradedSessionModes.entries()]) {
        if (this.sessionModes.get(sid) === 'ask') {
          this.sessionModes.set(sid, savedMode);
          applySessionApprovalMode(this.grantbound, sid, savedMode, this.coder.id);
          this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sid}-`);
          this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${sid}-`);
          this.syncQueuedMessageModes(sid, savedMode);
          this.syncActiveSubagentModes(sid);
        }
        this.untrustedDowngradedSessionModes.delete(sid);
      }
      this.syncActiveSubagentModes();
      this.recheckPendingApprovals();
      if (this.startSchedulerEnabled && !this.automationScheduler.isRunning()) {
        this.automationScheduler.start();
      }
      await this.reloadConnectors().catch(() => {});
    } else {
      this.automationScheduler.stop();
      // Unmount stdio MCP servers immediately when trust is revoked
      const file = await readMcpConfigFile(this.workspace).catch(() => ({ servers: {} as Record<string, McpServerConfig> }));
      for (const [name, cfg] of Object.entries(file.servers ?? {})) {
        if (cfg && resolveMcpTransport(cfg) === 'stdio') {
          this.unmountConnector(name);
          this.connectorStatuses.set(name, {
            status: 'configured',
            tools: [],
            error: 'Workspace must be trusted before starting stdio MCP servers',
            checkedAt: new Date().toISOString(),
          });
        }
      }
    }
    return {
      workspace: normalized,
      trusted: nextTrusted,
      trustedWorkspaces: next,
    };
  }

  getMcpServerSnippet(options?: { port?: number; host?: string }): {
    command: string;
    args: string[];
    url: string;
    claudeDesktopJson: Record<string, unknown>;
    cursorJson: Record<string, unknown>;
  } {
    const host = options?.host?.trim() || '127.0.0.1';
    const port = options?.port ?? 3333;
    const url = `http://${host}:${port}/mcp`;
    const command = 'grantbound';
    const args = ['mcp', '--workspace', this.workspace.root];
    const serverEntry = { command, args };
    return {
      command,
      args,
      url,
      claudeDesktopJson: {
        mcpServers: {
          grantbound: serverEntry,
        },
      },
      cursorJson: {
        mcpServers: {
          grantbound: {
            url,
            ...serverEntry,
          },
        },
      },
    };
  }

  isSessionRunning(sessionId: string): boolean {
    return this.activeControllers.has(sessionId);
  }

  listRunningSessions(): string[] {
    return [...this.activeControllers.keys()];
  }

  private closed = false;

  private toQueuedDto(item: QueuedMessageRecord): QueuedMessageDto {
    return {
      id: item.id,
      sessionId: item.sessionId,
      prompt: item.prompt,
      ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
      ...(item.approvalMode ? { approvalMode: item.approvalMode } : {}),
      ...(item.modelId ? { modelId: item.modelId } : {}),
      ...(item.model ? { model: item.model } : {}),
      ...(item.thinkingLevel ? { thinkingLevel: item.thinkingLevel } : {}),
      queuedAt: item.queuedAt,
    };
  }

  listQueuedMessages(sessionId: string): QueuedMessageDto[] {
    return (this.queuedMessages.get(sessionId) ?? []).map(item => this.toQueuedDto(item));
  }

  private emitQueueUpdated(sessionId: string): void {
    this.emit({ type: 'queue_updated', sessionId, queue: this.listQueuedMessages(sessionId) });
  }

  async enqueueMessage(options: {
    sessionId?: string;
    prompt: string;
    attachmentIds?: string[];
    maxTurns?: number;
    approvalMode?: ApprovalMode;
    modelId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel | string;
  }): Promise<
    | { sessionId: string; queued: false; promise: Promise<LoopResult> }
    | { sessionId: string; queued: true; queueItem: QueuedMessageDto; queue: QueuedMessageDto[] }
  > {
    const sessionId = options.sessionId ?? randomUUID();
    const trimmedPrompt = options.prompt.trim();
    const cleanAttachmentIds = Array.isArray(options.attachmentIds)
      ? [...new Set(options.attachmentIds.filter(id => typeof id === 'string' && ATTACHMENT_ID_REGEX.test(id)))].slice(
          0,
          MAX_ATTACHMENTS_PER_MESSAGE,
        )
      : [];
    if (!trimmedPrompt && cleanAttachmentIds.length === 0) {
      throw new Error('PROMPT_OR_ATTACHMENT_REQUIRED');
    }
    let normalizedThinking: ThinkingLevel | undefined;
    if (options.thinkingLevel !== undefined && String(options.thinkingLevel).trim() !== '') {
      normalizedThinking = normalizeThinkingLevel(String(options.thinkingLevel));
      if (!normalizedThinking) {
        throw new Error('INVALID_THINKING_LEVEL: expected default, off, low, medium, high, or max');
      }
    }
    if (!this.activeControllers.has(sessionId)) {
      const started = this.startMessage({
        sessionId,
        prompt: trimmedPrompt,
        attachmentIds: cleanAttachmentIds.length > 0 ? cleanAttachmentIds : undefined,
        maxTurns: options.maxTurns,
        approvalMode: options.approvalMode,
        modelId: options.modelId,
        model: options.model,
        thinkingLevel: normalizedThinking,
      });
      return { sessionId: started.sessionId, queued: false, promise: started.promise };
    }
    const existing = this.queuedMessages.get(sessionId) ?? [];
    if (existing.length >= 20) {
      throw new Error('QUEUE_FULL: Maximum 20 queued messages per chat.');
    }
    const attachments: MessageAttachment[] = [];
    for (const attId of cleanAttachmentIds) {
      const loaded = await this.getAttachment(attId);
      if (loaded) {
        attachments.push({
          id: loaded.meta.id,
          name: loaded.meta.name,
          mimeType: loaded.meta.mimeType,
          sizeBytes: loaded.meta.sizeBytes,
          kind: loaded.meta.kind,
          ...(loaded.meta.workspacePath ? { workspacePath: loaded.meta.workspacePath } : {}),
        });
      }
    }
    const record: QueuedMessageRecord = {
      id: `q_${randomUUID().slice(0, 12)}`,
      sessionId,
      prompt: trimmedPrompt,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(cleanAttachmentIds.length > 0 ? { attachmentIds: cleanAttachmentIds } : {}),
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
      ...(options.modelId?.trim() ? { modelId: options.modelId.trim() } : {}),
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
      ...(normalizedThinking ? { thinkingLevel: normalizedThinking } : {}),
      queuedAt: new Date().toISOString(),
    };
    existing.push(record);
    this.queuedMessages.set(sessionId, existing);
    this.emitQueueUpdated(sessionId);
    return {
      sessionId,
      queued: true,
      queueItem: this.toQueuedDto(record),
      queue: this.listQueuedMessages(sessionId),
    };
  }

  removeQueuedMessage(sessionId: string, queueId: string): boolean {
    const existing = this.queuedMessages.get(sessionId);
    if (!existing) return false;
    const idx = existing.findIndex(item => item.id === queueId);
    if (idx < 0) return false;
    existing.splice(idx, 1);
    if (existing.length === 0) this.queuedMessages.delete(sessionId);
    this.emitQueueUpdated(sessionId);
    return true;
  }

  sendQueuedMessageNow(sessionId: string, queueId: string): boolean {
    const existing = this.queuedMessages.get(sessionId);
    if (!existing) return false;
    const idx = existing.findIndex(item => item.id === queueId);
    if (idx < 0) return false;
    const [item] = existing.splice(idx, 1);
    if (!item) return false;
    if (existing.length === 0) this.queuedMessages.delete(sessionId);
    this.emitQueueUpdated(sessionId);
    if (this.activeControllers.has(sessionId)) {
      this.pendingImmediateDispatch.set(sessionId, item);
      this.cancelSession(sessionId);
    } else {
      const { promise } = this.startMessage({
        sessionId,
        prompt: item.prompt,
        attachmentIds: item.attachmentIds,
        maxTurns: item.maxTurns,
        approvalMode: item.approvalMode,
        modelId: item.modelId,
        model: item.model,
        thinkingLevel: item.thinkingLevel,
        fromQueueId: item.id,
      });
      promise.catch(() => {});
    }
    return true;
  }

  startMessage(options: {
    sessionId?: string;
    prompt: string;
    attachmentIds?: string[];
    maxTurns?: number;
    approvalMode?: ApprovalMode;
    modelId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel | string;
    fromQueueId?: string;
    initialProvenance?: string[];
  }): { sessionId: string; promise: Promise<LoopResult> } {
    const sessionId = options.sessionId ?? randomUUID();
    if (this.activeControllers.has(sessionId)) {
      throw new Error('SESSION_ALREADY_RUNNING: Wait for the current response to finish or stop it before sending another message.');
    }
    let normalizedThinking: ThinkingLevel | undefined;
    if (options.thinkingLevel !== undefined && String(options.thinkingLevel).trim() !== '') {
      normalizedThinking = normalizeThinkingLevel(String(options.thinkingLevel));
      if (!normalizedThinking) {
        throw new Error('INVALID_THINKING_LEVEL: expected default, off, low, medium, high, or max');
      }
    }
    const requestedModelId = options.modelId?.trim() || undefined;
    const requestedModel = options.model?.trim() || undefined;
    const rawAttachmentIds = Array.isArray(options.attachmentIds) ? options.attachmentIds : [];

    if (options.approvalMode && isValidMode(options.approvalMode)) {
      const prevMode = this.getMode(sessionId);
      if (options.approvalMode === 'plan' && prevMode !== 'plan') {
        this.previousModesBeforePlan.set(sessionId, prevMode);
      }
      this.untrustedDowngradedSessionModes.delete(sessionId);
      this.sessionModes.set(sessionId, options.approvalMode);
      applySessionApprovalMode(this.grantbound, sessionId, options.approvalMode, this.coder.id);
      this.syncBuiltInPoliciesByPrefix(`session-mode-${this.coder.id}-${sessionId}-`);
      this.syncBuiltInPoliciesByPrefix(`workflow-mode-${this.coder.id}-${sessionId}-`);
      this.syncActiveSubagentModes(sessionId);
      void this.store.upsertSessionMeta(this.coder.id, sessionId, { approvalMode: options.approvalMode }).catch(() => {});
    }
    const effectiveMode = this.getMode(sessionId);
    const ac = new AbortController();
    this.activeControllers.set(sessionId, ac);

    const promise = (async (): Promise<LoopResult> => {
      try {
        const resolvedAtts = rawAttachmentIds.length > 0
          ? await this.resolveAttachmentsForTurn(rawAttachmentIds)
          : { attachments: [], images: [], documents: [], promptContext: '' };

        this.emit({
          type: 'session_started',
          sessionId,
          mode: effectiveMode,
          ...(requestedModelId ? { modelId: requestedModelId } : {}),
          ...(normalizedThinking ? { thinkingLevel: normalizedThinking } : {}),
          ...(options.fromQueueId ? { fromQueueId: options.fromQueueId, prompt: options.prompt } : {}),
          ...(resolvedAtts.attachments.length > 0 ? { attachments: resolvedAtts.attachments } : {}),
        });

        const resolvedModel = await this.resolveModelForQuery({
          modelId: requestedModelId,
          model: requestedModel,
          thinkingLevel: normalizedThinking,
        });
        const turnModel = resolvedModel.turnModel;
        const resolvedModelId = resolvedModel.modelId;
        const resolvedModelLabel = resolvedModel.modelLabel;
        const resolvedThinkingLevel = resolvedModel.thinkingLevel;
        const effectiveContextWindow = resolvedModel.contextWindow;

        const state = await loadHarnessState(this.workspace, this.store, this.coder.id);
        const session = new SessionLog(this.workspace, sessionId, this.store, this.coder.id);
        const secrets = this.getSecrets();
        const hooks = createDefaultHooks({
          workspace: this.workspace,
          grantbound: this.grantbound,
          subject: this.coder,
          postEditCommand: this.postEditCommand,
          verifyOnStopCommand: this.verifyOnStopCommand,
          ...(this.blockedBashPatterns ? { blockedBashPatterns: this.blockedBashPatterns } : {}),
          redact: text => secrets.redactText(text),
          osSandbox: this.runtime.osSandbox ?? 'auto',
          enableDeclarativeHooks: Boolean(this.runtime.trusted),
        });
        this.runtime.hooks = hooks;

        // Reconstruct prior conversation messages & persisted provenance when continuing an existing sessionId.
        // Always omit options.prompt from the system message so multi-turn sessions keep a byte-identical
        // system prompt prefix for KV prompt caching across turns.
        const provenanceSet = new Set<string>();
        if (Array.isArray(options.initialProvenance)) {
          for (const tag of options.initialProvenance) {
            if (typeof tag === 'string' && tag.trim()) provenanceSet.add(tag.trim());
          }
        }
        const priorMeta = await this.store.getSessionMeta(this.coder.id, sessionId).catch(() => undefined);
        if (priorMeta?.provenance && priorMeta.provenance.length > 0) {
          for (const tag of priorMeta.provenance) provenanceSet.add(tag);
        }
        const sessionSubagentRuns = this.listSubagentRuns(sessionId);
        for (const run of sessionSubagentRuns) {
          for (const tag of run.provenance) provenanceSet.add(tag);
        }
        const initialProvenance = provenanceSet.size > 0 ? [...provenanceSet] : undefined;
        let history: ChatMessage[] = [];
        if (options.sessionId) {
          const priorEvents = await this.store.readSessionRaw(this.coder.id, sessionId).catch(() => []);
          history = buildHistoryFromSessionEvents(priorEvents);
        }
        const initialMessages: ChatMessage[] = [
          { role: 'system', content: buildSystemPrompt(state, this.workspace.root) },
          ...history,
        ];

        const basePrompt = options.prompt.trim();
        const subagentSummaryContext = sessionSubagentRuns.length > 0
          ? `\n\n[Background subagents for this chat (call harness.subagent.status for full output or to wait): ${sessionSubagentRuns
              .slice(0, 8)
              .map(r => `${r.name} (${r.runId}): ${r.status}${r.turns ? `, ${r.turns} turns` : ''}${r.status === 'completed' && r.text ? ` — ${r.text.replace(/\s+/g, ' ').slice(0, 140)}` : ''}`)
              .join('; ')}]`
          : '';
        const sessionWorktree = this.sessionWorktrees.get(sessionId);
        const worktreeContext = sessionWorktree
          ? `\n\n[Session Git Worktree: ${sessionWorktree}]`
          : '';
        const modelPrompt = `${resolvedAtts.promptContext ? `${basePrompt || 'Please inspect the attached file(s).'}${resolvedAtts.promptContext}` : basePrompt}${subagentSummaryContext}${worktreeContext}`;

        const memoryTruncated = isMemoryPreviewTruncated(state.memory);
        const hasFeatures = Array.isArray(state.featureList) && state.featureList.length > 0;
        const mentionsMemory = /\b(memory|progress|remember|persist)\b/i.test(basePrompt);
        const mentionsAudit = /\b(audit|receipt|receipts|history|checkpoint|checkpoints|undo|revert|verify|chain|grantbound\.db)\b/i.test(basePrompt);
        const mentionsSubagent = /\b(subagent|sub-agent|specialist|persona|reusable agent|background|worker)\b/i.test(basePrompt);
        const hasSubagentRuns = sessionSubagentRuns.length > 0 || this.listSubagentRuns().length > 0;
        const mentionsArtifact = /\bartifact/i.test(basePrompt);
        const filterCapabilities = (cap: { id: string }): boolean => {
          if (cap.id === 'workspace.revert') return false;
          if (cap.id === 'harness.skill.read' && state.skills.length === 0) return false;
          if (cap.id === 'harness.features.read' && !hasFeatures) return false;
          if (cap.id === 'harness.memory.read' && !memoryTruncated && !mentionsMemory) {
            return false;
          }
          if ((cap.id === 'harness.memory.write_json' || cap.id === 'harness.memory.append_progress') && !mentionsMemory) {
            return false;
          }
          if (cap.id === 'harness.subagent.create' && !mentionsSubagent) return false;
          if (
            (cap.id === 'harness.subagent.status' || cap.id === 'harness.subagent.cancel' || cap.id === 'harness.subagent.message')
            && !hasSubagentRuns
            && !mentionsSubagent
          ) {
            return false;
          }
          if (cap.id === 'harness.artifact.read' && !mentionsArtifact) return false;
          if (cap.id === 'harness.audit.query' && !mentionsAudit) return false;
          return true;
        };

        const result = await runAgentLoop({
          grantbound: this.grantbound,
          coder: this.coder,
          workspace: this.workspace,
          state,
          model: turnModel,
          goal: basePrompt,
          userPromptForModel: modelPrompt,
          ...(resolvedAtts.attachments.length > 0 ? { userAttachments: resolvedAtts.attachments } : {}),
          ...(resolvedAtts.images.length > 0 ? { userImages: resolvedAtts.images } : {}),
          ...(resolvedAtts.documents.length > 0 ? { userDocuments: resolvedAtts.documents } : {}),
          maxTurns: options.maxTurns ?? this.defaultMaxTurns ?? 40,
          contextWindow: effectiveContextWindow,
          ...(this.tokenBudget !== undefined ? { tokenBudget: this.tokenBudget } : {}),
          ...(this.toolDeferralThreshold !== undefined ? { toolDeferralThreshold: this.toolDeferralThreshold } : {}),
          ...(this.maxToolCallsPerTurn !== undefined ? { maxToolCallsPerTurn: this.maxToolCallsPerTurn } : {}),
          session,
          secrets,
          initialMessages,
          initialProvenance,
          extraContext: () => modeContextFor(this.getMode(sessionId)),
          filterCapabilities,
          channel: 'gui',
          onBehalfOf: { id: this.human.id, type: this.human.type },
          checkpoints: this.runtime.checkpoints,
          signal: ac.signal,
          hooks,
          pollSteerMessages: () => this.drainSessionSteer(sessionId),
          modelMeta: {
            ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
            ...(resolvedModelLabel ? { modelLabel: resolvedModelLabel } : {}),
            thinkingLevel: resolvedThinkingLevel,
          },
          callbacks: {
            onTextDelta: text => this.emit({ type: 'text_delta', sessionId, text }),
            onReasoningDelta: text => this.emit({ type: 'reasoning_delta', sessionId, text }),
            onToolStart: call => this.emit({ type: 'tool_start', sessionId, callId: call.id, name: call.name, arguments: call.arguments }),
            onToolProgress: (callId, chunk) => this.emit({ type: 'tool_progress', sessionId, callId, chunk }),
            onToolEnd: (call, receipt, observation) => this.emit({ type: 'tool_end', sessionId, callId: call.id, name: call.name, receipt, observation }),
            onUsage: ev => {
              const turnUsage = ev.turnUsage;
              if (turnUsage) {
                void this.store.recordSessionUsage(sessionId, {
                  model: turnModel.modelName ?? resolvedModelLabel,
                  inputTokens: turnUsage.inputTokens,
                  outputTokens: turnUsage.outputTokens,
                  cacheReadTokens: turnUsage.cachedTokens,
                  cacheCreationTokens: turnUsage.cacheCreationTokens,
                  estimatedUsd: turnUsage.estimatedUsd,
                }).catch(() => {});
              }
              this.emit({
                type: 'usage_updated',
                sessionId,
                usage: ev.totalUsage,
                ...(turnUsage ? { turnUsage } : {}),
                estimatedUsd: ev.estimatedUsd,
                contextFill: ev.contextFill,
              });
            },
            onProvenanceAdded: async provenance => {
              await this.store.upsertSessionMeta(this.coder.id, sessionId, { provenance }).catch(() => {});
            },
            onApprovalRequired: req => this.enqueueApproval(sessionId, req, ac.signal, false),
          },
        });
        if (result.provenance && result.provenance.length > 0) {
          await this.store.upsertSessionMeta(this.coder.id, sessionId, { provenance: result.provenance }).catch(() => {});
        }
        const { messages: _omittedMessages, ...streamResult } = result;
        this.emit({
          type: 'run_finished',
          sessionId,
          result: streamResult,
          ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
          ...(resolvedModelLabel ? { modelLabel: resolvedModelLabel } : {}),
          thinkingLevel: resolvedThinkingLevel,
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: 'error', sessionId, message });
        throw err;
      } finally {
        this.activeControllers.delete(sessionId);
        if (!this.closed) {
          const immediate = this.pendingImmediateDispatch.get(sessionId);
          if (immediate) {
            this.pendingImmediateDispatch.delete(sessionId);
            const nextRun = this.startMessage({
              sessionId,
              prompt: immediate.prompt,
              attachmentIds: immediate.attachmentIds,
              maxTurns: immediate.maxTurns,
              approvalMode: immediate.approvalMode,
              modelId: immediate.modelId,
              model: immediate.model,
              thinkingLevel: immediate.thinkingLevel,
              fromQueueId: immediate.id,
            });
            nextRun.promise.catch(() => {});
          } else if (!ac.signal.aborted) {
            const q = this.queuedMessages.get(sessionId);
            const nextItem = q?.shift();
            if (nextItem) {
              if (q && q.length === 0) this.queuedMessages.delete(sessionId);
              this.emitQueueUpdated(sessionId);
              const nextRun = this.startMessage({
                sessionId,
                prompt: nextItem.prompt,
                attachmentIds: nextItem.attachmentIds,
                maxTurns: nextItem.maxTurns,
                approvalMode: nextItem.approvalMode,
                modelId: nextItem.modelId,
                model: nextItem.model,
                thinkingLevel: nextItem.thinkingLevel,
                fromQueueId: nextItem.id,
              });
              nextRun.promise.catch(() => {});
            }
          }
        }
      }
    })();

    return { sessionId, promise };
  }

  close(): void {
    this.closed = true;
    this.queuedMessages.clear();
    this.pendingImmediateDispatch.clear();
    this.steerBuffers.clear();
    this.pendingOAuthStates.clear();
    this.automationScheduler.stop();
    for (const cleanup of this.cleanupCallbacks) {
      try { cleanup(); } catch { /* ignore */ }
    }
    this.cleanupCallbacks.length = 0;
    for (const pending of this.askUserManager.listPending()) {
      this.askUserManager.cancelSession(pending.sessionId);
    }
    void this.browserManager.closeAll().catch(() => {});
    void this.bgTasks.stopAll().catch(() => {});
    void this.terminals.killAll().catch(() => {});
    this.unsubView();
    this.unsubSubagentJobs?.();
    this.runtime.subagentJobs?.cancelAll();
    if (this.voiceInstallAbort) {
      this.voiceInstallAbort.abort();
      this.voiceInstallAbort = null;
    }
    for (const name of [...this.mountedConnectors.keys()]) {
      this.unmountConnector(name);
    }
    for (const [reqId, pending] of this.pendingApprovals) {
      this.pendingApprovals.delete(reqId);
      pending.resolve({ approved: false, reason: 'Controller closed' });
    }
    for (const ac of this.activeControllers.values()) ac.abort();
    try { this.swarmBoard.close(); } catch { /* ignore */ }
    try { this.workflowStore.close(); } catch { /* ignore */ }
    try { this.automationStore.close(); } catch { /* ignore */ }
    this.store.close();
  }
}
