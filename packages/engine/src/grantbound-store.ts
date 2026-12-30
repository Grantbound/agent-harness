import './sqlite-warning.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  GRANTBOUND_SQLITE_SCHEMA,
  PersistentReceiptSink,
  SqliteGrantboundPersistence,
  migrateSqliteGrantboundSchema,
  openNodeSqlite,
  subject as makeSubject,
  type Grantbound,
  type GrantboundPersistence,
  type ReceiptSink,
  type SqlClient,
} from '@grantbound/core';
import { EXPIRED_CHECKPOINT_CONTENT, type CheckpointSnapshotStatus, type FileCheckpoint } from './checkpoints.js';
import type { ApprovalMode } from './grants.js';
import { estimateUsageCost } from './pricing.js';
import { memoryResourceId, registerMemoryResource, registerSessionResource, sessionResourceId, type AgentGeneratedView } from './resources.js';
import { userConfigDir } from './user-config.js';
import type { Workspace } from './workspace.js';

export const CODER_SUBJECT_ID = 'agent:coder';
const MAX_RECEIPT_MIRROR = 5000;

const APP_SCHEMA = `
create table if not exists harness_memory (
  subject text not null,
  kind text not null,
  content text not null,
  updated_at text not null,
  primary key(subject, kind)
);
create table if not exists harness_sessions (
  subject text not null,
  run_id text not null,
  seq integer not null,
  event text not null,
  at text not null,
  primary key(subject, run_id, seq)
);
create table if not exists harness_session_meta (
  subject text not null,
  run_id text not null,
  title text,
  approval_mode text,
  provenance text,
  created_at text not null,
  updated_at text not null,
  primary key(subject, run_id)
);
create table if not exists harness_checkpoints (
  id text primary key,
  receipt_id text,
  path text not null,
  existed integer not null,
  previous_content text,
  snapshot_status text not null default 'stored',
  previous_bytes integer not null default 0,
  after_hash text,
  actor_id text,
  session_id text,
  git_branch text,
  git_head text,
  created_at text not null
);
create index if not exists harness_checkpoints_receipt on harness_checkpoints(receipt_id);
create table if not exists harness_views (
  id text primary key,
  session_id text,
  payload text not null,
  created_at text not null
);
create table if not exists session_usage (
  session_id text primary key,
  model text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_creation_tokens integer not null default 0,
  estimated_usd real not null default 0,
  updated_at text not null
);
create table if not exists subagent_runs (
  id text primary key,
  session_id text,
  parent_run_id text,
  subagent_name text not null,
  goal text not null,
  status text not null,
  worktree_path text,
  child_session_id text,
  payload_json text,
  created_at text not null,
  updated_at text not null
);
create index if not exists subagent_runs_session_idx on subagent_runs(session_id, created_at desc);
create index if not exists subagent_runs_parent_idx on subagent_runs(parent_run_id, created_at desc);
`;

