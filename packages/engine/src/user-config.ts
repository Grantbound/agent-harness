import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import {
  detectLocalCliProviders,
  validateCliBinaryPath,
  type CliProviderKind,
  type DetectedCliProvider,
} from './cli-provider.js';
import { DEFAULT_MODEL } from './constants.js';
import type { ApprovalMode } from './grants.js';
import { detectOsSandbox, type OsSandboxKind } from './sandbox.js';
import { normalizeThinkingLevel, type ThinkingLevel } from './thinking.js';
import { detectLocalVoiceBinaries, type DetectedVoiceBinary, type VoiceConfig } from './voice.js';

export type ProviderKind = 'openai' | 'anthropic' | CliProviderKind;

export interface ModelProfile {
  /** Stable identifier slug used by CLI (`--model <id>`), TUI (`/model <id>`), and Studio (`modelId`). */
  id: string;
  /** Human-friendly display name shown in selectors. */
  label: string;
  provider: ProviderKind;
  /** Wire model name passed to the provider (may be empty for CLI default). */
  model: string;
  /** Optional custom OpenAI-compatible or Anthropic base URL. */
  baseUrl?: string;
  /** Optional custom binary path for `claude-cli` / `codex-cli`. */
  cliPath?: string;
  /** Legacy/manual plaintext API key fallback (always redacted; UI & CLI store keys in encrypted vault via `apiKeySecret`). */
  apiKey?: string;
  /** Optional global encrypted vault secret name (e.g. `MODEL_API_KEY_GEMINI_PRO` or `OPENROUTER_API_KEY`). */
  apiKeySecret?: string;
  /** Default thinking level when this model profile is selected. */
  defaultThinking?: ThinkingLevel;
  maxOutputTokens?: number;
  contextWindow?: number;
}

export interface ConfiguredModelSummary {
  id: string;
  label: string;
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  cliPath?: string;
  apiKeySecret?: string;
  hasApiKey: boolean;
  defaultThinking?: ThinkingLevel;
  maxOutputTokens?: number;
  contextWindow?: number;
  isDefault: boolean;
  configured: boolean;
  source: 'profile' | 'legacy' | 'env';
}

export interface UserConfig {
  provider?: ProviderKind;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  cliPath?: string;
  reasoningEffort?: string;
  maxOutputTokens?: number;
  contextWindow?: number;
  maxTurns?: number;
  postEditCommand?: string;
  verifyOnStopCommand?: string;
  approvalMode?: ApprovalMode;
  osSandbox?: 'auto' | 'strict' | 'off';
  defaultPort?: number;
  recentWorkspaces?: string[];
  theme?: 'dark' | 'light';
  voice?: VoiceConfig;
  /** Multi-model profiles selectable per message in CLI, TUI, and Studio GUI. */
  models?: ModelProfile[];
  /** Default profile ID from `models`. */
  defaultModelId?: string;
}

const VALID_PROVIDERS = new Set<ProviderKind>(['openai', 'anthropic', 'claude-cli', 'codex-cli']);
const LOOPBACK_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

export function isLoopbackBaseUrl(url?: string): boolean {
  return Boolean(url && LOOPBACK_URL_RE.test(url.trim()));
}

export function normalizeModelProfileId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!slug || !/^[a-z0-9]/.test(slug)) {
    throw new Error('INVALID_MODEL_ID: Model profile ID must start with a letter or digit');
  }
  if (slug === 'default') {
    throw new Error('INVALID_MODEL_ID: "default" is reserved; choose a descriptive ID like "claude-opus" or "gpt-fast"');
  }
  return slug;
}

export function modelProfileSecretName(profileId: string): string {
  const suffix = profileId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return `MODEL_API_KEY_${suffix || 'CUSTOM'}`;
}

function defaultProfileLabel(provider: ProviderKind, model: string, baseUrl?: string): string {
  const providerTitle =
    provider === 'anthropic'
      ? 'Anthropic'
      : provider === 'claude-cli'
        ? 'Claude CLI'
        : provider === 'codex-cli'
          ? 'Codex CLI'
          : baseUrl && /generativelanguage\.googleapis\.com/i.test(baseUrl)
            ? 'Gemini'
            : baseUrl && /openrouter\.ai/i.test(baseUrl)
              ? 'OpenRouter'
              : isLoopbackBaseUrl(baseUrl)
                ? 'Local'
                : 'OpenAI';
  return model.trim() ? `${model.trim()} (${providerTitle})` : providerTitle;
}

