import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import './sqlite-warning.js';
import {
  defineCapability,
  type Capability,
  type ExecutionContext,
  type Grantbound,
  type UiHints,
} from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';
import { allowCapabilitiesFor, installExternalInputGuardrailForCapability } from './grants.js';
import { scrubEnv } from './sandbox.js';
import { isSensitiveHostPath, type Workspace } from './workspace.js';

const execFileAsync = promisify(execFile);

const WORKTREES_SUBDIR = 'worktrees';
const WORKTREE_INCLUDE_FILE = '.worktreeinclude';
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_MYERS_EDIT_DISTANCE = 2_500;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

const SAFE_GIT_REF_RE = /^[a-zA-Z0-9._/~^@+-]+$/;
const SAFE_REMOTE_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const GRANTBOUND_DB_RE = /^grantbound\.db(?:-wal|-shm)?$/i;

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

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

export interface ComputeLineDiffOptions {
  contextLines?: number;
  path?: string;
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

export interface GitDiffStructuredOptions {
  scope?: GitDiffScope;
  baseRef?: string;
  path?: string;
  contextLines?: number;
  includeUntracked?: boolean;
  signal?: AbortSignal;
}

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

export interface CreateWorktreeOptions {
  name?: string;
  branch?: string;
  baseRef?: string;
  createBranch?: boolean;
  location?: 'harness' | 'sibling';
  includeFiles?: boolean;
  signal?: AbortSignal;
}

export interface CreateWorktreeResult {
  path: string;
  branch: string | null;
  head: string;
  created: boolean;
  copiedIncludes: string[];
}

export interface RemoveWorktreeOptions {
  force?: boolean;
  deleteBranch?: boolean;
  forceDeleteBranch?: boolean;
  signal?: AbortSignal;
}

export interface RemoveWorktreeResult {
  removed: boolean;
  path: string;
  branchDeleted: string | null;
}

export interface MergeWorktreeOptions {
  targetBranch?: string;
  strategy?: 'merge' | 'squash';
  commitMessage?: string;
  noFastForward?: boolean;
  abortOnConflict?: boolean;
  removeAfterMerge?: boolean;
  deleteBranchAfterMerge?: boolean;
  signal?: AbortSignal;
}

export interface MergeWorktreeResult {
  merged: boolean;
  strategy: 'merge' | 'squash';
  sourceBranch: string;
  targetBranch: string;
  commitHash: string | null;
  conflicts: string[];
  message: string;
}

export interface GitCommitOptions {
  amend?: boolean;
  allowEmpty?: boolean;
  signal?: AbortSignal;
}

export interface GitCommitResult {
  hash: string;
  shortHash: string;
  subject: string;
  amended: boolean;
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

export interface GitPushOptions {
  setUpstream?: boolean;
  forceWithLease?: boolean;
  signal?: AbortSignal;
}

export interface GitPushResult {
  remote: string;
  branch: string;
  output: string;
}

export interface GitCreatePrOptions {
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
  ghBin?: string;
  signal?: AbortSignal;
}

export interface GitCreatePrResult {
  url: string;
  number: number | null;
  title: string;
  base?: string;
  head?: string;
  draft: boolean;
}

export interface RegisterGitWorktreeCapabilitiesOptions {
  subjectId?: string;
  allowDelegate?: boolean;
  installExternalInputGuardrails?: boolean;
}

export const GIT_WORKTREE_CAPABILITIES = [
  'workspace.git_worktree_list',
  'workspace.git_worktree_create',
  'workspace.git_worktree_remove',
  'workspace.git_worktree_merge',
  'workspace.git_stage',
  'workspace.git_commit',
  'workspace.git_branch',
] as const;

export type GitWorktreeCapabilityId = (typeof GIT_WORKTREE_CAPABILITIES)[number];

// ---------------------------------------------------------------------------
// Internal Path, Ref, and Process Safety Helpers
// ---------------------------------------------------------------------------

function isInsideOrEqual(candidate: string, base: string): boolean {
  const normCandidate = CASE_INSENSITIVE_FS ? candidate.toLowerCase() : candidate;
  const normBase = CASE_INSENSITIVE_FS ? base.toLowerCase() : base;
  const rel = relative(normBase, normCandidate);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

async function canonicalize(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return resolve(target);
  }
}

function isBlockedInternalRelPath(posixRel: string): boolean {
  const cleaned = posixRel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned === '.') return false;
  const segments = cleaned.split('/').filter(Boolean);
  const first = (segments[0] ?? '').toLowerCase();
  if (first === HARNESS_DIR || first === '.git') return true;
  for (const seg of segments) {
    if (GRANTBOUND_DB_RE.test(seg)) return true;
  }
  return false;
}

async function assertSafeGitRelativePath(repoRoot: string, rawPath: string): Promise<string> {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('GIT_PATH_REQUIRED');
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`GIT_INVALID_PATH: control characters not allowed in "${rawPath}"`);
  }
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || isAbsolute(rawPath)) {
    throw new Error(`GIT_PATH_OUTSIDE_REPO: "${rawPath}"`);
  }
  const segments = normalized.split('/');
  if (segments.some(s => s === '..')) {
    throw new Error(`GIT_PATH_OUTSIDE_REPO: "${rawPath}"`);
  }
  if (isBlockedInternalRelPath(normalized)) {
    throw new Error(`HARNESS_INTERNAL_PATH_DENIED: refusing git operation on "${rawPath}"`);
  }

  const canonRoot = await canonicalize(repoRoot);
  const abs = resolve(canonRoot, normalized);
  if (!isInsideOrEqual(abs, canonRoot)) {
    throw new Error(`GIT_PATH_OUTSIDE_REPO: "${rawPath}"`);
  }
  if (isSensitiveHostPath(abs)) {
    throw new Error(`PATH_SENSITIVE_HOST_DENIED: "${rawPath}"`);
  }

  // Verify nearest existing ancestor does not symlink outside repo or into .harness/
  let probe = dirname(abs);
  while (true) {
    try {
      const realParent = await realpath(probe);
      if (!isInsideOrEqual(realParent, canonRoot)) {
        throw new Error(`GIT_PATH_OUTSIDE_REPO: "${rawPath}"`);
      }
      const relParent = relative(canonRoot, realParent).replace(/\\/g, '/');
      if (isBlockedInternalRelPath(relParent)) {
        throw new Error(`HARNESS_INTERNAL_PATH_DENIED: refusing git operation on "${rawPath}"`);
      }
      break;
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.startsWith('GIT_PATH_OUTSIDE_REPO') || err.message.startsWith('HARNESS_INTERNAL_PATH_DENIED'))
      ) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') break;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }

  // Verify existing leaf symlink does not escape repo or point to .harness/grantbound.db
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      const targetReal = await realpath(abs);
      if (!isInsideOrEqual(targetReal, canonRoot)) {
        throw new Error(`GIT_PATH_OUTSIDE_REPO: "${rawPath}"`);
      }
      const relTarget = relative(canonRoot, targetReal).replace(/\\/g, '/');
      if (isBlockedInternalRelPath(relTarget)) {
        throw new Error(`HARNESS_INTERNAL_PATH_DENIED: refusing git operation on "${rawPath}"`);
      }
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith('GIT_PATH_OUTSIDE_REPO') || err.message.startsWith('HARNESS_INTERNAL_PATH_DENIED'))
    ) {
      throw err;
    }
    // ENOENT or dangling symlink for deleted tracked files is allowed
  }

  return normalized;
}

function assertSafeGitRef(ref: string): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith('-')) {
    throw new Error(`INVALID_GIT_REF: "${ref}"`);
  }
  if (
    clean.includes('..') &&
    !/^[a-zA-Z0-9._/~^@+-]+\.\.\.?[a-zA-Z0-9._/~^@+-]+$/.test(clean)
  ) {
    throw new Error(`INVALID_GIT_REF: "${ref}"`);
  }
  if (!SAFE_GIT_REF_RE.test(clean)) {
    throw new Error(`INVALID_GIT_REF: "${ref}"`);
  }
  return clean;
}

