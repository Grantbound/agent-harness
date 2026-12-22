import React, { useState } from 'react';
import { DiffPreview } from './components/Markdown';
import type { PreparedActionDto } from './types';

export interface AuthorizedCapabilityDto {
  id: string;
  operation: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  risk: string;
  sideEffects: string[];
  confirmation: string;
  uiHints?: { label?: string; group?: string; previewFormat?: string; destructive?: boolean };
  obligations: Array<{ type: string; mode?: string }>;
  actionToken?: string;
}

export interface AuthorizedResourceDto {
  ref: { id: string; version?: string };
  type?: string;
  visibility: string;
  sensitivity?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface AuthorizedViewDto {
  viewId: string;
  subjectId: string;
  policyVersion: string;
  resources: AuthorizedResourceDto[];
  capabilities: AuthorizedCapabilityDto[];
}

export interface AgentViewDto {
  id: string;
  sessionId?: string;
  title: string;
  kind: 'form' | 'table' | 'card' | 'diff' | 'checklist';
  description?: string;
  data?: unknown;
  actions?: Array<{ label: string; capabilityId: string; presetInput?: Record<string, unknown> }>;
  createdAt: string;
}

const READ_ONLY_CAPABILITIES = new Set([
  'workspace.read',
  'workspace.glob',
  'workspace.grep',
  'harness.memory.read',
  'harness.skill.read',
  'harness.features.read',
]);

function requiresActionConfirmation(cap: AuthorizedCapabilityDto): boolean {
  if (!READ_ONLY_CAPABILITIES.has(cap.id)) return true;
  if (cap.risk !== 'low') return true;
  if (cap.sideEffects.length > 0) return true;
  if (cap.confirmation !== 'none' || cap.obligations.length > 0) return true;
  return false;
}

function formatCellValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function getFormDefaultValues(view: AgentViewDto): Record<string, string> {
  if (view.kind !== 'form' || !view.data || typeof view.data !== 'object' || Array.isArray(view.data)) {
    return {};
  }
  const obj = view.data as Record<string, unknown>;
  const defaults: Record<string, string> = {};
  if (Array.isArray(obj.fields)) {
    (obj.fields as Array<{ name?: string; key?: string; defaultValue?: unknown }>).forEach((f, idx) => {
      const key = f.name ?? f.key ?? `field_${idx}`;
      if (f.defaultValue !== undefined && f.defaultValue !== null) {
        defaults[key] = String(f.defaultValue);
      }
    });
  } else {
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined && v !== null) defaults[k] = String(v);
    }
  }
  return defaults;
}

