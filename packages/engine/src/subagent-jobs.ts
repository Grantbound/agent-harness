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
  childSessionId?: string;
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

export type SubagentJobListener = (run: SubagentRunRecord) => void;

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
    allow: [...rec.allow],
    provenance: [...rec.provenance],
    delegationIds: [...rec.delegationIds],
    ...(rec.usage ? { usage: { ...rec.usage } } : {}),
    logs: rec.logs.map(l => ({ ...l })),
  };
}

/** Tracks live and recent subagent runs (both background and inline) with
 * independent AbortControllers so cancelling/interrupting a parent chat never
 * interrupts detached background subagents. */
export class SubagentJobManager {
  private readonly runs = new Map<string, InternalSubagentRun>();
  private readonly listeners = new Set<SubagentJobListener>();

  subscribe(listener: SubagentJobListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(rec: SubagentRunRecord): void {
    const snap = cloneRecord(rec);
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
      if (oldest) this.runs.delete(oldest.record.runId);
    }
  }

  createRun(options: {
    name: string;
    displayName?: string;
    subjectId: string;
    parentSessionId?: string;
    parentCallId?: string;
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
    patch?: Partial<Pick<SubagentRunRecord, 'turns' | 'activeTool' | 'childSessionId'>>,
  ): void {
    const item = this.runs.get(runId);
    if (!item) return;
    const now = new Date().toISOString();
    item.record.updatedAt = now;
    if (patch?.turns !== undefined) item.record.turns = patch.turns;
    if (patch && 'activeTool' in patch) item.record.activeTool = patch.activeTool;
    if (patch?.childSessionId) item.record.childSessionId = patch.childSessionId;
    item.record.logs.push({ at: now, ...entry });
    if (item.record.logs.length > MAX_LOGS_PER_RUN) {
      item.record.logs.splice(0, item.record.logs.length - MAX_LOGS_PER_RUN);
    }
    this.emit(item.record);
  }

  completeRun(
    runId: string,
    result: {
      childSessionId?: string;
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
    const now = new Date().toISOString();
    const isCancelled = result.cancelled || item.controller.signal.aborted || result.stopReason === 'aborted';
    item.record.status = isCancelled ? 'cancelled' : 'completed';
    item.record.updatedAt = now;
    item.record.finishedAt = now;
    item.record.activeTool = undefined;
    item.record.turns = result.turns;
    if (result.childSessionId) item.record.childSessionId = result.childSessionId;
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
