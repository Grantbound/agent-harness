import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnthropicModel } from '../src/anthropic-provider.js';
import { compactMessagesRange, estimateTokens } from '../src/compaction.js';
import type { ChatMessage } from '../src/context.js';
import { CODER_SUBJECT_ID, openGrantboundStore } from '../src/grantbound-store.js';
import { ensureHarnessLayout, loadHarnessState } from '../src/harness-state.js';
import { createHarnessCup } from '../src/host.js';
import { runAgentLoop, type LoopUsageEvent } from '../src/loop.js';
import { OpenAiCompatibleModel, type LanguageModel } from '../src/provider.js';
import { AutomationStore } from '../src/scheduler.js';
import { SessionLog } from '../src/session.js';
import { WorkflowStateStore } from '../src/workflow-tools.js';
import { Workspace } from '../src/workspace.js';

async function createTempWorkspace(prefix = 'wave2-loop'): Promise<Workspace> {
  const root = join(tmpdir(), `harness-${prefix}-${randomUUID()}`);
  await mkdir(join(root, '.harness'), { recursive: true });
  return new Workspace(root);
}

test('session_usage persists per-session totals and workspace summary across restarts', async () => {
  const workspace = await createTempWorkspace('usage');
  const store1 = openGrantboundStore(workspace);
  try {
    assert.equal(await store1.getSessionUsage('sess-missing'), undefined);

    const first = await store1.recordSessionUsage('sess-a', {
      model: 'claude-sonnet-4-6',
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 500_000,
      cacheCreationTokens: 200_000,
    });
    assert.equal(first.sessionId, 'sess-a');
    assert.equal(first.model, 'claude-sonnet-4-6');
    assert.equal(first.inputTokens, 1_000_000);
    assert.equal(first.outputTokens, 100_000);
    assert.equal(first.cacheReadTokens, 500_000);
    assert.equal(first.cacheCreationTokens, 200_000);
    // 1M * $3 + 0.1M * $15 + 0.5M * $0.3 + 0.2M * $3.75 = 3 + 1.5 + 0.15 + 0.75 = $5.40
    assert.equal(first.estimatedUsd, 5.4);

    // Accumulate a second delta with explicit estimatedUsd
    const second = await store1.recordSessionUsage('sess-a', {
      inputTokens: 250_000,
      outputTokens: 50_000,
      estimatedUsd: 1.25,
    });
    assert.equal(second.model, 'claude-sonnet-4-6');
    assert.equal(second.inputTokens, 1_250_000);
    assert.equal(second.outputTokens, 150_000);
    assert.equal(second.estimatedUsd, 6.65);

    await store1.recordSessionUsage('sess-b', {
      model: 'gpt-4o',
      inputTokens: 100_000,
      outputTokens: 50_000,
      estimatedUsd: 0.75,
    });

    const summary = await store1.getWorkspaceUsageSummary();
    assert.equal(summary.sessionCount, 2);
    assert.equal(summary.inputTokens, 1_350_000);
    assert.equal(summary.outputTokens, 200_000);
    assert.equal(summary.cacheReadTokens, 500_000);
    assert.equal(summary.cacheCreationTokens, 200_000);
    assert.equal(summary.totalTokens, 1_550_000);
    assert.equal(summary.estimatedUsd, 7.4);
  } finally {
    store1.close();
  }

  // Reopen store to verify SQLite durability
  const store2 = openGrantboundStore(workspace);
  try {
    const persisted = await store2.getSessionUsage('sess-a');
    assert.ok(persisted);
    assert.equal(persisted.inputTokens, 1_250_000);
    assert.equal(persisted.estimatedUsd, 6.65);
    const summary2 = await store2.getWorkspaceUsageSummary();
    assert.equal(summary2.sessionCount, 2);
    assert.equal(summary2.estimatedUsd, 7.4);
  } finally {
    store2.close();
  }
});

