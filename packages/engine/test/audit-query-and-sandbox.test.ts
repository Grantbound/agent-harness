import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildSeatbeltProfile,
  createHarnessCup,
  DEFAULT_SUBAGENT_ALLOW,
  ensureHarnessLayout,
  EXTERNAL_INPUT_GUARDED_CAPABILITIES,
  loadHarnessState,
  openGrantboundStore,
  runAgentLoop,
  SessionLog,
  Workspace,
  type AssistantTurn,
  type ChatMessage,
  type LanguageModel,
} from '../src/index.js';
import { buildBwrapArgs } from '../src/sandbox.js';

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-sandbox-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('sandbox blocks reads and writes to .harness/grantbound.db in bwrap, Seatbelt, workspace.bash, and workspace.exec', async () => {
  await withTmp(async dir => {
    await writeFile(join(dir, 'helper.js'), 'console.log(process.argv.slice(2).join(" "));\n', 'utf8');
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      // 1. Seatbelt denies BOTH file-read* and file-write* on .harness/
      const sbpl = buildSeatbeltProfile(ws.root, false);
      const escapedHarness = join(ws.root, '.harness').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      assert.ok(sbpl.includes(`(deny file-read* (subpath "${escapedHarness}"))`), `expected file-read* deny in SBPL: ${sbpl}`);
      assert.ok(sbpl.includes(`(deny file-write* (subpath "${escapedHarness}"))`), `expected file-write* deny in SBPL: ${sbpl}`);

      // 2. bwrap masks .harness/ with empty read-only tmpfs
      const bwrap = buildBwrapArgs(ws.root, 'bash', ['-c', 'true'], false);
      const harnessPath = join(ws.root, '.harness');
      const tmpfsIdx = bwrap.findIndex((a, i) => a === '--tmpfs' && bwrap[i + 1] === harnessPath);
      const remountIdx = bwrap.findIndex((a, i) => a === '--remount-ro' && bwrap[i + 1] === harnessPath);
      assert.ok(tmpfsIdx >= 0 && remountIdx > tmpfsIdx);

      // 3. Defense-in-depth: workspace.bash & workspace.exec reject direct .harness / grantbound.db access even without OS sandbox
      const { grantbound, coder } = createHarnessCup(ws, { store, approvalMode: 'autonomous', osSandbox: 'off' });
      const bashDb = await grantbound.executeWithResult({
        subject: coder,
        capability: 'workspace.bash',
        input: { command: 'sqlite3 .harness/grantbound.db "select count(*) from gb_receipts"' },
        context: { purpose: 'coding' },
      });
      assert.equal(bashDb.receipt.status, 'failed');
      assert.match(String((bashDb.result as { error?: string })?.error ?? ''), /HARNESS_INTERNAL_PATH_DENIED/);

      const bashDir = await grantbound.executeWithResult({
        subject: coder,
        capability: 'workspace.bash',
        input: { command: 'ls -la .harness' },
        context: { purpose: 'coding' },
      });
      assert.equal(bashDir.receipt.status, 'failed');
      assert.match(String((bashDir.result as { error?: string })?.error ?? ''), /HARNESS_INTERNAL_PATH_DENIED/);

      const execArg = await grantbound.executeWithResult({
        subject: coder,
        capability: 'workspace.exec',
        input: { path: 'helper.js', runner: 'node', args: ['.harness/grantbound.db'] },
        context: { purpose: 'coding' },
      });
      assert.equal(execArg.receipt.status, 'failed');
      assert.match(String((execArg.result as { error?: string })?.error ?? ''), /HARNESS_INTERNAL_PATH_DENIED/);

      // Normal shell command still succeeds
      const normalBash = await grantbound.executeWithResult({
        subject: coder,
        capability: 'workspace.bash',
        input: { command: 'echo ok-normal' },
        context: { purpose: 'coding' },
      });
      assert.equal(normalBash.receipt.status, 'succeeded');
    } finally {
      store.close();
    }
  });
});

