import './sqlite-warning.js';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  defineCapability,
  previewChanges,
  requireConfirmation,
  requireHumanReview,
  subject as makeSubject,
  type Capability,
  type DeclarativeCondition,
  type ExecutionContext,
  type Grantbound,
  type Operation,
  type Policy,
} from '@grantbound/core';
import { runEvaluatorSubagent } from './evaluator.js';
import { CODER_SUBJECT_ID, type GrantboundStore } from './grantbound-store.js';
import { GUARDED_CAPABILITIES, isReadOnlyMode } from './grants.js';
import { lookupActiveApprovalCallback } from './loop.js';
import type { LanguageModel } from './provider.js';
import type { HarnessRuntime } from './runtime.js';
import type { Workspace } from './workspace.js';

export const WORKFLOW_MODE_NAMES = [
  'ask',
  'allowlist',
  'autonomous',
  'turbo',
  'plan',
  'explore',
  'debug',
] as const;

export type WorkflowModeName = (typeof WORKFLOW_MODE_NAMES)[number];

export const WORKFLOW_CAPABILITIES = [
  'harness.plan.write',
  'harness.plan.read',
  'harness.steps.update',
  'harness.ask_user',
  'harness.evaluator.run',
] as const;

export const WORKFLOW_READONLY_CAPABILITIES = [
  'workspace.read',
  'workspace.list',
  'workspace.glob',
  'workspace.grep',
  'workspace.git_status',
  'workspace.git_diff',
  'workspace.git_log',
  'workspace.git_worktree_list',
  'workspace.diagnostics',
  'workspace.symbols',
  'workspace.definition',
  'workspace.references',
  'workspace.bg_status',
  'workspace.bg_output',
  'harness.features.read',
  'harness.memory.read',
  'harness.skill.read',
  'harness.skill.resource',
  'harness.audit.query',
  'harness.plan.read',
  'harness.plan.write',
  'harness.steps.update',
  'harness.ask_user',
  'harness.schedule.list',
  'web.search',
  'web.fetch',
] as const;

export const WORKFLOW_MUTATING_CAPABILITIES = [
  ...GUARDED_CAPABILITIES,
  'workspace.git_stage',
  'workspace.git_commit',
  'workspace.git_branch',
  'workspace.git_worktree_create',
  'workspace.git_worktree_remove',
  'workspace.git_worktree_merge',
  'workspace.bg_start',
  'workspace.bg_stop',
  'harness.schedule.create',
  'harness.schedule.update',
  'harness.schedule.delete',
] as const;

export function isReadOnlyWorkflowMode(mode: WorkflowModeName): boolean {
  return mode === 'plan' || mode === 'explore' || mode === 'debug';
}

export interface BuildWorkflowModePoliciesOptions {
  subjectId?: string;
  sessionId?: string;
  /** Override the list of read-only + workflow capabilities allowed in plan/explore/debug modes. */
  readOnlyCapabilities?: readonly string[];
  /** Override the list of mutating capabilities denied in plan/explore/debug modes. */
  mutatingCapabilities?: readonly string[];
  /**
   * Capabilities explicitly approved by the user for a read-only workflow mode
   * (for example, allowing confirmed diagnostic commands in `debug` mode).
   * Even when listed here, they still require explicit Grantbound confirmation.
   */
  explicitlyApprovedCapabilities?: readonly string[];
  /** Priority for allow policies (must remain < 50 so Priority-50 guardrails always win). */
  allowPriority?: number;
  /** Priority for deny policies (must remain < 50 so Priority-50 guardrails always win). */
  denyPriority?: number;
}

function clampCustomPriority(priority: number): number {
  return Math.max(1, Math.min(49, Math.trunc(priority)));
}

function workflowPolicyIdPrefix(subjectId: string, sessionId?: string): string {
  return sessionId
    ? `workflow-mode-${subjectId}-${sessionId}-`
    : `workflow-mode-${subjectId}-`;
}

/**
 * Compile a workflow mode (`ask`, `allowlist`, `autonomous`, `turbo`, `plan`, `explore`, `debug`)
 * purely into declarative Grantbound policies — zero ad-hoc `if` bypasses.
 *
 * All returned policies use priorities strictly below 50 so Priority-50 external-input guardrails
 * always remain enforceable.
 */
