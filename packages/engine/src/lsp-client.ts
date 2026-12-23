import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineCapability, type Capability, type Grantbound } from '@grantbound/core';
import type { HarnessRuntime } from './runtime.js';
import { runSandboxedCommand, scrubEnv } from './sandbox.js';
import { Workspace } from './workspace.js';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.harness',
  'build',
  '.next',
  '.nuxt',
  'target',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
]);

const SUPPORTED_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
]);

const MAX_SCAN_FILE_BYTES = 1024 * 1024; // 1 MiB

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface CodeDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  code?: string;
  message: string;
  source?: string;
}

export type SymbolKindName =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'struct'
  | 'enum'
  | 'trait'
  | 'method'
  | 'variable';

export interface CodeSymbol {
  name: string;
  kind: SymbolKindName;
  file: string;
  line: number;
  column: number;
  exported?: boolean;
  signature?: string;
}

export interface SymbolLocation {
  file: string;
  line: number;
  column: number;
  name?: string;
  kind?: SymbolKindName;
  preview?: string;
  isDefinition?: boolean;
}

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number; // 1=Error, 2=Warning, 3=Information, 4=Hint
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export interface LspClientOptions {
  /** Spawn a stdio LSP server process (ignored if `input` and `output` are provided). */
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Custom streams (primarily for in-memory testing or bridged transports). */
  input?: Readable;
  output?: Writable;
  requestTimeoutMs?: number;
}

interface PendingRpcRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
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

