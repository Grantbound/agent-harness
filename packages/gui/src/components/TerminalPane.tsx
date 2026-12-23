import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderIcon,
  PlusIcon,
  RefreshIcon,
  SendIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  XIcon,
} from './Icons';

export interface TerminalSessionDto {
  id: string;
  title: string;
  kind?: string;
  cwd: string;
  cols?: number;
  rows?: number;
  status: 'running' | 'exited';
  exitCode?: number | null;
  buffer?: string;
  backend?: 'python3' | 'script' | 'pipe' | string;
  createdAt?: string;
}

export interface BackgroundTaskDto {
  id: string;
  label: string;
  command: string;
  cwd: string;
  status: 'running' | 'exited' | 'stopped' | 'failed';
  pid?: number | null;
  exitCode?: number | null;
  signal?: string | null;
  startedAt: string;
  endedAt?: string;
  urls: string[];
  ports: number[];
  outputBytes?: number;
  truncated?: boolean;
}

export interface BackgroundTaskOutputDto {
  id: string;
  status: 'running' | 'exited' | 'stopped' | 'failed';
  output: string;
  truncated?: boolean;
  totalBytes?: number;
  urls?: string[];
  ports?: number[];
}

export interface TerminalWorktreeOption {
  path: string;
  label: string;
  branch?: string;
}

export interface TerminalPaneProps {
  terminals: TerminalSessionDto[];
  terminalBuffers?: Record<string, string>;
  activeTerminalId?: string | null;
  onSelectTerminal?: (id: string) => void;
  onCreateTerminal: (opts?: { title?: string; cwd?: string }) => Promise<TerminalSessionDto | void> | void;
  onWriteTerminal: (id: string, data: string) => Promise<void> | void;
  onKillTerminal: (id: string) => Promise<void> | void;
  onClearTerminal?: (id: string) => void;
  onResizeTerminal?: (id: string, cols: number, rows: number) => Promise<void> | void;
  backgroundTasks: BackgroundTaskDto[];
  backgroundTaskOutputs?: Record<string, string>;
  onStartBgTask: (opts: { command: string; label?: string; cwd?: string }) => Promise<BackgroundTaskDto | void> | void;
  onStopBgTask: (id: string) => Promise<void> | void;
  onFetchBgTaskOutput?: (id: string, tailLines?: number) => Promise<BackgroundTaskOutputDto | string | void>;
  onRefreshBgTasks?: () => Promise<void> | void;
  onOpenPreview?: (url: string, port?: number) => void;
  worktrees?: TerminalWorktreeOption[];
  defaultCwd?: string;
  initialSubTab?: 'terminals' | 'background';
  onClose?: () => void;
}

