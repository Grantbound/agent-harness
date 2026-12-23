import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ProgressChunk } from '@grantbound/core';
import { BASH_TIMEOUT_MS, HARNESS_DIR } from './constants.js';
import { getSensitiveHostDirs, type Workspace } from './workspace.js';

const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

const SECRET_ENV_PATTERNS = [
  /API_KEY$/i,
  /_KEY$/i,
  /TOKEN$/i,
  /SECRET$/i,
  /PASSWORD$/i,
  /PASSWD$/i,
  /PRIVATE_KEY$/i,
  /CREDENTIAL/i,
  /AUTH_SOCK$/i,
  /AUTHTOKEN/i,
  /BEARER/i,
  /COOKIE/i,
  /DATABASE_URL$/i,
  /REDIS_URL$/i,
  /MONGO.*URL$/i,
  /CONNECTION_STRING$/i,
  /_DSN$/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^OPENROUTER_/i,
  /^GEMINI_/i,
  /^GOOGLE_API/i,
  /^CLOUDFLARE_/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^GITHUB_/i,
  /^GH_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^NPM_CONFIG_/i,
  /^STRIPE_/i,
  /^TWILIO_/i,
  /^SLACK_/i,
  /^DISCORD_/i,
  /^SSH_/i,
  /^DATADOG_/i,
  /^POSTHOG_/i,
  /^SUPABASE_/i,
  /^KUBECONFIG$/i,
  /^DOCKER_AUTH_CONFIG$/i,
  /^PGPASSFILE$/i,
  /^NETRC$/i,
  /^VAULT_ADDR$/i,
  /^PIP_INDEX_URL$/i,
  /^UV_INDEX_URL$/i,
  /^GOPROXY$/i,
  /^LD_/i,
  /^DYLD_/i,
  /^NODE_OPTIONS$/i,
  /^NODE_EXTRA_CA_CERTS$/i,
  /^BASH_ENV$/i,
  /^ENV$/i,
  /^SHELLOPTS$/i,
  /^PS4$/i,
  /^ZDOTDIR$/i,
  /^PYTHONPATH$/i,
  /^PYTHONSTARTUP$/i,
  /^PYTHONUSERBASE$/i,
  /^PYTHONHOME$/i,
  /^PERL5OPT$/i,
  /^RUBYOPT$/i,
  /^GIT_SSH_COMMAND$/i,
  /^GIT_CONFIG_PARAMETERS$/i,
  /^GIT_CONFIG_COUNT$/i,
  /^BASH_FUNC_/i,
  /^GRANTBOUND_MASTER_KEY$/i,
  /^GRANTBOUND_SERVER_TOKEN$/i,
];