test('subagent_runs persists, updates, and filters by sessionId', async () => {
  const workspace = await createTempWorkspace('subagent-runs');
  const store = openGrantboundStore(workspace);
  try {
    const inserted = await store.upsertSubagentRun({
      id: 'subrun-1',
      sessionId: 'sess-1',
      parentRunId: 'parent-1',
      subagentName: 'code-reviewer',
      goal: 'Review auth.ts',
      status: 'running',
      worktreePath: '/tmp/wt-1',
      childSessionId: 'child-sess-1',
      payload: { allow: ['workspace.read'], turns: 1 },
    });
    assert.equal(inserted.id, 'subrun-1');
    assert.equal(inserted.status, 'running');
    assert.equal(inserted.worktreePath, '/tmp/wt-1');
    assert.deepEqual(inserted.payload, { allow: ['workspace.read'], turns: 1 });

    // Upsert status transition preserves worktreePath & childSessionId when omitted
    const updated = await store.upsertSubagentRun({
      id: 'subrun-1',
      subagentName: 'code-reviewer',
      goal: 'Review auth.ts',
      status: 'completed',
      payload: { allow: ['workspace.read'], turns: 3, ok: true },
    });
    assert.equal(updated.status, 'completed');
    assert.equal(updated.sessionId, 'sess-1');
    assert.equal(updated.worktreePath, '/tmp/wt-1');
    assert.equal(updated.childSessionId, 'child-sess-1');
    assert.deepEqual(updated.payload, { allow: ['workspace.read'], turns: 3, ok: true });

    await store.upsertSubagentRun({
      id: 'subrun-2',
      sessionId: 'sess-2',
      subagentName: 'researcher',
      goal: 'Check docs',
      status: 'failed',
    });

    const got = await store.getSubagentRun('subrun-1');
    assert.equal(got?.status, 'completed');
    assert.equal(await store.getSubagentRun('missing'), undefined);

    const all = await store.listSubagentRuns();
    assert.equal(all.length, 2);

    const onlySess1 = await store.listSubagentRuns('sess-1');
    assert.equal(onlySess1.length, 1);
    assert.equal(onlySess1[0]?.id, 'subrun-1');

    const limited = await store.listSubagentRuns(undefined, 1);
    assert.equal(limited.length, 1);
  } finally {
    store.close();
  }
});

test('forkSessionAtMessage, rewindSessionToMessage, replaceSessionMessages, and searchSessionsFullText', async () => {
  const workspace = await createTempWorkspace('session-ops');
  const store = openGrantboundStore(workspace);
  try {
    await store.upsertSessionMeta(CODER_SUBJECT_ID, 'sess-orig', {
      title: 'Auth refactor investigation',
      approvalMode: 'allowlist',
      provenance: ['untrusted_external'],
    });
    const events = [
      { kind: 'user', at: '2026-01-01T00:00:01.000Z', text: 'Investigate JWT refresh token rotation' },
      { kind: 'assistant', at: '2026-01-01T00:00:02.000Z', text: 'Checking jwt-service.ts now.' },
      { kind: 'user', at: '2026-01-01T00:00:03.000Z', text: 'Also audit PKCE verifier handling' },
      { kind: 'assistant', at: '2026-01-01T00:00:04.000Z', text: 'Found an entropy bug in PKCE.' },
    ];
    for (const ev of events) {
      await store.appendSessionEvent(CODER_SUBJECT_ID, 'sess-orig', ev);
    }

    // Fork at message index 1 (clones messages [0..1])
    const forked = await store.forkSessionAtMessage('sess-orig', 1, 'JWT branch');
    assert.equal(forked.copiedCount, 2);
    assert.equal(forked.title, 'JWT branch');
    const forkedEvents = await store.readSessionRaw(CODER_SUBJECT_ID, forked.sessionId);
    assert.equal(forkedEvents.length, 2);
    assert.deepEqual(forkedEvents[0], events[0]);
    assert.deepEqual(forkedEvents[1], events[1]);
    const forkedMeta = await store.getSessionMeta(CODER_SUBJECT_ID, forked.sessionId);
    assert.equal(forkedMeta?.title, 'JWT branch');
    assert.equal(forkedMeta?.approvalMode, 'allowlist');
    assert.deepEqual(forkedMeta?.provenance, ['untrusted_external']);

    // Rewind original session to message index 2 (keeps [0..2], removes index 3)
    const rewound = await store.rewindSessionToMessage('sess-orig', 2);
    assert.equal(rewound.keptCount, 3);
    assert.equal(rewound.removedCount, 1);
    const afterRewind = await store.readSessionRaw(CODER_SUBJECT_ID, 'sess-orig');
    assert.equal(afterRewind.length, 3);
    assert.deepEqual(afterRewind[2], events[2]);

    // Replace messages (e.g. after manual compaction or edit/regenerate)
    const replacedCount = await store.replaceSessionMessages('sess-replaced', [
      { role: 'user', content: 'Summarize PostgreSQL vacuum tuning' },
      { role: 'assistant', content: 'Set autovacuum_vacuum_scale_factor carefully.' },
    ]);
    assert.equal(replacedCount, 2);
    const replacedRead = await store.readSessionRaw(CODER_SUBJECT_ID, 'sess-replaced');
    assert.equal(replacedRead.length, 2);

    // Full-text search matches session titles AND persisted message text
    const titleHits = await store.searchSessionsFullText('Auth refactor');
    assert.ok(titleHits.some(h => h.sessionId === 'sess-orig'));
    assert.equal(titleHits[0]?.title, 'Auth refactor investigation');

    const msgHits = await store.searchSessionsFullText('PKCE verifier');
    assert.equal(msgHits.length, 1);
    assert.equal(msgHits[0]?.sessionId, 'sess-orig');
    assert.match(msgHits[0]!.snippet, /PKCE verifier/);

    const chatMsgHits = await store.searchSessionsFullText('autovacuum_vacuum_scale_factor');
    assert.equal(chatMsgHits.length, 1);
    assert.equal(chatMsgHits[0]?.sessionId, 'sess-replaced');
    assert.match(chatMsgHits[0]!.snippet, /autovacuum_vacuum_scale_factor/);

    // Must not falsely match JSON structure keys like "kind"
    const keyHits = await store.searchSessionsFullText('kind');
    assert.equal(keyHits.length, 0);

    // Wildcard chars in query are escaped literally
    const wildcardHits = await store.searchSessionsFullText('%');
    assert.equal(wildcardHits.length, 0);
  } finally {
    store.close();
  }
});

