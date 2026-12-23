import './sqlite-warning.js';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  defineCapability,
  type Capability,
  type ExecutionContext,
  type Grantbound,
} from '@grantbound/core';

// ---------------------------------------------------------------------------
// Zero-dependency 5-field Cron Parser & IANA Timezone Next-Fire Calculator
// ---------------------------------------------------------------------------

export interface ParsedCronExpression {
  raw: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  dayOfMonthWildcard: boolean;
  dayOfWeekWildcard: boolean;
}

const MONTH_ALIASES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const WEEKDAY_SHORT_TO_DOW: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseCronTokenValue(
  rawToken: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  allowSevenAsZero = false,
): number {
  const clean = rawToken.trim().toLowerCase();
  if (!clean) throw new Error(`CRON_INVALID_VALUE: empty token`);
  if (aliases && clean in aliases) {
    return aliases[clean]!;
  }
  if (!/^\d+$/.test(clean)) {
    throw new Error(`CRON_INVALID_VALUE: "${rawToken}"`);
  }
  let num = Number(clean);
  if (allowSevenAsZero && num === 7) num = 0;
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`CRON_OUT_OF_RANGE: "${rawToken}" (expected ${min}-${max})`);
  }
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  allowSevenAsZero = false,
): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed || trimmed.includes('?')) {
    throw new Error(`CRON_UNSUPPORTED_FIELD: "${field}"`);
  }
  const values = new Set<number>();
  const isWildcard = trimmed === '*';

  const parts = trimmed.split(',');
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) throw new Error(`CRON_INVALID_LIST_SEGMENT: "${field}"`);

    const stepSplit = seg.split('/');
    if (stepSplit.length > 2) {
      throw new Error(`CRON_INVALID_STEP: "${seg}"`);
    }
    const rangePart = stepSplit[0]!;
    const stepStr = stepSplit[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`CRON_INVALID_STEP: "${seg}"`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`CRON_INVALID_STEP: "${seg}" (step must be >= 1)`);
      }
    }

    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) {
        values.add(v);
      }
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) {
        throw new Error(`CRON_INVALID_RANGE: "${seg}"`);
      }
      const start = parseCronTokenValue(bounds[0]!, min, max, aliases, allowSevenAsZero);
      let end = parseCronTokenValue(bounds[1]!, min, max, aliases, false);
      if (allowSevenAsZero && bounds[1]!.trim() === '7') {
        end = 7;
      }
      if (end < start) {
        throw new Error(`CRON_INVALID_RANGE: "${seg}" (end < start)`);
      }
      for (let v = start; v <= end; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
    } else {
      const start = parseCronTokenValue(rangePart, min, max, aliases, allowSevenAsZero);
      if (stepStr !== undefined) {
        for (let v = start; v <= max; v += step) {
          values.add(v);
        }
      } else {
        values.add(start);
      }
    }
  }

  if (values.size === 0) {
    throw new Error(`CRON_EMPTY_FIELD: "${field}"`);
  }
  return { values, wildcard: isWildcard };
}

/** Parse a standard 5-field cron expression: `minute hour day-of-month month day-of-week`. */
export function parseCronExpression(expr: string): ParsedCronExpression {
  const cleaned = expr.trim().replace(/\s+/g, ' ');
  const parts = cleaned.split(' ');
  if (parts.length !== 5) {
    throw new Error(`CRON_INVALID_EXPRESSION: expected 5 fields, got ${parts.length} in "${expr}"`);
  }
  const minute = parseCronField(parts[0]!, 0, 59);
  const hour = parseCronField(parts[1]!, 0, 23);
  const dom = parseCronField(parts[2]!, 1, 31);
  const month = parseCronField(parts[3]!, 1, 12, MONTH_ALIASES);
  const dow = parseCronField(parts[4]!, 0, 6, DOW_ALIASES, true);

  return {
    raw: cleaned,
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    dayOfMonthWildcard: dom.wildcard,
    dayOfWeekWildcard: dow.wildcard,
  };
}

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (formatterCache.size > 128) formatterCache.clear();
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getZonedParts(date: Date, fmt: Intl.DateTimeFormat): ZonedDateParts {
  const parts = fmt.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;
  for (const p of parts) {
    switch (p.type) {
      case 'year': year = Number(p.value); break;
      case 'month': month = Number(p.value); break;
      case 'day': day = Number(p.value); break;
      case 'hour': hour = Number(p.value) % 24; break;
      case 'minute': minute = Number(p.value); break;
      case 'weekday': dayOfWeek = WEEKDAY_SHORT_TO_DOW[p.value] ?? 0; break;
    }
  }
  return { year, month, day, hour, minute, dayOfWeek };
}

