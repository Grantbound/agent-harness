import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiFetch,
  extractThinkBlocks,
  formatCapabilityLabel,
  formatRelativeTime,
  formatTokenCount,
  suggestCommandPrefix,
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
  type PendingApproval,
  type PreparedActionDto,
  type ReceiptDto,
  type SessionReverseResultDto,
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
  FolderIcon,
  GrantboundLogo,
  InfoIcon,
  MicIcon,
  SendIcon,
  ShieldIcon,
  SparklesIcon,
  StopIcon,
  TerminalIcon,
  UndoIcon,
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
  onSendPrompt: (prompt: string, options?: { modelId?: string; thinkingLevel?: ThinkingLevel }) => Promise<void>;
  onCancelRun: () => Promise<void>;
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
  onReadWorkspaceFile?: (relPath: string) => Promise<WorkspaceFileContentDto>;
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

const AssistantFeedBubble = React.memo(function AssistantFeedBubble({ item }: { item: FeedItem }) {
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
        {item.text && <MarkdownContent text={item.text} />}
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
  onSendPrompt,
  onCancelRun,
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
  const [rightDrawer, setRightDrawer] = useState<'none' | 'activity' | 'files'>('none');
  const [activityScope, setActivityScope] = useState<'session' | 'all'>('session');
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(sessionTitle);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [undoingReceiptId, setUndoingReceiptId] = useState<string | null>(null);
  const undoingReceiptIdRef = useRef<string | null>(null);
  undoingReceiptIdRef.current = undoingReceiptId;
  const [undoingSession, setUndoingSession] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  // Workspace Files Drawer state
  const [filesDir, setFilesDir] = useState('');
  const [fileEntries, setFileEntries] = useState<WorkspaceFileEntryDto[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<WorkspaceFileContentDto | null>(null);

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

  useEffect(() => {
    setTitleDraft(sessionTitle);
  }, [sessionTitle]);

  const fileDirReqSeqRef = useRef(0);
  const fileReadReqSeqRef = useRef(0);

  // Reset file browser when workspace changes (keyed by full path so two projects with same basename still reset)
  const workspaceKey = workspacePath || workspaceName;
  useEffect(() => {
    fileDirReqSeqRef.current += 1;
    fileReadReqSeqRef.current += 1;
    setFilesDir('');
    setSelectedFile(null);
    setFileEntries([]);
    setFilesError(null);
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

  const handleOpenFile = async (relPath: string) => {
    if (!onReadWorkspaceFile) return;
    const seq = ++fileReadReqSeqRef.current;
    setFilesError(null);
    try {
      const file = await onReadWorkspaceFile(relPath);
      if (seq !== fileReadReqSeqRef.current) return;
      setSelectedFile(file);
    } catch (err) {
      if (seq !== fileReadReqSeqRef.current) return;
      setFilesError(err instanceof Error ? err.message : 'Unable to read file');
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

  const sendSafe = async (text: string, restoreOnFailure = false) => {
    if (submitting || isRunning) return;
    setSubmitting(true);
    try {
      await onSendPrompt(text, {
        ...(activeModel?.id ? { modelId: activeModel.id } : {}),
        thinkingLevel: selectedThinkingLevel,
      });
    } catch {
      if (restoreOnFailure) {
        handleTextareaChange(text);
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
    if (!trimmed || submitting || isRunning) return;
    setPrompt('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    stickToBottomRef.current = true;
    await sendSafe(trimmed, true);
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

  const isEmpty = feed.length === 0 && !streamingText && !streamingReasoning && sessionApprovals.length === 0 && views.length === 0;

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
              title="Browse workspace files (read-only)"
            >
              <FolderIcon size={14} />
              <span>Files</span>
            </button>
          )}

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
                  {feed.map(item => {
                    if (item.kind === 'user') {
                      return (
                        <div key={item.id} className="bubble-row user">
                          <div className="bubble user">{item.text}</div>
                        </div>
                      );
                    }
                    if (item.kind === 'tool') {
                      return (
                        <ToolActivityRow
                          key={item.id}
                          item={item}
                          undoing={Boolean(item.receiptId && undoingReceiptId === item.receiptId)}
                          onUndo={handleToolUndo}
                        />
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
                    return <AssistantFeedBubble key={item.id} item={item} />;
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
                          <MarkdownContent text={`${visibleStreamingText}▌`} />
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

          {/* Floating Composer with Per-Chat Mode Picker + Voice Dictation */}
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

            <div className={`composer-box ${voiceState === 'recording' ? 'recording' : ''}`}>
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

              <textarea
                ref={textareaRef}
                rows={1}
                value={prompt}
                onChange={e => handleTextareaChange(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
                placeholder={`Ask Grantbound to inspect, edit, or test ${workspaceName}…`}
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
                  <span className="composer-hint">Enter to send · Alt+M voice</span>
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
                  {isRunning ? (
                    <button
                      type="button"
                      className="send-btn stop"
                      onClick={() => void onCancelRun()}
                      title="Stop run (Esc)"
                    >
                      <StopIcon size={13} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="send-btn"
                      disabled={!prompt.trim() || submitting}
                      onClick={() => void submit()}
                      title="Send message"
                    >
                      <SendIcon size={15} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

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

        {/* Read-Only Workspace Files Drawer */}
        {rightDrawer === 'files' && (
          <aside className="activity-drawer files-drawer" aria-label="Workspace files">
            <div className="drawer-header">
              <strong>Files · {workspaceName}</strong>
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
              {selectedFile ? (
                <div className="file-preview-pane">
                  <div className="file-preview-bar">
                    <button type="button" className="btn subtle tiny" onClick={() => setSelectedFile(null)}>
                      ← Back
                    </button>
                    <code className="mono" title={selectedFile.path}>{selectedFile.path}</code>
                    <span className="muted-tiny">{selectedFile.sizeBytes} B</span>
                  </div>
                  {selectedFile.truncated && (
                    <p className="hint-text">Showing first 256 KB of {selectedFile.sizeBytes} bytes.</p>
                  )}
                  <pre className="code file-preview-code"><code>{selectedFile.content}</code></pre>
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
                        <span className="muted-tiny">{entry.sizeBytes < 1024 ? `${entry.sizeBytes} B` : `${(entry.sizeBytes / 1024).toFixed(1)} KB`}</span>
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
