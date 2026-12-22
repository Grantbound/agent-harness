import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  apiFetch,
  attachmentRawUrl,
  extractThinkBlocks,
  formatBytes,
  formatCapabilityLabel,
  formatRelativeTime,
  formatTokenCount,
  groupFeedItems,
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
  type ConfiguredModelDto,
  type FeedItem,
  type MessageAttachmentDto,
  type PendingApproval,
  type PreparedActionDto,
  type QueuedMessageDto,
  type ReceiptDto,
  type SessionReverseResultDto,
  type SubagentRunDto,
  type ThinkingLevel,
  type TokenUsageDto,
  type VoiceConfigDto,
  type WorkspaceFileContentDto,
  type WorkspaceFileEntryDto,
} from '../types';
import {
  ActivityIcon,
  CheckIcon,
  CheckListIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  GrantboundLogo,
  InfoIcon,
  MicIcon,
  PaperclipIcon,
  SendIcon,
  ShieldIcon,
  SparklesIcon,
  StopIcon,
  TerminalIcon,
  UndoIcon,
  XIcon,
  ZapIcon,
} from './Icons';
import { DiffPreview, MarkdownContent } from './Markdown';

interface ChatViewProps {
  workspaceName: string;
  workspacePath?: string;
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
  views: AgentViewDto[];
  humanView: AuthorizedViewDto | null;
  receipts: ReceiptDto[];
  sessionReceipts?: ReceiptDto[];
  sessionUsage?: TokenUsageDto;
  queuedMessages?: QueuedMessageDto[];
  subagentRuns?: SubagentRunDto[];
  initialRightDrawer?: 'none' | 'activity' | 'files' | 'subagents';
  onSendPrompt: (
    prompt: string,
    options?: {
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      attachments?: MessageAttachmentDto[];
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
  previewUrl?: string;
  uploading: boolean;
  uploaded?: MessageAttachmentDto;
  error?: string;
}

function isMarkdownFile(file: WorkspaceFileContentDto): boolean {
  return file.kind === 'markdown' || /\.(md|markdown|mdx)$/i.test(file.path);
}

function isDelimitedTableFile(file: WorkspaceFileContentDto): boolean {
  return file.kind === 'csv' || /\.(csv|tsv)$/i.test(file.path);
}

function parseDelimitedTable(
  content: string,
  delimiter: string,
  maxRows = 120,
): { headers: string[]; rows: string[][]; truncated: boolean } {
  const allRows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"' && content[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && content[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some(v => v.length > 0)) {
        allRows.push(row);
        if (allRows.length > maxRows + 1) {
          truncated = true;
          break;
        }
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    if (row.some(v => v.length > 0)) allRows.push(row);
  }
  const headers = allRows[0] ?? [];
  const rows = allRows.slice(1, maxRows + 1);
  return { headers, rows, truncated: truncated || allRows.length > maxRows + 1 };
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
  const isEdit = capId === 'workspace.edit' && typeof inputObj.oldString === 'string' && typeof inputObj.newString === 'string';
  const isWrite = capId === 'workspace.write' && typeof inputObj.content === 'string';

  const [cmdPrefix, setCmdPrefix] = useState(() => (isBash ? suggestCommandPrefix(rawCommand) : ''));
  const [pathPrefix, setPathPrefix] = useState(() => (supportsPathPrefix ? suggestPathPrefix(rawPath) : ''));
  const [showFullWrite, setShowFullWrite] = useState(false);
  const [resolving, setResolving] = useState(false);
  const writeContent = isWrite ? String(inputObj.content) : '';
  const writeBytes = isWrite ? new TextEncoder().encode(writeContent).length : 0;
  const writeTruncated = isWrite && !showFullWrite && writeContent.length > 1200;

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
        </div>
        <div className="approval-badges">
          <span className={`risk-pill risk-${approval.preview.risk}`}>{approval.preview.risk} risk</span>
          {approval.preview.sideEffects.map(se => (
            <span key={se} className="badge">{se.replace(/_/g, ' ')}</span>
          ))}
        </div>
      </div>

      {isBash ? (
        <div className="terminal-preview">
          <div className="terminal-preview-bar"><TerminalIcon size={12} /> Shell command ({new TextEncoder().encode(rawCommand).length} bytes)</div>
          <pre className="code"><code>$ {rawCommand}</code></pre>
        </div>
      ) : isEdit ? (
        <DiffPreview path={rawPath} oldString={String(inputObj.oldString)} newString={String(inputObj.newString)} />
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

      {isBash && (
        <label className="approval-prefix-row">
          <span>Command prefix for &ldquo;Always allow&rdquo;:</span>
          <input
            value={cmdPrefix}
            onChange={e => setCmdPrefix(e.target.value)}
            placeholder="Command prefix (blank = any command)"
            disabled={resolving}
          />
        </label>
      )}

      {supportsPathPrefix && (
        <label className="approval-prefix-row">
          <span>Path prefix for &ldquo;Always allow&rdquo;:</span>
          <input
            value={pathPrefix}
            onChange={e => setPathPrefix(e.target.value)}
            placeholder="Path prefix e.g. src/ (blank = any path)"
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
          disabled={resolving}
          title="Allows matching actions for the rest of this chat only"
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
          disabled={resolving}
          title="Saves an editable Allowlist rule for this workspace"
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
              </span>
              <span className="subagent-link-sub">
                {subagentStatusText(status, isBackground, turns)}
                {matched?.activeTool && status === 'running' ? ` · ${matched.activeTool}` : ''}
              </span>
            </span>
            <span className="subagent-link-cta">View in sidebar →</span>
          </button>
        );
      })}
    </div>
  );
});

