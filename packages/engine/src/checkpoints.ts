import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { GrantboundStore } from './grantbound-store.js';
import type { Workspace } from './workspace.js';

export interface WorkspaceGitState {
  isGitRepo: boolean;
  branch?: string;
  head?: string;
}

export interface FileCheckpoint {
  id: string;
  receiptId?: string;
  path: string;
  existed: boolean;
  previousContent?: string;
  afterHash?: string;
  actorId?: string;
  sessionId?: string;
  gitBranch?: string;
  gitHead?: string;
  createdAt: string;
}

export interface CheckpointCaptureMeta {
  actorId?: string;
  sessionId?: string;
}

export interface CheckpointRevertOptions {
  force?: boolean;
  /** Optional simulated file map used by batch preflight to validate multi-edit LIFO chains without touching disk. */
  simulatedFiles?: Map<string, { exists: boolean; content?: string }>;
  /** Optional set of receipt IDs already reversed, used to filter conflict hints. */
  reversedReceiptIds?: Set<string>;
}

export interface CheckpointPreflightResult {
  ok: boolean;
  code?: 'CHECKPOINT_NOT_FOUND' | 'CHECKPOINT_GIT_BRANCH_MISMATCH' | 'CHECKPOINT_STALE_CONTENT' | 'REFUSE_UNLINK_SYMLINK' | 'REFUSE_UNLINK_DIRECTORY';
  message?: string;
  checkpoint?: FileCheckpoint;
  gitBranchRecorded?: string;
  gitBranchCurrent?: string;
  gitHeadChanged?: boolean;
  gitHeadBefore?: string;
  gitHeadCurrent?: string;
  newerReceiptIds?: string[];
}

export interface CheckpointRevertResult {
  reverted: boolean;
  path: string;
  action: 'restored' | 'deleted';
  warning?: 'GIT_HEAD_CHANGED';
  gitHeadBefore?: string;
  gitHeadCurrent?: string;
}

export function hashFileContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function readRefSha(gitDir: string, commonDir: string, refName: string): string | undefined {
  for (const base of [gitDir, commonDir]) {
    const refPath = resolve(base, refName);
    if (existsSync(refPath)) {
      try {
        const val = readFileSync(refPath, 'utf8').trim();
        if (/^[0-9a-f]{40,64}$/i.test(val)) return val;
      } catch { /* ignore */ }
    }
  }
  const packedPath = resolve(commonDir, 'packed-refs');
  if (existsSync(packedPath)) {
    try {
      const lines = readFileSync(packedPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const space = line.indexOf(' ');
        if (space <= 0) continue;
        const sha = line.slice(0, space).trim();
        const ref = line.slice(space + 1).trim();
        if (ref === refName && /^[0-9a-f]{40,64}$/i.test(sha)) return sha;
      }
    } catch { /* ignore */ }
  }
  return undefined;
}