/** Escape a string literal for macOS Seatbelt (SBPL) profiles. */
export function escapeSbplString(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('INVALID_SBPL_PATH: control characters are not allowed in Seatbelt paths');
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function canonicalizePath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

/** Build a hardened macOS Seatbelt (SBPL) profile with escaped path literals, canonical symlink resolution, sensitive directory read+write denial, and .harness/ isolation. */
export function buildSeatbeltProfile(
  workspaceRoot: string,
  allowNetwork: boolean,
  sensitiveDirs: string[] = getSensitiveHostDirs(),
  privateTmpDir?: string,
): string {
  const canonRoot = canonicalizePath(workspaceRoot);
  const wsEsc = escapeSbplString(workspaceRoot);
  const canonWsEsc = canonRoot !== workspaceRoot ? escapeSbplString(canonRoot) : undefined;
  const harnessEsc = escapeSbplString(join(workspaceRoot, HARNESS_DIR));
  const canonHarnessEsc = canonRoot !== workspaceRoot ? escapeSbplString(join(canonRoot, HARNESS_DIR)) : undefined;
  const denySensitive = sensitiveDirs
    .filter(d => !isAncestorPath(d, workspaceRoot) && !isAncestorPath(d, canonRoot))
    .map(d => `(subpath "${escapeSbplString(d)}")`)
    .join(' ');
  const denyReadClause = denySensitive ? `(deny file-read* ${denySensitive})` : '';
  const denySensitiveWriteClause = denySensitive ? `(deny file-write* ${denySensitive})` : '';
  const netClause = allowNetwork ? '' : '(deny network*)';
  const allowWsWriteClause = canonWsEsc
    ? `(subpath "${wsEsc}") (subpath "${canonWsEsc}")`
    : `(subpath "${wsEsc}")`;
  let tmpWriteClause = '(subpath "/tmp") (subpath "/private/tmp")';
  if (privateTmpDir) {
    const canonTmp = canonicalizePath(privateTmpDir);
    const tmpEsc = escapeSbplString(privateTmpDir);
    const canonTmpEsc = canonTmp !== privateTmpDir ? escapeSbplString(canonTmp) : undefined;
    tmpWriteClause = canonTmpEsc
      ? `(subpath "${tmpEsc}") (subpath "${canonTmpEsc}")`
      : `(subpath "${tmpEsc}")`;
  }
  const denyHarnessReadClause = canonHarnessEsc
    ? `(deny file-read* (subpath "${harnessEsc}"))(deny file-read* (subpath "${canonHarnessEsc}"))`
    : `(deny file-read* (subpath "${harnessEsc}"))`;
  const denyHarnessWriteClause = canonHarnessEsc
    ? `(deny file-write* (subpath "${harnessEsc}"))(deny file-write* (subpath "${canonHarnessEsc}"))`
    : `(deny file-write* (subpath "${harnessEsc}"))`;
  // SBPL is last-match-wins: deny sensitive dirs and .harness/ writes AFTER allowing workspace writes so $HOME workspaces cannot overwrite ~/.ssh, ~/.config/grantbound, or .harness/grantbound.db.
  return `(version 1)(allow default)${netClause}${denyReadClause}${denyHarnessReadClause}(deny file-write* (subpath "/"))(allow file-write* ${allowWsWriteClause} ${tmpWriteClause})${denySensitiveWriteClause}${denyHarnessWriteClause}`;
}

/** Create a chunk-overlap streaming redactor so secrets split across stdout/stderr/PTY chunk boundaries cannot leak. */
export function createStreamingRedactor(
  redact: (text: string) => string,
  overlapLen = 128,
): { push: (chunk: string) => string; flush: () => string } {
  const holdLen = Math.max(0, Math.floor(overlapLen));
  let pending = '';
  return {
    push(chunk: string): string {
      if (!chunk) return '';
      if (holdLen <= 0) return redact(chunk);
      const combined = redact(pending + chunk);
      if (combined.length <= holdLen) {
        pending = combined;
        return '';
      }
      const emitLen = combined.length - holdLen;
      const toEmit = combined.slice(0, emitLen);
      pending = combined.slice(emitLen);
      return toEmit;
    },
    flush(): string {
      if (!pending) return '';
      const out = redact(pending);
      pending = '';
      return out;
    },
  };
}

function isAncestorPath(candidate: string, target: string): boolean {
  const rel = relative(candidate, target);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

/** Return a scrubbed copy of process.env with credentials/secrets and execution-hijacking vars removed. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_ENV_PATTERNS.some(pattern => pattern.test(key))) continue;
    clean[key] = value;
  }
  clean.TERM = 'dumb';
  return clean;
}

export type OsSandboxKind = 'bwrap' | 'sandbox-exec' | 'none';

let cachedSandbox: OsSandboxKind | undefined;

export function detectOsSandbox(): OsSandboxKind {
  if (cachedSandbox !== undefined) return cachedSandbox;
  if (process.platform === 'linux') {
    const res = spawnSync(
      'bwrap',
      [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--unshare-pid',
        '--unshare-ipc',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
        '--unshare-net',
        '--die-with-parent',
        '--new-session',
        '--',
        'true',
      ],
      { stdio: 'ignore' },
    );
    if (res.status === 0) {
      cachedSandbox = 'bwrap';
      return cachedSandbox;
    }
  }
  if (process.platform === 'darwin') {
    const res = spawnSync('which', ['sandbox-exec'], { stdio: 'ignore' });
    if (res.status === 0) {
      cachedSandbox = 'sandbox-exec';
      return cachedSandbox;
    }
  }
  cachedSandbox = 'none';
  return cachedSandbox;
}

export function buildBwrapArgs(workspaceRoot: string, targetBin: string, targetArgs: string[], allowNetwork: boolean): string[] {
  const maskArgs: string[] = [];
  const seenMasked = new Set<string>();
  const addMask = (pathToMask: string, kind: 'dir' | 'file') => {
    if (seenMasked.has(pathToMask)) return;
    seenMasked.add(pathToMask);
    if (kind === 'dir') {
      maskArgs.push('--tmpfs', pathToMask, '--remount-ro', pathToMask);
    } else {
      maskArgs.push('--ro-bind', '/dev/null', pathToMask);
    }
  };
  for (const dir of getSensitiveHostDirs()) {
    if (!existsSync(dir) || isAncestorPath(dir, workspaceRoot)) continue;
    const canon = canonicalizePath(dir);
    if (isAncestorPath(canon, workspaceRoot)) continue;
    try {
      const st = statSync(canon);
      if (st.isDirectory()) {
        addMask(canon, 'dir');
        if (dir !== canon) {
          try {
            if (lstatSync(dir).isDirectory()) addMask(dir, 'dir');
          } catch { /* ignore */ }
        }
      } else if (st.isFile()) {
        addMask(canon, 'file');
        if (dir !== canon) {
          try {
            if (lstatSync(dir).isFile()) addMask(dir, 'file');
          } catch { /* ignore */ }
        }
      }
    } catch {
      // Ignore transient stat failure
    }
  }
  const harnessDirPath = join(workspaceRoot, HARNESS_DIR);
  const harnessMaskArgs = existsSync(harnessDirPath) ? ['--tmpfs', harnessDirPath, '--remount-ro', harnessDirPath] : [];
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--unshare-pid',
    '--unshare-ipc',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--bind', workspaceRoot, workspaceRoot,
    // Mask sensitive host dirs and .harness/ AFTER binding workspaceRoot so $HOME workspaces cannot unmask ~/.ssh or ~/.config/grantbound
    ...maskArgs,
    ...harnessMaskArgs,
    '--chdir', workspaceRoot,
    ...(allowNetwork ? [] : ['--unshare-net']),
    '--die-with-parent',
    '--new-session',
    '--',
    targetBin,
    ...targetArgs,
  ];
}

