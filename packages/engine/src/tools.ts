import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import './sqlite-warning.js';
import {
  defineCapability,
  subject as makeSubject,
  verifyReceiptChain,
  type Capability,
  type ExecutionContext,
  type UiHints,
} from '@grantbound/core';
import { ARTIFACTS_DIR, FEATURE_LIST_FILE, HARNESS_DIR, MEMORY_FILE, PROGRESS_FILE } from './constants.js';
import { CODER_SUBJECT_ID, type GrantboundStore } from './grantbound-store.js';
import { globWorkspace, grepWorkspace, formatBashObservation } from './fs-tools.js';
import { loadHarnessState } from './harness-state.js';
import { capObservationSync } from './observations.js';
import { artifactResourceId, registerFileArtifact, registerViewResource, type AgentGeneratedView } from './resources.js';
import type { HarnessRuntime } from './runtime.js';
import { runSandboxedCommand, scrubEnv } from './sandbox.js';
import { redactSecretPatterns } from './secrets.js';
import { Workspace } from './workspace.js';

const execFileAsync = promisify(execFile);
const SAFE_GIT_REF_RE = /^[a-zA-Z0-9._/~^@+-]+$/;
const LIST_SKIP_DIRS = new Set(['.git', '.harness', 'node_modules']);

const DEFENSIVE_GIT_CONFIG_FLAGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external=',
  '-c', 'core.pager=cat',
  '-c', 'protocol.ext.allow=never',
] as const;

async function runReadOnlyGit(workspace: Workspace, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['--no-pager', ...DEFENSIVE_GIT_CONFIG_FLAGS, ...args], {
      cwd: workspace.root,
      env: scrubEnv(process.env),
      maxBuffer: 2 * 1024 * 1024,
      timeout: 15_000,
      signal,
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (err) {
    const e = err as { code?: string | number; stderr?: string; message?: string };
    const detail = (e.stderr ?? e.message ?? 'git command failed').trim();
    throw new Error(`GIT_READ_FAILED: ${detail}`);
  }
}

function assertSafeGitRef(ref: string): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith('-') || clean.includes('..') && !/^[a-zA-Z0-9._/~^@+-]+\.\.\.?[a-zA-Z0-9._/~^@+-]+$/.test(clean)) {
    throw new Error(`INVALID_GIT_REF: "${ref}"`);
  }
  if (!SAFE_GIT_REF_RE.test(clean)) {
    throw new Error(`INVALID_GIT_REF: "${ref}"`);
  }
  return clean;
}

const FORBIDDEN_VIEW_ACTION_CAPABILITIES = new Set<string>([
  'workspace.bash',
  'workspace.exec',
  'workspace.bg_start',
  'workspace.bg_stop',
  'workspace.write',
  'workspace.edit',
  'workspace.revert',
  'workspace.git_worktree_create',
  'workspace.git_worktree_remove',
  'workspace.git_worktree_merge',
  'workspace.git_stage',
  'workspace.git_commit',
  'workspace.git_branch',
  'browser.navigate',
  'browser.click',
  'browser.type',
  'harness.subagent.create',
  'harness.subagent.run',
  'harness.subagent.message',
  'harness.evaluator.run',
  'harness.schedule.create',
  'harness.schedule.update',
  'harness.schedule.delete',
  'harness.memory.append_progress',
  'harness.memory.write_json',
  'harness.swarm.post',
  'harness.swarm.task_upsert',
  'harness.view.emit',
]);

