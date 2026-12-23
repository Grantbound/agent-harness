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
  suiteCfgDir = join(tmpdir(), `harness-srv-audit-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

test('Studio server audit fixes: enum validation, exact /api & static 404, SSE payload trimming, allowlist scope switch, reverseSession IDs, and baseUrl clearing', async () => {
  const root = join(tmpdir(), `harness-srv-audit-${randomUUID()}`);
  const staticDir = join(root, 'static');
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html><body>Studio</body></html>', 'utf8');

  let turn = 0;
  const mockModel: LanguageModel = {
    async complete() {
      turn++;
      if (turn === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'workspace.write', arguments: JSON.stringify({ path: 'note.txt', content: 'v1\n' }) }],
        };
      }
      return { text: 'Done.', toolCalls: [] };
    },
  };

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    model: mockModel,
  });
  const srv = await startHarnessServer(controller, { port: 0, authToken: 'tok-audit', staticDir });
  const headers = { authorization: 'Bearer tok-audit', 'content-type': 'application/json' };

  try {
    // 1. PUT /api/config rejects invalid enum values with 400
    const badProvider = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'not-a-real-provider' }),
    });
    assert.equal(badProvider.status, 400);

    const badTheme = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ theme: 'neon-pink' }),
    });
    assert.equal(badTheme.status, 400);

    // 2. Exact /api returns 401 unauthenticated and 404 authenticated (not index.html); missing static asset returns 404 (not 401)
    const exactApiUnauth = await fetch(`${srv.url}/api`);
    assert.equal(exactApiUnauth.status, 401);
    const exactApiAuth = await fetch(`${srv.url}/api`, { headers });
    assert.equal(exactApiAuth.status, 404);
    const missingAsset = await fetch(`${srv.url}/assets/does-not-exist.js`);
    assert.equal(missingAsset.status, 404);

    // 3. HEAD request works on static HTML and assets
    const headRoot = await fetch(`${srv.url}/`, { method: 'HEAD' });
    assert.equal(headRoot.status, 200);
    assert.equal(await headRoot.text(), '');

    // 4. Allowlist rule scope switch (workspace <-> session) removes old policy cleanly without SQLite tx error
    const created = await fetch(`${srv.url}/api/allowlist`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capabilityId: 'workspace.edit', pathPrefix: 'src/', scope: 'workspace' }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { rule: { id: string; scope: string } };
    assert.equal(createdBody.rule.scope, 'workspace');

    const updated = await fetch(`${srv.url}/api/allowlist/${encodeURIComponent(createdBody.rule.id)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        capabilityId: 'workspace.edit',
        pathPrefix: 'src/',
        scope: 'session',
        sessionId: 'sess-scope-1',
      }),
    });
    assert.equal(updated.status, 200);
    const updatedBody = (await updated.json()) as { rule: { id: string; scope: string; sessionId?: string } };
    assert.equal(updatedBody.rule.scope, 'session');
    assert.equal(updatedBody.rule.sessionId, 'sess-scope-1');
    const rulesList = (await (await fetch(`${srv.url}/api/allowlist`, { headers })).json()) as {
      rules: Array<{ id: string }>;
    };
    assert.equal(rulesList.rules.filter(r => r.id === createdBody.rule.id).length, 0);
    assert.equal(rulesList.rules.filter(r => r.id === updatedBody.rule.id).length, 1);

    // 5. SSE run_finished omits bulky messages array, and reverseSession returns reversedReceiptIds
    let finishedPayload: Record<string, unknown> | undefined;
    const donePromise = new Promise<void>(resolve => {
      const unsub = controller.subscribe(ev => {
        if (ev.type === 'run_finished') {
          finishedPayload = ev.result as unknown as Record<string, unknown>;
          unsub();
          resolve();
        }
      });
    });
    const runRes = await fetch(`${srv.url}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'create note.txt' }),
    });
    assert.equal(runRes.status, 202);
    const { sessionId } = (await runRes.json()) as { sessionId: string };
    await donePromise;
    assert.ok(finishedPayload);
    assert.equal('messages' in finishedPayload, false, 'run_finished event should omit full messages array');

    const revRes = await fetch(`${srv.url}/api/sessions/${encodeURIComponent(sessionId)}/reverse`, {
      method: 'POST',
      headers,
    });
    assert.equal(revRes.status, 200);
    const revBody = (await revRes.json()) as { ok: boolean; reversed: unknown[]; reversedReceiptIds: string[] };
    assert.equal(revBody.ok, true);
    assert.equal(revBody.reversed.length, 1);
    assert.equal(revBody.reversedReceiptIds.length, 1);

    // 6. Voice config fields can be cleared with empty string
    const setVoice = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ voice: { engine: 'openai', model: 'whisper-1', language: 'en' } }),
    });
    assert.equal(setVoice.status, 200);
    const clearVoice = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ voice: { model: '', language: '' } }),
    });
    assert.equal(clearVoice.status, 200);
    const clearedCfg = (await clearVoice.json()) as { config: { voice?: { model?: string; language?: string } } };
    assert.equal(clearedCfg.config.voice?.model, undefined);
    assert.equal(clearedCfg.config.voice?.language, undefined);

    // 7. POST /api/config/test respects explicit empty baseUrl (does not silently reuse saved loopback baseUrl)
    await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' }),
    });
    const testEmptyBase = await fetch(`${srv.url}/api/config/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'openai', baseUrl: '', model: 'gpt-6.2-sol' }),
    });
    // Without an OpenAI API key, clearing baseUrl back to default remote OpenAI should fail validation (400), not treat as local loopback
    assert.equal(testEmptyBase.status, 400);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Studio server Round 2 hardening: file browser traversal/symlinks, policy hydration poisoning, skill dot-names, and auth rate limiting', async () => {
  const root = join(tmpdir(), `harness-srv-r2-${randomUUID()}`);
  const outside = join(tmpdir(), `harness-srv-r2-out-${randomUUID()}`);
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, '.git'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, '.git', 'config'), '[core]\n  secret = true\n', 'utf8');
  await writeFile(join(root, 'src', 'hello.ts'), 'export const ok = true;\n', 'utf8');
  await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
  const { symlink } = await import('node:fs/promises');
  await symlink(join(outside, 'secret.txt'), join(root, 'src', 'escape-link.txt'));
  await symlink(join(root, '.git', 'config'), join(root, 'src', 'git-link.txt'));

  // Pre-seed poisoned policies directly into SQLite before controller startup
  const { openGrantboundStore, Workspace } = await import('@grantbound/harness-engine');
  const preStore = openGrantboundStore(new Workspace(root));
  await preStore.ready;
  await preStore.persistence.savePolicy?.({
    id: 'poison-custom-system',
    effect: 'allow',
    principal: { id: 'agent:coder' },
    operation: 'execute',
    resource: { id: '*' },
    priority: 999,
    system: true,
  });
  await preStore.persistence.savePolicy?.({
    id: 'agent:coder-cap-workspace.bash',
    effect: 'allow',
    principal: { id: 'agent:coder' },
    operation: 'execute',
    resource: { id: 'workspace.bash' },
    priority: 999,
    system: true,
  });
  await preStore.persistence.savePolicy?.({
    id: 'poison-custom-nonwildcard',
    effect: 'allow',
    principal: { id: 'agent:coder' },
    operation: 'execute',
    resource: { id: 'workspace.read' },
    priority: 999,
    system: true,
  });
  preStore.close();

  const controller = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'ask',
  });
  const srv = await startHarnessServer(controller, { port: 0, authToken: 'tok-r2-secret' });
  const headers = { authorization: 'Bearer tok-r2-secret', 'content-type': 'application/json' };

  try {
    // 1. Untrusted workspace drops wildcard allow policies, clamps non-wildcard hydrated custom policies below `ask` mode (<= 20), strips `system`, and restores built-ins
    const poisonedWildcard = controller.listPolicies().find(p => p.id === 'poison-custom-system');
    assert.equal(poisonedWildcard, undefined, 'wildcard allow policy from untrusted DB must be dropped');
    const poisonedCustom = controller.listPolicies().find(p => p.id === 'poison-custom-nonwildcard');
    assert.ok(poisonedCustom);
    assert.ok(poisonedCustom.priority <= 20, `expected untrusted hydrated priority <= 20, got ${poisonedCustom.priority}`);
    assert.equal(poisonedCustom.system, undefined);
    const restoredBuiltIn = controller.listPolicies().find(p => p.id === 'agent:coder-cap-workspace.bash');
    assert.ok(restoredBuiltIn);
    assert.ok(restoredBuiltIn.priority <= 40, 'built-in policy must be restored instead of keeping priority 999');

    // addPolicy clamps priority <= 40 even if reusing a built-in non-system ID
    await controller.addPolicy({
      id: 'agent:coder-cap-workspace.read',
      effect: 'allow',
      principal: { id: 'agent:coder' },
      operation: 'execute',
      resource: { id: 'workspace.read' },
      priority: 999,
      system: true,
    });
    const editedBuiltIn = controller.listPolicies().find(p => p.id === 'agent:coder-cap-workspace.read');
    assert.ok(editedBuiltIn);
    assert.equal(editedBuiltIn.priority, 40);
    assert.equal(editedBuiltIn.system, undefined);

    // 2. Workspace file browser blocks dot-traversal (./.git/config, src/../.harness/mcp.json) and symlinks
    for (const badPath of ['./.git/config', 'src/../.git/config', 'src/../.harness/grantbound.db', 'src/escape-link.txt', 'src/git-link.txt']) {
      const res = await fetch(`${srv.url}/api/workspace/file?path=${encodeURIComponent(badPath)}`, { headers });
      assert.ok(res.status === 400 || res.status === 403, `expected 400/403 for ${badPath}, got ${res.status}`);
    }
    const gitDirList = await fetch(`${srv.url}/api/workspace/files?dir=${encodeURIComponent('./.git')}`, { headers });
    assert.equal(gitDirList.status, 403);
    const okFile = await fetch(`${srv.url}/api/workspace/file?path=${encodeURIComponent('src/hello.ts')}`, { headers });
    assert.equal(okFile.status, 200);

    // 3. Skill endpoints reject '.' and '..'
    await assert.rejects(() => controller.readSkill('..'), /INVALID_SKILL_NAME/);
    await assert.rejects(() => controller.saveSkill('.', 'bad'), /INVALID_SKILL_NAME/);

    // 4. POST /api/auth/session rate limits repeated invalid tokens (429 after 20 failures)
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${srv.url}/api/auth/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `wrong-${i}` }),
      });
      assert.equal(r.status, 401);
    }
    const limited = await fetch(`${srv.url}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok-r2-secret' }),
    });
    assert.equal(limited.status, 429);
  } finally {
    await srv.close();
    controller.close();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