export interface SessionMeta {
  subject: string;
  runId: string;
  title?: string;
  approvalMode?: ApprovalMode;
  provenance?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SessionSummary {
  subject: string;
  runId: string;
  title?: string;
  approvalMode?: ApprovalMode;
  preview?: string;
  eventCount: number;
  firstAt: string;
  lastAt: string;
}

export interface SessionUsageDelta {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  estimatedUsd?: number;
}

export interface SessionUsageRecord {
  sessionId: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedUsd: number;
  updatedAt: string;
}

export interface WorkspaceUsageSummary {
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  estimatedUsd: number;
}

export interface PersistedSubagentRun {
  id: string;
  sessionId?: string;
  parentRunId?: string;
  subagentName: string;
  goal: string;
  status: string;
  worktreePath?: string;
  childSessionId?: string;
  payloadJson?: string;
  payload?: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertSubagentRunInput {
  id: string;
  sessionId?: string | null;
  parentRunId?: string | null;
  subagentName: string;
  goal: string;
  status: string;
  worktreePath?: string | null;
  childSessionId?: string | null;
  payloadJson?: string | null;
  payload?: unknown;
  createdAt?: string;
  updatedAt?: string;
}

export interface ForkSessionAtMessageResult {
  sessionId: string;
  copiedCount: number;
  title?: string;
}

export interface RewindSessionResult {
  sessionId: string;
  keptCount: number;
  removedCount: number;
}

export interface SessionSearchResult {
  sessionId: string;
  title?: string;
  snippet: string;
  matchedAt: string;
}

export interface GrantboundStore {
  readonly client: SqlClient;
  readonly persistence: GrantboundPersistence;
  readonly receiptSink: ReceiptSink;
  readonly ready: Promise<void>;
  /** Expose a shared node:sqlite DatabaseSync connected to `.harness/grantbound.db`. */
  getDatabase(): DatabaseSync;
  getOrCreateConfirmationKey?(): string;
  attachCup(grantbound: Grantbound): void;
  /** Raw storage reads used internally by Grantbound resource `read` handlers. */
  readProgressRaw(owner: string): Promise<string>;
  readMemoryJsonRaw(owner: string): Promise<unknown>;
  readSessionRaw(owner: string, runId: string): Promise<unknown[]>;
  /** Grantbound-governed reads (route through grantbound.read when Grantbound is attached). */
  readProgress(requester: string, owner: string): Promise<string>;
  appendProgress(subject: string, text: string): Promise<void>;
  writeProgress(subject: string, text: string): Promise<void>;
  readMemoryJson(requester: string, owner: string): Promise<unknown>;
  writeMemoryJson(subject: string, value: unknown): Promise<void>;
  listMemorySubjects(): Promise<string[]>;
  appendSessionEvent(subject: string, runId: string, event: unknown): Promise<void>;
  readSession(requester: string, owner: string, runId: string): Promise<unknown[]>;
  getSessionMeta(owner: string, runId: string): Promise<SessionMeta | undefined>;
  upsertSessionMeta(owner: string, runId: string, patch: { title?: string; approvalMode?: ApprovalMode; provenance?: string[] }): Promise<SessionMeta>;
  deleteSession(owner: string, runId: string): Promise<boolean>;
  listSessions(subject?: string): Promise<SessionSummary[]>;
  forkSession(owner: string, sourceRunId: string, newRunId: string): Promise<number>;
  forkSessionAtMessage(
    sourceSessionId: string,
    upToMessageIndex: number,
    title?: string,
    options?: { owner?: string; newSessionId?: string },
  ): Promise<ForkSessionAtMessageResult>;
  rewindSessionToMessage(sessionId: string, upToMessageIndex: number, owner?: string): Promise<RewindSessionResult>;
  replaceSessionMessages(sessionId: string, messages: unknown[], owner?: string): Promise<number>;
  searchSessionsFullText(query: string, limit?: number): Promise<SessionSearchResult[]>;
  recordSessionUsage(sessionId: string, delta: SessionUsageDelta): Promise<SessionUsageRecord>;
  getSessionUsage(sessionId: string): Promise<SessionUsageRecord | undefined>;
  getWorkspaceUsageSummary(): Promise<WorkspaceUsageSummary>;
  upsertSubagentRun(record: UpsertSubagentRunInput): Promise<PersistedSubagentRun>;
  listSubagentRuns(sessionId?: string, limit?: number): Promise<PersistedSubagentRun[]>;
  getSubagentRun(id: string): Promise<PersistedSubagentRun | undefined>;
  saveCheckpoint(cp: FileCheckpoint): Promise<void>;
  updateCheckpointAfterHash?(requestId: string, afterHash: string): Promise<void>;
  deleteCheckpoint(requestId: string): Promise<void>;
  bindCheckpointReceipt(requestId: string, receiptId: string): Promise<void>;
  getCheckpoint(receiptOrRequestId: string): Promise<FileCheckpoint | undefined>;
  listNewerCheckpointsForPath?(path: string, afterCreatedAt: string, excludeId?: string): Promise<FileCheckpoint[]>;
  listCheckpointsBySession?(sessionId: string): Promise<FileCheckpoint[]>;
  listCheckpoints?(options?: { path?: string; sessionId?: string; actorId?: string; limit?: number }): Promise<Array<Omit<FileCheckpoint, 'previousContent'>>>;
  pruneCheckpointsToBudget?(maxTotalBytes: number, excludeId?: string): Promise<string[]>;
  markCheckpointReversed?(receiptOrRequestId: string): Promise<string | undefined>;
  getCheckpointStoredBytes?(): Promise<number>;
  saveView?(view: AgentGeneratedView): Promise<void>;
  listViews?(sessionId?: string): Promise<AgentGeneratedView[]>;
  deleteView?(viewId: string): Promise<boolean>;
  deleteViewsBySession?(sessionId: string): Promise<void>;
  close(): void;
}

function nowIso(): string {
  return new Date().toISOString();
}

function loadOrCreateWorkspaceConfirmationKey(workspaceRoot: string): string {
  try {
    const wsHash = createHash('sha256').update(resolve(workspaceRoot)).digest('hex').slice(0, 16);
    const keyPath = join(userConfigDir(), 'workspaces', wsHash, 'confirmation.key');
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = randomBytes(32).toString('hex');
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    writeFileSync(keyPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch {
    return randomBytes(32).toString('hex');
  }
}

/** Open (and lazily create) the harness Grantbound database at `.harness/grantbound.db`,
 * apply the Grantbound core schema plus the harness app schema, and return the store. */
export function openGrantboundStore(workspace: Workspace): GrantboundStore {
  mkdirSync(workspace.join('.harness'), { recursive: true });
  const dbPath = workspace.join('.harness', 'grantbound.db');
  const dbExisted = existsSync(dbPath);
  const handle = openNodeSqlite(dbPath);
  if (!dbExisted) {
    // openNodeSqlite sets journal_mode=WAL which initializes page 1 with auto_vacuum=0;
    // VACUUM on an empty fresh DB takes <1ms and activates INCREMENTAL auto_vacuum on disk.
    try {
      handle.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;');
    } catch { /* ignore */ }
  }
  // Idempotently ensure v0.4–v0.7 Grantbound Core columns exist on pre-existing DBs
  // before GRANTBOUND_SQLITE_SCHEMA creates indexes that reference newer columns (e.g. gb_grants_parent).
  if (dbExisted) {
    for (const ddl of [
      'alter table gb_receipts add column on_behalf_of text',
      'alter table gb_receipts add column delegation_chain text',
      'alter table gb_receipts add column approved_by text',
      'alter table gb_receipts add column provenance text',
      'alter table gb_receipts add column operation text',
      'alter table gb_receipts add column resource_refs text',
      'alter table gb_receipts add column confirmation text',
      'alter table gb_receipts add column reversible_by text',
      'alter table gb_receipts add column reversed_at text',
      'alter table gb_receipts add column seq integer',
      'alter table gb_receipts add column prev_hash text',
      'alter table gb_receipts add column content_hash text',
      'alter table gb_receipts add column event_hash text',
      'alter table gb_receipts add column signature text',
      'alter table gb_receipts add column scrubbed integer not null default 0',
      'alter table gb_resources add column description text',
      'alter table gb_resources add column provenance_tags text',
      'alter table gb_delegation_grants add column parent_grant_id text',
      'alter table gb_delegation_grants add column max_depth integer not null default 0',
      'alter table gb_delegation_grants add column from_subject_json text',
      'alter table gb_delegation_grants add column to_subject_json text',
      'alter table gb_delegation_grants add column obligations text',
      'alter table gb_delegation_grants add column provenance_json text',
      'alter table gb_policies add column resource_json text',
      'alter table gb_policies add column system integer not null default 0',
      'alter table gb_policies add column valid_during_starts_at text',
      'alter table gb_policies add column valid_during_ends_at text',
    ]) {
      try { handle.exec(ddl); } catch { /* table not created yet or column already exists */ }
    }
  }
  handle.exec(GRANTBOUND_SQLITE_SCHEMA);
  handle.exec(APP_SCHEMA);
  try {
    handle.exec('create index if not exists harness_sessions_at_idx on harness_sessions(subject, run_id, at);');
    handle.exec('create index if not exists harness_sessions_run_id_idx on harness_sessions(run_id);');
  } catch { /* ignore */ }
  // Idempotently ensure harness app columns exist on pre-existing DBs synchronously
  if (dbExisted) {
    for (const ddl of [
      'alter table harness_session_meta add column provenance text',
      'alter table harness_checkpoints add column snapshot_status text not null default \'stored\'',
      'alter table harness_checkpoints add column previous_bytes integer not null default 0',
      'alter table harness_checkpoints add column after_hash text',
      'alter table harness_checkpoints add column actor_id text',
      'alter table harness_checkpoints add column session_id text',
      'alter table harness_checkpoints add column git_branch text',
      'alter table harness_checkpoints add column git_head text',
      'alter table harness_views add column session_id text',
    ]) {
      try { handle.exec(ddl); } catch { /* column already exists */ }
    }
    // Backfill snapshot_status and previous_bytes for legacy checkpoint rows once
    try {
      handle.exec(
        "update harness_checkpoints set snapshot_status = 'none', previous_bytes = 0 where existed = 0 and snapshot_status = 'stored'",
      );
      handle.exec(
        "update harness_checkpoints set previous_bytes = length(cast(previous_content as blob)) where existed = 1 and previous_content is not null and previous_bytes = 0 and snapshot_status = 'stored'",
      );
    } catch { /* ignore */ }
  }
  try { handle.exec('create index if not exists harness_checkpoints_session on harness_checkpoints(session_id);'); } catch { /* ignore */ }
  try { handle.exec('create index if not exists harness_checkpoints_path on harness_checkpoints(path, created_at);'); } catch { /* ignore */ }
  try { handle.exec('create index if not exists harness_checkpoints_status_age on harness_checkpoints(snapshot_status, created_at);'); } catch { /* ignore */ }
  try { handle.exec('create index if not exists harness_checkpoints_actor_created on harness_checkpoints(actor_id, created_at desc);'); } catch { /* ignore */ }
  try { handle.exec('create index if not exists harness_checkpoints_created on harness_checkpoints(created_at desc);'); } catch { /* ignore */ }
  try { handle.exec('create index if not exists harness_views_session on harness_views(session_id, created_at);'); } catch { /* ignore */ }
  const rawClient = handle.client;
  let txQueue: Promise<void> = Promise.resolve();
  async function acquireExclusive(): Promise<() => void> {
    const prev = txQueue;
    let release!: () => void;
    txQueue = new Promise<void>(resolve => { release = resolve; });
    await prev.catch(() => {});
    return release;
  }
  const client: SqlClient = {
    async query<T = unknown>(sql: string, values?: readonly unknown[]): Promise<{ rows: T[] }> {
      const release = await acquireExclusive();
      try {
        return await rawClient.query<T>(sql, values);
      } finally {
        release();
      }
    },
    async connect(): Promise<SqlClient & { release(): void }> {
      const release = await acquireExclusive();
      let released = false;
      return {
        query: <T = unknown>(sql: string, values?: readonly unknown[]) =>
          rawClient.query<T>(sql === 'begin' ? 'begin immediate' : sql, values),
        release: () => {
          if (!released) {
            released = true;
            release();
          }
        },
      };
    },
  };
  async function withTransaction<T>(work: (tx: SqlClient) => Promise<T>): Promise<T> {
    const conn = await client.connect!();
    try {
      await conn.query('begin immediate');
      try {
        const result = await work(conn);
        await conn.query('commit');
        return result;
      } catch (err) {
        try { await conn.query('rollback'); } catch { /* ignore */ }
        throw err;
      }
    } finally {
      conn.release();
    }
  }
  const persistence = new SqliteGrantboundPersistence(client);
  const sink = new PersistentReceiptSink(persistence, { maxMirrorEntries: MAX_RECEIPT_MIRROR, hashChain: true });
  const ready = (dbExisted ? migrateSqliteGrantboundSchema(handle).catch(() => {}) : Promise.resolve())
    .then(() => sink.hydrate())
    .catch(() => {});
  let attachedCup: Grantbound | undefined;
  let cachedConfirmationKey: string | undefined;
  let sharedDb: DatabaseSync | undefined;

  const roundUsd = (val: number): number => Math.round(val * 1_000_000) / 1_000_000;
  const safeNonNegativeInt = (val: number | undefined): number =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  const escapeSqlLike = (raw: string): string => raw.replace(/[\\%_]/g, ch => `\\${ch}`);

  function extractAutoTitle(event: unknown): string | null {
    if (!event || typeof event !== 'object') return null;
    const rec = event as { kind?: unknown; role?: unknown; text?: unknown; content?: unknown };
    if (rec.kind === 'user' && typeof rec.text === 'string' && rec.text.trim()) {
      return rec.text.trim().replace(/\s+/g, ' ').slice(0, 72);
    }
    if (rec.role === 'user' && typeof rec.content === 'string' && rec.content.trim()) {
      return rec.content.trim().replace(/\s+/g, ' ').slice(0, 72);
    }
    return null;
  }

  function extractSearchableTexts(rawJson: string): string[] {
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') return [];
      const texts: string[] = [];
      for (const field of ['text', 'content', 'summary', 'observation', 'reason']) {
        const val = parsed[field];
        if (typeof val === 'string' && val.trim()) {
          texts.push(val);
        }
      }
      return texts;
    } catch {
      return [];
    }
  }

  function buildSearchSnippet(text: string, queryLower: string, maxLen = 160): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLen) return normalized;
    const idx = normalized.toLowerCase().indexOf(queryLower);
    if (idx < 0) return `${normalized.slice(0, maxLen - 3)}...`;
    const half = Math.floor((maxLen - queryLower.length) / 2);
    const start = Math.max(0, idx - half);
    const end = Math.min(normalized.length, start + maxLen);
    const prefix = start > 0 ? '...' : '';
    const suffix = end < normalized.length ? '...' : '';
    return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
  }

