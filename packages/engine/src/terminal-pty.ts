import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Writable } from 'node:stream';
import { defineCapability, type Capability, type Grantbound } from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';
import type { HarnessRuntime } from './runtime.js';
import { scrubEnv } from './sandbox.js';
import { BLOCKED_VAR_NAMES, redactSecretPatterns, type SecretManager } from './secrets.js';
import { isSensitiveHostPath, type Workspace } from './workspace.js';

export const DEFAULT_TERMINAL_BUFFER_BYTES = 128 * 1024;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_AGENT_READ_MAX_CHARS = 16_000;
const MAX_WAIT_MS = 30_000;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

export type TerminalStatus = 'running' | 'exited';
export type PtyBackendKind = 'python3' | 'script' | 'pipe';
export type TerminalKind =
  | 'shell'
  | 'python'
  | 'node'
  | 'ruby'
  | 'lua'
  | 'sqlite'
  | 'bun'
  | 'deno'
  | 'elixir'
  | 'ghci'
  | 'r'
  | 'julia';

export const TERMINAL_KINDS: readonly TerminalKind[] = [
  'shell',
  'python',
  'node',
  'ruby',
  'lua',
  'sqlite',
  'bun',
  'deno',
  'elixir',
  'ghci',
  'r',
  'julia',
] as const;

export interface TerminalSession {
  id: string;
  title: string;
  kind: TerminalKind;
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalStatus;
  exitCode: number | null;
  buffer: string;
  totalBytes: number;
  backend: PtyBackendKind;
  createdAt: string;
}

export interface CreateTerminalOptions {
  id?: string;
  title?: string;
  /** Interactive runtime kind: 'shell' (default) or a built-in REPL preset ('python', 'node', 'ruby', 'lua', 'sqlite', 'bun', 'deno', 'elixir', 'ghci', 'r', 'julia'). */
  kind?: TerminalKind;
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
  env?: Record<string, string>;
  backend?: 'auto' | PtyBackendKind;
}

export interface TerminalDataEvent {
  id: string;
  data: string;
}

export interface TerminalExitEvent {
  id: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface TerminalClosedEvent {
  id: string;
}

export interface TerminalOutputReadOptions {
  /** Monotonic byte offset returned by a previous read/write call for incremental output. */
  offset?: number;
  /** Maximum trailing characters to return (defaults to 16000 when reading without offset). */
  tailChars?: number;
  /** Strip ANSI escape sequences and normalize line endings for clean LLM consumption (default: true). */
  stripAnsi?: boolean;
}

export interface TerminalOutputSnapshot {
  id: string;
  title: string;
  kind: TerminalKind;
  status: TerminalStatus;
  exitCode: number | null;
  output: string;
  nextOffset: number;
  totalBytes: number;
  truncated: boolean;
}

export interface TerminalWriteAndWaitOptions {
  /** Append a trailing newline if input does not already end with \n or \r (default: false). */
  appendNewline?: boolean;
  /** Max time to wait for output in milliseconds (default: 4000, max: 30000; 0 returns immediately). */
  waitMs?: number;
  /** Consider output settled after this many ms of silence once output begins (default: 250). */
  idleMs?: number;
  /** Strip ANSI escape sequences from returned output (default: true). */
  stripAnsi?: boolean;
  signal?: AbortSignal;
}

export interface TerminalSessionManagerOptions {
  worktrees?: string[];
  maxBufferBytes?: number;
  shell?: string;
  env?: NodeJS.ProcessEnv;
  secrets?: SecretManager;
  backend?: 'auto' | PtyBackendKind;
}

interface InternalSession {
  id: string;
  title: string;
  kind: TerminalKind;
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalStatus;
  exitCode: number | null;
  rawBuffer: Buffer;
  totalBytes: number;
  backend: PtyBackendKind;
  createdAt: string;
  child: ChildProcess;
  resizeStream: Writable | null;
  exitPromise: Promise<void>;
}

const PYTHON_PTY_SCRIPT = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios

cols = max(1, int(sys.argv[1]))
rows = max(1, int(sys.argv[2]))
cmd_argv = sys.argv[3:]
if not cmd_argv:
    sys.exit(2)

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

pid, master_fd = pty.fork()
if pid == 0:
    os.execvp(cmd_argv[0], cmd_argv)

set_winsize(master_fd, rows, cols)

def forward_sig(signum, _frame):
    try:
        os.killpg(pid, signum)
    except OSError:
        pass

signal.signal(signal.SIGTERM, forward_sig)
signal.signal(signal.SIGINT, forward_sig)
signal.signal(signal.SIGHUP, forward_sig)

ctrl_fd = 3
try:
    os.fstat(ctrl_fd)
except OSError:
    ctrl_fd = -1

stdin_open = True
ctrl_open = ctrl_fd >= 0
ctrl_buf = b""
exit_status = None

try:
    while True:
        rlist = [master_fd]
        if stdin_open:
            rlist.append(0)
        if ctrl_open:
            rlist.append(ctrl_fd)
        try:
            ready, _, _ = select.select(rlist, [], [], 0.2)
        except InterruptedError:
            continue

