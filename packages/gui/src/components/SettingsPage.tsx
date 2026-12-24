import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, apiJson, formatCapabilityLabel, formatRelativeTime } from '../api';
import { startWavRecording, type ActiveRecording } from '../audio';
import type { AuthorizedViewDto } from '../grantbound-renderer';
import {
  THINKING_LEVEL_OPTIONS,
  type AllowlistRuleDto,
  type ApprovalMode,
  type ConfiguredModelDto,
  type DelegationDto,
  type PolicyCatalogEntryDto,
  type PolicyCategory,
  type PolicyDto,
  type ProviderKind,
  type ReceiptChainVerificationDto,
  type ReceiptDto,
  type ResourceDto,
  type SecretMetaDto,
  type SettingsTab,
  type StudioSettingsDto,
  type ThinkingLevel,
  type VarDto,
  type VoiceConfigDto,
  type VoiceEngineKind,
  type VoiceInstallProgressDto,
  type VoiceModelsSnapshotDto,
  type VoiceModelStatusDto,
} from '../types';
import { AllowlistEditor } from './AllowlistEditor';
import {
  ActivityIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EditIcon,
  InfoIcon,
  KeyIcon,
  MicIcon,
  MoonIcon,
  PlusIcon,
  RefreshIcon,
  SettingsIcon,
  ShieldIcon,
  SunIcon,
  TerminalIcon,
  TrashIcon,
  UndoIcon,
  XIcon,
} from './Icons';

export type ExtendedApprovalMode = 'ask' | 'allowlist' | 'plan' | 'explore' | 'debug' | 'turbo' | 'autonomous';
export type ThemePreference = 'system' | 'dark' | 'light';
export type LayoutModePreference = 'engineering' | 'knowledge';

interface ExtendedModeMeta {
  id: ExtendedApprovalMode;
  label: string;
  shortLabel: string;
  roleTag: string;
  tagline: string;
  description: string;
  guardrailNote: string;
  tone: 'neutral' | 'info' | 'warn' | 'danger';
}

const ALL_APPROVAL_MODES: ExtendedModeMeta[] = [
  {
    id: 'ask',
    label: 'Ask every time',
    shortLabel: 'Ask',
    roleTag: 'Safest',
    tagline: 'Confirm every write, edit, command, and subagent',
    description:
      'Read-only tools run freely. Every file edit, file creation, shell command, and subagent call pauses for your explicit approval—even if it matches an allowlist rule.',
    guardrailNote: 'Strictest interactive mode (Grantbound policy priority 28).',
    tone: 'neutral',
  },
  {
    id: 'allowlist',
    label: 'Allowlist',
    shortLabel: 'Allowlist',
    roleTag: 'Recommended',
    tagline: 'Auto-run trusted rules, ask for everything else',
    description:
      'Actions matching your Allowlist rules (such as specific tools, command prefixes like "npm test", or paths like "src/") run automatically. Everything else asks for confirmation.',
    guardrailNote: 'Allowlist rules (priority 25–26) override default prompts (priority 22).',
    tone: 'info',
  },
  {
    id: 'plan',
    label: 'Plan first',
    shortLabel: 'Plan',
    roleTag: 'Review gate',
    tagline: 'Draft an inspectable implementation plan before mutating files',
    description:
      'Agent inspects the codebase and drafts a structured plan with inline comments. Mutating writes and shell commands stay gated until you approve the plan.',
    guardrailNote: 'Plan approval gate enforced before execution (Grantbound policy).',
    tone: 'info',
  },
  {
    id: 'explore',
    label: 'Explore (read-only)',
    shortLabel: 'Explore',
    roleTag: 'Read-only',
    tagline: 'Strict read-only codebase exploration & Q&A',
    description:
      'Permits reading files, searching symbols, and inspecting git status/diffs while hard-blocking all file edits, writes, and shell mutations.',
    guardrailNote: 'Mutating capabilities denied by default at policy evaluation time.',
    tone: 'neutral',
  },
  {
    id: 'debug',
    label: 'Debug',
    shortLabel: 'Debug',
    roleTag: 'Diagnostics',
    tagline: 'Fast diagnostic inspection with guarded file edits',
    description:
      'Optimized for reproducing bugs, inspecting logs, running tests, and analyzing stack traces while still requiring confirmation before modifying project files.',
    guardrailNote: 'Priority-50 untrusted-input guardrails remain strictly enforced.',
    tone: 'info',
  },
  {
    id: 'turbo',
    label: 'Turbo',
    shortLabel: 'Turbo',
    roleTag: 'Fast',
    tagline: 'Run all granted tools without prompts',
    description:
      'Auto-approves all granted workspace, shell, subagent, and MCP tools in this chat — including after benign external web or tool output.',
    guardrailNote: 'Only detected prompt injection escalates to human review (priority 55).',
    tone: 'warn',
  },
  {
    id: 'autonomous',
    label: 'Autonomous',
    shortLabel: 'Autonomous',
    roleTag: 'Full auto',
    tagline: 'Run all granted capabilities without prompts',
    description:
      'Runs every capability already authorized for this agent in this chat — including workspace, shell, subagents, and MCP tools — without per-call confirmation prompts. Unauthorized capabilities remain denied by default.',
    guardrailNote: 'Only detected prompt injection escalates to human review (priority 55).',
    tone: 'danger',
  },
];

interface EngineKnobsDto {
  tokenBudget?: number;
  toolDeferralThreshold?: number;
  maxToolCallsPerTurn?: number;
  allowNetwork?: boolean;
  rlimits?: { cpuSeconds?: number; maxFiles?: number };
  blockedBashPatterns?: string[];
}

interface WorkspaceTrustDto {
  workspace: string;
  trusted: boolean;
  trustedWorkspaces: string[];
}

interface DaemonStatusDto {
  platform: string;
  manager: 'launchd' | 'systemd' | 'unsupported';
  supported: boolean;
  installed: boolean;
  running: boolean;
  unitPath: string;
  template: string;
  installHint: string;
  uninstallHint: string;
}

interface RemotePairingDto {
  url: string;
  host: string;
  port: number;
  loopbackOnly: boolean;
  lanAddresses: string[];
  lanUrls: string[];
  authRequired: boolean;
  tokenHint: { configured: boolean; hint: string | null; length: number };
}

interface WorkspaceUsageDto {
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  estimatedUsd: number;
}

interface DotenvImportResultDto {
  imported: Array<{ name: string; scope: string; hint: string; allow: string[] }>;
  skipped: Array<{ name: string; reason: string }>;
}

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

function readStoredThemePref(fallback: 'dark' | 'light' | 'system'): ThemePreference {
  try {
    const raw = window.localStorage.getItem('grantbound.theme');
    if (raw === 'system' || raw === 'dark' || raw === 'light') return raw;
  } catch {
    // ignore storage failures
  }
  return fallback;
}

function readStoredLayoutMode(fallback?: LayoutModePreference): LayoutModePreference {
  if (fallback === 'engineering' || fallback === 'knowledge') return fallback;
  try {
    const raw = window.localStorage.getItem('grantbound.layoutMode');
    if (raw === 'engineering' || raw === 'knowledge') return raw;
  } catch {
    // ignore storage failures
  }
  return 'engineering';
}

