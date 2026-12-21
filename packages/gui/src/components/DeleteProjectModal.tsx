import React, { useEffect, useState } from 'react';
import { basenamePath } from '../api';
import { FolderIcon, PlusIcon, TrashIcon } from './Icons';

interface DeleteProjectModalProps {
  projectPath: string;
  isCurrentWorkspace: boolean;
  fallbackWorkspace: string | null;
  onClose: () => void;
  onRemoveProject: (path: string) => Promise<void>;
  onOpenAnotherFolder: () => void;
  onCreateAnotherProject: () => void;
}

export function DeleteProjectModal({
  projectPath,
  isCurrentWorkspace,
  fallbackWorkspace,
  onClose,
  onRemoveProject,
  onOpenAnotherFolder,
  onCreateAnotherProject,
}: DeleteProjectModalProps) {
  const projectName = basenamePath(projectPath);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const blockedOnlyActive = isCurrentWorkspace && !fallbackWorkspace;

  const handleConfirm = async () => {
    if (busy || blockedOnlyActive) return;
    setBusy(true);
    setError(null);
    try {
      await onRemoveProject(projectPath);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove project from Studio');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Remove project ${projectName} from Studio`}
      onMouseDown={e => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal-card">
        <div className="modal-header">
          <div className="connector-title-wrap">
            <TrashIcon size={16} />
            <strong>Remove Project from Studio</strong>
          </div>
          <button type="button" className="btn subtle" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>

        <div className="callout-info">
          <FolderIcon size={15} />
          <div>
            <strong>{projectName}</strong>
            <p className="mono">{projectPath}</p>
          </div>
        </div>

        {error && <div className="alert-error">{error}</div>}

        {blockedOnlyActive ? (
          <div className="form-stack">
            <div className="alert-error">
              <strong>This is your only open project.</strong> Open or create another project first so Studio has a workspace to switch to before removing <code>{projectName}</code> from the project list.
            </div>
            <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn subtle"
                onClick={() => {
                  onClose();
                  onOpenAnotherFolder();
                }}
              >
                <FolderIcon size={13} /> Open Another Folder…
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  onClose();
                  onCreateAnotherProject();
                }}
              >
                <PlusIcon size={13} /> New Project…
              </button>
            </div>
          </div>
        ) : (
          <div className="form-stack">
            <p className="card-desc">
              This only removes <strong>{projectName}</strong> from your Grantbound Studio project list.{' '}
              <strong>Your folder and files on disk will not be deleted</strong> — you can reopen it anytime with{' '}
              <strong>Open Folder</strong>.
            </p>

            {isCurrentWorkspace && fallbackWorkspace && (
              <div className="hint-text">
                Studio will automatically switch to <strong>{basenamePath(fallbackWorkspace)}</strong> (<code className="mono">{fallbackWorkspace}</code>).
              </div>
            )}

            <div className="form-footer">
              <button type="button" className="btn subtle" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={busy}
                onClick={() => void handleConfirm()}
              >
                <TrashIcon size={13} /> {busy ? 'Removing…' : 'Remove from Studio'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