function assertSafeBranchName(name: string): string {
  const clean = name.trim();
  if (
    !clean ||
    clean.startsWith('-') ||
    clean.startsWith('/') ||
    clean.endsWith('/') ||
    clean.endsWith('.') ||
    clean.endsWith('.lock') ||
    clean.includes('..') ||
    clean.includes('//') ||
    clean.includes('@{') ||
    clean === '@' ||
    /[\x00-\x20\x7f~^:?*[\\]/.test(clean)
  ) {
    throw new Error(`INVALID_GIT_BRANCH: "${name}"`);
  }
  return clean;
}

function assertSafeRemoteName(remote: string): string {
  const clean = remote.trim();
  if (!clean || clean.startsWith('-') || !SAFE_REMOTE_RE.test(clean)) {
    throw new Error(`INVALID_GIT_REMOTE: "${remote}"`);
  }
  return clean;
}

function sanitizeWorktreeSlug(raw: string): string {
  const slug = raw
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  if (!slug || slug === '.' || slug === '..' || !SAFE_SLUG_RE.test(slug) || GRANTBOUND_DB_RE.test(slug)) {
    throw new Error(`INVALID_WORKTREE_NAME: "${raw}"`);
  }
  return slug;
}

const SAFE_GIT_AUTH_ENV_KEYS = [
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'GIT_ASKPASS',
  'XDG_CONFIG_HOME',
] as const;

const DEFENSIVE_GIT_CONFIG_FLAGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'protocol.ext.allow=never',
] as const;

function buildGitAuthEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = scrubEnv(source);
  for (const key of SAFE_GIT_AUTH_ENV_KEYS) {
    const val = source[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

interface GitExecOptions {
  signal?: AbortSignal;
  preserveEnv?: boolean;
  timeoutMs?: number;
}

async function runGit(
  cwd: string,
  args: string[],
  opts: GitExecOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const env = opts.preserveEnv ? buildGitAuthEnv(process.env) : scrubEnv(process.env);
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';

  try {
    const { stdout, stderr } = await execFileAsync('git', ['--no-pager', ...DEFENSIVE_GIT_CONFIG_FLAGS, ...args], {
      cwd,
      env,
      maxBuffer: GIT_MAX_BUFFER,
      timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      signal: opts.signal,
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (err) {
    const e = err as { code?: string | number; stdout?: string; stderr?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || 'git command failed').trim();
    const error = new Error(`GIT_COMMAND_FAILED: ${detail}`) as Error & {
      stdout?: string;
      stderr?: string;
      exitCode?: string | number;
    };
    error.stdout = String(e.stdout ?? '');
    error.stderr = String(e.stderr ?? '');
    error.exitCode = e.code;
    throw error;
  }
}

async function runGitWithStdin(
  cwd: string,
  args: string[],
  stdinData: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  const env = { ...scrubEnv(process.env), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['--no-pager', ...args], {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGTERM');
      }
    }, GIT_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`GIT_COMMAND_FAILED: ${err.message}`));
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        const detail = (stderr || stdout || `git exited with code ${code ?? 'unknown'}`).trim();
        rejectPromise(new Error(`GIT_COMMAND_FAILED: ${detail}`));
      }
    });

    child.stdin.end(stdinData, 'utf8');
  });
}

async function resolveGitRoot(root: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await runGit(root, ['rev-parse', '--show-toplevel'], { signal });
  const top = stdout.trim();
  if (!top) throw new Error('NOT_A_GIT_REPOSITORY');
  return canonicalize(top);
}

async function hasHeadCommit(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal });
    return true;
  } catch {
    return false;
  }
}

async function branchExistsLocal(repoRoot: string, branch: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { signal });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. Structured LCS / Myers Diff & Unified Diff Parser
// ---------------------------------------------------------------------------

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

interface RawEditOp {
  kind: DiffLineKind;
  content: string;
}

function myersDiff(a: string[], b: string[]): RawEditOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map(content => ({ kind: 'add', content }));
  if (m === 0) return a.map(content => ({ kind: 'del', content }));

  // Strip common prefix and suffix for O(1) fast-path on localized edits
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }

  const prefixOps: RawEditOp[] = [];
  for (let i = 0; i < prefix; i++) {
    prefixOps.push({ kind: 'context', content: a[i]! });
  }
  const suffixOps: RawEditOp[] = [];
  for (let i = n - suffix; i < n; i++) {
    suffixOps.push({ kind: 'context', content: a[i]! });
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const nMid = aMid.length;
  const mMid = bMid.length;

  if (nMid === 0 && mMid === 0) {
    return [...prefixOps, ...suffixOps];
  }
  if (nMid === 0) {
    return [...prefixOps, ...bMid.map(content => ({ kind: 'add' as const, content })), ...suffixOps];
  }
  if (mMid === 0) {
    return [...prefixOps, ...aMid.map(content => ({ kind: 'del' as const, content })), ...suffixOps];
  }

  const maxD = Math.min(nMid + mMid, MAX_MYERS_EDIT_DISTANCE);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    const curV = new Int32Array(2 * d + 1);
    const prevV = d > 0 ? trace[d - 1]! : undefined;

    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) {
        x = 0;
      } else {
        const downAvailable = k !== d;
        const rightAvailable = k !== -d;
        const downX = downAvailable ? (prevV![k + 1 + (d - 1)] ?? 0) : -1;
        const rightX = rightAvailable ? (prevV![k - 1 + (d - 1)] ?? 0) : -1;

        if (!rightAvailable || (downAvailable && rightX < downX)) {
          x = downX;
        } else {
          x = rightX + 1;
        }
      }

      let y = x - k;
      while (x < nMid && y < mMid && aMid[x] === bMid[y]) {
        x++;
        y++;
      }
      curV[k + d] = x;

      if (x === nMid && y === mMid) {
        foundD = d;
        break;
      }
    }

    trace.push(curV);
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    // Fallback when edit distance exceeds safety cap: replace middle block cleanly
    return [
      ...prefixOps,
      ...aMid.map(content => ({ kind: 'del' as const, content })),
      ...bMid.map(content => ({ kind: 'add' as const, content })),
      ...suffixOps,
    ];
  }

  // Backtrack shortest edit script from (nMid, mMid) to (0, 0)
  const midReversed: RawEditOp[] = [];
  let x = nMid;
  let y = mMid;

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d - 1]!;
    const k = x - y;
    const downAvailable = k !== d;
    const rightAvailable = k !== -d;
    const downX = downAvailable ? (prevV[k + 1 + (d - 1)] ?? 0) : -1;
    const rightX = rightAvailable ? (prevV[k - 1 + (d - 1)] ?? 0) : -1;

    const prevK = !rightAvailable || (downAvailable && rightX < downX) ? k + 1 : k - 1;
    const prevX = prevV[prevK + (d - 1)] ?? 0;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      midReversed.push({ kind: 'context', content: aMid[x - 1]! });
      x--;
      y--;
    }

    if (x === prevX) {
      midReversed.push({ kind: 'add', content: bMid[prevY]! });
    } else {
      midReversed.push({ kind: 'del', content: aMid[prevX]! });
    }
    x = prevX;
    y = prevY;
  }

  while (x > 0 && y > 0) {
    midReversed.push({ kind: 'context', content: aMid[x - 1]! });
    x--;
    y--;
  }

  midReversed.reverse();
  return [...prefixOps, ...midReversed, ...suffixOps];
}

