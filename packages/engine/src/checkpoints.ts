import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { GrantboundStore } from './grantbound-store.js';
import { isSensitiveHostPath, type Workspace } from './workspace.js';

export const DEFAULT_MAX_CHECKPOINT_TOTAL_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_CHECKPOINT_FILE_BYTES = 5 * 1024 * 1024;
export const EXPIRED_CHECKPOINT_CONTENT = 'expired';

const RESTRICTED_CHECKPOINT_BASENAME_RE = /^(?:\.env(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|p12|pfx|jks))$/i;
const RESTRICTED_CHECKPOINT_CONTENT_RE = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----|\bsk-ant-[a-zA-Z0-9_-]{20,}|\bgh[pousr]_[a-zA-Z0-9]{20,}|\bgithub_pat_[a-zA-Z0-9_]{20,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/;

function isRestrictedSecretFile(relPath: string, content: string): boolean {
  const name = basename(relPath.replace(/\\/g, '/'));
  if (RESTRICTED_CHECKPOINT_BASENAME_RE.test(name)) return true;
  if (RESTRICTED_CHECKPOINT_CONTENT_RE.test(content)) return true;
  return false;
}

function isSafePathInside(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate));
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

function isSafeGitMetadataDir(candidate: string): boolean {
  const abs = resolve(candidate);
  if (isSensitiveHostPath(abs)) return false;
  try {
    const canon = realpathSync(abs);
    if (isSensitiveHostPath(canon)) return false;
  } catch {
    return false;
  }
  return true;
}

export type CheckpointSnapshotStatus = 'stored' | 'none' | 'expired' | 'too_large' | 'reversed';

export interface CheckpointManagerOptions {
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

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
  snapshotStatus?: CheckpointSnapshotStatus;
  previousBytes?: number;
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

export type CheckpointPreflightErrorCode =
  | 'CHECKPOINT_NOT_FOUND'
  | 'CHECKPOINT_EXPIRED'
  | 'CHECKPOINT_TOO_LARGE'
  | 'CHECKPOINT_GIT_BRANCH_MISMATCH'
  | 'CHECKPOINT_STALE_CONTENT'
  | 'REFUSE_UNLINK_SYMLINK'
  | 'REFUSE_UNLINK_DIRECTORY';

const NON_FORCEABLE_PREFLIGHT_CODES = new Set<string>([
  'CHECKPOINT_NOT_FOUND',
  'CHECKPOINT_EXPIRED',
  'CHECKPOINT_TOO_LARGE',
  'REFUSE_UNLINK_SYMLINK',
  'REFUSE_UNLINK_DIRECTORY',
]);

export function isNonForceablePreflightCode(code: string | undefined): boolean {
  return Boolean(code && NON_FORCEABLE_PREFLIGHT_CODES.has(code));
}

export interface CheckpointPreflightResult {
  ok: boolean;
  code?: CheckpointPreflightErrorCode;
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
  if (!refName || refName.includes('..') || refName.startsWith('/') || refName.includes('\\')) {
    return undefined;
  }
  for (const base of [gitDir, commonDir]) {
    if (!isSafeGitMetadataDir(base)) continue;
    const refPath = resolve(base, refName);
    if (!isSafePathInside(base, refPath) || isSensitiveHostPath(refPath)) continue;
    if (existsSync(refPath)) {
      try {
        const realRef = realpathSync(refPath);
        if (isSensitiveHostPath(realRef)) continue;
        const val = readFileSync(realRef, 'utf8').trim();
        if (/^[0-9a-f]{40,64}$/i.test(val)) return val;
      } catch { /* ignore */ }
    }
  }
  if (!isSafeGitMetadataDir(commonDir)) return undefined;
  const packedPath = resolve(commonDir, 'packed-refs');
  if (isSafePathInside(commonDir, packedPath) && existsSync(packedPath)) {
    try {
      const realPacked = realpathSync(packedPath);
      if (isSensitiveHostPath(realPacked)) return undefined;
      const lines = readFileSync(realPacked, 'utf8').split(/\r?\n/);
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
      const candidateGitDir = resolve(dirname(gitEntry), match[1].trim());
      if (!isSafeGitMetadataDir(candidateGitDir)) return { isGitRepo: false };
      gitDir = candidateGitDir;
    } else if (!isSafeGitMetadataDir(gitDir)) {
      return { isGitRepo: false };
    }
  } catch {
    return { isGitRepo: false };
  }

