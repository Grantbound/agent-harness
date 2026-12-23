import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  RefreshIcon,
  SendIcon,
  ShieldIcon,
  TerminalIcon,
  XIcon,
  ZapIcon,
} from './Icons';

export interface BrowserConsoleLogDto {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | string;
  text: string;
  timestamp: string;
  source?: string;
}

export interface BrowserNetworkLogDto {
  method: string;
  url: string;
  status?: number;
  contentType?: string;
  durationMs?: number;
  ok?: boolean;
  error?: string;
  timestamp: string;
}

export interface BrowserSessionStateDto {
  id: string;
  url: string;
  title: string;
  status: 'idle' | 'active' | 'human_control' | 'closed';
  consoleLogs: BrowserConsoleLogDto[];
  networkLogs: BrowserNetworkLogDto[];
  lastScreenshotBase64?: string;
  lastScreenshotMimeType?: 'image/png' | 'image/svg+xml' | string;
  viewport: { width: number; height: number };
  driver: 'playwright' | 'http-dom';
  scrollY?: number;
  lastStatusCode?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface LocalPreviewTargetDto {
  port: number;
  host: '127.0.0.1' | '::1' | string;
  url: string;
  latencyMs: number;
}

export type PreviewViewportPreset = 'desktop' | 'tablet' | 'mobile';
export type BrowserPreviewMode = 'agent' | 'preview';

export interface BrowserPreviewPaneProps {
  browserState?: BrowserSessionStateDto | null;
  previewTargets: LocalPreviewTargetDto[];
  initialMode?: BrowserPreviewMode;
  mode?: BrowserPreviewMode;
  onModeChange?: (mode: BrowserPreviewMode) => void;
  previewUrl?: string | null;
  onNavigate: (url: string) => Promise<void> | void;
  onScreenshot: () => Promise<void> | void;
  onClickBrowser: (target: string | { x: number; y: number }) => Promise<void> | void;
  onTypeBrowser: (selector: string, text: string) => Promise<void> | void;
  onSetHumanControl: (active: boolean) => Promise<void> | void;
  onRefreshPorts: () => Promise<LocalPreviewTargetDto[] | void> | void;
  onSendErrorsToAgent?: (promptText: string, errors: BrowserConsoleLogDto[]) => void;
  onOpenTerminalTasks?: () => void;
  onClose?: () => void;
  busy?: boolean;
}

function parseLoopbackUrl(raw: string): { port: string; path: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]' && host !== '0.0.0.0') {
      return null;
    }
    if (!parsed.port) return null;
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return {
      port: String(portNum),
      path: `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`,
    };
  } catch {
    return null;
  }
}

function normalizePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function formatLogTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function consoleLevelBadgeClass(level: string): string {
  if (level === 'error') return 'badge danger';
  if (level === 'warn') return 'badge warn';
  if (level === 'info') return 'badge info';
  return 'badge';
}

function networkStatusBadgeClass(status?: number, ok?: boolean, error?: string): string {
  if (error || (status !== undefined && status >= 500)) return 'badge danger';
  if (status !== undefined && status >= 400) return 'badge warn';
  if (status !== undefined && status >= 300) return 'badge info';
  if (ok || (status !== undefined && status >= 200 && status < 300)) return 'badge allow';
  return 'badge';
}

function formatErrorsForAgent(errors: BrowserConsoleLogDto[], pageUrl?: string): string {
  const lines = errors.slice(-20).map((entry, i) => {
    const src = entry.source ? ` (${entry.source})` : '';
    return `${i + 1}. [${entry.level.toUpperCase()}]${src} ${entry.text}`;
  });
  const header = pageUrl
    ? `Please diagnose and fix the following browser console errors captured on ${pageUrl}:`
    : 'Please diagnose and fix the following browser console errors:';
  return `${header}\n\n${lines.join('\n')}`;
}

const VIEWPORT_WIDTHS: Record<PreviewViewportPreset, string> = {
  desktop: '100%',
  tablet: '768px',
  mobile: '390px',
};

