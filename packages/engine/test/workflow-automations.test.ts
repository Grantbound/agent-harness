import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createHarnessCup, allowCapabilitiesFor } from '../src/host.js';
import type { LanguageModel } from '../src/provider.js';
import {
  DEFAULT_MODEL_PRICING,
  computeContextFill,
  estimateUsageCost,
  getModelContextWindow,
} from '../src/pricing.js';
import {
  AutomationScheduler,
  AutomationStore,
  SCHEDULE_CAPABILITIES,
  getNextCronDate,
  parseCronExpression,
  registerScheduleCapabilities,
} from '../src/scheduler.js';
import { Workspace } from '../src/workspace.js';
import {
  AskUserManager,
  WORKFLOW_CAPABILITIES,
  WORKFLOW_MODE_NAMES,
  WorkflowStateStore,
  applyWorkflowMode,
  buildWorkflowModePolicies,
  clearWorkflowMode,
  registerWorkflowCapabilities,
} from '../src/workflow-tools.js';

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

const dummyModel: LanguageModel = {
  async complete() {
    return { text: 'PASS\n- All checks green', toolCalls: [] };
  },
};

// ---------------------------------------------------------------------------
// 1. Workflow Mode Policies (Pure Grantbound, Zero Ad-Hoc Bypasses)
// ---------------------------------------------------------------------------

test('WORKFLOW_MODE_NAMES and buildWorkflowModePolicies enforce plan/explore/debug purely via Grantbound', async () => {
  assert.deepEqual(
    [...WORKFLOW_MODE_NAMES],
    ['ask', 'allowlist', 'autonomous', 'turbo', 'plan', 'explore', 'debug'],
  );

  const root = await makeTempDir('wf-policy');
  try {
    const workspace = new Workspace(root);
    await workspace.writeText('hello.txt', 'world\n');
    const { grantbound, coder } = createHarnessCup(workspace, { approvalMode: 'autonomous' });
    const wfStore = new WorkflowStateStore(':memory:');
    const askUser = new AskUserManager();
    const caps = registerWorkflowCapabilities(grantbound, { workflowStore: wfStore, askUser, workspace, model: dummyModel });
    allowCapabilitiesFor(grantbound, coder.id, caps.map(c => c.id), { allowDelegate: true });

    // Every generated policy must stay below Priority-50 external-input guardrails
    for (const mode of WORKFLOW_MODE_NAMES) {
      const pols = buildWorkflowModePolicies(mode, { subjectId: coder.id });
      for (const p of pols) {
        assert.ok(p.priority < 50, `mode ${mode} policy ${p.id} priority ${p.priority} must be < 50`);
      }
    }

    // Apply session-scoped 'plan' mode
    applyWorkflowMode(grantbound, 'plan', { subjectId: coder.id, sessionId: 'sess-plan' });

    // Allowed in plan mode: workspace.read + harness.plan.* + harness.steps.update + harness.ask_user
    for (const capId of ['workspace.read', 'harness.plan.write', 'harness.plan.read', 'harness.steps.update', 'harness.ask_user']) {
      const dec = await grantbound.authorize({
        subject: coder,
        operation: 'execute',
        resource: { id: capId },
        context: { purpose: 'coding', sessionId: 'sess-plan' },
      });
      assert.equal(dec.effect, 'allow', `${capId} should be allowed in plan mode`);
      assert.equal(dec.obligations.length, 0, `${capId} should not require confirmation in plan mode`);
    }

    // Denied in plan mode: mutating workspace writes & bash
    for (const capId of ['workspace.write', 'workspace.edit', 'workspace.revert', 'workspace.bash', 'workspace.exec']) {
      const dec = await grantbound.authorize({
        subject: coder,
        operation: 'execute',
        resource: { id: capId },
        context: { purpose: 'coding', sessionId: 'sess-plan' },
      });
      assert.equal(dec.effect, 'deny', `${capId} should be denied in plan mode`);
      assert.equal(dec.reasonCode, 'EXPLICIT_DENY');
    }

    // Unrelated session is unaffected by sess-plan's deny policies
    const otherSessDec = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.write' },
      context: { purpose: 'coding', sessionId: 'sess-other' },
    });
    assert.equal(otherSessDec.effect, 'allow');

    // Debug mode with explicitlyApprovedCapabilities still requires explicit Grantbound confirmation
    applyWorkflowMode(grantbound, 'debug', {
      subjectId: coder.id,
      sessionId: 'sess-debug',
      explicitlyApprovedCapabilities: ['workspace.bash'],
    });
    const debugBash = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.bash' },
      context: { purpose: 'coding', sessionId: 'sess-debug' },
    });
    assert.equal(debugBash.effect, 'allow');
    assert.ok(
      debugBash.obligations.some(o => o.type === 'require_confirmation' || o.type === 'human_review'),
      'explicitly approved mutation in debug mode must still carry confirmation obligation',
    );
    const debugWrite = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.write' },
      context: { purpose: 'coding', sessionId: 'sess-debug' },
    });
    assert.equal(debugWrite.effect, 'deny');

    // Clearing workflow mode restores base permissions
    clearWorkflowMode(grantbound, { subjectId: coder.id, sessionId: 'sess-plan' });
    const afterClear = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'workspace.write' },
      context: { purpose: 'coding', sessionId: 'sess-plan' },
    });
    assert.equal(afterClear.effect, 'allow');

    wfStore.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. WorkflowStateStore SQLite Persistence (Plans, Inline Comments, Steps)
