import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  MCPClient,
  mountMCPAsync,
  type Grantbound,
  type MCPRequest,
  type MCPResponse,
  type MountedRemote,
} from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';
import { allowCapabilitiesFor, installExternalInputGuardrailForCapability } from './grants.js';
import { SecretManager } from './secrets.js';
import type { Workspace } from './workspace.js';

export interface McpServerConfig {
  url: string;
  headers?: Record<string, string>;
  allow?: string[];
  defaultConfirmation?: 'none' | 'explicit' | 'human_review';
  enabled?: boolean;
  description?: string;
}

export interface McpConfigFile {
  servers?: Record<string, McpServerConfig>;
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

async function assertSafeMcpDns(rawUrl: string): Promise<void> {
  const parsed = validateMcpServerUrl(rawUrl, false);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || isLoopbackHost(host) || /^[\d.]+$/.test(host) || host.includes(':')) return;
  const { lookup } = await import('node:dns/promises');
  let records: Array<{ address: string }>;
  try {
    records = await lookup(host, { all: true });
  } catch {
    return;
  }
  for (const rec of records) {
    if (isCloudMetadataHost(rec.address)) {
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
): MCPClient {
  return new MCPClient({
    async send(request: MCPRequest): Promise<MCPResponse> {
      await assertSafeMcpDns(url);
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

/** Mount a single external MCP server onto Grantbound, applying secret interpolation, Priority-50 guardrails, and allow-list grants. */
export async function mountSingleMcpServer(
  namespace: string,
  cfg: McpServerConfig,
  grantbound: Grantbound,
  subjectId = 'agent:coder',
  secrets: SecretManager,
): Promise<MountedRemote> {
  const target = `mcp:${namespace}`;
  const usesSecrets = /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(cfg.url)
    || Object.values(cfg.headers ?? {}).some(v => /\$\{secret:[A-Z_][A-Z0-9_]*\}/.test(v));
  const resolvedUrl = secrets.interpolate(cfg.url, target);
  validateMcpServerUrl(resolvedUrl, usesSecrets);
  const resolvedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.headers ?? {})) {
    resolvedHeaders[k] = secrets.interpolate(v, target);
  }
  const client = createHttpMcpClient(resolvedUrl, resolvedHeaders);
  const mounted = await mountMCPAsync(grantbound, client, {
    namespace,
    defaultConfirmation: cfg.defaultConfirmation ?? 'explicit',
  });
  for (const cap of mounted.capabilities) {
    installExternalInputGuardrailForCapability(grantbound, cap.id);
  }
  if (cfg.allow && cfg.allow.length > 0) {
    const ids = cfg.allow.map(name => (name.startsWith(`${namespace}.`) ? name : `${namespace}.${name}`));
    allowCapabilitiesFor(grantbound, subjectId, ids);
    for (const id of ids) {
      installExternalInputGuardrailForCapability(grantbound, id);
    }
  }
  return mounted;
}

/**
 * Load `.harness/mcp.json`, mount each external MCP server onto Grantbound via `mountMCPAsync`,
 * and grant only explicitly allow-listed tools to `subjectId` (deny-by-default otherwise).
 * Supports `${secret:NAME}` and `${var:NAME}` interpolation in server URLs and headers;
 * secrets must explicitly allow `mcp:<namespace>` (or `mcp:*` / `*`) or mounting fails closed.
 */
export async function loadAndMountWorkspaceMcp(
  workspace: Workspace,
  grantbound: Grantbound,
  subjectId = 'agent:coder',
  secrets: SecretManager = new SecretManager(workspace.root),
): Promise<MountedRemote[]> {
  const parsed = await readMcpConfigFile(workspace);
  const entries = Object.entries(parsed.servers ?? {}).filter(([, cfg]) => Boolean(cfg?.url) && cfg.enabled !== false);
  const settled = await Promise.allSettled(
    entries.map(([namespace, cfg]) => mountSingleMcpServer(namespace, cfg, grantbound, subjectId, secrets)),
  );
  const mountedList: MountedRemote[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      mountedList.push(outcome.value);
    }
  }
  return mountedList;
}
