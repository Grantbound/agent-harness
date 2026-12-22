import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGrantbound, defineCapability, subject } from '@grantbound/core';
import { buildSystemPrompt } from '../src/context.js';
import { grepWorkspace } from '../src/fs-tools.js';
import type { HarnessState } from '../src/harness-state.js';
import { runAgentLoop } from '../src/loop.js';
import type { LanguageModel } from '../src/provider.js';
import { SecretManager } from '../src/secrets.js';
import { SessionLog } from '../src/session.js';
import { Workspace } from '../src/workspace.js';

test('buildSystemPrompt preserves static prefix across goals and injects sorted persisted memory', () => {
  const baseState: HarnessState = {
    prompt: 'You are a coding agent.',
    progress: 'Phase 1 done.',
    memory: { zeta: 'last', alpha: 'first' },
    featureList: [],
    skills: [{ name: 'git', description: 'Commit hygiene', path: 'x' }],
    subagents: [],
    agentsMd: 'Keep tests green.',
  };

  const p1 = buildSystemPrompt(baseState, '/tmp/ws', 'Goal A');
  const p2 = buildSystemPrompt(baseState, '/tmp/ws', 'Goal B');

  const split1 = p1.indexOf('\n\n## Goal\n');
  const split2 = p2.indexOf('\n\n## Goal\n');
  assert.ok(split1 > 0 && split2 > 0);
  // Everything before ## Goal is 100% byte-identical for KV prompt caching
  assert.equal(p1.slice(0, split1), p2.slice(0, split2));
  // Memory keys appear deterministically sorted
  const alphaIdx = p1.indexOf('"alpha": "first"');
  const zetaIdx = p1.indexOf('"zeta": "last"');
  assert.ok(alphaIdx > 0 && zetaIdx > alphaIdx);
});

