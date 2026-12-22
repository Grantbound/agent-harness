import React, { useEffect, useRef, useState } from 'react';
import type { InstructionsSnapshotDto, MemorySnapshotDto, SkillContentDto, SubagentDto } from '../types';
import { BrainIcon, EditIcon, PlusIcon, TrashIcon } from './Icons';

interface MemoriesPageProps {
  memorySnapshot: MemorySnapshotDto | null;
  instructions: InstructionsSnapshotDto | null;
  subagents: SubagentDto[];
  onSaveMemory: (patch: { memory?: unknown; progress?: string; subject?: string }) => Promise<void>;
  onSaveInstructions: (patch: { agentsMd?: string; systemPrompt?: string }) => Promise<void>;
  onGetSubagent?: (name: string) => Promise<SubagentDto>;
  onSaveSubagent?: (payload: {
    name: string;
    promptText: string;
    allow: string[];
    displayName?: string;
    model?: string;
  }) => Promise<void>;
  onDeleteSubagent?: (name: string) => Promise<void>;
  onReadSkill?: (name: string) => Promise<SkillContentDto>;
  onSaveSkill?: (name: string, content: string) => Promise<SkillContentDto>;
  onDeleteSkill?: (name: string) => Promise<void>;
  initialTab?: MemoryTab;
}

type MemoryTab = 'facts' | 'progress' | 'instructions' | 'skills';

function toRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function MemoriesPage({
  memorySnapshot,
  instructions,
  subagents,
  onSaveMemory,
  onSaveInstructions,
  onGetSubagent,
  onSaveSubagent,
  onDeleteSubagent,
  onReadSkill,
  onSaveSkill,
  onDeleteSkill,
  initialTab,
}: MemoriesPageProps) {
  const [tab, setTab] = useState<MemoryTab>(initialTab ?? 'facts');
  const [rawJsonMode, setRawJsonMode] = useState(false);

  // Key-value facts editor
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [rawJsonDraft, setRawJsonDraft] = useState('');
  const [progressDraft, setProgressDraft] = useState('');
  const [agentsMdDraft, setAgentsMdDraft] = useState('');
  const [promptDraft, setPromptDraft] = useState('');
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [confirmClearProgress, setConfirmClearProgress] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Dirty-tracking refs so background refreshes do not clobber unsaved edits
  const rawJsonDirtyRef = useRef(false);
  const progressDirtyRef = useRef(false);
  const agentsMdDirtyRef = useRef(false);
  const promptDirtyRef = useRef(false);

  // Skills editor state
  const [skillEditorOpen, setSkillEditorOpen] = useState(false);
  const [skillName, setSkillName] = useState('');
  const [skillPath, setSkillPath] = useState('');
  const [skillIsNew, setSkillIsNew] = useState(false);
  const [skillContent, setSkillContent] = useState('');
  const [skillBusy, setSkillBusy] = useState(false);
  const [confirmDeleteSkill, setConfirmDeleteSkill] = useState<string | null>(null);

  // Subagents CRUD state
  const [subagentFormOpen, setSubagentFormOpen] = useState(false);
  const [subagentEditing, setSubagentEditing] = useState<string | null>(null);
  const [saName, setSaName] = useState('');
  const [saDisplayName, setSaDisplayName] = useState('');
  const [saModel, setSaModel] = useState('');
  const [saAllow, setSaAllow] = useState('workspace.read, workspace.glob, workspace.grep');
  const [saPrompt, setSaPrompt] = useState('');
  const [saBusy, setSaBusy] = useState(false);
  const [confirmDeleteSubagent, setConfirmDeleteSubagent] = useState<string | null>(null);

  const statusTimerRef = useRef<number | null>(null);
  const skillLoadSeqRef = useRef(0);
  const subagentLoadSeqRef = useRef(0);

  const memoryRecord = toRecord(memorySnapshot?.memory);
  const memoryEntries = Object.entries(memoryRecord).filter(([k]) => k !== '_deprecated');

  useEffect(() => {
    if (!rawJsonDirtyRef.current) {
      setRawJsonDraft(JSON.stringify(memoryRecord, null, 2));
    }
    if (!progressDirtyRef.current) {
      setProgressDraft(memorySnapshot?.progress ?? '');
    }
  }, [memorySnapshot]);

  useEffect(() => {
    if (!agentsMdDirtyRef.current) {
      setAgentsMdDraft(instructions?.agentsMd ?? '');
    }
    if (!promptDirtyRef.current) {
      setPromptDraft(instructions?.systemPrompt ?? '');
    }
  }, [instructions]);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    };
  }, []);

  const flashStatus = (msg: string) => {
    setErrorMsg(null);
    setStatusMsg(msg);
    if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => {
      statusTimerRef.current = null;
      setStatusMsg(null);
    }, 2600);
  };

  const handleSaveEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const k = newKey.trim();
    if (!k) return;
    let parsedVal: unknown = newVal.trim();
    if (newVal.trim().startsWith('{') || newVal.trim().startsWith('[')) {
      try {
        parsedVal = JSON.parse(newVal.trim());
      } catch {
        parsedVal = newVal.trim();
      }
    }
    const next = { ...memoryRecord };
    if (editingKey && editingKey !== k) delete next[editingKey];
    delete next._deprecated;
    next[k] = parsedVal;
    try {
      await onSaveMemory({ memory: next });
      rawJsonDirtyRef.current = false;
      setNewKey('');
      setNewVal('');
      setEditingKey(null);
      flashStatus(`Saved memory "${k}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save memory.');
    }
  };

  const handleDeleteEntry = async (key: string) => {
    const next = { ...memoryRecord };
    delete next[key];
    try {
      await onSaveMemory({ memory: next });
      rawJsonDirtyRef.current = false;
      flashStatus(`Deleted memory "${key}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete memory.');
    }
  };

  const handleClearAllMemories = async () => {
    try {
      await onSaveMemory({ memory: {} });
      rawJsonDirtyRef.current = false;
      setConfirmClearAll(false);
      flashStatus('Cleared workspace memory.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to clear memory.');
    }
  };

  const handleSaveRawJson = async () => {
    setErrorMsg(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJsonDraft || '{}');
    } catch {
      setErrorMsg('Invalid JSON syntax — please fix before saving.');
      return;
    }
    try {
      await onSaveMemory({ memory: parsed });
      rawJsonDirtyRef.current = false;
      flashStatus('Saved raw memory JSON.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save memory JSON.');
    }
  };

  const handleSaveProgress = async () => {
    try {
      await onSaveMemory({ progress: progressDraft });
      progressDirtyRef.current = false;
      flashStatus('Saved session progress log.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save progress log.');
    }
  };

  const handleClearProgress = async () => {
    try {
      await onSaveMemory({ progress: '' });
      setProgressDraft('');
      progressDirtyRef.current = false;
      setConfirmClearProgress(false);
      flashStatus('Cleared progress log.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to clear progress log.');
    }
  };

  const handleSaveAgentsMd = async () => {
    try {
      await onSaveInstructions({ agentsMd: agentsMdDraft });
      agentsMdDirtyRef.current = false;
      flashStatus('Saved AGENTS.md.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save AGENTS.md.');
    }
  };

  const handleSaveSystemPrompt = async () => {
    try {
      await onSaveInstructions({ systemPrompt: promptDraft });
      promptDirtyRef.current = false;
      flashStatus('Saved custom system prompt.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save custom system prompt.');
    }
  };

  // Skills handlers
  const handleOpenSkill = async (name: string) => {
    if (!onReadSkill) return;
    const seq = ++skillLoadSeqRef.current;
    setErrorMsg(null);
    setSkillBusy(true);
    try {
      const sk = await onReadSkill(name);
      if (seq !== skillLoadSeqRef.current) return;
      setSkillName(sk.name);
      setSkillPath(sk.path);
      setSkillContent(sk.content);
      setSkillIsNew(false);
      setSkillEditorOpen(true);
    } catch (err) {
      if (seq !== skillLoadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : `Failed to load skill "${name}".`);
    } finally {
      if (seq === skillLoadSeqRef.current) {
        setSkillBusy(false);
      }
    }
  };

  const handleNewSkill = () => {
    skillLoadSeqRef.current += 1;
    setErrorMsg(null);
    setSkillName('');
    setSkillPath('');
    setSkillContent('---\nname: my-skill\ndescription: Short description of what this skill guides\n---\n\n# Instructions\n\nDescribe the workflow and constraints here.\n');
    setSkillIsNew(true);
    setSkillEditorOpen(true);
  };

  const handleSubmitSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveSkill || !skillName.trim()) return;
    setErrorMsg(null);
    setSkillBusy(true);
    try {
      await onSaveSkill(skillName.trim(), skillContent);
      setSkillEditorOpen(false);
      flashStatus(`Saved skill "${skillName.trim()}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save skill.');
    } finally {
      setSkillBusy(false);
    }
  };

  const handleConfirmDeleteSkill = async (name: string) => {
    if (!onDeleteSkill) return;
    setErrorMsg(null);
    setSkillBusy(true);
    try {
      await onDeleteSkill(name);
      setConfirmDeleteSkill(null);
      if (skillName === name) setSkillEditorOpen(false);
      flashStatus(`Deleted skill "${name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to delete skill "${name}".`);
    } finally {
      setSkillBusy(false);
    }
  };

  // Subagents handlers
  const openNewSubagent = () => {
    subagentLoadSeqRef.current += 1;
    setErrorMsg(null);
    setSubagentEditing(null);
    setSaName('');
    setSaDisplayName('');
    setSaModel('');
    setSaAllow('workspace.read, workspace.glob, workspace.grep');
    setSaPrompt('You are a focused read-only code reviewer. Inspect the repository and return concise findings.');
    setSubagentFormOpen(true);
  };

  const openEditSubagent = async (sa: SubagentDto) => {
    const seq = ++subagentLoadSeqRef.current;
    setErrorMsg(null);
    setSubagentEditing(sa.name);
    setSaName(sa.name);
    setSaDisplayName(sa.displayName ?? '');
    setSaModel(sa.model ?? '');
    setSaAllow(sa.allow.join(', '));
    setSaPrompt(sa.promptText ?? '');
    setSubagentFormOpen(true);
    if (onGetSubagent) {
      try {
        const full = await onGetSubagent(sa.name);
        if (seq !== subagentLoadSeqRef.current) return;
        setSaPrompt(full.promptText ?? '');
        setSaDisplayName(full.displayName ?? '');
        setSaModel(full.model ?? '');
        setSaAllow(full.allow.join(', '));
      } catch (err) {
        if (seq !== subagentLoadSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : `Failed to load subagent "${sa.name}".`);
      }
    }
  };

  const handleSubmitSubagent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveSubagent || !saName.trim() || !saPrompt.trim()) return;
    setErrorMsg(null);
    setSaBusy(true);
    try {
      await onSaveSubagent({
        name: saName.trim(),
        displayName: saDisplayName.trim() || undefined,
        model: saModel.trim() || undefined,
        allow: saAllow.split(',').map(s => s.trim()).filter(Boolean),
        promptText: saPrompt,
      });
      setSubagentFormOpen(false);
      setSubagentEditing(null);
      flashStatus(`Saved subagent "${saName.trim()}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save subagent.');
    } finally {
      setSaBusy(false);
    }
  };

  const handleConfirmDeleteSubagent = async (name: string) => {
    if (!onDeleteSubagent) return;
    setErrorMsg(null);
    setSaBusy(true);
    try {
      await onDeleteSubagent(name);
      setConfirmDeleteSubagent(null);
      flashStatus(`Deleted subagent "${name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to delete subagent "${name}".`);
    } finally {
      setSaBusy(false);
    }
  };

  return (
    <div className="page-stage">
      <header className="page-header">
        <div>
          <h1>Memories &amp; Instructions</h1>
          <p>Manage persistent project memories, progress notes, and workspace instructions loaded into every chat.</p>
        </div>
        {statusMsg && <span className="badge allow">{statusMsg}</span>}
      </header>

      <div className="subtab-bar">
        <button type="button" className={`subtab ${tab === 'facts' ? 'active' : ''}`} onClick={() => setTab('facts')}>
          Saved Memories ({memoryEntries.length})
        </button>
        <button type="button" className={`subtab ${tab === 'progress' ? 'active' : ''}`} onClick={() => setTab('progress')}>
          Progress Log
        </button>
        <button type="button" className={`subtab ${tab === 'instructions' ? 'active' : ''}`} onClick={() => setTab('instructions')}>
          Project Instructions
        </button>
        <button type="button" className={`subtab ${tab === 'skills' ? 'active' : ''}`} onClick={() => setTab('skills')}>
          Skills &amp; Subagents ({(instructions?.skills.length ?? 0) + subagents.length})
        </button>
      </div>

      <div className="page-scroll">
        <div className="page-inner">
          {errorMsg && <div className="alert-error">{errorMsg}</div>}

          {tab === 'facts' && (
            <>
              <div className="callout-info">
                <BrainIcon size={16} />
                <div>
                  <strong>Durable Grantbound-governed memory</strong>
                  <p>
                    Memories are stored locally in <code>.harness/grantbound.db</code> as a Grantbound data resource
                    (<code>memory:agent:coder</code>) and automatically injected into context across chats in this project.
                  </p>
                </div>
                <button type="button" className="btn subtle" onClick={() => setRawJsonMode(v => !v)}>
                  {rawJsonMode ? 'Card View' : 'Edit Raw JSON'}
                </button>
              </div>

              {rawJsonMode ? (
                <div className="panel-card form-stack">
                  <div className="panel-card-header">
                    <strong>Raw Memory JSON</strong>
                    <button type="button" className="btn primary" onClick={() => void handleSaveRawJson()}>
                      Save JSON
                    </button>
                  </div>
                  <textarea
                    className="mono-area"
                    rows={14}
                    value={rawJsonDraft}
                    onChange={e => {
                      rawJsonDirtyRef.current = true;
                      setRawJsonDraft(e.target.value);
                    }}
                  />
                </div>
              ) : (
                <>
                  <form className="panel-card form-stack" onSubmit={e => void handleSaveEntry(e)}>
                    <div className="panel-card-header">
                      <strong>{editingKey ? `Edit Memory: ${editingKey}` : 'Add Workspace Memory'}</strong>
                      {editingKey && (
                        <button
                          type="button"
                          className="btn subtle"
                          onClick={() => {
                            setEditingKey(null);
                            setNewKey('');
                            setNewVal('');
                          }}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                    <div className="form-row-2">
                      <label className="field">
                        <span>Key / Topic</span>
                        <input
                          value={newKey}
                          onChange={e => setNewKey(e.target.value)}
                          placeholder="e.g. test_command, coding_style, deploy_target"
                          required
                        />
                      </label>
                      <label className="field">
                        <span>Memory value</span>
                        <input
                          value={newVal}
                          onChange={e => setNewVal(e.target.value)}
                          placeholder="e.g. Always run pnpm test before finishing"
                          required
                        />
                      </label>
                    </div>
                    <div className="form-footer">
                      <span className="muted-tiny">Tip: You can enter plain text or a JSON array/object.</span>
                      <button type="submit" className="btn primary">
                        <PlusIcon size={14} /> {editingKey ? 'Update Memory' : 'Add Memory'}
                      </button>
                    </div>
                  </form>

                  <div className="section-subhead">
                    <span>Stored Memories ({memoryEntries.length})</span>
                    {memoryEntries.length > 0 && (
                      confirmClearAll ? (
                        <div className="row-actions">
                          <span className="muted-tiny">Clear all {memoryEntries.length} memories?</span>
                          <button type="button" className="btn danger tiny" onClick={() => void handleClearAllMemories()}>
                            Confirm Clear All
                          </button>
                          <button type="button" className="btn subtle tiny" onClick={() => setConfirmClearAll(false)}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button type="button" className="btn danger-outline" onClick={() => setConfirmClearAll(true)}>
                          Clear All
                        </button>
                      )
                    )}
                  </div>

                  {memoryEntries.length === 0 ? (
                    <div className="empty-card">
                      No structured memories saved for this project yet. Add preferences, architecture notes, or conventions above.
                    </div>
                  ) : (
                    <div className="stack-list">
                      {memoryEntries.map(([k, v]) => {
                        const displayVal = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
                        return (
                          <div key={k} className="rule-card">
                            <div className="rule-card-body">
                              <div className="rule-card-title">{k}</div>
                              <div className="memory-value">{displayVal}</div>
                            </div>
                            <div className="rule-card-actions">
                              <button
                                type="button"
                                className="btn subtle"
                                onClick={() => {
                                  setEditingKey(k);
                                  setNewKey(k);
                                  setNewVal(displayVal);
                                }}
                              >
                                <EditIcon size={13} /> Edit
                              </button>
                              <button
                                type="button"
                                className="btn danger-outline"
                                onClick={() => void handleDeleteEntry(k)}
                              >
                                <TrashIcon size={13} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}

              {memorySnapshot && memorySnapshot.subagentMemories.length > 0 && (
                <>
                  <div className="section-subhead">
                    <span>Isolated Subagent Memories ({memorySnapshot.subagentMemories.length})</span>
                  </div>
                  <div className="stack-list">
                    {memorySnapshot.subagentMemories.map(sub => (
                      <div key={sub.subject} className="panel-card">
                        <div className="panel-card-header">
                          <strong>{sub.subject}</strong>
                          <span className="badge">isolated</span>
                        </div>
                        <pre className="code"><code>{JSON.stringify(sub.memory, null, 2)}</code></pre>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {tab === 'progress' && (
            <div className="panel-card form-stack">
              <div className="panel-card-header">
                <div>
                  <strong>Workspace Progress Log</strong>
                  <div className="muted-tiny">Running journal of milestones across agent sessions in this project.</div>
                </div>
                <div className="row-actions">
                  {confirmClearProgress ? (
                    <>
                      <button type="button" className="btn danger tiny" onClick={() => void handleClearProgress()}>
                        Confirm Clear
                      </button>
                      <button type="button" className="btn subtle tiny" onClick={() => setConfirmClearProgress(false)}>
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() => setConfirmClearProgress(true)}
                    >
                      Clear
                    </button>
                  )}
                  <button type="button" className="btn primary" onClick={() => void handleSaveProgress()}>
                    Save Progress
                  </button>
                </div>
              </div>
              <textarea
                className="mono-area"
                rows={16}
                value={progressDraft}
                onChange={e => {
                  progressDirtyRef.current = true;
                  setProgressDraft(e.target.value);
                }}
                placeholder="# Progress notes across sessions..."
              />
            </div>
          )}

          {tab === 'instructions' && (
            <div className="stack-list">
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>AGENTS.md</strong>
                    <div className="muted-tiny">Repository-level engineering guidelines committed with your project.</div>
                  </div>
                  <button type="button" className="btn primary" onClick={() => void handleSaveAgentsMd()}>
                    Save AGENTS.md
                  </button>
                </div>
                <textarea
                  className="mono-area"
                  rows={10}
                  value={agentsMdDraft}
                  onChange={e => {
                    agentsMdDirtyRef.current = true;
                    setAgentsMdDraft(e.target.value);
                  }}
                  placeholder="# Project guidelines for coding agents..."
                />
              </div>

              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>Custom System Prompt (<code>.harness/prompt.md</code>)</strong>
                    <div className="muted-tiny">Base persona and workflow instructions for the main coding agent.</div>
                  </div>
                  <button type="button" className="btn primary" onClick={() => void handleSaveSystemPrompt()}>
                    Save Prompt
                  </button>
                </div>
                <textarea
                  className="mono-area"
                  rows={8}
                  value={promptDraft}
                  onChange={e => {
                    promptDirtyRef.current = true;
                    setPromptDraft(e.target.value);
                  }}
                />
              </div>
            </div>
          )}

          {tab === 'skills' && (
            <div className="stack-list">
              <div className="section-subhead">
                <span>Indexed Skills ({instructions?.skills.length ?? 0})</span>
                <div className="row-actions">
                  <span className="muted-tiny">Loaded from <code>skills/</code> and <code>.harness/skills/</code></span>
                  {onSaveSkill && (
                    <button type="button" className="btn primary tiny" onClick={handleNewSkill}>
                      <PlusIcon size={12} /> New Skill
                    </button>
                  )}
                </div>
              </div>

              {skillEditorOpen && (
                <form className="panel-card form-stack" onSubmit={e => void handleSubmitSkill(e)}>
                  <div className="panel-card-header">
                    <strong>{skillIsNew ? 'Create Workspace Skill' : `Edit Skill: ${skillName}`}</strong>
                    <button type="button" className="btn subtle" onClick={() => setSkillEditorOpen(false)}>Cancel</button>
                  </div>
                  <label className="field">
                    <span>Skill name (folder under <code>.harness/skills/</code>)</span>
                    <input
                      value={skillName}
                      onChange={e => setSkillName(e.target.value)}
                      disabled={!skillIsNew}
                      placeholder="e.g. code-review, deploy-checklist"
                      required
                    />
                  </label>
                  <label className="field">
                    <span>SKILL.md contents</span>
                    <textarea
                      className="mono-area"
                      rows={12}
                      value={skillContent}
                      onChange={e => setSkillContent(e.target.value)}
                      required
                    />
                  </label>
                  <div className="form-footer">
                    <span className="muted-tiny">
                      Saved to <code>{(!skillIsNew && skillPath) ? skillPath : `.harness/skills/${skillName || '<name>'}/SKILL.md`}</code>
                    </span>
                    <button type="submit" className="btn primary" disabled={skillBusy || !skillName.trim()}>
                      {skillBusy ? 'Saving…' : 'Save Skill'}
                    </button>
                  </div>
                </form>
              )}

              {(instructions?.skills.length ?? 0) === 0 ? (
                <div className="empty-card">
                  No skills found in this project. Click <strong>New Skill</strong> above or add <code>SKILL.md</code> files under <code>.harness/skills/</code>.
                </div>
              ) : (
                <div className="card-grid">
                  {instructions!.skills.map(sk => {
                    const normPath = sk.path.replace(/\\/g, '/');
                    const isWorkspaceSkill = normPath.startsWith('.harness/skills/') || normPath.includes('/.harness/skills/');
                    return (
                      <div key={sk.name} className="panel-card">
                        <div className="panel-card-header">
                          <strong>{sk.name}</strong>
                          <div className="row-actions">
                            {onReadSkill && (
                              <button
                                type="button"
                                className="btn subtle tiny"
                                disabled={skillBusy}
                                onClick={() => void handleOpenSkill(sk.name)}
                              >
                                <EditIcon size={12} /> Edit
                              </button>
                            )}
                            {onDeleteSkill && isWorkspaceSkill && (
                              confirmDeleteSkill === sk.name ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn danger tiny"
                                    disabled={skillBusy}
                                    onClick={() => void handleConfirmDeleteSkill(sk.name)}
                                  >
                                    Delete
                                  </button>
                                  <button
                                    type="button"
                                    className="btn subtle tiny"
                                    disabled={skillBusy}
                                    onClick={() => setConfirmDeleteSkill(null)}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="btn danger-outline tiny"
                                  title={`Delete skill ${sk.name}`}
                                  disabled={skillBusy}
                                  onClick={() => setConfirmDeleteSkill(sk.name)}
                                >
                                  <TrashIcon size={12} />
                                </button>
                              )
                            )}
                          </div>
                        </div>
                        <p className="card-desc">{sk.description || 'No description'}</p>
                        <div className="muted-tiny mono">{sk.path}</div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="section-subhead">
                <span>Configured Subagents ({subagents.length})</span>
                <div className="row-actions">
                  <span className="muted-tiny">Least-privilege agents in <code>.harness/agents/</code></span>
                  {onSaveSubagent && (
                    <button type="button" className="btn primary tiny" onClick={openNewSubagent}>
                      <PlusIcon size={12} /> New Subagent
                    </button>
                  )}
                </div>
              </div>

              {subagentFormOpen && (
                <form className="panel-card form-stack" onSubmit={e => void handleSubmitSubagent(e)}>
                  <div className="panel-card-header">
                    <strong>{subagentEditing ? `Edit Subagent: ${subagentEditing}` : 'Create Subagent'}</strong>
                    <button type="button" className="btn subtle" onClick={() => setSubagentFormOpen(false)}>Cancel</button>
                  </div>
                  <div className="form-row-2">
                    <label className="field">
                      <span>Subagent name</span>
                      <input
                        value={saName}
                        onChange={e => setSaName(e.target.value)}
                        disabled={Boolean(subagentEditing)}
                        placeholder="e.g. reviewer, security-auditor"
                        required
                      />
                    </label>
                    <label className="field">
                      <span>Display name <em className="muted">(optional)</em></span>
                      <input
                        value={saDisplayName}
                        onChange={e => setSaDisplayName(e.target.value)}
                        placeholder="e.g. Code Reviewer"
                      />
                    </label>
                  </div>
                  <div className="form-row-2">
                    <label className="field">
                      <span>Allowed capabilities <em className="muted">(comma-separated)</em></span>
                      <input
                        value={saAllow}
                        onChange={e => setSaAllow(e.target.value)}
                        placeholder="web.search, web.fetch, workspace.read, workspace.glob, workspace.grep"
                      />
                      <div className="row-actions" style={{ marginTop: 6, flexWrap: 'wrap', gap: 6 }}>
                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => setSaAllow('workspace.read, workspace.list, workspace.glob, workspace.grep, workspace.git_status, workspace.git_diff, workspace.git_log')}
                        >
                          Read-only
                        </button>
                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => setSaAllow('web.search, web.fetch, workspace.read, workspace.list, workspace.glob, workspace.grep')}
                        >
                          Web Research
                        </button>
                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => setSaAllow('workspace.read, workspace.list, workspace.glob, workspace.grep, workspace.git_status, workspace.git_diff, workspace.write, workspace.edit')}
                        >
                          Code Editor (no shell)
                        </button>
                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => setSaAllow('workspace.read, workspace.list, workspace.glob, workspace.grep, workspace.git_status, workspace.git_diff, workspace.write, workspace.edit, workspace.bash')}
                        >
                          Builder (+bash)
                        </button>
                      </div>
                    </label>
                    <label className="field">
                      <span>Model override <em className="muted">(optional)</em></span>
                      <input
                        value={saModel}
                        onChange={e => setSaModel(e.target.value)}
                        placeholder="Leave blank to use default model"
                      />
                    </label>
                  </div>
                  <label className="field">
                    <span>System prompt</span>
                    <textarea
                      className="mono-area"
                      rows={6}
                      value={saPrompt}
                      onChange={e => setSaPrompt(e.target.value)}
                      required
                    />
                  </label>
                  <div className="form-footer">
                    <span className="muted-tiny">Subagents run with least-privilege Grantbound delegation grants.</span>
                    <button type="submit" className="btn primary" disabled={saBusy}>
                      {saBusy ? 'Saving…' : subagentEditing ? 'Save Subagent' : 'Create Subagent'}
                    </button>
                  </div>
                </form>
              )}

              {subagents.length === 0 ? (
                <div className="empty-card">
                  No custom subagents configured yet. Click <strong>New Subagent</strong> above to create a scoped least-privilege specialist.
                </div>
              ) : (
                <div className="card-grid">
                  {subagents.map(sa => (
                    <div key={sa.name} className="panel-card">
                      <div className="panel-card-header">
                        <strong>{sa.displayName ?? sa.name}</strong>
                        <div className="row-actions">
                          <span className="badge mono">{sa.id}</span>
                          {onSaveSubagent && (
                            <button type="button" className="btn subtle tiny" onClick={() => void openEditSubagent(sa)}>
                              <EditIcon size={12} /> Edit
                            </button>
                          )}
                          {onDeleteSubagent && (
                            confirmDeleteSubagent === sa.name ? (
                              <>
                                <button
                                  type="button"
                                  className="btn danger tiny"
                                  disabled={saBusy}
                                  onClick={() => void handleConfirmDeleteSubagent(sa.name)}
                                >
                                  Delete
                                </button>
                                <button
                                  type="button"
                                  className="btn subtle tiny"
                                  onClick={() => setConfirmDeleteSubagent(null)}
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn danger-outline tiny"
                                title={`Delete subagent ${sa.name}`}
                                onClick={() => setConfirmDeleteSubagent(sa.name)}
                              >
                                <TrashIcon size={12} />
                              </button>
                            )
                          )}
                        </div>
                      </div>
                      <div className="chip-row">
                        {sa.allow.map(a => <span key={a} className="badge mono">{a}</span>)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