function ViewBody({
  view,
  formValues,
  onChangeFormValue,
}: {
  view: AgentViewDto;
  formValues: Record<string, string>;
  onChangeFormValue: (key: string, value: string) => void;
}) {
  const [checkedItems, setCheckedItems] = useState<Record<number, boolean>>(() => {
    const initial: Record<number, boolean> = {};
    if (view.kind === 'checklist' && view.data) {
      const items = Array.isArray(view.data)
        ? view.data
        : typeof view.data === 'object' && Array.isArray((view.data as { items?: unknown[] }).items)
          ? (view.data as { items: unknown[] }).items
          : [];
      items.forEach((item, idx) => {
        if (item && typeof item === 'object' && 'checked' in (item as Record<string, unknown>)) {
          initial[idx] = Boolean((item as { checked?: unknown }).checked);
        } else if (item && typeof item === 'object' && 'done' in (item as Record<string, unknown>)) {
          initial[idx] = Boolean((item as { done?: unknown }).done);
        }
      });
    }
    return initial;
  });

  if (view.data === undefined || view.data === null) return null;

  if (view.kind === 'table' && Array.isArray(view.data) && view.data.length > 0 && typeof view.data[0] === 'object') {
    const columns = Array.from(
      new Set(
        (view.data as Array<Record<string, unknown>>).flatMap(row =>
          row && typeof row === 'object' ? Object.keys(row) : [],
        ),
      ),
    );
    return (
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              {columns.map(col => (
                <th key={col}>{col}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(view.data as Array<Record<string, unknown>>).map((row, idx) => (
              <tr key={idx}>
                {columns.map(col => (
                  <td key={col}>{formatCellValue(row?.[col])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (view.kind === 'checklist') {
    const items = Array.isArray(view.data)
      ? view.data
      : typeof view.data === 'object' && Array.isArray((view.data as { items?: unknown[] }).items)
        ? (view.data as { items: unknown[] }).items
        : null;
    if (items && items.length > 0) {
      return (
        <ul className="view-checklist">
          {items.map((raw, idx) => {
            const label = typeof raw === 'string'
              ? raw
              : typeof raw === 'object' && raw !== null
                ? String((raw as Record<string, unknown>).label ?? (raw as Record<string, unknown>).title ?? (raw as Record<string, unknown>).text ?? JSON.stringify(raw))
                : String(raw);
            const detail = typeof raw === 'object' && raw !== null && typeof (raw as Record<string, unknown>).detail === 'string'
              ? (raw as { detail: string }).detail
              : undefined;
            const isChecked = Boolean(checkedItems[idx]);
            return (
              <li key={idx} className={`view-checklist-item${isChecked ? ' checked' : ''}`}>
                <label>
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={e => setCheckedItems(prev => ({ ...prev, [idx]: e.target.checked }))}
                  />
                  <span>{label}</span>
                </label>
                {detail && <span className="hint-text">{detail}</span>}
              </li>
            );
          })}
        </ul>
      );
    }
  }

  if (view.kind === 'diff') {
    if (typeof view.data === 'object' && !Array.isArray(view.data)) {
      const d = view.data as Record<string, unknown>;
      if (typeof d.oldString === 'string' || typeof d.newString === 'string' || typeof d.before === 'string' || typeof d.after === 'string') {
        return (
          <DiffPreview
            path={typeof d.path === 'string' ? d.path : undefined}
            oldString={String(d.oldString ?? d.before ?? '')}
            newString={String(d.newString ?? d.after ?? '')}
          />
        );
      }
    }
    if (typeof view.data === 'string') {
      const lines = view.data.split('\n');
      return (
        <div className="diff-preview">
          <div className="diff-body">
            {lines.map((line, i) => {
              const cls = line.startsWith('+') && !line.startsWith('+++')
                ? 'diff-line add'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'diff-line del'
                  : 'diff-line';
              return (
                <div key={i} className={cls}>
                  <span>{line || ' '}</span>
                </div>
              );
            })}
          </div>
        </div>
      );
    }
  }

  if (view.kind === 'card' && typeof view.data === 'object' && !Array.isArray(view.data)) {
    const entries = Object.entries(view.data as Record<string, unknown>);
    if (entries.length > 0) {
      return (
        <dl className="view-card-grid">
          {entries.map(([k, v]) => (
            <div key={k} className="view-card-kv">
              <dt>{k}</dt>
              <dd>{formatCellValue(v)}</dd>
            </div>
          ))}
        </dl>
      );
    }
  }

  if (view.kind === 'form' && typeof view.data === 'object' && !Array.isArray(view.data)) {
    const obj = view.data as Record<string, unknown>;
    type FormFieldSpec = { name?: string; key?: string; label?: string; defaultValue?: unknown; placeholder?: string };
    const fields: FormFieldSpec[] = Array.isArray(obj.fields)
      ? (obj.fields as FormFieldSpec[])
      : Object.entries(obj).map(([k, v]) => ({
        name: k,
        label: k,
        defaultValue: v,
        placeholder: '',
      }));
    if (fields.length > 0) {
      return (
        <div className="view-form-fields">
          {fields.map((f, idx) => {
            const fieldKey = f.name ?? f.key ?? `field_${idx}`;
            const val = formValues[fieldKey] ?? (f.defaultValue !== undefined ? String(f.defaultValue) : '');
            return (
              <label key={fieldKey} className="view-form-field">
                <span>{f.label ?? fieldKey}</span>
                <input
                  type="text"
                  value={val}
                  placeholder={f.placeholder}
                  onChange={e => onChangeFormValue(fieldKey, e.target.value)}
                />
              </label>
            );
          })}
        </div>
      );
    }
  }

  return <pre className="code"><code>{typeof view.data === 'string' ? view.data : JSON.stringify(view.data, null, 2)}</code></pre>;
}

/**
 * React Grantbound RendererAdapter: renders agent-generated `view` resources
 * and schema-driven capability actions bound to AuthorizedView `actionToken`s
 * and HMAC `inputHash` confirmations via `/api/actions/prepare`.
 */
export function GenerativeViewCard({
  view,
  authorizedView,
  onPrepareAction,
  onRunAction,
  onDismiss,
}: {
  view: AgentViewDto;
  authorizedView: AuthorizedViewDto | null;
  onPrepareAction?: (capabilityId: string, input: Record<string, unknown>) => Promise<PreparedActionDto>;
  onRunAction: (
    capabilityId: string,
    input: Record<string, unknown>,
    actionToken?: string,
    confirmation?: { inputHash: string },
  ) => Promise<void> | void;
  onDismiss?: (viewId: string) => void;
}) {
  const capMap = new Map((authorizedView?.capabilities ?? []).map(c => [c.id, c]));
  const [confirmingIdx, setConfirmingIdx] = useState<number | null>(null);
  const [preparedByIdx, setPreparedByIdx] = useState<Record<number, PreparedActionDto>>({});
  const [busyIdx, setBusyIdx] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>(() => getFormDefaultValues(view));

  const buildActionInput = (presetInput?: Record<string, unknown>): Record<string, unknown> => {
    if (view.kind !== 'form') {
      return presetInput ?? {};
    }
    const merged = { ...getFormDefaultValues(view), ...formValues };
    if (Object.keys(merged).length === 0) {
      return presetInput ?? {};
    }
    return { ...(presetInput ?? {}), ...merged };
  };

  const handleReviewClick = async (idx: number, capabilityId: string, input: Record<string, unknown>) => {
    setActionError(null);
    setConfirmingIdx(idx);
    if (onPrepareAction) {
      setBusyIdx(idx);
      try {
        const prepared = await onPrepareAction(capabilityId, input);
        setPreparedByIdx(prev => ({ ...prev, [idx]: prepared }));
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Failed to prepare action confirmation');
      } finally {
        setBusyIdx(null);
      }
    }
  };

  const handleConfirmExecute = async (
    idx: number,
    capabilityId: string,
    input: Record<string, unknown>,
    actionToken?: string,
  ) => {
    setActionError(null);
    setBusyIdx(idx);
    try {
      let prepared = preparedByIdx[idx];
      if (!prepared && onPrepareAction) {
        prepared = await onPrepareAction(capabilityId, input);
      }
      await onRunAction(
        capabilityId,
        input,
        actionToken,
        prepared ? { inputHash: prepared.inputHash } : undefined,
      );
      setConfirmingIdx(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `Failed to execute ${capabilityId}`);
    } finally {
      setBusyIdx(null);
    }
  };

  return (
    <div className="panel-card view-card">
      <div className="panel-card-header">
        <strong>{view.title}</strong>
        <div className="row-actions">
          <span className="badge">{view.kind}</span>
          {onDismiss && (
            <button
              type="button"
              className="btn subtle tiny"
              title="Dismiss view"
              aria-label={`Dismiss ${view.title}`}
              onClick={() => onDismiss(view.id)}
            >
              ×
            </button>
          )}
        </div>
      </div>
      {view.description && <p className="card-desc">{view.description}</p>}

      <ViewBody
        view={view}
        formValues={formValues}
        onChangeFormValue={(k, v) => {
          setFormValues(prev => ({ ...prev, [k]: v }));
          setPreparedByIdx({});
        }}
      />

      {actionError && <p className="inline-error">{actionError}</p>}

      {view.actions && view.actions.length > 0 && (
        <div className="approval-actions" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '8px' }}>
          {view.actions.map((act, idx) => {
            const authCap = capMap.get(act.capabilityId);
            const needsConfirm = authCap ? requiresActionConfirmation(authCap) : true;
            const isConfirming = confirmingIdx === idx;
            const isBusy = busyIdx === idx;
            const prepared = preparedByIdx[idx];
            const actionInput = buildActionInput(act.presetInput);
            const formattedInput = JSON.stringify(actionInput, null, 2);

            return (
              <div key={idx} className="view-action-item" style={{ border: '1px solid var(--border, #333)', borderRadius: '6px', padding: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                  <div>
                    <strong>{act.label}</strong>{' '}
                    <code className="mono">{act.capabilityId}</code>
                    {authCap && <span className={`risk-pill risk-${authCap.risk}`} style={{ marginLeft: '6px' }}>{authCap.risk} risk</span>}
                  </div>
                  {!isConfirming ? (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!authCap || isBusy}
                      title={authCap ? `Capability: ${act.capabilityId} (${authCap.risk} risk)` : 'Not authorized in current Grantbound AuthorizedView'}
                      onClick={() => {
                        if (!authCap) return;
                        if (needsConfirm) {
                          void handleReviewClick(idx, act.capabilityId, actionInput);
                        } else {
                          void handleConfirmExecute(idx, act.capabilityId, actionInput, authCap.actionToken);
                        }
                      }}
                    >
                      {!authCap ? `${act.label} (Unauthorized)` : isBusy ? 'Running…' : needsConfirm ? 'Review & Run' : act.label}
                    </button>
                  ) : (
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        className="btn danger-outline"
                        disabled={isBusy}
                        onClick={() => {
                          setConfirmingIdx(null);
                          setActionError(null);
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn primary"
                        disabled={isBusy || (Boolean(onPrepareAction) && !prepared)}
                        onClick={() => void handleConfirmExecute(idx, act.capabilityId, actionInput, authCap?.actionToken)}
                      >
                        {isBusy ? 'Executing…' : `Confirm & Execute ${act.capabilityId}`}
                      </button>
                    </div>
                  )}
                </div>
                {isConfirming && prepared && (
                  <p className="hint-text" style={{ marginTop: '6px' }}>
                    Prepared HMAC digest: <code className="mono">{prepared.inputHash.slice(0, 16)}…</code>
                    {prepared.preview.sideEffects.length > 0 ? ` · Side effects: ${prepared.preview.sideEffects.join(', ')}` : ''}
                  </p>
                )}
                <pre className="code" style={{ marginTop: '6px', marginBottom: 0 }}><code>{formattedInput}</code></pre>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
