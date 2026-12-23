import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummaryDto } from '../types';
import {
  ActivityIcon,
  CheckListIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  ForkIcon,
  MessageIcon,
  MoonIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SidebarIcon,
  SparklesIcon,
  SunIcon,
  TerminalIcon,
  XIcon,
  ZapIcon,
} from './Icons';

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export type CommandPaletteMode = 'all' | 'files' | 'commands' | 'shortcuts';

export type PaletteApprovalMode =
  | 'ask'
  | 'allowlist'
  | 'plan'
  | 'explore'
  | 'debug'
  | 'autonomous'
  | 'turbo';

export type PaletteTheme = 'system' | 'dark' | 'light';

export interface SessionSearchHit {
  sessionId: string;
  title?: string;
  snippet: string;
  matchedAt: string;
}

export interface CustomPaletteAction {
  id: string;
  label: string;
  description?: string;
  group?: string;
  shortcut?: string;
  keywords?: string[];
  active?: boolean;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  mode?: CommandPaletteMode;
  onClose: () => void;
  onModeChange?: (mode: CommandPaletteMode) => void;

  // Data
  sessions?: SessionSummaryDto[];
  activeSessionId?: string;
  workspaceFiles?: Array<string | { path: string; kind?: 'file' | 'dir' }>;
  currentApprovalMode?: PaletteApprovalMode;
  currentTheme?: PaletteTheme;

  // Search & Navigation callbacks
  onSearchSessions?: (query: string) => Promise<SessionSearchHit[]>;
  onSelectSession?: (sessionId: string) => void;
  onOpenFile?: (filePath: string) => void;

  // Built-in Actions & Views callbacks
  onNewChat?: () => void;
  onOpenInbox?: () => void;
  onToggleSplitView?: () => void;
  onToggleReviewDiff?: () => void;
  onToggleFiles?: () => void;
  onToggleTerminal?: () => void;
  onToggleBrowserPreview?: () => void;
  onTogglePlan?: () => void;
  onToggleSubagents?: () => void;
  onSwitchMode?: (mode: PaletteApprovalMode) => void;
  onCompactContext?: () => void;
  onForkChat?: () => void;
  onExportAtif?: () => void;
  onSetTheme?: (theme: PaletteTheme) => void;
  onOpenAutomations?: () => void;
  onOpenConnectors?: () => void;
  onOpenSettings?: () => void;

  extraActions?: CustomPaletteAction[];
}

// ---------------------------------------------------------------------------
// Internal Types & Constants
// ---------------------------------------------------------------------------

interface PaletteRow {
  id: string;
  section: 'Actions & Views' | 'Modes' | 'Theme' | 'Chats' | 'Full-Text Matches' | 'Files';
  label: string;
  subtitle?: string;
  shortcut?: string;
  badge?: string;
  active?: boolean;
  icon: React.ReactNode;
  score: number;
  run: () => void;
}

interface ShortcutEntry {
  keys: string[];
  label: string;
  category: 'Navigation & Palette' | 'Workspace & Panes' | 'Chat & Composer' | 'Modes & Review';
}