const AssistantFeedBubble = React.memo(function AssistantFeedBubble({
  item,
  onOpenFile,
}: {
  item: FeedItem;
  onOpenFile?: (filePath: string) => void;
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
      </div>
    </div>
  );
});

export function ChatView({
  workspaceName,
  workspacePath,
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
  views,
  humanView,
  receipts,
  sessionReceipts,
  sessionUsage,
  queuedMessages = [],
  subagentRuns = [],
  initialRightDrawer = 'none',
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
  onListWorkspaceFiles,
  onReadWorkspaceFile,
  onOpenMobileSidebar,
  onOpenAllowlistSettings,
  onOpenModelSettings,
  onOpenVoiceSettings,
}: ChatViewProps) {
  const [prompt, setPrompt] = useState('');
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [modeInfoOpen, setModeInfoOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [rightDrawer, setRightDrawer] = useState<'none' | 'activity' | 'files' | 'subagents'>(initialRightDrawer);
  const [activityScope, setActivityScope] = useState<'session' | 'all'>('session');
  const [subagentScope, setSubagentScope] = useState<'session' | 'all'>('session');
  const [selectedSubagentRunId, setSelectedSubagentRunId] = useState<string | null>(null);
  const [cancellingSubagentId, setCancellingSubagentId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(sessionTitle);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [undoingReceiptId, setUndoingReceiptId] = useState<string | null>(null);
  const undoingReceiptIdRef = useRef<string | null>(null);
  undoingReceiptIdRef.current = undoingReceiptId;
  const [undoingSession, setUndoingSession] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  // Workspace Files / Artifact Drawer state
  const [filesDir, setFilesDir] = useState('');
  const [fileEntries, setFileEntries] = useState<WorkspaceFileEntryDto[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<WorkspaceFileContentDto | null>(null);
  const [fileViewMode, setFileViewMode] = useState<'rendered' | 'raw'>('rendered');
  const [fileCopied, setFileCopied] = useState(false);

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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const revokePreviewUrl = (url?: string) => {
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  };

  useEffect(() => {
    setTitleDraft(sessionTitle);
  }, [sessionTitle]);

  const fileDirReqSeqRef = useRef(0);
  const fileReadReqSeqRef = useRef(0);

  // Reset file browser and pending attachments when workspace changes (keyed by full path so two projects with same basename still reset)
  const workspaceKey = workspacePath || workspaceName;
  useEffect(() => {
    fileDirReqSeqRef.current += 1;
    fileReadReqSeqRef.current += 1;
    setFilesDir('');
    setSelectedFile(null);
    setFileEntries([]);
    setFilesError(null);
    setFileLoading(false);
    setAttachError(null);
    for (const att of pendingAttachmentsRef.current) {
      revokePreviewUrl(att.previewUrl);
    }
    setPendingAttachments([]);
  }, [workspaceKey]);

  const loadFilesDir = useCallback(async (dir: string) => {
    if (!onListWorkspaceFiles) return;
    const seq = ++fileDirReqSeqRef.current;
    setFilesLoading(true);
    setFilesError(null);
    try {
      const res = await onListWorkspaceFiles(dir);
      if (seq !== fileDirReqSeqRef.current) return;
      setFilesDir(res.dir);
      setFileEntries(res.entries);
    } catch (err) {
      if (seq !== fileDirReqSeqRef.current) return;
      setFilesError(err instanceof Error ? err.message : 'Unable to list workspace files');
    } finally {
      if (seq === fileDirReqSeqRef.current) {
        setFilesLoading(false);
      }
    }
  }, [onListWorkspaceFiles]);

  useEffect(() => {
    if (rightDrawer === 'files' && onListWorkspaceFiles) {
      void loadFilesDir(filesDir);
    }
  }, [rightDrawer, filesDir, loadFilesDir, onListWorkspaceFiles]);

  const handleOpenFile = useCallback(async (relPath: string, options?: { resolveBasename?: boolean }) => {
    if (!onReadWorkspaceFile) return;
    const seq = ++fileReadReqSeqRef.current;
    setRightDrawer('files');
    setFileLoading(true);
    setFilesError(null);
    setFileCopied(false);
    try {
      const file = await onReadWorkspaceFile(relPath, options);
      if (seq !== fileReadReqSeqRef.current) return;
      setSelectedFile(file);
      setFileViewMode('rendered');
      const slash = file.path.lastIndexOf('/');
      setFilesDir(slash > 0 ? file.path.slice(0, slash) : '');
    } catch (err) {
      if (seq !== fileReadReqSeqRef.current) return;
      setSelectedFile(null);
      setFilesError(err instanceof Error ? err.message : `Unable to open "${relPath}"`);
    } finally {
      if (seq === fileReadReqSeqRef.current) {
        setFileLoading(false);
      }
    }
  }, [onReadWorkspaceFile]);

  const handleOpenFileFromMessage = useCallback((relPath: string) => {
    void handleOpenFile(relPath, { resolveBasename: true });
  }, [handleOpenFile]);

  const handleOpenAttachmentInViewer = (att: MessageAttachmentDto) => {
    if (att.workspacePath && onReadWorkspaceFile) {
      void handleOpenFile(att.workspacePath, { resolveBasename: false });
      return;
    }
    window.open(attachmentRawUrl(att.id), '_blank', 'noopener,noreferrer');
  };

  const handleCopyFileContent = () => {
    if (!selectedFile || selectedFile.isBinary) return;
    const markCopied = () => {
      setFileCopied(true);
      window.setTimeout(() => setFileCopied(false), 1500);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(selectedFile.content).then(markCopied, () => {});
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = selectedFile.content;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      markCopied();
    } catch {
      // ignore clipboard error in restricted environments
    }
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
      const mimeType = file.type || 'application/octet-stream';
      const kind = inferLocalKind(mimeType, file.name);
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
          previewUrl,
          uploading: true,
        },
      });
    }

    if (errors.length > 0) {
      setAttachError(errors.join(' '));
    }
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
      if (!hasPlainText) {
        e.preventDefault();
      }
      void handleFilesSelected(files);
    }
  };

  // Smart auto-scroll: stick to bottom only when user is already near bottom
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= 80;
    stickToBottomRef.current = isNearBottom;
    if (isNearBottom) {
      setShowJumpToLatest(false);
    }
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
  };

  useEffect(() => {
    if (stickToBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      setShowJumpToLatest(false);
    } else if (scrollRef.current && (feed.length > 0 || streamingText)) {
      const distanceFromBottom = scrollRef.current.scrollHeight - scrollRef.current.scrollTop - scrollRef.current.clientHeight;
      if (distanceFromBottom > 80) {
        setShowJumpToLatest(true);
      }
    }
  }, [feed.length, streamingText, approvals.length]);

  // Snap to bottom when switching sessions
  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [sessionId]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (modeRef.current && !modeRef.current.contains(e.target as Node)) {
        setModeMenuOpen(false);
        setModeInfoOpen(false);
        setModelMenuOpen(false);
        setThinkingMenuOpen(false);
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

  const handleTextareaChange = (val: string) => {
    setPrompt(val);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 200)}px`;
    }
  };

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

  const sendSafe = async (
    text: string,
    restoreOnFailure = false,
    attachments?: MessageAttachmentDto[],
    pendingRestore?: PendingAttachment[],
  ) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onSendPrompt(text, {
        ...(activeModel?.id ? { modelId: activeModel.id } : {}),
        thinkingLevel: selectedThinkingLevel,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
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
      if (!res.ok) {
        throw new Error(data.error ?? `Transcription failed (${res.status})`);
      }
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

  // Global Alt+M and Escape shortcuts so voice/cancel work even when textarea is not focused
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
        // Only cancel run if not typing inside an inline rename/modal input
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
    const pendingSnapshot = pendingAttachments;
    const attached = readyAttachments;
    setPrompt('');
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
  const sessionApprovals = sessionId
    ? approvals.filter(a => a.sessionId === sessionId)
    : [];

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
  const handleOpenSubagentSidebar = useCallback((runId?: string) => {
    setRightDrawer('subagents');
    if (runId) {
      setSelectedSubagentRunId(runId);
      if (sessionId && !sessionSubagentRuns.some(r => r.runId === runId)) {
        setSubagentScope('all');
      }
    }
  }, [sessionId, sessionSubagentRuns]);
  const handleStopSubagent = useCallback(async (runId: string) => {
    if (!onCancelSubagentRun || cancellingSubagentId) return;
    setCancellingSubagentId(runId);
    try {
      await onCancelSubagentRun(runId);
    } finally {
      setCancellingSubagentId(null);
    }
  }, [onCancelSubagentRun, cancellingSubagentId]);

  const feedSegments = useMemo(() => groupFeedItems(feed), [feed]);

  const reversibleSessionCount = effectiveSessionReceipts.filter(
    r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt,
  ).length;
  const usageTotal = sessionUsage ? sessionUsage.inputTokens + sessionUsage.outputTokens : 0;
  const cachePct = sessionUsage && sessionUsage.inputTokens > 0 && sessionUsage.cachedTokens > 0
    ? Math.round((sessionUsage.cachedTokens / sessionUsage.inputTokens) * 100)
    : 0;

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
    && views.length === 0
    && queuedMessages.length === 0;

  return (
    <div className="chat-stage">
      {/* Minimal Clean Top Header */}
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
        </div>

        <div className="chat-header-right">
          {usageTotal > 0 && sessionUsage && (
            <span
              className="header-pill mono"
              title={`Tokens this chat: ${sessionUsage.inputTokens.toLocaleString()} input, ${sessionUsage.outputTokens.toLocaleString()} output${sessionUsage.cachedTokens ? `, ${sessionUsage.cachedTokens.toLocaleString()} cached (${cachePct}%)` : ''}`}
            >
              <span>
                {formatTokenCount(sessionUsage.inputTokens)} in · {formatTokenCount(sessionUsage.outputTokens)} out
                {cachePct > 0 ? ` · ${cachePct}% cache` : ''}
              </span>
            </span>
          )}

          <button
            type="button"
            className={`header-pill ${modelConfigured ? '' : 'warn'}`}
            onClick={onOpenModelSettings}
            title={modelConfigured ? 'Model settings' : 'Configure your API key to start chatting'}
          >
            <span className={`status-dot ${modelConfigured ? 'ok' : 'warn'}`} />
            <span>{modelConfigured ? modelLabel : 'Configure Model'}</span>
          </button>

          {onListWorkspaceFiles && (
            <button
              type="button"
              className={`header-pill ${rightDrawer === 'files' ? 'active' : ''}`}
              onClick={() => setRightDrawer(d => (d === 'files' ? 'none' : 'files'))}
              title="Browse workspace files & artifacts (read-only)"
            >
              <FolderIcon size={14} />
              <span>Files</span>
            </button>
          )}

          <button
            type="button"
            className={`header-pill ${rightDrawer === 'subagents' ? 'active' : ''} ${runningSubagentCount > 0 ? 'subagents-live' : ''}`}
            onClick={() => setRightDrawer(d => (d === 'subagents' ? 'none' : 'subagents'))}
            title="Inspect background & recent subagents"
          >
            {runningSubagentCount > 0 ? <span className="tool-dot status-running pulse-dot" /> : <SparklesIcon size={14} />}
            <span>Subagents</span>
            {(runningSubagentCount > 0 || sessionSubagentRuns.length > 0 || subagentRuns.length > 0) && (
              <span className={`pill-count ${runningSubagentCount > 0 ? 'live' : ''}`}>
                {runningSubagentCount > 0
                  ? `${runningSubagentCount} active`
                  : (sessionId ? sessionSubagentRuns.length : subagentRuns.length)}
              </span>
            )}
          </button>

          <button
            type="button"
            className={`header-pill ${rightDrawer === 'activity' ? 'active' : ''}`}
            onClick={() => setRightDrawer(d => (d === 'activity' ? 'none' : 'activity'))}
            title="Toggle recent tool activity & undo history"
          >
            <ActivityIcon size={14} />
            <span>Activity</span>
            {(sessionId ? effectiveSessionReceipts.length : receipts.length) > 0 && (
              <span className="pill-count">{sessionId ? effectiveSessionReceipts.length : receipts.length}</span>
            )}
          </button>
        </div>
      </header>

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
                      return (
                        <div key={item.id} className="bubble-row user">
                          <div className="bubble user">
                            {item.attachments && item.attachments.length > 0 && (
                              <div className="user-attachments">
                                {item.attachments.map(att =>
                                  att.kind === 'image' ? (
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
                                      <span className="user-att-name">{att.name}</span>
                                      <span className="user-att-size">{formatBytes(att.sizeBytes)}</span>
                                    </button>
                                  ),
                                )}
                              </div>
                            )}
                            {item.text && <div className="user-bubble-text">{item.text}</div>}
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
                        onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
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

          {/* Floating Composer with Per-Chat Mode Picker + Attachments + Live Queue + Voice Dictation */}
          <div className="composer-wrap">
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
                                try {
                                  await onSendQueuedNow(q.id);
                                } finally {
                                  setQueueBusyId(null);
                                }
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
                                try {
                                  await onRemoveQueuedMessage(q.id);
                                } finally {
                                  setQueueBusyId(null);
                                }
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
                style={{ display: 'none' }}
                aria-label="Attach files"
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
                        <span className="composer-att-name">{att.name}</span>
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
                onChange={e => handleTextareaChange(e.target.value)}
                onPaste={handleComposerPaste}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
                placeholder={
                  isRunning
                    ? 'Queue a follow-up message while Grantbound is working…'
                    : `Ask Grantbound to inspect, edit, or test ${workspaceName}… (or drop/paste files)`
                }
              />

              <div className="composer-bar">
                {/* Per-Chat Approval Mode Picker + Per-Message Model & Thinking Level Pickers */}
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
                      title="Compare Ask, Allowlist, Turbo, and Autonomous modes"
                      onClick={() => {
                        setModeInfoOpen(v => !v);
                        setModeMenuOpen(false);
                        setModelMenuOpen(false);
                        setThinkingMenuOpen(false);
                      }}
                    >
                      <InfoIcon size={14} />
                    </button>

                    {/* Mode Selection Menu (per-chat) */}
                    {modeMenuOpen && (
                      <div className="mode-popover" role="menu">
                        <div className="mode-popover-header">
                          <span>Approval mode for this chat</span>
                          <span className="badge">Per-chat policy</span>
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

                    {/* Detailed Info Popover explaining every mode */}
                    {modeInfoOpen && (
                      <div className="mode-popover mode-info-popover" role="dialog" aria-label="Approval mode guide">
                        <div className="mode-popover-header">
                          <strong>Per-chat approval modes</strong>
                          <span className="badge">Powered by Grantbound</span>
                        </div>
                        <p className="mode-info-intro">
                          Each chat has its own approval mode. Read-only tools (reading files, glob, grep) always run
                          freely. Changing modes here affects only this chat.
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
                      title={`Thinking level for next message: ${effectiveThinkingMeta.label} — ${effectiveThinkingMeta.description}`}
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

                  {chatMode === 'allowlist' && (
                    <button
                      type="button"
                      className="composer-subtle-link"
                      onClick={onOpenAllowlistSettings}
                    >
                      Edit allowlist
                    </button>
                  )}
                </div>

                <div className="composer-send-group">
                  <span className="composer-hint">
                    {isRunning ? 'Enter to queue · Esc to stop' : 'Enter to send · Alt+M voice'}
                  </span>
                  <button
                    type="button"
                    className="mic-btn attach-btn"
                    title={`Attach files (max ${MAX_PENDING_ATTACHMENTS} files, ${formatBytes(MAX_ATTACHMENT_BYTES)} each)`}
                    aria-label="Attach files"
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

        {/* Subagents Sidebar Drawer */}
        {rightDrawer === 'subagents' && (
          <aside className="activity-drawer subagents-drawer" aria-label="Subagents sidebar">
            <div className="drawer-header">
              <div className="subagent-drawer-title">
                <strong>Subagents ({activeDrawerSubagents.length})</strong>
                {runningSubagentCount > 0 && (
                  <span className="badge allow">{runningSubagentCount} running</span>
                )}
              </div>
              <button type="button" className="btn subtle" onClick={() => setRightDrawer('none')}>Close</button>
            </div>
            {sessionId && (
              <div className="drawer-toolbar" style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: '8px', borderBottom: '1px solid var(--border, #2c2824)' }}>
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
              </div>
            )}

            <div className="drawer-scroll">
              {activeDrawerSubagents.length === 0 ? (
                <div className="sidebar-empty">
                  No subagents have run yet. When the agent spawns a subagent, it runs in the background so you can keep chatting uninterrupted, and its live logs, scoped Grantbound permissions, and output appear here.
                </div>
              ) : (
                <>
                  <div className="subagent-run-tabs" role="tablist" aria-label="Subagent runs">
                    {activeDrawerSubagents.map(run => {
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
                          onClick={() => setSelectedSubagentRunId(run.runId)}
                        >
                          <span className={`tool-dot ${dotClass}`} />
                          <span className="subagent-run-tab-name">{run.displayName || run.name}</span>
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

                      <div className="subagent-section">
                        <div className="subagent-section-label">Goal</div>
                        <div className="subagent-goal-text">{activeSubagentRun.goal}</div>
                      </div>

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
                            <ShieldIcon size={12} /> Priority-50 external-input guardrail active (untrusted web/external data read).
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
                    </div>
                  )}
                </>
              )}
            </div>
          </aside>
        )}

        {/* Optional Slide-Over Activity / Undo Drawer */}
        {rightDrawer === 'activity' && (
          <aside className="activity-drawer" aria-label="Recent activity and undo">
            <div className="drawer-header">
              <strong>Activity &amp; Undo</strong>
              <button type="button" className="btn subtle" onClick={() => setRightDrawer('none')}>Close</button>
            </div>
            <div className="drawer-toolbar" style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: '8px', borderBottom: '1px solid var(--border, #2c2824)' }}>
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
          </aside>
        )}

        {/* Read-Only Workspace Files & Artifact Viewer Drawer */}
        {rightDrawer === 'files' && (
          <aside
            className={`activity-drawer files-drawer ${selectedFile ? 'viewing-file' : ''}`}
            aria-label={selectedFile ? `Artifact viewer: ${selectedFile.path}` : 'Workspace files'}
          >
            <div className="drawer-header">
              <strong>
                {selectedFile
                  ? `Artifact · ${selectedFile.path.split('/').pop() ?? selectedFile.path}`
                  : `Files · ${workspaceName}`}
              </strong>
              <button type="button" className="btn subtle" onClick={() => setRightDrawer('none')}>Close</button>
            </div>
            <div className="files-breadcrumb">
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setSelectedFile(null);
                  setFilesDir('');
                }}
              >
                root
              </button>
              {filesDir && filesDir.split('/').map((part, idx, arr) => {
                const subPath = arr.slice(0, idx + 1).join('/');
                return (
                  <React.Fragment key={subPath}>
                    <span>/</span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        setSelectedFile(null);
                        setFilesDir(subPath);
                      }}
                    >
                      {part}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
            <div className="drawer-scroll">
              {filesError && <p className="inline-error">{filesError}</p>}
              {fileLoading ? (
                <div className="sidebar-empty">Loading file…</div>
              ) : selectedFile ? (
                <div className="file-preview-pane">
                  <div className="file-preview-bar">
                    <button type="button" className="btn subtle tiny" onClick={() => setSelectedFile(null)}>
                      ← Back
                    </button>
                    <code className="mono" title={selectedFile.path}>{selectedFile.path}</code>
                    <span className="muted-tiny">{formatBytes(selectedFile.sizeBytes)}</span>
                  </div>

                  <div className="file-preview-actions">
                    {!selectedFile.isBinary && (isMarkdownFile(selectedFile) || isDelimitedTableFile(selectedFile)) && (
                      <div className="segmented-control file-view-toggle" role="tablist" aria-label="View mode">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={fileViewMode === 'rendered'}
                          className={fileViewMode === 'rendered' ? 'active' : ''}
                          onClick={() => setFileViewMode('rendered')}
                        >
                          {isDelimitedTableFile(selectedFile) ? 'Table' : 'Rendered'}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={fileViewMode === 'raw'}
                          className={fileViewMode === 'raw' ? 'active' : ''}
                          onClick={() => setFileViewMode('raw')}
                        >
                          Raw
                        </button>
                      </div>
                    )}
                    <div className="row-actions" style={{ marginLeft: 'auto' }}>
                      {!selectedFile.isBinary && (
                        <button type="button" className="btn subtle tiny" onClick={handleCopyFileContent}>
                          <CopyIcon size={12} /> {fileCopied ? 'Copied' : 'Copy'}
                        </button>
                      )}
                      <a
                        className="btn subtle tiny"
                        href={workspaceRawUrl(selectedFile.path, { download: true })}
                        download={selectedFile.path.split('/').pop() ?? 'file'}
                      >
                        <DownloadIcon size={12} /> Download
                      </a>
                    </div>
                  </div>

                  {selectedFile.truncated && (
                    <p className="hint-text">Showing first 256 KB of {formatBytes(selectedFile.sizeBytes)}.</p>
                  )}

                  {selectedFile.kind === 'image' ? (
                    <div className="file-preview-media">
                      <img src={workspaceRawUrl(selectedFile.path)} alt={selectedFile.path} />
                    </div>
                  ) : selectedFile.kind === 'audio' ? (
                    <div className="file-preview-media">
                      <audio controls src={workspaceRawUrl(selectedFile.path)} />
                    </div>
                  ) : selectedFile.isBinary ? (
                    <div className="file-preview-binary">
                      <FileTextIcon size={24} />
                      <div className="file-preview-binary-meta">
                        <strong>Binary file preview not available inline</strong>
                        <span className="muted-tiny">
                          {selectedFile.mimeType ?? 'application/octet-stream'} · {formatBytes(selectedFile.sizeBytes)}
                        </span>
                      </div>
                    </div>
                  ) : isMarkdownFile(selectedFile) && fileViewMode === 'rendered' ? (
                    <div className="file-preview-rich">
                      <MarkdownContent
                        text={selectedFile.content}
                        onOpenFile={onReadWorkspaceFile ? handleOpenFileFromMessage : undefined}
                      />
                    </div>
                  ) : isDelimitedTableFile(selectedFile) && fileViewMode === 'rendered' ? (
                    (() => {
                      const delimiter = selectedFile.path.toLowerCase().endsWith('.tsv') ? '\t' : ',';
                      const parsed = parseDelimitedTable(selectedFile.content, delimiter);
                      return parsed.headers.length > 0 ? (
                        <div className="file-preview-table">
                          <div className="md-table-wrap">
                            <table className="md-table">
                              <thead>
                                <tr>
                                  {parsed.headers.map((h, idx) => (
                                    <th key={idx}>{h}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {parsed.rows.map((r, rIdx) => (
                                  <tr key={rIdx}>
                                    {parsed.headers.map((_, cIdx) => (
                                      <td key={cIdx}>{r[cIdx] ?? ''}</td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {parsed.truncated && (
                            <p className="hint-text">Showing first 120 rows. Switch to Raw or Download for the complete file.</p>
                          )}
                        </div>
                      ) : (
                        <pre className="code file-preview-code"><code>{selectedFile.content}</code></pre>
                      );
                    })()
                  ) : (
                    <pre className="code file-preview-code"><code>{selectedFile.content}</code></pre>
                  )}
                </div>
              ) : filesLoading ? (
                <div className="sidebar-empty">Loading files…</div>
              ) : fileEntries.length === 0 ? (
                <div className="sidebar-empty">Directory is empty.</div>
              ) : (
                <div className="file-list">
                  {fileEntries.map(entry => (
                    <button
                      key={entry.path}
                      type="button"
                      className="file-list-row"
                      onClick={() => {
                        if (entry.kind === 'dir') {
                          setFilesDir(entry.path);
                        } else {
                          void handleOpenFile(entry.path);
                        }
                      }}
                    >
                      <span className="file-list-kind">{entry.kind === 'dir' ? '📁' : '📄'}</span>
                      <span className="file-list-name">{entry.name}</span>
                      {entry.kind === 'file' && entry.sizeBytes !== undefined && (
                        <span className="muted-tiny">{formatBytes(entry.sizeBytes)}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
