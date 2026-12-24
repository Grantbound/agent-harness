import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addPlanCommentApi,
  answerQuestionApi,
  apiFetch,
  apiJson,
  approveSessionPlanApi,
  askSideQuestionApi,
  basenamePath,
  browserClickApi,
  browserNavigateApi,
  browserScreenshotApi,
  browserSetControlApi,
  browserTypeApi,
  compactSessionApi,
  createAutomationApi,
  createTerminalApi,
  createWorktreeApi,
  deleteAutomationApi,
  editRegenerateApi,
  eventsToFeed,
  exportSessionAtifApi,
  extractSubagentRunId,
  extractThinkBlocks,
  fetchAutomationRuns,
  fetchAutomations,
  fetchBgTaskOutput,
  fetchBgTasks,
  fetchBrowserState,
  fetchConditionalRules,
  fetchDiagnostics,
  fetchGitBranches,
  fetchGitDiff,
  fetchGitStatus,
  fetchInbox,
  fetchPendingQuestions,
  fetchPreviewPorts,
  fetchSessionPlan,
  fetchSessionSteps,
  fetchSessionUsage,
  fetchSessionWorktree,
  fetchSubagentHierarchy,
  fetchSwarmMessages,
  fetchSwarmTasks,
  fetchTerminalBuffer,
  fetchTerminals,
  fetchWorkspaceTree,
  fetchWorkspaceTrust,
  fetchWorktrees,
  forkSessionAtApi,
  gitCheckoutBranch,
  gitCommit,
  gitCreatePr,
  gitDiscard,
  gitPush,
  gitStage,
  gitStageHunk,
  gitUnstage,
  killTerminalApi,
  mergeWorktreeApi,
  postSwarmMessageApi,
  removeWorktreeApi,
  resizeTerminalApi,
  resolvePlanCommentApi,
  rewindSessionApi,
  runAutomationNowApi,
  saveSessionPlanApi,
  saveWorkspaceFile,
  searchSessionsApi,
  setSessionWorktreeApi,
  setWorkspaceTrustApi,
  skipQuestionApi,
  startBgTaskApi,
  steerSessionApi,
  stopBgTaskApi,
  summarizeToolAction,
  updateAutomationApi,
  writeTerminalApi,
} from './api';
import type { AskUserAnswers, PendingAskUser } from './components/AskUserModal';
import type {
  AutomationRecordDto,
  AutomationRunRecordDto,
  CreateAutomationPayload,
  UpdateAutomationPayload,
} from './components/AutomationsPage';
import type {
  BrowserPreviewMode,
  BrowserSessionStateDto,
  LocalPreviewTargetDto,
} from './components/BrowserPreviewPane';
import { ChatView } from './components/ChatView';
import {
  CommandPalette,
  type CommandPaletteMode,
} from './components/CommandPalette';
import { DeleteProjectModal } from './components/DeleteProjectModal';
import type { CodeDiagnostic } from './components/FileTreeEditor';
import { MarkdownContent } from './components/Markdown';
import type {
  PlanStatus,
  SessionPlan,
  SessionStepsState,
  SwarmMessage,
  SwarmTask,
} from './components/PlanStepsPane';
import type {
  GitBranchInfo,
  GitDiffScope,
  GitStatusDetailed,
  GitWorktreeInfo,
  ParsedFileDiff,
} from './components/ReviewDiffPane';
import { Sidebar } from './components/Sidebar';
import type {
  BackgroundTaskDto,
  TerminalSessionDto,
} from './components/TerminalPane';
import { WorkspaceModal, type WorkspaceModalMode } from './components/WorkspaceModal';

const ConnectorsPage = lazy(() => import('./components/ConnectorsPage').then(m => ({ default: m.ConnectorsPage })));
const MemoriesPage = lazy(() => import('./components/MemoriesPage').then(m => ({ default: m.MemoriesPage })));
const SettingsPage = lazy(() => import('./components/SettingsPage').then(m => ({ default: m.SettingsPage })));
const InboxView = lazy(() => import('./components/InboxView').then(m => ({ default: m.InboxView })));
const AutomationsPage = lazy(() => import('./components/AutomationsPage').then(m => ({ default: m.AutomationsPage })));

class SectionErrorBoundary extends React.Component<
  { resetKey: string; children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 520 }}>
          <strong style={{ color: 'var(--danger)' }}>This view failed to load</strong>
          <span style={{ color: 'var(--muted)', fontSize: 13 }}>{this.state.error.message}</span>
          <div>
            <button type="button" className="btn primary" onClick={() => this.setState({ error: null })}>
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

import type { AgentViewDto, AuthorizedViewDto } from './grantbound-renderer';
import type {
  AllowlistRuleDto,
  ApprovalMode,
  BeforeInstallPromptEvent,
  ChatRightTab,
  ConditionalRuleDto,
  ConfiguredModelDto,
  ConnectorDto,
  ContextFillDto,
  DelegationDto,
  DesktopNavigatePayload,
  DesktopShortcutId,
  FeedItem,
  HealthDto,
  InstructionsSnapshotDto,
  MemorySnapshotDto,
  MessageAttachmentDto,
  NavSection,
  PendingApproval,
  PolicyCatalogEntryDto,
  PolicyDto,
  PreparedActionDto,
  ProviderKind,
  QueuedMessageDto,
  ReceiptChainVerificationDto,
  ReceiptDto,
  ResourceDto,
  SecretMetaDto,
  SessionDetailDto,
  SessionReverseResultDto,
  SessionSummaryDto,
  SessionUsageRecordDto,
  SettingsTab,
  SkillContentDto,
  StudioSettingsDto,
  SubagentDto,
  SubagentHierarchyNodeDto,
  SubagentRunDto,
  ThemePreference,
  ThinkingLevel,
  TokenUsageDto,
  VarDto,
  WorkspaceFileContentDto,
  WorkspaceFileEntryDto,
  WorkspaceFileTreeNodeDto,
  WorkspaceLayoutMode,
  WorkspaceTrustDto,
} from './types';

const EMPTY_RECENT_WORKSPACES: string[] = [];
const EMPTY_MODELS: ConfiguredModelDto[] = [];
const EMPTY_QUEUED: QueuedMessageDto[] = [];
const MAX_TERM_BUF_CHARS = 200_000;