/** Lightweight, zero-subprocess Git state reader supporting regular repos and git worktrees. */
export function readWorkspaceGitState(workspaceRoot: string): WorkspaceGitState {
  let dir = resolve(workspaceRoot);
  let gitEntry: string | undefined;
  for (let i = 0; i < 64; i++) {
    const candidate = resolve(dir, '.git');
    if (existsSync(candidate)) {
      gitEntry = candidate;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!gitEntry) return { isGitRepo: false };

  let gitDir = gitEntry;
  try {
    const st = statSync(gitEntry);
    if (st.isFile()) {
      const raw = readFileSync(gitEntry, 'utf8').trim();
      const match = raw.match(/^gitdir:\s*(.+)$/i);
      if (!match?.[1]) return { isGitRepo: false };
      gitDir = resolve(dirname(gitEntry), match[1].trim());
    }
  } catch {
    return { isGitRepo: false };
  }

  let commonDir = gitDir;
  const commonDirFile = resolve(gitDir, 'commondir');
  if (existsSync(commonDirFile)) {
    try {
      const rel = readFileSync(commonDirFile, 'utf8').trim();
      if (rel) commonDir = resolve(gitDir, rel);
    } catch { /* ignore */ }
  }

  const headPath = resolve(gitDir, 'HEAD');
  if (!existsSync(headPath)) return { isGitRepo: true };
  try {
    const headContent = readFileSync(headPath, 'utf8').trim();
    if (headContent.startsWith('ref:')) {
      const refName = headContent.slice(4).trim();
      const branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : refName;
      const head = readRefSha(gitDir, commonDir, refName);
      return { isGitRepo: true, branch, head };
    }
    if (/^[0-9a-f]{40,64}$/i.test(headContent)) {
      return { isGitRepo: true, head: headContent };
    }
  } catch { /* ignore */ }
  return { isGitRepo: true };
}

/**
 * Tracks pre-mutation file snapshots and post-mutation content/Git metadata so
 * workspace.write / workspace.edit receipts can be safely reversed via `grantbound.reverse(receiptId)`.
 */
const MAX_MEMORY_CHECKPOINTS = 200;

export class CheckpointManager {
  private readonly byKey = new Map<string, FileCheckpoint>();
  private readonly byReceipt = new Map<string, string>();

  constructor(private readonly store?: GrantboundStore) {}

  private trimMemoryCache(): void {
    // Only evict from RAM when a durable SQLite store is attached so lookup() can still hydrate from disk
    if (!this.store || this.byKey.size <= MAX_MEMORY_CHECKPOINTS) return;
    const oldestKey = this.byKey.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = this.byKey.get(oldestKey);
      this.byKey.delete(oldestKey);
      if (oldest?.receiptId) {
        this.byReceipt.delete(oldest.receiptId);
      }
    }
  }

  async captureBeforeWrite(
    workspace: Workspace,
    requestId: string,
    relPath: string,
    meta?: CheckpointCaptureMeta,
  ): Promise<FileCheckpoint> {
    // Validate workspace containment BEFORE attempting readText so traversal paths immediately throw
    workspace.resolvePath(relPath);
    let existed = true;
    let previousContent: string | undefined;
    try {
      previousContent = await workspace.readText(relPath);
    } catch (err) {
      if (err instanceof Error && (err.message === 'PATH_OUTSIDE_WORKSPACE' || err.message === 'PATH_SENSITIVE_HOST_DENIED')) {
        throw err;
      }
      existed = false;
    }
    const gitState = readWorkspaceGitState(workspace.root);
    const checkpoint: FileCheckpoint = {
      id: requestId,
      path: relPath,
      existed,
      previousContent,
      actorId: meta?.actorId,
      sessionId: meta?.sessionId,
      gitBranch: gitState.branch,
      gitHead: gitState.head,
      createdAt: new Date().toISOString(),
    };
    this.byKey.set(requestId, checkpoint);
    if (this.store) {
      await this.store.saveCheckpoint(checkpoint);
      this.trimMemoryCache();
    }
    return checkpoint;
  }

  /** Record SHA-256 of the file immediately after a successful write/edit so stale/out-of-order undos are detected. */
  async recordAfterWrite(workspace: Workspace, requestId: string, relPath: string, writtenContent?: string): Promise<string | undefined> {
    let content = writtenContent;
    if (content === undefined) {
      try {
        content = await workspace.readText(relPath);
      } catch {
        return undefined;
      }
    }
    const afterHash = hashFileContent(content);
    const cp = this.byKey.get(requestId);
    if (cp) {
      cp.afterHash = afterHash;
    }
    if (this.store?.updateCheckpointAfterHash) {
      await this.store.updateCheckpointAfterHash(requestId, afterHash);
    }
    return afterHash;
  }

  async remove(requestId: string): Promise<void> {
    const cp = this.byKey.get(requestId);
    this.byKey.delete(requestId);
    if (cp?.receiptId) {
      this.byReceipt.delete(cp.receiptId);
    }
    if (this.store?.deleteCheckpoint) {
      await this.store.deleteCheckpoint(requestId).catch(() => {});
    }
  }

  bindReceipt(requestId: string, receiptId: string): void {
    const cp = this.byKey.get(requestId);
    if (cp) {
      cp.receiptId = receiptId;
      this.byReceipt.set(receiptId, requestId);
      if (this.store) {
        void this.store.bindCheckpointReceipt(requestId, receiptId).catch(() => {});
      }
    }
  }

  async lookup(receiptOrRequestId: string): Promise<FileCheckpoint | undefined> {
    const mapped = this.byReceipt.get(receiptOrRequestId) ?? receiptOrRequestId;
    const mem = this.byKey.get(mapped);
    if (mem) return mem;
    if (this.store) return this.store.getCheckpoint(receiptOrRequestId);
    return undefined;
  }

  async listBySession(sessionId: string): Promise<FileCheckpoint[]> {
    if (this.store?.listCheckpointsBySession) {
      return this.store.listCheckpointsBySession(sessionId);
    }
    return [...this.byKey.values()].filter(cp => cp.sessionId === sessionId);
  }

  private async listNewerReceiptIds(cp: FileCheckpoint, reversedReceiptIds?: Set<string>): Promise<string[]> {
    let candidates: FileCheckpoint[] = [];
    if (this.store?.listNewerCheckpointsForPath) {
      candidates = await this.store.listNewerCheckpointsForPath(cp.path, cp.createdAt, cp.id);
    } else {
      candidates = [...this.byKey.values()].filter(
        other => other.path === cp.path && other.id !== cp.id && other.createdAt >= cp.createdAt,
      );
    }
    return candidates
      .map(c => c.receiptId ?? c.id)
      .filter(id => !reversedReceiptIds?.has(id));
  }

  /** Validate whether reversing `receiptOrRequestId` is safe without mutating disk. */
  async preflightRevert(
    workspace: Workspace,
    receiptOrRequestId: string,
    options?: CheckpointRevertOptions,
  ): Promise<CheckpointPreflightResult> {
    const cp = await this.lookup(receiptOrRequestId);
    if (!cp) {
      return {
        ok: false,
        code: 'CHECKPOINT_NOT_FOUND',
        message: `CHECKPOINT_NOT_FOUND:${receiptOrRequestId}`,
      };
    }

    const force = Boolean(options?.force);
    const currentGit = readWorkspaceGitState(workspace.root);

    // 1. Git branch safety check (prevents overwriting a different checked-out branch)
    if (!force && cp.gitBranch && currentGit.isGitRepo && currentGit.branch !== cp.gitBranch) {
      const currentLabel = currentGit.branch ?? 'detached HEAD';
      return {
        ok: false,
        code: 'CHECKPOINT_GIT_BRANCH_MISMATCH',
        message: `CHECKPOINT_GIT_BRANCH_MISMATCH:Checkpoint for ${cp.path} was recorded on branch "${cp.gitBranch}" but workspace is on "${currentLabel}"`,
        checkpoint: cp,
        gitBranchRecorded: cp.gitBranch,
        gitBranchCurrent: currentLabel,
      };
    }

    // 2. Symlink / directory safety check before reading or unlinking disk files
    const sim = options?.simulatedFiles?.get(cp.path);
    if (!sim) {
      const candidate = workspace.resolvePath(cp.path);
      try {
        const linkInfo = await lstat(candidate);
        if (linkInfo.isSymbolicLink()) {
          return {
            ok: false,
            code: 'REFUSE_UNLINK_SYMLINK',
            message: 'REFUSE_UNLINK_SYMLINK',
            checkpoint: cp,
          };
        }
        if (linkInfo.isDirectory()) {
          return {
            ok: false,
            code: 'REFUSE_UNLINK_DIRECTORY',
            message: 'REFUSE_UNLINK_DIRECTORY',
            checkpoint: cp,
          };
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') throw err;
      }
    }

    // 3. Content freshness check (prevents silent clobbering of out-of-order subagent, bash, or human edits)
    if (!force && cp.afterHash) {
      let currentContent: string | undefined;
      if (sim) {
        currentContent = sim.exists ? (sim.content ?? '') : undefined;
      } else {
        try {
          currentContent = await workspace.readText(cp.path);
        } catch {
          currentContent = undefined;
        }
      }
      const currentHash = currentContent !== undefined ? hashFileContent(currentContent) : undefined;
      if (currentHash !== cp.afterHash) {
        const newerReceiptIds = await this.listNewerReceiptIds(cp, options?.reversedReceiptIds);
        const hint = newerReceiptIds.length > 0
          ? ` (newer receipt(s) on ${cp.path}: ${newerReceiptIds.join(', ')})`
          : '';
        return {
          ok: false,
          code: 'CHECKPOINT_STALE_CONTENT',
          message: `CHECKPOINT_STALE_CONTENT:${cp.path} was modified after this edit${hint}; undo newer changes first or pass force=true`,
          checkpoint: cp,
          newerReceiptIds,
        };
      }
    }

    // Update simulated file state if batch preflight provided a map
    if (options?.simulatedFiles) {
      if (cp.existed) {
        options.simulatedFiles.set(cp.path, { exists: true, content: cp.previousContent ?? '' });
      } else {
        options.simulatedFiles.set(cp.path, { exists: false });
      }
    }

    const gitHeadChanged = Boolean(cp.gitHead && currentGit.isGitRepo && currentGit.head && cp.gitHead !== currentGit.head);
    return {
      ok: true,
      checkpoint: cp,
      gitBranchRecorded: cp.gitBranch,
      gitBranchCurrent: currentGit.branch,
      gitHeadChanged,
      gitHeadBefore: cp.gitHead,
      gitHeadCurrent: currentGit.head,
    };
  }

  async revert(
    workspace: Workspace,
    receiptOrRequestId: string,
    options?: CheckpointRevertOptions,
  ): Promise<CheckpointRevertResult> {
    const check = await this.preflightRevert(workspace, receiptOrRequestId, options);
    if (!check.ok || !check.checkpoint) {
      throw new Error(check.message ?? check.code ?? `CHECKPOINT_NOT_FOUND:${receiptOrRequestId}`);
    }
    const cp = check.checkpoint;
    const warningMeta = check.gitHeadChanged
      ? {
          warning: 'GIT_HEAD_CHANGED' as const,
          gitHeadBefore: check.gitHeadBefore,
          gitHeadCurrent: check.gitHeadCurrent,
        }
      : {};

    if (cp.existed) {
      await workspace.writeText(cp.path, cp.previousContent ?? '');
      return { reverted: true, path: cp.path, action: 'restored', ...warningMeta };
    }
    const candidate = workspace.resolvePath(cp.path);
    let linkInfo;
    try {
      linkInfo = await lstat(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { reverted: true, path: cp.path, action: 'deleted', ...warningMeta };
      }
      throw err;
    }
    if (linkInfo.isSymbolicLink()) {
      throw new Error('REFUSE_UNLINK_SYMLINK');
    }
    if (linkInfo.isDirectory()) {
      throw new Error('REFUSE_UNLINK_DIRECTORY');
    }
    const resolved = await workspace.resolveExisting(cp.path);
    await unlink(resolved);
    return { reverted: true, path: cp.path, action: 'deleted', ...warningMeta };
  }
}