test('GrantboundStore.getDatabase() shares .harness/grantbound.db with WorkflowStateStore and AutomationStore', async () => {
  const workspace = await createTempWorkspace('shared-db');
  const store = openGrantboundStore(workspace);
  try {
    const db = store.getDatabase();
    assert.equal(db, store.getDatabase(), 'getDatabase() returns the same shared DatabaseSync handle');

    const workflow = new WorkflowStateStore(db);
    const automations = new AutomationStore(db);

    workflow.savePlan('sess-db', { title: 'Wave 2 Plan', markdown: '# Plan\n- Step 1', status: 'draft' });
    const createdAuto = automations.create({
      name: 'Nightly lint',
      prompt: 'Run npm run check',
      scheduleType: 'cron',
      cronExpression: '0 2 * * *',
    });

    assert.equal(workflow.getPlan('sess-db')?.title, 'Wave 2 Plan');
    assert.equal(automations.get(createdAuto.id)?.name, 'Nightly lint');

    // Closing child stores does NOT close the borrowed GrantboundStore DatabaseSync
    workflow.close();
    automations.close();
    const row = db.prepare('SELECT title FROM session_plans WHERE session_id = ?').get('sess-db') as { title?: string } | undefined;
    assert.equal(row?.title, 'Wave 2 Plan');
  } finally {
    store.close();
  }
});

test('compactMessagesRange supports selective partial compaction and manual full compaction', async () => {
  const conversation: ChatMessage[] = [
    { role: 'system', content: 'You are a helpful coding assistant.' },
    { role: 'user', content: 'Turn 1: read package.json' },
    { role: 'assistant', content: 'Calling read', toolCalls: [{ id: 'tc1', name: 'workspace.read', arguments: '{"path":"package.json"}' }] },
    { role: 'tool', toolCallId: 'tc1', content: '{"name":"demo"}' },
    { role: 'assistant', content: 'Package name is demo.' },
    { role: 'user', content: 'Turn 2: check tests' },
    { role: 'assistant', content: 'All tests green.' },
  ];

  // 1. "Summarize up to here" (upToIndex: 2 hits assistant with toolCalls; must auto-extend to include tool result at index 3)
  const upTo = await compactMessagesRange(conversation, {
    upToIndex: 2,
    summarize: async chunk => `Summarized ${chunk.length} msgs cleanly.`,
  });
  assert.equal(upTo.compactedCount, 3, 'should include indices 1..3 so tool result is not orphaned');
  assert.equal(upTo.summary, 'Summarized 3 msgs cleanly.');
  assert.equal(upTo.messages[0]?.role, 'system');
  assert.match(upTo.messages[1]!.content, /\[Compacted history: 3 messages summarized\]/);
  assert.equal(upTo.messages[2]?.content, 'Package name is demo.');
  assert.equal(upTo.messages[upTo.messages.length - 1]?.content, 'All tests green.');
  assert.ok(!upTo.messages.some(m => m.role === 'tool'), 'no orphaned tool messages remain');

  // 2. "Summarize from here" (fromIndex: 4 to end)
  const fromHere = await compactMessagesRange(conversation, {
    fromIndex: 4,
    summarize: chunk => `Tail summary (${chunk.length})`,
  });
  assert.equal(fromHere.compactedCount, 3);
  assert.equal(fromHere.messages.length, 5); // indices 0..3 + 1 summary
  assert.equal(fromHere.messages[4]?.content, '[Compacted history: 3 messages summarized]\nTail summary (3)');

  // 3. Manual full compaction (defaults keep system prompt at index 0)
  const full = await compactMessagesRange(conversation);
  assert.equal(full.compactedCount, 6);
  assert.equal(full.messages.length, 2);
  assert.equal(full.messages[0]?.role, 'system');
  assert.match(full.messages[1]!.content, /Turn 1: read package\.json/);
});