        if master_fd in ready:
            try:
                data = os.read(master_fd, 4096)
            except OSError as e:
                if e.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            os.write(1, data)

        if stdin_open and 0 in ready:
            data = os.read(0, 4096)
            if not data:
                stdin_open = False
            else:
                try:
                    os.write(master_fd, data)
                except OSError:
                    break

        if ctrl_open and ctrl_fd in ready:
            chunk = os.read(ctrl_fd, 256)
            if not chunk:
                ctrl_open = False
            else:
                ctrl_buf += chunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    parts = line.decode("ascii", "ignore").strip().split()
                    if len(parts) == 2:
                        try:
                            new_cols = max(1, int(parts[0]))
                            new_rows = max(1, int(parts[1]))
                            set_winsize(master_fd, new_rows, new_cols)
                            os.killpg(pid, signal.SIGWINCH)
                        except Exception:
                            pass

        wpid, st = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exit_status = st
            while True:
                r, _, _ = select.select([master_fd], [], [], 0.05)
                if not r:
                    break
                try:
                    rem = os.read(master_fd, 4096)
                    if not rem:
                        break
                    os.write(1, rem)
                except OSError:
                    break
            break
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass

if exit_status is None:
    _, exit_status = os.waitpid(pid, 0)
code = os.waitstatus_to_exitcode(exit_status) if hasattr(os, "waitstatus_to_exitcode") else (exit_status >> 8)
sys.exit(code if code >= 0 else 128 + abs(code))
`.trim();

function canonicalizePath(target: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isInsideOrEqual(candidate: string, base: string): boolean {
  const normCandidate = CASE_INSENSITIVE_FS ? candidate.toLowerCase() : candidate;
  const normBase = CASE_INSENSITIVE_FS ? base.toLowerCase() : base;
  const rel = relative(normBase, normCandidate);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

function trimRingBuffer(buf: Buffer, maxBytes: number): Buffer {
  if (buf.byteLength <= maxBytes) return buf;
  let sliced = buf.subarray(buf.byteLength - maxBytes);
  // Skip up to 3 leading UTF-8 continuation bytes so sliced output remains valid UTF-8
  let offset = 0;
  while (offset < 3 && offset < sliced.byteLength && (sliced[offset]! & 0xc0) === 0x80) {
    offset++;
  }
  if (offset > 0) sliced = sliced.subarray(offset);
  return Buffer.from(sliced);
}

let cachedBackend: PtyBackendKind | undefined;

export function detectPtyBackend(): PtyBackendKind {
  if (cachedBackend) return cachedBackend;
  if (process.platform !== 'win32') {
    const py = spawnSync('python3', ['-c', 'import pty, fcntl, termios'], { stdio: 'ignore', timeout: 3000 });
    if (py.status === 0) {
      cachedBackend = 'python3';
      return cachedBackend;
    }
    const sc = spawnSync('which', ['script'], { stdio: 'ignore', timeout: 3000 });
    if (sc.status === 0) {
      cachedBackend = 'script';
      return cachedBackend;
    }
  }
  cachedBackend = 'pipe';
  return cachedBackend;
}

const ALLOWED_SHELL_BASENAMES = new Set<string>([
  'bash',
  'sh',
  'zsh',
  'dash',
  'fish',
  'ksh',
  'ash',
  'csh',
  'tcsh',
  'bash.exe',
  'sh.exe',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
]);

const MAX_CONCURRENT_TERMINALS = 16;

const REPL_PRESETS: Record<Exclude<TerminalKind, 'shell'>, { label: string; argv: () => string[] }> = {
  python: {
    label: 'Python REPL',
    argv: () => (process.platform === 'win32' ? ['python', '-i', '-u'] : ['python3', '-i', '-u']),
  },
  node: {
    label: 'Node.js REPL',
    argv: () => ['node', '-i'],
  },
  ruby: {
    label: 'Ruby REPL',
    argv: () => ['irb'],
  },
  lua: {
    label: 'Lua REPL',
    argv: () => ['lua', '-i'],
  },
  sqlite: {
    label: 'SQLite REPL',
    argv: () => ['sqlite3'],
  },
  bun: {
    label: 'Bun REPL',
    argv: () => ['bun', 'repl'],
  },
  deno: {
    label: 'Deno REPL',
    argv: () => ['deno', 'repl'],
  },
  elixir: {
    label: 'Elixir IEx',
    argv: () => ['iex'],
  },
  ghci: {
    label: 'Haskell GHCi',
    argv: () => ['ghci'],
  },
  r: {
    label: 'R REPL',
    argv: () => ['R', '--interactive', '--quiet', '--no-save'],
  },
  julia: {
    label: 'Julia REPL',
    argv: () => ['julia'],
  },
};

export function resolveTerminalKind(raw?: string): TerminalKind {
  const norm = (raw ?? 'shell').trim().toLowerCase();
  if (!norm || norm === 'shell' || norm === 'bash' || norm === 'sh' || norm === 'zsh' || norm === 'terminal') {
    return 'shell';
  }
  if (norm === 'python3' || norm === 'py') return 'python';
  if (norm === 'nodejs' || norm === 'js' || norm === 'javascript') return 'node';
  if (norm === 'irb') return 'ruby';
  if (norm === 'sqlite3') return 'sqlite';
  if (norm === 'iex') return 'elixir';
  if ((TERMINAL_KINDS as readonly string[]).includes(norm)) {
    return norm as TerminalKind;
  }
  throw new Error(
    `TERMINAL_KIND_INVALID:${raw} (allowed: ${TERMINAL_KINDS.join(', ')})`,
  );
}

/** Strip ANSI CSI/OSC/DCS escape sequences and BiDi controls, normalizing CRLF to LF for clean agent consumption. */
export function stripTerminalAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function validateShellBinary(candidate: string): string {
  const trimmed = candidate.trim();
  if (!trimmed || /[\x00-\x1f\x7f;&|`$<>'"\s]/.test(trimmed)) {
    throw new Error(`TERMINAL_SHELL_FORBIDDEN:${trimmed}`);
  }
  const base = trimmed.replace(/^.*[/\\]/, '').toLowerCase();
  if (!ALLOWED_SHELL_BASENAMES.has(base)) {
    throw new Error(`TERMINAL_SHELL_FORBIDDEN:${trimmed} (only standard interactive shells are allowed)`);
  }
  return trimmed;
}

