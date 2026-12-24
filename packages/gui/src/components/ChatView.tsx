import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  apiFetch,
  attachmentRawUrl,
  basenamePath,
  eventsToFeed,
  extractThinkBlocks,
  fetchSubagentTranscript,
  formatBytes,
  formatCapabilityLabel,
  formatRelativeTime,
  formatTokenCount,
  formatUsdCost,
  groupFeedItems,
  isUnsafeSingleTokenCommandPrefix,
  launchSubagentApi,
  steerSubagentApi,
  suggestCommandPrefix,
  summarizeToolGroup,
  uploadAttachmentFile,
  workspaceRawUrl,
  type SubagentLinkInfo,
} from '../api';
import {
  startBrowserSpeechRecognition,
  startWavRecording,
  type ActiveRecording,
} from '../audio';
import {
  GenerativeViewCard,
  type AgentViewDto,
  type AuthorizedViewDto,
} from '../grantbound-renderer';
import {
  APPROVAL_MODES,
  MODE_BY_ID,
  THINKING_LEVEL_BY_ID,
  THINKING_LEVEL_OPTIONS,
  type ApprovalMode,
  type ChatRightTab,
  type ConditionalRuleDto,
  type ConfiguredModelDto,
  type ConnectorDto,
  type ContextFillDto,
  type FeedItem,
  type MessageAttachmentDto,
  type PendingApproval,
  type PreparedActionDto,
  type QueuedMessageDto,
  type ReceiptDto,
  type SessionReverseResultDto,
  type SessionSummaryDto,
  type SessionUsageRecordDto,
  type SideQuestionResultDto,
  type SkillIndexDto,
  type SubagentHierarchyNodeDto,
  type SubagentRunDto,
  type SubagentTranscriptDto,
  type ThinkingLevel,
  type TokenUsageDto,
  type VoiceConfigDto,
  type WorkspaceFileContentDto,
  type WorkspaceFileEntryDto,
  type WorkspaceFileTreeNodeDto,
  type WorkspaceLayoutMode,
} from '../types';
import {
  AskUserModal,
  type AskUserAnswers,
  type PendingAskUser,
} from './AskUserModal';
import {
  BrowserPreviewPane,
  type BrowserConsoleLogDto,
  type BrowserPreviewMode,
  type BrowserSessionStateDto,
  type LocalPreviewTargetDto,
} from './BrowserPreviewPane';
import {
  FileTreeEditor,
  type CodeDiagnostic,
} from './FileTreeEditor';
import {
  ActivityIcon,
  CheckIcon,
  CheckListIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  FileTextIcon,
  ForkIcon,
  GrantboundLogo,
  InfoIcon,
  MicIcon,
  PaperclipIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SendIcon,
  ShieldIcon,
  SidebarIcon,
  SparklesIcon,
  StopIcon,
  TerminalIcon,
  UndoIcon,
  XIcon,
  ZapIcon,
} from './Icons';
import { MarkdownContent } from './Markdown';
import {
  CompactStepsBar,
  PlanStepsPane,
  type PlanComment,
  type PlanStatus,
  type SessionPlan,
  type SessionStepsState,
  type SwarmMessage,
  type SwarmTask,
} from './PlanStepsPane';
import {
  ReviewDiffPane,
  type DiffInlineComment,
  type GitBranchInfo,
  type GitDiffScope,
  type GitStatusDetailed,
  type GitWorktreeInfo,
  type ParsedFileDiff,
} from './ReviewDiffPane';
import { LcsDiffBlock, type DiffEditItem } from './RichArtifacts';
import {
  SlashMentionPopover,
  detectComposerTrigger,
  type ComposerTrigger,
  type MentionItem,
  type SlashCommandDef,
} from './SlashMentionPopover';
import {
  TerminalPane,
  type BackgroundTaskDto,
  type BackgroundTaskOutputDto,
  type TerminalSessionDto,
} from './TerminalPane';

export interface ChatViewProps {
  workspaceName: string;
  workspacePath?: string;
  layoutMode?: WorkspaceLayoutMode;
  sessionId: string | null;
  sessionTitle: string;
  chatMode: ApprovalMode;
  allowlistCount: number;
  modelLabel: string;
  modelConfigured: boolean;
  models?: ConfiguredModelDto[];
  selectedModelId?: string;
  selectedThinkingLevel?: ThinkingLevel;
  onSelectModel?: (modelId: string) => void;
  onSelectThinkingLevel?: (level: ThinkingLevel) => void;
  voiceConfig?: VoiceConfigDto;
  isRunning: boolean;
  feed: FeedItem[];
  streamingText: string;
  streamingReasoning: string;
  approvals: PendingApproval[];
  pendingQuestions?: PendingAskUser[];
  views: AgentViewDto[];
  humanView: AuthorizedViewDto | null;
  receipts: ReceiptDto[];
  sessionReceipts?: ReceiptDto[];
  sessionUsage?: TokenUsageDto;
  sessionUsageRecord?: SessionUsageRecordDto | null;
  contextFill?: ContextFillDto | null;
  queuedMessages?: QueuedMessageDto[];
  subagentRuns?: SubagentRunDto[];
  subagentHierarchy?: SubagentHierarchyNodeDto[];
  sessions?: SessionSummaryDto[];
  skills?: SkillIndexDto[];
  connectors?: ConnectorDto[];
  rules?: ConditionalRuleDto[];

  // Right side panel controlled tab
  activeRightTab?: ChatRightTab;
  onChangeRightTab?: (tab: ChatRightTab) => void;
  initialRightDrawer?: 'none' | 'activity' | 'files' | 'subagents';
  externalOpenFileRequest?: { path: string; seq: number } | null;
  externalSubagentRunId?: string | null;

  // Split View & Worktree
  splitViewOpen?: boolean;
  onToggleSplitView?: () => void;
  activeWorktreePath?: string | null;

  // Git & Review Diff
  gitStatus?: GitStatusDetailed | null;
  gitDiffs?: ParsedFileDiff[];
  gitDiffScope?: GitDiffScope;
  onChangeGitDiffScope?: (scope: GitDiffScope) => void;
  gitBranches?: GitBranchInfo[];
  gitWorktrees?: GitWorktreeInfo[];
  gitLoading?: boolean;
  gitError?: string | null;
  onRefreshGit?: () => Promise<void> | void;
  onCheckoutBranch?: (branch: string, create?: boolean) => Promise<void> | void;
  onStageFile?: (path: string) => Promise<void> | void;
  onUnstageFile?: (path: string) => Promise<void> | void;
  onDiscardFile?: (path: string) => Promise<void> | void;
  onStageHunk?: (path: string, patch: string) => Promise<void> | void;
  onCreateWorktree?: (opts: { name?: string; branch?: string; createBranch?: boolean }) => Promise<void> | void;
  onSelectSessionWorktree?: (worktreePath: string | null) => Promise<void> | void;
  onMergeWorktree?: (
    worktreePath: string,
    opts: { strategy: 'merge' | 'squash'; removeAfterMerge?: boolean },
  ) => Promise<void> | void;
  onRemoveWorktree?: (
    worktreePath: string,
    opts?: { force?: boolean; deleteBranch?: boolean },
  ) => Promise<void> | void;
  onGitCommit?: (message: string, opts?: { amend?: boolean }) => Promise<void> | void;
  onGitPush?: (opts?: { setUpstream?: boolean }) => Promise<void> | void;
  onGitCreatePr?: (opts: { title: string; body?: string; base?: string; draft?: boolean }) => Promise<{ url?: string } | void> | void;

  // File Tree & Editor & Diagnostics
  workspaceTree?: WorkspaceFileTreeNodeDto[];
  workspaceTreeLoading?: boolean;
  diagnostics?: CodeDiagnostic[];
  onRefreshWorkspaceTree?: () => Promise<void> | void;
  onSaveWorkspaceFile?: (path: string, content: string) => Promise<void> | void;

  // Terminals & Background Tasks
  terminals?: TerminalSessionDto[];
  terminalBuffers?: Record<string, string>;
  activeTerminalId?: string | null;
  onSelectTerminal?: (id: string) => void;
  onCreateTerminal?: (opts?: { title?: string; cwd?: string }) => Promise<TerminalSessionDto | void> | void;
  onWriteTerminal?: (id: string, data: string) => Promise<void> | void;
  onKillTerminal?: (id: string) => Promise<void> | void;
  onClearTerminal?: (id: string) => void;
  onResizeTerminal?: (id: string, cols: number, rows: number) => Promise<void> | void;
  backgroundTasks?: BackgroundTaskDto[];
  backgroundTaskOutputs?: Record<string, string>;
  onStartBgTask?: (opts: { command: string; label?: string; cwd?: string }) => Promise<BackgroundTaskDto | void> | void;
  onStopBgTask?: (id: string) => Promise<void> | void;
  onFetchBgTaskOutput?: (id: string, tailLines?: number) => Promise<BackgroundTaskOutputDto | string | void>;
  onRefreshBgTasks?: () => Promise<void> | void;

  // Browser & Preview
  browserState?: BrowserSessionStateDto | null;
  previewTargets?: LocalPreviewTargetDto[];
  browserPreviewMode?: BrowserPreviewMode;
  onBrowserPreviewModeChange?: (mode: BrowserPreviewMode) => void;
  browserPreviewUrl?: string | null;
  onOpenPreviewUrl?: (url: string, port?: number) => void;
  onBrowserNavigate?: (url: string) => Promise<void> | void;
  onBrowserScreenshot?: () => Promise<void> | void;
  onBrowserClick?: (target: string | { x: number; y: number }) => Promise<void> | void;
  onBrowserType?: (selector: string, text: string) => Promise<void> | void;
  onBrowserSetHumanControl?: (active: boolean) => Promise<void> | void;
  onRefreshPreviewPorts?: () => Promise<LocalPreviewTargetDto[] | void> | void;

  // Plan, Steps, Swarm & AskUser
  sessionPlan?: SessionPlan | null;
  sessionSteps?: SessionStepsState | null;
  swarmMessages?: SwarmMessage[];
  swarmTasks?: SwarmTask[];
  onSaveSessionPlan?: (patch: { title?: string; markdown: string; status?: PlanStatus }) => Promise<void> | void;
  onApproveSessionPlan?: () => Promise<void> | void;
  onAddPlanComment?: (comment: { lineStart: number; lineEnd?: number; quote?: string; body: string }) => Promise<void> | void;
  onResolvePlanComment?: (commentId: string, resolved: boolean) => Promise<void> | void;
  onPostSwarmMessage?: (text: string, channel?: string) => Promise<void> | void;
  onRefreshSwarm?: () => Promise<void> | void;
  onAnswerQuestion?: (questionId: string, answers: AskUserAnswers) => Promise<void> | void;
  onSkipQuestion?: (questionId: string) => Promise<void> | void;

  // Session Ergonomics
  onSteerSession?: (text: string) => Promise<void>;
  onAskSideQuestion?: (question: string) => Promise<SideQuestionResultDto | null>;
  onForkFromMessage?: (upToMessageIndex: number) => Promise<void>;
  onRewindToMessage?: (upToMessageIndex: number, revertFiles: boolean) => Promise<void>;
  onEditRegenerate?: (messageIndex: number, newContent: string) => Promise<void>;
  onCompactSession?: () => Promise<void>;
  onExportAtif?: () => Promise<void>;
  onNewChat?: () => void;
  onOpenAutomations?: () => void;
  onRefreshSubagents?: () => Promise<void> | void;

  // Core chat callbacks
  onSendPrompt: (
    prompt: string,
    options?: {
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      attachments?: MessageAttachmentDto[];
      approvalMode?: ApprovalMode;
    },
  ) => Promise<void>;
  onRemoveQueuedMessage?: (queueId: string) => Promise<void>;
  onSendQueuedNow?: (queueId: string) => Promise<void>;
  onCancelRun: () => Promise<void>;
  onCancelSubagentRun?: (runId: string) => Promise<void>;
  onChangeChatMode: (mode: ApprovalMode) => Promise<void>;
  onRenameChat: (title: string) => Promise<void>;
  onResolveApproval: (
    requestId: string,
    body: {
      approved: boolean;
      alwaysAllow?: 'session' | 'workspace';
      commandPrefix?: string;
      pathPrefix?: string;
    },
  ) => Promise<void>;
  onReverseReceipt: (receiptId: string) => Promise<void>;
  onReverseSession?: (sessionId: string) => Promise<SessionReverseResultDto | null>;
  onPrepareViewAction?: (capability: string, input: Record<string, unknown>) => Promise<PreparedActionDto>;
  onRunViewAction: (
    capability: string,
    input: Record<string, unknown>,
    actionToken?: string,
    confirmation?: { inputHash: string },
  ) => Promise<void>;
  onDismissView?: (viewId: string) => Promise<void>;
  onListWorkspaceFiles?: (dir?: string) => Promise<{ dir: string; entries: WorkspaceFileEntryDto[] }>;
  onReadWorkspaceFile?: (
    relPath: string,
    options?: { resolveBasename?: boolean },
  ) => Promise<WorkspaceFileContentDto>;
  onOpenMobileSidebar?: () => void;
  onOpenAllowlistSettings: () => void;
  onOpenModelSettings: () => void;
  onOpenVoiceSettings: () => void;
}

const STARTER_PROMPTS = [
  'Summarize the architecture of this repository',
  'Run the test suite and diagnose any failures',
  'Review recent git changes for potential bugs',
  'Find TODOs or tech debt worth addressing',
];

function ModeIcon({ mode, size = 14 }: { mode: ApprovalMode; size?: number }) {
  if (mode === 'ask') return <ShieldIcon size={size} />;
  if (mode === 'allowlist') return <CheckListIcon size={size} />;
  if (mode === 'plan') return <FileTextIcon size={size} />;
  if (mode === 'explore') return <SearchIcon size={size} />;
  if (mode === 'debug') return <ActivityIcon size={size} />;
  if (mode === 'turbo') return <ZapIcon size={size} />;
  return <SparklesIcon size={size} />;
}

const MAX_PENDING_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

interface PendingAttachment {
  localId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: MessageAttachmentDto['kind'];
  isPdf?: boolean;
  previewUrl?: string;
  uploading: boolean;
  uploaded?: MessageAttachmentDto;
  error?: string;
}

function isPdfAttachment(mimeType?: string, name?: string): boolean {
  return (mimeType ?? '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(name ?? '');
}

function inferLocalKind(mimeType: string, name: string): MessageAttachmentDto['kind'] {
  const lowerMime = mimeType.toLowerCase();
  if (lowerMime.startsWith('image/') && !lowerMime.includes('svg')) return 'image';
  if (lowerMime.startsWith('text/') || /\.(md|markdown|txt|srt|vtt|csv|tsv|json|yaml|yml|toml|py|ts|tsx|js|jsx|go|rs|sh|sql|html|css|xml|log)$/i.test(name)) {
    return 'text';
  }
  return 'binary';
}

function suggestPathPrefix(rawPath: string): string {
  const clean = rawPath.trim().replace(/^\/+/, '');
  if (!clean) return '';
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx + 1) : clean;
}

