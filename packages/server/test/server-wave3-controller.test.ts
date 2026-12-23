import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type { ChatMessage, ChatMessageDocument, LanguageModel } from '@grantbound/harness-engine';
import { HarnessSessionController, type HarnessStreamEvent } from '../src/controller.js';

const execFileAsync = promisify(execFile);

let suiteCfgDir = '';
let suitePrevCfgDir: string | undefined;

before(async () => {
  suiteCfgDir = join(tmpdir(), `harness-srv-w3-cfg-${randomUUID()}`);
  await mkdir(suiteCfgDir, { recursive: true });
  suitePrevCfgDir = process.env.GRANTBOUND_CONFIG_DIR;
  process.env.GRANTBOUND_CONFIG_DIR = suiteCfgDir;
});

after(async () => {
  if (suitePrevCfgDir === undefined) delete process.env.GRANTBOUND_CONFIG_DIR;
  else process.env.GRANTBOUND_CONFIG_DIR = suitePrevCfgDir;
  if (suiteCfgDir) await rm(suiteCfgDir, { recursive: true, force: true });
});

async function makeTempWorkspace(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(predicate(), 'Timed out waiting for condition');
}

test('Wave 3 subsystems lifecycle, extended capabilities, file tree, and Grantbound-governed writeWorkspaceFile', async () => {
  const root = await makeTempWorkspace('harness-w3-life');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'hello.ts'), 'export function greet(name: string) { return `Hi ${name}`; }\n', 'utf8');

  const ctrl = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    startScheduler: false,
  });

  try {
    assert.equal(ctrl.automationScheduler.isRunning(), false);
    // Extended capabilities are registered under Grantbound
    for (const capId of [
      'browser.navigate',
      'harness.plan.write',
      'harness.steps.update',
      'harness.ask_user',
      'harness.schedule.create',
      'workspace.git_worktree_create',
      'workspace.diagnostics',
      'workspace.bg_start',
      'harness.swarm.post',
      'harness.skill.resource',
      'harness.subagent.message',
    ]) {
      assert.ok(ctrl.grantbound.getResource(capId), `expected capability ${capId} to be registered`);
    }

    // File tree excludes .harness and includes src/hello.ts
    const tree = await ctrl.getWorkspaceFileTree(4, 100);
    const srcNode = tree.find(n => n.name === 'src' && n.kind === 'dir');
    assert.ok(srcNode?.children?.some(c => c.path === 'src/hello.ts'));
    assert.equal(tree.some(n => n.name === '.harness'), false);

    // writeWorkspaceFile executes strictly through Grantbound workspace.write and emits a receipt
    const written = await ctrl.writeWorkspaceFile('notes/todo.md', '# Todo\n- Ship Wave 3\n');
    assert.equal(written.path, 'notes/todo.md');
    assert.equal(written.receipt.capability, 'workspace.write');
    assert.equal(written.receipt.status, 'succeeded');
    const diskText = await readFile(join(root, 'notes/todo.md'), 'utf8');
    assert.equal(diskText, '# Todo\n- Ship Wave 3\n');

    await assert.rejects(() => ctrl.writeWorkspaceFile('.harness/evil.txt', 'nope'), /WORKSPACE_INTERNAL_PATH_DENIED/);
  } finally {
    ctrl.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Wave 3 subagents: launch, persistence/hydration across restart, hierarchy, transcript, steering, SSE subagent_finished, and approval metadata', async () => {
  const root = await makeTempWorkspace('harness-w3-sub');
  const seenSteers: string[] = [];
  let releaseWorker!: () => void;
  const workerGate = new Promise<void>(r => {
    releaseWorker = r;
  });
  let subTurn = 0;

  const model: LanguageModel = {
    modelName: 'gpt-4o-mini',
    async complete(messages) {
      const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
      const hasSteerableGoal = messages.some(m => m.role === 'user' && m.content.includes('Steerable task'));
      if (hasSteerableGoal && !lastUser.includes('Follow-up resume')) {
        subTurn += 1;
        if (subTurn === 1) {
          await workerGate;
          return {
            text: '',
            toolCalls: [{ id: 'tc-1', name: 'workspace.read', arguments: JSON.stringify({ path: 'README.md' }) }],
          };
        }
        for (const m of messages) {
          if (m.role === 'user' && m.content.includes('Focus on security')) {
            seenSteers.push(m.content);
          }
        }
        return { text: 'Completed steerable worker with security focus.', toolCalls: [] };
      }
      if (lastUser.includes('Follow-up resume')) {
        return { text: 'Resumed child session cleanly.', toolCalls: [] };
      }
      if (lastUser.includes('Needs approval')) {
        if (messages.some(m => m.role === 'tool')) {
          return { text: 'Write approved and done.', toolCalls: [] };
        }
        return {
          text: '',
          toolCalls: [{ id: 'tc-w', name: 'workspace.write', arguments: JSON.stringify({ path: 'sub-out.txt', content: 'ok' }) }],
        };
      }
      return { text: 'OK', toolCalls: [] };
    },
  };

  await writeFile(join(root, 'README.md'), '# Demo\n', 'utf8');

  let ctrl = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'ask',
    model,
    startScheduler: false,
  });

  const events: HarnessStreamEvent[] = [];
  ctrl.subscribe(ev => events.push(ev));

  try {
    // 1. Launch steerable subagent, steer it while running, verify SSE subagent_finished & transcript
    const launched = await ctrl.launchSubagent({
      name: 'sec-auditor',
      displayName: 'Security Auditor',
      goal: 'Steerable task: inspect README',
      capabilities: ['workspace.read'],
      parentSessionId: 'parent-sess-1',
    });
    assert.equal(launched.status, 'running');
    assert.equal(launched.name, 'sec-auditor');

    const steered = await ctrl.steerSubagent(launched.runId, 'Focus on security details');
    assert.equal(steered.mode, 'steered');

    releaseWorker();
    await waitFor(() => ctrl.getSubagentRun(launched.runId)?.status === 'completed');

    assert.ok(seenSteers.length >= 1, 'steered message should be drained into running subagent loop');
    const finishedEv = events.find(e => e.type === 'subagent_finished' && e.runId === launched.runId);
    assert.ok(finishedEv && finishedEv.type === 'subagent_finished');
    assert.equal(finishedEv.status, 'completed');
    assert.equal(finishedEv.displayName, 'Security Auditor');

    const transcript = await ctrl.getSubagentTranscript(launched.runId);
    assert.equal(transcript.run.runId, launched.runId);
    assert.ok(transcript.childSessionId);
    assert.ok(transcript.events.length >= 2);

    // 2. Steer completed subagent -> resumes child session and links hierarchy parentRunId
    const resumed = await ctrl.steerSubagent(launched.runId, 'Follow-up resume check');
    assert.equal(resumed.mode, 'resumed');
    assert.equal(resumed.run.parentRunId, launched.runId);
    await waitFor(() => ctrl.getSubagentRun(resumed.run.runId)?.status === 'completed');

    const hierarchy = ctrl.getSubagentHierarchy('parent-sess-1');
    const rootNode = hierarchy.find(n => n.run.runId === launched.runId);
    assert.ok(rootNode, 'expected root run in hierarchy');
    assert.ok(rootNode.children.some(c => c.run.runId === resumed.run.runId), 'expected resumed run as child');

    // 3. Pending subagent approval preserves subagentName & subagentDisplayName on ApprovalRequestDto
    const approvalSub = await ctrl.launchSubagent({
      name: 'writer-bot',
      displayName: 'Writer Bot',
      goal: 'Needs approval to write file',
      capabilities: ['workspace.write'],
      parentSessionId: 'parent-sess-1',
    });
    await waitFor(() => ctrl.listPendingApprovals().length > 0);
    const pending = ctrl.listPendingApprovals()[0]!;
    assert.equal(pending.approval.subagentName, 'writer-bot');
    assert.equal(pending.approval.subagentDisplayName, 'Writer Bot');
    assert.equal(pending.approval.subagentRunId, approvalSub.runId);
    await ctrl.resolveApproval(pending.approval.requestId, { approved: true });
    await waitFor(() => ctrl.getSubagentRun(approvalSub.runId)?.status === 'completed');

    // 4. Close and recreate controller -> persisted subagent runs hydrate cleanly from SQLite
    ctrl.close();
    ctrl = await HarnessSessionController.create({
      workspaceDir: root,
      approvalMode: 'ask',
      model,
      startScheduler: false,
    });
    const hydrated = ctrl.getSubagentRun(launched.runId);
    assert.ok(hydrated, 'subagent run should hydrate from SQLite after restart');
    assert.equal(hydrated.status, 'completed');
    assert.equal(hydrated.name, 'sec-auditor');
  } finally {
    ctrl.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Wave 3 turn ergonomics: steerSession, askSideQuestion (/btw), PDF userDocuments, persisted usage, ATIF export, fork/rewind/edit/compact, and FTS', async () => {
  const root = await makeTempWorkspace('harness-w3-turns');
  let capturedDocs: ChatMessageDocument[] = [];
  let sawSteerText = false;
  let turnCall = 0;

  const model: LanguageModel = {
    modelName: 'gpt-4o',
    async complete(messages, tools) {
      // Side question (/btw) passes empty tools array
      if (tools.length === 0) {
        const hasContext = messages.some(m => m.content.includes('quantum pineapple'));
        return {
          text: hasContext ? 'Side answer referencing quantum pineapple.' : 'Side answer.',
          toolCalls: [],
          usage: { inputTokens: 40, outputTokens: 15 },
        };
      }

      const lastUserWithDocs = [...messages].reverse().find(m => m.role === 'user' && (m as ChatMessage & { documents?: ChatMessageDocument[] }).documents?.length);
      if (lastUserWithDocs) {
        capturedDocs = (lastUserWithDocs as ChatMessage & { documents?: ChatMessageDocument[] }).documents ?? [];
      }
      if (messages.some(m => m.role === 'user' && m.content.includes('Switch to TypeScript'))) {
        sawSteerText = true;
      }

      turnCall += 1;
      if (turnCall === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'c-write', name: 'workspace.write', arguments: JSON.stringify({ path: 'file1.txt', content: 'v1\n' }) }],
          usage: { inputTokens: 100, outputTokens: 50 },
        };
      }
      if (turnCall === 2) {
        return {
          text: 'Wrote file1.txt with quantum pineapple marker.',
          toolCalls: [],
          usage: { inputTokens: 120, outputTokens: 60 },
        };
      }
      if (turnCall === 3) {
        return {
          text: '',
          toolCalls: [{ id: 'c-write2', name: 'workspace.write', arguments: JSON.stringify({ path: 'file2.txt', content: 'v2\n' }) }],
          usage: { inputTokens: 80, outputTokens: 30 },
        };
      }
      return {
        text: `Reply #${turnCall} (steered=${sawSteerText})`,
        toolCalls: [],
        usage: { inputTokens: 90, outputTokens: 40 },
      };
    },
  };

  const ctrl = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    model,
    startScheduler: false,
  });

  const events: HarnessStreamEvent[] = [];
  ctrl.subscribe(ev => events.push(ev));

  try {
    // 1. Upload native PDF attachment and send turn 1 with steer queued during tool execution
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
    const pdfAtt = await ctrl.uploadAttachment({
      name: 'spec.pdf',
      mimeType: 'application/pdf',
      dataBase64: pdfBytes.toString('base64'),
    });
    assert.equal(pdfAtt.mimeType, 'application/pdf');

    // Steer before tool round completes (when tool_start fires)
    const unsubSteerTrigger = ctrl.subscribe(ev => {
      if (ev.type === 'tool_start' && ev.callId === 'c-write') {
        ctrl.steerSession(ev.sessionId, 'Switch to TypeScript style');
      }
    });

    const t1 = ctrl.startMessage({
      prompt: 'Inspect attached spec.pdf and write file1.txt about quantum pineapple',
      attachmentIds: [pdfAtt.id],
    });
    await t1.promise;
    unsubSteerTrigger();

    assert.equal(capturedDocs.length, 1);
    assert.equal(capturedDocs[0]!.mediaType, 'application/pdf');
    assert.equal(capturedDocs[0]!.name, 'spec.pdf');
    assert.equal(sawSteerText, true, 'soft steering message should be injected without aborting');

    // 2. Persisted usage + SSE usage_updated
    assert.ok(events.some(e => e.type === 'usage_updated' && e.sessionId === t1.sessionId));
    await waitFor(() => true);
    // Allow async recordSessionUsage microtasks to settle
    await new Promise(r => setTimeout(r, 30));
    const sessUsage = await ctrl.getSessionUsage(t1.sessionId);
    assert.ok(sessUsage && sessUsage.inputTokens >= 220 && sessUsage.outputTokens >= 110);
    assert.ok(sessUsage.estimatedUsd > 0);
    const wsUsage = await ctrl.getWorkspaceUsageSummary();
    assert.ok(wsUsage.totalTokens >= 330);

    // 3. Side question (/btw) does NOT mutate session events
    const beforeSide = (await ctrl.getSessionDetail(t1.sessionId)).events.length;
    const side = await ctrl.askSideQuestion(t1.sessionId, 'What fruit did we mention?');
    assert.match(side.answer, /quantum pineapple/i);
    assert.ok(side.usage && side.usage.inputTokens === 40);
    const afterSide = (await ctrl.getSessionDetail(t1.sessionId)).events.length;
    assert.equal(afterSide, beforeSide, 'askSideQuestion must not mutate session history');

    // 4. ATIF-v1.6 export & full-text search
    const atif = await ctrl.exportSessionAtif(t1.sessionId);
    assert.equal(atif.schema_version, 'ATIF-v1.6');
    assert.equal(atif.session_id, t1.sessionId);
    assert.ok(atif.steps.length >= 2);

    const searchHits = await ctrl.searchSessionsFullText('quantum pineapple');
    assert.ok(searchHits.some(h => h.sessionId === t1.sessionId));

    // 5. Turn 2 writes file2.txt, then forkSessionAtMessage, rewindSession({ revertFiles: true }), compactSession, editAndRegenerateMessage
    const t2 = ctrl.startMessage({ sessionId: t1.sessionId, prompt: 'Now write file2.txt' });
    await t2.promise;
    const eventsAfterT2 = (await ctrl.getSessionDetail(t1.sessionId)).events;
    const file2Content = await readFile(join(root, 'file2.txt'), 'utf8');
    assert.equal(file2Content, 'v2\n');

    const forked = await ctrl.forkSessionAtMessage(t1.sessionId, 1, 'Early Fork');
    assert.equal(forked.copiedCount, 2);
    assert.equal(forked.title, 'Early Fork');

    const rewound = await ctrl.rewindSession(t1.sessionId, beforeSide - 1, { revertFiles: true });
    assert.ok(rewound.removedCount > 0);
    assert.ok((rewound.revertedReceiptIds?.length ?? 0) >= 1, 'file2.txt write receipt should be reverted on rewind');
    const file2Exists = await readFile(join(root, 'file2.txt'), 'utf8').then(() => true).catch(() => false);
    assert.equal(file2Exists, false, 'file2.txt should be removed after rewindSession with revertFiles: true');

    // Compact remaining messages
    const compacted = await ctrl.compactSession(t1.sessionId, { fromIndex: 0, upToIndex: 1 });
    assert.equal(compacted.compactedCount, 2);
    assert.ok(compacted.summary.length > 0);

    // Edit & regenerate message at index 0
    assert.ok(eventsAfterT2.length > beforeSide);
    const regen = await ctrl.editAndRegenerateMessage(t1.sessionId, 0, 'Edited prompt regeneration');
    const regenRes = await regen.promise;
    assert.equal(regenRes.stopReason, 'model_halt');
  } finally {
    ctrl.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Wave 3 plan approval mode transition, AskUser SSE + inbox summary, and Git/Worktree operations', async () => {
  const root = await makeTempWorkspace('harness-w3-git');
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: root });
  await execFileAsync('git', ['config', 'user.email', 'test@grantbound.dev'], { cwd: root });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: root });
  await writeFile(join(root, 'app.txt'), 'line 1\nline 2\n', 'utf8');
  await execFileAsync('git', ['add', 'app.txt'], { cwd: root });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: root });

  let ctrl = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    startScheduler: false,
  });

  const events: HarnessStreamEvent[] = [];
  ctrl.subscribe(ev => events.push(ev));

  try {
    // 1. Plan & Steps + Approve transitions 'plan' -> previous mode ('autonomous')
    const sess = await ctrl.createSession({ title: 'Plan Test', approvalMode: 'autonomous' });
    ctrl.setMode('plan', sess.runId);
    assert.equal(ctrl.getMode(sess.runId), 'plan');

    const savedPlan = ctrl.saveSessionPlan(sess.runId, {
      title: 'Refactor Auth',
      markdown: '# Plan\n1. Add tests\n2. Ship\n',
      status: 'awaiting_approval',
    });
    assert.equal(savedPlan.status, 'awaiting_approval');
    assert.equal(ctrl.getSessionPlan(sess.runId)?.title, 'Refactor Auth');

    const comment = ctrl.addPlanComment(sess.runId, { lineStart: 2, body: 'Cover edge cases' });
    assert.equal(comment.resolved, false);
    const resolvedComment = ctrl.resolvePlanComment(sess.runId, comment.id);
    assert.equal(resolvedComment?.resolved, true);

    const approved = ctrl.approveSessionPlan(sess.runId);
    assert.equal(approved.plan.status, 'approved');
    assert.equal(approved.approvalMode, 'autonomous');
    assert.equal(ctrl.getMode(sess.runId), 'autonomous');

    ctrl.workflowStore.saveSteps(sess.runId, [{ id: 's1', title: 'Step 1', status: 'in_progress' }], 'Working');
    assert.equal(ctrl.getSessionSteps(sess.runId)?.steps.length, 1);

    // 2. AskUser + SSE + Inbox Summary
    const askPromise = ctrl.askUserManager.ask(sess.runId, {
      title: 'Pick DB',
      questions: [{ id: 'db', question: 'Which DB?', options: ['SQLite', 'Postgres'] }],
    });
    const pendingQs = ctrl.listPendingQuestions(sess.runId);
    assert.equal(pendingQs.length, 1);
    assert.ok(events.some(e => e.type === 'ask_user_pending' && e.questionId === pendingQs[0]!.id));

    const inbox = await ctrl.getInboxSummary();
    assert.equal(inbox.pendingQuestions.length, 1);
    assert.ok(inbox.gitSummary && inbox.gitSummary.branch === 'main');

    assert.equal(ctrl.answerQuestion(pendingQs[0]!.id, { db: 'SQLite' }), true);
    const askRes = await askPromise;
    assert.equal(askRes.status, 'answered');
    assert.equal(askRes.answers.db, 'SQLite');
    assert.ok(events.some(e => e.type === 'ask_user_resolved' && e.questionId === pendingQs[0]!.id));

    // 3. Git & Worktrees + persisted session worktree binding
    await writeFile(join(root, 'app.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
    const st1 = await ctrl.getGitStatus();
    assert.equal(st1.clean, false);
    const diffs = await ctrl.getGitDiff({ scope: 'uncommitted' });
    assert.equal(diffs.length, 1);
    await ctrl.gitStage(['app.txt']);
    await ctrl.gitCommit('Add line 3');
    const branches = await ctrl.gitListBranches();
    assert.ok(branches.some(b => b.name === 'main' && b.current));

    await ctrl.gitCheckoutBranch('feat/demo', true);
    await ctrl.gitCheckoutBranch('main');

    const wt = await ctrl.createWorktree({ name: 'wt-demo' });
    assert.equal(wt.created, true);
    const wts = await ctrl.listWorktrees();
    assert.ok(wts.some(w => w.path === wt.path));

    ctrl.setSessionWorktree(sess.runId, wt.path);
    assert.equal(ctrl.getSessionWorktree(sess.runId), wt.path);

    // Verify worktree binding persists across controller restart
    ctrl.close();
    ctrl = await HarnessSessionController.create({
      workspaceDir: root,
      approvalMode: 'autonomous',
      startScheduler: false,
    });
    assert.equal(ctrl.getSessionWorktree(sess.runId), wt.path);

    const removedWt = await ctrl.removeWorktree(wt.path, { force: true, deleteBranch: true });
    assert.equal(removedWt.removed, true);
  } finally {
    ctrl.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Wave 3 browser/preview, terminal, bg tasks, automations, code intel, hooks/rules/skills/swarm, stdio+OAuth connectors, dotenv, trust & engine knobs', async () => {
  const root = await makeTempWorkspace('harness-w3-ops');
  await writeFile(
    join(root, 'sample.ts'),
    'export class WidgetEngine {\n  computeAnswer(): number { return 42; }\n}\n',
    'utf8',
  );
  await mkdir(join(root, '.harness', 'skills', 'demo-skill', 'references'), { recursive: true });
  await writeFile(
    join(root, '.harness', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill\n---\nInstructions.\n',
    'utf8',
  );
  await writeFile(join(root, '.harness', 'skills', 'demo-skill', 'references', 'guide.txt'), 'Guide contents\n', 'utf8');

  // Local test HTTP server for Browser & Preview probing
  const httpServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Preview App</title></head><body><input id="q" /><a href="/next">Next</a></body></html>');
  });
  await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', () => r()));
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const model: LanguageModel = {
    async complete() {
      return { text: 'Automation executed cleanly.', toolCalls: [] };
    },
  };

  const ctrl = await HarnessSessionController.create({
    workspaceDir: root,
    approvalMode: 'autonomous',
    model,
    startScheduler: false,
  });

  const events: HarnessStreamEvent[] = [];
  ctrl.subscribe(ev => events.push(ev));

  try {
    // 1. Browser & Live Preview
    const nav = await ctrl.browserNavigate(`http://127.0.0.1:${port}/`, 'b1');
    assert.equal(nav.title, 'Preview App');
    await ctrl.browserType('#q', 'hello', 'b1');
    const shot = await ctrl.browserScreenshot('b1');
    assert.ok(shot.base64.length > 0);
    const hc = ctrl.browserSetHumanControl(true, 'b1');
    assert.equal(hc.status, 'human_control');
    assert.equal(ctrl.getBrowserState('b1')?.status, 'human_control');
    assert.ok(events.some(e => e.type === 'browser_update' && e.sessionId === 'b1'));
    const probed = await ctrl.probePreviewPorts([port]);
    assert.ok(probed.some(p => p.port === port && p.url.includes(`:${port}`)));

    // 2. Interactive Terminal + SSE
    const term = ctrl.createTerminal({ title: 'Test Term', backend: 'pipe' });
    assert.ok(ctrl.listTerminals().some(t => t.id === term.id));
    ctrl.resizeTerminal(term.id, 100, 30);
    ctrl.writeTerminal(term.id, 'echo WAVE3_TERM_OK\n');
    await waitFor(() => ctrl.getTerminalBuffer(term.id).includes('WAVE3_TERM_OK'));
    assert.ok(events.some(e => e.type === 'terminal_data' && e.id === term.id));
    assert.equal(await ctrl.killTerminal(term.id), true);

    // 3. Background Tasks + SSE
    const bg = ctrl.startBgTask({ label: 'echo-task', command: 'echo BG_LINE_1 && sleep 0.05' });
    assert.ok(ctrl.listBgTasks().some(t => t.id === bg.id));
    await waitFor(() => ctrl.getBgTaskOutput(bg.id).output.includes('BG_LINE_1'));
    assert.ok(events.some(e => e.type === 'bg_task_update' && e.task.id === bg.id));
    await ctrl.stopBgTask(bg.id);

    // 4. Scheduled Automations + runAutomationNow + SSE automation_run
    const auto = ctrl.createAutomation({
      name: 'Hourly Check',
      prompt: 'Run status summary',
      scheduleType: 'cron',
      cronExpression: '0 * * * *',
      approvalMode: 'autonomous',
    });
    assert.equal(ctrl.listAutomations().length, 1);
    const updatedAuto = ctrl.updateAutomation(auto.id, { name: 'Hourly Check v2' });
    assert.equal(updatedAuto?.name, 'Hourly Check v2');
    const autoRun = await ctrl.runAutomationNow(auto.id);
    assert.equal(autoRun.status, 'completed');
    assert.match(autoRun.summary ?? '', /Automation executed cleanly/);
    assert.ok(events.some(e => e.type === 'automation_run' && e.status === 'completed' && e.automation.id === auto.id));
    assert.equal(ctrl.listAutomationRuns(auto.id).length, 1);
    assert.equal(ctrl.deleteAutomation(auto.id), true);

    // 5. Code Intel, Hooks, Rules, Scoped Skills, Swarm
    const syms = await ctrl.searchSymbols('WidgetEngine');
    assert.ok(syms.some(s => s.name === 'WidgetEngine'));
    const diags = await ctrl.getDiagnostics();
    assert.ok(Array.isArray(diags));

    const savedHooks = await ctrl.saveHooksConfig({
      hooks: { preTool: [{ id: 'h1', matcher: 'workspace.bash', command: 'exit 0', enabled: true }] },
    });
    assert.equal(savedHooks.hooks.preTool?.length, 1);
    assert.equal((await ctrl.getHooksConfig()).hooks.preTool?.[0]?.id, 'h1');

    const rule = await ctrl.saveRule('ts-style', '---\ndescription: TS style\nglobs:\n  - "**/*.ts"\n---\nUse strict types.\n');
    assert.equal(rule.name, 'ts-style');
    assert.equal((await ctrl.listRules()).length, 1);
    assert.equal(await ctrl.deleteRule('ts-style'), true);

    const skills = await ctrl.listScopedSkills();
    assert.ok(skills.some(s => s.name === 'demo-skill' && s.scope === 'workspace'));
    const resFile = await ctrl.readSkillResource('demo-skill', 'references/guide.txt');
    assert.equal(resFile.content, 'Guide contents\n');

    const msg = ctrl.postSwarmMessage('coordinator', '@worker-1 please verify build');
    assert.equal(msg.sender, 'coordinator');
    assert.equal(ctrl.getSwarmMessages(0).length, 1);
    ctrl.swarmBoard.createTask({ title: 'Verify Wave 3' });
    assert.equal(ctrl.listSwarmTasks().length, 1);

    // 6. Connectors: Catalog, stdio transport without URL, and OAuth PKCE start
    const catalog = ctrl.getConnectorCatalog();
    assert.ok(catalog.length >= 5);

    const stdioConn = await ctrl.upsertConnector('local-stdio', {
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      enabled: false,
      description: 'Disabled stdio connector',
    });
    assert.equal(stdioConn.transport, 'stdio');
    assert.equal(stdioConn.command, process.execPath);
    assert.equal(stdioConn.status, 'disabled');

    await ctrl.upsertConnector('oauth-demo', {
      transport: 'http',
      url: 'https://mcp.example.com/sse',
      enabled: false,
      oauth: {
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        clientId: 'demo-client',
        redirectUri: 'http://127.0.0.1:3333/oauth/callback',
        scopes: ['read'],
      },
    });
    const oauthStart = await ctrl.startMcpOAuth('oauth-demo', 'http://127.0.0.1:3333/oauth/callback');
    assert.match(oauthStart.url, /^https:\/\/auth\.example\.com\/authorize\?/);
    assert.equal(oauthStart.codeChallengeMethod, 'S256');
    assert.ok(oauthStart.state.length > 10);

    // 7. Dotenv secret import, Workspace Trust, MCP Server Snippet, Engine Knobs
    const envImport = await ctrl.importSecretsDotenv(
      '# comment\nAPI_DEMO_KEY="super-secret-value"\nexport OTHER_KEY=abc123\nLD_PRELOAD=/evil.so\n',
    );
    assert.equal(envImport.imported.length, 2);
    assert.equal(envImport.skipped.length, 1);
    assert.equal(envImport.skipped[0]!.name, 'LD_PRELOAD');

    assert.equal((await ctrl.getWorkspaceTrust()).trusted, false);
    assert.equal((await ctrl.setWorkspaceTrust(true)).trusted, true);
    assert.equal((await ctrl.getWorkspaceTrust()).trusted, true);

    const snippet = ctrl.getMcpServerSnippet({ port: 4444 });
    assert.equal(snippet.url, 'http://127.0.0.1:4444/mcp');
    assert.ok(snippet.claudeDesktopJson.mcpServers);

    const updatedSettings = await ctrl.updateSettings({
      tokenBudget: 120_000,
      toolDeferralThreshold: 35,
      maxToolCallsPerTurn: 12,
      allowNetwork: true,
      rlimits: { cpuSeconds: 45, maxFiles: 256 },
      blockedBashPatterns: ['\\bmkfs\\b'],
    });
    assert.equal(updatedSettings.engineKnobs?.tokenBudget, 120_000);
    assert.equal(updatedSettings.engineKnobs?.toolDeferralThreshold, 35);
    assert.equal(updatedSettings.engineKnobs?.maxToolCallsPerTurn, 12);
    assert.equal(updatedSettings.engineKnobs?.allowNetwork, true);
    assert.deepEqual(updatedSettings.engineKnobs?.rlimits, { cpuSeconds: 45, maxFiles: 256 });
    assert.deepEqual(updatedSettings.engineKnobs?.blockedBashPatterns, ['\\bmkfs\\b']);
  } finally {
    ctrl.close();
    await new Promise<void>(r => httpServer.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});
