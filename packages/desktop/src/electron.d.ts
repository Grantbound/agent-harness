// Minimal ambient Electron type declarations so packages/desktop compiles & type-checks
// without requiring the ~100MB Electron binary in headless/CI environments.
declare module 'electron' {
  export interface NavigationEvent {
    preventDefault(): void;
  }
  export interface App {
    name: string;
    isPackaged: boolean;
    dock?: { setIcon(image: string): void };
    getVersion(): string;
    whenReady(): Promise<void>;
    quit(): void;
    exit(exitCode?: number): void;
    on(event: 'before-quit', listener: (event: NavigationEvent) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }
  export interface MenuItemConstructorOptions {
    label?: string;
    role?: string;
    type?: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio';
    accelerator?: string;
    click?: () => void;
    submenu?: MenuItemConstructorOptions[];
  }
  export const Menu: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): unknown;
    setApplicationMenu(menu: unknown): void;
  };
  export interface Rectangle {
    x: number;
    y: number;
    width: number;
    height: number;
  }
  export interface BrowserWindowOptions {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    minWidth?: number;
    minHeight?: number;
    title?: string;
    icon?: string;
    backgroundColor?: string;
    webPreferences?: {
      preload?: string;
      contextIsolation?: boolean;
      nodeIntegration?: boolean;
      sandbox?: boolean;
      webviewTag?: boolean;
    };
  }
  export interface FrameNavigationDetails {
    url: string;
    isMainFrame?: boolean;
    preventDefault(): void;
  }
  export interface WebContents {
    getURL(): string;
    send(channel: string, ...args: unknown[]): void;
    on(event: 'will-navigate', listener: (event: NavigationEvent, url: string) => void): this;
    on(event: 'will-attach-webview', listener: (event: NavigationEvent) => void): this;
    on(event: 'will-frame-navigate', listener: (details: FrameNavigationDetails) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'allow' | 'deny' }): void;
  }
  export class BrowserWindow {
    constructor(options?: BrowserWindowOptions);
    readonly webContents: WebContents;
    loadURL(url: string): Promise<void>;
    getBounds(): Rectangle;
    getNormalBounds(): Rectangle;
    isDestroyed(): boolean;
    isMaximized(): boolean;
    maximize(): void;
    isFocused(): boolean;
    isMinimized(): boolean;
    restore(): void;
    show(): void;
    focus(): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    static getAllWindows(): BrowserWindow[];
    static getFocusedWindow(): BrowserWindow | null;
    static fromWebContents(webContents: WebContents): BrowserWindow | null;
  }
  export const screen: {
    getAllDisplays(): Array<{ workArea: Rectangle }>;
  };
  export interface OpenDialogResult {
    canceled: boolean;
    filePaths: string[];
  }
  export const dialog: {
    showOpenDialog(window: BrowserWindow, options: { properties: string[]; title?: string }): Promise<OpenDialogResult>;
    showMessageBox(
      window: BrowserWindow,
      options: {
        type?: 'none' | 'info' | 'error' | 'question' | 'warning';
        title?: string;
        message: string;
        detail?: string;
        buttons?: string[];
        defaultId?: number;
        cancelId?: number;
      },
    ): Promise<{ response: number }>;
    showErrorBox(title: string, content: string): void;
  };
  export interface IpcMainInvokeEvent {
    sender?: WebContents;
    senderFrame?: { url?: string } | null;
  }
  export const ipcMain: {
    handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown): void;
  };
  export const ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
    removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  };
  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: unknown): void;
  };
  export const shell: {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<string>;
    showItemInFolder(fullPath: string): void;
  };
  export const nativeTheme: {
    readonly shouldUseDarkColors: boolean;
    themeSource: 'system' | 'light' | 'dark';
    on(event: 'updated', listener: () => void): void;
    removeListener(event: 'updated', listener: () => void): void;
  };
  export class Notification {
    constructor(options: { title: string; body: string });
    show(): void;
    on(event: string, listener: () => void): this;
    static isSupported(): boolean;
  }
  export interface CookiesSetDetails {
    url: string;
    name?: string;
    value?: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    expirationDate?: number;
    sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
  }
  export interface OnHeadersReceivedDetails {
    url: string;
    resourceType: string;
    responseHeaders?: Record<string, string[]>;
  }
  export interface HeadersReceivedResponse {
    cancel?: boolean;
    responseHeaders?: Record<string, string[]>;
  }
  export interface OnBeforeSendHeadersDetails {
    url: string;
    resourceType: string;
    requestHeaders: Record<string, string>;
  }
  export interface BeforeSendResponse {
    cancel?: boolean;
    requestHeaders?: Record<string, string>;
  }
  export const session: {
    defaultSession: {
      cookies: {
        set(details: CookiesSetDetails): Promise<void>;
      };
      webRequest: {
        onHeadersReceived(
          listener: (
            details: OnHeadersReceivedDetails,
            callback: (response: HeadersReceivedResponse) => void,
          ) => void,
        ): void;
        onBeforeSendHeaders(
          listener: (
            details: OnBeforeSendHeadersDetails,
            callback: (response: BeforeSendResponse) => void,
          ) => void,
        ): void;
      };
      setPermissionCheckHandler(
        handler: (webContents: { getURL(): string } | null, permission: string, requestingOrigin?: string) => boolean,
      ): void;
      setPermissionRequestHandler(
        handler: (
          webContents: { getURL(): string },
          permission: string,
          callback: (granted: boolean) => void,
          details?: { requestingUrl?: string },
        ) => void,
      ): void;
    };
  };
  export const app: App;
}
