import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AtifTrajectoryWriter } from '../src/atif.js';
import { parseHarnessArgv } from '../src/cli.js';
import { createModel } from '../src/provider.js';

test('parseHarnessArgv supports Harness Leaderboard CLI flags', () => {
  const opts = parseHarnessArgv([
    'run',
    '--workspace', '/tmp/ws',
    '--max-turns', '0',
    '--task-file', '/tmp/task.md',
    '--reasoning-effort', 'high',
    '--context-window', '262144',
    '--max-output-tokens', '32768',
    '--os-sandbox', 'off',
    '--atif-trajectory', '/logs/agent/trajectory.json',
  ]);
  assert.equal(opts.command, 'run');
  assert.equal(opts.workspace, '/tmp/ws');
  assert.equal(opts.maxTurns, 0);
  assert.equal(opts.taskFile, '/tmp/task.md');
  assert.equal(opts.reasoningEffort, 'high');
  assert.equal(opts.contextWindow, 262144);
  assert.equal(opts.maxOutputTokens, 32768);
  assert.equal(opts.osSandbox, 'off');
  assert.equal(opts.atifPath, '/logs/agent/trajectory.json');
});

test('OpenAiCompatibleModel sends reasoning_effort and replays reasoning_content across turns', async () => {
  const model = createModel({
    apiKey: 'k',
    baseUrl: 'https://example.test/v1',
    model: 'deepseek-v4',
    reasoningEffort: 'high',
    maxTokens: 8192,
  });
  const originalFetch = globalThis.fetch;
  const payloads: Array<Record<string, unknown>> = [];
  let callNum = 0;
  globalThis.fetch = (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    callNum += 1;
    if (callNum === 1) {
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              content: '',
              reasoning_content: 'Let me read foo.txt first.',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'workspace_read', arguments: '{"path":"foo.txt"}' } }],
            },
          }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const tools = [{ name: 'workspace.read', description: 'Read file', inputSchema: { type: 'object' } }];
    const turn1 = await model!.complete([{ role: 'user', content: 'read foo' }], tools);
    assert.equal(turn1.reasoning, 'Let me read foo.txt first.');
    assert.equal(payloads[0]?.reasoning_effort, 'high');
    assert.equal(payloads[0]?.max_tokens, 8192);

    await model!.complete([
      { role: 'user', content: 'read foo' },
      { role: 'assistant', content: '', reasoningContent: turn1.reasoning, toolCalls: turn1.toolCalls },
      { role: 'tool', toolCallId: 'c1', content: 'bar' },
    ], tools);

    const msgs = payloads[1]?.messages as Array<Record<string, unknown>>;
    const asst = msgs.find(m => m.role === 'assistant');
    assert.equal(asst?.reasoning_content, 'Let me read foo.txt first.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AtifTrajectoryWriter outputs valid ATIF-v1.6 trajectory JSON', async () => {
  const outPath = join(tmpdir(), `gb-atif-${randomUUID()}`, 'trajectory.json');
  try {
    const writer = new AtifTrajectoryWriter(outPath, {
      sessionId: 'sess-123',
      version: '1.0.0',
      modelName: 'gemini-3.6-flash',
    });
    writer.recordUser('Fix the bug');
    writer.recordAgentTurn({
      text: '',
      reasoning: 'Inspecting files',
      toolCalls: [{ id: 'call_1', name: 'workspace.read', arguments: '{"path":"src/a.js"}' }],
      usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: 400 },
    });
    writer.recordToolResult('call_1', 'export const x = 1;');
    writer.recordAgentTurn({
      text: 'Fixed.',
      usage: { inputTokens: 1200, outputTokens: 50, cachedTokens: 900 },
    });
    await writer.flush();

    const parsed = JSON.parse(await readFile(outPath, 'utf8'));
    assert.equal(parsed.schema_version, 'ATIF-v1.6');
    assert.equal(parsed.session_id, 'sess-123');
    assert.deepEqual(parsed.agent, { name: 'grantbound', version: '1.0.0', model_name: 'gemini-3.6-flash' });
    assert.equal(parsed.steps.length, 3);
    assert.equal(parsed.steps[1].reasoning_content, 'Inspecting files');
    assert.equal(parsed.steps[1].tool_calls[0].function_name, 'workspace.read');
    assert.deepEqual(parsed.steps[1].tool_calls[0].arguments, { path: 'src/a.js' });
    assert.equal(parsed.steps[1].observation.results[0].source_call_id, 'call_1');
    assert.equal(parsed.final_metrics.total_prompt_tokens, 2200);
    assert.equal(parsed.final_metrics.total_completion_tokens, 250);
    assert.equal(parsed.final_metrics.total_cached_tokens, 1300);
    assert.equal(parsed.final_metrics.total_steps, 3);
  } finally {
    await rm(join(outPath, '..'), { recursive: true, force: true });
  }
});
