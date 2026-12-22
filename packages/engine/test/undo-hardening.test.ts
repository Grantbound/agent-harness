import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyReceiptChain } from '@grantbound/core';
import {
  createHarnessCup,
  ensureHarnessLayout,
  loadHarnessState,
  openGrantboundStore,
  readWorkspaceGitState,
  runAgentLoop,
  SessionLog,
  Workspace,
  type AssistantTurn,
  type ChatMessage,
  type LanguageModel,
} from '../src/index.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'gb-undo-hardening-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function scriptedModel(turns: Array<{ text?: string; toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }> }>): LanguageModel {
  let i = 0;
  return {
    async complete(): Promise<AssistantTurn> {
      const next = turns[i++] ?? { text: 'done' };
      return {
        text: next.text ?? '',
        toolCalls: (next.toolCalls ?? []).map(tc => ({ id: tc.id, name: tc.name, arguments: JSON.stringify(tc.input) })),
        stopReason: next.toolCalls?.length ? 'tool_use' : 'end_turn',
      };
    },
  };
}

test('undo hardening: blocks out-of-order subagent & post-bash clobbering, supports LIFO and force override', async () => {
  await withTmp(async dir => {
    await writeFile(join(dir, 'shared.ts'), 'v0\n', 'utf8');
    await writeFile(join(dir, 'mixed.ts'), 'm0\n', 'utf8');
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      const { grantbound, coder, human, runtime } = createHarnessCup(ws, { store, approvalMode: 'autonomous' });
      const queues: Record<string, Array<{ text?: string; toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }> }>> = {
        parent: [
          {
            toolCalls: [
              { id: 'p1', name: 'workspace.edit', input: { path: 'mixed.ts', oldString: 'm0', newString: 'm1-edit' } },
            ],
          },
          {
            toolCalls: [
              { id: 'p2', name: 'workspace.bash', input: { command: "printf 'm2-bash\\n' >> mixed.ts" } },
            ],
          },
          {
            toolCalls: [
              {
                id: 'p3',
                name: 'harness.subagent.run',
                input: {
                  name: 'sub-a',
                  prompt: 'SUB_A_ROLE',
                  allow: ['workspace.read', 'workspace.edit'],
                  goal: 'Edit shared.ts to v1',
                },
              },
            ],
          },
          {
            toolCalls: [
              {
                id: 'p4',
                name: 'harness.subagent.run',
                input: {
                  name: 'sub-b',
                  prompt: 'SUB_B_ROLE',
                  allow: ['workspace.read', 'workspace.edit'],
                  goal: 'Edit shared.ts to v2',
                },
              },
            ],
          },
          { text: 'all done' },
        ],
        subA: [
          { toolCalls: [{ id: 'a1', name: 'workspace.edit', input: { path: 'shared.ts', oldString: 'v0', newString: 'v0\nsub-a' } }] },
          { text: 'sub-a done' },
        ],
        subB: [
          { toolCalls: [{ id: 'b1', name: 'workspace.edit', input: { path: 'shared.ts', oldString: 'sub-a', newString: 'sub-a\nsub-b' } }] },
          { text: 'sub-b done' },
        ],
      };
      const router: LanguageModel = {
        async complete(messages: ChatMessage[]): Promise<AssistantTurn> {
          const sys = messages.find(m => m.role === 'system')?.content ?? '';
          const q = (sys.includes('SUB_A_ROLE') ? queues.subA : sys.includes('SUB_B_ROLE') ? queues.subB : queues.parent)!;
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
        goal: 'Run edits',
        maxTurns: 10,
        session: new SessionLog(ws, 'sess-1', store),
        checkpoints: runtime.checkpoints,
      });
      await grantbound.flushPersistence();

      const all = store.receiptSink.all();
      const rMixedEdit = all.find(r => r.actor.id === 'agent:coder' && r.capability === 'workspace.edit' && r.operation === 'execute')!;
      const rSubA = all.find(r => r.actor.id === 'agent:sub:sub-a' && r.capability === 'workspace.edit' && r.operation === 'execute')!;
      const rSubB = all.find(r => r.actor.id === 'agent:sub:sub-b' && r.capability === 'workspace.edit' && r.operation === 'execute')!;
      assert.ok(rMixedEdit && rSubA && rSubB);

      // 1. Out-of-order undo of sub-a while sub-b is on top MUST FAIL without touching shared.ts
      const preflightOoo = await runtime.checkpoints!.preflightRevert(ws, rSubA.id);
      assert.equal(preflightOoo.ok, false);
      assert.equal(preflightOoo.code, 'CHECKPOINT_STALE_CONTENT');
      assert.ok(preflightOoo.newerReceiptIds?.includes(rSubB.id));

      const revOoo = await grantbound.reverse(rSubA.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revOoo.status, 'failed');
      assert.equal(await readFile(join(dir, 'shared.ts'), 'utf8'), 'v0\nsub-a\nsub-b\n');

      // 2. Because failed reversal released the lock, proper LIFO undo (sub-b THEN sub-a) now succeeds cleanly!
      const revB = await grantbound.reverse(rSubB.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revB.status, 'succeeded');
      assert.equal(await readFile(join(dir, 'shared.ts'), 'utf8'), 'v0\nsub-a\n');

      const revA = await grantbound.reverse(rSubA.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revA.status, 'succeeded');
      assert.equal(await readFile(join(dir, 'shared.ts'), 'utf8'), 'v0\n');

      // 3. Undoing mixed.ts edit after workspace.bash mutated it MUST FAIL by default, and SUCCEED with force: true
      const revMixedFail = await grantbound.reverse(rMixedEdit.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revMixedFail.status, 'failed');
      assert.equal(await readFile(join(dir, 'mixed.ts'), 'utf8'), 'm1-edit\nm2-bash\n');

      const revMixedForce = await grantbound.reverse(rMixedEdit.id, { subject: human, context: { channel: 'gui', purpose: 'reverse', force: true } });
      assert.equal(revMixedForce.status, 'succeeded');
      assert.equal(await readFile(join(dir, 'mixed.ts'), 'utf8'), 'm0\n');

      // Audit chain remains valid across failed + succeeded reversals
      await grantbound.flushPersistence();
      const verified = verifyReceiptChain(store.receiptSink.all());
      assert.equal(verified.valid, true);
    } finally {
      store.close();
    }
  });
});

