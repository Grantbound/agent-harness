import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Writable } from 'node:stream';
import { scrubEnv } from './sandbox.js';
import { BLOCKED_VAR_NAMES, redactSecretPatterns, type SecretManager } from './secrets.js';
import { isSensitiveHostPath, type Workspace } from './workspace.js';

export const DEFAULT_TERMINAL_BUFFER_BYTES = 128 * 1024;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

export type TerminalStatus = 'running' | 'exited';
export type PtyBackendKind = 'python3' | 'script' | 'pipe';

export interface TerminalSession {
  id: string;
  title: string;
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalStatus;
  exitCode: number | null;
  buffer: string;
  backend: PtyBackendKind;
  createdAt: string;
}

export interface CreateTerminalOptions {
  id?: string;
  title?: string;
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
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalStatus;
  exitCode: number | null;
  rawBuffer: Buffer;
  backend: PtyBackendKind;
  createdAt: string;
  child: ChildProcess;
  resizeStream: Writable | null;
  exitPromise: Promise<void>;
}

const PYTHON_PTY_SCRIPT = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios

shell = sys.argv[1]
cols = max(1, int(sys.argv[2]))
rows = max(1, int(sys.argv[3]))

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

pid, master_fd = pty.fork()
if pid == 0:
    os.execvp(shell, [shell, "-i"])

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
  on(event: 'data', listener: (payload: TerminalDataEvent) => void): this;
  on(event: 'exit', listener: (payload: TerminalExitEvent) => void): this;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  once(event: 'data', listener: (payload: TerminalDataEvent) => void): this;
  once(event: 'exit', listener: (payload: TerminalExitEvent) => void): this;
  once(event: string | symbol, listener: (...args: unknown[]) => void): this;
  off(event: 'data', listener: (payload: TerminalDataEvent) => void): this;
  off(event: 'exit', listener: (payload: TerminalExitEvent) => void): this;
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
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
      exitCode: session.exitCode,
      buffer: session.rawBuffer.toString('utf8'),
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
    const cols = Math.min(Math.max(Math.floor(opts.cols ?? DEFAULT_COLS), 20), 500);
    const rows = Math.min(Math.max(Math.floor(opts.rows ?? DEFAULT_ROWS), 5), 200);
    const title = opts.title?.trim() || `Terminal ${++this.tabCounter}`;
    const shell = resolveDefaultShell(opts.shell ?? this.defaultShell);
    const requestedBackend = opts.backend ?? this.preferredBackend;
    const backend: PtyBackendKind = requestedBackend === 'auto' ? detectPtyBackend() : requestedBackend;

    const env: Record<string, string> = {
      ...scrubEnv(this.baseEnv),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      COLUMNS: String(cols),
      LINES: String(rows),
    };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (BLOCKED_VAR_NAMES.has(k) || k.startsWith('BASH_FUNC_')) continue;
      env[k] = v;
    }

    let child: ChildProcess;
    let resizeStream: Writable | null = null;

    if (backend === 'python3') {
      child = spawn('python3', ['-u', '-c', PYTHON_PTY_SCRIPT, shell, String(cols), String(rows)], {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
      const ctrl = child.stdio[3];
      resizeStream = ctrl && 'write' in ctrl ? (ctrl as Writable) : null;
    } else if (backend === 'script') {
      // shell has passed validateShellBinary (strict allowlist with zero metacharacters/whitespace)
      const scriptArgs = process.platform === 'darwin'
        ? ['-q', '/dev/null', shell, '-i']
        : ['-qefc', `${shell} -i`, '/dev/null'];
      child = spawn('script', scriptArgs, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      const pipeArgs = process.platform === 'win32'
        ? (/cmd(\.exe)?$/i.test(shell) ? [] : ['--noprofile', '--norc'])
        : ['-i'];
      child = spawn(shell, pipeArgs, {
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
      cwd,
      cols,
      rows,
      status: 'running',
      exitCode: null,
      rawBuffer: Buffer.alloc(0),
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

    return this.toPublic(internal);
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
    return true;
  }

  async killAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map(id => this.kill(id)));
  }
}