function sanitizeModelProfile(input: Omit<ModelProfile, 'id'> & { id?: string }, existingIds: Set<string>): ModelProfile {
  if (!VALID_PROVIDERS.has(input.provider)) {
    throw new Error(`INVALID_PROVIDER: expected openai, anthropic, claude-cli, or codex-cli`);
  }
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const isCli = input.provider === 'claude-cli' || input.provider === 'codex-cli';
  const baseUrl = !isCli && typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  const rawCliPath = isCli && typeof input.cliPath === 'string' ? input.cliPath.trim() : '';
  const cliPath = rawCliPath ? validateCliBinaryPath(rawCliPath) : '';
  const label = (typeof input.label === 'string' ? input.label.trim() : '') || defaultProfileLabel(input.provider, model, baseUrl || undefined);

  let id: string;
  if (input.id && input.id.trim()) {
    id = normalizeModelProfileId(input.id);
  } else {
    const seed = `${input.provider}-${model || label}`
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 56) || input.provider;
    let candidate = seed === 'default' ? `${input.provider}-model` : seed;
    let n = 2;
    while (existingIds.has(candidate)) {
      candidate = `${seed}-${n++}`;
    }
    id = normalizeModelProfileId(candidate);
  }

  let defaultThinking: ThinkingLevel | undefined;
  if (input.defaultThinking !== undefined && String(input.defaultThinking).trim() !== '') {
    const normalized = normalizeThinkingLevel(String(input.defaultThinking));
    if (!normalized) {
      throw new Error(`INVALID_THINKING_LEVEL: expected default, off, low, medium, high, or max`);
    }
    if (normalized !== 'default') {
      defaultThinking = normalized;
    }
  }

  const maxOutputTokens =
    typeof input.maxOutputTokens === 'number' && Number.isFinite(input.maxOutputTokens) && input.maxOutputTokens > 0
      ? Math.min(262_144, Math.floor(input.maxOutputTokens))
      : undefined;
  const contextWindow =
    typeof input.contextWindow === 'number' && Number.isFinite(input.contextWindow) && input.contextWindow >= 4096
      ? Math.min(4_000_000, Math.floor(input.contextWindow))
      : undefined;

  const apiKeySecret = !isCli && typeof input.apiKeySecret === 'string' && input.apiKeySecret.trim()
    ? input.apiKeySecret.trim()
    : undefined;
  const apiKey = !isCli && typeof input.apiKey === 'string' && input.apiKey.trim()
    ? input.apiKey.trim()
    : undefined;

  return {
    id,
    label,
    provider: input.provider,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(cliPath ? { cliPath } : {}),
    ...(apiKeySecret ? { apiKeySecret } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(defaultThinking ? { defaultThinking } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  };
}

export function userConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GRANTBOUND_CONFIG_DIR) return env.GRANTBOUND_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'grantbound');
  return join(homedir(), '.config', 'grantbound');
}

export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(userConfigDir(env), 'config.json');
}

export function loadUserConfigSync(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const path = userConfigPath(env);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as UserConfig;
  } catch {
    return {};
  }
}

export async function loadUserConfig(env: NodeJS.ProcessEnv = process.env): Promise<UserConfig> {
  const path = userConfigPath(env);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as UserConfig;
  } catch {
    return {};
  }
}

let configWriteQueue: Promise<unknown> = Promise.resolve();

export async function saveUserConfig(patch: Partial<UserConfig>, env: NodeJS.ProcessEnv = process.env): Promise<{ path: string; config: UserConfig }> {
  const run = async (): Promise<{ path: string; config: UserConfig }> => {
    const path = userConfigPath(env);
    const existing = await loadUserConfig(env);
    const next: UserConfig = { ...existing, ...patch };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined || v === '') {
        delete (next as Record<string, unknown>)[k];
      }
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmpPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        await chmod(tmpPath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod
      }
      await rename(tmpPath, path);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    return { path, config: next };
  };
  const nextOp = configWriteQueue.then(run, run);
  configWriteQueue = nextOp.then(() => undefined, () => undefined);
  return nextOp;
}