const SAFE_ARTIFACT_NAME_RE = /^[a-zA-Z0-9._-]+\.txt$/;
const HARNESS_SHELL_PATH_RE = /(?:^|[\s'"`=:/\\])\.harness(?:[/\\]|$|[\s'"`;|&)])|\bgrantbound\.db(?:-wal|-shm)?\b/i;

function isProtectedInternalPath(workspace: Workspace, absPath: string, canonRoot?: string, includeGit = false): boolean {
  const checkBase = (base: string): boolean => {
    const rel = relative(base, absPath).replace(/\\/g, '/');
    const segments = rel.split('/').filter(Boolean).map(s => s.toLowerCase());
    if (segments.includes(HARNESS_DIR.toLowerCase())) return true;
    if (includeGit && segments.includes('.git')) return true;
    return false;
  };
  if (checkBase(workspace.root)) return true;
  if (canonRoot && canonRoot !== workspace.root && checkBase(canonRoot)) return true;
  return false;
}

function isHarnessControlPath(workspace: Workspace, absPath: string, canonRoot?: string): boolean {
  return isProtectedInternalPath(workspace, absPath, canonRoot, false);
}

function isHarnessOrGitWritePath(workspace: Workspace, absPath: string, canonRoot?: string): boolean {
  return isProtectedInternalPath(workspace, absPath, canonRoot, true);
}

function assertNotHarnessControlPath(workspace: Workspace, relPath: string, canonRoot?: string): string {
  const abs = workspace.resolvePath(relPath);
  if (isHarnessControlPath(workspace, abs, canonRoot)) {
    throw new Error('HARNESS_INTERNAL_PATH_DENIED: use dedicated harness.* capabilities instead of direct .harness/ file access');
  }
  return abs;
}

async function assertNotHarnessWritePath(workspace: Workspace, relPath: string): Promise<string> {
  const canonRoot = await workspace.getCanonicalRoot();
  const abs = assertNotHarnessControlPath(workspace, relPath, canonRoot);
  if (isHarnessOrGitWritePath(workspace, abs, canonRoot)) {
    throw new Error('HARNESS_INTERNAL_PATH_DENIED: direct writes to .git/ or .harness/ are blocked');
  }
  // Check resolved realpath of nearest existing ancestor directory (blocks symlinked dirs into .harness/ or .git/)
  let probe = dirname(abs);
  while (true) {
    try {
      const realDir = await realpath(probe);
      if (isHarnessOrGitWritePath(workspace, realDir, canonRoot)) {
        throw new Error('HARNESS_INTERNAL_PATH_DENIED: direct writes to .git/ or .harness/ are blocked');
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('HARNESS_INTERNAL_PATH_DENIED')) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') break;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  // Check existing leaf symlink target (blocks in-workspace symlink pointing to .harness/mcp.json or .git/config)
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      const targetReal = await realpath(abs);
      if (isHarnessOrGitWritePath(workspace, targetReal, canonRoot)) {
        throw new Error('HARNESS_INTERNAL_PATH_DENIED: direct writes to .git/ or .harness/ are blocked');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('HARNESS_INTERNAL_PATH_DENIED')) throw err;
    // ENOENT or broken symlink is handled by Workspace.assertWriteTargetInside
  }
  return abs;
}

function assertNoHarnessAccessInShell(text: string): void {
  if (HARNESS_SHELL_PATH_RE.test(text)) {
    throw new Error(
      'HARNESS_INTERNAL_PATH_DENIED: direct shell access to .harness/ or grantbound.db is blocked; use harness.audit.query, harness.memory.*, or harness.skill.read instead',
    );
  }
}

function actingSubject(context: ExecutionContext): string {
  return context.actorId ?? CODER_SUBJECT_ID;
}

function contextSessionId(context: ExecutionContext): string | undefined {
  const raw = (context as Record<string, unknown>).sessionId;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function resolveActiveWorkspace(
  defaultWs: Workspace,
  runtime: HarnessRuntime | undefined,
  context: ExecutionContext,
): Workspace {
  const ctxWs = (context as Record<string, unknown>).workspace;
  if (
    typeof ctxWs === 'string'
    && ctxWs.length > 0
    && ctxWs !== defaultWs.root
    && runtime?.allowedWorktrees?.has(ctxWs)
  ) {
    return new Workspace(ctxWs);
  }
  return defaultWs;
}

async function assertResourceNotDenied(
  runtime: HarnessRuntime | undefined,
  context: ExecutionContext,
  resourceId: string,
  operation: 'read' | 'create' | 'update' | 'execute' = 'read',
): Promise<void> {
  const gb = runtime?.grantbound;
  if (!gb) return;
  const actorId = actingSubject(context);
  const isWriteOp = operation === 'create' || operation === 'update';
  const res = gb.getResource(resourceId) ?? (isWriteOp
    ? { id: resourceId, type: 'artifact', version: '1', sensitivity: 'confidential' as const, owner: actorId, schema: { type: 'object' as const } }
    : undefined);
  if (!res) return;
  const dec = await gb.authorize({
    subject: makeSubject(actorId, {}, true),
    operation,
    resource: res,
    context: { purpose: context.purpose ?? 'coding', channel: context.channel },
  });
  if (isWriteOp) {
    if (dec.effect !== 'allow' && dec.reasonCode === 'EXPLICIT_DENY') {
      throw new Error(`GB_NOT_AUTHORIZED:${dec.reasonCode}:${resourceId}`);
    }
    return;
  }
  if (dec.effect !== 'allow' && (dec.reasonCode === 'EXPLICIT_DENY' || actorId === CODER_SUBJECT_ID)) {
    throw new Error(`GB_NOT_AUTHORIZED:${dec.reasonCode}:${resourceId}`);
  }
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

function capabilityBase(id: string, options: {
  description: string;
  risk: Capability['risk'];
  sideEffects: string[];
  reversibility: Capability['reversibility'];
  reverseCapability?: string;
  uiHints?: UiHints;
  inputSchema: Capability['inputSchema'];
  handler: Capability['handler'];
}): Capability {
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

export interface SandboxRlimits {
  cpuSeconds?: number;
  maxFiles?: number;
}

export interface WorkspaceToolsOptions {
  store?: GrantboundStore;
  runtime?: HarnessRuntime;
  /** Allow outbound network inside OS-sandboxed workspace.bash / workspace.exec runs (default: false). */
  allowNetwork?: boolean;
  /** Optional POSIX resource limits applied to shell executions (CPU seconds, max open files). */
  rlimits?: SandboxRlimits;
  /** Optional runner override for deterministic testing of sandbox option forwarding. */
  runSandboxed?: typeof runSandboxedCommand;
}

export function createWorkspaceTools(
  workspace: Workspace,
  options: WorkspaceToolsOptions = {},
): Capability[] {
  return codingCapabilities(workspace, options.store, options.runtime, {
    allowNetwork: options.allowNetwork,
    rlimits: options.rlimits,
    runSandboxed: options.runSandboxed,
  });
}

export function codingCapabilities(
  workspace: Workspace,
  store?: GrantboundStore,
  runtime?: HarnessRuntime,
  options?: Pick<WorkspaceToolsOptions, 'allowNetwork' | 'rlimits' | 'runSandboxed'>,
): Capability[] {
  const execSandboxed = options?.runSandboxed ?? runSandboxedCommand;
  const allowNetwork = options?.allowNetwork ?? false;
  const rlimits = options?.rlimits;
  return [
    capabilityBase('workspace.read', {
      description: 'Read a UTF-8 text file from the workspace and return its contents. Use before editing to see exact text. Path must be relative to workspace root.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Read File', group: 'workspace', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string', description: 'Workspace-relative path to the file to read, e.g. src/index.ts.' } },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const path = str(asRecord(input), 'path');
        const canonRoot = await ws.getCanonicalRoot();
        assertNotHarnessControlPath(ws, path, canonRoot);
        const real = await ws.resolveExisting(path);
        if (isHarnessControlPath(ws, real, canonRoot)) {
          throw new Error('HARNESS_INTERNAL_PATH_DENIED: use dedicated harness.* capabilities instead of direct .harness/ file access');
        }
        await assertResourceNotDenied(runtime, context, artifactResourceId(path), 'read');
        const rawContent = await ws.readText(path);
        const content = runtime?.secrets ? runtime.secrets.redactText(rawContent) : rawContent;
        if (runtime?.grantbound) {
          registerFileArtifact(runtime.grantbound, ws, path, { owner: actingSubject(context), content: rawContent });
        }
        return { path, content: await capObservationSync(content, workspace, `read-${context.requestId}`) };
      },
    }),
    capabilityBase('workspace.write', {
      description: 'Create or overwrite a workspace file with the given content. Overwrites the whole file; prefer workspace.edit for surgical changes to an existing file.',
      risk: 'medium',
      sideEffects: ['filesystem_write'],
      reversibility: 'reversible',
      reverseCapability: 'workspace.revert',
      uiHints: { label: 'Write File', group: 'workspace', previewFormat: 'diff' },
      inputSchema: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative path to write; parent directories are created as needed.' },
          content: { type: 'string', description: 'Full file content to write.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const path = str(rec, 'path');
        const content = str(rec, 'content');
        await assertNotHarnessWritePath(ws, path);
        await assertResourceNotDenied(runtime, context, artifactResourceId(path), 'create');
        await assertResourceNotDenied(runtime, context, artifactResourceId(path), 'update');
        const actorId = actingSubject(context);
        if (runtime?.checkpoints) {
          await runtime.checkpoints.captureBeforeWrite(ws, context.requestId, path, {
            actorId,
            sessionId: contextSessionId(context),
          });
        }
        let res: { path: string; bytes: number };
        try {
          res = await ws.writeText(path, content);
        } catch (err) {
          await runtime?.checkpoints?.remove(context.requestId);
          throw err;
        }
        if (runtime?.checkpoints) {
          await runtime.checkpoints.recordAfterWrite(ws, context.requestId, path, content);
        }
        if (runtime?.grantbound) {
          registerFileArtifact(runtime.grantbound, ws, path, { owner: actorId, content });
        }
        return { ...res, requestId: context.requestId };
      },
    }),
    capabilityBase('workspace.edit', {
      description: 'Replace exact unique text in a file. Pass either (oldString, newString) for one edit or an atomic `edits` array of `{ oldString, newString }` hunks for multiple edits in a single turn. oldString must match the file text verbatim and be unique.',
      risk: 'medium',
      sideEffects: ['filesystem_write'],
      reversibility: 'reversible',
      reverseCapability: 'workspace.revert',
      uiHints: { label: 'Edit File', group: 'workspace', previewFormat: 'diff' },
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative path to the file to edit.' },
          oldString: { type: 'string', description: 'Exact text to find (for single-hunk edit), matched verbatim; must be unique in the file.' },
          newString: { type: 'string', description: 'Replacement text for the single matched occurrence.' },
          edits: {
            type: 'array',
            description: 'Optional list of sequential `{ oldString, newString }` replacements applied atomically in one turn.',
            items: {
              type: 'object',
              required: ['oldString', 'newString'],
              properties: {
                oldString: { type: 'string' },
                newString: { type: 'string' },
              },
            },
          },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const path = str(rec, 'path');
        await assertNotHarnessWritePath(ws, path);
        await assertResourceNotDenied(runtime, context, artifactResourceId(path), 'update');
        const actorId = actingSubject(context);
        if (runtime?.checkpoints) {
          await runtime.checkpoints.captureBeforeWrite(ws, context.requestId, path, {
            actorId,
            sessionId: contextSessionId(context),
          });
        }
        let res: { path: string; replacements: number; content: string };
        try {
          if (Array.isArray(rec.edits) && rec.edits.length > 0) {
            const batch = (rec.edits as unknown[]).map(item => {
              const e = asRecord(item);
              return { oldString: str(e, 'oldString'), newString: str(e, 'newString') };
            });
            res = await ws.editTextBatch(path, batch);
          } else {
            res = await ws.editText(path, str(rec, 'oldString'), str(rec, 'newString'));
          }
        } catch (err) {
          await runtime?.checkpoints?.remove(context.requestId);
          throw err;
        }
        const updated = res.content;
        if (runtime?.checkpoints) {
          await runtime.checkpoints.recordAfterWrite(ws, context.requestId, path, updated);
        }
        if (runtime?.grantbound) {
          registerFileArtifact(runtime.grantbound, ws, path, { owner: actorId, content: updated });
        }
        return { path: res.path, replacements: res.replacements, requestId: context.requestId };
      },
    }),
    capabilityBase('workspace.revert', {
      description: 'Revert a previous workspace.write or workspace.edit receipt using its saved checkpoint (invoked via grantbound.reverse).',
      risk: 'medium',
      sideEffects: ['filesystem_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Revert File Change', group: 'workspace', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['receiptId'],
        properties: {
          receiptId: { type: 'string', description: 'Receipt ID or request ID of the edit/write to undo.' },
          force: { type: 'boolean', description: 'Optional override to bypass stale content or Git branch mismatch checks.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        if (!runtime?.checkpoints) throw new Error('CHECKPOINTS_NOT_ENABLED');
        if (context.purpose !== 'reverse') {
          throw new Error('REVERT_REQUIRES_GRANTBOUND_REVERSE');
        }
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const receiptId = str(rec, 'receiptId');
        const original = asRecord(rec.original);
        const fallbackRequestId = str(original, 'requestId');
        const cp = (await runtime.checkpoints.lookup(receiptId))
          ?? (fallbackRequestId ? await runtime.checkpoints.lookup(fallbackRequestId) : undefined);
        if (cp) {
          await assertNotHarnessWritePath(ws, cp.path);
          const actorId = actingSubject(context);
          if (cp.actorId && actorId !== 'user:local' && actorId !== cp.actorId) {
            throw new Error(`REVERT_ACTOR_MISMATCH:${actorId}:${cp.actorId}`);
          }
        }
        const force = (context as Record<string, unknown>).force === true || rec.force === true;
        const reversedReceiptIds = store
          ? new Set(store.receiptSink.all().filter(r => Boolean(r.reversedAt)).map(r => r.id))
          : undefined;
        const revertOpts = { force, reversedReceiptIds };
        let reverted;
        let revertedLookupId = receiptId;
        try {
          reverted = await runtime.checkpoints.revert(ws, receiptId, revertOpts);
        } catch (err) {
          if (
            fallbackRequestId
            && fallbackRequestId !== receiptId
            && err instanceof Error
            && err.message.startsWith('CHECKPOINT_NOT_FOUND')
          ) {
            revertedLookupId = fallbackRequestId;
            reverted = await runtime.checkpoints.revert(ws, fallbackRequestId, revertOpts);
          } else {
            throw err;
          }
        }
        await runtime.checkpoints.markReversed(revertedLookupId);
        if (runtime?.grantbound && reverted.path) {
          if (reverted.action === 'deleted') {
            runtime.grantbound.unregister(artifactResourceId(reverted.path));
          } else {
            const restoredContent = await ws.readText(reverted.path).catch(() => '');
            registerFileArtifact(runtime.grantbound, ws, reverted.path, { owner: actingSubject(context), content: restoredContent });
          }
        }
        if (store) {
          const orig = store.receiptSink.all().find(r => r.id === receiptId);
          if (orig && !orig.reversedAt) orig.reversedAt = new Date().toISOString();
        }
        return reverted;
      },
    }),
    capabilityBase('workspace.glob', {
      description: 'List workspace files matching a glob pattern. Use to discover files by name or extension. Patterns match the whole workspace-relative path: `*.md` is only files in the workspace root, `**/*.md` is any depth including root, `docs/*.md` is one directory.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Find Files', group: 'workspace', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        required: ['pattern'],
        properties: { pattern: { type: 'string', description: 'Glob against workspace-relative paths.' } },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const pattern = str(asRecord(input), 'pattern');
        return { pattern, files: await globWorkspace(ws, pattern) };
      },
    }),
    capabilityBase('workspace.grep', {
      description: 'Search workspace file contents for a regular expression and return matching lines. Use to locate code before reading or editing. Supports JavaScript regex syntax.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Search Code', group: 'workspace', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for in file contents.' },
          path: { type: 'string', description: 'Optional workspace-relative file or directory to limit the search; defaults to the whole workspace.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const searchPath = str(rec, 'path') || undefined;
        const canonRoot = await ws.getCanonicalRoot();
        if (searchPath) {
          assertNotHarnessControlPath(ws, searchPath, canonRoot);
        }
        const hits = await grepWorkspace(ws, str(rec, 'pattern'), searchPath);
        const rawText = hits.join('\n');
        const text = runtime?.secrets ? runtime.secrets.redactText(rawText) : rawText;
        return { hits: await capObservationSync(text, workspace, `grep-${context.requestId}`) };
      },
    }),
    capabilityBase('workspace.list', {
      description: 'List files and subdirectories in a workspace directory (read-only, skips .git/.harness/node_modules). Lower-risk alternative to workspace.bash ls/find.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'List Directory', group: 'workspace', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative directory path (defaults to workspace root).' },
          maxDepth: { type: 'number', description: 'Optional traversal depth (1 to 3, default 1).' },
          maxEntries: { type: 'number', description: 'Optional entry cap (default 200, max 500).' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const relDir = str(rec, 'path').trim();
        const maxDepthRaw = rec.maxDepth;
        const maxDepth = typeof maxDepthRaw === 'number' && Number.isFinite(maxDepthRaw)
          ? Math.max(1, Math.min(Math.floor(maxDepthRaw), 3))
          : 1;
        const maxEntriesRaw = rec.maxEntries;
        const maxEntries = typeof maxEntriesRaw === 'number' && Number.isFinite(maxEntriesRaw)
          ? Math.max(1, Math.min(Math.floor(maxEntriesRaw), 500))
          : 200;
        const canonRoot = await ws.getCanonicalRoot();
        if (relDir) {
          assertNotHarnessControlPath(ws, relDir, canonRoot);
        }
        const startAbs = relDir ? await ws.resolveExisting(relDir) : canonRoot;
        if (relDir && isHarnessControlPath(ws, startAbs, canonRoot)) {
          throw new Error('HARNESS_INTERNAL_PATH_DENIED: use dedicated harness.* capabilities instead of direct .harness/ file access');
        }
        const entries: Array<{ path: string; name: string; kind: 'file' | 'dir'; sizeBytes?: number }> = [];
        let truncated = false;
        const walk = async (dirAbs: string, relPrefix: string, depth: number): Promise<void> => {
          const dirents = await readdir(dirAbs, { withFileTypes: true });
          dirents.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of dirents) {
            if (LIST_SKIP_DIRS.has(entry.name)) continue;
            if (entries.length >= maxEntries) {
              truncated = true;
              return;
            }
            const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            const nextAbs = join(dirAbs, entry.name);
            if (entry.isDirectory()) {
              entries.push({ path: nextRel, name: entry.name, kind: 'dir' });
              if (depth < maxDepth) {
                await walk(nextAbs, nextRel, depth + 1);
              }
            } else if (entry.isFile()) {
              const st = await stat(nextAbs).catch(() => null);
              entries.push({ path: nextRel, name: entry.name, kind: 'file', ...(st ? { sizeBytes: st.size } : {}) });
            }
          }
        };
        await walk(startAbs, relDir.replace(/^\/+|\/+$/g, ''), 1);
        return { path: relDir || '.', entries, truncated };
      },
    }),
    capabilityBase('workspace.git_status', {
      description: 'Read-only Git working tree status (branch, staged, modified, and untracked files) without shell access.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Git Status', group: 'workspace', previewFormat: 'markdown' },
      inputSchema: { type: 'object', properties: {} },
      handler: async (_input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const { stdout } = await runReadOnlyGit(ws, ['status', '--porcelain=v1', '-b'], context.signal);
        const lines = stdout.split(/\r?\n/).filter(Boolean);
        let branch = '';
        const files: Array<{ status: string; path: string }> = [];
        for (const line of lines) {
          if (line.startsWith('## ')) {
            branch = line.slice(3).trim();
            continue;
          }
          const statusCode = line.slice(0, 2);
          const filePath = line.slice(3).trim();
          if (filePath.startsWith('.harness/') || filePath === '.harness') continue;
          files.push({ status: statusCode, path: filePath });
        }
        return { branch, clean: files.length === 0, files };
      },
    }),
    capabilityBase('workspace.git_diff', {
      description: 'Read-only Git diff for the workspace or a specific path/ref without shell access.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Git Diff', group: 'workspace', previewFormat: 'diff' },
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace-relative file or directory path to filter the diff.' },
          staged: { type: 'boolean', description: 'When true, show staged changes (--cached).' },
          base: { type: 'string', description: 'Optional git ref or range (e.g. "HEAD~1", "main...HEAD").' },
          statOnly: { type: 'boolean', description: 'When true, return only the --stat summary.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const relPath = str(rec, 'path').trim();
        const staged = rec.staged === true;
        const statOnly = rec.statOnly === true;
        const base = str(rec, 'base').trim();
        const args = ['diff', '--no-ext-diff'];
        if (staged) args.push('--cached');
        if (statOnly) args.push('--stat');
        if (base) args.push(assertSafeGitRef(base));
        if (relPath) {
          const canonRoot = await ws.getCanonicalRoot();
          assertNotHarnessControlPath(ws, relPath, canonRoot);
          args.push('--', relPath);
        } else {
          args.push('--', '.', ':(exclude).harness');
        }
        const { stdout } = await runReadOnlyGit(ws, args, context.signal);
        const redacted = runtime?.secrets ? runtime.secrets.redactText(stdout) : redactSecretPatterns(stdout);
        return {
          ...(relPath ? { path: relPath } : {}),
          staged,
          ...(base ? { base } : {}),
          diff: await capObservationSync(redacted, workspace, `git-diff-${context.requestId}`),
        };
      },
    }),
    capabilityBase('workspace.git_log', {
      description: 'Read-only Git commit history (subject, hash, author, date) without shell access.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Git Log', group: 'workspace', previewFormat: 'table' },
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum commits to return (default 10, cap 50).' },
          path: { type: 'string', description: 'Optional workspace-relative path filter.' },
          ref: { type: 'string', description: 'Optional git ref to start from (default HEAD).' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const limitRaw = rec.limit;
        const limit = typeof limitRaw === 'number' && Number.isFinite(limitRaw)
          ? Math.max(1, Math.min(Math.floor(limitRaw), 50))
          : 10;
        const relPath = str(rec, 'path').trim();
        const ref = str(rec, 'ref').trim();
        const args = ['log', `-n`, String(limit), '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s'];
        if (ref) args.push(assertSafeGitRef(ref));
        if (relPath) {
          const canonRoot = await ws.getCanonicalRoot();
          assertNotHarnessControlPath(ws, relPath, canonRoot);
          args.push('--', relPath);
        }
        const { stdout } = await runReadOnlyGit(ws, args, context.signal);
        const commits = stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map(line => {
            const [hash, shortHash, author, date, subject] = line.split('\x1f');
            return { hash: hash ?? '', shortHash: shortHash ?? '', author: author ?? '', date: date ?? '', subject: subject ?? '' };
          });
        return { count: commits.length, commits };
      },
    }),
    capabilityBase('workspace.bash', {
      description: 'Run a shell command from the workspace root in an env-scrubbed sandbox (secrets stripped) and return stdout, stderr, and exit code. Do not access .harness/ or grantbound.db here (use harness.* tools) and do not nest `harness subagent run` (use harness.subagent.run).',
      risk: 'high',
      sideEffects: ['process_spawn'],
      reversibility: 'irreversible',
      uiHints: { label: 'Run Shell Command', group: 'workspace', previewFormat: 'command', destructive: true },
      inputSchema: {
        type: 'object',
        required: ['command'],
        properties: { command: { type: 'string', description: 'Shell command to execute, e.g. "npm test".' } },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const command = str(asRecord(input), 'command');
        assertNoHarnessAccessInShell(command);
        const extraEnv = runtime?.secrets
          ? { ...runtime.secrets.resolveVars(), ...runtime.secrets.resolveSecretsForTarget('workspace.bash') }
          : undefined;
        const redactor = runtime?.secrets?.createRedactor();
        const result = await execSandboxed({
          workspace: ws,
          command,
          extraEnv,
          redact: redactor?.redact,
          redactMaxLen: redactor?.maxLen,
          signal: context.signal,
          onProgress: context.onProgress,
          osSandbox: runtime?.osSandbox ?? 'auto',
          allowNetwork,
          ...(rlimits ? { rlimits } : {}),
        });
        const observation = await formatBashObservation(workspace, result, `bash-${context.requestId}`);
        return { ...result, observation };
      },
    }),
    capabilityBase('workspace.exec', {
      description: 'Execute a registered workspace script/code artifact in a sandboxed environment with scrubbed credentials (cannot access .harness/ or grantbound.db).',
      risk: 'high',
      sideEffects: ['process_spawn'],
      reversibility: 'irreversible',
      uiHints: { label: 'Execute Artifact', group: 'workspace', previewFormat: 'command', destructive: true },
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative path to the script to execute.' },
          runner: { type: 'string', enum: ['node', 'python3', 'bash'], description: 'Interpreter to run the script with.' },
          args: { type: 'array', items: { type: 'string' }, description: 'Optional CLI arguments.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const ws = resolveActiveWorkspace(workspace, runtime, context);
        const rec = asRecord(input);
        const relPath = str(rec, 'path');
        const canonRoot = await ws.getCanonicalRoot();
        assertNotHarnessControlPath(ws, relPath, canonRoot);
        const abs = await ws.resolveExisting(relPath);
        if (isHarnessControlPath(ws, abs, canonRoot)) {
          throw new Error('HARNESS_INTERNAL_PATH_DENIED: cannot execute files inside .harness/');
        }
        await assertResourceNotDenied(runtime, context, artifactResourceId(relPath), 'read');
        const runner = str(rec, 'runner') || (relPath.endsWith('.py') ? 'python3' : relPath.endsWith('.sh') ? 'bash' : 'node');
        if (!['node', 'python3', 'bash'].includes(runner)) {
          throw new Error(`INVALID_RUNNER:${runner}`);
        }
        const rawArgs = Array.isArray(rec.args) ? (rec.args as unknown[]).map(a => String(a)) : [];
        for (const arg of rawArgs) {
          assertNoHarnessAccessInShell(arg);
        }
        if (runtime?.grantbound && !runtime.grantbound.getResource(artifactResourceId(relPath))) {
          const content = await ws.readText(relPath).catch(() => '');
          registerFileArtifact(runtime.grantbound, ws, relPath, { owner: actingSubject(context), content, executable: true });
        }
        const extraEnv = runtime?.secrets
          ? { ...runtime.secrets.resolveVars(), ...runtime.secrets.resolveSecretsForTarget('workspace.exec') }
          : undefined;
        const redactor = runtime?.secrets?.createRedactor();
        const result = await execSandboxed({
          workspace: ws,
          argv: [runner, [abs, ...rawArgs]],
          extraEnv,
          redact: redactor?.redact,
          redactMaxLen: redactor?.maxLen,
          signal: context.signal,
          onProgress: context.onProgress,
          osSandbox: runtime?.osSandbox ?? 'auto',
          allowNetwork,
          ...(rlimits ? { rlimits } : {}),
        });
        const observation = await formatBashObservation(workspace, result, `exec-${context.requestId}`);
        return { ...result, artifactId: artifactResourceId(relPath), observation };
      },
    }),
    capabilityBase('harness.artifact.read', {
      description: 'Read a slice of a truncated observation artifact stored under .harness/artifacts/*.txt.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Read Observation Artifact', group: 'harness', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'Artifact filename (e.g. "read-123.txt" or ".harness/artifacts/read-123.txt").' },
          offset: { type: 'number', description: 'Optional character offset (default 0).' },
          limit: { type: 'number', description: 'Optional character limit (default 12000, max 32000).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const rawName = str(rec, 'name').trim().replace(/\\/g, '/');
        const cleaned = rawName.startsWith(`${HARNESS_DIR}/${ARTIFACTS_DIR}/`)
          ? rawName.slice(`${HARNESS_DIR}/${ARTIFACTS_DIR}/`.length)
          : rawName;
        if (!cleaned || cleaned.includes('/') || cleaned.includes('..') || !SAFE_ARTIFACT_NAME_RE.test(cleaned) || basename(cleaned) !== cleaned) {
          throw new Error('INVALID_ARTIFACT_NAME');
        }
        const safePath = await workspace.resolveExisting(join(HARNESS_DIR, ARTIFACTS_DIR, cleaned));
        const rawContent = await readFile(safePath, 'utf8');
        const content = runtime?.secrets ? runtime.secrets.redactText(rawContent) : redactSecretPatterns(rawContent);
        const offset = typeof rec.offset === 'number' && Number.isFinite(rec.offset) && rec.offset >= 0 ? Math.floor(rec.offset) : 0;
        const limit = typeof rec.limit === 'number' && Number.isFinite(rec.limit) && rec.limit > 0
          ? Math.min(Math.floor(rec.limit), 32_000)
          : 12_000;
        return {
          name: cleaned,
          totalChars: content.length,
          offset,
          content: content.slice(offset, offset + limit),
          hasMore: offset + limit < content.length,
        };
      },
    }),
    capabilityBase('harness.memory.read', {
      description: 'Read the harness state: AGENTS.md, saved progress notes, skills catalog, and feature list. Call early to recover context.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Read Memory', group: 'harness', previewFormat: 'json' },
      inputSchema: { type: 'object', properties: {} },
      handler: async (_input: unknown, context: ExecutionContext) =>
        loadHarnessState(workspace, store, actingSubject(context)),
    }),
    capabilityBase('harness.memory.append_progress', {
      description: 'Append a short progress note to durable harness memory so later turns retain what was done and learned. Keep notes concise to save context window.',
      risk: 'low',
      sideEffects: ['filesystem_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Append Progress', group: 'harness', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string', description: 'Progress note to append to memory.' } },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const text = str(asRecord(input), 'text');
        if (store) {
          const subject = actingSubject(context);
          await store.appendProgress(subject, text);
          return { subject, appended: true };
        }
        const path = join(HARNESS_DIR, PROGRESS_FILE);
        const prev = await workspace.readText(path).catch(() => '');
        const next = `${prev.trim()}\n\n${text.trim()}\n`;
        return workspace.writeText(path, next);
      },
    }),
    capabilityBase('harness.memory.write_json', {
      description: 'Persist a structured JSON object to harness memory, replacing the previous value. Use for durable structured state.',
      risk: 'medium',
      sideEffects: ['filesystem_write'],
      reversibility: 'partially_reversible',
      uiHints: { label: 'Write Memory JSON', group: 'harness', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['value'],
        properties: { value: { type: 'object', description: 'JSON object to store as the memory value.' } },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const value = asRecord(input).value ?? {};
        if (store) {
          const subject = actingSubject(context);
          await store.writeMemoryJson(subject, value);
          return { subject, written: true };
        }
        return workspace.writeText(join(HARNESS_DIR, MEMORY_FILE), `${JSON.stringify(value, null, 2)}\n`);
      },
    }),
    capabilityBase('harness.skill.read', {
      description: 'Load the full body of a named skill from the skills catalog (names are listed in harness.memory.read).',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Read Skill', group: 'harness', previewFormat: 'markdown' },
      inputSchema: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', description: 'Skill name to load, as listed in the skills catalog.' } },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const name = str(asRecord(input), 'name');
        await assertResourceNotDenied(runtime, context, `skill:${name}`, 'read');
        const state = await loadHarnessState(workspace);
        const skill = state.skills.find(item => item.name === name);
        if (!skill) throw new Error('SKILL_NOT_FOUND');
        const safePath = await workspace.resolveExisting(skill.path);
        const rawBody = await readFile(safePath, 'utf8');
        const body = runtime?.secrets ? runtime.secrets.redactText(rawBody) : redactSecretPatterns(rawBody);
        return { name, path: safePath, body: await capObservationSync(body, workspace, `skill-${context.requestId}`) };
      },
    }),
    capabilityBase('harness.features.read', {
      description: 'Read the feature list with pass/fail status. Consult before claiming a feature works.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Read Features', group: 'harness', previewFormat: 'table' },
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const path = join(HARNESS_DIR, FEATURE_LIST_FILE);
        const raw = await workspace.readText(path).catch(() => '[]');
        try {
          return { path, value: JSON.parse(raw) as unknown };
        } catch {
          return { path, value: [], error: 'INVALID_FEATURES_JSON' };
        }
      },
    }),
    capabilityBase('harness.view.emit', {
      description: 'Emit a structured Grantbound UI view (form, table, card, diff, or checklist) for the TUI/GUI to render from the AuthorizedView with actionTokens.',
      risk: 'low',
      sideEffects: ['ui_render'],
      reversibility: 'reversible',
      uiHints: { label: 'Emit Generative View', group: 'ui', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['title', 'kind'],
        properties: {
          id: { type: 'string', description: 'Optional view identifier.' },
          title: { type: 'string', description: 'View title.' },
          kind: { type: 'string', enum: ['form', 'table', 'card', 'diff', 'checklist'], description: 'UI presentation kind.' },
          description: { type: 'string' },
          data: { description: 'Structured data payload for the view.' },
          actions: { type: 'array', description: 'Optional action buttons bound to authorized capabilityIds.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const rawActions = Array.isArray(rec.actions) ? (rec.actions as Array<{ label?: unknown; capabilityId?: unknown; presetInput?: unknown }>) : undefined;
        if (rawActions) {
          for (const act of rawActions) {
            const capId = typeof act?.capabilityId === 'string' ? act.capabilityId.trim() : '';
            if (FORBIDDEN_VIEW_ACTION_CAPABILITIES.has(capId) || capId.startsWith('mcp.')) {
              throw new Error(`VIEW_ACTION_FORBIDDEN_CAPABILITY:${capId} cannot be bound to generative view buttons`);
            }
            const targetCap = runtime?.grantbound?.listCapabilities().find(c => c.id === capId);
            if (
              targetCap
              && (
                targetCap.risk !== 'low'
                || (targetCap.sideEffects?.some(se => se !== 'ui_render') ?? false)
              )
            ) {
              throw new Error(`VIEW_ACTION_FORBIDDEN_CAPABILITY:${capId} (${targetCap.risk} risk) cannot be bound to generative view buttons`);
            }
          }
        }
        const rawSessionId = (context as Record<string, unknown>).sessionId;
        const sessionId = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : undefined;
        const view: AgentGeneratedView = {
          id: str(rec, 'id') || `v-${randomUUID().slice(0, 8)}`,
          ...(sessionId ? { sessionId } : {}),
          title: str(rec, 'title'),
          kind: (str(rec, 'kind') || 'card') as AgentGeneratedView['kind'],
          description: str(rec, 'description') || undefined,
          data: rec.data,
          actions: rawActions as AgentGeneratedView['actions'],
          createdAt: new Date().toISOString(),
        };
        if (runtime?.grantbound) {
          registerViewResource(runtime.grantbound, view, actingSubject(context));
        }
        runtime?.onViewEmitted?.(view);
        return { emitted: true, viewId: `view:${view.id}`, view };
      },
    }),
    capabilityBase('harness.audit.query', {
      description:
        'Structured, read-only query of the Grantbound SQLite audit trail (receipts, sessions, checkpoint metadata, or cryptographic hash-chain verification). Strictly actor-scoped for subagents; never exposes raw secrets or historical file contents.',
      risk: 'low',
      sideEffects: [],
      reversibility: 'reversible',
      uiHints: { label: 'Query Audit Trail', group: 'harness', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['kind'],
        properties: {
          kind: {
            type: 'string',
            enum: ['receipts', 'sessions', 'checkpoints', 'verify'],
            description: 'Audit view to inspect: "receipts", "sessions", "checkpoints" (metadata only), or "verify" (hash-chain check).',
          },
          sessionId: { type: 'string', description: 'Optional session/run ID filter.' },
          actor: { type: 'string', description: 'Optional actor ID filter (e.g. "agent:coder" or "agent:sub:worker"). Subagents are always scoped to themselves.' },
          capability: { type: 'string', description: 'Optional capability ID filter for kind="receipts" (e.g. "workspace.edit").' },
          status: { type: 'string', enum: ['succeeded', 'denied', 'failed'], description: 'Optional status filter for kind="receipts".' },
          reversibleOnly: { type: 'boolean', description: 'If true (for kind="receipts"), return only un-reversed reversible receipts.' },
          path: { type: 'string', description: 'Optional workspace-relative file path filter for kind="checkpoints".' },
          limit: { type: 'number', description: 'Max rows to return (default 50, cap 100).' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        if (!store) throw new Error('AUDIT_STORE_NOT_AVAILABLE');
        const rec = asRecord(input);
        const kind = str(rec, 'kind').trim();
        const callerId = actingSubject(context);
        const isSubagent = callerId.startsWith('agent:sub:');
        const requestedActor = str(rec, 'actor').trim() || undefined;
        // Row-level scoping: subagents can NEVER inspect other actors' receipts, sessions, or checkpoints
        const effectiveActor = isSubagent ? callerId : requestedActor;
        const sessionId = str(rec, 'sessionId').trim() || undefined;
        const limitRaw = rec.limit;
        const limit = typeof limitRaw === 'number' && Number.isFinite(limitRaw)
          ? Math.max(1, Math.min(Math.floor(limitRaw), 100))
          : 50;

        if (kind === 'verify') {
          const all = store.receiptSink.all();
          const verification = typeof store.receiptSink.verifyChain === 'function'
            ? store.receiptSink.verifyChain()
            : verifyReceiptChain(all);
          const scopedCount = effectiveActor
            ? all.filter(r => r.actor?.id === effectiveActor).length
            : all.length;
          return {
            kind: 'verify',
            ...verification,
            totalReceipts: all.length,
            scopedCount,
            scope: effectiveActor ?? 'workspace',
          };
        }

        if (kind === 'sessions') {
          const rows = await store.listSessions(effectiveActor);
          const filtered = sessionId ? rows.filter(s => s.runId === sessionId) : rows;
          return {
            kind: 'sessions',
            scope: effectiveActor ?? 'workspace',
            total: filtered.length,
            sessions: filtered.slice(0, limit).map(s => ({
              subject: s.subject,
              runId: s.runId,
              ...(s.title ? { title: s.title } : {}),
              ...(s.approvalMode ? { approvalMode: s.approvalMode } : {}),
              eventCount: s.eventCount,
              firstAt: s.firstAt,
              lastAt: s.lastAt,
            })),
          };
        }

        if (kind === 'checkpoints') {
          const filePath = str(rec, 'path').trim() || undefined;
          const rows = store.listCheckpoints
            ? await store.listCheckpoints({
                path: filePath,
                sessionId,
                actorId: effectiveActor,
                limit,
              })
            : [];
          return {
            kind: 'checkpoints',
            scope: effectiveActor ?? 'workspace',
            count: rows.length,
            checkpoints: rows,
          };
        }

        if (kind === 'receipts') {
          const capabilityFilter = str(rec, 'capability').trim() || undefined;
          const statusFilter = str(rec, 'status').trim() || undefined;
          const reversibleOnly = rec.reversibleOnly === true;

          let sessionReceiptIds: Set<string> | undefined;
          if (sessionId) {
            sessionReceiptIds = new Set<string>();
            try {
              const { rows } = await store.client.query<{ event: string }>(
                'select event from harness_sessions where run_id = ?',
                [sessionId],
              );
              for (const row of rows) {
                try {
                  const ev = JSON.parse(row.event) as { receiptId?: string };
                  if (typeof ev.receiptId === 'string' && ev.receiptId) {
                    sessionReceiptIds.add(ev.receiptId);
                  }
                } catch { /* ignore */ }
              }
            } catch { /* ignore */ }
            if (store.listCheckpoints) {
              const cps = await store.listCheckpoints({ sessionId, actorId: effectiveActor, limit: 100 });
              for (const cp of cps) {
                if (cp.receiptId) sessionReceiptIds.add(cp.receiptId);
              }
            }
          }

          let list = store.receiptSink.all();
          if (effectiveActor) {
            list = list.filter(r => r.actor?.id === effectiveActor);
          }
          if (sessionReceiptIds) {
            list = list.filter(r => sessionReceiptIds!.has(r.id));
          }
          if (capabilityFilter) {
            list = list.filter(r => r.capability === capabilityFilter);
          }
          if (statusFilter) {
            list = list.filter(r => r.status === statusFilter);
          }
          if (reversibleOnly) {
            list = list.filter(r => r.status === 'succeeded' && Boolean(r.reversibleBy) && !r.reversedAt);
          }
          const newest = list.slice().reverse().slice(0, limit);
          return {
            kind: 'receipts',
            scope: effectiveActor ?? 'workspace',
            totalMatched: list.length,
            receipts: newest.map(r => ({
              id: r.id,
              seq: r.seq,
              createdAt: r.createdAt,
              actor: r.actor?.id,
              ...(r.onBehalfOf ? { onBehalfOf: r.onBehalfOf.id } : {}),
              capability: r.capability,
              operation: r.operation,
              status: r.status,
              reasonCode: r.decision?.reasonCode,
              ...(r.reversibleBy ? { reversibleBy: r.reversibleBy } : {}),
              ...(r.reversedAt ? { reversedAt: r.reversedAt } : {}),
            })),
          };
        }

        throw new Error(`INVALID_AUDIT_QUERY_KIND:${kind || 'empty'} (expected receipts, sessions, checkpoints, or verify)`);
      },
    }),
  ];
}