test('undo hardening: Git branch mismatch blocked, worktree metadata accurate, HEAD warning emitted, and .harness/.gitignore keeps git status clean', async () => {
  await withTmp(async dir => {
    const mainDir = join(dir, 'main-repo');
    const wtDir = join(dir, 'wt-repo');
    await mkdir(mainDir, { recursive: true });
    git(mainDir, 'init', '-b', 'main');
    git(mainDir, 'config', 'core.autocrlf', 'false');
    git(mainDir, 'config', 'user.email', 'test@example.com');
    git(mainDir, 'config', 'user.name', 'Test User');
    await writeFile(join(mainDir, 'branch.ts'), 'main-v0\n', 'utf8');
    await writeFile(join(mainDir, 'commit.ts'), 'c0\n', 'utf8');
    git(mainDir, 'add', '.');
    git(mainDir, 'commit', '-m', 'init');

    git(mainDir, 'checkout', '-b', 'other');
    await writeFile(join(mainDir, 'branch.ts'), 'other-v0\n', 'utf8');
    git(mainDir, 'add', 'branch.ts');
    git(mainDir, 'commit', '-m', 'other change');
    git(mainDir, 'checkout', 'main');

    git(mainDir, 'worktree', 'add', '-b', 'wt-branch', wtDir, 'main');

    // Verify lightweight git reader works for both normal repo and worktree
    const mainGit = readWorkspaceGitState(mainDir);
    const wtGit = readWorkspaceGitState(wtDir);
    assert.equal(mainGit.isGitRepo, true);
    assert.equal(mainGit.branch, 'main');
    assert.ok(mainGit.head && mainGit.head.length >= 40);
    assert.equal(wtGit.isGitRepo, true);
    assert.equal(wtGit.branch, 'wt-branch');
    assert.equal(wtGit.head, mainGit.head);

    const ws = new Workspace(mainDir);
    await ensureHarnessLayout(ws);
    // Fix 5: .harness/.gitignore hides .harness/ from git status without touching root .gitignore
    assert.equal(existsSync(join(mainDir, '.harness', '.gitignore')), true);
    assert.equal(git(mainDir, 'status', '--short'), '');

    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      const { grantbound, coder, human, runtime } = createHarnessCup(ws, { store, approvalMode: 'autonomous' });
      const model = scriptedModel([
        {
          toolCalls: [
            { id: 'g1', name: 'workspace.edit', input: { path: 'branch.ts', oldString: 'main-v0', newString: 'main-v1' } },
            { id: 'g2', name: 'workspace.edit', input: { path: 'commit.ts', oldString: 'c0', newString: 'c1' } },
          ],
        },
        { text: 'done' },
      ]);
      runtime.model = model;
      await runAgentLoop({
        grantbound,
        coder,
        workspace: ws,
        state: await loadHarnessState(ws, store),
        model,
        goal: 'edit git files',
        maxTurns: 10,
        session: new SessionLog(ws, 'sess-git', store),
        checkpoints: runtime.checkpoints,
      });
      await grantbound.flushPersistence();

      const all = store.receiptSink.all();
      const rBranch = all.find(r => r.capability === 'workspace.edit' && r.operation === 'execute')!;
      const rCommit = all.filter(r => r.capability === 'workspace.edit' && r.operation === 'execute')[1]!;

      // Commit commit.ts on main -> HEAD moves
      git(mainDir, 'add', 'commit.ts');
      git(mainDir, 'commit', '-m', 'commit c1');

      // Preflight on commit.ts succeeds with gitHeadChanged: true
      const commitPreflight = await runtime.checkpoints!.preflightRevert(ws, rCommit.id);
      assert.equal(commitPreflight.ok, true);
      assert.equal(commitPreflight.gitHeadChanged, true);

      // Revert commit.ts while on main works and leaves git HEAD intact
      const revCommit = await grantbound.reverse(rCommit.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revCommit.status, 'succeeded');
      assert.equal(await readFile(join(mainDir, 'commit.ts'), 'utf8'), 'c0\n');

      // Switch to 'other' branch and try to undo main's branch.ts edit
      git(mainDir, 'checkout', '--', '.');
      git(mainDir, 'checkout', 'other');
      const branchPreflight = await runtime.checkpoints!.preflightRevert(ws, rBranch.id);
      assert.equal(branchPreflight.ok, false);
      assert.equal(branchPreflight.code, 'CHECKPOINT_GIT_BRANCH_MISMATCH');
      assert.equal(branchPreflight.gitBranchRecorded, 'main');
      assert.equal(branchPreflight.gitBranchCurrent, 'other');

      const revWrongBranch = await grantbound.reverse(rBranch.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revWrongBranch.status, 'failed');
      // other-branch file was NOT corrupted!
      assert.equal(await readFile(join(mainDir, 'branch.ts'), 'utf8'), 'other-v0\n');
    } finally {
      store.close();
    }
  });
});

