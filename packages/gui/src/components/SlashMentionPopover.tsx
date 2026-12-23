import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummaryDto, SkillIndexDto } from '../types';
import {
  FileTextIcon,
  FolderIcon,
  MessageIcon,
  PlugIcon,
  ShieldIcon,
  SparklesIcon,
  TerminalIcon,
} from './Icons';

// ---------------------------------------------------------------------------
// Exported Types & Constants
// ---------------------------------------------------------------------------

export interface SlashCommandDef {
  name: string;
  description: string;
  category: 'mode' | 'session' | 'workflow' | 'pane' | 'skill';
  argHint?: string;
  badge?: string;
}

export type MentionKind =
  | 'file'
  | 'folder'
  | 'git'
  | 'diff'
  | 'terminal'
  | 'conversation'
  | 'mcp'
  | 'rule';

export interface MentionItem {
  id: string;
  kind: MentionKind;
  label: string;
  insertText: string;
  description?: string;
  detail?: string;
}

export interface ComposerTrigger {
  kind: 'slash' | 'mention';
  query: string;
  startIndex: number;
}

export const SLASH_COMMANDS: SlashCommandDef[] = [
  { name: 'plan', description: 'Switch to Plan mode (read-only planning + Proceed gate)', category: 'mode', badge: 'Mode' },
  { name: 'explore', description: 'Switch to Explore mode (read-only codebase discovery)', category: 'mode', badge: 'Mode' },
  { name: 'debug', description: 'Switch to Debug mode (read + diagnostics without edits)', category: 'mode', badge: 'Mode' },
  { name: 'ask', description: 'Switch to Ask every time approval mode', category: 'mode', badge: 'Mode' },
  { name: 'allowlist', description: 'Switch to Allowlist approval mode', category: 'mode', badge: 'Mode' },
  { name: 'compact', description: 'Summarize older turns to free up context window', category: 'session', argHint: '[focus]' },
  { name: 'clear', description: 'Clear current conversation and start fresh', category: 'session' },
  { name: 'rewind', description: 'Rewind workspace edits back to a prior receipt/turn', category: 'session' },
  { name: 'fork', description: 'Fork this conversation into a new branch', category: 'session' },
  { name: 'goal', description: 'Run an autonomous multi-step goal with verification', category: 'workflow', argHint: '<objective>' },
  { name: 'btw', description: 'Ask a quick side question without altering the main thread', category: 'workflow', argHint: '<question>' },
  { name: 'schedule', description: 'Schedule a recurring or one-off automation task', category: 'workflow', argHint: '<cron or time>' },
  { name: 'browser', description: 'Open the live Browser Agent & Localhost Preview pane', category: 'pane' },
  { name: 'subagent', description: 'Delegate a focused task to a subagent worker', category: 'workflow', argHint: '<goal>' },
  { name: 'diff', description: 'Open the Git Diff & Review Changes pane', category: 'pane' },
  { name: 'terminal', description: 'Toggle the integrated workspace terminal', category: 'pane' },
  { name: 'usage', description: 'Show session token usage, context fill, and estimated cost', category: 'session' },
];

