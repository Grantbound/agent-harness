import React, { useMemo, useState } from 'react';
import { describeAllowlistRule, formatCapabilityLabel } from '../api';
import type { AuthorizedCapabilityDto } from '../grantbound-renderer';
import type { AllowlistRuleDto } from '../types';
import { CheckListIcon, EditIcon, PlusIcon, TrashIcon } from './Icons';

interface AllowlistEditorProps {
  rules: AllowlistRuleDto[];
  capabilities: AuthorizedCapabilityDto[];
  activeSessionId: string | null;
  onCreateRule: (input: {
    capabilityId: string;
    commandPrefix?: string;
    pathPrefix?: string;
    scope: 'workspace' | 'session';
    sessionId?: string;
  }) => Promise<void>;
  onUpdateRule: (
    id: string,
    input: {
      capabilityId: string;
      commandPrefix?: string;
      pathPrefix?: string;
      scope: 'workspace' | 'session';
      sessionId?: string;
    },
  ) => Promise<void>;
  onDeleteRule: (id: string) => Promise<void>;
}

const DEFAULT_GUARDED = [
  'workspace.edit',
  'workspace.write',
  'workspace.bash',
  'workspace.exec',
  'harness.subagent.create',
  'harness.subagent.run',
];

const BASH_PRESETS = ['npm test', 'npm run ', 'git status', 'git diff', 'pytest', 'cargo test'];
const PATH_PRESETS = ['src/', 'tests/', 'docs/'];