function uriToPath(uri: string, root?: string): string {
  let abs = uri;
  if (uri.startsWith('file://')) {
    try {
      abs = fileURLToPath(uri);
    } catch {
      abs = uri.replace(/^file:\/\//, '');
    }
  }
  if (root) {
    const rel = relative(resolve(root), resolve(abs)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  }
  return abs.replace(/\\/g, '/');
}

function mapLspSeverity(severity?: number): DiagnosticSeverity {
  if (severity === 1) return 'error';
  if (severity === 2) return 'warning';
  return 'info';
}

function mapLspSymbolKind(kind: number): SymbolKindName {
  switch (kind) {
    case 5:
      return 'class';
    case 6:
      return 'method';
    case 10:
      return 'enum';
    case 11:
      return 'interface';
    case 12:
      return 'function';
    case 23:
      return 'struct';
    case 26:
      return 'type';
    default:
      return 'variable';
  }
}

/**
 * JSON-RPC 2.0 Content-Length framed stdio Language Server Protocol client.
 */
export class LspClient extends EventEmitter {
  private readonly options: LspClientOptions;
  private child?: ChildProcessWithoutNullStreams;
  private input?: Readable;
  private output?: Writable;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, PendingRpcRequest>();
  private diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private initialized = false;
  private closed = false;
  private readonly onDataBound: (chunk: Buffer) => void;
  private readonly onEndBound: () => void;

  constructor(options: LspClientOptions = {}) {
    super();
    this.options = options;
    this.onDataBound = (chunk: Buffer) => this.handleChunk(chunk);
    this.onEndBound = () => this.handleTransportClose('LSP transport closed');

    if (options.input && options.output) {
      this.attachStreams(options.input, options.output);
    }
  }

  get isConnected(): boolean {
    return !this.closed && Boolean(this.input && this.output);
  }

  get isInitialized(): boolean {
    return this.initialized && this.isConnected;
  }

  /** Attach streams or spawn the configured stdio LSP process. */
  start(): void {
    if (this.input && this.output) return;
    if (!this.options.command) {
      throw new Error('LSP_COMMAND_REQUIRED: provide command or input/output streams');
    }
    this.closed = false;
    const env = { ...scrubEnv(process.env), ...(this.options.env ?? {}) };
    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? process.cwd(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.on('error', err => {
      this.emit('error', err);
      this.handleTransportClose(`LSP process error: ${err.message}`);
    });
    child.on('close', (code, signal) => {
      this.handleTransportClose(`LSP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    });
    this.attachStreams(child.stdout, child.stdin);
  }

  private attachStreams(input: Readable, output: Writable): void {
    this.input = input;
    this.output = output;
    this.closed = false;
    input.on('data', this.onDataBound);
    input.on('end', this.onEndBound);
    input.on('close', this.onEndBound);
  }

  private handleTransportClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
    this.pending.clear();
    this.emit('close', reason);
  }

  private handleChunk(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);

    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const headerStr = this.buffer.subarray(0, headerEnd).toString('ascii');
      const match = /content-length\s*:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        // Discard malformed header up to separator to avoid infinite loop
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = Number.parseInt(match[1]!, 10);
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const bodyStart = headerEnd + 4;
      const frameEnd = bodyStart + contentLength;
      if (this.buffer.length < frameEnd) return;

      const bodyStr = this.buffer.subarray(bodyStart, frameEnd).toString('utf8');
      this.buffer = this.buffer.subarray(frameEnd);

      try {
        const message = JSON.parse(bodyStr) as Record<string, unknown>;
        this.dispatchMessage(message);
      } catch (err) {
        this.emit('protocolError', err);
      }
    }
  }

  private dispatchMessage(message: Record<string, unknown>): void {
    const hasId = typeof message.id === 'number' || typeof message.id === 'string';
    const hasMethod = typeof message.method === 'string';

    // Response to one of our requests
    if (hasId && !hasMethod) {
      const id = Number(message.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error && typeof message.error === 'object') {
        const errRec = message.error as { code?: number; message?: string };
        pending.reject(new Error(`LSP_ERROR (${errRec.code ?? -32603}): ${errRec.message ?? 'Unknown error'}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Server notification (or server-to-client request)
    if (hasMethod) {
      const method = message.method as string;
      const params = message.params;
      if (method === 'textDocument/publishDiagnostics' && params && typeof params === 'object') {
        const rec = params as { uri?: string; diagnostics?: LspDiagnostic[] };
        if (typeof rec.uri === 'string' && Array.isArray(rec.diagnostics)) {
          this.diagnosticsByUri.set(rec.uri, rec.diagnostics);
          this.emit('diagnostics', { uri: rec.uri, diagnostics: rec.diagnostics });
        }
      }
      this.emit('notification', { method, params });
    }
  }

  private writeFrame(payload: Record<string, unknown>): void {
    if (!this.output || this.closed) {
      throw new Error('LSP_NOT_CONNECTED');
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
    this.output.write(Buffer.concat([header, body]));
  }

  sendNotification(method: string, params?: unknown): void {
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.writeFrame(msg);
  }

  sendRequest<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (!this.output || this.closed) {
      return Promise.reject(new Error('LSP_NOT_CONNECTED'));
    }
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs ?? 15_000;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`LSP_TIMEOUT: ${method} timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: value => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });

      const msg: Record<string, unknown> = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      try {
        this.writeFrame(msg);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initialize(
    rootPathOrUri: string,
    capabilities: Record<string, unknown> = {},
    initializationOptions?: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.isConnected) this.start();
    const rootUri = rootPathOrUri.startsWith('file://')
      ? rootPathOrUri
      : pathToFileURL(resolve(rootPathOrUri)).href;
    const result = await this.sendRequest('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          publishDiagnostics: {},
          definition: { linkSupport: false },
          references: {},
        },
        workspace: {
          symbol: {},
        },
        ...capabilities,
      },
      ...(initializationOptions ? { initializationOptions } : {}),
    });
    this.sendNotification('initialized', {});
    this.initialized = true;
    return result;
  }

  didOpen(filePathOrUri: string, languageId: string, text: string, version = 1): void {
    const uri = filePathOrUri.startsWith('file://')
      ? filePathOrUri
      : pathToFileURL(resolve(filePathOrUri)).href;
    this.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId, version, text },
    });
  }

  async definition(filePathOrUri: string, line: number, character: number): Promise<LspLocation[]> {
    const uri = filePathOrUri.startsWith('file://')
      ? filePathOrUri
      : pathToFileURL(resolve(filePathOrUri)).href;
    const result = await this.sendRequest<LspLocation | LspLocation[] | Array<{ targetUri: string; targetSelectionRange?: LspRange; targetRange: LspRange }> | null>(
      'textDocument/definition',
      {
        textDocument: { uri },
        position: { line, character },
      },
    );
    if (!result) return [];
    const items = Array.isArray(result) ? result : [result];
    const locations: LspLocation[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if ('uri' in item && 'range' in item) {
        locations.push(item as LspLocation);
      } else if ('targetUri' in item) {
        locations.push({
          uri: item.targetUri,
          range: item.targetSelectionRange ?? item.targetRange,
        });
      }
    }
    return locations;
  }

  async references(
    filePathOrUri: string,
    line: number,
    character: number,
    includeDeclaration = true,
  ): Promise<LspLocation[]> {
    const uri = filePathOrUri.startsWith('file://')
      ? filePathOrUri
      : pathToFileURL(resolve(filePathOrUri)).href;
    const result = await this.sendRequest<LspLocation[] | null>('textDocument/references', {
      textDocument: { uri },
      position: { line, character },
      context: { includeDeclaration },
    });
    return Array.isArray(result) ? result : [];
  }

  async workspaceSymbol(query: string): Promise<LspSymbolInformation[]> {
    const result = await this.sendRequest<LspSymbolInformation[] | null>('workspace/symbol', { query });
    return Array.isArray(result) ? result : [];
  }

  getCollectedDiagnostics(root?: string, filePath?: string): CodeDiagnostic[] {
    const out: CodeDiagnostic[] = [];
    const normalizedFilter = filePath
      ? (root ? relative(resolve(root), resolve(root, filePath)) : filePath).replace(/\\/g, '/')
      : undefined;

    for (const [uri, diags] of this.diagnosticsByUri.entries()) {
      const file = uriToPath(uri, root);
      if (normalizedFilter && file !== normalizedFilter && !file.endsWith(`/${normalizedFilter}`)) {
        continue;
      }
      for (const d of diags) {
        out.push({
          file,
          line: (d.range?.start?.line ?? 0) + 1,
          column: (d.range?.start?.character ?? 0) + 1,
          severity: mapLspSeverity(d.severity),
          ...(d.code !== undefined ? { code: String(d.code) } : {}),
          message: d.message,
          source: d.source ?? 'lsp',
        });
      }
    }
    return out;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    try {
      if (this.initialized && this.output) {
        await this.sendRequest('shutdown', null, 3_000).catch(() => {});
        try {
          this.sendNotification('exit');
        } catch {
          // Ignore write errors during shutdown
        }
      }
    } finally {
      this.input?.off('data', this.onDataBound);
      this.input?.off('end', this.onEndBound);
      this.input?.off('close', this.onEndBound);
      this.handleTransportClose('LSP client shut down');
      if (this.child && !this.child.killed) {
        try {
          this.child.kill('SIGTERM');
        } catch {
          // Ignore already exited
        }
      }
      this.child = undefined;
    }
  }
}

export function parseTscDiagnostics(output: string, root: string): CodeDiagnostic[] {
  const diagnostics: CodeDiagnostic[] = [];
  const normRoot = resolve(root);
  const parenRe = /^(.+?)\((\d+),(\d+)\):\s*(error|warning|message)\s+(TS\d+):\s*(.+)$/;
  const colonRe = /^(.+?):(\d+):(\d+)\s*-\s*(error|warning|message)\s+(TS\d+):\s*(.+)$/;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = parenRe.exec(line) ?? colonRe.exec(line);
    if (!m) continue;
    const rawFile = m[1]!.trim();
    const lineNum = Number.parseInt(m[2]!, 10);
    const colNum = Number.parseInt(m[3]!, 10);
    const sevRaw = m[4]!.toLowerCase();
    const code = m[5]!;
    const message = m[6]!.trim();
    const absFile = isAbsolute(rawFile) ? rawFile : resolve(normRoot, rawFile);
    const rel = relative(normRoot, absFile).replace(/\\/g, '/');
    const file = rel && !rel.startsWith('..') ? rel : rawFile.replace(/\\/g, '/');
    diagnostics.push({
      file,
      line: Number.isFinite(lineNum) ? lineNum : 1,
      column: Number.isFinite(colNum) ? colNum : 1,
      severity: sevRaw === 'error' ? 'error' : sevRaw === 'warning' ? 'warning' : 'info',
      code,
      message,
      source: 'tsc',
    });
  }
  return diagnostics;
}

async function walkSourceFiles(root: string, dir = root, acc: string[] = [], maxFiles = 2000): Promise<string[]> {
  if (acc.length >= maxFiles) return acc;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= maxFiles) break;
    if (entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (SKIP_DIRS.has(name) || SKIP_DIRS.has(name.toLowerCase())) continue;
    const abs = join(dir, name);
    if (entry.isDirectory()) {
      await walkSourceFiles(root, abs, acc, maxFiles);
    } else if (entry.isFile() && SUPPORTED_EXTS.has(extname(name).toLowerCase())) {
      acc.push(abs);
    }
  }
  return acc;
}

function extractSymbolsFromContent(relFile: string, ext: string, content: string): CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const lines = content.split(/\r?\n/);

  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const patterns: Array<{ re: RegExp; kind: SymbolKindName; exportedCheck?: boolean }> = [
      { re: /^(\s*)(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/, kind: 'function', exportedCheck: true },
      { re: /^(\s*)(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/, kind: 'class', exportedCheck: true },
      { re: /^(\s*)(export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/, kind: 'interface', exportedCheck: true },
      { re: /^(\s*)(export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*=/, kind: 'type', exportedCheck: true },
      { re: /^(\s*)(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/, kind: 'enum', exportedCheck: true },
      { re: /^(\s*)(export\s+)(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/, kind: 'function', exportedCheck: true },
      { re: /^(\s*)(export\s+)(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/, kind: 'variable', exportedCheck: true },
    ];
    // Class methods (indented, avoiding control flow keywords)
    const methodRe = /^(\s{2,}|\t+)(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/;
    const controlKeywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'constructor', 'return', 'else', 'try', 'do']);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

      let matched = false;
      for (const pat of patterns) {
        const m = pat.re.exec(line);
        if (m) {
          const name = m[3]!;
          const col = line.indexOf(name) + 1;
          symbols.push({
            name,
            kind: pat.kind,
            file: relFile,
            line: i + 1,
            column: col > 0 ? col : 1,
            exported: Boolean(pat.exportedCheck && m[2]),
            signature: trimmed.slice(0, 140),
          });
          matched = true;
          break;
        }
      }
      if (!matched) {
        const mm = methodRe.exec(line);
        if (mm) {
          const name = mm[2]!;
          if (!controlKeywords.has(name)) {
            const col = line.indexOf(name) + 1;
            symbols.push({
              name,
              kind: 'method',
              file: relFile,
              line: i + 1,
              column: col > 0 ? col : 1,
              exported: false,
              signature: trimmed.slice(0, 140),
            });
          }
        }
      }
    }
  } else if (ext === '.py') {
    const classRe = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
    const defRe = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const cm = classRe.exec(line);
      if (cm) {
        const name = cm[2]!;
        symbols.push({
          name,
          kind: 'class',
          file: relFile,
          line: i + 1,
          column: line.indexOf(name) + 1,
          exported: !name.startsWith('_'),
          signature: line.trim().slice(0, 140),
        });
        continue;
      }
      const dm = defRe.exec(line);
      if (dm) {
        const indent = dm[1]!;
        const name = dm[2]!;
        symbols.push({
          name,
          kind: indent.length > 0 ? 'method' : 'function',
          file: relFile,
          line: i + 1,
          column: line.indexOf(name) + 1,
          exported: indent.length === 0 && !name.startsWith('_'),
          signature: line.trim().slice(0, 140),
        });
      }
    }
  } else if (ext === '.go') {
    const funcRe = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(/;
    const methodCheckRe = /^func\s+\([^)]+\)\s+/;
    const structRe = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/;
    const typeRe = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const fm = funcRe.exec(line);
      if (fm) {
        const name = fm[1]!;
        const isMethod = methodCheckRe.test(line);
        symbols.push({
          name,
          kind: isMethod ? 'method' : 'function',
          file: relFile,
          line: i + 1,
          column: line.indexOf(name) + 1,
          exported: /^[A-Z]/.test(name),
          signature: line.trim().slice(0, 140),
        });
        continue;
      }
      const sm = structRe.exec(line);
      if (sm) {
        const name = sm[1]!;
        const isInterface = /\binterface\b/.test(line);
        symbols.push({
          name,
          kind: isInterface ? 'interface' : 'struct',
          file: relFile,
          line: i + 1,
          column: line.indexOf(name) + 1,
          exported: /^[A-Z]/.test(name),
          signature: line.trim().slice(0, 140),
        });
        continue;
      }
      const tm = typeRe.exec(line);
      if (tm) {
        const name = tm[1]!;
        symbols.push({
          name,
          kind: 'type',
          file: relFile,
          line: i + 1,
          column: line.indexOf(name) + 1,
          exported: /^[A-Z]/.test(name),
          signature: line.trim().slice(0, 140),
        });
      }
    }
  } else if (ext === '.rs') {
    const patterns: Array<{ re: RegExp; kind: SymbolKindName }> = [
      { re: /^(\s*)(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/, kind: 'function' },
      { re: /^(\s*)(pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)\b/, kind: 'struct' },
      { re: /^(\s*)(pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)\b/, kind: 'enum' },
      { re: /^(\s*)(pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)\b/, kind: 'trait' },
      { re: /^(\s*)(pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)\b/, kind: 'type' },
    ];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (const pat of patterns) {
        const m = pat.re.exec(line);
        if (m) {
          const indent = m[1]!;
          const pubMod = m[2];
          const name = m[3]!;
          const kind = pat.kind === 'function' && indent.length > 0 ? 'method' : pat.kind;
          symbols.push({
            name,
            kind,
            file: relFile,
            line: i + 1,
            column: line.indexOf(name) + 1,
            exported: Boolean(pubMod),
            signature: line.trim().slice(0, 140),
          });
          break;
        }
      }
    }
  }

  return symbols;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scoreSymbolMatch(name: string, query: string): number {
  if (!query) return 1;
  const lowerName = name.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (lowerName === lowerQuery) return 100;
  if (lowerName.startsWith(lowerQuery)) return 75;
  if (lowerName.includes(lowerQuery)) return 50;
  // Subsequence fuzzy match
  let qi = 0;
  for (let ni = 0; ni < lowerName.length && qi < lowerQuery.length; ni++) {
    if (lowerName[ni] === lowerQuery[qi]) qi++;
  }
  return qi === lowerQuery.length ? 25 : 0;
}

export interface WorkspaceCodeIntelligenceOptions {
  lspClient?: LspClient;
  tscTimeoutMs?: number;
  /** Whether the workspace is trusted to execute repo-local binaries / tsconfig plugins (default: true for direct API use; Studio sets this from workspace trust). */
  trusted?: boolean;
  osSandbox?: 'auto' | 'strict' | 'off';
}

/**
 * Workspace code intelligence facade that works out-of-the-box via fast static
 * scanning + TypeScript diagnostics (`tsc --noEmit`), and upgrades seamlessly
 * when an external `LspClient` is connected.
 */
export class WorkspaceCodeIntelligence {
  private lspClient?: LspClient;
  private readonly tscTimeoutMs: number;
  private trusted: boolean;
  private readonly osSandbox: 'auto' | 'strict' | 'off';

  constructor(options: WorkspaceCodeIntelligenceOptions = {}) {
    this.lspClient = options.lspClient;
    this.tscTimeoutMs = options.tscTimeoutMs ?? 30_000;
    this.trusted = options.trusted ?? true;
    this.osSandbox = options.osSandbox ?? 'auto';
  }

  setTrusted(trusted: boolean): void {
    this.trusted = trusted;
  }

  isTrusted(): boolean {
    return this.trusted;
  }

  setLspClient(client: LspClient | undefined): void {
    this.lspClient = client;
  }

  getLspClient(): LspClient | undefined {
    return this.lspClient;
  }

  async getDiagnostics(
    root: string,
    filePath?: string,
    opts?: { trusted?: boolean; osSandbox?: 'auto' | 'strict' | 'off' },
  ): Promise<CodeDiagnostic[]> {
    const absRoot = resolve(root);
    const diagnostics: CodeDiagnostic[] = [];
    const effectiveTrusted = opts?.trusted ?? this.trusted;

    if (this.lspClient?.isConnected) {
      diagnostics.push(...this.lspClient.getCollectedDiagnostics(absRoot, filePath));
    }

    const tsconfigPath = join(absRoot, 'tsconfig.json');
    // Refuse to execute repo-local node_modules/.bin/tsc or load workspace tsconfig plugins in untrusted workspaces
    if (effectiveTrusted && existsSync(tsconfigPath)) {
      const tscName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
      let tscBin = 'tsc';
      let probe = absRoot;
      while (true) {
        const candidate = join(probe, 'node_modules', '.bin', tscName);
        if (existsSync(candidate)) {
          tscBin = candidate;
          break;
        }
        const parent = resolve(probe, '..');
        if (parent === probe) break;
        probe = parent;
      }
      try {
        const res = await runSandboxedCommand({
          workspace: new Workspace(absRoot),
          argv: [tscBin, ['--noEmit', '--pretty', 'false']],
          timeoutMs: this.tscTimeoutMs,
          allowNetwork: false,
          osSandbox: opts?.osSandbox ?? this.osSandbox,
        });
        diagnostics.push(...parseTscDiagnostics(`${res.stdout}\n${res.stderr}`, absRoot));
      } catch (err) {
        const e = err as { code?: string | number; stdout?: string; stderr?: string };
        // tsc exits with non-zero status when there are type errors — parse its stdout/stderr
        if (e.code !== 'ENOENT') {
          const combined = `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}`;
          diagnostics.push(...parseTscDiagnostics(combined, absRoot));
        }
      }
    }

    if (!filePath) return diagnostics;

    const normalizedFilter = relative(absRoot, resolve(absRoot, filePath)).replace(/\\/g, '/');
    return diagnostics.filter(d => {
      const normFile = d.file.replace(/\\/g, '/');
      return normFile === normalizedFilter || normFile.endsWith(`/${normalizedFilter}`);
    });
  }

  async findSymbols(root: string, query: string, limit = 50): Promise<CodeSymbol[]> {
    const absRoot = resolve(root);
    const trimmedQuery = query.trim();
    const cappedLimit = Math.max(1, Math.min(500, Math.floor(limit)));

    // Use connected LSP workspace/symbol if available
    if (this.lspClient?.isInitialized) {
      try {
        const lspSyms = await this.lspClient.workspaceSymbol(trimmedQuery);
        if (lspSyms.length > 0) {
          return lspSyms.slice(0, cappedLimit).map(sym => ({
            name: sym.name,
            kind: mapLspSymbolKind(sym.kind),
            file: uriToPath(sym.location.uri, absRoot),
            line: (sym.location.range?.start?.line ?? 0) + 1,
            column: (sym.location.range?.start?.character ?? 0) + 1,
          }));
        }
      } catch {
        // Fall back cleanly to local workspace index
      }
    }

    const files = await walkSourceFiles(absRoot);
    const scored: Array<{ score: number; symbol: CodeSymbol }> = [];

    for (const absFile of files) {
      try {
        const info = await stat(absFile);
        if (!info.isFile() || info.size > MAX_SCAN_FILE_BYTES) continue;
        const content = await readFile(absFile, 'utf8');
        if (content.includes('\0')) continue;
        const relFile = relative(absRoot, absFile).replace(/\\/g, '/');
        const ext = extname(absFile).toLowerCase();
        const fileSymbols = extractSymbolsFromContent(relFile, ext, content);
        for (const sym of fileSymbols) {
          const score = scoreSymbolMatch(sym.name, trimmedQuery);
          if (score > 0) {
            scored.push({ score: score + (sym.exported ? 5 : 0), symbol: sym });
          }
        }
      } catch {
        // Skip unreadable files
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.symbol.file !== b.symbol.file) return a.symbol.file.localeCompare(b.symbol.file);
      return a.symbol.line - b.symbol.line;
    });

    return scored.slice(0, cappedLimit).map(entry => entry.symbol);
  }

  async findDefinition(root: string, symbolName: string, filePath?: string): Promise<SymbolLocation[]> {
    const absRoot = resolve(root);
    const ws = new Workspace(absRoot);
    const targetName = symbolName.trim();
    if (!targetName) return [];

    // Try connected LSP first if we can locate a reference position in filePath (strict realpath containment)
    if (this.lspClient?.isInitialized && filePath) {
      try {
        const absFile = await ws.resolveExisting(filePath);
        const content = await readFile(absFile, 'utf8');
        const pos = findFirstWordPosition(content, targetName);
        if (pos) {
          const locs = await this.lspClient.definition(absFile, pos.line, pos.character);
          if (locs.length > 0) {
            return locs.map(loc => ({
              file: uriToPath(loc.uri, absRoot),
              line: (loc.range?.start?.line ?? 0) + 1,
              column: (loc.range?.start?.character ?? 0) + 1,
              name: targetName,
              isDefinition: true,
            }));
          }
        }
      } catch {
        // Fall back to workspace symbol index
      }
    }

    const candidates = await this.findSymbols(absRoot, targetName, 200);
    const exact = candidates.filter(sym => sym.name === targetName);
    const normalizedHint = filePath
      ? relative(absRoot, resolve(absRoot, filePath)).replace(/\\/g, '/')
      : undefined;

    exact.sort((a, b) => {
      if (normalizedHint) {
        const aMatch = a.file === normalizedHint ? 1 : 0;
        const bMatch = b.file === normalizedHint ? 1 : 0;
        if (bMatch !== aMatch) return bMatch - aMatch;
      }
      const aExp = a.exported ? 1 : 0;
      const bExp = b.exported ? 1 : 0;
      if (bExp !== aExp) return bExp - aExp;
      return a.file.localeCompare(b.file) || a.line - b.line;
    });

    return exact.map(sym => ({
      file: sym.file,
      line: sym.line,
      column: sym.column,
      name: sym.name,
      kind: sym.kind,
      preview: sym.signature,
      isDefinition: true,
    }));
  }

  async findReferences(root: string, symbolName: string, limit = 100): Promise<SymbolLocation[]> {
    const absRoot = resolve(root);
    const targetName = symbolName.trim();
    if (!targetName) return [];
    const cappedLimit = Math.max(1, Math.min(500, Math.floor(limit)));

    // Try connected LSP if we can resolve a definition location
    if (this.lspClient?.isInitialized) {
      try {
        const defs = await this.findDefinition(absRoot, targetName);
        const firstDef = defs[0];
        if (firstDef) {
          const absDefFile = resolve(absRoot, firstDef.file);
          const locs = await this.lspClient.references(
            absDefFile,
            Math.max(0, firstDef.line - 1),
            Math.max(0, firstDef.column - 1),
            true,
          );
          if (locs.length > 0) {
            return locs.slice(0, cappedLimit).map(loc => ({
              file: uriToPath(loc.uri, absRoot),
              line: (loc.range?.start?.line ?? 0) + 1,
              column: (loc.range?.start?.character ?? 0) + 1,
              name: targetName,
            }));
          }
        }
      } catch {
        // Fall back to workspace scan
      }
    }

    const files = await walkSourceFiles(absRoot);
    const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(targetName)}(?![A-Za-z0-9_$])`, 'g');
    const refs: SymbolLocation[] = [];

    for (const absFile of files) {
      if (refs.length >= cappedLimit) break;
      try {
        const info = await stat(absFile);
        if (!info.isFile() || info.size > MAX_SCAN_FILE_BYTES) continue;
        const content = await readFile(absFile, 'utf8');
        if (content.includes('\0') || !content.includes(targetName)) continue;
        const relFile = relative(absRoot, absFile).replace(/\\/g, '/');
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && refs.length < cappedLimit; i++) {
          const line = lines[i]!;
          wordRe.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = wordRe.exec(line)) !== null && refs.length < cappedLimit) {
            refs.push({
              file: relFile,
              line: i + 1,
              column: m.index + 1,
              name: targetName,
              preview: line.trim().slice(0, 160),
            });
          }
        }
      } catch {
        // Skip unreadable files
      }
    }

    return refs;
  }
}

function findFirstWordPosition(content: string, word: string): LspPosition | undefined {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(word)}(?![A-Za-z0-9_$])`);
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]!);
    if (m) {
      return { line: i, character: m.index };
    }
  }
  return undefined;
}

/**
 * Register Grantbound code intelligence capabilities on the given `Grantbound` cup:
 * - `workspace.diagnostics` (low)
 * - `workspace.symbols` (low)
 * - `workspace.definition` (low)
 * - `workspace.references` (low)
 */
export function registerCodeIntelCapabilities(
  cup: Grantbound,
  workspace: Workspace,
  codeIntel: WorkspaceCodeIntelligence = new WorkspaceCodeIntelligence(),
  runtime?: HarnessRuntime,
): Capability[] {
  const capabilities: Capability[] = [
    defineCapability({
      id: 'workspace.diagnostics',
      description: 'Collect compiler (TypeScript) and connected LSP diagnostics for the workspace or a specific file.',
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
      uiHints: { label: 'Diagnostics', group: 'code_intel', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative file path to filter diagnostics.' },
          filePath: { type: 'string', description: 'Alias for path.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const rawPath = str(rec, 'path') || str(rec, 'filePath');
        let resolvedRel: string | undefined;
        if (rawPath) {
          const abs = await workspace.resolveExisting(rawPath);
          resolvedRel = workspace.rel(abs);
        }
        const diagnostics = await codeIntel.getDiagnostics(workspace.root, resolvedRel, {
          ...(runtime?.trusted !== undefined ? { trusted: runtime.trusted } : {}),
          ...(runtime?.osSandbox !== undefined ? { osSandbox: runtime.osSandbox } : {}),
        });
        return {
          count: diagnostics.length,
          errors: diagnostics.filter(d => d.severity === 'error').length,
          warnings: diagnostics.filter(d => d.severity === 'warning').length,
          diagnostics,
        };
      },
    }),
    defineCapability({
      id: 'workspace.symbols',
      description: 'Search workspace symbols (functions, classes, interfaces, types, structs, methods) across source files.',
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
      uiHints: { label: 'Find Symbols', group: 'code_intel', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name or substring to search for (empty lists top symbols).' },
          limit: { type: 'number', description: 'Maximum number of symbols to return (default 50).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const query = str(rec, 'query');
        const limit = num(rec, 'limit') ?? 50;
        const symbols = await codeIntel.findSymbols(workspace.root, query, limit);
        return { query, count: symbols.length, symbols };
      },
    }),
    defineCapability({
      id: 'workspace.definition',
      description: 'Find definition locations for a symbol in the workspace using LSP or the fast workspace index.',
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
      uiHints: { label: 'Go to Definition', group: 'code_intel', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['symbol'],
        properties: {
          symbol: { type: 'string', description: 'Exact symbol identifier to locate.' },
          path: { type: 'string', description: 'Optional workspace-relative file path for contextual resolution.' },
          filePath: { type: 'string', description: 'Alias for path.' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const symbol = str(rec, 'symbol');
        if (!symbol.trim()) throw new Error('SYMBOL_REQUIRED');
        const rawPath = str(rec, 'path') || str(rec, 'filePath');
        let resolvedRel: string | undefined;
        if (rawPath) {
          const abs = await workspace.resolveExisting(rawPath);
          resolvedRel = workspace.rel(abs);
        }
        const definitions = await codeIntel.findDefinition(workspace.root, symbol, resolvedRel);
        return { symbol, count: definitions.length, definitions };
      },
    }),
    defineCapability({
      id: 'workspace.references',
      description: 'Find all references to a symbol across workspace source files using LSP or fast whole-word scan.',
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
      uiHints: { label: 'Find References', group: 'code_intel', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['symbol'],
        properties: {
          symbol: { type: 'string', description: 'Exact symbol identifier to find references for.' },
          limit: { type: 'number', description: 'Maximum number of references to return (default 100).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const symbol = str(rec, 'symbol');
        if (!symbol.trim()) throw new Error('SYMBOL_REQUIRED');
        const limit = num(rec, 'limit') ?? 100;
        const references = await codeIntel.findReferences(workspace.root, symbol, limit);
        return { symbol, count: references.length, references };
      },
    }),
  ];

  for (const cap of capabilities) {
    cup.register(cap);
  }
  return capabilities;
}
