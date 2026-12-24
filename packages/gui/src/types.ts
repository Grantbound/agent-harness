export type ApprovalMode = 'ask' | 'allowlist' | 'plan' | 'explore' | 'debug' | 'autonomous' | 'turbo';
export type ProviderKind = 'openai' | 'anthropic' | 'claude-cli' | 'codex-cli';
export type ThinkingLevel = 'default' | 'off' | 'low' | 'medium' | 'high' | 'max';
export type VoiceEngineKind = 'local-http' | 'local-cli' | 'custom-cmd' | 'browser';
export type ThemePreference = 'system' | 'dark' | 'light';
export type WorkspaceLayoutMode = 'engineering' | 'knowledge';
export type NavSection = 'chat' | 'inbox' | 'automations' | 'connectors' | 'memories' | 'settings';
export type TopNavSection = NavSection;
export type SettingsTab = 'general' | 'voice' | 'permissions' | 'secrets' | 'receipts' | 'advanced';
export type ChatRightTab = 'none' | 'review' | 'files' | 'terminal' | 'browser' | 'plan' | 'subagents' | 'activity';

export interface ThinkingLevelMeta {
  id: ThinkingLevel;
  label: string;
  shortLabel: string;
  description: string;
}

export const THINKING_LEVEL_OPTIONS: ThinkingLevelMeta[] = [
  { id: 'default', label: 'Auto (Default)', shortLabel: 'Auto', description: 'Use model/provider default reasoning behavior' },
  { id: 'off', label: 'Off', shortLabel: 'Off', description: 'Fastest replies without extended thinking budget' },
  { id: 'low', label: 'Low', shortLabel: 'Low', description: 'Light reasoning for quick edits and lookups' },
  { id: 'medium', label: 'Medium', shortLabel: 'Med', description: 'Balanced reasoning for everyday coding tasks' },
  { id: 'high', label: 'High', shortLabel: 'High', description: 'Deep multi-step reasoning for debugging and architecture' },
  { id: 'max', label: 'Max', shortLabel: 'Max', description: 'Maximum thinking budget for the hardest tasks' },
];

export const THINKING_LEVEL_BY_ID: Record<ThinkingLevel, ThinkingLevelMeta> = Object.fromEntries(
  THINKING_LEVEL_OPTIONS.map(t => [t.id, t]),
) as Record<ThinkingLevel, ThinkingLevelMeta>;

export interface ConfiguredModelDto {
  id: string;
  label: string;
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  cliPath?: string;
  apiKeySecret?: string;
  hasApiKey: boolean;
  defaultThinking?: ThinkingLevel;
  maxOutputTokens?: number;
  contextWindow?: number;
  isDefault: boolean;
  configured: boolean;
  source: 'profile' | 'legacy' | 'env';
}

export interface VoiceConfigDto {
  engine?: VoiceEngineKind;
  preset?: string;
  endpoint?: string;
  model?: string;
  binaryPath?: string;
  modelPath?: string;
  commandTemplate?: string;
  language?: string;
  apiKeySecret?: string;
  autoSend?: boolean;
  allowRemoteEndpoint?: boolean;
}

export interface DetectedCliProviderDto {
  id: 'claude-cli' | 'codex-cli';
  label: string;
  binary: string;
  available: boolean;
  version?: string;
}

export interface DetectedVoiceBinaryDto {
  binary: string;
  label: string;
  available: boolean;
  path?: string;
  version?: string;
}

export type VoiceInstallPhase =
  | 'idle'
  | 'preparing'
  | 'installing-runtime'
  | 'downloading-model'
  | 'configuring'
  | 'done'
  | 'error';

export interface VoiceInstallProgressDto {
  modelId: string;
  phase: VoiceInstallPhase;
  percent: number;
  downloadedBytes?: number;
  totalBytes?: number;
  message: string;
  error?: string;
  startedAt: string;
  updatedAt: string;
}

export interface VoiceModelStatusDto {
  id: string;
  name: string;
  provider: string;
  kind: string;
  sizeLabel: string;
  description: string;
  recommended: boolean;
  supported: boolean;
  unsupportedReason?: string;
  installed: boolean;
  active: boolean;
  canDelete: boolean;
  installedBytes?: number;
  modelPath?: string;
  binaryPath?: string;
}

