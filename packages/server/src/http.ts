import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { createMCPServer, type MCPRequest, type Policy } from '@grantbound/core';
import {
  APPROVAL_MODES,
  isSensitiveHostPath,
  loadUserConfig,
  normalizeThinkingLevel,
  removeRecentWorkspace,
  type ApprovalMode,
  type McpOAuthConfig,
  type McpServerConfig,
  type McpTransportKind,
  type ProviderKind,
  type SandboxRlimits,
  type SecretScope,
  type ThinkingLevel,
  type VoiceConfig,
} from '@grantbound/harness-engine';
import { HarnessSessionController, type HarnessStreamEvent } from './controller.js';
import { handleExtendedRoutes } from './routes-extended.js';

const execFileAsync = promisify(execFile);
const gzipAsync = promisify(gzip);

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_BODY_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_SSE_CONNECTIONS = 32;
const SESSION_COOKIE_NAME = 'gb_session';
const CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const STUDIO_CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function isLoopbackBindHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function buildAllowedSets(
  host: string,
  actualPort: number,
  extraAllowedOrigins?: string[],
): { origins: Set<string>; hosts: Set<string> } {
  const origins = new Set<string>();
  const hosts = new Set<string>();

  const addHostPort = (h: string) => {
    const formattedHost = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
    const hostPort = `${formattedHost}:${actualPort}`.toLowerCase();
    hosts.add(hostPort);
    origins.add(`http://${hostPort}`);
    if (actualPort === 80) {
      hosts.add(formattedHost.toLowerCase());
      origins.add(`http://${formattedHost.toLowerCase()}`);
    }
  };

  addHostPort(host);
  if (isLoopbackBindHost(host)) {
    addHostPort('127.0.0.1');
    addHostPort('localhost');
    addHostPort('[::1]');
  }

  for (const raw of extraAllowedOrigins ?? []) {
    try {
      const parsed = new URL(raw);
      origins.add(parsed.origin.toLowerCase());
      hosts.add(parsed.host.toLowerCase());
    } catch {
      // ignore invalid origin config
    }
  }
  return { origins, hosts };
}

function isOriginAllowed(origin: string | undefined, allowedOrigins: Set<string>): boolean {
  if (!origin) return true;
  return allowedOrigins.has(origin.toLowerCase());
}

function isHostAllowed(hostHeader: string | undefined, allowedHosts: Set<string>): boolean {
  if (!hostHeader) return false;
  return allowedHosts.has(hostHeader.trim().toLowerCase());
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', CSP_HEADER);
}

function setCors(req: IncomingMessage, res: ServerResponse, allowedOrigins: Set<string>): void {
  setSecurityHeaders(res);
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin, allowedOrigins)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-credentials', 'true');
    res.setHeader('vary', 'Origin');
  }
  res.setHeader('access-control-allow-methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization,x-grantbound-session,mcp-session-id');
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, allowedOrigins: Set<string>): void {
  setCors(req, res, allowedOrigins);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function validateProjectName(raw: string): string {
  const name = raw.trim();
  if (!name) {
    throw new HttpClientError(400, 'Project name is required');
  }
  if (name === '.' || name === '..' || /[/\\:\0]/.test(name)) {
    throw new HttpClientError(400, 'Project name cannot contain path separators or reserved characters');
  }
  if (name.length > 120) {
    throw new HttpClientError(400, 'Project name must be 120 characters or fewer');
  }
  return name;
}

class HttpClientError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function safeDecodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpClientError(400, 'invalid_uri_encoding');
  }
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpClientError(413, 'payload_too_large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req, maxBytes)).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpClientError(400, 'invalid_json_object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpClientError) throw err;
    throw new HttpClientError(400, 'invalid_json');
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // skip malformed cookie value
    }
  }
  return out;
}

function requestAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ') && constantTimeEquals(authHeader.slice(7), expectedToken)) {
    return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME] && constantTimeEquals(cookies[SESSION_COOKIE_NAME], expectedToken)) {
    return true;
  }
  return false;
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt']);
const staticAssetCache = new Map<
  string,
  { mtimeMs: number; raw: Buffer; gzipped?: Buffer; etag: string; gzipEtag?: string; mime: string }
>();