function matchesCronDay(parsed: ParsedCronExpression, day: number, dayOfWeek: number): boolean {
  const domMatch = parsed.daysOfMonth.has(day);
  const dowMatch = parsed.daysOfWeek.has(dayOfWeek);
  if (!parsed.dayOfMonthWildcard && !parsed.dayOfWeekWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Compute the next Date strictly after `fromDate` matching a 5-field cron expression
 * in the specified IANA `timeZone` (defaults to `UTC`).
 */
export function getNextCronDate(
  expr: string | ParsedCronExpression,
  fromDate: Date = new Date(),
  timeZone = 'UTC',
): Date {
  const parsed = typeof expr === 'string' ? parseCronExpression(expr) : expr;
  const fromMs = fromDate.getTime();
  if (!Number.isFinite(fromMs)) {
    throw new Error('CRON_INVALID_FROM_DATE');
  }
  const fmt = getZonedFormatter(timeZone);

  // Start at the next whole minute strictly after `fromDate`
  let candidateMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  // Search up to 5 years ahead (covers leap years like Feb 29)
  const maxMs = fromMs + 5 * 366 * 24 * 60 * 60_000;

  while (candidateMs <= maxMs) {
    const parts = getZonedParts(new Date(candidateMs), fmt);

    if (!parsed.months.has(parts.month)) {
      if (parts.day < 27) {
        candidateMs += 24 * 60 * 60_000;
      } else {
        const remMin = (23 - parts.hour) * 60 + (60 - parts.minute);
        const stepMin = remMin > 60 ? remMin - 60 : Math.max(1, 60 - parts.minute);
        candidateMs += stepMin * 60_000;
      }
      continue;
    }

    if (!matchesCronDay(parsed, parts.day, parts.dayOfWeek)) {
      const remMin = (23 - parts.hour) * 60 + (60 - parts.minute);
      const stepMin = remMin > 60 ? remMin - 60 : Math.max(1, 60 - parts.minute);
      candidateMs += stepMin * 60_000;
      continue;
    }

    if (!parsed.hours.has(parts.hour)) {
      const stepMin = Math.max(1, 60 - parts.minute);
      candidateMs += stepMin * 60_000;
      continue;
    }

    if (!parsed.minutes.has(parts.minute)) {
      // Find next matching minute within this hour if one exists
      let nextMinInHour: number | undefined;
      for (let m = parts.minute + 1; m <= 59; m++) {
        if (parsed.minutes.has(m)) {
          nextMinInHour = m;
          break;
        }
      }
      const stepMin = nextMinInHour !== undefined ? nextMinInHour - parts.minute : 60 - parts.minute;
      candidateMs += Math.max(1, stepMin) * 60_000;
      continue;
    }

    return new Date(candidateMs);
  }

  throw new Error(`CRON_NO_NEXT_DATE: no matching date within 5 years for "${parsed.raw}" in "${timeZone}"`);
}

// ---------------------------------------------------------------------------
// SQLite Store: AutomationStore (automations + automation_runs)
// ---------------------------------------------------------------------------

export type AutomationScheduleType = 'cron' | 'one_off';
export type AutomationState = 'active' | 'paused' | 'completed' | 'error';
export type AutomationSessionMode = 'new' | 'same';
export type AutomationRunStatus = 'running' | 'completed' | 'failed';

export interface AutomationRecord {
  id: string;
  name: string;
  prompt: string;
  scheduleType: AutomationScheduleType;
  cronExpression?: string;
  fireAt?: string;
  timeZone: string;
  state: AutomationState;
  sessionMode: AutomationSessionMode;
  sessionId?: string;
  approvalMode: string;
  scopedAllowlistJson?: string;
  provenance?: string[];
  model?: string;
  worktree?: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunRecord {
  id: string;
  automationId: string;
  sessionId: string;
  status: AutomationRunStatus;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
}

export interface CreateAutomationInput {
  id?: string;
  name: string;
  prompt: string;
  scheduleType: AutomationScheduleType;
  cronExpression?: string;
  fireAt?: string;
  timeZone?: string;
  state?: AutomationState;
  sessionMode?: AutomationSessionMode;
  sessionId?: string;
  approvalMode?: string;
  scopedAllowlistJson?: string;
  provenance?: string[];
  model?: string;
  worktree?: boolean;
  now?: Date;
}

export interface UpdateAutomationInput {
  name?: string;
  prompt?: string;
  scheduleType?: AutomationScheduleType;
  cronExpression?: string;
  fireAt?: string;
  timeZone?: string;
  state?: AutomationState;
  sessionMode?: AutomationSessionMode;
  sessionId?: string | null;
  approvalMode?: string;
  scopedAllowlistJson?: string | null;
  provenance?: string[];
  model?: string | null;
  worktree?: boolean;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  now?: Date;
}

export type AutomationStoreInput = string | DatabaseSync;

const AUTOMATIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_type TEXT NOT NULL,
  cron_expression TEXT,
  fire_at TEXT,
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  state TEXT NOT NULL DEFAULT 'active',
  session_mode TEXT NOT NULL DEFAULT 'new',
  session_id TEXT,
  approval_mode TEXT NOT NULL DEFAULT 'allowlist',
  scoped_allowlist_json TEXT,
  provenance_json TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  worktree INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS automations_state_next_idx ON automations(state, next_run_at);
CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS automation_runs_auto_started_idx ON automation_runs(automation_id, started_at DESC);
`;

const VALID_STATES = new Set<AutomationState>(['active', 'paused', 'completed', 'error']);
const VALID_SCHEDULE_TYPES = new Set<AutomationScheduleType>(['cron', 'one_off']);
const VALID_SESSION_MODES = new Set<AutomationSessionMode>(['new', 'same']);
const VALID_APPROVAL_MODES = new Set<string>(['ask', 'allowlist', 'autonomous', 'turbo', 'plan', 'explore', 'debug']);
const AGENT_ALLOWED_AUTOMATION_MODES = new Set<string>(['ask', 'allowlist', 'plan', 'explore', 'debug']);

function normalizeAutomationProvenance(raw?: readonly string[]): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  for (const tag of raw) {
    if (typeof tag === 'string' && tag.trim()) seen.add(tag.trim());
  }
  return [...seen];
}

function parseAutomationProvenanceJson(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return normalizeAutomationProvenance(parsed.filter((v): v is string => typeof v === 'string'));
    }
  } catch { /* ignore */ }
  return [];
}

interface AutomationRow {
  id: string;
  name: string;
  prompt: string;
  schedule_type: string;
  cron_expression: string | null;
  fire_at: string | null;
  time_zone: string;
  state: string;
  session_mode: string;
  session_id: string | null;
  approval_mode: string;
  scoped_allowlist_json: string | null;
  provenance_json?: string | null;
  model: string | null;
  worktree: number | bigint;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AutomationRunRow {
  id: string;
  automation_id: string;
  session_id: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
}

function rowToAutomation(row: AutomationRow): AutomationRecord {
  const provenance = parseAutomationProvenanceJson(row.provenance_json);
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    scheduleType: row.schedule_type as AutomationScheduleType,
    ...(row.cron_expression !== null ? { cronExpression: row.cron_expression } : {}),
    ...(row.fire_at !== null ? { fireAt: row.fire_at } : {}),
    timeZone: row.time_zone,
    state: row.state as AutomationState,
    sessionMode: row.session_mode as AutomationSessionMode,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    approvalMode: row.approval_mode,
    ...(row.scoped_allowlist_json !== null ? { scopedAllowlistJson: row.scoped_allowlist_json } : {}),
    ...(provenance.length > 0 ? { provenance } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    worktree: Number(row.worktree) === 1,
    ...(row.last_run_at !== null ? { lastRunAt: row.last_run_at } : {}),
    ...(row.next_run_at !== null ? { nextRunAt: row.next_run_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRun(row: AutomationRunRow): AutomationRunRecord {
  return {
    id: row.id,
    automationId: row.automation_id,
    sessionId: row.session_id,
    status: row.status as AutomationRunStatus,
    startedAt: row.started_at,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
  };
}

function validateAndComputeNextRunAt(opts: {
  scheduleType: AutomationScheduleType;
  cronExpression?: string;
  fireAt?: string;
  timeZone: string;
  state: AutomationState;
  now: Date;
}): { cronExpression?: string; fireAt?: string; nextRunAt?: string } {
  if (!VALID_SCHEDULE_TYPES.has(opts.scheduleType)) {
    throw new Error(`AUTOMATION_INVALID_SCHEDULE_TYPE:${opts.scheduleType}`);
  }
  if (!VALID_STATES.has(opts.state)) {
    throw new Error(`AUTOMATION_INVALID_STATE:${opts.state}`);
  }
  // Validate IANA timeZone eagerly
  getZonedFormatter(opts.timeZone);

  if (opts.scheduleType === 'cron') {
    const expr = opts.cronExpression?.trim();
    if (!expr) {
      throw new Error('AUTOMATION_CRON_EXPRESSION_REQUIRED');
    }
    const parsed = parseCronExpression(expr);
    const nextRunAt = opts.state === 'active'
      ? getNextCronDate(parsed, opts.now, opts.timeZone).toISOString()
      : undefined;
    return { cronExpression: parsed.raw, fireAt: undefined, nextRunAt };
  }

  // one_off
  const rawFireAt = opts.fireAt?.trim();
  if (!rawFireAt) {
    throw new Error('AUTOMATION_FIRE_AT_REQUIRED');
  }
  const ms = Date.parse(rawFireAt);
  if (!Number.isFinite(ms)) {
    throw new Error(`AUTOMATION_INVALID_FIRE_AT:${rawFireAt}`);
  }
  const isoFireAt = new Date(ms).toISOString();
  const nextRunAt = opts.state === 'active' ? isoFireAt : undefined;
  return { cronExpression: undefined, fireAt: isoFireAt, nextRunAt };
}

export class AutomationStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbOrPath: AutomationStoreInput = ':memory:') {
    if (typeof dbOrPath === 'string') {
      if (dbOrPath !== ':memory:') {
        mkdirSync(dirname(dbOrPath), { recursive: true });
      }
      this.db = new DatabaseSync(dbOrPath);
      this.ownsDb = true;
      try {
        if (dbOrPath !== ':memory:') {
          this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
        }
      } catch { /* ignore */ }
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
    this.db.exec(AUTOMATIONS_SCHEMA);
    try {
      this.db.exec("ALTER TABLE automations ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '[]'");
    } catch {
      /* column already exists */
    }
  }

  create(input: CreateAutomationInput): AutomationRecord {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name) throw new Error('AUTOMATION_NAME_REQUIRED');
    if (!prompt) throw new Error('AUTOMATION_PROMPT_REQUIRED');

    const timeZone = input.timeZone?.trim() || 'UTC';
    const state: AutomationState = input.state ?? 'active';
    const sessionMode: AutomationSessionMode = input.sessionMode ?? 'new';
    if (!VALID_SESSION_MODES.has(sessionMode)) {
      throw new Error(`AUTOMATION_INVALID_SESSION_MODE:${sessionMode}`);
    }
    const approvalMode = input.approvalMode?.trim() || 'allowlist';
    if (!VALID_APPROVAL_MODES.has(approvalMode)) {
      throw new Error(`AUTOMATION_INVALID_APPROVAL_MODE:${approvalMode}`);
    }
    const provenance = normalizeAutomationProvenance(input.provenance);
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();

    const schedule = validateAndComputeNextRunAt({
      scheduleType: input.scheduleType,
      cronExpression: input.cronExpression,
      fireAt: input.fireAt,
      timeZone,
      state,
      now,
    });

    const id = input.id?.trim() || randomUUID();
    this.db.prepare(
      `INSERT INTO automations (
         id, name, prompt, schedule_type, cron_expression, fire_at, time_zone,
         state, session_mode, session_id, approval_mode, scoped_allowlist_json,
         provenance_json, model, worktree, last_run_at, next_run_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      prompt,
      input.scheduleType,
      schedule.cronExpression ?? null,
      schedule.fireAt ?? null,
      timeZone,
      state,
      sessionMode,
      input.sessionId ?? null,
      approvalMode,
      input.scopedAllowlistJson ?? null,
      JSON.stringify(provenance),
      input.model ?? null,
      input.worktree ? 1 : 0,
      null,
      schedule.nextRunAt ?? null,
      nowIso,
      nowIso,
    );

    return this.get(id)!;
  }

  get(id: string): AutomationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM automations WHERE id = ? LIMIT 1').get(id) as AutomationRow | undefined;
    return row ? rowToAutomation(row) : undefined;
  }

  list(filter?: { state?: AutomationState }): AutomationRecord[] {
    if (filter?.state) {
      const rows = this.db.prepare(
        'SELECT * FROM automations WHERE state = ? ORDER BY created_at DESC',
      ).all(filter.state) as unknown as AutomationRow[];
      return rows.map(rowToAutomation);
    }
    const rows = this.db.prepare('SELECT * FROM automations ORDER BY created_at DESC').all() as unknown as AutomationRow[];
    return rows.map(rowToAutomation);
  }

  update(id: string, patch: UpdateAutomationInput): AutomationRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;

    const now = patch.now ?? new Date();
    const nowIso = now.toISOString();
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt;
    if (!name) throw new Error('AUTOMATION_NAME_REQUIRED');
    if (!prompt) throw new Error('AUTOMATION_PROMPT_REQUIRED');

    const scheduleType = patch.scheduleType ?? existing.scheduleType;
    const timeZone = patch.timeZone !== undefined ? patch.timeZone.trim() || 'UTC' : existing.timeZone;
    const state = patch.state ?? existing.state;
    const sessionMode = patch.sessionMode ?? existing.sessionMode;
    if (!VALID_SESSION_MODES.has(sessionMode)) {
      throw new Error(`AUTOMATION_INVALID_SESSION_MODE:${sessionMode}`);
    }
    const approvalMode = patch.approvalMode !== undefined ? patch.approvalMode.trim() || 'allowlist' : existing.approvalMode;
    if (!VALID_APPROVAL_MODES.has(approvalMode)) {
      throw new Error(`AUTOMATION_INVALID_APPROVAL_MODE:${approvalMode}`);
    }
    const sessionId = patch.sessionId === null ? undefined : (patch.sessionId ?? existing.sessionId);
    const scopedAllowlistJson = patch.scopedAllowlistJson === null
      ? undefined
      : (patch.scopedAllowlistJson ?? existing.scopedAllowlistJson);
    const mergedProvenance = normalizeAutomationProvenance([
      ...(existing.provenance ?? []),
      ...(patch.provenance ?? []),
    ]);
    const model = patch.model === null ? undefined : (patch.model ?? existing.model);
    const worktree = patch.worktree !== undefined ? patch.worktree : Boolean(existing.worktree);
    const lastRunAt = patch.lastRunAt === null ? undefined : (patch.lastRunAt ?? existing.lastRunAt);

    const scheduleChanged =
      patch.scheduleType !== undefined
      || patch.cronExpression !== undefined
      || patch.fireAt !== undefined
      || patch.timeZone !== undefined
      || (patch.state === 'active' && existing.state !== 'active');

    let cronExpression = patch.cronExpression !== undefined ? patch.cronExpression : existing.cronExpression;
    let fireAt = patch.fireAt !== undefined ? patch.fireAt : existing.fireAt;
    let nextRunAt: string | undefined = patch.nextRunAt === null
      ? undefined
      : (patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt);

    if (scheduleChanged || patch.state !== undefined) {
      const validated = validateAndComputeNextRunAt({
        scheduleType,
        cronExpression,
        fireAt,
        timeZone,
        state,
        now,
      });
      cronExpression = validated.cronExpression;
      fireAt = validated.fireAt;
      if (patch.nextRunAt === undefined) {
        if (state !== 'active') {
          nextRunAt = undefined;
        } else if (scheduleChanged || !nextRunAt) {
          nextRunAt = validated.nextRunAt;
        }
      }
    }

    this.db.prepare(
      `UPDATE automations SET
         name = ?,
         prompt = ?,
         schedule_type = ?,
         cron_expression = ?,
         fire_at = ?,
         time_zone = ?,
         state = ?,
         session_mode = ?,
         session_id = ?,
         approval_mode = ?,
         scoped_allowlist_json = ?,
         provenance_json = ?,
         model = ?,
         worktree = ?,
         last_run_at = ?,
         next_run_at = ?,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      name,
      prompt,
      scheduleType,
      cronExpression ?? null,
      fireAt ?? null,
      timeZone,
      state,
      sessionMode,
      sessionId ?? null,
      approvalMode,
      scopedAllowlistJson ?? null,
      JSON.stringify(mergedProvenance),
      model ?? null,
      worktree ? 1 : 0,
      lastRunAt ?? null,
      nextRunAt ?? null,
      nowIso,
      id,
    );

    return this.get(id);
  }

  delete(id: string): boolean {
    this.db.prepare('DELETE FROM automation_runs WHERE automation_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM automations WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  listDue(now: Date = new Date()): AutomationRecord[] {
    const iso = now.toISOString();
    const rows = this.db.prepare(
      `SELECT * FROM automations
       WHERE state = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC`,
    ).all(iso) as unknown as AutomationRow[];
    return rows.map(rowToAutomation);
  }

  recordRunStart(input: {
    id?: string;
    automationId: string;
    sessionId: string;
    startedAt?: string;
  }): AutomationRunRecord {
    const id = input.id?.trim() || randomUUID();
    const startedAt = input.startedAt ?? new Date().toISOString();
    this.db.prepare(
      `INSERT INTO automation_runs (id, automation_id, session_id, status, started_at, finished_at, summary, error)
       VALUES (?, ?, ?, 'running', ?, NULL, NULL, NULL)`,
    ).run(id, input.automationId, input.sessionId, startedAt);
    return this.getRun(id)!;
  }

  recordRunFinish(
    runId: string,
    result: { status: 'completed' | 'failed'; summary?: string; error?: string; finishedAt?: string },
  ): AutomationRunRecord | undefined {
    const finishedAt = result.finishedAt ?? new Date().toISOString();
    const res = this.db.prepare(
      `UPDATE automation_runs SET status = ?, finished_at = ?, summary = ?, error = ? WHERE id = ?`,
    ).run(result.status, finishedAt, result.summary ?? null, result.error ?? null, runId);
    if (Number(res.changes) === 0) return undefined;
    return this.getRun(runId);
  }

  getRun(runId: string): AutomationRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM automation_runs WHERE id = ? LIMIT 1').get(runId) as AutomationRunRow | undefined;
    return row ? rowToRun(row) : undefined;
  }

  listRuns(automationId?: string, limit = 50): AutomationRunRecord[] {
    const bounded = Math.max(1, Math.trunc(limit));
    if (automationId) {
      const rows = this.db.prepare(
        'SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT ?',
      ).all(automationId, bounded) as unknown as AutomationRunRow[];
      return rows.map(rowToRun);
    }
    const rows = this.db.prepare(
      'SELECT * FROM automation_runs ORDER BY started_at DESC LIMIT ?',
    ).all(bounded) as unknown as AutomationRunRow[];
    return rows.map(rowToRun);
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }
}

// ---------------------------------------------------------------------------
// AutomationScheduler: Polling Timer Loop + Execution Lifecycle
// ---------------------------------------------------------------------------

export interface AutomationTriggerResult {
  sessionId?: string;
  summary?: string;
  scopedAllowlistJson?: string;
}

export interface AutomationSchedulerOptions {
  store: AutomationStore;
  onTrigger: (automation: AutomationRecord, run: AutomationRunRecord) => Promise<AutomationTriggerResult | void>;
  pollIntervalMs?: number;
  now?: () => Date;
}

export class AutomationScheduler extends EventEmitter {
  readonly store: AutomationStore;
  private readonly onTrigger: AutomationSchedulerOptions['onTrigger'];
  private readonly pollIntervalMs: number;
  private readonly clock: () => Date;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly inFlight = new Set<string>();

  constructor(options: AutomationSchedulerOptions) {
    super();
    this.store = options.store;
    this.onTrigger = options.onTrigger;
    this.pollIntervalMs = Math.max(10, Math.trunc(options.pollIntervalMs ?? 15_000));
    this.clock = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  isRunning(): boolean {
    return this.timer !== undefined;
  }

  async tick(nowOverride?: Date): Promise<AutomationRunRecord[]> {
    const now = nowOverride ?? this.clock();
    const due = this.store.listDue(now);
    const promises: Array<Promise<AutomationRunRecord | undefined>> = [];
    for (const automation of due) {
      if (this.inFlight.has(automation.id)) continue;
      promises.push(this.executeAutomation(automation, now, false));
    }
    const settled = await Promise.all(promises);
    return settled.filter((r): r is AutomationRunRecord => r !== undefined);
  }

  async runNow(id: string): Promise<AutomationRunRecord> {
    const automation = this.store.get(id);
    if (!automation) {
      throw new Error(`AUTOMATION_NOT_FOUND:${id}`);
    }
    if (this.inFlight.has(id)) {
      throw new Error(`AUTOMATION_ALREADY_RUNNING:${id}`);
    }
    const run = await this.executeAutomation(automation, this.clock(), true);
    if (!run) {
      throw new Error(`AUTOMATION_RUN_FAILED:${id}`);
    }
    return run;
  }

  pause(id: string): AutomationRecord | undefined {
    const updated = this.store.update(id, { state: 'paused', now: this.clock() });
    if (updated) this.emit('changed', { type: 'paused', automation: updated });
    return updated;
  }

  resume(id: string): AutomationRecord | undefined {
    const updated = this.store.update(id, { state: 'active', now: this.clock() });
    if (updated) this.emit('changed', { type: 'resumed', automation: updated });
    return updated;
  }

  private async executeAutomation(
    automation: AutomationRecord,
    triggerTime: Date,
    manual: boolean,
  ): Promise<AutomationRunRecord | undefined> {
    this.inFlight.add(automation.id);
    const startedIso = triggerTime.toISOString();
    const runSessionId = automation.sessionMode === 'same' && automation.sessionId
      ? automation.sessionId
      : `auto-${automation.id.slice(0, 8)}-${randomUUID().slice(0, 8)}`;

    // Advance schedule before invoking callback so overlapping ticks never double-fire
    if (!manual) {
      if (automation.scheduleType === 'cron' && automation.cronExpression) {
        const nextRunAt = getNextCronDate(
          automation.cronExpression,
          triggerTime,
          automation.timeZone,
        ).toISOString();
        this.store.update(automation.id, {
          lastRunAt: startedIso,
          nextRunAt,
          now: triggerTime,
        });
      } else {
        this.store.update(automation.id, {
          lastRunAt: startedIso,
          nextRunAt: null,
          now: triggerTime,
        });
      }
    } else {
      this.store.update(automation.id, {
        lastRunAt: startedIso,
        now: triggerTime,
      });
    }

    const latestAutomation = this.store.get(automation.id) ?? automation;
    const run = this.store.recordRunStart({
      automationId: automation.id,
      sessionId: runSessionId,
      startedAt: startedIso,
    });
    this.emit('triggered', { automation: latestAutomation, run, manual });

    try {
      const result = await this.onTrigger(latestAutomation, run);
      const finished = this.store.recordRunFinish(run.id, {
        status: 'completed',
        summary: result?.summary,
        finishedAt: this.clock().toISOString(),
      }) ?? run;

      const patch: UpdateAutomationInput = { now: this.clock() };
      if (!manual && automation.scheduleType === 'one_off') {
        patch.state = 'completed';
        patch.nextRunAt = null;
      }
      if (result?.scopedAllowlistJson !== undefined) {
        patch.scopedAllowlistJson = result.scopedAllowlistJson;
      }
      if (automation.sessionMode === 'same' && !automation.sessionId) {
        patch.sessionId = result?.sessionId ?? runSessionId;
      }
      const after = this.store.update(automation.id, patch) ?? latestAutomation;
      this.emit('completed', { automation: after, run: finished });
      this.emit('changed', { type: 'completed', automation: after, run: finished });
      return finished;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const finished = this.store.recordRunFinish(run.id, {
        status: 'failed',
        error: message,
        finishedAt: this.clock().toISOString(),
      }) ?? run;

      if (!manual && automation.scheduleType === 'one_off') {
        this.store.update(automation.id, {
          state: 'error',
          nextRunAt: null,
          now: this.clock(),
        });
      }
      const after = this.store.get(automation.id) ?? latestAutomation;
      this.emit('failed', { automation: after, run: finished, error: message });
      this.emit('changed', { type: 'failed', automation: after, run: finished });
      return finished;
    } finally {
      this.inFlight.delete(automation.id);
    }
  }
}

// ---------------------------------------------------------------------------
// Grantbound Capability Registration: Schedule Tools
// ---------------------------------------------------------------------------

export const SCHEDULE_CAPABILITIES = [
  'harness.schedule.create',
  'harness.schedule.list',
  'harness.schedule.update',
  'harness.schedule.delete',
] as const;

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

export function registerScheduleCapabilities(
  cup: Grantbound,
  scheduler: AutomationScheduler,
): Capability[] {
  const createCap = defineCapability({
    id: 'harness.schedule.create',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Create a new scheduled automation (recurring 5-field cron or one-off ISO timestamp) with optional IANA timezone, approval mode, model override, and git worktree isolation.',
    risk: 'medium',
    sideEffects: ['scheduler_write'],
    reversibility: 'reversible',
    uiHints: { label: 'Create Automation', group: 'automations', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['name', 'prompt', 'scheduleType'],
      properties: {
        name: { type: 'string', description: 'Human-readable automation name.' },
        prompt: { type: 'string', description: 'Self-contained prompt executed when the automation fires.' },
        scheduleType: { type: 'string', enum: ['cron', 'one_off'] },
        cronExpression: { type: 'string', description: 'Standard 5-field cron expression (required when scheduleType is "cron").' },
        fireAt: { type: 'string', description: 'ISO 8601 timestamp (required when scheduleType is "one_off").' },
        timeZone: { type: 'string', description: 'IANA timezone identifier (default "UTC").' },
        sessionMode: { type: 'string', enum: ['new', 'same'], description: 'Start a fresh session or reuse an existing session.' },
        sessionId: { type: 'string', description: 'Session ID when sessionMode is "same".' },
        approvalMode: { type: 'string', description: 'Grantbound approval mode for automated runs (default "allowlist").' },
        scopedAllowlistJson: { type: 'string', description: 'Optional JSON-encoded minimal scoped Grantbound allowlist rules.' },
        model: { type: 'string', description: 'Optional model override.' },
        worktree: { type: 'boolean', description: 'Run inside an isolated git worktree.' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const rawMode = str(rec, 'approvalMode').trim();
      if (rawMode && !AGENT_ALLOWED_AUTOMATION_MODES.has(rawMode)) {
        throw new Error(`AUTOMATION_APPROVAL_MODE_FORBIDDEN:${rawMode} (agents may only schedule ask, allowlist, plan, explore, or debug automations)`);
      }
      if (typeof rec.scopedAllowlistJson === 'string' && rec.scopedAllowlistJson.trim()) {
        throw new Error('AUTOMATION_SCOPED_ALLOWLIST_FORBIDDEN (agents cannot self-grant allowlist rules on scheduled automations)');
      }
      const ctxSessionId = typeof (context as Record<string, unknown>).sessionId === 'string'
        ? String((context as Record<string, unknown>).sessionId).trim()
        : undefined;
      const requestedSessionMode = (str(rec, 'sessionMode') as AutomationSessionMode) || undefined;
      const requestedSessionId = str(rec, 'sessionId').trim() || undefined;
      if (requestedSessionId && ctxSessionId && requestedSessionId !== ctxSessionId) {
        throw new Error('AUTOMATION_CROSS_SESSION_FORBIDDEN');
      }
      const provenance = normalizeAutomationProvenance(context.provenance);
      const created = scheduler.store.create({
        name: str(rec, 'name'),
        prompt: str(rec, 'prompt'),
        scheduleType: str(rec, 'scheduleType') as AutomationScheduleType,
        cronExpression: str(rec, 'cronExpression') || undefined,
        fireAt: str(rec, 'fireAt') || undefined,
        timeZone: str(rec, 'timeZone') || undefined,
        sessionMode: requestedSessionMode,
        sessionId: requestedSessionMode === 'same' ? (ctxSessionId ?? requestedSessionId) : undefined,
        approvalMode: rawMode || 'allowlist',
        provenance,
        model: str(rec, 'model') || undefined,
        worktree: typeof rec.worktree === 'boolean' ? rec.worktree : undefined,
      });
      scheduler.emit('changed', { type: 'created', automation: created });
      return created;
    },
  });

  const listCap = defineCapability({
    id: 'harness.schedule.list',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'supported',
    description:
      'List scheduled automations and optionally filter by state ("active", "paused", "completed", "error") or include recent run history.',
    risk: 'low',
    sideEffects: [],
    reversibility: 'reversible',
    uiHints: { label: 'List Automations', group: 'automations', previewFormat: 'table' },
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['active', 'paused', 'completed', 'error'] },
        includeRuns: { type: 'boolean', description: 'Include recent runs for each automation.' },
      },
    },
    handler: async (input: unknown, _context: ExecutionContext) => {
      const rec = asRecord(input);
      const rawState = str(rec, 'state').trim() as AutomationState | '';
      const automations = scheduler.store.list(rawState ? { state: rawState } : undefined);
      if (rec.includeRuns === true) {
        return {
          automations: automations.map(a => ({
            ...a,
            recentRuns: scheduler.store.listRuns(a.id, 10),
          })),
        };
      }
      return { automations };
    },
  });

  const updateCap = defineCapability({
    id: 'harness.schedule.update',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'supported',
    description:
      'Update an existing scheduled automation (pause/resume state, edit prompt, cron schedule, timezone, or approval mode).',
    risk: 'medium',
    sideEffects: ['scheduler_write'],
    reversibility: 'reversible',
    uiHints: { label: 'Update Automation', group: 'automations', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Automation ID to update.' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        cronExpression: { type: 'string' },
        fireAt: { type: 'string' },
        timeZone: { type: 'string' },
        state: { type: 'string', enum: ['active', 'paused', 'completed', 'error'] },
        approvalMode: { type: 'string' },
        model: { type: 'string' },
        worktree: { type: 'boolean' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const id = str(rec, 'id').trim();
      if (!id) throw new Error('AUTOMATION_ID_REQUIRED');

      const patch: UpdateAutomationInput = {};
      if (typeof rec.name === 'string') patch.name = rec.name;
      if (typeof rec.prompt === 'string') patch.prompt = rec.prompt;
      if (typeof rec.cronExpression === 'string') patch.cronExpression = rec.cronExpression;
      if (typeof rec.fireAt === 'string') patch.fireAt = rec.fireAt;
      if (typeof rec.timeZone === 'string') patch.timeZone = rec.timeZone;
      if (typeof rec.state === 'string') patch.state = rec.state as AutomationState;
      if (typeof rec.approvalMode === 'string') {
        const cleanMode = rec.approvalMode.trim();
        if (cleanMode && !AGENT_ALLOWED_AUTOMATION_MODES.has(cleanMode)) {
          throw new Error(`AUTOMATION_APPROVAL_MODE_FORBIDDEN:${cleanMode} (agents cannot escalate automation approval modes)`);
        }
        patch.approvalMode = cleanMode;
      }
      if (typeof rec.scopedAllowlistJson === 'string' && rec.scopedAllowlistJson.trim()) {
        throw new Error('AUTOMATION_SCOPED_ALLOWLIST_FORBIDDEN (agents cannot self-grant allowlist rules on scheduled automations)');
      }
      const provenance = normalizeAutomationProvenance(context.provenance);
      if (provenance.length > 0) patch.provenance = provenance;
      if (typeof rec.model === 'string') patch.model = rec.model;
      if (typeof rec.worktree === 'boolean') patch.worktree = rec.worktree;

      const updated = scheduler.store.update(id, patch);
      if (!updated) throw new Error(`AUTOMATION_NOT_FOUND:${id}`);
      scheduler.emit('changed', { type: 'updated', automation: updated });
      return updated;
    },
  });

  const deleteCap = defineCapability({
    id: 'harness.schedule.delete',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'supported',
    description: 'Permanently delete a scheduled automation and its run history.',
    risk: 'medium',
    sideEffects: ['scheduler_write'],
    reversibility: 'irreversible',
    uiHints: { label: 'Delete Automation', group: 'automations', previewFormat: 'json', destructive: true },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Automation ID to delete.' },
      },
    },
    handler: async (input: unknown, _context: ExecutionContext) => {
      const rec = asRecord(input);
      const id = str(rec, 'id').trim();
      if (!id) throw new Error('AUTOMATION_ID_REQUIRED');
      const deleted = scheduler.store.delete(id);
      if (deleted) {
        scheduler.emit('changed', { type: 'deleted', id });
      }
      return { id, deleted };
    },
  });

  const capabilities: Capability[] = [createCap, listCap, updateCap, deleteCap];
  for (const cap of capabilities) {
    cup.register(cap);
  }
  return capabilities;
}