export interface AnsiStyle {
  color?: string;
  background?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export interface AnsiSpan {
  text: string;
  style: AnsiStyle;
}

// Theme-adaptive semantic ANSI SGR palette using Studio CSS variables where possible
const ANSI_STANDARD_FG: Record<number, string> = {
  30: 'var(--muted)',
  31: 'var(--danger)',
  32: 'var(--allow)',
  33: 'var(--warn)',
  34: 'var(--info)',
  35: 'var(--accent)',
  36: 'var(--info)',
  37: 'var(--text)',
};

const ANSI_BRIGHT_FG: Record<number, string> = {
  90: 'var(--muted)',
  91: 'var(--danger)',
  92: 'var(--allow)',
  93: 'var(--warn)',
  94: 'var(--info)',
  95: 'var(--accent-hover)',
  96: 'var(--info)',
  97: 'var(--text)',
};

const ANSI_STANDARD_BG: Record<number, string> = {
  40: 'var(--surface-alt)',
  41: 'var(--danger-soft)',
  42: 'var(--allow-soft)',
  43: 'var(--warn-soft)',
  44: 'var(--info-soft)',
  45: 'var(--accent-soft)',
  46: 'var(--info-soft)',
  47: 'var(--surface-hover)',
};

const ANSI_BRIGHT_BG: Record<number, string> = {
  100: 'var(--surface-hover)',
  101: 'var(--danger-soft)',
  102: 'var(--allow-soft)',
  103: 'var(--warn-soft)',
  104: 'var(--info-soft)',
  105: 'var(--accent-soft)',
  106: 'var(--info-soft)',
  107: 'var(--surface)',
};

function ansi256ToColor(code: number): string {
  if (code < 0 || code > 255) return 'inherit';
  if (code < 8) return ANSI_STANDARD_FG[30 + code] ?? 'inherit';
  if (code < 16) return ANSI_BRIGHT_FG[90 + (code - 8)] ?? 'inherit';
  if (code < 232) {
    const idx = code - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const levels = [0, 95, 135, 175, 215, 255];
    return `rgb(${levels[r]}, ${levels[g]}, ${levels[b]})`;
  }
  const gray = 8 + (code - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

// Strip non-SGR escape sequences (OSC, charset, cursor/erase CSI) while preserving SGR (\x1b[...m)
function normalizeTerminalText(raw: string): string {
  // Remove OSC sequences: ESC ] ... BEL or ESC ] ... ESC \
  let cleaned = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  // Remove other non-SGR CSI sequences: ESC [ params final-byte (where final-byte != 'm')
  cleaned = cleaned.replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z@`~]/g, '');
  // Remove single-character ESC sequences (e.g. ESC ( B, ESC =, ESC >)
  cleaned = cleaned.replace(/\x1b[()][0-9A-Za-z]/g, '').replace(/\x1b[=>78cDEHM]/g, '');

  // Handle carriage returns (\r\n -> \n, standalone \r overwrites current line)
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  const resolvedLines = lines.map(line => {
    if (!line.includes('\r')) return line;
    const segments = line.split('\r');
    let out = '';
    for (const seg of segments) {
      if (seg.length >= out.length) {
        out = seg;
      } else if (seg.length > 0) {
        out = seg + out.slice(seg.length);
      }
    }
    return out;
  });
  return resolvedLines.join('\n');
}

export function parseAnsiText(raw: string): AnsiSpan[] {
  if (!raw) return [];
  const normalized = normalizeTerminalText(raw);
  const sgrRegex = /\x1b\[([0-9;]*)m/g;
  const spans: AnsiSpan[] = [];
  let current: AnsiStyle = {};
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = sgrRegex.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ text: normalized.slice(lastIndex, match.index), style: { ...current } });
    }
    const rawParams = match[1] ?? '';
    const codes = rawParams === '' ? [0] : rawParams.split(';').map(p => (p === '' ? 0 : Number(p)));
    const next: AnsiStyle = { ...current };

    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      if (Number.isNaN(code)) continue;
      if (code === 0) {
        for (const k of Object.keys(next) as Array<keyof AnsiStyle>) delete next[k];
      } else if (code === 1) {
        next.bold = true;
      } else if (code === 2) {
        next.dim = true;
      } else if (code === 3) {
        next.italic = true;
      } else if (code === 4) {
        next.underline = true;
      } else if (code === 9) {
        next.strikethrough = true;
      } else if (code === 22) {
        next.bold = false;
        next.dim = false;
      } else if (code === 23) {
        next.italic = false;
      } else if (code === 24) {
        next.underline = false;
      } else if (code === 29) {
        next.strikethrough = false;
      } else if (code === 39) {
        delete next.color;
      } else if (code === 49) {
        delete next.background;
      } else if (code >= 30 && code <= 37) {
        next.color = ANSI_STANDARD_FG[code];
      } else if (code >= 90 && code <= 97) {
        next.color = ANSI_BRIGHT_FG[code];
      } else if (code >= 40 && code <= 47) {
        next.background = ANSI_STANDARD_BG[code];
      } else if (code >= 100 && code <= 107) {
        next.background = ANSI_BRIGHT_BG[code];
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = codes[i + 1];
        if (mode === 5 && codes[i + 2] !== undefined) {
          const c = ansi256ToColor(codes[i + 2]!);
          if (isFg) next.color = c;
          else next.background = c;
          i += 2;
        } else if (mode === 2 && codes[i + 4] !== undefined) {
          const c = `rgb(${codes[i + 2]}, ${codes[i + 3]}, ${codes[i + 4]})`;
          if (isFg) next.color = c;
          else next.background = c;
          i += 4;
        }
      }
    }
    current = next;
    lastIndex = sgrRegex.lastIndex;
  }

  if (lastIndex < normalized.length) {
    spans.push({ text: normalized.slice(lastIndex), style: { ...current } });
  }
  return spans;
}

function stripAnsi(raw: string): string {
  return normalizeTerminalText(raw).replace(/\x1b\[[0-9;]*m/g, '');
}

function AnsiOutput({ text }: { text: string }) {
  const spans = useMemo(() => parseAnsiText(text), [text]);
  if (spans.length === 0) {
    return <span style={{ color: 'var(--muted)' }}>No output yet. Type a command below to run in this terminal.</span>;
  }
  return (
    <>
      {spans.map((span, idx) => {
        const s = span.style;
        const hasStyle = Boolean(s.color || s.background || s.bold || s.dim || s.italic || s.underline || s.strikethrough);
        if (!hasStyle) {
          return <React.Fragment key={idx}>{span.text}</React.Fragment>;
        }
        const decorations: string[] = [];
        if (s.underline) decorations.push('underline');
        if (s.strikethrough) decorations.push('line-through');
        return (
          <span
            key={idx}
            style={{
              color: s.color,
              background: s.background,
              fontWeight: s.bold ? 650 : undefined,
              opacity: s.dim ? 0.65 : undefined,
              fontStyle: s.italic ? 'italic' : undefined,
              textDecoration: decorations.length > 0 ? decorations.join(' ') : undefined,
              borderRadius: s.background ? 2 : undefined,
            }}
          >
            {span.text}
          </span>
        );
      })}
    </>
  );
}

function extractPreviewLinks(task: BackgroundTaskDto, extraOutput?: string): Array<{ url: string; port?: number; label: string }> {
  const seen = new Set<string>();
  const out: Array<{ url: string; port?: number; label: string }> = [];

  for (const rawUrl of task.urls ?? []) {
    try {
      const parsed = new URL(rawUrl);
      const port = parsed.port ? Number(parsed.port) : undefined;
      const key = `${parsed.hostname}:${port ?? ''}${parsed.pathname}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          url: rawUrl,
          port,
          label: port ? `localhost:${port}` : rawUrl,
        });
      }
    } catch {
      if (!seen.has(rawUrl)) {
        seen.add(rawUrl);
        out.push({ url: rawUrl, label: rawUrl });
      }
    }
  }

  for (const port of task.ports ?? []) {
    const alreadyHasPort = out.some(item => item.port === port);
    if (!alreadyHasPort) {
      const url = `http://127.0.0.1:${port}/`;
      out.push({ url, port, label: `localhost:${port}` });
    }
  }

  if (extraOutput) {
    const clean = stripAnsi(extraOutput);
    const re = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s"'<>)]*)?/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean)) !== null) {
      const port = Number(m[1]);
      if (!Number.isFinite(port) || port < 1 || port > 65535) continue;
      if (!out.some(item => item.port === port)) {
        const normalizedUrl = m[0].replace(/0\.0\.0\.0/g, '127.0.0.1');
        out.push({ url: normalizedUrl, port, label: `localhost:${port}` });
      }
    }
  }

  return out;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