  let commonDir = gitDir;
  const commonDirFile = resolve(gitDir, 'commondir');
  if (existsSync(commonDirFile)) {
    try {
      const rel = readFileSync(commonDirFile, 'utf8').trim();
      if (rel) {
        const candidateCommon = resolve(gitDir, rel);
        if (isSafeGitMetadataDir(candidateCommon)) {
          commonDir = candidateCommon;
        }
      }
    } catch { /* ignore */ }
  }

  const headPath = resolve(gitDir, 'HEAD');
  if (!isSafePathInside(gitDir, headPath) || !existsSync(headPath)) return { isGitRepo: true };
  try {
    const realHead = realpathSync(headPath);
    if (isSensitiveHostPath(realHead)) return { isGitRepo: true };
    const headContent = readFileSync(realHead, 'utf8').trim();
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
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;

  constructor(private readonly store?: GrantboundStore, options?: CheckpointManagerOptions) {
    this.maxTotalBytes = Math.max(0, Math.floor(options?.maxTotalBytes ?? DEFAULT_MAX_CHECKPOINT_TOTAL_BYTES));
    this.maxFileBytes = Math.max(0, Math.floor(options?.maxFileBytes ?? DEFAULT_MAX_CHECKPOINT_FILE_BYTES));
  }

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

  private pruneMemoryBudget(excludeId?: string): string[] {
    let total = 0;
    for (const cp of this.byKey.values()) {
      if (cp.snapshotStatus === 'stored') {
        total += cp.previousBytes ?? (cp.previousContent !== undefined ? Buffer.byteLength(cp.previousContent, 'utf8') : 0);
      }
    }
    if (total <= this.maxTotalBytes) return [];

    const candidates = [...this.byKey.values()]
      .filter(cp => cp.snapshotStatus === 'stored' && cp.id !== excludeId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const expiredIds: string[] = [];
    for (const cp of candidates) {
      if (total <= this.maxTotalBytes) break;
      const bytes = cp.previousBytes ?? (cp.previousContent !== undefined ? Buffer.byteLength(cp.previousContent, 'utf8') : 0);
      cp.previousContent = EXPIRED_CHECKPOINT_CONTENT;
      cp.previousBytes = 0;
      cp.snapshotStatus = 'expired';
      expiredIds.push(cp.id);
      total = Math.max(0, total - bytes);
    }
    return expiredIds;
  }

  async captureBeforeWrite(
    workspace: Workspace,
    requestId: string,
    relPath: string,
    meta?: CheckpointCaptureMeta,
  ): Promise<FileCheckpoint> {
    // Validate workspace containment BEFORE attempting stat/readText so traversal paths immediately throw
    workspace.resolvePath(relPath);
    let existed = true;
    let previousContent: string | undefined;
    let snapshotStatus: CheckpointSnapshotStatus = 'stored';
    let previousBytes = 0;
    try {
      const abs = await workspace.resolveExisting(relPath);
      const info = await stat(abs);
      if (!info.isFile()) {
        existed = false;
        snapshotStatus = 'none';
      } else if (info.size > this.maxFileBytes) {
        existed = true;
        snapshotStatus = 'too_large';
        previousContent = EXPIRED_CHECKPOINT_CONTENT;
        previousBytes = 0;
      } else {
        const content = await workspace.readText(relPath);
        const byteLen = Buffer.byteLength(content, 'utf8');
        if (byteLen > this.maxFileBytes) {
          existed = true;
          snapshotStatus = 'too_large';
          previousContent = EXPIRED_CHECKPOINT_CONTENT;
          previousBytes = 0;
        } else if (isRestrictedSecretFile(relPath, content)) {
          // Never persist plaintext secrets (.env, private keys, API tokens) in SQLite checkpoints
          existed = true;
          snapshotStatus = 'expired';
          previousContent = EXPIRED_CHECKPOINT_CONTENT;
          previousBytes = 0;
        } else {
          existed = true;
          snapshotStatus = 'stored';
          previousContent = content;
          previousBytes = byteLen;
        }
      }
    } catch (err) {
      if (err instanceof Error && (err.message === 'PATH_OUTSIDE_WORKSPACE' || err.message === 'PATH_SENSITIVE_HOST_DENIED')) {
        throw err;
      }
      existed = false;
      snapshotStatus = 'none';
      previousBytes = 0;
    }
    const normalizedPath = workspace.rel(workspace.resolvePath(relPath)).replace(/\\/g, '/');
    const gitState = readWorkspaceGitState(workspace.root);
    const checkpoint: FileCheckpoint = {
      id: requestId,
      path: normalizedPath,
      existed,
      previousContent,
      snapshotStatus,
      previousBytes,
      actorId: meta?.actorId,
      sessionId: meta?.sessionId,
      gitBranch: gitState.branch,
      gitHead: gitState.head,
      createdAt: new Date().toISOString(),
    };
    this.byKey.set(requestId, checkpoint);
    if (this.store) {
      await this.store.saveCheckpoint(checkpoint);
      if (snapshotStatus === 'stored' && this.store.pruneCheckpointsToBudget) {
        const expiredIds = await this.store.pruneCheckpointsToBudget(this.maxTotalBytes, requestId);
        for (const expiredId of expiredIds) {
          const cached = this.byKey.get(expiredId);
          if (cached) {
            cached.previousContent = EXPIRED_CHECKPOINT_CONTENT;
            cached.previousBytes = 0;
            cached.snapshotStatus = 'expired';
          }
        }
      }
      this.trimMemoryCache();
    } else if (snapshotStatus === 'stored') {
      this.pruneMemoryBudget(requestId);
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

  /** Clear stored snapshot bytes after a receipt has been reversed (double-undo is disallowed). */
  async markReversed(receiptOrRequestId: string): Promise<void> {
    const mapped = this.byReceipt.get(receiptOrRequestId) ?? receiptOrRequestId;
    const mem = this.byKey.get(mapped);
    if (mem) {
      mem.previousContent = EXPIRED_CHECKPOINT_CONTENT;
      mem.previousBytes = 0;
      mem.snapshotStatus = 'reversed';
    }
    if (this.store?.markCheckpointReversed) {
      const id = await this.store.markCheckpointReversed(receiptOrRequestId).catch(() => undefined);
      if (id) {
        const cached = this.byKey.get(id);
        if (cached) {
          cached.previousContent = EXPIRED_CHECKPOINT_CONTENT;
          cached.previousBytes = 0;
          cached.snapshotStatus = 'reversed';
        }
      }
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
      const all = [...this.byKey.values()];
      const cpIdx = all.findIndex(other => other.id === cp.id);
      candidates = all.filter(
        (other, idx) =>
          other.path === cp.path
          && other.id !== cp.id
          && (other.createdAt > cp.createdAt || (other.createdAt === cp.createdAt && cpIdx >= 0 && idx > cpIdx)),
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

    // 0. Snapshot availability check (cannot be bypassed by force=true; missing/expired payload cannot be restored)
    const status: CheckpointSnapshotStatus =
      cp.snapshotStatus ?? (cp.existed ? (cp.previousContent !== undefined ? 'stored' : 'expired') : 'none');
    if (status === 'too_large') {
      const limitLabel = this.maxFileBytes >= 1024 * 1024
        ? `${Number((this.maxFileBytes / (1024 * 1024)).toFixed(2))}MB`
        : `${this.maxFileBytes}B`;
      return {
        ok: false,
        code: 'CHECKPOINT_TOO_LARGE',
        message: `CHECKPOINT_TOO_LARGE:${cp.path} exceeded the ${limitLabel} checkpoint file size limit and cannot be reverted`,
        checkpoint: cp,
      };
    }
    if (status === 'expired' || status === 'reversed' || (cp.existed && cp.previousContent === undefined)) {
      return {
        ok: false,
        code: 'CHECKPOINT_EXPIRED',
        message: `CHECKPOINT_EXPIRED:Snapshot for ${cp.path} has expired and cannot be reverted`,
        checkpoint: cp,
      };
    }

    const force = Boolean(options?.force);
    const currentGit = readWorkspaceGitState(workspace.root);
    const normCpPath = (() => {
      try {
        return workspace.rel(workspace.resolvePath(cp.path)).replace(/\\/g, '/');
      } catch {
        return cp.path.replace(/\\/g, '/').replace(/^\.\//, '');
      }
    })();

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
    const sim = options?.simulatedFiles?.get(normCpPath) ?? options?.simulatedFiles?.get(cp.path);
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
        options.simulatedFiles.set(normCpPath, { exists: true, content: cp.previousContent ?? '' });
      } else {
        options.simulatedFiles.set(normCpPath, { exists: false });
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
      if (
        cp.snapshotStatus === 'expired'
        || cp.snapshotStatus === 'too_large'
        || cp.snapshotStatus === 'reversed'
        || cp.previousContent === undefined
      ) {
        throw new Error(cp.snapshotStatus === 'too_large' ? 'CHECKPOINT_TOO_LARGE' : 'CHECKPOINT_EXPIRED');
      }
      await workspace.writeText(cp.path, cp.previousContent);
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