function legacySyncFieldsForProfile(profile: ModelProfile): Partial<UserConfig> {
  return {
    provider: profile.provider,
    model: profile.model,
    baseUrl: profile.baseUrl ?? '',
    cliPath: profile.cliPath ?? '',
  };
}

export async function upsertModelProfile(
  input: Omit<ModelProfile, 'id'> & { id?: string },
  options: { setDefault?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{ path: string; config: UserConfig; profile: ModelProfile }> {
  const env = options.env ?? process.env;
  const existing = await loadUserConfig(env);
  const current = Array.isArray(existing.models) ? [...existing.models] : [];
  const existingIds = new Set(current.map(m => m.id));
  const sanitized = sanitizeModelProfile(input, existingIds);

  const idx = current.findIndex(m => m.id === sanitized.id);
  if (idx >= 0) {
    const prev = current[idx]!;
    // Preserve prior apiKeySecret / legacy apiKey if caller didn't explicitly replace it
    current[idx] = {
      ...sanitized,
      ...(!sanitized.apiKeySecret && prev.apiKeySecret && sanitized.provider === prev.provider ? { apiKeySecret: prev.apiKeySecret } : {}),
      ...(!sanitized.apiKey && !sanitized.apiKeySecret && prev.apiKey && sanitized.provider === prev.provider ? { apiKey: prev.apiKey } : {}),
    };
  } else {
    current.push(sanitized);
  }

  const savedProfile = idx >= 0 ? current[idx]! : sanitized;
  const shouldBeDefault =
    options.setDefault === true
    || !existing.defaultModelId
    || current.length === 1
    || existing.defaultModelId === savedProfile.id;

  const patch: Partial<UserConfig> = {
    models: current,
    ...(shouldBeDefault
      ? {
          defaultModelId: savedProfile.id,
          ...legacySyncFieldsForProfile(savedProfile),
        }
      : {}),
  };

  const { path, config } = await saveUserConfig(patch, env);
  return { path, config, profile: savedProfile };
}

export async function removeModelProfile(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ removed: boolean; config: UserConfig }> {
  const existing = await loadUserConfig(env);
  const current = Array.isArray(existing.models) ? existing.models : [];
  const nextModels = current.filter(m => m.id !== id);
  if (nextModels.length === current.length) {
    return { removed: false, config: existing };
  }
  const nextDefault =
    existing.defaultModelId === id
      ? nextModels[0]?.id
      : existing.defaultModelId && nextModels.some(m => m.id === existing.defaultModelId)
        ? existing.defaultModelId
        : nextModels[0]?.id;
  const defaultProf = nextDefault ? nextModels.find(m => m.id === nextDefault) : undefined;
  const patch: Partial<UserConfig> = {
    models: nextModels.length > 0 ? nextModels : undefined,
    defaultModelId: nextDefault ?? '',
    ...(defaultProf ? legacySyncFieldsForProfile(defaultProf) : {}),
  };
  const { config } = await saveUserConfig(patch, env);
  return { removed: true, config };
}

export async function setDefaultModelProfile(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ config: UserConfig; profile: ModelProfile }> {
  const existing = await loadUserConfig(env);
  const current = Array.isArray(existing.models) ? existing.models : [];
  const target = current.find(m => m.id === id);
  if (!target) {
    throw new Error(`MODEL_NOT_FOUND: No configured model profile with id "${id}"`);
  }
  const { config } = await saveUserConfig(
    {
      defaultModelId: target.id,
      ...legacySyncFieldsForProfile(target),
    },
    env,
  );
  return { config, profile: target };
}

export async function addRecentWorkspace(workspaceDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const normalized = resolve(workspaceDir);
  const existing = await loadUserConfig(env);
  const prev = Array.isArray(existing.recentWorkspaces) ? existing.recentWorkspaces : [];
  const next = [normalized, ...prev.filter(p => p && resolve(p) !== normalized)].slice(0, 12);
  await saveUserConfig({ recentWorkspaces: next }, env);
  return next;
}

export async function removeRecentWorkspace(workspaceDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const normalized = resolve(workspaceDir);
  const existing = await loadUserConfig(env);
  const prev = Array.isArray(existing.recentWorkspaces) ? existing.recentWorkspaces : [];
  const next = prev.filter(p => p && resolve(p) !== normalized);
  await saveUserConfig({ recentWorkspaces: next }, env);
  return next;
}

function redactKeyValue(key: string): string {
  return key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : '****';
}

export function redactUserConfig(config: UserConfig): Record<string, unknown> {
  return {
    ...config,
    ...(config.apiKey ? { apiKey: redactKeyValue(config.apiKey) } : {}),
    ...(Array.isArray(config.models)
      ? {
          models: config.models.map(m => ({
            ...m,
            ...(m.apiKey ? { apiKey: redactKeyValue(m.apiKey) } : {}),
          })),
        }
      : {}),
  };
}

export async function listConfiguredModels(options: {
  config?: UserConfig;
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
  detectedClis?: DetectedCliProvider[];
} = {}): Promise<ConfiguredModelSummary[]> {
  const env = options.env ?? process.env;
  const cfg = options.config ?? (await loadUserConfig(env));
  const { SecretManager } = await import('./secrets.js');
  const sm = new SecretManager(options.workspaceRoot, env);
  const vaultOpenAi = Boolean(sm.getSecretForTarget('OPENAI_API_KEY', 'internal:provider'));
  const vaultAnthropic = Boolean(sm.getSecretForTarget('ANTHROPIC_API_KEY', 'internal:provider'));
  const hasEnvOpenAi = Boolean(env.OPENAI_API_KEY);
  const hasEnvAnthropic = Boolean(env.ANTHROPIC_API_KEY);

  const profiles = Array.isArray(cfg.models) ? cfg.models : [];
  const cliLookup = (provider: CliProviderKind, cliPath?: string): boolean => {
    if (options.detectedClis && !cliPath) {
      return Boolean(options.detectedClis.find(c => c.id === provider && c.available));
    }
    const detected = detectLocalCliProviders(cliPath ? { [provider]: cliPath } : undefined);
    return Boolean(detected.find(c => c.id === provider && c.available));
  };

  if (profiles.length > 0) {
    const activeDefaultId =
      cfg.defaultModelId && profiles.some(m => m.id === cfg.defaultModelId)
        ? cfg.defaultModelId
        : profiles[0]!.id;

    return profiles.map(p => {
      const isCli = p.provider === 'claude-cli' || p.provider === 'codex-cli';
      const hasSecretKey = Boolean(p.apiKeySecret && sm.getSecretForTarget(p.apiKeySecret, 'internal:provider'));
      const hasLegacyProviderKey =
        p.provider === 'anthropic'
          ? Boolean(p.apiKey || hasEnvAnthropic || vaultAnthropic || (cfg.provider === 'anthropic' && cfg.apiKey))
          : Boolean(p.apiKey || hasEnvOpenAi || vaultOpenAi || (cfg.provider !== 'anthropic' && cfg.apiKey));
      const hasApiKey = !isCli && (hasSecretKey || hasLegacyProviderKey);
      const configured = isCli
        ? cliLookup(p.provider as CliProviderKind, p.cliPath)
        : hasApiKey || (p.provider === 'openai' && isLoopbackBaseUrl(p.baseUrl));

      return {
        id: p.id,
        label: p.label || defaultProfileLabel(p.provider, p.model, p.baseUrl),
        provider: p.provider,
        model: p.model,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        ...(p.cliPath ? { cliPath: p.cliPath } : {}),
        ...(p.apiKeySecret ? { apiKeySecret: p.apiKeySecret } : {}),
        hasApiKey,
        ...(p.defaultThinking ? { defaultThinking: p.defaultThinking } : {}),
        ...(p.maxOutputTokens ? { maxOutputTokens: p.maxOutputTokens } : {}),
        ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}),
        isDefault: p.id === activeDefaultId,
        configured,
        source: 'profile' as const,
      };
    });
  }

  // Synthesize single default entry from legacy config or ambient environment variables
  const provider: ProviderKind =
    cfg.provider
    ?? (hasEnvAnthropic && !hasEnvOpenAi
      ? 'anthropic'
      : !hasEnvOpenAi && vaultAnthropic && !vaultOpenAi
        ? 'anthropic'
        : 'openai');
  const isCli = provider === 'claude-cli' || provider === 'codex-cli';
  const modelName =
    cfg.model
    ?? (provider === 'anthropic'
      ? (env.ANTHROPIC_MODEL ?? 'claude-opus-5-5')
      : isCli
        ? ''
        : (env.OPENAI_MODEL ?? DEFAULT_MODEL));
  const baseUrl = isCli
    ? undefined
    : (cfg.baseUrl ?? (provider === 'anthropic' ? env.ANTHROPIC_BASE_URL : env.OPENAI_BASE_URL));
  const hasApiKey = isCli
    ? false
    : provider === 'anthropic'
      ? Boolean(cfg.apiKey || hasEnvAnthropic || vaultAnthropic)
      : Boolean(cfg.apiKey || hasEnvOpenAi || vaultOpenAi);
  const configured = isCli
    ? cliLookup(provider as CliProviderKind, cfg.cliPath)
    : hasApiKey || (provider === 'openai' && isLoopbackBaseUrl(baseUrl));
  const defaultThinking = normalizeThinkingLevel(cfg.reasoningEffort);

  return [
    {
      id: 'default',
      label: defaultProfileLabel(provider, modelName, baseUrl),
      provider,
      model: modelName,
      ...(baseUrl ? { baseUrl } : {}),
      ...(cfg.cliPath ? { cliPath: cfg.cliPath } : {}),
      hasApiKey,
      ...(defaultThinking && defaultThinking !== 'default' ? { defaultThinking } : {}),
      ...(cfg.maxOutputTokens ? { maxOutputTokens: cfg.maxOutputTokens } : {}),
      ...(cfg.contextWindow ? { contextWindow: cfg.contextWindow } : {}),
      isDefault: true,
      configured,
      source: cfg.provider || cfg.model || cfg.baseUrl || cfg.apiKey ? 'legacy' : 'env',
    },
  ];
}

