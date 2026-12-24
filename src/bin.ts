#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  ACP_PROTOCOL_VERSION,
  AcpServer,
  APPROVAL_MODES,
  assertValidVarName,
  generateDaemonSpec,
  listConfiguredModels,
  loadUserConfig,
  modelProfileSecretName,
  normalizeModelProfileId,
  normalizeThinkingLevel,
  redactUserConfig,
  removeModelProfile,
  runCli,
  runDoctor,
  saveUserConfig,
  SecretManager,
  setDefaultModelProfile,
  THINKING_LEVELS,
  upsertModelProfile,
  userConfigPath,
  type AcpBackend,
  type AcpContentBlock,
  type AcpStopReason,
  type ApprovalMode,
  type ProviderKind,
  type SecretScope,
  type ThinkingLevel,
  type UserConfig,
} from '@grantbound/harness-engine';

declare const __GRANTBOUND_PKG_VERSION__: string | undefined;

function resolveCliVersion(): string {
  if (typeof __GRANTBOUND_PKG_VERSION__ === 'string' && __GRANTBOUND_PKG_VERSION__.length > 0) {
    return __GRANTBOUND_PKG_VERSION__;
  }
  try {
    if (import.meta.url.startsWith('file:')) {
      const here = dirname(fileURLToPath(import.meta.url));
      for (const rel of ['../../package.json', '../package.json']) {
        const pkgPath = resolve(here, rel);
        if (existsSync(pkgPath)) {
          const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string };
          if (parsed.version && (!parsed.name || parsed.name === '@grantbound/agent-harness')) return parsed.version;
        }
      }
    }
  } catch {
    // ignore and use fallback
  }
  return '1.5.3';
}

const CLI_VERSION = resolveCliVersion();
process.env.GRANTBOUND_CLI_VERSION = CLI_VERSION;
const isSeaRuntime = process.env.GRANTBOUND_SEA === '1';

const args = process.argv.slice(2);
const verb = args[0];

function optionalFlag(flag: string): string | undefined {
  const eqPrefix = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok.startsWith(eqPrefix)) {
      const val = tok.slice(eqPrefix.length);
      return val.length > 0 ? val : undefined;
    }
    if (tok === flag) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('-')) return next;
      return undefined;
    }
  }
  return undefined;
}

function flagValue(flag: string, fallback: string): string {
  return optionalFlag(flag) ?? fallback;
}

function hasFlag(flag: string): boolean {
  return args.includes(flag);
}

function positionalArgs(rawArgs: string[], valueFlags: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i]!;
    if (valueFlags.has(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith('-')) continue;
    out.push(tok);
  }
  return out;
}