/** Compute Myers/LCS line diff producing unified hunks with 1-based line numbers and raw patch strings. */
export function computeLineDiff(
  oldText: string,
  newText: string,
  options: ComputeLineDiffOptions = {},
): DiffHunk[] {
  const contextLines = Math.max(0, Math.floor(options.contextLines ?? 3));
  const oldArr = splitDiffLines(oldText);
  const newArr = splitDiffLines(newText);
  const rawOps = myersDiff(oldArr, newArr);

  let oldLineNo = 1;
  let newLineNo = 1;
  const numbered: DiffLine[] = rawOps.map(op => {
    if (op.kind === 'context') {
      return { kind: 'context', content: op.content, oldLineNumber: oldLineNo++, newLineNumber: newLineNo++ };
    }
    if (op.kind === 'del') {
      return { kind: 'del', content: op.content, oldLineNumber: oldLineNo++, newLineNumber: null };
    }
    return { kind: 'add', content: op.content, oldLineNumber: null, newLineNumber: newLineNo++ };
  });

  const changeIndices: number[] = [];
  for (let i = 0; i < numbered.length; i++) {
    if (numbered[i]!.kind !== 'context') {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(numbered.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const fileHeader = options.path
    ? `--- ${oldArr.length === 0 ? '/dev/null' : `a/${options.path}`}\n+++ ${newArr.length === 0 ? '/dev/null' : `b/${options.path}`}\n`
    : '';

  return ranges.map(({ start, end }) => {
    const lines = numbered.slice(start, end + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | null = null;
    let firstNew: number | null = null;

    for (const line of lines) {
      if (line.kind !== 'add') {
        oldCount++;
        if (firstOld === null) firstOld = line.oldLineNumber;
      }
      if (line.kind !== 'del') {
        newCount++;
        if (firstNew === null) firstNew = line.newLineNumber;
      }
    }

    let oldBefore = 0;
    let newBefore = 0;
    for (let i = 0; i < start; i++) {
      const op = numbered[i]!;
      if (op.kind !== 'add') oldBefore++;
      if (op.kind !== 'del') newBefore++;
    }

    const oldStart = oldCount === 0 ? oldBefore : (firstOld ?? 1);
    const newStart = newCount === 0 ? newBefore : (firstNew ?? 1);
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    const body = lines
      .map(line => {
        const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
        return `${prefix}${line.content}`;
      })
      .join('\n');

    return {
      header,
      oldStart,
      oldLines: oldCount,
      newStart,
      newLines: newCount,
      lines,
      patch: `${fileHeader}${header}\n${body}\n`,
    };
  });
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner.replace(/\\([\\nrt"0-7]{1,3})/g, (_m, seq: string) => {
      if (seq === '\\') return '\\';
      if (seq === '"') return '"';
      if (seq === 'n') return '\n';
      if (seq === 'r') return '\r';
      if (seq === 't') return '\t';
      if (/^[0-7]{3}$/.test(seq)) return String.fromCharCode(parseInt(seq, 8));
      return seq;
    });
  }
  return trimmed;
}

function stripDiffPrefix(raw: string): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted === '/dev/null') return '/dev/null';
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function parseDiffGitHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice('diff --git '.length);
  // Handle quoted paths: "a/foo bar" "b/foo bar"
  if (rest.startsWith('"')) {
    const match = rest.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*"|\S+)$/);
    if (match) {
      return { oldPath: stripDiffPrefix(match[1]!), newPath: stripDiffPrefix(match[2]!) };
    }
  }
  // Handle standard a/<path> b/<path> (including spaces in unquoted paths when a/ and b/ match)
  const bMarker = rest.indexOf(' b/');
  if (rest.startsWith('a/') && bMarker !== -1) {
    const oldCandidate = rest.slice(2, bMarker);
    const newCandidate = rest.slice(bMarker + 3);
    return { oldPath: oldCandidate, newPath: newCandidate };
  }
  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    return { oldPath: stripDiffPrefix(parts[0]!), newPath: stripDiffPrefix(parts[1]!) };
  }
  return null;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parse `git diff` unified diff output into structured per-file and per-hunk diff objects. */
export function parseUnifiedDiff(rawDiff: string): ParsedFileDiff[] {
  if (!rawDiff || rawDiff.trim() === '') return [];
  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  // Split into per-file chunks starting at `diff --git ` (or `--- ` for plain unified diffs)
  const fileBlocks: string[][] = [];
  let current: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('diff --git ')) {
      if (current.length > 0) fileBlocks.push(current);
      current = [line];
    } else if (
      current.length === 0 &&
      line.startsWith('--- ') &&
      i + 1 < lines.length &&
      lines[i + 1]!.startsWith('+++ ')
    ) {
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  if (current.length > 0) fileBlocks.push(current);

  const results: ParsedFileDiff[] = [];

  for (const block of fileBlocks) {
    let oldPath: string | null = null;
    let newPath: string | null = null;
    let status: ParsedFileStatus = 'modified';
    let binary = false;
    let additions = 0;
    let deletions = 0;

    const headerLines: string[] = [];
    const patchHeaderLines: string[] = [];
    const hunks: DiffHunk[] = [];

    let idx = 0;
    while (idx < block.length) {
      const line = block[idx]!;
      if (HUNK_HEADER_RE.test(line)) break;

      headerLines.push(line);

      if (line.startsWith('diff --git ')) {
        const parsed = parseDiffGitHeaderPaths(line);
        if (parsed) {
          oldPath = parsed.oldPath;
          newPath = parsed.newPath;
        }
        patchHeaderLines.push(line);
      } else if (line.startsWith('new file mode ')) {
        status = 'added';
        patchHeaderLines.push(line);
      } else if (line.startsWith('deleted file mode ')) {
        status = 'deleted';
        patchHeaderLines.push(line);
      } else if (line.startsWith('rename from ')) {
        status = 'renamed';
        oldPath = unquoteGitPath(line.slice('rename from '.length));
        patchHeaderLines.push(line);
      } else if (line.startsWith('rename to ')) {
        status = 'renamed';
        newPath = unquoteGitPath(line.slice('rename to '.length));
        patchHeaderLines.push(line);
      } else if (line.startsWith('copy from ')) {
        status = 'copied';
        oldPath = unquoteGitPath(line.slice('copy from '.length));
        patchHeaderLines.push(line);
      } else if (line.startsWith('copy to ')) {
        status = 'copied';
        newPath = unquoteGitPath(line.slice('copy to '.length));
        patchHeaderLines.push(line);
      } else if (line.startsWith('--- ')) {
        const p = stripDiffPrefix(line.slice(4).split('\t')[0] ?? '');
        if (p === '/dev/null') {
          status = 'added';
          oldPath = null;
        } else {
          oldPath = p;
        }
        patchHeaderLines.push(line);
      } else if (line.startsWith('+++ ')) {
        const p = stripDiffPrefix(line.slice(4).split('\t')[0] ?? '');
        if (p === '/dev/null') {
          status = 'deleted';
        } else {
          newPath = p;
        }
        patchHeaderLines.push(line);
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        binary = true;
      } else if (line.startsWith('* Unmerged path ')) {
        status = 'unmerged';
      }

      idx++;
    }

    const filePatchPrefix = patchHeaderLines.length > 0 ? `${patchHeaderLines.join('\n')}\n` : '';

    while (idx < block.length) {
      const headerLine = block[idx]!;
      const match = headerLine.match(HUNK_HEADER_RE);
      if (!match) {
        idx++;
        continue;
      }

      const oldStart = Number.parseInt(match[1]!, 10);
      const oldLines = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3]!, 10);
      const newLines = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;

      let curOld = oldStart;
      let curNew = newStart;
      const hunkLines: DiffLine[] = [];
      const rawHunkLines: string[] = [headerLine];
      idx++;

      while (idx < block.length && !HUNK_HEADER_RE.test(block[idx]!)) {
        const line = block[idx]!;
        rawHunkLines.push(line);

        if (line.startsWith('+')) {
          hunkLines.push({
            kind: 'add',
            content: line.slice(1),
            oldLineNumber: null,
            newLineNumber: curNew++,
          });
          additions++;
        } else if (line.startsWith('-')) {
          hunkLines.push({
            kind: 'del',
            content: line.slice(1),
            oldLineNumber: curOld++,
            newLineNumber: null,
          });
          deletions++;
        } else if (line.startsWith(' ')) {
          hunkLines.push({
            kind: 'context',
            content: line.slice(1),
            oldLineNumber: curOld++,
            newLineNumber: curNew++,
          });
        } else if (line.startsWith('\\')) {
          // "\ No newline at end of file" — keep in rawHunkLines without incrementing line numbers
        } else {
          hunkLines.push({
            kind: 'context',
            content: line,
            oldLineNumber: curOld++,
            newLineNumber: curNew++,
          });
        }
        idx++;
      }

      hunks.push({
        header: headerLine,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: hunkLines,
        patch: `${filePatchPrefix}${rawHunkLines.join('\n')}\n`,
      });
    }

    const effectivePath = newPath ?? oldPath ?? '';
    const effectiveOldPath = status === 'renamed' || status === 'copied'
      ? oldPath
      : (oldPath && oldPath !== effectivePath ? oldPath : null);

    results.push({
      path: effectivePath,
      oldPath: effectiveOldPath,
      status,
      binary,
      additions,
      deletions,
      hunks,
      rawHeader: headerLines.join('\n'),
      rawPatch: `${block.join('\n')}\n`,
    });
  }

  return results;
}

