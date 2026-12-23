import './sqlite-warning.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  defineCapability,
  type Capability,
  type ExecutionContext,
  type Grantbound,
} from '@grantbound/core';
import { HARNESS_DIR } from './constants.js';

export type SwarmTaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

const VALID_TASK_STATUSES = new Set<SwarmTaskStatus>(['pending', 'in_progress', 'done', 'blocked']);

export const SWARM_CAPABILITIES = [
  'harness.swarm.post',
  'harness.swarm.read',
  'harness.swarm.task_upsert',
  'harness.swarm.task_list',
] as const;

export interface SwarmMessage {
  seq: number;
  channel: string;
  sender: string;
  text: string;
  mentions: string[];
  provenance?: string[];
  createdAt: string;
}

export interface PostSwarmMessageOptions {
  channel?: string;
  sender: string;
  text: string;
  mentions?: string[];
  provenance?: string[];
}

export interface ReadSwarmMessagesOptions {
  since?: number;
  channel?: string;
  limit?: number;
  mentionFor?: string;
}

export interface SwarmTask {
  id: string;
  channel: string;
  title: string;
  description: string;
  status: SwarmTaskStatus;
  owner: string | null;
  createdBy: string | null;
  provenance?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateSwarmTaskOptions {
  id?: string;
  channel?: string;
  title: string;
  description?: string;
  status?: SwarmTaskStatus;
  owner?: string | null;
  createdBy?: string | null;
  provenance?: string[];
}

export interface UpdateSwarmTaskPatch {
  title?: string;
  description?: string;
  status?: SwarmTaskStatus;
  owner?: string | null;
  channel?: string;
  provenance?: string[];
}

export interface SwarmBoardOptions {
  dbPath?: string;
  workspaceRoot?: string;
  defaultChannel?: string;
}

const SWARM_BOARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS swarm_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL DEFAULT 'default',
  sender TEXT NOT NULL,
  text TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  provenance_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS swarm_messages_channel_seq ON swarm_messages(channel, seq);

CREATE TABLE IF NOT EXISTS swarm_tasks (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  owner TEXT,
  created_by TEXT,
  provenance_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS swarm_tasks_channel_status ON swarm_tasks(channel, status);
`;

const MENTION_PATTERN = /(?:^|[\s([{"',;])@([a-zA-Z0-9][a-zA-Z0-9_.:-]*[a-zA-Z0-9_-]|[a-zA-Z0-9])/g;

function normalizeMention(raw: string): string {
  return raw.trim().replace(/^@+/, '');
}

/** Extract unique `@name` / `@all` mentions from message text and merge with any explicit mentions. */
export function extractMentions(text: string, explicit?: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (candidate: string) => {
    const clean = normalizeMention(candidate);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    result.push(clean);
  };

  if (text) {
    MENTION_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MENTION_PATTERN.exec(text)) !== null) {
      if (match[1]) add(match[1]);
    }
  }
  if (explicit) {
    for (const item of explicit) {
      if (typeof item === 'string') add(item);
    }
  }
  return result;
}

function normalizeProvenance(raw?: readonly string[]): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  for (const tag of raw) {
    if (typeof tag === 'string' && tag.trim()) seen.add(tag.trim());
  }
  return [...seen];
}

function parseProvenanceJson(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return normalizeProvenance(parsed.filter((v): v is string => typeof v === 'string'));
    }
  } catch { /* ignore */ }
  return [];
}

function assertTaskStatus(status: string): SwarmTaskStatus {
  if (!VALID_TASK_STATUSES.has(status as SwarmTaskStatus)) {
    throw new Error(`SWARM_INVALID_TASK_STATUS: "${status}" (expected pending, in_progress, done, or blocked)`);
  }
  return status as SwarmTaskStatus;
}

interface MessageRow {
  seq: number | bigint;
  channel: string;
  sender: string;
  text: string;
  mentions: string;
  provenance_json?: string | null;
  created_at: string;
}

interface TaskRow {
  id: string;
  channel: string;
  title: string;
  description: string;
  status: string;
  owner: string | null;
  created_by: string | null;
  provenance_json?: string | null;
  created_at: string;
  updated_at: string;
}

function rowToMessage(row: MessageRow): SwarmMessage {
  let mentions: string[] = [];
  try {
    const parsed = JSON.parse(row.mentions) as unknown;
    if (Array.isArray(parsed)) {
      mentions = parsed.filter((v): v is string => typeof v === 'string');
    }
  } catch {
    mentions = [];
  }
  const provenance = parseProvenanceJson(row.provenance_json);
  return {
    seq: Number(row.seq),
    channel: row.channel,
    sender: row.sender,
    text: row.text,
    mentions,
    ...(provenance.length > 0 ? { provenance } : {}),
    createdAt: row.created_at,
  };
}

function rowToTask(row: TaskRow): SwarmTask {
  const provenance = parseProvenanceJson(row.provenance_json);
  return {
    id: row.id,
    channel: row.channel,
    title: row.title,
    description: row.description,
    status: VALID_TASK_STATUSES.has(row.status as SwarmTaskStatus) ? (row.status as SwarmTaskStatus) : 'pending',
    owner: row.owner ?? null,
    createdBy: row.created_by ?? null,
    ...(provenance.length > 0 ? { provenance } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * SQLite-backed peer-to-peer multi-agent message board and shared task list,
 * scoped per workspace or run.
 */
export class SwarmBoard {
  private readonly db: DatabaseSync;
  private readonly defaultChannel: string;
  private closed = false;

  constructor(dbPathOrOptions: string | SwarmBoardOptions = ':memory:') {
    const opts: SwarmBoardOptions =
      typeof dbPathOrOptions === 'string' ? { dbPath: dbPathOrOptions } : dbPathOrOptions;

    this.defaultChannel = opts.defaultChannel?.trim() || 'default';
    const location =
      opts.dbPath
      ?? (opts.workspaceRoot ? join(opts.workspaceRoot, HARNESS_DIR, 'swarm.db') : ':memory:');

    if (location !== ':memory:') {
      mkdirSync(dirname(location), { recursive: true });
    }
    this.db = new DatabaseSync(location);
    if (location !== ':memory:') {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      } catch {
        /* ignore on restricted filesystems */
      }
    }
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
    } catch {
      /* ignore */
    }
    this.db.exec(SWARM_BOARD_SCHEMA);
    // Safe additive schema migrations for pre-existing swarm.db files
    for (const stmt of [
      "ALTER TABLE swarm_messages ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE swarm_tasks ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '[]'",
    ]) {
      try {
        this.db.exec(stmt);
      } catch {
        /* column already exists */
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('SWARM_BOARD_CLOSED');
    }
  }

  postMessage(opts: PostSwarmMessageOptions): SwarmMessage {
    this.assertOpen();
    const sender = opts.sender?.trim();
    if (!sender) throw new Error('SWARM_SENDER_REQUIRED');
    const text = typeof opts.text === 'string' ? opts.text : '';
    if (!text.trim()) throw new Error('SWARM_TEXT_REQUIRED');
    const channel = opts.channel?.trim() || this.defaultChannel;
    const mentions = extractMentions(text, opts.mentions);
    const provenance = normalizeProvenance(opts.provenance);
    const createdAt = new Date().toISOString();

    const stmt = this.db.prepare(
      'INSERT INTO swarm_messages (channel, sender, text, mentions, provenance_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const info = stmt.run(channel, sender, text, JSON.stringify(mentions), JSON.stringify(provenance), createdAt);
    return {
      seq: Number(info.lastInsertRowid),
      channel,
      sender,
      text,
      mentions,
      ...(provenance.length > 0 ? { provenance } : {}),
      createdAt,
    };
  }

  readMessages(opts: ReadSwarmMessagesOptions = {}): SwarmMessage[] {
    this.assertOpen();
    const since =
      typeof opts.since === 'number' && Number.isFinite(opts.since) && opts.since > 0
        ? Math.floor(opts.since)
        : 0;
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 500);
    const channel = opts.channel?.trim();
    const mentionFor = opts.mentionFor ? normalizeMention(opts.mentionFor) : undefined;

    const clauses: string[] = ['seq > ?'];
    const params: Array<string | number> = [since];
    if (channel) {
      clauses.push('channel = ?');
      params.push(channel);
    }

    if (!mentionFor) {
      const sql = `SELECT seq, channel, sender, text, mentions, provenance_json, created_at FROM swarm_messages WHERE ${clauses.join(' AND ')} ORDER BY seq ASC LIMIT ?`;
      const rows = this.db.prepare(sql).all(...params, limit) as unknown as MessageRow[];
      return rows.map(rowToMessage);
    }

    // Filter mentionFor in JS to preserve exact token matching against the JSON array (and match `@all`)
    const sql = `SELECT seq, channel, sender, text, mentions, provenance_json, created_at FROM swarm_messages WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as MessageRow[];
    const matched: SwarmMessage[] = [];
    const targetLower = mentionFor.toLowerCase();
    for (const row of rows) {
      const msg = rowToMessage(row);
      const isMatch = msg.mentions.some(m => {
        const lower = m.toLowerCase();
        return lower === targetLower || lower === 'all';
      });
      if (isMatch) {
        matched.push(msg);
        if (matched.length >= limit) break;
      }
    }
    return matched;
  }