test('runAgentLoop drains pollSteerMessages between tool rounds and reports estimatedUsd & contextFill', async () => {
  const workspace = await createTempWorkspace('steer-pricing');
  await ensureHarnessLayout(workspace);
  await workspace.writeText('hello.txt', 'hello from disk');

  const { grantbound, coder } = createHarnessCup(workspace);
  const state = await loadHarnessState(workspace);
  const session = new SessionLog(workspace, 'steer-sess-1');

  const steerQueue: string[] = [];
  const seenUserContentsPerTurn: string[][] = [];
  const usageEvents: LoopUsageEvent[] = [];
  const turnEndMetas: Array<{ estimatedUsd: number; contextFillPercent: number }> = [];

  let callCount = 0;
  const model: LanguageModel = {
    modelName: 'claude-sonnet-4-6',
    async complete(messages) {
      callCount += 1;
      seenUserContentsPerTurn.push(messages.filter(m => m.role === 'user').map(m => m.content));
      if (callCount === 1) {
        // Queue a soft-steer message that will be drained after tool execution completes
        steerQueue.push('Actually also include the word BANANA in your final reply.');
        return {
          text: 'Reading file first.',
          toolCalls: [{ id: 'c1', name: 'workspace.read', arguments: JSON.stringify({ path: 'hello.txt' }) }],
          usage: { inputTokens: 100_000, outputTokens: 10_000, cachedTokens: 50_000 },
        };
      }
      return {
        text: 'Done: hello from disk + BANANA.',
        toolCalls: [],
        usage: { inputTokens: 200_000, outputTokens: 20_000, cachedTokens: 100_000 },
      };
    },
  };

  const result = await runAgentLoop({
    grantbound,
    coder,
    workspace,
    state,
    model,
    goal: 'Read hello.txt',
    maxTurns: 5,
    session,
    contextWindow: 1_000_000,
    pollSteerMessages: () => {
      const drained = [...steerQueue];
      steerQueue.length = 0;
      return drained;
    },
    callbacks: {
      onUsage: ev => usageEvents.push(ev),
      onTurnEnd: (_turn, _text, _toolCount, meta) => {
        if (meta) {
          turnEndMetas.push({
            estimatedUsd: meta.estimatedUsd,
            contextFillPercent: meta.contextFill.percent,
          });
        }
      },
    },
  });

  assert.equal(result.stopReason, 'model_halt');
  assert.equal(result.turns, 2);

  // Turn 1 only saw the original goal; Turn 2 saw the injected soft-steer user message right after the tool result
  assert.equal(seenUserContentsPerTurn[0]?.length, 1);
  assert.equal(seenUserContentsPerTurn[1]?.length, 2);
  assert.equal(seenUserContentsPerTurn[1]?.[1], 'Actually also include the word BANANA in your final reply.');

  // Verify the steer message was placed AFTER the tool result in conversation history
  const msgs = result.messages ?? [];
  const toolIdx = msgs.findIndex(m => m.role === 'tool' && m.toolCallId === 'c1');
  const steerIdx = msgs.findIndex(m => m.role === 'user' && m.content.includes('BANANA'));
  assert.ok(toolIdx > 0 && steerIdx === toolIdx + 1, 'steer user message must appear immediately after tool result');

  // Verify cumulative estimatedUsd for claude-sonnet-4-6:
  // Total input = 300k ($0.90), output = 30k ($0.45), cacheRead = 150k ($0.045) => $1.395
  assert.equal(result.usage?.inputTokens, 300_000);
  assert.equal(result.usage?.outputTokens, 30_000);
  assert.equal(result.usage?.cachedTokens, 150_000);
  assert.equal(result.usage?.estimatedUsd, 1.395);
  assert.equal(result.estimatedUsd, 1.395);

  // Verify contextFill on LoopResult, callbacks, and persisted SessionEvents
  assert.ok(result.contextFill);
  assert.equal(result.contextFill.contextWindow, 1_000_000);
  assert.ok(result.contextFill.usedTokens >= 220_000);
  assert.equal(result.contextFill.status, 'ok');

  assert.equal(usageEvents.length, 2);
  assert.equal(usageEvents[0]?.turnUsage?.estimatedUsd, 0.465);
  assert.equal(usageEvents[1]?.estimatedUsd, 1.395);
  assert.equal(turnEndMetas.length, 2);
  assert.equal(turnEndMetas[1]?.estimatedUsd, 1.395);

  const assistantEvents = session.events.filter(e => e.kind === 'assistant');
  assert.equal(assistantEvents.length, 2);
  if (assistantEvents[0]?.kind === 'assistant') {
    assert.equal(assistantEvents[0].usage?.estimatedUsd, 0.465);
    assert.ok(assistantEvents[0].usage?.contextFill);
  }
});