async function tryServeStatic(
  staticRoot: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let target = resolve(staticRoot, cleanRel);
  const rel = relative(staticRoot, target);
  if (isAbsolute(rel) || rel.split(sep)[0] === '..') return false;

  let fileInfo = await stat(target).catch(() => undefined);
  let servedRel = cleanRel;
  if (!fileInfo || !fileInfo.isFile()) {
    // SPA fallback to index.html for client-side routes without file extension
    if (extname(cleanRel)) return false;
    target = resolve(staticRoot, 'index.html');
    servedRel = 'index.html';
    fileInfo = await stat(target).catch(() => undefined);
    if (!fileInfo || !fileInfo.isFile()) return false;
  }

  let entry = staticAssetCache.get(target);
  if (!entry || entry.mtimeMs !== fileInfo.mtimeMs) {
    const raw = await readFile(target);
    const ext = extname(target).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    const hash = createHash('sha1').update(raw).digest('base64url').slice(0, 16);
    const etag = `"${hash}"`;
    const gzipped = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024 ? await gzipAsync(raw, { level: 6 }) : undefined;
    const gzipEtag = gzipped ? `"${hash}-gz"` : undefined;
    entry = { mtimeMs: fileInfo.mtimeMs, raw, gzipped, etag, gzipEtag, mime };
    if (staticAssetCache.size > 128) staticAssetCache.clear();
    staticAssetCache.set(target, entry);
  }

  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  const useGzip = Boolean(entry.gzipped && /\bgzip\b/i.test(acceptEncoding));
  const activeEtag = useGzip && entry.gzipEtag ? entry.gzipEtag : entry.etag;
  const cacheControl = servedRel.startsWith('assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  const baseHeaders: Record<string, string> = {
    'etag': activeEtag,
    'cache-control': cacheControl,
    'vary': 'Accept-Encoding',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': STUDIO_CSP_HEADER,
  };

  if (req.headers['if-none-match'] === activeEtag) {
    res.writeHead(304, baseHeaders);
    res.end();
    return true;
  }

  const body = useGzip ? entry.gzipped! : entry.raw;
  const headers: Record<string, string> = {
    ...baseHeaders,
    'content-type': entry.mime,
    'content-length': String(body.length),
    ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
  return true;
}

export interface HarnessHttpServer {
  server: Server;
  url: string;
  port: number;
  authToken?: string;
  getController(): HarnessSessionController;
  switchWorkspace(workspaceDir: string, options?: { create?: boolean }): Promise<HarnessSessionController>;
  close(): Promise<void>;
}

export interface StartHarnessServerOptions {
  port?: number;
  host?: string;
  authToken?: string;
  allowedOrigins?: string[];
  /** Optional directory containing built GUI static assets (e.g. `packages/gui/dist`). */
  staticDir?: string;
  /** Optional factory for creating a new controller when switching workspaces. */
  createController?: (workspaceDir: string) => Promise<HarnessSessionController>;
  /** Optional hook invoked after active workspace controller changes. */
  onWorkspaceSwitched?: (controller: HarnessSessionController) => void;
}

interface SseClient {
  res: ServerResponse;
  filterSessionId?: string;
}

export async function startHarnessServer(
  initialController: HarnessSessionController,
  options: StartHarnessServerOptions = {},
): Promise<HarnessHttpServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4110;
  let actualPort = port;
  const authToken = options.authToken;
  const staticRoot = options.staticDir ? resolve(options.staticDir) : undefined;
  let allowedOrigins = new Set<string>();
  let allowedHosts = new Set<string>();

  let controller = initialController;
  const mcpSessionStorage = new AsyncLocalStorage<string | undefined>();
  const buildMcp = (ctrl: HarnessSessionController) =>
    createMCPServer({
      grantbound: ctrl.grantbound,
      name: 'agent-harness',
      authenticate: () => ctrl.coder,
      resolveContext: (_req, _sub, clientCtx) => {
        const sid = mcpSessionStorage.getStore();
        const safeCtx: Record<string, unknown> = {};
        if (clientCtx && typeof clientCtx === 'object') {
          if (typeof clientCtx.purpose === 'string' && clientCtx.purpose.trim()) {
            safeCtx.purpose = clientCtx.purpose.trim().slice(0, 256);
          }
          if (typeof clientCtx.requestId === 'string' && clientCtx.requestId.trim()) {
            safeCtx.requestId = clientCtx.requestId.trim().slice(0, 128);
          }
          if (!sid && typeof clientCtx.sessionId === 'string' && clientCtx.sessionId.trim()) {
            safeCtx.sessionId = clientCtx.sessionId.trim().slice(0, 128);
          }
        }
        return {
          ...safeCtx,
          channel: 'mcp',
          workspace: ctrl.workspace.root,
          ...(sid ? { sessionId: sid } : {}),
        };
      },
    });
  let mcp = buildMcp(controller);

  const sseClients = new Set<SseClient>();
  const evictStalledClient = (client: SseClient): boolean => {
    if (client.res.writableEnded || client.res.destroyed) {
      sseClients.delete(client);
      return true;
    }
    if (client.res.writableNeedDrain && client.res.writableLength > 512 * 1024) {
      sseClients.delete(client);
      try {
        client.res.end();
      } catch {
        // ignore broken stream close
      }
      return true;
    }
    return false;
  };
  const broadcastEvent = (event: HarnessStreamEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (client.filterSessionId && 'sessionId' in event && event.sessionId && event.sessionId !== client.filterSessionId) {
        continue;
      }
      if (evictStalledClient(client)) continue;
      try {
        client.res.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  let unsubController = controller.subscribe(broadcastEvent);

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (evictStalledClient(client)) continue;
      try {
        client.res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000);
  heartbeat.unref?.();

  // Sliding-window rate limit for failed auth attempts (20 / 15 min per client IP)
  const AUTH_RATE_WINDOW_MS = 15 * 60_000;
  const AUTH_RATE_MAX_FAILURES = 20;
  const authFailuresByIp = new Map<string, number[]>();
  const isAuthRateLimited = (ip: string): boolean => {
    const now = Date.now();
    const list = authFailuresByIp.get(ip);
    if (!list) return false;
    const recent = list.filter(t => now - t < AUTH_RATE_WINDOW_MS);
    if (recent.length === 0) {
      authFailuresByIp.delete(ip);
      return false;
    }
    authFailuresByIp.set(ip, recent);
    return recent.length >= AUTH_RATE_MAX_FAILURES;
  };
  const recordAuthFailure = (ip: string): void => {
    const now = Date.now();
    if (authFailuresByIp.size >= 1024 && !authFailuresByIp.has(ip)) {
      const oldestKey = authFailuresByIp.keys().next().value;
      if (oldestKey !== undefined) {
        authFailuresByIp.delete(oldestKey);
      }
    }
    const list = (authFailuresByIp.get(ip) ?? []).filter(t => now - t < AUTH_RATE_WINDOW_MS);
    list.push(now);
    authFailuresByIp.set(ip, list);
  };

  let switchQueue: Promise<unknown> = Promise.resolve();
  const switchWorkspace = async (
    workspaceDir: string,
    opts?: { create?: boolean },
  ): Promise<HarnessSessionController> => {
    const run = async (): Promise<HarnessSessionController> => {
      const target = resolve(expandHomePath(workspaceDir));
      if (isSensitiveHostPath(target)) {
        throw new HttpClientError(403, 'Refusing to open sensitive host directory as workspace');
      }
      const existingStat = await stat(target).catch(() => undefined);
      if (!existingStat) {
        if (opts?.create) {
          await mkdir(target, { recursive: true });
        } else {
          throw new HttpClientError(400, `Directory does not exist: ${target}`);
        }
      } else if (!existingStat.isDirectory()) {
        throw new HttpClientError(400, `Path is not a directory: ${target}`);
      }

      if (resolve(controller.workspace.root) === target) {
        return controller;
      }

      const userCfg = await loadUserConfig().catch(() => ({} as { approvalMode?: ApprovalMode; osSandbox?: 'auto' | 'strict' | 'off' }));
      const nextController = options.createController
        ? await options.createController(target)
        : await HarnessSessionController.create({
            workspaceDir: target,
            approvalMode: userCfg.approvalMode ?? controller.getMode(),
            osSandbox: userCfg.osSandbox ?? controller.runtime.osSandbox ?? 'auto',
          });
      if (actualPort > 0) {
        nextController.browserManager.addBlockedPort(actualPort);
      }

      const prevController = controller;
      unsubController();
      controller = nextController;
      mcp = buildMcp(controller);
      unsubController = controller.subscribe(broadcastEvent);
      try {
        prevController.close();
      } catch {
        // ignore close errors on previous workspace
      }
      options.onWorkspaceSwitched?.(controller);
      broadcastEvent({
        type: 'workspace_changed',
        workspace: controller.workspace.root,
        workspaceName: basename(controller.workspace.root) || controller.workspace.root,
        mode: controller.getMode(),
      });
      return controller;
    };

    const next = switchQueue.then(run, run);
    switchQueue = next.catch(() => {});
    return next;
  };

  const server = createServer(async (req, res) => {
    try {
      // AH-H7: Reject invalid/rebound Host headers immediately
      if (!isHostAllowed(req.headers.host, allowedHosts)) {
        sendJson(req, res, 403, { error: 'forbidden_host' }, allowedOrigins);
        return;
      }

      // AH-C2: Exact-port origin check (never reflect arbitrary localhost ports)
      const origin = req.headers.origin;
      if (origin && !isOriginAllowed(origin, allowedOrigins)) {
        sendJson(req, res, 403, { error: 'forbidden_origin' }, allowedOrigins);
        return;
      }
      setCors(req, res, allowedOrigins);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      let urlObj: URL;
      try {
        urlObj = new URL(req.url ?? '/', `http://${req.headers.host}`);
      } catch {
        sendJson(req, res, 400, { error: 'invalid_url' }, allowedOrigins);
        return;
      }
      const path = urlObj.pathname;
      const method = req.method ?? 'GET';

      // Token-to-HttpOnly-cookie handshake ONLY on `GET /?token=<authToken>`
      if (method === 'GET' && path === '/' && authToken) {
        const tokenParam = urlObj.searchParams.get('token');
        if (tokenParam !== null) {
          const remoteIp = req.socket.remoteAddress ?? 'unknown';
          if (isAuthRateLimited(remoteIp)) {
            sendJson(req, res, 429, { error: 'too_many_attempts' }, allowedOrigins);
            return;
          }
          if (tokenParam && constantTimeEquals(tokenParam, authToken)) {
            authFailuresByIp.delete(remoteIp);
            res.writeHead(302, {
              location: '/',
              'set-cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Strict; Path=/`,
            });
            res.end();
            return;
          }
          recordAuthFailure(remoteIp);
          sendJson(req, res, 401, { error: 'invalid_token' }, allowedOrigins);
          return;
        }
      }

      // Exchange a token for an HttpOnly session cookie (used by GUI unlock prompt)
      if (method === 'POST' && path === '/api/auth/session') {
        if (!authToken) {
          sendJson(req, res, 200, { ok: true, authRequired: false }, allowedOrigins);
          return;
        }
        const remoteIp = req.socket.remoteAddress ?? 'unknown';
        if (isAuthRateLimited(remoteIp)) {
          sendJson(req, res, 429, { error: 'too_many_attempts' }, allowedOrigins);
          return;
        }
        const body = await readJsonBody(req);
        const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '';
        const submitted = (typeof body.token === 'string' ? body.token.trim() : '') || bearer;
        if (!submitted || !constantTimeEquals(submitted, authToken)) {
          recordAuthFailure(remoteIp);
          sendJson(req, res, 401, { error: 'invalid_token' }, allowedOrigins);
          return;
        }
        authFailuresByIp.delete(remoteIp);
        setCors(req, res, allowedOrigins);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'set-cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Strict; Path=/`,
        });
        res.end(JSON.stringify({ ok: true, authRequired: true }));
        return;
      }

      // Serve static GUI assets (index.html, JS/CSS, PWA manifest, icon, service worker)
      const isApiPath = path === '/api' || path.startsWith('/api/');
      if ((method === 'GET' || method === 'HEAD') && staticRoot && !isApiPath && path !== '/mcp') {
        const served = await tryServeStatic(staticRoot, path, req, res);
        if (served) return;
        if (extname(path.replace(/^\/+/, ''))) {
          sendJson(req, res, 404, { error: 'not_found' }, allowedOrigins);
          return;
        }
      }

      // Health (public; omit workspace path when authToken is enabled and caller is unauthenticated)
      if (method === 'GET' && path === '/api/health') {
        const isAuthed = !authToken || requestAuthorized(req, authToken);
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            ...(isAuthed ? { workspace: controller.workspace.root, runningSessionIds: controller.listRunningSessions() } : {}),
            mode: controller.getMode(),
            policyVersion: controller.grantbound.policy.version(),
            authRequired: Boolean(authToken),
            authenticated: isAuthed,
          },
          allowedOrigins,
        );
        return;
      }

      // Optional Bearer / HttpOnly cookie authentication on all non-health API and MCP endpoints
      if (authToken) {
        const remoteIp = req.socket.remoteAddress ?? 'unknown';
        if (isAuthRateLimited(remoteIp)) {
          sendJson(req, res, 429, { error: 'too_many_attempts' }, allowedOrigins);
          return;
        }
        if (!requestAuthorized(req, authToken)) {
          const presentedCreds = Boolean(
            req.headers.authorization || parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME],
          );
          if (presentedCreds) {
            recordAuthFailure(remoteIp);
          }
          sendJson(req, res, 401, { error: 'unauthorized' }, allowedOrigins);
          return;
        }
      }

      // Wave 3 extended API routes (mounted strictly behind Host/Origin + auth checks)
      if (
        await handleExtendedRoutes({
          req,
          res,
          method,
          path,
          urlObj,
          controller,
          allowedOrigins,
          host,
          port: actualPort,
          authToken,
          readJsonBody,
          sendJson,
          safeDecodeParam,
        })
      ) {
        return;
      }

      // Read-only workspace file browser (excludes .harness, .git, node_modules, symlinks)
      if (method === 'GET' && path === '/api/workspace/files') {
        const dir = urlObj.searchParams.get('dir') ?? '';
        try {
          const listing = await controller.listWorkspaceFiles(dir);
          sendJson(req, res, 200, listing, allowedOrigins);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to list workspace files';
          sendJson(req, res, msg === 'WORKSPACE_INTERNAL_PATH_DENIED' ? 403 : 400, { error: msg }, allowedOrigins);
        }
        return;
      }
      if (method === 'GET' && path === '/api/workspace/file') {
        const filePath = urlObj.searchParams.get('path') ?? '';
        const resolveBasename = urlObj.searchParams.get('resolve') === '1' || urlObj.searchParams.get('resolve') === 'true';
        const allowBinary = urlObj.searchParams.get('allowBinary') === '1' || urlObj.searchParams.get('allowBinary') === 'true';
        try {
          const file = await controller.readWorkspaceFile(filePath, { resolveBasename, allowBinary });
          sendJson(req, res, 200, file, allowedOrigins);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to read file';
          const status = msg === 'WORKSPACE_INTERNAL_PATH_DENIED' ? 403 : msg === 'BINARY_FILE_NOT_SUPPORTED' ? 415 : 400;
          sendJson(req, res, status, { error: msg }, allowedOrigins);
        }
        return;
      }
      if (method === 'GET' && path === '/api/workspace/raw') {
        const filePath = urlObj.searchParams.get('path') ?? '';
        const resolveBasename = urlObj.searchParams.get('resolve') === '1' || urlObj.searchParams.get('resolve') === 'true';
        const forceDownload = urlObj.searchParams.get('download') === '1' || urlObj.searchParams.get('download') === 'true';
        try {
          const rawFile = await controller.readWorkspaceFileRaw(filePath, { resolveBasename });
          const safeFilename = rawFile.name.replace(/["\\\r\n]/g, '_');
          const allowInline = !forceDownload && (rawFile.isSafeInlineImage || rawFile.mimeType.startsWith('audio/'));
          setCors(req, res, allowedOrigins);
          res.writeHead(200, {
            'content-type': rawFile.mimeType,
            'content-length': String(rawFile.data.length),
            'content-disposition': `${allowInline ? 'inline' : 'attachment'}; filename="${safeFilename}"`,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            'cache-control': 'no-store',
          });
          res.end(rawFile.data);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to read file';
          const status = msg === 'WORKSPACE_INTERNAL_PATH_DENIED' ? 403 : msg === 'FILE_TOO_LARGE' ? 413 : 404;
          sendJson(req, res, status, { error: msg }, allowedOrigins);
        }
        return;
      }

      // Chat message file attachments (upload + safe auth-gated download/preview)
      if (method === 'POST' && path === '/api/attachments') {
        try {
          const body = await readJsonBody(req, MAX_ATTACHMENT_BODY_BYTES);
          const name = typeof body.name === 'string' ? body.name : 'attachment.bin';
          const mimeType = typeof body.mimeType === 'string' ? body.mimeType : undefined;
          const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
          const attachment = await controller.uploadAttachment({ name, mimeType, dataBase64 });
          sendJson(req, res, 201, { attachment }, allowedOrigins);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to upload attachment';
          const status = msg.includes('PAYLOAD_TOO_LARGE') || msg.includes('ATTACHMENT_TOO_LARGE') ? 413 : 400;
          sendJson(req, res, status, { error: msg }, allowedOrigins);
        }
        return;
      }
      const attachmentMatch = path.match(/^\/api\/attachments\/([^/]+)$/);
      if (method === 'GET' && attachmentMatch) {
        const attId = safeDecodeParam(attachmentMatch[1]!);
        const loaded = await controller.getAttachment(attId);
        if (!loaded) {
          sendJson(req, res, 404, { error: 'Attachment not found' }, allowedOrigins);
          return;
        }
        const forceDownload = urlObj.searchParams.get('download') === '1' || urlObj.searchParams.get('download') === 'true';
        const safeFilename = loaded.meta.name.replace(/["\\\r\n]/g, '_');
        const allowInline = !forceDownload && (loaded.isSafeInlineImage || loaded.meta.mimeType.startsWith('audio/'));
        setCors(req, res, allowedOrigins);
        res.writeHead(200, {
          'content-type': loaded.meta.mimeType,
          'content-length': String(loaded.data.length),
          'content-disposition': `${allowInline ? 'inline' : 'attachment'}; filename="${safeFilename}"`,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'private, max-age=3600',
        });
        res.end(loaded.data);
        return;
      }

      // Workspace browsing, switching, and new project creation
      if (method === 'GET' && path === '/api/workspace/browse') {
        const rawDir = urlObj.searchParams.get('dir')?.trim() || controller.workspace.root;
        const showHidden = urlObj.searchParams.get('showHidden') === '1';
        const targetDir = resolve(expandHomePath(rawDir));
        if (isSensitiveHostPath(targetDir)) {
          sendJson(req, res, 403, { error: 'Refusing to browse sensitive host directory' }, allowedOrigins);
          return;
        }
        const info = await stat(targetDir).catch(() => undefined);
        if (!info || !info.isDirectory()) {
          sendJson(req, res, 400, { error: `Directory not found: ${targetDir}` }, allowedOrigins);
          return;
        }
        const dirents = await readdir(targetDir, { withFileTypes: true }).catch(err => {
          throw new HttpClientError(400, err instanceof Error ? err.message : `Cannot read directory: ${targetDir}`);
        });
        const filteredDirs = dirents
          .filter(d => d.isDirectory() && (showHidden || !d.name.startsWith('.')) && !isSensitiveHostPath(join(targetDir, d.name)))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
        const entries: Array<{ name: string; path: string; isGitRepo: boolean; hasHarness: boolean }> = [];
        const CONCURRENCY = 32;
        for (let i = 0; i < filteredDirs.length; i += CONCURRENCY) {
          const batch = filteredDirs.slice(i, i + CONCURRENCY);
          const batchEntries = await Promise.all(
            batch.map(async d => {
              const full = join(targetDir, d.name);
              const [isGitRepo, hasHarness] = await Promise.all([
                access(join(full, '.git')).then(() => true, () => false),
                access(join(full, '.harness')).then(() => true, () => false),
              ]);
              return {
                name: d.name,
                path: full,
                isGitRepo,
                hasHarness,
              };
            }),
          );
          entries.push(...batchEntries);
        }
        const parentDir = dirname(targetDir);
        sendJson(
          req,
          res,
          200,
          {
            dir: targetDir,
            parent: parentDir !== targetDir ? parentDir : null,
            home: homedir(),
            entries,
          },
          allowedOrigins,
        );
        return;
      }
      if (method === 'POST' && path === '/api/workspace/switch') {
        const body = await readJsonBody(req);
        const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!rawPath) {
          sendJson(req, res, 400, { error: 'Workspace path is required' }, allowedOrigins);
          return;
        }
        const nextCtrl = await switchWorkspace(rawPath, { create: Boolean(body.create) });
        const settings = await nextCtrl.getSettings();
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            workspace: nextCtrl.workspace.root,
            workspaceName: settings.workspaceName,
            mode: nextCtrl.getMode(),
            recentWorkspaces: settings.recentWorkspaces,
          },
          allowedOrigins,
        );
        return;
      }
      if (method === 'POST' && path === '/api/workspace/create') {
        const body = await readJsonBody(req);
        const initGit = body.initGit !== false;
        let target: string;
        let cleanName: string;
        let parentPath: string;
        if (typeof body.name === 'string' && body.name.trim()) {
          cleanName = validateProjectName(body.name);
          const rawParent =
            typeof body.parentDir === 'string' && body.parentDir.trim()
              ? body.parentDir.trim()
              : dirname(controller.workspace.root);
          parentPath = resolve(expandHomePath(rawParent));
          if (isSensitiveHostPath(parentPath)) {
            sendJson(req, res, 403, { error: 'Refusing to create workspace inside sensitive host directory' }, allowedOrigins);
            return;
          }
          const parentStat = await stat(parentPath).catch(() => undefined);
          if (!parentStat || !parentStat.isDirectory()) {
            sendJson(req, res, 400, { error: `Parent directory does not exist: ${parentPath}` }, allowedOrigins);
            return;
          }
          target = join(parentPath, cleanName);
        } else if (typeof body.path === 'string' && body.path.trim()) {
          target = resolve(expandHomePath(body.path));
          cleanName = validateProjectName(basename(target));
          parentPath = dirname(target);
        } else {
          sendJson(req, res, 400, { error: 'Project name or path is required' }, allowedOrigins);
          return;
        }
        if (isSensitiveHostPath(target)) {
          sendJson(req, res, 403, { error: 'Refusing to create workspace inside sensitive host directory' }, allowedOrigins);
          return;
        }

        // Prevent duplicate folder name (case-insensitive) in the parent directory
        const siblings = await readdir(parentPath).catch(() => [] as string[]);
        const existingSibling = siblings.find(entry => entry.toLowerCase() === cleanName.toLowerCase());
        if (existingSibling || existsSync(target)) {
          sendJson(
            req,
            res,
            409,
            { error: `A project or folder named "${existingSibling ?? cleanName}" already exists in ${parentPath}. Choose a different name or use Open Folder.` },
            allowedOrigins,
          );
          return;
        }

        // Prevent creating a new project with the same name as any existing Studio project (case-insensitive)
        const userCfg = await loadUserConfig().catch(() => ({} as { recentWorkspaces?: string[] }));
        const currentRoot = resolve(controller.workspace.root);
        const knownPaths = [
          currentRoot,
          ...(Array.isArray(userCfg.recentWorkspaces) ? userCfg.recentWorkspaces.map(p => resolve(p)) : []),
        ];
        const seenKnown = new Set<string>();
        for (const knownPath of knownPaths) {
          if (seenKnown.has(knownPath)) continue;
          seenKnown.add(knownPath);
          if (knownPath !== currentRoot && !existsSync(knownPath)) continue;
          const knownName = basename(knownPath);
          if (knownName.toLowerCase() === cleanName.toLowerCase()) {
            sendJson(
              req,
              res,
              409,
              { error: `A project named "${knownName}" already exists (${knownPath}). Choose a unique project name.` },
              allowedOrigins,
            );
            return;
          }
        }

        await mkdir(target, { recursive: true });
        let gitInitialized = false;
        if (initGit) {
          try {
            await execFileAsync('git', ['init'], { cwd: target, timeout: 10_000 });
            gitInitialized = true;
          } catch {
            // git is optional
          }
        }
        const nextCtrl = await switchWorkspace(target, { create: false });
        const settings = await nextCtrl.getSettings();
        sendJson(
          req,
          res,
          201,
          {
            ok: true,
            workspace: nextCtrl.workspace.root,
            workspaceName: settings.workspaceName,
            mode: nextCtrl.getMode(),
            gitInitialized,
            recentWorkspaces: settings.recentWorkspaces,
          },
          allowedOrigins,
        );
        return;
      }

      if ((method === 'POST' && path === '/api/workspace/delete') || (method === 'DELETE' && path === '/api/workspace')) {
        const body = await readJsonBody(req);
        const rawPath =
          typeof body.path === 'string' && body.path.trim()
            ? body.path.trim()
            : (urlObj.searchParams.get('path')?.trim() ?? '');
        if (!rawPath) {
          sendJson(req, res, 400, { error: 'Workspace path is required' }, allowedOrigins);
          return;
        }
        const target = resolve(expandHomePath(rawPath));
        if (isSensitiveHostPath(target)) {
          sendJson(req, res, 403, { error: 'Refusing to modify a sensitive host directory' }, allowedOrigins);
          return;
        }

        const userCfg = await loadUserConfig().catch(() => ({} as { recentWorkspaces?: string[] }));
        const currentRoot = resolve(controller.workspace.root);
        const recentList = Array.isArray(userCfg.recentWorkspaces) ? userCfg.recentWorkspaces.map(p => resolve(p)) : [];
        const isActive = currentRoot === target;
        const projectBaseName = basename(target) || target;

        let switched = false;
        if (isActive) {
          // Find another valid recent workspace to switch to before removing the active project from Studio
          let fallback: string | undefined;
          for (const candidate of recentList) {
            if (candidate === target || isSensitiveHostPath(candidate)) continue;
            const st = await stat(candidate).catch(() => undefined);
            if (st && st.isDirectory()) {
              fallback = candidate;
              break;
            }
          }
          if (!fallback) {
            sendJson(
              req,
              res,
              400,
              { error: 'Open or create another project first before removing the only active project from Studio.' },
              allowedOrigins,
            );
            return;
          }
          await switchWorkspace(fallback, { create: false });
          switched = true;
        }

        // Only remove from Grantbound Studio's project list — never delete project folders from disk
        const recentWorkspaces = await removeRecentWorkspace(target);

        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            removedPath: target,
            deletedPath: target,
            deletedName: projectBaseName,
            deletedFiles: false,
            switched,
            workspace: controller.workspace.root,
            workspaceName: basename(controller.workspace.root) || controller.workspace.root,
            recentWorkspaces,
          },
          allowedOrigins,
        );
        return;
      }

      // Live Grantbound AuthorizedView (supports optional per-chat sessionId)
      if (method === 'GET' && path === '/api/view') {
        const subject = urlObj.searchParams.get('subject') === 'human' ? 'human' : 'coder';
        const goal = urlObj.searchParams.get('goal') ?? undefined;
        const sessionId = urlObj.searchParams.get('sessionId') ?? undefined;
        const view = await controller.getAuthorizedView(subject, goal, sessionId);
        sendJson(req, res, 200, view, allowedOrigins);
        return;
      }

      // Global or per-session SSE stream (capped to prevent connection exhaustion)
      if (method === 'GET' && (path === '/api/events' || /^\/api\/sessions\/[^/]+\/events$/.test(path))) {
        if (sseClients.size >= MAX_SSE_CONNECTIONS) {
          sendJson(req, res, 429, { error: 'too_many_sse_connections' }, allowedOrigins);
          return;
        }
        const filterSessionId = path.startsWith('/api/sessions/') ? safeDecodeParam(path.split('/')[3]!) : undefined;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write(
          `data: ${JSON.stringify({
            type: 'connected',
            workspace: controller.workspace.root,
            mode: controller.getMode(filterSessionId),
            policyVersion: controller.grantbound.policy.version(),
            runningSessionIds: controller.listRunningSessions(),
            subagentRuns: controller.listSubagentRuns(filterSessionId),
          })}\n\n`,
        );
        const client: SseClient = { res, filterSessionId };
        sseClients.add(client);
        const cleanup = () => {
          sseClients.delete(client);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      // Sessions (list, create empty, start message, read detail, rename/change mode, delete, cancel, fork)
      if (method === 'GET' && path === '/api/sessions') {
        sendJson(req, res, 200, { sessions: await controller.listSessions() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/sessions/new') {
        const body = await readJsonBody(req);
        const mode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
        if (mode && !APPROVAL_MODES.includes(mode)) {
          sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
          return;
        }
        const session = await controller.createSession({
          title: typeof body.title === 'string' ? body.title : undefined,
          approvalMode: mode,
        });
        sendJson(req, res, 201, { session }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/sessions') {
        const body = await readJsonBody(req);
        const prompt = String(body.prompt ?? '').trim();
        const attachmentIds = Array.isArray(body.attachmentIds)
          ? body.attachmentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];
        if (!prompt && attachmentIds.length === 0) {
          sendJson(req, res, 400, { error: 'prompt or attachmentIds is required' }, allowedOrigins);
          return;
        }
        const approvalMode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
        if (approvalMode && !APPROVAL_MODES.includes(approvalMode)) {
          sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
          return;
        }
        const rawThinking = typeof body.thinkingLevel === 'string'
          ? body.thinkingLevel
          : typeof body.reasoningEffort === 'string'
            ? body.reasoningEffort
            : undefined;
        let thinkingLevel: ThinkingLevel | undefined;
        if (rawThinking !== undefined && rawThinking.trim() !== '') {
          thinkingLevel = normalizeThinkingLevel(rawThinking);
          if (!thinkingLevel) {
            sendJson(req, res, 400, { error: 'invalid thinkingLevel (expected default, off, low, medium, high, or max)' }, allowedOrigins);
            return;
          }
        }
        const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined;
        const modelName = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const targetSid = typeof body.sessionId === 'string' ? body.sessionId : undefined;
        const allowQueue = body.queue === true;
        if (targetSid && controller.isSessionRunning(targetSid)) {
          if (allowQueue) {
            try {
              const queuedRes = await controller.enqueueMessage({
                sessionId: targetSid,
                prompt,
                attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
                maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
                approvalMode,
                modelId,
                model: modelName,
                thinkingLevel,
              });
              if (!queuedRes.queued) queuedRes.promise.catch(() => {});
              sendJson(
                req,
                res,
                202,
                queuedRes.queued
                  ? { sessionId: queuedRes.sessionId, queued: true, queueItem: queuedRes.queueItem, queue: queuedRes.queue }
                  : { sessionId: queuedRes.sessionId, queued: false },
                allowedOrigins,
              );
            } catch (err) {
              sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'Unable to queue message' }, allowedOrigins);
            }
            return;
          }
          sendJson(req, res, 409, { error: 'This chat is already running. Stop the current response before sending another message.' }, allowedOrigins);
          return;
        }
        const { sessionId, promise } = controller.startMessage({
          sessionId: targetSid,
          prompt,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
          approvalMode,
          modelId,
          model: modelName,
          thinkingLevel,
        });
        // Prevent unhandled rejection when caller streams asynchronously
        promise.catch(() => {});
        sendJson(req, res, 202, { sessionId }, allowedOrigins);
        return;
      }
      const msgMatch = path.match(/^\/api\/sessions\/([^/]+)\/message$/);
      if (method === 'POST' && msgMatch) {
        const body = await readJsonBody(req);
        const prompt = String(body.prompt ?? '').trim();
        const attachmentIds = Array.isArray(body.attachmentIds)
          ? body.attachmentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];
        if (!prompt && attachmentIds.length === 0) {
          sendJson(req, res, 400, { error: 'prompt or attachmentIds is required' }, allowedOrigins);
          return;
        }
        const approvalMode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
        if (approvalMode && !APPROVAL_MODES.includes(approvalMode)) {
          sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
          return;
        }
        const rawThinking = typeof body.thinkingLevel === 'string'
          ? body.thinkingLevel
          : typeof body.reasoningEffort === 'string'
            ? body.reasoningEffort
            : undefined;
        let thinkingLevel: ThinkingLevel | undefined;
        if (rawThinking !== undefined && rawThinking.trim() !== '') {
          thinkingLevel = normalizeThinkingLevel(rawThinking);
          if (!thinkingLevel) {
            sendJson(req, res, 400, { error: 'invalid thinkingLevel (expected default, off, low, medium, high, or max)' }, allowedOrigins);
            return;
          }
        }
        const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined;
        const modelName = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const targetSid = safeDecodeParam(msgMatch[1]!);
        const allowQueue = body.queue === true;
        if (controller.isSessionRunning(targetSid)) {
          if (allowQueue) {
            try {
              const queuedRes = await controller.enqueueMessage({
                sessionId: targetSid,
                prompt,
                attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
                maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
                approvalMode,
                modelId,
                model: modelName,
                thinkingLevel,
              });
              if (!queuedRes.queued) queuedRes.promise.catch(() => {});
              sendJson(
                req,
                res,
                202,
                queuedRes.queued
                  ? { sessionId: queuedRes.sessionId, queued: true, queueItem: queuedRes.queueItem, queue: queuedRes.queue }
                  : { sessionId: queuedRes.sessionId, queued: false },
                allowedOrigins,
              );
            } catch (err) {
              sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'Unable to queue message' }, allowedOrigins);
            }
            return;
          }
          sendJson(req, res, 409, { error: 'This chat is already running. Stop the current response before sending another message.' }, allowedOrigins);
          return;
        }
        const { sessionId, promise } = controller.startMessage({
          sessionId: targetSid,
          prompt,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
          approvalMode,
          modelId,
          model: modelName,
          thinkingLevel,
        });
        promise.catch(() => {});
        sendJson(req, res, 202, { sessionId }, allowedOrigins);
        return;
      }
      const queueSendNowMatch = path.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)\/send-now$/);
      if (method === 'POST' && queueSendNowMatch) {
        const sid = safeDecodeParam(queueSendNowMatch[1]!);
        const qid = safeDecodeParam(queueSendNowMatch[2]!);
        const ok = controller.sendQueuedMessageNow(sid, qid);
        if (!ok) {
          sendJson(req, res, 404, { error: 'Queued message not found' }, allowedOrigins);
          return;
        }
        sendJson(req, res, 202, { sessionId: sid, dispatched: true, queue: controller.listQueuedMessages(sid) }, allowedOrigins);
        return;
      }
      const queueItemMatch = path.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/);
      if (method === 'DELETE' && queueItemMatch) {
        const sid = safeDecodeParam(queueItemMatch[1]!);
        const qid = safeDecodeParam(queueItemMatch[2]!);
        const removed = controller.removeQueuedMessage(sid, qid);
        if (!removed) {
          sendJson(req, res, 404, { error: 'Queued message not found' }, allowedOrigins);
          return;
        }
        sendJson(req, res, 200, { removed: true, queue: controller.listQueuedMessages(sid) }, allowedOrigins);
        return;
      }
      const queueListMatch = path.match(/^\/api\/sessions\/([^/]+)\/queue$/);
      if (queueListMatch) {
        const sid = safeDecodeParam(queueListMatch[1]!);
        if (method === 'GET') {
          sendJson(req, res, 200, { queue: controller.listQueuedMessages(sid) }, allowedOrigins);
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const prompt = String(body.prompt ?? '').trim();
          const attachmentIds = Array.isArray(body.attachmentIds)
            ? body.attachmentIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : [];
          if (!prompt && attachmentIds.length === 0) {
            sendJson(req, res, 400, { error: 'prompt or attachmentIds is required' }, allowedOrigins);
            return;
          }
          const approvalMode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
          if (approvalMode && !APPROVAL_MODES.includes(approvalMode)) {
            sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
            return;
          }
          const rawThinking = typeof body.thinkingLevel === 'string'
            ? body.thinkingLevel
            : typeof body.reasoningEffort === 'string'
              ? body.reasoningEffort
              : undefined;
          let thinkingLevel: ThinkingLevel | undefined;
          if (rawThinking !== undefined && rawThinking.trim() !== '') {
            thinkingLevel = normalizeThinkingLevel(rawThinking);
            if (!thinkingLevel) {
              sendJson(req, res, 400, { error: 'invalid thinkingLevel (expected default, off, low, medium, high, or max)' }, allowedOrigins);
              return;
            }
          }
          const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined;
          const modelName = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
          try {
            const queuedRes = await controller.enqueueMessage({
              sessionId: sid,
              prompt,
              attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
              maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
              approvalMode,
              modelId,
              model: modelName,
              thinkingLevel,
            });
            if (!queuedRes.queued) queuedRes.promise.catch(() => {});
            sendJson(
              req,
              res,
              202,
              queuedRes.queued
                ? { sessionId: queuedRes.sessionId, queued: true, queueItem: queuedRes.queueItem, queue: queuedRes.queue }
                : { sessionId: queuedRes.sessionId, queued: false },
              allowedOrigins,
            );
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'Unable to queue message' }, allowedOrigins);
          }
          return;
        }
      }
      const cancelMatch = path.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        sendJson(req, res, 200, { cancelled: controller.cancelSession(safeDecodeParam(cancelMatch[1]!)) }, allowedOrigins);
        return;
      }
      const forkMatch = path.match(/^\/api\/sessions\/([^/]+)\/fork$/);
      if (method === 'POST' && forkMatch) {
        const sid = safeDecodeParam(forkMatch[1]!);
        const body = await readJsonBody(req);
        if (body.upToMessageIndex !== undefined && body.upToMessageIndex !== null) {
          if (
            typeof body.upToMessageIndex !== 'number'
            || !Number.isInteger(body.upToMessageIndex)
            || body.upToMessageIndex < 0
          ) {
            sendJson(req, res, 400, { error: 'upToMessageIndex must be a non-negative integer' }, allowedOrigins);
            return;
          }
          const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined;
          try {
            sendJson(req, res, 201, await controller.forkSessionAtMessage(sid, body.upToMessageIndex, title), allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'Failed to fork session at message' }, allowedOrigins);
          }
          return;
        }
        sendJson(req, res, 201, await controller.forkSession(sid), allowedOrigins);
        return;
      }
      const sessionItemMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionItemMatch) {
        const sid = safeDecodeParam(sessionItemMatch[1]!);
        if (method === 'GET') {
          sendJson(req, res, 200, await controller.getSessionDetail(sid), allowedOrigins);
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const title = typeof body.title === 'string' ? body.title : undefined;
          const approvalMode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
          if (approvalMode && !APPROVAL_MODES.includes(approvalMode)) {
            sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
            return;
          }
          const session = await controller.updateSession(sid, { title, approvalMode });
          sendJson(req, res, 200, { session, policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
          return;
        }
        if (method === 'DELETE') {
          const deleted = await controller.deleteSession(sid);
          sendJson(req, res, deleted ? 200 : 404, { deleted }, allowedOrigins);
          return;
        }
      }

      // Approvals
      if (method === 'GET' && path === '/api/approvals') {
        sendJson(req, res, 200, { approvals: controller.listPendingApprovals() }, allowedOrigins);
        return;
      }
      const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)$/);
      if (method === 'POST' && approvalMatch) {
        const body = await readJsonBody(req);
        const resolved = await controller.resolveApproval(safeDecodeParam(approvalMatch[1]!), {
          approved: Boolean(body.approved),
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          alwaysAllow: body.alwaysAllow === 'session' || body.alwaysAllow === 'workspace' ? body.alwaysAllow : undefined,
          commandPrefix: typeof body.commandPrefix === 'string' ? body.commandPrefix : undefined,
          pathPrefix: typeof body.pathPrefix === 'string' ? body.pathPrefix : undefined,
        });
        sendJson(req, res, resolved ? 200 : 404, { resolved }, allowedOrigins);
        return;
      }

      // First-class Allowlist Rules CRUD
      if (method === 'GET' && path === '/api/allowlist') {
        sendJson(req, res, 200, { rules: controller.listAllowlistRules(), policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/allowlist') {
        const body = await readJsonBody(req);
        try {
          const rule = await controller.upsertAllowlistRule({
            capabilityId: String(body.capabilityId ?? ''),
            commandPrefix: typeof body.commandPrefix === 'string' ? body.commandPrefix : undefined,
            pathPrefix: typeof body.pathPrefix === 'string' ? body.pathPrefix : undefined,
            scope: body.scope === 'session' ? 'session' : 'workspace',
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          });
          sendJson(req, res, 201, { rule, policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid allowlist rule' }, allowedOrigins);
        }
        return;
      }
      const allowlistItemMatch = path.match(/^\/api\/allowlist\/([^/]+)$/);
      if (allowlistItemMatch) {
        const ruleId = safeDecodeParam(allowlistItemMatch[1]!);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const rule = await controller.upsertAllowlistRule({
              id: ruleId,
              capabilityId: String(body.capabilityId ?? ''),
              commandPrefix: typeof body.commandPrefix === 'string' ? body.commandPrefix : undefined,
              pathPrefix: typeof body.pathPrefix === 'string' ? body.pathPrefix : undefined,
              scope: body.scope === 'session' ? 'session' : 'workspace',
              sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            });
            sendJson(req, res, 200, { rule, policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid allowlist rule' }, allowedOrigins);
          }
          return;
        }
        if (method === 'DELETE') {
          const removed = await controller.deleteAllowlistRule(ruleId);
          sendJson(req, res, removed ? 200 : 404, { removed, policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
          return;
        }
      }

      // Policies & Approval Mode
      if (method === 'GET' && path === '/api/policies') {
        const sessionId = urlObj.searchParams.get('sessionId') ?? undefined;
        sendJson(
          req,
          res,
          200,
          {
            mode: controller.getMode(sessionId),
            policyVersion: controller.grantbound.policy.version(),
            policies: controller.listPolicies(),
            catalog: controller.listPolicyCatalog(),
          },
          allowedOrigins,
        );
        return;
      }
      if (method === 'POST' && path === '/api/policies') {
        const body = await readJsonBody(req);
        try {
          await controller.addPolicy(body.policy as Policy, Boolean(body.persist));
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid policy' }, allowedOrigins);
          return;
        }
        sendJson(req, res, 201, { policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/policies/restore-defaults') {
        const restored = await controller.restoreDefaultPolicies();
        sendJson(
          req,
          res,
          200,
          {
            restored,
            policyVersion: controller.grantbound.policy.version(),
            policies: controller.listPolicies(),
            catalog: controller.listPolicyCatalog(),
          },
          allowedOrigins,
        );
        return;
      }
      if (method === 'POST' && path === '/api/policies/mode') {
        const body = await readJsonBody(req);
        const mode = String(body.mode ?? '') as ApprovalMode;
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
        if (!APPROVAL_MODES.includes(mode)) {
          sendJson(req, res, 400, { error: 'invalid mode' }, allowedOrigins);
          return;
        }
        controller.setMode(mode, sessionId);
        sendJson(req, res, 200, { mode: controller.getMode(sessionId), sessionId, policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
        return;
      }
      const policyRestoreMatch = path.match(/^\/api\/policies\/([^/]+)\/restore$/);
      if (method === 'POST' && policyRestoreMatch) {
        const restored = await controller.restorePolicy(safeDecodeParam(policyRestoreMatch[1]!));
        sendJson(
          req,
          res,
          restored ? 200 : 404,
          restored
            ? { restored: true, policy: restored, policyVersion: controller.grantbound.policy.version() }
            : { restored: false, error: 'policy not found in catalog' },
          allowedOrigins,
        );
        return;
      }
      const policyDelMatch = path.match(/^\/api\/policies\/([^/]+)$/);
      if (method === 'DELETE' && policyDelMatch) {
        try {
          const removed = await controller.removePolicy(safeDecodeParam(policyDelMatch[1]!));
          sendJson(req, res, removed ? 200 : 404, { removed, policyVersion: controller.grantbound.policy.version() }, allowedOrigins);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'forbidden';
          sendJson(req, res, msg.startsWith('SYSTEM_POLICY_PROTECTED') ? 403 : 400, { error: msg }, allowedOrigins);
        }
        return;
      }

      // Connectors (MCP Servers)
      if (method === 'GET' && path === '/api/connectors') {
        sendJson(req, res, 200, { connectors: await controller.listConnectors() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/connectors/reload') {
        sendJson(req, res, 200, { connectors: await controller.reloadConnectors() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/connectors') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const transport = body.transport === 'stdio' || body.transport === 'http'
          ? (body.transport as McpTransportKind)
          : undefined;
        try {
          const connector = await controller.upsertConnector(name, {
            transport,
            url: typeof body.url === 'string' ? body.url : undefined,
            headers: body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
              ? (body.headers as Record<string, string>)
              : undefined,
            command: typeof body.command === 'string' ? body.command : undefined,
            args: Array.isArray(body.args) ? body.args.map(String) : undefined,
            cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            env: body.env && typeof body.env === 'object' && !Array.isArray(body.env)
              ? (body.env as Record<string, string>)
              : undefined,
            oauth: body.oauth && typeof body.oauth === 'object' && !Array.isArray(body.oauth)
              ? (body.oauth as McpOAuthConfig)
              : undefined,
            allow: Array.isArray(body.allow) ? body.allow.map(String) : undefined,
            defaultConfirmation: body.defaultConfirmation as McpServerConfig['defaultConfirmation'],
            enabled: body.enabled !== false,
            description: typeof body.description === 'string' ? body.description : undefined,
          });
          sendJson(req, res, 201, { connector }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid connector' }, allowedOrigins);
        }
        return;
      }
      const connectorTestMatch = path.match(/^\/api\/connectors\/([^/]+)\/test$/);
      if (method === 'POST' && connectorTestMatch) {
        try {
          const connector = await controller.testConnector(safeDecodeParam(connectorTestMatch[1]!));
          sendJson(req, res, 200, { connector }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 404, { error: err instanceof Error ? err.message : 'connector not found' }, allowedOrigins);
        }
        return;
      }
      const connectorItemMatch = path.match(/^\/api\/connectors\/([^/]+)$/);
      if (connectorItemMatch) {
        const name = safeDecodeParam(connectorItemMatch[1]!);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const transport = body.transport === 'stdio' || body.transport === 'http'
            ? (body.transport as McpTransportKind)
            : undefined;
          try {
            const connector = await controller.upsertConnector(name, {
              transport,
              url: typeof body.url === 'string' ? body.url : undefined,
              headers: body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
                ? (body.headers as Record<string, string>)
                : undefined,
              command: typeof body.command === 'string' ? body.command : undefined,
              args: Array.isArray(body.args) ? body.args.map(String) : undefined,
              cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
              env: body.env && typeof body.env === 'object' && !Array.isArray(body.env)
                ? (body.env as Record<string, string>)
                : undefined,
              oauth: body.oauth && typeof body.oauth === 'object' && !Array.isArray(body.oauth)
                ? (body.oauth as McpOAuthConfig)
                : undefined,
              allow: Array.isArray(body.allow) ? body.allow.map(String) : undefined,
              defaultConfirmation: body.defaultConfirmation as McpServerConfig['defaultConfirmation'],
              enabled: body.enabled !== false,
              description: typeof body.description === 'string' ? body.description : undefined,
            });
            sendJson(req, res, 200, { connector }, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid connector' }, allowedOrigins);
          }
          return;
        }
        if (method === 'DELETE') {
          const deleted = await controller.deleteConnector(name);
          sendJson(req, res, deleted ? 200 : 404, { deleted }, allowedOrigins);
          return;
        }
      }

      // Memories & Project Instructions
      if (method === 'GET' && path === '/api/memory') {
        sendJson(req, res, 200, await controller.getMemorySnapshot(), allowedOrigins);
        return;
      }
      if (method === 'PUT' && path === '/api/memory') {
        const body = await readJsonBody(req);
        const snapshot = await controller.updateMemory({
          memory: 'memory' in body ? body.memory : undefined,
          progress: typeof body.progress === 'string' ? body.progress : undefined,
          subject: typeof body.subject === 'string' ? body.subject : undefined,
        });
        sendJson(req, res, 200, snapshot, allowedOrigins);
        return;
      }
      if (method === 'GET' && path === '/api/instructions') {
        sendJson(req, res, 200, await controller.getInstructions(), allowedOrigins);
        return;
      }
      if (method === 'PUT' && path === '/api/instructions') {
        const body = await readJsonBody(req);
        const instructions = await controller.updateInstructions({
          agentsMd: typeof body.agentsMd === 'string' ? body.agentsMd : undefined,
          systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
        });
        sendJson(req, res, 200, instructions, allowedOrigins);
        return;
      }

      // Configured Models CRUD (multi-model profiles selectable per chat message)
      if (method === 'GET' && path === '/api/models') {
        sendJson(req, res, 200, await controller.listConfiguredModels(), allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/models') {
        const body = await readJsonBody(req);
        const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
        if (typeof body.provider !== 'string' || !validProviders.includes(body.provider as ProviderKind)) {
          sendJson(req, res, 400, { error: 'Invalid provider (expected openai, anthropic, claude-cli, or codex-cli)' }, allowedOrigins);
          return;
        }
        const parseOptionalNumberOrNull = (val: unknown): number | null | undefined => {
          if (val === undefined) return undefined;
          if (val === null || val === '') return null;
          const n = typeof val === 'number' ? val : Number(val);
          return Number.isFinite(n) ? n : Number.NaN;
        };
        try {
          const result = await controller.upsertModelProfile({
            id: typeof body.id === 'string' ? body.id : undefined,
            label: typeof body.label === 'string' ? body.label : undefined,
            provider: body.provider as ProviderKind,
            model: typeof body.model === 'string' ? body.model : undefined,
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
            cliPath: typeof body.cliPath === 'string' ? body.cliPath : undefined,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
            apiKeySecret: typeof body.apiKeySecret === 'string' ? body.apiKeySecret : undefined,
            defaultThinking: typeof body.defaultThinking === 'string' ? body.defaultThinking : undefined,
            maxOutputTokens: parseOptionalNumberOrNull(body.maxOutputTokens),
            contextWindow: parseOptionalNumberOrNull(body.contextWindow),
            setDefault: body.setDefault === true,
          });
          sendJson(req, res, 201, result, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid model profile' }, allowedOrigins);
        }
        return;
      }
      const modelDefaultMatch = path.match(/^\/api\/models\/([^/]+)\/default$/);
      if (method === 'POST' && modelDefaultMatch) {
        const id = safeDecodeParam(modelDefaultMatch[1]!);
        try {
          const settings = await controller.setDefaultModelProfile(id);
          sendJson(req, res, 200, settings, allowedOrigins);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'model not found';
          sendJson(req, res, msg.startsWith('MODEL_NOT_FOUND') ? 404 : 400, { error: msg }, allowedOrigins);
        }
        return;
      }
      const modelItemMatch = path.match(/^\/api\/models\/([^/]+)$/);
      if (modelItemMatch) {
        const id = safeDecodeParam(modelItemMatch[1]!);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
          if (typeof body.provider !== 'string' || !validProviders.includes(body.provider as ProviderKind)) {
            sendJson(req, res, 400, { error: 'Invalid provider (expected openai, anthropic, claude-cli, or codex-cli)' }, allowedOrigins);
            return;
          }
          const parseOptionalNumberOrNull = (val: unknown): number | null | undefined => {
            if (val === undefined) return undefined;
            if (val === null || val === '') return null;
            const n = typeof val === 'number' ? val : Number(val);
            return Number.isFinite(n) ? n : Number.NaN;
          };
          try {
            const result = await controller.upsertModelProfile({
              id,
              label: typeof body.label === 'string' ? body.label : undefined,
              provider: body.provider as ProviderKind,
              model: typeof body.model === 'string' ? body.model : undefined,
              baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
              cliPath: typeof body.cliPath === 'string' ? body.cliPath : undefined,
              apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
              apiKeySecret: typeof body.apiKeySecret === 'string' ? body.apiKeySecret : undefined,
              defaultThinking: typeof body.defaultThinking === 'string' ? body.defaultThinking : undefined,
              maxOutputTokens: parseOptionalNumberOrNull(body.maxOutputTokens),
              contextWindow: parseOptionalNumberOrNull(body.contextWindow),
              setDefault: body.setDefault === true,
            });
            sendJson(req, res, 200, result, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid model profile' }, allowedOrigins);
          }
          return;
        }
        if (method === 'DELETE') {
          const result = await controller.deleteModelProfile(id);
          sendJson(req, res, result.removed ? 200 : 404, result, allowedOrigins);
          return;
        }
      }

      // Studio Settings & User Config
      if (method === 'GET' && path === '/api/config') {
        sendJson(req, res, 200, await controller.getSettings(), allowedOrigins);
        return;
      }
      if (method === 'PUT' && path === '/api/config') {
        const body = await readJsonBody(req);
        const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
        const validSandboxes = ['auto', 'strict', 'off'] as const;
        const validThemes = ['dark', 'light'] as const;
        if (body.provider !== undefined && (typeof body.provider !== 'string' || !validProviders.includes(body.provider as ProviderKind))) {
          sendJson(req, res, 400, { error: 'Invalid provider (expected openai, anthropic, claude-cli, or codex-cli)' }, allowedOrigins);
          return;
        }
        if (body.approvalMode !== undefined && (typeof body.approvalMode !== 'string' || !APPROVAL_MODES.includes(body.approvalMode as ApprovalMode))) {
          sendJson(req, res, 400, { error: `Invalid approvalMode (expected ${APPROVAL_MODES.join(', ')})` }, allowedOrigins);
          return;
        }
        if (body.osSandbox !== undefined && (typeof body.osSandbox !== 'string' || !validSandboxes.includes(body.osSandbox as 'auto' | 'strict' | 'off'))) {
          sendJson(req, res, 400, { error: 'Invalid osSandbox (expected auto, strict, or off)' }, allowedOrigins);
          return;
        }
        if (body.theme !== undefined && (typeof body.theme !== 'string' || !validThemes.includes(body.theme as 'dark' | 'light'))) {
          sendJson(req, res, 400, { error: 'Invalid theme (expected dark or light)' }, allowedOrigins);
          return;
        }
        const provider = body.provider as ProviderKind | undefined;
        const voice = body.voice && typeof body.voice === 'object' && !Array.isArray(body.voice)
          ? (body.voice as VoiceConfig)
          : undefined;
        const rlimits = body.rlimits === null
          ? null
          : body.rlimits && typeof body.rlimits === 'object' && !Array.isArray(body.rlimits)
            ? (body.rlimits as SandboxRlimits)
            : undefined;
        const blockedBashPatterns = body.blockedBashPatterns === null
          ? null
          : Array.isArray(body.blockedBashPatterns)
            ? body.blockedBashPatterns.filter((x): x is string => typeof x === 'string')
            : undefined;
        const parseOptionalNumberOrNull = (val: unknown): number | null | undefined => {
          if (val === undefined) return undefined;
          if (val === null || val === '') return null;
          const n = typeof val === 'number' ? val : Number(val);
          return Number.isFinite(n) ? n : Number.NaN;
        };
        try {
          const settings = await controller.updateSettings({
            provider,
            model: typeof body.model === 'string' ? body.model : undefined,
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
            cliPath: typeof body.cliPath === 'string' ? body.cliPath : undefined,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
            defaultModelId: typeof body.defaultModelId === 'string' ? body.defaultModelId : undefined,
            reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
            maxOutputTokens: parseOptionalNumberOrNull(body.maxOutputTokens),
            contextWindow: parseOptionalNumberOrNull(body.contextWindow),
            maxTurns: parseOptionalNumberOrNull(body.maxTurns),
            postEditCommand: typeof body.postEditCommand === 'string' ? body.postEditCommand : undefined,
            verifyOnStopCommand: typeof body.verifyOnStopCommand === 'string' ? body.verifyOnStopCommand : undefined,
            approvalMode: body.approvalMode as ApprovalMode | undefined,
            osSandbox: body.osSandbox as 'auto' | 'strict' | 'off' | undefined,
            theme: body.theme as 'dark' | 'light' | undefined,
            voice,
            tokenBudget: parseOptionalNumberOrNull(body.tokenBudget),
            toolDeferralThreshold: parseOptionalNumberOrNull(body.toolDeferralThreshold),
            maxToolCallsPerTurn: parseOptionalNumberOrNull(body.maxToolCallsPerTurn),
            allowNetwork: typeof body.allowNetwork === 'boolean' ? body.allowNetwork : undefined,
            rlimits,
            blockedBashPatterns,
          });
          sendJson(req, res, 200, settings, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid config' }, allowedOrigins);
        }
        return;
      }
      if (method === 'POST' && path === '/api/config/test') {
        const body = await readJsonBody(req);
        const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
        const provider = typeof body.provider === 'string' && validProviders.includes(body.provider as ProviderKind)
          ? (body.provider as ProviderKind)
          : undefined;
        const result = await controller.testModelConnection({
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
          provider,
          model: typeof body.model === 'string' ? body.model : undefined,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          cliPath: typeof body.cliPath === 'string' ? body.cliPath : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          apiKeySecret: typeof body.apiKeySecret === 'string' ? body.apiKeySecret : undefined,
          thinkingLevel: typeof body.thinkingLevel === 'string' ? body.thinkingLevel : undefined,
        });
        const isClientError = result.errorCode === 'MODEL_NOT_CONFIGURED'
          || result.errorCode === 'UNTRUSTED_BASE_URL_SECRET_BLOCKED'
          || result.errorCode === 'INVALID_BASE_URL';
        sendJson(req, res, result.ok ? 200 : (isClientError ? 400 : 502), result, allowedOrigins);
        return;
      }

      // Local Voice / Speech-to-Text Transcription (always uses persisted server-side voice config)
      if (method === 'POST' && path === '/api/voice/transcribe') {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        let audioBuf: Buffer;
        let mimeType = 'audio/wav';

        if (contentType.includes('application/json')) {
          const body = await readJsonBody(req, MAX_AUDIO_BYTES);
          if ('config' in body && body.config !== undefined) {
            sendJson(req, res, 400, { error: 'override_config_not_allowed' }, allowedOrigins);
            return;
          }
          const b64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
          if (!b64) {
            sendJson(req, res, 400, { error: 'audioBase64 is required' }, allowedOrigins);
            return;
          }
          audioBuf = Buffer.from(b64, 'base64');
          if (typeof body.mimeType === 'string' && body.mimeType.trim()) {
            mimeType = body.mimeType.trim();
          }
        } else {
          audioBuf = await readRawBody(req, MAX_AUDIO_BYTES);
          if (contentType) mimeType = contentType.split(';')[0]!.trim();
        }

        if (audioBuf.length === 0) {
          sendJson(req, res, 400, { error: 'empty audio payload' }, allowedOrigins);
          return;
        }
        try {
          const result = await controller.transcribeAudio(audioBuf, { mimeType });
          sendJson(req, res, 200, result, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 502, { error: err instanceof Error ? err.message : 'Transcription failed' }, allowedOrigins);
        }
        return;
      }

      // 1-Click Local Voice / Speech Model Catalog, Download & Auto-Configure
      if (method === 'GET' && path === '/api/voice/models') {
        sendJson(req, res, 200, await controller.getVoiceModels(), allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/voice/models/install') {
        const body = await readJsonBody(req);
        const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        if (!modelId) {
          sendJson(req, res, 400, { error: 'modelId is required' }, allowedOrigins);
          return;
        }
        try {
          const job = controller.startVoiceModelInstall(modelId, {
            autoConfigure: body.autoConfigure !== false,
          });
          sendJson(req, res, 202, { job }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'Failed to start download' }, allowedOrigins);
        }
        return;
      }
      if (method === 'POST' && path === '/api/voice/models/cancel') {
        sendJson(req, res, 200, { cancelled: controller.cancelVoiceModelInstall() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/voice/models/use') {
        const body = await readJsonBody(req);
        const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        if (!modelId) {
          sendJson(req, res, 400, { error: 'modelId is required' }, allowedOrigins);
          return;
        }
        try {
          const settings = await controller.useVoiceModel(modelId);
          sendJson(req, res, 200, { settings, ...(await controller.getVoiceModels()) }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'Failed to activate voice model' }, allowedOrigins);
        }
        return;
      }
      const voiceModelDelMatch = path.match(/^\/api\/voice\/models\/([^/]+)$/);
      if (method === 'DELETE' && voiceModelDelMatch) {
        const removed = await controller.removeVoiceModel(safeDecodeParam(voiceModelDelMatch[1]!));
        sendJson(req, res, removed ? 200 : 404, { removed, ...(await controller.getVoiceModels()) }, allowedOrigins);
        return;
      }

      // Receipts & Reversal (Undo)
      if (method === 'GET' && path === '/api/receipts/verify') {
        const result = controller.verifyReceipts();
        sendJson(req, res, 200, { ...result, count: controller.listReceipts().length }, allowedOrigins);
        return;
      }
      if (method === 'GET' && path === '/api/receipts/export') {
        const format = (urlObj.searchParams.get('format') ?? 'json').toLowerCase();
        const all = controller.listReceipts();
        if (format === 'csv') {
          const safeCsvCell = (raw: unknown): string => {
            const s = String(raw ?? '');
            const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
            return `"${neutralized.replace(/"/g, '""')}"`;
          };
          const header = ['id', 'createdAt', 'capability', 'operation', 'status', 'actor', 'approvedBy', 'reasonCode', 'eventHash', 'reversibleBy', 'reversedAt'].join(',');
          const rows = all.map(r => [
            safeCsvCell(r.id),
            safeCsvCell(r.createdAt),
            safeCsvCell(r.capability),
            safeCsvCell(r.operation ?? ''),
            safeCsvCell(r.status),
            safeCsvCell(r.actor?.id ?? ''),
            safeCsvCell(r.approvedBy ?? ''),
            safeCsvCell(r.decision?.reasonCode ?? ''),
            safeCsvCell(r.eventHash ?? ''),
            safeCsvCell(r.reversibleBy ?? ''),
            safeCsvCell(r.reversedAt ?? ''),
          ].join(','));
          setCors(req, res, allowedOrigins);
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="grantbound-receipts.csv"',
          });
          res.end([header, ...rows].join('\n'));
          return;
        }
        setCors(req, res, allowedOrigins);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="grantbound-receipts.json"',
        });
        res.end(JSON.stringify({ exportedAt: new Date().toISOString(), count: all.length, receipts: all }, null, 2));
        return;
      }
      if (method === 'GET' && path === '/api/receipts') {
        const filterSessionId = urlObj.searchParams.get('sessionId')?.trim() || undefined;
        const all = filterSessionId
          ? await controller.listReceiptsBySession(filterSessionId)
          : controller.listReceipts();
        const rawLimit = urlObj.searchParams.get('limit');
        const rawOffset = urlObj.searchParams.get('offset');
        if (rawLimit !== null || rawOffset !== null) {
          const limit = Math.max(1, Math.min(1000, Number(rawLimit ?? 200) || 200));
          const offset = Math.max(0, Number(rawOffset ?? 0) || 0);
          // Return latest receipts when paginated while preserving chronological slice order
          const end = Math.max(0, all.length - offset);
          const start = Math.max(0, end - limit);
          sendJson(
            req,
            res,
            200,
            { receipts: all.slice(start, end), total: all.length, hasMore: start > 0 },
            allowedOrigins,
          );
          return;
        }
        sendJson(req, res, 200, { receipts: all, total: all.length }, allowedOrigins);
        return;
      }
      const reverseMatch = path.match(/^\/api\/receipts\/([^/]+)\/reverse$/);
      if (method === 'POST' && reverseMatch) {
        const receiptId = safeDecodeParam(reverseMatch[1]!);
        const body = await readJsonBody(req);
        const force = body.force === true;
        const existingReceipt = await controller.getReceipt(receiptId);
        if (existingReceipt?.reversedAt) {
          sendJson(req, res, 409, {
            error: 'RECEIPT_ALREADY_REVERSED',
            code: 'RECEIPT_ALREADY_REVERSED',
            receipt: existingReceipt,
          }, allowedOrigins);
          return;
        }
        const preflight = await controller.preflightReverseReceipt(receiptId, { force });
        if (
          !preflight.ok
          && (preflight.code === 'CHECKPOINT_EXPIRED' || preflight.code === 'CHECKPOINT_TOO_LARGE')
        ) {
          sendJson(req, res, 410, {
            error: preflight.message ?? preflight.code,
            code: preflight.code,
            preflight,
          }, allowedOrigins);
          return;
        }
        if (
          !preflight.ok
          && !force
          && (preflight.code === 'CHECKPOINT_STALE_CONTENT' || preflight.code === 'CHECKPOINT_GIT_BRANCH_MISMATCH')
        ) {
          sendJson(req, res, 409, {
            error: preflight.message ?? preflight.code,
            code: preflight.code,
            preflight,
          }, allowedOrigins);
          return;
        }
        const receipt = await controller.reverseReceipt(receiptId, { force });
        if (receipt.status !== 'succeeded') {
          const reasonCode = receipt.decision?.reasonCode || 'REVERSE_FAILED';
          const statusCode = reasonCode === 'RECEIPT_ALREADY_REVERSED'
            ? 409
            : reasonCode === 'NOT_AUTHORIZED_TO_REVERSE' || receipt.status === 'denied'
              ? 403
              : 400;
          sendJson(req, res, statusCode, {
            error: reasonCode,
            code: reasonCode,
            receipt,
          }, allowedOrigins);
          return;
        }
        sendJson(req, res, 200, {
          receipt,
          ...(preflight.gitHeadChanged
            ? {
                warning: 'GIT_HEAD_CHANGED',
                gitHeadBefore: preflight.gitHeadBefore,
                gitHeadCurrent: preflight.gitHeadCurrent,
              }
            : {}),
        }, allowedOrigins);
        return;
      }
      const reverseSessionMatch = path.match(/^\/api\/sessions\/([^/]+)\/reverse$/);
      if (method === 'POST' && reverseSessionMatch) {
        const sessionId = safeDecodeParam(reverseSessionMatch[1]!);
        const body = await readJsonBody(req);
        const force = body.force === true;
        const result = await controller.reverseSession(sessionId, { force });
        sendJson(req, res, result.ok ? 200 : 409, result, allowedOrigins);
        return;
      }

      // Resources, Delegations, Subagents, Skills, Views, Actions
      if (method === 'GET' && path === '/api/resources') {
        sendJson(req, res, 200, { resources: controller.listResources() }, allowedOrigins);
        return;
      }
      if (method === 'GET' && path === '/api/delegations') {
        sendJson(req, res, 200, { delegations: controller.listDelegations() }, allowedOrigins);
        return;
      }
      const delDelMatch = path.match(/^\/api\/delegations\/([^/]+)$/);
      if (method === 'DELETE' && delDelMatch) {
        controller.revokeDelegation(safeDecodeParam(delDelMatch[1]!));
        sendJson(req, res, 200, { revoked: true }, allowedOrigins);
        return;
      }
      if (method === 'GET' && path === '/api/subagents') {
        sendJson(req, res, 200, { subagents: await controller.listSubagents() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/subagents') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const promptText = typeof body.promptText === 'string' ? body.promptText : '';
        if (!name || !promptText.trim()) {
          sendJson(req, res, 400, { error: 'name and promptText are required' }, allowedOrigins);
          return;
        }
        const allow = Array.isArray(body.allow)
          ? body.allow.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
          : undefined;
        try {
          const subagent = await controller.createOrUpdateSubagent({
            name,
            promptText,
            allow,
            displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : undefined,
            model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
          });
          sendJson(req, res, 201, { subagent }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid subagent' }, allowedOrigins);
        }
        return;
      }
      const subagentItemMatch = path.match(/^\/api\/subagents\/([^/]+)$/);
      if (subagentItemMatch) {
        const name = safeDecodeParam(subagentItemMatch[1]!);
        if (method === 'GET') {
          try {
            const subagent = await controller.getSubagent(name);
            sendJson(req, res, 200, { subagent }, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 404, { error: err instanceof Error ? err.message : 'subagent not found' }, allowedOrigins);
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const deleted = await controller.deleteSubagent(name);
            sendJson(req, res, deleted ? 200 : 404, { deleted }, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid subagent name' }, allowedOrigins);
          }
          return;
        }
      }
      if (method === 'GET' && path === '/api/subagent-runs') {
        const sessionFilter = urlObj.searchParams.get('sessionId')?.trim() || undefined;
        sendJson(req, res, 200, { runs: controller.listSubagentRuns(sessionFilter) }, allowedOrigins);
        return;
      }
      const subagentRunCancelMatch = path.match(/^\/api\/subagent-runs\/([^/]+)\/cancel$/);
      if (method === 'POST' && subagentRunCancelMatch) {
        const runId = safeDecodeParam(subagentRunCancelMatch[1]!);
        const cancelled = controller.cancelSubagentRun(runId);
        const run = controller.getSubagentRun(runId);
        sendJson(req, res, run ? 200 : 404, { cancelled, ...(run ? { run } : { error: 'subagent run not found' }) }, allowedOrigins);
        return;
      }
      const subagentRunItemMatch = path.match(/^\/api\/subagent-runs\/([^/]+)$/);
      if (method === 'GET' && subagentRunItemMatch) {
        const runId = safeDecodeParam(subagentRunItemMatch[1]!);
        const run = controller.getSubagentRun(runId);
        if (!run) {
          sendJson(req, res, 404, { error: 'subagent run not found' }, allowedOrigins);
          return;
        }
        sendJson(req, res, 200, { run }, allowedOrigins);
        return;
      }
      const skillItemMatch = path.match(/^\/api\/skills\/([^/]+)$/);
      if (skillItemMatch) {
        const name = safeDecodeParam(skillItemMatch[1]!);
        if (method === 'GET') {
          try {
            const skill = await controller.readSkill(name);
            sendJson(req, res, 200, skill, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 404, { error: err instanceof Error ? err.message : 'skill not found' }, allowedOrigins);
          }
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          if (typeof body.content !== 'string') {
            sendJson(req, res, 400, { error: 'content string is required' }, allowedOrigins);
            return;
          }
          try {
            const skill = await controller.saveSkill(name, body.content);
            sendJson(req, res, 200, skill, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid skill' }, allowedOrigins);
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const deleted = await controller.deleteSkill(name);
            sendJson(req, res, deleted ? 200 : 404, { deleted }, allowedOrigins);
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'invalid skill';
            sendJson(req, res, msg.startsWith('SKILL_DELETE_FORBIDDEN') ? 403 : 400, { error: msg }, allowedOrigins);
          }
          return;
        }
      }
      if (method === 'GET' && path === '/api/views') {
        const filterSessionId = urlObj.searchParams.get('sessionId')?.trim() || undefined;
        sendJson(req, res, 200, { views: controller.listViews(filterSessionId) }, allowedOrigins);
        return;
      }
      const viewDelMatch = path.match(/^\/api\/views\/([^/]+)$/);
      if (method === 'DELETE' && viewDelMatch) {
        const dismissed = controller.dismissView(safeDecodeParam(viewDelMatch[1]!));
        sendJson(req, res, dismissed ? 200 : 404, { dismissed }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/actions/prepare') {
        const body = await readJsonBody(req);
        const capability = typeof body.capability === 'string' ? body.capability.trim() : '';
        if (!capability) {
          sendJson(req, res, 400, { error: 'capability is required' }, allowedOrigins);
          return;
        }
        try {
          const prepared = await controller.prepareAction({ capability, input: body.input ?? {} });
          sendJson(req, res, 200, prepared, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'failed to prepare action' }, allowedOrigins);
        }
        return;
      }
      if (method === 'POST' && path === '/api/actions') {
        const body = await readJsonBody(req);
        if (typeof body.actionToken !== 'string' || !body.actionToken.trim()) {
          sendJson(req, res, 400, { error: 'actionToken is required (project /api/view?subject=human first)' }, allowedOrigins);
          return;
        }
        try {
          const out = await controller.executeAction({
            capability: String(body.capability ?? ''),
            input: body.input ?? {},
            actionToken: body.actionToken,
            confirmation: body.confirmation && typeof body.confirmation === 'object' && typeof (body.confirmation as { inputHash?: unknown }).inputHash === 'string'
              ? { inputHash: (body.confirmation as { inputHash: string }).inputHash }
              : undefined,
          });
          const status = out.receipt?.status === 'denied'
            ? 403
            : out.receipt?.status === 'pending'
              ? 409
              : out.receipt?.status === 'failed'
                ? 400
                : 200;
          sendJson(
            req,
            res,
            status,
            status === 200
              ? out
              : {
                  ...out,
                  error: out.receipt?.decision?.reasonCode ?? `Action ${out.receipt?.status ?? 'failed'}`,
                },
            allowedOrigins,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'forbidden';
          sendJson(req, res, msg.startsWith('VIEW_ACTION_FORBIDDEN_CAPABILITY') ? 403 : 400, { error: msg }, allowedOrigins);
        }
        return;
      }

      // Encrypted Secrets (metadata only on GET/POST — never returns plaintext) & Plain Variables
      if (method === 'GET' && path === '/api/secrets') {
        sendJson(req, res, 200, { secrets: controller.listSecrets() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/secrets') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const value = typeof body.value === 'string' ? body.value : '';
        const scope: SecretScope = body.scope === 'global' ? 'global' : 'workspace';
        const allow = Array.isArray(body.allow)
          ? body.allow.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
          : undefined;
        if (!name || !value) {
          sendJson(req, res, 400, { error: 'name and non-empty value are required' }, allowedOrigins);
          return;
        }
        try {
          const secret = await controller.setSecret(name, value, { scope, allow });
          sendJson(req, res, 201, { secret }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid secret' }, allowedOrigins);
        }
        return;
      }
      const secretItemMatch = path.match(/^\/api\/secrets\/([^/]+)$/);
      if (secretItemMatch) {
        const secretName = safeDecodeParam(secretItemMatch[1]!);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const scope: SecretScope = body.scope === 'global' ? 'global' : 'workspace';
          const allow = Array.isArray(body.allow)
            ? body.allow.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
            : [];
          try {
            const secret = await controller.updateSecretTargets(secretName, allow, scope);
            sendJson(req, res, secret ? 200 : 404, secret ? { secret } : { error: 'secret not found' }, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid secret target update' }, allowedOrigins);
          }
          return;
        }
        if (method === 'DELETE') {
          const scope: SecretScope = urlObj.searchParams.get('scope') === 'global' ? 'global' : 'workspace';
          try {
            const deleted = await controller.deleteSecret(secretName, scope);
            sendJson(req, res, deleted ? 200 : 404, { deleted }, allowedOrigins);
          } catch (err) {
            sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid secret name' }, allowedOrigins);
          }
          return;
        }
      }

      if (method === 'GET' && path === '/api/vars') {
        sendJson(req, res, 200, { vars: controller.listVars() }, allowedOrigins);
        return;
      }
      if (method === 'POST' && path === '/api/vars') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const value = typeof body.value === 'string' ? body.value : undefined;
        const scope: SecretScope = body.scope === 'global' ? 'global' : 'workspace';
        if (!name || value === undefined) {
          sendJson(req, res, 400, { error: 'name and value are required' }, allowedOrigins);
          return;
        }
        try {
          await controller.setVar(name, value, scope);
          sendJson(req, res, 201, { ok: true, name, scope }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid variable' }, allowedOrigins);
        }
        return;
      }
      const varDelMatch = path.match(/^\/api\/vars\/([^/]+)$/);
      if (method === 'DELETE' && varDelMatch) {
        const scope: SecretScope = urlObj.searchParams.get('scope') === 'global' ? 'global' : 'workspace';
        try {
          const deleted = await controller.deleteVar(safeDecodeParam(varDelMatch[1]!), scope);
          sendJson(req, res, deleted ? 200 : 404, { deleted }, allowedOrigins);
        } catch (err) {
          sendJson(req, res, 400, { error: err instanceof Error ? err.message : 'invalid variable name' }, allowedOrigins);
        }
        return;
      }

      // Grantbound MCP JSON-RPC endpoint
      if (method === 'POST' && path === '/mcp') {
        const body = await readJsonBody(req);
        const headerSid = req.headers['x-grantbound-session'] ?? req.headers['mcp-session-id'];
        const sid = typeof headerSid === 'string' && headerSid.trim() ? headerSid.trim() : undefined;
        const response = await mcpSessionStorage.run(sid, () => mcp.handle(body as unknown as MCPRequest));
        sendJson(req, res, 200, response, allowedOrigins);
        return;
      }

      sendJson(req, res, 404, { error: 'not_found' }, allowedOrigins);
    } catch (error) {
      if (error instanceof HttpClientError) {
        if (error.status === 413) {
          setCors(req, res, allowedOrigins);
          res.writeHead(413, {
            'content-type': 'application/json; charset=utf-8',
            connection: 'close',
          });
          res.end(JSON.stringify({ error: error.message }), () => {
            req.destroy();
          });
          return;
        }
        sendJson(req, res, error.status, { error: error.message }, allowedOrigins);
        return;
      }
      sendJson(req, res, 500, { error: 'internal_server_error' }, allowedOrigins);
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      clearInterval(heartbeat);
      unsubController();
      rejectListen(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolveListen();
    });
  });
  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;
  if (actualPort > 0) {
    controller.browserManager.addBlockedPort(actualPort);
  }
  const sets = buildAllowedSets(host, actualPort, options.allowedOrigins);
  allowedOrigins = sets.origins;
  allowedHosts = sets.hosts;
  const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const url = `http://${displayHost}:${actualPort}`;

  return {
    server,
    url,
    port: actualPort,
    authToken,
    getController: () => controller,
    switchWorkspace,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        clearInterval(heartbeat);
        unsubController();
        for (const client of sseClients) {
          try {
            client.res.end();
          } catch {
            // ignore broken SSE stream
          }
        }
        sseClients.clear();
        server.close(err => (err ? rejectClose(err) : resolveClose()));
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      }),
  };
}
