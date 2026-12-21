import React, { useEffect, useMemo, useRef, useState } from 'react';
import { basenamePath, formatRelativeTime, groupDateBucket } from '../api';
import {
  MODE_BY_ID,
  type ApprovalMode,
  type BeforeInstallPromptEvent,
  type NavSection,
  type SessionSummaryDto,
} from '../types';
import {
  BrainIcon,
  ChevronDownIcon,
  EditIcon,
  FolderIcon,
  ForkIcon,
  GrantboundLogo,
  MessageIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  TrashIcon,
} from './Icons';

interface SidebarProps {
  collapsed: boolean;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onToggleCollapse: () => void;
  workspacePath: string;
  recentWorkspaces: string[];
  sessions: SessionSummaryDto[];
  activeSessionId: string | null;
  activeNav: NavSection;
  connectorsCount: number;
  pendingApprovalCount: number;
  pendingApprovalsBySession?: Record<string, number>;
  installEvent: BeforeInstallPromptEvent | null;
  onTriggerInstall: () => void;
  onNewChat: () => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onForkSession: (sessionId: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onSelectNav: (nav: NavSection) => void;
  onOpenFolder: () => void;
  onNewProject: () => void;
  onSwitchWorkspace: (path: string) => void;
  onRequestDeleteProject?: (path: string) => void;
}

export const Sidebar = React.memo(function Sidebar({
  collapsed,
  mobileOpen = false,
  onCloseMobile,
  onToggleCollapse,
  workspacePath,
  recentWorkspaces,
  sessions,
  activeSessionId,
  activeNav,
  connectorsCount,
  pendingApprovalCount,
  pendingApprovalsBySession = {},
  installEvent,
  onTriggerInstall,
  onNewChat,
  onSelectSession,
  onRenameSession,
  onForkSession,
  onDeleteSession,
  onSelectNav,
  onOpenFolder,
  onNewProject,
  onSwitchWorkspace,
  onRequestDeleteProject,
}: SidebarProps) {
  const [search, setSearch] = useState('');
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!projectsOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setProjectsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProjectsOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [projectsOpen]);

  const projectName = basenamePath(workspacePath || 'Workspace');
  const otherProjects = useMemo(
    () => recentWorkspaces.filter(p => p && p !== workspacePath),
    [recentWorkspaces, workspacePath],
  );

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(s =>
      (s.title ?? s.preview ?? s.runId).toLowerCase().includes(q)
      || (s.approvalMode ?? '').toLowerCase().includes(q),
    );
  }, [sessions, search]);

  const groupedSessions = useMemo(() => {
    const order = ['Today', 'Yesterday', 'Previous 7 days', 'Earlier'];
    const map = new Map<string, SessionSummaryDto[]>();
    for (const s of filteredSessions) {
      const bucket = groupDateBucket(s.lastAt);
      const list = map.get(bucket) ?? [];
      list.push(s);
      map.set(bucket, list);
    }
    return order.filter(b => map.has(b)).map(bucket => ({ bucket, items: map.get(bucket)! }));
  }, [filteredSessions]);

  const commitRename = async (sessionId: string) => {
    const trimmed = editValue.trim();
    setEditingId(null);
    if (!trimmed) return;
    await onRenameSession(sessionId, trimmed);
  };

  const confirmDelete = async (sessionId: string) => {
    setDeletingId(sessionId);
    try {
      await onDeleteSession(sessionId);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  if (collapsed && !mobileOpen) {
    return (
      <aside className="sidebar sidebar-collapsed" aria-label="Primary navigation">
        <button type="button" className="icon-btn" title="Expand sidebar" onClick={onToggleCollapse}>
          <SidebarIcon size={17} />
        </button>
        <button type="button" className="icon-btn accent-icon" title="New chat" onClick={onNewChat}>
          <PlusIcon size={17} />
        </button>
        <button
          type="button"
          className={`icon-btn icon-btn-badged ${activeNav === 'chat' ? 'active' : ''}`}
          title={pendingApprovalCount > 0 ? `Chat (${pendingApprovalCount} pending approval${pendingApprovalCount === 1 ? '' : 's'})` : 'Chat'}
          onClick={() => onSelectNav('chat')}
        >
          <MessageIcon size={17} />
          {pendingApprovalCount > 0 && <span className="rail-badge warn">{pendingApprovalCount}</span>}
        </button>
        <div className="sidebar-spacer" />
        <button
          type="button"
          className={`icon-btn ${activeNav === 'connectors' ? 'active' : ''}`}
          title="Connectors"
          onClick={() => onSelectNav('connectors')}
        >
          <PlugIcon size={17} />
        </button>
        <button
          type="button"
          className={`icon-btn ${activeNav === 'memories' ? 'active' : ''}`}
          title="Memories"
          onClick={() => onSelectNav('memories')}
        >
          <BrainIcon size={17} />
        </button>
        <button
          type="button"
          className={`icon-btn ${activeNav === 'settings' ? 'active' : ''}`}
          title="Settings"
          onClick={() => onSelectNav('settings')}
        >
          <SettingsIcon size={17} />
        </button>
      </aside>
    );
  }

  return (
    <aside className={`sidebar ${mobileOpen ? 'mobile-open' : ''}`} aria-label="Projects and chats">
      <div className="sidebar-top">
        <div className="sidebar-brand">
          <GrantboundLogo size={24} />
          <span className="sidebar-brand-title">Grantbound Studio</span>
        </div>
        {mobileOpen && onCloseMobile ? (
          <button type="button" className="icon-btn" title="Close menu" aria-label="Close navigation menu" onClick={onCloseMobile}>
            ×
          </button>
        ) : (
          <button type="button" className="icon-btn" title="Collapse sidebar" onClick={onToggleCollapse}>
            <SidebarIcon size={16} />
          </button>
        )}
      </div>

      {/* Project / Workspace Switcher */}
      <div className="project-switcher" ref={switcherRef}>
        <button
          type="button"
          className="project-trigger"
          onClick={() => setProjectsOpen(v => !v)}
          title={workspacePath}
        >
          <span className="project-icon"><FolderIcon size={15} /></span>
          <span className="project-meta">
            <span className="project-name">{projectName}</span>
            <span className="project-path">{workspacePath}</span>
          </span>
          <ChevronDownIcon size={14} className={projectsOpen ? 'rot-180' : ''} />
        </button>

        {projectsOpen && (
          <div className="project-dropdown">
            <div className="project-dropdown-label">Current Project</div>
            <div className="project-row current">
              <div className="project-item current" title={workspacePath}>
                <FolderIcon size={13} />
                <div className="project-item-text">
                  <strong>{projectName}</strong>
                  <span>{workspacePath}</span>
                </div>
              </div>
              {onRequestDeleteProject && workspacePath && (
                <button
                  type="button"
                  className="mini-icon-btn danger project-delete-btn"
                  title={`Remove ${projectName} from Studio`}
                  aria-label={`Remove ${projectName} from Studio`}
                  onClick={e => {
                    e.stopPropagation();
                    setProjectsOpen(false);
                    onRequestDeleteProject(workspacePath);
                  }}
                >
                  <TrashIcon size={13} />
                </button>
              )}
            </div>

            <div className="project-dropdown-actions">
              <button
                type="button"
                className="project-open-btn"
                onClick={() => {
                  setProjectsOpen(false);
                  onOpenFolder();
                }}
              >
                <FolderIcon size={13} /> Open Folder…
              </button>
              <button
                type="button"
                className="project-open-btn"
                onClick={() => {
                  setProjectsOpen(false);
                  onNewProject();
                }}
              >
                <PlusIcon size={13} /> New Project…
              </button>
            </div>

            {otherProjects.length > 0 && (
              <>
                <div className="project-dropdown-label">Recent Projects</div>
                {otherProjects.map(p => (
                  <div key={p} className="project-row">
                    <button
                      type="button"
                      className="project-item"
                      title={`Switch to ${p}`}
                      onClick={() => {
                        setProjectsOpen(false);
                        onSwitchWorkspace(p);
                      }}
                    >
                      <FolderIcon size={13} />
                      <div className="project-item-text">
                        <strong>{basenamePath(p)}</strong>
                        <span>{p}</span>
                      </div>
                    </button>
                    {onRequestDeleteProject && (
                      <button
                        type="button"
                        className="mini-icon-btn danger project-delete-btn"
                        title={`Remove ${basenamePath(p)} from Studio`}
                        aria-label={`Remove ${basenamePath(p)} from Studio`}
                        onClick={e => {
                          e.stopPropagation();
                          setProjectsOpen(false);
                          onRequestDeleteProject(p);
                        }}
                      >
                        <TrashIcon size={13} />
                      </button>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>

      {/* New Chat Button */}
      <div className="sidebar-actions">
        <button type="button" className="new-chat-btn" onClick={onNewChat}>
          <PlusIcon size={15} />
          <span>New Chat</span>
        </button>
        {installEvent && (
          <button type="button" className="btn subtle" onClick={onTriggerInstall} title="Install Studio as desktop app">
            Install
          </button>
        )}
      </div>

      {/* Chat Search */}
      <div className="sidebar-search">
        <SearchIcon size={13} className="sidebar-search-icon" />
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search chats…"
          aria-label="Search chats"
        />
      </div>

      {/* Chat Thread History */}
      <div className="sidebar-threads">
        {groupedSessions.length === 0 ? (
          <div className="sidebar-empty">
            {sessions.length === 0
              ? 'No chats in this project yet. Start a new chat above.'
              : 'No chats match your search.'}
          </div>
        ) : (
          groupedSessions.map(group => (
            <div key={group.bucket} className="thread-group">
              <div className="thread-group-label">{group.bucket}</div>
              {group.items.map(s => {
                const isActive = activeNav === 'chat' && activeSessionId === s.runId;
                const mode: ApprovalMode = s.approvalMode ?? 'ask';
                const modeInfo = MODE_BY_ID[mode] ?? MODE_BY_ID.ask;
                const isEditing = editingId === s.runId;
                const isConfirmingDelete = confirmDeleteId === s.runId;
                const isDeleting = deletingId === s.runId;
                const displayTitle = s.title || s.preview || 'New chat';
                const pendingForThread = pendingApprovalsBySession[s.runId] ?? 0;

                return (
                  <div
                    key={s.runId}
                    className={`thread-row ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      if (!isEditing && !isConfirmingDelete) onSelectSession(s.runId);
                    }}
                  >
                    <MessageIcon size={14} className="thread-icon" />
                    <div className="thread-main">
                      {isEditing ? (
                        <input
                          className="thread-rename-input"
                          autoFocus
                          value={editValue}
                          onChange={e => setEditValue(e.target.value)}
                          onClick={e => e.stopPropagation()}
                          onBlur={() => void commitRename(s.runId)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') void commitRename(s.runId);
                            if (e.key === 'Escape') setEditingId(null);
                          }}
                        />
                      ) : isConfirmingDelete ? (
                        <div className="inline-confirm-row" onClick={e => e.stopPropagation()}>
                          <span className="inline-confirm-label">Delete chat?</span>
                          <button
                            type="button"
                            className="btn danger tiny"
                            disabled={isDeleting}
                            onClick={() => void confirmDelete(s.runId)}
                          >
                            {isDeleting ? '…' : 'Delete'}
                          </button>
                          <button
                            type="button"
                            className="btn subtle tiny"
                            disabled={isDeleting}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="thread-title" title={displayTitle}>{displayTitle}</div>
                          <div className="thread-sub">
                            <span className={`mode-dot tone-${modeInfo.tone}`} title={`Mode: ${modeInfo.label}`} />
                            <span>{modeInfo.shortLabel}</span>
                            <span>·</span>
                            <span>{formatRelativeTime(s.lastAt)}</span>
                          </div>
                        </>
                      )}
                    </div>

                    {pendingForThread > 0 && !isEditing && !isConfirmingDelete && (
                      <span
                        className="nav-badge warn"
                        title={`${pendingForThread} pending approval${pendingForThread === 1 ? '' : 's'} in this chat`}
                      >
                        {pendingForThread}
                      </span>
                    )}

                    {!isEditing && !isConfirmingDelete && (
                      <div className="thread-hover-actions" onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          className="mini-icon-btn"
                          title="Rename chat"
                          onClick={() => {
                            setEditingId(s.runId);
                            setEditValue(displayTitle);
                          }}
                        >
                          <EditIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="mini-icon-btn"
                          title="Fork chat"
                          onClick={() => void onForkSession(s.runId)}
                        >
                          <ForkIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="mini-icon-btn danger"
                          title="Delete chat"
                          onClick={() => setConfirmDeleteId(s.runId)}
                        >
                          <TrashIcon size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      {/* Bottom Navigation Rail */}
      <nav className="sidebar-nav" aria-label="Workspace sections">
        {activeNav !== 'chat' && (
          <button
            type="button"
            className="nav-item"
            onClick={() => onSelectNav('chat')}
          >
            <MessageIcon size={16} />
            <span>Back to Chat</span>
            {pendingApprovalCount > 0 && <span className="nav-badge warn">{pendingApprovalCount}</span>}
          </button>
        )}
        <button
          type="button"
          className={`nav-item ${activeNav === 'connectors' ? 'active' : ''}`}
          onClick={() => onSelectNav('connectors')}
        >
          <PlugIcon size={16} />
          <span>Connectors</span>
          {connectorsCount > 0 && <span className="nav-badge">{connectorsCount}</span>}
        </button>
        <button
          type="button"
          className={`nav-item ${activeNav === 'memories' ? 'active' : ''}`}
          onClick={() => onSelectNav('memories')}
        >
          <BrainIcon size={16} />
          <span>Memories</span>
        </button>
        <button
          type="button"
          className={`nav-item ${activeNav === 'settings' ? 'active' : ''}`}
          onClick={() => onSelectNav('settings')}
        >
          <SettingsIcon size={16} />
          <span>Settings</span>
        </button>
      </nav>
    </aside>
  );
});
