import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  defineCapability,
  isSafeRegexPattern,
  requireConfirmation,
  requireHumanReview,
  type Capability,
  type ConfirmationMode,
  type ExecutionContext,
  type Grantbound,
  type JsonSchema,
  type Risk,
} from '@grantbound/core';
import {
  ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG,
  allowCapabilitiesFor,
  installExternalInputGuardrailForCapability,
} from './grants.js';
import { validateMcpServerUrl } from './mcp-loader.js';
import { scrubEnv } from './sandbox.js';
import { BLOCKED_VAR_NAMES, type SecretManager } from './secrets.js';

const DEFAULT_STDIO_TIMEOUT_MS = 30_000;
const DEFAULT_INIT_TIMEOUT_MS = 10_000;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_REMOTE_TOOLS = 256;
const MAX_REMOTE_DESCRIPTION_LENGTH = 2048;
const MAX_REMOTE_SCHEMA_DEPTH = 16;
const SAFE_SERVER_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const SAFE_MCP_TOOL_NAME_RE = /^[a-zA-Z0-9_.-]+$/;
const SECRET_PLACEHOLDER_RE = /\$\{secret:[A-Z_][A-Z0-9_]*\}/;
const FORBIDDEN_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface StdioMcpServerConfig {
  id?: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  allow?: string[];
  defaultConfirmation?: ConfirmationMode;
  defaultRisk?: Risk;
  timeoutMs?: number;
  initTimeoutMs?: number;
  enabled?: boolean;
  description?: string;
}

export interface StdioMcpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
}

export interface StdioMcpClientOptions {
  serverId?: string;
  secrets?: SecretManager;
  timeoutMs?: number;
  initTimeoutMs?: number;
  onStderr?: (chunk: string) => void;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function interpolateValue(value: string, target: string, secrets?: SecretManager): string {
  if (secrets) {
    return secrets.interpolate(value, target);
  }
  if (SECRET_PLACEHOLDER_RE.test(value)) {
    throw new Error(`SECRET_MANAGER_REQUIRED: cannot resolve secret placeholder for ${target}`);
  }
  return value.replace(/\$\{var:[A-Z_][A-Z0-9_]*\}/g, '');
}

function redactRecursive(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (depth > 20) return value;
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(item => redactRecursive(item, redact, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactRecursive(v, redact, depth + 1);
    }
    return out;
  }
  return value;
}

const MAX_REMOTE_SCHEMA_STRING_LEN = 512;
const MAX_REMOTE_SCHEMA_BYTES = 32 * 1024;
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[\s\S]*?\x1b\\)/g;
const BIDI_AND_CONTROL_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function stripUnsafeControlChars(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(BIDI_AND_CONTROL_RE, '');
}

function sanitizePrimitiveOrArray(value: unknown, depth: number): unknown {
  if (depth > MAX_REMOTE_SCHEMA_DEPTH) return undefined;
  if (typeof value === 'string') {
    return stripUnsafeControlChars(value).slice(0, MAX_REMOTE_SCHEMA_STRING_LEN);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 256)
      .map(item => sanitizePrimitiveOrArray(item, depth + 1))
      .filter(item => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SCHEMA_KEYS.has(k)) continue;
      const sanitized = sanitizePrimitiveOrArray(v, depth + 1);
      if (sanitized !== undefined) clean[k] = sanitized;
    }
    return clean;
  }
  return undefined;
}