export interface SlashMentionPopoverProps {
  trigger: ComposerTrigger | null;
  skills?: SkillIndexDto[];
  workspaceFiles?: string[];
  sessions?: SessionSummaryDto[];
  connectors?: Array<{ name: string; description?: string; status?: string }>;
  rules?: Array<{ id: string; label: string; description?: string }>;
  onSelectCommand: (cmd: SlashCommandDef, trigger: ComposerTrigger) => void;
  onSelectMention: (item: MentionItem, trigger: ComposerTrigger) => void;
  onDismiss: () => void;
  /** Set true if parent handles Arrow/Tab/Enter/Escape manually. Defaults to false (popover listens automatically). */
  disableGlobalKeydown?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

// ---------------------------------------------------------------------------
// Trigger Detection Helper
// ---------------------------------------------------------------------------

/**
 * Detect whether the cursor is currently inside a `/` slash command or `@` mention token.
 * - `/` triggers only at the start of the composer (ignoring leading whitespace) or start of a line,
 *   so URLs and file paths like `src/app.ts` never trigger falsely.
 * - `@` triggers at the start of text or after whitespace / opening delimiter, so emails never trigger falsely.
 */
export function detectComposerTrigger(text: string, cursorPos: number): ComposerTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);

  // Slash command at start of input or start of current line (no whitespace in command name)
  const slashMatch = before.match(/(?:^|\n)([ \t]*)\/([^\s]*)$/);
  if (slashMatch) {
    const query = slashMatch[2] ?? '';
    const startIndex = safeCursor - query.length - 1;
    return { kind: 'slash', query, startIndex };
  }

  // @-mention at start of input or preceded by whitespace / opening punctuation
  const mentionMatch = before.match(/(?:^|[\s([{"'])@([^\s]*)$/);
  if (mentionMatch) {
    const query = mentionMatch[1] ?? '';
    const startIndex = safeCursor - query.length - 1;
    return { kind: 'mention', query, startIndex };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Fuzzy Scoring Helper
// ---------------------------------------------------------------------------

function fuzzyScore(candidate: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const target = candidate.toLowerCase();
  if (target === q) return 1000;
  if (target.startsWith(q)) return 800 - (target.length - q.length);
  const idx = target.indexOf(q);
  if (idx !== -1) return 500 - idx * 2;

  let qi = 0;
  let score = 0;
  let prevMatch = -1;
  for (let ti = 0; ti < target.length && qi < q.length; ti++) {
    if (target[ti] === q[qi]) {
      score += prevMatch === ti - 1 ? 15 : 8;
      if (ti === 0 || target[ti - 1] === '/' || target[ti - 1] === '-' || target[ti - 1] === '_' || target[ti - 1] === '.') {
        score += 10;
      }
      prevMatch = ti;
      qi++;
    }
  }
  return qi === q.length ? Math.max(1, score) : 0;
}

const CORE_MENTION_ITEMS: MentionItem[] = [
  { id: 'cat-file', kind: 'file', label: '@file', insertText: '@file:', description: 'Attach a workspace file to context' },
  { id: 'cat-folder', kind: 'folder', label: '@folder', insertText: '@folder:', description: 'Reference a workspace directory' },
  { id: 'cat-git', kind: 'git', label: '@git', insertText: '@git ', description: 'Include current git status & branch context' },
  { id: 'cat-diff', kind: 'diff', label: '@diff', insertText: '@diff ', description: 'Include uncommitted git diff hunks' },
  { id: 'cat-terminal', kind: 'terminal', label: '@terminal', insertText: '@terminal ', description: 'Include recent integrated terminal output' },
  { id: 'cat-conversation', kind: 'conversation', label: '@conversation', insertText: '@conversation:', description: 'Reference another chat session' },
  { id: 'cat-mcp', kind: 'mcp', label: '@mcp', insertText: '@mcp:', description: 'Target a connected MCP server or tool' },
  { id: 'cat-rule', kind: 'rule', label: '@rule', insertText: '@rule:', description: 'Reference a Grantbound policy or AGENTS rule' },
];

function MentionIcon({ kind }: { kind: MentionKind }) {
  switch (kind) {
    case 'folder':
      return <FolderIcon size={13} />;
    case 'terminal':
      return <TerminalIcon size={13} />;
    case 'conversation':
      return <MessageIcon size={13} />;
    case 'mcp':
      return <PlugIcon size={13} />;
    case 'rule':
      return <ShieldIcon size={13} />;
    case 'git':
    case 'diff':
      return <SparklesIcon size={13} />;
    default:
      return <FileTextIcon size={13} />;
  }
}

// ---------------------------------------------------------------------------
// SlashMentionPopover
// ---------------------------------------------------------------------------

export function SlashMentionPopover({
  trigger,
  skills = [],
  workspaceFiles = [],
  sessions = [],
  connectors = [],
  rules = [],
  onSelectCommand,
  onSelectMention,
  onDismiss,
  disableGlobalKeydown = false,
  className,
  style,
}: SlashMentionPopoverProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Compute slash command results
  const commandResults = useMemo<SlashCommandDef[]>(() => {
    if (!trigger || trigger.kind !== 'slash') return [];
    const builtInNames = new Set(SLASH_COMMANDS.map(c => c.name));
    const skillCommands: SlashCommandDef[] = skills
      .filter(s => s.name && !builtInNames.has(s.name))
      .map(s => ({
        name: s.name,
        description: s.description || `Run skill ${s.name}`,
        category: 'skill' as const,
        badge: 'Skill',
      }));
    const all = [...SLASH_COMMANDS, ...skillCommands];
    const q = trigger.query.trim();
    if (!q) return all;
    return all
      .map(cmd => ({
        cmd,
        score: Math.max(fuzzyScore(cmd.name, q) * 2, fuzzyScore(cmd.description, q)),
      }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.cmd);
  }, [trigger, skills]);

  // Derive unique workspace folders from workspaceFiles
  const workspaceFolders = useMemo(() => {
    const dirs = new Set<string>();
    for (const file of workspaceFiles) {
      const clean = file.replace(/^\/+/, '');
      const parts = clean.split('/');
      for (let i = 1; i < parts.length; i++) {
        dirs.add(parts.slice(0, i).join('/'));
      }
    }
    return Array.from(dirs).sort();
  }, [workspaceFiles]);

  // Compute @-mention results
  const mentionResults = useMemo<MentionItem[]>(() => {
    if (!trigger || trigger.kind !== 'mention') return [];
    const rawQ = trigger.query;
    const lowerQ = rawQ.toLowerCase();

    // Scoped prefixes: @file:..., @folder:..., @conversation:..., @mcp:..., @rule:...
    if (lowerQ.startsWith('file:')) {
      const sub = rawQ.slice(5);
      return workspaceFiles
        .map(f => ({ f, score: fuzzyScore(f, sub) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 14)
        .map(({ f }) => {
          const base = f.split('/').pop() ?? f;
          return {
            id: `file:${f}`,
            kind: 'file' as const,
            label: base,
            insertText: `@file:${f} `,
            description: f,
          };
        });
    }

    if (lowerQ.startsWith('folder:')) {
      const sub = rawQ.slice(7);
      return workspaceFolders
        .map(dir => ({ dir, score: fuzzyScore(dir, sub) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 14)
        .map(({ dir }) => ({
          id: `folder:${dir}`,
          kind: 'folder' as const,
          label: `${dir}/`,
          insertText: `@folder:${dir} `,
          description: 'Workspace folder',
        }));
    }

    if (lowerQ.startsWith('conversation:')) {
      const sub = rawQ.slice(13);
      return sessions
        .map(s => ({
          s,
          score: Math.max(fuzzyScore(s.title || s.runId, sub), fuzzyScore(s.preview || '', sub)),
        }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12)
        .map(({ s }) => ({
          id: `conversation:${s.runId}`,
          kind: 'conversation' as const,
          label: s.title || s.runId,
          insertText: `@conversation:${s.runId} `,
          description: s.preview || s.runId,
        }));
    }

    if (lowerQ.startsWith('mcp:')) {
      const sub = rawQ.slice(4);
      return connectors
        .map(c => ({ c, score: fuzzyScore(c.name, sub) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12)
        .map(({ c }) => ({
          id: `mcp:${c.name}`,
          kind: 'mcp' as const,
          label: c.name,
          insertText: `@mcp:${c.name} `,
          description: c.description || c.status || 'MCP Connector',
        }));
    }

    if (lowerQ.startsWith('rule:')) {
      const sub = rawQ.slice(5);
      return rules
        .map(r => ({ r, score: Math.max(fuzzyScore(r.label, sub), fuzzyScore(r.id, sub)) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12)
        .map(({ r }) => ({
          id: `rule:${r.id}`,
          kind: 'rule' as const,
          label: r.label,
          insertText: `@rule:${r.id} `,
          description: r.description || r.id,
        }));
    }

    // General @ query: combine matching core categories + fuzzy workspace files
    const matchedCategories = CORE_MENTION_ITEMS.map(item => ({
      item,
      score: Math.max(fuzzyScore(item.label.slice(1), rawQ) * 2, fuzzyScore(item.description || '', rawQ)),
    }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(x => x.item);

    const matchedFiles: MentionItem[] = rawQ.trim()
      ? workspaceFiles
          .map(f => ({ f, score: fuzzyScore(f, rawQ) }))
          .filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 8)
          .map(({ f }) => ({
            id: `file:${f}`,
            kind: 'file' as const,
            label: f.split('/').pop() ?? f,
            insertText: `@file:${f} `,
            description: f,
            detail: 'File',
          }))
      : [];

    return [...matchedCategories, ...matchedFiles];
  }, [trigger, workspaceFiles, workspaceFolders, sessions, connectors, rules]);

  const itemCount = trigger?.kind === 'slash' ? commandResults.length : mentionResults.length;

  // Reset active highlight when trigger or results change
  useEffect(() => {
    setActiveIndex(0);
  }, [trigger?.kind, trigger?.query, itemCount]);

  // Keep active row scrolled into view
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(`[data-popover-idx="${activeIndex}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  // Keyboard navigation while composer textarea keeps focus
  useEffect(() => {
    if (!trigger || disableGlobalKeydown) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onDismiss();
        return;
      }
      if (itemCount === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex(prev => (prev + 1) % itemCount);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex(prev => (prev - 1 + itemCount) % itemCount);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        if (trigger.kind === 'slash') {
          const chosen = commandResults[activeIndex];
          if (chosen) onSelectCommand(chosen, trigger);
        } else {
          const chosen = mentionResults[activeIndex];
          if (chosen) onSelectMention(chosen, trigger);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    trigger,
    disableGlobalKeydown,
    itemCount,
    activeIndex,
    commandResults,
    mentionResults,
    onSelectCommand,
    onSelectMention,
    onDismiss,
  ]);

  if (!trigger) return null;

  return (
    <div
      role="listbox"
      aria-label={trigger.kind === 'slash' ? 'Slash commands' : 'Context mentions'}
      className={className}
      style={{
        position: 'absolute',
        bottom: 'calc(100% + 8px)',
        left: 0,
        right: 0,
        maxWidth: 520,
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 12,
        boxShadow: 'var(--shadow)',
        zIndex: 80,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        ...style,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 11px',
          borderBottom: '1px solid var(--border-soft)',
          background: 'var(--surface-alt)',
          fontSize: 11,
          color: 'var(--muted)',
        }}
      >
        <span style={{ fontWeight: 650, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {trigger.kind === 'slash' ? 'Slash Commands & Skills' : 'Mention Context'}
        </span>
        <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5 }}>
          ↑↓ navigate · Tab/Enter select · Esc close
        </span>
      </div>

      {/* Results List */}
      <div
        ref={listRef}
        style={{
          maxHeight: 270,
          overflowY: 'auto',
          padding: 5,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        }}
      >
        {itemCount === 0 ? (
          <div style={{ padding: '14px 10px', textAlign: 'center', fontSize: 12.5, color: 'var(--muted)' }}>
            No matches for{' '}
            <code style={{ color: 'var(--text)' }}>
              {trigger.kind === 'slash' ? '/' : '@'}
              {trigger.query}
            </code>
          </div>
        ) : trigger.kind === 'slash' ? (
          commandResults.map((cmd, idx) => {
            const active = idx === activeIndex;
            return (
              <button
                key={cmd.name}
                type="button"
                role="option"
                aria-selected={active}
                data-popover-idx={idx}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseDown={e => {
                  // Prevent textarea blur before selection completes
                  e.preventDefault();
                  onSelectCommand(cmd, trigger);
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  width: '100%',
                  padding: '7px 9px',
                  borderRadius: 8,
                  border: 'none',
                  background: active ? 'var(--accent-soft)' : 'transparent',
                  color: 'var(--text)',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span
                      style={{
                        fontFamily: 'var(--mono)',
                        fontSize: 12.5,
                        fontWeight: 650,
                        color: active ? 'var(--accent)' : 'var(--text)',
                      }}
                    >
                      /{cmd.name}
                    </span>
                    {cmd.argHint && (
                      <span style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)' }}>
                        {cmd.argHint}
                      </span>
                    )}
                  </div>
                  <span
                    style={{
                      fontSize: 11.8,
                      color: 'var(--text-2)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {cmd.description}
                  </span>
                </div>
                {cmd.badge && (
                  <span
                    className={`badge${cmd.category === 'skill' ? ' info' : ''}`}
                    style={{ fontSize: 10.5, flexShrink: 0 }}
                  >
                    {cmd.badge}
                  </span>
                )}
              </button>
            );
          })
        ) : (
          mentionResults.map((item, idx) => {
            const active = idx === activeIndex;
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={active}
                data-popover-idx={idx}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseDown={e => {
                  e.preventDefault();
                  onSelectMention(item, trigger);
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  width: '100%',
                  padding: '7px 9px',
                  borderRadius: 8,
                  border: 'none',
                  background: active ? 'var(--accent-soft)' : 'transparent',
                  color: 'var(--text)',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span style={{ color: active ? 'var(--accent)' : 'var(--muted)', display: 'flex', flexShrink: 0 }}>
                  <MentionIcon kind={item.kind} />
                </span>
                <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
                  <span
                    style={{
                      fontSize: 12.5,
                      fontWeight: 600,
                      fontFamily: item.label.startsWith('@') ? 'var(--mono)' : 'var(--sans)',
                      color: active ? 'var(--accent)' : 'var(--text)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {item.label}
                  </span>
                  {item.description && (
                    <span
                      style={{
                        fontSize: 11.5,
                        color: 'var(--muted)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {item.description}
                    </span>
                  )}
                </div>
                {item.detail && (
                  <span className="badge" style={{ fontSize: 10.5, flexShrink: 0 }}>
                    {item.detail}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