test('undo hardening: direct workspace.revert call outside grantbound.reverse() is blocked', async () => {
  await withTmp(async dir => {
    await writeFile(join(dir, 'target.ts'), 'before\n', 'utf8');
    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      const { grantbound, coder, runtime } = createHarnessCup(ws, { store, approvalMode: 'autonomous' });
      const model = scriptedModel([
        { toolCalls: [{ id: 't1', name: 'workspace.edit', input: { path: 'target.ts', oldString: 'before', newString: 'after' } }] },
        { text: 'done' },
      ]);
      runtime.model = model;
      await runAgentLoop({
        grantbound,
        coder,
        workspace: ws,
        state: await loadHarnessState(ws, store),
        model,
        goal: 'edit target',
        maxTurns: 10,
        session: new SessionLog(ws, 'sess-direct', store),
        checkpoints: runtime.checkpoints,
      });
      await grantbound.flushPersistence();

      const editReceipt = store.receiptSink.all().find(r => r.capability === 'workspace.edit' && r.operation === 'execute')!;
      // Attempting direct workspace.revert with purpose='coding' must fail
      const directAttempt = await grantbound.executeWithResult({
        subject: coder,
        capability: 'workspace.revert',
        input: { receiptId: editReceipt.id },
        purpose: 'coding',
        context: { channel: 'cli', workspace: ws.root },
      });
      assert.equal(directAttempt.receipt.status, 'failed');
      assert.match(String((directAttempt.result as { error?: string })?.error ?? ''), /REVERT_REQUIRES_GRANTBOUND_REVERSE/);
      assert.equal(await readFile(join(dir, 'target.ts'), 'utf8'), 'after\n');
    } finally {
      store.close();
    }
  });
});

