import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  MCPClient,
  mountMCPAsync,
  requireConfirmation,
  requireHumanReview,
  type Grantbound,
  type MCPRequest,
  type MCPResponse,
  type MountedRemote,
} from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';
import {
  ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG,
  allowCapabilitiesFor,
  installExternalInputGuardrailForCapability,
} from './grants.js';
import {
  mountStdioMcpServer,
  StdioMcpClient,
  type McpOAuthConfig,
} from './mcp-stdio.js';
import { SecretManager } from './secrets.js';
import type { Workspace } from './workspace.js';

export type McpTransportKind = 'http' | 'stdio';

export interface McpServerConfig {
  /** Transport kind: 'http' (Streamable HTTP, default) or 'stdio' (local subprocess JSON-RPC). */
  transport?: McpTransportKind;
  /** Streamable HTTP endpoint URL (required when transport is 'http'). */
  url?: string;
  headers?: Record<string, string>;
  /** Executable command for stdio MCP servers (required when transport is 'stdio'). */
  command?: string;
  /** Arguments passed to the stdio MCP server command (supports `${secret:NAME}` / `${var:NAME}`). */
  args?: string[];
  /** Working directory for stdio MCP server (defaults to workspace root when loaded from workspace). */
  cwd?: string;
  /** Additional environment variables for stdio MCP server (supports `${secret:NAME}` / `${var:NAME}`). */
  env?: Record<string, string>;
  /** Optional OAuth 2.0 + PKCE configuration for HTTP MCP connectors. */
  oauth?: McpOAuthConfig;
  allow?: string[];
  defaultConfirmation?: 'none' | 'explicit' | 'human_review';
  enabled?: boolean;
  description?: string;
}

export interface McpConfigFile {
  servers?: Record<string, McpServerConfig>;
}

export type MountedMcpServer = MountedRemote & {
  transport?: McpTransportKind;
  /** Async teardown helper (closes stdio child processes cleanly when transport is 'stdio'). */
  close?: () => Promise<void>;
};

export interface McpConnectionTestResult {
  ok: boolean;
  transport: McpTransportKind;
  tools: string[];
  error?: string;
  stderr?: string;
}

/** Determine effective transport for an MCP server entry (defaults to 'stdio' when only command is set, else 'http'). */
export function resolveMcpTransport(cfg: McpServerConfig | undefined): McpTransportKind {
  if (!cfg) return 'http';
  if (cfg.transport === 'stdio') return 'stdio';
  if (cfg.transport === 'http') return 'http';
  if (!cfg.url?.trim() && Boolean(cfg.command?.trim())) return 'stdio';
  return 'http';
}

function resolveStdioCwd(cwd: string | undefined, workspaceRoot?: string): string | undefined {
  const trimmed = cwd?.trim();
  if (trimmed) {
    return workspaceRoot && !isAbsolute(trimmed) ? resolve(workspaceRoot, trimmed) : trimmed;
  }
  return workspaceRoot;
}

function normalizeStdioServerId(namespace: string): string {
  const trimmed = namespace.trim();
  return trimmed.startsWith('mcp.') ? trimmed.slice(4) : trimmed;
}

/** Read `.harness/mcp.json` without interpolating secrets (preserves `${secret:NAME}` placeholders). */
export async function readMcpConfigFile(workspace: Workspace): Promise<McpConfigFile> {
  const configPath = workspace.join(HARNESS_DIR, 'mcp.json');
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { servers: {} };
    const rec = parsed as McpConfigFile;
    return { servers: rec.servers && typeof rec.servers === 'object' ? rec.servers : {} };
  } catch {
    return { servers: {} };
  }
}

