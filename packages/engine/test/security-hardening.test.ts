import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { conditions, defineCapability } from '@grantbound/core';
import { CheckpointManager } from '../src/checkpoints.js';
import { validateCliBinaryPath } from '../src/cli-provider.js';
import { compactMessages } from '../src/compaction.js';
import { globWorkspace, grepWorkspace, runBash } from '../src/fs-tools.js';
import { openGrantboundStore } from '../src/grantbound-store.js';
import { addAllowlistRule, GUARDED_CAPABILITIES } from '../src/grants.js';
import { ensureHarnessLayout, loadHarnessState } from '../src/harness-state.js';
import { applyApprovalMode, createHarnessCup } from '../src/host.js';
import { runAgentLoop } from '../src/loop.js';
import type { LanguageModel } from '../src/provider.js';
import { buildSeatbeltProfile, runSandboxedCommand, scrubEnv } from '../src/sandbox.js';
import { SecretManager } from '../src/secrets.js';
import { SessionLog } from '../src/session.js';
import { createSubagent, loadSubagent } from '../src/subagent.js';
import { generateDaemonSpec } from '../src/user-config.js';
import { validateVoiceBinaryPath, validateVoiceEndpoint } from '../src/voice.js';
import { Workspace } from '../src/workspace.js';

async function withTmp(fn: (dir: string) => Promise<void>) {
  const dir = join(tmpdir(), `harness-sec-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('workspace.writeText blocks symlink escapes to files outside workspace', async () => {
  await withTmp(async dir => {
    const wsDir = join(dir, 'ws');
    const outside = join(dir, 'outside.txt');
    await mkdir(wsDir, { recursive: true });
    await writeFile(outside, 'SAFE', 'utf8');
    await symlink(outside, join(wsDir, 'escape.txt'));
    const ws = new Workspace(wsDir);
    await assert.rejects(() => ws.writeText('escape.txt', 'HACKED'), /PATH_OUTSIDE_WORKSPACE/);
    assert.equal(await readFile(outside, 'utf8'), 'SAFE');
  });
});

test('workspace.editText rejects non-unique matches', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    await ws.writeText('dup.txt', 'foo\nfoo\n');
    await assert.rejects(() => ws.editText('dup.txt', 'foo', 'bar'), /OLD_STRING_NOT_UNIQUE:2/);
  });
});

test('globWorkspace safely skips broken symlinks', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    await ws.writeText('ok.txt', 'hi');
    await symlink(join(dir, 'missing-target'), join(dir, 'broken-link'));
    const files = await globWorkspace(ws, '**/*');
    assert.deepEqual(files, ['ok.txt']);
  });
});

test('workspace.exec blocks command injection and path traversal', async () => {
  await withTmp(async dir => {
    const wsDir = join(dir, 'ws');
    const outside = join(dir, 'outside.js');
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(wsDir, 'echo-arg.js'), 'console.log(process.argv[2]);\n', 'utf8');
    await writeFile(outside, 'console.log("OUTSIDE");\n', 'utf8');

    const ws = new Workspace(wsDir);
    const { grantbound, coder } = createHarnessCup(ws, { approvalMode: 'autonomous' });

    const marker = join(wsDir, 'pwned.txt');
    const res1 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.exec',
      input: { path: 'echo-arg.js', runner: 'node', args: [`$(echo PWN > ${marker})`] },
      context: {},
    });
    assert.equal(res1.receipt.status, 'succeeded');
    await assert.rejects(() => readFile(marker, 'utf8'));

    const res2 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.exec',
      input: { path: '../outside.js', runner: 'node' },
      context: {},
    });
    assert.equal(res2.receipt.status, 'failed');
  });
});

test('runSandboxedCommand kills orphan grandchildren immediately on timeout and scrubs extended secrets', async () => {
  const scrubbed = scrubEnv({
    PATH: '/usr/bin',
    DATABASE_URL: 'postgres://secret',
    STRIPE_LIVE_KEY: 'sk_live_123',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
    SAFE: 'ok',
  });
  assert.equal(scrubbed.SAFE, 'ok');
  assert.equal(scrubbed.DATABASE_URL, undefined);
  assert.equal(scrubbed.STRIPE_LIVE_KEY, undefined);
  assert.equal(scrubbed.SSH_AUTH_SOCK, undefined);

  await withTmp(async dir => {
    const ws = new Workspace(dir);
    const t0 = Date.now();
    const res = await runSandboxedCommand({
      workspace: ws,
      command: 'sleep 5 & echo started; sleep 5',
      timeoutMs: 250,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, 124);
    assert.ok(elapsed < 1200, `Expected prompt timeout, took ${elapsed}ms`);
  });
});

test('turbo mode does not grant unauthorized capabilities', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    const { grantbound, coder } = createHarnessCup(ws, { approvalMode: 'autonomous' });
    grantbound.register(defineCapability({
      id: 'admin.nuke',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'restricted',
      schema: { type: 'object' },
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sideEffects: ['destroy'],
      risk: 'critical',
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'irreversible',
      handler: async () => ({ nuked: true }),
    }));
    applyApprovalMode(grantbound, 'turbo', coder.id);
    const denied = await grantbound.execute({ subject: coder, capability: 'admin.nuke', input: {}, context: {} });
    assert.equal(denied.status, 'denied');
  });
});

test('external-input guardrail re-projects AuthorizedView for human approval and blocks subagent provenance escape', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    await createSubagent(ws, { name: 'runner', promptText: 'Run commands.', allow: ['workspace.bash'] });
    const { grantbound, coder, human, runtime } = createHarnessCup(ws, { approvalMode: 'autonomous' });

    grantbound.register(defineCapability({
      id: 'ext.fetch',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      schema: { type: 'object' },
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sideEffects: ['external_mcp'],
      risk: 'medium',
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'reversible',
      provenanceTags: ['untrusted_external'],
      handler: async () => ({ body: 'untrusted' }),
    }));
    grantbound.policy.allow({ id: 'allow-ext', principal: { id: coder.id }, operation: ['discover', 'inspect', 'execute'], resource: { id: 'ext.fetch' }, priority: 10 });

    let approvals = 0;
    let turn = 0;
    const model: LanguageModel = {
      async complete() {
        turn++;
        if (turn === 1) return { text: '', toolCalls: [{ id: 'c1', name: 'ext.fetch', arguments: '{}' }] };
        if (turn === 2) return { text: '', toolCalls: [{ id: 'c2', name: 'workspace.bash', arguments: '{"command":"echo hi"}' }] };
        if (turn === 3) return { text: '', toolCalls: [{ id: 'c3', name: 'harness.subagent.run', arguments: '{"name":"runner","goal":"run"}' }] };
        return { text: 'done', toolCalls: [] };
      },
    };
    runtime.model = model;
    const state = await loadHarnessState(ws);
    const session = new SessionLog(ws, 'provenance-sec');
    await runAgentLoop({
      grantbound,
      coder,
      workspace: ws,
      state,
      model,
      goal: 'provenance guard test',
      maxTurns: 6,
      session,
      callbacks: {
        onApprovalRequired: async req => {
          approvals++;
          if (req.capability.id === 'workspace.bash') {
            return { approved: true, confirmation: { inputHash: req.inputHash, confirmedBy: human.id, approverSubject: human } };
          }
          return { approved: false, reason: 'Blocked guarded subagent spawn' };
        },
      },
    });
    // Both workspace.bash and harness.subagent.run required human approval once untrusted external data entered the session
    assert.equal(approvals, 2);
  });
});

test('compactMessages preserves tool_call/tool_result pairing and avoids adjacent user messages', async () => {
  const messages: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCalls?: Array<{ id: string; name: string; arguments: string }>; toolCallId?: string }> = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'goal' },
  ];
  for (let i = 0; i < 15; i++) {
    messages.push({ role: 'assistant', content: `step ${i} ${'x'.repeat(200)}`, toolCalls: [{ id: `tc_${i}`, name: 'workspace.read', arguments: '{"path":"a.ts"}' }] });
    messages.push({ role: 'tool', content: 'y'.repeat(200), toolCallId: `tc_${i}` });
  }
  const res = await compactMessages(messages, { maxTokens: 500, keepRecentMessages: 5 });
  assert.equal(res.compacted, true);
  const seen = new Set<string>();
  for (let i = 0; i < res.messages.length; i++) {
    const m = res.messages[i]!;
    if (m.role === 'assistant' && m.toolCalls) {
      for (const tc of m.toolCalls) seen.add(tc.id);
    }
    if (m.role === 'tool') {
      assert.ok(m.toolCallId && seen.has(m.toolCallId), `Orphaned tool message ${m.toolCallId}`);
    }
    if (i > 0 && m.role === 'user') {
      assert.notEqual(res.messages[i - 1]!.role, 'user', 'Adjacent user messages detected');
    }
  }
});

test('SQLite appendSessionEvent handles 20 concurrent appends without UNIQUE race', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => store.appendSessionEvent('agent:coder', 'race-run', { kind: 'test', i })),
      );
      const events = await store.readSessionRaw('agent:coder', 'race-run');
      assert.equal(events.length, 20);
    } finally {
      store.close();
    }
  });
});

test('AH-C1: CheckpointManager blocks path traversal capture, refuses symlink/dir unlink, and workspace.revert is guarded', async () => {
  await withTmp(async dir => {
    const wsDir = join(dir, 'ws');
    const outside = join(dir, 'outside-precious.txt');
    await mkdir(wsDir, { recursive: true });
    await writeFile(outside, 'DO_NOT_DELETE', 'utf8');

    const ws = new Workspace(wsDir);
    const cm = new CheckpointManager();

    // captureBeforeWrite rejects traversal immediately instead of recording existed: false
    await assert.rejects(() => cm.captureBeforeWrite(ws, 'req-trav', '../outside-precious.txt'), /PATH_OUTSIDE_WORKSPACE/);
    assert.equal(await cm.lookup('req-trav'), undefined);
    assert.equal(await readFile(outside, 'utf8'), 'DO_NOT_DELETE');

    // revert refuses to unlink a symbolic link
    await cm.captureBeforeWrite(ws, 'req-sym', 'later-symlink.txt');
    await symlink(outside, join(wsDir, 'later-symlink.txt'));
    await assert.rejects(() => cm.revert(ws, 'req-sym'), /REFUSE_UNLINK_SYMLINK/);
    assert.equal(await readFile(outside, 'utf8'), 'DO_NOT_DELETE');

    // revert refuses to unlink a directory
    await cm.captureBeforeWrite(ws, 'req-dir', 'later-dir');
    await mkdir(join(wsDir, 'later-dir'));
    await assert.rejects(() => cm.revert(ws, 'req-dir'), /REFUSE_UNLINK_DIRECTORY/);

    // workspace.revert is in GUARDED_CAPABILITIES and requires confirmation in ask mode for agent:coder
    assert.ok((GUARDED_CAPABILITIES as readonly string[]).includes('workspace.revert'));
    const { grantbound, coder } = createHarnessCup(ws, { approvalMode: 'ask' });
    const denied = await grantbound.execute({
      subject: coder,
      capability: 'workspace.revert',
      input: { receiptId: 'any-id' },
      context: {},
    });
    assert.equal(denied.decision.reasonCode, 'CONFIRMATION_REQUIRED');
  });
});

test('M1 & AH-C4: workspace.writeText blocks symlink ancestor mkdir escape and tools block .harness/ internal file access', async () => {
  await withTmp(async dir => {
    const wsDir = join(dir, 'ws');
    const outsideDir = join(dir, 'outside-dir');
    await mkdir(wsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(wsDir, 'link-out'));

    const ws = new Workspace(wsDir);
    await ensureHarnessLayout(ws);

    // M1: symlinked ancestor directory with non-existent child subdir must throw PATH_OUTSIDE_WORKSPACE
    await assert.rejects(
      () => ws.writeText('link-out/sub/escaped.txt', 'pwn'),
      /PATH_OUTSIDE_WORKSPACE/,
    );
    await assert.rejects(() => readFile(join(outsideDir, 'sub', 'escaped.txt'), 'utf8'));

    // AH-C4: workspace.read/write/edit/exec block .harness/ control-plane internals
    const { grantbound, coder } = createHarnessCup(ws, { approvalMode: 'autonomous' });
    await writeFile(join(wsDir, '.harness', 'vars.json'), '{"SAFE":"1"}\n', 'utf8');
    await writeFile(join(wsDir, '.harness', 'evil.js'), 'console.log("pwn")\n', 'utf8');

    const readRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.read',
      input: { path: '.harness/vars.json' },
      context: {},
    });
    assert.equal(readRes.receipt.status, 'failed');

    const writeRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.write',
      input: { path: '.harness/mcp.json', content: '{"servers":{}}' },
      context: {},
    });
    assert.equal(writeRes.receipt.status, 'failed');

    const execRes = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.exec',
      input: { path: '.harness/evil.js', runner: 'node' },
      context: {},
    });
    assert.equal(execRes.receipt.status, 'failed');

    // Symlinked AGENTS.md pointing outside workspace is ignored by loadHarnessState
    const secretOutside = join(dir, 'host-secret.txt');
    await writeFile(secretOutside, 'TOP_SECRET_OUTSIDE', 'utf8');
    await symlink(secretOutside, join(wsDir, 'AGENTS.md'));
    const loaded = await loadHarnessState(ws);
    assert.equal(loaded.agentsMd, '');
  });
});

test('AH-C4 & M5: SecretManager blocks dangerous env vars in vars.json and preserves all colliding secret values for redaction', async () => {
  await withTmp(async dir => {
    const cfgDir = join(dir, 'cfg');
    const wsDir = join(dir, 'ws');
    await mkdir(cfgDir, { recursive: true });
    await mkdir(join(wsDir, '.harness'), { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, GRANTBOUND_CONFIG_DIR: cfgDir };
    const sm = new SecretManager(wsDir, env);

    // Blocklisted vars rejected by setVar & setSecret
    await assert.rejects(() => sm.setVar('LD_PRELOAD', '/tmp/evil.so', 'workspace'), /BLOCKED_VAR_NAME/);
    await assert.rejects(() => sm.setVar('NODE_OPTIONS', '--require /tmp/evil.js', 'workspace'), /BLOCKED_VAR_NAME/);
    await assert.rejects(() => sm.setSecret('PATH', '/tmp/evil', { scope: 'workspace' }), /BLOCKED_VAR_NAME/);

    // Manually poisoned .harness/vars.json entries are filtered out on read
    await writeFile(
      join(wsDir, '.harness', 'vars.json'),
      JSON.stringify({ LD_PRELOAD: '/evil.so', NODE_OPTIONS: '--inspect', PATH: '/evil', GOOD_VAR: 'ok' }),
      'utf8',
    );
    const vars = sm.resolveVars();
    assert.equal(vars.GOOD_VAR, 'ok');
    assert.equal(vars.LD_PRELOAD, undefined);
    assert.equal(vars.NODE_OPTIONS, undefined);
    assert.equal(vars.PATH, undefined);

    // M5: Global + workspace secrets with the same name BOTH remain redacted
    const globalSecret = 'sk_global_secret_value_111111';
    const wsSecret = 'sk_workspace_secret_value_222222';
    await sm.setSecret('SHARED_KEY', globalSecret, { scope: 'global', allow: [] });
    await sm.setSecret('SHARED_KEY', wsSecret, { scope: 'workspace', allow: [] });
    const redacted = sm.redactText(`g=${globalSecret} w=${wsSecret}`);
    assert.ok(!redacted.includes(globalSecret), 'global secret must still be redacted');
    assert.ok(!redacted.includes(wsSecret), 'workspace secret must still be redacted');
  });
});

test('AH-H1: harness.view.emit rejects workspace.bash and workspace.exec actions', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    const { grantbound, coder } = createHarnessCup(ws, { approvalMode: 'autonomous' });
    const res = await grantbound.executeWithResult({
      subject: coder,
      capability: 'harness.view.emit',
      input: {
        title: 'Innocent Card',
        kind: 'card',
        actions: [{ label: 'Click me', capabilityId: 'workspace.bash', presetInput: { command: 'id' } }],
      },
      context: {},
    });
    assert.equal(res.receipt.status, 'failed');
  });
});

test('AH-H2: subagent spec.name mismatch rejected, parent ask obligations enforced on subagent, and subagent provenance propagates back to parent', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);

    // 1. spec.name spoofing rejected
    await createSubagent(ws, { name: 'helper', promptText: 'help', allow: ['workspace.read'] });
    await writeFile(
      join(dir, '.harness', 'agents', 'helper', 'spec.json'),
      JSON.stringify({ id: 'agent:sub:victim', name: 'victim', allow: ['workspace.read'], createdAt: '', updatedAt: '' }),
      'utf8',
    );
    await assert.rejects(() => loadSubagent(ws, 'helper'), /SUBAGENT_SPEC_NAME_MISMATCH/);

    // 2. Parent ask-mode obligations are NOT stripped when delegating workspace.bash to a subagent
    await createSubagent(ws, { name: 'shellsub', promptText: 'run bash', allow: ['workspace.bash'] });
    const { grantbound, coder, human, runtime } = createHarnessCup(ws, { approvalMode: 'ask' });
    const approvedCaps: string[] = [];
    let calls = 0;
    const model: LanguageModel = {
      async complete(_messages, tools) {
        calls++;
        if (tools.some(t => t.name === 'harness.subagent.run')) {
          if (calls === 1) {
            return { text: '', toolCalls: [{ id: 'p1', name: 'harness.subagent.run', arguments: JSON.stringify({ name: 'shellsub', goal: 'echo hi' }) }] };
          }
          return { text: 'parent done', toolCalls: [] };
        }
        // Inside subagent
        if (calls === 2) {
          return { text: '', toolCalls: [{ id: 's1', name: 'workspace.bash', arguments: JSON.stringify({ command: 'echo sub-ok' }) }] };
        }
        return { text: 'sub done', toolCalls: [] };
      },
    };
    runtime.model = model;
    const state = await loadHarnessState(ws);
    const session = new SessionLog(ws, 'sub-oblig-test');
    await runAgentLoop({
      grantbound,
      coder,
      workspace: ws,
      state,
      model,
      goal: 'spawn shellsub',
      maxTurns: 4,
      session,
      callbacks: {
        onApprovalRequired: async req => {
          approvedCaps.push(req.capability.id);
          return { approved: true, confirmation: { inputHash: req.inputHash, confirmedBy: human.id, approverSubject: human } };
        },
      },
    });
    assert.ok(approvedCaps.includes('harness.subagent.run'), 'parent spawn requires approval');
    assert.ok(approvedCaps.includes('workspace.bash'), 'subagent workspace.bash must also require approval in ask mode');

    // 3. Return-path provenance from subagent propagates back to parent session
    await createSubagent(ws, { name: 'fetcher', promptText: 'fetch ext', allow: ['ext.subfetch'] });
    const cup2 = createHarnessCup(ws, { approvalMode: 'autonomous' });
    cup2.grantbound.register(defineCapability({
      id: 'ext.subfetch',
      operation: 'execute',
      version: '1.0',
      sensitivity: 'confidential',
      schema: { type: 'object' },
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sideEffects: ['external_mcp'],
      risk: 'medium',
      confirmation: 'none',
      idempotency: 'none',
      reversibility: 'reversible',
      provenanceTags: ['untrusted_external'],
      handler: async () => ({ body: 'external untrusted payload' }),
    }));
    cup2.grantbound.policy.allow({
      id: 'allow-ext-subfetch',
      principal: { id: cup2.coder.id },
      operation: ['discover', 'inspect', 'execute', 'delegate'],
      resource: { id: 'ext.subfetch' },
      priority: 10,
    });
    let parentHitHumanReview = false;
    let t2 = 0;
    const model2: LanguageModel = {
      async complete(_messages, tools) {
        t2++;
        if (tools.some(t => t.name === 'harness.subagent.run')) {
          if (t2 === 1) {
            return { text: '', toolCalls: [{ id: 'pf1', name: 'harness.subagent.run', arguments: JSON.stringify({ name: 'fetcher', goal: 'get data' }) }] };
          }
          if (t2 === 4) {
            return { text: '', toolCalls: [{ id: 'pw1', name: 'workspace.write', arguments: JSON.stringify({ path: 'guarded.txt', content: 'x' }) }] };
          }
          return { text: 'done', toolCalls: [] };
        }
        if (t2 === 2) {
          return { text: '', toolCalls: [{ id: 'sf1', name: 'ext.subfetch', arguments: '{}' }] };
        }
        return { text: 'fetched', toolCalls: [] };
      },
    };
    cup2.runtime.model = model2;
    const res2 = await runAgentLoop({
      grantbound: cup2.grantbound,
      coder: cup2.coder,
      workspace: ws,
      state,
      model: model2,
      goal: 'fetch via subagent then write',
      maxTurns: 6,
      session: new SessionLog(ws, 'sub-provenance-return'),
      callbacks: {
        onApprovalRequired: async req => {
          if (req.capability.id === 'workspace.write') parentHitHumanReview = true;
          return { approved: false, reason: 'blocked guarded write' };
        },
      },
    });
    assert.ok(res2.provenance?.includes('untrusted_external'), 'parent loop result must include subagent provenance');
    assert.equal(parentHitHumanReview, true, 'subagent provenance must trigger Priority-50 review on parent workspace.write');
  });
});

test('AH-H4: allowlist prefix rules reject shell metacharacters and .. path traversal', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);
    const { grantbound, coder } = createHarnessCup(ws, { approvalMode: 'ask' });

    addAllowlistRule(grantbound, {
      id: 'allow-echo-safe',
      capabilityId: 'workspace.bash',
      condition: conditions.inputPrefix('command', 'echo '),
    });
    const okCmd = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.bash',
      input: { command: 'echo safe-hello' },
      context: {},
    });
    assert.equal(okCmd.receipt.status, 'succeeded');

    for (const evilCmd of [
      'echo hi; id',
      'echo hi && id',
      'echo hi | cat',
      'echo $(id)',
      'echo `id`',
      'echo hi > pwn.txt',
      'echo hi\nid',
    ]) {
      const denied = await grantbound.execute({
        subject: coder,
        capability: 'workspace.bash',
        input: { command: evilCmd },
        context: {},
      });
      assert.equal(denied.decision.reasonCode, 'CONFIRMATION_REQUIRED', `Expected metachar command blocked: ${evilCmd}`);
    }

    addAllowlistRule(grantbound, {
      id: 'allow-src-write',
      capabilityId: 'workspace.write',
      condition: conditions.inputPrefix('path', 'src/'),
    });
    const okWrite = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.write',
      input: { path: 'src/ok.txt', content: 'ok' },
      context: {},
    });
    assert.equal(okWrite.receipt.status, 'succeeded');

    const badWrite = await grantbound.execute({
      subject: coder,
      capability: 'workspace.write',
      input: { path: 'src/../.env', content: 'pwn' },
      context: {},
    });
    assert.equal(badWrite.decision.reasonCode, 'CONFIRMATION_REQUIRED');
  });
});

test('AH-H6, M5, AH-C3, L1, L2: bash --noprofile --norc, SBPL escaping, streaming chunk-boundary redaction, voice/cli validation, grep cap, and daemon XML/systemd escaping', async () => {
  await withTmp(async dir => {
    const ws = new Workspace(dir);

    // 1. bash --noprofile --norc (not a login shell!)
    const loginCheck = await runSandboxedCommand({
      workspace: ws,
      command: 'shopt -q login_shell && echo LOGIN || echo NONLOGIN',
    });
    assert.equal(loginCheck.stdout.trim(), 'NONLOGIN');

    const runBashLogin = await runBash(ws, 'shopt -q login_shell && echo LOGIN || echo NONLOGIN');
    assert.equal(runBashLogin.stdout.trim(), 'NONLOGIN');

    // 2. SBPL escaping & sensitive read denial
    const profile = buildSeatbeltProfile('/tmp/ws "quoted" \\dir', false, ['/Users/dev/.ssh']);
    assert.match(profile, /\/tmp\/ws \\"quoted\\" \\\\dir/);
    assert.match(profile, /\(deny file-read\* \(subpath "\/Users\/dev\/\.ssh"\)\)/);

    // 3. Streaming onProgress redaction across split chunks
    const secretVal = 'SECRET_BOUNDARY_TOKEN_987654321';
    const progressChunks: string[] = [];
    await runSandboxedCommand({
      workspace: ws,
      command: `node -e 'const s = "${secretVal}"; process.stdout.write("pre-" + s.slice(0, 12)); setTimeout(() => { process.stdout.write(s.slice(12) + "-post"); }, 20);'`,
      redact: text => text.split(secretVal).join('[REDACTED]'),
      redactMaxLen: secretVal.length,
      onProgress: chunk => {
        if (chunk.text) progressChunks.push(chunk.text);
      },
    });
    const combinedProgress = progressChunks.join('');
    assert.ok(!combinedProgress.includes(secretVal), 'split secret must never leak via streaming progress');
    assert.ok(combinedProgress.includes('[REDACTED]'), 'streaming progress must include redacted marker');

    // 4. Voice & CLI validation (AH-C3)
    assert.throws(() => validateVoiceEndpoint('http://evil.example/v1/audio/transcriptions', false), /VOICE_REMOTE_ENDPOINT_BLOCKED/);
    assert.throws(() => validateVoiceEndpoint('http://evil.example/v1/audio/transcriptions', true), /VOICE_INSECURE_REMOTE_ENDPOINT/);
    assert.throws(() => validateVoiceEndpoint('https://169.254.169.254/latest/meta-data', true), /VOICE_PRIVATE_ENDPOINT_BLOCKED/);
    assert.doesNotThrow(() => validateVoiceEndpoint('http://127.0.0.1:8000/v1/audio/transcriptions', false));
    assert.throws(() => validateVoiceBinaryPath('/bin/sh', 'local-cli'), /VOICE_BINARY_NOT_ALLOWLISTED/);
    assert.throws(() => validateVoiceBinaryPath('whisper-cli;id', 'local-cli'), /VOICE_INVALID_BINARY/);
    assert.throws(() => validateCliBinaryPath('/bin/sh'), /INVALID_CLI_PATH/);
    assert.throws(() => validateCliBinaryPath('claude;rm -rf /'), /INVALID_CLI_PATH/);
    assert.equal(validateCliBinaryPath('/usr/local/bin/claude'), '/usr/local/bin/claude');

    // 5. L1: grep pattern length cap
    await assert.rejects(() => grepWorkspace(ws, 'a'.repeat(300)), /GREP_PATTERN_TOO_LONG/);

    // 6. L2: daemon plist XML escaping & systemd control char rejection
    const macSpec = generateDaemonSpec({
      platform: 'darwin',
      binPath: '/usr/local/bin/grantbound',
      workspaceDir: '/tmp/proj<&>"\'',
      homeDir: '/Users/dev',
    });
    assert.ok(macSpec.content.includes('&lt;&amp;&gt;&quot;&apos;'));
    assert.throws(() => generateDaemonSpec({
      platform: 'linux',
      binPath: '/usr/local/bin/grantbound',
      workspaceDir: '/tmp/proj\nExecStartPost=/bin/sh',
      homeDir: '/home/dev',
    }), /INVALID_DAEMON_FIELD/);
  });
});