const SHORTCUTS_LIST: ShortcutEntry[] = [
  { keys: ['⌘', 'K'], label: 'Open Command Palette (All)', category: 'Navigation & Palette' },
  { keys: ['⌘', 'P'], label: 'Quick Open Workspace File', category: 'Navigation & Palette' },
  { keys: ['⌘', '⇧', 'P'], label: 'Run Command / Switch Mode', category: 'Navigation & Palette' },
  { keys: ['?'], label: 'Keyboard Shortcuts Cheatsheet', category: 'Navigation & Palette' },
  { keys: ['⌘', 'N'], label: 'New Chat Session', category: 'Navigation & Palette' },
  { keys: ['⌘', 'I'], label: 'Open Agent Inbox', category: 'Navigation & Palette' },
  { keys: ['⌘', ','], label: 'Open Settings', category: 'Navigation & Palette' },

  { keys: ['⌘', '\\'], label: 'Toggle Split View', category: 'Workspace & Panes' },
  { keys: ['⌘', 'B'], label: 'Toggle Files Tree & Editor', category: 'Workspace & Panes' },
  { keys: ['⌃', '`'], label: 'Toggle Integrated Terminal', category: 'Workspace & Panes' },
  { keys: ['⌘', '⇧', 'D'], label: 'Toggle Review / Git Diff', category: 'Workspace & Panes' },
  { keys: ['⌘', '⇧', 'B'], label: 'Toggle Browser & Live Preview', category: 'Workspace & Panes' },
  { keys: ['⌘', '⇧', 'L'], label: 'Toggle Plan, Steps & Swarm', category: 'Workspace & Panes' },
  { keys: ['⌘', '⇧', 'A'], label: 'Toggle Subagents Drawer', category: 'Workspace & Panes' },

  { keys: ['Enter'], label: 'Send Message (Shift+Enter for newline)', category: 'Chat & Composer' },
  { keys: ['/'], label: 'Slash Commands & Skills Popover', category: 'Chat & Composer' },
  { keys: ['@'], label: 'Mention Files, Git, Terminal, MCP', category: 'Chat & Composer' },
  { keys: ['Esc'], label: 'Close Modal / Dismiss Popover / Stop', category: 'Chat & Composer' },
  { keys: ['↑', '↓'], label: 'Navigate Palette or Popover Items', category: 'Chat & Composer' },

  { keys: ['⇧', 'Tab'], label: 'Cycle Approval / Workflow Mode', category: 'Modes & Review' },
  { keys: ['⌘', '⇧', 'F'], label: 'Fork Active Conversation', category: 'Modes & Review' },
  { keys: ['⌘', '⇧', 'C'], label: 'Compact Conversation Context', category: 'Modes & Review' },
  { keys: ['⌘', '⇧', 'E'], label: 'Export ATIF Trajectory', category: 'Modes & Review' },
];

const MODE_ENTRIES: Array<{ id: PaletteApprovalMode; label: string; desc: string }> = [
  { id: 'ask', label: 'Switch Mode: Ask', desc: 'Confirm every write, edit, command, and subagent' },
  { id: 'allowlist', label: 'Switch Mode: Allowlist', desc: 'Auto-run trusted allowlist rules, prompt otherwise' },
  { id: 'plan', label: 'Switch Mode: Plan', desc: 'Read-only planning with line comments & Proceed gate' },
  { id: 'explore', label: 'Switch Mode: Explore', desc: 'Read-only codebase exploration without file mutations' },
  { id: 'debug', label: 'Switch Mode: Debug', desc: 'Diagnostics and read-only inspection mode' },
  { id: 'turbo', label: 'Switch Mode: Turbo', desc: 'Fast-track workspace edits and shell commands' },
  { id: 'autonomous', label: 'Switch Mode: Autonomous', desc: 'Run all granted capabilities without per-call prompts' },
];

// ---------------------------------------------------------------------------
// Fuzzy Match & Highlight Helpers
// ---------------------------------------------------------------------------

function fuzzyScore(text: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t === q) return 1200;
  if (t.startsWith(q)) return 900 - (t.length - q.length);
  const direct = t.indexOf(q);
  if (direct !== -1) return 600 - direct * 2;

  let qi = 0;
  let score = 0;
  let last = -1;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      score += last === i - 1 ? 18 : 9;
      if (i === 0 || t[i - 1] === '/' || t[i - 1] === ' ' || t[i - 1] === '-' || t[i - 1] === '_' || t[i - 1] === '.') {
        score += 12;
      }
      last = i;
      qi++;
    }
  }
  return qi === q.length ? Math.max(1, score) : 0;
}