/** Persist `.harness/mcp.json` cleanly inside the workspace. */
export async function writeMcpConfigFile(workspace: Workspace, config: McpConfigFile): Promise<void> {
  const configPath = workspace.join(HARNESS_DIR, 'mcp.json');
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify({ servers: config.servers ?? {} }, null, 2)}\n`, 'utf8');
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

function isCloudMetadataHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return (
    clean === '169.254.169.254'
    || clean === '169.254.170.2'
    || clean === '100.100.100.200'
    || clean.startsWith('169.254.')
    || clean === 'fd00:ec2::254'
    || clean === '::ffff:169.254.169.254'
    || clean === '::ffff:169.254.170.2'
    || clean === '::ffff:100.100.100.200'
    || clean === '::ffff:a9fe:a9fe'
    || clean === '::ffff:a9fe:aa02'
    || clean === '::ffff:6464:64c8'
    || clean === 'metadata.google.internal'
    || clean === 'metadata.goog'
    || clean === 'metadata'
    || clean === 'instance-data'
  );
}

const MAX_MCP_RESPONSE_BYTES = 10 * 1024 * 1024;

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const contentLen = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`MCP_RESPONSE_TOO_LARGE: response exceeded ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`MCP_RESPONSE_TOO_LARGE: response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

export function validateMcpServerUrl(rawUrl: string, hasSecrets = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('MCP_INVALID_URL: server URL must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP_INVALID_URL: only http:// and https:// URLs are allowed');
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new Error('MCP_METADATA_URL_BLOCKED: cloud metadata endpoints are forbidden');
  }
  if (hasSecrets && parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('MCP_SECRET_INSECURE_TRANSPORT: refusing to transmit secrets over non-loopback http://');
  }
  return parsed;
}

export async function assertSafeMcpDns(
  rawUrl: string,
  dnsLookup?: (host: string) => Promise<Array<{ address: string }>>,
): Promise<void> {
  const parsed = validateMcpServerUrl(rawUrl, false);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || isLoopbackHost(host) || /^[\d.]+$/.test(host) || host.includes(':')) return;
  const resolver = dnsLookup ?? (async (h: string) => {
    const { lookup } = await import('node:dns/promises');
    return lookup(h, { all: true });
  });
  let records: Array<{ address: string }>;
  try {
    records = await resolver(host);
  } catch (err) {
    throw new Error(`MCP_DNS_LOOKUP_FAILED: failed to resolve "${host}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!records || records.length === 0) {
    throw new Error(`MCP_DNS_LOOKUP_FAILED: no DNS records found for "${host}"`);
  }
  for (const rec of records) {
    if (isCloudMetadataHost(rec.address) || rec.address === '0.0.0.0' || rec.address === '::') {
      throw new Error('MCP_METADATA_URL_BLOCKED: MCP host resolved to a cloud metadata or link-local IP');
    }
  }
}

/** Create an HTTP JSON-RPC MCPClient for an external streamable-HTTP MCP server. */
export function createHttpMcpClient(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 30_000,
  listTimeoutMs = Math.min(timeoutMs, 8_000),
  dnsLookup?: (host: string) => Promise<Array<{ address: string }>>,
): MCPClient {
  return new MCPClient({
    async send(request: MCPRequest): Promise<MCPResponse> {
      await assertSafeMcpDns(url, dnsLookup);
      const effectiveTimeout = request.method === 'tools/list' ? listTimeoutMs : timeoutMs;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify(request),
        redirect: 'error',
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      if (!res.ok) {
        return { jsonrpc: '2.0', id: request.id, error: { code: -32000, message: `HTTP ${res.status}` } };
      }
      if (res.status === 202 || res.status === 204) {
        return { jsonrpc: '2.0', id: request.id, result: {} };
      }
      const ct = (res.headers.get('content-type') ?? '').toLowerCase();
      if (ct.includes('text/event-stream')) {
        const raw = await readBoundedText(res, MAX_MCP_RESPONSE_BYTES);
        let lastJson: MCPResponse | undefined;
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as MCPResponse;
            lastJson = parsed;
            if (parsed.id === request.id) return parsed;
          } catch { /* skip non-JSON SSE data */ }
        }
        if (lastJson) return lastJson;
        return { jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Empty SSE MCP response' } };
      }
      const raw = await readBoundedText(res, MAX_MCP_RESPONSE_BYTES);
      return JSON.parse(raw) as MCPResponse;
    },
  });
}