  createTask(opts: CreateSwarmTaskOptions): SwarmTask {
    this.assertOpen();
    const title = opts.title?.trim();
    if (!title) throw new Error('SWARM_TASK_TITLE_REQUIRED');
    const status = assertTaskStatus(opts.status ?? 'pending');
    const id = opts.id?.trim() || randomUUID();
    const channel = opts.channel?.trim() || this.defaultChannel;
    const description = typeof opts.description === 'string' ? opts.description : '';
    const owner = opts.owner ? opts.owner.trim() || null : null;
    const createdBy = opts.createdBy ? opts.createdBy.trim() || null : null;
    const provenance = normalizeProvenance(opts.provenance);
    const now = new Date().toISOString();

    this.db
      .prepare(
        'INSERT INTO swarm_tasks (id, channel, title, description, status, owner, created_by, provenance_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, channel, title, description, status, owner, createdBy, JSON.stringify(provenance), now, now);

    return {
      id,
      channel,
      title,
      description,
      status,
      owner,
      createdBy,
      ...(provenance.length > 0 ? { provenance } : {}),
      createdAt: now,
      updatedAt: now,
    };
  }

  getTask(id: string): SwarmTask | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(
        'SELECT id, channel, title, description, status, owner, created_by, provenance_json, created_at, updated_at FROM swarm_tasks WHERE id = ?',
      )
      .get(id) as unknown as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  updateTask(id: string, patch: UpdateSwarmTaskPatch): SwarmTask | undefined {
    this.assertOpen();
    const existing = this.getTask(id);
    if (!existing) return undefined;

    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!nextTitle) throw new Error('SWARM_TASK_TITLE_REQUIRED');
    const nextDescription = patch.description !== undefined ? patch.description : existing.description;
    const nextStatus = patch.status !== undefined ? assertTaskStatus(patch.status) : existing.status;
    const nextOwner =
      patch.owner !== undefined ? (patch.owner === null ? null : patch.owner.trim() || null) : existing.owner;
    const nextChannel = patch.channel !== undefined ? patch.channel.trim() || existing.channel : existing.channel;
    const mergedProvenance = normalizeProvenance([...(existing.provenance ?? []), ...(patch.provenance ?? [])]);
    const updatedAt = new Date().toISOString();

    this.db
      .prepare(
        'UPDATE swarm_tasks SET channel = ?, title = ?, description = ?, status = ?, owner = ?, provenance_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(nextChannel, nextTitle, nextDescription, nextStatus, nextOwner, JSON.stringify(mergedProvenance), updatedAt, id);

    return {
      ...existing,
      channel: nextChannel,
      title: nextTitle,
      description: nextDescription,
      status: nextStatus,
      owner: nextOwner,
      ...(mergedProvenance.length > 0 ? { provenance: mergedProvenance } : {}),
      updatedAt,
    };
  }

  upsertTask(opts: CreateSwarmTaskOptions): SwarmTask {
    this.assertOpen();
    if (opts.id) {
      const existing = this.getTask(opts.id);
      if (existing) {
        return this.updateTask(opts.id, {
          title: opts.title,
          description: opts.description,
          status: opts.status,
          owner: opts.owner,
          channel: opts.channel,
          provenance: opts.provenance,
        })!;
      }
    }
    return this.createTask(opts);
  }

  listTasks(channel?: string, status?: SwarmTaskStatus): SwarmTask[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: string[] = [];
    if (channel?.trim()) {
      clauses.push('channel = ?');
      params.push(channel.trim());
    }
    if (status !== undefined) {
      clauses.push('status = ?');
      params.push(assertTaskStatus(status));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT id, channel, title, description, status, owner, created_by, provenance_json, created_at, updated_at FROM swarm_tasks ${where} ORDER BY created_at ASC, id ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as TaskRow[];
    return rows.map(rowToTask);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function optionalStr(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

/**
 * Register the four Grantbound swarm board capabilities (`harness.swarm.post`, `harness.swarm.read`,
 * `harness.swarm.task_upsert`, `harness.swarm.task_list`) on `cup`.
 */
export function registerSwarmBoardCapabilities(
  cup: Grantbound,
  board: SwarmBoard,
  defaultSender = 'agent:coder',
): Capability[] {
  const capabilities: Capability[] = [
    defineCapability({
      id: 'harness.swarm.post',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      risk: 'medium',
      sideEffects: ['swarm_board_write'],
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'reversible',
      description: 'Post a message to the shared multi-agent swarm board. Automatically extracts @name and @all mentions.',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Swarm Post', group: 'swarm', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'Message content to post on the board.' },
          channel: { type: 'string', description: 'Optional swarm channel name (defaults to "default").' },
          mentions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional explicit agent mentions to include alongside auto-extracted @mentions.',
          },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const text = typeof rec.text === 'string' ? rec.text : '';
        // Derive sender strictly from authenticated Grantbound actorId — never trust caller input.sender spoofing
        const sender = context.actorId?.trim() || defaultSender;
        const channel = optionalStr(rec, 'channel');
        const mentions = Array.isArray(rec.mentions)
          ? rec.mentions.filter((v): v is string => typeof v === 'string')
          : undefined;
        const provenance = normalizeProvenance(context.provenance);
        return board.postMessage({ channel, sender, text, mentions, provenance });
      },
    }),

    defineCapability({
      id: 'harness.swarm.read',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      risk: 'low',
      sideEffects: [],
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'reversible',
      description: 'Read messages from the shared multi-agent swarm board ordered oldest-first after `since`.',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Swarm Read', group: 'swarm', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          since: { type: 'number', description: 'Return only messages with seq strictly greater than this number.' },
          channel: { type: 'string', description: 'Optional swarm channel filter.' },
          limit: { type: 'number', description: 'Maximum number of messages to return (default 50, max 500).' },
          mentionFor: { type: 'string', description: 'Only return messages mentioning this agent name (or @all).' },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const since = typeof rec.since === 'number' && Number.isFinite(rec.since) ? rec.since : undefined;
        const limit = typeof rec.limit === 'number' && Number.isFinite(rec.limit) ? rec.limit : undefined;
        const channel = optionalStr(rec, 'channel');
        const mentionFor = optionalStr(rec, 'mentionFor');
        const messages = board.readMessages({ since, channel, limit, mentionFor });
        const latestSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : (since ?? 0);
        const provenance = normalizeProvenance(messages.flatMap(m => m.provenance ?? []));
        return { messages, latestSeq, ...(provenance.length > 0 ? { provenance } : {}) };
      },
    }),

    defineCapability({
      id: 'harness.swarm.task_upsert',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      risk: 'medium',
      sideEffects: ['swarm_board_write'],
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'reversible',
      description: 'Create or update a shared task on the multi-agent swarm board.',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Swarm Upsert Task', group: 'swarm', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Existing task ID to update, or custom ID for a new task.' },
          title: { type: 'string', description: 'Task title (required when creating a new task).' },
          description: { type: 'string', description: 'Task details or acceptance criteria.' },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done', 'blocked'],
            description: 'Task status.',
          },
          owner: { type: 'string', description: 'Assigned agent name (pass empty string to unassign).' },
          channel: { type: 'string', description: 'Optional swarm channel name.' },
        },
      },
      handler: async (input: unknown, context: ExecutionContext) => {
        const rec = asRecord(input);
        const id = optionalStr(rec, 'id');
        const channel = optionalStr(rec, 'channel');
        const title = typeof rec.title === 'string' ? rec.title : undefined;
        const description = typeof rec.description === 'string' ? rec.description : undefined;
        const status = typeof rec.status === 'string' ? assertTaskStatus(rec.status) : undefined;
        const owner =
          rec.owner === null
            ? null
            : typeof rec.owner === 'string'
              ? rec.owner.trim() || null
              : undefined;
        const provenance = normalizeProvenance(context.provenance);

        if (id) {
          const existing = board.getTask(id);
          if (existing) {
            const updated = board.updateTask(id, { title, description, status, owner, channel, provenance })!;
            return { task: updated, created: false };
          }
        }
        const created = board.createTask({
          id,
          channel,
          title: title ?? '',
          description,
          status,
          owner: owner ?? null,
          createdBy: context.actorId?.trim() || defaultSender,
          provenance,
        });
        return { task: created, created: true };
      },
    }),

    defineCapability({
      id: 'harness.swarm.task_list',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      risk: 'low',
      sideEffects: [],
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'reversible',
      description: 'List shared tasks on the multi-agent swarm board.',
      schema: { type: 'object' },
      outputSchema: { type: 'object' },
      uiHints: { label: 'Swarm List Tasks', group: 'swarm', previewFormat: 'json' },
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Optional swarm channel filter.' },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done', 'blocked'],
            description: 'Optional status filter.',
          },
        },
      },
      handler: async (input: unknown) => {
        const rec = asRecord(input);
        const channel = optionalStr(rec, 'channel');
        const status = typeof rec.status === 'string' ? assertTaskStatus(rec.status) : undefined;
        const tasks = board.listTasks(channel, status);
        const provenance = normalizeProvenance(tasks.flatMap(t => t.provenance ?? []));
        return { tasks, ...(provenance.length > 0 ? { provenance } : {}) };
      },
    }),
  ];

  for (const cap of capabilities) {
    cup.register(cap);
  }
  return capabilities;
}