export function AllowlistEditor({
  rules,
  capabilities,
  activeSessionId,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
}: AllowlistEditorProps) {
  const capabilityOptions = useMemo(() => {
    const ids = new Set<string>(DEFAULT_GUARDED);
    for (const c of capabilities) {
      if (c.risk !== 'low' || c.obligations.length > 0 || !c.id.startsWith('workspace.')) {
        ids.add(c.id);
      }
    }
    return [...ids];
  }, [capabilities]);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [capabilityId, setCapabilityId] = useState('workspace.bash');
  const [commandPrefix, setCommandPrefix] = useState('');
  const [pathPrefix, setPathPrefix] = useState('');
  const [scope, setScope] = useState<'workspace' | 'session'>('workspace');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isBash = capabilityId === 'workspace.bash';
  const isFileWrite = capabilityId === 'workspace.write' || capabilityId === 'workspace.edit' || capabilityId === 'workspace.exec';

  const resetForm = () => {
    setEditingId(null);
    setCapabilityId('workspace.bash');
    setCommandPrefix('');
    setPathPrefix('');
    setScope('workspace');
    setError(null);
  };

  const startEdit = (rule: AllowlistRuleDto) => {
    setEditingId(rule.id);
    setCapabilityId(rule.capabilityId);
    setCommandPrefix(rule.commandPrefix ?? '');
    setPathPrefix(rule.pathPrefix ?? '');
    setScope(rule.scope);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (scope === 'session' && !activeSessionId) {
      setError('Start or select a chat first to create a chat-only rule, or choose "This workspace".');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        capabilityId,
        commandPrefix: isBash && commandPrefix.trim() ? commandPrefix.trim() : undefined,
        pathPrefix: isFileWrite && pathPrefix.trim() ? pathPrefix.trim() : undefined,
        scope,
        sessionId: scope === 'session' ? (activeSessionId ?? undefined) : undefined,
      };
      if (editingId) {
        await onUpdateRule(editingId, payload);
      } else {
        await onCreateRule(payload);
      }
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save rule');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async (id: string) => {
    setError(null);
    setDeletingId(id);
    try {
      await onDeleteRule(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete rule');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="allowlist-editor">
      <div className="callout-info">
        <CheckListIcon size={16} />
        <div>
          <strong>How the Allowlist works</strong>
          <p>
            When a chat is in <strong>Allowlist</strong> mode, actions matching any rule below run automatically
            without pausing for approval. Everything else asks you first. Every rule is compiled directly into a
            declarative Grantbound policy (priority 25–26), strictly below the priority-50 untrusted-input guardrail.
          </p>
        </div>
      </div>

      {error && <div className="alert-error">{error}</div>}

      <form className="panel-card form-stack" onSubmit={e => void handleSubmit(e)}>
        <div className="panel-card-header">
          <strong>{editingId ? 'Edit Allowlist Rule' : 'Add Allowlist Rule'}</strong>
          {editingId && (
            <button type="button" className="btn subtle" onClick={resetForm}>
              Cancel edit
            </button>
          )}
        </div>

        <div className="form-row-2">
          <label className="field">
            <span>Action / Capability</span>
            <select
              value={capabilityId}
              onChange={e => {
                setCapabilityId(e.target.value);
                setCommandPrefix('');
                setPathPrefix('');
              }}
            >
              {capabilityOptions.map(id => (
                <option key={id} value={id}>
                  {formatCapabilityLabel(id)} ({id})
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Applies to</span>
            <select value={scope} onChange={e => setScope(e.target.value as 'workspace' | 'session')}>
              <option value="workspace">This workspace (saved across restarts)</option>
              <option value="session" disabled={!activeSessionId}>
                Current chat only {!activeSessionId ? '(no active chat)' : ''}
              </option>
            </select>
          </label>
        </div>

        {isBash && (
          <div className="field">
            <span>Only when shell command starts with <em className="muted">(optional — leave blank to allow any shell command)</em></span>
            <input
              value={commandPrefix}
              onChange={e => setCommandPrefix(e.target.value)}
              placeholder='e.g. npm test, git status, pytest'
            />
            <div className="chip-row">
              {BASH_PRESETS.map(preset => (
                <button
                  key={preset}
                  type="button"
                  className={`chip-btn ${commandPrefix === preset ? 'active' : ''}`}
                  onClick={() => setCommandPrefix(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        )}

        {isFileWrite && (
          <div className="field">
            <span>Only when file path starts with <em className="muted">(optional — leave blank to allow any workspace path)</em></span>
            <input
              value={pathPrefix}
              onChange={e => setPathPrefix(e.target.value)}
              placeholder="e.g. src/, tests/, docs/"
            />
            <div className="chip-row">
              {PATH_PRESETS.map(preset => (
                <button
                  key={preset}
                  type="button"
                  className={`chip-btn ${pathPrefix === preset ? 'active' : ''}`}
                  onClick={() => setPathPrefix(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="form-footer">
          <div className="rule-preview-text">
            {describeAllowlistRule({
              id: editingId ?? 'preview',
              capabilityId,
              commandPrefix: isBash && commandPrefix.trim() ? commandPrefix.trim() : undefined,
              pathPrefix: isFileWrite && pathPrefix.trim() ? pathPrefix.trim() : undefined,
              scope,
              priority: scope === 'session' ? 26 : 25,
              persisted: scope === 'workspace',
            })}
          </div>
          <button type="submit" className="btn primary" disabled={saving}>
            <PlusIcon size={14} /> {editingId ? 'Save Changes' : 'Add Rule'}
          </button>
        </div>
      </form>

      {/* Active Rules List */}
      <div className="section-subhead">
        <span>Active Allowlist Rules ({rules.length})</span>
      </div>

      {rules.length === 0 ? (
        <div className="empty-card">
          No allowlist rules yet. Add a rule above (such as <code>npm test</code> or <code>Edit file</code>) or click
          <strong> Always allow</strong> on any approval prompt in chat.
        </div>
      ) : (
        <div className="stack-list">
          {rules.map(rule => (
            <div key={rule.id} className={`rule-card ${editingId === rule.id ? 'editing' : ''}`}>
              <div className="rule-card-body">
                <div className="rule-card-title">{describeAllowlistRule(rule)}</div>
                <div className="rule-card-meta">
                  <span className="badge mono">{rule.capabilityId}</span>
                  <span className={`badge ${rule.scope === 'workspace' ? 'allow' : 'info'}`}>
                    {rule.scope === 'workspace' ? 'Saved to workspace' : 'This chat only'}
                  </span>
                  {rule.commandPrefix && <span className="badge mono">cmd: {rule.commandPrefix}*</span>}
                  {rule.pathPrefix && <span className="badge mono">path: {rule.pathPrefix}*</span>}
                </div>
              </div>
              <div className="rule-card-actions">
                <button type="button" className="btn subtle" onClick={() => startEdit(rule)} title="Edit rule">
                  <EditIcon size={13} /> Edit
                </button>
                {confirmDeleteId === rule.id ? (
                  <>
                    <button
                      type="button"
                      className="btn danger tiny"
                      disabled={deletingId === rule.id}
                      onClick={() => void handleConfirmDelete(rule.id)}
                    >
                      {deletingId === rule.id ? 'Deleting…' : 'Confirm'}
                    </button>
                    <button
                      type="button"
                      className="btn subtle tiny"
                      disabled={deletingId === rule.id}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn danger-outline"
                    onClick={() => setConfirmDeleteId(rule.id)}
                    title="Delete rule"
                  >
                    <TrashIcon size={13} /> Delete
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