function bgStatusBadgeClass(status: BackgroundTaskDto['status']): string {
  if (status === 'running') return 'badge allow';
  if (status === 'failed') return 'badge danger';
  if (status === 'stopped') return 'badge warn';
  return 'badge';
}

export function TerminalPane({
  terminals,
  terminalBuffers,
  activeTerminalId: controlledActiveId,
  onSelectTerminal,
  onCreateTerminal,
  onWriteTerminal,
  onKillTerminal,
  onClearTerminal,
  backgroundTasks,
  backgroundTaskOutputs,
  onStartBgTask,
  onStopBgTask,
  onFetchBgTaskOutput,
  onRefreshBgTasks,
  onOpenPreview,
  worktrees,
  defaultCwd,
  initialSubTab = 'terminals',
  onClose,
}: TerminalPaneProps) {
  const [subTab, setSubTab] = useState<'terminals' | 'background'>(initialSubTab);
  const [internalActiveId, setInternalActiveId] = useState<string | null>(terminals[0]?.id ?? null);
  const [selectedCwd, setSelectedCwd] = useState<string>(defaultCwd ?? worktrees?.[0]?.path ?? '');
  const [commandInput, setCommandInput] = useState('');
  const [historyByTerm, setHistoryByTerm] = useState<Record<string, string[]>>({});
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [clearedOffsetByTerm, setClearedOffsetByTerm] = useState<Record<string, number>>({});
  const [autoScroll, setAutoScroll] = useState(true);
  const [copiedTermId, setCopiedTermId] = useState<string | null>(null);
  const [creatingTerm, setCreatingTerm] = useState(false);
  const [termError, setTermError] = useState<string | null>(null);

  // Background task form & expanded logs state
  const [bgCommand, setBgCommand] = useState('');
  const [bgLabel, setBgLabel] = useState('');
  const [bgCwd, setBgCwd] = useState(defaultCwd ?? '');
  const [bgBusy, setBgBusy] = useState<string | null>(null);
  const [bgError, setBgError] = useState<string | null>(null);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [localTaskOutputs, setLocalTaskOutputs] = useState<Record<string, string>>({});

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const activeTerminalId = controlledActiveId !== undefined ? controlledActiveId : internalActiveId;
  const activeTerminal = useMemo(
    () => terminals.find(t => t.id === activeTerminalId) ?? terminals[0] ?? null,
    [terminals, activeTerminalId],
  );

  // Sync fallback selection when terminals list changes
  useEffect(() => {
    if (terminals.length === 0) {
      if (internalActiveId !== null) setInternalActiveId(null);
      return;
    }
    if (!activeTerminalId || !terminals.some(t => t.id === activeTerminalId)) {
      const nextId = terminals[0]!.id;
      setInternalActiveId(nextId);
      onSelectTerminal?.(nextId);
    }
  }, [terminals, activeTerminalId, internalActiveId, onSelectTerminal]);

  const selectTerminal = (id: string) => {
    setInternalActiveId(id);
    setHistoryCursor(-1);
    onSelectTerminal?.(id);
  };

  const fullActiveBuffer = useMemo(() => {
    if (!activeTerminal) return '';
    const external = terminalBuffers?.[activeTerminal.id];
    return external !== undefined ? external : activeTerminal.buffer ?? '';
  }, [activeTerminal, terminalBuffers]);

  const visibleActiveBuffer = useMemo(() => {
    if (!activeTerminal) return '';
    const offset = clearedOffsetByTerm[activeTerminal.id] ?? 0;
    return offset > 0 && offset <= fullActiveBuffer.length ? fullActiveBuffer.slice(offset) : fullActiveBuffer;
  }, [activeTerminal, fullActiveBuffer, clearedOffsetByTerm]);

  // Auto-scroll terminal viewport when output grows
  useEffect(() => {
    if (!autoScroll || subTab !== 'terminals') return;
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [visibleActiveBuffer, autoScroll, subTab, activeTerminal?.id]);

  const handleViewportScroll = () => {
    const el = viewportRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
    if (atBottom !== autoScroll) {
      setAutoScroll(atBottom);
    }
  };

  const handleCreateTerminal = async () => {
    setTermError(null);
    setCreatingTerm(true);
    try {
      const created = await onCreateTerminal(selectedCwd ? { cwd: selectedCwd } : undefined);
      if (created && typeof created === 'object' && 'id' in created && created.id) {
        selectTerminal(created.id);
      }
      setTimeout(() => inputRef.current?.focus(), 40);
    } catch (err) {
      setTermError(err instanceof Error ? err.message : 'Failed to create terminal');
    } finally {
      setCreatingTerm(false);
    }
  };

  const handleSendCommand = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!activeTerminal || activeTerminal.status !== 'running') return;
    setTermError(null);
    const cmd = commandInput;
    setCommandInput('');
    setHistoryCursor(-1);
    if (cmd.trim()) {
      setHistoryByTerm(prev => {
        const list = prev[activeTerminal.id] ?? [];
        const deduped = list[list.length - 1] === cmd ? list : [...list.slice(-49), cmd];
        return { ...prev, [activeTerminal.id]: deduped };
      });
    }
    try {
      await onWriteTerminal(activeTerminal.id, `${cmd}\n`);
    } catch (err) {
      setTermError(err instanceof Error ? err.message : 'Failed to write to terminal');
    }
  };

  const handleSendControl = async (seq: string) => {
    if (!activeTerminal || activeTerminal.status !== 'running') return;
    setTermError(null);
    try {
      await onWriteTerminal(activeTerminal.id, seq);
    } catch (err) {
      setTermError(err instanceof Error ? err.message : 'Failed to send control signal');
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!activeTerminal) return;
    const hist = historyByTerm[activeTerminal.id] ?? [];
    if (e.key === 'ArrowUp') {
      if (hist.length === 0) return;
      e.preventDefault();
      const nextCursor = historyCursor === -1 ? hist.length - 1 : Math.max(0, historyCursor - 1);
      setHistoryCursor(nextCursor);
      setCommandInput(hist[nextCursor] ?? '');
    } else if (e.key === 'ArrowDown') {
      if (historyCursor === -1) return;
      e.preventDefault();
      if (historyCursor >= hist.length - 1) {
        setHistoryCursor(-1);
        setCommandInput('');
      } else {
        const nextCursor = historyCursor + 1;
        setHistoryCursor(nextCursor);
        setCommandInput(hist[nextCursor] ?? '');
      }
    } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && !commandInput) {
      e.preventDefault();
      void handleSendControl('\x03');
    } else if (e.ctrlKey && e.key.toLowerCase() === 'd' && !commandInput) {
      e.preventDefault();
      void handleSendControl('\x04');
    } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      handleClearOutput();
    }
  };

  const handleClearOutput = () => {
    if (!activeTerminal) return;
    setClearedOffsetByTerm(prev => ({ ...prev, [activeTerminal.id]: fullActiveBuffer.length }));
    onClearTerminal?.(activeTerminal.id);
  };

  const handleCopyOutput = async () => {
    if (!activeTerminal) return;
    try {
      await navigator.clipboard.writeText(stripAnsi(visibleActiveBuffer));
      setCopiedTermId(activeTerminal.id);
      setTimeout(() => setCopiedTermId(null), 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  const handleKillTerminal = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setTermError(null);
    try {
      await onKillTerminal(id);
    } catch (err) {
      setTermError(err instanceof Error ? err.message : 'Failed to close terminal');
    }
  };

  const handleStartBgTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = bgCommand.trim();
    if (!cmd) return;
    setBgError(null);
    setBgBusy('start');
    try {
      const started = await onStartBgTask({
        command: cmd,
        label: bgLabel.trim() || undefined,
        cwd: bgCwd.trim() || undefined,
      });
      setBgCommand('');
      setBgLabel('');
      if (started && typeof started === 'object' && 'id' in started && started.id) {
        setExpandedTaskIds(prev => ({ ...prev, [started.id]: true }));
      }
    } catch (err) {
      setBgError(err instanceof Error ? err.message : 'Failed to start background task');
    } finally {
      setBgBusy(null);
    }
  };

  const handleToggleTaskLogs = async (taskId: string) => {
    const nextOpen = !expandedTaskIds[taskId];
    setExpandedTaskIds(prev => ({ ...prev, [taskId]: nextOpen }));
    if (nextOpen && onFetchBgTaskOutput) {
      setBgBusy(`logs-${taskId}`);
      try {
        const res = await onFetchBgTaskOutput(taskId, 200);
        if (typeof res === 'string') {
          setLocalTaskOutputs(prev => ({ ...prev, [taskId]: res }));
        } else if (res && typeof res === 'object' && 'output' in res) {
          setLocalTaskOutputs(prev => ({ ...prev, [taskId]: res.output }));
        }
      } catch (err) {
        setBgError(err instanceof Error ? err.message : 'Failed to fetch task output');
      } finally {
        setBgBusy(null);
      }
    }
  };

  const handleRefreshTaskLogs = async (taskId: string) => {
    if (!onFetchBgTaskOutput) return;
    setBgBusy(`logs-${taskId}`);
    try {
      const res = await onFetchBgTaskOutput(taskId, 200);
      if (typeof res === 'string') {
        setLocalTaskOutputs(prev => ({ ...prev, [taskId]: res }));
      } else if (res && typeof res === 'object' && 'output' in res) {
        setLocalTaskOutputs(prev => ({ ...prev, [taskId]: res.output }));
      }
    } catch (err) {
      setBgError(err instanceof Error ? err.message : 'Failed to refresh task output');
    } finally {
      setBgBusy(null);
    }
  };

  const handleStopBgTask = async (taskId: string) => {
    setBgError(null);
    setBgBusy(`stop-${taskId}`);
    try {
      await onStopBgTask(taskId);
    } catch (err) {
      setBgError(err instanceof Error ? err.message : 'Failed to stop background task');
    } finally {
      setBgBusy(null);
    }
  };

  const runningBgCount = backgroundTasks.filter(t => t.status === 'running').length;

  return (
    <section
      aria-label="Terminal and Background Tasks"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg)',
        color: 'var(--text)',
        borderTop: '1px solid var(--border)',
      }}
    >
      {/* Top Sub-tab Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '6px 12px',
          background: 'var(--sidebar-bg)',
          borderBottom: '1px solid var(--border-soft)',
          flexShrink: 0,
          flexWrap: 'wrap',
        }}
      >
        <div role="tablist" aria-label="Runtime tabs" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'terminals'}
            className={`btn subtle${subTab === 'terminals' ? ' active' : ''}`}
            onClick={() => setSubTab('terminals')}
            style={{
              padding: '4px 10px',
              fontSize: 12,
              background: subTab === 'terminals' ? 'var(--accent-soft)' : 'transparent',
              borderColor: subTab === 'terminals' ? 'var(--accent)' : 'transparent',
              color: subTab === 'terminals' ? 'var(--text)' : 'var(--muted)',
            }}
          >
            <TerminalIcon size={13} />
            <span>Terminals</span>
            <span className="pill-count">{terminals.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'background'}
            className={`btn subtle${subTab === 'background' ? ' active' : ''}`}
            onClick={() => setSubTab('background')}
            style={{
              padding: '4px 10px',
              fontSize: 12,
              background: subTab === 'background' ? 'var(--accent-soft)' : 'transparent',
              borderColor: subTab === 'background' ? 'var(--accent)' : 'transparent',
              color: subTab === 'background' ? 'var(--text)' : 'var(--muted)',
            }}
          >
            <ActivityIcon size={13} />
            <span>Background Tasks</span>
            <span className={`pill-count${runningBgCount > 0 ? ' live' : ''}`}>{backgroundTasks.length}</span>
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {subTab === 'terminals' && worktrees && worktrees.length > 0 && (
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11.5,
                color: 'var(--muted)',
              }}
              title="Working directory for new terminals"
            >
              <FolderIcon size={12} />
              <select
                value={selectedCwd}
                onChange={e => setSelectedCwd(e.target.value)}
                aria-label="Worktree directory"
                style={{
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  padding: '3px 7px',
                  fontSize: 11.5,
                  color: 'var(--text)',
                  maxWidth: 180,
                }}
              >
                {defaultCwd && !worktrees.some(w => w.path === defaultCwd) && (
                  <option value={defaultCwd}>Workspace root</option>
                )}
                {worktrees.map(wt => (
                  <option key={wt.path} value={wt.path}>
                    {wt.label}
                    {wt.branch ? ` (${wt.branch})` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}

          {subTab === 'terminals' && (
            <button
              type="button"
              className="btn secondary tiny"
              disabled={creatingTerm}
              onClick={() => void handleCreateTerminal()}
              style={{ padding: '4px 9px', fontSize: 11.5 }}
            >
              <PlusIcon size={12} />
              <span>New Terminal</span>
            </button>
          )}

          {subTab === 'background' && onRefreshBgTasks && (
            <button
              type="button"
              className="btn subtle tiny"
              onClick={() => void onRefreshBgTasks()}
              title="Refresh background tasks"
              style={{ padding: '4px 8px', fontSize: 11.5 }}
            >
              <RefreshIcon size={12} />
              <span>Refresh</span>
            </button>
          )}

          {onClose && (
            <button type="button" className="mini-icon-btn" onClick={onClose} title="Close terminal pane" aria-label="Close terminal pane">
              <XIcon size={14} />
            </button>
          )}
        </div>
      </div>

      {/* TERMINALS VIEW */}
      {subTab === 'terminals' && (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {/* Horizontal Terminal Tabs */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              padding: '5px 10px',
              background: 'var(--surface-alt)',
              borderBottom: '1px solid var(--border-soft)',
              overflowX: 'auto',
              flexShrink: 0,
            }}
          >
            {terminals.length === 0 ? (
              <span style={{ fontSize: 12, color: 'var(--muted)', padding: '2px 4px' }}>
                No active terminals
              </span>
            ) : (
              terminals.map(term => {
                const isActive = activeTerminal?.id === term.id;
                const isRunning = term.status === 'running';
                return (
                  <div
                    key={term.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => selectTerminal(term.id)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectTerminal(term.id);
                      }
                    }}
                    title={`${term.title} — ${term.cwd}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 8px',
                      borderRadius: 7,
                      border: `1px solid ${isActive ? 'var(--accent)' : 'var(--border-soft)'}`,
                      background: isActive ? 'var(--surface)' : 'transparent',
                      color: isActive ? 'var(--text)' : 'var(--text-2)',
                      fontSize: 12,
                      cursor: 'pointer',
                      flexShrink: 0,
                      maxWidth: 210,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        background: isRunning ? 'var(--allow)' : 'var(--muted)',
                        flexShrink: 0,
                      }}
                    />
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontWeight: isActive ? 600 : 500,
                      }}
                    >
                      {term.title || 'Terminal'}
                    </span>
                    {term.kind && term.kind !== 'shell' && (
                      <span
                        className="badge info"
                        style={{ fontSize: 10, padding: '1px 5px', flexShrink: 0 }}
                      >
                        {term.kind}
                      </span>
                    )}
                    <button
                      type="button"
                      className="mini-icon-btn danger"
                      onClick={e => void handleKillTerminal(term.id, e)}
                      title={`Close ${term.title}`}
                      aria-label={`Close ${term.title}`}
                      style={{ padding: 2 }}
                    >
                      <XIcon size={11} />
                    </button>
                  </div>
                );
              })
            )}

            <div style={{ flex: 1 }} />

            {activeTerminal && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <span
                  className="mono"
                  title={activeTerminal.cwd}
                  style={{
                    fontSize: 11,
                    color: 'var(--muted)',
                    maxWidth: 200,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {activeTerminal.cwd}
                </span>
                {activeTerminal.backend && (
                  <span className="badge" style={{ fontSize: 10, padding: '1px 6px' }}>
                    {activeTerminal.backend}
                  </span>
                )}
                {activeTerminal.status === 'exited' && (
                  <span className="badge warn" style={{ fontSize: 10, padding: '1px 6px' }}>
                    exited ({activeTerminal.exitCode ?? 0})
                  </span>
                )}
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => setAutoScroll(prev => !prev)}
                  title={autoScroll ? 'Auto-scroll enabled' : 'Auto-scroll paused — click to resume'}
                  style={{
                    padding: '2px 7px',
                    fontSize: 11,
                    color: autoScroll ? 'var(--allow)' : 'var(--muted)',
                  }}
                >
                  {autoScroll ? 'Follow: On' : 'Follow: Off'}
                </button>
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={() => void handleCopyOutput()}
                  title="Copy terminal output"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                >
                  <CopyIcon size={11} />
                  <span>{copiedTermId === activeTerminal.id ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  className="btn subtle tiny"
                  onClick={handleClearOutput}
                  title="Clear viewport (Ctrl+L)"
                  style={{ padding: '2px 7px', fontSize: 11 }}
                >
                  <TrashIcon size={11} />
                  <span>Clear</span>
                </button>
              </div>
            )}
          </div>

          {termError && (
            <div className="alert-error compact" style={{ margin: '8px 10px 0' }}>
              {termError}
            </div>
          )}

          {/* Terminal Viewport */}
          {!activeTerminal ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: 24,
                background: 'var(--code-bg)',
                color: 'var(--muted)',
                textAlign: 'center',
              }}
            >
              <TerminalIcon size={26} />
              <div style={{ fontSize: 13.5, color: 'var(--text)', fontWeight: 600 }}>
                Interactive Workspace Terminal
              </div>
              <p style={{ margin: 0, fontSize: 12.5, maxWidth: 380 }}>
                Launch a sandboxed PTY shell scoped to your workspace or a Git worktree to run tests, inspect builds, or debug interactively.
              </p>
              <button
                type="button"
                className="btn primary"
                disabled={creatingTerm}
                onClick={() => void handleCreateTerminal()}
              >
                <PlusIcon size={14} />
                <span>{creatingTerm ? 'Starting...' : 'New Terminal'}</span>
              </button>
            </div>
          ) : (
            <>
              <div
                ref={viewportRef}
                onScroll={handleViewportScroll}
                onClick={() => inputRef.current?.focus()}
                className="mono"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  padding: '10px 14px',
                  background: 'var(--code-bg)',
                  color: 'var(--text)',
                  fontSize: 12.5,
                  lineHeight: 1.55,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  cursor: 'text',
                }}
              >
                <AnsiOutput text={visibleActiveBuffer} />
              </div>

              {/* Interactive stdin bar */}
              <form
                onSubmit={e => void handleSendCommand(e)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '7px 10px',
                  background: 'var(--surface)',
                  borderTop: '1px solid var(--border)',
                  flexShrink: 0,
                }}
              >
                <span className="mono" style={{ color: 'var(--accent)', fontWeight: 700, fontSize: 12.5 }}>
                  $
                </span>
                <input
                  ref={inputRef}
                  type="text"
                  className="mono"
                  value={commandInput}
                  onChange={e => setCommandInput(e.target.value)}
                  onKeyDown={handleInputKeyDown}
                  disabled={activeTerminal.status !== 'running'}
                  placeholder={
                    activeTerminal.status === 'running'
                      ? 'Enter command or stdin (↑/↓ history, Enter to send)...'
                      : 'Terminal exited — open a new terminal to continue'
                  }
                  aria-label="Terminal command input"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    background: 'var(--bg)',
                    border: '1px solid var(--border)',
                    borderRadius: 7,
                    padding: '6px 10px',
                    fontSize: 12.5,
                    color: 'var(--text)',
                    outline: 'none',
                  }}
                />
                <button
                  type="button"
                  className="btn subtle tiny mono"
                  disabled={activeTerminal.status !== 'running'}
                  onClick={() => void handleSendControl('\x03')}
                  title="Send SIGINT (Ctrl+C)"
                  style={{ padding: '5px 8px', fontSize: 11 }}
                >
                  Ctrl+C
                </button>
                <button
                  type="button"
                  className="btn subtle tiny mono"
                  disabled={activeTerminal.status !== 'running'}
                  onClick={() => void handleSendControl('\x04')}
                  title="Send EOF (Ctrl+D)"
                  style={{ padding: '5px 8px', fontSize: 11 }}
                >
                  Ctrl+D
                </button>
                <button
                  type="submit"
                  className="btn primary tiny"
                  disabled={activeTerminal.status !== 'running'}
                  title="Send line to terminal"
                  style={{ padding: '5px 10px', fontSize: 11.5 }}
                >
                  <SendIcon size={12} />
                  <span>Send</span>
                </button>
              </form>
            </>
          )}
        </div>
      )}

      {/* BACKGROUND TASKS VIEW */}
      {subTab === 'background' && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          {/* Start Background Task Form */}
          <form
            onSubmit={e => void handleStartBgTask(e)}
            className="panel-card"
            style={{ padding: 12, gap: 10 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>Start Background Task</strong>
              <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                Dev servers, test watchers &amp; long-running processes with auto port detection
              </span>
            </div>

            {bgError && <div className="alert-error compact">{bgError}</div>}

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 8,
                alignItems: 'flex-end',
              }}
            >
              <label className="field" style={{ gap: 4, flex: '2 1 170px', minWidth: 0 }}>
                <span style={{ fontSize: 11.5 }}>Command</span>
                <input
                  className="mono"
                  value={bgCommand}
                  onChange={e => setBgCommand(e.target.value)}
                  placeholder="e.g. npm run dev"
                  required
                  style={{ padding: '6px 9px', fontSize: 12 }}
                />
              </label>

              <label className="field" style={{ gap: 4, flex: '1 1 120px', minWidth: 0 }}>
                <span style={{ fontSize: 11.5 }}>Label</span>
                <input
                  value={bgLabel}
                  onChange={e => setBgLabel(e.target.value)}
                  placeholder="e.g. Web Server"
                  style={{ padding: '6px 9px', fontSize: 12 }}
                />
              </label>

              <label className="field" style={{ gap: 4, flex: '1 1 130px', minWidth: 0 }}>
                <span style={{ fontSize: 11.5 }}>Directory (cwd)</span>
                {worktrees && worktrees.length > 0 ? (
                  <select
                    value={bgCwd}
                    onChange={e => setBgCwd(e.target.value)}
                    style={{ padding: '6px 9px', fontSize: 12 }}
                  >
                    <option value="">Workspace root</option>
                    {worktrees.map(wt => (
                      <option key={wt.path} value={wt.path}>
                        {wt.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="mono"
                    value={bgCwd}
                    onChange={e => setBgCwd(e.target.value)}
                    placeholder={defaultCwd || '.'}
                    style={{ padding: '6px 9px', fontSize: 12 }}
                  />
                )}
              </label>

              <button
                type="submit"
                className="btn primary"
                disabled={bgBusy === 'start' || !bgCommand.trim()}
                style={{ padding: '6px 12px', fontSize: 12, height: 32 }}
              >
                <PlusIcon size={13} />
                <span>{bgBusy === 'start' ? 'Starting...' : 'Start'}</span>
              </button>
            </div>
          </form>

          {/* Task List */}
          {backgroundTasks.length === 0 ? (
            <div
              className="panel-card"
              style={{
                padding: 24,
                alignItems: 'center',
                textAlign: 'center',
                color: 'var(--muted)',
                gap: 6,
              }}
            >
              <ActivityIcon size={22} />
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                No background tasks running
              </div>
              <div style={{ fontSize: 12, maxWidth: 420 }}>
                Start a dev server (like <code>npm run dev</code> or <code>vite</code>) above. Detected <code>localhost</code> ports will appear with a 1-click preview badge.
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {backgroundTasks.map(task => {
                const expanded = Boolean(expandedTaskIds[task.id]);
                const taskOutput = backgroundTaskOutputs?.[task.id] ?? localTaskOutputs[task.id] ?? '';
                const previewLinks = extractPreviewLinks(task, taskOutput);
                return (
                  <div key={task.id} className="panel-card" style={{ padding: 12, gap: 8 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                        <button
                          type="button"
                          className="mini-icon-btn"
                          onClick={() => void handleToggleTaskLogs(task.id)}
                          aria-expanded={expanded}
                          title={expanded ? 'Collapse logs' : 'Expand live logs'}
                        >
                          {expanded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
                        </button>
                        <strong style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                          {task.label || task.command}
                        </strong>
                        <span className={bgStatusBadgeClass(task.status)}>{task.status}</span>
                        {task.pid != null && task.status === 'running' && (
                          <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                            PID {task.pid}
                          </span>
                        )}
                        {task.exitCode != null && task.status !== 'running' && (
                          <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                            exit {task.exitCode}
                          </span>
                        )}
                        <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                          {formatRelativeTime(task.startedAt)}
                        </span>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {previewLinks.map(link => (
                          <button
                            key={link.url}
                            type="button"
                            className="chip-btn active"
                            onClick={() => onOpenPreview?.(link.url, link.port)}
                            title={`Open ${link.url} in Live Preview`}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              fontSize: 11,
                              padding: '3px 9px',
                            }}
                          >
                            <span>{link.label}</span>
                            <span style={{ fontFamily: 'var(--sans)', fontWeight: 600 }}>Open in Preview</span>
                          </button>
                        ))}

                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => void handleToggleTaskLogs(task.id)}
                          style={{ padding: '4px 8px', fontSize: 11.5 }}
                        >
                          {expanded ? 'Hide Logs' : 'Logs'}
                        </button>

                        {task.status === 'running' && (
                          <button
                            type="button"
                            className="btn danger-outline tiny"
                            disabled={bgBusy === `stop-${task.id}`}
                            onClick={() => void handleStopBgTask(task.id)}
                            style={{ padding: '4px 9px', fontSize: 11.5 }}
                          >
                            <StopIcon size={11} />
                            <span>{bgBusy === `stop-${task.id}` ? 'Stopping...' : 'Stop'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        color: 'var(--text-2)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        flexWrap: 'wrap',
                        paddingLeft: 26,
                      }}
                    >
                      <code>{task.command}</code>
                      <span style={{ color: 'var(--muted)' }}>in {task.cwd}</span>
                    </div>

                    {expanded && (
                      <div style={{ paddingLeft: 26, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                            Live Log Output {task.truncated ? '(ring buffer truncated)' : ''}
                          </span>
                          {onFetchBgTaskOutput && (
                            <button
                              type="button"
                              className="btn subtle tiny"
                              disabled={bgBusy === `logs-${task.id}`}
                              onClick={() => void handleRefreshTaskLogs(task.id)}
                              style={{ padding: '2px 7px', fontSize: 11 }}
                            >
                              <RefreshIcon size={11} />
                              <span>{bgBusy === `logs-${task.id}` ? 'Loading...' : 'Refresh Logs'}</span>
                            </button>
                          )}
                        </div>
                        <div
                          className="mono"
                          style={{
                            maxHeight: 220,
                            overflowY: 'auto',
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--border)',
                            background: 'var(--code-bg)',
                            fontSize: 11.5,
                            lineHeight: 1.5,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                          }}
                        >
                          {taskOutput ? (
                            <AnsiOutput text={taskOutput} />
                          ) : (
                            <span style={{ color: 'var(--muted)' }}>No log output captured yet.</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