/** Return detailed Git status including branch, upstream, ahead/behind, staged, unstaged, untracked, and conflicted lists. */
export async function getGitStatusDetailed(root: string, signal?: AbortSignal): Promise<GitStatusDetailed> {
  const repoRoot = await resolveGitRoot(root, signal);
  const { stdout } = await runGit(repoRoot, ['status', '--porcelain=v2', '--branch', '-z'], { signal });

  let branch = '';
  let headCommit: string | null = null;
  let detached = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;

  const staged: GitStatusFile[] = [];
  const unstaged: GitStatusFile[] = [];
  const untracked: GitStatusFile[] = [];
  const conflicted: GitStatusFile[] = [];
  const files: GitStatusFile[] = [];

  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith('# ')) {
      const rest = entry.slice(2);
      if (rest.startsWith('branch.oid ')) {
        const oid = rest.slice('branch.oid '.length).trim();
        headCommit = oid === '(initial)' ? null : oid;
      } else if (rest.startsWith('branch.head ')) {
        const head = rest.slice('branch.head '.length).trim();
        if (head === '(detached)') {
          detached = true;
          branch = 'HEAD';
        } else {
          branch = head;
        }
      } else if (rest.startsWith('branch.upstream ')) {
        upstream = rest.slice('branch.upstream '.length).trim() || null;
      } else if (rest.startsWith('branch.ab ')) {
        const m = rest.match(/branch\.ab \+(\d+) -(\d+)/);
        if (m) {
          ahead = Number.parseInt(m[1]!, 10);
          behind = Number.parseInt(m[2]!, 10);
        }
      }
      continue;
    }

    if (entry.startsWith('? ')) {
      const filePath = entry.slice(2);
      if (isBlockedInternalRelPath(filePath)) continue;
      const item: GitStatusFile = {
        path: filePath,
        indexStatus: '?',
        workTreeStatus: '?',
        statusCode: '??',
      };
      untracked.push(item);
      files.push(item);
      continue;
    }

    if (entry.startsWith('1 ') || entry.startsWith('2 ') || entry.startsWith('u ')) {
      const kind = entry[0]!;
      const parts = entry.split(' ');
      const xy = parts[1] ?? '..';
      const indexStatus = (xy[0] ?? '.') === '.' ? ' ' : xy[0]!;
      const workTreeStatus = (xy[1] ?? '.') === '.' ? ' ' : xy[1]!;
      const statusCode = `${indexStatus}${workTreeStatus}`;

      let filePath = '';
      let oldPath: string | undefined;

      if (kind === '1') {
        // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
        filePath = parts.slice(8).join(' ');
      } else if (kind === '2') {
        // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
        filePath = parts.slice(9).join(' ');
        oldPath = tokens[i + 1];
        i++;
      } else {
        // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
        filePath = parts.slice(10).join(' ');
      }

      if (isBlockedInternalRelPath(filePath)) continue;

      const item: GitStatusFile = {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        indexStatus,
        workTreeStatus,
        statusCode,
      };
      files.push(item);

      if (kind === 'u') {
        conflicted.push(item);
      } else {
        if (indexStatus !== ' ') staged.push(item);
        if (workTreeStatus !== ' ') unstaged.push(item);
      }
    }
  }

  return {
    root: repoRoot,
    branch,
    headCommit,
    detached,
    upstream,
    ahead,
    behind,
    clean: files.length === 0,
    staged,
    unstaged,
    untracked,
    conflicted,
    files,
  };
}

