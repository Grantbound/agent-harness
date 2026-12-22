import './sqlite-warning.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  GRANTBOUND_SQLITE_SCHEMA,
  PersistentReceiptSink,
  SqliteGrantboundPersistence,
  openNodeSqlite,
  subject as makeSubject,
  type Grantbound,
  type GrantboundPersistence,
  type ReceiptSink,
  type SqlClient,
} from '@grantbound/core';
import { EXPIRED_CHECKPOINT_CONTENT, type CheckpointSnapshotStatus, type FileCheckpoint } from './checkpoints.js';
import type { ApprovalMode } from './grants.js';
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

export interface GrantboundStore {
  readonly client: SqlClient;
  readonly persistence: GrantboundPersistence;
  readonly receiptSink: ReceiptSink;
  readonly ready: Promise<void>;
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
    try { handle.exec('PRAGMA auto_vacuum = INCREMENTAL;'); } catch { /* ignore */ }
  }
  handle.exec(GRANTBOUND_SQLITE_SCHEMA);
  handle.exec(APP_SCHEMA);
  try {
    handle.exec('create index if not exists harness_sessions_at_idx on harness_sessions(subject, run_id, at);');
  } catch { /* ignore */ }
  // Idempotently ensure v0.4/v0.5 columns exist on pre-existing DBs synchronously (fresh DBs already have the full schema)
  if (dbExisted) {
    for (const ddl of [
      'alter table gb_receipts add column on_behalf_of text',
      'alter table gb_receipts add column delegation_chain text',
      'alter table gb_receipts add column approved_by text',
      'alter table gb_receipts add column provenance text',
      'alter table gb_receipts add column reversible_by text',
      'alter table gb_receipts add column reversed_at text',
      'alter table gb_receipts add column seq integer',
      'alter table gb_receipts add column prev_hash text',
      'alter table gb_receipts add column event_hash text',
      'alter table gb_receipts add column signature text',
      'alter table gb_receipts add column scrubbed integer not null default 0',
      'alter table gb_resources add column description text',
      'alter table gb_resources add column provenance_tags text',
      'alter table gb_delegation_grants add column parent_grant_id text',
      'alter table gb_delegation_grants add column max_depth integer not null default 0',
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
  try { handle.exec('create index if not exists harness_views_session on harness_views(session_id, created_at);'); } catch { /* ignore */ }
  const client = handle.client;
  const persistence = new SqliteGrantboundPersistence(client);
  const sink = new PersistentReceiptSink(persistence, { maxMirrorEntries: MAX_RECEIPT_MIRROR, hashChain: true });
  const ready = sink.hydrate().catch(() => {});
  let attachedCup: Grantbound | undefined;
  let cachedConfirmationKey: string | undefined;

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
      const prev = (await readMemoryRow(subject, 'progress')) ?? '';
      const next = `${prev.trim()}\n\n${text.trim()}\n`.replace(/^\n+/, '');
      await upsertMemoryRow(subject, 'progress', next);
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
      await client.query(
        `insert into harness_sessions(subject, run_id, seq, event, at)
         values(?, ?, coalesce((select max(seq) from harness_sessions where subject = ? and run_id = ?), 0) + 1, ?, ?)`,
        [subject, runId, subject, runId, JSON.stringify(event), at],
      );
      // Auto-populate session title from first user prompt if none set
      const ev = event as { kind?: string; text?: string } | null;
      const autoTitle = ev?.kind === 'user' && typeof ev.text === 'string' && ev.text.trim()
        ? ev.text.trim().replace(/\s+/g, ' ').slice(0, 72)
        : null;
      await client.query(
        `insert into harness_session_meta(subject, run_id, title, approval_mode, created_at, updated_at)
         values(?, ?, ?, null, ?, ?)
         on conflict(subject, run_id) do update set
           title = coalesce(harness_session_meta.title, excluded.title),
           updated_at = excluded.updated_at`,
        [subject, runId, autoTitle, at, at],
      );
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
      const existingEvents = await store.readSessionRaw(owner, runId);
      const existingMeta = await store.getSessionMeta(owner, runId);
      await client.query('delete from harness_sessions where subject = ? and run_id = ?', [owner, runId]);
      await client.query('delete from harness_session_meta where subject = ? and run_id = ?', [owner, runId]);
      await client.query('delete from harness_views where session_id = ?', [runId]);
      return existingEvents.length > 0 || Boolean(existingMeta);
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

      // Fill missing title/preview for legacy sessions that predate harness_session_meta
      const summaries = [...byKey.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
      for (const summary of summaries) {
        if (!summary.title && summary.eventCount > 0) {
          const { rows } = await client.query<{ event: string }>(
            'select event from harness_sessions where subject = ? and run_id = ? order by seq asc limit 5',
            [summary.subject, summary.runId],
          );
          for (const r of rows) {
            try {
              const parsed = JSON.parse(r.event) as { kind?: string; text?: string };
              if (parsed.kind === 'user' && parsed.text) {
                summary.title = parsed.text.trim().replace(/\s+/g, ' ').slice(0, 72);
                summary.preview = summary.title;
                break;
              }
            } catch { /* ignore */ }
          }
        } else if (summary.title) {
          summary.preview = summary.title;
        }
      }
      return summaries;
    },

    async forkSession(owner: string, sourceRunId: string, newRunId: string): Promise<number> {
      const events = await store.readSessionRaw(owner, sourceRunId);
      const sourceMeta = await store.getSessionMeta(owner, sourceRunId);
      if (sourceMeta) {
        await store.upsertSessionMeta(owner, newRunId, {
          title: sourceMeta.title ? `${sourceMeta.title} (Fork)` : undefined,
          approvalMode: sourceMeta.approvalMode,
          provenance: sourceMeta.provenance,
        });
      }
      for (const ev of events) {
        await store.appendSessionEvent(owner, newRunId, ev);
      }
      return events.length;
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
         where path = ? and created_at >= ? and id != ?
         order by created_at desc`,
        [path, afterCreatedAt, excludeId ?? ''],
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
      handle.close();
    },
  };

  return store;
}