function flattenTreeForPalette(nodes: WorkspaceFileTreeNodeDto[]): Array<{ path: string; kind: 'file' | 'dir' }> {
  const out: Array<{ path: string; kind: 'file' | 'dir' }> = [];
  const walk = (list: WorkspaceFileTreeNodeDto[]) => {
    for (const n of list) {
      out.push({ path: n.path, kind: n.kind });
      if (n.children && n.children.length > 0) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function getInitialSystemTheme(): 'dark' | 'light' {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function App() {
  // System-aware Theme Preference ('system' | 'dark' | 'light')
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => {
    try {
      const saved = window.localStorage.getItem('grantbound.theme') ?? window.localStorage.getItem('gb-studio-theme');
      if (saved === 'system' || saved === 'light' || saved === 'dark') return saved;
    } catch { /* ignore */ }
    return 'system';
  });
  const [systemTheme, setSystemTheme] = useState<'dark' | 'light'>(getInitialSystemTheme);
  const resolvedTheme: 'dark' | 'light' = themePreference === 'system' ? systemTheme : themePreference;

  // Adaptive Interface Layout ('engineering' | 'knowledge')
  const [layoutMode, setLayoutMode] = useState<WorkspaceLayoutMode>(() => {
    try {
      const saved = window.localStorage.getItem('grantbound.layoutMode') ?? window.localStorage.getItem('gb-studio-layout');
      if (saved === 'engineering' || saved === 'knowledge') return saved;
    } catch { /* ignore */ }
    return 'engineering';
  });

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [nav, setNav] = useState<NavSection>('chat');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [activeRightTab, setActiveRightTab] = useState<ChatRightTab>('none');
  const [workspaceModal, setWorkspaceModal] = useState<WorkspaceModalMode | null>(null);
  const [deleteProjectTarget, setDeleteProjectTarget] = useState<string | null>(null);

  // Command Palette & external focus triggers
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMode, setPaletteMode] = useState<CommandPaletteMode>('all');
  const [externalOpenFileRequest, setExternalOpenFileRequest] = useState<{ path: string; seq: number } | null>(null);
  const [externalSubagentRunId, setExternalSubagentRunId] = useState<string | null>(null);

  // Split Chat View state
  const [splitViewOpen, setSplitViewOpen] = useState(false);
  const [secondarySessionId, setSecondarySessionId] = useState<string | null>(null);
  const [secondaryTitle, setSecondaryTitle] = useState('Secondary Chat');
  const [secondaryFeed, setSecondaryFeed] = useState<FeedItem[]>([]);
  const [secondaryStreamingText, setSecondaryStreamingText] = useState('');
  const [secondaryPrompt, setSecondaryPrompt] = useState('');
  const [secondarySubmitting, setSecondarySubmitting] = useState(false);
  const secondarySessionRef = useRef<string | null>(null);
  secondarySessionRef.current = secondarySessionId;
  const secondaryStreamingRef = useRef('');

  // Auth, connection & global banners
  const [authNeeded, setAuthNeeded] = useState(false);
  const [authChecked, setAuthChecked] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [sseEpoch, setSseEpoch] = useState(0);
  const [sseStatus, setSseStatus] = useState<'connecting' | 'connected' | 'reconnecting'>('connecting');
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [globalNotice, setGlobalNotice] = useState<string | null>(null);
  const [workspaceTrust, setWorkspaceTrust] = useState<WorkspaceTrustDto | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);

  // Core workspace data
  const [health, setHealth] = useState<HealthDto | null>(null);
  const [settings, setSettings] = useState<StudioSettingsDto | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [selectedThinkingLevel, setSelectedThinkingLevel] = useState<ThinkingLevel>('default');
  const [sessions, setSessions] = useState<SessionSummaryDto[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [draftMode, setDraftMode] = useState<ApprovalMode>('ask');
  const [sessionTitle, setSessionTitle] = useState('New Chat');
  const [chatMode, setChatMode] = useState<ApprovalMode>('ask');
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [runningSessions, setRunningSessions] = useState<Set<string>>(() => new Set());
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedMessageDto[]>>({});

  // Grantbound state
  const [coderView, setCoderView] = useState<AuthorizedViewDto | null>(null);
  const [humanView, setHumanView] = useState<AuthorizedViewDto | null>(null);
  const [allowlistRules, setAllowlistRules] = useState<AllowlistRuleDto[]>([]);
  const [policies, setPolicies] = useState<PolicyDto[]>([]);
  const [policyCatalog, setPolicyCatalog] = useState<PolicyCatalogEntryDto[]>([]);
  const [delegations, setDelegations] = useState<DelegationDto[]>([]);
  const [receipts, setReceipts] = useState<ReceiptDto[]>([]);
  const [sessionReceipts, setSessionReceipts] = useState<ReceiptDto[]>([]);
  const [sessionUsage, setSessionUsage] = useState<Record<string, TokenUsageDto>>({});
  const [sessionUsageRecords, setSessionUsageRecords] = useState<Record<string, SessionUsageRecordDto>>({});
  const [sessionContextFill, setSessionContextFill] = useState<Record<string, ContextFillDto>>({});
  const [receiptsTotal, setReceiptsTotal] = useState(0);
  const [receiptsHasMore, setReceiptsHasMore] = useState(false);
  const [resources, setResources] = useState<ResourceDto[]>([]);
  const [views, setViews] = useState<AgentViewDto[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingAskUser[]>([]);
  const [secrets, setSecrets] = useState<SecretMetaDto[]>([]);
  const [vars, setVars] = useState<VarDto[]>([]);

  // Connectors, Memories, Subagents & Rules
  const [connectors, setConnectors] = useState<ConnectorDto[]>([]);
  const [memorySnapshot, setMemorySnapshot] = useState<MemorySnapshotDto | null>(null);
  const [instructions, setInstructions] = useState<InstructionsSnapshotDto | null>(null);
  const [rules, setRules] = useState<ConditionalRuleDto[]>([]);
  const [subagents, setSubagents] = useState<SubagentDto[]>([]);
  const [subagentRuns, setSubagentRuns] = useState<SubagentRunDto[]>([]);
  const [subagentHierarchy, setSubagentHierarchy] = useState<SubagentHierarchyNodeDto[]>([]);

  // Wave 3/4 Workspace Panels State
  const [gitStatus, setGitStatus] = useState<GitStatusDetailed | null>(null);
  const [gitDiffs, setGitDiffs] = useState<ParsedFileDiff[]>([]);
  const [gitDiffScope, setGitDiffScope] = useState<GitDiffScope>('uncommitted');
  const [gitBranches, setGitBranches] = useState<GitBranchInfo[]>([]);
  const [gitWorktrees, setGitWorktrees] = useState<GitWorktreeInfo[]>([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [sessionWorktrees, setSessionWorktrees] = useState<Record<string, string>>({});

  const [workspaceTree, setWorkspaceTree] = useState<WorkspaceFileTreeNodeDto[]>([]);
  const [workspaceTreeLoading, setWorkspaceTreeLoading] = useState(false);
  const [diagnostics, setDiagnostics] = useState<CodeDiagnostic[]>([]);

  const [terminals, setTerminals] = useState<TerminalSessionDto[]>([]);
  const [terminalBuffers, setTerminalBuffers] = useState<Record<string, string>>({});
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [bgTasks, setBgTasks] = useState<BackgroundTaskDto[]>([]);
  const [bgTaskOutputs, setBgTaskOutputs] = useState<Record<string, string>>({});

  const [browserState, setBrowserState] = useState<BrowserSessionStateDto | null>(null);
  const [previewTargets, setPreviewTargets] = useState<LocalPreviewTargetDto[]>([]);
  const [browserPreviewMode, setBrowserPreviewMode] = useState<BrowserPreviewMode>('agent');
  const [browserPreviewUrl, setBrowserPreviewUrl] = useState<string | null>(null);

  const [sessionPlans, setSessionPlans] = useState<Record<string, SessionPlan>>({});
  const [sessionStepsMap, setSessionStepsMap] = useState<Record<string, SessionStepsState>>({});
  const [swarmMessages, setSwarmMessages] = useState<SwarmMessage[]>([]);
  const [swarmTasks, setSwarmTasks] = useState<SwarmTask[]>([]);

  const [automations, setAutomations] = useState<AutomationRecordDto[]>([]);
  const [automationRuns, setAutomationRuns] = useState<AutomationRunRecordDto[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);

  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);

  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const chatModeRef = useRef<ApprovalMode>(chatMode);
  chatModeRef.current = chatMode;
  const draftModeRef = useRef<ApprovalMode>(draftMode);
  draftModeRef.current = draftMode;
  const streamingTextRef = useRef('');
  const streamingReasoningRef = useRef('');
  const loadSeqRef = useRef(0);
  const userInteractedRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);
  const workspaceSwitchInFlightRef = useRef<string | null>(null);
  const lastWorkspacePathRef = useRef<string>('');
  const sseHasConnectedOnceRef = useRef(false);
  const pendingIncludePoliciesRef = useRef(false);

  const flashNotice = useCallback((msg: string) => {
    setGlobalNotice(msg);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setGlobalNotice(null), 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const reportError = useCallback((err: unknown, fallback: string) => {
    const message = err instanceof Error ? err.message : fallback;
    if (message.toLowerCase().includes('unauthorized')) {
      setAuthNeeded(true);
    }
    setGlobalError(message);
  }, []);

  // OS-auto System Theme Sync (Electron IPC + browser matchMedia)
  useEffect(() => {
    let cleanupDesktop: (() => void) | undefined;
    if (window.grantboundDesktop?.getSystemTheme) {
      void window.grantboundDesktop.getSystemTheme().then(t => {
        if (t === 'dark' || t === 'light') setSystemTheme(t);
      }).catch(() => {});
    }
    if (window.grantboundDesktop?.onSystemThemeChanged) {
      cleanupDesktop = window.grantboundDesktop.onSystemThemeChanged(t => {
        if (t === 'dark' || t === 'light') setSystemTheme(t);
      });
    }
    const mql = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
    const onMediaChange = (e: MediaQueryListEvent) => {
      if (!window.grantboundDesktop?.onSystemThemeChanged) {
        setSystemTheme(e.matches ? 'dark' : 'light');
      }
    };
    mql?.addEventListener?.('change', onMediaChange);
    return () => {
      cleanupDesktop?.();
      mql?.removeEventListener?.('change', onMediaChange);
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    try {
      window.localStorage.setItem('gb-studio-theme', themePreference);
      window.localStorage.setItem('grantbound.theme', themePreference);
    } catch { /* ignore */ }
  }, [resolvedTheme, themePreference]);

  useEffect(() => {
    document.documentElement.setAttribute('data-layout', layoutMode);
    document.documentElement.dataset.layoutMode = layoutMode;
    try {
      window.localStorage.setItem('gb-studio-layout', layoutMode);
      window.localStorage.setItem('grantbound.layoutMode', layoutMode);
    } catch { /* ignore */ }
  }, [layoutMode]);

  // Listen for layout/theme changes from SettingsPage or another tab
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if ((e.key === 'gb-studio-layout' || e.key === 'grantbound.layoutMode') && (e.newValue === 'engineering' || e.newValue === 'knowledge')) {
        setLayoutMode(e.newValue);
      }
      if ((e.key === 'gb-studio-theme' || e.key === 'grantbound.theme') && (e.newValue === 'system' || e.newValue === 'dark' || e.newValue === 'light')) {
        setThemePreference(e.newValue);
      }
    };
    const onCustomLayout = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'engineering' || detail === 'knowledge') setLayoutMode(detail);
    };
    const onCustomTheme = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'system' || detail === 'dark' || detail === 'light') setThemePreference(detail);
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('gb-studio-layout-change', onCustomLayout);
    window.addEventListener('grantbound:layout-mode', onCustomLayout);
    window.addEventListener('gb-studio-theme-change', onCustomTheme);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('gb-studio-layout-change', onCustomLayout);
      window.removeEventListener('grantbound:layout-mode', onCustomLayout);
      window.removeEventListener('gb-studio-theme-change', onCustomTheme);
    };
  }, []);

  useEffect(() => {
    const onInstallPrompt = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onInstallPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onInstallPrompt);
  }, []);

  const reversibleIds = useMemo(
    () => new Set(receipts.filter(r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt).map(r => r.id)),
    [receipts],
  );
  const reversibleIdsRef = useRef<Set<string>>(reversibleIds);
  reversibleIdsRef.current = reversibleIds;

  // Browser / PWA Web Notifications (skipped inside Electron where native notifications already run)
  const sendWebNotification = useCallback((
    title: string,
    body: string,
    onClick?: () => void,
  ) => {
    if (window.grantboundDesktop) return;
    if (typeof document === 'undefined' || !document.hidden) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(title, { body });
      n.onclick = () => {
        window.focus();
        onClick?.();
        n.close();
      };
    } catch { /* ignore notification errors */ }
  }, []);

  const maybeRequestNotificationPermission = useCallback(() => {
    if (window.grantboundDesktop) return;
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {});
    }
  }, []);

  // Loaders for Wave 3/4 slices
  const refreshGitSlice = useCallback(async (scopeOverride?: GitDiffScope, cwdOverride?: string) => {
    setGitLoading(true);
    setGitError(null);
    const scope = scopeOverride ?? gitDiffScope;
    const activeWt = cwdOverride !== undefined
      ? cwdOverride
      : (activeSessionRef.current ? sessionWorktrees[activeSessionRef.current] : undefined);
    try {
      const [status, diffs, branches, worktrees] = await Promise.all([
        fetchGitStatus(activeWt).catch(() => null),
        fetchGitDiff({ scope, includeUntracked: true, cwd: activeWt }).catch(() => []),
        fetchGitBranches(activeWt).catch(() => []),
        fetchWorktrees().catch(() => []),
      ]);
      setGitStatus(status);
      setGitDiffs(diffs);
      setGitBranches(branches);
      setGitWorktrees(worktrees);
    } catch (err) {
      setGitError(err instanceof Error ? err.message : 'Unable to load git state');
    } finally {
      setGitLoading(false);
    }
  }, [gitDiffScope, sessionWorktrees]);

  const refreshWorkspaceTreeSlice = useCallback(async () => {
    setWorkspaceTreeLoading(true);
    try {
      const [treeRes, diags] = await Promise.all([
        fetchWorkspaceTree({ maxDepth: 6, maxEntries: 2000 }).catch(() => ({ workspace: '', tree: [] })),
        fetchDiagnostics().catch(() => []),
      ]);
      setWorkspaceTree(treeRes.tree ?? []);
      setDiagnostics(diags);
    } finally {
      setWorkspaceTreeLoading(false);
    }
  }, []);

  const refreshTerminalsAndTasksSlice = useCallback(async () => {
    const [terms, tasks] = await Promise.all([
      fetchTerminals().catch(() => []),
      fetchBgTasks().catch(() => []),
    ]);
    setTerminals(terms);
    setBgTasks(tasks);
    const targetId = activeTerminalId ?? terms[0]?.id ?? null;
    if (targetId && terms.some(t => t.id === targetId)) {
      setActiveTerminalId(targetId);
      const buf = await fetchTerminalBuffer(targetId).catch(() => '');
      setTerminalBuffers(prev => ({ ...prev, [targetId]: buf }));
    }
  }, [activeTerminalId]);

  const refreshBrowserSlice = useCallback(async () => {
    const sid = activeSessionRef.current ?? undefined;
    const [state, ports] = await Promise.all([
      fetchBrowserState(sid).catch(() => null),
      fetchPreviewPorts().catch(() => []),
    ]);
    setBrowserState(state);
    setPreviewTargets(ports);
  }, []);

  const refreshPlanSwarmSlice = useCallback(async (sidOverride?: string | null) => {
    const sid = sidOverride !== undefined ? sidOverride : activeSessionRef.current;
    const [plan, steps, msgs, tasks] = await Promise.all([
      sid ? fetchSessionPlan(sid).catch(() => null) : Promise.resolve(null),
      sid ? fetchSessionSteps(sid).catch(() => null) : Promise.resolve(null),
      fetchSwarmMessages({ limit: 150 }).catch(() => []),
      fetchSwarmTasks().catch(() => []),
    ]);
    if (sid && plan) setSessionPlans(prev => ({ ...prev, [sid]: plan }));
    if (sid && steps) setSessionStepsMap(prev => ({ ...prev, [sid]: steps }));
    setSwarmMessages(msgs);
    setSwarmTasks(tasks);
  }, []);

  const refreshAutomationsSlice = useCallback(async () => {
    const [autos, runs] = await Promise.all([
      fetchAutomations().catch(() => []),
      fetchAutomationRuns({ limit: 100 }).catch(() => []),
    ]);
    setAutomations(autos);
    setAutomationRuns(runs);
  }, []);

  const refreshInboxSlice = useCallback(async () => {
    setInboxLoading(true);
    try {
      const [summary, autos] = await Promise.all([
        fetchInbox(),
        fetchAutomations().catch(() => null),
      ]);
      setApprovals(summary.pendingApprovals ?? []);
      setPendingQuestions(summary.pendingQuestions ?? []);
      if (Array.isArray(summary.runningSessionIds)) {
        setRunningSessions(new Set(summary.runningSessionIds));
      }
      if (Array.isArray(summary.activeSubagents)) {
        setSubagentRuns(prev => {
          const map = new Map(prev.map(r => [r.runId, r]));
          for (const r of summary.activeSubagents) map.set(r.runId, r);
          return [...map.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        });
      }
      setBgTasks(summary.activeBgTasks ?? []);
      setAutomationRuns(summary.recentAutomations ?? []);
      if (summary.gitSummary !== undefined) setGitStatus(summary.gitSummary);
      if (autos) setAutomations(autos);
    } catch (err) {
      reportError(err, 'Failed to refresh inbox');
    } finally {
      setInboxLoading(false);
    }
  }, [reportError]);

  const refreshSubagentsSlice = useCallback(async () => {
    const sid = activeSessionRef.current ?? undefined;
    const [runsRes, hier] = await Promise.all([
      apiJson<{ runs: SubagentRunDto[] }>('/api/subagent-runs').catch(() => null),
      fetchSubagentHierarchy(sid).catch(() => []),
    ]);
    if (runsRes) setSubagentRuns(runsRes.runs ?? []);
    setSubagentHierarchy(hier);
  }, []);

  const refreshAll = useCallback(async (sessionOverride?: string | null) => {
    const sid = sessionOverride !== undefined ? sessionOverride : activeSessionRef.current;
    const viewQuery = sid ? `/api/view?sessionId=${encodeURIComponent(sid)}` : '/api/view';

    let h: HealthDto;
    try {
      h = await apiJson<HealthDto>('/api/health');
    } catch (err) {
      setGlobalError(err instanceof Error ? `Cannot reach Grantbound Studio server: ${err.message}` : 'Cannot reach Grantbound Studio server');
      return null;
    }

    setHealth(h);
    setAuthChecked(true);
    if (h.authRequired && h.authenticated === false) {
      setAuthNeeded(true);
      return { health: h, sessions: [] as SessionSummaryDto[], receipts: [] as ReceiptDto[] };
    }
    setAuthNeeded(false);
    if (h.workspace) lastWorkspacePathRef.current = h.workspace;
    if (Array.isArray(h.runningSessionIds)) setRunningSessions(new Set(h.runningSessionIds));

    const failedEndpoints: string[] = [];
    const safeFetch = <T,>(label: string, promise: Promise<T>, fallback: T): Promise<T> =>
      promise.catch(err => {
        failedEndpoints.push(label);
        console.warn(`[Studio] Failed to fetch ${label}:`, err);
        return fallback;
      });

    const [
      cfg,
      sessRes,
      v,
      hv,
      al,
      p,
      r,
      sr,
      res,
      d,
      vw,
      ap,
      sc,
      vr,
      conn,
      mem,
      inst,
      sub,
      subRuns,
      trust,
      questions,
      autos,
      autoRuns,
      tasks,
      terms,
      gStatus,
      gWorktrees,
      treeRes,
      condRules,
    ] = await Promise.all([
      safeFetch('config', apiJson<StudioSettingsDto>('/api/config'), null),
      safeFetch('sessions', apiJson<{ sessions: SessionSummaryDto[] }>('/api/sessions'), { sessions: [] }),
      safeFetch('view', apiJson<AuthorizedViewDto>(viewQuery), null),
      safeFetch('human view', apiJson<AuthorizedViewDto>('/api/view?subject=human'), null),
      safeFetch('allowlist', apiJson<{ rules: AllowlistRuleDto[] }>('/api/allowlist'), { rules: [] }),
      safeFetch('policies', apiJson<{ policies: PolicyDto[]; catalog?: PolicyCatalogEntryDto[] }>('/api/policies'), {
        policies: [],
        catalog: [],
      }),
      safeFetch('receipts', apiJson<{ receipts: ReceiptDto[]; total?: number; hasMore?: boolean }>('/api/receipts?limit=250'), {
        receipts: [],
        total: 0,
        hasMore: false,
      }),
      sid
        ? safeFetch('session receipts', apiJson<{ receipts: ReceiptDto[] }>(`/api/receipts?sessionId=${encodeURIComponent(sid)}&limit=250`), { receipts: [] })
        : Promise.resolve({ receipts: [] as ReceiptDto[] }),
      safeFetch('resources', apiJson<{ resources: ResourceDto[] }>('/api/resources'), { resources: [] }),
      safeFetch('delegations', apiJson<{ delegations: DelegationDto[] }>('/api/delegations'), { delegations: [] }),
      safeFetch('views', apiJson<{ views: AgentViewDto[] }>('/api/views'), { views: [] }),
      safeFetch('approvals', apiJson<{ approvals: PendingApproval[] }>('/api/approvals'), { approvals: [] }),
      safeFetch('secrets', apiJson<{ secrets: SecretMetaDto[] }>('/api/secrets'), { secrets: [] }),
      safeFetch('vars', apiJson<{ vars: VarDto[] }>('/api/vars'), { vars: [] }),
      safeFetch('connectors', apiJson<{ connectors: ConnectorDto[] }>('/api/connectors'), { connectors: [] }),
      safeFetch('memory', apiJson<MemorySnapshotDto>('/api/memory'), null),
      safeFetch('instructions', apiJson<InstructionsSnapshotDto>('/api/instructions'), null),
      safeFetch('subagents', apiJson<{ subagents: SubagentDto[] }>('/api/subagents'), { subagents: [] }),
      safeFetch('subagent runs', apiJson<{ runs: SubagentRunDto[] }>('/api/subagent-runs'), { runs: [] }),
      fetchWorkspaceTrust().catch(() => null),
      fetchPendingQuestions().catch(() => []),
      fetchAutomations().catch(() => []),
      fetchAutomationRuns({ limit: 60 }).catch(() => []),
      fetchBgTasks().catch(() => []),
      fetchTerminals().catch(() => []),
      fetchGitStatus().catch(() => null),
      fetchWorktrees().catch(() => []),
      fetchWorkspaceTree({ maxDepth: 5, maxEntries: 1500 }).catch(() => ({ workspace: '', tree: [] })),
      fetchConditionalRules().catch(() => []),
    ]);

    if (failedEndpoints.length > 0) {
      setGlobalError(`Some Studio data failed to load (${failedEndpoints.slice(0, 3).join(', ')}${failedEndpoints.length > 3 ? ` +${failedEndpoints.length - 3} more` : ''}).`);
    }

    if (cfg) {
      setSettings(cfg);
      if (cfg.config.theme === 'dark' || cfg.config.theme === 'light' || cfg.config.theme === 'system') {
        setThemePreference(cfg.config.theme);
      }
      if (!sid && !userInteractedRef.current) {
        const nextDefault = cfg.defaultMode || h.mode;
        draftModeRef.current = nextDefault;
        setDraftMode(nextDefault);
      }
    }
    const nextSessions = sessRes.sessions ?? [];
    const nextReceipts = r.receipts ?? [];
    setSessions(nextSessions);
    setCoderView(v);
    setHumanView(hv);
    setAllowlistRules(al.rules ?? []);
    setPolicies(p.policies ?? []);
    setPolicyCatalog(
      p.catalog
      ?? (p.policies ?? []).map(pol => ({
        id: pol.id,
        policy: pol,
        active: true,
        builtIn: false,
        protected: false,
        category: 'custom' as const,
        label: pol.id,
        description: `${pol.effect} on ${pol.resource.id}`,
      })),
    );
    setReceipts(nextReceipts.slice().reverse());
    setSessionReceipts((sr.receipts ?? []).slice().reverse());
    setReceiptsTotal(r.total ?? nextReceipts.length);
    setReceiptsHasMore(Boolean(r.hasMore));
    setResources(res.resources ?? []);
    setDelegations(d.delegations ?? []);
    setViews(vw.views ?? []);
    setApprovals(ap.approvals ?? []);
    setSecrets(sc.secrets ?? []);
    setVars(vr.vars ?? []);
    setConnectors(conn.connectors ?? []);
    setMemorySnapshot(mem);
    setInstructions(inst);
    setSubagents(sub.subagents ?? []);
    setSubagentRuns(subRuns.runs ?? []);
    setWorkspaceTrust(trust);
    setPendingQuestions(questions);
    setAutomations(autos);
    setAutomationRuns(autoRuns);
    setBgTasks(tasks);
    setTerminals(terms);
    setGitStatus(gStatus);
    setGitWorktrees(gWorktrees);
    setWorkspaceTree(treeRes.tree ?? []);
    setRules(condRules);

    return { health: h, sessions: nextSessions, receipts: nextReceipts };
  }, []);

  const runtimeRefreshTimerRef = useRef<number | null>(null);
  const refreshRuntimeState = useCallback(async (includePolicies = false, sessionOverride?: string | null) => {
    const sid = sessionOverride !== undefined ? sessionOverride : activeSessionRef.current;
    const viewQuery = sid ? `/api/view?sessionId=${encodeURIComponent(sid)}` : '/api/view';
    const [sessRes, v, hv, r, sr, vw, ap, qs, al, polRes] = await Promise.all([
      apiJson<{ sessions: SessionSummaryDto[] }>('/api/sessions').catch(() => null),
      apiJson<AuthorizedViewDto>(viewQuery).catch(() => null),
      includePolicies ? apiJson<AuthorizedViewDto>('/api/view?subject=human').catch(() => null) : Promise.resolve(null),
      apiJson<{ receipts: ReceiptDto[]; total?: number; hasMore?: boolean }>('/api/receipts?limit=250').catch(() => null),
      sid
        ? apiJson<{ receipts: ReceiptDto[] }>(`/api/receipts?sessionId=${encodeURIComponent(sid)}&limit=250`).catch(() => null)
        : Promise.resolve(null),
      apiJson<{ views: AgentViewDto[] }>('/api/views').catch(() => null),
      apiJson<{ approvals: PendingApproval[] }>('/api/approvals').catch(() => null),
      fetchPendingQuestions().catch(() => null),
      includePolicies ? apiJson<{ rules: AllowlistRuleDto[] }>('/api/allowlist').catch(() => null) : Promise.resolve(null),
      includePolicies
        ? apiJson<{ policies: PolicyDto[]; catalog?: PolicyCatalogEntryDto[] }>('/api/policies').catch(() => null)
        : Promise.resolve(null),
    ]);
    if (sessRes) setSessions(sessRes.sessions ?? []);
    if (v) setCoderView(v);
    if (hv) setHumanView(hv);
    if (r) {
      setReceipts((r.receipts ?? []).slice().reverse());
      setReceiptsTotal(r.total ?? (r.receipts ?? []).length);
      setReceiptsHasMore(Boolean(r.hasMore));
    }
    if (sr) {
      setSessionReceipts((sr.receipts ?? []).slice().reverse());
    } else if (!sid) {
      setSessionReceipts([]);
    }
    if (vw) setViews(vw.views ?? []);
    if (ap) setApprovals(ap.approvals ?? []);
    if (qs) setPendingQuestions(qs);
    if (al) setAllowlistRules(al.rules ?? []);
    if (polRes) {
      setPolicies(polRes.policies ?? []);
      if (polRes.catalog) setPolicyCatalog(polRes.catalog);
    }
  }, []);

  const refreshPoliciesSlice = useCallback(async () => {
    const sid = activeSessionRef.current;
    const viewQuery = sid ? `/api/view?sessionId=${encodeURIComponent(sid)}` : '/api/view';
    const [v, hv, al, p, d] = await Promise.all([
      apiJson<AuthorizedViewDto>(viewQuery).catch(() => null),
      apiJson<AuthorizedViewDto>('/api/view?subject=human').catch(() => null),
      apiJson<{ rules: AllowlistRuleDto[] }>('/api/allowlist').catch(() => null),
      apiJson<{ policies: PolicyDto[]; catalog?: PolicyCatalogEntryDto[] }>('/api/policies').catch(() => null),
      apiJson<{ delegations: DelegationDto[] }>('/api/delegations').catch(() => null),
    ]);
    if (v) setCoderView(v);
    if (hv) setHumanView(hv);
    if (al) setAllowlistRules(al.rules ?? []);
    if (p) {
      setPolicies(p.policies ?? []);
      if (p.catalog) setPolicyCatalog(p.catalog);
    }
    if (d) setDelegations(d.delegations ?? []);
  }, []);

  const refreshSecretsSlice = useCallback(async () => {
    const [sc, vr, res, cfg] = await Promise.all([
      apiJson<{ secrets: SecretMetaDto[] }>('/api/secrets').catch(() => null),
      apiJson<{ vars: VarDto[] }>('/api/vars').catch(() => null),
      apiJson<{ resources: ResourceDto[] }>('/api/resources').catch(() => null),
      apiJson<StudioSettingsDto>('/api/config').catch(() => null),
    ]);
    if (sc) setSecrets(sc.secrets ?? []);
    if (vr) setVars(vr.vars ?? []);
    if (res) setResources(res.resources ?? []);
    if (cfg) setSettings(cfg);
  }, []);

  const refreshConnectorsSlice = useCallback(async () => {
    const sid = activeSessionRef.current;
    const viewQuery = sid ? `/api/view?sessionId=${encodeURIComponent(sid)}` : '/api/view';
    const [conn, v, hv, p, res] = await Promise.all([
      apiJson<{ connectors: ConnectorDto[] }>('/api/connectors').catch(() => null),
      apiJson<AuthorizedViewDto>(viewQuery).catch(() => null),
      apiJson<AuthorizedViewDto>('/api/view?subject=human').catch(() => null),
      apiJson<{ policies: PolicyDto[]; catalog?: PolicyCatalogEntryDto[] }>('/api/policies').catch(() => null),
      apiJson<{ resources: ResourceDto[] }>('/api/resources').catch(() => null),
    ]);
    if (conn) setConnectors(conn.connectors ?? []);
    if (v) setCoderView(v);
    if (hv) setHumanView(hv);
    if (p) {
      setPolicies(p.policies ?? []);
      if (p.catalog) setPolicyCatalog(p.catalog);
    }
    if (res) setResources(res.resources ?? []);
  }, []);

  const scheduleRuntimeRefresh = useCallback((includePolicies = false) => {
    pendingIncludePoliciesRef.current = pendingIncludePoliciesRef.current || includePolicies;
    if (runtimeRefreshTimerRef.current !== null) {
      window.clearTimeout(runtimeRefreshTimerRef.current);
    }
    runtimeRefreshTimerRef.current = window.setTimeout(() => {
      runtimeRefreshTimerRef.current = null;
      const withPolicies = pendingIncludePoliciesRef.current;
      pendingIncludePoliciesRef.current = false;
      void refreshRuntimeState(withPolicies);
    }, 150);
  }, [refreshRuntimeState]);

  const loadSession = useCallback(async (
    sessionId: string,
    knownReversible?: Set<string>,
    options?: { preserveNav?: boolean },
  ) => {
    const seq = ++loadSeqRef.current;
    try {
      const [detail, sr, usageRec, plan, steps, wtPath, hier] = await Promise.all([
        apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(sessionId)}`),
        apiJson<{ receipts: ReceiptDto[] }>(`/api/receipts?sessionId=${encodeURIComponent(sessionId)}&limit=250`).catch(() => null),
        fetchSessionUsage(sessionId).catch(() => null),
        fetchSessionPlan(sessionId).catch(() => null),
        fetchSessionSteps(sessionId).catch(() => null),
        fetchSessionWorktree(sessionId).catch(() => null),
        fetchSubagentHierarchy(sessionId).catch(() => []),
      ]);
      if (seq !== loadSeqRef.current) return;
      activeSessionRef.current = sessionId;
      setActiveSessionId(sessionId);
      setSessionTitle(detail.title || 'New Chat');
      chatModeRef.current = detail.approvalMode;
      setChatMode(detail.approvalMode);
      streamingTextRef.current = '';
      streamingReasoningRef.current = '';
      setStreamingText('');
      setStreamingReasoning('');
      const mergedReversible = new Set<string>(knownReversible ?? reversibleIdsRef.current);
      if (sr) {
        const list = sr.receipts ?? [];
        setSessionReceipts(list.slice().reverse());
        for (const rec of list) {
          if (rec.reversibleBy && rec.status === 'succeeded' && !rec.reversedAt) {
            mergedReversible.add(rec.id);
          } else if (rec.reversedAt) {
            mergedReversible.delete(rec.id);
          }
        }
      }
      setFeed(eventsToFeed(detail.events, mergedReversible));
      setQueuedBySession(prev => ({
        ...prev,
        [sessionId]: Array.isArray(detail.queuedMessages) ? detail.queuedMessages : [],
      }));
      if (usageRec) {
        setSessionUsageRecords(prev => ({ ...prev, [sessionId]: usageRec }));
        setSessionUsage(prev => ({
          ...prev,
          [sessionId]: {
            inputTokens: usageRec.inputTokens,
            outputTokens: usageRec.outputTokens,
            cachedTokens: usageRec.cacheReadTokens,
            cacheCreationTokens: usageRec.cacheCreationTokens,
          },
        }));
      }
      if (plan) setSessionPlans(prev => ({ ...prev, [sessionId]: plan }));
      if (steps) setSessionStepsMap(prev => ({ ...prev, [sessionId]: steps }));
      if (wtPath) {
        setSessionWorktrees(prev => ({ ...prev, [sessionId]: wtPath }));
      } else {
        setSessionWorktrees(prev => {
          if (!(sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
      }
      setSubagentHierarchy(hier);
      if (!options?.preserveNav) setNav('chat');
      setMobileSidebarOpen(false);
      const v = await apiJson<AuthorizedViewDto>(`/api/view?sessionId=${encodeURIComponent(sessionId)}`).catch(() => null);
      if (seq === loadSeqRef.current && v) setCoderView(v);
    } catch (err) {
      if (seq === loadSeqRef.current) {
        reportError(err, 'Failed to load chat session');
      }
    }
  }, [reportError]);

  const loadSecondarySession = useCallback(async (sessionId: string) => {
    try {
      const detail = await apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(sessionId)}`);
      secondarySessionRef.current = sessionId;
      setSecondarySessionId(sessionId);
      setSecondaryTitle(detail.title || 'Chat');
      secondaryStreamingRef.current = '';
      setSecondaryStreamingText('');
      setSecondaryFeed(eventsToFeed(detail.events, reversibleIdsRef.current));
    } catch (err) {
      reportError(err, 'Failed to load secondary chat');
    }
  }, [reportError]);

  // Lazy load right-panel data on tab open
  useEffect(() => {
    if (!authChecked || authNeeded) return;
    if (activeRightTab === 'review') void refreshGitSlice();
    else if (activeRightTab === 'files') void refreshWorkspaceTreeSlice();
    else if (activeRightTab === 'terminal') void refreshTerminalsAndTasksSlice();
    else if (activeRightTab === 'browser') void refreshBrowserSlice();
    else if (activeRightTab === 'plan') void refreshPlanSwarmSlice();
    else if (activeRightTab === 'subagents') void refreshSubagentsSlice();
  }, [
    activeRightTab,
    authChecked,
    authNeeded,
    refreshGitSlice,
    refreshWorkspaceTreeSlice,
    refreshTerminalsAndTasksSlice,
    refreshBrowserSlice,
    refreshPlanSwarmSlice,
    refreshSubagentsSlice,
  ]);

  useEffect(() => {
    if (!authChecked || authNeeded) return;
    if (nav === 'inbox') void refreshInboxSlice();
    else if (nav === 'automations') void refreshAutomationsSlice();
  }, [nav, authChecked, authNeeded, refreshInboxSlice, refreshAutomationsSlice]);

  const resetForWorkspaceSwitch = useCallback(async (notice?: string, targetWorkspace?: string) => {
    if (targetWorkspace && workspaceSwitchInFlightRef.current === targetWorkspace) return;
    workspaceSwitchInFlightRef.current = targetWorkspace ?? '__switching__';
    loadSeqRef.current += 1;
    try {
      activeSessionRef.current = null;
      secondarySessionRef.current = null;
      streamingTextRef.current = '';
      streamingReasoningRef.current = '';
      secondaryStreamingRef.current = '';
      setActiveSessionId(null);
      setSecondarySessionId(null);
      setSecondaryFeed([]);
      setSecondaryStreamingText('');
      setSessionTitle('New Chat');
      setFeed([]);
      setSessionReceipts([]);
      setSessionUsage({});
      setSessionUsageRecords({});
      setSessionContextFill({});
      setSessionPlans({});
      setSessionStepsMap({});
      setSessionWorktrees({});
      setStreamingText('');
      setStreamingReasoning('');
      setRunningSessions(new Set());
      setQueuedBySession({});
      setSubagentRuns([]);
      setSubagentHierarchy([]);
      setApprovals([]);
      setPendingQuestions([]);
      setViews([]);
      setTerminals([]);
      setTerminalBuffers({});
      setBgTasks([]);
      setBgTaskOutputs({});
      setBrowserState(null);
      setPreviewTargets([]);
      setGitDiffs([]);
      setGlobalError(null);
      setNav('chat');
      setMobileSidebarOpen(false);

      const snap = await refreshAll(null);
      if (snap?.health) {
        setDraftMode(snap.health.mode);
        setChatMode(snap.health.mode);
        if (snap.health.workspace) lastWorkspacePathRef.current = snap.health.workspace;
      }
      const first = snap?.sessions[0];
      if (first) {
        const revSet = new Set(
          (snap?.receipts ?? []).filter(r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt).map(r => r.id),
        );
        await loadSession(first.runId, revSet);
      }
      if (notice) flashNotice(notice);
    } finally {
      window.setTimeout(() => {
        workspaceSwitchInFlightRef.current = null;
      }, 400);
    }
  }, [flashNotice, loadSession, refreshAll]);

  // Initial workspace bootstrap
  useEffect(() => {
    let mounted = true;
    void (async () => {
      const snap = await refreshAll(null);
      if (!mounted || !snap) return;
      if (snap.health.authRequired && snap.health.authenticated === false) return;
      if (!userInteractedRef.current) {
        setDraftMode(snap.health.mode);
        setChatMode(snap.health.mode);
        const first = snap.sessions[0];
        if (first && !activeSessionRef.current) {
          const revSet = new Set(
            snap.receipts.filter(r => r.reversibleBy && r.status === 'succeeded' && !r.reversedAt).map(r => r.id),
          );
          await loadSession(first.runId, revSet);
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, [refreshAll, loadSession]);

  // Live SSE Event Stream (including all Wave 3 events + Split View + Web Notifications)
  useEffect(() => {
    if (!authChecked || authNeeded) return;

    let pendingTextDelta = '';
    let pendingReasoningDelta = '';
    let pendingSecondaryTextDelta = '';
    const pendingToolProgress = new Map<string, string>();
    let deltaRafId: number | null = null;
    const cancelPendingDeltaFlush = () => {
      if (deltaRafId !== null) {
        window.cancelAnimationFrame(deltaRafId);
        deltaRafId = null;
      }
      pendingTextDelta = '';
      pendingReasoningDelta = '';
      pendingSecondaryTextDelta = '';
      pendingToolProgress.clear();
    };
    const flushDeltas = () => {
      deltaRafId = null;
      if (pendingTextDelta) {
        const chunk = pendingTextDelta;
        pendingTextDelta = '';
        setStreamingText(prev => prev + chunk);
      }
      if (pendingReasoningDelta) {
        const chunk = pendingReasoningDelta;
        pendingReasoningDelta = '';
        setStreamingReasoning(prev => prev + chunk);
      }
      if (pendingSecondaryTextDelta) {
        const chunk = pendingSecondaryTextDelta;
        pendingSecondaryTextDelta = '';
        setSecondaryStreamingText(prev => prev + chunk);
      }
      if (pendingToolProgress.size > 0) {
        const batch = new Map(pendingToolProgress);
        pendingToolProgress.clear();
        setFeed(prev => {
          let changed = false;
          const copy = [...prev];
          for (const [callId, chunkText] of batch) {
            const idx = copy.findIndex(item => item.id === `tool-${callId}`);
            if (idx < 0) continue;
            const existing = copy[idx]!;
            const combined = `${existing.toolOutput ?? ''}${chunkText}`;
            const capped = combined.length > 16000 ? combined.slice(-16000) : combined;
            copy[idx] = { ...existing, toolOutput: capped };
            changed = true;
          }
          return changed ? copy : prev;
        });
      }
    };
    const scheduleDeltaFlush = () => {
      if (deltaRafId === null) {
        deltaRafId = window.requestAnimationFrame(flushDeltas);
      }
    };

    setSseStatus(sseHasConnectedOnceRef.current ? 'reconnecting' : 'connecting');
    const es = new EventSource('/api/events', { withCredentials: true });
    es.onopen = () => {
      const wasReconnect = sseHasConnectedOnceRef.current;
      sseHasConnectedOnceRef.current = true;
      setSseStatus('connected');
      if (wasReconnect) {
        void refreshRuntimeState(true);
        const sid = activeSessionRef.current;
        if (sid) void loadSession(sid, undefined, { preserveNav: true });
      }
    };
    es.onerror = () => {
      setSseStatus('reconnecting');
      if (es.readyState === EventSource.CLOSED) {
        void apiJson<HealthDto>('/api/health')
          .then(h => {
            if (h.authRequired && h.authenticated === false) {
              setAuthNeeded(true);
            } else {
              setGlobalError('Live event stream closed by server (connection limit or restart). Click Retry now to reconnect.');
            }
          })
          .catch(() => {});
      }
    };
    es.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        const currentSid = activeSessionRef.current;
        const secSid = secondarySessionRef.current;

        if (msg.type === 'connected') {
          setSseStatus('connected');
          if (Array.isArray(msg.runningSessionIds)) setRunningSessions(new Set(msg.runningSessionIds));
          if (Array.isArray(msg.subagentRuns)) setSubagentRuns(msg.subagentRuns as SubagentRunDto[]);
          if (typeof msg.workspace === 'string' && msg.workspace) lastWorkspacePathRef.current = msg.workspace;
        } else if (msg.type === 'subagent_run_updated' && msg.run) {
          const updatedRun = msg.run as SubagentRunDto;
          setSubagentRuns(prev => {
            const next = prev.filter(r => r.runId !== updatedRun.runId);
            next.push(updatedRun);
            next.sort((a, b) => {
              if (a.status === 'running' && b.status !== 'running') return -1;
              if (b.status === 'running' && a.status !== 'running') return 1;
              return b.startedAt.localeCompare(a.startedAt);
            });
            return next;
          });
          if (updatedRun.status !== 'running') scheduleRuntimeRefresh(false);
        } else if (msg.type === 'subagent_finished') {
          const updatedRun = msg.run as SubagentRunDto | undefined;
          if (updatedRun) {
            setSubagentRuns(prev => {
              const next = prev.filter(r => r.runId !== updatedRun.runId);
              next.push(updatedRun);
              next.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
              return next;
            });
          }
          sendWebNotification(
            'Subagent finished',
            `${msg.displayName || msg.name || 'Subagent'} (${msg.status ?? 'completed'})`,
            () => {
              setNav('chat');
              setActiveRightTab('subagents');
            },
          );
          scheduleRuntimeRefresh(false);
        } else if (msg.type === 'workspace_changed') {
          const nextPath = typeof msg.workspace === 'string' ? msg.workspace : undefined;
          if (nextPath && (nextPath === lastWorkspacePathRef.current || workspaceSwitchInFlightRef.current === nextPath)) return;
          void resetForWorkspaceSwitch(msg.workspaceName ? `Opened ${msg.workspaceName}` : undefined, nextPath);
        } else if (msg.type === 'session_started' && msg.sessionId) {
          setRunningSessions(prev => new Set(prev).add(msg.sessionId));
          if (msg.sessionId === currentSid && msg.mode) setChatMode(msg.mode as ApprovalMode);
          if (msg.sessionId === currentSid && msg.fromQueueId) {
            const drainedPrompt = typeof msg.prompt === 'string' ? msg.prompt : '';
            const drainedAttachments = Array.isArray(msg.attachments) ? (msg.attachments as MessageAttachmentDto[]) : undefined;
            if (drainedPrompt || (drainedAttachments && drainedAttachments.length > 0)) {
              setFeed(prev => {
                if (prev.some(item => item.id === `q-u-${msg.fromQueueId}`)) return prev;
                return [
                  ...prev,
                  {
                    id: `q-u-${msg.fromQueueId}`,
                    kind: 'user',
                    text: drainedPrompt,
                    ...(drainedAttachments && drainedAttachments.length > 0 ? { attachments: drainedAttachments } : {}),
                    ...(typeof msg.modelId === 'string' ? { modelId: msg.modelId } : {}),
                    ...(typeof msg.modelLabel === 'string' ? { modelLabel: msg.modelLabel } : {}),
                    ...(typeof msg.thinkingLevel === 'string' ? { thinkingLevel: msg.thinkingLevel as ThinkingLevel } : {}),
                  },
                ];
              });
            }
          }
        } else if (msg.type === 'queue_updated' && msg.sessionId) {
          setQueuedBySession(prev => ({
            ...prev,
            [msg.sessionId]: Array.isArray(msg.queue) ? (msg.queue as QueuedMessageDto[]) : [],
          }));
        } else if (msg.type === 'steer_queued' && msg.sessionId === currentSid) {
          flashNotice('Mid-run steer queued for next model step.');
        } else if (msg.type === 'text_delta') {
          if (msg.sessionId === currentSid) {
            streamingTextRef.current += msg.text;
            pendingTextDelta += msg.text;
            scheduleDeltaFlush();
          }
          if (msg.sessionId === secSid && secSid !== currentSid) {
            secondaryStreamingRef.current += msg.text;
            pendingSecondaryTextDelta += msg.text;
            scheduleDeltaFlush();
          }
        } else if (msg.type === 'reasoning_delta' && msg.sessionId === currentSid) {
          streamingReasoningRef.current += msg.text;
          pendingReasoningDelta += msg.text;
          scheduleDeltaFlush();
        } else if (msg.type === 'tool_start' && msg.sessionId === currentSid) {
          cancelPendingDeltaFlush();
          const parsedPre = extractThinkBlocks(streamingTextRef.current);
          const combinedReasoning = [streamingReasoningRef.current.trim(), parsedPre.reasoning].filter(Boolean).join('\n\n');
          streamingTextRef.current = '';
          streamingReasoningRef.current = '';
          setStreamingText('');
          setStreamingReasoning('');
          const nextToolItem: FeedItem = {
            id: `tool-${msg.callId}`,
            kind: 'tool',
            callId: msg.callId,
            text: summarizeToolAction(msg.name, msg.arguments),
            toolName: msg.name,
            toolArgs: msg.arguments,
            toolStatus: 'running',
          };
          if (parsedPre.text || combinedReasoning) {
            setFeed(prev => [
              ...prev,
              {
                id: `pre-tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                kind: 'assistant',
                text: parsedPre.text,
                ...(combinedReasoning ? { reasoning: combinedReasoning } : {}),
              },
              nextToolItem,
            ]);
          } else {
            setFeed(prev => [...prev, nextToolItem]);
          }
        } else if (msg.type === 'tool_progress' && msg.sessionId === currentSid) {
          const chunkText = typeof msg.chunk?.text === 'string' ? msg.chunk.text : '';
          if (chunkText && typeof msg.callId === 'string') {
            const existing = pendingToolProgress.get(msg.callId) ?? '';
            const combined = `${existing}${chunkText}`;
            pendingToolProgress.set(msg.callId, combined.length > 16000 ? combined.slice(-16000) : combined);
            scheduleDeltaFlush();
          }
        } else if (msg.type === 'tool_end') {
          if (typeof msg.callId === 'string') pendingToolProgress.delete(msg.callId);
          if (msg.sessionId === currentSid) {
            setFeed(prev => {
              const idx = prev.findIndex(item => item.id === `tool-${msg.callId}`);
              const subagentRunId = msg.name === 'harness.subagent.run'
                ? extractSubagentRunId(msg.observation)
                : undefined;
              const updated: FeedItem = {
                id: `tool-${msg.callId}`,
                kind: 'tool',
                callId: msg.callId,
                text: summarizeToolAction(msg.name, idx >= 0 ? prev[idx]!.toolArgs : undefined),
                toolName: msg.name,
                toolArgs: idx >= 0 ? prev[idx]!.toolArgs : undefined,
                toolOutput: msg.observation,
                toolStatus:
                  msg.receipt?.status === 'succeeded'
                    ? 'succeeded'
                    : msg.receipt?.status === 'denied'
                      ? 'denied'
                      : 'failed',
                receiptId: msg.receipt?.id,
                reversible: Boolean(msg.receipt?.reversibleBy && msg.receipt?.status === 'succeeded' && !msg.receipt?.reversedAt),
                ...(subagentRunId ? { subagentRunId } : {}),
              };
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = updated;
                return copy;
              }
              return [...prev, updated];
            });
          }
          scheduleRuntimeRefresh(false);
        } else if (msg.type === 'approval_required') {
          setApprovals(prev => {
            if (prev.some(a => a.approval.requestId === msg.approval.requestId)) return prev;
            return [...prev, { sessionId: msg.sessionId, approval: msg.approval }];
          });
          const cap = msg.approval?.capability?.id ?? 'action';
          const subTag = msg.approval?.subagentName ? ` [${msg.approval.subagentName}]` : '';
          sendWebNotification(
            'Approval required',
            `${cap}${subTag} needs your confirmation.`,
            () => {
              if (msg.sessionId) void loadSession(msg.sessionId);
              else setNav('inbox');
            },
          );
        } else if (msg.type === 'approval_resolved') {
          setApprovals(prev => prev.filter(a => a.approval.requestId !== msg.requestId));
          scheduleRuntimeRefresh(true);
        } else if (msg.type === 'ask_user_pending' && msg.question) {
          const q = msg.question as PendingAskUser;
          setPendingQuestions(prev => (prev.some(item => item.id === q.id) ? prev : [...prev, q]));
          sendWebNotification(
            'Grantbound needs your input',
            q.title || 'An agent asked a clarifying question.',
            () => {
              if (q.sessionId) void loadSession(q.sessionId);
              else setNav('inbox');
            },
          );
        } else if (msg.type === 'ask_user_resolved' && msg.questionId) {
          setPendingQuestions(prev => prev.filter(q => q.id !== msg.questionId));
        } else if (msg.type === 'plan_updated' && msg.sessionId && msg.plan) {
          setSessionPlans(prev => ({ ...prev, [msg.sessionId]: msg.plan as SessionPlan }));
        } else if (msg.type === 'steps_updated' && msg.sessionId && msg.steps) {
          setSessionStepsMap(prev => ({ ...prev, [msg.sessionId]: msg.steps as SessionStepsState }));
        } else if (msg.type === 'browser_update' && msg.state) {
          setBrowserState(msg.state as BrowserSessionStateDto);
        } else if (msg.type === 'terminal_created' && msg.terminal && typeof (msg.terminal as TerminalSessionDto).id === 'string') {
          const created = msg.terminal as TerminalSessionDto;
          setTerminals(prev => (prev.some(t => t.id === created.id) ? prev : [...prev, created]));
          if (typeof created.buffer === 'string' && created.buffer) {
            setTerminalBuffers(prev => ({
              ...prev,
              [created.id]: prev[created.id] ? prev[created.id] : created.buffer!,
            }));
          }
        } else if (msg.type === 'terminal_data' && typeof msg.id === 'string' && typeof msg.data === 'string') {
          setTerminalBuffers(prev => {
            const combined = `${prev[msg.id] ?? ''}${msg.data}`;
            return {
              ...prev,
              [msg.id]: combined.length > MAX_TERM_BUF_CHARS ? combined.slice(-MAX_TERM_BUF_CHARS) : combined,
            };
          });
        } else if (msg.type === 'terminal_exit' && typeof msg.id === 'string') {
          setTerminals(prev =>
            prev.map(t => (t.id === msg.id ? { ...t, status: 'exited', exitCode: msg.exitCode ?? null } : t)),
          );
        } else if (msg.type === 'terminal_closed' && typeof msg.id === 'string') {
          setTerminals(prev => prev.filter(t => t.id !== msg.id));
          setTerminalBuffers(prev => {
            const next = { ...prev };
            delete next[msg.id];
            return next;
          });
        } else if (msg.type === 'bg_task_update' && msg.task) {
          const updatedTask = msg.task as BackgroundTaskDto;
          setBgTasks(prev => {
            const next = prev.filter(t => t.id !== updatedTask.id);
            next.unshift(updatedTask);
            return next;
          });
          if (typeof msg.chunk === 'string' && msg.chunk) {
            setBgTaskOutputs(prev => {
              const combined = `${prev[updatedTask.id] ?? ''}${msg.chunk}`;
              return {
                ...prev,
                [updatedTask.id]: combined.length > MAX_TERM_BUF_CHARS ? combined.slice(-MAX_TERM_BUF_CHARS) : combined,
              };
            });
          }
          if (Array.isArray(msg.newUrls) && msg.newUrls.length > 0) {
            void fetchPreviewPorts().then(setPreviewTargets).catch(() => {});
          }
        } else if (msg.type === 'automation_run' && msg.run) {
          const runRec = msg.run as AutomationRunRecordDto;
          setAutomationRuns(prev => {
            const next = prev.filter(r => r.id !== runRec.id);
            next.unshift(runRec);
            return next.slice(0, 120);
          });
          if (msg.automation) {
            const auto = msg.automation as AutomationRecordDto;
            setAutomations(prev => {
              const idx = prev.findIndex(a => a.id === auto.id);
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = auto;
                return copy;
              }
              return [auto, ...prev];
            });
          }
        } else if (msg.type === 'usage_updated' && msg.sessionId) {
          const u = msg.usage as { inputTokens?: number; outputTokens?: number; cachedTokens?: number; cacheCreationTokens?: number } | undefined;
          if (u) {
            setSessionUsage(prev => ({
              ...prev,
              [msg.sessionId]: {
                inputTokens: u.inputTokens ?? prev[msg.sessionId]?.inputTokens ?? 0,
                outputTokens: u.outputTokens ?? prev[msg.sessionId]?.outputTokens ?? 0,
                cachedTokens: u.cachedTokens ?? prev[msg.sessionId]?.cachedTokens ?? 0,
                cacheCreationTokens: u.cacheCreationTokens ?? prev[msg.sessionId]?.cacheCreationTokens ?? 0,
              },
            }));
            setSessionUsageRecords(prev => {
              const existing = prev[msg.sessionId];
              return {
                ...prev,
                [msg.sessionId]: {
                  sessionId: msg.sessionId,
                  model: existing?.model,
                  inputTokens: u.inputTokens ?? existing?.inputTokens ?? 0,
                  outputTokens: u.outputTokens ?? existing?.outputTokens ?? 0,
                  cacheReadTokens: u.cachedTokens ?? existing?.cacheReadTokens ?? 0,
                  cacheCreationTokens: u.cacheCreationTokens ?? existing?.cacheCreationTokens ?? 0,
                  estimatedUsd: typeof msg.estimatedUsd === 'number' ? msg.estimatedUsd : (existing?.estimatedUsd ?? 0),
                  updatedAt: new Date().toISOString(),
                  contextFill: msg.contextFill as ContextFillDto | undefined,
                },
              };
            });
          }
          if (msg.contextFill) {
            setSessionContextFill(prev => ({ ...prev, [msg.sessionId]: msg.contextFill as ContextFillDto }));
          }
        } else if (msg.type === 'view_emitted' && msg.view) {
          setViews(prev => {
            const idx = prev.findIndex(v => v.id === msg.view.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = msg.view;
              return next;
            }
            return [...prev, msg.view];
          });
          scheduleRuntimeRefresh(true);
        } else if (msg.type === 'view_dismissed' && msg.viewId) {
          setViews(prev => prev.filter(v => v.id !== msg.viewId));
        } else if (msg.type === 'view_invalidated') {
          scheduleRuntimeRefresh(true);
        } else if (msg.type === 'run_finished') {
          if (msg.sessionId) {
            setRunningSessions(prev => {
              const next = new Set(prev);
              next.delete(msg.sessionId);
              return next;
            });
            const u = msg.result?.usage as Partial<TokenUsageDto> | undefined;
            if (u && (typeof u.inputTokens === 'number' || typeof u.outputTokens === 'number')) {
              setSessionUsage(prev => {
                const cur = prev[msg.sessionId] ?? { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
                return {
                  ...prev,
                  [msg.sessionId]: {
                    inputTokens: cur.inputTokens + (u.inputTokens ?? 0),
                    outputTokens: cur.outputTokens + (u.outputTokens ?? 0),
                    cachedTokens: cur.cachedTokens + (u.cachedTokens ?? 0),
                  },
                };
              });
            }
            if (msg.result?.stopReason !== 'awaiting_approval') {
              sendWebNotification(
                msg.result?.error ? 'Task failed' : 'Task completed',
                typeof msg.result?.text === 'string' && msg.result.text.trim()
                  ? msg.result.text.trim().slice(0, 140)
                  : 'Grantbound finished its run.',
                () => {
                  if (msg.sessionId) void loadSession(msg.sessionId);
                },
              );
            }
          }
          if (msg.sessionId === currentSid) {
            cancelPendingDeltaFlush();
            const rawFinal = (typeof msg.result?.text === 'string' && msg.result.text.trim())
              ? msg.result.text
              : streamingTextRef.current;
            const parsedFinal = extractThinkBlocks(rawFinal);
            const combinedReasoning = [streamingReasoningRef.current.trim(), parsedFinal.reasoning].filter(Boolean).join('\n\n');
            streamingTextRef.current = '';
            streamingReasoningRef.current = '';
            setStreamingText('');
            setStreamingReasoning('');
            if (parsedFinal.text || combinedReasoning) {
              setFeed(prev => [
                ...prev,
                {
                  id: `fin-${Date.now()}`,
                  kind: 'assistant',
                  text: parsedFinal.text,
                  ...(combinedReasoning ? { reasoning: combinedReasoning } : {}),
                  ...(typeof msg.modelId === 'string' ? { modelId: msg.modelId } : {}),
                  ...(typeof msg.modelLabel === 'string' ? { modelLabel: msg.modelLabel } : {}),
                  ...(typeof msg.thinkingLevel === 'string' ? { thinkingLevel: msg.thinkingLevel as ThinkingLevel } : {}),
                },
              ]);
            }
            // Refresh session detail silently to keep event indices accurate for Fork/Rewind/Edit
            if (currentSid) {
              void apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(currentSid)}`)
                .then(detail => {
                  if (activeSessionRef.current === currentSid) {
                    setFeed(eventsToFeed(detail.events, reversibleIdsRef.current));
                  }
                })
                .catch(() => {});
            }
          }
          if (msg.sessionId === secSid && secSid !== currentSid) {
            const rawFinal = (typeof msg.result?.text === 'string' && msg.result.text.trim())
              ? msg.result.text
              : secondaryStreamingRef.current;
            const parsedFinal = extractThinkBlocks(rawFinal);
            secondaryStreamingRef.current = '';
            setSecondaryStreamingText('');
            if (parsedFinal.text) {
              setSecondaryFeed(prev => [...prev, { id: `sec-fin-${Date.now()}`, kind: 'assistant', text: parsedFinal.text }]);
            }
          }
          scheduleRuntimeRefresh(false);
        } else if (msg.type === 'error') {
          if (msg.sessionId) {
            setRunningSessions(prev => {
              const next = new Set(prev);
              next.delete(msg.sessionId);
              return next;
            });
          }
          if (!msg.sessionId || msg.sessionId === currentSid) {
            cancelPendingDeltaFlush();
            streamingTextRef.current = '';
            streamingReasoningRef.current = '';
            setStreamingText('');
            setStreamingReasoning('');
            setFeed(prev => [...prev, { id: `err-${Date.now()}`, kind: 'error', text: msg.message }]);
          }
        }
      } catch {
        // ignore SSE parse errors
      }
    };
    return () => {
      cancelPendingDeltaFlush();
      if (runtimeRefreshTimerRef.current !== null) window.clearTimeout(runtimeRefreshTimerRef.current);
      es.close();
    };
  }, [authChecked, authNeeded, refreshRuntimeState, scheduleRuntimeRefresh, loadSession, resetForWorkspaceSwitch, sseEpoch, flashNotice, sendWebNotification]);

  // Unlock session with token
  const handleUnlockSession = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) return;
    setAuthSubmitting(true);
    setAuthError(null);
    try {
      await apiJson('/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: trimmed }),
      });
      setTokenInput('');
      setAuthNeeded(false);
      setGlobalError(null);
      setSseEpoch(n => n + 1);
      await refreshAll(null);
      flashNotice('Session unlocked.');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Invalid session token');
    } finally {
      setAuthSubmitting(false);
    }
  };

  // Workspace switching & project creation
  const handleSwitchWorkspace = useCallback(async (path: string, options?: { create?: boolean }) => {
    setGlobalError(null);
    workspaceSwitchInFlightRef.current = path;
    try {
      const res = await apiJson<{ workspace: string; workspaceName: string }>('/api/workspace/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, create: options?.create }),
      });
      workspaceSwitchInFlightRef.current = null;
      await resetForWorkspaceSwitch(`Opened ${res.workspaceName}`, res.workspace);
    } finally {
      if (workspaceSwitchInFlightRef.current === path) workspaceSwitchInFlightRef.current = null;
    }
  }, [resetForWorkspaceSwitch]);

  const handleCreateProject = useCallback(async (payload: { parentDir: string; name: string; initGit: boolean }) => {
    setGlobalError(null);
    workspaceSwitchInFlightRef.current = '__creating__';
    try {
      const res = await apiJson<{ workspace: string; workspaceName: string; gitInitialized?: boolean }>('/api/workspace/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      workspaceSwitchInFlightRef.current = null;
      await resetForWorkspaceSwitch(
        res.gitInitialized ? `Created project ${res.workspaceName} (git initialized)` : `Created project ${res.workspaceName}`,
        res.workspace,
      );
    } finally {
      if (workspaceSwitchInFlightRef.current === '__creating__') workspaceSwitchInFlightRef.current = null;
    }
  }, [resetForWorkspaceSwitch]);

  const handleRemoveProject = useCallback(async (path: string) => {
    setGlobalError(null);
    const res = await apiJson<{
      ok: boolean;
      deletedName: string;
      switched: boolean;
      workspace: string;
      workspaceName: string;
      recentWorkspaces?: string[];
    }>('/api/workspace/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (res.switched) {
      await resetForWorkspaceSwitch(
        `Removed "${res.deletedName}" from Studio project list and switched to ${res.workspaceName}.`,
        res.workspace,
      );
    } else {
      if (Array.isArray(res.recentWorkspaces)) {
        setSettings(prev => (prev ? { ...prev, recentWorkspaces: res.recentWorkspaces! } : prev));
      } else {
        const cfg = await apiJson<StudioSettingsDto>('/api/config').catch(() => null);
        if (cfg) setSettings(cfg);
      }
      flashNotice(`Removed "${res.deletedName}" from Studio project list.`);
    }
  }, [flashNotice, resetForWorkspaceSwitch]);

  const handleOpenFolder = useCallback(() => {
    if (window.grantboundDesktop?.openWorkspace) {
      void window.grantboundDesktop.openWorkspace().then(
        res => {
          if (res && !res.canceled && res.workspace) {
            void resetForWorkspaceSwitch(`Opened ${basenamePath(res.workspace)}`, res.workspace);
          }
        },
        err => reportError(err, 'Failed to open folder'),
      );
      return;
    }
    setWorkspaceModal('open');
  }, [reportError, resetForWorkspaceSwitch]);

  const handleNewProject = useCallback(() => setWorkspaceModal('create'), []);

  const handleSwitchWorkspaceFromSidebar = useCallback((dir: string) => {
    void handleSwitchWorkspace(dir).catch(err => reportError(err, `Failed to switch to ${dir}`));
  }, [handleSwitchWorkspace, reportError]);

  const handleTrustWorkspace = async () => {
    setTrustBusy(true);
    try {
      const updated = await setWorkspaceTrustApi(true);
      setWorkspaceTrust(updated);
      const currentSid = activeSessionRef.current;
      if (currentSid) {
        const detail = await apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(currentSid)}`).catch(() => null);
        if (detail && activeSessionRef.current === currentSid) {
          chatModeRef.current = detail.approvalMode;
          setChatMode(detail.approvalMode);
        }
      }
      await refreshRuntimeState(true, currentSid);
      flashNotice('Workspace marked as trusted.');
    } catch (err) {
      reportError(err, 'Failed to trust workspace');
    } finally {
      setTrustBusy(false);
    }
  };

  // Chat Actions
  const handleNewChat = useCallback(() => {
    userInteractedRef.current = true;
    loadSeqRef.current += 1;
    const defaultM = settings?.defaultMode ?? health?.mode ?? 'ask';
    activeSessionRef.current = null;
    streamingTextRef.current = '';
    streamingReasoningRef.current = '';
    setActiveSessionId(null);
    setSessionTitle('New Chat');
    draftModeRef.current = defaultM;
    chatModeRef.current = defaultM;
    setDraftMode(defaultM);
    setChatMode(defaultM);
    setFeed([]);
    setSessionReceipts([]);
    setStreamingText('');
    setStreamingReasoning('');
    setNav('chat');
    setMobileSidebarOpen(false);
  }, [health?.mode, settings?.defaultMode]);

  const handleToggleSplitView = useCallback(() => {
    setSplitViewOpen(prev => {
      const next = !prev;
      if (next && !secondarySessionRef.current) {
        const other = sessions.find(s => s.runId !== activeSessionRef.current) ?? sessions[0];
        if (other) void loadSecondarySession(other.runId);
      }
      return next;
    });
  }, [sessions, loadSecondarySession]);

  // Global Keyboard Shortcuts + Desktop IPC (`onShortcut`, `onNavigate`)
  const openPaletteWithMode = useCallback((mode: CommandPaletteMode) => {
    setPaletteMode(mode);
    setPaletteOpen(true);
  }, []);

  const handleShortcutAction = useCallback((shortcut: DesktopShortcutId) => {
    if (shortcut === 'command-palette') {
      openPaletteWithMode('all');
    } else if (shortcut === 'quick-open-file') {
      openPaletteWithMode('files');
    } else if (shortcut === 'new-chat') {
      handleNewChat();
    } else if (shortcut === 'toggle-sidebar') {
      setSidebarCollapsed(v => !v);
    } else if (shortcut === 'toggle-terminal') {
      setNav('chat');
      setActiveRightTab(prev => (prev === 'terminal' ? 'none' : 'terminal'));
    } else if (shortcut === 'toggle-split-view') {
      setNav('chat');
      handleToggleSplitView();
    } else if (shortcut === 'open-inbox') {
      setNav('inbox');
    }
  }, [handleNewChat, handleToggleSplitView, openPaletteWithMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && !e.shiftKey && key === 'k') {
        e.preventDefault();
        openPaletteWithMode('all');
        return;
      }
      if (mod && !e.shiftKey && key === 'p') {
        e.preventDefault();
        openPaletteWithMode('files');
        return;
      }
      if (mod && e.shiftKey && key === 'p') {
        e.preventDefault();
        openPaletteWithMode('commands');
        return;
      }
      if (mod && !e.shiftKey && key === 'n') {
        e.preventDefault();
        handleNewChat();
        return;
      }
      if (mod && !e.shiftKey && key === 'b') {
        e.preventDefault();
        setSidebarCollapsed(v => !v);
        return;
      }
      if (mod && !e.shiftKey && key === 'j') {
        e.preventDefault();
        setNav('chat');
        setActiveRightTab(prev => (prev === 'terminal' ? 'none' : 'terminal'));
        return;
      }
      if (mod && e.shiftKey && key === 'd') {
        e.preventDefault();
        setNav('chat');
        handleToggleSplitView();
        return;
      }
      if (mod && e.shiftKey && key === 'i') {
        e.preventDefault();
        setNav('inbox');
        return;
      }
      if (!mod && !e.altKey && e.key === '?') {
        const active = document.activeElement as HTMLElement | null;
        const tag = active?.tagName?.toLowerCase();
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !active?.isContentEditable) {
          e.preventDefault();
          openPaletteWithMode('shortcuts');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNewChat, handleToggleSplitView, openPaletteWithMode]);

  useEffect(() => {
    const offShortcut = window.grantboundDesktop?.onShortcut?.((shortcut: DesktopShortcutId) => {
      handleShortcutAction(shortcut);
    });
    const offNavigate = window.grantboundDesktop?.onNavigate?.((payload: DesktopNavigatePayload) => {
      if (payload.tab === 'inbox') {
        setNav('inbox');
      } else if (payload.tab === 'automations') {
        setNav('automations');
      } else if (payload.tab === 'subagents') {
        setNav('chat');
        setActiveRightTab('subagents');
      } else if (payload.tab === 'chat') {
        setNav('chat');
      }
      if (payload.sessionId) {
        void loadSession(payload.sessionId);
      }
    });
    return () => {
      offShortcut?.();
      offNavigate?.();
    };
  }, [handleShortcutAction, loadSession]);

  const handleSendPrompt = async (
    trimmed: string,
    options?: {
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      attachments?: MessageAttachmentDto[];
      approvalMode?: ApprovalMode;
    },
  ) => {
    userInteractedRef.current = true;
    maybeRequestNotificationPermission();
    setGlobalError(null);
    let targetSessionId = activeSessionRef.current;
    const effectiveMode: ApprovalMode = options?.approvalMode ?? (targetSessionId ? chatModeRef.current : draftModeRef.current);
    const chosenModelId = options?.modelId ?? (selectedModelId || settings?.defaultModelId || undefined);
    const chosenThinking: ThinkingLevel = options?.thinkingLevel ?? selectedThinkingLevel;
    const chosenModelObj = (settings?.models ?? EMPTY_MODELS).find(m => m.id === chosenModelId);
    const chosenAttachments = options?.attachments ?? [];
    const attachmentIds = chosenAttachments.map(a => a.id);
    const titleSeed = trimmed.replace(/\s+/g, ' ').slice(0, 72) || chosenAttachments.map(a => a.name).join(', ').slice(0, 72) || 'Attached files';
    let appendedUserBubble = false;

    try {
      if (!targetSessionId) {
        const created = await apiJson<{ session: { runId: string; approvalMode?: ApprovalMode } }>('/api/sessions/new', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: titleSeed, approvalMode: effectiveMode }),
        });
        targetSessionId = created.session.runId;
        activeSessionRef.current = targetSessionId;
        setActiveSessionId(targetSessionId);
        setSessionTitle(titleSeed);
        const createdMode = created.session.approvalMode ?? effectiveMode;
        chatModeRef.current = createdMode;
        setChatMode(createdMode);
      }

      const alreadyRunning = runningSessions.has(targetSessionId);
      if (alreadyRunning) {
        const res = await apiJson<{ sessionId: string; queued?: boolean; queue?: QueuedMessageDto[] }>(
          `/api/sessions/${encodeURIComponent(targetSessionId)}/message`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt: trimmed,
              ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
              approvalMode: effectiveMode,
              ...(chosenModelId ? { modelId: chosenModelId } : {}),
              thinkingLevel: chosenThinking,
              queue: true,
            }),
          },
        );
        if (res.queued) {
          if (Array.isArray(res.queue)) {
            setQueuedBySession(prev => ({ ...prev, [targetSessionId!]: res.queue! }));
          }
          return;
        }
        setFeed(prev => [
          ...prev,
          {
            id: `u-${Date.now()}`,
            kind: 'user',
            text: trimmed,
            ...(chosenAttachments.length > 0 ? { attachments: chosenAttachments } : {}),
            ...(chosenModelId ? { modelId: chosenModelId } : {}),
            ...(chosenModelObj?.label ? { modelLabel: chosenModelObj.label } : {}),
            thinkingLevel: chosenThinking,
          },
        ]);
        setRunningSessions(prev => new Set(prev).add(targetSessionId!));
        void refreshRuntimeState(true, targetSessionId);
        return;
      }

      setFeed(prev => [
        ...prev,
        {
          id: `u-${Date.now()}`,
          kind: 'user',
          text: trimmed,
          ...(chosenAttachments.length > 0 ? { attachments: chosenAttachments } : {}),
          ...(chosenModelId ? { modelId: chosenModelId } : {}),
          ...(chosenModelObj?.label ? { modelLabel: chosenModelObj.label } : {}),
          thinkingLevel: chosenThinking,
        },
      ]);
      appendedUserBubble = true;
      setRunningSessions(prev => new Set(prev).add(targetSessionId!));

      const res = await apiJson<{ sessionId: string; queued?: boolean; queue?: QueuedMessageDto[] }>(
        `/api/sessions/${encodeURIComponent(targetSessionId)}/message`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            prompt: trimmed,
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            approvalMode: effectiveMode,
            ...(chosenModelId ? { modelId: chosenModelId } : {}),
            thinkingLevel: chosenThinking,
            queue: true,
          }),
        },
      );
      if (res.queued && Array.isArray(res.queue)) {
        setQueuedBySession(prev => ({ ...prev, [targetSessionId!]: res.queue! }));
      }
      void refreshRuntimeState(true, targetSessionId);
    } catch (err) {
      if (targetSessionId && appendedUserBubble) {
        setRunningSessions(prev => {
          const next = new Set(prev);
          next.delete(targetSessionId!);
          return next;
        });
      }
      const message = err instanceof Error ? err.message : 'Failed to send message';
      if (message.toLowerCase().includes('unauthorized')) setAuthNeeded(true);
      setGlobalError(message);
      setFeed(prev => [...prev, { id: `err-${Date.now()}`, kind: 'error', text: message }]);
      if (!appendedUserBubble) throw err;
    }
  };

  const handleSendSecondaryPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = secondaryPrompt.trim();
    if (!trimmed || !secondarySessionId || secondarySubmitting) return;
    setSecondarySubmitting(true);
    try {
      setSecondaryPrompt('');
      setSecondaryFeed(prev => [...prev, { id: `sec-u-${Date.now()}`, kind: 'user', text: trimmed }]);
      setRunningSessions(prev => new Set(prev).add(secondarySessionId));
      await apiJson(`/api/sessions/${encodeURIComponent(secondarySessionId)}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: trimmed, queue: true }),
      });
    } catch (err) {
      reportError(err, 'Failed to send message in split view');
    } finally {
      setSecondarySubmitting(false);
    }
  };

  const handleSteerSession = async (text: string) => {
    if (!activeSessionId) return;
    try {
      await steerSessionApi(activeSessionId, text);
      flashNotice('Steer guidance queued for next step.');
    } catch (err) {
      reportError(err, 'Failed to steer session');
    }
  };

  const handleAskSideQuestion = async (question: string) => {
    if (!activeSessionId) {
      reportError(new Error('Start a chat first before asking a /btw side question.'), 'No active session');
      return null;
    }
    return askSideQuestionApi(activeSessionId, question, {
      ...(selectedModelId ? { modelId: selectedModelId } : {}),
      thinkingLevel: selectedThinkingLevel,
    });
  };

  const handleForkFromMessage = async (upToMessageIndex: number) => {
    if (!activeSessionId) return;
    try {
      const res = await forkSessionAtApi(activeSessionId, upToMessageIndex);
      await refreshRuntimeState(true, res.sessionId);
      await loadSession(res.sessionId);
      flashNotice(`Forked chat (${res.copiedCount} events copied).`);
    } catch (err) {
      reportError(err, 'Failed to fork chat from message');
    }
  };

  const handleRewindToMessage = async (upToMessageIndex: number, revertFiles: boolean) => {
    if (!activeSessionId) return;
    try {
      const res = await rewindSessionApi(activeSessionId, upToMessageIndex, { revertFiles });
      await loadSession(activeSessionId, undefined, { preserveNav: true });
      await refreshRuntimeState(false, activeSessionId);
      const revCount = res.revertedReceiptIds?.length ?? 0;
      flashNotice(
        revertFiles
          ? `Rewound ${res.removedCount} event(s) and reverted ${revCount} file change(s).`
          : `Rewound conversation (removed ${res.removedCount} event(s)).`,
      );
    } catch (err) {
      reportError(err, 'Failed to rewind session');
    }
  };

  const handleEditRegenerate = async (messageIndex: number, newContent: string) => {
    if (!activeSessionId) return;
    try {
      setRunningSessions(prev => new Set(prev).add(activeSessionId));
      await editRegenerateApi(activeSessionId, messageIndex, newContent);
      await loadSession(activeSessionId, undefined, { preserveNav: true });
    } catch (err) {
      setRunningSessions(prev => {
        const next = new Set(prev);
        next.delete(activeSessionId);
        return next;
      });
      reportError(err, 'Failed to edit and regenerate message');
    }
  };

  const handleCompactSession = async () => {
    if (!activeSessionId) return;
    try {
      const res = await compactSessionApi(activeSessionId);
      await loadSession(activeSessionId, undefined, { preserveNav: true });
      flashNotice(
        res.compactedCount > 0
          ? `Compacted ${res.compactedCount} turns into a context summary.`
          : 'Conversation is already compact.',
      );
    } catch (err) {
      reportError(err, 'Failed to compact session');
    }
  };

  const handleExportAtif = async () => {
    if (!activeSessionId) return;
    try {
      const data = await exportSessionAtifApi(activeSessionId, false);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `session-${activeSessionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.atif.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      flashNotice('Exported ATIF trajectory JSON.');
    } catch (err) {
      reportError(err, 'Failed to export ATIF trajectory');
    }
  };

  const handleRemoveQueuedMessage = async (queueId: string) => {
    if (!activeSessionId) return;
    try {
      const res = await apiJson<{ queue?: QueuedMessageDto[] }>(
        `/api/sessions/${encodeURIComponent(activeSessionId)}/queue/${encodeURIComponent(queueId)}`,
        { method: 'DELETE' },
      );
      if (Array.isArray(res.queue)) setQueuedBySession(prev => ({ ...prev, [activeSessionId]: res.queue! }));
    } catch (err) {
      reportError(err, 'Failed to remove queued message');
    }
  };

  const handleSendQueuedNow = async (queueId: string) => {
    if (!activeSessionId) return;
    try {
      const res = await apiJson<{ queue?: QueuedMessageDto[] }>(
        `/api/sessions/${encodeURIComponent(activeSessionId)}/queue/${encodeURIComponent(queueId)}/send-now`,
        { method: 'POST' },
      );
      if (Array.isArray(res.queue)) setQueuedBySession(prev => ({ ...prev, [activeSessionId]: res.queue! }));
    } catch (err) {
      reportError(err, 'Failed to send queued message now');
    }
  };

  const handleCancelRun = async () => {
    if (!activeSessionId) return;
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(activeSessionId)}/cancel`, { method: 'POST' });
      setRunningSessions(prev => {
        const next = new Set(prev);
        next.delete(activeSessionId);
        return next;
      });
    } catch (err) {
      reportError(err, 'Failed to stop run');
    }
  };

  const handleCancelSubagentRun = async (runId: string) => {
    try {
      const res = await apiJson<{ cancelled: boolean; run?: SubagentRunDto }>(
        `/api/subagent-runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST' },
      );
      if (res.run) {
        const updated = res.run;
        setSubagentRuns(prev => prev.map(r => (r.runId === updated.runId ? updated : r)));
      }
    } catch (err) {
      reportError(err, 'Failed to stop subagent');
    }
  };

  const handleChangeChatMode = async (mode: ApprovalMode) => {
    userInteractedRef.current = true;
    chatModeRef.current = mode;
    setChatMode(mode);
    const currentSid = activeSessionRef.current;
    if (!currentSid) {
      draftModeRef.current = mode;
      setDraftMode(mode);
      return;
    }
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(currentSid)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approvalMode: mode }),
      });
      await refreshRuntimeState(true, currentSid);
    } catch (err) {
      reportError(err, 'Failed to change approval mode');
    }
  };

  const handleRenameSession = useCallback(async (sessionId: string, title: string) => {
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      if (sessionId === activeSessionRef.current) setSessionTitle(title);
      const sessRes = await apiJson<{ sessions: SessionSummaryDto[] }>('/api/sessions').catch(() => null);
      if (sessRes) setSessions(sessRes.sessions ?? []);
    } catch (err) {
      reportError(err, 'Failed to rename chat');
    }
  }, [reportError]);

  const handleForkSession = useCallback(async (sessionId: string) => {
    try {
      const res = await apiJson<{ sessionId: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
        method: 'POST',
      });
      await refreshRuntimeState(true, res.sessionId);
      await loadSession(res.sessionId);
      flashNotice('Forked chat.');
    } catch (err) {
      reportError(err, 'Failed to fork chat');
    }
  }, [flashNotice, loadSession, refreshRuntimeState, reportError]);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      if (sessionId === activeSessionRef.current) handleNewChat();
      if (sessionId === secondarySessionRef.current) {
        setSecondarySessionId(null);
        setSecondaryFeed([]);
      }
      await refreshRuntimeState(true);
    } catch (err) {
      reportError(err, 'Failed to delete chat');
    }
  }, [handleNewChat, refreshRuntimeState, reportError]);

  const handleResolveApproval = async (
    requestId: string,
    body: {
      approved: boolean;
      alwaysAllow?: 'session' | 'workspace';
      commandPrefix?: string;
      pathPrefix?: string;
    },
  ) => {
    try {
      await apiJson(`/api/approvals/${encodeURIComponent(requestId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (activeSessionId) {
        const detail = await apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(activeSessionId)}`).catch(() => null);
        if (detail) setChatMode(detail.approvalMode);
      }
      await refreshRuntimeState(true);
    } catch (err) {
      reportError(err, 'Failed to submit approval decision');
    }
  };

  const handleAnswerQuestion = async (questionId: string, answers: AskUserAnswers) => {
    try {
      await answerQuestionApi(questionId, answers);
      setPendingQuestions(prev => prev.filter(q => q.id !== questionId));
    } catch (err) {
      reportError(err, 'Failed to submit answer');
    }
  };

  const handleSkipQuestion = async (questionId: string) => {
    try {
      await skipQuestionApi(questionId);
      setPendingQuestions(prev => prev.filter(q => q.id !== questionId));
    } catch (err) {
      reportError(err, 'Failed to skip question');
    }
  };

  const handleReverseReceipt = useCallback(async (receiptId: string, force = false) => {
    try {
      const res = await apiJson<{ receipt?: ReceiptDto; warning?: string }>(
        `/api/receipts/${encodeURIComponent(receiptId)}/reverse`,
        {
          method: 'POST',
          ...(force ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: true }) } : {}),
        },
      );
      setFeed(prev => prev.map(item => (item.receiptId === receiptId ? { ...item, reversible: false } : item)));
      await refreshRuntimeState(false);
      if (res?.warning === 'GIT_HEAD_CHANGED') {
        flashNotice('Change undone in working tree (Git HEAD moved since this edit; commit history was not modified).');
      } else {
        flashNotice('Change undone via Grantbound checkpoint.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!force && (msg.includes('CHECKPOINT_STALE_CONTENT') || msg.includes('CHECKPOINT_GIT_BRANCH_MISMATCH'))) {
        if (window.confirm(`${msg}\n\nForce undo anyway and overwrite the current file?`)) {
          await handleReverseReceipt(receiptId, true);
          return;
        }
      }
      reportError(err, 'Failed to undo change');
    }
  }, [flashNotice, refreshRuntimeState, reportError]);

  const handleReverseSession = async (sessionId: string, force = false): Promise<SessionReverseResultDto | null> => {
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/reverse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const data = await res.json().catch(() => ({})) as SessionReverseResultDto & { error?: string };
      if (res.status === 409 && !force && Array.isArray(data.conflicts) && data.conflicts.length > 0) {
        const conflictSummary = data.conflicts.slice(0, 5).map(c => `• ${c.path ?? c.receiptId}: ${c.message}`).join('\n');
        const extra = data.conflicts.length > 5 ? `\n(+${data.conflicts.length - 5} more)` : '';
        const hasNonForceable = data.conflicts.some(
          c =>
            c.code === 'CHECKPOINT_EXPIRED'
            || c.code === 'CHECKPOINT_TOO_LARGE'
            || c.code === 'CHECKPOINT_NOT_FOUND'
            || c.code === 'REFUSE_UNLINK_SYMLINK'
            || c.code === 'REFUSE_UNLINK_DIRECTORY',
        );
        if (hasNonForceable) {
          throw new Error(`Session undo cannot continue because one or more snapshots are unavailable or unsafe:\n${conflictSummary}${extra}`);
        }
        if (window.confirm(`Session undo detected ${data.conflicts.length} conflict(s):\n\n${conflictSummary}${extra}\n\nForce undo all session file edits anyway?`)) {
          return handleReverseSession(sessionId, true);
        }
        return data;
      }
      if (!res.ok) throw new Error(data.error ?? `Failed to undo session (${res.status})`);
      const reversedIds = new Set<string>([
        ...(data.reversedReceiptIds ?? []),
        ...(data.reversed ?? []).map(r => r.id),
      ]);
      if (reversedIds.size > 0) {
        setFeed(prev => prev.map(item => (item.receiptId && reversedIds.has(item.receiptId) ? { ...item, reversible: false } : item)));
      }
      await refreshRuntimeState(false, sessionId);
      const parts: string[] = [];
      parts.push(
        data.reversed.length > 0
          ? `Undid ${data.reversed.length} file edit${data.reversed.length === 1 ? '' : 's'} in this chat.`
          : 'No remaining reversible file edits in this chat.',
      );
      if (data.warnings?.length) parts.push('Git HEAD moved since some edits (working tree updated only).');
      if (data.irreversibleActions?.length) parts.push(`${data.irreversibleActions.length} shell/script action(s) could not be automatically undone.`);
      flashNotice(parts.join(' '));
      return data;
    } catch (err) {
      reportError(err, 'Failed to undo session changes');
      return null;
    }
  };

  const handleLoadMoreReceipts = async () => {
    try {
      const res = await apiJson<{ receipts: ReceiptDto[]; total?: number; hasMore?: boolean }>(
        `/api/receipts?limit=250&offset=${receipts.length}`,
      );
      const older = (res.receipts ?? []).slice().reverse();
      setReceipts(prev => {
        const seen = new Set(prev.map(r => r.id));
        const merged = [...prev];
        for (const item of older) {
          if (!seen.has(item.id)) merged.push(item);
        }
        return merged;
      });
      setReceiptsTotal(res.total ?? receiptsTotal);
      setReceiptsHasMore(Boolean(res.hasMore));
    } catch (err) {
      reportError(err, 'Failed to load older receipts');
    }
  };

  const handleVerifyReceipts = async (): Promise<ReceiptChainVerificationDto> =>
    apiJson<ReceiptChainVerificationDto>('/api/receipts/verify');

  const handlePrepareViewAction = async (
    capability: string,
    input: Record<string, unknown>,
  ): Promise<PreparedActionDto> =>
    apiJson<PreparedActionDto>('/api/actions/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capability, input }),
    });

  const handleRunViewAction = async (
    capability: string,
    input: Record<string, unknown>,
    actionToken?: string,
    confirmation?: { inputHash: string },
  ) => {
    try {
      const out = await apiJson<{ receipt?: ReceiptDto }>('/api/actions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability, input, actionToken, confirmation }),
      });
      if (out.receipt && out.receipt.status !== 'succeeded') {
        throw new Error(out.receipt.decision?.reasonCode || `Action ${out.receipt.status}`);
      }
      await refreshRuntimeState(true);
      flashNotice(`Executed ${capability}.`);
    } catch (err) {
      reportError(err, `Failed to execute ${capability}`);
      throw err;
    }
  };

  const handleDismissView = async (viewId: string) => {
    try {
      await apiJson(`/api/views/${encodeURIComponent(viewId)}`, { method: 'DELETE' });
      setViews(prev => prev.filter(v => v.id !== viewId));
    } catch (err) {
      reportError(err, 'Failed to dismiss view');
    }
  };

  const handleListWorkspaceFiles = useCallback(async (dir = ''): Promise<{ dir: string; entries: WorkspaceFileEntryDto[] }> => {
    const query = dir ? `?dir=${encodeURIComponent(dir)}` : '';
    return apiJson<{ dir: string; entries: WorkspaceFileEntryDto[] }>(`/api/workspace/files${query}`);
  }, []);

  const handleReadWorkspaceFile = useCallback(
    async (relPath: string, options?: { resolveBasename?: boolean }): Promise<WorkspaceFileContentDto> => {
      const qs = new URLSearchParams({ path: relPath, allowBinary: '1' });
      if (options?.resolveBasename) qs.set('resolve', '1');
      return apiJson<WorkspaceFileContentDto>(`/api/workspace/file?${qs.toString()}`);
    },
    [],
  );

  const handleSaveWorkspaceFile = useCallback(async (path: string, content: string) => {
    await saveWorkspaceFile(path, content);
    flashNotice(`Saved ${path} through Grantbound.`);
    void fetchDiagnostics(path).then(setDiagnostics).catch(() => {});
  }, [flashNotice]);

  const handleRefreshSettings = useCallback(async () => {
    const cfg = await apiJson<StudioSettingsDto>('/api/config').catch(() => null);
    if (cfg) {
      setSettings(cfg);
      if (cfg.config.theme === 'dark' || cfg.config.theme === 'light' || cfg.config.theme === 'system') {
        setThemePreference(cfg.config.theme);
      }
    }
  }, []);

  // Allowlist CRUD
  const handleCreateAllowlistRule = async (input: {
    capabilityId: string;
    commandPrefix?: string;
    pathPrefix?: string;
    scope: 'workspace' | 'session';
    sessionId?: string;
  }) => {
    await apiJson('/api/allowlist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    await refreshPoliciesSlice();
  };

  const handleUpdateAllowlistRule = async (
    id: string,
    input: {
      capabilityId: string;
      commandPrefix?: string;
      pathPrefix?: string;
      scope: 'workspace' | 'session';
      sessionId?: string;
    },
  ) => {
    await apiJson(`/api/allowlist/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    await refreshPoliciesSlice();
  };

  const handleDeleteAllowlistRule = async (id: string) => {
    try {
      await apiJson(`/api/allowlist/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await refreshPoliciesSlice();
    } catch (err) {
      reportError(err, 'Failed to delete allowlist rule');
      throw err;
    }
  };

  // Connectors CRUD
  const handleSaveConnector = async (payload: {
    name: string;
    url: string;
    headers: Record<string, string>;
    allow: string[];
    defaultConfirmation: 'none' | 'explicit' | 'human_review';
    enabled: boolean;
    description?: string;
    isEdit?: boolean;
  }) => {
    const endpoint = payload.isEdit ? `/api/connectors/${encodeURIComponent(payload.name)}` : '/api/connectors';
    await apiJson(endpoint, {
      method: payload.isEdit ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await refreshConnectorsSlice();
  };

  const handleDeleteConnector = async (name: string) => {
    try {
      await apiJson(`/api/connectors/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await refreshConnectorsSlice();
    } catch (err) {
      reportError(err, `Failed to delete connector ${name}`);
      throw err;
    }
  };

  const handleTestConnector = async (name: string) => {
    await apiJson(`/api/connectors/${encodeURIComponent(name)}/test`, { method: 'POST' });
    await refreshConnectorsSlice();
  };

  const handleReloadConnectors = async () => {
    await apiJson('/api/connectors/reload', { method: 'POST' });
    await refreshConnectorsSlice();
  };

  // Memories, Instructions, Subagents & Skills
  const handleSaveMemory = async (patch: { memory?: unknown; progress?: string; subject?: string }) => {
    const updated = await apiJson<MemorySnapshotDto>('/api/memory', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    setMemorySnapshot(updated);
  };

  const handleSaveInstructions = async (patch: { agentsMd?: string; systemPrompt?: string }) => {
    const updated = await apiJson<InstructionsSnapshotDto>('/api/instructions', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    setInstructions(updated);
  };

  const handleGetSubagent = async (name: string): Promise<SubagentDto> => {
    const data = await apiJson<{ subagent: SubagentDto }>(`/api/subagents/${encodeURIComponent(name)}`);
    return data.subagent;
  };

  const handleSaveSubagent = async (payload: {
    name: string;
    promptText: string;
    allow: string[];
    displayName?: string;
    model?: string;
  }) => {
    await apiJson('/api/subagents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const sub = await apiJson<{ subagents: SubagentDto[] }>('/api/subagents').catch(() => null);
    if (sub) setSubagents(sub.subagents ?? []);
  };

  const handleDeleteSubagent = async (name: string) => {
    try {
      await apiJson(`/api/subagents/${encodeURIComponent(name)}`, { method: 'DELETE' });
      const sub = await apiJson<{ subagents: SubagentDto[] }>('/api/subagents').catch(() => null);
      if (sub) setSubagents(sub.subagents ?? []);
    } catch (err) {
      reportError(err, `Failed to delete subagent ${name}`);
      throw err;
    }
  };

  const handleReadSkill = async (name: string): Promise<SkillContentDto> =>
    apiJson<SkillContentDto>(`/api/skills/${encodeURIComponent(name)}`);

  const handleSaveSkill = async (name: string, content: string): Promise<SkillContentDto> => {
    const saved = await apiJson<SkillContentDto>(`/api/skills/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    const inst = await apiJson<InstructionsSnapshotDto>('/api/instructions').catch(() => null);
    if (inst) setInstructions(inst);
    return saved;
  };

  const handleDeleteSkill = async (name: string) => {
    try {
      await apiJson(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' });
      const inst = await apiJson<InstructionsSnapshotDto>('/api/instructions').catch(() => null);
      if (inst) setInstructions(inst);
    } catch (err) {
      reportError(err, `Failed to delete skill ${name}`);
      throw err;
    }
  };

  // Settings, Models, Secrets, Vars
  const handleUpdateSettings = async (patch: Parameters<typeof SettingsPage>[0]['onUpdateSettings'] extends (p: infer P) => Promise<void> ? P : never) => {
    const prevDefaultMode = settings?.defaultMode ?? health?.mode ?? 'ask';
    const updated = await apiJson<StudioSettingsDto>('/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    setSettings(updated);
    if (updated.defaultMode) {
      setHealth(prev => (prev ? { ...prev, mode: updated.defaultMode } : prev));
      draftModeRef.current = updated.defaultMode;
      setDraftMode(updated.defaultMode);
      if (!activeSessionRef.current) {
        chatModeRef.current = updated.defaultMode;
        setChatMode(updated.defaultMode);
      } else if (patch.approvalMode && chatModeRef.current === prevDefaultMode) {
        chatModeRef.current = updated.defaultMode;
        setChatMode(updated.defaultMode);
        await apiJson(`/api/sessions/${encodeURIComponent(activeSessionRef.current)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approvalMode: updated.defaultMode }),
        }).catch(() => {});
      }
    }
    if (patch.approvalMode) await refreshPoliciesSlice();
  };

  const handleSaveModelProfile = async (payload: {
    id?: string;
    label?: string;
    provider: ProviderKind;
    model?: string;
    baseUrl?: string;
    cliPath?: string;
    apiKey?: string;
    apiKeySecret?: string;
    defaultThinking?: ThinkingLevel;
    maxOutputTokens?: number | null;
    contextWindow?: number | null;
    setDefault?: boolean;
  }) => {
    const isUpdate = Boolean(payload.id);
    const url = isUpdate ? `/api/models/${encodeURIComponent(payload.id!)}` : '/api/models';
    const res = await apiJson<{ settings: StudioSettingsDto; profile: { id: string; defaultThinking?: ThinkingLevel } }>(url, {
      method: isUpdate ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    setSettings(res.settings);
    if (res.profile?.id && (!selectedModelId || payload.setDefault || selectedModelId === res.profile.id)) {
      setSelectedModelId(res.profile.id);
      if (res.profile.defaultThinking) setSelectedThinkingLevel(res.profile.defaultThinking);
    }
  };

  const handleDeleteModelProfile = async (id: string) => {
    const res = await apiJson<{ removed: boolean; settings: StudioSettingsDto }>(`/api/models/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    setSettings(res.settings);
    if (selectedModelId === id) {
      const nextDefault = res.settings.defaultModelId ?? res.settings.models?.[0]?.id ?? '';
      setSelectedModelId(nextDefault);
    }
  };

  const handleSetDefaultModelProfile = async (id: string) => {
    const updated = await apiJson<StudioSettingsDto>(`/api/models/${encodeURIComponent(id)}/default`, { method: 'POST' });
    setSettings(updated);
    setSelectedModelId(id);
    const matched = updated.models?.find(m => m.id === id);
    if (matched?.defaultThinking) setSelectedThinkingLevel(matched.defaultThinking);
  };

  const handleSelectChatModel = useCallback((modelId: string) => {
    setSelectedModelId(modelId);
    const matched = (settings?.models ?? EMPTY_MODELS).find(m => m.id === modelId);
    if (matched?.defaultThinking) setSelectedThinkingLevel(matched.defaultThinking);
  }, [settings?.models]);

  useEffect(() => {
    if (!settings) return;
    const list = settings.models ?? EMPTY_MODELS;
    if (list.length === 0) return;
    if (!selectedModelId || !list.some(m => m.id === selectedModelId)) {
      const def = list.find(m => m.id === settings.defaultModelId) ?? list.find(m => m.isDefault) ?? list[0];
      if (def) {
        setSelectedModelId(def.id);
        if (def.defaultThinking) {
          setSelectedThinkingLevel(def.defaultThinking);
        } else if (settings.config.reasoningEffort) {
          const eff = settings.config.reasoningEffort.toLowerCase();
          if (['off', 'low', 'medium', 'high', 'max'].includes(eff)) {
            setSelectedThinkingLevel(eff as ThinkingLevel);
          } else if (eff === 'none') {
            setSelectedThinkingLevel('off');
          }
        }
      }
    }
  }, [settings, selectedModelId]);

  const handleSaveSecret = async (payload: { name: string; value: string; scope: 'workspace' | 'global'; allow: string[] }) => {
    await apiJson('/api/secrets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await refreshSecretsSlice();
  };

  const handleUpdateSecretTargets = async (name: string, allow: string[], scope: 'workspace' | 'global') => {
    await apiJson(`/api/secrets/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allow, scope }),
    });
    await refreshSecretsSlice();
  };

  const handleDeleteSecret = async (name: string, scope: 'workspace' | 'global') => {
    try {
      await apiJson(`/api/secrets/${encodeURIComponent(name)}?scope=${scope}`, { method: 'DELETE' });
      await refreshSecretsSlice();
    } catch (err) {
      reportError(err, `Failed to delete secret ${name}`);
      throw err;
    }
  };

  const handleSaveVar = async (payload: { name: string; value: string; scope: 'workspace' | 'global' }) => {
    await apiJson('/api/vars', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await refreshSecretsSlice();
  };

  const handleDeleteVar = async (name: string, scope: 'workspace' | 'global') => {
    try {
      await apiJson(`/api/vars/${encodeURIComponent(name)}?scope=${scope}`, { method: 'DELETE' });
      await refreshSecretsSlice();
    } catch (err) {
      reportError(err, `Failed to delete variable ${name}`);
      throw err;
    }
  };

  const workspacePath = settings?.workspace ?? health?.workspace ?? '';
  const workspaceName = settings?.workspaceName ?? basenamePath(workspacePath || 'Workspace');
  const configuredModels = settings?.models ?? EMPTY_MODELS;
  const activeSelectedModel =
    configuredModels.find(m => m.id === selectedModelId)
    ?? configuredModels.find(m => m.isDefault)
    ?? configuredModels[0];
  const providerDisplay = (p?: string) =>
    p === 'claude-cli' ? 'Claude Code CLI' : p === 'codex-cli' ? 'Codex CLI' : p ?? 'model';
  const modelLabel = activeSelectedModel
    ? activeSelectedModel.label
    : settings?.config.model
      ? `${providerDisplay(settings.config.provider)} · ${settings.config.model}`
      : settings?.config.provider
        ? providerDisplay(settings.config.provider)
        : 'Default model';
  const modelConfigured = Boolean(
    activeSelectedModel
      ? activeSelectedModel.configured
      : (settings?.activeModelConfigured ?? settings?.doctor.providerConfigured),
  );
  const isRunning = Boolean(activeSessionId && runningSessions.has(activeSessionId));
  const activeWorktreePath = activeSessionId ? (sessionWorktrees[activeSessionId] ?? null) : null;

  const pendingApprovalsBySession = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const a of approvals) counts[a.sessionId] = (counts[a.sessionId] ?? 0) + 1;
    return counts;
  }, [approvals]);

  const pendingQuestionsBySession = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const q of pendingQuestions) counts[q.sessionId] = (counts[q.sessionId] ?? 0) + 1;
    return counts;
  }, [pendingQuestions]);

  const sessionWorktreeLabels = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [sid, wtPath] of Object.entries(sessionWorktrees)) {
      const wt = gitWorktrees.find(w => w.path === wtPath);
      out[sid] = wt?.branch || basenamePath(wtPath);
    }
    return out;
  }, [sessionWorktrees, gitWorktrees]);

  const automationNamesById = useMemo(() => {
    const out: Record<string, string> = {};
    for (const a of automations) out[a.id] = a.name;
    return out;
  }, [automations]);

  const paletteFiles = useMemo(() => flattenTreeForPalette(workspaceTree), [workspaceTree]);

  const handleCloseMobileSidebar = useCallback(() => setMobileSidebarOpen(false), []);
  const handleToggleSidebarCollapse = useCallback(() => setSidebarCollapsed(v => !v), []);
  const handleSelectSessionFromSidebar = useCallback((id: string) => {
    userInteractedRef.current = true;
    void loadSession(id);
  }, [loadSession]);
  const handleSelectNavFromSidebar = useCallback((next: NavSection) => {
    setNav(next);
    setMobileSidebarOpen(false);
  }, []);
  const handleRequestDeleteProject = useCallback((path: string) => setDeleteProjectTarget(path), []);
  const handleTriggerInstall = useCallback(() => {
    if (!installEvent) return;
    void installEvent.prompt().then(() => setInstallEvent(null));
  }, [installEvent]);

  const enabledConnectorsCount = useMemo(() => connectors.filter(c => c.enabled).length, [connectors]);
  const activeAutomationsCount = useMemo(() => automations.filter(a => a.state === 'active').length, [automations]);
  const activeSessionViews = useMemo(
    () => views.filter(v => !v.sessionId || v.sessionId === activeSessionId),
    [views, activeSessionId],
  );

  // Backward-compatible theme setter for SettingsPage ('dark' | 'light' or 'system')
  const handleSettingsChangeTheme = useCallback((next: 'dark' | 'light' | 'system') => {
    setThemePreference(next);
  }, []);

  const currentCwd = activeWorktreePath ?? undefined;

  return (
    <div className="studio-shell">
      {mobileSidebarOpen && (
        <div
          className="mobile-sidebar-backdrop"
          onClick={handleCloseMobileSidebar}
          aria-hidden="true"
        />
      )}
      <Sidebar
        collapsed={sidebarCollapsed}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={handleCloseMobileSidebar}
        onToggleCollapse={handleToggleSidebarCollapse}
        workspacePath={workspacePath}
        recentWorkspaces={settings?.recentWorkspaces ?? EMPTY_RECENT_WORKSPACES}
        sessions={sessions}
        activeSessionId={activeSessionId}
        activeNav={nav}
        connectorsCount={enabledConnectorsCount}
        automationsCount={activeAutomationsCount}
        pendingApprovalCount={approvals.length}
        pendingQuestionCount={pendingQuestions.length}
        pendingApprovalsBySession={pendingApprovalsBySession}
        pendingQuestionsBySession={pendingQuestionsBySession}
        runningSessions={runningSessions}
        sessionWorktrees={sessionWorktreeLabels}
        installEvent={installEvent}
        onTriggerInstall={handleTriggerInstall}
        onNewChat={handleNewChat}
        onOpenCommandPalette={() => openPaletteWithMode('all')}
        onSelectSession={handleSelectSessionFromSidebar}
        onRenameSession={handleRenameSession}
        onForkSession={handleForkSession}
        onDeleteSession={handleDeleteSession}
        onSelectNav={handleSelectNavFromSidebar}
        onOpenFolder={handleOpenFolder}
        onNewProject={handleNewProject}
        onSwitchWorkspace={handleSwitchWorkspaceFromSidebar}
        onRequestDeleteProject={handleRequestDeleteProject}
      />

      <main className="studio-main">
        {nav !== 'chat' && (
          <div className="mobile-page-bar">
            <button
              type="button"
              className="btn subtle mobile-menu-btn"
              onClick={() => setMobileSidebarOpen(true)}
              aria-label="Open navigation menu"
            >
              ☰ Menu
            </button>
            <span className="mobile-page-title">{workspaceName}</span>
          </div>
        )}

        {/* Workspace Trust Banner */}
        {workspaceTrust && !workspaceTrust.trusted && !authNeeded && (
          <div className="studio-banner warn" role="status">
            <div className="studio-banner-text">
              <strong>Untrusted workspace ({workspaceName}).</strong>{' '}
              <span>Workspace hooks, auto-allowlists, and project-scoped MCP servers stay restricted until you trust this folder.</span>
            </div>
            <button
              type="button"
              className="btn primary"
              disabled={trustBusy}
              onClick={() => void handleTrustWorkspace()}
            >
              {trustBusy ? 'Trusting…' : 'Trust Workspace'}
            </button>
          </div>
        )}

        {authNeeded && (
          <form className="studio-banner warn" onSubmit={e => void handleUnlockSession(e)}>
            <div className="studio-banner-text">
              <strong>Session authentication required.</strong>{' '}
              <span>Reopen Studio from the launch URL printed in your terminal, or paste the session token below.</span>
              {authError && <span className="studio-banner-err"> ({authError})</span>}
            </div>
            <div className="row-actions">
              <input
                type="password"
                value={tokenInput}
                onChange={e => setTokenInput(e.target.value)}
                placeholder="Paste session token"
                className="banner-token-input"
              />
              <button type="submit" className="btn primary" disabled={authSubmitting || !tokenInput.trim()}>
                {authSubmitting ? 'Unlocking…' : 'Unlock'}
              </button>
            </div>
          </form>
        )}

        {sseStatus === 'reconnecting' && !authNeeded && (
          <div className="studio-banner warn" role="status">
            <span className="studio-banner-text">Connection to Studio server interrupted. Reconnecting live stream…</span>
            <button type="button" className="btn subtle" onClick={() => setSseEpoch(n => n + 1)}>
              Retry now
            </button>
          </div>
        )}

        {globalError && !authNeeded && (
          <div className="studio-banner err" role="alert">
            <span className="studio-banner-text">{globalError}</span>
            <button type="button" className="btn subtle" onClick={() => setGlobalError(null)}>
              Dismiss
            </button>
          </div>
        )}

        {globalNotice && !globalError && (
          <div className="studio-banner ok" role="status">
            <span className="studio-banner-text">{globalNotice}</span>
            <button type="button" className="btn subtle" onClick={() => setGlobalNotice(null)}>
              Dismiss
            </button>
          </div>
        )}

        <SectionErrorBoundary resetKey={nav}>
        {/* Top-level Inbox View */}
        {nav === 'inbox' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--muted)' }}>Loading inbox…</div>}>
            <InboxView
              pendingApprovals={approvals}
              pendingQuestions={pendingQuestions}
              runningSessionIds={[...runningSessions]}
              sessions={sessions}
              activeSubagents={subagentRuns}
              activeBgTasks={bgTasks.map(t => ({
                id: t.id,
                label: t.label,
                command: t.command,
                cwd: t.cwd,
                status: t.status,
                pid: t.pid ?? null,
                exitCode: t.exitCode ?? null,
                signal: t.signal ?? null,
                startedAt: t.startedAt,
                endedAt: t.endedAt,
                urls: t.urls,
                ports: t.ports,
                outputBytes: t.outputBytes ?? 0,
                truncated: Boolean(t.truncated),
              }))}
              recentAutomations={automationRuns}
              automationNamesById={automationNamesById}
              gitSummary={gitStatus}
              loading={inboxLoading}
              onRefresh={refreshInboxSlice}
              onResolveApproval={async (_sid, requestId, decision) => {
                await handleResolveApproval(requestId, decision);
              }}
              onAnswerQuestion={handleAnswerQuestion}
              onSkipQuestion={handleSkipQuestion}
              onOpenSession={sid => void loadSession(sid)}
              onCancelSubagent={handleCancelSubagentRun}
              onInspectSubagent={run => {
                setExternalSubagentRunId(run.runId);
                if (run.parentSessionId) void loadSession(run.parentSessionId);
                else setNav('chat');
                setActiveRightTab('subagents');
              }}
              onStopBgTask={async id => {
                await stopBgTaskApi(id);
                await refreshTerminalsAndTasksSlice();
              }}
              onOpenPreviewUrl={url => {
                setBrowserPreviewMode('preview');
                setBrowserPreviewUrl(url);
                setNav('chat');
                setActiveRightTab('browser');
              }}
              onOpenReviewDiff={() => {
                setNav('chat');
                setActiveRightTab('review');
              }}
              onOpenAutomations={() => setNav('automations')}
            />
          </Suspense>
        )}

        {/* Top-level Automations Page */}
        {nav === 'automations' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--muted)' }}>Loading automations…</div>}>
            <AutomationsPage
              automations={automations}
              allRuns={automationRuns}
              models={configuredModels}
              sessions={sessions.map(s => ({ subject: s.runId, title: s.title || s.preview }))}
              onCreateAutomation={async (payload: CreateAutomationPayload) => {
                const created = await createAutomationApi(payload);
                setAutomations(prev => [created, ...prev]);
                flashNotice(`Created automation "${created.name}".`);
                return created;
              }}
              onUpdateAutomation={async (id: string, patch: UpdateAutomationPayload) => {
                const updated = await updateAutomationApi(id, patch);
                setAutomations(prev => prev.map(a => (a.id === id ? updated : a)));
                return updated;
              }}
              onDeleteAutomation={async (id: string) => {
                await deleteAutomationApi(id);
                setAutomations(prev => prev.filter(a => a.id !== id));
                flashNotice('Deleted automation.');
              }}
              onRunNow={async (id: string) => {
                const run = await runAutomationNowApi(id);
                setAutomationRuns(prev => [run, ...prev.filter(r => r.id !== run.id)]);
                flashNotice('Automation started.');
                return run;
              }}
              onLoadRuns={async (automationId: string) => {
                const runs = await fetchAutomationRuns({ automationId, limit: 50 });
                setAutomationRuns(prev => {
                  const map = new Map(prev.map(r => [r.id, r]));
                  for (const r of runs) map.set(r.id, r);
                  return [...map.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
                });
                return runs;
              }}
              onRefresh={refreshAutomationsSlice}
              onOpenSession={sid => void loadSession(sid)}
            />
          </Suspense>
        )}

        {/* Primary Chat + Optional Split View */}
        {nav === 'chat' && (
          <div
            className={`chat-split-container ${splitViewOpen ? 'is-split' : ''}`}
            style={{
              flex: 1,
              minHeight: 0,
              display: 'flex',
              overflow: 'hidden',
            }}
          >
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <ChatView
                workspaceName={workspaceName}
                workspacePath={workspacePath}
                layoutMode={layoutMode}
                sessionId={activeSessionId}
                sessionTitle={sessionTitle}
                chatMode={chatMode}
                allowlistCount={allowlistRules.length}
                modelLabel={modelLabel}
                modelConfigured={modelConfigured}
                models={configuredModels}
                selectedModelId={activeSelectedModel?.id}
                selectedThinkingLevel={selectedThinkingLevel}
                onSelectModel={handleSelectChatModel}
                onSelectThinkingLevel={setSelectedThinkingLevel}
                voiceConfig={settings?.config.voice}
                isRunning={isRunning}
                feed={feed}
                streamingText={streamingText}
                streamingReasoning={streamingReasoning}
                approvals={approvals}
                pendingQuestions={pendingQuestions}
                views={activeSessionViews}
                humanView={humanView}
                receipts={receipts}
                sessionReceipts={sessionReceipts}
                sessionUsage={activeSessionId ? sessionUsage[activeSessionId] : undefined}
                sessionUsageRecord={activeSessionId ? (sessionUsageRecords[activeSessionId] ?? null) : null}
                contextFill={activeSessionId ? (sessionContextFill[activeSessionId] ?? null) : null}
                queuedMessages={activeSessionId ? (queuedBySession[activeSessionId] ?? EMPTY_QUEUED) : EMPTY_QUEUED}
                subagentRuns={subagentRuns}
                subagentHierarchy={subagentHierarchy}
                sessions={sessions}
                skills={instructions?.skills ?? []}
                connectors={connectors}
                rules={rules}
                activeRightTab={activeRightTab}
                onChangeRightTab={setActiveRightTab}
                externalOpenFileRequest={externalOpenFileRequest}
                externalSubagentRunId={externalSubagentRunId}
                splitViewOpen={splitViewOpen}
                onToggleSplitView={handleToggleSplitView}
                activeWorktreePath={activeWorktreePath}
                gitStatus={gitStatus}
                gitDiffs={gitDiffs}
                gitDiffScope={gitDiffScope}
                onChangeGitDiffScope={scope => {
                  setGitDiffScope(scope);
                  void refreshGitSlice(scope);
                }}
                gitBranches={gitBranches}
                gitWorktrees={gitWorktrees}
                gitLoading={gitLoading}
                gitError={gitError}
                onRefreshGit={() => refreshGitSlice()}
                onCheckoutBranch={async (branch, create) => {
                  await gitCheckoutBranch(branch, { create, cwd: currentCwd });
                  await refreshGitSlice();
                  flashNotice(`Checked out ${branch}.`);
                }}
                onStageFile={async path => {
                  await gitStage([path], currentCwd);
                  await refreshGitSlice();
                }}
                onUnstageFile={async path => {
                  await gitUnstage([path], currentCwd);
                  await refreshGitSlice();
                }}
                onDiscardFile={async path => {
                  await gitDiscard([path], currentCwd);
                  await refreshGitSlice();
                }}
                onStageHunk={async (_path, patch) => {
                  await gitStageHunk(patch, currentCwd);
                  await refreshGitSlice();
                }}
                onCreateWorktree={async opts => {
                  const res = await createWorktreeApi(opts);
                  const createdPath = res.worktree?.path ?? res.path;
                  await refreshGitSlice();
                  if (activeSessionId && createdPath) {
                    await setSessionWorktreeApi(activeSessionId, createdPath);
                    setSessionWorktrees(prev => ({ ...prev, [activeSessionId]: createdPath }));
                  }
                  flashNotice('Created worktree.');
                }}
                onSelectSessionWorktree={async wtPath => {
                  if (!activeSessionId) return;
                  await setSessionWorktreeApi(activeSessionId, wtPath);
                  setSessionWorktrees(prev => {
                    const next = { ...prev };
                    if (wtPath) next[activeSessionId] = wtPath;
                    else delete next[activeSessionId];
                    return next;
                  });
                  await refreshGitSlice(undefined, wtPath ?? undefined);
                  flashNotice(wtPath ? `Bound chat to worktree ${basenamePath(wtPath)}.` : 'Switched chat back to main workspace.');
                }}
                onMergeWorktree={async (wtPath, opts) => {
                  const res = await mergeWorktreeApi(wtPath, opts);
                  await refreshGitSlice();
                  flashNotice(res.merged ? 'Merged worktree.' : 'Worktree merge has conflicts.');
                }}
                onRemoveWorktree={async (wtPath, opts) => {
                  await removeWorktreeApi(wtPath, opts);
                  await refreshGitSlice();
                  flashNotice('Removed worktree.');
                }}
                onGitCommit={async (message, opts) => {
                  await gitCommit(message, { ...opts, cwd: currentCwd });
                  await refreshGitSlice();
                  flashNotice('Committed staged changes.');
                }}
                onGitPush={async opts => {
                  await gitPush({ ...opts, cwd: currentCwd });
                  await refreshGitSlice();
                  flashNotice('Pushed branch.');
                }}
                onGitCreatePr={async opts => {
                  const pr = await gitCreatePr({ ...opts, cwd: currentCwd });
                  flashNotice(pr.url ? `Created PR: ${pr.url}` : 'Created pull request.');
                  return pr;
                }}
                workspaceTree={workspaceTree}
                workspaceTreeLoading={workspaceTreeLoading}
                diagnostics={diagnostics}
                onRefreshWorkspaceTree={refreshWorkspaceTreeSlice}
                onSaveWorkspaceFile={handleSaveWorkspaceFile}
                terminals={terminals}
                terminalBuffers={terminalBuffers}
                activeTerminalId={activeTerminalId}
                onSelectTerminal={id => {
                  setActiveTerminalId(id);
                  void fetchTerminalBuffer(id).then(buf => setTerminalBuffers(prev => ({ ...prev, [id]: buf }))).catch(() => {});
                }}
                onCreateTerminal={async opts => {
                  const term = await createTerminalApi(opts);
                  setTerminals(prev => [...prev, term]);
                  setActiveTerminalId(term.id);
                  setTerminalBuffers(prev => ({ ...prev, [term.id]: '' }));
                  return term;
                }}
                onWriteTerminal={async (id, data) => {
                  await writeTerminalApi(id, data);
                }}
                onKillTerminal={async id => {
                  await killTerminalApi(id);
                  setTerminals(prev => prev.filter(t => t.id !== id));
                  if (activeTerminalId === id) setActiveTerminalId(null);
                }}
                onClearTerminal={id => setTerminalBuffers(prev => ({ ...prev, [id]: '' }))}
                onResizeTerminal={async (id, cols, rows) => {
                  await resizeTerminalApi(id, cols, rows);
                }}
                backgroundTasks={bgTasks}
                backgroundTaskOutputs={bgTaskOutputs}
                onStartBgTask={async opts => {
                  const task = await startBgTaskApi(opts);
                  setBgTasks(prev => [task, ...prev.filter(t => t.id !== task.id)]);
                  return task;
                }}
                onStopBgTask={async id => {
                  const task = await stopBgTaskApi(id);
                  setBgTasks(prev => prev.map(t => (t.id === id ? task : t)));
                }}
                onFetchBgTaskOutput={async (id, tailLines) => {
                  const out = await fetchBgTaskOutput(id, tailLines);
                  setBgTaskOutputs(prev => ({ ...prev, [id]: out.output }));
                  return out;
                }}
                onRefreshBgTasks={refreshTerminalsAndTasksSlice}
                browserState={browserState}
                previewTargets={previewTargets}
                browserPreviewMode={browserPreviewMode}
                onBrowserPreviewModeChange={setBrowserPreviewMode}
                browserPreviewUrl={browserPreviewUrl}
                onOpenPreviewUrl={url => {
                  setBrowserPreviewMode('preview');
                  setBrowserPreviewUrl(url);
                }}
                onBrowserNavigate={async url => {
                  await browserNavigateApi(url, activeSessionId ?? undefined);
                  await refreshBrowserSlice();
                }}
                onBrowserScreenshot={async () => {
                  await browserScreenshotApi(activeSessionId ?? undefined);
                  await refreshBrowserSlice();
                }}
                onBrowserClick={async target => {
                  await browserClickApi(target, activeSessionId ?? undefined);
                  await refreshBrowserSlice();
                }}
                onBrowserType={async (sel, text) => {
                  await browserTypeApi(sel, text, activeSessionId ?? undefined);
                  await refreshBrowserSlice();
                }}
                onBrowserSetHumanControl={async active => {
                  const next = await browserSetControlApi(active, activeSessionId ?? undefined);
                  if (next) setBrowserState(next);
                }}
                onRefreshPreviewPorts={async () => {
                  const ports = await fetchPreviewPorts();
                  setPreviewTargets(ports);
                  return ports;
                }}
                sessionPlan={activeSessionId ? (sessionPlans[activeSessionId] ?? null) : null}
                sessionSteps={activeSessionId ? (sessionStepsMap[activeSessionId] ?? null) : null}
                swarmMessages={swarmMessages}
                swarmTasks={swarmTasks}
                onSaveSessionPlan={async (patch: { title?: string; markdown: string; status?: PlanStatus }) => {
                  if (!activeSessionId) return;
                  const saved = await saveSessionPlanApi(activeSessionId, patch);
                  setSessionPlans(prev => ({ ...prev, [activeSessionId]: saved }));
                  flashNotice('Saved plan.');
                }}
                onApproveSessionPlan={async () => {
                  if (!activeSessionId) return;
                  const res = await approveSessionPlanApi(activeSessionId);
                  setSessionPlans(prev => ({ ...prev, [activeSessionId]: res.plan }));
                  setChatMode(res.approvalMode);
                  flashNotice(`Plan approved! Mode switched to ${res.approvalMode}.`);
                }}
                onAddPlanComment={async comment => {
                  if (!activeSessionId) return;
                  await addPlanCommentApi(activeSessionId, comment);
                  await refreshPlanSwarmSlice(activeSessionId);
                }}
                onResolvePlanComment={async (commentId, resolved) => {
                  if (!activeSessionId) return;
                  await resolvePlanCommentApi(activeSessionId, commentId, resolved);
                  await refreshPlanSwarmSlice(activeSessionId);
                }}
                onPostSwarmMessage={async (text, channel) => {
                  const msg = await postSwarmMessageApi(text, { channel });
                  setSwarmMessages(prev => [...prev, msg]);
                }}
                onRefreshSwarm={() => refreshPlanSwarmSlice()}
                onAnswerQuestion={handleAnswerQuestion}
                onSkipQuestion={handleSkipQuestion}
                onSteerSession={handleSteerSession}
                onAskSideQuestion={handleAskSideQuestion}
                onForkFromMessage={handleForkFromMessage}
                onRewindToMessage={handleRewindToMessage}
                onEditRegenerate={handleEditRegenerate}
                onCompactSession={handleCompactSession}
                onExportAtif={handleExportAtif}
                onNewChat={handleNewChat}
                onOpenAutomations={() => setNav('automations')}
                onRefreshSubagents={refreshSubagentsSlice}
                onSendPrompt={handleSendPrompt}
                onRemoveQueuedMessage={handleRemoveQueuedMessage}
                onSendQueuedNow={handleSendQueuedNow}
                onCancelRun={handleCancelRun}
                onCancelSubagentRun={handleCancelSubagentRun}
                onChangeChatMode={handleChangeChatMode}
                onRenameChat={title => (activeSessionId ? handleRenameSession(activeSessionId, title) : Promise.resolve())}
                onResolveApproval={handleResolveApproval}
                onReverseReceipt={handleReverseReceipt}
                onReverseSession={handleReverseSession}
                onPrepareViewAction={handlePrepareViewAction}
                onRunViewAction={handleRunViewAction}
                onDismissView={handleDismissView}
                onListWorkspaceFiles={handleListWorkspaceFiles}
                onReadWorkspaceFile={handleReadWorkspaceFile}
                onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
                onOpenAllowlistSettings={() => {
                  setSettingsTab('permissions');
                  setNav('settings');
                }}
                onOpenModelSettings={() => {
                  setSettingsTab('general');
                  setNav('settings');
                }}
                onOpenVoiceSettings={() => {
                  setSettingsTab('voice');
                  setNav('settings');
                }}
              />
            </div>

            {/* Secondary Split Chat Pane */}
            {splitViewOpen && (
              <section
                className="split-chat-secondary"
                aria-label="Secondary split chat pane"
                style={{
                  width: '42%',
                  minWidth: 320,
                  maxWidth: 640,
                  borderLeft: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  background: 'var(--bg)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '10px 12px',
                    borderBottom: '1px solid var(--border)',
                    background: 'var(--surface)',
                  }}
                >
                  <select
                    aria-label="Choose secondary chat thread"
                    value={secondarySessionId ?? ''}
                    onChange={e => {
                      if (e.target.value) void loadSecondarySession(e.target.value);
                    }}
                    style={{ flex: 1, fontSize: 12, minWidth: 0 }}
                  >
                    <option value="" disabled>Select a second chat…</option>
                    {sessions.map(s => (
                      <option key={s.runId} value={s.runId}>
                        {runningSessions.has(s.runId) ? '● ' : ''}{s.title || s.preview || s.runId.slice(0, 10)}
                      </option>
                    ))}
                  </select>
                  {secondarySessionId && (
                    <button
                      type="button"
                      className="btn subtle tiny"
                      title="Open this thread in the primary pane"
                      onClick={() => void loadSession(secondarySessionId)}
                    >
                      Focus
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn subtle tiny"
                    title="Close split view (Cmd+Shift+D)"
                    onClick={() => setSplitViewOpen(false)}
                  >
                    Close
                  </button>
                </div>

                <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {!secondarySessionId ? (
                    <div className="sidebar-empty">Select another chat above to monitor or interact side-by-side.</div>
                  ) : secondaryFeed.length === 0 && !secondaryStreamingText ? (
                    <div className="sidebar-empty">{secondaryTitle} has no messages yet.</div>
                  ) : (
                    <>
                      {secondaryFeed.map(item => (
                        <div
                          key={item.id}
                          style={{
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--border-soft)',
                            background: item.kind === 'user' ? 'var(--surface-alt)' : 'var(--surface)',
                            fontSize: 12.5,
                          }}
                        >
                          <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--muted)', marginBottom: 4 }}>
                            {item.kind === 'user' ? 'You' : item.kind === 'tool' ? `Tool · ${item.toolName}` : 'Grantbound'}
                          </div>
                          {item.kind === 'tool' ? (
                            <div className="mono" style={{ fontSize: 11 }}>{item.text}</div>
                          ) : (
                            <MarkdownContent text={item.text} />
                          )}
                        </div>
                      ))}
                      {(secondaryStreamingText || (secondarySessionId && runningSessions.has(secondarySessionId))) && (
                        <div
                          style={{
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--accent)',
                            background: 'var(--surface)',
                            fontSize: 12.5,
                          }}
                        >
                          <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--accent)', marginBottom: 4 }}>
                            Grantbound (live)
                          </div>
                          {secondaryStreamingText ? (
                            <MarkdownContent text={`${secondaryStreamingText}▌`} />
                          ) : (
                            <span className="thinking-dots">Working…</span>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {secondarySessionId && (
                  <form
                    onSubmit={e => void handleSendSecondaryPrompt(e)}
                    style={{
                      display: 'flex',
                      gap: 6,
                      padding: 10,
                      borderTop: '1px solid var(--border)',
                      background: 'var(--surface)',
                    }}
                  >
                    <input
                      value={secondaryPrompt}
                      onChange={e => setSecondaryPrompt(e.target.value)}
                      placeholder={`Message ${secondaryTitle}…`}
                      disabled={secondarySubmitting}
                      style={{ flex: 1, fontSize: 12 }}
                    />
                    <button
                      type="submit"
                      className="btn primary tiny"
                      disabled={secondarySubmitting || !secondaryPrompt.trim()}
                    >
                      Send
                    </button>
                  </form>
                )}
              </section>
            )}
          </div>
        )}

        {nav === 'connectors' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--muted)' }}>Loading connectors…</div>}>
            <ConnectorsPage
              connectors={connectors}
              secrets={secrets}
              onSaveConnector={handleSaveConnector}
              onDeleteConnector={handleDeleteConnector}
              onTestConnector={handleTestConnector}
              onReloadConnectors={handleReloadConnectors}
              onOpenSecretsSettings={() => {
                setSettingsTab('secrets');
                setNav('settings');
              }}
            />
          </Suspense>
        )}

        {nav === 'memories' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--muted)' }}>Loading memories…</div>}>
            <MemoriesPage
              memorySnapshot={memorySnapshot}
              instructions={instructions}
              subagents={subagents}
              onSaveMemory={handleSaveMemory}
              onSaveInstructions={handleSaveInstructions}
              onGetSubagent={handleGetSubagent}
              onSaveSubagent={handleSaveSubagent}
              onDeleteSubagent={handleDeleteSubagent}
              onReadSkill={handleReadSkill}
              onSaveSkill={handleSaveSkill}
              onDeleteSkill={handleDeleteSkill}
            />
          </Suspense>
        )}

        {nav === 'settings' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--muted)' }}>Loading settings…</div>}>
            <SettingsPage
              activeTab={settingsTab}
              onSelectTab={setSettingsTab}
              theme={themePreference}
              onChangeTheme={handleSettingsChangeTheme}
              onChangeThemePreference={setThemePreference}
              layoutMode={layoutMode}
              onChangeLayoutMode={setLayoutMode}
              settings={settings}
              activeSessionId={activeSessionId}
              coderView={coderView}
              allowlistRules={allowlistRules}
              policies={policies}
              policyCatalog={policyCatalog}
              delegations={delegations}
              resources={resources}
              receipts={receipts}
              receiptsTotal={receiptsTotal}
              receiptsHasMore={receiptsHasMore}
              secrets={secrets}
              vars={vars}
              onUpdateSettings={handleUpdateSettings}
              onSaveModelProfile={handleSaveModelProfile}
              onDeleteModelProfile={handleDeleteModelProfile}
              onSetDefaultModelProfile={handleSetDefaultModelProfile}
              onRefreshSettings={handleRefreshSettings}
              onCreateAllowlistRule={handleCreateAllowlistRule}
              onUpdateAllowlistRule={handleUpdateAllowlistRule}
              onDeleteAllowlistRule={handleDeleteAllowlistRule}
              onSaveSecret={handleSaveSecret}
              onUpdateSecretTargets={handleUpdateSecretTargets}
              onDeleteSecret={handleDeleteSecret}
              onSaveVar={handleSaveVar}
              onDeleteVar={handleDeleteVar}
              onReverseReceipt={handleReverseReceipt}
              onLoadMoreReceipts={handleLoadMoreReceipts}
              onVerifyReceipts={handleVerifyReceipts}
              onAddPolicy={async (policy, persist) => {
                await apiJson('/api/policies', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ policy, persist }),
                });
                await refreshPoliciesSlice();
              }}
              onRemovePolicy={async id => {
                await apiJson(`/api/policies/${encodeURIComponent(id)}`, { method: 'DELETE' });
                await refreshPoliciesSlice();
              }}
              onRestorePolicy={async id => {
                await apiJson(`/api/policies/${encodeURIComponent(id)}/restore`, { method: 'POST' });
                await refreshPoliciesSlice();
              }}
              onRestoreDefaultPolicies={async () => {
                const data = await apiJson<{ restored?: number }>('/api/policies/restore-defaults', { method: 'POST' });
                await refreshPoliciesSlice();
                return data.restored ?? 0;
              }}
              onRevokeDelegation={async id => {
                try {
                  await apiJson(`/api/delegations/${encodeURIComponent(id)}`, { method: 'DELETE' });
                  await refreshPoliciesSlice();
                } catch (err) {
                  reportError(err, 'Failed to revoke delegation');
                  throw err;
                }
              }}
            />
          </Suspense>
        )}
        </SectionErrorBoundary>
      </main>

      {/* Global Command Palette (Cmd+K, Cmd+P, Cmd+Shift+P, ?) */}
      <CommandPalette
        open={paletteOpen}
        mode={paletteMode}
        onClose={() => setPaletteOpen(false)}
        onModeChange={setPaletteMode}
        sessions={sessions}
        activeSessionId={activeSessionId ?? undefined}
        workspaceFiles={paletteFiles}
        currentApprovalMode={chatMode}
        currentTheme={themePreference}
        onSearchSessions={searchSessionsApi}
        onSelectSession={sid => void loadSession(sid)}
        onOpenFile={filePath => {
          setNav('chat');
          setActiveRightTab('files');
          setExternalOpenFileRequest(prev => ({ path: filePath, seq: (prev?.seq ?? 0) + 1 }));
        }}
        onNewChat={handleNewChat}
        onOpenInbox={() => setNav('inbox')}
        onToggleSplitView={() => {
          setNav('chat');
          handleToggleSplitView();
        }}
        onToggleReviewDiff={() => {
          setNav('chat');
          setActiveRightTab(prev => (prev === 'review' ? 'none' : 'review'));
        }}
        onToggleFiles={() => {
          setNav('chat');
          setActiveRightTab(prev => (prev === 'files' ? 'none' : 'files'));
        }}
        onToggleTerminal={() => {
          setNav('chat');
          setActiveRightTab(prev => (prev === 'terminal' ? 'none' : 'terminal'));
        }}
        onToggleBrowserPreview={() => {
          setNav('chat');
          setActiveRightTab(prev => (prev === 'browser' ? 'none' : 'browser'));
        }}
        onTogglePlan={() => {
          setNav('chat');
          setActiveRightTab(prev => (prev === 'plan' ? 'none' : 'plan'));
        }}
        onToggleSubagents={() => {
          setNav('chat');
          setActiveRightTab(prev => (prev === 'subagents' ? 'none' : 'subagents'));
        }}
        onSwitchMode={mode => void handleChangeChatMode(mode)}
        onCompactContext={() => void handleCompactSession()}
        onForkChat={() => {
          if (activeSessionId) void handleForkSession(activeSessionId);
        }}
        onExportAtif={() => void handleExportAtif()}
        onSetTheme={t => setThemePreference(t)}
        onOpenAutomations={() => setNav('automations')}
        onOpenConnectors={() => setNav('connectors')}
        onOpenSettings={() => setNav('settings')}
        extraActions={[
          {
            id: 'layout-engineering',
            label: 'Layout: Software Engineering',
            description: 'Show full Git Review, Worktree, and Terminal chrome alongside Chat',
            group: 'Actions & Views',
            keywords: ['layout', 'engineering', 'git', 'terminal', 'adaptive'],
            active: layoutMode === 'engineering',
            onSelect: () => {
              setLayoutMode('engineering');
              flashNotice('Switched to Software Engineering layout.');
            },
          },
          {
            id: 'layout-knowledge',
            label: 'Layout: Knowledge Work',
            description: 'Focus on Chat, Plan, Files, Browser, Inbox, and Automations (tucks Git/Terminal)',
            group: 'Actions & Views',
            keywords: ['layout', 'knowledge', 'writing', 'research', 'adaptive'],
            active: layoutMode === 'knowledge',
            onSelect: () => {
              setLayoutMode('knowledge');
              flashNotice('Switched to Knowledge Work layout.');
            },
          },
        ]}
      />

      {workspaceModal && (
        <WorkspaceModal
          mode={workspaceModal}
          currentWorkspace={workspacePath}
          recentWorkspaces={settings?.recentWorkspaces ?? []}
          onChangeMode={setWorkspaceModal}
          onClose={() => setWorkspaceModal(null)}
          onSwitchWorkspace={handleSwitchWorkspace}
          onCreateProject={handleCreateProject}
        />
      )}

      {deleteProjectTarget && (
        <DeleteProjectModal
          projectPath={deleteProjectTarget}
          isCurrentWorkspace={deleteProjectTarget === workspacePath}
          fallbackWorkspace={
            (settings?.recentWorkspaces ?? []).find(p => p && p !== deleteProjectTarget) ?? null
          }
          onClose={() => setDeleteProjectTarget(null)}
          onRemoveProject={handleRemoveProject}
          onOpenAnotherFolder={handleOpenFolder}
          onCreateAnotherProject={handleNewProject}
        />
      )}
    </div>
  );
}
