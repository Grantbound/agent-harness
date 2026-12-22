import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { createMCPServer, type MCPRequest, type Policy } from '@grantbound/core';
import {
  isSensitiveHostPath,
  loadUserConfig,
  removeRecentWorkspace,
  type ApprovalMode,
  type McpServerConfig,
  type ProviderKind,
  type SecretScope,
  type VoiceConfig,
} from '@grantbound/harness-engine';
import { HarnessSessionController, type HarnessStreamEvent } from './controller.js';

const execFileAsync = promisify(execFile);

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_SSE_CONNECTIONS = 32;
const SESSION_COOKIE_NAME = 'gb_session';
const CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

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
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization');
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
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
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
  { mtimeMs: number; raw: Buffer; gzipped?: Buffer; etag: string; mime: string }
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
  if (!fileInfo || !fileInfo.isFile()) {
    // SPA fallback to index.html for client-side routes without file extension
    if (extname(cleanRel)) return false;
    target = resolve(staticRoot, 'index.html');
    fileInfo = await stat(target).catch(() => undefined);
    if (!fileInfo || !fileInfo.isFile()) return false;
  }

  let entry = staticAssetCache.get(target);
  if (!entry || entry.mtimeMs !== fileInfo.mtimeMs) {
    const raw = await readFile(target);
    const ext = extname(target).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    const etag = `"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
    const gzipped = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024 ? gzipSync(raw, { level: 6 }) : undefined;
    entry = { mtimeMs: fileInfo.mtimeMs, raw, gzipped, etag, mime };
    if (staticAssetCache.size > 128) staticAssetCache.clear();
    staticAssetCache.set(target, entry);
  }

  const cacheControl = extname(target) === '.html' || cleanRel === 'sw.js'
    ? 'no-cache'
    : 'public, max-age=31536000, immutable';

  const baseHeaders: Record<string, string> = {
    'etag': entry.etag,
    'cache-control': cacheControl,
    'vary': 'Accept-Encoding',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': CSP_HEADER,
  };

  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, baseHeaders);
    res.end();
    return true;
  }

  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  const useGzip = Boolean(entry.gzipped && /\bgzip\b/i.test(acceptEncoding));
  const body = useGzip ? entry.gzipped! : entry.raw;
  const headers: Record<string, string> = {
    ...baseHeaders,
    'content-type': entry.mime,
    'content-length': String(body.length),
    ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
  };
  res.writeHead(200, headers);
  res.end(body);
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
        return {
          ...clientCtx,
          channel: 'mcp',
          workspace: ctrl.workspace.root,
          ...(sid ? { sessionId: sid } : {}),
        };
      },
    });
  let mcp = buildMcp(controller);

  const sseClients = new Set<SseClient>();
  const broadcastEvent = (event: HarnessStreamEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (client.filterSessionId && 'sessionId' in event && event.sessionId && event.sessionId !== client.filterSessionId) {
        continue;
      }
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(client);
        continue;
      }
      // Drop slow stalled SSE consumer buffers before they exhaust server RAM
      if (client.res.writableNeedDrain && client.res.writableLength > 512 * 1024) {
        continue;
      }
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
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000);
  heartbeat.unref?.();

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

      const urlObj = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const path = urlObj.pathname;
      const method = req.method ?? 'GET';

      // Token-to-HttpOnly-cookie handshake ONLY on `GET /?token=<authToken>`
      if (method === 'GET' && path === '/' && authToken) {
        const tokenParam = urlObj.searchParams.get('token');
        if (tokenParam && constantTimeEquals(tokenParam, authToken)) {
          res.writeHead(302, {
            location: '/',
            'set-cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Strict; Path=/`,
          });
          res.end();
          return;
        }
      }

      // Exchange a token for an HttpOnly session cookie (used by GUI unlock prompt)
      if (method === 'POST' && path === '/api/auth/session') {
        if (!authToken) {
          sendJson(req, res, 200, { ok: true, authRequired: false }, allowedOrigins);
          return;
        }
        const body = await readJsonBody(req);
        const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '';
        const submitted = (typeof body.token === 'string' ? body.token.trim() : '') || bearer;
        if (!submitted || !constantTimeEquals(submitted, authToken)) {
          sendJson(req, res, 401, { error: 'invalid_token' }, allowedOrigins);
          return;
        }
        setCors(req, res, allowedOrigins);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'set-cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Strict; Path=/`,
        });
        res.end(JSON.stringify({ ok: true, authRequired: true }));
        return;
      }

      // Serve static GUI assets (index.html, JS/CSS, PWA manifest, icon, service worker)
      if (method === 'GET' && staticRoot && !path.startsWith('/api/') && path !== '/mcp') {
        const served = await tryServeStatic(staticRoot, path, req, res);
        if (served) return;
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
      if (authToken && !requestAuthorized(req, authToken)) {
        sendJson(req, res, 401, { error: 'unauthorized' }, allowedOrigins);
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
        try {
          const file = await controller.readWorkspaceFile(filePath);
          sendJson(req, res, 200, file, allowedOrigins);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to read file';
          const status = msg === 'WORKSPACE_INTERNAL_PATH_DENIED' ? 403 : msg === 'BINARY_FILE_NOT_SUPPORTED' ? 415 : 400;
          sendJson(req, res, status, { error: msg }, allowedOrigins);
        }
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
        const entries = dirents
          .filter(d => d.isDirectory() && (showHidden || !d.name.startsWith('.')) && !isSensitiveHostPath(join(targetDir, d.name)))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
          .map(d => {
            const full = join(targetDir, d.name);
            return {
              name: d.name,
              path: full,
              isGitRepo: existsSync(join(full, '.git')),
              hasHarness: existsSync(join(full, '.harness')),
            };
          });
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
        if (mode && !['autonomous', 'ask', 'allowlist', 'turbo'].includes(mode)) {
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
        if (!prompt) {
          sendJson(req, res, 400, { error: 'prompt is required' }, allowedOrigins);
          return;
        }
        const approvalMode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
        if (approvalMode && !['autonomous', 'ask', 'allowlist', 'turbo'].includes(approvalMode)) {
          sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
          return;
        }
        const targetSid = typeof body.sessionId === 'string' ? body.sessionId : undefined;
        if (targetSid && controller.isSessionRunning(targetSid)) {
          sendJson(req, res, 409, { error: 'This chat is already running. Stop the current response before sending another message.' }, allowedOrigins);
          return;
        }
        const { sessionId, promise } = controller.startMessage({
          sessionId: targetSid,
          prompt,
          maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
          approvalMode,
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
        if (!prompt) { sendJson(req, res, 400, { error: 'prompt is required' }, allowedOrigins); return; }
        const approvalMode = typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined;
        if (approvalMode && !['autonomous', 'ask', 'allowlist', 'turbo'].includes(approvalMode)) {
          sendJson(req, res, 400, { error: 'invalid approvalMode' }, allowedOrigins);
          return;
        }
        const targetSid = safeDecodeParam(msgMatch[1]!);
        if (controller.isSessionRunning(targetSid)) {
          sendJson(req, res, 409, { error: 'This chat is already running. Stop the current response before sending another message.' }, allowedOrigins);
          return;
        }
        const { sessionId, promise } = controller.startMessage({
          sessionId: targetSid,
          prompt,
          maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
          approvalMode,
        });
        promise.catch(() => {});
        sendJson(req, res, 202, { sessionId }, allowedOrigins);
        return;
      }
      const cancelMatch = path.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        sendJson(req, res, 200, { cancelled: controller.cancelSession(safeDecodeParam(cancelMatch[1]!)) }, allowedOrigins);
        return;
      }
      const forkMatch = path.match(/^\/api\/sessions\/([^/]+)\/fork$/);
      if (method === 'POST' && forkMatch) {
        sendJson(req, res, 201, await controller.forkSession(safeDecodeParam(forkMatch[1]!)), allowedOrigins);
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
          if (approvalMode && !['autonomous', 'ask', 'allowlist', 'turbo'].includes(approvalMode)) {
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
        if (!['autonomous', 'ask', 'allowlist', 'turbo'].includes(mode)) {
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
        try {
          const connector = await controller.upsertConnector(name, {
            url: String(body.url ?? ''),
            headers: body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
              ? (body.headers as Record<string, string>)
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
          try {
            const connector = await controller.upsertConnector(name, {
              url: String(body.url ?? ''),
              headers: body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
                ? (body.headers as Record<string, string>)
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

      // Studio Settings & User Config
      if (method === 'GET' && path === '/api/config') {
        sendJson(req, res, 200, await controller.getSettings(), allowedOrigins);
        return;
      }
      if (method === 'PUT' && path === '/api/config') {
        const body = await readJsonBody(req);
        const validProviders: ProviderKind[] = ['openai', 'anthropic', 'claude-cli', 'codex-cli'];
        const provider = typeof body.provider === 'string' && validProviders.includes(body.provider as ProviderKind)
          ? (body.provider as ProviderKind)
          : undefined;
        const voice = body.voice && typeof body.voice === 'object' && !Array.isArray(body.voice)
          ? (body.voice as VoiceConfig)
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
            reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
            maxOutputTokens: parseOptionalNumberOrNull(body.maxOutputTokens),
            contextWindow: parseOptionalNumberOrNull(body.contextWindow),
            maxTurns: parseOptionalNumberOrNull(body.maxTurns),
            postEditCommand: typeof body.postEditCommand === 'string' ? body.postEditCommand : undefined,
            verifyOnStopCommand: typeof body.verifyOnStopCommand === 'string' ? body.verifyOnStopCommand : undefined,
            approvalMode: typeof body.approvalMode === 'string' ? (body.approvalMode as ApprovalMode) : undefined,
            osSandbox: body.osSandbox === 'auto' || body.osSandbox === 'strict' || body.osSandbox === 'off' ? body.osSandbox : undefined,
            theme: body.theme === 'dark' || body.theme === 'light' ? body.theme : undefined,
            voice,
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
          provider,
          model: typeof body.model === 'string' ? body.model : undefined,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          cliPath: typeof body.cliPath === 'string' ? body.cliPath : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        });
        sendJson(req, res, result.ok ? 200 : (result.errorCode === 'MODEL_NOT_CONFIGURED' ? 400 : 502), result, allowedOrigins);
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
          sendJson(req, res, 200, out, allowedOrigins);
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
        sendJson(req, res, error.status, { error: error.message }, allowedOrigins);
        return;
      }
      sendJson(req, res, 500, { error: 'internal_server_error' }, allowedOrigins);
    }
  });

  await new Promise<void>(resolve => {
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const sets = buildAllowedSets(host, actualPort, options.allowedOrigins);
  allowedOrigins = sets.origins;
  allowedHosts = sets.hosts;
  const url = `http://${host}:${actualPort}`;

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