function resolveDefaultShell(preferred?: string): string {
  if (preferred?.trim()) return validateShellBinary(preferred);
  if (process.platform === 'win32') {
    const bashProbe = spawnSync('bash', ['--version'], { stdio: 'ignore', timeout: 2000 });
    if (bashProbe.status === 0) return 'bash';
    return validateShellBinary(process.env.COMSPEC?.trim() || 'cmd.exe');
  }
  const envShell = process.env.SHELL?.trim();
  if (envShell && existsSync(envShell)) {
    try {
      return validateShellBinary(envShell);
    } catch {
      /* fall back to standard shell */
    }
  }
  if (existsSync('/bin/bash')) return '/bin/bash';
  return '/bin/sh';
}

function resolveCommandArgv(kind: TerminalKind, preferredShell: string, backend: PtyBackendKind): string[] {
  if (kind !== 'shell') {
    return REPL_PRESETS[kind].argv();
  }
  const shell = resolveDefaultShell(preferredShell);
  if (backend === 'pipe' && process.platform === 'win32') {
    return /cmd(\.exe)?$/i.test(shell) ? [shell] : [shell, '--noprofile', '--norc'];
  }
  return [shell, '-i'];
}

function killProcessTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      /* fall back to direct pid */
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    /* already exited */
  }
}

export interface TerminalSessionManager {
  on(event: 'created', listener: (session: TerminalSession) => void): this;
  on(event: 'data', listener: (payload: TerminalDataEvent) => void): this;
  on(event: 'exit', listener: (payload: TerminalExitEvent) => void): this;
  on(event: 'closed', listener: (payload: TerminalClosedEvent) => void): this;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  once(event: 'created', listener: (session: TerminalSession) => void): this;
  once(event: 'data', listener: (payload: TerminalDataEvent) => void): this;
  once(event: 'exit', listener: (payload: TerminalExitEvent) => void): this;
  once(event: 'closed', listener: (payload: TerminalClosedEvent) => void): this;
  once(event: string | symbol, listener: (...args: unknown[]) => void): this;
  off(event: 'created', listener: (session: TerminalSession) => void): this;
  off(event: 'data', listener: (payload: TerminalDataEvent) => void): this;
  off(event: 'exit', listener: (payload: TerminalExitEvent) => void): this;
  off(event: 'closed', listener: (payload: TerminalClosedEvent) => void): this;
  off(event: string | symbol, listener: (...args: unknown[]) => void): this;
}

/**
 * Manages multiple interactive PTY terminal tabs scoped to a workspace and its registered worktrees.
 * Scrubs ambient secrets before spawning shells and caps per-tab output history at 128KB.
 */
export class TerminalSessionManager extends EventEmitter {
  private readonly workspaceRoot: string;
  private readonly worktrees = new Set<string>();
  private readonly sessions = new Map<string, InternalSession>();
  private readonly maxBufferBytes: number;
  private readonly defaultShell: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly secrets?: SecretManager;
  private readonly preferredBackend: 'auto' | PtyBackendKind;
  private tabCounter = 0;

  constructor(workspaceOrRoot: string | Workspace, options: TerminalSessionManagerOptions = {}) {
    super();
    const rawRoot = typeof workspaceOrRoot === 'string' ? workspaceOrRoot : workspaceOrRoot.root;
    this.workspaceRoot = canonicalizePath(resolve(rawRoot));
    this.maxBufferBytes = Math.max(1024, Math.floor(options.maxBufferBytes ?? DEFAULT_TERMINAL_BUFFER_BYTES));
    this.defaultShell = resolveDefaultShell(options.shell);
    this.baseEnv = options.env ?? process.env;
    this.secrets = options.secrets;
    this.preferredBackend = options.backend ?? 'auto';
    for (const wt of options.worktrees ?? []) {
      this.registerWorktree(wt);
    }
  }

