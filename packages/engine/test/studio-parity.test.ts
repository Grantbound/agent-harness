import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProgressChunk } from '@grantbound/core';
import {
  createHarnessCup,
  ensureHarnessLayout,
  openGrantboundStore,
  resolveModelConfig,
  saveUserConfig,
  Workspace,
  type LanguageModel,
} from '../src/index.js';

test('Engine Studio parity: subagent streams live progress, views persist per-session in SQLite, and UserConfig feeds resolveModelConfig', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-studio-parity-eng-'));
  const cfgDir = await mkdtemp(join(tmpdir(), 'gb-studio-parity-cfg-'));
  const prevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.GRANTBOUND_CONFIG_DIR = cfgDir;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;

  await writeFile(join(dir, 'sample.txt'), 'hello world\n', 'utf8');
  const workspace = new Workspace(dir);
  await ensureHarnessLayout(workspace);
  const store = openGrantboundStore(workspace);
  await store.ready;

  try {
    // 1. UserConfig engine settings feed resolveModelConfig
    await saveUserConfig({
      provider: 'openai',
      apiKey: 'sk-test-parity',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-3.1-pro-preview',
      reasoningEffort: 'high',
      maxOutputTokens: 16384,
      contextWindow: 500000,
      maxTurns: 25,
      postEditCommand: 'npm run check',
      verifyOnStopCommand: 'npm test',
    });
    const resolved = resolveModelConfig(undefined, dir);
    assert.ok(resolved);
    assert.equal(resolved.reasoningEffort, 'high');
    assert.equal(resolved.maxTokens, 16384);
    assert.equal(resolved.model, 'gemini-3.1-pro-preview');

    // 2. Views persist per-session in SQLite and clean up on deleteSession
    await store.saveView?.({
      id: 'v-sess-a',
      sessionId: 'sess-a',
      title: 'View A',
      kind: 'card',
      data: { ok: true },
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await store.saveView?.({
      id: 'v-sess-b',
      sessionId: 'sess-b',
      title: 'View B',
      kind: 'card',
      data: { ok: true },
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    const onlyA = await store.listViews?.('sess-a');
    assert.equal(onlyA?.length, 1);
    assert.equal(onlyA?.[0]?.id, 'v-sess-a');

    await store.upsertSessionMeta('agent:coder', 'sess-a', { title: 'Session A' });
    await store.deleteSession('agent:coder', 'sess-a');
    const afterDelA = await store.listViews?.();
    assert.equal(afterDelA?.length, 1);
    assert.equal(afterDelA?.[0]?.id, 'v-sess-b');

    // 3. Subagent streams live progress chunks through context.onProgress
    let subCalls = 0;
    const mockModel: LanguageModel = {
      async complete() {
        subCalls++;
        if (subCalls === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: 'workspace.read', arguments: JSON.stringify({ path: 'sample.txt' }) }],
          };
        }
        return { text: 'Read sample.txt successfully.', toolCalls: [] };
      },
    };
    const { grantbound, coder, runtime } = createHarnessCup(workspace, {
      store,
      approvalMode: 'autonomous',
      osSandbox: 'off',
    });
    runtime.model = mockModel;

    const progressChunks: ProgressChunk[] = [];
    const exec = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.subagent.run',
      input: {
        name: 'reader',
        goal: 'Read sample.txt',
        prompt: 'You read files.',
        allow: ['workspace.read'],
      },
      purpose: 'coding',
      context: { channel: 'gui', workspace: workspace.root, sessionId: 'sess-progress' },
      onProgress: chunk => {
        progressChunks.push(chunk);
      },
    });
    assert.equal(exec.receipt.status, 'succeeded');
    const joined = progressChunks.map(c => c.text ?? '').join('');
    assert.match(joined, /\[reader\] starting subagent run/);
    assert.match(joined, /\[reader\] turn 1/);
    assert.match(joined, /\[reader\] → workspace\.read sample\.txt/);
    assert.match(joined, /\[reader\] ✓ workspace\.read \(succeeded\)/);
    assert.match(joined, /\[reader\] finished in 2 turn/);
  } finally {
    store.close();
    if (prevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
    else process.env.GRANTBOUND_CONFIG_DIR = prevCfgDir;
    if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic;
    await rm(dir, { recursive: true, force: true });
    await rm(cfgDir, { recursive: true, force: true });
  }
});
