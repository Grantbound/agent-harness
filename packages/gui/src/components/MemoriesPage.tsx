import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { InstructionsSnapshotDto, MemorySnapshotDto, SkillContentDto, SubagentDto } from '../types';
import {
  BrainIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EditIcon,
  FileTextIcon,
  PlusIcon,
  RefreshIcon,
  ShieldIcon,
  TerminalIcon,
  TrashIcon,
  XIcon,
} from './Icons';
import { HighlightedCode } from './RichArtifacts';

export type MemoryTab = 'facts' | 'progress' | 'instructions' | 'rules' | 'hooks' | 'skills';

type RuleActivation = 'always_on' | 'glob' | 'model_decision';

interface ConditionalRuleDto {
  name: string;
  filePath: string;
  description: string;
  activation: RuleActivation;
  globs: string[];
  body: string;
  raw: string;
}

type HookEventName = 'sessionStart' | 'preTool' | 'postTool' | 'postEdit' | 'preCompact' | 'onStop';

interface HookEntryDto {
  id: string;
  matcher?: string;
  command?: string;
  url?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

interface DeclarativeHooksConfigDto {
  hooks: Partial<Record<HookEventName, HookEntryDto[]>>;
}

interface ScopedSkillDto {
  name: string;
  description: string;
  path: string;
  dir?: string;
  scope: 'workspace' | 'user' | 'bundled';
  resources: string[];
}

interface SkillResourcePreviewDto {
  skillName: string;
  path: string;
  content: string;
  bytes: number;
}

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

const HOOK_EVENTS_META: Array<{ id: HookEventName; label: string; hint: string }> = [
  { id: 'sessionStart', label: 'sessionStart', hint: 'Runs when a chat session begins' },
  { id: 'preTool', label: 'preTool', hint: 'Runs before a tool executes (non-zero exit blocks the tool)' },
  { id: 'postTool', label: 'postTool', hint: 'Runs after a tool completes' },
  { id: 'postEdit', label: 'postEdit', hint: 'Runs after workspace file writes or edits' },
  { id: 'preCompact', label: 'preCompact', hint: 'Runs before context compaction' },
  { id: 'onStop', label: 'onStop', hint: 'Verification gate before the agent finishes a turn' },
];

async function localApiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (HTTP ${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

function toRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function buildRuleMarkdown(
  activation: RuleActivation,
  description: string,
  globsCsv: string,
  body: string,
): string {
  const lines: string[] = ['---'];
  if (description.trim()) {
    lines.push(`description: "${description.trim().replace(/"/g, '\\"')}"`);
  }
  lines.push(`activation: ${activation}`);
  if (activation === 'glob') {
    const globs = globsCsv
      .split(',')
      .map(g => g.trim())
      .filter(Boolean);
    if (globs.length > 0) {
      lines.push('globs:');
      for (const g of globs) {
        lines.push(`  - "${g.replace(/"/g, '\\"')}"`);
      }
    }
  }
  lines.push('---', '', body.trim() || '# Rule Guidelines\n\nDescribe the constraint or pattern here.');
  return `${lines.join('\n')}\n`;
}

function inferLanguageFromPath(relPath: string): string {
  const ext = relPath.split('.').pop()?.toLowerCase() ?? '';
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return ext;
  if (ext === 'py') return 'python';
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh') return 'bash';
  if (ext === 'json') return 'json';
  if (ext === 'sql') return 'sql';
  if (ext === 'css' || ext === 'scss') return 'css';
  if (ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg') return 'html';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rust';
  return 'plain';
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

  // Conditional Rules state (.harness/rules/*.md)
  const [rules, setRules] = useState<ConditionalRuleDto[]>([]);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [ruleEditorOpen, setRuleEditorOpen] = useState(false);
  const [ruleIsNew, setRuleIsNew] = useState(true);
  const [ruleName, setRuleName] = useState('');
  const [ruleActivation, setRuleActivation] = useState<RuleActivation>('always_on');
  const [ruleDesc, setRuleDesc] = useState('');
  const [ruleGlobs, setRuleGlobs] = useState('');
  const [ruleBody, setRuleBody] = useState('');
  const [ruleRawContent, setRuleRawContent] = useState('');
  const [ruleRawMode, setRuleRawMode] = useState(false);
  const [ruleBusy, setRuleBusy] = useState(false);
  const [confirmDeleteRule, setConfirmDeleteRule] = useState<string | null>(null);

  // Lifecycle Hooks state (.harness/hooks.json)
  const [hooksConfig, setHooksConfig] = useState<DeclarativeHooksConfigDto>({ hooks: {} });
  const [hooksLoading, setHooksLoading] = useState(false);
  const [hooksSaving, setHooksSaving] = useState(false);
  const [hooksDirty, setHooksDirty] = useState(false);
  const [hooksRawMode, setHooksRawMode] = useState(false);
  const [hooksRawText, setHooksRawText] = useState('');

  // Scoped Skills & Bundled Resources state
  const [scopedSkills, setScopedSkills] = useState<ScopedSkillDto[] | null>(null);
  const [expandedResourcesSkill, setExpandedResourcesSkill] = useState<string | null>(null);
  const [resourcePreview, setResourcePreview] = useState<SkillResourcePreviewDto | null>(null);
  const [resourceLoading, setResourceLoading] = useState(false);
  const [resourceCopied, setResourceCopied] = useState(false);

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

  const flashStatus = useCallback((msg: string) => {
    setErrorMsg(null);
    setStatusMsg(msg);
    if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => {
      statusTimerRef.current = null;
      setStatusMsg(null);
    }, 2600);
  }, []);

  const loadRules = useCallback(async () => {
    setRulesLoading(true);
    try {
      const data = await localApiJson<{ rules?: ConditionalRuleDto[] }>('/api/rules');
      setRules(Array.isArray(data.rules) ? data.rules : []);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load conditional rules.');
    } finally {
      setRulesLoading(false);
    }
  }, []);

  const loadHooks = useCallback(async () => {
    setHooksLoading(true);
    try {
      const data = await localApiJson<DeclarativeHooksConfigDto>('/api/hooks');
      const normalized: DeclarativeHooksConfigDto = { hooks: data?.hooks ?? {} };
      setHooksConfig(normalized);
      setHooksRawText(JSON.stringify(normalized, null, 2));
      setHooksDirty(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load lifecycle hooks.');
    } finally {
      setHooksLoading(false);
    }
  }, []);

  const loadScopedSkills = useCallback(async () => {
    try {
      const data = await localApiJson<{ skills?: ScopedSkillDto[] }>('/api/skills/scoped');
      if (Array.isArray(data.skills)) {
        setScopedSkills(data.skills);
      }
    } catch {
      // Fall back to instructions?.skills
    }
  }, []);

  useEffect(() => {
    void loadRules();
    void loadHooks();
    void loadScopedSkills();
  }, [loadRules, loadHooks, loadScopedSkills]);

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

  // Memories & Instructions handlers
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

  // Conditional Rules handlers
  const openNewRule = () => {
    setErrorMsg(null);
    setRuleIsNew(true);
    setRuleName('');
    setRuleActivation('glob');
    setRuleDesc('TypeScript coding standards');
    setRuleGlobs('**/*.ts, **/*.tsx');
    const body = '# TypeScript Rules\n\n- Prefer strict typing and avoid `any`.\n- Keep exported prop signatures backward-compatible.';
    setRuleBody(body);
    setRuleRawContent(buildRuleMarkdown('glob', 'TypeScript coding standards', '**/*.ts, **/*.tsx', body));
    setRuleRawMode(false);
    setRuleEditorOpen(true);
  };

  const openEditRule = (rule: ConditionalRuleDto) => {
    setErrorMsg(null);
    setRuleIsNew(false);
    setRuleName(rule.name);
    setRuleActivation(rule.activation);
    setRuleDesc(rule.description);
    setRuleGlobs((rule.globs ?? []).join(', '));
    setRuleBody(rule.body);
    setRuleRawContent(rule.raw);
    setRuleRawMode(false);
    setRuleEditorOpen(true);
  };

  const handleSubmitRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = ruleName.trim().replace(/\.md$/i, '');
    if (!cleanName) return;
    setErrorMsg(null);
    setRuleBusy(true);
    try {
      const content = ruleRawMode
        ? ruleRawContent
        : buildRuleMarkdown(ruleActivation, ruleDesc, ruleGlobs, ruleBody);
      await localApiJson('/api/rules', {
        method: 'POST',
        body: JSON.stringify({ name: cleanName, content }),
      });
      await loadRules();
      setRuleEditorOpen(false);
      flashStatus(`Saved rule "${cleanName}.md".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save rule.');
    } finally {
      setRuleBusy(false);
    }
  };

  const handleDeleteRule = async (name: string) => {
    setErrorMsg(null);
    setRuleBusy(true);
    try {
      await localApiJson(`/api/rules/${encodeURIComponent(name)}`, { method: 'DELETE' });
      setConfirmDeleteRule(null);
      if (ruleName === name) setRuleEditorOpen(false);
      await loadRules();
      flashStatus(`Deleted rule "${name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to delete rule "${name}".`);
    } finally {
      setRuleBusy(false);
    }
  };

  // Lifecycle Hooks handlers
  const updateHookList = (event: HookEventName, updater: (prev: HookEntryDto[]) => HookEntryDto[]) => {
    setHooksConfig(prev => {
      const current = prev.hooks[event] ?? [];
      const nextList = updater(current);
      const nextHooks: Partial<Record<HookEventName, HookEntryDto[]>> = { ...prev.hooks };
      if (nextList.length > 0) {
        nextHooks[event] = nextList;
      } else {
        delete nextHooks[event];
      }
      const nextCfg = { hooks: nextHooks };
      setHooksRawText(JSON.stringify(nextCfg, null, 2));
      return nextCfg;
    });
    setHooksDirty(true);
  };

  const addHookEntry = (event: HookEventName) => {
    updateHookList(event, prev => [
      ...prev,
      {
        id: `${event}-${prev.length + 1}`,
        matcher: event === 'preTool' || event === 'postTool' ? '*' : '',
        command: event === 'postEdit' ? 'npm run check' : event === 'onStop' ? 'npm test' : '',
        timeoutMs: 15000,
        enabled: true,
      },
    ]);
  };

  const handleSaveHooks = async () => {
    setErrorMsg(null);
    setHooksSaving(true);
    try {
      let payload: DeclarativeHooksConfigDto = hooksConfig;
      if (hooksRawMode) {
        const parsed = JSON.parse(hooksRawText || '{"hooks":{}}') as DeclarativeHooksConfigDto;
        if (!parsed || typeof parsed !== 'object' || !parsed.hooks || typeof parsed.hooks !== 'object') {
          throw new Error('JSON must have a top-level "hooks" object.');
        }
        payload = parsed;
      }
      const saved = await localApiJson<DeclarativeHooksConfigDto>('/api/hooks', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setHooksConfig({ hooks: saved?.hooks ?? {} });
      setHooksRawText(JSON.stringify({ hooks: saved?.hooks ?? {} }, null, 2));
      setHooksDirty(false);
      flashStatus('Saved lifecycle hooks (.harness/hooks.json).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save lifecycle hooks.');
    } finally {
      setHooksSaving(false);
    }
  };

  const totalHooksCount = HOOK_EVENTS_META.reduce((acc, ev) => acc + (hooksConfig.hooks[ev.id]?.length ?? 0), 0);

  // Scoped skills list (falls back to instructions?.skills before API responds)
  const displaySkills: ScopedSkillDto[] = scopedSkills
    ?? (instructions?.skills ?? []).map(sk => {
      const norm = sk.path.replace(/\\/g, '/');
      const scope: ScopedSkillDto['scope'] = norm.includes('.harness/skills/') ? 'workspace' : 'bundled';
      return {
        name: sk.name,
        description: sk.description,
        path: sk.path,
        scope,
        resources: [],
      };
    });

  const handlePreviewSkillResource = async (skName: string, relPath: string) => {
    setErrorMsg(null);
    setResourceLoading(true);
    try {
      const data = await localApiJson<SkillResourcePreviewDto>(
        `/api/skills/${encodeURIComponent(skName)}/resource?path=${encodeURIComponent(relPath)}`,
      );
      setResourcePreview(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to load resource "${relPath}".`);
    } finally {
      setResourceLoading(false);
    }
  };

  // Skills CRUD handlers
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
      await loadScopedSkills();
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
      await loadScopedSkills();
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
          <h1>Memories, Rules &amp; Extensions</h1>
          <p>Manage persistent memories, instructions, conditional rules, lifecycle hooks, scoped skills, and subagents.</p>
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
        <button type="button" className={`subtab ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>
          Conditional Rules ({rules.length})
        </button>
        <button type="button" className={`subtab ${tab === 'hooks' ? 'active' : ''}`} onClick={() => setTab('hooks')}>
          Lifecycle Hooks ({totalHooksCount})
        </button>
        <button type="button" className={`subtab ${tab === 'skills' ? 'active' : ''}`} onClick={() => setTab('skills')}>
          Skills &amp; Subagents ({displaySkills.length + subagents.length})
        </button>
      </div>

      <div className="page-scroll">
        <div className="page-inner">
          {errorMsg && <div className="alert-error">{errorMsg}</div>}

          {/* TAB: FACTS */}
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

          {/* TAB: PROGRESS */}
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

          {/* TAB: INSTRUCTIONS */}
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

          {/* TAB: CONDITIONAL RULES */}
          {tab === 'rules' && (
            <div className="stack-list">
              <div className="callout-info">
                <ShieldIcon size={16} />
                <div>
                  <strong>Conditional Workspace Rules (<code>.harness/rules/*.md</code>)</strong>
                  <p>
                    Author scoped Markdown rules with YAML frontmatter. <code>always_on</code> rules load on every turn,{' '}
                    <code>glob</code> rules activate automatically when matching files are touched, and{' '}
                    <code>model_decision</code> rules let the agent pull them in by description.
                  </p>
                </div>
                <div className="row-actions">
                  <button type="button" className="btn subtle" disabled={rulesLoading} onClick={() => void loadRules()}>
                    <RefreshIcon size={13} /> Refresh
                  </button>
                  <button type="button" className="btn primary" onClick={openNewRule}>
                    <PlusIcon size={13} /> New Rule
                  </button>
                </div>
              </div>

              {ruleEditorOpen && (
                <form className="panel-card form-stack" onSubmit={e => void handleSubmitRule(e)}>
                  <div className="panel-card-header">
                    <strong>{ruleIsNew ? 'Create Conditional Rule' : `Edit Rule: ${ruleName}.md`}</strong>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn subtle tiny"
                        onClick={() => {
                          if (!ruleRawMode) {
                            setRuleRawContent(buildRuleMarkdown(ruleActivation, ruleDesc, ruleGlobs, ruleBody));
                          }
                          setRuleRawMode(v => !v);
                        }}
                      >
                        {ruleRawMode ? 'Frontmatter Helper' : 'Edit Raw Markdown'}
                      </button>
                      <button type="button" className="btn subtle tiny" onClick={() => setRuleEditorOpen(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>

                  <div className="form-row-2">
                    <label className="field">
                      <span>Rule filename <em className="muted">(under <code>.harness/rules/</code>)</em></span>
                      <input
                        value={ruleName}
                        onChange={e => setRuleName(e.target.value)}
                        disabled={!ruleIsNew}
                        placeholder="e.g. typescript-style, sql-safety"
                        required
                      />
                    </label>
                    {!ruleRawMode && (
                      <label className="field">
                        <span>Activation mode</span>
                        <select
                          value={ruleActivation}
                          onChange={e => setRuleActivation(e.target.value as RuleActivation)}
                        >
                          <option value="always_on">always_on — Active on every turn</option>
                          <option value="glob">glob — Active when matching files are in context</option>
                          <option value="model_decision">model_decision — Agent loads when description matches</option>
                        </select>
                      </label>
                    )}
                  </div>

                  {!ruleRawMode ? (
                    <>
                      <div className={ruleActivation === 'glob' ? 'form-row-2' : ''}>
                        <label className="field">
                          <span>Description</span>
                          <input
                            value={ruleDesc}
                            onChange={e => setRuleDesc(e.target.value)}
                            placeholder="Short summary explaining when this rule applies"
                          />
                        </label>
                        {ruleActivation === 'glob' && (
                          <label className="field">
                            <span>Glob patterns <em className="muted">(comma-separated)</em></span>
                            <input
                              value={ruleGlobs}
                              onChange={e => setRuleGlobs(e.target.value)}
                              placeholder="src/**/*.ts, packages/**/*.tsx"
                              required={ruleActivation === 'glob'}
                            />
                          </label>
                        )}
                      </div>

                      <label className="field">
                        <span>Rule Markdown Body</span>
                        <textarea
                          className="mono-area"
                          rows={10}
                          value={ruleBody}
                          onChange={e => setRuleBody(e.target.value)}
                          required
                        />
                      </label>
                    </>
                  ) : (
                    <label className="field">
                      <span>Raw Markdown with YAML Frontmatter</span>
                      <textarea
                        className="mono-area"
                        rows={13}
                        value={ruleRawContent}
                        onChange={e => setRuleRawContent(e.target.value)}
                        required
                      />
                    </label>
                  )}

                  <div className="form-footer">
                    <span className="muted-tiny">
                      Saved to <code>.harness/rules/{ruleName.replace(/\.md$/i, '') || '<name>'}.md</code>
                    </span>
                    <button type="submit" className="btn primary" disabled={ruleBusy || !ruleName.trim()}>
                      {ruleBusy ? 'Saving…' : 'Save Rule'}
                    </button>
                  </div>
                </form>
              )}

              {rules.length === 0 ? (
                <div className="empty-card">
                  No conditional rules in <code>.harness/rules/</code> yet. Click <strong>New Rule</strong> above to add always-on, glob-scoped, or model-decision guidance.
                </div>
              ) : (
                <div className="stack-list">
                  {rules.map(rule => (
                    <div key={rule.name} className="rule-card">
                      <div className="rule-card-body">
                        <div className="connector-title-wrap">
                          <span className="rule-card-title">{rule.name}</span>
                          <span
                            className={`badge rule-activation-badge ${
                              rule.activation === 'always_on'
                                ? 'allow'
                                : rule.activation === 'glob'
                                  ? 'info'
                                  : 'warn'
                            }`}
                          >
                            {rule.activation}
                          </span>
                        </div>
                        {rule.description && <div className="card-desc">{rule.description}</div>}
                        {rule.globs.length > 0 && (
                          <div className="chip-row" style={{ marginTop: '4px' }}>
                            {rule.globs.map(g => (
                              <span key={g} className="badge mono">{g}</span>
                            ))}
                          </div>
                        )}
                        <div className="muted-tiny mono" style={{ marginTop: '4px' }}>{rule.filePath}</div>
                      </div>
                      <div className="rule-card-actions">
                        <button type="button" className="btn subtle tiny" onClick={() => openEditRule(rule)}>
                          <EditIcon size={12} /> Edit
                        </button>
                        {confirmDeleteRule === rule.name ? (
                          <>
                            <button
                              type="button"
                              className="btn danger tiny"
                              disabled={ruleBusy}
                              onClick={() => void handleDeleteRule(rule.name)}
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              className="btn subtle tiny"
                              onClick={() => setConfirmDeleteRule(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn danger-outline tiny"
                            title={`Delete rule ${rule.name}`}
                            onClick={() => setConfirmDeleteRule(rule.name)}
                          >
                            <TrashIcon size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB: LIFECYCLE HOOKS */}
          {tab === 'hooks' && (
            <div className="stack-list">
              <div className="callout-info">
                <TerminalIcon size={16} />
                <div>
                  <strong>Declarative Lifecycle Hooks (<code>.harness/hooks.json</code>)</strong>
                  <p>
                    Run workspace shell commands automatically across agent lifecycle events. Exit code non-zero on{' '}
                    <code>preTool</code> or <code>onStop</code> blocks the action and feeds stderr back to the agent.
                  </p>
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn subtle"
                    onClick={() => {
                      if (!hooksRawMode) setHooksRawText(JSON.stringify(hooksConfig, null, 2));
                      setHooksRawMode(v => !v);
                    }}
                  >
                    {hooksRawMode ? 'Visual Editor' : 'Raw JSON'}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={hooksSaving || hooksLoading}
                    onClick={() => void handleSaveHooks()}
                  >
                    {hooksSaving ? 'Saving…' : hooksDirty ? 'Save Hooks *' : 'Save Hooks'}
                  </button>
                </div>
              </div>

              {hooksRawMode ? (
                <div className="panel-card form-stack">
                  <div className="panel-card-header">
                    <strong>.harness/hooks.json</strong>
                    <span className="muted-tiny">Events: sessionStart, preTool, postTool, postEdit, preCompact, onStop</span>
                  </div>
                  <textarea
                    className="mono-area"
                    rows={16}
                    value={hooksRawText}
                    onChange={e => {
                      setHooksRawText(e.target.value);
                      setHooksDirty(true);
                    }}
                  />
                </div>
              ) : (
                <div className="stack-list">
                  {HOOK_EVENTS_META.map(ev => {
                    const list = hooksConfig.hooks[ev.id] ?? [];
                    return (
                      <div key={ev.id} className="panel-card hook-event-card form-stack">
                        <div className="panel-card-header">
                          <div>
                            <div className="connector-title-wrap">
                              <strong className="mono">{ev.label}</strong>
                              <span className="badge">{list.length} hook{list.length === 1 ? '' : 's'}</span>
                            </div>
                            <div className="muted-tiny">{ev.hint}</div>
                          </div>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            onClick={() => addHookEntry(ev.id)}
                          >
                            <PlusIcon size={12} /> Add Hook
                          </button>
                        </div>

                        {list.length === 0 ? (
                          <div className="muted-tiny" style={{ fontStyle: 'italic' }}>
                            No hooks configured for <code>{ev.label}</code>.
                          </div>
                        ) : (
                          <div className="stack-list">
                            {list.map((entry, idx) => (
                              <div key={`${ev.id}-${idx}`} className="hook-entry-row">
                                <div className="hook-entry-top">
                                  <label className="checkbox-row">
                                    <input
                                      type="checkbox"
                                      checked={entry.enabled !== false}
                                      onChange={e =>
                                        updateHookList(ev.id, prev =>
                                          prev.map((item, i) => (i === idx ? { ...item, enabled: e.target.checked } : item)),
                                        )
                                      }
                                    />
                                    <span className="muted-tiny">{entry.enabled !== false ? 'Enabled' : 'Disabled'}</span>
                                  </label>
                                  <input
                                    className="hook-id-input mono"
                                    value={entry.id}
                                    onChange={e =>
                                      updateHookList(ev.id, prev =>
                                        prev.map((item, i) => (i === idx ? { ...item, id: e.target.value } : item)),
                                      )
                                    }
                                    placeholder="hook-id"
                                    aria-label="Hook ID"
                                  />
                                  <button
                                    type="button"
                                    className="btn danger-outline tiny"
                                    title="Remove hook"
                                    onClick={() =>
                                      updateHookList(ev.id, prev => prev.filter((_, i) => i !== idx))
                                    }
                                  >
                                    <TrashIcon size={12} />
                                  </button>
                                </div>
                                <div className="hook-entry-fields">
                                  <label className="field">
                                    <span>Matcher <em className="muted">(tool/path glob or /regex/)</em></span>
                                    <input
                                      value={entry.matcher ?? ''}
                                      onChange={e =>
                                        updateHookList(ev.id, prev =>
                                          prev.map((item, i) => (i === idx ? { ...item, matcher: e.target.value } : item)),
                                        )
                                      }
                                      placeholder="* or workspace.bash or /\.ts$/"
                                    />
                                  </label>
                                  <label className="field">
                                    <span>Shell Command</span>
                                    <input
                                      className="mono"
                                      value={entry.command ?? ''}
                                      onChange={e =>
                                        updateHookList(ev.id, prev =>
                                          prev.map((item, i) => (i === idx ? { ...item, command: e.target.value } : item)),
                                        )
                                      }
                                      placeholder="e.g. npm run check"
                                    />
                                  </label>
                                  <label className="field">
                                    <span>Timeout (ms)</span>
                                    <input
                                      type="number"
                                      min={500}
                                      max={300000}
                                      value={entry.timeoutMs ?? 15000}
                                      onChange={e => {
                                        const n = Number(e.target.value);
                                        updateHookList(ev.id, prev =>
                                          prev.map((item, i) =>
                                            i === idx ? { ...item, timeoutMs: Number.isFinite(n) ? n : 15000 } : item,
                                          ),
                                        );
                                      }}
                                    />
                                  </label>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB: SKILLS & SUBAGENTS */}
          {tab === 'skills' && (
            <div className="stack-list">
              <div className="section-subhead">
                <span>Indexed Skills ({displaySkills.length})</span>
                <div className="row-actions">
                  <span className="muted-tiny">
                    Scopes: <code>workspace</code> · <code>user</code> · <code>bundled</code>
                  </span>
                  <button type="button" className="btn subtle tiny" onClick={() => void loadScopedSkills()}>
                    <RefreshIcon size={12} /> Refresh
                  </button>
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

              {resourcePreview && (
                <div className="panel-card form-stack">
                  <div className="panel-card-header">
                    <div className="connector-title-wrap">
                      <FileTextIcon size={14} />
                      <strong>{resourcePreview.skillName}</strong>
                      <code className="mono">{resourcePreview.path}</code>
                      <span className="badge mono">{resourcePreview.bytes} B</span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn subtle tiny"
                        onClick={() => {
                          void navigator.clipboard?.writeText(resourcePreview.content).then(() => {
                            setResourceCopied(true);
                            window.setTimeout(() => setResourceCopied(false), 1500);
                          });
                        }}
                      >
                        <CopyIcon size={12} /> {resourceCopied ? 'Copied' : 'Copy'}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label="Close resource preview"
                        onClick={() => setResourcePreview(null)}
                      >
                        <XIcon size={13} />
                      </button>
                    </div>
                  </div>
                  <HighlightedCode
                    code={resourcePreview.content}
                    language={inferLanguageFromPath(resourcePreview.path)}
                    showLineNumbers
                    maxHeight={360}
                  />
                </div>
              )}

              {displaySkills.length === 0 ? (
                <div className="empty-card">
                  No skills found in this project. Click <strong>New Skill</strong> above or add <code>SKILL.md</code> files under <code>.harness/skills/</code>.
                </div>
              ) : (
                <div className="card-grid">
                  {displaySkills.map(sk => {
                    const normPath = sk.path.replace(/\\/g, '/');
                    const isWorkspaceSkill =
                      sk.scope === 'workspace' || normPath.startsWith('.harness/skills/') || normPath.includes('/.harness/skills/');
                    const isExpanded = expandedResourcesSkill === sk.name;
                    return (
                      <div key={`${sk.scope}:${sk.name}`} className="panel-card">
                        <div className="panel-card-header">
                          <div className="connector-title-wrap">
                            <strong>{sk.name}</strong>
                            <span
                              className={`badge ${
                                sk.scope === 'workspace' ? 'allow' : sk.scope === 'user' ? 'info' : ''
                              }`}
                            >
                              {sk.scope}
                            </span>
                          </div>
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

                        {sk.resources.length > 0 && (
                          <div className="skill-resources-section">
                            <button
                              type="button"
                              className="collapse-header"
                              style={{ padding: '4px 0' }}
                              onClick={() => setExpandedResourcesSkill(isExpanded ? null : sk.name)}
                            >
                              <div className="connector-title-wrap">
                                {isExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                                <span className="muted-tiny">
                                  Bundled Resources ({sk.resources.length})
                                </span>
                              </div>
                            </button>
                            {isExpanded && (
                              <div className="skill-resources-list">
                                {sk.resources.map(resPath => {
                                  const isSelected =
                                    resourcePreview?.skillName === sk.name && resourcePreview?.path === resPath;
                                  return (
                                    <button
                                      key={resPath}
                                      type="button"
                                      className={`chip-btn mono ${isSelected ? 'active' : ''}`}
                                      disabled={resourceLoading}
                                      onClick={() => void handlePreviewSkillResource(sk.name, resPath)}
                                      title={`Preview ${resPath}`}
                                    >
                                      <FileTextIcon size={11} /> {resPath}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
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