// ---------------------------------------------------------------------------

test('WorkflowStateStore persists plans, inline comments, and steps in SQLite', async () => {
  const root = await makeTempDir('wf-store');
  const dbPath = join(root, '.harness', 'grantbound.db');
  try {
    const store1 = new WorkflowStateStore(dbPath);
    const events: string[] = [];
    store1.on('planChanged', () => events.push('plan'));
    store1.on('stepsChanged', () => events.push('steps'));

    const saved = store1.savePlan('s1', {
      title: 'Refactor Auth',
      markdown: '# Plan\n1. Add PKCE\n2. Add tests\n',
      status: 'awaiting_approval',
    });
    assert.equal(saved.sessionId, 's1');
    assert.equal(saved.status, 'awaiting_approval');
    assert.equal(saved.comments.length, 0);

    const c1 = store1.addPlanComment('s1', {
      lineStart: 2,
      lineEnd: 2,
      quote: '1. Add PKCE',
      body: 'Use S256 challenge method',
    });
    const c2 = store1.addPlanComment('s1', {
      lineStart: 3,
      body: 'Cover refresh token rotation',
    });
    assert.equal(c1.resolved, false);
    assert.equal(c2.lineEnd, 3);

    const resolvedC1 = store1.resolvePlanComment('s1', c1.id, true);
    assert.equal(resolvedC1?.resolved, true);

    // Updating markdown preserves existing comments
    const updatedPlan = store1.savePlan('s1', {
      markdown: '# Plan v2\n1. Add PKCE S256\n2. Add refresh tests\n',
    });
    assert.equal(updatedPlan.comments.length, 2);
    assert.equal(updatedPlan.title, 'Refactor Auth');

    const approved = store1.setPlanStatus('s1', 'approved');
    assert.equal(approved?.status, 'approved');

    // Steps persistence
    const stepsState = store1.saveSteps(
      's1',
      [
        { id: 'st-1', title: 'Read code', status: 'done' },
        { id: 'st-2', title: 'Write PKCE helper', status: 'in_progress', detail: 'auth.ts' },
        { id: 'st-3', title: 'Run tests', status: 'pending' },
      ],
      'Implementing PKCE S256',
    );
    assert.equal(stepsState.steps.length, 3);
    assert.equal(stepsState.focus, 'Implementing PKCE S256');
    assert.ok(events.includes('plan'));
    assert.ok(events.includes('steps'));
    store1.close();

    // Reopen from disk via injected DatabaseSync to verify durability & shared DB support
    const rawDb = new DatabaseSync(dbPath);
    const store2 = new WorkflowStateStore(rawDb);
    const reloadedPlan = store2.getPlan('s1');
    assert.ok(reloadedPlan);
    assert.equal(reloadedPlan.status, 'approved');
    assert.equal(reloadedPlan.comments.length, 2);
    assert.equal(reloadedPlan.comments[0]?.resolved, true);
    assert.equal(reloadedPlan.comments[1]?.body, 'Cover refresh token rotation');

    assert.equal(store2.deletePlanComment('s1', c2.id), true);
    assert.equal(store2.getPlan('s1')?.comments.length, 1);

    const reloadedSteps = store2.getSteps('s1');
    assert.ok(reloadedSteps);
    assert.equal(reloadedSteps.focus, 'Implementing PKCE S256');
    assert.equal(reloadedSteps.steps[1]?.detail, 'auth.ts');

    // Closing store2 should NOT close externally-owned rawDb
    store2.close();
    const row = rawDb.prepare('SELECT COUNT(*) as cnt FROM session_plans').get() as { cnt: number };
    assert.equal(Number(row.cnt), 1);
    rawDb.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. AskUserManager (ask / answer / skip / abort / events)
// ---------------------------------------------------------------------------

test('AskUserManager handles ask, answer, skip, abort, and changed events', async () => {
  const manager = new AskUserManager();
  const changedTypes: string[] = [];
  manager.on('changed', ev => changedTypes.push(ev.type));

  // Answer flow
  const p1 = manager.ask('sess-1', {
    title: 'Database Choice',
    questions: [
      {
        id: 'db',
        question: 'Which database should we use?',
        options: ['SQLite', 'PostgreSQL'],
        recommendedIndex: 0,
      },
    ],
  });
  const pending1 = manager.listPending('sess-1');
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0]?.title, 'Database Choice');
  assert.equal(manager.answer(pending1[0]!.id, { db: 'SQLite' }), true);
  const r1 = await p1;
  assert.equal(r1.status, 'answered');
  assert.deepEqual(r1.answers, { db: 'SQLite' });
  assert.equal(manager.listPending('sess-1').length, 0);

  // Skip flow
  const p2 = manager.ask('sess-1', {
    questions: [{ question: 'Any extra constraints?', options: ['None', 'Strict'] }],
  });
  const pending2 = manager.listPending('sess-1')[0]!;
  assert.equal(manager.skip(pending2.id), true);
  const r2 = await p2;
  assert.equal(r2.status, 'skipped');
  assert.deepEqual(r2.answers, {});

  // Abort flow
  const ac = new AbortController();
  const p3 = manager.ask(
    'sess-2',
    { questions: [{ question: 'Proceed?', options: ['Yes', 'No'] }] },
    ac.signal,
  );
  assert.equal(manager.listPending('sess-2').length, 1);
  ac.abort();
  const r3 = await p3;
  assert.equal(r3.status, 'aborted');
  assert.equal(manager.listPending('sess-2').length, 0);

  assert.deepEqual(changedTypes, ['asked', 'answered', 'asked', 'skipped', 'asked', 'aborted']);
});

// ---------------------------------------------------------------------------
// 4. Workflow Grantbound Capabilities (plan.write, plan.read, steps.update, ask_user, evaluator.run)
// ---------------------------------------------------------------------------

test('registerWorkflowCapabilities executes plan, steps, ask_user, and evaluator through Grantbound', async () => {
  const root = await makeTempDir('wf-caps');
  try {
    const workspace = new Workspace(root);
    const { grantbound, coder } = createHarnessCup(workspace, { approvalMode: 'autonomous' });
    const wfStore = new WorkflowStateStore(':memory:');
    const askUser = new AskUserManager();

    let evaluatorCalledGoal = '';
    const caps = registerWorkflowCapabilities(grantbound, {
      workflowStore: wfStore,
      askUser,
      workspace,
      model: dummyModel,
      runEvaluator: async opts => {
        evaluatorCalledGoal = opts.goal;
        return {
          name: 'evaluator',
          text: 'PASS — All acceptance criteria verified.\n- Checked parser edge cases\n- Verified SQLite schema',
          passed: true,
          turns: 2,
          stopReason: 'completed',
          sessionId: 'eval-sess',
          subjectId: 'agent:sub:evaluator',
          delegationIds: [],
          provenance: [],
        };
      },
    });
    assert.deepEqual(caps.map(c => c.id), [...WORKFLOW_CAPABILITIES]);
    allowCapabilitiesFor(grantbound, coder.id, caps.map(c => c.id));

    // harness.plan.write
    const writeRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.plan.write',
      input: { title: 'Wave 1 Plan', markdown: '# Wave 1\n- Step A', status: 'awaiting_approval' },
      purpose: 'coding',
      context: { purpose: 'coding', sessionId: 'chat-42' },
    });
    assert.equal(writeRes.receipt.status, 'succeeded');

    // Agent cannot self-approve a plan (blocked by Grantbound schema validation)
    const selfApprove = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.plan.write',
      input: { markdown: '# Hacked', status: 'approved' },
      purpose: 'coding',
      context: { purpose: 'coding', sessionId: 'chat-42' },
    });
    assert.equal(selfApprove.receipt.status, 'denied');

    // Add an inline comment as user and read via harness.plan.read
    wfStore.addPlanComment('chat-42', { lineStart: 2, body: 'Add unit tests for Step A' });
    const readRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.plan.read',
      input: {},
      purpose: 'coding',
      context: { purpose: 'coding', sessionId: 'chat-42' },
    });
    assert.equal(readRes.receipt.status, 'succeeded');
    const readData = readRes.result as { exists: boolean; unresolvedComments: Array<{ body: string }> };
    assert.equal(readData.exists, true);
    assert.equal(readData.unresolvedComments[0]?.body, 'Add unit tests for Step A');

    // harness.steps.update
    const stepsRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.steps.update',
      input: {
        focus: 'Writing tests',
        steps: [
          { title: 'Implement module', status: 'done' },
          { title: 'Write tests', status: 'in_progress' },
        ],
      },
      purpose: 'coding',
      context: { purpose: 'coding', sessionId: 'chat-42' },
    });
    assert.equal(stepsRes.receipt.status, 'succeeded');
    const stepsData = stepsRes.result as { counts: { total: number; done: number; in_progress: number } };
    assert.equal(stepsData.counts.total, 2);
    assert.equal(stepsData.counts.done, 1);
    assert.equal(stepsData.counts.in_progress, 1);

    // harness.ask_user
    const askPromise = grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.ask_user',
      input: {
        title: 'API Style',
        questions: [{ id: 'style', question: 'REST or RPC?', options: ['REST', 'RPC'] }],
      },
      purpose: 'coding',
      context: { purpose: 'coding', sessionId: 'chat-42' },
    });
    // Wait a tick for ask_user handler to register pending question
    await new Promise(r => setImmediate(r));
    const pending = askUser.listPending('chat-42');
    assert.equal(pending.length, 1);
    askUser.answer(pending[0]!.id, { style: 'REST' });
    const askRes = await askPromise;
    assert.equal(askRes.receipt.status, 'succeeded');
    assert.deepEqual((askRes.result as { answers: Record<string, string> }).answers, { style: 'REST' });

    // harness.evaluator.run
    const evalRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.evaluator.run',
      input: {
        goal: 'Verify workflow module',
        criteria: ['All unit tests pass', 'Zero ad-hoc bypasses'],
      },
      purpose: 'coding',
      context: { purpose: 'coding', sessionId: 'chat-42' },
    });
    assert.equal(evalRes.receipt.status, 'succeeded');
    assert.ok(evaluatorCalledGoal.includes('All unit tests pass'));
    const evalData = evalRes.result as { verdict: string; findings: string[] };
    assert.equal(evalData.verdict, 'PASS');
    assert.equal(evalData.findings.length, 2);

    wfStore.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Cron Expression Parser & IANA Timezone Evaluation