function resolveSystemTheme(): 'dark' | 'light' {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export interface SettingsUpdatePatch {
  provider?: ProviderKind;
  model?: string;
  baseUrl?: string;
  cliPath?: string;
  apiKey?: string;
  defaultModelId?: string;
  reasoningEffort?: string;
  maxOutputTokens?: number | null;
  contextWindow?: number | null;
  maxTurns?: number | null;
  postEditCommand?: string;
  verifyOnStopCommand?: string;
  approvalMode?: ApprovalMode;
  osSandbox?: 'auto' | 'strict' | 'off';
  theme?: 'dark' | 'light';
  voice?: VoiceConfigDto;
  tokenBudget?: number | null;
  toolDeferralThreshold?: number | null;
  maxToolCallsPerTurn?: number | null;
  allowNetwork?: boolean;
  rlimits?: { cpuSeconds?: number; maxFiles?: number } | null;
  blockedBashPatterns?: string[] | null;
}

export interface ModelProfileUpsertPayload {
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
}

type ProviderTileId = 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'ollama' | 'claude-cli' | 'codex-cli';

interface ProviderTileDef {
  id: ProviderTileId;
  provider: ProviderKind;
  group: 'api' | 'cli';
  label: string;
  subtitle: string;
  defaultBaseUrl: string;
  defaultModel: string;
  needsApiKey: boolean;
  apiKeyPlaceholder?: string;
  baseUrlPlaceholder?: string;
}

const PROVIDER_TILES: ProviderTileDef[] = [
  {
    id: 'anthropic',
    provider: 'anthropic',
    group: 'api',
    label: 'Anthropic',
    subtitle: 'Claude API key',
    defaultBaseUrl: '',
    defaultModel: 'claude-opus-5-5',
    needsApiKey: true,
    apiKeyPlaceholder: 'sk-ant-...',
    baseUrlPlaceholder: 'https://api.anthropic.com (optional)',
  },
  {
    id: 'openai',
    provider: 'openai',
    group: 'api',
    label: 'OpenAI / Custom',
    subtitle: 'OpenAI or compatible URL',
    defaultBaseUrl: '',
    defaultModel: 'gpt-6.2-sol',
    needsApiKey: true,
    apiKeyPlaceholder: 'sk-...',
    baseUrlPlaceholder: 'https://api.openai.com/v1 (leave blank for OpenAI)',
  },
  {
    id: 'gemini',
    provider: 'openai',
    group: 'api',
    label: 'Google Gemini',
    subtitle: 'Gemini OpenAI-compatible API',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-3.1-pro-preview',
    needsApiKey: true,
    apiKeyPlaceholder: 'AIza...',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  {
    id: 'openrouter',
    provider: 'openai',
    group: 'api',
    label: 'OpenRouter',
    subtitle: 'Multi-provider gateway',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    needsApiKey: true,
    apiKeyPlaceholder: 'sk-or-...',
    baseUrlPlaceholder: 'https://openrouter.ai/api/v1',
  },
  {
    id: 'ollama',
    provider: 'openai',
    group: 'api',
    label: 'Local Ollama',
    subtitle: 'On-device · no API key',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3-coder',
    needsApiKey: false,
    apiKeyPlaceholder: 'Optional for local servers',
    baseUrlPlaceholder: 'http://127.0.0.1:11434/v1',
  },
  {
    id: 'claude-cli',
    provider: 'claude-cli',
    group: 'cli',
    label: 'Claude Code CLI',
    subtitle: 'Local `claude` subscription',
    defaultBaseUrl: '',
    defaultModel: 'opus',
    needsApiKey: false,
  },
  {
    id: 'codex-cli',
    provider: 'codex-cli',
    group: 'cli',
    label: 'Codex CLI',
    subtitle: 'Local `codex` subscription',
    defaultBaseUrl: '',
    defaultModel: 'gpt-6.2-sol',
    needsApiKey: false,
  },
];

function inferProviderTile(provider: ProviderKind, baseUrl: string): ProviderTileId {
  if (provider === 'anthropic') return 'anthropic';
  if (provider === 'claude-cli') return 'claude-cli';
  if (provider === 'codex-cli') return 'codex-cli';
  const url = baseUrl.trim().toLowerCase();
  if (url.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (url.includes('openrouter.ai')) return 'openrouter';
  if (url.includes('11434') || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(url)) return 'ollama';
  return 'openai';
}

interface SettingsPageProps {
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
  theme: 'dark' | 'light' | 'system';
  onChangeTheme: (theme: 'dark' | 'light') => void;
  onChangeThemePreference?: (theme: ThemePreference) => void;
  layoutMode?: LayoutModePreference;
  onChangeLayoutMode?: (mode: LayoutModePreference) => void;
  settings: StudioSettingsDto | null;
  activeSessionId: string | null;
  coderView: AuthorizedViewDto | null;
  allowlistRules: AllowlistRuleDto[];
  policies: PolicyDto[];
  policyCatalog: PolicyCatalogEntryDto[];
  delegations: DelegationDto[];
  resources: ResourceDto[];
  receipts: ReceiptDto[];
  receiptsTotal?: number;
  receiptsHasMore?: boolean;
  secrets: SecretMetaDto[];
  vars: VarDto[];
  onUpdateSettings: (patch: SettingsUpdatePatch) => Promise<void>;
  onSaveModelProfile?: (payload: ModelProfileUpsertPayload) => Promise<void>;
  onDeleteModelProfile?: (id: string) => Promise<void>;
  onSetDefaultModelProfile?: (id: string) => Promise<void>;
  onRefreshSettings: () => Promise<void>;
  onCreateAllowlistRule: Parameters<typeof AllowlistEditor>[0]['onCreateRule'];
  onUpdateAllowlistRule: Parameters<typeof AllowlistEditor>[0]['onUpdateRule'];
  onDeleteAllowlistRule: Parameters<typeof AllowlistEditor>[0]['onDeleteRule'];
  onSaveSecret: (payload: { name: string; value: string; scope: 'workspace' | 'global'; allow: string[] }) => Promise<void>;
  onUpdateSecretTargets?: (name: string, allow: string[], scope: 'workspace' | 'global') => Promise<void>;
  onDeleteSecret: (name: string, scope: 'workspace' | 'global') => Promise<void>;
  onSaveVar: (payload: { name: string; value: string; scope: 'workspace' | 'global' }) => Promise<void>;
  onDeleteVar: (name: string, scope: 'workspace' | 'global') => Promise<void>;
  onReverseReceipt: (id: string) => Promise<void>;
  onLoadMoreReceipts?: () => Promise<void>;
  onVerifyReceipts?: () => Promise<ReceiptChainVerificationDto>;
  onAddPolicy: (policy: PolicyDto, persist: boolean) => Promise<void>;
  onRemovePolicy: (id: string) => Promise<void>;
  onRestorePolicy: (id: string) => Promise<void>;
  onRestoreDefaultPolicies: () => Promise<number>;
  onRevokeDelegation: (id: string) => Promise<void>;
}

function isGgmlWhisperBinary(binaryPath: string): boolean {
  return /(^|[\\/])(whisper-cli|whisper|main)(\.exe)?$/i.test(binaryPath.trim());
}

interface ModelPreset {
  id: string;
  hint: string;
}

const MODEL_PRESETS_BY_TILE: Record<ProviderTileId, ModelPreset[]> = {
  anthropic: [
    { id: 'claude-opus-5-5', hint: 'Claude Opus 5.5 — Recommended for agentic coding & knowledge work (1M ctx)' },
    { id: 'claude-fable-5-2', hint: 'Claude Fable 5.2 — Flagship for demanding reasoning & long-horizon tasks (1M ctx)' },
    { id: 'claude-sonnet-5-5', hint: 'Claude Sonnet 5.5 — Best balance of speed and intelligence (1M ctx)' },
    { id: 'claude-haiku-5-5', hint: 'Claude Haiku 5.5 — Fastest for high-volume, latency-sensitive tasks (1M ctx)' },
  ],
  openai: [
    { id: 'gpt-6.3-astra', hint: 'GPT-6.3 Astra — Flagship for complex reasoning & coding (1.05M ctx)' },
    { id: 'gpt-6.2-sol', hint: 'GPT-6.2 Sol — Everyday coding & agents at scale (1.05M ctx)' },
    { id: 'gpt-6.1-terra', hint: 'GPT-6.1 Terra — Fast, efficient visual reasoning & writing (1.05M ctx)' },
    { id: 'gpt-6-luna', hint: 'GPT-6 Luna — Most efficient for focused, high-volume tasks (1.05M ctx)' },
  ],
  gemini: [
    { id: 'gemini-3.1-pro-preview', hint: 'Gemini 3.1 Pro — Native thought_signature support for deep coding & reasoning' },
    { id: 'gemini-2.5-pro', hint: 'Gemini 2.5 Pro — Strong all-around coding and long-context model' },
    { id: 'gemini-2.5-flash', hint: 'Gemini 2.5 Flash — Fast, low-latency everyday coding' },
  ],
  openrouter: [
    { id: 'anthropic/claude-sonnet-4', hint: 'Claude Sonnet 4 via OpenRouter — Balanced coding & tool calling' },
    { id: 'openai/gpt-4.1', hint: 'OpenAI GPT-4.1 via OpenRouter — Reliable multi-file edits' },
    { id: 'google/gemini-2.5-pro', hint: 'Gemini 2.5 Pro via OpenRouter — Large context window' },
  ],
  ollama: [
    { id: 'qwen3-coder', hint: 'Qwen3 Coder — Local open-weights coding model via Ollama' },
    { id: 'deepseek-r1', hint: 'DeepSeek R1 — Local reasoning model via Ollama' },
    { id: 'llama3.3', hint: 'Llama 3.3 — General local coding & chat via Ollama' },
  ],
  'claude-cli': [
    { id: 'opus', hint: 'Recommended coding default (resolves to Claude Opus 5.5)' },
    { id: 'fable', hint: 'Hardest & longest-running tasks (resolves to Claude Fable 5.2)' },
    { id: 'sonnet', hint: 'Lighter, well-scoped tasks (resolves to Claude Sonnet 5.5)' },
    { id: 'haiku', hint: 'Fast & efficient simple tasks (resolves to Claude Haiku 5.5)' },
    { id: 'opusplan', hint: 'Uses Opus during planning, switches to Sonnet for execution' },
  ],
  'codex-cli': [
    { id: 'gpt-6.3-astra', hint: 'GPT-6.3 Astra — Flagship for hardest end-to-end coding & debugging' },
    { id: 'gpt-6.2-sol', hint: 'GPT-6.2 Sol — Everyday coding default (500K ctx)' },
    { id: 'gpt-6.1-terra', hint: 'GPT-6.1 Terra — Fast, efficient coding & visual tasks' },
    { id: 'gpt-6-luna', hint: 'GPT-6 Luna — Most efficient for focused, high-volume coding' },
  ],
};

interface VoicePreset {
  id: string;
  label: string;
  badge: string;
  description: string;
  config: VoiceConfigDto;
}

const VOICE_PRESETS: VoicePreset[] = [
  {
    id: 'parakeet-http',
    label: 'NVIDIA Parakeet (Local HTTP)',
    badge: 'Parakeet',
    description: 'Speaches, mlx-audio, or NVIDIA NIM OpenAI-compatible local server.',
    config: {
      engine: 'local-http',
      preset: 'parakeet-http',
      endpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
      model: 'nvidia/parakeet-tdt-0.6b-v2',
    },
  },
  {
    id: 'cohere-http',
    label: 'Cohere Transcribe (Local HTTP)',
    badge: 'Cohere',
    description: 'Local Cohere ASR / OpenAI-compatible transcription server.',
    config: {
      engine: 'local-http',
      preset: 'cohere-http',
      endpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
      model: 'cohere-transcribe',
    },
  },
  {
    id: 'whisper-http',
    label: 'Whisper.cpp / Faster-Whisper Server',
    badge: 'Whisper',
    description: 'Local whisper-server (/inference) or faster-whisper-server.',
    config: {
      engine: 'local-http',
      preset: 'whisper-http',
      endpoint: 'http://127.0.0.1:8080/inference',
      model: 'whisper-1',
    },
  },
  {
    id: 'parakeet-mlx',
    label: 'Parakeet MLX (Local CLI)',
    badge: 'Apple Silicon',
    description: 'Runs `parakeet-mlx` directly on-device with no server process.',
    config: {
      engine: 'local-cli',
      preset: 'parakeet-mlx',
      binaryPath: 'parakeet-mlx',
      model: 'mlx-community/parakeet-tdt-0.6b-v2',
    },
  },
  {
    id: 'whisper-cli',
    label: 'Whisper CLI (whisper.cpp / mlx_whisper)',
    badge: 'Local CLI',
    description: 'Runs `whisper-cli` or `mlx_whisper` directly on recorded 16 kHz WAV.',
    config: {
      engine: 'local-cli',
      preset: 'whisper-cli',
      binaryPath: 'whisper-cli',
      modelPath: '',
    },
  },
  {
    id: 'browser',
    label: 'Browser Speech Recognition',
    badge: 'Zero setup',
    description: 'Uses built-in browser dictation without running a local speech server.',
    config: {
      engine: 'browser',
      preset: 'browser',
    },
  },
];

export function SettingsPage({
  activeTab,
  onSelectTab,
  theme,
  onChangeTheme,
  onChangeThemePreference,
  layoutMode,
  onChangeLayoutMode,
  settings,
  activeSessionId,
  coderView,
  allowlistRules,
  policies,
  policyCatalog,
  delegations,
  resources,
  receipts,
  receiptsTotal,
  receiptsHasMore = false,
  secrets,
  vars,
  onUpdateSettings,
  onSaveModelProfile,
  onDeleteModelProfile,
  onSetDefaultModelProfile,
  onRefreshSettings,
  onCreateAllowlistRule,
  onUpdateAllowlistRule,
  onDeleteAllowlistRule,
  onSaveSecret,
  onUpdateSecretTargets,
  onDeleteSecret,
  onSaveVar,
  onDeleteVar,
  onReverseReceipt,
  onLoadMoreReceipts,
  onVerifyReceipts,
  onAddPolicy,
  onRemovePolicy,
  onRestorePolicy,
  onRestoreDefaultPolicies,
  onRevokeDelegation,
}: SettingsPageProps) {
  // General & Models form state (multi-model profile editor)
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [isAddingNewModel, setIsAddingNewModel] = useState(false);
  const [modelLabelInput, setModelLabelInput] = useState('');
  const [modelDefaultThinking, setModelDefaultThinking] = useState<ThinkingLevel>('default');
  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [provider, setProvider] = useState<ProviderKind>('anthropic');
  const [selectedTile, setSelectedTile] = useState<ProviderTileId>('anthropic');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [showCustomBaseUrl, setShowCustomBaseUrl] = useState(false);
  const [cliPath, setCliPath] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [defaultMode, setDefaultMode] = useState<ExtendedApprovalMode>('ask');
  const [osSandbox, setOsSandbox] = useState<'auto' | 'strict' | 'off'>('auto');
  const [reasoningEffort, setReasoningEffort] = useState('');
  const [maxOutputTokens, setMaxOutputTokens] = useState('');
  const [contextWindow, setContextWindow] = useState('');
  const [maxTurns, setMaxTurns] = useState('');
  const [postEditCommand, setPostEditCommand] = useState('');
  const [verifyOnStopCommand, setVerifyOnStopCommand] = useState('');

  // Wave 3 Engine & Sandbox Knobs
  const [tokenBudget, setTokenBudget] = useState('');
  const [toolDeferralThreshold, setToolDeferralThreshold] = useState('');
  const [maxToolCallsPerTurn, setMaxToolCallsPerTurn] = useState('');
  const [allowNetwork, setAllowNetwork] = useState(false);
  const [rlimitCpuSeconds, setRlimitCpuSeconds] = useState('');
  const [rlimitMaxFiles, setRlimitMaxFiles] = useState('');
  const [blockedBashPatterns, setBlockedBashPatterns] = useState<string[]>([]);
  const [newBlockedPattern, setNewBlockedPattern] = useState('');

  // Appearance & Adaptive Layout preferences
  const [themePref, setThemePref] = useState<ThemePreference>(() => readStoredThemePref(theme));
  const [layoutModeState, setLayoutModeState] = useState<LayoutModePreference>(() => readStoredLayoutMode(layoutMode));

  // Workspace Trust, Background Daemon, Remote Pairing & Usage summary
  const [trustInfo, setTrustInfo] = useState<WorkspaceTrustDto | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const [showTrustedList, setShowTrustedList] = useState(false);
  const [daemonStatus, setDaemonStatus] = useState<DaemonStatusDto | null>(null);
  const [showDaemonTemplate, setShowDaemonTemplate] = useState(false);
  const [remotePairing, setRemotePairing] = useState<RemotePairingDto | null>(null);
  const [usageSummary, setUsageSummary] = useState<WorkspaceUsageDto | null>(null);
  const [envPanelsLoading, setEnvPanelsLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [showEngineTuning, setShowEngineTuning] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const diagnosticsAutoExpandedRef = useRef(false);
  const [generalDirty, setGeneralDirty] = useState(false);
  const [savingGeneral, setSavingGeneral] = useState(false);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [modelTesting, setModelTesting] = useState(false);
  const [modelTestResult, setModelTestResult] = useState<{
    ok: boolean;
    provider: string;
    model: string;
    latencyMs?: number;
    replyPreview?: string;
    error?: string;
  } | null>(null);

  // Voice & Dictation form state
  const [voiceEngine, setVoiceEngine] = useState<VoiceEngineKind>('local-http');
  const [voicePreset, setVoicePreset] = useState('parakeet-http');
  const [voiceEndpoint, setVoiceEndpoint] = useState('http://127.0.0.1:8000/v1/audio/transcriptions');
  const [voiceModel, setVoiceModel] = useState('nvidia/parakeet-tdt-0.6b-v2');
  const [voiceBinary, setVoiceBinary] = useState('parakeet-mlx');
  const [voiceModelPath, setVoiceModelPath] = useState('');
  const [voiceCommand, setVoiceCommand] = useState('');
  const [voiceLanguage, setVoiceLanguage] = useState('auto');
  const [voiceApiKeySecret, setVoiceApiKeySecret] = useState('');
  const [voiceAutoSend, setVoiceAutoSend] = useState(false);
  const [voiceAllowRemote, setVoiceAllowRemote] = useState(false);
  const [voiceTestState, setVoiceTestState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [voiceTestResult, setVoiceTestResult] = useState<string | null>(null);
  const testRecorderRef = useRef<ActiveRecording | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Separate dirty-tracking refs for Form 1 (model), Form 2 (defaults), and Voice so saving one form never wipes another
  const modelDirtyRef = useRef(false);
  const defaultsDirtyRef = useRef(false);
  const voiceDirtyRef = useRef(false);
  const lastWorkspaceRef = useRef<string | undefined>(undefined);

  const markGeneralDirty = () => {
    modelDirtyRef.current = true;
    setGeneralDirty(true);
  };

  const markDefaultsDirty = () => {
    defaultsDirtyRef.current = true;
  };

  // 1-Click Local Voice Model catalog & download progress
  const [voiceModels, setVoiceModels] = useState<VoiceModelStatusDto[]>([]);
  const [voiceJob, setVoiceJob] = useState<VoiceInstallProgressDto | null>(null);
  const [busyVoiceModelId, setBusyVoiceModelId] = useState<string | null>(null);
  const lastCompletedJobRef = useRef<string | null>(null);

  // Collapsible AuthorizedView inside Permissions tab
  const [showCapabilities, setShowCapabilities] = useState(false);
  const [switchingModeId, setSwitchingModeId] = useState<ExtendedApprovalMode | null>(null);

  // Secrets & Vars form state (+ bulk .env import)
  const [secName, setSecName] = useState('');
  const [secValue, setSecValue] = useState('');
  const [secScope, setSecScope] = useState<'workspace' | 'global'>('workspace');
  const [secAllow, setSecAllow] = useState('workspace.bash');
  const [showDotenvImport, setShowDotenvImport] = useState(false);
  const [dotenvText, setDotenvText] = useState('');
  const [dotenvScope, setDotenvScope] = useState<'workspace' | 'global'>('workspace');
  const [dotenvAllow, setDotenvAllow] = useState('workspace.bash');
  const [dotenvBusy, setDotenvBusy] = useState(false);
  const [dotenvResult, setDotenvResult] = useState<DotenvImportResultDto | null>(null);
  const [editingSecretKey, setEditingSecretKey] = useState<string | null>(null);
  const [editingSecretAllow, setEditingSecretAllow] = useState('');
  const [confirmDeleteSecretKey, setConfirmDeleteSecretKey] = useState<string | null>(null);
  const [confirmDeleteVarKey, setConfirmDeleteVarKey] = useState<string | null>(null);
  const [varName, setVarName] = useState('');
  const [varValue, setVarValue] = useState('');
  const [varScope, setVarScope] = useState<'workspace' | 'global'>('workspace');

  // Receipt filter, chain verify, pagination & undo lock
  const [receiptQuery, setReceiptQuery] = useState('');
  const [chainVerifyResult, setChainVerifyResult] = useState<ReceiptChainVerificationDto | null>(null);
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [loadingMoreReceipts, setLoadingMoreReceipts] = useState(false);
  const [undoingReceiptId, setUndoingReceiptId] = useState<string | null>(null);

  // Policies catalog filter, custom policy form & resources filter state
  const [policyQuery, setPolicyQuery] = useState('');
  const [policyStatusFilter, setPolicyStatusFilter] = useState<'all' | 'active' | 'removed'>('all');
  const [policyCategoryFilter, setPolicyCategoryFilter] = useState<'all' | PolicyCategory>('all');
  const [busyPolicyId, setBusyPolicyId] = useState<string | null>(null);
  const [showAddPolicyForm, setShowAddPolicyForm] = useState(false);
  const [newPolId, setNewPolId] = useState('');
  const [newPolEffect, setNewPolEffect] = useState<'allow' | 'deny'>('deny');
  const [newPolPrincipalMode, setNewPolPrincipalMode] = useState<'agent:coder' | 'type:agent' | '__custom__'>('agent:coder');
  const [newPolPrincipal, setNewPolPrincipal] = useState('agent:coder');
  const [newPolOperations, setNewPolOperations] = useState('execute');
  const [newPolResourceId, setNewPolResourceId] = useState('workspace.bash');
  const [newPolPriority, setNewPolPriority] = useState('35');
  const [newPolPersist, setNewPolPersist] = useState(true);
  const [resourceQuery, setResourceQuery] = useState('');
  const [resourceSensitivityFilter, setResourceSensitivityFilter] = useState<string>('all');
  const [showAllResources, setShowAllResources] = useState(false);

  const configuredModels: ConfiguredModelDto[] = settings?.models ?? [];
  const savedProfiles = configuredModels.filter(m => m.source === 'profile');

  const loadProfileIntoForm = useCallback((profile: ConfiguredModelDto) => {
    setEditingModelId(profile.source === 'profile' ? profile.id : null);
    setIsAddingNewModel(false);
    setModelLabelInput(profile.source === 'profile' ? profile.label : '');
    setModelDefaultThinking(profile.defaultThinking ?? 'default');
    const nextProvider = profile.provider ?? 'anthropic';
    const nextBaseUrl = profile.baseUrl ?? '';
    setProvider(nextProvider);
    setSelectedTile(inferProviderTile(nextProvider, nextBaseUrl));
    setModel(profile.model ?? '');
    setBaseUrl(nextBaseUrl);
    setShowCustomBaseUrl(Boolean(nextBaseUrl && nextProvider === 'anthropic'));
    setCliPath(profile.cliPath ?? '');
    setApiKey('');
    setModelTestResult(null);
    modelDirtyRef.current = false;
    setGeneralDirty(false);
  }, []);

  const startNewModelProfile = () => {
    setEditingModelId(null);
    setIsAddingNewModel(true);
    setModelLabelInput('');
    setModelDefaultThinking('default');
    setProvider('openai');
    setSelectedTile('openai');
    setModel('gpt-6.2-sol');
    setBaseUrl('');
    setShowCustomBaseUrl(false);
    setCliPath('');
    setApiKey('');
    setModelTestResult(null);
    modelDirtyRef.current = true;
    setGeneralDirty(true);
  };

  useEffect(() => {
    if (!settings) return;
    if (lastWorkspaceRef.current !== settings.workspace) {
      lastWorkspaceRef.current = settings.workspace;
      modelDirtyRef.current = false;
      defaultsDirtyRef.current = false;
      setGeneralDirty(false);
      voiceDirtyRef.current = false;
      diagnosticsAutoExpandedRef.current = false;
    }
    if (!diagnosticsAutoExpandedRef.current && settings.doctor.warnings.length > 0) {
      diagnosticsAutoExpandedRef.current = true;
      setShowDiagnostics(true);
    }
    if (!modelDirtyRef.current && !isAddingNewModel) {
      const profiles = settings.models ?? [];
      const targetProfile =
        (editingModelId ? profiles.find(m => m.id === editingModelId) : undefined)
        ?? profiles.find(m => m.isDefault)
        ?? profiles[0];
      if (targetProfile && targetProfile.source === 'profile') {
        setEditingModelId(targetProfile.id);
        setModelLabelInput(targetProfile.label);
        setModelDefaultThinking(targetProfile.defaultThinking ?? 'default');
        const nextProvider = targetProfile.provider;
        const nextBaseUrl = targetProfile.baseUrl ?? '';
        setProvider(nextProvider);
        setSelectedTile(inferProviderTile(nextProvider, nextBaseUrl));
        setModel(targetProfile.model ?? '');
        setBaseUrl(nextBaseUrl);
        setShowCustomBaseUrl(Boolean(nextBaseUrl && nextProvider === 'anthropic'));
        setCliPath(targetProfile.cliPath ?? '');
      } else {
        setEditingModelId(null);
        setModelLabelInput('');
        setModelDefaultThinking((settings.config.reasoningEffort as ThinkingLevel | undefined) || 'default');
        const nextProvider = settings.config.provider ?? 'anthropic';
        const nextBaseUrl = settings.config.baseUrl ?? '';
        setProvider(nextProvider);
        setSelectedTile(inferProviderTile(nextProvider, nextBaseUrl));
        setModel(settings.config.model ?? '');
        setBaseUrl(nextBaseUrl);
        setShowCustomBaseUrl(Boolean(nextBaseUrl && nextProvider === 'anthropic'));
        setCliPath(settings.config.cliPath ?? '');
      }
    }
    if (!defaultsDirtyRef.current) {
      setDefaultMode((settings.defaultMode ?? settings.config.approvalMode ?? 'ask') as ExtendedApprovalMode);
      setOsSandbox(settings.effectiveOsSandbox ?? settings.config.osSandbox ?? 'auto');
      setReasoningEffort(settings.config.reasoningEffort ?? '');
      setMaxOutputTokens(settings.config.maxOutputTokens ? String(settings.config.maxOutputTokens) : '');
      setContextWindow(settings.config.contextWindow ? String(settings.config.contextWindow) : '');
      setMaxTurns(settings.config.maxTurns !== undefined ? String(settings.config.maxTurns) : '');
      setPostEditCommand(settings.config.postEditCommand ?? '');
      setVerifyOnStopCommand(settings.config.verifyOnStopCommand ?? '');
      const extended = settings as StudioSettingsDto & {
        engineKnobs?: EngineKnobsDto;
        config: StudioSettingsDto['config'] & EngineKnobsDto;
      };
      const knobs = extended.engineKnobs ?? extended.config;
      setTokenBudget(knobs?.tokenBudget !== undefined ? String(knobs.tokenBudget) : '');
      setToolDeferralThreshold(knobs?.toolDeferralThreshold !== undefined ? String(knobs.toolDeferralThreshold) : '');
      setMaxToolCallsPerTurn(knobs?.maxToolCallsPerTurn !== undefined ? String(knobs.maxToolCallsPerTurn) : '');
      setAllowNetwork(Boolean(knobs?.allowNetwork));
      setRlimitCpuSeconds(knobs?.rlimits?.cpuSeconds !== undefined ? String(knobs.rlimits.cpuSeconds) : '');
      setRlimitMaxFiles(knobs?.rlimits?.maxFiles !== undefined ? String(knobs.rlimits.maxFiles) : '');
      setBlockedBashPatterns(Array.isArray(knobs?.blockedBashPatterns) ? knobs.blockedBashPatterns : []);
    }

    const v = settings.config.voice;
    if (v && !voiceDirtyRef.current) {
      setVoiceEngine(v.engine ?? 'local-http');
      setVoicePreset(v.preset ?? '');
      setVoiceEndpoint(v.endpoint ?? '');
      setVoiceModel(v.model ?? '');
      setVoiceBinary(v.binaryPath ?? '');
      setVoiceModelPath(v.modelPath ?? '');
      setVoiceCommand(v.commandTemplate ?? '');
      setVoiceLanguage(v.language ?? 'auto');
      setVoiceApiKeySecret(v.apiKeySecret ?? '');
      setVoiceAutoSend(Boolean(v.autoSend));
      setVoiceAllowRemote(Boolean(v.allowRemoteEndpoint));
    }
  }, [settings, editingModelId, isAddingNewModel]);

  useEffect(() => {
    if (layoutMode && layoutMode !== layoutModeState) {
      setLayoutModeState(layoutMode);
    }
  }, [layoutMode]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.layoutMode = layoutModeState;
    }
  }, [layoutModeState]);

  useEffect(() => {
    if (themePref !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const apply = () => onChangeTheme(mq.matches ? 'light' : 'dark');
    apply();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
    return undefined;
  }, [themePref, onChangeTheme]);

  useEffect(() => {
    return () => {
      testRecorderRef.current?.cancel();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const flash = useCallback((msg: string) => {
    setFormError(null);
    setSavedToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setSavedToast(null);
    }, 2600);
  }, []);

  const refreshEnvPanels = useCallback(async () => {
    setEnvPanelsLoading(true);
    try {
      const [trustRes, daemonRes, pairingRes, usageRes] = await Promise.allSettled([
        localApiJson<WorkspaceTrustDto>('/api/workspace/trust'),
        localApiJson<DaemonStatusDto>('/api/daemon/status'),
        localApiJson<RemotePairingDto>('/api/remote/pairing'),
        localApiJson<WorkspaceUsageDto>('/api/usage'),
      ]);
      if (trustRes.status === 'fulfilled') setTrustInfo(trustRes.value);
      if (daemonRes.status === 'fulfilled') setDaemonStatus(daemonRes.value);
      if (pairingRes.status === 'fulfilled') setRemotePairing(pairingRes.value);
      if (usageRes.status === 'fulfilled') setUsageSummary(usageRes.value);
    } finally {
      setEnvPanelsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'general' || activeTab === 'advanced') {
      void refreshEnvPanels();
    }
  }, [activeTab, settings?.workspace, refreshEnvPanels]);

  const refreshVoiceModels = useCallback(async () => {
    try {
      const snap = await apiJson<VoiceModelsSnapshotDto>('/api/voice/models');
      setVoiceModels(snap.models ?? []);
      setVoiceJob(snap.activeJob ?? null);
      if (snap.activeJob?.phase === 'done') {
        const key = `${snap.activeJob.modelId}:${snap.activeJob.updatedAt}`;
        if (lastCompletedJobRef.current !== key) {
          lastCompletedJobRef.current = key;
          await onRefreshSettings();
          flash(snap.activeJob.message || 'Voice model installed and configured.');
        }
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to load voice models');
    }
  }, [flash, onRefreshSettings]);

  useEffect(() => {
    if (activeTab === 'voice') {
      void refreshVoiceModels();
    }
  }, [activeTab, refreshVoiceModels]);

  const isVoiceJobRunning = Boolean(
    voiceJob && ['preparing', 'installing-runtime', 'downloading-model', 'configuring'].includes(voiceJob.phase),
  );

  useEffect(() => {
    if (!isVoiceJobRunning) return;
    const timer = window.setInterval(() => {
      void refreshVoiceModels();
    }, 800);
    return () => window.clearInterval(timer);
  }, [isVoiceJobRunning, refreshVoiceModels]);

  const handleInstallVoiceModel = async (modelId: string) => {
    setFormError(null);
    setBusyVoiceModelId(modelId);
    try {
      const res = await apiFetch('/api/voice/models/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId, autoConfigure: true }),
      });
      const data = await res.json().catch(() => ({})) as { job?: VoiceInstallProgressDto; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.job) setVoiceJob(data.job);
      await refreshVoiceModels();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to start download');
    } finally {
      setBusyVoiceModelId(null);
    }
  };

  const handleCancelVoiceInstall = async () => {
    await apiFetch('/api/voice/models/cancel', { method: 'POST' }).catch(() => {});
    await refreshVoiceModels();
  };

  const handleUseVoiceModel = async (m: VoiceModelStatusDto) => {
    setFormError(null);
    setBusyVoiceModelId(m.id);
    try {
      const res = await apiFetch('/api/voice/models/use', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: m.id }),
      });
      const data = await res.json().catch(() => ({})) as { models?: VoiceModelStatusDto[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.models) setVoiceModels(data.models);
      await onRefreshSettings();
      flash(`Switched dictation to ${m.name}.`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to switch voice model');
    } finally {
      setBusyVoiceModelId(null);
    }
  };

  const handleDeleteVoiceModel = async (m: VoiceModelStatusDto) => {
    setFormError(null);
    setBusyVoiceModelId(m.id);
    try {
      const res = await apiFetch(`/api/voice/models/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({})) as { models?: VoiceModelStatusDto[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.models) setVoiceModels(data.models);
      await onRefreshSettings();
      flash(`Removed downloaded files for ${m.name}.`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to remove voice model');
    } finally {
      setBusyVoiceModelId(null);
    }
  };

  const isCliProvider = provider === 'claude-cli' || provider === 'codex-cli';
  const activeTileDef = PROVIDER_TILES.find(t => t.id === selectedTile) ?? PROVIDER_TILES[0]!;
  const tileModelPresets = MODEL_PRESETS_BY_TILE[selectedTile] ?? MODEL_PRESETS_BY_TILE.anthropic;
  const selectedPresetMeta = tileModelPresets.find(p => p.id === model.trim());
  const detectedClis = settings?.doctor.detectedClis ?? [];
  const selectedCliInfo = isCliProvider ? detectedClis.find(c => c.id === provider) : undefined;
  const detectedVoiceBins = settings?.doctor.detectedVoiceBinaries ?? [];
  const editingProfileObj = editingModelId ? savedProfiles.find(p => p.id === editingModelId) : undefined;

  const handleSelectProviderTile = (tile: ProviderTileDef) => {
    markGeneralDirty();
    setSelectedTile(tile.id);
    setProvider(tile.provider);
    setBaseUrl(tile.defaultBaseUrl);
    setShowCustomBaseUrl(false);
    setModelTestResult(null);
    // Replace model automatically if blank or if it belonged to another tile's preset list
    const currentIsPreset = Object.values(MODEL_PRESETS_BY_TILE).some(list => list.some(p => p.id === model));
    if (!model.trim() || (currentIsPreset && !MODEL_PRESETS_BY_TILE[tile.id].some(p => p.id === model))) {
      setModel(tile.group === 'cli' ? '' : tile.defaultModel);
    }
  };

  const saveModelProfileInternal = async (setDefault: boolean) => {
    setFormError(null);
    setSavingGeneral(true);
    try {
      if (onSaveModelProfile) {
        await onSaveModelProfile({
          ...(editingModelId && !isAddingNewModel ? { id: editingModelId } : {}),
          label: modelLabelInput.trim() || undefined,
          provider,
          model: model.trim(),
          baseUrl: isCliProvider ? '' : baseUrl.trim(),
          cliPath: isCliProvider ? cliPath.trim() : '',
          ...(!isCliProvider && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          defaultThinking: modelDefaultThinking,
          setDefault,
        });
      } else {
        await onUpdateSettings({
          provider,
          model: model.trim(),
          baseUrl: isCliProvider ? '' : baseUrl.trim(),
          cliPath: isCliProvider ? cliPath.trim() : '',
          ...(!isCliProvider && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        });
      }
      modelDirtyRef.current = false;
      setGeneralDirty(false);
      setIsAddingNewModel(false);
      setApiKey('');
      flash(
        isAddingNewModel
          ? `Added ${modelLabelInput.trim() || model.trim() || activeTileDef.label} to your models.`
          : `Saved ${modelLabelInput.trim() || activeTileDef.label} model settings.`,
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save model settings');
    } finally {
      setSavingGeneral(false);
    }
  };

  const handleSaveModel = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveModelProfileInternal(!isAddingNewModel && (!editingModelId || Boolean(editingProfileObj?.isDefault)));
  };

  const handleRemoveSavedModel = async (m: ConfiguredModelDto) => {
    if (!onDeleteModelProfile) return;
    setFormError(null);
    setBusyModelId(m.id);
    try {
      await onDeleteModelProfile(m.id);
      if (editingModelId === m.id) {
        setEditingModelId(null);
        modelDirtyRef.current = false;
        setGeneralDirty(false);
      }
      flash(`Removed model "${m.label}".`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to remove model');
    } finally {
      setBusyModelId(null);
    }
  };

  const handleMakeDefaultModel = async (m: ConfiguredModelDto) => {
    if (!onSetDefaultModelProfile) return;
    setFormError(null);
    setBusyModelId(m.id);
    try {
      await onSetDefaultModelProfile(m.id);
      flash(`Default model set to "${m.label}".`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to set default model');
    } finally {
      setBusyModelId(null);
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSelectTheme = async (next: ThemePreference) => {
    setThemePref(next);
    try {
      window.localStorage.setItem('grantbound.theme', next);
    } catch {
      // ignore storage errors
    }
    onChangeThemePreference?.(next);
    const resolved: 'dark' | 'light' = next === 'system' ? resolveSystemTheme() : next;
    onChangeTheme(resolved);
    if (next !== 'system') {
      try {
        await onUpdateSettings({ theme: next });
      } catch (err) {
        setFormError(err instanceof Error ? err.message : 'Failed to save theme preference');
      }
    } else {
      flash(`Theme set to System Auto (currently ${resolved}).`);
    }
  };

  const handleSelectLayoutMode = (next: LayoutModePreference) => {
    setLayoutModeState(next);
    try {
      window.localStorage.setItem('grantbound.layoutMode', next);
    } catch {
      // ignore storage errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.layoutMode = next;
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('grantbound:layout-mode', { detail: next }));
    }
    onChangeLayoutMode?.(next);
    flash(next === 'engineering' ? 'Switched to Software Engineering layout.' : 'Switched to Knowledge Work layout.');
  };

  const handleToggleTrust = async (trusted: boolean) => {
    setFormError(null);
    setTrustBusy(true);
    try {
      const updated = await localApiJson<WorkspaceTrustDto>('/api/workspace/trust', {
        method: 'PUT',
        body: JSON.stringify({ trusted }),
      });
      setTrustInfo(updated);
      flash(trusted ? 'Workspace marked as trusted.' : 'Workspace trust revoked.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to update workspace trust');
    } finally {
      setTrustBusy(false);
    }
  };

  const handleDotenvImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dotenvText.trim()) return;
    setFormError(null);
    setDotenvBusy(true);
    try {
      const allow = dotenvAllow
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      const res = await localApiJson<DotenvImportResultDto>('/api/secrets/import', {
        method: 'POST',
        body: JSON.stringify({ dotenv: dotenvText, scope: dotenvScope, allow }),
      });
      // Immediately scrub pasted secret text from component state
      setDotenvText('');
      setDotenvResult(res);
      await onRefreshSettings();
      flash(`Imported ${res.imported.length} secret(s)${res.skipped.length > 0 ? ` (${res.skipped.length} skipped)` : ''}.`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to import .env secrets');
    } finally {
      setDotenvBusy(false);
    }
  };

  const handleSaveWorkspaceDefaults = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSavingDefaults(true);
    const parsedMaxOut = maxOutputTokens.trim() ? Number(maxOutputTokens.trim()) : null;
    const parsedCtx = contextWindow.trim() ? Number(contextWindow.trim()) : null;
    const parsedMaxTurns = maxTurns.trim() ? Number(maxTurns.trim()) : null;
    const parsedTokenBudget = tokenBudget.trim() ? Number(tokenBudget.trim()) : null;
    const parsedToolDeferral = toolDeferralThreshold.trim() ? Number(toolDeferralThreshold.trim()) : null;
    const parsedMaxToolCalls = maxToolCallsPerTurn.trim() ? Number(maxToolCallsPerTurn.trim()) : null;
    const parsedCpu = rlimitCpuSeconds.trim() ? Number(rlimitCpuSeconds.trim()) : undefined;
    const parsedFiles = rlimitMaxFiles.trim() ? Number(rlimitMaxFiles.trim()) : undefined;
    const rlimitsPayload =
      parsedCpu !== undefined || parsedFiles !== undefined
        ? {
            ...(parsedCpu !== undefined ? { cpuSeconds: parsedCpu } : {}),
            ...(parsedFiles !== undefined ? { maxFiles: parsedFiles } : {}),
          }
        : null;
    try {
      await localApiJson('/api/config', {
        method: 'PUT',
        body: JSON.stringify({
          approvalMode: defaultMode,
          osSandbox,
          reasoningEffort: reasoningEffort.trim() || 'default',
          maxOutputTokens: parsedMaxOut,
          contextWindow: parsedCtx,
          maxTurns: parsedMaxTurns,
          postEditCommand: postEditCommand.trim(),
          verifyOnStopCommand: verifyOnStopCommand.trim(),
          tokenBudget: parsedTokenBudget,
          toolDeferralThreshold: parsedToolDeferral,
          maxToolCallsPerTurn: parsedMaxToolCalls,
          allowNetwork,
          rlimits: rlimitsPayload,
          blockedBashPatterns: blockedBashPatterns.length > 0 ? blockedBashPatterns : null,
        }),
      });
      await onRefreshSettings();
      defaultsDirtyRef.current = false;
      flash('Workspace defaults, engine knobs & sandbox limits saved.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save workspace defaults');
    } finally {
      setSavingDefaults(false);
    }
  };

  const handleQuickSwitchDefaultMode = async (mode: ExtendedApprovalMode) => {
    setFormError(null);
    setSwitchingModeId(mode);
    setDefaultMode(mode);
    try {
      await localApiJson('/api/config', {
        method: 'PUT',
        body: JSON.stringify({ approvalMode: mode }),
      });
      await onRefreshSettings();
      flash(`Default mode for new chats set to "${ALL_APPROVAL_MODES.find(m => m.id === mode)?.label ?? mode}".`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to change default approval mode');
    } finally {
      setSwitchingModeId(null);
    }
  };

  const handleTestModelConnection = async (profileOverride?: ConfiguredModelDto) => {
    setFormError(null);
    setModelTestResult(null);
    setModelTesting(true);
    const targetProvider = profileOverride ? profileOverride.provider : provider;
    const targetModel = profileOverride ? profileOverride.model : model.trim();
    const targetIsCli = targetProvider === 'claude-cli' || targetProvider === 'codex-cli';
    try {
      const res = await apiFetch('/api/config/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          profileOverride
            ? { modelId: profileOverride.id }
            : {
                ...(editingModelId && !isAddingNewModel ? { modelId: editingModelId } : {}),
                provider: targetProvider,
                model: targetModel || undefined,
                baseUrl: targetIsCli ? '' : baseUrl.trim(),
                cliPath: targetIsCli ? cliPath.trim() : '',
                ...(!targetIsCli && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                thinkingLevel: modelDefaultThinking,
              },
        ),
      });
      const data = await res.json().catch(() => ({})) as {
        ok?: boolean;
        provider?: string;
        model?: string;
        latencyMs?: number;
        replyPreview?: string;
        error?: string;
      };
      if (res.ok && data.ok) {
        setModelTestResult({
          ok: true,
          provider: data.provider ?? targetProvider,
          model: data.model ?? (targetModel || 'default'),
          latencyMs: data.latencyMs,
          replyPreview: data.replyPreview,
        });
      } else {
        setModelTestResult({
          ok: false,
          provider: data.provider ?? targetProvider,
          model: data.model ?? (targetModel || 'default'),
          latencyMs: data.latencyMs,
          error: data.error ?? `Connection test failed (HTTP ${res.status})`,
        });
      }
    } catch (err) {
      setModelTestResult({
        ok: false,
        provider: targetProvider,
        model: targetModel || 'default',
        error: err instanceof Error ? err.message : 'Connection test failed',
      });
    } finally {
      setModelTesting(false);
    }
  };

  const applyVoicePreset = (p: VoicePreset) => {
    voiceDirtyRef.current = true;
    setVoicePreset(p.id);
    setVoiceEngine(p.config.engine ?? 'local-http');
    if (p.config.endpoint !== undefined) setVoiceEndpoint(p.config.endpoint);
    if (p.config.model !== undefined) setVoiceModel(p.config.model);
    if (p.config.binaryPath !== undefined) setVoiceBinary(p.config.binaryPath);
    if (p.config.modelPath !== undefined) setVoiceModelPath(p.config.modelPath);
    if (p.config.commandTemplate !== undefined) setVoiceCommand(p.config.commandTemplate);
  };

  const currentVoicePayload = (): VoiceConfigDto => ({
    engine: voiceEngine,
    preset: voicePreset.trim(),
    endpoint: voiceEndpoint.trim(),
    model: voiceModel.trim(),
    binaryPath: voiceBinary.trim(),
    modelPath: voiceModelPath.trim(),
    commandTemplate: voiceCommand.trim(),
    language: voiceLanguage.trim() || 'auto',
    apiKeySecret: voiceApiKeySecret.trim(),
    autoSend: voiceAutoSend,
    allowRemoteEndpoint: voiceAllowRemote,
  });

  const handleSaveVoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      await onUpdateSettings({ voice: currentVoicePayload() });
      voiceDirtyRef.current = false;
      flash('Voice & transcription settings saved.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save voice settings');
    }
  };

  const toggleVoiceTest = async () => {
    setFormError(null);
    setVoiceTestResult(null);
    if (voiceTestState === 'idle') {
      try {
        testRecorderRef.current = await startWavRecording();
        setVoiceTestState('recording');
      } catch (err) {
        setFormError(err instanceof Error ? err.message : 'Microphone access failed');
      }
      return;
    }
    if (voiceTestState === 'recording' && testRecorderRef.current) {
      const rec = testRecorderRef.current;
      testRecorderRef.current = null;
      setVoiceTestState('transcribing');
      try {
        // Stop microphone capture immediately before network calls so the mic never stays open on error
        const wav = await rec.stop();
        await onUpdateSettings({ voice: currentVoicePayload() });
        const res = await apiFetch('/api/voice/transcribe', {
          method: 'POST',
          headers: { 'content-type': 'audio/wav' },
          body: wav,
        });
        const data = await res.json().catch(() => ({})) as { text?: string; durationMs?: number; model?: string; error?: string };
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        setVoiceTestResult(
          data.text?.trim()
            ? `"${data.text.trim()}" (${data.durationMs ?? 0}ms · ${data.model ?? voiceEngine})`
            : '(No speech detected in sample)',
        );
      } catch (err) {
        try { rec.cancel(); } catch { /* already stopped */ }
        setFormError(err instanceof Error ? err.message : 'Test transcription failed');
      } finally {
        setVoiceTestState('idle');
      }
    }
  };

  const handleSecretSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      await onSaveSecret({
        name: secName.trim(),
        value: secValue,
        scope: secScope,
        allow: secAllow.split(',').map(s => s.trim()).filter(Boolean),
      });
      setSecName('');
      setSecValue('');
      flash('Secret encrypted and saved.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save secret');
    }
  };

  const handleVarSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      await onSaveVar({ name: varName.trim(), value: varValue, scope: varScope });
      setVarName('');
      setVarValue('');
      flash('Variable saved.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save variable');
    }
  };

  const filteredReceipts = useMemo(() => {
    const q = receiptQuery.trim().toLowerCase();
    if (!q) return receipts;
    return receipts.filter(r =>
      r.capability.toLowerCase().includes(q)
      || r.status.toLowerCase().includes(q)
      || r.decision.reasonCode.toLowerCase().includes(q),
    );
  }, [receipts, receiptQuery]);

  const effectiveCatalog: PolicyCatalogEntryDto[] = useMemo(
    () =>
      policyCatalog.length > 0
        ? policyCatalog
        : policies.map(pol => ({
            id: pol.id,
            policy: pol,
            active: true,
            builtIn: false,
            category: 'custom' as const,
            label: pol.id,
            description: `${pol.effect} on ${pol.resource.id}`,
          })),
    [policyCatalog, policies],
  );

  const activePolicyCount = useMemo(() => effectiveCatalog.filter(e => e.active).length, [effectiveCatalog]);
  const removedPolicyCount = effectiveCatalog.length - activePolicyCount;
  const missingBuiltInCount = useMemo(
    () => effectiveCatalog.filter(e => e.builtIn && !e.active).length,
    [effectiveCatalog],
  );

  const filteredCatalog = useMemo(() => {
    const q = policyQuery.trim().toLowerCase();
    return effectiveCatalog.filter(entry => {
      if (policyStatusFilter === 'active' && !entry.active) return false;
      if (policyStatusFilter === 'removed' && entry.active) return false;
      if (policyCategoryFilter !== 'all' && entry.category !== policyCategoryFilter) return false;
      if (!q) return true;
      const ops = Array.isArray(entry.policy.operation)
        ? entry.policy.operation.join(' ')
        : entry.policy.operation;
      const principalText = Object.values(entry.policy.principal ?? {}).join(' ');
      return (
        entry.id.toLowerCase().includes(q)
        || entry.label.toLowerCase().includes(q)
        || entry.description.toLowerCase().includes(q)
        || entry.category.toLowerCase().includes(q)
        || entry.policy.resource.id.toLowerCase().includes(q)
        || ops.toLowerCase().includes(q)
        || principalText.toLowerCase().includes(q)
      );
    });
  }, [effectiveCatalog, policyStatusFilter, policyCategoryFilter, policyQuery]);

  const handleTogglePolicy = async (entry: PolicyCatalogEntryDto) => {
    setFormError(null);
    setBusyPolicyId(entry.id);
    try {
      if (entry.active) {
        await onRemovePolicy(entry.id);
        flash(`Removed "${entry.label}" — click Add anytime to re-enable.`);
      } else {
        await onRestorePolicy(entry.id);
        flash(`Added "${entry.label}" back.`);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to update policy');
    } finally {
      setBusyPolicyId(null);
    }
  };

  const handleRestoreDefaults = async () => {
    setFormError(null);
    setBusyPolicyId('__restore_defaults__');
    try {
      const count = await onRestoreDefaultPolicies();
      flash(count > 0 ? `Restored ${count} default policy(ies).` : 'All default policies are already active.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to restore default policies');
    } finally {
      setBusyPolicyId(null);
    }
  };

  const handleCreateCustomPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const resourceId = newPolResourceId.trim();
    const ops = newPolOperations.split(',').map(s => s.trim()).filter(Boolean);
    const priority = Number(newPolPriority);
    if (!resourceId || ops.length === 0 || !Number.isFinite(priority)) {
      setFormError('Resource ID, at least one operation, and a valid numeric priority are required.');
      return;
    }
    const rawPrincipal = newPolPrincipal.trim() || 'agent:coder';
    const principal: Record<string, unknown> = rawPrincipal.startsWith('type:')
      ? { type: rawPrincipal.slice('type:'.length).trim() }
      : { id: rawPrincipal };
    const id =
      newPolId.trim()
      || `custom-${newPolEffect}-${resourceId.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now().toString(36).slice(-4)}`;

    try {
      await onAddPolicy(
        {
          id,
          effect: newPolEffect,
          principal,
          operation: ops.length === 1 ? ops[0]! : ops,
          resource: { id: resourceId },
          priority,
        },
        newPolPersist,
      );
      setNewPolId('');
      setShowAddPolicyForm(false);
      flash(`Added policy "${id}".`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to add policy');
    }
  };

  const knownResourceSuggestions = useMemo(
    () =>
      Array.from(
        new Set([
          ...effectiveCatalog.map(e => e.policy.resource.id),
          ...(coderView?.capabilities ?? []).map(c => c.id),
          ...resources.map(r => r.id),
        ]),
      ).sort(),
    [effectiveCatalog, coderView, resources],
  );

  return (
    <div className="page-stage">
      <header className="page-header">
        <div>
          <h1>Settings</h1>
          <p>Configure models &amp; local CLIs, voice transcription, allowlists, secrets, audit history, and policies.</p>
        </div>
        {savedToast && <span className="badge allow">{savedToast}</span>}
      </header>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'general' ? 'active' : ''}`}
            onClick={() => onSelectTab('general')}
          >
            <SettingsIcon size={15} /> General &amp; Models
          </button>
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'voice' ? 'active' : ''}`}
            onClick={() => onSelectTab('voice')}
          >
            <MicIcon size={15} /> Voice &amp; Dictation
          </button>
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'permissions' ? 'active' : ''}`}
            onClick={() => onSelectTab('permissions')}
          >
            <ShieldIcon size={15} /> Permissions &amp; Allowlist
            {allowlistRules.length > 0 && <span className="nav-badge">{allowlistRules.length}</span>}
          </button>
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'secrets' ? 'active' : ''}`}
            onClick={() => onSelectTab('secrets')}
          >
            <KeyIcon size={15} /> Secrets &amp; Variables
            {secrets.length + vars.length > 0 && <span className="nav-badge">{secrets.length + vars.length}</span>}
          </button>
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'receipts' ? 'active' : ''}`}
            onClick={() => onSelectTab('receipts')}
          >
            <ActivityIcon size={15} /> Audit &amp; Undo
            {receipts.length > 0 && <span className="nav-badge">{receipts.length}</span>}
          </button>
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'advanced' ? 'active' : ''}`}
            onClick={() => onSelectTab('advanced')}
          >
            <ShieldIcon size={15} /> Policies &amp; Resources
            {effectiveCatalog.length > 0 && (
              <span className="nav-badge">{activePolicyCount}/{effectiveCatalog.length}</span>
            )}
          </button>
        </nav>

        <div className="settings-content">
          {formError && <div className="alert-error">{formError}</div>}

          {/* GENERAL & MODELS (Multi-Model Profiles + Provider Cards + Workspace Defaults) */}
          {activeTab === 'general' && (
            <div className="stack-list">
              {/* Card 1: AI Models & Providers */}
              <form className="panel-card form-stack" onSubmit={e => void handleSaveModel(e)}>
                <div className="panel-card-header">
                  <div>
                    <strong>1. AI Models &amp; Providers</strong>
                    <div className="muted-tiny">
                      Configure multiple models across API keys, local Ollama, and local coding CLIs — then pick any model &amp; thinking level on each chat message.
                    </div>
                  </div>
                  <div className="row-actions">
                    {generalDirty && <span className="badge warn">Unsaved changes</span>}
                    <span className={`badge ${settings?.activeModelConfigured ? 'allow' : 'warn'}`}>
                      {settings?.activeModelConfigured
                        ? `${savedProfiles.length || 1} model${(savedProfiles.length || 1) === 1 ? '' : 's'} ready`
                        : 'Setup needed'}
                    </span>
                    {onSaveModelProfile && (
                      <button
                        type="button"
                        className="btn secondary"
                        onClick={startNewModelProfile}
                      >
                        <PlusIcon size={13} /> Add Model
                      </button>
                    )}
                  </div>
                </div>

                {/* Configured Models List */}
                {savedProfiles.length > 0 && (
                  <div className="settings-sub-section">
                    <div className="settings-sub-label">
                      Configured Models ({savedProfiles.length}){' '}
                      <span className="muted-tiny">(selectable in chat composer, TUI, and CLI)</span>
                    </div>
                    <div className="model-profiles-list">
                      {savedProfiles.map(m => {
                        const isEditing = !isAddingNewModel && editingModelId === m.id;
                        const rowBusy = busyModelId === m.id;
                        return (
                          <div key={m.id} className={`model-profile-row ${isEditing ? 'editing' : ''}`}>
                            <div className="model-profile-main">
                              <div className="model-profile-head">
                                <span className={`status-dot ${m.configured ? 'ok' : 'warn'}`} />
                                <strong>{m.label}</strong>
                                {m.isDefault && <span className="badge allow">Default</span>}
                                {m.defaultThinking && (
                                  <span className="badge">Thinking: {m.defaultThinking}</span>
                                )}
                                {!m.configured && <span className="badge warn">Needs key / CLI</span>}
                              </div>
                              <div className="model-profile-sub mono">
                                <span>id: {m.id}</span>
                                <span>·</span>
                                <span>{m.provider}</span>
                                {m.model && (
                                  <>
                                    <span>·</span>
                                    <span>{m.model}</span>
                                  </>
                                )}
                                {m.baseUrl && (
                                  <>
                                    <span>·</span>
                                    <span>{m.baseUrl}</span>
                                  </>
                                )}
                              </div>
                            </div>
                            <div className="row-actions">
                              {!m.isDefault && onSetDefaultModelProfile && (
                                <button
                                  type="button"
                                  className="btn subtle"
                                  disabled={rowBusy || savingGeneral}
                                  onClick={() => void handleMakeDefaultModel(m)}
                                >
                                  Set Default
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn subtle"
                                disabled={rowBusy || modelTesting}
                                onClick={() => void handleTestModelConnection(m)}
                              >
                                Test
                              </button>
                              <button
                                type="button"
                                className="btn subtle"
                                disabled={rowBusy}
                                onClick={() => loadProfileIntoForm(m)}
                                title="Edit model profile"
                              >
                                <EditIcon size={12} /> {isEditing ? 'Editing' : 'Edit'}
                              </button>
                              {onDeleteModelProfile && (
                                <button
                                  type="button"
                                  className="btn subtle"
                                  disabled={rowBusy}
                                  onClick={() => void handleRemoveSavedModel(m)}
                                  title="Remove model profile"
                                  aria-label={`Remove ${m.label}`}
                                >
                                  <TrashIcon size={12} />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {savedProfiles.length > 0 && <div className="settings-divider" />}

                <div className="settings-sub-section">
                  <div className="settings-sub-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>
                      {isAddingNewModel
                        ? 'Add New Model Profile'
                        : editingProfileObj
                          ? `Editing Model: ${editingProfileObj.label}`
                          : 'Configure Primary Model'}
                    </span>
                    {isAddingNewModel && savedProfiles.length > 0 && (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => {
                          setIsAddingNewModel(false);
                          const def = savedProfiles.find(m => m.isDefault) ?? savedProfiles[0];
                          if (def) loadProfileIntoForm(def);
                        }}
                      >
                        Cancel adding
                      </button>
                    )}
                  </div>
                </div>

                {/* Provider Tile Grid — Cloud APIs & Local Servers */}
                <div className="settings-sub-section">
                  <div className="settings-sub-label">Cloud APIs &amp; Local Servers</div>
                  <div className="provider-tile-grid">
                    {PROVIDER_TILES.filter(t => t.group === 'api').map(tile => {
                      const isSelected = selectedTile === tile.id;
                      return (
                        <button
                          key={tile.id}
                          type="button"
                          className={`provider-tile ${isSelected ? 'selected' : ''}`}
                          onClick={() => handleSelectProviderTile(tile)}
                          aria-pressed={isSelected}
                        >
                          <div className="provider-tile-head">
                            <strong>{tile.label}</strong>
                            {isSelected && <span className="provider-tile-check"><CheckIcon size={12} /></span>}
                          </div>
                          <span className="provider-tile-sub">{tile.subtitle}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Provider Tile Grid — Local Coding CLIs */}
                <div className="settings-sub-section">
                  <div className="settings-sub-label">Local Coding CLIs <span className="muted-tiny">(uses your existing subscription — no API key)</span></div>
                  <div className="provider-tile-grid cli-grid">
                    {PROVIDER_TILES.filter(t => t.group === 'cli').map(tile => {
                      const isSelected = selectedTile === tile.id;
                      const cliInfo = detectedClis.find(c => c.id === tile.provider);
                      return (
                        <button
                          key={tile.id}
                          type="button"
                          className={`provider-tile ${isSelected ? 'selected' : ''}`}
                          onClick={() => handleSelectProviderTile(tile)}
                          aria-pressed={isSelected}
                        >
                          <div className="provider-tile-head">
                            <span className="connector-title-wrap">
                              <span className={`status-dot ${cliInfo?.available ? 'ok' : 'off'}`} />
                              <strong>{tile.label}</strong>
                            </span>
                            {isSelected && <span className="provider-tile-check"><CheckIcon size={12} /></span>}
                          </div>
                          <span className="provider-tile-sub mono">
                            {cliInfo?.available
                              ? `Detected · ${cliInfo.version ?? cliInfo.binary}`
                              : cliInfo
                                ? `${cliInfo.binary} not found on PATH`
                                : tile.subtitle}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="settings-divider" />

                {/* Step 2: Model Selection, Display Name & Default Thinking */}
                <div className="form-stack">
                  <div className="form-row-2">
                    <label className="field">
                      <span>
                        Model ID{' '}
                        <em className="muted">
                          {isCliProvider ? '(optional — leave blank to use your CLI default)' : `(${activeTileDef.label})`}
                        </em>
                      </span>
                      <input
                        value={model}
                        onChange={e => {
                          markGeneralDirty();
                          setModel(e.target.value);
                        }}
                        placeholder={
                          isCliProvider
                            ? `${activeTileDef.defaultModel} (or leave blank)`
                            : activeTileDef.defaultModel
                        }
                      />
                    </label>
                    <label className="field">
                      <span>Display Label <em className="muted">(shown in chat model picker)</em></span>
                      <input
                        value={modelLabelInput}
                        onChange={e => {
                          markGeneralDirty();
                          setModelLabelInput(e.target.value);
                        }}
                        placeholder={model.trim() ? `${model.trim()} (${activeTileDef.label})` : activeTileDef.label}
                      />
                    </label>
                  </div>

                  <div className="chip-row">
                    <span className="muted-tiny">Recommended models:</span>
                    {tileModelPresets.map(p => (
                      <button
                        key={p.id}
                        type="button"
                        title={p.hint}
                        className={`chip-btn ${model === p.id ? 'active' : ''}`}
                        onClick={() => {
                          markGeneralDirty();
                          setModel(p.id);
                        }}
                      >
                        {p.id}
                      </button>
                    ))}
                  </div>
                  {selectedPresetMeta && (
                    <div className="hint-text">{selectedPresetMeta.hint}</div>
                  )}

                  <label className="field">
                    <span>Default Thinking Level for this Model <em className="muted">(can still be overridden per message in chat)</em></span>
                    <select
                      value={modelDefaultThinking}
                      onChange={e => {
                        markGeneralDirty();
                        setModelDefaultThinking(e.target.value as ThinkingLevel);
                      }}
                    >
                      {THINKING_LEVEL_OPTIONS.map(opt => (
                        <option key={opt.id} value={opt.id}>{opt.label} — {opt.description}</option>
                      ))}
                    </select>
                  </label>
                </div>

                {/* Step 3: Provider-Specific Credentials / Endpoint */}
                {isCliProvider ? (
                  <div className="form-stack">
                    <div className="callout-info">
                      <TerminalIcon size={16} />
                      <div>
                        <div className="connector-title-wrap">
                          <strong>{activeTileDef.label}</strong>
                          <span className={`badge ${selectedCliInfo?.available ? 'allow' : 'warn'}`}>
                            {selectedCliInfo?.available
                              ? `Ready (${selectedCliInfo.version ?? selectedCliInfo.binary})`
                              : `Not found on PATH`}
                          </span>
                        </div>
                        <p>
                          Runs through your local CLI subscription—no API key needed. Studio keeps Grantbound in full
                          control of approval prompts, allowlist rules, undo checkpoints, and safety guardrails.
                        </p>
                      </div>
                    </div>

                    <label className="field">
                      <span>
                        Custom CLI Binary Path{' '}
                        <em className="muted">(optional — leave blank to auto-detect `{provider === 'claude-cli' ? 'claude' : 'codex'}`)</em>
                      </span>
                      <input
                        value={cliPath}
                        onChange={e => {
                          markGeneralDirty();
                          setCliPath(e.target.value);
                        }}
                        placeholder={provider === 'claude-cli' ? '/usr/local/bin/claude' : '/usr/local/bin/codex'}
                      />
                    </label>
                  </div>
                ) : (
                  <div className="form-stack">
                    <div className={selectedTile === 'anthropic' && !showCustomBaseUrl ? '' : 'form-row-2'}>
                      {selectedTile !== 'ollama' && (
                        <label className="field">
                          <span>
                            {activeTileDef.label} API Key{' '}
                            <em className="muted">
                              {(editingProfileObj?.hasApiKey || (settings?.activeModelConfigured && settings.config.provider === provider && !isAddingNewModel))
                                ? '(already saved in vault — leave blank to keep)'
                                : '(encrypted per-model in local vault)'}
                            </em>
                          </span>
                          <input
                            type="password"
                            value={apiKey}
                            onChange={e => {
                              markGeneralDirty();
                              setApiKey(e.target.value);
                            }}
                            placeholder={
                              (editingProfileObj?.hasApiKey || (settings?.activeModelConfigured && settings.config.provider === provider && !isAddingNewModel))
                                ? '•••••••• (saved — enter new key to replace)'
                                : (activeTileDef.apiKeyPlaceholder ?? 'sk-...')
                            }
                          />
                        </label>
                      )}

                      {(selectedTile !== 'anthropic' || showCustomBaseUrl) && (
                        <label className="field">
                          <span>
                            {selectedTile === 'ollama' ? 'Local Server URL' : 'API Base URL'}{' '}
                            <em className="muted">
                              {selectedTile === 'openai' ? '(leave blank for official OpenAI)' : '(pre-filled)'}
                            </em>
                          </span>
                          <input
                            value={baseUrl}
                            onChange={e => {
                              markGeneralDirty();
                              setBaseUrl(e.target.value);
                            }}
                            placeholder={activeTileDef.baseUrlPlaceholder ?? 'https://api.openai.com/v1'}
                          />
                        </label>
                      )}

                      {selectedTile === 'ollama' && (
                        <label className="field">
                          <span>API Key <em className="muted">(optional — not needed for local Ollama)</em></span>
                          <input
                            type="password"
                            value={apiKey}
                            onChange={e => {
                              markGeneralDirty();
                              setApiKey(e.target.value);
                            }}
                            placeholder="Optional"
                          />
                        </label>
                      )}
                    </div>

                    {selectedTile === 'anthropic' && (
                      <div>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => setShowCustomBaseUrl(v => !v)}
                        >
                          {showCustomBaseUrl ? 'Hide custom Anthropic proxy URL' : '+ Use a custom Anthropic proxy / base URL'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {modelTestResult && (
                  modelTestResult.ok ? (
                    <div className="callout-info" role="status">
                      <span className="status-dot ok" />
                      <div>
                        <strong>
                          Connected to {modelTestResult.provider} ({modelTestResult.model})
                          {typeof modelTestResult.latencyMs === 'number' ? ` in ${modelTestResult.latencyMs}ms` : ''}
                        </strong>
                        {modelTestResult.replyPreview && <p>&ldquo;{modelTestResult.replyPreview}&rdquo;</p>}
                      </div>
                    </div>
                  ) : (
                    <div className="alert-error" role="alert">
                      <strong>
                        Connection test failed ({modelTestResult.provider} · {modelTestResult.model}):
                      </strong>{' '}
                      {modelTestResult.error}
                    </div>
                  )
                )}

                <div className="form-footer">
                  <span className="muted-tiny">
                    Saved locally in <code>{settings?.doctor.configPath ?? '~/.config/grantbound/config.json'}</code>
                  </span>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn subtle"
                      disabled={modelTesting || savingGeneral}
                      onClick={() => void handleTestModelConnection()}
                    >
                      {modelTesting ? 'Testing…' : 'Test Connection'}
                    </button>
                    {onSaveModelProfile && isAddingNewModel && (
                      <button
                        type="button"
                        className="btn secondary"
                        disabled={modelTesting || savingGeneral}
                        onClick={() => void saveModelProfileInternal(true)}
                      >
                        {savingGeneral ? 'Saving…' : 'Add & Set Default'}
                      </button>
                    )}
                    <button type="submit" className="btn primary" disabled={modelTesting || savingGeneral}>
                      {savingGeneral
                        ? 'Saving…'
                        : isAddingNewModel
                          ? 'Add Model'
                          : editingModelId
                            ? 'Update Model'
                            : 'Save Model Settings'}
                    </button>
                  </div>
                </div>
              </form>

              {/* Card 2: Workspace Defaults & Safety */}
              <form className="panel-card form-stack" onSubmit={e => void handleSaveWorkspaceDefaults(e)}>
                <div className="panel-card-header">
                  <div>
                    <strong>2. Workspace Defaults &amp; Safety</strong>
                    <div className="muted-tiny">
                      Controls how new chats ask for permission, engine budgets, and how shell commands are isolated on your machine.
                    </div>
                  </div>
                </div>

                <div className="form-row-2">
                  <label className="field">
                    <span>Default approval mode for new chats</span>
                    <select
                      value={defaultMode}
                      onChange={e => {
                        markDefaultsDirty();
                        setDefaultMode(e.target.value as ExtendedApprovalMode);
                      }}
                    >
                      {ALL_APPROVAL_MODES.map(m => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                    </select>
                    <span className="hint-text">
                      {ALL_APPROVAL_MODES.find(m => m.id === defaultMode)?.tagline}.{' '}
                      <button
                        type="button"
                        className="inline-link-btn"
                        onClick={() => onSelectTab('permissions')}
                      >
                        Manage permissions &amp; allowlist →
                      </button>
                    </span>
                  </label>
                  <label className="field">
                    <span>OS Process Sandbox</span>
                    <select
                      value={osSandbox}
                      onChange={e => {
                        markDefaultsDirty();
                        setOsSandbox(e.target.value as 'auto' | 'strict' | 'off');
                      }}
                    >
                      <option value="auto">Auto ({settings?.doctor.osSandbox ?? 'detect'}) — Recommended</option>
                      <option value="strict">Strict (fail closed if OS sandbox unavailable)</option>
                      <option value="off">Off (env scrubbing &amp; workspace jail only)</option>
                    </select>
                    <span className="hint-text">
                      Isolates shell commands from sensitive host directories like <code>~/.ssh</code> and <code>~/.aws</code>.
                    </span>
                  </label>
                </div>

                <div className="collapsible-box">
                  <button
                    type="button"
                    className="collapse-header"
                    onClick={() => setShowEngineTuning(v => !v)}
                  >
                    <div className="connector-title-wrap">
                      {showEngineTuning ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
                      <strong>Engine Runtime, Sandbox Knobs &amp; Lifecycle Hooks</strong>
                    </div>
                    <span className="muted-tiny">Thinking, budgets, tool limits, network sandbox, rlimits &amp; blocked bash patterns</span>
                  </button>
                  {showEngineTuning && (
                    <div className="form-stack" style={{ marginTop: '12px' }}>
                      <div className="form-row-2">
                        <label className="field">
                          <span>Default Thinking Level <em className="muted">(Anthropic, OpenAI, Gemini, CLIs)</em></span>
                          <select
                            value={reasoningEffort === 'none' ? 'off' : (reasoningEffort || 'default')}
                            onChange={e => {
                              markDefaultsDirty();
                              setReasoningEffort(e.target.value === 'default' ? '' : e.target.value);
                            }}
                          >
                            {THINKING_LEVEL_OPTIONS.map(opt => (
                              <option key={opt.id} value={opt.id}>{opt.label}</option>
                            ))}
                          </select>
                        </label>
                        <label className="field">
                          <span>Max Turns per Message <em className="muted">(default 40; 0 = unbounded)</em></span>
                          <input
                            type="number"
                            min={0}
                            max={500}
                            value={maxTurns}
                            onChange={e => {
                              markDefaultsDirty();
                              setMaxTurns(e.target.value);
                            }}
                            placeholder="40"
                          />
                        </label>
                      </div>
                      <div className="form-row-2">
                        <label className="field">
                          <span>Max Output Tokens <em className="muted">(optional)</em></span>
                          <input
                            type="number"
                            min={256}
                            max={262144}
                            value={maxOutputTokens}
                            onChange={e => {
                              markDefaultsDirty();
                              setMaxOutputTokens(e.target.value);
                            }}
                            placeholder="Provider default"
                          />
                        </label>
                        <label className="field">
                          <span>Context Window Tokens <em className="muted">(scales compaction ceiling)</em></span>
                          <input
                            type="number"
                            min={4096}
                            max={4000000}
                            value={contextWindow}
                            onChange={e => {
                              markDefaultsDirty();
                              setContextWindow(e.target.value);
                            }}
                            placeholder="128000"
                          />
                        </label>
                      </div>

                      <div className="form-row-3">
                        <label className="field">
                          <span>Token Budget / Run <em className="muted">(optional)</em></span>
                          <input
                            type="number"
                            min={1000}
                            max={20000000}
                            value={tokenBudget}
                            onChange={e => {
                              markDefaultsDirty();
                              setTokenBudget(e.target.value);
                            }}
                            placeholder="Unbounded"
                          />
                        </label>
                        <label className="field">
                          <span>Tool Deferral Threshold</span>
                          <input
                            type="number"
                            min={0}
                            max={500}
                            value={toolDeferralThreshold}
                            onChange={e => {
                              markDefaultsDirty();
                              setToolDeferralThreshold(e.target.value);
                            }}
                            placeholder="Default (20)"
                          />
                        </label>
                        <label className="field">
                          <span>Max Tool Calls / Turn</span>
                          <input
                            type="number"
                            min={1}
                            max={200}
                            value={maxToolCallsPerTurn}
                            onChange={e => {
                              markDefaultsDirty();
                              setMaxToolCallsPerTurn(e.target.value);
                            }}
                            placeholder="Default"
                          />
                        </label>
                      </div>

                      <div className="form-row-2">
                        <label className="field">
                          <span>Sandbox CPU Limit <em className="muted">(rlimits.cpuSeconds)</em></span>
                          <input
                            type="number"
                            min={1}
                            max={3600}
                            value={rlimitCpuSeconds}
                            onChange={e => {
                              markDefaultsDirty();
                              setRlimitCpuSeconds(e.target.value);
                            }}
                            placeholder="Optional (seconds)"
                          />
                        </label>
                        <label className="field">
                          <span>Sandbox Max Open Files <em className="muted">(rlimits.maxFiles)</em></span>
                          <input
                            type="number"
                            min={16}
                            max={65536}
                            value={rlimitMaxFiles}
                            onChange={e => {
                              markDefaultsDirty();
                              setRlimitMaxFiles(e.target.value);
                            }}
                            placeholder="Optional (e.g. 256)"
                          />
                        </label>
                      </div>

                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={allowNetwork}
                          onChange={e => {
                            markDefaultsDirty();
                            setAllowNetwork(e.target.checked);
                          }}
                        />
                        <span>Allow outbound network access inside OS-sandboxed shell commands (<code>allowNetwork</code>)</span>
                      </label>

                      <div className="field">
                        <span>Blocked Bash Patterns <em className="muted">(regex patterns rejected before shell execution)</em></span>
                        <div className="input-row">
                          <input
                            className="mono"
                            value={newBlockedPattern}
                            onChange={e => setNewBlockedPattern(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                const pat = newBlockedPattern.trim();
                                if (pat && !blockedBashPatterns.includes(pat)) {
                                  markDefaultsDirty();
                                  setBlockedBashPatterns(prev => [...prev, pat]);
                                  setNewBlockedPattern('');
                                }
                              }
                            }}
                            placeholder="e.g. rm\\s+-rf\\s+/ or curl.*\\|\\s*sh"
                          />
                          <button
                            type="button"
                            className="btn subtle"
                            onClick={() => {
                              const pat = newBlockedPattern.trim();
                              if (pat && !blockedBashPatterns.includes(pat)) {
                                markDefaultsDirty();
                                setBlockedBashPatterns(prev => [...prev, pat]);
                                setNewBlockedPattern('');
                              }
                            }}
                          >
                            <PlusIcon size={13} /> Add Pattern
                          </button>
                        </div>
                        {blockedBashPatterns.length > 0 && (
                          <div className="pattern-chip-list">
                            {blockedBashPatterns.map(pat => (
                              <span key={pat} className="badge mono pattern-chip">
                                {pat}
                                <button
                                  type="button"
                                  className="pattern-chip-remove"
                                  aria-label={`Remove pattern ${pat}`}
                                  onClick={() => {
                                    markDefaultsDirty();
                                    setBlockedBashPatterns(prev => prev.filter(p => p !== pat));
                                  }}
                                >
                                  <XIcon size={10} />
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="form-row-2">
                        <label className="field">
                          <span>Post-Edit Hook Command <em className="muted">(runs after file edits)</em></span>
                          <input
                            value={postEditCommand}
                            onChange={e => {
                              markDefaultsDirty();
                              setPostEditCommand(e.target.value);
                            }}
                            placeholder="e.g. npm run check"
                          />
                        </label>
                        <label className="field">
                          <span>Verify-on-Stop Hook Command <em className="muted">(runs before agent finishes)</em></span>
                          <input
                            value={verifyOnStopCommand}
                            onChange={e => {
                              markDefaultsDirty();
                              setVerifyOnStopCommand(e.target.value);
                            }}
                            placeholder="e.g. npm test"
                          />
                        </label>
                      </div>
                    </div>
                  )}
                </div>

                <div className="form-footer">
                  <span className="muted-tiny">You can still override the approval mode per chat in the chat composer.</span>
                  <button type="submit" className="btn secondary" disabled={savingDefaults}>
                    {savingDefaults ? 'Saving…' : 'Save Workspace Defaults'}
                  </button>
                </div>
              </form>

              {/* Card 3: Appearance & Adaptive Layout */}
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>3. Appearance &amp; Adaptive Layout</strong>
                    <div className="muted-tiny">Theme and layout mode apply immediately across all chats and projects.</div>
                  </div>
                  <div className="segmented-control">
                    <button
                      type="button"
                      className={themePref === 'system' ? 'active' : ''}
                      onClick={() => void handleSelectTheme('system')}
                    >
                      System (Auto)
                    </button>
                    <button
                      type="button"
                      className={themePref === 'dark' ? 'active' : ''}
                      onClick={() => void handleSelectTheme('dark')}
                    >
                      <MoonIcon size={13} /> Dark
                    </button>
                    <button
                      type="button"
                      className={themePref === 'light' ? 'active' : ''}
                      onClick={() => void handleSelectTheme('light')}
                    >
                      <SunIcon size={13} /> Light
                    </button>
                  </div>
                </div>

                <div className="panel-card-header" style={{ paddingTop: '8px', borderTop: '1px solid var(--border-soft)' }}>
                  <div>
                    <strong>Adaptive Studio Layout</strong>
                    <div className="muted-tiny">
                      {layoutModeState === 'engineering'
                        ? 'Software Engineering: emphasizes Git Diff review, integrated terminal, code tree, and diagnostics.'
                        : 'Knowledge Work: emphasizes clean document reading, plan review, artifacts, and distraction-free prose.'}
                    </div>
                  </div>
                  <div className="segmented-control">
                    <button
                      type="button"
                      className={layoutModeState === 'engineering' ? 'active' : ''}
                      onClick={() => handleSelectLayoutMode('engineering')}
                    >
                      Software Engineering
                    </button>
                    <button
                      type="button"
                      className={layoutModeState === 'knowledge' ? 'active' : ''}
                      onClick={() => handleSelectLayoutMode('knowledge')}
                    >
                      Knowledge Work
                    </button>
                  </div>
                </div>

                {settings?.doctor && (
                  <div className="collapsible-box">
                    <button
                      type="button"
                      className="collapse-header"
                      onClick={() => setShowDiagnostics(v => !v)}
                    >
                      <div className="connector-title-wrap">
                        {showDiagnostics
                          ? <ChevronDownIcon size={14} />
                          : <ChevronRightIcon size={14} />}
                        <strong>System Diagnostics</strong>
                        <span className={`badge ${settings.doctor.ok && settings.doctor.warnings.length === 0 ? 'allow' : 'warn'}`}>
                          {settings.doctor.ok && settings.doctor.warnings.length === 0
                            ? 'Healthy'
                            : `${settings.doctor.warnings.length || 1} notice(s)`}
                        </span>
                      </div>
                      <span className="muted-tiny mono">
                        Node {settings.doctor.nodeVersion} · {settings.doctor.osSandbox}
                      </span>
                    </button>
                    {showDiagnostics && (
                      <div className="form-stack" style={{ marginTop: '10px' }}>
                        <div className="diag-grid">
                          <div><span className="muted-tiny">Node.js</span><div className="mono">{settings.doctor.nodeVersion}</div></div>
                          <div><span className="muted-tiny">SQLite</span><div>{settings.doctor.sqliteOk ? 'Built-in node:sqlite' : 'Unavailable'}</div></div>
                          <div><span className="muted-tiny">OS Sandbox</span><div>{settings.doctor.osSandbox}</div></div>
                          <div><span className="muted-tiny">Secrets Vault</span><div>{settings.doctor.secretsCount} secret(s), {settings.doctor.varsCount} var(s)</div></div>
                        </div>
                        {settings.doctor.warnings.length > 0 && (
                          <ul className="diag-warnings">
                            {settings.doctor.warnings.map((w, i) => <li key={i}>{w}</li>)}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Card 4: Workspace Usage & Estimated Cost */}
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>4. Workspace Usage &amp; Estimated Cost</strong>
                    <div className="muted-tiny">Cumulative token usage and estimated spend across sessions in this workspace.</div>
                  </div>
                  <button
                    type="button"
                    className="btn subtle tiny"
                    disabled={envPanelsLoading}
                    onClick={() => void refreshEnvPanels()}
                  >
                    <RefreshIcon size={12} /> Refresh
                  </button>
                </div>
                {usageSummary ? (
                  <div className="usage-stat-grid">
                    <div className="usage-stat-tile">
                      <span className="muted-tiny">Sessions</span>
                      <strong className="mono">{usageSummary.sessionCount}</strong>
                    </div>
                    <div className="usage-stat-tile">
                      <span className="muted-tiny">Total Tokens</span>
                      <strong className="mono">{formatCompactNumber(usageSummary.totalTokens)}</strong>
                    </div>
                    <div className="usage-stat-tile">
                      <span className="muted-tiny">Input / Output</span>
                      <strong className="mono">
                        {formatCompactNumber(usageSummary.inputTokens)} / {formatCompactNumber(usageSummary.outputTokens)}
                      </strong>
                    </div>
                    <div className="usage-stat-tile">
                      <span className="muted-tiny">Cache Read</span>
                      <strong className="mono">{formatCompactNumber(usageSummary.cacheReadTokens)}</strong>
                    </div>
                    <div className="usage-stat-tile accent">
                      <span className="muted-tiny">Estimated Cost</span>
                      <strong className="mono">${usageSummary.estimatedUsd.toFixed(4)}</strong>
                    </div>
                  </div>
                ) : (
                  <div className="muted-tiny">No token usage recorded for this workspace yet.</div>
                )}
              </div>

              {/* Card 5: Workspace Trust */}
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <div className="connector-title-wrap">
                      <strong>5. Workspace Trust</strong>
                      <span className={`badge ${trustInfo?.trusted ? 'allow' : 'warn'}`}>
                        {trustInfo?.trusted ? 'Trusted' : 'Untrusted'}
                      </span>
                    </div>
                    <div className="muted-tiny mono">{trustInfo?.workspace ?? settings?.workspace ?? ''}</div>
                  </div>
                  <button
                    type="button"
                    className={`btn ${trustInfo?.trusted ? 'subtle' : 'primary'}`}
                    disabled={trustBusy || !trustInfo}
                    onClick={() => void handleToggleTrust(!trustInfo?.trusted)}
                  >
                    <ShieldIcon size={13} />{' '}
                    {trustBusy ? 'Updating…' : trustInfo?.trusted ? 'Revoke Trust' : 'Trust Workspace'}
                  </button>
                </div>
                <p className="card-desc">
                  Untrusted workspaces restrict automatic lifecycle hooks and workspace-local MCP subprocess execution until you explicitly mark the folder trusted.
                </p>
                {trustInfo && trustInfo.trustedWorkspaces.length > 0 && (
                  <div>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setShowTrustedList(v => !v)}
                    >
                      {showTrustedList
                        ? 'Hide trusted workspaces'
                        : `View all ${trustInfo.trustedWorkspaces.length} trusted workspace(s)`}
                    </button>
                    {showTrustedList && (
                      <div className="stack-list" style={{ marginTop: '8px' }}>
                        {trustInfo.trustedWorkspaces.map(w => (
                          <div key={w} className="resource-row mono" style={{ fontSize: '11.5px' }}>
                            <span>{w}</span>
                            {w === trustInfo.workspace && <span className="badge allow">Current</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Card 6: Background Daemon */}
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <div className="connector-title-wrap">
                      <strong>6. Background Daemon</strong>
                      {daemonStatus && (
                        <>
                          <span className="badge">{daemonStatus.manager}</span>
                          <span className={`badge ${daemonStatus.running ? 'allow' : daemonStatus.installed ? 'info' : ''}`}>
                            {daemonStatus.running ? 'Running' : daemonStatus.installed ? 'Installed (stopped)' : 'Not installed'}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="muted-tiny">
                      Keep Grantbound Studio and scheduled Automations running in the background via launchd (macOS) or systemd (Linux).
                    </div>
                  </div>
                </div>
                {daemonStatus ? (
                  <div className="form-stack">
                    <div className="muted-tiny mono">Unit path: {daemonStatus.unitPath}</div>
                    <div className="ide-snippet-box">
                      <div className="code-block-header">
                        <span>Install command ({daemonStatus.manager})</span>
                        <button
                          type="button"
                          className="icon-text-btn"
                          onClick={() => void handleCopyText('daemon-install', daemonStatus.installHint)}
                        >
                          <CopyIcon size={12} /> {copiedKey === 'daemon-install' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <pre className="code"><code>{daemonStatus.installHint}</code></pre>
                    </div>
                    <div>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setShowDaemonTemplate(v => !v)}
                      >
                        {showDaemonTemplate ? 'Hide service unit template' : 'Show generated service unit template'}
                      </button>
                      {showDaemonTemplate && (
                        <div className="ide-snippet-box" style={{ marginTop: '8px' }}>
                          <div className="code-block-header">
                            <span>{daemonStatus.unitPath}</span>
                            <button
                              type="button"
                              className="icon-text-btn"
                              onClick={() => void handleCopyText('daemon-tpl', daemonStatus.template)}
                            >
                              <CopyIcon size={12} /> {copiedKey === 'daemon-tpl' ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                          <pre className="code"><code>{daemonStatus.template}</code></pre>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="muted-tiny">Daemon status unavailable.</div>
                )}
              </div>

              {/* Card 7: Remote / Mobile PWA Pairing */}
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <div className="connector-title-wrap">
                      <strong>7. Remote &amp; Mobile PWA Pairing</strong>
                      {remotePairing && (
                        <span className={`badge ${remotePairing.loopbackOnly ? '' : 'allow'}`}>
                          {remotePairing.loopbackOnly ? 'Loopback only' : 'LAN reachable'}
                        </span>
                      )}
                      {remotePairing && (
                        <span className={`badge ${remotePairing.authRequired ? 'allow' : 'warn'}`}>
                          {remotePairing.authRequired ? 'Auth token active' : 'No auth token'}
                        </span>
                      )}
                    </div>
                    <div className="muted-tiny">
                      Connect from a phone or tablet on your local network as an installable PWA.
                    </div>
                  </div>
                </div>
                {remotePairing ? (
                  <div className="form-stack">
                    <div className="pairing-url-row">
                      <span className="muted-tiny">Server URL:</span>
                      <code className="mono">{remotePairing.url}</code>
                      <button
                        type="button"
                        className="btn subtle tiny"
                        onClick={() => void handleCopyText('pairing-primary', remotePairing.url)}
                      >
                        {copiedKey === 'pairing-primary' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                        {copiedKey === 'pairing-primary' ? 'Copied' : 'Copy Link'}
                      </button>
                    </div>
                    {remotePairing.lanUrls.length > 0 && (
                      <div className="stack-list">
                        <span className="muted-tiny">LAN URLs:</span>
                        {remotePairing.lanUrls.map(lanUrl => (
                          <div key={lanUrl} className="pairing-url-row">
                            <code className="mono">{lanUrl}</code>
                            <button
                              type="button"
                              className="btn subtle tiny"
                              onClick={() => void handleCopyText(`pairing-${lanUrl}`, lanUrl)}
                            >
                              {copiedKey === `pairing-${lanUrl}` ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
                              {copiedKey === `pairing-${lanUrl}` ? 'Copied' : 'Copy Link'}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="connector-meta-row">
                      <span className="badge mono">
                        Token hint: {remotePairing.tokenHint.configured ? (remotePairing.tokenHint.hint ?? '****') : 'not configured'}
                      </span>
                      {remotePairing.loopbackOnly && (
                        <span className="muted-tiny">
                          Restart with <code>--host 0.0.0.0 --auth-token &lt;secret&gt;</code> to accept remote LAN devices securely.
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="muted-tiny">Pairing details unavailable.</div>
                )}
              </div>
            </div>
          )}

          {/* VOICE & DICTATION (1-Click Download + Parakeet / Cohere / Whisper / CLI / Browser) */}
          {activeTab === 'voice' && (
            <div className="stack-list">
              <div className="callout-info">
                <MicIcon size={16} />
                <div>
                  <strong>Private, local microphone dictation — 1-click setup</strong>
                  <p>
                    Click <strong>Download &amp; Configure</strong> on any local speech model below to install its runtime
                    and model weights directly inside Grantbound Studio (no terminal required), then use the microphone
                    button in chat or press <code>Alt+M</code>.
                  </p>
                </div>
              </div>

              {voiceJob && isVoiceJobRunning && (
                <div className="voice-progress-wrap">
                  <div className="voice-progress-head">
                    <strong>{voiceJob.message}</strong>
                    <div className="row-actions">
                      <span className="badge mono">{voiceJob.percent}%</span>
                      <button type="button" className="btn subtle" onClick={() => void handleCancelVoiceInstall()}>
                        Cancel
                      </button>
                    </div>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${Math.max(4, voiceJob.percent)}%` }} />
                  </div>
                </div>
              )}

              {voiceJob && voiceJob.phase === 'error' && voiceJob.error && (
                <div className="alert-error">
                  <strong>Setup error ({voiceJob.modelId}):</strong> {voiceJob.error}
                </div>
              )}

              <div className="section-subhead">
                <span>One-Click Local Speech Models</span>
                <span className="muted-tiny">Downloaded to ~/.config/grantbound/voice/ and auto-configured</span>
              </div>
              <div className="card-grid">
                {voiceModels.map(m => {
                  const isInstallingThis = isVoiceJobRunning && voiceJob?.modelId === m.id;
                  const isBusy = isVoiceJobRunning || busyVoiceModelId === m.id;
                  return (
                    <div
                      key={m.id}
                      className={`panel-card voice-model-card ${m.active ? 'active-card' : ''} ${!m.supported ? 'unsupported' : ''}`}
                    >
                      <div className="form-stack">
                        <div className="panel-card-header">
                          <div className="connector-title-wrap">
                            <span className={`status-dot ${m.active ? 'ok' : m.installed ? 'warn' : 'off'}`} />
                            <strong>{m.name}</strong>
                          </div>
                          <div className="row-actions">
                            {m.recommended && <span className="badge allow">Recommended</span>}
                            <span className="badge mono">{m.sizeLabel}</span>
                          </div>
                        </div>
                        <p className="card-desc">{m.description}</p>
                      </div>

                      <div className="voice-model-footer">
                        <div className="row-actions">
                          <span className="badge">{m.provider}</span>
                          {m.installed && m.active ? (
                            <span className="badge allow">Active</span>
                          ) : m.installed ? (
                            <span className="badge">Installed</span>
                          ) : null}
                        </div>
                        <div className="row-actions">
                          {m.canDelete && !isVoiceJobRunning && (
                            <button
                              type="button"
                              className="icon-btn"
                              title="Delete downloaded model files"
                              disabled={isBusy}
                              onClick={() => void handleDeleteVoiceModel(m)}
                            >
                              <TrashIcon size={13} />
                            </button>
                          )}
                          {!m.supported ? (
                            <button type="button" className="btn subtle" disabled title={m.unsupportedReason}>
                              {m.unsupportedReason ?? 'Unsupported'}
                            </button>
                          ) : isInstallingThis ? (
                            <button type="button" className="btn subtle" disabled>
                              Installing ({voiceJob?.percent ?? 0}%)…
                            </button>
                          ) : m.installed && m.active ? (
                            <button type="button" className="btn subtle" disabled>
                              Active
                            </button>
                          ) : m.installed ? (
                            <button
                              type="button"
                              className="btn primary"
                              disabled={isBusy}
                              onClick={() => void handleUseVoiceModel(m)}
                            >
                              Use Model
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn primary"
                              disabled={isBusy}
                              onClick={() => void handleInstallVoiceModel(m.id)}
                            >
                              Download &amp; Configure
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="section-subhead">
                <span>External HTTP Servers &amp; Manual Presets</span>
                <span className="muted-tiny">For Cohere Transcribe, Speaches, NIM, or your own server</span>
              </div>
              <div className="card-grid">
                {VOICE_PRESETS.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`panel-card voice-preset-card ${voicePreset === p.id ? 'selected' : ''}`}
                    onClick={() => applyVoicePreset(p)}
                  >
                    <div className="panel-card-header">
                      <strong>{p.label}</strong>
                      <span className={`badge ${voicePreset === p.id ? 'allow' : ''}`}>{p.badge}</span>
                    </div>
                    <p className="card-desc">{p.description}</p>
                  </button>
                ))}
              </div>

              <form className="panel-card form-stack" onSubmit={e => void handleSaveVoice(e)}>
                <div className="panel-card-header">
                  <strong>Transcription Configuration</strong>
                  {voiceEngine !== 'browser' && (
                    <button
                      type="button"
                      className={`btn ${voiceTestState === 'recording' ? 'primary' : 'subtle'}`}
                      disabled={voiceTestState === 'transcribing'}
                      onClick={() => void toggleVoiceTest()}
                    >
                      <MicIcon size={13} />
                      {voiceTestState === 'recording'
                        ? 'Stop & Test Now'
                        : voiceTestState === 'transcribing'
                          ? 'Transcribing…'
                          : 'Test Microphone'}
                    </button>
                  )}
                </div>

                {voiceTestResult && (
                  <div className="callout-info">
                    <strong>Test transcript:</strong> <span>{voiceTestResult}</span>
                  </div>
                )}

                <div className="form-row-2">
                  <label className="field">
                    <span>Transcription Engine</span>
                    <select
                      value={voiceEngine}
                      onChange={e => {
                        voiceDirtyRef.current = true;
                        setVoiceEngine(e.target.value as VoiceEngineKind);
                      }}
                    >
                      <option value="local-http">Local HTTP Server (Parakeet / Cohere / Whisper / Speaches)</option>
                      <option value="local-cli">Local CLI Binary (parakeet-mlx / whisper-cli / mlx_whisper)</option>
                      <option value="custom-cmd">Custom Local Command (any model script)</option>
                      <option value="browser">Browser Built-in Speech Recognition</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Language</span>
                    <input
                      value={voiceLanguage}
                      onChange={e => {
                        voiceDirtyRef.current = true;
                        setVoiceLanguage(e.target.value);
                      }}
                      placeholder="auto, en, es, fr, de, ja..."
                    />
                  </label>
                </div>

                {voiceEngine === 'local-http' && (
                  <>
                    <div className="form-row-2">
                      <label className="field">
                        <span>Endpoint URL</span>
                        <input
                          value={voiceEndpoint}
                          onChange={e => {
                            voiceDirtyRef.current = true;
                            setVoiceEndpoint(e.target.value);
                          }}
                          placeholder="http://127.0.0.1:8000/v1/audio/transcriptions"
                          required
                        />
                      </label>
                      <label className="field">
                        <span>Model Name</span>
                        <input
                          value={voiceModel}
                          onChange={e => {
                            voiceDirtyRef.current = true;
                            setVoiceModel(e.target.value);
                          }}
                          placeholder="nvidia/parakeet-tdt-0.6b-v2, whisper-1, cohere-transcribe"
                        />
                      </label>
                    </div>
                    <label className="field">
                      <span>Optional Auth Secret Name <em className="muted">(from Secrets Vault, allow target <code>voice:transcribe</code>)</em></span>
                      <input
                        value={voiceApiKeySecret}
                        onChange={e => {
                          voiceDirtyRef.current = true;
                          setVoiceApiKeySecret(e.target.value);
                        }}
                        placeholder="Leave blank for unauthenticated local servers"
                      />
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={voiceAllowRemote}
                        onChange={e => {
                          voiceDirtyRef.current = true;
                          setVoiceAllowRemote(e.target.checked);
                        }}
                      />
                      <span>Allow non-loopback HTTPS remote endpoint (required for remote STT servers)</span>
                    </label>
                  </>
                )}

                {voiceEngine === 'local-cli' && (
                  <div className="form-row-2">
                    <label className="field">
                      <span>CLI Binary</span>
                      <input
                        value={voiceBinary}
                        onChange={e => {
                          voiceDirtyRef.current = true;
                          setVoiceBinary(e.target.value);
                        }}
                        placeholder="parakeet-mlx, whisper-cli, mlx_whisper, or whisper"
                        required
                      />
                    </label>
                    <label className="field">
                      <span>Model ID or ggml Model Path <em className="muted">(optional)</em></span>
                      <input
                        value={isGgmlWhisperBinary(voiceBinary) ? voiceModelPath : voiceModel}
                        onChange={e => {
                          voiceDirtyRef.current = true;
                          if (isGgmlWhisperBinary(voiceBinary)) {
                            setVoiceModelPath(e.target.value);
                          } else {
                            setVoiceModel(e.target.value);
                          }
                        }}
                        placeholder={
                          isGgmlWhisperBinary(voiceBinary)
                            ? '/path/to/ggml-base.en.bin'
                            : 'mlx-community/parakeet-tdt-0.6b-v2'
                        }
                      />
                    </label>
                  </div>
                )}

                {voiceEngine === 'custom-cmd' && (
                  <label className="field">
                    <span>Command Template <em className="muted">(use <code>{'{file}'}</code> for recorded WAV path; executed without shell)</em></span>
                    <input
                      value={voiceCommand}
                      onChange={e => {
                        voiceDirtyRef.current = true;
                        setVoiceCommand(e.target.value);
                      }}
                      placeholder="python3 /path/to/transcribe.py {file}"
                      required
                    />
                  </label>
                )}

                <div className="form-footer">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={voiceAutoSend}
                      onChange={e => {
                        voiceDirtyRef.current = true;
                        setVoiceAutoSend(e.target.checked);
                      }}
                    />
                    <span>Automatically send chat message after transcription</span>
                  </label>
                  <button type="submit" className="btn primary">Save Voice Settings</button>
                </div>
              </form>

              {detectedVoiceBins.length > 0 && (
                <div className="panel-card">
                  <div className="panel-card-header">
                    <strong>Detected Local Speech CLIs</strong>
                  </div>
                  <div className="card-grid">
                    {detectedVoiceBins.map(bin => (
                      <div key={bin.binary} className="rule-card">
                        <div className="rule-card-body">
                          <div className="connector-title-wrap">
                            <span className={`status-dot ${bin.available ? 'ok' : 'off'}`} />
                            <strong>{bin.label}</strong>
                          </div>
                          <div className="muted-tiny mono">
                            {bin.available ? `${bin.binary} ready on PATH` : `${bin.binary} not installed`}
                          </div>
                        </div>
                        {bin.available && (
                          <button
                            type="button"
                            className={`btn ${voiceEngine === 'local-cli' && voiceBinary === bin.binary ? 'primary' : 'subtle'}`}
                            onClick={async () => {
                              setFormError(null);
                              setVoiceEngine('local-cli');
                              setVoiceBinary(bin.binary);
                              try {
                                await onUpdateSettings({
                                  voice: {
                                    ...currentVoicePayload(),
                                    engine: 'local-cli',
                                    binaryPath: bin.binary,
                                  },
                                });
                                voiceDirtyRef.current = false;
                                flash(`Switched dictation to ${bin.label}.`);
                              } catch (err) {
                                setFormError(err instanceof Error ? err.message : `Failed to activate ${bin.label}`);
                              }
                            }}
                          >
                            {voiceEngine === 'local-cli' && voiceBinary === bin.binary ? 'Active' : 'Use'}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* PERMISSIONS & ALLOWLIST */}
          {activeTab === 'permissions' && (
            <div className="stack-list">
              {/* Plain-English 2-Step Guide */}
              <div className="callout-info guide-callout">
                <ShieldIcon size={16} />
                <div>
                  <strong>How Permissions Work</strong>
                  <p>
                    Control what the AI agent can run automatically vs. what requires your click to approve:
                  </p>
                  <ol className="guide-steps">
                    <li>
                      <strong>Pick an Approval Mode</strong> below for new chats (you can also switch modes per chat in the chat bar).
                    </li>
                    <li>
                      <strong>Add Allowlist Rules</strong> if you want specific safe actions (like <code>npm test</code> or editing <code>src/</code>) to run automatically while everything else still asks first.
                    </li>
                  </ol>
                  <p className="muted-tiny" style={{ marginTop: '6px' }}>
                    Read-only tools (reading and searching files) always run freely. Untrusted external inputs always trigger a safety review.
                  </p>
                </div>
              </div>

              {/* Step 1: Interactive Default Approval Mode Picker */}
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <div>
                    <strong>Step 1 — Default Approval Mode for New Chats</strong>
                    <div className="muted-tiny">Click a mode to make it your workspace default. Individual chats can still switch modes in the chat bar.</div>
                  </div>
                </div>
                <div className="card-grid">
                  {ALL_APPROVAL_MODES.map(m => {
                    const isActive = defaultMode === m.id;
                    const isBusy = switchingModeId === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={`mode-select-card ${isActive ? 'selected' : ''}`}
                        disabled={switchingModeId !== null}
                        aria-pressed={isActive}
                        onClick={() => void handleQuickSwitchDefaultMode(m.id)}
                      >
                        <div className="panel-card-header">
                          <div className="connector-title-wrap">
                            <span className={`mode-dot tone-${m.tone}`} />
                            <strong>{m.label}</strong>
                          </div>
                          <div className="row-actions">
                            <span className={`badge ${isActive ? 'allow' : ''}`}>
                              {isBusy ? 'Saving…' : isActive ? 'Active default' : m.roleTag}
                            </span>
                          </div>
                        </div>
                        <p className="card-desc">{m.description}</p>
                        <div className="muted-tiny">{m.guardrailNote}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Step 2: Allowlist Rules */}
              <div className="section-subhead">
                <span>Step 2 — Allowlist Rules (Auto-Approved Actions)</span>
                <span className="muted-tiny">Used whenever a chat is in Allowlist mode</span>
              </div>

              <AllowlistEditor
                rules={allowlistRules}
                capabilities={coderView?.capabilities ?? []}
                activeSessionId={activeSessionId}
                currentDefaultMode={defaultMode as ApprovalMode}
                onSwitchToAllowlistMode={() => handleQuickSwitchDefaultMode('allowlist')}
                onCreateRule={onCreateAllowlistRule}
                onUpdateRule={onUpdateAllowlistRule}
                onDeleteRule={onDeleteAllowlistRule}
              />

              {/* Step 3: Plain-English Effective Capabilities Summary */}
              <div className="panel-card">
                <button
                  type="button"
                  className="collapse-header"
                  onClick={() => setShowCapabilities(v => !v)}
                >
                  <div className="connector-title-wrap">
                    {showCapabilities ? <ChevronDownIcon size={15} /> : <ChevronRightIcon size={15} />}
                    <strong>What the Agent Can Do Right Now ({coderView?.capabilities.length ?? 0} tools)</strong>
                  </div>
                  <span className="muted-tiny">
                    {(coderView?.capabilities ?? []).filter(c => c.obligations.length === 0).length} auto-run ·{' '}
                    {(coderView?.capabilities ?? []).filter(c => c.obligations.length > 0).length} ask first
                  </span>
                </button>
                {showCapabilities && (
                  <div className="cap-list">
                    <div className="muted-tiny">
                      Live summary of every tool available in the current chat and whether it runs automatically or pauses for your approval.
                    </div>
                    {(coderView?.capabilities ?? []).map(cap => (
                      <div key={cap.id} className="cap-row">
                        <div>
                          <div className="cap-row-title">
                            <strong>{formatCapabilityLabel(cap.id)}</strong>
                            <span className="muted-tiny mono">{cap.id}</span>
                          </div>
                          <div className="muted-tiny">{cap.description}</div>
                        </div>
                        <div className="cap-row-badges">
                          <span className={`risk-pill risk-${cap.risk}`}>{cap.risk} risk</span>
                          {cap.obligations.length === 0 ? (
                            <span className="badge allow">Runs automatically</span>
                          ) : (
                            <span className="badge warn">Asks before running</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SECRETS & VARS */}
          {activeTab === 'secrets' && (
            <div className="stack-list">
              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <strong>Encrypted Secrets Vault (AES-256-GCM)</strong>
                  <div className="row-actions">
                    <span className="badge allow">never committed to git</span>
                    <button
                      type="button"
                      className={`btn ${showDotenvImport ? 'subtle' : 'secondary'} tiny`}
                      onClick={() => {
                        setShowDotenvImport(v => !v);
                        setDotenvResult(null);
                      }}
                    >
                      <PlusIcon size={12} /> {showDotenvImport ? 'Close Import' : 'Import .env'}
                    </button>
                  </div>
                </div>
                <p className="card-desc">
                  Secrets are encrypted under <code>~/.config/grantbound/</code>, injected only into explicitly allowed
                  targets (e.g. <code>workspace.bash</code>, <code>mcp:github</code>, <code>voice:transcribe</code>), and
                  automatically redacted from tool output.
                </p>

                {showDotenvImport && (
                  <form className="policy-create-form form-stack" onSubmit={e => void handleDotenvImport(e)}>
                    <div className="panel-card-header">
                      <strong>Bulk Import from <code>.env</code></strong>
                      <span className="muted-tiny">Write-only — raw values are never echoed back</span>
                    </div>
                    <div className="form-row-2">
                      <label className="field">
                        <span>Target Scope</span>
                        <select value={dotenvScope} onChange={e => setDotenvScope(e.target.value as 'workspace' | 'global')}>
                          <option value="workspace">This workspace</option>
                          <option value="global">Global (all workspaces)</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>Allowed Targets <em className="muted">(comma-separated)</em></span>
                        <input
                          value={dotenvAllow}
                          onChange={e => setDotenvAllow(e.target.value)}
                          placeholder="workspace.bash, mcp:github"
                        />
                      </label>
                    </div>
                    <label className="field">
                      <span>Paste <code>.env</code> lines <em className="muted">(KEY=value; comments &amp; quotes supported)</em></span>
                      <textarea
                        className="mono-area"
                        rows={6}
                        value={dotenvText}
                        onChange={e => setDotenvText(e.target.value)}
                        placeholder={'# Paste .env contents\nGITHUB_TOKEN=ghp_...\nLINEAR_API_KEY=lin_api_...'}
                        required
                      />
                    </label>
                    <div className="form-footer">
                      <span className="muted-tiny">Input is scrubbed from memory immediately upon import.</span>
                      <button type="submit" className="btn primary" disabled={dotenvBusy || !dotenvText.trim()}>
                        {dotenvBusy ? 'Importing…' : 'Encrypt & Import Secrets'}
                      </button>
                    </div>
                  </form>
                )}

                {dotenvResult && (
                  <div className="callout-info" role="status">
                    <KeyIcon size={15} />
                    <div style={{ flex: 1 }}>
                      <strong>
                        Imported {dotenvResult.imported.length} secret{dotenvResult.imported.length === 1 ? '' : 's'}
                        {dotenvResult.skipped.length > 0 ? ` · ${dotenvResult.skipped.length} skipped` : ''}
                      </strong>
                      {dotenvResult.imported.length > 0 && (
                        <div className="chip-row" style={{ marginTop: '6px' }}>
                          {dotenvResult.imported.map(item => (
                            <span key={`${item.scope}:${item.name}`} className="badge allow mono">
                              {item.name} ({item.hint})
                            </span>
                          ))}
                        </div>
                      )}
                      {dotenvResult.skipped.length > 0 && (
                        <div className="stack-list" style={{ marginTop: '6px' }}>
                          {dotenvResult.skipped.map((sk, idx) => (
                            <div key={`${sk.name}-${idx}`} className="muted-tiny mono">
                              Skipped {sk.name}: {sk.reason}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                <form className="form-stack" onSubmit={e => void handleSecretSubmit(e)}>
                  <div className="form-row-2">
                    <label className="field">
                      <span>Secret Name</span>
                      <input
                        value={secName}
                        onChange={e => setSecName(e.target.value)}
                        placeholder="GITHUB_TOKEN"
                        required
                      />
                    </label>
                    <label className="field">
                      <span>Scope</span>
                      <select value={secScope} onChange={e => setSecScope(e.target.value as 'workspace' | 'global')}>
                        <option value="workspace">This workspace</option>
                        <option value="global">Global (all workspaces)</option>
                      </select>
                    </label>
                  </div>
                  <div className="form-row-2">
                    <label className="field">
                      <span>Secret Value <em className="muted">(write-only)</em></span>
                      <input
                        type="password"
                        value={secValue}
                        onChange={e => setSecValue(e.target.value)}
                        placeholder="Paste secret value"
                        required
                      />
                    </label>
                    <label className="field">
                      <span>Allowed Targets <em className="muted">(comma-separated)</em></span>
                      <input
                        value={secAllow}
                        onChange={e => setSecAllow(e.target.value)}
                        placeholder="workspace.bash, mcp:github"
                      />
                    </label>
                  </div>
                  <div className="form-footer">
                    <span className="muted-tiny">Leave targets blank for LLM provider-only keys.</span>
                    <button type="submit" className="btn primary">Save Secret</button>
                  </div>
                </form>
              </div>

              {secrets.map(s => {
                const secKey = `${s.scope}:${s.name}`;
                const isEditingTargets = editingSecretKey === secKey;
                return (
                  <div key={secKey} className="rule-card">
                    <div className="rule-card-body">
                      <div className="rule-card-title mono">{s.name}</div>
                      <div className="rule-card-meta">
                        <span className="badge">{s.scope}</span>
                        <span className="badge allow mono">{s.hint}</span>
                        {!isEditingTargets && (
                          <span className="muted-tiny">
                            Targets: {s.allow.length > 0 ? s.allow.join(', ') : 'provider-only'}
                          </span>
                        )}
                      </div>
                      {isEditingTargets && (
                        <div className="row-actions" style={{ marginTop: '6px' }}>
                          <input
                            value={editingSecretAllow}
                            onChange={e => setEditingSecretAllow(e.target.value)}
                            placeholder="workspace.bash, mcp:github (blank = provider-only)"
                            style={{ flex: 1 }}
                          />
                          <button
                            type="button"
                            className="btn primary tiny"
                            onClick={async () => {
                              if (!onUpdateSecretTargets) return;
                              setFormError(null);
                              try {
                                const allow = editingSecretAllow.split(',').map(x => x.trim()).filter(Boolean);
                                await onUpdateSecretTargets(s.name, allow, s.scope);
                                setEditingSecretKey(null);
                                flash(`Updated targets for "${s.name}".`);
                              } catch (err) {
                                setFormError(err instanceof Error ? err.message : 'Failed to update secret targets');
                              }
                            }}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            onClick={() => setEditingSecretKey(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="row-actions">
                      {onUpdateSecretTargets && !isEditingTargets && (
                        <button
                          type="button"
                          className="btn subtle"
                          onClick={() => {
                            setEditingSecretKey(secKey);
                            setEditingSecretAllow(s.allow.join(', '));
                          }}
                        >
                          <EditIcon size={13} /> Targets
                        </button>
                      )}
                      {confirmDeleteSecretKey === secKey ? (
                        <>
                          <button
                            type="button"
                            className="btn danger tiny"
                            onClick={async () => {
                              setFormError(null);
                              try {
                                await onDeleteSecret(s.name, s.scope);
                                setConfirmDeleteSecretKey(null);
                                flash(`Deleted secret "${s.name}".`);
                              } catch (err) {
                                setFormError(err instanceof Error ? err.message : `Failed to delete secret "${s.name}"`);
                              }
                            }}
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            onClick={() => setConfirmDeleteSecretKey(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn danger-outline"
                          onClick={() => setConfirmDeleteSecretKey(secKey)}
                        >
                          <TrashIcon size={13} /> Delete
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              <div className="panel-card form-stack">
                <div className="panel-card-header">
                  <strong>Plain Variables</strong>
                  <span className="badge">non-secret env &amp; templates</span>
                </div>
                <form className="form-stack" onSubmit={e => void handleVarSubmit(e)}>
                  <div className="form-row-3">
                    <input
                      value={varName}
                      onChange={e => setVarName(e.target.value)}
                      placeholder="VAR_NAME (e.g. NODE_ENV)"
                      required
                    />
                    <input
                      value={varValue}
                      onChange={e => setVarValue(e.target.value)}
                      placeholder="Value"
                      required
                    />
                    <select value={varScope} onChange={e => setVarScope(e.target.value as 'workspace' | 'global')}>
                      <option value="workspace">Workspace</option>
                      <option value="global">Global</option>
                    </select>
                  </div>
                  <div className="form-footer">
                    <span className="muted-tiny">Reference in <code>.harness/mcp.json</code> as <code>{'${var:NAME}'}</code>.</span>
                    <button type="submit" className="btn secondary">Save Variable</button>
                  </div>
                </form>
              </div>

              {vars.map(v => {
                const varKey = `${v.scope}:${v.name}`;
                return (
                  <div key={varKey} className="rule-card">
                    <div className="rule-card-body">
                      <div className="rule-card-title mono">{v.name}</div>
                      <div className="rule-card-meta">
                        <span className="badge">{v.scope}</span>
                        <span className="mono">{v.value}</span>
                      </div>
                    </div>
                    <div className="row-actions">
                      {confirmDeleteVarKey === varKey ? (
                        <>
                          <button
                            type="button"
                            className="btn danger tiny"
                            onClick={async () => {
                              setFormError(null);
                              try {
                                await onDeleteVar(v.name, v.scope);
                                setConfirmDeleteVarKey(null);
                                flash(`Deleted variable "${v.name}".`);
                              } catch (err) {
                                setFormError(err instanceof Error ? err.message : `Failed to delete variable "${v.name}"`);
                              }
                            }}
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            onClick={() => setConfirmDeleteVarKey(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn danger-outline"
                          onClick={() => setConfirmDeleteVarKey(varKey)}
                        >
                          <TrashIcon size={13} /> Delete
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* AUDIT RECEIPTS & UNDO */}
          {activeTab === 'receipts' && (
            <div className="stack-list">
              <div className="filter-row">
                <input
                  value={receiptQuery}
                  onChange={e => setReceiptQuery(e.target.value)}
                  placeholder="Filter receipts by capability, status, or reason…"
                />
                <span className="muted-tiny">
                  {filteredReceipts.length}
                  {receiptsTotal && receiptsTotal > receipts.length ? ` of ${receiptsTotal}` : ''} receipt(s)
                </span>
                <div className="row-actions">
                  {onVerifyReceipts && (
                    <button
                      type="button"
                      className="btn subtle"
                      disabled={verifyingChain}
                      onClick={async () => {
                        setFormError(null);
                        setVerifyingChain(true);
                        try {
                          const res = await onVerifyReceipts();
                          setChainVerifyResult(res);
                        } catch (err) {
                          setFormError(err instanceof Error ? err.message : 'Failed to verify receipt chain');
                        } finally {
                          setVerifyingChain(false);
                        }
                      }}
                    >
                      <ShieldIcon size={13} /> {verifyingChain ? 'Verifying…' : 'Verify Chain'}
                    </button>
                  )}
                  <a className="btn subtle" href="/api/receipts/export?format=json" download="grantbound-receipts.json">
                    Export JSON
                  </a>
                  <a className="btn subtle" href="/api/receipts/export?format=csv" download="grantbound-receipts.csv">
                    Export CSV
                  </a>
                </div>
              </div>

              {chainVerifyResult && (
                <div className={chainVerifyResult.valid ? 'callout-info' : 'alert-error'} role="status">
                  <ShieldIcon size={15} />
                  <div>
                    <strong>
                      {chainVerifyResult.valid
                        ? `Receipt hash chain verified (${chainVerifyResult.count} receipt${chainVerifyResult.count === 1 ? '' : 's'})`
                        : `Receipt hash chain integrity failed${chainVerifyResult.brokenAt !== undefined ? ` at index ${chainVerifyResult.brokenAt}` : ''}`}
                    </strong>
                    {chainVerifyResult.reason && <p>{chainVerifyResult.reason}</p>}
                  </div>
                </div>
              )}

              {filteredReceipts.length === 0 ? (
                <div className="empty-card">No Grantbound execution receipts recorded yet.</div>
              ) : (
                <>
                  {filteredReceipts.map(rec => (
                    <div key={rec.id} className="rule-card">
                      <div className="rule-card-body">
                        <div className="rule-card-title">
                          {formatCapabilityLabel(rec.capability)}{' '}
                          <span className="muted-tiny mono">({rec.capability})</span>
                        </div>
                        <div className="rule-card-meta">
                          <span className={`badge ${rec.status === 'succeeded' ? 'allow' : 'danger'}`}>{rec.status}</span>
                          {rec.reversedAt && <span className="badge">reversed</span>}
                          <span className="badge mono">{rec.decision.reasonCode}</span>
                          <span className="muted-tiny">
                            actor={rec.actor.id}
                            {rec.approvedBy ? ` · approvedBy=${rec.approvedBy}` : ''}
                            {' · '}{formatRelativeTime(rec.createdAt)}
                          </span>
                        </div>
                      </div>
                      {rec.reversibleBy && rec.status === 'succeeded' && !rec.reversedAt && (
                        <button
                          type="button"
                          className="btn subtle"
                          disabled={Boolean(undoingReceiptId)}
                          onClick={async () => {
                            setUndoingReceiptId(rec.id);
                            try {
                              await onReverseReceipt(rec.id);
                            } finally {
                              setUndoingReceiptId(null);
                            }
                          }}
                        >
                          <UndoIcon size={13} /> {undoingReceiptId === rec.id ? 'Undoing…' : 'Undo'}
                        </button>
                      )}
                    </div>
                  ))}
                  {receiptsHasMore && onLoadMoreReceipts && (
                    <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
                      <button
                        type="button"
                        className="btn subtle"
                        disabled={loadingMoreReceipts}
                        onClick={async () => {
                          setLoadingMoreReceipts(true);
                          try {
                            await onLoadMoreReceipts();
                          } finally {
                            setLoadingMoreReceipts(false);
                          }
                        }}
                      >
                        {loadingMoreReceipts ? 'Loading older receipts…' : `Load older receipts (${receipts.length} of ${receiptsTotal ?? '?'})`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* ADVANCED: POLICIES CATALOG, DELEGATIONS, RESOURCES */}
          {activeTab === 'advanced' && (() => {
            const QUICK_TOOL_SWITCHES: Array<{ resourceId: string; title: string; subtitle: string }> = [
              { resourceId: 'workspace.bash', title: 'Run Shell Commands', subtitle: 'Terminal commands (npm, git, tests, etc.)' },
              { resourceId: 'workspace.exec', title: 'Execute Scripts', subtitle: 'Run workspace scripts directly' },
              { resourceId: 'workspace.write', title: 'Write & Create Files', subtitle: 'Create new files or overwrite existing ones' },
              { resourceId: 'workspace.edit', title: 'Edit Existing Files', subtitle: 'Apply targeted edits to project files' },
              { resourceId: 'harness.subagent.create', title: 'Create Subagents', subtitle: 'Define new specialized helper agents' },
              { resourceId: 'harness.subagent.run', title: 'Run Subagents', subtitle: 'Delegate tasks to helper subagents' },
            ];
            const quickSwitchRows = QUICK_TOOL_SWITCHES
              .map(sw => ({
                ...sw,
                entry: effectiveCatalog.find(
                  e => e.category === 'capability' && e.policy.resource.id === sw.resourceId && !e.protected,
                ),
              }))
              .filter((r): r is typeof r & { entry: PolicyCatalogEntryDto } => Boolean(r.entry));

            const CATEGORY_LABELS: Record<'all' | PolicyCategory, string> = {
              all: 'All types',
              capability: 'Tools',
              guardrail: 'Safety Guardrails',
              resource: 'Workspace Files',
              mode: 'Chat Mode',
              allowlist: 'Allowlist',
              custom: 'Custom',
            };

            const filteredResources = resources.filter(res => {
              if (resourceSensitivityFilter !== 'all' && res.sensitivity !== resourceSensitivityFilter) return false;
              const q = resourceQuery.trim().toLowerCase();
              if (!q) return true;
              return (
                res.id.toLowerCase().includes(q)
                || res.type.toLowerCase().includes(q)
                || res.sensitivity.toLowerCase().includes(q)
              );
            });
            const visibleResources = showAllResources ? filteredResources : filteredResources.slice(0, 12);

            const currentOpsSet = new Set(
              newPolOperations.split(',').map(s => s.trim()).filter(Boolean),
            );
            const toggleCustomOp = (op: string) => {
              const next = new Set(currentOpsSet);
              if (next.has(op)) next.delete(op);
              else next.add(op);
              setNewPolOperations([...next].join(', '));
            };

            return (
              <div className="stack-list">
                {/* Plain-English Guide: What is this page & do I need it? */}
                <div className="callout-info guide-callout">
                  <InfoIcon size={16} />
                  <div>
                    <strong>What are Policies &amp; Resources? (Advanced Controls)</strong>
                    <p>
                      For everyday work, <strong>you don&apos;t need to change anything here</strong> — use{' '}
                      <button
                        type="button"
                        className="inline-link-btn"
                        onClick={() => onSelectTab('permissions')}
                      >
                        Permissions &amp; Allowlist
                      </button>{' '}
                      to control when the agent asks before running tools.
                    </p>
                    <ul className="guide-bullets">
                      <li>
                        <strong>Policies</strong> are the underlying Grantbound firewall rules checked on every tool call. Use them to <strong>turn off a tool completely</strong> (like blocking shell commands) or write custom allow/deny rules.
                      </li>
                      <li>
                        <strong>Resources</strong> are the files, memories, and chats in this project that Grantbound automatically indexes and tags by sensitivity. They are <strong>read-only inventory</strong> — no setup needed.
                      </li>
                    </ul>
                  </div>
                </div>

                {/* Quick Tool Kill-Switches */}
                {quickSwitchRows.length > 0 && (
                  <div className="panel-card form-stack">
                    <div className="panel-card-header">
                      <div>
                        <strong>Quick Tool Controls</strong>
                        <div className="muted-tiny">
                          Turn major agent capabilities completely on or off for this project. Disabling a tool blocks the agent from using it in any mode.
                        </div>
                      </div>
                      {missingBuiltInCount > 0 && (
                        <button
                          type="button"
                          className="btn subtle"
                          disabled={busyPolicyId !== null}
                          onClick={() => void handleRestoreDefaults()}
                        >
                          <UndoIcon size={13} /> Restore Defaults ({missingBuiltInCount})
                        </button>
                      )}
                    </div>
                    <div className="card-grid">
                      {quickSwitchRows.map(({ resourceId, title, subtitle, entry }) => {
                        const isBusy = busyPolicyId === entry.id || busyPolicyId === '__restore_defaults__';
                        return (
                          <div key={resourceId} className={`tool-switch-card ${entry.active ? '' : 'disabled'}`}>
                            <div className="tool-switch-info">
                              <div className="connector-title-wrap">
                                <span className={`status-dot ${entry.active ? 'ok' : 'err'}`} />
                                <strong>{title}</strong>
                              </div>
                              <div className="muted-tiny">{subtitle}</div>
                            </div>
                            <button
                              type="button"
                              className={`btn tiny ${entry.active ? 'subtle' : 'primary'}`}
                              disabled={isBusy}
                              onClick={() => void handleTogglePolicy(entry)}
                            >
                              {isBusy ? '…' : entry.active ? 'Disable' : 'Re-enable'}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {delegations.length > 0 && (
                  <div className="panel-card form-stack">
                    <div>
                      <strong>Active Subagent Delegations ({delegations.length})</strong>
                      <div className="muted-tiny">Temporary permissions handed from one agent to a helper subagent.</div>
                    </div>
                    {delegations.map(g => (
                      <div key={g.id} className="rule-card">
                        <div className="rule-card-body">
                          <div className="rule-card-title mono">{g.from.id} → {g.to.id}</div>
                          <div className="muted-tiny">{formatCapabilityLabel(g.capability)} ({g.capability}) · ops: {g.operations.join(', ')}</div>
                        </div>
                        <button
                          type="button"
                          className="btn danger-outline"
                          onClick={async () => {
                            setFormError(null);
                            try {
                              await onRevokeDelegation(g.id);
                              flash(`Revoked delegation ${g.id}.`);
                            } catch (err) {
                              setFormError(err instanceof Error ? err.message : 'Failed to revoke delegation');
                            }
                          }}
                        >
                          Revoke
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Policy Rule Table & Custom Rule Builder */}
                <div className="panel-card form-stack">
                  <div className="panel-card-header">
                    <div>
                      <strong>All Policy Rules ({activePolicyCount} active{removedPolicyCount > 0 ? ` · ${removedPolicyCount} disabled` : ''})</strong>
                      <div className="muted-tiny">
                        Inspect every active Grantbound rule, disable or restore built-in rules, or add a custom allow/deny rule.
                      </div>
                    </div>
                    <div className="row-actions">
                      {missingBuiltInCount > 0 && (
                        <button
                          type="button"
                          className="btn subtle"
                          disabled={busyPolicyId !== null}
                          onClick={() => void handleRestoreDefaults()}
                        >
                          <UndoIcon size={13} /> Restore Defaults ({missingBuiltInCount})
                        </button>
                      )}
                      <button
                        type="button"
                        className={`btn ${showAddPolicyForm ? 'subtle' : 'primary'}`}
                        onClick={() => setShowAddPolicyForm(v => !v)}
                      >
                        <PlusIcon size={13} /> {showAddPolicyForm ? 'Cancel' : 'Add Custom Rule'}
                      </button>
                    </div>
                  </div>

                  {showAddPolicyForm && (
                    <form className="policy-create-form form-stack" onSubmit={e => void handleCreateCustomPolicy(e)}>
                      <div className="settings-sub-section">
                        <div className="settings-sub-label">Start from a template</div>
                        <div className="chip-row">
                          <button
                            type="button"
                            className="chip-btn"
                            onClick={() => {
                              setNewPolEffect('deny');
                              setNewPolPrincipalMode('agent:coder');
                              setNewPolPrincipal('agent:coder');
                              setNewPolResourceId('workspace.bash');
                              setNewPolOperations('execute');
                              setNewPolPriority('35');
                            }}
                          >
                            Block shell commands
                          </button>
                          <button
                            type="button"
                            className="chip-btn"
                            onClick={() => {
                              setNewPolEffect('deny');
                              setNewPolPrincipalMode('agent:coder');
                              setNewPolPrincipal('agent:coder');
                              setNewPolResourceId('artifact:file:**');
                              setNewPolOperations('create, update, delete');
                              setNewPolPriority('35');
                            }}
                          >
                            Make workspace read-only
                          </button>
                          <button
                            type="button"
                            className="chip-btn"
                            onClick={() => {
                              setNewPolEffect('allow');
                              setNewPolPrincipalMode('agent:coder');
                              setNewPolPrincipal('agent:coder');
                              setNewPolResourceId('workspace.read');
                              setNewPolOperations('discover, inspect, execute');
                              setNewPolPriority('15');
                            }}
                          >
                            Allow a tool
                          </button>
                        </div>
                      </div>

                      <div className="form-row-2">
                        <label className="field">
                          <span>Effect (Allow or Block?)</span>
                          <select
                            value={newPolEffect}
                            onChange={e => setNewPolEffect(e.target.value as 'allow' | 'deny')}
                          >
                            <option value="deny">Deny — Block this action</option>
                            <option value="allow">Allow — Permit this action</option>
                          </select>
                        </label>
                        <label className="field">
                          <span>Who does this apply to?</span>
                          <select
                            value={newPolPrincipalMode}
                            onChange={e => {
                              const mode = e.target.value as 'agent:coder' | 'type:agent' | '__custom__';
                              setNewPolPrincipalMode(mode);
                              if (mode !== '__custom__') {
                                setNewPolPrincipal(mode);
                              } else if (newPolPrincipal === 'agent:coder' || newPolPrincipal === 'type:agent') {
                                setNewPolPrincipal('');
                              }
                            }}
                          >
                            <option value="agent:coder">Main Coding Agent (agent:coder)</option>
                            <option value="type:agent">All Agents &amp; Subagents (type:agent)</option>
                            <option value="__custom__">Custom subject ID…</option>
                          </select>
                          {newPolPrincipalMode === '__custom__' && (
                            <input
                              value={newPolPrincipal}
                              onChange={e => setNewPolPrincipal(e.target.value)}
                              placeholder="e.g. agent:reviewer"
                              required
                            />
                          )}
                        </label>
                      </div>

                      <div className="form-row-2">
                        <label className="field">
                          <span>Target Tool or Resource ID</span>
                          <input
                            list="policy-resource-suggestions"
                            value={newPolResourceId}
                            onChange={e => setNewPolResourceId(e.target.value)}
                            placeholder="workspace.bash, workspace.write, artifact:file:**"
                            required
                          />
                          <datalist id="policy-resource-suggestions">
                            {knownResourceSuggestions.map(id => (
                              <option key={id} value={id} />
                            ))}
                          </datalist>
                        </label>
                        <div className="field">
                          <span>Operations</span>
                          <div className="chip-row">
                            {['execute', 'read', 'write', 'discover', 'inspect'].map(op => (
                              <button
                                key={op}
                                type="button"
                                className={`chip-btn ${currentOpsSet.has(op) ? 'active' : ''}`}
                                onClick={() => toggleCustomOp(op)}
                              >
                                {op}
                              </button>
                            ))}
                          </div>
                          <input
                            value={newPolOperations}
                            onChange={e => setNewPolOperations(e.target.value)}
                            placeholder="execute"
                            required
                          />
                        </div>
                      </div>

                      <div className="form-row-2">
                        <label className="field">
                          <span>Rule Name / ID <em className="muted">(optional — auto-generated if blank)</em></span>
                          <input
                            value={newPolId}
                            onChange={e => setNewPolId(e.target.value)}
                            placeholder="custom-deny-workspace.bash"
                          />
                        </label>
                        <div className="field">
                          <span>Priority <em className="muted">(higher wins; max 40; safety guardrails locked at 50)</em></span>
                          <div className="input-row">
                            <input
                              type="number"
                              max={40}
                              value={newPolPriority}
                              onChange={e => setNewPolPriority(e.target.value)}
                              required
                            />
                            <div className="chip-row">
                              {[
                                ['15', 'Low (15)'],
                                ['30', 'Med (30)'],
                                ['40', 'High (40)'],
                              ].map(([val, lbl]) => (
                                <button
                                  key={val}
                                  type="button"
                                  className={`chip-btn ${newPolPriority === val ? 'active' : ''}`}
                                  onClick={() => setNewPolPriority(val!)}
                                >
                                  {lbl}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="rule-preview-box">
                        <div className="rule-preview-text">
                          <strong>Summary:</strong>{' '}
                          {newPolEffect === 'deny' ? 'Block' : 'Allow'} <code>{newPolPrincipal || 'agent:coder'}</code> from{' '}
                          <code>{newPolOperations || 'execute'}</code> on <code>{newPolResourceId || '…'}</code> (priority {newPolPriority || '35'}).
                        </div>
                        <div className="row-actions">
                          <label className="checkbox-row muted-tiny">
                            <input
                              type="checkbox"
                              checked={newPolPersist}
                              onChange={e => setNewPolPersist(e.target.checked)}
                            />
                            <span>Save across restarts</span>
                          </label>
                          <button type="submit" className="btn primary">Save Rule</button>
                        </div>
                      </div>
                    </form>
                  )}

                  <div className="filter-row">
                    <input
                      value={policyQuery}
                      onChange={e => setPolicyQuery(e.target.value)}
                      placeholder="Search rules by tool, description, or ID…"
                    />
                    <span className="muted-tiny">{filteredCatalog.length} / {effectiveCatalog.length}</span>
                  </div>

                  <div className="policy-filter-bar">
                    <div className="chip-row">
                      <button
                        type="button"
                        className={`chip-btn ${policyStatusFilter === 'all' ? 'active' : ''}`}
                        onClick={() => setPolicyStatusFilter('all')}
                      >
                        All ({effectiveCatalog.length})
                      </button>
                      <button
                        type="button"
                        className={`chip-btn ${policyStatusFilter === 'active' ? 'active' : ''}`}
                        onClick={() => setPolicyStatusFilter('active')}
                      >
                        Active ({activePolicyCount})
                      </button>
                      <button
                        type="button"
                        className={`chip-btn ${policyStatusFilter === 'removed' ? 'active' : ''}`}
                        onClick={() => setPolicyStatusFilter('removed')}
                      >
                        Disabled ({removedPolicyCount})
                      </button>
                    </div>
                    <div className="chip-row">
                      {(['all', 'capability', 'guardrail', 'resource', 'mode', 'allowlist', 'custom'] as Array<'all' | PolicyCategory>).map(cat => {
                        const count = cat === 'all'
                          ? effectiveCatalog.length
                          : effectiveCatalog.filter(e => e.category === cat).length;
                        if (cat !== 'all' && count === 0) return null;
                        return (
                          <button
                            key={cat}
                            type="button"
                            className={`chip-btn ${policyCategoryFilter === cat ? 'active' : ''}`}
                            onClick={() => setPolicyCategoryFilter(cat)}
                          >
                            {CATEGORY_LABELS[cat]} ({count})
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {filteredCatalog.length === 0 ? (
                  <div className="empty-card">No policy rules match the current filter.</div>
                ) : (
                  filteredCatalog.map(entry => {
                    const p = entry.policy;
                    const ops = Array.isArray(p.operation) ? p.operation.join(', ') : p.operation;
                    const principalText =
                      typeof p.principal?.id === 'string'
                        ? p.principal.id
                        : typeof p.principal?.type === 'string'
                          ? `type:${p.principal.type}`
                          : 'any';
                    const isBusy = busyPolicyId === entry.id || busyPolicyId === '__restore_defaults__';
                    const isProtected = Boolean(
                      entry.protected
                      || entry.id.startsWith('external-input-guard-')
                      || entry.id.startsWith('prompt-injection-guard-')
                      || entry.id.endsWith('-owner-all'),
                    );
                    return (
                      <div
                        key={entry.id}
                        className={`rule-card ${entry.active ? '' : 'inactive'}`}
                      >
                        <div className="rule-card-body">
                          <div className="connector-title-wrap">
                            <span className={`status-dot ${entry.active ? 'ok' : 'off'}`} />
                            <span className="rule-card-title">{entry.label}</span>
                            <span className={`badge ${entry.active ? 'allow' : ''}`}>
                              {entry.active ? 'Active' : 'Disabled'}
                            </span>
                            <span className="badge">{CATEGORY_LABELS[entry.category]}</span>
                            <span className={`badge mono ${p.effect === 'deny' ? 'danger' : ''}`}>
                              {p.effect} · P{p.priority}
                            </span>
                            {isProtected && <span className="badge warn">Safety lock</span>}
                          </div>
                          <div className="muted-tiny">{entry.description}</div>
                          <div className="rule-card-meta">
                            <code className="policy-id-chip">{p.id}</code>
                            <span className="muted-tiny mono">
                              {principalText} · {ops} → {p.resource.id}
                            </span>
                            {(p.obligations?.length ?? 0) > 0 && (
                              <span className="badge warn">
                                {p.obligations!.map(o => o.type.replace(/_/g, ' ')).join(', ')}
                              </span>
                            )}
                          </div>
                        </div>
                        {isProtected ? (
                          <button
                            type="button"
                            className="btn subtle"
                            disabled
                            title="Core safety guardrails and owner policies are locked so they cannot be accidentally disabled"
                          >
                            <ShieldIcon size={13} /> Locked
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`btn ${entry.active ? 'subtle' : 'primary'}`}
                            disabled={isBusy}
                            onClick={() => void handleTogglePolicy(entry)}
                          >
                            {entry.active ? (
                              'Disable'
                            ) : (
                              <>
                                <PlusIcon size={13} /> Re-enable
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    );
                  })
                )}

                {/* Explained, Filterable Read-Only Resources Inventory */}
                <div className="panel-card form-stack">
                  <div className="form-stack" style={{ gap: '4px' }}>
                    <div className="connector-title-wrap">
                      <strong>Tracked Workspace Resources ({resources.length})</strong>
                      <span className="badge">Read-only</span>
                    </div>
                    <div className="muted-tiny">
                      Read-only inventory of tools, project files, memories, and chats automatically discovered by Grantbound and tagged by sensitivity so policies can guard sensitive items.
                    </div>
                  </div>

                  {resources.length > 0 && (
                    <>
                      <div className="filter-row">
                        <input
                          value={resourceQuery}
                          onChange={e => setResourceQuery(e.target.value)}
                          placeholder="Filter resources by path, type, or sensitivity…"
                        />
                        <span className="muted-tiny">{filteredResources.length} / {resources.length}</span>
                      </div>

                      <div className="chip-row">
                        <button
                          type="button"
                          className={`chip-btn ${resourceSensitivityFilter === 'all' ? 'active' : ''}`}
                          onClick={() => setResourceSensitivityFilter('all')}
                        >
                          All ({resources.length})
                        </button>
                        {Array.from(new Set(resources.map(r => r.sensitivity))).sort().map(sens => {
                          const count = resources.filter(r => r.sensitivity === sens).length;
                          return (
                            <button
                              key={sens}
                              type="button"
                              className={`chip-btn ${resourceSensitivityFilter === sens ? 'active' : ''}`}
                              onClick={() => setResourceSensitivityFilter(sens)}
                            >
                              {sens.charAt(0).toUpperCase() + sens.slice(1)} ({count})
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}

                  {filteredResources.length === 0 ? (
                    <div className="empty-card">
                      {resources.length === 0
                        ? 'No workspace resources indexed yet. Files and memories appear here automatically as you work.'
                        : 'No tracked resources match this filter.'}
                    </div>
                  ) : (
                    <div className="stack-list">
                      {visibleResources.map(res => (
                        <div key={res.id} className="resource-row">
                          <div className="rule-card-body">
                            <div className="resource-row-id mono">{res.id}</div>
                            {res.owner && <div className="muted-tiny">owner: {res.owner}</div>}
                          </div>
                          <div className="row-actions">
                            <span className="badge">{res.type}</span>
                            <span className={`badge ${res.sensitivity === 'restricted' ? 'danger' : res.sensitivity === 'internal' ? 'warn' : ''}`}>
                              {res.sensitivity}
                            </span>
                          </div>
                        </div>
                      ))}
                      {filteredResources.length > 12 && (
                        <div style={{ display: 'flex', justifyContent: 'center', paddingTop: '4px' }}>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            onClick={() => setShowAllResources(v => !v)}
                          >
                            {showAllResources
                              ? 'Show fewer resources'
                              : `Show all ${filteredResources.length} tracked resources`}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    </div>
  );
}