test('AnthropicModel and OpenAiCompatibleModel serialize PDF documents and fallbacks cleanly', async () => {
  const samplePdfBase64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n').toString('base64');
  const messages: ChatMessage[] = [
    {
      role: 'user',
      content: 'Summarize the attached PDF and notes.',
      documents: [
        { name: 'spec.pdf', mediaType: 'application/pdf', data: samplePdfBase64 },
        { name: 'notes.txt', mediaType: 'text/plain', data: 'Key note line 1' },
        { name: 'archive.bin', mediaType: 'application/octet-stream', data: 'AAAA' },
      ],
    },
  ];
  assert.ok(estimateTokens(messages) >= 2000, 'estimateTokens should account for document attachments');

  const originalFetch = globalThis.fetch;
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url, init) => {
    captured.push({
      url: String(url),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    if (String(url).includes('/v1/messages')) {
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'anthropic ok' }], stop_reason: 'end_turn' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'openai ok' }, finish_reason: 'stop' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const anthropic = new AnthropicModel({ apiKey: 'sk-ant-test', baseUrl: 'https://anthropic.test', model: 'claude-sonnet-4-6' });
    const antTurn = await anthropic.complete(messages, []);
    assert.equal(antTurn.text, 'anthropic ok');
    assert.equal(anthropic.modelName, 'claude-sonnet-4-6');

    const antMsgs = captured[0]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const antBlocks = antMsgs[0]!.content;
    assert.deepEqual(antBlocks[0], {
      type: 'document',
      title: 'spec.pdf',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: samplePdfBase64,
      },
    });
    assert.deepEqual(antBlocks[1], {
      type: 'document',
      title: 'notes.txt',
      source: {
        type: 'text',
        media_type: 'text/plain',
        data: 'Key note line 1',
      },
    });
    assert.deepEqual(antBlocks[2], {
      type: 'text',
      text: '[Attached document: archive.bin (application/octet-stream)]',
    });
    assert.deepEqual(antBlocks[3], {
      type: 'text',
      text: 'Summarize the attached PDF and notes.',
    });

    const openai = new OpenAiCompatibleModel({ apiKey: 'sk-test', baseUrl: 'https://openai.test/v1', model: 'gpt-5' });
    const oaiTurn = await openai.complete(messages, []);
    assert.equal(oaiTurn.text, 'openai ok');
    assert.equal(openai.modelName, 'gpt-5');

    const oaiMsgs = captured[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const oaiParts = oaiMsgs[0]!.content;
    assert.deepEqual(oaiParts[0], {
      type: 'text',
      text: 'Summarize the attached PDF and notes.',
    });
    assert.deepEqual(oaiParts[1], {
      type: 'file',
      file: {
        filename: 'spec.pdf',
        file_data: `data:application/pdf;base64,${samplePdfBase64}`,
      },
    });
    assert.deepEqual(oaiParts[2], {
      type: 'text',
      text: '[Document: notes.txt (text/plain)]\nKey note line 1',
    });
    assert.deepEqual(oaiParts[3], {
      type: 'text',
      text: '[Attached document: archive.bin (application/octet-stream)]',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
