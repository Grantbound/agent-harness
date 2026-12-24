import { randomUUID } from 'node:crypto';
import type { TokenUsage } from './provider.js';

export type SubagentRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface SubagentRunLogEntry {
  at: string;
  kind: 'status' | 'tool_start' | 'tool_end' | 'progress' | 'error';
  summary: string;
  toolName?: string;
  status?: string;
}

export interface SubagentRunRecord {
  runId: string;
  name: string;
  displayName?: string;
  subjectId: string;
  parentSessionId?: string;
  parentCallId?: string;
  parentRunId?: string;
  childSessionId?: string;
  worktreePath?: string;
  model?: string;
  goal: string;
  allow: string[];
  background: boolean;
  status: SubagentRunStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  turns: number;
  stopReason?: string;
  activeTool?: string;
  text?: string;
  error?: string;
  provenance: string[];
  delegationIds: string[];
  usage?: TokenUsage;
  logs: SubagentRunLogEntry[];
}

export type SubagentJobRecord = SubagentRunRecord;

export type SubagentJobListener = (run: SubagentRunRecord) => void;

export interface SubagentJobManagerOptions {
  /** Optional persistence hook called whenever a subagent job is created or updated. */
  onPersist?: (job: SubagentJobRecord) => void;
  /** Optional persisted jobs to hydrate across restarts (e.g. from SQLite subagent_runs). */
  initialJobs?: SubagentJobRecord[];
}

export interface SubagentHierarchyNode {
  run: SubagentRunRecord;
  children: SubagentHierarchyNode[];
}

const MAX_LOGS_PER_RUN = 200;
const MAX_STORED_RUNS = 100;

interface InternalSubagentRun {
  record: SubagentRunRecord;
  controller: AbortController;
  donePromise?: Promise<SubagentRunRecord>;
  resolveDone?: (run: SubagentRunRecord) => void;
}

function cloneRecord(rec: SubagentRunRecord): SubagentRunRecord {
  return {
    ...rec,
    allow: Array.isArray(rec.allow) ? [...rec.allow] : [],
    provenance: Array.isArray(rec.provenance) ? [...rec.provenance] : [],
    delegationIds: Array.isArray(rec.delegationIds) ? [...rec.delegationIds] : [],
    ...(rec.usage ? { usage: { ...rec.usage } } : {}),
    logs: Array.isArray(rec.logs) ? rec.logs.map(l => ({ ...l })) : [],
  };
}

/** Tracks live and recent subagent runs (both background and inline) with
 * independent AbortControllers so cancelling/interrupting a parent chat never
 * interrupts detached background subagents. */
export class SubagentJobManager {
  private readonly runs = new Map<string, InternalSubagentRun>();
  private readonly listeners = new Set<SubagentJobListener>();
  private readonly steerQueues = new Map<string, string[]>();
  private readonly onPersist?: (job: SubagentJobRecord) => void;

  constructor(options?: SubagentJobManagerOptions) {
    this.onPersist = options?.onPersist;
    if (Array.isArray(options?.initialJobs)) {
      for (const job of options.initialJobs) {
        if (!job || typeof job.runId !== 'string' || !job.runId) continue;
        this.runs.set(job.runId, {
          record: cloneRecord(job),
          controller: new AbortController(),
        });
      }
      this.trimOldRuns();
    }
  }