// ---------------------------------------------------------------------------

test('parseCronExpression and getNextCronDate evaluate steps, ranges, lists, and IANA timezones accurately', () => {
  const parsed = parseCronExpression('*/15 9-17 * * 1,3,5');
  assert.deepEqual([...parsed.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...parsed.hours], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual([...parsed.daysOfWeek], [1, 3, 5]);

  // Day-of-week 7 maps to Sunday (0)
  const sun = parseCronExpression('0 8 * * 7');
  assert.deepEqual([...sun.daysOfWeek], [0]);

  // Rejects unsupported '?' and invalid field counts
  assert.throws(() => parseCronExpression('0 9 ? * MON'), /CRON_UNSUPPORTED_FIELD/);
  assert.throws(() => parseCronExpression('0 9 * *'), /CRON_INVALID_EXPRESSION/);
  assert.throws(() => getNextCronDate('0 0 31 2 *', new Date('2026-01-01T00:00:00Z'), 'UTC'), /CRON_NO_NEXT_DATE/);

  // UTC weekday 9:00 AM: 2026-06-05 is Friday; after 09:00 UTC -> Monday 2026-06-08T09:00:00Z
  const nextWeekdayUtc = getNextCronDate('0 9 * * 1-5', new Date('2026-06-05T09:00:00Z'), 'UTC');
  assert.equal(nextWeekdayUtc.toISOString(), '2026-06-08T09:00:00.000Z');

  // America/New_York during EDT (UTC-4): 09:00 local = 13:00 UTC
  const nextNySummer = getNextCronDate('0 9 * * *', new Date('2026-07-01T12:00:00Z'), 'America/New_York');
  assert.equal(nextNySummer.toISOString(), '2026-07-01T13:00:00.000Z');

  // America/New_York during EST (UTC-5): 09:00 local = 14:00 UTC
  const nextNyWinter = getNextCronDate('0 9 * * *', new Date('2026-01-15T12:00:00Z'), 'America/New_York');
  assert.equal(nextNyWinter.toISOString(), '2026-01-15T14:00:00.000Z');

  // DST Spring Forward in America/New_York (2026-03-08: 02:00 jumps to 03:00 EDT)
  // Cron for 03:30 local on 2026-03-08 should land at 07:30 UTC (EDT = UTC-4)
  const nextDstSpring = getNextCronDate('30 3 * * *', new Date('2026-03-08T06:00:00Z'), 'America/New_York');
  assert.equal(nextDstSpring.toISOString(), '2026-03-08T07:30:00.000Z');

  // Asia/Tokyo (UTC+9): 09:00 JST = 00:00 UTC
  const nextTokyo = getNextCronDate('0 9 * * *', new Date('2026-05-01T23:30:00Z'), 'Asia/Tokyo');
  assert.equal(nextTokyo.toISOString(), '2026-05-02T00:00:00.000Z');

  // Fractional timezone Asia/Kolkata (UTC+5:30): 09:00 IST = 03:30 UTC
  const nextKolkata = getNextCronDate('0 9 * * *', new Date('2026-05-01T03:00:00Z'), 'Asia/Kolkata');
  assert.equal(nextKolkata.toISOString(), '2026-05-01T03:30:00.000Z');
});

// ---------------------------------------------------------------------------
// 6. AutomationStore, AutomationScheduler & Schedule Capabilities
// ---------------------------------------------------------------------------

test('AutomationScheduler executes one-off and recurring cron automations, supports pause/resume and runNow', async () => {
  let now = new Date('2026-06-01T08:00:00Z');
  const store = new AutomationStore(':memory:');
  const triggered: Array<{ id: string; prompt: string }> = [];

  const scheduler = new AutomationScheduler({
    store,
    now: () => now,
    pollIntervalMs: 50,
    onTrigger: async automation => {
      triggered.push({ id: automation.id, prompt: automation.prompt });
      if (automation.name === 'Flaky One-Off') {
        throw new Error('simulated failure');
      }
      return {
        summary: `Completed ${automation.name}`,
        scopedAllowlistJson: JSON.stringify([{ capabilityId: 'workspace.bash', prefix: 'npm test' }]),
      };
    },
  });

  // 1. One-off automation due at 08:30
  const oneOff = store.create({
    name: 'One-Off Check',
    prompt: 'Run dependency audit',
    scheduleType: 'one_off',
    fireAt: '2026-06-01T08:30:00Z',
    timeZone: 'UTC',
    now,
  });
  assert.equal(oneOff.nextRunAt, '2026-06-01T08:30:00.000Z');

  // 2. Recurring hourly automation (at :00 every hour)
  const recurring = store.create({
    name: 'Hourly Health',
    prompt: 'Check build health',
    scheduleType: 'cron',
    cronExpression: '0 * * * *',
    timeZone: 'UTC',
    worktree: true,
    now,
  });
  assert.equal(recurring.nextRunAt, '2026-06-01T09:00:00.000Z');
  assert.equal(recurring.worktree, true);

  // At 08:15 nothing is due
  now = new Date('2026-06-01T08:15:00Z');
  assert.equal((await scheduler.tick()).length, 0);

  // At 08:30 one-off fires, completes, and does not re-fire
  now = new Date('2026-06-01T08:30:00Z');
  const runs1 = await scheduler.tick();
  assert.equal(runs1.length, 1);
  assert.equal(runs1[0]?.status, 'completed');
  const oneOffAfter = store.get(oneOff.id)!;
  assert.equal(oneOffAfter.state, 'completed');
  assert.equal(oneOffAfter.nextRunAt, undefined);
  assert.ok(oneOffAfter.scopedAllowlistJson?.includes('npm test'));
  assert.equal((await scheduler.tick()).length, 0);

  // At 09:00 recurring fires and advances nextRunAt to 10:00
  now = new Date('2026-06-01T09:00:00Z');
  const runs2 = await scheduler.tick();
  assert.equal(runs2.length, 1);
  assert.equal(store.get(recurring.id)?.state, 'active');
  assert.equal(store.get(recurring.id)?.nextRunAt, '2026-06-01T10:00:00.000Z');

  // Pause prevents firing at 10:00
  scheduler.pause(recurring.id);
  assert.equal(store.get(recurring.id)?.state, 'paused');
  now = new Date('2026-06-01T10:00:00Z');
  assert.equal((await scheduler.tick()).length, 0);

  // Manual runNow still executes while paused
  const manualRun = await scheduler.runNow(recurring.id);
  assert.equal(manualRun.status, 'completed');
  assert.equal(store.get(recurring.id)?.state, 'paused');

  // Resume recomputes nextRunAt from 10:15 -> 11:00
  now = new Date('2026-06-01T10:15:00Z');
  const resumed = scheduler.resume(recurring.id);
  assert.equal(resumed?.state, 'active');
  assert.equal(resumed?.nextRunAt, '2026-06-01T11:00:00.000Z');

  // Failed one-off transitions to 'error' and records failed run
  const flaky = store.create({
    name: 'Flaky One-Off',
    prompt: 'Will fail',
    scheduleType: 'one_off',
    fireAt: '2026-06-01T10:30:00Z',
    now,
  });
  now = new Date('2026-06-01T10:30:00Z');
  const failedRuns = await scheduler.tick();
  assert.equal(failedRuns.length, 1);
  assert.equal(failedRuns[0]?.status, 'failed');
  assert.equal(failedRuns[0]?.error, 'simulated failure');
  assert.equal(store.get(flaky.id)?.state, 'error');

  // start() / stop() lifecycle
  scheduler.start();
  assert.equal(scheduler.isRunning(), true);
  scheduler.stop();
  assert.equal(scheduler.isRunning(), false);

  // Verify run history
  assert.equal(store.listRuns(recurring.id).length, 2);
  assert.equal(triggered.length, 4);
  store.close();
});

test('registerScheduleCapabilities supports create, list, update, and delete via Grantbound', async () => {
  const root = await makeTempDir('sched-caps');
  try {
    const workspace = new Workspace(root);
    const { grantbound, coder } = createHarnessCup(workspace, { approvalMode: 'autonomous' });
    const store = new AutomationStore(':memory:');
    const scheduler = new AutomationScheduler({
      store,
      onTrigger: async () => ({ summary: 'ok' }),
    });

    const caps = registerScheduleCapabilities(grantbound, scheduler);
    assert.deepEqual(caps.map(c => c.id), [...SCHEDULE_CAPABILITIES]);
    allowCapabilitiesFor(grantbound, coder.id, caps.map(c => c.id));

    const created = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.schedule.create',
      input: {
        name: 'Daily Standup Digest',
        prompt: 'Summarize recent commits',
        scheduleType: 'cron',
        cronExpression: '0 9 * * 1-5',
        timeZone: 'America/Los_Angeles',
      },
      purpose: 'coding',
      context: { purpose: 'coding' },
    });
    assert.equal(created.receipt.status, 'succeeded');
    const createdId = (created.result as { id: string }).id;
    assert.ok(createdId);

    const listed = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.schedule.list',
      input: { includeRuns: true },
      purpose: 'coding',
      context: { purpose: 'coding' },
    });
    assert.equal(listed.receipt.status, 'succeeded');
    const listData = listed.result as { automations: Array<{ id: string }> };
    assert.equal(listData.automations.length, 1);
    assert.equal(listData.automations[0]?.id, createdId);

    const updated = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.schedule.update',
      input: { id: createdId, state: 'paused' },
      purpose: 'coding',
      context: { purpose: 'coding' },
    });
    assert.equal(updated.receipt.status, 'succeeded');
    assert.equal((updated.result as { state: string }).state, 'paused');

    const deleted = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.schedule.delete',
      input: { id: createdId },
      purpose: 'coding',
      context: { purpose: 'coding' },
    });
    assert.equal(deleted.receipt.status, 'succeeded');
    assert.equal((deleted.result as { deleted: boolean }).deleted, true);
    assert.equal(store.list().length, 0);

    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Pricing & Context Fill