test('SecretManager caches redaction entries and invalidates immediately on setSecret/deleteSecret', async () => {
  const dir = join(tmpdir(), `gb-sec-cache-${randomUUID()}`);
  const cfgDir = join(dir, 'cfg');
  const wsDir = join(dir, 'ws');
  await mkdir(cfgDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });

  try {
    const sm = new SecretManager(wsDir, { ...process.env, GRANTBOUND_CONFIG_DIR: cfgDir });
    await sm.setSecret('API_TOKEN', 'super-secret-token-123456', { scope: 'workspace', allow: ['*'] });

    const first = sm.allSecretValuesForRedaction();
    const second = sm.allSecretValuesForRedaction();
    // Exact same cached array reference on cache hit
    assert.strictEqual(first, second);
    assert.equal(sm.redactText('leaked super-secret-token-123456 here'), 'leaked [REDACTED:SECRET:API_TOKEN] here');

    // Mutation invalidates cache immediately
    await sm.setSecret('API_TOKEN_2', 'another-secret-value-987654', { scope: 'workspace', allow: ['*'] });
    const third = sm.allSecretValuesForRedaction();
    assert.notStrictEqual(second, third);
    assert.equal(
      sm.redactText('both super-secret-token-123456 and another-secret-value-987654'),
      'both [REDACTED:SECRET:API_TOKEN] and [REDACTED:SECRET:API_TOKEN_2]',
    );

    await sm.deleteSecret('API_TOKEN', 'workspace');
    assert.equal(sm.redactText('super-secret-token-123456'), 'super-secret-token-123456');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runAgentLoop executes contiguous read-only tool calls concurrently while preserving result order', async () => {
  const dir = join(tmpdir(), `gb-par-tools-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    const workspace = new Workspace(dir);
    const gb = createGrantbound();
    const coder = subject('agent:coder', { type: 'agent' });

    let inFlight = 0;
    let peakConcurrency = 0;

    gb.register(
      defineCapability({
        id: 'test.read',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'reversible',
        risk: 'low',
        description: 'Slow read-only test tool',
        inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
        confirmation: 'none',
        sideEffects: [],
        handler: async (input: unknown) => {
          const { n } = (input ?? {}) as { n?: number };
          inFlight += 1;
          peakConcurrency = Math.max(peakConcurrency, inFlight);
          await new Promise(r => setTimeout(r, 40));
          inFlight -= 1;
          return { n };
        },
      }),
    );
    gb.policy.allow({
      id: 'allow-test-read',
      principal: { id: 'agent:coder' },
      operation: 'execute',
      resource: { id: 'test.read' },
      priority: 10,
    });

    let turn = 0;
    let observedToolOrder: string[] = [];
    const model: LanguageModel = {
      async complete(messages) {
        turn += 1;
        if (turn === 1) {
          return {
            text: 'Reading 3 items in parallel',
            toolCalls: [
              { id: 'c1', name: 'test.read', arguments: JSON.stringify({ n: 1 }) },
              { id: 'c2', name: 'test.read', arguments: JSON.stringify({ n: 2 }) },
              { id: 'c3', name: 'test.read', arguments: JSON.stringify({ n: 3 }) },
            ],
          };
        }
        observedToolOrder = messages.filter(m => m.role === 'tool').map(m => m.toolCallId ?? '');
        return { text: 'All read!', toolCalls: [] };
      },
    };

    const session = new SessionLog(workspace, 'par-test');
    const state: HarnessState = {
      prompt: 'Test.',
      progress: '',
      memory: {},
      featureList: [],
      skills: [],
      subagents: [],
      agentsMd: '',
    };

    const res = await runAgentLoop({
      grantbound: gb,
      coder,
      workspace,
      state,
      model,
      goal: 'Read 3 things',
      maxTurns: 4,
      session,
    });

    assert.equal(res.stopReason, 'model_halt');
    assert.ok(peakConcurrency >= 2, `Expected parallel execution (peakConcurrency=${peakConcurrency})`);
    assert.deepEqual(observedToolOrder, ['c1', 'c2', 'c3']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('grepWorkspace skips binary files and oversized files and respects pathPrefix', async () => {
  const dir = join(tmpdir(), `gb-grep-perf-${randomUUID()}`);
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'other'), { recursive: true });
  try {
    await writeFile(join(dir, 'src', 'a.ts'), 'export const NEEDLE = 42;\n', 'utf8');
    await writeFile(join(dir, 'other', 'b.ts'), 'export const NEEDLE = 99;\n', 'utf8');
    await writeFile(join(dir, 'src', 'bin.dat'), Buffer.from([0x00, 0x01, 0x4e, 0x45, 0x45, 0x44, 0x4c, 0x45]));
    await writeFile(join(dir, 'src', 'huge.txt'), `NEEDLE\n${'x'.repeat(1_200_000)}`, 'utf8');

    const ws = new Workspace(dir);
    const hits = await grepWorkspace(ws, 'NEEDLE', 'src');
    assert.deepEqual(hits, ['src/a.ts:1:export const NEEDLE = 42;']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('compactMessages keeps tool observations intact below maxTokens for KV prefix cache hits', async () => {
  const { compactMessages } = await import('../src/compaction.js');
  const msgs = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: 'goal' },
    ...Array.from({ length: 8 }, (_, i) => ([
      { role: 'assistant' as const, content: '', toolCalls: [{ id: `c${i}`, name: 'workspace.read', arguments: '{}' }] },
      { role: 'tool' as const, toolCallId: `c${i}`, content: `file-body-${i}` },
    ])).flat(),
  ];
  const res = await compactMessages(msgs, { maxTokens: 48_000 });
  assert.equal(res.compacted, false);
  // First tool observation must NOT be rewritten to "Old tool output" while under budget
  const toolMsgs = res.messages.filter(m => m.role === 'tool');
  assert.equal(toolMsgs[0]?.content, 'file-body-0');
  assert.equal(toolMsgs.at(-1)?.content, 'file-body-7');
});

test('formatObservation avoids duplicating bash stdout/stderr, unwraps file reads, and compacts JSON', async () => {
  const { formatObservation } = await import('../src/loop.js');
  const okReceipt = { status: 'succeeded', decision: { reasonCode: 'ALLOWED' } } as any;

  // Shell result with both raw stdout/stderr and formatted/truncated observation emits only observation
  const bashObs = formatObservation(okReceipt, {
    exitCode: 0,
    stdout: 'HUGE_RAW_STDOUT_THAT_SHOULD_NOT_REPEAT',
    stderr: 'HUGE_RAW_STDERR_THAT_SHOULD_NOT_REPEAT',
    observation: 'exitCode=0\nstdout:\n[truncated summary]',
  });
  assert.equal(bashObs, 'exitCode=0\nstdout:\n[truncated summary]');
  assert.ok(!bashObs.includes('HUGE_RAW_STDOUT_THAT_SHOULD_NOT_REPEAT'));

  // File read `{ path, content }` emits raw source text without JSON newline/quote escaping
  const readObs = formatObservation(okReceipt, {
    path: 'solution.ts',
    content: 'export function add(a: number, b: number) {\n  return a + b;\n}\n',
  });
  assert.equal(readObs, 'export function add(a: number, b: number) {\n  return a + b;\n}\n');

  // Other structured tool results use compact JSON (no 2-space pretty-printing)
  const writeObs = formatObservation(okReceipt, { path: 'a.ts', bytes: 42, requestId: 'req-1' });
  assert.equal(writeObs, '{"path":"a.ts","bytes":42,"requestId":"req-1"}');
});

test('buildBwrapArgs mounts --tmpfs /tmp before --bind workspace.root and masks .harness read+write with read-only tmpfs', async () => {
  const { buildBwrapArgs } = await import('../src/sandbox.js');
  const dir = join(tmpdir(), `gb-bwrap-order-${randomUUID()}`);
  await mkdir(join(dir, '.harness'), { recursive: true });
  try {
    const args = buildBwrapArgs(dir, 'bash', ['-c', 'true'], false);
    const tmpfsIdx = args.findIndex((a, i) => a === '--tmpfs' && args[i + 1] === '/tmp');
    const bindIdx = args.findIndex((a, i) => a === '--bind' && args[i + 1] === dir);
    const harnessTmpfsIdx = args.findIndex((a, i) => a === '--tmpfs' && args[i + 1] === join(dir, '.harness'));
    const harnessRoIdx = args.findIndex((a, i) => a === '--remount-ro' && args[i + 1] === join(dir, '.harness'));
    assert.ok(tmpfsIdx >= 0 && bindIdx > tmpfsIdx, `expected --tmpfs /tmp (${tmpfsIdx}) before --bind workspace (${bindIdx})`);
    assert.ok(harnessTmpfsIdx > bindIdx, `expected --tmpfs .harness (${harnessTmpfsIdx}) after --bind workspace (${bindIdx})`);
    assert.ok(harnessRoIdx > harnessTmpfsIdx, `expected --remount-ro .harness (${harnessRoIdx}) after --tmpfs .harness (${harnessTmpfsIdx})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runAgentLoop runs mixed read-only tools and distinct subagent runs concurrently', async () => {
  const dir = join(tmpdir(), `gb-par-mixed-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    const workspace = new Workspace(dir);
    const gb = createGrantbound();
    const coder = subject('agent:coder', { type: 'agent' });

    let inFlight = 0;
    let peakMixed = 0;

    gb.register(
      defineCapability({
        id: 'test.read',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'reversible',
        risk: 'low',
        description: 'Read tool',
        inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
        confirmation: 'none',
        sideEffects: [],
        handler: async (input: unknown) => {
          inFlight += 1;
          peakMixed = Math.max(peakMixed, inFlight);
          await new Promise(r => setTimeout(r, 35));
          inFlight -= 1;
          return { ok: true, input };
        },
      }),
    );
    gb.register(
      defineCapability({
        id: 'harness.subagent.run',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'irreversible',
        risk: 'medium',
        description: 'Subagent run',
        inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
        confirmation: 'none',
        sideEffects: ['subagent_execution'],
        handler: async (input: unknown) => {
          inFlight += 1;
          peakMixed = Math.max(peakMixed, inFlight);
          await new Promise(r => setTimeout(r, 35));
          inFlight -= 1;
          return { name: (input as { name: string }).name, text: 'ok' };
        },
      }),
    );
    gb.policy.allow({
      id: 'allow-mixed',
      principal: { id: 'agent:coder' },
      operation: 'execute',
      resource: { id: '*' },
      priority: 10,
    });

    let turn = 0;
    const model: LanguageModel = {
      async complete() {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'r1', name: 'test.read', arguments: JSON.stringify({ n: 1 }) },
              { id: 'sub1', name: 'harness.subagent.run', arguments: JSON.stringify({ name: 'worker-a' }) },
              { id: 'sub2', name: 'harness.subagent.run', arguments: JSON.stringify({ name: 'worker-b' }) },
            ],
          };
        }
        return { text: 'done', toolCalls: [] };
      },
    };

    const session = new SessionLog(workspace, 'par-mixed-test');
    const state: HarnessState = { prompt: 'Test.', progress: '', memory: {}, featureList: [], skills: [], subagents: [], agentsMd: '' };
    const res = await runAgentLoop({ grantbound: gb, coder, workspace, state, model, goal: 'Run mixed batch', maxTurns: 4, session });
    assert.equal(res.stopReason, 'model_halt');
    assert.ok(peakMixed >= 3, `Expected read + 2 distinct subagents to run in parallel (peakMixed=${peakMixed})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runAgentLoop deduplicates unchanged workspace.read observations and invalidates on edit', async () => {
  const dir = join(tmpdir(), `gb-read-dedup-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    const workspace = new Workspace(dir);
    const body = 'export const value = 1;\n' + '// filler line\n'.repeat(30);
    await workspace.writeText('src.ts', body);

    const gb = createGrantbound();
    const coder = subject('agent:coder', { type: 'agent' });
    gb.register(
      defineCapability({
        id: 'workspace.read',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'reversible',
        risk: 'low',
        description: 'Read file',
        inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
        confirmation: 'none',
        sideEffects: [],
        handler: async (input: unknown) => {
          const { path } = input as { path: string };
          return { path, content: await workspace.readText(path) };
        },
      }),
    );
    gb.register(
      defineCapability({
        id: 'workspace.edit',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'reversible',
        risk: 'medium',
        description: 'Edit file',
        inputSchema: { type: 'object', required: ['path', 'oldString', 'newString'], properties: { path: { type: 'string' }, oldString: { type: 'string' }, newString: { type: 'string' } } },
        confirmation: 'none',
        sideEffects: ['filesystem_write'],
        handler: async (input: unknown) => {
          const { path, oldString, newString } = input as { path: string; oldString: string; newString: string };
          return workspace.editText(path, oldString, newString);
        },
      }),
    );
    gb.policy.allow({
      id: 'allow-read-edit',
      principal: { id: 'agent:coder' },
      operation: 'execute',
      resource: { id: '*' },
      priority: 10,
    });

    let turn = 0;
    const seenToolContents: string[] = [];
    const model: LanguageModel = {
      async complete(messages) {
        turn += 1;
        const lastTool = [...messages].reverse().find(m => m.role === 'tool');
        if (lastTool) seenToolContents.push(lastTool.content);
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'r1', name: 'workspace.read', arguments: JSON.stringify({ path: 'src.ts' }) }] };
        }
        if (turn === 2) {
          return { text: '', toolCalls: [{ id: 'r2', name: 'workspace.read', arguments: JSON.stringify({ path: 'src.ts' }) }] };
        }
        if (turn === 3) {
          return { text: '', toolCalls: [{ id: 'e1', name: 'workspace.edit', arguments: JSON.stringify({ path: 'src.ts', oldString: 'value = 1', newString: 'value = 2' }) }] };
        }
        if (turn === 4) {
          return { text: '', toolCalls: [{ id: 'r3', name: 'workspace.read', arguments: JSON.stringify({ path: 'src.ts' }) }] };
        }
        return { text: 'done', toolCalls: [] };
      },
    };

    const session = new SessionLog(workspace, 'read-dedup-test');
    const state: HarnessState = { prompt: 'Test.', progress: '', memory: {}, featureList: [], skills: [], subagents: [], agentsMd: '' };
    const res = await runAgentLoop({ grantbound: gb, coder, workspace, state, model, goal: 'Read twice, edit, read again', maxTurns: 6, session });
    assert.equal(res.stopReason, 'model_halt');
    assert.equal(seenToolContents[0], body);
    assert.match(seenToolContents[1] ?? '', /unchangedSinceTurn/);
    assert.match(seenToolContents[3] ?? '', /export const value = 2;/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runAgentLoop dynamically unlocks harness.artifact.read when a tool output creates an artifact', async () => {
  const dir = join(tmpdir(), `gb-art-unlock-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    const workspace = new Workspace(dir);
    const gb = createGrantbound();
    const coder = subject('agent:coder', { type: 'agent' });
    gb.register(
      defineCapability({
        id: 'workspace.bash',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'irreversible',
        risk: 'high',
        description: 'Run bash',
        inputSchema: { type: 'object' },
        confirmation: 'none',
        sideEffects: ['command_execution'],
        handler: async () => ({ observation: 'exitCode=0\n[output truncated -> .harness/artifacts/bash-1.txt]' }),
      }),
    );
    gb.register(
      defineCapability({
        id: 'harness.artifact.read',
        operation: 'execute',
        version: '1.0',
        sensitivity: 'confidential',
        schema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotency: 'none',
        reversibility: 'reversible',
        risk: 'low',
        description: 'Read artifact',
        inputSchema: { type: 'object' },
        confirmation: 'none',
        sideEffects: [],
        handler: async () => ({ content: 'artifact slice' }),
      }),
    );
    gb.policy.allow({
      id: 'allow-all',
      principal: { id: 'agent:coder' },
      operation: 'execute',
      resource: { id: '*' },
      priority: 10,
    });

    const offeredToolSets: string[][] = [];
    let turn = 0;
    const model: LanguageModel = {
      async complete(_messages, tools) {
        offeredToolSets.push(tools.map(t => t.name));
        turn += 1;
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'b1', name: 'workspace.bash', arguments: '{}' }] };
        }
        return { text: 'done', toolCalls: [] };
      },
    };

    const session = new SessionLog(workspace, 'art-unlock-test');
    const state: HarnessState = { prompt: 'Test.', progress: '', memory: {}, featureList: [], skills: [], subagents: [], agentsMd: '' };
    const res = await runAgentLoop({
      grantbound: gb,
      coder,
      workspace,
      state,
      model,
      goal: 'Run command',
      maxTurns: 4,
      session,
      filterCapabilities: cap => cap.id !== 'harness.artifact.read',
    });
    assert.equal(res.stopReason, 'model_halt');
    assert.equal(offeredToolSets[0]?.includes('harness.artifact.read'), false);
    assert.equal(offeredToolSets[1]?.includes('harness.artifact.read'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


