import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { userConfigPath } from '@grantbound/harness-engine';
import { HarnessSessionController, startHarnessServer } from '../src/index.js';

interface RecordedProviderCall {
  path: string;
  authHeader?: string;
  anthropicKey?: string;
  body: Record<string, unknown>;
}

async function startMockProviderGateway() {
  const calls: RecordedProviderCall[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    calls.push({
      path: req.url ?? '',
      authHeader: req.headers.authorization,
      anthropicKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
      body,
    });

    if (req.url === '/v1/messages') {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } })}\n\n`);
        if (body.thinking) {
          res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'anthropic thoughts' } })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `Anthropic reply (${String(body.model)})` } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        content: [{ type: 'text', text: `Anthropic reply (${String(body.model)})` }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 8 },
      }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `OpenAI reply (${String(body.model)})` } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 6 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: `OpenAI reply (${String(body.model)})` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 6 },
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>(resolve => srv.close(() => resolve())),
  };
}

test('Server /api/models CRUD encrypts per-model keys and POST /api/sessions/:id/message routes each message to its selected model & thinking level', async () => {
  const cfgDir = join(tmpdir(), `gb-srv-models-cfg-${randomUUID()}`);
  const wsDir = join(tmpdir(), `gb-srv-models-ws-${randomUUID()}`);
  await mkdir(cfgDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });

  const prevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.GRANTBOUND_CONFIG_DIR = cfgDir;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;

  const gateway = await startMockProviderGateway();
  const controller = await HarnessSessionController.create({ workspaceDir: wsDir, approvalMode: 'ask' });
  const srv = await startHarnessServer(controller, { port: 0 });

  try {
    // 1. Add OpenAI-compatible profile with its own encrypted key
    const addOpenAi = await fetch(`${srv.url}/api/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'gpt-fast',
        label: 'GPT Fast',
        provider: 'openai',
        model: 'gpt-6.1-terra',
        baseUrl: `${gateway.baseUrl}/v1`,
        apiKey: 'sk-openai-profile-secret',
        defaultThinking: 'low',
      }),
    });
    assert.equal(addOpenAi.status, 201);

    // 2. Add Anthropic profile as default with its own encrypted key
    const addAnthropic = await fetch(`${srv.url}/api/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'claude-deep',
        label: 'Claude Deep',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        baseUrl: gateway.baseUrl,
        apiKey: 'sk-ant-profile-secret',
        defaultThinking: 'high',
        setDefault: true,
      }),
    });
    assert.equal(addAnthropic.status, 201);

    // Verify zero plaintext keys in config.json or GET /api/config
    const rawOnDisk = await readFile(userConfigPath(), 'utf8');
    assert.doesNotMatch(rawOnDisk, /sk-openai-profile-secret/);
    assert.doesNotMatch(rawOnDisk, /sk-ant-profile-secret/);

    const listRes = await fetch(`${srv.url}/api/models`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json() as {
      models: Array<{ id: string; isDefault: boolean; configured: boolean; defaultThinking?: string }>;
      defaultModelId: string;
    };
    assert.equal(listData.models.length, 2);
    assert.equal(listData.defaultModelId, 'claude-deep');
    assert.equal(listData.models.every(m => m.configured), true);

    // Create a session and verify invalid thinkingLevel is rejected with 400
    const createdSess = await fetch(`${srv.url}/api/sessions/new`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Multi-model chat' }),
    });
    const { session } = await createdSess.json() as { session: { runId: string } };
    const sid = session.runId;

    const badThinking = await fetch(`${srv.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'fail', modelId: 'claude-deep', thinkingLevel: 'galactic' }),
    });
    assert.equal(badThinking.status, 400);

    // Wait helper for run completion
    const sendAndWait = async (payload: { prompt: string; modelId: string; thinkingLevel: string }) => {
      let resolveDone!: () => void;
      let rejectDone!: (err: Error) => void;
      const donePromise = new Promise<void>((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      });
      const unsub = controller.subscribe(ev => {
        if (ev.type === 'run_finished' && ev.sessionId === sid) {
          unsub();
          resolveDone();
        } else if (ev.type === 'error' && ev.sessionId === sid) {
          unsub();
          rejectDone(new Error(ev.message));
        }
      });
      const res = await fetch(`${srv.url}/api/sessions/${sid}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 202);
      await donePromise;
    };

    // Message 1: Claude Deep with max thinking
    await sendAndWait({ prompt: 'Design the architecture', modelId: 'claude-deep', thinkingLevel: 'max' });
    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0]?.path, '/v1/messages');
    assert.equal(gateway.calls[0]?.anthropicKey, 'sk-ant-profile-secret');
    assert.equal(gateway.calls[0]?.body.model, 'claude-opus-5-5');
    assert.deepEqual(gateway.calls[0]?.body.thinking, { type: 'enabled', budget_tokens: 32768 });
    assert.ok(Number(gateway.calls[0]?.body.max_tokens) >= 32768 + 4096);

    // Message 2 (same chat): GPT Fast with low thinking
    await sendAndWait({ prompt: 'Rename variable', modelId: 'gpt-fast', thinkingLevel: 'low' });
    assert.equal(gateway.calls.length, 2);
    assert.equal(gateway.calls[1]?.path, '/v1/chat/completions');
    assert.equal(gateway.calls[1]?.authHeader, 'Bearer sk-openai-profile-secret');
    assert.equal(gateway.calls[1]?.body.model, 'gpt-6.1-terra');
    assert.equal(gateway.calls[1]?.body.reasoning_effort, 'low');

    // Message 3 (same chat): Claude Deep with thinking explicitly OFF (overrides defaultThinking: 'high')
    await sendAndWait({ prompt: 'Quick one-liner', modelId: 'claude-deep', thinkingLevel: 'off' });
    assert.equal(gateway.calls.length, 3);
    assert.equal(gateway.calls[2]?.path, '/v1/messages');
    assert.equal('thinking' in gateway.calls[2]!.body, false);

    // Verify persisted session events recorded per-message modelId, modelLabel, and thinkingLevel
    const detailRes = await fetch(`${srv.url}/api/sessions/${sid}`);
    const detail = await detailRes.json() as {
      events: Array<{ kind: string; modelId?: string; modelLabel?: string; thinkingLevel?: string }>;
    };
    const assistantEvents = detail.events.filter(e => e.kind === 'assistant');
    assert.equal(assistantEvents.length, 3);
    assert.equal(assistantEvents[0]?.modelId, 'claude-deep');
    assert.equal(assistantEvents[0]?.modelLabel, 'Claude Deep');
    assert.equal(assistantEvents[0]?.thinkingLevel, 'max');
    assert.equal(assistantEvents[1]?.modelId, 'gpt-fast');
    assert.equal(assistantEvents[1]?.modelLabel, 'GPT Fast');
    assert.equal(assistantEvents[1]?.thinkingLevel, 'low');
    assert.equal(assistantEvents[2]?.modelId, 'claude-deep');
    assert.equal(assistantEvents[2]?.thinkingLevel, 'off');

    // Switch default, test connection by modelId, and delete a model
    const setDefRes = await fetch(`${srv.url}/api/models/gpt-fast/default`, { method: 'POST' });
    assert.equal(setDefRes.status, 200);
    const setDefBody = await setDefRes.json() as { defaultModelId?: string };
    assert.equal(setDefBody.defaultModelId, 'gpt-fast');

    const testConn = await fetch(`${srv.url}/api/config/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'claude-deep' }),
    });
    assert.equal(testConn.status, 200);
    const testBody = await testConn.json() as { ok: boolean; provider: string; model: string };
    assert.equal(testBody.ok, true);
    assert.equal(testBody.provider, 'anthropic');
    assert.equal(testBody.model, 'claude-opus-5-5');

    const delRes = await fetch(`${srv.url}/api/models/gpt-fast`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json() as { removed: boolean; settings: { defaultModelId?: string } };
    assert.equal(delBody.removed, true);
    assert.equal(delBody.settings.defaultModelId, 'claude-deep');
  } finally {
    await srv.close();
    controller.close();
    await gateway.close();
    if (prevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
    else process.env.GRANTBOUND_CONFIG_DIR = prevCfgDir;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    await rm(cfgDir, { recursive: true, force: true });
    await rm(wsDir, { recursive: true, force: true });
  }
});