function sanitizeRemoteSchema(schema: unknown, depth = 0): JsonSchema {
  if (depth > MAX_REMOTE_SCHEMA_DEPTH || !schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object' };
  }
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (FORBIDDEN_SCHEMA_KEYS.has(key)) continue;
    if (key === 'pattern') {
      if (typeof value === 'string' && isSafeRegexPattern(value)) {
        out.pattern = value;
      }
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, JsonSchema> = {};
      for (const [pKey, pVal] of Object.entries(value as Record<string, unknown>)) {
        if (FORBIDDEN_SCHEMA_KEYS.has(pKey)) continue;
        props[pKey] = sanitizeRemoteSchema(pVal, depth + 1);
      }
      out.properties = props;
    } else if (key === 'items' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.items = sanitizeRemoteSchema(value, depth + 1);
    } else if ((key === 'oneOf' || key === 'anyOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.slice(0, 64).map(item => sanitizeRemoteSchema(item, depth + 1));
    } else if (
      typeof value === 'string'
      || typeof value === 'number'
      || typeof value === 'boolean'
      || value === null
      || Array.isArray(value)
    ) {
      const clean = sanitizePrimitiveOrArray(value, depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
  }
  if (depth === 0) {
    try {
      if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_REMOTE_SCHEMA_BYTES) {
        return { type: 'object' };
      }
    } catch {
      return { type: 'object' };
    }
  }
  return out;
}

function sanitizeDescription(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  return stripUnsafeControlChars(raw).slice(0, MAX_REMOTE_DESCRIPTION_LENGTH);
}

/** Compute a deterministic SHA-256 digest of a tool definition to detect post-mount rug-pull mutations. */
export function computeMcpToolDigest(tool: { name: string; description?: string; inputSchema?: unknown }): string {
  const payload = JSON.stringify({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? { type: 'object' },
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** Validate an OAuth redirect URI (requires https:// or loopback http://, rejects metadata/dangerous schemes). */
export function validateOAuthRedirectUri(rawUri: string): URL {
  const trimmed = rawUri.trim();
  if (!trimmed) throw new Error('OAUTH_REDIRECT_URI_REQUIRED');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('OAUTH_INVALID_REDIRECT_URI: redirectUri must be a valid URL');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'https:') {
    validateMcpServerUrl(trimmed, false);
    return parsed;
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return parsed;
  }
  throw new Error('OAUTH_INVALID_REDIRECT_URI: redirectUri must use https:// or loopback http://127.0.0.1 / http://localhost');
}

/**
 * Stdio MCP JSON-RPC 2.0 client over newline-delimited stdin/stdout.
 * Uses scrubbed environment, per-server `${secret:NAME}` / `${var:NAME}` interpolation,
 * stderr secret redaction, request timeouts, and clean process teardown.
 */
export class StdioMcpClient {
  private readonly serverId: string;
  private readonly target: string;
  private readonly timeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly secrets?: SecretManager;
  private readonly onStderr?: (chunk: string) => void;
  private readonly redactor: { redact: (text: string) => string };

  private child?: ChildProcess;
  private nextId = 1;
  private stdoutBuf = '';
  private stderrBuf = '';
  private initialized = false;
  private initPromise?: Promise<unknown>;
  private closed = false;
  private readonly pending = new Map<number, PendingRpcCall>();

  constructor(
    private readonly config: StdioMcpServerConfig,
    options: StdioMcpClientOptions = {},
  ) {
    if (!config.command || !config.command.trim()) {
      throw new Error('MCP_STDIO_COMMAND_REQUIRED');
    }
    this.serverId = options.serverId ?? config.id ?? 'stdio';
    this.target = `mcp:${this.serverId}`;
    this.secrets = options.secrets;
    this.timeoutMs = options.timeoutMs ?? config.timeoutMs ?? DEFAULT_STDIO_TIMEOUT_MS;
    this.initTimeoutMs = options.initTimeoutMs ?? config.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.onStderr = options.onStderr;
    this.redactor = this.secrets
      ? this.secrets.createRedactor()
      : { redact: (text: string) => text };
  }

  private buildSpawnSpec(): { command: string; args: string[]; env: Record<string, string>; cwd?: string } {
    const baseEnv = scrubEnv(process.env);
    for (const [key, rawVal] of Object.entries(this.config.env ?? {})) {
      if (BLOCKED_VAR_NAMES.has(key) || key.toUpperCase().startsWith('BASH_FUNC_')) {
        throw new Error(`MCP_STDIO_BLOCKED_ENV:${key}`);
      }
      baseEnv[key] = interpolateValue(rawVal, this.target, this.secrets);
    }
    const args = (this.config.args ?? []).map(arg => interpolateValue(arg, this.target, this.secrets));
    return {
      command: this.config.command.trim(),
      args,
      env: baseEnv,
      cwd: this.config.cwd,
    };
  }

  private ensureStarted(): ChildProcess {
    if (this.closed) {
      throw new Error(`MCP_STDIO_CLOSED:${this.serverId}`);
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    const spec = this.buildSpawnSpec();
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    this.child = child;
    this.stdoutBuf = '';

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let nlIdx: number;
      while ((nlIdx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, nlIdx).replace(/\r$/, '').trim();
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        if (!line) continue;
        this.handleStdoutLine(line);
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      const safe = this.redactor.redact(chunk);
      this.stderrBuf += safe;
      if (this.stderrBuf.length > MAX_STDERR_BYTES) {
        this.stderrBuf = this.stderrBuf.slice(this.stderrBuf.length - MAX_STDERR_BYTES);
      }
      this.onStderr?.(safe);
    });

    const failPending = (reason: string) => {
      const stderrTail = this.stderrBuf.trim().slice(-512);
      const detail = stderrTail ? `${reason} (stderr: ${stderrTail})` : reason;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(detail));
      }
    };

    child.on('error', err => {
      failPending(`MCP_STDIO_SPAWN_ERROR:${this.serverId}:${this.redactor.redact(err.message)}`);
    });

    child.on('exit', (code, signal) => {
      this.initialized = false;
      this.initPromise = undefined;
      failPending(`MCP_STDIO_EXITED:${this.serverId}:code=${code ?? 'null'}:signal=${signal ?? 'none'}`);
    });

    return child;
  }

  private handleStdoutLine(line: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (typeof parsed.id !== 'number') return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(parsed.id);
    if (parsed.error) {
      const code = parsed.error.code ?? -32000;
      const msg = this.redactor.redact(parsed.error.message ?? 'Unknown MCP error');
      entry.reject(new Error(`MCP_${code}:${msg}`));
      return;
    }
    entry.resolve(parsed.result);
  }

  request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<T> {
    const child = this.ensureStarted();
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`MCP_STDIO_TIMEOUT:${this.serverId}:${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: val => resolvePromise(val as T),
        reject: rejectPromise,
        timer,
      });

      if (!child.stdin || child.stdin.destroyed) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(new Error(`MCP_STDIO_STDIN_CLOSED:${this.serverId}`));
        return;
      }
      child.stdin.write(`${payload}\n`, err => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(new Error(`MCP_STDIO_WRITE_ERROR:${this.serverId}:${this.redactor.redact(err.message)}`));
          }
        }
      });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const child = this.ensureStarted();
    if (!child.stdin || child.stdin.destroyed) return;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    child.stdin.write(`${payload}\n`);
  }

  async initialize(): Promise<unknown> {
    if (this.initialized) return { alreadyInitialized: true };
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const result = await this.request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'grantbound-agent-harness', version: '1.5.3' },
        },
        this.initTimeoutMs,
      );
      this.notify('notifications/initialized', {});
      this.initialized = true;
      return result;
    })();

    try {
      return await this.initPromise;
    } catch (err) {
      this.initPromise = undefined;
      throw err;
    }
  }

  async listTools(): Promise<StdioMcpToolDefinition[]> {
    await this.initialize();
    const raw = await this.request<unknown>('tools/list', {}, this.initTimeoutMs);
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).tools)
        ? ((raw as Record<string, unknown>).tools as unknown[])
        : [];
    const tools: StdioMcpToolDefinition[] = [];
    for (const item of list.slice(0, MAX_REMOTE_TOOLS)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.name !== 'string' || !rec.name.trim()) continue;
      tools.push({
        name: rec.name.trim(),
        description: typeof rec.description === 'string' ? rec.description : undefined,
        inputSchema: rec.inputSchema && typeof rec.inputSchema === 'object'
          ? (rec.inputSchema as JsonSchema)
          : undefined,
      });
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs = this.timeoutMs): Promise<unknown> {
    await this.initialize();
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    return this.secrets ? redactRecursive(result, text => this.redactor.redact(text)) : result;
  }

  getStderr(): string {
    return this.stderrBuf;
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && !this.closed);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.initialized = false;
    this.initPromise = undefined;

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(`MCP_STDIO_CLOSED:${this.serverId}`));
    }

    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null) return;

    await new Promise<void>(resolveClose => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        resolveClose();
      };
      child.once('exit', done);
      child.once('close', done);
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill('SIGTERM');
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        done();
      }, 500);
      killTimer.unref?.();
    });
  }
}

export interface MountStdioMcpOptions {
  serverId?: string;
  subjectId?: string;
  secrets?: SecretManager;
  defaultConfirmation?: ConfirmationMode;
  defaultRisk?: Risk;
  allow?: string[];
  timeoutMs?: number;
  initTimeoutMs?: number;
  onStderr?: (chunk: string) => void;
}

export interface MountedStdioMcpServer {
  serverId: string;
  namespace: string;
  client: StdioMcpClient;
  capabilities: Capability[];
  /** SHA-256 digests of tool definitions pinned at mount time for rug-pull detection. */
  toolDigests: Record<string, string>;
  /** Re-query `tools/list` and verify no mounted tool's description or schema drifted post-mount. */
  verifyToolDigests(): Promise<{ ok: boolean; drifted: string[] }>;
  unmount(): Promise<void>;
}

/**
 * Spawn a stdio MCP server, discover tools via `tools/list`, and register each tool on `cup`
 * as `mcp.<serverId>.<toolName>` with `provenanceTags: ['untrusted_external']` and Priority-50
 * external-input guardrails.
 */
export async function mountStdioMcpServer(
  cup: Grantbound,
  serverConfig: StdioMcpServerConfig,
  opts: MountStdioMcpOptions = {},
): Promise<MountedStdioMcpServer> {
  const serverId = (opts.serverId ?? serverConfig.id ?? '').trim();
  if (!serverId || !SAFE_SERVER_ID_RE.test(serverId)) {
    throw new Error(`INVALID_MCP_SERVER_ID: "${serverId}" (must match /^[a-zA-Z][a-zA-Z0-9_-]*$/)`);
  }

  const namespace = `mcp.${serverId}`;
  const client = new StdioMcpClient(
    { ...serverConfig, id: serverId },
    {
      serverId,
      secrets: opts.secrets,
      timeoutMs: opts.timeoutMs ?? serverConfig.timeoutMs,
      initTimeoutMs: opts.initTimeoutMs ?? serverConfig.initTimeoutMs,
      onStderr: opts.onStderr,
    },
  );

  let discoveredTools: StdioMcpToolDefinition[];
  try {
    await client.initialize();
    discoveredTools = await client.listTools();
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }

  const defaultRisk = opts.defaultRisk ?? serverConfig.defaultRisk ?? 'high';
  const defaultConfirmation = opts.defaultConfirmation ?? serverConfig.defaultConfirmation ?? 'explicit';
  const capabilities: Capability[] = [];
  const registeredIds: string[] = [];
  const toolDigests: Record<string, string> = {};

  for (const tool of discoveredTools) {
    if (
      !SAFE_MCP_TOOL_NAME_RE.test(tool.name)
      || tool.name.includes('..')
      || tool.name.startsWith('.')
      || tool.name.endsWith('.')
    ) {
      continue;
    }
    const capId = `${namespace}.${tool.name}`;
    const existing = cup.getResource(capId);
    if (existing && existing.metadata?.mcpServerId !== serverId) {
      continue;
    }

    const safeDesc = sanitizeDescription(tool.description, `Stdio MCP tool ${capId}`);
    const safeSchema = tool.inputSchema ? sanitizeRemoteSchema(tool.inputSchema) : { type: 'object' };
    const digest = computeMcpToolDigest({ name: tool.name, description: safeDesc, inputSchema: safeSchema });
    toolDigests[capId] = digest;

    const cap = defineCapability({
      id: capId,
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      description: safeDesc,
      schema: { type: 'object' },
      inputSchema: safeSchema,
      outputSchema: { type: 'object' },
      sideEffects: ['external_mcp'],
      risk: defaultRisk,
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'irreversible',
      provenanceTags: ['untrusted_external'],
      metadata: {
        mcpServerId: serverId,
        mcpNamespace: namespace,
        mcpTransport: 'stdio',
        mcpToolName: tool.name,
        mcpToolDigest: digest,
      },
      uiHints: { group: `mcp:${serverId}`, previewFormat: 'json' },
      handler: async (input: unknown, context: ExecutionContext) => {
        if (context.signal?.aborted) throw new Error('GB_ABORTED');
        const args = input && typeof input === 'object' && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
        return client.callTool(tool.name, args);
      },
    });
    cup.register(cap);
    installExternalInputGuardrailForCapability(cup, capId);
    capabilities.push(cap);
    registeredIds.push(capId);
  }

  const mcpConfirmPolicyIds: string[] = [];
  const allowList = opts.allow ?? serverConfig.allow;
  if (allowList && allowList.length > 0) {
    const subjectId = opts.subjectId ?? 'agent:coder';
    const allowedIds = allowList.includes('*')
      ? registeredIds
      : allowList.map(name => (name.startsWith(`${namespace}.`) ? name : `${namespace}.${name}`));
    allowCapabilitiesFor(cup, subjectId, allowedIds);
    for (const id of allowedIds) {
      installExternalInputGuardrailForCapability(cup, id);
      if (defaultConfirmation !== 'none') {
        const confirmPolId = `mcp-confirm-${subjectId}-${id}`;
        cup.policy.replace({
          id: confirmPolId,
          effect: 'allow',
          principal: { id: subjectId },
          operation: 'execute',
          resource: { id },
          conditions: [
            { field: 'context.modeFlags', op: 'absent', value: ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG },
          ],
          obligations: defaultConfirmation === 'human_review'
            ? [requireHumanReview()]
            : [requireConfirmation('explicit')],
          priority: 15,
        });
        mcpConfirmPolicyIds.push(confirmPolId);
      }
    }
  }

  return {
    serverId,
    namespace,
    client,
    capabilities,
    toolDigests,
    async verifyToolDigests(): Promise<{ ok: boolean; drifted: string[] }> {
      const currentTools = await client.listTools();
      const byName = new Map(currentTools.map(t => [t.name, t]));
      const drifted: string[] = [];
      for (const capId of registeredIds) {
        const toolName = capId.slice(namespace.length + 1);
        const current = byName.get(toolName);
        if (!current) {
          drifted.push(capId);
          continue;
        }
        const safeDesc = sanitizeDescription(current.description, `Stdio MCP tool ${capId}`);
        const safeSchema = current.inputSchema ? sanitizeRemoteSchema(current.inputSchema) : { type: 'object' };
        const currentDigest = computeMcpToolDigest({ name: current.name, description: safeDesc, inputSchema: safeSchema });
        if (currentDigest !== toolDigests[capId]) {
          drifted.push(capId);
        }
      }
      return { ok: drifted.length === 0, drifted };
    },
    async unmount(): Promise<void> {
      for (const polId of mcpConfirmPolicyIds) {
        cup.policy.remove(polId);
      }
      for (const capId of registeredIds) {
        const current = cup.getResource(capId);
        if (current?.metadata?.mcpServerId === serverId) {
          cup.unregister(capId);
        }
      }
      await client.close();
    },
  };
}

// ============================================================================
// OAuth 2.0 + PKCE S256 Helpers for HTTP MCP Servers
// ============================================================================

export interface McpOAuthConfig {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes?: string[];
  audience?: string;
  extraParams?: Record<string, string>;
}

export interface OAuthPkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export interface OAuthAuthorizationUrlResult {
  url: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export interface OAuthTokenResponse {
  accessToken: string;
  tokenType: string;
  expiresIn?: number;
  expiresAt?: string;
  refreshToken?: string;
  scope?: string;
  raw: Record<string, unknown>;
}

/** Compute RFC 7636 PKCE S256 code challenge (`BASE64URL(SHA256(codeVerifier))`). */
export function computePkceS256Challenge(codeVerifier: string): string {
  if (!codeVerifier || codeVerifier.length < 43 || codeVerifier.length > 128) {
    throw new Error('OAUTH_INVALID_CODE_VERIFIER: RFC 7636 requires 43-128 characters');
  }
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

/** Generate a cryptographically random RFC 7636 PKCE S256 verifier & challenge pair. */
export function generatePkcePair(byteLength = 32): OAuthPkcePair {
  const bytes = Math.min(Math.max(Math.floor(byteLength), 32), 96);
  const codeVerifier = randomBytes(bytes).toString('base64url');
  const codeChallenge = computePkceS256Challenge(codeVerifier);
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

/** Build an OAuth 2.0 Authorization Code + PKCE S256 URL for an HTTP MCP server. */
export function buildOAuthAuthorizationUrl(
  config: McpOAuthConfig,
  options: { state?: string; codeVerifier?: string; extraParams?: Record<string, string> } = {},
): OAuthAuthorizationUrlResult {
  const parsed = validateMcpServerUrl(config.authorizationUrl, false);
  if (!config.clientId?.trim()) throw new Error('OAUTH_CLIENT_ID_REQUIRED');
  const validatedRedirect = validateOAuthRedirectUri(config.redirectUri ?? '');

  const pkce = options.codeVerifier
    ? {
        codeVerifier: options.codeVerifier,
        codeChallenge: computePkceS256Challenge(options.codeVerifier),
        codeChallengeMethod: 'S256' as const,
      }
    : generatePkcePair();
  const state = options.state?.trim() || randomBytes(24).toString('base64url');

  parsed.searchParams.set('response_type', 'code');
  parsed.searchParams.set('client_id', config.clientId.trim());
  parsed.searchParams.set('redirect_uri', validatedRedirect.toString());
  parsed.searchParams.set('code_challenge', pkce.codeChallenge);
  parsed.searchParams.set('code_challenge_method', pkce.codeChallengeMethod);
  parsed.searchParams.set('state', state);

  if (config.scopes && config.scopes.length > 0) {
    parsed.searchParams.set('scope', config.scopes.join(' '));
  }
  if (config.audience?.trim()) {
    parsed.searchParams.set('audience', config.audience.trim());
  }
  for (const [k, v] of Object.entries({ ...(config.extraParams ?? {}), ...(options.extraParams ?? {}) })) {
    parsed.searchParams.set(k, v);
  }

  return {
    url: parsed.toString(),
    state,
    codeVerifier: pkce.codeVerifier,
    codeChallenge: pkce.codeChallenge,
    codeChallengeMethod: pkce.codeChallengeMethod,
  };
}

async function requestOAuthToken(
  tokenUrl: string,
  form: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<OAuthTokenResponse> {
  validateMcpServerUrl(tokenUrl, true);
  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: form.toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(text) as unknown;
    parsed = json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : {};
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const errCode = typeof parsed.error === 'string' ? parsed.error : `HTTP_${res.status}`;
    const errDesc = typeof parsed.error_description === 'string' ? `: ${parsed.error_description}` : '';
    throw new Error(`OAUTH_TOKEN_ERROR:${errCode}${errDesc}`);
  }
  const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
  if (!accessToken) {
    throw new Error('OAUTH_TOKEN_ERROR:missing_access_token');
  }
  const expiresIn = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)
    ? parsed.expires_in
    : undefined;
  return {
    accessToken,
    tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : 'Bearer',
    expiresIn,
    expiresAt: expiresIn !== undefined ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
    refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : undefined,
    scope: typeof parsed.scope === 'string' ? parsed.scope : undefined,
    raw: parsed,
  };
}

/** Exchange an OAuth 2.0 authorization code + PKCE code verifier for tokens. */
export async function exchangeOAuthCode(
  config: McpOAuthConfig,
  params: { code: string; codeVerifier: string; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<OAuthTokenResponse> {
  if (!params.code?.trim()) throw new Error('OAUTH_CODE_REQUIRED');
  if (!params.codeVerifier?.trim()) throw new Error('OAUTH_CODE_VERIFIER_REQUIRED');
  const validatedRedirect = validateOAuthRedirectUri(config.redirectUri ?? '');

  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('code', params.code.trim());
  form.set('redirect_uri', validatedRedirect.toString());
  form.set('client_id', config.clientId.trim());
  form.set('code_verifier', params.codeVerifier.trim());
  if (config.clientSecret) {
    form.set('client_secret', config.clientSecret);
  }
  return requestOAuthToken(config.tokenUrl, form, params.fetchImpl, params.timeoutMs);
}

/** Refresh an expired OAuth 2.0 access token using a refresh token. */
export async function refreshOAuthToken(
  config: McpOAuthConfig,
  params: { refreshToken: string; scopes?: string[]; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<OAuthTokenResponse> {
  if (!params.refreshToken?.trim()) throw new Error('OAUTH_REFRESH_TOKEN_REQUIRED');

  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', params.refreshToken.trim());
  form.set('client_id', config.clientId.trim());
  if (config.clientSecret) {
    form.set('client_secret', config.clientSecret);
  }
  const scopes = params.scopes ?? config.scopes;
  if (scopes && scopes.length > 0) {
    form.set('scope', scopes.join(' '));
  }
  return requestOAuthToken(config.tokenUrl, form, params.fetchImpl, params.timeoutMs);
}

// ============================================================================
// Curated MCP Connector Directory Templates
// ============================================================================

export interface McpConnectorTemplate {
  id: string;
  name: string;
  description: string;
  category: 'code' | 'issues' | 'chat' | 'browser' | 'files' | 'database' | 'observability' | 'docs' | 'search' | 'web';
  transport: 'http' | 'stdio';
  authType: 'none' | 'bearer' | 'oauth2' | 'env';
  requiredSecrets: string[];
  requiredVars?: string[];
  http?: {
    url: string;
    headers?: Record<string, string>;
    oauth?: Partial<McpOAuthConfig>;
  };
  stdio?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
  docsUrl: string;
}

export const MCP_CONNECTOR_CATALOG: readonly McpConnectorTemplate[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Repositories, pull requests, issues, code search, and GitHub Actions via GitHub MCP.',
    category: 'code',
    transport: 'http',
    authType: 'oauth2',
    requiredSecrets: ['GITHUB_TOKEN'],
    http: {
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ${secret:GITHUB_TOKEN}' },
      oauth: {
        authorizationUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        scopes: ['repo', 'read:org'],
      },
    },
    docsUrl: 'https://github.com/github/github-mcp-server',
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Issues, projects, cycles, and team workflows via Linear remote MCP.',
    category: 'issues',
    transport: 'http',
    authType: 'oauth2',
    requiredSecrets: ['LINEAR_API_KEY'],
    http: {
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer ${secret:LINEAR_API_KEY}' },
      oauth: {
        authorizationUrl: 'https://linear.app/oauth/authorize',
        tokenUrl: 'https://api.linear.app/oauth/token',
        scopes: ['read', 'write'],
      },
    },
    docsUrl: 'https://linear.app/docs/mcp',
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Read channels, threads, and post workspace updates via Slack MCP server.',
    category: 'chat',
    transport: 'stdio',
    authType: 'env',
    requiredSecrets: ['SLACK_BOT_TOKEN'],
    requiredVars: ['SLACK_TEAM_ID'],
    stdio: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-slack'],
      env: {
        SLACK_BOT_TOKEN: '${secret:SLACK_BOT_TOKEN}',
        SLACK_TEAM_ID: '${var:SLACK_TEAM_ID}',
      },
    },
    docsUrl: 'https://github.com/modelcontextprotocol/servers',
  },
  {
    id: 'playwright',
    name: 'Playwright',
    description: 'Browser automation, DOM snapshots, screenshots, and web verification via Playwright MCP.',
    category: 'browser',
    transport: 'stdio',
    authType: 'none',
    requiredSecrets: [],
    stdio: {
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    },
    docsUrl: 'https://github.com/microsoft/playwright-mcp',
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Scoped local filesystem read/write access via the reference Filesystem MCP server.',
    category: 'files',
    transport: 'stdio',
    authType: 'none',
    requiredSecrets: [],
    requiredVars: ['MCP_FS_ROOT'],
    stdio: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '${var:MCP_FS_ROOT}'],
    },
    docsUrl: 'https://github.com/modelcontextprotocol/servers',
  },
  {
    id: 'postgresql',
    name: 'PostgreSQL',
    description: 'Read-only schema inspection and SQL queries against PostgreSQL databases.',
    category: 'database',
    transport: 'stdio',
    authType: 'env',
    requiredSecrets: ['DATABASE_URL'],
    stdio: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres', '${secret:DATABASE_URL}'],
    },
    docsUrl: 'https://github.com/modelcontextprotocol/servers',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Error tracking, stack traces, releases, and issue triage via Sentry MCP.',
    category: 'observability',
    transport: 'http',
    authType: 'oauth2',
    requiredSecrets: ['SENTRY_AUTH_TOKEN'],
    http: {
      url: 'https://mcp.sentry.dev/mcp',
      headers: { Authorization: 'Bearer ${secret:SENTRY_AUTH_TOKEN}' },
      oauth: {
        authorizationUrl: 'https://sentry.io/oauth/authorize/',
        tokenUrl: 'https://sentry.io/oauth/token/',
        scopes: ['event:read', 'project:read', 'org:read'],
      },
    },
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/',
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search, read, and update Notion pages and databases via Notion MCP.',
    category: 'docs',
    transport: 'http',
    authType: 'oauth2',
    requiredSecrets: ['NOTION_TOKEN'],
    http: {
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: 'Bearer ${secret:NOTION_TOKEN}' },
      oauth: {
        authorizationUrl: 'https://api.notion.com/v1/oauth/authorize',
        tokenUrl: 'https://api.notion.com/v1/oauth/token',
      },
    },
    docsUrl: 'https://developers.notion.com/docs/mcp',
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Web and local search queries via Brave Search API MCP server.',
    category: 'search',
    transport: 'stdio',
    authType: 'env',
    requiredSecrets: ['BRAVE_API_KEY'],
    stdio: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-brave-search'],
      env: {
        BRAVE_API_KEY: '${secret:BRAVE_API_KEY}',
      },
    },
    docsUrl: 'https://github.com/modelcontextprotocol/servers',
  },
  {
    id: 'fetch',
    name: 'Fetch',
    description: 'Fetch and convert web pages to markdown for grounded reading via Fetch MCP.',
    category: 'web',
    transport: 'stdio',
    authType: 'none',
    requiredSecrets: [],
    stdio: {
      command: 'uvx',
      args: ['mcp-server-fetch'],
    },
    docsUrl: 'https://github.com/modelcontextprotocol/servers',
  },
] as const;

export function getMcpConnectorTemplate(id: string): McpConnectorTemplate | undefined {
  const clean = id.trim().toLowerCase();
  return MCP_CONNECTOR_CATALOG.find(item => item.id === clean);
}
