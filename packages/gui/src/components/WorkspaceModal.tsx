import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiJson, basenamePath } from '../api';
import type { BrowseDirResponseDto } from '../types';
import { FolderIcon, PlusIcon } from './Icons';

export type WorkspaceModalMode = 'open' | 'create';

interface WorkspaceModalProps {
  mode: WorkspaceModalMode;
  currentWorkspace: string;
  recentWorkspaces?: string[];
  onChangeMode: (mode: WorkspaceModalMode) => void;
  onClose: () => void;
  onSwitchWorkspace: (path: string, options?: { create?: boolean }) => Promise<void>;
  onCreateProject: (payload: { parentDir: string; name: string; initGit: boolean }) => Promise<void>;
}

function parentDirOf(fullPath: string): string {
  const cleaned = fullPath.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx <= 0) return cleaned || '/';
  return cleaned.slice(0, idx);
}

export function WorkspaceModal({
  mode,
  currentWorkspace,
  recentWorkspaces = [],
  onChangeMode,
  onClose,
  onSwitchWorkspace,
  onCreateProject,
}: WorkspaceModalProps) {
  const [browseData, setBrowseData] = useState<BrowseDirResponseDto | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [openPath, setOpenPath] = useState(currentWorkspace);
  const [createIfMissing, setCreateIfMissing] = useState(false);

  const [projectName, setProjectName] = useState('');
  const [parentDir, setParentDir] = useState(() => parentDirOf(currentWorkspace));
  const [parentEntries, setParentEntries] = useState<string[]>([]);
  const [initGit, setInitGit] = useState(true);
  const [pickingParent, setPickingParent] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasNativePicker = Boolean(window.grantboundDesktop?.pickDirectory);

  const loadDirectory = useCallback(async (dir?: string, hidden = showHidden) => {
    setBrowseLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (dir) params.set('dir', dir);
      if (hidden) params.set('showHidden', '1');
      const data = await apiJson<BrowseDirResponseDto>(`/api/workspace/browse?${params.toString()}`);
      setBrowseData(data);
      if (mode === 'open') {
        setOpenPath(data.dir);
      }
      if (!parentDir && data.parent) {
        setParentDir(data.parent);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to browse folder');
    } finally {
      setBrowseLoading(false);
    }
  }, [mode, parentDir, showHidden]);

  useEffect(() => {
    setError(null);
    if (mode === 'open' || pickingParent) {
      const target = browseData?.dir || (pickingParent ? parentDir : currentWorkspace);
      void loadDirectory(target, showHidden);
    }
  }, [mode, pickingParent, showHidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch existing subfolder names inside parentDir when creating a project so duplicate names are caught immediately
  useEffect(() => {
    if (mode !== 'create') return;
    const trimmedParent = parentDir.trim();
    if (!trimmedParent) {
      setParentEntries([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ dir: trimmedParent, showHidden: '1' });
      void apiJson<BrowseDirResponseDto>(`/api/workspace/browse?${params.toString()}`)
        .then(data => {
          if (!cancelled) {
            setParentEntries(data.entries.map(e => e.name));
          }
        })
        .catch(() => {
          if (!cancelled) setParentEntries([]);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, parentDir]);

  const duplicateNameError = useMemo(() => {
    const trimmed = projectName.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();

    const siblingMatch = parentEntries.find(entry => entry.toLowerCase() === lower);
    if (siblingMatch) {
      return `A folder named "${siblingMatch}" already exists in ${parentDir.trim()}. Choose a different name or use Open Folder.`;
    }

    const allKnown = [currentWorkspace, ...recentWorkspaces].filter(Boolean);
    for (const knownPath of allKnown) {
      const knownName = basenamePath(knownPath);
      if (knownName.toLowerCase() === lower) {
        return `A project named "${knownName}" already exists (${knownPath}). Choose a unique project name.`;
      }
    }
    return null;
  }, [projectName, parentEntries, parentDir, currentWorkspace, recentWorkspaces]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const handleOpenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = openPath.trim();
    if (!target) {
      setError('Enter or select a folder path.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSwitchWorkspace(target, { create: createIfMissing });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open folder');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = projectName.trim();
    const parent = parentDir.trim();
    if (!name) {
      setError('Enter a project name.');
      return;
    }
    if (duplicateNameError) {
      setError(duplicateNameError);
      return;
    }
    if (!parent) {
      setError('Choose a parent directory.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreateProject({ parentDir: parent, name, initGit });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setBusy(false);
    }
  };

  const handleNativeBrowseForOpen = async () => {
    if (!window.grantboundDesktop?.pickDirectory) return;
    setError(null);
    try {
      const picked = await window.grantboundDesktop.pickDirectory('Open Project Folder');
      if (!picked) return;
      setBusy(true);
      await onSwitchWorkspace(picked);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open folder');
    } finally {
      setBusy(false);
    }
  };

  const handleNativeBrowseForParent = async () => {
    if (!window.grantboundDesktop?.pickDirectory) {
      setPickingParent(v => !v);
      return;
    }
    try {
      const picked = await window.grantboundDesktop.pickDirectory('Choose Parent Location for New Project');
      if (picked) setParentDir(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to choose folder');
    }
  };

  const previewSeparator = parentDir.includes('\\') && !parentDir.includes('/') ? '\\' : '/';
  const previewPath = parentDir.trim() && projectName.trim()
    ? `${parentDir.trim().replace(/[\\/]+$/, '')}${previewSeparator}${projectName.trim()}`
    : '';

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? 'Create New Project' : 'Open Folder'}
      onMouseDown={e => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal-card">
        <div className="modal-header">
          <div className="modal-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'open'}
              className={`modal-tab ${mode === 'open' ? 'active' : ''}`}
              disabled={busy}
              onClick={() => {
                setPickingParent(false);
                onChangeMode('open');
              }}
            >
              <FolderIcon size={14} /> Open Folder
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'create'}
              className={`modal-tab ${mode === 'create' ? 'active' : ''}`}
              disabled={busy}
              onClick={() => onChangeMode('create')}
            >
              <PlusIcon size={14} /> New Project
            </button>
          </div>
          <button type="button" className="btn subtle" disabled={busy} onClick={onClose}>
            Close
          </button>
        </div>

        {error && <div className="alert-error">{error}</div>}

        {mode === 'open' ? (
          <form className="form-stack" onSubmit={e => void handleOpenSubmit(e)}>
            <div className="field">
              <span>Folder path</span>
              <div className="input-row">
                <input
                  value={openPath}
                  onChange={e => setOpenPath(e.target.value)}
                  placeholder="/path/to/your/project or ~/code/my-app"
                  autoFocus
                />
                {hasNativePicker && (
                  <button
                    type="button"
                    className="btn subtle"
                    disabled={busy}
                    onClick={() => void handleNativeBrowseForOpen()}
                  >
                    System Picker…
                  </button>
                )}
              </div>
            </div>

            <div className="folder-browser">
              <div className="folder-browser-bar">
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn subtle"
                    disabled={browseLoading || !browseData?.parent}
                    onClick={() => browseData?.parent && void loadDirectory(browseData.parent)}
                  >
                    ↑ Up
                  </button>
                  <button
                    type="button"
                    className="btn subtle"
                    disabled={browseLoading || !browseData?.home}
                    onClick={() => browseData?.home && void loadDirectory(browseData.home)}
                  >
                    Home
                  </button>
                  <button
                    type="button"
                    className="btn subtle"
                    disabled={browseLoading}
                    onClick={() => void loadDirectory(openPath.trim() || currentWorkspace)}
                  >
                    Go
                  </button>
                </div>
                <label className="checkbox-row muted-tiny">
                  <input
                    type="checkbox"
                    checked={showHidden}
                    onChange={e => setShowHidden(e.target.checked)}
                  />
                  <span>Show hidden</span>
                </label>
              </div>

              <div className="folder-browser-list">
                {browseLoading ? (
                  <div className="sidebar-empty">Loading folders…</div>
                ) : !browseData || browseData.entries.length === 0 ? (
                  <div className="sidebar-empty">No subfolders in this directory.</div>
                ) : (
                  browseData.entries.map(entry => (
                    <div key={entry.path} className="folder-row">
                      <button
                        type="button"
                        className="folder-row-nav"
                        onClick={() => void loadDirectory(entry.path)}
                        title={`Browse ${entry.path}`}
                      >
                        <FolderIcon size={14} />
                        <span className="folder-row-name">{entry.name}</span>
                        {entry.isGitRepo && <span className="badge">git</span>}
                        {entry.hasHarness && <span className="badge allow">studio</span>}
                      </button>
                      <button
                        type="button"
                        className="btn subtle"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setError(null);
                          try {
                            await onSwitchWorkspace(entry.path);
                            onClose();
                          } catch (err) {
                            setError(err instanceof Error ? err.message : 'Failed to open folder');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Open
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="form-footer">
              <label className="checkbox-row muted-tiny">
                <input
                  type="checkbox"
                  checked={createIfMissing}
                  onChange={e => setCreateIfMissing(e.target.checked)}
                />
                <span>Create folder if it does not exist</span>
              </label>
              <button type="submit" className="btn primary" disabled={busy || !openPath.trim()}>
                {busy ? 'Opening…' : 'Open This Folder'}
              </button>
            </div>
          </form>
        ) : (
          <form className="form-stack" onSubmit={e => void handleCreateSubmit(e)}>
            <label className="field">
              <span>Project name</span>
              <input
                value={projectName}
                onChange={e => setProjectName(e.target.value)}
                placeholder="e.g. my-api, grantbound-demo, website-v2"
                aria-invalid={Boolean(duplicateNameError)}
                autoFocus
                required
              />
              {duplicateNameError && <span className="inline-error">{duplicateNameError}</span>}
            </label>

            <div className="field">
              <span>Location (parent folder)</span>
              <div className="input-row">
                <input
                  value={parentDir}
                  onChange={e => setParentDir(e.target.value)}
                  placeholder="/path/to/projects or ~/projects"
                  required
                />
                <button
                  type="button"
                  className="btn subtle"
                  onClick={() => void handleNativeBrowseForParent()}
                >
                  {hasNativePicker ? 'Browse…' : pickingParent ? 'Hide Browser' : 'Browse…'}
                </button>
              </div>
            </div>

            {pickingParent && !hasNativePicker && (
              <div className="folder-browser">
                <div className="folder-browser-bar">
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn subtle"
                      disabled={browseLoading || !browseData?.parent}
                      onClick={() => browseData?.parent && void loadDirectory(browseData.parent)}
                    >
                      ↑ Up
                    </button>
                    <button
                      type="button"
                      className="btn subtle"
                      disabled={browseLoading || !browseData?.home}
                      onClick={() => browseData?.home && void loadDirectory(browseData.home)}
                    >
                      Home
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!browseData?.dir}
                      onClick={() => {
                        if (browseData?.dir) {
                          setParentDir(browseData.dir);
                          setPickingParent(false);
                        }
                      }}
                    >
                      Use This Folder
                    </button>
                  </div>
                  <span className="muted-tiny mono">{browseData?.dir ?? ''}</span>
                </div>
                <div className="folder-browser-list">
                  {browseLoading ? (
                    <div className="sidebar-empty">Loading folders…</div>
                  ) : !browseData || browseData.entries.length === 0 ? (
                    <div className="sidebar-empty">No subfolders here.</div>
                  ) : (
                    browseData.entries.map(entry => (
                      <div key={entry.path} className="folder-row">
                        <button
                          type="button"
                          className="folder-row-nav"
                          onClick={() => {
                            setParentDir(entry.path);
                            void loadDirectory(entry.path);
                          }}
                        >
                          <FolderIcon size={14} />
                          <span className="folder-row-name">{entry.name}</span>
                        </button>
                        <button
                          type="button"
                          className="btn subtle"
                          onClick={() => {
                            setParentDir(entry.path);
                            setPickingParent(false);
                          }}
                        >
                          Select
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {previewPath && !duplicateNameError && (
              <div className="callout-info">
                <FolderIcon size={15} />
                <div>
                  <strong>New project folder</strong>
                  <p className="mono">{previewPath}</p>
                </div>
              </div>
            )}

            <div className="form-footer">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={initGit}
                  onChange={e => setInitGit(e.target.checked)}
                />
                <span>Initialize Git repository</span>
              </label>
              <button
                type="submit"
                className="btn primary"
                disabled={busy || !projectName.trim() || !parentDir.trim() || Boolean(duplicateNameError)}
              >
                {busy ? 'Creating…' : 'Create & Open Project'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
