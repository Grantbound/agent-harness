import React, { useMemo, useState } from 'react';
import { describeAllowlistRule, formatCapabilityLabel } from '../api';
import type { AuthorizedCapabilityDto } from '../grantbound-renderer';
import type { AllowlistRuleDto, ApprovalMode } from '../types';
import { CheckIcon, EditIcon, PlusIcon, TrashIcon } from './Icons';

interface AllowlistEditorProps {
  rules: AllowlistRuleDto[];
  capabilities: AuthorizedCapabilityDto[];
  activeSessionId: string | null;
  currentDefaultMode?: ApprovalMode;
  onSwitchToAllowlistMode?: () => Promise<void>;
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
  'workspace.bash',
  'workspace.edit',
  'workspace.write',
  'workspace.exec',
  'harness.subagent.create',
  'harness.subagent.run',
];

const BASH_PRESETS = ['npm test', 'npm run ', 'git status', 'git diff', 'pytest', 'cargo test'];
const PATH_PRESETS = ['src/', 'tests/', 'docs/'];

interface StarterRecipe {
  id: string;
  label: string;
  caption: string;
  capabilityId: string;
  commandPrefix?: string;
  pathPrefix?: string;
}

const STARTER_RECIPES: StarterRecipe[] = [
  { id: 'git-status', label: 'git status', caption: 'Check repo status', capabilityId: 'workspace.bash', commandPrefix: 'git status' },
  { id: 'git-diff', label: 'git diff', caption: 'Inspect diffs', capabilityId: 'workspace.bash', commandPrefix: 'git diff' },
  { id: 'npm-test', label: 'npm test', caption: 'Run JS/TS tests', capabilityId: 'workspace.bash', commandPrefix: 'npm test' },
  { id: 'pytest', label: 'pytest', caption: 'Run Python tests', capabilityId: 'workspace.bash', commandPrefix: 'pytest' },
  { id: 'edit-src', label: 'Edit files in src/', caption: 'Auto-edit source code', capabilityId: 'workspace.edit', pathPrefix: 'src/' },
  { id: 'edit-tests', label: 'Edit files in tests/', caption: 'Auto-edit test files', capabilityId: 'workspace.edit', pathPrefix: 'tests/' },
];

