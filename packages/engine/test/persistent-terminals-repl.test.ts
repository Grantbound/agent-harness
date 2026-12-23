import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  applyApprovalMode,
  createHarnessCup,
  EXTERNAL_INPUT_GUARDED_CAPABILITIES,
  SecretManager,
  TerminalSessionManager,
  Workspace,
} from '../src/index.js';

async function makeTempWs(prefix: string): Promise<{ dir: string; ws: Workspace }> {
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`));
  await mkdir(join(dir, '.harness'), { recursive: true });
  await mkdir(join(dir, 'sub'), { recursive: true });
  return { dir, ws: new Workspace(dir) };
}

test('persistent Python REPL, Node REPL, and Shell maintain state across turns via Grantbound capabilities', async () => {
  const { dir, ws } = await makeTempWs('gb-term-repl');
  const secrets = new SecretManager(dir);
  const terminals = new TerminalSessionManager(ws, { secrets });
  try {
    const { grantbound, coder } = createHarnessCup(ws, {
      secrets,
      terminals,
      approvalMode: 'autonomous',
    });

    // 1. Persistent Python REPL: define variable in turn 1, reuse in turn 2
    const pyOpen = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'python', title: 'Py REPL', waitMs: 1200 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(pyOpen.receipt.status, 'succeeded');
    const pyId = (pyOpen.result as { id: string; kind: string }).id;
    assert.ok(pyId);
    assert.equal((pyOpen.result as { kind: string }).kind, 'python');

    const pyWrite1 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: pyId, input: 'gb_val = 21 * 2', waitMs: 3000, idleMs: 250 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(pyWrite1.receipt.status, 'succeeded');

    const pyWrite2 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: pyId, input: 'print(f"RESULT={gb_val + 8}")', waitMs: 3000, idleMs: 250 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(pyWrite2.receipt.status, 'succeeded');
    const pyOut2 = pyWrite2.result as { output: string; nextOffset: number };
    assert.match(pyOut2.output, /RESULT=50/);

    // Incremental read with previous nextOffset returns empty when nothing new arrived
    const pyReadIdle = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_read',
      input: { id: pyId, offset: pyOut2.nextOffset },
      context: { sessionId: 's-repl' },
    });
    assert.equal(pyReadIdle.receipt.status, 'succeeded');
    assert.equal((pyReadIdle.result as { output: string }).output, '');

    // 2. Persistent Node.js REPL: state persists across turns
    const nodeOpen = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'node', title: 'Node REPL', waitMs: 1200 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(nodeOpen.receipt.status, 'succeeded');
    const nodeId = (nodeOpen.result as { id: string }).id;

    await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: nodeId, input: 'const gbTotal = 1000 + 337;', waitMs: 3000, idleMs: 250 },
      context: { sessionId: 's-repl' },
    });
    const nodeWrite2 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: nodeId, input: 'console.log("NODE=" + gbTotal);', waitMs: 3000, idleMs: 250 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(nodeWrite2.receipt.status, 'succeeded');
    assert.match((nodeWrite2.result as { output: string }).output, /NODE=1337/);

    // 3. Persistent Shell: exported env var and cwd persist across turns
    const shOpen = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'shell', title: 'Dev Shell', waitMs: 1200 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(shOpen.receipt.status, 'succeeded');
    const shId = (shOpen.result as { id: string }).id;

    await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: shId, input: 'cd sub && export GB_PERSIST=alive_across_turns', waitMs: 3000, idleMs: 250 },
      context: { sessionId: 's-repl' },
    });
    const shWrite2 = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: shId, input: 'echo "$(basename "$PWD"):$GB_PERSIST"', waitMs: 3000, idleMs: 250 },
      context: { sessionId: 's-repl' },
    });
    assert.equal(shWrite2.receipt.status, 'succeeded');
    assert.match((shWrite2.result as { output: string }).output, /sub:alive_across_turns/);

    // 4. List & Close
    const listed = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_list',
      input: {},
      context: { sessionId: 's-repl' },
    });
    assert.equal(listed.receipt.status, 'succeeded');
    assert.equal((listed.result as { count: number }).count, 3);

    const closedAll = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_close',
      input: { all: true },
      context: { sessionId: 's-repl' },
    });
    assert.equal(closedAll.receipt.status, 'succeeded');
    assert.equal((closedAll.result as { count: number }).count, 3);
    assert.equal(terminals.list().length, 0);
  } finally {
    await terminals.killAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('persistent terminal security: Priority-50 taint escalation, plan-mode denial, blockedBashPatterns, and forbidden cwd/kind', async () => {
  const { dir, ws } = await makeTempWs('gb-term-sec');
  const secrets = new SecretManager(dir);
  const terminals = new TerminalSessionManager(ws, { secrets });
  try {
    const { grantbound, coder, runtime } = createHarnessCup(ws, {
      secrets,
      terminals,
      approvalMode: 'autonomous',
    });

    // Priority-50 external-input guardrail includes terminal_open, terminal_write, terminal_close
    for (const cap of ['workspace.terminal_open', 'workspace.terminal_write', 'workspace.terminal_close']) {
      assert.equal(
        (EXTERNAL_INPUT_GUARDED_CAPABILITIES as readonly string[]).includes(cap),
        true,
        `${cap} must be guarded by Priority-50`,
      );
    }

    const taintedOpen = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'python' },
      context: { sessionId: 's-taint', provenance: ['untrusted_external'] },
    });
    assert.equal(taintedOpen.receipt.status, 'denied');
    assert.equal(taintedOpen.receipt.decision.reasonCode, 'CONFIRMATION_REQUIRED');
    assert.ok(taintedOpen.receipt.decision.obligations.some(o => o.type === 'human_review'));

    // Reject .harness/ cwd and invalid REPL kind
    const badCwd = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'shell', cwd: '.harness' },
      context: { sessionId: 's-sec' },
    });
    assert.equal(badCwd.receipt.status, 'failed');
    assert.equal(badCwd.receipt.decision.reasonCode, 'HANDLER_FAILED');
    assert.equal(terminals.list().length, 0);

    const badKind = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'curl' },
      context: { sessionId: 's-sec' },
    });
    assert.equal(badKind.receipt.status, 'denied');
    assert.throws(() => terminals.create({ kind: 'curl' as any }), /TERMINAL_KIND_INVALID/);

    // Enforce blockedBashPatterns on workspace.terminal_write
    runtime.blockedBashPatterns = [/rm\s+-rf\s+\//i];
    const opened = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_open',
      input: { kind: 'shell', waitMs: 300 },
      context: { sessionId: 's-sec' },
    });
    assert.equal(opened.receipt.status, 'succeeded');
    const tid = (opened.result as { id: string }).id;

    const blockedWrite = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: tid, input: 'rm -rf /tmp/something' },
      context: { sessionId: 's-sec' },
    });
    assert.equal(blockedWrite.receipt.status, 'failed');
    assert.equal(blockedWrite.receipt.decision.reasonCode, 'HANDLER_FAILED');

    // Plan mode allows read/list and denies open/write/close
    applyApprovalMode(grantbound, 'plan', coder.id);
    const listInPlan = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_list',
      input: {},
      context: { sessionId: 's-plan' },
    });
    assert.equal(listInPlan.receipt.status, 'succeeded');

    const writeInPlan = await grantbound.executeWithResult({
      subject: coder,
      capability: 'workspace.terminal_write',
      input: { id: tid, input: 'echo hi' },
      context: { sessionId: 's-plan' },
    });
    assert.equal(writeInPlan.receipt.status, 'denied');
  } finally {
    await terminals.killAll();
    await rm(dir, { recursive: true, force: true });
  }
});