function flattenTreePaths(nodes: WorkspaceFileTreeNodeDto[]): string[] {
  const out: string[] = [];
  const walk = (list: WorkspaceFileTreeNodeDto[]) => {
    for (const node of list) {
      out.push(node.kind === 'dir' ? `${node.path}/` : node.path);
      if (node.children && node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch {
    return Promise.resolve(false);
  }
}

function ApprovalPromptCard({
  item,
  onResolve,
}: {
  item: PendingApproval;
  onResolve: ChatViewProps['onResolveApproval'];
}) {
  const { approval } = item;
  const capId = approval.capability.id;
  const inputObj = (approval.input && typeof approval.input === 'object' ? approval.input : {}) as Record<string, unknown>;
  const rawCommand = typeof inputObj.command === 'string' ? inputObj.command : '';
  const rawPath = typeof inputObj.path === 'string' ? inputObj.path : '';
  const isBash = capId === 'workspace.bash';
  const supportsPathPrefix = capId === 'workspace.write' || capId === 'workspace.edit' || capId === 'workspace.exec';

  // Support both single-hunk and batch edits[] workspace.edit previews via LcsDiffBlock
  const batchEdits: DiffEditItem[] | undefined = useMemo(() => {
    if (capId !== 'workspace.edit' || !Array.isArray(inputObj.edits)) return undefined;
    const mapped: DiffEditItem[] = [];
    for (let i = 0; i < inputObj.edits.length; i++) {
      const e = inputObj.edits[i] as Record<string, unknown> | null;
      if (!e || typeof e !== 'object') continue;
      const oldStr = typeof e.oldString === 'string' ? e.oldString : typeof e.oldText === 'string' ? e.oldText : undefined;
      const newStr = typeof e.newString === 'string' ? e.newString : typeof e.newText === 'string' ? e.newText : undefined;
      if (oldStr !== undefined && newStr !== undefined) {
        mapped.push({
          oldString: oldStr,
          newString: newStr,
          label: `Edit ${i + 1} of ${inputObj.edits.length}`,
        });
      }
    }
    return mapped.length > 0 ? mapped : undefined;
  }, [capId, inputObj.edits]);

  const isSingleEdit = capId === 'workspace.edit' && typeof inputObj.oldString === 'string' && typeof inputObj.newString === 'string';
  const isEdit = Boolean(batchEdits || isSingleEdit);
  const isWrite = capId === 'workspace.write' && typeof inputObj.content === 'string';

  const [cmdPrefix, setCmdPrefix] = useState(() => (isBash ? suggestCommandPrefix(rawCommand) : ''));
  const [pathPrefix, setPathPrefix] = useState(() => (supportsPathPrefix ? suggestPathPrefix(rawPath) : ''));
  const [showFullWrite, setShowFullWrite] = useState(false);
  const [resolving, setResolving] = useState(false);
  const writeContent = isWrite ? String(inputObj.content) : '';
  const writeBytes = isWrite ? new TextEncoder().encode(writeContent).length : 0;
  const writeTruncated = isWrite && !showFullWrite && writeContent.length > 1200;

  const escalatedByPromptInjection = Boolean(
    approval.escalatedByPromptInjection || approval.provenance?.includes('prompt_injection'),
  );
  const escalatedByUntrustedInput = Boolean(
    escalatedByPromptInjection || approval.escalatedByUntrustedInput || approval.provenance?.includes('untrusted_external'),
  );
  const unsafeBashPrefix = isBash && Boolean(cmdPrefix.trim()) && isUnsafeSingleTokenCommandPrefix(cmdPrefix);
  const alwaysAllowDisabled = resolving
    || escalatedByUntrustedInput
    || (isBash && !cmdPrefix.trim())
    || unsafeBashPrefix
    || (supportsPathPrefix && !pathPrefix.trim());

  const submitDecision = async (body: {
    approved: boolean;
    alwaysAllow?: 'session' | 'workspace';
    commandPrefix?: string;
    pathPrefix?: string;
  }) => {
    if (resolving) return;
    setResolving(true);
    try {
      await onResolve(approval.requestId, body);
    } finally {
      setResolving(false);
    }
  };

  return (
    <div className="approval-card">
      <div className="approval-head">
        <div className="approval-title">
          <ShieldIcon size={16} />
          <strong>
            {formatCapabilityLabel(capId)}
            {rawPath ? ` · ${rawPath}` : ''}
          </strong>
          {approval.subagentName && (
            <span
              className="badge info"
              title={`Approval raised by subagent ${approval.subagentDisplayName || approval.subagentName}`}
              style={{ marginLeft: 6 }}
            >
              <SparklesIcon size={10} /> Subagent: {approval.subagentDisplayName || approval.subagentName}
            </span>
          )}
        </div>
        <div className="approval-badges">
          <span className={`risk-pill risk-${approval.preview.risk}`}>{approval.preview.risk} risk</span>
          {approval.preview.sideEffects.map(se => (
            <span key={se} className="badge">{se.replace(/_/g, ' ')}</span>
          ))}
        </div>
      </div>

      {escalatedByUntrustedInput && (
        <div
          role="alert"
          style={{
            padding: '7px 10px',
            borderRadius: 8,
            background: 'var(--danger-soft, rgba(239, 68, 68, 0.14))',
            border: '1px solid var(--danger, #ef4444)',
            color: 'var(--danger, #ef4444)',
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {escalatedByPromptInjection
            ? (
              <>
                Prompt Injection Detected — Suspicious prompt-injection content
                {approval.promptInjectionReasons?.length ? ` (${approval.promptInjectionReasons.join(', ')})` : ''}
                {' '}was detected in untrusted input. Inspect carefully; &ldquo;Always allow&rdquo; is disabled.
              </>
            )
            : (
              <>
                Untrusted External Input Active — This action was escalated for human review after reading untrusted external content. Inspect carefully; &ldquo;Always allow&rdquo; is disabled.
              </>
            )}
        </div>
      )}

      {isBash ? (
        <div className="terminal-preview">
          <div className="terminal-preview-bar"><TerminalIcon size={12} /> Shell command ({new TextEncoder().encode(rawCommand).length} bytes)</div>
          <pre className="code"><code>$ {rawCommand}</code></pre>
        </div>
      ) : isEdit ? (
        <LcsDiffBlock
          filePath={rawPath}
          oldText={isSingleEdit ? String(inputObj.oldString) : ''}
          newText={isSingleEdit ? String(inputObj.newString) : ''}
          edits={batchEdits}
        />
      ) : isWrite ? (
        <div className="terminal-preview">
          <div className="terminal-preview-bar" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>Write {rawPath} ({writeBytes} bytes)</span>
            {writeContent.length > 1200 && (
              <button type="button" className="btn subtle" onClick={() => setShowFullWrite(v => !v)}>
                {showFullWrite ? 'Collapse' : `Show all ${writeBytes} bytes`}
              </button>
            )}
          </div>
          <pre className="code">
            <code>
              {writeTruncated
                ? `${writeContent.slice(0, 1200)}\n... [truncated: showing 1200 of ${writeContent.length} chars (${writeBytes} bytes total)]`
                : writeContent}
            </code>
          </pre>
        </div>
      ) : (
        <pre className="code"><code>{JSON.stringify(approval.input, null, 2)}</code></pre>
      )}

      {isBash && !escalatedByUntrustedInput && (
        <>
          <label className="approval-prefix-row">
            <span>Command prefix for &ldquo;Always allow&rdquo;:</span>
            <input
              value={cmdPrefix}
              onChange={e => setCmdPrefix(e.target.value)}
              placeholder="Command prefix required for Always allow"
              disabled={resolving}
            />
          </label>
          {unsafeBashPrefix && (
            <div style={{ fontSize: 11.5, color: 'var(--warn, #d97706)', marginTop: -2 }}>
              Enter a 2-word prefix (e.g. &ldquo;{cmdPrefix.trim()} --test&rdquo;) — bare shell/interpreter prefixes cannot be auto-allowed.
            </div>
          )}
        </>
      )}

      {supportsPathPrefix && !escalatedByUntrustedInput && (
        <label className="approval-prefix-row">
          <span>Path prefix for &ldquo;Always allow&rdquo;:</span>
          <input
            value={pathPrefix}
            onChange={e => setPathPrefix(e.target.value)}
            placeholder="Path prefix required for Always allow (e.g. src/)"
            disabled={resolving}
          />
        </label>
      )}

      <div className="approval-actions">
        <button
          type="button"
          className="btn primary"
          disabled={resolving}
          onClick={() => void submitDecision({ approved: true })}
        >
          {resolving ? 'Submitting…' : 'Approve once'}
        </button>
        <button
          type="button"
          className="btn secondary"
          disabled={alwaysAllowDisabled}
          title={
            escalatedByPromptInjection
              ? 'Disabled because prompt injection was detected in this chat'
              : escalatedByUntrustedInput
                ? 'Disabled while untrusted external input is active in this chat'
                : unsafeBashPrefix
                  ? "Enter a 2-word prefix (e.g. 'node --test') — bare shell/interpreter prefixes cannot be auto-allowed"
                  : (isBash && !cmdPrefix.trim()) || (supportsPathPrefix && !pathPrefix.trim())
                    ? 'Enter a specific prefix to enable Always allow'
                    : 'Allows matching actions for the rest of this chat only'
          }
          onClick={() =>
            void submitDecision({
              approved: true,
              alwaysAllow: 'session',
              ...(isBash && cmdPrefix.trim() ? { commandPrefix: cmdPrefix.trim() } : {}),
              ...(supportsPathPrefix && pathPrefix.trim() ? { pathPrefix: pathPrefix.trim() } : {}),
            })
          }
        >
          Allow in this chat
        </button>
        <button
          type="button"
          className="btn subtle"
          disabled={alwaysAllowDisabled}
          title={
            escalatedByPromptInjection
              ? 'Disabled because prompt injection was detected in this chat'
              : escalatedByUntrustedInput
                ? 'Disabled while untrusted external input is active in this chat'
                : unsafeBashPrefix
                  ? "Enter a 2-word prefix (e.g. 'node --test') — bare shell/interpreter prefixes cannot be auto-allowed"
                  : (isBash && !cmdPrefix.trim()) || (supportsPathPrefix && !pathPrefix.trim())
                    ? 'Enter a specific prefix to enable Always allow'
                    : 'Saves an editable Allowlist rule for this workspace'
          }
          onClick={() =>
            void submitDecision({
              approved: true,
              alwaysAllow: 'workspace',
              ...(isBash && cmdPrefix.trim() ? { commandPrefix: cmdPrefix.trim() } : {}),
              ...(supportsPathPrefix && pathPrefix.trim() ? { pathPrefix: pathPrefix.trim() } : {}),
            })
          }
        >
          {isBash && cmdPrefix.trim()
            ? `Always allow "${cmdPrefix.trim()}*"`
            : supportsPathPrefix && pathPrefix.trim()
              ? `Always allow "${pathPrefix.trim()}*"`
              : 'Add to workspace Allowlist'}
        </button>
        <button
          type="button"
          className="btn danger-outline"
          disabled={resolving}
          onClick={() => void submitDecision({ approved: false })}
        >
          Deny
        </button>
      </div>
    </div>
  );
}

const ToolActivityRow = React.memo(function ToolActivityRow({
  item,
  undoing,
  onUndo,
}: {
  item: FeedItem;
  undoing: boolean;
  onUndo: (receiptId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const status = item.toolStatus ?? 'succeeded';
  const toolOutBytes = expanded && item.toolOutput ? new TextEncoder().encode(item.toolOutput).length : 0;
  const liveTail = !expanded && status === 'running' && item.toolOutput
    ? item.toolOutput.trimEnd().split('\n').filter(Boolean).slice(-3).join('\n')
    : '';

  return (
    <div className={`tool-row status-${status}`}>
      <button type="button" className="tool-row-toggle" onClick={() => setExpanded(v => !v)}>
        {expanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
        <span className={`tool-dot status-${status}`} />
        <span className="tool-row-summary">{item.text}</span>
        <span className={`tool-status-label status-${status}`}>
          {status === 'running' ? 'Running…' : status === 'succeeded' ? 'Done' : status}
        </span>
      </button>

      {item.reversible && item.receiptId && (
        <button
          type="button"
          className="mini-undo-btn"
          disabled={undoing}
          title="Undo this file change via Grantbound checkpoint"
          onClick={() => onUndo(item.receiptId!)}
        >
          <UndoIcon size={12} /> {undoing ? 'Undoing…' : 'Undo'}
        </button>
      )}

      {liveTail && (
        <pre className="code tool-live-tail" style={{ margin: '6px 0 0', fontSize: '11px', opacity: 0.85 }}>
          <code>{liveTail}</code>
        </pre>
      )}

      {expanded && (
        <div className="tool-row-details">
          {item.toolArgs && (
            <div className="tool-detail-block">
              <div className="tool-detail-label">Input</div>
              <pre className="code"><code>{item.toolArgs}</code></pre>
            </div>
          )}
          {item.toolOutput && (
            <div className="tool-detail-block">
              <div className="tool-detail-label">Output ({toolOutBytes} bytes)</div>
              <pre className="code">
                <code>
                  {item.toolOutput.length > 2400
                    ? `${item.toolOutput.slice(0, 2400)}\n... [truncated: showing 2400 of ${item.toolOutput.length} chars (${toolOutBytes} bytes total)]`
                    : item.toolOutput}
                </code>
              </pre>
            </div>
          )}
          {item.receiptId && (
            <div className="tool-detail-meta">
              Receipt ID: <code>{item.receiptId}</code>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

function capabilityRiskTone(capId: string): 'low' | 'medium' | 'high' {
  if (capId === 'workspace.bash' || capId === 'workspace.exec' || capId.startsWith('harness.subagent.')) return 'high';
  if (capId === 'workspace.write' || capId === 'workspace.edit' || capId === 'workspace.revert' || capId === 'harness.memory.write_json') {
    return 'medium';
  }
  return 'low';
}

const ToolActionGroup = React.memo(function ToolActionGroup({
  items,
  thoughts,
  undoingReceiptId,
  onUndo,
}: {
  items: FeedItem[];
  thoughts: string[];
  undoingReceiptId: string | null;
  onUndo: (receiptId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => summarizeToolGroup(items), [items]);
  const liveTail = !expanded && summary.runningItem?.toolOutput
    ? summary.runningItem.toolOutput.trimEnd().split('\n').filter(Boolean).slice(-2).join('\n')
    : '';
  const singleReversible = items.length === 1 && items[0]?.reversible && items[0]?.receiptId ? items[0] : null;

  return (
    <div className={`tool-group status-${summary.status}`}>
      <div className="tool-group-bar">
        <button
          type="button"
          className="tool-group-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
          <span className={`tool-dot status-${summary.status}`} />
          <span className="tool-group-headline">{summary.headline}</span>
          {summary.detail && <span className="tool-group-detail">{summary.detail}</span>}
          {thoughts.length > 0 && (
            <span className="badge tool-group-badge">
              {thoughts.length} thought{thoughts.length === 1 ? '' : 's'}
            </span>
          )}
          {summary.reversibleCount > 1 && (
            <span className="badge tool-group-badge">{summary.reversibleCount} editable</span>
          )}
          <span className={`tool-status-label status-${summary.status}`}>
            {summary.status === 'running'
              ? 'Running…'
              : summary.status === 'succeeded'
                ? 'Done'
                : summary.failedCount > 1
                  ? `${summary.failedCount} issues`
                  : summary.status}
          </span>
        </button>

        {singleReversible && (
          <button
            type="button"
            className="mini-undo-btn"
            disabled={undoingReceiptId === singleReversible.receiptId}
            title="Undo this file change via Grantbound checkpoint"
            onClick={() => onUndo(singleReversible.receiptId!)}
          >
            <UndoIcon size={12} /> {undoingReceiptId === singleReversible.receiptId ? 'Undoing…' : 'Undo'}
          </button>
        )}
      </div>

      {liveTail && (
        <pre className="code tool-live-tail" style={{ margin: '6px 0 0', fontSize: '11px', opacity: 0.85 }}>
          <code>{liveTail}</code>
        </pre>
      )}

      {expanded && (
        <div className="tool-group-list">
          {thoughts.map((thought, idx) => (
            <div key={`thought-${idx}`} className="tool-group-thought">
              <div className="tool-detail-label">Thought</div>
              <pre className="reasoning-text">{thought}</pre>
            </div>
          ))}
          {items.map(item => (
            <ToolActivityRow
              key={item.id}
              item={item}
              undoing={Boolean(item.receiptId && undoingReceiptId === item.receiptId)}
              onUndo={onUndo}
            />
          ))}
        </div>
      )}
    </div>
  );
});

function matchSubagentRunForLink(
  link: SubagentLinkInfo,
  runs: SubagentRunDto[],
  sessionId: string | null,
): SubagentRunDto | undefined {
  if (link.runId) {
    const byId = runs.find(r => r.runId === link.runId);
    if (byId) return byId;
  }
  if (link.callId) {
    const byCall = runs.find(r => r.parentCallId === link.callId);
    if (byCall) return byCall;
  }
  if (sessionId) {
    const bySessionAndName = runs.find(r => r.parentSessionId === sessionId && r.name === link.name);
    if (bySessionAndName) return bySessionAndName;
  }
  return runs.find(r => r.name === link.name);
}

function subagentStatusText(status: SubagentRunDto['status'] | FeedItem['toolStatus'], background?: boolean, turns?: number): string {
  if (status === 'running') return background ? 'Running in background' : 'Running';
  if (status === 'completed' || status === 'succeeded') {
    return turns && turns > 0 ? `Completed · ${turns} turn${turns === 1 ? '' : 's'}` : 'Completed';
  }
  if (status === 'cancelled') return 'Cancelled';
  if (status === 'denied') return 'Denied';
  return 'Failed';
}

const SubagentLinkGroup = React.memo(function SubagentLinkGroup({
  links,
  subagentRuns,
  sessionId,
  onOpenSubagentSidebar,
}: {
  links: SubagentLinkInfo[];
  subagentRuns: SubagentRunDto[];
  sessionId: string | null;
  onOpenSubagentSidebar: (runId?: string) => void;
}) {
  return (
    <div className="subagent-link-group" role="region" aria-label="Subagent activity links">
      {links.map(link => {
        const matched = matchSubagentRunForLink(link, subagentRuns, sessionId);
        const status = matched?.status ?? (link.toolStatus === 'succeeded' ? 'completed' : link.toolStatus ?? 'completed');
        const isBackground = matched?.background ?? link.background;
        const turns = matched?.turns;
        const dotClass = status === 'running'
          ? 'status-running'
          : status === 'completed'
            ? 'status-succeeded'
            : 'status-failed';
        return (
          <button
            key={link.itemId}
            type="button"
            className={`subagent-link-card status-${status}`}
            onClick={() => onOpenSubagentSidebar(matched?.runId ?? link.runId)}
            title={`Open subagent "${link.name}" in sidebar`}
          >
            <span className={`tool-dot ${dotClass}`} />
            <span className="subagent-link-main">
              <span className="subagent-link-title">
                <strong>Subagent: {matched?.displayName || link.name}</strong>
                {isBackground && <span className="badge">background</span>}
                {matched?.worktreePath && <span className="badge info">worktree</span>}
              </span>
              <span className="subagent-link-sub">
                {subagentStatusText(status, isBackground, turns)}
                {matched?.activeTool && status === 'running' ? ` · ${matched.activeTool}` : ''}
              </span>
            </span>
            <span className="subagent-link-cta">Inspect →</span>
          </button>
        );
      })}
    </div>
  );
});

function MessageHoverActions({
  item,
  isRunning,
  onStartEdit,
  onFork,
  onRewind,
  onQuote,
}: {
  item: FeedItem;
  isRunning: boolean;
  onStartEdit?: () => void;
  onFork?: (eventIndex: number) => void;
  onRewind?: (eventIndex: number, revertFiles: boolean) => void;
  onQuote: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [confirmRewind, setConfirmRewind] = useState(false);
  const [revertFiles, setRevertFiles] = useState(false);

  const handleCopy = () => {
    void copyToClipboard(item.text).then(ok => {
      if (ok) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      }
    });
  };

  return (
    <div className="message-hover-bar" style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
      {item.text && (
        <button type="button" className="btn subtle tiny" onClick={handleCopy} title="Copy message">
          <CopyIcon size={11} /> {copied ? 'Copied' : 'Copy'}
        </button>
      )}
      {item.text && (
        <button type="button" className="btn subtle tiny" onClick={() => onQuote(item.text)} title="Quote into composer">
          Quote
        </button>
      )}
      {item.kind === 'user' && onStartEdit && !isRunning && item.eventIndex !== undefined && (
        <button type="button" className="btn subtle tiny" onClick={onStartEdit} title="Edit this prompt and regenerate">
          <EditIcon size={11} /> Edit &amp; Regen
        </button>
      )}
      {onFork && item.eventIndex !== undefined && (
        <button
          type="button"
          className="btn subtle tiny"
          onClick={() => onFork(item.eventIndex!)}
          title="Fork a new chat up to this message"
        >
          <ForkIcon size={11} /> Fork
        </button>
      )}
      {onRewind && !isRunning && item.eventIndex !== undefined && !confirmRewind && (
        <button
          type="button"
          className="btn subtle tiny"
          onClick={() => setConfirmRewind(true)}
          title="Rewind conversation to this message"
        >
          <UndoIcon size={11} /> Rewind
        </button>
      )}
      {confirmRewind && onRewind && item.eventIndex !== undefined && (
        <span
          className="rewind-confirm-inline"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '2px 8px',
            borderRadius: 6,
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            fontSize: 11,
          }}
        >
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={revertFiles}
              onChange={e => setRevertFiles(e.target.checked)}
            />
            Also revert files
          </label>
          <button
            type="button"
            className="btn danger tiny"
            onClick={() => {
              setConfirmRewind(false);
              onRewind(item.eventIndex!, revertFiles);
            }}
          >
            Rewind
          </button>
          <button type="button" className="btn subtle tiny" onClick={() => setConfirmRewind(false)}>
            Cancel
          </button>
        </span>
      )}
    </div>
  );
}

const AssistantFeedBubble = React.memo(function AssistantFeedBubble({
  item,
  isRunning,
  onOpenFile,
  onFork,
  onRewind,
  onQuote,
}: {
  item: FeedItem;
  isRunning: boolean;
  onOpenFile?: (filePath: string) => void;
  onFork?: (eventIndex: number) => void;
  onRewind?: (eventIndex: number, revertFiles: boolean) => void;
  onQuote: (text: string) => void;
}) {
  const [showThoughts, setShowThoughts] = useState(false);
  const thinkingMeta = item.thinkingLevel && item.thinkingLevel !== 'default'
    ? THINKING_LEVEL_BY_ID[item.thinkingLevel]
    : undefined;
  return (
    <div className="bubble-row assistant">
      <div className="assistant-avatar">
        <GrantboundLogo size={20} />
      </div>
      <div className="bubble assistant">
        {(item.modelLabel || thinkingMeta) && (
          <div className="bubble-meta-line">
            {item.modelLabel && <span className="bubble-meta-pill">{item.modelLabel}</span>}
            {thinkingMeta && <span className="bubble-meta-pill">Thinking: {thinkingMeta.shortLabel}</span>}
          </div>
        )}
        {item.reasoning && (
          <div className="reasoning-block" style={{ marginBottom: item.text ? '8px' : 0 }}>
            <button
              type="button"
              className="reasoning-toggle"
              onClick={() => setShowThoughts(v => !v)}
            >
              {showThoughts ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
              <span>Thought process</span>
            </button>
            {showThoughts && <pre className="reasoning-text">{item.reasoning}</pre>}
          </div>
        )}
        {item.text && <MarkdownContent text={item.text} onOpenFile={onOpenFile} />}
        <MessageHoverActions
          item={item}
          isRunning={isRunning}
          onFork={onFork}
          onRewind={onRewind}
          onQuote={onQuote}
        />
      </div>
    </div>
  );
});

export function ChatView({
  workspaceName,
  workspacePath,
  layoutMode = 'engineering',
  sessionId,
  sessionTitle,
  chatMode,
  allowlistCount,
  modelLabel,
  modelConfigured,
  models = [],
  selectedModelId,
  selectedThinkingLevel = 'default',
  onSelectModel,
  onSelectThinkingLevel,
  voiceConfig,
  isRunning,
  feed,
  streamingText,
  streamingReasoning,
  approvals,
  pendingQuestions = [],
  views,
  humanView,
  receipts,
  sessionReceipts,
  sessionUsage,
  sessionUsageRecord,
  contextFill,
  queuedMessages = [],
  subagentRuns = [],
  subagentHierarchy = [],
  sessions = [],
  skills = [],
  connectors = [],
  rules = [],
  activeRightTab,
  onChangeRightTab,
  initialRightDrawer = 'none',
  externalOpenFileRequest = null,
  externalSubagentRunId = null,
  splitViewOpen = false,
  onToggleSplitView,
  activeWorktreePath,
  gitStatus = null,
  gitDiffs = [],
  gitDiffScope = 'uncommitted',
  onChangeGitDiffScope,
  gitBranches = [],
  gitWorktrees = [],
  gitLoading = false,
  gitError = null,
  onRefreshGit,
  onCheckoutBranch,
  onStageFile,
  onUnstageFile,
  onDiscardFile,
  onStageHunk,
  onCreateWorktree,
  onSelectSessionWorktree,
  onMergeWorktree,
  onRemoveWorktree,
  onGitCommit,
  onGitPush,
  onGitCreatePr,
  workspaceTree = [],
  workspaceTreeLoading = false,
  diagnostics = [],
  onRefreshWorkspaceTree,
  onSaveWorkspaceFile,
  terminals = [],
  terminalBuffers = {},
  activeTerminalId,
  onSelectTerminal,
  onCreateTerminal,
  onWriteTerminal,
  onKillTerminal,
  onClearTerminal,
  onResizeTerminal,
  backgroundTasks = [],
  backgroundTaskOutputs = {},
  onStartBgTask,
  onStopBgTask,
  onFetchBgTaskOutput,
  onRefreshBgTasks,
  browserState = null,
  previewTargets = [],
  browserPreviewMode,
  onBrowserPreviewModeChange,
  browserPreviewUrl,
  onOpenPreviewUrl,
  onBrowserNavigate,
  onBrowserScreenshot,
  onBrowserClick,
  onBrowserType,
  onBrowserSetHumanControl,
  onRefreshPreviewPorts,
  sessionPlan = null,
  sessionSteps = null,
  swarmMessages = [],
  swarmTasks = [],
  onSaveSessionPlan,
  onApproveSessionPlan,
  onAddPlanComment,
  onResolvePlanComment,
  onPostSwarmMessage,
  onRefreshSwarm,
  onAnswerQuestion,
  onSkipQuestion,
  onSteerSession,
  onAskSideQuestion,
  onForkFromMessage,
  onRewindToMessage,
  onEditRegenerate,
  onCompactSession,
  onExportAtif,
  onNewChat,
  onOpenAutomations,
  onRefreshSubagents,
  onSendPrompt,
  onRemoveQueuedMessage,
  onSendQueuedNow,
  onCancelRun,
  onCancelSubagentRun,
  onChangeChatMode,
  onRenameChat,
  onResolveApproval,
  onReverseReceipt,
  onReverseSession,
  onPrepareViewAction,
  onRunViewAction,
  onDismissView,
  onReadWorkspaceFile,
  onOpenMobileSidebar,
  onOpenAllowlistSettings,
  onOpenModelSettings,
  onOpenVoiceSettings,
}: ChatViewProps) {
  const [prompt, setPrompt] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [triggerDismissedAt, setTriggerDismissedAt] = useState<string | null>(null);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [modeInfoOpen, setModeInfoOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [worktreeMenuOpen, setWorktreeMenuOpen] = useState(false);
  const [newWorktreeName, setNewWorktreeName] = useState('');
  const [worktreeBusy, setWorktreeBusy] = useState(false);

  // Controlled / uncontrolled right tabbed panel
  const [localRightTab, setLocalRightTab] = useState<ChatRightTab>(initialRightDrawer);
  const rightTab: ChatRightTab = activeRightTab ?? localRightTab;
  const lastRightTabRef = useRef<Exclude<ChatRightTab, 'none'>>(
    initialRightDrawer !== 'none' ? initialRightDrawer : 'activity',
  );
  if (rightTab !== 'none') {
    lastRightTabRef.current = rightTab;
  }
  const setRightTab = useCallback((next: ChatRightTab | ((prev: ChatRightTab) => ChatRightTab)) => {
    const resolved = typeof next === 'function' ? next(rightTab) : next;
    if (resolved !== 'none') {
      lastRightTabRef.current = resolved;
    }
    if (onChangeRightTab) {
      onChangeRightTab(resolved);
    } else {
      setLocalRightTab(resolved);
    }
  }, [onChangeRightTab, rightTab]);

  // Resizable right panel width
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('gb-studio-panel-width'));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 960) return saved;
    } catch { /* ignore */ }
    return 480;
  });
  const resizingRef = useRef<{ startX: number; startW: number } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!resizingRef.current) return;
      const delta = resizingRef.current.startX - e.clientX;
      const clamped = Math.max(320, Math.min(960, resizingRef.current.startW + delta));
      setPanelWidth(clamped);
    };
    const onUp = () => {
      if (!resizingRef.current) return;
      resizingRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem('gb-studio-panel-width', String(Math.round(panelWidth)));
    } catch { /* ignore */ }
  }, [panelWidth]);

  // Activity, Subagents, & Transcript state
  const [activityScope, setActivityScope] = useState<'session' | 'all'>('session');
  const [subagentScope, setSubagentScope] = useState<'session' | 'all'>('session');
  const [selectedSubagentRunId, setSelectedSubagentRunId] = useState<string | null>(null);
  const [cancellingSubagentId, setCancellingSubagentId] = useState<string | null>(null);
  const [subagentViewMode, setSubagentViewMode] = useState<'overview' | 'transcript'>('overview');
  const [subagentTranscript, setSubagentTranscript] = useState<SubagentTranscriptDto | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [subagentSteerDraft, setSubagentSteerDraft] = useState('');
  const [subagentSteerBusy, setSubagentSteerBusy] = useState(false);
  const [subagentSteerMsg, setSubagentSteerMsg] = useState<string | null>(null);
  const [launchFormOpen, setLaunchFormOpen] = useState(false);
  const [launchName, setLaunchName] = useState('');
  const [launchGoal, setLaunchGoal] = useState('');
  const [launchModel, setLaunchModel] = useState('');
  const [launchWorktree, setLaunchWorktree] = useState(false);
  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  // Header & ergonomics state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(sessionTitle);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [undoingReceiptId, setUndoingReceiptId] = useState<string | null>(null);
  const undoingReceiptIdRef = useRef<string | null>(null);
  undoingReceiptIdRef.current = undoingReceiptId;
  const [undoingSession, setUndoingSession] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [exportingAtif, setExportingAtif] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [steeringBusy, setSteeringBusy] = useState(false);

  // Inline Edit & Regenerate state
  const [editingMsgIndex, setEditingMsgIndex] = useState<number | null>(null);
  const [editingMsgDraft, setEditingMsgDraft] = useState('');
  const [editingMsgBusy, setEditingMsgBusy] = useState(false);

  // /btw Side-Question collapsible card state
  const [sideQOpen, setSideQOpen] = useState(false);
  const [sideQCollapsed, setSideQCollapsed] = useState(false);
  const [sideQQuestion, setSideQQuestion] = useState('');
  const [sideQResult, setSideQResult] = useState<SideQuestionResultDto | null>(null);
  const [sideQLoading, setSideQLoading] = useState(false);
  const [sideQError, setSideQError] = useState<string | null>(null);

  // Workspace File Editor state
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<WorkspaceFileContentDto | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileSaving, setFileSaving] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);

  // Composer attachment & queue state
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [composerDragging, setComposerDragging] = useState(false);
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;

  // Voice dictation state
  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recorderRef = useRef<ActiveRecording | null>(null);
  const browserRecRef = useRef<{ stop: () => void; cancel: () => void } | null>(null);
  const voiceTranscriptRef = useRef('');
  const voiceBasePromptRef = useRef('');
  const voiceCancelledRef = useRef(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const modeRef = useRef<HTMLDivElement | null>(null);
  const worktreeRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileReadReqSeqRef = useRef(0);

  const revokePreviewUrl = (url?: string) => {
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  };

  useEffect(() => {
    setTitleDraft(sessionTitle);
  }, [sessionTitle]);

  const workspaceKey = workspacePath || workspaceName;
  useEffect(() => {
    fileReadReqSeqRef.current += 1;
    setSelectedFilePath(null);
    setSelectedFile(null);
    setFilesError(null);
    setFileLoading(false);
    setAttachError(null);
    for (const att of pendingAttachmentsRef.current) {
      revokePreviewUrl(att.previewUrl);
    }
    setPendingAttachments([]);
  }, [workspaceKey]);

  const handleOpenFile = useCallback(async (relPath: string, options?: { resolveBasename?: boolean }) => {
    if (!onReadWorkspaceFile) return;
    const seq = ++fileReadReqSeqRef.current;
    setRightTab('files');
    setSelectedFilePath(relPath);
    setFileLoading(true);
    setFilesError(null);
    try {
      const file = await onReadWorkspaceFile(relPath, options);
      if (seq !== fileReadReqSeqRef.current) return;
      setSelectedFile(file);
      setSelectedFilePath(file.path);
    } catch (err) {
      if (seq !== fileReadReqSeqRef.current) return;
      setSelectedFile(null);
      setFilesError(err instanceof Error ? err.message : `Unable to open "${relPath}"`);
    } finally {
      if (seq === fileReadReqSeqRef.current) {
        setFileLoading(false);
      }
    }
  }, [onReadWorkspaceFile, setRightTab]);

  useEffect(() => {
    if (externalOpenFileRequest?.path) {
      void handleOpenFile(externalOpenFileRequest.path);
    }
  }, [externalOpenFileRequest, handleOpenFile]);

  useEffect(() => {
    if (externalSubagentRunId) {
      setSelectedSubagentRunId(externalSubagentRunId);
    }
  }, [externalSubagentRunId]);

  const handleOpenFileFromMessage = useCallback((relPath: string) => {
    void handleOpenFile(relPath, { resolveBasename: true });
  }, [handleOpenFile]);

  const handleSaveEditorFile = useCallback(async (path: string, content: string) => {
    if (!onSaveWorkspaceFile) return;
    setFileSaving(true);
    setFilesError(null);
    try {
      await onSaveWorkspaceFile(path, content);
      setSelectedFile(prev => (prev && prev.path === path ? { ...prev, content, sizeBytes: new TextEncoder().encode(content).length } : prev));
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : `Failed to save ${path}`);
      throw err;
    } finally {
      setFileSaving(false);
    }
  }, [onSaveWorkspaceFile]);

  const handleOpenAttachmentInViewer = (att: MessageAttachmentDto) => {
    if (att.workspacePath && onReadWorkspaceFile && !isPdfAttachment(att.mimeType, att.name)) {
      void handleOpenFile(att.workspacePath, { resolveBasename: false });
      return;
    }
    window.open(attachmentRawUrl(att.id), '_blank', 'noopener,noreferrer');
  };

  const handleFilesSelected = async (incoming: FileList | File[]) => {
    const files = Array.from(incoming);
    if (files.length === 0) return;
    setAttachError(null);

    const existingCount = pendingAttachmentsRef.current.length;
    const availableSlots = Math.max(0, MAX_PENDING_ATTACHMENTS - existingCount);
    if (availableSlots === 0) {
      setAttachError(`You can attach up to ${MAX_PENDING_ATTACHMENTS} files per message.`);
      return;
    }

    const errors: string[] = [];
    if (files.length > availableSlots) {
      errors.push(`Only the first ${availableSlots} file${availableSlots === 1 ? '' : 's'} were added (max ${MAX_PENDING_ATTACHMENTS} per message).`);
    }

    const accepted: Array<{ file: File; entry: PendingAttachment }> = [];
    for (const file of files.slice(0, availableSlots)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        errors.push(`"${file.name}" exceeds the ${formatBytes(MAX_ATTACHMENT_BYTES)} attachment limit.`);
        continue;
      }
      const mimeType = file.type || (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
      const kind = inferLocalKind(mimeType, file.name);
      const isPdf = isPdfAttachment(mimeType, file.name);
      const previewUrl =
        kind === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : undefined;
      const localId = `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      accepted.push({
        file,
        entry: {
          localId,
          name: file.name || 'attachment',
          mimeType,
          sizeBytes: file.size,
          kind,
          isPdf,
          previewUrl,
          uploading: true,
        },
      });
    }

    if (errors.length > 0) setAttachError(errors.join(' '));
    if (accepted.length === 0) return;

    setPendingAttachments(prev => [...prev, ...accepted.map(a => a.entry)]);

    await Promise.all(
      accepted.map(async ({ file, entry }) => {
        try {
          const uploaded = await uploadAttachmentFile(file);
          setPendingAttachments(prev =>
            prev.map(item =>
              item.localId === entry.localId
                ? {
                    ...item,
                    uploading: false,
                    uploaded,
                    kind: uploaded.kind,
                    mimeType: uploaded.mimeType,
                    sizeBytes: uploaded.sizeBytes,
                    isPdf: isPdfAttachment(uploaded.mimeType, uploaded.name),
                    error: undefined,
                  }
                : item,
            ),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Upload failed';
          setAttachError(prev => (prev ? `${prev} ${entry.name}: ${msg}` : `${entry.name}: ${msg}`));
          setPendingAttachments(prev =>
            prev.map(item =>
              item.localId === entry.localId
                ? { ...item, uploading: false, error: msg }
                : item,
            ),
          );
        }
      }),
    );
  };

  const handleRemovePendingAttachment = (localId: string) => {
    setPendingAttachments(prev => {
      const target = prev.find(a => a.localId === localId);
      if (target?.previewUrl) revokePreviewUrl(target.previewUrl);
      return prev.filter(a => a.localId !== localId);
    });
  };

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (const f of Array.from(dt.files)) files.push(f);
    } else if (dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length > 0) {
      const hasPlainText = Boolean(dt.getData('text/plain'));
      if (!hasPlainText) e.preventDefault();
      void handleFilesSelected(files);
    }
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= 80;
    stickToBottomRef.current = isNearBottom;
    if (isNearBottom) setShowJumpToLatest(false);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
  };

  const sessionQuestions = useMemo(
    () => (sessionId ? pendingQuestions.filter(q => q.sessionId === sessionId) : []),
    [pendingQuestions, sessionId],
  );

  useEffect(() => {
    if (stickToBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      setShowJumpToLatest(false);
    } else if (scrollRef.current && (feed.length > 0 || streamingText)) {
      const distanceFromBottom = scrollRef.current.scrollHeight - scrollRef.current.scrollTop - scrollRef.current.clientHeight;
      if (distanceFromBottom > 80) setShowJumpToLatest(true);
    }
  }, [feed.length, streamingText, approvals.length, sessionQuestions.length]);

  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    setSideQOpen(false);
    setSideQResult(null);
    setSideQError(null);
    setEditingMsgIndex(null);
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [sessionId]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (modeRef.current && !modeRef.current.contains(e.target as Node)) {
        setModeMenuOpen(false);
        setModeInfoOpen(false);
        setModelMenuOpen(false);
        setThinkingMenuOpen(false);
      }
      if (worktreeRef.current && !worktreeRef.current.contains(e.target as Node)) {
        setWorktreeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => {
    if (voiceState !== 'recording') return;
    setVoiceSeconds(0);
    const secTimer = window.setInterval(() => setVoiceSeconds(s => s + 1), 1000);
    const lvlTimer = window.setInterval(() => {
      if (recorderRef.current) setVoiceLevel(recorderRef.current.getLevel());
    }, 90);
    return () => {
      window.clearInterval(secTimer);
      window.clearInterval(lvlTimer);
      setVoiceLevel(0);
    };
  }, [voiceState]);

  useEffect(() => {
    return () => {
      voiceCancelledRef.current = true;
      recorderRef.current?.cancel();
      browserRecRef.current?.cancel();
      for (const att of pendingAttachmentsRef.current) {
        revokePreviewUrl(att.previewUrl);
      }
    };
  }, []);

  const handleTextareaChange = (val: string, nextCursor?: number) => {
    setPrompt(val);
    setCursorPos(nextCursor ?? val.length);
    setTriggerDismissedAt(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`;
    }
  };

  const insertIntoComposer = useCallback((snippet: string) => {
    setPrompt(prev => {
      const sep = prev && !prev.endsWith(' ') && !prev.endsWith('\n') ? ' ' : '';
      const next = `${prev}${sep}${snippet}`;
      setCursorPos(next.length);
      return next;
    });
    window.setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.style.height = 'auto';
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`;
      }
    }, 0);
  }, []);

  const handleQuoteMessage = useCallback((text: string) => {
    const quoted = text
      .split('\n')
      .slice(0, 6)
      .map(line => `> ${line}`)
      .join('\n');
    setPrompt(prev => (prev.trim() ? `${prev}\n\n${quoted}\n\n` : `${quoted}\n\n`));
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  }, []);

  // Slash & @-Mention Popover trigger detection
  const rawTrigger = useMemo(() => detectComposerTrigger(prompt, cursorPos), [prompt, cursorPos]);
  const triggerKey = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.startIndex}:${rawTrigger.query}` : null;
  const composerTrigger: ComposerTrigger | null = rawTrigger && triggerKey !== triggerDismissedAt ? rawTrigger : null;

  const workspaceFilePaths = useMemo(() => flattenTreePaths(workspaceTree), [workspaceTree]);
  const mentionRules = useMemo(
    () => rules.map(r => ({ id: r.name, label: r.name, description: r.description ?? r.activation })),
    [rules],
  );

  const [submitting, setSubmitting] = useState(false);

  const activeModel =
    models.find(m => m.id === selectedModelId)
    ?? models.find(m => m.isDefault)
    ?? models[0];
  const effectiveThinkingMeta = THINKING_LEVEL_BY_ID[selectedThinkingLevel] ?? THINKING_LEVEL_BY_ID.default;

  const hasUploadingAttachments = pendingAttachments.some(a => a.uploading);
  const readyAttachments = pendingAttachments
    .map(a => a.uploaded)
    .filter((a): a is MessageAttachmentDto => Boolean(a));
  const canSubmit = !submitting && !hasUploadingAttachments && (Boolean(prompt.trim()) || readyAttachments.length > 0);

  const runSideQuestion = async (question: string) => {
    if (!onAskSideQuestion) return;
    const clean = question.trim();
    if (!clean) return;
    setSideQOpen(true);
    setSideQCollapsed(false);
    setSideQQuestion(clean);
    setSideQLoading(true);
    setSideQError(null);
    setSideQResult(null);
    try {
      const res = await onAskSideQuestion(clean);
      setSideQResult(res);
    } catch (err) {
      setSideQError(err instanceof Error ? err.message : 'Side question failed');
    } finally {
      setSideQLoading(false);
    }
  };

  const executeSlashCommand = async (cmdName: string, argText: string): Promise<boolean> => {
    const name = cmdName.toLowerCase();
    if (name === 'plan' || name === 'explore' || name === 'debug' || name === 'ask' || name === 'allowlist' || name === 'turbo' || name === 'autonomous') {
      const nextMode = name as ApprovalMode;
      await onChangeChatMode(nextMode);
      if (nextMode === 'plan') setRightTab('plan');
      if (argText.trim()) {
        await sendSafe(argText.trim(), true, undefined, undefined, nextMode);
      }
      return true;
    }
    if (name === 'compact') {
      if (onCompactSession) {
        setCompacting(true);
        try { await onCompactSession(); } finally { setCompacting(false); }
      }
      return true;
    }
    if (name === 'clear') {
      onNewChat?.();
      return true;
    }
    if (name === 'fork') {
      const lastIdx = feed.length > 0 ? feed[feed.length - 1]?.eventIndex : undefined;
      if (lastIdx !== undefined && onForkFromMessage) {
        await onForkFromMessage(lastIdx);
      }
      return true;
    }
    if (name === 'rewind') {
      setRightTab('activity');
      return true;
    }
    if (name === 'diff') {
      setRightTab('review');
      return true;
    }
    if (name === 'terminal') {
      setRightTab('terminal');
      return true;
    }
    if (name === 'browser') {
      setRightTab('browser');
      return true;
    }
    if (name === 'schedule') {
      onOpenAutomations?.();
      return true;
    }
    if (name === 'btw') {
      if (argText.trim()) {
        await runSideQuestion(argText.trim());
      } else {
        setSideQOpen(true);
        setSideQCollapsed(false);
      }
      return true;
    }
    if (name === 'subagent') {
      setRightTab('subagents');
      if (argText.trim()) {
        setLaunchFormOpen(true);
        setLaunchGoal(argText.trim());
      }
      return true;
    }
    if (name === 'usage') {
      setRightTab('activity');
      return true;
    }
    return false;
  };

  const handleSelectSlashCommand = (cmd: SlashCommandDef, trigger: ComposerTrigger) => {
    const before = prompt.slice(0, trigger.startIndex);
    const after = prompt.slice(cursorPos);
    const needsArgs = Boolean(cmd.argHint) || cmd.category === 'skill';
    if (!needsArgs && !before.trim() && !after.trim()) {
      handleTextareaChange('');
      void executeSlashCommand(cmd.name, '');
      return;
    }
    const inserted = `/${cmd.name} `;
    const next = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;
    handleTextareaChange(next, nextCursor);
    window.setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCursor, nextCursor);
      }
    }, 0);
  };

  const handleSelectMention = (item: MentionItem, trigger: ComposerTrigger) => {
    const before = prompt.slice(0, trigger.startIndex);
    const after = prompt.slice(cursorPos);
    const inserted = `${item.insertText} `;
    const next = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;
    handleTextareaChange(next, nextCursor);
    window.setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCursor, nextCursor);
      }
    }, 0);
  };

  const sendSafe = async (
    text: string,
    restoreOnFailure = false,
    attachments?: MessageAttachmentDto[],
    pendingRestore?: PendingAttachment[],
    approvalModeOverride?: ApprovalMode,
  ) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onSendPrompt(text, {
        ...(activeModel?.id ? { modelId: activeModel.id } : {}),
        thinkingLevel: selectedThinkingLevel,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(approvalModeOverride ? { approvalMode: approvalModeOverride } : {}),
      });
      if (pendingRestore) {
        for (const att of pendingRestore) revokePreviewUrl(att.previewUrl);
      }
    } catch {
      if (restoreOnFailure) {
        handleTextareaChange(text);
        if (pendingRestore && pendingRestore.length > 0) {
          setPendingAttachments(pendingRestore);
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSteerClick = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || !onSteerSession || steeringBusy) return;
    setSteeringBusy(true);
    try {
      await onSteerSession(trimmed);
      handleTextareaChange('');
    } finally {
      setSteeringBusy(false);
    }
  };

  const applyTranscript = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const base = voiceBasePromptRef.current.trim();
    const combined = base ? `${base} ${clean}` : clean;
    if (voiceConfig?.autoSend) {
      handleTextareaChange('');
      void sendSafe(combined, true);
    } else {
      handleTextareaChange(combined);
      textareaRef.current?.focus();
    }
  };

  const voiceConfigured = Boolean(
    voiceConfig?.engine === 'browser'
    || voiceConfig?.endpoint?.trim()
    || voiceConfig?.binaryPath?.trim()
    || voiceConfig?.commandTemplate?.trim(),
  );

  const startDictation = async () => {
    setVoiceError(null);
    if (!voiceConfigured) {
      setVoiceError('Voice dictation is not configured yet. Download a local speech model or select Browser Speech in Voice Settings.');
      return;
    }
    voiceCancelledRef.current = false;
    voiceBasePromptRef.current = prompt;
    voiceTranscriptRef.current = '';
    const engine = voiceConfig?.engine ?? 'local-http';

    if (engine === 'browser') {
      try {
        setVoiceState('recording');
        browserRecRef.current = startBrowserSpeechRecognition(
          voiceConfig?.language,
          text => {
            if (voiceCancelledRef.current) return;
            voiceTranscriptRef.current = text;
            const base = voiceBasePromptRef.current.trim();
            handleTextareaChange(base ? `${base} ${text}` : text);
          },
          err => {
            if (!voiceCancelledRef.current) setVoiceError(err);
            setVoiceState('idle');
            browserRecRef.current = null;
          },
          () => {
            setVoiceState('idle');
            browserRecRef.current = null;
            if (voiceCancelledRef.current) return;
            if (voiceConfig?.autoSend && voiceTranscriptRef.current.trim()) {
              const base = voiceBasePromptRef.current.trim();
              const combined = base ? `${base} ${voiceTranscriptRef.current.trim()}` : voiceTranscriptRef.current.trim();
              handleTextareaChange('');
              void sendSafe(combined, true);
            }
          },
        );
      } catch (err) {
        setVoiceState('idle');
        setVoiceError(err instanceof Error ? err.message : 'Failed to start browser speech recognition.');
      }
      return;
    }

    try {
      recorderRef.current = await startWavRecording({
        onMaxDuration: () => {
          void stopAndTranscribe();
        },
      });
      setVoiceState('recording');
    } catch (err) {
      setVoiceState('idle');
      setVoiceError(err instanceof Error ? err.message : 'Could not access microphone.');
    }
  };

  const stopAndTranscribe = async () => {
    if (browserRecRef.current) {
      browserRecRef.current.stop();
      browserRecRef.current = null;
      setVoiceState('idle');
      return;
    }
    const rec = recorderRef.current;
    if (!rec) {
      setVoiceState('idle');
      return;
    }
    recorderRef.current = null;
    setVoiceState('transcribing');
    try {
      const wavBlob = await rec.stop();
      if (voiceCancelledRef.current) return;
      const res = await apiFetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: wavBlob,
      });
      if (voiceCancelledRef.current) return;
      const data = await res.json().catch(() => ({})) as { text?: string; error?: string };
      if (!res.ok) throw new Error(data.error ?? `Transcription failed (${res.status})`);
      if (!data.text?.trim()) {
        setVoiceError('No speech detected in recording.');
      } else {
        applyTranscript(data.text);
      }
    } catch (err) {
      if (!voiceCancelledRef.current) {
        setVoiceError(err instanceof Error ? err.message : 'Local transcription failed.');
      }
    } finally {
      setVoiceState('idle');
    }
  };

  const cancelDictation = () => {
    voiceCancelledRef.current = true;
    voiceTranscriptRef.current = '';
    if (recorderRef.current) {
      recorderRef.current.cancel();
      recorderRef.current = null;
    }
    if (browserRecRef.current) {
      browserRecRef.current.cancel();
      browserRecRef.current = null;
      handleTextareaChange(voiceBasePromptRef.current);
    }
    setVoiceState('idle');
  };

  const shortcutStateRef = useRef({ voiceState, isRunning, startDictation, stopAndTranscribe, cancelDictation, onCancelRun });
  shortcutStateRef.current = { voiceState, isRunning, startDictation, stopAndTranscribe, cancelDictation, onCancelRun };

  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      const s = shortcutStateRef.current;
      if (e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        if (s.voiceState === 'idle') void s.startDictation();
        else if (s.voiceState === 'recording') void s.stopAndTranscribe();
        return;
      }
      if (e.key === 'Escape') {
        if (s.voiceState === 'recording') {
          e.preventDefault();
          s.cancelDictation();
          return;
        }
        const activeTag = (document.activeElement as HTMLElement | null)?.tagName?.toLowerCase();
        const isComposer = document.activeElement === textareaRef.current;
        if (s.isRunning && (isComposer || (activeTag !== 'input' && activeTag !== 'textarea' && activeTag !== 'select'))) {
          e.preventDefault();
          void s.onCancelRun();
        }
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  const handleUndoReceipt = useCallback(async (receiptId: string) => {
    if (undoingReceiptIdRef.current) return;
    setUndoingReceiptId(receiptId);
    try {
      await onReverseReceipt(receiptId);
    } finally {
      setUndoingReceiptId(null);
    }
  }, [onReverseReceipt]);

  const handleToolUndo = useCallback((receiptId: string) => {
    void handleUndoReceipt(receiptId);
  }, [handleUndoReceipt]);

  const submit = async () => {
    const trimmed = prompt.trim();
    if (!canSubmit) return;

    // Intercept built-in slash commands cleanly before sending to the LLM
    const slashExec = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (slashExec && readyAttachments.length === 0) {
      const handled = await executeSlashCommand(slashExec[1]!, slashExec[2] ?? '');
      if (handled) {
        setPrompt('');
        setCursorPos(0);
        if (textareaRef.current) textareaRef.current.style.height = 'auto';
        return;
      }
    }

    const pendingSnapshot = pendingAttachments;
    const attached = readyAttachments;
    setPrompt('');
    setCursorPos(0);
    setPendingAttachments([]);
    setAttachError(null);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    stickToBottomRef.current = true;
    await sendSafe(trimmed, true, attached, pendingSnapshot);
  };

  const formatTimer = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  const voiceEngineLabel =
    voiceConfig?.model?.trim()
    || voiceConfig?.binaryPath?.trim()
    || (voiceConfig?.engine === 'browser' ? 'Browser Speech' : 'Parakeet / Local STT');

  const modeMeta = MODE_BY_ID[chatMode] ?? MODE_BY_ID.ask;
  const sessionApprovals = sessionId ? approvals.filter(a => a.sessionId === sessionId) : [];

  const parsedStreaming = extractThinkBlocks(streamingText);
  const combinedStreamingReasoning = [streamingReasoning, parsedStreaming.reasoning].filter(Boolean).join('\n\n');
  const visibleStreamingText = parsedStreaming.text;

  const effectiveSessionReceipts = sessionReceipts ?? [];
  const activeDrawerReceipts = sessionId && activityScope === 'session' ? effectiveSessionReceipts : receipts;
  const sessionSubagentRuns = useMemo(
    () => (sessionId ? subagentRuns.filter(r => !r.parentSessionId || r.parentSessionId === sessionId) : subagentRuns),
    [subagentRuns, sessionId],
  );
  const activeDrawerSubagents = sessionId && subagentScope === 'session' ? sessionSubagentRuns : subagentRuns;
  const runningSubagentCount = subagentRuns.filter(r => r.status === 'running').length;
  const activeSubagentRun = useMemo(
    () =>
      activeDrawerSubagents.find(r => r.runId === selectedSubagentRunId)
      ?? subagentRuns.find(r => r.runId === selectedSubagentRunId)
      ?? activeDrawerSubagents[0]
      ?? subagentRuns[0]
      ?? null,
    [activeDrawerSubagents, subagentRuns, selectedSubagentRunId],
  );

  const loadSubagentTranscript = useCallback(async (runId: string) => {
    setTranscriptLoading(true);
    setTranscriptError(null);
    try {
      const data = await fetchSubagentTranscript(runId);
      setSubagentTranscript(data);
    } catch (err) {
      setTranscriptError(err instanceof Error ? err.message : 'Unable to load transcript');
      setSubagentTranscript(null);
    } finally {
      setTranscriptLoading(false);
    }
  }, []);

  useEffect(() => {
    if (rightTab === 'subagents' && subagentViewMode === 'transcript' && activeSubagentRun?.runId) {
      void loadSubagentTranscript(activeSubagentRun.runId);
    }
  }, [rightTab, subagentViewMode, activeSubagentRun?.runId, loadSubagentTranscript]);

  const handleOpenSubagentSidebar = useCallback((runId?: string) => {
    setRightTab('subagents');
    if (runId) {
      setSelectedSubagentRunId(runId);
      if (sessionId && !sessionSubagentRuns.some(r => r.runId === runId)) {
        setSubagentScope('all');
      }
    }
  }, [sessionId, sessionSubagentRuns, setRightTab]);

  const handleStopSubagent = useCallback(async (runId: string) => {
    if (!onCancelSubagentRun || cancellingSubagentId) return;
    setCancellingSubagentId(runId);
    try {
      await onCancelSubagentRun(runId);
    } finally {
      setCancellingSubagentId(null);
    }
  }, [onCancelSubagentRun, cancellingSubagentId]);

  const handleSteerSubagent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSubagentRun || !subagentSteerDraft.trim() || subagentSteerBusy) return;
    setSubagentSteerBusy(true);
    setSubagentSteerMsg(null);
    try {
      const res = await steerSubagentApi(activeSubagentRun.runId, subagentSteerDraft.trim());
      setSubagentSteerDraft('');
      setSubagentSteerMsg(res.mode === 'steered' ? 'Steer queued for running subagent.' : 'Resumed subagent in background.');
      if (res.run?.runId) setSelectedSubagentRunId(res.run.runId);
      await onRefreshSubagents?.();
    } catch (err) {
      setSubagentSteerMsg(err instanceof Error ? err.message : 'Failed to message subagent');
    } finally {
      setSubagentSteerBusy(false);
    }
  };

  const handleLaunchSubagent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!launchGoal.trim() || launchBusy) return;
    setLaunchBusy(true);
    setLaunchError(null);
    try {
      const run = await launchSubagentApi({
        name: launchName.trim() || undefined,
        goal: launchGoal.trim(),
        model: launchModel.trim() || undefined,
        worktree: launchWorktree,
        parentSessionId: sessionId ?? undefined,
      });
      setLaunchName('');
      setLaunchGoal('');
      setLaunchWorktree(false);
      setLaunchFormOpen(false);
      setSelectedSubagentRunId(run.runId);
      await onRefreshSubagents?.();
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : 'Failed to launch subagent');
    } finally {
      setLaunchBusy(false);
    }
  };

  const feedSegments = useMemo(() => groupFeedItems(feed), [feed]);

  const reversibleSessionCount = effectiveSessionReceipts.filter(
    r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt,
  ).length;

  // Merged persisted + live usage metrics
  const effectiveInputTokens = sessionUsageRecord?.inputTokens ?? sessionUsage?.inputTokens ?? 0;
  const effectiveOutputTokens = sessionUsageRecord?.outputTokens ?? sessionUsage?.outputTokens ?? 0;
  const effectiveCachedTokens = sessionUsageRecord?.cacheReadTokens ?? sessionUsage?.cachedTokens ?? 0;
  const effectiveUsd = sessionUsageRecord?.estimatedUsd ?? 0;
  const usageTotal = effectiveInputTokens + effectiveOutputTokens;
  const cachePct = effectiveInputTokens > 0 && effectiveCachedTokens > 0
    ? Math.round((effectiveCachedTokens / effectiveInputTokens) * 100)
    : 0;
  const effectiveContextFill: ContextFillDto | null = useMemo(() => {
    if (contextFill) return contextFill;
    if (sessionUsageRecord?.contextFill) return sessionUsageRecord.contextFill;
    const windowSize = activeModel?.contextWindow ?? 128_000;
    if (usageTotal <= 0 || windowSize <= 0) return null;
    const pct = Math.min(100, Math.round((usageTotal / windowSize) * 100));
    const status = pct >= 85 ? 'critical' : pct >= 65 ? 'warn' : 'ok';
    return { usedTokens: usageTotal, contextWindow: windowSize, percent: pct, status };
  }, [contextFill, sessionUsageRecord?.contextFill, activeModel?.contextWindow, usageTotal]);

  const activeWorktreeObj = useMemo(
    () => (activeWorktreePath ? gitWorktrees.find(w => w.path === activeWorktreePath) : undefined),
    [activeWorktreePath, gitWorktrees],
  );
  const worktreePillLabel = activeWorktreeObj?.branch
    ?? (activeWorktreePath ? basenamePath(activeWorktreePath) : gitStatus?.branch ?? 'Main');

  const changedFileCount = gitStatus?.files?.length ?? gitDiffs.length;
  const activeStepCount = sessionSteps?.steps?.length ?? 0;
  const runningBgTasksCount = backgroundTasks.filter(t => t.status === 'running').length;

  const terminalWorktreeOptions = useMemo(
    () => gitWorktrees.map(w => ({ path: w.path, label: w.isMain ? `${workspaceName} (main)` : (w.branch || basenamePath(w.path)), branch: w.branch ?? undefined })),
    [gitWorktrees, workspaceName],
  );

  const handleUndoSessionClick = async () => {
    if (!sessionId || !onReverseSession || undoingSession) return;
    setUndoingSession(true);
    try {
      await onReverseSession(sessionId);
    } finally {
      setUndoingSession(false);
    }
  };

  const isEmpty =
    feed.length === 0
    && !streamingText
    && !streamingReasoning
    && sessionApprovals.length === 0
    && sessionQuestions.length === 0
    && views.length === 0
    && queuedMessages.length === 0;

  // Ordered right-panel tabs (rendered inside the right sidebar only when open)
  const panelTabs: Array<{ id: Exclude<ChatRightTab, 'none'>; label: string; count?: number | string; live?: boolean }> = [
    { id: 'review', label: 'Review', count: changedFileCount > 0 ? changedFileCount : undefined },
    { id: 'files', label: 'Files' },
    { id: 'terminal', label: 'Terminal', count: runningBgTasksCount > 0 ? `${runningBgTasksCount}` : terminals.length > 0 ? terminals.length : undefined, live: runningBgTasksCount > 0 },
    { id: 'browser', label: 'Browser', count: previewTargets.length > 0 ? previewTargets.length : undefined, live: browserState?.status === 'active' },
    { id: 'plan', label: 'Plan', count: activeStepCount > 0 ? activeStepCount : sessionPlan ? '1' : undefined, live: sessionPlan?.status === 'awaiting_approval' },
    { id: 'subagents', label: 'Subagents', count: runningSubagentCount > 0 ? `${runningSubagentCount}` : activeDrawerSubagents.length || undefined, live: runningSubagentCount > 0 },
    { id: 'activity', label: 'Activity', count: (sessionId ? effectiveSessionReceipts.length : receipts.length) || undefined },
  ];

  // Compact badge summary for the single header Panel toggle button
  const livePanelCount = runningSubagentCount + runningBgTasksCount;
  const activityCount = sessionId ? effectiveSessionReceipts.length : receipts.length;
  const panelBadgeCount = livePanelCount > 0
    ? livePanelCount
    : activityCount > 0
      ? activityCount
      : changedFileCount > 0
        ? changedFileCount
        : undefined;

  // Flatten hierarchy helper for indented tree view in Subagents tab
  const hierarchyRows = useMemo(() => {
    if (!subagentHierarchy.length) return null;
    const rows: Array<{ run: SubagentRunDto; depth: number }> = [];
    const walk = (nodes: SubagentHierarchyNodeDto[], depth: number) => {
      for (const n of nodes) {
        rows.push({ run: n.run, depth });
        if (n.children && n.children.length > 0) walk(n.children, depth + 1);
      }
    };
    walk(subagentHierarchy, 0);
    return rows;
  }, [subagentHierarchy]);

  const transcriptFeed = useMemo(
    () => (subagentTranscript ? eventsToFeed(subagentTranscript.events, new Set()) : []),
    [subagentTranscript],
  );

  return (
    <div className="chat-stage">
      {/* Top Header with Usage/Cost/Context Bar, Compact, ATIF Export, Worktree, Split View & Panel Tabs */}
      <header className="chat-header">
        <div className="chat-header-left">
          {onOpenMobileSidebar && (
            <button
              type="button"
              className="btn subtle mobile-menu-btn"
              onClick={onOpenMobileSidebar}
              aria-label="Open navigation menu"
            >
              ☰
            </button>
          )}
          {editingTitle && sessionId ? (
            <input
              className="chat-title-input"
              autoFocus
              value={titleDraft}
              onChange={e => setTitleDraft(e.target.value)}
              onBlur={() => {
                setEditingTitle(false);
                if (titleDraft.trim() && titleDraft.trim() !== sessionTitle) {
                  void onRenameChat(titleDraft.trim());
                }
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  setEditingTitle(false);
                  if (titleDraft.trim() && titleDraft.trim() !== sessionTitle) {
                    void onRenameChat(titleDraft.trim());
                  }
                }
                if (e.key === 'Escape') {
                  setEditingTitle(false);
                  setTitleDraft(sessionTitle);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="chat-title-btn"
              title={sessionId ? 'Click to rename chat' : workspaceName}
              onClick={() => {
                if (sessionId) setEditingTitle(true);
              }}
            >
              <span>{sessionTitle || 'New Chat'}</span>
            </button>
          )}
          <span className="header-sep">/</span>
          <span className="header-project">{workspaceName}</span>

          {/* Worktree selector pill */}
          {layoutMode !== 'knowledge' && (gitWorktrees.length > 0 || gitStatus) && (
            <div className="mode-picker-wrap" ref={worktreeRef} style={{ position: 'relative' }}>
              <button
                type="button"
                className={`header-pill mono ${activeWorktreePath ? 'active' : ''}`}
                onClick={() => setWorktreeMenuOpen(v => !v)}
                title={activeWorktreePath ? `Session bound to worktree: ${activeWorktreePath}` : 'Switch or create a Git worktree for this chat'}
              >
                <ForkIcon size={12} />
                <span>{worktreePillLabel}</span>
                <ChevronDownIcon size={11} />
              </button>
              {worktreeMenuOpen && (
                <div className="mode-popover" style={{ left: 0, right: 'auto', top: 'calc(100% + 6px)', bottom: 'auto', minWidth: 270, zIndex: 40 }}>
                  <div className="mode-popover-header">
                    <span>Chat Worktree</span>
                    <span className="badge">{gitWorktrees.length || 1}</span>
                  </div>
                  <button
                    type="button"
                    className={`mode-option ${!activeWorktreePath ? 'active' : ''}`}
                    onClick={async () => {
                      setWorktreeMenuOpen(false);
                      await onSelectSessionWorktree?.(null);
                    }}
                  >
                    <div className="mode-option-body">
                      <div className="mode-option-title">
                        <strong>Main workspace</strong>
                        {!activeWorktreePath && <span className="badge allow">Active</span>}
                      </div>
                      <div className="mode-option-desc mono">{gitStatus?.branch ?? 'main'}</div>
                    </div>
                  </button>
                  {gitWorktrees.filter(w => !w.isMain).map(wt => {
                    const active = activeWorktreePath === wt.path;
                    return (
                      <button
                        key={wt.path}
                        type="button"
                        className={`mode-option ${active ? 'active' : ''}`}
                        onClick={async () => {
                          setWorktreeMenuOpen(false);
                          await onSelectSessionWorktree?.(wt.path);
                        }}
                      >
                        <div className="mode-option-body">
                          <div className="mode-option-title">
                            <strong>{wt.branch || basenamePath(wt.path)}</strong>
                            {active && <span className="badge allow">Active</span>}
                          </div>
                          <div className="mode-option-desc mono">{wt.path}</div>
                        </div>
                      </button>
                    );
                  })}
                  {onCreateWorktree && (
                    <form
                      onSubmit={async e => {
                        e.preventDefault();
                        if (!newWorktreeName.trim() || worktreeBusy) return;
                        setWorktreeBusy(true);
                        try {
                          await onCreateWorktree({ name: newWorktreeName.trim(), createBranch: true });
                          setNewWorktreeName('');
                          setWorktreeMenuOpen(false);
                        } finally {
                          setWorktreeBusy(false);
                        }
                      }}
                      style={{ display: 'flex', gap: 6, padding: '8px 10px', borderTop: '1px solid var(--border-soft)' }}
                    >
                      <input
                        value={newWorktreeName}
                        onChange={e => setNewWorktreeName(e.target.value)}
                        placeholder="New worktree / branch…"
                        style={{ flex: 1, fontSize: 12 }}
                        disabled={worktreeBusy}
                      />
                      <button type="submit" className="btn primary tiny" disabled={worktreeBusy || !newWorktreeName.trim()}>
                        {worktreeBusy ? '…' : 'Create'}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="chat-header-right">
          {/* Persisted Token + $ Cost + Context-Window Fill % Bar + Compact + Export ATIF */}
          {(usageTotal > 0 || effectiveUsd > 0) && (
            <div
              className="header-pill mono context-usage-pill"
              title={`Tokens: ${effectiveInputTokens.toLocaleString()} in · ${effectiveOutputTokens.toLocaleString()} out${effectiveCachedTokens ? ` · ${effectiveCachedTokens.toLocaleString()} cached (${cachePct}%)` : ''}${effectiveUsd > 0 ? ` · Est. ${formatUsdCost(effectiveUsd)}` : ''}${effectiveContextFill ? ` · Context ${effectiveContextFill.percent}% of ${formatTokenCount(effectiveContextFill.contextWindow)}` : ''}`}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <span>
                {formatTokenCount(effectiveInputTokens)} in · {formatTokenCount(effectiveOutputTokens)} out
                {effectiveUsd > 0 ? ` · ${formatUsdCost(effectiveUsd)}` : ''}
              </span>
              {effectiveContextFill && (
                <span
                  className={`context-fill-wrap status-${effectiveContextFill.status}`}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  <span
                    className="context-fill-track"
                    style={{
                      width: 42,
                      height: 5,
                      borderRadius: 99,
                      background: 'var(--border)',
                      overflow: 'hidden',
                      display: 'inline-block',
                    }}
                  >
                    <span
                      className={`context-fill-bar status-${effectiveContextFill.status}`}
                      style={{
                        display: 'block',
                        height: '100%',
                        width: `${Math.min(100, Math.max(2, effectiveContextFill.percent))}%`,
                        background:
                          effectiveContextFill.status === 'critical'
                            ? 'var(--danger)'
                            : effectiveContextFill.status === 'warn'
                              ? 'var(--warn)'
                              : 'var(--allow)',
                      }}
                    />
                  </span>
                  <span style={{ fontSize: 10 }}>{effectiveContextFill.percent}%</span>
                </span>
              )}
            </div>
          )}

          {sessionId && onCompactSession && feed.length > 2 && (
            <button
              type="button"
              className="header-pill"
              disabled={compacting || isRunning}
              onClick={async () => {
                setCompacting(true);
                try { await onCompactSession(); } finally { setCompacting(false); }
              }}
              title="Compact older conversation turns to free context window"
            >
              <span>{compacting ? 'Compacting…' : 'Compact'}</span>
            </button>
          )}

          {!modelConfigured && (
            <button
              type="button"
              className="header-pill warn"
              onClick={onOpenModelSettings}
              title="Configure your API key to start chatting"
            >
              <span className="status-dot warn" />
              <span>Configure Model</span>
            </button>
          )}

          <button
            type="button"
            className={`header-pill ${rightTab !== 'none' ? 'active' : ''} ${livePanelCount > 0 ? 'subagents-live' : ''}`}
            onClick={() => setRightTab(d => (d === 'none' ? lastRightTabRef.current : 'none'))}
            aria-expanded={rightTab !== 'none'}
            aria-label={rightTab !== 'none' ? 'Close workspace sidebar' : 'Open workspace sidebar'}
            title={rightTab !== 'none' ? 'Close workspace sidebar' : 'Open workspace sidebar (Review, Files, Terminal, Browser, Plan, Subagents, Activity)'}
          >
            {livePanelCount > 0 && <span className="tool-dot status-running pulse-dot" />}
            <SidebarIcon size={13} />
            <span>Panel</span>
            {panelBadgeCount !== undefined && (
              <span className={`pill-count ${livePanelCount > 0 ? 'live' : ''}`}>{panelBadgeCount}</span>
            )}
          </button>
        </div>
      </header>

      {/* Compact Steps Bar below header whenever session has active steps or awaiting plan */}
      {((sessionSteps && sessionSteps.steps.length > 0) || sessionPlan?.status === 'awaiting_approval') && (
        <CompactStepsBar
          steps={sessionSteps?.steps ?? []}
          focus={sessionSteps?.focus || (sessionPlan?.status === 'awaiting_approval' ? `Plan awaiting approval: ${sessionPlan.title}` : undefined)}
          onOpenPane={() => setRightTab('plan')}
        />
      )}

      <div className="chat-body-wrap">
        <div className="chat-main-col">
          {/* Conversation Stream */}
          <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
            <div className="chat-column">
              {!modelConfigured && (
                <div className="setup-banner">
                  <div>
                    <strong>Connect a model to start coding</strong>
                    <p>Add your OpenAI, Anthropic, Gemini, OpenRouter, or local Ollama key in Settings. Keys are encrypted at rest in your Grantbound vault.</p>
                  </div>
                  <button type="button" className="btn primary" onClick={onOpenModelSettings}>
                    Configure Model
                  </button>
                </div>
              )}

              {isEmpty ? (
                <div className="welcome-state">
                  <div className="welcome-mark">
                    <GrantboundLogo size={44} />
                  </div>
                  <h1>What are we building in {workspaceName}?</h1>
                  <p className="welcome-sub">
                    Every file edit, shell command, and connector runs through Grantbound&rsquo;s policy boundary.
                    This chat is set to <strong>{modeMeta.label}</strong> mode.
                  </p>
                  <div className="starter-grid">
                    {STARTER_PROMPTS.map(sp => (
                      <button
                        key={sp}
                        type="button"
                        className="starter-card"
                        disabled={submitting || isRunning}
                        onClick={() => void sendSafe(sp, false)}
                      >
                        {sp}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {feedSegments.map(segment => {
                    if (segment.kind === 'tool_group') {
                      return (
                        <ToolActionGroup
                          key={segment.id}
                          items={segment.items}
                          thoughts={segment.thoughts}
                          undoingReceiptId={undoingReceiptId}
                          onUndo={handleToolUndo}
                        />
                      );
                    }
                    if (segment.kind === 'subagent_links') {
                      return (
                        <SubagentLinkGroup
                          key={segment.id}
                          links={segment.links}
                          subagentRuns={subagentRuns}
                          sessionId={sessionId}
                          onOpenSubagentSidebar={handleOpenSubagentSidebar}
                        />
                      );
                    }
                    const item = segment.item;
                    if (item.kind === 'user') {
                      const isEditingThis = editingMsgIndex !== null && item.eventIndex === editingMsgIndex;
                      return (
                        <div key={item.id} className="bubble-row user">
                          <div className="bubble user">
                            {item.attachments && item.attachments.length > 0 && (
                              <div className="user-attachments">
                                {item.attachments.map(att => {
                                  const isPdf = isPdfAttachment(att.mimeType, att.name);
                                  return att.kind === 'image' ? (
                                    <button
                                      key={att.id}
                                      type="button"
                                      className="user-att-thumb"
                                      title={`View ${att.name} (${formatBytes(att.sizeBytes)})`}
                                      onClick={() => handleOpenAttachmentInViewer(att)}
                                    >
                                      <img src={attachmentRawUrl(att.id)} alt={att.name} loading="lazy" />
                                      <span>{att.name}</span>
                                    </button>
                                  ) : (
                                    <button
                                      key={att.id}
                                      type="button"
                                      className="user-att-chip"
                                      title={`Open ${att.name} (${formatBytes(att.sizeBytes)})`}
                                      onClick={() => handleOpenAttachmentInViewer(att)}
                                    >
                                      <FileTextIcon size={13} />
                                      {isPdf && <span className="badge warn" style={{ fontSize: 9, padding: '1px 4px' }}>PDF</span>}
                                      <span className="user-att-name">{att.name}</span>
                                      <span className="user-att-size">{formatBytes(att.sizeBytes)}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {isEditingThis ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 260 }}>
                                <textarea
                                  rows={3}
                                  value={editingMsgDraft}
                                  onChange={e => setEditingMsgDraft(e.target.value)}
                                  disabled={editingMsgBusy}
                                  autoFocus
                                  style={{ width: '100%', fontFamily: 'inherit', fontSize: 13 }}
                                />
                                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                                  <button
                                    type="button"
                                    className="btn subtle tiny"
                                    disabled={editingMsgBusy}
                                    onClick={() => setEditingMsgIndex(null)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="btn primary tiny"
                                    disabled={editingMsgBusy || !editingMsgDraft.trim()}
                                    onClick={async () => {
                                      if (!onEditRegenerate || item.eventIndex === undefined) return;
                                      setEditingMsgBusy(true);
                                      try {
                                        await onEditRegenerate(item.eventIndex, editingMsgDraft.trim());
                                        setEditingMsgIndex(null);
                                      } finally {
                                        setEditingMsgBusy(false);
                                      }
                                    }}
                                  >
                                    {editingMsgBusy ? 'Regenerating…' : 'Save & Regenerate'}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                {item.text && <div className="user-bubble-text">{item.text}</div>}
                                <MessageHoverActions
                                  item={item}
                                  isRunning={isRunning}
                                  onStartEdit={
                                    onEditRegenerate && item.eventIndex !== undefined
                                      ? () => {
                                          setEditingMsgIndex(item.eventIndex!);
                                          setEditingMsgDraft(item.text);
                                        }
                                      : undefined
                                  }
                                  onFork={onForkFromMessage}
                                  onRewind={onRewindToMessage}
                                  onQuote={handleQuoteMessage}
                                />
                              </>
                            )}
                          </div>
                        </div>
                      );
                    }
                    if (item.kind === 'error') {
                      const needsModelConfig =
                        item.text.includes('MODEL_NOT_CONFIGURED') || item.text.includes('CLI_NOT_FOUND');
                      return (
                        <div key={item.id} className="alert-error error-with-action">
                          <span>{item.text}</span>
                          {needsModelConfig && (
                            <button type="button" className="btn primary" onClick={onOpenModelSettings}>
                              Open Model Settings
                            </button>
                          )}
                        </div>
                      );
                    }
                    return (
                      <AssistantFeedBubble
                        key={item.id}
                        item={item}
                        isRunning={isRunning}
                        onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
                        onFork={onForkFromMessage}
                        onRewind={onRewindToMessage}
                        onQuote={handleQuoteMessage}
                      />
                    );
                  })}

                  {views.map(v => (
                    <GenerativeViewCard
                      key={v.id}
                      view={v}
                      authorizedView={humanView}
                      onPrepareAction={onPrepareViewAction}
                      onRunAction={(c, i, t, conf) => onRunViewAction(c, i, t, conf)}
                      onDismiss={onDismissView ? id => void onDismissView(id) : undefined}
                    />
                  ))}

                  {/* Inline AskUser Questions */}
                  {sessionQuestions.map(q => (
                    <AskUserModal
                      key={q.id}
                      question={q}
                      variant="inline"
                      onAnswer={async (qid, ans) => {
                        await onAnswerQuestion?.(qid, ans);
                      }}
                      onSkip={async qid => {
                        await onSkipQuestion?.(qid);
                      }}
                    />
                  ))}

                  {sessionApprovals.map(item => (
                    <ApprovalPromptCard
                      key={item.approval.requestId}
                      item={item}
                      onResolve={onResolveApproval}
                    />
                  ))}

                  {combinedStreamingReasoning && (
                    <div className="reasoning-block">
                      <button
                        type="button"
                        className="reasoning-toggle"
                        onClick={() => setReasoningOpen(v => !v)}
                      >
                        {reasoningOpen ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                        <span>Thinking…</span>
                      </button>
                      {reasoningOpen && <pre className="reasoning-text">{combinedStreamingReasoning}</pre>}
                    </div>
                  )}

                  {(visibleStreamingText || isRunning) && (
                    <div className="bubble-row assistant">
                      <div className="assistant-avatar">
                        <GrantboundLogo size={20} />
                      </div>
                      <div className="bubble assistant">
                        {visibleStreamingText ? (
                          <MarkdownContent
                            text={`${visibleStreamingText}▌`}
                            onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
                          />
                        ) : (
                          <span className="thinking-dots">Working…</span>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {showJumpToLatest && (
            <div className="jump-latest-wrap">
              <button type="button" className="jump-latest-btn" onClick={scrollToBottom}>
                Jump to latest ↓
              </button>
            </div>
          )}

          {/* Floating Composer with Slash/Mention Popover, /btw Side-Question Card, 7 Modes, Soft Steer, PDF Uploads */}
          <div className="composer-wrap" style={{ position: 'relative' }}>
            {/* /btw Collapsible Side-Question Card */}
            {sideQOpen && (
              <div
                className="side-question-card"
                style={{
                  marginBottom: 8,
                  borderRadius: 10,
                  border: '1px solid var(--border)',
                  background: 'var(--surface-alt)',
                  padding: '8px 12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setSideQCollapsed(v => !v)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 12 }}
                  >
                    {sideQCollapsed ? <ChevronRightIcon size={12} /> : <ChevronDownIcon size={12} />}
                    <span>/btw Side Question (read-only · doesn&rsquo;t alter chat)</span>
                    {sideQResult?.estimatedUsd !== undefined && (
                      <span className="badge mono">{formatUsdCost(sideQResult.estimatedUsd)}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="icon-btn tiny"
                    aria-label="Dismiss side question"
                    onClick={() => setSideQOpen(false)}
                  >
                    <XIcon size={12} />
                  </button>
                </div>
                {!sideQCollapsed && (
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <form
                      onSubmit={e => {
                        e.preventDefault();
                        void runSideQuestion(sideQQuestion);
                      }}
                      style={{ display: 'flex', gap: 6 }}
                    >
                      <input
                        value={sideQQuestion}
                        onChange={e => setSideQQuestion(e.target.value)}
                        placeholder="Ask a quick side question about this conversation…"
                        style={{ flex: 1, fontSize: 12 }}
                        disabled={sideQLoading}
                      />
                      <button type="submit" className="btn primary tiny" disabled={sideQLoading || !sideQQuestion.trim()}>
                        {sideQLoading ? 'Asking…' : 'Ask'}
                      </button>
                    </form>
                    {sideQError && <div className="inline-error">{sideQError}</div>}
                    {sideQResult && (
                      <div style={{ fontSize: 12.5, paddingTop: 4, borderTop: '1px solid var(--border-soft)' }}>
                        <MarkdownContent
                          text={sideQResult.answer}
                          onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {voiceError && (
              <div className="voice-error-banner">
                <span>{voiceError}</span>
                <div className="row-actions">
                  <button type="button" className="btn subtle" onClick={onOpenVoiceSettings}>
                    Voice Settings →
                  </button>
                  <button type="button" className="btn subtle" onClick={() => setVoiceError(null)}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {attachError && (
              <div className="voice-error-banner" role="alert">
                <span>{attachError}</span>
                <button type="button" className="btn subtle" onClick={() => setAttachError(null)}>
                  Dismiss
                </button>
              </div>
            )}

            {queuedMessages.length > 0 && (
              <div className="queued-tray" role="region" aria-label="Queued messages">
                <div className="queued-tray-head">
                  <span className="queued-tray-title">
                    Queued ({queuedMessages.length}) · sends automatically when the current step finishes
                  </span>
                </div>
                <div className="queued-tray-list">
                  {queuedMessages.map((q, idx) => {
                    const busy = queueBusyId === q.id;
                    const qModel = q.modelId ? models.find(m => m.id === q.modelId)?.label : undefined;
                    const qThink = q.thinkingLevel && q.thinkingLevel !== 'default'
                      ? THINKING_LEVEL_BY_ID[q.thinkingLevel]?.shortLabel
                      : undefined;
                    return (
                      <div key={q.id} className="queued-item">
                        <span className="queued-index">{idx + 1}</span>
                        <div className="queued-item-body">
                          <div className="queued-item-text">
                            {q.prompt || (q.attachments?.length ? `(${q.attachments.length} attachment${q.attachments.length === 1 ? '' : 's'})` : '')}
                          </div>
                          {(qModel || qThink || (q.attachments && q.attachments.length > 0)) && (
                            <div className="queued-item-meta">
                              {q.attachments && q.attachments.length > 0 && (
                                <span className="badge">
                                  <PaperclipIcon size={10} /> {q.attachments.length} file{q.attachments.length === 1 ? '' : 's'}
                                </span>
                              )}
                              {qModel && <span className="badge">{qModel}</span>}
                              {qThink && <span className="badge">Think: {qThink}</span>}
                            </div>
                          )}
                        </div>
                        <div className="queued-item-actions">
                          {onSendQueuedNow && (
                            <button
                              type="button"
                              className="btn subtle tiny"
                              disabled={busy}
                              title="Interrupt current run and send this message immediately"
                              onClick={async () => {
                                setQueueBusyId(q.id);
                                try { await onSendQueuedNow(q.id); } finally { setQueueBusyId(null); }
                              }}
                            >
                              Send now
                            </button>
                          )}
                          {onRemoveQueuedMessage && (
                            <button
                              type="button"
                              className="icon-btn tiny"
                              disabled={busy}
                              aria-label="Remove queued message"
                              title="Remove from queue"
                              onClick={async () => {
                                setQueueBusyId(q.id);
                                try { await onRemoveQueuedMessage(q.id); } finally { setQueueBusyId(null); }
                              }}
                            >
                              <XIcon size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Slash & @-Mention Autocomplete Popover */}
            <SlashMentionPopover
              trigger={composerTrigger}
              skills={skills}
              workspaceFiles={workspaceFilePaths}
              sessions={sessions}
              connectors={connectors}
              rules={mentionRules}
              onSelectCommand={handleSelectSlashCommand}
              onSelectMention={handleSelectMention}
              onDismiss={() => setTriggerDismissedAt(triggerKey)}
            />

            <div
              className={`composer-box ${voiceState === 'recording' ? 'recording' : ''} ${composerDragging ? 'drag-active' : ''}`}
              onDragEnter={e => {
                if (e.dataTransfer.types.includes('Files')) {
                  dragDepthRef.current += 1;
                  setComposerDragging(true);
                }
              }}
              onDragOver={e => {
                if (e.dataTransfer.types.includes('Files')) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                }
              }}
              onDragLeave={() => {
                dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                if (dragDepthRef.current === 0) setComposerDragging(false);
              }}
              onDrop={e => {
                e.preventDefault();
                dragDepthRef.current = 0;
                setComposerDragging(false);
                if (e.dataTransfer.files?.length) {
                  void handleFilesSelected(e.dataTransfer.files);
                }
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="*/*,.pdf,application/pdf"
                style={{ display: 'none' }}
                aria-label="Attach files or PDFs"
                onChange={e => {
                  if (e.target.files?.length) {
                    void handleFilesSelected(e.target.files);
                  }
                  e.target.value = '';
                }}
              />

              {voiceState !== 'idle' && (
                <div className="voice-recording-bar">
                  {voiceState === 'recording' ? (
                    <>
                      <span className="rec-pulse" />
                      <strong>Listening</strong>
                      <span className="mono muted-tiny">{formatTimer(voiceSeconds)}</span>
                      <div className="voice-meter" aria-hidden="true">
                        {[0.25, 0.5, 0.75, 1, 0.65, 0.35].map((weight, idx) => (
                          <span
                            key={idx}
                            className="voice-meter-bar"
                            style={{ height: `${Math.max(4, Math.round(16 * Math.min(1, voiceLevel * weight + 0.15)))}px` }}
                          />
                        ))}
                      </div>
                      <span className="muted-tiny voice-engine-tag">{voiceEngineLabel}</span>
                      <div className="row-actions" style={{ marginLeft: 'auto' }}>
                        <button type="button" className="btn subtle" onClick={cancelDictation}>
                          Cancel
                        </button>
                        <button type="button" className="btn primary" onClick={() => void stopAndTranscribe()}>
                          <CheckIcon size={13} /> Transcribe
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <span className="rec-pulse transcribing" />
                      <span>Transcribing with <strong>{voiceEngineLabel}</strong>…</span>
                    </>
                  )}
                </div>
              )}

              {pendingAttachments.length > 0 && (
                <div className="composer-attachments" aria-label="Pending attachments">
                  {pendingAttachments.map(att => (
                    <div
                      key={att.localId}
                      className={`composer-att-chip ${att.error ? 'has-error' : ''} ${att.uploading ? 'is-uploading' : ''}`}
                      title={att.error ? `${att.name}: ${att.error}` : `${att.name} (${formatBytes(att.sizeBytes)})`}
                    >
                      {att.previewUrl ? (
                        <img className="composer-att-thumb" src={att.previewUrl} alt={att.name} />
                      ) : (
                        <FileTextIcon size={14} />
                      )}
                      <div className="composer-att-info">
                        <span className="composer-att-name">
                          {att.isPdf && (
                            <span className="badge warn" style={{ fontSize: 9, padding: '1px 4px', marginRight: 4 }}>
                              PDF
                            </span>
                          )}
                          {att.name}
                        </span>
                        <span className="composer-att-meta">
                          {att.uploading ? 'Uploading…' : att.error ? 'Failed' : formatBytes(att.sizeBytes)}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="composer-att-remove"
                        aria-label={`Remove ${att.name}`}
                        onClick={() => handleRemovePendingAttachment(att.localId)}
                      >
                        <XIcon size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <textarea
                ref={textareaRef}
                rows={1}
                value={prompt}
                onChange={e => handleTextareaChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onClick={e => setCursorPos(e.currentTarget.selectionStart ?? prompt.length)}
                onKeyUp={e => setCursorPos(e.currentTarget.selectionStart ?? prompt.length)}
                onPaste={handleComposerPaste}
                onKeyDown={e => {
                  if (composerTrigger && (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
                placeholder={
                  isRunning
                    ? 'Steer mid-run, queue a follow-up, or type /btw <question>…'
                    : `Ask Grantbound about ${workspaceName}… (type / for commands, @ for mentions, or drop images/PDFs)`
                }
              />

              <div className="composer-bar">
                {/* Per-Chat Mode (all 7 Grantbound Modes) + Model & Thinking Pickers */}
                <div className="composer-controls" ref={modeRef}>
                  <div className="mode-picker-wrap">
                    <button
                      type="button"
                      className={`mode-pill tone-${modeMeta.tone}`}
                      onClick={() => {
                        setModeMenuOpen(v => !v);
                        setModeInfoOpen(false);
                        setModelMenuOpen(false);
                        setThinkingMenuOpen(false);
                      }}
                      title={`${modeMeta.label} (this chat): ${modeMeta.tagline}`}
                    >
                      <ModeIcon mode={chatMode} size={13} />
                      <span>{modeMeta.shortLabel}</span>
                      {chatMode === 'allowlist' && (
                        <span className="mode-pill-count">{allowlistCount}</span>
                      )}
                      <ChevronDownIcon size={12} />
                    </button>

                    <button
                      type="button"
                      className={`mode-info-btn ${modeInfoOpen ? 'active' : ''}`}
                      aria-label="Explain approval modes"
                      title="Compare all 7 Grantbound modes"
                      onClick={() => {
                        setModeInfoOpen(v => !v);
                        setModeMenuOpen(false);
                        setModelMenuOpen(false);
                        setThinkingMenuOpen(false);
                      }}
                    >
                      <InfoIcon size={14} />
                    </button>

                    {modeMenuOpen && (
                      <div className="mode-popover" role="menu">
                        <div className="mode-popover-header">
                          <span>Grantbound mode for this chat</span>
                          <span className="badge">7 modes</span>
                        </div>
                        {APPROVAL_MODES.map(m => {
                          const active = chatMode === m.id;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              className={`mode-option ${active ? 'active' : ''}`}
                              onClick={() => {
                                setModeMenuOpen(false);
                                void onChangeChatMode(m.id);
                              }}
                            >
                              <div className={`mode-option-icon tone-${m.tone}`}>
                                <ModeIcon mode={m.id} size={15} />
                              </div>
                              <div className="mode-option-body">
                                <div className="mode-option-title">
                                  <strong>{m.label}</strong>
                                  {active && <span className="badge allow">Active</span>}
                                </div>
                                <div className="mode-option-desc">{m.tagline}</div>
                              </div>
                            </button>
                          );
                        })}
                        <div className="mode-popover-footer">
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => {
                              setModeMenuOpen(false);
                              onOpenAllowlistSettings();
                            }}
                          >
                            Edit Allowlist rules ({allowlistCount}) →
                          </button>
                        </div>
                      </div>
                    )}

                    {modeInfoOpen && (
                      <div className="mode-popover mode-info-popover" role="dialog" aria-label="Approval mode guide">
                        <div className="mode-popover-header">
                          <strong>Per-chat Grantbound modes</strong>
                          <span className="badge">Powered by Grantbound</span>
                        </div>
                        <p className="mode-info-intro">
                          Each chat has its own Grantbound mode. Read-only tools run freely; Plan, Explore, and Debug keep writes gated.
                        </p>
                        <div className="mode-info-list">
                          {APPROVAL_MODES.map(m => (
                            <div key={m.id} className={`mode-info-item ${chatMode === m.id ? 'current' : ''}`}>
                              <div className="mode-info-item-head">
                                <span className={`mode-dot tone-${m.tone}`} />
                                <strong>{m.label}</strong>
                                {chatMode === m.id && <span className="badge allow">Current</span>}
                              </div>
                              <p>{m.description}</p>
                              <div className="mode-info-guard">{m.guardrailNote}</div>
                            </div>
                          ))}
                        </div>
                        <div className="mode-popover-footer">
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => {
                              setModeInfoOpen(false);
                              onOpenAllowlistSettings();
                            }}
                          >
                            Manage Allowlist &amp; Permissions →
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Per-Message Model Picker */}
                  <div className="mode-picker-wrap">
                    <button
                      type="button"
                      className={`mode-pill composer-picker-pill ${activeModel && !activeModel.configured ? 'tone-warn' : ''}`}
                      aria-label="Select model for this message"
                      aria-haspopup="menu"
                      aria-expanded={modelMenuOpen}
                      title={
                        activeModel
                          ? `Model for next message: ${activeModel.label} (${activeModel.provider}${activeModel.model ? ` · ${activeModel.model}` : ''})`
                          : 'Select AI model for this message'
                      }
                      onClick={() => {
                        setModelMenuOpen(v => !v);
                        setThinkingMenuOpen(false);
                        setModeMenuOpen(false);
                        setModeInfoOpen(false);
                      }}
                    >
                      <span className={`status-dot ${(activeModel ? activeModel.configured : modelConfigured) ? 'ok' : 'warn'}`} />
                      <span className="composer-picker-label">{activeModel?.label ?? modelLabel}</span>
                      <ChevronDownIcon size={12} />
                    </button>

                    {modelMenuOpen && (
                      <div className="mode-popover composer-model-popover" role="menu" aria-label="Choose model">
                        <div className="mode-popover-header">
                          <span>Model for next message</span>
                          <span className="badge">{models.length || 1} configured</span>
                        </div>
                        {models.length > 0 ? (
                          models.map(m => {
                            const active = activeModel?.id === m.id;
                            return (
                              <button
                                key={m.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={active}
                                className={`mode-option ${active ? 'active' : ''}`}
                                onClick={() => {
                                  setModelMenuOpen(false);
                                  onSelectModel?.(m.id);
                                }}
                              >
                                <div className="mode-option-icon" style={{ marginTop: 4 }}>
                                  <span className={`status-dot ${m.configured ? 'ok' : 'warn'}`} />
                                </div>
                                <div className="mode-option-body">
                                  <div className="mode-option-title">
                                    <strong>{m.label}</strong>
                                    {active && <span className="badge allow">Selected</span>}
                                    {m.isDefault && <span className="badge">Default</span>}
                                    {!m.configured && <span className="badge warn">Needs key</span>}
                                  </div>
                                  <div className="mode-option-desc mono">
                                    {m.provider}
                                    {m.model ? ` · ${m.model}` : ' · CLI default'}
                                    {m.defaultThinking ? ` · default ${m.defaultThinking}` : ''}
                                  </div>
                                </div>
                              </button>
                            );
                          })
                        ) : (
                          <div className="mode-option">
                            <div className="mode-option-body">
                              <div className="mode-option-title"><strong>{modelLabel}</strong></div>
                              <div className="mode-option-desc">Add multiple models in Settings to switch per message.</div>
                            </div>
                          </div>
                        )}
                        <div className="mode-popover-footer">
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => {
                              setModelMenuOpen(false);
                              onOpenModelSettings();
                            }}
                          >
                            Manage &amp; add models in Settings →
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Per-Message Thinking Level Picker */}
                  <div className="mode-picker-wrap">
                    <button
                      type="button"
                      className={`mode-pill ${selectedThinkingLevel !== 'default' && selectedThinkingLevel !== 'off' ? 'tone-info' : ''}`}
                      aria-label="Select thinking level for this message"
                      aria-haspopup="menu"
                      aria-expanded={thinkingMenuOpen}
                      title={`Thinking level: ${effectiveThinkingMeta.label} — ${effectiveThinkingMeta.description}`}
                      onClick={() => {
                        setThinkingMenuOpen(v => !v);
                        setModelMenuOpen(false);
                        setModeMenuOpen(false);
                        setModeInfoOpen(false);
                      }}
                    >
                      <SparklesIcon size={12} />
                      <span>Think: {effectiveThinkingMeta.shortLabel}</span>
                      <ChevronDownIcon size={12} />
                    </button>

                    {thinkingMenuOpen && (
                      <div className="mode-popover composer-thinking-popover" role="menu" aria-label="Choose thinking level">
                        <div className="mode-popover-header">
                          <span>Thinking level for next message</span>
                          <span className="badge">Per message</span>
                        </div>
                        {THINKING_LEVEL_OPTIONS.map(opt => {
                          const active = selectedThinkingLevel === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              className={`mode-option ${active ? 'active' : ''}`}
                              onClick={() => {
                                setThinkingMenuOpen(false);
                                onSelectThinkingLevel?.(opt.id);
                              }}
                            >
                              <div className="mode-option-body">
                                <div className="mode-option-title">
                                  <strong>{opt.label}</strong>
                                  {active && <span className="badge allow">Active</span>}
                                </div>
                                <div className="mode-option-desc">{opt.description}</div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {sessionId && onAskSideQuestion && (
                    <button
                      type="button"
                      className={`composer-subtle-link ${sideQOpen ? 'active' : ''}`}
                      onClick={() => {
                        setSideQOpen(v => !v);
                        setSideQCollapsed(false);
                      }}
                      title="Ask an ephemeral /btw side question without mutating chat history"
                    >
                      /btw
                    </button>
                  )}
                </div>

                <div className="composer-send-group">
                  <span className="composer-hint">
                    {isRunning ? 'Steer, queue, or Esc to stop' : 'Enter to send · / cmds · @ refs'}
                  </span>
                  <button
                    type="button"
                    className="mic-btn attach-btn"
                    title={`Attach files or PDFs (max ${MAX_PENDING_ATTACHMENTS}, ${formatBytes(MAX_ATTACHMENT_BYTES)} each)`}
                    aria-label="Attach files or PDFs"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <PaperclipIcon size={15} />
                  </button>
                  <button
                    type="button"
                    className={`mic-btn ${voiceState === 'recording' ? 'recording' : ''}`}
                    disabled={voiceState === 'transcribing'}
                    title={
                      voiceState === 'recording'
                        ? 'Stop & transcribe (Alt+M)'
                        : voiceConfigured
                          ? `Dictate with microphone (${voiceEngineLabel}) · Alt+M`
                          : 'Configure voice dictation in Settings'
                    }
                    aria-label={voiceState === 'recording' ? 'Stop and transcribe voice input' : 'Start voice dictation'}
                    onClick={() => {
                      if (voiceState === 'idle') void startDictation();
                      else if (voiceState === 'recording') void stopAndTranscribe();
                    }}
                  >
                    <MicIcon size={15} />
                  </button>
                  {isRunning && onSteerSession && prompt.trim() && (
                    <button
                      type="button"
                      className="btn secondary tiny"
                      disabled={steeringBusy}
                      onClick={() => void handleSteerClick()}
                      title="Soft mid-run steer: inject guidance into the running turn without cancelling it"
                    >
                      {steeringBusy ? 'Steering…' : 'Steer'}
                    </button>
                  )}
                  {isRunning && (
                    <button
                      type="button"
                      className="send-btn stop"
                      onClick={() => void onCancelRun()}
                      aria-label="Stop run"
                      title="Stop run (Esc)"
                    >
                      <StopIcon size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`send-btn ${isRunning ? 'queue' : ''}`}
                    disabled={!canSubmit}
                    onClick={() => void submit()}
                    aria-label={isRunning ? 'Queue message' : 'Send message'}
                    title={isRunning ? 'Queue message to run next (Enter)' : 'Send message (Enter)'}
                  >
                    <SendIcon size={15} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Resizable Tabbed Right Side Panel */}
        {rightTab !== 'none' && (
          <aside
            className="activity-drawer right-tabbed-panel"
            style={{ width: `${panelWidth}px`, minWidth: 320, maxWidth: '65vw', position: 'relative', display: 'flex', flexDirection: 'column' }}
            aria-label="Workspace tools panel"
          >
            {/* Left Drag Resize Handle */}
            <div
              className="panel-resize-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize side panel"
              onMouseDown={e => {
                e.preventDefault();
                resizingRef.current = { startX: e.clientX, startW: panelWidth };
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
              }}
              style={{
                position: 'absolute',
                left: -3,
                top: 0,
                bottom: 0,
                width: 6,
                cursor: 'col-resize',
                zIndex: 10,
              }}
            />

            {/* Unified Panel Header: scrollable tabs on left, pinned utility actions on right */}
            <div
              className="right-panel-header"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 8px',
                borderBottom: '1px solid var(--border)',
                flexShrink: 0,
              }}
            >
              <div
                className="right-panel-tabs"
                role="tablist"
                aria-label="Right side panel tabs"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  overflowX: 'auto',
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {panelTabs.map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={rightTab === tab.id}
                    className={`btn subtle tiny ${rightTab === tab.id ? 'active' : ''}`}
                    onClick={() => setRightTab(tab.id)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      whiteSpace: 'nowrap',
                      fontWeight: rightTab === tab.id ? 600 : 400,
                      background: rightTab === tab.id ? 'var(--accent-soft, rgba(201,100,66,0.16))' : undefined,
                      color: rightTab === tab.id ? 'var(--accent, inherit)' : undefined,
                    }}
                  >
                    {tab.live && <span className="tool-dot status-running pulse-dot" />}
                    <span>{tab.label}</span>
                    {tab.count !== undefined && (
                      <span className={`pill-count ${tab.live ? 'live' : ''}`}>{tab.count}</span>
                    )}
                  </button>
                ))}
              </div>
              <div
                className="right-panel-actions"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                  paddingLeft: 6,
                  borderLeft: '1px solid var(--border)',
                }}
              >
                {onToggleSplitView && (
                  <button
                    type="button"
                    className={`btn subtle tiny ${splitViewOpen ? 'active' : ''}`}
                    onClick={onToggleSplitView}
                    title="Toggle Split Chat View (Cmd+Shift+D)"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <SidebarIcon size={12} />
                    <span>Split</span>
                  </button>
                )}
                {sessionId && onExportAtif && (
                  <button
                    type="button"
                    className="btn subtle tiny"
                    disabled={exportingAtif}
                    onClick={async () => {
                      setExportingAtif(true);
                      try { await onExportAtif(); } finally { setExportingAtif(false); }
                    }}
                    title="Export session trajectory as ATIF JSON"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <DownloadIcon size={12} />
                    <span>{exportingAtif ? 'Exporting…' : 'ATIF'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn tiny"
                  aria-label="Close side panel"
                  title="Close panel"
                  onClick={() => setRightTab('none')}
                >
                  <XIcon size={13} />
                </button>
              </div>
            </div>

            {/* Tab Body */}
            <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              {rightTab === 'review' && (
                <ReviewDiffPane
                  status={gitStatus}
                  diffs={gitDiffs}
                  scope={gitDiffScope}
                  onChangeScope={s => onChangeGitDiffScope?.(s)}
                  branches={gitBranches}
                  worktrees={gitWorktrees}
                  activeWorktreePath={activeWorktreePath}
                  loading={gitLoading}
                  error={gitError}
                  onRefresh={() => onRefreshGit?.()}
                  onCheckoutBranch={onCheckoutBranch}
                  onStageFile={onStageFile}
                  onUnstageFile={onUnstageFile}
                  onDiscardFile={onDiscardFile}
                  onStageHunk={onStageHunk}
                  onCreateWorktree={onCreateWorktree}
                  onSelectSessionWorktree={onSelectSessionWorktree}
                  onMergeWorktree={onMergeWorktree}
                  onRemoveWorktree={onRemoveWorktree}
                  onCommit={onGitCommit}
                  onPush={onGitPush}
                  onCreatePr={onGitCreatePr}
                  onSendReviewComments={async (formattedPrompt: string, _comments: DiffInlineComment[]) => {
                    insertIntoComposer(formattedPrompt);
                  }}
                  onOpenFile={path => void handleOpenFile(path)}
                />
              )}

              {rightTab === 'files' && (
                <FileTreeEditor
                  tree={workspaceTree}
                  selectedPath={selectedFilePath}
                  fileContent={selectedFile}
                  diagnostics={diagnostics}
                  loadingTree={workspaceTreeLoading}
                  loadingFile={fileLoading}
                  saving={fileSaving}
                  error={filesError}
                  workspaceRoot={workspacePath}
                  onSelectFile={path => handleOpenFile(path)}
                  onSaveFile={onSaveWorkspaceFile ? handleSaveEditorFile : undefined}
                  onRefreshTree={onRefreshWorkspaceTree}
                  onAskAgentAboutFile={path => insertIntoComposer(`@file:${path}`)}
                  getRawFileUrl={(path, opts) => workspaceRawUrl(path, opts)}
                />
              )}

              {rightTab === 'terminal' && (
                <TerminalPane
                  terminals={terminals}
                  terminalBuffers={terminalBuffers}
                  activeTerminalId={activeTerminalId}
                  onSelectTerminal={onSelectTerminal}
                  onCreateTerminal={opts => onCreateTerminal?.(opts)}
                  onWriteTerminal={(id, data) => onWriteTerminal?.(id, data)}
                  onKillTerminal={id => onKillTerminal?.(id)}
                  onClearTerminal={onClearTerminal}
                  onResizeTerminal={onResizeTerminal}
                  backgroundTasks={backgroundTasks}
                  backgroundTaskOutputs={backgroundTaskOutputs}
                  onStartBgTask={opts => onStartBgTask?.(opts)}
                  onStopBgTask={id => onStopBgTask?.(id)}
                  onFetchBgTaskOutput={onFetchBgTaskOutput}
                  onRefreshBgTasks={onRefreshBgTasks}
                  onOpenPreview={(url, port) => {
                    onOpenPreviewUrl?.(url, port);
                    setRightTab('browser');
                  }}
                  worktrees={terminalWorktreeOptions}
                  defaultCwd={activeWorktreePath ?? workspacePath}
                />
              )}

              {rightTab === 'browser' && (
                <BrowserPreviewPane
                  browserState={browserState}
                  previewTargets={previewTargets}
                  mode={browserPreviewMode}
                  onModeChange={onBrowserPreviewModeChange}
                  previewUrl={browserPreviewUrl}
                  onNavigate={url => onBrowserNavigate?.(url)}
                  onScreenshot={() => onBrowserScreenshot?.()}
                  onClickBrowser={target => onBrowserClick?.(target)}
                  onTypeBrowser={(sel, text) => onBrowserType?.(sel, text)}
                  onSetHumanControl={active => onBrowserSetHumanControl?.(active)}
                  onRefreshPorts={() => onRefreshPreviewPorts?.()}
                  onSendErrorsToAgent={(promptText: string, _errors: BrowserConsoleLogDto[]) => {
                    insertIntoComposer(promptText);
                  }}
                  onOpenTerminalTasks={() => setRightTab('terminal')}
                />
              )}

              {rightTab === 'plan' && (
                <PlanStepsPane
                  plan={sessionPlan}
                  stepsState={sessionSteps}
                  swarmMessages={swarmMessages}
                  swarmTasks={swarmTasks}
                  onSavePlan={onSaveSessionPlan}
                  onApprovePlan={onApproveSessionPlan}
                  onAddPlanComment={onAddPlanComment}
                  onResolvePlanComment={onResolvePlanComment}
                  onSendCommentsToAgent={(comments: PlanComment[]) => {
                    const summary = comments
                      .map(c => `- Line ${c.lineStart}${c.lineEnd > c.lineStart ? `-${c.lineEnd}` : ''}${c.quote ? ` ("${c.quote}")` : ''}: ${c.body}`)
                      .join('\n');
                    insertIntoComposer(`Please update the plan to address these review comments:\n${summary}`);
                  }}
                  onPostSwarmMessage={onPostSwarmMessage}
                  onRefreshSwarm={onRefreshSwarm}
                />
              )}

              {rightTab === 'subagents' && (
                <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  <div className="drawer-toolbar" style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 8, borderBottom: '1px solid var(--border)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong>Subagents ({activeDrawerSubagents.length})</strong>
                        {runningSubagentCount > 0 && <span className="badge allow">{runningSubagentCount} running</span>}
                      </div>
                      <button
                        type="button"
                        className="btn primary tiny"
                        onClick={() => setLaunchFormOpen(v => !v)}
                      >
                        <PlusIcon size={11} /> Launch Subagent
                      </button>
                    </div>

                    {launchFormOpen && (
                      <form
                        onSubmit={e => void handleLaunchSubagent(e)}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                          padding: 10,
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          background: 'var(--surface-alt)',
                        }}
                      >
                        <input
                          value={launchName}
                          onChange={e => setLaunchName(e.target.value)}
                          placeholder="Name (optional, e.g. reviewer)"
                          style={{ fontSize: 12 }}
                          disabled={launchBusy}
                        />
                        <textarea
                          rows={2}
                          value={launchGoal}
                          onChange={e => setLaunchGoal(e.target.value)}
                          placeholder="Goal for this subagent…"
                          style={{ fontSize: 12, fontFamily: 'inherit' }}
                          disabled={launchBusy}
                          required
                        />
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <select
                            value={launchModel}
                            onChange={e => setLaunchModel(e.target.value)}
                            style={{ fontSize: 12, flex: 1 }}
                            disabled={launchBusy}
                          >
                            <option value="">Default model ({modelLabel})</option>
                            {models.map(m => (
                              <option key={m.id} value={m.model || m.id}>{m.label}</option>
                            ))}
                          </select>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={launchWorktree}
                              onChange={e => setLaunchWorktree(e.target.checked)}
                              disabled={launchBusy}
                            />
                            Isolated worktree
                          </label>
                        </div>
                        {launchError && <div className="inline-error">{launchError}</div>}
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                          <button type="button" className="btn subtle tiny" onClick={() => setLaunchFormOpen(false)} disabled={launchBusy}>
                            Cancel
                          </button>
                          <button type="submit" className="btn primary tiny" disabled={launchBusy || !launchGoal.trim()}>
                            {launchBusy ? 'Launching…' : 'Launch'}
                          </button>
                        </div>
                      </form>
                    )}

                    {sessionId && (
                      <div className="segmented-control" role="tablist" aria-label="Subagents scope">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={subagentScope === 'session'}
                          className={subagentScope === 'session' ? 'active' : ''}
                          onClick={() => setSubagentScope('session')}
                        >
                          This chat ({sessionSubagentRuns.length})
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={subagentScope === 'all'}
                          className={subagentScope === 'all' ? 'active' : ''}
                          onClick={() => setSubagentScope('all')}
                        >
                          All workspace ({subagentRuns.length})
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="drawer-scroll">
                    {activeDrawerSubagents.length === 0 ? (
                      <div className="sidebar-empty">
                        No subagents have run yet. Launch one above or ask the agent to delegate work in parallel.
                      </div>
                    ) : (
                      <>
                        {/* Hierarchy / Run Picker */}
                        <div className="subagent-run-tabs" role="tablist" aria-label="Subagent runs" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                          {(hierarchyRows && subagentScope === 'session' ? hierarchyRows : activeDrawerSubagents.map(run => ({ run, depth: run.parentRunId ? 1 : 0 }))).map(({ run, depth }) => {
                            const selected = activeSubagentRun?.runId === run.runId;
                            const dotClass = run.status === 'running'
                              ? 'status-running'
                              : run.status === 'completed'
                                ? 'status-succeeded'
                                : 'status-failed';
                            return (
                              <button
                                key={run.runId}
                                type="button"
                                role="tab"
                                aria-selected={selected}
                                className={`subagent-run-tab ${selected ? 'active' : ''}`}
                                style={{ paddingLeft: 10 + depth * 14, justifyContent: 'flex-start' }}
                                onClick={() => setSelectedSubagentRunId(run.runId)}
                              >
                                {depth > 0 && <span style={{ opacity: 0.5, fontSize: 11 }}>↳</span>}
                                <span className={`tool-dot ${dotClass}`} />
                                <span className="subagent-run-tab-name">{run.displayName || run.name}</span>
                                {run.worktreePath && <span className="badge info" style={{ fontSize: 10 }}>wt</span>}
                                {run.background && <span className="subagent-run-tab-bg">bg</span>}
                              </button>
                            );
                          })}
                        </div>

                        {activeSubagentRun && (
                          <div className="subagent-inspector-body">
                            <div className="subagent-inspector-head">
                              <div>
                                <div className="subagent-inspector-name">
                                  {activeSubagentRun.displayName || activeSubagentRun.name}
                                </div>
                                <div className="subagent-inspector-meta">
                                  <span>{activeSubagentRun.background ? 'Background' : 'Inline'}</span>
                                  <span>·</span>
                                  <span>{activeSubagentRun.turns} turn{activeSubagentRun.turns === 1 ? '' : 's'}</span>
                                  {activeSubagentRun.model && (
                                    <>
                                      <span>·</span>
                                      <span className="mono">{activeSubagentRun.model}</span>
                                    </>
                                  )}
                                  <span>·</span>
                                  <span>{formatRelativeTime(activeSubagentRun.startedAt)}</span>
                                </div>
                              </div>
                              <span
                                className={`badge ${
                                  activeSubagentRun.status === 'completed'
                                    ? 'allow'
                                    : activeSubagentRun.status === 'running'
                                      ? 'warn'
                                      : 'danger'
                                }`}
                              >
                                {activeSubagentRun.status}
                              </span>
                            </div>

                            {/* Overview vs Full Child Transcript toggle */}
                            <div className="segmented-control" role="tablist" aria-label="Subagent detail view">
                              <button
                                type="button"
                                role="tab"
                                aria-selected={subagentViewMode === 'overview'}
                                className={subagentViewMode === 'overview' ? 'active' : ''}
                                onClick={() => setSubagentViewMode('overview')}
                              >
                                Overview &amp; Logs
                              </button>
                              <button
                                type="button"
                                role="tab"
                                aria-selected={subagentViewMode === 'transcript'}
                                className={subagentViewMode === 'transcript' ? 'active' : ''}
                                onClick={() => {
                                  setSubagentViewMode('transcript');
                                  void loadSubagentTranscript(activeSubagentRun.runId);
                                }}
                              >
                                Full Transcript
                              </button>
                            </div>

                            {/* Live Steer / Message Subagent Form */}
                            <form
                              onSubmit={e => void handleSteerSubagent(e)}
                              style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                            >
                              <div style={{ display: 'flex', gap: 6 }}>
                                <input
                                  value={subagentSteerDraft}
                                  onChange={e => setSubagentSteerDraft(e.target.value)}
                                  placeholder={
                                    activeSubagentRun.status === 'running'
                                      ? 'Steer this running subagent…'
                                      : 'Send follow-up to resume subagent…'
                                  }
                                  style={{ flex: 1, fontSize: 12 }}
                                  disabled={subagentSteerBusy}
                                />
                                <button
                                  type="submit"
                                  className="btn primary tiny"
                                  disabled={subagentSteerBusy || !subagentSteerDraft.trim()}
                                >
                                  {subagentSteerBusy ? '…' : activeSubagentRun.status === 'running' ? 'Steer' : 'Resume'}
                                </button>
                              </div>
                              {subagentSteerMsg && <span className="muted-tiny">{subagentSteerMsg}</span>}
                            </form>

                            {activeSubagentRun.status === 'running' && onCancelSubagentRun && (
                              <button
                                type="button"
                                className="btn danger-outline full-w"
                                disabled={cancellingSubagentId === activeSubagentRun.runId}
                                onClick={() => void handleStopSubagent(activeSubagentRun.runId)}
                              >
                                <StopIcon size={12} />{' '}
                                {cancellingSubagentId === activeSubagentRun.runId ? 'Stopping subagent…' : 'Stop subagent'}
                              </button>
                            )}

                            {subagentViewMode === 'transcript' ? (
                              <div className="subagent-section">
                                <div className="subagent-section-head">
                                  <span className="subagent-section-label">
                                    Child Session Transcript {subagentTranscript?.childSessionId ? `(${subagentTranscript.childSessionId.slice(0, 12)})` : ''}
                                  </span>
                                  <button
                                    type="button"
                                    className="btn subtle tiny"
                                    onClick={() => void loadSubagentTranscript(activeSubagentRun.runId)}
                                    disabled={transcriptLoading}
                                  >
                                    <RefreshIcon size={11} /> Refresh
                                  </button>
                                </div>
                                {transcriptLoading ? (
                                  <div className="sidebar-empty">Loading full transcript…</div>
                                ) : transcriptError ? (
                                  <div className="inline-error">{transcriptError}</div>
                                ) : transcriptFeed.length === 0 ? (
                                  <div className="sidebar-empty">No persisted child transcript events yet.</div>
                                ) : (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                    {transcriptFeed.map(ev => (
                                      <div
                                        key={ev.id}
                                        style={{
                                          padding: '8px 10px',
                                          borderRadius: 8,
                                          border: '1px solid var(--border-soft)',
                                          background: ev.kind === 'user' ? 'var(--surface-alt)' : 'var(--bg)',
                                          fontSize: 12,
                                        }}
                                      >
                                        <div style={{ fontWeight: 600, fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                                          {ev.kind === 'user' ? 'Prompt' : ev.kind === 'tool' ? `Tool · ${ev.toolName}` : 'Assistant'}
                                        </div>
                                        {ev.kind === 'tool' ? (
                                          <div className="mono" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                            {ev.text}
                                            {ev.toolOutput && `\n${ev.toolOutput.slice(0, 600)}`}
                                          </div>
                                        ) : (
                                          <MarkdownContent
                                            text={ev.text}
                                            onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
                                          />
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <>
                                <div className="subagent-section">
                                  <div className="subagent-section-label">Goal</div>
                                  <div className="subagent-goal-text">{activeSubagentRun.goal}</div>
                                </div>

                                {activeSubagentRun.worktreePath && (
                                  <div className="subagent-section">
                                    <div className="subagent-section-label">Isolated Worktree</div>
                                    <code className="mono" style={{ fontSize: 11 }}>{activeSubagentRun.worktreePath}</code>
                                  </div>
                                )}

                                <div className="subagent-section">
                                  <div className="subagent-section-head">
                                    <span className="subagent-section-label">Grantbound Permissions ({activeSubagentRun.allow.length})</span>
                                    <span className="muted-tiny">
                                      {activeSubagentRun.status === 'running' ? 'Attenuated active' : 'Revoked on exit'}
                                    </span>
                                  </div>
                                  <div className="subagent-cap-list">
                                    {activeSubagentRun.allow.map(capId => (
                                      <span key={capId} className={`cap-pill risk-${capabilityRiskTone(capId)}`} title={capId}>
                                        {capId}
                                      </span>
                                    ))}
                                  </div>
                                  {activeSubagentRun.provenance.includes('untrusted_external') && (
                                    <div className="subagent-guardrail-note">
                                      <ShieldIcon size={12} /> Priority-50 external-input guardrail active (untrusted external data read).
                                    </div>
                                  )}
                                </div>

                                {activeSubagentRun.usage && (activeSubagentRun.usage.inputTokens > 0 || activeSubagentRun.usage.outputTokens > 0) && (
                                  <div className="subagent-inspector-meta mono">
                                    Tokens: {formatTokenCount(activeSubagentRun.usage.inputTokens)} in · {formatTokenCount(activeSubagentRun.usage.outputTokens)} out
                                  </div>
                                )}

                                {activeSubagentRun.error && (
                                  <div className="alert-error" style={{ fontSize: 12 }}>
                                    {activeSubagentRun.error}
                                  </div>
                                )}

                                {activeSubagentRun.text && (
                                  <div className="subagent-section">
                                    <div className="subagent-section-label">Output</div>
                                    <div className="subagent-output-box">
                                      <MarkdownContent
                                        text={activeSubagentRun.text}
                                        onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
                                      />
                                    </div>
                                  </div>
                                )}

                                <div className="subagent-section">
                                  <div className="subagent-section-label">Activity Log ({activeSubagentRun.logs.length})</div>
                                  <div className="subagent-log-list">
                                    {activeSubagentRun.logs.map((entry, idx) => (
                                      <div key={`${entry.at}-${idx}`} className={`subagent-log-row kind-${entry.kind}`}>
                                        <span className="subagent-log-time">
                                          {new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                                        </span>
                                        <span className="subagent-log-text">{entry.summary}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {rightTab === 'activity' && (
                <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  <div className="drawer-toolbar" style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 8, borderBottom: '1px solid var(--border)' }}>
                    {sessionId && (
                      <div className="segmented-control" role="tablist" aria-label="Activity scope">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activityScope === 'session'}
                          className={activityScope === 'session' ? 'active' : ''}
                          onClick={() => setActivityScope('session')}
                        >
                          This chat ({effectiveSessionReceipts.length})
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activityScope === 'all'}
                          className={activityScope === 'all' ? 'active' : ''}
                          onClick={() => setActivityScope('all')}
                        >
                          All workspace ({receipts.length})
                        </button>
                      </div>
                    )}
                    {sessionId && onReverseSession && reversibleSessionCount > 0 && (
                      <button
                        type="button"
                        className="btn danger-outline full-w"
                        disabled={undoingSession || Boolean(undoingReceiptId)}
                        title="Atomically undo all file edits made in this chat in reverse order"
                        onClick={() => void handleUndoSessionClick()}
                      >
                        <UndoIcon size={12} />{' '}
                        {undoingSession
                          ? 'Undoing chat edits…'
                          : `Undo all ${reversibleSessionCount} edit${reversibleSessionCount === 1 ? '' : 's'} in chat`}
                      </button>
                    )}
                  </div>
                  <div className="drawer-scroll">
                    {activeDrawerReceipts.length === 0 ? (
                      <div className="sidebar-empty">
                        {sessionId && activityScope === 'session'
                          ? 'No tool executions recorded in this chat yet. Switch to "All workspace" to inspect earlier sessions.'
                          : 'No tool executions recorded yet. Every action leaves a signed Grantbound receipt here, and file edits can be undone with one click.'}
                      </div>
                    ) : (
                      activeDrawerReceipts.slice(0, 40).map(rec => {
                        const busy = undoingReceiptId === rec.id;
                        const canUndo = Boolean(rec.reversibleBy && rec.status === 'succeeded' && !rec.reversedAt);
                        return (
                          <div key={rec.id} className="activity-item">
                            <div className="activity-item-head">
                              <strong>{formatCapabilityLabel(rec.capability)}</strong>
                              <div className="row-actions">
                                {rec.reversedAt && <span className="badge">reversed</span>}
                                <span className={`badge ${rec.status === 'succeeded' ? 'allow' : 'danger'}`}>{rec.status}</span>
                              </div>
                            </div>
                            <div className="activity-item-meta">
                              <span>{rec.decision.reasonCode}</span>
                              <span>·</span>
                              <span>{formatRelativeTime(rec.createdAt)}</span>
                            </div>
                            {canUndo && (
                              <button
                                type="button"
                                className="btn subtle full-w"
                                disabled={Boolean(undoingReceiptId) || undoingSession}
                                onClick={() => void handleUndoReceipt(rec.id)}
                              >
                                <UndoIcon size={12} /> {busy ? 'Undoing…' : 'Undo change'}
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
