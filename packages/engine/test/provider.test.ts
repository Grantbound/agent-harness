import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModel, createToolNameCodec, resolveModelConfig, stripReasoning } from '../src/provider.js';

test('stripReasoning removes reasoning-model chain-of-thought from content', () => {
  assert.equal(stripReasoning('<think>plan the steps</think>Final answer.'), 'Final answer.');
  // Stray closing tag (preamble with no opening tag), as emitted by Qwen.
  assert.equal(stripReasoning('Thinking Process:\n1. compute\n</think>\n\nFour'), 'Four');
  // Plain content is untouched (aside from trimming).
  assert.equal(stripReasoning('just an answer'), 'just an answer');
  // Multiple blocks.
  assert.equal(stripReasoning('<think>a</think>keep<think>b</think> this'), 'keep this');
});

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, async text() { return JSON.stringify(body); }, async json() { return body; } } as unknown as Response;
}

function errorResponse(status: number): Response {
  return { ok: false, status, async text() { return 'transient'; }, async json() { return {}; } } as unknown as Response;
}

test('provider retries retryable statuses, maps tool names, and normalizes fields', async () => {
  const model = createModel({ apiKey: 'k', baseUrl: 'https://example.test/v1', model: 'm' });
  assert.ok(model);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) return errorResponse(503);
    return jsonResponse({
      choices: [{
        message: {
          content: [{ text: 'hello ' }, { text: { value: 'world' } }],
          tool_calls: [{ id: 'c1', function: { name: 'workspace_read', arguments: { path: 'x' } } }],
        },
      }],
    });
  }) as typeof fetch;
  try {
    const turn = await model!.complete(
      [{ role: 'user', content: 'go' }],
      [{ name: 'workspace.read', description: 'read a file', inputSchema: { type: 'object' } }],
    );
    assert.equal(calls, 2, 'should retry once after a 503');
    assert.equal(turn.text, 'hello world', 'array content parts should be flattened');
    assert.equal(turn.toolCalls[0]?.name, 'workspace.read', 'wire tool name should map back to the Grantbound id');
    assert.equal(turn.toolCalls[0]?.arguments, '{"path":"x"}', 'object arguments should be JSON-stringified');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider does not retry non-retryable statuses', async () => {
  const model = createModel({ apiKey: 'k', baseUrl: 'https://example.test/v1', model: 'm' });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return errorResponse(404); }) as typeof fetch;
  try {
    await assert.rejects(
      model!.complete([{ role: 'user', content: 'go' }], []),
      /MODEL_HTTP_404/,
    );
    assert.equal(calls, 1, 'a 404 should not be retried');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const OPENAI_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

test('tool name codec maps Grantbound ids to wire-safe names and back', () => {
  const ids = [
    'workspace.read',
    'workspace.bash',
    'harness.memory.read',
    'harness.memory.append_progress',
    'harness.features.read',
  ];
  const codec = createToolNameCodec(ids);
  for (const id of ids) {
    const wire = codec.toWire(id);
    assert.match(wire, OPENAI_NAME_PATTERN, `wire name for ${id} must satisfy OpenAI pattern`);
    assert.equal(codec.fromWire(wire), id, `round-trip must recover ${id}`);
  }
});

test('tool name codec disambiguates colliding sanitized names', () => {
  const codec = createToolNameCodec(['a.b', 'a-b']);
  const first = codec.toWire('a.b');
  const second = codec.toWire('a-b');
  assert.notEqual(first, second);
  assert.match(first, OPENAI_NAME_PATTERN);
  assert.match(second, OPENAI_NAME_PATTERN);
  assert.equal(codec.fromWire(first), 'a.b');
  assert.equal(codec.fromWire(second), 'a-b');
});

test('tool name codec passes through unknown names unchanged on fromWire', () => {
  const codec = createToolNameCodec(['workspace.read']);
  assert.equal(codec.fromWire('workspace_read'), 'workspace.read');
  assert.equal(codec.fromWire('unknown_name'), 'unknown_name');
});

test('resolveModelConfig uses env and defaults', () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevBase = process.env.OPENAI_BASE_URL;
  const prevModel = process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = 'env-key';
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_MODEL;
  try {
    assert.deepEqual(resolveModelConfig(), {
      apiKey: 'env-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6.2-sol',
    });
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    if (prevModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = prevModel;
  }
});

test('resolveModelConfig prefers CLI overrides over env', () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevBase = process.env.OPENAI_BASE_URL;
  const prevModel = process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = 'env-key';
  process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1';
  process.env.OPENAI_MODEL = 'gpt-4.1-mini';
  try {
    assert.deepEqual(
      resolveModelConfig({
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4',
      }),
      {
        apiKey: 'env-key',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4',
      },
    );
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    if (prevModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = prevModel;
  }
});

test('createModel returns undefined without a key for remote URLs, but allows loopback local servers', () => {
  const prevKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.equal(createModel(), undefined);
    assert.equal(createModel({ baseUrl: 'https://openrouter.ai/api/v1' }), undefined);
    const localCfg = resolveModelConfig({ baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder' });
    assert.equal(localCfg?.apiKey, 'local');
    assert.equal(localCfg?.baseUrl, 'http://localhost:11434/v1');
    assert.ok(createModel({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' }));
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }
});

test('OpenAiCompatibleModel omits tools field when tools array is empty', async () => {
  const model = createModel({ apiKey: 'k', baseUrl: 'https://example.test/v1', model: 'm' });
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return jsonResponse({ choices: [{ message: { content: 'hi' } }] });
  }) as typeof fetch;
  try {
    const turn = await model!.complete([{ role: 'user', content: 'hello' }], []);
    assert.equal(turn.text, 'hi');
    assert.equal('tools' in capturedBody, false, 'empty tools array should be omitted from OpenAI payload');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenAiCompatibleModel preserves extra_content (thought_signature) and parallel SSE tool calls without index', async () => {
  const model = createModel({ apiKey: 'k', baseUrl: 'https://example.test/v1', model: 'gemini-3.6-flash' });
  const originalFetch = globalThis.fetch;
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const sseChunks = [
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          role: 'assistant',
          tool_calls: [{
            id: 'call_a',
            type: 'function',
            function: { name: 'workspace_read', arguments: '{"path":"a.txt"}' },
            extra_content: { google: { thought_signature: 'SIG_ABC' } },
          }],
        },
      }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          role: 'assistant',
          tool_calls: [{
            id: 'call_b',
            type: 'function',
            function: { name: 'workspace_read', arguments: '{"path":"b.txt"}' },
          }],
        },
      }],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`,
    'data: [DONE]\n\n',
  ];
  let callNum = 0;
  globalThis.fetch = (async (_url, init) => {
    capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    callNum += 1;
    if (callNum === 1) {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return jsonResponse({ choices: [{ message: { content: 'done' } }] });
  }) as typeof fetch;

  try {
    const tools = [{ name: 'workspace.read', description: 'Read file', inputSchema: { type: 'object' } }];
    const turn1 = await model!.stream!([{ role: 'user', content: 'read both' }], tools);
    assert.equal(turn1.toolCalls.length, 2, 'parallel SSE tool calls without index must stay separate');
    assert.equal(turn1.toolCalls[0]?.id, 'call_a');
    assert.equal(turn1.toolCalls[0]?.name, 'workspace.read');
    assert.deepEqual(turn1.toolCalls[0]?.extraContent, { google: { thought_signature: 'SIG_ABC' } });
    assert.equal(turn1.toolCalls[1]?.id, 'call_b');
    assert.equal(turn1.toolCalls[1]?.arguments, '{"path":"b.txt"}');
    assert.equal(turn1.toolCalls[1]?.extraContent, undefined);

    await model!.complete([
      { role: 'user', content: 'read both' },
      { role: 'assistant', content: '', toolCalls: turn1.toolCalls },
      { role: 'tool', toolCallId: 'call_a', content: '10' },
      { role: 'tool', toolCallId: 'call_b', content: '20' },
    ], tools);

    const replayMsgs = capturedPayloads[1]?.messages as Array<{ role: string; tool_calls?: Array<Record<string, unknown>> }>;
    const assistantMsg = replayMsgs.find(m => m.role === 'assistant');
    assert.deepEqual(assistantMsg?.tool_calls?.[0]?.extra_content, { google: { thought_signature: 'SIG_ABC' } });
    assert.equal('extra_content' in (assistantMsg?.tool_calls?.[1] ?? {}), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