  registerWorktree(worktreePath: string): void {
    if (!worktreePath?.trim()) return;
    this.worktrees.add(canonicalizePath(resolve(worktreePath)));
  }

  unregisterWorktree(worktreePath: string): boolean {
    if (!worktreePath?.trim()) return false;
    return this.worktrees.delete(canonicalizePath(resolve(worktreePath)));
  }

  getAllowedRoots(): string[] {
    return [this.workspaceRoot, ...this.worktrees];
  }

  validateCwd(requestedCwd?: string): string {
    const candidate = requestedCwd?.trim()
      ? (isAbsolute(requestedCwd) ? resolve(requestedCwd) : resolve(this.workspaceRoot, requestedCwd))
      : this.workspaceRoot;

    if (!existsSync(candidate)) {
      throw new Error(`TERMINAL_CWD_NOT_FOUND:${candidate}`);
    }
    const st = statSync(candidate);
    if (!st.isDirectory()) {
      throw new Error(`TERMINAL_CWD_NOT_DIRECTORY:${candidate}`);
    }

    const canon = canonicalizePath(candidate);
    if (isSensitiveHostPath(canon)) {
      throw new Error('TERMINAL_CWD_SENSITIVE_HOST_DENIED');
    }

    const allowed = this.getAllowedRoots();
    const inside = allowed.some(root => isInsideOrEqual(canon, root));
    if (!inside) {
      throw new Error(`TERMINAL_CWD_OUTSIDE_WORKSPACE:${canon}`);
    }
    return canon;
  }

  private toPublic(session: InternalSession): TerminalSession {
    return {
      id: session.id,
      title: session.title,
      kind: session.kind,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
      exitCode: session.exitCode,
      buffer: session.rawBuffer.toString('utf8'),
      totalBytes: session.totalBytes,
      backend: session.backend,
      createdAt: session.createdAt,
    };
  }

  create(opts: CreateTerminalOptions = {}): TerminalSession {
    const runningCount = [...this.sessions.values()].filter(s => s.status === 'running').length;
    if (runningCount >= MAX_CONCURRENT_TERMINALS) {
      throw new Error(`TERMINAL_MAX_CONCURRENT:${MAX_CONCURRENT_TERMINALS}`);
    }
    const cwd = this.validateCwd(opts.cwd);
    const id = opts.id?.trim() || randomUUID();
    if (this.sessions.has(id)) {
      throw new Error(`TERMINAL_ID_EXISTS:${id}`);
    }
    const kind = resolveTerminalKind(opts.kind);
    const cols = Math.min(Math.max(Math.floor(opts.cols ?? DEFAULT_COLS), 20), 500);
    const rows = Math.min(Math.max(Math.floor(opts.rows ?? DEFAULT_ROWS), 5), 200);
    const defaultLabel = kind === 'shell' ? 'Terminal' : REPL_PRESETS[kind].label;
    const title = opts.title?.trim() || `${defaultLabel} ${++this.tabCounter}`;
    const requestedBackend = opts.backend ?? this.preferredBackend;
    const backend: PtyBackendKind = requestedBackend === 'auto' ? detectPtyBackend() : requestedBackend;
    const argv = resolveCommandArgv(kind, opts.shell ?? this.defaultShell, backend);

    const env: Record<string, string> = {
      ...scrubEnv(this.baseEnv),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      COLUMNS: String(cols),
      LINES: String(rows),
      ...(kind === 'python' ? { PYTHONUNBUFFERED: '1' } : {}),
    };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (BLOCKED_VAR_NAMES.has(k) || k.startsWith('BASH_FUNC_')) continue;
      env[k] = v;
    }

    let child: ChildProcess;
    let resizeStream: Writable | null = null;