async function resolveDefaultBaseRef(repoRoot: string, signal?: AbortSignal): Promise<string> {
  const candidates = ['main', 'master', 'origin/main', 'origin/master'];
  for (const candidate of candidates) {
    try {
      await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', candidate], { signal });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return 'HEAD~1';
}

/** Return structured parsed diffs for uncommitted, staged, branch, or commit scopes. */
export async function getGitDiffStructured(
  root: string,
  opts: GitDiffStructuredOptions = {},
): Promise<ParsedFileDiff[]> {
  const repoRoot = await resolveGitRoot(root, opts.signal);
  const scope: GitDiffScope = opts.scope ?? 'uncommitted';
  const contextArg =
    typeof opts.contextLines === 'number' && Number.isFinite(opts.contextLines) && opts.contextLines >= 0
      ? `-U${Math.floor(opts.contextLines)}`
      : undefined;

  let relPath: string | undefined;
  if (opts.path && opts.path.trim() !== '') {
    relPath = await assertSafeGitRelativePath(repoRoot, opts.path);
  }

  const pathspec = relPath ? ['--', relPath] : ['--', '.', `:(exclude)${HARNESS_DIR}`];
  let rawDiff = '';

  if (scope === 'staged') {
    const args = ['diff', '--cached', '--no-color', '--no-ext-diff'];
    if (contextArg) args.push(contextArg);
    args.push(...pathspec);
    rawDiff = (await runGit(repoRoot, args, { signal: opts.signal })).stdout;
  } else if (scope === 'uncommitted') {
    const hasHead = await hasHeadCommit(repoRoot, opts.signal);
    const args = ['diff', '--no-color', '--no-ext-diff'];
    if (contextArg) args.push(contextArg);
    if (hasHead) args.push('HEAD');
    args.push(...pathspec);
    rawDiff = (await runGit(repoRoot, args, { signal: opts.signal })).stdout;
  } else if (scope === 'branch') {
    const base = opts.baseRef?.trim()
      ? assertSafeGitRef(opts.baseRef)
      : await resolveDefaultBaseRef(repoRoot, opts.signal);
    const range = base.includes('..') ? base : `${base}...HEAD`;
    const args = ['diff', '--no-color', '--no-ext-diff'];
    if (contextArg) args.push(contextArg);
    args.push(range, ...pathspec);
    rawDiff = (await runGit(repoRoot, args, { signal: opts.signal })).stdout;
  } else if (scope === 'commit') {
    const ref = opts.baseRef?.trim() ? assertSafeGitRef(opts.baseRef) : 'HEAD';
    const args = ['diff-tree', '--no-commit-id', '--root', '-p', '--no-color', '--no-ext-diff'];
    if (contextArg) args.push(contextArg);
    args.push(ref, ...pathspec);
    rawDiff = (await runGit(repoRoot, args, { signal: opts.signal })).stdout;
  } else {
    throw new Error(`INVALID_DIFF_SCOPE: "${String(scope)}"`);
  }

  const parsed = parseUnifiedDiff(rawDiff);

  if (scope === 'uncommitted' && opts.includeUntracked) {
    const status = await getGitStatusDetailed(repoRoot, opts.signal);
    for (const file of status.untracked) {
      if (relPath && file.path !== relPath && !file.path.startsWith(`${relPath}/`)) continue;
      if (isBlockedInternalRelPath(file.path)) continue;
      const abs = resolve(repoRoot, file.path);
      try {
        const info = await stat(abs);
        if (!info.isFile() || info.size > 1024 * 1024) continue;
        const buf = await readFile(abs);
        const isBinary = buf.includes(0);
        if (isBinary) {
          parsed.push({
            path: file.path,
            oldPath: null,
            status: 'added',
            binary: true,
            additions: 0,
            deletions: 0,
            hunks: [],
            rawHeader: `diff --git a/${file.path} b/${file.path}\nnew file mode 100644`,
            rawPatch: '',
          });
        } else {
          const text = buf.toString('utf8');
          const hunks = computeLineDiff('', text, {
            contextLines: opts.contextLines ?? 3,
            path: file.path,
          });
          const additions = hunks.reduce(
            (sum, h) => sum + h.lines.filter(l => l.kind === 'add').length,
            0,
          );
          const rawHeader = `diff --git a/${file.path} b/${file.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${file.path}`;
          parsed.push({
            path: file.path,
            oldPath: null,
            status: 'added',
            binary: false,
            additions,
            deletions: 0,
            hunks,
            rawHeader,
            rawPatch: hunks.map(h => h.patch).join('\n'),
          });
        }
      } catch {
        // ignore unreadable untracked file
      }
    }
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// 2. Git Worktree Manager
// ---------------------------------------------------------------------------

/** Parse `git worktree list --porcelain` cleanly into structured worktree entries. */
export async function listWorktrees(root: string, signal?: AbortSignal): Promise<GitWorktreeInfo[]> {
  const repoRoot = await resolveGitRoot(root, signal);
  const { stdout } = await runGit(repoRoot, ['worktree', 'list', '--porcelain'], { signal });
  const blocks = stdout
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map(b => b.trim())
    .filter(Boolean);

  const worktrees: GitWorktreeInfo[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const blockLines = blocks[i]!.split('\n');
    let wtPath = '';
    let head = '';
    let branchRef: string | null = null;
    let bare = false;
    let detached = false;
    let locked = false;
    let lockReason: string | undefined;
    let prunable = false;
    let pruneReason: string | undefined;

    for (const line of blockLines) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        branchRef = line.slice('branch '.length).trim();
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
        const reason = line.slice('locked'.length).trim();
        if (reason) lockReason = reason;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
        const reason = line.slice('prunable'.length).trim();
        if (reason) pruneReason = reason;
      }
    }

    if (!wtPath) continue;
    const branch = branchRef
      ? branchRef.startsWith('refs/heads/')
        ? branchRef.slice('refs/heads/'.length)
        : branchRef
      : null;

    worktrees.push({
      path: await canonicalize(wtPath),
      head,
      branch,
      branchRef,
      bare,
      detached,
      locked,
      ...(lockReason ? { lockReason } : {}),
      prunable,
      ...(pruneReason ? { pruneReason } : {}),
      isMain: i === 0,
    });
  }

  return worktrees;
}

function globToRegExp(pattern: string): RegExp {
  let clean = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (clean.endsWith('/')) {
    clean = `${clean}**`;
  }
  let re = '^';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

async function walkFilesForInclude(
  canonRoot: string,
  dirAbs: string,
  relPrefix: string,
  out: string[],
  maxFiles = 5_000,
): Promise<void> {
  if (out.length >= maxFiles) return;
  let dirents;
  try {
    dirents = await readdir(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of dirents) {
    if (out.length >= maxFiles) return;
    if (entry.name === '.git' || entry.name === HARNESS_DIR || entry.name === 'node_modules') continue;
    if (GRANTBOUND_DB_RE.test(entry.name)) continue;
    const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const nextAbs = join(dirAbs, entry.name);
    if (entry.isSymbolicLink()) continue; // never follow symlinks during .worktreeinclude copy
    if (entry.isDirectory()) {
      await walkFilesForInclude(canonRoot, nextAbs, nextRel, out, maxFiles);
    } else if (entry.isFile()) {
      out.push(nextRel);
    }
  }
}

async function copyWorktreeIncludes(repoRoot: string, worktreePath: string): Promise<string[]> {
  const canonRoot = await canonicalize(repoRoot);
  const canonWorktree = await canonicalize(worktreePath);
  const includePath = join(canonRoot, WORKTREE_INCLUDE_FILE);

  let raw: string;
  try {
    const st = await lstat(includePath);
    if (st.isSymbolicLink() || !st.isFile()) return [];
    raw = await readFile(includePath, 'utf8');
  } catch {
    return [];
  }

  const patterns: string[] = [];
  for (const rawLine of raw.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('/') || line.includes('..') || line.includes('\0')) continue;
    if (isBlockedInternalRelPath(line)) continue;
    patterns.push(line);
  }
  if (patterns.length === 0) return [];

  const regexes = patterns.map(globToRegExp);
  const allFiles: string[] = [];
  await walkFilesForInclude(canonRoot, canonRoot, '', allFiles);

  const copied: string[] = [];
  for (const rel of allFiles) {
    if (isBlockedInternalRelPath(rel)) continue;
    if (!regexes.some(rx => rx.test(rel))) continue;

    const srcAbs = resolve(canonRoot, rel);
    const srcReal = await canonicalize(srcAbs);
    if (!isInsideOrEqual(srcReal, canonRoot)) continue;
    const srcRelCheck = relative(canonRoot, srcReal).replace(/\\/g, '/');
    if (isBlockedInternalRelPath(srcRelCheck)) continue;

    const destAbs = resolve(canonWorktree, rel);
    if (!isInsideOrEqual(destAbs, canonWorktree)) continue;

    // Ensure destination parent does not traverse outside worktree via symlinks
    await mkdir(dirname(destAbs), { recursive: true });
    const destParentReal = await canonicalize(dirname(destAbs));
    if (!isInsideOrEqual(destParentReal, canonWorktree)) continue;

    try {
      const existingDest = await lstat(destAbs);
      if (existingDest.isSymbolicLink()) continue;
    } catch {
      // ENOENT expected when copying ignored files
    }

    await copyFile(srcReal, destAbs);
    copied.push(rel);
  }

  return copied;
}

/** Create an isolated git worktree under `.harness/worktrees/<slug>` (or sibling directory), copying `.worktreeinclude` matches safely. */
export async function createWorktree(
  root: string,
  opts: CreateWorktreeOptions = {},
): Promise<CreateWorktreeResult> {
  const repoRoot = await resolveGitRoot(root, opts.signal);
  const location = opts.location ?? 'harness';
  const rawSlug = opts.name ?? opts.branch ?? `wt-${randomBytes(4).toString('hex')}`;
  const slug = sanitizeWorktreeSlug(rawSlug);

  const worktreesBase =
    location === 'sibling'
      ? resolve(dirname(repoRoot), `${basename(repoRoot)}-worktrees`)
      : resolve(repoRoot, HARNESS_DIR, WORKTREES_SUBDIR);

  const targetPath = resolve(worktreesBase, slug);
  if (!isInsideOrEqual(targetPath, worktreesBase) || targetPath === worktreesBase) {
    throw new Error(`INVALID_WORKTREE_PATH: "${targetPath}"`);
  }
  if (GRANTBOUND_DB_RE.test(basename(targetPath))) {
    throw new Error('HARNESS_INTERNAL_PATH_DENIED: invalid worktree target');
  }

  await mkdir(worktreesBase, { recursive: true });

  const requestedBranch = opts.branch?.trim() ? assertSafeBranchName(opts.branch) : `worktree/${slug}`;
  const existsLocal = await branchExistsLocal(repoRoot, requestedBranch, opts.signal);
  const shouldCreateBranch = opts.createBranch ?? !existsLocal;
  const baseRef = opts.baseRef?.trim() ? assertSafeGitRef(opts.baseRef) : undefined;

  const args = ['worktree', 'add'];
  if (shouldCreateBranch) {
    args.push('-b', requestedBranch, targetPath);
    if (baseRef) args.push(baseRef);
  } else {
    args.push(targetPath, requestedBranch);
  }

  await runGit(repoRoot, args, { signal: opts.signal });

  const canonTarget = await canonicalize(targetPath);
  const copiedIncludes = opts.includeFiles === false ? [] : await copyWorktreeIncludes(repoRoot, canonTarget);
  const head = (await runGit(canonTarget, ['rev-parse', 'HEAD'], { signal: opts.signal })).stdout.trim();

  return {
    path: canonTarget,
    branch: requestedBranch,
    head,
    created: true,
    copiedIncludes,
  };
}

async function findRegisteredWorktree(
  root: string,
  worktreePath: string,
  signal?: AbortSignal,
): Promise<{ repoRoot: string; main: GitWorktreeInfo; target: GitWorktreeInfo }> {
  const repoRoot = await resolveGitRoot(root, signal);
  const list = await listWorktrees(repoRoot, signal);
  const main = list.find(w => w.isMain) ?? list[0];
  if (!main) throw new Error('GIT_MAIN_WORKTREE_NOT_FOUND');

  const resolvedInput = isAbsolute(worktreePath)
    ? await canonicalize(worktreePath)
    : await canonicalize(resolve(repoRoot, worktreePath));

  const target = list.find(w => {
    const a = CASE_INSENSITIVE_FS ? w.path.toLowerCase() : w.path;
    const b = CASE_INSENSITIVE_FS ? resolvedInput.toLowerCase() : resolvedInput;
    return a === b;
  });

  if (!target) {
    throw new Error(`WORKTREE_NOT_FOUND: "${worktreePath}" is not a registered git worktree`);
  }
  return { repoRoot, main, target };
}

/** Safely remove a registered non-main git worktree and optionally delete its branch. */
export async function removeWorktree(
  root: string,
  worktreePath: string,
  opts: RemoveWorktreeOptions = {},
): Promise<RemoveWorktreeResult> {
  if (!worktreePath || worktreePath.trim() === '') {
    throw new Error('WORKTREE_PATH_REQUIRED');
  }
  const { main, target } = await findRegisteredWorktree(root, worktreePath, opts.signal);
  if (target.isMain || target.path === main.path) {
    throw new Error('CANNOT_REMOVE_MAIN_WORKTREE');
  }

  const args = ['worktree', 'remove'];
  if (opts.force) args.push('--force');
  args.push(target.path);
  await runGit(main.path, args, { signal: opts.signal });

  let branchDeleted: string | null = null;
  if (opts.deleteBranch && target.branch) {
    const deleteFlag = opts.forceDeleteBranch || opts.force ? '-D' : '-d';
    await runGit(main.path, ['branch', deleteFlag, target.branch], { signal: opts.signal });
    branchDeleted = target.branch;
  }

  return {
    removed: true,
    path: target.path,
    branchDeleted,
  };
}

/** Merge or squash-merge a worktree branch into target/main branch with clean conflict reporting and no destructive resets. */
export async function mergeWorktree(
  root: string,
  worktreePath: string,
  opts: MergeWorktreeOptions = {},
): Promise<MergeWorktreeResult> {
  const strategy = opts.strategy ?? 'merge';
  const { main, target } = await findRegisteredWorktree(root, worktreePath, opts.signal);

  if (target.isMain || target.path === main.path) {
    throw new Error('CANNOT_MERGE_MAIN_WORKTREE_INTO_ITSELF');
  }
  if (!target.branch) {
    throw new Error('WORKTREE_DETACHED_HEAD: worktree has no branch to merge');
  }

  const sourceBranch = assertSafeBranchName(target.branch);
  const mainStatus = await getGitStatusDetailed(main.path, opts.signal);
  if (mainStatus.staged.length > 0 || mainStatus.unstaged.length > 0 || mainStatus.conflicted.length > 0) {
    throw new Error('TARGET_WORKTREE_DIRTY: commit or stash changes in target worktree before merging');
  }

  const targetBranch = opts.targetBranch?.trim()
    ? assertSafeBranchName(opts.targetBranch)
    : mainStatus.branch;

  if (!targetBranch || targetBranch === 'HEAD') {
    throw new Error('TARGET_BRANCH_DETACHED: specify targetBranch explicitly');
  }
  if (targetBranch === sourceBranch) {
    throw new Error(`CANNOT_MERGE_SAME_BRANCH: "${sourceBranch}"`);
  }

  if (mainStatus.branch !== targetBranch) {
    await runGit(main.path, ['checkout', targetBranch], { signal: opts.signal });
  }

  if (strategy === 'squash') {
    try {
      const { stdout } = await runGit(main.path, ['merge', '--squash', sourceBranch], {
        signal: opts.signal,
      });
      const stagedCheck = (await runGit(main.path, ['diff', '--cached', '--name-only'], { signal: opts.signal })).stdout.trim();
      if (!stagedCheck) {
        const head = (await runGit(main.path, ['rev-parse', 'HEAD'], { signal: opts.signal })).stdout.trim();
        return {
          merged: true,
          strategy: 'squash',
          sourceBranch,
          targetBranch,
          commitHash: head,
          conflicts: [],
          message: stdout.trim() || 'Already up to date.',
        };
      }
      const msg = opts.commitMessage?.trim() || `Squash merge branch '${sourceBranch}' into ${targetBranch}`;
      const commit = await gitCommit(main.path, msg, { signal: opts.signal });
      if (opts.removeAfterMerge) {
        await removeWorktree(main.path, target.path, {
          deleteBranch: opts.deleteBranchAfterMerge,
          forceDeleteBranch: opts.deleteBranchAfterMerge,
          signal: opts.signal,
        });
      }
      return {
        merged: true,
        strategy: 'squash',
        sourceBranch,
        targetBranch,
        commitHash: commit.hash,
        conflicts: [],
        message: `Squash-merged ${sourceBranch} into ${targetBranch} (${commit.shortHash})`,
      };
    } catch (err) {
      const conflicts = await listConflictedFiles(main.path, opts.signal);
      if (conflicts.length > 0) {
        return {
          merged: false,
          strategy: 'squash',
          sourceBranch,
          targetBranch,
          commitHash: null,
          conflicts,
          message: `Squash merge conflicts in ${conflicts.length} file(s): ${conflicts.join(', ')}`,
        };
      }
      throw err;
    }
  }

  // Standard merge
  const mergeArgs = ['merge'];
  if (opts.noFastForward) mergeArgs.push('--no-ff');
  if (opts.commitMessage?.trim()) {
    mergeArgs.push('-m', opts.commitMessage.trim());
  } else {
    mergeArgs.push('--no-edit');
  }
  mergeArgs.push(sourceBranch);

  try {
    const { stdout } = await runGit(main.path, mergeArgs, { signal: opts.signal });
    const head = (await runGit(main.path, ['rev-parse', 'HEAD'], { signal: opts.signal })).stdout.trim();
    if (opts.removeAfterMerge) {
      await removeWorktree(main.path, target.path, {
        deleteBranch: opts.deleteBranchAfterMerge,
        signal: opts.signal,
      });
    }
    return {
      merged: true,
      strategy: 'merge',
      sourceBranch,
      targetBranch,
      commitHash: head,
      conflicts: [],
      message: stdout.trim() || `Merged ${sourceBranch} into ${targetBranch}`,
    };
  } catch (err) {
    const conflicts = await listConflictedFiles(main.path, opts.signal);
    if (conflicts.length > 0) {
      if (opts.abortOnConflict) {
        await runGit(main.path, ['merge', '--abort'], { signal: opts.signal }).catch(() => {});
      }
      return {
        merged: false,
        strategy: 'merge',
        sourceBranch,
        targetBranch,
        commitHash: null,
        conflicts,
        message: `Merge conflicts in ${conflicts.length} file(s): ${conflicts.join(', ')}`,
      };
    }
    throw err;
  }
}

async function listConflictedFiles(repoRoot: string, signal?: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'], { signal });
    return stdout
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 3. Git Write & PR Helpers
// ---------------------------------------------------------------------------

/** Stage workspace-relative files after canonical path and `.harness/grantbound.db` safety checks. */
export async function gitStageFiles(
  root: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<{ staged: string[] }> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('GIT_PATHS_REQUIRED');
  }
  const repoRoot = await resolveGitRoot(root, signal);
  const validated: string[] = [];
  for (const p of paths) {
    validated.push(await assertSafeGitRelativePath(repoRoot, p));
  }
  await runGit(repoRoot, ['add', '--', ...validated], { signal });
  return { staged: validated };
}

/** Unstage workspace-relative files cleanly (handles both normal repos and unborn initial HEAD). */
export async function gitUnstageFiles(
  root: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<{ unstaged: string[] }> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('GIT_PATHS_REQUIRED');
  }
  const repoRoot = await resolveGitRoot(root, signal);
  const validated: string[] = [];
  for (const p of paths) {
    validated.push(await assertSafeGitRelativePath(repoRoot, p));
  }
  const hasHead = await hasHeadCommit(repoRoot, signal);
  if (hasHead) {
    await runGit(repoRoot, ['reset', 'HEAD', '--', ...validated], { signal });
  } else {
    await runGit(repoRoot, ['rm', '--cached', '--', ...validated], { signal });
  }
  return { unstaged: validated };
}

/** Discard working-tree edits for tracked files (or safely remove explicitly specified untracked files). */
export async function gitDiscardFiles(
  root: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<{ discarded: string[] }> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('GIT_PATHS_REQUIRED');
  }
  const repoRoot = await resolveGitRoot(root, signal);
  const validated: string[] = [];
  for (const p of paths) {
    validated.push(await assertSafeGitRelativePath(repoRoot, p));
  }

  const tracked: string[] = [];
  const untracked: string[] = [];

  for (const rel of validated) {
    const { stdout } = await runGit(repoRoot, ['ls-files', '--', rel], { signal });
    if (stdout.trim().length > 0) {
      tracked.push(rel);
    } else {
      untracked.push(rel);
    }
  }

  if (tracked.length > 0) {
    await runGit(repoRoot, ['checkout', '--', ...tracked], { signal });
  }

  for (const rel of untracked) {
    const abs = resolve(repoRoot, rel);
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      const targetReal = await realpath(abs).catch(() => '');
      if (targetReal && !isInsideOrEqual(targetReal, repoRoot)) {
        throw new Error(`GIT_PATH_OUTSIDE_REPO: "${rel}"`);
      }
    }
    if (st.isDirectory()) {
      throw new Error(`GIT_DISCARD_DIRECTORY_REFUSED: "${rel}"`);
    }
    await rm(abs, { force: true });
  }

  return { discarded: validated };
}

