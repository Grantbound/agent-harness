import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessSessionController, startHarnessServer } from '../src/index.js';

test('Studio Gaps Server APIs: prepareAction, strict sandbox, protected catalog, files, subagents, skills, secrets PATCH, views dismiss & receipt verify/export', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-studio-gaps-'));
  const cfgDir = await mkdtemp(join(tmpdir(), 'gb-studio-cfg-'));
  const prevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = cfgDir;

  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'hello.ts'), 'export const greeting = "hello";\n', 'utf8');
  await writeFile(join(dir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

  const controller = await HarnessSessionController.create({ workspaceDir: dir, approvalMode: 'ask' });
  const srv = await startHarnessServer(controller, { port: 0, authToken: 'studio-tok' });
  const headers = { authorization: 'Bearer studio-tok', 'content-type': 'application/json' };

  try {
    // 1. /api/health omits runningSessionIds when unauthenticated, includes it when authenticated
    const unauthHealth = (await (await fetch(`${srv.url}/api/health`)).json()) as Record<string, unknown>;
    assert.equal(unauthHealth.authenticated, false);
    assert.equal('runningSessionIds' in unauthHealth, false);

    const authHealth = (await (await fetch(`${srv.url}/api/health`, { headers })).json()) as {
      authenticated: boolean;
      runningSessionIds: string[];
    };
    assert.equal(authHealth.authenticated, true);
    assert.ok(Array.isArray(authHealth.runningSessionIds));

    // 2. Policy catalog marks system-protected guardrails & owner policies
    const polRes = (await (await fetch(`${srv.url}/api/policies`, { headers })).json()) as {
      catalog: Array<{ id: string; protected: boolean }>;
    };
    const guardEntry = polRes.catalog.find(e => e.id === 'external-input-guard-workspace.bash');
    assert.ok(guardEntry);
    assert.equal(guardEntry.protected, true);
    const ownerEntry = polRes.catalog.find(e => e.id.endsWith('-owner-all'));
    assert.ok(ownerEntry);
    assert.equal(ownerEntry.protected, true);

    // 3. PUT /api/config accepts and persists osSandbox: 'strict'
    const putCfg = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ osSandbox: 'strict' }),
    });
    assert.equal(putCfg.status, 200);
    const cfgBody = (await putCfg.json()) as { config: { osSandbox?: string } };
    assert.equal(cfgBody.config.osSandbox, 'strict');

    // 4. POST /api/actions/prepare -> POST /api/actions with confirmation.inputHash executes workspace.bash
    const view = (await (await fetch(`${srv.url}/api/view?subject=human`, { headers })).json()) as {
      capabilities: Array<{ id: string; actionToken?: string }>;
    };
    const bashTok = view.capabilities.find(c => c.id === 'workspace.bash')?.actionToken;
    assert.ok(bashTok);

    // Without confirmation still 403
    const unconfirmed = await fetch(`${srv.url}/api/actions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'workspace.bash', input: { command: 'echo ok' }, actionToken: bashTok }),
    });
    assert.equal(unconfirmed.status, 403);

    // Prepare returns inputHash & preview
    const prepRes = await fetch(`${srv.url}/api/actions/prepare`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'workspace.bash', input: { command: 'echo confirmed-studio' } }),
    });
    assert.equal(prepRes.status, 200);
    const prepared = (await prepRes.json()) as { inputHash: string; requiresConfirmation: boolean };
    assert.ok(prepared.inputHash);
    assert.equal(prepared.requiresConfirmation, true);

    // Execute with prepared confirmation succeeds (reset osSandbox to off first so echo runs in any container)
    await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ osSandbox: 'off' }),
    });
    const confirmed = await fetch(`${srv.url}/api/actions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'workspace.bash',
        input: { command: 'echo confirmed-studio' },
        actionToken: bashTok,
        confirmation: { inputHash: prepared.inputHash },
      }),
    });
    assert.equal(confirmed.status, 200);

    // 5. Read-only workspace file browser + .harness denial + binary rejection
    const filesRes = await fetch(`${srv.url}/api/workspace/files`, { headers });
    assert.equal(filesRes.status, 200);
    const filesData = (await filesRes.json()) as { entries: Array<{ name: string; kind: string }> };
    assert.ok(filesData.entries.some(e => e.name === 'src' && e.kind === 'dir'));
    assert.ok(!filesData.entries.some(e => e.name === '.harness'));

    const fileRes = await fetch(`${srv.url}/api/workspace/file?path=${encodeURIComponent('src/hello.ts')}`, { headers });
    assert.equal(fileRes.status, 200);
    const fileData = (await fileRes.json()) as { content: string; truncated: boolean };
    assert.match(fileData.content, /greeting/);
    assert.equal(fileData.truncated, false);

    const denyInternal = await fetch(`${srv.url}/api/workspace/files?dir=.harness`, { headers });
    assert.equal(denyInternal.status, 403);
    const denyBinary = await fetch(`${srv.url}/api/workspace/file?path=binary.bin`, { headers });
    assert.equal(denyBinary.status, 415);

    // 6. Subagents CRUD
    const createSa = await fetch(`${srv.url}/api/subagents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'auditor',
        displayName: 'Security Auditor',
        allow: ['workspace.read', 'workspace.grep'],
        promptText: 'Audit files for security issues.',
      }),
    });
    assert.equal(createSa.status, 201);
    const getSa = await fetch(`${srv.url}/api/subagents/auditor`, { headers });
    assert.equal(getSa.status, 200);
    const getSaBody = (await getSa.json()) as { subagent: { name: string; promptText: string; allow: string[] } };
    assert.equal(getSaBody.subagent.name, 'auditor');
    assert.match(getSaBody.subagent.promptText, /Audit files/);
    const delSa = await fetch(`${srv.url}/api/subagents/auditor`, { method: 'DELETE', headers });
    assert.equal(delSa.status, 200);

    // 7. Skills read & write
    const putSkill = await fetch(`${srv.url}/api/skills/review-checklist`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '---\nname: review-checklist\ndescription: Review PRs\n---\n\n# Steps\n1. Check tests.\n' }),
    });
    assert.equal(putSkill.status, 200);
    const getSkill = await fetch(`${srv.url}/api/skills/review-checklist`, { headers });
    assert.equal(getSkill.status, 200);
    const skillBody = (await getSkill.json()) as { content: string };
    assert.match(skillBody.content, /Check tests/);

    // 8. PATCH /api/secrets/:name updates targets without re-entering plaintext value
    const createSec = await fetch(`${srv.url}/api/secrets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'DEMO_API_KEY', value: 'super-secret-value-12345', scope: 'workspace', allow: ['workspace.bash'] }),
    });
    assert.equal(createSec.status, 201);
    const patchSec = await fetch(`${srv.url}/api/secrets/DEMO_API_KEY`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ scope: 'workspace', allow: ['mcp:github', 'voice:transcribe'] }),
    });
    assert.equal(patchSec.status, 200);
    const patchedSec = (await patchSec.json()) as { secret: { allow: string[] } };
    assert.deepEqual(patchedSec.secret.allow, ['mcp:github', 'voice:transcribe']);

    // 9. DELETE /api/views/:id dismisses an active view
    const emitView = await fetch(`${srv.url}/api/actions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'harness.view.emit',
        input: { title: 'Demo Card', kind: 'card', data: { status: 'ready' } },
        actionToken: view.capabilities.find(c => c.id === 'harness.view.emit')?.actionToken,
      }),
    });
    assert.equal(emitView.status, 200);
    const viewsBefore = (await (await fetch(`${srv.url}/api/views`, { headers })).json()) as { views: Array<{ id: string }> };
    assert.equal(viewsBefore.views.length, 1);
    const dismissRes = await fetch(`${srv.url}/api/views/${encodeURIComponent(viewsBefore.views[0]!.id)}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(dismissRes.status, 200);
    const viewsAfter = (await (await fetch(`${srv.url}/api/views`, { headers })).json()) as { views: Array<{ id: string }> };
    assert.equal(viewsAfter.views.length, 0);

    // 10. Receipt chain verify + JSON/CSV export
    const verifyRes = await fetch(`${srv.url}/api/receipts/verify`, { headers });
    assert.equal(verifyRes.status, 200);
    const verifyBody = (await verifyRes.json()) as { valid: boolean; count: number };
    assert.equal(verifyBody.valid, true);
    assert.ok(verifyBody.count >= 1);

    const exportJson = await fetch(`${srv.url}/api/receipts/export?format=json`, { headers });
    assert.equal(exportJson.status, 200);
    const jsonPayload = (await exportJson.json()) as { count: number; receipts: unknown[] };
    assert.equal(jsonPayload.count, jsonPayload.receipts.length);

    const exportCsv = await fetch(`${srv.url}/api/receipts/export?format=csv`, { headers });
    assert.equal(exportCsv.status, 200);
    const csvText = await exportCsv.text();
    assert.ok(csvText.startsWith('id,createdAt,capability,operation,status,actor,approvedBy,reasonCode,eventHash,reversibleBy,reversedAt'));
  } finally {
    await srv.close();
    controller.close();
    if (prevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
    else process.env.GRANTBOUND_CONFIG_DIR = prevCfgDir;
    await rm(dir, { recursive: true, force: true });
    await rm(cfgDir, { recursive: true, force: true });
  }
});