    if (backend === 'python3') {
      child = spawn('python3', ['-u', '-c', PYTHON_PTY_SCRIPT, String(cols), String(rows), ...argv], {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
      const ctrl = child.stdio[3];
      resizeStream = ctrl && 'write' in ctrl ? (ctrl as Writable) : null;
    } else if (backend === 'script') {
      // argv is derived strictly from allowlisted shells or REPL_PRESETS (zero shell metacharacters)
      const scriptArgs = process.platform === 'darwin'
        ? ['-q', '/dev/null', ...argv]
        : ['-qefc', argv.join(' '), '/dev/null'];
      child = spawn('script', scriptArgs, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    child.stdin?.on('error', () => {
      /* ignore async EPIPE when terminal exits mid-write */
    });

    const redactDynamic = (text: string): string =>
      this.secrets ? this.secrets.redactText(text) : redactSecretPatterns(text);
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>(r => {
      resolveExit = r;
    });

    const internal: InternalSession = {
      id,
      title,
      kind,
      cwd,
      cols,
      rows,
      status: 'running',
      exitCode: null,
      rawBuffer: Buffer.alloc(0),
      totalBytes: 0,
      backend,
      createdAt: new Date().toISOString(),
      child,
      resizeStream,
      exitPromise,
    };
    this.sessions.set(id, internal);

    let overlapTail = '';
    const handleOutput = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text) return;
      const combined = overlapTail + text;
      const redactedCombined = redactDynamic(combined);
      let safeText: string;
      if (redactedCombined.startsWith(overlapTail)) {
        safeText = redactedCombined.slice(overlapTail.length);
      } else {
        // A secret spanned the chunk boundary; emit the redacted delta and scrub the stored ring buffer
        safeText = redactDynamic(text);
      }
      overlapTail = redactedCombined.slice(-256);
      const chunkBuf = Buffer.from(safeText, 'utf8');
      internal.totalBytes += chunkBuf.byteLength;
      const nextBuf = trimRingBuffer(Buffer.concat([internal.rawBuffer, chunkBuf]), this.maxBufferBytes);
      const bufStr = nextBuf.toString('utf8');
      const scrubbedBuf = redactDynamic(bufStr);
      internal.rawBuffer = scrubbedBuf === bufStr ? nextBuf : Buffer.from(scrubbedBuf, 'utf8');
      this.emit('data', { id, data: safeText } satisfies TerminalDataEvent);
    };

    child.stdout?.on('data', handleOutput);
    child.stderr?.on('data', handleOutput);

    let exited = false;
    const finishExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      internal.status = 'exited';
      internal.exitCode = code ?? (signal ? 128 : 0);
      resolveExit();
      this.emit('exit', { id, exitCode: internal.exitCode, signal } satisfies TerminalExitEvent);
    };

    child.on('error', err => {
      handleOutput(`\r\n[terminal error: ${err.message}]\r\n`);
      finishExit(1, null);
    });
    child.on('exit', (code, signal) => {
      finishExit(code, signal);
    });
    child.on('close', (code, signal) => {
      finishExit(code, signal);
    });

    const pub = this.toPublic(internal);
    this.emit('created', pub);
    return pub;
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
    if (session.status !== 'running') throw new Error(`TERMINAL_NOT_RUNNING:${id}`);
    if (!session.child.stdin || session.child.stdin.destroyed) {
      throw new Error(`TERMINAL_STDIN_CLOSED:${id}`);
    }
    session.child.stdin.write(data);
  }

  readOutput(id: string, opts: TerminalOutputReadOptions = {}): TerminalOutputSnapshot {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
    const ringStart = Math.max(0, session.totalBytes - session.rawBuffer.byteLength);
    let truncated = false;
    let slice: Buffer;

    if (typeof opts.offset === 'number' && Number.isFinite(opts.offset) && opts.offset >= 0) {
      const reqOffset = Math.floor(opts.offset);
      if (reqOffset >= session.totalBytes) {
        slice = Buffer.alloc(0);
      } else if (reqOffset < ringStart) {
        truncated = true;
        slice = session.rawBuffer;
      } else {
        let rel = reqOffset - ringStart;
        // Skip up to 3 leading UTF-8 continuation bytes so output remains valid UTF-8
        let skip = 0;
        while (skip < 3 && rel + skip < session.rawBuffer.byteLength && (session.rawBuffer[rel + skip]! & 0xc0) === 0x80) {
          skip++;
        }
        slice = session.rawBuffer.subarray(rel + skip);
      }
    } else {
      truncated = ringStart > 0;
      slice = session.rawBuffer;
    }

    let text = slice.toString('utf8');
    if (opts.stripAnsi !== false) {
      text = stripTerminalAnsi(text);
    }
    const maxChars = typeof opts.tailChars === 'number' && Number.isFinite(opts.tailChars) && opts.tailChars > 0
      ? Math.floor(opts.tailChars)
      : (opts.offset === undefined ? DEFAULT_AGENT_READ_MAX_CHARS : undefined);
    if (maxChars !== undefined && text.length > maxChars) {
      truncated = true;
      text = text.slice(-maxChars);
    }

    return {
      id: session.id,
      title: session.title,
      kind: session.kind,
      status: session.status,
      exitCode: session.exitCode,
      output: text,
      nextOffset: session.totalBytes,
      totalBytes: session.totalBytes,
      truncated,
    };
  }