function extractPatchPaths(patch: string): string[] {
  const paths = new Set<string>();
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const parsed = parseDiffGitHeaderPaths(line);
      if (parsed) {
        if (parsed.oldPath !== '/dev/null') paths.add(parsed.oldPath);
        if (parsed.newPath !== '/dev/null') paths.add(parsed.newPath);
      }
    } else if (line.startsWith('--- ')) {
      const p = stripDiffPrefix(line.slice(4).split('\t')[0] ?? '');
      if (p && p !== '/dev/null') paths.add(p);
    } else if (line.startsWith('+++ ')) {
      const p = stripDiffPrefix(line.slice(4).split('\t')[0] ?? '');
      if (p && p !== '/dev/null') paths.add(p);
    } else if (line.startsWith('rename from ')) {
      paths.add(unquoteGitPath(line.slice('rename from '.length)));
    } else if (line.startsWith('rename to ')) {
      paths.add(unquoteGitPath(line.slice('rename to '.length)));
    }
  }
  return [...paths];
}

/** Stage a single unified diff hunk/patch directly into the Git index via `git apply --cached`. */
export async function gitStageHunk(
  root: string,
  patch: string,
  signal?: AbortSignal,
): Promise<{ applied: boolean; paths: string[] }> {
  if (typeof patch !== 'string' || patch.trim() === '') {
    throw new Error('GIT_PATCH_REQUIRED');
  }
  const repoRoot = await resolveGitRoot(root, signal);
  const extracted = extractPatchPaths(patch);
  if (extracted.length === 0) {
    throw new Error('GIT_PATCH_NO_FILE_HEADERS: patch must include --- / +++ file headers');
  }
  const validated: string[] = [];
  for (const p of extracted) {
    validated.push(await assertSafeGitRelativePath(repoRoot, p));
  }
  const normalizedPatch = patch.endsWith('\n') ? patch : `${patch}\n`;
  await runGitWithStdin(repoRoot, ['apply', '--cached', '--whitespace=nowarn', '-'], normalizedPatch, signal);
  return { applied: true, paths: validated };
}

