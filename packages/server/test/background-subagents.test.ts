import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessSessionController, startHarnessServer } from '../src/index.js';

async function tmpDir(): Promise<string> {
  const dir = join(tmpdir(), `harness-srv-bgsub-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

test('Studio server defaults subagents to background so follow-up messages and parent cancel do not interrupt them', async () => {
  const dir = await tmpDir();
  let releaseWorker!: () => void;
  const workerGate = new Promise<void>(resolve => {
    releaseWorker = resolve;
  });

  let parentCalls = 0;
  const model = {
    async complete(messages: Array<{ role: string; content: string }>, tools: Array<{ name: string }>, signal?: AbortSignal) {
      // Subagent turn (does not have harness.subagent.run)
      if (!tools.some(t => t.name === 'harness.subagent.run')) {
        await workerGate;
        if (signal?.aborted) throw new Error('SUBAGENT_ABORTED');
        return { text: 'Background research finished cleanly.', toolCalls: [] };
      }

      parentCalls += 1;
      const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
      if (parentCalls === 1) {
        return {
          text: '',
          toolCalls: [{
            id: 'call-sub-1',
            name: 'harness.subagent.run',
            arguments: JSON.stringify({
              name: 'bg-researcher',
              goal: 'Research docs in background',
              prompt: 'You are a research subagent.',
              profile: 'research',
            }),
          }],
        };
      }
      if (parentCalls === 2) {
        return { text: 'Started bg-researcher in the background.', toolCalls: [] };
      }
      // Follow-up turn from user while bg-researcher is still running
      assert.match(lastUser, /Another question/);
      assert.match(lastUser, /bg-researcher/);
      return { text: 'Answered follow-up without interrupting bg-researcher.', toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: dir,
    approvalMode: 'autonomous',
    model,
  });
  const srv = await startHarnessServer(controller, { port: 0, host: '127.0.0.1' });
  const headers = {
    'content-type': 'application/json',
    'authorization': `Bearer ${srv.authToken}`,
  };

  try {
    const created = await controller.createSession({ title: 'BG Subagent Test', approvalMode: 'autonomous' });
    const sessionId = created.runId;

    // Start first turn: spawns bg-researcher in background and finishes promptly!
    const turn1 = controller.startMessage({ sessionId, prompt: 'Run researcher on docs' });
    const res1 = await turn1.promise;
    assert.equal(res1.stopReason, 'model_halt');
    assert.match(res1.text, /Started bg-researcher/);

    // Verify subagent is listed as running via HTTP API
    const runsRes = await fetch(`${srv.url}/api/subagent-runs?sessionId=${encodeURIComponent(sessionId)}`, { headers });
    assert.equal(runsRes.status, 200);
    const runsBody = (await runsRes.json()) as {
      runs: Array<{ runId: string; name: string; status: string; background: boolean; allow: string[] }>;
    };
    assert.equal(runsBody.runs.length, 1);
    const run = runsBody.runs[0]!;
    assert.equal(run.name, 'bg-researcher');
    assert.equal(run.status, 'running');
    assert.equal(run.background, true);
    assert.ok(run.allow.includes('web.fetch'));
    assert.ok(!run.allow.includes('workspace.bash'));

    // Send a second message in the same chat while subagent is STILL running!
    const turn2 = controller.startMessage({ sessionId, prompt: 'Another question while worker runs' });
    const res2 = await turn2.promise;
    assert.equal(res2.stopReason, 'model_halt');
    assert.match(res2.text, /without interrupting/);

    // Even calling cancelSession does NOT kill the background subagent
    controller.cancelSession(sessionId);
    assert.equal(controller.getSubagentRun(run.runId)?.status, 'running');

    // Now release the background worker and confirm it completes cleanly
    releaseWorker();
    const deadline = Date.now() + 5000;
    while (controller.getSubagentRun(run.runId)?.status === 'running' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }

    const detailRes = await fetch(`${srv.url}/api/subagent-runs/${encodeURIComponent(run.runId)}`, { headers });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as { run: { status: string; text?: string } };
    assert.equal(detail.run.status, 'completed');
    assert.match(detail.run.text ?? '', /Background research finished cleanly/);
  } finally {
    await srv.close();
    controller.close();
  }
});

test('POST /api/subagent-runs/:runId/cancel explicitly stops a running background subagent', async () => {
  const dir = await tmpDir();
  let parentTurn = 0;
  const model = {
    async complete(_messages: unknown, tools: Array<{ name: string }>, signal?: AbortSignal) {
      if (!tools.some(t => t.name === 'harness.subagent.run')) {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
        });
        return { text: 'unreachable', toolCalls: [] };
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return {
          text: '',
          toolCalls: [{
            id: 'call-stop-1',
            name: 'harness.subagent.run',
            arguments: JSON.stringify({
              name: 'stoppable-worker',
              goal: 'Long job',
              prompt: 'Work slowly',
              profile: 'readonly',
            }),
          }],
        };
      }
      return { text: 'Launched stoppable-worker.', toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: dir,
    approvalMode: 'autonomous',
    model,
  });
  const srv = await startHarnessServer(controller, { port: 0, host: '127.0.0.1' });
  const headers = {
    'content-type': 'application/json',
    'authorization': `Bearer ${srv.authToken}`,
  };

  try {
    const created = await controller.createSession({ title: 'Stop Subagent Test', approvalMode: 'autonomous' });
    await controller.startMessage({ sessionId: created.runId, prompt: 'Start worker' }).promise;

    const runs = controller.listSubagentRuns(created.runId);
    assert.equal(runs.length, 1);
    const runId = runs[0]!.runId;
    assert.equal(runs[0]!.status, 'running');

    const cancelRes = await fetch(`${srv.url}/api/subagent-runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      headers,
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as { cancelled: boolean };
    assert.equal(cancelBody.cancelled, true);

    const deadline = Date.now() + 5000;
    while (controller.getSubagentRun(runId)?.status === 'running' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(controller.getSubagentRun(runId)?.status, 'cancelled');
  } finally {
    await srv.close();
    controller.close();
  }
});