  async waitForOutput(
    id: string,
    offset: number,
    opts: { waitMs?: number; idleMs?: number; stripAnsi?: boolean; tailChars?: number; signal?: AbortSignal } = {},
  ): Promise<TerminalOutputSnapshot> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
    const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(opts.waitMs ?? 1500)));
    const idleMs = Math.max(50, Math.min(5000, Math.floor(opts.idleMs ?? 250)));

    if (waitMs > 0 && session.status === 'running' && !opts.signal?.aborted) {
      await new Promise<void>(resolveWait => {
        let done = false;
        let idleTimer: NodeJS.Timeout | undefined;
        let maxTimer: NodeJS.Timeout | undefined;

        const finish = () => {
          if (done) return;
          done = true;
          if (idleTimer) clearTimeout(idleTimer);
          if (maxTimer) clearTimeout(maxTimer);
          this.off('data', onData);
          this.off('exit', onExit);
          opts.signal?.removeEventListener('abort', onAbort);
          resolveWait();
        };

        const bumpIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(finish, idleMs);
          idleTimer.unref?.();
        };

        const onData = (ev: TerminalDataEvent) => {
          if (ev.id !== id) return;
          bumpIdle();
        };
        const onExit = (ev: TerminalExitEvent) => {
          if (ev.id !== id) return;
          finish();
        };
        const onAbort = () => finish();

        this.on('data', onData);
        this.on('exit', onExit);
        opts.signal?.addEventListener('abort', onAbort, { once: true });

        maxTimer = setTimeout(finish, waitMs);
        maxTimer.unref?.();

        // If new bytes already arrived since `offset`, start the idle settle window immediately
        if (session.totalBytes > offset) {
          bumpIdle();
        }
      });
    }

    return this.readOutput(id, {
      offset,
      stripAnsi: opts.stripAnsi,
      tailChars: opts.tailChars,
    });
  }

  async writeAndWait(
    id: string,
    input: string,
    opts: TerminalWriteAndWaitOptions = {},
  ): Promise<TerminalOutputSnapshot> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
    const startOffset = session.totalBytes;
    const payload = opts.appendNewline && !input.endsWith('\n') && !input.endsWith('\r')
      ? `${input}\n`
      : input;
    this.write(id, payload);
    return this.waitForOutput(id, startOffset, {
      waitMs: opts.waitMs ?? 4000,
      idleMs: opts.idleMs ?? 250,
      stripAnsi: opts.stripAnsi ?? true,
      signal: opts.signal,
    });
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
    const nextCols = Math.min(Math.max(Math.floor(cols), 20), 500);
    const nextRows = Math.min(Math.max(Math.floor(rows), 5), 200);
    session.cols = nextCols;
    session.rows = nextRows;

    if (session.status === 'running' && session.resizeStream && !session.resizeStream.destroyed) {
      try {
        session.resizeStream.write(`${nextCols} ${nextRows}\n`);
      } catch {
        /* ignore resize pipe error if exiting */
      }
    }
  }

  get(id: string): TerminalSession | undefined {
    const session = this.sessions.get(id);
    return session ? this.toPublic(session) : undefined;
  }

  getBuffer(id: string): string {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
    return session.rawBuffer.toString('utf8');
  }

  list(): TerminalSession[] {
    return [...this.sessions.values()].map(s => this.toPublic(s));
  }

  async kill(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;

    if (session.status === 'running') {
      try {
        session.resizeStream?.end();
      } catch {
        /* ignore */
      }
      try {
        session.child.stdin?.end();
      } catch {
        /* ignore */
      }
      killProcessTree(session.child.pid, 'SIGTERM');

      const forceTimer = setTimeout(() => {
        if (session.status === 'running') {
          killProcessTree(session.child.pid, 'SIGKILL');
        }
      }, 500);
      forceTimer.unref?.();

      await Promise.race([
        session.exitPromise,
        new Promise<void>(r => {
          const t = setTimeout(r, 1200);
          t.unref?.();
        }),
      ]);
      clearTimeout(forceTimer);
    }

    this.sessions.delete(id);
    this.emit('closed', { id } satisfies TerminalClosedEvent);
    return true;
  }

  async killAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map(id => this.kill(id)));
  }
}