test('Studio Bug Fixes & Parity APIs: double-undo returns 409, session receipts filter, persistent scoped views, DELETE skill, engine config, effectiveOsSandbox, and concurrent MCP isolation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-studio-fixes-'));
  const cfgDir = await mkdtemp(join(tmpdir(), 'gb-studio-fixes-cfg-'));
  const prevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = cfgDir;

  await mkdir(join(dir, 'skills', 'repo-skill'), { recursive: true });
  await writeFile(join(dir, 'skills', 'repo-skill', 'SKILL.md'), '---\nname: repo-skill\ndescription: Committed skill\n---\nBody\n', 'utf8');

  let controller = await HarnessSessionController.create({ workspaceDir: dir, approvalMode: 'autonomous' });
  let srv = await startHarnessServer(controller, { port: 0, authToken: 'fix-tok' });
  const headers = { authorization: 'Bearer fix-tok', 'content-type': 'application/json' };

  try {
    // 1. GET /api/config reports effectiveOsSandbox='auto' by default, and PUT /api/config persists new engine fields
    const cfgBefore = (await (await fetch(`${srv.url}/api/config`, { headers })).json()) as {
      effectiveOsSandbox: string;
      config: Record<string, unknown>;
    };
    assert.equal(cfgBefore.effectiveOsSandbox, 'auto');

    const putEngine = await fetch(`${srv.url}/api/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        reasoningEffort: 'high',
        maxOutputTokens: 8192,
        contextWindow: 200000,
        maxTurns: 30,
        postEditCommand: 'npm run check',
        verifyOnStopCommand: 'npm test',
      }),
    });
    assert.equal(putEngine.status, 200);
    const putBody = (await putEngine.json()) as { config: Record<string, unknown> };
    assert.equal(putBody.config.reasoningEffort, 'high');
    assert.equal(putBody.config.maxOutputTokens, 8192);
    assert.equal(putBody.config.contextWindow, 200000);
    assert.equal(putBody.config.maxTurns, 30);
    assert.equal(putBody.config.postEditCommand, 'npm run check');
    assert.equal(putBody.config.verifyOnStopCommand, 'npm test');

    // 2. Write a file via capability, undo it once (200), then attempt double-undo (409 RECEIPT_ALREADY_REVERSED)
    const writeExec = await controller.grantbound.executeWithResult({
      subject: controller.coder,
      capability: 'workspace.write',
      input: { path: 'undo-me.txt', content: 'v1\n' },
      purpose: 'coding',
      context: { channel: 'gui', workspace: controller.workspace.root, sessionId: 'sess-1' },
    });
    assert.equal(writeExec.receipt.status, 'succeeded');
    controller.runtime.checkpoints?.bindReceipt(writeExec.receipt.decision.requestId, writeExec.receipt.id);

    // Session-scoped receipt filter returns only sess-1 receipt
    const sess1Receipts = (await (await fetch(`${srv.url}/api/receipts?sessionId=sess-1`, { headers })).json()) as {
      receipts: Array<{ id: string }>;
    };
    assert.ok(sess1Receipts.receipts.some(r => r.id === writeExec.receipt.id));
    const otherReceipts = (await (await fetch(`${srv.url}/api/receipts?sessionId=sess-other`, { headers })).json()) as {
      receipts: Array<{ id: string }>;
    };
    assert.equal(otherReceipts.receipts.length, 0);

    const firstUndo = await fetch(`${srv.url}/api/receipts/${encodeURIComponent(writeExec.receipt.id)}/reverse`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(firstUndo.status, 200);

    // Original receipt must immediately reflect reversedAt in GET /api/receipts (no server restart required)
    const afterUndoList = (await (await fetch(`${srv.url}/api/receipts?sessionId=sess-1`, { headers })).json()) as {
      receipts: Array<{ id: string; reversedAt?: string }>;
    };
    const origAfterUndo = afterUndoList.receipts.find(r => r.id === writeExec.receipt.id);
    assert.ok(origAfterUndo?.reversedAt, 'original receipt should immediately include reversedAt after undo');

    const secondUndo = await fetch(`${srv.url}/api/receipts/${encodeURIComponent(writeExec.receipt.id)}/reverse`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(secondUndo.status, 409);
    const secondBody = (await secondUndo.json()) as { code: string };
    assert.equal(secondBody.code, 'RECEIPT_ALREADY_REVERSED');

    const secondUndoForce = await fetch(`${srv.url}/api/receipts/${encodeURIComponent(writeExec.receipt.id)}/reverse`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(secondUndoForce.status, 409);
    const secondForceBody = (await secondUndoForce.json()) as { code: string };
    assert.equal(secondForceBody.code, 'RECEIPT_ALREADY_REVERSED');

    // 3. DELETE /api/skills/:name deletes .harness/skills/* and blocks committed skills/*
    const saveWsSkill = await fetch(`${srv.url}/api/skills/temp-skill`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: '---\nname: temp-skill\ndescription: Temp\n---\nHello\n' }),
    });
    assert.equal(saveWsSkill.status, 200);
    const delWsSkill = await fetch(`${srv.url}/api/skills/temp-skill`, { method: 'DELETE', headers });
    assert.equal(delWsSkill.status, 200);
    const getDeletedSkill = await fetch(`${srv.url}/api/skills/temp-skill`, { headers });
    assert.equal(getDeletedSkill.status, 404);

    const delRepoSkill = await fetch(`${srv.url}/api/skills/repo-skill`, { method: 'DELETE', headers });
    assert.equal(delRepoSkill.status, 403);

    // 4. Session-scoped views persist across controller restart
    await controller.grantbound.executeWithResult({
      subject: controller.coder,
      capability: 'harness.view.emit',
      input: { id: 'persisted-v1', title: 'Chat 1 Card', kind: 'card', data: { chat: 1 } },
      purpose: 'coding',
      context: { channel: 'gui', workspace: controller.workspace.root, sessionId: 'chat-1' },
    });
    await controller.grantbound.executeWithResult({
      subject: controller.coder,
      capability: 'harness.view.emit',
      input: { id: 'persisted-v2', title: 'Chat 2 Card', kind: 'card', data: { chat: 2 } },
      purpose: 'coding',
      context: { channel: 'gui', workspace: controller.workspace.root, sessionId: 'chat-2' },
    });

    const chat1Views = (await (await fetch(`${srv.url}/api/views?sessionId=chat-1`, { headers })).json()) as {
      views: Array<{ id: string; sessionId?: string }>;
    };
    assert.equal(chat1Views.views.length, 1);
    assert.equal(chat1Views.views[0]?.id, 'persisted-v1');

    // Restart controller & server to confirm SQLite view hydration
    await srv.close();
    controller.close();
    controller = await HarnessSessionController.create({ workspaceDir: dir, approvalMode: 'autonomous' });
    srv = await startHarnessServer(controller, { port: 0, authToken: 'fix-tok' });

    const hydratedViews = (await (await fetch(`${srv.url}/api/views`, { headers })).json()) as {
      views: Array<{ id: string }>;
    };
    assert.equal(hydratedViews.views.length, 2);

    // 5. Concurrent /mcp requests with different mcp-session-id headers do not leak session state
    const [mcp1, mcp2] = await Promise.all([
      fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': 'mcp-a' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': 'mcp-b' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      }),
    ]);
    assert.equal(mcp1.status, 200);
    assert.equal(mcp2.status, 200);
  } finally {
    await srv.close();
    controller.close();
    if (prevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
    else process.env.GRANTBOUND_CONFIG_DIR = prevCfgDir;
    await rm(dir, { recursive: true, force: true });
    await rm(cfgDir, { recursive: true, force: true });
  }
});
