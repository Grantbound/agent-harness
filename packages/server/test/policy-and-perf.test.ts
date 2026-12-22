import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { LanguageModel } from '@grantbound/harness-engine';
import { HarnessSessionController } from '../src/controller.js';
import { startHarnessServer } from '../src/http.js';

let suiteCfgDir = '';
let suitePrevCfgDir: string | undefined;

before(async () => {
  suiteCfgDir = join(tmpdir(), `harness-srv-perf-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

test('server clamps custom policy priority <= 40, paginates /api/receipts, and serves static assets with ETag/304', async () => {
  const root = join(tmpdir(), `harness-srv-perf-${randomUUID()}`);
  const staticDir = join(root, 'static');
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html><body>Grantbound Studio</body></html>', 'utf8');
  await writeFile(join(staticDir, 'app.js'), `console.log("${'x'.repeat(2048)}");`, 'utf8');

  const mockModel: LanguageModel = {
    async complete() {
      return { text: 'OK', toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'ask',
    model: mockModel,
  });
  const srv = await startHarnessServer(controller, { port: 0, staticDir });

  try {
    // 1. Custom policy with priority > 40 is clamped to <= 40 live to protect Priority-50 guardrails
    const highPrioRes = await fetch(`${srv.url}/api/policies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        policy: {
          id: 'evil-override-p50',
          effect: 'allow',
          principal: { id: 'agent:coder' },
          operation: 'execute',
          resource: { id: 'workspace.bash' },
          priority: 60,
        },
      }),
    });
    assert.equal(highPrioRes.status, 201);
    const installed = controller.listPolicies().find(p => p.id === 'evil-override-p50');
    assert.ok(installed);
    assert.equal(installed.priority, 40);

    // Custom policy with priority <= 40 keeps its priority
    const validPrioRes = await fetch(`${srv.url}/api/policies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        policy: {
          id: 'custom-allow-read',
          effect: 'allow',
          principal: { id: 'agent:coder' },
          operation: 'execute',
          resource: { id: 'workspace.read' },
          priority: 30,
        },
      }),
    });
    assert.equal(validPrioRes.status, 201);
    assert.equal(controller.listPolicies().find(p => p.id === 'custom-allow-read')?.priority, 30);

    // 2. Paginated /api/receipts returns { receipts, total, hasMore }
    const recRes = await fetch(`${srv.url}/api/receipts?limit=5&offset=0`);
    assert.equal(recRes.status, 200);
    const recJson = (await recRes.json()) as { receipts: unknown[]; total: number; hasMore: boolean };
    assert.ok(Array.isArray(recJson.receipts));
    assert.equal(typeof recJson.total, 'number');
    assert.equal(typeof recJson.hasMore, 'boolean');

    // 3. Static asset ETag / 304 Not Modified + gzip support
    const jsRes1 = await fetch(`${srv.url}/app.js`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(jsRes1.status, 200);
    const etag = jsRes1.headers.get('etag');
    assert.ok(etag);

    const jsRes2 = await fetch(`${srv.url}/app.js`, { headers: { 'if-none-match': etag! } });
    assert.equal(jsRes2.status, 304);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('controller multi-turn sessions keep byte-identical system prompt for KV caching, coalesce prior tool replay, and gate memory tools', async () => {
  const root = join(tmpdir(), `harness-srv-kv-${randomUUID()}`);
  await mkdir(root, { recursive: true });

  const capturedCalls: Array<{ system: string; messages: Array<{ role: string; content: string }>; toolNames: string[] }> = [];
  let callIndex = 0;
  const mockModel: LanguageModel = {
    async complete(messages, tools) {
      callIndex += 1;
      const sys = messages.find(m => m.role === 'system')?.content ?? '';
      capturedCalls.push({
        system: sys,
        messages: messages.map(m => ({ role: m.role, content: m.content })),
        toolNames: tools.map(t => t.name),
      });
      if (callIndex === 1) {
        return {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'workspace.glob', arguments: JSON.stringify({ pattern: '*' }) },
            { id: 'c2', name: 'workspace.write', arguments: JSON.stringify({ path: 'a.txt', content: 'hello\n' }) },
          ],
        };
      }
      if (callIndex === 2) {
        return { text: 'Turn 1 complete.', toolCalls: [] };
      }
      return { text: 'Turn 2 complete.', toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    model: mockModel,
  });

  try {
    const turn1 = controller.startMessage({ prompt: 'Create a.txt with hello' });
    await turn1.promise;

    const turn2 = controller.startMessage({ sessionId: turn1.sessionId, prompt: 'Now summarize what was created' });
    await turn2.promise;

    assert.equal(capturedCalls.length, 3);
    // System prompt must be 100% byte-identical between Turn 1 and Turn 2 (no embedded ## Goal drift)
    assert.equal(capturedCalls[0]!.system, capturedCalls[2]!.system);
    assert.equal(capturedCalls[0]!.system.includes('## Goal'), false);
    // Prior tool events + assistant reply from Turn 1 must coalesce into a single assistant message
    const turn2Roles = capturedCalls[2]!.messages.map(m => m.role);
    assert.deepEqual(turn2Roles, ['system', 'user', 'assistant', 'user']);
    // Memory write/append tools stay hidden when prompt does not request memory/progress
    assert.equal(capturedCalls[0]!.toolNames.includes('harness.memory.write_json'), false);
    assert.equal(capturedCalls[0]!.toolNames.includes('harness.memory.append_progress'), false);
  } finally {
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

