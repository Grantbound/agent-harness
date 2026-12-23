import React, { useMemo, useState } from 'react';
import type { ConfiguredModelDto } from '../types';
import {
  ActivityIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EditIcon,
  ForkIcon,
  MessageIcon,
  PlusIcon,
  RefreshIcon,
  ShieldIcon,
  TrashIcon,
  ZapIcon,
} from './Icons';

export type AutomationScheduleTypeDto = 'cron' | 'one_off';
export type AutomationStateDto = 'active' | 'paused' | 'completed' | 'error';
export type AutomationSessionModeDto = 'new' | 'same';
export type AutomationRunStatusDto = 'running' | 'completed' | 'failed';
export type AutomationApprovalMode = 'ask' | 'allowlist' | 'plan' | 'autonomous' | 'turbo';

export interface AutomationRecordDto {
  id: string;
  name: string;
  prompt: string;
  scheduleType: AutomationScheduleTypeDto;
  cronExpression?: string;
  fireAt?: string;
  timeZone: string;
  state: AutomationStateDto;
  sessionMode: AutomationSessionModeDto;
  sessionId?: string;
  approvalMode: string;
  scopedAllowlistJson?: string;
  model?: string;
  worktree?: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunRecordDto {
  id: string;
  automationId: string;
  sessionId: string;
  status: AutomationRunStatusDto;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
}

export interface CreateAutomationPayload {
  name: string;
  prompt: string;
  scheduleType: AutomationScheduleTypeDto;
  cronExpression?: string;
  fireAt?: string;
  timeZone?: string;
  state?: AutomationStateDto;
  sessionMode?: AutomationSessionModeDto;
  sessionId?: string;
  approvalMode?: string;
  model?: string;
  worktree?: boolean;
}

export interface UpdateAutomationPayload {
  name?: string;
  prompt?: string;
  scheduleType?: AutomationScheduleTypeDto;
  cronExpression?: string;
  fireAt?: string;
  timeZone?: string;
  state?: AutomationStateDto;
  sessionMode?: AutomationSessionModeDto;
  sessionId?: string | null;
  approvalMode?: string;
  model?: string | null;
  worktree?: boolean;
}

export interface AutomationsPageProps {
  automations: AutomationRecordDto[];
  runsByAutomation?: Record<string, AutomationRunRecordDto[]>;
  allRuns?: AutomationRunRecordDto[];
  models?: ConfiguredModelDto[];
  sessions?: Array<{ subject: string; title?: string }>;
  onCreateAutomation: (payload: CreateAutomationPayload) => Promise<AutomationRecordDto | void>;
  onUpdateAutomation: (id: string, patch: UpdateAutomationPayload) => Promise<AutomationRecordDto | void>;
  onDeleteAutomation: (id: string) => Promise<void>;
  onRunNow: (id: string) => Promise<AutomationRunRecordDto | void>;
  onLoadRuns?: (automationId: string) => Promise<AutomationRunRecordDto[] | void>;
  onRefresh?: () => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

interface CronPreset {
  label: string;
  expr: string;
}

const CRON_PRESETS: CronPreset[] = [
  { label: 'Every hour', expr: '0 * * * *' },
  { label: 'Daily 9am', expr: '0 9 * * *' },
  { label: 'Weekdays 9am', expr: '0 9 * * 1-5' },
  { label: 'Weekly Monday', expr: '0 9 * * 1' },
];

const COMMON_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Anchorage',
  'Pacific/Honolulu',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Europe/Stockholm',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland',
];

const APPROVAL_MODE_OPTIONS: Array<{ value: AutomationApprovalMode; label: string; note: string }> = [
  { value: 'ask', label: 'Ask', note: 'Pause for approval before writes or shell commands' },
  { value: 'allowlist', label: 'Allowlist', note: 'Auto-run workspace allowlist rules only' },
  { value: 'plan', label: 'Plan (Read-only)', note: 'Inspect and produce an implementation plan without mutating files' },
  { value: 'autonomous', label: 'Autonomous', note: 'Run granted capabilities unattended (P50 guardrails stay enforced)' },
];

function detectBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function toDatetimeLocalValue(iso?: string): string {
  const date = iso ? new Date(iso) : new Date(Date.now() + 60 * 60 * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromDatetimeLocalValue(localVal: string): string | null {
  if (!localVal.trim()) return null;
  const parsed = new Date(localVal);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function validateCronFiveFields(expr: string): string | null {
  const cleaned = expr.trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'Cron expression is required.';
  if (cleaned.includes('?')) return '"?" is not supported in standard 5-field cron.';
  const parts = cleaned.split(' ');
  if (parts.length !== 5) {
    return `Expected 5 space-separated fields (minute hour day-of-month month day-of-week), got ${parts.length}.`;
  }
  return null;
}

function describeSchedule(auto: AutomationRecordDto): string {
  if (auto.scheduleType === 'one_off') {
    if (!auto.fireAt) return 'One-off';
    const d = new Date(auto.fireAt);
    return Number.isNaN(d.getTime()) ? `One-off (${auto.fireAt})` : `Once · ${d.toLocaleString()}`;
  }
  const expr = auto.cronExpression?.trim() || '* * * * *';
  const preset = CRON_PRESETS.find(p => p.expr === expr);
  return preset ? `${preset.label} (${expr})` : `Cron ${expr}`;
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(startedAt: string, finishedAt?: string): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '—';
  if (!finishedAt) return 'running...';
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(end)) return '—';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function stateBadgeClass(state: AutomationStateDto): string {
  if (state === 'active') return 'badge allow';
  if (state === 'paused') return 'badge warn';
  if (state === 'completed') return 'badge info';
  if (state === 'error') return 'badge danger';
  return 'badge';
}

function runStatusBadgeClass(status: AutomationRunStatusDto): string {
  if (status === 'completed') return 'badge allow';
  if (status === 'running') return 'badge info';
  if (status === 'failed') return 'badge danger';
  return 'badge';
}

export function AutomationsPage({
  automations,
  runsByAutomation,
  allRuns,
  models,
  sessions,
  onCreateAutomation,
  onUpdateAutomation,
  onDeleteAutomation,
  onRunNow,
  onLoadRuns,
  onRefresh,
  onOpenSession,
}: AutomationsPageProps) {
  const browserTz = useMemo(() => detectBrowserTimeZone(), []);
  const timeZoneOptions = useMemo(() => {
    const set = new Set<string>([browserTz, ...COMMON_TIMEZONES]);
    return Array.from(set);
  }, [browserTz]);

  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'paused'>('all');
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  // Form fields
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [scheduleType, setScheduleType] = useState<AutomationScheduleTypeDto>('cron');
  const [cronExpression, setCronExpression] = useState('0 9 * * 1-5');
  const [timeZone, setTimeZone] = useState(browserTz);
  const [fireAtLocal, setFireAtLocal] = useState(() => toDatetimeLocalValue());
  const [sessionMode, setSessionMode] = useState<AutomationSessionModeDto>('new');
  const [targetSessionId, setTargetSessionId] = useState('');
  const [approvalMode, setApprovalMode] = useState<string>('allowlist');
  const [worktree, setWorktree] = useState(false);
  const [modelOverride, setModelOverride] = useState('');

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});
  const [localRunsMap, setLocalRunsMap] = useState<Record<string, AutomationRunRecordDto[]>>({});

  // Merge external runsByAutomation / allRuns with any locally fetched runs
  const resolvedRunsByAutomation = useMemo(() => {
    const out: Record<string, AutomationRunRecordDto[]> = { ...localRunsMap };
    if (allRuns) {
      const grouped: Record<string, AutomationRunRecordDto[]> = {};
      for (const run of allRuns) {
        const list = grouped[run.automationId] ?? [];
        list.push(run);
        grouped[run.automationId] = list;
      }
      for (const [aid, list] of Object.entries(grouped)) {
        out[aid] = list;
      }
    }
    if (runsByAutomation) {
      for (const [aid, list] of Object.entries(runsByAutomation)) {
        out[aid] = list;
      }
    }
    return out;
  }, [runsByAutomation, allRuns, localRunsMap]);

  const counts = useMemo(() => {
    let active = 0;
    let paused = 0;
    for (const a of automations) {
      if (a.state === 'active') active++;
      else if (a.state === 'paused') paused++;
    }
    return { all: automations.length, active, paused };
  }, [automations]);

  const filteredAutomations = useMemo(() => {
    if (statusFilter === 'all') return automations;
    return automations.filter(a => a.state === statusFilter);
  }, [automations, statusFilter]);

  const cronValidationError = useMemo(
    () => (scheduleType === 'cron' ? validateCronFiveFields(cronExpression) : null),
    [scheduleType, cronExpression],
  );

  const openNewForm = () => {
    setError(null);
    setEditingId(null);
    setName('');
    setPrompt('');
    setScheduleType('cron');
    setCronExpression('0 9 * * 1-5');
    setTimeZone(browserTz);
    setFireAtLocal(toDatetimeLocalValue());
    setSessionMode('new');
    setTargetSessionId('');
    setApprovalMode('allowlist');
    setWorktree(false);
    setModelOverride('');
    setFormOpen(true);
  };

  const openEditForm = (auto: AutomationRecordDto) => {
    setError(null);
    setEditingId(auto.id);
    setName(auto.name);
    setPrompt(auto.prompt);
    setScheduleType(auto.scheduleType);
    setCronExpression(auto.cronExpression || '0 9 * * 1-5');
    setTimeZone(auto.timeZone || browserTz);
    setFireAtLocal(toDatetimeLocalValue(auto.fireAt));
    setSessionMode(auto.sessionMode || 'new');
    setTargetSessionId(auto.sessionId || '');
    setApprovalMode(auto.approvalMode || 'allowlist');
    setWorktree(Boolean(auto.worktree));
    setModelOverride(auto.model || '');
    setFormOpen(true);
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    if (!trimmedName || !trimmedPrompt) {
      setError('Name and prompt are required.');
      return;
    }

    let isoFireAt: string | undefined;
    if (scheduleType === 'cron') {
      const cronErr = validateCronFiveFields(cronExpression);
      if (cronErr) {
        setError(cronErr);
        return;
      }
    } else {
      const parsedIso = fromDatetimeLocalValue(fireAtLocal);
      if (!parsedIso) {
        setError('Please select a valid date and time for this one-off automation.');
        return;
      }
      isoFireAt = parsedIso;
    }

    setBusyKey('save');
    try {
      if (editingId) {
        await onUpdateAutomation(editingId, {
          name: trimmedName,
          prompt: trimmedPrompt,
          scheduleType,
          cronExpression: scheduleType === 'cron' ? cronExpression.trim() : undefined,
          fireAt: scheduleType === 'one_off' ? isoFireAt : undefined,
          timeZone: timeZone.trim() || browserTz,
          sessionMode,
          sessionId: sessionMode === 'same' ? (targetSessionId.trim() || null) : null,
          approvalMode,
          worktree,
          model: modelOverride.trim() || null,
        });
      } else {
        await onCreateAutomation({
          name: trimmedName,
          prompt: trimmedPrompt,
          scheduleType,
          cronExpression: scheduleType === 'cron' ? cronExpression.trim() : undefined,
          fireAt: scheduleType === 'one_off' ? isoFireAt : undefined,
          timeZone: timeZone.trim() || browserTz,
          sessionMode,
          sessionId: sessionMode === 'same' && targetSessionId.trim() ? targetSessionId.trim() : undefined,
          approvalMode,
          worktree,
          model: modelOverride.trim() || undefined,
        });
      }
      setFormOpen(false);
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save automation');
    } finally {
      setBusyKey(null);
    }
  };

  const handleTogglePause = async (auto: AutomationRecordDto) => {
    setError(null);
    setBusyKey(`toggle-${auto.id}`);
    try {
      const nextState: AutomationStateDto = auto.state === 'active' ? 'paused' : 'active';
      await onUpdateAutomation(auto.id, { state: nextState });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update automation state');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunNow = async (auto: AutomationRecordDto) => {
    setError(null);
    setBusyKey(`run-${auto.id}`);
    try {
      const createdRun = await onRunNow(auto.id);
      setExpandedHistory(prev => ({ ...prev, [auto.id]: true }));
      if (createdRun && typeof createdRun === 'object' && 'id' in createdRun) {
        setLocalRunsMap(prev => {
          const existing = prev[auto.id] ?? [];
          const withoutDup = existing.filter(r => r.id !== createdRun.id);
          return { ...prev, [auto.id]: [createdRun, ...withoutDup] };
        });
      }
      if (onLoadRuns) {
        const latest = await onLoadRuns(auto.id);
        if (Array.isArray(latest)) {
          setLocalRunsMap(prev => ({ ...prev, [auto.id]: latest }));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run automation');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    setBusyKey(`delete-${id}`);
    try {
      await onDeleteAutomation(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete automation');
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleHistory = async (automationId: string) => {
    const nextOpen = !expandedHistory[automationId];
    setExpandedHistory(prev => ({ ...prev, [automationId]: nextOpen }));
    if (nextOpen && onLoadRuns) {
      setBusyKey(`runs-${automationId}`);
      try {
        const fetched = await onLoadRuns(automationId);
        if (Array.isArray(fetched)) {
          setLocalRunsMap(prev => ({ ...prev, [automationId]: fetched }));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load run history');
      } finally {
        setBusyKey(null);
      }
    }
  };

  const handleRefresh = async () => {
    if (!onRefresh) return;
    setError(null);
    setBusyKey('refresh');
    try {
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh automations');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="page-stage">
      {/* Header */}
      <header className="page-header">
        <div>
          <h1>Automations</h1>
          <p>
            Schedule recurring cron routines and one-off agent tasks with Grantbound policy enforcement and isolated worktrees.
          </p>
        </div>
        <div className="page-header-actions" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="segmented-control" role="tablist" aria-label="Filter automations by status">
            {(
              [
                { id: 'all', label: `All (${counts.all})` },
                { id: 'active', label: `Active (${counts.active})` },
                { id: 'paused', label: `Paused (${counts.paused})` },
              ] as const
            ).map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === tab.id}
                onClick={() => setStatusFilter(tab.id)}
                style={{
                  padding: '5px 10px',
                  borderRadius: 7,
                  border: 'none',
                  background: statusFilter === tab.id ? 'var(--surface)' : 'transparent',
                  color: statusFilter === tab.id ? 'var(--text)' : 'var(--muted)',
                  fontWeight: statusFilter === tab.id ? 600 : 500,
                  fontSize: 12,
                  cursor: 'pointer',
                  boxShadow: statusFilter === tab.id ? 'inset 0 0 0 1px var(--border)' : 'none',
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
              disabled={busyKey === 'refresh'}
              onClick={() => void handleRefresh()}
            >
              <RefreshIcon size={14} />
              <span>Refresh</span>
            </button>
          )}

          <button type="button" className="btn primary" onClick={openNewForm}>
            <PlusIcon size={14} />
            <span>New Automation</span>
          </button>
        </div>
      </header>

      <div className="page-scroll">
        <div className="page-inner">
          {error && !formOpen && <div className="alert-error">{error}</div>}

          <div className="callout-info">
            <ShieldIcon size={16} />
            <div>
              <strong>Policy-bounded scheduled execution</strong>
              <p>
                Every scheduled run executes through Grantbound&rsquo;s deny-by-default boundary with its configured approval mode.
                Enable <strong>isolated Git Worktree</strong> mode so recurring code-maintenance routines never disturb your active branch.
              </p>
            </div>
          </div>

          {/* Create / Edit Form */}
          {formOpen && (
            <form className="panel-card form-stack" onSubmit={e => void handleSubmitForm(e)}>
              <div className="panel-card-header">
                <strong>{editingId ? 'Edit Automation' : 'Create Automation'}</strong>
                <button
                  type="button"
                  className="btn subtle"
                  onClick={() => {
                    setFormOpen(false);
                    setEditingId(null);
                    setError(null);
                  }}
                >
                  Cancel
                </button>
              </div>

              {error && <div className="alert-error">{error}</div>}

              <label className="field">
                <span>Name</span>
                <input
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="e.g. Daily dependency audit, Morning PR triage"
                  required
                />
              </label>

              <label className="field">
                <span>Prompt</span>
                <textarea
                  rows={4}
                  value={prompt}
                  onChange={e => setPrompt(e.target.value)}
                  placeholder="Describe the exact instructions the agent should execute each time this automation fires..."
                  required
                />
              </label>

              {/* Schedule Type Switcher */}
              <div className="field">
                <span>Schedule Type</span>
                <div className="segmented-control" style={{ alignSelf: 'flex-start' }}>
                  <button
                    type="button"
                    onClick={() => setScheduleType('cron')}
                    style={{
                      padding: '6px 12px',
                      borderRadius: 7,
                      border: 'none',
                      background: scheduleType === 'cron' ? 'var(--surface)' : 'transparent',
                      color: scheduleType === 'cron' ? 'var(--text)' : 'var(--muted)',
                      fontWeight: scheduleType === 'cron' ? 600 : 500,
                      fontSize: 12.5,
                      cursor: 'pointer',
                      boxShadow: scheduleType === 'cron' ? 'inset 0 0 0 1px var(--border)' : 'none',
                    }}
                  >
                    Recurring (Cron)
                  </button>
                  <button
                    type="button"
                    onClick={() => setScheduleType('one_off')}
                    style={{
                      padding: '6px 12px',
                      borderRadius: 7,
                      border: 'none',
                      background: scheduleType === 'one_off' ? 'var(--surface)' : 'transparent',
                      color: scheduleType === 'one_off' ? 'var(--text)' : 'var(--muted)',
                      fontWeight: scheduleType === 'one_off' ? 600 : 500,
                      fontSize: 12.5,
                      cursor: 'pointer',
                      boxShadow: scheduleType === 'one_off' ? 'inset 0 0 0 1px var(--border)' : 'none',
                    }}
                  >
                    One-Off
                  </button>
                </div>
              </div>

              {scheduleType === 'cron' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="chip-row">
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>Presets:</span>
                    {CRON_PRESETS.map(preset => (
                      <button
                        key={preset.expr}
                        type="button"
                        className={`chip-btn${cronExpression.trim() === preset.expr ? ' active' : ''}`}
                        onClick={() => setCronExpression(preset.expr)}
                      >
                        {preset.label} ({preset.expr})
                      </button>
                    ))}
                  </div>

                  <div className="form-row-2">
                    <label className="field">
                      <span>Cron Expression (5-field: min hr dom mon dow)</span>
                      <input
                        className="mono"
                        value={cronExpression}
                        onChange={e => setCronExpression(e.target.value)}
                        placeholder="0 9 * * 1-5"
                        required
                      />
                      {cronValidationError && (
                        <span style={{ fontSize: 11.5, color: 'var(--danger)' }}>{cronValidationError}</span>
                      )}
                    </label>

                    <label className="field">
                      <span>Timezone (CRON_TZ)</span>
                      <select value={timeZone} onChange={e => setTimeZone(e.target.value)}>
                        {!timeZoneOptions.includes(timeZone) && (
                          <option value={timeZone}>{timeZone}</option>
                        )}
                        {timeZoneOptions.map(tz => (
                          <option key={tz} value={tz}>
                            {tz}
                            {tz === browserTz ? ' (Local)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
              ) : (
                <div className="form-row-2">
                  <label className="field">
                    <span>Run Date &amp; Time</span>
                    <input
                      type="datetime-local"
                      value={fireAtLocal}
                      onChange={e => setFireAtLocal(e.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Timezone Reference</span>
                    <select value={timeZone} onChange={e => setTimeZone(e.target.value)}>
                      {!timeZoneOptions.includes(timeZone) && (
                        <option value={timeZone}>{timeZone}</option>
                      )}
                      {timeZoneOptions.map(tz => (
                        <option key={tz} value={tz}>
                          {tz}
                          {tz === browserTz ? ' (Local)' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              {/* Execution Settings */}
              <div className="form-row-2">
                <label className="field">
                  <span>Session Mode</span>
                  <select
                    value={sessionMode}
                    onChange={e => setSessionMode(e.target.value as AutomationSessionModeDto)}
                  >
                    <option value="new">New conversation (fresh chat per run)</option>
                    <option value="same">Same conversation (reuse thread history)</option>
                  </select>
                </label>

                <label className="field">
                  <span>Approval Mode</span>
                  <select value={approvalMode} onChange={e => setApprovalMode(e.target.value)}>
                    {APPROVAL_MODE_OPTIONS.map(opt => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} — {opt.note}
                      </option>
                    ))}
                    {!APPROVAL_MODE_OPTIONS.some(o => o.value === approvalMode) && (
                      <option value={approvalMode}>{approvalMode}</option>
                    )}
                  </select>
                </label>
              </div>

              {sessionMode === 'same' && sessions && sessions.length > 0 && (
                <label className="field">
                  <span>Target Conversation <em style={{ color: 'var(--muted)' }}>(optional — creates one on first run if empty)</em></span>
                  <select value={targetSessionId} onChange={e => setTargetSessionId(e.target.value)}>
                    <option value="">Auto-create and reuse on first run</option>
                    {sessions.map(s => (
                      <option key={s.subject} value={s.subject}>
                        {s.title || s.subject}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="form-row-2" style={{ alignItems: 'center' }}>
                <label className="field">
                  <span>Model Override <em style={{ color: 'var(--muted)' }}>(optional)</em></span>
                  {models && models.length > 0 ? (
                    <select value={modelOverride} onChange={e => setModelOverride(e.target.value)}>
                      <option value="">Default workspace model</option>
                      {models.map(m => (
                        <option key={m.id} value={m.id}>
                          {m.label} ({m.model})
                        </option>
                      ))}
                      {modelOverride && !models.some(m => m.id === modelOverride) && (
                        <option value={modelOverride}>{modelOverride}</option>
                      )}
                    </select>
                  ) : (
                    <input
                      value={modelOverride}
                      onChange={e => setModelOverride(e.target.value)}
                      placeholder="Leave empty for workspace default"
                    />
                  )}
                </label>

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 9,
                    padding: '10px 12px',
                    marginTop: 16,
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--surface-alt)',
                    cursor: 'pointer',
                    fontSize: 12.5,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={worktree}
                    onChange={e => setWorktree(e.target.checked)}
                    style={{ width: 15, height: 15, accentColor: 'var(--accent)', cursor: 'pointer' }}
                  />
                  <span style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                    <strong style={{ fontSize: 12.5 }}>Run in isolated Git Worktree</strong>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      Isolates file edits on a dedicated worktree branch
                    </span>
                  </span>
                </label>
              </div>

              <div className="form-footer">
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {scheduleType === 'cron'
                    ? `Evaluated in ${timeZone}`
                    : 'Fires once at the selected local time'}
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn subtle"
                    onClick={() => {
                      setFormOpen(false);
                      setEditingId(null);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={busyKey === 'save' || (scheduleType === 'cron' && Boolean(cronValidationError))}
                  >
                    {busyKey === 'save' ? 'Saving...' : editingId ? 'Save Changes' : 'Create Automation'}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Automations List */}
          {filteredAutomations.length === 0 ? (
            <div
              className="panel-card"
              style={{
                padding: 32,
                alignItems: 'center',
                textAlign: 'center',
                gap: 10,
                color: 'var(--muted)',
              }}
            >
              <ZapIcon size={26} />
              <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--text)' }}>
                {automations.length === 0
                  ? 'No automations configured yet'
                  : `No ${statusFilter} automations`}
              </div>
              <p style={{ margin: 0, fontSize: 12.5, maxWidth: 440 }}>
                {automations.length === 0
                  ? 'Create a recurring cron routine or one-off scheduled prompt to automate code reviews, test runs, or daily workspace summaries.'
                  : 'Switch the status filter above or create a new automation.'}
              </p>
              {automations.length === 0 && (
                <button type="button" className="btn primary" onClick={openNewForm}>
                  <PlusIcon size={14} />
                  <span>New Automation</span>
                </button>
              )}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {filteredAutomations.map(auto => {
                const runs = resolvedRunsByAutomation[auto.id] ?? [];
                const latestRun = runs[0];
                const isHistoryOpen = Boolean(expandedHistory[auto.id]);
                const isPaused = auto.state === 'paused';
                const isActive = auto.state === 'active';

                return (
                  <article key={auto.id} className="panel-card" style={{ gap: 10 }}>
                    {/* Card Header */}
                    <div className="panel-card-header">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                        <strong style={{ fontSize: 14.5 }}>{auto.name}</strong>
                        <span className={stateBadgeClass(auto.state)}>{auto.state}</span>
                        <span className="badge info mono" style={{ fontSize: 11 }}>
                          {describeSchedule(auto)}
                        </span>
                        {auto.scheduleType === 'cron' && (
                          <span className="badge" style={{ fontSize: 10.5 }}>
                            {auto.timeZone}
                          </span>
                        )}
                        <span className="badge" style={{ fontSize: 10.5 }}>
                          mode: {auto.approvalMode}
                        </span>
                        <span className="badge" style={{ fontSize: 10.5 }}>
                          {auto.sessionMode === 'same' ? 'same chat' : 'new chat'}
                        </span>
                        {auto.worktree && (
                          <span
                            className="badge info"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10.5 }}
                          >
                            <ForkIcon size={11} />
                            <span>worktree</span>
                          </span>
                        )}
                        {auto.model && (
                          <span className="badge mono" style={{ fontSize: 10.5 }}>
                            {auto.model}
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn primary tiny"
                          disabled={busyKey === `run-${auto.id}`}
                          onClick={() => void handleRunNow(auto)}
                          style={{ padding: '4px 10px', fontSize: 12 }}
                        >
                          <ZapIcon size={12} />
                          <span>{busyKey === `run-${auto.id}` ? 'Running...' : 'Run Now'}</span>
                        </button>

                        {(isActive || isPaused) && (
                          <button
                            type="button"
                            className="btn secondary tiny"
                            disabled={busyKey === `toggle-${auto.id}`}
                            onClick={() => void handleTogglePause(auto)}
                            style={{ padding: '4px 10px', fontSize: 12 }}
                          >
                            {isActive ? 'Pause' : 'Resume'}
                          </button>
                        )}

                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => openEditForm(auto)}
                          style={{ padding: '4px 9px', fontSize: 12 }}
                        >
                          <EditIcon size={12} />
                          <span>Edit</span>
                        </button>

                        {confirmDeleteId === auto.id ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <button
                              type="button"
                              className="btn danger tiny"
                              disabled={busyKey === `delete-${auto.id}`}
                              onClick={() => void handleDelete(auto.id)}
                              style={{ padding: '4px 9px', fontSize: 11.5 }}
                            >
                              {busyKey === `delete-${auto.id}` ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              className="btn subtle tiny"
                              onClick={() => setConfirmDeleteId(null)}
                              style={{ padding: '4px 7px', fontSize: 11.5 }}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn danger-outline tiny"
                            onClick={() => setConfirmDeleteId(auto.id)}
                            title="Delete automation"
                            style={{ padding: '4px 8px', fontSize: 12 }}
                          >
                            <TrashIcon size={12} />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Prompt Preview */}
                    <div
                      style={{
                        fontSize: 12.5,
                        color: 'var(--text-2)',
                        background: 'var(--surface-alt)',
                        border: '1px solid var(--border-soft)',
                        borderRadius: 8,
                        padding: '8px 11px',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        maxHeight: 96,
                        overflowY: 'auto',
                      }}
                    >
                      {auto.prompt}
                    </div>

                    {/* Schedule & Run Status Footer */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        flexWrap: 'wrap',
                        fontSize: 12,
                        color: 'var(--muted)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                        <span>
                          <strong style={{ color: 'var(--text-2)', fontWeight: 550 }}>Next run:</strong>{' '}
                          {auto.state === 'paused' ? 'Paused' : formatDateTime(auto.nextRunAt)}
                        </span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <strong style={{ color: 'var(--text-2)', fontWeight: 550 }}>Last run:</strong>{' '}
                          {formatDateTime(latestRun?.startedAt ?? auto.lastRunAt)}
                          {latestRun && (
                            <span className={runStatusBadgeClass(latestRun.status)} style={{ fontSize: 10.5 }}>
                              {latestRun.status}
                            </span>
                          )}
                        </span>
                      </div>

                      <button
                        type="button"
                        className="btn subtle tiny"
                        onClick={() => void handleToggleHistory(auto.id)}
                        aria-expanded={isHistoryOpen}
                        style={{ padding: '3px 9px', fontSize: 12 }}
                      >
                        {isHistoryOpen ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                        <ActivityIcon size={12} />
                        <span>Run History ({runs.length})</span>
                      </button>
                    </div>

                    {/* Expandable Run History Table */}
                    {isHistoryOpen && (
                      <div
                        className="table-scroll"
                        style={{
                          border: '1px solid var(--border-soft)',
                          borderRadius: 8,
                          background: 'var(--bg)',
                          overflowX: 'auto',
                        }}
                      >
                        {busyKey === `runs-${auto.id}` && runs.length === 0 ? (
                          <div style={{ padding: 14, fontSize: 12, color: 'var(--muted)' }}>
                            Loading run history...
                          </div>
                        ) : runs.length === 0 ? (
                          <div style={{ padding: 14, fontSize: 12, color: 'var(--muted)' }}>
                            No runs recorded yet. Click <strong>Run Now</strong> to trigger a test run.
                          </div>
                        ) : (
                          <table
                            style={{
                              width: '100%',
                              borderCollapse: 'collapse',
                              fontSize: 12,
                              textAlign: 'left',
                            }}
                          >
                            <thead>
                              <tr
                                style={{
                                  borderBottom: '1px solid var(--border-soft)',
                                  color: 'var(--muted)',
                                  fontSize: 11,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.04em',
                                }}
                              >
                                <th style={{ padding: '7px 10px' }}>Status</th>
                                <th style={{ padding: '7px 10px' }}>Started</th>
                                <th style={{ padding: '7px 10px' }}>Duration</th>
                                <th style={{ padding: '7px 10px' }}>Summary / Error</th>
                                <th style={{ padding: '7px 10px', textAlign: 'right' }}>Session</th>
                              </tr>
                            </thead>
                            <tbody>
                              {runs.map(run => (
                                <tr
                                  key={run.id}
                                  style={{ borderBottom: '1px solid var(--border-soft)' }}
                                >
                                  <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>
                                    <span className={runStatusBadgeClass(run.status)}>{run.status}</span>
                                  </td>
                                  <td style={{ padding: '7px 10px', whiteSpace: 'nowrap', color: 'var(--text-2)' }}>
                                    {formatDateTime(run.startedAt)}
                                  </td>
                                  <td
                                    className="mono"
                                    style={{ padding: '7px 10px', whiteSpace: 'nowrap', color: 'var(--muted)', fontSize: 11.5 }}
                                  >
                                    {formatDuration(run.startedAt, run.finishedAt)}
                                  </td>
                                  <td
                                    style={{
                                      padding: '7px 10px',
                                      maxWidth: 340,
                                      color: run.error ? 'var(--danger)' : 'var(--text-2)',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                    title={run.error || run.summary || ''}
                                  >
                                    {run.error || run.summary || '—'}
                                  </td>
                                  <td style={{ padding: '7px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    {run.sessionId ? (
                                      <button
                                        type="button"
                                        className="btn subtle tiny"
                                        onClick={() => onOpenSession?.(run.sessionId)}
                                        disabled={!onOpenSession}
                                        title={`Jump to session ${run.sessionId}`}
                                        style={{ padding: '3px 8px', fontSize: 11.5 }}
                                      >
                                        <MessageIcon size={12} />
                                        <span>Open Chat</span>
                                      </button>
                                    ) : (
                                      <span style={{ color: 'var(--muted)' }}>—</span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