export interface DoctorReport {
  ok: boolean;
  nodeVersion: string;
  nodeOk: boolean;
  sqliteOk: boolean;
  osSandbox: OsSandboxKind;
  configPath: string;
  configExists: boolean;
  providerConfigured: boolean;
  providerSource: 'env' | 'config' | 'vault' | 'cli' | 'none';
  detectedClis: DetectedCliProvider[];
  detectedVoiceBinaries: DetectedVoiceBinary[];
  secretsCount: number;
  varsCount: number;
  guiBundleFound: boolean;
  warnings: string[];
}

const DOCTOR_PROBE_TTL_MS = 60_000;
const doctorProbeCache = new Map<
  string,
  {
    at: number;
    osSandbox: OsSandboxKind;
    detectedClis: DetectedCliProvider[];
    detectedVoiceBinaries: DetectedVoiceBinary[];
  }
>();

export async function runDoctor(
  options: { guiDistDir?: string; env?: NodeJS.ProcessEnv; workspaceRoot?: string; forceRefresh?: boolean } = {},
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const nodeVersion = process.versions.node;
  const [major, minor] = nodeVersion.split('.').map(Number);
  const nodeOk = (major ?? 0) > 22 || ((major ?? 0) === 22 && (minor ?? 0) >= 5);
  if (!nodeOk) warnings.push(`Node.js >= 22.5 required for built-in node:sqlite (found ${nodeVersion})`);

  let sqliteOk = false;
  try {
    await import('node:sqlite');
    sqliteOk = true;
  } catch {
    warnings.push('node:sqlite module unavailable');
  }

  const configPath = userConfigPath(env);
  const configExists = existsSync(configPath);
  const userCfg = loadUserConfigSync(env);
  const customBins: Partial<Record<CliProviderKind, string>> = {};
  if ((userCfg.provider === 'claude-cli' || userCfg.provider === 'codex-cli') && userCfg.cliPath) {
    customBins[userCfg.provider] = userCfg.cliPath;
  }
  for (const m of userCfg.models ?? []) {
    if ((m.provider === 'claude-cli' || m.provider === 'codex-cli') && m.cliPath && !customBins[m.provider]) {
      customBins[m.provider] = m.cliPath;
    }
  }
  const hasCustomBins = Object.keys(customBins).length > 0;

  const probeKey = `${env.PATH ?? ''}|${env.GRANTBOUND_CONFIG_DIR ?? ''}|${env.XDG_CONFIG_HOME ?? ''}|${hasCustomBins ? JSON.stringify(customBins) : ''}`;
  const cachedProbe = !options.forceRefresh ? doctorProbeCache.get(probeKey) : undefined;
  let osSandbox: OsSandboxKind;
  let detectedClis: DetectedCliProvider[];
  let detectedVoiceBinaries: DetectedVoiceBinary[];
  if (cachedProbe && Date.now() - cachedProbe.at < DOCTOR_PROBE_TTL_MS) {
    osSandbox = cachedProbe.osSandbox;
    detectedClis = cachedProbe.detectedClis;
    detectedVoiceBinaries = cachedProbe.detectedVoiceBinaries;
  } else {
    osSandbox = detectOsSandbox();
    detectedClis = detectLocalCliProviders(hasCustomBins ? customBins : undefined);
    detectedVoiceBinaries = detectLocalVoiceBinaries(env);
    if (doctorProbeCache.size > 16) doctorProbeCache.clear();
    doctorProbeCache.set(probeKey, { at: Date.now(), osSandbox, detectedClis, detectedVoiceBinaries });
  }
  if (osSandbox === 'none') {
    warnings.push('No OS-level sandbox detected (install bubblewrap/bwrap on Linux for --os-sandbox auto)');
  }

  const { SecretManager } = await import('./secrets.js');
  const sm = new SecretManager(options.workspaceRoot, env);
  const secretsCount = sm.listSecrets().length;
  const varsCount = sm.listVars().length;
  const profiles = Array.isArray(userCfg.models) ? userCfg.models : [];
  const isCliProvider = userCfg.provider === 'claude-cli' || userCfg.provider === 'codex-cli';
  const cliReady =
    (isCliProvider && Boolean(detectedClis.find(c => c.id === userCfg.provider && c.available)))
    || profiles.some(
      m => (m.provider === 'claude-cli' || m.provider === 'codex-cli')
        && Boolean(detectedClis.find(c => c.id === m.provider && c.available)),
    );
  const hasEnvKey = Boolean(env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY);
  const hasCfgKey = Boolean(
    userCfg.apiKey
    || (userCfg.provider !== 'anthropic' && isLoopbackBaseUrl(userCfg.baseUrl))
    || profiles.some(m => Boolean(m.apiKey || (m.provider === 'openai' && isLoopbackBaseUrl(m.baseUrl)))),
  );
  const hasVaultKey = Boolean(
    sm.getSecretForTarget('OPENAI_API_KEY', 'internal:provider')
    || sm.getSecretForTarget('ANTHROPIC_API_KEY', 'internal:provider')
    || profiles.some(m => Boolean(m.apiKeySecret && sm.getSecretForTarget(m.apiKeySecret, 'internal:provider'))),
  );
  const providerConfigured = cliReady || hasEnvKey || hasCfgKey || hasVaultKey;
  const providerSource: DoctorReport['providerSource'] = cliReady
    ? 'cli'
    : hasEnvKey
      ? 'env'
      : hasCfgKey
        ? 'config'
        : hasVaultKey
          ? 'vault'
          : 'none';
  if (!providerConfigured) {
    warnings.push('No model provider configured. Select Claude Code CLI / Codex CLI, run `grantbound login`, or add an API key in Settings.');
  }

  const guiBundleFound = options.guiDistDir ? existsSync(join(options.guiDistDir, 'index.html')) : false;
  if (options.guiDistDir && !guiBundleFound) {
    warnings.push(`GUI bundle not built at ${options.guiDistDir} (run npm run build:all)`);
  }

  return {
    ok: nodeOk && sqliteOk,
    nodeVersion,
    nodeOk,
    sqliteOk,
    osSandbox,
    configPath,
    configExists,
    providerConfigured,
    providerSource,
    detectedClis,
    detectedVoiceBinaries,
    secretsCount,
    varsCount,
    guiBundleFound,
    warnings,
  };
}