export interface SandboxedCommandOptions {
  workspace: Workspace;
  command?: string;
  /** Direct argv execution (`[bin, args]`) without invoking a shell (immune to shell injection). */
  argv?: [string, string[]];
  /** Explicitly authorized vars and capability-scoped secrets to inject over the scrubbed environment. */
  extraEnv?: Record<string, string>;
  /** Optional secret redactor applied to stdout, stderr, and streaming progress chunks. */
  redact?: (text: string) => string;
  /** Maximum length of any secret being redacted (used for streaming chunk overlap buffering). */
  redactMaxLen?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (chunk: ProgressChunk) => void;
  osSandbox?: 'auto' | 'strict' | 'off';
  allowNetwork?: boolean;
  /** Optional POSIX resource limits applied to shell executions (CPU seconds, max open files). */
  rlimits?: { cpuSeconds?: number; maxFiles?: number };
}

export interface SandboxedCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  signal: NodeJS.Signals | null;
  timeoutMs: number;
  sandbox: OsSandboxKind;
  reason?: string;
  /** Populated when osSandbox="auto" fell back to "none" because no OS sandbox binary was available. */
  sandboxWarning?: string;
}

function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const args = sig === 'SIGKILL' ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];
      const res = spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
      if (res.status === 0) return;
    } catch {
      // Fall back to direct pid kill
    }
  } else {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct pid kill
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Already exited
  }
}

