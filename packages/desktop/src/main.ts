import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  screen,
  session,
  shell,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import { isSensitiveHostPath, listWorktrees, loadUserConfig, userConfigDir, type ApprovalMode } from '@grantbound/harness-engine';
import {
  HarnessSessionController,
  startHarnessServer,
  type HarnessHttpServer,
} from '@grantbound/harness-server';

const here = dirname(fileURLToPath(import.meta.url));
const RELEASES_API_URL = 'https://api.github.com/repos/Grantbound/agent-harness/releases/latest';
const RELEASES_WEB_URL = 'https://github.com/Grantbound/agent-harness/releases/latest';

interface SavedWindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

function windowStatePath(): string {
  return join(userConfigDir(), 'desktop-window.json');
}

function loadSavedWindowState(): SavedWindowState {
  const defaults: SavedWindowState = { width: 1360, height: 880 };
  try {
    const raw = readFileSync(windowStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<SavedWindowState>;
    const width = typeof parsed.width === 'number' && Number.isFinite(parsed.width) ? Math.max(960, Math.round(parsed.width)) : defaults.width;
    const height = typeof parsed.height === 'number' && Number.isFinite(parsed.height) ? Math.max(640, Math.round(parsed.height)) : defaults.height;
    let x = typeof parsed.x === 'number' && Number.isFinite(parsed.x) ? Math.round(parsed.x) : undefined;
    let y = typeof parsed.y === 'number' && Number.isFinite(parsed.y) ? Math.round(parsed.y) : undefined;
    if (x !== undefined && y !== undefined) {
      const displays = screen.getAllDisplays();
      const visible = displays.some(({ workArea }) =>
        x! < workArea.x + workArea.width - 80
        && x! + width > workArea.x + 80
        && y! < workArea.y + workArea.height - 80
        && y! + height > workArea.y + 80,
      );
      if (!visible) {
        x = undefined;
        y = undefined;
      }
    }
    return { width, height, x, y, isMaximized: Boolean(parsed.isMaximized) };
  } catch {
    return defaults;
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    if (win.isDestroyed()) return;
    const bounds = win.getNormalBounds();
    const state: SavedWindowState = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(960, bounds.width),
      height: Math.max(640, bounds.height),
      isMaximized: win.isMaximized(),
    };
    const file = windowStatePath();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // non-fatal if config dir is unwritable
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Packaged macOS/Linux GUI apps inherit a minimal PATH (e.g. /usr/bin:/bin).
 * Hydrate user login shell PATH and common toolchain directories so local CLIs
 * (claude, codex, git, node, python3, uv, whisper-cli, parakeet-mlx) work reliably.
 */
function hydrateShellPath(): void {
  if (process.platform === 'win32') return;
  const home = homedir();
  const candidates: string[] = [];

  const shellPath = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  const startMarker = '__GB_PATH_START__';
  const endMarker = '__GB_PATH_END__';
  try {
    // Use non-interactive login shell (-lc, never -ilc) to avoid interactive rc side effects
    const rawOut = execFileSync(shellPath, ['-lc', `printf "${startMarker}%s${endMarker}" "$PATH"`], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const startIdx = rawOut.lastIndexOf(startMarker);
    const endIdx = startIdx >= 0 ? rawOut.indexOf(endMarker, startIdx + startMarker.length) : -1;
    const extracted = startIdx >= 0 && endIdx > startIdx
      ? rawOut.slice(startIdx + startMarker.length, endIdx).trim()
      : '';
    if (extracted) {
      candidates.push(...extracted.split(delimiter));
    }
  } catch {
    // Fall back to common paths below if login shell probe fails
  }

  candidates.push(
    ...(process.env.PATH ?? '').split(delimiter),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.bun', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  );

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of candidates) {
    const trimmed = dir.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    merged.push(trimmed);
  }
  if (merged.length > 0) {
    process.env.PATH = merged.join(delimiter);
  }
}

function resolveGuiDir(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, 'gui')] : []),
    resolve(here, '../../gui/dist'),
    resolve(here, '../../../gui/dist'),
  ];
  const found = candidates.find(dir => existsSync(join(dir, 'index.html')));
  if (!found) {
    throw new Error(`Grantbound Studio GUI bundle not found. Searched: ${candidates.join(', ')}`);
  }
  return found;
}

function resolveAppIconPath(): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, 'icon.png')] : []),
    resolve(here, '../build/icon.png'),
    resolve(here, '../../build/icon.png'),
  ];
  return candidates.find(p => existsSync(p));
}

type StudioSystemTheme = 'dark' | 'light';

type StudioShortcut =
  | 'command-palette'
  | 'quick-open-file'
  | 'new-chat'
  | 'toggle-sidebar'
  | 'toggle-terminal'
  | 'toggle-split-view'
  | 'open-inbox';

interface StudioNavigatePayload {
  sessionId?: string;
  tab?: 'chat' | 'inbox' | 'subagents' | 'automations';
}

