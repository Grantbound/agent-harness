import React, { useMemo, useState } from 'react';
import {
  CheckIcon,
  CheckListIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EditIcon,
  FileTextIcon,
  MessageIcon,
  RefreshIcon,
  SendIcon,
  SparklesIcon,
  XIcon,
} from './Icons';

// ---------------------------------------------------------------------------
// Exported DTOs (aligned with @grantbound/agent-harness engine & server)
// ---------------------------------------------------------------------------

export type PlanStatus = 'draft' | 'awaiting_approval' | 'approved' | 'rejected';

export interface PlanComment {
  id: string;
  lineStart: number;
  lineEnd: number;
  quote: string;
  body: string;
  resolved: boolean;
  createdAt: string;
}

export interface SessionPlan {
  sessionId: string;
  title: string;
  markdown: string;
  status: PlanStatus;
  comments: PlanComment[];
  updatedAt: string;
}

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface SessionStep {
  id: string;
  title: string;
  status: StepStatus;
  detail?: string;
}

export interface SessionStepsState {
  sessionId: string;
  steps: SessionStep[];
  focus: string;
  updatedAt: string;
}

export type SwarmTaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface SwarmMessage {
  seq: number;
  channel: string;
  sender: string;
  text: string;
  mentions: string[];
  createdAt: string;
}

export interface SwarmTask {
  id: string;
  channel: string;
  title: string;
  description: string;
  status: SwarmTaskStatus;
  owner: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PlanStepsTab = 'plan' | 'steps' | 'swarm';

export interface CompactStepsBarProps {
  steps: SessionStep[];
  focus?: string;
  defaultExpanded?: boolean;
  onOpenPane?: () => void;
  className?: string;
}

export interface PlanStepsPaneProps {
  plan?: SessionPlan | null;
  stepsState?: SessionStepsState | null;
  steps?: SessionStep[];
  focus?: string;
  swarmMessages?: SwarmMessage[];
  swarmTasks?: SwarmTask[];
  activeTab?: PlanStepsTab;
  initialTab?: PlanStepsTab;
  onTabChange?: (tab: PlanStepsTab) => void;
  onSavePlan?: (patch: { title?: string; markdown: string; status?: PlanStatus }) => void | Promise<void>;
  onApprovePlan?: () => void | Promise<void>;
  onAddPlanComment?: (comment: {
    lineStart: number;
    lineEnd?: number;
    quote?: string;
    body: string;
  }) => void | Promise<void>;
  onResolvePlanComment?: (commentId: string, resolved: boolean) => void | Promise<void>;
  onSendCommentsToAgent?: (comments: PlanComment[]) => void | Promise<void>;
  onPostSwarmMessage?: (text: string, channel?: string) => void | Promise<void>;
  onRefreshSwarm?: () => void | Promise<void>;
  defaultSwarmChannel?: string;
  approving?: boolean;
  savingPlan?: boolean;
  postingSwarm?: boolean;
  onClose?: () => void;
  className?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getPlanStatusMeta(status: PlanStatus): { label: string; badgeClass: string } {
  switch (status) {
    case 'approved':
      return { label: 'Approved', badgeClass: 'badge allow' };
    case 'awaiting_approval':
      return { label: 'Awaiting Approval', badgeClass: 'badge warn' };
    case 'rejected':
      return { label: 'Rejected', badgeClass: 'badge danger' };
    default:
      return { label: 'Draft', badgeClass: 'badge info' };
  }
}

function getSwarmTaskStatusStyle(status: SwarmTaskStatus): {
  label: string;
  color: string;
  bg: string;
} {
  switch (status) {
    case 'done':
      return { label: 'Done', color: 'var(--allow)', bg: 'var(--allow-soft)' };
    case 'in_progress':
      return { label: 'In Progress', color: 'var(--info)', bg: 'var(--info-soft)' };
    case 'blocked':
      return { label: 'Blocked', color: 'var(--danger)', bg: 'var(--danger-soft)' };
    default:
      return { label: 'Pending', color: 'var(--muted)', bg: 'var(--surface-alt)' };
  }
}

function senderBadgeTone(sender: string): { color: string; bg: string } {
  const lower = sender.toLowerCase();
  if (lower === 'coordinator') return { color: 'var(--accent)', bg: 'var(--accent-soft)' };
  if (lower === 'user' || lower === 'human') return { color: 'var(--allow)', bg: 'var(--allow-soft)' };
  let hash = 0;
  for (let i = 0; i < lower.length; i++) {
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  }
  const palette = [
    { color: 'var(--info)', bg: 'var(--info-soft)' },
    { color: 'var(--warn)', bg: 'var(--warn-soft)' },
    { color: 'var(--allow)', bg: 'var(--allow-soft)' },
    { color: 'var(--accent)', bg: 'var(--accent-soft)' },
  ];
  return palette[hash % palette.length]!;
}

function renderSwarmText(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(@[a-zA-Z0-9_-]+)/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = regex.exec(text)) !== null) {
    if (m.index > lastIdx) {
      parts.push(text.slice(lastIdx, m.index));
    }
    const mention = m[0];
    const isAll = mention.toLowerCase() === '@all';
    parts.push(
      <span
        key={key++}
        style={{
          color: isAll ? 'var(--warn)' : 'var(--info)',
          background: isAll ? 'var(--warn-soft)' : 'var(--info-soft)',
          padding: '0 4px',
          borderRadius: 4,
          fontWeight: 600,
          fontSize: '0.95em',
        }}
      >
        {mention}
      </span>,
    );
    lastIdx = m.index + mention.length;
  }
  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx));
  }
  return parts;
}

