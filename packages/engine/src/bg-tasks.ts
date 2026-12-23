import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { defineCapability, type Capability, type Grantbound } from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  createStreamingRedactor,
  detectOsSandbox,
  scrubEnv,
  type OsSandboxKind,
} from './sandbox.js';
import { BLOCKED_VAR_NAMES, redactSecretPatterns } from './secrets.js';
import type { Workspace } from './workspace.js';

export const DEFAULT_BG_OUTPUT_MAX_BYTES = 64 * 1024; // 64 KiB ring buffer
export const MAX_CONCURRENT_BG_TASKS = 16;

const BG_HARNESS_SHELL_PATH_RE = /(?:^|[\s'"`=:/\\])\.harness(?:[/\\]|$|[\s'"`;|&)])|\bgrantbound\.db(?:-wal|-shm)?\b/i;

function assertNoHarnessAccessInBgCommand(command: string): void {
  if (BG_HARNESS_SHELL_PATH_RE.test(command)) {
    throw new Error('HARNESS_SHELL_ACCESS_FORBIDDEN: background commands cannot read or modify .harness/ or grantbound.db');
  }
}

export type BackgroundTaskStatus = 'running' | 'exited' | 'stopped' | 'failed';

export interface BackgroundTaskStartOptions {
  command: string;
  cwd?: string;
  label?: string;
  env?: Record<string, string>;
  redact?: (text: string) => string;
  maxOutputBytes?: number;
  osSandbox?: 'auto' | 'strict' | 'off';
  allowNetwork?: boolean;
}

export interface BackgroundTaskRecord {
  id: string;
  label: string;
  command: string;
  cwd: string;
  status: BackgroundTaskStatus;
  pid: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: string;
  endedAt?: string;
  urls: string[];
  ports: number[];
  outputBytes: number;
  truncated: boolean;
}

export interface BackgroundTaskOutput {
  id: string;
  status: BackgroundTaskStatus;
  output: string;
  truncated: boolean;
  totalBytes: number;
  urls: string[];
  ports: number[];
}

export interface BackgroundTaskManagerOptions {
  defaultCwd?: string;
  redact?: (text: string) => string;
  maxOutputBytes?: number;
  osSandbox?: 'auto' | 'strict' | 'off';
  allowNetwork?: boolean;
  maxTasks?: number;
}

interface InternalTaskState {
  record: BackgroundTaskRecord;
  child: ChildProcess;
  buffer: Buffer;
  maxBytes: number;
  totalBytes: number;
  truncated: boolean;
  stopping: boolean;
  closePromise: Promise<void>;
  urlSet: Set<string>;
  portSet: Set<number>;
}

/** Re-export Grantbound's process env scrubber under a descriptive name for callers. */
export function scrubProcessEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return scrubEnv(env);
}

const LOCALHOST_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s'"<>)]*)?/gi;
const BARE_LOCALHOST_RE = /\b(?:localhost|127\.0\.0\.1):(\d{2,5})\b/gi;
const PORT_LISTEN_RE = /\b(?:listening|started|running|serving|ready)\s+(?:on|at)\s+(?:https?:\/\/[^\s:]+:)?(?:port\s+)?(\d{2,5})\b/gi;

/** Detect localhost URLs and listening ports from shell task stdout/stderr. */
export function detectLocalUrls(text: string): { urls: string[]; ports: number[] } {
  const urls = new Set<string>();
  const ports = new Set<number>();

  const recordPort = (portNum: number, explicitUrl?: string) => {
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return;
    ports.add(portNum);
    if (explicitUrl) {
      const normalized = explicitUrl
        .replace(/\/\/0\.0\.0\.0:/i, '//localhost:')
        .replace(/\/\/\[::1\]:/i, '//localhost:')
        .replace(/[.,;]+$/, '');
      urls.add(normalized);
    } else {
      urls.add(`http://localhost:${portNum}`);
    }
  };

  LOCALHOST_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOCALHOST_URL_RE.exec(text)) !== null) {
    recordPort(Number.parseInt(m[1]!, 10), m[0]);
  }

  BARE_LOCALHOST_RE.lastIndex = 0;
  while ((m = BARE_LOCALHOST_RE.exec(text)) !== null) {
    const port = Number.parseInt(m[1]!, 10);
    if (!ports.has(port)) {
      recordPort(port);
    }
  }

  PORT_LISTEN_RE.lastIndex = 0;
  while ((m = PORT_LISTEN_RE.exec(text)) !== null) {
    const port = Number.parseInt(m[1]!, 10);
    if (!ports.has(port)) {
      recordPort(port);
    }
  }

  return { urls: [...urls], ports: [...ports] };
}

function killTaskProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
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

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const val = input[key];
  return typeof val === 'string' ? val : '';
}

function num(input: Record<string, unknown>, key: string): number | undefined {
  const val = input[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

/**
 * Manages long-running background shell tasks (dev servers, watchers, test suites)
 * with Grantbound OS sandboxing, env scrubbing, secret redaction, 64KB ring-buffered output,
 * automatic `localhost:<port>` URL detection, and EventEmitter notifications.
 */
export class BackgroundTaskManager extends EventEmitter {
  private readonly tasks = new Map<string, InternalTaskState>();
  private readonly defaultCwd: string;
  private readonly defaultRedact?: (text: string) => string;
  private readonly defaultMaxOutputBytes: number;
  private readonly defaultOsSandbox: 'auto' | 'strict' | 'off';
  private readonly defaultAllowNetwork: boolean;
  private readonly maxTasks: number;

  constructor(options: BackgroundTaskManagerOptions = {}) {
    super();
    this.defaultCwd = resolve(options.defaultCwd ?? process.cwd());
    this.defaultRedact = options.redact;
    this.defaultMaxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_BG_OUTPUT_MAX_BYTES);
    this.defaultOsSandbox = options.osSandbox ?? 'auto';
    this.defaultAllowNetwork = options.allowNetwork ?? false;
    this.maxTasks = Math.max(1, options.maxTasks ?? MAX_CONCURRENT_BG_TASKS);
  }

  start(opts: BackgroundTaskStartOptions): BackgroundTaskRecord {
    const command = opts.command?.trim();
    if (!command) throw new Error('BG_COMMAND_REQUIRED');
    assertNoHarnessAccessInBgCommand(command);

    const runningCount = [...this.tasks.values()].filter(t => t.record.status === 'running').length;
    if (runningCount >= this.maxTasks) {
      throw new Error(`BG_MAX_CONCURRENT_TASKS:${this.maxTasks}`);
    }

    const id = `bg_${randomUUID().slice(0, 8)}`;
    const cwd = resolve(opts.cwd ?? this.defaultCwd);
    const label = opts.label?.trim() || command.slice(0, 60);
    const maxBytes = Math.max(1024, opts.maxOutputBytes ?? this.defaultMaxOutputBytes);
    const redactFn = opts.redact ?? this.defaultRedact;
    const osSandbox = opts.osSandbox ?? this.defaultOsSandbox;
    const allowNetwork = opts.allowNetwork ?? this.defaultAllowNetwork;

    const env: Record<string, string> = { ...scrubProcessEnv(process.env) };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (BLOCKED_VAR_NAMES.has(k) || k.startsWith('BASH_FUNC_')) continue;
      env[k] = v;
    }

    const sandbox: OsSandboxKind = osSandbox === 'off' ? 'none' : detectOsSandbox();
    if (osSandbox === 'strict' && sandbox === 'none') {
      throw new Error('OS_SANDBOX_UNAVAILABLE: osSandbox="strict" requires bwrap (Linux) or sandbox-exec (macOS)');
    }
    const targetBin = 'bash';
    const targetArgs = ['--noprofile', '--norc', '-c', command];
    let bin = targetBin;
    let args = targetArgs;
    if (sandbox === 'bwrap') {
      bin = 'bwrap';
      args = buildBwrapArgs(cwd, targetBin, targetArgs, allowNetwork);
    } else if (sandbox === 'sandbox-exec') {
      bin = 'sandbox-exec';
      args = ['-p', buildSeatbeltProfile(cwd, allowNetwork), targetBin, ...targetArgs];
    }

    const child = spawn(bin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const record: BackgroundTaskRecord = {
      id,
      label,
      command,
      cwd,
      status: 'running',
      pid: child.pid ?? null,
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      urls: [],
      ports: [],
      outputBytes: 0,
      truncated: false,
    };

    let resolveClose!: () => void;
    const closePromise = new Promise<void>(r => {
      resolveClose = r;
    });

    const state: InternalTaskState = {
      record,
      child,
      buffer: Buffer.alloc(0),
      maxBytes,
      totalBytes: 0,
      truncated: false,
      stopping: false,
      closePromise,
      urlSet: new Set<string>(),
      portSet: new Set<number>(),
    };

    this.tasks.set(id, state);

    const scrub = (s: string) => (redactFn ? redactSecretPatterns(redactFn(s)) : redactSecretPatterns(s));
    const stdoutRedactor = createStreamingRedactor(scrub, 128);
    const stderrRedactor = createStreamingRedactor(scrub, 128);

    const emitRedactedChunk = (stream: 'stdout' | 'stderr', text: string) => {
      if (!text) return;
      const chunkBuf = Buffer.from(text, 'utf8');
      state.totalBytes += chunkBuf.byteLength;

      if (chunkBuf.byteLength >= state.maxBytes) {
        state.buffer = chunkBuf.subarray(chunkBuf.byteLength - state.maxBytes);
        state.truncated = true;
      } else if (state.buffer.byteLength + chunkBuf.byteLength > state.maxBytes) {
        const combined = Buffer.concat([state.buffer, chunkBuf]);
        state.buffer = combined.subarray(combined.byteLength - state.maxBytes);
        state.truncated = true;
      } else {
        state.buffer = state.buffer.byteLength === 0 ? chunkBuf : Buffer.concat([state.buffer, chunkBuf]);
      }

      state.record.outputBytes = state.buffer.byteLength;
      state.record.truncated = state.truncated;

      const detected = detectLocalUrls(text);
      const newUrls: string[] = [];
      for (const u of detected.urls) {
        if (!state.urlSet.has(u)) {
          state.urlSet.add(u);
          newUrls.push(u);
        }
      }
      for (const p of detected.ports) {
        state.portSet.add(p);
      }
      if (newUrls.length > 0 || detected.ports.length > 0) {
        state.record.urls = [...state.urlSet];
        state.record.ports = [...state.portSet];
      }

      // Re-redact the sliding tail of the ring buffer to prevent any split-chunk secret residue
      const currentStr = state.buffer.toString('utf8');
      const reScrubbed = scrub(currentStr);
      if (reScrubbed !== currentStr) {
        state.buffer = Buffer.from(reScrubbed, 'utf8');
        state.record.outputBytes = state.buffer.byteLength;
      }

      this.emit('update', {
        task: this.snapshot(state),
        stream,
        chunk: text,
        ...(newUrls.length > 0 ? { newUrls } : {}),
      });
    };

    const appendOutput = (stream: 'stdout' | 'stderr', rawChunk: Buffer | string) => {
      const rawText = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
      if (!rawText) return;
      const streamRedactor = stream === 'stdout' ? stdoutRedactor : stderrRedactor;
      const flushed = streamRedactor.push(rawText);
      if (flushed) emitRedactedChunk(stream, flushed);
      // Flush complete lines immediately so interactive/dev-server output and localhost URLs appear promptly
      if (rawText.includes('\n')) {
        const lineFlushed = streamRedactor.flush();
        if (lineFlushed) emitRedactedChunk(stream, lineFlushed);
      }
    };
    const flushPendingOutput = () => {
      const sOut = stdoutRedactor.flush();
      if (sOut) emitRedactedChunk('stdout', sOut);
      const sErr = stderrRedactor.flush();
      if (sErr) emitRedactedChunk('stderr', sErr);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => appendOutput('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => appendOutput('stderr', chunk));

    let settled = false;
    const finalize = (code: number | null, signal: NodeJS.Signals | null, errMessage?: string) => {
      if (settled) return;
      settled = true;
      flushPendingOutput();
      if (errMessage) {
        appendOutput('stderr', `\n[spawn error] ${errMessage}\n`);
        flushPendingOutput();
      }
      state.record.exitCode = code;
      state.record.signal = signal;
      state.record.endedAt = new Date().toISOString();
      if (state.stopping) {
        state.record.status = 'stopped';
      } else if (errMessage || (code !== null && code !== 0) || (code === null && signal !== null)) {
        state.record.status = 'failed';
      } else {
        state.record.status = 'exited';
      }
      const snap = this.snapshot(state);
      this.emit('update', { task: snap });
      this.emit('exit', { task: snap, exitCode: code, signal });
      resolveClose();
    };

    child.on('error', err => finalize(1, null, err.message));
    child.on('close', (code, signal) => finalize(code, signal));

    const initial = this.snapshot(state);
    this.emit('update', { task: initial });
    return initial;
  }

  private snapshot(state: InternalTaskState): BackgroundTaskRecord {
    return {
      ...state.record,
      urls: [...state.record.urls],
      ports: [...state.record.ports],
    };
  }

  list(): BackgroundTaskRecord[] {
    return [...this.tasks.values()].map(s => this.snapshot(s));
  }

  get(id: string): BackgroundTaskRecord | undefined {
    const state = this.tasks.get(id);
    return state ? this.snapshot(state) : undefined;
  }

  getOutput(id: string, tailLines?: number): BackgroundTaskOutput {
    const state = this.tasks.get(id);
    if (!state) {
      throw new Error(`BG_TASK_NOT_FOUND:${id}`);
    }
    let output = state.buffer.toString('utf8');
    if (typeof tailLines === 'number' && Number.isFinite(tailLines) && tailLines > 0) {
      const lines = output.split(/\r?\n/);
      const keep = Math.floor(tailLines);
      if (lines.length > keep) {
        output = lines.slice(lines.length - keep).join('\n');
      }
    }
    return {
      id: state.record.id,
      status: state.record.status,
      output,
      truncated: state.truncated,
      totalBytes: state.totalBytes,
      urls: [...state.record.urls],
      ports: [...state.record.ports],
    };
  }

  async stop(id: string, graceMs = 1500): Promise<BackgroundTaskRecord> {
    const state = this.tasks.get(id);
    if (!state) {
      throw new Error(`BG_TASK_NOT_FOUND:${id}`);
    }
    if (state.record.status !== 'running') {
      return this.snapshot(state);
    }

    state.stopping = true;
    killTaskProcessGroup(state.child.pid, 'SIGTERM');

    const killTimer = setTimeout(() => {
      if (state.record.status === 'running') {
        killTaskProcessGroup(state.child.pid, 'SIGKILL');
      }
    }, Math.max(50, graceMs));
    killTimer.unref?.();

    const safetyTimeout = new Promise<void>(r => {
      const t = setTimeout(r, Math.max(200, graceMs + 1000));
      t.unref?.();
    });

    await Promise.race([state.closePromise, safetyTimeout]);
    clearTimeout(killTimer);

    if (state.record.status === 'running') {
      state.record.status = 'stopped';
      state.record.endedAt = new Date().toISOString();
    }
    return this.snapshot(state);
  }

  async stopAll(): Promise<void> {
    const runningIds = [...this.tasks.values()]
      .filter(s => s.record.status === 'running')
      .map(s => s.record.id);
    await Promise.all(runningIds.map(id => this.stop(id)));
  }
}

/**
 * Register Grantbound background task capabilities on the given `Grantbound` cup:
 * - `workspace.bg_start` (high)
 * - `workspace.bg_status` (low)
 * - `workspace.bg_output` (low)
 * - `workspace.bg_stop` (medium)
 */
export function registerBackgroundTaskCapabilities(
  cup: Grantbound,
  manager: BackgroundTaskManager,
  workspace?: Workspace,
): Capability[] {
  const capabilities: Capability[] = [
    defineCapability({
      id: 'workspace.bg_start',
      description: 'Start a long-running background shell task (dev server, watcher, or test suite) with scrubbed environment and port detection.',
      operation: 'execute',
      version: '1.0',
      risk: 'high',
      sensitivity: 'confidential',
      sideEffects: ['process_spawn', 'background_process'],
      reversibility: 'reversible',
      reverseCapability: 'workspace.bg_stop',
      confirmation: 'none',
      idempotency: 'none',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Start Background Task', group: 'background_tasks', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string', description: 'Shell command to launch in the background.' },
          label: { type: 'string', description: 'Optional human-friendly label for the task.' },
          cwd: { type: 'string', description: 'Optional workspace-relative working directory.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const command = str(rec, 'command');
        const label = str(rec, 'label') || undefined;
        const rawCwd = str(rec, 'cwd').trim();
        let cwd: string | undefined = workspace?.root;
        if (rawCwd) {
          if (workspace) {
            const normSegs = rawCwd.replace(/\\/g, '/').split('/').filter(Boolean);
            if (normSegs.some(seg => seg.toLowerCase() === HARNESS_DIR.toLowerCase())) {
              throw new Error('HARNESS_CWD_FORBIDDEN: background tasks cannot run inside .harness/');
            }
            cwd = await workspace.resolveExisting(rawCwd);
          } else {
            cwd = resolve(rawCwd);
          }
        }
        const task = manager.start({ command, label, cwd });
        return { task };
      },
    }),
    defineCapability({
      id: 'workspace.bg_status',
      description: 'Inspect status, detected localhost URLs, and exit codes of one or all background shell tasks.',
      operation: 'execute',
      version: '1.0',
      risk: 'low',
      sensitivity: 'confidential',
      sideEffects: [],
      reversibility: 'reversible',
      confirmation: 'none',
      idempotency: 'none',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Background Task Status', group: 'background_tasks', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Optional background task ID; omit to list all tasks.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const id = str(rec, 'id');
        if (id) {
          const task = manager.get(id);
          if (!task) throw new Error(`BG_TASK_NOT_FOUND:${id}`);
          return { task };
        }
        const tasks = manager.list();
        return { count: tasks.length, tasks };
      },
    }),
    defineCapability({
      id: 'workspace.bg_output',
      description: 'Read buffered stdout/stderr output from a background shell task, optionally limited to the last N lines.',
      operation: 'execute',
      version: '1.0',
      risk: 'low',
      sensitivity: 'confidential',
      sideEffects: [],
      reversibility: 'reversible',
      confirmation: 'none',
      idempotency: 'none',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Background Task Output', group: 'background_tasks', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Background task ID.' },
          tailLines: { type: 'number', description: 'Optional number of trailing lines to return.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const id = str(rec, 'id');
        if (!id) throw new Error('BG_TASK_ID_REQUIRED');
        const tailLines = num(rec, 'tailLines');
        return manager.getOutput(id, tailLines);
      },
    }),
    defineCapability({
      id: 'workspace.bg_stop',
      description: 'Gracefully stop a running background shell task (or all running tasks when all=true).',
      operation: 'execute',
      version: '1.0',
      risk: 'medium',
      sensitivity: 'confidential',
      sideEffects: ['process_terminate'],
      reversibility: 'irreversible',
      confirmation: 'none',
      idempotency: 'none',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Stop Background Task', group: 'background_tasks', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Background task ID to stop.' },
          all: { type: 'boolean', description: 'Stop all running background tasks when true.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        if (rec.all === true) {
          await manager.stopAll();
          return { stoppedAll: true, tasks: manager.list() };
        }
        const id = str(rec, 'id');
        if (!id) throw new Error('BG_TASK_ID_REQUIRED');
        const task = await manager.stop(id);
        return { task };
      },
    }),
  ];

  for (const cap of capabilities) {
    cup.register(cap);
  }
  return capabilities;
}