export interface VoiceModelsSnapshotDto {
  models: VoiceModelStatusDto[];
  activeJob: VoiceInstallProgressDto | null;
  prerequisites: {
    platform: string;
    arch: string;
    brew: string | null;
    uv: string | null;
    python3: string | null;
    whisperCli: string | null;
    parakeetMlx: string | null;
    mlxWhisper: string | null;
  };
}

export interface ModeMeta {
  id: ApprovalMode;
  label: string;
  shortLabel: string;
  tagline: string;
  description: string;
  guardrailNote: string;
  tone: 'neutral' | 'info' | 'warn' | 'danger';
}

export const APPROVAL_MODES: ModeMeta[] = [
  {
    id: 'ask',
    label: 'Ask every time',
    shortLabel: 'Ask',
    tagline: 'Confirm every write, edit, command, and subagent',
    description:
      'Read-only tools run freely. Every file edit, file creation, shell command, and subagent call pauses for your explicit approval—even if it matches an allowlist rule.',
    guardrailNote: 'Strictest interactive mode (Grantbound policy priority 28).',
    tone: 'neutral',
  },
  {
    id: 'allowlist',
    label: 'Allowlist',
    shortLabel: 'Allowlist',
    tagline: 'Auto-run trusted rules, ask for everything else',
    description:
      'Actions matching your Allowlist rules (such as specific tools, command prefixes like "npm test", or paths like "src/") run automatically. Everything else asks for confirmation.',
    guardrailNote: 'Allowlist rules (priority 25–26) override default prompts (priority 22).',
    tone: 'info',
  },
  {
    id: 'plan',
    label: 'Plan',
    shortLabel: 'Plan',
    tagline: 'Research & author a reviewable plan before any writes',
    description:
      'Read-only inspection plus structured plan authoring and step tracking. File edits and mutating commands are blocked until you review and click Proceed & Execute.',
    guardrailNote: 'Enforced by Grantbound workflow policy (read-only until approved).',
    tone: 'info',
  },
  {
    id: 'explore',
    label: 'Explore',
    shortLabel: 'Explore',
    tagline: 'Strict read-only codebase & web discovery',
    description:
      'Explores files, git history, code symbols, and searches without modifying workspace files or executing mutating shell commands.',
    guardrailNote: 'All mutating workspace capabilities remain denied by Grantbound.',
    tone: 'info',
  },
  {
    id: 'debug',
    label: 'Debug',
    shortLabel: 'Debug',
    tagline: 'Investigate failures & diagnostics without editing files',
    description:
      'Inspects code, logs, diagnostics, and read-only checks to isolate root causes while keeping file edits gated until you switch to an execution mode.',
    guardrailNote: 'Diagnostics and read tools run freely; file mutations remain gated.',
    tone: 'warn',
  },
  {
    id: 'turbo',
    label: 'Turbo',
    shortLabel: 'Turbo',
    tagline: 'Run all granted tools without prompts',
    description:
      'Auto-approves all granted workspace, shell, subagent, and MCP tools in this chat — including after benign external web or tool output.',
    guardrailNote: 'Only detected prompt injection escalates to human review (priority 55).',
    tone: 'warn',
  },
  {
    id: 'autonomous',
    label: 'Autonomous',
    shortLabel: 'Autonomous',
    tagline: 'Run all granted capabilities without prompts',
    description:
      'Runs every capability already authorized for this agent in this chat — including workspace, shell, subagents, and MCP tools — without per-call confirmation prompts. Unauthorized capabilities remain denied by default.',
    guardrailNote: 'Only detected prompt injection escalates to human review (priority 55).',
    tone: 'danger',
  },
];

export const MODE_BY_ID: Record<ApprovalMode, ModeMeta> = Object.fromEntries(
  APPROVAL_MODES.map(m => [m.id, m]),
) as Record<ApprovalMode, ModeMeta>;