interface NotificationSpec {
  title: string;
  body: string;
  navigate: StudioNavigatePayload;
}

const ALLOWED_EDITOR_BINS = ['cursor', 'code', 'zed'] as const;
type AllowedEditorBin = (typeof ALLOWED_EDITOR_BINS)[number];

const PREVIEW_FRAME_SOURCES = "'self' http://127.0.0.1:* http://localhost:* http://[::1]:*";

let activeServer: HarnessHttpServer | undefined;
let activeAuthToken: string | undefined;
let currentWorkspace: string | undefined;
let mainWindow: BrowserWindow | undefined;
const openWindows = new Set<BrowserWindow>();
const dialogApprovedWorkspaces = new Set<string>();
let unsubNotifications: (() => void) | undefined;

function activeTargetWindow(sender?: WebContents): BrowserWindow | undefined {
  if (sender) {
    const fromSender = BrowserWindow.fromWebContents(sender);
    if (fromSender && !fromSender.isDestroyed()) return fromSender;
  }
  return BrowserWindow.getFocusedWindow() ?? mainWindow ?? [...openWindows][0];
}

function isTrustedStudioUrl(candidateUrl: string | undefined): boolean {
  if (!candidateUrl || !activeServer) return false;
  try {
    return new URL(candidateUrl).origin === new URL(activeServer.url).origin;
  } catch {
    return false;
  }
}

function isLoopbackPreviewUrl(candidateUrl: string | undefined): boolean {
  if (!candidateUrl) return false;
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      return false;
    }
    const candidatePort = Number(parsed.port || '80');
    if (activeServer && candidatePort === activeServer.port) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isAllowedSubframeUrl(candidateUrl: string | undefined): boolean {
  if (!candidateUrl) return false;
  if (candidateUrl === 'about:blank' || candidateUrl === 'about:srcdoc') return true;
  return isTrustedStudioUrl(candidateUrl) || isLoopbackPreviewUrl(candidateUrl);
}

function enhanceStudioCspForPreviews(csp: string): string {
  const directives = csp
    .split(';')
    .map(part => part.trim())
    .filter(Boolean);
  let foundFrameSrc = false;
  const updated = directives.map(dir => {
    if (/^frame-src(?:\s|$)/i.test(dir)) {
      foundFrameSrc = true;
      const tokens = new Set(
        dir
          .split(/\s+/)
          .slice(1)
          .filter(tok => tok.toLowerCase() !== "'none'"),
      );
      for (const src of PREVIEW_FRAME_SOURCES.split(' ')) {
        tokens.add(src);
      }
      return `frame-src ${[...tokens].join(' ')}`;
    }
    return dir;
  });
  if (!foundFrameSrc) {
    updated.push(`frame-src ${PREVIEW_FRAME_SOURCES}`);
  }
  return updated.join('; ');
}

function allowStudioToFramePreview(
  headers: Record<string, string[]>,
  studioOrigin: string,
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'x-frame-options') {
      continue;
    }
    if (lower === 'content-security-policy') {
      next[key] = values.map(csp =>
        csp
          .split(';')
          .map(part => part.trim())
          .filter(Boolean)
          .map(dir =>
            /^frame-ancestors(?:\s|$)/i.test(dir)
              ? `frame-ancestors ${studioOrigin}`
              : dir,
          )
          .join('; '),
      );
      continue;
    }
    next[key] = values;
  }
  return next;
}