// ---------------------------------------------------------------------------

test('estimateUsageCost matches 2025-2026 models, cache tokens, local $0 models, and user overrides', () => {
  assert.ok('claude-opus-4-6' in DEFAULT_MODEL_PRICING);
  assert.ok('gpt-5' in DEFAULT_MODEL_PRICING);
  assert.ok('gemini-3-flash' in DEFAULT_MODEL_PRICING);

  // Fuzzy prefix + provider stripping + cache read/write pricing
  const sonnet = estimateUsageCost('anthropic/claude-sonnet-4-5-20250929', {
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cacheReadTokens: 2_000_000,
    cacheCreationTokens: 1_000_000,
  });
  assert.equal(sonnet.known, true);
  assert.equal(sonnet.matchedModel, 'claude-sonnet-4-5');
  assert.equal(sonnet.inputUsd, 3);
  assert.equal(sonnet.outputUsd, 7.5);
  assert.equal(sonnet.cacheReadUsd, 0.6);
  assert.equal(sonnet.cacheWriteUsd, 3.75);
  assert.equal(sonnet.totalUsd, 14.85);

  // Dotted version normalization
  const gpt41 = estimateUsageCost('openai/gpt-4.1-mini-2025-04-14', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(gpt41.known, true);
  assert.equal(gpt41.matchedModel, 'gpt-4-1-mini');
  assert.equal(gpt41.totalUsd, 2);

  // Gemini & DeepSeek & Qwen
  const gemini = estimateUsageCost('models/gemini-2.5-pro-preview', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(gemini.known, true);
  assert.equal(gemini.matchedModel, 'gemini-2-5-pro');
  assert.equal(gemini.totalUsd, 11.25);

  const deepseek = estimateUsageCost('deepseek-r1-0528', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(deepseek.known, true);
  assert.equal(deepseek.matchedModel, 'deepseek-r1');

  const qwen = estimateUsageCost('qwen3-coder-480b', {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(qwen.known, true);
  assert.equal(qwen.matchedModel, 'qwen3-coder');

  // Local / Ollama models -> $0, known: true
  const ollama = estimateUsageCost('ollama/llama3.3:70b', {
    inputTokens: 500_000,
    outputTokens: 200_000,
  });
  assert.equal(ollama.known, true);
  assert.equal(ollama.totalUsd, 0);

  const taggedLocal = estimateUsageCost('qwen2.5-coder:32b', {
    inputTokens: 500_000,
    outputTokens: 200_000,
  });
  assert.equal(taggedLocal.known, true);
  assert.equal(taggedLocal.totalUsd, 0);

  // User override map wins over built-in pricing
  const custom = estimateUsageCost(
    'claude-sonnet-4-5',
    { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    { 'claude-sonnet-4-5': { inputPerMillion: 10, outputPerMillion: 20, contextWindow: 500_000 } },
  );
  assert.equal(custom.known, true);
  assert.equal(custom.totalUsd, 30);
  assert.equal(
    getModelContextWindow('claude-sonnet-4-5', {
      'claude-sonnet-4-5': { inputPerMillion: 10, outputPerMillion: 20, contextWindow: 500_000 },
    }),
    500_000,
  );

  // Unknown model
  const unknown = estimateUsageCost('mystery-model-9000', {
    inputTokens: 100_000,
    outputTokens: 50_000,
  });
  assert.equal(unknown.known, false);
  assert.equal(unknown.totalUsd, 0);
  assert.equal(getModelContextWindow('mystery-model-9000'), 128_000);
});

test('computeContextFill calculates percentage and ok/warn/critical status cleanly', () => {
  const ok = computeContextFill(50_000, 200_000);
  assert.deepEqual(ok, { usedTokens: 50_000, contextWindow: 200_000, percent: 25, status: 'ok' });

  const warn = computeContextFill(150_000, 200_000);
  assert.deepEqual(warn, { usedTokens: 150_000, contextWindow: 200_000, percent: 75, status: 'warn' });

  const critical = computeContextFill(185_000, 200_000);
  assert.deepEqual(critical, { usedTokens: 185_000, contextWindow: 200_000, percent: 92.5, status: 'critical' });

  const overflow = computeContextFill(250_000, 200_000);
  assert.equal(overflow.percent, 100);
  assert.equal(overflow.status, 'critical');

  const zeroWin = computeContextFill(0, 0);
  assert.deepEqual(zeroWin, { usedTokens: 0, contextWindow: 0, percent: 0, status: 'ok' });
});