export async function runSandboxedCommand(options: SandboxedCommandOptions): Promise<SandboxedCommandResult> {
  const { workspace, command, argv, extraEnv, redact, redactMaxLen, timeoutMs = BASH_TIMEOUT_MS, signal, onProgress, osSandbox = 'auto', allowNetwork = false, rlimits } = options;
  if (!argv && (!command || !command.trim())) throw new Error('COMMAND_REQUIRED');

  const env = { ...scrubEnv(process.env), ...(extraEnv ?? {}) };
  const sandbox: OsSandboxKind = osSandbox === 'off' ? 'none' : detectOsSandbox();
  if (osSandbox === 'strict' && sandbox === 'none') {
    throw new Error('OS_SANDBOX_UNAVAILABLE: osSandbox="strict" requires bwrap (Linux) or sandbox-exec (macOS)');
  }
  const sandboxWarning = osSandbox === 'auto' && sandbox === 'none'
    ? 'OS_SANDBOX_UNAVAILABLE_FALLBACK_NONE'
    : undefined;

  let effectiveCommand = command;
  if (!argv && effectiveCommand && process.platform !== 'win32' && rlimits) {
    const prefixes: string[] = [];
    if (typeof rlimits.cpuSeconds === 'number' && Number.isFinite(rlimits.cpuSeconds) && rlimits.cpuSeconds > 0) {
      prefixes.push(`ulimit -t ${Math.floor(rlimits.cpuSeconds)} 2>/dev/null || true`);
    }
    if (typeof rlimits.maxFiles === 'number' && Number.isFinite(rlimits.maxFiles) && rlimits.maxFiles > 0) {
      prefixes.push(`ulimit -n ${Math.floor(rlimits.maxFiles)} 2>/dev/null || true`);
    }
    if (prefixes.length > 0) {
      effectiveCommand = `${prefixes.join('; ')}; ${effectiveCommand}`;
    }
  }

  const targetBin = argv ? argv[0] : 'bash';
  const targetArgs = argv ? argv[1] : ['--noprofile', '--norc', '-c', effectiveCommand!];

  let bin = targetBin;
  let args = targetArgs;
  let privateTmpDir: string | undefined;
  const cleanupPrivateTmp = () => {
    if (!privateTmpDir) return;
    const dir = privateTmpDir;
    privateTmpDir = undefined;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  if (sandbox === 'bwrap') {
    bin = 'bwrap';
    args = buildBwrapArgs(workspace.root, targetBin, targetArgs, allowNetwork);
  } else if (sandbox === 'sandbox-exec') {
    privateTmpDir = mkdtempSync(join(tmpdir(), 'gb-sbx-'));
    env.TMPDIR = privateTmpDir;
    const profile = buildSeatbeltProfile(workspace.root, allowNetwork, getSensitiveHostDirs(), privateTmpDir);
    bin = 'sandbox-exec';
    args = ['-p', profile, targetBin, ...targetArgs];
  }

  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      cleanupPrivateTmp();
      resolvePromise({
        stdout: '',
        stderr: 'Aborted before start',
        exitCode: 130,
        timedOut: false,
        aborted: true,
        signal: 'SIGTERM',
        timeoutMs,
        sandbox,
        reason: 'ABORTED',
        ...(sandboxWarning ? { sandboxWarning } : {}),
      });
      return;
    }

    const child = spawn(bin, args, {
      cwd: workspace.root,
      env,
      detached: process.platform !== 'win32',
    });
    const stdoutDecoder = new TextDecoder('utf-8', { fatal: false });
    const stderrDecoder = new TextDecoder('utf-8', { fatal: false });
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const cleanOut = (text: string) => (redact ? redact(text) : text);
    const overlapLen = redact ? Math.max(redactMaxLen ?? 0, 128) : 0;
    let stdoutPending = '';
    let stderrPending = '';

    const emitStreaming = (stream: 'stdout' | 'stderr', text: string) => {
      if (!onProgress) return;
      if (!redact) {
        onProgress({ stream, text });
        return;
      }
      if (stream === 'stdout') {
        stdoutPending = cleanOut(stdoutPending + text);
        if (stdoutPending.length > overlapLen) {
          const emitPart = stdoutPending.slice(0, stdoutPending.length - overlapLen);
          stdoutPending = stdoutPending.slice(stdoutPending.length - overlapLen);
          onProgress({ stream, text: emitPart });
        }
      } else {
        stderrPending = cleanOut(stderrPending + text);
        if (stderrPending.length > overlapLen) {
          const emitPart = stderrPending.slice(0, stderrPending.length - overlapLen);
          stderrPending = stderrPending.slice(stderrPending.length - overlapLen);
          onProgress({ stream, text: emitPart });
        }
      }
    };

    const flushStreaming = () => {
      if (!onProgress || !redact) return;
      if (stdoutPending) {
        onProgress({ stream: 'stdout', text: cleanOut(stdoutPending) });
        stdoutPending = '';
      }
      if (stderrPending) {
        onProgress({ stream: 'stderr', text: cleanOut(stderrPending) });
        stderrPending = '';
      }
    };

    const finish = (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cleanupPrivateTmp();
      const tailOut = stdoutDecoder.decode();
      if (tailOut) {
        if (stdout.length < MAX_BUFFER_BYTES) stdout += tailOut.slice(0, MAX_BUFFER_BYTES - stdout.length);
        else stdoutTruncated = true;
        emitStreaming('stdout', tailOut);
      }
      const tailErr = stderrDecoder.decode();
      if (tailErr) {
        if (stderr.length < MAX_BUFFER_BYTES) stderr += tailErr.slice(0, MAX_BUFFER_BYTES - stderr.length);
        else stderrTruncated = true;
        emitStreaming('stderr', tailErr);
      }
      flushStreaming();
      const rawOut = stdoutTruncated ? `${stdout}\n[stdout truncated at ${MAX_BUFFER_BYTES} bytes]` : stdout;
      const rawErr = stderrTruncated ? `${stderr}\n[stderr truncated at ${MAX_BUFFER_BYTES} bytes]` : stderr;
      const result: SandboxedCommandResult = {
        stdout: cleanOut(rawOut),
        stderr: cleanOut(rawErr),
        exitCode: aborted ? 130 : timedOut ? 124 : (code ?? 1),
        timedOut,
        aborted,
        signal: exitSignal ?? null,
        timeoutMs,
        sandbox,
        ...(sandboxWarning ? { sandboxWarning } : {}),
      };
      if (aborted) result.reason = 'ABORTED';
      else if (timedOut) result.reason = 'BASH_TIMEOUT';
      else if (exitSignal) result.reason = `SIGNAL_${exitSignal}`;
      resolvePromise(result);
    };

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid, 'SIGTERM');
      setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(130, 'SIGTERM');
      }, 250).unref();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(124, 'SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stdoutDecoder.decode(chunk, { stream: true });
      if (!text) return;
      if (stdout.length < MAX_BUFFER_BYTES) {
        stdout += text.slice(0, MAX_BUFFER_BYTES - stdout.length);
      } else {
        stdoutTruncated = true;
      }
      emitStreaming('stdout', text);
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.decode(chunk, { stream: true });
      if (!text) return;
      if (stderr.length < MAX_BUFFER_BYTES) {
        stderr += text.slice(0, MAX_BUFFER_BYTES - stderr.length);
      } else {
        stderrTruncated = true;
      }
      emitStreaming('stderr', text);
    });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cleanupPrivateTmp();
      reject(error);
    });
    child.on('close', (code, exitSignal) => {
      finish(code, exitSignal);
    });
  });
}