function asRec(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

function strVal(rec: Record<string, unknown>, key: string): string {
  const v = rec[key];
  return typeof v === 'string' ? v : '';
}

function numVal(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function boolVal(rec: Record<string, unknown>, key: string): boolean | undefined {
  const v = rec[key];
  return typeof v === 'boolean' ? v : undefined;
}

/**
 * Register Grantbound persistent interactive terminal & REPL capabilities on the given `Grantbound` cup:
 * - `workspace.terminal_open` (high) — open a persistent PTY shell or interactive REPL (`python`, `node`, `ruby`, `lua`, `sqlite`, `bun`, `deno`, `elixir`, `ghci`, `r`, `julia`)
 * - `workspace.terminal_write` (high) — write input/commands/REPL code (or control chars like Ctrl-C `\u0003`) and return settled incremental output
 * - `workspace.terminal_read` (low) — read incremental or trailing output from a persistent terminal/REPL
 * - `workspace.terminal_list` (low) — list or inspect persistent terminals/REPLs
 * - `workspace.terminal_close` (medium) — terminate and remove a persistent terminal/REPL
 */
export function registerTerminalCapabilities(
  cup: Grantbound,
  manager: TerminalSessionManager,
  workspace?: Workspace,
  runtime?: HarnessRuntime,
): Capability[] {
  const capabilities: Capability[] = [
    defineCapability({
      id: 'workspace.terminal_open',
      description:
        'Open a persistent interactive PTY terminal or REPL (shell, python, node, ruby, lua, sqlite, bun, deno, elixir, ghci, r, julia) scoped to the workspace. State (cwd, env vars, REPL variables, active debugger/server) persists across turns until closed.',
      operation: 'execute',
      version: '1.0',
      risk: 'high',
      sensitivity: 'confidential',
      sideEffects: ['process_spawn', 'terminal_session'],
      reversibility: 'reversible',
      reverseCapability: 'workspace.terminal_close',
      confirmation: 'none',
      idempotency: 'none',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Open Persistent Terminal / REPL', group: 'terminals', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: [...TERMINAL_KINDS],
            description: 'Interactive runtime to launch: "shell" (default) or a REPL preset ("python", "node", "ruby", "lua", "sqlite", "bun", "deno", "elixir", "ghci", "r", "julia").',
          },
          title: { type: 'string', description: 'Optional human-friendly tab title (e.g. "Python Data REPL" or "Dev Shell").' },
          cwd: { type: 'string', description: 'Optional workspace-relative working directory.' },
          shell: { type: 'string', description: 'Optional interactive shell binary when kind is "shell" (e.g. "bash", "zsh", "sh").' },
          cols: { type: 'number', description: 'Optional PTY columns (20-500, default 80).' },
          rows: { type: 'number', description: 'Optional PTY rows (5-200, default 24).' },
          waitMs: { type: 'number', description: 'Milliseconds to wait for initial banner/prompt (default: 600, max: 30000).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRec(input);
        const kind = resolveTerminalKind(strVal(rec, 'kind') || 'shell');
        const title = strVal(rec, 'title') || undefined;
        const shell = kind === 'shell' ? (strVal(rec, 'shell') || undefined) : undefined;
        const cols = numVal(rec, 'cols');
        const rows = numVal(rec, 'rows');
        const waitMs = numVal(rec, 'waitMs') ?? 600;
        const rawCwd = strVal(rec, 'cwd').trim();
        let cwd: string | undefined;
        if (rawCwd) {
          const normSegs = rawCwd.replace(/\\/g, '/').split('/').filter(Boolean);
          if (normSegs.some(seg => seg.toLowerCase() === HARNESS_DIR.toLowerCase() || seg.toLowerCase() === '.git')) {
            throw new Error('TERMINAL_CWD_FORBIDDEN: persistent terminals cannot start inside .harness/ or .git/');
          }
          cwd = workspace ? await workspace.resolveExisting(rawCwd) : resolve(rawCwd);
        }
        const session = manager.create({ kind, title, cwd, shell, cols, rows });
        const snap = await manager.waitForOutput(session.id, 0, {
          waitMs,
          idleMs: 200,
          stripAnsi: true,
        });
        return {
          id: session.id,
          title: session.title,
          kind: session.kind,
          cwd: session.cwd,
          backend: session.backend,
          status: snap.status,
          exitCode: snap.exitCode,
          output: snap.output,
          nextOffset: snap.nextOffset,
        };
      },
    }),
    defineCapability({
      id: 'workspace.terminal_write',
      description:
        'Send input (a shell command, REPL expression, or control key like "\\u0003" for Ctrl-C / "\\u0004" for Ctrl-D) to a running persistent terminal/REPL, wait briefly for output to settle, and return the new incremental output.',
      operation: 'execute',
      version: '1.0',
      risk: 'high',
      sensitivity: 'confidential',
      sideEffects: ['process_exec', 'terminal_input'],
      reversibility: 'irreversible',
      confirmation: 'none',
      idempotency: 'none',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Write to Terminal / REPL', group: 'terminals', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['id', 'input'],
        properties: {
          id: { type: 'string', description: 'Persistent terminal/REPL ID returned by workspace.terminal_open or workspace.terminal_list.' },
          input: { type: 'string', description: 'Text or control sequence to write to stdin (e.g. "x = 42\\n", "pytest -q\\n", or "\\u0003" for Ctrl-C).' },
          appendNewline: {
            type: 'boolean',
            description: 'Append a trailing newline automatically if input does not end with \\n or \\r (default: true; set false for raw control keys like Ctrl-C).',
          },
          waitMs: { type: 'number', description: 'Max milliseconds to wait for output (default: 4000, max: 30000; 0 returns immediately).' },
          idleMs: { type: 'number', description: 'Milliseconds of output silence before returning early once output starts (default: 250).' },
          stripAnsi: { type: 'boolean', description: 'Strip ANSI color/control codes from returned output (default: true).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRec(input);
        const id = strVal(rec, 'id').trim();
        if (!id) throw new Error('TERMINAL_ID_REQUIRED');
        if (typeof rec.input !== 'string') throw new Error('TERMINAL_INPUT_REQUIRED');
        const rawInput = rec.input;

        // Enforce workspace blockedBashPatterns on persistent terminal writes as well
        const blockedPatterns = runtime?.blockedBashPatterns;
        if (Array.isArray(blockedPatterns) && blockedPatterns.length > 0) {
          for (const pattern of blockedPatterns) {
            if (!pattern) continue;
            const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), 'i');
            if (re.test(rawInput)) {
              throw new Error(`TERMINAL_INPUT_BLOCKED: input matches blocked pattern ${re.source}`);
            }
          }
        }

        const isSingleControlChar = rawInput.length === 1 && rawInput.charCodeAt(0) < 0x20 && rawInput !== '\n' && rawInput !== '\r';
        const appendNewline = boolVal(rec, 'appendNewline') ?? !isSingleControlChar;
        const waitMs = numVal(rec, 'waitMs') ?? 4000;
        const idleMs = numVal(rec, 'idleMs') ?? 250;
        const stripAnsi = boolVal(rec, 'stripAnsi') ?? true;

        return manager.writeAndWait(id, rawInput, {
          appendNewline,
          waitMs,
          idleMs,
          stripAnsi,
        });
      },
    }),
    defineCapability({
      id: 'workspace.terminal_read',
      description:
        'Read output from a persistent terminal/REPL. Pass `offset` (from a prior nextOffset) for incremental new output, or omit to read recent scrollback. Optional `waitMs` waits briefly for new output.',
      operation: 'execute',
      version: '1.0',
      risk: 'low',
      sensitivity: 'confidential',
      sideEffects: [],
      reversibility: 'reversible',
      confirmation: 'none',
      idempotency: 'supported',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Read Terminal Output', group: 'terminals', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Persistent terminal/REPL ID.' },
          offset: { type: 'number', description: 'Optional monotonic byte offset from a previous nextOffset to read only new output.' },
          tailChars: { type: 'number', description: 'Optional maximum trailing characters to return (default: 16000 when offset is omitted).' },
          waitMs: { type: 'number', description: 'Optional milliseconds to wait for new output before returning (default: 0, max: 30000).' },
          idleMs: { type: 'number', description: 'Optional silence settle window when waitMs > 0 (default: 250).' },
          stripAnsi: { type: 'boolean', description: 'Strip ANSI escape sequences (default: true).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRec(input);
        const id = strVal(rec, 'id').trim();
        if (!id) throw new Error('TERMINAL_ID_REQUIRED');
        const offset = numVal(rec, 'offset');
        const tailChars = numVal(rec, 'tailChars');
        const waitMs = numVal(rec, 'waitMs') ?? 0;
        const idleMs = numVal(rec, 'idleMs') ?? 250;
        const stripAnsi = boolVal(rec, 'stripAnsi') ?? true;

        if (waitMs > 0) {
          const current = manager.get(id);
          if (!current) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
          return manager.waitForOutput(id, offset ?? current.totalBytes, {
            waitMs,
            idleMs,
            stripAnsi,
            tailChars,
          });
        }
        return manager.readOutput(id, { offset, tailChars, stripAnsi });
      },
    }),
    defineCapability({
      id: 'workspace.terminal_list',
      description: 'List all active and exited persistent terminals/REPLs (or inspect one by id) without returning full scrollback.',
      operation: 'execute',
      version: '1.0',
      risk: 'low',
      sensitivity: 'confidential',
      sideEffects: [],
      reversibility: 'reversible',
      confirmation: 'none',
      idempotency: 'supported',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'List Persistent Terminals', group: 'terminals', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Optional terminal ID to inspect a single session.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRec(input);
        const id = strVal(rec, 'id').trim();
        const summarize = (t: TerminalSession) => ({
          id: t.id,
          title: t.title,
          kind: t.kind,
          cwd: t.cwd,
          status: t.status,
          exitCode: t.exitCode,
          backend: t.backend,
          totalBytes: t.totalBytes,
          createdAt: t.createdAt,
        });
        if (id) {
          const t = manager.get(id);
          if (!t) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
          return { terminal: summarize(t) };
        }
        const terminals = manager.list().map(summarize);
        return { count: terminals.length, terminals };
      },
    }),
    defineCapability({
      id: 'workspace.terminal_close',
      description: 'Gracefully terminate and remove a persistent terminal/REPL by id (or close all when all=true).',
      operation: 'execute',
      version: '1.0',
      risk: 'medium',
      sensitivity: 'confidential',
      sideEffects: ['process_terminate'],
      reversibility: 'irreversible',
      confirmation: 'none',
      idempotency: 'supported',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Close Persistent Terminal', group: 'terminals', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Persistent terminal/REPL ID to close.' },
          all: { type: 'boolean', description: 'Set true to close all persistent terminals/REPLs.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRec(input);
        const all = boolVal(rec, 'all') === true;
        if (all) {
          const ids = manager.list().map(t => t.id);
          await manager.killAll();
          return { closedAll: true, closedIds: ids, count: ids.length };
        }
        const id = strVal(rec, 'id').trim();
        if (!id) throw new Error('TERMINAL_ID_REQUIRED');
        const closed = await manager.kill(id);
        if (!closed) throw new Error(`TERMINAL_NOT_FOUND:${id}`);
        return { id, closed: true };
      },
    }),
  ];

  for (const cap of capabilities) {
    cup.register(cap);
  }
  return capabilities;
}
