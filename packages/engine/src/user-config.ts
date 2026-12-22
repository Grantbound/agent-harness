import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { detectLocalCliProviders, type CliProviderKind, type DetectedCliProvider } from './cli-provider.js';
import type { ApprovalMode } from './grants.js';
import { detectOsSandbox, type OsSandboxKind } from './sandbox.js';
import { detectLocalVoiceBinaries, type DetectedVoiceBinary, type VoiceConfig } from './voice.js';

export type ProviderKind = 'openai' | 'anthropic' | CliProviderKind;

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

export function redactUserConfig(config: UserConfig): Record<string, unknown> {
  return {
    ...config,
    ...(config.apiKey
      ? { apiKey: config.apiKey.length > 8 ? `${config.apiKey.slice(0, 4)}...${config.apiKey.slice(-4)}` : '****' }
      : {}),
  };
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
  const customBins = (userCfg.provider === 'claude-cli' || userCfg.provider === 'codex-cli') && userCfg.cliPath
    ? { [userCfg.provider]: userCfg.cliPath }
    : undefined;

  const probeKey = `${env.PATH ?? ''}|${env.GRANTBOUND_CONFIG_DIR ?? ''}|${env.XDG_CONFIG_HOME ?? ''}|${customBins ? JSON.stringify(customBins) : ''}`;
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
    detectedClis = detectLocalCliProviders(customBins);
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
  const isCliProvider = userCfg.provider === 'claude-cli' || userCfg.provider === 'codex-cli';
  const cliReady = isCliProvider && Boolean(detectedClis.find(c => c.id === userCfg.provider && c.available));
  const hasEnvKey = Boolean(env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY);
  const isLoopbackBaseUrl = Boolean(
    userCfg.baseUrl && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(userCfg.baseUrl.trim()),
  );
  const hasCfgKey = Boolean(userCfg.apiKey || (userCfg.provider !== 'anthropic' && isLoopbackBaseUrl));
  const hasVaultKey = Boolean(
    sm.getSecretForTarget('OPENAI_API_KEY', 'internal:provider')
    || sm.getSecretForTarget('ANTHROPIC_API_KEY', 'internal:provider'),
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