function highlightMatch(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark
        style={{
          background: 'var(--accent-soft)',
          color: 'var(--accent)',
          padding: '0 2px',
          borderRadius: 3,
          fontWeight: 650,
        }}
      >
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

// ---------------------------------------------------------------------------
// CommandPalette
// ---------------------------------------------------------------------------

export function CommandPalette({
  open,
  mode: controlledMode,
  onClose,
  onModeChange,
  sessions = [],
  activeSessionId,
  workspaceFiles = [],
  currentApprovalMode,
  currentTheme,
  onSearchSessions,
  onSelectSession,
  onOpenFile,
  onNewChat,
  onOpenInbox,
  onToggleSplitView,
  onToggleReviewDiff,
  onToggleFiles,
  onToggleTerminal,
  onToggleBrowserPreview,
  onTogglePlan,
  onToggleSubagents,
  onSwitchMode,
  onCompactContext,
  onForkChat,
  onExportAtif,
  onSetTheme,
  onOpenAutomations,
  onOpenConnectors,
  onOpenSettings,
  extraActions = [],
}: CommandPaletteProps) {
  const [internalMode, setInternalMode] = useState<CommandPaletteMode>(controlledMode ?? 'all');
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchSeqRef = useRef(0);

  const activeMode = controlledMode ?? internalMode;

  const setMode = (next: CommandPaletteMode) => {
    setInternalMode(next);
    onModeChange?.(next);
    setActiveIdx(0);
  };

  // Reset state & focus input when opened
  useEffect(() => {
    if (!open) return;
    setInternalMode(controlledMode ?? 'all');
    setQuery('');
    setActiveIdx(0);
    setSearchHits([]);
    setSearching(false);
    const id = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(id);
  }, [open, controlledMode]);

  // Debounced async full-text session search
  useEffect(() => {
    if (!open || !onSearchSessions || (activeMode !== 'all' && activeMode !== 'commands')) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void onSearchSessions(trimmed)
        .then(hits => {
          if (searchSeqRef.current === seq) {
            setSearchHits(Array.isArray(hits) ? hits : []);
            setSearching(false);
          }
        })
        .catch(() => {
          if (searchSeqRef.current === seq) {
            setSearchHits([]);
            setSearching(false);
          }
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, query, activeMode, onSearchSessions]);

  const normalizedFiles = useMemo(() => {
    return workspaceFiles
      .map(entry => (typeof entry === 'string' ? { path: entry, kind: 'file' as const } : entry))
      .filter(entry => entry.kind !== 'dir');
  }, [workspaceFiles]);

  // Build rows for current mode & query
  const rows = useMemo<PaletteRow[]>(() => {
    if (!open || activeMode === 'shortcuts') return [];
    const q = query.trim();
    const collected: PaletteRow[] = [];

    const addAction = (
      id: string,
      section: PaletteRow['section'],
      label: string,
      subtitle: string | undefined,
      icon: React.ReactNode,
      fn: (() => void) | undefined,
      opts?: { shortcut?: string; keywords?: string[]; active?: boolean; badge?: string },
    ) => {
      if (!fn) return;
      const hay = [label, subtitle ?? '', ...(opts?.keywords ?? [])].join(' ');
      const score = q ? Math.max(fuzzyScore(label, q) * 2, fuzzyScore(hay, q)) : 100;
      if (q && score <= 0) return;
      collected.push({
        id,
        section,
        label,
        subtitle,
        shortcut: opts?.shortcut,
        badge: opts?.badge,
        active: opts?.active,
        icon,
        score,
        run: () => {
          onClose();
          fn();
        },
      });
    };

    // 1. Actions & Views + Modes + Theme
    if (activeMode === 'all' || activeMode === 'commands') {
      addAction('act-new-chat', 'Actions & Views', 'New Chat', 'Start a fresh session in this workspace', <PlusIcon size={14} />, onNewChat, { shortcut: '⌘N', keywords: ['session', 'conversation', 'create'] });
      addAction('act-inbox', 'Actions & Views', 'Open Inbox', 'View pending approvals, questions, and notifications', <ActivityIcon size={14} />, onOpenInbox, { shortcut: '⌘I', keywords: ['notifications', 'approvals'] });
      addAction('act-split', 'Actions & Views', 'Split View', 'Toggle side-by-side multi-session split pane', <SidebarIcon size={14} />, onToggleSplitView, { shortcut: '⌘\\', keywords: ['dual', 'pane'] });
      addAction('act-diff', 'Actions & Views', 'Toggle Review / Diff', 'Inspect git diff hunks and pending workspace edits', <FileTextIcon size={14} />, onToggleReviewDiff, { shortcut: '⌘⇧D', keywords: ['git', 'changes', 'review'] });
      addAction('act-files', 'Actions & Views', 'Toggle Files', 'Show or hide the workspace file tree & editor', <FolderIcon size={14} />, onToggleFiles, { shortcut: '⌘B', keywords: ['explorer', 'tree', 'editor'] });
      addAction('act-terminal', 'Actions & Views', 'Toggle Terminal', 'Show or hide the integrated workspace terminal', <TerminalIcon size={14} />, onToggleTerminal, { shortcut: '⌃`', keywords: ['shell', 'console', 'pty'] });
      addAction('act-browser', 'Actions & Views', 'Toggle Browser / Preview', 'Open Browser Agent & localhost live preview', <SparklesIcon size={14} />, onToggleBrowserPreview, { shortcut: '⌘⇧B', keywords: ['web', 'localhost', 'playwright'] });
      addAction('act-plan', 'Actions & Views', 'Toggle Plan & Steps', 'Open Implementation Plan, Steps Checklist, and Swarm Board', <CheckListIcon size={14} />, onTogglePlan, { shortcut: '⌘⇧L', keywords: ['steps', 'tasks', 'swarm'] });
      addAction('act-subagents', 'Actions & Views', 'Toggle Subagents', 'Inspect running and completed subagent workers', <ZapIcon size={14} />, onToggleSubagents, { shortcut: '⌘⇧A', keywords: ['workers', 'delegation'] });
      addAction('act-compact', 'Actions & Views', 'Compact Context', 'Summarize older conversation turns to free context tokens', <SparklesIcon size={14} />, onCompactContext, { shortcut: '⌘⇧C', keywords: ['summarize', 'tokens'] });
      addAction('act-fork', 'Actions & Views', 'Fork Chat', 'Branch current conversation into a new session', <ForkIcon size={14} />, onForkChat, { shortcut: '⌘⇧F', keywords: ['branch', 'clone'] });
      addAction('act-atif', 'Actions & Views', 'Export ATIF', 'Export session trajectory in ATIF format', <DownloadIcon size={14} />, onExportAtif, { shortcut: '⌘⇧E', keywords: ['trajectory', 'download', 'json'] });
      addAction('act-automations', 'Actions & Views', 'Open Automations', 'Manage scheduled cron and one-off agent routines', <ActivityIcon size={14} />, onOpenAutomations, { keywords: ['schedule', 'cron', 'triggers'] });
      addAction('act-connectors', 'Actions & Views', 'Open Connectors', 'Configure MCP servers and external tool connectors', <PlugIcon size={14} />, onOpenConnectors, { keywords: ['mcp', 'tools'] });
      addAction('act-settings', 'Actions & Views', 'Open Settings', 'Models, voice, permissions, secrets, and receipts', <SettingsIcon size={14} />, onOpenSettings, { shortcut: '⌘,', keywords: ['preferences', 'config'] });

      if (onSwitchMode) {
        for (const m of MODE_ENTRIES) {
          addAction(
            `mode-${m.id}`,
            'Modes',
            m.label,
            m.desc,
            <ShieldIcon size={14} />,
            () => onSwitchMode(m.id),
            {
              keywords: ['mode', 'approval', 'permission', m.id],
              active: currentApprovalMode === m.id,
              badge: currentApprovalMode === m.id ? 'Active' : undefined,
            },
          );
        }
      }

      if (onSetTheme) {
        const themes: Array<{ id: PaletteTheme; label: string; icon: React.ReactNode }> = [
          { id: 'system', label: 'Theme: System', icon: <SparklesIcon size={14} /> },
          { id: 'dark', label: 'Theme: Warm Dark', icon: <MoonIcon size={14} /> },
          { id: 'light', label: 'Theme: Warm Parchment Light', icon: <SunIcon size={14} /> },
        ];
        for (const t of themes) {
          addAction(
            `theme-${t.id}`,
            'Theme',
            t.label,
            `Switch Studio appearance to ${t.id}`,
            t.icon,
            () => onSetTheme(t.id),
            {
              keywords: ['appearance', 'color', 'theme', t.id],
              active: currentTheme === t.id,
              badge: currentTheme === t.id ? 'Active' : undefined,
            },
          );
        }
      }

      for (const extra of extraActions) {
        addAction(
          `extra-${extra.id}`,
          'Actions & Views',
          extra.label,
          extra.description,
          <SparklesIcon size={14} />,
          extra.onSelect,
          {
            shortcut: extra.shortcut,
            keywords: extra.keywords,
            active: extra.active,
            badge: extra.active ? 'Active' : extra.group,
          },
        );
      }
    }

    // 2. Chats & Full-Text Search (in 'all' mode)
    if (activeMode === 'all' && onSelectSession) {
      const matchedSessions = sessions
        .map(s => {
          const title = s.title || s.runId;
          const score = q
            ? Math.max(fuzzyScore(title, q) * 2, fuzzyScore(s.preview || '', q), fuzzyScore(s.runId, q))
            : 50;
          return { s, title, score };
        })
        .filter(x => !q || x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, q ? 8 : 5);

      for (const { s, title, score } of matchedSessions) {
        collected.push({
          id: `chat-${s.runId}`,
          section: 'Chats',
          label: title,
          subtitle: s.preview || `${s.eventCount} events`,
          badge: s.runId === activeSessionId ? 'Current' : undefined,
          active: s.runId === activeSessionId,
          icon: <MessageIcon size={14} />,
          score,
          run: () => {
            onClose();
            onSelectSession(s.runId);
          },
        });
      }

      if (q.length >= 2 && searchHits.length > 0) {
        const seen = new Set(matchedSessions.map(m => m.s.runId));
        for (const hit of searchHits.slice(0, 10)) {
          collected.push({
            id: `fts-${hit.sessionId}-${hit.matchedAt}`,
            section: 'Full-Text Matches',
            label: hit.title || hit.sessionId,
            subtitle: hit.snippet,
            badge: seen.has(hit.sessionId) ? 'Message match' : 'Full-text',
            icon: <SearchIcon size={14} />,
            score: 420,
            run: () => {
              onClose();
              onSelectSession(hit.sessionId);
            },
          });
        }
      }
    }

    // 3. Workspace Files ('files' or 'all' mode)
    if ((activeMode === 'files' || activeMode === 'all') && onOpenFile) {
      const maxFiles = activeMode === 'files' ? 40 : q ? 10 : 6;
      const matchedFiles = normalizedFiles
        .map(f => ({ f, score: q ? fuzzyScore(f.path, q) : 40 }))
        .filter(x => !q || x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, maxFiles);

      for (const { f, score } of matchedFiles) {
        const base = f.path.split('/').pop() ?? f.path;
        const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
        collected.push({
          id: `file-${f.path}`,
          section: 'Files',
          label: base,
          subtitle: dir || 'workspace root',
          icon: <FileTextIcon size={14} />,
          score,
          run: () => {
            onClose();
            onOpenFile(f.path);
          },
        });
      }
    }

    // If user typed a query, sort within sections by score while keeping sections grouped cleanly
    return collected;
  }, [
    open,
    activeMode,
    query,
    sessions,
    activeSessionId,
    searchHits,
    normalizedFiles,
    currentApprovalMode,
    currentTheme,
    onClose,
    onSelectSession,
    onOpenFile,
    onNewChat,
    onOpenInbox,
    onToggleSplitView,
    onToggleReviewDiff,
    onToggleFiles,
    onToggleTerminal,
    onToggleBrowserPreview,
    onTogglePlan,
    onToggleSubagents,
    onSwitchMode,
    onCompactContext,
    onForkChat,
    onExportAtif,
    onSetTheme,
    onOpenAutomations,
    onOpenConnectors,
    onOpenSettings,
    extraActions,
  ]);

  // Group rows by section preserving order
  const groupedSections = useMemo(() => {
    const groups: Array<{ section: PaletteRow['section']; items: Array<{ row: PaletteRow; flatIdx: number }> }> = [];
    const byName = new Map<PaletteRow['section'], Array<{ row: PaletteRow; flatIdx: number }>>();
    rows.forEach((row, flatIdx) => {
      let arr = byName.get(row.section);
      if (!arr) {
        arr = [];
        byName.set(row.section, arr);
        groups.push({ section: row.section, items: arr });
      }
      arr.push({ row, flatIdx });
    });
    return groups;
  }, [rows]);

  // Filtered shortcuts for '?' cheatsheet tab
  const filteredShortcuts = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matching = q
      ? SHORTCUTS_LIST.filter(
          s =>
            s.label.toLowerCase().includes(q) ||
            s.category.toLowerCase().includes(q) ||
            s.keys.join('').toLowerCase().includes(q),
        )
      : SHORTCUTS_LIST;
    const byCat = new Map<ShortcutEntry['category'], ShortcutEntry[]>();
    for (const s of matching) {
      const arr = byCat.get(s.category) ?? [];
      arr.push(s);
      byCat.set(s.category, arr);
    }
    return Array.from(byCat.entries());
  }, [query]);

  // Clamp active index
  useEffect(() => {
    setActiveIdx(prev => (rows.length === 0 ? 0 : Math.min(prev, rows.length - 1)));
  }, [rows.length]);

  // Scroll active item into view
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx]);

  // Keyboard navigation
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (activeMode === 'shortcuts' || rows.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx(prev => (prev + 1) % rows.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx(prev => (prev - 1 + rows.length) % rows.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        rows[activeIdx]?.run();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, activeMode, rows, activeIdx, onClose]);

  if (!open) return null;

  const placeholder =
    activeMode === 'files'
      ? 'Fuzzy find workspace files…'
      : activeMode === 'commands'
        ? 'Type a command, view, mode, or theme…'
        : activeMode === 'shortcuts'
          ? 'Filter keyboard shortcuts…'
          : 'Search commands, chats, message text, or workspace files…';

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      style={{ alignItems: 'flex-start', paddingTop: '9vh' }}
      onClick={onClose}
    >
      <div
        className="modal-card"
        style={{
          maxWidth: 660,
          padding: 0,
          gap: 0,
          overflow: 'hidden',
          maxHeight: '78vh',
          display: 'flex',
          flexDirection: 'column',
        }}
        onClick={e => e.stopPropagation()}
      >
        {/* Search Input Row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '12px 14px',
            borderBottom: '1px solid var(--border-soft)',
            background: 'var(--surface)',
          }}
        >
          <span style={{ color: 'var(--muted)', display: 'flex', flexShrink: 0 }}>
            <SearchIcon size={16} />
          </span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder={placeholder}
            aria-label="Command palette search"
            style={{
              flex: 1,
              minWidth: 0,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'var(--text)',
              fontSize: 14,
            }}
          />
          {searching && (
            <span style={{ fontSize: 11, color: 'var(--info)', whiteSpace: 'nowrap' }}>
              Searching…
            </span>
          )}
          {query && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              style={{ padding: 4 }}
            >
              <XIcon size={13} />
            </button>
          )}
          <kbd
            style={{
              fontFamily: 'var(--mono)',
              fontSize: 10.5,
              padding: '2px 6px',
              borderRadius: 5,
              background: 'var(--surface-alt)',
              border: '1px solid var(--border)',
              color: 'var(--muted)',
            }}
          >
            Esc
          </kbd>
        </div>

        {/* Category Tabs */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '7px 12px',
            borderBottom: '1px solid var(--border-soft)',
            background: 'var(--surface-alt)',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <div className="modal-tabs" role="tablist" aria-label="Palette categories" style={{ gap: 4 }}>
            {(
              [
                { id: 'all', label: 'All', hint: '⌘K' },
                { id: 'commands', label: 'Commands', hint: '⌘⇧P' },
                { id: 'files', label: 'Files', hint: '⌘P' },
                { id: 'shortcuts', label: 'Shortcuts', hint: '?' },
              ] as const
            ).map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeMode === tab.id}
                className={`modal-tab${activeMode === tab.id ? ' active' : ''}`}
                style={{ padding: '4px 9px', fontSize: 12 }}
                onClick={() => setMode(tab.id)}
              >
                <span>{tab.label}</span>
                <span style={{ fontFamily: 'var(--mono)', fontSize: 10, color: 'var(--muted)' }}>
                  {tab.hint}
                </span>
              </button>
            ))}
          </div>

          <span style={{ fontSize: 11, color: 'var(--muted)' }}>
            {activeMode === 'shortcuts'
              ? `${SHORTCUTS_LIST.length} shortcuts`
              : `${rows.length} ${rows.length === 1 ? 'result' : 'results'}`}
          </span>
        </div>

        {/* Body */}
        <div
          ref={listRef}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: activeMode === 'shortcuts' ? 14 : '8px 8px 10px',
          }}
        >
          {activeMode === 'shortcuts' ? (
            filteredShortcuts.length === 0 ? (
              <div style={{ padding: 28, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
                No keyboard shortcuts match &ldquo;{query}&rdquo;.
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                  gap: 14,
                }}
              >
                {filteredShortcuts.map(([category, items]) => (
                  <div
                    key={category}
                    style={{
                      background: 'var(--surface-alt)',
                      border: '1px solid var(--border-soft)',
                      borderRadius: 10,
                      padding: '10px 12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 7,
                    }}
                  >
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        letterSpacing: '0.06em',
                        color: 'var(--accent)',
                        paddingBottom: 4,
                        borderBottom: '1px solid var(--border-soft)',
                      }}
                    >
                      {category}
                    </div>
                    {items.map(item => (
                      <div
                        key={`${category}-${item.label}`}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          fontSize: 12.2,
                        }}
                      >
                        <span style={{ color: 'var(--text-2)' }}>{item.label}</span>
                        <span style={{ display: 'inline-flex', gap: 3, flexShrink: 0 }}>
                          {item.keys.map((k, kIdx) => (
                            <kbd
                              key={kIdx}
                              style={{
                                fontFamily: 'var(--mono)',
                                fontSize: 10.5,
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: 5,
                                background: 'var(--surface)',
                                border: '1px solid var(--border)',
                                color: 'var(--text)',
                              }}
                            >
                              {k}
                            </kbd>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )
          ) : groupedSections.length === 0 ? (
            <div style={{ padding: 32, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
              {searching
                ? 'Searching session history…'
                : query
                  ? `No matches found for "${query}".`
                  : 'Nothing available in this category yet.'}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {groupedSections.map(group => (
                <div key={group.section} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.06em',
                      color: 'var(--muted)',
                      padding: '4px 10px 2px',
                    }}
                  >
                    {group.section}
                  </div>
                  {group.items.map(({ row, flatIdx }) => {
                    const isFocused = flatIdx === activeIdx;
                    return (
                      <button
                        key={row.id}
                        type="button"
                        data-palette-idx={flatIdx}
                        onMouseEnter={() => setActiveIdx(flatIdx)}
                        onClick={row.run}
                        style={{
                          width: '100%',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: 'none',
                          background: isFocused ? 'var(--accent-soft)' : 'transparent',
                          color: 'var(--text)',
                          cursor: 'pointer',
                          textAlign: 'left',
                        }}
                      >
                        <span
                          style={{
                            color: isFocused ? 'var(--accent)' : 'var(--muted)',
                            display: 'flex',
                            flexShrink: 0,
                          }}
                        >
                          {row.icon}
                        </span>
                        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                          <span
                            style={{
                              fontSize: 13,
                              fontWeight: isFocused || row.active ? 600 : 500,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {highlightMatch(row.label, query)}
                          </span>
                          {row.subtitle && (
                            <span
                              style={{
                                fontSize: 11.5,
                                color: 'var(--muted)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {highlightMatch(row.subtitle, query)}
                            </span>
                          )}
                        </div>
                        {row.badge && (
                          <span className={`badge${row.active ? ' allow' : ''}`} style={{ fontSize: 10.5 }}>
                            {row.badge}
                          </span>
                        )}
                        {row.shortcut && (
                          <kbd
                            style={{
                              fontFamily: 'var(--mono)',
                              fontSize: 10.5,
                              padding: '1px 6px',
                              borderRadius: 5,
                              background: 'var(--surface-alt)',
                              border: '1px solid var(--border)',
                              color: 'var(--muted)',
                              flexShrink: 0,
                            }}
                          >
                            {row.shortcut}
                          </kbd>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer Hints */}
        <div
          style={{
            padding: '7px 14px',
            borderTop: '1px solid var(--border-soft)',
            background: 'var(--surface-alt)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 11,
            color: 'var(--muted)',
          }}
        >
          <span>↑↓ Navigate · Enter Run · Esc Close</span>
          {onSearchSessions && activeMode === 'all' && (
            <span>Type 2+ chars for full-text chat search</span>
          )}
        </div>
      </div>
    </div>
  );
}