function StepStatusIcon({ status, size = 15 }: { status: StepStatus; size?: number }) {
  if (status === 'done') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-label="Done" style={{ flexShrink: 0 }}>
        <circle cx="10" cy="10" r="8.5" fill="var(--allow-soft)" stroke="var(--allow)" strokeWidth="1.6" />
        <path d="M6.5 10.2l2.3 2.3 4.8-5" stroke="var(--allow)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === 'in_progress') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-label="In progress" style={{ flexShrink: 0 }}>
        <circle cx="10" cy="10" r="8.5" fill="var(--info-soft)" stroke="var(--info)" strokeWidth="1.6" />
        <circle cx="10" cy="10" r="3.4" fill="var(--info)" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-label="Failed" style={{ flexShrink: 0 }}>
        <circle cx="10" cy="10" r="8.5" fill="var(--danger-soft)" stroke="var(--danger)" strokeWidth="1.6" />
        <path d="M7.2 7.2l5.6 5.6M12.8 7.2l-5.6 5.6" stroke="var(--danger)" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === 'skipped') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-label="Skipped" style={{ flexShrink: 0 }}>
        <circle cx="10" cy="10" r="8.5" fill="var(--surface-alt)" stroke="var(--muted)" strokeWidth="1.5" strokeDasharray="3 2" />
        <path d="M6.8 10h6.4" stroke="var(--muted)" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-label="Pending" style={{ flexShrink: 0 }}>
      <circle cx="10" cy="10" r="8.5" stroke="var(--muted)" strokeWidth="1.5" opacity="0.7" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// CompactStepsBar (inline collapsible bar for top of ChatView)
// ---------------------------------------------------------------------------

