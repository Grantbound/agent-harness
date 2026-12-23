import { contextBridge, ipcRenderer } from 'electron';

export type StudioSystemTheme = 'dark' | 'light';

export type StudioShortcut =
  | 'command-palette'
  | 'quick-open-file'
  | 'new-chat'
  | 'toggle-sidebar'
  | 'toggle-terminal'
  | 'toggle-split-view'
  | 'open-inbox';

export interface StudioNavigatePayload {
  sessionId?: string;
  tab?: 'chat' | 'inbox' | 'subagents' | 'automations';
}

export interface OpenInEditorOptions {
  line?: number;
  column?: number;
  editor?: 'cursor' | 'code' | 'zed';
}

contextBridge.exposeInMainWorld('grantboundDesktop', {
  platform: process.platform,
  openWorkspace: () => ipcRenderer.invoke('grantbound:open-workspace'),
  switchWorkspace: (workspaceDir: string) => ipcRenderer.invoke('grantbound:switch-workspace', workspaceDir),
  pickDirectory: (title?: string) => ipcRenderer.invoke('grantbound:pick-directory', title),
  getSystemTheme: (): Promise<StudioSystemTheme> =>
    ipcRenderer.invoke('studio:get-system-theme') as Promise<StudioSystemTheme>,
  onSystemThemeChanged: (cb: (theme: StudioSystemTheme) => void): (() => void) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event: unknown, theme: unknown) => {
      if (theme === 'dark' || theme === 'light') {
        cb(theme);
      }
    };
    ipcRenderer.on('studio:system-theme-changed', listener);
    return () => {
      ipcRenderer.removeListener('studio:system-theme-changed', listener);
    };
  },
  onShortcut: (cb: (shortcut: StudioShortcut) => void): (() => void) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event: unknown, shortcut: unknown) => {
      if (typeof shortcut === 'string') {
        cb(shortcut as StudioShortcut);
      }
    };
    ipcRenderer.on('studio:shortcut', listener);
    return () => {
      ipcRenderer.removeListener('studio:shortcut', listener);
    };
  },
  onNavigate: (cb: (payload: StudioNavigatePayload) => void): (() => void) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event: unknown, payload: unknown) => {
      if (payload && typeof payload === 'object') {
        cb(payload as StudioNavigatePayload);
      }
    };
    ipcRenderer.on('studio:navigate', listener);
    return () => {
      ipcRenderer.removeListener('studio:navigate', listener);
    };
  },
  openInEditor: (targetPath: string, options?: OpenInEditorOptions) =>
    ipcRenderer.invoke('studio:open-in-editor', targetPath, options),
  revealPath: (targetPath: string) =>
    ipcRenderer.invoke('studio:reveal-path', targetPath),
});