  async function resolveSessionOwner(sessionId: string, explicitOwner?: string): Promise<string> {
    if (explicitOwner) return explicitOwner;
    const { rows: sRows } = await client.query<{ subject: string }>(
      'select subject from harness_sessions where run_id = ? limit 1',
      [sessionId],
    );
    if (sRows[0]?.subject) return sRows[0].subject;
    const { rows: mRows } = await client.query<{ subject: string }>(
      'select subject from harness_session_meta where run_id = ? limit 1',
      [sessionId],
    );
    return mRows[0]?.subject ?? CODER_SUBJECT_ID;
  }

  async function readMemoryRow(subject: string, kind: string): Promise<string | undefined> {
    const { rows } = await client.query<{ content: string }>(
      'select content from harness_memory where subject = ? and kind = ? limit 1',
      [subject, kind],
    );
    return rows[0]?.content;
  }

  async function upsertMemoryRow(subject: string, kind: string, content: string): Promise<void> {
    await client.query(
      `insert into harness_memory(subject, kind, content, updated_at) values(?, ?, ?, ?)
       on conflict(subject, kind) do update set content = excluded.content, updated_at = excluded.updated_at`,
      [subject, kind, content, nowIso()],
    );
  }

  const store: GrantboundStore = {
    client,
    persistence,
    receiptSink: sink,
    ready,

    getDatabase(): DatabaseSync {
      if (!sharedDb) {
        sharedDb = new DatabaseSync(dbPath);
        try {
          sharedDb.exec(
            'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;',
          );
        } catch { /* ignore */ }
      }
      return sharedDb;
    },

    getOrCreateConfirmationKey(): string {
      if (!cachedConfirmationKey) {
        cachedConfirmationKey = loadOrCreateWorkspaceConfirmationKey(workspace.root);
      }
      return cachedConfirmationKey;
    },

    attachCup(grantbound: Grantbound): void {
      attachedCup = grantbound;
      registerMemoryResource(grantbound, store, CODER_SUBJECT_ID);
    },

    async readProgressRaw(owner: string): Promise<string> {
      return (await readMemoryRow(owner, 'progress')) ?? '';
    },

    async readMemoryJsonRaw(owner: string): Promise<unknown> {
      const raw = await readMemoryRow(owner, 'memory_json');
      if (raw === undefined) return undefined;
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return { error: 'invalid_json' };
      }
    },

    async readSessionRaw(owner: string, runId: string): Promise<unknown[]> {
      const { rows } = await client.query<{ event: string }>(
        'select event from harness_sessions where subject = ? and run_id = ? order by seq asc',
        [owner, runId],
      );
      return rows.map(row => JSON.parse(row.event) as unknown);
    },

    async readProgress(requester: string, owner: string): Promise<string> {
      if (attachedCup) {
        const resId = memoryResourceId(owner);
        if (!attachedCup.getResource(resId)) registerMemoryResource(attachedCup, store, owner);
        const { items } = await attachedCup.read({
          subject: makeSubject(requester),
          resource: resId,
          purpose: 'memory_read',
          context: { channel: 'engine' },
        });
        const first = items[0] as { progress?: string } | undefined;
        return first?.progress ?? '';
      }
      if (requester !== owner && requester !== CODER_SUBJECT_ID) {
        throw new Error('GB_NOT_AUTHORIZED:NO_MATCHING_ALLOW');
      }
      return store.readProgressRaw(owner);
    },

    async appendProgress(subject: string, text: string): Promise<void> {
      const trimmed = text.trim();
      const entry = trimmed ? `${trimmed}\n` : '';
      await client.query(
        `insert into harness_memory(subject, kind, content, updated_at)
         values(?, 'progress', ?, ?)
         on conflict(subject, kind) do update set
           content = case
             when trim(harness_memory.content) = '' then excluded.content
             else trim(harness_memory.content) || char(10) || char(10) || excluded.content
           end,
           updated_at = excluded.updated_at`,
        [subject, entry, nowIso()],
      );
      if (attachedCup && !attachedCup.getResource(memoryResourceId(subject))) {
        registerMemoryResource(attachedCup, store, subject);
      }
    },

    async writeProgress(subject: string, text: string): Promise<void> {
      await upsertMemoryRow(subject, 'progress', text);
      if (attachedCup && !attachedCup.getResource(memoryResourceId(subject))) {
        registerMemoryResource(attachedCup, store, subject);
      }
    },

    async readMemoryJson(requester: string, owner: string): Promise<unknown> {
      if (attachedCup) {
        const resId = memoryResourceId(owner);
        if (!attachedCup.getResource(resId)) registerMemoryResource(attachedCup, store, owner);
        const { items } = await attachedCup.read({
          subject: makeSubject(requester),
          resource: resId,
          purpose: 'memory_read',
          context: { channel: 'engine' },
        });
        const first = items[0] as { memory?: unknown } | undefined;
        return first?.memory;
      }
      if (requester !== owner && requester !== CODER_SUBJECT_ID) {
        throw new Error('GB_NOT_AUTHORIZED:NO_MATCHING_ALLOW');
      }
      return store.readMemoryJsonRaw(owner);
    },

    async writeMemoryJson(subject: string, value: unknown): Promise<void> {
      await upsertMemoryRow(subject, 'memory_json', JSON.stringify(value ?? {}));
      if (attachedCup && !attachedCup.getResource(memoryResourceId(subject))) {
        registerMemoryResource(attachedCup, store, subject);
      }
    },

    async listMemorySubjects(): Promise<string[]> {
      const { rows } = await client.query<{ subject: string }>(
        'select distinct subject from harness_memory order by subject asc',
        [],
      );
      return rows.map(r => r.subject);
    },

