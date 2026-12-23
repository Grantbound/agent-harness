import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { safeHttpUrl } from '../api';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  ForkIcon,
  MessageIcon,
  PlusIcon,
  RefreshIcon,
  SendIcon,
  UndoIcon,
  XIcon,
} from './Icons';

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
  patch: string;
}

export type ParsedFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'unmerged';

export interface ParsedFileDiff {
  path: string;
  oldPath: string | null;
  status: ParsedFileStatus;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  rawHeader: string;
  rawPatch: string;
}

export interface GitStatusFile {
  path: string;
  oldPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  statusCode: string;
}

export interface GitStatusDetailed {
  root: string;
  branch: string;
  headCommit: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  clean: boolean;
  staged: GitStatusFile[];
  unstaged: GitStatusFile[];
  untracked: GitStatusFile[];
  conflicted: GitStatusFile[];
  files: GitStatusFile[];
}

export type GitDiffScope = 'uncommitted' | 'staged' | 'branch' | 'commit';

export interface GitWorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
  branchRef: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
  pruneReason?: string;
  isMain: boolean;
}

export interface GitBranchInfo {
  name: string;
  ref: string;
  current: boolean;
  isRemote: boolean;
  commit: string;
  upstream: string | null;
  track: string | null;
  subject: string;
}

export interface DiffInlineComment {
  id: string;
  filePath: string;
  lineNumber: number;
  side: 'old' | 'new';
  lineContent: string;
  comment: string;
  createdAt: string;
}

export interface ReviewDiffPaneProps {
  status: GitStatusDetailed | null;
  diffs: ParsedFileDiff[];
  scope: GitDiffScope;
  onChangeScope: (scope: GitDiffScope) => void;
  branches: GitBranchInfo[];
  worktrees: GitWorktreeInfo[];
  activeWorktreePath?: string | null;
  loading?: boolean;
  error?: string | null;
  onRefresh: () => Promise<void> | void;
  onCheckoutBranch?: (branch: string, create?: boolean) => Promise<void> | void;
  onStageFile?: (path: string) => Promise<void> | void;
  onUnstageFile?: (path: string) => Promise<void> | void;
  onDiscardFile?: (path: string) => Promise<void> | void;
  onStageHunk?: (path: string, patch: string) => Promise<void> | void;
  onCreateWorktree?: (opts: { name?: string; branch?: string; createBranch?: boolean }) => Promise<void> | void;
  onSelectSessionWorktree?: (worktreePath: string | null) => Promise<void> | void;
  onMergeWorktree?: (
    worktreePath: string,
    opts: { strategy: 'merge' | 'squash'; removeAfterMerge?: boolean },
  ) => Promise<void> | void;
  onRemoveWorktree?: (
    worktreePath: string,
    opts?: { force?: boolean; deleteBranch?: boolean },
  ) => Promise<void> | void;
  onCommit?: (message: string, opts?: { amend?: boolean }) => Promise<void> | void;
  onPush?: (opts?: { setUpstream?: boolean }) => Promise<void> | void;
  onCreatePr?: (opts: {
    title: string;
    body?: string;
    base?: string;
    draft?: boolean;
  }) => Promise<{ url?: string } | void> | void;
  onSendReviewComments?: (formattedPrompt: string, comments: DiffInlineComment[]) => Promise<void> | void;
  onOpenFile?: (path: string) => void;
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

interface CommentTarget {
  filePath: string;
  side: 'old' | 'new';
  lineNumber: number;
  lineContent: string;
}

function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === 'context') {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === 'del') {
      dels.push(lines[i]!);
      i++;
    }
    while (i < lines.length && lines[i]!.kind === 'add') {
      adds.push(lines[i]!);
      i++;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }
  return rows;
}

function statusBadgeInfo(
  status: ParsedFileStatus,
  isUntracked: boolean,
): { letter: string; color: string; bg: string; label: string } {
  if (isUntracked) {
    return { letter: '?', color: 'var(--info)', bg: 'var(--info-soft)', label: 'Untracked' };
  }
  switch (status) {
    case 'added':
      return { letter: 'A', color: 'var(--success, var(--allow))', bg: 'var(--success-soft, var(--allow-soft))', label: 'Added' };
    case 'deleted':
      return { letter: 'D', color: 'var(--danger)', bg: 'var(--danger-soft)', label: 'Deleted' };
    case 'renamed':
      return { letter: 'R', color: 'var(--info)', bg: 'var(--info-soft)', label: 'Renamed' };
    case 'copied':
      return { letter: 'C', color: 'var(--info)', bg: 'var(--info-soft)', label: 'Copied' };
    case 'unmerged':
      return { letter: 'U', color: 'var(--danger)', bg: 'var(--danger-soft)', label: 'Unmerged' };
    case 'modified':
    case 'typechange':
    default:
      return { letter: 'M', color: 'var(--warn)', bg: 'var(--warn-soft)', label: 'Modified' };
  }
}