  subscribe(listener: SubagentJobListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(rec: SubagentRunRecord): void {
    const snap = cloneRecord(rec);
    if (this.onPersist) {
      try {
        this.onPersist(snap);
      } catch {
        // never let a persistence hook break subagent execution
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // never let a listener break subagent execution
      }
    }
  }

  private trimOldRuns(): void {
    if (this.runs.size <= MAX_STORED_RUNS) return;
    const finished = [...this.runs.values()]
      .filter(item => item.record.status !== 'running')
      .sort((a, b) => a.record.updatedAt.localeCompare(b.record.updatedAt));
    while (this.runs.size > MAX_STORED_RUNS && finished.length > 0) {
      const oldest = finished.shift();
      if (oldest) {
        this.runs.delete(oldest.record.runId);
        this.steerQueues.delete(oldest.record.runId);
      }
    }
  }

  createRun(options: {
    name: string;
    displayName?: string;
    subjectId: string;
    parentSessionId?: string;
    parentCallId?: string;
    parentRunId?: string;
    childSessionId?: string;
    worktreePath?: string;
    model?: string;
    goal: string;
    allow: string[];
    background: boolean;
  }): { runId: string; record: SubagentRunRecord; controller: AbortController } {
    const now = new Date().toISOString();
    const runId = `sub_${randomUUID().slice(0, 12)}`;
    const controller = new AbortController();
    const record: SubagentRunRecord = {
      runId,
      name: options.name,
      ...(options.displayName ? { displayName: options.displayName } : {}),
      subjectId: options.subjectId,
      ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
      ...(options.parentCallId ? { parentCallId: options.parentCallId } : {}),
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      ...(options.childSessionId ? { childSessionId: options.childSessionId } : {}),
      ...(options.worktreePath ? { worktreePath: options.worktreePath } : {}),
      ...(options.model ? { model: options.model } : {}),
      goal: options.goal,
      allow: [...options.allow],
      background: options.background,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      turns: 0,
      provenance: [],
      delegationIds: [],
      logs: [
        {
          at: now,
          kind: 'status',
          summary: options.background ? 'Started in background' : 'Started',
        },
      ],
    };

    let resolveDone!: (run: SubagentRunRecord) => void;
    const donePromise = new Promise<SubagentRunRecord>(resolve => {
      resolveDone = resolve;
    });

    this.runs.set(runId, { record, controller, donePromise, resolveDone });
    this.trimOldRuns();
    this.emit(record);
    return { runId, record: cloneRecord(record), controller };
  }

  appendLog(
    runId: string,
    entry: Omit<SubagentRunLogEntry, 'at'>,
    patch?: Partial<Pick<SubagentRunRecord, 'turns' | 'activeTool' | 'childSessionId' | 'worktreePath' | 'model'>>,
  ): void {
    const item = this.runs.get(runId);
    if (!item) return;
    const now = new Date().toISOString();
    item.record.updatedAt = now;
    if (patch?.turns !== undefined) item.record.turns = patch.turns;
    if (patch && 'activeTool' in patch) item.record.activeTool = patch.activeTool;
    if (patch?.childSessionId) item.record.childSessionId = patch.childSessionId;
    if (patch?.worktreePath) item.record.worktreePath = patch.worktreePath;
    if (patch?.model) item.record.model = patch.model;
    item.record.logs.push({ at: now, ...entry });
    if (item.record.logs.length > MAX_LOGS_PER_RUN) {
      item.record.logs.splice(0, item.record.logs.length - MAX_LOGS_PER_RUN);
    }
    this.emit(item.record);
  }

  /** Queue a soft-steering message to be injected before the subagent's next model turn. */
  enqueueSteer(runId: string, message: string): boolean {
    const item = this.runs.get(runId);
    const trimmed = typeof message === 'string' ? message.trim() : '';
    if (!item || item.record.status !== 'running' || !trimmed) return false;
    let queue = this.steerQueues.get(runId);
    if (!queue) {
      queue = [];
      this.steerQueues.set(runId, queue);
    }
    queue.push(trimmed);
    const now = new Date().toISOString();
    item.record.updatedAt = now;
    item.record.logs.push({
      at: now,
      kind: 'status',
      summary: `Steer queued: ${trimmed.length > 160 ? `${trimmed.slice(0, 160)}…` : trimmed}`,
    });
    if (item.record.logs.length > MAX_LOGS_PER_RUN) {
      item.record.logs.splice(0, item.record.logs.length - MAX_LOGS_PER_RUN);
    }
    this.emit(item.record);
    return true;
  }

  /** Drain all pending soft-steering messages for a subagent run in FIFO order. */
  drainSteer(runId: string): string[] {
    const queue = this.steerQueues.get(runId);
    if (!queue || queue.length === 0) return [];
    this.steerQueues.delete(runId);
    return [...queue];
  }

  completeRun(
    runId: string,
    result: {
      childSessionId?: string;
      worktreePath?: string;
      model?: string;
      turns: number;
      stopReason?: string;
      text?: string;
      provenance?: string[];
      delegationIds?: string[];
      usage?: TokenUsage;
      cancelled?: boolean;
    },
  ): SubagentRunRecord | undefined {
    const item = this.runs.get(runId);
    if (!item) return undefined;
    this.steerQueues.delete(runId);
    const now = new Date().toISOString();
    const isCancelled = result.cancelled || item.controller.signal.aborted || result.stopReason === 'aborted';
    item.record.status = isCancelled ? 'cancelled' : 'completed';
    item.record.updatedAt = now;
    item.record.finishedAt = now;
    item.record.activeTool = undefined;
    item.record.turns = result.turns;
    if (result.childSessionId) item.record.childSessionId = result.childSessionId;
    if (result.worktreePath) item.record.worktreePath = result.worktreePath;
    if (result.model) item.record.model = result.model;
    if (result.stopReason) item.record.stopReason = result.stopReason;
    if (result.text !== undefined) item.record.text = result.text;
    if (result.provenance) item.record.provenance = [...new Set(result.provenance)];
    if (result.delegationIds) item.record.delegationIds = [...result.delegationIds];
    if (result.usage) item.record.usage = { ...result.usage };
    item.record.logs.push({
      at: now,
      kind: 'status',
      summary: isCancelled
        ? `Cancelled after ${result.turns} turn(s)`
        : `Finished in ${result.turns} turn(s) (${result.stopReason ?? 'completed'})`,
    });
    if (item.record.logs.length > MAX_LOGS_PER_RUN) {
      item.record.logs.splice(0, item.record.logs.length - MAX_LOGS_PER_RUN);
    }
    const snap = cloneRecord(item.record);
    this.emit(item.record);
    item.resolveDone?.(snap);
    return snap;
  }

  failRun(runId: string, err: unknown): SubagentRunRecord | undefined {
    const item = this.runs.get(runId);
    if (!item) return undefined;
    this.steerQueues.delete(runId);
    const now = new Date().toISOString();
    const message = err instanceof Error ? err.message : String(err);
    const isCancelled = item.controller.signal.aborted;
    item.record.status = isCancelled ? 'cancelled' : 'failed';
    item.record.updatedAt = now;
    item.record.finishedAt = now;
    item.record.activeTool = undefined;
    item.record.error = message;
    item.record.logs.push({
      at: now,
      kind: isCancelled ? 'status' : 'error',
      summary: isCancelled ? 'Cancelled' : `Failed: ${message}`,
    });
    if (item.record.logs.length > MAX_LOGS_PER_RUN) {
      item.record.logs.splice(0, item.record.logs.length - MAX_LOGS_PER_RUN);
    }
    const snap = cloneRecord(item.record);
    this.emit(item.record);
    item.resolveDone?.(snap);
    return snap;
  }

  get(runId: string): SubagentRunRecord | undefined {
    const item = this.runs.get(runId);
    return item ? cloneRecord(item.record) : undefined;
  }

  findLatestByName(name: string, parentSessionId?: string): SubagentRunRecord | undefined {
    const matches = this.list({ parentSessionId, name });
    return matches[0];
  }

  list(filter?: { parentSessionId?: string; name?: string; status?: SubagentRunStatus }): SubagentRunRecord[] {
    const out: SubagentRunRecord[] = [];
    for (const item of this.runs.values()) {
      if (filter?.parentSessionId && item.record.parentSessionId !== filter.parentSessionId) continue;
      if (filter?.name && item.record.name !== filter.name) continue;
      if (filter?.status && item.record.status !== filter.status) continue;
      out.push(cloneRecord(item.record));
    }
    // Running first, then newest startedAt descending
    out.sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return b.startedAt.localeCompare(a.startedAt);
    });
    return out;
  }

  /** Build a parent-child structured tree of subagent runs keyed by `parentRunId`. */
  getHierarchyTree(filter?: { parentSessionId?: string }): SubagentHierarchyNode[] {
    const runs = this.list(filter);
    const byId = new Map<string, SubagentHierarchyNode>();
    for (const run of runs) {
      byId.set(run.runId, { run, children: [] });
    }

    const roots: SubagentHierarchyNode[] = [];
    const attached = new Set<string>();

    for (const run of runs) {
      const node = byId.get(run.runId)!;
      const parentId = run.parentRunId;
      if (parentId && parentId !== run.runId && byId.has(parentId)) {
        byId.get(parentId)!.children.push(node);
        attached.add(run.runId);
      } else {
        roots.push(node);
      }
    }

    // Cycle safety: any node not reachable from a root (e.g. mutual parentRunId cycle) is promoted to roots
    const reachable = new Set<string>();
    const visit = (node: SubagentHierarchyNode) => {
      if (reachable.has(node.run.runId)) return;
      reachable.add(node.run.runId);
      for (const child of node.children) visit(child);
    };
    for (const root of roots) visit(root);
    for (const run of runs) {
      if (!reachable.has(run.runId) && attached.has(run.runId)) {
        const node = byId.get(run.runId)!;
        roots.push(node);
        visit(node);
      }
    }

    return roots;
  }

  /** Wait for a subagent run to finish without ever aborting the subagent if waitSignal aborts. */
  async waitFor(
    runId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ run: SubagentRunRecord; timedOut: boolean; waitAborted: boolean } | undefined> {
    const item = this.runs.get(runId);
    if (!item) return undefined;
    if (item.record.status !== 'running' || !item.donePromise) {
      return { run: cloneRecord(item.record), timedOut: false, waitAborted: false };
    }
    const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 30_000, 120_000));
    return new Promise(resolve => {
      let settled = false;
      const finish = (timedOut: boolean, waitAborted: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        const latest = this.get(runId) ?? cloneRecord(item.record);
        resolve({ run: latest, timedOut, waitAborted });
      };
      const timer = setTimeout(() => finish(true, false), timeoutMs);
      const onAbort = () => finish(false, true);
      if (options?.signal) {
        if (options.signal.aborted) {
          finish(false, true);
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      void item.donePromise!.then(() => finish(false, false));
    });
  }

  cancel(runId: string): boolean {
    const item = this.runs.get(runId);
    if (!item || item.record.status !== 'running') return false;
    item.controller.abort();
    const now = new Date().toISOString();
    item.record.updatedAt = now;
    item.record.logs.push({ at: now, kind: 'status', summary: 'Cancellation requested…' });
    this.emit(item.record);
    return true;
  }

  cancelAll(parentSessionId?: string): number {
    let count = 0;
    for (const item of this.runs.values()) {
      if (parentSessionId && item.record.parentSessionId !== parentSessionId) continue;
      if (item.record.status === 'running') {
        if (this.cancel(item.record.runId)) count += 1;
      }
    }
    return count;
  }
}