/** Probe a configured MCP server (HTTP or stdio) and return discovered tool names without leaving it mounted. */
export async function testMcpConnection(
  namespace: string,
  cfg: McpServerConfig,
  secrets?: SecretManager,
  workspaceRoot?: string,
): Promise<McpConnectionTestResult> {
  const transport = resolveMcpTransport(cfg);
  if (transport === 'stdio') {
    const command = cfg.command?.trim();
    if (!command) {
      return { ok: false, transport: 'stdio', tools: [], error: 'MCP_STDIO_COMMAND_REQUIRED' };
    }
    const serverId = normalizeStdioServerId(namespace);
    const client = new StdioMcpClient(
      {
        id: serverId,
        command,
        args: cfg.args,
        cwd: resolveStdioCwd(cfg.cwd, workspaceRoot),
        env: cfg.env,
        defaultConfirmation: cfg.defaultConfirmation,
        description: cfg.description,
      },
      { serverId, secrets },
    );
    try {
      await client.initialize();
      const tools = await client.listTools();
      const stderr = client.getStderr().trim();
      return {
        ok: true,
        transport: 'stdio',
        tools: tools.map(t => t.name),
        ...(stderr ? { stderr } : {}),
      };
    } catch (err) {
      const stderr = client.getStderr().trim();
      return {
        ok: false,
        transport: 'stdio',
        tools: [],
        error: err instanceof Error ? err.message : String(err),
        ...(stderr ? { stderr } : {}),
      };
    } finally {
      await client.close().catch(() => {});
    }
  }

  // HTTP transport
  const rawUrl = cfg.url?.trim();
  if (!rawUrl) {
    return { ok: false, transport: 'http', tools: [], error: 'MCP_INVALID_URL: server URL is required' };
  }
  const target = `mcp:${namespace}`;
  const usesSecrets = /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(rawUrl)
    || Object.values(cfg.headers ?? {}).some(v => /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(v));
  try {
    const resolvedUrl = secrets ? secrets.interpolate(rawUrl, target) : rawUrl;
    validateMcpServerUrl(resolvedUrl, usesSecrets);
    const resolvedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.headers ?? {})) {
      resolvedHeaders[k] = secrets ? secrets.interpolate(v, target) : v;
    }
    const client = createHttpMcpClient(resolvedUrl, resolvedHeaders);
    const listed = await client.listTools();
    const rawTools = Array.isArray(listed)
      ? listed
      : listed && typeof listed === 'object' && Array.isArray((listed as { tools?: unknown[] }).tools)
        ? (listed as { tools: unknown[] }).tools
        : [];
    const tools = rawTools
      .map(item => (item && typeof item === 'object' ? (item as { name?: unknown }).name : undefined))
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    return { ok: true, transport: 'http', tools };
  } catch (err) {
    return {
      ok: false,
      transport: 'http',
      tools: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Mount a single external MCP server (HTTP or stdio) onto Grantbound, applying secret interpolation, Priority-50 guardrails, and allow-list grants. */
export async function mountSingleMcpServer(
  namespace: string,
  cfg: McpServerConfig,
  grantbound: Grantbound,
  subjectId = 'agent:coder',
  secrets: SecretManager,
  workspaceRoot?: string,
): Promise<MountedMcpServer> {
  const transport = resolveMcpTransport(cfg);

  if (transport === 'stdio') {
    const command = cfg.command?.trim();
    if (!command) {
      throw new Error('MCP_STDIO_COMMAND_REQUIRED');
    }
    const serverId = normalizeStdioServerId(namespace);
    const mountedStdio = await mountStdioMcpServer(
      grantbound,
      {
        id: serverId,
        command,
        args: cfg.args,
        cwd: resolveStdioCwd(cfg.cwd, workspaceRoot),
        env: cfg.env,
        allow: cfg.allow,
        defaultConfirmation: cfg.defaultConfirmation ?? 'explicit',
        enabled: cfg.enabled,
        description: cfg.description,
      },
      {
        serverId,
        subjectId,
        secrets,
        defaultConfirmation: cfg.defaultConfirmation ?? 'explicit',
        allow: cfg.allow,
      },
    );

    const adapter: MountedMcpServer = {
      namespace: mountedStdio.namespace,
      transport: 'stdio',
      remote: mountedStdio.client as unknown as MountedRemote['remote'],
      capabilities: mountedStdio.capabilities,
      resources: [],
      async sync() {
        return { capabilities: mountedStdio.capabilities, resources: [] };
      },
      unmount() {
        void mountedStdio.unmount().catch(() => {});
      },
      async close() {
        await mountedStdio.unmount();
      },
    };
    return adapter;
  }

  const rawUrl = cfg.url?.trim();
  if (!rawUrl) {
    throw new Error('MCP_INVALID_URL: server URL must be a valid http(s) URL');
  }
  const target = `mcp:${namespace}`;
  const usesSecrets = /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(rawUrl)
    || Object.values(cfg.headers ?? {}).some(v => /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(v));
  const resolvedUrl = secrets.interpolate(rawUrl, target);
  validateMcpServerUrl(resolvedUrl, usesSecrets);
  const resolvedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.headers ?? {})) {
    resolvedHeaders[k] = secrets.interpolate(v, target);
  }
  const client = createHttpMcpClient(resolvedUrl, resolvedHeaders);
  const effectiveDefaultConfirm = cfg.defaultConfirmation ?? 'explicit';
  const mounted = await mountMCPAsync(grantbound, client, {
    namespace,
    defaultConfirmation: 'none',
    provenanceTags: ['untrusted_external'],
  });
  const mcpConfirmPolicyIds: string[] = [];
  for (const cap of mounted.capabilities) {
    installExternalInputGuardrailForCapability(grantbound, cap.id);
  }
  if (cfg.allow && cfg.allow.length > 0) {
    const ids = cfg.allow.includes('*')
      ? mounted.capabilities.map(c => c.id)
      : cfg.allow.map(name => (name.startsWith(`${namespace}.`) ? name : `${namespace}.${name}`));
    allowCapabilitiesFor(grantbound, subjectId, ids);
    for (const id of ids) {
      installExternalInputGuardrailForCapability(grantbound, id);
      if (effectiveDefaultConfirm !== 'none') {
        const confirmPolId = `mcp-confirm-${subjectId}-${id}`;
        grantbound.policy.replace({
          id: confirmPolId,
          effect: 'allow',
          principal: { id: subjectId },
          operation: 'execute',
          resource: { id },
          conditions: [
            { field: 'context.modeFlags', op: 'absent', value: ALLOW_UNTRUSTED_EXTERNAL_MODE_FLAG },
          ],
          obligations: effectiveDefaultConfirm === 'human_review'
            ? [requireHumanReview()]
            : [requireConfirmation('explicit')],
          priority: 15,
        });
        mcpConfirmPolicyIds.push(confirmPolId);
      }
    }
  }
  const origUnmount = mounted.unmount.bind(mounted);
  const cleanupUnmount = () => {
    for (const polId of mcpConfirmPolicyIds) {
      grantbound.policy.remove(polId);
    }
    origUnmount();
  };
  return Object.assign(mounted, {
    transport: 'http' as const,
    unmount: cleanupUnmount,
    close: async () => {
      cleanupUnmount();
    },
  });
}

