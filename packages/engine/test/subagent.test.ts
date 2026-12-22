import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subject } from '@grantbound/core';
import { openGrantboundStore } from '../src/grantbound-store.js';
import { allowCapabilitiesFor, createHarnessCup } from '../src/host.js';
import {
  createSubagent,
  listSubagents,
  loadSubagent,
  subagentSubject,
} from '../src/subagent.js';
import { Workspace } from '../src/workspace.js';

async function tmpWorkspace(): Promise<Workspace> {
  const root = join(tmpdir(), `harness-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  return new Workspace(root);
}

test('createSubagent writes spec + prompt, loadSubagent/listSubagents read them back', async () => {
  const workspace = await tmpWorkspace();
  const spec = await createSubagent(workspace, {
    name: 'reviewer',
    promptText: 'You are a careful code reviewer.\n',
  });
  assert.equal(spec.id, 'agent:sub:reviewer');
  assert.equal(spec.name, 'reviewer');
  // Default allow is the safe read-mostly set.
  assert.deepEqual(spec.allow, [
    'workspace.read',
    'workspace.glob',
    'workspace.grep',
    'harness.memory.read',
    'harness.memory.append_progress',
    'harness.skill.read',
    'harness.features.read',
  ]);

  const loaded = await loadSubagent(workspace, 'reviewer');
  assert.equal(loaded.spec.id, 'agent:sub:reviewer');
  assert.match(loaded.prompt, /careful code reviewer/);

  const list = await listSubagents(workspace);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.name, 'reviewer');
});

test('subagentSubject builds the expected subject id', async () => {
  const workspace = await tmpWorkspace();
  const sub = subagentSubject('reviewer', workspace.root);
  assert.equal(sub.id, 'agent:sub:reviewer');
});

test('loadSubagent throws a clear error when the subagent is missing', async () => {
  const workspace = await tmpWorkspace();
  await assert.rejects(() => loadSubagent(workspace, 'ghost'), /SUBAGENT_NOT_FOUND/);
});

test('createSubagent honours an explicit allow-list and rejects bad names', async () => {
  const workspace = await tmpWorkspace();
  const spec = await createSubagent(workspace, {
    name: 'builder',
    promptText: 'build things',
    allow: ['workspace.read', 'workspace.bash'],
  });
  assert.deepEqual(spec.allow, ['workspace.read', 'workspace.bash']);
  await assert.rejects(
    () => createSubagent(workspace, { name: 'bad name!', promptText: 'x' }),
    /INVALID_SUBAGENT_NAME/,
  );
});

test('Grantbound scoping: a subagent gets only its allowed capabilities', async () => {
  const workspace = await tmpWorkspace();
  const { grantbound } = createHarnessCup(workspace);
  const reviewer = subagentSubject('reviewer', workspace.root);
  allowCapabilitiesFor(grantbound, reviewer.id, ['workspace.read']);

  const view = await grantbound.project({
    subject: reviewer,
    goal: 'x',
    context: { purpose: 'coding' },
  });
  const ids = view.capabilities.map(item => item.id);
  assert.deepEqual(ids, ['workspace.read']);
  assert.ok(!ids.includes('workspace.bash'));

  // An ungranted capability is denied for this subject.
  const denied = await grantbound.execute({
    subject: reviewer,
    capability: 'workspace.bash',
    input: { command: 'echo hi' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(denied.status, 'denied');
  const writeAttempt = await grantbound.execute({
    subject: reviewer,
    capability: 'workspace.write',
    input: { path: 'SHOULD_NOT_EXIST.txt', content: 'nope' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(writeAttempt.status, 'denied');
  await assert.rejects(() => workspace.readText('SHOULD_NOT_EXIST.txt'));

  // The granted capability still works.
  await workspace.writeText('README.md', 'hello\n');
  const allowed = await grantbound.execute({
    subject: reviewer,
    capability: 'workspace.read',
    input: { path: 'README.md' },
    purpose: 'coding',
    context: { purpose: 'coding', channel: 'cli' },
  });
  assert.equal(allowed.status, 'succeeded');
});

test('memory isolation: coder can read a subagent, another subagent cannot', async () => {
  const workspace = await tmpWorkspace();
  const store = openGrantboundStore(workspace);
  try {
    const reviewer = 'agent:sub:reviewer';
    const other = 'agent:sub:other';
    await store.appendProgress(reviewer, 'reviewer looked at the diff');

    // The main coder may read any subject's progress.
    assert.match(await store.readProgress('agent:coder', reviewer), /looked at the diff/);
    // The subagent may read its own progress.
    assert.match(await store.readProgress(reviewer, reviewer), /looked at the diff/);
    // A different subagent may not read it.
    await assert.rejects(() => store.readProgress(other, reviewer), /GB_NOT_AUTHORIZED/);
  } finally {
    store.close();
  }
});

test('harness.subagent.create lets parent create and immediately run a delegated builder subagent with checkpoints, and blocks recursive delegation', async () => {
  const workspace = await tmpWorkspace();
  const store = openGrantboundStore(workspace);
  const { runAgentLoop } = await import('../src/loop.js');
  const { SessionLog } = await import('../src/session.js');
  const { loadHarnessState } = await import('../src/harness-state.js');
  try {
    const { grantbound, coder, runtime } = createHarnessCup(workspace, { store, approvalMode: 'autonomous' });

    // Recursive delegation must fail closed
    const recursive = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.create',
      input: { name: 'forker', prompt: 'spawn more', allow: ['workspace.read', 'harness.subagent.create'] },
      purpose: 'coding',
      context: { purpose: 'coding', channel: 'cli' },
    });
    assert.equal(recursive.receipt.status, 'failed');
    await assert.rejects(() => loadSubagent(workspace, 'forker'), /SUBAGENT_NOT_FOUND/);

    // Priority-50 external-input guardrail escalates harness.subagent.create to human_review
    const guardedDec = await grantbound.authorize({
      subject: coder,
      operation: 'execute',
      resource: { id: 'harness.subagent.create' },
      purpose: 'coding',
      context: { purpose: 'coding', provenance: ['untrusted_external'] },
    });
    assert.ok(guardedDec.obligations.some(o => o.type === 'human_review'));

    // End-to-end parent loop: create builder subagent with write/read, then run it in-process
    let parentTurn = 0;
    let childTurn = 0;
    runtime.model = {
      async complete(_messages, tools) {
        if (tools.some(t => t.name === 'harness.subagent.create')) {
          parentTurn += 1;
          if (parentTurn === 1) {
            return {
              text: '',
              toolCalls: [{
                id: 'p1',
                name: 'harness.subagent.create',
                arguments: JSON.stringify({
                  name: 'module-builder',
                  prompt: 'You build modules cleanly.',
                  allow: ['workspace.read', 'workspace.write'],
                }),
              }],
            };
          }
          if (parentTurn === 2) {
            return {
              text: '',
              toolCalls: [{
                id: 'p2',
                name: 'harness.subagent.run',
                arguments: JSON.stringify({
                  name: 'module-builder',
                  goal: 'Write module.js exporting answer = 42',
                }),
              }],
            };
          }
          return { text: 'Delegated build complete.', toolCalls: [] };
        }
        // Child subagent turn
        childTurn += 1;
        assert.ok(tools.some(t => t.name === 'workspace.write'));
        assert.ok(!tools.some(t => t.name === 'harness.subagent.create'));
        assert.ok(!tools.some(t => t.name === 'workspace.bash'));
        if (childTurn === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'c1',
              name: 'workspace.write',
              arguments: JSON.stringify({ path: 'module.js', content: 'export const answer = 42;\n' }),
            }],
          };
        }
        return { text: 'Wrote module.js', toolCalls: [] };
      },
    };

    const state = await loadHarnessState(workspace, store, coder.id);
    const session = new SessionLog(workspace, 'parent-sub-create', store, coder.id);
    const res = await runAgentLoop({
      grantbound,
      coder,
      workspace,
      state,
      model: runtime.model,
      goal: 'Create a builder subagent to write module.js',
      maxTurns: 6,
      session,
      checkpoints: runtime.checkpoints,
      secrets: runtime.secrets,
    });

    assert.equal(res.stopReason, 'model_halt');
    assert.equal(await workspace.readText('module.js'), 'export const answer = 42;\n');
    const saved = await loadSubagent(workspace, 'module-builder');
    assert.deepEqual(saved.spec.allow, ['workspace.read', 'workspace.write']);
    // Subagent write receipt must have a bound checkpoint in SQLite
    const cpCount = (await store.client.query<{ n: number }>('SELECT count(*) AS n FROM harness_checkpoints')).rows[0]?.n ?? 0;
    assert.ok(cpCount >= 1, `Expected child write checkpoint in SQLite, got ${cpCount}`);
  } finally {
    store.close();
  }
});

test('runAgentLoop executes distinct harness.subagent.run calls concurrently in the same turn', async () => {
  const workspace = await tmpWorkspace();
  const store = openGrantboundStore(workspace);
  const { runAgentLoop } = await import('../src/loop.js');
  const { SessionLog } = await import('../src/session.js');
  const { loadHarnessState } = await import('../src/harness-state.js');
  try {
    const { grantbound, coder, runtime } = createHarnessCup(workspace, { store, approvalMode: 'autonomous' });
    await createSubagent(workspace, { name: 'worker-a', promptText: 'Worker A', allow: ['workspace.write'] });
    await createSubagent(workspace, { name: 'worker-b', promptText: 'Worker B', allow: ['workspace.write'] });

    let inFlight = 0;
    let peak = 0;
    let parentTurn = 0;
    runtime.model = {
      async complete(_messages, tools) {
        if (tools.some(t => t.name === 'harness.subagent.run')) {
          parentTurn += 1;
          if (parentTurn === 1) {
            return {
              text: '',
              toolCalls: [
                { id: 'ra', name: 'harness.subagent.run', arguments: JSON.stringify({ name: 'worker-a', goal: 'A' }) },
                { id: 'rb', name: 'harness.subagent.run', arguments: JSON.stringify({ name: 'worker-b', goal: 'B' }) },
              ],
            };
          }
          return { text: 'Both workers done', toolCalls: [] };
        }
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 60));
        inFlight -= 1;
        return { text: 'done', toolCalls: [] };
      },
    };

    const state = await loadHarnessState(workspace, store, coder.id);
    const session = new SessionLog(workspace, 'parallel-sub-test', store, coder.id);
    const res = await runAgentLoop({
      grantbound,
      coder,
      workspace,
      state,
      model: runtime.model,
      goal: 'Run worker-a and worker-b in parallel',
      maxTurns: 4,
      session,
      checkpoints: runtime.checkpoints,
      secrets: runtime.secrets,
    });
    assert.equal(res.stopReason, 'model_halt');
    assert.ok(peak >= 2, `Expected concurrent subagent execution (peak=${peak})`);
  } finally {
    store.close();
  }
});

test('harness.subagent.run supports 1-step inline creation with prompt + allow and rejects recursive allow', async () => {
  const workspace = await tmpWorkspace();
  const store = openGrantboundStore(workspace);
  const { runAgentLoop } = await import('../src/loop.js');
  const { SessionLog } = await import('../src/session.js');
  const { loadHarnessState } = await import('../src/harness-state.js');
  try {
    const { grantbound, coder, runtime } = createHarnessCup(workspace, { store, approvalMode: 'autonomous' });

    // Recursive delegation must still fail closed on 1-step inline spawn
    const bad = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.run',
      input: { name: 'inline-bad', goal: 'x', prompt: 'p', allow: ['workspace.read', 'harness.subagent.run'] },
      purpose: 'coding',
      context: { purpose: 'coding', channel: 'cli' },
    });
    assert.equal(bad.receipt.status, 'failed');

    let parentTurn = 0;
    let childTurn = 0;
    runtime.model = {
      async complete(_messages, tools) {
        if (tools.some(t => t.name === 'harness.subagent.run')) {
          parentTurn += 1;
          if (parentTurn === 1) {
            return {
              text: '',
              toolCalls: [{
                id: 'inline1',
                name: 'harness.subagent.run',
                arguments: JSON.stringify({
                  name: 'inline-writer',
                  prompt: 'Write the requested file concisely.',
                  allow: ['workspace.write'],
                  goal: 'Write inline.txt with content ok',
                }),
              }],
            };
          }
          return { text: 'Inline subagent finished', toolCalls: [] };
        }
        childTurn += 1;
        if (childTurn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'cw1', name: 'workspace.write', arguments: JSON.stringify({ path: 'inline.txt', content: 'ok\n' }) }],
          };
        }
        return { text: 'Wrote inline.txt', toolCalls: [] };
      },
    };

    const state = await loadHarnessState(workspace, store, coder.id);
    const session = new SessionLog(workspace, 'inline-sub-test', store, coder.id);
    const res = await runAgentLoop({
      grantbound,
      coder,
      workspace,
      state,
      model: runtime.model,
      goal: 'Spawn inline-writer',
      maxTurns: 4,
      session,
      checkpoints: runtime.checkpoints,
      secrets: runtime.secrets,
    });
    assert.equal(res.stopReason, 'model_halt');
    assert.equal(await workspace.readText('inline.txt'), 'ok\n');
    // Ephemeral by default: inline spawn does not pollute .harness/agents/
    await assert.rejects(() => loadSubagent(workspace, 'inline-writer'), /SUBAGENT_NOT_FOUND/);

    // Explicit persist: true saves the subagent spec to .harness/agents/
    childTurn = 0;
    const persisted = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.run',
      input: {
        name: 'inline-persisted',
        prompt: 'Write the requested file concisely.',
        allow: ['workspace.write'],
        persist: true,
        goal: 'Write inline.txt again',
      },
      purpose: 'coding',
      context: { purpose: 'coding', channel: 'cli' },
    });
    assert.equal(persisted.receipt.status, 'succeeded');
    const saved = await loadSubagent(workspace, 'inline-persisted');
    assert.deepEqual(saved.spec.allow, ['workspace.write']);
  } finally {
    store.close();
  }
});

test('harness.subagent.run defaults ephemeral inline subagents to low reasoningEffort and respects explicit override', async () => {
  const workspace = await tmpWorkspace();
  const store = openGrantboundStore(workspace);
  try {
    const { grantbound, coder, runtime } = createHarnessCup(workspace, { store, approvalMode: 'autonomous' });
    const observedEfforts: Array<string | undefined> = [];

    const makeModel = (effort?: string) => ({
      withReasoningEffort(nextEffort: string) {
        return makeModel(nextEffort);
      },
      async complete() {
        observedEfforts.push(effort);
        return { text: `done(${effort ?? 'default'})`, toolCalls: [] };
      },
    });
    runtime.model = makeModel();

    // Ephemeral inline subagent without explicit reasoningEffort -> defaults to 'low'
    const r1 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.run',
      input: {
        name: 'ephem-low',
        prompt: 'Concise worker.',
        allow: ['workspace.read'],
        goal: 'Quick summary',
      },
      purpose: 'coding',
      context: { purpose: 'coding', channel: 'cli' },
    });
    assert.equal(r1.receipt.status, 'succeeded');

    // Explicit reasoningEffort: 'high' overrides default
    const r2 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.run',
      input: {
        name: 'ephem-high',
        prompt: 'Deep reviewer.',
        allow: ['workspace.read'],
        reasoningEffort: 'high',
        goal: 'Deep audit',
      },
      purpose: 'coding',
      context: { purpose: 'coding', channel: 'cli' },
    });
    assert.equal(r2.receipt.status, 'succeeded');

    assert.deepEqual(observedEfforts, ['low', 'high']);
  } finally {
    store.close();
  }
});