export function buildWorkflowModePolicies(
  mode: WorkflowModeName,
  options: BuildWorkflowModePoliciesOptions = {},
): Policy[] {
  const subjectId = options.subjectId ?? CODER_SUBJECT_ID;
  const sessionId = options.sessionId;
  const prefix = workflowPolicyIdPrefix(subjectId, sessionId);
  const baseConditions: DeclarativeCondition[] | undefined = sessionId
    ? [{ field: 'context.sessionId', op: 'eq', value: sessionId }]
    : undefined;

  const policies: Policy[] = [];

  if (mode === 'plan' || mode === 'explore' || mode === 'debug') {
    const allowPriority = clampCustomPriority(options.allowPriority ?? (sessionId ? 28 : 24));
    const denyPriority = clampCustomPriority(options.denyPriority ?? 36);
    const approvedSet = new Set(options.explicitlyApprovedCapabilities ?? []);

    const readOnlyCaps = new Set<string>(
      options.readOnlyCapabilities ?? WORKFLOW_READONLY_CAPABILITIES,
    );
    if (mode === 'debug') {
      readOnlyCaps.add('harness.evaluator.run');
    }

    const allowOps: Operation[] = ['discover', 'inspect', 'execute'];
    for (const capId of readOnlyCaps) {
      policies.push({
        id: `${prefix}allow-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: allowOps,
        resource: { id: capId },
        ...(baseConditions ? { conditions: baseConditions } : {}),
        obligations: [],
        priority: allowPriority,
      });
    }

    const mutatingCaps = new Set<string>(
      options.mutatingCapabilities ?? WORKFLOW_MUTATING_CAPABILITIES,
    );
    for (const capId of mutatingCaps) {
      if (approvedSet.has(capId)) {
        const isFileEdit = capId === 'workspace.write' || capId === 'workspace.edit';
        policies.push({
          id: `${prefix}approved-${capId}`,
          effect: 'allow',
          principal: { id: subjectId },
          operation: 'execute',
          resource: { id: capId },
          ...(baseConditions ? { conditions: baseConditions } : {}),
          obligations: isFileEdit
            ? [previewChanges(), requireConfirmation('preview')]
            : [requireHumanReview(), requireConfirmation('explicit')],
          priority: denyPriority,
        });
      } else {
        policies.push({
          id: `${prefix}deny-${capId}`,
          effect: 'deny',
          principal: { id: subjectId },
          operation: 'execute',
          resource: { id: capId },
          ...(baseConditions ? { conditions: baseConditions } : {}),
          priority: denyPriority,
        });
      }
    }

    return policies;
  }

  if (mode === 'ask' || mode === 'allowlist') {
    const priority = clampCustomPriority(
      options.allowPriority ?? (sessionId ? (mode === 'ask' ? 28 : 22) : 20),
    );
    for (const capId of GUARDED_CAPABILITIES) {
      const isFileEdit = capId === 'workspace.write' || capId === 'workspace.edit';
      policies.push({
        id: `${prefix}${mode}-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        ...(baseConditions ? { conditions: baseConditions } : {}),
        obligations: isFileEdit
          ? [previewChanges(), requireConfirmation('preview')]
          : [requireConfirmation('explicit')],
        priority,
      });
    }
    return policies;
  }

  if (mode === 'turbo') {
    const priority = clampCustomPriority(options.allowPriority ?? (sessionId ? 32 : 20));
    for (const capId of GUARDED_CAPABILITIES) {
      policies.push({
        id: `${prefix}turbo-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        ...(baseConditions ? { conditions: baseConditions } : {}),
        obligations: [],
        priority,
      });
    }
    return policies;
  }

  // 'autonomous': rely on base priority-10 capability allow policies at workspace scope,
  // or explicit session override at priority 35 scoped to guarded + workflow capabilities.
  if (sessionId) {
    const priority = clampCustomPriority(options.allowPriority ?? 35);
    const caps = new Set<string>([...GUARDED_CAPABILITIES, ...WORKFLOW_CAPABILITIES]);
    for (const capId of caps) {
      policies.push({
        id: `${prefix}autonomous-${capId}`,
        effect: 'allow',
        principal: { id: subjectId },
        operation: 'execute',
        resource: { id: capId },
        conditions: baseConditions,
        obligations: [],
        priority,
      });
    }
  }
  return policies;
}

/** Remove workflow-mode policies previously installed for a subject (and optional sessionId). */
export function clearWorkflowMode(
  grantbound: Grantbound,
  options: { subjectId?: string; sessionId?: string } = {},
): void {
  const subjectId = options.subjectId ?? CODER_SUBJECT_ID;
  const prefix = workflowPolicyIdPrefix(subjectId, options.sessionId);
  for (const pol of grantbound.policy.list()) {
    if (pol.id.startsWith(prefix)) {
      grantbound.policy.remove(pol.id);
    }
  }
}

/** Replace active workflow-mode policies on a Grantbound instance and return the applied policies. */
export function applyWorkflowMode(
  grantbound: Grantbound,
  mode: WorkflowModeName,
  options: BuildWorkflowModePoliciesOptions = {},
): Policy[] {
  clearWorkflowMode(grantbound, { subjectId: options.subjectId, sessionId: options.sessionId });
  const policies = buildWorkflowModePolicies(mode, options);
  for (const policy of policies) {
    grantbound.policy.replace(policy);
  }
  return policies;
}

// ---------------------------------------------------------------------------
// SQLite Persistence: WorkflowStateStore (session_plans + session_steps)
// ---------------------------------------------------------------------------

export type PlanStatus = 'draft' | 'awaiting_approval' | 'approved' | 'rejected';

export interface PlanComment {
  id: string;
  lineStart: number;
  lineEnd: number;
  quote: string;
  body: string;
  resolved: boolean;
  createdAt: string;
}

export interface SessionPlan {
  sessionId: string;
  title: string;
  markdown: string;
  status: PlanStatus;
  comments: PlanComment[];
  updatedAt: string;
}

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface SessionStep {
  id: string;
  title: string;
  status: StepStatus;
  detail?: string;
}

export interface SessionStepsState {
  sessionId: string;
  steps: SessionStep[];
  focus: string;
  updatedAt: string;
}

export type WorkflowStateStoreInput = string | DatabaseSync;

const VALID_PLAN_STATUSES = new Set<PlanStatus>(['draft', 'awaiting_approval', 'approved', 'rejected']);
const VALID_STEP_STATUSES = new Set<StepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

const WORKFLOW_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_plans (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  comments_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_steps (
  session_id TEXT PRIMARY KEY,
  steps_json TEXT NOT NULL DEFAULT '[]',
  focus TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
`;

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export class WorkflowStateStore extends EventEmitter {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbOrPath: WorkflowStateStoreInput = ':memory:') {
    super();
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
      } catch { /* ignore pragma failures on ephemeral DBs */ }
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
    this.db.exec(WORKFLOW_STATE_SCHEMA);
  }

  getPlan(sessionId: string): SessionPlan | undefined {
    const stmt = this.db.prepare(
      'SELECT session_id, title, markdown, status, comments_json, updated_at FROM session_plans WHERE session_id = ? LIMIT 1',
    );
    const row = stmt.get(sessionId) as {
      session_id: string;
      title: string;
      markdown: string;
      status: string;
      comments_json: string;
      updated_at: string;
    } | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      title: row.title,
      markdown: row.markdown,
      status: VALID_PLAN_STATUSES.has(row.status as PlanStatus) ? (row.status as PlanStatus) : 'draft',
      comments: parseJsonArray<PlanComment>(row.comments_json),
      updatedAt: row.updated_at,
    };
  }

  savePlan(
    sessionId: string,
    input: { title?: string; markdown: string; status?: PlanStatus; comments?: PlanComment[] },
  ): SessionPlan {
    const existing = this.getPlan(sessionId);
    const status = input.status ?? existing?.status ?? 'draft';
    if (!VALID_PLAN_STATUSES.has(status)) {
      throw new Error(`WORKFLOW_INVALID_PLAN_STATUS:${status}`);
    }
    const title = input.title !== undefined ? input.title : (existing?.title ?? '');
    const comments = input.comments !== undefined ? input.comments : (existing?.comments ?? []);
    const updatedAt = nowIso();

    const stmt = this.db.prepare(
      `INSERT INTO session_plans (session_id, title, markdown, status, comments_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         title = excluded.title,
         markdown = excluded.markdown,
         status = excluded.status,
         comments_json = excluded.comments_json,
         updated_at = excluded.updated_at`,
    );
    stmt.run(sessionId, title, input.markdown, status, JSON.stringify(comments), updatedAt);

    const plan: SessionPlan = {
      sessionId,
      title,
      markdown: input.markdown,
      status,
      comments,
      updatedAt,
    };
    this.emit('planChanged', plan);
    return plan;
  }

  setPlanStatus(sessionId: string, status: PlanStatus): SessionPlan | undefined {
    if (!VALID_PLAN_STATUSES.has(status)) {
      throw new Error(`WORKFLOW_INVALID_PLAN_STATUS:${status}`);
    }
    const existing = this.getPlan(sessionId);
    if (!existing) return undefined;
    return this.savePlan(sessionId, {
      title: existing.title,
      markdown: existing.markdown,
      status,
      comments: existing.comments,
    });
  }

  addPlanComment(
    sessionId: string,
    comment: { id?: string; lineStart: number; lineEnd?: number; quote?: string; body: string },
  ): PlanComment {
    const existing = this.getPlan(sessionId);
    if (!existing) {
      throw new Error(`WORKFLOW_PLAN_NOT_FOUND:${sessionId}`);
    }
    const lineStart = Math.max(1, Math.trunc(comment.lineStart));
    const lineEnd = Math.max(lineStart, Math.trunc(comment.lineEnd ?? lineStart));
    const body = comment.body.trim();
    if (!body) {
      throw new Error('WORKFLOW_COMMENT_BODY_REQUIRED');
    }
    const entry: PlanComment = {
      id: comment.id?.trim() || randomUUID(),
      lineStart,
      lineEnd,
      quote: comment.quote ?? '',
      body,
      resolved: false,
      createdAt: nowIso(),
    };
    const nextComments = [...existing.comments, entry];
    this.savePlan(sessionId, {
      title: existing.title,
      markdown: existing.markdown,
      status: existing.status,
      comments: nextComments,
    });
    return entry;
  }

  resolvePlanComment(sessionId: string, commentId: string, resolved = true): PlanComment | undefined {
    const existing = this.getPlan(sessionId);
    if (!existing) return undefined;
    let updated: PlanComment | undefined;
    const nextComments = existing.comments.map(c => {
      if (c.id !== commentId) return c;
      updated = { ...c, resolved };
      return updated;
    });
    if (!updated) return undefined;
    this.savePlan(sessionId, {
      title: existing.title,
      markdown: existing.markdown,
      status: existing.status,
      comments: nextComments,
    });
    return updated;
  }

  deletePlanComment(sessionId: string, commentId: string): boolean {
    const existing = this.getPlan(sessionId);
    if (!existing) return false;
    const nextComments = existing.comments.filter(c => c.id !== commentId);
    if (nextComments.length === existing.comments.length) return false;
    this.savePlan(sessionId, {
      title: existing.title,
      markdown: existing.markdown,
      status: existing.status,
      comments: nextComments,
    });
    return true;
  }

  listPlans(limit = 50): SessionPlan[] {
    const stmt = this.db.prepare(
      'SELECT session_id, title, markdown, status, comments_json, updated_at FROM session_plans ORDER BY updated_at DESC LIMIT ?',
    );
    const rows = stmt.all(Math.max(1, Math.trunc(limit))) as Array<{
      session_id: string;
      title: string;
      markdown: string;
      status: string;
      comments_json: string;
      updated_at: string;
    }>;
    return rows.map(row => ({
      sessionId: row.session_id,
      title: row.title,
      markdown: row.markdown,
      status: VALID_PLAN_STATUSES.has(row.status as PlanStatus) ? (row.status as PlanStatus) : 'draft',
      comments: parseJsonArray<PlanComment>(row.comments_json),
      updatedAt: row.updated_at,
    }));
  }

  deletePlan(sessionId: string): boolean {
    const res = this.db.prepare('DELETE FROM session_plans WHERE session_id = ?').run(sessionId);
    return Number(res.changes) > 0;
  }

  getSteps(sessionId: string): SessionStepsState | undefined {
    const stmt = this.db.prepare(
      'SELECT session_id, steps_json, focus, updated_at FROM session_steps WHERE session_id = ? LIMIT 1',
    );
    const row = stmt.get(sessionId) as {
      session_id: string;
      steps_json: string;
      focus: string;
      updated_at: string;
    } | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      steps: parseJsonArray<SessionStep>(row.steps_json),
      focus: row.focus,
      updatedAt: row.updated_at,
    };
  }

  saveSteps(sessionId: string, steps: SessionStep[], focus = ''): SessionStepsState {
    const normalized: SessionStep[] = steps.map((step, index) => {
      if (!VALID_STEP_STATUSES.has(step.status)) {
        throw new Error(`WORKFLOW_INVALID_STEP_STATUS:${step.status}`);
      }
      return {
        id: step.id?.trim() || `step-${index + 1}`,
        title: step.title,
        status: step.status,
        ...(step.detail !== undefined ? { detail: step.detail } : {}),
      };
    });
    const updatedAt = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO session_steps (session_id, steps_json, focus, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         steps_json = excluded.steps_json,
         focus = excluded.focus,
         updated_at = excluded.updated_at`,
    );
    stmt.run(sessionId, JSON.stringify(normalized), focus, updatedAt);
    const state: SessionStepsState = {
      sessionId,
      steps: normalized,
      focus,
      updatedAt,
    };
    this.emit('stepsChanged', state);
    return state;
  }

  clearSteps(sessionId: string): boolean {
    const res = this.db.prepare('DELETE FROM session_steps WHERE session_id = ?').run(sessionId);
    return Number(res.changes) > 0;
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }
}

// ---------------------------------------------------------------------------
// Interactive AskUser Bridge: AskUserManager
// ---------------------------------------------------------------------------

export interface AskUserQuestionItem {
  id: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  recommendedIndex?: number;
}

export interface AskUserPayload {
  id?: string;
  title?: string;
  questions: Array<Omit<AskUserQuestionItem, 'id'> & { id?: string }>;
}

export interface PendingAskUser {
  id: string;
  sessionId: string;
  title: string;
  questions: AskUserQuestionItem[];
  createdAt: string;
}

export type AskUserAnswers = Record<string, string | string[]>;

export interface AskUserResult {
  questionId: string;
  status: 'answered' | 'skipped' | 'aborted';
  answers: AskUserAnswers;
}

export interface AskUserChangedEvent {
  type: 'asked' | 'answered' | 'skipped' | 'aborted';
  questionId: string;
  sessionId: string;
  pending?: PendingAskUser;
  answers?: AskUserAnswers;
}

interface PendingAskEntry {
  pending: PendingAskUser;
  resolve: (result: AskUserResult) => void;
  cleanup?: () => void;
}

export class AskUserManager extends EventEmitter {
  private readonly pendingMap = new Map<string, PendingAskEntry>();

  ask(sessionId: string, payload: AskUserPayload, signal?: AbortSignal): Promise<AskUserResult> {
    if (!Array.isArray(payload.questions) || payload.questions.length === 0) {
      return Promise.reject(new Error('ASK_USER_QUESTIONS_REQUIRED'));
    }

    const id = payload.id?.trim() || randomUUID();
    const questions: AskUserQuestionItem[] = payload.questions.map((q, idx) => {
      const text = typeof q.question === 'string' ? q.question.trim() : '';
      if (!text) {
        throw new Error(`ASK_USER_EMPTY_QUESTION:${idx}`);
      }
      const options = Array.isArray(q.options)
        ? q.options.filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0)
        : [];
      const item: AskUserQuestionItem = {
        id: q.id?.trim() || `q${idx + 1}`,
        question: text,
        options,
      };
      if (q.multiSelect !== undefined) item.multiSelect = Boolean(q.multiSelect);
      if (typeof q.recommendedIndex === 'number' && Number.isInteger(q.recommendedIndex) && q.recommendedIndex >= 0) {
        item.recommendedIndex = q.recommendedIndex;
      }
      return item;
    });

    const pending: PendingAskUser = {
      id,
      sessionId,
      title: payload.title?.trim() || 'Clarification needed',
      questions,
      createdAt: nowIso(),
    };

    if (signal?.aborted) {
      return Promise.resolve({
        questionId: id,
        status: 'aborted',
        answers: {},
      });
    }

    return new Promise<AskUserResult>(resolve => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const entry: PendingAskEntry = {
        pending,
        resolve,
        cleanup,
      };
      this.pendingMap.set(id, entry);

      if (signal) {
        onAbort = () => {
          const current = this.pendingMap.get(id);
          if (!current) return;
          this.pendingMap.delete(id);
          current.cleanup?.();
          const event: AskUserChangedEvent = {
            type: 'aborted',
            questionId: id,
            sessionId,
          };
          this.emit('changed', event);
          current.resolve({ questionId: id, status: 'aborted', answers: {} });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const event: AskUserChangedEvent = {
        type: 'asked',
        questionId: id,
        sessionId,
        pending,
      };
      this.emit('changed', event);
    });
  }

  answer(questionId: string, answers: AskUserAnswers): boolean {
    const entry = this.pendingMap.get(questionId);
    if (!entry) return false;
    this.pendingMap.delete(questionId);
    entry.cleanup?.();
    const copy: AskUserAnswers = { ...answers };
    const event: AskUserChangedEvent = {
      type: 'answered',
      questionId,
      sessionId: entry.pending.sessionId,
      answers: copy,
    };
    this.emit('changed', event);
    entry.resolve({
      questionId,
      status: 'answered',
      answers: copy,
    });
    return true;
  }

  skip(questionId: string): boolean {
    const entry = this.pendingMap.get(questionId);
    if (!entry) return false;
    this.pendingMap.delete(questionId);
    entry.cleanup?.();
    const event: AskUserChangedEvent = {
      type: 'skipped',
      questionId,
      sessionId: entry.pending.sessionId,
    };
    this.emit('changed', event);
    entry.resolve({
      questionId,
      status: 'skipped',
      answers: {},
    });
    return true;
  }

  getPending(questionId: string): PendingAskUser | undefined {
    return this.pendingMap.get(questionId)?.pending;
  }

  listPending(sessionId?: string): PendingAskUser[] {
    const all = [...this.pendingMap.values()].map(e => e.pending);
    if (!sessionId) return all;
    return all.filter(item => item.sessionId === sessionId);
  }

  cancelSession(sessionId: string): number {
    let count = 0;
    for (const [id, entry] of [...this.pendingMap.entries()]) {
      if (entry.pending.sessionId !== sessionId) continue;
      this.pendingMap.delete(id);
      entry.cleanup?.();
      this.emit('changed', {
        type: 'aborted',
        questionId: id,
        sessionId,
      } satisfies AskUserChangedEvent);
      entry.resolve({ questionId: id, status: 'aborted', answers: {} });
      count++;
    }
    return count;
  }
}

// ---------------------------------------------------------------------------
// Grantbound Capability Registration: Workflow Tools
// ---------------------------------------------------------------------------

export interface WorkflowCapabilitiesDeps {
  workflowStore: WorkflowStateStore;
  askUser: AskUserManager;
  workspace?: Workspace;
  runtime?: HarnessRuntime;
  model?: LanguageModel;
  store?: GrantboundStore;
  /** Optional override for `runEvaluatorSubagent` (useful in tests or custom wiring). */
  runEvaluator?: typeof runEvaluatorSubagent;
}

export interface EvaluatorCapabilityOutput {
  verdict: 'PASS' | 'FAIL';
  summary: string;
  findings: string[];
  turns?: number;
  text: string;
  provenance?: string[];
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Record<string, unknown>;
}

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

function resolveSessionId(input: Record<string, unknown>, context: ExecutionContext): string {
  // Prefer authenticated execution context.sessionId so an agent/subagent can never hijack another session's plan/steps/ask_user
  const fromCtx = (context as Record<string, unknown>).sessionId;
  if (typeof fromCtx === 'string' && fromCtx.trim()) return fromCtx.trim();
  const fromInput = str(input, 'sessionId').trim();
  if (fromInput) return fromInput;
  return 'default';
}

export function extractEvaluatorFindings(text: string): { summary: string; findings: string[] } {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0);
  const findings: string[] = [];
  for (const line of lines) {
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (bullet?.[1]) {
      findings.push(bullet[1].trim());
    }
  }
  const summaryLine =
    lines.find(l => /^(?:PASS|FAIL)\b/i.test(l))
    ?? lines[lines.length - 1]
    ?? 'No evaluator output.';
  return {
    summary: summaryLine.slice(0, 500),
    findings,
  };
}

export function registerWorkflowCapabilities(
  cup: Grantbound,
  deps: WorkflowCapabilitiesDeps,
): Capability[] {
  const planWrite = defineCapability({
    id: 'harness.plan.write',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'supported',
    description:
      'Create or update the current session implementation plan in Markdown and set its status to "draft" or "awaiting_approval" so the user can review and leave inline comments before execution.',
    risk: 'low',
    sideEffects: ['workflow_state_write'],
    reversibility: 'reversible',
    uiHints: { label: 'Write Plan', group: 'workflow', previewFormat: 'markdown' },
    inputSchema: {
      type: 'object',
      required: ['markdown'],
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID (defaults to current session).' },
        title: { type: 'string', description: 'Short plan title.' },
        markdown: { type: 'string', description: 'Full implementation plan in Markdown.' },
        status: {
          type: 'string',
          enum: ['draft', 'awaiting_approval'],
          description: 'Plan review status ("draft" while iterating, "awaiting_approval" when ready for user review).',
        },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const sessionId = resolveSessionId(rec, context);
      const markdown = str(rec, 'markdown');
      if (!markdown.trim()) {
        throw new Error('PLAN_MARKDOWN_REQUIRED');
      }
      const title = str(rec, 'title').trim() || undefined;
      const rawStatus = str(rec, 'status').trim();
      let status: PlanStatus | undefined;
      if (rawStatus) {
        if (rawStatus !== 'draft' && rawStatus !== 'awaiting_approval') {
          throw new Error(`PLAN_AGENT_STATUS_DENIED:${rawStatus} (agents may only set draft or awaiting_approval)`);
        }
        status = rawStatus;
      }
      return deps.workflowStore.savePlan(sessionId, {
        title,
        markdown,
        status: status ?? 'draft',
      });
    },
  });

  const planRead = defineCapability({
    id: 'harness.plan.read',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'supported',
    description:
      'Read the current session implementation plan Markdown, approval status, and any inline review comments left by the user.',
    risk: 'low',
    sideEffects: [],
    reversibility: 'reversible',
    uiHints: { label: 'Read Plan', group: 'workflow', previewFormat: 'markdown' },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID (defaults to current session).' },
        includeResolvedComments: { type: 'boolean', description: 'Include resolved inline comments (default true).' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const sessionId = resolveSessionId(rec, context);
      const includeResolved = rec.includeResolvedComments !== false;
      const plan = deps.workflowStore.getPlan(sessionId);
      if (!plan) {
        return { exists: false, sessionId, unresolvedComments: [] };
      }
      const unresolvedComments = plan.comments.filter(c => !c.resolved);
      return {
        exists: true,
        plan: includeResolved ? plan : { ...plan, comments: unresolvedComments },
        unresolvedComments,
      };
    },
  });

  const stepsUpdate = defineCapability({
    id: 'harness.steps.update',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'supported',
    description:
      'Update the live structured task checklist and current focus string for the active session so the user can track execution progress.',
    risk: 'low',
    sideEffects: ['workflow_state_write'],
    reversibility: 'reversible',
    uiHints: { label: 'Update Steps', group: 'workflow', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['steps'],
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID (defaults to current session).' },
        focus: { type: 'string', description: 'Short description of the current active focus.' },
        steps: {
          type: 'array',
          description: 'Ordered checklist of task steps.',
          items: {
            type: 'object',
            required: ['title', 'status'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'] },
              detail: { type: 'string' },
            },
          },
        },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const sessionId = resolveSessionId(rec, context);
      const rawSteps = Array.isArray(rec.steps) ? rec.steps : null;
      if (!rawSteps) {
        throw new Error('STEPS_ARRAY_REQUIRED');
      }
      const steps: SessionStep[] = rawSteps.map((raw, idx) => {
        const item = asRecord(raw);
        const title = str(item, 'title').trim();
        const status = str(item, 'status').trim() as StepStatus;
        if (!title) throw new Error(`STEP_TITLE_REQUIRED:${idx}`);
        if (!VALID_STEP_STATUSES.has(status)) throw new Error(`WORKFLOW_INVALID_STEP_STATUS:${status}`);
        const detail = str(item, 'detail').trim() || undefined;
        return {
          id: str(item, 'id').trim() || `step-${idx + 1}`,
          title,
          status,
          ...(detail ? { detail } : {}),
        };
      });
      const focus = str(rec, 'focus');
      const saved = deps.workflowStore.saveSteps(sessionId, steps, focus);
      const counts = {
        total: saved.steps.length,
        pending: saved.steps.filter(s => s.status === 'pending').length,
        in_progress: saved.steps.filter(s => s.status === 'in_progress').length,
        done: saved.steps.filter(s => s.status === 'done').length,
        skipped: saved.steps.filter(s => s.status === 'skipped').length,
        failed: saved.steps.filter(s => s.status === 'failed').length,
      };
      return { ...saved, counts };
    },
  });

  const askUserCap = defineCapability({
    id: 'harness.ask_user',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Pause the current turn to ask the user one or more structured multiple-choice or freeform clarifying questions and wait for their response.',
    risk: 'low',
    sideEffects: ['user_prompt'],
    reversibility: 'reversible',
    uiHints: { label: 'Ask User', group: 'workflow', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['questions'],
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID (defaults to current session).' },
        title: { type: 'string', description: 'Short heading for the question card.' },
        questions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['question'],
            properties: {
              id: { type: 'string' },
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
              multiSelect: { type: 'boolean' },
              recommendedIndex: { type: 'integer' },
            },
          },
        },
      },
    },
    handler: async (input: unknown, context: ExecutionContext) => {
      const rec = asRecord(input);
      const sessionId = resolveSessionId(rec, context);
      const title = str(rec, 'title').trim() || undefined;
      const rawQuestions = Array.isArray(rec.questions) ? rec.questions : [];
      const questions = rawQuestions.map(q => {
        const qr = asRecord(q);
        return {
          id: str(qr, 'id').trim() || undefined,
          question: str(qr, 'question'),
          options: Array.isArray(qr.options)
            ? qr.options.filter((o): o is string => typeof o === 'string')
            : [],
          ...(typeof qr.multiSelect === 'boolean' ? { multiSelect: qr.multiSelect } : {}),
          ...(typeof qr.recommendedIndex === 'number' ? { recommendedIndex: qr.recommendedIndex } : {}),
        };
      });
      return deps.askUser.ask(sessionId, { title, questions }, context.signal);
    },
  });

  const evaluatorRun = defineCapability({
    id: 'harness.evaluator.run',
    operation: 'execute',
    version: '1.0',
    sensitivity: 'confidential',
    schema: { type: 'object' },
    outputSchema: { type: 'object' },
    confirmation: 'none',
    idempotency: 'none',
    description:
      'Run the independent read-only Evaluator subagent to skeptically verify whether a task and acceptance criteria actually pass, returning a structured PASS/FAIL verdict with concrete findings.',
    risk: 'medium',
    sideEffects: ['subagent_spawn'],
    reversibility: 'reversible',
    uiHints: { label: 'Run Evaluator', group: 'workflow', previewFormat: 'json' },
    inputSchema: {
      type: 'object',
      required: ['goal'],
      properties: {
        goal: { type: 'string', description: 'Task goal or deliverable to independently verify.' },
        criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of concrete acceptance criteria to check.',
        },
        allowBash: { type: 'boolean', description: 'Allow the evaluator to execute test commands via workspace.bash (default false).' },
        maxTurns: { type: 'integer', description: 'Maximum evaluator turns (default 10).' },
      },
    },
    handler: async (input: unknown, context: ExecutionContext): Promise<EvaluatorCapabilityOutput> => {
      const rec = asRecord(input);
      const goal = str(rec, 'goal').trim();
      if (!goal) {
        throw new Error('EVALUATOR_GOAL_REQUIRED');
      }
      const criteria = Array.isArray(rec.criteria)
        ? rec.criteria.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        : [];
      const fullGoal = criteria.length > 0
        ? `${goal}\n\nAcceptance criteria:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
        : goal;

      const workspace = deps.workspace;
      const model = deps.model ?? deps.runtime?.model;
      const store = deps.store ?? deps.runtime?.store;
      if (!workspace) {
        throw new Error('EVALUATOR_WORKSPACE_NOT_CONFIGURED');
      }
      if (!model) {
        throw new Error('EVALUATOR_MODEL_NOT_CONFIGURED');
      }

      const actorId = context.actorId ?? CODER_SUBJECT_ID;
      const parentSubject = makeSubject(
        actorId,
        { role: actorId === CODER_SUBJECT_ID ? 'coder' : 'subagent', workspaceId: workspace.root },
        true,
      );
      const rawSessionId = (context as Record<string, unknown>).sessionId;
      const parentSessionId = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : undefined;
      const initialProvenance = Array.isArray(context.provenance) && context.provenance.length > 0
        ? [...context.provenance]
        : undefined;

      // Reject allowBash when the calling session/workspace is in a read-only mode (plan/explore/debug)
      let allowBash = rec.allowBash === true;
      if (allowBash) {
        if (deps.runtime?.approvalMode && isReadOnlyMode(deps.runtime.approvalMode)) {
          throw new Error('EVALUATOR_BASH_FORBIDDEN_IN_READONLY_MODE');
        }
        const bashDecision = await cup.authorize({
          subject: parentSubject,
          operation: 'execute',
          resource: { id: 'workspace.bash' },
          purpose: 'coding',
          context: {
            purpose: 'coding',
            workspace: workspace.root,
            ...(parentSessionId ? { sessionId: parentSessionId } : {}),
            provenance: initialProvenance ?? [],
          },
        });
        if (bashDecision.effect === 'deny') {
          throw new Error('EVALUATOR_BASH_DENIED_BY_POLICY');
        }
      }

      const parentApprovalCb = lookupActiveApprovalCallback(cup, parentSessionId);
      const approvalCallback = deps.runtime?.requestApproval && parentSessionId
        ? (req: Parameters<NonNullable<typeof parentApprovalCb>>[0]) =>
            deps.runtime!.requestApproval!(parentSessionId, req, context.signal)
        : parentApprovalCb;

      const runner = deps.runEvaluator ?? runEvaluatorSubagent;
      const result = await runner({
        workspace,
        grantbound: cup,
        model,
        store,
        checkpoints: deps.runtime?.checkpoints,
        secrets: deps.runtime?.secrets,
        runtime: deps.runtime,
        hooks: deps.runtime?.hooks,
        parentSubject,
        parentSessionId,
        initialProvenance,
        callbacks: approvalCallback ? { onApprovalRequired: approvalCallback } : undefined,
        goal: fullGoal,
        allowBash,
        maxTurns: typeof rec.maxTurns === 'number' && Number.isFinite(rec.maxTurns) ? Math.max(1, Math.trunc(rec.maxTurns)) : undefined,
        signal: context.signal,
      });

      const { summary, findings } = extractEvaluatorFindings(result.text);
      return {
        verdict: result.passed ? 'PASS' : 'FAIL',
        summary,
        findings,
        turns: result.turns,
        text: result.text,
        ...(result.provenance && result.provenance.length > 0 ? { provenance: result.provenance } : {}),
      };
    },
  });

  const capabilities: Capability[] = [planWrite, planRead, stepsUpdate, askUserCap, evaluatorRun];
  for (const cap of capabilities) {
    cup.register(cap);
  }
  return capabilities;
}