export interface HealthDto {
  ok: boolean;
  workspace: string;
  mode: ApprovalMode;
  policyVersion: string;
  authRequired?: boolean;
  authenticated?: boolean;
  runningSessionIds?: string[];
}

export interface BrowseEntryDto {
  name: string;
  path: string;
  isGitRepo: boolean;
  hasHarness: boolean;
}

export interface BrowseDirResponseDto {
  dir: string;
  parent: string | null;
  home: string;
  entries: BrowseEntryDto[];
}

export interface SessionSummaryDto {
  subject: string;
  runId: string;
  title?: string;
  approvalMode?: ApprovalMode;
  preview?: string;
  eventCount: number;
  firstAt: string;
  lastAt: string;
  worktreePath?: string;
  worktreeBranch?: string;
}

export interface MessageAttachmentDto {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'text' | 'binary';
  workspacePath?: string;
  truncated?: boolean;
}

export interface QueuedMessageDto {
  id: string;
  sessionId: string;
  prompt: string;
  attachments?: MessageAttachmentDto[];
  approvalMode?: ApprovalMode;
  modelId?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  queuedAt: string;
}

export interface SessionEventDto {
  kind: 'user' | 'assistant' | 'tool' | 'denied' | 'stop' | 'compaction';
  at: string;
  text?: string;
  summary?: string;
  compactedCount?: number;
  attachments?: MessageAttachmentDto[];
  name?: string;
  input?: unknown;
  observation?: string;
  receiptId?: string;
  status?: string;
  reason?: string;
  modelId?: string;
  modelLabel?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface SessionDetailDto {
  sessionId: string;
  title?: string;
  approvalMode: ApprovalMode;
  hasCustomMode: boolean;
  events: SessionEventDto[];
  queuedMessages?: QueuedMessageDto[];
  worktreePath?: string | null;
  createdAt?: string;
  updatedAt?: string;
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
  transport?: 'http' | 'stdio';
  url: string;
  headers: Record<string, string>;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  oauth?: Record<string, unknown>;
  allow: string[];
  defaultConfirmation: 'none' | 'explicit' | 'human_review';
  enabled: boolean;
  description?: string;
  status: 'connected' | 'error' | 'disabled' | 'configured';
  tools: string[];
  error?: string;
  checkedAt?: string;
}

export interface MemorySnapshotDto {
  subject: string;
  memory: unknown;
  progress: string;
  subagentMemories: Array<{ subject: string; memory: unknown; progress: string }>;
}

export interface SkillIndexDto {
  name: string;
  description: string;
  path: string;
}

export interface InstructionsSnapshotDto {
  agentsMd: string;
  systemPrompt: string;
  skills: SkillIndexDto[];
}

export interface DoctorReportDto {
  ok: boolean;
  nodeVersion: string;
  nodeOk: boolean;
  sqliteOk: boolean;
  osSandbox: string;
  configPath: string;
  configExists: boolean;
  providerConfigured: boolean;
  providerSource: 'env' | 'config' | 'vault' | 'cli' | 'none';
  detectedClis?: DetectedCliProviderDto[];
  detectedVoiceBinaries?: DetectedVoiceBinaryDto[];
  secretsCount: number;
  varsCount: number;
  guiBundleFound: boolean;
  warnings: string[];
}

export interface SandboxRlimitsDto {
  cpuSeconds?: number;
  maxFiles?: number;
}

export interface StudioSettingsDto {
  config: {
    provider?: ProviderKind;
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    cliPath?: string;
    defaultModelId?: string;
    reasoningEffort?: string;
    maxOutputTokens?: number;
    contextWindow?: number;
    maxTurns?: number;
    postEditCommand?: string;
    verifyOnStopCommand?: string;
    approvalMode?: ApprovalMode;
    osSandbox?: 'auto' | 'strict' | 'off';
    theme?: ThemePreference;
    voice?: VoiceConfigDto;
    tokenBudget?: number;
    toolDeferralThreshold?: number;
    maxToolCallsPerTurn?: number;
    allowNetwork?: boolean;
    rlimits?: SandboxRlimitsDto;
    blockedBashPatterns?: string[];
  };
  models?: ConfiguredModelDto[];
  defaultModelId?: string;
  thinkingLevels?: ThinkingLevel[];
  doctor: DoctorReportDto;
  recentWorkspaces: string[];
  activeModelConfigured: boolean;
  workspace: string;
  workspaceName: string;
  defaultMode: ApprovalMode;
  effectiveOsSandbox?: 'auto' | 'strict' | 'off';
}

export interface TokenUsageDto {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens?: number;
}

export type ContextFillStatus = 'ok' | 'warn' | 'critical';

export interface ContextFillDto {
  usedTokens: number;
  contextWindow: number;
  percent: number;
  status: ContextFillStatus;
}

export interface SessionUsageRecordDto {
  sessionId: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedUsd: number;
  updatedAt: string;
  contextFill?: ContextFillDto;
}

export interface WorkspaceUsageSummaryDto {
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  estimatedUsd: number;
}

export interface SessionReverseResultDto {
  ok: boolean;
  sessionId: string;
  reversed: ReceiptDto[];
  reversedReceiptIds?: string[];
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
}

export interface SecretMetaDto {
  name: string;
  scope: 'global' | 'workspace';
  allow: string[];
  updatedAt: string;
  hint: string;
}

export interface VarDto {
  name: string;
  value: string;
  scope: 'global' | 'workspace';
}

export interface ApprovalRequestDto {
  requestId: string;
  capability: { id: string; risk: string; uiHints?: { label?: string; previewFormat?: string } };
  input: unknown;
  preview: {
    capability: string;
    input: unknown;
    sideEffects: string[];
    risk: string;
    uiHints?: { label?: string; previewFormat?: string };
  };
  subagentName?: string;
  subagentRunId?: string;
  subagentDisplayName?: string;
  provenance?: string[];
  escalatedByUntrustedInput?: boolean;
  escalatedByPromptInjection?: boolean;
  promptInjectionReasons?: string[];
}

export interface PendingApproval {
  sessionId: string;
  approval: ApprovalRequestDto;
}

export interface PolicyDto {
  id: string;
  effect: string;
  principal: Record<string, unknown>;
  operation: string | string[];
  resource: { id: string };
  priority: number;
  conditions?: unknown[];
  obligations?: Array<{ type: string; mode?: string }>;
}

export type PolicyCategory = 'capability' | 'guardrail' | 'resource' | 'mode' | 'allowlist' | 'custom';

export interface PolicyCatalogEntryDto {
  id: string;
  policy: PolicyDto;
  active: boolean;
  builtIn: boolean;
  protected?: boolean;
  category: PolicyCategory;
  label: string;
  description: string;
}

export interface ReceiptDto {
  id: string;
  status: string;
  actor: { id: string; type: string };
  onBehalfOf?: { id: string; type: string };
  approvedBy?: string;
  capability: string;
  operation?: string;
  reversibleBy?: string;
  reversedAt?: string;
  createdAt: string;
  decision: { reasonCode: string };
}

export interface ReceiptChainVerificationDto {
  valid: boolean;
  checked?: number;
  count: number;
  brokenAt?: number;
  reason?: string;
}

export interface PreparedActionDto {
  capability: string;
  inputHash: string;
  requiresConfirmation: boolean;
  preview: {
    capability: string;
    input: unknown;
    sideEffects: string[];
    risk: string;
  };
  obligations?: Array<{ type: string; mode?: string }>;
}

export interface WorkspaceFileEntryDto {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
}

export interface WorkspaceFileTreeNodeDto {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
  children?: WorkspaceFileTreeNodeDto[];
}

export type WorkspaceFileKind = 'markdown' | 'csv' | 'code' | 'text' | 'image' | 'audio' | 'binary';

export interface WorkspaceFileContentDto {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  mimeType?: string;
  kind?: WorkspaceFileKind;
  isBinary?: boolean;
}

export interface SkillContentDto {
  name: string;
  path: string;
  content: string;
}

export interface DelegationDto {
  id: string;
  from: { id: string };
  to: { id: string };
  capability: string;
  operations: string[];
  expiresAt: string;
}

export interface ResourceDto {
  id: string;
  type: string;
  sensitivity: string;
  owner?: string;
  description?: string;
}

export interface SubagentDto {
  name: string;
  id: string;
  displayName?: string;
  allow: string[];
  model?: string;
  promptText?: string;
}

export type SubagentRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface SubagentRunLogEntryDto {
  at: string;
  kind: 'status' | 'tool_start' | 'tool_end' | 'progress' | 'error';
  summary: string;
  toolName?: string;
  status?: string;
}

export interface SubagentRunDto {
  runId: string;
  name: string;
  displayName?: string;
  subjectId: string;
  parentSessionId?: string;
  parentCallId?: string;
  parentRunId?: string;
  childSessionId?: string;
  worktreePath?: string;
  model?: string;
  goal: string;
  allow: string[];
  background: boolean;
  status: SubagentRunStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  turns: number;
  stopReason?: string;
  activeTool?: string;
  text?: string;
  error?: string;
  provenance: string[];
  delegationIds: string[];
  usage?: TokenUsageDto;
  logs: SubagentRunLogEntryDto[];
}

export interface SubagentHierarchyNodeDto {
  run: SubagentRunDto;
  children: SubagentHierarchyNodeDto[];
}

export interface SubagentTranscriptDto {
  run: SubagentRunDto;
  childSessionId?: string;
  events: SessionEventDto[];
}

export interface WorkspaceTrustDto {
  workspace: string;
  trusted: boolean;
  trustedWorkspaces: string[];
}

export interface SideQuestionResultDto {
  answer: string;
  usage?: TokenUsageDto;
  estimatedUsd?: number;
}

export interface CompactionResultDto {
  sessionId: string;
  compactedCount: number;
  summary: string;
  remainingCount: number;
}

export interface RewindSessionResultDto {
  sessionId: string;
  keptCount: number;
  removedCount: number;
  revertedReceiptIds?: string[];
  revertConflicts?: Array<{ receiptId: string; error: string }>;
}

export interface ForkSessionAtResultDto {
  sessionId: string;
  copiedCount: number;
  title?: string;
}

export interface ConditionalRuleDto {
  name: string;
  path?: string;
  content?: string;
  activation?: 'always_on' | 'glob' | 'model_decision' | string;
  description?: string;
  globs?: string[];
}

export interface FeedItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'error';
  text: string;
  eventIndex?: number;
  attachments?: MessageAttachmentDto[];
  reasoning?: string;
  at?: string;
  modelId?: string;
  modelLabel?: string;
  thinkingLevel?: ThinkingLevel;
  callId?: string;
  toolName?: string;
  toolArgs?: string;
  toolOutput?: string;
  toolStatus?: 'running' | 'succeeded' | 'denied' | 'failed';
  receiptId?: string;
  reversible?: boolean;
  subagentRunId?: string;
}