async function readSecretFromInput(promptLabel: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  return new Promise<string>((resolveVal, rejectVal) => {
    process.stdout.write(promptLabel);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (buf: Buffer) => {
      const str = buf.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData);
          if (typeof stdin.setRawMode === 'function') stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          process.stdout.write('\n');
          resolveVal(value);
          return;
        }
        if (ch === '\u0003') {
          stdin.off('data', onData);
          if (typeof stdin.setRawMode === 'function') stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          process.stdout.write('\n');
          rejectVal(new Error('Aborted'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

function resolveExecDir(): string {
  try {
    return dirname(realpathSync(process.execPath));
  } catch {
    return dirname(process.execPath);
  }
}

function resolveHereDir(): string {
  try {
    if (import.meta.url.startsWith('file:')) {
      return dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Non-file URL (e.g. embedded SEA data: URL module)
  }
  return resolveExecDir();
}

function resolveGuiDistDir(): string | undefined {
  const here = resolveHereDir();
  const execDir = resolveExecDir();
  const candidates = [
    resolve(execDir, './gui'),
    resolve(execDir, '../libexec/gui'),
    resolve(here, './gui'),
    resolve(here, '../../packages/gui/dist'),
    resolve(here, '../packages/gui/dist'),
    resolve(here, '../gui/dist'),
  ];
  return candidates.find(dir => existsSync(join(dir, 'index.html')));
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'cmd'
      : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // Headless environment without browser opener (e.g. ENOENT for xdg-open)
    });
    child.unref();
  } catch {
    // Headless environment without browser opener
  }
}

const FULL_HELP = `Grantbound Agent Harness v${CLI_VERSION}

Usage:
  grantbound                           Launch interactive TUI (when attached to a TTY)
  grantbound -p "<prompt>" [options]   Run one-shot headless coding loop
  grantbound ui [options]              Start Grantbound Studio (Web GUI + PWA) and open browser
  grantbound serve [options]           Start headless HTTP/SSE + MCP + GUI server
  grantbound acp [options]             Start Agent Client Protocol (ACP) JSON-RPC stdio server
  grantbound tui [options]             Launch interactive Ink TUI
  grantbound run <prompt> [options]    Run one-shot coding loop as agent:coder
  grantbound models <list|add|remove|default> [options]
                                       Configure multiple AI models selectable per message
  grantbound login [options]           Configure API key & provider (~/.config/grantbound/config.json)
  grantbound secret <set|list|unset|import> [options]
                                       Manage AES-256-GCM encrypted, capability-scoped secrets
  grantbound var <set|list|unset> [options]
                                       Manage plain environment/template variables (global or workspace)
  grantbound config [show|path|set]    Inspect or update global CLI configuration
  grantbound doctor [--json]           Check Node.js, SQLite, OS sandbox, credentials, and GUI bundle
  grantbound daemon <install|uninstall|status|print>
                                       Install/manage background Studio daemon (launchd / systemd)
  grantbound init [--workspace <dir>]  Initialize .harness/ and grantbound.db in workspace
  grantbound tools [--workspace <dir>] List Grantbound-authorized capabilities for agent:coder
  grantbound subagent <create|list|run> Manage & run Grantbound-scoped subagents

Model & thinking options (run / -p / tui):
  --model <id>            Configured model profile ID or wire model ID
  --thinking <level>      Thinking level: default | off | low | medium | high | max

Secret / Var options:
  --global                Store in global user vault/vars instead of workspace scope
  --allow <targets>       Comma-separated allow-list for secrets (e.g. workspace.bash,mcp:github,*)
  --from-env              Read secret value from matching process environment variable

Common options:
  --workspace, -C <dir>   Workspace root (default: cwd)
  --mode <mode>           Approval mode: ask | allowlist | autonomous | turbo | plan | explore | debug
  --port <n>              Server port for ui / serve / daemon (default: 4110)
  --token <secret>        Bearer/cookie token for serve (auto-generated for ui)
  --no-auth               Disable HTTP token auth on local serve/ui
  --no-open               Do not auto-open browser on ui
  --version, -v           Print CLI version
  --help, -h              Show this help
`;

if (verb === '--version' || verb === '-v') {
  process.stdout.write(`${CLI_VERSION}\n`);
  process.exit(0);
}

if (verb === '--help' || verb === '-h' || verb === 'help') {
  process.stdout.write(FULL_HELP);
  process.exit(0);
}

if (verb === 'doctor') {
  const workspaceDir = flagValue('--workspace', flagValue('-C', process.cwd()));
  const report = await runDoctor({ guiDistDir: resolveGuiDistDir(), workspaceRoot: workspaceDir });
  if (hasFlag('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`Grantbound Doctor (v${CLI_VERSION})\n`);
    process.stdout.write(`  Node.js:      ${report.nodeVersion} ${report.nodeOk ? '[OK]' : '[FAIL]'}\n`);
    process.stdout.write(`  node:sqlite:  ${report.sqliteOk ? '[OK]' : '[FAIL]'}\n`);
    process.stdout.write(`  OS sandbox:   ${report.osSandbox}\n`);
    process.stdout.write(`  Config file:  ${report.configPath} (${report.configExists ? 'present' : 'not created'})\n`);
    process.stdout.write(`  Provider:     ${report.providerConfigured ? `configured (${report.providerSource})` : 'missing'}\n`);
    process.stdout.write(`  Secrets:      ${report.secretsCount} encrypted (AES-256-GCM)\n`);
    process.stdout.write(`  Variables:    ${report.varsCount}\n`);
    process.stdout.write(`  Studio GUI:   ${report.guiBundleFound ? 'built' : 'not built'}\n`);
    if (report.warnings.length > 0) {
      process.stdout.write('\nWarnings:\n');
      for (const w of report.warnings) process.stdout.write(`  - ${w}\n`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

if (verb === 'models' || verb === 'model') {
  const sub = (args[1] ?? 'list').toLowerCase();
  const workspaceDir = resolve(flagValue('--workspace', flagValue('-C', process.cwd())));
  const valueFlags = new Set([
    '--workspace', '-C', '--provider', '--model', '--label', '--base-url', '--cli-path',
    '--api-key', '--api-key-secret', '--thinking', '--reasoning-effort',
    '--max-output-tokens', '--context-window',
  ]);
  const pos = positionalArgs(args.slice(2), valueFlags);

  if (sub === 'list' || sub === 'ls') {
    const models = await listConfiguredModels({ workspaceRoot: workspaceDir });
    const defaultModel = models.find(m => m.isDefault);
    if (hasFlag('--json')) {
      process.stdout.write(`${JSON.stringify({ models, defaultModelId: defaultModel?.id, thinkingLevels: THINKING_LEVELS }, null, 2)}\n`);
    } else if (models.length === 0) {
      process.stdout.write('No models configured. Run `grantbound models add` to add a model.\n');
    } else {
      for (const m of models) {
        const marker = m.isDefault ? '*' : ' ';
        const status = m.configured ? 'ready' : 'needs key';
        const think = m.defaultThinking ? `\tthinking=${m.defaultThinking}` : '';
        process.stdout.write(`${marker} ${m.id}\t${m.provider}\t${m.model || '(CLI default)'}\t${m.label}\t[${status}]${think}\n`);
      }
    }
    process.exit(0);
  }

  if (sub === 'add' || sub === 'set') {
    let id = pos[0];
    let provider = optionalFlag('--provider') as ProviderKind | undefined;
    let modelName = optionalFlag('--model');
    let label = optionalFlag('--label');
    let baseUrl = optionalFlag('--base-url');
    let cliPath = optionalFlag('--cli-path');
    let apiKey = optionalFlag('--api-key');
    let apiKeySecret = optionalFlag('--api-key-secret');
    let defaultThinking = optionalFlag('--thinking') ?? optionalFlag('--reasoning-effort');
    let setDefault = hasFlag('--default');
    const rawMaxOut = optionalFlag('--max-output-tokens');
    const rawCtxWin = optionalFlag('--context-window');

    if (!provider && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const pAns = (await rl.question('Provider (openai / anthropic / claude-cli / codex-cli) [anthropic]: ')).trim().toLowerCase();
        provider = (['openai', 'anthropic', 'claude-cli', 'codex-cli'].includes(pAns) ? pAns : 'anthropic') as ProviderKind;
        const isCli = provider === 'claude-cli' || provider === 'codex-cli';
        const mAns = (await rl.question(`Model ID${isCli ? ' (optional)' : ''}: `)).trim();
        if (mAns) modelName = mAns;
        const idAns = (await rl.question(`Profile slug ID${id ? ` [${id}]` : ' (blank to auto-generate)'}: `)).trim();
        if (idAns) id = idAns;
        const lAns = (await rl.question('Display label (blank to auto-generate): ')).trim();
        if (lAns) label = lAns;
        if (!isCli) {
          const bAns = (await rl.question('Custom Base URL (leave blank for provider default): ')).trim();
          if (bAns) baseUrl = bAns;
        } else {
          const cAns = (await rl.question('Custom CLI binary path (leave blank to auto-detect): ')).trim();
          if (cAns) cliPath = cAns;
        }
        const tAns = (await rl.question('Default thinking level (default/off/low/medium/high/max) [default]: ')).trim();
        if (tAns) defaultThinking = tAns;
        const dAns = (await rl.question('Set as default model? (y/N): ')).trim().toLowerCase();
        if (dAns === 'y' || dAns === 'yes') setDefault = true;
      } finally {
        rl.close();
      }
      if (provider === 'openai' || provider === 'anthropic') {
        const keyAns = (await readSecretFromInput('API Key (leave blank to use existing vault/env key): ')).trim();
        if (keyAns) apiKey = keyAns;
      }
    }

    const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
    if (!provider || !validProviders.includes(provider)) {
      process.stderr.write(
        'Usage: grantbound models add [id] --provider <openai|anthropic|claude-cli|codex-cli> [--model <name>] [--label <name>] [--base-url <url>] [--api-key <key>|--api-key-secret <NAME>] [--thinking <default|off|low|medium|high|max>] [--default]\n',
      );
      process.exit(1);
    }

    let normalizedThinking: ThinkingLevel | undefined;
    if (defaultThinking && defaultThinking.trim()) {
      normalizedThinking = normalizeThinkingLevel(defaultThinking);
      if (!normalizedThinking) {
        process.stderr.write(`Invalid --thinking "${defaultThinking}": expected ${THINKING_LEVELS.join(', ')}.\n`);
        process.exit(1);
      }
    }

    try {
      const normalizedId = id?.trim() ? normalizeModelProfileId(id) : undefined;
      if (apiKeySecret?.trim()) {
        assertValidVarName(apiKeySecret.trim());
      }
      const maxOutputTokens = rawMaxOut && Number.isFinite(Number(rawMaxOut)) && Number(rawMaxOut) > 0
        ? Math.floor(Number(rawMaxOut))
        : undefined;
      const contextWindow = rawCtxWin && Number.isFinite(Number(rawCtxWin)) && Number(rawCtxWin) >= 4096
        ? Math.floor(Number(rawCtxWin))
        : undefined;

      const { profile: initialProfile, path } = await upsertModelProfile(
        {
          id: normalizedId,
          label: label?.trim() || '',
          provider,
          model: modelName?.trim() ?? '',
          baseUrl: baseUrl?.trim() || undefined,
          cliPath: cliPath?.trim() || undefined,
          apiKeySecret: apiKeySecret?.trim() || undefined,
          defaultThinking: normalizedThinking && normalizedThinking !== 'default' ? normalizedThinking : undefined,
          maxOutputTokens,
          contextWindow,
        },
        { setDefault },
      );

      let finalProfile = initialProfile;
      if (apiKey?.trim() && (provider === 'openai' || provider === 'anthropic')) {
        const secretName = apiKeySecret?.trim() || initialProfile.apiKeySecret || modelProfileSecretName(initialProfile.id);
        assertValidVarName(secretName);
        const sm = new SecretManager(workspaceDir);
        await sm.setSecret(secretName, apiKey.trim(), { scope: 'global', allow: [] });
        if (initialProfile.apiKeySecret !== secretName) {
          const updated = await upsertModelProfile({ ...initialProfile, apiKeySecret: secretName }, { setDefault });
          finalProfile = updated.profile;
        }
      }

      if (hasFlag('--json')) {
        process.stdout.write(`${JSON.stringify({ path, profile: finalProfile }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Saved model profile "${finalProfile.id}" (${finalProfile.label}, ${finalProfile.provider}${finalProfile.model ? ` · ${finalProfile.model}` : ''}${finalProfile.defaultThinking ? ` · thinking=${finalProfile.defaultThinking}` : ''}) to ${path}\n`,
        );
      }
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const id = pos[0];
    if (!id) {
      process.stderr.write('Usage: grantbound models remove <id>\n');
      process.exit(1);
    }
    const { removed } = await removeModelProfile(id);
    if (!removed) {
      process.stderr.write(`Model profile "${id}" not found.\n`);
      process.exit(1);
    }
    process.stdout.write(`Removed model profile "${id}".\n`);
    process.exit(0);
  }

  if (sub === 'default' || sub === 'use') {
    const id = pos[0];
    if (!id) {
      process.stderr.write('Usage: grantbound models default <id>\n');
      process.exit(1);
    }
    try {
      const { profile } = await setDefaultModelProfile(id);
      process.stdout.write(`Default model set to "${profile.id}" (${profile.label}).\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  process.stderr.write('Usage: grantbound models <list|add|remove|default> [options]\n');
  process.exit(1);
}

if (verb === 'secret') {
  const sub = args[1] ?? 'list';
  const workspaceDir = resolve(flagValue('--workspace', flagValue('-C', process.cwd())));
  const scope: SecretScope = hasFlag('--global') ? 'global' : 'workspace';
  const sm = new SecretManager(workspaceDir);
  const valueFlags = new Set(['--workspace', '-C', '--allow']);
  const pos = positionalArgs(args.slice(2), valueFlags);

  if (sub === 'list') {
    const items = sm.listSecrets();
    if (hasFlag('--json')) {
      process.stdout.write(`${JSON.stringify({ secrets: items }, null, 2)}\n`);
    } else if (items.length === 0) {
      process.stdout.write('No secrets stored.\n');
    } else {
      for (const item of items) {
        const targets = item.allow.length > 0 ? item.allow.join(',') : '(none)';
        process.stdout.write(`${item.name}\t${item.scope}\tallow=${targets}\t${item.hint}\n`);
      }
    }
    process.exit(0);
  }

  if (sub === 'set') {
    const name = pos[0];
    if (!name) {
      process.stderr.write('Usage: grantbound secret set <NAME> [VALUE] [--global] [--allow a,b] [--from-env]\n');
      process.exit(1);
    }
    let value = pos[1];
    if (hasFlag('--from-env')) {
      value = process.env[name];
      if (!value) {
        process.stderr.write(`Environment variable ${name} is not set.\n`);
        process.exit(1);
      }
    } else if (value === undefined) {
      value = await readSecretFromInput(`Enter value for ${name}: `);
    }
    if (!value) {
      process.stderr.write('Secret value cannot be empty.\n');
      process.exit(1);
    }
    const allowFlag = optionalFlag('--allow');
    const allow = allowFlag !== undefined
      ? allowFlag.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    try {
      const meta = await sm.setSecret(name, value, { scope, allow });
      const targets = meta.allow.length > 0 ? meta.allow.join(', ') : '(none — provider-only; pass --allow workspace.bash,mcp:<ns> to grant tools)';
      process.stdout.write(`Saved secret ${meta.name} (${meta.scope}, ${meta.hint}, allow: ${targets})\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  if (sub === 'unset' || sub === 'delete' || sub === 'rm') {
    const name = pos[0];
    if (!name) {
      process.stderr.write('Usage: grantbound secret unset <NAME> [--global]\n');
      process.exit(1);
    }
    try {
      const deleted = await sm.deleteSecret(name, scope);
      if (!deleted) {
        process.stderr.write(`Secret ${name} not found in ${scope} scope.\n`);
        process.exit(1);
      }
      process.stdout.write(`Deleted secret ${name} (${scope})\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  if (sub === 'import') {
    const filePath = pos[0];
    if (!filePath) {
      process.stderr.write('Usage: grantbound secret import <file.env> [--global] [--allow a,b]\n');
      process.exit(1);
    }
    const allowFlag = optionalFlag('--allow');
    const allow = allowFlag !== undefined
      ? allowFlag.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    try {
      const raw = await readFile(resolve(filePath), 'utf8');
      const entries = SecretManager.parseDotenv(raw);
      for (const entry of entries) {
        await sm.setSecret(entry.name, entry.value, { scope, allow });
      }
      process.stdout.write(`Imported ${entries.length} secret(s) into ${scope} encrypted vault: ${entries.map(e => e.name).join(', ') || '(none)'}\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  process.stderr.write('Usage: grantbound secret <set|list|unset|import> [options]\n');
  process.exit(1);
}

if (verb === 'var') {
  const sub = args[1] ?? 'list';
  const workspaceDir = resolve(flagValue('--workspace', flagValue('-C', process.cwd())));
  const scope: SecretScope = hasFlag('--global') ? 'global' : 'workspace';
  const sm = new SecretManager(workspaceDir);
  const valueFlags = new Set(['--workspace', '-C']);
  const pos = positionalArgs(args.slice(2), valueFlags);

  if (sub === 'list') {
    const items = sm.listVars();
    if (hasFlag('--json')) {
      process.stdout.write(`${JSON.stringify({ vars: items }, null, 2)}\n`);
    } else if (items.length === 0) {
      process.stdout.write('No variables stored.\n');
    } else {
      for (const item of items) {
        process.stdout.write(`${item.name}=${item.value}\t(${item.scope})\n`);
      }
    }
    process.exit(0);
  }

  if (sub === 'set') {
    const name = pos[0];
    const value = pos[1];
    if (!name || value === undefined) {
      process.stderr.write('Usage: grantbound var set <NAME> <VALUE> [--global]\n');
      process.exit(1);
    }
    try {
      await sm.setVar(name, value, scope);
      process.stdout.write(`Saved variable ${name} (${scope})\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  if (sub === 'unset' || sub === 'delete' || sub === 'rm') {
    const name = pos[0];
    if (!name) {
      process.stderr.write('Usage: grantbound var unset <NAME> [--global]\n');
      process.exit(1);
    }
    try {
      const deleted = await sm.deleteVar(name, scope);
      if (!deleted) {
        process.stderr.write(`Variable ${name} not found in ${scope} scope.\n`);
        process.exit(1);
      }
      process.stdout.write(`Deleted variable ${name} (${scope})\n`);
      process.exit(0);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }

  process.stderr.write('Usage: grantbound var <set|list|unset> [options]\n');
  process.exit(1);
}

if (verb === 'login') {
  let provider = optionalFlag('--provider') as UserConfig['provider'];
  let apiKey = optionalFlag('--api-key');
  let baseUrl = optionalFlag('--base-url');
  let model = optionalFlag('--model');
  const approvalMode = optionalFlag('--mode') as ApprovalMode | undefined;

  if (!apiKey && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const pAns = (await rl.question('Provider (openai / anthropic) [openai]: ')).trim().toLowerCase();
      provider = pAns === 'anthropic' ? 'anthropic' : 'openai';
      const bAns = (await rl.question('Custom Base URL (leave blank for default): ')).trim();
      if (bAns) baseUrl = bAns;
      const mAns = (await rl.question('Default Model (leave blank for default): ')).trim();
      if (mAns) model = mAns;
    } finally {
      rl.close();
    }
    apiKey = (await readSecretFromInput(`API Key (${provider}): `)).trim();
  }
  if (!apiKey) {
    process.stderr.write('No API key provided. Pass --api-key <key> or run interactively in a TTY.\n');
    process.exit(1);
  }
  const effectiveProvider = provider === 'anthropic' ? 'anthropic' : 'openai';
  const secretName = effectiveProvider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
  const sm = new SecretManager();
  await sm.setSecret(secretName, apiKey, { scope: 'global', allow: [] });
  const { path } = await saveUserConfig({
    provider: effectiveProvider,
    apiKey: '',
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    ...(approvalMode ? { approvalMode } : {}),
  });
  process.stdout.write(`Saved ${secretName} to encrypted vault (AES-256-GCM, chmod 600) and updated ${path}\n`);
  process.exit(0);
}

if (verb === 'config') {
  const sub = args[1] ?? 'show';
  if (sub === 'path') {
    process.stdout.write(`${userConfigPath()}\n`);
    process.exit(0);
  }
  if (sub === 'set') {
    const key = args[2];
    const value = args[3];
    const allowedKeys = new Set(['provider', 'baseUrl', 'model', 'defaultModelId', 'approvalMode', 'osSandbox', 'defaultPort', 'cliPath', 'reasoningEffort', 'theme']);
    if (!key || value === undefined || !allowedKeys.has(key)) {
      if (key === 'apiKey') {
        process.stderr.write('Store API keys encrypted in the vault instead: `grantbound secret set OPENAI_API_KEY --global --allow internal:provider` or `grantbound login`.\n');
        process.exit(1);
      }
      process.stderr.write('Usage: grantbound config set <provider|baseUrl|model|defaultModelId|approvalMode|osSandbox|defaultPort|cliPath|reasoningEffort|theme> <value>\n');
      process.exit(1);
    }
    let parsedValue: unknown = value;
    if (key === 'defaultModelId') {
      try {
        const { config } = await setDefaultModelProfile(value);
        process.stdout.write(`Updated ${userConfigPath()}\n${JSON.stringify(redactUserConfig(config), null, 2)}\n`);
        process.exit(0);
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      }
    } else if (key === 'defaultPort') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        process.stderr.write(`Invalid defaultPort "${value}": must be an integer between 1 and 65535.\n`);
        process.exit(1);
      }
      parsedValue = n;
    } else if (key === 'provider' && !['openai', 'anthropic', 'claude-cli', 'codex-cli'].includes(value)) {
      process.stderr.write(`Invalid provider "${value}": expected openai, anthropic, claude-cli, or codex-cli.\n`);
      process.exit(1);
    } else if (key === 'reasoningEffort') {
      const norm = normalizeThinkingLevel(value);
      if (!norm) {
        process.stderr.write(`Invalid reasoningEffort "${value}": expected ${THINKING_LEVELS.join(', ')}.\n`);
        process.exit(1);
      }
      parsedValue = norm === 'default' ? '' : norm;
    } else if (key === 'approvalMode' && !(APPROVAL_MODES as readonly string[]).includes(value)) {
      process.stderr.write(`Invalid approvalMode "${value}": expected ${APPROVAL_MODES.join(', ')}.\n`);
      process.exit(1);
    } else if (key === 'osSandbox' && !['auto', 'strict', 'off'].includes(value)) {
      process.stderr.write(`Invalid osSandbox "${value}": expected auto, strict, or off.\n`);
      process.exit(1);
    } else if (key === 'theme' && !['dark', 'light'].includes(value)) {
      process.stderr.write(`Invalid theme "${value}": expected dark or light.\n`);
      process.exit(1);
    }
    const patch: Record<string, unknown> = { [key]: parsedValue };
    const { path, config } = await saveUserConfig(patch as Partial<UserConfig>);
    process.stdout.write(`Updated ${path}\n${JSON.stringify(redactUserConfig(config), null, 2)}\n`);
    process.exit(0);
  }
  const cfg = await loadUserConfig();
  process.stdout.write(`${JSON.stringify({ path: userConfigPath(), ...redactUserConfig(cfg) }, null, 2)}\n`);
  process.exit(0);
}

if (verb === 'daemon') {
  if (process.platform === 'win32') {
    process.stderr.write('Background daemon install via launchd/systemd is not supported on Windows. Use Windows Task Scheduler or `grantbound serve`.\n');
    process.exit(1);
  }
  const action = args[1] ?? 'status';
  const workspaceDir = resolve(flagValue('--workspace', flagValue('-C', process.cwd())));
  const rawPort = Number(flagValue('--port', '4110'));
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 4110;
  const mode = flagValue('--mode', 'ask') as ApprovalMode;
  const noAuth = hasFlag('--no-auth');
  const binPath = isSeaRuntime
    ? (existsSync(process.execPath) ? realpathSync(process.execPath) : process.execPath)
    : fileURLToPath(import.meta.url);
  const daemonToken = noAuth
    ? undefined
    : (optionalFlag('--token') ?? process.env.GRANTBOUND_SERVER_TOKEN ?? randomBytes(24).toString('hex'));
  const daemonEnvPath = join(dirname(userConfigPath()), 'daemon.env');
  const spec = generateDaemonSpec({
    binPath,
    standaloneBin: isSeaRuntime,
    workspaceDir,
    port,
    mode,
    noAuth,
    ...(process.platform === 'darwin'
      ? { authToken: daemonToken }
      : daemonToken
        ? { envFilePath: daemonEnvPath }
        : {}),
  });

  if (action === 'print') {
    process.stdout.write(spec.content);
    process.exit(0);
  }
  if (action === 'status') {
    const installed = existsSync(spec.unitPath);
    process.stdout.write(`Daemon (${spec.platform}): ${installed ? 'installed' : 'not installed'}\n  unit: ${spec.unitPath}\n`);
    process.exit(0);
  }
  if (action === 'install') {
    if (daemonToken && process.platform !== 'darwin') {
      await mkdir(dirname(daemonEnvPath), { recursive: true, mode: 0o700 });
      await writeFile(daemonEnvPath, `GRANTBOUND_SERVER_TOKEN=${daemonToken}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    await mkdir(dirname(spec.unitPath), { recursive: true });
    await writeFile(spec.unitPath, spec.content, { encoding: 'utf8', mode: 0o600 });
    process.stdout.write(`Wrote daemon unit to ${spec.unitPath}\n`);
    if (daemonToken) {
      process.stdout.write(`Auth token configured (mode 0600${process.platform !== 'darwin' ? ` in ${daemonEnvPath}` : ''}).\n`);
    }
    process.stdout.write(`Activate with:\n  ${spec.installHint}\n`);
    process.exit(0);
  }
  if (action === 'uninstall') {
    await unlink(spec.unitPath).catch(() => {});
    await unlink(daemonEnvPath).catch(() => {});
    process.stdout.write(`Removed ${spec.unitPath}\nIf running, stop with:\n  ${spec.uninstallHint}\n`);
    process.exit(0);
  }
  process.stderr.write('Usage: grantbound daemon <install|uninstall|status|print>\n');
  process.exit(1);
}

if (verb === 'acp') {
  const { isSensitiveHostPath } = await import('@grantbound/harness-engine');
  const { isAbsolute: isAbsPath, relative: relPath, sep: pathSep } = await import('node:path');
  const userCfg = await loadUserConfig();
  const defaultWorkspaceDir = resolve(flagValue('--workspace', flagValue('-C', process.cwd())));
  const canonicalDefaultWorkspace = (() => {
    try { return realpathSync(defaultWorkspaceDir); } catch { return defaultWorkspaceDir; }
  })();
  const rawMode = flagValue('--mode', userCfg.approvalMode ?? 'ask');
  const defaultMode: ApprovalMode = (APPROVAL_MODES as readonly string[]).includes(rawMode)
    ? (rawMode as ApprovalMode)
    : 'ask';
  const rawMaxMode = optionalFlag('--max-mode');
  const maxMode: ApprovalMode = rawMaxMode && (APPROVAL_MODES as readonly string[]).includes(rawMaxMode)
    ? (rawMaxMode as ApprovalMode)
    : defaultMode;
  const defaultModel = optionalFlag('--model');

  const modePrivilegeRank: Record<ApprovalMode, number> = {
    explore: 0,
    plan: 0,
    debug: 0,
    ask: 1,
    allowlist: 2,
    autonomous: 3,
    turbo: 4,
  };
  const maxPrivilegeRank = modePrivilegeRank[maxMode];
  const assertAllowedAcpMode = (candidate: ApprovalMode): ApprovalMode => {
    if (modePrivilegeRank[candidate] > maxPrivilegeRank) {
      throw new Error(`ACP_MODE_EXCEEDS_MAX: mode "${candidate}" exceeds allowed ACP --max-mode "${maxMode}"`);
    }
    return candidate;
  };
  const assertConfinedAcpCwd = (rawCwd: string | undefined): string => {
    const absRoot = resolve(rawCwd?.trim() || defaultWorkspaceDir);
    if (isSensitiveHostPath(absRoot)) {
      throw new Error('ACP_CWD_DENIED: sensitive host path cannot be opened as an ACP workspace');
    }
    const canonCandidate = (() => {
      try { return realpathSync(absRoot); } catch { return absRoot; }
    })();
    if (isSensitiveHostPath(canonCandidate)) {
      throw new Error('ACP_CWD_DENIED: sensitive host path cannot be opened as an ACP workspace');
    }
    const rel = relPath(canonicalDefaultWorkspace, canonCandidate);
    if (rel !== '' && (isAbsPath(rel) || rel.split(pathSep)[0] === '..')) {
      throw new Error(`ACP_CWD_OUTSIDE_WORKSPACE: requested cwd "${absRoot}" escapes configured workspace "${defaultWorkspaceDir}"`);
    }
    return canonCandidate;
  };

  const { HarnessSessionController } = await import('@grantbound/harness-server');
  type ControllerInstance = Awaited<ReturnType<typeof HarnessSessionController.create>>;

  const controllersByRoot = new Map<string, ControllerInstance>();
  const sessionControllers = new Map<string, ControllerInstance>();
  const sessionModels = new Map<string, string>();

  const modeDescriptions: Record<ApprovalMode, { name: string; description: string }> = {
    ask: { name: 'Ask', description: 'Prompt for confirmation before writes, shell commands, and mutating tools.' },
    allowlist: { name: 'Allowlist', description: 'Auto-allow saved allowlist rules; ask on other mutating actions.' },
    autonomous: { name: 'Autonomous', description: 'Run granted capabilities automatically (subject to Priority-50 guardrails).' },
    turbo: { name: 'Turbo', description: 'Auto-approve guarded mutations without prompts (subject to Priority-50 guardrails).' },
    plan: { name: 'Plan', description: 'Read-only planning mode: explore codebase and author plans without mutating files.' },
    explore: { name: 'Explore', description: 'Read-only codebase exploration mode without file or shell mutations.' },
    debug: { name: 'Debug', description: 'Read-only diagnostic mode with evaluator verification enabled.' },
  };

  const getOrCreateController = async (cwd: string): Promise<ControllerInstance> => {
    const absRoot = assertConfinedAcpCwd(cwd);
    const existing = controllersByRoot.get(absRoot);
    if (existing) return existing;
    const ctrl = await HarnessSessionController.create({
      workspaceDir: absRoot,
      approvalMode: defaultMode,
      osSandbox: userCfg.osSandbox ?? 'auto',
    });
    controllersByRoot.set(absRoot, ctrl);
    return ctrl;
  };

  const extractPromptText = (prompt: AcpContentBlock[] | string): string => {
    if (typeof prompt === 'string') return prompt;
    const parts: string[] = [];
    for (const block of prompt) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string' && block.text.length > 0) {
        parts.push(block.text);
      } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
        parts.push(`[Resource: ${block.uri}]`);
      } else if (block.type === 'resource' && typeof block.resource === 'object' && block.resource !== null) {
        const res = block.resource as { uri?: string; text?: string };
        if (typeof res.text === 'string' && res.text.length > 0) {
          parts.push(res.uri ? `[${res.uri}]\n${res.text}` : res.text);
        }
      }
    }
    return parts.join('\n').trim();
  };

  const safeParseJson = (raw: string): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };

  const mapStopReason = (reason: string, aborted: boolean): AcpStopReason => {
    if (aborted || reason === 'aborted' || reason === 'cancelled') return 'cancelled';
    if (reason === 'max_turns') return 'max_turn_requests';
    if (reason === 'max_tokens') return 'max_tokens';
    return 'end_turn';
  };

  const backend: AcpBackend = {
    initialize: () => ({
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentInfo: {
        name: 'grantbound',
        version: CLI_VERSION,
      },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
      },
    }),

    newSession: async params => {
      const cwd = assertConfinedAcpCwd(params.cwd);
      const ctrl = await getOrCreateController(cwd);
      const requestedMode = params.mode?.trim();
      const effectiveMode: ApprovalMode = assertAllowedAcpMode(
        requestedMode && (APPROVAL_MODES as readonly string[]).includes(requestedMode)
          ? (requestedMode as ApprovalMode)
          : defaultMode,
      );
      const meta = await ctrl.createSession({ title: 'ACP Session' });
      ctrl.setMode(effectiveMode, meta.runId);
      sessionControllers.set(meta.runId, ctrl);

      const configuredModels = await listConfiguredModels({ workspaceRoot: cwd }).catch(() => []);
      const defaultConfigured = configuredModels.find(m => m.isDefault) ?? configuredModels[0];
      const requestedModel = params.model?.trim() || defaultModel;
      if (requestedModel) {
        sessionModels.set(meta.runId, requestedModel);
      }

      return {
        sessionId: meta.runId,
        modes: {
          currentModeId: effectiveMode,
          availableModes: APPROVAL_MODES
            .filter(id => modePrivilegeRank[id] <= maxPrivilegeRank)
            .map(id => ({
              id,
              name: modeDescriptions[id].name,
              description: modeDescriptions[id].description,
            })),
        },
        ...(configuredModels.length > 0
          ? {
              models: {
                currentModelId: requestedModel ?? defaultConfigured?.id ?? 'default',
                availableModels: configuredModels.map(m => ({
                  modelId: m.id,
                  name: m.label || m.model || m.id,
                  description: `${m.provider}${m.model ? ` · ${m.model}` : ''}`,
                })),
              },
            }
          : {}),
      };
    },

    prompt: async (params, ctx) => {
      const ctrl = sessionControllers.get(params.sessionId);
      if (!ctrl) {
        throw new Error(`ACP_UNKNOWN_SESSION: session "${params.sessionId}" was not created via session/new`);
      }
      const promptText = extractPromptText(params.prompt);
      const selectedModel = sessionModels.get(params.sessionId) ?? defaultModel;
      let modelId: string | undefined;
      let model: string | undefined;
      if (selectedModel) {
        const configured = await listConfiguredModels({ workspaceRoot: ctrl.workspace.root }).catch(() => []);
        if (configured.some(m => m.id === selectedModel)) {
          modelId = selectedModel;
        } else {
          model = selectedModel;
        }
      }

      const unsubscribe = ctrl.subscribe(event => {
        if (!('sessionId' in event) || event.sessionId !== params.sessionId) return;
        if (event.type === 'text_delta' && event.text) {
          ctx.emitUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: event.text },
          });
        } else if (event.type === 'reasoning_delta' && event.text) {
          ctx.emitUpdate({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: event.text },
          });
        } else if (event.type === 'tool_start') {
          ctx.emitUpdate({
            sessionUpdate: 'tool_call',
            toolCallId: event.callId,
            title: event.name,
            status: 'in_progress',
            rawInput: safeParseJson(event.arguments),
          });
        } else if (event.type === 'tool_end') {
          ctx.emitUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId: event.callId,
            status: event.receipt.status === 'succeeded' ? 'completed' : 'failed',
            content: [{ type: 'text', text: event.observation }],
            rawOutput: event.receipt,
          });
        }
      });

      const onAbort = () => {
        ctrl.cancelSession(params.sessionId);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const { promise } = ctrl.startMessage({
          sessionId: params.sessionId,
          prompt: promptText,
          ...(modelId ? { modelId } : {}),
          ...(model ? { model } : {}),
        });
        const result = await promise;
        return {
          stopReason: mapStopReason(result.stopReason, ctx.signal.aborted),
          ...(result.usage
            ? {
                usage: {
                  inputTokens: result.usage.inputTokens,
                  outputTokens: result.usage.outputTokens,
                },
              }
            : {}),
        };
      } finally {
        ctx.signal.removeEventListener('abort', onAbort);
        unsubscribe();
      }
    },

    cancel: params => {
      const ctrl = sessionControllers.get(params.sessionId);
      if (ctrl) {
        ctrl.cancelSession(params.sessionId);
      }
    },

    setMode: params => {
      const modeId = params.modeId.trim();
      if (!(APPROVAL_MODES as readonly string[]).includes(modeId)) {
        throw new Error(`Invalid mode "${modeId}": expected ${APPROVAL_MODES.join(', ')}`);
      }
      const checkedMode = assertAllowedAcpMode(modeId as ApprovalMode);
      const ctrl = sessionControllers.get(params.sessionId);
      if (!ctrl) {
        throw new Error(`ACP_UNKNOWN_SESSION: session "${params.sessionId}" was not created via session/new`);
      }
      ctrl.setMode(checkedMode, params.sessionId);
      return { modeId: checkedMode };
    },

    setModel: params => {
      const modelId = params.modelId.trim();
      if (modelId) {
        sessionModels.set(params.sessionId, modelId);
      }
      return { modelId };
    },
  };

  const server = new AcpServer({
    backend,
    input: process.stdin,
    output: process.stdout,
    agentName: 'grantbound',
    agentVersion: CLI_VERSION,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.stop();
    for (const ctrl of controllersByRoot.values()) {
      try {
        ctrl.close();
      } catch {
        // ignore close errors during shutdown
      }
    }
    controllersByRoot.clear();
    sessionControllers.clear();
    process.exit(0);
  };

  server.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.start();
} else if (verb === 'serve' || verb === 'ui') {
  const userCfg = await loadUserConfig();
  const workspaceDir = flagValue('--workspace', flagValue('-C', process.cwd()));
  const rawPort = Number(flagValue('--port', String(userCfg.defaultPort ?? 4110)));
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    process.stderr.write(`Invalid --port value: expected an integer between 0 and 65535.\n`);
    process.exit(1);
  }
  const port = rawPort;
  const mode = flagValue('--mode', userCfg.approvalMode ?? 'ask') as ApprovalMode;
  const noAuth = hasFlag('--no-auth');
  const authToken = noAuth
    ? undefined
    : (optionalFlag('--token') ?? process.env.GRANTBOUND_SERVER_TOKEN ?? randomBytes(24).toString('hex'));
  const staticDir = resolveGuiDistDir();

  const { HarnessSessionController, startHarnessServer } = await import('@grantbound/harness-server');
  const controller = await HarnessSessionController.create({
    workspaceDir,
    approvalMode: mode,
    osSandbox: userCfg.osSandbox ?? 'auto',
  });
  const srv = await startHarnessServer(controller, { port, authToken, staticDir });
  const launchUrl = authToken ? `${srv.url}/?token=${authToken}` : srv.url;
  process.stdout.write(`Grantbound Studio server listening on ${srv.url}\n`);
  if (staticDir) process.stdout.write(`  Studio UI: ${launchUrl}\n`);
  process.stdout.write(`  MCP:       ${srv.url}/mcp\n`);
  process.stdout.write(`  Workspace: ${controller.workspace.root}\n`);
  process.stdout.write(`  Mode:      ${controller.getMode()}\n`);
  process.stdout.write(`  Auth:      ${authToken ? 'enabled (Bearer / HttpOnly cookie)' : 'disabled (--no-auth; exact-origin only)'}\n`);
  if (verb === 'serve' && authToken && !optionalFlag('--token') && !process.env.GRANTBOUND_SERVER_TOKEN) {
    process.stdout.write(`  Token:     ${authToken}\n`);
  }
  if (verb === 'ui' && !hasFlag('--no-open')) {
    openBrowser(launchUrl);
  }
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await srv.close();
      srv.getController().close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
} else if (verb === 'tui' || (!verb && process.stdin.isTTY)) {
  const userCfg = await loadUserConfig();
  const workspaceDir = flagValue('--workspace', flagValue('-C', process.cwd()));
  const mode = flagValue('--mode', userCfg.approvalMode ?? 'ask') as ApprovalMode;
  const initialModelId = optionalFlag('--model');
  const rawThinking = optionalFlag('--thinking') ?? optionalFlag('--reasoning-effort');
  let initialThinkingLevel: ThinkingLevel | undefined;
  if (rawThinking !== undefined) {
    initialThinkingLevel = normalizeThinkingLevel(rawThinking);
    if (!initialThinkingLevel) {
      process.stderr.write(`Invalid --thinking "${rawThinking}": expected ${THINKING_LEVELS.join(', ')}.\n`);
      process.exit(1);
    }
  }
  const { runHarnessTui } = await import('@grantbound/harness-tui');
  await runHarnessTui({
    workspaceDir,
    approvalMode: mode,
    osSandbox: userCfg.osSandbox ?? 'auto',
    initialModelId,
    initialThinkingLevel,
  });
  process.exit(0);
} else if (verb === '-p' || verb === '--print') {
  const prompt = args[1] ?? '';
  const remaining = args.slice(2);
  const code = await runCli(['run', prompt, ...remaining]);
  process.exit(code);
} else {
  const code = await runCli(args);
  process.exit(code);
}