/**
 * Load `.harness/mcp.json`, mount each external MCP server (Streamable HTTP or stdio) onto Grantbound,
 * and grant only explicitly allow-listed tools to `subjectId` (deny-by-default otherwise).
 * Supports `${secret:NAME}` and `${var:NAME}` interpolation in server URLs, headers, stdio args, and stdio env;
 * secrets must explicitly allow `mcp:<namespace>` (or `mcp:*` / `*`) or mounting fails closed.
 */
export async function loadAndMountWorkspaceMcp(
  workspace: Workspace,
  grantbound: Grantbound,
  subjectId = 'agent:coder',
  secrets: SecretManager = new SecretManager(workspace.root),
  options?: { trusted?: boolean },
): Promise<MountedMcpServer[]> {
  if (options?.trusted === false) {
    return [];
  }
  const parsed = await readMcpConfigFile(workspace);
  const entries = Object.entries(parsed.servers ?? {}).filter(([, cfg]) => {
    if (!cfg || cfg.enabled === false) return false;
    const transport = resolveMcpTransport(cfg);
    return transport === 'stdio' ? Boolean(cfg.command?.trim()) : Boolean(cfg.url?.trim());
  });
  const settled = await Promise.allSettled(
    entries.map(([namespace, cfg]) =>
      mountSingleMcpServer(namespace, cfg, grantbound, subjectId, secrets, workspace.root),
    ),
  );
  const mountedList: MountedMcpServer[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      mountedList.push(outcome.value);
    }
  }
  return mountedList;
}