export type DesktopShortcutId =
  | 'command-palette'
  | 'quick-open-file'
  | 'new-chat'
  | 'toggle-sidebar'
  | 'toggle-terminal'
  | 'toggle-split-view'
  | 'open-inbox';

export interface DesktopNavigatePayload {
  sessionId?: string;
  tab?: 'chat' | 'inbox' | 'subagents' | 'automations';
}

export interface DesktopBridge {
  platform?: string;
  openWorkspace?: () => Promise<{ canceled?: boolean; workspace?: string } | void>;
  switchWorkspace?: (workspaceDir: string) => Promise<{ workspace?: string } | void>;
  pickDirectory?: (title?: string) => Promise<string | null>;
  getSystemTheme?: () => Promise<'dark' | 'light'>;
  onSystemThemeChanged?: (cb: (theme: 'dark' | 'light') => void) => () => void;
  onShortcut?: (cb: (shortcut: DesktopShortcutId) => void) => () => void;
  onNavigate?: (cb: (payload: DesktopNavigatePayload) => void) => () => void;
  openInEditor?: (
    targetPath: string,
    options?: { line?: number; column?: number; editor?: 'cursor' | 'code' | 'zed' },
  ) => Promise<unknown>;
  revealPath?: (targetPath: string) => Promise<unknown>;
}

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

declare global {
  interface Window {
    grantboundDesktop?: DesktopBridge;
  }
}