export function CompactStepsBar({
  steps,
  focus,
  defaultExpanded = false,
  onOpenPane,
  className,
}: CompactStepsBarProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const summary = useMemo(() => {
    const total = steps.length;
    const done = steps.filter(s => s.status === 'done').length;
    const failed = steps.filter(s => s.status === 'failed').length;
    const active = steps.find(s => s.status === 'in_progress');
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return { total, done, failed, active, pct };
  }, [steps]);

  if (summary.total === 0 && !focus) {
    return null;
  }

  const focusLabel = focus?.trim() || summary.active?.title || (summary.done === summary.total && summary.total > 0 ? 'All steps complete' : 'Ready');

  return (
    <div
      className={className}
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 10,
        overflow: 'hidden',
        margin: '0 0 8px 0',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '7px 11px',
          cursor: 'pointer',
          userSelect: 'none',
        }}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded(prev => !prev);
          }
        }}
      >
        <span style={{ color: 'var(--muted)', display: 'flex', alignItems: 'center' }}>
          {expanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
        </span>

        <StepStatusIcon
          status={
            summary.failed > 0
              ? 'failed'
              : summary.active
                ? 'in_progress'
                : summary.done === summary.total && summary.total > 0
                  ? 'done'
                  : 'pending'
          }
          size={14}
        />

        <span
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: 'var(--text)',
            whiteSpace: 'nowrap',
          }}
        >
          {summary.done}/{summary.total} steps
        </span>

        <span style={{ color: 'var(--muted)', fontSize: 12 }}>·</span>

        <span
          style={{
            fontSize: 12,
            color: 'var(--text-2)',
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={focusLabel}
        >
          {focusLabel}
        </span>

        <div
          style={{
            width: 56,
            height: 5,
            borderRadius: 999,
            background: 'var(--surface-alt)',
            border: '1px solid var(--border-soft)',
            overflow: 'hidden',
            flexShrink: 0,
          }}
          aria-hidden="true"
        >
          <div
            style={{
              width: `${summary.pct}%`,
              height: '100%',
              background: summary.failed > 0 ? 'var(--danger)' : summary.pct === 100 ? 'var(--allow)' : 'var(--info)',
              transition: 'width 0.2s ease',
            }}
          />
        </div>

        {onOpenPane && (
          <button
            type="button"
            className="btn subtle tiny"
            style={{ padding: '2px 7px', fontSize: 11 }}
            onClick={e => {
              e.stopPropagation();
              onOpenPane();
            }}
          >
            Open
          </button>
        )}
      </div>

      {expanded && steps.length > 0 && (
        <div
          style={{
            borderTop: '1px solid var(--border-soft)',
            background: 'var(--surface-alt)',
            padding: '8px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: 220,
            overflowY: 'auto',
          }}
        >
          {steps.map((step, idx) => (
            <div
              key={step.id || idx}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                fontSize: 12,
                color: step.status === 'skipped' ? 'var(--muted)' : 'var(--text)',
                textDecoration: step.status === 'skipped' ? 'line-through' : 'none',
              }}
            >
              <div style={{ marginTop: 1 }}>
                <StepStatusIcon status={step.status} size={13} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: step.status === 'in_progress' ? 600 : 450 }}>{step.title}</div>
                {step.detail && (
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 1 }}>{step.detail}</div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// PlanStepsPane
// ---------------------------------------------------------------------------

export function PlanStepsPane({
  plan,
  stepsState,
  steps: stepsProp,
  focus: focusProp,
  swarmMessages = [],
  swarmTasks = [],
  activeTab: controlledTab,
  initialTab = 'plan',
  onTabChange,
  onSavePlan,
  onApprovePlan,
  onAddPlanComment,
  onResolvePlanComment,
  onSendCommentsToAgent,
  onPostSwarmMessage,
  onRefreshSwarm,
  defaultSwarmChannel = 'default',
  approving = false,
  savingPlan = false,
  postingSwarm = false,
  onClose,
  className,
}: PlanStepsPaneProps) {
  const [internalTab, setInternalTab] = useState<PlanStepsTab>(initialTab);
  const currentTab = controlledTab ?? internalTab;

  const setTab = (next: PlanStepsTab) => {
    setInternalTab(next);
    onTabChange?.(next);
  };

  // Plan editor state
  const [editingMarkdown, setEditingMarkdown] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftMarkdown, setDraftMarkdown] = useState('');

  // Inline comment composer state
  const [commentLine, setCommentLine] = useState<number | null>(null);
  const [commentLineEnd, setCommentLineEnd] = useState<number | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [showResolvedComments, setShowResolvedComments] = useState(false);
  const [submittingComment, setSubmittingComment] = useState(false);

  // Swarm board state
  const [channelFilter, setChannelFilter] = useState<string>('all');
  const [swarmInput, setSwarmInput] = useState('');
  const [swarmTargetChannel, setSwarmTargetChannel] = useState(defaultSwarmChannel);
  const [showTasksSection, setShowTasksSection] = useState(true);

  const steps = stepsProp ?? stepsState?.steps ?? [];
  const focus = focusProp ?? stepsState?.focus ?? '';

  const planLines = useMemo(() => (plan?.markdown ?? '').split('\n'), [plan?.markdown]);

  const commentsByLine = useMemo(() => {
    const map = new Map<number, PlanComment[]>();
    for (const c of plan?.comments ?? []) {
      const arr = map.get(c.lineStart) ?? [];
      arr.push(c);
      map.set(c.lineStart, arr);
    }
    return map;
  }, [plan?.comments]);

  const unresolvedComments = useMemo(
    () => (plan?.comments ?? []).filter(c => !c.resolved),
    [plan?.comments],
  );

  const stepStats = useMemo(() => {
    const total = steps.length;
    const done = steps.filter(s => s.status === 'done').length;
    const inProgress = steps.filter(s => s.status === 'in_progress').length;
    const failed = steps.filter(s => s.status === 'failed').length;
    const skipped = steps.filter(s => s.status === 'skipped').length;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return { total, done, inProgress, failed, skipped, pct };
  }, [steps]);

  const swarmChannels = useMemo(() => {
    const set = new Set<string>();
    for (const m of swarmMessages) if (m.channel) set.add(m.channel);
    for (const t of swarmTasks) if (t.channel) set.add(t.channel);
    return Array.from(set).sort();
  }, [swarmMessages, swarmTasks]);

  const filteredSwarmMessages = useMemo(
    () =>
      channelFilter === 'all'
        ? swarmMessages
        : swarmMessages.filter(m => m.channel === channelFilter),
    [swarmMessages, channelFilter],
  );

  const filteredSwarmTasks = useMemo(
    () =>
      channelFilter === 'all'
        ? swarmTasks
        : swarmTasks.filter(t => t.channel === channelFilter),
    [swarmTasks, channelFilter],
  );

  const beginEditPlan = () => {
    setDraftTitle(plan?.title ?? 'Implementation Plan');
    setDraftMarkdown(plan?.markdown ?? '');
    setEditingMarkdown(true);
    setCommentLine(null);
  };

  const handleSavePlan = async () => {
    if (!onSavePlan) return;
    await onSavePlan({
      title: draftTitle.trim() || 'Implementation Plan',
      markdown: draftMarkdown,
      status: plan?.status ?? 'draft',
    });
    setEditingMarkdown(false);
  };

  const openLineComment = (lineNumber: number) => {
    if (!onAddPlanComment) return;
    if (commentLine === lineNumber) {
      setCommentLine(null);
      setCommentLineEnd(null);
      setCommentDraft('');
      return;
    }
    setCommentLine(lineNumber);
    setCommentLineEnd(lineNumber);
    setCommentDraft('');
  };

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onAddPlanComment || commentLine === null) return;
    const body = commentDraft.trim();
    if (!body) return;
    const endLine = Math.max(commentLine, commentLineEnd ?? commentLine);
    const quote = planLines
      .slice(commentLine - 1, endLine)
      .join('\n')
      .trim()
      .slice(0, 240);
    setSubmittingComment(true);
    try {
      await onAddPlanComment({
        lineStart: commentLine,
        lineEnd: endLine,
        quote,
        body,
      });
      setCommentLine(null);
      setCommentLineEnd(null);
      setCommentDraft('');
    } finally {
      setSubmittingComment(false);
    }
  };

  const handlePostSwarm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onPostSwarmMessage) return;
    const text = swarmInput.trim();
    if (!text) return;
    const channel = channelFilter !== 'all' ? channelFilter : swarmTargetChannel.trim() || defaultSwarmChannel;
    await onPostSwarmMessage(text, channel);
    setSwarmInput('');
  };

  const statusMeta = plan ? getPlanStatusMeta(plan.status) : null;

  return (
    <div
      className={className}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg)',
        color: 'var(--text)',
      }}
    >
      {/* Pane Header & Subtabs */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '10px 12px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--sidebar-bg)',
          flexShrink: 0,
        }}
      >
        <div className="modal-tabs" role="tablist" aria-label="Plan, steps, and swarm tabs" style={{ gap: 4 }}>
          <button
            type="button"
            role="tab"
            aria-selected={currentTab === 'plan'}
            className={`modal-tab${currentTab === 'plan' ? ' active' : ''}`}
            style={{ padding: '5px 10px', fontSize: 12.5 }}
            onClick={() => setTab('plan')}
          >
            <FileTextIcon size={13} />
            <span>Plan</span>
            {unresolvedComments.length > 0 && (
              <span
                style={{
                  fontSize: 10.5,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: 'var(--warn-soft)',
                  color: 'var(--warn)',
                  fontWeight: 700,
                }}
              >
                {unresolvedComments.length}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={currentTab === 'steps'}
            className={`modal-tab${currentTab === 'steps' ? ' active' : ''}`}
            style={{ padding: '5px 10px', fontSize: 12.5 }}
            onClick={() => setTab('steps')}
          >
            <CheckListIcon size={13} />
            <span>Tasks / Steps</span>
            {stepStats.total > 0 && (
              <span
                style={{
                  fontSize: 10.5,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: stepStats.done === stepStats.total ? 'var(--allow-soft)' : 'var(--surface-alt)',
                  color: stepStats.done === stepStats.total ? 'var(--allow)' : 'var(--text-2)',
                  fontWeight: 650,
                }}
              >
                {stepStats.done}/{stepStats.total}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={currentTab === 'swarm'}
            className={`modal-tab${currentTab === 'swarm' ? ' active' : ''}`}
            style={{ padding: '5px 10px', fontSize: 12.5 }}
            onClick={() => setTab('swarm')}
          >
            <MessageIcon size={13} />
            <span>Swarm Board</span>
            {(swarmMessages.length > 0 || swarmTasks.length > 0) && (
              <span
                style={{
                  fontSize: 10.5,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: 'var(--surface-alt)',
                  color: 'var(--text-2)',
                  fontWeight: 650,
                }}
              >
                {swarmMessages.length}
              </span>
            )}
          </button>
        </div>

        {onClose && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Close plan and steps pane"
            onClick={onClose}
            style={{ padding: 5 }}
          >
            <XIcon size={14} />
          </button>
        )}
      </div>

      {/* ================================================================ */}
      {/* TAB 1: PLAN                                                      */}
      {/* ================================================================ */}
      {currentTab === 'plan' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {!plan && !editingMarkdown ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: 28,
                textAlign: 'center',
                color: 'var(--muted)',
              }}
            >
              <FileTextIcon size={28} />
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>No implementation plan yet</div>
              <div style={{ fontSize: 12.5, maxWidth: 320 }}>
                Switch to <code>/plan</code> mode to have the agent draft a reviewable plan, or write one directly.
              </div>
              {onSavePlan && (
                <button type="button" className="btn secondary" onClick={beginEditPlan} style={{ marginTop: 4 }}>
                  <EditIcon size={13} /> Draft Plan Markdown
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Plan Toolbar */}
              <div
                style={{
                  padding: '10px 14px',
                  borderBottom: '1px solid var(--border-soft)',
                  background: 'var(--surface)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 180px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 650, fontSize: 14, color: 'var(--text)' }}>
                      {plan?.title || 'Implementation Plan'}
                    </span>
                    {statusMeta && <span className={statusMeta.badgeClass}>{statusMeta.label}</span>}
                  </div>
                  {plan?.updatedAt && (
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                      Updated {formatShortTime(plan.updatedAt)}
                      {onAddPlanComment && !editingMarkdown && ' · Click any line to comment'}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  {onSavePlan && (
                    <button
                      type="button"
                      className="btn subtle"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      onClick={() => (editingMarkdown ? setEditingMarkdown(false) : beginEditPlan())}
                    >
                      <EditIcon size={13} />
                      {editingMarkdown ? 'View Lines' : 'Edit Markdown'}
                    </button>
                  )}

                  {onSendCommentsToAgent && unresolvedComments.length > 0 && !editingMarkdown && (
                    <button
                      type="button"
                      className="btn secondary"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      onClick={() => void onSendCommentsToAgent(unresolvedComments)}
                    >
                      <SendIcon size={12} />
                      Send comments to agent ({unresolvedComments.length})
                    </button>
                  )}

                  {onApprovePlan && plan && plan.status !== 'approved' && !editingMarkdown && (
                    <button
                      type="button"
                      className="btn primary"
                      style={{ padding: '6px 12px', fontSize: 12.5 }}
                      disabled={approving}
                      onClick={() => void onApprovePlan()}
                    >
                      <SparklesIcon size={13} />
                      {approving ? 'Approving…' : 'Proceed & Execute'}
                    </button>
                  )}
                </div>
              </div>

              {/* Plan Content: Markdown Editor vs Line-Numbered Commentable View */}
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 14 }}>
                {editingMarkdown ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, height: '100%' }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-2)' }}>
                      <span>Plan Title</span>
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={e => setDraftTitle(e.target.value)}
                        placeholder="Implementation Plan"
                        style={{
                          padding: '7px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          background: 'var(--surface)',
                          color: 'var(--text)',
                          fontSize: 13,
                        }}
                      />
                    </label>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-2)', flex: 1 }}>
                      <span>Plan Markdown</span>
                      <textarea
                        value={draftMarkdown}
                        onChange={e => setDraftMarkdown(e.target.value)}
                        placeholder="# Plan\n\n1. Inspect files\n2. Implement changes\n3. Run verification"
                        rows={16}
                        style={{
                          flex: 1,
                          minHeight: 260,
                          padding: '10px 12px',
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          background: 'var(--code-bg)',
                          color: 'var(--text)',
                          fontFamily: 'var(--mono)',
                          fontSize: 12.5,
                          lineHeight: 1.55,
                          resize: 'vertical',
                        }}
                      />
                    </label>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                      <button
                        type="button"
                        className="btn subtle"
                        onClick={() => setEditingMarkdown(false)}
                        disabled={savingPlan}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => void handleSavePlan()}
                        disabled={savingPlan}
                      >
                        {savingPlan ? 'Saving…' : 'Save Plan'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {/* Line-numbered document */}
                    <div
                      style={{
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        background: 'var(--surface)',
                        overflow: 'hidden',
                      }}
                    >
                      {planLines.map((lineText, idx) => {
                        const lineNo = idx + 1;
                        const lineComments = (commentsByLine.get(lineNo) ?? []).filter(
                          c => showResolvedComments || !c.resolved,
                        );
                        const isSelected = commentLine === lineNo;
                        const isHeading = /^#{1,6}\s+/.test(lineText);
                        const isCodeFence = lineText.trimStart().startsWith('```');

                        return (
                          <div key={lineNo}>
                            <div
                              onClick={() => openLineComment(lineNo)}
                              role={onAddPlanComment ? 'button' : undefined}
                              tabIndex={onAddPlanComment ? 0 : undefined}
                              onKeyDown={e => {
                                if (onAddPlanComment && (e.key === 'Enter' || e.key === ' ')) {
                                  e.preventDefault();
                                  openLineComment(lineNo);
                                }
                              }}
                              title={onAddPlanComment ? `Click to comment on line ${lineNo}` : undefined}
                              style={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                gap: 10,
                                padding: '2px 10px 2px 0',
                                cursor: onAddPlanComment ? 'pointer' : 'default',
                                background: isSelected
                                  ? 'var(--accent-soft)'
                                  : lineComments.length > 0
                                    ? 'var(--warn-soft)'
                                    : 'transparent',
                                borderLeft: isSelected
                                  ? '2px solid var(--accent)'
                                  : lineComments.length > 0
                                    ? '2px solid var(--warn)'
                                    : '2px solid transparent',
                              }}
                            >
                              <span
                                style={{
                                  width: 40,
                                  flexShrink: 0,
                                  textAlign: 'right',
                                  paddingRight: 8,
                                  fontFamily: 'var(--mono)',
                                  fontSize: 11,
                                  color: isSelected ? 'var(--accent)' : 'var(--muted)',
                                  userSelect: 'none',
                                  lineHeight: '21px',
                                }}
                              >
                                {lineNo}
                              </span>
                              <span
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  whiteSpace: 'pre-wrap',
                                  wordBreak: 'break-word',
                                  fontFamily: isCodeFence ? 'var(--mono)' : 'var(--sans)',
                                  fontSize: isHeading ? 13.5 : 12.8,
                                  fontWeight: isHeading ? 650 : 400,
                                  color: isCodeFence ? 'var(--muted)' : 'var(--text)',
                                  lineHeight: '21px',
                                }}
                              >
                                {lineText || '\u00A0'}
                              </span>
                              {lineComments.length > 0 && (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    fontWeight: 700,
                                    color: 'var(--warn)',
                                    padding: '1px 6px',
                                    borderRadius: 999,
                                    background: 'var(--surface)',
                                    border: '1px solid var(--warn)',
                                    marginTop: 1,
                                  }}
                                >
                                  {lineComments.length}
                                </span>
                              )}
                            </div>

                            {/* Inline Comment Composer */}
                            {isSelected && onAddPlanComment && (
                              <form
                                onSubmit={e => void handleAddComment(e)}
                                style={{
                                  margin: '6px 12px 8px 42px',
                                  padding: 10,
                                  borderRadius: 9,
                                  background: 'var(--surface-alt)',
                                  border: '1px solid var(--accent)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 8,
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-2)' }}>
                                    Add inline comment on L{lineNo}
                                    {commentLineEnd && commentLineEnd > lineNo ? `–L${commentLineEnd}` : ''}
                                  </span>
                                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--muted)' }}>
                                    <span>End line</span>
                                    <input
                                      type="number"
                                      min={lineNo}
                                      max={planLines.length}
                                      value={commentLineEnd ?? lineNo}
                                      onChange={e => setCommentLineEnd(Math.max(lineNo, Number(e.target.value) || lineNo))}
                                      style={{
                                        width: 54,
                                        padding: '2px 5px',
                                        borderRadius: 5,
                                        border: '1px solid var(--border)',
                                        background: 'var(--surface)',
                                        color: 'var(--text)',
                                        fontSize: 11,
                                        fontFamily: 'var(--mono)',
                                      }}
                                    />
                                  </label>
                                </div>
                                <textarea
                                  autoFocus
                                  rows={2}
                                  value={commentDraft}
                                  onChange={e => setCommentDraft(e.target.value)}
                                  placeholder="Request a change, note a constraint, or ask a question about this line…"
                                  style={{
                                    width: '100%',
                                    padding: '7px 9px',
                                    borderRadius: 7,
                                    border: '1px solid var(--border)',
                                    background: 'var(--surface)',
                                    color: 'var(--text)',
                                    fontSize: 12.5,
                                    resize: 'vertical',
                                  }}
                                />
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                  <button
                                    type="button"
                                    className="btn subtle tiny"
                                    onClick={() => {
                                      setCommentLine(null);
                                      setCommentLineEnd(null);
                                      setCommentDraft('');
                                    }}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="submit"
                                    className="btn primary tiny"
                                    disabled={submittingComment || !commentDraft.trim()}
                                  >
                                    {submittingComment ? 'Adding…' : 'Add Comment'}
                                  </button>
                                </div>
                              </form>
                            )}

                            {/* Inline Comment Cards anchored to this line */}
                            {lineComments.map(c => (
                              <div
                                key={c.id}
                                style={{
                                  margin: '4px 12px 8px 42px',
                                  padding: '8px 10px',
                                  borderRadius: 8,
                                  background: 'var(--surface-alt)',
                                  border: `1px solid ${c.resolved ? 'var(--border-soft)' : 'var(--warn)'}`,
                                  opacity: c.resolved ? 0.68 : 1,
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 5,
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                  <span style={{ fontSize: 11, fontFamily: 'var(--mono)', color: 'var(--muted)' }}>
                                    L{c.lineStart}
                                    {c.lineEnd > c.lineStart ? `–L${c.lineEnd}` : ''} · {formatShortTime(c.createdAt)}
                                  </span>
                                  {onResolvePlanComment && (
                                    <button
                                      type="button"
                                      className="btn subtle tiny"
                                      style={{ padding: '2px 7px', fontSize: 11 }}
                                      onClick={() => void onResolvePlanComment(c.id, !c.resolved)}
                                    >
                                      <CheckIcon size={11} />
                                      {c.resolved ? 'Reopen' : 'Resolve'}
                                    </button>
                                  )}
                                </div>
                                {c.quote && (
                                  <div
                                    style={{
                                      fontSize: 11.5,
                                      fontFamily: 'var(--mono)',
                                      color: 'var(--muted)',
                                      borderLeft: '2px solid var(--border)',
                                      paddingLeft: 8,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {c.quote}
                                  </div>
                                )}
                                <div style={{ fontSize: 12.5, color: 'var(--text)', whiteSpace: 'pre-wrap' }}>
                                  {c.body}
                                </div>
                              </div>
                            ))}
                          </div>
                        );
                      })}
                    </div>

                    {/* Comments Footer Controls */}
                    {(plan?.comments.length ?? 0) > 0 && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          padding: '8px 12px',
                          borderRadius: 9,
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--text-2)' }}>
                          <span>
                            {unresolvedComments.length} open · {(plan?.comments.length ?? 0) - unresolvedComments.length} resolved
                          </span>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', fontSize: 11.5, color: 'var(--muted)' }}>
                            <input
                              type="checkbox"
                              checked={showResolvedComments}
                              onChange={e => setShowResolvedComments(e.target.checked)}
                            />
                            Show resolved
                          </label>
                        </div>

                        {onSendCommentsToAgent && unresolvedComments.length > 0 && (
                          <button
                            type="button"
                            className="btn secondary tiny"
                            onClick={() => void onSendCommentsToAgent(unresolvedComments)}
                          >
                            <SendIcon size={12} /> Send comments to agent
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ================================================================ */}
      {/* TAB 2: TASKS / STEPS                                             */}
      {/* ================================================================ */}
      {currentTab === 'steps' && (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Focus Banner */}
          {focus && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                background: 'var(--accent-soft)',
                border: '1px solid var(--accent)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 9,
              }}
            >
              <span style={{ color: 'var(--accent)', marginTop: 1 }}>
                <SparklesIcon size={15} />
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--accent)' }}>
                  Current Focus
                </div>
                <div style={{ fontSize: 13, fontWeight: 550, color: 'var(--text)', marginTop: 2 }}>{focus}</div>
              </div>
            </div>
          )}

          {/* Progress Bar Card */}
          <div
            style={{
              padding: '11px 13px',
              borderRadius: 10,
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5 }}>
              <span style={{ fontWeight: 600 }}>
                {stepStats.done} of {stepStats.total} steps completed
              </span>
              <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--muted)' }}>
                {stepStats.pct}%
              </span>
            </div>
            <div
              style={{
                height: 7,
                borderRadius: 999,
                background: 'var(--surface-alt)',
                border: '1px solid var(--border-soft)',
                overflow: 'hidden',
                display: 'flex',
              }}
            >
              {stepStats.done > 0 && (
                <div
                  style={{
                    width: `${(stepStats.done / Math.max(1, stepStats.total)) * 100}%`,
                    background: 'var(--allow)',
                    transition: 'width 0.25s ease',
                  }}
                />
              )}
              {stepStats.inProgress > 0 && (
                <div
                  style={{
                    width: `${(stepStats.inProgress / Math.max(1, stepStats.total)) * 100}%`,
                    background: 'var(--info)',
                    transition: 'width 0.25s ease',
                  }}
                />
              )}
              {stepStats.failed > 0 && (
                <div
                  style={{
                    width: `${(stepStats.failed / Math.max(1, stepStats.total)) * 100}%`,
                    background: 'var(--danger)',
                    transition: 'width 0.25s ease',
                  }}
                />
              )}
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 11, color: 'var(--muted)' }}>
              <span>Done: {stepStats.done}</span>
              <span>Active: {stepStats.inProgress}</span>
              <span>Pending: {stepStats.total - stepStats.done - stepStats.inProgress - stepStats.failed - stepStats.skipped}</span>
              {stepStats.skipped > 0 && <span>Skipped: {stepStats.skipped}</span>}
              {stepStats.failed > 0 && <span style={{ color: 'var(--danger)' }}>Failed: {stepStats.failed}</span>}
            </div>
          </div>

          {/* Steps Checklist */}
          {steps.length === 0 ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 28,
                gap: 8,
                color: 'var(--muted)',
                textAlign: 'center',
              }}
            >
              <CheckListIcon size={26} />
              <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)' }}>No active checklist yet</div>
              <div style={{ fontSize: 12.5, maxWidth: 300 }}>
                Steps appear here automatically as the agent tracks multi-step work via <code>harness.steps.update</code>.
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              {steps.map((step, idx) => (
                <div
                  key={step.id || idx}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 9,
                    background: step.status === 'in_progress' ? 'var(--info-soft)' : 'var(--surface)',
                    border: `1px solid ${
                      step.status === 'in_progress'
                        ? 'var(--info)'
                        : step.status === 'failed'
                          ? 'var(--danger)'
                          : 'var(--border)'
                    }`,
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                  }}
                >
                  <div style={{ marginTop: 2 }}>
                    <StepStatusIcon status={step.status} size={16} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: step.status === 'in_progress' ? 650 : 500,
                          color: step.status === 'skipped' ? 'var(--muted)' : 'var(--text)',
                          textDecoration: step.status === 'skipped' ? 'line-through' : 'none',
                        }}
                      >
                        <span style={{ color: 'var(--muted)', fontFamily: 'var(--mono)', fontSize: 11, marginRight: 6 }}>
                          {idx + 1}.
                        </span>
                        {step.title}
                      </span>
                      <span
                        className={`badge${
                          step.status === 'done'
                            ? ' allow'
                            : step.status === 'in_progress'
                              ? ' info'
                              : step.status === 'failed'
                                ? ' danger'
                                : ''
                        }`}
                        style={{ textTransform: 'capitalize', flexShrink: 0 }}
                      >
                        {step.status.replace('_', ' ')}
                      </span>
                    </div>
                    {step.detail && (
                      <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 4, whiteSpace: 'pre-wrap' }}>
                        {step.detail}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ================================================================ */}
      {/* TAB 3: SWARM BOARD                                               */}
      {/* ================================================================ */}
      {currentTab === 'swarm' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {/* Channel Filter Bar */}
          <div
            style={{
              padding: '8px 12px',
              borderBottom: '1px solid var(--border-soft)',
              background: 'var(--surface)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexShrink: 0,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`btn tiny${channelFilter === 'all' ? ' primary' : ' subtle'}`}
                onClick={() => setChannelFilter('all')}
              >
                All
              </button>
              {swarmChannels.map(ch => (
                <button
                  key={ch}
                  type="button"
                  className={`btn tiny${channelFilter === ch ? ' primary' : ' subtle'}`}
                  onClick={() => setChannelFilter(ch)}
                >
                  #{ch}
                </button>
              ))}
            </div>

            {onRefreshSwarm && (
              <button
                type="button"
                className="icon-btn"
                title="Refresh swarm board"
                aria-label="Refresh swarm board"
                onClick={() => void onRefreshSwarm()}
                style={{ padding: 5 }}
              >
                <RefreshIcon size={13} />
              </button>
            )}
          </div>

          {/* Scrollable Tasks + Messages */}
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* Swarm Tasks Board */}
            {filteredSwarmTasks.length > 0 && (
              <div
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  background: 'var(--surface)',
                  overflow: 'hidden',
                }}
              >
                <button
                  type="button"
                  onClick={() => setShowTasksSection(prev => !prev)}
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 11px',
                    background: 'var(--surface-alt)',
                    border: 'none',
                    borderBottom: showTasksSection ? '1px solid var(--border-soft)' : 'none',
                    cursor: 'pointer',
                    color: 'var(--text)',
                    fontSize: 12,
                    fontWeight: 650,
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {showTasksSection ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                    Swarm Tasks ({filteredSwarmTasks.length})
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 500 }}>
                    {filteredSwarmTasks.filter(t => t.status === 'done').length} done
                  </span>
                </button>

                {showTasksSection && (
                  <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {filteredSwarmTasks.map(task => {
                      const st = getSwarmTaskStatusStyle(task.status);
                      return (
                        <div
                          key={task.id}
                          style={{
                            padding: '8px 10px',
                            borderRadius: 8,
                            background: 'var(--surface-alt)',
                            border: '1px solid var(--border-soft)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 4,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)' }}>{task.title}</span>
                            <span
                              style={{
                                fontSize: 10.5,
                                fontWeight: 650,
                                padding: '1px 7px',
                                borderRadius: 999,
                                color: st.color,
                                background: st.bg,
                                flexShrink: 0,
                              }}
                            >
                              {st.label}
                            </span>
                          </div>
                          {task.description && (
                            <div style={{ fontSize: 11.8, color: 'var(--text-2)', whiteSpace: 'pre-wrap' }}>
                              {task.description}
                            </div>
                          )}
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--muted)' }}>
                            <span>#{task.channel}</span>
                            {task.owner && <span>Owner: <strong>{task.owner}</strong></span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Swarm Messages Feed */}
            {filteredSwarmMessages.length === 0 ? (
              <div
                style={{
                  flex: 1,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 24,
                  gap: 6,
                  color: 'var(--muted)',
                  textAlign: 'center',
                }}
              >
                <MessageIcon size={24} />
                <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)' }}>No swarm messages yet</div>
                <div style={{ fontSize: 12, maxWidth: 290 }}>
                  Multi-agent handoffs, status updates, and `@mentions` across subagents appear here in sequence order.
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {filteredSwarmMessages.map(msg => {
                  const tone = senderBadgeTone(msg.sender);
                  return (
                    <div
                      key={msg.seq}
                      style={{
                        padding: '9px 11px',
                        borderRadius: 9,
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span
                            style={{
                              fontFamily: 'var(--mono)',
                              fontSize: 10.5,
                              fontWeight: 700,
                              color: 'var(--muted)',
                              background: 'var(--surface-alt)',
                              padding: '1px 5px',
                              borderRadius: 5,
                            }}
                          >
                            #{msg.seq}
                          </span>
                          <span
                            style={{
                              fontSize: 11.5,
                              fontWeight: 650,
                              color: tone.color,
                              background: tone.bg,
                              padding: '1px 7px',
                              borderRadius: 999,
                            }}
                          >
                            {msg.sender}
                          </span>
                          {msg.channel && msg.channel !== 'default' && (
                            <span style={{ fontSize: 11, color: 'var(--muted)' }}>#{msg.channel}</span>
                          )}
                        </div>
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                          {formatShortTime(msg.createdAt)}
                        </span>
                      </div>
                      <div style={{ fontSize: 12.6, color: 'var(--text)', whiteSpace: 'pre-wrap', lineHeight: 1.48 }}>
                        {renderSwarmText(msg.text)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Quick Message Composer */}
          {onPostSwarmMessage && (
            <form
              onSubmit={e => void handlePostSwarm(e)}
              style={{
                padding: '9px 12px',
                borderTop: '1px solid var(--border)',
                background: 'var(--sidebar-bg)',
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                flexShrink: 0,
              }}
            >
              {channelFilter === 'all' && (
                <input
                  type="text"
                  value={swarmTargetChannel}
                  onChange={e => setSwarmTargetChannel(e.target.value)}
                  aria-label="Swarm channel"
                  placeholder="channel"
                  style={{
                    width: 82,
                    padding: '6px 8px',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--surface)',
                    color: 'var(--text-2)',
                    fontSize: 12,
                    fontFamily: 'var(--mono)',
                  }}
                />
              )}
              <input
                type="text"
                value={swarmInput}
                onChange={e => setSwarmInput(e.target.value)}
                placeholder="Post to swarm board (use @agent or @all)…"
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  background: 'var(--surface)',
                  color: 'var(--text)',
                  fontSize: 12.5,
                }}
              />
              <button
                type="submit"
                className="btn primary"
                disabled={postingSwarm || !swarmInput.trim()}
                style={{ padding: '7px 12px', fontSize: 12.5 }}
              >
                <SendIcon size={13} />
                {postingSwarm ? 'Posting…' : 'Post'}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