/** Commit staged changes (supports `amend`), refusing to commit `.harness/` or `grantbound.db`. */
export async function gitCommit(
  root: string,
  message: string,
  opts: GitCommitOptions = {},
): Promise<GitCommitResult> {
  const repoRoot = await resolveGitRoot(root, opts.signal);
  const trimmedMsg = typeof message === 'string' ? message.trim() : '';
  if (!trimmedMsg && !opts.amend) {
    throw new Error('COMMIT_MESSAGE_REQUIRED');
  }

  // Guard against committing .harness/grantbound.db or internal control files
  const stagedOut = (await runGit(repoRoot, ['diff', '--cached', '--name-only'], { signal: opts.signal })).stdout;
  const stagedFiles = stagedOut
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
  for (const f of stagedFiles) {
    if (isBlockedInternalRelPath(f)) {
      throw new Error(`HARNESS_INTERNAL_PATH_DENIED: refusing to commit "${f}"`);
    }
  }

  const args = ['commit'];
  if (opts.amend) args.push('--amend');
  if (opts.allowEmpty) args.push('--allow-empty');
  if (trimmedMsg) {
    args.push('-m', trimmedMsg);
  } else {
    args.push('--no-edit');
  }

  await runGit(repoRoot, args, { signal: opts.signal });
  const { stdout } = await runGit(repoRoot, ['log', '-1', '--format=%H%x1f%h%x1f%s'], {
    signal: opts.signal,
  });
  const [hash = '', shortHash = '', subject = ''] = stdout.trim().split('\x1f');

  return {
    hash,
    shortHash,
    subject,
    amended: Boolean(opts.amend),
  };
}

/** List local and remote Git branches with current indicator, upstream, and commit metadata. */
export async function gitListBranches(root: string, signal?: AbortSignal): Promise<GitBranchInfo[]> {
  const repoRoot = await resolveGitRoot(root, signal);
  const { stdout } = await runGit(
    repoRoot,
    [
      'branch',
      '-a',
      '--format=%(HEAD)\x1f%(refname:short)\x1f%(refname)\x1f%(objectname:short)\x1f%(upstream:short)\x1f%(upstream:track)\x1f%(subject)',
    ],
    { signal },
  );

  const branches: GitBranchInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [headMark = '', name = '', ref = '', commit = '', upstream = '', track = '', subject = ''] =
      line.split('\x1f');
    if (!name || name.includes('->')) continue;
    branches.push({
      name,
      ref,
      current: headMark.trim() === '*',
      isRemote: ref.startsWith('refs/remotes/'),
      commit,
      upstream: upstream || null,
      track: track || null,
      subject,
    });
  }
  return branches;
}

/** Switch to an existing branch or create and checkout a new branch. */
export async function gitCheckoutBranch(
  root: string,
  name: string,
  create = false,
  baseRef?: string,
  signal?: AbortSignal,
): Promise<{ branch: string; created: boolean; head: string }> {
  const repoRoot = await resolveGitRoot(root, signal);
  const branch = assertSafeBranchName(name);
  const args = create ? ['checkout', '-b', branch] : ['checkout', branch];
  if (create && baseRef?.trim()) {
    args.push(assertSafeGitRef(baseRef));
  }
  await runGit(repoRoot, args, { signal });
  const head = (await runGit(repoRoot, ['rev-parse', 'HEAD'], { signal })).stdout.trim();
  return { branch, created: create, head };
}

/** Push a branch to a remote without shell invocation. */
export async function gitPush(
  root: string,
  remote = 'origin',
  branch?: string,
  opts: GitPushOptions = {},
): Promise<GitPushResult> {
  const repoRoot = await resolveGitRoot(root, opts.signal);
  const safeRemote = assertSafeRemoteName(remote);
  const targetBranch = branch?.trim()
    ? assertSafeBranchName(branch)
    : (await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal: opts.signal })).stdout.trim();

  if (!targetBranch || targetBranch === 'HEAD') {
    throw new Error('GIT_PUSH_BRANCH_REQUIRED: detached HEAD; specify branch explicitly');
  }

  const args = ['push'];
  if (opts.setUpstream) args.push('-u');
  if (opts.forceWithLease) args.push('--force-with-lease');
  args.push(safeRemote, targetBranch);

  const { stdout, stderr } = await runGit(repoRoot, args, {
    signal: opts.signal,
    preserveEnv: true,
    timeoutMs: 60_000,
  });

  return {
    remote: safeRemote,
    branch: targetBranch,
    output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n'),
  };
}

