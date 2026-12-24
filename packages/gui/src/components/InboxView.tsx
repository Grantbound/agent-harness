import React, { useMemo, useState } from 'react';
import {
  formatBytes,
  formatCapabilityLabel,
  formatRelativeTime,
  isUnsafeSingleTokenCommandPrefix,
  safeHttpUrl,
  suggestCommandPrefix,
} from '../api';
import {
  MODE_BY_ID,
  type PendingApproval,
  type SessionSummaryDto,
  type SubagentRunDto,
} from '../types';
import {
  ActivityIcon,
  CheckIcon,
  CheckListIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  ForkIcon,
  MessageIcon,
  RefreshIcon,
  ShieldIcon,
  SparklesIcon,
  StopIcon,
  TerminalIcon,
  ZapIcon,
} from './Icons';

export interface InboxApprovalDecision {
  approved: boolean;
  alwaysAllow?: 'session' | 'workspace';
  commandPrefix?: string;
  pathPrefix?: string;
}

export interface InboxPendingApproval {
  sessionId: string;
  approval: PendingApproval['approval'] & {
    subagentName?: string;
    subagentRunId?: string;
    subagentDisplayName?: string;
  };
}

export interface InboxAskUserQuestionItem {
  id: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  recommendedIndex?: number;
}

export interface InboxPendingQuestion {
  id: string;
  sessionId: string;
  title: string;
  questions: InboxAskUserQuestionItem[];
  createdAt: string;
}

export type InboxAskUserAnswers = Record<string, string | string[]>;

export interface InboxBgTask {
  id: string;
  label: string;
  command: string;
  cwd: string;
  status: 'running' | 'exited' | 'stopped' | 'failed';
  pid: number | null;
  exitCode: number | null;
  signal?: string | null;
  startedAt: string;
  endedAt?: string;
  urls: string[];
  ports: number[];
  outputBytes: number;
  truncated: boolean;
}

export interface InboxAutomationRun {
  id: string;
  automationId: string;
  automationName?: string;
  sessionId: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
}

export interface InboxGitStatusFile {
  path: string;
  oldPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  statusCode: string;
}

export interface InboxGitSummary {
  root: string;
  branch: string;
  headCommit: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  clean: boolean;
  staged: InboxGitStatusFile[];
  unstaged: InboxGitStatusFile[];
  untracked: InboxGitStatusFile[];
  conflicted: InboxGitStatusFile[];
  files: InboxGitStatusFile[];
}

export interface InboxViewProps {
  pendingApprovals: InboxPendingApproval[];
  pendingQuestions: InboxPendingQuestion[];
  runningSessionIds: string[];
  sessions: SessionSummaryDto[];
  activeSubagents: SubagentRunDto[];
  activeBgTasks: InboxBgTask[];
  recentAutomations: InboxAutomationRun[];
  automationNamesById?: Record<string, string>;
  gitSummary: InboxGitSummary | null;
  loading?: boolean;
  onRefresh?: () => Promise<void> | void;
  onResolveApproval: (
    sessionId: string,
    requestId: string,
    decision: InboxApprovalDecision,
  ) => Promise<void> | void;
  onAnswerQuestion: (
    questionId: string,
    answers: InboxAskUserAnswers,
  ) => Promise<void> | void;
  onSkipQuestion: (questionId: string) => Promise<void> | void;
  onOpenSession: (sessionId: string) => void;
  onCancelSubagent?: (runId: string) => Promise<void> | void;
  onInspectSubagent?: (run: SubagentRunDto) => void;
  onStopBgTask?: (taskId: string) => Promise<void> | void;
  onOpenPreviewUrl?: (url: string) => void;
  onOpenReviewDiff?: () => void;
  onOpenAutomations?: () => void;
}

type InboxFilter = 'all' | 'needs-you' | 'running' | 'recent';