    async appendSessionEvent(subject: string, runId: string, event: unknown): Promise<void> {
      const at = nowIso();
      const ev = event as { kind?: string; text?: string } | null;
      const autoTitle = ev?.kind === 'user' && typeof ev.text === 'string' && ev.text.trim()
        ? ev.text.trim().replace(/\s+/g, ' ').slice(0, 72)
        : null;
      await withTransaction(async tx => {
        await tx.query(
          `insert into harness_sessions(subject, run_id, seq, event, at)
           values(?, ?, coalesce((select max(seq) from harness_sessions where subject = ? and run_id = ?), 0) + 1, ?, ?)`,
          [subject, runId, subject, runId, JSON.stringify(event), at],
        );
        await tx.query(
          `insert into harness_session_meta(subject, run_id, title, approval_mode, created_at, updated_at)
           values(?, ?, ?, null, ?, ?)
           on conflict(subject, run_id) do update set
             title = coalesce(harness_session_meta.title, excluded.title),
             updated_at = excluded.updated_at`,
          [subject, runId, autoTitle, at, at],
        );
      });
      if (attachedCup && !attachedCup.getResource(sessionResourceId(subject, runId))) {
        registerSessionResource(attachedCup, store, subject, runId);
      }
    },

    async readSession(requester: string, owner: string, runId: string): Promise<unknown[]> {
      if (attachedCup) {
        const resId = sessionResourceId(owner, runId);
        if (!attachedCup.getResource(resId)) registerSessionResource(attachedCup, store, owner, runId);
        const { items } = await attachedCup.read({
          subject: makeSubject(requester),
          resource: resId,
          purpose: 'session_read',
          context: { channel: 'engine' },
        });
        const first = items[0] as { events?: unknown[] } | undefined;
        return first?.events ?? [];
      }
      if (requester !== owner && requester !== CODER_SUBJECT_ID) {
        throw new Error('GB_NOT_AUTHORIZED:NO_MATCHING_ALLOW');
      }
      return store.readSessionRaw(owner, runId);
    },

