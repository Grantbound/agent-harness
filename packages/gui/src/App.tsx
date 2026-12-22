import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, apiJson, basenamePath, eventsToFeed, extractThinkBlocks, summarizeToolAction } from './api';
import { ChatView } from './components/ChatView';
import { DeleteProjectModal } from './components/DeleteProjectModal';
import { Sidebar } from './components/Sidebar';
import { WorkspaceModal, type WorkspaceModalMode } from './components/WorkspaceModal';

const ConnectorsPage = lazy(() => import('./components/ConnectorsPage').then(m => ({ default: m.ConnectorsPage })));
const MemoriesPage = lazy(() => import('./components/MemoriesPage').then(m => ({ default: m.MemoriesPage })));
const SettingsPage = lazy(() => import('./components/SettingsPage').then(m => ({ default: m.SettingsPage })));
import type { AgentViewDto, AuthorizedViewDto } from './grantbound-renderer';
import type {
  AllowlistRuleDto,
  ApprovalMode,
  BeforeInstallPromptEvent,
  ConnectorDto,
  DelegationDto,
  FeedItem,
  HealthDto,
  InstructionsSnapshotDto,
  MemorySnapshotDto,
  NavSection,
  PendingApproval,
  PolicyCatalogEntryDto,
  PolicyDto,
  PreparedActionDto,
  ReceiptChainVerificationDto,
  ReceiptDto,
  ResourceDto,
  SecretMetaDto,
  SessionDetailDto,
  SessionReverseResultDto,
  SessionSummaryDto,
  SettingsTab,
  SkillContentDto,
  StudioSettingsDto,
  SubagentDto,
  TokenUsageDto,
  VarDto,
  WorkspaceFileContentDto,
  WorkspaceFileEntryDto,
} from './types';

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = window.localStorage.getItem('gb-studio-theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch { /* ignore */ }
    return 'dark';
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [nav, setNav] = useState<NavSection>('chat');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [workspaceModal, setWorkspaceModal] = useState<WorkspaceModalMode | null>(null);
  const [deleteProjectTarget, setDeleteProjectTarget] = useState<string | null>(null);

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

  // Core workspace data
  const [health, setHealth] = useState<HealthDto | null>(null);
  const [settings, setSettings] = useState<StudioSettingsDto | null>(null);
  const [sessions, setSessions] = useState<SessionSummaryDto[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [draftMode, setDraftMode] = useState<ApprovalMode>('ask');
  const [sessionTitle, setSessionTitle] = useState('New Chat');
  const [chatMode, setChatMode] = useState<ApprovalMode>('ask');
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [runningSessions, setRunningSessions] = useState<Set<string>>(() => new Set());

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
  const [receiptsTotal, setReceiptsTotal] = useState(0);
  const [receiptsHasMore, setReceiptsHasMore] = useState(false);
  const [resources, setResources] = useState<ResourceDto[]>([]);
  const [views, setViews] = useState<AgentViewDto[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [secrets, setSecrets] = useState<SecretMetaDto[]>([]);
  const [vars, setVars] = useState<VarDto[]>([]);

  // Connectors & Memories
  const [connectors, setConnectors] = useState<ConnectorDto[]>([]);
  const [memorySnapshot, setMemorySnapshot] = useState<MemorySnapshotDto | null>(null);
  const [instructions, setInstructions] = useState<InstructionsSnapshotDto | null>(null);
  const [subagents, setSubagents] = useState<SubagentDto[]>([]);

  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);

  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const streamingTextRef = useRef('');
  streamingTextRef.current = streamingText;
  const userInteractedRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);
  const workspaceSwitchInFlightRef = useRef<string | null>(null);
  const lastWorkspacePathRef = useRef<string>('');
  const sseHasConnectedOnceRef = useRef(false);

  const flashNotice = useCallback((msg: string) => {
    setGlobalNotice(msg);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setGlobalNotice(null), 3200);
  }, []);

  const reportError = useCallback((err: unknown, fallback: string) => {
    const message = err instanceof Error ? err.message : fallback;
    if (message.toLowerCase().includes('unauthorized')) {
      setAuthNeeded(true);
    }
    setGlobalError(message);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('gb-studio-theme', theme);
    } catch { /* ignore */ }
  }, [theme]);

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
    if (h.workspace) {
      lastWorkspacePathRef.current = h.workspace;
    }
    if (Array.isArray(h.runningSessionIds)) {
      setRunningSessions(new Set(h.runningSessionIds));
    }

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
    ]);

    if (failedEndpoints.length > 0) {
      setGlobalError(`Some Studio data failed to load (${failedEndpoints.slice(0, 3).join(', ')}${failedEndpoints.length > 3 ? ` +${failedEndpoints.length - 3} more` : ''}).`);
    }

    if (cfg) {
      setSettings(cfg);
      if (cfg.config.theme === 'dark' || cfg.config.theme === 'light') {
        setTheme(cfg.config.theme);
      }
      if (!sid) {
        setDraftMode(cfg.defaultMode || h.mode);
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

    return { health: h, sessions: nextSessions, receipts: nextReceipts };
  }, []);

  /**
   * Lightweight runtime refresh invoked by SSE events during active runs.
   * Avoids re-fetching /api/config (runDoctor), connectors, secrets, vars, and instructions on every tool call.
   */
  const runtimeRefreshTimerRef = useRef<number | null>(null);
  const refreshRuntimeState = useCallback(async (includePolicies = false) => {
    const sid = activeSessionRef.current;
    const viewQuery = sid ? `/api/view?sessionId=${encodeURIComponent(sid)}` : '/api/view';
    const [sessRes, v, r, sr, vw, ap, al] = await Promise.all([
      apiJson<{ sessions: SessionSummaryDto[] }>('/api/sessions').catch(() => null),
      apiJson<AuthorizedViewDto>(viewQuery).catch(() => null),
      apiJson<{ receipts: ReceiptDto[]; total?: number; hasMore?: boolean }>('/api/receipts?limit=250').catch(() => null),
      sid
        ? apiJson<{ receipts: ReceiptDto[] }>(`/api/receipts?sessionId=${encodeURIComponent(sid)}&limit=250`).catch(() => null)
        : Promise.resolve(null),
      apiJson<{ views: AgentViewDto[] }>('/api/views').catch(() => null),
      apiJson<{ approvals: PendingApproval[] }>('/api/approvals').catch(() => null),
      includePolicies ? apiJson<{ rules: AllowlistRuleDto[] }>('/api/allowlist').catch(() => null) : Promise.resolve(null),
    ]);
    if (sessRes) setSessions(sessRes.sessions ?? []);
    if (v) setCoderView(v);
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
    if (al) setAllowlistRules(al.rules ?? []);
  }, []);

  const scheduleRuntimeRefresh = useCallback((includePolicies = false) => {
    if (runtimeRefreshTimerRef.current !== null) {
      window.clearTimeout(runtimeRefreshTimerRef.current);
    }
    runtimeRefreshTimerRef.current = window.setTimeout(() => {
      runtimeRefreshTimerRef.current = null;
      void refreshRuntimeState(includePolicies);
    }, 150);
  }, [refreshRuntimeState]);

  const loadSession = useCallback(async (sessionId: string, knownReversible?: Set<string>) => {
    try {
      const [detail, sr] = await Promise.all([
        apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(sessionId)}`),
        apiJson<{ receipts: ReceiptDto[] }>(`/api/receipts?sessionId=${encodeURIComponent(sessionId)}&limit=250`).catch(() => null),
      ]);
      activeSessionRef.current = sessionId;
      setActiveSessionId(sessionId);
      setSessionTitle(detail.title || 'New Chat');
      setChatMode(detail.approvalMode);
      streamingTextRef.current = '';
      setStreamingText('');
      setStreamingReasoning('');
      if (sr) {
        setSessionReceipts((sr.receipts ?? []).slice().reverse());
      }
      setFeed(eventsToFeed(detail.events, knownReversible ?? reversibleIdsRef.current));
      setNav('chat');
      setMobileSidebarOpen(false);
      const v = await apiJson<AuthorizedViewDto>(`/api/view?sessionId=${encodeURIComponent(sessionId)}`).catch(() => null);
      if (v) setCoderView(v);
    } catch (err) {
      reportError(err, 'Failed to load chat session');
    }
  }, [reportError]);

  const resetForWorkspaceSwitch = useCallback(async (notice?: string, targetWorkspace?: string) => {
    // Deduplicate concurrent/back-to-back reset triggered by both the switch HTTP response and workspace_changed SSE
    if (targetWorkspace && workspaceSwitchInFlightRef.current === targetWorkspace) {
      return;
    }
    workspaceSwitchInFlightRef.current = targetWorkspace ?? '__switching__';
    try {
      activeSessionRef.current = null;
      streamingTextRef.current = '';
      setActiveSessionId(null);
      setSessionTitle('New Chat');
      setFeed([]);
      setSessionReceipts([]);
      setSessionUsage({});
      setStreamingText('');
      setStreamingReasoning('');
      setRunningSessions(new Set());
      setApprovals([]);
      setViews([]);
      setGlobalError(null);
      setNav('chat');
      setMobileSidebarOpen(false);

      const snap = await refreshAll(null);
      if (snap?.health) {
        setDraftMode(snap.health.mode);
        setChatMode(snap.health.mode);
        if (snap.health.workspace) {
          lastWorkspacePathRef.current = snap.health.workspace;
        }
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

  // Live SSE event stream — only connects once auth check passes and user is authenticated
  useEffect(() => {
    if (!authChecked || authNeeded) return;

    // Coalesce high-frequency streaming deltas to animation frames (~60fps)
    let pendingTextDelta = '';
    let pendingReasoningDelta = '';
    let deltaRafId: number | null = null;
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
        if (sid) {
          void loadSession(sid);
        }
      }
    };
    es.onerror = () => {
      setSseStatus('reconnecting');
    };
    es.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        const currentSid = activeSessionRef.current;

        if (msg.type === 'connected') {
          setSseStatus('connected');
          if (Array.isArray(msg.runningSessionIds)) {
            setRunningSessions(new Set(msg.runningSessionIds));
          }
          if (typeof msg.workspace === 'string' && msg.workspace) {
            lastWorkspacePathRef.current = msg.workspace;
          }
        } else if (msg.type === 'workspace_changed') {
          const nextPath = typeof msg.workspace === 'string' ? msg.workspace : undefined;
          // Avoid duplicating a switch we already executed via HTTP response
          if (nextPath && (nextPath === lastWorkspacePathRef.current || workspaceSwitchInFlightRef.current === nextPath)) {
            return;
          }
          void resetForWorkspaceSwitch(msg.workspaceName ? `Opened ${msg.workspaceName}` : undefined, nextPath);
        } else if (msg.type === 'session_started' && msg.sessionId) {
          setRunningSessions(prev => new Set(prev).add(msg.sessionId));
          if (msg.sessionId === currentSid && msg.mode) {
            setChatMode(msg.mode as ApprovalMode);
          }
        } else if (msg.type === 'text_delta' && msg.sessionId === currentSid) {
          streamingTextRef.current += msg.text;
          pendingTextDelta += msg.text;
          scheduleDeltaFlush();
        } else if (msg.type === 'reasoning_delta' && msg.sessionId === currentSid) {
          pendingReasoningDelta += msg.text;
          scheduleDeltaFlush();
        } else if (msg.type === 'tool_start' && msg.sessionId === currentSid) {
          // Commit any assistant text emitted prior to this tool call so multi-turn text is preserved
          pendingTextDelta = '';
          const parsedPre = extractThinkBlocks(streamingTextRef.current);
          if (parsedPre.text || parsedPre.reasoning) {
            streamingTextRef.current = '';
            setStreamingText('');
            setFeed(prev => [
              ...prev,
              {
                id: `pre-tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                kind: 'assistant',
                text: parsedPre.text,
                ...(parsedPre.reasoning ? { reasoning: parsedPre.reasoning } : {}),
              },
              {
                id: `tool-${msg.callId}`,
                kind: 'tool',
                text: summarizeToolAction(msg.name, msg.arguments),
                toolName: msg.name,
                toolArgs: msg.arguments,
                toolStatus: 'running',
              },
            ]);
          } else {
            setFeed(prev => [
              ...prev,
              {
                id: `tool-${msg.callId}`,
                kind: 'tool',
                text: summarizeToolAction(msg.name, msg.arguments),
                toolName: msg.name,
                toolArgs: msg.arguments,
                toolStatus: 'running',
              },
            ]);
          }
        } else if (msg.type === 'tool_progress' && msg.sessionId === currentSid) {
          const chunkText = typeof msg.chunk?.text === 'string' ? msg.chunk.text : '';
          if (chunkText) {
            setFeed(prev => {
              const idx = prev.findIndex(item => item.id === `tool-${msg.callId}`);
              if (idx < 0) return prev;
              const existing = prev[idx]!;
              const combined = `${existing.toolOutput ?? ''}${chunkText}`;
              const capped = combined.length > 16000 ? combined.slice(-16000) : combined;
              const copy = [...prev];
              copy[idx] = { ...existing, toolOutput: capped };
              return copy;
            });
          }
        } else if (msg.type === 'tool_end') {
          if (msg.sessionId === currentSid) {
            setFeed(prev => {
              const idx = prev.findIndex(item => item.id === `tool-${msg.callId}`);
              const updated: FeedItem = {
                id: `tool-${msg.callId}`,
                kind: 'tool',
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
        } else if (msg.type === 'approval_resolved') {
          setApprovals(prev => prev.filter(a => a.approval.requestId !== msg.requestId));
          scheduleRuntimeRefresh(true);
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
          scheduleRuntimeRefresh(false);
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
          }
          if (msg.sessionId === currentSid) {
            pendingTextDelta = '';
            pendingReasoningDelta = '';
            const rawFinal = (typeof msg.result?.text === 'string' && msg.result.text.trim())
              ? msg.result.text
              : streamingTextRef.current;
            const parsedFinal = extractThinkBlocks(rawFinal);
            streamingTextRef.current = '';
            setStreamingText('');
            setStreamingReasoning('');
            if (parsedFinal.text || parsedFinal.reasoning) {
              setFeed(prev => [
                ...prev,
                {
                  id: `fin-${Date.now()}`,
                  kind: 'assistant',
                  text: parsedFinal.text,
                  ...(parsedFinal.reasoning ? { reasoning: parsedFinal.reasoning } : {}),
                },
              ]);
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
            pendingTextDelta = '';
            pendingReasoningDelta = '';
            streamingTextRef.current = '';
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
      if (deltaRafId !== null) window.cancelAnimationFrame(deltaRafId);
      if (runtimeRefreshTimerRef.current !== null) window.clearTimeout(runtimeRefreshTimerRef.current);
      es.close();
    };
  }, [authChecked, authNeeded, refreshRuntimeState, scheduleRuntimeRefresh, loadSession, resetForWorkspaceSwitch, sseEpoch]);

  // Unlock session with token if browser opened without /?token=...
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
  const handleSwitchWorkspace = async (path: string, options?: { create?: boolean }) => {
    setGlobalError(null);
    const res = await apiJson<{ workspace: string; workspaceName: string }>('/api/workspace/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, create: options?.create }),
    });
    await resetForWorkspaceSwitch(`Opened ${res.workspaceName}`, res.workspace);
  };

  const handleCreateProject = async (payload: { parentDir: string; name: string; initGit: boolean }) => {
    setGlobalError(null);
    const res = await apiJson<{ workspace: string; workspaceName: string; gitInitialized?: boolean }>('/api/workspace/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await resetForWorkspaceSwitch(
      res.gitInitialized
        ? `Created project ${res.workspaceName} (git initialized)`
        : `Created project ${res.workspaceName}`,
      res.workspace,
    );
  };

  const handleRemoveProject = async (path: string) => {
    setGlobalError(null);
    const res = await apiJson<{
      ok: boolean;
      deletedName: string;
      switched: boolean;
      workspace: string;
      workspaceName: string;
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
      await refreshAll();
      flashNotice(`Removed "${res.deletedName}" from Studio project list.`);
    }
  };

  const handleOpenFolder = () => {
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
  };

  const handleNewProject = () => {
    setWorkspaceModal('create');
  };

  const handleSwitchWorkspaceFromSidebar = (dir: string) => {
    void handleSwitchWorkspace(dir).catch(err => reportError(err, `Failed to switch to ${dir}`));
  };

  // Chat Actions
  const handleNewChat = () => {
    userInteractedRef.current = true;
    const defaultM = settings?.defaultMode ?? health?.mode ?? 'ask';
    activeSessionRef.current = null;
    streamingTextRef.current = '';
    setActiveSessionId(null);
    setSessionTitle('New Chat');
    setDraftMode(defaultM);
    setChatMode(defaultM);
    setFeed([]);
    setSessionReceipts([]);
    setStreamingText('');
    setStreamingReasoning('');
    setNav('chat');
    setMobileSidebarOpen(false);
  };

  const handleSendPrompt = async (trimmed: string) => {
    userInteractedRef.current = true;
    setGlobalError(null);
    const effectiveMode: ApprovalMode = activeSessionId ? chatMode : draftMode;
    let targetSessionId = activeSessionId;
    let appendedUserBubble = false;

    try {
      if (!targetSessionId) {
        const created = await apiJson<{ session: { runId: string; approvalMode?: ApprovalMode } }>('/api/sessions/new', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: trimmed.replace(/\s+/g, ' ').slice(0, 72),
            approvalMode: effectiveMode,
          }),
        });
        targetSessionId = created.session.runId;
        activeSessionRef.current = targetSessionId;
        setActiveSessionId(targetSessionId);
        setSessionTitle(trimmed.replace(/\s+/g, ' ').slice(0, 72));
        setChatMode(created.session.approvalMode ?? effectiveMode);
      }

      setFeed(prev => [...prev, { id: `u-${Date.now()}`, kind: 'user', text: trimmed }]);
      appendedUserBubble = true;
      setRunningSessions(prev => new Set(prev).add(targetSessionId!));

      await apiJson(`/api/sessions/${encodeURIComponent(targetSessionId)}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: trimmed, approvalMode: effectiveMode }),
      });
      void refreshRuntimeState(false);
    } catch (err) {
      if (targetSessionId) {
        setRunningSessions(prev => {
          const next = new Set(prev);
          next.delete(targetSessionId!);
          return next;
        });
      }
      const message = err instanceof Error ? err.message : 'Failed to send message';
      if (message.toLowerCase().includes('unauthorized')) {
        setAuthNeeded(true);
      }
      setGlobalError(message);
      setFeed(prev => [...prev, { id: `err-${Date.now()}`, kind: 'error', text: message }]);
      if (!appendedUserBubble) {
        throw err;
      }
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

  const handleChangeChatMode = async (mode: ApprovalMode) => {
    setChatMode(mode);
    if (!activeSessionId) {
      setDraftMode(mode);
      return;
    }
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(activeSessionId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approvalMode: mode }),
      });
      await refreshAll(activeSessionId);
    } catch (err) {
      reportError(err, 'Failed to change approval mode');
    }
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      if (sessionId === activeSessionId) setSessionTitle(title);
      await refreshAll();
    } catch (err) {
      reportError(err, 'Failed to rename chat');
    }
  };

  const handleForkSession = async (sessionId: string) => {
    try {
      const res = await apiJson<{ sessionId: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
        method: 'POST',
      });
      await refreshAll(res.sessionId);
      await loadSession(res.sessionId);
      flashNotice('Forked chat.');
    } catch (err) {
      reportError(err, 'Failed to fork chat');
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      if (sessionId === activeSessionId) {
        handleNewChat();
      }
      await refreshAll();
    } catch (err) {
      reportError(err, 'Failed to delete chat');
    }
  };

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
      // Reload active chat mode in case "Always allow" transitioned strict `ask` -> `allowlist`
      if (activeSessionId) {
        const detail = await apiJson<SessionDetailDto>(`/api/sessions/${encodeURIComponent(activeSessionId)}`).catch(() => null);
        if (detail) setChatMode(detail.approvalMode);
      }
      await refreshAll();
    } catch (err) {
      reportError(err, 'Failed to submit approval decision');
    }
  };

  const handleReverseReceipt = async (receiptId: string, force = false) => {
    try {
      const res = await apiJson<{ receipt?: ReceiptDto; warning?: string }>(
        `/api/receipts/${encodeURIComponent(receiptId)}/reverse`,
        {
          method: 'POST',
          ...(force ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: true }) } : {}),
        },
      );
      setFeed(prev =>
        prev.map(item => (item.receiptId === receiptId ? { ...item, reversible: false } : item)),
      );
      await refreshAll();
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
  };

  const handleReverseSession = async (sessionId: string, force = false): Promise<SessionReverseResultDto | null> => {
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/reverse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const data = await res.json().catch(() => ({})) as SessionReverseResultDto & { error?: string };
      if (res.status === 409 && !force && Array.isArray(data.conflicts) && data.conflicts.length > 0) {
        const conflictSummary = data.conflicts
          .slice(0, 5)
          .map(c => `• ${c.path ?? c.receiptId}: ${c.message}`)
          .join('\n');
        const extra = data.conflicts.length > 5 ? `\n(+${data.conflicts.length - 5} more)` : '';
        const hasNonForceable = data.conflicts.some(
          c => c.code === 'CHECKPOINT_EXPIRED' || c.code === 'CHECKPOINT_TOO_LARGE' || c.code === 'CHECKPOINT_NOT_FOUND',
        );
        if (hasNonForceable) {
          throw new Error(`Session undo cannot continue because one or more snapshots are unavailable:\n${conflictSummary}${extra}`);
        }
        if (window.confirm(`Session undo detected ${data.conflicts.length} conflict(s):\n\n${conflictSummary}${extra}\n\nForce undo all session file edits anyway?`)) {
          return handleReverseSession(sessionId, true);
        }
        return data;
      }
      if (!res.ok) {
        throw new Error(data.error ?? `Failed to undo session (${res.status})`);
      }
      const reversedIds = new Set((data.reversed ?? []).map(r => r.id));
      if (reversedIds.size > 0) {
        setFeed(prev => prev.map(item => (item.receiptId && reversedIds.has(item.receiptId) ? { ...item, reversible: false } : item)));
      }
      await refreshAll(sessionId);
      const parts: string[] = [];
      parts.push(
        data.reversed.length > 0
          ? `Undid ${data.reversed.length} file edit${data.reversed.length === 1 ? '' : 's'} in this chat.`
          : 'No remaining reversible file edits in this chat.',
      );
      if (data.warnings?.length) {
        parts.push('Git HEAD moved since some edits (working tree updated only).');
      }
      if (data.irreversibleActions?.length) {
        parts.push(`${data.irreversibleActions.length} shell/script action${data.irreversibleActions.length === 1 ? '' : 's'} could not be automatically undone.`);
      }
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

  const handleVerifyReceipts = async (): Promise<ReceiptChainVerificationDto> => {
    return apiJson<ReceiptChainVerificationDto>('/api/receipts/verify');
  };

  const handlePrepareViewAction = async (
    capability: string,
    input: Record<string, unknown>,
  ): Promise<PreparedActionDto> => {
    return apiJson<PreparedActionDto>('/api/actions/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capability, input }),
    });
  };

  const handleRunViewAction = async (
    capability: string,
    input: Record<string, unknown>,
    actionToken?: string,
    confirmation?: { inputHash: string },
  ) => {
    try {
      await apiJson('/api/actions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability, input, actionToken, confirmation }),
      });
      await refreshAll();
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

  // Workspace File Browser (read-only)
  const handleListWorkspaceFiles = async (dir = ''): Promise<{ dir: string; entries: WorkspaceFileEntryDto[] }> => {
    const query = dir ? `?dir=${encodeURIComponent(dir)}` : '';
    return apiJson<{ dir: string; entries: WorkspaceFileEntryDto[] }>(`/api/workspace/files${query}`);
  };

  const handleReadWorkspaceFile = async (relPath: string): Promise<WorkspaceFileContentDto> => {
    return apiJson<WorkspaceFileContentDto>(`/api/workspace/file?path=${encodeURIComponent(relPath)}`);
  };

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
    await refreshAll();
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
    await refreshAll();
  };

  const handleDeleteAllowlistRule = async (id: string) => {
    try {
      await apiJson(`/api/allowlist/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await refreshAll();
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
    const endpoint = payload.isEdit
      ? `/api/connectors/${encodeURIComponent(payload.name)}`
      : '/api/connectors';
    await apiJson(endpoint, {
      method: payload.isEdit ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await refreshAll();
  };

  const handleDeleteConnector = async (name: string) => {
    try {
      await apiJson(`/api/connectors/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await refreshAll();
    } catch (err) {
      reportError(err, `Failed to delete connector ${name}`);
      throw err;
    }
  };

  const handleTestConnector = async (name: string) => {
    await apiJson(`/api/connectors/${encodeURIComponent(name)}/test`, { method: 'POST' });
    await refreshAll();
  };

  const handleReloadConnectors = async () => {
    await apiJson('/api/connectors/reload', { method: 'POST' });
    await refreshAll();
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
    await refreshAll();
  };

  const handleDeleteSubagent = async (name: string) => {
    try {
      await apiJson(`/api/subagents/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await refreshAll();
    } catch (err) {
      reportError(err, `Failed to delete subagent ${name}`);
      throw err;
    }
  };

  const handleReadSkill = async (name: string): Promise<SkillContentDto> => {
    return apiJson<SkillContentDto>(`/api/skills/${encodeURIComponent(name)}`);
  };

  const handleSaveSkill = async (name: string, content: string): Promise<SkillContentDto> => {
    const saved = await apiJson<SkillContentDto>(`/api/skills/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    await refreshAll();
    return saved;
  };

  const handleDeleteSkill = async (name: string) => {
    try {
      await apiJson(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await refreshAll();
    } catch (err) {
      reportError(err, `Failed to delete skill ${name}`);
      throw err;
    }
  };

  // Settings, Secrets, Vars
  const handleUpdateSettings = async (patch: Parameters<typeof SettingsPage>[0]['onUpdateSettings'] extends (p: infer P) => Promise<void> ? P : never) => {
    const updated = await apiJson<StudioSettingsDto>('/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    setSettings(updated);
    await refreshAll();
  };

  const handleSaveSecret = async (payload: { name: string; value: string; scope: 'workspace' | 'global'; allow: string[] }) => {
    await apiJson('/api/secrets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await refreshAll();
  };

  const handleUpdateSecretTargets = async (name: string, allow: string[], scope: 'workspace' | 'global') => {
    await apiJson(`/api/secrets/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allow, scope }),
    });
    await refreshAll();
  };

  const handleDeleteSecret = async (name: string, scope: 'workspace' | 'global') => {
    try {
      await apiJson(`/api/secrets/${encodeURIComponent(name)}?scope=${scope}`, { method: 'DELETE' });
      await refreshAll();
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
    await refreshAll();
  };

  const handleDeleteVar = async (name: string, scope: 'workspace' | 'global') => {
    try {
      await apiJson(`/api/vars/${encodeURIComponent(name)}?scope=${scope}`, { method: 'DELETE' });
      await refreshAll();
    } catch (err) {
      reportError(err, `Failed to delete variable ${name}`);
      throw err;
    }
  };

  const workspacePath = settings?.workspace ?? health?.workspace ?? '';
  const workspaceName = settings?.workspaceName ?? basenamePath(workspacePath || 'Workspace');
  const providerDisplay = (p?: string) =>
    p === 'claude-cli' ? 'Claude Code CLI' : p === 'codex-cli' ? 'Codex CLI' : p ?? 'model';
  const modelLabel = settings?.config.model
    ? `${providerDisplay(settings.config.provider)} · ${settings.config.model}`
    : settings?.config.provider
      ? providerDisplay(settings.config.provider)
      : 'Default model';
  const modelConfigured = Boolean(settings?.activeModelConfigured ?? settings?.doctor.providerConfigured);
  const isRunning = Boolean(activeSessionId && runningSessions.has(activeSessionId));

  const pendingApprovalsBySession = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const a of approvals) {
      counts[a.sessionId] = (counts[a.sessionId] ?? 0) + 1;
    }
    return counts;
  }, [approvals]);

  return (
    <div className="studio-shell">
      {mobileSidebarOpen && (
        <div
          className="mobile-sidebar-backdrop"
          onClick={() => setMobileSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      <Sidebar
        collapsed={sidebarCollapsed}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onToggleCollapse={() => setSidebarCollapsed(v => !v)}
        workspacePath={workspacePath}
        recentWorkspaces={settings?.recentWorkspaces ?? []}
        sessions={sessions}
        activeSessionId={activeSessionId}
        activeNav={nav}
        connectorsCount={connectors.filter(c => c.enabled).length}
        pendingApprovalCount={approvals.length}
        pendingApprovalsBySession={pendingApprovalsBySession}
        installEvent={installEvent}
        onTriggerInstall={() => {
          if (!installEvent) return;
          void installEvent.prompt().then(() => setInstallEvent(null));
        }}
        onNewChat={handleNewChat}
        onSelectSession={id => {
          userInteractedRef.current = true;
          void loadSession(id);
        }}
        onRenameSession={handleRenameSession}
        onForkSession={handleForkSession}
        onDeleteSession={handleDeleteSession}
        onSelectNav={next => {
          setNav(next);
          setMobileSidebarOpen(false);
        }}
        onOpenFolder={handleOpenFolder}
        onNewProject={handleNewProject}
        onSwitchWorkspace={handleSwitchWorkspaceFromSidebar}
        onRequestDeleteProject={path => setDeleteProjectTarget(path)}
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

        {nav === 'chat' && (
          <ChatView
            workspaceName={workspaceName}
            sessionId={activeSessionId}
            sessionTitle={sessionTitle}
            chatMode={chatMode}
            allowlistCount={allowlistRules.length}
            modelLabel={modelLabel}
            modelConfigured={modelConfigured}
            voiceConfig={settings?.config.voice}
            isRunning={isRunning}
            feed={feed}
            streamingText={streamingText}
            streamingReasoning={streamingReasoning}
            approvals={approvals}
            views={views.filter(v => !v.sessionId || v.sessionId === activeSessionId)}
            humanView={humanView}
            receipts={receipts}
            sessionReceipts={sessionReceipts}
            sessionUsage={activeSessionId ? sessionUsage[activeSessionId] : undefined}
            onSendPrompt={handleSendPrompt}
            onCancelRun={handleCancelRun}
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
        )}

        {nav === 'connectors' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-muted)' }}>Loading connectors…</div>}>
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
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-muted)' }}>Loading memories…</div>}>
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
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--text-muted)' }}>Loading settings…</div>}>
            <SettingsPage
              activeTab={settingsTab}
              onSelectTab={setSettingsTab}
              theme={theme}
              onChangeTheme={setTheme}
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
              onRefreshSettings={async () => {
                await refreshAll();
              }}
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
                await refreshAll();
              }}
              onRemovePolicy={async id => {
                await apiJson(`/api/policies/${encodeURIComponent(id)}`, { method: 'DELETE' });
                await refreshAll();
              }}
              onRestorePolicy={async id => {
                await apiJson(`/api/policies/${encodeURIComponent(id)}/restore`, { method: 'POST' });
                await refreshAll();
              }}
              onRestoreDefaultPolicies={async () => {
                const data = await apiJson<{ restored?: number }>('/api/policies/restore-defaults', { method: 'POST' });
                await refreshAll();
                return data.restored ?? 0;
              }}
              onRevokeDelegation={async id => {
                try {
                  await apiJson(`/api/delegations/${encodeURIComponent(id)}`, { method: 'DELETE' });
                  await refreshAll();
                } catch (err) {
                  reportError(err, 'Failed to revoke delegation');
                  throw err;
                }
              }}
            />
          </Suspense>
        )}
      </main>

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