function normalizeTaskPreviewUrls(task: InboxBgTask): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of task.urls ?? []) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  for (const port of task.ports ?? []) {
    if (!Number.isInteger(port) || port <= 0) continue;
    const candidate = `http://localhost:${port}`;
    const alreadyCovered = out.some(
      u => u.includes(`:${port}`) && (u.includes('localhost') || u.includes('127.0.0.1')),
    );
    if (!alreadyCovered && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

function getApprovalInputObject(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

function defaultPathPrefix(rawPath: string): string {
  const clean = rawPath.replace(/^\.\//, '');
  const idx = clean.lastIndexOf('/');
  return idx > 0 ? clean.slice(0, idx + 1) : clean;
}

interface ApprovalInboxCardProps {
  item: InboxPendingApproval;
  sessionTitle: string;
  onResolveApproval: InboxViewProps['onResolveApproval'];
  onOpenSession: (sessionId: string) => void;
}

function ApprovalInboxCard({
  item,
  sessionTitle,
  onResolveApproval,
  onOpenSession,
}: ApprovalInboxCardProps) {
  const { sessionId, approval } = item;
  const capId = approval.capability?.id ?? approval.preview?.capability ?? 'unknown';
  const inputObj = getApprovalInputObject(approval.input ?? approval.preview?.input);
  const isBash = capId === 'workspace.bash' || capId === 'workspace.exec';
  const rawCommand = typeof inputObj.command === 'string' ? inputObj.command : '';
  const rawPath = typeof inputObj.path === 'string' ? inputObj.path : '';
  const supportsPathPrefix = Boolean(rawPath) && (capId === 'workspace.write' || capId === 'workspace.edit' || capId === 'workspace.revert');

  const [cmdPrefix, setCmdPrefix] = useState(() => (isBash ? suggestCommandPrefix(rawCommand) : ''));
  const [pathPrefix, setPathPrefix] = useState(() => (supportsPathPrefix ? defaultPathPrefix(rawPath) : ''));
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const subagentLabel = approval.subagentDisplayName || approval.subagentName;
  const risk = approval.preview?.risk || approval.capability?.risk || 'medium';
  const sideEffects = approval.preview?.sideEffects ?? [];

  const submit = async (decision: InboxApprovalDecision) => {
    setResolving(true);
    setError(null);
    try {
      await onResolveApproval(sessionId, approval.requestId, decision);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolving(false);
    }
  };

  const riskColor =
    risk === 'high' || risk === 'critical'
      ? 'var(--danger)'
      : risk === 'medium'
        ? 'var(--warn)'
        : 'var(--info)';
  const riskBg =
    risk === 'high' || risk === 'critical'
      ? 'var(--danger-soft)'
      : risk === 'medium'
        ? 'var(--warn-soft)'
        : 'var(--info-soft)';

  return (
    <div
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderLeft: `3px solid ${riskColor}`,
        borderRadius: 10,
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ color: riskColor, display: 'inline-flex', alignItems: 'center' }}>
              <ShieldIcon size={15} />
            </span>
            <strong style={{ fontSize: 13.5, color: 'var(--text)' }}>
              {formatCapabilityLabel(capId)}
              {rawPath ? ` · ${rawPath}` : ''}
            </strong>
            {subagentLabel && (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'var(--info-soft)',
                  color: 'var(--info)',
                  border: '1px solid var(--border)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
                title={approval.subagentRunId ? `Detached subagent run ${approval.subagentRunId}` : 'Subagent approval request'}
              >
                <SparklesIcon size={11} />
                Subagent: {subagentLabel}
              </span>
            )}
            <span
              style={{
                fontSize: 11,
                padding: '2px 7px',
                borderRadius: 999,
                background: 'var(--surface-alt)',
                color: 'var(--text-2)',
                border: '1px solid var(--border-soft)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
              title={`Session ${sessionId}`}
            >
              <MessageIcon size={11} />
              {sessionTitle}
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: '2px 8px',
              borderRadius: 999,
              background: riskBg,
              color: riskColor,
              textTransform: 'uppercase',
              letterSpacing: '0.03em',
            }}
          >
            {risk} risk
          </span>
          {sideEffects.slice(0, 3).map(se => (
            <span key={se} className="badge">
              {se.replace(/_/g, ' ')}
            </span>
          ))}
        </div>
      </div>

      {(approval.escalatedByPromptInjection || approval.provenance?.includes('prompt_injection') || approval.escalatedByUntrustedInput || approval.provenance?.includes('untrusted_external')) && (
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
          {approval.escalatedByPromptInjection || approval.provenance?.includes('prompt_injection')
            ? (
              <>
                Prompt Injection Detected
                {approval.promptInjectionReasons?.length ? ` (${approval.promptInjectionReasons.join(', ')})` : ''}
                {' '}— Escalated for human review; &ldquo;Always allow&rdquo; is disabled.
              </>
            )
            : (
              <>
                Untrusted External Input Active — Escalated for human review; &ldquo;Always allow&rdquo; is disabled.
              </>
            )}
        </div>
      )}

      {/* Preview block */}
      {isBash && rawCommand ? (
        <pre
          className="mono"
          style={{
            margin: 0,
            padding: '8px 10px',
            borderRadius: 8,
            background: 'var(--code-bg)',
            border: '1px solid var(--border-soft)',
            fontSize: 12,
            overflowX: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: 'var(--text)',
          }}
        >
          $ {rawCommand}
        </pre>
      ) : rawPath ? (
        <div
          className="mono"
          style={{
            padding: '7px 10px',
            borderRadius: 8,
            background: 'var(--code-bg)',
            border: '1px solid var(--border-soft)',
            fontSize: 12,
            color: 'var(--text-2)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {rawPath}
          </span>
          {typeof inputObj.content === 'string' && (
            <span style={{ color: 'var(--muted)', flexShrink: 0 }}>
              {formatBytes(new TextEncoder().encode(inputObj.content).length)}
            </span>
          )}
        </div>
      ) : (
        <pre
          className="mono"
          style={{
            margin: 0,
            padding: '8px 10px',
            borderRadius: 8,
            background: 'var(--code-bg)',
            border: '1px solid var(--border-soft)',
            fontSize: 11.5,
            maxHeight: 120,
            overflow: 'auto',
            color: 'var(--text-2)',
          }}
        >
          {JSON.stringify(approval.input ?? approval.preview?.input ?? {}, null, 2)}
        </pre>
      )}

      {(isBash || supportsPathPrefix) && !(approval.escalatedByPromptInjection || approval.provenance?.includes('prompt_injection') || approval.escalatedByUntrustedInput || approval.provenance?.includes('untrusted_external')) && (
        <div>
          <button
            type="button"
            className="btn subtle tiny"
            onClick={() => setShowAdvanced(v => !v)}
            style={{ fontSize: 11, padding: '2px 7px' }}
          >
            {showAdvanced ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
            Rule prefix options
          </button>
          {showAdvanced && (
            <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {isBash ? 'Command prefix:' : 'Path prefix:'}
              </span>
              <input
                value={isBash ? cmdPrefix : pathPrefix}
                onChange={e => (isBash ? setCmdPrefix(e.target.value) : setPathPrefix(e.target.value))}
                placeholder={isBash ? 'e.g. npm test' : 'e.g. src/'}
                disabled={resolving}
                style={{
                  flex: 1,
                  minWidth: 160,
                  padding: '5px 8px',
                  fontSize: 12,
                  fontFamily: 'var(--mono)',
                  background: 'var(--surface-alt)',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                }}
              />
            </div>
          )}
          {isBash && Boolean(cmdPrefix.trim()) && isUnsafeSingleTokenCommandPrefix(cmdPrefix) && (
            <div style={{ fontSize: 11.5, color: 'var(--warn, #d97706)', marginTop: 4 }}>
              Enter a 2-word prefix (e.g. &ldquo;{cmdPrefix.trim()} --test&rdquo;) — bare shell/interpreter prefixes cannot be auto-allowed.
            </div>
          )}
        </div>
      )}

      {error && (
        <div
          style={{
            fontSize: 12,
            color: 'var(--danger)',
            background: 'var(--danger-soft)',
            padding: '6px 10px',
            borderRadius: 6,
          }}
        >
          {error}
        </div>
      )}

      {(() => {
        const escalatedByInjection = Boolean(approval.escalatedByPromptInjection || approval.provenance?.includes('prompt_injection'));
        const escalated = Boolean(escalatedByInjection || approval.escalatedByUntrustedInput || approval.provenance?.includes('untrusted_external'));
        const unsafeBashPrefix = isBash && Boolean(cmdPrefix.trim()) && isUnsafeSingleTokenCommandPrefix(cmdPrefix);
        const alwaysAllowDisabled = resolving
          || escalated
          || (isBash && !cmdPrefix.trim())
          || unsafeBashPrefix
          || (supportsPathPrefix && !pathPrefix.trim());
        const disabledReason = escalatedByInjection
          ? 'Disabled because prompt injection was detected in this chat'
          : escalated
            ? 'Disabled while untrusted external input is active in this chat'
            : unsafeBashPrefix
              ? "Enter a 2-word prefix (e.g. 'node --test') — bare shell/interpreter prefixes cannot be auto-allowed"
              : (isBash && !cmdPrefix.trim()) || (supportsPathPrefix && !pathPrefix.trim())
                ? 'Enter a specific prefix to enable Always allow'
                : undefined;
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn primary"
              disabled={resolving}
              onClick={() => void submit({ approved: true })}
            >
              {resolving ? 'Submitting…' : 'Approve once'}
            </button>
            <button
              type="button"
              className="btn secondary"
              disabled={alwaysAllowDisabled}
              title={disabledReason ?? 'Allows matching actions for the rest of this chat only'}
              onClick={() =>
                void submit({
                  approved: true,
                  alwaysAllow: 'session',
                  ...(isBash && cmdPrefix.trim() ? { commandPrefix: cmdPrefix.trim() } : {}),
                  ...(supportsPathPrefix && pathPrefix.trim() ? { pathPrefix: pathPrefix.trim() } : {}),
                })
              }
            >
              Allow in chat
            </button>
            <button
              type="button"
              className="btn subtle"
              disabled={alwaysAllowDisabled}
              title={disabledReason ?? 'Saves an editable Allowlist rule for this workspace'}
              onClick={() =>
                void submit({
                  approved: true,
                  alwaysAllow: 'workspace',
                  ...(isBash && cmdPrefix.trim() ? { commandPrefix: cmdPrefix.trim() } : {}),
                  ...(supportsPathPrefix && pathPrefix.trim() ? { pathPrefix: pathPrefix.trim() } : {}),
                })
              }
            >
              Always allow
            </button>
            <button
              type="button"
              className="btn danger-outline"
              disabled={resolving}
              onClick={() => void submit({ approved: false })}
            >
              Deny
            </button>
            <button
              type="button"
              className="btn subtle"
              style={{ marginLeft: 'auto' }}
              onClick={() => onOpenSession(sessionId)}
            >
              <MessageIcon size={13} /> Open chat
            </button>
          </div>
        );
      })()}
    </div>
  );
}

interface QuestionInboxCardProps {
  item: InboxPendingQuestion;
  sessionTitle: string;
  onAnswerQuestion: InboxViewProps['onAnswerQuestion'];
  onSkipQuestion: InboxViewProps['onSkipQuestion'];
  onOpenSession: (sessionId: string) => void;
}

function QuestionInboxCard({
  item,
  sessionTitle,
  onAnswerQuestion,
  onSkipQuestion,
  onOpenSession,
}: QuestionInboxCardProps) {
  const [selected, setSelected] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const q of item.questions) {
      if (typeof q.recommendedIndex === 'number' && q.options[q.recommendedIndex]) {
        init[q.id] = [q.options[q.recommendedIndex]!];
      } else {
        init[q.id] = [];
      }
    }
    return init;
  });
  const [customText, setCustomText] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleOption = (q: InboxAskUserQuestionItem, option: string) => {
    setSelected(prev => {
      const curr = prev[q.id] ?? [];
      if (q.multiSelect) {
        const exists = curr.includes(option);
        return { ...prev, [q.id]: exists ? curr.filter(o => o !== option) : [...curr, option] };
      }
      return { ...prev, [q.id]: [option] };
    });
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const answers: InboxAskUserAnswers = {};
      for (const q of item.questions) {
        const chosen = selected[q.id] ?? [];
        const writeIn = (customText[q.id] ?? '').trim();
        if (q.multiSelect) {
          const merged = writeIn ? [...chosen, writeIn] : chosen;
          answers[q.id] = merged;
        } else {
          answers[q.id] = writeIn || chosen[0] || '';
        }
      }
      await onAnswerQuestion(item.id, answers);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSkip = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await onSkipQuestion(item.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderLeft: '3px solid var(--info)',
        borderRadius: 10,
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13.5, color: 'var(--text)' }}>
            {item.title || 'Clarifying Question'}
          </strong>
          <span className="badge info">{item.questions.length} question{item.questions.length === 1 ? '' : 's'}</span>
          <span
            style={{
              fontSize: 11,
              padding: '2px 7px',
              borderRadius: 999,
              background: 'var(--surface-alt)',
              color: 'var(--text-2)',
              border: '1px solid var(--border-soft)',
            }}
          >
            {sessionTitle}
          </span>
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>{formatRelativeTime(item.createdAt)}</span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {item.questions.map((q, idx) => {
          const chosen = selected[q.id] ?? [];
          return (
            <div
              key={q.id}
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border-soft)',
                borderRadius: 8,
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 550, color: 'var(--text)' }}>
                {idx + 1}. {q.question}
                {q.multiSelect && (
                  <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400, marginLeft: 6 }}>
                    (multi-select)
                  </span>
                )}
              </div>
              {q.options.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {q.options.map((opt, optIdx) => {
                    const active = chosen.includes(opt);
                    const isRecommended = q.recommendedIndex === optIdx;
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={submitting}
                        onClick={() => toggleOption(q, opt)}
                        style={{
                          padding: '5px 10px',
                          borderRadius: 8,
                          fontSize: 12,
                          cursor: 'pointer',
                          border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                          background: active ? 'var(--accent-soft)' : 'var(--surface)',
                          color: active ? 'var(--text)' : 'var(--text-2)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        {active && <CheckIcon size={12} />}
                        <span>{opt}</span>
                        {isRecommended && (
                          <span style={{ fontSize: 10.5, color: 'var(--info)', fontWeight: 600 }}>
                            (Recommended)
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              <input
                type="text"
                value={customText[q.id] ?? ''}
                onChange={e => setCustomText(prev => ({ ...prev, [q.id]: e.target.value }))}
                placeholder="Or type a custom answer…"
                disabled={submitting}
                style={{
                  padding: '6px 9px',
                  fontSize: 12.5,
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  borderRadius: 7,
                  color: 'var(--text)',
                }}
              />
            </div>
          );
        })}
      </div>

      {error && (
        <div style={{ fontSize: 12, color: 'var(--danger)', background: 'var(--danger-soft)', padding: '6px 10px', borderRadius: 6 }}>
          {error}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn primary" disabled={submitting} onClick={() => void handleSubmit()}>
          {submitting ? 'Sending…' : 'Quick Answer'}
        </button>
        <button type="button" className="btn subtle" disabled={submitting} onClick={() => void handleSkip()}>
          Skip
        </button>
        <button
          type="button"
          className="btn subtle"
          style={{ marginLeft: 'auto' }}
          onClick={() => onOpenSession(item.sessionId)}
        >
          <MessageIcon size={13} /> Open chat
        </button>
      </div>
    </div>
  );
}

export function InboxView({
  pendingApprovals,
  pendingQuestions,
  runningSessionIds,
  sessions,
  activeSubagents,
  activeBgTasks,
  recentAutomations,
  automationNamesById = {},
  gitSummary,
  loading = false,
  onRefresh,
  onResolveApproval,
  onAnswerQuestion,
  onSkipQuestion,
  onOpenSession,
  onCancelSubagent,
  onInspectSubagent,
  onStopBgTask,
  onOpenPreviewUrl,
  onOpenReviewDiff,
  onOpenAutomations,
}: InboxViewProps) {
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [stoppingSubagentId, setStoppingSubagentId] = useState<string | null>(null);
  const [stoppingTaskId, setStoppingTaskId] = useState<string | null>(null);

  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionSummaryDto>();
    for (const s of sessions) {
      map.set(s.runId, s);
    }
    return map;
  }, [sessions]);

  const getSessionTitle = (sessionId: string): string => {
    const s = sessionMap.get(sessionId);
    if (s?.title?.trim()) return s.title.trim();
    if (s?.preview?.trim()) return s.preview.trim().slice(0, 48);
    return sessionId.slice(0, 12);
  };

  const runningBgTasks = useMemo(
    () => activeBgTasks.filter(t => t.status === 'running'),
    [activeBgTasks],
  );

  const changedFileCount = gitSummary?.files.length ?? 0;
  const needsYouCount = pendingApprovals.length + pendingQuestions.length;
  const runningWorkCount = runningSessionIds.length + activeSubagents.length + runningBgTasks.length;

  const showNeedsYou = filter === 'all' || filter === 'needs-you';
  const showRunning = filter === 'all' || filter === 'running';
  const showRecent = filter === 'all' || filter === 'recent';

  const handleStopSubagent = async (runId: string) => {
    if (!onCancelSubagent) return;
    setStoppingSubagentId(runId);
    try {
      await onCancelSubagent(runId);
    } finally {
      setStoppingSubagentId(null);
    }
  };

  const handleStopBgTask = async (taskId: string) => {
    if (!onStopBgTask) return;
    setStoppingTaskId(taskId);
    try {
      await onStopBgTask(taskId);
    } finally {
      setStoppingTaskId(null);
    }
  };

  const statPills: Array<{
    key: string;
    label: string;
    count: number;
    tone: 'warn' | 'info' | 'allow' | 'neutral';
    pulse?: boolean;
    onClick: () => void;
  }> = [
    {
      key: 'approvals',
      label: 'Needs Approval',
      count: pendingApprovals.length,
      tone: pendingApprovals.length > 0 ? 'warn' : 'neutral',
      onClick: () => setFilter('needs-you'),
    },
    {
      key: 'questions',
      label: 'Questions',
      count: pendingQuestions.length,
      tone: pendingQuestions.length > 0 ? 'info' : 'neutral',
      onClick: () => setFilter('needs-you'),
    },
    {
      key: 'running',
      label: 'Running Chats',
      count: runningSessionIds.length,
      tone: runningSessionIds.length > 0 ? 'allow' : 'neutral',
      pulse: runningSessionIds.length > 0,
      onClick: () => setFilter('running'),
    },
    {
      key: 'subagents',
      label: 'Active Subagents',
      count: activeSubagents.length,
      tone: activeSubagents.length > 0 ? 'info' : 'neutral',
      onClick: () => setFilter('running'),
    },
    {
      key: 'changed',
      label: 'Changed Files',
      count: changedFileCount,
      tone: changedFileCount > 0 ? 'warn' : 'neutral',
      onClick: () => {
        if (onOpenReviewDiff && changedFileCount > 0) {
          onOpenReviewDiff();
        } else {
          setFilter('recent');
        }
      },
    },
    {
      key: 'bgtasks',
      label: 'Bg Tasks',
      count: runningBgTasks.length,
      tone: runningBgTasks.length > 0 ? 'allow' : 'neutral',
      onClick: () => setFilter('running'),
    },
  ];

  const toneStyle = (tone: 'warn' | 'info' | 'allow' | 'neutral') => {
    if (tone === 'warn') return { bg: 'var(--warn-soft)', fg: 'var(--warn)' };
    if (tone === 'info') return { bg: 'var(--info-soft)', fg: 'var(--info)' };
    if (tone === 'allow') return { bg: 'var(--success-soft, var(--allow-soft))', fg: 'var(--success, var(--allow))' };
    return { bg: 'var(--surface)', fg: 'var(--text-2)' };
  };

  return (
    <div
      className="page-stage"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg)',
      }}
    >
      {/* Header */}
      <div
        className="page-header"
        style={{
          padding: '16px 24px 14px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: '-0.01em', display: 'flex', alignItems: 'center', gap: 8 }}>
              <CheckListIcon size={18} />
              <span>Inbox &amp; Mission Control</span>
              {needsYouCount > 0 && (
                <span className="badge warn" style={{ fontSize: 11 }}>
                  {needsYouCount} needs you
                </span>
              )}
            </h1>
            <p style={{ margin: '3px 0 0', fontSize: 12.5, color: 'var(--muted)' }}>
              Triage pending approvals, clarifying questions, live chats, subagents, background tasks, and workspace diffs.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                display: 'inline-flex',
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: 2,
                gap: 2,
              }}
            >
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'needs-you', label: `Needs You (${needsYouCount})` },
                  { id: 'running', label: `Running (${runningWorkCount})` },
                  { id: 'recent', label: 'Diffs & Runs' },
                ] as Array<{ id: InboxFilter; label: string }>
              ).map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  style={{
                    border: 'none',
                    borderRadius: 6,
                    padding: '4px 9px',
                    fontSize: 12,
                    fontWeight: filter === tab.id ? 600 : 500,
                    cursor: 'pointer',
                    background: filter === tab.id ? 'var(--surface)' : 'transparent',
                    color: filter === tab.id ? 'var(--text)' : 'var(--muted)',
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            {onRefresh && (
              <button
                type="button"
                className="btn subtle"
                disabled={loading}
                onClick={() => void onRefresh()}
                title="Refresh inbox"
              >
                <RefreshIcon size={14} />
                {loading ? 'Refreshing…' : 'Refresh'}
              </button>
            )}
          </div>
        </div>

        {/* Summary Stat Pills */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {statPills.map(pill => {
            const colors = toneStyle(pill.tone);
            return (
              <button
                key={pill.key}
                type="button"
                onClick={pill.onClick}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 7,
                  padding: '6px 11px',
                  borderRadius: 999,
                  background: colors.bg,
                  border: '1px solid var(--border)',
                  color: colors.fg,
                  fontSize: 12,
                  fontWeight: 550,
                  cursor: 'pointer',
                }}
              >
                {pill.pulse && (
                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      background: 'var(--success, var(--allow))',
                      boxShadow: '0 0 0 3px var(--allow-soft)',
                    }}
                  />
                )}
                <span>{pill.label}</span>
                <span
                  className="mono"
                  style={{
                    fontWeight: 700,
                    fontSize: 12,
                    padding: '0 5px',
                    borderRadius: 999,
                    background: 'var(--surface-alt)',
                    color: 'var(--text)',
                  }}
                >
                  {pill.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Body */}
      <div
        className="page-scroll"
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '18px 24px 32px',
        }}
      >
        <div
          className="page-inner"
          style={{
            maxWidth: 980,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 22,
          }}
        >
          {/* 1. Needs You — Pending Approvals */}
          {showNeedsYou && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 7 }}>
                  <ShieldIcon size={15} />
                  <span>Needs You — Pending Approvals</span>
                  <span className="badge warn">{pendingApprovals.length}</span>
                </h2>
              </div>

              {pendingApprovals.length === 0 ? (
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: 10,
                    background: 'var(--surface-alt)',
                    border: '1px dashed var(--border)',
                    color: 'var(--muted)',
                    fontSize: 12.5,
                  }}
                >
                  No pending tool approvals across any chat or subagent.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {pendingApprovals.map(item => (
                    <ApprovalInboxCard
                      key={`${item.sessionId}:${item.approval.requestId}`}
                      item={item}
                      sessionTitle={getSessionTitle(item.sessionId)}
                      onResolveApproval={onResolveApproval}
                      onOpenSession={onOpenSession}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* 2. Needs You — Clarifying Questions */}
          {showNeedsYou && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 7 }}>
                <MessageIcon size={15} />
                <span>Needs You — Clarifying Questions</span>
                <span className="badge info">{pendingQuestions.length}</span>
              </h2>

              {pendingQuestions.length === 0 ? (
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: 10,
                    background: 'var(--surface-alt)',
                    border: '1px dashed var(--border)',
                    color: 'var(--muted)',
                    fontSize: 12.5,
                  }}
                >
                  No open clarifying questions waiting for your input.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {pendingQuestions.map(q => (
                    <QuestionInboxCard
                      key={q.id}
                      item={q}
                      sessionTitle={getSessionTitle(q.sessionId)}
                      onAnswerQuestion={onAnswerQuestion}
                      onSkipQuestion={onSkipQuestion}
                      onOpenSession={onOpenSession}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* 3. Active & Running Work */}
          {showRunning && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 7 }}>
                <ActivityIcon size={15} />
                <span>Active &amp; Running Work</span>
                <span className="badge allow">{runningWorkCount}</span>
              </h2>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                  gap: 12,
                }}
              >
                {/* Running Chats */}
                <div
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 13,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <strong style={{ fontSize: 12.5, color: 'var(--text-2)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Running Chats ({runningSessionIds.length})
                    </strong>
                  </div>
                  {runningSessionIds.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>No chats actively streaming.</div>
                  ) : (
                    runningSessionIds.map(sid => {
                      const sess = sessionMap.get(sid);
                      const modeMeta = sess?.approvalMode ? MODE_BY_ID[sess.approvalMode] : undefined;
                      return (
                        <div
                          key={sid}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '8px 10px',
                            borderRadius: 8,
                            background: 'var(--surface-alt)',
                            border: '1px solid var(--border-soft)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            <span
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: '50%',
                                flexShrink: 0,
                                background: 'var(--success, var(--allow))',
                                boxShadow: '0 0 0 3px var(--allow-soft)',
                              }}
                              title="Running"
                            />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {getSessionTitle(sid)}
                              </div>
                              <div style={{ fontSize: 11, color: 'var(--muted)', display: 'flex', gap: 6 }}>
                                {modeMeta && <span>{modeMeta.shortLabel}</span>}
                                {sess?.lastAt && <span>{formatRelativeTime(sess.lastAt)}</span>}
                              </div>
                            </div>
                          </div>
                          <button type="button" className="btn subtle tiny" onClick={() => onOpenSession(sid)}>
                            Jump
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Active Subagents */}
                <div
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 13,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <strong style={{ fontSize: 12.5, color: 'var(--text-2)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Active Subagents ({activeSubagents.length})
                  </strong>
                  {activeSubagents.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>No active subagent runs.</div>
                  ) : (
                    activeSubagents.map(run => (
                      <div
                        key={run.runId}
                        style={{
                          padding: '9px 10px',
                          borderRadius: 8,
                          background: 'var(--surface-alt)',
                          border: '1px solid var(--border-soft)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <SparklesIcon size={13} />
                            <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {run.displayName || run.name}
                            </strong>
                            <span className="badge info" style={{ fontSize: 10.5 }}>
                              {run.turns} turn{run.turns === 1 ? '' : 's'}
                            </span>
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--muted)' }}>{formatRelativeTime(run.updatedAt)}</span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {run.activeTool ? `Running ${formatCapabilityLabel(run.activeTool)}…` : run.goal}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            onClick={() => {
                              if (onInspectSubagent) {
                                onInspectSubagent(run);
                              } else if (run.childSessionId || run.parentSessionId) {
                                onOpenSession(run.childSessionId || run.parentSessionId!);
                              }
                            }}
                          >
                            Inspect
                          </button>
                          {onCancelSubagent && run.status === 'running' && (
                            <button
                              type="button"
                              className="btn danger-outline tiny"
                              disabled={stoppingSubagentId === run.runId}
                              onClick={() => void handleStopSubagent(run.runId)}
                            >
                              <StopIcon size={11} />
                              {stoppingSubagentId === run.runId ? 'Stopping…' : 'Stop'}
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* Active Background Tasks */}
                <div
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 13,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <strong style={{ fontSize: 12.5, color: 'var(--text-2)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Background Tasks ({activeBgTasks.length})
                  </strong>
                  {activeBgTasks.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>No background servers or tasks running.</div>
                  ) : (
                    activeBgTasks.map(task => {
                      const previewUrls = normalizeTaskPreviewUrls(task);
                      const isRunning = task.status === 'running';
                      return (
                        <div
                          key={task.id}
                          style={{
                            padding: '9px 10px',
                            borderRadius: 8,
                            background: 'var(--surface-alt)',
                            border: '1px solid var(--border-soft)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                              <TerminalIcon size={13} />
                              <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {task.label || task.command}
                              </strong>
                            </div>
                            <span
                              className={`badge ${isRunning ? 'allow' : task.status === 'failed' ? 'danger' : ''}`}
                              style={{ fontSize: 10.5 }}
                            >
                              {task.status}
                            </span>
                          </div>
                          <div
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              color: 'var(--muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={task.command}
                          >
                            $ {task.command}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            {previewUrls.map(url => {
                              const safeUrl = safeHttpUrl(url);
                              if (!safeUrl) return null;
                              return onOpenPreviewUrl ? (
                                <button
                                  key={url}
                                  type="button"
                                  className="btn secondary tiny"
                                  onClick={() => onOpenPreviewUrl(safeUrl)}
                                  title={`Open ${safeUrl} in preview`}
                                >
                                  {safeUrl.replace(/^https?:\/\//, '')}
                                </button>
                              ) : (
                                <a
                                  key={url}
                                  href={safeUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="btn secondary tiny"
                                  style={{ textDecoration: 'none' }}
                                >
                                  {safeUrl.replace(/^https?:\/\//, '')}
                                </a>
                              );
                            })}
                            {isRunning && onStopBgTask && (
                              <button
                                type="button"
                                className="btn danger-outline tiny"
                                style={{ marginLeft: 'auto' }}
                                disabled={stoppingTaskId === task.id}
                                onClick={() => void handleStopBgTask(task.id)}
                              >
                                <StopIcon size={11} />
                                {stoppingTaskId === task.id ? 'Stopping…' : 'Stop'}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </section>
          )}

          {/* 4. Recent Automations & Workspace Diffs */}
          {showRecent && (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 7 }}>
                <ZapIcon size={15} />
                <span>Recent Automations &amp; Workspace Diffs</span>
              </h2>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
                  gap: 12,
                }}
              >
                {/* Workspace Diffs Summary */}
                <div
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 14,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <ForkIcon size={14} />
                      <span>Workspace Git Status</span>
                    </strong>
                    {gitSummary && (
                      <span className="badge mono" style={{ fontSize: 11 }}>
                        {gitSummary.branch || (gitSummary.detached ? 'detached' : 'HEAD')}
                        {gitSummary.ahead > 0 ? ` ↑${gitSummary.ahead}` : ''}
                        {gitSummary.behind > 0 ? ` ↓${gitSummary.behind}` : ''}
                      </span>
                    )}
                  </div>

                  {!gitSummary ? (
                    <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                      Workspace is not a Git repository or git status is unavailable.
                    </div>
                  ) : gitSummary.clean ? (
                    <div style={{ fontSize: 12.5, color: 'var(--success, var(--allow))' }}>
                      Working tree is clean.
                    </div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                        <span className="badge allow">{gitSummary.staged.length} staged</span>
                        <span className="badge warn">{gitSummary.unstaged.length} modified</span>
                        <span className="badge info">{gitSummary.untracked.length} untracked</span>
                        {gitSummary.conflicted.length > 0 && (
                          <span className="badge danger">{gitSummary.conflicted.length} conflicted</span>
                        )}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {gitSummary.files.slice(0, 6).map(f => (
                          <div
                            key={`${f.statusCode}:${f.path}`}
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              color: 'var(--text-2)',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                            }}
                          >
                            <span style={{ color: 'var(--warn)', fontWeight: 700, width: 20 }}>
                              {f.statusCode.trim() || 'M'}
                            </span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {f.path}
                            </span>
                          </div>
                        ))}
                        {gitSummary.files.length > 6 && (
                          <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                            +{gitSummary.files.length - 6} more file{gitSummary.files.length - 6 === 1 ? '' : 's'}
                          </span>
                        )}
                      </div>
                      {onOpenReviewDiff && (
                        <div style={{ marginTop: 2 }}>
                          <button type="button" className="btn primary" onClick={onOpenReviewDiff}>
                            <FileTextIcon size={13} /> Open Review Diff ({gitSummary.files.length})
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Recent Automations */}
                <div
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 14,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>Recent Automation Runs</strong>
                    {onOpenAutomations && (
                      <button type="button" className="btn subtle tiny" onClick={onOpenAutomations}>
                        Manage
                      </button>
                    )}
                  </div>

                  {recentAutomations.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                      No recent scheduled or recurring automation runs.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                      {recentAutomations.slice(0, 8).map(run => {
                        const title =
                          run.automationName ||
                          automationNamesById[run.automationId] ||
                          `Automation ${run.automationId.slice(0, 8)}`;
                        const badgeClass =
                          run.status === 'completed'
                            ? 'allow'
                            : run.status === 'failed'
                              ? 'danger'
                              : 'info';
                        return (
                          <div
                            key={run.id}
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
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {title}
                                </strong>
                                <span className={`badge ${badgeClass}`} style={{ fontSize: 10.5 }}>
                                  {run.status}
                                </span>
                              </div>
                              <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>
                                {formatRelativeTime(run.finishedAt || run.startedAt)}
                              </span>
                            </div>
                            {(run.summary || run.error) && (
                              <div
                                style={{
                                  fontSize: 12,
                                  color: run.error ? 'var(--danger)' : 'var(--text-2)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={run.error || run.summary}
                              >
                                {run.error || run.summary}
                              </div>
                            )}
                            {run.sessionId && (
                              <div>
                                <button
                                  type="button"
                                  className="btn subtle tiny"
                                  onClick={() => onOpenSession(run.sessionId)}
                                >
                                  Open run chat
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