export function BrowserPreviewPane({
  browserState,
  previewTargets,
  initialMode = 'agent',
  mode: controlledMode,
  onModeChange,
  previewUrl,
  onNavigate,
  onScreenshot,
  onClickBrowser,
  onTypeBrowser,
  onSetHumanControl,
  onRefreshPorts,
  onSendErrorsToAgent,
  onOpenTerminalTasks,
  onClose,
  busy: externalBusy = false,
}: BrowserPreviewPaneProps) {
  const [internalMode, setInternalMode] = useState<BrowserPreviewMode>(initialMode);
  const activeMode = controlledMode ?? internalMode;

  const setMode = (next: BrowserPreviewMode) => {
    setInternalMode(next);
    onModeChange?.(next);
  };

  // Browser Agent state
  const [urlInput, setUrlInput] = useState(browserState?.url ?? 'http://127.0.0.1:3000');
  const [selectorInput, setSelectorInput] = useState('');
  const [typeTextInput, setTypeTextInput] = useState('');
  const [agentBusy, setAgentBusy] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [hoverCoords, setHoverCoords] = useState<{ x: number; y: number } | null>(null);
  const [clickPulse, setClickPulse] = useState<{ xPct: number; yPct: number; x: number; y: number; ts: number } | null>(null);
  const [logsDrawerOpen, setLogsDrawerOpen] = useState(true);
  const [logsTab, setLogsTab] = useState<'console' | 'network'>('console');
  const [sentErrorsFlash, setSentErrorsFlash] = useState(false);

  // Live Preview state
  const [previewPort, setPreviewPort] = useState<string>(() => {
    if (previewUrl) {
      const parsed = parseLoopbackUrl(previewUrl);
      if (parsed) return parsed.port;
    }
    return previewTargets[0] ? String(previewTargets[0].port) : '';
  });
  const [previewPath, setPreviewPath] = useState<string>(() => {
    if (previewUrl) {
      const parsed = parseLoopbackUrl(previewUrl);
      if (parsed) return parsed.path;
    }
    return '/';
  });
  const [viewportPreset, setViewportPreset] = useState<PreviewViewportPreset>('desktop');
  const [iframeReloadKey, setIframeReloadKey] = useState(0);
  const [refreshingPorts, setRefreshingPorts] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);

  // Sync URL bar when browser state navigates
  useEffect(() => {
    if (browserState?.url) {
      setUrlInput(browserState.url);
    }
  }, [browserState?.url]);

  // Sync incoming previewUrl prop (e.g. from TerminalPane "Open in Preview")
  useEffect(() => {
    if (!previewUrl) return;
    const parsed = parseLoopbackUrl(previewUrl);
    if (parsed) {
      setPreviewPort(parsed.port);
      setPreviewPath(parsed.path);
      setIframeReloadKey(k => k + 1);
    }
  }, [previewUrl]);

  // Auto-select first detected port if none chosen yet
  useEffect(() => {
    if (!previewPort && previewTargets.length > 0) {
      setPreviewPort(String(previewTargets[0]!.port));
    }
  }, [previewPort, previewTargets]);

  const isHumanControl = browserState?.status === 'human_control';
  const isBusy = externalBusy || agentBusy !== null;

  const screenshotSrc = useMemo(() => {
    if (!browserState?.lastScreenshotBase64) return null;
    if (browserState.lastScreenshotBase64.startsWith('data:')) {
      return browserState.lastScreenshotBase64;
    }
    const mime = browserState.lastScreenshotMimeType || 'image/png';
    return `data:${mime};base64,${browserState.lastScreenshotBase64}`;
  }, [browserState?.lastScreenshotBase64, browserState?.lastScreenshotMimeType]);

  const consoleLogs = browserState?.consoleLogs ?? [];
  const networkLogs = browserState?.networkLogs ?? [];
  const consoleErrorLogs = useMemo(
    () => consoleLogs.filter(l => l.level === 'error'),
    [consoleLogs],
  );

  const studioPort = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const raw = window.location.port;
    if (raw) {
      const n = Number(raw);
      return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
    }
    return window.location.protocol === 'https:' ? 443 : 80;
  }, []);

  const validPreviewPort = useMemo(() => {
    const n = Number(previewPort.trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
    if (studioPort !== null && n === studioPort) return null;
    return n;
  }, [previewPort, studioPort]);

  const activeIframeUrl = useMemo(() => {
    if (!validPreviewPort) return null;
    // Use the alternate loopback hostname so the browser never attaches Studio's host-only gb_session cookie
    const studioHost = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '127.0.0.1';
    const isolatedHost = studioHost === '127.0.0.1' ? 'localhost' : '127.0.0.1';
    return `http://${isolatedHost}:${validPreviewPort}${normalizePath(previewPath)}`;
  }, [validPreviewPort, previewPath]);

  const runAgentAction = async (tag: string, fn: () => Promise<void> | void) => {
    setAgentError(null);
    setAgentBusy(tag);
    try {
      await fn();
    } catch (err) {
      setAgentError(err instanceof Error ? err.message : `Browser ${tag} failed`);
    } finally {
      setAgentBusy(null);
    }
  };

  const handleNavigateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = urlInput.trim();
    if (!raw) return;
    const targetUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    setUrlInput(targetUrl);
    void runAgentAction('navigate', () => onNavigate(targetUrl));
  };

  const computeImageCoords = (e: React.MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const vpW = browserState?.viewport?.width || 1280;
    const vpH = browserState?.viewport?.height || 800;
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return {
      x: Math.round(relX * vpW),
      y: Math.round(relY * vpH),
      xPct: relX * 100,
      yPct: relY * 100,
    };
  };

  const handleScreenshotClick = (e: React.MouseEvent<HTMLImageElement>) => {
    if (isBusy) return;
    const coords = computeImageCoords(e);
    if (!coords) return;
    const ts = Date.now();
    setClickPulse({ xPct: coords.xPct, yPct: coords.yPct, x: coords.x, y: coords.y, ts });
    setTimeout(() => {
      setClickPulse(prev => (prev && prev.ts === ts ? null : prev));
    }, 900);
    void runAgentAction('click', () => onClickBrowser({ x: coords.x, y: coords.y }));
  };

  const handleScreenshotMouseMove = (e: React.MouseEvent<HTMLImageElement>) => {
    const coords = computeImageCoords(e);
    if (coords) setHoverCoords({ x: coords.x, y: coords.y });
  };

  const handleSelectorClick = () => {
    const sel = selectorInput.trim();
    if (!sel) return;
    void runAgentAction('click', () => onClickBrowser(sel));
  };

  const handleSelectorTypeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const sel = selectorInput.trim();
    if (!sel) return;
    void runAgentAction('type', () => onTypeBrowser(sel, typeTextInput));
  };

  const handleSendErrors = () => {
    if (!onSendErrorsToAgent) return;
    const targets = consoleErrorLogs.length > 0 ? consoleErrorLogs : consoleLogs.filter(l => l.level === 'warn');
    if (targets.length === 0) return;
    onSendErrorsToAgent(formatErrorsForAgent(targets, browserState?.url), targets);
    setSentErrorsFlash(true);
    setTimeout(() => setSentErrorsFlash(false), 1800);
  };

  const handlePortInputChange = (val: string) => {
    const parsed = parseLoopbackUrl(val);
    if (parsed) {
      setPreviewPort(parsed.port);
      setPreviewPath(parsed.path);
      return;
    }
    setPreviewPort(val.replace(/[^\d]/g, '').slice(0, 5));
  };

  const handleRefreshPorts = async () => {
    setPreviewError(null);
    setRefreshingPorts(true);
    try {
      await onRefreshPorts();
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Failed to scan localhost ports');
    } finally {
      setRefreshingPorts(false);
    }
  };

  const handleOpenExternal = () => {
    if (!activeIframeUrl) return;
    window.open(activeIframeUrl, '_blank', 'noopener,noreferrer');
  };

  return (
    <section
      aria-label="Browser Agent and Live Preview"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg)',
        color: 'var(--text)',
        borderLeft: '1px solid var(--border)',
      }}
    >
      {/* Top Switcher Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '7px 12px',
          background: 'var(--sidebar-bg)',
          borderBottom: '1px solid var(--border-soft)',
          flexShrink: 0,
          flexWrap: 'wrap',
        }}
      >
        <div className="segmented-control" role="tablist" aria-label="Browser or Live Preview">
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'agent'}
            onClick={() => setMode('agent')}
            style={{
              padding: '4px 10px',
              borderRadius: 7,
              border: 'none',
              background: activeMode === 'agent' ? 'var(--surface)' : 'transparent',
              color: activeMode === 'agent' ? 'var(--text)' : 'var(--muted)',
              fontWeight: activeMode === 'agent' ? 600 : 500,
              fontSize: 12,
              cursor: 'pointer',
              boxShadow: activeMode === 'agent' ? 'inset 0 0 0 1px var(--border)' : 'none',
            }}
          >
            Browser Agent
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'preview'}
            onClick={() => setMode('preview')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 10px',
              borderRadius: 7,
              border: 'none',
              background: activeMode === 'preview' ? 'var(--surface)' : 'transparent',
              color: activeMode === 'preview' ? 'var(--text)' : 'var(--muted)',
              fontWeight: activeMode === 'preview' ? 600 : 500,
              fontSize: 12,
              cursor: 'pointer',
              boxShadow: activeMode === 'preview' ? 'inset 0 0 0 1px var(--border)' : 'none',
            }}
          >
            <span>Live Preview (localhost)</span>
            {previewTargets.length > 0 && (
              <span className="pill-count live">{previewTargets.length}</span>
            )}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {activeMode === 'agent' && (
            <>
              <span
                className={browserState?.driver === 'playwright' ? 'badge info' : 'badge'}
                title="Active browser automation driver"
              >
                {browserState?.driver === 'playwright' ? 'Playwright' : 'HTTP-DOM'}
              </span>
              <span
                className="badge warn"
                title="All external browser content is tagged untrusted_external and triggers Grantbound's Priority-50 guardrail."
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                <ShieldIcon size={11} />
                <span className="mono" style={{ fontSize: 10.5 }}>untrusted_external · P50</span>
              </span>
            </>
          )}
          {onClose && (
            <button type="button" className="mini-icon-btn" onClick={onClose} title="Close browser pane" aria-label="Close browser pane">
              <XIcon size={14} />
            </button>
          )}
        </div>
      </div>

      {/* ============================ BROWSER AGENT VIEW ============================ */}
      {activeMode === 'agent' && (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {/* URL & Action Controls */}
          <form
            onSubmit={handleNavigateSubmit}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 12px',
              background: 'var(--surface-alt)',
              borderBottom: '1px solid var(--border-soft)',
              flexShrink: 0,
              flexWrap: 'wrap',
            }}
          >
            <input
              type="text"
              className="mono"
              value={urlInput}
              onChange={e => setUrlInput(e.target.value)}
              placeholder="https://example.com or http://127.0.0.1:3000"
              aria-label="Browser URL"
              style={{
                flex: '1 1 200px',
                minWidth: 0,
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 7,
                padding: '6px 10px',
                fontSize: 12,
                color: 'var(--text)',
                outline: 'none',
              }}
            />
            <button
              type="submit"
              className="btn primary tiny"
              disabled={isBusy || !urlInput.trim()}
              style={{ padding: '6px 11px', fontSize: 12 }}
            >
              {agentBusy === 'navigate' ? 'Loading...' : 'Go'}
            </button>
            <button
              type="button"
              className="btn secondary tiny"
              disabled={isBusy}
              onClick={() => void runAgentAction('screenshot', () => onScreenshot())}
              title="Capture fresh screenshot"
              style={{ padding: '6px 10px', fontSize: 12 }}
            >
              {agentBusy === 'screenshot' ? 'Capturing...' : 'Screenshot'}
            </button>
            <button
              type="button"
              className={isHumanControl ? 'btn primary tiny' : 'btn secondary tiny'}
              disabled={isBusy}
              onClick={() => void runAgentAction('human_control', () => onSetHumanControl(!isHumanControl))}
              title={
                isHumanControl
                  ? 'Resume autonomous browser actions by the agent'
                  : 'Pause agent browser mutations and take manual control'
              }
              style={{
                padding: '6px 10px',
                fontSize: 12,
                borderColor: isHumanControl ? 'var(--warn)' : undefined,
                background: isHumanControl ? 'var(--warn)' : undefined,
                color: isHumanControl ? 'var(--bg)' : undefined,
              }}
            >
              {isHumanControl ? 'Hand Back to Agent' : 'Take Control'}
            </button>
          </form>

          {/* Prominent HUMAN CONTROL Banner */}
          {isHumanControl && (
            <div
              role="status"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '8px 12px',
                background: 'var(--warn-soft)',
                borderBottom: '1px solid var(--warn)',
                color: 'var(--warn)',
                fontSize: 12,
                flexShrink: 0,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span
                  style={{
                    fontWeight: 700,
                    letterSpacing: '0.05em',
                    padding: '2px 7px',
                    borderRadius: 5,
                    background: 'var(--warn)',
                    color: 'var(--bg)',
                    fontSize: 10.5,
                  }}
                >
                  HUMAN CONTROL
                </span>
                <span style={{ color: 'var(--text)' }}>
                  Agent browser mutations are paused. Click the viewport or use selector controls below, then hand control back when ready.
                </span>
              </div>
              <button
                type="button"
                className="btn secondary tiny"
                disabled={isBusy}
                onClick={() => void runAgentAction('human_control', () => onSetHumanControl(false))}
                style={{ padding: '4px 9px', fontSize: 11.5 }}
              >
                Hand Back to Agent
              </button>
            </div>
          )}

          {agentError && (
            <div className="alert-error compact" style={{ margin: '8px 12px 0' }}>
              {agentError}
            </div>
          )}

          {/* Screenshot Viewport with Click-to-Act Overlay */}
          <div
            style={{
              flex: 1,
              minHeight: 160,
              overflow: 'auto',
              background: 'var(--code-bg)',
              padding: 12,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: screenshotSrc ? 'flex-start' : 'center',
              position: 'relative',
            }}
          >
            {screenshotSrc ? (
              <div
                style={{
                  position: 'relative',
                  maxWidth: '100%',
                  border: `1px solid ${isHumanControl ? 'var(--warn)' : 'var(--border)'}`,
                  borderRadius: 8,
                  overflow: 'hidden',
                  boxShadow: 'var(--shadow)',
                  background: 'var(--surface)',
                }}
              >
                {/* Page meta bar */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '5px 10px',
                    background: 'var(--surface)',
                    borderBottom: '1px solid var(--border-soft)',
                    fontSize: 11.5,
                  }}
                >
                  <span
                    style={{
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={browserState?.title || browserState?.url}
                  >
                    {browserState?.title || browserState?.url || 'Untitled Page'}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, color: 'var(--muted)' }}>
                    {browserState?.lastStatusCode && (
                      <span className={networkStatusBadgeClass(browserState.lastStatusCode)}>
                        HTTP {browserState.lastStatusCode}
                      </span>
                    )}
                    <span className="mono" style={{ fontSize: 10.5 }}>
                      {browserState?.viewport.width ?? 1280}×{browserState?.viewport.height ?? 800}
                    </span>
                    {hoverCoords && (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--info)' }}>
                        ({hoverCoords.x}, {hoverCoords.y})
                      </span>
                    )}
                  </div>
                </div>

                {/* Interactive Image Surface */}
                <div style={{ position: 'relative', lineHeight: 0 }}>
                  <img
                    ref={imgRef}
                    src={screenshotSrc}
                    alt={browserState?.title || 'Browser viewport screenshot'}
                    onClick={handleScreenshotClick}
                    onMouseMove={handleScreenshotMouseMove}
                    onMouseLeave={() => setHoverCoords(null)}
                    title="Click anywhere to send a coordinate click to the browser"
                    style={{
                      display: 'block',
                      maxWidth: '100%',
                      height: 'auto',
                      cursor: isBusy ? 'wait' : 'crosshair',
                      userSelect: 'none',
                    }}
                  />
                  {clickPulse && (
                    <div
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        left: `${clickPulse.xPct}%`,
                        top: `${clickPulse.yPct}%`,
                        transform: 'translate(-50%, -50%)',
                        pointerEvents: 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <span
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: '50%',
                          border: '2px solid var(--accent)',
                          background: 'var(--accent-soft)',
                          display: 'block',
                        }}
                      />
                      <span
                        className="mono"
                        style={{
                          fontSize: 10,
                          padding: '1px 5px',
                          borderRadius: 4,
                          background: 'var(--surface)',
                          border: '1px solid var(--accent)',
                          color: 'var(--text)',
                          lineHeight: 1.3,
                        }}
                      >
                        {clickPulse.x},{clickPulse.y}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 10,
                  textAlign: 'center',
                  maxWidth: 420,
                  color: 'var(--muted)',
                  padding: 20,
                }}
              >
                <ZapIcon size={24} />
                <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)' }}>
                  Built-In Browser Agent Viewport
                </div>
                <p style={{ margin: 0, fontSize: 12.5 }}>
                  Enter a URL above and click <strong>Go</strong> to navigate, capture screenshots, click by coordinates or CSS selector, and inspect live console &amp; network telemetry.
                </p>
                {previewTargets.length > 0 && (
                  <div className="chip-row" style={{ justifyContent: 'center' }}>
                    {previewTargets.slice(0, 4).map(t => (
                      <button
                        key={t.port}
                        type="button"
                        className="chip-btn"
                        onClick={() => {
                          setUrlInput(t.url);
                          void runAgentAction('navigate', () => onNavigate(t.url));
                        }}
                      >
                        Open localhost:{t.port}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Quick CSS Selector Click & Type Bar */}
          <form
            onSubmit={handleSelectorTypeSubmit}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '7px 12px',
              background: 'var(--surface)',
              borderTop: '1px solid var(--border)',
              flexShrink: 0,
              flexWrap: 'wrap',
            }}
          >
            <input
              type="text"
              className="mono"
              value={selectorInput}
              onChange={e => setSelectorInput(e.target.value)}
              placeholder="CSS selector (e.g. button.submit, #email)"
              aria-label="CSS selector"
              style={{
                flex: '1 1 150px',
                minWidth: 120,
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 7,
                padding: '5px 9px',
                fontSize: 12,
                color: 'var(--text)',
                outline: 'none',
              }}
            />
            <button
              type="button"
              className="btn secondary tiny"
              disabled={isBusy || !selectorInput.trim()}
              onClick={handleSelectorClick}
              style={{ padding: '5px 9px', fontSize: 11.5 }}
            >
              Click
            </button>
            <input
              type="text"
              value={typeTextInput}
              onChange={e => setTypeTextInput(e.target.value)}
              placeholder="Text to type into selector..."
              aria-label="Text to type"
              style={{
                flex: '1 1 150px',
                minWidth: 120,
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 7,
                padding: '5px 9px',
                fontSize: 12,
                color: 'var(--text)',
                outline: 'none',
              }}
            />
            <button
              type="submit"
              className="btn primary tiny"
              disabled={isBusy || !selectorInput.trim()}
              style={{ padding: '5px 10px', fontSize: 11.5 }}
            >
              <SendIcon size={12} />
              <span>Send</span>
            </button>
          </form>

          {/* Collapsible Bottom Drawer: Console Logs & Network Logs */}
          <div
            style={{
              borderTop: '1px solid var(--border)',
              background: 'var(--sidebar-bg)',
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '5px 10px',
                borderBottom: logsDrawerOpen ? '1px solid var(--border-soft)' : 'none',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="mini-icon-btn"
                  onClick={() => setLogsDrawerOpen(prev => !prev)}
                  aria-expanded={logsDrawerOpen}
                  title={logsDrawerOpen ? 'Collapse telemetry drawer' : 'Expand telemetry drawer'}
                >
                  {logsDrawerOpen ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
                </button>
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => {
                    setLogsTab('console');
                    setLogsDrawerOpen(true);
                  }}
                  style={{
                    padding: '3px 8px',
                    fontSize: 11.5,
                    background: logsTab === 'console' && logsDrawerOpen ? 'var(--accent-soft)' : 'transparent',
                    color: logsTab === 'console' && logsDrawerOpen ? 'var(--text)' : 'var(--muted)',
                  }}
                >
                  <span>Console Logs</span>
                  <span className="pill-count">{consoleLogs.length}</span>
                  {consoleErrorLogs.length > 0 && (
                    <span className="badge danger" style={{ padding: '0 5px', fontSize: 10 }}>
                      {consoleErrorLogs.length} err
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => {
                    setLogsTab('network');
                    setLogsDrawerOpen(true);
                  }}
                  style={{
                    padding: '3px 8px',
                    fontSize: 11.5,
                    background: logsTab === 'network' && logsDrawerOpen ? 'var(--accent-soft)' : 'transparent',
                    color: logsTab === 'network' && logsDrawerOpen ? 'var(--text)' : 'var(--muted)',
                  }}
                >
                  <span>Network Logs</span>
                  <span className="pill-count">{networkLogs.length}</span>
                </button>
              </div>

              {onSendErrorsToAgent && (
                <button
                  type="button"
                  className="btn danger-outline tiny"
                  disabled={consoleErrorLogs.length === 0 && !consoleLogs.some(l => l.level === 'warn')}
                  onClick={handleSendErrors}
                  title="Send captured console errors to the active chat agent for debugging"
                  style={{ padding: '3px 9px', fontSize: 11 }}
                >
                  <SendIcon size={11} />
                  <span>{sentErrorsFlash ? 'Sent to agent!' : 'Send errors to agent'}</span>
                </button>
              )}
            </div>

            {logsDrawerOpen && (
              <div
                style={{
                  maxHeight: 180,
                  overflowY: 'auto',
                  background: 'var(--code-bg)',
                  padding: '6px 10px',
                  fontSize: 11.5,
                }}
              >
                {logsTab === 'console' ? (
                  consoleLogs.length === 0 ? (
                    <div style={{ color: 'var(--muted)', padding: '8px 2px' }}>
                      No console output recorded for this session.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {consoleLogs.map((entry, idx) => (
                        <div
                          key={`${entry.timestamp}-${idx}`}
                          className="mono"
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 8,
                            padding: '3px 6px',
                            borderRadius: 5,
                            background:
                              entry.level === 'error'
                                ? 'var(--danger-soft)'
                                : entry.level === 'warn'
                                  ? 'var(--warn-soft)'
                                  : 'transparent',
                          }}
                        >
                          <span style={{ color: 'var(--muted)', fontSize: 10.5, flexShrink: 0 }}>
                            {formatLogTime(entry.timestamp)}
                          </span>
                          <span
                            className={consoleLevelBadgeClass(entry.level)}
                            style={{ fontSize: 10, padding: '0 5px', textTransform: 'uppercase', flexShrink: 0 }}
                          >
                            {entry.level}
                          </span>
                          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word', color: 'var(--text)' }}>
                            {entry.text}
                          </span>
                          {entry.source && (
                            <span style={{ color: 'var(--muted)', fontSize: 10.5, flexShrink: 0 }}>
                              {entry.source}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )
                ) : networkLogs.length === 0 ? (
                  <div style={{ color: 'var(--muted)', padding: '8px 2px' }}>
                    No network requests recorded yet.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {networkLogs.map((req, idx) => (
                      <div
                        key={`${req.timestamp}-${idx}`}
                        className="mono"
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '52px 58px minmax(120px, 1fr) auto',
                          alignItems: 'center',
                          gap: 8,
                          padding: '3px 6px',
                          borderRadius: 5,
                          borderBottom: '1px solid var(--border-soft)',
                        }}
                      >
                        <span style={{ fontWeight: 650, color: 'var(--info)', fontSize: 10.5 }}>
                          {req.method}
                        </span>
                        <span
                          className={networkStatusBadgeClass(req.status, req.ok, req.error)}
                          style={{ fontSize: 10, padding: '0 6px', justifyContent: 'center' }}
                        >
                          {req.error ? 'ERR' : req.status ?? '—'}
                        </span>
                        <span
                          title={req.error ? `${req.url} (${req.error})` : req.url}
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            color: 'var(--text)',
                          }}
                        >
                          {req.url}
                          {req.error ? ` — ${req.error}` : ''}
                        </span>
                        <span style={{ color: 'var(--muted)', fontSize: 10.5, textAlign: 'right' }}>
                          {req.durationMs != null ? `${Math.round(req.durationMs)}ms` : '—'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================ LIVE LOCALHOST PREVIEW VIEW ============================ */}
      {activeMode === 'preview' && (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {/* Detected Ports Strip */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '7px 12px',
              background: 'var(--surface-alt)',
              borderBottom: '1px solid var(--border-soft)',
              flexShrink: 0,
              flexWrap: 'wrap',
            }}
          >
            <div className="chip-row" style={{ flex: 1, minWidth: 0 }}>
              <span style={{ fontSize: 11.5, color: 'var(--muted)', marginRight: 2 }}>Detected servers:</span>
              {previewTargets.length === 0 ? (
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>None detected</span>
              ) : (
                previewTargets.map(target => {
                  const selected = validPreviewPort === target.port;
                  return (
                    <button
                      key={`${target.host}:${target.port}`}
                      type="button"
                      className={`chip-btn${selected ? ' active' : ''}`}
                      onClick={() => {
                        setPreviewPort(String(target.port));
                        setPreviewPath('/');
                        setIframeReloadKey(k => k + 1);
                      }}
                      title={`${target.url} (${Math.round(target.latencyMs)}ms)`}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          background: 'var(--allow)',
                        }}
                      />
                      <span>localhost:{target.port}</span>
                    </button>
                  );
                })
              )}
            </div>

            <button
              type="button"
              className="btn subtle tiny"
              disabled={refreshingPorts}
              onClick={() => void handleRefreshPorts()}
              style={{ padding: '4px 9px', fontSize: 11.5 }}
            >
              <RefreshIcon size={12} />
              <span>{refreshingPorts ? 'Scanning...' : 'Refresh Ports'}</span>
            </button>
          </div>

          {/* Manual Port / Path Bar + Viewport Presets */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '7px 12px',
              background: 'var(--surface)',
              borderBottom: '1px solid var(--border-soft)',
              flexShrink: 0,
              flexWrap: 'wrap',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flex: '1 1 240px',
                minWidth: 0,
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 7,
                padding: '0 8px',
                gap: 4,
              }}
            >
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)', flexShrink: 0 }}>
                http://127.0.0.1:
              </span>
              <input
                type="text"
                className="mono"
                value={previewPort}
                onChange={e => handlePortInputChange(e.target.value)}
                placeholder="5173"
                aria-label="Localhost port"
                style={{
                  width: 58,
                  background: 'transparent',
                  border: 'none',
                  padding: '6px 2px',
                  fontSize: 12,
                  color: 'var(--text)',
                  outline: 'none',
                }}
              />
              <input
                type="text"
                className="mono"
                value={previewPath}
                onChange={e => setPreviewPath(e.target.value)}
                placeholder="/"
                aria-label="Preview path"
                style={{
                  flex: 1,
                  minWidth: 50,
                  background: 'transparent',
                  border: 'none',
                  borderLeft: '1px solid var(--border-soft)',
                  padding: '6px 8px',
                  fontSize: 12,
                  color: 'var(--text)',
                  outline: 'none',
                }}
              />
            </div>

            <div className="segmented-control" aria-label="Viewport size presets">
              {(['desktop', 'tablet', 'mobile'] as const).map(preset => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setViewportPreset(preset)}
                  style={{
                    padding: '3px 8px',
                    borderRadius: 6,
                    border: 'none',
                    background: viewportPreset === preset ? 'var(--surface)' : 'transparent',
                    color: viewportPreset === preset ? 'var(--text)' : 'var(--muted)',
                    fontSize: 11.5,
                    fontWeight: viewportPreset === preset ? 600 : 500,
                    cursor: 'pointer',
                    textTransform: 'capitalize',
                  }}
                >
                  {preset}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="btn secondary tiny"
              disabled={!activeIframeUrl}
              onClick={() => setIframeReloadKey(k => k + 1)}
              title="Reload preview frame"
              style={{ padding: '5px 9px', fontSize: 11.5 }}
            >
              <RefreshIcon size={12} />
              <span>Reload</span>
            </button>

            <button
              type="button"
              className="btn subtle tiny"
              disabled={!activeIframeUrl}
              onClick={handleOpenExternal}
              title="Open preview URL in a new browser tab"
              style={{ padding: '5px 9px', fontSize: 11.5 }}
            >
              Open in Browser
            </button>
          </div>

          {previewError && (
            <div className="alert-error compact" style={{ margin: '8px 12px 0' }}>
              {previewError}
            </div>
          )}

          {/* Sandboxed Preview Iframe or Empty State */}
          <div
            style={{
              flex: 1,
              minHeight: 0,
              background: 'var(--code-bg)',
              display: 'flex',
              justifyContent: 'center',
              alignItems: activeIframeUrl ? 'stretch' : 'center',
              padding: activeIframeUrl ? (viewportPreset === 'desktop' ? 0 : 14) : 24,
              overflow: 'auto',
            }}
          >
            {activeIframeUrl ? (
              <div
                style={{
                  width: VIEWPORT_WIDTHS[viewportPreset],
                  maxWidth: '100%',
                  height: '100%',
                  minHeight: 280,
                  background: 'var(--surface)',
                  border: viewportPreset === 'desktop' ? 'none' : '1px solid var(--border)',
                  borderRadius: viewportPreset === 'desktop' ? 0 : 10,
                  overflow: 'hidden',
                  boxShadow: viewportPreset === 'desktop' ? 'none' : 'var(--shadow)',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <iframe
                  key={`${activeIframeUrl}#${iframeReloadKey}`}
                  src={activeIframeUrl}
                  title={`Live Localhost Preview (${activeIframeUrl})`}
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                  style={{
                    width: '100%',
                    height: '100%',
                    flex: 1,
                    border: 'none',
                    background: 'var(--surface)',
                  }}
                />
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 10,
                  textAlign: 'center',
                  maxWidth: 420,
                  color: 'var(--muted)',
                }}
              >
                <ActivityIcon size={26} />
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>
                  No Local Dev Server Running Yet
                </div>
                <p style={{ margin: 0, fontSize: 12.5 }}>
                  Start a dev server (such as Vite, Next.js, or an HTTP server) in the Terminal or Background Tasks pane, then click <strong>Refresh Ports</strong>—or type a port number above.
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                  {onOpenTerminalTasks && (
                    <button
                      type="button"
                      className="btn primary"
                      onClick={onOpenTerminalTasks}
                    >
                      <TerminalIcon size={14} />
                      <span>Open Terminal &amp; Background Tasks</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn secondary"
                    disabled={refreshingPorts}
                    onClick={() => void handleRefreshPorts()}
                  >
                    <RefreshIcon size={13} />
                    <span>{refreshingPorts ? 'Scanning...' : 'Scan Local Ports'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