function isSafeExternalUrl(candidateUrl: string): boolean {
  try {
    const parsed = new URL(candidateUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function currentSystemTheme(): StudioSystemTheme {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function sendShortcutToFocusedWindow(shortcut: StudioShortcut): void {
  const target = BrowserWindow.getFocusedWindow() ?? activeTargetWindow();
  if (!target || target.isDestroyed()) return;
  if (!isTrustedStudioUrl(target.webContents.getURL())) return;
  target.webContents.send('studio:shortcut', shortcut);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function truncateText(value: unknown, maxLen = 120): string {
  const str = asNonEmptyString(value);
  if (!str) return '';
  const collapsed = str.replace(/\s+/g, ' ');
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function buildNotificationSpec(event: unknown): NotificationSpec | null {
  const evt = asRecord(event);
  const type = asNonEmptyString(evt?.type);
  if (!evt || !type) return null;

  if (type === 'approval_required') {
    const approval = asRecord(evt.approval);
    const capId = asNonEmptyString(asRecord(approval?.capability)?.id) ?? 'Action';
    const risk = asNonEmptyString(asRecord(approval?.preview)?.risk) ?? 'unknown';
    const subagentName =
      asNonEmptyString(approval?.subagentDisplayName)
      ?? asNonEmptyString(approval?.subagentName)
      ?? asNonEmptyString(evt.subagentDisplayName)
      ?? asNonEmptyString(evt.subagentName)
      ?? asNonEmptyString(asRecord(approval?.input)?.subagentName)
      ?? asNonEmptyString(asRecord(asRecord(approval?.preview)?.input)?.subagentName);
    const sessionId = asNonEmptyString(evt.sessionId);
    const body = subagentName
      ? `[${subagentName}] ${capId} (${risk} risk)`
      : `${capId} (${risk} risk)`;
    return {
      title: 'Grantbound Approval Required',
      body,
      navigate: { sessionId, tab: sessionId ? 'chat' : 'inbox' },
    };
  }

  if (type === 'ask_user_pending') {
    const pending = asRecord(evt.pending) ?? asRecord(evt.question) ?? evt;
    const sessionId = asNonEmptyString(evt.sessionId) ?? asNonEmptyString(pending?.sessionId);
    const questions = Array.isArray(pending?.questions) ? pending.questions : [];
    const firstQuestion = asNonEmptyString(asRecord(questions[0])?.question);
    const promptTitle = asNonEmptyString(pending?.title);
    const detail = truncateText(
      promptTitle && firstQuestion && promptTitle !== firstQuestion
        ? `${promptTitle}: ${firstQuestion}`
        : (promptTitle ?? firstQuestion),
    );
    return {
      title: 'Grantbound needs your input',
      body: detail || 'An agent has a clarifying question for you.',
      navigate: { sessionId, tab: sessionId ? 'chat' : 'inbox' },
    };
  }

  if (type === 'run_finished') {
    const result = asRecord(evt.result);
    const stopReason = asNonEmptyString(result?.stopReason);
    if (stopReason === 'awaiting_approval') return null;
    const errorText = asNonEmptyString(result?.error) ?? asNonEmptyString(evt.error);
    const failed = Boolean(errorText)
      || (stopReason !== undefined && ['error', 'failed', 'loop_circuit_breaker', 'budget_exceeded', 'max_turns'].includes(stopReason));
    const sessionId = asNonEmptyString(evt.sessionId) ?? asNonEmptyString(result?.sessionId);
    const snippet = truncateText(errorText ?? result?.text);
    return {
      title: failed ? 'Task failed' : 'Task completed',
      body: snippet || (failed ? `Run stopped (${stopReason ?? 'error'}).` : 'Grantbound finished your task.'),
      navigate: { sessionId, tab: 'chat' },
    };
  }

  if (type === 'subagent_finished') {
    const run = asRecord(evt.run) ?? evt;
    const name = asNonEmptyString(run?.displayName)
      ?? asNonEmptyString(run?.name)
      ?? asNonEmptyString(evt.subagentName)
      ?? 'Subagent';
    const status = asNonEmptyString(run?.status) ?? asNonEmptyString(evt.status) ?? 'completed';
    const detail = truncateText(run?.error ?? run?.text ?? run?.goal);
    const sessionId = asNonEmptyString(run?.parentSessionId)
      ?? asNonEmptyString(run?.childSessionId)
      ?? asNonEmptyString(evt.sessionId);
    const body = status === 'failed'
      ? `${name} failed${detail ? `: ${detail}` : ''}`
      : `${name} (${status})${detail ? ` — ${detail}` : ''}`;
    return {
      title: 'Subagent finished',
      body,
      navigate: { sessionId, tab: 'subagents' },
    };
  }

  if (type === 'automation_run') {
    const run = asRecord(evt.run) ?? evt;
    const status = asNonEmptyString(run?.status) ?? asNonEmptyString(evt.status);
    if (status !== 'completed' && status !== 'failed' && status !== 'error') {
      return null;
    }
    const failed = status === 'failed' || status === 'error';
    const automationName = asNonEmptyString(asRecord(evt.automation)?.name)
      ?? asNonEmptyString(evt.automationName)
      ?? asNonEmptyString(run?.automationName)
      ?? asNonEmptyString(run?.automationId)
      ?? 'Automation';
    const detail = truncateText(run?.error ?? run?.summary ?? evt.error ?? evt.summary);
    const sessionId = asNonEmptyString(run?.sessionId) ?? asNonEmptyString(evt.sessionId);
    return {
      title: failed ? 'Automation failed' : 'Automation completed',
      body: detail ? `${automationName}: ${detail}` : `${automationName} ${failed ? 'failed' : 'completed'}.`,
      navigate: { sessionId, tab: 'automations' },
    };
  }

  return null;
}

function attachStudioNotifications(controller: HarnessSessionController): void {
  unsubNotifications?.();
  unsubNotifications = controller.subscribe(event => {
    const anyFocused = [...openWindows].some(w => !w.isDestroyed() && w.isFocused());
    if (anyFocused || !Notification.isSupported()) return;
    const spec = buildNotificationSpec(event);
    if (!spec) return;
    const note = new Notification({
      title: spec.title,
      body: spec.body,
    });
    note.on('click', () => {
      const target = activeTargetWindow();
      if (!target || target.isDestroyed()) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      if (isTrustedStudioUrl(target.webContents.getURL())) {
        target.webContents.send('studio:navigate', spec.navigate);
      }
    });
    note.show();
  });
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const normalizedTarget = caseInsensitive ? targetPath.toLowerCase() : targetPath;
  const normalizedRoot = caseInsensitive ? rootPath.toLowerCase() : rootPath;
  const rel = relative(normalizedRoot, normalizedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function resolveAllowedWorkspacePath(rawPath: unknown): Promise<{ canonicalPath: string; isDirectory: boolean }> {
  if (!currentWorkspace) {
    throw new Error('No active workspace');
  }
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('A valid file or folder path is required');
  }
  const trimmed = rawPath.trim();
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(currentWorkspace, trimmed);
  if (!existsSync(candidate)) {
    throw new Error(`Path does not exist: ${trimmed}`);
  }
  const canonicalTarget = await realpath(candidate);

  const allowedRoots: string[] = [];
  try {
    allowedRoots.push(await realpath(currentWorkspace));
  } catch {
    allowedRoots.push(resolve(currentWorkspace));
  }
  try {
    const worktrees = await listWorktrees(currentWorkspace);
    for (const wt of worktrees) {
      if (!wt.path || !existsSync(wt.path)) continue;
      try {
        allowedRoots.push(await realpath(wt.path));
      } catch {
        // skip unreadable worktree root
      }
    }
  } catch {
    // non-git workspaces simply validate against currentWorkspace
  }

  if (!allowedRoots.some(root => isPathWithinRoot(canonicalTarget, root))) {
    throw new Error('Path is outside the active workspace and its worktrees');
  }

  const info = await stat(canonicalTarget);
  return { canonicalPath: canonicalTarget, isDirectory: info.isDirectory() };
}

function tryLaunchEditor(bin: AllowedEditorBin, args: string[]): Promise<boolean> {
  return new Promise(resolvePromise => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };
    const child = execFile(bin, args, { windowsHide: true }, err => {
      finish(!err);
    });
    child.on('error', () => finish(false));
    const timer = setTimeout(() => {
      child.unref();
      finish(true);
    }, 800);
  });
}

function isTrustedReleaseUrl(candidateUrl: string | undefined): boolean {
  if (!candidateUrl) return false;
  try {
    const parsed = new URL(candidateUrl);
    return parsed.protocol === 'https:'
      && parsed.hostname === 'github.com'
      && parsed.pathname.startsWith('/Grantbound/agent-harness/');
  } catch {
    return false;
  }
}

async function seedStudioSessionCookie(serverUrl: string, token: string): Promise<void> {
  await session.defaultSession.cookies.set({
    url: serverUrl,
    name: 'gb_session',
    value: encodeURIComponent(token),
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
  });
}

async function ensureWorkspaceBackend(workspaceDir: string): Promise<string> {
  if (activeServer && activeAuthToken) {
    const ctrl = await activeServer.switchWorkspace(workspaceDir);
    currentWorkspace = ctrl.workspace.root;
    await seedStudioSessionCookie(activeServer.url, activeAuthToken);
    return `${activeServer.url}/`;
  }

  const userCfg = await loadUserConfig();
  const approvalMode: ApprovalMode = userCfg.approvalMode ?? 'ask';
  const authToken = randomBytes(32).toString('hex');
  const controller = await HarnessSessionController.create({
    workspaceDir,
    approvalMode,
    osSandbox: userCfg.osSandbox ?? 'auto',
  });
  attachStudioNotifications(controller);

  const server = await startHarnessServer(controller, {
    host: '127.0.0.1',
    port: 0,
    authToken,
    staticDir: resolveGuiDir(),
    onWorkspaceSwitched: nextCtrl => {
      currentWorkspace = nextCtrl.workspace.root;
      attachStudioNotifications(nextCtrl);
    },
  });

  activeServer = server;
  activeAuthToken = authToken;
  currentWorkspace = controller.workspace.root;
  await seedStudioSessionCookie(server.url, authToken);
  return `${server.url}/`;
}

async function createStudioWindow(initialWorkspace: string, options: { offsetFrom?: BrowserWindow } = {}): Promise<BrowserWindow> {
  const launchUrl = activeServer && activeAuthToken && options.offsetFrom
    ? (await seedStudioSessionCookie(activeServer.url, activeAuthToken), `${activeServer.url}/`)
    : await ensureWorkspaceBackend(initialWorkspace);
  const iconPath = resolveAppIconPath();
  if (iconPath && process.platform === 'darwin') {
    try {
      app.dock?.setIcon(iconPath);
    } catch {
      // ignore if dock icon cannot be overridden
    }
  }

  const saved = loadSavedWindowState();
  const offsetBounds = options.offsetFrom && !options.offsetFrom.isDestroyed() ? options.offsetFrom.getBounds() : undefined;
  const win = new BrowserWindow({
    x: offsetBounds ? offsetBounds.x + 28 : saved.x,
    y: offsetBounds ? offsetBounds.y + 28 : saved.y,
    width: offsetBounds ? offsetBounds.width : saved.width,
    height: offsetBounds ? offsetBounds.height : saved.height,
    minWidth: 960,
    minHeight: 640,
    title: 'Grantbound Studio',
    icon: iconPath,
    backgroundColor: currentSystemTheme() === 'dark' ? '#171513' : '#f8f7f4',
    webPreferences: {
      preload: resolve(here, './preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });

  if (!options.offsetFrom && saved.isMaximized) {
    win.maximize();
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleSaveBounds = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      saveWindowState(win);
    }, 300);
  };
  win.on('resize', scheduleSaveBounds);
  win.on('move', scheduleSaveBounds);
  win.on('maximize', scheduleSaveBounds);
  win.on('unmaximize', scheduleSaveBounds);
  win.on('close', () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveWindowState(win);
  });
  win.on('focus', () => {
    mainWindow = win;
  });

  // Register closed listener BEFORE loadURL so early close/rejection never leaks openWindows
  openWindows.add(win);
  mainWindow = win;
  win.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    openWindows.delete(win);
    if (mainWindow === win) {
      mainWindow = [...openWindows][0];
    }
  });

  // Never allow embedded <webview> attachments
  win.webContents.on('will-attach-webview', event => {
    event.preventDefault();
  });

  // Keep main frame navigation strictly locked to the active local Studio server origin;
  // allow embedded <iframe> subframes only for loopback dev previews and sandboxed srcdoc widgets.
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedStudioUrl(targetUrl)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-frame-navigate', details => {
    if (details.isMainFrame !== false) {
      if (!isTrustedStudioUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    if (!isAllowedSubframeUrl(details.url)) {
      details.preventDefault();
    }
  });

  // Deny new Electron windows; open validated external http(s) links in the OS browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  await win.loadURL(launchUrl);
  return win;
}

async function checkForUpdates(): Promise<void> {
  const target = activeTargetWindow();
  if (!target) return;
  const currentVersion = app.getVersion();
  try {
    const res = await fetch(RELEASES_API_URL, {
      headers: {
        'user-agent': `Grantbound-Studio/${currentVersion}`,
        accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      throw new Error(`GitHub Releases returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as { tag_name?: string; html_url?: string; name?: string };
    const latestTag = (data.tag_name ?? '').trim();
    const releaseUrl = isTrustedReleaseUrl(data.html_url) ? data.html_url! : RELEASES_WEB_URL;
    if (latestTag && compareSemver(latestTag, currentVersion) > 0) {
      const choice = await dialog.showMessageBox(target, {
        type: 'info',
        title: 'Update Available',
        message: `Grantbound Studio ${latestTag} is available`,
        detail: `You are currently running v${currentVersion}. Download the latest release from GitHub.`,
        buttons: ['Download Release', 'Later'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response === 0) {
        void shell.openExternal(releaseUrl);
      }
    } else {
      await dialog.showMessageBox(target, {
        type: 'info',
        title: 'Up to Date',
        message: `Grantbound Studio v${currentVersion} is up to date.`,
        buttons: ['OK'],
      });
    }
  } catch (err) {
    const choice = await dialog.showMessageBox(target, {
      type: 'warning',
      title: 'Update Check Failed',
      message: 'Could not check GitHub Releases for updates.',
      detail: err instanceof Error ? err.message : String(err),
      buttons: ['Open Releases Page', 'Close'],
      defaultId: 1,
      cancelId: 1,
    });
    if (choice.response === 0) {
      void shell.openExternal(RELEASES_WEB_URL);
    }
  }
}

ipcMain.handle('grantbound:pick-directory', async (event, title?: unknown) => {
  const targetWin = activeTargetWindow(event.sender);
  if (!targetWin || !isTrustedStudioUrl(event.senderFrame?.url)) return null;
  const result = await dialog.showOpenDialog(targetWin, {
    title: typeof title === 'string' && title.trim() ? title.trim() : 'Select Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const chosen = await realpath(result.filePaths[0]).catch(() => resolve(result.filePaths[0]!));
  dialogApprovedWorkspaces.add(chosen);
  return result.filePaths[0];
});

ipcMain.handle('grantbound:open-workspace', async event => {
  const targetWin = activeTargetWindow(event.sender);
  if (!targetWin || !isTrustedStudioUrl(event.senderFrame?.url)) return { canceled: true };
  const result = await dialog.showOpenDialog(targetWin, {
    title: 'Select Workspace Directory',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  const target = result.filePaths[0];
  const canonicalTarget = await realpath(target).catch(() => resolve(target));
  if (isSensitiveHostPath(canonicalTarget) || canonicalTarget === '/' || canonicalTarget === resolve(homedir())) {
    throw new Error('Refusing to open sensitive or root host directory as workspace');
  }
  dialogApprovedWorkspaces.add(canonicalTarget);
  if (activeServer) {
    const ctrl = await activeServer.switchWorkspace(canonicalTarget);
    currentWorkspace = ctrl.workspace.root;
    return { canceled: false, workspace: ctrl.workspace.root };
  }
  const launchUrl = await ensureWorkspaceBackend(canonicalTarget);
  await targetWin.loadURL(launchUrl);
  return { canceled: false, workspace: canonicalTarget };
});

ipcMain.handle('grantbound:switch-workspace', async (event, workspaceDir: unknown) => {
  const targetWin = activeTargetWindow(event.sender);
  if (!targetWin || !isTrustedStudioUrl(event.senderFrame?.url)) {
    throw new Error('Unauthorized IPC origin');
  }
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
    throw new Error('Workspace directory is required');
  }
  const target = resolve(workspaceDir);
  if (!existsSync(target)) {
    throw new Error(`Directory does not exist: ${target}`);
  }
  const canonicalTarget = await realpath(target).catch(() => target);
  const homeReal = await realpath(homedir()).catch(() => resolve(homedir()));
  if (
    isSensitiveHostPath(target)
    || isSensitiveHostPath(canonicalTarget)
    || canonicalTarget === '/'
    || canonicalTarget === homeReal
  ) {
    throw new Error('Refusing to open sensitive or root host directory as workspace');
  }
  const cfg = await loadUserConfig().catch(() => ({ recentWorkspaces: [] as string[] }));
  const allowedWorkspaces = new Set<string>(dialogApprovedWorkspaces);
  if (currentWorkspace) {
    allowedWorkspaces.add(await realpath(currentWorkspace).catch(() => resolve(currentWorkspace!)));
  }
  for (const recent of cfg.recentWorkspaces ?? []) {
    if (typeof recent === 'string' && recent.trim()) {
      allowedWorkspaces.add(await realpath(recent).catch(() => resolve(recent)));
    }
  }
  if (!allowedWorkspaces.has(canonicalTarget)) {
    throw new Error('Workspace must be selected via the native folder picker or recent workspaces list');
  }
  if (activeServer) {
    const ctrl = await activeServer.switchWorkspace(canonicalTarget);
    currentWorkspace = ctrl.workspace.root;
    return { workspace: ctrl.workspace.root };
  }
  const launchUrl = await ensureWorkspaceBackend(canonicalTarget);
  await targetWin.loadURL(launchUrl);
  return { workspace: canonicalTarget };
});

ipcMain.handle('studio:get-system-theme', event => {
  const targetWin = activeTargetWindow(event.sender);
  if (!targetWin || !isTrustedStudioUrl(event.senderFrame?.url)) {
    throw new Error('Unauthorized IPC origin');
  }
  return currentSystemTheme();
});

ipcMain.handle('studio:open-in-editor', async (event, pathArg: unknown, optionsArg?: unknown) => {
  const targetWin = activeTargetWindow(event.sender);
  if (!targetWin || !isTrustedStudioUrl(event.senderFrame?.url)) {
    throw new Error('Unauthorized IPC origin');
  }

  let rawPath: unknown = pathArg;
  let optsRecord: Record<string, unknown> | undefined = asRecord(optionsArg);
  if (typeof pathArg === 'object' && pathArg !== null) {
    const obj = pathArg as Record<string, unknown>;
    rawPath = obj.path;
    optsRecord = optsRecord ?? obj;
  }

  const { canonicalPath, isDirectory } = await resolveAllowedWorkspacePath(rawPath);

  const rawLine = optsRecord?.line;
  const rawColumn = optsRecord?.column;
  const line = typeof rawLine === 'number' && Number.isInteger(rawLine) && rawLine > 0 ? rawLine : undefined;
  const column = typeof rawColumn === 'number' && Number.isInteger(rawColumn) && rawColumn > 0 ? rawColumn : undefined;
  const preferredEditor = typeof optsRecord?.editor === 'string'
    && (ALLOWED_EDITOR_BINS as readonly string[]).includes(optsRecord.editor)
    ? (optsRecord.editor as AllowedEditorBin)
    : undefined;

  const candidates: AllowedEditorBin[] = preferredEditor
    ? [preferredEditor, ...ALLOWED_EDITOR_BINS.filter(bin => bin !== preferredEditor)]
    : [...ALLOWED_EDITOR_BINS];

  for (const bin of candidates) {
    let args: string[];
    if (!isDirectory && line !== undefined) {
      const targetWithPos = column !== undefined
        ? `${canonicalPath}:${line}:${column}`
        : `${canonicalPath}:${line}`;
      args = bin === 'zed' ? [targetWithPos] : ['-g', targetWithPos];
    } else {
      args = [canonicalPath];
    }
    if (await tryLaunchEditor(bin, args)) {
      return { ok: true, editor: bin, path: canonicalPath };
    }
  }

  // Never fall back to shell.openPath() which can execute arbitrary scripts/apps via OS file associations
  return {
    ok: false,
    error: 'No supported code editor (cursor, code, zed) found on PATH. Use Reveal in Folder instead.',
    path: canonicalPath,
  };
});

ipcMain.handle('studio:reveal-path', async (event, pathArg: unknown) => {
  const targetWin = activeTargetWindow(event.sender);
  if (!targetWin || !isTrustedStudioUrl(event.senderFrame?.url)) {
    throw new Error('Unauthorized IPC origin');
  }
  const { canonicalPath } = await resolveAllowedWorkspacePath(pathArg);
  shell.showItemInFolder(canonicalPath);
  return { ok: true, path: canonicalPath };
});

async function resolveInitialWorkspace(): Promise<string> {
  if (process.env.GRANTBOUND_WORKSPACE) return process.env.GRANTBOUND_WORKSPACE;
  const cwd = process.cwd();
  const isUnusableRoot =
    !cwd
    || cwd === '/'
    || cwd === homedir()
    || cwd.startsWith('/Applications')
    || cwd.startsWith('/tmp/.mount_')
    || /^[A-Za-z]:\\(Windows|Program Files|Users\\[^\\]+\\AppData\\Local\\Programs)/i.test(cwd);
  if (!isUnusableRoot) {
    return cwd;
  }
  try {
    const cfg = await loadUserConfig();
    for (const recent of cfg.recentWorkspaces ?? []) {
      if (recent && existsSync(recent)) {
        return recent;
      }
    }
  } catch {
    // ignore unreadable config
  }
  const defaultDir = join(homedir(), 'GrantboundWorkspace');
  mkdirSync(defaultDir, { recursive: true });
  return defaultDir;
}

function setupApplicationMenu(initialWorkspace: string): void {
  const isMac = process.platform === 'darwin';
  const openFolderAction = async () => {
    const targetWin = activeTargetWindow();
    if (!targetWin) return;
    try {
      const result = await dialog.showOpenDialog(targetWin, {
        title: 'Select Workspace Directory',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return;
      const target = result.filePaths[0];
      const canonicalTarget = await realpath(target).catch(() => resolve(target));
      if (isSensitiveHostPath(canonicalTarget) || canonicalTarget === '/' || canonicalTarget === resolve(homedir())) {
        throw new Error('Refusing to open sensitive or root host directory as workspace');
      }
      dialogApprovedWorkspaces.add(canonicalTarget);
      if (activeServer) {
        const ctrl = await activeServer.switchWorkspace(canonicalTarget);
        currentWorkspace = ctrl.workspace.root;
      } else {
        const launchUrl = await ensureWorkspaceBackend(canonicalTarget);
        await targetWin.loadURL(launchUrl);
      }
    } catch (err) {
      await dialog.showMessageBox(targetWin, {
        type: 'error',
        title: 'Unable to Open Folder',
        message: err instanceof Error ? err.message : String(err),
      }).catch(() => {});
    }
  };

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about' as const },
            {
              label: 'Check for Updates…',
              click: () => { void checkForUpdates(); },
            },
            { type: 'separator' as const },
            { role: 'hide' as const },
            { role: 'hideOthers' as const },
            { role: 'unhide' as const },
            { type: 'separator' as const },
            { role: 'quit' as const },
          ],
        }]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Chat',
          accelerator: 'CmdOrCtrl+N',
          click: () => { sendShortcutToFocusedWindow('new-chat'); },
        },
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => {
            void createStudioWindow(currentWorkspace ?? initialWorkspace, { offsetFrom: activeTargetWindow() }).catch(err => {
              dialog.showErrorBox('Grantbound Studio', err instanceof Error ? err.message : String(err));
            });
          },
        },
        {
          label: 'Open Folder…',
          accelerator: 'CmdOrCtrl+O',
          click: () => { void openFolderAction(); },
        },
        {
          label: 'Quick Open File…',
          accelerator: 'CmdOrCtrl+P',
          click: () => { sendShortcutToFocusedWindow('quick-open-file'); },
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Command Palette…',
          accelerator: 'CmdOrCtrl+K',
          click: () => { sendShortcutToFocusedWindow('command-palette'); },
        },
        {
          label: 'Open Inbox',
          accelerator: 'CmdOrCtrl+Shift+I',
          click: () => { sendShortcutToFocusedWindow('open-inbox'); },
        },
        { type: 'separator' },
        {
          label: 'Toggle Sidebar',
          accelerator: 'CmdOrCtrl+B',
          click: () => { sendShortcutToFocusedWindow('toggle-sidebar'); },
        },
        {
          label: 'Toggle Terminal',
          accelerator: 'CmdOrCtrl+J',
          click: () => { sendShortcutToFocusedWindow('toggle-terminal'); },
        },
        {
          label: 'Toggle Split View',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => { sendShortcutToFocusedWindow('toggle-split-view'); },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        {
          role: 'toggleDevTools',
          accelerator: isMac ? 'Alt+Command+I' : 'F12',
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        ...(isMac ? [{ role: 'zoom' as const }] : []),
        { role: 'close' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Check for Updates…',
          click: () => { void checkForUpdates(); },
        },
        {
          label: 'Grantbound Documentation',
          click: () => { void shell.openExternal('https://github.com/Grantbound/agent-harness'); },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setupSessionSecurityHandlers(): void {
  // Never leak Studio's httpOnly gb_session cookie to other localhost/127.0.0.1 preview ports
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    if (!isTrustedStudioUrl(details.url) && details.requestHeaders) {
      for (const key of Object.keys(details.requestHeaders)) {
        if (key.toLowerCase() === 'cookie') {
          const filtered = details.requestHeaders[key]
            .split(';')
            .map(part => part.trim())
            .filter(part => part && !part.startsWith('gb_session='))
            .join('; ');
          if (filtered) {
            details.requestHeaders[key] = filtered;
          } else {
            delete details.requestHeaders[key];
          }
        }
      }
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  // Preserve strict Studio CSP while permitting embedded loopback dev previews & sandboxed srcdoc iframes
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders ?? {};
    if (details.resourceType === 'mainFrame' && isTrustedStudioUrl(details.url)) {
      const next: Record<string, string[]> = { ...headers };
      const cspKey = Object.keys(next).find(k => k.toLowerCase() === 'content-security-policy');
      if (cspKey && Array.isArray(next[cspKey]) && next[cspKey].length > 0) {
        next[cspKey] = next[cspKey].map(enhanceStudioCspForPreviews);
      }
      callback({ responseHeaders: next });
      return;
    }

    if (
      details.resourceType === 'subFrame'
      && isLoopbackPreviewUrl(details.url)
      && !isTrustedStudioUrl(details.url)
      && activeServer
    ) {
      const studioOrigin = new URL(activeServer.url).origin;
      callback({ responseHeaders: allowStudioToFramePreview(headers, studioOrigin) });
      return;
    }

    callback({ responseHeaders: headers });
  });

  // Scope audio-only media permission strictly to the trusted Studio origin; never fall back to webContents.getURL() for opaque/sandboxed frames
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (!webContents || permission !== 'media') return false;
    if (!requestingOrigin || requestingOrigin === 'null' || !isTrustedStudioUrl(requestingOrigin)) {
      return false;
    }
    return true;
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (!webContents || permission !== 'media') {
      callback(false);
      return;
    }
    const reqUrl = details?.requestingUrl;
    if (!reqUrl || reqUrl === 'null' || !isTrustedStudioUrl(reqUrl)) {
      callback(false);
      return;
    }
    const mediaTypes = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes;
    const audioOnly = !mediaTypes || (mediaTypes.length > 0 && mediaTypes.every(t => t === 'audio'));
    callback(audioOnly);
  });
}

const handleNativeThemeUpdated = (): void => {
  const theme = currentSystemTheme();
  for (const win of openWindows) {
    if (win.isDestroyed()) continue;
    if (!isTrustedStudioUrl(win.webContents.getURL())) continue;
    win.webContents.send('studio:system-theme-changed', theme);
  }
};

app.whenReady()
  .then(async () => {
    hydrateShellPath();
    const initialWorkspace = await resolveInitialWorkspace();
    dialogApprovedWorkspaces.add(await realpath(initialWorkspace).catch(() => resolve(initialWorkspace)));
    setupApplicationMenu(initialWorkspace);
    setupSessionSecurityHandlers();
    nativeTheme.on('updated', handleNativeThemeUpdated);
    await createStudioWindow(initialWorkspace);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createStudioWindow(currentWorkspace ?? initialWorkspace).catch(err => {
          dialog.showErrorBox('Grantbound Studio', err instanceof Error ? err.message : String(err));
        });
      }
    });
  })
  .catch(err => {
    dialog.showErrorBox('Grantbound Studio Failed to Start', err instanceof Error ? err.message : String(err));
    app.exit(1);
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let isQuitting = false;
app.on('before-quit', event => {
  if (isQuitting) return;
  for (const win of openWindows) {
    saveWindowState(win);
  }
  nativeTheme.removeListener('updated', handleNativeThemeUpdated);
  unsubNotifications?.();
  unsubNotifications = undefined;
  if (activeServer) {
    event.preventDefault();
    isQuitting = true;
    const srv = activeServer;
    activeServer = undefined;
    const ctrl = srv.getController();
    const closeTimeout = new Promise<void>(resolve => setTimeout(resolve, 2000));
    void Promise.race([srv.close().catch(() => {}), closeTimeout])
      .finally(() => {
        try {
          ctrl.close();
        } catch {
          // ignore close errors during shutdown
        }
        app.exit(0);
      });
  }
});