export function AllowlistEditor({
  rules,
  capabilities,
  activeSessionId,
  currentDefaultMode,
  onSwitchToAllowlistMode,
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
  const [editingSessionId, setEditingSessionId] = useState<string | undefined>(undefined);
  const [capabilityId, setCapabilityId] = useState('workspace.bash');
  const [commandPrefix, setCommandPrefix] = useState('');
  const [pathPrefix, setPathPrefix] = useState('');
  const [scope, setScope] = useState<'workspace' | 'session'>('workspace');
  const [saving, setSaving] = useState(false);
  const [addingRecipeId, setAddingRecipeId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isBash = capabilityId === 'workspace.bash';
  const isFileWrite = capabilityId === 'workspace.write' || capabilityId === 'workspace.edit' || capabilityId === 'workspace.exec';

  const resetForm = () => {
    setEditingId(null);
    setEditingSessionId(undefined);
    setCapabilityId('workspace.bash');
    setCommandPrefix('');
    setPathPrefix('');
    setScope('workspace');
    setError(null);
  };

  const startEdit = (rule: AllowlistRuleDto) => {
    setEditingId(rule.id);
    setEditingSessionId(rule.sessionId);
    setCapabilityId(rule.capabilityId);
    setCommandPrefix(rule.commandPrefix ?? '');
    setPathPrefix(rule.pathPrefix ?? '');
    setScope(rule.scope);
    setError(null);
  };

  const recipeAlreadyAdded = (recipe: StarterRecipe): boolean =>
    rules.some(
      r =>
        r.capabilityId === recipe.capabilityId
        && (r.commandPrefix ?? '') === (recipe.commandPrefix ?? '')
        && (r.pathPrefix ?? '') === (recipe.pathPrefix ?? ''),
    );

  const handleAddStarterRecipe = async (recipe: StarterRecipe) => {
    if (recipeAlreadyAdded(recipe)) return;
    setError(null);
    setAddingRecipeId(recipe.id);
    try {
      await onCreateRule({
        capabilityId: recipe.capabilityId,
        commandPrefix: recipe.commandPrefix,
        pathPrefix: recipe.pathPrefix,
        scope: 'workspace',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add starter rule');
    } finally {
      setAddingRecipeId(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const effectiveSessionId = scope === 'session' ? (editingSessionId ?? activeSessionId ?? undefined) : undefined;
    if (scope === 'session' && !effectiveSessionId) {
      setError('Start or select a chat first to create a chat-only rule, or choose "All chats in this project".');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        capabilityId,
        commandPrefix: isBash && commandPrefix.trim() ? commandPrefix.trim() : undefined,
        pathPrefix: isFileWrite && pathPrefix.trim() ? pathPrefix.trim() : undefined,
        scope,
        sessionId: effectiveSessionId,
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

  const previewText = describeAllowlistRule({
    id: editingId ?? 'preview',
    capabilityId,
    commandPrefix: isBash && commandPrefix.trim() ? commandPrefix.trim() : undefined,
    pathPrefix: isFileWrite && pathPrefix.trim() ? pathPrefix.trim() : undefined,
    scope,
    priority: scope === 'session' ? 26 : 25,
    persisted: scope === 'workspace',
  });

  return (
    <div className="allowlist-editor stack-list">
      {currentDefaultMode === 'ask' && (
        <div className="mode-nudge-banner">
          <div>
            <strong>Allowlist rules are currently paused by your default mode (&ldquo;Ask every time&rdquo;).</strong>
            <div className="muted-tiny">
              Switch to <strong>Allowlist</strong> mode so matching rules below run automatically without prompting.
            </div>
          </div>
          {onSwitchToAllowlistMode && (
            <button type="button" className="btn primary tiny" onClick={() => void onSwitchToAllowlistMode()}>
              Switch to Allowlist Mode
            </button>
          )}
        </div>
      )}

      {error && <div className="alert-error">{error}</div>}

      {/* 1-Click Starter Recipes */}
      <div className="panel-card form-stack">
        <div className="panel-card-header">
          <div>
            <strong>Quick-Add Common Rules</strong>
            <div className="muted-tiny">Click any safe starter rule to add it to this project&apos;s allowlist in one click.</div>
          </div>
        </div>
        <div className="recipe-grid">
          {STARTER_RECIPES.map(recipe => {
            const added = recipeAlreadyAdded(recipe);
            const busy = addingRecipeId === recipe.id;
            return (
              <button
                key={recipe.id}
                type="button"
                className={`recipe-pill ${added ? 'added' : ''}`}
                disabled={added || busy}
                onClick={() => void handleAddStarterRecipe(recipe)}
              >
                <span className="recipe-pill-icon">
                  {added ? <CheckIcon size={13} /> : <PlusIcon size={13} />}
                </span>
                <span className="recipe-pill-text">
                  <strong>{recipe.label}</strong>
                  <span className="muted-tiny">{added ? 'Added' : recipe.caption}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Custom Rule Builder */}
      <form className="panel-card form-stack" onSubmit={e => void handleSubmit(e)}>
        <div className="panel-card-header">
          <div>
            <strong>{editingId ? 'Edit Allowlist Rule' : 'Create a Custom Allowlist Rule'}</strong>
            <div className="muted-tiny">
              Pick an action and optionally restrict it to a specific command prefix or folder path.
            </div>
          </div>
          {editingId && (
            <button type="button" className="btn subtle" onClick={resetForm}>
              Cancel edit
            </button>
          )}
        </div>

        <div className="form-row-2">
          <label className="field">
            <span>What action should run automatically?</span>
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
                  {formatCapabilityLabel(id)} — {id}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Where should this rule apply?</span>
            <select value={scope} onChange={e => setScope(e.target.value as 'workspace' | 'session')}>
              <option value="workspace">All chats in this project (saved)</option>
              <option value="session" disabled={!activeSessionId}>
                Current chat only {!activeSessionId ? '(open a chat first)' : ''}
              </option>
            </select>
          </label>
        </div>

        {isBash && (
          <div className="field">
            <span>
              Only when command starts with{' '}
              <em className="muted">(recommended — leave blank to allow any shell command)</em>
            </span>
            <input
              value={commandPrefix}
              onChange={e => setCommandPrefix(e.target.value)}
              placeholder='e.g. npm test, git status, pytest'
            />
            <div className="chip-row">
              <span className="muted-tiny">Examples:</span>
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
            {!commandPrefix.trim() && (
              <span className="hint-text">
                Tip: adding a prefix like <code>npm test</code> is much safer than allowing every shell command.
              </span>
            )}
          </div>
        )}

        {isFileWrite && (
          <div className="field">
            <span>
              Only when file path starts with{' '}
              <em className="muted">(optional — leave blank to allow any file in this project)</em>
            </span>
            <input
              value={pathPrefix}
              onChange={e => setPathPrefix(e.target.value)}
              placeholder="e.g. src/, tests/, docs/"
            />
            <div className="chip-row">
              <span className="muted-tiny">Examples:</span>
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

        <div className="rule-preview-box">
          <div className="rule-preview-text">
            <strong>Rule preview:</strong> {previewText} ({scope === 'workspace' ? 'all chats in this project' : 'current chat only'}).
          </div>
          <button type="submit" className="btn primary" disabled={saving}>
            <PlusIcon size={14} /> {editingId ? 'Save Changes' : 'Add Rule'}
          </button>
        </div>
      </form>

      {/* Active Rules List */}
      <div className="section-subhead">
        <span>Your Allowlist Rules ({rules.length})</span>
        <span className="muted-tiny">You can also add rules by clicking &ldquo;Always allow&rdquo; on any chat approval prompt</span>
      </div>

      {rules.length === 0 ? (
        <div className="empty-card">
          No allowlist rules yet. Click a quick-add starter rule above, build a custom rule, or click{' '}
          <strong>Always allow</strong> when the agent asks for permission in chat.
        </div>
      ) : (
        <div className="stack-list">
          {rules.map(rule => (
            <div key={rule.id} className={`rule-card ${editingId === rule.id ? 'editing' : ''}`}>
              <div className="rule-card-body">
                <div className="rule-card-title">{describeAllowlistRule(rule)}</div>
                <div className="rule-card-meta">
                  <span className={`badge ${rule.scope === 'workspace' ? 'allow' : 'info'}`}>
                    {rule.scope === 'workspace' ? 'All project chats' : 'Current chat only'}
                  </span>
                  <span className="badge mono">{rule.capabilityId}</span>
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