    async getSessionMeta(owner: string, runId: string): Promise<SessionMeta | undefined> {
      const { rows } = await client.query<{
        subject: string;
        run_id: string;
        title: string | null;
        approval_mode: string | null;
        provenance: string | null;
        created_at: string;
        updated_at: string;
      }>(
        'select subject, run_id, title, approval_mode, provenance, created_at, updated_at from harness_session_meta where subject = ? and run_id = ? limit 1',
        [owner, runId],
      );
      const row = rows[0];
      if (!row) return undefined;
      let provenance: string[] | undefined;
      if (row.provenance) {
        try {
          const parsed = JSON.parse(row.provenance) as unknown;
          if (Array.isArray(parsed)) {
            const tags = parsed.filter((t): t is string => typeof t === 'string' && t.length > 0);
            if (tags.length > 0) provenance = tags;
          }
        } catch { /* ignore invalid provenance json */ }
      }
      return {
        subject: row.subject,
        runId: row.run_id,
        title: row.title ?? undefined,
        approvalMode: (row.approval_mode as ApprovalMode | null) ?? undefined,
        provenance,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },

    async upsertSessionMeta(
      owner: string,
      runId: string,
      patch: { title?: string; approvalMode?: ApprovalMode; provenance?: string[] },
    ): Promise<SessionMeta> {
      const existing = await store.getSessionMeta(owner, runId);
      const now = nowIso();
      const nextTitle = patch.title !== undefined ? patch.title : existing?.title;
      const nextMode = patch.approvalMode !== undefined ? patch.approvalMode : existing?.approvalMode;
      const nextProvenance = patch.provenance !== undefined
        ? [...new Set([...(existing?.provenance ?? []), ...patch.provenance.filter(t => typeof t === 'string' && t.length > 0)])]
        : existing?.provenance;
      const provenanceJson = nextProvenance && nextProvenance.length > 0 ? JSON.stringify(nextProvenance) : null;
      const createdAt = existing?.createdAt ?? now;
      await client.query(
        `insert into harness_session_meta(subject, run_id, title, approval_mode, provenance, created_at, updated_at)
         values(?, ?, ?, ?, ?, ?, ?)
         on conflict(subject, run_id) do update set
           title = excluded.title,
           approval_mode = excluded.approval_mode,
           provenance = excluded.provenance,
           updated_at = excluded.updated_at`,
        [owner, runId, nextTitle ?? null, nextMode ?? null, provenanceJson, createdAt, now],
      );
      return {
        subject: owner,
        runId,
        title: nextTitle,
        approvalMode: nextMode,
        provenance: nextProvenance && nextProvenance.length > 0 ? nextProvenance : undefined,
        createdAt,
        updatedAt: now,
      };
    },

    async deleteSession(owner: string, runId: string): Promise<boolean> {
      return withTransaction(async tx => {
        const { rows } = await tx.query<{ one: number }>(
          `select 1 as one from harness_sessions where subject = ? and run_id = ?
           union all
           select 1 as one from harness_session_meta where subject = ? and run_id = ?
           limit 1`,
          [owner, runId, owner, runId],
        );
        await tx.query('delete from harness_sessions where subject = ? and run_id = ?', [owner, runId]);
        await tx.query('delete from harness_session_meta where subject = ? and run_id = ?', [owner, runId]);
        await tx.query('delete from harness_views where session_id = ?', [runId]);
        return rows.length > 0;
      });
    },

    async listSessions(subject?: string): Promise<SessionSummary[]> {
      const whereClause = subject ? 'where subject = ?' : '';
      const params = subject ? [subject] : [];
      const [eventAgg, metaRows] = await Promise.all([
        client.query<{ subject: string; run_id: string; cnt: number | bigint; first_at: string; last_at: string }>(
          `select subject, run_id, count(*) as cnt, min(at) as first_at, max(at) as last_at
           from harness_sessions ${whereClause} group by subject, run_id`,
          params,
        ),
        client.query<{ subject: string; run_id: string; title: string | null; approval_mode: string | null; created_at: string; updated_at: string }>(
          `select subject, run_id, title, approval_mode, created_at, updated_at
           from harness_session_meta ${whereClause}`,
          params,
        ),
      ]);

      const byKey = new Map<string, SessionSummary>();
      for (const row of metaRows.rows) {
        const key = `${row.subject}:${row.run_id}`;
        byKey.set(key, {
          subject: row.subject,
          runId: row.run_id,
          title: row.title ?? undefined,
          approvalMode: (row.approval_mode as ApprovalMode | null) ?? undefined,
          eventCount: 0,
          firstAt: row.created_at,
          lastAt: row.updated_at,
        });
      }
      for (const row of eventAgg.rows) {
        const key = `${row.subject}:${row.run_id}`;
        const existing = byKey.get(key);
        const lastAt = existing && existing.lastAt > row.last_at ? existing.lastAt : row.last_at;
        const firstAt = existing && existing.firstAt < row.first_at ? existing.firstAt : row.first_at;
        byKey.set(key, {
          subject: row.subject,
          runId: row.run_id,
          title: existing?.title,
          approvalMode: existing?.approvalMode,
          eventCount: Number(row.cnt),
          firstAt,
          lastAt,
        });
      }

      // Fill missing title/preview for legacy sessions in a single batched query (zero N+1)
      const summaries = [...byKey.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
      const untitledByKey = new Map<string, SessionSummary>();
      for (const summary of summaries) {
        if (summary.title) {
          summary.preview = summary.title;
        } else if (summary.eventCount > 0) {
          untitledByKey.set(`${summary.subject}:${summary.runId}`, summary);
        }
      }
      if (untitledByKey.size > 0) {
        const fallbackSql = subject
          ? 'select subject, run_id, event from harness_sessions where subject = ? and seq <= 5 order by seq asc'
          : 'select subject, run_id, event from harness_sessions where seq <= 5 order by seq asc';
        const { rows } = await client.query<{ subject: string; run_id: string; event: string }>(fallbackSql, params);
        for (const r of rows) {
          const target = untitledByKey.get(`${r.subject}:${r.run_id}`);
          if (!target || target.title) continue;
          try {
            const parsed = JSON.parse(r.event) as { kind?: string; text?: string };
            if (parsed.kind === 'user' && parsed.text) {
              target.title = parsed.text.trim().replace(/\s+/g, ' ').slice(0, 72);
              target.preview = target.title;
            }
          } catch { /* ignore */ }
        }
      }
      return summaries;
    },

    async forkSession(owner: string, sourceRunId: string, newRunId: string): Promise<number> {
      const sourceMeta = await store.getSessionMeta(owner, sourceRunId);
      const now = nowIso();
      const forkedTitle = sourceMeta?.title ? `${sourceMeta.title} (Fork)` : null;
      const provenanceJson = sourceMeta?.provenance && sourceMeta.provenance.length > 0
        ? JSON.stringify(sourceMeta.provenance)
        : null;
      const copiedCount = await withTransaction(async tx => {
        await tx.query(
          `insert into harness_sessions(subject, run_id, seq, event, at)
           select subject, ?, seq, event, at
           from harness_sessions
           where subject = ? and run_id = ?
           order by seq asc`,
          [newRunId, owner, sourceRunId],
        );
        const countRes = await tx.query<{ cnt: number | bigint }>(
          'select count(*) as cnt from harness_sessions where subject = ? and run_id = ?',
          [owner, newRunId],
        );
        const count = Number(countRes.rows[0]?.cnt ?? 0);
        if (sourceMeta || count > 0) {
          await tx.query(
            `insert into harness_session_meta(subject, run_id, title, approval_mode, provenance, created_at, updated_at)
             values(?, ?, ?, ?, ?, ?, ?)
             on conflict(subject, run_id) do update set
               title = coalesce(excluded.title, harness_session_meta.title),
               approval_mode = coalesce(excluded.approval_mode, harness_session_meta.approval_mode),
               provenance = coalesce(excluded.provenance, harness_session_meta.provenance),
               updated_at = excluded.updated_at`,
            [owner, newRunId, forkedTitle, sourceMeta?.approvalMode ?? null, provenanceJson, now, now],
          );
        }
        return count;
      });
      if (attachedCup && !attachedCup.getResource(sessionResourceId(owner, newRunId))) {
        registerSessionResource(attachedCup, store, owner, newRunId);
      }
      return copiedCount;
    },

    async forkSessionAtMessage(
      sourceSessionId: string,
      upToMessageIndex: number,
      title?: string,
      options?: { owner?: string; newSessionId?: string },
    ): Promise<ForkSessionAtMessageResult> {
      const owner = await resolveSessionOwner(sourceSessionId, options?.owner);
      const newSessionId = options?.newSessionId ?? randomUUID();
      const sourceMeta = await store.getSessionMeta(owner, sourceSessionId);
      const now = nowIso();
      const { rows } = await client.query<{ seq: number | bigint; event: string; at: string }>(
        'select seq, event, at from harness_sessions where subject = ? and run_id = ? order by seq asc',
        [owner, sourceSessionId],
      );
      const cutEnd = Number.isFinite(upToMessageIndex) ? Math.floor(upToMessageIndex) : -1;
      const sliced = cutEnd < 0 ? [] : rows.slice(0, cutEnd + 1);

      let derivedTitle = title?.trim() || (sourceMeta?.title ? `${sourceMeta.title} (Fork)` : undefined);
      if (!derivedTitle) {
        for (const row of sliced) {
          try {
            const auto = extractAutoTitle(JSON.parse(row.event));
            if (auto) {
              derivedTitle = `${auto} (Fork)`;
              break;
            }
          } catch { /* ignore */ }
        }
      }
      const provenanceJson = sourceMeta?.provenance && sourceMeta.provenance.length > 0
        ? JSON.stringify(sourceMeta.provenance)
        : null;

      await withTransaction(async tx => {
        for (let idx = 0; idx < sliced.length; idx++) {
          const row = sliced[idx]!;
          await tx.query(
            'insert into harness_sessions(subject, run_id, seq, event, at) values(?, ?, ?, ?, ?)',
            [owner, newSessionId, idx + 1, row.event, row.at],
          );
        }
        await tx.query(
          `insert into harness_session_meta(subject, run_id, title, approval_mode, provenance, created_at, updated_at)
           values(?, ?, ?, ?, ?, ?, ?)
           on conflict(subject, run_id) do update set
             title = coalesce(excluded.title, harness_session_meta.title),
             approval_mode = coalesce(excluded.approval_mode, harness_session_meta.approval_mode),
             provenance = coalesce(excluded.provenance, harness_session_meta.provenance),
             updated_at = excluded.updated_at`,
          [owner, newSessionId, derivedTitle ?? null, sourceMeta?.approvalMode ?? null, provenanceJson, now, now],
        );
      });

      if (attachedCup && !attachedCup.getResource(sessionResourceId(owner, newSessionId))) {
        registerSessionResource(attachedCup, store, owner, newSessionId);
      }
      return {
        sessionId: newSessionId,
        copiedCount: sliced.length,
        ...(derivedTitle ? { title: derivedTitle } : {}),
      };
    },

    async rewindSessionToMessage(
      sessionId: string,
      upToMessageIndex: number,
      explicitOwner?: string,
    ): Promise<RewindSessionResult> {
      const owner = await resolveSessionOwner(sessionId, explicitOwner);
      const now = nowIso();
      return withTransaction(async tx => {
        const { rows } = await tx.query<{ seq: number | bigint }>(
          'select seq from harness_sessions where subject = ? and run_id = ? order by seq asc',
          [owner, sessionId],
        );
        const cutEnd = Number.isFinite(upToMessageIndex) ? Math.floor(upToMessageIndex) : -1;
        const kept = cutEnd < 0 ? [] : rows.slice(0, cutEnd + 1);
        const removedCount = rows.length - kept.length;
        if (kept.length === 0) {
          await tx.query('delete from harness_sessions where subject = ? and run_id = ?', [owner, sessionId]);
        } else {
          const lastKeptSeq = Number(kept[kept.length - 1]!.seq);
          await tx.query(
            'delete from harness_sessions where subject = ? and run_id = ? and seq > ?',
            [owner, sessionId, lastKeptSeq],
          );
        }
        await tx.query(
          `update harness_session_meta set updated_at = ? where subject = ? and run_id = ?`,
          [now, owner, sessionId],
        );
        return {
          sessionId,
          keptCount: kept.length,
          removedCount,
        };
      });
    },

    async replaceSessionMessages(
      sessionId: string,
      messages: unknown[],
      explicitOwner?: string,
    ): Promise<number> {
      const owner = await resolveSessionOwner(sessionId, explicitOwner);
      const now = nowIso();
      let autoTitle: string | null = null;
      for (const msg of messages) {
        autoTitle = extractAutoTitle(msg);
        if (autoTitle) break;
      }
      await withTransaction(async tx => {
        await tx.query('delete from harness_sessions where subject = ? and run_id = ?', [owner, sessionId]);
        for (let idx = 0; idx < messages.length; idx++) {
          const msg = messages[idx];
          const at =
            msg && typeof msg === 'object' && typeof (msg as { at?: unknown }).at === 'string'
              ? (msg as { at: string }).at
              : now;
          await tx.query(
            'insert into harness_sessions(subject, run_id, seq, event, at) values(?, ?, ?, ?, ?)',
            [owner, sessionId, idx + 1, JSON.stringify(msg), at],
          );
        }
        await tx.query(
          `insert into harness_session_meta(subject, run_id, title, approval_mode, created_at, updated_at)
           values(?, ?, ?, null, ?, ?)
           on conflict(subject, run_id) do update set
             title = coalesce(harness_session_meta.title, excluded.title),
             updated_at = excluded.updated_at`,
          [owner, sessionId, autoTitle, now, now],
        );
      });
      if (attachedCup && !attachedCup.getResource(sessionResourceId(owner, sessionId))) {
        registerSessionResource(attachedCup, store, owner, sessionId);
      }
      return messages.length;
    },

    async searchSessionsFullText(query: string, limit = 20): Promise<SessionSearchResult[]> {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const cappedLimit = Math.max(1, Math.min(Math.floor(limit), 100));
      const queryLower = trimmed.toLowerCase();
      const likePattern = `%${escapeSqlLike(queryLower)}%`;

      const [titleMatches, msgMatches, allMeta] = await Promise.all([
        client.query<{ run_id: string; title: string; updated_at: string }>(
          `select run_id, title, updated_at
           from harness_session_meta
           where title is not null and lower(title) like ? escape '\\'
           order by updated_at desc`,
          [likePattern],
        ),
        client.query<{ run_id: string; event: string; at: string }>(
          `select run_id, event, at
           from harness_sessions
           where lower(event) like ? escape '\\'
           order by at desc, seq desc`,
          [likePattern],
        ),
        client.query<{ run_id: string; title: string | null }>(
          'select run_id, title from harness_session_meta',
          [],
        ),
      ]);

      const titleByRunId = new Map<string, string>();
      for (const row of allMeta.rows) {
        if (row.title && !titleByRunId.has(row.run_id)) {
          titleByRunId.set(row.run_id, row.title);
        }
      }

      const bestBySession = new Map<string, SessionSearchResult>();
      for (const row of titleMatches.rows) {
        const existing = bestBySession.get(row.run_id);
        if (!existing || row.updated_at > existing.matchedAt) {
          bestBySession.set(row.run_id, {
            sessionId: row.run_id,
            title: row.title,
            snippet: buildSearchSnippet(row.title, queryLower),
            matchedAt: row.updated_at,
          });
        }
      }

      for (const row of msgMatches.rows) {
        const texts = extractSearchableTexts(row.event);
        const matchedText = texts.find(t => t.toLowerCase().includes(queryLower));
        if (!matchedText) continue;
        const existing = bestBySession.get(row.run_id);
        if (!existing || row.at > existing.matchedAt) {
          const title = titleByRunId.get(row.run_id);
          bestBySession.set(row.run_id, {
            sessionId: row.run_id,
            ...(title ? { title } : {}),
            snippet: buildSearchSnippet(matchedText, queryLower),
            matchedAt: row.at,
          });
        }
      }

      return [...bestBySession.values()]
        .sort((a, b) => b.matchedAt.localeCompare(a.matchedAt))
        .slice(0, cappedLimit);
    },

    async recordSessionUsage(sessionId: string, delta: SessionUsageDelta): Promise<SessionUsageRecord> {
      const now = nowIso();
      const inputTokens = safeNonNegativeInt(delta.inputTokens);
      const outputTokens = safeNonNegativeInt(delta.outputTokens);
      const cacheReadTokens = safeNonNegativeInt(delta.cacheReadTokens);
      const cacheCreationTokens = safeNonNegativeInt(delta.cacheCreationTokens);
      const model = delta.model?.trim() || undefined;
      const deltaUsd =
        typeof delta.estimatedUsd === 'number' && Number.isFinite(delta.estimatedUsd) && delta.estimatedUsd >= 0
          ? roundUsd(delta.estimatedUsd)
          : model
            ? estimateUsageCost(model, { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }).totalUsd
            : 0;

      await client.query(
        `insert into session_usage(
           session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, estimated_usd, updated_at
         )
         values(?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(session_id) do update set
           model = coalesce(excluded.model, session_usage.model),
           input_tokens = session_usage.input_tokens + excluded.input_tokens,
           output_tokens = session_usage.output_tokens + excluded.output_tokens,
           cache_read_tokens = session_usage.cache_read_tokens + excluded.cache_read_tokens,
           cache_creation_tokens = session_usage.cache_creation_tokens + excluded.cache_creation_tokens,
           estimated_usd = session_usage.estimated_usd + excluded.estimated_usd,
           updated_at = excluded.updated_at`,
        [sessionId, model ?? null, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, deltaUsd, now],
      );

      return (await store.getSessionUsage(sessionId))!;
    },

    async getSessionUsage(sessionId: string): Promise<SessionUsageRecord | undefined> {
      const { rows } = await client.query<{
        session_id: string;
        model: string | null;
        input_tokens: number | bigint;
        output_tokens: number | bigint;
        cache_read_tokens: number | bigint;
        cache_creation_tokens: number | bigint;
        estimated_usd: number;
        updated_at: string;
      }>(
        `select session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, estimated_usd, updated_at
         from session_usage where session_id = ? limit 1`,
        [sessionId],
      );
      const row = rows[0];
      if (!row) return undefined;
      return {
        sessionId: row.session_id,
        ...(row.model ? { model: row.model } : {}),
        inputTokens: Number(row.input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        cacheReadTokens: Number(row.cache_read_tokens ?? 0),
        cacheCreationTokens: Number(row.cache_creation_tokens ?? 0),
        estimatedUsd: roundUsd(Number(row.estimated_usd ?? 0)),
        updatedAt: row.updated_at,
      };
    },

    async getWorkspaceUsageSummary(): Promise<WorkspaceUsageSummary> {
      const { rows } = await client.query<{
        session_count: number | bigint;
        input_tokens: number | bigint | null;
        output_tokens: number | bigint | null;
        cache_read_tokens: number | bigint | null;
        cache_creation_tokens: number | bigint | null;
        estimated_usd: number | null;
      }>(
        `select
           count(*) as session_count,
           coalesce(sum(input_tokens), 0) as input_tokens,
           coalesce(sum(output_tokens), 0) as output_tokens,
           coalesce(sum(cache_read_tokens), 0) as cache_read_tokens,
           coalesce(sum(cache_creation_tokens), 0) as cache_creation_tokens,
           coalesce(sum(estimated_usd), 0) as estimated_usd
         from session_usage`,
        [],
      );
      const row = rows[0];
      const inputTokens = Number(row?.input_tokens ?? 0);
      const outputTokens = Number(row?.output_tokens ?? 0);
      const cacheReadTokens = Number(row?.cache_read_tokens ?? 0);
      const cacheCreationTokens = Number(row?.cache_creation_tokens ?? 0);
      return {
        sessionCount: Number(row?.session_count ?? 0),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        totalTokens: inputTokens + outputTokens,
        estimatedUsd: roundUsd(Number(row?.estimated_usd ?? 0)),
      };
    },

    async upsertSubagentRun(record: UpsertSubagentRunInput): Promise<PersistedSubagentRun> {
      const now = nowIso();
      const createdAt = record.createdAt || now;
      const updatedAt = record.updatedAt || now;
      const payloadJson =
        record.payloadJson !== undefined
          ? record.payloadJson
          : record.payload !== undefined
            ? JSON.stringify(record.payload)
            : null;
      await client.query(
        `insert into subagent_runs(
           id, session_id, parent_run_id, subagent_name, goal, status, worktree_path, child_session_id, payload_json, created_at, updated_at
         )
         values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do update set
           session_id = coalesce(excluded.session_id, subagent_runs.session_id),
           parent_run_id = coalesce(excluded.parent_run_id, subagent_runs.parent_run_id),
           subagent_name = excluded.subagent_name,
           goal = excluded.goal,
           status = excluded.status,
           worktree_path = coalesce(excluded.worktree_path, subagent_runs.worktree_path),
           child_session_id = coalesce(excluded.child_session_id, subagent_runs.child_session_id),
           payload_json = coalesce(excluded.payload_json, subagent_runs.payload_json),
           updated_at = excluded.updated_at`,
        [
          record.id,
          record.sessionId ?? null,
          record.parentRunId ?? null,
          record.subagentName,
          record.goal,
          record.status,
          record.worktreePath ?? null,
          record.childSessionId ?? null,
          payloadJson,
          createdAt,
          updatedAt,
        ],
      );
      return (await store.getSubagentRun(record.id))!;
    },

    async listSubagentRuns(sessionId?: string, limit = 100): Promise<PersistedSubagentRun[]> {
      type SubagentRow = {
        id: string;
        session_id: string | null;
        parent_run_id: string | null;
        subagent_name: string;
        goal: string;
        status: string;
        worktree_path: string | null;
        child_session_id: string | null;
        payload_json: string | null;
        created_at: string;
        updated_at: string;
      };
      const cappedLimit = Math.max(1, Math.min(Math.floor(limit), 500));
      const sql = sessionId
        ? `select id, session_id, parent_run_id, subagent_name, goal, status, worktree_path, child_session_id, payload_json, created_at, updated_at
           from subagent_runs
           where session_id = ? or (session_id is null and parent_run_id = ?)
           order by created_at desc, rowid desc
           limit ?`
        : `select id, session_id, parent_run_id, subagent_name, goal, status, worktree_path, child_session_id, payload_json, created_at, updated_at
           from subagent_runs
           order by created_at desc, rowid desc
           limit ?`;
      const params = sessionId ? [sessionId, sessionId, cappedLimit] : [cappedLimit];
      const { rows } = await client.query<SubagentRow>(sql, params);
      return rows.map(row => {
        let payload: unknown;
        if (row.payload_json) {
          try { payload = JSON.parse(row.payload_json); } catch { /* ignore invalid json */ }
        }
        return {
          id: row.id,
          ...(row.session_id ? { sessionId: row.session_id } : {}),
          ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
          subagentName: row.subagent_name,
          goal: row.goal,
          status: row.status,
          ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
          ...(row.child_session_id ? { childSessionId: row.child_session_id } : {}),
          ...(row.payload_json !== null ? { payloadJson: row.payload_json } : {}),
          ...(payload !== undefined ? { payload } : {}),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });
    },

    async getSubagentRun(id: string): Promise<PersistedSubagentRun | undefined> {
      const { rows } = await client.query<{
        id: string;
        session_id: string | null;
        parent_run_id: string | null;
        subagent_name: string;
        goal: string;
        status: string;
        worktree_path: string | null;
        child_session_id: string | null;
        payload_json: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `select id, session_id, parent_run_id, subagent_name, goal, status, worktree_path, child_session_id, payload_json, created_at, updated_at
         from subagent_runs where id = ? limit 1`,
        [id],
      );
      const row = rows[0];
      if (!row) return undefined;
      let payload: unknown;
      if (row.payload_json) {
        try { payload = JSON.parse(row.payload_json); } catch { /* ignore invalid json */ }
      }
      return {
        id: row.id,
        ...(row.session_id ? { sessionId: row.session_id } : {}),
        ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
        subagentName: row.subagent_name,
        goal: row.goal,
        status: row.status,
        ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
        ...(row.child_session_id ? { childSessionId: row.child_session_id } : {}),
        ...(row.payload_json !== null ? { payloadJson: row.payload_json } : {}),
        ...(payload !== undefined ? { payload } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },

    async saveCheckpoint(cp: FileCheckpoint): Promise<void> {
      const snapshotStatus: CheckpointSnapshotStatus =
        cp.snapshotStatus ?? (cp.existed ? (cp.previousContent !== undefined ? 'stored' : 'expired') : 'none');
      const previousBytes =
        snapshotStatus === 'stored' && cp.previousContent !== undefined
          ? (cp.previousBytes ?? Buffer.byteLength(cp.previousContent, 'utf8'))
          : 0;
      const previousContent =
        snapshotStatus === 'stored'
          ? (cp.previousContent ?? null)
          : snapshotStatus === 'none'
            ? null
            : EXPIRED_CHECKPOINT_CONTENT;
      await client.query(
        `insert into harness_checkpoints(id, receipt_id, path, existed, previous_content, snapshot_status, previous_bytes, after_hash, actor_id, session_id, git_branch, git_head, created_at)
         values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do update set
           receipt_id = excluded.receipt_id,
           previous_content = excluded.previous_content,
           snapshot_status = excluded.snapshot_status,
           previous_bytes = excluded.previous_bytes,
           after_hash = coalesce(excluded.after_hash, harness_checkpoints.after_hash),
           actor_id = coalesce(excluded.actor_id, harness_checkpoints.actor_id),
           session_id = coalesce(excluded.session_id, harness_checkpoints.session_id),
           git_branch = coalesce(excluded.git_branch, harness_checkpoints.git_branch),
           git_head = coalesce(excluded.git_head, harness_checkpoints.git_head)`,
        [
          cp.id,
          cp.receiptId ?? null,
          cp.path,
          cp.existed ? 1 : 0,
          previousContent,
          snapshotStatus,
          previousBytes,
          cp.afterHash ?? null,
          cp.actorId ?? null,
          cp.sessionId ?? null,
          cp.gitBranch ?? null,
          cp.gitHead ?? null,
          cp.createdAt,
        ],
      );
    },

    async updateCheckpointAfterHash(requestId: string, afterHash: string): Promise<void> {
      await client.query('update harness_checkpoints set after_hash = ? where id = ?', [afterHash, requestId]);
    },

    async deleteCheckpoint(requestId: string): Promise<void> {
      await client.query('delete from harness_checkpoints where id = ?', [requestId]);
    },

    async bindCheckpointReceipt(requestId: string, receiptId: string): Promise<void> {
      await client.query('update harness_checkpoints set receipt_id = ? where id = ?', [receiptId, requestId]);
    },

    async getCheckpoint(receiptOrRequestId: string): Promise<FileCheckpoint | undefined> {
      type CheckpointRow = {
        id: string;
        receipt_id: string | null;
        path: string;
        existed: number | bigint;
        previous_content: string | null;
        snapshot_status: string | null;
        previous_bytes: number | bigint | null;
        after_hash: string | null;
        actor_id: string | null;
        session_id: string | null;
        git_branch: string | null;
        git_head: string | null;
        created_at: string;
      };
      const { rows } = await client.query<CheckpointRow>(
        `select id, receipt_id, path, existed, previous_content, snapshot_status, previous_bytes, after_hash, actor_id, session_id, git_branch, git_head, created_at
         from harness_checkpoints where receipt_id = ? or id = ? limit 1`,
        [receiptOrRequestId, receiptOrRequestId],
      );
      const row = rows[0];
      if (!row) return undefined;
      const existed = Number(row.existed) === 1;
      const snapshotStatus = (row.snapshot_status as CheckpointSnapshotStatus | null) ?? (existed ? 'stored' : 'none');
      return {
        id: row.id,
        receiptId: row.receipt_id ?? undefined,
        path: row.path,
        existed,
        previousContent: row.previous_content ?? undefined,
        snapshotStatus,
        previousBytes: Number(row.previous_bytes ?? 0),
        afterHash: row.after_hash ?? undefined,
        actorId: row.actor_id ?? undefined,
        sessionId: row.session_id ?? undefined,
        gitBranch: row.git_branch ?? undefined,
        gitHead: row.git_head ?? undefined,
        createdAt: row.created_at,
      };
    },

    async listNewerCheckpointsForPath(path: string, afterCreatedAt: string, excludeId?: string): Promise<FileCheckpoint[]> {
      type CheckpointRow = {
        id: string;
        receipt_id: string | null;
        path: string;
        existed: number | bigint;
        previous_content: string | null;
        snapshot_status: string | null;
        previous_bytes: number | bigint | null;
        after_hash: string | null;
        actor_id: string | null;
        session_id: string | null;
        git_branch: string | null;
        git_head: string | null;
        created_at: string;
      };
      const { rows } = await client.query<CheckpointRow>(
        `select id, receipt_id, path, existed, previous_content, snapshot_status, previous_bytes, after_hash, actor_id, session_id, git_branch, git_head, created_at
         from harness_checkpoints
         where path = ?
           and id != ?
           and (
             created_at > ?
             or (
               created_at = ?
               and rowid > coalesce((select rowid from harness_checkpoints where id = ?), 0)
             )
           )
         order by created_at desc, rowid desc`,
        [path, excludeId ?? '', afterCreatedAt, afterCreatedAt, excludeId ?? ''],
      );
      return rows.map(row => {
        const existed = Number(row.existed) === 1;
        return {
          id: row.id,
          receiptId: row.receipt_id ?? undefined,
          path: row.path,
          existed,
          previousContent: row.previous_content ?? undefined,
          snapshotStatus: (row.snapshot_status as CheckpointSnapshotStatus | null) ?? (existed ? 'stored' : 'none'),
          previousBytes: Number(row.previous_bytes ?? 0),
          afterHash: row.after_hash ?? undefined,
          actorId: row.actor_id ?? undefined,
          sessionId: row.session_id ?? undefined,
          gitBranch: row.git_branch ?? undefined,
          gitHead: row.git_head ?? undefined,
          createdAt: row.created_at,
        };
      });
    },

    async listCheckpointsBySession(sessionId: string): Promise<FileCheckpoint[]> {
      type CheckpointRow = {
        id: string;
        receipt_id: string | null;
        path: string;
        existed: number | bigint;
        previous_content: string | null;
        snapshot_status: string | null;
        previous_bytes: number | bigint | null;
        after_hash: string | null;
        actor_id: string | null;
        session_id: string | null;
        git_branch: string | null;
        git_head: string | null;
        created_at: string;
      };
      const { rows } = await client.query<CheckpointRow>(
        `select id, receipt_id, path, existed, previous_content, snapshot_status, previous_bytes, after_hash, actor_id, session_id, git_branch, git_head, created_at
         from harness_checkpoints
         where session_id = ?
         order by created_at desc, rowid desc`,
        [sessionId],
      );
      return rows.map(row => {
        const existed = Number(row.existed) === 1;
        return {
          id: row.id,
          receiptId: row.receipt_id ?? undefined,
          path: row.path,
          existed,
          previousContent: row.previous_content ?? undefined,
          snapshotStatus: (row.snapshot_status as CheckpointSnapshotStatus | null) ?? (existed ? 'stored' : 'none'),
          previousBytes: Number(row.previous_bytes ?? 0),
          afterHash: row.after_hash ?? undefined,
          actorId: row.actor_id ?? undefined,
          sessionId: row.session_id ?? undefined,
          gitBranch: row.git_branch ?? undefined,
          gitHead: row.git_head ?? undefined,
          createdAt: row.created_at,
        };
      });
    },

    async listCheckpoints(options?: { path?: string; sessionId?: string; actorId?: string; limit?: number }): Promise<Array<Omit<FileCheckpoint, 'previousContent'>>> {
      type MetaRow = {
        id: string;
        receipt_id: string | null;
        path: string;
        existed: number | bigint;
        snapshot_status: string | null;
        previous_bytes: number | bigint | null;
        after_hash: string | null;
        actor_id: string | null;
        session_id: string | null;
        git_branch: string | null;
        git_head: string | null;
        created_at: string;
      };
      const where: string[] = [];
      const params: unknown[] = [];
      if (options?.path) {
        where.push('path = ?');
        params.push(options.path);
      }
      if (options?.sessionId) {
        where.push('session_id = ?');
        params.push(options.sessionId);
      }
      if (options?.actorId) {
        where.push('actor_id = ?');
        params.push(options.actorId);
      }
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 100));
      params.push(limit);
      const sql = `select id, receipt_id, path, existed, snapshot_status, previous_bytes, after_hash, actor_id, session_id, git_branch, git_head, created_at
        from harness_checkpoints${where.length ? ` where ${where.join(' and ')}` : ''}
        order by created_at desc, rowid desc
        limit ?`;
      const { rows } = await client.query<MetaRow>(sql, params);
      return rows.map(row => {
        const existed = Number(row.existed) === 1;
        return {
          id: row.id,
          receiptId: row.receipt_id ?? undefined,
          path: row.path,
          existed,
          snapshotStatus: (row.snapshot_status as CheckpointSnapshotStatus | null) ?? (existed ? 'stored' : 'none'),
          previousBytes: Number(row.previous_bytes ?? 0),
          afterHash: row.after_hash ?? undefined,
          actorId: row.actor_id ?? undefined,
          sessionId: row.session_id ?? undefined,
          gitBranch: row.git_branch ?? undefined,
          gitHead: row.git_head ?? undefined,
          createdAt: row.created_at,
        };
      });
    },

    async getCheckpointStoredBytes(): Promise<number> {
      const { rows } = await client.query<{ total: number | bigint | null }>(
        "select coalesce(sum(previous_bytes), 0) as total from harness_checkpoints where snapshot_status = 'stored'",
        [],
      );
      return Number(rows[0]?.total ?? 0);
    },

    async pruneCheckpointsToBudget(maxTotalBytes: number, excludeId?: string): Promise<string[]> {
      const cap = Math.max(0, Math.floor(maxTotalBytes));
      let total = await store.getCheckpointStoredBytes!();
      if (total <= cap) return [];

      const { rows } = await client.query<{ id: string; previous_bytes: number | bigint }>(
        `select id, previous_bytes
         from harness_checkpoints
         where snapshot_status = 'stored' and id != ?
         order by created_at asc, rowid asc`,
        [excludeId ?? ''],
      );

      const toExpire: string[] = [];
      for (const row of rows) {
        if (total <= cap) break;
        const bytes = Number(row.previous_bytes ?? 0);
        toExpire.push(row.id);
        total = Math.max(0, total - bytes);
      }

      if (toExpire.length === 0) return [];

      const CHUNK = 200;
      for (let i = 0; i < toExpire.length; i += CHUNK) {
        const slice = toExpire.slice(i, i + CHUNK);
        const placeholders = slice.map(() => '?').join(', ');
        await client.query(
          `update harness_checkpoints
           set previous_content = ?, previous_bytes = 0, snapshot_status = 'expired'
           where id in (${placeholders})`,
          [EXPIRED_CHECKPOINT_CONTENT, ...slice],
        );
      }

      try {
        await client.query('pragma incremental_vacuum(256)', []);
      } catch { /* ignore */ }

      return toExpire;
    },

    async markCheckpointReversed(receiptOrRequestId: string): Promise<string | undefined> {
      const { rows } = await client.query<{ id: string }>(
        'select id from harness_checkpoints where receipt_id = ? or id = ? limit 1',
        [receiptOrRequestId, receiptOrRequestId],
      );
      const id = rows[0]?.id;
      if (!id) return undefined;
      await client.query(
        `update harness_checkpoints
         set previous_content = ?, previous_bytes = 0, snapshot_status = 'reversed'
         where id = ?`,
        [EXPIRED_CHECKPOINT_CONTENT, id],
      );
      try {
        await client.query('pragma incremental_vacuum(64)', []);
      } catch { /* ignore */ }
      return id;
    },

    async saveView(view: AgentGeneratedView): Promise<void> {
      await client.query(
        `insert into harness_views(id, session_id, payload, created_at)
         values(?, ?, ?, ?)
         on conflict(id) do update set
           session_id = excluded.session_id,
           payload = excluded.payload,
           created_at = excluded.created_at`,
        [view.id, view.sessionId ?? null, JSON.stringify(view), view.createdAt || nowIso()],
      );
    },

    async listViews(sessionId?: string): Promise<AgentGeneratedView[]> {
      const sql = sessionId
        ? 'select payload from harness_views where session_id = ? or session_id is null order by created_at asc, rowid asc'
        : 'select payload from harness_views order by created_at asc, rowid asc';
      const { rows } = await client.query<{ payload: string }>(sql, sessionId ? [sessionId] : []);
      const out: AgentGeneratedView[] = [];
      for (const row of rows) {
        try {
          out.push(JSON.parse(row.payload) as AgentGeneratedView);
        } catch { /* ignore malformed row */ }
      }
      return out;
    },

    async deleteView(viewId: string): Promise<boolean> {
      const { rows } = await client.query<{ id: string }>('select id from harness_views where id = ? limit 1', [viewId]);
      if (rows.length === 0) return false;
      await client.query('delete from harness_views where id = ?', [viewId]);
      return true;
    },

    async deleteViewsBySession(sessionId: string): Promise<void> {
      await client.query('delete from harness_views where session_id = ?', [sessionId]);
    },

    close(): void {
      if (sharedDb) {
        try { sharedDb.close(); } catch { /* ignore */ }
        sharedDb = undefined;
      }
      handle.close();
    },
  };

  return store;
}