test('checkpoint storage caps: defaults are 100MB total / 5MB per file, enforces per-file limit, expires oldest rows under cap, preserves literal "expired" content, and frees reversed bytes', async () => {
  const {
    DEFAULT_MAX_CHECKPOINT_FILE_BYTES,
    DEFAULT_MAX_CHECKPOINT_TOTAL_BYTES,
    EXPIRED_CHECKPOINT_CONTENT,
  } = await import('../src/index.js');
  assert.equal(DEFAULT_MAX_CHECKPOINT_TOTAL_BYTES, 100 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_CHECKPOINT_FILE_BYTES, 5 * 1024 * 1024);
  assert.equal(EXPIRED_CHECKPOINT_CONTENT, 'expired');

  await withTmp(async dir => {
    const pad100 = (tag: string) => `${tag}:${'x'.repeat(100 - tag.length - 1)}`;
    await writeFile(join(dir, 'f1.txt'), pad100('f1'), 'utf8'); // 100B
    await writeFile(join(dir, 'f2.txt'), pad100('f2'), 'utf8'); // 100B
    await writeFile(join(dir, 'f3.txt'), pad100('f3'), 'utf8'); // 100B
    await writeFile(join(dir, 'big.txt'), 'B'.repeat(160), 'utf8'); // 160B > 120B file cap
    await writeFile(join(dir, 'literal.txt'), 'expired', 'utf8'); // 7B literal "expired"

    const ws = new Workspace(dir);
    await ensureHarnessLayout(ws);
    const store = openGrantboundStore(ws);
    await store.ready;
    try {
      const { grantbound, coder, human, runtime } = createHarnessCup(ws, {
        store,
        approvalMode: 'autonomous',
        checkpointOptions: { maxFileBytes: 120, maxTotalBytes: 220 },
      });

      const model = scriptedModel([
        {
          toolCalls: [
            { id: 'c1', name: 'workspace.write', input: { path: 'f1.txt', content: 'f1-after' } },
          ],
        },
        {
          toolCalls: [
            { id: 'c2', name: 'workspace.write', input: { path: 'created.txt', content: 'brand-new' } },
          ],
        },
        {
          toolCalls: [
            { id: 'c3', name: 'workspace.write', input: { path: 'big.txt', content: 'big-after' } },
          ],
        },
        {
          toolCalls: [
            { id: 'c4', name: 'workspace.write', input: { path: 'f2.txt', content: 'f2-after' } },
          ],
        },
        {
          toolCalls: [
            { id: 'c5', name: 'workspace.write', input: { path: 'f3.txt', content: 'f3-after' } },
          ],
        },
        {
          toolCalls: [
            { id: 'c6', name: 'workspace.write', input: { path: 'literal.txt', content: 'changed-from-expired' } },
          ],
        },
        { text: 'done' },
      ]);
      runtime.model = model;

      await runAgentLoop({
        grantbound,
        coder,
        workspace: ws,
        state: await loadHarnessState(ws, store),
        model,
        goal: 'exercise checkpoint caps',
        maxTurns: 12,
        session: new SessionLog(ws, 'sess-caps', store),
        checkpoints: runtime.checkpoints,
      });
      await grantbound.flushPersistence();

      const writes = store.receiptSink.all().filter(r => r.capability === 'workspace.write' && r.operation === 'execute');
      assert.equal(writes.length, 6);
      const [rF1, rCreated, rBig, rF2, rF3, rLiteral] = writes;

      // Total stored bytes in SQLite must stay within the 220B cap (f2=100 + f3=100 + literal=7 = 207 <= 220)
      const storedBytes = await store.getCheckpointStoredBytes!();
      assert.ok(storedBytes <= 220, `expected storedBytes <= 220, got ${storedBytes}`);
      assert.equal(storedBytes, 207);

      // 1. Oldest snapshot (f1) was expired to make room; metadata row stays, previous_content='expired' in DB
      const cpF1 = await store.getCheckpoint(rF1!.id);
      assert.equal(cpF1?.snapshotStatus, 'expired');
      assert.equal(cpF1?.previousContent, 'expired');
      assert.equal(cpF1?.previousBytes, 0);

      const pfF1 = await runtime.checkpoints!.preflightRevert(ws, rF1!.id, { force: true });
      assert.equal(pfF1.ok, false);
      assert.equal(pfF1.code, 'CHECKPOINT_EXPIRED');

      const revF1 = await grantbound.reverse(rF1!.id, { subject: human, context: { channel: 'gui', purpose: 'reverse', force: true } });
      assert.equal(revF1.status, 'failed');
      // File on disk must NEVER be overwritten with the sentinel 'expired'
      assert.equal(await readFile(join(dir, 'f1.txt'), 'utf8'), 'f1-after');

      // 2. Oversized file (big.txt > 120B) skipped snapshot payload and blocks revert even with force: true
      const cpBig = await store.getCheckpoint(rBig!.id);
      assert.equal(cpBig?.snapshotStatus, 'too_large');
      assert.equal(cpBig?.previousContent, 'expired');
      assert.equal(cpBig?.previousBytes, 0);

      const pfBig = await runtime.checkpoints!.preflightRevert(ws, rBig!.id, { force: true });
      assert.equal(pfBig.ok, false);
      assert.equal(pfBig.code, 'CHECKPOINT_TOO_LARGE');

      const revBig = await grantbound.reverse(rBig!.id, { subject: human, context: { channel: 'gui', purpose: 'reverse', force: true } });
      assert.equal(revBig.status, 'failed');
      assert.equal(await readFile(join(dir, 'big.txt'), 'utf8'), 'big-after');

      // 3. Newly created file (existed=false, 0 bytes) was NOT expired and still reverts via unlink
      const revCreated = await grantbound.reverse(rCreated!.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revCreated.status, 'succeeded');
      assert.equal(existsSync(join(dir, 'created.txt')), false);

      // 4. Real file whose content was literally "expired" still reverts cleanly back to "expired"
      const revLiteral = await grantbound.reverse(rLiteral!.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revLiteral.status, 'succeeded');
      assert.equal(await readFile(join(dir, 'literal.txt'), 'utf8'), 'expired');

      // 5. Newer snapshots (f2, f3) still revert cleanly and free their stored bytes upon reversal
      const revF3 = await grantbound.reverse(rF3!.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revF3.status, 'succeeded');
      assert.equal(await readFile(join(dir, 'f3.txt'), 'utf8'), pad100('f3'));

      const cpF3After = await store.getCheckpoint(rF3!.id);
      assert.equal(cpF3After?.snapshotStatus, 'reversed');
      assert.equal(cpF3After?.previousContent, 'expired');
      assert.equal(cpF3After?.previousBytes, 0);
      assert.equal(await store.getCheckpointStoredBytes!(), 100); // only f2 remains stored

      const revF2 = await grantbound.reverse(rF2!.id, { subject: human, context: { channel: 'gui', purpose: 'reverse' } });
      assert.equal(revF2.status, 'succeeded');
      assert.equal(await readFile(join(dir, 'f2.txt'), 'utf8'), pad100('f2'));
      assert.equal(await store.getCheckpointStoredBytes!(), 0);

      // 6. Audit receipt hash chain remains completely intact
      await grantbound.flushPersistence();
      const verified = verifyReceiptChain(store.receiptSink.all());
      assert.equal(verified.valid, true);
    } finally {
      store.close();
    }
  });
});