export function formatReviewCommentsPrompt(comments: DiffInlineComment[]): string {
  const byFile = new Map<string, DiffInlineComment[]>();
  for (const c of comments) {
    const list = byFile.get(c.filePath) ?? [];
    list.push(c);
    byFile.set(c.filePath, list);
  }
  const sections: string[] = [
    `Please address the following ${comments.length} code review comment${comments.length === 1 ? '' : 's'}:`,
  ];
  for (const [filePath, list] of byFile.entries()) {
    sections.push(`\n### ${filePath}`);
    const sorted = [...list].sort((a, b) => a.lineNumber - b.lineNumber);
    for (const item of sorted) {
      const sideTag = item.side === 'old' ? 'old line' : 'line';
      const snippet = item.lineContent.trim();
      sections.push(
        `- **${filePath}:${item.lineNumber}** (${sideTag})${snippet ? ` \`${snippet.slice(0, 120)}\`` : ''}:\n  ${item.comment}`,
      );
    }
  }
  return sections.join('\n');
}

function makeCommentId(): string {
  return `cmt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function shortBasename(p: string): string {
  const clean = p.replace(/[/\\]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function ReviewDiffPane({
  status,
  diffs,
  scope,
  onChangeScope,
  branches,
  worktrees,
  activeWorktreePath = null,
  loading = false,
  error = null,
  onRefresh,
  onCheckoutBranch,
  onStageFile,
  onUnstageFile,
  onDiscardFile,
  onStageHunk,
  onCreateWorktree,
  onSelectSessionWorktree,
  onMergeWorktree,
  onRemoveWorktree,
  onCommit,
  onPush,
  onCreatePr,
  onSendReviewComments,
  onOpenFile,
}: ReviewDiffPaneProps) {
  const [viewMode, setViewMode] = useState<'unified' | 'split'>('unified');
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [fileFilter, setFileFilter] = useState('');

  // Branch popover
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchSearch, setBranchSearch] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const branchMenuRef = useRef<HTMLDivElement | null>(null);

  // Worktrees popover
  const [worktreeMenuOpen, setWorktreeMenuOpen] = useState(false);
  const [newWtSlug, setNewWtSlug] = useState('');
  const [newWtBranch, setNewWtBranch] = useState('');
  const [mergeSquashByPath, setMergeSquashByPath] = useState<Record<string, boolean>>({});
  const [confirmRemoveWt, setConfirmRemoveWt] = useState<string | null>(null);
  const worktreeMenuRef = useRef<HTMLDivElement | null>(null);

  // Per-file/hunk action state
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Inline review comments
  const [comments, setComments] = useState<DiffInlineComment[]>([]);
  const [activeCommentTarget, setActiveCommentTarget] = useState<CommentTarget | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [hoveredLineKey, setHoveredLineKey] = useState<string | null>(null);
  const [sendingComments, setSendingComments] = useState(false);

  // Commit & PR footer
  const [commitMsg, setCommitMsg] = useState('');
  const [commitAmend, setCommitAmend] = useState(false);
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBase, setPrBase] = useState('main');
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [createdPrUrl, setCreatedPrUrl] = useState<string | null>(null);

  const paneRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!branchMenuOpen && !worktreeMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (branchMenuOpen && branchMenuRef.current && !branchMenuRef.current.contains(target)) {
        setBranchMenuOpen(false);
      }
      if (worktreeMenuOpen && worktreeMenuRef.current && !worktreeMenuRef.current.contains(target)) {
        setWorktreeMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setBranchMenuOpen(false);
        setWorktreeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [branchMenuOpen, worktreeMenuOpen]);

  const untrackedSet = useMemo(
    () => new Set((status?.untracked ?? []).map(f => f.path)),
    [status],
  );
  const stagedSet = useMemo(
    () => new Set((status?.staged ?? []).map(f => f.path)),
    [status],
  );

  const visibleDiffs = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    const base = q
      ? diffs.filter(d => d.path.toLowerCase().includes(q) || (d.oldPath ?? '').toLowerCase().includes(q))
      : diffs;
    if (selectedFilePath && base.some(d => d.path === selectedFilePath)) {
      return base.filter(d => d.path === selectedFilePath);
    }
    return base;
  }, [diffs, fileFilter, selectedFilePath]);

  const filteredFileList = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return diffs;
    return diffs.filter(d => d.path.toLowerCase().includes(q) || (d.oldPath ?? '').toLowerCase().includes(q));
  }, [diffs, fileFilter]);

  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const d of diffs) {
      additions += d.additions;
      deletions += d.deletions;
    }
    return { additions, deletions };
  }, [diffs]);

  const commentsByKey = useMemo(() => {
    const map = new Map<string, DiffInlineComment[]>();
    for (const c of comments) {
      const k = `${c.filePath}:${c.side}:${c.lineNumber}`;
      const list = map.get(k) ?? [];
      list.push(c);
      map.set(k, list);
    }
    return map;
  }, [comments]);

  const runAction = async (key: string, fn: () => Promise<void> | void, successMsg?: string) => {
    setBusyKey(key);
    setActionError(null);
    setActionNotice(null);
    try {
      await fn();
      if (successMsg) setActionNotice(successMsg);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSendAllComments = useCallback(async () => {
    if (!onSendReviewComments || comments.length === 0 || sendingComments) return;
    setSendingComments(true);
    setActionError(null);
    try {
      const prompt = formatReviewCommentsPrompt(comments);
      await onSendReviewComments(prompt, comments);
      setComments([]);
      setActiveCommentTarget(null);
      setCommentDraft('');
      setActionNotice('Sent review comments to agent.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingComments(false);
    }
  }, [comments, onSendReviewComments, sendingComments]);

  // Support Cmd+Enter / Ctrl+Enter anywhere inside ReviewDiffPane when comments are queued
  // and not currently editing an inline draft or commit box.
  const handlePaneKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT') return;
      if (comments.length > 0 && onSendReviewComments) {
        e.preventDefault();
        void handleSendAllComments();
      }
    }
  };

  const addDraftComment = () => {
    if (!activeCommentTarget) return;
    const text = commentDraft.trim();
    if (!text) return;
    setComments(prev => [
      ...prev,
      {
        id: makeCommentId(),
        filePath: activeCommentTarget.filePath,
        lineNumber: activeCommentTarget.lineNumber,
        side: activeCommentTarget.side,
        lineContent: activeCommentTarget.lineContent,
        comment: text,
        createdAt: new Date().toISOString(),
      },
    ]);
    setCommentDraft('');
    setActiveCommentTarget(null);
  };

  const removeComment = (id: string) => {
    setComments(prev => prev.filter(c => c.id !== id));
  };

  const filteredBranches = useMemo(() => {
    const q = branchSearch.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter(b => b.name.toLowerCase().includes(q));
  }, [branches, branchSearch]);

  const currentBranchLabel = status?.branch || (status?.detached ? 'detached HEAD' : 'No repo');

  const renderInlineCommentsBlock = (filePath: string, side: 'old' | 'new', lineNumber: number) => {
    const key = `${filePath}:${side}:${lineNumber}`;
    const existing = commentsByKey.get(key) ?? [];
    const isEditing =
      activeCommentTarget &&
      activeCommentTarget.filePath === filePath &&
      activeCommentTarget.side === side &&
      activeCommentTarget.lineNumber === lineNumber;

    if (existing.length === 0 && !isEditing) return null;

    return (
      <div
        style={{
          padding: '8px 12px',
          background: 'var(--surface-alt)',
          borderTop: '1px solid var(--border-soft)',
          borderBottom: '1px solid var(--border-soft)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {existing.map(c => (
          <div
            key={c.id}
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderLeft: '3px solid var(--accent)',
              borderRadius: 8,
              padding: '7px 10px',
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 2 }}>
                Review comment · line {c.lineNumber} ({c.side})
              </div>
              <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', color: 'var(--text)' }}>
                {c.comment}
              </div>
            </div>
            <button
              type="button"
              className="btn subtle tiny"
              title="Remove comment"
              onClick={() => removeComment(c.id)}
            >
              <XIcon size={12} />
            </button>
          </div>
        ))}

        {isEditing && (
          <div
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--accent)',
              borderRadius: 8,
              padding: 9,
              display: 'flex',
              flexDirection: 'column',
              gap: 7,
            }}
          >
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              Add review comment on <code className="mono">{filePath}:{lineNumber}</code>
            </div>
            <textarea
              autoFocus
              rows={2}
              value={commentDraft}
              onChange={e => setCommentDraft(e.target.value)}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  addDraftComment();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setActiveCommentTarget(null);
                  setCommentDraft('');
                }
              }}
              placeholder="Explain what should change on this line… (Cmd+Enter to add)"
              style={{
                width: '100%',
                resize: 'vertical',
                padding: '7px 9px',
                borderRadius: 6,
                border: '1px solid var(--border)',
                background: 'var(--bg)',
                color: 'var(--text)',
                fontSize: 12.5,
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn subtle tiny"
                onClick={() => {
                  setActiveCommentTarget(null);
                  setCommentDraft('');
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary tiny"
                disabled={!commentDraft.trim()}
                onClick={addDraftComment}
              >
                Add comment
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={paneRef}
      tabIndex={-1}
      onKeyDown={handlePaneKeyDown}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg)',
        color: 'var(--text)',
        outline: 'none',
      }}
    >
      {/* Top Bar */}
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--surface-alt)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          flexShrink: 0,
        }}
      >
        {/* Branch Pill + Dropdown */}
        <div ref={branchMenuRef} style={{ position: 'relative' }}>
          <button
            type="button"
            className="btn subtle"
            onClick={() => {
              setBranchMenuOpen(v => !v);
              setWorktreeMenuOpen(false);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              padding: '5px 9px',
            }}
            title="Switch or create Git branch"
          >
            <ForkIcon size={13} />
            <span className="mono" style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {currentBranchLabel}
            </span>
            {status && (status.ahead > 0 || status.behind > 0) && (
              <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                {status.ahead > 0 ? `↑${status.ahead}` : ''}
                {status.behind > 0 ? ` ↓${status.behind}` : ''}
              </span>
            )}
            <ChevronDownIcon size={12} />
          </button>

          {branchMenuOpen && (
            <div
              style={{
                position: 'absolute',
                top: 'calc(100% + 6px)',
                left: 0,
                width: 280,
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                borderRadius: 10,
                boxShadow: 'var(--shadow)',
                padding: 8,
                zIndex: 50,
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              <input
                value={branchSearch}
                onChange={e => setBranchSearch(e.target.value)}
                placeholder="Filter branches…"
                style={{
                  padding: '6px 8px',
                  fontSize: 12,
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--bg)',
                }}
              />
              <div style={{ maxHeight: 190, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
                {filteredBranches.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--muted)', padding: '6px 8px' }}>No matching branches</div>
                ) : (
                  filteredBranches.map(b => (
                    <button
                      key={b.ref || b.name}
                      type="button"
                      disabled={b.current || !onCheckoutBranch || busyKey === `branch:${b.name}`}
                      onClick={() => {
                        if (!onCheckoutBranch) return;
                        void runAction(`branch:${b.name}`, async () => {
                          await onCheckoutBranch(b.name, false);
                          setBranchMenuOpen(false);
                        });
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        padding: '6px 8px',
                        borderRadius: 6,
                        border: 'none',
                        background: b.current ? 'var(--accent-soft)' : 'transparent',
                        cursor: b.current ? 'default' : 'pointer',
                        textAlign: 'left',
                        fontSize: 12,
                      }}
                    >
                      <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {b.name}
                      </span>
                      {b.current ? (
                        <CheckIcon size={12} />
                      ) : b.isRemote ? (
                        <span style={{ fontSize: 10, color: 'var(--muted)' }}>remote</span>
                      ) : null}
                    </button>
                  ))
                )}
              </div>

              {onCheckoutBranch && (
                <form
                  onSubmit={e => {
                    e.preventDefault();
                    const trimmed = newBranchName.trim();
                    if (!trimmed) return;
                    void runAction(`branch:create`, async () => {
                      await onCheckoutBranch(trimmed, true);
                      setNewBranchName('');
                      setBranchMenuOpen(false);
                    });
                  }}
                  style={{
                    borderTop: '1px solid var(--border-soft)',
                    paddingTop: 7,
                    display: 'flex',
                    gap: 6,
                  }}
                >
                  <input
                    value={newBranchName}
                    onChange={e => setNewBranchName(e.target.value)}
                    placeholder="New branch name…"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      padding: '5px 8px',
                      fontSize: 12,
                      borderRadius: 6,
                      border: '1px solid var(--border)',
                      background: 'var(--bg)',
                    }}
                  />
                  <button
                    type="submit"
                    className="btn primary tiny"
                    disabled={!newBranchName.trim() || busyKey === 'branch:create'}
                  >
                    Create
                  </button>
                </form>
              )}
            </div>
          )}
        </div>

        {/* Worktrees Popover */}
        <div ref={worktreeMenuRef} style={{ position: 'relative' }}>
          <button
            type="button"
            className={`btn ${activeWorktreePath ? 'secondary' : 'subtle'}`}
            onClick={() => {
              setWorktreeMenuOpen(v => !v);
              setBranchMenuOpen(false);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 12,
              padding: '5px 9px',
            }}
            title="Manage Git worktrees"
          >
            <span>Worktrees</span>
            <span className="badge" style={{ fontSize: 10.5, padding: '0 5px' }}>
              {worktrees.length}
            </span>
            <ChevronDownIcon size={12} />
          </button>

          {worktreeMenuOpen && (
            <div
              style={{
                position: 'absolute',
                top: 'calc(100% + 6px)',
                left: 0,
                width: 370,
                maxWidth: '90vw',
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                borderRadius: 10,
                boxShadow: 'var(--shadow)',
                padding: 10,
                zIndex: 50,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <strong style={{ fontSize: 12.5 }}>Git Worktrees ({worktrees.length})</strong>
                {activeWorktreePath && onSelectSessionWorktree && (
                  <button
                    type="button"
                    className="btn subtle tiny"
                    onClick={() =>
                      void runAction('wt:reset', () => onSelectSessionWorktree(null), 'Session reset to main workspace.')
                    }
                  >
                    Reset to main
                  </button>
                )}
              </div>

              <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                {worktrees.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>No worktrees found.</div>
                ) : (
                  worktrees.map(wt => {
                    const isSessionActive = activeWorktreePath === wt.path || (!activeWorktreePath && wt.isMain);
                    const squash = Boolean(mergeSquashByPath[wt.path]);
                    const confirming = confirmRemoveWt === wt.path;
                    return (
                      <div
                        key={wt.path}
                        style={{
                          padding: 8,
                          borderRadius: 8,
                          background: isSessionActive ? 'var(--accent-soft)' : 'var(--surface-alt)',
                          border: `1px solid ${isSessionActive ? 'var(--accent)' : 'var(--border-soft)'}`,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                              <strong className="mono" style={{ fontSize: 12 }}>
                                {wt.branch || shortBasename(wt.path)}
                              </strong>
                              {wt.isMain && <span className="badge" style={{ fontSize: 10 }}>Main</span>}
                              {isSessionActive && <span className="badge allow" style={{ fontSize: 10 }}>Active</span>}
                            </div>
                            <div
                              className="mono"
                              style={{
                                fontSize: 10.5,
                                color: 'var(--muted)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                              title={wt.path}
                            >
                              {wt.path}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {onSelectSessionWorktree && !isSessionActive && (
                            <button
                              type="button"
                              className="btn secondary tiny"
                              disabled={busyKey === `wt:use:${wt.path}`}
                              onClick={() =>
                                void runAction(
                                  `wt:use:${wt.path}`,
                                  () => onSelectSessionWorktree(wt.isMain ? null : wt.path),
                                  `Switched session worktree to ${wt.branch || shortBasename(wt.path)}.`,
                                )
                              }
                            >
                              Use in chat
                            </button>
                          )}

                          {!wt.isMain && onMergeWorktree && (
                            <>
                              <label
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  fontSize: 11,
                                  color: 'var(--text-2)',
                                  cursor: 'pointer',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={squash}
                                  onChange={e =>
                                    setMergeSquashByPath(prev => ({ ...prev, [wt.path]: e.target.checked }))
                                  }
                                />
                                Squash
                              </label>
                              <button
                                type="button"
                                className="btn subtle tiny"
                                disabled={busyKey === `wt:merge:${wt.path}`}
                                onClick={() =>
                                  void runAction(
                                    `wt:merge:${wt.path}`,
                                    () =>
                                      onMergeWorktree(wt.path, {
                                        strategy: squash ? 'squash' : 'merge',
                                      }),
                                    `Merged worktree (${squash ? 'squash' : 'merge'}).`,
                                  )
                                }
                              >
                                {busyKey === `wt:merge:${wt.path}` ? 'Merging…' : 'Merge'}
                              </button>
                            </>
                          )}

                          {!wt.isMain && onRemoveWorktree && (
                            confirming ? (
                              <span style={{ display: 'inline-flex', gap: 4, marginLeft: 'auto' }}>
                                <button
                                  type="button"
                                  className="btn danger tiny"
                                  disabled={busyKey === `wt:rm:${wt.path}`}
                                  onClick={() =>
                                    void runAction(`wt:rm:${wt.path}`, async () => {
                                      await onRemoveWorktree(wt.path, { force: true });
                                      setConfirmRemoveWt(null);
                                    })
                                  }
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  className="btn subtle tiny"
                                  onClick={() => setConfirmRemoveWt(null)}
                                >
                                  Cancel
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="btn danger-outline tiny"
                                style={{ marginLeft: 'auto' }}
                                onClick={() => setConfirmRemoveWt(wt.path)}
                              >
                                Remove
                              </button>
                            )
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {onCreateWorktree && (
                <form
                  onSubmit={e => {
                    e.preventDefault();
                    const slug = newWtSlug.trim();
                    const branch = newWtBranch.trim();
                    if (!slug && !branch) return;
                    void runAction('wt:create', async () => {
                      await onCreateWorktree({
                        ...(slug ? { name: slug } : {}),
                        ...(branch ? { branch } : {}),
                        createBranch: true,
                      });
                      setNewWtSlug('');
                      setNewWtBranch('');
                    }, 'Created new Git worktree.');
                  }}
                  style={{
                    borderTop: '1px solid var(--border-soft)',
                    paddingTop: 8,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-2)' }}>New Worktree</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      value={newWtSlug}
                      onChange={e => setNewWtSlug(e.target.value)}
                      placeholder="Slug (e.g. feat-auth)"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        padding: '5px 8px',
                        fontSize: 12,
                        borderRadius: 6,
                        border: '1px solid var(--border)',
                        background: 'var(--bg)',
                      }}
                    />
                    <input
                      value={newWtBranch}
                      onChange={e => setNewWtBranch(e.target.value)}
                      placeholder="Branch (optional)"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        padding: '5px 8px',
                        fontSize: 12,
                        borderRadius: 6,
                        border: '1px solid var(--border)',
                        background: 'var(--bg)',
                      }}
                    />
                  </div>
                  <button
                    type="submit"
                    className="btn primary tiny"
                    disabled={(!newWtSlug.trim() && !newWtBranch.trim()) || busyKey === 'wt:create'}
                  >
                    <PlusIcon size={12} /> {busyKey === 'wt:create' ? 'Creating…' : 'Create Worktree'}
                  </button>
                </form>
              )}
            </div>
          )}
        </div>

        {/* Scope Tabs */}
        <div
          style={{
            display: 'inline-flex',
            background: 'var(--bg)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: 2,
            gap: 2,
          }}
        >
          {(
            [
              { id: 'uncommitted', label: 'Uncommitted' },
              { id: 'staged', label: 'Staged' },
              { id: 'branch', label: 'Branch' },
            ] as Array<{ id: GitDiffScope; label: string }>
          ).map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSelectedFilePath(null);
                onChangeScope(tab.id);
              }}
              style={{
                border: 'none',
                borderRadius: 6,
                padding: '4px 8px',
                fontSize: 12,
                fontWeight: scope === tab.id ? 600 : 500,
                cursor: 'pointer',
                background: scope === tab.id ? 'var(--surface)' : 'transparent',
                color: scope === tab.id ? 'var(--text)' : 'var(--muted)',
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* View Mode Toggle */}
        <div
          style={{
            display: 'inline-flex',
            background: 'var(--bg)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: 2,
            gap: 2,
          }}
        >
          {(
            [
              { id: 'unified', label: 'Unified' },
              { id: 'split', label: 'Side-by-Side' },
            ] as const
          ).map(mode => (
            <button
              key={mode.id}
              type="button"
              onClick={() => setViewMode(mode.id)}
              style={{
                border: 'none',
                borderRadius: 6,
                padding: '4px 8px',
                fontSize: 12,
                fontWeight: viewMode === mode.id ? 600 : 500,
                cursor: 'pointer',
                background: viewMode === mode.id ? 'var(--surface)' : 'transparent',
                color: viewMode === mode.id ? 'var(--text)' : 'var(--muted)',
              }}
            >
              {mode.label}
            </button>
          ))}
        </div>

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
            {diffs.length} file{diffs.length === 1 ? '' : 's'}
            <span style={{ color: 'var(--success, var(--allow))', marginLeft: 6 }}>+{totalStats.additions}</span>
            <span style={{ color: 'var(--danger)', marginLeft: 4 }}>-{totalStats.deletions}</span>
          </span>
          <button
            type="button"
            className="btn subtle tiny"
            disabled={loading}
            onClick={() => void onRefresh()}
            title="Refresh Git status and diff"
          >
            <RefreshIcon size={13} />
          </button>
        </div>
      </div>

      {/* Inline Review Comments Batch Bar */}
      {comments.length > 0 && (
        <div
          style={{
            padding: '8px 12px',
            background: 'var(--accent-soft)',
            borderBottom: '1px solid var(--accent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
            <MessageIcon size={14} />
            <strong>
              {comments.length} review comment{comments.length === 1 ? '' : 's'}
            </strong>
            <span style={{ color: 'var(--muted)', fontSize: 11.5 }}>
              Click any diff line to add more
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="btn subtle tiny"
              onClick={() => setComments([])}
              disabled={sendingComments}
            >
              Clear
            </button>
            <button
              type="button"
              className="btn primary tiny"
              disabled={!onSendReviewComments || sendingComments}
              onClick={() => void handleSendAllComments()}
              title="Send all queued review comments to the active agent (Cmd+Enter)"
            >
              <SendIcon size={12} />
              {sendingComments ? 'Sending…' : 'Send comments to agent (⌘↵)'}
            </button>
          </div>
        </div>
      )}

      {/* Alerts */}
      {(error || actionError || actionNotice) && (
        <div style={{ padding: '7px 12px', borderBottom: '1px solid var(--border-soft)', flexShrink: 0 }}>
          {(error || actionError) && (
            <div style={{ fontSize: 12, color: 'var(--danger)', background: 'var(--danger-soft)', padding: '6px 9px', borderRadius: 6 }}>
              {error || actionError}
            </div>
          )}
          {actionNotice && !error && !actionError && (
            <div style={{ fontSize: 12, color: 'var(--success, var(--allow))', background: 'var(--success-soft, var(--allow-soft))', padding: '6px 9px', borderRadius: 6 }}>
              {actionNotice}
            </div>
          )}
        </div>
      )}

      {/* Main Split: File List + Diff Content */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
        {/* Left File List */}
        {diffs.length > 0 && (
          <div
            style={{
              width: 220,
              minWidth: 160,
              maxWidth: '35%',
              borderRight: '1px solid var(--border)',
              background: 'var(--sidebar-bg)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              flexShrink: 0,
            }}
          >
            <div style={{ padding: 7, borderBottom: '1px solid var(--border-soft)' }}>
              <input
                value={fileFilter}
                onChange={e => setFileFilter(e.target.value)}
                placeholder="Filter changed files…"
                style={{
                  width: '100%',
                  padding: '5px 8px',
                  fontSize: 12,
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--surface)',
                }}
              />
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: 5, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <button
                type="button"
                onClick={() => setSelectedFilePath(null)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '5px 7px',
                  borderRadius: 6,
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 12,
                  fontWeight: selectedFilePath === null ? 600 : 500,
                  background: selectedFilePath === null ? 'var(--accent-soft)' : 'transparent',
                  color: 'var(--text)',
                }}
              >
                <span>All changed files</span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>{filteredFileList.length}</span>
              </button>

              {filteredFileList.map(file => {
                const badge = statusBadgeInfo(file.status, untrackedSet.has(file.path));
                const active = selectedFilePath === file.path;
                const fileCommentCount = comments.filter(c => c.filePath === file.path).length;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedFilePath(active ? null : file.path)}
                    title={file.path}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '5px 7px',
                      borderRadius: 6,
                      border: 'none',
                      cursor: 'pointer',
                      textAlign: 'left',
                      background: active ? 'var(--accent-soft)' : 'transparent',
                      color: 'var(--text)',
                    }}
                  >
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        fontWeight: 700,
                        width: 17,
                        height: 17,
                        borderRadius: 4,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: badge.bg,
                        color: badge.color,
                        flexShrink: 0,
                      }}
                    >
                      {badge.letter}
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {shortBasename(file.path)}
                    </span>
                    {fileCommentCount > 0 && (
                      <span className="badge info" style={{ fontSize: 10, padding: '0 4px' }}>
                        {fileCommentCount}
                      </span>
                    )}
                    <span className="mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                      <span style={{ color: 'var(--success, var(--allow))' }}>+{file.additions}</span>
                      <span style={{ color: 'var(--danger)', marginLeft: 3 }}>-{file.deletions}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Diff Viewer Body */}
        <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {loading && diffs.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
              Loading Git diff…
            </div>
          ) : visibleDiffs.length === 0 ? (
            <div
              style={{
                padding: 28,
                textAlign: 'center',
                borderRadius: 10,
                background: 'var(--surface-alt)',
                border: '1px dashed var(--border)',
                color: 'var(--muted)',
                fontSize: 13,
              }}
            >
              No {scope} changes to review.
            </div>
          ) : (
            visibleDiffs.map(file => {
              const badge = statusBadgeInfo(file.status, untrackedSet.has(file.path));
              const collapsed = Boolean(collapsedFiles[file.path]);
              const isStaged = scope === 'staged' || stagedSet.has(file.path);
              const confirmingDiscard = confirmDiscardPath === file.path;

              return (
                <div
                  key={`${file.oldPath ?? ''}:${file.path}`}
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    background: 'var(--surface)',
                    overflow: 'hidden',
                  }}
                >
                  {/* File Header */}
                  <div
                    style={{
                      padding: '8px 10px',
                      background: 'var(--surface-alt)',
                      borderBottom: collapsed ? 'none' : '1px solid var(--border-soft)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedFiles(prev => ({ ...prev, [file.path]: !prev[file.path] }))
                      }
                      style={{
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        padding: 2,
                        display: 'inline-flex',
                        color: 'var(--muted)',
                      }}
                      title={collapsed ? 'Expand diff' : 'Collapse diff'}
                    >
                      {collapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
                    </button>

                    <span
                      className="mono"
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        padding: '1px 6px',
                        borderRadius: 5,
                        background: badge.bg,
                        color: badge.color,
                      }}
                      title={badge.label}
                    >
                      {badge.letter}
                    </span>

                    <span
                      className="mono"
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        flex: 1,
                        minWidth: 120,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                    >
                      {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
                    </span>

                    <span className="mono" style={{ fontSize: 11.5 }}>
                      <span style={{ color: 'var(--success, var(--allow))' }}>+{file.additions}</span>
                      <span style={{ color: 'var(--danger)', marginLeft: 5 }}>-{file.deletions}</span>
                    </span>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      {onOpenFile && (
                        <button
                          type="button"
                          className="btn subtle tiny"
                          onClick={() => onOpenFile(file.path)}
                          title="Open file in editor"
                        >
                          <FileTextIcon size={12} /> Open
                        </button>
                      )}
                      {scope !== 'branch' && scope !== 'staged' && onStageFile && (
                        <button
                          type="button"
                          className="btn secondary tiny"
                          disabled={busyKey === `stage:${file.path}`}
                          onClick={() => void runAction(`stage:${file.path}`, () => onStageFile(file.path))}
                        >
                          Stage
                        </button>
                      )}
                      {scope !== 'branch' && isStaged && onUnstageFile && (
                        <button
                          type="button"
                          className="btn subtle tiny"
                          disabled={busyKey === `unstage:${file.path}`}
                          onClick={() => void runAction(`unstage:${file.path}`, () => onUnstageFile(file.path))}
                        >
                          Unstage
                        </button>
                      )}
                      {scope === 'uncommitted' && onDiscardFile && (
                        confirmingDiscard ? (
                          <>
                            <button
                              type="button"
                              className="btn danger tiny"
                              disabled={busyKey === `discard:${file.path}`}
                              onClick={() =>
                                void runAction(`discard:${file.path}`, async () => {
                                  await onDiscardFile(file.path);
                                  setConfirmDiscardPath(null);
                                })
                              }
                            >
                              Confirm Discard
                            </button>
                            <button
                              type="button"
                              className="btn subtle tiny"
                              onClick={() => setConfirmDiscardPath(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn danger-outline tiny"
                            onClick={() => setConfirmDiscardPath(file.path)}
                            title="Discard uncommitted changes in this file"
                          >
                            <UndoIcon size={12} /> Discard
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {/* File Diff Body */}
                  {!collapsed && (
                    file.binary ? (
                      <div style={{ padding: 14, fontSize: 12.5, color: 'var(--muted)' }}>
                        Binary file changed (no line diff available).
                      </div>
                    ) : file.hunks.length === 0 ? (
                      <div style={{ padding: 14, fontSize: 12.5, color: 'var(--muted)' }}>
                        No textual line changes in this diff hunk.
                      </div>
                    ) : (
                      <div style={{ overflowX: 'auto', fontFamily: 'var(--mono)', fontSize: 12, lineHeight: 1.5 }}>
                        {file.hunks.map((hunk, hunkIdx) => {
                          const splitRows = viewMode === 'split' ? buildSplitRows(hunk.lines) : [];
                          return (
                            <div key={`${hunk.header}:${hunkIdx}`}>
                              {/* Hunk Header */}
                              <div
                                style={{
                                  padding: '4px 10px',
                                  background: 'var(--info-soft)',
                                  color: 'var(--info)',
                                  borderTop: hunkIdx === 0 ? 'none' : '1px solid var(--border-soft)',
                                  borderBottom: '1px solid var(--border-soft)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 8,
                                  fontSize: 11.5,
                                }}
                              >
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {hunk.header}
                                </span>
                                {scope === 'uncommitted' && onStageHunk && hunk.patch && (
                                  <button
                                    type="button"
                                    className="btn secondary tiny"
                                    disabled={busyKey === `hunk:${file.path}:${hunkIdx}`}
                                    onClick={() =>
                                      void runAction(
                                        `hunk:${file.path}:${hunkIdx}`,
                                        () => onStageHunk(file.path, hunk.patch),
                                      )
                                    }
                                    style={{ fontSize: 11, padding: '2px 7px', flexShrink: 0 }}
                                  >
                                    {busyKey === `hunk:${file.path}:${hunkIdx}` ? 'Staging…' : 'Stage hunk'}
                                  </button>
                                )}
                              </div>

                              {/* Unified View */}
                              {viewMode === 'unified' ? (
                                <div>
                                  {hunk.lines.map((line, lineIdx) => {
                                    const side: 'old' | 'new' = line.kind === 'del' ? 'old' : 'new';
                                    const lineNumber =
                                      side === 'old'
                                        ? (line.oldLineNumber ?? line.newLineNumber ?? 1)
                                        : (line.newLineNumber ?? line.oldLineNumber ?? 1);
                                    const rowKey = `${file.path}:${hunkIdx}:${lineIdx}`;
                                    const isHovered = hoveredLineKey === rowKey;
                                    const bg =
                                      line.kind === 'add'
                                        ? 'var(--success-soft, var(--allow-soft))'
                                        : line.kind === 'del'
                                          ? 'var(--danger-soft)'
                                          : 'transparent';
                                    const markerColor =
                                      line.kind === 'add'
                                        ? 'var(--success, var(--allow))'
                                        : line.kind === 'del'
                                          ? 'var(--danger)'
                                          : 'var(--muted)';
                                    const marker = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';

                                    return (
                                      <React.Fragment key={rowKey}>
                                        <div
                                          onMouseEnter={() => setHoveredLineKey(rowKey)}
                                          onMouseLeave={() => setHoveredLineKey(prev => (prev === rowKey ? null : prev))}
                                          style={{
                                            display: 'flex',
                                            alignItems: 'stretch',
                                            background: bg,
                                            minWidth: 'fit-content',
                                          }}
                                        >
                                          <span
                                            style={{
                                              width: 24,
                                              flexShrink: 0,
                                              display: 'inline-flex',
                                              alignItems: 'center',
                                              justifyContent: 'center',
                                              userSelect: 'none',
                                            }}
                                          >
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setActiveCommentTarget({
                                                  filePath: file.path,
                                                  side,
                                                  lineNumber,
                                                  lineContent: line.content,
                                                });
                                                setCommentDraft('');
                                              }}
                                              title={`Comment on line ${lineNumber}`}
                                              style={{
                                                opacity: isHovered ? 1 : 0,
                                                transition: 'opacity 0.1s',
                                                border: 'none',
                                                borderRadius: 4,
                                                width: 18,
                                                height: 18,
                                                padding: 0,
                                                cursor: 'pointer',
                                                background: 'var(--accent)',
                                                color: 'var(--accent-ink)',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                              }}
                                            >
                                              <PlusIcon size={11} />
                                            </button>
                                          </span>
                                          <span
                                            style={{
                                              width: 40,
                                              flexShrink: 0,
                                              textAlign: 'right',
                                              paddingRight: 6,
                                              color: 'var(--muted)',
                                              userSelect: 'none',
                                              fontSize: 11,
                                            }}
                                          >
                                            {line.oldLineNumber ?? ''}
                                          </span>
                                          <span
                                            style={{
                                              width: 40,
                                              flexShrink: 0,
                                              textAlign: 'right',
                                              paddingRight: 8,
                                              color: 'var(--muted)',
                                              userSelect: 'none',
                                              fontSize: 11,
                                              borderRight: '1px solid var(--border-soft)',
                                            }}
                                          >
                                            {line.newLineNumber ?? ''}
                                          </span>
                                          <span
                                            style={{
                                              width: 18,
                                              flexShrink: 0,
                                              textAlign: 'center',
                                              color: markerColor,
                                              fontWeight: 700,
                                              userSelect: 'none',
                                            }}
                                          >
                                            {marker}
                                          </span>
                                          <span
                                            style={{
                                              flex: 1,
                                              paddingRight: 12,
                                              whiteSpace: 'pre',
                                            }}
                                          >
                                            {line.content}
                                          </span>
                                        </div>
                                        {renderInlineCommentsBlock(file.path, side, lineNumber)}
                                      </React.Fragment>
                                    );
                                  })}
                                </div>
                              ) : (
                                /* Side-by-Side Split View */
                                <div>
                                  {splitRows.map((pair, pairIdx) => {
                                    const leftNum = pair.left?.oldLineNumber ?? null;
                                    const rightNum = pair.right?.newLineNumber ?? null;
                                    const leftKey = `${file.path}:${hunkIdx}:L:${pairIdx}`;
                                    const rightKey = `${file.path}:${hunkIdx}:R:${pairIdx}`;

                                    return (
                                      <React.Fragment key={`${file.path}:${hunkIdx}:split:${pairIdx}`}>
                                        <div
                                          style={{
                                            display: 'grid',
                                            gridTemplateColumns: '1fr 1fr',
                                            borderBottom: '1px solid transparent',
                                          }}
                                        >
                                          {/* Left (Old) Column */}
                                          <div
                                            onMouseEnter={() => setHoveredLineKey(leftKey)}
                                            onMouseLeave={() => setHoveredLineKey(prev => (prev === leftKey ? null : prev))}
                                            style={{
                                              display: 'flex',
                                              alignItems: 'stretch',
                                              minWidth: 0,
                                              borderRight: '1px solid var(--border)',
                                              background:
                                                pair.left?.kind === 'del'
                                                  ? 'var(--danger-soft)'
                                                  : pair.left === null
                                                    ? 'var(--surface-alt)'
                                                    : 'transparent',
                                            }}
                                          >
                                            <span style={{ width: 22, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                                              {pair.left && leftNum !== null && (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setActiveCommentTarget({
                                                      filePath: file.path,
                                                      side: 'old',
                                                      lineNumber: leftNum,
                                                      lineContent: pair.left!.content,
                                                    });
                                                    setCommentDraft('');
                                                  }}
                                                  title={`Comment on old line ${leftNum}`}
                                                  style={{
                                                    opacity: hoveredLineKey === leftKey ? 1 : 0,
                                                    border: 'none',
                                                    borderRadius: 4,
                                                    width: 16,
                                                    height: 16,
                                                    padding: 0,
                                                    cursor: 'pointer',
                                                    background: 'var(--accent)',
                                                    color: 'var(--accent-ink)',
                                                    display: 'inline-flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                  }}
                                                >
                                                  <PlusIcon size={10} />
                                                </button>
                                              )}
                                            </span>
                                            <span style={{ width: 38, flexShrink: 0, textAlign: 'right', paddingRight: 6, color: 'var(--muted)', fontSize: 11, userSelect: 'none' }}>
                                              {leftNum ?? ''}
                                            </span>
                                            <span
                                              style={{
                                                flex: 1,
                                                minWidth: 0,
                                                whiteSpace: 'pre-wrap',
                                                wordBreak: 'break-all',
                                                paddingRight: 8,
                                              }}
                                            >
                                              {pair.left?.content ?? ''}
                                            </span>
                                          </div>

                                          {/* Right (New) Column */}
                                          <div
                                            onMouseEnter={() => setHoveredLineKey(rightKey)}
                                            onMouseLeave={() => setHoveredLineKey(prev => (prev === rightKey ? null : prev))}
                                            style={{
                                              display: 'flex',
                                              alignItems: 'stretch',
                                              minWidth: 0,
                                              background:
                                                pair.right?.kind === 'add'
                                                  ? 'var(--success-soft, var(--allow-soft))'
                                                  : pair.right === null
                                                    ? 'var(--surface-alt)'
                                                    : 'transparent',
                                            }}
                                          >
                                            <span style={{ width: 22, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                                              {pair.right && rightNum !== null && (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setActiveCommentTarget({
                                                      filePath: file.path,
                                                      side: 'new',
                                                      lineNumber: rightNum,
                                                      lineContent: pair.right!.content,
                                                    });
                                                    setCommentDraft('');
                                                  }}
                                                  title={`Comment on line ${rightNum}`}
                                                  style={{
                                                    opacity: hoveredLineKey === rightKey ? 1 : 0,
                                                    border: 'none',
                                                    borderRadius: 4,
                                                    width: 16,
                                                    height: 16,
                                                    padding: 0,
                                                    cursor: 'pointer',
                                                    background: 'var(--accent)',
                                                    color: 'var(--accent-ink)',
                                                    display: 'inline-flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                  }}
                                                >
                                                  <PlusIcon size={10} />
                                                </button>
                                              )}
                                            </span>
                                            <span style={{ width: 38, flexShrink: 0, textAlign: 'right', paddingRight: 6, color: 'var(--muted)', fontSize: 11, userSelect: 'none' }}>
                                              {rightNum ?? ''}
                                            </span>
                                            <span
                                              style={{
                                                flex: 1,
                                                minWidth: 0,
                                                whiteSpace: 'pre-wrap',
                                                wordBreak: 'break-all',
                                                paddingRight: 8,
                                              }}
                                            >
                                              {pair.right?.content ?? ''}
                                            </span>
                                          </div>
                                        </div>
                                        {leftNum !== null && renderInlineCommentsBlock(file.path, 'old', leftNum)}
                                        {rightNum !== null && renderInlineCommentsBlock(file.path, 'new', rightNum)}
                                      </React.Fragment>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Commit & PR Footer */}
      <div
        style={{
          padding: '10px 12px',
          borderTop: '1px solid var(--border)',
          background: 'var(--surface-alt)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            value={commitMsg}
            onChange={e => setCommitMsg(e.target.value)}
            placeholder="Commit message…"
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && commitMsg.trim() && onCommit) {
                e.preventDefault();
                void runAction('git:commit', async () => {
                  await onCommit(commitMsg.trim(), { amend: commitAmend });
                  setCommitMsg('');
                }, 'Committed staged changes.');
              }
            }}
            style={{
              flex: 1,
              minWidth: 180,
              padding: '6px 10px',
              fontSize: 12.5,
              borderRadius: 7,
              border: '1px solid var(--border)',
              background: 'var(--surface)',
              color: 'var(--text)',
            }}
          />

          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 12,
              color: 'var(--text-2)',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              checked={commitAmend}
              onChange={e => setCommitAmend(e.target.checked)}
            />
            Amend
          </label>

          {onCommit && (
            <button
              type="button"
              className="btn primary"
              disabled={(!commitMsg.trim() && !commitAmend) || busyKey === 'git:commit'}
              onClick={() =>
                void runAction('git:commit', async () => {
                  await onCommit(commitMsg.trim(), { amend: commitAmend });
                  setCommitMsg('');
                }, 'Committed changes.')
              }
            >
              {busyKey === 'git:commit' ? 'Committing…' : 'Commit'}
            </button>
          )}

          {onPush && (
            <button
              type="button"
              className="btn secondary"
              disabled={busyKey === 'git:push'}
              onClick={() =>
                void runAction(
                  'git:push',
                  () => onPush({ setUpstream: !status?.upstream }),
                  'Pushed branch to remote.',
                )
              }
            >
              {busyKey === 'git:push' ? 'Pushing…' : 'Push'}
            </button>
          )}

          {onCreatePr && (
            <button
              type="button"
              className="btn subtle"
              onClick={() => {
                setPrOpen(v => !v);
                if (!prTitle && (commitMsg.trim() || status?.branch)) {
                  setPrTitle(commitMsg.trim() || status?.branch || '');
                }
              }}
            >
              {prOpen ? 'Hide PR' : 'Create PR'}
            </button>
          )}
        </div>

        {/* Expandable Create PR Form */}
        {prOpen && onCreatePr && (
          <form
            onSubmit={e => {
              e.preventDefault();
              if (!prTitle.trim()) return;
              void runAction('git:pr', async () => {
                const res = await onCreatePr({
                  title: prTitle.trim(),
                  base: prBase.trim() || undefined,
                  body: prBody.trim() || undefined,
                  draft: prDraft,
                });
                if (res && typeof res === 'object' && 'url' in res && typeof res.url === 'string') {
                  setCreatedPrUrl(res.url);
                }
                setPrOpen(false);
              }, 'Pull Request created.');
            }}
            style={{
              padding: 10,
              borderRadius: 8,
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                value={prTitle}
                onChange={e => setPrTitle(e.target.value)}
                placeholder="Pull request title…"
                style={{
                  flex: 2,
                  minWidth: 200,
                  padding: '6px 9px',
                  fontSize: 12.5,
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--bg)',
                }}
              />
              <input
                value={prBase}
                onChange={e => setPrBase(e.target.value)}
                placeholder="Base branch (e.g. main)"
                style={{
                  flex: 1,
                  minWidth: 120,
                  padding: '6px 9px',
                  fontSize: 12.5,
                  fontFamily: 'var(--mono)',
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--bg)',
                }}
              />
            </div>
            <textarea
              rows={2}
              value={prBody}
              onChange={e => setPrBody(e.target.value)}
              placeholder="Optional pull request description…"
              style={{
                width: '100%',
                padding: '6px 9px',
                fontSize: 12.5,
                borderRadius: 6,
                border: '1px solid var(--border)',
                background: 'var(--bg)',
                resize: 'vertical',
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
                <input type="checkbox" checked={prDraft} onChange={e => setPrDraft(e.target.checked)} />
                Draft PR
              </label>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="btn subtle tiny" onClick={() => setPrOpen(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn primary tiny"
                  disabled={!prTitle.trim() || busyKey === 'git:pr'}
                >
                  {busyKey === 'git:pr' ? 'Creating PR…' : 'Create Pull Request'}
                </button>
              </div>
            </div>
          </form>
        )}

        {createdPrUrl && (() => {
          const safePrUrl = safeHttpUrl(createdPrUrl);
          return (
            <div style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ color: 'var(--success, var(--allow))' }}>PR created:</span>
              {safePrUrl ? (
                <a
                  href={safePrUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: 'var(--info)', textDecoration: 'underline' }}
                >
                  {safePrUrl}
                </a>
              ) : (
                <span className="mono">{createdPrUrl}</span>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
}