test('harness.audit.query provides structured read-only audit views, strips previousContent, enforces subagent scoping, and triggers Priority-50 guardrails', async () => {
  await withTmp(async dir => {
    await writeFile(join(dir, 'secret_history.txt'), 'SUPER_SECRET_PREVIOUS_LINE\n', 'utf8');
    await writeFile(join(dir, 'sub_file.txt'), 'sub0\n', 'utf8');
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      // Not in DEFAULT_SUBAGENT_ALLOW and guarded by Priority-50 external-input guardrail
      assert.equal(DEFAULT_SUBAGENT_ALLOW.includes('harness.audit.query'), false);
      assert.equal((EXTERNAL_INPUT_GUARDED_CAPABILITIES as readonly string[]).includes('harness.audit.query'), true);

      const { grantbound, coder, runtime } = createHarnessCup(ws, { store, approvalMode: 'autonomous', osSandbox: 'off' });

      let subAuditResult: Record<string, unknown> | undefined;
      const queues: Record<string, Array<{ text?: string; toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }> }>> = {
        parent: [
          {
            toolCalls: [
              { id: 'p1', name: 'workspace.edit', input: { path: 'secret_history.txt', oldString: 'SUPER_SECRET_PREVIOUS_LINE', newString: 'REDACTED_NOW' } },
            ],
          },
          {
            toolCalls: [
              {
                id: 'p2',
                name: 'harness.subagent.run',
                input: {
                  name: 'scoped-worker',
                  prompt: 'SCOPED_WORKER_ROLE',
                  allow: ['workspace.read', 'workspace.edit', 'harness.audit.query'],
                  goal: 'Edit sub_file.txt and try querying parent receipts & checkpoints',
                },
              },
            ],
          },
          { text: 'done' },
        ],
        worker: [
          {
            toolCalls: [
              { id: 'w1', name: 'workspace.edit', input: { path: 'sub_file.txt', oldString: 'sub0', newString: 'sub1' } },
            ],
          },
          {
            toolCalls: [
              // Subagent tries to spoof actor='agent:coder' — must still be forcibly scoped to agent:sub:scoped-worker!
              { id: 'w2', name: 'harness.audit.query', input: { kind: 'receipts', actor: 'agent:coder' } },
              { id: 'w3', name: 'harness.audit.query', input: { kind: 'checkpoints', actor: 'agent:coder' } },
            ],
          },
          { text: 'worker done' },
        ],
      };

      const router: LanguageModel = {
        async complete(messages: ChatMessage[]): Promise<AssistantTurn> {
          const sys = messages.find(m => m.role === 'system')?.content ?? '';
          // Capture tool outputs observed by the subagent for assertion
          if (sys.includes('SCOPED_WORKER_ROLE')) {
            const toolMsgs = messages.filter(m => m.role === 'tool');
            if (toolMsgs.length >= 3) {
              subAuditResult = {
                receipts: JSON.parse(toolMsgs[1]!.content),
                checkpoints: JSON.parse(toolMsgs[2]!.content),
              };
            }
          }
          const q = (sys.includes('SCOPED_WORKER_ROLE') ? queues.worker : queues.parent)!;
          const next = q.shift() ?? { text: 'done' };
          return {
            text: next.text ?? '',
            toolCalls: (next.toolCalls ?? []).map(tc => ({ id: tc.id, name: tc.name, arguments: JSON.stringify(tc.input) })),
            stopReason: next.toolCalls?.length ? 'tool_use' : 'end_turn',
          };
        },
      };
      runtime.model = router;

      await runAgentLoop({
        grantbound,
        coder,
        workspace: ws,
        state: await loadHarnessState(ws, store),
        model: router,
        goal: 'Edit and delegate',
        maxTurns: 10,
        session: new SessionLog(ws, 'parent-sess-1', store),
        checkpoints: runtime.checkpoints,
      });
      await grantbound.flushPersistence();

      // 1. Parent queries receipts (reversibleOnly)
      const qReceipts = await grantbound.executeWithResult({
        subject: coder,
        capability: 'harness.audit.query',
        input: { kind: 'receipts', reversibleOnly: true },
        context: { purpose: 'coding' },
      });
      assert.equal(qReceipts.receipt.status, 'succeeded');
      const rData = qReceipts.result as { receipts: Array<{ actor: string; capability: string; reversibleBy?: string }> };
      assert.ok(rData.receipts.length >= 2);
      assert.ok(rData.receipts.every(r => r.reversibleBy === 'workspace.revert'));

      // 2. Parent queries checkpoints -> NEVER leaks previousContent ('SUPER_SECRET_PREVIOUS_LINE')
      const qCheckpoints = await grantbound.executeWithResult({
        subject: coder,
        capability: 'harness.audit.query',
        input: { kind: 'checkpoints', path: 'secret_history.txt' },
        context: { purpose: 'coding' },
      });
      assert.equal(qCheckpoints.receipt.status, 'succeeded');
      const cpPayload = JSON.stringify(qCheckpoints.result);
      assert.equal(cpPayload.includes('SUPER_SECRET_PREVIOUS_LINE'), false);
      const cpData = qCheckpoints.result as { checkpoints: Array<Record<string, unknown>> };
      assert.equal(cpData.checkpoints.length, 1);
      assert.equal('previousContent' in cpData.checkpoints[0]!, false);
      assert.ok(typeof cpData.checkpoints[0]!.afterHash === 'string');

      // 3. Parent queries sessions & verify
      const qSessions = await grantbound.executeWithResult({
        subject: coder,
        capability: 'harness.audit.query',
        input: { kind: 'sessions' },
        context: { purpose: 'coding' },
      });
      assert.equal(qSessions.receipt.status, 'succeeded');
      assert.ok(((qSessions.result as { sessions: unknown[] }).sessions).length >= 2);

      const qVerify = await grantbound.executeWithResult({
        subject: coder,
        capability: 'harness.audit.query',
        input: { kind: 'verify' },
        context: { purpose: 'coding' },
      });
      assert.equal(qVerify.receipt.status, 'succeeded');
      assert.equal((qVerify.result as { valid: boolean }).valid, true);

      // 4. Subagent row-level scoping: even when passing actor='agent:coder', it ONLY saw agent:sub:scoped-worker rows
      assert.ok(subAuditResult, 'expected subagent to observe audit query results');
      const subRec = subAuditResult.receipts as { scope: string; receipts: Array<{ actor: string }> };
      assert.equal(subRec.scope, 'agent:sub:scoped-worker');
      assert.ok(subRec.receipts.every(r => r.actor === 'agent:sub:scoped-worker'));
      const subCp = subAuditResult.checkpoints as { scope: string; checkpoints: Array<{ path: string; actorId?: string }> };
      assert.equal(subCp.scope, 'agent:sub:scoped-worker');
      assert.equal(subCp.checkpoints.some(c => c.path === 'secret_history.txt'), false);
      assert.equal(subCp.checkpoints.some(c => c.path === 'sub_file.txt'), true);

      // 5. Priority-50 external-input guardrail escalates harness.audit.query when untrusted_external provenance is present
      const dec = await grantbound.authorize({
        subject: coder,
        operation: 'execute',
        resource: { id: 'harness.audit.query' },
        context: { provenance: ['untrusted_external'] },
      });
      assert.ok(dec.obligations.some(o => o.type === 'human_review'));
    } finally {
      store.close();
    }
  });
});
