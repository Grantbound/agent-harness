import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, screen, session, shell, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { loadUserConfig, userConfigDir, type ApprovalMode } from '@grantbound/harness-engine';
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
    const rawOut = execFileSync(shellPath, ['-ilc', `printf "${startMarker}%s${endMarker}" "$PATH"`], {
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

let activeServer: HarnessHttpServer | undefined;
let activeAuthToken: string | undefined;
let currentWorkspace: string | undefined;
let mainWindow: BrowserWindow | undefined;
const openWindows = new Set<BrowserWindow>();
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

function isSafeExternalUrl(candidateUrl: string): boolean {
  try {
    const parsed = new URL(candidateUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function attachApprovalNotifications(controller: HarnessSessionController): void {
  unsubNotifications?.();
  unsubNotifications = controller.subscribe(event => {
    const anyFocused = [...openWindows].some(w => !w.isDestroyed() && w.isFocused());
    if (event.type === 'approval_required' && !anyFocused && Notification.isSupported()) {
      const note = new Notification({
        title: 'Grantbound Approval Required',
        body: `${event.approval.capability.id} (${event.approval.preview.risk} risk)`,
      });
      note.on('click', () => {
        const target = activeTargetWindow();
        if (!target) return;
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      });
      note.show();
    }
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
  attachApprovalNotifications(controller);

  const server = await startHarnessServer(controller, {
    host: '127.0.0.1',
    port: 0,
    authToken,
    staticDir: resolveGuiDir(),
    onWorkspaceSwitched: nextCtrl => {
      currentWorkspace = nextCtrl.workspace.root;
      attachApprovalNotifications(nextCtrl);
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
    backgroundColor: '#171513',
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

  // Restrict top-level and subframe navigation strictly to the active local Studio server origin
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedStudioUrl(targetUrl)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-frame-navigate', details => {
    if (!isTrustedStudioUrl(details.url)) {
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
  if (activeServer) {
    const ctrl = await activeServer.switchWorkspace(target);
    currentWorkspace = ctrl.workspace.root;
    return { canceled: false, workspace: ctrl.workspace.root };
  }
  const launchUrl = await ensureWorkspaceBackend(target);
  await targetWin.loadURL(launchUrl);
  return { canceled: false, workspace: target };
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
  if (activeServer) {
    const ctrl = await activeServer.switchWorkspace(target);
    currentWorkspace = ctrl.workspace.root;
    return { workspace: ctrl.workspace.root };
  }
  const launchUrl = await ensureWorkspaceBackend(target);
  await targetWin.loadURL(launchUrl);
  return { workspace: target };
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
      if (activeServer) {
        const ctrl = await activeServer.switchWorkspace(target);
        currentWorkspace = ctrl.workspace.root;
      } else {
        const launchUrl = await ensureWorkspaceBackend(target);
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
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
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

app.whenReady()
  .then(async () => {
    hydrateShellPath();
    const initialWorkspace = await resolveInitialWorkspace();
    setupApplicationMenu(initialWorkspace);
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
      if (!webContents) return false;
      return isTrustedStudioUrl(webContents.getURL()) && permission === 'media';
    });
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      const url = webContents.getURL();
      callback(isTrustedStudioUrl(url) && permission === 'media');
    });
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