export interface DaemonSpec {
  platform: 'darwin' | 'linux';
  unitPath: string;
  content: string;
  installHint: string;
  uninstallHint: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function assertNoControlChars(label: string, value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`INVALID_DAEMON_FIELD:${label} contains control characters`);
  }
  return value;
}

function quoteSystemdArg(value: string): string {
  assertNoControlChars('ExecStart', value);
  if (/^[a-zA-Z0-9_./:@-]+$/.test(value)) return value;
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

export function generateDaemonSpec(options: {
  platform?: NodeJS.Platform;
  nodePath?: string;
  binPath: string;
  standaloneBin?: boolean;
  workspaceDir: string;
  port?: number;
  mode?: ApprovalMode;
  homeDir?: string;
  authToken?: string;
  envFilePath?: string;
  noAuth?: boolean;
}): DaemonSpec {
  const platform = options.platform === 'darwin' ? 'darwin' : 'linux';
  const home = assertNoControlChars('homeDir', (options.homeDir ?? homedir()).replace(/\\/g, '/'));
  const nodePath = assertNoControlChars('nodePath', options.nodePath ?? process.execPath);
  const binPath = assertNoControlChars('binPath', options.binPath);
  const workspaceDir = assertNoControlChars('workspaceDir', options.workspaceDir);
  const port = Number.isInteger(options.port) && (options.port ?? 0) > 0 && (options.port ?? 0) <= 65535
    ? options.port!
    : 4110;
  const mode = options.mode && ['autonomous', 'ask', 'allowlist', 'turbo'].includes(options.mode)
    ? options.mode
    : 'ask';

  if (platform === 'darwin') {
    const unitPath = posix.join(home, 'Library', 'LaunchAgents', 'dev.grantbound.studio.plist');
    const progArgs = options.standaloneBin
      ? `    <string>${escapeXml(binPath)}</string>`
      : `    <string>${escapeXml(nodePath)}</string>\n    <string>--no-warnings=ExperimentalWarning</string>\n    <string>${escapeXml(binPath)}</string>`;
    const extraArgs = options.noAuth ? '\n    <string>--no-auth</string>' : '';
    const envBlock = options.authToken
      ? `\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>GRANTBOUND_SERVER_TOKEN</key>\n    <string>${escapeXml(assertNoControlChars('authToken', options.authToken))}</string>\n  </dict>`
      : '';
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.grantbound.studio</string>
  <key>ProgramArguments</key>
  <array>
${progArgs}
    <string>serve</string>
    <string>--workspace</string>
    <string>${escapeXml(workspaceDir)}</string>
    <string>--port</string>
    <string>${port}</string>
    <string>--mode</string>
    <string>${escapeXml(mode)}</string>${extraArgs}
  </array>${envBlock}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(posix.join(home, 'Library', 'Logs', 'grantbound-studio.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(posix.join(home, 'Library', 'Logs', 'grantbound-studio.err.log'))}</string>
</dict>
</plist>
`;
    return {
      platform,
      unitPath,
      content,
      installHint: `launchctl load -w "${unitPath}"`,
      uninstallHint: `launchctl unload -w "${unitPath}" && rm -f "${unitPath}"`,
    };
  }

  const unitPath = posix.join(home, '.config', 'systemd', 'user', 'grantbound-studio.service');
  const execPrefix = options.standaloneBin
    ? quoteSystemdArg(binPath)
    : `${quoteSystemdArg(nodePath)} --no-warnings=ExperimentalWarning ${quoteSystemdArg(binPath)}`;
  const extraFlags = options.noAuth ? ' --no-auth' : '';
  const envFileLine = options.envFilePath
    ? `EnvironmentFile=${quoteSystemdArg(options.envFilePath)}\n`
    : options.authToken
      ? `Environment=GRANTBOUND_SERVER_TOKEN=${quoteSystemdArg(options.authToken)}\n`
      : '';
  const content = `[Unit]
Description=Grantbound Studio Background Server
After=network.target

[Service]
Type=simple
${envFileLine}ExecStart=${execPrefix} serve --workspace ${quoteSystemdArg(workspaceDir)} --port ${port} --mode ${mode}${extraFlags}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
  return {
    platform,
    unitPath,
    content,
    installHint: 'systemctl --user daemon-reload && systemctl --user enable --now grantbound-studio.service',
    uninstallHint: `systemctl --user disable --now grantbound-studio.service && rm -f "${unitPath}"`,
  };
}