/** Create a GitHub Pull Request using `gh pr create` cleanly if `gh` is available. */
export async function gitCreatePr(
  root: string,
  opts: GitCreatePrOptions,
): Promise<GitCreatePrResult> {
  const repoRoot = await resolveGitRoot(root, opts.signal);
  const title = typeof opts.title === 'string' ? opts.title.trim() : '';
  if (!title) {
    throw new Error('PR_TITLE_REQUIRED');
  }
  const ghBin = opts.ghBin ?? 'gh';

  // Verify gh CLI is installed
  try {
    await execFileAsync(ghBin, ['--version'], {
      cwd: repoRoot,
      timeout: 5_000,
      signal: opts.signal,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error('GH_CLI_NOT_AVAILABLE: GitHub CLI (gh) is not installed or not on PATH');
    }
    throw new Error(`GH_CLI_CHECK_FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }

  const args = ['pr', 'create', '--title', title, '--body', opts.body ?? ''];
  const base = opts.base?.trim() ? assertSafeBranchName(opts.base) : undefined;
  const head = opts.head?.trim() ? assertSafeBranchName(opts.head) : undefined;
  if (base) args.push('--base', base);
  if (head) args.push('--head', head);
  if (opts.draft) args.push('--draft');

  try {
    const { stdout, stderr } = await execFileAsync(ghBin, args, {
      cwd: repoRoot,
      env: { ...buildGitAuthEnv(process.env), GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 2 * 1024 * 1024,
      timeout: 30_000,
      signal: opts.signal,
    });
    const combined = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim();
    const urlMatch = combined.match(/https?:\/\/\S+\/pull\/(\d+)/);
    const anyUrlMatch = combined.match(/https?:\/\/\S+/);
    const url = urlMatch?.[0] ?? anyUrlMatch?.[0] ?? '';
    const number = urlMatch?.[1] ? Number.parseInt(urlMatch[1], 10) : null;

    return {
      url,
      number: Number.isFinite(number) ? number : null,
      title,
      ...(base ? { base } : {}),
      ...(head ? { head } : {}),
      draft: Boolean(opts.draft),
    };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || 'gh pr create failed').trim();
    throw new Error(`GH_PR_CREATE_FAILED: ${detail}`);
  }
}

// ---------------------------------------------------------------------------
// 4. Grantbound Capability Registration Factory
// ---------------------------------------------------------------------------

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

function strArray(input: Record<string, unknown>, key: string): string[] {
  const value = input[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function gitCapabilityBase(
  id: GitWorktreeCapabilityId,
  options: {
    description: string;
    risk: Capability['risk'];
    sideEffects: string[];
    reversibility: Capability['reversibility'];
    uiHints?: UiHints;
    inputSchema: Capability['inputSchema'];
    handler: Capability['handler'];
  },
): Capability {
  return defineCapability({
    id,
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    ...options,
  });
}

/** Build the Grantbound capability definitions for Git worktrees, staging, commits, and branches. */
export function gitWorktreeCapabilities(workspace: Workspace): Capability[] {
  return [
    gitCapabilityBase('workspace.git_worktree_list', {
      description: 'List all Git worktrees registered in the workspace repository (path, branch, HEAD, locked/prunable status).',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'List Git Worktrees', group: 'workspace', previewFormat: 'table' },
      inputSchema: { type: 'object', properties: {} },
      handler: async (_input: unknown, context: ExecutionContext) => {
        const worktrees = await listWorktrees(workspace.root, context.signal);
        return { count: worktrees.length, worktrees };
      },
    }),
    gitCapabilityBase('workspace.git_worktree_create', {
      description: 'Create an isolated Git worktree under .harness/worktrees/<slug> (or sibling dir) on a new or existing branch, safely copying .worktreeinclude files.',
      risk: 'medium',
      sideEffects: ['filesystem_write', 'git_write'],
      reversibility: 'reversible',
      uiHints: { label: 'Create Git Worktree', group: 'workspace', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Optional slug name for the worktree directory.' },
          branch: { type: 'string', description: 'Optional branch name to create or checkout.' },
          baseRef: { type: 'string', description: 'Optional base git ref when creating a new branch.' },
          createBranch: { type: 'boolean', description: 'Force creating a new branch (true) or checking out an existing branch (false).' },
          location: { type: 'string', enum: ['harness', 'sibling'], description: 'Where to place the worktree (default: harness).' },
          includeFiles: { type: 'boolean', description: 'Whether to copy matched .worktreeinclude files (default: true).' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const locationRaw = str(rec, 'location');
        const location = locationRaw === 'sibling' ? 'sibling' : 'harness';
        return createWorktree(workspace.root, {
          name: str(rec, 'name') || undefined,
          branch: str(rec, 'branch') || undefined,
          baseRef: str(rec, 'baseRef') || undefined,
          createBranch: typeof rec.createBranch === 'boolean' ? rec.createBranch : undefined,
          location,
          includeFiles: typeof rec.includeFiles === 'boolean' ? rec.includeFiles : true,
          signal: context.signal,
        });
      },
    }),
    gitCapabilityBase('workspace.git_worktree_remove', {
      description: 'Safely remove a registered non-main Git worktree and optionally delete its branch.',
      risk: 'high',
      sideEffects: ['filesystem_write', 'git_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Remove Git Worktree', group: 'workspace', previewFormat: 'json', destructive: true },
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path to the registered Git worktree to remove.' },
          force: { type: 'boolean', description: 'Force removal even if the worktree has uncommitted files.' },
          deleteBranch: { type: 'boolean', description: 'Delete the worktree branch after removing the worktree.' },
          forceDeleteBranch: { type: 'boolean', description: 'Use -D to force-delete an unmerged branch.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        return removeWorktree(workspace.root, str(rec, 'path'), {
          force: rec.force === true,
          deleteBranch: rec.deleteBranch === true,
          forceDeleteBranch: rec.forceDeleteBranch === true,
          signal: context.signal,
        });
      },
    }),
    gitCapabilityBase('workspace.git_worktree_merge', {
      description: 'Merge or squash-merge a registered Git worktree branch back into the target/main branch with clean conflict reporting.',
      risk: 'high',
      sideEffects: ['filesystem_write', 'git_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Merge Git Worktree', group: 'workspace', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path to the registered Git worktree to merge.' },
          targetBranch: { type: 'string', description: 'Optional target branch to merge into (defaults to main worktree current branch).' },
          strategy: { type: 'string', enum: ['merge', 'squash'], description: 'Merge strategy: merge (default) or squash.' },
          commitMessage: { type: 'string', description: 'Optional merge or squash commit message.' },
          noFastForward: { type: 'boolean', description: 'Pass --no-ff for standard merge.' },
          abortOnConflict: { type: 'boolean', description: 'Abort an in-progress standard merge on conflict (default: false).' },
          removeAfterMerge: { type: 'boolean', description: 'Remove the worktree after a clean merge.' },
          deleteBranchAfterMerge: { type: 'boolean', description: 'Delete the worktree branch when removeAfterMerge is true.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const strategy = str(rec, 'strategy') === 'squash' ? 'squash' : 'merge';
        return mergeWorktree(workspace.root, str(rec, 'path'), {
          targetBranch: str(rec, 'targetBranch') || undefined,
          strategy,
          commitMessage: str(rec, 'commitMessage') || undefined,
          noFastForward: rec.noFastForward === true,
          abortOnConflict: rec.abortOnConflict === true,
          removeAfterMerge: rec.removeAfterMerge === true,
          deleteBranchAfterMerge: rec.deleteBranchAfterMerge === true,
          signal: context.signal,
        });
      },
    }),
    gitCapabilityBase('workspace.git_stage', {
      description: 'Stage, unstage, discard workspace files, or stage an individual unified diff hunk in Git.',
      risk: 'medium',
      sideEffects: ['git_write'],
      reversibility: 'reversible',
      uiHints: { label: 'Git Stage', group: 'workspace', previewFormat: 'diff' },
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['stage', 'unstage', 'discard', 'stage_hunk'],
            description: 'Operation to perform (defaults to stage_hunk if patch is provided, otherwise stage).',
          },
          paths: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative file paths for stage/unstage/discard.' },
          patch: { type: 'string', description: 'Unified diff hunk patch for action="stage_hunk".' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const patch = str(rec, 'patch');
        const action = str(rec, 'action') || (patch ? 'stage_hunk' : 'stage');
        const paths = strArray(rec, 'paths');

        if (action === 'stage') {
          return gitStageFiles(workspace.root, paths, context.signal);
        }
        if (action === 'unstage') {
          return gitUnstageFiles(workspace.root, paths, context.signal);
        }
        if (action === 'discard') {
          return gitDiscardFiles(workspace.root, paths, context.signal);
        }
        if (action === 'stage_hunk') {
          return gitStageHunk(workspace.root, patch, context.signal);
        }
        throw new Error(`INVALID_GIT_STAGE_ACTION: "${action}"`);
      },
    }),
    gitCapabilityBase('workspace.git_commit', {
      description: 'Commit currently staged workspace changes to Git (supports amend, blocks committing .harness/grantbound.db).',
      risk: 'medium',
      sideEffects: ['git_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Git Commit', group: 'workspace', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['message'],
        properties: {
          message: { type: 'string', description: 'Commit message.' },
          amend: { type: 'boolean', description: 'Amend the previous commit.' },
          allowEmpty: { type: 'boolean', description: 'Allow creating an empty commit.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        return gitCommit(workspace.root, str(rec, 'message'), {
          amend: rec.amend === true,
          allowEmpty: rec.allowEmpty === true,
          signal: context.signal,
        });
      },
    }),
    gitCapabilityBase('workspace.git_branch', {
      description: 'List Git branches, switch to an existing branch, or create and checkout a new branch.',
      risk: 'medium',
      sideEffects: ['git_write'],
      reversibility: 'reversible',
      uiHints: { label: 'Git Branch', group: 'workspace', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'checkout', 'create'],
            description: 'Branch action (defaults to checkout/create when name is provided, otherwise list).',
          },
          name: { type: 'string', description: 'Branch name for checkout or create.' },
          create: { type: 'boolean', description: 'Create branch when checking out (same as action="create").' },
          baseRef: { type: 'string', description: 'Optional base ref when creating a new branch.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const name = str(rec, 'name').trim();
        const explicitAction = str(rec, 'action').trim();
        const action = explicitAction || (name ? (rec.create === true ? 'create' : 'checkout') : 'list');

        if (action === 'list') {
          const branches = await gitListBranches(workspace.root, context.signal);
          return { count: branches.length, branches };
        }
        if (action === 'create') {
          return gitCheckoutBranch(workspace.root, name, true, str(rec, 'baseRef') || undefined, context.signal);
        }
        if (action === 'checkout') {
          return gitCheckoutBranch(
            workspace.root,
            name,
            rec.create === true,
            str(rec, 'baseRef') || undefined,
            context.signal,
          );
        }
        throw new Error(`INVALID_GIT_BRANCH_ACTION: "${action}"`);
      },
    }),
  ];
}

const MUTATING_GIT_WORKTREE_CAPABILITIES: readonly GitWorktreeCapabilityId[] = [
  'workspace.git_worktree_create',
  'workspace.git_worktree_remove',
  'workspace.git_worktree_merge',
  'workspace.git_stage',
  'workspace.git_commit',
  'workspace.git_branch',
];

/** Register all Git worktree & write capabilities on a Grantbound instance (matching `host.ts` style). */
export function registerGitWorktreeCapabilities(
  cup: Grantbound,
  workspace: Workspace,
  options: RegisterGitWorktreeCapabilitiesOptions = {},
): Capability[] {
  const capabilities = gitWorktreeCapabilities(workspace);
  for (const capability of capabilities) {
    cup.register(capability);
  }
  if (options.installExternalInputGuardrails !== false) {
    for (const capId of MUTATING_GIT_WORKTREE_CAPABILITIES) {
      installExternalInputGuardrailForCapability(cup, capId);
    }
  }
  if (options.subjectId) {
    allowCapabilitiesFor(cup, options.subjectId, capabilities.map(c => c.id), {
      allowDelegate: options.allowDelegate ?? true,
    });
  }
  return capabilities;
}
